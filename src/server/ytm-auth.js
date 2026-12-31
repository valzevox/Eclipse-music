// ytm-auth.js — YouTube Music Authentication Engine (WebView Cookie Interceptor & InnerTube Session)
// Independent implementation under MIT License for Eclipse (PC & Mobile)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Innertube } = require('youtubei.js');
const { WEB_REMIX_CLIENT } = require('./ytm-client-config');
const { buildSapisidAuthorizationHeader } = require('./ytm-sapisid-auth');
const logger = fs.existsSync(path.join(__dirname, 'logger.js')) ? require('./logger') : console;

const electronModule = (typeof process !== 'undefined' && process.versions && process.versions.electron) ? (() => { try { return require('electron'); } catch (_) { return null; } })() : null;
const electronSafeStorage = electronModule ? electronModule.safeStorage : null;
const electronApp = electronModule ? electronModule.app : null;

class YtmAuthManager {
  constructor(dataDir, vaultProvider = null, options = {}) {
    this.dataDir = dataDir;
    this.vaultProvider = vaultProvider || (typeof globalThis.__eclipseHardwareVault === 'function' ? globalThis.__eclipseHardwareVault('ytm_master_key') : (typeof globalThis.__murielVault === 'function' ? globalThis.__murielVault('ytm_master_key') : null));
    this._safeStorage = options.safeStorage !== undefined ? options.safeStorage : electronSafeStorage;
    this._app = options.app !== undefined ? options.app : electronApp;
    this.isPackaged = typeof options.isPackaged === 'boolean'
      ? options.isPackaged
      : !!(this._app && this._app.isPackaged);
    this.storagePath = path.join(dataDir, 'ytm-accounts.json');
    this.encStoragePath = path.join(dataDir, 'ytm-accounts.enc');
    this.masterKeyPath = path.join(dataDir, '.ytm-master-key.bin');
    this.accounts = []; // Array of { id, name, handle, avatarUrl, cookie, isDefault, lastSync }
    this.activeClient = null;
    this._cachedMasterKey = null;
    this.epoch = 1;
    this._inflightRotations = new Map();
    this._revocationSuspicion = new Map();
    this._lastRotationAt = 0;
    this._rotationTimer = null;
    this._clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
    this._sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise(r => setTimeout(r, ms));
    this._initSettled = false;
    this._initPromise = null;
  }

