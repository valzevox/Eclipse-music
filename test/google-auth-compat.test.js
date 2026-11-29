'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const {
  GOOGLE_AUTH_STEALTH_SCRIPT,
  buildGoogleAuthStealthScript,
  getGoogleAuthUserAgent,
  getGoogleAuthPlatform,
  isGoogleAuthUrl,
  isGoogleAuthLoginUrl,
  sanitizeGoogleAuthHeaders,
  installGoogleAuthSessionHooks,
  attachGoogleAuthCompatibility,
  buildExternalCdpCompatCommands,
  buildCdpBrowserLaunchArgs,
  createCdpSessionCleanup
} = require('../src/main/google-auth-compat');

test('getGoogleAuthUserAgent returns consistent Firefox 136 UA per OS', () => {
  const winUa = getGoogleAuthUserAgent('win32');
  const macUa = getGoogleAuthUserAgent('darwin');
  const linUa = getGoogleAuthUserAgent('linux');

  assert.match(winUa, /Windows NT 10\.0; Win64; x64; rv:136\.0.*Firefox\/136\.0/);
  assert.match(macUa, /Macintosh; Intel Mac OS X 14\.7; rv:136\.0.*Firefox\/136\.0/);
  assert.match(linUa, /X11; Linux x86_64; rv:136\.0.*Firefox\/136\.0/);
  assert.equal(getGoogleAuthUserAgent('win32'), winUa);
  assert.equal(getGoogleAuthPlatform('win32'), 'Win32');
  assert.equal(getGoogleAuthPlatform('darwin'), 'MacIntel');
  assert.equal(getGoogleAuthPlatform('linux'), 'Linux x86_64');
});

test('isGoogleAuthUrl and isGoogleAuthLoginUrl enforce strict HTTPS allowlist', () => {
  assert.equal(isGoogleAuthUrl('https://accounts.google.com/ServiceLogin'), true);
  assert.equal(isGoogleAuthUrl('https://music.youtube.com/'), true);
  assert.equal(isGoogleAuthUrl('https://www.youtube.com/signin'), true);
  assert.equal(isGoogleAuthUrl('https://ssl.gstatic.com/accounts/ui/logo.png'), true);
  assert.equal(isGoogleAuthUrl('https://www.googleapis.com/oauth2/v3/userinfo'), true);

  assert.equal(isGoogleAuthUrl('http://accounts.google.com/ServiceLogin'), false);
  assert.equal(isGoogleAuthUrl('https://accounts.google.com.evil.com/'), false);
  assert.equal(isGoogleAuthUrl('https://notgoogle.com/'), false);
  assert.equal(isGoogleAuthUrl('not-a-url'), false);

  assert.equal(isGoogleAuthLoginUrl('https://accounts.google.com/v3/signin'), true);
  assert.equal(isGoogleAuthLoginUrl('https://accounts.youtube.com/accounts/SetSID'), true);
  assert.equal(isGoogleAuthLoginUrl('https://www.youtube.com/signin?next=%2F'), true);
  assert.equal(isGoogleAuthLoginUrl('https://music.youtube.com/'), false);
});

test('sanitizeGoogleAuthHeaders strips client hints case-insensitively and overrides UA only on login URLs', () => {
  const original = {
    'Sec-CH-UA': '"Chromium";v="130"',
    'sec-ch-ua-mobile': '?0',
    'X-Requested-With': 'com.example.app',
    'x-browser-channel': 'stable',
    'X-Browser-Year': '2025',
    'x-browser-validation': 'abc',
    'X-Client-Data': 'xyz',
    'Accept-Language': 'en-US',
    'user-agent': 'OldUA/1.0'
  };

  const loginHeaders = sanitizeGoogleAuthHeaders(original, 'https://accounts.google.com/ServiceLogin', 'win32');
  assert.equal('Sec-CH-UA' in loginHeaders, false);
  assert.equal('sec-ch-ua-mobile' in loginHeaders, false);
  assert.equal('X-Requested-With' in loginHeaders, false);
  assert.equal('x-browser-channel' in loginHeaders, false);
  assert.equal('X-Browser-Year' in loginHeaders, false);
  assert.equal('x-browser-validation' in loginHeaders, false);
  assert.equal('X-Client-Data' in loginHeaders, false);
  assert.equal('user-agent' in loginHeaders, false);
  assert.equal(loginHeaders['Accept-Language'], 'en-US');
  assert.equal(loginHeaders['User-Agent'], getGoogleAuthUserAgent('win32'));
  assert.equal(original['Sec-CH-UA'], '"Chromium";v="130"');

  const nonLoginHeaders = sanitizeGoogleAuthHeaders(original, 'https://music.youtube.com/', 'win32');
  assert.equal(nonLoginHeaders['user-agent'], 'OldUA/1.0');
  assert.equal('User-Agent' in nonLoginHeaders, false);
});

