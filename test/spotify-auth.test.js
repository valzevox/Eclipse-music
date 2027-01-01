'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const {
  ExternalWebClient,
  validateSpDc,
  assertHttpsUrl,
  normalizePathfinderTrack,
  paginateWebPages,
  MAX_PLAYLISTS,
  MAX_LIKED_TRACKS,
  MAX_PLAYLIST_TRACKS,
  MAX_PAGES,
  LIBRARY_PAGE_SIZE,
  PLAYLIST_PAGE_SIZE
} = require('../src/main/browser-login/external-web-client');
const {
  ExternalSessionVault,
  VAULT_SCHEMA_VERSION,
  VaultStatus,
  normalizeSpotifyMultiAccountRecord
} = require('../src/main/browser-login/external-session-vault');
const {
  ExternalSessionService,
  IntegrationState
} = require('../src/main/browser-login/external-session-service');

const VALID_SP_DC_A = 'AQBtest_sp_dc_account_alpha_0123456789abcdef';
const VALID_SP_DC_B = 'AQBtest_sp_dc_account_bravo_fedcba9876543210';
const HASH_64 = 'a'.repeat(64);
const HASH_64_LIB = 'b'.repeat(64);
const HASH_64_TRACKS = 'c'.repeat(64);
const HASH_64_PROFILE = 'd'.repeat(64);
const BUNDLE_URL = 'https://open.spotifycdn.com/cdn/build/web-player/web-player.12345678.js';

function makeTempDir(prefix = 'eclipse-sp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  const prefix = Buffer.from('SPENCv3:');
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (v) => Buffer.concat([prefix, Buffer.from(String(v), 'utf8')]),
    decryptString: (b) => {
      const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
      if (!buf.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('Decryption failed');
      }
      return buf.subarray(prefix.length).toString('utf8');
    }
  };
}

function httpGet(port, route, token) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: route, headers: { 'X-Eclipse-Token': token } }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(body); } catch (_) { data = body; }
        resolve({ status: res.statusCode, data });
      });
    }).on('error', reject);
  });
}

function makeBootstrapHtml() {
  const cfg = Buffer.from(JSON.stringify({ clientVersion: '1.2.50.100.gabcdef' })).toString('base64');
  return `<!doctype html><html><head><script id="appServerConfig" type="text/plain">${cfg}</script><script src="${BUNDLE_URL}"></script></head></html>`;
}

function makeBundleJs() {
  return [
    `"fetchPlaylist","query","${HASH_64}"`,
    `"libraryV3","query","${HASH_64_LIB}"`,
    `"fetchLibraryTracks","query","${HASH_64_TRACKS}"`,
    `"profileAttributes","query","${HASH_64_PROFILE}"`
  ].join(';');
}

function createMockSpotifyFetch({
  onToken,
  onQuery,
  serverTime = 1700000000,
  secretDict = { 61: [44, 55, 47, 42, 70, 40, 34, 114] }
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u === 'https://open.spotify.com/') {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'set-cookie': 'sp_t=device-123; Path=/; Secure' }),
        text: async () => makeBootstrapHtml()
      };
    }
    if (u === BUNDLE_URL) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => makeBundleJs()
      };
    }
    if (u.includes('secretDict.json')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => secretDict
      };
    }
    if (u.startsWith('https://open.spotify.com/api/server-time')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ serverTime })
      };
    }
    if (u.startsWith('https://open.spotify.com/api/token')) {
      if (onToken) return onToken(u, init, calls);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          isAnonymous: false,
          accessToken: 'sp-web-access-1',
          clientId: 'web-client-id',
          accessTokenExpirationTimestampMs: 1700003600 * 1000
        })
      };
    }
    if (u === 'https://clienttoken.spotify.com/v1/clienttoken') {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ granted_token: { token: 'sp-client-tok-1' } })
      };
    }
    if (u.startsWith('https://api-partner.spotify.com/pathfinder/v1/query')) {
      const parsed = new URL(u);
      const op = parsed.searchParams.get('operationName');
      const vars = JSON.parse(parsed.searchParams.get('variables') || '{}');
      if (onQuery) return onQuery(op, vars, init, calls);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          data: {
            me: {
              profile: {
                username: 'sp_user_1',
                name: 'Alpha Listener',
                avatar: { sources: [{ url: 'https://i.scdn.co/image/avatar1', width: 120 }] }
              }
            }
          }
        })
      };
    }
    throw new Error(`Unexpected Spotify mock URL: ${u}`);
  };
  return { fetchImpl, calls };
}

