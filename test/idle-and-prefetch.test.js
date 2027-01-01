const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const vizSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/visualizer.js'), 'utf8');

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  let mutations = 0;
  return {
    contains: (c) => set.has(c),
    add: (...cs) => {
      for (const c of cs) {
        if (!set.has(c)) { set.add(c); mutations++; }
      }
    },
    remove: (...cs) => {
      for (const c of cs) {
        if (set.has(c)) { set.delete(c); mutations++; }
      }
    },
    toggle: (c, force) => {
      const want = force === undefined ? !set.has(c) : !!force;
      if (want && !set.has(c)) { set.add(c); mutations++; }
      else if (!want && set.has(c)) { set.delete(c); mutations++; }
      return want;
    },
    get mutations() { return mutations; },
    resetMutations() { mutations = 0; },
    toArray: () => [...set]
  };
}

describe('P1 Idle CPU & Section 8.2 Search Prefetch', () => {
  test('refreshStacks is idempotent and causes zero classList mutations on repeat calls', () => {
    const stackCode = extractSlice(
      appSrc,
      '  function applyStackedRadius(container, itemSelector, horizontal) {',
      'let navIndicatorAnimId = 0;'
    );

    const makeItem = (visible = true) => ({
      classList: makeClassList(),
      getBoundingClientRect: () => ({ height: visible ? 40 : 0 })
    });

    const navItems = [makeItem(true), makeItem(true), makeItem(false), makeItem(true)];
    const settingsItems = [makeItem(true), makeItem(true)];
    const audioTabs = [makeItem(true)];

    const sNav = { querySelectorAll: (sel) => (sel === '.nav-item' ? navItems : []) };
    const settingsNav = { querySelectorAll: (sel) => (sel === '.settings-nav-btn' ? settingsItems : []) };
    const audioTabsEl = { querySelectorAll: (sel) => (sel === '.audio-tab' ? audioTabs : []) };

    let rafQueue = [];
    let observerCalls = 0;
    class MockMutationObserver {
      constructor(cb) { this.cb = cb; }
      observe() {}
      takeRecords() { return []; }
    }

    const ctx = vm.createContext({
      document: {
        querySelector: (s) => (s === '.sidebar-nav' ? sNav : s === '.settings-nav' ? settingsNav : null),
        getElementById: (id) => (id === 'audio-tabs' ? audioTabsEl : null)
      },
      getComputedStyle: () => ({ display: 'flex' }),
      requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
      MutationObserver: MockMutationObserver
    });

    vm.runInContext(stackCode, ctx);

    ctx.refreshStacks();
    assert.deepEqual(navItems[0].classList.toArray(), ['stack-first']);
    assert.deepEqual(navItems[1].classList.toArray(), ['stack-mid']);
    assert.deepEqual(navItems[2].classList.toArray(), []);
    assert.deepEqual(navItems[3].classList.toArray(), ['stack-last']);
    assert.deepEqual(audioTabs[0].classList.toArray(), ['stack-only']);

    [...navItems, ...settingsItems, ...audioTabs].forEach((el) => el.classList.resetMutations());

    // Second and third calls must produce 0 classList mutations
    ctx.refreshStacks();
    ctx.refreshStacks();
    const totalMutations = [...navItems, ...settingsItems, ...audioTabs]
      .reduce((sum, el) => sum + el.classList.mutations, 0);
    assert.equal(totalMutations, 0);
    assert.equal(observerCalls, 0);
  });

  test('m3cLoop pauses RAF when !state.isPlaying and caches CSS color vars', () => {
    const m3cCode = extractSlice(
      vizSrc,
      'function setCoverRotationRate(isPlaying) {',
      'function applyPerfMode(on) {'
    );

    let rafId = 0;
    const scheduled = [];
    let getComputedStyleCalls = 0;
    const noop = () => {};
    const mockCtx2d = {
      scale: noop, clearRect: noop, save: noop, restore: noop,
      beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop,
      clip: noop, fillRect: noop, drawImage: noop, setLineDash: noop, stroke: noop,
      imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
      fillStyle: '', strokeStyle: '', lineCap: '', lineJoin: '', lineWidth: 1, globalAlpha: 1
    };

    const ctx = vm.createContext({
      COVER_PX: 70,
      CANVAS_PX: 120,
      RING_GAP: 5,
      RING_W: 2.4,
      m3cCoverAnim: null,
      m3cRateTweenRaf: 0,
      state: { isPlaying: false, currentTrack: null },
      el: { nativeAudio: { duration: 100, currentTime: 10 }, playbar: { offsetParent: {} } },
      m3c: {
        canvas: { width: 120, height: 120, getContext: () => mockCtx2d },
        ctx: mockCtx2d,
        img: { naturalWidth: 100, naturalHeight: 100 },
        imgReady: false,
        from: 0, to: 0, start: 0, raf: 0, last: 0, phase: 0,
        rotation: 0, rotRate: 0.25, targetRate: 0.25,
        isHovered: false, hoverProgress: 0
      },
      window: {
        EclipseShapes: {
          K: 8, HOLD_MS: 1000, MORPH_MS: 500,
          ready: () => true,
          next: (i) => (i + 1) % 2,
          profile: () => new Array(8).fill(100),
          ease: (t) => t
        }
      },
      document: {
        hidden: false,
        documentElement: {},
        body: { classList: makeClassList() },
        getElementById: () => null
      },
      localStorage: {
        getItem: (k) => (k === 'eclipse_m3_cover' ? '1' : null)
      },
      getComputedStyle: () => {
        getComputedStyleCalls++;
        return { getPropertyValue: () => '#d0bcff' };
      },
      performance: { now: () => 1000 },
      requestAnimationFrame: (fn) => { rafId++; scheduled.push({ id: rafId, fn }); return rafId; },
      cancelAnimationFrame: () => {},
      ensureM3cCoverAnimation: noop
    });

    vm.runInContext(m3cCode, ctx);

    // When paused and settled, applyM3Cover draws 1 static frame and schedules 0 RAFs
    ctx.applyM3Cover();
    assert.equal(scheduled.length, 0);
    assert.equal(ctx.m3c.raf, 0);
    assert.equal(getComputedStyleCalls, 1);

    // Calling m3cLoop directly while paused & settled draws at most once and does not re-schedule
    ctx.m3c._pausedFrameDrawn = false;
    ctx.m3cLoop(1016);
    assert.equal(scheduled.length, 0);
    assert.equal(ctx.m3c.raf, 0);
    // Color cache hit within 2000ms -> still 1 getComputedStyle call
    assert.equal(getComputedStyleCalls, 1);

    // Resuming playback starts RAF loop
    ctx.state.isPlaying = true;
    ctx.setCoverRotationRate(true);
    assert.equal(scheduled.length, 1);
    assert.notEqual(ctx.m3c.raf, 0);
  });

  test('Section 8.2 search prefetch: max 4, debounced, aborts on new query, skips cached/current/reserved, respects Data Saver & Perf Mode, never auto-plays', async () => {
    const prefetchCode = extractSlice(
      appSrc,
      '  let _searchPrefetchTimer = null;',
      '  async function performSearch(query) {'
    );

    const fetchedUrls = [];
    const abortedSignals = [];
    let playCalled = false;

    const storage = new Map();
    const bodyClassList = makeClassList();
    const state = {
      serverPort: 3000,
      serverToken: 'tok',
      searchToken: 1,
      currentTrack: { id: 't_playing', platform: 'ytmusic', title: 'Playing' }
    };

    const ctx = vm.createContext({
      state,
      _nextPreloadAbortController: null,
      nextTrackCoordinator: { activeReservation: { track: { id: 't_reserved', platform: 'ytmusic' } } },
      isSameTrack: (a, b) => !!(a && b && a.id === b.id),
      getConfiguredAudioQuality: () => 'medium',
      isTrackPreloadValid: (t) => !!(t && t._preloadedStreamUrl),
      window: { electronAPI: { serverToken: 'tok' } },
      navigator: { onLine: true },
      document: { hidden: false, body: { classList: bodyClassList } },
      localStorage: { getItem: (k) => storage.get(k) ?? null },
      playTrack: () => { playCalled = true; },
      playSmooth: () => { playCalled = true; },
      fetch: async (url, opts = {}) => {
        fetchedUrls.push(url);
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => abortedSignals.push(url), { once: true });
        }
        return {
          json: async () => ({ success: true, proxyUrl: `http://127.0.0.1:3000/proxy?u=${fetchedUrls.length}`, resolvedQuality: 'medium' })
        };
      },
      setTimeout,
      clearTimeout,
      AbortController,
      encodeURIComponent,
      Date
    });

    vm.runInContext(prefetchCode, ctx);

    const tracks = [
      { id: 't_playing', platform: 'ytmusic', title: 'Playing' }, // skipped: currentTrack
      { id: 't_cached', platform: 'ytmusic', title: 'Cached', _preloadedStreamUrl: 'http://cached' }, // skipped: valid cache
      { id: 't_1', platform: 'ytmusic', title: 'One', artist: 'A' }, // prefetched
      { id: 't_2', platform: 'ytmusic', title: 'Two', artist: 'B' }, // prefetched
      { id: 't_3', platform: 'ytmusic', title: 'Three', artist: 'C' } // index 4 -> outside top 4!
    ];

    // 1. Debounce + abort on new query
    ctx.scheduleSearchPrefetch(tracks, 1);
    assert.equal(fetchedUrls.length, 0, 'must debounce before fetching');
    state.searchToken = 2;
    ctx.scheduleSearchPrefetch(tracks, 2);

    await new Promise((r) => setTimeout(r, 320));
    assert.equal(fetchedUrls.length, 2, 'only t_1 and t_2 within top 4 should be prefetched');
    assert.ok(fetchedUrls[0].includes('id=t_1'));
    assert.ok(fetchedUrls[1].includes('id=t_2'));
    assert.ok(tracks[2]._preloadedStreamUrl, 't_1 should be populated in cache');
    assert.equal(tracks[4]._preloadedStreamUrl, undefined, '5th track must not be prefetched');
    assert.equal(playCalled, false, 'must never auto-play');

    // 2. Data Saver blocks prefetch
    fetchedUrls.length = 0;
    storage.set('eclipse_data_saver', '1');
    state.searchToken = 3;
    ctx.scheduleSearchPrefetch([{ id: 't_ds', platform: 'ytmusic', title: 'DS' }], 3);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fetchedUrls.length, 0, 'Data Saver must block prefetch');
    storage.delete('eclipse_data_saver');

    // 3. Performance Mode blocks prefetch
    bodyClassList.add('perf');
    state.searchToken = 4;
    ctx.scheduleSearchPrefetch([{ id: 't_perf', platform: 'ytmusic', title: 'Perf' }], 4);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fetchedUrls.length, 0, 'Performance Mode must block prefetch');
    bodyClassList.remove('perf');

    // 4. AbortController cancels in-flight prefetch when new query starts
    let resolveSlow;
    ctx.fetch = (url, opts = {}) => new Promise((resolve, reject) => {
      fetchedUrls.push(url);
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          abortedSignals.push(url);
          reject(new Error('aborted'));
        }, { once: true });
      }
      resolveSlow = resolve;
    });
    state.searchToken = 5;
    ctx.scheduleSearchPrefetch([{ id: 't_slow', platform: 'ytmusic', title: 'Slow' }], 5);
    await new Promise((r) => setTimeout(r, 280));
    assert.equal(fetchedUrls.length, 1);
    state.searchToken = 6;
    ctx.cancelSearchPrefetch('new_search');
    assert.equal(abortedSignals.length, 1, 'in-flight prefetch must be aborted on new search');
    if (resolveSlow) resolveSlow({ json: async () => ({}) });
  });

  test('applyI18n does not call storageSaveSync on unchanged lang re-scans and does not re-trigger MutationObserver', async () => {
    const i18nCode = extractSlice(
      appSrc,
      '  function collectI18n() {',
      '  if (el.btnLyricsMode) {'
    );

    let storageSaveCalls = 0;
    let collectCalls = 0;
    let observerInstance = null;
    let takeRecordsCalls = 0;
    const storage = new Map([['eclipse_ui_lang', 'vi']]);
    const storageMap = { eclipse_ui_lang: 'vi' };

    const makeNode = (text) => ({
      nodeType: 1,
      textContent: text,
      children: [],
      dataset: {},
      hasAttribute: () => false,
      getAttribute: () => null,
      setAttribute: () => {}
    });
    const nodes = [makeNode('Home'), makeNode('Search')];

    class MockMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.pending = [];
        observerInstance = this;
      }
      observe() {}
      takeRecords() {
        takeRecordsCalls++;
        const out = this.pending.splice(0);
        return out;
      }
    }

    const dictMap = new Map([['Home', 'Trang chủ'], ['Search', 'Tìm kiếm']]);
    const ctx = vm.createContext({
      AUTO_I18N_SELECTORS: '.nav-label',
      TRANSLATION_LANGUAGES: [{ code: 'vi', flag: '🇻🇳', name: 'Tiếng Việt' }],
      i18nSessionMap: new Map([['vi', dictMap]]),
      loadCachedI18nDict: () => dictMap,
      saveI18nCache: () => {},
      syncDocumentDirection: () => {},
      isDynamicNode: () => false,
      initLibraryReordering: null,
      state: { serverPort: 38472, serverToken: 'tok' },
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, v)
      },
      window: {
        __ECLIPSE_STORAGE_MAP__: storageMap,
        electronAPI: {
          storageSaveSync: () => { storageSaveCalls++; }
        }
      },
      document: {
        body: {},
        getElementById: () => null,
        querySelectorAll: (sel) => (sel === '.nav-label' ? nodes : [])
      },
      MutationObserver: MockMutationObserver,
      fetch: async () => ({ ok: true, json: async () => ({ success: true, translations: [] }) }),
      setTimeout,
      clearTimeout,
      console
    });

    vm.runInContext(i18nCode, ctx);

    // Wrap collectI18n to count calls
    const origCollect = ctx.collectI18n;
    ctx.collectI18n = () => { collectCalls++; return origCollect(); };

    // Initial apply with unchanged lang ('vi' already in storageMap) -> 0 storageSaveSync calls
    await ctx.applyI18n('vi');
    assert.equal(storageSaveCalls, 0, 'must not call storageSaveSync when lang is unchanged');
    assert.equal(nodes[0].textContent, 'Trang chủ');
    assert.equal(nodes[1].textContent, 'Tìm kiếm');
    assert.ok(takeRecordsCalls >= 1, 'must drain MutationObserver records after DOM writes');

    // Repeated observer re-scan with unchanged lang -> 0 storageSaveSync, 0 collectI18n
    collectCalls = 0;
    await ctx.applyI18n('vi', { fromObserver: true });
    assert.equal(storageSaveCalls, 0, 'must not call storageSaveSync on observer re-scan');
    assert.equal(collectCalls, 0, 'must not re-run collectI18n when no untranslated elements exist');

    // MutationObserver callback with no added Element nodes must not schedule applyI18n
    let scheduled = false;
    const origSetTimeout = ctx.setTimeout;
    ctx.setTimeout = (fn, ms) => { scheduled = true; return origSetTimeout(fn, ms); };
    observerInstance.cb([{ addedNodes: [{ nodeType: 3 }] }]);
    assert.equal(scheduled, false, 'text-only mutations must not schedule applyI18n');

    // Switching lang to 'en' -> calls storageSaveSync once
    await ctx.applyI18n('en');
    assert.equal(storageSaveCalls, 1, 'must call storageSaveSync once when lang actually changes');
    await ctx.applyI18n('en', { fromObserver: true });
    assert.equal(storageSaveCalls, 1, 'must not call storageSaveSync again when lang stays en');
  });
});
