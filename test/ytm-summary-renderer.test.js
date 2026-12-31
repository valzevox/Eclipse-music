'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeElement(id = '') {
  const listeners = new Map();
  const el = {
    id,
    innerHTML: '',
    textContent: '',
    value: 'default',
    title: '',
    style: { setProperty() {}, removeProperty() {} },
    className: '',
    children: [],
    scrollTop: 0,
    clientHeight: 500,
    scrollHeight: 1000,
    parentNode: null,
    classList: {
      toggle() {},
      add() {},
      remove() {},
      contains() { return false; }
    },
    querySelector(sel) {
      if (sel === '.ytm-load-more-indicator') return null;
      if (sel === '.toast-text') return { textContent: '' };
      return null;
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentNode = null;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      if (!listeners.has(ev)) return;
      listeners.set(ev, listeners.get(ev).filter(f => f !== fn));
    },
    dispatchEvent(ev) {
      const fns = listeners.get(ev.type || ev) || [];
      for (const fn of fns) fn(ev);
    }
  };
  return el;
}

function createArtistHarness(electronAPI, fetchImpl) {
  const elements = new Map();
  for (const id of [
    'view-album', 'album-tracks-list', 'album-artist', 'album-count',
    'album-title', 'album-cover', 'album-sort', 'btn-dm-like', 'btn-dm-dislike',
    'daily-mix-feedback'
  ]) {
    elements.set(id, makeElement(id));
  }
  const scrollHost = makeElement('scroll-host');
  const document = {
    documentElement: makeElement('html'),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    querySelector(sel) {
      if (sel === '#view-album .album-tracks-col') return scrollHost;
      return null;
    },
    createElement(tag) {
      return makeElement(tag);
    }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Date,
    Math,
    JSON,
    encodeURIComponent,
    document,
    fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
    state: {
      serverPort: 45678,
      currentView: 'library',
      previousView: null,
      currentAlbum: null,
      currentTrack: null,
      favorites: [],
      playlists: [],
      savedAlbums: []
    },
    activeYtmAccountId: 'acc_A',
    currentAlbumRunId: 0,
    currentAlbumForFeedback: null,
    activePlaylistAbortController: null,
    activePlaylistRequestId: null,
    syncEngine: null,
    switchView() {},
    getMixFeedback() { return { ratingsByMix: {} }; },
    safeJson(s, d) { try { return JSON.parse(s); } catch { return d; } },
    localStorage: { getItem() { return null; }, setItem() {} },
    getLocalDateString() { return '2026-12-01'; },
    escapeHtml(s) { return String(s || ''); },
    renderClickableArtists(el, artist) { el.textContent = artist; },
    getTrackSortMode() { return 'default'; },
    setTrackSortMode() {},
    sortTracksFor(_m, tracks) { return tracks; },
    getTrackCanonicalId(t) { return t.id || t.videoId || t.title; },
    createTrackRow(t) { return makeElement('row-' + t.id); },
    highlightPlayingRow() {},
    updateFade() {},
    getSavedAlbums() { return []; },
    setSavedAlbums() {},
    showToast() {},
    window: null
  };
  sandbox.window = sandbox;
  sandbox.window.electronAPI = electronAPI;

  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'artist.js'), 'utf8');
  const cutIdx = src.indexOf('window.openAlbum = openAlbum;');
  assert.ok(cutIdx > 0, 'window.openAlbum assignment should exist');
  const slice = src.slice(0, cutIdx + 'window.openAlbum = openAlbum;'.length);
  vm.runInNewContext(slice, sandbox, { filename: 'artist.js' });

  return { sandbox, elements, scrollHost };
}

