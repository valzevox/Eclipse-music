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

test('Phase MV-Direct-Server: resolveMvVideoStreams prefers H.264 avc1 MP4 and selects requested quality', async () => {
  ytmMv.clearCache();
  const sampleFormats = {
    playabilityStatus: { status: 'OK' },
    streamingData: {
      adaptiveFormats: [
        { itag: 248, url: 'https://cdn.example/vp9-1080.webm', mimeType: 'video/webm; codecs="vp9"', height: 1080, fps: 30, bitrate: 2500000, qualityLabel: '1080p' },
        { itag: 137, url: 'https://cdn.example/avc1-1080.mp4', mimeType: 'video/mp4; codecs="avc1.640028"', height: 1080, fps: 30, bitrate: 3000000, qualityLabel: '1080p' },
        { itag: 298, url: 'https://cdn.example/avc1-720-60.mp4', mimeType: 'video/mp4; codecs="avc1.4d4020"', height: 720, fps: 60, bitrate: 2200000, qualityLabel: '720p60' },
        { itag: 136, url: 'https://cdn.example/avc1-720-30.mp4', mimeType: 'video/mp4; codecs="avc1.4d401f"', height: 720, fps: 30, bitrate: 1500000, qualityLabel: '720p' },
        { itag: 135, url: 'https://cdn.example/avc1-480.mp4', mimeType: 'video/mp4; codecs="avc1.4d401e"', height: 480, fps: 30, bitrate: 800000, qualityLabel: '480p' },
        { itag: 134, url: 'https://cdn.example/avc1-360.mp4', mimeType: 'video/mp4; codecs="avc1.4d401e"', height: 360, fps: 30, bitrate: 400000, qualityLabel: '360p' }
      ],
      formats: [
        { itag: 18, url: 'https://cdn.example/muxed-360.mp4', mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', height: 360, fps: 30, bitrate: 500000, qualityLabel: '360p' }
      ]
    }
  };

  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls++;
    return { ok: true, status: 200, json: async () => sampleFormats };
  };

  // Default 720p prefers 30fps H.264 over 60fps H.264 and over VP9
  const res720 = await ytmMv.resolveMvVideoStreams('dQw4w9WgXcQ', { quality: '720p', fetch: mockFetch });
  assert.equal(res720.videoId, 'dQw4w9WgXcQ');
  assert.equal(res720.selected.itag, 136);
  assert.equal(res720.selected.height, 720);
  assert.deepEqual(res720.availableQualities, ['auto', '1080p', '720p', '480p', '360p']);
  assert.equal(fetchCalls, 1);

  // Subsequent quality switches hit 15-min cache without extra fetch
  const res1080 = await ytmMv.resolveMvVideoStreams('dQw4w9WgXcQ', { quality: '1080p', fetch: mockFetch });
  assert.equal(res1080.selected.itag, 137);
  const res480 = await ytmMv.resolveMvVideoStreams('dQw4w9WgXcQ', { quality: '480p', fetch: mockFetch });
  assert.equal(res480.selected.itag, 135);
  const res360 = await ytmMv.resolveMvVideoStreams('dQw4w9WgXcQ', { quality: '360p', fetch: mockFetch });
  assert.equal(res360.selected.itag, 134);
  const resAuto = await ytmMv.resolveMvVideoStreams('dQw4w9WgXcQ', { quality: 'auto', fetch: mockFetch });
  assert.equal(resAuto.selected.itag, 137);
  assert.equal(fetchCalls, 1);

  ytmMv.clearCache();
});

test('Phase MV-Direct-Server: fallback to VP9/WebM and muxed MP4, plus in-flight dedup and invalid videoId rejection', async () => {
  ytmMv.clearCache();

  // Invalid videoId rejected
  await assert.rejects(
    () => ytmMv.resolveMvVideoStreams('bad-id'),
    (err) => err && err.code === 'INVALID_VIDEO_ID' && err.status === 400
  );

  // VP9/WebM fallback when no H.264 avc1 exists
  let vp9Calls = 0;
  const vp9Fetch = async () => {
    vp9Calls++;
    await new Promise((r) => setTimeout(r, 15));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        playabilityStatus: { status: 'OK' },
        streamingData: {
          adaptiveFormats: [
            { itag: 247, url: 'https://cdn.example/vp9-720.webm', mimeType: 'video/webm; codecs="vp9"', height: 720, fps: 30, qualityLabel: '720p' },
            { itag: 243, url: 'https://cdn.example/vp9-360.webm', mimeType: 'video/webm; codecs="vp9"', height: 360, fps: 30, qualityLabel: '360p' }
          ]
        }
      })
    };
  };

  const [a, b] = await Promise.all([
    ytmMv.resolveMvVideoStreams('vp9Video123', { quality: '720p', fetch: vp9Fetch }),
    ytmMv.resolveMvVideoStreams('vp9Video123', { quality: '360p', fetch: vp9Fetch })
  ]);
  assert.equal(vp9Calls, 1, 'concurrent requests for same videoId must deduplicate');
  assert.equal(a.selected.itag, 247);
  assert.equal(b.selected.itag, 243);
  assert.deepEqual(a.availableQualities, ['auto', '720p', '360p']);

  // Muxed MP4 fallback when no adaptive video-only exists
  const muxedFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      playabilityStatus: { status: 'OK' },
      streamingData: {
        adaptiveFormats: [],
        formats: [
          { itag: 18, url: 'https://cdn.example/muxed-360.mp4', mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', height: 360, fps: 30, qualityLabel: '360p' }
        ]
      }
    })
  });
  const muxedRes = await ytmMv.resolveMvVideoStreams('muxedVid123', { quality: '720p', fetch: muxedFetch });
  assert.equal(muxedRes.selected.itag, 18);
  assert.deepEqual(muxedRes.availableQualities, ['auto', '360p']);

  ytmMv.clearCache();
});

