// test/ytm-system-browser-handoff.test.js
// language: JavaScript (CommonJS) / file: test/ytm-system-browser-handoff.test.js / runtime: Node.js (node:test) / target: Eclipse PC
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');

const {
  YtmSystemBrowserHandoff,
  GOOGLE_YTM_SIGNIN_URL,
  COMPANION_IPC_CHANNELS,
  MAX_BODY_BYTES,
  RATE_LIMIT_MAX_REQUESTS,
  isAllowedLoopbackHostHeader,
  sanitizeDiagnosticText
} = require('../src/main/browser-login/ytm-system-browser-handoff');
const { SessionLoginWindow } = require('../src/main/browser-login/session-login-window');
const { ProviderAuthService } = require('../src/main/browser-login/provider-auth-service');
const { DEFAULT_TRUSTED_CHROME_EXTENSION_ID } = require('../src/main/browser-login/browser-login-targets');

const ROOT = path.resolve(__dirname, '..');
const TRUSTED_ORIGIN = `chrome-extension://${DEFAULT_TRUSTED_CHROME_EXTENSION_ID}`;
const POPUP_JS_PATH = path.join(ROOT, 'src', 'extensions', 'eclipse-connect', 'popup.js');
const COMPANION_HTML_PATH = path.join(ROOT, 'src', 'renderer', 'ytm-handoff-companion.html');
const MANIFEST_PATH = path.join(ROOT, 'src', 'extensions', 'eclipse-connect', 'manifest.json');

function createFakeCompanionHarness() {
  const sentStates = [];
  const ipcHandlers = new Map();
  let createdOptions = null;
  let winInstance = null;
  const openExternalCalls = [];
  const openPathCalls = [];

  class FakeBrowserWindow {
    constructor(opts) {
      createdOptions = opts;
      this.destroyed = false;
      this.listeners = new Map();
      this.webContents = {
        mainFrame: { id: 'main-frame' },
        send(channel, payload) {
          if (channel === COMPANION_IPC_CHANNELS.STATE) {
            sentStates.push(JSON.parse(JSON.stringify(payload)));
          }
        },
        setWindowOpenHandler() {},
        on(evt, fn) {
          if (!this.listeners) this.listeners = new Map();
          if (!this.listeners.has(evt)) this.listeners.set(evt, []);
          this.listeners.get(evt).push(fn);
        },
        removeListener(evt, fn) {
          const arr = this.listeners && this.listeners.get(evt);
          if (!arr) return;
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        }
      };
      winInstance = this;
    }
    on(evt, fn) {
      if (!this.listeners.has(evt)) this.listeners.set(evt, []);
      this.listeners.get(evt).push(fn);
    }
    removeListener(evt, fn) {
      const arr = this.listeners.get(evt);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() {
      this.destroyed = true;
      const arr = this.listeners.get('closed') || [];
      for (const fn of arr.slice()) fn();
    }
  }

  const ipcMain = {
    on(ch, fn) {
      if (!ipcHandlers.has(ch)) ipcHandlers.set(ch, []);
      ipcHandlers.get(ch).push(fn);
    },
    removeListener(ch, fn) {
      const arr = ipcHandlers.get(ch);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    emit(ch, event) {
      const arr = ipcHandlers.get(ch) || [];
      for (const fn of arr.slice()) fn(event);
    }
  };

  const shell = {
    async openExternal(url) {
      openExternalCalls.push(url);
    },
    async openPath(dir) {
      openPathCalls.push(dir);
      return '';
    }
  };

  return {
    BrowserWindowClass: FakeBrowserWindow,
    ipcMain,
    shell,
    sentStates,
    openExternalCalls,
    openPathCalls,
    getCreatedOptions: () => createdOptions,
    getWindow: () => winInstance,
    getIpcHandlers: () => ipcHandlers
  };
}

function parseHandoffUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const hash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  const params = new URLSearchParams(hash);
  return {
    parsed,
    port: Number(params.get('port')),
    nonce: params.get('nonce')
  };
}

function httpRequest({ port, method = 'GET', pathName = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathName,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) {
      req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    }
    req.end();
  });
}

