// src/server/mdx-stft.js
// Language: JavaScript (CommonJS) | Runtime: Node.js / Electron UtilityProcess | Target: Pure-JS WAV PCM, exact STFT/iSTFT, and chunked MDX-Net overlap-add engine

'use strict';

const fs = require('node:fs');

const MAX_FFT_PLAN_CACHE = 16;
const MIN_MDX_NFFT = 16;
const MAX_MDX_COMPENSATE = 4;
const MAX_MDX_OVERLAP = 0.9;
const MAX_WAV_CHANNELS = 16;
const MAX_RIFF_SIZE = 0xffffffff;
const VALID_PRIMARY_STEMS = new Set(['vocals', 'instrumental']);
const COLA_EPSILON = 1e-8;
const fftPlanCache = new Map();

function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function assertNotAborted(signal) {
  if (!signal || !signal.aborted) return;
  if (signal.reason && signal.reason.name === 'AbortError') {
    throw signal.reason;
  }
  const msg = typeof signal.reason === 'string' && signal.reason.trim()
    ? signal.reason.trim()
    : 'Stem separation aborted';
  throw createAbortError(msg);
}

function clampFinite(value, min, max) {
  if (!Number.isFinite(value)) return 0;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') {
    if (!input.trim()) {
      throw new Error('WAV file path must be a non-empty string');
    }
    return fs.readFileSync(input);
  }
  throw new TypeError('WAV input must be a Buffer, Uint8Array, or file path string');
}

/**
 * Strictly parse and validate a RIFF/WAVE header (PCM fmt=1: 8/16/24/32-bit, IEEE float fmt=3: 32-bit).
 * Rejects duplicate fmt/data chunks, invalid blockAlign, and zero-length data chunks.
 */
function parseWavHeader(buf) {
  if (!Buffer.isBuffer(buf)) {
    throw new Error('WAV input must be a Buffer');
  }
  if (buf.length < 12) {
    throw new Error(`Invalid or truncated WAV data: expected at least 12 bytes, got ${buf.length}`);
  }
  if (buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error('Invalid WAV header: missing RIFF signature');
  }
  const riffSize = buf.readUInt32LE(4);
  if (buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV header: missing WAVE format tag');
  }
  if (riffSize < 4) {
    throw new Error(`Invalid WAV RIFF chunk size: ${riffSize}`);
  }
  if (riffSize + 8 > buf.length) {
    throw new Error(`Truncated WAV file: RIFF declares ${riffSize + 8} bytes but buffer has ${buf.length}`);
  }

  const riffEnd = riffSize + 8;
  let offset = 12;
  let fmt = null;
  let dataChunk = null;
  const chunks = [];

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd || offset + 8 > buf.length) {
      throw new Error(`Truncated WAV chunk header at byte offset ${offset}`);
    }
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > buf.length || dataEnd > riffEnd) {
      throw new Error(
        `Truncated WAV chunk "${chunkId}": declares ${chunkSize} bytes at offset ${dataStart}, exceeds boundary ${Math.min(buf.length, riffEnd)}`
      );
    }

    chunks.push({ id: chunkId, offset: dataStart, size: chunkSize });

    if (chunkId === 'fmt ') {
      if (fmt !== null) {
        throw new Error('Malformed WAV file: duplicate fmt chunk');
      }
      if (chunkSize < 16) {
        throw new Error(`Invalid WAV fmt chunk size: expected at least 16 bytes, got ${chunkSize}`);
      }
      const audioFormat = buf.readUInt16LE(dataStart);
      const channels = buf.readUInt16LE(dataStart + 2);
      const sampleRate = buf.readUInt32LE(dataStart + 4);
      const byteRate = buf.readUInt32LE(dataStart + 8);
      const blockAlign = buf.readUInt16LE(dataStart + 12);
      const bitsPerSample = buf.readUInt16LE(dataStart + 14);

      if (audioFormat !== 1 && audioFormat !== 3) {
        throw new Error(`Unsupported WAV audioFormat: ${audioFormat} (expected 1=PCM or 3=IEEE float)`);
      }
      if (channels < 1 || channels > MAX_WAV_CHANNELS) {
        throw new Error(`Unsupported WAV channel count: ${channels} (expected 1..${MAX_WAV_CHANNELS})`);
      }
      if (sampleRate < 1) {
        throw new Error(`Invalid WAV sampleRate: ${sampleRate}`);
      }
      if (audioFormat === 1 && ![8, 16, 24, 32].includes(bitsPerSample)) {
        throw new Error(`Unsupported PCM bitsPerSample: ${bitsPerSample} (expected 8, 16, 24, or 32)`);
      }
      if (audioFormat === 3 && bitsPerSample !== 32) {
        throw new Error(`Unsupported IEEE float bitsPerSample: ${bitsPerSample} (expected 32)`);
      }
      const bytesPerSample = bitsPerSample / 8;
      const expectedBlockAlign = channels * bytesPerSample;
      if (blockAlign < 1 || blockAlign !== expectedBlockAlign) {
        throw new Error(`Invalid WAV blockAlign: got ${blockAlign}, expected ${expectedBlockAlign}`);
      }
      fmt = { audioFormat, channels, sampleRate, byteRate, blockAlign, bitsPerSample, bytesPerSample };
    } else if (chunkId === 'data') {
      if (dataChunk !== null) {
        throw new Error('Malformed WAV file: duplicate data chunk');
      }
      dataChunk = { offset: dataStart, size: chunkSize };
    }

    const paddedEnd = dataEnd + (chunkSize & 1);
    if (paddedEnd <= riffEnd && paddedEnd <= buf.length) {
      offset = paddedEnd;
    } else {
      offset = dataEnd;
    }
  }

  if (!fmt) {
    throw new Error('Invalid WAV file: missing fmt chunk');
  }
  if (!dataChunk) {
    throw new Error('Invalid WAV file: missing data chunk');
  }
  if (dataChunk.size === 0) {
    throw new Error('WAV file contains zero audio frames');
  }
  if (dataChunk.size % fmt.blockAlign !== 0) {
    throw new Error(
      `Malformed WAV data chunk: size ${dataChunk.size} is not a multiple of blockAlign ${fmt.blockAlign}`
    );
  }

  const numFrames = dataChunk.size / fmt.blockAlign;
  return {
    valid: true,
    riffSize,
    ...fmt,
    dataOffset: dataChunk.offset,
    dataSize: dataChunk.size,
    numFrames,
    chunks,
  };
}