test('GOOGLE_AUTH_STEALTH_SCRIPT gates by domain and preserves native WebAuthn by default', async () => {
  function runInHost(hostname, { script = GOOGLE_AUTH_STEALTH_SCRIPT, withPublicKeyCredential = true } = {}) {
    const nav = {
      webdriver: true,
      vendor: 'Google Inc.',
      credentials: {
        get: async () => 'ok',
        create: async () => 'ok',
        store: async () => 'ok',
        preventSilentAccess: async () => {}
      }
    };
    const win = {
      location: { hostname },
      chrome: { runtime: {} }
    };
    if (withPublicKeyCredential) {
      win.PublicKeyCredential = function PublicKeyCredential() {};
    }
    const ctx = vm.createContext({
      window: win,
      navigator: nav,
      DOMException: class DOMException extends Error {
        constructor(msg, name) {
          super(msg);
          this.name = name;
        }
      }
    });
    vm.runInContext(script, ctx);
    return { win, nav };
  }

  const evil = runInHost('accounts.google.com.evil.com');
  assert.equal(evil.nav.webdriver, true);
  assert.equal(evil.nav.vendor, 'Google Inc.');
  assert.ok(evil.win.chrome);
  assert.equal(typeof evil.win.PublicKeyCredential, 'function');

  const google = runInHost('accounts.google.com');
  assert.equal(google.nav.webdriver, false);
  assert.equal(google.nav.vendor, '');
  assert.equal('chrome' in google.win, false);
  assert.equal(typeof google.win.PublicKeyCredential, 'function');
  assert.equal(await google.nav.credentials.get(), 'ok');

  const disabled = runInHost('accounts.google.com', {
    script: buildGoogleAuthStealthScript({ disableWebAuthn: true })
  });
  assert.equal(disabled.win.PublicKeyCredential, undefined);
  await assert.rejects(() => disabled.nav.credentials.get(), { name: 'NotSupportedError' });
  await assert.rejects(() => disabled.nav.credentials.create(), { name: 'NotSupportedError' });
  await assert.rejects(() => disabled.nav.credentials.store(), { name: 'NotSupportedError' });
  await disabled.nav.credentials.preventSilentAccess();
});

test('installGoogleAuthSessionHooks is idempotent per session and does not mutate session UA globally', () => {
  let hookCount = 0;
  let registeredHandler = null;
  const fakeSession = {
    ua: null,
    setUserAgent(ua) { this.ua = ua; },
    webRequest: {
      onBeforeSendHeaders(_filter, handler) {
        hookCount += 1;
        registeredHandler = handler;
      }
    }
  };

  assert.equal(installGoogleAuthSessionHooks(fakeSession, { platform: 'win32' }), true);
  assert.equal(installGoogleAuthSessionHooks(fakeSession, { platform: 'win32' }), false);
  assert.equal(hookCount, 1);
  assert.equal(fakeSession.ua, null);

  let cbCalls = 0;
  let cbResult = null;
  registeredHandler(
    {
      url: 'https://accounts.google.com/ServiceLogin',
      requestHeaders: { 'Sec-CH-UA': '"Edge"', 'X-Client-Data': '123', Accept: '*/*' }
    },
    (res) => {
      cbCalls += 1;
      cbResult = res;
    }
  );
  assert.equal(cbCalls, 1);
  assert.equal(cbResult.requestHeaders['User-Agent'], getGoogleAuthUserAgent('win32'));
  assert.equal('Sec-CH-UA' in cbResult.requestHeaders, false);
  assert.equal('X-Client-Data' in cbResult.requestHeaders, false);
  assert.equal(cbResult.requestHeaders.Accept, '*/*');
});

