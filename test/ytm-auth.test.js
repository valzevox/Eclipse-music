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
