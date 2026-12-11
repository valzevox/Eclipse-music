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

test('P0-A: server.js wires AbortSignal, deadlineTimer, and single-response guard in handleStreamInfo', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');
  const execStart = serverSrc.indexOf('function executeYtDlp(');
  const execEnd = serverSrc.indexOf('\nconst thumbHostFails', execStart);
  const execBody = serverSrc.slice(execStart, execEnd);
  assert.ok(execBody.includes('opts.signal'), 'executeYtDlp must support AbortSignal');
  assert.ok(execBody.includes("proc.kill('SIGKILL')"), 'executeYtDlp must kill child on abort/timeout');

  const hStart = serverSrc.indexOf('async function handleStreamInfo(');
  const hEnd = serverSrc.indexOf('\nfunction upgradeArtworkUrl(', hStart);
  const hBody = serverSrc.slice(hStart, hEnd);
  assert.ok(hBody.includes('clampStreamTimeoutSec(timeoutSec)'), 'handleStreamInfo must clamp timeoutSec [5, 30] with 20s default');
  assert.ok(hBody.includes('signal: reqAbortController.signal'), 'runYtDlp must pass reqAbortController.signal');
  assert.ok(hBody.includes('const isAborted = () => timedOut || reqAbortController.signal.aborted;'), 'abort guard must cover timeout and client disconnect');
  assert.ok(!hBody.includes('if (timedOut || res.writableEnded) return;'), 'response guards must use isAborted() so disconnect also blocks a response');
  assert.equal((hBody.match(/if \(isAborted\(\) \|\| res\.writableEnded\) return;/g) || []).length, 2, 'success and final paths must never send a second response after timeout/disconnect');
});
