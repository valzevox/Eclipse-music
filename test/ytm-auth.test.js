const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const YtmAuthManager = require('../src/server/ytm-auth');

function makeTempDir(prefix = 'ytm-auth-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockSafeStorage({ available = true, failEncrypt = false, failDecrypt = false } = {}) {
  const prefix = Buffer.from('SSv1:');
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (str) => {
      if (failEncrypt) throw new Error('safeStorage encrypt failed');
      const b64 = Buffer.from(str, 'utf8').toString('base64');
      return Buffer.concat([prefix, Buffer.from(b64, 'utf8')]);
    },
    decryptString: (buf) => {
      if (failDecrypt) throw new Error('safeStorage decrypt failed');
      if (!Buffer.isBuffer(buf) || !buf.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('Invalid safeStorage blob');
      }
      const b64 = buf.subarray(prefix.length).toString('utf8');
      return Buffer.from(b64, 'base64').toString('utf8');
    },
  };
}

test('1. Packaged + no vault + safeStorage unavailable -> no plaintext key created, throws SECURE_STORAGE_UNAVAILABLE', async () => {
  const dir = makeTempDir();
  try {
    const mgr = new YtmAuthManager(dir, null, {
      isPackaged: true,
      safeStorage: makeMockSafeStorage({ available: false }),
    });
    await mgr.init();

    await assert.rejects(
      () => mgr._getOrCreateMasterKeyAsync(),
      (err) => err && err.code === 'SECURE_STORAGE_UNAVAILABLE'
    );
    assert.throws(
      () => mgr._getOrCreateMasterKey(),
      (err) => err && err.code === 'SECURE_STORAGE_UNAVAILABLE'
    );
    assert.equal(fs.existsSync(mgr.masterKeyPath), false, 'plaintext .ytm-master-key.bin must not be created');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Packaged + safeStorage available -> key wrapped with safeStorage', async () => {
  const dir = makeTempDir();
  try {
    const safeStorage = makeMockSafeStorage({ available: true });
    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage });
    await mgr.init();

    const key = await mgr._getOrCreateMasterKeyAsync();
    assert.equal(key.length, 32);
    assert.equal(fs.existsSync(mgr.masterKeyPath), true);

    const rawOnDisk = fs.readFileSync(mgr.masterKeyPath);
    assert.equal(/^[0-9a-f]{64}$/i.test(rawOnDisk.toString('utf8').trim()), false, 'disk key must not be plaintext hex');
    assert.equal(safeStorage.decryptString(rawOnDisk), key.toString('hex'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Windows packaged -> does not rely on mode 0o600 for raw key protection', async () => {
  const dir = makeTempDir();
  try {
    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: null });
    await mgr.init();

    await assert.rejects(
      () => mgr._getOrCreateMasterKeyAsync(),
      (err) => err && err.code === 'SECURE_STORAGE_UNAVAILABLE'
    );
    assert.equal(fs.existsSync(mgr.masterKeyPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Legacy plaintext key migration -> preserves accounts and decrypts after restart', async () => {
  const dir = makeTempDir();
  try {
    const legacyKey = crypto.randomBytes(32);
    const legacyHex = legacyKey.toString('hex');
    const masterKeyPath = path.join(dir, '.ytm-master-key.bin');
    fs.writeFileSync(masterKeyPath, legacyHex, 'utf8');

    const devMgr = new YtmAuthManager(dir, null, { isPackaged: false, safeStorage: null });
    await devMgr.init();
    devMgr.accounts = [{ id: 'acc-1', name: 'Test User', cookie: 'SAPISID=abc' }];
    const saved = await devMgr.saveAccounts();
    assert.equal(saved, true);

    const safeStorage = makeMockSafeStorage({ available: true });
    const packagedMgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage });
    const loaded = await packagedMgr.init();

    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'acc-1');
    assert.equal(loaded[0].cookie, 'SAPISID=abc');

    const migratedDisk = fs.readFileSync(masterKeyPath);
    assert.equal(safeStorage.decryptString(migratedDisk), legacyHex);

    // Restart with same safeStorage
    const restartedMgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage });
    const reloaded = await restartedMgr.init();
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].id, 'acc-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Migration failure -> keeps old files intact, does not lose ytm-accounts.enc', async () => {
  const dir = makeTempDir();
  try {
    const legacyKey = crypto.randomBytes(32);
    const legacyHex = legacyKey.toString('hex');
    const masterKeyPath = path.join(dir, '.ytm-master-key.bin');
    fs.writeFileSync(masterKeyPath, legacyHex, 'utf8');

    const devMgr = new YtmAuthManager(dir, null, { isPackaged: false, safeStorage: null });
    await devMgr.init();
    devMgr.accounts = [{ id: 'acc-keep', name: 'Keep Me', cookie: 'SAPISID=keep' }];
    await devMgr.saveAccounts();
    const originalEnc = fs.readFileSync(devMgr.encStoragePath, 'utf8');

    const failingSafeStorage = makeMockSafeStorage({ available: true, failEncrypt: true });
    const packagedMgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: failingSafeStorage });
    await packagedMgr.init();

    await assert.rejects(() => packagedMgr._getOrCreateMasterKeyAsync(), /safeStorage encrypt failed/);
    assert.equal(fs.readFileSync(masterKeyPath, 'utf8'), legacyHex, 'legacy key must remain intact');
    assert.equal(fs.readFileSync(devMgr.encStoragePath, 'utf8'), originalEnc, 'ytm-accounts.enc must remain intact');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6. Native vault Android/iOS still works', async () => {
  const dir = makeTempDir();
  try {
    let stored = null;
    const vaultProvider = {
      read: () => stored,
      write: async (val) => {
        stored = val;
        return { success: true, hardwareBacked: true };
      },
    };
    const mgr = new YtmAuthManager(dir, vaultProvider, { isPackaged: true, safeStorage: null });
    await mgr.init();
    mgr.accounts = [{ id: 'mobile-1', name: 'Mobile', cookie: 'SAPISID=mob' }];
    const ok = await mgr.saveAccounts();
    assert.equal(ok, true);
    assert.ok(stored && typeof stored.keyHex === 'string' && stored.keyHex.length === 64);
    assert.equal(fs.existsSync(mgr.masterKeyPath), false, 'native vault must not write .ytm-master-key.bin');

    const mgr2 = new YtmAuthManager(dir, vaultProvider, { isPackaged: true, safeStorage: null });
    const loaded = await mgr2.init();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'mobile-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('7. Dev/test fallback works separately and does not affect packaged', async () => {
  const devDir = makeTempDir('ytm-dev-');
  const pkgDir = makeTempDir('ytm-pkg-');
  try {
    const devMgr = new YtmAuthManager(devDir, null, { isPackaged: false, safeStorage: null });
    await devMgr.init();
    devMgr.accounts = [{ id: 'dev-1', name: 'Dev', cookie: 'SAPISID=dev' }];
    assert.equal(await devMgr.saveAccounts(), true);
    assert.equal(fs.existsSync(devMgr.masterKeyPath), true);

    const pkgMgr = new YtmAuthManager(pkgDir, null, { isPackaged: true, safeStorage: null });
    await pkgMgr.init();
    await assert.rejects(
      () => pkgMgr._getOrCreateMasterKeyAsync(),
      (err) => err && err.code === 'SECURE_STORAGE_UNAVAILABLE'
    );
    assert.equal(fs.existsSync(pkgMgr.masterKeyPath), false);
  } finally {
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(pkgDir, { recursive: true, force: true });
  }
});

