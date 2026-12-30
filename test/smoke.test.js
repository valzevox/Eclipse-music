'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');

const { startServer, stopServer, getServerToken, streamUrlCache, fetchCanvasForTrack, handleStreamInfo, fetchYoutubePlaylistDirect } = require('../src/server/server');

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

test('startServer resolves the real bound port (regression)', async () => {
  const port = await startServer(0);
  try {
    assert.ok(Number.isInteger(port) && port > 0, `expected a real port, got ${port}`);
    assert.ok(port <= 65535);
  } finally {
    await stopServer();
  }
});

test('server responds and rejects untrusted routes', async () => {
  const port = await startServer(0);
  try {
    const missing = await request(port, '/');
    assert.strictEqual(missing.statusCode, 404);

    const guarded = await request(port, '/api/tools-status');
    assert.strictEqual(guarded.statusCode, 403, 'token-protected route must reject requests without a token');

    const authorized = await request(port, '/api/tools-status', { 'x-eclipse-token': getServerToken() });
    assert.strictEqual(authorized.statusCode, 200);
    assert.doesNotThrow(() => JSON.parse(authorized.body));
  } finally {
    await stopServer();
  }
});

test('requests with a foreign Origin are rejected', async () => {
  const port = await startServer(0);
  try {
    const res = await request(port, '/', { origin: 'https://evil.example.com' });
    assert.strictEqual(res.statusCode, 403);
  } finally {
    await stopServer();
  }
});

test('removed legacy external account routes return 404 and /api/spotify-import returns 410', async () => {
  const port = await startServer(0);
  try {
    const headers = { 'x-eclipse-token': getServerToken() };
    for (const route of [
      '/api/spotify-auth-start?clientId=' + 'a'.repeat(32),
      '/api/spotify-callback?state=abc&code=123',
      '/api/spotify-status',
      '/api/spotify-library?likes=1',
      '/api/spotify-logout'
    ]) {
      const res = await request(port, route, headers);
      assert.strictEqual(res.statusCode, 404, route);
    }
    const deniedImport = await request(port, `/api/spotify-import?url=https://open.spotify.com/playlist/${'a'.repeat(22)}`);
    assert.strictEqual(deniedImport.statusCode, 403);
    const importRes = await request(port, `/api/spotify-import?url=https://open.spotify.com/playlist/${'a'.repeat(22)}`, headers);
    assert.strictEqual(importRes.statusCode, 410);
    assert.strictEqual(JSON.parse(importRes.body).code, 'official_oauth_required');
  } finally {
    await stopServer();
  }
});

test('renderer fetch sends the server token to protected routes', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const patchStart = source.indexOf('if (typeof window === \'undefined\' || window.__eclipseFetchPatched)');
  const patchEnd = source.indexOf('})();', patchStart) + 5;
  const renderer = { electronAPI: { serverToken: getServerToken() }, fetch: fetch.bind(globalThis) };
  vm.runInNewContext(source.slice(source.lastIndexOf('(() => {', patchStart), patchEnd), { window: renderer, Headers, URL });
  const port = await startServer(0);
  try {
    const res = await renderer.fetch(`http://127.0.0.1:${port}/api/spotify-import?url=https://open.spotify.com/playlist/${'a'.repeat(22)}`);
    assert.strictEqual(res.status, 410);
  } finally {
    await stopServer();
  }
});

test('ExternalApiClient handles restricted playlists and malformed responses', async () => {
  const { ExternalApiClient } = require('../src/main/browser-login/external-api-client');
  let mode = 'normal';
  const client = new ExternalApiClient({
    getAccessToken: async () => 'mock-token',
    maxServerRetries: 0,
    fetchImpl: async (url) => {
      const pathname = new URL(url).pathname;
      if (mode === 'malformed') {
        return { status: 200, ok: true, headers: new Headers(), json: async () => { throw new SyntaxError('Unexpected token'); } };
      }
      if (mode === '403') {
        return { status: 403, ok: false, headers: new Headers() };
      }
      if (pathname === '/v1/playlists/owned12345/items') {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          json: async () => ({ items: [{ item: { name: 'Track', artists: [{ name: 'Artist' }] } }], next: null })
        };
      }
      throw new Error(`Unexpected request: ${pathname}`);
    }
  });

  const ok = await client.getPlaylistItems('owned12345');
  assert.strictEqual(ok.items[0].title, 'Track');

  mode = '403';
  await assert.rejects(() => client.getPlaylistItems('owned12345'), (err) => err.code === 'PERMISSION_DENIED');

  mode = 'malformed';
  await assert.rejects(() => client.getPlaylistItems('owned12345'), (err) => err.code === 'UPSTREAM_ERROR');
});

