const test = require('node:test');
const assert = require('node:assert/strict');

const { createManualUpdateController } = require('../src/renderer/ui/manual-update-controller');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn(id) {
      timers.delete(id);
    },
    flushAll() {
      for (const [id, entry] of Array.from(timers.entries())) {
        timers.delete(id);
        entry.fn();
      }
    },
    count() {
      return timers.size;
    },
  };
}

function setupController(overrides = {}) {
  const timers = createFakeTimers();
  const storage = new Map();
  const toasts = [];
  const openedModals = [];
  let isModalHidden = true;
  let buttonChecking = false;
  let isWaitingToRestart = false;
  let latestUpdateInfo = null;
  let canNativeInstall = false;
  let fallbackReleaseUrl = '';
  const checkCalls = [];
  const fetchCalls = [];

  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
  };

  function populateOtaUpdateSheet(info, opts = {}) {
    const isManual = Boolean(opts.isManual);
    if (!isManual && !isModalHidden) return false;
    const rawVer = String(info?.version || '').replace(/^v/i, '');
    const ignoredVer = localStorage.getItem('eclipse_ignored_update_ver') || '';
    const snoozeUntil = parseInt(localStorage.getItem('eclipse_update_snooze') || '0', 10) || 0;
    if (!isManual && rawVer && (ignoredVer === rawVer || snoozeUntil > Date.now())) {
      return false;
    }
    isModalHidden = false;
    openedModals.push({ info, isManual });
    return true;
  }

  const api = overrides.api !== undefined
    ? overrides.api
    : {
        checkForUpdates: async (requestId) => {
          checkCalls.push(requestId);
          return { ok: true, requestId };
        },
      };

  const fetchImpl = overrides.fetchImpl || (async (url) => {
    fetchCalls.push(url);
    return {
      ok: true,
      json: async () => ({
        tag_name: 'v1.7.0',
        body: '<img src="banner.png">Release notes',
        published_at: '2027-01-01T00:00:00Z',
        html_url: 'https://github.com/valzevox/Eclipse-music/releases/tag/v1.7.0',
      }),
    };
  });

  const controller = createManualUpdateController({
    api,
    fetchImpl,
    isOnline: overrides.isOnline || (() => true),
    currentAppVersion: overrides.currentAppVersion || '1.6.1',
    onStartChecking: () => { buttonChecking = true; },
    onRestoreButton: () => { buttonChecking = false; },
    showToast: (msg, type) => toasts.push({ msg, type }),
    populateOtaUpdateSheet,
    getIsWaitingToRestart: () => isWaitingToRestart,
    setIsWaitingToRestart: (v) => { isWaitingToRestart = v; },
    setLatestUpdateInfo: (v) => { latestUpdateInfo = v; },
    setCanNativeInstall: (v) => { canNativeInstall = v; },
    setFallbackReleaseUrl: (v) => { fallbackReleaseUrl = v; },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    timeoutMs: 15000,
  });

  return {
    controller,
    timers,
    localStorage,
    toasts,
    openedModals,
    checkCalls,
    fetchCalls,
    isButtonChecking: () => buttonChecking,
    isModalHidden: () => isModalHidden,
    setModalHidden: (v) => { isModalHidden = v; },
    getLatestUpdateInfo: () => latestUpdateInfo,
    getCanNativeInstall: () => canNativeInstall,
    getFallbackReleaseUrl: () => fallbackReleaseUrl,
  };
}

test('Case A: manual check generates distinct requestId and bypasses ignoredVer/snooze', async () => {
  const ctx = setupController();
  ctx.localStorage.setItem('eclipse_ignored_update_ver', '1.7.0');
  ctx.localStorage.setItem('eclipse_update_snooze', String(Date.now() + 60_000));

  const req1 = await ctx.controller.startManualCheck();
  assert.ok(req1);
  assert.equal(ctx.isButtonChecking(), true);

  const opened = await ctx.controller.handleUpdateAvailable({
    version: '1.7.0',
    canInstall: true,
    releaseNotes: '<img src="x.png">',
    publishedAt: '2027-01-01T00:00:00Z',
    requestId: req1,
  });
  assert.equal(opened, true);
  assert.equal(ctx.isButtonChecking(), false);
  assert.equal(ctx.getCanNativeInstall(), true);
  assert.equal(ctx.openedModals.length, 1);

  const req2 = await ctx.controller.startManualCheck();
  assert.ok(req2);
  assert.notEqual(req1, req2);
});

