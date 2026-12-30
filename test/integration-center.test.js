'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');

const {
  ExternalPkceAuth,
  DEFAULT_SCOPES,
  LIBRARY_SCOPES,
  generateCodeVerifier,
  generateCodeChallenge
} = require('../src/main/browser-login/external-pkce-auth');
const {
  ExternalSessionService,
  ExternalSessionStatus,
  IntegrationState
} = require('../src/main/browser-login/external-session-service');
const {
  ExternalSessionVault,
  VAULT_SCHEMA_VERSION
} = require('../src/main/browser-login/external-session-vault');
const {
  ExternalSessionVerifier
} = require('../src/main/browser-login/external-session-verifier');
const {
  IntegrationConfig
} = require('../src/main/browser-login/integration-config');
const {
  BrowserLoginTarget,
  DEFAULT_TRUSTED_CHROME_EXTENSION_ID,
  resolveSystemBrowserTargetUrl
} = require('../src/main/browser-login/browser-login-targets');
const { BrowserLoginService } = require('../src/main/browser-login/browser-login-service');
const { BrowserProfileRepository, RepositoryStatus } = require('../src/main/browser-login/browser-profile-repository');
const { BrowserLoginFailure, BrowserLoginException } = require('../src/main/browser-login/browser-login-errors');

const ROOT_DIR = path.resolve(__dirname, '..');
const VALID_CLIENT_ID = '0123456789abcdef0123456789abcdef';

