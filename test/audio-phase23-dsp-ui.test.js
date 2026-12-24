// test/audio-phase23-dsp-ui.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const peqCore = require('../src/shared/peq-core');
const replayGainCore = require('../src/shared/replaygain-core');
const { AutoEqManager } = require('../src/renderer/audio/auto-eq');

function createMockParam(initial = 0) {
  return {
    value: initial,
    scheduled: [],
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
    cancelScheduledValues() {}
  };
}

function createMockNode(extra = {}) {
  return {
    connections: [],
    portConnections: [],
    disconnectCount: 0,
    connect(dest, outputIndex = 0, inputIndex = 0) {
      this.connections.push(dest);
      this.portConnections.push({ dest, outputIndex, inputIndex });
      return dest;
    },
    disconnect(target) {
      if (target === undefined) {
        this.connections = [];
        this.portConnections = [];
      } else {
        this.connections = this.connections.filter((d) => d !== target);
        this.portConnections = this.portConnections.filter((c) => c.dest !== target);
      }
      this.disconnectCount += 1;
    },
    ...extra
  };
}

function createMockAudioContext() {
  return {
    currentTime: 2.0,
    sampleRate: 48000,
    state: 'running',
    destination: createMockNode({ kind: 'destination' }),
    resume() { return Promise.resolve(); },
    suspend() { return Promise.resolve(); },
    close() { this.state = 'closed'; return Promise.resolve(); },
    createGain() {
      return createMockNode({ kind: 'GainNode', gain: createMockParam(1.0) });
    },
    createBiquadFilter() {
      return createMockNode({
        kind: 'BiquadFilterNode',
        type: 'peaking',
        frequency: createMockParam(1000),
        Q: createMockParam(1.0),
        gain: createMockParam(0)
      });
    },
    createWaveShaper() {
      return createMockNode({ kind: 'WaveShaperNode', curve: null, oversample: 'none' });
    },
    createDynamicsCompressor() {
      return createMockNode({
        kind: 'DynamicsCompressorNode',
        threshold: createMockParam(-24),
        knee: createMockParam(30),
        ratio: createMockParam(12),
        attack: createMockParam(0.003),
        release: createMockParam(0.25),
        reduction: 0
      });
    },
    createDelay(maxDelayTime = 1.0) {
      return createMockNode({
        kind: 'DelayNode',
        maxDelayTime,
        delayTime: createMockParam(0)
      });
    },
    createConvolver() {
      return createMockNode({ kind: 'ConvolverNode', buffer: null });
    },
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData(ch) { return data[ch]; }
      };
    },
    createAnalyser() {
      return createMockNode({
        kind: 'AnalyserNode',
        fftSize: 2048,
        smoothingTimeConstant: 0.8,
        getFloatTimeDomainData() {},
        getByteFrequencyData() {}
      });
    },
    createPanner() {
      return createMockNode({
        kind: 'PannerNode',
        positionX: createMockParam(0),
        positionY: createMockParam(0),
        positionZ: createMockParam(1),
        setPosition(x, y, z) {
          this.positionX.value = x;
          this.positionY.value = y;
          this.positionZ.value = z;
        }
      });
    },
    createChannelSplitter(numberOfOutputs = 2) {
      return createMockNode({ kind: 'ChannelSplitterNode', numberOfOutputs });
    },
    createChannelMerger(numberOfInputs = 2) {
      return createMockNode({ kind: 'ChannelMergerNode', numberOfInputs });
    },
    createOscillator() {
      return createMockNode({
        kind: 'OscillatorNode',
        type: 'sine',
        frequency: createMockParam(0.1),
        start() {},
        stop() {}
      });
    },
    createMediaElementSource(el) {
      return createMockNode({ kind: 'MediaElementAudioSourceNode', mediaElement: el });
    }
  };
}

function createStorage(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    _store: store,
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); }
  };
}

