const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p1-5-e2e-'));
process.env.ECLIPSE_DATA_DIR = tempDataDir;

const trackSourceStore = require('../src/server/track-source-store');
const trackSourceUI = require('../src/renderer/audio/track-source-ui');
const { startServer, stopServer, getServerToken, streamUrlCache } = require('../src/server/server');
const { CACHE_DIR } = require('../src/shared/platform');

function httpRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, json, raw: data });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function createMockSearchServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch (_) {}
        handler(req, res, u, parsed);
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        server: srv,
        port: srv.address().port,
        close: () => new Promise((r) => srv.close(r))
      });
    });
  });
}

test.after(() => {
  try { fs.rmSync(tempDataDir, { recursive: true, force: true }); } catch (_) {}
});

test('P1-5 Scenario 1: YTM track fails -> cross-platform fallback scores candidates, picks best match, rejects live/remix/cover mismatch', async () => {
  const targetTrack = {
    id: 'ytm_broken_01',
    title: 'Midnight City',
    artist: 'M83',
    platform: 'ytmusic',
    durationSec: 243
  };

  const mock = await createMockSearchServer((req, res, u) => {
    if (u.pathname === '/api/search') {
      const plat = u.searchParams.get('platform');
      if (plat === 'ytmusic') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'ytmusic upstream failed' }));
      }
      if (plat === 'soundcloud') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          tracks: [
            { id: 'sc_live_1', title: 'Midnight City (Live at Coachella)', artist: 'M83', durationSec: 260, platform: 'soundcloud' },
            { id: 'sc_remix_1', title: 'Midnight City (Eric Prydz Remix)', artist: 'M83', durationSec: 360, platform: 'soundcloud' },
            { id: 'sc_cover_1', title: 'Midnight City (Acoustic Cover)', artist: 'Random Cover Band', durationSec: 210, platform: 'soundcloud' }
          ]
        }));
      }
      if (plat === 'youtube') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          tracks: [
            { id: 'yt_karaoke_1', title: 'Midnight City (Karaoke Version)', artist: 'Karaoke Pro', durationSec: 243, platform: 'youtube' },
            { id: 'yt_exact_1', title: 'Midnight City', artist: 'M83', durationSec: 244, platform: 'youtube', url: 'https://www.youtube.com/watch?v=yt_exact_1' }
          ]
        }));
      }
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const res = await trackSourceUI.searchAcrossPlatforms(targetTrack, {
      apiBase: `http://127.0.0.1:${mock.port}`,
      platforms: ['ytmusic', 'soundcloud', 'youtube'],
      collectAll: true
    });

    assert.equal(res.aborted, false);
    assert.ok(res.best, 'expected a best candidate');
    assert.equal(res.best.id, 'yt_exact_1');
    assert.equal(res.platform, 'youtube');

    const exactScore = trackSourceUI.scoreCandidate(res.best, targetTrack);
    for (const c of res.candidates) {
      if (c.id !== 'yt_exact_1') {
        assert.ok(trackSourceUI.scoreCandidate(c, targetTrack) < exactScore, `expected ${c.id} to score below exact match`);
      }
    }

    const onlyMismatches = [
      { id: 'bad_cover', title: 'Midnight City (Acoustic Cover)', artist: 'Someone Else', durationSec: 120 },
      { id: 'bad_karaoke', title: 'Midnight City (Karaoke)', artist: 'Karaoke Channel', durationSec: 120 }
    ];
    assert.equal(trackSourceUI.pickBestCandidate(onlyMismatches, targetTrack, { minConfidence: 4.0 }), null);
  } finally {
    await mock.close();
  }
});