function makeTempDir(prefix = 'eclipse-ic-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSafeStorage() {
  const prefix = Buffer.from('ICENCv1:');
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (v) => Buffer.concat([prefix, Buffer.from(String(v), 'utf8')]),
    decryptString: (b) => {
      const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
      if (!buf.subarray(0, prefix.length).equals(prefix)) throw new Error('Decrypt failed');
      return buf.subarray(prefix.length).toString('utf8');
    }
  };
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, { agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function sendRawHttpRequest({ port, method = 'POST', reqPath = '/api/extension/pair', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// ============================================================================
// 1. Spotify Official OAuth PKCE, Vault v3, Config & Legacy Isolation
// ============================================================================

test('Spotify PKCE: S256, state mismatch, invalid/duplicate callback, timeout, cancel, and PKCE_PORT_IN_USE', async () => {
  const verifier = generateCodeVerifier();
  const expectedChallenge = crypto
    .createHash('sha256')
    .update(verifier, 'ascii')
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  assert.equal(generateCodeChallenge(verifier), expectedChallenge);

  // State mismatch
  {
    const pkce = new ExternalPkceAuth({
      clientId: VALID_CLIENT_ID,
      timeoutMs: 5000,
      fetchImpl: async () => { throw new Error('Must not exchange on state mismatch'); }
    });
    await assert.rejects(
      () => pkce.authenticate({
        onAuthUrl: async (authUrl) => {
          const parsed = new URL(authUrl);
          const res = await httpGet(`${parsed.searchParams.get('redirect_uri')}?code=c1&state=wrong`);
          assert.equal(res.status, 400);
        }
      }),
      (err) => err.code === 'PKCE_STATE_MISMATCH'
    );
  }

  // Invalid callback (missing code)
  {
    const pkce = new ExternalPkceAuth({
      clientId: VALID_CLIENT_ID,
      timeoutMs: 5000,
      fetchImpl: async () => { throw new Error('Must not exchange on missing code'); }
    });
    await assert.rejects(
      () => pkce.authenticate({
        onAuthUrl: async (authUrl) => {
          const parsed = new URL(authUrl);
          const state = parsed.searchParams.get('state');
          const res = await httpGet(`${parsed.searchParams.get('redirect_uri')}?state=${encodeURIComponent(state)}`);
          assert.equal(res.status, 400);
        }
      }),
      (err) => err.code === 'PKCE_CODE_MISSING'
    );
  }

  // Duplicate callback hits receive 409 / closed while callback HTML stays neutral
  {
    let secondStatus = null;
    let firstHtml = '';
    let firstStatus = null;
    let resolveCallbacks;
    const callbacksDone = new Promise((resolve) => { resolveCallbacks = resolve; });
    const pkce = new ExternalPkceAuth({
      clientId: VALID_CLIENT_ID,
      timeoutMs: 5000,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-ok', refresh_token: 'ref-ok', expires_in: 3600 })
      })
    });
    const res = await pkce.authenticate({
      onAuthUrl: (authUrl) => {
        (async () => {
          try {
            const parsed = new URL(authUrl);
            const redirectUri = parsed.searchParams.get('redirect_uri');
            const state = parsed.searchParams.get('state');
            const first = await httpGet(`${redirectUri}?code=ok&state=${encodeURIComponent(state)}`);
            firstStatus = first.status;
            firstHtml = first.body;
            try {
              const second = await httpGet(`${redirectUri}?code=ok&state=${encodeURIComponent(state)}`);
              secondStatus = second.status;
            } catch (_) {
              secondStatus = 'closed';
            }
          } finally {
            resolveCallbacks();
          }
        })();
      }
    });
    await callbacksDone;
    assert.equal(res.accessToken, 'tok-ok');
    assert.equal(firstStatus, 200);
    assert.match(firstHtml, /verifying with Eclipse/i);
    assert.doesNotMatch(firstHtml, /Connected successfully/i);
    assert.ok(secondStatus === 409 || secondStatus === 'closed');
  }

  // Timeout
  {
    const pkce = new ExternalPkceAuth({ clientId: VALID_CLIENT_ID, timeoutMs: 40 });
    await assert.rejects(() => pkce.authenticate({ onAuthUrl: () => {} }), (err) => err.code === 'PKCE_TIMEOUT');
  }

  // Cancel
  {
    const pkce = new ExternalPkceAuth({ clientId: VALID_CLIENT_ID, timeoutMs: 5000 });
    const p = pkce.authenticate({ onAuthUrl: () => pkce.cancel('PKCE_CANCELLED') });
    await assert.rejects(p, (err) => err.code === 'PKCE_CANCELLED');
  }

  // Port collision -> PKCE_PORT_IN_USE
  const blocker = http.createServer((_req, res) => res.end('busy'));
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  try {
    const pkce = new ExternalPkceAuth({ clientId: VALID_CLIENT_ID, port: busyPort, timeoutMs: 5000 });
    await assert.rejects(
      () => pkce.authenticate({ onAuthUrl: () => {} }),
      (err) => err.code === 'PKCE_PORT_IN_USE'
    );
  } finally {
    await new Promise((resolve) => blocker.close(() => resolve()));
  }
});

test('Spotify PKCE: scopes basic vs opt-in library, exchange/token/me failures, refresh rotation, saved albums, and IntegrationConfig secret guard', async () => {
  const tmpDir = makeTempDir();
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const configPath = path.join(tmpDir, 'integration-config.json');
  const safeStorage = createMockSafeStorage();
  const config = new IntegrationConfig({ configPath });

  try {
    // IntegrationConfig rejects forbidden secret keys
    assert.throws(
      () => config.update({ clientSecret: 'never-store' }),
      (err) => err.code === 'INTEGRATION_CONFIG_SECRET_FORBIDDEN'
    );
    assert.equal(config.setSpotifyClientId(VALID_CLIENT_ID).ok, true);
    assert.equal(config.getSpotifyClientId(), VALID_CLIENT_ID);

    // Basic vs opt-in library scopes
    const basicPkce = new ExternalPkceAuth({ clientId: VALID_CLIENT_ID });
    assert.deepEqual(basicPkce.scopes, DEFAULT_SCOPES);
    assert.deepEqual(basicPkce.scopes, ['user-read-private']);

    const libPkce = new ExternalPkceAuth({
      clientId: VALID_CLIENT_ID,
      includeLibraryScopes: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'lib-tok', refresh_token: 'lib-ref', expires_in: 3600 })
      })
    });
    assert.deepEqual(libPkce.scopes, [...DEFAULT_SCOPES, ...LIBRARY_SCOPES]);

    await libPkce.authenticate({
      onAuthUrl: async (authUrl) => {
        const parsed = new URL(authUrl);
        assert.equal(parsed.searchParams.get('scope'), 'user-read-private user-library-read playlist-read-private');
        const state = parsed.searchParams.get('state');
        await httpGet(`${parsed.searchParams.get('redirect_uri')}?code=c&state=${encodeURIComponent(state)}`);
      }
    });

    // Exchange failure (400 -> PKCE_TOKEN_REJECTED)
    const exchangeFail = new ExternalPkceAuth({
      clientId: VALID_CLIENT_ID,
      fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) })
    });
    await assert.rejects(
      () => exchangeFail.exchangeCode({
        clientId: VALID_CLIENT_ID,
        code: 'c',
        redirectUri: 'http://127.0.0.1:41234/callback',
        codeVerifier: generateCodeVerifier()
      }),
      (err) => err.code === 'PKCE_TOKEN_REJECTED'
    );

    // Invalid token response (HTTP 200 missing access_token)
    const invalidToken = new ExternalPkceAuth({
      clientId: VALID_CLIENT_ID,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token_type: 'Bearer' }) })
    });
    await assert.rejects(
      () => invalidToken.exchangeCode({
        clientId: VALID_CLIENT_ID,
        code: 'c',
        redirectUri: 'http://127.0.0.1:41234/callback',
        codeVerifier: generateCodeVerifier()
      }),
      (err) => err.code === 'TEMP_REFUSAL' || err.code === 'PKCE_TOKEN_REJECTED'
    );

    // /v1/me failure surfaces ERROR / REAUTH_REQUIRED without Connected
    const failMeVerifier = new ExternalSessionVerifier({
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) })
    });
    const failSvc = new ExternalSessionService({
      vaultPath,
      safeStorage,
      integrationConfig: config,
      verifier: failMeVerifier,
      pkceAuth: {
        clientId: VALID_CLIENT_ID,
        authenticate: async () => ({
          authType: 'pkce',
          accessToken: 'tok-me-fail',
          refreshToken: 'ref-me-fail',
          expiresAt: Date.now() + 3600_000
        }),
        cancel: () => {}
      }
    });
    const meFailStatus = await failSvc.startPkceLogin({ clientId: VALID_CLIENT_ID });
    assert.equal(meFailStatus.connected, false);
    assert.equal(meFailStatus.state, IntegrationState.ERROR);
    assert.equal(meFailStatus.sessionStatus, ExternalSessionStatus.TEMP_REFUSAL);

    // Refresh rotation + saved albums + Vault v3 multi-provider isolation
    const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });
    vault.saveProvider('soundcloud', { provider: 'soundcloud', refreshToken: 'sc-keep' });

    const requestedUrls = [];
    const okSvc = new ExternalSessionService({
      vault,
      integrationConfig: config,
      fetchImpl: async (url) => {
        requestedUrls.push(String(url));
        if (String(url).includes('/v1/me/albums')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ items: [{ album: { id: 'alb-1', name: 'Album One', artists: [{ name: 'Artist' }] } }], total: 1, next: null })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 'u-sp-1', display_name: 'Spotify User', images: [] })
        };
      },
      pkceAuth: {
        clientId: VALID_CLIENT_ID,
        authenticate: async () => ({
          authType: 'pkce',
          accessToken: 'sp-a1',
          refreshToken: 'sp-r1',
          expiresAt: Date.now() + 500
        }),
        refreshAccessToken: async ({ refreshToken }) => {
          assert.equal(refreshToken, 'sp-r1');
          return {
            authType: 'pkce',
            accessToken: 'sp-a2',
            refreshToken: 'sp-r2',
            expiresAt: Date.now() + 3600_000
          };
        },
        cancel: () => {}
      }
    });

    const connected = await okSvc.startPkceLogin({ clientId: VALID_CLIENT_ID });
    assert.equal(connected.connected, true);
    assert.equal(connected.state, IntegrationState.CONNECTED);

    const albums = await okSvc.getSavedAlbums();
    assert.equal(albums.items.length, 1);
    assert.equal(vault.getProvider('spotify').data.refreshToken, 'sp-r2');
    assert.equal(vault.getProvider('soundcloud').data.refreshToken, 'sc-keep');

    const diskEnvelope = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
    assert.equal(diskEnvelope.schemaVersion, VAULT_SCHEMA_VERSION);

    okSvc.logout();
    assert.equal(vault.getProvider('spotify').data, null);
    assert.equal(vault.getProvider('soundcloud').data.refreshToken, 'sc-keep');
    assert.ok(requestedUrls.every((u) => !u.includes('api-partner.spotify.com') && !u.includes('get_access_token')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Official Spotify flow & renderer contain zero deleted legacy routes or private Web Player endpoints', () => {
  const checkedFiles = [
    'src/main/browser-login/external-pkce-auth.js',
    'src/main/browser-login/external-api-client.js',
    'src/main/browser-login/external-session-service.js',
    'src/main/browser-login/integration-config.js',
    'src/renderer/modules/import.js',
    'src/renderer/modules/integration-center.js',
    'src/renderer/welcome.html'
  ];

  const forbidden = [
    '/api/spotify-auth-start',
    '/api/spotify-callback',
    '/api/spotify-library',
    '/api/spotify-import',
    'api-partner.spotify.com',
    'secretDict.json'
  ];

  for (const rel of checkedFiles) {
    const raw = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    // Strip JS line/block comments so explanatory "Never use ..." comments do not false-positive
    const codeOnly = rel.endsWith('.js')
      ? raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
      : raw;
    for (const token of forbidden) {
      assert.equal(codeOnly.includes(token), false, `${rel} must not reference ${token}`);
    }
  }
});

