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

test('fetchTvAccount uses youtubei.js ClientType.TV signIn + account.getInfo() and maps identity', async () => {
  const { ClientType } = require('youtubei.js');
  let createCfg = null;
  let signedInCreds = null;
  let getInfoArgs = null;

  const acc = await fetchTvAccount({
    accessToken: 'tv-acc-secret-123',
    refreshToken: 'tv-ref-secret-456',
    expiresIn: 3600
  }, {
    createInnertube: async (cfg) => {
      createCfg = cfg;
      return {
        session: {
          signIn: async (creds) => {
            signedInCreds = creds;
          }
        },
        account: {
          getInfo: async (...args) => {
            getInfoArgs = args;
            return {
              contents: {
                header: { title: { text: 'Accounts' } },
                contents: [
                  {
                    account_name: { text: 'TV User' },
                    channel_handle: { text: '@tvuser' },
                    is_selected: true,
                    account_photo: [{ url: 'http://insecure.example/a.jpg' }, { url: 'https://yt3.ggpht.com/avatar.jpg' }]
                  }
                ]
              }
            };
          }
        }
      };
    }
  });

  assert.equal(createCfg.client_type, ClientType.TV);
  assert.equal(createCfg.retrieve_player, false);
  assert.equal(signedInCreds.access_token, 'tv-acc-secret-123');
  assert.equal(signedInCreds.refresh_token, 'tv-ref-secret-456');
  assert.ok(!Number.isNaN(Date.parse(signedInCreds.expiry_date)));
  assert.deepEqual(getInfoArgs, []);
  assert.equal(acc.displayName, 'TV User');
  assert.equal(acc.handle, '@tvuser');
  assert.equal(acc.avatarUrl, 'https://yt3.ggpht.com/avatar.jpg');
  assert.equal(acc.identityType, 'yt_tv_device_oauth');
  assert.ok(acc.id.startsWith('yt_tv_'));
});

test('fetchTvAccount redacts tokens and extracts safe diagnostics for 400 JSON, HTML, empty, and 401/403', async () => {
  const cases = [
    {
      name: '400 JSON InnertubeError.info',
      err: Object.assign(new Error('Request failed Bearer tv-acc-secret-999'), {
        status: 400,
        info: { error: { status: 'INVALID_ARGUMENT', message: 'Bad request with tv-acc-secret-999' } }
      }),
      expectedCode: 'ACCOUNT_VERIFY_FAILED',
      expectedStatus: 400,
      expectedErrorCode: 'INVALID_ARGUMENT'
    },
    {
      name: '400 HTML body',
      err: Object.assign(new Error('Unexpected token < in JSON'), {
        status: 400,
        body: '<html><body>400 Bad Request Bearer tv-acc-secret-999</body></html>'
      }),
      expectedCode: 'ACCOUNT_VERIFY_FAILED',
      expectedStatus: 400,
      expectedErrorCode: null
    },
    {
      name: '400 empty body',
      err: Object.assign(new Error(''), { status: 400, body: '' }),
      expectedCode: 'ACCOUNT_VERIFY_FAILED',
      expectedStatus: 400,
      expectedErrorCode: null
    },
    {
      name: '401 expired',
      err: Object.assign(new Error('Unauthorized Bearer tv-acc-secret-999'), { status: 401 }),
      expectedCode: 'EXPIRED',
      expectedStatus: 401,
      expectedErrorCode: null
    },
    {
      name: '403 expired',
      err: Object.assign(new Error('Forbidden'), { status: 403 }),
      expectedCode: 'EXPIRED',
      expectedStatus: 403,
      expectedErrorCode: null
    }
  ];

  for (const c of cases) {
    await assert.rejects(
      () => fetchTvAccount({
        accessToken: 'tv-acc-secret-999',
        refreshToken: 'tv-ref-secret-888',
        expiresAt: Date.now() + 3600000
      }, {
        createInnertube: async () => ({
          session: { signIn: async () => {} },
          account: { getInfo: async () => { throw c.err; } }
        })
      }),
      (err) => {
        assert.equal(err.code, c.expectedCode, c.name);
        assert.equal(err.httpStatus, c.expectedStatus, c.name);
        assert.equal(err.errorCode, c.expectedErrorCode, c.name);
        assert.equal(err.diagnosticCategory, 'ACCOUNT_VERIFY_FAILED', c.name);
        assert.equal(err.clientName, 'TVHTML5', c.name);
        assert.equal(err.youtubeiVersion, '18.3.0', c.name);
        assert.ok(!err.message.includes('tv-acc-secret-999'), `${c.name}: leaked access token`);
        assert.ok(!err.message.includes('tv-ref-secret-888'), `${c.name}: leaked refresh token`);
        assert.ok(!/Bearer\s+tv-/i.test(err.message), `${c.name}: leaked Bearer`);
        return true;
      }
    );
  }
});