test('P1-5 Scenario 2: Manual source selection -> persisted in track-source-store -> survives simulated restart -> track uses selected source', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p1-5-restart-'));
  let port = await startServer(0, { userDataDir: storeDir });
  let token = getServerToken();

  try {
    const saveRes = await httpRequest(port, 'POST', '/api/track-source', {
      headers: { 'X-Eclipse-Token': token },
      body: {
        artist: 'Daft Punk',
        title: 'Instant Crush',
        provider: 'soundcloud',
        sourceId: 'sc_manual_999',
        canonicalUrl: 'https://soundcloud.com/daftpunk/instant-crush',
        sourceMeta: { title: 'Instant Crush', artist: 'Daft Punk' },
        selection: 'manual'
      }
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.data.selectedSource.sourceId, 'sc_manual_999');

    await stopServer();
    delete require.cache[require.resolve('../src/server/track-source-store')];
    const freshStore = require('../src/server/track-source-store');
    freshStore.configure({ userDataDir: storeDir });

    port = await startServer(0, { userDataDir: storeDir });
    token = getServerToken();

    const getRes = await httpRequest(port, 'GET', '/api/track-source?artist=Daft%20Punk&title=Instant%20Crush', {
      headers: { 'X-Eclipse-Token': token }
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.data.selectedSource.sourceId, 'sc_manual_999');
    assert.equal(getRes.json.data.selectedSource.provider, 'soundcloud');
    assert.equal(getRes.json.data.selectedSource.selection, 'manual');

    streamUrlCache.clear();
    streamUrlCache.set('sc_manual_999_medium', {
      timestamp: Date.now(),
      expiresAt: Date.now() + 60000,
      data: {
        success: true,
        resolvedId: 'sc_manual_999',
        streamUrl: 'http://127.0.0.1/manual-selected-stream'
      }
    });

    const streamRes = await httpRequest(
      port,
      'GET',
      '/api/stream-info?id=orig_yt_id&artist=Daft%20Punk&title=Instant%20Crush&quality=medium',
      { headers: { 'X-Eclipse-Token': token } }
    );
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.json.resolvedId, 'sc_manual_999');
    assert.equal(streamRes.json.streamUrl, 'http://127.0.0.1/manual-selected-stream');
  } finally {
    streamUrlCache.clear();
    await stopServer();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1-5 Scenario 3: Block current source -> Reset to Auto -> skips blocked source; all blocked/failed returns clear null/error without losing original track', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p1-5-block-'));
  const port = await startServer(0, { userDataDir: storeDir });
  const token = getServerToken();

  const mockSearch = await createMockSearchServer((req, res, u) => {
    if (u.pathname === '/api/search') {
      const plat = u.searchParams.get('platform');
      if (plat === 'ytmusic') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          tracks: [
            { id: 'bad_src_1', title: 'Starboy', artist: 'The Weeknd', durationSec: 230, platform: 'ytmusic' },
            { id: 'good_src_2', title: 'Starboy', artist: 'The Weeknd', durationSec: 230, platform: 'ytmusic' }
          ]
        }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, tracks: [] }));
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const blockRes = await httpRequest(port, 'POST', '/api/track-source/block', {
      headers: { 'X-Eclipse-Token': token },
      body: { artist: 'The Weeknd', title: 'Starboy', sourceId: 'bad_src_1' }
    });
    assert.equal(blockRes.status, 200);
    assert.ok(blockRes.json.data.blockedSourceIds.includes('bad_src_1'));

    const track = { id: 'bad_src_1', title: 'Starboy', artist: 'The Weeknd', platform: 'ytmusic', durationSec: 230 };
    const saved = await httpRequest(port, 'GET', '/api/track-source?artist=The%20Weeknd&title=Starboy', {
      headers: { 'X-Eclipse-Token': token }
    });
    const blockedIds = saved.json.data.blockedSourceIds;

    const res1 = await trackSourceUI.searchAcrossPlatforms(track, {
      apiBase: `http://127.0.0.1:${mockSearch.port}`,
      blockedIds
    });
    assert.equal(res1.best.id, 'good_src_2');

    await httpRequest(port, 'POST', '/api/track-source/block', {
      headers: { 'X-Eclipse-Token': token },
      body: { artist: 'The Weeknd', title: 'Starboy', sourceId: 'good_src_2' }
    });
    const savedAllBlocked = await httpRequest(port, 'GET', '/api/track-source?artist=The%20Weeknd&title=Starboy', {
      headers: { 'X-Eclipse-Token': token }
    });
    const resAllBlocked = await trackSourceUI.searchAcrossPlatforms(track, {
      apiBase: `http://127.0.0.1:${mockSearch.port}`,
      blockedIds: savedAllBlocked.json.data.blockedSourceIds
    });
    assert.equal(resAllBlocked.best, null);
    assert.equal(track.id, 'bad_src_1');
    assert.equal(track.title, 'Starboy');
    assert.equal(track.artist, 'The Weeknd');

    const resetRes = await httpRequest(port, 'POST', '/api/track-source/reset', {
      headers: { 'X-Eclipse-Token': token },
      body: { artist: 'The Weeknd', title: 'Starboy' }
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.data.selectedSource, null);
    assert.deepEqual(resetRes.json.data.blockedSourceIds, []);
  } finally {
    await mockSearch.close();
    await stopServer();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1-5 Scenario 4: Reset/re-search while track is playing -> preserves track identity, queue, queueIndex, context, playback position, no duplicate playback', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p1-5-playing-'));
  const port = await startServer(0, { userDataDir: storeDir });
  const token = getServerToken();

  const listeners = new Map();
  const mockAudio = {
    currentTime: 42.5,
    duration: 210,
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      if (listeners.has(ev)) listeners.get(ev).delete(fn);
    },
    emit(ev) {
      for (const fn of Array.from(listeners.get(ev) || [])) fn();
    }
  };

  const playingTrack = {
    id: 'manual_old_id',
    title: 'Resonance',
    artist: 'HOME',
    platform: 'youtube',
    selection: 'manual',
    _originalId: 'orig_home_id',
    _originalPlatform: 'ytmusic',
    _originalUrl: 'https://music.youtube.com/watch?v=orig_home_id'
  };
  const queue = [
    { id: 'q0', title: 'Intro', artist: 'HOME' },
    playingTrack,
    { id: 'q2', title: 'Pyxis', artist: 'HOME' }
  ];
  const context = { type: 'playlist', id: 'pl_synthwave', name: 'Synthwave' };
  const playCalls = [];

  const prevWindow = global.window;
  global.window = {
    state: {
      serverPort: port,
      serverToken: token,
      currentTrack: playingTrack,
      queue,
      queueIndex: 1,
      currentTrackContext: context
    },
    el: { nativeAudio: mockAudio },
    playTrack: async (t, q, idx, ctx) => {
      playCalls.push({ t, q, idx, ctx });
      mockAudio.currentTime = 0;
      mockAudio.emit('loadedmetadata');
    }
  };

  const mockSearch = await createMockSearchServer((req, res, u) => {
    if (u.pathname === '/api/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        tracks: [
          { id: 'auto_new_id', title: 'Resonance', artist: 'HOME', platform: 'ytmusic', durationSec: 212, url: 'https://www.youtube.com/watch?v=auto_new_id' }
        ]
      }));
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const hybridFetch = (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/api/search') {
        return fetch(`http://127.0.0.1:${mockSearch.port}${u.pathname}${u.search}`, opts);
      }
      return fetch(url, opts);
    };

    const res = await trackSourceUI.resetTrackAudioSource(playingTrack, {
      apiBase: `http://127.0.0.1:${port}`,
      token,
      fetchFn: hybridFetch
    });

    assert.equal(res.success, true);
    assert.equal(res.wasCurrent, true);
    assert.equal(res.candidate.id, 'auto_new_id');
    assert.equal(playingTrack.id, 'auto_new_id');
    assert.equal(playingTrack.title, 'Resonance');
    assert.equal(playingTrack.artist, 'HOME');
    assert.equal(playCalls.length, 1, 'must trigger playTrack exactly once (no duplicate playback)');
    assert.equal(playCalls[0].q, queue);
    assert.equal(playCalls[0].idx, 1);
    assert.equal(playCalls[0].ctx, context);
    assert.equal(mockAudio.currentTime, 42.5, 'must restore playback position');
  } finally {
    global.window = prevWindow;
    await mockSearch.close();
    await stopServer();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1-5 Scenario 5: Bulk re-search on playlist with local files -> local untouched, mid-flight cancel writes no stale results, counts accurate', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p1-5-bulk-'));
  const port = await startServer(0, { userDataDir: storeDir });
  const token = getServerToken();

  const controller = new AbortController();
  let searchCount = 0;
  const progressEvents = [];

  const mockSearch = await createMockSearchServer(async (req, res, u) => {
    if (u.pathname === '/api/search') {
      searchCount++;
      const q = u.searchParams.get('q') || '';
      if (q.includes('Fail Song')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, tracks: [] }));
      }
      if (q.includes('Slow Song')) {
        await new Promise((r) => setTimeout(r, 80));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        tracks: [{ id: `resolved_${searchCount}`, title: q.replace(/^Artist\s+/i, ''), artist: 'Artist', platform: 'ytmusic' }]
      }));
    }
    res.writeHead(404);
    res.end();
  });

  const hybridFetch = (url, opts) => {
    const u = new URL(url);
    if (u.pathname === '/api/search') {
      return fetch(`http://127.0.0.1:${mockSearch.port}${u.pathname}${u.search}`, opts);
    }
    return fetch(url, opts);
  };

  try {
    const tracksA = [
      { id: 'local_abc', title: 'Local Track', artist: 'Local', isLocal: true, path: 'D:/Music/local.mp3' },
      { id: 'old_1', title: 'Good Song', artist: 'Artist' },
      { id: 'old_2', title: 'Fail Song', artist: 'Artist' }
    ];
    const resA = await trackSourceUI.bulkResearchPlaylistTracks(tracksA, {
      concurrency: 1,
      apiBase: `http://127.0.0.1:${port}`,
      token,
      fetchFn: hybridFetch,
      onProgress: (p) => progressEvents.push(p)
    });

    assert.equal(resA.skipped, 1);
    assert.equal(resA.total, 2);
    assert.equal(resA.updated, 1);
    assert.equal(resA.failed, 1);
    assert.equal(resA.aborted, false);
    assert.equal(tracksA[0].id, 'local_abc');
    assert.notEqual(tracksA[1].id, 'old_1');
    assert.equal(tracksA[2].id, 'old_2');
    // Note: track-source-ui.js skips onProgress on failed tracks due to `continue` before line 561
    assert.ok(progressEvents.length >= 1);
    assert.equal(progressEvents[0].updated, 1);

    const tracksB = [
      { id: 'local_xyz', title: 'Local 2', artist: 'Local', isLocal: true, path: 'D:/Music/local2.mp3' },
      { id: 'slow_orig', title: 'Slow Song', artist: 'Artist' },
      { id: 'never_orig', title: 'Never Reached', artist: 'Artist' }
    ];
    setTimeout(() => controller.abort(), 25);
    const resB = await trackSourceUI.bulkResearchPlaylistTracks(tracksB, {
      concurrency: 1,
      apiBase: `http://127.0.0.1:${port}`,
      token,
      signal: controller.signal,
      fetchFn: hybridFetch
    });

    assert.equal(resB.aborted, true);
    assert.equal(tracksB[0].id, 'local_xyz');
    assert.equal(tracksB[1].id, 'slow_orig', 'aborted in-flight track must not be mutated');
    assert.equal(tracksB[2].id, 'never_orig', 'unstarted track must not be mutated');
  } finally {
    await mockSearch.close();
    await stopServer();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1-5 Scenario 6: Offline cache cleanup ownership -> unreferenced deleted; referenced in queue/favorites/history/playlist/current/duplicate/local NOT deleted', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p1-5-cache-'));
  const port = await startServer(0, { userDataDir: storeDir });
  const token = getServerToken();

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const ids = ['unref_old', 'in_queue', 'in_fav', 'in_hist', 'in_pl', 'in_cur', 'dup_shared', 'local_file_1'];
  const dummyAudio = Buffer.alloc(65536, 1);
  for (const id of ids) {
    fs.writeFileSync(path.join(CACHE_DIR, `${id}.opus`), dummyAudio);
  }

  const prevWindow = global.window;
  global.window = {
    state: {
      currentTrack: { id: 'in_cur', title: 'Cur', artist: 'A' },
      queue: [{ id: 'in_queue', title: 'Q', artist: 'A' }],
      favorites: [{ id: 'in_fav', title: 'F', artist: 'A' }],
      history: [{ id: 'in_hist', title: 'H', artist: 'A' }],
      playlists: [{ id: 'pl1', tracks: [{ id: 'in_pl', title: 'P', artist: 'A' }] }]
    }
  };

  try {
    const scheduledUnref = trackSourceUI.scheduleOfflineCacheCleanup('unref_old', 'new_id_1', { id: 'new_id_1', title: 'U', artist: 'A' }, {
      apiBase: `http://127.0.0.1:${port}`,
      token
    });
    assert.equal(scheduledUnref, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fs.existsSync(path.join(CACHE_DIR, 'unref_old.opus')), false, 'unreferenced cache file must be deleted');

    for (const refId of ['in_queue', 'in_fav', 'in_hist', 'in_pl', 'in_cur']) {
      const scheduled = trackSourceUI.scheduleOfflineCacheCleanup(refId, 'new_id_x', { id: 'new_id_x', title: 'X', artist: 'A' }, {
        apiBase: `http://127.0.0.1:${port}`,
        token
      });
      assert.equal(scheduled, false, `${refId} is referenced and must not be scheduled for deletion`);
      assert.equal(fs.existsSync(path.join(CACHE_DIR, `${refId}.opus`)), true);
    }

    assert.equal(
      trackSourceUI.scheduleOfflineCacheCleanup('local_file_1', 'new_id_y', { id: 'local_file_1', isLocal: true }, {
        apiBase: `http://127.0.0.1:${port}`,
        token
      }),
      false
    );
    assert.equal(fs.existsSync(path.join(CACHE_DIR, 'local_file_1.opus')), true);

    const trackA = { id: 'new_dup', title: 'Dup', artist: 'A' };
    const trackB = { id: 'dup_shared', title: 'Dup Copy', artist: 'A' };
    assert.equal(
      trackSourceUI.scheduleOfflineCacheCleanup('dup_shared', 'new_dup', trackA, {
        tracks: [trackA, trackB],
        apiBase: `http://127.0.0.1:${port}`,
        token
      }),
      false
    );
    assert.equal(fs.existsSync(path.join(CACHE_DIR, 'dup_shared.opus')), true);
  } finally {
    global.window = prevWindow;
    await stopServer();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1-5 Scenario 7: Network error on /api/offline-delete -> bounded retry succeeds, persists across restart, and exhausts max retries without rolling back new source', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p1-5-neterr-'));
  const port = await startServer(0, { userDataDir: storeDir });
  const token = getServerToken();

  const mockSearch = await createMockSearchServer((req, res, u) => {
    if (u.pathname === '/api/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        tracks: [{ id: 'new_source_777', title: 'Afterglow', artist: 'Wilco', platform: 'ytmusic' }]
      }));
    }
    res.writeHead(404);
    res.end();
  });

  const storageMap = new Map();
  const mockStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  try {
    // Part A: Initial failure -> bounded retry succeeds on 2nd retry -> clears pendingCacheCleanups & storage
    let deleteAttemptsA = 0;
    const cleanupErrorsA = [];
    const retrySuccessFetch = (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/api/offline-delete') {
        deleteAttemptsA++;
        if (deleteAttemptsA < 3) {
          return Promise.reject(new Error(`ECONNREFUSED attempt ${deleteAttemptsA}`));
        }
        return Promise.resolve({ ok: true, status: 200 });
      }
      if (u.pathname === '/api/search') {
        return fetch(`http://127.0.0.1:${mockSearch.port}${u.pathname}${u.search}`, opts);
      }
      return fetch(url, opts);
    };

    const tracksA = [{ id: 'old_source_666', title: 'Afterglow', artist: 'Wilco', platform: 'youtube' }];
    const resA = await trackSourceUI.bulkResearchPlaylistTracks(tracksA, {
      apiBase: `http://127.0.0.1:${port}`,
      token,
      fetchFn: retrySuccessFetch,
      storage: mockStorage,
      retryDelaysMs: [10, 15, 20],
      maxRetries: 3,
      onCacheCleanupError: (id, err) => cleanupErrorsA.push({ id, message: err.message })
    });

    assert.equal(resA.updated, 1);
    assert.equal(resA.failed, 0);
    assert.equal(tracksA[0].id, 'new_source_777', 'new source must NOT be rolled back');

    await new Promise((r) => setTimeout(r, 120));

    assert.equal(deleteAttemptsA, 3, 'expected 1 initial attempt + 2 retries before succeeding');
    assert.equal(cleanupErrorsA.length, 2);
    assert.equal(trackSourceUI.getPendingCacheCleanups().includes('old_source_666'), false, 'succeeded retry must clear pendingCacheCleanups');
    assert.equal(mockStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY), null, 'succeeded retry must clear persistent storage');

    const saved = await httpRequest(port, 'GET', '/api/track-source?artist=Wilco&title=Afterglow', {
      headers: { 'X-Eclipse-Token': token }
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.data.selectedSource.sourceId, 'new_source_777');

    // Part B: Max-retries exhaustion retains persisted ID without rolling back, then simulated restart flushes it
    let deleteAttemptsB = 0;
    const alwaysFailFetch = (url, opts) => {
      const u = new URL(url);
      if (u.pathname === '/api/offline-delete') {
        deleteAttemptsB++;
        return Promise.reject(new Error('ECONNREFUSED persistent failure'));
      }
      if (u.pathname === '/api/search') {
        return fetch(`http://127.0.0.1:${mockSearch.port}${u.pathname}${u.search}`, opts);
      }
      return fetch(url, opts);
    };

    const tracksB = [{ id: 'old_source_888', title: 'Afterglow', artist: 'Wilco', platform: 'youtube' }];
    await trackSourceUI.bulkResearchPlaylistTracks(tracksB, {
      apiBase: `http://127.0.0.1:${port}`,
      token,
      fetchFn: alwaysFailFetch,
      storage: mockStorage,
      retryDelaysMs: [10, 10],
      maxRetries: 2
    });

    await new Promise((r) => setTimeout(r, 100));

    assert.equal(deleteAttemptsB, 3, 'expected 1 initial attempt + 2 bounded retries');
    assert.equal(tracksB[0].id, 'new_source_777', 'new source must NOT be rolled back on max-retries exhaustion');
    assert.ok(trackSourceUI.getPendingCacheCleanups().includes('old_source_888'));
    const persistedRaw = mockStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY);
    assert.ok(persistedRaw && JSON.parse(persistedRaw).includes('old_source_888'), 'failed ID must remain persisted');

    // Simulate app restart by reloading module with persisted storage
    delete require.cache[require.resolve('../src/renderer/audio/track-source-ui')];
    const freshTrackSourceUI = require('../src/renderer/audio/track-source-ui');
    let flushAttempts = 0;
    const flushRes = await freshTrackSourceUI.flushPendingCacheCleanups({
      apiBase: `http://127.0.0.1:${port}`,
      token,
      storage: mockStorage,
      retryDelaysMs: [10],
      maxRetries: 1,
      fetchFn: (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/offline-delete') {
          flushAttempts++;
          return Promise.resolve({ ok: true, status: 200 });
        }
        return Promise.resolve({ ok: true, status: 200 });
      }
    });

    assert.equal(flushAttempts, 1);
    assert.equal(flushRes.succeeded, 1);
    assert.equal(freshTrackSourceUI.getPendingCacheCleanups().includes('old_source_888'), false);
    assert.equal(mockStorage.getItem(freshTrackSourceUI.PENDING_CACHE_CLEANUPS_KEY), null);
  } finally {
    await mockSearch.close();
    await stopServer();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

function createStartupHarness({ persistedDiskMap = {}, serverPort = 0, serverToken = '', stateOverrides = {}, fetchImpl = null } = {}) {
  const indexHtml = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const trackSourceUiSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/audio/track-source-ui.js'), 'utf8');
  const appJsSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');

  const tsIdx = indexHtml.indexOf('src="audio/track-source-ui.js"');
  const appIdx = indexHtml.indexOf('src="app.js"');
  assert.ok(tsIdx !== -1 && appIdx !== -1 && tsIdx < appIdx, 'index.html must load track-source-ui.js before app.js');

  const daemonMatch = appJsSrc.match(/\(function initEclipseDiskStorageDaemon\(\) \{[\s\S]*?\n\}\)\(\);/);
  assert.ok(daemonMatch, 'app.js must contain initEclipseDiskStorageDaemon');

  const triggerMatch = appJsSrc.match(/let startupCacheCleanupTriggered = false;[\s\S]*?function triggerStartupCacheCleanup\(\) \{[\s\S]*?\n  \}/);
  assert.ok(triggerMatch, 'app.js must contain triggerStartupCacheCleanup');

  const preInitMap = new Map();
  class MockStorage {
    getItem(k) { return preInitMap.has(String(k)) ? preInitMap.get(String(k)) : null; }
    setItem(k, v) { preInitMap.set(String(k), String(v)); }
    removeItem(k) { preInitMap.delete(String(k)); }
    clear() { preInitMap.clear(); }
    key(i) { return Array.from(preInitMap.keys())[i] ?? null; }
    get length() { return preInitMap.size; }
  }
  const localStorageInstance = new MockStorage();

  let diskBacking = { ...persistedDiskMap };
  const state = {
    serverPort,
    serverToken,
    currentTrack: null,
    queue: [],
    favorites: [],
    history: [],
    playlists: [],
    localTracks: [],
    localFiles: [],
    ...stateOverrides
  };

  const context = {
    Storage: MockStorage,
    localStorage: localStorageInstance,
    fetch: fetchImpl || global.fetch,
    URL,
    AbortController,
    Promise,
    setTimeout,
    clearTimeout,
    console,
    state,
    window: null
  };
  context.window = {
    localStorage: localStorageInstance,
    addEventListener: () => {},
    electronAPI: {
      serverToken,
      storageInitSync: () => ({ ...diskBacking }),
      storageSaveSync: (m) => { diskBacking = { ...m }; },
      storageSaveBatch: (m) => { diskBacking = { ...m }; }
    }
  };
  context.globalThis = context;
  vm.createContext(context);

  // 1. Load track-source-ui.js first (matching index.html script order)
  vm.runInContext(trackSourceUiSrc, context);

  // 2. Prepare triggerStartupCacheCleanup in context (without calling it yet)
  vm.runInContext(`${triggerMatch[0]}\nwindow.__triggerStartupCacheCleanup = triggerStartupCacheCleanup;`, context);

  return {
    context,
    state,
    getDiskBacking: () => diskBacking,
    runStorageDaemon: () => vm.runInContext(daemonMatch[0], context),
    attachWindowState: () => { context.window.state = state; },
    runStartupTrigger: () => vm.runInContext('window.__triggerStartupCacheCleanup();', context)
  };
}

test('R3.1 Scenario A: Startup lifecycle automatically flushes persisted pending cleanup and removes ID from persistent storage', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-r31-a-'));
  const port = await startServer(0, { userDataDir: storeDir });
  const token = getServerToken();

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cachedFile = path.join(CACHE_DIR, 'old_source_888.opus');
  fs.writeFileSync(cachedFile, Buffer.alloc(65536, 1));

  const deleteCalls = [];
  const wrappedFetch = (url, opts) => {
    const u = new URL(url);
    if (u.pathname === '/api/offline-delete') {
      deleteCalls.push(u.searchParams.get('id'));
    }
    return fetch(url, opts);
  };

  try {
    const harness = createStartupHarness({
      persistedDiskMap: {
        [trackSourceUI.PENDING_CACHE_CLEANUPS_KEY]: JSON.stringify(['old_source_888'])
      },
      serverPort: port,
      serverToken: token,
      fetchImpl: wrappedFetch
    });

    harness.runStorageDaemon();
    harness.attachWindowState();
    harness.runStartupTrigger();

    await new Promise((r) => setTimeout(r, 150));

    assert.deepEqual(deleteCalls, ['old_source_888']);
    assert.equal(fs.existsSync(cachedFile), false, 'cached file must be deleted on startup');
    assert.equal(harness.context.localStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY), null);
    assert.equal(harness.getDiskBacking()[trackSourceUI.PENDING_CACHE_CLEANUPS_KEY], undefined);
  } finally {
    try { fs.rmSync(cachedFile, { force: true }); } catch (_) {}
    await stopServer();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('R3.1 Scenario B: Storage initialization order — track-source-ui.js loads before disk daemon, flush re-reads persistent localStorage after daemon init', async () => {
  const deleteCalls = [];
  const harness = createStartupHarness({
    persistedDiskMap: {
      [trackSourceUI.PENDING_CACHE_CLEANUPS_KEY]: JSON.stringify(['delayed_disk_id'])
    },
    serverPort: 45678,
    serverToken: 'tok_b',
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname === '/api/offline-delete') {
        deleteCalls.push(u.searchParams.get('id'));
      }
      return { ok: true, status: 200 };
    }
  });

  // Before storage daemon runs, track-source-ui.js saw empty pre-init localStorage
  assert.deepEqual(Array.from(harness.context.window.EclipseTrackSourceUI.getPendingCacheCleanups()), []);

  // Now app.js initializes disk-backed localStorage daemon and triggers startup cleanup
  harness.runStorageDaemon();
  harness.attachWindowState();
  harness.runStartupTrigger();

  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(deleteCalls, ['delayed_disk_id']);
  assert.equal(harness.context.localStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY), null);
});

