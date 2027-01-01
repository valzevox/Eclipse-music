// test/sponsorblock-integration.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const origFetch = global.fetch;
let mockFetch = null;
global.fetch = (...args) => (mockFetch ? mockFetch(...args) : origFetch(...args));

const sbCore = require('../src/shared/sponsorblock-core');
const { PreloadManager } = require('../src/renderer/automix/preload-manager');
const {
  startServer,
  stopServer,
  getServerToken,
  sponsorBlockCache,
  fetchSponsorBlockSegments,
  computeSponsorBlockHashPrefix
} = require('../src/server/server');

const VID_A = 'dQw4w9WgXcQ';
const VID_B = 'M7lc1UVf-VE';
const VID_C = '9bZkp7q19f0';
const VID_D = 'kJQP7kiw5Fk';

function sha256Prefix4(id) {
  return crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 4);
}

function request(port, reqPath, { token = null, headerToken = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (headerToken !== null) headers['x-eclipse-token'] = headerToken;
    const sep = reqPath.includes('?') ? '&' : '?';
    const fullPath = token !== null ? `${reqPath}${sep}token=${encodeURIComponent(token)}` : reqPath;
    const req = http.request({ host: '127.0.0.1', port, path: fullPath, method: 'GET', headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('GET /api/sponsorblock enforces TOKEN_PROTECTED_ROUTES', async () => {
  sponsorBlockCache.clear();
  const port = await startServer(0);
  try {
    const noToken = await request(port, `/api/sponsorblock?videoId=${VID_A}`);
    assert.strictEqual(noToken.statusCode, 403);

    const badToken = await request(port, `/api/sponsorblock?videoId=${VID_A}`, { headerToken: 'wrong-token' });
    assert.strictEqual(badToken.statusCode, 403);
  } finally {
    await stopServer();
  }
});

test('GET /api/sponsorblock uses SHA-256 4-hex prefix, never sends raw videoID, preserves UUID, and filters collisions', async () => {
  sponsorBlockCache.clear();
  const seenUrls = [];
  const prefix = sha256Prefix4(VID_A);
  const port = await startServer(0);

  mockFetch = async (url) => {
    seenUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ([
        {
          videoID: VID_B,
          segments: [{ category: 'sponsor', segment: [1, 9], UUID: 'collision-uuid' }]
        },
        {
          videoID: VID_A,
          segments: [
            { category: 'intro', segment: [0, 12.5], UUID: 'vid-a-intro' },
            { category: 'outro', segment: [200, 212], UUID: 'vid-a-outro' }
          ]
        }
      ])
    };
  };

  try {
    const res = await request(port, `/api/sponsorblock?videoId=${VID_A}`, { headerToken: getServerToken() });
    assert.strictEqual(res.statusCode, 200);
    const json = JSON.parse(res.body);
    assert.strictEqual(json.success, true);
    assert.strictEqual(json.segments.length, 2);
    assert.deepStrictEqual(json.segments, [
      { category: 'intro', start: 0, end: 12.5, UUID: 'vid-a-intro' },
      { category: 'outro', start: 200, end: 212, UUID: 'vid-a-outro' }
    ]);

    assert.strictEqual(seenUrls.length, 1);
    assert.ok(seenUrls[0].startsWith(`https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=`));
    assert.strictEqual(seenUrls[0].includes('videoID='), false);
    assert.strictEqual(seenUrls[0].includes(VID_A), false);

    // Second request hits cache (zero additional fetch calls)
    const res2 = await request(port, `/api/sponsorblock?videoId=${VID_A}`, { token: getServerToken() });
    assert.strictEqual(res2.statusCode, 200);
    assert.strictEqual(seenUrls.length, 1);
  } finally {
    mockFetch = null;
    await stopServer();
  }
});

test('GET /api/sponsorblock fails closed on invalid videoId and crypto failure without calling fetch', async () => {
  sponsorBlockCache.clear();
  let calls = 0;
  const port = await startServer(0);

  mockFetch = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => [] };
  };

  try {
    const res = await request(port, '/api/sponsorblock?videoId=invalid!', { headerToken: getServerToken() });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { success: true, segments: [] });
    assert.strictEqual(calls, 0);
    assert.strictEqual(sponsorBlockCache.size, 0);
  } finally {
    mockFetch = null;
    await stopServer();
  }

  // Crypto error fail-closed check (never falls back to raw videoID=)
  const prefix = computeSponsorBlockHashPrefix(VID_A, () => { throw new Error('hash broken'); });
  assert.strictEqual(prefix, null);
  const segs = await fetchSponsorBlockSegments(VID_A, {
    createHash: () => { throw new Error('hash broken'); },
    fetchImpl: async () => {
      calls += 1;
      throw new Error('fetch must not be called when hashing fails');
    }
  });
  assert.deepStrictEqual(segs, []);
  assert.strictEqual(calls, 0);
});

