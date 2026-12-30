'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const {
  SoundCloudApiClient,
  validateSoundCloudApiUrl
} = require('../src/main/external-session/soundcloud-api-client');
const {
  SoundCloudAuthService,
  SoundCloudAuthState,
  SoundCloudAuthStatus,
  BROKER_NOT_CONFIGURED_MESSAGE,
  normalizeAndValidateBrokerUrl
} = require('../src/main/external-session/soundcloud-auth-service');
const {
  ExternalSessionVault,
  VAULT_SCHEMA_VERSION
} = require('../src/main/browser-login/external-session-vault');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'eclipse-sc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSafeStorage() {
  const prefix = Buffer.from('SCENCv1:');
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (plaintext) => Buffer.concat([prefix, Buffer.from(String(plaintext), 'utf8')]),
    decryptString: (buf) => {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      if (!b.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('Decryption failed');
      }
      return b.subarray(prefix.length).toString('utf8');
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function createMockBrokerServer(handlers = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readJsonBody(req) : null;
    calls.push({ method: req.method, path: reqUrl.pathname, body });

    const sendJson = (status, payload, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };

    try {
      if (req.method === 'GET' && reqUrl.pathname === '/v1/oauth/soundcloud/config') {
        if (handlers.onConfig) return handlers.onConfig(req, res, sendJson);
        return sendJson(200, {
          clientId: 'sc-public-client-id-123',
          authorizeUrl: 'https://secure.soundcloud.com/authorize',
          scope: 'non-expiring'
        });
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v1/oauth/soundcloud/exchange') {
        if (handlers.onExchange) return handlers.onExchange(body, req, res, sendJson);
        return sendJson(200, {
          accessToken: 'sc-access-1',
          refreshToken: 'sc-refresh-1',
          expiresIn: 3600,
          scope: 'non-expiring'
        });
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v1/oauth/soundcloud/refresh') {
        if (handlers.onRefresh) return handlers.onRefresh(body, req, res, sendJson);
        return sendJson(200, {
          accessToken: 'sc-access-2',
          refreshToken: 'sc-refresh-2',
          expiresIn: 3600,
          scope: 'non-expiring'
        });
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v1/oauth/soundcloud/revoke') {
        if (handlers.onRevoke) return handlers.onRevoke(body, req, res, sendJson);
        return sendJson(200, { revoked: true });
      }
      return sendJson(404, { error: 'not_found' });
    } catch (err) {
      return sendJson(500, { error: err.message });
    }
  });

  return {
    calls,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

function collectSourceFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(js|mjs|cjs|json|html|ts)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// ============================================================================
// 1. Missing / Invalid Broker Config & Zero Embedded Secrets
// ============================================================================

test('SoundCloudAuthService: missing or invalid broker config fails closed with BLOCKED_CONFIG / CONFIG_REQUIRED', async () => {
  const savedEnv = process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL;
  delete process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL;
  try {
    const svc = new SoundCloudAuthService({});
    const status = svc.getStatus();
    assert.equal(status.provider, 'soundcloud');
    assert.equal(status.state, SoundCloudAuthState.CONFIG_REQUIRED);
    assert.equal(status.status, SoundCloudAuthStatus.BLOCKED_CONFIG);
    assert.equal(status.connected, false);
    assert.equal(status.configured, false);
    assert.equal(status.reason, 'SOUNDCLOUD_BROKER_NOT_CONFIGURED');
    assert.equal(status.message, BROKER_NOT_CONFIGURED_MESSAGE);

    await assert.rejects(
      () => svc.startLogin(),
      (err) => err.code === 'BLOCKED_CONFIG' && err.state === 'CONFIG_REQUIRED' && err.reason === 'SOUNDCLOUD_BROKER_NOT_CONFIGURED'
    );

    // Reject insecure or malformed broker URLs
    for (const badUrl of [
      'http://broker.example.com',
      'http://localhost:8080',
      'https://user:pass@broker.example.com',
      'https://broker.example.com?token=abc',
      'not-a-url'
    ]) {
      const check = normalizeAndValidateBrokerUrl(badUrl);
      assert.equal(check.valid, false, `Expected invalid broker URL: ${badUrl}`);
      assert.equal(check.reason, 'SOUNDCLOUD_BROKER_URL_INVALID');
    }

    const invalidSvc = new SoundCloudAuthService({ brokerUrl: 'http://localhost:9000' });
    const invalidStatus = invalidSvc.getStatus();
    assert.equal(invalidStatus.status, SoundCloudAuthStatus.BLOCKED_CONFIG);
    assert.equal(invalidStatus.state, SoundCloudAuthState.CONFIG_REQUIRED);
    assert.equal(invalidStatus.connected, false);
    assert.equal(invalidStatus.reason, 'SOUNDCLOUD_BROKER_URL_INVALID');

    // Valid HTTPS and loopback IPv4/IPv6 HTTP accepted
    assert.equal(normalizeAndValidateBrokerUrl('https://oauth.eclipse.example/').valid, true);
    assert.equal(normalizeAndValidateBrokerUrl('http://127.0.0.1:8787/').valid, true);
    assert.equal(normalizeAndValidateBrokerUrl('http://[::1]:8787').valid, true);
  } finally {
    if (savedEnv === undefined) delete process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL;
    else process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL = savedEnv;
  }
});

test('Security scan: src/ and src/extensions/ contain zero embedded SoundCloud client_secret values', () => {
  const files = [
    ...collectSourceFiles(path.join(ROOT_DIR, 'src'))
  ];
  assert.ok(files.length > 0);

  const secretLiteralRe = /(?:soundcloud[_-]?client[_-]?secret|client_secret|clientSecret)\s*[:=]\s*['"`][A-Za-z0-9._\-]{8,}['"`]/i;
  const envFallbackRe = /SOUNDCLOUD_CLIENT_SECRET\s*\|\|\s*['"`][^'"`]+['"`]/i;
  const hits = [];

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (secretLiteralRe.test(line) || envFallbackRe.test(line)) {
        hits.push(`${path.relative(ROOT_DIR, file)}:${i + 1}`);
      }
    }
  }

  assert.deepEqual(hits, [], `Found potential embedded client_secret literals at: ${hits.join(', ')}`);
});

// ============================================================================
// 2. Mock Loopback Broker: PKCE S256, Neutral Callback HTML, Exchange & Vault v3
// ============================================================================

test('SoundCloudAuthService: loopback broker PKCE S256 login, state guard, neutral callback HTML, OAuth header, and Vault v3 persistence', async () => {
  const tmpDir = makeTempDir();
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const safeStorage = createMockSafeStorage();
  const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });
  const broker = createMockBrokerServer();
  const brokerUrl = await broker.start();

  const apiAuthHeaders = [];
  const apiClient = new SoundCloudApiClient({
    fetchImpl: async (url, init) => {
      apiAuthHeaders.push({ url, authorization: init.headers.Authorization });
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 4242,
          urn: 'soundcloud:users:4242',
          username: 'eclipse_sc_user',
          full_name: 'SC Listener',
          avatar_url: 'https://i1.sndcdn.com/avatars-ok.jpg'
        })
      };
    }
  });

  const svc = new SoundCloudAuthService({
    vault,
    brokerUrl,
    apiClient,
    callbackTimeoutMs: 5000
  });

  try {
    // 1. State mismatch rejects before broker /exchange
    await assert.rejects(
      () => svc.startLogin({
        operationId: 'sc-bad-state',
        onAuthUrl: async (authUrl) => {
          const parsed = new URL(authUrl);
          const redirectUri = parsed.searchParams.get('redirect_uri');
          const res = await httpGet(`${redirectUri}?code=bad-code&state=wrong-state`);
          assert.equal(res.status, 400);
        }
      }),
      (err) => err.code === 'PKCE_STATE_MISMATCH'
    );
    assert.equal(broker.calls.some((c) => c.path.endsWith('/exchange')), false);

    // 2. Duplicate callback params reject before broker /exchange
    await assert.rejects(
      () => svc.startLogin({
        operationId: 'sc-dup-params',
        onAuthUrl: async (authUrl) => {
          const parsed = new URL(authUrl);
          const redirectUri = parsed.searchParams.get('redirect_uri');
          const state = parsed.searchParams.get('state');
          const res = await httpGet(`${redirectUri}?code=a&code=b&state=${encodeURIComponent(state)}`);
          assert.equal(res.status, 400);
        }
      }),
      (err) => err.code === 'PKCE_DUPLICATE_PARAMS'
    );
    assert.equal(broker.calls.some((c) => c.path.endsWith('/exchange')), false);

    // 3. Full valid PKCE S256 login flow
    let capturedAuthUrl = null;
    let callbackHtml = '';
    const connected = await svc.startLogin({
      operationId: 'sc-login-ok',
      onAuthUrl: async (authUrl) => {
        capturedAuthUrl = new URL(authUrl);
        assert.equal(capturedAuthUrl.searchParams.get('code_challenge_method'), 'S256');
        const redirectUri = capturedAuthUrl.searchParams.get('redirect_uri');
        assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        const state = capturedAuthUrl.searchParams.get('state');
        const res = await httpGet(`${redirectUri}?code=sc-auth-code-99&state=${encodeURIComponent(state)}`);
        assert.equal(res.status, 200);
        callbackHtml = res.body;
      }
    });

    // Callback HTML must stay neutral (never claim Connected before token verification)
    assert.match(callbackHtml, /Authorization code received/i);
    assert.match(callbackHtml, /Verifying your SoundCloud session/i);
    assert.doesNotMatch(callbackHtml, /Connected successfully/i);

    // Verify broker /exchange contract and PKCE S256 challenge match
    const exchangeCall = broker.calls.find((c) => c.path === '/v1/oauth/soundcloud/exchange');
    assert.ok(exchangeCall);
    assert.equal(exchangeCall.body.code, 'sc-auth-code-99');
    assert.match(exchangeCall.body.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const derivedChallenge = crypto
      .createHash('sha256')
      .update(exchangeCall.body.codeVerifier, 'ascii')
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    assert.equal(derivedChallenge, capturedAuthUrl.searchParams.get('code_challenge'));

    // Verify GET /me used Authorization: OAuth <token>, never Bearer
    assert.equal(apiAuthHeaders.length, 1);
    assert.equal(apiAuthHeaders[0].url, 'https://api.soundcloud.com/me');
    assert.equal(apiAuthHeaders[0].authorization, 'OAuth sc-access-1');
    assert.equal(apiAuthHeaders[0].authorization.startsWith('Bearer '), false);

    // Verify status sanitized and Vault v3 persisted under providers.soundcloud
    assert.equal(connected.connected, true);
    assert.equal(connected.state, SoundCloudAuthState.CONNECTED);
    assert.equal(connected.account.displayName, 'SC Listener');
    assert.equal(JSON.stringify(connected).includes('sc-access-1'), false);
    assert.equal(JSON.stringify(connected).includes('sc-refresh-1'), false);

    const envelope = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
    assert.equal(envelope.schemaVersion, VAULT_SCHEMA_VERSION);
    assert.equal(vault.getProvider('soundcloud').data.refreshToken, 'sc-refresh-1');
  } finally {
    svc.dispose();
    await broker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Single-Flight Refresh Rotation, 400/401 Reauth, 429/5xx/Network Preservation
// ============================================================================

test('SoundCloudAuthService: single-flight /refresh persists rotated refreshToken BEFORE returning and preserves state across transient vs auth errors', async () => {
  const tmpDir = makeTempDir();
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const safeStorage = createMockSafeStorage();
  const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });

  let refreshMode = 'rotate';
  let refreshCount = 0;
  const events = [];

  const origSaveProvider = vault.saveProvider.bind(vault);
  vault.saveProvider = (providerId, record) => {
    events.push(`save:${providerId}:${record.refreshToken || 'null'}:${Boolean(record.reauthRequired)}`);
    return origSaveProvider(providerId, record);
  };

  const broker = createMockBrokerServer({
    onRefresh: async (body, _req, _res, sendJson) => {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      if (refreshMode === 'rotate') {
        assert.equal(body.refreshToken, 'sc-refresh-init');
        return sendJson(200, {
          accessToken: 'sc-access-rotated',
          refreshToken: 'sc-refresh-rotated',
          expiresIn: 3600,
          scope: 'non-expiring'
        });
      }
      if (refreshMode === '429') {
        return sendJson(429, { error: 'rate_limit' }, { 'retry-after': '5' });
      }
      if (refreshMode === '503') {
        return sendJson(503, { error: 'unavailable' });
      }
      if (refreshMode === '401') {
        return sendJson(401, { error: 'invalid_grant' });
      }
      if (refreshMode === '400') {
        return sendJson(400, { error: 'invalid_grant' });
      }
      return sendJson(500, { error: 'unexpected' });
    }
  });
  const brokerUrl = await broker.start();

  vault.saveProvider('soundcloud', {
    provider: 'soundcloud',
    authType: 'broker_pkce',
    accessToken: 'sc-access-init',
    refreshToken: 'sc-refresh-init',
    tokenType: 'OAuth',
    scope: 'non-expiring',
    expiresAt: Date.now() - 1000,
    account: { id: '99', username: 'sc_tester', displayName: 'SC Tester' },
    reauthRequired: false
  });

  const svc = new SoundCloudAuthService({ vault, brokerUrl });
  svc.initialize();

  try {
    // 1. Concurrent refresh calls share one single-flight HTTP request and persist BEFORE returning
    const [r1, r2, r3] = await Promise.all([
      svc.refreshAccessToken().then((res) => { events.push(`return:${res.accessToken}`); return res; }),
      svc.refreshAccessToken().then((res) => { events.push(`return:${res.accessToken}`); return res; }),
      svc.refreshAccessToken().then((res) => { events.push(`return:${res.accessToken}`); return res; })
    ]);
    assert.equal(refreshCount, 1);
    assert.equal(r1.accessToken, 'sc-access-rotated');
    assert.equal(r2.rotated, true);
    assert.equal(r3.accessToken, 'sc-access-rotated');
    const saveIdx = events.indexOf('save:soundcloud:sc-refresh-rotated:false');
    const firstReturnIdx = events.findIndex((e) => e.startsWith('return:'));
    assert.ok(saveIdx !== -1 && saveIdx < firstReturnIdx, `Expected save before return, got ${events.join(', ')}`);
    assert.equal(vault.getProvider('soundcloud').data.refreshToken, 'sc-refresh-rotated');

    // 2. 429 rate limit preserves encrypted refresh token
    refreshMode = '429';
    await assert.rejects(
      () => svc.refreshAccessToken(),
      (err) => err.code === 'RATE_LIMITED' && err.isTransient === true && err.retryAfterMs === 5000
    );
    assert.equal(vault.getProvider('soundcloud').data.refreshToken, 'sc-refresh-rotated');

    // 3. 5xx error preserves encrypted refresh token
    refreshMode = '503';
    await assert.rejects(
      () => svc.refreshAccessToken(),
      (err) => err.code === 'TRANSIENT_ERROR' && err.isTransient === true
    );
    assert.equal(vault.getProvider('soundcloud').data.refreshToken, 'sc-refresh-rotated');

    // 4. Network error preserves encrypted refresh token
    const offlineSvc = new SoundCloudAuthService({
      vault,
      brokerUrl,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    offlineSvc.initialize();
    await assert.rejects(
      () => offlineSvc.refreshAccessToken(),
      (err) => err.code === 'TRANSIENT_ERROR' && err.isTransient === true
    );
    assert.equal(vault.getProvider('soundcloud').data.refreshToken, 'sc-refresh-rotated');

    // 5. HTTP 401 marks REAUTH_REQUIRED, clears dead tokens, preserves account record
    refreshMode = '401';
    await assert.rejects(
      () => svc.refreshAccessToken(),
      (err) => err.code === 'REAUTH_REQUIRED' && err.httpStatus === 401
    );
    const reauthRecord = vault.getProvider('soundcloud').data;
    assert.equal(reauthRecord.reauthRequired, true);
    assert.equal(reauthRecord.accessToken, null);
    assert.equal(reauthRecord.refreshToken, null);
    assert.equal(reauthRecord.account.displayName, 'SC Tester');
    assert.equal(svc.getStatus().state, SoundCloudAuthState.REAUTH_REQUIRED);
    assert.equal(svc.getStatus().connected, false);

    // 6. HTTP 400 also marks REAUTH_REQUIRED preserving account record
    vault.saveProvider('soundcloud', {
      provider: 'soundcloud',
      authType: 'broker_pkce',
      accessToken: 'sc-access-again',
      refreshToken: 'sc-refresh-again',
      tokenType: 'OAuth',
      expiresAt: Date.now() - 1000,
      account: { id: '99', username: 'sc_tester', displayName: 'SC Tester' },
      reauthRequired: false
    });
    const svc400 = new SoundCloudAuthService({ vault, brokerUrl });
    svc400.initialize();
    refreshMode = '400';
    await assert.rejects(
      () => svc400.refreshAccessToken(),
      (err) => err.code === 'REAUTH_REQUIRED' && err.httpStatus === 400
    );
    assert.equal(vault.getProvider('soundcloud').data.reauthRequired, true);
    assert.equal(vault.getProvider('soundcloud').data.account.username, 'sc_tester');
  } finally {
    svc.dispose();
    await broker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. SoundCloudApiClient: OAuth Header, All 4 Collections & next_href Allowlist
// ============================================================================

test('SoundCloudApiClient: enforces Authorization OAuth, calls all 4 collection endpoints, and rejects unsafe next_href URLs', async () => {
  const seen = [];
  const client = new SoundCloudApiClient({
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization, redirect: init.redirect });
      const parsed = new URL(url);
      if (parsed.pathname === '/me') {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 1, username: 'tester' }) };
      }
      if (parsed.pathname === '/me/likes/tracks') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            collection: [{ id: 101 }],
            next_href: 'https://api.soundcloud.com/me/likes/tracks?linked_partitioning=true&cursor=page2'
          })
        };
      }
      if (parsed.pathname === '/me/likes/playlists') {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ collection: [{ id: 201 }], next_href: null }) };
      }
      if (parsed.pathname === '/me/tracks') {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ collection: [{ id: 301 }], next_href: null }) };
      }
      if (parsed.pathname === '/me/playlists') {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ collection: [{ id: 401 }], next_href: null }) };
      }
      throw new Error(`Unexpected path: ${parsed.pathname}`);
    }
  });

  await client.getMe('sc-tok-xyz');
  const likedTracks = await client.getLikedTracks('sc-tok-xyz');
  const likedPlaylists = await client.getLikedPlaylists('sc-tok-xyz');
  const uploads = await client.getUserUploads('sc-tok-xyz');
  const playlists = await client.getUserPlaylists('sc-tok-xyz');

  assert.equal(likedTracks.items.length, 1);
  assert.equal(likedTracks.nextHref, 'https://api.soundcloud.com/me/likes/tracks?linked_partitioning=true&cursor=page2');
  assert.equal(likedPlaylists.items[0].id, 201);
  assert.equal(uploads.items[0].id, 301);
  assert.equal(playlists.items[0].id, 401);

  assert.equal(seen.length, 5);
  for (const req of seen) {
    assert.equal(req.auth, 'OAuth sc-tok-xyz');
    assert.equal(req.auth.startsWith('Bearer '), false);
    assert.equal(req.redirect, 'error');
  }
  assert.ok(seen.some((r) => r.url.includes('/me/likes/tracks?linked_partitioning=true')));
  assert.ok(seen.some((r) => r.url.includes('/me/likes/playlists?linked_partitioning=true')));
  assert.ok(seen.some((r) => r.url.includes('/me/tracks?linked_partitioning=true')));
  assert.ok(seen.some((r) => r.url.includes('/me/playlists?linked_partitioning=true')));

  // Off-host / non-HTTPS / non-443 / embedded credentials / query-token next_href rejected
  for (const badHref of [
    'http://api.soundcloud.com/me/likes/tracks',
    'https://evil.example.com/me/likes/tracks',
    'https://api.soundcloud.com:8443/me/likes/tracks',
    'https://user:pass@api.soundcloud.com/me/likes/tracks',
    'https://api.soundcloud.com/me/likes/tracks?oauth_token=leak',
    'https://api.soundcloud.com/me/likes/tracks?access_token=leak'
  ]) {
    assert.throws(() => validateSoundCloudApiUrl(badHref), (err) => err.code === 'INVALID_API_URL');
    await assert.rejects(() => client.fetchPage(badHref, 'sc-tok-xyz'), (err) => err.code === 'INVALID_API_URL');
  }

  // Server returning poisoned off-host next_href is rejected immediately
  const poisonedClient = new SoundCloudApiClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ collection: [], next_href: 'https://attacker.example/steal-token' })
    })
  });
  await assert.rejects(() => poisonedClient.getLikedTracks('sc-tok-xyz'), (err) => err.code === 'INVALID_API_URL');
});

// ============================================================================
// 5. Cancel & Disconnect Provider Isolation ('soundcloud' vs 'spotify')
// ============================================================================

test('SoundCloudAuthService: cancelLogin and disconnect isolate soundcloud from spotify in Vault v3', async () => {
  const tmpDir = makeTempDir();
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const safeStorage = createMockSafeStorage();
  const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });
  const broker = createMockBrokerServer();
  const brokerUrl = await broker.start();

  vault.saveProvider('spotify', {
    authType: 'pkce',
    connectionMethod: 'pkce',
    clientId: 'a'.repeat(32),
    refreshToken: 'spotify-must-survive'
  });
  vault.saveProvider('soundcloud', {
    provider: 'soundcloud',
    authType: 'broker_pkce',
    accessToken: 'sc-access-bye',
    refreshToken: 'sc-refresh-bye',
    tokenType: 'OAuth',
    expiresAt: Date.now() + 3600_000,
    account: { id: '55', username: 'sc_user', displayName: 'SC User' },
    reauthRequired: false
  });

  const svc = new SoundCloudAuthService({ vault, brokerUrl, callbackTimeoutMs: 5000 });
  svc.initialize();

  try {
    // Cancel active login leaves soundcloud cleanly cancelled or connected without touching spotify
    const loginPromise = svc.startLogin({
      operationId: 'sc-cancel-me',
      onAuthUrl: () => {
        svc.cancelLogin('USER_CANCELLED');
      }
    });
    await assert.rejects(loginPromise, (err) => err.code === 'USER_CANCELLED');
    assert.equal(vault.getProvider('spotify').data.refreshToken, 'spotify-must-survive');

    // Disconnect revokes best-effort and deletes ONLY soundcloud
    const afterDisconnect = await svc.disconnect();
    assert.equal(afterDisconnect.connected, false);
    assert.equal(afterDisconnect.state, SoundCloudAuthState.DISCONNECTED);
    assert.equal(broker.calls.some((c) => c.path === '/v1/oauth/soundcloud/revoke'), true);
    assert.equal(vault.getProvider('soundcloud').data, null);
    assert.equal(vault.getProvider('spotify').data.refreshToken, 'spotify-must-survive');
    assert.equal(fs.existsSync(vaultPath), true);
  } finally {
    svc.dispose();
    await broker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
