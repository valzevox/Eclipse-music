const test = require('node:test');
const assert = require('node:assert/strict');

const { StemMixer, STEM_MODES } = require('../src/renderer/audio/stem-mixer.js');
const {
  StemUIController,
  SEPARATION_STATUS,
  MODEL_STATUS,
  formatBytes,
} = require('../src/renderer/modules/stem-ui.js');

function createMockGainNode(initialValue = 0) {
  const calls = [];
  const param = {
    value: initialValue,
    cancelScheduledValues(t) {
      calls.push({ op: 'cancelScheduledValues', t });
    },
    setValueAtTime(v, t) {
      this.value = v;
      calls.push({ op: 'setValueAtTime', v, t });
    },
    linearRampToValueAtTime(v, t) {
      this.value = v;
      calls.push({ op: 'linearRampToValueAtTime', v, t });
    },
  };
  return { gain: param, calls };
}

function createMockMediaElement({ currentTime = 0, playbackRate = 1, shouldRejectPlay = false } = {}) {
  const listeners = new Map();
  let paused = false;
  return {
    currentTime,
    playbackRate,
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
      for (const fn of listeners.get(type) || []) fn(payload);
    },
    play() {
      paused = false;
      if (shouldRejectPlay) {
        return Promise.reject(new Error('NotAllowedError: play rejected'));
      }
      return Promise.resolve();
    },
    pause() {
      paused = true;
    },
  };
}

test('StemMixer mode switching & zero-click crossfade', () => {
  const originalGainNode = createMockGainNode(1);
  const vocalsGainNode = createMockGainNode(0);
  const instrumentalGainNode = createMockGainNode(0);

  const mixer = new StemMixer({
    audioContext: { currentTime: 10.0 },
    originalGainNode,
    vocalsGainNode,
    instrumentalGainNode,
    crossfadeSec: 0.04,
  });

  assert.equal(mixer.mode, STEM_MODES.ORIGINAL);
  assert.deepEqual(mixer.getTargetGains(), { original: 1, vocals: 0, instrumental: 0 });

  mixer.setMode(STEM_MODES.VOCALS);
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

  mixer.setStemMuted('vocals', true);
  assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 0, instrumental: 0.35 });

  assert.throws(() => mixer.setMode('invalid-mode'), /Invalid stem mode/);
});

test('StemMixer authoritative master clock & gentle playback-rate drift correction', () => {
  const vocalsEl = createMockMediaElement({ currentTime: 10.0, playbackRate: 1.0 });
  const instrumentalEl = createMockMediaElement({ currentTime: 10.0, playbackRate: 1.0 });

  const mixer = new StemMixer({
    vocalsEl,
    instrumentalEl,
    deadbandSec: 0.025,
    hardSeekThresholdSec: 0.25,
    maxRateAdjust: 0.04,
    rateKp: 0.5,
  });

  // Within deadband -> in-sync, rate stays 1.0
  const inSync = mixer.syncToMaster(10.01, vocalsEl);
  assert.equal(inSync.action, 'in-sync');
  assert.equal(vocalsEl.playbackRate, 1.0);

  // Small positive drift (master ahead by 0.06s) -> gentle speed-up
  const nudgeUp = mixer.syncToMaster(10.06, vocalsEl);
  assert.equal(nudgeUp.action, 'rate-adjust');
  assert.ok(vocalsEl.playbackRate > 1.0 && vocalsEl.playbackRate <= 1.04);

  // Small negative drift (master behind by 0.12s) -> clamped slow-down
  const nudgeDown = mixer.syncToMaster(9.88, vocalsEl);
  assert.equal(nudgeDown.action, 'rate-adjust');
  assert.equal(vocalsEl.playbackRate, 0.96);

  // Large drift (> 0.25s) -> hard-seek and reset playbackRate
  const hardSeek = mixer.syncToMaster(15.0, instrumentalEl);
  assert.equal(hardSeek.action, 'hard-seek');
  assert.equal(instrumentalEl.currentTime, 15.0);
  assert.equal(instrumentalEl.playbackRate, 1.0);
});

test('StemMixer automatic rollback to Original on playback rejection or stem error', async () => {
  const vocalsEl = createMockMediaElement({ shouldRejectPlay: true });
  const instrumentalEl = createMockMediaElement({ shouldRejectPlay: false });
  let rollbackEvent = null;

  const mixer = new StemMixer({
    vocalsEl,
    instrumentalEl,
    onRollback: (evt) => {
      rollbackEvent = evt;
    },
  });

  mixer.setMode(STEM_MODES.VOCALS);
  const res = await mixer.playStems(5.0);

  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(mixer.mode, STEM_MODES.ORIGINAL);
  assert.equal(rollbackEvent.reason, 'stem-play-rejected');
  assert.equal(rollbackEvent.previousMode, STEM_MODES.VOCALS);
  assert.equal(instrumentalEl.paused, true);

  // Also verify element error event triggers rollback
  const vocalsEl2 = createMockMediaElement();
  const instrumentalEl2 = createMockMediaElement();
  mixer.attachElements({ vocalsEl: vocalsEl2, instrumentalEl: instrumentalEl2 });
  mixer.setMode(STEM_MODES.CUSTOM);
  vocalsEl2.emit('error', new Error('MEDIA_ERR_DECODE'));
  assert.equal(mixer.mode, STEM_MODES.ORIGINAL);
});

test('StemUIController state machine transitions, model BLOCKED gate, and cache formatting', () => {
  const ui = new StemUIController();

  // Default state: idle, model BLOCKED
  assert.equal(ui.getState().status, SEPARATION_STATUS.IDLE);
  assert.equal(ui.getState().modelStatus, MODEL_STATUS.BLOCKED);
  assert.equal(ui.getState().canSeparate, false);

  // Cannot start while model is BLOCKED
  const blockedStart = ui.start('track-1');
  assert.equal(blockedStart.ok, false);
  assert.equal(blockedStart.reason, 'model-blocked');

  // Verify model -> can start
  ui.setModelStatus(MODEL_STATUS.VERIFIED);
  assert.equal(ui.getState().canSeparate, true);

  const started = ui.start('track-1');
  assert.equal(started.ok, true);
  assert.equal(ui.getState().status, SEPARATION_STATUS.QUEUED);

  ui.transition(SEPARATION_STATUS.PROCESSING);
  ui.setProgress(42);
  assert.equal(ui.getState().progress, 42);

  // Cancel from processing
  const cancelled = ui.cancel();
  assert.equal(cancelled.ok, true);
  assert.equal(ui.getState().status, SEPARATION_STATUS.CANCELLED);

  // Retry from cancelled -> queued
  const retried = ui.retry();
  assert.equal(retried.ok, true);
  assert.equal(ui.getState().status, SEPARATION_STATUS.QUEUED);
  assert.equal(ui.getState().progress, 0);

  // Complete flow
  ui.transition(SEPARATION_STATUS.PROCESSING);
  ui.transition(SEPARATION_STATUS.COMPLETED);
  assert.equal(ui.getState().status, SEPARATION_STATUS.COMPLETED);
  assert.equal(ui.getState().progress, 100);

  // Invalid transition throws
  assert.throws(() => ui.transition(SEPARATION_STATUS.PROCESSING), /Invalid state transition/);

  // Cache size formatting
  ui.setCacheSize(15 * 1024 * 1024);
  assert.equal(ui.getState().cacheSizeFormatted, '15.0 MB');
  assert.equal(formatBytes(0), '0 B');
});