test('fetchSponsorBlockSegments negative-caches 404 only and does NOT cache 429, 5xx, or network errors', async () => {
  sponsorBlockCache.clear();
  let calls = 0;
  const logs = [];
  const origWarn = console.warn;
  const origErr = console.error;
  const origLog = console.log;
  console.warn = (...args) => logs.push(args.join(' '));
  console.error = (...args) => logs.push(args.join(' '));
  console.log = (...args) => logs.push(args.join(' '));

  try {
    // 404 IS negative-cached
    const fetch404 = async () => {
      calls += 1;
      return { ok: false, status: 404, json: async () => [] };
    };
    assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_A, { fetchImpl: fetch404 }), []);
    assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_A, { fetchImpl: fetch404 }), []);
    assert.strictEqual(calls, 1);

    // 429 is NOT cached
    let seq = [429, 500, 'net', 200];
    let idx = 0;
    const fetchRetry = async () => {
      const mode = seq[idx++];
      if (mode === 'net') throw new Error(`network failure for ${VID_B}`);
      if (mode === 200) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            { videoID: VID_B, segments: [{ category: 'sponsor', segment: [10, 20], UUID: 'recovered-uuid' }] }
          ])
        };
      }
      return { ok: false, status: mode, json: async () => [] };
    };

    assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_B, { fetchImpl: fetchRetry }), []);
    assert.strictEqual(sponsorBlockCache.has(VID_B), false);
    assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_B, { fetchImpl: fetchRetry }), []);
    assert.strictEqual(sponsorBlockCache.has(VID_B), false);
    assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_B, { fetchImpl: fetchRetry }), []);
    assert.strictEqual(sponsorBlockCache.has(VID_B), false);
    const recovered = await fetchSponsorBlockSegments(VID_B, { fetchImpl: fetchRetry });
    assert.strictEqual(recovered.length, 1);
    assert.strictEqual(recovered[0].UUID, 'recovered-uuid');
    assert.strictEqual(sponsorBlockCache.has(VID_B), true);

    // Never log raw video IDs
    const combinedLogs = logs.join('\n');
    assert.strictEqual(combinedLogs.includes(VID_A), false);
    assert.strictEqual(combinedLogs.includes(VID_B), false);
  } finally {
    console.warn = origWarn;
    console.error = origErr;
    console.log = origLog;
  }
});

test('fetchSponsorBlockSegments does NOT cache malformed JSON, non-array JSON, or non-bucket flat arrays', async () => {
  sponsorBlockCache.clear();

  // (a) Malformed JSON (res.json rejects)
  assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_A, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token'); }
    })
  }), []);
  assert.strictEqual(sponsorBlockCache.has(VID_A), false);

  // (b) HTTP 200 non-array valid JSON
  for (const badPayload of [{ error: 'bad' }, null, 'oops', 123]) {
    assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_B, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => badPayload
      })
    }), []);
    assert.strictEqual(sponsorBlockCache.has(VID_B), false);
  }

  // (c) HTTP 200 non-bucket flat array lacking videoID + segments
  assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_C, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ([{ category: 'sponsor', segment: [1, 5], UUID: 'x' }])
    })
  }), []);
  assert.strictEqual(sponsorBlockCache.has(VID_C), false);

  // Valid empty bucket array [] passes schema check and caches cleanly
  assert.deepStrictEqual(await fetchSponsorBlockSegments(VID_D, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => []
    })
  }), []);
  assert.strictEqual(sponsorBlockCache.has(VID_D), true);
});

