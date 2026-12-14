const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldLoopBack, addBookmark } = require('../src/shared/ab-loop-core.js');

test('shouldLoopBack returns null when disabled', () => {
  assert.equal(shouldLoopBack({ currentTime: 40, a: 10, b: 30, enabled: false }), null);
});

test('shouldLoopBack returns null when b <= a or a < 0', () => {
  assert.equal(shouldLoopBack({ currentTime: 40, a: 30, b: 30, enabled: true }), null);
  assert.equal(shouldLoopBack({ currentTime: 40, a: 35, b: 30, enabled: true }), null);
  assert.equal(shouldLoopBack({ currentTime: 40, a: -1, b: 30, enabled: true }), null);
});

test('shouldLoopBack returns a when currentTime >= b and null when < b', () => {
  assert.equal(shouldLoopBack({ currentTime: 30, a: 10, b: 30, enabled: true }), 10);
  assert.equal(shouldLoopBack({ currentTime: 31.5, a: 10, b: 30, enabled: true }), 10);
  assert.equal(shouldLoopBack({ currentTime: 29.9, a: 10, b: 30, enabled: true }), null);
});

test('addBookmark sorts by time, drops duplicates within 0.5s, keeps 0.6s apart', () => {
  let list = [];
  list = addBookmark(list, 30, 'chorus');
  list = addBookmark(list, 10, 'intro');
  assert.deepEqual(list, [
    { time: 10, label: 'intro' },
    { time: 30, label: 'chorus' },
  ]);

  list = addBookmark(list, 10.4, 'dup');
  assert.equal(list.length, 2);

  list = addBookmark(list, 10.6, 'kept');
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((b) => b.time), [10, 10.6, 30]);
});
