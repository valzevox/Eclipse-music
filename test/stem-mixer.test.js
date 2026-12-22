// test/stem-mixer.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { StemMixer, STEM_MODES } = require('../src/renderer/audio/stem-mixer.js');
const {
  StemUIController,
  SEPARATION_STATUS,
  MODEL_STATUS,
  formatBytes,
  escapeHtml,
} = require('../src/renderer/modules/stem-ui.js');

function createMockParam(initialValue = 0) {
  const calls = [];
  return {
    value: initialValue,
    calls,
    cancelScheduledValues(t) {
      calls.push({ op: 'cancelScheduledValues', t });
    },
    setValueAtTime(v, t) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
      calls.push({ op: 'setValueAtTime', v, t });
    },
    setTargetAtTime(v, t) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
      calls.push({ op: 'setTargetAtTime', v, t });
    },
    linearRampToValueAtTime(v, t) {
      if (!Number.isFinite(v)) throw new TypeError(`Non-finite AudioParam value: ${v}`);
      this.value = v;
      calls.push({ op: 'linearRampToValueAtTime', v, t });
    },
  };
}

function createMockNode(extra = {}) {
  return {
    connections: [],
    disconnected: false,
    connect(dest) {
      this.connections.push(dest);
      return dest;
    },
    disconnect() {
      this.connections = [];
      this.disconnected = true;
    },
    ...extra,
  };
}

function createMockGainNode(initialValue = 0) {
  const gain = createMockParam(initialValue);
  return { gain, calls: gain.calls };
}

function createMockAudioContext() {
  const createdSources = [];
  return {
    currentTime: 0,
    sampleRate: 48000,
    state: 'running',
    createdSources,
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
        gain: createMockParam(0),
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
        reduction: 0,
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
      return { numberOfChannels: channels, length, sampleRate, getChannelData: (ch) => data[ch] };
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
        setPosition() {},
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
        stop() {},
      });
    },
    createMediaElementSource(el) {
      const node = createMockNode({ kind: 'MediaElementAudioSourceNode', mediaElement: el });
      createdSources.push(node);
      return node;
    },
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
    WeakMap,
    CustomEvent: function CustomEvent(name, opts) {
      this.name = name;
      this.detail = opts ? opts.detail : undefined;
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.window.AudioContext = function MockAudioContext() {
    return createMockAudioContext();
  };
  sandbox.window.dispatchEvent = () => {};
  sandbox.globalThis = sandbox;

  const audioSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/audio/audio.js'), 'utf8');
  vm.runInNewContext(audioSrc, sandbox);
  return { EclipseAudioEngine: sandbox.window.EclipseAudioEngine };
}

function createMockMediaElement({
  currentTime = 0,
  playbackRate = 1,
  readyState = 3,
  shouldRejectPlay = false,
} = {}) {
  const listeners = new Map();
  let paused = true;
  return {
    currentTime,
    playbackRate,
    readyState,
    volume: 1,
    muted: false,
    preservesPitch: true,
    webkitPreservesPitch: true,
    mozPreservesPitch: true,
    src: '',
    error: null,
    get paused() {
      return paused;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, payload) {
      for (const fn of [...(listeners.get(type) || [])]) fn(payload);
    },
    load() {},
    removeAttribute(attr) {
      if (attr === 'src') this.src = '';
    },
    play() {
      if (shouldRejectPlay) {
        return Promise.reject(new Error('NotAllowedError: play rejected'));
      }
      paused = false;
      return Promise.resolve();
    },
    pause() {
      paused = true;
    },
  };
}

function createMockContainer() {
  const elements = new Map();
  return {
    innerHTML: '',
    querySelector(sel) {
      return elements.get(sel) || null;
    },
    querySelectorAll() {
      return [];
    },
    _set(sel, el) {
      elements.set(sel, el);
    },
  };
}