function loadRendererHarness({ storageSeed = {}, withEngine = true } = {}) {
  const storage = createStorage(storageSeed);
  const listeners = new Map();
  const windowObj = {
    localStorage: storage,
    AudioContext: function MockAudioContext() { return createMockAudioContext(); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((x) => x !== fn));
    },
    dispatchEvent(ev) {
      const list = listeners.get(ev && ev.type) || [];
      for (const fn of list) fn(ev);
      return true;
    },
    CustomEvent: class CustomEvent {
      constructor(type, opts = {}) {
        this.type = type;
        this.detail = opts.detail;
      }
    }
  };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: null,
    localStorage: storage,
    document: {
      readyState: 'loading',
      addEventListener() {},
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    },
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Map,
    Set,
    Float32Array,
    Promise,
    Error,
    TypeError,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  sandbox.globalThis = sandbox;
  windowObj.globalThis = sandbox;
  vm.createContext(sandbox);

  const loadScript = (relPath) => {
    const full = path.resolve(__dirname, '..', relPath);
    const code = fs.readFileSync(full, 'utf8');
    vm.runInContext(code, sandbox, { filename: path.basename(full) });
  };

  loadScript('src/shared/replaygain-core.js');
  loadScript('src/shared/peq-core.js');
  loadScript('src/renderer/audio/auto-eq.js');
  loadScript('src/renderer/audio/audio.js');
  loadScript('src/renderer/modules/port-features.js');

  let engine = null;
  if (withEngine) {
    engine = new windowObj.EclipseAudioEngine();
    windowObj.audioEngine = engine;
    const audioEl = {
      paused: false,
      duration: 180,
      volume: 1,
      muted: false,
      addEventListener() {},
      removeEventListener() {},
      pause() { this.paused = true; }
    };
    engine.init(audioEl);
  }

  return { window: windowObj, storage, engine };
}

test('Crossfeed: controller preset/level persistence across disable + audio.js Q=0.707, ITD delays, bypass & ordering', () => {
  const { window, engine } = loadRendererHarness();
  const cfCtrl = window.EclipseCrossfeed;
  const cf = engine.crossfeed;

  // Topology checks: Q=0.707 lowpass + 0.25 ms interaural delay lines (maxDelay 0.01)
  assert.equal(cf.lowpassL.type, 'lowpass');
  assert.equal(cf.lowpassR.type, 'lowpass');
  assert.ok(Math.abs(cf.lowpassL.Q.value - 0.707) < 1e-4);
  assert.ok(Math.abs(cf.lowpassR.Q.value - 0.707) < 1e-4);
  assert.ok(cf.delayLtoR && cf.delayRtoL, 'crossfeed must instantiate ITD delay nodes');
  assert.equal(cf.delayLtoR.maxDelayTime, 0.01);
  assert.equal(cf.delayRtoL.maxDelayTime, 0.01);
  assert.ok(Math.abs(cf.delayLtoR.delayTime.value - 0.00025) < 1e-6);
  assert.ok(Math.abs(cf.delayRtoL.delayTime.value - 0.00025) < 1e-6);
  assert.ok(cf.lowpassL.connections.includes(cf.delayLtoR));
  assert.ok(cf.delayLtoR.connections.includes(cf.crossLtoR));
  assert.ok(cf.lowpassR.connections.includes(cf.delayRtoL));
  assert.ok(cf.delayRtoL.connections.includes(cf.crossRtoL));

  // Default disabled bypass identity
  assert.equal(cfCtrl.getState().enabled, false);
  assert.equal(cf.dryL.gain.value, 1);
  assert.equal(cf.dryR.gain.value, 1);
  assert.equal(cf.crossLtoR.gain.value, 0);
  assert.equal(cf.crossRtoL.gain.value, 0);

  // Enable and compare Light < Medium < Strong bleed ordering
  const bleeds = {};
  for (const preset of ['light', 'medium', 'strong']) {
    const st = cfCtrl.setPreset(preset);
    assert.equal(st.preset, preset);
    cfCtrl.setEnabled(true);
    bleeds[preset] = cf.crossLtoR.gain.value;
    assert.equal(cf.crossLtoR.gain.value, cf.crossRtoL.gain.value);
    assert.ok(Math.abs(cf.dryL.gain.value - (1.0 - st.level * 0.28)) < 1e-6);
    assert.ok(Math.abs(cf.crossLtoR.gain.value - st.level * 0.6) < 1e-6);
    assert.equal(cf.lowpassL.frequency.value, st.cutoffHz);
    assert.equal(cf.lowpassR.frequency.value, st.cutoffHz);
  }
  assert.ok(bleeds.light < bleeds.medium && bleeds.medium < bleeds.strong);

  // setLevel updates level and nearest preset label
  const custom = cfCtrl.setLevel(0.8);
  assert.equal(custom.level, 0.8);
  assert.equal(custom.preset, 'strong');

  // Disabling bypasses audio graph while preserving saved level & preset
  cfCtrl.setEnabled(false);
  const afterOff = cfCtrl.getState();
  assert.equal(afterOff.enabled, false);
  assert.equal(afterOff.level, 0.8);
  assert.equal(afterOff.preset, 'strong');
  assert.equal(cf.dryL.gain.value, 1);
  assert.equal(cf.dryR.gain.value, 1);
  assert.equal(cf.crossLtoR.gain.value, 0);
  assert.equal(cf.crossRtoL.gain.value, 0);
});