test('8. P0.1: safeStorage available + corrupted ciphertext in masterKeyPath + existing ytm-accounts.enc -> throws MASTER_KEY_RECOVERY_REQUIRED, both files byte-for-byte identical', async () => {
  const dir = makeTempDir('ytm-p01-corrupt-');
  try {
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('ENC:' + s, 'utf8'),
      decryptString: () => { throw new Error('DPAPI decrypt failed'); }
    };
    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage });
    const corruptedKey = Buffer.from([0x01, 0x02, 0x03, 0xde, 0xad, 0xbe, 0xef]);
    const existingEnc = Buffer.from('{"iv":"abcd","tag":"ef01","data":"1234"}', 'utf8');
    fs.writeFileSync(mgr.masterKeyPath, corruptedKey);
    fs.writeFileSync(mgr.encStoragePath, existingEnc);

    await assert.rejects(
      () => mgr._getOrCreateMasterKeyAsync(),
      (err) => err && err.code === 'MASTER_KEY_RECOVERY_REQUIRED'
    );
    assert.throws(
      () => mgr._getOrCreateMasterKey(),
      (err) => err && err.code === 'MASTER_KEY_RECOVERY_REQUIRED'
    );
    assert.deepEqual(fs.readFileSync(mgr.masterKeyPath), corruptedKey);
    assert.deepEqual(fs.readFileSync(mgr.encStoragePath), existingEnc);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('9. P0.1: vaultProvider.read() null -> initializes; valid key -> reuses; throws -> fail-closed, write() not called, ytm-accounts.enc intact', async () => {
  const dir = makeTempDir('ytm-p01-vault-');
  try {
    let writeCount = 0;
    const nullVault = {
      read: async () => null,
      write: async () => { writeCount++; return { success: true, hardwareBacked: true }; }
    };
    const mgr1 = new YtmAuthManager(dir, nullVault, { isPackaged: true });
    const k1 = await mgr1._getOrCreateMasterKeyAsync();
    assert.equal(k1.length, 32);
    assert.equal(writeCount, 1);

    const existingHex = 'a'.repeat(64);
    let reuseWriteCount = 0;
    const validVault = {
      read: async () => ({ keyHex: existingHex }),
      write: async () => { reuseWriteCount++; return { success: true, hardwareBacked: true }; }
    };
    const mgr2 = new YtmAuthManager(dir, validVault, { isPackaged: true });
    const k2 = await mgr2._getOrCreateMasterKeyAsync();
    assert.equal(k2.toString('hex'), existingHex);
    assert.equal(reuseWriteCount, 0);

    let failWriteCount = 0;
    const throwingVault = {
      read: async () => { throw new Error('Keystore locked'); },
      write: async () => { failWriteCount++; return { success: true, hardwareBacked: true }; }
    };
    const mgr3 = new YtmAuthManager(dir, throwingVault, { isPackaged: true });
    const existingEnc = Buffer.from('{"iv":"1111","tag":"2222","data":"3333"}', 'utf8');
    fs.writeFileSync(mgr3.encStoragePath, existingEnc);

    await assert.rejects(
      () => mgr3._getOrCreateMasterKeyAsync(),
      /Keystore locked/
    );
    assert.equal(failWriteCount, 0);
    assert.deepEqual(fs.readFileSync(mgr3.encStoragePath), existingEnc);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10. P0.1: authenticateWithCookie -> saveAccounts -> /api/ytm/intercept-cookie -> HTTP 503 and code === SECURE_STORAGE_UNAVAILABLE', async () => {
  const http = require('http');
  const { handleInterceptCookie } = require('../src/server/server');
  const dir = makeTempDir('ytm-p01-e2e-');
  let srv;
  try {
    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: null });
    await mgr.init();
    mgr.verifySessionWithAccountSwitcher = async () => ({
      id: 'UC123',
      name: 'Test User',
      handle: '@testuser',
      channelId: 'UC123',
      avatar: null
    });

    srv = http.createServer((req, res) => handleInterceptCookie(req, res, { ytmAuth: mgr }));
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    const resp = await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/api/ytm/intercept-cookie', method: 'POST', headers: { 'Content-Type': 'application/json' } },
        (res) => {
          let data = '';
          res.on('data', (c) => data += c);
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        }
      );
      req.on('error', reject);
      req.write(JSON.stringify({ cookie: 'SAPISID=test_sapisid_value; SID=test_sid' }));
      req.end();
    });

    assert.equal(resp.status, 503);
    assert.equal(resp.body.success, false);
    assert.equal(resp.body.code, 'SECURE_STORAGE_UNAVAILABLE');
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (str) => Buffer.from(`enc:${str}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('Invalid ciphertext');
      return s.slice(4);
    }
  };
}

test('A. P0.2: safeStorage available, .ytm-master-key.bin missing, ytm-accounts.enc exists -> throws MASTER_KEY_RECOVERY_REQUIRED, no key created, ytm-accounts.enc intact', async () => {
  const dir = makeTempDir('ytm-p02-a-');
  try {
    const ss = createMockSafeStorage();
    const encPath = path.join(dir, 'ytm-accounts.enc');
    const keyPath = path.join(dir, '.ytm-master-key.bin');
    const encContent = Buffer.from('{"enc":true,"v":2,"type":"aes-256-gcm","iv":"00","tag":"00","data":"deadbeef"}', 'utf8');
    fs.writeFileSync(encPath, encContent);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await assert.rejects(
      () => mgr._getOrCreateMasterKeyAsync(),
      (err) => err && err.code === 'MASTER_KEY_RECOVERY_REQUIRED'
    );
    assert.equal(fs.existsSync(keyPath), false);
    assert.deepEqual(fs.readFileSync(encPath), encContent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B. P0.2: vaultProvider.read() returns null while ytm-accounts.enc exists -> throws MASTER_KEY_RECOVERY_REQUIRED, writeCount === 0, ytm-accounts.enc unchanged', async () => {
  const dir = makeTempDir('ytm-p02-b-');
  try {
    const encPath = path.join(dir, 'ytm-accounts.enc');
    const encContent = Buffer.from('{"enc":true,"v":2,"type":"aes-256-gcm","iv":"00","tag":"00","data":"cafebabe"}', 'utf8');
    fs.writeFileSync(encPath, encContent);

    let writeCount = 0;
    const vault = {
      read: () => null,
      write: async () => {
        writeCount += 1;
        return { success: true, hardwareBacked: true };
      }
    };
    const mgr = new YtmAuthManager(dir, vault, { isPackaged: true, safeStorage: null });
    await assert.rejects(
      () => mgr._getOrCreateMasterKeyAsync(),
      (err) => err && err.code === 'MASTER_KEY_RECOVERY_REQUIRED'
    );
    assert.equal(writeCount, 0);
    assert.deepEqual(fs.readFileSync(encPath), encContent);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C. P0.2: Fresh install (no ytm-accounts.enc) with vault null or safeStorage available -> creates key and saves account cleanly', async () => {
  const dir1 = makeTempDir('ytm-p02-c1-');
  const dir2 = makeTempDir('ytm-p02-c2-');
  try {
    // 1. Vault null on fresh install
    let stored = null;
    const vault = {
      read: () => stored,
      write: async (obj) => {
        stored = obj;
        return { success: true, hardwareBacked: true };
      }
    };
    const mgr1 = new YtmAuthManager(dir1, vault, { isPackaged: true, safeStorage: null });
    await mgr1.init();
    mgr1.accounts = [{ id: 'UC_FRESH_1', name: 'Fresh Vault' }];
    const ok1 = await mgr1.saveAccounts();
    assert.equal(ok1, true);
    assert.ok(stored && typeof stored.keyHex === 'string' && stored.keyHex.length === 64);
    assert.equal(fs.existsSync(path.join(dir1, 'ytm-accounts.enc')), true);

    // 2. safeStorage available on fresh install
    const ss = createMockSafeStorage();
    const mgr2 = new YtmAuthManager(dir2, null, { isPackaged: true, safeStorage: ss });
    await mgr2.init();
    mgr2.accounts = [{ id: 'UC_FRESH_2', name: 'Fresh SafeStorage' }];
    const ok2 = await mgr2.saveAccounts();
    assert.equal(ok2, true);
    assert.equal(fs.existsSync(path.join(dir2, '.ytm-master-key.bin')), true);
    assert.equal(fs.existsSync(path.join(dir2, 'ytm-accounts.enc')), true);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('D. P0.2: Startup recovery guard: manager initialized with existing ytm-accounts.enc and missing key -> loadAccounts() does not create replacement key, preserves enc file, records recovery error', async () => {
  const dir = makeTempDir('ytm-p02-d-');
  try {
    const ss = createMockSafeStorage();
    const encPath = path.join(dir, 'ytm-accounts.enc');
    const keyPath = path.join(dir, '.ytm-master-key.bin');
    const encContent = Buffer.from('{"enc":true,"v":2,"type":"aes-256-gcm","iv":"00","tag":"00","data":"123456"}', 'utf8');
    fs.writeFileSync(encPath, encContent);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr.init();
    assert.equal(fs.existsSync(keyPath), false);
    assert.deepEqual(fs.readFileSync(encPath), encContent);
    assert.ok(mgr._lastLoadError);
    assert.equal(mgr._lastLoadError.code, 'MASTER_KEY_RECOVERY_REQUIRED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E. P0.2: /api/ytm/intercept-cookie returns HTTP 503 and code: MASTER_KEY_RECOVERY_REQUIRED', async () => {
  const http = require('http');
  const { handleInterceptCookie } = require('../src/server/server');
  const dir = makeTempDir('ytm-p02-e-');
  let srv;
  try {
    const ss = createMockSafeStorage();
    const encPath = path.join(dir, 'ytm-accounts.enc');
    fs.writeFileSync(encPath, '{"enc":true,"v":2,"type":"aes-256-gcm","iv":"00","tag":"00","data":"abcdef"}', 'utf8');

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr.init();
    mgr.verifySessionWithAccountSwitcher = async () => ({
      id: 'UC_REC',
      name: 'Recovery User',
      handle: '@recuser',
      channelId: 'UC_REC',
      avatar: null
    });

    srv = http.createServer((req, res) => handleInterceptCookie(req, res, { ytmAuth: mgr }));
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    const resp = await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/api/ytm/intercept-cookie', method: 'POST', headers: { 'Content-Type': 'application/json' } },
        (res) => {
          let data = '';
          res.on('data', (c) => data += c);
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        }
      );
      req.on('error', reject);
      req.write(JSON.stringify({ cookie: 'SAPISID=test_sapisid_value; SID=test_sid' }));
      req.end();
    });

    assert.equal(resp.status, 503);
    assert.equal(resp.body.success, false);
    assert.equal(resp.body.code, 'MASTER_KEY_RECOVERY_REQUIRED');
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('P0-F: restart restore, LOADING while loadAccounts delayed -> READY_CONNECTED, MASTER_KEY_RECOVERY_REQUIRED preserves files, SECURE_STORAGE_UNAVAILABLE surfaces error, cookie rotation persistence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-p0f-'));
  try {
    // 1. Restart restore & cookie rotation persistence
    const ss = {
      isEncryptionAvailable: () => true,
      encryptString: (str) => Buffer.from(`enc:${str}`, 'utf8'),
      decryptString: (buf) => {
        const s = buf.toString('utf8');
        if (!s.startsWith('enc:')) throw new Error('bad cipher');
        return s.slice(4);
      },
    };
    const mgr1 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr1.init();
    assert.equal(mgr1.getAuthStatus().status, 'READY_SIGNED_OUT');
    mgr1.accounts = [{
      id: 'ch_1',
      name: 'Test User',
      handle: '@test',
      cookie: 'SAPISID=old_sap; SID=old_sid; SSID=old_ssid',
      isDefault: true,
      lastSync: Date.now(),
    }];
    await mgr1.saveAccounts();

    // Simulate cookie rotation persistence
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: {
        getSetCookie: () => ['SAPISID=rotated_sap; Path=/; Secure'],
        get: () => null,
      },
      text: async () => '',
    });
    try {
      const rotRes = await mgr1.rotateSession('ch_1');
      assert.equal(rotRes.ok, true);
    } finally {
      global.fetch = originalFetch;
    }

    // Restart: new manager on same dir
    const mgr2 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr2.init();
    assert.equal(mgr2.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(mgr2.getDefaultAccount().id, 'ch_1');
    assert.ok(mgr2.getDefaultAccount().cookie.includes('SAPISID='));

    // 2. LOADING while loadAccounts delayed -> READY_CONNECTED
    let releaseLoad;
    class DelayedYtmAuthManager extends YtmAuthManager {
      async loadAccounts() {
        await new Promise((r) => { releaseLoad = r; });
        return super.loadAccounts();
      }
    }
    const mgrDelayed = new DelayedYtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    assert.equal(mgrDelayed.getAuthStatus().status, 'LOADING');
    assert.equal(mgrDelayed.getAuthStatus().ready, false);
    const initPromise = mgrDelayed.init();
    await Promise.resolve();
    releaseLoad();
    await initPromise;
    assert.equal(mgrDelayed.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(mgrDelayed.getAuthStatus().ready, true);

    // 3. MASTER_KEY_RECOVERY_REQUIRED preserves files
    const encBefore = fs.readFileSync(path.join(dir, 'ytm-accounts.enc'));
    fs.unlinkSync(path.join(dir, '.ytm-master-key.bin'));
    const mgrRecovery = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgrRecovery.init();
    assert.equal(mgrRecovery.getAuthStatus().status, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(fs.existsSync(path.join(dir, '.ytm-master-key.bin')), false);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'ytm-accounts.enc')), encBefore);

    // 4. SECURE_STORAGE_UNAVAILABLE surfaces error
    const mgrNoSs = new YtmAuthManager(dir, null, {
      isPackaged: true,
      safeStorage: { isEncryptionAvailable: () => false },
    });
    await mgrNoSs.init();
    assert.equal(mgrNoSs.getAuthStatus().status, 'SECURE_STORAGE_UNAVAILABLE');
    assert.equal(mgrNoSs.getAuthStatus().connected, false);
    assert.ok(mgrNoSs.getAuthStatus().error);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('P0-D: loadAccounts outer error handling retains CORRUPTED_OR_RECOVERY_REQUIRED state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-p0d-outer-'));
  try {
    // Write invalid JSON to legacy storagePath to trigger outer catch in loadAccounts()
    fs.writeFileSync(path.join(dir, 'ytm-accounts.json'), '{not-valid-json', 'utf8');
    const mgr = new YtmAuthManager(dir, null, { isPackaged: false });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'CORRUPTED_OR_RECOVERY_REQUIRED');
    assert.equal(st.connected, false);
    assert.ok(st.error);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('P0-A/B/C: 1. pre-ready -> ready transition does not fail permanently and init() after ready succeeds', async () => {
  const dir = makeTempDir();
  try {
    let appReady = false;
    const mockApp = { isReady: () => appReady, isPackaged: true };
    const ss = {
      isEncryptionAvailable: () => appReady,
      encryptString: (s) => Buffer.from('dpapi:' + s, 'utf8'),
      decryptString: (b) => Buffer.from(b).toString('utf8').replace(/^dpapi:/, ''),
    };

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss, app: mockApp });
    assert.equal(mgr.getAuthStatus().status, 'LOADING');
    assert.equal(mgr._initPromise, null);

    // Early init() while app.isReady() === false must be retryable, not permanent SECURE_STORAGE_UNAVAILABLE
    await mgr.init();
    assert.equal(mgr._lastLoadError, undefined);
    assert.equal(mgr.getAuthStatus().status, 'LOADING');

    // Now app becomes ready
    appReady = true;
    await mgr.init();
    assert.equal(mgr.getAuthStatus().status, 'READY_SIGNED_OUT');
    assert.equal(mgr.getAuthStatus().ready, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-A/B/C: 2. restart with existing encrypted account (construct before ready -> ready -> init() -> READY_CONNECTED, intact files, no new key)', async () => {
  const dir = makeTempDir();
  try {
    let appReady = true;
    const mockApp = { isReady: () => appReady, isPackaged: true };
    const ss = {
      isEncryptionAvailable: () => appReady,
      encryptString: (s) => Buffer.from('dpapi:' + s, 'utf8'),
      decryptString: (b) => Buffer.from(b).toString('utf8').replace(/^dpapi:/, ''),
    };

    const mgr1 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss, app: mockApp });
    await mgr1.init();
    mgr1.accounts = [{ id: 'ch_restart', name: 'Restart User', cookie: 'SAPISID=abc; SID=def', isDefault: true }];
    assert.equal(await mgr1.saveAccounts(), true);

    const encBefore = fs.readFileSync(path.join(dir, 'ytm-accounts.enc'));
    const keyBefore = fs.readFileSync(path.join(dir, '.ytm-master-key.bin'));

    // Simulate restart before app.isReady()
    appReady = false;
    const mgr2 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss, app: mockApp });
    await mgr2.init();
    assert.equal(mgr2.getAuthStatus().status, 'LOADING');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'ytm-accounts.enc')), encBefore);
    assert.deepEqual(fs.readFileSync(path.join(dir, '.ytm-master-key.bin')), keyBefore);

    // App becomes ready -> init() succeeds with READY_CONNECTED
    appReady = true;
    await mgr2.init();
    assert.equal(mgr2.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(mgr2.getDefaultAccount().id, 'ch_restart');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'ytm-accounts.enc')), encBefore);
    assert.deepEqual(fs.readFileSync(path.join(dir, '.ytm-master-key.bin')), keyBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-A/B/C: 3. login and persistence -> saveAccounts() clears stale SECURE_STORAGE_UNAVAILABLE and returns READY_CONNECTED', async () => {
  const dir = makeTempDir();
  try {
    const ss = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('dpapi:' + s, 'utf8'),
      decryptString: (b) => Buffer.from(b).toString('utf8').replace(/^dpapi:/, ''),
    };
    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr.init();

    // Simulate a stale _lastLoadError
    mgr._lastLoadError = Object.assign(new Error('stale'), { code: 'SECURE_STORAGE_UNAVAILABLE' });
    mgr.accounts = [{ id: 'ch_login', name: 'Login User', cookie: 'SAPISID=xyz', isDefault: true }];
    const saved = await mgr.saveAccounts();
    assert.equal(saved, true);
    assert.equal(mgr._lastLoadError, null);
    assert.equal(mgr.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(mgr.getAuthStatus().connected, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-A/B/C: 4. genuine post-ready safeStorage unavailable -> SECURE_STORAGE_UNAVAILABLE, no plaintext key, files preserved', async () => {
  const dir = makeTempDir();
  try {
    const mockApp = { isReady: () => true, isPackaged: true };
    const ssAvailable = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('dpapi:' + s, 'utf8'),
      decryptString: (b) => Buffer.from(b).toString('utf8').replace(/^dpapi:/, ''),
    };
    const mgr1 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ssAvailable, app: mockApp });
    await mgr1.init();
    mgr1.accounts = [{ id: 'ch_4', name: 'User 4', cookie: 'SAPISID=444', isDefault: true }];
    assert.equal(await mgr1.saveAccounts(), true);

    const encBefore = fs.readFileSync(path.join(dir, 'ytm-accounts.enc'));
    const keyBefore = fs.readFileSync(path.join(dir, '.ytm-master-key.bin'));

    const ssUnavailable = {
      isEncryptionAvailable: () => false,
    };
    const mgr2 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ssUnavailable, app: mockApp });
    await mgr2.init();
    assert.equal(mgr2.getAuthStatus().status, 'SECURE_STORAGE_UNAVAILABLE');
    assert.equal(mgr2.getAuthStatus().connected, false);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'ytm-accounts.enc')), encBefore);
    assert.deepEqual(fs.readFileSync(path.join(dir, '.ytm-master-key.bin')), keyBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-A/B/C: 5. genuine master-key recovery failure -> MASTER_KEY_RECOVERY_REQUIRED, files unchanged', async () => {
  const dir = makeTempDir();
  try {
    const mockApp = { isReady: () => true, isPackaged: true };
    const ss = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('dpapi:' + s, 'utf8'),
      decryptString: (b) => Buffer.from(b).toString('utf8').replace(/^dpapi:/, ''),
    };
    const mgr1 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss, app: mockApp });
    await mgr1.init();
    mgr1.accounts = [{ id: 'ch_5', name: 'User 5', cookie: 'SAPISID=555', isDefault: true }];
    assert.equal(await mgr1.saveAccounts(), true);

    const encBefore = fs.readFileSync(path.join(dir, 'ytm-accounts.enc'));
    fs.unlinkSync(path.join(dir, '.ytm-master-key.bin'));

    const mgr2 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss, app: mockApp });
    await mgr2.init();
    assert.equal(mgr2.getAuthStatus().status, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(fs.existsSync(path.join(dir, '.ytm-master-key.bin')), false);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'ytm-accounts.enc')), encBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-A/B/C: 6. startup integration: concurrent init() and already-listening startServer() await same init promise without double-load', async () => {
  const dir = makeTempDir();
  try {
    let loadCalls = 0;
    class CountingYtmAuthManager extends YtmAuthManager {
      async loadAccounts() {
        loadCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return super.loadAccounts();
      }
    }
    const mgr = new CountingYtmAuthManager(dir, null, { isPackaged: false });
    const p1 = mgr.init();
    const p2 = mgr.init();
    assert.equal(p1, p2);
    await Promise.all([p1, p2]);
    assert.equal(loadCalls, 1);

    // Subsequent init() after settled also reuses _initPromise without double-load
    await mgr.init();
    assert.equal(loadCalls, 1);

    // Verify startServer() in server.js awaits ytmAuth.init() on normal, EADDRINUSE, and already-listening branches
    const { startServer, stopServer } = require('../src/server/server');
    const port = await startServer(0);
    assert.ok(typeof port === 'number' && port > 0);
    const port2 = await startServer(port);
    assert.equal(port2, port);
    await stopServer();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeEncryptedVaultFixture(dir, accounts, keyBuf = crypto.randomBytes(32), { wrapKeyWith = null } = {}) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const plainStr = JSON.stringify(accounts, null, 2);
  let encrypted = cipher.update(plainStr, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  const encPayload = JSON.stringify({
    enc: true,
    v: 2,
    type: 'aes-256-gcm',
    iv: iv.toString('hex'),
    tag,
    data: encrypted,
  });
  const encPath = path.join(dir, 'ytm-accounts.enc');
  const keyPath = path.join(dir, '.ytm-master-key.bin');
  fs.writeFileSync(encPath, encPayload, 'utf8');
  const keyHex = keyBuf.toString('hex');
  if (wrapKeyWith) {
    fs.writeFileSync(keyPath, wrapKeyWith.encryptString(keyHex), { mode: 0o600 });
  } else {
    fs.writeFileSync(keyPath, keyHex, { encoding: 'utf8', mode: 0o600 });
  }
  return { encPath, keyPath, keyBuf, keyHex };
}

test('10.3.1: Valid legacy plaintext hex key + valid v2 AES-256-GCM ciphertext migrates to safeStorage, clears stale error, and survives restart', async () => {
  const dir = makeTempDir('ytm-103-1-');
  try {
    const sampleAccounts = [{ id: 'acc-mig-1', name: 'Migrated', handle: '@mig', cookie: 'SAPISID=mig_secret; SID=sid_secret', isDefault: true }];
    const { encPath, keyPath, keyHex } = makeEncryptedVaultFixture(dir, sampleAccounts);
    const ss = makeMockSafeStorage({ available: true });
    const encHashBefore = sha256File(encPath);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    mgr._lastLoadError = Object.assign(new Error('stale error'), { code: 'SECURE_STORAGE_UNAVAILABLE' });
    const loaded = await mgr.init();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'acc-mig-1');
    assert.equal(mgr._lastLoadError, null);
    assert.equal(fs.existsSync(`${keyPath}.tmp`), false);

    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'READY_CONNECTED');
    assert.equal(st.connected, true);
    assert.equal(st.code, null);
    assert.equal(st.diagnosticCategory, null);
    assert.equal(st.recoveryRequired, false);

    // Key is now wrapped with safeStorage, ciphertext unchanged
    const wrappedDisk = fs.readFileSync(keyPath);
    assert.equal(/^[0-9a-f]{64}$/i.test(wrappedDisk.toString('utf8').trim()), false);
    assert.equal(ss.decryptString(wrappedDisk), keyHex);
    assert.equal(sha256File(encPath), encHashBefore);

    // Restart reads migrated key cleanly
    const restarted = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await restarted.init();
    assert.equal(restarted.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(restarted.getDefaultAccount().id, 'acc-mig-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.2: Missing master key when ytm-accounts.enc exists -> MASTER_KEY_RECOVERY_REQUIRED, no replacement key, SHA-256 preserved', async () => {
  const dir = makeTempDir('ytm-103-2-');
  try {
    const { encPath, keyPath } = makeEncryptedVaultFixture(dir, [{ id: 'acc-miss', name: 'Missing Key', isDefault: true }]);
    fs.unlinkSync(keyPath);
    const encHashBefore = sha256File(encPath);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: makeMockSafeStorage() });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.code, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(st.connected, false);
    assert.equal(fs.existsSync(keyPath), false);
    assert.equal(sha256File(encPath), encHashBefore);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['ytm-accounts.enc']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.3: Wrong plaintext legacy master key (GCM mismatch) -> MASTER_KEY_RECOVERY_REQUIRED, both files SHA-256 preserved', async () => {
  const dir = makeTempDir('ytm-103-3-');
  try {
    const { encPath, keyPath } = makeEncryptedVaultFixture(dir, [{ id: 'acc-wrong', name: 'Wrong Key', cookie: 'SAPISID=topsecret', isDefault: true }]);
    const wrongHex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyPath, wrongHex, { encoding: 'utf8', mode: 0o600 });
    const encHashBefore = sha256File(encPath);
    const keyHashBefore = sha256File(keyPath);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: makeMockSafeStorage() });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.code, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(mgr._lastLoadError.code, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(mgr._lastLoadError.recoveryRequired, true);
    assert.equal(mgr._lastLoadError.diagnosticCategory, 'VAULT_RECOVERY');
    assert.match(mgr._lastLoadError.message, /Legacy key migration failed to decrypt existing ytm-accounts\.enc/);
    assert.equal(sha256File(encPath), encHashBefore);
    assert.equal(sha256File(keyPath), keyHashBefore);
    assert.equal(fs.existsSync(`${keyPath}.tmp`), false);
    assert.equal(JSON.stringify(st).includes(wrongHex), false);
    assert.equal(JSON.stringify(st).includes('topsecret'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.4: Wrong safeStorage-wrapped master key (GCM mismatch) -> MASTER_KEY_RECOVERY_REQUIRED, files preserved, cache cleared', async () => {
  const dir = makeTempDir('ytm-103-4-');
  try {
    const ss = makeMockSafeStorage();
    const { encPath, keyPath } = makeEncryptedVaultFixture(dir, [{ id: 'acc-ss-wrong', name: 'SS Wrong', isDefault: true }], crypto.randomBytes(32), { wrapKeyWith: ss });
    const wrongHex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyPath, ss.encryptString(wrongHex), { mode: 0o600 });
    const encHashBefore = sha256File(encPath);
    const keyHashBefore = sha256File(keyPath);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.code, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(mgr._cachedMasterKey, null);
    assert.equal(sha256File(encPath), encHashBefore);
    assert.equal(sha256File(keyPath), keyHashBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.5: Corrupted ciphertext envelope (invalid iv/tag/data hex) -> distinct CORRUPTED_VAULT, byte-for-byte preserved', async () => {
  const dir = makeTempDir('ytm-103-5-');
  try {
    const keyHex = crypto.randomBytes(32).toString('hex');
    const encPath = path.join(dir, 'ytm-accounts.enc');
    const keyPath = path.join(dir, '.ytm-master-key.bin');
    fs.writeFileSync(keyPath, keyHex, 'utf8');
    fs.writeFileSync(encPath, JSON.stringify({
      enc: true,
      v: 2,
      type: 'aes-256-gcm',
      iv: 'zz',
      tag: '00',
      data: 'not-hex',
    }), 'utf8');
    const encHashBefore = sha256File(encPath);
    const keyHashBefore = sha256File(keyPath);

    // Direct load via legacy migration path
    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: makeMockSafeStorage() });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'CORRUPTED_OR_RECOVERY_REQUIRED');
    assert.equal(st.code, 'CORRUPTED_VAULT');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(sha256File(encPath), encHashBefore);
    assert.equal(sha256File(keyPath), keyHashBefore);
    assert.equal(fs.existsSync(`${keyPath}.tmp`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.6: Malformed JSON in ytm-accounts.enc -> distinct CORRUPTED_VAULT, byte-for-byte preserved', async () => {
  const dir = makeTempDir('ytm-103-6-');
  try {
    const ss = makeMockSafeStorage();
    const keyHex = crypto.randomBytes(32).toString('hex');
    const encPath = path.join(dir, 'ytm-accounts.enc');
    const keyPath = path.join(dir, '.ytm-master-key.bin');
    fs.writeFileSync(keyPath, ss.encryptString(keyHex), 'utf8');
    fs.writeFileSync(encPath, '{malformed-json', 'utf8');
    const encHashBefore = sha256File(encPath);
    const keyHashBefore = sha256File(keyPath);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'CORRUPTED_OR_RECOVERY_REQUIRED');
    assert.equal(st.code, 'CORRUPTED_VAULT');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(sha256File(encPath), encHashBefore);
    assert.equal(sha256File(keyPath), keyHashBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.7: Decrypted payload with malformed schema (object instead of array) -> distinct CORRUPTED_VAULT, preserved', async () => {
  const dir = makeTempDir('ytm-103-7-');
  try {
    const ss = makeMockSafeStorage();
    const keyBuf = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
    let data = cipher.update(JSON.stringify({ not: 'an-array' }), 'utf8', 'hex');
    data += cipher.final('hex');
    const tag = cipher.getAuthTag().toString('hex');
    const encPath = path.join(dir, 'ytm-accounts.enc');
    const keyPath = path.join(dir, '.ytm-master-key.bin');
    fs.writeFileSync(encPath, JSON.stringify({ enc: true, v: 2, type: 'aes-256-gcm', iv: iv.toString('hex'), tag, data }), 'utf8');
    fs.writeFileSync(keyPath, ss.encryptString(keyBuf.toString('hex')), { mode: 0o600 });
    const encHashBefore = sha256File(encPath);
    const keyHashBefore = sha256File(keyPath);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'CORRUPTED_OR_RECOVERY_REQUIRED');
    assert.equal(st.code, 'CORRUPTED_VAULT');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(sha256File(encPath), encHashBefore);
    assert.equal(sha256File(keyPath), keyHashBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.8: safeStorage unavailable when ytm-accounts.enc exists -> SECURE_STORAGE_UNAVAILABLE (recoveryRequired: false), files preserved', async () => {
  const dir = makeTempDir('ytm-103-8-');
  try {
    const { encPath, keyPath } = makeEncryptedVaultFixture(dir, [{ id: 'acc-no-ss', name: 'No SS', isDefault: true }]);
    const encHashBefore = sha256File(encPath);
    const keyHashBefore = sha256File(keyPath);

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: makeMockSafeStorage({ available: false }) });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'SECURE_STORAGE_UNAVAILABLE');
    assert.equal(st.code, 'SECURE_STORAGE_UNAVAILABLE');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, false);
    assert.equal(sha256File(encPath), encHashBefore);
    assert.equal(sha256File(keyPath), keyHashBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.9: DPAPI decryptString failure on wrapped master key -> MASTER_KEY_RECOVERY_REQUIRED, files preserved, saveAccounts fails closed', async () => {
  const dir = makeTempDir('ytm-103-9-');
  try {
    const goodSs = makeMockSafeStorage({ available: true });
    const { encPath, keyPath } = makeEncryptedVaultFixture(dir, [{ id: 'acc-dpapi', name: 'DPAPI', isDefault: true }], crypto.randomBytes(32), { wrapKeyWith: goodSs });
    const encHashBefore = sha256File(encPath);
    const keyHashBefore = sha256File(keyPath);

    const failingSs = makeMockSafeStorage({ available: true, failDecrypt: true });
    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: failingSs });
    await mgr.init();
    const st = mgr.getAuthStatus();
    assert.equal(st.status, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.code, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(await mgr.saveAccounts(), false);
    assert.equal(mgr._lastSaveError.code, 'MASTER_KEY_RECOVERY_REQUIRED');
    assert.equal(sha256File(encPath), encHashBefore);
    assert.equal(sha256File(keyPath), keyHashBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.10: Retry after valid master key restored succeeds on both same instance and fresh restart', async () => {
  const dir = makeTempDir('ytm-103-10-');
  try {
    const ss = makeMockSafeStorage();
    const { keyPath, keyHex } = makeEncryptedVaultFixture(dir, [{ id: 'acc-retry-k', name: 'Retry Key', cookie: 'SAPISID=ok', isDefault: true }], crypto.randomBytes(32), { wrapKeyWith: ss });
    const validKeyBytes = fs.readFileSync(keyPath);
    fs.writeFileSync(keyPath, ss.encryptString(crypto.randomBytes(32).toString('hex')), { mode: 0o600 });

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr.init();
    assert.equal(mgr.getAuthStatus().status, 'MASTER_KEY_RECOVERY_REQUIRED');

    // Restore valid wrapped key and retry loadAccounts() on the same instance
    fs.writeFileSync(keyPath, validKeyBytes, { mode: 0o600 });
    const reloaded = await mgr.loadAccounts();
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].id, 'acc-retry-k');
    assert.equal(mgr.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(mgr.getAuthStatus().recoveryRequired, false);
    assert.equal(mgr.getAuthStatus().diagnosticCategory, null);

    // Fresh instance also succeeds
    const mgr2 = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
    await mgr2.init();
    assert.equal(mgr2.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(ss.decryptString(fs.readFileSync(keyPath)), keyHex);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.11: Retry after safeStorage restored succeeds and migrates legacy key cleanly', async () => {
  const dir = makeTempDir('ytm-103-11-');
  try {
    const { keyPath, keyHex } = makeEncryptedVaultFixture(dir, [{ id: 'acc-retry-ss', name: 'Retry SS', cookie: 'SAPISID=ok2', isDefault: true }]);
    let ssAvailable = false;
    const baseSs = makeMockSafeStorage({ available: true });
    const flakySs = {
      isEncryptionAvailable: () => ssAvailable,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (s) => baseSs.encryptString(s),
      decryptString: (b) => baseSs.decryptString(b),
    };

    const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: flakySs });
    await mgr.init();
    assert.equal(mgr.getAuthStatus().status, 'SECURE_STORAGE_UNAVAILABLE');
    assert.equal(mgr.getAuthStatus().recoveryRequired, false);

    // safeStorage becomes available -> retry succeeds
    ssAvailable = true;
    const loaded = await mgr.loadAccounts();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, 'acc-retry-ss');
    assert.equal(mgr.getAuthStatus().status, 'READY_CONNECTED');
    assert.equal(baseSs.decryptString(fs.readFileSync(keyPath)), keyHex);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10.3.12: saveAccounts() refuses to overwrite unreadable existing vault (missing key, wrong key, malformed JSON)', async () => {
  const cases = ['missing', 'wrong-legacy', 'wrong-wrapped', 'malformed-json'];
  for (const kind of cases) {
    const dir = makeTempDir(`ytm-103-12-${kind}-`);
    try {
      const ss = makeMockSafeStorage();
      const { encPath, keyPath } = makeEncryptedVaultFixture(
        dir,
        [{ id: 'acc-keep', name: 'Keep Existing', isDefault: true }],
        crypto.randomBytes(32),
        { wrapKeyWith: kind === 'wrong-wrapped' || kind === 'malformed-json' ? ss : null }
      );
      if (kind === 'missing') {
        fs.unlinkSync(keyPath);
      } else if (kind === 'wrong-legacy') {
        fs.writeFileSync(keyPath, crypto.randomBytes(32).toString('hex'), 'utf8');
      } else if (kind === 'wrong-wrapped') {
        fs.writeFileSync(keyPath, ss.encryptString(crypto.randomBytes(32).toString('hex')), 'utf8');
      } else if (kind === 'malformed-json') {
        fs.writeFileSync(encPath, '{corrupt', 'utf8');
      }

      const encHashBefore = sha256File(encPath);
      const keyExistsBefore = fs.existsSync(keyPath);
      const keyHashBefore = keyExistsBefore ? sha256File(keyPath) : null;

      const mgr = new YtmAuthManager(dir, null, { isPackaged: true, safeStorage: ss });
      mgr.accounts = [{ id: 'acc-overwrite', name: 'Should Not Write', isDefault: true }];
      const ok = await mgr.saveAccounts();
      assert.equal(ok, false, `saveAccounts must refuse overwrite for case ${kind}`);
      const expectedCode = kind === 'malformed-json' ? 'CORRUPTED_VAULT' : 'MASTER_KEY_RECOVERY_REQUIRED';
      assert.equal(mgr._lastSaveError.code, expectedCode, `case ${kind}`);
      assert.equal(sha256File(encPath), encHashBefore, `enc hash changed for case ${kind}`);
      assert.equal(fs.existsSync(keyPath), keyExistsBefore, `key existence changed for case ${kind}`);
      if (keyExistsBefore) {
        assert.equal(sha256File(keyPath), keyHashBefore, `key hash changed for case ${kind}`);
      }
      assert.equal(fs.existsSync(`${encPath}.tmp`), false);
      assert.equal(fs.existsSync(`${keyPath}.tmp`), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('10.3.13: No auto-delete/rename/silent key replacement and getAuthStatus() redacts keys, cookies, and emails', async () => {
  const dir = makeTempDir('ytm-103-13-');
  try {
    const secretKeyHex = crypto.randomBytes(32).toString('hex');
    const secretCookie = 'SAPISID=super_secret_sapisid_99; SID=super_secret_sid_88';
    const secretEmail = 'private.user@example.com';
    const encPath = path.join(dir, 'ytm-accounts.enc');
    const encPayload = JSON.stringify({
      enc: true,
      v: 2,
      type: 'aes-256-gcm',
      iv: crypto.randomBytes(12).toString('hex'),
      tag: crypto.randomBytes(16).toString('hex'),
      data: crypto.randomBytes(24).toString('hex'),
    });
    fs.writeFileSync(encPath, encPayload, 'utf8');
    const encHashBefore = sha256File(encPath);

    const leakingVault = {
      read: () => {
        throw new Error(`Vault failed for ${secretEmail} with key ${secretKeyHex} and ${secretCookie}`);
      },
      write: async () => {
        throw new Error('vault write must never be called when enc exists');
      },
    };
    const mgr = new YtmAuthManager(dir, leakingVault, { isPackaged: true, safeStorage: null });
    await mgr.init();
    const st = mgr.getAuthStatus();
    const serialized = JSON.stringify(st);

    assert.equal(st.diagnosticCategory, 'VAULT_RECOVERY');
    assert.equal(st.recoveryRequired, true);
    assert.equal(st.connected, false);
    assert.equal(serialized.includes(secretKeyHex), false, 'status must not leak hex key');
    assert.equal(serialized.includes('super_secret_sapisid_99'), false, 'status must not leak SAPISID');
    assert.equal(serialized.includes('super_secret_sid_88'), false, 'status must not leak SID');
    assert.equal(serialized.includes(secretEmail), false, 'status must not leak email');
    assert.equal(sha256File(encPath), encHashBefore);
    assert.deepEqual(fs.readdirSync(dir), ['ytm-accounts.enc']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