test('StemMixer mode switching & zero-click crossfade only after stemsReady === true', async () => {
  const originalGainNode = createMockGainNode(1);
  const vocalsGainNode = createMockGainNode(0);
  const instrumentalGainNode = createMockGainNode(0);
  const vocalsEl = createMockMediaElement();
  const instrumentalEl = createMockMediaElement();

  const mixer = new StemMixer({
    audioContext: { currentTime: 10.0 },
    originalGainNode,
    vocalsGainNode,
    instrumentalGainNode,
    crossfadeSec: 0.04,
  });

  assert.equal(mixer.mode, STEM_MODES.ORIGINAL);
  assert.deepEqual(mixer.getTargetGains(), { original: 1, vocals: 0, instrumental: 0 });

  // Critical P0 safety: Original MUST stay 1.0 while stemsReady === false
  mixer.setMode(STEM_MODES.VOCALS);
  assert.equal(mixer.stemsReady, false);
  assert.deepEqual(mixer.getTargetGains(), { original: 1, vocals: 0, instrumental: 0 });
  assert.equal(originalGainNode.gain.value, 1);
  assert.equal(vocalsGainNode.gain.value, 0);

  // Once stems are attached and playStems() succeeds, stemsReady flips true and Original crossfades to 0
  mixer.attachElements({ vocalsEl, instrumentalEl });
  const playRes = await mixer.playStems(0, 1.0);
  assert.equal(playRes.ok, true);
  assert.equal(mixer.stemsReady, true);
  assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 1, instrumental: 0 });
  assert.equal(originalGainNode.gain.value, 0);
  assert.equal(vocalsGainNode.gain.value, 1);
  assert.ok(vocalsGainNode.calls.some((c) => c.op === 'linearRampToValueAtTime' && c.v === 1 && c.t === 10.04));

  mixer.setMode(STEM_MODES.INSTRUMENTAL);
  assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 0, instrumental: 1 });

  mixer.setMode(STEM_MODES.CUSTOM);
  mixer.setStemGain('vocals', 0.65);
  mixer.setStemGain('instrumental', 0.35);
  assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 0.65, instrumental: 0.35 });

  // Custom gain clamp matches audio.js [0, 2]
  const clamped = mixer.setCustomGains({ vocals: 1.5, instrumental: 3.0 });
  assert.equal(clamped.vocalsGain, 1.5);
  assert.equal(clamped.instrumentalGain, 2.0);
  const clampedLow = mixer.setCustomGains({ vocals: -1, instrumental: NaN });
  assert.equal(clampedLow.vocalsGain, 0);
  assert.equal(clampedLow.instrumentalGain, 0);

  mixer.setCustomGains({ vocals: 1.25, instrumental: 0.5 });
  mixer.setStemMuted('vocals', true);
  assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 0, instrumental: 0.5 });
  mixer.setStemMuted('instrumental', true);
  assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 0, instrumental: 0 });

  assert.throws(() => mixer.setMode('invalid-mode'), /Invalid stem mode/);
  mixer.dispose();
});

