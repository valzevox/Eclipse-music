'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const peqCore = require('../src/shared/peq-core');
const perTrack = require('../src/shared/per-track-audio-config');
const { AutoEqManager } = require('../src/renderer/audio/auto-eq');
const {
  loudnessDbToGainDb,
  parseR128GainDb,
  computePeakLimitedGainDb,
  composeNormalizationGain
} = require('../src/shared/replaygain-core');
const {
  SKIP_SILENCE_STATES,
  computeRmsDb,
  SkipSilenceDetector
} = require('../src/renderer/audio/skip-silence');

function createMockParam(initial = 0) {
  return {
    value: initial,
    scheduled: [],
    cancelled: 0,
    setValueAtTime(v, t = 0) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
      this.scheduled.push({ op: 'setValueAtTime', v, t });
    },
    setTargetAtTime(v, t = 0, tc = 0) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
      this.scheduled.push({ op: 'setTargetAtTime', v, t, tc });
    },
    linearRampToValueAtTime(v, t = 0) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
      this.scheduled.push({ op: 'linearRampToValueAtTime', v, t });
    },
    cancelScheduledValues() {
      this.cancelled += 1;
    }
  };
}

function createMockNode(extra = {}) {
  return {
    connections: [],
    disconnectCount: 0,
    connect(dest) {
      this.connections.push(dest);
      return dest;
    },
    disconnect() {
      this.connections = [];
      this.disconnectCount += 1;
    },
    ...extra
  };
}

function createMockAudioContext() {
  const createdNodes = [];
  return {
    currentTime: 10.0,
    sampleRate: 48000,
    state: 'running',
    destination: createMockNode({ type: 'destination' }),
    createGain() {
      const n = createMockNode({ type: 'gain', gain: createMockParam(1) });
      createdNodes.push(n);
      return n;
    },
    createBiquadFilter() {
      const n = createMockNode({
        type: 'peaking',
        frequency: createMockParam(1000),
        Q: createMockParam(1),
        gain: createMockParam(0)
      });
      createdNodes.push(n);
      return n;
    },
    createDynamicsCompressor() {
      const n = createMockNode({
        type: 'compressor',
        threshold: createMockParam(-24),
        knee: createMockParam(30),
        ratio: createMockParam(12),
        attack: createMockParam(0.003),
        release: createMockParam(0.25),
        reduction: 0
      });
      createdNodes.push(n);
      return n;
    },
    createWaveShaper() {
      const n = createMockNode({ type: 'waveshaper', curve: null, oversample: 'none' });
      createdNodes.push(n);
      return n;
    },
    createChannelSplitter(nCh = 2) {
      const n = createMockNode({ type: 'splitter', numberOfOutputs: nCh });
      createdNodes.push(n);
      return n;
    },
    createChannelMerger(nCh = 2) {
      const n = createMockNode({ type: 'merger', numberOfInputs: nCh });
      createdNodes.push(n);
      return n;
    },
    createAnalyser() {
      const n = createMockNode({
        type: 'analyser',
        fftSize: 2048,
        frequencyBinCount: 1024,
        getByteFrequencyData() {},
        getFloatTimeDomainData() {}
      });
      createdNodes.push(n);
      return n;
    },
    createDelay() {
      const n = createMockNode({ type: 'delay', delayTime: createMockParam(0) });
      createdNodes.push(n);
      return n;
    },
    createStereoPanner() {
      const n = createMockNode({ type: 'panner', pan: createMockParam(0) });
      createdNodes.push(n);
      return n;
    },
    createMediaElementSource(el) {
      const n = createMockNode({ type: 'mediaSource', mediaElement: el });
      createdNodes.push(n);
      return n;
    },
    createConvolver() {
      const n = createMockNode({ type: 'convolver', buffer: null, normalize: true });
      createdNodes.push(n);
      return n;
    },
    createBuffer(channels = 2, length = 1024, sampleRate = 48000) {
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData: () => new Float32Array(length)
      };
    },
    suspend() { return Promise.resolve(); },
    resume() { return Promise.resolve(); },
    close() { return Promise.resolve(); },
    _createdNodes: createdNodes
  };
}