function makeRawTrack(idx, uriMode = 'track') {
  const track = {
    __typename: 'Track',
    name: `Song ${idx}`,
    artists: { items: [{ profile: { name: `Artist ${idx}` } }] },
    albumOfTrack: { name: `Album ${idx}`, coverArt: { sources: [{ url: `https://i.scdn.co/image/t${idx}`, width: 300 }] } },
    duration: { totalMilliseconds: 180000 + idx }
  };
  if (uriMode === 'track') {
    track.uri = `spotify:track:trackid${String(idx).padStart(6, '0')}`;
    return { itemV2: { data: track } };
  }
  if (uriMode === 'outer_uri') {
    return { itemV2: { _uri: `spotify:track:outerid${String(idx).padStart(6, '0')}`, data: track } };
  }
  return { itemV2: { data: { __typename: 'Episode', name: `Podcast ${idx}` } } };
}

// ============================================================================
// 1. server.js & Renderer Isolation (Zero Pathfinder / Legacy Routes)
// ============================================================================

test('server.js and MV modules stay isolated from api-partner.spotify.com and legacy routes return 404/410', async () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');
  assert.ok(!serverSrc.includes('api-partner.spotify.com'), 'server.js must not reference api-partner.spotify.com');
  assert.ok(!serverSrc.includes('__NEXT_DATA__'), 'server.js must not scrape __NEXT_DATA__');
  assert.ok(!serverSrc.includes('spotify-auth.enc'), 'server.js must not maintain duplicate spotify-auth.enc');
  assert.ok(!serverSrc.includes('/api/spotify-auth-start'), 'server.js must not expose /api/spotify-auth-start');
  assert.ok(!serverSrc.includes('/api/spotify-library'), 'server.js must not expose /api/spotify-library');

  const mvPlayerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'mv', 'mv-player.js'), 'utf8');
  const mvSyncSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'mv', 'mv-sync-controller.js'), 'utf8');
  assert.ok(!mvPlayerSrc.includes('externalSession') && !mvPlayerSrc.includes('spotify'));
  assert.ok(!mvSyncSrc.includes('externalSession') && !mvSyncSrc.includes('spotify'));

  const dir = makeTempDir('eclipse-sp-srv-');
  const oldDataDir = process.env.ECLIPSE_DATA_DIR;
  let server;
  try {
    process.env.ECLIPSE_DATA_DIR = dir;
    delete require.cache[require.resolve('../src/server/server')];
    server = require('../src/server/server');
    const port = await server.startServer(0);
    const token = server.getServerToken();

    const importRes = await httpGet(port, `/api/spotify-import?url=https://open.spotify.com/playlist/${'a'.repeat(22)}`, token);
    assert.equal(importRes.status, 410);
    assert.equal(importRes.data.code, 'official_oauth_required');

    const removedStatus = await httpGet(port, '/api/spotify-status', token);
    assert.equal(removedStatus.status, 404);
  } finally {
    if (server) await server.stopServer();
    if (oldDataDir === undefined) delete process.env.ECLIPSE_DATA_DIR;
    else process.env.ECLIPSE_DATA_DIR = oldDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. ExternalWebClient: sp_dc, outerUri, Pagination, Caps, 401/429/isAnonymous
// ============================================================================

test('ExternalWebClient: validates sp_dc, enforces HTTPS/host allowlist, preserves outerUri _uri, and drops non-tracks', () => {
  assert.equal(validateSpDc(`  ${VALID_SP_DC_A}  `), VALID_SP_DC_A);
  assert.throws(() => validateSpDc(''), (err) => err.code === 'SIGNED_OUT');
  assert.throws(() => validateSpDc('short_cookie'), (err) => err.code === 'INVALID_COOKIE');
  assert.throws(() => validateSpDc(`${VALID_SP_DC_A};bad`), (err) => err.code === 'INVALID_COOKIE');
  assert.throws(() => validateSpDc(`${VALID_SP_DC_A} space`), (err) => err.code === 'INVALID_COOKIE');

  assert.throws(() => assertHttpsUrl('http://open.spotify.com/api/token', 'open.spotify.com'), (err) => err.code === 'UPSTREAM_ERROR');
  assert.throws(() => assertHttpsUrl('https://open.spotify.com.evil.com/api/token', 'open.spotify.com'), (err) => err.code === 'UPSTREAM_ERROR');
  assert.throws(() => assertHttpsUrl('https://open.spotifycdn.com/other/path.js', 'open.spotifycdn.com', '/cdn/build/web-player/'), (err) => err.code === 'UPSTREAM_ERROR');

  // outerUri _uri preserved when inner .data omits uri
  const outerTrack = normalizePathfinderTrack(makeRawTrack(7, 'outer_uri'));
  assert.ok(outerTrack);
  assert.equal(outerTrack.id, 'outerid000007');
  assert.equal(outerTrack.uri, 'spotify:track:outerid000007');
  assert.equal(outerTrack.title, 'Song 7');
  assert.equal(outerTrack.artist, 'Artist 7');

  // entry._uri preserved when container lacks uri
  const entryOuter = normalizePathfinderTrack({
    _uri: 'spotify:track:entryouter999',
    track: {
      __typename: 'Track',
      name: 'Outer Entry Track',
      artists: [{ name: 'Outer Artist' }],
      duration_ms: 210000
    }
  });
  assert.ok(entryOuter);
  assert.equal(entryOuter.id, 'entryouter999');

  // Podcast episode dropped cleanly
  assert.equal(normalizePathfinderTrack(makeRawTrack(9, 'episode')), null);

  // LocalTrack retained
  const local = normalizePathfinderTrack({
    itemV2: {
      _uri: 'spotify:local:a:b:c:120',
      data: { __typename: 'LocalTrack', name: 'My Local Demo', artistName: 'Me, Friend' }
    }
  });
  assert.ok(local);
  assert.equal(local.local, true);
  assert.equal(local.uri, 'spotify:local:a:b:c:120');
  assert.deepEqual(local.artists, ['Me', 'Friend']);
});

test('ExternalWebClient: paginateWebPages steps offset += pageSize with dedup and respects caps', async () => {
  assert.equal(MAX_PLAYLISTS, 200);
  assert.equal(MAX_LIKED_TRACKS, 500);
  assert.equal(MAX_PLAYLIST_TRACKS, 5000);
  assert.equal(MAX_PAGES, 40);
  assert.equal(LIBRARY_PAGE_SIZE, 50);
  assert.equal(PLAYLIST_PAGE_SIZE, 343);

  const offsets = [];
  const res = await paginateWebPages(async ({ limit, offset }) => {
    offsets.push({ limit, offset });
    if (offset === 0) {
      // Simulate rawCount === 4 with only 2 valid items after filtering podcast episodes.
      return {
        name: 'Mixed',
        rawCount: 4,
        total: 8,
        items: [{ id: 't1', title: 'A' }, { id: 't2', title: 'B' }]
      };
    }
    if (offset === 4) {
      return {
        rawCount: 4,
        total: 8,
        items: [{ id: 't2', title: 'B' }, { id: 't3', title: 'C' }, { id: 't4', title: 'D' }]
      };
    }
    return { rawCount: 0, total: 8, items: [] };
  }, { pageSize: 4, cap: 10, maxPages: 10 });

  assert.deepEqual(offsets, [{ limit: 4, offset: 0 }, { limit: 4, offset: 4 }]);
  assert.equal(res.name, 'Mixed');
  assert.deepEqual(res.items.map((x) => x.id), ['t1', 't2', 't3', 't4']);

  // Respects cap
  const capped = await paginateWebPages(async ({ offset }) => ({
    rawCount: 5,
    total: 50,
    items: [1, 2, 3, 4, 5].map((n) => ({ id: `id_${offset + n}` }))
  }), { pageSize: 5, cap: 7, maxPages: 10 });
  assert.equal(capped.items.length, 7);

  // Respects maxPages
  let pageCount = 0;
  await paginateWebPages(async ({ offset }) => {
    pageCount += 1;
    return { rawCount: 5, total: 999, items: [1, 2, 3, 4, 5].map((n) => ({ id: `p_${offset + n}` })) };
  }, { pageSize: 5, cap: 500, maxPages: 3 });
  assert.equal(pageCount, 3);
});

test('ExternalWebClient: 401 refresh-once, 429 3-attempt TEMP_REFUSAL, isAnonymous EXPIRED, and hash-only cache', async () => {
  const tmpDir = makeTempDir('eclipse-sp-cache-');
  const cachePath = path.join(tmpDir, 'external-web-queries.json');
  const nowSec = 1700000000;

  try {
    // 1. 401 refreshes session once and succeeds
    let tokenIssue = 0;
    let queryAttempts = 0;
    const mock1 = createMockSpotifyFetch({
      serverTime: nowSec,
      onToken: () => {
        tokenIssue += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            isAnonymous: false,
            accessToken: `tok-${tokenIssue}`,
            clientId: 'cid',
            accessTokenExpirationTimestampMs: (nowSec + 3600) * 1000
          })
        };
      },
      onQuery: (op, _vars, init) => {
        queryAttempts += 1;
        if (op === 'profileAttributes' && init.headers.Authorization === 'Bearer tok-1') {
          return { ok: false, status: 401, headers: new Headers(), json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            data: { me: { profile: { username: 'refreshed_u', name: 'Refreshed User' } } }
          })
        };
      }
    });
    const client1 = new ExternalWebClient({
      fetchImpl: mock1.fetchImpl,
      cachePath,
      nowFn: () => nowSec * 1000,
      retryBaseMs: 0
    });
    const profile = await client1.getProfile(VALID_SP_DC_A);
    assert.equal(profile.id, 'refreshed_u');
    assert.equal(tokenIssue, 2);
    assert.equal(queryAttempts, 2);

    // Query hash cache stores ONLY bundle URL + 64-hex hashes (zero sp_dc or token)
    const rawCache = fs.readFileSync(cachePath, 'utf8');
    assert.equal(rawCache.includes(VALID_SP_DC_A), false);
    assert.equal(rawCache.includes('tok-1'), false);
    assert.equal(rawCache.includes('tok-2'), false);
    const parsedCache = JSON.parse(rawCache);
    assert.equal(parsedCache.bundle, BUNDLE_URL);
    assert.equal(parsedCache.ops.fetchPlaylist, HASH_64);

    // 2. Second 401 after refresh-once fails with EXPIRED
    let expiredCalls = 0;
    const mock401 = createMockSpotifyFetch({
      serverTime: nowSec,
      onQuery: () => {
        expiredCalls += 1;
        return { ok: false, status: 401, headers: new Headers(), json: async () => ({}) };
      }
    });
    const client401 = new ExternalWebClient({ fetchImpl: mock401.fetchImpl, nowFn: () => nowSec * 1000, retryBaseMs: 0 });
    await assert.rejects(() => client401.getProfile(VALID_SP_DC_A), (err) => err.code === 'EXPIRED' && err.httpStatus === 401);
    assert.equal(expiredCalls, 2);

    // 3. 429 retries 3 attempts and throws TEMP_REFUSAL
    let attempts429 = 0;
    const mock429 = createMockSpotifyFetch({
      serverTime: nowSec,
      onQuery: () => {
        attempts429 += 1;
        return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) };
      }
    });
    const client429 = new ExternalWebClient({ fetchImpl: mock429.fetchImpl, nowFn: () => nowSec * 1000, retryBaseMs: 0 });
    await assert.rejects(() => client429.getProfile(VALID_SP_DC_A), (err) => err.code === 'TEMP_REFUSAL' && err.httpStatus === 429);
    assert.equal(attempts429, 3);

    // 4. isAnonymous: true retries secret refresh once, then throws EXPIRED
    let anonCalls = 0;
    const mockAnon = createMockSpotifyFetch({
      serverTime: nowSec,
      onToken: () => {
        anonCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ isAnonymous: true, accessToken: 'anon-tok' })
        };
      }
    });
    const clientAnon = new ExternalWebClient({ fetchImpl: mockAnon.fetchImpl, nowFn: () => nowSec * 1000, retryBaseMs: 0 });
    await assert.rejects(() => clientAnon.getProfile(VALID_SP_DC_A), (err) => err.code === 'EXPIRED');
    assert.equal(anonCalls, 2);

    // 5. getSavedAlbums returns [] honestly
    assert.deepEqual(await client1.getSavedAlbums(), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. ExternalSessionVault v3 Migration & Multi-Account Isolation
// ============================================================================

test('ExternalSessionVault: non-destructively migrates v1, v2, and v3 single-record Spotify sessions preserving spDc with needsVerification', () => {
  assert.equal(VAULT_SCHEMA_VERSION, 3);
  const tmpDir = makeTempDir('eclipse-sp-vault-');
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const safeStorage = createMockSafeStorage();
  const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });

  try {
    // 1. v1 PKCE record -> strips accessToken, expiresAt, clientSecret; preserves refreshToken
    const v1 = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      payload: safeStorage.encryptString(JSON.stringify({
        authType: 'pkce',
        clientId: 'b'.repeat(32),
        accessToken: 'strip-access',
        refreshToken: 'keep-refresh',
        expiresAt: Date.now() + 3600000,
        clientSecret: 'strip-secret'
      })).toString('base64')
    };
    fs.writeFileSync(vaultPath, JSON.stringify(v1), 'utf8');
    const loadedV1 = vault.load();
    assert.equal(loadedV1.ok, true);
    assert.equal(loadedV1.migrated, true);
    assert.equal(loadedV1.data.refreshToken, 'keep-refresh');
    assert.equal(loadedV1.data.accessToken, undefined);
    assert.equal(loadedV1.data.expiresAt, undefined);
    assert.equal(loadedV1.data.clientSecret, undefined);

    // 2. v2 single web_session record -> v3 multi-account preserving spDc with needsVerification: true
    const v2 = {
      schemaVersion: 2,
      updatedAt: Date.now(),
      payload: safeStorage.encryptString(JSON.stringify({
        authType: 'web_session',
        spDc: VALID_SP_DC_A,
        displayName: 'Legacy V2 User',
        clientSecret: 'strip-me'
      })).toString('base64')
    };
    fs.writeFileSync(vaultPath, JSON.stringify(v2), 'utf8');
    const loadedV2 = vault.getProvider('spotify');
    assert.equal(loadedV2.ok, true);
    assert.equal(loadedV2.migrated, true);
    assert.equal(loadedV2.data.legacyMigrated, true);
    assert.equal(loadedV2.data.accounts.length, 1);
    assert.equal(loadedV2.data.accounts[0].spDc, VALID_SP_DC_A);
    assert.equal(loadedV2.data.accounts[0].needsVerification, true);
    assert.equal(loadedV2.data.accounts[0].clientSecret, undefined);

    // 3. v3 single-record web_session -> normalized multi-account preserving spDc
    const v3Single = {
      schemaVersion: 3,
      updatedAt: Date.now(),
      payload: safeStorage.encryptString(JSON.stringify({
        providers: {
          spotify: {
            authType: 'web_session',
            accountId: 'legacy_u3',
            spDc: VALID_SP_DC_B,
            account: { id: 'legacy_u3', displayName: 'Legacy V3 User' }
          },
          soundcloud: {
            activeAccountId: 'sc_1',
            accounts: [{ id: 'sc_1', token: 'sc-tok-keep' }]
          }
        }
      })).toString('base64')
    };
    fs.writeFileSync(vaultPath, JSON.stringify(v3Single), 'utf8');
    const loadedV3 = vault.getProvider('spotify');
    assert.equal(loadedV3.ok, true);
    assert.equal(loadedV3.migrated, true);
    assert.equal(loadedV3.data.activeAccountId, 'legacy_u3');
    assert.equal(loadedV3.data.accounts[0].spDc, VALID_SP_DC_B);
    assert.equal(loadedV3.data.accounts[0].needsVerification, true);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].token, 'sc-tok-keep');

    // Direct helper check
    const norm = normalizeSpotifyMultiAccountRecord({ authType: 'web_session', spDc: VALID_SP_DC_A });
    assert.equal(norm.migrated, true);
    assert.equal(norm.record.accounts[0].needsVerification, true);
    assert.equal(norm.record.accounts[0].spDc, VALID_SP_DC_A);

    // Deleting spotify leaves soundcloud untouched
    const delRes = vault.deleteProvider('spotify');
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    assert.deepEqual(delRes.remainingProviders, ['soundcloud']);
    assert.equal(fs.existsSync(vaultPath), true);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].token, 'sc-tok-keep');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. ExternalSessionService: Zero Client ID, Multi-Account, Fail-Closed, No Leaks
