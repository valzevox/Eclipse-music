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
  const periodicWaves = [];
  const ctx = {
    currentTime: 0,
    createPeriodicWave(real, imag) {
      const wave = { real, imag };
      periodicWaves.push(wave);
      return wave;
    },
    createOscillator() {
      const node = {
        type: 'sine',
        frequency: { value: 440 },
        periodicWave: null,
        connections: [],
        started: false,
        stopped: false,
        disconnected: false,
        setPeriodicWave(wave) {
          this.periodicWave = wave;
        },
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
  return { ctx, oscillators, gains, periodicWaves };
}

function createMockPanner() {
  return {
    positionX: { value: 0 },
    positionY: { value: 0 },
    positionZ: { value: 1 },
  };
}

test('_startSpatial8d connects LFOs -> GainNodes -> positionX and positionZ', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, oscillators, gains, periodicWaves } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = createMockPanner();
  engine.spatial8dSettings = { enabled: true, cycleSec: 10, direction: 'cw', radius: 3.5 };

  engine._startSpatial8d();

  assert.equal(oscillators.length, 2);
  assert.equal(gains.length, 2);
  assert.equal(periodicWaves.length, 1);

  const [lfoX, lfoZ] = oscillators;
  const [gainX, gainZ] = gains;

  assert.equal(lfoX.type, 'sine');
  assert.equal(lfoX.frequency.value, 0.1);
  assert.equal(lfoZ.frequency.value, 0.1);
  assert.ok(lfoZ.periodicWave);
  assert.equal(lfoX.started, true);
  assert.equal(lfoZ.started, true);

  assert.equal(gainX.gain.value, 3.5);
  assert.equal(gainZ.gain.value, 3.5);
  assert.deepEqual(lfoX.connections, [gainX]);
  assert.deepEqual(lfoZ.connections, [gainZ]);
  assert.deepEqual(gainX.connections, [engine.spatialPanner.positionX]);
  assert.deepEqual(gainZ.connections, [engine.spatialPanner.positionZ]);
});

test('_startSpatial8d reflects ccw direction', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, gains } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = createMockPanner();
  engine.spatial8dSettings = { enabled: true, cycleSec: 8, direction: 'ccw', radius: 2.5 };

  engine._startSpatial8d();

  assert.equal(gains[0].gain.value, -2.5);
  assert.equal(gains[1].gain.value, 2.5);
});

test('_startSpatial8d guards against duplicate LFOs', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, oscillators, gains } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = createMockPanner();
  engine.spatial8dSettings = { enabled: true, cycleSec: 14, direction: 'cw', radius: 2.0 };

  engine._startSpatial8d();
  engine._startSpatial8d();

  assert.equal(oscillators.length, 2);
  assert.equal(gains.length, 2);
});

test('_stopSpatial8d stops/disconnects all LFOs and GainNodes and resets position', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, oscillators, gains } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = createMockPanner();
  engine.spatialPanner.positionX.value = 1.5;
  engine.spatialPanner.positionY.value = 0.5;
  engine.spatialPanner.positionZ.value = -1.2;
  engine.spatial8dSettings = { enabled: true, cycleSec: 14, direction: 'cw', radius: 2.0 };

  engine._startSpatial8d();
  engine._stopSpatial8d();

  for (const osc of oscillators) {
    assert.equal(osc.stopped, true);
    assert.equal(osc.disconnected, true);
  }
  for (const gain of gains) {
    assert.equal(gain.disconnected, true);
  }
  assert.equal(engine._spatial8dLfoX, null);
  assert.equal(engine._spatial8dLfoZ, null);
  assert.equal(engine._spatial8dGainX, null);
  assert.equal(engine._spatial8dGainZ, null);
  assert.equal(engine.spatialPanner.positionX.value, 0);
  assert.equal(engine.spatialPanner.positionY.value, 0);
  assert.equal(engine.spatialPanner.positionZ.value, 0);
});

test('repeated enable/disable does not leak nodes', () => {
  const AudioEngine = loadAudioEngineClass();
  const { ctx, oscillators, gains } = createMockContext();
  const engine = Object.create(AudioEngine.prototype);
  engine.ctx = ctx;
  engine.spatialPanner = createMockPanner();

  engine.setSpatial8d({ enabled: true, cycleSec: 12, direction: 'cw', radius: 2.0 });
  engine.setSpatial8d({ enabled: false });
  engine.setSpatial8d({ enabled: true, cycleSec: 6, direction: 'ccw', radius: 4.0 });
  engine.setSpatial8d({ enabled: false });

  assert.equal(oscillators.length, 4);
  assert.equal(gains.length, 4);
  for (const osc of oscillators) {
    assert.equal(osc.stopped, true);
    assert.equal(osc.disconnected, true);
  }
  for (const gain of gains) {
    assert.equal(gain.disconnected, true);
  }
});
