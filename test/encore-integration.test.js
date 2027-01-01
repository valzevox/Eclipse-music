// JavaScript / encore-integration.test.js / Node test runner / Lifecycle, dual-deck & Analytics integration tests
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../src/shared/encore-core');
const { createEncoreRuntime, STORAGE_KEY } = require('../src/renderer/features/encore');
const { EclipseAnalyticsManager } = require('../src/renderer/features/eclipse-analytics');

function createMockTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = map.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatch(type, event = {}) {
      const list = (map.get(type) || []).slice();
      for (const fn of list) fn(event);
    },
    listenerCount(type) {
      return type ? (map.get(type) || []).length : Array.from(map.values()).reduce((s, a) => s + a.length, 0);
    }
  };
}

function createMemoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const writes = [];
  return {
    data,
    writes,
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { writes.push({ key: k, value: v }); data.set(k, String(v)); },
    removeItem(k) { data.delete(k); }
  };
}

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pendingCount() {
      return timers.size;
    },
    runAll() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, t] of entries) t.fn();
    }
  };
}

test('runtime debounces saves (5s) and flushes immediately on visibilitychange(hidden), pagehide, and beforeunload', () => {
  const storage = createMemoryStorage();
  const win = createMockTarget();
  const doc = Object.assign(createMockTarget(), { hidden: false });
  const timers = createFakeTimers();
  const now = new Date(2026, 11, 31, 20, 0, 0);

  const runtime = createEncoreRuntime({
    storage,
    win,
    doc,
    now: () => now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    saveDebounceMs: 5000
  });
  runtime.init();

  runtime.startTrack({ id: 'LIFE1111111', platform: 'youtube', title: 'Track', artist: 'Artist', duration: 120 }, 0, 'native');
  for (let t = 1; t <= 16; t++) {
    runtime.onTimeUpdate({ currentTime: t, paused: false, durationSec: 120, source: 'native' });
  }
  // 15s flush committed into memory and scheduled a 5s debounced save
  assert.equal(timers.pendingCount(), 1);
  assert.equal(storage.writes.length, 0);

  // Fire debounce timer -> persisted under eclipse_listens_v1
  timers.runAll();
  assert.equal(storage.writes.length, 1);
  assert.equal(storage.writes[0].key, STORAGE_KEY);
  assert.equal(JSON.parse(storage.getItem(STORAGE_KEY)).v, 1);

  // Accumulate 4 more seconds, visibilitychange(visible) must NOT flush
  for (let t = 17; t <= 20; t++) {
    runtime.onTimeUpdate({ currentTime: t, paused: false, durationSec: 120, source: 'native' });
  }
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  assert.equal(runtime.getDebugState().pendingSecs, 5);

  // visibilitychange(hidden) flushes & writes immediately
  doc.hidden = true;
  doc.dispatch('visibilitychange');
  assert.equal(runtime.getDebugState().pendingSecs, 0);
  assert.equal(storage.writes.length, 2);

  // pagehide flushes pending seconds immediately
  for (let t = 21; t <= 25; t++) {
    runtime.onTimeUpdate({ currentTime: t, paused: false, durationSec: 120, source: 'native' });
  }
  win.dispatch('pagehide');
  assert.equal(runtime.getDebugState().pendingSecs, 0);
  assert.equal(storage.writes.length, 3);

  // beforeunload flushes pending seconds immediately
  for (let t = 26; t <= 30; t++) {
    runtime.onTimeUpdate({ currentTime: t, paused: false, durationSec: 120, source: 'native' });
  }
  win.dispatch('beforeunload');
  assert.equal(runtime.getDebugState().pendingSecs, 0);
  const persisted = JSON.parse(storage.getItem(STORAGE_KEY));
  const summary = core.summarizeForPeriod(persisted, 7, now);
  assert.equal(summary.totalPlays, 1);
  assert.equal(summary.totalSecs, 30);

  runtime.destroy();
});

