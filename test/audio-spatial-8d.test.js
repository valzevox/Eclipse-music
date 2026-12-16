const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadAudioEngineClass() {
  const srcPath = path.join(__dirname, '..', 'src', 'renderer', 'audio', 'audio.js');
  const code = fs.readFileSync(srcPath, 'utf8');
  const sandbox = {
    window: {},
    document: { createElement: () => ({}) },
    navigator: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => 0 },
    Math,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.EclipseAudioEngine || sandbox.window.EclipseAudioEngine;
}

function createMockContext() {
  const oscillators = [];
  const gains = [];
  const ctx = {
    currentTime: 0,
    createOscillator() {
      const node = {
        type: 'sine',
        frequency: { value: 440 },
        connections: [],
        started: false,
        stopped: false,
        disconnected: false,
        connect(target) {
          this.connections.push(target);
        },
        start() {
          this.started = true;
        },
        stop() {
          this.stopped = true;
        },
        disconnect() {
          this.disconnected = true;
        },
      };
      oscillators.push(node);
      return node;
    },
    createGain() {
      const node = {
        gain: { value: 1 },
        connections: [],
        disconnected: false,
        connect(target) {
          this.connections.push(target);
        },
        disconnect() {
          this.disconnected = true;
        },
      };
      gains.push(node);
      return node;
    },
  };
  return { ctx, oscillators, gains };
}

test('_startSpatial8d creates LFO -> Gain -> pan without setInterval', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, oscillators, gains } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = { pan: { value: 0.5 } };

  engine._startSpatial8d();

  assert.equal(oscillators.length, 1);
  assert.equal(gains.length, 1);
  const lfo = oscillators[0];
  const gain = gains[0];
  assert.equal(lfo.type, 'sine');
  assert.equal(lfo.frequency.value, 0.15);
  assert.equal(lfo.started, true);
  assert.equal(gain.gain.value, 0.85);
  assert.deepEqual(lfo.connections, [gain]);
  assert.deepEqual(gain.connections, [engine.spatialPanner.pan]);
  assert.equal(engine._spatial8dLfo, lfo);
  assert.equal(engine._spatial8dLfoGain, gain);
  assert.equal(engine._spatial8dTimer, undefined);
});

test('_startSpatial8d guards against duplicate LFOs', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, oscillators, gains } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = { pan: { value: 0 } };

  engine._startSpatial8d();
  engine._startSpatial8d();

  assert.equal(oscillators.length, 1);
  assert.equal(gains.length, 1);
});

test('_stopSpatial8d stops/disconnects LFO and GainNode and resets pan.value = 0', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, oscillators, gains } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = { pan: { value: 0.7 } };

  engine._startSpatial8d();
  const lfo = oscillators[0];
  const gain = gains[0];

  engine._stopSpatial8d();

  assert.equal(lfo.stopped, true);
  assert.equal(lfo.disconnected, true);
  assert.equal(gain.disconnected, true);
  assert.equal(engine._spatial8dLfo, null);
  assert.equal(engine._spatial8dLfoGain, null);
  assert.equal(engine.spatialPanner.pan.value, 0);
});