// ============================================================================
// 2. YTM System Browser Handoff, Pairing Lifecycle, Opaque profileId & IPC Guards
// ============================================================================

test('YTM: system browser URL allowlist, pairing lifecycle, pinned origin, replay, stale operationId, and opaque profileId import', async () => {
  // System browser allowlist
  assert.equal(resolveSystemBrowserTargetUrl(BrowserLoginTarget.YOUTUBE), 'https://music.youtube.com/');
  assert.equal(resolveSystemBrowserTargetUrl(BrowserLoginTarget.EXTERNAL_WEB), 'https://open.spotify.com/');
  assert.throws(() => resolveSystemBrowserTargetUrl('https://evil.example/'));
  assert.throws(() => resolveSystemBrowserTargetUrl('UNKNOWN'));

  const repo = new BrowserProfileRepository({
    discoverProfiles: async (target) => [{
      browser: 'Firefox',
      type: 'gecko',
      profileName: 'default-release',
      profilePath: 'C:\\Fake\\Firefox\\default-release',
      isDefault: true,
      requiresExtension: false,
      status: RepositoryStatus.COOKIES_FOUND,
      target
    }]
  });

  const ytmSvc = new BrowserLoginService({
    isPackaged: true,
    profileRepository: repo
  });

  // Pairing lifecycle with pinned ID, unknown Chrome/Firefox rejection, nonce check, replay guard, stale cancel
  const session = await ytmSvc.startPairingSession(() => {}, () => {}, { operationId: 'ytm-op-1', timeoutMs: 5000 });
  try {
    assert.equal(session.operationId, 'ytm-op-1');
    assert.equal(ytmSvc.cancelPairingSession('stale-op-id'), false);
    assert.equal(ytmSvc.activePairingServer.active, true);

    // Unknown Chrome ID, Firefox UUID, Origin: null rejected in packaged mode
    for (const badOrigin of [
      'null',
      'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      'moz-extension://12345678-1234-1234-1234-123456789abc'
    ]) {
      const denied = await sendRawHttpRequest({
        port: session.port,
        headers: {
          Host: `127.0.0.1:${session.port}`,
          Origin: badOrigin,
          'Content-Type': 'application/json',
          'X-Eclipse-Nonce': session.nonce
        },
        body: JSON.stringify({ target: BrowserLoginTarget.YOUTUBE, cookies: [] })
      });
      assert.equal(denied.status, 403, `Expected 403 for ${badOrigin}`);
    }

    // Wrong nonce rejected with 401 for pinned extension ID
    const badNonce = await sendRawHttpRequest({
      port: session.port,
      headers: {
        Host: `127.0.0.1:${session.port}`,
        Origin: `chrome-extension://${DEFAULT_TRUSTED_CHROME_EXTENSION_ID}`,
        'Content-Type': 'application/json',
        'X-Eclipse-Nonce': 'f'.repeat(64)
      },
      body: JSON.stringify({ target: BrowserLoginTarget.YOUTUBE, cookies: [] })
    });
    assert.equal(badNonce.status, 401);

    // Verification failure on cookie payload returns 400 (no premature Connected)
    const oldFetch = global.fetch;
    global.fetch = async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ code: 'UNAUTHORIZED', error: 'Invalid YTM cookies' })
    });
    try {
      const verifyFail = await sendRawHttpRequest({
        port: session.port,
        headers: {
          Host: `127.0.0.1:${session.port}`,
          Origin: `chrome-extension://${DEFAULT_TRUSTED_CHROME_EXTENSION_ID}`,
          'Content-Type': 'application/json',
          'X-Eclipse-Nonce': session.nonce
        },
        body: JSON.stringify({
          target: BrowserLoginTarget.YOUTUBE,
          cookies: [{ name: 'SAPISID', value: 'bad-sapisid', domain: '.youtube.com', secure: true }]
        })
      });
      assert.equal(verifyFail.status, 400);
      assert.equal(verifyFail.json.success, false);

      // Replay rejected
      const replay = await sendRawHttpRequest({
        port: session.port,
        headers: {
          Host: `127.0.0.1:${session.port}`,
          Origin: `chrome-extension://${DEFAULT_TRUSTED_CHROME_EXTENSION_ID}`,
          'Content-Type': 'application/json',
          'X-Eclipse-Nonce': session.nonce
        },
        body: JSON.stringify({
          target: BrowserLoginTarget.YOUTUBE,
          cookies: [{ name: 'SAPISID', value: 'bad-sapisid', domain: '.youtube.com', secure: true }]
        })
      });
      assert.equal(replay.status, 400);
      assert.equal(replay.json.error, BrowserLoginFailure.PAIRING_REPLAYED);
    } finally {
      global.fetch = oldFetch;
    }

    assert.equal(ytmSvc.cancelPairingSession('ytm-op-1'), true);
    assert.equal(ytmSvc.activePairingServer, null);
  } finally {
    ytmSvc.cancelPairingSession();
  }

  // Opaque profileId import: rejects raw object / profilePath / stale / blank IDs
  const profiles = await ytmSvc.getProfiles(BrowserLoginTarget.YOUTUBE);
  assert.equal(profiles.length, 1);
  assert.match(profiles[0].profileId, /^prof_/);
  assert.equal(profiles[0].profilePath, undefined);
  assert.equal(JSON.stringify(profiles).includes('C:\\Fake\\Firefox'), false);

  await assert.rejects(
    () => ytmSvc.importFromProfileId({ profilePath: 'C:\\Fake\\Firefox\\default-release' }),
    (err) => err instanceof BrowserLoginException && err.reason === BrowserLoginFailure.INVALID_DATA
  );
  await assert.rejects(
    () => ytmSvc.importFromProfileId('   '),
    (err) => err instanceof BrowserLoginException && err.reason === BrowserLoginFailure.INVALID_DATA
  );
  await assert.rejects(
    () => ytmSvc.importFromProfileId('prof_stale_unknown'),
    (err) => err instanceof BrowserLoginException && err.reason === BrowserLoginFailure.INVALID_DATA
  );
});

