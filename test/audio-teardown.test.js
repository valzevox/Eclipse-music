const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createMockParam(initial = 1) {
  return {
    value: initial,
    cancelledAt: [],
    setCalls: [],
    rampCalls: [],
    cancelScheduledValues(t) {
      this.cancelledAt.push(t);
    },
    setValueAtTime(v, t) {
      this.value = v;
      this.setCalls.push({ v, t });
    },
    linearRampToValueAtTime(v, t) {
      this.rampCalls.push({ v, t });
    },
    setTargetAtTime(v, t) {
      this.value = v;
      this.setCalls.push({ v, t });
    }
  };
}

function createMockNode(kind = 'node', opts = {}) {
  return {
    kind,
    disconnectedCount: 0,
    throwOnDisconnect: Boolean(opts.throwOnDisconnect),
    gain: createMockParam(1),
    threshold: createMockParam(-18),
    ratio: createMockParam(4),
    attack: createMockParam(0.01),
    release: createMockParam(0.15),
    knee: createMockParam(6),
    frequency: createMockParam(1000),
    Q: createMockParam(1),
    pan: createMockParam(0),
    delayTime: createMockParam(0),
    curve: null,
    buffer: null,
    fftSize: 2048,
    smoothingTimeConstant: 0.8,
    connect() {
      return this;
    },
    disconnect() {
      this.disconnectedCount += 1;
      if (this.throwOnDisconnect) {
        throw new Error('Already disconnected');
      }
    }
  };
}

function createMockAudioContext() {
  const createdNodes = [];
  const ctx = {
    state: 'running',
    currentTime: 12.5,
    sampleRate: 48000,
    destination: createMockNode('destination'),
    closedCount: 0,
    createGain() {
      const n = createMockNode('gain');
      createdNodes.push(n);
      return n;
    },
    createBiquadFilter() {
      const n = createMockNode('biquad');
      createdNodes.push(n);
      return n;
    },
    createDynamicsCompressor() {
      const n = createMockNode('compressor');
      createdNodes.push(n);
      return n;
    },
    createWaveShaper() {
      const n = createMockNode('waveshaper');
      createdNodes.push(n);
      return n;
    },
    createDelay() {
      const n = createMockNode('delay');
      createdNodes.push(n);
      return n;
    },
    createConvolver() {
      const n = createMockNode('convolver');
      createdNodes.push(n);
      return n;
    },
    createAnalyser() {
      const n = createMockNode('analyser');
      createdNodes.push(n);
      return n;
    },
    createStereoPanner() {
      const n = createMockNode('panner');
      createdNodes.push(n);
      return n;
    },
    createChannelSplitter() {
      const n = createMockNode('splitter');
      createdNodes.push(n);
      return n;
    },
    createChannelMerger() {
      const n = createMockNode('merger');
      createdNodes.push(n);
      return n;
    },
    createMediaElementSource() {
      const n = createMockNode('mediaSource');
      createdNodes.push(n);
      return n;
    },
    createBuffer(channels, length, sampleRate) {
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData: () => new Float32Array(length)
      };
    },
    resume: async () => {
      ctx.state = 'running';
    },
    suspend: async () => {
      ctx.state = 'suspended';
    },
    close: async () => {
      ctx.closedCount += 1;
      ctx.state = 'closed';
    },
    _createdNodes: createdNodes
  };
  return ctx;
}

function createMockAudioElement() {
  const listeners = new Map();
  return {
    paused: false,
    pauseCalls: 0,
    listeners,
    pause() {
      this.paused = true;
      this.pauseCalls += 1;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    }
  };
}

