// d:\Eclipse\eclipse-pc\test\ytm-sapisid-auth.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseCookieHeader,
  buildSapisidAuthorization,
  buildSapisidAuthorizationHeader,
} = require('../src/server/ytm-sapisid-auth');
const YtmAuthManager = require('../src/server/ytm-auth');
const { buildActiveAccountHeaders } = require('../src/server/ytm-library-service');
const { WEB_REMIX_CLIENT } = require('../src/server/ytm-client-config');

function expectedDigest(ts, value, origin) {
  const hash = crypto.createHash('sha1').update(`${ts} ${value} ${origin}`).digest('hex');
  return `${ts}_${hash}`;
}

test('single SAPISID -> SAPISIDHASH', () => {
  const ts = 1700000000;
  const origin = 'https://music.youtube.com';
  const res = buildSapisidAuthorization('SAPISID=abc123', { origin, timestamp: ts });
  assert.equal(res.authenticated, true);
  assert.deepEqual(res.schemes, ['SAPISIDHASH']);
  assert.equal(res.authorization, `SAPISIDHASH ${expectedDigest(ts, 'abc123', origin)}`);
});

test('single __Secure-1PAPISID -> SAPISID1PHASH', () => {
  const ts = 1700000001;
  const origin = 'https://music.youtube.com';
  const res = buildSapisidAuthorization('__Secure-1PAPISID=oneP', { origin, timestamp: ts });
  assert.equal(res.authenticated, true);
  assert.deepEqual(res.schemes, ['SAPISID1PHASH']);
  assert.equal(res.authorization, `SAPISID1PHASH ${expectedDigest(ts, 'oneP', origin)}`);
});

test('single __Secure-3PAPISID -> SAPISID3PHASH', () => {
  const ts = 1700000002;
  const origin = 'https://music.youtube.com';
  const res = buildSapisidAuthorization('__Secure-3PAPISID=threeP', { origin, timestamp: ts });
  assert.equal(res.authenticated, true);
  assert.deepEqual(res.schemes, ['SAPISID3PHASH']);
  assert.equal(res.authorization, `SAPISID3PHASH ${expectedDigest(ts, 'threeP', origin)}`);
});

test('all 3 cookies together -> single Authorization header in deterministic order', () => {
  const ts = 1700000003;
  const origin = 'https://music.youtube.com';
  const cookie = '__Secure-3PAPISID=v3; __Secure-1PAPISID=v1; SAPISID=v0';
  const res = buildSapisidAuthorization(cookie, { origin, timestamp: ts });
  assert.equal(res.authenticated, true);
  assert.deepEqual(res.schemes, ['SAPISIDHASH', 'SAPISID1PHASH', 'SAPISID3PHASH']);
  assert.equal(
    res.authorization,
    [
      `SAPISIDHASH ${expectedDigest(ts, 'v0', origin)}`,
      `SAPISID1PHASH ${expectedDigest(ts, 'v1', origin)}`,
      `SAPISID3PHASH ${expectedDigest(ts, 'v3', origin)}`,
    ].join(' ')
  );
});

test('missing or empty cookie -> unauthenticated, no Authorization', () => {
  for (const input of ['', '   ', null, undefined, 'SID=foo; HSID=bar']) {
    const res = buildSapisidAuthorization(input, { timestamp: 1700000004 });
    assert.equal(res.authenticated, false);
    assert.equal(res.authorization, null);
    assert.deepEqual(res.schemes, []);
    assert.equal(buildSapisidAuthorizationHeader(input), null);
  }
});