test('runtime retries storage write with compact(90) on quota error', () => {
  const now = new Date(2026, 11, 31, 12, 0, 0);
  const oldDate = new Date(2026, 6, 1, 12, 0, 0); // >90 days old
  const recentDate = new Date(2026, 11, 30, 12, 0, 0);

  const db = core.createEmptyDb();
  const kOld = core.rememberTrack(db, { id: 'QUOTAOLD111', title: 'Old', artist: 'A' });
  const kNew = core.rememberTrack(db, { id: 'QUOTANEW111', title: 'New', artist: 'B' });
  core.addEntry(db, kOld, 2, 180, oldDate);
  core.addEntry(db, kNew, 1, 60, recentDate);

  let attempts = 0;
  let finalRaw = null;
  const quotaStorage = {
    getItem: (k) => (k === STORAGE_KEY ? JSON.stringify(db) : null),
    setItem: (k, v) => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('Storage quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      finalRaw = v;
    }
  };

  const runtime = createEncoreRuntime({ storage: quotaStorage, win: null, doc: null, now: () => now });
  runtime.startTrack({ id: 'QUOTANEW111', title: 'New', artist: 'B', duration: 120 }, 0, 'native');
  runtime.onTimeUpdate({ currentTime: 2, paused: false, durationSec: 120, source: 'native' });
  runtime.flush();

  assert.equal(attempts, 2, 'retried once after compact(90)');
  assert.ok(finalRaw, 'second write succeeded');
  const saved = JSON.parse(finalRaw);
  assert.equal(saved.days[core.dayKey(oldDate)], undefined, 'day older than 90d folded');
  assert.ok(saved.old && saved.old.k[kOld], 'old day preserved inside db.old');
  runtime.destroy();
});

test('runtime prevents duplicate listeners on re-init/attachAudio and destroy() removes all listeners & timers', () => {
  const storage = createMemoryStorage();
  const win = createMockTarget();
  const doc = Object.assign(createMockTarget(), { hidden: false });
  const audio = Object.assign(createMockTarget(), { currentTime: 0, paused: false, duration: 120 });
  const timers = createFakeTimers();

  const runtime = createEncoreRuntime({
    storage,
    win,
    doc,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  });

  runtime.init({ audio });
  runtime.init({ audio }); // idempotent
  assert.equal(runtime.attachAudio(audio, 'native'), false, 'duplicate attachAudio rejected');

  const initialCount = runtime.getDebugState().attachedListenerCount;
  assert.equal(doc.listenerCount('visibilitychange'), 1);
  assert.equal(win.listenerCount('pagehide'), 1);
  assert.equal(win.listenerCount('beforeunload'), 1);
  assert.equal(win.listenerCount('eclipse:track'), 1);
  assert.equal(audio.listenerCount('timeupdate'), 1);
  assert.equal(audio.listenerCount('seeked'), 1);
  assert.equal(audio.listenerCount('ended'), 1);
  assert.equal(audio.listenerCount('play'), 1);
  assert.equal(initialCount, 8);

  // Schedule pending timer then destroy
  runtime.startTrack({ id: 'CLEAN111111', title: 'Clean', artist: 'Test', duration: 10 }, 0, 'native');
  for (let t = 1; t <= 5; t++) {
    runtime.onTimeUpdate({ currentTime: t, paused: false, durationSec: 10, source: 'native' });
  }
  assert.equal(timers.pendingCount(), 1);

  runtime.destroy();
  assert.equal(timers.pendingCount(), 0);
  assert.equal(runtime.getDebugState().destroyed, true);
  assert.equal(runtime.getDebugState().attachedListenerCount, 0);
  assert.equal(doc.listenerCount(), 0);
  assert.equal(win.listenerCount(), 0);
  assert.equal(audio.listenerCount(), 0);
});