  _sanitizeDiagnosticMessage(message) {
    if (!message) return null;
    let out = String(message);
    out = out.replace(/\b(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|__Secure-1PSID|__Secure-3PSID|__Secure-1PSIDTS|__Secure-3PSIDTS|SID|HSID|SSID|APISID|LOGIN_INFO|SIDCC|__Secure-1PSIDCC|__Secure-3PSIDCC)=[^;\s&"']+/gi, '[REDACTED]');
    out = out.replace(/\b(?:SAPISIDHASH|SAPISID1PHASH|SAPISID3PHASH)\s+[^\s;,]+/gi, '[REDACTED]');
    out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
    out = out.replace(/\b[0-9a-f]{32,}\b/gi, '[REDACTED_KEY]');
    return out.slice(0, 300);
  }

  getAuthStatus() {
    if (!this._initSettled) {
      return {
        status: 'LOADING',
        ready: false,
        connected: false,
        accountCount: 0,
        error: null,
        code: null,
        diagnosticCategory: null,
        recoveryRequired: false,
      };
    }
    if (this._lastLoadError) {
      const code = this._lastLoadError.code || 'CORRUPTED_OR_RECOVERY_REQUIRED';
      let status = 'CORRUPTED_OR_RECOVERY_REQUIRED';
      let recoveryRequired = true;
      if (code === 'SECURE_STORAGE_UNAVAILABLE') {
        status = 'SECURE_STORAGE_UNAVAILABLE';
        recoveryRequired = false;
      } else if (code === 'MASTER_KEY_RECOVERY_REQUIRED') {
        status = 'MASTER_KEY_RECOVERY_REQUIRED';
        recoveryRequired = true;
      } else if (code === 'CORRUPTED_VAULT') {
        status = 'CORRUPTED_OR_RECOVERY_REQUIRED';
        recoveryRequired = true;
      }
      return {
        status,
        ready: true,
        connected: false,
        accountCount: Array.isArray(this.accounts) ? this.accounts.length : 0,
        error: this._sanitizeDiagnosticMessage(this._lastLoadError.message || String(this._lastLoadError)),
        code,
        diagnosticCategory: this._lastLoadError.diagnosticCategory || 'VAULT_RECOVERY',
        recoveryRequired: typeof this._lastLoadError.recoveryRequired === 'boolean'
          ? this._lastLoadError.recoveryRequired
          : recoveryRequired,
      };
    }
    const count = Array.isArray(this.accounts) ? this.accounts.length : 0;
    const defaultAcc = this.getDefaultAccount();
    if (count > 0 && defaultAcc) {
      return {
        status: 'READY_CONNECTED',
        ready: true,
        connected: true,
        accountCount: count,
        error: null,
        code: null,
        diagnosticCategory: null,
        recoveryRequired: false,
      };
    }
    return {
      status: 'READY_SIGNED_OUT',
      ready: true,
      connected: false,
      accountCount: count,
      error: null,
      code: null,
      diagnosticCategory: null,
      recoveryRequired: false,
    };
  }

  getEpoch() {
    return this.epoch;
  }

  _isAppPreReady() {
    return !!(this._app && typeof this._app.isReady === 'function' && !this._app.isReady());
  }

  init() {
    if (this._initPromise) {
      return this._initPromise;
    }
    const wasPreReady = this._isAppPreReady();
    this._initSettled = false;
    this._initPromise = Promise.resolve()
      .then(() => this.loadAccounts())
      .finally(() => {
        if (wasPreReady || this._isAppPreReady()) {
          this._initPromise = null;
          this._initSettled = false;
        } else {
          this._initSettled = true;
        }
      });
    return this._initPromise;
  }

  _canUseSafeStorage() {
    try {
      const ss = this._safeStorage;
      return !!(ss && typeof ss.isEncryptionAvailable === 'function' && ss.isEncryptionAvailable() && (process.platform !== 'linux' || typeof ss.getSelectedStorageBackend !== 'function' || ss.getSelectedStorageBackend() !== 'basic_text'));
    } catch (_) {
      return false;
    }
  }

  _secureStorageUnavailableError() {
    const err = new Error('Secure storage (safeStorage or hardware vault) is unavailable in packaged production mode');
    err.code = 'SECURE_STORAGE_UNAVAILABLE';
    err.recoveryRequired = false;
    err.diagnosticCategory = 'VAULT_RECOVERY';
    return err;
  }

  _masterKeyRecoveryError(message = 'Master key is missing while encrypted accounts exist; recovery required') {
    const err = new Error(message);
    err.code = 'MASTER_KEY_RECOVERY_REQUIRED';
    err.recoveryRequired = true;
    err.diagnosticCategory = 'VAULT_RECOVERY';
    return err;
  }

  _corruptedVaultError(message = 'Encrypted accounts payload is corrupted or has invalid schema') {
    const err = new Error(message);
    err.code = 'CORRUPTED_VAULT';
    err.recoveryRequired = true;
    err.diagnosticCategory = 'VAULT_RECOVERY';
    return err;
  }

  _isValidEncryptedEnvelope(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return false;
    }
    if (payload.enc !== true) {
      return false;
    }
    if (payload.type === 'safeStorage') {
      return typeof payload.data === 'string' && payload.data.length > 0;
    }
    if (payload.type === 'aes-256-gcm' || payload.type === 'aes256') {
      if (typeof payload.iv !== 'string' || typeof payload.tag !== 'string' || typeof payload.data !== 'string') {
        return false;
      }
      if (payload.type === 'aes-256-gcm' || payload.v === 2) {
        if (!/^[0-9a-f]{24}$/i.test(payload.iv)) return false;
        if (!/^[0-9a-f]{32}$/i.test(payload.tag)) return false;
      } else {
        if (payload.iv.length === 0 || payload.iv.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(payload.iv)) return false;
        if (payload.tag.length === 0 || payload.tag.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(payload.tag)) return false;
      }
      if (payload.data.length === 0 || payload.data.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(payload.data)) {
        return false;
      }
      return true;
    }
    return false;
  }

  _readAndDecryptExistingVault(key, decryptErrorMessage = 'Encrypted accounts file cannot be decrypted with the current master key') {
    const raw = fs.readFileSync(this.encStoragePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      throw this._corruptedVaultError('Encrypted accounts file is malformed JSON');
    }
    if (!this._isValidEncryptedEnvelope(parsed)) {
      throw this._corruptedVaultError('Encrypted accounts file has an invalid envelope schema');
    }
    if (parsed.type === 'safeStorage' && !this._canUseSafeStorage()) {
      throw this._secureStorageUnavailableError();
    }
    const decryptedStr = this._decryptData(parsed, key);
    if (decryptedStr === null) {
      throw this._masterKeyRecoveryError(decryptErrorMessage);
    }
    let loaded;
    try {
      loaded = JSON.parse(decryptedStr);
    } catch (_) {
      throw this._corruptedVaultError('Decrypted accounts payload is not valid JSON');
    }
    if (!Array.isArray(loaded)) {
      throw this._corruptedVaultError('Decrypted accounts payload is not an array');
    }
    return loaded;
  }

  async _getOrCreateMasterKeyAsync() {
    if (this._cachedMasterKey && this._cachedMasterKey.length === 32) return this._cachedMasterKey;

    // 1. Hardware Keystore / Keychain Vault Provider (Android Keystore / iOS Keychain / Custom Vault)
    if (this.vaultProvider && typeof this.vaultProvider.read === 'function' && typeof this.vaultProvider.write === 'function') {
      const existing = await Promise.resolve(this.vaultProvider.read());
      if (existing !== null && existing !== undefined) {
        if (typeof existing.keyHex === 'string' && /^[0-9a-f]{64}$/i.test(existing.keyHex)) {
          this._cachedMasterKey = Buffer.from(existing.keyHex, 'hex');
          return this._cachedMasterKey;
        }
        throw this._masterKeyRecoveryError('Hardware vault returned invalid master key format');
      }
      if (fs.existsSync(this.encStoragePath)) {
        throw this._masterKeyRecoveryError('Hardware vault returned empty master key while encrypted accounts exist');
      }

      const newKey = crypto.randomBytes(32);
      const keyHex = newKey.toString('hex');
      
      // Explicitly await native hardware vault write; if it rejects or is not durable/hardware-backed, fail immediately and do NOT cache in memory!
      const writeRes = await this.vaultProvider.write({ keyHex, createdAt: Date.now() });
      if (!writeRes || writeRes.success === false || writeRes.hardwareBacked === false) {
        throw new Error('Hardware vault write rejected or not durably persisted by native keystore');
      }

      this._cachedMasterKey = Buffer.from(keyHex, 'hex');
      return this._cachedMasterKey;
    }

    fs.mkdirSync(this.dataDir, { recursive: true });

    // 2. OS Keychain / DPAPI via Electron safeStorage wrapping a random 256-bit key
    if (this._canUseSafeStorage()) {
      const ss = this._safeStorage;
      if (fs.existsSync(this.masterKeyPath)) {
        const raw = fs.readFileSync(this.masterKeyPath);
        try {
          const unwrappedHex = ss.decryptString(raw).trim();
          if (/^[0-9a-f]{64}$/i.test(unwrappedHex)) {
            this._cachedMasterKey = Buffer.from(unwrappedHex, 'hex');
            return this._cachedMasterKey;
          }
        } catch (_) {}

        // Legacy plaintext hex key migration: wrap with safeStorage, verify round-trip + account decryption before replacing
        const legacyHex = raw.toString('utf8').trim();
        if (/^[0-9a-f]{64}$/i.test(legacyHex)) {
          const legacyBuf = Buffer.from(legacyHex, 'hex');
          const tmpKeyPath = `${this.masterKeyPath}.tmp`;
          try {
            const wrapped = ss.encryptString(legacyHex);
            fs.writeFileSync(tmpKeyPath, wrapped, { mode: 0o600 });
            const reRead = fs.readFileSync(tmpKeyPath);
            const verifiedHex = ss.decryptString(reRead).trim();
            if (verifiedHex.toLowerCase() !== legacyHex.toLowerCase()) {
              throw this._masterKeyRecoveryError('Migrated master key round-trip verification failed');
            }
            if (fs.existsSync(this.encStoragePath)) {
              this._readAndDecryptExistingVault(
                legacyBuf,
                'Legacy key migration failed to decrypt existing ytm-accounts.enc'
              );
            }
            fs.renameSync(tmpKeyPath, this.masterKeyPath);
            this._cachedMasterKey = legacyBuf;
            return this._cachedMasterKey;
          } catch (migErr) {
            try { if (fs.existsSync(tmpKeyPath)) fs.unlinkSync(tmpKeyPath); } catch (_) {}
            if (migErr && typeof migErr === 'object') {
              if (!migErr.code) migErr.code = 'MASTER_KEY_RECOVERY_REQUIRED';
              if (migErr.recoveryRequired === undefined) migErr.recoveryRequired = migErr.code !== 'SECURE_STORAGE_UNAVAILABLE';
              if (!migErr.diagnosticCategory) migErr.diagnosticCategory = 'VAULT_RECOVERY';
            }
            throw migErr;
          }
        }

        throw this._masterKeyRecoveryError('Master key file exists but cannot be decrypted by safeStorage and is not valid legacy plaintext hex');
      }
      if (fs.existsSync(this.encStoragePath)) {
        throw this._masterKeyRecoveryError('Master key file missing while encrypted accounts exist');
      }
      const newKey = crypto.randomBytes(32);
      const wrapped = ss.encryptString(newKey.toString('hex'));
      fs.writeFileSync(this.masterKeyPath, wrapped, { mode: 0o600 });
      this._cachedMasterKey = newKey;
      return this._cachedMasterKey;
    }

    // 3. Fail-closed in packaged production when both vaultProvider and safeStorage are unavailable
    if (this.isPackaged) {
      throw this._secureStorageUnavailableError();
    }

    // 4. Dev/test fallback: CSPRNG 256-bit random key file (0o600 permissions)
    if (fs.existsSync(this.masterKeyPath)) {
      try {
        const rawHex = fs.readFileSync(this.masterKeyPath, 'utf8').trim();
        if (/^[0-9a-f]{64}$/i.test(rawHex)) {
          this._cachedMasterKey = Buffer.from(rawHex, 'hex');
          return this._cachedMasterKey;
        }
      } catch (_) {}
      // Never overwrite a key we can't read (e.g. safeStorage-wrapped key seen from a non-Electron run): that orphans ytm-accounts.enc forever.
      throw this._masterKeyRecoveryError('Master key file exists but is not readable without safeStorage');
    } else if (fs.existsSync(this.encStoragePath)) {
      throw this._masterKeyRecoveryError('Master key file missing while encrypted accounts exist');
    }
    const newKey = crypto.randomBytes(32);
    fs.writeFileSync(this.masterKeyPath, newKey.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    this._cachedMasterKey = Buffer.from(newKey.toString('hex'), 'hex');
    return this._cachedMasterKey;
  }

  _getOrCreateMasterKey() {
    if (this._cachedMasterKey && this._cachedMasterKey.length === 32) return this._cachedMasterKey;
    if (this.vaultProvider && typeof this.vaultProvider.read === 'function') {
      const existing = this.vaultProvider.read();
      if (existing !== null && existing !== undefined) {
        if (typeof existing.keyHex === 'string' && /^[0-9a-f]{64}$/i.test(existing.keyHex)) {
          this._cachedMasterKey = Buffer.from(existing.keyHex, 'hex');
          return this._cachedMasterKey;
        }
        throw this._masterKeyRecoveryError('Hardware vault returned invalid master key format');
      }
      if (fs.existsSync(this.encStoragePath)) {
        throw this._masterKeyRecoveryError('Hardware vault returned empty master key while encrypted accounts exist');
      }
      throw new Error('Master key not yet loaded or hardware vault is async. Await init() or saveAccounts()');
    }
    if (!this._canUseSafeStorage() && this.isPackaged) {
      throw this._secureStorageUnavailableError();
    }
    if (fs.existsSync(this.masterKeyPath)) {
      if (this._canUseSafeStorage()) {
        const raw = fs.readFileSync(this.masterKeyPath);
        try {
          const unwrappedHex = this._safeStorage.decryptString(raw).trim();
          if (/^[0-9a-f]{64}$/i.test(unwrappedHex)) {
            this._cachedMasterKey = Buffer.from(unwrappedHex, 'hex');
            return this._cachedMasterKey;
          }
        } catch (_) {}
        const legacyHex = raw.toString('utf8').trim();
        if (!/^[0-9a-f]{64}$/i.test(legacyHex)) {
          throw this._masterKeyRecoveryError('Master key file exists but cannot be decrypted by safeStorage and is not valid legacy plaintext hex');
        }
      } else if (!this.isPackaged) {
        try {
          const rawHex = fs.readFileSync(this.masterKeyPath, 'utf8').trim();
          if (/^[0-9a-f]{64}$/i.test(rawHex)) {
            this._cachedMasterKey = Buffer.from(rawHex, 'hex');
            return this._cachedMasterKey;
          }
        } catch (_) {}
        throw this._masterKeyRecoveryError('Master key file exists but is not readable without safeStorage');
      }
    } else if (fs.existsSync(this.encStoragePath)) {
      throw this._masterKeyRecoveryError('Master key file missing while encrypted accounts exist');
    }
    throw new Error('Master key not yet loaded or hardware vault is async. Await init() or saveAccounts()');
  }

  _encryptData(plainText, explicitKey = null) {
    const key = explicitKey || this._cachedMasterKey || this._getOrCreateMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let encrypted = cipher.update(plainText, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return { enc: true, v: 2, type: 'aes-256-gcm', iv: iv.toString('hex'), tag: authTag, data: encrypted };
  }

  _decryptData(payload, explicitKey = null) {
    if (!payload || !payload.enc) return null;
    try {
      if (payload.type === 'safeStorage' && this._canUseSafeStorage()) {
        return this._safeStorage.decryptString(Buffer.from(payload.data, 'base64'));
      }
      if (payload.type === 'aes-256-gcm' || payload.type === 'aes256') {
        const key = explicitKey || this._cachedMasterKey || this._getOrCreateMasterKey();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'hex'));
        decipher.setAuthTag(Buffer.from(payload.tag, 'hex'));
        let decrypted = decipher.update(payload.data, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return decrypted;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  async loadAccounts() {
    if (this._isAppPreReady()) {
      return this.accounts;
    }
    this._lastLoadError = null;
    try {
      // 1. Try reading encrypted storage first
      if (fs.existsSync(this.encStoragePath)) {
        try {
          const key = await this._getOrCreateMasterKeyAsync();
          const loaded = this._readAndDecryptExistingVault(
            key,
            'Encrypted accounts file cannot be decrypted with the current master key'
          );
          this.accounts = loaded;
          if (fs.existsSync(this.storagePath)) {
            try { fs.unlinkSync(this.storagePath); } catch (_) {}
          }
          this._lastLoadError = null;
          return this.accounts;
        } catch (encErr) {
          this._cachedMasterKey = null;
          if (encErr && (
            encErr.code === 'MASTER_KEY_RECOVERY_REQUIRED' ||
            encErr.code === 'SECURE_STORAGE_UNAVAILABLE' ||
            encErr.code === 'CORRUPTED_VAULT'
          )) {
            if (encErr.recoveryRequired === undefined) encErr.recoveryRequired = encErr.code !== 'SECURE_STORAGE_UNAVAILABLE';
            if (!encErr.diagnosticCategory) encErr.diagnosticCategory = 'VAULT_RECOVERY';
            this._lastLoadError = encErr;
            logger.log('warn', `ytm-auth: Recovery/security guard triggered during loadAccounts: ${this._sanitizeDiagnosticMessage(encErr.message)}`);
            return this.accounts;
          }
          const wrappedErr = encErr instanceof Error ? encErr : new Error(String(encErr || 'Decryption failed'));
          if (!wrappedErr.code) wrappedErr.code = 'CORRUPTED_OR_RECOVERY_REQUIRED';
          if (wrappedErr.recoveryRequired === undefined) wrappedErr.recoveryRequired = true;
          if (!wrappedErr.diagnosticCategory) wrappedErr.diagnosticCategory = 'VAULT_RECOVERY';
          this._lastLoadError = wrappedErr;
          logger.log('warn', `ytm-auth: Failed to decrypt accounts with master key: ${this._sanitizeDiagnosticMessage(wrappedErr.message)}`);
          return this.accounts;
        }
      }

      // 2. Safe migration from legacy plaintext JSON
      if (fs.existsSync(this.storagePath)) {
        const raw = fs.readFileSync(this.storagePath, 'utf8');
        const parsed = JSON.parse(raw);
        this.accounts = Array.isArray(parsed) ? parsed : [];
        let migratedOk = false;
        try {
          migratedOk = await this.saveAccounts();
        } catch (_) {
          migratedOk = false;
        }
        if (migratedOk && fs.existsSync(this.encStoragePath)) {
          try { fs.unlinkSync(this.storagePath); } catch (_) {}
        }
      }
    } catch (e) {
      const wrappedErr = e instanceof Error ? e : new Error(String(e || 'Failed to load accounts'));
      if (!wrappedErr.code) wrappedErr.code = 'CORRUPTED_OR_RECOVERY_REQUIRED';
      if (wrappedErr.recoveryRequired === undefined) wrappedErr.recoveryRequired = true;
      if (!wrappedErr.diagnosticCategory) wrappedErr.diagnosticCategory = 'VAULT_RECOVERY';
      this._lastLoadError = wrappedErr;
      logger.log('warn', `ytm-auth: Failed to load accounts: ${this._sanitizeDiagnosticMessage(wrappedErr.message)}`);
      this.accounts = [];
    }
    return this.accounts;
  }

  async saveAccounts() {
    this._lastSaveError = null;
    const tmpPath = `${this.encStoragePath}.tmp`;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const plainStr = JSON.stringify(this.accounts, null, 2);

      // Await master key with GUARANTEED hardware persistence!
      // If native vault write rejects (e.g. AndroidKeyStore/Keychain error), throws immediately!
      const key = await this._getOrCreateMasterKeyAsync();

      // Refuse to overwrite an existing unreadable or corrupted vault file.
      if (fs.existsSync(this.encStoragePath)) {
        try {
          this._readAndDecryptExistingVault(
            key,
            'Refusing to overwrite unreadable existing ytm-accounts.enc; master key recovery required'
          );
        } catch (existingErr) {
          this._cachedMasterKey = null;
          throw existingErr;
        }
      }

      const encryptedPayload = this._encryptData(plainStr, key);
      const serialized = JSON.stringify(encryptedPayload);

      // Verify round-trip decryption before committing to disk
      const verifyDecrypted = this._decryptData(JSON.parse(serialized), key);
      if (verifyDecrypted !== plainStr) {
        throw new Error('Encrypted round-trip verification failed');
      }

      fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      if (typeof fs.renameSync === 'function') {
        fs.renameSync(tmpPath, this.encStoragePath);
      } else {
        fs.writeFileSync(this.encStoragePath, serialized, 'utf8');
        try { fs.unlinkSync(tmpPath); } catch (_) {}
      }

      // Verify file on disk can be decrypted before removing any legacy plaintext file
      const diskRaw = fs.readFileSync(this.encStoragePath, 'utf8');
      const diskDecrypted = this._decryptData(JSON.parse(diskRaw), key);
      if (diskDecrypted !== plainStr) {
        throw new Error('Disk encrypted file verification failed');
      }

      // ONLY unlink legacy plaintext after verified encrypted read-back!
      if (fs.existsSync(this.storagePath)) {
        try { fs.unlinkSync(this.storagePath); } catch (_) {}
      }
      this._lastLoadError = null;
      return true;
    } catch (e) {
      this._lastSaveError = e;
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
      logger.log('error', `ytm-auth: Failed to save accounts: ${this._sanitizeDiagnosticMessage(e.message)}`);
      return false;
    }
  }

  getGoogleLoginUrl() {
    return 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https://music.youtube.com';
  }

  /**
   * Generates SAPISIDHASH / SAPISID1PHASH / SAPISID3PHASH authorization string for YouTube Music.
   * Accepts either a raw SAPISID string (backward-compatible) or { name, value }.
   */
  generateSapisidHash(credOrValue, origin = WEB_REMIX_CLIENT.origin) {
    if (credOrValue && typeof credOrValue === 'object') {
      const name = typeof credOrValue.name === 'string' ? credOrValue.name.trim() : 'SAPISID';
      const value = typeof credOrValue.value === 'string' ? credOrValue.value.trim() : '';
      if (!value) return null;
      return buildSapisidAuthorizationHeader({ [name || 'SAPISID']: value }, { origin });
    }
    if (!credOrValue || typeof credOrValue !== 'string' || !credOrValue.trim()) return null;
    return buildSapisidAuthorizationHeader({ SAPISID: credOrValue.trim() }, { origin });
  }

  /**
   * Reads a response stream incrementally with a strict byte ceiling.
   * Cancels the underlying stream immediately if maxBytes is exceeded.
   */
  async _readBoundedStream(res, maxBytes = 1048576) {
    if (!res) throw new Error('Response object required');

    // 1. Web ReadableStream (standard fetch in Node.js 18+)
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      const decoder = new TextDecoder('utf-8');

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              try { await reader.cancel('Response body limit exceeded'); } catch (_) {}
              const err = new Error(`Upstream response exceeded limit of ${maxBytes} bytes`);
              err.code = 'UPSTREAM_PAYLOAD_TOO_LARGE';
              err.stage = 'stream_reading';
              throw err;
            }
            chunks.push(decoder.decode(value, { stream: true }));
          }
        }
        chunks.push(decoder.decode());
        return chunks.join('');
      } catch (err) {
        if (err.code === 'UPSTREAM_PAYLOAD_TOO_LARGE') throw err;
        const streamErr = new Error(`Failed to read response stream: ${err.message}`);
        streamErr.code = 'STREAM_READ_ERROR';
        streamErr.stage = 'stream_reading';
        throw streamErr;
      }
    }

