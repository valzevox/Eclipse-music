'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  YtmTvDeviceAuth,
  OAUTH_IPC_CHANNELS,
  YTM_TV_OAUTH_CAPABILITIES,
  YTM_TV_OAUTH_LIMITATIONS,
  refreshAccessToken,
  revokeToken,
  fetchTvAccount,
  readTvOAuthVault,
  writeTvOAuthVault,
  removeTvOAuthVault
} = require('../src/main/browser-login/ytm-tv-device-auth');
const { ProviderAuthService, AuthState } = require('../src/main/browser-login/provider-auth-service');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

function makeFakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (str) => Buffer.from(`enc:${Buffer.from(str, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buf) => {
      const raw = buf.toString('utf8');
      if (!raw.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    }
  };
}

test('YtmTvDeviceAuth: device code request, youtube.com/activate?user_code=, slow_down (+5s), authorization_pending, and token return', async () => {
  const openedUrls = [];
  const sleepDelays = [];
  const phases = [];
  let tokenPolls = 0;

  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (String(url).includes('/o/oauth2/device/code')) {
      const body = JSON.parse(init.body);
      assert.equal(body.client_id, 'tv-client-id');
      assert.equal(body.device_model, 'ytlr::');
      assert.match(body.device_id, /^[0-9a-f-]{36}$/i);
      return makeJsonResponse(200, {
        device_code: 'dev-code-123',
        user_code: 'ABCD-EFGH',
        verification_url: 'https://www.youtube.com/activate',
        expires_in: 1800,
        interval: 5
      });
    }
    if (String(url).includes('/o/oauth2/token')) {
      tokenPolls += 1;
      if (tokenPolls === 1) return makeJsonResponse(400, { error: 'authorization_pending' });
      if (tokenPolls === 2) return makeJsonResponse(400, { error: 'slow_down' });
      return makeJsonResponse(200, {
        access_token: 'tv-access-1',
        refresh_token: 'tv-refresh-1',
        expires_in: 3600,
        token_type: 'Bearer'
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const auth = new YtmTvDeviceAuth({
    disableCompanionWindow: true,
    shell: { openExternal: async (u) => { openedUrls.push(u); } },
    fetchImpl,
    getClientIdentity: async () => ({ client_id: 'tv-client-id', client_secret: 'tv-client-secret' }),
    sleepImpl: async (ms) => { sleepDelays.push(ms); },
    onPhase: (p, info) => phases.push({ p, ytmPhase: info.ytmPhase, userCode: info.userCode })
  });

  const result = await auth.startLogin();
  assert.equal(result.authMode, 'yt_tv_device_oauth');
  assert.equal(result.tokens.accessToken, 'tv-access-1');
  assert.equal(result.tokens.refreshToken, 'tv-refresh-1');
  assert.deepEqual(openedUrls, ['https://www.youtube.com/activate?user_code=ABCD-EFGH']);
  assert.deepEqual(sleepDelays, [5000, 5000, 10000]);
  assert.ok(phases.some((x) => x.ytmPhase === 'waiting_for_authorization' && x.userCode === 'ABCD-EFGH'));
});

test('YtmTvDeviceAuth: handles expired_token and access_denied', async () => {
  for (const [errCode, expectedCode, expectedCancelled] of [
    ['expired_token', 'OAUTH_DEVICE_CODE_EXPIRED', false],
    ['access_denied', 'LOGIN_WINDOW_CANCELLED', true]
  ]) {
    const auth = new YtmTvDeviceAuth({
      disableCompanionWindow: true,
      shell: { openExternal: async () => {} },
      getClientIdentity: async () => ({ client_id: 'cid', client_secret: 'csec' }),
      sleepImpl: async () => {},
      fetchImpl: async (url) => {
        if (String(url).includes('/device/code')) {
          return makeJsonResponse(200, { device_code: 'dc', user_code: '1234-5678', interval: 1 });
        }
        return makeJsonResponse(400, { error: errCode });
      }
    });
    await assert.rejects(
      () => auth.startLogin(),
      (err) => err.code === expectedCode && Boolean(err.cancelled) === expectedCancelled
    );
  }
});

test('YtmTvDeviceAuth: cancel stops polling cleanly via AbortController', async () => {
  let pollCount = 0;
  let aborted = false;

  const auth = new YtmTvDeviceAuth({
    disableCompanionWindow: true,
    shell: { openExternal: async () => {} },
    getClientIdentity: async () => ({ client_id: 'cid', client_secret: 'csec' }),
    sleepImpl: (ms, signal) => new Promise((resolve, reject) => {
      if (signal.aborted) { aborted = true; return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); }
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }, { once: true });
    }),
    fetchImpl: async (url) => {
      if (String(url).includes('/device/code')) {
        return makeJsonResponse(200, { device_code: 'dc', user_code: 'CODE-9999', interval: 5 });
      }
      pollCount += 1;
      return makeJsonResponse(400, { error: 'authorization_pending' });
    }
  });

  const p = auth.startLogin();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  auth.cancel('LOGIN_WINDOW_CANCELLED');

  await assert.rejects(() => p, (err) => err.cancelled === true && err.code === 'LOGIN_WINDOW_CANCELLED');
  assert.equal(aborted, true);
  assert.equal(pollCount, 0);
});

test('refreshAccessToken is single-flight and revokeToken uses redirect:error', async () => {
  let refreshCalls = 0;
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (String(url).includes('/o/oauth2/token')) {
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return makeJsonResponse(200, { access_token: 'new-access', expires_in: 3600 });
    }
    if (String(url).includes('/revoke')) {
      return makeJsonResponse(200, {});
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const getClientIdentity = async () => ({ client_id: 'cid', client_secret: 'csec' });
  const [r1, r2] = await Promise.all([
    refreshAccessToken({ refreshToken: 'rf-single-1', fetchImpl, getClientIdentity }),
    refreshAccessToken({ refreshToken: 'rf-single-1', fetchImpl, getClientIdentity })
  ]);
  assert.equal(refreshCalls, 1);
  assert.equal(r1.access_token, 'new-access');
  assert.equal(r2.access_token, 'new-access');

  const rev = await revokeToken({ token: 'rf-single-1', fetchImpl });
  assert.equal(rev.revoked, true);
});

test('fetchTvAccount queries TVHTML5 account_menu with redirect:error', async () => {
  const acc = await fetchTvAccount('tv-acc-token', {
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers['X-YouTube-Client-Name'], '7');
      assert.equal(init.headers.Authorization, 'Bearer tv-acc-token');
      const body = JSON.parse(init.body);
      assert.equal(body.context.client.clientName, 'TVHTML5');
      return makeJsonResponse(200, {
        actions: [{
          openPopupAction: {
            popup: {
              multiPageMenuRenderer: {
                header: {
                  activeAccountHeaderRenderer: {
                    accountName: { simpleText: 'TV User' },
                    channelHandle: { simpleText: '@tvuser' },
                    accountPhoto: { thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg' }] }
                  }
                }
              }
            }
          }
        }]
      });
    }
  });
  assert.equal(acc.displayName, 'TV User');
  assert.equal(acc.handle, '@tvuser');
  assert.equal(acc.avatarUrl, 'https://yt3.ggpht.com/avatar.jpg');
  assert.ok(acc.id.startsWith('yt_tv_'));
});

test('ytm-tv-oauth.enc vault is atomic, fail-closed, and never touches legacy vaults', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-tv-oauth-'));
  const tvPath = path.join(tmpDir, 'ytm-tv-oauth.enc');
  const safeStorage = makeFakeSafeStorage(true);
  const unavailableStorage = makeFakeSafeStorage(false);

  assert.throws(
    () => writeTvOAuthVault({ filePath: tvPath, safeStorage: unavailableStorage, payload: { accessToken: 'a' } }),
    (err) => err.code === 'SECURE_STORAGE_UNAVAILABLE'
  );

  for (const protectedName of ['ytm-accounts.enc', '.ytm-master-key.bin', 'google-oauth.enc']) {
    const p = path.join(tmpDir, protectedName);
    assert.throws(
      () => writeTvOAuthVault({ filePath: p, safeStorage, payload: { a: 1 } }),
      (err) => err.code === 'PROTECTED_VAULT_FILE'
    );
    assert.throws(
      () => removeTvOAuthVault(p),
      (err) => err.code === 'PROTECTED_VAULT_FILE'
    );
  }

  writeTvOAuthVault({ filePath: tvPath, safeStorage, payload: { authMode: 'yt_tv_device_oauth', accessToken: 'sec' } });
  const readBack = readTvOAuthVault({ filePath: tvPath, safeStorage });
  assert.equal(readBack.status, 'OK');
  assert.equal(readBack.data.accessToken, 'sec');
  assert.equal(removeTvOAuthVault(tvPath), true);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('ProviderAuthService accepts yt_tv_device_oauth and never leaks tokens in status', async () => {
  const svc = new ProviderAuthService({
    connectedCloseDelayMs: 0,
    openPopup: () => ({
      open: async () => ({
        provider: 'youtube',
        authMode: 'yt_tv_device_oauth',
        tokens: { accessToken: 'secret-tv-access', refreshToken: 'secret-tv-refresh', expiresAt: Date.now() + 3600000 },
        capabilities: YTM_TV_OAUTH_CAPABILITIES,
        limitations: [...YTM_TV_OAUTH_LIMITATIONS]
      })
    }),
    youtubeAdapter: {
      verifyAndPersist: async (creds) => {
        assert.equal(creds.authMode, 'yt_tv_device_oauth');
        return { account: { id: 'yt_tv_1', displayName: 'TV User' }, persisted: true };
      }
    }
  });
  const res = await svc.connect('youtube', { operationId: 'tv-op-1' });
  assert.equal(res.connected, true);
  assert.equal(svc.getStatus('youtube').state, AuthState.CONNECTED);
  const serialized = JSON.stringify(svc.getStatus('youtube'));
  assert.equal(serialized.includes('secret-tv-access'), false);
  assert.equal(serialized.includes('secret-tv-refresh'), false);
});

test('Security invariants: CSP SHA-256 matches companion inline script and zero hardcoded TV secrets', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src/renderer/ytm-oauth-companion.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch);
  const expectedHash = crypto.createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64');
  assert.ok(html.includes(`'sha256-${expectedHash}'`), 'CSP script-src sha256 must match inline script');

  const tvSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/main/browser-login/ytm-tv-device-auth.js'), 'utf8');
  assert.equal(/GOCSPX-[A-Za-z0-9_-]+/.test(tvSrc), false);
  assert.equal(/\.apps\.googleusercontent\.com/.test(tvSrc), false);
  assert.ok(OAUTH_IPC_CHANNELS.COPY_CODE);
  assert.ok(OAUTH_IPC_CHANNELS.OPEN_ACTIVATE);
});