test('spatialPanner: completely bypassed when 8D is OFF to preserve L/R stereo, connected only when ON', () => {
  const { engine } = loadRendererHarness();
  assert.equal(engine.spatial8dSettings.enabled, false);
  assert.ok(engine.analyserNode.connections.includes(engine.outputProtection));
  assert.ok(!engine.analyserNode.connections.includes(engine.spatialPanner));
  assert.equal(engine.spatialPanner.positionZ.value, 1);

  engine.setSpatial8d({ enabled: true });
  assert.ok(engine.analyserNode.connections.includes(engine.spatialPanner));
  assert.ok(engine.spatialPanner.connections.includes(engine.outputProtection));
  assert.ok(!engine.analyserNode.connections.includes(engine.outputProtection));

  engine.setSpatial8d({ enabled: false });
  assert.ok(engine.analyserNode.connections.includes(engine.outputProtection));
  assert.ok(!engine.analyserNode.connections.includes(engine.spatialPanner));
  assert.equal(engine.spatialPanner.positionX.value, 0);
  assert.equal(engine.spatialPanner.positionY.value, 0);
  assert.equal(engine.spatialPanner.positionZ.value, 1);
});

test('Center Vocal Reduction: bypass identity, symmetric M/S band-targeted (160 Hz-6.5 kHz) cancellation, dispose cleanup', () => {
  const { window, engine } = loadRendererHarness();
  const cvCtrl = window.EclipseCenterVocal;
  const vr = engine.midVocalReducer;

  // Wired between normGain and crossfeed.input
  assert.ok(engine.normGain.connections.includes(vr.input));
  assert.ok(vr.output.connections.includes(engine.crossfeed.input));

  // Default bypass identity
  assert.equal(cvCtrl.getState().enabled, false);
  assert.equal(vr.dryGain.gain.value, 1);
  assert.equal(vr.wetGain.gain.value, 0);
  assert.equal(vr.invertGain.gain.value, 0);

  // Symmetric M/S matrix + band-pass bounds
  assert.equal(vr.midL.gain.value, 0.5);
  assert.equal(vr.midR.gain.value, 0.5);
  assert.equal(vr.highpass.type, 'highpass');
  assert.equal(vr.highpass.frequency.value, 160);
  assert.ok(Math.abs(vr.highpass.Q.value - 0.707) < 1e-4);
  assert.equal(vr.lowpass.type, 'lowpass');
  assert.equal(vr.lowpass.frequency.value, 6500);
  assert.ok(Math.abs(vr.lowpass.Q.value - 0.707) < 1e-4);
  assert.ok(vr.invertGain.portConnections.some((c) => c.dest === vr.merger && c.inputIndex === 0));
  assert.ok(vr.invertGain.portConnections.some((c) => c.dest === vr.merger && c.inputIndex === 1));

  // Enable and tune strength/bounds
  cvCtrl.setEnabled(true);
  cvCtrl.setStrength(0.65);
  assert.equal(vr.dryGain.gain.value, 0);
  assert.equal(vr.wetGain.gain.value, 1);
  assert.ok(Math.abs(vr.invertGain.gain.value - (-0.65)) < 1e-6);

  cvCtrl.setParams({ lowHz: 200, highHz: 5500 });
  assert.equal(vr.highpass.frequency.value, 200);
  assert.equal(vr.lowpass.frequency.value, 5500);

  // Disable returns exact bypass identity while preserving strength
  cvCtrl.setEnabled(false);
  assert.equal(cvCtrl.getState().strength, 0.65);
  assert.equal(vr.dryGain.gain.value, 1);
  assert.equal(vr.wetGain.gain.value, 0);
  assert.equal(vr.invertGain.gain.value, 0);

  // dispose() disconnects all reducer nodes
  const vrNodes = Object.values(vr);
  engine.dispose();
  for (const node of vrNodes) {
    assert.equal(node.connections.length, 0, 'midVocalReducer node must be disconnected on dispose');
  }
  assert.equal(engine.midVocalReducer, null);
});