test('IPC security: real isValidMainWindowIpcSender rejects wrong sender, iframe, and destroyed window; handlers reject profilePath', async () => {
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'main.js'), 'utf8');
  const fnStart = mainSrc.indexOf('function isValidMainWindowIpcSender(event)');
  assert.ok(fnStart !== -1, 'isValidMainWindowIpcSender must exist in main.js');
  const openBrace = mainSrc.indexOf('{', fnStart);
  assert.ok(openBrace !== -1);
  let depth = 0;
  let fnEnd = -1;
  for (let i = openBrace; i < mainSrc.length; i += 1) {
    if (mainSrc[i] === '{') depth += 1;
    else if (mainSrc[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        fnEnd = i + 1;
        break;
      }
    }
  }
  assert.ok(fnEnd !== -1, 'Could not find closing brace for isValidMainWindowIpcSender');
  const fnCode = mainSrc.slice(fnStart, fnEnd);

  const mainFrame = { id: 'main' };
  const subFrame = { id: 'iframe' };
  const wc = { mainFrame, isDestroyed: () => false };
  const otherWc = { mainFrame, isDestroyed: () => false };

  const sandbox = { mainWindow: { isDestroyed: () => false, webContents: wc } };
  vm.runInNewContext(fnCode, sandbox);
  const check = sandbox.isValidMainWindowIpcSender;

  assert.equal(check({ sender: wc, senderFrame: mainFrame }), true);
  assert.equal(check({ sender: otherWc, senderFrame: mainFrame }), false);
  assert.equal(check({ sender: wc, senderFrame: subFrame }), false);
  sandbox.mainWindow = { isDestroyed: () => true, webContents: wc };
  assert.equal(check({ sender: wc, senderFrame: mainFrame }), false);

  // Extract exact browser-login:import-profile handler via parenthesis depth matching
  const hStart = mainSrc.indexOf("ipcMain.handle('browser-login:import-profile'");
  assert.ok(hStart !== -1);
  const openParen = mainSrc.indexOf('(', hStart);
  let pDepth = 0;
  let hEnd = -1;
  for (let i = openParen; i < mainSrc.length; i += 1) {
    if (mainSrc[i] === '(') pDepth += 1;
    else if (mainSrc[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        hEnd = i + 1;
        break;
      }
    }
  }
  assert.ok(hEnd !== -1);
  const handlerSnippet = mainSrc.slice(hStart, hEnd) + ';';

  // Confirm external-session:start-pkce does not spread arbitrary caller payload
  const pkceStart = mainSrc.indexOf("ipcMain.handle('external-session:start-pkce'");
  assert.ok(pkceStart !== -1);
  const pkceSnippet = mainSrc.slice(pkceStart, pkceStart + 1400);
  assert.equal(pkceSnippet.includes('...payload'), false, 'external-session:start-pkce must not spread raw payload');

  let importHandler = null;
  let serviceCalls = 0;
  vm.runInNewContext(handlerSnippet, {
    ipcMain: { handle: (ch, fn) => { if (ch === 'browser-login:import-profile') importHandler = fn; } },
    isValidMainWindowIpcSender: (ev) => ev && ev.authorized === true,
    BrowserLoginTarget,
    serverPort: 38472,
    YT_LOGOUT_FLAG: path.join(os.tmpdir(), 'never-exists-yt-flag'),
    fs,
    browserLoginService: {
      ytmAuthUrl: '',
      importFromProfileId: async () => { serviceCalls += 1; return { success: true, account: { id: '1' } }; }
    }
  });

  const unauthRes = await importHandler({ authorized: false }, { profileId: 'prof_1' });
  assert.equal(unauthRes.success, false);
  assert.equal(unauthRes.error, 'UNAUTHORIZED_IPC_SENDER');

  const pathInjectRes = await importHandler({ authorized: true }, { profileId: 'prof_1', profilePath: 'C:\\Secret\\Cookies' });
  assert.equal(pathInjectRes.success, false);
  assert.equal(serviceCalls, 0);

  const validRes = await importHandler({ authorized: true }, { profileId: 'prof_1', operationId: 'op-1' });
  assert.equal(validRes.success, true);
  assert.equal(serviceCalls, 1);
});

