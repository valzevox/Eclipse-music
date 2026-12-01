// test/ytm-summary-first.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { YtmLibraryService } = require('../src/server/ytm-library-service');

function createMockAccountManager(initialAccount = { id: 'acc-1', authUser: '0', cookie: 'SAPISID=abc;' }) {
  let active = initialAccount;
  return {
    getRawActiveAccount: () => active,
    getActiveAccount: () => active,
    setActiveAccount: (acc) => { active = acc; },
    buildInnertubeHeaders: (acc) => ({
      'Content-Type': 'application/json',
      Cookie: acc.cookie || '',
      Authorization: 'SAPISIDHASH 123_abc',
      'X-Goog-AuthUser': acc.authUser || '0'
    })
  };
}

function makePlaylistPage(items, continuation = null) {
  const contents = items.map((pl) => ({
    musicTwoRowItemRenderer: {
      title: { runs: [{ text: pl.name }] },
      navigationEndpoint: { browseEndpoint: { browseId: pl.id } },
      thumbnailRenderer: {
        musicThumbnailRenderer: {
          thumbnail: { thumbnails: [{ url: pl.cover || 'https://example.com/pl.jpg' }] }
        }
      }
    }
  }));
  if (continuation) {
    contents.push({
      continuationItemRenderer: {
        continuationEndpoint: { continuationCommand: { token: continuation } }
      }
    });
  }
  return {
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{ gridRenderer: { items: contents } }] } } } }]
      }
    }
  };
}

function makeTrackPage(tracks, continuation = null) {
  const contents = tracks.map((t) => ({
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId: t.id },
      flexColumns: [
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: t.title || 'Track' }] } } },
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: t.artist || 'Artist' }] } } }
      ],
      thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://example.com/t.jpg' }] } } }
    }
  }));
  const section = { musicPlaylistShelfRenderer: { contents } };
  if (continuation) {
    section.musicPlaylistShelfRenderer.continuations = [{ nextContinuationData: { continuation } }];
  }
  return {
    contents: {
      twoColumnBrowseResultsRenderer: {
        secondaryContents: { sectionListRenderer: { contents: [section] } }
      }
    }
  };
}

test('A: Summary-only fetchLikedPlaylists & fetchFullLibrary do not call fetchTracksPaginated for playlists', async () => {
  const am = createMockAccountManager();
  const browseCalls = [];
  const svc = new YtmLibraryService(am, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      browseCalls.push(body.browseId || body.continuation);
      if (body.browseId === 'FEmusic_liked_playlists') {
        return {
          ok: true,
          status: 200,
          json: async () => makePlaylistPage([
            { id: 'VLPL1', name: 'Playlist 1' },
            { id: 'VLPL2', name: 'Playlist 2' }
          ])
        };
      }
      return { ok: true, status: 200, json: async () => makeTrackPage([]) };
    }
  });

  let paginatedCalled = false;
  const origPaginated = svc.fetchTracksPaginated.bind(svc);
  svc.fetchTracksPaginated = async (browseId, opts) => {
    if (String(browseId).startsWith('VLPL') || String(browseId).startsWith('PL')) {
      paginatedCalled = true;
    }
    return origPaginated(browseId, opts);
  };

  const plRes = await svc.fetchLikedPlaylists();
  assert.equal(plRes.success, true);
  assert.equal(plRes.playlists.length, 2);
  assert.equal(plRes.playlists[0].tracksHydrated, false);
  assert.equal(plRes.playlists[0].tracks, undefined);
  assert.equal(paginatedCalled, false);

  const fullRes = await svc.fetchFullLibrary({ doLikes: false, doAlbums: false, doPlaylists: true });
  assert.equal(fullRes.success, true);
  assert.equal(fullRes.playlists.length, 2);
  assert.equal(fullRes.playlists[0].tracksHydrated, false);
  assert.equal(paginatedCalled, false);
});

