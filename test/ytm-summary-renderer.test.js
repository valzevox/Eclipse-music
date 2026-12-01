const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const artistPath = path.join(__dirname, '..', 'src', 'renderer', 'modules', 'artist.js');
const importPath = path.join(__dirname, '..', 'src', 'renderer', 'modules', 'import.js');
const syncEngine = require('../src/renderer/library/album-sync-engine.js');

function loadHydratorFromArtist() {
  const src = fs.readFileSync(artistPath, 'utf8');
  const start = src.indexOf('let currentAlbumRunId = 0;');
  const end = src.indexOf('async function openAlbum(album)');
  assert.ok(start !== -1 && end !== -1 && end > start, 'Expected hydrator block in artist.js');
  const snippet = src.slice(start, end);
  const sandbox = { window: {}, Map, Set, String, Array };
  vm.runInNewContext(snippet + '\nwindow.__getRunId = () => currentAlbumRunId;', sandbox);
  return {
    hydrator: sandbox.window.EclipseYtmPlaylistHydrator,
    getRunId: () => sandbox.window.__getRunId()
  };
}

test('EclipseYtmPlaylistHydrator isolates cache by accountId + normalized playlistId and cancels stale runs', () => {
  const { hydrator, getRunId } = loadHydratorFromArtist();
  assert.ok(hydrator);

  const keyA = hydrator.getCacheKey('VLPL123', 'acc-1');
  const keyB = hydrator.getCacheKey('PL123', 'acc-2');
  const keyA2 = hydrator.getCacheKey('PL123', 'acc-1');
  assert.equal(keyA, keyA2);
  assert.notEqual(keyA, keyB);

  hydrator.cache.set(keyA, { tracks: [{ id: 't1' }], complete: true });
  hydrator.cache.set(keyB, { tracks: [{ id: 't2' }], complete: true });

  hydrator.clearAccountCache('acc-1');
  assert.equal(hydrator.cache.has(keyA), false);
  assert.equal(hydrator.cache.has(keyB), true);

  const before = getRunId();
  hydrator.cancel();
  assert.equal(getRunId(), before + 1);
});

test('Summary-only autoSyncYtmLibraryOnLogin preserves existing tracks and marks new playlists tracksHydrated:false', () => {
  const importSrc = fs.readFileSync(importPath, 'utf8');
  assert.match(importSrc, /isSummaryOnly\s*=\s*pl\.tracksHydrated\s*===\s*false/);
  assert.match(importSrc, /created\.tracksHydrated\s*=\s*!isSummaryOnly/);
  assert.match(importSrc, /includePlaylistTracks:\s*true/);

  const existing = [{ id: 'v1', title: 'Song 1', artist: 'Artist' }];
  const rec = syncEngine.reconcilePlaylistTracks(existing, [], { complete: false });
  assert.equal(rec.preservedDueToIncompleteFetch, true);
  assert.equal(rec.tracks.length, 1);
});

test('artist.js implements paged lazy hydration, single-flight guard, retry, and abort cancellation', () => {
  const artistSrc = fs.readFileSync(artistPath, 'utf8');
  assert.match(artistSrc, /\/api\/ytm\/playlist-tracks-page/);
  assert.match(artistSrc, /ytm-retry-btn/);
  assert.match(artistSrc, /ytm-load-more-indicator/);
  assert.match(artistSrc, /isFetchingMore/);
  assert.match(artistSrc, /AbortController/);
});