test('audio.js: 3-input stem mix stage, WeakMap source reuse, mirroring, and dispose cleanup', async () => {
  const { EclipseAudioEngine } = loadAudioEngine();
  const engine = new EclipseAudioEngine();
  const primaryEl = createMockMediaElement();
  const auxEl = createMockMediaElement();
  const vocalsEl = createMockMediaElement();
  const instEl = createMockMediaElement();

  engine.init(primaryEl);
  engine.attachAuxAudio(auxEl);

  const nodes = engine.getStemNodes();
  assert.ok(nodes.originalGain && nodes.vocalsGain && nodes.instrumentalGain && nodes.sumBus);
  assert.equal(nodes.originalGain.gain.value, 1.0);
  assert.equal(nodes.vocalsGain.gain.value, 0.0);
  assert.equal(nodes.instrumentalGain.gain.value, 0.0);
  assert.equal(nodes.sumBus.gain.value, 1.0);
  assert.ok(engine.mediaSource.connections.includes(nodes.originalGain));
  assert.ok(nodes.originalGain.connections.includes(nodes.sumBus));
  assert.ok(nodes.vocalsGain.connections.includes(nodes.sumBus));
  assert.ok(nodes.instrumentalGain.connections.includes(nodes.sumBus));
  assert.ok(nodes.sumBus.connections.includes(engine.deckAGain));

  // Guards against primary, aux, and duplicate elements
  assert.equal(engine.attachStemElements(primaryEl, instEl).ok, false);
  assert.equal(engine.attachStemElements(vocalsEl, auxEl).ok, false);
  assert.equal(engine.attachStemElements(vocalsEl, vocalsEl).ok, false);

  // WeakMap guarantees one MediaElementAudioSourceNode per element across re-attaches
  const sourcesBefore = engine.ctx.createdSources.length;
  const attach1 = engine.attachStemElements(vocalsEl, instEl);
  assert.equal(attach1.ok, true);
  assert.equal(attach1.connected, true);
  assert.equal(engine.ctx.createdSources.length - sourcesBefore, 2);

  engine.detachStemElements();
  const attach2 = engine.attachStemElements(vocalsEl, instEl);
  assert.equal(attach2.ok, true);
  assert.equal(engine.ctx.createdSources.length - sourcesBefore, 2);

  // Volume and mute mirroring via setVolume(volume, isMuted)
  engine.setVolume(0.5, false);
  assert.ok(Math.abs(vocalsEl.volume - Math.pow(0.5, 1.8)) < 1e-6);
  assert.equal(vocalsEl.volume, instEl.volume);
  assert.equal(vocalsEl.muted, false);
  engine.setVolume(0.5, true);
  assert.equal(vocalsEl.volume, 0);
  assert.equal(instEl.volume, 0);

  // preservesPitch and playbackRate mirroring via applySettings(primaryEl)
  engine.setAudioSettings({ speed: 1.0, speedPitch: 1.25, pitch: 0 });
  engine.applySettings(primaryEl);
  assert.equal(vocalsEl.preservesPitch, false);
  assert.equal(instEl.preservesPitch, false);
  assert.equal(vocalsEl.webkitPreservesPitch, false);
  assert.equal(vocalsEl.mozPreservesPitch, false);
  assert.equal(vocalsEl.playbackRate, 1.25);
  assert.equal(instEl.playbackRate, 1.25);

  engine.setAudioSettings({ speed: 1.15, speedPitch: 1.0, pitch: 0 });
  engine.applySettings(primaryEl);
  assert.equal(vocalsEl.preservesPitch, true);
  assert.equal(instEl.preservesPitch, true);
  assert.equal(vocalsEl.playbackRate, 1.15);
  assert.equal(instEl.playbackRate, 1.15);

  // setStemMixGains clamps to [0, 2] (spread to avoid vm cross-realm prototype mismatch)
  const clampedGains = engine.setStemMixGains({ original: -1, vocals: 1.5, instrumental: 9 }, 0);
  assert.deepEqual({ ...clampedGains }, { original: 0, vocals: 1.5, instrumental: 2 });

  // dispose pauses stem elements, disconnects stem nodes, and clears refs
  const { originalGain, vocalsGain, instrumentalGain, sumBus } = nodes;
  await engine.dispose();
  assert.equal(vocalsEl.paused, true);
  assert.equal(instEl.paused, true);
  assert.equal(originalGain.disconnected, true);
  assert.equal(vocalsGain.disconnected, true);
  assert.equal(instrumentalGain.disconnected, true);
  assert.equal(sumBus.disconnected, true);
  assert.equal(engine.getStemNodes().vocalsElement, null);
  assert.equal(engine.getStemNodes().instrumentalElement, null);
});