test('B: Details pagination (page 1 + continuation + complete:true + dedupe + repeated token guard)', async () => {
  const am = createMockAccountManager();
  const svc = new YtmLibraryService(am, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.browseId === 'VLPL123') {
        return {
          ok: true,
          status: 200,
          json: async () => makeTrackPage([
            { id: 'v1', title: 'One' },
            { id: 'v1', title: 'One Dup' },
            { id: 'v2', title: 'Two' }
          ], 'tok-page-2')
        };
      }
      if (body.continuation === 'tok-page-2') {
        return {
          ok: true,
          status: 200,
          json: async () => makeTrackPage([
            { id: 'v3', title: 'Three' }
          ], 'tok-page-2')
        };
      }
      throw new Error('Unexpected browse call');
    }
  });

  const p1 = await svc.fetchPlaylistTracksPage('PL123', { expectedAccountId: 'acc-1', requestId: 'req-p1' });
  assert.equal(p1.success, true);
  assert.equal(p1.tracks.length, 2);
  assert.equal(p1.nextContinuationToken, 'tok-page-2');
  assert.equal(p1.complete, false);
  assert.equal(p1.pagesFetched, 1);

  const p2 = await svc.fetchPlaylistTracksPage('PL123', {
    expectedAccountId: 'acc-1',
    continuationToken: p1.nextContinuationToken,
    requestId: 'req-p2'
  });
  assert.equal(p2.success, true);
  assert.equal(p2.tracks.length, 1);
  assert.equal(p2.nextContinuationToken, null);
  assert.equal(p2.complete, true);
});

test('C: Cancellation (abort, account switch, stale response)', async () => {
  const am = createMockAccountManager({ id: 'acc-1', authUser: '0', cookie: 'SAPISID=1;' });
  const svc = new YtmLibraryService(am, {
    fetchImpl: async (_url, init) => {
      if (init.signal && init.signal.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      am.setActiveAccount({ id: 'acc-2', authUser: '1', cookie: 'SAPISID=2;' });
      return { ok: true, status: 200, json: async () => makeTrackPage([{ id: 'v1' }]) };
    }
  });

  const switchRes = await svc.fetchPlaylistTracksPage('PL123', { expectedAccountId: 'acc-1', requestId: 'req-switch' });
  assert.equal(switchRes.success, false);
  assert.equal(switchRes.errorCode, 'ACCOUNT_MISMATCH');
  assert.equal(svc.activeControllers.has('req-switch'), false);

  const ac = new AbortController();
  ac.abort();
  const abortRes = await svc.fetchPlaylistTracksPage('PL123', { expectedAccountId: 'acc-2', signal: ac.signal, requestId: 'req-abort' });
  assert.equal(abortRes.success, false);
  assert.equal(abortRes.errorCode, 'ABORTED');
  assert.equal(svc.activeControllers.has('req-abort'), false);
});

test('E: Account isolation (requestId cancellation does not cancel unrelated requests)', async () => {
  const am = createMockAccountManager({ id: 'acc-1', authUser: '0', cookie: 'SAPISID=1;' });
  const svc = new YtmLibraryService(am, {
    fetchImpl: async (_url, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve({ ok: true, status: 200, json: async () => makeTrackPage([{ id: 'v1' }]) });
      }, 25);
      if (init.signal) {
        init.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }
    })
  });

  const pA = svc.fetchPlaylistTracksPage('PL_A', { expectedAccountId: 'acc-1', requestId: 'req-A' });
  const pB = svc.fetchPlaylistTracksPage('PL_B', { expectedAccountId: 'acc-1', requestId: 'req-B' });
  assert.equal(svc.cancelRequest('req-A'), true);

  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.success, false);
  assert.equal(resA.errorCode, 'ABORTED');
  assert.equal(resB.success, true);
  assert.equal(resB.tracks.length, 1);
});

