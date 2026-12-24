// test/mdx-stft.test.js
// Language: JavaScript (CommonJS) | Runtime: Node.js test runner | Target: Unit tests for src/server/mdx-stft.js

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  readWavPcm,
  encodeWavPcm16,
  createHannWindow,
  stftChannel,
  istftChannel,
  validateMdxSpec,
  runMdxChunkedInference,
} = require('../src/server/mdx-stft');

function makeChunk(id, payload) {
  const pad = payload.length & 1;
  const out = Buffer.alloc(8 + payload.length + pad);
  out.write(id, 0, 4, 'ascii');
  out.writeUInt32LE(payload.length, 4);
  payload.copy(out, 8);
  return out;
}

function buildCustomWav({ audioFormat, bitsPerSample, sampleRate, channels, frames, extraBefore = [], extraAfter = [] }) {
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const fmtPayload = Buffer.alloc(16);
  fmtPayload.writeUInt16LE(audioFormat, 0);
  fmtPayload.writeUInt16LE(channels, 2);
  fmtPayload.writeUInt32LE(sampleRate, 4);
  fmtPayload.writeUInt32LE(byteRate, 8);
  fmtPayload.writeUInt16LE(blockAlign, 12);
  fmtPayload.writeUInt16LE(bitsPerSample, 14);

  const dataPayload = Buffer.alloc(frames.length * blockAlign);
  let pos = 0;
  for (let i = 0; i < frames.length; i += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const s = frames[i][ch];
      if (audioFormat === 1 && bitsPerSample === 8) {
        const u8 = Math.max(0, Math.min(255, Math.round(s * 128 + 128)));
        dataPayload[pos] = u8;
        pos += 1;
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        const v = Math.max(-32768, Math.min(32767, Math.round(s < 0 ? s * 32768 : s * 32767)));
        dataPayload.writeInt16LE(v, pos);
        pos += 2;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const v = Math.max(-8388608, Math.min(8388607, Math.round(s < 0 ? s * 8388608 : s * 8388607)));
        dataPayload[pos] = v & 0xff;
        dataPayload[pos + 1] = (v >> 8) & 0xff;
        dataPayload[pos + 2] = (v >> 16) & 0xff;
        pos += 3;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        const v = Math.max(-2147483648, Math.min(2147483647, Math.round(s < 0 ? s * 2147483648 : s * 2147483647)));
        dataPayload.writeInt32LE(v, pos);
        pos += 4;
      } else if (audioFormat === 3 && bitsPerSample === 32) {
        dataPayload.writeFloatLE(s, pos);
        pos += 4;
      }
    }
  }

  const body = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    ...extraBefore,
    makeChunk('fmt ', fmtPayload),
    ...extraAfter,
    makeChunk('data', dataPayload),
  ]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function measureReconstruction(ref, rec) {
  assert.equal(rec.length, ref.length);
  let sigPower = 0;
  let errPower = 0;
  let maxErr = 0;
  for (let i = 0; i < ref.length; i += 1) {
    assert.ok(Number.isFinite(rec[i]), `non-finite sample at ${i}`);
    const err = Math.abs(rec[i] - ref[i]);
    if (err > maxErr) maxErr = err;
    sigPower += ref[i] * ref[i];
    errPower += err * err;
  }
  const snrDb = errPower === 0 ? Infinity : 10 * Math.log10(sigPower / errPower);
  return { snrDb, maxErr };
}

function makeTestSignal(length, sampleRate, fStart, fEnd, amplitude = 0.6) {
  const out = new Float32Array(length);
  let phase = 0;
  for (let i = 0; i < length; i += 1) {
    const t = length > 1 ? i / (length - 1) : 0;
    const freq = fStart + (fEnd - fStart) * t;
    phase += (2 * Math.PI * freq) / sampleRate;
    out[i] = amplitude * Math.sin(phase);
  }
  return out;
}