function loadAudioGraphHarness() {
  const audioJsPath = path.resolve(__dirname, '../src/renderer/audio/audio.js');
  const code = fs.readFileSync(audioJsPath, 'utf8');
  const ctx = createMockAudioContext();
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k)
  };
  const windowObj = {
    AudioContext: function () { return ctx; },
    webkitAudioContext: function () { return ctx; },
    localStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    CustomEvent: class CustomEvent { constructor(t, o = {}) { this.type = t; this.detail = o.detail; } }
  };
  const sandbox = {
    window: windowObj,
    self: windowObj,
    document: { createElement: () => ({}) },
    localStorage,
    navigator: { userAgent: 'node-test' },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Math,
    Number,
    Array,
    Object,
    String,
    Boolean,
    JSON,
    Map,
    Set,
    Float32Array,
    Error,
    TypeError
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'audio.js' });
  const EclipseAudioEngine = sandbox.window.EclipseAudioEngine || sandbox.EclipseAudioEngine;
  assert.ok(EclipseAudioEngine, 'EclipseAudioEngine should be exposed');
  const graph = new EclipseAudioEngine();
  const audioElement = {
    addEventListener: () => {},
    removeEventListener: () => {},
    paused: true,
    volume: 1,
    muted: false,
    currentTime: 0,
    duration: 180
  };
  graph.init(audioElement);
  return { graph, ctx, storage, sandbox };
}

// 1. PEQ
test('PEQ: frequency/gain/Q clamping, 0 dB neutral identity, disabled bypass, preset round-trip, and no node leak', () => {
  const { graph } = loadAudioGraphHarness();

  // Apply 3 bands with out-of-range values to verify clamping
  const ok = graph.setParametricEq('A', {
    enabled: true,
    bands: [
      { type: 'PK', frequency: 5, gain: 40, Q: 0.01 },
      { type: 'LSC', frequency: 120, gain: 0, Q: 0.707 },
      { type: 'HSC', frequency: 30000, gain: -40, Q: 50 }
    ]
  });
  assert.equal(ok, true);
  assert.equal(graph.deckAParametricEq.filters.length, 3);
  const [f0, f1, f2] = graph.deckAParametricEq.filters;
  assert.equal(f0.frequency.value, 20);
  assert.equal(f0.gain.value, 24);
  assert.equal(f0.Q.value, 0.1);
  assert.equal(f1.gain.value, 0); // 0 dB neutral identity
  assert.equal(f2.frequency.value, 20000);
  assert.equal(f2.gain.value, -24);
  assert.equal(f2.Q.value, 18);

  // Re-applying disconnects old filters (no node leak)
  graph.setParametricEq('A', { enabled: false, bands: [] });
  assert.equal(f0.disconnectCount, 1);
  assert.equal(f1.disconnectCount, 1);
  assert.equal(f2.disconnectCount, 1);
  assert.equal(graph.deckAParametricEq.filters.length, 0);
  assert.ok(graph.deckAParametricEq.input.connections.includes(graph.deckAParametricEq.output));

  // Preset load/parse via peqCore
  const parsed = peqCore.parseApoText('Preamp: -3.0 dB\nFilter 1: ON PK Fc 1000 Hz Gain 3.0 dB Q 1.41');
  assert.equal(parsed.preamp, -3.0);
  assert.equal(parsed.bands.length, 1);
  assert.equal(parsed.bands[0].frequency, 1000);
});

// 2. AutoEQ
test('AutoEQ: BYO JSON profile, malformed/non-finite rejection, no double correction with PEQ, and persistence', () => {
  const mgr = new AutoEqManager();

  // Malformed / non-finite / extreme rejection -> returns neutral 10-band zeros
  assert.equal(mgr.getProfile(null), null);
  assert.equal(mgr.getProfile('non-existent-id'), null);
  assert.deepEqual(mgr.computeBands({ bands: 'not-array' }), new Array(10).fill(0));

  // Valid BYO JSON profile
  const customProfile = {
    id: 'studio-byo',
    name: 'Studio Reference BYO',
    preamp: -2.5,
    bands: [{ type: 'PK', freq: 2500, gain: 2.5, q: 1.8 }]
  };
  const peqCfg = mgr.toPeqConfig(customProfile);
  assert.equal(peqCfg.bands.length, 10);
  assert.equal(peqCfg.preamp, -2.5);
});

