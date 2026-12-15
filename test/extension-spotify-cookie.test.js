'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'src/extensions/eclipse-connect/manifest.json');
const POPUP_PATH = path.join(ROOT, 'src/extensions/eclipse-connect/popup.js');

function createPopupHarness({ cookiesGetAllImpl, fetchImpl, permissionsRequestImpl } = {}) {
  const popupCode = fs.readFileSync(POPUP_PATH, 'utf8');
  const elements = new Map();
  const statusCalls = [];
  const consoleLogs = [];

  function makeElement(id) {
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
        const fns = listeners.get('click') || [];
        for (const fn of fns) {
          await fn({ type: 'click' });
        }
      },
      dispatch(type) {
        const fns = listeners.get(type) || [];
        for (const fn of fns) fn({ type });
      }
    };
    elements.set(id, el);
    return el;
  }

  const serviceEl = makeElement('service');
  serviceEl.value = 'external_web';
  const cookieNoticeEl = makeElement('cookie-notice');
  const portEl = makeElement('port');
  portEl.value = '34567';
  const nonceEl = makeElement('nonce');
  nonceEl.value = 'a'.repeat(32);
  const btnPairEl = makeElement('btn-pair');
  const missingActionsEl = makeElement('missing-session-actions');
  const btnOpenLoginEl = makeElement('btn-open-login');
  const btnScanAgainEl = makeElement('btn-scan-again');
  const statusEl = makeElement('status');
  const diagContainerEl = makeElement('diag-container');
  const diagTextEl = makeElement('diag-text');
  const btnCopyDiagEl = makeElement('btn-copy-diag');

  let domReadyHandler = null;
  const permissionCalls = [];
  const cookieCalls = [];
  const fetchCalls = [];

  const sandbox = {
    URLSearchParams: class {
      get() { return null; }
    },
    window: {
      location: { search: '' },
      close() {},
      open() {}
    },
    document: {
      addEventListener(type, fn) {
        if (type === 'DOMContentLoaded') domReadyHandler = fn;
      },
      getElementById(id) {
        return elements.get(id) || makeElement(id);
      }
    },
    navigator: {
      clipboard: { writeText: async () => {} }
    },
    console: {
      log: (...args) => consoleLogs.push(args.join(' ')),
      warn: (...args) => consoleLogs.push(args.join(' ')),
      error: (...args) => consoleLogs.push(args.join(' '))
    },
    setTimeout: () => 0,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      if (fetchImpl) return fetchImpl(url, opts);
      return {
        ok: true,
        json: async () => ({ success: true, authenticated: true })
      };
    },
    globalThis: null,
    chrome: {
      permissions: {
        request(req) {
          permissionCalls.push(req);
          if (permissionsRequestImpl) return permissionsRequestImpl(req);
          return Promise.resolve(true);
        }
      },
      cookies: {
        async getAll(query) {
          cookieCalls.push(query);
          if (cookiesGetAllImpl) return cookiesGetAllImpl(query);
          return [];
        }
      },
      tabs: { create() {} }
    }
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    `${popupCode}\n;globalThis.__testExports = { isStrictExternalWebDomain, EXTERNAL_WEB_PERMISSION_ORIGINS };`,
    ctx
  );
  if (domReadyHandler) domReadyHandler();

  return {
    exports: sandbox.__testExports,
    elements: {
      serviceEl,
      cookieNoticeEl,
      portEl,
      nonceEl,
      btnPairEl,
      missingActionsEl,
      btnOpenLoginEl,
      btnScanAgainEl,
      statusEl,
      diagContainerEl,
      diagTextEl,
      btnCopyDiagEl
    },
    permissionCalls,
    cookieCalls,
    fetchCalls,
    consoleLogs,
    statusCalls
  };
}

test('P0-A/B: manifest.json has exact optional_host_permissions and no wildcard spotify', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.ok(Array.isArray(manifest.optional_permissions));
  assert.ok(manifest.optional_permissions.includes('cookies'));
  assert.ok(!Array.isArray(manifest.permissions) || !manifest.permissions.includes('cookies'));
  assert.deepEqual(manifest.optional_host_permissions, [
    'http://127.0.0.1/*',
    'https://open.spotify.com/*',
    'https://accounts.spotify.com/*',
    'https://spotify.com/*'
  ]);
  const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
  assert.ok(!raw.includes('*.spotify.com'));
});

test('P0-C: isStrictExternalWebDomain accepts only exact 3 domains', () => {
  const { exports } = createPopupHarness();
  assert.equal(exports.isStrictExternalWebDomain('open.spotify.com'), true);
  assert.equal(exports.isStrictExternalWebDomain('accounts.spotify.com'), true);
  assert.equal(exports.isStrictExternalWebDomain('spotify.com'), true);
  assert.equal(exports.isStrictExternalWebDomain('.spotify.com'), true);
  assert.equal(exports.isStrictExternalWebDomain('evil.spotify.com'), false);
  assert.equal(exports.isStrictExternalWebDomain('spotify.com.evil.com'), false);
  assert.equal(exports.isStrictExternalWebDomain(''), false);
});

