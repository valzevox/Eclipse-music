const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const YtmAuthManager = require('../src/server/ytm-auth');
const { YtmLibraryService } = require('../src/server/ytm-library-service');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-rot-epoch-'));
}

function makeCookie(sapisid = 'test_sapisid_val', extra = '') {
  return `SAPISID=${sapisid}; SID=sid_val; SSID=ssid_val${extra ? `; ${extra}` : ''}`;
}

function makeManager(dir, accounts = []) {
  const mgr = new YtmAuthManager(dir, {
    read: () => crypto.randomBytes(32),
    write: () => true
  }, { isPackaged: false });
  mgr.accounts = accounts.map(a => ({ ...a }));
  mgr.saveAccounts = async () => true;
  return mgr;
}

test('1. 60s throttle & single-flight dedup', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);

    let fetchCalls = 0;
    let resolveFetch;
    const pendingFetch = new Promise(r => { resolveFetch = r; });

    const fetchImpl = async () => {
      fetchCalls += 1;
      await pendingFetch;
      return {
        ok: true,
        status: 200,
        headers: { getSetCookie: () => [] }
      };
    };

    const p1 = mgr.rotateSession({ fetchImpl });
    const p2 = mgr.rotateSession({ fetchImpl });
    assert.equal(p1, p2, 'concurrent rotateSession calls should share single-flight promise');

    resolveFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(fetchCalls, 1);

    // Immediate second call should be throttled (60s)
    const r3 = await mgr.rotateSession({ fetchImpl });
    assert.equal(r3.ok, true);
    assert.equal(r3.throttled, true);
    assert.equal(fetchCalls, 1);

    // force: true bypasses throttle
    const r4 = await mgr.rotateSession({ fetchImpl, force: true });
    assert.equal(r4.ok, true);
    assert.equal(r4.throttled, undefined);
    assert.equal(fetchCalls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Set-Cookie absorption (YouTube-scoped updated, non-YouTube ignored)', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('old_sap'), isDefault: true, authUser: 0 }
    ]);

    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: {
        getSetCookie: () => [
          'SAPISID=new_yt_sap; Domain=.youtube.com; Path=/; Secure',
          'YSC=abc123; Path=/; HttpOnly',
          'SID=evil_google_sid; Domain=.google.com; Path=/; Secure',
          'NID=ignore_me; Domain=google.com; Path=/'
        ]
      }
    });

    const res = await mgr.rotateSession({ fetchImpl, force: true });
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);

    const updatedCookie = mgr.getDefaultAccount().cookie;
    assert.ok(updatedCookie.includes('SAPISID=new_yt_sap'), 'YouTube-scoped SAPISID should be updated');
    assert.ok(!updatedCookie.includes('YSC=abc123'), 'Host-only cookie without YouTube-wide Domain must be rejected');
    assert.ok(updatedCookie.includes('SID=sid_val'), 'Original SID should be preserved');
    assert.ok(!updatedCookie.includes('evil_google_sid'), '.google.com cookie must be ignored');
    assert.ok(!updatedCookie.includes('ignore_me'), 'google.com cookie must be ignored');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Epoch increments on sign-in, sign-out, account switch, Brand Channel change', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, []);
    assert.equal(mgr.getEpoch(), 1);

    // Stub verifySessionWithAccountSwitcher for addAccountFromCookie
    mgr.verifySessionWithAccountSwitcher = async (_cookie, _authUser, selectedAccountId = null) => ({
      name: selectedAccountId ? 'Brand Channel' : 'Main Account',
      handle: '@user',
      avatarUrl: '',
      pageId: selectedAccountId || null,
      identityType: selectedAccountId ? 'brand_channel' : 'google_account',
      authUser: 0
    });

    await mgr.addAccountFromCookie(makeCookie('sap1'));
    assert.equal(mgr.getEpoch(), 2, 'epoch increments on sign-in');

    await mgr.addAccountFromCookie(makeCookie('sap2'), { selectedAccountId: 'brand_123' });
    assert.equal(mgr.getEpoch(), 3, 'epoch increments on Brand Channel add/change');

    const accs = mgr.getAccounts();
    assert.equal(accs.length, 2);
    const switched = mgr.switchAccount(accs[0].id);
    assert.ok(switched);
    assert.equal(mgr.getEpoch(), 4, 'epoch increments on account switch');

    const removed = mgr.removeAccount(accs[0].id);
    assert.equal(removed, true);
    assert.equal(mgr.getEpoch(), 5, 'epoch increments on removeAccount');

    await mgr.clearAllAccounts();
    assert.equal(mgr.getEpoch(), 6, 'epoch increments on clearAllAccounts (sign-out)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Account switch during pending rotation -> stale rotation discarded, new account untouched', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 },
      { id: 'acc2', name: 'User 2', cookie: makeCookie('sap2'), isDefault: false, authUser: 1 }
    ]);

    let resolveFetch;
    const pendingFetch = new Promise(r => { resolveFetch = r; });

    const fetchImpl = async () => {
      await pendingFetch;
      return {
        ok: true,
        status: 200,
        headers: {
          getSetCookie: () => ['SAPISID=stale_sap1; Domain=.youtube.com; Path=/']
        }
      };
    };

    const rotPromise = mgr.rotateSession({ fetchImpl, force: true });
    mgr.switchAccount('acc2');
    resolveFetch();

    const res = await rotPromise;
    assert.equal(res.ok, false);
    assert.equal(res.stale, true);
    assert.ok(mgr.accounts.find(a => a.id === 'acc1').cookie.includes('SAPISID=sap1'), 'acc1 cookie untouched');
    assert.ok(mgr.accounts.find(a => a.id === 'acc2').cookie.includes('SAPISID=sap2'), 'acc2 cookie untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Account switch during pending library request -> stale response discarded', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 },
      { id: 'acc2', name: 'User 2', cookie: makeCookie('sap2'), isDefault: false, authUser: 1 }
    ]);

    let resolveFetch;
    const pendingFetch = new Promise(r => { resolveFetch = r; });

    const libService = new YtmLibraryService(mgr, {
      fetchImpl: async () => {
        await pendingFetch;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ contents: {} })
        };
      }
    });

    const libPromise = libService.fetchFullLibrary({ doPlaylists: false, doAlbums: false });
    mgr.switchAccount('acc2');
    resolveFetch();

    const res = await libPromise;
    assert.equal(res.success, false);
    assert.equal(res.stale, true);
    assert.equal(res.errorCode, 'AUTH_EPOCH_CHANGED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6. Single 401/429/network failure does NOT sign out; verified revocation signs out', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);

    // Network error -> does not sign out
    const rNet = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => { throw new Error('ECONNRESET'); }
    });
    assert.equal(rNet.ok, false);
    assert.equal(rNet.transient, true);
    assert.equal(mgr.getAccounts().length, 1);

    // 429 -> does not sign out
    const r429 = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: false, status: 429, headers: { getSetCookie: () => [] } })
    });
    assert.equal(r429.ok, false);
    assert.equal(r429.transient, true);
    assert.equal(mgr.getAccounts().length, 1);

    let now = 100000;
    mgr._clock = () => now;
    const checkSessionImpl = async () => ({ signedIn: false, notSignedIn: true });

    // Single 401 -> does not sign out
    const r401a = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: false, status: 401, headers: { getSetCookie: () => [] } }),
      checkSessionImpl
    });
    assert.equal(r401a.ok, false);
    assert.equal(r401a.transient, true);
    assert.equal(mgr.getAccounts().length, 1);

    // Second consecutive 401 after >= 60s -> verified revocation, signs out
    now += 60000;
    const r401b = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: false, status: 401, headers: { getSetCookie: () => [] } }),
      checkSessionImpl
    });
    assert.equal(r401b.ok, false);
    assert.equal(r401b.revoked, true);
    assert.equal(r401b.signedOut, true);
    assert.equal(mgr.getAccounts().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- P2.1 Real Cookie Rotation Protocol & Epoch Hardening Tests A-K ---

test('A: RotateCookies endpoint, method, headers, body', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);
    let capturedUrl = null;
    let capturedInit = null;
    const fetchImpl = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return { ok: true, status: 200, headers: { getSetCookie: () => [] } };
    };
    const res = await mgr.rotateSession({ fetchImpl, force: true });
    assert.equal(res.ok, true);
    assert.equal(capturedUrl, 'https://accounts.youtube.com/RotateCookies');
    assert.equal(capturedInit.method, 'POST');
    assert.equal(capturedInit.headers['Origin'], 'https://accounts.youtube.com');
    assert.equal(capturedInit.headers['Content-Type'], 'application/json');
    assert.ok(capturedInit.headers['Cookie'].includes('SAPISID=sap1'));
    assert.ok(capturedInit.headers['User-Agent']);
    assert.equal(capturedInit.headers['Authorization'], undefined, 'Must NOT send SAPISIDHASH Authorization header');
    assert.equal(capturedInit.body, '[000,"-0000000000000000000"]');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B: YouTube-wide Set-Cookie only (host-only, .google.com, expired, Max-Age=0 rejected)', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('old_sap'), isDefault: true, authUser: 0 }
    ]);
    mgr._clock = () => 1700000000000;
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: {
        getSetCookie: () => [
          'SAPISID=new_sap; Domain=.youtube.com; Path=/; Secure',
          'HSID=hsid_new; Domain=youtube.com; Path=/',
          'HOSTONLY=bad; Path=/',
          'ACCT=bad; Domain=accounts.youtube.com; Path=/',
          'GOOG=bad; Domain=.google.com; Path=/',
          'EMPTY=; Domain=.youtube.com; Path=/',
          'ZERO=bad; Domain=.youtube.com; Max-Age=0',
          'EXP=bad; Domain=.youtube.com; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
        ]
      }
    });
    const res = await mgr.rotateSession({ fetchImpl, force: true });
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    const c = mgr.getDefaultAccount().cookie;
    assert.ok(c.includes('SAPISID=new_sap'));
    assert.ok(c.includes('HSID=hsid_new'));
    assert.ok(!c.includes('HOSTONLY='));
    assert.ok(!c.includes('ACCT='));
    assert.ok(!c.includes('GOOG='));
    assert.ok(!c.includes('EMPTY='));
    assert.ok(!c.includes('ZERO='));
    assert.ok(!c.includes('EXP='));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C: Rotation updates & persists cookie; persistence failure returns persisted: false', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('old_sap'), isDefault: true, authUser: 0 }
    ]);
    mgr.saveAccounts = async () => false;
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { getSetCookie: () => ['SAPISID=ram_only_sap; Domain=.youtube.com; Path=/'] }
    });
    const res = await mgr.rotateSession({ fetchImpl, force: true });
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.persisted, false);
    assert.ok(mgr.getDefaultAccount().cookie.includes('SAPISID=ram_only_sap'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D: Timer started once on startServer() and stopped on stopServer()', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, []);
    const t1 = mgr.startRotationTimer(60000);
    const t2 = mgr.startRotationTimer(60000);
    assert.equal(t1, t2, 'Single timer per YtmAuthManager');
    mgr.stopRotationTimer();
    assert.equal(mgr._rotationTimer, null);

    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('ytmAuth.startRotationTimer()'), 'server.js must start rotation timer in startServer');
    assert.ok(serverSrc.includes('ytmAuth.stopRotationTimer()'), 'server.js must stop rotation timer in stopServer');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E: 401 triggers verification only, no immediate sign-out', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);
    let checkCalls = 0;
    const res = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: false, status: 401, headers: { getSetCookie: () => [] } }),
      checkSessionImpl: async () => { checkCalls++; return { signedIn: false, notSignedIn: true }; }
    });
    assert.equal(checkCalls, 1);
    assert.equal(res.signedOut, undefined);
    assert.equal(mgr.getAccounts().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F: Two NotSignedIn < 60s apart do NOT sign out; >= 60s apart DO sign out', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);
    let now = 1000000;
    mgr._clock = () => now;
    const checkSessionImpl = async () => ({ signedIn: false, notSignedIn: true });
    const fetchImpl = async () => ({ ok: false, status: 401, headers: { getSetCookie: () => [] } });

    await mgr.rotateSession({ force: true, fetchImpl, checkSessionImpl });
    assert.equal(mgr.getAccounts().length, 1);

    now += 30000; // < 60s
    await mgr.rotateSession({ force: true, fetchImpl, checkSessionImpl });
    assert.equal(mgr.getAccounts().length, 1, 'Must not sign out when < 60s apart');

    now += 30000; // >= 60s from first
    const r3 = await mgr.rotateSession({ force: true, fetchImpl, checkSessionImpl });
    assert.equal(r3.signedOut, true);
    assert.equal(mgr.getAccounts().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('G: 403, 429, network failure, consent, unusual traffic do NOT sign out', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);
    let now = 1000000;
    mgr._clock = () => now;
    for (const status of [403, 429, 503]) {
      const r = await mgr.rotateSession({
        force: true,
        fetchImpl: async () => ({ ok: false, status, headers: { getSetCookie: () => [] } })
      });
      assert.equal(r.signedOut, undefined);
      assert.equal(mgr.getAccounts().length, 1);
      now += 70000;
    }
    const rNet = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => { throw new Error('ETIMEDOUT'); }
    });
    assert.equal(rNet.signedOut, undefined);
    assert.equal(mgr.getAccounts().length, 1);

    // 401 followed by transient/consent/unusual-traffic checkSessionImpl -> no sign-out
    const rConsent = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: false, status: 401, headers: { getSetCookie: () => [] } }),
      checkSessionImpl: async () => ({ signedIn: null, transient: true })
    });
    assert.equal(rConsent.signedOut, undefined);
    assert.equal(mgr.getAccounts().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H: Account switch during pending rotation -> new account rotates independently', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 },
      { id: 'acc2', name: 'User 2', cookie: makeCookie('sap2'), isDefault: false, authUser: 1 }
    ]);
    let resolveA;
    const pA = mgr.rotateSession({
      force: true,
      fetchImpl: () => new Promise(r => { resolveA = () => r({ ok: true, status: 200, headers: { getSetCookie: () => ['SAPISID=stale_a; Domain=.youtube.com'] } }); })
    });

    mgr.switchAccount('acc2');
    const pB = mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: true, status: 200, headers: { getSetCookie: () => ['SAPISID=fresh_b; Domain=.youtube.com'] } })
    });
    assert.notEqual(pA, pB, 'Account switch must not reuse acc1 inflight promise');

    resolveA();
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA.stale, true);
    assert.equal(resB.ok, true);
    assert.ok(mgr.accounts.find(a => a.id === 'acc2').cookie.includes('SAPISID=fresh_b'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('I: Brand Channel change during pending library request -> stale data rejected', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      {
        id: 'acc1',
        name: 'User 1',
        cookie: makeCookie('sap1'),
        isDefault: true,
        authUser: 0,
        candidates: [{ pageId: 'bc1', name: 'Brand 1', authUser: 1 }]
      }
    ]);
    const lib = new YtmLibraryService(mgr);
    lib._postBrowse = async () => {
      mgr.epoch += 1; // Simulate Brand Channel change mid-flight
      return { contents: {} };
    };
    const res = await lib.fetchFullLibrary();
    assert.equal(res.success, false);
    assert.equal(res.stale, true);
    assert.equal(res.errorCode, 'AUTH_EPOCH_CHANGED');
    assert.equal(res.httpStatus, 409);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('J: /api/ytm/album-tracks returns 409 AUTH_EPOCH_CHANGED on epoch change', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);
    const lib = new YtmLibraryService(mgr);
    lib._postBrowse = async () => {
      mgr.epoch += 1;
      return { contents: {} };
    };
    const res = await lib.fetchTracksPaginated('MPREb_test');
    assert.equal(res.success, false);
    assert.equal(res.stale, true);
    assert.equal(res.errorCode, 'AUTH_EPOCH_CHANGED');
    assert.equal(res.httpStatus, 409);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K: Sign-in/account update while saveAccounts() pending invalidates old requests immediately', async () => {
  const dir = createTempDir();
  try {
    const mgr = makeManager(dir, [
      { id: 'acc1', name: 'User 1', cookie: makeCookie('sap1'), isDefault: true, authUser: 0 }
    ]);
    mgr.verifySessionWithAccountSwitcher = async () => ({
      id: 'UC_NEW',
      name: 'New User',
      handle: '@new',
      avatarUrl: '',
      pageId: 'page_new',
      authUser: 0
    });
    let resolveSave;
    mgr.saveAccounts = () => new Promise(r => { resolveSave = () => r(true); });

    const epochBefore = mgr.getEpoch();
    const addPromise = mgr.addAccountFromCookie(makeCookie('sap_new'));
    // Wait a microtask for verifySessionWithAccountSwitcher to resolve
    await new Promise(r => setTimeout(r, 10));
    assert.ok(mgr.getEpoch() > epochBefore, 'Epoch must increment before saveAccounts() resolves');
    resolveSave();
    await addPromise;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