test('cookie with whitespace, multiple = in values, and unrelated cookies', () => {
  const cookie = '  PREF=tz=America.New_York&f6=400 ;  SAPISID = val=with==equals ; VISITOR_INFO1_LIVE=xyz=123 ; __Secure-3PAPISID=t==3  ';
  const parsed = parseCookieHeader(cookie);
  assert.equal(parsed.SAPISID, 'val=with==equals');
  assert.equal(parsed['__Secure-3PAPISID'], 't==3');
  assert.equal(parsed.PREF, 'tz=America.New_York&f6=400');

  const ts = 1700000005;
  const origin = 'https://music.youtube.com';
  const header = buildSapisidAuthorizationHeader(cookie, { origin, timestamp: ts });
  assert.equal(
    header,
    `SAPISIDHASH ${expectedDigest(ts, 'val=with==equals', origin)} SAPISID3PHASH ${expectedDigest(ts, 't==3', origin)}`
  );
});

test('exact timestamp & SHA-1 verification with controlled timestamp', () => {
  const ts = 1609459200;
  const origin = 'https://music.youtube.com';
  const header = buildSapisidAuthorizationHeader('SAPISID=test_token', { origin, timestamp: ts });
  assert.equal(header, `SAPISIDHASH 1609459200_${crypto.createHash('sha1').update('1609459200 test_token https://music.youtube.com').digest('hex')}`);
});

test('origin affects hash', () => {
  const ts = 1700000006;
  const h1 = buildSapisidAuthorizationHeader('SAPISID=same', { origin: 'https://music.youtube.com', timestamp: ts });
  const h2 = buildSapisidAuthorizationHeader('SAPISID=same', { origin: 'https://www.youtube.com', timestamp: ts });
  assert.notEqual(h1, h2);
});

test('Brand Channel preserves authUser & pageId in buildActiveAccountHeaders and _buildSapisidHeaders', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-sapisid-'));
  try {
    const authMgr = new YtmAuthManager(tmpDir);
    authMgr.getDefaultAccount = () => ({
      cookie: 'SAPISID=s1; __Secure-3PAPISID=s3',
      authUser: 2,
      pageId: '109876543210',
    });

    const mgrHeaders = authMgr._buildSapisidHeaders('SAPISID=s1; __Secure-3PAPISID=s3');
    assert.equal(mgrHeaders['X-Goog-AuthUser'], '2');
    assert.equal(mgrHeaders['X-Goog-PageId'], '109876543210');
    assert.ok(mgrHeaders.Authorization.includes('SAPISIDHASH '));
    assert.ok(mgrHeaders.Authorization.includes('SAPISID3PHASH '));

    const libHeaders = buildActiveAccountHeaders({
      cookie: 'SAPISID=s1; __Secure-1PAPISID=s1p; __Secure-3PAPISID=s3',
      authUser: 3,
      pageId: '9988776655',
    });
    assert.equal(libHeaders['X-Goog-AuthUser'], '3');
    assert.equal(libHeaders['X-Goog-PageId'], '9988776655');
    assert.ok(libHeaders.Authorization.includes('SAPISIDHASH '));
    assert.ok(libHeaders.Authorization.includes('SAPISID1PHASH '));
    assert.ok(libHeaders.Authorization.includes('SAPISID3PHASH '));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Origin, Referer, X-Origin, WEB_REMIX headers preserved in buildActiveAccountHeaders', () => {
  const headers = buildActiveAccountHeaders({
    cookie: 'SAPISID=abc',
    authUser: 0,
  });
  assert.equal(headers.Origin, WEB_REMIX_CLIENT.origin);
  assert.equal(headers.Referer, WEB_REMIX_CLIENT.referer);
  assert.equal(headers['X-Origin'], WEB_REMIX_CLIENT.origin);
  assert.equal(headers['X-YouTube-Client-Name'], WEB_REMIX_CLIENT.xYouTubeClientName);
  assert.equal(headers['X-YouTube-Client-Version'], WEB_REMIX_CLIENT.clientVersion);
  assert.equal(headers['User-Agent'], WEB_REMIX_CLIENT.defaultUserAgent);
});