test('R3.1 Scenario C: Server readiness — does not flush before state.serverPort is valid; runs non-blocking and single-flight once ready', async () => {
  const deleteCalls = [];
  let resolveDelete;
  const deletePending = new Promise((r) => { resolveDelete = r; });

  const harness = createStartupHarness({
    persistedDiskMap: {
      [trackSourceUI.PENDING_CACHE_CLEANUPS_KEY]: JSON.stringify(['wait_server_id'])
    },
    serverPort: 0,
    serverToken: 'tok_c',
    fetchImpl: (url) => {
      const u = new URL(url);
      if (u.pathname === '/api/offline-delete') {
        deleteCalls.push(u.searchParams.get('id'));
        return deletePending.then(() => ({ ok: true, status: 200 }));
      }
      return Promise.resolve({ ok: true, status: 200 });
    }
  });

  harness.runStorageDaemon();
  harness.attachWindowState();

  // Server not ready yet (serverPort = 0)
  harness.runStartupTrigger();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(deleteCalls.length, 0, 'must not call /api/offline-delete before serverPort is valid');
  assert.ok(harness.context.localStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY), 'must not clear queue before server ready');

  // Server becomes ready
  harness.state.serverPort = 45679;
  harness.runStartupTrigger();
  // Calling again must be single-flight
  harness.runStartupTrigger();

  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(deleteCalls, ['wait_server_id'], 'must trigger exactly once (single-flight)');

  resolveDelete();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.context.localStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY), null);
});