function validYoutubeCookies(extra = []) {
  const future = Math.floor(Date.now() / 1000) + 3600;
  return [
    { name: 'SAPISID', value: 'secret_sapisid_val_123', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: future },
    { name: '__Secure-3PSID', value: 'secret_3psid_val_456', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: future },
    ...extra
  ];
}

function createFakeTimers() {
  let nextId = 1;
  const timeouts = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    fireByMs(ms) {
      for (const [id, item] of timeouts.entries()) {
        if (item.ms === ms) {
          timeouts.delete(id);
          item.fn();
          return true;
        }
      }
      return false;
    },
    count: () => timeouts.size
  };
}

async function waitForOpenExternal(harness) {
  for (let i = 0; i < 40; i++) {
    if (harness.openExternalCalls.length > 0) return harness.openExternalCalls[0];
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('Timed out waiting for shell.openExternal');
}

test('SessionLoginWindow.open refuses youtube with EMBEDDED_GOOGLE_LOGIN_FORBIDDEN', async () => {
  const win = new SessionLoginWindow({ provider: 'youtube' });
  await assert.rejects(
    () => win.open(),
    (err) => err && err.code === 'EMBEDDED_GOOGLE_LOGIN_FORBIDDEN' && err.message === 'Google sign-in must use the system browser.'
  );
});

test('Zero UA spoofing, sec-ch-ua stripping, or navigator.webdriver tampering in handoff & extension files', () => {
  const files = [
    path.join(ROOT, 'src', 'main', 'browser-login', 'ytm-system-browser-handoff.js'),
    path.join(ROOT, 'src', 'main', 'browser-login', 'ytm-handoff-preload.js'),
    COMPANION_HTML_PATH,
    path.join(ROOT, 'src', 'main', 'browser-login', 'session-login-window.js'),
    POPUP_JS_PATH,
    path.join(ROOT, 'src', 'extensions', 'eclipse-connect', 'background.js')
  ];
  const forbidden = [
    /userAgentFallback/i,
    /sec-ch-ua/i,
    /navigator\.webdriver/i,
    /delete\s+window\.chrome/i,
    /CLEAN_LOGIN_UA/i
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(src), false, `Forbidden pattern ${pattern} found in ${file}`);
    }
  }
});

test('Companion HTML CSP script hash matches exact inline script and enforces default-src none', () => {
  const html = fs.readFileSync(COMPANION_HTML_PATH, 'utf8');
  const cspMatch = html.match(/content="([^"]*default-src 'none'[^"]*)"/);
  assert.ok(cspMatch, 'Missing strict default-src none CSP');
  assert.ok(cspMatch[1].includes("default-src 'none'"));
  assert.equal(cspMatch[1].includes("script-src 'unsafe-inline'"), false);
  const hashMatch = cspMatch[1].match(/script-src 'sha256-([^']+)'/);
  assert.ok(hashMatch, 'Missing sha256 script-src hash');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Missing inline script');
  const actualHash = crypto.createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64');
  assert.equal(hashMatch[1], actualHash);
});