    // 2. Node.js Readable stream fallback
    if (res.body && typeof res.body.on === 'function') {
      return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let done = false;
        res.body.on('data', chunk => {
          if (done) return;
          total += chunk.length;
          if (total > maxBytes) {
            done = true;
            try { res.body.destroy(); } catch (_) {}
            const err = new Error(`Upstream response exceeded limit of ${maxBytes} bytes`);
            err.code = 'UPSTREAM_PAYLOAD_TOO_LARGE';
            err.stage = 'stream_reading';
            return reject(err);
          }
          chunks.push(chunk);
        });
        res.body.on('end', () => {
          if (!done) resolve(Buffer.concat(chunks).toString('utf8'));
        });
        res.body.on('error', err => {
          if (!done) {
            const streamErr = new Error(`Failed to read response stream: ${err.message}`);
            streamErr.code = 'STREAM_READ_ERROR';
            streamErr.stage = 'stream_reading';
            reject(streamErr);
          }
        });
      });
    }

    const err = new Error('ReadableStream not available for bounded response reading');
    err.code = 'STREAM_UNAVAILABLE';
    err.stage = 'stream_reading';
    throw err;
  }

  /**
   * Primary verification via native Account Switcher:
   * GET https://music.youtube.com/getAccountSwitcherEndpoint?prettyPrint=false
   */
  async verifySessionWithAccountSwitcher(cookieString, explicitSapisidCred = null, options = {}) {
    if (!cookieString || typeof cookieString !== 'string') {
      const err = new Error('No cookie string provided');
      err.code = 'MISSING_COOKIE';
      err.stage = 'validation';
      err.status = 400;
      throw err;
    }

    let sapisidCred = null;
    if (typeof explicitSapisidCred === 'string' && explicitSapisidCred.trim()) {
      sapisidCred = { name: 'SAPISID', value: explicitSapisidCred.trim() };
    } else if (explicitSapisidCred && typeof explicitSapisidCred === 'object' && typeof explicitSapisidCred.value === 'string' && explicitSapisidCred.value.trim()) {
      sapisidCred = {
        name: (typeof explicitSapisidCred.name === 'string' && explicitSapisidCred.name.trim()) ? explicitSapisidCred.name.trim() : 'SAPISID',
        value: explicitSapisidCred.value.trim()
      };
    }

    if (!sapisidCred) {
      const match = cookieString.match(/(?:^|;\s*)(SAPISID|__Secure-1PAPISID|__Secure-3PAPISID)=([^;]+)/);
      if (match && match[2] && match[2].trim()) {
        sapisidCred = { name: match[1], value: match[2].trim() };
      }
    }

    if (!sapisidCred || !sapisidCred.value) {
      const err = new Error('Missing SAPISID authentication credential');
      err.code = 'MISSING_SAPISID';
      err.stage = 'credential_check';
      err.status = 400;
      throw err;
    }

    const authHeader = this.generateSapisidHash(sapisidCred, WEB_REMIX_CLIENT.origin);
    const authUserVal = String(options.authUser ?? 0);
    const headers = {
      'Authorization': authHeader,
      'Cookie': cookieString,
      'Content-Type': 'application/json',
      'Origin': WEB_REMIX_CLIENT.origin,
      'Referer': WEB_REMIX_CLIENT.referer,
      'X-Origin': WEB_REMIX_CLIENT.origin,
      'X-Goog-AuthUser': authUserVal,
      'X-Goog-Api-Format-Version': WEB_REMIX_CLIENT.apiFormatVersion,
      'X-YouTube-Client-Name': WEB_REMIX_CLIENT.xYouTubeClientName,
      'X-YouTube-Client-Version': WEB_REMIX_CLIENT.clientVersion,
      'User-Agent': WEB_REMIX_CLIENT.defaultUserAgent,
      'Accept': '*/*'
    };

    if (options.pageId && typeof options.pageId === 'string' && options.pageId.trim()) {
      headers['X-Goog-PageId'] = options.pageId.trim();
    }

    // Build secret-free request fingerprint
    const cookiePairs = cookieString.split(';').map(c => c.trim()).filter(Boolean);
    const outgoingCookieMap = new Map();
    const exactCookieNames = [];
    for (const pair of cookiePairs) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx !== -1) {
        const cName = pair.slice(0, eqIdx).trim();
        const cVal = pair.slice(eqIdx + 1).trim();
        exactCookieNames.push(cName);
        outgoingCookieMap.set(cName, cVal);
      } else {
        exactCookieNames.push(pair);
      }
    }

    const hasYouTubeSapisidInCookieHeader = exactCookieNames.includes('SAPISID') || exactCookieNames.includes('__Secure-1PAPISID') || exactCookieNames.includes('__Secure-3PAPISID');
    const selectedCredName = explicitSapisidCred?.name || null;
    const selectedCredValue = explicitSapisidCred?.value || null;
    const isExactCredentialInCookieHeader = Boolean(
      selectedCredName &&
      selectedCredValue &&
      outgoingCookieMap.has(selectedCredName) &&
      outgoingCookieMap.get(selectedCredName) === selectedCredValue
    );

    const requestFingerprint = {
      selectedCredentialName: explicitSapisidCred?.name || 'NONE',
      selectedCredentialDomain: explicitSapisidCred?.domain || 'UNKNOWN',
      selectedCredentialScope: explicitSapisidCred?.scope || (explicitSapisidCred?.domain?.includes('google.com') ? 'google' : 'youtube'),
      isCredentialInCookieHeader: isExactCredentialInCookieHeader,
      hasYouTubeSapisidInCookieHeader,
      outgoingCookieNames: exactCookieNames,
      hasAuthorizationHeader: Boolean(authHeader),
      hasOriginHeader: Boolean(headers.Origin),
      hasRefererHeader: Boolean(headers.Referer),
      clientName: WEB_REMIX_CLIENT.xYouTubeClientName,
      clientVersion: WEB_REMIX_CLIENT.clientVersion
    };

    let res;
    try {
      const fetchFn = typeof this._accountSwitcherTransport === 'function' ? this._accountSwitcherTransport : globalThis.fetch;
      res = await fetchFn(`${WEB_REMIX_CLIENT.origin}/getAccountSwitcherEndpoint?prettyPrint=false`, {
        method: 'GET',
        headers,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
      });
    } catch (netErr) {
      const err = new Error(`Network failure contacting Account Switcher: ${netErr.message}`);
      err.code = 'AUTH_REQUEST_FAILED';
      err.stage = 'network';
      err.status = 502;
      err.requestFingerprint = requestFingerprint;
      throw err;
    }

    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      let errorBodySample = '';
      let diagnosticReadError = null;

      try {
        if (res) errorBodySample = await this._readBoundedStream(res, 8192);
      } catch (readErr) {
        diagnosticReadError = readErr.message;
      }

      // Safe upstream error diagnostics extraction
      let upstreamDiagnostic = null;
      const contentType = (res?.headers?.get?.('content-type') || '').toLowerCase();

      if (errorBodySample && (contentType.includes('application/json') || errorBodySample.trim().startsWith('{') || errorBodySample.trim().startsWith(")]}'"))) {
        let cleanJsonText = errorBodySample.trim();
        if (cleanJsonText.startsWith(")]}'")) cleanJsonText = cleanJsonText.slice(4).trim();
        try {
          const parsed = JSON.parse(cleanJsonText);
          const errObj = parsed.error || parsed;
          upstreamDiagnostic = {
            contentType: 'application/json',
            code: errObj.code || null,
            status: errObj.status || null,
            message: typeof errObj.message === 'string' ? errObj.message.slice(0, 200).replace(/(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|SID|SSID)=[^;\s&]+/gi, '[REDACTED]') : null,
            reasons: Array.isArray(errObj.errors) ? errObj.errors.slice(0, 5).map(e => ({ reason: e.reason, location: e.location })) : []
          };
        } catch (_) {
          upstreamDiagnostic = { contentType: 'application/json', isMalformed: true };
        }
      } else if (contentType.includes('text/html') || errorBodySample.includes('<html')) {
        upstreamDiagnostic = {
          contentType: 'text/html',
          isHtml: true,
          summary: 'Non-JSON upstream error response'
        };
      }

      const err = new Error(`Account Switcher rejected session with HTTP ${status}`);
      err.code = 'ACCOUNT_SWITCHER_HTTP_REJECTED';
      err.stage = 'endpoint_response';
      err.upstreamStatus = status;
      err.status = (status === 401 || status === 403) ? status : 502;
      err.upstreamDiagnostic = upstreamDiagnostic;
      err.diagnosticReadError = diagnosticReadError;
      err.requestFingerprint = requestFingerprint;
      throw err;
    }

    let rawText;
    try {
      // Read at most 1 MB for success body
      rawText = await this._readBoundedStream(res, 1048576);
    } catch (readErr) {
      readErr.status = 502;
      readErr.requestFingerprint = requestFingerprint;
      throw readErr;
    }

    // Safely strip anti-XSSI prefix )]}' if present
    let jsonText = (rawText || '').trim();
    if (jsonText.startsWith(")]}'")) {
      jsonText = jsonText.slice(4).trim();
    }

    let payload;
    try {
      payload = JSON.parse(jsonText);
    } catch (parseErr) {
      const err = new Error('Failed to parse Account Switcher JSON response');
      err.code = 'MALFORMED_AUTH_RESPONSE';
      err.stage = 'json_parsing';
      err.status = 502;
      err.requestFingerprint = requestFingerprint;
      throw err;
    }

    if (!payload || payload.code !== 'SUCCESS') {
      const codeVal = payload ? payload.code : 'EMPTY_RESPONSE';
      const err = new Error(`Account Switcher returned status code: ${codeVal}`);
      err.code = 'VERIFICATION_CODE_REJECTED';
      err.stage = 'verification_code';
      err.status = 502;
      err.requestFingerprint = requestFingerprint;
      throw err;
    }

    // Exact Account Switcher JSON Path: payload.data.contents
    const sections = payload.data?.contents || [];
    const candidateAccounts = [];

    for (const section of sections) {
      const secListContents = section?.accountSectionListRenderer?.contents || [];
      for (const itemSection of secListContents) {
        const itemContents = itemSection?.accountItemSectionRenderer?.contents || [];
        for (const entry of itemContents) {
          const accountItem = entry?.accountItem || entry?.accountItemRenderer;
          if (!accountItem) continue;

          // P0-1: AccountInfo only requires accountName.simpleText
          const accountName = accountItem.accountName?.simpleText || accountItem.accountName?.runs?.[0]?.text || '';
          if (!accountName || !accountName.trim()) continue;

          const handle = accountItem.channelHandle?.simpleText || accountItem.email?.simpleText || '';
          const avatarUrl = accountItem.accountPhoto?.thumbnails?.[0]?.url || '';
          const isSelected = Boolean(accountItem.isSelected);
          const hasChannel = Boolean(accountItem.hasChannel);

          const tokens = accountItem.serviceEndpoint?.selectActiveIdentityEndpoint?.supportedTokens || [];
          const pageIdTokenObj = tokens.find(t => t?.pageIdToken)?.pageIdToken || null;
          const accountSigninTokenObj = tokens.find(t => t?.accountSigninToken)?.accountSigninToken || null;
          const accountStateTokenObj = tokens.find(t => t?.accountStateToken)?.accountStateToken || null;

          const signinUrl = accountSigninTokenObj?.signinUrl || '';
          let signinUrlAuthUser = null;
          let signinUrlPageId = null;

          if (signinUrl) {
            try {
              const parsedUrl = new URL(signinUrl, 'https://music.youtube.com');
              const au = parsedUrl.searchParams.get('authuser');
              if (au !== null && au !== '') {
                const parsedAu = Number(au);
                if (Number.isFinite(parsedAu)) signinUrlAuthUser = parsedAu;
              }
              const pid = parsedUrl.searchParams.get('pageid');
              if (pid && typeof pid === 'string' && pid.trim()) {
                signinUrlPageId = pid.trim();
              }
            } catch (_) {}
          }

          // Identity resolution:
          // 1. Prefer onBehalfOfParameter for pageId
          // 2. Otherwise use pageIdToken.pageId
          // 3. Otherwise use valid pageid query parameter from signinUrl
          // 4. Keep pageId null when none exists (never fabricate or substitute Gaia ID)
          const resolvedPageId = accountItem.onBehalfOfParameter ||
            pageIdTokenObj?.pageId ||
            signinUrlPageId ||
            null;

          const resolvedAuthUser = signinUrlAuthUser ?? 0;
          const obfuscatedGaiaId = accountStateTokenObj?.obfuscatedGaiaId || null;
          const tokenHasChannel = accountStateTokenObj?.hasChannel ?? hasChannel;
          const isMerged = accountStateTokenObj?.isMerged ?? false;

          candidateAccounts.push({
            name: accountName.trim(),
            handle: handle.trim(),
            avatarUrl: avatarUrl,
            pageId: resolvedPageId,
            authUser: resolvedAuthUser,
            obfuscatedGaiaId: obfuscatedGaiaId,
            isSelected: isSelected,
            hasChannel: Boolean(tokenHasChannel),
            isMerged: Boolean(isMerged)
          });
        }
      }
    }

    // Account selection rules
    if (candidateAccounts.length === 0) {
      const err = new Error('Account Switcher did not return valid account identity entries');
      err.code = 'NO_ACCOUNT_RETURNED';
      err.stage = 'identity_extraction';
      err.status = 502;
      err.requestFingerprint = requestFingerprint;
      throw err;
    }

    // P0-3: If explicit selectedCandidate is passed from pending candidate confirmation, use it directly!
    let chosen = options.selectedCandidate || null;

    if (!chosen && options.selectedAccountId) {
      chosen = candidateAccounts.find(c => c.pageId === options.selectedAccountId || c.name === options.selectedAccountId);
    }

    // P0-1: If candidateAccounts has more than 1 candidate, ALWAYS throw AMBIGUOUS_ACCOUNT_SELECTION
    // unless explicit candidate selection was requested!
    if (!chosen) {
      if (candidateAccounts.length > 1) {
        const err = new Error('Multiple accounts returned. Please select an active account.');
        err.code = 'AMBIGUOUS_ACCOUNT_SELECTION';
        err.stage = 'identity_resolution';
        err.status = 409;
        err.candidates = candidateAccounts.map((c, idx) => ({
          index: idx,
          name: c.name,
          handle: c.handle,
          avatarUrl: c.avatarUrl,
          pageId: c.pageId,
          authUser: c.authUser,
          isSelected: c.isSelected
        }));
        err.requestFingerprint = requestFingerprint;
        throw err;
      }
      chosen = candidateAccounts[0];
    }

    // P0-2: Separate upstream identity from local account ID
    // pageId: genuine upstream value or null (never fabricate)
    // identityType: brand_channel if pageId exists, otherwise google_account
    // candidates: attach candidate list to returned verified profile
    return {
      name: chosen.name,
      handle: chosen.handle || '',
      avatarUrl: chosen.avatarUrl || '',
      pageId: chosen.pageId || null,
      identityType: chosen.pageId ? 'brand_channel' : 'google_account',
      authUser: chosen.authUser ?? 0,
      sapisid: sapisidCred.value,
      candidates: candidateAccounts.map((c, idx) => ({
        index: idx,
        name: c.name,
        handle: c.handle,
        avatarUrl: c.avatarUrl,
        pageId: c.pageId,
        authUser: c.authUser,
        isSelected: c.isSelected
      }))
    };
  }

    // Intercept cookies string from redirect (contains SAPISID, SID, SSID, etc.)
  async addAccountFromCookie(cookieString, options = {}) {
    if (!cookieString || typeof cookieString !== 'string') {
      const err = new Error('Invalid cookie payload');
      err.code = 'MISSING_COOKIE';
      err.stage = 'validation';
      err.status = 400;
      throw err;
    }

    const explicitSapisidCred = options.sapisidCredential || null;

    // Phase 3: Primary verification via getAccountSwitcherEndpoint
    let verifiedProfile = null;
    try {
      verifiedProfile = await this.verifySessionWithAccountSwitcher(cookieString, explicitSapisidCred, options);
    } catch (asErr) {
      // Explicit allowlist for fallback:
      // Fallback is ONLY permitted for genuine network failure or upstream 5xx
      const isEligible5xx = asErr.code === 'ACCOUNT_SWITCHER_HTTP_REJECTED' && asErr.upstreamStatus >= 500 && asErr.upstreamStatus < 600;
      const isEligibleTransient = asErr.code === 'AUTH_REQUEST_FAILED' || asErr.code === 'STREAM_READ_ERROR' || isEligible5xx;

      if (!isEligibleTransient) {
        logger.log('warn', `ytm-auth: Account Switcher rejected session (${asErr.code || 'UNKNOWN'}). Upstream status: ${asErr.upstreamStatus || asErr.status}. Fallback disbarred.`);
        throw asErr;
      }

      logger.log('warn', `ytm-auth: Account Switcher verification failed with transient error (${asErr.code}): ${asErr.message}. Attempting Innertube fallback.`);
      
      // Secondary fallback to Innertube only for eligible transient failures
      let yt;
      try {
        yt = await Innertube.create({ cookie: cookieString });
      } catch (e) {
        logger.log('error', `ytm-auth: Innertube session initialization failed: ${e.message.replace(/(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|SID|SSID)=[^;\s&]+/gi, '[REDACTED]')}`);
        asErr.fallbackError = { code: 'INNERTUBE_INIT_FAILED', stage: 'fallback_init' };
        throw asErr;
      }

      let accountInfo = null;
      try {
        accountInfo = await yt.account.getInfo();
      } catch (e) {
        logger.log('error', `ytm-auth: getInfo failed: ${e.message.replace(/(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|SID|SSID)=[^;\s&]+/gi, '[REDACTED]')}`);
        asErr.fallbackError = { code: 'ACCOUNT_LOOKUP_FAILED', stage: 'fallback_lookup' };
        throw asErr;
      }

      if (!accountInfo) {
        asErr.fallbackError = { code: 'NO_ACCOUNT_RETURNED', stage: 'fallback_lookup' };
        throw asErr;
      }

      let channelId = '';
      let name = '';
      let handle = '';
      let avatarUrl = '';

      if (accountInfo.contents && accountInfo.contents.length > 0) {
        const primary = accountInfo.contents[0];
        channelId = primary.endpoint?.browse_endpoint?.browse_id || primary.id || '';
        name = primary.title?.text || primary.name || '';
        if (primary.thumbnail?.length > 0) {
          avatarUrl = primary.thumbnail[0].url || '';
        }
      }

      if (!channelId || channelId === 'unknown') {
        asErr.fallbackError = { code: 'NO_ACCOUNT_RETURNED', stage: 'fallback_identity' };
        throw asErr;
      }

      verifiedProfile = {
        id: channelId,
        name: name || 'YouTube User',
        handle: handle,
        avatarUrl: avatarUrl,
        pageId: null,
        authUser: 0,
        sapisid: null
      };
      this.activeClient = yt;
    }

    // Increment epoch immediately after profile verification succeeds, before mutating state
    this.epoch += 1;

    // P0-2: Re-link matching logic:
    // 1. Match by genuine pageId when present
    // 2. Otherwise match by non-empty normalized handle and authUser
    // 3. If neither available or no match, generate fresh Eclipse local UUID
    let existingIndex = -1;
    if (verifiedProfile.pageId) {
      existingIndex = this.accounts.findIndex(a => a.pageId === verifiedProfile.pageId);
    } else if (verifiedProfile.handle && verifiedProfile.handle.trim()) {
      const targetHandle = verifiedProfile.handle.trim().toLowerCase();
      existingIndex = this.accounts.findIndex(a => !a.pageId && a.handle && a.handle.trim().toLowerCase() === targetHandle && (a.authUser ?? 0) === (verifiedProfile.authUser ?? 0));
    }

    let localAccountId;
    if (existingIndex >= 0) {
      localAccountId = this.accounts[existingIndex].id;
    } else {
      localAccountId = (typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : (() => {
            const buf = crypto.randomBytes(16);
            buf[6] = (buf[6] & 0x0f) | 0x40; // Version 4
            buf[8] = (buf[8] & 0x3f) | 0x80; // Variant 10xx
            const hex = buf.toString('hex');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
          })();
    }

    const newAccount = {
      id: localAccountId,
      name: verifiedProfile.name || 'YouTube User',
      handle: verifiedProfile.handle || '',
      avatarUrl: verifiedProfile.avatarUrl || '',
      pageId: verifiedProfile.pageId || null,
      identityType: verifiedProfile.identityType || (verifiedProfile.pageId ? 'brand_channel' : 'google_account'),
      authUser: verifiedProfile.authUser ?? 0,
      candidates: verifiedProfile.candidates || [],
      cookie: cookieString,
      isDefault: existingIndex >= 0 ? Boolean(this.accounts[existingIndex].isDefault) : (this.accounts.length === 0),
      lastSync: Date.now()
    };

    if (existingIndex >= 0) {
      this.accounts[existingIndex] = { ...this.accounts[existingIndex], ...newAccount };
    } else {
      this.accounts.push(newAccount);
    }

    const saveOk = await this.saveAccounts();
    if (!saveOk) {
      if (existingIndex >= 0) {
        await this.loadAccounts();
      } else {
        this.accounts.pop();
      }
      if (this._lastSaveError && (
        this._lastSaveError.code === 'SECURE_STORAGE_UNAVAILABLE' ||
        this._lastSaveError.code === 'MASTER_KEY_RECOVERY_REQUIRED' ||
        this._lastSaveError.code === 'CORRUPTED_VAULT'
      )) {
        throw this._lastSaveError;
      }
      const err = new Error('Failed to persist authenticated YouTube account to disk');
      err.code = 'PERSISTENCE_FAILED';
      err.stage = 'persistence';
      throw err;
    }

    return this.getSanitizedAccount(newAccount);
  }

  getAccounts() {
    // Return sanitized accounts (without exposing raw session cookies to frontend)
    return this.accounts.map(acc => ({
      id: acc.id,
      name: acc.name,
      handle: acc.handle,
      avatarUrl: acc.avatarUrl,
      pageId: acc.pageId || null,
      identityType: acc.identityType || (acc.pageId ? 'brand_channel' : 'google_account'),
      authUser: acc.authUser ?? 0,
      isDefault: !!acc.isDefault,
      lastSync: acc.lastSync
    }));
  }

  getDefaultAccount() {
    return this.accounts.find(a => a.isDefault) || this.accounts[0] || null;
  }

  setDefaultAccount(id) {
    let found = false;
    for (const acc of this.accounts) {
      if (acc.id === id) {
        acc.isDefault = true;
        found = true;
      } else {
        acc.isDefault = false;
      }
    }
    if (found) {
      this.epoch += 1;
      this.saveAccounts().catch(e => logger.log('error', `ytm-auth: setDefaultAccount save failed: ${e.message}`));
      this.activeClient = null; // Re-create client on next demand
    }
    return found;
  }

  async clearAllAccounts() {
    this.accounts = [];
    this.activeClient = null;
    this.epoch += 1;
    const saveOk = await this.saveAccounts();
    return saveOk;
  }

  removeAccount(id) {
    const idx = this.accounts.findIndex(a => a.id === id);
    if (idx >= 0) {
      this.accounts.splice(idx, 1);
      if (this.accounts.length > 0 && !this.accounts.some(a => a.isDefault)) {
        this.accounts[0].isDefault = true;
      }
      this.epoch += 1;
      this.saveAccounts().catch(e => logger.log('error', `ytm-auth: removeAccount save failed: ${e.message}`));
      this.activeClient = null;
      return true;
    }
    return false;
  }

  async getActiveClient() {
    if (this.activeClient) return this.activeClient;
    const defaultAcc = this.getDefaultAccount();
    if (!defaultAcc || !defaultAcc.cookie) {
      this.activeClient = await Innertube.create();
    } else {
      this.activeClient = await Innertube.create({
        cookie: defaultAcc.cookie
      });
    }
    return this.activeClient;
  }

  // Fetch user playlists and liked songs from YouTube Music
  async getUserLibrary() {
    const defaultAcc = this.getDefaultAccount();
    if (!defaultAcc) {
      return { success: false, error: 'No authenticated YouTube Music account' };
    }

    const client = await this.getActiveClient();
    try {
      const library = await client.music.getLibrary();
      const playlists = [];
      
      if (library && library.playlists) {
        for (const pl of library.playlists) {
          playlists.push({
            id: pl.id,
            title: pl.title?.text || pl.title || 'Untitled',
            itemCount: pl.item_count || pl.song_count || 0,
            thumbnail: pl.thumbnails?.[0]?.url || ''
          });
        }
      }

      return {
        success: true,
        user: {
          id: defaultAcc.id,
          name: defaultAcc.name,
          avatarUrl: defaultAcc.avatarUrl
        },
        playlists: playlists
      };
    } catch (e) {
      logger.log('error', `ytm-auth: Failed to fetch library: ${e.message}`);
      return { success: false, error: e.message };
    }
  }

  // Backward-compatible method aliases for route controllers
  getLoginUrl() {
    return this.getGoogleLoginUrl();
  }

  listAccounts() {
    return this.getAccounts();
  }

  getActiveAccount() {
    const raw = this.getDefaultAccount();
    return raw ? this.getSanitizedAccount(raw) : null;
  }

  getRawActiveAccount() {
    return this.getDefaultAccount();
  }

  getSanitizedAccount(account) {
    if (!account) return null;
    const { cookie, ...sanitized } = account;
    return sanitized;
  }

  async authenticateWithCookie(cookieString, options = {}) {
    return await this.addAccountFromCookie(cookieString, options);
  }

  switchAccount(id) {
    const ok = this.setDefaultAccount(id);
    return ok ? this.getActiveAccount() : null;
  }

  _buildSapisidHeaders(cookieString, origin = 'https://music.youtube.com') {
    if (!cookieString || typeof cookieString !== 'string') return null;
    const authorization = buildSapisidAuthorizationHeader(cookieString, { origin });
    if (!authorization) return null;
    const defaultAcc = this.getDefaultAccount();
    const headers = {
      'Cookie': cookieString,
      'Authorization': authorization,
      'Origin': origin,
      'X-Origin': origin,
      'X-Goog-AuthUser': String(defaultAcc?.authUser ?? 0),
      'Content-Type': 'application/json'
    };
    if (defaultAcc?.pageId) {
      headers['X-Goog-PageId'] = String(defaultAcc.pageId).trim();
    }
    return headers;
  }

  async _callInnerTubeMutation(endpoint, bodyPayload = {}) {
    const defaultAcc = this.getDefaultAccount();
    if (!defaultAcc || !defaultAcc.cookie) {
      return {
        success: false,
        authenticated: false,
        endpoint,
        payload: bodyPayload,
        error: 'No authenticated YouTube Music account'
      };
    }

    const headers = this._buildSapisidHeaders(defaultAcc.cookie);
    const requestBody = {
      context: {
        client: {
          clientName: WEB_REMIX_CLIENT.clientName,
          clientVersion: WEB_REMIX_CLIENT.clientVersion,
          hl: 'en',
          gl: 'US'
        }
      },
      ...bodyPayload
    };

    if (typeof this._mutationTransport === 'function') {
      return await this._mutationTransport(endpoint, requestBody, headers);
    }

    try {
      if (this.activeClient && this.activeClient.actions && typeof this.activeClient.actions.execute === 'function') {
        const res = await this.activeClient.actions.execute(`/${endpoint}`, { ...bodyPayload, client: 'YTMUSIC' });
        return {
          success: true,
          authenticated: true,
          endpoint,
          payload: bodyPayload,
          data: res?.data || res || {}
        };
      }
    } catch (_) {}

    if (typeof globalThis.fetch === 'function' && headers) {
      try {
        const res = await globalThis.fetch(`https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
        });
        const data = await res.json().catch(() => ({}));
        return {
          success: res.ok,
          authenticated: true,
          status: res.status,
          endpoint,
          payload: bodyPayload,
          data
        };
      } catch (err) {
        return {
          success: false,
          authenticated: true,
          endpoint,
          payload: bodyPayload,
          error: err.message
        };
      }
    }

    return {
      success: true,
      authenticated: true,
      endpoint,
      payload: bodyPayload,
      queued: true
    };
  }

  async rateTrack(videoId, rating = 'LIKE') {
    const vid = String(videoId || '').trim();
    if (!vid) throw new Error('Missing videoId');
    const normRating = String(rating || 'LIKE').toUpperCase().trim();
    let endpoint = 'like/like';
    if (normRating === 'DISLIKE') {
      endpoint = 'like/dislike';
    } else if (normRating === 'INDIFFERENT' || normRating === 'NONE' || normRating === 'REMOVE') {
      endpoint = 'like/removelike';
    }
    const res = await this._callInnerTubeMutation(endpoint, {
      target: { videoId: vid }
    });
    return {
      ...res,
      videoId: vid,
      rating: normRating
    };
  }

  async createCloudPlaylist(title, description = '', privacyStatus = 'PRIVATE', videoIds = []) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new Error('Missing playlist title');
    const cleanPrivacy = ['PUBLIC', 'UNLISTED', 'PRIVATE'].includes(String(privacyStatus || '').toUpperCase())
      ? String(privacyStatus).toUpperCase()
      : 'PRIVATE';
    const cleanVideos = Array.isArray(videoIds) ? videoIds.map(v => String(v || '').trim()).filter(Boolean) : [];
    const payload = {
      title: cleanTitle,
      description: String(description || ''),
      privacyStatus: cleanPrivacy
    };
    if (cleanVideos.length > 0) {
      payload.videoIds = cleanVideos;
    }
    const res = await this._callInnerTubeMutation('playlist/create', payload);
    return {
      ...res,
      playlistId: res.data?.playlistId || null,
      title: cleanTitle,
      privacyStatus: cleanPrivacy
    };
  }

  async editCloudPlaylist(playlistId, actions = []) {
    const rawId = String(playlistId || '').trim();
    if (!rawId) throw new Error('Missing playlistId');
    const cleanPlaylistId = rawId.startsWith('VL') ? rawId.slice(2) : rawId;
    if (!Array.isArray(actions) || actions.length === 0) {
      throw new Error('Missing playlist edit actions');
    }
    const validActions = new Set([
      'ACTION_ADD_VIDEO',
      'ACTION_REMOVE_VIDEO',
      'ACTION_MOVE_VIDEO_BEFORE',
      'ACTION_SET_PLAYLIST_NAME',
      'ACTION_SET_PLAYLIST_DESCRIPTION'
    ]);
    const formattedActions = actions.map(act => {
      const actionType = String(act.action || '').trim();
      if (!validActions.has(actionType)) {
        throw new Error(`Unsupported playlist action: ${actionType}`);
      }
      const entry = { action: actionType };
      if (act.addedVideoId || act.videoId) {
        if (actionType === 'ACTION_ADD_VIDEO') entry.addedVideoId = String(act.addedVideoId || act.videoId);
        if (actionType === 'ACTION_REMOVE_VIDEO') entry.removedVideoId = String(act.removedVideoId || act.videoId);
      }
      if (act.removedVideoId) entry.removedVideoId = String(act.removedVideoId);
      if (act.setVideoId) entry.setVideoId = String(act.setVideoId);
      if (act.movedSetVideoIdSuccessor) entry.movedSetVideoIdSuccessor = String(act.movedSetVideoIdSuccessor);
      if (act.playlistName !== undefined) entry.playlistName = String(act.playlistName);
      if (act.playlistDescription !== undefined) entry.playlistDescription = String(act.playlistDescription);
      return entry;
    });
    const res = await this._callInnerTubeMutation('browse/edit_playlist', {
      playlistId: cleanPlaylistId,
      actions: formattedActions
    });
    return {
      ...res,
      playlistId: cleanPlaylistId,
      actions: formattedActions
    };
  }

  async setArtistSubscription(channelId, subscribe = true) {
    const cid = String(channelId || '').trim();
    if (!cid) throw new Error('Missing channelId');
    const isSub = Boolean(subscribe);
    const endpoint = isSub ? 'subscription/subscribe' : 'subscription/unsubscribe';
    const res = await this._callInnerTubeMutation(endpoint, {
      channelIds: [cid]
    });
    return {
      ...res,
      channelId: cid,
      subscribed: isSub
    };
  }

  async reportPlaybackTelemetry(videoId, watchedSeconds = 0) {
    const vid = String(videoId || '').trim();
    if (!vid) throw new Error('Missing videoId');
    const sec = Math.max(0, Number(watchedSeconds) || 0);
    const cpn = crypto.randomBytes(8).toString('hex');
    const res = await this._callInnerTubeMutation('player/heartbeat', {
      videoId: vid,
      cpn,
      playbackContext: {
        contentPlaybackContext: {
          currentTimeSeconds: Math.round(sec)
        }
      }
    });
    return {
      ...res,
      videoId: vid,
      watchedSeconds: sec
    };
  }

  _absorbYouTubeSetCookies(existingCookieStr, setCookieHeaders, nowMs = this._clock()) {
    if (!Array.isArray(setCookieHeaders) || setCookieHeaders.length === 0) {
      return { cookie: existingCookieStr, updated: false };
    }
    const cookieMap = new Map();
    for (const part of String(existingCookieStr || '').split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      cookieMap.set(trimmed.slice(0, eqIdx).trim(), trimmed.slice(eqIdx + 1).trim());
    }

    let updated = false;
    for (const rawHeader of setCookieHeaders) {
      if (!rawHeader || typeof rawHeader !== 'string') continue;
      const segments = rawHeader.split(';').map(s => s.trim()).filter(Boolean);
      if (segments.length === 0) continue;
      const first = segments[0];
      const eqIdx = first.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = first.slice(0, eqIdx).trim();
      const value = first.slice(eqIdx + 1).trim();
      if (!name || !value) continue;

      let domain = null;
      let expired = false;
      for (let i = 1; i < segments.length; i++) {
        const seg = segments[i];
        if (/^domain=/i.test(seg)) {
          domain = seg.slice(7).trim().toLowerCase().replace(/^\.+/, '');
        } else if (/^max-age=/i.test(seg)) {
          const maxAge = Number(seg.slice(8).trim());
          if (!Number.isFinite(maxAge) || maxAge <= 0) {
            expired = true;
          }
        } else if (/^expires=/i.test(seg)) {
          const expMs = Date.parse(seg.slice(8).trim());
          if (Number.isFinite(expMs) && expMs <= nowMs) {
            expired = true;
          }
        }
      }
      // Accept ONLY YouTube-wide Domain (youtube.com / .youtube.com); reject host-only, accounts.youtube.com, .google.com, etc.
      if (expired || domain !== 'youtube.com') {
        continue;
      }

      if (cookieMap.get(name) !== value) {
        cookieMap.set(name, value);
        updated = true;
      }
    }

    if (!updated) {
      return { cookie: existingCookieStr, updated: false };
    }
    const nextCookie = Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    return { cookie: nextCookie, updated: true };
  }

  async _verifySessionForRevocation(capturedCookie, opts = {}) {
    if (typeof opts.checkSessionImpl === 'function') {
      return await opts.checkSessionImpl(capturedCookie);
    }
    try {
      await this.verifySessionWithAccountSwitcher(capturedCookie, null, opts);
      return { signedIn: true };
    } catch (err) {
      const code = err && err.code;
      const status = err && (err.upstreamStatus || err.status);
      if (code === 'NO_ACCOUNT_RETURNED' || code === 'ACCOUNT_SWITCHER_UNAUTHENTICATED' || status === 401) {
        return { signedIn: false, notSignedIn: true };
      }
      return { signedIn: null, transient: true, error: err };
    }
  }

  rotateSession(opts = {}) {
    const startEpoch = this.epoch;
    const activeAcc = this.getDefaultAccount();
    if (!activeAcc || !activeAcc.cookie) {
      return Promise.resolve({ ok: false, reason: 'no_account', epoch: this.epoch });
    }
    const targetAccountId = activeAcc.id;
    const capturedCookie = activeAcc.cookie;
    const inflightKey = `${targetAccountId}:${startEpoch}`;

    if (this._inflightRotations.has(inflightKey)) {
      return this._inflightRotations.get(inflightKey);
    }

    const force = !!opts.force;
    const throttleMs = typeof opts.throttleMs === 'number' ? opts.throttleMs : YtmAuthManager.ROTATION_THROTTLE_MS;
    if (!force && this._lastRotationAt > 0 && (this._clock() - this._lastRotationAt) < throttleMs) {
      return Promise.resolve({ ok: true, throttled: true, epoch: this.epoch });
    }

    const run = async () => {
      const fetchFn = opts.fetchImpl || this._fetchImpl || globalThis.fetch;
      if (typeof fetchFn !== 'function') {
        return { ok: false, transient: true, reason: 'no_fetch', epoch: this.epoch };
      }

      const ua = (WEB_REMIX_CLIENT && WEB_REMIX_CLIENT.USER_AGENT)
        || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
      const headers = {
        'Cookie': capturedCookie,
        'User-Agent': ua,
        'Origin': 'https://accounts.youtube.com',
        'Content-Type': 'application/json'
      };

      let res;
      try {
        res = await fetchFn('https://accounts.youtube.com/RotateCookies', {
          method: 'POST',
          headers,
          body: '[000,"-0000000000000000000"]'
        });
      } catch (_) {
        const currentActive = this.getDefaultAccount();
        if (this.epoch !== startEpoch || !currentActive || currentActive.id !== targetAccountId) {
          return { ok: false, stale: true, epoch: this.epoch };
        }
        return { ok: false, transient: true, status: 0, epoch: this.epoch };
      }

      const currentActive = this.getDefaultAccount();
      if (this.epoch !== startEpoch || !currentActive || currentActive.id !== targetAccountId) {
        return { ok: false, stale: true, epoch: this.epoch };
      }

      if (res.status === 401) {
        const check = await this._verifySessionForRevocation(capturedCookie, opts);
        const stillActive = this.getDefaultAccount();
        if (this.epoch !== startEpoch || !stillActive || stillActive.id !== targetAccountId) {
          return { ok: false, stale: true, epoch: this.epoch };
        }
        if (check && check.signedIn === true) {
          this._revocationSuspicion.delete(targetAccountId);
          return { ok: false, transient: true, status: 401, suspicionCancelled: true, epoch: this.epoch };
        }
        if (check && check.notSignedIn === true) {
          const nowMs = this._clock();
          const prev = this._revocationSuspicion.get(targetAccountId);
          if (!prev || prev.epoch !== startEpoch) {
            this._revocationSuspicion.set(targetAccountId, { firstAt: nowMs, epoch: startEpoch });
            return { ok: false, transient: true, status: 401, revocationSuspected: true, epoch: this.epoch };
          }
          if ((nowMs - prev.firstAt) >= 60000) {
            this._revocationSuspicion.delete(targetAccountId);
            this.removeAccount(targetAccountId);
            return { ok: false, revoked: true, signedOut: true, status: 401, epoch: this.epoch };
          }
          return { ok: false, transient: true, status: 401, revocationSuspected: true, epoch: this.epoch };
        }
        return { ok: false, transient: true, status: 401, epoch: this.epoch };
      }

      if (res.status === 403 || res.status === 429 || res.status >= 500 || !res.ok) {
        return { ok: false, transient: true, status: res.status, epoch: this.epoch };
      }

      this._revocationSuspicion.delete(targetAccountId);
      this._lastRotationAt = this._clock();

      let setCookieHeaders = [];
      if (res.headers && typeof res.headers.getSetCookie === 'function') {
        setCookieHeaders = res.headers.getSetCookie();
      } else if (res.headers && typeof res.headers.get === 'function') {
        const single = res.headers.get('set-cookie');
        if (single) setCookieHeaders = [single];
      }

      const { cookie: nextCookie, updated } = this._absorbYouTubeSetCookies(currentActive.cookie, setCookieHeaders, this._clock());
      if (updated) {
        currentActive.cookie = nextCookie;
        currentActive.lastSync = this._clock();
        this.activeClient = null;
        const persisted = await this.saveAccounts();
        return { ok: true, updated: true, persisted: Boolean(persisted), epoch: this.epoch };
      }

      return { ok: true, updated: false, persisted: true, epoch: this.epoch };
    };

    const promise = run().finally(() => {
      this._inflightRotations.delete(inflightKey);
    });
    this._inflightRotations.set(inflightKey, promise);
    return promise;
  }

  startRotationTimer(intervalMs = 10 * 60 * 1000) {
    if (this._rotationTimer) {
      return this._rotationTimer;
    }
    this._rotationTimer = setInterval(() => {
      if (!this.getDefaultAccount()) return;
      this.rotateSession().catch(() => {});
    }, intervalMs);
    if (this._rotationTimer && typeof this._rotationTimer.unref === 'function') {
      this._rotationTimer.unref();
    }
    return this._rotationTimer;
  }

  stopRotationTimer() {
    if (this._rotationTimer) {
      clearInterval(this._rotationTimer);
      this._rotationTimer = null;
    }
  }
}

YtmAuthManager.ROTATION_THROTTLE_MS = 60000;

module.exports = YtmAuthManager;