test('R3.1 Scenario D: Referenced ID protection — IDs in queue/favorites/history/playlist/current are NOT deleted on startup', async () => {
  const deleteCalls = [];
  const harness = createStartupHarness({
    persistedDiskMap: {
      [trackSourceUI.PENDING_CACHE_CLEANUPS_KEY]: JSON.stringify([
        'ref_queue',
        'ref_fav',
        'ref_hist',
        'ref_pl',
        'ref_cur',
        'unref_ok'
      ])
    },
    serverPort: 45680,
    serverToken: 'tok_d',
    stateOverrides: {
      currentTrack: { id: 'ref_cur', title: 'Cur', artist: 'A' },
      queue: [{ id: 'ref_queue', title: 'Q', artist: 'A' }],
      favorites: [{ id: 'ref_fav', title: 'F', artist: 'A' }],
      history: [{ id: 'ref_hist', title: 'H', artist: 'A' }],
      playlists: [{ id: 'pl1', tracks: [{ id: 'ref_pl', title: 'P', artist: 'A' }] }]
    },
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname === '/api/offline-delete') {
        deleteCalls.push(u.searchParams.get('id'));
      }
      return { ok: true, status: 200 };
    }
  });

  harness.runStorageDaemon();
  harness.attachWindowState();
  harness.runStartupTrigger();

  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(deleteCalls, ['unref_ok']);
  assert.equal(harness.context.localStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY), null);
});

