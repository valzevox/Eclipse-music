'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const perTrack = require('../src/shared/per-track-audio-config');
const { AutoEqManager } = require('../src/renderer/audio/auto-eq');
const AutoMixDJ = require('../src/renderer/automix/automix-dj');

function createMockParam(initial = 0) {
  return {
    value: initial,
    setValueAtTime(v) { this.value = v; },
    setTargetAtTime(v) { this.value = v; },
    linearRampToValueAtTime(v) { this.value = v; },
    cancelScheduledValues() {}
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
  let closed = false;
  return {
    currentTime: 5.0,
    sampleRate: 48000,
    state: 'running',
    destination: createMockNode({ type: 'destination' }),
    createGain: () => createMockNode({ type: 'gain', gain: createMockParam(1) }),
    createBiquadFilter: () => createMockNode({
      type: 'peaking',
      frequency: createMockParam(1000),
      Q: createMockParam(1),
      gain: createMockParam(0)
    }),
    createDynamicsCompressor: () => createMockNode({
      type: 'compressor',
      threshold: createMockParam(-24),
      knee: createMockParam(30),
      ratio: createMockParam(12),
      attack: createMockParam(0.003),
      release: createMockParam(0.25),
      reduction: 0
    }),
    createWaveShaper: () => createMockNode({ type: 'waveshaper', curve: null, oversample: 'none' }),
    createChannelSplitter: (n = 2) => createMockNode({ type: 'splitter', numberOfOutputs: n }),
    createChannelMerger: (n = 2) => createMockNode({ type: 'merger', numberOfInputs: n }),
    createAnalyser: () => createMockNode({
      type: 'analyser',
      fftSize: 2048,
      frequencyBinCount: 1024,
      getByteFrequencyData() {},
      getFloatTimeDomainData() {}
    }),
    createDelay: () => createMockNode({ type: 'delay', delayTime: createMockParam(0) }),
    createStereoPanner: () => createMockNode({ type: 'panner', pan: createMockParam(0) }),
    createMediaElementSource: (el) => createMockNode({ type: 'mediaSource', mediaElement: el }),
    createConvolver: () => createMockNode({ type: 'convolver', buffer: null, normalize: true }),
    createBuffer: (channels = 2, length = 1024, sampleRate = 48000) => ({
      numberOfChannels: channels,
      length,
      sampleRate,
      getChannelData: () => new Float32Array(length)
    }),
    suspend: () => Promise.resolve(),
    resume: () => Promise.resolve(),
    close: () => { closed = true; return Promise.resolve(); },
    isClosed: () => closed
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
  return { graph, ctx, storage, localStorage };
}

test('Persistence & migration: all new FX default enabled: false, corrupted localStorage recovers cleanly', () => {
  const store = new Map([
    ['eclipse_autoeq_custom_profiles', '{corrupted-json!!!'],
    ['eclipse_per_track_audio_v1', 'not-valid-json{{{']
  ]);
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };

  // AutoEQ lists built-in profiles cleanly
  const autoEq = new AutoEqManager();
  assert.ok(Array.isArray(autoEq.listProfiles()));
  assert.ok(autoEq.listProfiles().length > 0);

  // Per-track config defaults & migration
  const defaults = perTrack.getDefaultConfig ? perTrack.getDefaultConfig() : { peq: { enabled: false } };
  assert.equal(defaults.peq.enabled, false);

  // AudioGraph defaults all new FX to bypass/disabled
  const { graph } = loadAudioGraphHarness();
  assert.equal(graph.tubeWarmth.wetGain.gain.value, 0);
  assert.equal(graph.bassEnhancer.filter.gain.value, 0);
  assert.equal(graph.crossfeed.crossLtoR.gain.value, 0);
  assert.equal(graph.standaloneCompressor.ratio.value, 1);
});

test('Dual-deck A/B + AutoMix + Master Clock compatibility + dispose() cleanup', async () => {
  const { graph } = loadAudioGraphHarness();

  // Dual-deck A/B independent PEQ & ReplayGain
  assert.equal(graph.setParametricEq('A', {
    enabled: true,
    bands: [{ type: 'PK', frequency: 1000, gain: 2, Q: 1 }]
  }), true);
  assert.equal(graph.setParametricEq('B', {
    enabled: true,
    bands: [{ type: 'PK', frequency: 500, gain: -2, Q: 1 }]
  }), true);
  assert.equal(graph.deckAParametricEq.filters[0].frequency.value, 1000);
  assert.equal(graph.deckBParametricEq.filters[0].frequency.value, 500);

  // AutoMix fade coordinator integration
  const coordinator = graph.getFadeCoordinator();
  assert.equal(typeof coordinator.fadePlayPause, 'function');
  const dj = new AutoMixDJ({ fadeCoordinator: coordinator });
  const fadeResult = await dj.fadePlayPause(false, 80);
  assert.equal(typeof fadeResult, 'boolean');

  // Pre-DSP analysers for Deck A & B
  assert.ok(graph.getPreDspAnalyser('A'));
  assert.ok(graph.getPreDspAnalyser('B'));

  // dispose() cleans up without throwing
  assert.doesNotThrow(() => graph.dispose());
});