/**
 * Decode a RIFF/WAVE canonical PCM (fmt=1: 8/16/24/32-bit) or IEEE float (fmt=3: 32-bit)
 * buffer or file path into normalized [-1, 1] Float32Array channels.
 */
function readWavPcm(input) {
  const buf = toBuffer(input);
  const fmt = parseWavHeader(buf);
  const numFrames = fmt.numFrames;
  const channelData = Array.from({ length: fmt.channels }, () => new Float32Array(numFrames));
  let pos = fmt.dataOffset;

  if (fmt.audioFormat === 1 && fmt.bitsPerSample === 8) {
    for (let i = 0; i < numFrames; i += 1) {
      for (let ch = 0; ch < fmt.channels; ch += 1) {
        channelData[ch][i] = (buf[pos] - 128) / 128;
        pos += 1;
      }
    }
  } else if (fmt.audioFormat === 1 && fmt.bitsPerSample === 16) {
    for (let i = 0; i < numFrames; i += 1) {
      for (let ch = 0; ch < fmt.channels; ch += 1) {
        channelData[ch][i] = buf.readInt16LE(pos) / 32768;
        pos += 2;
      }
    }
  } else if (fmt.audioFormat === 1 && fmt.bitsPerSample === 24) {
    for (let i = 0; i < numFrames; i += 1) {
      for (let ch = 0; ch < fmt.channels; ch += 1) {
        let val = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
        if (val & 0x800000) val |= ~0xffffff;
        channelData[ch][i] = val / 8388608;
        pos += 3;
      }
    }
  } else if (fmt.audioFormat === 1 && fmt.bitsPerSample === 32) {
    for (let i = 0; i < numFrames; i += 1) {
      for (let ch = 0; ch < fmt.channels; ch += 1) {
        channelData[ch][i] = buf.readInt32LE(pos) / 2147483648;
        pos += 4;
      }
    }
  } else if (fmt.audioFormat === 3 && fmt.bitsPerSample === 32) {
    for (let i = 0; i < numFrames; i += 1) {
      for (let ch = 0; ch < fmt.channels; ch += 1) {
        channelData[ch][i] = clampFinite(buf.readFloatLE(pos), -1, 1);
        pos += 4;
      }
    }
  }

  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    numFrames,
    bitsPerSample: fmt.bitsPerSample,
    audioFormat: fmt.audioFormat,
    channelData,
  };
}

/**
 * Encode planar normalized audio channels into a canonical 44-byte RIFF/WAVE
 * 16-bit signed little-endian PCM Buffer. Non-finite samples map to 0.
 */