// ============================================================================
// 3. UI / DOM Regression Harness (index.html + integration-center.js)
// ============================================================================

test('UI regression: index.html has zero duplicate IDs, proper script/modal order, all 3 Connect buttons, and intact public imports', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  const dupes = [];
  for (const id of ids) {
    if (seen.has(id)) dupes.push(id);
    seen.add(id);
  }
  assert.deepEqual(dupes, [], `Duplicate IDs found in index.html: ${dupes.join(', ')}`);

  const dlgPos = html.indexOf('id="integration-center-dialog"');
  const appScriptPos = html.indexOf('<script src="app.js">');
  const bridgeScriptPos = html.indexOf('<script src="ui/integration-bridge.js">');
  const icScriptPos = html.indexOf('<script src="modules/integration-center.js">');
  const importScriptPos = html.indexOf('<script src="modules/import.js">');

  assert.ok(dlgPos !== -1 && appScriptPos !== -1 && dlgPos < appScriptPos, '#integration-center-dialog must precede app.js');
  assert.ok(bridgeScriptPos !== -1 && icScriptPos !== -1 && importScriptPos !== -1);
  assert.ok(bridgeScriptPos < icScriptPos && icScriptPos < importScriptPos, 'integration-center.js must load between integration-bridge.js and import.js');

  for (const requiredId of [
    'btn-settings-connect-ytm',
    'btn-open-external-session',
    'btn-settings-connect-soundcloud',
    'btn-open-spotify-import',
    'btn-open-sc-import',
    'ic-sp-include-library'
  ]) {
    assert.ok(seen.has(requiredId), `Missing required element #${requiredId}`);
  }

  // Confirm YTM and Spotify Settings buttons route to IntegrationCenter.open(...)
  const importSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'modules', 'import.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');
  assert.ok(importSrc.includes("IntegrationCenter.open('youtube')"));
  assert.ok(appSrc.includes("IntegrationCenter.open('spotify')"));
});

