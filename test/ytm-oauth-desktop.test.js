// test/ytm-oauth-desktop.test.js
// language: JavaScript (CommonJS) / file: test/ytm-oauth-desktop.test.js / runtime: Node.js Test Runner / target: Eclipse PC
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_SCOPES,
  OAUTH_TOKEN_URL,
  OAUTH_REVOKE_URL,
  OAUTH_CLIENT_SECRET_ENV,
  createCodeVerifier,
  createCodeChallenge,
  createOAuthState,
  createAuthorizationUrl,
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeToken
} = require('../src/main/google-oauth');

const {
  YTM_OAUTH_CAPABILITIES,
  YTM_OAUTH_LIMITATIONS,
  fetchChannelIdentity,
  fetchYouTubeLibrary
} = require('../src/main/youtube-data');

const {
  YtmOAuthDesktop,
  OAUTH_IPC_CHANNELS,
  parseStrictCallbackRequest,
  readGoogleOAuthVault,
  writeGoogleOAuthVault,
  removeGoogleOAuthVault
} = require('../src/main/browser-login/ytm-oauth-desktop');

const { ProviderAuthService } = require('../src/main/browser-login/provider-auth-service');
const { SessionLoginWindow } = require('../src/main/browser-login/session-login-window');

function rawHttpGet({ host = '127.0.0.1', port, path: reqPath, headers = {}, method = 'GET' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: headers === null ? {} : { Host: `${host}:${port}`, ...headers }
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function sendWithoutHostHeader(port, reqPath, httpVersion = '1.0') {
  return new Promise((resolve, reject) => {
    const net = require('node:net');
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(`GET ${reqPath} HTTP/${httpVersion}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => {
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      resolve({ statusCode: m ? Number(m[1]) : 0, raw: data });
    });
    socket.on('error', reject);
  });
}

function createFakeElectronMocks() {
  const ipcListeners = new Map();
  const ipcMain = {
    on(channel, fn) {
      if (!ipcListeners.has(channel)) ipcListeners.set(channel, []);
      ipcListeners.get(channel).push(fn);
    },
    removeListener(channel, fn) {
      const list = ipcListeners.get(channel) || [];
      ipcListeners.set(channel, list.filter((item) => item !== fn));
    },
    emitFrom(channel, event, ...args) {
      for (const fn of (ipcListeners.get(channel) || []).slice()) {
        fn(event, ...args);
      }
    },
    listenerCount(channel) {
      return (ipcListeners.get(channel) || []).length;
    }
  };

  const createdWindows = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.options = opts;
      this.destroyed = false;
      this.shown = false;
      this.sentMessages = [];
      this.loadedFile = null;
      this.windowOpenResult = null;
      this.willNavigateHandler = null;
      const mainFrame = { id: 'main-frame' };
      this.webContents = {
        mainFrame,
        isDestroyed: () => this.destroyed,
        send: (channel, payload) => {
          this.sentMessages.push({ channel, payload });
        },
        setWindowOpenHandler: (fn) => {
          this.windowOpenResult = fn({ url: 'https://evil.example' });
        },
        on: (ev, fn) => {
          if (ev === 'will-navigate') this.willNavigateHandler = fn;
        }
      };
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    show() { this.shown = true; }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
    close() { this.destroy(); }
    async loadFile(filePath) {
      this.loadedFile = filePath;
      this.emit('ready-to-show');
    }
  }

  return { ipcMain, FakeBrowserWindow, createdWindows };
}

function createFakeSafeStorage(available = true) {
  const prefix = Buffer.from('ENC1:', 'utf8');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (str) => {
      if (!available) throw new Error('encryption unavailable');
      return Buffer.concat([prefix, Buffer.from(String(str), 'utf8').map((b) => b ^ 0x5a)]);
    },
    decryptString: (buf) => {
      if (!available) throw new Error('decryption unavailable');
      if (!Buffer.isBuffer(buf) || !buf.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('invalid ciphertext');
      }
      return Buffer.from(buf.subarray(prefix.length).map((b) => b ^ 0x5a)).toString('utf8');
    }
  };
}

test('Google OAuth authorization URL enforces minimal scope, PKCE S256, CSPRNG state, and loopback redirect', () => {
  assert.deepEqual(GOOGLE_SCOPES, ['https://www.googleapis.com/auth/youtube.readonly']);
  const v1 = createCodeVerifier();
  const v2 = createCodeVerifier();
  const s1 = createOAuthState();
  const s2 = createOAuthState();
  assert.notEqual(v1, v2);
  assert.notEqual(s1, s2);
  assert.ok(v1.length >= 43);
  assert.ok(s1.length >= 43);

  const challenge = createCodeChallenge(v1);
  assert.equal(challenge, crypto.createHash('sha256').update(v1).digest('base64url'));

  const authUrl = new URL(createAuthorizationUrl({
    redirectUri: 'http://127.0.0.1:51234/oauth2callback',
    state: s1,
    codeChallenge: challenge
  }));
  assert.equal(authUrl.origin, 'https://accounts.google.com');
  assert.equal(authUrl.pathname, '/o/oauth2/v2/auth');
  assert.equal(authUrl.searchParams.get('client_id'), GOOGLE_CLIENT_ID);
  assert.equal(authUrl.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.readonly');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authUrl.searchParams.get('code_challenge'), challenge);
  assert.equal(authUrl.searchParams.get('state'), s1);
  assert.equal(authUrl.searchParams.get('response_type'), 'code');

  // Reject non-loopback or non-exact redirect URIs
  for (const badUri of [
    'http://0.0.0.0:51234/oauth2callback',
    'http://localhost:51234/oauth2callback',
    'http://127.0.0.1:51234/oauth2callback/',
    'http://127.0.0.1:51234/other',
    'https://evil.example/oauth2callback',
    'http://127.0.0.1:51234/oauth2callback?foo=bar'
  ]) {
    assert.throws(() => createAuthorizationUrl({ redirectUri: badUri, state: s1, codeChallenge: challenge }));
  }
});

test('Token exchange and refresh handle optional ECLIPSE_GOOGLE_CLIENT_SECRET, redirect:error, and OAUTH_CLIENT_SECRET_REQUIRED', async () => {
  const prevSecret = process.env[OAUTH_CLIENT_SECRET_ENV];
  try {
    delete process.env[OAUTH_CLIENT_SECRET_ENV];

    const seen = [];
    const fetchNoSecret = async (url, opts) => {
      seen.push({ url, opts, params: new URLSearchParams(opts.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-a', refresh_token: 'ref-a', expires_in: 3600 })
      };
    };

    await exchangeAuthorizationCode({
      code: 'auth-code-123',
      redirectUri: 'http://127.0.0.1:49999/oauth2callback',
      codeVerifier: 'verifier-secret-value'
    }, fetchNoSecret);
    assert.equal(seen[0].url, OAUTH_TOKEN_URL);
    assert.equal(seen[0].opts.redirect, 'error');
    assert.equal(seen[0].params.get('client_secret'), null);

    // With env secret set
    process.env[OAUTH_CLIENT_SECRET_ENV] = 'runtime-env-secret-xyz';
    await refreshAccessToken('ref-token-xyz', fetchNoSecret);
    assert.equal(seen[1].opts.redirect, 'error');
    assert.equal(seen[1].params.get('client_secret'), 'runtime-env-secret-xyz');

    // HTTP 400 missing client_secret -> structured OAUTH_CLIENT_SECRET_REQUIRED
    delete process.env[OAUTH_CLIENT_SECRET_ENV];
    const fetchMissingSecret = async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_request', error_description: 'client_secret is missing.' })
    });
    await assert.rejects(
      () => exchangeAuthorizationCode({
        code: 'code-xyz',
        redirectUri: 'http://127.0.0.1:49999/oauth2callback',
        codeVerifier: 'verifier-xyz'
      }, fetchMissingSecret),
      (err) => {
        assert.equal(err.code, 'OAUTH_CLIENT_SECRET_REQUIRED');
        assert.match(err.message, /ECLIPSE_GOOGLE_CLIENT_SECRET/);
        assert.doesNotMatch(err.message, /code-xyz|verifier-xyz/);
        return true;
      }
    );

    // Refresh invalid_grant redacts secrets
    const secretVal = 'super-secret-refresh-token-999';
    const fetchRefreshFail = async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'invalid_grant', error_description: `Bad refresh_token=${secretVal}` })
    });
    await assert.rejects(
      () => refreshAccessToken(secretVal, fetchRefreshFail),
      (err) => {
        assert.equal(err.code, 'OAUTH_INVALID_GRANT');
        assert.equal(err.message.includes(secretVal), false);
        return true;
      }
    );
  } finally {
    if (prevSecret === undefined) delete process.env[OAUTH_CLIENT_SECRET_ENV];
    else process.env[OAUTH_CLIENT_SECRET_ENV] = prevSecret;
  }
});

test('revokeToken uses HTTPS revoke endpoint, redirect:error, and never throws secrets', async () => {
  const skipped = await revokeToken('', async () => assert.fail('should not fetch'));
  assert.deepEqual(skipped, { revoked: false, skipped: true });

  let captured = null;
  const ok = await revokeToken('secret-tok-123', async (url, opts) => {
    captured = { url, opts };
    return { ok: true, status: 200 };
  });
  assert.deepEqual(ok, { revoked: true, status: 200 });
  assert.equal(captured.url, OAUTH_REVOKE_URL);
  assert.equal(captured.opts.method, 'POST');
  assert.equal(captured.opts.redirect, 'error');
  assert.equal(new URLSearchParams(captured.opts.body).get('token'), 'secret-tok-123');

  const netErr = await revokeToken('secret-tok-456', async () => {
    const e = new Error('failed with secret-tok-456');
    e.code = 'ECONNRESET';
    throw e;
  });
  assert.equal(netErr.revoked, false);
  assert.equal(JSON.stringify(netErr).includes('secret-tok-456'), false);
});

test('parseStrictCallbackRequest rejects invalid paths, fragments, duplicates, unexpected and huge params', () => {
  assert.equal(parseStrictCallbackRequest('/oauth2callback?state=abc&code=123').ok, true);
  assert.equal(parseStrictCallbackRequest('/oauth2callback/?state=abc&code=123').status, 404);
  assert.equal(parseStrictCallbackRequest('/favicon.ico').status, 404);
  assert.equal(parseStrictCallbackRequest('/oauth2callback#state=abc').status, 400);
  assert.equal(parseStrictCallbackRequest('/oauth2callback?state=a&state=b&code=1').reason, 'DUPLICATE_PARAM');
  assert.equal(parseStrictCallbackRequest('/oauth2callback?state=a&evil=1').reason, 'UNEXPECTED_PARAM');
  assert.equal(parseStrictCallbackRequest(`/oauth2callback?state=${'a'.repeat(5000)}`).reason, 'QUERY_TOO_LARGE');
  assert.equal(parseStrictCallbackRequest(`/oauth2callback?state=ok&code=${'x'.repeat(2500)}`).reason, 'PARAM_TOO_LARGE');
});

test('YtmOAuthDesktop enforces strict loopback checks, single-use callback, replay rejection, phases, and companion IPC guards', async () => {
  const { ipcMain, FakeBrowserWindow, createdWindows } = createFakeElectronMocks();
  const phases = [];
  let openedUrl = null;
  let capturedExchange = null;

  const flow = new YtmOAuthDesktop({
    operationId: 'op-oauth-1',
    shell: {
      openExternal: async (url) => { openedUrl = url; }
    },
    ipcMain,
    BrowserWindow: FakeBrowserWindow,
    exchangeCode: async (params) => {
      capturedExchange = params;
      return { access_token: 'access-abc', refresh_token: 'refresh-def', expires_in: 3600 };
    },
    onPhase: (phase, info) => phases.push(info.ytmPhase)
  });

  const promise = flow.open();
  try {
    // Wait until loopback server starts and browser URL is emitted
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(openedUrl);
    const authUrl = new URL(openedUrl);
    const redirectUri = new URL(authUrl.searchParams.get('redirect_uri'));
    assert.equal(redirectUri.hostname, '127.0.0.1');
    assert.equal(redirectUri.pathname, '/oauth2callback');
    const port = Number(redirectUri.port);
    const state = authUrl.searchParams.get('state');

    // Verify hardened BrowserWindow flags
    assert.equal(createdWindows.length, 1);
    const win = createdWindows[0];
    assert.equal(win.options.webPreferences.sandbox, true);
    assert.equal(win.options.webPreferences.contextIsolation, true);
    assert.equal(win.options.webPreferences.nodeIntegration, false);
    assert.equal(win.options.webPreferences.webSecurity, true);
    assert.equal(win.options.webPreferences.devTools, false);
    assert.equal(win.options.webPreferences.webviewTag, false);
    assert.deepEqual(win.windowOpenResult, { action: 'deny' });

    // Unauthorized IPC sender must be ignored
    ipcMain.emitFrom(OAUTH_IPC_CHANNELS.CANCEL, { sender: {}, senderFrame: {} });
    assert.equal(flow.isActive(), true);

    // Missing Host header -> HTTP/1.0 hits our handler (403 fail closed); HTTP/1.1 rejected by Node parser (400)
    const noHost10 = await sendWithoutHostHeader(port, `/oauth2callback?state=${encodeURIComponent(state)}&code=bad`, '1.0');
    assert.equal(noHost10.statusCode, 403);
    const noHost11 = await sendWithoutHostHeader(port, `/oauth2callback?state=${encodeURIComponent(state)}&code=bad`, '1.1');
    assert.ok(noHost11.statusCode === 400 || noHost11.statusCode === 403);

    // Wrong Host header -> 403
    const badHost = await rawHttpGet({ port, path: `/oauth2callback?state=${encodeURIComponent(state)}&code=bad`, headers: { Host: 'evil.example' } });
    assert.equal(badHost.statusCode, 403);

    // Wrong method -> 405
    const badMethod = await rawHttpGet({ port, path: `/oauth2callback?state=${encodeURIComponent(state)}&code=bad`, method: 'POST' });
    assert.equal(badMethod.statusCode, 405);

    // Invalid path -> 404
    const badPath = await rawHttpGet({ port, path: `/oauth2callback/?state=${encodeURIComponent(state)}&code=bad` });
    assert.equal(badPath.statusCode, 404);

    // Duplicate state -> 400
    const dupState = await rawHttpGet({ port, path: `/oauth2callback?state=${encodeURIComponent(state)}&state=x&code=1` });
    assert.equal(dupState.statusCode, 400);

    // Wrong state -> 400
    const wrongState = await rawHttpGet({ port, path: `/oauth2callback?state=wrong-state-value&code=1` });
    assert.equal(wrongState.statusCode, 400);

    // Valid single-use callback -> 200
    const okRes = await rawHttpGet({ port, path: `/oauth2callback?state=${encodeURIComponent(state)}&code=valid-code-999` });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.headers['cache-control'], 'no-store');
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(okRes.headers['referrer-policy'], 'no-referrer');
    assert.equal(okRes.body.includes('valid-code-999'), false);

    const result = await promise;
    assert.equal(result.provider, 'youtube');
    assert.equal(result.authMode, 'google_oauth_desktop');
    assert.equal(result.tokens.accessToken, 'access-abc');
    assert.equal(result.tokens.refreshToken, 'refresh-def');
    assert.equal(capturedExchange.code, 'valid-code-999');
    assert.equal(
      crypto.createHash('sha256').update(capturedExchange.codeVerifier).digest('base64url'),
      authUrl.searchParams.get('code_challenge')
    );

    // Replay attempt after server closed fails (connection refused or 409)
    await assert.rejects(() => rawHttpGet({ port, path: `/oauth2callback?state=${encodeURIComponent(state)}&code=valid-code-999` }));

    // Phases include exact contract names
    assert.ok(phases.includes('opening_browser'));
    assert.ok(phases.includes('waiting_for_authorization'));
    assert.ok(phases.includes('callback_received'));
    assert.ok(phases.includes('exchanging_token'));

    // Zero secrets leaked to companion renderer
    const sentJson = JSON.stringify(win.sentMessages);
    assert.equal(sentJson.includes('access-abc'), false);
    assert.equal(sentJson.includes('refresh-def'), false);
    assert.equal(sentJson.includes('valid-code-999'), false);
    assert.equal(sentJson.includes(capturedExchange.codeVerifier), false);
    assert.equal(sentJson.includes(state), false);
  } finally {
    flow.close();
  }
  await promise.catch(() => {});
  assert.equal(ipcMain.listenerCount(OAUTH_IPC_CHANNELS.CANCEL), 0);
  assert.equal(ipcMain.listenerCount(OAUTH_IPC_CHANNELS.CLOSE), 0);
  assert.equal(ipcMain.listenerCount(OAUTH_IPC_CHANNELS.RETRY), 0);
});

test('YtmOAuthDesktop supports cancel, access_denied, and timeout teardown', async () => {
  // 1. Cancel via IPC
  const mocks = createFakeElectronMocks();
  const flowCancel = new YtmOAuthDesktop({
    shell: { openExternal: async () => {} },
    ipcMain: mocks.ipcMain,
    BrowserWindow: mocks.FakeBrowserWindow
  });
  const pCancel = flowCancel.open();
  const pCancelAssert = assert.rejects(pCancel, (err) => err.cancelled === true && err.code === 'LOGIN_WINDOW_CANCELLED');
  try {
    await new Promise((r) => setTimeout(r, 40));
    const win = mocks.createdWindows[0];
    mocks.ipcMain.emitFrom(OAUTH_IPC_CHANNELS.CANCEL, { sender: win.webContents, senderFrame: win.webContents.mainFrame });
    await pCancelAssert;
  } finally {
    flowCancel.close();
  }
  assert.equal(mocks.ipcMain.listenerCount(OAUTH_IPC_CHANNELS.CANCEL), 0);

  // 2. access_denied callback
  let deniedUrl = null;
  const flowDenied = new YtmOAuthDesktop({
    shell: { openExternal: async (u) => { deniedUrl = u; } },
    disableCompanionWindow: true
  });
  const pDenied = flowDenied.open();
  const pDeniedAssert = assert.rejects(pDenied, (err) => err.cancelled === true && err.code === 'LOGIN_WINDOW_CANCELLED');
  try {
    await new Promise((r) => setTimeout(r, 40));
    const dUrl = new URL(deniedUrl);
    const dPort = Number(new URL(dUrl.searchParams.get('redirect_uri')).port);
    const dState = dUrl.searchParams.get('state');
    const dRes = await rawHttpGet({ port: dPort, path: `/oauth2callback?state=${encodeURIComponent(dState)}&error=access_denied` });
    assert.equal(dRes.statusCode, 200);
    await pDeniedAssert;
  } finally {
    flowDenied.close();
  }

  // 3. Timeout
  const flowTimeout = new YtmOAuthDesktop({
    shell: { openExternal: async () => {} },
    timeoutMs: 80,
    disableCompanionWindow: true
  });
  try {
    await assert.rejects(() => flowTimeout.open(), (err) => err.code === 'OAUTH_TIMEOUT');
  } finally {
    flowTimeout.close();
  }
});

test('Encrypted google-oauth.enc vault is atomic, fail-closed, survives restart, and protects ytm-accounts.enc', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-oauth-vault-'));
  try {
    const vaultFile = path.join(tmpDir, 'google-oauth.enc');
    const ytmAccounts = path.join(tmpDir, 'ytm-accounts.enc');
    const masterKey = path.join(tmpDir, '.ytm-master-key.bin');
    fs.writeFileSync(ytmAccounts, 'protected-legacy-bytes');
    fs.writeFileSync(masterKey, 'protected-key-bytes');

    // Fail-closed when safeStorage unavailable
    assert.throws(
      () => writeGoogleOAuthVault({
        filePath: vaultFile,
        safeStorage: createFakeSafeStorage(false),
        payload: { authMode: 'google_oauth_desktop', accessToken: 'plaintext-must-not-write' }
      }),
      (err) => err.code === 'SECURE_STORAGE_UNAVAILABLE'
    );
    assert.equal(fs.existsSync(vaultFile), false);

    // Refuse protected files
    assert.throws(
      () => writeGoogleOAuthVault({ filePath: ytmAccounts, safeStorage: createFakeSafeStorage(true), payload: { a: 1 } }),
      (err) => err.code === 'PROTECTED_VAULT_FILE'
    );
    assert.throws(
      () => removeGoogleOAuthVault(masterKey),
      (err) => err.code === 'PROTECTED_VAULT_FILE'
    );

    // Atomic encrypted write + simulate restart read
    const safeStorage = createFakeSafeStorage(true);
    const saved = writeGoogleOAuthVault({
      filePath: vaultFile,
      safeStorage,
      payload: {
        version: 1,
        authMode: 'google_oauth_desktop',
        accessToken: 'secret-access-token',
        refreshToken: 'secret-refresh-token',
        account: { id: 'UC123', displayName: 'Alice' }
      }
    });
    assert.equal(saved.persisted, true);
    const rawDisk = fs.readFileSync(vaultFile).toString('utf8');
    assert.equal(rawDisk.includes('secret-access-token'), false);
    assert.equal(rawDisk.includes('secret-refresh-token'), false);
    // No leftover temp files
    assert.equal(fs.readdirSync(tmpDir).some((n) => n.endsWith('.tmp')), false);

    const loaded = readGoogleOAuthVault({ filePath: vaultFile, safeStorage });
    assert.equal(loaded.status, 'OK');
    assert.equal(loaded.data.account.id, 'UC123');
    assert.equal(loaded.data.refreshToken, 'secret-refresh-token');

    // Unavailable safeStorage on restart -> SECURE_STORAGE_UNAVAILABLE
    const locked = readGoogleOAuthVault({ filePath: vaultFile, safeStorage: createFakeSafeStorage(false) });
    assert.equal(locked.status, 'SECURE_STORAGE_UNAVAILABLE');

    // Corrupted vault -> CORRUPTED_VAULT without crashing
    fs.writeFileSync(vaultFile, Buffer.from('garbage-not-valid'));
    const corrupt = readGoogleOAuthVault({ filePath: vaultFile, safeStorage });
    assert.equal(corrupt.status, 'CORRUPTED_VAULT');

    // Protected legacy files completely untouched
    assert.equal(fs.readFileSync(ytmAccounts, 'utf8'), 'protected-legacy-bytes');
    assert.equal(fs.readFileSync(masterKey, 'utf8'), 'protected-key-bytes');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ProviderAuthService accepts YTM Google Desktop OAuth flow and never exposes raw tokens in status', async () => {
  const states = [];
  const service = new ProviderAuthService({
    connectedCloseDelayMs: 0,
    onStateChange: (s) => states.push(s.state),
    openPopup: () => ({
      open: async () => ({
        provider: 'youtube',
        authMode: 'google_oauth_desktop',
        tokens: { accessToken: 'internal-access-tok', refreshToken: 'internal-refresh-tok', expiresAt: Date.now() + 3600000 },
        capabilities: YTM_OAUTH_CAPABILITIES,
        limitations: [...YTM_OAUTH_LIMITATIONS]
      }),
      setVerifying: () => {},
      setConnected: async () => {},
      setFailed: () => {},
      close: () => {}
    }),
    youtubeAdapter: {
      verifyAndPersist: async (validated) => {
        assert.equal(validated.authMode, 'google_oauth_desktop');
        assert.equal(validated.tokens.accessToken, 'internal-access-tok');
        return {
          account: { id: 'UC_TEST', displayName: 'Test Channel', handle: '@test' },
          persisted: true
        };
      }
    }
  });

  const res = await service.connect('youtube', { operationId: 'op-pas-oauth-1' });
  assert.equal(res.connected, true);
  assert.equal(res.status.state, 'CONNECTED');
  assert.equal(res.status.account.id, 'UC_TEST');
  assert.equal(JSON.stringify(res).includes('internal-access-tok'), false);
  assert.equal(JSON.stringify(res).includes('internal-refresh-tok'), false);
  assert.deepEqual(states.slice(0, 3), ['OPENING', 'VERIFYING', 'CONNECTED']);
  service.dispose();
});

test('fetchChannelIdentity and fetchYouTubeLibrary enforce redirect:error, error mapping, and honest capabilities', async () => {
  let capturedOpts = null;
  const identity = await fetchChannelIdentity('tok-123', async (url, opts) => {
    capturedOpts = opts;
    assert.equal(url.pathname, '/youtube/v3/channels');
    assert.equal(url.searchParams.get('mine'), 'true');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [{
          id: 'UC_CHANNEL_1',
          snippet: {
            title: 'Eclipse Listener',
            customUrl: '@eclipse',
            thumbnails: { high: { url: 'http://insecure.example/avatar.jpg' } }
          }
        }]
      })
    };
  });
  assert.equal(capturedOpts.redirect, 'error');
  assert.deepEqual(identity, {
    id: 'UC_CHANNEL_1',
    displayName: 'Eclipse Listener',
    handle: '@eclipse',
    avatarUrl: null // http: rejected; https: only
  });

  // youtubeSignupRequired
  await assert.rejects(
    () => fetchChannelIdentity('tok-123', async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: 'No channel', errors: [{ reason: 'youtubeSignupRequired' }] } })
    })),
    (err) => err.code === 'YOUTUBE_SIGNUP_REQUIRED'
  );

  // Missing channel item -> NO_CHANNEL
  await assert.rejects(
    () => fetchChannelIdentity('tok-123', async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: [] })
    })),
    (err) => err.code === 'NO_CHANNEL'
  );

  // 401 -> TOKEN_EXPIRED
  await assert.rejects(
    () => fetchChannelIdentity('tok-secret-redacted', async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: 'Invalid token tok-secret-redacted' } })
    })),
    (err) => err.code === 'TOKEN_EXPIRED' && !err.message.includes('tok-secret-redacted')
  );

  // Honest capability matrix on fetchYouTubeLibrary
  const lib = await fetchYouTubeLibrary('tok-123', { doLikes: false, doPlaylists: false }, async () => {
    assert.fail('should not call fetch when doLikes and doPlaylists are false');
  });
  assert.deepEqual(lib.savedAlbums, []);
  assert.deepEqual(lib.likedTracks, []);
  assert.equal(lib.likedTracksLimit, 1000);
  assert.equal(lib.partial, true);
  assert.equal(lib.capabilities.savedAlbums, false);
  assert.equal(lib.capabilities.playbackStreamAuth, false);
  assert.equal(lib.capabilities.brandAccountSwitcher, false);
  assert.ok(Array.isArray(lib.limitations) && lib.limitations.length >= 4);
});

test('Security invariants: CSP hash, EMBEDDED_GOOGLE_LOGIN_FORBIDDEN, zero spoofing, zero extension refs in backend', async () => {
  const root = path.join(__dirname, '..');

  // 1. Companion HTML CSP script hash & zero extension / password / innerHTML
  const html = fs.readFileSync(path.join(root, 'src/renderer/ytm-oauth-companion.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const expectedHash = crypto.createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64');
  assert.ok(html.includes(`script-src 'sha256-${expectedHash}'`), 'CSP script-src SHA-256 must match inline script');
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /type="password"/i);
  assert.doesNotMatch(html, /innerHTML/i);
  assert.doesNotMatch(html, /eclipse-connect|Open Extension Folder|Eclipse Connect|WebContentsView/i);

  // 2. SessionLoginWindow keeps EMBEDDED_GOOGLE_LOGIN_FORBIDDEN guard
  const slw = new SessionLoginWindow({ provider: 'youtube' });
  await assert.rejects(() => slw.open(), (err) => err.code === 'EMBEDDED_GOOGLE_LOGIN_FORBIDDEN');

  // 3. Zero embedded client_secret, zero UA spoofing / anti-detection tampering in OAuth files
  for (const rel of [
    'src/main/google-oauth.js',
    'src/main/youtube-data.js',
    'src/main/browser-login/ytm-oauth-desktop.js',
    'src/main/browser-login/ytm-oauth-preload.js',
    'src/renderer/ytm-oauth-companion.html'
  ]) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(src, /GOCSPX-[A-Za-z0-9_-]+/, `No hardcoded client_secret in ${rel}`);
    assert.doesNotMatch(src, /sec-ch-ua|navigator\.webdriver|window\.chrome|Firefox\/135/i, `No UA/fingerprint spoofing in ${rel}`);
  }

  // 4. main.js & preload.js removed PR #4 handoff/extension symbols & wired YtmOAuthDesktop
  const mainSrc = fs.readFileSync(path.join(root, 'src/main/main.js'), 'utf8');
  for (const removed of [
    'YtmSystemBrowserHandoff',
    'resolveExtensionFolderPath',
    'activeYtmHandoff',
    'latestYtmHandoffMeta',
    'attachYtmHandoffMeta',
    'integration:open-extension-folder'
  ]) {
    assert.equal(mainSrc.includes(removed), false, `Removed symbol still in main.js: ${removed}`);
  }
  assert.ok(mainSrc.includes('new YtmOAuthDesktop'));
  assert.ok(mainSrc.includes('fetchChannelIdentity'));
  assert.ok(mainSrc.includes('fetchYouTubeLibrary'));
  assert.ok(mainSrc.includes('MASTER_KEY_RECOVERY_REQUIRED'));
  assert.ok(mainSrc.includes('CORRUPTED_VAULT'));

  const preloadSrc = fs.readFileSync(path.join(root, 'src/main/preload.js'), 'utf8');
  assert.equal(preloadSrc.includes('integrationOpenExtensionFolder'), false);
  assert.equal(preloadSrc.includes('integration:open-extension-folder'), false);
});