test('fetchSponsorBlockSegments uses bounded LRU eviction instead of full clear()', async () => {
  sponsorBlockCache.clear();
  const makeFetchFor = (id) => async () => ({
    ok: true,
    status: 200,
    json: async () => ([{ videoID: id, segments: [{ category: 'intro', segment: [0, 5], UUID: `u-${id}` }] }])
  });

  await fetchSponsorBlockSegments(VID_A, { cacheMax: 3, fetchImpl: makeFetchFor(VID_A) });
  await fetchSponsorBlockSegments(VID_B, { cacheMax: 3, fetchImpl: makeFetchFor(VID_B) });
  await fetchSponsorBlockSegments(VID_C, { cacheMax: 3, fetchImpl: makeFetchFor(VID_C) });
  assert.strictEqual(sponsorBlockCache.size, 3);

  // Touch VID_A to move it to most-recently-used
  await fetchSponsorBlockSegments(VID_A, { cacheMax: 3, fetchImpl: makeFetchFor(VID_A) });

  // Inserting VID_D should evict VID_B (LRU), keeping VID_A, VID_C, VID_D
  await fetchSponsorBlockSegments(VID_D, { cacheMax: 3, fetchImpl: makeFetchFor(VID_D) });
  assert.strictEqual(sponsorBlockCache.size, 3);
  assert.strictEqual(sponsorBlockCache.has(VID_B), false);
  assert.strictEqual(sponsorBlockCache.has(VID_A), true);
  assert.strictEqual(sponsorBlockCache.has(VID_C), true);
  assert.strictEqual(sponsorBlockCache.has(VID_D), true);
});

test('PreloadManager.fetchSponsorSegments uses serverToken fallback, rejects ineligible tracks, and guards stale generation', async () => {
  const prevWin = global.window;
  const prevCore = globalThis.EclipseSponsorBlockCore;
  const prevFetch = global.fetch;
  const requests = [];
  let resolveSlow = null;

  global.window = { electronAPI: { serverToken: 'tok-from-preload' } };
  globalThis.EclipseSponsorBlockCore = sbCore;
  global.fetch = (url, init) => {
    requests.push({ url: String(url), headers: init && init.headers });
    return new Promise((resolve) => { resolveSlow = resolve; });
  };

  try {
    const pm = new PreloadManager({ apiBase: 'http://127.0.0.1:38472' });

    // Local track rejected without fetch
    assert.deepStrictEqual(await pm.fetchSponsorSegments({ id: VID_A, platform: 'local' }), []);
    assert.strictEqual(requests.length, 0);

    // Existing track.sponsorSegments reused without fetch
    const prefetched = { id: VID_A, platform: 'ytmusic', sponsorSegments: [{ category: 'intro', start: 0, end: 5, UUID: 'pre' }] };
    assert.strictEqual((await pm.fetchSponsorSegments(prefetched)).length, 1);
    assert.strictEqual(requests.length, 0);

    // Generation guard: stale response after cancelPreload must not mutate track
    const trackA = { id: VID_A, platform: 'ytmusic' };
    const p = pm.fetchSponsorSegments(trackA);
    assert.strictEqual(requests.length, 1);
    assert.ok(requests[0].url.includes('token=tok-from-preload'));
    assert.strictEqual(requests[0].headers['X-Eclipse-Token'], 'tok-from-preload');
    pm.cancelPreload('queue_changed');
    resolveSlow({
      ok: true,
      json: async () => ({ success: true, segments: [{ category: 'sponsor', start: 5, end: 15, UUID: 'stale' }] })
    });
    assert.deepStrictEqual(await p, []);
    assert.strictEqual(trackA.sponsorSegments, undefined);

    // 500 response does not cache [] on track
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const trackErr = { id: VID_B, platform: 'ytmusic' };
    assert.deepStrictEqual(await pm.fetchSponsorSegments(trackErr), []);
    assert.strictEqual(trackErr.sponsorSegments, undefined);
  } finally {
    global.window = prevWin;
    globalThis.EclipseSponsorBlockCore = prevCore;
    global.fetch = prevFetch;
  }
});

