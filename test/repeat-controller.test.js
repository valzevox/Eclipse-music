const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MODES,
  normalizeRepeatN,
  cycleMode,
  onTrackEnded
} = require('../src/renderer/modules/repeat-controller');

test('P1-1: cycleMode cycles off -> all -> one -> repeat-n -> stop-after -> off', () => {
  let mode = 'off';
  const visited = [];
  for (let i = 0; i < MODES.length; i++) {
    mode = cycleMode(mode);
    visited.push(mode);
  }
  assert.deepEqual(visited, ['all', 'one', 'repeat-n', 'stop-after', 'off']);
});

test('P1-1: repeat-n with N=3 replays twice then advances and resets remaining for next track', () => {
  let state = { repeatMode: 'repeat-n', repeatNTarget: 3, repeatNRemaining: 2 };

  // End 1 -> replay (remaining 1)
  let res = onTrackEnded(state);
  assert.equal(res.action, 'replay');
  assert.equal(res.nextRemaining, 1);

  // End 2 -> replay (remaining 0)
  res = onTrackEnded({ ...state, repeatNRemaining: res.nextRemaining });
  assert.equal(res.action, 'replay');
  assert.equal(res.nextRemaining, 0);

  // End 3 -> next track, reset remaining to target - 1 (2)
  res = onTrackEnded({ ...state, repeatNRemaining: res.nextRemaining });
  assert.equal(res.action, 'next');
  assert.equal(res.nextMode, 'repeat-n');
  assert.equal(res.nextRemaining, 2);
});

test('P1-1: stop-after stops playback and resets repeatMode to off', () => {
  const res = onTrackEnded({ repeatMode: 'stop-after', repeatNTarget: 3, repeatNRemaining: 0 });
  assert.equal(res.action, 'stop');
  assert.equal(res.nextMode, 'off');
  assert.equal(res.nextRemaining, 0);
});

test('P1-1: normalizeRepeatN clamps invalid/bounds cleanly', () => {
  assert.equal(normalizeRepeatN(0), 3);
  assert.equal(normalizeRepeatN(-5), 3);
  assert.equal(normalizeRepeatN(5), 5);
  assert.equal(normalizeRepeatN(200), 99);
});

test('P1-1: Repeat-N with N=2, 3, 5 plays exact total times and bypasses AutoMix until final play', () => {
  for (const n of [2, 3, 5]) {
    let rem = n - 1;
    let totalPlays = 1;
    while (rem > 0) {
      assert.equal(
        require('../src/renderer/modules/repeat-controller').shouldBypassAutoMix({ repeatMode: 'repeat-n', repeatNRemaining: rem }),
        true
      );
      const res = onTrackEnded({ repeatMode: 'repeat-n', repeatNTarget: n, repeatNRemaining: rem });
      assert.equal(res.action, 'replay');
      rem = res.nextRemaining;
      totalPlays++;
    }
    assert.equal(totalPlays, n);
    assert.equal(
      require('../src/renderer/modules/repeat-controller').shouldBypassAutoMix({ repeatMode: 'repeat-n', repeatNRemaining: 0 }),
      false
    );
  }
});

test('P1-1: stop-after bypasses AutoMix and resets mode to off', () => {
  const { shouldBypassAutoMix } = require('../src/renderer/modules/repeat-controller');
  assert.equal(shouldBypassAutoMix({ repeatMode: 'stop-after', repeatNRemaining: 0 }), true);
  const res = onTrackEnded({ repeatMode: 'stop-after', repeatNTarget: 3, repeatNRemaining: 0 });
  assert.equal(res.action, 'stop');
  assert.equal(res.nextMode, 'off');
});