function createImportHarness(electronAPI) {
  const toasts = [];
  const elements = new Map();
  const document = {
    documentElement: makeElement('html'),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    querySelector() { return null; },
    createElement(tag) { return makeElement(tag); }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Date,
    Math,
    JSON,
    document,
    state: {
      favorites: [],
      playlists: [],
      savedAlbums: []
    },
    activeYtmAccountId: 'acc_A',
    currentLinkImportPlatform: 'ytmusic',
    activeImportToast: null,
    librarySyncCoordinator: null,
    closeLinkImportModal() {},
    clearImportError() {},
    linkImportError: null,
    localStorage: { getItem() { return null; }, setItem() {} },
    showImportSpinnerToast() {},
    dismissImportSpinnerToast() {},
    beginBusy() {},
    endBusy() {},
    showToast(msg, type) { toasts.push({ msg, type }); },
    classifyImportError(_plat, _code, res) {
      return { userMessage: (res && res.error) || 'Import failed', title: 'Import failed' };
    },
    getTrackCanonicalId(t) { return t.id || t.videoId || t.title; },
    savePlaylists() {},
    renderPlaylists() {},
    saveFavorites() {},
    renderFavorites() {},
    getSavedAlbums() { return sandbox.state.savedAlbums; },
    setSavedAlbums(a) { sandbox.state.savedAlbums = a; },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.window.electronAPI = electronAPI;

  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'import.js'), 'utf8');
  const autoStart = src.indexOf('async function autoSyncYtmLibraryOnLogin(');
  const autoImplStart = src.indexOf('async function _autoSyncYtmLibraryOnLoginImpl(', autoStart);
  const autoEnd = src.indexOf('\n}', autoImplStart) + 2;
  assert.ok(autoStart > 0 && autoImplStart > autoStart && autoEnd > autoImplStart, 'autoSyncYtmLibraryOnLogin function bounds');

  vm.runInNewContext(
    src.slice(autoStart, autoEnd),
    sandbox,
    { filename: 'import.js' }
  );

  return { sandbox, toasts, elements };
}

test('A: renderer calls ytmPlaylistTracksPage(playlistId, opts) and paginates page 1 -> page 2 without re-fetching page 1', async () => {
  const calls = [];
  const { sandbox, elements, scrollHost } = createArtistHarness({
    ytmPlaylistTracksPage: async (playlistId, opts) => {
      calls.push({ playlistId, opts });
      if (!opts.continuationToken) {
        return {
          success: true,
          tracks: [{ id: 't1', title: 'Track 1', artist: 'A', duration: 120 }],
          nextContinuationToken: 'tok_page_2',
          complete: false
        };
      }
      return {
        success: true,
        tracks: [{ id: 't2', title: 'Track 2', artist: 'A', duration: 150 }],
        nextContinuationToken: null,
        complete: true
      };
    },
    cancelLibrarySync: async () => ({ cancelled: true })
  });

  const album = { id: 'PL123', platform: 'ytmusic', entityType: 'playlist', title: 'My PL' };
  await sandbox.openAlbum(album);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].playlistId, 'PL123');
  assert.equal(typeof calls[0].playlistId, 'string');
  assert.equal(calls[0].opts.continuationToken, null);
  assert.equal(calls[0].opts.expectedAccountId, 'acc_A');
  assert.ok(calls[0].opts.requestId, 'requestId must be generated');
  assert.equal(album._complete, false);
  assert.equal(album._continuation, 'tok_page_2');

  assert.ok(scrollHost._ytmScrollHandler, 'scroll handler attached: ' + elements.get('album-tracks-list').innerHTML);
  scrollHost.scrollTop = 600;
  if (typeof scrollHost._ytmScrollHandler === 'function') scrollHost._ytmScrollHandler();
  else scrollHost.dispatchEvent({ type: 'scroll' });
  await new Promise(r => setTimeout(r, 20));

  assert.equal(calls.length, 2);
  assert.equal(calls[1].playlistId, 'PL123');
  assert.equal(calls[1].opts.continuationToken, 'tok_page_2');
  assert.equal(album._complete, true);
  assert.equal(album._tracks.length, 2);
  assert.equal(elements.get('album-tracks-list').children.length, 2);
});