test('Tube Warmth: drive=0 exact linear identity, drive>0 even+odd harmonic asymmetry, DC ~ 0, peak <= 1, controller API', () => {
  const { window, engine } = loadRendererHarness();
  const twCtrl = window.EclipseTubeWarmth;
  const tw = engine.tubeWarmth;

  // drive = 0 => exact linear identity
  const linear = engine._makeTubeWarmthCurve(0);
  let maxErr = 0;
  for (let i = 0; i < linear.length; i++) {
    const x = (i * 2) / linear.length - 1;
    maxErr = Math.max(maxErr, Math.abs(linear[i] - x));
  }
  assert.ok(maxErr < 1e-6, `Expected linear identity at drive=0, maxErr=${maxErr}`);

  // drive > 0 => even (asymmetric) + odd harmonics, zero-crossing == 0, bounded peak <= 1
  const warm = engine._makeTubeWarmthCurve(0.8);
  const mid = Math.floor(warm.length / 2);
  assert.equal(warm[mid], 0, 'Zero-crossing must have zero DC offset');

  let maxAbs = 0;
  let maxEven = 0;
  let maxOddDiffFromLinear = 0;
  let sum = 0;
  for (let i = 0; i < warm.length; i++) {
    const v = warm[i];
    assert.ok(Number.isFinite(v));
    maxAbs = Math.max(maxAbs, Math.abs(v));
    sum += v;
  }
  const meanDc = sum / warm.length;
  for (let k = 1; k < mid; k++) {
    const pos = warm[mid + k];
    const neg = warm[mid - k];
    const even = 0.5 * (pos + neg);
    const odd = 0.5 * (pos - neg);
    const x = (k * 2) / warm.length;
    maxEven = Math.max(maxEven, Math.abs(even));
    maxOddDiffFromLinear = Math.max(maxOddDiffFromLinear, Math.abs(odd - x));
  }
  assert.ok(maxAbs <= 1.0, `Peak exceeded 1.0: ${maxAbs}`);
  assert.ok(maxEven > 0.01, `Expected even-harmonic asymmetry, got ${maxEven}`);
  assert.ok(maxOddDiffFromLinear > 0.01, `Expected odd-harmonic shaping, got ${maxOddDiffFromLinear}`);
  assert.ok(Math.abs(meanDc) < 0.08, `Expected low DC offset, got mean=${meanDc}`);
  assert.equal(tw.dcBlock.type, 'highpass');
  assert.equal(tw.lowpass.frequency.value, 7000);

  // Controller setDrive / setMix / setParams / reset
  twCtrl.setEnabled(true);
  const s1 = twCtrl.setDrive(0.7);
  assert.equal(s1.drive, 0.7);
  const s2 = twCtrl.setMix(0.5);
  assert.equal(s2.mix, 0.5);
  assert.ok(Math.abs(tw.wetGain.gain.value - 0.5) < 1e-6);
  assert.ok(Math.abs(tw.dryGain.gain.value - 0.5) < 1e-6);
  const s3 = twCtrl.setParams({ drive: 0.4, mix: 0.25 });
  assert.equal(s3.drive, 0.4);
  assert.equal(s3.mix, 0.25);
  twCtrl.reset();
  assert.equal(twCtrl.getState().enabled, false);
  assert.equal(tw.wetGain.gain.value, 0);
  assert.equal(tw.dryGain.gain.value, 1);
});