test('Start connect launches OS default browser with loopback #fragment URL, zero WebContentsView, and valid companion security prefs', async () => {
  const harness = createFakeCompanionHarness();
  const phases = [];
  const handoff = new YtmSystemBrowserHandoff({
    operationId: 'op_test_1',
    BrowserWindowClass: harness.BrowserWindowClass,
    ipcMain: harness.ipcMain,
    shell: harness.shell,
    onPhase: (phase, info) => phases.push({ phase, info })
  });

  const openPromise = handoff.open();
  const launchedUrl = await waitForOpenExternal(harness);
  const { parsed, port, nonce } = parseHandoffUrl(launchedUrl);

  assert.equal(parsed.protocol, 'http:');
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.pathname, '/ytm-handoff');
  assert.equal(parsed.search, '', 'Nonce must never be in query string');
  assert.equal(port, handoff.getPort());
  assert.match(nonce, /^[0-9a-f]{64}$/);

  const opts = harness.getCreatedOptions();
  assert.equal(opts.frame, false);
  assert.equal(opts.transparent, true);
  assert.equal(opts.webPreferences.sandbox, true);
  assert.equal(opts.webPreferences.contextIsolation, true);
  assert.equal(opts.webPreferences.nodeIntegration, false);
  assert.equal(opts.webPreferences.webSecurity, true);
  assert.equal(opts.webPreferences.devTools, false);
  assert.ok(phases.some((p) => p.phase === 'WAITING_FOR_USER' && p.info.ytmPhase === 'waiting_bridge'));

  // Zero secret nonce leaked to companion window state IPC
  const allStateJson = JSON.stringify(harness.sentStates);
  assert.equal(allStateJson.includes(nonce), false);

  // Verify GET /ytm-handoff headers and body
  const page = await httpRequest({ port, method: 'GET', pathName: '/ytm-handoff' });
  assert.equal(page.status, 200);
  assert.ok(page.headers['content-security-policy'].includes("default-src 'none'; style-src 'unsafe-inline'"));
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.ok(page.text.includes(GOOGLE_YTM_SIGNIN_URL.replace(/&/g, '&amp;')) || page.text.includes(GOOGLE_YTM_SIGNIN_URL));
  assert.equal(page.text.includes('<iframe'), false);
  assert.equal(page.text.includes(nonce), false, 'Server HTML must not embed nonce');

  const queryLeak = await httpRequest({ port, method: 'GET', pathName: `/ytm-handoff?nonce=${nonce}` });
  assert.equal(queryLeak.status, 400);
  const queryLeakUpper = await httpRequest({ port, method: 'GET', pathName: `/ytm-handoff?NONCE=${nonce}` });
  assert.equal(queryLeakUpper.status, 400);
  const queryLeakCookie = await httpRequest({ port, method: 'GET', pathName: '/ytm-handoff?Cookie=1' });
  assert.equal(queryLeakCookie.status, 400);

  // P2-1: missing/empty/wrong Host header fails closed
  assert.equal(isAllowedLoopbackHostHeader(undefined, port), false);
  assert.equal(isAllowedLoopbackHostHeader('', port), false);
  assert.equal(isAllowedLoopbackHostHeader(`evil.example:${port}`, port), false);
  assert.equal(isAllowedLoopbackHostHeader(`127.0.0.1:${port}`, port), true);

  handoff.cancel();
  await assert.rejects(() => openPromise, (err) => err && err.code === 'LOGIN_WINDOW_CANCELLED');
  assert.equal(harness.getWindow().isDestroyed(), true);
});