test('WAV 16-bit encode/decode round-trip (Buffer and file path) clamps non-finite values', () => {
  const sr = 44100;
  const chL = new Float32Array([0, 0.5, -0.5, 1.5, -1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
  const chR = new Float32Array([0.25, -0.25, 0.75, -0.75, 0, 0.1, -0.1, 0.99]);
  const wav = encodeWavPcm16([chL, chR], sr);

  assert.equal(wav.length, 44 + chL.length * 4);
  const parsed = readWavPcm(wav);
  assert.equal(parsed.sampleRate, sr);
  assert.equal(parsed.channels, 2);
  assert.equal(parsed.numFrames, chL.length);
  assert.equal(parsed.bitsPerSample, 16);
  assert.equal(parsed.audioFormat, 1);

  assert.ok(Math.abs(parsed.channelData[0][1] - 0.5) < 1e-4);
  assert.ok(Math.abs(parsed.channelData[0][2] - (-0.5)) < 1e-4);
  assert.ok(Math.abs(parsed.channelData[0][3] - 1) < 1e-4);
  assert.equal(parsed.channelData[0][4], -1);
  assert.equal(parsed.channelData[0][5], 0);
  assert.equal(parsed.channelData[0][6], 0);
  assert.equal(parsed.channelData[0][7], 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-mdx-wav-'));
  const tmpFile = path.join(tmpDir, 'roundtrip.wav');
  try {
    fs.writeFileSync(tmpFile, wav);
    const fromFile = readWavPcm(tmpFile);
    assert.equal(fromFile.numFrames, chL.length);
    assert.ok(Math.abs(fromFile.channelData[1][2] - 0.75) < 1e-4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WAV 8/24/32-bit PCM and 32-bit float decode with odd-padded extra chunks', () => {
  const sampleFrames = [
    [0.0, 0.25],
    [0.5, -0.5],
    [-0.75, 0.8],
    [0.125, -0.125],
  ];
  const extraBefore = [
    makeChunk('JUNK', Buffer.from('abc')), // odd length 3
    makeChunk('LIST', Buffer.from('INFOTEST1')), // odd length 9
  ];
  const extraAfter = [
    makeChunk('fact', Buffer.alloc(4, 0)),
    makeChunk('INFO', Buffer.from('odd')), // odd length 3
  ];

  const cases = [
    { audioFormat: 1, bitsPerSample: 8, tol: 0.01 },
    { audioFormat: 1, bitsPerSample: 24, tol: 1e-6 },
    { audioFormat: 1, bitsPerSample: 32, tol: 1e-6 },
    { audioFormat: 3, bitsPerSample: 32, tol: 1e-6 },
  ];

  for (const c of cases) {
    const buf = buildCustomWav({
      audioFormat: c.audioFormat,
      bitsPerSample: c.bitsPerSample,
      sampleRate: 48000,
      channels: 2,
      frames: sampleFrames,
      extraBefore,
      extraAfter,
    });
    const decoded = readWavPcm(buf);
    assert.equal(decoded.sampleRate, 48000);
    assert.equal(decoded.channels, 2);
    assert.equal(decoded.numFrames, sampleFrames.length);
    assert.equal(decoded.bitsPerSample, c.bitsPerSample);
    assert.equal(decoded.audioFormat, c.audioFormat);
    for (let i = 0; i < sampleFrames.length; i += 1) {
      for (let ch = 0; ch < 2; ch += 1) {
        assert.ok(
          Math.abs(decoded.channelData[ch][i] - sampleFrames[i][ch]) < c.tol,
          `fmt=${c.audioFormat} bits=${c.bitsPerSample} frame=${i} ch=${ch}: got ${decoded.channelData[ch][i]}, expected ${sampleFrames[i][ch]}`
        );
      }
    }
  }
});

test('WAV reader rejects malformed, truncated, unsupported, and zero-frame inputs', () => {
  assert.throws(() => readWavPcm(Buffer.from('RIFF')), /truncated/i);
  assert.throws(() => readWavPcm(Buffer.alloc(20, 0x41)), /RIFF/i);

  const valid = encodeWavPcm16([new Float32Array([0.1, 0.2, 0.3, 0.4])], 44100);
  assert.throws(() => readWavPcm(valid.subarray(0, valid.length - 3)), /truncated/i);

  const zeroFrame = buildCustomWav({ audioFormat: 1, bitsPerSample: 16, sampleRate: 44100, channels: 2, frames: [] });
  assert.throws(() => readWavPcm(zeroFrame), /zero audio frames/i);

  const float16 = Buffer.from(valid);
  float16.writeUInt16LE(3, 20);
  assert.throws(() => readWavPcm(float16), /bitsPerSample/i);

  const badFmt = Buffer.from(valid);
  badFmt.writeUInt16LE(7, 20);
  assert.throws(() => readWavPcm(badFmt), /audioFormat/i);

  const badChunk = Buffer.from(valid);
  badChunk.writeUInt32LE(99999, 40);
  assert.throws(() => readWavPcm(badChunk), /truncated/i);
});

test('STFT -> iSTFT perfect reconstruction for power-of-2 (2048) and non-power-of-2 (7680 = 512 * 15)', () => {
  const sr = 44100;
  const sig = makeTestSignal(12288, sr, 180, 4200, 0.7);

  for (const nFft of [2048, 7680]) {
    const hopLength = 1024;
    const win = createHannWindow(nFft);
    assert.equal(win.length, nFft);
    assert.ok(win instanceof Float32Array);
    assert.equal(win[0], 0);
    assert.ok(Math.abs(win[nFft / 2] - 1) < 1e-6);

    const spec = stftChannel(sig, nFft, hopLength, win, true);
    assert.equal(spec.numBins, Math.floor(nFft / 2) + 1);
    assert.equal(spec.real.length, spec.numBins * spec.numFrames);
    assert.equal(spec.imag.length, spec.numBins * spec.numFrames);

    const rec = istftChannel(spec.real, spec.imag, nFft, hopLength, win, sig.length, true);
    const { snrDb, maxErr } = measureReconstruction(sig, rec);
    assert.ok(snrDb > 80, `nFft=${nFft} SNR ${snrDb.toFixed(2)} dB <= 80 dB`);
    assert.ok(maxErr < 1e-4, `nFft=${nFft} maxErr ${maxErr} >= 1e-4`);
  }
});

test('validateMdxSpec enforces explicit nFft and rejects invalid bounds', () => {
  const validSpec = {
    nFft: 7680,
    hopLength: 1024,
    dimF: 3072,
    dimT: 256,
    compensate: 1.035,
    overlap: 0.25,
    inputName: 'input',
    outputName: 'output',
    sampleRate: 44100,
  };
  const checked = validateMdxSpec(validSpec);
  assert.equal(checked.nFft, 7680);
  assert.equal(checked.numBins, 3841);

  assert.throws(() => validateMdxSpec({ ...validSpec, nFft: undefined }), /nFft/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, nFft: 0 }), /nFft/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, nFft: 7681 }), /nFft/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, nFft: 14 }), /nFft/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, dimF: 3842 }), /dimF/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, hopLength: 7681 }), /hopLength/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, dimT: 0 }), /dimT/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, overlap: 1 }), /overlap/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, overlap: -0.1 }), /overlap/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, compensate: 0 }), /compensate/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, compensate: 5 }), /compensate/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, inputName: '' }), /inputName/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, outputName: '   ' }), /outputName/i);
  assert.throws(() => validateMdxSpec({ ...validSpec, sampleRate: 0 }), /sampleRate/i);
});