test('Bass Enhancer: { amount, freq } and { gainDb, frequency } parity + parallel dry/wet bypass', () => {
  const { window, engine } = loadRendererHarness();
  const beCtrl = window.EclipseBassEnhancer;
  const be = engine.bassEnhancer;

  // Disabled bypass: dry=1, wet=0 (zero softClipper coloration in signal path)
  assert.equal(be.dryGain.gain.value, 1);
  assert.equal(be.wetGain.gain.value, 0);
  assert.equal(be.filter.gain.value, 0);
  assert.ok(be.input.connections.includes(be.dryGain));
  assert.ok(be.dryGain.connections.includes(be.output));
  assert.ok(be.filter.connections.includes(be.softClipper));
  assert.ok(be.softClipper.connections.includes(be.wetGain));

  // { amount, freq } path
  engine.setBassEnhancer({ enabled: true, amount: 0.6, freq: 110 });
  assert.equal(be.dryGain.gain.value, 0);
  assert.equal(be.wetGain.gain.value, 1);
  assert.ok(Math.abs(be.filter.gain.value - 6) < 1e-6);
  assert.equal(be.filter.frequency.value, 110);

  // { gainDb, frequency } parity
  engine.setBassEnhancer({ enabled: true, gainDb: 6, frequency: 110 });
  assert.ok(Math.abs(be.filter.gain.value - 6) < 1e-6);
  assert.equal(be.filter.frequency.value, 110);
  assert.ok(Math.abs(engine._bassEnhancerSettings.amount - 0.6) < 1e-6);

  // Controller setAmount / setFreq / setParams / bypass
  beCtrl.setEnabled(true);
  beCtrl.setAmount(0.5);
  beCtrl.setFreq(125);
  assert.ok(Math.abs(be.filter.gain.value - 5) < 1e-6);
  assert.equal(be.filter.frequency.value, 125);
  beCtrl.setParams({ amount: 0.3, freq: 75 });
  assert.ok(Math.abs(be.filter.gain.value - 3) < 1e-6);
  assert.equal(be.filter.frequency.value, 75);
  beCtrl.setEnabled(false);
  assert.equal(be.dryGain.gain.value, 1);
  assert.equal(be.wetGain.gain.value, 0);
  assert.equal(be.filter.gain.value, 0);
});

test('Compressor: full controller API, live reduction readout, and reset', () => {
  const { window, engine } = loadRendererHarness();
  const comp = window.EclipseCompressor;

  assert.equal(comp.isEnabled(), false);
  assert.equal(comp.getReductionDb(), 0);
  engine.standaloneCompressor.reduction = -7.5;
  assert.equal(comp.getReductionDb(), 0, 'Reduction must read 0 while bypassed');

  comp.setEnabled(true);
  comp.setThreshold(-24);
  comp.setRatio(8);
  comp.setAttack(0.008);
  comp.setRelease(0.22);
  comp.setKnee(12);
  comp.setMakeupGain(4);

  const st = comp.getState();
  assert.deepEqual({ ...st }, {
    enabled: true,
    threshold: -24,
    ratio: 8,
    attack: 0.008,
    release: 0.22,
    knee: 12,
    makeupGainDb: 4
  });
  assert.equal(engine.standaloneCompressor.threshold.value, -24);
  assert.equal(engine.standaloneCompressor.ratio.value, 8);
  assert.equal(engine.standaloneCompressor.attack.value, 0.008);
  assert.equal(engine.standaloneCompressor.release.value, 0.22);
  assert.equal(engine.standaloneCompressor.knee.value, 12);
  assert.ok(Math.abs(engine.compressorMakeupGain.gain.value - Math.pow(10, 4 / 20)) < 1e-6);
  assert.equal(comp.getReductionDb(), -7.5);

  const resetSt = comp.reset();
  assert.equal(resetSt.enabled, false);
  assert.equal(resetSt.threshold, -18);
  assert.equal(engine.standaloneCompressor.ratio.value, 1);
  assert.equal(comp.getReductionDb(), 0);
});