test('B: switching playlist calls cancelLibrarySync(requestId) and discards stale response', async () => {
  const cancelledIds = [];
  let resolveFirst;
  const firstPromise = new Promise(r => { resolveFirst = r; });

  const { sandbox } = createArtistHarness({
    ytmPlaylistTracksPage: async (playlistId) => {
      if (playlistId === 'PL_SLOW') return firstPromise;
      return {
        success: true,
        tracks: [{ id: 'fast1', title: 'Fast Track', artist: 'B', duration: 100 }],
        nextContinuationToken: null,
        complete: true
      };
    },
    cancelLibrarySync: async (reqId) => {
      cancelledIds.push(reqId);
      return { cancelled: true };
    }
  });

  const slowAlbum = { id: 'PL_SLOW', platform: 'ytmusic', entityType: 'playlist', title: 'Slow' };
  const p1 = sandbox.openAlbum(slowAlbum);

  const fastAlbum = { id: 'PL_FAST', platform: 'ytmusic', entityType: 'playlist', title: 'Fast' };
  await sandbox.openAlbum(fastAlbum);

  assert.equal(cancelledIds.length, 1, 'switching playlist must call cancelLibrarySync');

  resolveFirst({
    success: true,
    tracks: [{ id: 'stale1', title: 'Stale Track', artist: 'A', duration: 100 }],
    nextContinuationToken: null,
    complete: true
  });
  await p1;

  assert.equal(sandbox.state.currentAlbum.id, 'PL_FAST');
  assert.equal(slowAlbum._tracks, undefined, 'stale response must be discarded');
});

test('C: partial cache restore -> reopen -> scroll fetches page 2 only; account A isolated from account B', async () => {
  const calls = [];
  const { sandbox, scrollHost } = createArtistHarness({
    ytmPlaylistTracksPage: async (playlistId, opts) => {
      calls.push({ playlistId, opts });
      if (!opts.continuationToken) {
        return {
          success: true,
          tracks: [{ id: 'p1_t1', title: 'Page 1 Track', artist: 'A', duration: 120 }],
          nextContinuationToken: 'page2_tok',
          complete: false
        };
      }
      return {
        success: true,
        tracks: [{ id: 'p2_t1', title: 'Page 2 Track', artist: 'A', duration: 140 }],
        nextContinuationToken: null,
        complete: true
      };
    },
    cancelLibrarySync: async () => ({ cancelled: true })
  });

  // First open: fetches page 1 only (partial cache)
  await sandbox.openAlbum({ id: 'PL_PARTIAL', platform: 'ytmusic', entityType: 'playlist', title: 'Partial' });
  assert.equal(calls.length, 1);

  const cachedA = sandbox.EclipseYtmPlaylistHydrator.cache.get('acc_A::PL_PARTIAL');
  assert.ok(cachedA);
  assert.equal(cachedA.complete, false, 'partial cache must never be marked complete:true');
  assert.equal(cachedA.nextContinuationToken, 'page2_tok');

  // Reopen same playlist: must restore from partial cache without re-fetching page 1
  const reopened = { id: 'PL_PARTIAL', platform: 'ytmusic', entityType: 'playlist', title: 'Partial' };
  await sandbox.openAlbum(reopened);
  assert.equal(calls.length, 1, 'reopen must not re-fetch page 1');
  assert.equal(reopened._complete, false);
  assert.equal(reopened._continuation, 'page2_tok');

  scrollHost.scrollTop = 600;
  if (typeof scrollHost._ytmScrollHandler === 'function') scrollHost._ytmScrollHandler();
  else scrollHost.dispatchEvent({ type: 'scroll' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.continuationToken, 'page2_tok');

  // Switch account to acc_B: cache must be isolated
  sandbox.activeYtmAccountId = 'acc_B';
  await sandbox.openAlbum({ id: 'PL_PARTIAL', platform: 'ytmusic', entityType: 'playlist', title: 'Partial B' });
  assert.equal(calls.length, 3, 'account B must not hit account A cache');
  assert.equal(calls[2].opts.expectedAccountId, 'acc_B');
});

test('D: autoSyncYtmLibraryOnLogin stays summary-only and manual sync callers remain wired after login-tab removal', async () => {
  const calls = [];
  const { sandbox } = createImportHarness({
    googleImportLibrary: async (opts) => {
      calls.push(opts);
      return { success: true, likes: [], playlists: [{ id: 'PL1', title: 'Summary PL', tracksHydrated: false }], albums: [] };
    }
  });

  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_A' }, { trigger: 'background' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includePlaylistTracks, undefined, 'autoSync must remain summary-only');

  const importSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'import.js'), 'utf8');
  assert.equal(importSrc.includes('handleGoogleLoginImport'), false, 'deleted login import handler must not remain');
  assert.equal(importSrc.includes('includePlaylistTracks: true'), false, 'login-pane includePlaylistTracks call must be removed');

  const artistSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'artist.js'), 'utf8');
  assert.ok(artistSrc.includes("btn-albums-sync-now"));
  assert.ok(artistSrc.includes("btn-albums-empty-sync"));
  assert.ok(artistSrc.includes("autoSyncYtmLibraryOnLogin(null, { trigger: 'manual' })"));

  const libSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'library.js'), 'utf8');
  assert.ok(libSrc.includes('playlists-sync-ytm-btn'));
  assert.ok(libSrc.includes('playlists-recover-ytm-btn'));
  assert.ok(libSrc.includes("autoSyncYtmLibraryOnLogin(null, { trigger: 'manual' })"));
  assert.ok(libSrc.includes("autoSyncYtmLibraryOnLogin(null, { trigger: 'manual', recoverDeletedPlaylists: true })"));
});

