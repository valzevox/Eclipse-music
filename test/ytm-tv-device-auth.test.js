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

test('mapTvPlaylistItemToTrack supports MusicResponsiveListItem artists[], Video authors/author, LockupView metadata & CollectionThumbnailView, and rejects N/A/invalid values', () => {
  const { mapTvPlaylistItemToTrack } = require('../src/main/browser-login/ytm-tv-device-auth');

  // 1. MusicResponsiveListItem song: artists[] without author, MusicThumbnail contents, empty thumbnails[]
  const song = mapTvPlaylistItemToTrack({
    id: 'vidSong1111',
    title: 'Neon Horizon',
    artists: [{ name: 'Artist One' }, { name: 'Artist Two' }],
    duration: { text: '3:30', seconds: 210 },
    thumbnails: [],
    thumbnail: { contents: [{ url: 'https://lh3.googleusercontent.com/song-thumb.jpg' }] }
  });
  assert.deepEqual(song, {
    id: 'vidSong1111',
    videoId: 'vidSong1111',
    title: 'Neon Horizon',
    artist: 'Artist One, Artist Two',
    artists: ['Artist One', 'Artist Two'],
    duration: 210,
    thumbnail: 'https://lh3.googleusercontent.com/song-thumb.jpg',
    cover: 'https://lh3.googleusercontent.com/song-thumb.jpg',
    url: 'https://www.youtube.com/watch?v=vidSong1111',
    source: 'yt_tv_device_oauth',
    platform: 'ytmusic'
  });

  // Single valid artist preserves artist string + artists array
  const singleArtistSong = mapTvPlaylistItemToTrack({
    id: 'vidSingle11',
    title: 'Solo Wave',
    artists: [{ name: 'Solo Artist' }],
    duration: { seconds: 195 }
  });
  assert.equal(singleArtistSong.artist, 'Solo Artist');
  assert.deepEqual(singleArtistSong.artists, ['Solo Artist']);
  assert.equal(singleArtistSong.duration, 195);

  // 2. MusicResponsiveListItem video: authors[] without artists[] or author
  const videoItem = mapTvPlaylistItemToTrack({
    id: 'vidClip2222',
    title: 'Live Session',
    authors: [{ name: 'Studio Channel' }, { name: 'Guest Channel' }],
    duration: { seconds: 185 },
    thumbnails: [{ url: 'https://i.ytimg.com/vi/vidClip2222/hqdefault.jpg' }]
  });
  assert.equal(videoItem.artist, 'Studio Channel, Guest Channel');
  assert.deepEqual(videoItem.artists, ['Studio Channel', 'Guest Channel']);
  assert.equal(videoItem.cover, 'https://i.ytimg.com/vi/vidClip2222/hqdefault.jpg');

  // 3. PlaylistVideo: author fallback, NaN duration sanitized to null, N/A author rejected
  const pvValid = mapTvPlaylistItemToTrack({
    id: 'vidPV333333',
    title: { text: 'PV Track' },
    author: { name: 'Video Creator' },
    duration: { text: 'N/A', seconds: Number.NaN },
    thumbnails: [{ url: 'http://insecure.example/x.jpg' }, { url: 'https://i.ytimg.com/vi/vidPV333333/hq.jpg' }]
  });
  assert.equal(pvValid.title, 'PV Track');
  assert.equal(pvValid.artist, 'Video Creator');
  assert.deepEqual(pvValid.artists, ['Video Creator']);
  assert.equal(pvValid.duration, null);
  assert.equal(pvValid.thumbnail, 'https://i.ytimg.com/vi/vidPV333333/hq.jpg');

  const pvInvalidArtist = mapTvPlaylistItemToTrack({
    id: 'vidBadArt44',
    title: { text: 'Missing Artist Track' },
    artists: [{ name: 'N/A' }, { name: '[object Object]' }],
    authors: [{ name: 'undefined' }],
    author: { name: 'null' }
  });
  assert.equal(pvInvalidArtist.artist, 'Unknown Artist');
  assert.deepEqual(pvInvalidArtist.artists, []);
  assert.equal(pvInvalidArtist.duration, null);
  assert.equal(pvInvalidArtist.thumbnail, '');
  assert.equal(pvInvalidArtist.cover, '');

  // Duration edge cases: positive kept; missing, NaN, Infinity, -Infinity, negative, zero -> null
  for (const [label, rawDur, expected] of [
    ['positive object', { seconds: 245 }, 245],
    ['positive number', 120, 120],
    ['missing', undefined, null],
    ['null', null, null],
    ['NaN', { seconds: Number.NaN }, null],
    ['Infinity', { seconds: Number.POSITIVE_INFINITY }, null],
    ['-Infinity', { seconds: Number.NEGATIVE_INFINITY }, null],
    ['negative', { seconds: -10 }, null],
    ['zero', { seconds: 0 }, null],
    ['zero number', 0, null]
  ]) {
    const mappedDur = mapTvPlaylistItemToTrack({
      id: 'vidDurCheck',
      title: 'Duration Case',
      artists: [{ name: 'Dur Artist' }],
      duration: rawDur
    });
    assert.strictEqual(mappedDur.duration, expected, `duration case: ${label}`);
  }

  // 4. LockupView with content_id, metadata_rows fallback (ONLY when artists/authors unavailable), and CollectionThumbnailView
  const lockup = mapTvPlaylistItemToTrack({
    content_id: 'vidLockup55',
    content_type: 'VIDEO',
    metadata: {
      title: { text: 'Lockup Track' },
      metadata: {
        metadata_rows: [
          { metadata_parts: [{ text: { text: 'Lockup Artist' } }, { text: { text: '12K views' } }] }
        ]
      }
    },
    content_image: {
      primary_thumbnail: {
        image: [{ url: 'https://i.ytimg.com/vi/vidLockup55/maxresdefault.jpg' }]
      }
    }
  });
  assert.equal(lockup.id, 'vidLockup55');
  assert.equal(lockup.videoId, 'vidLockup55');
  assert.equal(lockup.title, 'Lockup Track');
  assert.equal(lockup.artist, 'Lockup Artist');
  assert.deepEqual(lockup.artists, ['Lockup Artist']);
  assert.equal(lockup.duration, null);
  assert.equal(lockup.cover, 'https://i.ytimg.com/vi/vidLockup55/maxresdefault.jpg');
  assert.equal(lockup.platform, 'ytmusic');

  // 5. artists[] wins over metadata_rows when both exist; non-video LockupView and N/A title rejected
  const preferArtists = mapTvPlaylistItemToTrack({
    id: 'vidPref6666',
    title: 'Preferred Song',
    artists: [{ name: 'Primary Artist' }],
    metadata: {
      metadata: { metadata_rows: [{ metadata_parts: [{ text: { text: 'Metadata Fallback' } }] }] }
    }
  });
  assert.equal(preferArtists.artist, 'Primary Artist');
  assert.deepEqual(preferArtists.artists, ['Primary Artist']);
  assert.equal(mapTvPlaylistItemToTrack({ content_id: 'PL999', content_type: 'PLAYLIST', metadata: { title: { text: 'PL' } } }), null);
  assert.equal(mapTvPlaylistItemToTrack({ id: 'vidNoTitle', title: 'N/A' }), null);
});