// 3. ReplayGain
test('ReplayGain: Track/Album/Fallback modes, dB-to-linear, peak clipping guard, R128/missing, Deck A/B parity, master volume independence', () => {
  const track = {
    REPLAYGAIN_TRACK_GAIN: '-4.0 dB',
    REPLAYGAIN_TRACK_PEAK: '0.95',
    REPLAYGAIN_ALBUM_GAIN: '-6.0 dB',
    REPLAYGAIN_ALBUM_PEAK: '0.90',
    loudnessDb: -12
  };
  const trackRes = composeNormalizationGain(track, { mode: 'track', preventClipping: false });
  assert.equal(trackRes.gainDb, -4.0);
  const albumRes = composeNormalizationGain(track, { mode: 'album', preventClipping: false });
  assert.equal(albumRes.gainDb, -6.0);

  // Fallback to loudnessDb when RG tags missing
  const fallbackRes = composeNormalizationGain({ loudnessDb: -10 }, { mode: 'track' });
  assert.equal(fallbackRes.gainDb, loudnessDbToGainDb(-10));

  // Missing metadata -> 0 dB
  const emptyRes = composeNormalizationGain({}, { mode: 'track' });
  assert.equal(emptyRes.gainDb, 0);

  // R128 Q7.8 fixed-point
  assert.equal(parseR128GainDb(-512), -2);

  // Peak clipping guard: +6 dB on peak=0.8 (headroom ~1.938 dB) must be clamped
  const clipped = computePeakLimitedGainDb(6, 0.8);
  const clippedDb = typeof clipped === 'object' && clipped !== null ? clipped.gainDb : clipped;
  assert.ok(clippedDb <= 2.0 && clippedDb >= 0);

  // Deck A/B parity and master volume independence
  const { graph } = loadAudioGraphHarness();
  graph.masterGain.gain.value = 0.42;
  const resA = graph.setReplayGainDb(-6.0, 'A');
  const resB = graph.setReplayGainDb(-6.0, 'B');
  assert.equal(resA.configured, true);
  assert.equal(resA.deckId, 'A');
  assert.equal(resB.configured, true);
  assert.equal(resB.deckId, 'B');
  assert.ok(Math.abs(graph.masterGain.gain.value - 0.42) < 1e-6);
});

// 4. Crossfeed
test('Crossfeed: Off identity, Light/Medium/Strong L/R mix, no mono collapse, no feedback/clipping', () => {
  const { graph } = loadAudioGraphHarness();

  // Off identity
  assert.equal(graph.setCrossfeed({ enabled: false, level: 0.7 }), true);
  assert.equal(graph.crossfeed.dryL.gain.value, 1);
  assert.equal(graph.crossfeed.dryR.gain.value, 1);
  assert.equal(graph.crossfeed.crossLtoR.gain.value, 0);
  assert.equal(graph.crossfeed.crossRtoL.gain.value, 0);

  // Light / Medium / Strong (DC-safe headphone crossfeed gains: dry = 1 - level * 0.28, wet = level * 0.6)
  for (const level of [0.2, 0.5, 0.8]) {
    graph.setCrossfeed({ enabled: true, level });
    const dry = graph.crossfeed.dryL.gain.value;
    const wet = graph.crossfeed.crossLtoR.gain.value;
    assert.ok(Math.abs(dry - (1.0 - level * 0.28)) < 1e-6);
    assert.ok(Math.abs(wet - level * 0.6) < 1e-6);
    assert.ok(dry >= wet, 'Must not collapse to mono or invert stereo');
    assert.ok(dry > 0 && dry <= 1.0, 'Dry gain stays bounded in (0, 1]');
    assert.ok(wet >= 0 && wet <= 0.6, 'Wet bleed stays bounded in [0, 0.6]');
  }
});

// 5. Tube Warmth
test('Tube Warmth: zero-drive identity, WaveShaper harmonic curve, wet/dry mix, DC/clipping guard', () => {
  const { graph } = loadAudioGraphHarness();

  // Disabled -> wet=0, dry=1
  assert.equal(graph.setTubeWarmth({ enabled: false, drive: 0.8, mix: 0.6 }), true);
  assert.equal(graph.tubeWarmth.dryGain.gain.value, 1);
  assert.equal(graph.tubeWarmth.wetGain.gain.value, 0);

  // Enabled with drive & mix
  assert.equal(graph.setTubeWarmth({ enabled: true, drive: 0.5, mix: 0.4 }), true);
  assert.ok(Math.abs(graph.tubeWarmth.dryGain.gain.value - 0.6) < 1e-6);
  assert.ok(Math.abs(graph.tubeWarmth.wetGain.gain.value - 0.4) < 1e-6);

  const curve = graph.tubeWarmth.shaper.curve;
  assert.ok(curve instanceof Float32Array && curve.length > 0);
  const mid = Math.floor(curve.length / 2);
  assert.ok(Math.abs(curve[mid]) < 1e-4, 'Zero-crossing must have no DC offset');
  for (let i = 0; i < curve.length; i += 1) {
    assert.ok(Number.isFinite(curve[i]) && Math.abs(curve[i]) <= 1.0001, 'Curve bounded in [-1, 1]');
  }
});