function encodeWavPcm16(channelData, sampleRate) {
  if (!Array.isArray(channelData) || channelData.length < 1 || channelData.length > MAX_WAV_CHANNELS) {
    throw new Error(`channelData must be an array of 1..${MAX_WAV_CHANNELS} channel arrays`);
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1) {
    throw new Error(`sampleRate must be a positive integer, got ${sampleRate}`);
  }
  const channels = channelData.length;
  const numFrames = channelData[0] ? channelData[0].length : -1;
  if (!Number.isInteger(numFrames) || numFrames < 0) {
    throw new Error('channelData[0] must be a valid array or TypedArray');
  }
  for (let ch = 1; ch < channels; ch += 1) {
    if (!channelData[ch] || channelData[ch].length !== numFrames) {
      throw new Error(`All channels must have identical length (channel 0: ${numFrames}, channel ${ch}: ${channelData[ch]?.length})`);
    }
  }

  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;
  if (!Number.isSafeInteger(byteRate) || byteRate > MAX_RIFF_SIZE) {
    throw new Error(`WAV byteRate exceeds 32-bit RIFF limit (byteRate=${byteRate})`);
  }
  if (!Number.isSafeInteger(dataSize) || !Number.isSafeInteger(36 + dataSize) || (36 + dataSize) > MAX_RIFF_SIZE) {
    throw new Error(`WAV data exceeds RIFF 4 GiB limit (riffSize=${36 + dataSize})`);
  }
  const out = Buffer.alloc(44 + dataSize);

  out.write('RIFF', 0, 4, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 4, 'ascii');
  out.write('fmt ', 12, 4, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 4, 'ascii');
  out.writeUInt32LE(dataSize, 40);

  let pos = 44;
  for (let i = 0; i < numFrames; i += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      const s = clampFinite(channelData[ch][i], -1, 1);
      const pcm = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      const clamped = pcm < -32768 ? -32768 : (pcm > 32767 ? 32767 : pcm);
      out.writeInt16LE(clamped, pos);
      pos += 2;
    }
  }

  return out;
}

/**
 * Create a periodic Hann analysis/synthesis window of length nFft.
 */
function createHannWindow(nFft) {
  if (!Number.isInteger(nFft) || nFft < 2) {
    throw new Error(`nFft must be an integer >= 2, got ${nFft}`);
  }
  const win = new Float32Array(nFft);
  const scale = (2 * Math.PI) / nFft;
  for (let i = 0; i < nFft; i += 1) {
    win[i] = 0.5 - 0.5 * Math.cos(scale * i);
  }
  return win;
}

function createRadix2Plan(n) {
  const half = n >> 1;
  const levels = Math.round(Math.log2(n));
  const bitRev = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    let x = i;
    let r = 0;
    for (let b = 0; b < levels; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }
  const cosTable = new Float64Array(half);
  const sinTable = new Float64Array(half);
  const step = (-2 * Math.PI) / n;
  for (let k = 0; k < half; k += 1) {
    const angle = step * k;
    cosTable[k] = Math.cos(angle);
    sinTable[k] = Math.sin(angle);
  }
  return { type: 'radix2', n, bitRev, cosTable, sinTable };
}