test('ReplayGain: track-fallback prefers album then falls back to track + decimal-comma parsing', () => {
  const both = {
    REPLAYGAIN_ALBUM_GAIN: '-6,5 dB',
    REPLAYGAIN_ALBUM_PEAK: '0,85',
    REPLAYGAIN_TRACK_GAIN: '-2,5 dB',
    REPLAYGAIN_TRACK_PEAK: '0,90'
  };
  const meta = replayGainCore.extractReplayGainMetadata(both);
  assert.equal(meta.albumGainDb, -6.5);
  assert.equal(meta.albumPeak, 0.85);
  assert.equal(meta.trackGainDb, -2.5);
  assert.equal(meta.trackPeak, 0.9);
  assert.equal(replayGainCore.parseGainDb('-3,5 dB'), -3.5);
  assert.equal(replayGainCore.parsePeak('0,85'), 0.85);

  const preferAlbum = replayGainCore.composeNormalizationGain(both, { mode: 'track-fallback' });
  assert.equal(preferAlbum.source, 'replaygain_album');
  assert.equal(preferAlbum.gainDb, -6.5);

  const onlyTrack = {
    REPLAYGAIN_TRACK_GAIN: '-3,5 dB',
    REPLAYGAIN_TRACK_PEAK: '0,85'
  };
  const fallbackTrack = replayGainCore.composeNormalizationGain(onlyTrack, { mode: 'track-fallback' });
  assert.equal(fallbackTrack.source, 'replaygain_track');
  assert.equal(fallbackTrack.gainDb, -3.5);

  // Controller mode persistence + getLastResult()
  const { window } = loadRendererHarness();
  window.EclipseReplayGain.setMode('track-fallback');
  assert.equal(window.EclipseReplayGain.getMode(), 'track-fallback');
  const applied = window.EclipseReplayGain.apply(onlyTrack, 'A');
  assert.equal(applied.gainDb, -3.5);
  assert.equal(window.EclipseReplayGain.getLastResult().source, 'replaygain_track');
});

test('PeqCore: widestGapFrequency, RBJ accuracy at center freq, CRUD, presets, and persistence', () => {
  // widestGapFrequency picks geometric midpoint of largest log-freq gap
  assert.equal(peqCore.widestGapFrequency([]), Math.round(Math.sqrt(20 * 20000)));
  const gapFreq = peqCore.widestGapFrequency([{ frequency: 100 }, { frequency: 10000 }]);
  assert.ok(gapFreq >= 900 && gapFreq <= 1100, `Expected ~1000 Hz midpoint, got ${gapFreq}`);

  // RBJ accuracy at center frequencies
  const pkResp = peqCore.computeFrequencyResponse(
    [1000],
    [{ type: 'PK', frequency: 1000, gain: 6, q: 2.0, enabled: true }],
    -2,
    48000
  );
  assert.ok(Math.abs(pkResp[0] - 4.0) < 0.05, `Expected +4.0 dB (6-2), got ${pkResp[0]}`);

  const lscDc = peqCore.computeBandGainDb({ type: 'LSC', frequency: 100, gain: 6, q: 0.707, enabled: true }, 20, 48000);
  assert.ok(lscDc > 5.5 && lscDc < 6.5, `Expected lowshelf ~+6 dB at 20 Hz, got ${lscDc}`);
  const hscHi = peqCore.computeBandGainDb({ type: 'HSC', frequency: 4000, gain: -6, q: 0.707, enabled: true }, 18000, 48000);
  assert.ok(hscHi < -5.5 && hscHi > -6.5, `Expected highshelf ~-6 dB at 18 kHz, got ${hscHi}`);
  const hpFc = peqCore.computeBandGainDb({ type: 'HP', frequency: 1000, gain: 0, q: 0.707, enabled: true }, 1000, 48000);
  assert.ok(Math.abs(hpFc - (-3.01)) < 0.15, `Expected HP -3 dB at fc, got ${hpFc}`);
  const lpFc = peqCore.computeBandGainDb({ type: 'LP', frequency: 1000, gain: 0, q: 0.707, enabled: true }, 1000, 48000);
  assert.ok(Math.abs(lpFc - (-3.01)) < 0.15, `Expected LP -3 dB at fc, got ${lpFc}`);

  // CRUD + presets + localStorage persistence across fresh reload
  const harness1 = loadRendererHarness({ withEngine: false });
  const p1 = harness1.window.EclipsePeqCore;
  p1.reset();
  assert.equal(p1.isEnabled(), false);
  p1.setEnabled(true);
  p1.setPreamp(-3.5);
  const afterAdd = p1.addBand({ id: 'b1', type: 'PK', frequency: 800, gain: 4, q: 2.0 });
  assert.equal(afterAdd.bands.length, 1);
  p1.updateBand('b1', { gain: 5.5, q: 1.8 });
  assert.equal(p1.getState().bands[0].gain, 5.5);
  p1.savePreset('Studio Flat');
  assert.equal(p1.getPresets().length, 1);
  assert.equal(p1.getPresets()[0].name, 'Studio Flat');

  const seed = Object.fromEntries(harness1.storage._store.entries());
  const harness2 = loadRendererHarness({ storageSeed: seed, withEngine: false });
  const p2 = harness2.window.EclipsePeqCore;
  assert.equal(p2.isEnabled(), true);
  assert.equal(p2.getState().preamp, -3.5);
  assert.equal(p2.getState().bands[0].gain, 5.5);
  assert.equal(p2.getPresets()[0].name, 'Studio Flat');

  p2.deleteBand('b1');
  assert.equal(p2.getState().bands.length, 0);
  p2.deletePreset('Studio Flat');
  assert.equal(p2.getPresets().length, 0);
  p2.reset();
  assert.equal(p2.isEnabled(), false);
  assert.equal(p2.getState().preamp, 0);
});