test('Phase MV-Direct-Server: GET /api/ytm/mv-stream validates videoId and returns proxied streamUrl', async () => {
  const dir = makeTempDir();
  const port = await startServer(0, { userDataDir: dir });
  const token = getServerToken();

  try {
    // Missing token -> 403
    const unauth = await httpRequest(port, 'GET', '/api/ytm/mv-stream?videoId=dQw4w9WgXcQ');
    assert.equal(unauth.status, 403);

    // Invalid videoId -> 400
    const bad = await httpRequest(port, 'GET', '/api/ytm/mv-stream?videoId=invalid', {
      headers: { 'X-Eclipse-Token': token }
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.success, false);

    // Valid videoId with stubbed resolver -> 200 with /proxy?url=...
    const origResolve = ytmMv.resolveMvVideoStreams;
    ytmMv.resolveMvVideoStreams = async (vid, opts) => ({
      videoId: vid,
      selected: {
        url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=136',
        mimeType: 'video/mp4; codecs="avc1.4d401f"',
        qualityLabel: opts.quality || '720p',
        height: 720,
        itag: 136
      },
      availableQualities: ['auto', '1080p', '720p', '480p', '360p']
    });
    try {
      const ok = await httpRequest(port, 'GET', '/api/ytm/mv-stream?videoId=dQw4w9WgXcQ&quality=720p', {
        headers: { 'X-Eclipse-Token': token }
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.success, true);
      assert.equal(ok.json.videoId, 'dQw4w9WgXcQ');
      assert.equal(ok.json.streamUrl, '/proxy?url=' + encodeURIComponent('https://rr1---sn.googlevideo.com/videoplayback?itag=136') + '&token=' + encodeURIComponent(token));
      assert.equal(ok.json.qualityLabel, '720p');
      assert.deepEqual(ok.json.availableQualities, ['auto', '1080p', '720p', '480p', '360p']);
    } finally {
      ytmMv.resolveMvVideoStreams = origResolve;
    }
  } finally {
    await stopServer();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase MV-Discovery-Fix: 0.50 threshold auto-selects indie/V-Pop MV without Official Music Video label', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  ytmMv.clearCache();

  assert.equal(ytmMv.CONFIDENCE_THRESHOLD, 0.50);

  const mockInnertube = {
    music: {
      search: async () => ({
        contents: [{
          contents: [
            {
              id: 'vpopMv12345',
              title: 'Nang Tho - Hoang Dung',
              author: { name: 'Hoang Dung' },
              duration: '4:15'
            }
          ]
        }]
      })
    }
  };

  const res = await ytmMv.resolveMusicVideo({
    songId: 'vpop-song-1',
    title: 'Nang Tho',
    artist: 'Hoang Dung',
    durationSec: 255,
    innertube: mockInnertube
  });

  assert.equal(res.found, true);
  assert.equal(res.videoId, 'vpopMv12345');
  assert.ok(res.confidence >= 0.50);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase MV-Discovery-Fix: karaoke/lyric/live/remix/cover not penalized when in track.title or customQuery', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  ytmMv.clearCache();

  for (const kw of ['Karaoke', 'Lyric Video', 'Live', 'Remix', 'Cover']) {
    const sTitle = ytmMv.scoreCandidate({
      id: 'kw123456789',
      title: `Midnight City (${kw})`,
      author: { name: 'M83' },
      duration: '4:03'
    }, { title: `Midnight City ${kw}`, artist: 'M83', durationSec: 243 });
    assert.ok(sTitle >= ytmMv.CONFIDENCE_THRESHOLD, `Expected ${kw} in title >= 0.50, got ${sTitle}`);

    const sQuery = ytmMv.scoreCandidate({
      id: 'kw123456789',
      title: `Midnight City (${kw})`,
      author: { name: 'M83' },
      duration: '4:03'
    }, { title: 'Midnight City', artist: 'M83', customQuery: `Midnight City ${kw}`, durationSec: 243 });
    assert.ok(sQuery >= ytmMv.CONFIDENCE_THRESHOLD, `Expected ${kw} in customQuery >= 0.50, got ${sQuery}`);
  }

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase MV-Discovery-Fix: general yt.search fallback, query variants, customQuery, and 11-char songId fallback', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  ytmMv.clearCache();

  const queriesSeen = [];
  const mockInnertube = {
    music: {
      search: async (q) => {
        queriesSeen.push(`music:${q}`);
        return { contents: [] };
      }
    },
    search: async (q) => {
      queriesSeen.push(`web:${q}`);
      if (q.includes('karaoke')) {
        return {
          results: [{
            id: 'karaokeVid1',
            title: 'Midnight City Karaoke',
            author: { name: 'M83 Karaoke' },
            duration: '4:03'
          }]
        };
      }
      if (q === 'Midnight City M83') {
        return {
          results: [{
            id: 'webMv123456',
            title: 'Midnight City - M83 (MV)',
            author: { name: 'M83' },
            duration: '4:03'
          }]
        };
      }
      return { results: [] };
    }
  };

  // 1. General yt.search fallback with query variants
  const resWeb = await ytmMv.resolveMusicVideo({
    songId: 'web-fallback-1',
    title: 'Midnight City',
    artist: 'M83',
    durationSec: 243,
    innertube: mockInnertube
  });
  assert.equal(resWeb.found, true);
  assert.equal(resWeb.videoId, 'webMv123456');
  assert.ok(queriesSeen.some((q) => q === 'web:Midnight City M83'));

  // 2. customQuery search
  const resCustom = await ytmMv.resolveMusicVideo({
    songId: 'web-fallback-1',
    title: 'Midnight City',
    artist: 'M83',
    customQuery: 'Midnight City karaoke',
    durationSec: 243,
    innertube: mockInnertube
  });
  assert.equal(resCustom.found, true);
  assert.equal(resCustom.videoId, 'karaokeVid1');

  // 3. 11-char songId fallback when discovery finds no higher-scoring MV
  const emptyInnertube = {
    music: { search: async () => ({ contents: [] }) },
    search: async () => ({ results: [] })
  };
  const resSongIdFallback = await ytmMv.resolveMusicVideo({
    songId: 'validId1234',
    title: 'Rare Track',
    artist: 'Indie Artist',
    innertube: emptyInnertube
  });
  assert.equal(resSongIdFallback.found, true);
  assert.equal(resSongIdFallback.videoId, 'validId1234');
  assert.equal(resSongIdFallback.source, 'song_id_fallback');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Phase MV-Discovery-Fix: /api/ytm/mv passes q param as customQuery', async () => {
  const dir = makeTempDir();
  const port = await startServer(0, { userDataDir: dir });
  const token = getServerToken();

  const origResolve = ytmMv.resolveMusicVideo;
  let capturedOpts = null;
  ytmMv.resolveMusicVideo = async (opts) => {
    capturedOpts = opts;
    return { found: true, videoId: 'karaokeVid1', candidates: [] };
  };

  try {
    const res = await httpRequest(port, 'GET', '/api/ytm/mv?songId=s1&title=Test&artist=Artist&q=Test%20karaoke', {
      headers: { 'X-Eclipse-Token': token }
    });
    assert.equal(res.status, 200);
    assert.equal(capturedOpts.customQuery, 'Test karaoke');
  } finally {
    ytmMv.resolveMusicVideo = origResolve;
    await stopServer();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase MV-Discovery-Fix: resolveMvVideoStreams falls back to yt-dlp -J when InnerTube only returns 360p/720p muxed', async () => {
  ytmMv.clearCache();

  const muxedOnlyFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      playabilityStatus: { status: 'OK' },
      streamingData: {
        adaptiveFormats: [],
        formats: [
          { itag: 18, url: 'https://cdn.example/muxed-360.mp4', mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', height: 360, fps: 30, qualityLabel: '360p' },
          { itag: 22, url: 'https://cdn.example/muxed-720.mp4', mimeType: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', height: 720, fps: 30, qualityLabel: '720p' }
        ]
      }
    })
  });

  let ytDlpCalls = 0;
  const mockYtDlp = async () => {
    ytDlpCalls++;
    return {
      formats: [
        { format_id: '137', url: 'https://cdn.example/ytdlp-1080.mp4', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', height: 1080, fps: 30, vbr: 3000, format_note: '1080p' },
        { format_id: '136', url: 'https://cdn.example/ytdlp-720.mp4', ext: 'mp4', vcodec: 'avc1.4d401f', acodec: 'none', height: 720, fps: 30, vbr: 1500, format_note: '720p' },
        { format_id: '135', url: 'https://cdn.example/ytdlp-480.mp4', ext: 'mp4', vcodec: 'avc1.4d401e', acodec: 'none', height: 480, fps: 30, vbr: 800, format_note: '480p' },
        { format_id: '134', url: 'https://cdn.example/ytdlp-360.mp4', ext: 'mp4', vcodec: 'avc1.4d401e', acodec: 'none', height: 360, fps: 30, vbr: 400, format_note: '360p' }
      ]
    };
  };

  const res1080 = await ytmMv.resolveMvVideoStreams('ytdlpVid123', {
    quality: '1080p',
    fetch: muxedOnlyFetch,
    ytDlp: mockYtDlp
  });
  assert.equal(ytDlpCalls, 1);
  assert.equal(res1080.selected.itag, 137);
  assert.equal(res1080.selected.height, 1080);
  assert.deepEqual(res1080.availableQualities, ['auto', '1080p', '720p', '480p', '360p']);

  const res480 = await ytmMv.resolveMvVideoStreams('ytdlpVid123', {
    quality: '480p',
    fetch: muxedOnlyFetch,
    ytDlp: mockYtDlp
  });
  assert.equal(res480.selected.itag, 135);
  assert.equal(res480.selected.height, 480);
  assert.equal(ytDlpCalls, 1);

  ytmMv.clearCache();
});

test('P1-E: resolveMvVideoStreams forceRefresh concurrency maintains generation version guard so forceRefresh wins cache', async () => {
  ytmMv.clearCache();

  let normalFetchResolve;
  const normalFetchPromise = new Promise((resolve) => {
    normalFetchResolve = resolve;
  });

  const formatsSlow = {
    playabilityStatus: { status: 'OK' },
    streamingData: {
      adaptiveFormats: [
        { itag: 136, url: 'https://cdn.example/slow-720.mp4', mimeType: 'video/mp4; codecs="avc1.4d401f"', height: 720, fps: 30, bitrate: 1500000, qualityLabel: '720p' }
      ]
    }
  };

  const formatsFast = {
    playabilityStatus: { status: 'OK' },
    streamingData: {
      adaptiveFormats: [
        { itag: 137, url: 'https://cdn.example/fresh-1080.mp4', mimeType: 'video/mp4; codecs="avc1.640028"', height: 1080, fps: 30, bitrate: 3000000, qualityLabel: '1080p' },
        { itag: 136, url: 'https://cdn.example/fresh-720.mp4', mimeType: 'video/mp4; codecs="avc1.4d401f"', height: 720, fps: 30, bitrate: 1500000, qualityLabel: '720p' }
      ]
    }
  };

  const mockFetch = async (url) => {
    if (url.includes('slow')) {
      await normalFetchPromise;
      return { ok: true, status: 200, json: async () => formatsSlow };
    }
    return { ok: true, status: 200, json: async () => formatsFast };
  };

  // 1. Start slower normal lookup (A)
  const pSlow = ytmMv.resolveMvVideoStreams('raceVid1234', {
    quality: '720p',
    fetch: async () => mockFetch('https://example.com/slow')
  });

  // 2. Start faster forceRefresh lookup (B)
  const pFast = ytmMv.resolveMvVideoStreams('raceVid1234', {
    quality: '1080p',
    forceRefresh: true,
    fetch: async () => mockFetch('https://example.com/fresh')
  });

  // 3. Start normal lookup (C) while A is still pending -> C must NOT join A's stale promise
  const pNormalC = ytmMv.resolveMvVideoStreams('raceVid1234', {
    quality: '1080p',
    fetch: async () => mockFetch('https://example.com/fresh')
  });

  const resFast = await pFast;
  assert.equal(resFast.selected.url, 'https://cdn.example/fresh-1080.mp4');

  const resNormalC = await pNormalC;
  assert.equal(resNormalC.selected.url, 'https://cdn.example/fresh-1080.mp4');

  // Now resolve slower lookup A -> A gets fresher cached formats instead of overwriting cache
  normalFetchResolve();
  const resSlow = await pSlow;
  assert.equal(resSlow.selected.url, 'https://cdn.example/fresh-720.mp4');

  // Verify cached entry is still the fresh lookup (from forceRefresh B), NOT overwritten by slower lookup A
  const cached = await ytmMv.resolveMvVideoStreams('raceVid1234', { quality: '1080p' });
  assert.equal(cached.selected.url, 'https://cdn.example/fresh-1080.mp4');

  ytmMv.clearCache();
});
