const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function createUpdaterHarness() {
  let manualUpdateCheck = false;
  let manualCheckSeq = 0;
  let checkTimeoutId = null;
  let isModalHidden = true;
  let modalOpenCount = 0;
  const storage = new Map();
  const btn = { disabled: false, innerHTML: 'Check for updates' };
  const toasts = [];

  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  };

  function restoreButton() {
    manualUpdateCheck = false;
    if (checkTimeoutId) {
      clearTimeout(checkTimeoutId);
      checkTimeoutId = null;
    }
    btn.disabled = false;
    btn.innerHTML = 'Check for updates';
  }

  function populateOtaUpdateSheet(info, opts = {}) {
    const isManual = typeof opts.isManual === 'boolean' ? opts.isManual : manualUpdateCheck;
    if (!isManual && !isModalHidden) return false;

    const rawVer = String(info?.version || '').replace(/^v/i, '');
    const ignoredVer = localStorage.getItem('eclipse_ignored_update_ver') || '';
    const snoozeUntil = parseInt(localStorage.getItem('eclipse_update_snooze') || '0', 10) || 0;
    if (!isManual && rawVer && (ignoredVer === rawVer || snoozeUntil > Date.now())) {
      return false;
    }

    isModalHidden = false;
    modalOpenCount += 1;
    return true;
  }

  function startManualCheck() {
    if (manualUpdateCheck) return null;
    manualUpdateCheck = true;
    const seq = ++manualCheckSeq;
    btn.disabled = true;
    btn.innerHTML = 'Checking...';
    return seq;
  }

  function handleUpdateAvailable(info, seqAtStart = manualCheckSeq) {
    const wasManual = !!manualUpdateCheck;
    restoreButton();
    if (wasManual && seqAtStart !== manualCheckSeq) return false;
    return populateOtaUpdateSheet(info, { isManual: wasManual });
  }

  function handleDirectCheckResult(info, seq) {
    const wasManual = !!manualUpdateCheck;
    if (seq !== manualCheckSeq) return false;
    restoreButton();
    return populateOtaUpdateSheet(info, { isManual: wasManual });
  }

  function showToast(msg, type) {
    toasts.push({ msg, type });
  }

  return {
    btn,
    localStorage,
    toasts,
    getState: () => ({ manualUpdateCheck, manualCheckSeq, isModalHidden, modalOpenCount }),
    setModalHidden: (v) => { isModalHidden = v; },
    startManualCheck,
    restoreButton,
    populateOtaUpdateSheet,
    handleUpdateAvailable,
    handleDirectCheckResult,
    showToast,
  };
}

test('manual check bypasses eclipse_ignored_update_ver and eclipse_update_snooze', () => {
  const h = createUpdaterHarness();
  h.localStorage.setItem('eclipse_ignored_update_ver', '1.6.2');
  h.localStorage.setItem('eclipse_update_snooze', String(Date.now() + 60_000));

  const seq = h.startManualCheck();
  assert.equal(h.btn.disabled, true);

  const opened = h.handleUpdateAvailable({ version: '1.6.2' }, seq);
  assert.equal(opened, true);
  assert.equal(h.getState().isModalHidden, false);
  assert.equal(h.btn.disabled, false);
  assert.equal(h.getState().manualUpdateCheck, false);
});

test('auto-check respects eclipse_ignored_update_ver and eclipse_update_snooze', () => {
  const h = createUpdaterHarness();
  h.localStorage.setItem('eclipse_ignored_update_ver', '1.6.2');

  assert.equal(h.handleUpdateAvailable({ version: '1.6.2' }), false);
  assert.equal(h.getState().isModalHidden, true);

  h.localStorage.setItem('eclipse_ignored_update_ver', '');
  h.localStorage.setItem('eclipse_update_snooze', String(Date.now() + 60_000));
  assert.equal(h.handleUpdateAvailable({ version: '1.6.3' }), false);
  assert.equal(h.getState().isModalHidden, true);
});

test('auto-check does not duplicate or overwrite an already open modal', () => {
  const h = createUpdaterHarness();
  assert.equal(h.populateOtaUpdateSheet({ version: '1.6.2' }, { isManual: false }), true);
  assert.equal(h.getState().modalOpenCount, 1);

  assert.equal(h.populateOtaUpdateSheet({ version: '1.6.3' }, { isManual: false }), false);
  assert.equal(h.getState().modalOpenCount, 1);
});

test('correlation ID drops stale responses from superseded manual checks', () => {
  const h = createUpdaterHarness();
  const seq1 = h.startManualCheck();
  h.restoreButton();
  const seq2 = h.startManualCheck();

  assert.notEqual(seq1, seq2);
  assert.equal(h.handleDirectCheckResult({ version: '1.6.2' }, seq1), false);
  assert.equal(h.getState().isModalHidden, true);

  assert.equal(h.handleDirectCheckResult({ version: '1.6.2' }, seq2), true);
  assert.equal(h.getState().isModalHidden, false);
  assert.equal(h.btn.disabled, false);
});

test('tutorialDone returns true for existing installations with eclipse-library.db or storage.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-platform-test-'));
  const origAppData = process.env.APPDATA;
  try {
    process.env.APPDATA = tmpDir;
    const dataDir = path.join(tmpDir, 'Eclipse');
    fs.mkdirSync(dataDir, { recursive: true });

    const platformPath = require.resolve('../src/shared/platform');
    delete require.cache[platformPath];
    let platform = require('../src/shared/platform');
    assert.equal(typeof platform.tutorialDone, 'function');

    fs.writeFileSync(path.join(dataDir, 'eclipse-library.db'), '');
    assert.equal(platform.tutorialDone(), true);

    fs.unlinkSync(path.join(dataDir, 'eclipse-library.db'));
    fs.writeFileSync(path.join(dataDir, 'storage.json'), '{}');
    assert.equal(platform.tutorialDone(), true);
  } finally {
    if (origAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = origAppData;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