test('PlayPauseFade: setDuration aliases setDurationMs with clamping and persistence', () => {
  const { window } = loadRendererHarness();
  const fade = window.EclipsePlayPauseFade;
  assert.equal(typeof fade.setDuration, 'function');
  assert.equal(typeof fade.setDurationMs, 'function');

  const s1 = fade.setDuration(240);
  assert.equal(s1.durationMs, 240);
  assert.equal(fade.getState().durationMs, 240);
  const s2 = fade.setDuration(9999);
  assert.equal(s2.durationMs, 2000);
  const s3 = fade.setDurationMs(120);
  assert.equal(s3.durationMs, 120);
  fade.setEnabled(true);
  assert.equal(fade.getState().enabled, true);
  assert.equal(fade.reset().enabled, false);
});

test('API contract: every method called by eq-editor.js on FX controllers, peq, and AutoEqManager exists at runtime', () => {
  const eqEditorSrc = fs.readFileSync(path.resolve(__dirname, '../src/renderer/modules/eq-editor.js'), 'utf8');
  const { window } = loadRendererHarness();
  const autoEqMgr = new AutoEqManager();

  const targets = {
    cf: window.EclipseCrossfeed,
    tw: window.EclipseTubeWarmth,
    be: window.EclipseBassEnhancer,
    comp: window.EclipseCompressor,
    cv: window.EclipseCenterVocal,
    fade: window.EclipsePlayPauseFade,
    rg: window.EclipseReplayGain,
    peq: window.EclipsePeqCore,
    mgr: autoEqMgr
  };

  for (const [varName, obj] of Object.entries(targets)) {
    assert.ok(obj, `Expected runtime object for ${varName}`);
    const re = new RegExp(`\\b${varName}\\.([A-Za-z_$][A-Za-z0-9_$]*)\\s*\\(`, 'g');
    const methods = new Set();
    let match;
    while ((match = re.exec(eqEditorSrc)) !== null) {
      methods.add(match[1]);
    }
    assert.ok(methods.size > 0, `Expected eq-editor.js to call at least one method on ${varName}`);
    for (const method of methods) {
      assert.equal(
        typeof obj[method],
        'function',
        `Missing method ${varName}.${method}() referenced by eq-editor.js`
      );
    }
  }
});