test('renderer requires consent before importing a partial Spotify library', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/modules/import.js'), 'utf8');
  const start = source.indexOf('async function handleSpotifyLoginImport()');
  const end = source.indexOf('async function handleSpotifyImportAction()', start);
  assert.ok(start > 0 && end > start);
  let approved = false;
  let imported = null;
  let prompt = '';
  const ipcCalls = [];
  const context = {
    spChkLikes2: { checked: true }, spChkPlaylists2: { checked: true },
    spotifyStatus: { textContent: '', style: {}, classList: { remove() {} } },
    btnConfirmSpotifyImport: { disabled: false }, btnCancelSpotifyImport: { disabled: false },
    state: { serverPort: 1234 },
    closeSpotifyImportModal: () => {},
    showImportSpinnerToast: () => {},
    dismissImportSpinnerToast: () => {},
    showToast: () => {},
    fetch: async () => {
      throw new Error('Deleted /api/spotify-library HTTP route must never be called');
    },
    window: {
      confirm(message) { prompt = message; return approved; },
      electronAPI: {
        externalSessionGetStatus: async () => {
          ipcCalls.push('getStatus');
          return { connected: true };
        },
        externalSessionGetLikedTracks: async () => {
          ipcCalls.push('getLikedTracks');
          return { success: true, tracks: [{ title: 'Saved', artist: 'Artist A' }] };
        },
        externalSessionGetPlaylists: async () => {
          ipcCalls.push('getPlaylists');
          return { success: true, playlists: [{ id: 'pl-blocked', name: 'Blocked' }] };
        },
        externalSessionGetPlaylistItems: async ({ playlistId }) => {
          ipcCalls.push(`getPlaylistItems:${playlistId}`);
          return { success: false, error: 'HTTP 403' };
        }
      }
    },
    runSpotifyImport: async data => { imported = data; }
  };
  const handler = vm.runInNewContext(`${source.slice(start, end)}\nhandleSpotifyLoginImport`, context);
  await handler();
  assert.match(prompt, /Blocked: HTTP 403/);
  assert.strictEqual(imported, null);
  assert.strictEqual(context.btnConfirmSpotifyImport.disabled, false);
  assert.deepStrictEqual(ipcCalls, ['getStatus', 'getLikedTracks', 'getPlaylists', 'getPlaylistItems:pl-blocked']);
  approved = true;
  await handler();
  assert.strictEqual(imported.likes[0].title, 'Saved');
  assert.strictEqual(imported.skippedPlaylists[0].name, 'Blocked');
});

test('POST /api/batch-match-tracks succeeds with X-Eclipse-Token and matchExternalTracks sends token', async () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const fnStart = appSource.indexOf('async function matchExternalTracks(');
  const fnEnd = appSource.indexOf('const controller = {', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  assert.match(appSource.slice(fnStart, fnEnd), /'X-Eclipse-Token'/);

  const port = await startServer(0);
  try {
    const auth = await fetch(`http://127.0.0.1:${port}/api/batch-match-tracks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Eclipse-Token': getServerToken()
      },
      body: JSON.stringify({ tracks: [] })
    });
    assert.strictEqual(auth.status, 200);
    const data = await auth.json();
    assert.strictEqual(data.success, true);
    assert.deepStrictEqual(data.tracks, []);
  } finally {
    await stopServer();
  }
});

test('POST /api/romanize preserves Latin and normal lines unchanged', async () => {
  const port = await startServer(0);
  try {
    const inputLines = [
      'Hello world, this is a test',
      'Café résumé naïve',
      '12345 !? ()',
      ''
    ];
    const res = await fetch(`http://127.0.0.1:${port}/api/romanize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Eclipse-Token': getServerToken()
      },
      body: JSON.stringify({ texts: inputLines })
    });
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.deepStrictEqual(data.romanized, inputLines);
  } finally {
    await stopServer();
  }
});