test('StemMixer: playStems preserves baseRate, sync loop nudges/hard-seeks/mirrors pause, and rejects bad protocols', async () => {
  const vocalsEl = createMockMediaElement({ currentTime: 10.0, playbackRate: 1.0 });
  const instrumentalEl = createMockMediaElement({ currentTime: 10.0, playbackRate: 1.0 });

  const mixer = new StemMixer({
    vocalsEl,
    instrumentalEl,
    deadbandSec: 0.025,
    hardSeekThresholdSec: 0.15,
    maxRateAdjust: 0.04,
    rateKp: 0.5,
    syncIntervalMs: 30,
  });

  // playStems preserves baseRate
  mixer.setMode(STEM_MODES.VOCALS);
  const res = await mixer.playStems(10.0, 1.25);
  assert.equal(res.ok, true);
  assert.equal(vocalsEl.playbackRate, 1.25);
  assert.equal(instrumentalEl.playbackRate, 1.25);

  // Drift within 25..150ms -> rate nudge around baseRate
  const nudge = mixer.syncToMaster(10.06, vocalsEl, 1.25);
  assert.equal(nudge.action, 'rate-adjust');
  assert.ok(vocalsEl.playbackRate > 1.25 && vocalsEl.playbackRate <= 1.29);

  // Drift > 150ms -> hard-seek and restore baseRate
  const seek = mixer.syncToMaster(12.5, instrumentalEl, 1.25);
  assert.equal(seek.action, 'hard-seek');
  assert.equal(instrumentalEl.currentTime, 12.5);
  assert.equal(instrumentalEl.playbackRate, 1.25);

  // Active sync loop mirrors rate-nudge, hard-seek, and paused state
  let masterState = {
    currentTime: 12.58,
    playbackRate: 1.1,
    paused: false,
    preservesPitch: false,
  };
  vocalsEl.currentTime = 12.5;
  instrumentalEl.currentTime = 10.0; // > 150ms drift
  mixer.startSyncLoop(() => masterState);
  await new Promise((r) => setTimeout(r, 65));
  assert.ok(vocalsEl.playbackRate > 1.1, `Expected rate nudge above 1.1, got ${vocalsEl.playbackRate}`);
  assert.equal(instrumentalEl.currentTime, 12.58);
  assert.equal(vocalsEl.preservesPitch, false);

  masterState = { ...masterState, paused: true };
  await new Promise((r) => setTimeout(r, 65));
  assert.equal(vocalsEl.paused, true);
  assert.equal(instrumentalEl.paused, true);
  mixer.stopSyncLoop();

  // Disallowed URL protocol rejection
  for (const badUrl of ['https://evil.example/v.wav', 'file:///etc/passwd', 'javascript:alert(1)']) {
    const loadRes = await mixer.loadStems({
      vocalsUrl: badUrl,
      instrumentalUrl: 'eclipse-stem://abc/instrumental.wav',
    });
    assert.equal(loadRes.ok, false);
    assert.equal(loadRes.reason, 'invalid-stem-url');
  }
  mixer.dispose();
});

test('StemMixer: automatic rollback to Original on playback rejection, error, and stalled events', async () => {
  const vocalsEl = createMockMediaElement({ shouldRejectPlay: true });
  const instrumentalEl = createMockMediaElement({ shouldRejectPlay: false });
  const fallbacks = [];

  const mixer = new StemMixer({
    vocalsEl,
    instrumentalEl,
    onFallback: (evt) => fallbacks.push(evt),
  });

  mixer.setMode(STEM_MODES.VOCALS);
  const res = await mixer.playStems(5.0);
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(mixer.mode, STEM_MODES.ORIGINAL);
  assert.equal(fallbacks[0].reason, 'stem-play-rejected');
  assert.equal(fallbacks[0].previousMode, STEM_MODES.VOCALS);
  assert.equal(instrumentalEl.paused, true);

  // error event triggers fallback
  const vocalsEl2 = createMockMediaElement();
  const instrumentalEl2 = createMockMediaElement();
  mixer.attachElements({ vocalsEl: vocalsEl2, instrumentalEl: instrumentalEl2 });
  mixer.setMode(STEM_MODES.CUSTOM);
  await mixer.playStems(0, 1.0);
  vocalsEl2.emit('error', new Error('MEDIA_ERR_DECODE'));
  assert.equal(mixer.mode, STEM_MODES.ORIGINAL);
  assert.equal(fallbacks[fallbacks.length - 1].reason, 'stem_media_error');

  // Transient stalled event with readyState >= 3 does NOT trigger immediate rollback
  mixer.setMode(STEM_MODES.INSTRUMENTAL);
  await mixer.playStems(0, 1.0);
  instrumentalEl2.emit('stalled');
  assert.equal(mixer.mode, STEM_MODES.INSTRUMENTAL);
  mixer.dispose();

  // Persistent stalled event with readyState < 3 triggers fallback after stallDebounceMs
  const vocalsEl3 = createMockMediaElement({ readyState: 1 });
  const instrumentalEl3 = createMockMediaElement({ readyState: 1 });
  const stallFallbacks = [];
  const stallMixer = new StemMixer({
    vocalsEl: vocalsEl3,
    instrumentalEl: instrumentalEl3,
    stallDebounceMs: 200,
    onFallback: (evt) => stallFallbacks.push(evt),
  });
  stallMixer.setMode(STEM_MODES.INSTRUMENTAL);
  await stallMixer.playStems(0, 1.0);
  instrumentalEl3.emit('stalled');
  assert.equal(stallMixer.mode, STEM_MODES.INSTRUMENTAL);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(stallMixer.mode, STEM_MODES.ORIGINAL);
  assert.equal(stallFallbacks[stallFallbacks.length - 1].reason, 'stem_media_error');
  stallMixer.dispose();
});

