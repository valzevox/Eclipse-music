// d:\Eclipse\eclipse-pc\test\playlist-sort-wiring.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeMockElement(id) {
  const listeners = new Map();
  const classes = new Set();
  return {
    id,
    value: 'manual',
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: {
      setProperty() {},
      removeProperty() {},
    },
    classList: {
      add(...names) { names.forEach(n => classes.add(n)); },
      remove(...names) { names.forEach(n => classes.delete(n)); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      const list = listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
}

test('playlist sort wiring works when library.js loads before app.js defines el', () => {
  const root = path.resolve(__dirname, '..');
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const libraryScriptIdx = indexHtml.indexOf('<script src="modules/library.js"></script>');
  const appScriptIdx = indexHtml.indexOf('<script src="app.js"></script>');
  assert.ok(libraryScriptIdx !== -1, 'index.html must load modules/library.js');
  assert.ok(appScriptIdx !== -1, 'index.html must load app.js');
  assert.ok(libraryScriptIdx < appScriptIdx, 'modules/library.js loads before app.js');

  const storage = new Map();
  const renderedCalls = [];
  const playlistTracksList = makeMockElement('playlist-tracks-list');
  const playlistSortEl = makeMockElement('playlist-sort');
  const elementsById = new Map([
    ['playlist-sort', playlistSortEl],
    ['playlist-tracks-list', playlistTracksList],
    ['playlist-sort-dropdown', makeMockElement('playlist-sort-dropdown')],
    ['playlist-sort-trigger', makeMockElement('playlist-sort-trigger')],
    ['playlist-sort-menu', makeMockElement('playlist-sort-menu')],
    ['playlist-sort-label', makeMockElement('playlist-sort-label')],
    ['playlist-detail-title', makeMockElement('playlist-detail-title')],
    ['playlist-detail-count', makeMockElement('playlist-detail-count')],
    ['playlist-detail-cover', makeMockElement('playlist-detail-cover')],
  ]);

  const tracks = [
    { id: 't1', title: 'Track One', artist: 'Artist A', addedAt: 2000 },
    { id: 't2', title: 'Track Two', artist: 'Artist B', addedAt: 1000 },
    { id: 't3', title: 'Track Three', artist: 'Artist C', addedAt: 3000 },
  ];

  const context = {
    console,
    Date,
    Math,
    JSON,
    Array,
    Object,
    Set,
    Map,
    Number,
    String,
    Boolean,
    Promise,
    setTimeout,
    clearTimeout,
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); },
    },
    document: {
      documentElement: makeMockElement('html'),
      getElementById(id) { return elementsById.get(id) || null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
    },
    window: { electronAPI: {}, addEventListener() {} },
    state: {
      playlists: [
        { id: 'pl-1', name: 'Test Playlist', tracks: tracks.slice() },
      ],
      currentPlaylistId: null,
      currentPlaylist: null,
      favorites: [],
      albums: [],
    },
    normalizeTrackMeta() {},
    getTrackArt() { return ''; },
    getCoverDominantColors: async () => ['#000000'],
    switchView() {},
    renderPlaylistsList() {},
    renderTracks(container, list, kind) {
      if (kind === 'playlist') {
        renderedCalls.push(list.map(t => t.id));
      }
    },
  };
  context.window.document = context.document;
  vm.createContext(context);

  const trackSortCode = fs.readFileSync(path.join(root, 'src', 'renderer', 'library', 'track-sort.js'), 'utf8');
  const libraryCode = fs.readFileSync(path.join(root, 'src', 'renderer', 'modules', 'library.js'), 'utf8');

  // Evaluate track-sort.js and library.js while `el` is undefined (matching index.html load order)
  vm.runInContext(trackSortCode, context, { filename: 'track-sort.js' });
  vm.runInContext(libraryCode, context, { filename: 'library.js' });

  const origRenderTracks = context.renderTracks;
  context.renderTracks = function (container, list, kind) {
    if (kind === 'playlist') {
      renderedCalls.push(list.map(t => t.id));
    }
    if (typeof origRenderTracks === 'function') {
      try { return origRenderTracks.apply(this, arguments); } catch (_) {}
    }
  };

  // Now simulate app.js defining `el` after library.js has evaluated
  context.el = {
    playlistSort: playlistSortEl,
    playlistTracksList,
    playlistDetailTitle: elementsById.get('playlist-detail-title'),
    playlistDetailCount: elementsById.get('playlist-detail-count'),
    playlistDetailCover: elementsById.get('playlist-detail-cover'),
  };

  // Opening playlist detail should bind the sort control idempotently
  context.openPlaylistDetail('pl-1');
  assert.equal(playlistSortEl.dataset.sortChangeBound, '1');
  const initialChangeCount = playlistSortEl.listenerCount('change');
  assert.ok(initialChangeCount >= 1);
  assert.deepEqual(renderedCalls.at(-1), ['t1', 't2', 't3']);

  // Re-opening should not duplicate the change listener
  context.openPlaylistDetail('pl-1');
  assert.equal(playlistSortEl.listenerCount('change'), initialChangeCount);

  // Switch to Date added (newest)
  playlistSortEl.value = 'added-desc';
  playlistSortEl.dispatchEvent({ type: 'change' });
  assert.equal(storage.get('eclipse_playlist_sort'), 'added-desc');
  assert.deepEqual(renderedCalls.at(-1), ['t3', 't1', 't2']);

  // Switch to Date added (oldest)
  playlistSortEl.value = 'added-asc';
  playlistSortEl.dispatchEvent({ type: 'change' });
  assert.equal(storage.get('eclipse_playlist_sort'), 'added-asc');
  assert.deepEqual(renderedCalls.at(-1), ['t2', 't1', 't3']);

  // Persist across close/reopen
  context.state.currentPlaylistId = null;
  context.openPlaylistDetail('pl-1');
  assert.equal(playlistSortEl.value, 'added-asc');
  assert.deepEqual(renderedCalls.at(-1), ['t2', 't1', 't3']);

  // Switch back to Manual order
  playlistSortEl.value = 'manual';
  playlistSortEl.dispatchEvent({ type: 'change' });
  assert.equal(storage.get('eclipse_playlist_sort'), 'manual');
  assert.deepEqual(renderedCalls.at(-1), ['t1', 't2', 't3']);
});
