// d:/Eclipse/eclipse-pc/test/ytm-library-integration.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const YtmAuthManager = require('../src/server/ytm-auth');
const { YtmLibraryService, buildActiveAccountHeaders } = require('../src/server/ytm-library-service');
const { WEB_REMIX_CLIENT } = require('../src/server/ytm-client-config');
const { BrowserCookieRecord, buildCookieHeader, extractSapisidCredential } = require('../src/main/browser-login/browser-cookie-record');

function makeTrackRenderer(videoId, title, artist, durationText) {
  return {
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId },
      flexColumns: [
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } },
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: artist }, { text: ' • ' }, { text: durationText || '' }] } } }
      ]
    }
  };
}

function createTempAuthManager() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-ytm-lib-test-'));
  const auth = new YtmAuthManager(tmpDir);
  return { auth, tmpDir };
}

test('P0-1 & P1-1: Extension-only login active account drives library & album fetch with real authUser, optional pageId, and centralized WEB_REMIX config', async () => {
  const { auth, tmpDir } = createTempAuthManager();
  try {
    await auth.init();
    auth.accounts = [
      {
        id: 'acc-brand-1',
        name: 'Brand Channel',
        handle: '@brand',
        cookie: 'SAPISID=yt_secret_brand_1; SID=sid1',
        authUser: 2,
        pageId: '109876543210',
        isDefault: true
      },
      {
        id: 'acc-google-2',
        name: 'Personal Account',
        handle: '@personal',
        cookie: 'SAPISID=yt_secret_personal_2; SID=sid2',
        authUser: 1,
        pageId: null,
        isDefault: false
      }
    ];

    const capturedRequests = [];
    const mockFetch = async (url, init) => {
      const parsedBody = JSON.parse(init.body);
      capturedRequests.push({ url, headers: init.headers, body: parsedBody });
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          contents: [makeTrackRenderer('vid_1', 'Track One', 'Artist A', '3:20')]
        })
      };
    };

    const lib = new YtmLibraryService(auth, { fetchImpl: mockFetch });
    const res1 = await lib.fetchTracksPaginated('PL_TEST_1');
    assert.strictEqual(res1.success, true);
    assert.strictEqual(res1.complete, true);
    assert.strictEqual(res1.accountId, 'acc-brand-1');
    assert.strictEqual(res1.tracks.length, 1);
    assert.strictEqual(res1.tracks[0].duration, 200);

    // Verify headers & WEB_REMIX config for account 1 (authUser=2, real pageId)
    assert.strictEqual(capturedRequests[0].headers['X-Goog-AuthUser'], '2');
    assert.strictEqual(capturedRequests[0].headers['X-Goog-PageId'], '109876543210');
    assert.strictEqual(capturedRequests[0].body.context.client.clientVersion, WEB_REMIX_CLIENT.clientVersion);
    assert.ok(capturedRequests[0].headers['Authorization'].startsWith('SAPISIDHASH '));

    // Ensure sanitized active account never leaks raw cookie
    const sanitized = auth.getActiveAccount();
    assert.strictEqual(sanitized.cookie, undefined);
    assert.strictEqual(JSON.stringify(res1).includes('yt_secret_brand_1'), false);

    // Switch to account 2 (authUser=1, pageId=null) -> X-Goog-PageId must be omitted
    auth.switchAccount('acc-google-2');
    const res2 = await lib.fetchTracksPaginated('PL_TEST_1');
    assert.strictEqual(res2.accountId, 'acc-google-2');
    assert.strictEqual(capturedRequests[1].headers['X-Goog-AuthUser'], '1');
    assert.strictEqual(capturedRequests[1].headers['X-Goog-PageId'], undefined);

    // Stale expectedAccountId is rejected with ACCOUNT_MISMATCH (409)
    const staleRes = await lib.fetchFullLibrary({ expectedAccountId: 'acc-brand-1' });
    assert.strictEqual(staleRes.success, false);
    assert.strictEqual(staleRes.errorCode, 'ACCOUNT_MISMATCH');
    assert.strictEqual(staleRes.httpStatus, 409);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-3: Strict YouTube cookie scope excludes .google.com and accounts.google.com', () => {
  const records = [
    new BrowserCookieRecord({ name: 'SAPISID', value: 'google_only_secret', domain: '.google.com', path: '/', secure: true }),
    new BrowserCookieRecord({ name: 'SID', value: 'accounts_sid', domain: 'accounts.google.com', path: '/', secure: true }),
    new BrowserCookieRecord({ name: 'SAPISID', value: 'yt_valid_secret', domain: '.youtube.com', path: '/', secure: true }),
    new BrowserCookieRecord({ name: 'LOGIN_INFO', value: 'yt_login', domain: '.youtube.com', path: '/', secure: true })
  ];

  const header = buildCookieHeader(records, 'music.youtube.com', '/');
  const cred = extractSapisidCredential(records, 'music.youtube.com', '/getAccountSwitcherEndpoint');

  assert.ok(cred && cred.value === 'yt_valid_secret');
  assert.ok(header.includes('SAPISID=yt_valid_secret'));
  assert.strictEqual(header.includes('google_only_secret'), false);
  assert.strictEqual(header.includes('accounts_sid'), false);

  const headers = buildActiveAccountHeaders({ cookie: header, authUser: 0, pageId: null });
  assert.ok(headers && headers['Authorization'].startsWith('SAPISIDHASH '));
});