function radix2Transform(re, im, plan, inverse) {
  const { n, bitRev, cosTable, sinTable } = plan;
  for (let i = 0; i < n; i += 1) {
    const j = bitRev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const sinSign = inverse ? -1 : 1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const stride = n / size;
    for (let i = 0; i < n; i += size) {
      let tableIdx = 0;
      for (let j = 0; j < half; j += 1) {
        const even = i + j;
        const odd = even + half;
        const wr = cosTable[tableIdx];
        const wi = sinSign * sinTable[tableIdx];
        const or = re[odd];
        const oi = im[odd];
        const tr = wr * or - wi * oi;
        const ti = wr * oi + wi * or;
        re[odd] = re[even] - tr;
        im[odd] = im[even] - ti;
        re[even] += tr;
        im[even] += ti;
        tableIdx += stride;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

function createBluesteinPlan(n) {
  const m = nextPowerOfTwo(2 * n - 1);
  const radixPlan = createRadix2Plan(m);
  const chirpCos = new Float64Array(n);
  const chirpSin = new Float64Array(n);
  const twoN = 2 * n;

  for (let k = 0; k < n; k += 1) {
    const rem = (k * k) % twoN;
    const angle = (Math.PI * rem) / n;
    chirpCos[k] = Math.cos(angle);
    chirpSin[k] = Math.sin(angle);
  }

  const bHatRe = new Float64Array(m);
  const bHatIm = new Float64Array(m);
  bHatRe[0] = chirpCos[0];
  bHatIm[0] = chirpSin[0];
  for (let k = 1; k < n; k += 1) {
    const c = chirpCos[k];
    const s = chirpSin[k];
    bHatRe[k] = c;
    bHatIm[k] = s;
    bHatRe[m - k] = c;
    bHatIm[m - k] = s;
  }
  radix2Transform(bHatRe, bHatIm, radixPlan, false);

  return {
    type: 'bluestein',
    n,
    m,
    radixPlan,
    chirpCos,
    chirpSin,
    bHatRe,
    bHatIm,
    aRe: new Float64Array(m),
    aIm: new Float64Array(m),
  };
}

function getFftPlan(n) {
  let plan = fftPlanCache.get(n);
  if (plan) return plan;
  plan = isPowerOfTwo(n) ? createRadix2Plan(n) : createBluesteinPlan(n);
  if (fftPlanCache.size >= MAX_FFT_PLAN_CACHE) {
    const oldestKey = fftPlanCache.keys().next().value;
    fftPlanCache.delete(oldestKey);
  }
  fftPlanCache.set(n, plan);
  return plan;
}

function bluesteinForward(re, im, plan) {
  const { n, m, radixPlan, chirpCos, chirpSin, bHatRe, bHatIm, aRe, aIm } = plan;
  for (let k = 0; k < n; k += 1) {
    const xr = re[k];
    const xi = im[k];
    const c = chirpCos[k];
    const s = chirpSin[k];
    aRe[k] = xr * c + xi * s;
    aIm[k] = xi * c - xr * s;
  }
  aRe.fill(0, n);
  aIm.fill(0, n);

  radix2Transform(aRe, aIm, radixPlan, false);

  for (let k = 0; k < m; k += 1) {
    const ar = aRe[k];
    const ai = aIm[k];
    const br = bHatRe[k];
    const bi = bHatIm[k];
    aRe[k] = ar * br - ai * bi;
    aIm[k] = ar * bi + ai * br;
  }

  radix2Transform(aRe, aIm, radixPlan, true);

  for (let k = 0; k < n; k += 1) {
    const ar = aRe[k];
    const ai = aIm[k];
    const c = chirpCos[k];
    const s = chirpSin[k];
    re[k] = ar * c + ai * s;
    im[k] = ai * c - ar * s;
  }
}

function runFftInPlace(re, im, plan, inverse) {
  if (plan.type === 'radix2') {
    radix2Transform(re, im, plan, inverse);
    return;
  }
  const n = plan.n;
  if (!inverse) {
    bluesteinForward(re, im, plan);
    return;
  }
  for (let k = 0; k < n; k += 1) {
    im[k] = -im[k];
  }
  bluesteinForward(re, im, plan);
  const invN = 1 / n;
  for (let k = 0; k < n; k += 1) {
    re[k] *= invN;
    im[k] = -im[k] * invN;
  }
}

function reflectIndex(idx, length) {
  if (length <= 1) return 0;
  const period = 2 * (length - 1);
  let r = idx % period;
  if (r < 0) r += period;
  return r < length ? r : period - r;
}

function resolveWindow(window, nFft) {
  if (window == null) return createHannWindow(nFft);
  if (window.length !== nFft) {
    throw new Error(`Window length ${window.length} does not match nFft ${nFft}`);
  }
  return window;
}

/**
 * Compute forward STFT for a single audio channel.
 * Output planes use flat [bin * numFrames + frame] layout with numBins = floor(nFft / 2) + 1.
 */
function stftChannel(signal, nFft, hopLength, window, center = true) {
  if (!signal || typeof signal.length !== 'number' || signal.length < 1) {
    throw new Error('stftChannel requires a non-empty signal array');
  }
  if (!Number.isInteger(nFft) || nFft < 2) {
    throw new Error(`stftChannel requires integer nFft >= 2, got ${nFft}`);
  }
  if (!Number.isInteger(hopLength) || hopLength < 1 || hopLength > nFft) {
    throw new Error(`stftChannel requires integer hopLength in [1, ${nFft}], got ${hopLength}`);
  }
  const win = resolveWindow(window, nFft);
  const useCenter = Boolean(center);
  const pad = useCenter ? Math.floor(nFft / 2) : 0;
  const sigLen = signal.length;
  const paddedLength = sigLen + 2 * pad;
  if (paddedLength < nFft) {
    throw new Error(`Signal length ${sigLen} (padded ${paddedLength}) is shorter than nFft ${nFft}`);
  }

  const numFrames = 1 + Math.floor((paddedLength - nFft) / hopLength);
  const numBins = Math.floor(nFft / 2) + 1;
  const real = new Float32Array(numBins * numFrames);
  const imag = new Float32Array(numBins * numFrames);
  const plan = getFftPlan(nFft);
  const frameRe = new Float64Array(nFft);
  const frameIm = new Float64Array(nFft);

  for (let frame = 0; frame < numFrames; frame += 1) {
    const start = frame * hopLength - pad;
    for (let i = 0; i < nFft; i += 1) {
      const idx = useCenter ? reflectIndex(start + i, sigLen) : start + i;
      const sample = signal[idx];
      frameRe[i] = Number.isFinite(sample) ? sample * win[i] : 0;
      frameIm[i] = 0;
    }

    runFftInPlace(frameRe, frameIm, plan, false);

    for (let bin = 0; bin < numBins; bin += 1) {
      const outIdx = bin * numFrames + frame;
      real[outIdx] = frameRe[bin];
      imag[outIdx] = frameIm[bin];
    }
  }

  return { real, imag, numBins, numFrames, nFft, hopLength, center: useCenter };
}

/**
 * Compute inverse STFT with COLA window-squared normalization.
 * Input planes must use flat [bin * numFrames + frame] layout with numBins = floor(nFft / 2) + 1.
 */
function istftChannel(real, imag, nFft, hopLength, window, targetLength, center = true) {
  if (!Number.isInteger(nFft) || nFft < 2) {
    throw new Error(`istftChannel requires integer nFft >= 2, got ${nFft}`);
  }
  if (!Number.isInteger(hopLength) || hopLength < 1 || hopLength > nFft) {
    throw new Error(`istftChannel requires integer hopLength in [1, ${nFft}], got ${hopLength}`);
  }
  const win = resolveWindow(window, nFft);
  const numBins = Math.floor(nFft / 2) + 1;
  if (!real || !imag || real.length !== imag.length || real.length < numBins || real.length % numBins !== 0) {
    throw new Error(`istftChannel received invalid real/imag plane lengths for nFft ${nFft} (numBins=${numBins})`);
  }

  const useCenter = Boolean(center);
  const numFrames = real.length / numBins;
  const pad = useCenter ? Math.floor(nFft / 2) : 0;
  const expectedPaddedLength = (numFrames - 1) * hopLength + nFft;
  const resolvedLength = targetLength == null
    ? Math.max(0, expectedPaddedLength - 2 * pad)
    : targetLength;
  if (!Number.isInteger(resolvedLength) || resolvedLength < 0) {
    throw new Error(`istftChannel targetLength must be a non-negative integer, got ${targetLength}`);
  }

  const acc = new Float64Array(expectedPaddedLength);
  const winSq = new Float64Array(expectedPaddedLength);
  const plan = getFftPlan(nFft);
  const frameRe = new Float64Array(nFft);
  const frameIm = new Float64Array(nFft);
  const nyquistIsExact = (nFft % 2) === 0;
  const mirrorEnd = nyquistIsExact ? numBins - 1 : numBins;

  for (let frame = 0; frame < numFrames; frame += 1) {
    const dcIdx = frame;
    const dcRe = real[dcIdx];
    frameRe[0] = Number.isFinite(dcRe) ? dcRe : 0;
    frameIm[0] = 0;

    for (let bin = 1; bin < mirrorEnd; bin += 1) {
      const idx = bin * numFrames + frame;
      const re = real[idx];
      const im = imag[idx];
      const safeRe = Number.isFinite(re) ? re : 0;
      const safeIm = Number.isFinite(im) ? im : 0;
      frameRe[bin] = safeRe;
      frameIm[bin] = safeIm;
      frameRe[nFft - bin] = safeRe;
      frameIm[nFft - bin] = -safeIm;
    }

    if (nyquistIsExact) {
      const nyqBin = numBins - 1;
      const nyqRe = real[nyqBin * numFrames + frame];
      frameRe[nyqBin] = Number.isFinite(nyqRe) ? nyqRe : 0;
      frameIm[nyqBin] = 0;
    }

    runFftInPlace(frameRe, frameIm, plan, true);

    const start = frame * hopLength;
    for (let i = 0; i < nFft; i += 1) {
      const w = win[i];
      acc[start + i] += frameRe[i] * w;
      winSq[start + i] += w * w;
    }
  }

  const out = new Float32Array(resolvedLength);
  for (let i = 0; i < resolvedLength; i += 1) {
    const srcIdx = i + pad;
    if (srcIdx >= expectedPaddedLength) break;
    const denom = winSq[srcIdx];
    if (denom > COLA_EPSILON) {
      const val = acc[srcIdx] / denom;
      out[i] = Number.isFinite(val) ? val : 0;
    } else {
      out[i] = 0;
    }
  }

  return out;
}

/**
 * Strictly validate an explicit MDX-Net runtime specification.
 * Never infers nFft from dimF * 2.
 */
function validateMdxSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('MDX spec must be a non-null object');
  }

  const {
    nFft,
    hopLength,
    dimF,
    dimT,
    compensate,
    overlap,
    inputName,
    outputName,
    sampleRate,
    primaryStem,
  } = spec;

  if (!Number.isInteger(nFft) || nFft < MIN_MDX_NFFT || (nFft % 2) !== 0) {
    throw new Error(
      `MDX spec requires explicit even integer nFft >= ${MIN_MDX_NFFT} (must not infer from dimF * 2), got ${nFft}`
    );
  }
  if (!Number.isInteger(hopLength) || hopLength < 1 || hopLength > nFft) {
    throw new Error(`MDX spec requires integer hopLength in [1, ${nFft}], got ${hopLength}`);
  }
  const numBins = Math.floor(nFft / 2) + 1;
  if (!Number.isInteger(dimF) || dimF < 1 || dimF > numBins) {
    throw new Error(`MDX spec requires integer dimF in [1, ${numBins}] for nFft=${nFft}, got ${dimF}`);
  }
  if (!Number.isInteger(dimT) || dimT < 2) {
    throw new Error(`MDX spec requires integer dimT >= 2, got ${dimT}`);
  }
  if (typeof compensate !== 'number' || !Number.isFinite(compensate) || compensate <= 0 || compensate > MAX_MDX_COMPENSATE) {
    throw new Error(`MDX spec requires finite compensate in (0, ${MAX_MDX_COMPENSATE}], got ${compensate}`);
  }
  if (typeof overlap !== 'number' || !Number.isFinite(overlap) || overlap < 0 || overlap > MAX_MDX_OVERLAP) {
    throw new Error(`MDX spec requires finite overlap in [0, ${MAX_MDX_OVERLAP}], got ${overlap}`);
  }
  if (typeof inputName !== 'string' || inputName.trim().length === 0) {
    throw new Error('MDX spec requires non-empty string inputName');
  }
  if (typeof outputName !== 'string' || outputName.trim().length === 0) {
    throw new Error('MDX spec requires non-empty string outputName');
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1) {
    throw new Error(`MDX spec requires positive integer sampleRate, got ${sampleRate}`);
  }
  if (primaryStem !== undefined && !VALID_PRIMARY_STEMS.has(primaryStem)) {
    throw new Error(`MDX spec primaryStem must be "vocals" or "instrumental", got ${String(primaryStem)}`);
  }

  const normalized = {
    nFft,
    hopLength,
    dimF,
    dimT,
    compensate,
    overlap,
    inputName: inputName.trim(),
    outputName: outputName.trim(),
    sampleRate,
    numBins,
  };
  if (primaryStem !== undefined) {
    normalized.primaryStem = primaryStem;
  }
  return Object.freeze(normalized);
}

function buildChunkWindow(chunkSamples, overlap) {
  const win = new Float64Array(chunkSamples);
  if (overlap === 0) {
    win.fill(1);
    return win;
  }
  const scale = (2 * Math.PI) / chunkSamples;
  for (let i = 0; i < chunkSamples; i += 1) {
    const val = 0.5 - 0.5 * Math.cos(scale * (i + 0.5));
    win[i] = val > 1e-6 ? val : 1e-6;
  }
  return win;
}

function extractChunkTensorData(result, expectedLen, expectedDims) {
  let data = result;
  if (result && typeof result === 'object' && !ArrayBuffer.isView(result) && 'data' in result) {
    if (result.dims != null) {
      if (!Array.isArray(result.dims) && !ArrayBuffer.isView(result.dims)) {
        throw new Error('Chunk inference returned invalid dims metadata');
      }
      if (result.dims.length !== expectedDims.length) {
        throw new Error(`Chunk inference returned dims rank ${result.dims.length}, expected ${expectedDims.length}`);
      }
      for (let i = 0; i < expectedDims.length; i += 1) {
        if (result.dims[i] !== expectedDims[i]) {
          throw new Error(
            `Chunk inference returned dims [${Array.from(result.dims).join(', ')}], expected [${expectedDims.join(', ')}]`
          );
        }
      }
    }
    data = result.data;
  }

  if (!(data instanceof Float32Array) && !(data instanceof Float64Array)) {
    throw new Error('Chunk inference must return a Float32Array or Float64Array tensor');
  }
  if (data.length !== expectedLen) {
    throw new Error(`Chunk inference returned tensor length ${data.length}, expected ${expectedLen}`);
  }
  for (let i = 0; i < expectedLen; i += 1) {
    if (!Number.isFinite(data[i])) {
      throw new Error(`Chunk inference returned non-finite value at index ${i}`);
    }
  }
  return data;
}

function computeChunkStarts(workLen, chunkSamples, step) {
  const starts = [];
  if (workLen <= chunkSamples) {
    starts.push(0);
    return starts;
  }
  let pos = 0;
  while (pos + chunkSamples < workLen) {
    starts.push(pos);
    pos += step;
  }
  const lastStart = workLen - chunkSamples;
  if (starts.length === 0 || starts[starts.length - 1] !== lastStart) {
    starts.push(lastStart);
  }
  return starts;
}

/**
 * Execute chunked MDX-Net overlap-add inference over stereo (or duplicated mono) audio.
 * Returns primary and secondary stereo Float32Array stems with exact original duration.
 */
async function runMdxChunkedInference({ channelData, sampleRate, spec, runChunk, signal, onProgress }) {
  assertNotAborted(signal);
  const validated = validateMdxSpec(spec);

  if (sampleRate !== validated.sampleRate) {
    throw new Error(`Sample rate mismatch: audio is ${sampleRate} Hz, spec requires ${validated.sampleRate} Hz`);
  }
  if (typeof runChunk !== 'function') {
    throw new TypeError('runChunk must be a function');
  }
  if (!Array.isArray(channelData) || (channelData.length !== 1 && channelData.length !== 2)) {
    throw new Error('channelData must contain 1 (mono) or 2 (stereo) channel arrays');
  }

  const originalLength = channelData[0] ? channelData[0].length : 0;
  if (originalLength < 1) {
    throw new Error('channelData must contain at least 1 audio frame');
  }
  if (channelData.length === 2 && (!channelData[1] || channelData[1].length !== originalLength)) {
    throw new Error('Stereo channels must have identical length');
  }

  const { nFft, hopLength, dimF, dimT, compensate, overlap, numBins } = validated;
  const chunkSamples = (dimT - 1) * hopLength;
  if (chunkSamples < 1) {
    throw new Error(`MDX chunk size (dimT - 1) * hopLength must be >= 1; got dimT=${dimT}, hopLength=${hopLength}`);
  }

  const srcL = channelData[0];
  const srcR = channelData.length === 2 ? channelData[1] : channelData[0];
  const step = Math.max(1, Math.floor((1 - overlap) * chunkSamples));
  const padLeft = overlap > 0 ? Math.floor(chunkSamples / 2) : 0;
  const minWorkLen = originalLength + 2 * padLeft;
  const workLen = minWorkLen < chunkSamples ? chunkSamples : minWorkLen;

  // Populate paddedL/paddedR directly from caller buffers without holding a duplicate full-length mix copy
  const paddedL = new Float32Array(workLen);
  const paddedR = new Float32Array(workLen);
  for (let i = 0; i < workLen; i += 1) {
    const rIdx = reflectIndex(i - padLeft, originalLength);
    const lSample = srcL[rIdx];
    const rSample = srcR[rIdx];
    paddedL[i] = Number.isFinite(lSample) ? lSample : 0;
    paddedR[i] = Number.isFinite(rSample) ? rSample : 0;
  }

  const chunkStarts = computeChunkStarts(workLen, chunkSamples, step);
  const totalChunks = chunkStarts.length;
  const stftWindow = createHannWindow(nFft);
  const chunkWindow = buildChunkWindow(chunkSamples, overlap);
  const tensorDims = [1, 4, dimF, dimT];
  const planeSize = dimF * dimT;
  const tensorLen = 4 * planeSize;
  const fullSpecLen = numBins * dimT;

  const outAccL = new Float64Array(workLen);
  const outAccR = new Float64Array(workLen);
  const weightSum = new Float64Array(workLen);
  const fullLRe = new Float32Array(fullSpecLen);
  const fullLIm = new Float32Array(fullSpecLen);
  const fullRRe = new Float32Array(fullSpecLen);
  const fullRIm = new Float32Array(fullSpecLen);
  const chunkL = new Float32Array(chunkSamples);
  const chunkR = new Float32Array(chunkSamples);

  for (let c = 0; c < totalChunks; c += 1) {
    assertNotAborted(signal);
    const start = chunkStarts[c];
    chunkL.set(paddedL.subarray(start, start + chunkSamples));
    chunkR.set(paddedR.subarray(start, start + chunkSamples));

    const stftL = stftChannel(chunkL, nFft, hopLength, stftWindow, true);
    const stftR = stftChannel(chunkR, nFft, hopLength, stftWindow, true);
    if (stftL.numFrames !== dimT || stftR.numFrames !== dimT) {
      throw new Error(`Unexpected STFT frame count: got ${stftL.numFrames}, expected dimT=${dimT}`);
    }

    const inputTensor = new Float32Array(tensorLen);
    const p1 = planeSize;
    const p2 = 2 * planeSize;
    const p3 = 3 * planeSize;

    for (let bin = 0; bin < dimF; bin += 1) {
      const rowOffset = bin * dimT;
      inputTensor.set(stftL.real.subarray(rowOffset, rowOffset + dimT), rowOffset);
      inputTensor.set(stftL.imag.subarray(rowOffset, rowOffset + dimT), p1 + rowOffset);
      inputTensor.set(stftR.real.subarray(rowOffset, rowOffset + dimT), p2 + rowOffset);
      inputTensor.set(stftR.imag.subarray(rowOffset, rowOffset + dimT), p3 + rowOffset);
    }

    const rawOut = await runChunk(inputTensor, tensorDims.slice());
    assertNotAborted(signal);
    const outData = extractChunkTensorData(rawOut, tensorLen, tensorDims);

    fullLRe.fill(0);
    fullLIm.fill(0);
    fullRRe.fill(0);
    fullRIm.fill(0);
    for (let bin = 0; bin < dimF; bin += 1) {
      const rowOffset = bin * dimT;
      fullLRe.set(outData.subarray(rowOffset, rowOffset + dimT), rowOffset);
      fullLIm.set(outData.subarray(p1 + rowOffset, p1 + rowOffset + dimT), rowOffset);
      fullRRe.set(outData.subarray(p2 + rowOffset, p2 + rowOffset + dimT), rowOffset);
      fullRIm.set(outData.subarray(p3 + rowOffset, p3 + rowOffset + dimT), rowOffset);
    }

    const recL = istftChannel(fullLRe, fullLIm, nFft, hopLength, stftWindow, chunkSamples, true);
    const recR = istftChannel(fullRRe, fullRIm, nFft, hopLength, stftWindow, chunkSamples, true);

    for (let i = 0; i < chunkSamples; i += 1) {
      const w = chunkWindow[i];
      const dst = start + i;
      outAccL[dst] += recL[i] * w;
      outAccR[dst] += recR[i] * w;
      weightSum[dst] += w;
    }

    if (typeof onProgress === 'function') {
      const completedChunks = c + 1;
      onProgress({
        stage: 'separating',
        completedChunks,
        totalChunks,
        progress: completedChunks / totalChunks,
      });
    }

    await new Promise((r) => setImmediate(r));
    assertNotAborted(signal);
  }

  const primaryL = new Float32Array(originalLength);
  const primaryR = new Float32Array(originalLength);
  const secondaryL = new Float32Array(originalLength);
  const secondaryR = new Float32Array(originalLength);

  for (let i = 0; i < originalLength; i += 1) {
    const pIdx = padLeft + i;
    const w = weightSum[pIdx];
    const rawPL = w > COLA_EPSILON && Number.isFinite(outAccL[pIdx]) ? outAccL[pIdx] / w : 0;
    const rawPR = w > COLA_EPSILON && Number.isFinite(outAccR[pIdx]) ? outAccR[pIdx] / w : 0;
    secondaryL[i] = clampFinite(paddedL[pIdx] - compensate * rawPL, -1, 1);
    secondaryR[i] = clampFinite(paddedR[pIdx] - compensate * rawPR, -1, 1);
    primaryL[i] = clampFinite(rawPL, -1, 1);
    primaryR[i] = clampFinite(rawPR, -1, 1);
  }

  return {
    primary: [primaryL, primaryR],
    secondary: [secondaryL, secondaryR],
    numFrames: originalLength,
    sampleRate: validated.sampleRate,
    chunksProcessed: totalChunks,
    spec: validated,
  };
}

module.exports = {
  parseWavHeader,
  readWavPcm,
  encodeWavPcm16,
  createHannWindow,
  stftChannel,
  istftChannel,
  validateMdxSpec,
  runMdxChunkedInference,
};