test('P0-C: permissions.request is called synchronously with EXTERNAL_WEB_PERMISSION_ORIGINS', async () => {
  const { exports, elements, permissionCalls } = createPopupHarness({
    cookiesGetAllImpl: async () => []
  });
  assert.deepEqual(JSON.parse(JSON.stringify(exports.EXTERNAL_WEB_PERMISSION_ORIGINS)), [
    'http://127.0.0.1/*',
    'https://open.spotify.com/*',
    'https://accounts.spotify.com/*',
    'https://spotify.com/*'
  ]);

  await elements.btnPairEl.click();
  assert.equal(permissionCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(permissionCalls[0])), {
    permissions: ['cookies'],
    origins: JSON.parse(JSON.stringify(exports.EXTERNAL_WEB_PERMISSION_ORIGINS))
  });
});

test('P0-C: queries sp_dc across 3 exact URLs, filters expired/insecure, prefers open.spotify.com', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const past = Math.floor(Date.now() / 1000) - 60;
  const { elements, cookieCalls, fetchCalls, consoleLogs } = createPopupHarness({
    cookiesGetAllImpl: async (query) => {
      if (query.partitionKey) return [];
      if (query.url === 'https://open.spotify.com/') {
        return [
          { name: 'sp_dc', value: 'expired-val', domain: 'open.spotify.com', path: '/', secure: true, httpOnly: true, expirationDate: past, hostOnly: true },
          { name: 'sp_dc', value: 'insecure-val', domain: 'open.spotify.com', path: '/', secure: false, httpOnly: true, expirationDate: future, hostOnly: true },
          { name: 'sp_dc', value: 'open-valid-secret', domain: 'open.spotify.com', path: '/', secure: true, httpOnly: true, expirationDate: future, hostOnly: true }
        ];
      }
      if (query.url === 'https://accounts.spotify.com/') {
        return [
          { name: 'sp_dc', value: 'accounts-valid-secret', domain: 'accounts.spotify.com', path: '/', secure: true, httpOnly: true, expirationDate: future, hostOnly: true }
        ];
      }
      if (query.url === 'https://spotify.com/') {
        return [
          { name: 'sp_dc', value: 'root-valid-secret', domain: '.spotify.com', path: '/', secure: true, httpOnly: true, expirationDate: future, hostOnly: false }
        ];
      }
      return [];
    }
  });

  await elements.btnPairEl.click();

  assert.equal(cookieCalls.length, 3);
  assert.deepEqual(
    cookieCalls.map(c => c.url),
    ['https://open.spotify.com/', 'https://accounts.spotify.com/', 'https://spotify.com/']
  );
  assert.ok(cookieCalls.every(c => c.name === 'sp_dc' && !c.partitionKey));

  assert.equal(fetchCalls.length, 1);
  const body = JSON.parse(fetchCalls[0].opts.body);
  assert.equal(body.target, 'EXTERNAL_WEB');
  assert.equal(body.cookies.length, 1);
  assert.deepEqual(body.cookies[0], {
    name: 'sp_dc',
    value: 'open-valid-secret',
    domain: 'open.spotify.com',
    path: '/',
    secure: true,
    httpOnly: true,
    expirationDate: future,
    hostOnly: true
  });

  const logsJoined = consoleLogs.join('\n');
  assert.ok(!logsJoined.includes('open-valid-secret'));
  assert.ok(!elements.statusEl.textContent.includes('open-valid-secret'));
});

test('P0-C: falls back to partitionKey only when unpartitioned returns none and handles unsupported partitionKey', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const { elements, cookieCalls, fetchCalls } = createPopupHarness({
    cookiesGetAllImpl: async (query) => {
      if (!query.partitionKey) return [];
      if (query.url === 'https://open.spotify.com/') {
        throw new Error('partitionKey is not supported');
      }
      if (query.url === 'https://accounts.spotify.com/') {
        return [
          { name: 'sp_dc', value: 'partitioned-secret', domain: 'accounts.spotify.com', path: '/', secure: true, httpOnly: true, expirationDate: future, hostOnly: true }
        ];
      }
      return [];
    }
  });

  await elements.btnPairEl.click();

  assert.equal(cookieCalls.length, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(cookieCalls.slice(3).map(c => c.partitionKey))), [
    { topLevelSite: 'https://spotify.com' },
    { topLevelSite: 'https://spotify.com' },
    { topLevelSite: 'https://spotify.com' }
  ]);
  assert.equal(fetchCalls.length, 1);
  const body = JSON.parse(fetchCalls[0].opts.body);
  assert.equal(body.cookies[0].value, 'partitioned-secret');
  assert.equal(body.cookies[0].domain, 'accounts.spotify.com');
});
