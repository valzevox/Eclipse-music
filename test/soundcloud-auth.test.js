'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SoundCloudSessionApi,
  scTokenFrom,
  scRefreshFrom,
  validateSoundCloudV2Url,
  validateAssetScriptUrl,
  API_HOST,
  MAX_PAGES,
  TRACK_BATCH_SIZE
} = require('../src/main/external-session/soundcloud-session-api');
const {
  SoundCloudSessionService,
  SoundCloudSessionState,
  computeTokenUntil,
  SOUNDCLOUD_TOKEN_URL
} = require('../src/main/external-session/soundcloud-session-service');
const {
  ExternalSessionVault,
  VAULT_SCHEMA_VERSION,
  VaultStatus
} = require('../src/main/browser-login/external-session-vault');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'eclipse-sc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  const prefix = Buffer.from('SCENCv3:');
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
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

function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.${'s'.repeat(24)}`;
}

function collectSourceFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) collectSourceFiles(full, out);
    else if (/\.(js|mjs|cjs|json|html|ts)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

// ============================================================================
// 1. Security Scan & Zero BLOCKED_CONFIG
// ============================================================================

test('Security scan: src/ contains zero embedded SoundCloud client_secret values and zero BLOCKED_CONFIG broker gating', () => {
  const files = collectSourceFiles(path.join(ROOT_DIR, 'src'));
  assert.ok(files.length > 0);

  const secretLiteralRe = /(?:soundcloud[_-]?client[_-]?secret|client_secret|clientSecret)\s*[:=]\s*['"`][A-Za-z0-9._\-]{8,}['"`]/i;
  const envFallbackRe = /SOUNDCLOUD_CLIENT_SECRET\s*\|\|\s*['"`][^'"`]+['"`]/i;
  const secretHits = [];
  const blockedHits = [];

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT_DIR, file).replace(/\\/g, '/');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (secretLiteralRe.test(line) || envFallbackRe.test(line)) {
        secretHits.push(`${rel}:${i + 1}`);
      }
      if (line.includes('BLOCKED_CONFIG') || line.includes('ECLIPSE_SOUNDCLOUD_BROKER_URL')) {
        blockedHits.push(`${rel}:${i + 1}`);
      }
    }
  }

  assert.deepEqual(secretHits, [], `Found potential embedded client_secret literals: ${secretHits.join(', ')}`);
  assert.deepEqual(blockedHits, [], `Found obsolete broker BLOCKED_CONFIG references: ${blockedHits.join(', ')}`);
});

// ============================================================================
// 2. SoundCloudSessionApi: api-v2 Pinning, OAuth Header, next_href, MAX_PAGES, 401/403 Retry
// ============================================================================

test('SoundCloudSessionApi: pins api-v2, sends Authorization OAuth (zero Bearer), rejects off-host next_href, and enforces MAX_PAGES=30', async () => {
  assert.equal(API_HOST, 'api-v2.soundcloud.com');
  assert.equal(MAX_PAGES, 30);

  // Token/refresh normalization
  assert.equal(scTokenFrom('oauth_token="OAuth%202-999-abcDEF0123456789"'), '2-999-abcDEF0123456789');
  assert.equal(scTokenFrom('short'), null);
  assert.equal(scRefreshFrom('refresh_valid_token_0123456789'), 'refresh_valid_token_0123456789');
  assert.equal(scRefreshFrom('bad token;with;semi'), null);

  // Strict asset script URL allowlist
  assert.equal(validateAssetScriptUrl('https://a-v2.sndcdn.com/assets/app-123.js'), 'https://a-v2.sndcdn.com/assets/app-123.js');
  assert.equal(validateAssetScriptUrl('https://evil-soundcloud.com/assets/app.js'), null);
  assert.equal(validateAssetScriptUrl('http://a-v2.sndcdn.com/assets/app.js'), null);

  // Off-host / non-HTTPS / port / embedded cred / query-token URLs rejected
  for (const badUrl of [
    'http://api-v2.soundcloud.com/me',
    'https://api.soundcloud.com/me',
    'https://api-v2.soundcloud.com.evil.com/me',
    'https://evil-soundcloud.com/me',
    'https://api-v2.soundcloud.com:8443/me',
    'https://user:pass@api-v2.soundcloud.com/me',
    'https://api-v2.soundcloud.com/me?oauth_token=leak',
    'https://api-v2.soundcloud.com/me?access_token=leak',
    'https://api-v2.soundcloud.com/me?refresh_token=leak',
    'https://api-v2.soundcloud.com/me?client_secret=leak'
  ]) {
    assert.throws(() => validateSoundCloudV2Url(badUrl), (err) => err.code === 'INVALID_API_URL', `Should reject ${badUrl}`);
  }

  const seen = [];
  const token = '2-111111-222222-validTokenValue';
  const api = new SoundCloudSessionApi({
    getClientId: async () => 'publicClientId123456',
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), auth: init.headers.Authorization, redirect: init.redirect });
      const parsed = new URL(url);
      if (parsed.pathname === '/me') {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 42, username: 'tester' }) };
      }
      if (parsed.pathname === '/users/42/track_likes') {
        const cursor = Number(parsed.searchParams.get('cursor') || '0');
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            collection: [{ track: { id: 1000 + cursor, title: `Track ${cursor}` } }],
            next_href: `https://api-v2.soundcloud.com/users/42/track_likes?cursor=${cursor + 1}`
          })
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });

  const me = await api.getMe(token);
  assert.equal(me.id, 42);

  // MAX_PAGES=30 stops runaway next_href loops
  const likes = await api.getLikedTracks(token, 42, { maxItems: 500 });
  assert.equal(likes.length, 30);

  for (const req of seen) {
    assert.equal(new URL(req.url).hostname, 'api-v2.soundcloud.com');
    assert.equal(req.auth, `OAuth ${token}`);
    assert.equal(req.auth.startsWith('Bearer '), false);
    assert.equal(req.redirect, 'error');
  }

  // Poisoned off-host next_href rejected immediately
  const poisoned = new SoundCloudSessionApi({
    getClientId: async () => 'publicClientId123456',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ collection: [{ id: 1 }], next_href: 'https://evil-soundcloud.com/steal' })
    })
  });
  await assert.rejects(() => poisoned.getLikedTracks(token, 42), (err) => err.code === 'INVALID_API_URL');
});