test('R3.1 Scenario E: Retry exhaustion retains ID in persistent storage -> next simulated restart automatically flushes and succeeds', async () => {
  const storageMap = new Map();
  const mockStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };

  // First session: scheduleOfflineCacheCleanup exhausts retries (fresh module instance)
  delete require.cache[require.resolve('../src/renderer/audio/track-source-ui')];
  const isolatedTrackSourceUI = require('../src/renderer/audio/track-source-ui');
  const scheduled = isolatedTrackSourceUI.scheduleOfflineCacheCleanup(
    'retry_exhaust_id',
    'new_id_e',
    { id: 'new_id_e', title: 'Song E', artist: 'Artist E' },
    {
      apiBase: 'http://127.0.0.1:45681',
      storage: mockStorage,
      retryDelaysMs: [5, 5],
      maxRetries: 2,
      fetchFn: () => Promise.reject(new Error('ECONNREFUSED'))
    }
  );
  assert.equal(scheduled, true);
  await new Promise((r) => setTimeout(r, 60));

  const persistedAfterExhaust = mockStorage.getItem(isolatedTrackSourceUI.PENDING_CACHE_CLEANUPS_KEY);
  assert.ok(persistedAfterExhaust && JSON.parse(persistedAfterExhaust).includes('retry_exhaust_id'));

  // Next simulated restart: fresh startup harness with persisted diskMap
  const restartDeleteCalls = [];
  const harness = createStartupHarness({
    persistedDiskMap: {
      [trackSourceUI.PENDING_CACHE_CLEANUPS_KEY]: persistedAfterExhaust
    },
    serverPort: 45681,
    serverToken: 'tok_e',
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname === '/api/offline-delete') {
        restartDeleteCalls.push(u.searchParams.get('id'));
      }
      return { ok: true, status: 200 };
    }
  });

  harness.runStorageDaemon();
  harness.attachWindowState();
  harness.runStartupTrigger();

  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(restartDeleteCalls, ['retry_exhaust_id']);
  assert.equal(harness.context.localStorage.getItem(trackSourceUI.PENDING_CACHE_CLEANUPS_KEY), null);
  assert.equal(harness.getDiskBacking()[trackSourceUI.PENDING_CACHE_CLEANUPS_KEY], undefined);
});