test('StemUIController: state machine, XSS escaping, BLOCKED gate + cached unlock, BYOM import, progress, and destroy', async () => {
  // 1. Core state machine
  const ui = new StemUIController();
  assert.equal(ui.getState().status, SEPARATION_STATUS.IDLE);
  assert.equal(ui.getState().modelStatus, MODEL_STATUS.BLOCKED);
  assert.equal(ui.getState().canSeparate, false);

  const blockedStart = ui.start('track-1');
  assert.equal(blockedStart.ok, false);
  assert.equal(blockedStart.reason, 'model-blocked');

  ui.setModelStatus(MODEL_STATUS.VERIFIED);
  assert.equal(ui.getState().canSeparate, true);
  assert.equal(ui.start('track-1').ok, true);
  assert.equal(ui.getState().status, SEPARATION_STATUS.QUEUED);
  ui.transition(SEPARATION_STATUS.PROCESSING);
  ui.setProgress(42);
  assert.equal(ui.getState().progress, 42);
  assert.equal(ui.cancel().ok, true);
  assert.equal(ui.getState().status, SEPARATION_STATUS.CANCELLED);
  assert.equal(ui.retry().ok, true);
  assert.equal(ui.getState().status, SEPARATION_STATUS.QUEUED);
  assert.equal(ui.getState().progress, 0);
  ui.transition(SEPARATION_STATUS.PROCESSING);
  ui.transition(SEPARATION_STATUS.COMPLETED);
  assert.equal(ui.getState().status, SEPARATION_STATUS.COMPLETED);
  assert.equal(ui.getState().progress, 100);
  assert.throws(() => ui.transition(SEPARATION_STATUS.PROCESSING), /Invalid state transition/);
  ui.setCacheSize(15 * 1024 * 1024);
  assert.equal(ui.getState().cacheSizeFormatted, '15.0 MB');
  assert.equal(formatBytes(0), '0 B');

  // 2. XSS escaping, BLOCKED gate + cached unlock, BYOM import validation, handleProgress, and destroy unsubscribe
  let progressHandler = null;
  let unsubscribed = false;
  const importPayloads = [];
  let cacheRefreshCount = 0;

  const api = {
    onProgress(cb) {
      progressHandler = cb;
      return () => {
        unsubscribed = true;
        progressHandler = null;
      };
    },
    getCapabilities: async () => ({
      runtimeAvailable: true,
      runtimeVersion: '1.31.1',
      executionProviders: ['dml', 'cpu'],
      dmlSupported: true,
      cpuSupported: true,
    }),
    getModels: async () => [
      {
        id: 'uvr-mdx-net-voc-ft',
        name: '<img src=x onerror=alert(1)>',
        status: MODEL_STATUS.BLOCKED,
        license: '"><script>evil()</script>',
      },
    ],
    getCacheStats: async () => {
      cacheRefreshCount += 1;
      return { totalBytes: 2048, entryCount: 1 };
    },
    getInitStatus: async () => ({ initialized: true }),
    getStatus: async () => ({ state: 'idle', cached: false }),
    importModel: async (payload) => {
      importPayloads.push(payload);
      return { ok: true, model: { id: 'user-abc123', status: MODEL_STATUS.USER_VERIFIED } };
    },
  };

  const container = createMockContainer();
  const ui2 = new StemUIController({ container, api });
  await ui2.hydrate();
  ui2.setCurrentTrack({ id: 'trk_1', title: 'Song' });

  // BLOCKED disables Separate, Vocals, Instrumental, Custom while Original stays enabled
  const htmlBlocked = container.innerHTML;
  assert.ok(!htmlBlocked.includes('<img src=x onerror=alert(1)>'));
  assert.ok(!htmlBlocked.includes('<script>evil()</script>'));
  assert.ok(htmlBlocked.includes(escapeHtml('<img src=x onerror=alert(1)>')));
  assert.match(htmlBlocked, /data-stem-mode="original"(?![^>]*disabled)/);
  assert.match(htmlBlocked, /data-stem-mode="vocals"[^>]*disabled/);
  assert.match(htmlBlocked, /data-stem-mode="instrumental"[^>]*disabled/);
  assert.match(htmlBlocked, /data-stem-mode="custom"[^>]*disabled/);
  assert.match(htmlBlocked, /data-action="start"[^>]*disabled/);

  // Cached stems unlock Vocals/Instrumental/Custom even while model is BLOCKED
  ui2.handleProgress({
    type: 'progress',
    trackId: 'trk_1',
    stage: 'separating',
    progress: 0.5,
    completedChunks: 2,
    totalChunks: 4,
    activeProvider: 'dml',
  });
  assert.equal(ui2.getState().status, SEPARATION_STATUS.PROCESSING);
  assert.equal(ui2.getState().completedChunks, 2);
  assert.equal(ui2.getState().totalChunks, 4);
  assert.equal(ui2.getState().activeProvider, 'dml');
  assert.match(container.innerHTML, /2\/4 chunks/);
  assert.match(container.innerHTML, />DML</);

  const refreshesBefore = cacheRefreshCount;
  ui2.handleProgress({
    type: 'complete',
    trackId: 'trk_1',
    stage: 'complete',
    activeProvider: 'dml',
  });
  assert.equal(ui2.getState().status, SEPARATION_STATUS.COMPLETED);
  assert.equal(ui2.getState().progress, 100);
  assert.equal(ui2.getState().cached, true);
  assert.ok(cacheRefreshCount > refreshesBefore);
  assert.doesNotMatch(container.innerHTML, /data-stem-mode="vocals"[^>]*disabled/);

  // Error + fallback notice escaping
  ui2.handleProgress({
    type: 'error',
    trackId: 'trk_1',
    message: '<script>xss()</script>',
  });
  assert.equal(ui2.getState().status, SEPARATION_STATUS.FAILED);
  assert.ok(!container.innerHTML.includes('<script>xss()</script>'));
  assert.ok(container.innerHTML.includes(escapeHtml('<script>xss()</script>')));

  // BYOM import form validation: requires ack + explicit nFft, sends NO path
  const noAck = await ui2.submitImportModelForm();
  assert.equal(noAck.ok, false);
  assert.equal(noAck.reason, 'license-not-acknowledged');

  ui2._importForm.acknowledgedLicense = true;
  const noNFft = await ui2.submitImportModelForm();
  assert.equal(noNFft.ok, false);
  assert.equal(noNFft.reason, 'invalid-spec');
  assert.match(ui2._importForm.error, /nFft/);

  Object.assign(ui2._importForm, {
    label: 'BYOM Test',
    nFft: '256',
    hopLength: '64',
    dimF: '128',
    dimT: '64',
    sampleRate: '44100',
    compensate: '1.0',
    overlap: '0.25',
    inputName: 'input',
    outputName: 'output',
    primaryStem: 'vocals',
    acknowledgedLicense: true,
  });
  const okImport = await ui2.submitImportModelForm();
  assert.equal(okImport.ok, true);
  assert.equal(importPayloads.length, 1);
  assert.equal(importPayloads[0].acknowledgedLicense, true);
  assert.equal(importPayloads[0].spec.nFft, 256);
  assert.equal('path' in importPayloads[0], false);
  assert.equal('filePath' in importPayloads[0], false);
  assert.equal('sourcePath' in importPayloads[0], false);

  // destroy() unsubscribes onProgress
  const statusBeforeDestroy = ui2.getState().status;
  assert.ok(typeof progressHandler === 'function');
  ui2.destroy();
  assert.equal(unsubscribed, true);
  assert.equal(progressHandler, null);
  assert.equal(ui2.getState().status, statusBeforeDestroy);
});