test('fetchCanvasForTrack falls back to upgraded iTunes artwork and YouTube thumbnail', async () => {
  const origGet = https.get;
  let mode = 'artwork';
  https.get = (url, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const req = new PassThrough();
    req.destroy = () => {};
    process.nextTick(() => {
      const resp = new PassThrough();
      resp.statusCode = 200;
      callback(resp);
      if (mode === 'artwork') {
        resp.end(JSON.stringify({
          results: [{ trackName: 'Static Canvas Song', artistName: 'Test Artist', artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/bb/cc/100x100bb.jpg' }]
        }));
      } else {
        resp.end(JSON.stringify({ results: [] }));
      }
    });
    return req;
  };

  try {
    mode = 'artwork';
    const artRes = await fetchCanvasForTrack('Static Canvas Song', 'Test Artist', 'dQw4w9WgXcQ');
    assert.strictEqual(artRes.success, true);
    assert.strictEqual(artRes.isVideo, false);
    assert.strictEqual(artRes.canvasUrl, 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/bb/cc/1000x1000bb.jpg');

    mode = 'empty';
    const ytRes = await fetchCanvasForTrack('No Artwork Song', 'Test Artist', 'sABVNz31WA0');
    assert.strictEqual(ytRes.success, true);
    assert.strictEqual(ytRes.isVideo, false);
    assert.strictEqual(ytRes.canvasUrl, 'https://i.ytimg.com/vi/sABVNz31WA0/hqdefault.jpg');

    const noneRes = await fetchCanvasForTrack('No Artwork Invalid Id', 'Test Artist', 'invalid_id');
    assert.strictEqual(noneRes.success, true);
    assert.strictEqual(noneRes.isVideo, false);
    assert.strictEqual(noneRes.canvasUrl, null);
  } finally {
    https.get = origGet;
  }
});

test('handleStreamInfo clears stale streamUrlCache when forceRefresh=1', async () => {
  const cacheKey = 'dqw4w9wgxcq_medium';
  streamUrlCache.set(cacheKey, {
    timestamp: Date.now(),
    expiresAt: Date.now() + 60000,
    data: { success: true, streamUrl: 'https://stale.googlevideo.com/videoplayback' }
  });
  assert.strictEqual(streamUrlCache.has(cacheKey), true);

  const { EventEmitter } = require('node:events');
  const req = new EventEmitter();
  req.url = '/api/stream-info?id=dQw4w9WgXcQ&platform=youtube&forceRefresh=1';
  const res = new EventEmitter();
  res.writableEnded = false;
  res.writeHead = () => {};
  res.end = () => { res.writableEnded = true; };

  // timeoutSec is clamped to >=5s, so a live resolve could re-populate the key with a fresh URL.
  // Disconnecting right away isolates the forceRefresh delete from any network outcome.
  const p = handleStreamInfo(req, res, '', 'dQw4w9WgXcQ', 'youtube', '', '', 0, '', 1);
  res.emit('close');
  await p;
  assert.strictEqual(streamUrlCache.has(cacheKey), false);
});

test('fetchYoutubePlaylistDirect resolves valid 11-char YouTube tracks via InnerTube', async () => {
  const pl = await fetchYoutubePlaylistDirect('PLtwslSk3cGoQBFMKIqqEPj1Lc8505GYgm', 'youtube');
  assert.ok(pl && Array.isArray(pl.tracks) && pl.tracks.length > 0, 'expected non-empty playlist tracks');
  for (const t of pl.tracks) {
    assert.match(t.id, /^[a-zA-Z0-9_-]{11}$/);
    assert.ok(t.url.startsWith('https://www.youtube.com/watch?v='));
    assert.ok(typeof t.title === 'string' && t.title.length > 0);
    assert.ok(typeof t.artist === 'string' && t.artist.length > 0);
    assert.strictEqual(t.platform, 'youtube');
  }
});


test('fetchYoutubePlaylistDirect (mock deterministic) parses playlistVideoRenderer items accurately', async () => {
  const mockFetch = async (url) => {
    const u = String(url || '');
    if (u.includes('youtubei/v1/browse')) {
      const payload = {
        header: {
          playlistHeaderRenderer: {
            title: { simpleText: 'Mock Mix' }
          }
        },
        contents: {
          twoColumnBrowseResultsRenderer: {
            tabs: [{
              tabRenderer: {
                content: {
                  sectionListRenderer: {
                    contents: [{
                      playlistVideoListRenderer: {
                        contents: [{
                          playlistVideoRenderer: {
                            videoId: 'dQw4w9WgXcQ',
                            title: { simpleText: 'Rick Astley - Never Gonna Give You Up' },
                            shortBylineText: { runs: [{ text: 'Rick Astley' }] },
                            lengthSeconds: '213'
                          }
                        }]
                      }
                    }]
                  }
                }
              }
            }]
          }
        }
      };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify(payload),
        json: async () => payload
      };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const pl = await fetchYoutubePlaylistDirect('PLmockDeterministic01', 'youtube', {
    fetch: mockFetch,
    skipInnertube: true
  });
  assert.ok(pl && Array.isArray(pl.tracks) && pl.tracks.length === 1);
  assert.strictEqual(pl.name, 'Mock Mix');
  assert.strictEqual(pl.tracks[0].id, 'dQw4w9WgXcQ');
  assert.strictEqual(pl.tracks[0].url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.strictEqual(pl.tracks[0].platform, 'youtube');
});