test('F: Public album (anonymous WEB_REMIX, 403 -> ANDROID_VR fallback, abort no-fallback, zero auth headers)', async () => {
  const am = createMockAccountManager({ id: 'acc-1', authUser: '0', cookie: 'SAPISID=secret;' });
  const seenHeaders = [];
  let mode = 'web_ok';

  const svc = new YtmLibraryService(am, {
    fetchImpl: async (url, init) => {
      seenHeaders.push(init.headers);
      if (init.signal && init.signal.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (mode === 'web_ok') {
        return { ok: true, status: 200, json: async () => makeTrackPage([{ id: 'audio-1', title: 'Song 1' }]) };
      }
      if (mode === 'web_403_vr_ok') {
        if (url.includes('music.youtube.com')) {
          return { ok: false, status: 403, headers: { get: () => null } };
        }
        return { ok: true, status: 200, json: async () => makeTrackPage([{ id: 'audio-vr-1', title: 'VR Song' }]) };
      }
      if (mode === 'both_fail') {
        return { ok: false, status: 403, headers: { get: () => null } };
      }
      throw new Error('Unknown mode');
    }
  });

  const okRes = await svc.fetchPublicAlbum('MPREb_123');
  assert.equal(okRes.success, true);
  assert.equal(okRes.source, 'WEB_REMIX');
  assert.equal(okRes.fallbackUsed, false);
  assert.equal(seenHeaders[0].Cookie, undefined);
  assert.equal(seenHeaders[0].Authorization, undefined);

  mode = 'web_403_vr_ok';
  const fbRes = await svc.fetchPublicAlbum('MPREb_123');
  assert.equal(fbRes.success, true);
  assert.equal(fbRes.source, 'ANDROID_VR');
  assert.equal(fbRes.fallbackUsed, true);
  assert.equal(fbRes.tracks[0].id, 'audio-vr-1');

  mode = 'both_fail';
  const failRes = await svc.fetchPublicAlbum('MPREb_123');
  assert.equal(failRes.success, false);
  assert.equal(failRes.failed, true);
  assert.equal(failRes.tracks.length, 0);

  const ac = new AbortController();
  ac.abort();
  const callsBeforeAbort = seenHeaders.length;
  const abortRes = await svc.fetchPublicAlbum('MPREb_123', { signal: ac.signal });
  assert.equal(abortRes.success, false);
  assert.equal(abortRes.errorCode, 'ABORTED');
  assert.equal(abortRes.fallbackUsed, false);
  assert.equal(seenHeaders.length, callsBeforeAbort + 1);
});

test('D: includePlaylistTracks:true hydrates playlist tracks while default stays summary-only', async () => {
  const svc = new YtmLibraryService(createMockAccountManager());
  const paginatedCalls = [];
  svc._postBrowse = async () => makePlaylistPage([{ id: 'VLPL_1', name: 'Playlist 1' }]);
  svc.fetchTracksPaginated = async (browseId) => {
    paginatedCalls.push(browseId);
    return {
      success: true,
      tracks: [{ id: 't1', title: 'Track 1', artist: 'Artist 1' }],
      complete: true,
      failed: false,
      errorCode: null,
      pagesFetched: 1,
      continuationRemaining: false
    };
  };

  const summaryRes = await svc.fetchFullLibrary({ doLikes: false, doAlbums: false });
  assert.equal(summaryRes.success, true, JSON.stringify(summaryRes));
  assert.equal(paginatedCalls.length, 0);
  assert.equal(summaryRes.playlists[0].tracksHydrated, false);

  const fullRes = await svc.fetchFullLibrary({ doLikes: false, doAlbums: false, includePlaylistTracks: true });
  assert.equal(fullRes.success, true);
  assert.deepEqual(paginatedCalls, ['VLPL_1']);
  assert.equal(fullRes.playlists[0].tracksHydrated, true);
  assert.equal(fullRes.playlists[0].tracks.length, 1);
  assert.equal(fullRes.playlists[0].tracks[0].id, 't1');
});

test('G: Syntax check for server.js, main.js, preload.js', () => {
  const { execSync } = require('node:child_process');
  execSync('node --check src/server/ytm-library-service.js', { stdio: 'inherit' });
  execSync('node --check src/server/server.js', { stdio: 'inherit' });
  execSync('node --check src/main/main.js', { stdio: 'inherit' });
  execSync('node --check src/main/preload.js', { stdio: 'inherit' });
});

test('H: HTTP server integration tests A-E (res.on close abort guard & ANDROID_VR album_queue fixture)', async () => {
  const http = require('node:http');
  const { startServer, stopServer, getServerToken } = require('../src/server/server');

  const origPostBrowse = YtmLibraryService.prototype._postBrowse;
  const origFetchPage = YtmLibraryService.prototype.fetchPlaylistTracksPage;
  const origFetchAlbum = YtmLibraryService.prototype.fetchPublicAlbum;

  let serverStarted = false;
  let upstreamAbortCount = 0;
  let lastSignalAborted = false;
  let delayMs = 0;

  try {
    YtmLibraryService.prototype.fetchPlaylistTracksPage = async function (playlistId, opts = {}) {
    const sig = opts.signal;
    if (sig) {
      sig.addEventListener('abort', () => {
        upstreamAbortCount++;
        lastSignalAborted = true;
      }, { once: true });
    }
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        if (sig) {
          sig.addEventListener('abort', () => {
            clearTimeout(t);
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' }));
          }, { once: true });
        }
      });
    }
    return {
      success: true,
      tracks: [{ id: 'trk_1', title: 'Page Track', artist: 'Artist' }],
      nextContinuationToken: null,
      complete: true,
      pagesFetched: 1,
      failed: false,
      errorCode: null
    };
  };

  const origFetch = globalThis.fetch;
  YtmLibraryService.prototype._postBrowse = async function (headers, browseId, cont, signal) {
    if (signal) {
      signal.addEventListener('abort', () => {
        upstreamAbortCount++;
        lastSignalAborted = true;
      }, { once: true });
    }
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, delayMs);
        if (signal) {
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' }));
          }, { once: true });
        }
      });
    }
    const err = new Error('HTTP 403');
    err.httpStatus = 403;
    throw err;
  };

  const mockFetch = async (url, init = {}) => {
    if (String(url).includes('youtubei/v1/browse') && init.body && String(init.body).includes('ANDROID_VR')) {
      if (init.signal) {
        init.signal.addEventListener('abort', () => {
          upstreamAbortCount++;
          lastSignalAborted = true;
        }, { once: true });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          contents: {
            singleColumnBrowseResultsRenderer: {
              tabs: [{
                tabRenderer: {
                  content: {
                    sectionListRenderer: {
                      contents: [{
                        musicShelfRenderer: {
                          contents: [{
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'mv_video_99' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [{
                                        text: 'VR Album Song',
                                        navigationEndpoint: { watchEndpoint: { videoId: 'audio_track_99' } }
                                      }]
                                    }
                                  }
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'VR Artist' }, { text: ' • ' }, { text: '3:45' }] }
                                  }
                                }
                              ],
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/vr-thumb.jpg', width: 544, height: 544 }] }
                                }
                              }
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
        })
      };
    }
    return origFetch(url, init);
  };
  YtmLibraryService.prototype.fetchPublicAlbum = async function (albumId, opts = {}) {
    const prevFetchImpl = this.fetchImpl;
    this.fetchImpl = mockFetch;
    try {
      return await origFetchAlbum.call(this, albumId, opts);
    } catch (err) {
    console.error('H_ERR:', err);
    throw err;
  } finally {
      this.fetchImpl = prevFetchImpl;
    }
  };

    const port = await startServer(0);
    serverStarted = true;
    const token = getServerToken();
    const baseUrl = `http://127.0.0.1:${port}`;

    // A: POST /api/ytm/playlist-tracks-page normal -> 200, upstream not aborted
    upstreamAbortCount = 0;
    const resA = await fetch(`${baseUrl}/api/ytm/playlist-tracks-page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Eclipse-Token': token },
      body: JSON.stringify({ playlistId: 'VLPL_1' })
    });
    assert.equal(resA.status, 200);
    const jsonA = await resA.json();
    assert.equal(jsonA.success, true);
    assert.equal(upstreamAbortCount, 0);

    // B: GET /api/ytm/public-album?albumId=... normal -> 200, upstream not aborted + ANDROID_VR fixture check
    upstreamAbortCount = 0;
    const resB = await fetch(`${baseUrl}/api/ytm/public-album?albumId=MPREb_VR`, {
      headers: { 'X-Eclipse-Token': token }
    });
    assert.equal(resB.status, 200);
    const jsonB = await resB.json();
    assert.equal(jsonB.success, true);
    assert.equal(jsonB.source, 'ANDROID_VR');
    assert.equal(upstreamAbortCount, 0);
    assert.equal(jsonB.tracks.length, 1);
    assert.equal(jsonB.tracks[0].title, 'VR Album Song');
    assert.equal(jsonB.tracks[0].artist, 'VR Artist');
    assert.equal(jsonB.tracks[0].duration, 225);
    assert.equal(jsonB.tracks[0].thumbnail, 'https://lh3.googleusercontent.com/vr-thumb.jpg');
    assert.equal(jsonB.tracks[0].id, 'mv_video_99');

    // C: POST /api/ytm/public-album normal -> 200, upstream not aborted
    upstreamAbortCount = 0;
    const resC = await fetch(`${baseUrl}/api/ytm/public-album`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Eclipse-Token': token },
      body: JSON.stringify({ albumId: 'MPREb_VR' })
    });
    assert.equal(resC.status, 200);
    const jsonC = await resC.json();
    assert.equal(jsonC.success, true);
    assert.equal(upstreamAbortCount, 0);

    // D: Client aborts mid-flight -> upstream AbortSignal aborts
    delayMs = 500;
    lastSignalAborted = false;
    await new Promise((resolve) => {
      const req = http.request(`${baseUrl}/api/ytm/playlist-tracks-page`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Eclipse-Token': token }
      }, () => {});
      req.on('error', () => {});
      req.write(JSON.stringify({ playlistId: 'VLPL_ABORT' }));
      req.end();
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 60);
      }, 40);
    });
    assert.equal(lastSignalAborted, true);

    // E: Subsequent request after client abort succeeds normally
    delayMs = 0;
    upstreamAbortCount = 0;
    const resE = await fetch(`${baseUrl}/api/ytm/playlist-tracks-page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Eclipse-Token': token },
      body: JSON.stringify({ playlistId: 'VLPL_AFTER' })
    });
    assert.equal(resE.status, 200);
    const jsonE = await resE.json();
    assert.equal(jsonE.success, true);
    assert.equal(upstreamAbortCount, 0);
  } catch (err) {
    console.error('H_ERR:', err);
    throw err;
  } finally {
    YtmLibraryService.prototype._postBrowse = origPostBrowse;
    YtmLibraryService.prototype.fetchPlaylistTracksPage = origFetchPage;
    YtmLibraryService.prototype.fetchPublicAlbum = origFetchAlbum;
    if (serverStarted) {
      await stopServer();
    }
  }
});

