const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createMockParam(initial = 0) {
  return {
    value: initial,
    setValueAtTime(v) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
    },
    setTargetAtTime(v) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
    },
    linearRampToValueAtTime(v) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
    },
    cancelScheduledValues() {}
  };
}

function createMockNode(extra = {}) {
  return {
    connections: [],
    connect(dest) {
      this.connections.push(dest);
      return dest;
    },
    disconnect() {
      this.connections = [];
    },
    ...extra
  };
}

function createMockAudioContext() {
  return {
    currentTime: 0,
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
    createDelay() {
      return createMockNode({ kind: 'DelayNode', delayTime: createMockParam(0) });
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
      return createMockNode({ kind: 'AnalyserNode', fftSize: 2048, smoothingTimeConstant: 0.8 });
    },
    createPanner() {
      return createMockNode({
        kind: 'PannerNode',
        positionX: createMockParam(0),
        positionY: createMockParam(0),
        positionZ: createMockParam(1),
        setPosition() {}
      });
    },
    createMediaElementSource(el) {
      return createMockNode({ kind: 'MediaElementAudioSourceNode', mediaElement: el });
    }
  };
}

function loadAudioEngine() {
  const sandbox = {
    window: {},
    console,
    Float32Array,
    Math,
    Number,
    Array,
    Promise,
    CustomEvent: function CustomEvent(name, opts) {
      this.name = name;
      this.detail = opts ? opts.detail : undefined;
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  sandbox.window.AudioContext = function MockAudioContext() {
    return createMockAudioContext();
  };
  sandbox.window.dispatchEvent = () => {};
  sandbox.globalThis = sandbox;

  const audioSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/audio/audio.js'), 'utf8');
  vm.runInNewContext(audioSrc, sandbox);
  const { AudioGraphManager } = require('../src/renderer/automix/audio-graph.js');
  return { EclipseAudioEngine: sandbox.window.EclipseAudioEngine, AudioGraphManager };
}

function createMockAudioElement() {
  return {
    paused: false,
    duration: 180,
    addEventListener() {},
    pause() { this.paused = true; }
  };
}

test('P0-A: Dual-Deck independent ReplayGain, EQ, and OutputGain during AutoMix crossfade', () => {
  const { EclipseAudioEngine, AudioGraphManager } = loadAudioEngine();
  const engine = new EclipseAudioEngine();
  const manager = new AudioGraphManager(engine);

  const deckAEl = createMockAudioElement();
  const deckBEl = createMockAudioElement();

  assert.equal(manager.ensureDualDeckRouting(deckAEl, deckBEl), true);
  assert.ok(engine.deckAReplayGain && engine.deckBReplayGain);
  assert.ok(engine.deckAEq && engine.deckBEq);
  assert.ok(engine.deckAOutputGain && engine.deckBOutputGain);
  assert.ok(engine.sharedBus);

  // Configure Deck A and Deck B independently
  manager.configureDeck('A', {
    replayGainDb: -6,
    outputGainDb: -3,
    eq: { low: 4, mid: -2, high: 3 },
    eqBands: [2, 0, -1, 0, 0, 0, 0, 0, 0, 1]
  });

  manager.configureDeck('B', {
    replayGainDb: 3,
    outputGainDb: 0,
    eq: { low: -5, mid: 2, high: -1 },
    eqBands: [-3, 0, 4, 0, 0, 0, 0, 0, 0, -2]
  });

  // Verify Deck A values did not leak into Deck B and vice versa
  assert.ok(Math.abs(engine.deckAReplayGain.gain.value - Math.pow(10, -6 / 20)) < 1e-6);
  assert.ok(Math.abs(engine.deckBReplayGain.gain.value - Math.pow(10, 3 / 20)) < 1e-6);
  assert.equal(engine.deckAEq.low.gain.value, 4);
  assert.equal(engine.deckBEq.low.gain.value, -5);
  assert.equal(engine.deckAEq.bands[0].gain.value, 2);
  assert.equal(engine.deckBEq.bands[0].gain.value, -3);

  // Crossfade gains remain independent
  assert.equal(manager.setDeckGains(0.6, 0.8, 0), true);
  assert.equal(engine.deckAGain.gain.value, 0.6);
  assert.equal(engine.deckBGain.gain.value, 0.8);
});

test('P0-B: Finite-value guards reject NaN/Infinity/null/undefined and outputProtection is wired', () => {
  const { EclipseAudioEngine } = loadAudioEngine();
  const engine = new EclipseAudioEngine();
  engine.init(createMockAudioElement());

  assert.ok(engine.outputProtection, 'outputProtection limiter must exist');
  assert.ok(engine.masterGain.connections.includes(engine.tubeWarmth.input));
  assert.ok(engine.outputProtection.connections.includes(engine.fadeGain));

  const badValues = [NaN, Infinity, -Infinity, null, undefined, 'bad'];
  for (const bad of badValues) {
    assert.doesNotThrow(() => {
      engine.setReplayGainDb(bad, 'A');
      engine.configureDeck('B', { replayGainDb: bad, outputGainDb: bad, eq: { low: bad, mid: bad, high: bad }, eqBands: [bad] });
      engine.setTubeWarmth({ enabled: true, drive: bad, mix: bad });
      engine.setBassEnhancer({ enabled: true, gainDb: bad, frequency: bad });
      engine.setCompressor({ enabled: true, threshold: bad, ratio: bad, attack: bad, release: bad, knee: bad, makeupGainDb: bad });
      engine.setCrossfeed({ enabled: true, level: bad });
      engine.fadePlayPause(bad, bad);
    });
  }

  assert.equal(Number.isFinite(engine.deckAReplayGain.gain.value), true);
  assert.equal(Number.isFinite(engine.standaloneCompressor.threshold.value), true);
  assert.equal(Number.isFinite(engine.compressorMakeupGain.gain.value), true);
  assert.equal(Number.isFinite(engine.fadeGain.gain.value), true);

  const stats = engine.getOutputProtectionStats();
  assert.equal(stats.active, true);
  assert.equal(stats.threshold, -2);
  assert.equal(stats.ratio, 20);
});