test('P0 #1: StemUIController.setMode uses real stem-ipc getStemFiles { stems: { vocals, instrumental } } shape', async () => {
  const originalGainNode = createMockGainNode(1);
  const vocalsGainNode = createMockGainNode(0);
  const instrumentalGainNode = createMockGainNode(0);
  const createdEls = [];
  const mixer = new StemMixer({
    audioContext: { currentTime: 2.0 },
    originalGainNode,
    vocalsGainNode,
    instrumentalGainNode,
    createAudioElement: () => {
      const el = createMockMediaElement({ readyState: 3 });
      createdEls.push(el);
      return el;
    },
  });

  const cacheKey = 'c'.repeat(64);
  const vocalsUrl = `eclipse-stem://${cacheKey}/vocals.wav`;
  const instrumentalUrl = `eclipse-stem://${cacheKey}/instrumental.wav`;
  const setModeCalls = [];
  const api = {
    getStemFiles: async () => ({
      cacheKey,
      modelId: 'user-abc123',
      sampleRate: 48000,
      durationSec: 12.34,
      activeProvider: 'dml',
      stems: { vocals: vocalsUrl, instrumental: instrumentalUrl },
    }),
    setActiveMode: async (payload) => {
      setModeCalls.push(payload);
      return { ok: true, mode: payload.mode, cacheKey };
    },
  };

  const ui = new StemUIController({
    mixer,
    api,
    getPlaybackState: () => ({ currentTime: 3.5, playbackRate: 1.0, paused: false }),
  });
  ui.setCurrentTrack({ id: 'trk_ipc', title: 'IPC Track' });
  ui.handleProgress({ type: 'complete', trackId: 'trk_ipc', stage: 'complete', activeProvider: 'dml' });

  const res = await ui.setMode('vocals');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'vocals');
  assert.equal(mixer.mode, STEM_MODES.VOCALS);
  assert.equal(mixer.stemsReady, true);
  assert.equal(createdEls.length, 2);
  assert.equal(createdEls[0].src, vocalsUrl);
  assert.equal(createdEls[1].src, instrumentalUrl);
  assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 1, instrumental: 0 });
  assert.equal(setModeCalls.length, 1);
  assert.equal(setModeCalls[0].mode, 'vocals');

  ui.destroy();
  mixer.dispose();
});