test('E: renderer public album browsing calls ytmPublicAlbum without user cookies', async () => {
  const calls = [];
  const { sandbox } = createArtistHarness({
    ytmPublicAlbum: async (albumId, opts) => {
      calls.push({ albumId, opts });
      return {
        success: true,
        album: { artist: 'Public Artist', year: '2025' },
        tracks: [{ id: 'pub1', title: 'Public Track', duration: 180 }]
      };
    }
  });

  const album = { id: 'MPREb_PUBLIC123', platform: 'ytmusic', title: 'Public Album' };
  await sandbox.openAlbum(album);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].albumId, 'MPREb_PUBLIC123');
  assert.equal(album._tracks.length, 1);
  assert.equal(album._tracks[0].title, 'Public Track');
});

test('Public link import: handleLinkImportAction imports public playlist URL without Google login', async () => {
  const fetchCalls = [];
  const created = [];
  const toasts = [];
  const importSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'import.js'), 'utf8');
  const start = importSrc.indexOf('async function handleLinkImportAction()');
  const end = importSrc.indexOf('\nfunction formatTrackForExport(', start);
  assert.ok(start > 0 && end > start, 'handleLinkImportAction bounds');

  const urlEl = makeElement('link-import-url');
  urlEl.value = 'https://music.youtube.com/playlist?list=PL_PUBLIC_1';
  const targetEl = makeElement('link-import-target');
  targetEl.value = '__new__';
  const confirmEl = makeElement('btn-confirm-link-import');
  confirmEl.dataset = {};

  const sandbox = {
    console,
    Date,
    Set,
    Array,
    Object,
    String,
    Promise,
    JSON,
    encodeURIComponent,
    googleConnected: false,
    currentLinkImportPlatform: 'ytmusic',
    linkImportUrl: urlEl,
    linkImportError: null,
    btnConfirmLinkImport: confirmEl,
    state: { serverPort: 45678, playlists: [], favorites: [], currentView: 'library', currentPlaylistId: null },
    document: {
      getElementById: (id) => (id === 'link-import-target' ? targetEl : null)
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    clearImportError: () => {},
    showImportError: () => {},
    closeLinkImportModal: () => {},
    showImportSpinnerToast: () => {},
    dismissImportSpinnerToast: () => {},
    classifyImportError: (_p, _s, d) => ({ userMessage: (d && d.error) || 'Failed' }),
    showToast: (msg, type) => toasts.push({ msg, type }),
    setPlatform: () => {},
    beginBusy: () => {},
    endBusy: () => {},
    fetch: async (url) => {
      fetchCalls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          name: 'Public Mix',
          cover: 'https://example.com/cover.jpg',
          tracks: [{ id: 'pub_t1', title: 'Public Track 1', artist: 'Artist' }]
        })
      };
    },
    matchSpotifyTracks: async (tracks) => tracks,
    getTrackCanonicalId: (t) => t.id || t.title,
    stampAddedAt: (t) => t,
    sanitizeTrackForStorage: (t) => t,
    hydrateMissingPlaylistCovers: () => {},
    renderPlaylistsList: () => {},
    createPlaylist: (name, tracks, cover) => {
      const pl = { id: 'pl-' + (created.length + 1), name, tracks, cover };
      created.push(pl);
      sandbox.state.playlists.push(pl);
      return pl;
    }
  };

  vm.runInNewContext(importSrc.slice(start, end) + '\nthis._run = handleLinkImportAction;', sandbox, { filename: 'import.js' });
  await sandbox._run();

  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].includes('/api/playlist-import?url='));
  assert.equal(created.length, 1);
  assert.equal(created[0].name, 'Public Mix');
  assert.equal(created[0].tracks.length, 1);
  assert.equal(toasts.filter(t => t.type === 'error').length, 0);
});