test('Renderer app.js SponsorBlock logic guards races, Listen Together, crossfade, MV seek sync, and repeat seeks', async () => {
  const appPath = path.join(__dirname, '../src/renderer/app.js');
  const appSrc = fs.readFileSync(appPath, 'utf8');

  const helperStart = appSrc.indexOf('let currentTrackSponsorSegments = [];');
  const helperEnd = appSrc.indexOf('let audioLoadingTimer1 = null;', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'SponsorBlock block located in app.js');

  const sbBlock = appSrc.slice(helperStart, helperEnd);
  const timeStart = appSrc.lastIndexOf('try {', appSrc.indexOf('const sbCore = getSponsorBlockCore();', helperEnd));
  const timeEnd = appSrc.indexOf('updateMediaPositionState();', timeStart);
  assert.ok(timeStart > 0 && timeEnd > timeStart, 'timeupdate SponsorBlock block located in app.js');
  const timeBlock = appSrc.slice(timeStart, timeEnd);

  const pending = [];
  const calls = { stems: [], secondary: [], mv: [], media: 0, lyrics: [], toasts: [], fetches: [] };
  const store = new Map([['eclipse_sponsorblock_enabled', '1']]);

  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) },
    AbortController,
    window: {
      EclipseSponsorBlockCore: sbCore,
      electronAPI: { serverToken: 'app-tok' },
      autoMixDjInstance: { isCrossfading: false },
      listenTogetherRoomInstance: { isActiveRoom: () => false },
      syncRoomInstance: { isActiveRoom: () => false }
    },
    syncState: { active: false },
    state: { serverPort: 38472, serverToken: 'app-tok', currentTrack: null, _autoMixActive: false, secondaryAudio: { paused: false, currentTime: 0 } },
    el: { nativeAudio: { paused: false, seeking: false, currentTime: 10 } },
    isDraggingScrubber: false,
    mvController: { active: true, onSeek: (t) => calls.mv.push(t) },
    syncActiveStems: (t) => calls.stems.push(t),
    updateMediaPositionState: () => { calls.media += 1; },
    updateSyncedLyricsHighlight: (t) => calls.lyrics.push(t),
    getEnabledSponsorBlockCategories: () => new Set(sbCore.VALID_CATEGORIES),
    showToast: (msg) => calls.toasts.push(msg),
    fetch: (url, init) => new Promise((resolve) => {
      calls.fetches.push({ url: String(url), headers: init && init.headers, signal: init && init.signal });
      pending.push(resolve);
    })
  };
  sandbox.runTimeupdateTick = () => {};

  const harness = `
    ${sbBlock}
    function tick() {
      ${timeBlock}
    }
    ({ loadSponsorBlockSegments, isSponsorBlockSuppressed, performSafeSponsorSkip, resetSponsorBlockSkipState, tick, getSegments: () => currentTrackSponsorSegments, getSkipped: () => skippedSponsorSegmentUuids });
  `;
  const api = vm.runInNewContext(harness, sandbox);

  // 1. Stale-fetch race: track A starts, track B starts, B resolves, then A resolves late
  const trackA = { id: VID_A, platform: 'ytmusic' };
  const trackB = { id: VID_B, platform: 'ytmusic' };
  sandbox.state.currentTrack = trackA;
  const pA = api.loadSponsorBlockSegments(trackA);
  sandbox.state.currentTrack = trackB;
  const pB = api.loadSponsorBlockSegments(trackB);

  assert.strictEqual(calls.fetches[0].signal.aborted, true, 'track A fetch must be aborted when track B loads');
  assert.ok(calls.fetches[1].url.includes('token=app-tok'));
  assert.strictEqual(calls.fetches[1].headers['X-Eclipse-Token'], 'app-tok');

  pending[1]({
    ok: true,
    json: async () => ({ success: true, segments: [{ category: 'sponsor', start: 10, end: 25, UUID: 'b-uuid' }] })
  });
  await pB;

  pending[0]({
    ok: true,
    json: async () => ({ success: true, segments: [{ category: 'intro', start: 0, end: 8, UUID: 'a-stale-uuid' }] })
  });
  await pA;

  assert.deepStrictEqual(api.getSegments().map((s) => s.UUID), ['b-uuid']);

  // 2. Suppression checks: paused, seeking, dragging, automix, Listen Together, syncState
  assert.strictEqual(api.isSponsorBlockSuppressed(), false);
  sandbox.el.nativeAudio.paused = true;
  assert.strictEqual(api.isSponsorBlockSuppressed(), true);
  sandbox.el.nativeAudio.paused = false;
  sandbox.state._autoMixActive = true;
  assert.strictEqual(api.isSponsorBlockSuppressed(), true);
  sandbox.state._autoMixActive = false;
  sandbox.window.autoMixDjInstance.isCrossfading = true;
  assert.strictEqual(api.isSponsorBlockSuppressed(), true);
  sandbox.window.autoMixDjInstance.isCrossfading = false;
  sandbox.window.listenTogetherRoomInstance.isActiveRoom = () => true;
  assert.strictEqual(api.isSponsorBlockSuppressed(), true);
  sandbox.window.listenTogetherRoomInstance.isActiveRoom = () => false;
  sandbox.syncState.active = true;
  assert.strictEqual(api.isSponsorBlockSuppressed(), true);
  sandbox.syncState.active = false;
  sandbox.isDraggingScrubber = true;
  assert.strictEqual(api.isSponsorBlockSuppressed(), true);
  sandbox.isDraggingScrubber = false;

  // 3. Playback skip syncs stems, secondaryAudio, MV, media position, lyrics — and fires ONCE per UUID
  sandbox.el.nativeAudio.currentTime = 12;
  api.tick();
  assert.strictEqual(sandbox.el.nativeAudio.currentTime, 25);
  assert.deepStrictEqual(calls.stems, [25]);
  assert.strictEqual(sandbox.state.secondaryAudio.currentTime, 25);
  assert.deepStrictEqual(calls.mv, [25]);
  assert.strictEqual(calls.media, 1);
  assert.deepStrictEqual(calls.lyrics, [25]);
  assert.strictEqual(calls.toasts.length, 1);

  // Manual seek back inside same segment does NOT trigger repeated skip
  sandbox.el.nativeAudio.currentTime = 12;
  api.tick();
  assert.strictEqual(sandbox.el.nativeAudio.currentTime, 12);
  assert.strictEqual(calls.mv.length, 1);

  // Repeat-one reset re-arms skipping for next playback pass
  api.resetSponsorBlockSkipState();
  api.tick();
  assert.strictEqual(sandbox.el.nativeAudio.currentTime, 25);
  assert.strictEqual(calls.mv.length, 2);

  // Ineligible/local active track must never skip using stale segments
  api.resetSponsorBlockSkipState();
  sandbox.state.currentTrack = { id: 'local-file', platform: 'local' };
  sandbox.el.nativeAudio.currentTime = 12;
  api.tick();
  assert.strictEqual(sandbox.el.nativeAudio.currentTime, 12);
  assert.strictEqual(calls.mv.length, 2);

  // 4. Prefetched track.sponsorSegments reused without extra fetch call
  const fetchCountBefore = calls.fetches.length;
  const trackC = { id: VID_C, platform: 'ytmusic', sponsorSegments: [{ category: 'outro', start: 90, end: 110, UUID: 'c-pre' }] };
  sandbox.state.currentTrack = trackC;
  await api.loadSponsorBlockSegments(trackC);
  assert.strictEqual(calls.fetches.length, fetchCountBefore);
  assert.deepStrictEqual(api.getSegments().map((s) => s.UUID), ['c-pre']);
});