// ============================================================================

test('ExternalSessionService: zero Client ID required, multi-account switch/remove, isolation, fail-closed, and zero secret leaks', async () => {
  const tmpDir = makeTempDir('eclipse-sp-svc-');
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const safeStorage = createMockSafeStorage();
  const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });
  vault.saveProvider('soundcloud', { activeAccountId: 'sc-stay', accounts: [{ id: 'sc-stay', token: 'sc-keep-token' }] });

  let mode = 'alpha';
  const webClient = {
    clearCache: () => {},
    getProfile: async (spDc) => {
      if (mode === '401') {
        const err = new Error('expired');
        err.code = 'EXPIRED';
        err.httpStatus = 401;
        throw err;
      }
      if (mode === '429') {
        const err = new Error('rate limited');
        err.code = 'TEMP_REFUSAL';
        err.httpStatus = 429;
        throw err;
      }
      if (spDc === VALID_SP_DC_A) {
        return { id: 'sp-alpha', displayName: 'Alpha', avatarUrl: 'https://i.scdn.co/image/a' };
      }
      return { id: 'sp-bravo', displayName: 'Bravo', avatarUrl: 'https://i.scdn.co/image/b' };
    },
    getSavedAlbums: async () => []
  };

  try {
    // Lazy constructor must not touch safeStorage before initialize()
    let isEncCalls = 0;
    const countingStorage = {
      ...safeStorage,
      isEncryptionAvailable: () => { isEncCalls += 1; return true; }
    };
    const lazySvc = new ExternalSessionService({ vaultPath, safeStorage: countingStorage, webClient });
    assert.equal(isEncCalls, 0);

    const svc = new ExternalSessionService({ vault, webClient });
    const initEmpty = await svc.initialize();
    assert.equal(initEmpty.connected, false);
    assert.equal(initEmpty.state, IntegrationState.DISCONNECTED);

    // Connect Alpha (zero Client ID or PKCE needed)
    const sA = await svc.verifyAndSaveWebSession({ spDc: VALID_SP_DC_A, operationId: 'op-sp-a' });
    assert.equal(sA.connected, true);
    assert.equal(sA.state, IntegrationState.CONNECTED);
    assert.equal(sA.activeAccountId, 'sp-alpha');
    assert.equal(sA.persisted, true);
    assert.equal(JSON.stringify(sA).includes(VALID_SP_DC_A), false);
    assert.equal(JSON.stringify(sA).includes(vaultPath), false);

    // Connect Bravo -> multi-account list contains both
    const sB = await svc.verifyAndSaveWebSession({ spDc: VALID_SP_DC_B, operationId: 'op-sp-b' });
    assert.equal(sB.connected, true);
    assert.equal(sB.activeAccountId, 'sp-bravo');
    assert.equal(sB.accounts.length, 2);
    assert.equal(JSON.stringify(svc.getStatus()).includes(VALID_SP_DC_B), false);

    // Switch back to Alpha -> UNVERIFIED until verified
    const switched = svc.switchAccount('sp-alpha');
    assert.equal(switched.activeAccountId, 'sp-alpha');
    assert.equal(switched.connected, false);
    assert.equal(switched.state, IntegrationState.UNVERIFIED);

    // 429 transient refusal -> TEMP_REFUSAL preserving stored account
    mode = '429';
    const tempRes = await svc.verifyActiveSession();
    assert.equal(tempRes.state, IntegrationState.TEMP_REFUSAL);
    assert.equal(tempRes.connected, false);
    assert.equal(vault.getProvider('spotify').data.accounts.length, 2);

    // 401 confirmed auth error -> EXPIRED while keeping record for reconnect
    mode = '401';
    const expRes = await svc.verifyActiveSession();
    assert.equal(expRes.state, IntegrationState.EXPIRED);
    assert.equal(expRes.connected, false);
    assert.equal(vault.getProvider('spotify').data.accounts.find((a) => a.id === 'sp-alpha').expired, true);

    // Remove active Alpha -> promotes Bravo
    mode = 'ok';
    const afterRemoveA = svc.removeAccount('sp-alpha');
    assert.equal(afterRemoveA.activeAccountId, 'sp-bravo');
    assert.equal(afterRemoveA.accounts.length, 1);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].token, 'sc-keep-token');

    // Remove last Bravo -> DISCONNECTED, soundcloud still preserved
    const afterRemoveB = svc.removeAccount('sp-bravo');
    assert.equal(afterRemoveB.connected, false);
    assert.equal(afterRemoveB.state, IntegrationState.DISCONNECTED);
    assert.equal(vault.getProvider('spotify').data, null);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].token, 'sc-keep-token');

    // Restart with migrated single-record stays UNVERIFIED until live verification
    vault.saveProvider('spotify', { authType: 'web_session', spDc: VALID_SP_DC_A, displayName: 'Restored' });
    const restarted = new ExternalSessionService({ vault, webClient });
    const initRestored = await restarted.initialize();
    assert.equal(initRestored.connected, false);
    assert.equal(initRestored.state, IntegrationState.UNVERIFIED);
    assert.equal(JSON.stringify(initRestored).includes(VALID_SP_DC_A), false);

    // Fail-closed when safeStorage unavailable
    const unavailDir = makeTempDir('eclipse-sp-unavail-');
    const unavailPath = path.join(unavailDir, 'vault.json');
    try {
      const unavailSvc = new ExternalSessionService({
        vaultPath: unavailPath,
        safeStorage: createMockSafeStorage({ available: false }),
        webClient
      });
      const failStatus = await unavailSvc.verifyAndSaveWebSession({ spDc: VALID_SP_DC_A, operationId: 'op-fail' });
      assert.equal(failStatus.connected, false);
      assert.equal(failStatus.state, IntegrationState.ERROR);
      assert.equal(failStatus.persisted, false);
      assert.equal(failStatus.errorCode, VaultStatus.UNSUPPORTED_STORAGE);
      assert.equal(fs.existsSync(unavailPath), false);

      // Linux basic_text fails closed
      const linuxSvc = new ExternalSessionService({
        vaultPath: unavailPath,
        safeStorage: createMockSafeStorage({ available: true, backend: 'basic_text' }),
        platform: 'linux',
        webClient
      });
      const linuxFail = await linuxSvc.verifyAndSaveWebSession({ spDc: VALID_SP_DC_A, operationId: 'op-linux' });
      assert.equal(linuxFail.connected, false);
      assert.equal(linuxFail.state, IntegrationState.ERROR);
      assert.equal(fs.existsSync(unavailPath), false);

      // Corrupt vault initializes to ERROR without crashing
      fs.writeFileSync(unavailPath, '{not-json', 'utf8');
      const corruptSvc = new ExternalSessionService({ vaultPath: unavailPath, safeStorage, webClient });
      const corruptStatus = await corruptSvc.initialize();
      assert.equal(corruptStatus.connected, false);
      assert.equal(corruptStatus.state, IntegrationState.ERROR);
      assert.equal(corruptStatus.errorCode, VaultStatus.CORRUPTED);
    } finally {
      fs.rmSync(unavailDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