test('runMdxChunkedInference identity pass-through preserves duration, boundaries, stems, and progress', async () => {
  const sr = 44100;
  const spec = {
    nFft: 2048,
    hopLength: 512,
    dimF: 1025, // full Nyquist range for exact identity verification
    dimT: 16, // chunkSamples = 7680
    compensate: 1.0,
    overlap: 0.5,
    inputName: 'input',
    outputName: 'output',
    sampleRate: sr,
  };
  const length = 21345; // intentionally non-multiple of chunkSamples
  const left = makeTestSignal(length, sr, 220, 1800, 0.55);
  const right = makeTestSignal(length, sr, 330, 2600, 0.45);
  const progressEvents = [];
  const seenDims = [];

  const result = await runMdxChunkedInference({
    channelData: [left, right],
    sampleRate: sr,
    spec,
    runChunk: async (tensor, dims) => {
      seenDims.push(dims);
      return new Float32Array(tensor);
    },
    onProgress: (ev) => progressEvents.push(ev),
  });

  assert.equal(result.numFrames, length);
  assert.equal(result.primary[0].length, length);
  assert.equal(result.primary[1].length, length);
  assert.equal(result.secondary[0].length, length);
  assert.equal(result.secondary[1].length, length);
  assert.ok(result.chunksProcessed >= 3);
  assert.equal(progressEvents.length, result.chunksProcessed);
  assert.equal(progressEvents[progressEvents.length - 1].progress, 1);

  for (let i = 0; i < seenDims.length; i += 1) {
    assert.deepEqual(seenDims[i], [1, 4, spec.dimF, spec.dimT]);
  }
  for (let i = 1; i < progressEvents.length; i += 1) {
    assert.equal(progressEvents[i].stage, 'separating');
    assert.ok(progressEvents[i].progress > progressEvents[i - 1].progress);
    assert.equal(progressEvents[i].completedChunks, i + 1);
    assert.equal(progressEvents[i].totalChunks, result.chunksProcessed);
  }

  const mL = measureReconstruction(left, result.primary[0]);
  const mR = measureReconstruction(right, result.primary[1]);
  assert.ok(mL.snrDb > 80, `L SNR ${mL.snrDb.toFixed(2)} dB <= 80 dB`);
  assert.ok(mR.snrDb > 80, `R SNR ${mR.snrDb.toFixed(2)} dB <= 80 dB`);
  assert.ok(mL.maxErr < 1e-4, `L maxErr ${mL.maxErr} >= 1e-4`);
  assert.ok(mR.maxErr < 1e-4, `R maxErr ${mR.maxErr} >= 1e-4`);

  for (let i = 0; i < length; i += 1) {
    assert.ok(Math.abs(result.secondary[0][i]) < 1e-4, `non-zero residual L at ${i}: ${result.secondary[0][i]}`);
    assert.ok(Math.abs(result.secondary[1][i]) < 1e-4, `non-zero residual R at ${i}: ${result.secondary[1][i]}`);
  }
});

