const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_SEC,
  clampStreamTimeoutSec,
  getStreamTimeoutSec,
  getStreamTimeoutMs,
  setStreamTimeoutSec
} = require('../src/shared/stream-timeout');

test('P0-A: stream timeout helper clamps [5, 30] with canonical default 20s', () => {
  assert.equal(DEFAULT_SEC, 20);
  assert.equal(getStreamTimeoutSec(), 20);
  assert.equal(getStreamTimeoutMs(), 20000);
  assert.equal(clampStreamTimeoutSec(1), 5);
  assert.equal(clampStreamTimeoutSec(99), 30);
  assert.equal(clampStreamTimeoutSec('abc'), 20);

  // Mock localStorage
  const store = new Map();
  global.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  };
  try {
    assert.equal(setStreamTimeoutSec(8), 8);
    assert.equal(getStreamTimeoutSec(), 8);
    assert.equal(getStreamTimeoutMs(), 8000);
    assert.equal(setStreamTimeoutSec(45), 30);
    assert.equal(getStreamTimeoutSec(), 30);
  } finally {
    delete global.localStorage;
  }
});