test('runtime guards dual-deck AutoMix handover so two decks are never double-counted', () => {
  const storage = createMemoryStorage();
  const nativeAudio = { currentTime: 0, paused: false, muted: false, duration: 180 };
  const auxAudio = { currentTime: 0, paused: false, muted: false, duration: 180 };
  const coreState = { _autoMixHandover: null, secondaryAudio: auxAudio, history: [] };
  const win = Object.assign(createMockTarget(), {
    EclipseCore: { state: coreState, audio: nativeAudio }
  });
  const now = new Date(2026, 11, 31, 18, 0, 0);

  const runtime = createEncoreRuntime({ storage, win, doc: null, now: () => now });
  runtime.startTrack({ id: 'DECK1111111', title: 'Dual', artist: 'Mix', duration: 180 }, 0, 'native');

  // Aux tick while native is active & playing must be ignored
  const auxRes = runtime.onTimeUpdate({ currentTime: 1, paused: false, durationSec: 180, source: 'aux' });
  assert.equal(auxRes.ignored, true);
  assert.equal(runtime.getDebugState().currentSecs, 0);

  // Native muted pre-buffer during handover while aux is playing must be ignored
  coreState._autoMixHandover = { trackId: 'DECK1111111' };
  nativeAudio.muted = true;
  auxAudio.paused = false;
  const mutedHandoverRes = runtime.onTimeUpdate({ currentTime: 1, paused: false, durationSec: 180, source: 'native' });
  assert.equal(mutedHandoverRes.ignored, true);
  assert.equal(runtime.getDebugState().currentSecs, 0);

  // Handover settled: native unmuted, aux paused, handover cleared
  coreState._autoMixHandover = null;
  nativeAudio.muted = false;
  auxAudio.paused = true;
  const activeRes = runtime.onTimeUpdate({ currentTime: 1, paused: false, durationSec: 180, source: 'native' });
  assert.equal(activeRes.ignored, undefined);
  assert.equal(activeRes.delta, 1);
  assert.equal(runtime.getDebugState().currentSecs, 1);
  runtime.destroy();
});