test('P1-3: Continuation deduplicates globally across pages, continues past empty page, and flags page cap incomplete', async () => {
  const { auth, tmpDir } = createTempAuthManager();
  try {
    await auth.init();
    auth.accounts = [{ id: 'acc-1', name: 'User', cookie: 'SAPISID=secret_ok', authUser: 0, pageId: null, isDefault: true }];

    // 3 pages: page 1 has v1,v2 + token1; page 2 has 0 tracks + token2; page 3 has duplicate v2 + new v3 + no token
    let callIdx = 0;
    const pages = [
      { contents: [makeTrackRenderer('v1', 'One', 'A', '2:00'), makeTrackRenderer('v2', 'Two', 'A', '3:00')], cont: { continuationCommand: { token: 'tok_2' } } },
      { contents: [], cont: { continuationCommand: { token: 'tok_3' } } },
      { contents: [makeTrackRenderer('v2', 'Two Dup', 'A', '3:00'), makeTrackRenderer('v3', 'Three', 'B', '')] }
    ];
    const lib = new YtmLibraryService(auth, {
      maxTrackPages: 5,
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), json: async () => pages[callIdx++] })
    });

    const res = await lib.fetchTracksPaginated('VLPL_DUP_TEST');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.complete, true);
    assert.strictEqual(res.continuationRemaining, false);
    assert.strictEqual(res.pagesFetched, 3);
    assert.deepStrictEqual(res.tracks.map(t => t.id), ['v1', 'v2', 'v3']);
    assert.strictEqual(res.tracks[2].duration, null);

    // Page cap reached while continuation remains -> complete: false, continuationRemaining: true
    const capLib = new YtmLibraryService(auth, {
      maxTrackPages: 2,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          contents: [makeTrackRenderer('v_' + Math.random(), 'Song', 'A', '1:00')],
          cont: { continuationCommand: { token: 'next_' + Math.random() } }
        })
      })
    });
    const capRes = await capLib.fetchTracksPaginated('VLPL_CAP');
    assert.strictEqual(capRes.success, true);
    assert.strictEqual(capRes.complete, false);
    assert.strictEqual(capRes.continuationRemaining, true);
    assert.strictEqual(capRes.pagesFetched, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-4: HTTP 429 preserves Retry-After and cancelRequest aborts underlying fetch', async () => {
  const { auth, tmpDir } = createTempAuthManager();
  try {
    await auth.init();
    auth.accounts = [{ id: 'acc-1', name: 'User', cookie: 'SAPISID=secret_ok', authUser: 0, pageId: null, isDefault: true }];

    // HTTP 429 with Retry-After header
    const lib429 = new YtmLibraryService(auth, {
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        headers: new Map([['retry-after', '75']]),
        json: async () => ({})
      })
    });
    const res429 = await lib429.fetchFullLibrary({ doLikes: true, doPlaylists: false, doAlbums: false });
    assert.strictEqual(res429.success, false);
    assert.strictEqual(res429.httpStatus, 429);
    assert.strictEqual(res429.retryAfter, 75);

    // Real cancellation via AbortController
    let aborted = false;
    const libCancel = new YtmLibraryService(auth, {
      fetchImpl: (url, init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true;
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
    });
    const reqPromise = libCancel.fetchFullLibrary({ requestId: 'req_abort_1', doLikes: true, doPlaylists: false, doAlbums: false });
    const didCancel = libCancel.cancelRequest('req_abort_1');
    assert.strictEqual(didCancel, true);
    const cancelRes = await reqPromise;
    assert.strictEqual(aborted, true);
    assert.strictEqual(cancelRes.success, false);
    assert.strictEqual(cancelRes.errorCode, 'ABORTED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-B & P0-C: fetchFullLibrary reports partialSuccess, failedSources, and safe diagnostics without secret leaks', async () => {
  const { auth, tmpDir } = createTempAuthManager();
  try {
    await auth.init();
    auth.accounts = [
      {
        id: 'acc-p0bc',
        name: 'Test Account',
        handle: '@test',
        cookie: 'SAPISID=secret_sapisid_value; SID=secret_sid',
        authUser: 0,
        isDefault: true
      }
    ];
    const lib = new YtmLibraryService(auth, {});

    // 1. All 3 succeed
    lib.fetchLikedTracks = async () => ({ success: true, tracks: [{ id: 't1' }], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    lib.fetchLikedPlaylists = async () => ({ success: true, playlists: [{ id: 'p1' }, { id: 'p2' }], complete: true, failed: false, errorCode: null, pagesFetched: 2, continuationRemaining: false });
    lib.fetchLikedAlbums = async () => ({ success: true, albums: [{ id: 'a1' }], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    const allOk = await lib.fetchFullLibrary();
    assert.strictEqual(allOk.success, true);
    assert.strictEqual(allOk.partialSuccess, false);
    assert.deepStrictEqual(allOk.failedSources, []);
    assert.deepStrictEqual(allOk.diagnostics, {
      likes: { count: 1, pagesFetched: 1, complete: true, failed: false, errorCode: null },
      playlists: { count: 2, pagesFetched: 2, complete: true, failed: false, errorCode: null },
      albums: { count: 1, pagesFetched: 1, complete: true, failed: false, errorCode: null }
    });

    // 2. Likes ok + playlists/albums fail
    lib.fetchLikedTracks = async () => ({ success: true, tracks: [{ id: 't1' }], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    lib.fetchLikedPlaylists = async () => ({ success: false, playlists: [], complete: false, failed: true, errorCode: 'HTTP_500', pagesFetched: 0, continuationRemaining: false });
    lib.fetchLikedAlbums = async () => ({ success: false, albums: [], complete: false, failed: true, errorCode: 'HTTP_503', pagesFetched: 0, continuationRemaining: false });
    const likesOnly = await lib.fetchFullLibrary();
    assert.strictEqual(likesOnly.success, true);
    assert.strictEqual(likesOnly.partialSuccess, true);
    assert.deepStrictEqual(likesOnly.failedSources, ['playlists', 'albums']);
    assert.strictEqual(likesOnly.diagnostics.playlists.failed, true);
    assert.strictEqual(likesOnly.diagnostics.playlists.errorCode, 'HTTP_500');
    assert.strictEqual(likesOnly.diagnostics.albums.failed, true);
    assert.strictEqual(likesOnly.diagnostics.albums.errorCode, 'HTTP_503');

    // 3. Playlists ok + albums fail (doLikes: false)
    lib.fetchLikedPlaylists = async () => ({ success: true, playlists: [{ id: 'p1' }], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    lib.fetchLikedAlbums = async () => ({ success: false, albums: [], complete: false, failed: true, errorCode: 'FETCH_ERROR', pagesFetched: 0, continuationRemaining: false });
    const playlistsOkAlbumsFail = await lib.fetchFullLibrary({ doLikes: false, doPlaylists: true, doAlbums: true });
    assert.strictEqual(playlistsOkAlbumsFail.success, true);
    assert.strictEqual(playlistsOkAlbumsFail.partialSuccess, true);
    assert.deepStrictEqual(playlistsOkAlbumsFail.failedSources, ['albums']);

    // 4. Albums ok + playlists fail (doLikes: false)
    lib.fetchLikedPlaylists = async () => ({ success: false, playlists: [], complete: false, failed: true, errorCode: 'FETCH_ERROR', pagesFetched: 0, continuationRemaining: false });
    lib.fetchLikedAlbums = async () => ({ success: true, albums: [{ id: 'a1' }], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    const albumsOkPlaylistsFail = await lib.fetchFullLibrary({ doLikes: false, doPlaylists: true, doAlbums: true });
    assert.strictEqual(albumsOkPlaylistsFail.success, true);
    assert.strictEqual(albumsOkPlaylistsFail.partialSuccess, true);
    assert.deepStrictEqual(albumsOkPlaylistsFail.failedSources, ['playlists']);

    // 5. All empty
    lib.fetchLikedTracks = async () => ({ success: true, tracks: [], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    lib.fetchLikedPlaylists = async () => ({ success: true, playlists: [], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    lib.fetchLikedAlbums = async () => ({ success: true, albums: [], complete: true, failed: false, errorCode: null, pagesFetched: 1, continuationRemaining: false });
    const allEmpty = await lib.fetchFullLibrary();
    assert.strictEqual(allEmpty.success, true);
    assert.strictEqual(allEmpty.partialSuccess, false);
    assert.deepStrictEqual(allEmpty.failedSources, []);
    assert.strictEqual(allEmpty.diagnostics.likes.count, 0);
    assert.strictEqual(allEmpty.diagnostics.playlists.count, 0);
    assert.strictEqual(allEmpty.diagnostics.albums.count, 0);

    // 6. Zero secret leaks in diagnostics
    const diagText = JSON.stringify(allOk.diagnostics) + JSON.stringify(likesOnly.diagnostics);
    assert.strictEqual(/SAPISID|Authorization|cookie/i.test(diagText), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-C Parser: extractPlaylistsFromPage & extractAlbumsFromPage parse real InnerTube musicTwoRowItemRenderer + continuation', async () => {
  const { auth, tmpDir } = createTempAuthManager();
  try {
    await auth.init();
    auth.accounts = [{ id: 'acc-1', name: 'User', cookie: 'SAPISID=secret_ok', authUser: 0, pageId: null, isDefault: true }];
    let plCalls = 0;
    let albCalls = 0;
    const lib = new YtmLibraryService(auth, {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.browseId === 'FEmusic_liked_playlists' || body.continuation === 'PL_CONT_1') {
          plCalls++;
          if (plCalls === 1) {
            return {
              ok: true, status: 200, headers: new Map(),
              json: async () => ({
                contents: {
                  singleColumnBrowseResultsRenderer: {
                    tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{
                      gridRenderer: {
                        items: [{
                          musicTwoRowItemRenderer: {
                            title: { runs: [{ text: 'My Mix' }] },
                            navigationEndpoint: { browseEndpoint: { browseId: 'VLPLreal123' } },
                            thumbnailRenderer: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/pl1' }] } } }
                          }
                        }],
                        continuations: [{ nextContinuationData: { continuation: 'PL_CONT_1' } }]
                      }
                    }] } } } }]
                  }
                }
              })
            };
          }
          return {
            ok: true, status: 200, headers: new Map(),
            json: async () => ({
              continuationContents: {
                gridContinuation: {
                  items: [{
                    musicTwoRowItemRenderer: {
                      title: { runs: [{ text: 'My Mix 2' }] },
                      navigationEndpoint: { browseEndpoint: { browseId: 'VLPLreal456' } },
                      thumbnailRenderer: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/pl2' }] } } }
                    }
                  }]
                }
              }
            })
          };
        }
        if (body.browseId === 'FEmusic_liked_albums') {
          albCalls++;
          return {
            ok: true, status: 200, headers: new Map(),
            json: async () => ({
              contents: {
                singleColumnBrowseResultsRenderer: {
                  tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{
                    gridRenderer: {
                      items: [{
                        musicTwoRowItemRenderer: {
                          title: { runs: [{ text: 'Starboy' }] },
                          subtitle: { runs: [{ text: 'Album' }, { text: ' • ' }, { text: 'The Weeknd' }] },
                          navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_real789' } },
                          thumbnailRenderer: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/alb1' }] } } }
                        }
                      }]
                    }
                  }] } } } }]
                }
              }
            })
          };
        }
        return { ok: true, status: 200, headers: new Map(), json: async () => ({}) };
      }
    });
    const plRes = await lib.fetchLikedPlaylists();
    assert.strictEqual(plRes.failed, false);
    assert.strictEqual(plRes.pagesFetched, 2);
    assert.strictEqual(plRes.playlists.length, 2);
    assert.strictEqual(plRes.playlists[0].id, 'VLPLreal123');
    assert.strictEqual(plRes.playlists[1].id, 'VLPLreal456');

    const albRes = await lib.fetchLikedAlbums();
    assert.strictEqual(albRes.failed, false);
    assert.strictEqual(albRes.pagesFetched, 1);
    assert.strictEqual(albRes.albums.length, 1);
    assert.strictEqual(albRes.albums[0].id, 'MPREb_real789');
    assert.strictEqual(albRes.albums[0].title, 'Starboy');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-C Album pagination: FEmusic_liked_albums paginates across continuation without duplicates', async () => {
  const { auth, tmpDir } = createTempAuthManager();
  try {
    await auth.init();
    auth.accounts = [{ id: 'acc-1', name: 'User', cookie: 'SAPISID=secret_ok', authUser: 0, pageId: null, isDefault: true }];
    let albCalls = 0;
    const lib = new YtmLibraryService(auth, {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.browseId === 'FEmusic_liked_albums' || body.continuation === 'ALB_CONT_1') {
          albCalls++;
          if (albCalls === 1) {
            return {
              ok: true, status: 200, headers: new Map(),
              json: async () => ({
                contents: {
                  singleColumnBrowseResultsRenderer: {
                    tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{
                      gridRenderer: {
                        items: [{
                          musicTwoRowItemRenderer: {
                            title: { runs: [{ text: 'Album One' }] },
                            subtitle: { runs: [{ text: 'Album' }, { text: ' • ' }, { text: 'Artist A' }] },
                            navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_alb1' } },
                            thumbnailRenderer: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/a1' }] } } }
                          }
                        }],
                        continuations: [{ nextContinuationData: { continuation: 'ALB_CONT_1' } }]
                      }
                    }] } } } }]
                  }
                }
              })
            };
          }
          return {
            ok: true, status: 200, headers: new Map(),
            json: async () => ({
              continuationContents: {
                gridContinuation: {
                  items: [{
                    musicTwoRowItemRenderer: {
                      title: { runs: [{ text: 'Album Two' }] },
                      subtitle: { runs: [{ text: 'Album' }, { text: ' • ' }, { text: 'Artist B' }] },
                      navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_alb2' } },
                      thumbnailRenderer: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/a2' }] } } }
                    }
                  }]
                }
              }
            })
          };
        }
        return { ok: true, status: 200, headers: new Map(), json: async () => ({}) };
      }
    });
    const albRes = await lib.fetchLikedAlbums();
    assert.strictEqual(albRes.failed, false);
    assert.strictEqual(albRes.complete, true);
    assert.strictEqual(albRes.pagesFetched, 2);
    assert.deepStrictEqual(albRes.albums.map(a => a.id), ['MPREb_alb1', 'MPREb_alb2']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