test('P1 #9: setMode(original) clears stemsReady so re-enabling stem mode keeps Original unmuted until playStems()', async () => {
  const originalGainNode = createMockGainNode(1);
  const vocalsGainNode = createMockGainNode(0);
  const instrumentalGainNode = createMockGainNode(0);
  const mixer = new StemMixer({
    audioContext: { currentTime: 1.0 },
    originalGainNode,
    vocalsGainNode,
    instrumentalGainNode,
    vocalsEl: createMockMediaElement(),
    instrumentalEl: createMockMediaElement(),
  });

  mixer.setMode(STEM_MODES.VOCALS);
  const playRes = await mixer.playStems(0, 1.0);
  assert.equal(playRes.ok, true);
  assert.equal(mixer.stemsReady, true);
  assert.equal(originalGainNode.gain.value, 0);

  mixer.setMode(STEM_MODES.ORIGINAL);
  assert.equal(mixer.stemsReady, false);
  assert.deepEqual(mixer.getTargetGains(), { original: 1, vocals: 0, instrumental: 0 });
  assert.equal(originalGainNode.gain.value, 1);

  mixer.setMode(STEM_MODES.INSTRUMENTAL);
  assert.equal(mixer.stemsReady, false);
  assert.deepEqual(mixer.getTargetGains(), { original: 1, vocals: 0, instrumental: 0 });
  assert.equal(originalGainNode.gain.value, 1);
  assert.equal(instrumentalGainNode.gain.value, 0);

  mixer.dispose();
});