test('Case B: auto-check respects ignoredVer/snooze and does not duplicate open modal', async () => {
  const ctx = setupController();
  ctx.localStorage.setItem('eclipse_ignored_update_ver', '1.7.0');

  assert.equal(await ctx.controller.handleUpdateAvailable({
    version: '1.7.0',
    releaseNotes: '<img src="x.png">',
    publishedAt: '2027-01-01T00:00:00Z',
  }), false);
  assert.equal(ctx.openedModals.length, 0);

  ctx.localStorage.setItem('eclipse_ignored_update_ver', '');
  ctx.localStorage.setItem('eclipse_update_snooze', String(Date.now() + 60_000));
  assert.equal(await ctx.controller.handleUpdateAvailable({
    version: '1.7.1',
    releaseNotes: '<img src="x.png">',
    publishedAt: '2027-01-01T00:00:00Z',
  }), false);
  assert.equal(ctx.openedModals.length, 0);

  ctx.localStorage.setItem('eclipse_update_snooze', '0');
  assert.equal(await ctx.controller.handleUpdateAvailable({
    version: '1.7.1',
    releaseNotes: '<img src="x.png">',
    publishedAt: '2027-01-01T00:00:00Z',
  }), true);
  assert.equal(await ctx.controller.handleUpdateAvailable({
    version: '1.7.2',
    releaseNotes: '<img src="x.png">',
    publishedAt: '2027-01-01T00:00:00Z',
  }), false);
  assert.equal(ctx.openedModals.length, 1);
});

test('Case C: stale/earlier requestId responses are ignored', async () => {
  const ctx = setupController();
  const req1 = await ctx.controller.startManualCheck();
  ctx.controller.restoreButton();
  const req2 = await ctx.controller.startManualCheck();

  assert.equal(await ctx.controller.handleUpdateAvailable({ version: '1.7.0', requestId: req1 }), false);
  assert.equal(ctx.controller.handleUpdateNotAvailable({ requestId: req1 }), false);
  assert.equal(ctx.controller.handleUpdateError({ message: 'old error', requestId: req1 }), false);
  assert.equal(ctx.openedModals.length, 0);
  assert.equal(ctx.toasts.length, 0);

  assert.equal(ctx.controller.handleUpdateNotAvailable({ requestId: req2 }), true);
  assert.equal(ctx.toasts.length, 1);
  assert.equal(ctx.toasts[0].type, 'success');
});

test('Case D: authoritative native result invalidates competing 15s fallback', async () => {
  const deferred = createDeferred();
  const ctx = setupController({
    api: {
      checkForUpdates: () => deferred.promise,
    },
  });

  const req1 = await Promise.resolve().then(() => {
    const p = ctx.controller.startManualCheck();
    deferred.resolve({ ok: true });
    return p;
  });

  await ctx.controller.handleUpdateAvailable({
    version: '1.7.0',
    canInstall: true,
    releaseNotes: '<img src="x.png">',
    publishedAt: '2027-01-01T00:00:00Z',
    requestId: req1,
  });

  ctx.timers.flushAll();
  assert.equal(ctx.fetchCalls.length, 0);
  assert.equal(ctx.openedModals.length, 1);
});

test('Case E: repeated clicks while check is in flight do not duplicate checks or modals', async () => {
  const deferred = createDeferred();
  const ctx = setupController({
    api: {
      checkForUpdates: (reqId) => {
        ctx.checkCalls.push(reqId);
        return deferred.promise;
      },
    },
  });

  const p1 = ctx.controller.startManualCheck();
  const p2 = ctx.controller.startManualCheck();
  deferred.resolve({ ok: true });

  const [req1, req2] = await Promise.all([p1, p2]);
  assert.ok(req1);
  assert.equal(req2, null);
  assert.equal(ctx.checkCalls.length, 1);
});

test('Case F: 15s timeout triggers fallback and recovers cleanly', async () => {
  const deferred = createDeferred();
  const ctx = setupController({
    api: {
      checkForUpdates: () => deferred.promise,
    },
  });

  const startPromise = ctx.controller.startManualCheck();
  assert.equal(ctx.timers.count(), 1);
  ctx.timers.flushAll();
  await new Promise((r) => setImmediate(r));
  deferred.resolve({ ok: true });
  await startPromise;

  assert.equal(ctx.fetchCalls.length, 1);
  assert.equal(ctx.openedModals.length, 1);
  assert.equal(ctx.isButtonChecking(), false);
});

test('Case G: restoreButton() never invalidates valid manual results', async () => {
  const ctx = setupController();
  const req1 = await ctx.controller.startManualCheck();
  ctx.controller.restoreButton();

  const opened = await ctx.controller.handleUpdateAvailable({
    version: '1.7.0',
    canInstall: true,
    releaseNotes: '<img src="x.png">',
    publishedAt: '2027-01-01T00:00:00Z',
    requestId: req1,
  });
  assert.equal(opened, true);
  assert.equal(ctx.openedModals.length, 1);
});
