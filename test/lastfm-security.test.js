// test/lastfm-security.test.js
// JavaScript (node:test) / test/lastfm-security.test.js / Node.js / Eclipse PC
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const { createLastFmVault } = require('../src/main/lastfm-vault');
const { startServer, stopServer, getServerToken, setLastFmVault } = require('../src/server/server');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeMockSafeStorage({ available = true, failDecrypt = false } = {}) {
  const prefix = Buffer.from('ENC:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (str) => Buffer.concat([prefix, Buffer.from(str, 'utf8')]),
    decryptString: (buf) => {
      if (failDecrypt) throw new Error('decrypt boom');
      if (!Buffer.isBuffer(buf) || !buf.subarray(0, 4).equals(prefix)) {
        throw new Error('bad ciphertext');
      }
      return buf.subarray(4).toString('utf8');
    }
  };
}

function httpReq(port, method, reqPath, { token = null, body = null, rawBody = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (token !== null) headers['X-Eclipse-Token'] = token;
    let payload = rawBody;
    if (payload === null && body !== null) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
    if (payload !== null) {
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function stubHttpsRequest(handler) {
  const orig = https.request;
  https.request = (options, cb) => {
    const req = new EventEmitter();
    let reqBody = '';
    req.write = (chunk) => { reqBody += String(chunk); };
    req.destroy = () => {};
    req.end = () => {
      const responseData = handler(options, reqBody);
      const res = new EventEmitter();
      res.statusCode = responseData.statusCode || 200;
      process.nextTick(() => {
        cb(res);
        res.emit('data', JSON.stringify(responseData.body));
        res.emit('end');
      });
    };
    return req;
  };
  return () => { https.request = orig; };
}

function walkJsAndHtml(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      results.push(...walkJsAndHtml(full));
    } else if (/\.(js|html)$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

test('static guard: zero hardcoded Last.fm secrets, mobile-session routes, or password login UI in src/', () => {
  const forbidden = [
    '4b4f73bda181868353f9b438604adf52',
    '716cc0a784bb62835de5bd674e65eb57',
    '4cb074e4b8ec4ee9ad3eb37d6f7eb240',
    'DEFAULT_LFM_KEY',
    'DEFAULT_LFM_SECRET',
    'auth.getMobileSession',
    'btn-lastfm-login-direct',
    'lastfm-input-user',
    'lastfm-input-pass',
    'Eclipse-Desktop-Player/43.0'
  ];
  const files = walkJsAndHtml(path.join(REPO_ROOT, 'src'));
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const needle of forbidden) {
      assert.equal(content.includes(needle), false, `Forbidden string "${needle}" found in ${file}`);
    }
  }
  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/server/server.js'), 'utf8');
  assert.equal(/method:\s*'auth\.getMobileSession'/.test(serverSrc), false);
});

test('static guard: ListenBrainz decoupled, top-level payload fixed, selector fixed, EXCLUDED_PERSONAL_KEYS complete', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/app.js'), 'utf8');
  assert.ok(appSrc.includes("'eclipse_lastfm_apikey'"));
  assert.ok(appSrc.includes("'eclipse_lastfm_apisecret'"));
  assert.ok(appSrc.includes("'eclipse_listenbrainz_token'"));
  assert.equal(appSrc.includes('onLastFmTrackStart'), false);
  assert.equal(appSrc.includes('onLastFmTimeUpdate'), false);
  assert.ok(appSrc.includes('listenBrainzTracker.update'));
  assert.ok(appSrc.includes('lastfmTracker.update'));

  const portSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/modules/port-features.js'), 'utf8');
  assert.equal(portSrc.includes('JSON.stringify({ token, body })'), false);
  assert.ok(portSrc.includes('listen_type: listenPayload.listen_type'));
  assert.ok(portSrc.includes('payload: listenPayload.payload'));

  const settingsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/modules/settings-shell.js'), 'utf8');
  assert.equal(settingsSrc.includes('#input-listenbrainz-token'), false);
  assert.ok(settingsSrc.includes('#listenbrainz-token-input'));

  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/index.html'), 'utf8');
  const coreIdx = indexHtml.indexOf('src="../shared/lastfm-core.js"');
  const appIdx = indexHtml.indexOf('src="app.js"');
  assert.ok(coreIdx !== -1 && appIdx !== -1 && coreIdx < appIdx, 'lastfm-core.js must load before app.js');
});

test('lastfm-vault isolates per profile, fails closed on decrypt/unavailable, and hides secrets from renderer status', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-lfm-vault-'));
  try {
    const safeStorage = makeMockSafeStorage();
    const vault = createLastFmVault({
      userDataDir: tmp,
      dataDir: tmp,
      safeStorage,
      env: {}
    });

    const emptyStatus = vault.getPublicStatus('default');
    assert.deepEqual(emptyStatus, {
      configured: false,
      source: 'not_configured',
      connected: false,
      username: '',
      hasCustomKey: false,
      reauthRequired: false,
      vaultError: ''
    });

    const stDefault = vault.saveCredentials('default', {
      apiKey: 'KEY_DEFAULT_1234',
      apiSecret: 'SECRET_DEFAULT_5678'
    });
    assert.equal(stDefault.configured, true);
    assert.equal(stDefault.source, 'vault');
    assert.equal(stDefault.hasCustomKey, true);
    assert.equal('apiKey' in stDefault, false);
    assert.equal('apiSecret' in stDefault, false);
    assert.equal('sessionKey' in stDefault, false);

    vault.saveSession('default', { sessionKey: 'SK_DEFAULT_AAA', username: 'alice' });
    const alice = vault.getPublicStatus('default');
    assert.equal(alice.connected, true);
    assert.equal(alice.username, 'alice');
    assert.equal('sessionKey' in alice, false);

    // Non-default profile must be completely isolated.
    const bobEmpty = vault.getPublicStatus('prof2');
    assert.equal(bobEmpty.configured, false);
    assert.equal(bobEmpty.connected, false);
    assert.equal(bobEmpty.username, '');
    assert.ok(fs.existsSync(path.join(tmp, 'lastfm-auth.enc')));

    vault.saveCredentials('prof2', { apiKey: 'KEY_PROF2_9999', apiSecret: 'SECRET_PROF2_8888' });
    vault.saveSession('prof2', { sessionKey: 'SK_PROF2_BBB', username: 'bob' });
    assert.ok(fs.existsSync(path.join(tmp, 'profiles', 'prof2', 'lastfm-auth.enc')));
    assert.equal(vault.getServerCredentials('default').username, 'alice');
    assert.equal(vault.getServerCredentials('prof2').username, 'bob');

    // Env fallback works when profile has no custom key.
    const envVault = createLastFmVault({
      userDataDir: tmp,
      dataDir: tmp,
      safeStorage,
      env: { ECLIPSE_LASTFM_API_KEY: 'ENV_KEY_123456', ECLIPSE_LASTFM_API_SECRET: 'ENV_SECRET_654321' }
    });
    const prof3Env = envVault.getPublicStatus('prof3');
    assert.equal(prof3Env.configured, true);
    assert.equal(prof3Env.source, 'env');
    assert.equal(prof3Env.hasCustomKey, false);

    // Fail-closed on decrypt error.
    const brokenVault = createLastFmVault({
      userDataDir: tmp,
      dataDir: tmp,
      safeStorage: makeMockSafeStorage({ failDecrypt: true }),
      env: {}
    });
    const broken = brokenVault.getPublicStatus('default');
    assert.equal(broken.connected, false);
    assert.equal(broken.vaultError, 'CORRUPTED_VAULT');
    assert.equal(broken.username, '');

    // Fail-closed when safeStorage is unavailable.
    const unavailVault = createLastFmVault({
      userDataDir: tmp,
      dataDir: tmp,
      safeStorage: makeMockSafeStorage({ available: false }),
      env: {}
    });
    assert.equal(unavailVault.getPublicStatus('default').vaultError, 'SECURE_STORAGE_UNAVAILABLE');
    assert.throws(() => unavailVault.saveCredentials('prof4', { apiKey: 'KEY_12345678', apiSecret: 'SEC_12345678' }), /secure storage/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server enforces TOKEN_PROTECTED_ROUTES, POST-only, 64KB cap, 410 mobile-session, and ignores renderer secrets', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-lfm-srv-'));
  let nowMs = 1750000000000;
  const vault = createLastFmVault({
    userDataDir: tmp,
    dataDir: tmp,
    safeStorage: makeMockSafeStorage(),
    env: {},
    nowFn: () => nowMs
  });
  setLastFmVault(vault);
  const port = await startServer(0, { userDataDir: tmp, lastfmVault: vault });
  const tok = getServerToken();
  const capturedUpstream = [];
  let restoreHttps = stubHttpsRequest((opts, body) => {
    capturedUpstream.push({ path: opts.path, method: opts.method, headers: opts.headers, body });
    const params = new URLSearchParams(body || (opts.path.split('?')[1] || ''));
    const method = params.get('method');
    if (method === 'auth.getToken') return { body: { token: 'TOK_SERVER_ONLY_1234' } };
    if (method === 'auth.getSession') return { body: { session: { key: 'SK_REAL_SERVER_5678', name: 'alice' } } };
    if (method === 'track.updateNowPlaying') return { body: { nowplaying: {} } };
    if (method === 'track.scrobble') {
      return {
        body: {
          scrobbles: {
            '@attr': { accepted: 1, ignored: 0 },
            scrobble: { ignoredMessage: { code: '0', '#text': '' } }
          }
        }
      };
    }
    return { body: { error: 1, message: 'unexpected' } };
  });

  try {
    // Missing token -> 403 for all Last.fm routes including removed mobile-session.
    for (const r of ['/api/lastfm/status', '/api/lastfm/token', '/api/lastfm/session', '/api/lastfm/now-playing', '/api/lastfm/scrobble', '/api/lastfm/mobile-session']) {
      const res = await httpReq(port, 'POST', r, { body: {} });
      assert.equal(res.statusCode, 403, `${r} must reject missing token with 403`);
    }

    // Removed mobile-session route -> 410 with token.
    const mob = await httpReq(port, 'POST', '/api/lastfm/mobile-session', { token: tok, body: { username: 'u', password: 'p' } });
    assert.equal(mob.statusCode, 410);

    // Non-POST rejected with 405.
    const getStatus = await httpReq(port, 'GET', '/api/lastfm/status', { token: tok });
    assert.equal(getStatus.statusCode, 405);

    // 64KB body cap -> 413.
    const tooBig = JSON.stringify({ pad: 'x'.repeat(70 * 1024) });
    const bigRes = await httpReq(port, 'POST', '/api/lastfm/scrobble', { token: tok, rawBody: tooBig });
    assert.equal(bigRes.statusCode, 413);

    // Not configured -> 409 even if renderer tries to supply apiKey/apiSecret!
    const uncfg = await httpReq(port, 'POST', '/api/lastfm/token', {
      token: tok,
      body: { apiKey: 'ATTACKER_KEY_123', apiSecret: 'ATTACKER_SEC_456' }
    });
    assert.equal(uncfg.statusCode, 409);
    assert.equal(capturedUpstream.length, 0, 'must not call Last.fm with renderer-supplied credentials');

    // Configure vault properly.
    vault.saveCredentials('default', { apiKey: 'VAULT_KEY_123456', apiSecret: 'VAULT_SEC_654321' });

    // Token request returns validated authUrl without exposing token/key secret.
    const tokRes = await httpReq(port, 'POST', '/api/lastfm/token', { token: tok, body: {} });
    assert.equal(tokRes.statusCode, 200);
    const tokJson = JSON.parse(tokRes.body);
    assert.equal(tokJson.success, true);
    assert.ok(tokJson.authUrl.startsWith('https://www.last.fm/api/auth/'));
    assert.equal('token' in tokJson, false);
    assert.equal(capturedUpstream[0].headers['User-Agent'], 'Eclipse');

    // Poll timeout expiry after 10 minutes.
    nowMs += 10 * 60 * 1000 + 1;
    const expRes = await httpReq(port, 'POST', '/api/lastfm/session', { token: tok, body: {} });
    assert.equal(expRes.statusCode, 410);
    assert.equal(JSON.parse(expRes.body).expired, true);

    // Fresh token + cancel cleanup.
    const tokRes2 = await httpReq(port, 'POST', '/api/lastfm/token', { token: tok, body: {} });
    assert.equal(tokRes2.statusCode, 200);
    const cancelRes = await httpReq(port, 'POST', '/api/lastfm/cancel', { token: tok, body: {} });
    assert.equal(cancelRes.statusCode, 200);
    const noPending = await httpReq(port, 'POST', '/api/lastfm/session', { token: tok, body: {} });
    assert.equal(noPending.statusCode, 409);

    // Fresh token + complete browser session flow (no sessionKey returned to renderer).
    await httpReq(port, 'POST', '/api/lastfm/token', { token: tok, body: {} });
    const sessRes = await httpReq(port, 'POST', '/api/lastfm/session', { token: tok, body: {} });
    assert.equal(sessRes.statusCode, 200);
    const sessJson = JSON.parse(sessRes.body);
    assert.equal(sessJson.connected, true);
    assert.equal(sessJson.username, 'alice');
    assert.equal(sessRes.body.includes('SK_REAL_SERVER_5678'), false);
    assert.equal(sessRes.body.includes('VAULT_SEC_654321'), false);

    // Scrobble ignores renderer-supplied sk/apiKey/apiSecret and clamps ancient timestamp.
    capturedUpstream.length = 0;
    const scRes = await httpReq(port, 'POST', '/api/lastfm/scrobble', {
      token: tok,
      body: {
        sk: 'EVIL_SK',
        apiKey: 'EVIL_KEY',
        apiSecret: 'EVIL_SEC',
        artist: 'Artist A',
        track: 'Track B',
        timestamp: 1000
      }
    });
    assert.equal(scRes.statusCode, 200);
    const upstreamParams = new URLSearchParams(capturedUpstream[0].body);
    assert.equal(upstreamParams.get('sk'), 'SK_REAL_SERVER_5678');
    assert.equal(upstreamParams.get('api_key'), 'VAULT_KEY_123456');
    assert.equal(upstreamParams.get('chosenByUser[0]'), '1');
    const scJson = JSON.parse(scRes.body);
    assert.ok(scJson.timestamp > 1000, 'ancient timestamp must be clamped');

    // Error code 9 marks reauthRequired and returns 401.
    restoreHttps();
    restoreHttps = stubHttpsRequest(() => ({ body: { error: 9, message: 'Invalid session key' } }));
    const reauthRes = await httpReq(port, 'POST', '/api/lastfm/scrobble', {
      token: tok,
      body: { artist: 'Artist A', track: 'Track B' }
    });
    assert.equal(reauthRes.statusCode, 401);
    assert.equal(JSON.parse(reauthRes.body).reauthRequired, true);
    assert.equal(vault.getPublicStatus('default').reauthRequired, true);
    assert.equal(vault.getPublicStatus('default').connected, false);
  } finally {
    restoreHttps();
    await stopServer();
    setLastFmVault(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
