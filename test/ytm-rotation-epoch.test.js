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
    assert.ok(updatedCookie.includes('YSC=abc123'), 'Host-only YouTube cookie should be absorbed');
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

    // Single 401 -> does not sign out
    const r401a = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: false, status: 401, headers: { getSetCookie: () => [] } })
    });
    assert.equal(r401a.ok, false);
    assert.equal(r401a.transient, true);
    assert.equal(mgr.getAccounts().length, 1);

    // Second consecutive 401 -> verified revocation, signs out
    const r401b = await mgr.rotateSession({
      force: true,
      fetchImpl: async () => ({ ok: false, status: 401, headers: { getSetCookie: () => [] } })
    });
    assert.equal(r401b.ok, false);
    assert.equal(r401b.revoked, true);
    assert.equal(r401b.signedOut, true);
    assert.equal(mgr.getAccounts().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