test('I: ANDROID_VR album_queue normalizes MV IDs to Audio IDs with count/title/queue-type guards', async () => {
  const makeBrowseFixture = (tracks) => ({
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            content: {
              sectionListRenderer: {
                contents: [{
                  musicShelfRenderer: {
                    contents: tracks.map((t) => ({
                      musicResponsiveListItemRenderer: {
                        playlistItemData: { videoId: t.id },
                        navigationEndpoint: {
                          watchEndpoint: { playlistId: 'OLAK5uy_test_album_123' }
                        },
                        flexColumns: [
                          {
                            musicResponsiveListItemFlexColumnRenderer: {
                              text: { runs: [{ text: t.title }] }
                            }
                          },
                          {
                            musicResponsiveListItemFlexColumnRenderer: {
                              text: { runs: [{ text: t.artist }, { text: t.durationText }] }
                            }
                          }
                        ]
                      }
                    }))
                  }
                }]
              }
            }
          }
        }]
      }
    }
  });

  const makeNextFixture = (queueTitle, items) => ({
    contents: {
      singleColumnWatchNextResults: {
        playlist: {
          playlist: {
            title: queueTitle,
            contents: items.map((item) => ({
              playlistPanelVideoRenderer: {
                videoId: item.id,
                title: { runs: [{ text: item.title }] },
                lengthText: { runs: [{ text: item.durationText }] }
              }
            }))
          }
        }
      }
    }
  });

  // 1. Happy path: MV ID -> Audio ID + audio duration update
  {
    let nextReqHeaders = null;
    let nextReqBody = null;
    const svc = new YtmLibraryService(null, {
      fetchImpl: async (url, init = {}) => {
        if (String(url).includes('/youtubei/v1/next')) {
          nextReqHeaders = init.headers || {};
          nextReqBody = JSON.parse(init.body || '{}');
          return {
            ok: true,
            status: 200,
            json: async () => makeNextFixture('Album - Test Album', [
              { id: 'audio_1', title: 'Track One', durationText: '3:45' },
              { id: 'audio_2', title: 'Track Two', durationText: '4:10' }
            ])
          };
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }
    });
    svc._postBrowse = async () => makeBrowseFixture([
      { id: 'mv_1', title: 'Track One', artist: 'Artist A', durationText: '4:05' },
      { id: 'mv_2', title: 'Track Two', artist: 'Artist A', durationText: '4:10' }
    ]);

    const res = await svc.fetchPublicAlbum('MPREb_HAPPY');
    assert.equal(res.success, true);
    assert.equal(nextReqBody.playlistId, 'OLAK5uy_test_album_123');
    assert.equal(nextReqBody.context.client.clientName, 'ANDROID_VR');
    assert.equal(nextReqHeaders.Cookie, undefined);
    assert.equal(nextReqHeaders.Authorization, undefined);
    assert.equal(res.tracks[0].id, 'audio_1');
    assert.equal(res.tracks[0].duration, 225);
    assert.equal(res.tracks[1].id, 'audio_2');
    assert.equal(res.tracks[1].duration, 250);
  }

  // 2. Title mismatch keeps original ID
  {
    const svc = new YtmLibraryService(null, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => makeNextFixture('Album - Test Album', [
          { id: 'audio_1', title: 'Different Title', durationText: '3:45' }
        ])
      })
    });
    svc._postBrowse = async () => makeBrowseFixture([
      { id: 'mv_1', title: 'Track One', artist: 'Artist A', durationText: '4:05' }
    ]);

    const res = await svc.fetchPublicAlbum('MPREb_TITLE_MISMATCH');
    assert.equal(res.success, true);
    assert.equal(res.tracks[0].id, 'mv_1');
    assert.equal(res.tracks[0].duration, 245);
  }

  // 3. Count mismatch skips mapping
  {
    const svc = new YtmLibraryService(null, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => makeNextFixture('Album - Test Album', [
          { id: 'audio_1', title: 'Track One', durationText: '3:45' }
        ])
      })
    });
    svc._postBrowse = async () => makeBrowseFixture([
      { id: 'mv_1', title: 'Track One', artist: 'Artist A', durationText: '4:05' },
      { id: 'mv_2', title: 'Track Two', artist: 'Artist A', durationText: '4:10' }
    ]);

    const res = await svc.fetchPublicAlbum('MPREb_COUNT_MISMATCH');
    assert.equal(res.success, true);
    assert.equal(res.tracks[0].id, 'mv_1');
    assert.equal(res.tracks[1].id, 'mv_2');
  }

  // 4. Non-album queue skips mapping
  {
    const svc = new YtmLibraryService(null, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => makeNextFixture('Song - Top Songs', [
          { id: 'audio_1', title: 'Track One', durationText: '3:45' }
        ])
      })
    });
    svc._postBrowse = async () => makeBrowseFixture([
      { id: 'mv_1', title: 'Track One', artist: 'Artist A', durationText: '4:05' }
    ]);

    const res = await svc.fetchPublicAlbum('MPREb_NON_ALBUM');
    assert.equal(res.success, true);
    assert.equal(res.tracks[0].id, 'mv_1');
  }
});