test('parseTvPlaylistCount handles numbers, Text, formatted counts, zero, NaN-safe unknowns, and complete hydrated fallback', () => {
  const { parseTvPlaylistCount } = require('../src/main/browser-login/ytm-tv-device-auth');

  assert.equal(parseTvPlaylistCount(42), 42);
  assert.equal(parseTvPlaylistCount(0), 0);
  assert.equal(parseTvPlaylistCount('42'), 42);
  assert.equal(parseTvPlaylistCount('0'), 0);
  assert.equal(parseTvPlaylistCount('42 songs'), 42);
  assert.equal(parseTvPlaylistCount('1,234 videos'), 1234);
  assert.equal(parseTvPlaylistCount({ text: '15 tracks' }), 15);
  assert.equal(parseTvPlaylistCount({ runs: [{ text: '2,500' }, { text: ' songs' }] }), 2500);
  assert.equal(parseTvPlaylistCount({ toString: () => '9 videos' }), 9);

  // Unknown / invalid / NaN -> null (never NaN, never fabricated 0)
  assert.equal(parseTvPlaylistCount(Number.NaN), null);
  assert.equal(parseTvPlaylistCount('N/A'), null);
  assert.equal(parseTvPlaylistCount('[object Object]'), null);
  assert.equal(parseTvPlaylistCount({ toString: () => 'N/A' }), null);
  assert.equal(parseTvPlaylistCount(null), null);
  assert.equal(parseTvPlaylistCount(undefined), null);

  // Authoritative metadata count preferred over tracks.length
  assert.equal(
    parseTvPlaylistCount({ video_count: { text: '10 videos' } }, { tracks: [{ id: 'a' }], tracksHydrated: true, complete: true, hasMore: false }),
    10
  );
  // Missing metadata falls back to tracks.length ONLY when hydrated AND complete && !hasMore
  assert.equal(
    parseTvPlaylistCount({ video_count: { text: 'N/A' } }, { tracks: [{ id: 'a' }, { id: 'b' }], tracksHydrated: true, complete: true, hasMore: false }),
    2
  );
  assert.equal(
    parseTvPlaylistCount({ video_count: { text: 'N/A' } }, { tracks: [{ id: 'a' }, { id: 'b' }], tracksHydrated: true, complete: false, hasMore: true }),
    null
  );
  assert.equal(
    parseTvPlaylistCount({}, { tracks: [], tracksHydrated: false, complete: false, hasMore: false }),
    null
  );
});