test('SoundCloudSessionApi: 401 and 403 retry once with forced client_id refresh, 429/5xx classify transient, and playlist tracks batch hydrate', async () => {
  const token = '2-999999-888888-retryTokenValue';
  let cidSeq = 0;
  let resets = 0;
  const getClientId = async ({ force } = {}) => {
    if (force) cidSeq += 1;
    return `clientIdForceSeq00${cidSeq}`;
  };
  const resetClientId = () => { resets += 1; };

  // 401 retries once and succeeds
  let attempt401 = 0;
  const api401 = new SoundCloudSessionApi({
    getClientId,
    resetClientId,
    fetchImpl: async () => {
      attempt401 += 1;
      if (attempt401 === 1) return { ok: false, status: 401, headers: new Headers() };
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 1 }) };
    }
  });
  assert.equal((await api401.getMe(token)).id, 1);
  assert.equal(attempt401, 2);
  assert.equal(resets, 1);

  // 403 retries once and throws API_ERROR if still 403
  let attempt403 = 0;
  const api403 = new SoundCloudSessionApi({
    getClientId,
    resetClientId,
    fetchImpl: async () => {
      attempt403 += 1;
      return { ok: false, status: 403, headers: new Headers() };
    }
  });
  await assert.rejects(() => api403.getMe(token), (err) => err.code === 'API_ERROR' && err.status === 403);
  assert.equal(attempt403, 2);

  // 429 returns RATE_LIMITED with retryAfterMs
  const api429 = new SoundCloudSessionApi({
    getClientId,
    fetchImpl: async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '7' }) })
  });
  await assert.rejects(
    () => api429.getMe(token),
    (err) => err.code === 'RATE_LIMITED' && err.isTransient === true && err.retryAfterMs === 7000
  );

  // 503 returns TRANSIENT_ERROR
  const api503 = new SoundCloudSessionApi({
    getClientId,
    fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers() })
  });
  await assert.rejects(() => api503.getMe(token), (err) => err.code === 'TRANSIENT_ERROR' && err.isTransient === true);

  // Playlist hydration batches missing IDs in TRACK_BATCH_SIZE chunks
  assert.equal(TRACK_BATCH_SIZE, 50);
  const batchUrls = [];
  const stubs = Array.from({ length: 55 }, (_, i) => ({ id: 100 + i }));
  const apiPl = new SoundCloudSessionApi({
    getClientId,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/playlists/77') {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 77, tracks: stubs }) };
      }
      if (parsed.pathname === '/tracks') {
        batchUrls.push(parsed.searchParams.get('ids').split(',').length);
        const ids = parsed.searchParams.get('ids').split(',').map(Number);
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ids.map((id) => ({ id, title: `Hydrated ${id}`, user: { username: 'u' }, duration: 1000 }))
        };
      }
      throw new Error(`Unexpected ${parsed.pathname}`);
    }
  });
  const hydrated = await apiPl.getPlaylistTracks(token, 77);
  assert.equal(hydrated.length, 55);
  assert.equal(hydrated[54].title, 'Hydrated 154');
  assert.deepEqual(batchUrls, [50, 5]);
});