test('P1.3 sync safety: autoSyncYtmLibraryOnLogin preserves existing local playlist tracks on failed/incomplete source', async () => {
  const { sandbox } = createImportHarness({
    googleImportLibrary: async () => ({
      success: true,
      accountId: 'accA',
      likes: [],
      playlists: [
        { id: 'PL_ERR', name: 'Local Mix', failed: true, tracksHydrated: false, tracks: [] },
        { id: 'PL_PART', name: 'Partial Mix', complete: false, tracksHydrated: false, tracks: [{ id: 't1', title: 'Only One' }] }
      ],
      albums: []
    })
  });
  sandbox.state.playlists = [
    { id: 'local-1', ytId: 'PL_ERR', accountId: 'accA', name: 'Local Mix', tracks: [{ id: 'keep1', title: 'Keep Me' }] },
    { id: 'local-2', ytId: 'PL_PART', accountId: 'accA', name: 'Partial Mix', tracks: [{ id: 't1', title: 'Only One' }, { id: 't2', title: 'Keep Two' }] }
  ];

  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'accA' }, { trigger: 'manual' });

  assert.equal(sandbox.state.playlists.length, 2);
  assert.equal(sandbox.state.playlists[0].tracks.length, 1);
  assert.equal(sandbox.state.playlists[0].tracks[0].id, 'keep1');
  assert.equal(sandbox.state.playlists[1].tracks.length, 2);
});

test('P1.3 HTTP fallback: artist.js uses /api/ytm/library-cancel and /api/ytm/public-album?albumId=...', async () => {
  const fetchCalls = [];
  const { sandbox } = createArtistHarness({});
  sandbox.window.electronAPI = {};
  sandbox.state.serverPort = 45678;
  sandbox.fetch = async (url, opts) => {
    fetchCalls.push({ url, opts });
    return {
      ok: true,
      json: async () => ({ success: true, tracks: [{ id: 'pub1', title: 'Pub' }], album: { artist: 'Art', year: '2025' } })
    };
  };

  sandbox.activePlaylistRequestId = 'req-123';
  sandbox.cancelActivePlaylistSync && sandbox.cancelActivePlaylistSync();
  await sandbox.openAlbum({ id: 'MPREb_HTTP1', platform: 'ytmusic', title: 'HTTP Album' });

  const artistSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'artist.js'), 'utf8');
  assert.ok(artistSrc.includes('/api/ytm/library-cancel'), 'artist.js must use /api/ytm/library-cancel');
  assert.ok(!artistSrc.includes('/api/ytm/cancel-sync'), 'artist.js must not use /api/ytm/cancel-sync');
  assert.ok(artistSrc.includes('/api/ytm/public-album?albumId='), 'artist.js must use /api/ytm/public-album?albumId=');
  assert.ok(fetchCalls.some(c => c.url.includes('/api/ytm/public-album?albumId=MPREb_HTTP1')), 'openAlbum HTTP fallback must call ?albumId=');
});

test('P0-B/P0-C: renderPlaylistsList renders empty-state sync button and account-scoped recover button', () => {
  const libSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'library.js'), 'utf8');
  const startIdx = libSrc.indexOf('function _normDeletedYtmPlId(');
  const endIdx = libSrc.indexOf('\n  state.playlists.forEach(', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'renderPlaylistsList slice bounds');
  const slice = libSrc.slice(startIdx, endIdx) + '\n}';

  const store = new Map();
  const playlistsList = makeElement('playlistsList');
  const sandbox = {
    activeYtmAccountId: 'acc_1',
    __playlistSelectMode: false,
    __selectedPlaylistIds: new Set(),
    state: { playlists: [] },
    el: { playlistsList },
    document: { createElement: (tag) => makeElement(tag) },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v))
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(slice, sandbox);

  const collectText = (node) => {
    const out = [];
    if (node.textContent) out.push(node.textContent);
    for (const c of node.children || []) out.push(...collectText(c));
    return out;
  };

  // No tombstones -> Sync button present, Recover button absent
  sandbox.localStorage.setItem('eclipse_deleted_ytm_playlists', JSON.stringify({ acc_other: ['PL_OTHER'] }));
  sandbox.activeYtmAccountId = 'acc_1';
  sandbox.renderPlaylistsList();
  let texts = collectText(playlistsList);
  assert.ok(texts.includes('Đồng bộ YouTube Music'), 'empty state must render Đồng bộ YouTube Music');
  assert.ok(!texts.includes('Khôi phục playlist đã ẩn'), 'empty state must not render recover button for other account');

  // Matching tombstone for active account -> Recover button present
  sandbox.localStorage.setItem('eclipse_deleted_ytm_playlists', JSON.stringify({ acc_1: ['PL_HIDDEN'], acc_other: ['PL_OTHER'] }));
  sandbox.renderPlaylistsList();
  texts = collectText(playlistsList);
  assert.ok(texts.includes('Đồng bộ YouTube Music'));
  assert.ok(texts.includes('Khôi phục playlist đã ẩn'), 'empty state must render recover button when active account has tombstones');
});