test('P1 #11 & P1 #12: playStems _playGen abort guard and silent resetToOriginal suppress spurious onFallback', async () => {
  let resolvePlay;
  let rejectPlay;
  const fallbacks = [];
  const rollbacks = [];
  const deferredVocals = createMockMediaElement();
  deferredVocals.play = () => new Promise((resolve, reject) => {
    resolvePlay = resolve;
    rejectPlay = reject;
  });
  const instEl = createMockMediaElement();

  const mixer = new StemMixer({
    vocalsEl: deferredVocals,
    instrumentalEl: instEl,
    onFallback: (evt) => fallbacks.push(evt),
    onRollback: (evt) => rollbacks.push(evt),
  });

  // P1 #12: silent resetToOriginal when already on original suppresses callbacks
  mixer.resetToOriginal('automix_transition', null, { silent: true });
  mixer.resetToOriginal('automix_transition', null);
  assert.equal(fallbacks.length, 0);
  assert.equal(rollbacks.length, 0);

  // P1 #11: abort while play() is pending (resolve path)
  mixer.setMode(STEM_MODES.VOCALS);
  const pendingResolve = mixer.playStems(0, 1.0);
  mixer.resetToOriginal('automix_transition', null, { silent: true });
  resolvePlay();
  const resResolved = await pendingResolve;
  assert.equal(resResolved.ok, false);
  assert.equal(resResolved.rolledBack, false);
  assert.equal(resResolved.reason, 'stale-play');
  assert.equal(mixer.stemsReady, false);
  assert.equal(mixer.mode, STEM_MODES.ORIGINAL);
  assert.equal(fallbacks.length, 0);

  // P1 #11: abort while play() is pending (reject path)
  mixer.setMode(STEM_MODES.VOCALS);
  const pendingReject = mixer.playStems(0, 1.0);
  mixer.setMode(STEM_MODES.ORIGINAL);
  rejectPlay(new Error('late play failure'));
  const resRejected = await pendingReject;
  assert.equal(resRejected.ok, false);
  assert.equal(resRejected.rolledBack, false);
  assert.equal(resRejected.reason, 'stale-play');
  assert.equal(fallbacks.length, 0);

  mixer.dispose();
});

test('P1 #13: StemUIController renders compact 2x2 grid CSS and validates sampleRate 8000..192000', async () => {
  const container = createMockContainer();
  const api = {
    importModel: async () => ({ ok: true, model: { id: 'user-srtest', status: MODEL_STATUS.USER_VERIFIED } }),
    getModels: async () => [],
  };
  const ui = new StemUIController({ container, api });
  const html = container.innerHTML;
  assert.match(html, /class="eclipse-stem-modes"[^>]*display:grid;[^>]*grid-template-columns:repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(html, /data-stem-mode="original"[^>]*width:100%;[^>]*min-width:0;[^>]*text-overflow:ellipsis;/);

  const setBaseForm = (sampleRate) => Object.assign(ui._importForm, {
    label: 'SR Validation',
    nFft: '256',
    hopLength: '64',
    dimF: '128',
    dimT: '64',
    sampleRate,
    compensate: '1.0',
    overlap: '0.25',
    inputName: 'input',
    outputName: 'output',
    primaryStem: 'vocals',
    acknowledgedLicense: true,
  });

  for (const badRate of ['7999', '192001']) {
    setBaseForm(badRate);
    const res = await ui.submitImportModelForm();
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'invalid-spec');
    assert.match(ui._importForm.error, /sampleRate must be between 8000 and 192000/);
  }

  for (const okRate of ['8000', '192000']) {
    setBaseForm(okRate);
    const res = await ui.submitImportModelForm();
    assert.equal(res.ok, true);
  }

  ui.destroy();
});