test('Hello + pair happy path via ProviderAuthService, replay rejected, and zero secrets leaked', async () => {
  const harness = createFakeCompanionHarness();
  const stateEvents = [];
  let capturedCount = 0;

  const svc = new ProviderAuthService({
    openPopup: (provider, opts) => new YtmSystemBrowserHandoff({
      operationId: opts.operationId,
      BrowserWindowClass: harness.BrowserWindowClass,
      ipcMain: harness.ipcMain,
      shell: harness.shell,
      onPhase: opts.onPhase
    }),
    youtubeAdapter: {
      verifyAndPersist: async (creds) => {
        capturedCount = creds.cookies.length;
        return {
          persisted: true,
          account: { id: 'yt_1', displayName: 'Test Listener' }
        };
      }
    },
    connectedCloseDelayMs: 0,
    onStateChange: (s) => stateEvents.push(s)
  });

  const connectPromise = svc.connect('youtube', { operationId: 'op_happy' });
  const launchedUrl = await waitForOpenExternal(harness);
  const { port, nonce } = parseHandoffUrl(launchedUrl);

  // Preflight OPTIONS check
  const preflight = await httpRequest({
    port,
    method: 'OPTIONS',
    pathName: '/api/extension/hello',
    headers: { Origin: TRUSTED_ORIGIN }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], TRUSTED_ORIGIN);

  // Hello marks bridgeDetected without consuming nonce
  const hello = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/hello',
    headers: {
      Origin: TRUSTED_ORIGIN,
      'Content-Type': 'application/json',
      'X-Eclipse-Nonce': nonce
    },
    body: { provider: 'youtube' }
  });
  assert.equal(hello.status, 200);
  assert.deepEqual(hello.json, { ok: true, status: 'waiting_google_signin' });
  assert.ok(harness.sentStates.some((s) => s.ytmPhase === 'waiting_google_signin' && s.bridgeDetected === true));

  // Pair succeeds (and drops .google.com while keeping valid .youtube.com cookies)
  const cookies = validYoutubeCookies([
    { name: 'SID', value: 'google_only_must_drop', domain: '.google.com', path: '/', secure: true }
  ]);
  const pair = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: {
      Origin: TRUSTED_ORIGIN,
      'Content-Type': 'application/json',
      'X-Eclipse-Nonce': nonce
    },
    body: { provider: 'youtube', nonce, cookies }
  });
  assert.equal(pair.status, 200);
  assert.deepEqual(pair.json, { ok: true });
  assert.equal(pair.text.includes('secret_sapisid_val_123'), false);
  assert.equal(pair.text.includes('secret_3psid_val_456'), false);
  assert.equal(JSON.stringify(pair.headers).includes('secret_sapisid_val_123'), false);

  const result = await connectPromise;
  assert.equal(result.connected, true);
  assert.equal(capturedCount, 2);

  // Verify zero secrets in renderer state events or companion state
  const combined = JSON.stringify(stateEvents) + JSON.stringify(harness.sentStates);
  assert.equal(combined.includes('secret_sapisid_val_123'), false);
  assert.equal(combined.includes('secret_3psid_val_456'), false);
  assert.equal(combined.includes('google_only_must_drop'), false);
  assert.equal(combined.includes(nonce), false);

  // Subsequent replay connection attempt fails because loopback server shut down
  await assert.rejects(() => httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: {
      Origin: TRUSTED_ORIGIN,
      'Content-Type': 'application/json',
      'X-Eclipse-Nonce': nonce
    },
    body: { provider: 'youtube', nonce, cookies }
  }));

  svc.dispose();
});