test('EclipseAnalyticsManager consumes real Encore stats, falls back to history when empty, and escapes HTML metadata', () => {
  const now = new Date(2026, 11, 31, 22, 30, 0);
  const storage = createMemoryStorage({
    devsize_history: JSON.stringify([
      { id: 'LEG11111111', title: 'Legacy Track', artist: 'Old Artist', duration: 240, playedAt: now.getTime() }
    ])
  });

  // 1. Empty Encore -> falls back to legacy devsize_history
  const emptyRuntime = createEncoreRuntime({ storage: createMemoryStorage(), win: null, doc: null, now: () => now });
  const mgr = new EclipseAnalyticsManager({ storage, encore: emptyRuntime });
  const fallback = mgr.computeAnalytics('30d');
  assert.equal(fallback.dataSource, 'history');
  assert.equal(fallback.totalPlays, 1);
  assert.equal(fallback.totalMinutes, 4);

  // 2. Populated Encore -> real minutes/plays win over fake duration*plays
  const liveRuntime = createEncoreRuntime({ storage: createMemoryStorage(), win: null, doc: null, now: () => now });
  const xssTitle = '<img src=x onerror=alert(1)>';
  const xssArtist = '<script>evil()</script>';
  liveRuntime.startTrack({ id: 'ENC11111111', platform: 'youtube', title: xssTitle, artist: xssArtist, duration: 240 }, 0, 'native');
  for (let t = 1; t <= 60; t++) {
    liveRuntime.onTimeUpdate({ currentTime: t, paused: false, durationSec: 240, source: 'native' });
  }
  const realAnalytics = mgr.computeAnalytics('30d', { encore: liveRuntime });
  assert.equal(realAnalytics.dataSource, 'encore');
  assert.equal(realAnalytics.totalPlays, 1);
  assert.equal(realAnalytics.totalSecs, 60);
  assert.equal(realAnalytics.totalMinutes, 1); // real 1 min, NOT 4 min!
  assert.equal(realAnalytics.hourlyClock.peakHour, 22);
  assert.equal(realAnalytics.topTracks[0].title, xssTitle);

  // 3. openDashboardModal escapes untrusted metadata in innerHTML and toggles .visible/.hidden
  const modalClasses = new Set(['modal-backdrop', 'hidden']);
  const modalListeners = new Map();
  const docListeners = new Map();
  const closeBtnListeners = new Map();
  const mockCloseBtn = {
    addEventListener(type, fn) { closeBtnListeners.set(type, fn); }
  };
  const mockModal = {
    id: 'eclipse-analytics-modal',
    innerHTML: '',
    classList: {
      remove(cls) { modalClasses.delete(cls); },
      add(cls) { modalClasses.add(cls); },
      contains(cls) { return modalClasses.has(cls); }
    },
    addEventListener(type, fn) { modalListeners.set(type, fn); },
    querySelectorAll() { return []; },
    querySelector(sel) { return sel === '#btn-close-eclipse-analytics' ? mockCloseBtn : null; }
  };
  const origDoc = global.document;
  global.document = {
    getElementById: (id) => (id === 'eclipse-analytics-modal' ? mockModal : null),
    createElement: () => mockModal,
    addEventListener(type, fn) { docListeners.set(type, fn); },
    removeEventListener(type, fn) { if (docListeners.get(type) === fn) docListeners.delete(type); },
    body: { appendChild() {} }
  };
  try {
    const liveMgr = new EclipseAnalyticsManager({ storage, encore: liveRuntime });
    liveMgr.openDashboardModal('30d');
    assert.ok(!modalClasses.has('hidden'), 'openDashboardModal must remove hidden');
    assert.ok(modalClasses.has('visible'), 'openDashboardModal must add visible');
    assert.ok(!mockModal.innerHTML.includes('<img src=x'), 'raw img tag must not render');
    assert.ok(!mockModal.innerHTML.includes('<script>evil()'), 'raw script tag must not render');
    assert.ok(mockModal.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'), 'title HTML-escaped');
    assert.ok(mockModal.innerHTML.includes('&lt;script&gt;evil()&lt;/script&gt;'), 'artist HTML-escaped');

    // Close button removes .visible and restores .hidden
    closeBtnListeners.get('click')();
    assert.ok(!modalClasses.has('visible'), 'close button must remove visible');
    assert.ok(modalClasses.has('hidden'), 'close button must add hidden');
    assert.ok(!docListeners.has('keydown'), 'close must detach keydown listener');

    // Reopen + backdrop click closes cleanly
    liveMgr.openDashboardModal('30d');
    assert.ok(modalClasses.has('visible') && !modalClasses.has('hidden'), 'reopen restores visible');
    modalListeners.get('click')({ target: mockModal });
    assert.ok(!modalClasses.has('visible') && modalClasses.has('hidden'), 'backdrop click closes modal');

    // Reopen + Escape closes cleanly
    liveMgr.openDashboardModal('30d');
    assert.ok(modalClasses.has('visible') && !modalClasses.has('hidden'), 'reopen restores visible for Escape');
    docListeners.get('keydown')({ key: 'Escape' });
    assert.ok(!modalClasses.has('visible') && modalClasses.has('hidden'), 'Escape key closes modal');
  } finally {
    global.document = origDoc;
    emptyRuntime.destroy();
    liveRuntime.destroy();
  }
});

test('index.html loads Encore scripts in order and app.js wires lifecycle hooks while preserving devsize_history', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const coreIdx = html.indexOf('src="../shared/encore-core.js"');
  const runtimeIdx = html.indexOf('src="features/encore.js"');
  const analyticsIdx = html.indexOf('src="features/eclipse-analytics.js"');
  const bridgeIdx = html.indexOf('src="ui/integration-bridge.js"');
  const appIdx = html.indexOf('src="app.js"');

  assert.ok(coreIdx > 0 && runtimeIdx > 0 && analyticsIdx > 0);
  assert.ok(coreIdx < runtimeIdx, 'encore-core.js loads before encore.js');
  assert.ok(runtimeIdx < analyticsIdx, 'encore.js loads before eclipse-analytics.js');
  assert.ok(analyticsIdx < bridgeIdx, 'eclipse-analytics.js loads before integration-bridge.js');
  assert.ok(analyticsIdx < appIdx, 'eclipse-analytics.js loads before app.js');

  const appJs = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  assert.ok(appJs.includes("localStorage.setItem('devsize_history'"), 'existing devsize_history writes preserved');
  assert.ok(appJs.includes('EclipseEncore?.startTrack?.'), 'playTrack wired to Encore');
  assert.ok(appJs.includes('EclipseEncore?.onTimeUpdate?.'), 'timeupdate wired to Encore');
  assert.ok(appJs.includes('EclipseEncore?.onSeeked?.'), 'seeked wired to Encore');
  assert.ok(appJs.includes('EclipseEncore?.onEnded?.'), 'ended wired to Encore');
  assert.ok(appJs.includes('EclipseEncore?.onPlayAfterEnded?.'), 'play wired to Encore');
  assert.ok(appJs.includes('EclipseEncore?.flush?.'), 'teardown flush wired to Encore');
});