test('attachGoogleAuthCompatibility is idempotent, skips virtual authenticator by default, and cleans up on close', async () => {
  const commands = [];
  let attached = false;
  let detachCount = 0;
  const wc = new EventEmitter();
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://accounts.google.com/ServiceLogin';
  wc.setUserAgent = () => {};
  wc.executeJavaScript = async () => {};
  wc.session = {
    setUserAgent() {},
    webRequest: { onBeforeSendHeaders() {} }
  };
  wc.debugger = {
    isAttached: () => attached,
    attach: () => { attached = true; },
    detach: () => { attached = false; detachCount += 1; },
    sendCommand: async (method, params) => {
      commands.push({ method, params });
    }
  };

  const win = new EventEmitter();
  win.isDestroyed = () => false;
  win.webContents = wc;

  assert.equal(attachGoogleAuthCompatibility(win, { platform: 'win32' }), true);
  assert.equal(attachGoogleAuthCompatibility(win, { platform: 'win32' }), false);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(attached, true);
  assert.ok(commands.some((c) => c.method === 'Page.enable'));
  assert.ok(commands.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'));
  assert.equal(commands.some((c) => c.method === 'WebAuthn.addVirtualAuthenticator'), false);

  wc.emit('did-start-navigation', {}, 'https://accounts.google.com/v3/signin');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(commands.some((c) => c.method === 'Network.setUserAgentOverride' && c.params.userAgent === getGoogleAuthUserAgent('win32')));

  win.emit('closed');
  assert.equal(detachCount, 1);
  assert.equal(wc.listenerCount('did-start-navigation'), 0);
  assert.equal(wc.listenerCount('dom-ready'), 0);
  assert.equal(wc.listenerCount('did-navigate'), 0);
});

test('buildExternalCdpCompatCommands uses distinct IDs and omits virtual authenticator by default', () => {
  const cmds = buildExternalCdpCompatCommands({ startId: 100, platform: 'win32' });
  const ids = cmds.map((c) => c.id);
  assert.equal(new Set(ids).size, cmds.length);
  assert.equal(ids.includes(1), false);
  assert.ok(cmds.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'));
  assert.ok(cmds.some((c) => c.method === 'Network.setUserAgentOverride' && c.params.userAgent === getGoogleAuthUserAgent('win32')));
  assert.equal(cmds.some((c) => c.method === 'WebAuthn.addVirtualAuthenticator'), false);

  const withVirtual = buildExternalCdpCompatCommands({ startId: 100, platform: 'win32', enableVirtualAuthenticator: true });
  assert.ok(withVirtual.some((c) => c.method === 'WebAuthn.addVirtualAuthenticator'));
});

test('buildCdpBrowserLaunchArgs binds loopback 127.0.0.1 and omits wildcard remote-allow-origins', () => {
  const args = buildCdpBrowserLaunchArgs({
    port: 45123,
    userDataDir: 'C:\\temp\\eclipse-yt-login-abc',
    loginUrl: 'https://accounts.google.com/ServiceLogin'
  });
  assert.ok(args.includes('--remote-debugging-port=45123'));
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.equal(args.some((a) => a.includes('--remote-allow-origins=*')), false);
  assert.throws(() => buildCdpBrowserLaunchArgs({ port: 0, userDataDir: 'x', loginUrl: 'https://a' }));
});

test('createCdpSessionCleanup is idempotent, closes ws, kills proc, and removes userDataDir', async () => {
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  let killCalls = 0;
  proc.kill = () => {
    killCalls += 1;
    proc.killed = true;
    proc.exitCode = 0;
    proc.emit('exit', 0);
  };

  let wsTerminated = 0;
  const ws = { terminate: () => { wsTerminated += 1; } };
  let timersCleared = 0;
  const removedDirs = [];
  const fakeFs = {
    rmSync: (dir, opts) => { removedDirs.push({ dir, opts }); }
  };

  const cleanup = createCdpSessionCleanup({
    proc,
    userDataDir: '/tmp/eclipse-yt-login-test',
    getWs: () => ws,
    clearTimers: () => { timersCleared += 1; },
    fsImpl: fakeFs,
    softTimeoutMs: 20,
    forceTimeoutMs: 20
  });

  const p1 = cleanup();
  const p2 = cleanup();
  assert.equal(p1, p2);
  await p1;

  assert.equal(timersCleared, 1);
  assert.equal(wsTerminated, 1);
  assert.equal(killCalls, 1);
  assert.equal(removedDirs.length, 1);
  assert.equal(removedDirs[0].dir, '/tmp/eclipse-yt-login-test');
  assert.equal(removedDirs[0].opts.recursive, true);
  assert.equal(removedDirs[0].opts.force, true);
});

test('createCdpSessionCleanup escalates to SIGKILL when kill() sets killed=true without exit and does not delete profile while alive', async () => {
  const proc = new EventEmitter();
  proc.pid = 4242;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  const signals = [];
  proc.kill = (sig) => {
    signals.push(sig);
    proc.killed = true;
  };

  const taskkillCalls = [];
  const removedDirs = [];
  const cleanup = createCdpSessionCleanup({
    proc,
    userDataDir: '/tmp/eclipse-yt-login-stuck',
    getWs: () => null,
    clearTimers: () => {},
    fsImpl: { rmSync: (dir) => removedDirs.push(dir) },
    softTimeoutMs: 15,
    forceTimeoutMs: 15,
    platform: 'win32',
    execFileImpl: (cmd, args, _opts, cb) => {
      taskkillCalls.push({ cmd, args });
      if (typeof cb === 'function') cb(null);
    }
  });

  await cleanup();

  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(taskkillCalls.length, 1);
  assert.equal(taskkillCalls[0].cmd, 'taskkill');
  assert.deepEqual(taskkillCalls[0].args, ['/PID', '4242', '/T', '/F']);
  assert.equal(removedDirs.length, 0);

  proc.exitCode = 1;
  proc.emit('exit', 1);
  assert.deepEqual(removedDirs, ['/tmp/eclipse-yt-login-stuck']);
});

test('createCdpSessionCleanup skips SIGKILL when process exits before soft deadline', async () => {
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  const signals = [];
  proc.kill = (sig) => {
    signals.push(sig);
    proc.killed = true;
    setTimeout(() => {
      proc.exitCode = 0;
      proc.emit('exit', 0);
    }, 5);
  };

  const removedDirs = [];
  const cleanup = createCdpSessionCleanup({
    proc,
    userDataDir: '/tmp/eclipse-yt-login-graceful',
    getWs: () => null,
    clearTimers: () => {},
    fsImpl: { rmSync: (dir) => removedDirs.push(dir) },
    softTimeoutMs: 100,
    forceTimeoutMs: 50
  });

  await cleanup();

  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(removedDirs, ['/tmp/eclipse-yt-login-graceful']);
});

test('createCdpSessionCleanup handles spawn-failure error (!proc.pid) and browser launch failure cleanly', async () => {
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  const signals = [];
  proc.kill = (sig) => {
    signals.push(sig);
    proc.emit('error', new Error('spawn ENOENT'));
  };

  const removedDirs = [];
  const cleanupWithError = createCdpSessionCleanup({
    proc,
    userDataDir: '/tmp/eclipse-yt-login-err',
    getWs: () => null,
    clearTimers: () => {},
    fsImpl: { rmSync: (dir) => removedDirs.push(dir) },
    softTimeoutMs: 50,
    forceTimeoutMs: 50
  });

  await cleanupWithError();
  assert.deepEqual(signals, ['SIGTERM']);
  assert.deepEqual(removedDirs, ['/tmp/eclipse-yt-login-err']);

  let wsClosed = 0;
  let timersCleared = 0;
  const removedNullDirs = [];
  const cleanupNoProc = createCdpSessionCleanup({
    proc: null,
    userDataDir: '/tmp/eclipse-yt-login-nolaunch',
    getWs: () => ({ close: () => { wsClosed += 1; } }),
    clearTimers: () => { timersCleared += 1; },
    fsImpl: { rmSync: (dir) => removedNullDirs.push(dir) }
  });

  await cleanupNoProc();
  assert.equal(wsClosed, 1);
  assert.equal(timersCleared, 1);
  assert.deepEqual(removedNullDirs, ['/tmp/eclipse-yt-login-nolaunch']);
});

test('createCdpSessionCleanup does not treat error on running proc (with pid) as exit and still escalates', async () => {
  const proc = new EventEmitter();
  proc.pid = 12345;
  proc.exitCode = null;
  proc.signalCode = null;
  const signals = [];
  proc.kill = (sig) => {
    signals.push(sig);
    proc.emit('error', new Error('kill EPERM'));
  };

  const taskkillCalls = [];
  const removedDirs = [];
  const cleanup = createCdpSessionCleanup({
    proc,
    userDataDir: '/tmp/eclipse-yt-login-running-err',
    getWs: () => null,
    clearTimers: () => {},
    fsImpl: { rmSync: (dir) => removedDirs.push(dir) },
    softTimeoutMs: 15,
    forceTimeoutMs: 15,
    platform: 'win32',
    execFileImpl: (cmd, args, _opts, cb) => {
      taskkillCalls.push({ cmd, args });
      if (typeof cb === 'function') cb(null);
    }
  });

  await cleanup();

  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(taskkillCalls.length, 1);
  assert.equal(taskkillCalls[0].cmd, 'taskkill');
  assert.deepEqual(taskkillCalls[0].args, ['/PID', '12345', '/T', '/F']);
  assert.equal(removedDirs.length, 0);

  proc.exitCode = 0;
  proc.emit('exit', 0);
  assert.deepEqual(removedDirs, ['/tmp/eclipse-yt-login-running-err']);
});