test('fetchTvAccount + refreshAccessToken + vault restart restore roundtrip', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-tv-restore-'));
  const tvPath = path.join(tmpDir, 'ytm-tv-oauth.enc');
  const safeStorage = makeFakeSafeStorage(true);

  const refreshed = await refreshAccessToken({
    clientId: 'tv-client-id',
    clientSecret: 'tv-client-secret',
    refreshToken: 'tv-ref-1',
    fetchImpl: async () => makeJsonResponse(200, {
      access_token: 'tv-acc-2',
      expires_in: 3600,
      token_type: 'Bearer'
    })
  });
  assert.equal(refreshed.access_token, 'tv-acc-2');

  const account = await fetchTvAccount({
    accessToken: refreshed.access_token,
    refreshToken: 'tv-ref-1',
    expiresIn: refreshed.expires_in
  }, {
    createInnertube: async () => ({
      session: { signIn: async () => {} },
      account: {
        getInfo: async () => ({
          contents: {
            header: { title: { text: 'Accounts' } },
            contents: [{
              account_name: 'Restored User',
              channel_handle: '@restored',
              is_selected: true,
              account_photo: [{ url: 'https://yt3.ggpht.com/restored.jpg' }]
            }]
          }
        })
      }
    })
  });

  writeTvOAuthVault({
    filePath: tvPath,
    safeStorage,
    payload: {
      version: 1,
      authMode: 'yt_tv_device_oauth',
      accessToken: refreshed.access_token,
      refreshToken: 'tv-ref-1',
      account
    }
  });

  const restored = readTvOAuthVault({ filePath: tvPath, safeStorage });
  assert.ok(restored.data);
  assert.equal(restored.data.accessToken, 'tv-acc-2');
  assert.equal(restored.data.account.displayName, 'Restored User');
  assert.equal(restored.data.account.identityType, 'yt_tv_device_oauth');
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

test('extractTvAccountFromInfo handles AccountItemSection, selection, header exclusion, and ambiguous/empty errors', () => {
  const { extractTvAccountFromInfo } = require('../src/main/browser-login/ytm-tv-device-auth');

  // 1. Selected item among multiple + CompactLink ignored + header.title ignored
  const multi = extractTvAccountFromInfo({
    contents: {
      header: { title: { text: 'Accounts' } },
      contents: [
        { title: { text: 'Add account' } }, // CompactLink (no account_name)
        { account_name: { text: 'First User' }, channel_handle: { text: '@first' }, is_selected: false, account_photo: [] },
        { account_name: { text: 'Second User' }, channel_handle: { text: '@second' }, is_selected: true, account_photo: [{ url: 'https://yt3.ggpht.com/second.jpg' }] }
      ]
    }
  });
  assert.equal(multi.displayName, 'Second User');
  assert.equal(multi.handle, '@second');
  assert.equal(multi.avatarUrl, 'https://yt3.ggpht.com/second.jpg');

  // 2. Single non-selected item allowed, missing avatar/handle handled
  const single = extractTvAccountFromInfo({
    contents: {
      header: { title: { text: 'Accounts' } },
      contents: [
        { account_name: { toString: () => 'Solo User' }, is_selected: false, account_photo: [{ url: 'http://insecure.example/x.jpg' }] }
      ]
    }
  });
  assert.equal(single.displayName, 'Solo User');
  assert.equal(single.handle, null);
  assert.equal(single.avatarUrl, null);
  assert.ok(single.id.startsWith('yt_tv_'));

  // 3. Empty section -> ACCOUNT_PROFILE_UNAVAILABLE
  assert.throws(
    () => extractTvAccountFromInfo({ contents: { header: { title: { text: 'Accounts' } }, contents: [] } }),
    (err) => err && err.code === 'ACCOUNT_PROFILE_UNAVAILABLE'
  );

  // 4. Ambiguous multi-account without is_selected -> ACCOUNT_PROFILE_UNAVAILABLE
  assert.throws(
    () => extractTvAccountFromInfo({
      contents: {
        header: { title: { text: 'Accounts' } },
        contents: [
          { account_name: { text: 'A' }, is_selected: false },
          { account_name: { text: 'B' }, is_selected: false }
        ]
      }
    }),
    (err) => err && err.code === 'ACCOUNT_PROFILE_UNAVAILABLE'
  );
});

test('YtmTvSessionManager lifecycle: signIn, update-credentials atomic persist, network/401 handling, auth-error, disconnect', async () => {
  const { EventEmitter } = require('events');
  const { YtmTvSessionManager } = require('../src/main/browser-login/ytm-tv-device-auth');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-tv-mgr-'));
  const vaultPath = path.join(tmpDir, 'ytm-tv-oauth.enc');
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^enc:/, '')
  };

  let sessionEmitter = null;
  let signedInCreds = null;
  let getInfoMode = 'ok';
  let revokedTokens = [];

  const createMockInnertube = async () => {
    sessionEmitter = new EventEmitter();
    sessionEmitter.signIn = async (creds) => {
      signedInCreds = creds;
    };
    return {
      session: sessionEmitter,
      account: {
        getInfo: async () => {
          if (getInfoMode === '401') {
            const err = new Error('Request failed with status code 401');
            err.response = { status: 401 };
            throw err;
          }
          if (getInfoMode === 'network') {
            throw new Error('fetch failed: ECONNRESET');
          }
          return {
            contents: {
              header: { title: { text: 'Accounts' } },
              contents: [{ account_name: { text: 'TV Session User' }, channel_handle: { text: '@tvsession' }, is_selected: true }]
            }
          };
        }
      }
    };
  };

  const mgr = new YtmTvSessionManager({
    filePath: vaultPath,
    safeStorage: mockSafeStorage,
    createInnertube: createMockInnertube,
    revokeToken: async (tok) => { revokedTokens.push(tok); return { revoked: true }; }
  });

  // 1. Initialize & persist
  const initRes = await mgr.initializeWithCredentials({
    accessToken: 'tv-access-1',
    refreshToken: 'tv-refresh-1',
    expiresAt: Date.now() + 3600_000
  });
  assert.equal(initRes.account.displayName, 'TV Session User');
  assert.equal(fs.existsSync(vaultPath), true);

  // 2. update-credentials persists atomically and preserves account
  await sessionEmitter.emit('update-credentials', {
    credentials: {
      access_token: 'tv-access-refreshed-2',
      refresh_token: 'tv-refresh-1',
      expiry_date: new Date(Date.now() + 7200_000).toISOString()
    }
  });
  const vaultAfterUpdate = readTvOAuthVault({ filePath: vaultPath, safeStorage: mockSafeStorage });
  assert.equal(vaultAfterUpdate.status, 'OK');
  assert.equal(vaultAfterUpdate.data.accessToken, 'tv-access-refreshed-2');
  assert.equal(vaultAfterUpdate.data.account.displayName, 'TV Session User');

  // 3. Restart restore
  const mgr2 = new YtmTvSessionManager({
    filePath: vaultPath,
    safeStorage: mockSafeStorage,
    createInnertube: createMockInnertube,
    revokeToken: async (tok) => { revokedTokens.push(tok); return { revoked: true }; }
  });
  const restored = await mgr2.restoreAndVerifySession();
  assert.equal(restored.connected, true);
  assert.equal(restored.status, 'READY_CONNECTED');
  assert.equal(signedInCreds.access_token, 'tv-access-refreshed-2');

  // 4. Network error preserves stored credentials and returns TRANSIENT_ERROR
  getInfoMode = 'network';
  mgr2.dispose();
  const transient = await mgr2.restoreAndVerifySession();
  assert.equal(transient.connected, false);
  assert.equal(transient.status, 'TRANSIENT_ERROR');
  assert.equal(fs.existsSync(vaultPath), true);

  // 5. 401 -> EXPIRED
  getInfoMode = '401';
  const expired = await mgr2.restoreAndVerifySession();
  assert.equal(expired.connected, false);
  assert.equal(expired.status, 'EXPIRED');

  // 6. disconnect revokes and removes vault
  getInfoMode = 'ok';
  await mgr2.restoreAndVerifySession();
  await mgr2.disconnect();
  assert.equal(fs.existsSync(vaultPath), false);
  assert.ok(revokedTokens.length >= 1);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('fetchTvLibrary fetches liked tracks (LM not LL) + playlists with getContinuation() and handles partial failures', async () => {
  const { fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  const requestedIds = [];
  const mockYt = {
    getPlaylist: async (id) => {
      requestedIds.push(id);
      if (id === 'LM') {
        return {
          items: [{ id: 'vid-1', title: { text: 'Liked Song 1' }, author: { name: 'Artist 1' }, duration: { seconds: 180 } }],
          has_continuation: true,
          getContinuation: async () => ({
            items: [{ id: 'vid-2', title: { text: 'Liked Song 2' }, author: { name: 'Artist 2' }, duration: { seconds: 200 } }],
            has_continuation: false
          })
        };
      }
      return {
        items: [{ id: 'vid-3', title: { text: 'Playlist Song 1' }, author: { name: 'Artist 3' } }],
        has_continuation: false
      };
    },
    getPlaylists: async () => ({
      playlists: [{ id: 'PL123', title: { text: 'My TV Playlist' }, video_count: 1 }]
    })
  };

  const res = await fetchTvLibrary({ getSession: async () => mockYt }, { includePlaylistTracks: true });
  assert.equal(res.success, true);
  assert.equal(res.authMode, 'yt_tv_device_oauth');
  assert.equal(requestedIds.includes('LM'), true);
  assert.equal(requestedIds.includes('LL'), false);
  assert.equal(res.likedTracks.length, 2);
  assert.strictEqual(res.likes, res.likedTracks);
  assert.strictEqual(res.liked, res.likedTracks);
  assert.equal(res.playlists.length, 1);
  assert.equal(res.playlists[0].tracks.length, 1);
  assert.deepEqual(res.albums, []);
  assert.deepEqual(res.savedAlbums, []);
  assert.equal(res.partial, false);

  // Partial failure: playlists throws, likes succeeds
  const partialRes = await fetchTvLibrary({
    getSession: async () => ({
      getPlaylist: mockYt.getPlaylist,
      getPlaylists: async () => { throw new Error('Playlists endpoint 503'); }
    })
  });
  assert.equal(partialRes.success, true);
  assert.equal(partialRes.partial, true);
  assert.equal(partialRes.likedTracks.length, 2);
  assert.equal(partialRes.warnings.length, 1);
});

test('fetchTvLibrary paginates feed.playlists, deduplicates by normalized ID, and handles cap/continuation failure', async () => {
  const { fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  const mockYt = {
    getPlaylists: async () => ({
      playlists: [
        { id: 'VLPL1', title: { text: 'Playlist 1' }, video_count: 2 },
        { id: 'PL2', title: { text: 'Playlist 2' }, video_count: 3 }
      ],
      has_continuation: true,
      getContinuation: async () => ({
        playlists: [
          { id: 'PL1', title: { text: 'Playlist 1 Dup' }, video_count: 2 },
          { id: 'PL3', title: { text: 'Playlist 3' }, video_count: 4 }
        ],
        has_continuation: false
      })
    })
  };

  const res = await fetchTvLibrary({ getSession: async () => mockYt }, { doLikes: false, doPlaylists: true });
  assert.equal(res.success, true);
  assert.equal(res.partial, false);
  assert.deepEqual(res.playlists.map((p) => p.id), ['PL1', 'PL2', 'PL3']);

  // Cap reached with has_continuation still true -> partial: true + warning
  const cappedYt = {
    getPlaylists: async () => ({
      playlists: [{ id: 'PL10', title: { text: 'Page 1' } }],
      has_continuation: true,
      getContinuation: async () => ({
        playlists: [{ id: 'PL11', title: { text: 'Page 2' } }],
        has_continuation: true,
        getContinuation: async () => ({ playlists: [] })
      })
    })
  };
  const cappedRes = await fetchTvLibrary({ getSession: async () => cappedYt }, { doLikes: false, doPlaylists: true, maxPlaylistPages: 2 });
  assert.equal(cappedRes.success, true);
  assert.equal(cappedRes.partial, true);
  assert.equal(cappedRes.playlists.length, 2);
  assert.ok(cappedRes.warnings.some((w) => w.includes('truncated at 2 pages')));

  // Later page continuation throws -> preserves earlier playlists, partial: true
  const failingContYt = {
    getPlaylists: async () => ({
      playlists: [{ id: 'PL20', title: { text: 'Page 1' } }],
      has_continuation: true,
      getContinuation: async () => { throw new Error('502 Bad Gateway'); }
    })
  };
  const failContRes = await fetchTvLibrary({ getSession: async () => failingContYt }, { doLikes: false, doPlaylists: true });
  assert.equal(failContRes.success, true);
  assert.equal(failContRes.partial, true);
  assert.equal(failContRes.playlists.length, 1);
  assert.ok(failContRes.warnings.some((w) => w.includes('502 Bad Gateway')));
});

test('collectPlaylistTracksWithContinuation returns metadata (pagesFetched, hasMore, complete) and marks library partial on cap', async () => {
  const { collectPlaylistTracksWithContinuation, fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  const initial = {
    items: [{ id: 't1', title: { text: 'Track 1' }, author: { name: 'A1' } }],
    has_continuation: true,
    getContinuation: async () => ({
      items: [{ id: 't2', title: { text: 'Track 2' }, author: { name: 'A2' } }],
      has_continuation: true,
      getContinuation: async () => ({
        items: [{ id: 't3', title: { text: 'Track 3' }, author: { name: 'A3' } }],
        has_continuation: false
      })
    })
  };

  const capped = await collectPlaylistTracksWithContinuation(initial, 2);
  assert.equal(capped.tracks.length, 2);
  assert.equal(capped.pagesFetched, 2);
  assert.equal(capped.hasMore, true);
  assert.equal(capped.complete, false);

  const full = await collectPlaylistTracksWithContinuation(initial, 5);
  assert.equal(full.tracks.length, 3);
  assert.equal(full.pagesFetched, 3);
  assert.equal(full.hasMore, false);
  assert.equal(full.complete, true);

  const libRes = await fetchTvLibrary({
    getSession: async () => ({ getPlaylist: async () => initial })
  }, { doLikes: true, doPlaylists: false, maxTrackPages: 2 });
  assert.equal(libRes.success, true);
  assert.equal(libRes.partial, true);
  assert.ok(libRes.warnings.some((w) => w.includes('truncated at 2 pages')));
});

test('fetchTvLibrary enforces expectedAccountId, generation fencing, and AbortSignal cancellation', async () => {
  const { fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  // Account mismatch before start
  const mismatchRes = await fetchTvLibrary({
    _generation: 1,
    _account: { id: 'acc-2' },
    getSession: async () => ({})
  }, { expectedAccountId: 'acc-1' });
  assert.equal(mismatchRes.success, false);
  assert.equal(mismatchRes.errorCode, 'ACCOUNT_CHANGED');
  assert.equal(mismatchRes.status, 409);

  // Generation race during pagination
  const sessionMgr = {
    _generation: 1,
    _account: { id: 'acc-1' },
    getSession: async () => ({
      getPlaylist: async () => ({
        items: [{ id: 't1', title: { text: 'T1' }, author: { name: 'A1' } }],
        has_continuation: true,
        getContinuation: async () => {
          sessionMgr._generation = 2;
          return { items: [], has_continuation: false };
        }
      })
    })
  };
  const raceRes = await fetchTvLibrary(sessionMgr, { expectedAccountId: 'acc-1', doPlaylists: false });
  assert.equal(raceRes.success, false);
  assert.equal(raceRes.errorCode, 'ACCOUNT_CHANGED');

  // AbortSignal cancellation (simulating cancel-library-sync)
  const controller = new AbortController();
  const cancelRes = await fetchTvLibrary({
    _generation: 1,
    _account: { id: 'acc-1' },
    getSession: async () => ({
      getPlaylist: async () => {
        controller.abort();
        return { items: [], has_continuation: false };
      }
    })
  }, { expectedAccountId: 'acc-1', signal: controller.signal, doPlaylists: false });
  assert.equal(cancelRes.success, false);
  assert.equal(cancelRes.errorCode, 'CANCELLED');
  assert.equal(cancelRes.status, 499);
});

test('YtmTvSessionManager update-credentials persistence failure does not throw unhandledRejection and fences session', async () => {
  const { EventEmitter } = require('events');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { YtmTvSessionManager } = require('../src/main/browser-login/ytm-tv-device-auth');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-tv-persist-fail-'));
  const vaultPath = path.join(tmpDir, 'ytm-tv-oauth.enc');
  const emitter = new EventEmitter();
  const statusEvents = [];
  let allowEncrypt = true;

  const mockSafeStorage = {
    isEncryptionAvailable: () => allowEncrypt,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8')
  };

  const mgr = new YtmTvSessionManager({
    filePath: vaultPath,
    safeStorage: mockSafeStorage,
    onSessionChange: (s) => statusEvents.push(s),
    createInnertube: async () => ({
      session: Object.assign(emitter, { signIn: async () => {} }),
      account: {
        getInfo: async () => ({
          contents: [{
            contents: [{
              account_name: { text: 'Test User' },
              is_selected: true,
              endpoint: { payload: { browseId: 'UC_TEST_123' } }
            }]
          }]
        })
      }
    })
  });

  await mgr.initializeWithCredentials({ access_token: 'tok-1', refresh_token: 'ref-1' });
  assert.ok(fs.existsSync(vaultPath));
  const initialVaultBytes = fs.readFileSync(vaultPath);

  // Now fail persistence on update-credentials
  allowEncrypt = false;
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.once('unhandledRejection', onUnhandled);

  emitter.emit('update-credentials', { credentials: { access_token: 'tok-2', refresh_token: 'ref-2' } });
  await new Promise((r) => setTimeout(r, 30));
  process.removeListener('unhandledRejection', onUnhandled);

  assert.equal(unhandled, null);
  assert.equal(mgr._lastStatus.connected, false);
  assert.equal(mgr._lastStatus.status, 'SECURE_STORAGE_UNAVAILABLE');
  assert.equal(mgr._yt, null);
  assert.ok(statusEvents.some((s) => s.status === 'SECURE_STORAGE_UNAVAILABLE' && !JSON.stringify(s).includes('tok-2')));
  assert.deepEqual(fs.readFileSync(vaultPath), initialVaultBytes);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('extractTvAccountFromInfo rejects N/A and placeholder profiles, and prefers endpoint browseId/channelId', () => {
  const { extractTvAccountFromInfo } = require('../src/main/browser-login/ytm-tv-device-auth');

  assert.throws(() => extractTvAccountFromInfo({
    contents: [{ contents: [{ account_name: { text: 'N/A' }, is_selected: true }] }]
  }), (err) => err.code === 'ACCOUNT_PROFILE_UNAVAILABLE');

  assert.throws(() => extractTvAccountFromInfo({
    contents: [{ contents: [{ account_name: { runs: [{ text: '[object Object]' }] }, is_selected: true }] }]
  }), (err) => err.code === 'ACCOUNT_PROFILE_UNAVAILABLE');

  const withBrowseId = extractTvAccountFromInfo({
    contents: [{
      contents: [{
        account_name: { text: 'Real User' },
        channel_handle: { text: '@realuser' },
        is_selected: true,
        endpoint: { payload: { browseId: 'UC_REAL_CHANNEL_ID' } }
      }]
    }]
  });
  const withoutBrowseId = extractTvAccountFromInfo({
    contents: [{
      contents: [{
        account_name: { text: 'Real User' },
        channel_handle: { text: '@realuser' },
        is_selected: true
      }]
    }]
  });
  assert.notEqual(withBrowseId.id, withoutBrowseId.id);
});

test('fetchTvLibrary preserves error classifications (TRANSIENT_ERROR, EXPIRED, SECURE_STORAGE_UNAVAILABLE, CORRUPTED_VAULT, PERSIST_FAILED, ACCOUNT_VERIFY_FAILED)', async () => {
  const { fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  const cases = [
    { code: 'TRANSIENT_ERROR', expectedStatus: 503 },
    { code: 'EXPIRED', expectedStatus: 401 },
    { code: 'SECURE_STORAGE_UNAVAILABLE', expectedStatus: 500 },
    { code: 'CORRUPTED_VAULT', expectedStatus: 500 },
    { code: 'PERSIST_FAILED', expectedStatus: 500 },
    { code: 'ACCOUNT_VERIFY_FAILED', expectedStatus: 502 }
  ];

  for (const c of cases) {
    const res = await fetchTvLibrary({
      getSession: async () => {
        const err = new Error(`Simulated ${c.code}`);
        err.code = c.code;
        throw err;
      }
    });
    assert.equal(res.success, false);
    assert.equal(res.errorCode, c.code);
    assert.equal(res.status, c.expectedStatus);
    assert.equal(res.httpStatus, c.expectedStatus);
  }
});