test('Origin, nonce, provider, callback, cookie validation, body cap, and rate limiting fail closed', async () => {
  const harness = createFakeCompanionHarness();
  const handoff = new YtmSystemBrowserHandoff({
    BrowserWindowClass: harness.BrowserWindowClass,
    ipcMain: harness.ipcMain,
    shell: harness.shell
  });
  const openPromise = handoff.open();
  const { port, nonce } = parseHandoffUrl(await waitForOpenExternal(harness));

  // Missing / null / moz-extension / wrong extension origins rejected without CORS header
  for (const badOrigin of [undefined, '', 'null', 'moz-extension://12345678-1234-1234-1234-1234567890ab', 'http://127.0.0.1:8080', 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']) {
    const headers = { 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce };
    if (badOrigin !== undefined) headers.Origin = badOrigin;
    const res = await httpRequest({ port, method: 'POST', pathName: '/api/extension/pair', headers, body: { provider: 'youtube', cookies: validYoutubeCookies() } });
    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }

  // Wrong / short / mismatched nonce rejected (counts toward rate limit = 5/min, so test in separate instances below)
  const wrongNonce = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': 'b'.repeat(64) },
    body: { provider: 'youtube', cookies: validYoutubeCookies() }
  });
  assert.equal(wrongNonce.status, 403);

  const shortNonce = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': 'a'.repeat(32) },
    body: { provider: 'youtube', cookies: validYoutubeCookies() }
  });
  assert.equal(shortNonce.status, 403);

  // P2-2: 5 hello requests hit hello limit (6th -> 429) WITHOUT locking out valid pair
  assert.equal(RATE_LIMIT_MAX_REQUESTS, 5);
  for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i++) {
    const h = await httpRequest({
      port,
      method: 'POST',
      pathName: '/api/extension/hello',
      headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
      body: { provider: 'youtube' }
    });
    assert.equal(h.status, 200);
  }
  const helloLimited = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/hello',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
    body: { provider: 'youtube' }
  });
  assert.equal(helloLimited.status, 429);

  // Pair still accepts up to RATE_LIMIT_MAX_REQUESTS attempts; 6th -> 429
  const badProvider = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
    body: { provider: 'spotify', cookies: validYoutubeCookies() }
  });
  assert.equal(badProvider.status, 400);
  assert.equal(badProvider.json.error, 'INVALID_PROVIDER');

  const badCallback = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
    body: { provider: 'youtube', callbackUrl: 'https://evil.example/steal', cookies: validYoutubeCookies() }
  });
  assert.equal(badCallback.status, 400);
  assert.equal(badCallback.json.error, 'UNEXPECTED_CALLBACK_FIELD');

  const bodyNonceMismatch = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
    body: { provider: 'youtube', nonce: 'c'.repeat(64), cookies: validYoutubeCookies() }
  });
  assert.equal(bodyNonceMismatch.status, 403);

  for (let i = 0; i < 2; i++) {
    const extra = await httpRequest({
      port,
      method: 'POST',
      pathName: '/api/extension/pair',
      headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
      body: { provider: 'spotify', cookies: validYoutubeCookies() }
    });
    assert.equal(extra.status, 400);
  }
  const pairLimited = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
    body: { provider: 'youtube', cookies: validYoutubeCookies() }
  });
  assert.equal(pairLimited.status, 429);

  handoff.cancel();
  await assert.rejects(() => openPromise);
});

test('Cookie filtering rejects .google.com-only, missing SID, missing SAPISID, expired, insecure __Secure-*, and >64KB body', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const past = Math.floor(Date.now() / 1000) - 60;

  const badCookieSets = [
    [{ name: 'SAPISID', value: 'v1', domain: '.google.com', secure: true }, { name: 'SID', value: 'v2', domain: '.google.com', secure: true }],
    [{ name: 'SAPISID', value: 'v1', domain: '.youtube.com', secure: true }],
    [{ name: 'SID', value: 'v2', domain: '.youtube.com', secure: true }],
    [{ name: '__Secure-1PAPISID', value: 'v1', domain: '.youtube.com', secure: false }, { name: 'SID', value: 'v2', domain: '.youtube.com', secure: true }],
    [{ name: 'SAPISID', value: 'v1', domain: '.youtube.com', secure: true, expirationDate: past }, { name: 'SID', value: 'v2', domain: '.youtube.com', secure: true, expirationDate: future }]
  ];

  for (const cookies of badCookieSets) {
    const harness = createFakeCompanionHarness();
    const handoff = new YtmSystemBrowserHandoff({
      BrowserWindowClass: harness.BrowserWindowClass,
      ipcMain: harness.ipcMain,
      shell: harness.shell
    });
    const p = handoff.open();
    const { port, nonce } = parseHandoffUrl(await waitForOpenExternal(harness));
    const res = await httpRequest({
      port,
      method: 'POST',
      pathName: '/api/extension/pair',
      headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': nonce },
      body: { provider: 'youtube', cookies }
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'INVALID_COOKIES');
    handoff.cancel();
    await assert.rejects(() => p);
  }

  // Body > 64KB rejected with 413
  const harness = createFakeCompanionHarness();
  const handoff = new YtmSystemBrowserHandoff({
    BrowserWindowClass: harness.BrowserWindowClass,
    ipcMain: harness.ipcMain,
    shell: harness.shell
  });
  const p = handoff.open();
  const { port, nonce } = parseHandoffUrl(await waitForOpenExternal(harness));
  const oversized = JSON.stringify({ provider: 'youtube', pad: 'x'.repeat(MAX_BODY_BYTES + 1024), cookies: validYoutubeCookies() });
  const res = await httpRequest({
    port,
    method: 'POST',
    pathName: '/api/extension/pair',
    headers: {
      Origin: TRUSTED_ORIGIN,
      'Content-Type': 'application/json',
      'X-Eclipse-Nonce': nonce,
      'Content-Length': Buffer.byteLength(oversized)
    },
    body: oversized
  });
  assert.equal(res.status, 413);
  handoff.cancel();
  await assert.rejects(() => p);
});

