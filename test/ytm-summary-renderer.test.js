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
    googleChkLikes: { checked: true },
    googleChkPlaylists: { checked: true },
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
  const autoEnd = src.indexOf('\nfunction ', autoStart);
  assert.ok(autoStart > 0 && autoEnd > autoStart, 'autoSyncYtmLibraryOnLogin function bounds');

  const importAnchor = src.indexOf('includePlaylistTracks: true');
  const importStart = src.lastIndexOf('async function ', importAnchor);
  const importEnd = src.indexOf('\n}', importAnchor) + 2;
  assert.ok(importStart > 0 && importEnd > importStart, 'googleImportLibrary function bounds');
  const fnMatch = src.slice(importStart, importStart + 80).match(/async function (\w+)/);
  const importFnName = fnMatch ? fnMatch[1] : 'googleImportLibrary';

  vm.runInNewContext(
    src.slice(autoStart, autoEnd) + '\n' + src.slice(importStart, importEnd) + `\nthis.__manualImportFn = ${importFnName};`,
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

test('D: autoSyncYtmLibraryOnLogin is summary-only vs googleImportLibrary passes includePlaylistTracks:true and surfaces error', async () => {
  const calls = [];
  const { sandbox, toasts } = createImportHarness({
    googleImportLibrary: async (opts) => {
      calls.push(opts);
      if (opts.includePlaylistTracks) {
        return { success: false, error: 'Detail fetch failed' };
      }
      return { success: true, likes: [], playlists: [{ id: 'PL1', title: 'Summary PL', tracksHydrated: false }], albums: [] };
    }
  });

  await sandbox.autoSyncYtmLibraryOnLogin({ id: 'acc_A' }, { trigger: 'background' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].includePlaylistTracks, undefined, 'autoSync must remain summary-only');

  await sandbox.__manualImportFn();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].includePlaylistTracks, true, 'manual import must pass includePlaylistTracks:true');
  assert.ok(toasts.some(t => t.type === 'error' && t.msg.includes('Detail fetch failed')), 'must surface error on failure');
  assert.equal(sandbox.state.playlists.length, 0, 'must not create empty playlists on failed manual import');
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
