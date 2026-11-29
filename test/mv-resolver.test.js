const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const mvMappingStore = require('../src/server/mv-mapping-store');
const ytmMv = require('../src/server/ytm-mv');
const { startServer, stopServer, getServerToken } = require('../src/server/server');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-mv-test-'));
}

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

test('Phase A1: candidate scoring prefers official MV over lyric/cover and does not bypass 11-char audio ID', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });

  const mockInnertube = {
    music: {
      search: async () => ({
        contents: [{
          contents: [
            {
              id: 'lyric123456',
              title: 'Midnight City (Lyric Video)',
              author: { name: 'Random Lyrics Channel' },
              duration: '4:03'
            },
            {
              id: 'cover123456',
              title: 'Midnight City (Acoustic Cover)',
              author: { name: 'Cover Artist' },
              duration: '3:50'
            },
            {
              id: 'offic123456',
              title: 'Midnight City (Official Music Video)',
              author: { name: 'M83', is_official_artist_channel: true },
              duration: '4:04'
            }
          ]
        }]
      })
    }
  };

  // 11-char audio ID must NOT bypass search
  const res = await ytmMv.resolveMusicVideo({
    songId: 'audio123456',
    title: 'Midnight City',
    artist: 'M83',
    durationSec: 243,
    innertube: mockInnertube
  });

  assert.equal(res.found, true);
  assert.equal(res.videoId, 'offic123456');
  assert.equal(res.source, 'auto');
  assert.ok(res.confidence >= ytmMv.CONFIDENCE_THRESHOLD);
  assert.equal(res.candidates.length, 3);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase A1: LOW_CONFIDENCE returns found: false with top candidates', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });

  const mockInnertube = {
    music: {
      search: async () => ({
        contents: [{
          contents: [
            {
              id: 'karaoke1234',
              title: 'Completely Different Song (Karaoke)',
              author: { name: 'Karaoke Hub' },
              duration: '2:10'
            }
          ]
        }]
      })
    }
  };

  const res = await ytmMv.resolveMusicVideo({
    songId: 'song-low-conf',
    title: 'Midnight City',
    artist: 'M83',
    durationSec: 243,
    innertube: mockInnertube
  });

  assert.equal(res.found, false);
  assert.equal(res.reason, 'LOW_CONFIDENCE');
  assert.equal(res.candidates.length, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase A1: mv-mapping-store atomic concurrent writes, TTL, offset binding per mvVideoId, and manual error 100 unavailable', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  assert.equal(mvMappingStore.getStorePath(), path.join(dir, 'mv-mappings.json'));

  // Concurrent writes must not lose any songId
  await Promise.all([
    mvMappingStore.saveAutoMapping('song-a', { mvVideoId: 'vidA1234567', confidence: 0.9 }),
    mvMappingStore.saveAutoMapping('song-b', { mvVideoId: 'vidB1234567', confidence: 0.88 }),
    mvMappingStore.saveManualOverride('song-c', { mvVideoId: 'vidC1234567', offsetMs: 1250 })
  ]);

  assert.equal(mvMappingStore.getMapping('song-a').mvVideoId, 'vidA1234567');
  assert.equal(mvMappingStore.getMapping('song-b').mvVideoId, 'vidB1234567');
  assert.equal(mvMappingStore.getMapping('song-c').offsetMs, 1250);

  // Offset binding: bound to songId + mvVideoId
  await mvMappingStore.saveManualOverride('song-offset', { mvVideoId: 'mvOld123456', offsetMs: 1500 });
  // Simulate auto mapping resolving to a DIFFERENT mvVideoId -> must NOT inherit 1500ms
  const diffAuto = await mvMappingStore.saveAutoMapping('song-offset', { mvVideoId: 'mvNew123456', confidence: 0.92 });
  assert.equal(diffAuto.offsetMs, 0);
  // Re-selecting mvOld123456 restores its 1500ms offset
  const sameAuto = await mvMappingStore.saveAutoMapping('song-offset', { mvVideoId: 'mvOld123456', confidence: 0.92 });
  assert.equal(sameAuto.offsetMs, 1500);

  // TTL check: auto expires after 7 days, manual never expires
  const future = Date.now() + mvMappingStore.AUTO_TTL_MS + 1000;
  assert.equal(mvMappingStore.getMapping('song-a', future).expired, true);
  assert.equal(mvMappingStore.getMapping('song-c', future).expired, false);

  // Manual mapping hitting error 100 -> marked unavailable: true, NOT deleted
  await mvMappingStore.invalidateMapping('song-c', { reason: 'error_100' });
  const invalidatedManual = mvMappingStore.getMapping('song-c');
  assert.equal(invalidatedManual.userOverride, true);
  assert.equal(invalidatedManual.unavailable, true);
  assert.equal(invalidatedManual.mvVideoId, 'vidC1234567');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase A1: /api/ytm/mv* routes require X-Eclipse-Token and persist override/invalidate', async () => {
  const dir = makeTempDir();
  const port = await startServer(0, { userDataDir: dir });
  const token = getServerToken();

  try {
    const unauthGet = await httpRequest(port, 'GET', '/api/ytm/mv?songId=s1&title=Test&artist=Artist');
    assert.equal(unauthGet.status, 403);

    const unauthOverride = await httpRequest(port, 'POST', '/api/ytm/mv/override', {
      body: { songId: 's1', mvVideoId: 'abc12345678', offsetMs: 500 }
    });
    assert.equal(unauthOverride.status, 403);

    const unauthInvalidate = await httpRequest(port, 'POST', '/api/ytm/mv/invalidate', {
      body: { songId: 's1' }
    });
    assert.equal(unauthInvalidate.status, 403);

    const authOverride = await httpRequest(port, 'POST', '/api/ytm/mv/override', {
      headers: { 'X-Eclipse-Token': token },
      body: { songId: 's1', mvVideoId: 'abc12345678', offsetMs: 750 }
    });
    assert.equal(authOverride.status, 200);
    assert.equal(authOverride.json.success, true);
    assert.equal(authOverride.json.mapping.offsetMs, 750);

    const authGet = await httpRequest(port, 'GET', '/api/ytm/mv?songId=s1&title=Test&artist=Artist', {
      headers: { 'X-Eclipse-Token': token }
    });
    assert.equal(authGet.status, 200);
    assert.equal(authGet.json.found, true);
    assert.equal(authGet.json.videoId, 'abc12345678');
    assert.equal(authGet.json.offsetMs, 750);
    assert.equal(authGet.json.source, 'manual');

    const authInvalidate = await httpRequest(port, 'POST', '/api/ytm/mv/invalidate', {
      headers: { 'X-Eclipse-Token': token },
      body: { songId: 's1', reason: 'error_100' }
    });
    assert.equal(authInvalidate.status, 200);
    assert.equal(authInvalidate.json.mapping.unavailable, true);

    // Arbitrary iframe URL must be rejected by /api/ytm/mv/override
    const badOverride = await httpRequest(port, 'POST', '/api/ytm/mv/override', {
      headers: { 'X-Eclipse-Token': token },
      body: { songId: 's1', mvVideoId: 'https://evil.example/embed/abc12345678' }
    });
    assert.equal(badOverride.status, 400);
  } finally {
    await stopServer();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase MV-A1: YouTube Data API exact match, search.list + videos.list params, and cache hit', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  ytmMv.clearCache();

  const calls = [];
  const mockFetch = async (reqUrl) => {
    calls.push(reqUrl);
    const u = new URL(reqUrl);
    if (u.pathname.endsWith('/search')) {
      assert.equal(u.searchParams.get('type'), 'video');
      assert.equal(u.searchParams.get('videoEmbeddable'), 'true');
      assert.equal(u.searchParams.get('videoSyndicated'), 'true');
      assert.equal(u.searchParams.get('videoCategoryId'), '10');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{ id: { videoId: 'dQw4w9WgXcQ' } }]
        })
      };
    }
    if (u.pathname.endsWith('/videos')) {
      assert.equal(u.searchParams.get('part'), 'snippet,contentDetails,status');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            id: 'dQw4w9WgXcQ',
            snippet: {
              title: 'Never Gonna Give You Up (Official Music Video)',
              channelTitle: 'Rick Astley Official',
              thumbnails: { high: { url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' } }
            },
            contentDetails: { duration: 'PT3M33S' },
            status: { embeddable: true, privacyStatus: 'public', uploadStatus: 'processed' }
          }]
        })
      };
    }
    throw new Error(`Unexpected URL: ${reqUrl}`);
  };

  const res1 = await ytmMv.resolveMusicVideo({
    songId: 'yt-api-exact-1',
    title: 'Never Gonna Give You Up',
    artist: 'Rick Astley',
    durationSec: 213,
    apiKey: 'TEST_SECRET_KEY_12345',
    fetch: mockFetch
  });

  assert.equal(res1.found, true);
  assert.equal(res1.videoId, 'dQw4w9WgXcQ');
  assert.ok(res1.confidence >= ytmMv.CONFIDENCE_THRESHOLD);
  assert.equal(calls.length, 2);

  // Second call with different songId but same normalized track + region/language hits discovery cache (0 new API calls)
  const res2 = await ytmMv.resolveMusicVideo({
    songId: 'yt-api-exact-2',
    title: 'Never Gonna Give You Up',
    artist: 'Rick Astley',
    durationSec: 213,
    apiKey: 'TEST_SECRET_KEY_12345',
    fetch: mockFetch
  });

  assert.equal(res2.found, true);
  assert.equal(res2.videoId, 'dQw4w9WgXcQ');
  assert.equal(res2.cached, true);
  assert.equal(calls.length, 2);

  ytmMv.clearCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase MV-A1: in-flight deduplication shares single API lookup', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  ytmMv.clearCache();

  let searchCount = 0;
  const mockFetch = async (reqUrl) => {
    const u = new URL(reqUrl);
    if (u.pathname.endsWith('/search')) {
      searchCount++;
      await new Promise((r) => setTimeout(r, 25));
      return {
        ok: true,
        status: 200,
        json: async () => ({ items: [{ id: { videoId: 'dedup123456' } }] })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [{
          id: 'dedup123456',
          snippet: { title: 'Blinding Lights (Official Video)', channelTitle: 'The Weeknd Official' },
          contentDetails: { duration: 'PT3M20S' },
          status: { embeddable: true, privacyStatus: 'public' }
        }]
      })
    };
  };

  const [a, b] = await Promise.all([
    ytmMv.resolveMusicVideo({ songId: 'dedup-a', title: 'Blinding Lights', artist: 'The Weeknd', durationSec: 200, apiKey: 'KEY_DEDUP', fetch: mockFetch }),
    ytmMv.resolveMusicVideo({ songId: 'dedup-b', title: 'Blinding Lights', artist: 'The Weeknd', durationSec: 200, apiKey: 'KEY_DEDUP', fetch: mockFetch })
  ]);

  assert.equal(a.found, true);
  assert.equal(b.found, true);
  assert.equal(searchCount, 1);

  ytmMv.clearCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase MV-A1: rejects artist mismatch, negative titles, and non-embeddable/non-syndicated videos', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  ytmMv.clearCache();

  // 1. Artist mismatch (weak title-only match must NOT auto-select)
  const mismatchScore = ytmMv.scoreCandidate({
    id: 'wrongArt123',
    title: 'Midnight City (Official Music Video)',
    channelTitle: 'Completely Different Band Official',
    duration: 'PT4M03S'
  }, { title: 'Midnight City', artist: 'M83', durationSec: 243 });
  assert.ok(mismatchScore < ytmMv.CONFIDENCE_THRESHOLD, `Expected < 0.75, got ${mismatchScore}`);

  // 2. Negative titles (audio-only, lyric, cover, live, remix, short, reaction, fan edit)
  for (const negTitle of [
    'Midnight City (Audio Only)',
    'Midnight City (Lyric Video)',
    'Midnight City (Acoustic Cover)',
    'Midnight City (Live at Coachella)',
    'Midnight City (Club Remix)',
    'Midnight City #shorts',
    'Midnight City (Reaction)',
    'Midnight City (Fan Edit)'
  ]) {
    const s = ytmMv.scoreCandidate({
      id: 'neg12345678',
      title: negTitle,
      channelTitle: 'M83 Official',
      duration: 'PT4M03S'
    }, { title: 'Midnight City', artist: 'M83', durationSec: 243 });
    assert.ok(s < ytmMv.CONFIDENCE_THRESHOLD, `Expected negative title "${negTitle}" < 0.75, got ${s}`);
  }

  // 3. Non-embeddable / non-syndicated rejected in videos.list
  const mockFetchNonEmbed = async (reqUrl) => {
    const u = new URL(reqUrl);
    if (u.pathname.endsWith('/search')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            { id: { videoId: 'noEmbed1234' } },
            { id: { videoId: 'noSynd12345' } }
          ]
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            id: 'noEmbed1234',
            snippet: { title: 'Midnight City (Official Music Video)', channelTitle: 'M83 Official' },
            contentDetails: { duration: 'PT4M03S' },
            status: { embeddable: false, privacyStatus: 'public' }
          },
          {
            id: 'noSynd12345',
            snippet: { title: 'Midnight City (Official Music Video)', channelTitle: 'M83 Official' },
            contentDetails: { duration: 'PT4M03S' },
            status: { embeddable: true, syndicated: false, privacyStatus: 'public' }
          }
        ]
      })
    };
  };

  const res = await ytmMv.resolveMusicVideo({
    songId: 'non-embed-song',
    title: 'Midnight City',
    artist: 'M83',
    durationSec: 243,
    apiKey: 'KEY_NON_EMBED',
    fetch: mockFetchNonEmbed
  });
  assert.equal(res.found, false);
  assert.equal(res.reason, 'NO_EMBEDDABLE_RESULTS');

  ytmMv.clearCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase MV-A1: handles empty, 403, 429, network errors safely and redacts API key', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  const secretKey = 'AIzaSySecretTestKey99999';

  // Empty response
  ytmMv.clearCache();
  const emptyRes = await ytmMv.resolveMusicVideo({
    songId: 'err-empty',
    title: 'Unknown Track',
    artist: 'Unknown Artist',
    apiKey: secretKey,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) })
  });
  assert.equal(emptyRes.found, false);
  assert.equal(emptyRes.reason, 'NO_RESULTS');

  // 403 quota exceeded with key leaked in upstream error message
  ytmMv.clearCache();
  const res403 = await ytmMv.resolveMusicVideo({
    songId: 'err-403',
    title: 'Track 403',
    artist: 'Artist 403',
    apiKey: secretKey,
    fetch: async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: { message: `Quota exceeded for key=${secretKey}` } })
    })
  });
  assert.equal(res403.found, false);
  assert.equal(res403.reason, 'QUOTA_EXCEEDED');
  assert.equal(res403.status, 403);
  assert.ok(!JSON.stringify(res403).includes(secretKey), 'API key must be redacted from 403 error');

  // 429 rate limit
  ytmMv.clearCache();
  const res429 = await ytmMv.resolveMusicVideo({
    songId: 'err-429',
    title: 'Track 429',
    artist: 'Artist 429',
    apiKey: secretKey,
    fetch: async () => ({
      ok: false,
      status: 429,
      json: async () => ({ error: { message: 'Too many requests' } })
    })
  });
  assert.equal(res429.found, false);
  assert.equal(res429.reason, 'QUOTA_EXCEEDED');
  assert.equal(res429.status, 429);

  // Network failure with key in URL/message
  ytmMv.clearCache();
  const resNet = await ytmMv.resolveMusicVideo({
    songId: 'err-net',
    title: 'Track Net',
    artist: 'Artist Net',
    apiKey: secretKey,
    fetch: async (u) => { throw new Error(`ECONNREFUSED ${u}`); }
  });
  assert.equal(resNet.found, false);
  assert.equal(resNet.reason, 'API_ERROR');
  assert.ok(!JSON.stringify(resNet).includes(secretKey), 'API key must be redacted from network error');

  // Manual override wins over automatic search without calling fetch
  let fetchCalled = false;
  await mvMappingStore.saveManualOverride('err-net', { mvVideoId: 'manual12345', offsetMs: 300 });
  const manualRes = await ytmMv.resolveMusicVideo({
    songId: 'err-net',
    title: 'Track Net',
    artist: 'Artist Net',
    apiKey: secretKey,
    fetch: async () => { fetchCalled = true; throw new Error('should not be called'); }
  });
  assert.equal(manualRes.found, true);
  assert.equal(manualRes.videoId, 'manual12345');
  assert.equal(manualRes.source, 'manual');
  assert.equal(fetchCalled, false);

  ytmMv.clearCache();
  fs.rmSync(dir, { recursive: true, force: true });
});