test('Retry rotates nonce, expiry rejects with 410/timeout, browser launch failure emits structured diagnostic, and companion IPC checks sender', async () => {
  // Retry + nonce rotation + bridge_missing hint + expiry
  const timers = createFakeTimers();
  let nowMs = 1_700_000_000_000;
  const harness = createFakeCompanionHarness();
  const handoff = new YtmSystemBrowserHandoff({
    BrowserWindowClass: harness.BrowserWindowClass,
    ipcMain: harness.ipcMain,
    shell: harness.shell,
    nowFn: () => nowMs,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    timeoutMs: 300000,
    bridgeHintDelayMs: 12000
  });
  const p = handoff.open();
  const first = parseHandoffUrl(await waitForOpenExternal(harness));

  // Trigger bridge_missing hint
  assert.equal(timers.fireByMs(12000), true);
  assert.equal(handoff.getYtmPhase(), 'bridge_missing');
  assert.ok(harness.sentStates.some((s) => s.statusText === 'Browser bridge not available'));

  // Spoofed sender cannot trigger retry/cancel/openExtensionFolder
  const fakeEvent = { sender: {}, senderFrame: {} };
  harness.ipcMain.emit(COMPANION_IPC_CHANNELS.OPEN_EXTENSION_FOLDER, fakeEvent);
  harness.ipcMain.emit(COMPANION_IPC_CHANNELS.CANCEL, fakeEvent);
  assert.equal(harness.openPathCalls.length, 0);
  assert.equal(handoff.getYtmPhase(), 'bridge_missing');

  // P2-4: missing mainFrame fails closed
  const origMainFrame = harness.getWindow().webContents.mainFrame;
  harness.getWindow().webContents.mainFrame = null;
  harness.ipcMain.emit(COMPANION_IPC_CHANNELS.OPEN_EXTENSION_FOLDER, {
    sender: harness.getWindow().webContents,
    senderFrame: null
  });
  assert.equal(harness.openPathCalls.length, 0);
  harness.getWindow().webContents.mainFrame = origMainFrame;

  // Genuine sender triggers openExtensionFolder and retry
  const realEvent = {
    sender: harness.getWindow().webContents,
    senderFrame: harness.getWindow().webContents.mainFrame
  };
  harness.ipcMain.emit(COMPANION_IPC_CHANNELS.OPEN_EXTENSION_FOLDER, realEvent);
  assert.equal(harness.openPathCalls.length, 1);

  harness.ipcMain.emit(COMPANION_IPC_CHANNELS.RETRY, realEvent);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(harness.openExternalCalls.length, 2);
  const second = parseHandoffUrl(harness.openExternalCalls[1]);
  assert.notEqual(second.nonce, first.nonce);

  // Old nonce rejected after retry
  const oldNonceRes = await httpRequest({
    port: second.port,
    method: 'POST',
    pathName: '/api/extension/hello',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': first.nonce },
    body: { provider: 'youtube' }
  });
  assert.equal(oldNonceRes.status, 403);

  // Expired nonce rejected with 410 before timeout timer fires
  nowMs += 300001;
  const expiredRes = await httpRequest({
    port: second.port,
    method: 'POST',
    pathName: '/api/extension/hello',
    headers: { Origin: TRUSTED_ORIGIN, 'Content-Type': 'application/json', 'X-Eclipse-Nonce': second.nonce },
    body: { provider: 'youtube' }
  });
  assert.equal(expiredRes.status, 410);

  // Timeout closes server & rejects
  assert.equal(timers.fireByMs(300000), true);
  await assert.rejects(() => p, (err) => err && err.code === 'PAIRING_EXPIRED');

  // Browser launch failure emits BROWSER_LAUNCH_FAILED diagnostic with zero secrets
  const failHarness = createFakeCompanionHarness();
  failHarness.shell.openExternal = async () => { throw new Error('ENOENT: no default browser'); };
  const failPhases = [];
  const failHandoff = new YtmSystemBrowserHandoff({
    BrowserWindowClass: failHarness.BrowserWindowClass,
    ipcMain: failHarness.ipcMain,
    shell: failHarness.shell,
    onPhase: (phase, info) => failPhases.push({ phase, info })
  });
  await assert.rejects(
    () => failHandoff.open(),
    (err) => err && err.code === 'BROWSER_LAUNCH_FAILED' && err.diagnosticCategory === 'BROWSER_LAUNCH_FAILED'
  );
  const failDiag = failHandoff.getDiagnostics();
  assert.equal(failDiag.diagnosticCategory, 'BROWSER_LAUNCH_FAILED');
  assert.equal(failDiag.browserType, 'system_default');
  assert.equal(typeof failDiag.os, 'string');
  assert.ok(failPhases.some((e) => e.info.diagnostics && e.info.diagnostics.diagnosticCategory === 'BROWSER_LAUNCH_FAILED'));
  // P2-5: setFailed redacts cookie values, emails, and >=32-hex keys
  const redactedText = sanitizeDiagnosticText(`SAPISID=supersecret user@example.com ${'a'.repeat(40)}`);
  assert.equal(redactedText.includes('supersecret'), false);
  assert.equal(redactedText.includes('user@example.com'), false);
  assert.equal(redactedText.includes('a'.repeat(40)), false);
  failHandoff.setFailed(`Error SAPISID=cookie_secret user@example.com ${'b'.repeat(36)}`);
  const lastFailState = failHarness.sentStates[failHarness.sentStates.length - 1];
  assert.equal(lastFailState.errorMessage.includes('cookie_secret'), false);
  assert.equal(lastFailState.errorMessage.includes('user@example.com'), false);
  assert.equal(lastFailState.errorMessage.includes('b'.repeat(36)), false);
  failHandoff.dispose(); // idempotent
});