test('fetchTvLibrary reads feed.playlists only, filters non-playlist/auto-playlist items, sets name/cover/accountId, and handles missing getContinuation', async () => {
  const { fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  // 1. Feed filtering, LockupView thumbnail, schema fields (name/title, cover/thumbnail, accountId)
  const mockSessionMgr = {
    _generation: 1,
    _account: { id: 'yt_tv_acc_1' },
    getSession: async () => ({
      getPlaylist: async () => ({ items: [], has_continuation: false }),
      getPlaylists: async () => ({
        playlists: [
          { id: 'LM', title: { text: 'Liked Music' } },
          { id: 'LL', title: { text: 'Liked Videos' } },
          { id: 'WL', title: { text: 'Watch Later' } },
          { id: 'SE', title: { text: 'Episodes' } },
          { id: 'FL', title: { text: 'Favorites' } },
          { id: 'RDCLAK5uy_mix', title: { text: 'Radio Mix' } },
          { id: 'OLAK5uy_album', title: { text: 'Album Auto' } },
          { content_id: 'MPREb_alb', content_type: 'ALBUM', metadata: { title: { text: 'Album Lockup' } } },
          { content_id: 'PL_pod', content_type: 'PODCAST', metadata: { title: { text: 'Podcast Lockup' } } },
          { content_id: 'PL_show', content_type: 'SHOW', metadata: { title: { text: 'Show Lockup' } } },
          { content_id: 'PL_course', content_type: 'COURSE', metadata: { title: { text: 'Course Lockup' } } },
          { id: 'PL_gridshow', type: 'GridShow', title: { text: 'Grid Show' } },
          {
            id: 'VLPL_USER_1',
            title: { text: 'Roadtrip Mix' },
            video_count: { text: '1,024 songs' },
            thumbnails: [{ url: 'https://lh3.googleusercontent.com/pl1.jpg' }]
          },
          {
            content_id: 'PL_LOCKUP_2',
            content_type: 'PLAYLIST',
            metadata: { title: { text: 'Lockup Playlist' } },
            content_image: {
              primary_thumbnail: {
                image: [{ url: 'https://lh3.googleusercontent.com/pl2.jpg' }]
              }
            }
          }
        ],
        // feed.items must be ignored when feed.playlists is used
        items: [{ id: 'PL_FROM_ITEMS_ONLY', title: { text: 'Should Not Appear' } }],
        has_continuation: false
      })
    })
  };

  const res = await fetchTvLibrary(mockSessionMgr, { expectedAccountId: 'yt_tv_acc_1' });
  assert.equal(res.success, true);
  assert.equal(res.accountId, 'yt_tv_acc_1');
  assert.equal(res.partial, false);
  assert.deepEqual(res.playlists.map((p) => p.id), ['PL_USER_1', 'PL_LOCKUP_2']);
  assert.deepEqual(res.playlists[0], {
    id: 'PL_USER_1',
    name: 'Roadtrip Mix',
    title: 'Roadtrip Mix',
    trackCount: 1024,
    tracks: [],
    cover: 'https://lh3.googleusercontent.com/pl1.jpg',
    thumbnail: 'https://lh3.googleusercontent.com/pl1.jpg',
    tracksHydrated: false,
    complete: false,
    failed: false,
    continuationRemaining: false,
    source: 'yt_tv_device_oauth'
  });
  assert.equal(res.playlists[1].name, 'Lockup Playlist');
  assert.equal(res.playlists[1].cover, 'https://lh3.googleusercontent.com/pl2.jpg');
  assert.equal(res.playlists[1].trackCount, null);

  // 2. Feed has_continuation: true without getContinuation -> preserves playlists, partial: true, warning
  const missingFeedCont = await fetchTvLibrary({
    getSession: async () => ({
      getPlaylists: async () => ({
        playlists: [{ id: 'PL_FIRST', title: { text: 'First Page PL' }, video_count: 5 }],
        has_continuation: true
      })
    })
  }, { doLikes: false, doPlaylists: true });
  assert.equal(missingFeedCont.success, true);
  assert.equal(missingFeedCont.partial, true);
  assert.equal(missingFeedCont.playlists.length, 1);
  assert.ok(missingFeedCont.warnings.some((w) => /continuation unavailable/i.test(w)));
});

test('collectPlaylistTracksWithContinuation handles missing getContinuation, throwing continuations, fatal rethrows, and track deduplication/enrichment', async () => {
  const { collectPlaylistTracksWithContinuation } = require('../src/main/browser-login/ytm-tv-device-auth');

  // 1. Missing getContinuation while has_continuation === true
  const missingCont = await collectPlaylistTracksWithContinuation({
    items: [{ id: 'vid1', title: 'Track 1', artists: [{ name: 'A1' }] }],
    has_continuation: true
  });
  assert.equal(missingCont.tracks.length, 1);
  assert.equal(missingCont.pagesFetched, 1);
  assert.equal(missingCont.hasMore, true);
  assert.equal(missingCont.complete, false);
  assert.equal(missingCont.incompleteReason, 'CONTINUATION_UNAVAILABLE');
  assert.ok(missingCont.warning);

  // 2. Non-fatal error on page 2+ preserves page 1 tracks and marks incomplete
  const partialThrow = await collectPlaylistTracksWithContinuation({
    items: [{ id: 'vid1', title: 'Track 1', artists: [{ name: 'A1' }] }],
    has_continuation: true,
    getContinuation: async () => {
      throw new Error('502 Upstream error');
    }
  });
  assert.equal(partialThrow.tracks.length, 1);
  assert.equal(partialThrow.pagesFetched, 1);
  assert.equal(partialThrow.hasMore, true);
  assert.equal(partialThrow.complete, false);
  assert.ok(partialThrow.warning.includes('502 Upstream error'));

  // 3. Fatal errors (CANCELLED, ACCOUNT_CHANGED, EXPIRED 401/403, RATE_LIMITED 429) must rethrow
  for (const fatalErr of [
    Object.assign(new Error('Aborted'), { code: 'CANCELLED' }),
    Object.assign(new Error('Switched'), { code: 'ACCOUNT_CHANGED' }),
    Object.assign(new Error('Unauthorized'), { status: 401 }),
    Object.assign(new Error('Too Many Requests'), { status: 429 })
  ]) {
    await assert.rejects(
      () => collectPlaylistTracksWithContinuation({
        items: [{ id: 'vid1', title: 'Track 1', artists: [{ name: 'A1' }] }],
        has_continuation: true,
        getContinuation: async () => { throw fatalErr; }
      }),
      (err) => ['CANCELLED', 'ACCOUNT_CHANGED', 'EXPIRED', 'RATE_LIMITED'].includes(err.code)
    );
  }

  // 4. Deduplicate same video ID across/within pages preserving order and enriching missing fields,
  //    while keeping distinct-ID tracks with the same title separate.
  const dedupRes = await collectPlaylistTracksWithContinuation({
    items: [
      { id: 'dup1', title: 'Shared Name', artists: [{ name: 'N/A' }], duration: { seconds: 0 } },
      { id: 'distinct2', title: 'Shared Name', artists: [{ name: 'Second Artist' }], duration: { seconds: 140 } }
    ],
    has_continuation: true,
    getContinuation: async () => ({
      items: [
        {
          id: 'dup1',
          title: 'Shared Name (Alt)',
          artists: [{ name: 'Enriched Artist' }, { name: 'Featured Artist' }],
          duration: { seconds: 205 },
          thumbnails: [{ url: 'https://i.ytimg.com/vi/dup1/hqdefault.jpg' }]
        },
        {
          id: 'distinct2',
          title: 'Shared Name',
          artists: [{ name: 'Should Not Overwrite' }],
          duration: { seconds: 999 }
        }
      ],
      has_continuation: false
    })
  });
  assert.equal(dedupRes.complete, true);
  assert.equal(dedupRes.tracks.length, 2);
  assert.equal(dedupRes.tracks[0].id, 'dup1');
  assert.equal(dedupRes.tracks[0].title, 'Shared Name');
  assert.equal(dedupRes.tracks[0].artist, 'Enriched Artist, Featured Artist');
  assert.deepEqual(dedupRes.tracks[0].artists, ['Enriched Artist', 'Featured Artist']);
  assert.equal(dedupRes.tracks[0].duration, 205);
  assert.equal(dedupRes.tracks[0].cover, 'https://i.ytimg.com/vi/dup1/hqdefault.jpg');
  assert.equal(dedupRes.tracks[1].id, 'distinct2');
  assert.equal(dedupRes.tracks[1].artist, 'Second Artist');
  assert.deepEqual(dedupRes.tracks[1].artists, ['Second Artist']);
  assert.equal(dedupRes.tracks[1].duration, 140);

  // Page 1 missing duration (null) and empty artists -> enriched from page 2
  const missingMetaDedup = await collectPlaylistTracksWithContinuation({
    items: [
      { id: 'dupNullDur', title: 'Late Meta' }
    ],
    has_continuation: true,
    getContinuation: async () => ({
      items: [
        { id: 'dupNullDur', title: 'Late Meta', artists: [{ name: 'Real Artist' }], duration: { seconds: 173 } }
      ],
      has_continuation: false
    })
  });
  assert.equal(missingMetaDedup.tracks.length, 1);
  assert.equal(missingMetaDedup.tracks[0].artist, 'Real Artist');
  assert.deepEqual(missingMetaDedup.tracks[0].artists, ['Real Artist']);
  assert.equal(missingMetaDedup.tracks[0].duration, 173);
});

test('fetchTvLibrary enforces expectedAccountId (match, mismatch, missing verified account) while keeping omitted expectedAccountId working', async () => {
  const { fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  const okYt = {
    getPlaylist: async () => ({ items: [{ id: 'v1', title: 'Song 1', artists: [{ name: 'A' }] }], has_continuation: false }),
    getPlaylists: async () => ({ playlists: [], has_continuation: false })
  };

  // Match
  const matched = await fetchTvLibrary({ _generation: 1, _account: { id: 'yt_tv_match' }, getSession: async () => okYt }, { expectedAccountId: 'yt_tv_match' });
  assert.equal(matched.success, true);
  assert.equal(matched.accountId, 'yt_tv_match');

  // Mismatch
  const mismatch = await fetchTvLibrary({ _generation: 1, _account: { id: 'yt_tv_other' }, getSession: async () => okYt }, { expectedAccountId: 'yt_tv_match' });
  assert.equal(mismatch.success, false);
  assert.equal(mismatch.errorCode, 'ACCOUNT_CHANGED');
  assert.equal(mismatch.status, 409);

  // Missing verified account ID when expectedAccountId supplied -> fail closed ACCOUNT_VERIFY_FAILED
  const unverified = await fetchTvLibrary({ _generation: 1, _account: null, getSession: async () => okYt }, { expectedAccountId: 'yt_tv_match' });
  assert.equal(unverified.success, false);
  assert.equal(unverified.errorCode, 'ACCOUNT_VERIFY_FAILED');
  assert.equal(unverified.status, 502);

  // Omitted expectedAccountId still works
  const omitted = await fetchTvLibrary({ getSession: async () => okYt });
  assert.equal(omitted.success, true);
  assert.equal(omitted.accountId, null);
});

test('YtmTvSessionManager PERSIST_FAILED blocks getSession() without overwriting with stale disk vault', async () => {
  const { EventEmitter } = require('events');
  const { YtmTvSessionManager, fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-tv-persist-gate-'));
  const vaultPath = path.join(tmpDir, 'ytm-tv-oauth.enc');
  const safeStorage = makeFakeSafeStorage(true);
  const emitter = new EventEmitter();
  let getInfoCalls = 0;

  const mgr = new YtmTvSessionManager({
    filePath: vaultPath,
    safeStorage,
    createInnertube: async () => ({
      session: Object.assign(emitter, { signIn: async () => {} }),
      account: {
        getInfo: async () => {
          getInfoCalls += 1;
          return {
            contents: [{
              contents: [{
                account_name: { text: 'Persist User' },
                is_selected: true,
                endpoint: { payload: { browseId: 'UC_PERSIST_1' } }
              }]
            }]
          };
        }
      }
    })
  });

  await mgr.initializeWithCredentials({ access_token: 'tok-init', refresh_token: 'ref-init' });
  const initialCalls = getInfoCalls;
  // Make vault path a directory or fail rename by blocking writes: lock vaultPath via read-only directory trick?
  // Cross-platform reliable write failure: point _filePath to a non-writable invalid path or stub write failure via chmod/directory collision
  const blockingDir = path.join(tmpDir, 'vault-dir');
  fs.mkdirSync(blockingDir);
  const oldVaultBytes = fs.readFileSync(vaultPath);
  // Swap _filePath to directory path so writeTvOAuthVault fails with EISDIR/EPERM (non-SECURE_STORAGE_UNAVAILABLE -> PERSIST_FAILED)
  mgr._filePath = blockingDir;

  emitter.emit('update-credentials', { credentials: { access_token: 'tok-refreshed', refresh_token: 'ref-init' } });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(mgr._lastStatus.connected, false);
  assert.equal(mgr._lastStatus.status, 'PERSIST_FAILED');
  assert.equal(mgr._yt, null);

  // Restore valid vault path on disk to prove getSession() does NOT re-read stale disk vault to overwrite PERSIST_FAILED
  mgr._filePath = vaultPath;
  assert.deepEqual(fs.readFileSync(vaultPath), oldVaultBytes);

  await assert.rejects(() => mgr.getSession(), (err) => err && err.code === 'PERSIST_FAILED');
  assert.equal(mgr._lastStatus.status, 'PERSIST_FAILED');
  assert.equal((await mgr.getVerifiedStatus()).status, 'PERSIST_FAILED');
  assert.equal(getInfoCalls, initialCalls, 'getSession/getVerifiedStatus must not re-verify stale disk vault while PERSIST_FAILED');

  const libRes = await fetchTvLibrary(mgr);
  assert.equal(libRes.success, false);
  assert.equal(libRes.errorCode, 'PERSIST_FAILED');
  assert.equal(libRes.status, 500);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('fetchTvLibrary and YtmTvSessionManager preserve RATE_LIMITED (429), EXPIRED (401/403), and TRANSIENT_ERROR (network/5xx)', async () => {
  const { YtmTvSessionManager, fetchTvLibrary } = require('../src/main/browser-login/ytm-tv-device-auth');

  // Mid-fetch 429 from yt.getPlaylist('LM')
  const rateLimited = await fetchTvLibrary({
    getSession: async () => ({
      getPlaylist: async () => { throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, retryAfter: 12 }); },
      getPlaylists: async () => ({ playlists: [] })
    })
  });
  assert.equal(rateLimited.success, false);
  assert.equal(rateLimited.errorCode, 'RATE_LIMITED');
  assert.equal(rateLimited.httpStatus, 429);
  assert.equal(rateLimited.retryAfter, 12);

  // Mid-fetch 401 from yt.getPlaylists()
  const expiredMid = await fetchTvLibrary({
    getSession: async () => ({
      getPlaylist: async () => ({ items: [{ id: 'v1', title: 'Track', artists: [{ name: 'Art' }] }], has_continuation: false }),
      getPlaylists: async () => { throw Object.assign(new Error('Unauthorized'), { status: 401 }); }
    })
  });
  assert.equal(expiredMid.success, false);
  assert.equal(expiredMid.errorCode, 'EXPIRED');
  assert.equal(expiredMid.httpStatus, 401);

  // Network error on all primary sources -> TRANSIENT_ERROR (503), not 401 or 502
  const netErr = await fetchTvLibrary({
    getSession: async () => ({
      getPlaylist: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); },
      getPlaylists: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
    })
  });
  assert.equal(netErr.success, false);
  assert.equal(netErr.errorCode, 'TRANSIENT_ERROR');
  assert.equal(netErr.httpStatus, 503);

  // restoreAndVerifySession preserves ECONNRESET as TRANSIENT_ERROR and 429 as RATE_LIMITED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-tv-restore-err-'));
  const vaultPath = path.join(tmpDir, 'ytm-tv-oauth.enc');
  const safeStorage = makeFakeSafeStorage(true);
  const { writeTvOAuthVault } = require('../src/main/browser-login/ytm-tv-device-auth');
  writeTvOAuthVault({ filePath: vaultPath, safeStorage, payload: { version: 1, authMode: 'yt_tv_device_oauth', accessToken: 'tok-1', refreshToken: 'ref-1' } });

  for (const [thrown, expectedStatus] of [
    [Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'TRANSIENT_ERROR'],
    [Object.assign(new Error('Rate limit'), { status: 429 }), 'RATE_LIMITED']
  ]) {
    const mgr = new YtmTvSessionManager({
      filePath: vaultPath,
      safeStorage,
      createInnertube: async () => ({
        session: { on() {}, off() {}, signIn: async () => {} },
        account: { getInfo: async () => { throw thrown; } }
      })
    });
    const st = await mgr.restoreAndVerifySession();
    assert.equal(st.connected, false);
    assert.equal(st.status, expectedStatus);
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('main.js executeYouTubeLogout aborts delayed TV import with CANCELLED and google-import-library forwards expectedAccountId, requestId, and vault/network errors', async () => {
  const vm = require('node:vm');
  const tvMod = require('../src/main/browser-login/ytm-tv-device-auth');
  const { executeGoogleLogout } = require('../src/main/google-oauth');
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'main.js'), 'utf8');

  function sliceBlock(startAnchor) {
    const start = mainSrc.indexOf(startAnchor);
    assert.ok(start >= 0, `Missing anchor: ${startAnchor}`);
    const open = mainSrc.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (let i = open; i < mainSrc.length; i += 1) {
      if (mainSrc[i] === '{') depth += 1;
      else if (mainSrc[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    assert.ok(end > open, `Unclosed block: ${startAnchor}`);
    if (mainSrc.slice(end, end + 2) === ');') end += 2;
    return mainSrc.slice(start, end);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-main-tv-'));
  const tvVaultFile = path.join(tmpDir, 'ytm-tv-oauth.enc');
  const googleVaultFile = path.join(tmpDir, 'google-oauth.enc');
  const logoutFlagFile = path.join(tmpDir, '.yt-logged-out');
  let safeStorageAvailable = true;
  const safeStorage = {
    isEncryptionAvailable: () => safeStorageAvailable,
    encryptString: (str) => Buffer.from(`enc:${Buffer.from(str, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buf) => {
      const raw = buf.toString('utf8');
      if (!raw.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    }
  };

  tvMod.writeTvOAuthVault({
    filePath: tvVaultFile,
    safeStorage,
    payload: { version: 1, authMode: 'yt_tv_device_oauth', accessToken: 'tok-live', refreshToken: 'ref-live' }
  });

  let releaseDelayedFetch = null;
  let resolveStart = null;
  const delayedFetchStarted = new Promise((r) => { resolveStart = r; });
  let playlistMode = 'delayed';

  const handlers = new Map();
  const mgr = new tvMod.YtmTvSessionManager({
    filePath: tvVaultFile,
    safeStorage,
    revokeToken: async () => ({ revoked: true }),
    createInnertube: async () => ({
      session: { on() {}, off() {}, signIn: async () => {} },
      account: {
        getInfo: async () => ({
          contents: [{
            contents: [{
              account_name: { text: 'Main Integration User' },
              is_selected: true,
              endpoint: { payload: { browseId: 'UC_MAIN_1' } }
            }]
          }]
        })
      },
      getPlaylist: async () => {
        if (playlistMode === 'delayed') {
          if (resolveStart) resolveStart();
          await new Promise((res) => { releaseDelayedFetch = res; });
          return { items: [{ id: 'late1', title: 'Late Song', artists: [{ name: 'Late Artist' }] }], has_continuation: false };
        }
        if (playlistMode === '429') {
          throw Object.assign(new Error('HTTP 429 rate limited'), { status: 429, retryAfter: 7 });
        }
        if (playlistMode === '401') {
          throw Object.assign(new Error('Unauthorized'), { status: 401 });
        }
        if (playlistMode === 'network') {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
        return { items: [], has_continuation: false };
      },
      getPlaylists: async () => {
        if (playlistMode === 'network') {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
        return { playlists: [], has_continuation: false };
      }
    })
  });

  const activeStart = mainSrc.indexOf('const activeTvLibraryImports = new Map();');
  const logoutEnd = mainSrc.indexOf('\n      function formatExternalListResult', activeStart);
  assert.ok(activeStart >= 0 && logoutEnd > activeStart);

  const sandbox = {
    console,
    Map,
    Set,
    Promise,
    AbortController,
    AbortSignal,
    Error,
    JSON,
    Date,
    Buffer,
    crypto,
    fs,
    path,
    DATA_DIR: tmpDir,
    TV_OAUTH_FILE: tvVaultFile,
    GOOGLE_OAUTH_FILE: googleVaultFile,
    YT_LOGOUT_FLAG: logoutFlagFile,
    serverPort: 45678,
    latestYtmOAuthMeta: null,
    tvSessionManager: mgr,
    safeStorage,
    fetch: async (url) => {
      if (String(url).includes('/api/ytm/clear-accounts')) {
        return makeJsonResponse(200, { success: true, cleared: true });
      }
      return makeJsonResponse(401, { success: false, errorCode: 'NOT_AUTHENTICATED' });
    },
    session: { fromPartition: () => ({ clearStorageData: async () => {} }) },
    mainTempCookieMgr: { sweepStaleCookieJars: () => {} },
    executeGoogleLogout,
    revokeToken: tvMod.revokeToken,
    readGoogleOAuthData: () => null,
    getGoogleOAuthVaultState: () => ({ status: 'MISSING', data: null }),
    getTvOAuthVaultState: () => tvMod.readTvOAuthVault({ filePath: tvVaultFile, safeStorage }),
    removeTvOAuthVault: tvMod.removeTvOAuthVault,
    removeGoogleOAuthVault: () => {},
    fetchTvLibrary: tvMod.fetchTvLibrary,
    classifyTvLibraryError: tvMod.classifyTvLibraryError,
    sanitizeIntegrationErrorMessage: (e) => String(e && e.message ? e.message : e),
    sanitizeYouTubeAccountSnapshot: (a) => a,
    YTM_OAUTH_CAPABILITIES: {},
    YTM_OAUTH_LIMITATIONS: [],
    YTM_TV_OAUTH_CAPABILITIES: tvMod.YTM_TV_OAUTH_CAPABILITIES,
    YTM_TV_OAUTH_LIMITATIONS: tvMod.YTM_TV_OAUTH_LIMITATIONS,
    isValidMainWindowIpcSender: () => true,
    ipcMain: {
      handle: (channel, fn) => handlers.set(channel, fn)
    },
    runGoogleOAuthLibraryImport: async () => null
  };

  const code = [
    mainSrc.slice(activeStart, logoutEnd),
    sliceBlock('async function queryYouTubeAuthStatus()'),
    sliceBlock("ipcMain.handle('cancel-library-sync'"),
    sliceBlock("ipcMain.handle('google-import-library'"),
    'this._exports = { executeYouTubeLogout, queryYouTubeAuthStatus, activeTvLibraryImports };'
  ].join('\n');

  vm.runInNewContext(code, sandbox, { filename: 'main.js' });
  const { executeYouTubeLogout, queryYouTubeAuthStatus, activeTvLibraryImports } = sandbox._exports;

  const expectedAccId = (await mgr.restoreAndVerifySession()).account.id;
  const importHandler = handlers.get('google-import-library');

  // 1. Start delayed TV import (passing expectedAccountId + requestId)
  const importPromise = importHandler({}, { expectedAccountId: expectedAccId, requestId: 'req-logout-race' });
  await delayedFetchStarted;
  assert.equal(activeTvLibraryImports.size, 1);

  // 2. Trigger executeYouTubeLogout while TV import is pending
  const logoutRes = await executeYouTubeLogout();
  assert.equal(logoutRes.success, true);
  assert.equal(activeTvLibraryImports.size, 0, 'executeYouTubeLogout must abort and clear activeTvLibraryImports');
  assert.equal(fs.existsSync(tvVaultFile), false);
  assert.equal(mgr._lastStatus.status, 'SIGNED_OUT');

  // 3. Resolve delayed YouTube fetch after logout -> must surface CANCELLED (499), never ACCOUNT_CHANGED / 401
  releaseDelayedFetch();
  const importRes = await importPromise;
  assert.equal(importRes.success, false);
  assert.equal(importRes.errorCode, 'CANCELLED');
  assert.equal(importRes.status, 499);
  assert.equal(mgr._lastStatus.status, 'SIGNED_OUT');
  assert.equal(mgr._yt, null);

  // 4. Clean up logout flag and verify main.js forwards CORRUPTED_VAULT, SECURE_STORAGE_UNAVAILABLE, PERSIST_FAILED, TRANSIENT_ERROR, RATE_LIMITED, EXPIRED
  fs.unlinkSync(logoutFlagFile);
  fs.writeFileSync(tvVaultFile, Buffer.from('not-encrypted-corrupt', 'utf8'));
  const corruptImport = await importHandler({}, {});
  assert.equal(corruptImport.success, false);
  assert.equal(corruptImport.errorCode, 'CORRUPTED_VAULT');
  assert.equal(corruptImport.status, 500);

  safeStorageAvailable = false;
  const secUnavailImport = await importHandler({}, {});
  assert.equal(secUnavailImport.success, false);
  assert.equal(secUnavailImport.errorCode, 'SECURE_STORAGE_UNAVAILABLE');
  assert.equal(secUnavailImport.status, 500);

  safeStorageAvailable = true;
  tvMod.writeTvOAuthVault({
    filePath: tvVaultFile,
    safeStorage,
    payload: { version: 1, authMode: 'yt_tv_device_oauth', accessToken: 'tok-live-2', refreshToken: 'ref-live-2' }
  });
  mgr._lastStatus = {
    connected: false,
    status: 'PERSIST_FAILED',
    code: 'PERSIST_FAILED',
    error: 'Disk write error',
    diagnosticCategory: 'VAULT_RECOVERY',
    authMode: 'yt_tv_device_oauth'
  };
  const persistAuthStatus = await queryYouTubeAuthStatus();
  assert.equal(persistAuthStatus.status, 'PERSIST_FAILED');
  const persistImport = await importHandler({}, {});
  assert.equal(persistImport.success, false);
  assert.equal(persistImport.errorCode, 'PERSIST_FAILED');
  assert.equal(persistImport.status, 500);

  // Reset manager to live verified session to verify 429, 401, and network TRANSIENT_ERROR forwarding
  mgr._lastStatus = null;
  await mgr.restoreAndVerifySession();

  playlistMode = '429';
  const rateImport = await importHandler({}, { expectedAccountId: expectedAccId });
  assert.equal(rateImport.success, false);
  assert.equal(rateImport.errorCode, 'RATE_LIMITED');
  assert.equal(rateImport.status, 429);

  playlistMode = '401';
  const expImport = await importHandler({}, { expectedAccountId: expectedAccId });
  assert.equal(expImport.success, false);
  assert.equal(expImport.errorCode, 'EXPIRED');
  assert.equal(expImport.status, 401);

  playlistMode = 'network';
  const netImport = await importHandler({}, { expectedAccountId: expectedAccId });
  assert.equal(netImport.success, false);
  assert.equal(netImport.errorCode, 'TRANSIENT_ERROR');
  assert.equal(netImport.status, 503);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