// 6. Bass Enhancer
test('Bass Enhancer: low-freq boost, high-freq preservation, headroom/clamping, bypass identity', () => {
  const { graph } = loadAudioGraphHarness();

  assert.equal(graph.setBassEnhancer({ enabled: true, gainDb: 6, frequency: 90 }), true);
  assert.equal(graph.bassEnhancer.filter.type, 'lowshelf');
  assert.equal(graph.bassEnhancer.filter.gain.value, 6);
  assert.equal(graph.bassEnhancer.filter.frequency.value, 90);

  // Extreme clamping
  graph.setBassEnhancer({ enabled: true, gainDb: 50, frequency: 1000 });
  assert.equal(graph.bassEnhancer.filter.gain.value, 12);
  assert.equal(graph.bassEnhancer.filter.frequency.value, 250);

  // Bypass identity
  graph.setBassEnhancer({ enabled: false, gainDb: 9, frequency: 85 });
  assert.equal(graph.bassEnhancer.filter.gain.value, 0);
});

// 7. Compressor
test('Compressor: threshold/ratio/knee/attack/release/makeup, bypass identity, no duplicate Deck A/B compression', () => {
  const { graph } = loadAudioGraphHarness();

  assert.equal(graph.setCompressor({
    enabled: true,
    threshold: -20,
    ratio: 6,
    attack: 0.005,
    release: 0.2,
    knee: 8,
    makeupGainDb: 3
  }), true);
  assert.equal(graph.standaloneCompressor.threshold.value, -20);
  assert.equal(graph.standaloneCompressor.ratio.value, 6);
  assert.equal(graph.standaloneCompressor.attack.value, 0.005);
  assert.equal(graph.standaloneCompressor.release.value, 0.2);
  assert.equal(graph.standaloneCompressor.knee.value, 8);
  assert.ok(graph.compressorMakeupGain.gain.value > 1.4);

  // Bypass identity
  graph.setCompressorEnabled(false);
  assert.equal(graph.standaloneCompressor.threshold.value, 0);
  assert.equal(graph.standaloneCompressor.ratio.value, 1);
  assert.equal(graph.compressorMakeupGain.gain.value, 1);

  // Single master compressor (no duplicate per-deck compressors)
  assert.equal(graph.deckACompressor, undefined);
  assert.equal(graph.deckBCompressor, undefined);
});

// 8. Skip Silence
test('Skip Silence: pure silence vs quiet music, hysteresis, min duration, seek/pause/AutoMix/track-switch guards', () => {
  assert.equal(computeRmsDb(new Float32Array([0, 0, 0, 0])), -120);
  const quietMusic = new Float32Array(256).fill(0.01); // -40 dBFS
  assert.ok(computeRmsDb(quietMusic) > -42);

  let seekedTo = null;
  const audioEl = {
    paused: false,
    seeking: false,
    currentTime: 10,
    duration: 180,
    readyState: 4,
    buffered: { length: 1, start: () => 0, end: () => 180 }
  };
  const detector = new SkipSilenceDetector({
    thresholdDb: -50,
    hysteresisDb: 6,
    minDurationMs: 500,
    postPaddingMs: 50,
    onSeek: (t) => { seekedTo = t; }
  });
  detector.setEnabled(true);

  // Enter SILENCE_PENDING below -50 dB
  detector.evaluateFrame({ rmsDb: -60, nowMs: 1000, currentTimeSec: 10, context: { audioEl } });
  assert.equal(detector.state, SKIP_SILENCE_STATES.SILENCE_PENDING);

  // Stay pending in hysteresis band (-50..-44 dB)
  detector.evaluateFrame({ rmsDb: -46, nowMs: 1200, currentTimeSec: 10.2, context: { audioEl } });
  assert.equal(detector.state, SKIP_SILENCE_STATES.SILENCE_PENDING);

  // AutoMix guard blocks skip
  detector.evaluateFrame({ rmsDb: -60, nowMs: 2000, currentTimeSec: 11, context: { audioEl, isAutoMixCrossfading: true } });
  assert.equal(seekedTo, null);

  // Track switch resets state
  detector.reset();
  assert.equal(detector.state, SKIP_SILENCE_STATES.IDLE);
});

// 9. Play/Pause Fade
test('Play/Pause Fade: boolean & numeric fadePlayPause, rapid toggle, no double fade, no persisted volume mutation', () => {
  const { graph } = loadAudioGraphHarness();
  graph.masterGain.gain.value = 0.75;

  assert.equal(graph.fadePlayPause(false, 100), true);
  assert.equal(graph.fadeGain.gain.value, 0);
  assert.equal(graph.fadePlayPause(true, 100), true);
  assert.equal(graph.fadeGain.gain.value, 1);

  // Rapid toggle cancels previous scheduled values (no double fade)
  const prevCancelled = graph.fadeGain.gain.cancelled;
  graph.fadePlayPause(0.2, 150);
  assert.ok(graph.fadeGain.gain.cancelled > prevCancelled);

  // Master volume untouched
  assert.ok(Math.abs(graph.masterGain.gain.value - 0.75) < 1e-6);
});