test('eclipse-connect manifest drops .google.com and popup.js enforces strict YTM handoff contract', async () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.deepEqual(manifest.host_permissions, ['*://*.youtube.com/*']);
  assert.equal(manifest.permissions.includes('cookies'), false);
  assert.ok(manifest.optional_permissions.includes('cookies'));

  const popupCode = fs.readFileSync(POPUP_JS_PATH, 'utf8');
  const validNonce = 'f'.repeat(64);
  const future = Math.floor(Date.now() / 1000) + 3600;
  const past = Math.floor(Date.now() / 1000) - 60;
  const elements = new Map();
  const makeEl = (id) => {
    const listeners = new Map();
    const el = {
      id,
      value: '',
      textContent: '',
      className: '',
      disabled: false,
      style: { display: '' },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async click() {
        for (const fn of listeners.get('click') || []) await fn({ type: 'click' });
      }
    };
    elements.set(id, el);
    return el;
  };
  ['service', 'cookie-notice', 'port', 'nonce', 'btn-pair', 'missing-session-actions', 'btn-open-login', 'btn-scan-again', 'status', 'diag-container', 'diag-text', 'btn-copy-diag'].forEach(makeEl);
  elements.get('service').value = 'ytm';

  let domReady = null;
  const fetchCalls = [];
  const sandbox = {
    URL,
    URLSearchParams,
    window: { location: { search: '' }, close() {}, open() {} },
    document: {
      addEventListener(type, fn) { if (type === 'DOMContentLoaded') domReady = fn; },
      getElementById(id) { return elements.get(id) || makeEl(id); }
    },
    navigator: { clipboard: { writeText: async () => {} } },
    console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 0,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      if (url.endsWith('/api/extension/pair')) {
        return { ok: false, json: async () => ({ ok: false, error: 'INVALID_NONCE', details: { secret: 'must_not_display' } }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    globalThis: null,
    chrome: {
      permissions: { request: () => Promise.resolve(true) },
      cookies: {
        getAll: async ({ domain }) => {
          if (domain === '.youtube.com') {
            return [
              { name: '__Secure-1PAPISID', value: 'p1', domain: '.youtube.com', path: '/', secure: true, expirationDate: future },
              { name: '__Secure-1PAPISID', value: 'p1_acct', domain: '.youtube.com', path: '/getAccountSwitcherEndpoint', secure: true, expirationDate: future },
              { name: '__Secure-1PAPISID', value: 'insecure_drop', domain: '.youtube.com', path: '/', secure: false, expirationDate: future },
              { name: 'SID', value: 'google_drop', domain: '.google.com', path: '/', secure: true, expirationDate: future },
              { name: 'SID', value: 'expired_drop', domain: '.youtube.com', path: '/', secure: true, expirationDate: past },
              { name: '__Secure-3PSID', value: 'sid3', domain: '.youtube.com', path: '/', secure: true, expirationDate: future },
              { name: 'SUBDOM', value: 'sub_drop', domain: 'music.youtube.com', path: '/', secure: true, expirationDate: future }
            ];
          }
          return [];
        }
      },
      tabs: {
        query(_q, cb) {
          cb([{ url: `http://127.0.0.1:45678/ytm-handoff#port=45678&nonce=${validNonce}` }]);
        },
        create() {}
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(
    `${popupCode}\n;globalThis.__ytmExports = { filterAndDedupeYtmCookies, hasRequiredYtmCredentials, parseYtmHandoffTabUrl };`,
    vm.createContext(sandbox)
  );
  domReady();
  await new Promise((r) => setImmediate(r));

  assert.equal(elements.get('port').value, '45678');
  assert.equal(elements.get('nonce').value, validNonce);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'http://127.0.0.1:45678/api/extension/hello');

  // Verify dedup by name\0domain\0path keeps both / and /getAccountSwitcherEndpoint, drops google.com/subdom/expired
  await elements.get('btn-pair').click();
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].url, 'http://127.0.0.1:45678/api/extension/pair');
  const body = JSON.parse(fetchCalls[1].opts.body);
  assert.equal(body.provider, 'youtube');
  assert.equal(body.cookies.length, 3);
  assert.ok(body.cookies.some((c) => c.name === '__Secure-1PAPISID' && c.path === '/'));
  assert.ok(body.cookies.some((c) => c.name === '__Secure-1PAPISID' && c.path === '/getAccountSwitcherEndpoint'));
  assert.ok(body.cookies.some((c) => c.name === '__Secure-3PSID'));
  assert.equal(body.cookies.some((c) => c.domain.includes('google.com') || c.domain === 'music.youtube.com'), false);

  // P2-6: null expirationDate remains null (never coerced to 0)
  const sessionFiltered = sandbox.__ytmExports.filterAndDedupeYtmCookies([
    { name: 'SAPISID', value: 'sess', domain: '.youtube.com', path: '/', secure: true, expirationDate: null }
  ], Math.floor(Date.now() / 1000));
  assert.equal(sessionFiltered.length, 1);
  assert.equal(sessionFiltered[0].expirationDate, null);

  // Server details must never be echoed into diag-text
  assert.equal(elements.get('diag-text').value, '');
  assert.equal(elements.get('status').textContent.includes('must_not_display'), false);
  assert.equal(elements.get('status').textContent, 'The pairing nonce is invalid. Restart sign-in from Eclipse.');
});
