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
    portConnections: [],
    connect(dest, outputIndex = 0, inputIndex = 0) {
      this.connections.push(dest);
      this.portConnections.push({ dest, outputIndex, inputIndex });
      return dest;
    },
    disconnect() {
      this.connections = [];
      this.portConnections = [];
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

test('WS1-1: setParametricEq manages per-deck BiquadFilterNode chains without orphan nodes or cross-deck bleed', () => {
  const { EclipseAudioEngine } = loadAudioEngine();
  const engine = new EclipseAudioEngine();
  engine.init(createMockAudioElement());

  assert.equal(engine.setParametricEq('A', {
    enabled: true,
    bands: [
      { type: 'PK', frequency: 1200, Q: 2.5, gain: 4.5 },
      { type: 'LSC', frequency: 80, Q: 0.7, gain: 3.0 },
      { type: 'HSC', frequency: 10000, Q: 0.7, gain: -2.0 },
      { type: 'HP', frequency: 30, Q: 0.707, gain: 0 },
      { type: 'LP', frequency: 16000, Q: 0.707, gain: 0 }
    ]
  }), true);

  assert.equal(engine.deckAParametricEq.filters.length, 5);
  assert.deepEqual(
    Array.from(engine.deckAParametricEq.filters, f => f.type),
    ['peaking', 'lowshelf', 'highshelf', 'highpass', 'lowpass']
  );
  assert.equal(engine.deckAParametricEq.input.connections[0], engine.deckAParametricEq.filters[0]);
  assert.equal(engine.deckAParametricEq.filters[4].connections[0], engine.deckAParametricEq.output);

  // Deck B remains untouched
  assert.equal(engine.deckBParametricEq.filters.length, 0);
  assert.equal(engine.deckBParametricEq.input.connections[0], engine.deckBParametricEq.output);

  // Finite clamping and orphan cleanup on re-apply
  const oldFilters = [...engine.deckAParametricEq.filters];
  engine.setParametricEq('A', {
    enabled: true,
    bands: [{ type: 'PK', frequency: NaN, Q: Infinity, gain: 999 }]
  });
  assert.equal(engine.deckAParametricEq.filters.length, 1);
  assert.equal(engine.deckAParametricEq.filters[0].frequency.value, 1000);
  assert.equal(engine.deckAParametricEq.filters[0].Q.value, 1.0);
  assert.equal(engine.deckAParametricEq.filters[0].gain.value, 24);
  for (const old of oldFilters) {
    assert.equal(old.connections.length, 0);
  }

  // Disabling bypasses cleanly
  engine.setParametricEq('A', { enabled: false, bands: [] });
  assert.equal(engine.deckAParametricEq.filters.length, 0);
  assert.equal(engine.deckAParametricEq.input.connections[0], engine.deckAParametricEq.output);
});

test('WS1-2: setCompressorEnabled toggles compressor alongside setCompressor(opts)', () => {
  const { EclipseAudioEngine } = loadAudioEngine();
  const engine = new EclipseAudioEngine();
  engine.init(createMockAudioElement());

  engine.setCompressor({ enabled: true, threshold: -20, ratio: 6, makeupGainDb: 3 });
  assert.equal(engine.standaloneCompressor.threshold.value, -20);
  assert.equal(engine.standaloneCompressor.ratio.value, 6);

  assert.equal(engine.setCompressorEnabled(false), true);
  assert.equal(engine.standaloneCompressor.threshold.value, 0);
  assert.equal(engine.standaloneCompressor.ratio.value, 1);
  assert.equal(engine.compressorMakeupGain.gain.value, 1.0);

  assert.equal(engine.setCompressorEnabled(true), true);
  assert.equal(engine.standaloneCompressor.threshold.value, -20);
  assert.equal(engine.standaloneCompressor.ratio.value, 6);
});

test('WS1-3: Real L/R Crossfeed uses ChannelSplitterNode(2) -> direct + lowpassed cross-mix -> ChannelMergerNode(2) before 8D HRTF', () => {
  const { EclipseAudioEngine } = loadAudioEngine();
  const engine = new EclipseAudioEngine();
  engine.init(createMockAudioElement());

  const cf = engine.crossfeed;
  assert.equal(cf.splitter.kind, 'ChannelSplitterNode');
  assert.equal(cf.splitter.numberOfOutputs, 2);
  assert.equal(cf.merger.kind, 'ChannelMergerNode');
  assert.equal(cf.merger.numberOfInputs, 2);

  // Direct L->L (0->0) and R->R (1->1), plus lowpassed L->R (0->1) and R->L (1->0)
  assert.ok(cf.splitter.portConnections.some(c => c.dest === cf.dryL && c.outputIndex === 0));
  assert.ok(cf.dryL.portConnections.some(c => c.dest === cf.merger && c.inputIndex === 0));
  assert.ok(cf.splitter.portConnections.some(c => c.dest === cf.dryR && c.outputIndex === 1));
  assert.ok(cf.dryR.portConnections.some(c => c.dest === cf.merger && c.inputIndex === 1));

  assert.ok(cf.splitter.portConnections.some(c => c.dest === cf.lowpassL && c.outputIndex === 0));
  assert.ok(cf.crossLtoR.portConnections.some(c => c.dest === cf.merger && c.inputIndex === 1));
  assert.ok(cf.splitter.portConnections.some(c => c.dest === cf.lowpassR && c.outputIndex === 1));
  assert.ok(cf.crossRtoL.portConnections.some(c => c.dest === cf.merger && c.inputIndex === 0));

  // Crossfeed is wired before analyserNode; spatialPanner (8D HRTF) is bypassed while 8D is OFF
  assert.ok(cf.output.connections.includes(engine.analyserNode));
  assert.ok(!engine.analyserNode.connections.includes(engine.spatialPanner), 'spatialPanner must be bypassed when 8D is OFF');
  assert.ok(engine.analyserNode.connections.includes(engine.outputProtection), 'analyserNode must connect directly to outputProtection when 8D is OFF');

  // Enabling 8D inserts spatialPanner in series and does not auto-disable crossfeed
  engine.setCrossfeed({ enabled: true, level: 0.4 });
  engine.setSpatial8d({ enabled: true });
  assert.ok(engine.analyserNode.connections.includes(engine.spatialPanner), 'spatialPanner must be connected when 8D is ON');
  assert.ok(engine.spatialPanner.connections.includes(engine.outputProtection), 'spatialPanner must feed outputProtection when 8D is ON');
  assert.ok(!engine.analyserNode.connections.includes(engine.outputProtection), 'direct bypass must disconnect when 8D is ON');
  assert.ok(cf.crossLtoR.gain.value > 0);
  assert.ok(cf.crossRtoL.gain.value > 0);

  // Disabling 8D cleanly bypasses spatialPanner again
  engine.setSpatial8d({ enabled: false });
  assert.ok(!engine.analyserNode.connections.includes(engine.spatialPanner), 'spatialPanner must bypass again when 8D is turned OFF');
  assert.ok(engine.analyserNode.connections.includes(engine.outputProtection), 'analyserNode must reconnect directly to outputProtection when 8D is turned OFF');
});

test('WS1-4: _applyMasterVolume bounds masterGain.gain.value to [0, 1] with finite fallback and keeps outputProtection after masterGain', () => {
  const { EclipseAudioEngine } = loadAudioEngine();
  const engine = new EclipseAudioEngine();
  engine.init(createMockAudioElement());

  engine.audioSettings.volume = 2.5;
  engine._applyMasterVolume();
  assert.equal(engine.masterGain.gain.value, 1);

  engine.audioSettings.volume = -0.5;
  engine._applyMasterVolume();
  assert.equal(engine.masterGain.gain.value, 0);

  engine.audioSettings.volume = NaN;
  engine._applyMasterVolume();
  assert.equal(engine.masterGain.gain.value, 1);

  engine.isMuted = true;
  engine.audioSettings.volume = 0.8;
  engine._applyMasterVolume();
  assert.equal(engine.masterGain.gain.value, 0);

  // outputProtection remains downstream of masterGain (bypassing spatialPanner while 8D is OFF)
  assert.ok(engine.masterGain.connections.includes(engine.tubeWarmth.input));
  assert.ok(!engine.analyserNode.connections.includes(engine.spatialPanner), 'spatialPanner must stay bypassed while 8D is OFF');
  assert.ok(engine.analyserNode.connections.includes(engine.outputProtection), 'analyserNode must feed outputProtection directly while 8D is OFF');

  // When 8D is enabled, outputProtection is fed via spatialPanner, and bypassed back on disable
  engine.setSpatial8d({ enabled: true });
  assert.ok(engine.spatialPanner.connections.includes(engine.outputProtection));
  engine.setSpatial8d({ enabled: false });
  assert.ok(!engine.analyserNode.connections.includes(engine.spatialPanner));
  assert.ok(engine.analyserNode.connections.includes(engine.outputProtection));
});