// ============================================================================
// 3. SoundCloudSessionService: JWT exp-iat, Single-Flight Rotation, Errors, Multi-Account
// ============================================================================

test('SoundCloudSessionService: JWT exp-iat is clock-skew-safe, single-flight refresh persists BEFORE return, and 400/401 vs 429/5xx/network behave accurately', async () => {
  // Even with timestamps far in the past/future relative to local clock, life = exp - iat.
  const skewToken = makeJwt({ iat: 1000, exp: 4600, client_id: 'jwtPublicClientId1234' });
  const nowMs = 1_800_000_000_000;
  assert.equal(computeTokenUntil(skewToken, nowMs), nowMs + 3600 * 1000);
  assert.equal(computeTokenUntil(makeJwt({ iat: 5000, exp: 4000 }), nowMs), undefined);
  assert.equal(computeTokenUntil('not-a-jwt', nowMs), undefined);

  const tmpDir = makeTempDir('eclipse-sc-svc-');
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const safeStorage = createMockSafeStorage();
  const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });
  // Seed sibling Spotify record to prove strict provider isolation.
  vault.saveProvider('spotify', { activeAccountId: 'sp-keep', accounts: [{ id: 'sp-keep', spDc: 'sp-dc-must-stay-untouched' }] });

  const events = [];
  const origSave = vault.saveProvider.bind(vault);
  vault.saveProvider = (providerId, record) => {
    const first = record && record.accounts && record.accounts[0];
    events.push(`save:${providerId}:${first ? first.refresh : 'none'}:${first ? Boolean(first.expired) : false}`);
    return origSave(providerId, record);
  };

  let refreshMode = 'rotate';
  let refreshCalls = 0;
  const expiredInitToken = makeJwt({ iat: 1000, exp: 1120, client_id: 'jwtPublicClientId1234' }); // 120s life < 300s earlyRefreshMs
  const rotatedAccessToken = makeJwt({ iat: 2000, exp: 5600, client_id: 'jwtPublicClientId1234' });
  const refreshInit = 'sc-refresh-init-0123456789';
  const refreshRotated = 'sc-refresh-rotated-9876543210';

  const svc = new SoundCloudSessionService({
    vault,
    nowFn: () => nowMs,
    apiClient: {
      getClientId: async () => 'jwtPublicClientId1234',
      getMe: async (tok) => {
        if (tok === 'bad-tok') throw Object.assign(new Error('auth'), { code: 'AUTH', status: 401 });
        return { id: 101, username: 'sc_alpha', full_name: 'SC Alpha', avatar_url: 'https://i1.sndcdn.com/a.jpg' };
      }
    },
    fetchImpl: async (url, init) => {
      assert.equal(String(url), SOUNDCLOUD_TOKEN_URL);
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('grant_type'), 'refresh_token');
      assert.equal(params.get('client_id'), 'jwtPublicClientId1234');
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (refreshMode === 'rotate') {
        assert.equal(params.get('refresh_token'), refreshInit);
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ access_token: rotatedAccessToken, refresh_token: refreshRotated })
        };
      }
      if (refreshMode === '429') return { ok: false, status: 429, headers: new Headers({ 'retry-after': '4' }) };
      if (refreshMode === '503') return { ok: false, status: 503, headers: new Headers() };
      if (refreshMode === 'network') throw new Error('ECONNRESET');
      if (refreshMode === '401') return { ok: false, status: 401, headers: new Headers() };
      if (refreshMode === '400') return { ok: false, status: 400, headers: new Headers() };
      throw new Error(`Unexpected mode: ${refreshMode}`);
    }
  });

  try {
    // Save session (status leaks zero secrets)
    const saved = await svc.verifyAndSaveSession({ token: expiredInitToken, refresh: refreshInit });
    assert.equal(saved.connected, true);
    assert.equal(saved.state, SoundCloudSessionState.CONNECTED);
    assert.equal(saved.activeAccountId, '101');
    const serialized = JSON.stringify(saved);
    assert.equal(serialized.includes(expiredInitToken), false);
    assert.equal(serialized.includes(refreshInit), false);
    assert.equal(serialized.includes(vaultPath), false);

    // Single-flight refresh persists rotated refresh token BEFORE returning
    events.length = 0;
    const [t1, t2, t3] = await Promise.all([
      svc.run('101', (tok) => { events.push(`run:${tok === rotatedAccessToken}`); return tok; }),
      svc.run('101', (tok) => { events.push(`run:${tok === rotatedAccessToken}`); return tok; }),
      svc.run('101', (tok) => { events.push(`run:${tok === rotatedAccessToken}`); return tok; })
    ]);
    assert.equal(refreshCalls, 1);
    assert.equal(t1, rotatedAccessToken);
    assert.equal(t2, rotatedAccessToken);
    assert.equal(t3, rotatedAccessToken);
    const saveIdx = events.indexOf(`save:soundcloud:${refreshRotated}:false`);
    const firstRunIdx = events.findIndex((e) => e.startsWith('run:'));
    assert.ok(saveIdx !== -1 && saveIdx < firstRunIdx, `Expected save before return, got ${events.join(', ')}`);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].refresh, refreshRotated);

    // Force refresh trigger by passing AUTH error into run()
    const forceRefresh = async () => {
      let called = 0;
      await svc.run('101', async () => {
        called += 1;
        if (called === 1) throw Object.assign(new Error('expired'), { code: 'AUTH', status: 401 });
        return 'ok';
      });
    };

    // 429 preserves encrypted refresh token
    refreshMode = '429';
    await assert.rejects(forceRefresh, (err) => err.code === 'RATE_LIMITED' && err.isTransient === true && err.retryAfterMs === 4000);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].refresh, refreshRotated);
    assert.equal(svc.getStatus().expired, false);

    // 503 preserves encrypted refresh token
    refreshMode = '503';
    await assert.rejects(forceRefresh, (err) => err.code === 'TRANSIENT_ERROR' && err.isTransient === true);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].refresh, refreshRotated);
    assert.equal(svc.getStatus().expired, false);

    // Network error preserves encrypted refresh token
    refreshMode = 'network';
    await assert.rejects(forceRefresh, (err) => err.code === 'TRANSIENT_ERROR' && err.isTransient === true);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].refresh, refreshRotated);
    assert.equal(svc.getStatus().expired, false);

    // 401 marks EXPIRED
    refreshMode = '401';
    await assert.rejects(forceRefresh, (err) => err.code === 'AUTH' && err.status === 401);
    assert.equal(svc.getStatus().state, SoundCloudSessionState.EXPIRED);
    assert.equal(svc.getStatus().connected, false);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].expired, true);

    // Re-seed and test 400 -> EXPIRED
    await svc.verifyAndSaveSession({ token: expiredInitToken, refresh: refreshInit });
    refreshMode = '400';
    await assert.rejects(forceRefresh, (err) => err.code === 'AUTH' && err.status === 400);
    assert.equal(svc.getStatus().state, SoundCloudSessionState.EXPIRED);
    assert.equal(vault.getProvider('soundcloud').data.accounts[0].expired, true);

    // Spotify sibling stayed untouched through all operations
    assert.equal(vault.getProvider('spotify').data.accounts[0].spDc, 'sp-dc-must-stay-untouched');
  } finally {
    svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SoundCloudSessionService: multi-account switch/remove, isolation from spotify, and fail-closed on unavailable storage', async () => {
  const tmpDir = makeTempDir('eclipse-sc-multi-');
  const vaultPath = path.join(tmpDir, 'external-session.vault.json');
  const safeStorage = createMockSafeStorage();
  const vault = new ExternalSessionVault({ vaultPath, safeStorage, platform: 'win32' });
  vault.saveProvider('spotify', { activeAccountId: 'sp-1', accounts: [{ id: 'sp-1', spDc: 'sp-isolated-cookie' }] });

  const tokA = '2-101-tokenAlphaValidValue';
  const tokB = '2-202-tokenBravoValidValue';
  const svc = new SoundCloudSessionService({
    vault,
    apiClient: {
      getMe: async (tok) => (tok === tokA
        ? { id: 101, username: 'alpha', full_name: 'Alpha User' }
        : { id: 202, username: 'bravo', full_name: 'Bravo User' })
    }
  });

  try {
    await svc.verifyAndSaveSession({ token: tokA, refresh: 'ref-alpha-0123456789' });
    const afterB = await svc.verifyAndSaveSession({ token: tokB, refresh: 'ref-bravo-0123456789' });
    assert.equal(afterB.activeAccountId, '202');
    assert.equal(afterB.accounts.length, 2);

    const switched = svc.switchAccount('101');
    assert.equal(switched.activeAccountId, '101');
    assert.equal(switched.connected, true);

    const removed101 = svc.removeAccount('101');
    assert.equal(removed101.activeAccountId, '202');
    assert.equal(removed101.accounts.length, 1);

    const disconnected = svc.disconnect();
    assert.equal(disconnected.connected, false);
    assert.equal(disconnected.state, SoundCloudSessionState.NOT_CONNECTED);
    assert.equal(vault.getProvider('soundcloud').data, null);
    assert.equal(vault.getProvider('spotify').data.accounts[0].spDc, 'sp-isolated-cookie');
    assert.equal(fs.existsSync(vaultPath), true);

    // Unavailable safeStorage fails closed
    const badPath = path.join(tmpDir, 'bad-vault.json');
    const badVault = new ExternalSessionVault({ vaultPath: badPath, safeStorage: createMockSafeStorage({ available: false }), platform: 'win32' });
    const badSvc = new SoundCloudSessionService({
      vault: badVault,
      apiClient: { getMe: async () => ({ id: 303, username: 'c', full_name: 'C' }) }
    });
    await assert.rejects(
      () => badSvc.verifyAndSaveSession({ token: tokA, refresh: 'ref-fail-0123456789' }),
      (err) => err.code === 'VAULT_PERSIST_FAILED'
    );
    assert.equal(fs.existsSync(badPath), false);
    assert.equal(badVault.getProvider('soundcloud').status, VaultStatus.EMPTY);

    // Corrupt vault initializes to FAILED
    fs.writeFileSync(badPath, '{bad-json', 'utf8');
    const corruptVault = new ExternalSessionVault({ vaultPath: badPath, safeStorage, platform: 'win32' });
    const corruptSvc = new SoundCloudSessionService({ vault: corruptVault });
    const corruptStatus = corruptSvc.initialize();
    assert.equal(corruptStatus.state, SoundCloudSessionState.FAILED);
    assert.equal(corruptStatus.connected, false);
    assert.equal(corruptStatus.errorCode, VaultStatus.CORRUPTED);
  } finally {
    svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
