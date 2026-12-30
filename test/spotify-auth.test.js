'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const Module = require('node:module');
const { PassThrough } = require('node:stream');

function get(port, route, token) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: route, headers: { 'X-Eclipse-Token': token } }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        let data;
        try { data = JSON.parse(body); } catch (_) { data = body; }
        resolve({ status: res.statusCode, data });
      });
    }).on('error', reject);
  });
}

test('server.js removes duplicate PKCE store and private scraping paths, and isolates external account data', async () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');
  assert.ok(!serverSrc.includes('api-partner.spotify.com'), 'server.js must not reference api-partner.spotify.com');
  assert.ok(!serverSrc.includes('__NEXT_DATA__'), 'server.js must not scrape __NEXT_DATA__');
  assert.ok(!serverSrc.includes('spotify-auth.enc'), 'server.js must not maintain duplicate spotify-auth.enc');
  assert.ok(!serverSrc.includes('/api/spotify-auth-start'), 'server.js must not expose /api/spotify-auth-start');
  assert.ok(!serverSrc.includes('/api/spotify-library'), 'server.js must not expose /api/spotify-library');

  const apiClientSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser-login', 'external-api-client.js'), 'utf8');
  assert.ok(!/\/playlists\/[^'"]*\/tracks/.test(apiClientSrc), 'ExternalApiClient must not fallback to /playlists/{id}/tracks');
  assert.ok(!apiClientSrc.includes('api-partner'), 'ExternalApiClient must not use private pathfinder');

  const mvPlayerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'mv', 'mv-player.js'), 'utf8');
  const mvSyncSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'mv', 'mv-sync-controller.js'), 'utf8');
  assert.ok(!mvPlayerSrc.includes('externalSession') && !mvPlayerSrc.includes('spotify'), 'MV player must not depend on external account data');
  assert.ok(!mvSyncSrc.includes('externalSession') && !mvSyncSrc.includes('spotify'), 'MV sync controller must not depend on external account data');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-sp-phase2-'));
  const oldDataDir = process.env.RIFF_DATA_DIR;
  let server;
  try {
    process.env.RIFF_DATA_DIR = dir;
    delete require.cache[require.resolve('../src/server/server')];
    server = require('../src/server/server');
    const port = await server.startServer(0);
    const token = server.getServerToken();

    const importRes = await get(port, `/api/spotify-import?url=https://open.spotify.com/playlist/${'a'.repeat(22)}`, token);
    assert.strictEqual(importRes.status, 410);
    assert.strictEqual(importRes.data.code, 'official_oauth_required');

    const removedStatus = await get(port, '/api/spotify-status', token);
    assert.strictEqual(removedStatus.status, 404);
  } finally {
    if (server) await server.stopServer();
    if (oldDataDir === undefined) delete process.env.RIFF_DATA_DIR;
    else process.env.RIFF_DATA_DIR = oldDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ExternalPkceAuth enforces minimum scopes, strips playback scopes, and blocks callback replay', async () => {
  const {
    ExternalPkceAuth,
    DEFAULT_SCOPES,
    LIBRARY_SCOPES
  } = require('../src/main/browser-login/external-pkce-auth');

  assert.deepStrictEqual(DEFAULT_SCOPES, ['user-read-private']);
  assert.deepStrictEqual(LIBRARY_SCOPES, ['user-library-read', 'playlist-read-private']);

  const auth = new ExternalPkceAuth({
    clientId: 'a'.repeat(32),
    scopes: ['user-read-private', 'streaming', 'user-modify-playback-state'],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'tok-1', refresh_token: 'ref-1', expires_in: 3600 })
    })
  });

  assert.deepStrictEqual(auth.scopes, ['user-read-private']);

  let replayStatus = null;
  const result = await auth.authenticate({
    openExternal: async (authUrl) => {
      const parsed = new URL(authUrl);
      assert.strictEqual(parsed.searchParams.get('scope'), 'user-read-private');
      const redirectUri = parsed.searchParams.get('redirect_uri');
      assert.ok(redirectUri.startsWith('http://127.0.0.1:'));
      const state = parsed.searchParams.get('state');
      const firstReq = fetch(`${redirectUri}?code=abc&state=${encodeURIComponent(state)}`);
      const secondReq = new Promise((resolve) => setTimeout(resolve, 5)).then(async () => {
        try {
          const second = await fetch(`${redirectUri}?code=abc&state=${encodeURIComponent(state)}`);
          replayStatus = second.status;
        } catch (_) {
          replayStatus = 'closed';
        }
      });
      const [first] = await Promise.all([firstReq, secondReq]);
      assert.strictEqual(first.status, 200);
    }
  });

  assert.strictEqual(result.accessToken, 'tok-1');
  assert.ok(replayStatus === 409 || replayStatus === 'closed' || replayStatus === null);
});