test('integration: all 3 production call sites reference shared ytm-sapisid-auth helper', () => {
  const files = [
    path.join(__dirname, '../src/server/ytm-auth.js'),
    path.join(__dirname, '../src/server/ytm-library-service.js'),
    path.join(__dirname, '../src/server/server.js'),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(src.includes("require('./ytm-sapisid-auth')"), `${path.basename(file)} must import ./ytm-sapisid-auth`);
    assert.ok(src.includes('buildSapisidAuthorizationHeader('), `${path.basename(file)} must call buildSapisidAuthorizationHeader`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-sapisid-int-'));
  try {
    const authMgr = new YtmAuthManager(tmpDir);
    const single = authMgr.generateSapisidHash('my_sapisid');
    assert.match(single, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- P1.1 Real Browser Login Flow Tests A-E ---
const { BrowserCookieRecord, extractSapisidCredential } = require('../src/main/browser-login/browser-cookie-record');
const { validateBackendSapisidCredential } = require('../src/server/server');

function makeSwitcherPayload({ name = 'Test User', handle = '@test', pageId = null, authUser = 0 } = {}) {
  return JSON.stringify({
    code: 'SUCCESS',
    data: {
      contents: [{
        accountSectionListRenderer: {
          contents: [{
            accountItemSectionRenderer: {
              contents: [{
                accountItemRenderer: {
                  accountName: { simpleText: name },
                  channelHandle: { simpleText: handle },
                  isSelected: true,
                  serviceEndpoint: {
                    selectActiveIdentityEndpoint: {
                      supportedTokens: [
                        ...(pageId ? [{ pageIdToken: { pageId } }] : []),
                        { accountSigninStatusToken: { signinStatus: 'SIGNED_IN' } },
                        { offlineCacheKeyToken: { clientCacheKey: 'uc123' } },
                      ],
                      nextNavigationEndpoint: {
                        urlEndpoint: { url: `/?authuser=${authUser}` }
                      }
                    }
                  }
                }
              }]
            }
          }]
        }
      }]
    }
  });
}

test('Test A (3P Browser Login): __Secure-3PAPISID -> SAPISID3PHASH + fingerprint & Cookie preserved', async () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const rec = new BrowserCookieRecord({
    name: '__Secure-3PAPISID',
    value: 'threeP_secret_val',
    domain: '.youtube.com',
    path: '/',
    secure: true,
    httpOnly: false,
    expiry: futureExp
  });
  const extracted = extractSapisidCredential([rec], 'music.youtube.com', '/getAccountSwitcherEndpoint');
  assert.ok(extracted);
  assert.equal(extracted.name, '__Secure-3PAPISID');
  assert.equal(extracted.scope, 'youtube');

  const validated = validateBackendSapisidCredential(extracted);
  assert.ok(validated);
  assert.equal(validated.name, '__Secure-3PAPISID');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p11-a-'));
  const origFetch = global.fetch;
  let capturedHeaders = null;
  global.fetch = async (_url, opts) => {
    capturedHeaders = opts.headers;
    return new Response(makeSwitcherPayload(), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const authMgr = new YtmAuthManager(tmpDir);
    const cookieStr = '__Secure-3PAPISID=threeP_secret_val; SID=sid_val';
    const res = await authMgr.verifySessionWithAccountSwitcher(cookieStr, validated);
    assert.ok(res.name);
    assert.match(capturedHeaders.Authorization, /^SAPISID3PHASH \d+_[0-9a-f]{40}$/);
    assert.equal(capturedHeaders.Cookie, cookieStr);
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Test B (1P Browser Login): __Secure-1PAPISID -> SAPISID1PHASH', async () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const rec = new BrowserCookieRecord({
    name: '__Secure-1PAPISID',
    value: 'oneP_secret_val',
    domain: 'music.youtube.com',
    path: '/',
    secure: true,
    httpOnly: false,
    expiry: futureExp
  });
  const extracted = extractSapisidCredential([rec], 'music.youtube.com', '/getAccountSwitcherEndpoint');
  assert.ok(extracted);
  assert.equal(extracted.name, '__Secure-1PAPISID');

  const validated = validateBackendSapisidCredential(extracted);
  assert.ok(validated);
  assert.equal(validated.name, '__Secure-1PAPISID');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p11-b-'));
  const origFetch = global.fetch;
  let capturedHeaders = null;
  global.fetch = async (_url, opts) => {
    capturedHeaders = opts.headers;
    return new Response(makeSwitcherPayload(), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const authMgr = new YtmAuthManager(tmpDir);
    const cookieStr = '__Secure-1PAPISID=oneP_secret_val; SID=sid_val';
    const res = await authMgr.verifySessionWithAccountSwitcher(cookieStr, validated);
    assert.ok(res.name);
    assert.match(capturedHeaders.Authorization, /^SAPISID1PHASH \d+_[0-9a-f]{40}$/);
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Test C (Standard SAPISID regression): SAPISID still sends SAPISIDHASH', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p11-c-'));
  const origFetch = global.fetch;
  let capturedHeaders = null;
  global.fetch = async (_url, opts) => {
    capturedHeaders = opts.headers;
    return new Response(makeSwitcherPayload(), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const authMgr = new YtmAuthManager(tmpDir);
    const cookieStr = 'SAPISID=std_secret_val; SID=sid_val';
    await authMgr.verifySessionWithAccountSwitcher(cookieStr, 'std_secret_val');
    assert.match(capturedHeaders.Authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Test D (Security rejection): Google-scoped, insecure, wrong path, expired rejected; no secret leaks', () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 100;

  const badCases = [
    { name: '__Secure-1PAPISID', value: 'v', domain: '.google.com', path: '/', secure: true, expiry: futureExp },
    { name: '__Secure-3PAPISID', value: 'v', domain: 'accounts.google.com', path: '/', secure: true, expiry: futureExp },
    { name: 'SAPISID', value: 'v', domain: '.google.com', path: '/', secure: true, expiry: futureExp },
    { name: '__Secure-1PAPISID', value: 'v', domain: '.youtube.com', path: '/', secure: false, expiry: futureExp },
    { name: '__Secure-1PAPISID', value: 'v', domain: '.youtube.com', path: '/other', secure: true, expiry: futureExp },
    { name: '__Secure-1PAPISID', value: 'v', domain: '.youtube.com', path: '/', secure: true, expiry: pastExp },
  ];

  for (const c of badCases) {
    const rec = new BrowserCookieRecord(c);
    assert.equal(extractSapisidCredential([rec], 'music.youtube.com', '/getAccountSwitcherEndpoint'), null);
    if (c.path === '/') {
      assert.equal(validateBackendSapisidCredential(c), null);
    }
  }
  assert.equal(validateBackendSapisidCredential({ name: '__Secure-1PAPISID', value: 'v', domain: '.youtube.com', path: 'bad', secure: true, expiry: futureExp }), null);
});

test('Test E (Brand Channel): authUser and pageId preserved in Account Switcher headers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-p11-e-'));
  const origFetch = global.fetch;
  let capturedHeaders = null;
  global.fetch = async (_url, opts) => {
    capturedHeaders = opts.headers;
    return new Response(makeSwitcherPayload({ pageId: '10987654321', authUser: 2 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const authMgr = new YtmAuthManager(tmpDir);
    await authMgr.verifySessionWithAccountSwitcher(
      '__Secure-1PAPISID=oneP_val; SID=sid_val',
      { name: '__Secure-1PAPISID', value: 'oneP_val', domain: '.youtube.com', scope: 'youtube' },
      { authUser: 2, pageId: '10987654321' }
    );
    assert.equal(capturedHeaders['X-Goog-AuthUser'], '2');
    assert.equal(capturedHeaders['X-Goog-PageId'], '10987654321');
    assert.match(capturedHeaders.Authorization, /^SAPISID1PHASH \d+_[0-9a-f]{40}$/);
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