test('runMdxChunkedInference respects AbortSignal mid-track and handles non-power-of-2 nFft=7680 with partial dimF', async () => {
  const sr = 44100;
  const spec = {
    nFft: 7680,
    hopLength: 1024,
    dimF: 3072, // intentionally < 3841 (high bins zeroed on reconstruction)
    dimT: 8, // chunkSamples = 7168
    compensate: 1.0,
    overlap: 0.25,
    inputName: 'input',
    outputName: 'output',
    sampleRate: sr,
  };
  const mono = makeTestSignal(16000, sr, 200, 1200, 0.5); // well below dimF cutoff (~17.6 kHz)
  const res = await runMdxChunkedInference({
    channelData: [mono],
    sampleRate: sr,
    spec,
    runChunk: async (tensor, dims) => ({ data: new Float32Array(tensor), dims }),
  });
  // Bins >= dimF (above ~17.6 kHz) are intentionally zeroed, so edge reflection slope kink at i=0/n-1 attenuates slightly.
  const mLMid = measureReconstruction(mono.subarray(128, mono.length - 128), res.primary[0].subarray(128, mono.length - 128));
  const mRMid = measureReconstruction(mono.subarray(128, mono.length - 128), res.primary[1].subarray(128, mono.length - 128));
  assert.ok(mLMid.snrDb > 80, `non-pow2 partial dimF interior L SNR ${mLMid.snrDb.toFixed(2)} dB <= 80 dB`);
  assert.ok(mRMid.snrDb > 80, `non-pow2 partial dimF interior R SNR ${mRMid.snrDb.toFixed(2)} dB <= 80 dB`);

  const resFull = await runMdxChunkedInference({
    channelData: [mono],
    sampleRate: sr,
    spec: { ...spec, dimF: 3841 },
    runChunk: async (tensor, dims) => ({ data: new Float32Array(tensor), dims }),
  });
  const mLFull = measureReconstruction(mono, resFull.primary[0]);
  const mRFull = measureReconstruction(mono, resFull.primary[1]);
  assert.ok(mLFull.snrDb > 80, `non-pow2 full L SNR ${mLFull.snrDb.toFixed(2)} dB <= 80 dB`);
  assert.ok(mRFull.snrDb > 80, `non-pow2 full R SNR ${mRFull.snrDb.toFixed(2)} dB <= 80 dB`);
  assert.ok(mLFull.maxErr < 1e-4, `non-pow2 full L maxErr ${mLFull.maxErr} >= 1e-4`);

  const ac = new AbortController();
  let calls = 0;
  await assert.rejects(
    runMdxChunkedInference({
      channelData: [mono, mono],
      sampleRate: sr,
      spec,
      signal: ac.signal,
      runChunk: async (tensor) => {
        calls += 1;
        if (calls === 2) ac.abort();
        return new Float32Array(tensor);
      },
    }),
    (err) => err && err.name === 'AbortError'
  );
  assert.equal(calls, 2);
});

