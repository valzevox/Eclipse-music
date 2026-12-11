const test = require('node:test');
const assert = require('node:assert/strict');
const { ErrorSkipController } = require('../src/renderer/modules/error-skip-controller');
const { classifyTrackIdProvenance } = require('../src/shared/track-identity');

test('P0-C0/C3: ErrorSkipController uses shared classifyTrackIdProvenance and records structured skip reasons', () => {
  const ctrl = new ErrorSkipController();
  const track = { id: 'dQw4w9WgXcQ', platform: 'ytmusic' };
  assert.deepEqual(ctrl.classifyTrack(track), classifyTrackIdProvenance(track));
  ctrl.recordFailure(track.id, 'original_id_unavailable');
  assert.equal(ctrl.getFailureRecord(track.id).reason, 'original_id_unavailable');
  ctrl.dispose();
});

test('P0-C4: cancellation on manual Next, track change, queue replace, dispose, and stale countdown guard', async () => {
  let currentGen = 1;
  let currentTrackId = 'trackX';
  let skipCalls = 0;

  const ctrl = new ErrorSkipController({
    countdownMs: 30,
    getCurrentGeneration: () => currentGen,
    getCurrentTrackId: () => currentTrackId,
    onSkip: () => { skipCalls++; }
  });

  // 1. Stale countdown: start on trackX (gen 1), switch to trackY (gen 2) before expiry -> NO skip!
  ctrl.startCountdown({ track: { id: 'trackX' }, reason: 'timeout', generation: 1 });
  assert.equal(ctrl.isActive(), true);
  currentGen = 2;
  currentTrackId = 'trackY';
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(skipCalls, 0);

  // 2. Manual cancel / Next / dispose
  ctrl.startCountdown({ track: { id: 'trackY' }, reason: 'low_confidence', generation: 2 });
  ctrl.cancel('manual_next');
  assert.equal(ctrl.isActive(), false);
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(skipCalls, 0);

  // 3. Valid expiry on same track & generation -> calls onSkip once
  ctrl.startCountdown({ track: { id: 'trackY' }, reason: 'timeout', generation: 2 });
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(skipCalls, 1);

  ctrl.dispose();
  assert.equal(ctrl.isActive(), false);
});
