// tools/audio-fx-qa/generate-qa-fixtures.js
// Node.js / QA fixture generator / Eclipse PC / Pure RIFF-WAVE 44.1kHz 16-bit stereo
'use strict';

const fs = require('fs');
const path = require('path');

const SAMPLE_RATE = 44100;
const CHANNELS = 2;
const BITS_PER_SAMPLE = 16;

function parseArgs(argv) {
  let outDir = path.join(__dirname, 'output');
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith('--out=')) {
      outDir = path.resolve(argv[i].slice('--out='.length));
    }
  }
  return { outDir };
}

function createMulberry32(seed) {
  let state = seed >>> 0;
  return function nextFloat() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dbToLinear(db) {
  return Math.pow(10, db / 20);
}

function clampSample(v) {
  if (v > 1) return 1;
  if (v < -1) return -1;
  return v;
}

function encodeStereoWavPcm16(left, right, sampleRate = SAMPLE_RATE) {
  const frameCount = left.length;
  const dataBytes = frameCount * CHANNELS * (BITS_PER_SAMPLE / 8);
  const buffer = Buffer.alloc(44 + dataBytes);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(CHANNELS, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * CHANNELS * (BITS_PER_SAMPLE / 8), 28);
  buffer.writeUInt16LE(CHANNELS * (BITS_PER_SAMPLE / 8), 32);
  buffer.writeUInt16LE(BITS_PER_SAMPLE, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < frameCount; i += 1) {
    const l = clampSample(left[i]);
    const r = clampSample(right[i]);
    buffer.writeInt16LE(Math.round(l * 32767), offset);
    buffer.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }
  return buffer;
}

function applyEdgeFade(left, right, fadeMs = 15) {
  const fadeSamples = Math.min(Math.floor((fadeMs / 1000) * SAMPLE_RATE), Math.floor(left.length / 4));
  for (let i = 0; i < fadeSamples; i += 1) {
    const gain = i / fadeSamples;
    left[i] *= gain;
    right[i] *= gain;
    const tail = left.length - 1 - i;
    left[tail] *= gain;
    right[tail] *= gain;
  }
}

function generateFixture1() {
  const durationSec = 5;
  const total = durationSec * SAMPLE_RATE;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const rand = createMulberry32(0x1001);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  const toneGain = dbToLinear(-12);
  const pinkGain = dbToLinear(-20);

  for (let i = 0; i < total; i += 1) {
    const t = i / SAMPLE_RATE;
    const white = rand() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;

    const sample = toneGain * Math.sin(2 * Math.PI * 1000 * t) + pinkGain * pink;
    left[i] = sample;
    right[i] = sample;
  }
  applyEdgeFade(left, right);
  return { filename: '01-flat-1khz-pink.wav', left, right };
}

function generateFixture2() {
  const durationSec = 5;
  const total = durationSec * SAMPLE_RATE;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const lowGain = dbToLinear(-9);
  const highGain = dbToLinear(-12);

  for (let i = 0; i < total; i += 1) {
    const t = i / SAMPLE_RATE;
    const sample =
      lowGain * Math.sin(2 * Math.PI * 60 * t) +
      highGain * Math.sin(2 * Math.PI * 2000 * t);
    left[i] = sample;
    right[i] = sample;
  }
  applyEdgeFade(left, right);
  return { filename: '02-lowfreq-60hz-2khz.wav', left, right };
}

function generateFixture3() {
  const durationSec = 5;
  const total = durationSec * SAMPLE_RATE;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const impulseGain = dbToLinear(-3);
  const rightToneGain = dbToLinear(-12);
  const impulseInterval = Math.floor(0.5 * SAMPLE_RATE);
  const impulseWidth = Math.floor(0.012 * SAMPLE_RATE);

  for (let i = 0; i < total; i += 1) {
    const t = i / SAMPLE_RATE;
    const posInCycle = i % impulseInterval;
    if (posInCycle < impulseWidth) {
      const env = Math.exp(-posInCycle / (0.002 * SAMPLE_RATE));
      left[i] = impulseGain * env * Math.sin(2 * Math.PI * 1200 * (posInCycle / SAMPLE_RATE));
    } else {
      left[i] = 0;
    }
    right[i] = rightToneGain * Math.sin(2 * Math.PI * 440 * t);
  }
  applyEdgeFade(left, right);
  return { filename: '03-stereo-lr-isolation.wav', left, right };
}

function generateFixture4() {
  const durationSec = 6;
  const total = durationSec * SAMPLE_RATE;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const quietGain = dbToLinear(-24);
  const loudGain = dbToLinear(-2);

  for (let i = 0; i < total; i += 1) {
    const t = i / SAMPLE_RATE;
    const seg = Math.floor(t);
    const inBurst = seg === 1 || seg === 3 || seg === 5;
    const gain = inBurst && (t - seg) < 0.35 ? loudGain : quietGain;
    const sample = gain * Math.sin(2 * Math.PI * 330 * t);
    left[i] = sample;
    right[i] = sample;
  }
  applyEdgeFade(left, right);
  return { filename: '04-compressor-dynamic.wav', left, right };
}

function generateFixture5() {
  const durationSec = 6;
  const total = durationSec * SAMPLE_RATE;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const silenceFloorGain = dbToLinear(-60);
  const quietSignalGain = dbToLinear(-36);
  const rand = createMulberry32(0x5005);

  for (let i = 0; i < total; i += 1) {
    const t = i / SAMPLE_RATE;
    const dither = (rand() * 2 - 1) * silenceFloorGain;
    const sample = t >= 3.0 ? quietSignalGain * Math.sin(2 * Math.PI * 880 * t) + dither : dither;
    left[i] = sample;
    right[i] = sample;
  }
  applyEdgeFade(left, right);
  return { filename: '05-silence-and-quiet.wav', left, right };
}

function generateFixture6() {
  const durationSec = 6;
  const total = durationSec * SAMPLE_RATE;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const gain = dbToLinear(-10);

  for (let i = 0; i < total; i += 1) {
    const t = i / SAMPLE_RATE;
    const sample = gain * Math.sin(2 * Math.PI * 523.25 * t);
    left[i] = sample;
    right[i] = sample;
  }
  applyEdgeFade(left, right);
  return { filename: '06-fade-transition.wav', left, right };
}

function generateFixture7() {
  const durationSec = 8;
  const total = durationSec * SAMPLE_RATE;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const chords = [
    [130.81, 196.00, 261.63, 329.63, 392.00],
    [110.00, 164.81, 220.00, 261.63, 329.63],
    [87.31, 130.81, 174.61, 220.00, 261.63],
    [98.00, 146.83, 196.00, 246.94, 293.66],
  ];
  const baseGain = dbToLinear(-14);

  for (let i = 0; i < total; i += 1) {
    const t = i / SAMPLE_RATE;
    const chordIdx = Math.min(chords.length - 1, Math.floor(t / 2));
    const chord = chords[chordIdx];
    const localT = t - chordIdx * 2;
    const env = Math.min(1, localT / 0.04) * Math.min(1, (2 - localT) / 0.06);

    let l = 0;
    let r = 0;
    for (let k = 0; k < chord.length; k += 1) {
      const f = chord[k];
      const partial = Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(2 * Math.PI * f * 2 * t);
      const pan = (k / (chord.length - 1)) * 2 - 1;
      l += partial * (1 - 0.25 * pan);
      r += partial * (1 + 0.25 * pan);
    }
    const scale = (baseGain * env) / chord.length;
    left[i] = l * scale;
    right[i] = r * scale;
  }
  applyEdgeFade(left, right);
  return { filename: '07-fullband-music-like.wav', left, right };
}

function main() {
  const { outDir } = parseArgs(process.argv);
  fs.mkdirSync(outDir, { recursive: true });

  const generators = [
    generateFixture1,
    generateFixture2,
    generateFixture3,
    generateFixture4,
    generateFixture5,
    generateFixture6,
    generateFixture7,
  ];

  for (const generate of generators) {
    const { filename, left, right } = generate();
    const wav = encodeStereoWavPcm16(left, right, SAMPLE_RATE);
    const targetPath = path.join(outDir, filename);
    fs.writeFileSync(targetPath, wav);
    console.log(`Generated ${filename} (${wav.length} bytes)`);
  }
}

main();