test('runMdxChunkedInference produces zero NaN/Infinity on silence and clipping, and rejects bad outputs', async () => {
  const sr = 44100;
  const spec = {
    nFft: 1024,
    hopLength: 256,
    dimF: 513,
    dimT: 8,
    compensate: 1.2,
    overlap: 0.25,
    inputName: 'input',
    outputName: 'output',
    sampleRate: sr,
  };

  const silence = new Float32Array(4096);
  const clip = new Float32Array(4096).fill(1.0);
  const outSilent = await runMdxChunkedInference({
    channelData: [silence, silence],
    sampleRate: sr,
    spec,
    runChunk: async (tensor) => new Float32Array(tensor),
  });
  const outClip = await runMdxChunkedInference({
    channelData: [clip, clip.map((v) => -v)],
    sampleRate: sr,
    spec,
    runChunk: async (tensor) => new Float32Array(tensor),
  });

  for (const res of [outSilent, outClip]) {
    for (const stem of [res.primary, res.secondary]) {
      for (const ch of stem) {
        for (let i = 0; i < ch.length; i += 1) {
          assert.ok(Number.isFinite(ch[i]), `non-finite sample at ${i}`);
          assert.ok(ch[i] >= -1 && ch[i] <= 1, `out-of-range sample at ${i}: ${ch[i]}`);
        }
      }
    }
  }

  await assert.rejects(
    runMdxChunkedInference({
      channelData: [clip, clip],
      sampleRate: sr,
      spec,
      runChunk: async (tensor) => {
        const bad = new Float32Array(tensor);
        bad[0] = Number.NaN;
        return bad;
      },
    }),
    /non-finite/i
  );

  await assert.rejects(
    runMdxChunkedInference({
      channelData: [clip, clip],
      sampleRate: sr,
      spec,
      runChunk: async () => new Float32Array(12),
    }),
    /length/i
  );

  await assert.rejects(
    runMdxChunkedInference({
      channelData: [clip, clip],
      sampleRate: 48000,
      spec,
      runChunk: async (tensor) => new Float32Array(tensor),
    }),
    /sample rate mismatch/i
  );
});

test('runMdxChunkedInference yields to event loop between chunks for cooperative cancel (< 1000ms)', async () => {
  const sr = 44100;
  const spec = {
    nFft: 1024,
    hopLength: 256,
    dimF: 513,
    dimT: 16,
    compensate: 1.0,
    overlap: 0.25,
    inputName: 'input',
    outputName: 'output',
    sampleRate: sr,
  };
  // ~4 seconds of audio -> many chunks
  const mono = new Float32Array(sr * 4);
  for (let i = 0; i < mono.length; i += 100) mono[i] = 0.2;

  const ac = new AbortController();
  let chunksRun = 0;
  let cancelRequestedAt = 0;
  setTimeout(() => {
    cancelRequestedAt = Date.now();
    ac.abort();
  }, 15);

  await assert.rejects(
    runMdxChunkedInference({
      channelData: [mono, mono],
      sampleRate: sr,
      spec,
      signal: ac.signal,
      runChunk: async (tensor) => {
        chunksRun += 1;
        return new Float32Array(tensor);
      },
    }),
    (err) => err && err.name === 'AbortError'
  );
  const cancelLatencyMs = Date.now() - cancelRequestedAt;
  assert.ok(cancelRequestedAt > 0, 'timer-based abort should have fired between chunks');
  assert.ok(cancelLatencyMs < 1000, `cancel latency ${cancelLatencyMs}ms >= 1000ms`);
  assert.ok(chunksRun >= 1 && chunksRun < 40, `expected early abort, ran ${chunksRun} chunks`);
});