test('ExternalSessionVault migrates v1 and v2 records to v3 atomically without accessToken and isolates providers', () => {
  const {
    ExternalSessionVault,
    VAULT_SCHEMA_VERSION,
    VaultStatus
  } = require('../src/main/browser-login/external-session-vault');

  assert.strictEqual(VAULT_SCHEMA_VERSION, 3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-vault-mig-'));
  const vaultPath = path.join(dir, 'external-session.vault.json');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (v) => Buffer.from(`sealed:${Buffer.from(v).toString('base64')}`),
    decryptString: (b) => Buffer.from(b.toString().slice(7), 'base64').toString('utf8')
  };

  try {
    // v1 -> v3 migration strips accessToken, expiresAt, and clientSecret
    const v1Payload = {
      authType: 'pkce',
      connectionMethod: 'pkce',
      clientId: 'b'.repeat(32),
      accessToken: 'legacy-access-token',
      refreshToken: 'legacy-refresh-token',
      expiresAt: Date.now() + 3600000,
      clientSecret: 'should-be-stripped'
    };
    const v1Envelope = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      payload: Buffer.from(safeStorage.encryptString(JSON.stringify(v1Payload))).toString('base64')
    };
    fs.writeFileSync(vaultPath, JSON.stringify(v1Envelope), 'utf8');

    const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });
    const loaded = vault.load();
    assert.strictEqual(loaded.ok, true);
    assert.strictEqual(loaded.status, VaultStatus.OK);
    assert.strictEqual(loaded.migrated, true);
    assert.strictEqual(loaded.data.refreshToken, 'legacy-refresh-token');
    assert.strictEqual(loaded.data.accessToken, undefined);
    assert.strictEqual(loaded.data.expiresAt, undefined);
    assert.strictEqual(loaded.data.clientSecret, undefined);

    const diskEnvelope = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
    assert.strictEqual(diskEnvelope.schemaVersion, 3);
    const decryptedV3 = JSON.parse(safeStorage.decryptString(Buffer.from(diskEnvelope.payload, 'base64')));
    assert.ok(decryptedV3.providers && decryptedV3.providers.spotify);
    assert.strictEqual(decryptedV3.providers.spotify.refreshToken, 'legacy-refresh-token');

    // v2 -> v3 migration preserves spotify record and supports isolated sibling providers
    const v2Payload = {
      authType: 'web_session',
      connectionMethod: 'extension_pairing',
      spDc: 'legacy-sp-dc-preserved',
      clientSecret: 'strip-me'
    };
    const v2Envelope = {
      schemaVersion: 2,
      updatedAt: Date.now(),
      payload: Buffer.from(safeStorage.encryptString(JSON.stringify(v2Payload))).toString('base64')
    };
    fs.writeFileSync(vaultPath, JSON.stringify(v2Envelope), 'utf8');

    const loadedV2 = vault.getProvider('spotify');
    assert.strictEqual(loadedV2.ok, true);
    assert.strictEqual(loadedV2.migrated, true);
    assert.strictEqual(loadedV2.data.spDc, 'legacy-sp-dc-preserved');
    assert.strictEqual(loadedV2.data.clientSecret, undefined);

    const scSave = vault.saveProvider('soundcloud', { provider: 'soundcloud', refreshToken: 'sc-ref-1' });
    assert.strictEqual(scSave.ok, true);
    assert.deepStrictEqual(vault.listProviders().providers.sort(), ['soundcloud', 'spotify']);

    const delSp = vault.deleteProvider('spotify');
    assert.strictEqual(delSp.ok, true);
    assert.strictEqual(delSp.deleted, true);
    assert.deepStrictEqual(delSp.remainingProviders, ['soundcloud']);
    assert.strictEqual(fs.existsSync(vaultPath), true);
    assert.strictEqual(vault.getProvider('soundcloud').data.refreshToken, 'sc-ref-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ExternalSessionService deduplicates concurrent refreshes, persists rotated token, and clears on logout', async () => {
  const { ExternalSessionService } = require('../src/main/browser-login/external-session-service');
  const { ExternalSessionStatus } = require('../src/main/browser-login/external-session-verifier');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-svc-lock-'));
  const vaultPath = path.join(dir, 'external-session.vault.json');
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (v) => Buffer.from(`sealed:${Buffer.from(v).toString('base64')}`),
    decryptString: (b) => Buffer.from(b.toString().slice(7), 'base64').toString('utf8')
  };

  let refreshCalls = 0;
  const svc = new ExternalSessionService({
    vaultPath,
    safeStorage,
    pkceAuth: {
      clientId: 'c'.repeat(32),
      authenticate: async () => ({
        authType: 'pkce',
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        scope: 'user-read-private',
        expiresAt: Date.now() + 1000
      }),
      refreshAccessToken: async ({ refreshToken }) => {
        refreshCalls += 1;
        assert.strictEqual(refreshToken, 'refresh-1');
        await new Promise((r) => setTimeout(r, 25));
        return {
          authType: 'pkce',
          accessToken: 'access-2',
          refreshToken: 'refresh-2',
          scope: 'user-read-private',
          expiresAt: Date.now() + 3600000
        };
      },
      cancel: () => {}
    },
    verifier: {
      verify: async (creds) => ({
        status: ExternalSessionStatus.VALID,
        connected: true,
        accountId: 'user-1',
        displayName: 'Tester',
        avatarUrl: null,
        expiresAt: creds.expiresAt
      })
    }
  });

  try {
    const loginStatus = await svc.startPkceLogin({ clientId: 'c'.repeat(32) });
    assert.strictEqual(loginStatus.connected, true);

    // Vault must not persist accessToken
    const loadedBefore = svc.vault.load();
    assert.strictEqual(loadedBefore.data.accessToken, undefined);
    assert.strictEqual(loadedBefore.data.refreshToken, 'refresh-1');

    // Concurrent getAccessToken calls when expiring within 30s must trigger only 1 refresh
    const [t1, t2, t3] = await Promise.all([
      svc.getAccessToken(),
      svc.getAccessToken(),
      svc.getAccessToken()
    ]);
    assert.strictEqual(refreshCalls, 1);
    assert.strictEqual(t1, 'access-2');
    assert.strictEqual(t2, 'access-2');
    assert.strictEqual(t3, 'access-2');

    // Rotated refresh token persisted atomically
    const loadedAfter = svc.vault.load();
    assert.strictEqual(loadedAfter.data.refreshToken, 'refresh-2');

    // Logout clears vault and blocks subsequent token access
    const out = svc.logout();
    assert.strictEqual(out.connected, false);
    assert.strictEqual(fs.existsSync(vaultPath), false);
    await assert.rejects(() => svc.getAccessToken(), (err) => err.code === 'SIGNED_OUT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ExternalApiClient handles 401 refresh-once, 429 Retry-After, 403 allowlist, and /playlists/{id}/items', async () => {
  const { ExternalApiClient } = require('../src/main/browser-login/external-api-client');

  let token = 'expired-tok';
  let refreshCount = 0;
  let meCalls = 0;
  let rateLimitCalls = 0;
  const requestedPaths = [];

  const client = new ExternalApiClient({
    getAccessToken: async () => token,
    refreshAccessToken: async () => {
      refreshCount += 1;
      token = 'fresh-tok';
      return { accessToken: token };
    },
    sleepFn: async () => {},
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      requestedPaths.push(parsed.pathname);
      if (parsed.pathname === '/v1/me') {
        meCalls += 1;
        if (init.headers.Authorization === 'Bearer expired-tok') {
          return { status: 401, ok: false, headers: new Headers() };
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          json: async () => ({ id: 'u1', display_name: 'Alice', images: [] })
        };
      }
      if (parsed.pathname === '/v1/me/tracks') {
        rateLimitCalls += 1;
        if (rateLimitCalls === 1) {
          return { status: 429, ok: false, headers: new Headers({ 'retry-after': '1' }) };
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          json: async () => ({ items: [], total: 0, next: null })
        };
      }
      if (parsed.pathname === '/v1/me/playlists') {
        return { status: 403, ok: false, headers: new Headers() };
      }
      if (parsed.pathname === '/v1/playlists/1234567890abcdef/items') {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          json: async () => ({
            items: [{ item: { id: 't1', name: 'Song A', artists: [{ name: 'Artist A' }] } }],
            total: 1,
            next: null
          })
        };
      }
      throw new Error(`Unexpected path: ${parsed.pathname}`);
    }
  });

  const me = await client.getMe();
  assert.strictEqual(me.id, 'u1');
  assert.strictEqual(refreshCount, 1);
  assert.strictEqual(meCalls, 2);

  const tracks = await client.getSavedTracks();
  assert.strictEqual(rateLimitCalls, 2);
  assert.deepStrictEqual(tracks.items, []);

  await assert.rejects(() => client.getUserPlaylists(), (err) => err.code === 'PERMISSION_DENIED' && err.httpStatus === 403);

  const plItems = await client.getPlaylistItems('1234567890abcdef');
  assert.strictEqual(plItems.items.length, 1);
  assert.strictEqual(plItems.items[0].title, 'Song A');
  assert.ok(!requestedPaths.some((p) => p.endsWith('/tracks') && p.includes('/playlists/')));
});