function loadEngineClass() {
  const audioPath = path.join(__dirname, '..', 'src', 'renderer', 'audio', 'audio.js');
  const code = fs.readFileSync(audioPath, 'utf8');
  const sandbox = {
    window: null,
    globalThis: null,
    Float32Array,
    Math,
    Promise,
    Error,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Blob: class MockBlob {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.AudioContext = function MockAudioContext() {
    return createMockAudioContext();
  };
  sandbox.webkitAudioContext = sandbox.AudioContext;
  vm.runInNewContext(code, sandbox, { filename: audioPath });
  return {
    EclipseAudioEngine: sandbox.EclipseAudioEngine,
    sandbox
  };
}

test('dispose() tears down all FX when enabled and is 100% idempotent', async () => {
  const { EclipseAudioEngine } = loadEngineClass();
  const engine = new EclipseAudioEngine();
  const el = createMockAudioElement();
  engine.init(el);

  assert.equal(engine.setTubeWarmth({ enabled: true, drive: 0.6, mix: 0.5 }), true);
  assert.equal(engine.setBassEnhancer({ enabled: true, gainDb: 4, frequency: 90 }), true);
  assert.equal(engine.setCompressor({ enabled: true, threshold: -20, ratio: 6 }), true);
  assert.equal(engine.setCrossfeed({ enabled: true, level: 0.4 }), true);
  assert.equal(engine.setReplayGainDb(-3, 'A')?.configured, true);
  assert.equal(engine.setParametricEq('A', { enabled: true, bands: [{ type: 'PK', frequency: 1000, Q: 1, gain: 3 }] }), true);

  const ctx = engine.ctx;
  const tubeShaper = engine.tubeWarmth.shaper;
  const bassFilter = engine.bassEnhancer.filter;
  const comp = engine.standaloneCompressor;
  const crossfeedDryL = engine.crossfeed.dryL;
  const deckAReplay = engine.deckAReplayGain;

  await engine.dispose();
  assert.equal(engine._disposed, true);
  assert.equal(engine.ctx, null);
  assert.equal(ctx.closedCount, 1);
  assert.equal(tubeShaper.disconnectedCount >= 1, true);
  assert.equal(bassFilter.disconnectedCount >= 1, true);
  assert.equal(comp.disconnectedCount >= 1, true);
  assert.equal(crossfeedDryL.disconnectedCount >= 1, true);
  assert.equal(deckAReplay.disconnectedCount >= 1, true);

  // Idempotent second call
  await engine.dispose();
  assert.equal(ctx.closedCount, 1);

  // FX setters are guarded after dispose
  assert.equal(engine.setCrossfeed({ enabled: true }), false);
  assert.equal(engine.setTubeWarmth({ enabled: true }), false);
  assert.equal(engine.setBassEnhancer({ enabled: true }), false);
  assert.equal(engine.setCompressor({ enabled: true }), false);
  assert.equal(engine.setReplayGainDb(-2, 'A'), false);
  assert.equal(engine.setParametricEq('A', { enabled: true }), false);
  assert.equal(engine.fadePlayPause(0.5, 100), false);
});

test('dispose() works with all FX disabled, partial init, missing optional nodes, and already-disconnected nodes', async () => {
  const { EclipseAudioEngine } = loadEngineClass();
  const engine = new EclipseAudioEngine();

  // Partial init without calling init()
  engine.ctx = createMockAudioContext();
  engine.fadeGain = createMockNode('fadeGain', { throwOnDisconnect: true });
  engine.sleepFadeGain = null;
  engine.tubeWarmth = { shaper: createMockNode('shaper', { throwOnDisconnect: true }) };
  engine.crossfeed = undefined;

  await engine.dispose();
  assert.equal(engine._disposed, true);
  assert.equal(engine.ctx, null);
});

test('dispose() cancels active fadeGain and sleepFadeGain automations during fade', async () => {
  const { EclipseAudioEngine } = loadEngineClass();
  const engine = new EclipseAudioEngine();
  const el = createMockAudioElement();
  engine.init(el);

  const fadeGain = engine.fadeGain;
  const sleepFadeGain = engine.sleepFadeGain;
  assert.equal(engine.fadePlayPause(0, 250), true);
  assert.equal(fadeGain.gain.rampCalls.length, 1);

  await engine.dispose();
  assert.equal(fadeGain.gain.cancelledAt.length >= 2, true);
  assert.equal(sleepFadeGain.gain.cancelledAt.length >= 1, true);
});

test('init() after dispose() reinitializes cleanly without stale listeners', async () => {
  const { EclipseAudioEngine } = loadEngineClass();
  const engine = new EclipseAudioEngine();
  const el = createMockAudioElement();

  engine.init(el);
  assert.equal(el.listeners.get('play').size, 1);
  assert.equal(el.listeners.get('pause').size, 1);
  assert.equal(el.listeners.get('ended').size, 1);

  await engine.dispose();
  assert.equal(el.listeners.get('play').size, 0);
  assert.equal(el.listeners.get('pause').size, 0);
  assert.equal(el.listeners.get('ended').size, 0);
  assert.equal(engine._disposed, true);

  engine.init(el);
  assert.equal(engine._disposed, false);
  assert.equal(engine.graphInitialized, true);
  assert.equal(el.listeners.get('play').size, 1);
  assert.equal(engine.setCrossfeed({ enabled: true, level: 0.25 }), true);
});