test('P1-B: autoSyncYtmLibraryOnLogin recoverDeletedPlaylists preserves tombstones on failure and isolates by accountId', async () => {
  let failNext = true;
  const { sandbox } = createImportHarness({
    googleImportLibrary: async () => {
      if (failNext) return { success: false, error: 'HTTP 429' };
      return {
        success: true,
        accountId: 'acc_1',
        likes: [],
        albums: [],
        playlists: [
          { id: 'VLPL_RECOVER', name: 'Recovered PL', tracks: [], tracksHydrated: false, trackCount: 3 }
        ]
      };
    }
  });
  sandbox.state.playlists = [];
  sandbox.createPlaylist = (name, tracks, cover) => {
    const p = { id: 'pl_' + name, name, tracks: tracks || [], cover: cover || '' };
    sandbox.state.playlists.push(p);
    return p;
  };
  const store = new Map();
  sandbox.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  };

  // Legacy array tombstone should migrate safely to active account
  sandbox.localStorage.setItem('eclipse_deleted_ytm_playlists', JSON.stringify(['PL_RECOVER']));
  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_1' }, { trigger: 'manual', recoverDeletedPlaylists: true });
  // On failure (429), tombstone must be preserved
  const afterFail = JSON.parse(sandbox.localStorage.getItem('eclipse_deleted_ytm_playlists'));
  assert.ok(Array.isArray(afterFail) ? afterFail.includes('PL_RECOVER') : (afterFail.acc_1 || []).includes('PL_RECOVER'), 'tombstone must be preserved on sync failure');

  // Add another account tombstone to verify isolation
  sandbox.localStorage.setItem('eclipse_deleted_ytm_playlists', JSON.stringify({ acc_1: ['PL_RECOVER'], acc_2: ['PL_KEEP'] }));
  failNext = false;
  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_1' }, { trigger: 'manual', recoverDeletedPlaylists: true });

  assert.equal(sandbox.state.playlists.length, 1, 'recovered playlist must be merged into state.playlists');
  assert.equal(sandbox.state.playlists[0].ytId, 'PL_RECOVER');
  const afterSuccess = JSON.parse(sandbox.localStorage.getItem('eclipse_deleted_ytm_playlists'));
  assert.equal(afterSuccess.acc_1, undefined, 'recovered tombstone must be removed for acc_1 after success');
  assert.deepEqual(afterSuccess.acc_2, ['PL_KEEP'], 'acc_2 tombstones must remain isolated');
});