test('audio.js lifecycle: isModified() detects Phase 2.3 FX, flushEffects() preserves delay nodes, dispose() disconnects all new nodes', () => {
  const { engine } = loadRendererHarness();
  assert.equal(engine.isModified(), false);

  // Each Phase 2.3 FX flips isModified() to true, then back to false
  engine.setCenterVocalReduction({ enabled: true, strength: 0.5 });
  assert.equal(engine.isModified(), true);
  engine.setCenterVocalReduction({ enabled: false });
  assert.equal(engine.isModified(), false);

  engine.setCrossfeed({ enabled: true, level: 0.4 });
  assert.equal(engine.isModified(), true);
  engine.setCrossfeed({ enabled: false });
  assert.equal(engine.isModified(), false);

  engine.setTubeWarmth({ enabled: true, drive: 0.4, mix: 0.4 });
  assert.equal(engine.isModified(), true);
  engine.setTubeWarmth({ enabled: false });
  assert.equal(engine.isModified(), false);

  engine.setBassEnhancer({ enabled: true, amount: 0.4, freq: 90 });
  assert.equal(engine.isModified(), true);
  engine.setBassEnhancer({ enabled: false });
  assert.equal(engine.isModified(), false);

  engine.setCompressor({ enabled: true, threshold: -20, ratio: 4 });
  assert.equal(engine.isModified(), true);
  engine.setCompressor({ enabled: false });
  assert.equal(engine.isModified(), false);

  // flushEffects() recreates and rewires delay nodes with preserved params
  engine.setEchoDelay({ enabled: true, delayTimeMs: 400, feedback: 0.5, mix: 0.3 });
  const oldDelay = engine.delayNode;
  const oldTap2 = engine.delayTap2Node;
  const oldFb = engine.delayFeedbackGain;
  const oldWet = engine.delayWetGain;
  engine.flushEffects();
  assert.notEqual(engine.delayNode, oldDelay);
  assert.notEqual(engine.delayTap2Node, oldTap2);
  assert.notEqual(engine.delayFeedbackGain, oldFb);
  assert.notEqual(engine.delayWetGain, oldWet);
  assert.ok(Math.abs(engine.delayNode.delayTime.value - 0.4) < 1e-6);
  assert.ok(Math.abs(engine.delayTap2Node.delayTime.value - 0.6) < 1e-6);
  assert.ok(Math.abs(engine.delayFeedbackGain.gain.value - 0.5) < 1e-6);
  assert.ok(Math.abs(engine.delayWetGain.gain.value - 0.3) < 1e-6);
  assert.ok(engine.delayNode.connections.includes(engine.delayFeedbackGain));
  assert.ok(engine.delayFeedbackGain.connections.includes(engine.delayNode));
  assert.ok(engine.delayNode.connections.includes(engine.delayTap2Node));
  assert.ok(engine.delayNode.connections.includes(engine.delayWetGain));
  assert.ok(engine.delayTap2Node.connections.includes(engine.delayWetGain));

  // dispose() disconnects all Phase 2.3 nodes cleanly and clears refs
  const trackedNodes = [
    ...Object.values(engine.tubeWarmth),
    ...Object.values(engine.bassEnhancer),
    engine.standaloneCompressor,
    engine.compressorMakeupGain,
    ...Object.values(engine.midVocalReducer),
    ...Object.values(engine.crossfeed).filter(Boolean),
    engine.spatialPanner
  ];
  assert.doesNotThrow(() => engine.dispose());
  for (const node of trackedNodes) {
    assert.equal(node.connections.length, 0, 'All Phase 2.3 nodes must be disconnected on dispose()');
  }
  assert.equal(engine.tubeWarmth, null);
  assert.equal(engine.bassEnhancer, null);
  assert.equal(engine.standaloneCompressor, null);
  assert.equal(engine.compressorMakeupGain, null);
  assert.equal(engine.midVocalReducer, null);
  assert.equal(engine.crossfeed, null);
});

test('UI runtime guards: governor-paused exempts open Audio drawer and outside-click uses composedPath', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const css = fs.readFileSync(path.join(repoRoot, 'src/renderer/styles.css'), 'utf8');
  assert.match(css, /html\.eclipse-governor-paused\s+\.audio-menu-card\.connected-editor:not\(\.connected-closing\)/);
  assert.match(css, /html\.eclipse-governor-paused\s+\.audio-panel\.active/);
  assert.match(css, /html\.eclipse-governor-paused\s+\.fx-advanced-panel/);
  assert.match(css, /clip-path:\s*none\s*!important/);
  assert.match(css, /animation:\s*none\s*!important/);

  const appJs = fs.readFileSync(path.join(repoRoot, 'src/renderer/app.js'), 'utf8');
  assert.match(appJs, /e\.composedPath\(/);
  assert.match(appJs, /path\.includes\(audioCard\)/);
  assert.match(appJs, /isConnected\s*===\s*false/);
});
