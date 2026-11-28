'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const {
  GOOGLE_AUTH_STEALTH_SCRIPT,
  getGoogleAuthUserAgent,
  getGoogleAuthPlatform,
  isGoogleAuthUrl,
  isGoogleAuthLoginUrl,
  sanitizeGoogleAuthHeaders,
  installGoogleAuthSessionHooks,
  attachGoogleAuthCompatibility,
  buildExternalCdpCompatCommands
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

test('GOOGLE_AUTH_STEALTH_SCRIPT gates by domain and applies webdriver/vendor/chrome/WebAuthn compat', async () => {
  function runInHost(hostname) {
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
      chrome: { runtime: {} },
      PublicKeyCredential: function PublicKeyCredential() {}
    };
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
    vm.runInContext(GOOGLE_AUTH_STEALTH_SCRIPT, ctx);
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
  assert.equal(google.win.PublicKeyCredential, undefined);
  await assert.rejects(() => google.nav.credentials.get(), { name: 'NotSupportedError' });
  await assert.rejects(() => google.nav.credentials.create(), { name: 'NotSupportedError' });
  await assert.rejects(() => google.nav.credentials.store(), { name: 'NotSupportedError' });
  await google.nav.credentials.preventSilentAccess();
});

test('installGoogleAuthSessionHooks is idempotent per session and invokes callback once', () => {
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
  assert.equal(fakeSession.ua, getGoogleAuthUserAgent('win32'));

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

test('attachGoogleAuthCompatibility is idempotent, sends CDP commands, and cleans up on close', async () => {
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
      if (method === 'WebAuthn.enable') throw new Error('unsupported');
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
  assert.ok(commands.some((c) => c.method === 'WebAuthn.enable'));
  assert.ok(commands.some((c) => c.method === 'WebAuthn.addVirtualAuthenticator' && c.params.options.protocol === 'ctap2'));

  wc.emit('did-start-navigation', {}, 'https://accounts.google.com/v3/signin');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(commands.some((c) => c.method === 'Network.setUserAgentOverride' && c.params.userAgent === getGoogleAuthUserAgent('win32')));

  win.emit('closed');
  assert.equal(detachCount, 1);
  assert.equal(wc.listenerCount('did-start-navigation'), 0);
  assert.equal(wc.listenerCount('dom-ready'), 0);
  assert.equal(wc.listenerCount('did-navigate'), 0);
});

test('buildExternalCdpCompatCommands uses distinct IDs isolated from Network.getAllCookies id=1', () => {
  const cmds = buildExternalCdpCompatCommands({ startId: 100, platform: 'win32' });
  const ids = cmds.map((c) => c.id);
  assert.equal(new Set(ids).size, cmds.length);
  assert.equal(ids.includes(1), false);
  assert.ok(cmds.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'));
  assert.ok(cmds.some((c) => c.method === 'Network.setUserAgentOverride' && c.params.userAgent === getGoogleAuthUserAgent('win32')));
  assert.ok(cmds.some((c) => c.method === 'WebAuthn.addVirtualAuthenticator'));
});