test('P0-D/P0-E: autoSyncYtmLibraryOnLogin surfaces partial failure, empty result, and persistence failure', async () => {
  let nextResponse = null;
  const toasts = [];
  const { sandbox } = createImportHarness({
    googleImportLibrary: async () => nextResponse
  });
  sandbox.showToast = (msg, type) => toasts.push({ msg, type });
  sandbox.getSavedAlbums = () => [];
  sandbox.setSavedAlbums = () => {};
  sandbox.window.EclipseAlbumSyncEngine = {
    getTrackDedupKey: (t) => t.id || t.title,
    normalizeUpstreamId: (id) => String(id || '').replace(/^VL/, ''),
    deduplicateTracks: (t) => t,
    mergeSavedAlbumEntities: (cur, inc) => ({ list: [...cur, ...inc], added: inc.length, updated: 0 })
  };

  // 1. Partial failure: playlists ok, albums failed
  toasts.length = 0;
  nextResponse = {
    success: true,
    likes: [],
    playlists: [{ id: 'VLPL_1', name: 'PL 1', tracks: [], tracksHydrated: false }],
    albums: [],
    playlistsMeta: { failed: false, count: 1 },
    albumsMeta: { failed: true, error: 'Albums timeout' },
    partialSuccess: true,
    failedSources: ['albums']
  };
  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_1' }, { trigger: 'manual' });
  assert.ok(
    toasts.some(t => t.msg === 'Playlist đồng bộ thành công, nhưng Albums không tải được. Hãy thử lại.' && t.type === 'warning'),
    'must surface partial success warning when albums fail'
  );
  assert.ok(!toasts.some(t => t.msg.includes('Thư viện đã được cập nhật mới nhất')), 'must never claim up-to-date on partial failure');

  // 2. Partial failure: albums ok, playlists failed
  toasts.length = 0;
  nextResponse = {
    success: true,
    likes: [],
    playlists: [],
    albums: [{ id: 'MPREb_1', title: 'Alb 1', artist: 'Art' }],
    playlistsMeta: { failed: true, error: 'Playlists timeout' },
    albumsMeta: { failed: false, count: 1 },
    partialSuccess: true,
    failedSources: ['playlists']
  };
  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_1' }, { trigger: 'manual' });
  assert.ok(
    toasts.some(t => t.msg === 'Albums đồng bộ thành công, nhưng Playlists không tải được. Hãy thử lại.' && t.type === 'warning'),
    'must surface partial success warning when playlists fail'
  );
  assert.ok(!toasts.some(t => t.msg.includes('Thư viện đã được cập nhật mới nhất')), 'must never claim up-to-date on partial failure');

  // 3. Empty result: 0 playlists and 0 albums, no failures
  toasts.length = 0;
  nextResponse = {
    success: true,
    likes: [],
    playlists: [],
    albums: [],
    playlistsMeta: { failed: false, count: 0 },
    albumsMeta: { failed: false, count: 0 },
    partialSuccess: false,
    failedSources: []
  };
  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_1' }, { trigger: 'manual' });
  assert.ok(
    toasts.some(t => t.msg === 'YouTube Music trả về 0 playlists và 0 albums.' && t.type === 'info'),
    'must surface empty result toast when 0 playlists and 0 albums returned'
  );

  // 4. Persistence failure: setSavedAlbums throws
  toasts.length = 0;
  sandbox.setSavedAlbums = () => { throw new Error('disk full'); };
  nextResponse = {
    success: true,
    likes: [],
    playlists: [],
    albums: [{ id: 'MPREb_2', title: 'Alb 2', artist: 'Art' }],
    playlistsMeta: { failed: false, count: 0 },
    albumsMeta: { failed: false, count: 1 },
    partialSuccess: false,
    failedSources: []
  };
  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_1' }, { trigger: 'manual' });
  assert.ok(
    toasts.some(t => t.msg.includes('Lỗi lưu album/playlist: disk full') && t.type === 'error'),
    'must surface persistence error toast instead of swallowing'
  );
  assert.ok(!toasts.some(t => t.type === 'success'), 'must not show success toast on persistence failure');
});

test('P0-D/P0-E async persistence: rejects and { success: false } both surface error without claiming sync success', async () => {
  for (const mode of ['reject', 'false']) {
    const toasts = [];
    const sandbox = {
      state: { playlists: [], savedAlbums: [], currentView: 'albums' },
      localStorage: { getItem: () => null, setItem: () => {} },
      window: {
        electronAPI: {
          googleImportLibrary: async () => ({
            success: true,
            accountId: 'acc1',
            likes: [],
            playlists: [],
            albums: [{ id: 'MPREb_async', title: 'Async Album', artist: 'Artist', cover: 'https://lh3.googleusercontent.com/a' }],
            playlistsMeta: { complete: true, failed: false },
            albumsMeta: { complete: true, failed: false }
          })
        }
      },
      EclipseAlbumSyncEngine: {
        mergeSavedAlbumEntities: (cur, inc) => ({ list: [...cur, ...inc], added: inc.length, updated: 0 })
      },
      getSavedAlbums: () => [],
      setSavedAlbums: async () => {
        if (mode === 'reject') throw new Error('async sqlite reject');
        return { success: false, error: 'sqlite write failed' };
      },
      showToast: (msg, type) => toasts.push({ msg, type }),
      renderSavedAlbums: () => {},
      updateAlbumsCount: () => {}
    };
    const vm = require('vm');
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'import.js'), 'utf8');
    const start = src.indexOf('async function _autoSyncYtmLibraryOnLoginImpl(');
    const end = src.indexOf('\n}', start) + 2;
    const fnSrc = src.slice(start, end > start ? end : undefined);
    vm.runInNewContext(`${fnSrc}\nthis._run = _autoSyncYtmLibraryOnLoginImpl;`, sandbox);
    await sandbox._run(null, { trigger: 'manual' });
    assert.ok(toasts.some(t => t.type === 'error'), `expected error toast for mode=${mode}`);
    assert.ok(!toasts.some(t => t.type === 'success'), `must not show success toast for mode=${mode}`);
  }
});