test('UI harness: integration-center.js renders all 12 states, ignores stale operationId, disables SoundCloud on BLOCKED_CONFIG, and avoids duplicate listeners on reopen', async () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  const icSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'modules', 'integration-center.js'), 'utf8');
  assert.equal(/\blocalStorage\b/.test(icSrc), false, 'integration-center.js must not use localStorage');
  assert.equal(/\bprofilePath\b/.test(icSrc), false, 'integration-center.js must not reference profilePath');

  class HTMLElement {}
  const els = new Map();
  function makeEl(id) {
    const classes = new Set(id === 'integration-center-dialog' ? ['modal-backdrop', 'hidden'] : []);
    const listeners = new Map();
    const attrs = new Map();
    const el = Object.assign(new HTMLElement(), {
      id,
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      innerHTML: '',
      style: {},
      dataset: {},
      offsetParent: {},
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, force) => {
          const next = force === undefined ? !classes.has(c) : Boolean(force);
          if (next) classes.add(c); else classes.delete(c);
          return next;
        },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) || null,
      removeAttribute: (k) => attrs.delete(k),
      appendChild: () => {},
      closest: () => null,
      querySelectorAll: () => [],
      focus: () => { doc.activeElement = el; },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      listenerCount: (ev) => (listeners.get(ev) || []).length,
      dispatch: async (ev, eventObj = {}) => {
        const list = listeners.get(ev) || [];
        for (const fn of list) {
          await fn({ target: el, preventDefault: () => {}, stopPropagation: () => {}, ...eventObj });
        }
      }
    });
    return el;
  }

  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    if (!els.has(m[1])) els.set(m[1], makeEl(m[1]));
  }

  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    activeElement: null,
    getElementById: (id) => els.get(id) || null,
    createElement: () => makeEl('dynamic'),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    }
  };

  let spStateCb = null;
  let ytmPairCb = null;
  let scStateCb = null;
  let startPkceCalls = 0;

  const win = {
    HTMLElement,
    dispatchEvent: () => {},
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    electronAPI: {
      integrationGetAllStatuses: async () => ({
        youtube: {
          ytmConnected: false,
          state: 'DISCONNECTED',
          googleDataOAuth: { hasRefreshToken: true }
        },
        spotify: {
          connected: false,
          state: 'CONFIG_REQUIRED',
          clientIdConfigured: false,
          legacyWebSessionPreserved: false
        },
        soundcloud: {
          provider: 'soundcloud',
          state: 'CONFIG_REQUIRED',
          status: 'BLOCKED_CONFIG',
          connected: false,
          configured: false,
          message: 'SoundCloud account login requires an Eclipse OAuth broker server.'
        }
      }),
      externalSessionGetConfig: async () => ({ configured: true, clientId: VALID_CLIENT_ID }),
      externalSessionSetClientId: async () => ({ ok: true, configured: true }),
      externalSessionStartPkce: async () => {
        startPkceCalls += 1;
        return { success: true, state: 'WAITING_FOR_CALLBACK' };
      },
      externalSessionCancelPairing: async () => ({ success: true }),
      browserLoginGetProfiles: async () => ({ profiles: [] }),
      browserLoginStartPairing: async ({ operationId }) => ({ success: true, port: 41000, nonce: 'a'.repeat(64), expiresAt: Date.now() + 60000, operationId }),
      browserLoginCancelPairing: async () => ({ success: true }),
      onBrowserLoginPairingResult: (cb) => { ytmPairCb = cb; return () => {}; },
      onExternalSessionState: (cb) => { spStateCb = cb; return () => {}; },
      onExternalSessionResult: () => () => {},
      onSoundCloudState: (cb) => { scStateCb = cb; return () => {}; }
    }
  };

  vm.runInNewContext(icSrc, {
    window: win,
    document: doc,
    HTMLElement,
    CustomEvent: win.CustomEvent,
    navigator: {},
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout
  });

  await new Promise((r) => setTimeout(r, 20));
  const ic = win.IntegrationCenter;
  assert.ok(ic, 'IntegrationCenter must be exposed on window');

  // SoundCloud Connect button is wired directly to IntegrationCenter.open('soundcloud')
  await els.get('btn-settings-connect-soundcloud').dispatch('click');
  assert.equal(els.get('integration-center-dialog').classList.contains('visible'), true);
  assert.equal(els.get('ic-tab-soundcloud').getAttribute('aria-selected'), 'true');
  assert.equal(els.get('ic-sc-connect').disabled, true);
  assert.match(els.get('ic-sc-config-banner').textContent, /OAuth broker server/i);

  // Google Data OAuth badge renders separately from ytmConnected
  assert.match(els.get('ic-ytm-google-oauth-badge').textContent, /Authorized/i);
  assert.equal(ic.getState('youtube').connected, false);

  // All 12 states render cleanly in Spotify state badge
  const all12 = [
    'DISCONNECTED', 'CONFIG_REQUIRED', 'READY', 'OPENING_BROWSER',
    'WAITING_FOR_USER', 'WAITING_FOR_CALLBACK', 'PAIRING', 'VERIFYING',
    'CONNECTED', 'REAUTH_REQUIRED', 'CANCELLED', 'ERROR'
  ];
  assert.deepEqual(Object.keys(ic.STATES).sort(), [...all12].sort());
  for (const st of all12) {
    spStateCb({
      state: st,
      connected: st === 'CONNECTED',
      clientIdConfigured: st !== 'CONFIG_REQUIRED',
      legacyWebSessionPreserved: false
    });
    assert.equal(els.get('ic-sp-state-badge').dataset.state, st, `Badge did not render state ${st}`);
  }

  // Reopen 3 times -> close via Escape -> confirm zero duplicate listeners
  ic.open('spotify');
  ic.close();
  ic.open('youtube');
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} });
  }
  assert.equal(els.get('integration-center-dialog').classList.contains('visible'), false);
  ic.open('spotify');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(els.get('ic-sp-connect').listenerCount('click'), 1);
  assert.equal(els.get('ic-sp-cancel').listenerCount('click'), 1);
  assert.equal((docListeners.get('keydown') || []).length, 1);

  // Stale operationId event must be ignored after starting a new Spotify Connect flow
  els.get('ic-sp-client-id').value = VALID_CLIENT_ID;
  await els.get('ic-sp-connect').dispatch('click');
  assert.equal(startPkceCalls, 1);
  const currentOpId = ic.getState('spotify').operationId;
  assert.ok(currentOpId);
  spStateCb({ operationId: 'stale-old-op', state: 'ERROR', error: 'Should be ignored' });
  assert.equal(ic.getState('spotify').state, 'WAITING_FOR_CALLBACK');

  // Cancel ignores subsequent delayed events for the cancelled operationId
  await els.get('ic-sp-cancel').dispatch('click');
  assert.equal(ic.getState('spotify').state, 'CANCELLED');
  spStateCb({ operationId: currentOpId, state: 'CONNECTED', connected: true });
  assert.equal(ic.getState('spotify').connected, false);
  assert.equal(ic.getState('spotify').state, 'CANCELLED');

  // Stale YTM callback ignored while a newer pairing operation is active
  await els.get('ic-ytm-start-pairing').dispatch('click');
  const activeYtmOp = ic.getState('youtube').operationId;
  assert.ok(activeYtmOp);
  ytmPairCb({ operationId: 'ytm-stale', success: true, account: { displayName: 'Stale' } });
  assert.equal(ic.getState('youtube').connected, false);
  assert.equal(ic.getState('youtube').state, 'PAIRING');
  await els.get('ic-ytm-cancel-pairing').dispatch('click');
  assert.equal(ic.getState('youtube').state, 'CANCELLED');
  ytmPairCb({ operationId: activeYtmOp, success: true, account: { displayName: 'Too Late' } });
  assert.equal(ic.getState('youtube').connected, false);
  // Triggering SoundCloud listener while blocked stays CONFIG_REQUIRED
  scStateCb({ state: 'CONFIG_REQUIRED', status: 'BLOCKED_CONFIG', configured: false, connected: false });
  assert.equal(els.get('ic-sc-connect').disabled, true);

  // Failed SoundCloud reconnect while already connected must surface ERROR instead of masking as Connected
  scStateCb({ configured: true, connected: true, success: false, error: 'Broker rejected reconnect' });
  assert.equal(els.get('ic-sc-state-badge').dataset.state, 'ERROR');
  assert.match(els.get('ic-sc-message').textContent, /Broker rejected reconnect/);
});