test('TV OAuth contract: import.js consumes fetchTvLibrary likes + playlists (name/cover/accountId) into state.favorites and state.playlists cleanly', async () => {
  const { fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  const tvResponse = await fetchTvLibrary({
    _generation: 1,
    _account: { id: 'yt_tv_acc_contract' },
    getSession: async () => ({
      getPlaylist: async () => ({
        items: [{
          id: 'vidContract1',
          title: 'TV Liked Track',
          artists: [{ name: 'Artist A' }, { name: 'Artist B' }],
          duration: { seconds: 195 },
          thumbnail: { contents: [{ url: 'https://lh3.googleusercontent.com/like-cover.jpg' }] }
        }],
        has_continuation: false
      }),
      getPlaylists: async () => ({
        playlists: [{
          id: 'VLPL_TV_CONTRACT',
          title: { text: 'TV Contract Mix' },
          video_count: { text: '24 songs' },
          thumbnails: [{ url: 'https://lh3.googleusercontent.com/pl-cover.jpg' }]
        }],
        has_continuation: false
      })
    })
  }, { expectedAccountId: 'yt_tv_acc_contract' });

  const { sandbox } = createImportHarness({
    googleImportLibrary: async () => tvResponse
  });
  sandbox.activeYtmAccountId = 'default';
  sandbox.stampAddedAt = (t) => ({ ...t, addedAt: 1700000000000 });
  sandbox.sanitizeTrackForStorage = (t) => t;
  sandbox.createPlaylist = (name, tracks, cover) => {
    const pl = { id: 'local_' + (sandbox.state.playlists.length + 1), name, tracks: tracks || [], cover: cover || '' };
    sandbox.state.playlists.push(pl);
    return pl;
  };
  sandbox.window.EclipseAlbumSyncEngine = require('../src/renderer/library/album-sync-engine');

  await sandbox.autoSyncYtmLibraryOnLogin(null, { trigger: 'manual' });

  assert.equal(sandbox.activeYtmAccountId, 'yt_tv_acc_contract');
  assert.equal(sandbox.state.favorites.length, 1);
  assert.equal(sandbox.state.favorites[0].id, 'vidContract1');
  assert.equal(sandbox.state.favorites[0].artist, 'Artist A, Artist B');
  assert.equal(sandbox.state.favorites[0].cover, 'https://lh3.googleusercontent.com/like-cover.jpg');

  assert.equal(sandbox.state.playlists.length, 1);
  assert.equal(sandbox.state.playlists[0].name, 'TV Contract Mix');
  assert.equal(sandbox.state.playlists[0].cover, 'https://lh3.googleusercontent.com/pl-cover.jpg');
  assert.equal(sandbox.state.playlists[0].ytId, 'PL_TV_CONTRACT');
  assert.equal(sandbox.state.playlists[0].accountId, 'yt_tv_acc_contract');
  assert.equal(sandbox.state.playlists[0].trackCount, 24);
  assert.equal(sandbox.state.playlists[0].tracksHydrated, false);

  assert.equal(sandbox.state.savedAlbums.length, 1);
  assert.equal(sandbox.state.savedAlbums[0].title, 'TV Contract Mix');
  assert.equal(sandbox.state.savedAlbums[0].cover, 'https://lh3.googleusercontent.com/pl-cover.jpg');
});
