'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VAULT_SCHEMA_VERSION = 3;
const DEFAULT_PROVIDER_ID = 'spotify';
const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const FORBIDDEN_PROVIDER_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function validateProviderId(providerId) {
  if (typeof providerId !== 'string' || !PROVIDER_ID_RE.test(providerId) || FORBIDDEN_PROVIDER_IDS.has(providerId)) {
    throw new Error('Invalid vault provider ID');
  }
  return providerId;
}

function cloneValue(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item, seen));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROVIDER_IDS.has(key)) continue;
    const v = value[key];
    if (v !== undefined && typeof v !== 'function' && typeof v !== 'symbol') {
      out[key] = cloneValue(v, seen);
    }
  }
  return out;
}

function isMultiAccountRecord(record) {
  return Boolean(record && typeof record === 'object' && !Array.isArray(record) && Array.isArray(record.accounts));
}

function deriveLegacyAccountId(record) {
  if (typeof record.accountId === 'string' && record.accountId.trim()) {
    return record.accountId.trim();
  }
  if (record.account && typeof record.account.id === 'string' && record.account.id.trim()) {
    return record.account.id.trim();
  }
  if (typeof record.id === 'string' && record.id.trim()) {
    return record.id.trim();
  }
  return 'legacy_spotify';
}

function isSingleSpotifyWebRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (Array.isArray(record.accounts)) return false;
  return record.authType === 'web_session' || (typeof record.spDc === 'string' && record.spDc.length > 0);
}

/**
 * Non-destructively converts a legacy single-record Spotify web session into
 * the multi-account-ready shape while preserving spDc for live verification.
 * Returns { record, migrated }.
 */
function normalizeSpotifyMultiAccountRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { record: null, migrated: false };
  }
  if (isMultiAccountRecord(record)) {
    const accounts = record.accounts
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      .map((item) => cloneValue(item));
    const hasActive = typeof record.activeAccountId === 'string' &&
      accounts.some((item) => item.id === record.activeAccountId);
    const activeAccountId = hasActive
      ? record.activeAccountId
      : (accounts.length > 0 && typeof accounts[0].id === 'string' ? accounts[0].id : null);
    return {
      record: {
        activeAccountId,
        accounts,
        ...(record.legacyMigrated ? { legacyMigrated: true } : {})
      },
      migrated: false
    };
  }
  if (!isSingleSpotifyWebRecord(record)) {
    return { record: cloneValue(record), migrated: false };
  }

  const accountId = deriveLegacyAccountId(record);
  const displayName = (record.account && typeof record.account.displayName === 'string' && record.account.displayName.trim())
    ? record.account.displayName.trim()
    : (typeof record.displayName === 'string' && record.displayName.trim() ? record.displayName.trim() : null);
  const avatarUrl = (record.account && typeof record.account.avatarUrl === 'string' && record.account.avatarUrl.trim())
    ? record.account.avatarUrl.trim()
    : (typeof record.avatarUrl === 'string' && record.avatarUrl.trim() ? record.avatarUrl.trim() : null);
  const spDc = typeof record.spDc === 'string' ? record.spDc : '';

  return {
    record: {
      activeAccountId: accountId,
      accounts: [
        {
          id: accountId,
          authType: 'web_session',
          mode: 'web',
          spDc,
          account: {
            id: accountId,
            displayName,
            avatarUrl
          },
          expired: Boolean(record.expired),
          lastVerifiedAt: Number.isFinite(record.lastVerifiedAt) ? record.lastVerifiedAt : null,
          needsVerification: true
        }
      ],
      legacyMigrated: true
    },
    migrated: true
  };
}

function sanitizeMigratedRecord(record, sourceVersion) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const next = cloneValue(record);
  delete next.clientSecret;
  const hasClientId = typeof next.clientId === 'string' && next.clientId.trim().length > 0;
  if (sourceVersion === 1 && hasClientId) {
    delete next.accessToken;
    delete next.expiresAt;
  }
  if (isSingleSpotifyWebRecord(next)) {
    return normalizeSpotifyMultiAccountRecord(next).record;
  }
  return next;
}

function createEmptyProviderMap() {
  return Object.create(null);
}

function copyProviderMap(source) {
  const map = createEmptyProviderMap();
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return map;
  }
  for (const key of Object.keys(source)) {
    if (!PROVIDER_ID_RE.test(key) || FORBIDDEN_PROVIDER_IDS.has(key)) continue;
    const value = source[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      map[key] = cloneValue(value);
    }
  }
  return map;
}

function toPlainProviderObject(map) {
  const plain = {};
  for (const key of Object.keys(map)) {
    if (!PROVIDER_ID_RE.test(key) || FORBIDDEN_PROVIDER_IDS.has(key)) continue;
    const value = map[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      plain[key] = cloneValue(value);
    }
  }
  return plain;
}

const VaultStatus = Object.freeze({
  OK: 'OK',
  EMPTY: 'EMPTY',
  UNSUPPORTED_STORAGE: 'UNSUPPORTED_STORAGE',
  UNAVAILABLE: 'UNAVAILABLE',
  DECRYPT_FAILED: 'DECRYPT_FAILED',
  CORRUPTED: 'CORRUPTED',
  IN_MEMORY_ONLY: 'IN_MEMORY_ONLY'
});

class ExternalSessionVault {
  constructor(options = {}) {
    this.vaultPath = typeof options.vaultPath === 'string' ? options.vaultPath : null;
    this.safeStorage = options.safeStorage || null;
    this.platform = options.platform || process.platform;
    this.allowInMemoryFallback = options.allowInMemoryFallback === true;
    this._memoryProviders = null;
  }

  checkStorageAvailability() {
    if (!this.safeStorage || typeof this.safeStorage.isEncryptionAvailable !== 'function') {
      return {
        available: false,
        reason: 'OS secure storage API is unavailable'
      };
    }

    let encryptedAvailable = false;
    try {
      encryptedAvailable = Boolean(this.safeStorage.isEncryptionAvailable());
    } catch (_) {
      encryptedAvailable = false;
    }

    if (!encryptedAvailable) {
      return {
        available: false,
        reason: 'OS credential encryption is not available'
      };
    }

    if (this.platform === 'linux') {
      if (typeof this.safeStorage.getSelectedStorageBackend === 'function') {
        let backend = null;
        try {
          backend = this.safeStorage.getSelectedStorageBackend();
        } catch (_) {
          backend = 'basic_text';
        }
        if (backend === 'basic_text') {
          return {
            available: false,
            reason: 'Linux keyring backend is basic_text; refusing plaintext storage'
          };
        }
      }
    }

    if (typeof this.safeStorage.encryptString !== 'function' || typeof this.safeStorage.decryptString !== 'function') {
      return {
        available: false,
        reason: 'OS secure storage encrypt/decrypt methods are unavailable'
      };
    }

    return { available: true, reason: null };
  }

  _writeProvidersEnvelope(providersMap) {
    const payloadObj = { providers: toPlainProviderObject(providersMap) };
    const plaintext = JSON.stringify(payloadObj);
    const encryptedRaw = this.safeStorage.encryptString(plaintext);
    const encryptedBuf = Buffer.from(encryptedRaw);
    if (encryptedBuf.length === 0) {
      throw new Error('OS secure storage returned empty ciphertext');
    }
    const envelope = {
      schemaVersion: VAULT_SCHEMA_VERSION,
      updatedAt: Date.now(),
      payload: encryptedBuf.toString('base64')
    };

    const dir = path.dirname(this.vaultPath);
    fs.mkdirSync(dir, { recursive: true });

    const tmpPath = `${this.vaultPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    const serialized = JSON.stringify(envelope);

    let fd;
    try {
      fd = fs.openSync(tmpPath, 'w', 0o600);
      try {
        fs.writeFileSync(fd, serialized, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch (_) {}
      fs.renameSync(tmpPath, this.vaultPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (_) {}
      throw err;
    }
  }

  _readAllProviders({ persistMigration = true } = {}) {
    if (this._memoryProviders) {
      return {
        ok: true,
        status: VaultStatus.IN_MEMORY_ONLY,
        persisted: false,
        migrated: false,
        providers: copyProviderMap(this._memoryProviders),
        storageWarning: 'Session is stored in memory only'
      };
    }

    if (!this.vaultPath || !fs.existsSync(this.vaultPath)) {
      return {
        ok: true,
        status: VaultStatus.EMPTY,
        persisted: false,
        migrated: false,
        providers: createEmptyProviderMap(),
        storageWarning: null
      };
    }

    const availability = this.checkStorageAvailability();
    if (!availability.available) {
      return {
        ok: false,
        status: VaultStatus.UNSUPPORTED_STORAGE,
        persisted: false,
        migrated: false,
        providers: createEmptyProviderMap(),
        storageWarning: availability.reason
      };
    }

    let raw;
    try {
      raw = fs.readFileSync(this.vaultPath, 'utf8');
    } catch (err) {
      // Do not quarantine on transient IO errors (EBUSY/EACCES/EIO); preserve the vault file.
      return {
        ok: false,
        status: VaultStatus.UNAVAILABLE,
        persisted: false,
        migrated: false,
        providers: createEmptyProviderMap(),
        error: err && err.code ? `Vault read failed (${err.code})` : 'Vault read failed',
        storageWarning: 'Stored session could not be read temporarily; original vault file was preserved'
      };
    }

    let sourceVersion;
    let encryptedBuf;
    try {
      const envelope = JSON.parse(raw);
      if (
        !envelope ||
        typeof envelope !== 'object' ||
        (envelope.schemaVersion !== 1 && envelope.schemaVersion !== 2 && envelope.schemaVersion !== VAULT_SCHEMA_VERSION) ||
        typeof envelope.payload !== 'string' ||
        !envelope.payload
      ) {
        throw new Error('Invalid vault envelope');
      }
      sourceVersion = envelope.schemaVersion;
      encryptedBuf = Buffer.from(envelope.payload, 'base64');
      if (encryptedBuf.length === 0) {
        throw new Error('Empty encrypted vault payload');
      }
    } catch (_) {
      const quarantinedPath = this._quarantineCorruptFile();
      return {
        ok: false,
        status: VaultStatus.CORRUPTED,
        persisted: false,
        migrated: false,
        providers: createEmptyProviderMap(),
        quarantinedPath,
        storageWarning: quarantinedPath
          ? 'Stored session envelope was corrupted and quarantined'
          : 'Stored session envelope was corrupted and preserved'
      };
    }

    let decrypted;
    try {
      decrypted = this.safeStorage.decryptString(encryptedBuf);
    } catch (_) {
      // Do not quarantine on decrypt failure (OS keyring/DPAPI may be locked or unavailable).
      return {
        ok: false,
        status: VaultStatus.DECRYPT_FAILED,
        persisted: false,
        migrated: false,
        providers: createEmptyProviderMap(),
        error: 'Vault decryption failed',
        storageWarning: 'Stored session could not be decrypted; original vault file was preserved'
      };
    }

    let decryptedPayload;
    try {
      decryptedPayload = JSON.parse(decrypted);
      if (!decryptedPayload || typeof decryptedPayload !== 'object' || Array.isArray(decryptedPayload)) {
        throw new Error('Invalid decrypted session payload');
      }
    } catch (_) {
      const quarantinedPath = this._quarantineCorruptFile();
      return {
        ok: false,
        status: VaultStatus.CORRUPTED,
        persisted: false,
        migrated: false,
        providers: createEmptyProviderMap(),
        quarantinedPath,
        storageWarning: quarantinedPath
          ? 'Stored session payload was corrupted and quarantined'
          : 'Stored session payload was corrupted and preserved'
      };
    }

    if (sourceVersion === 1 || sourceVersion === 2) {
      const migratedRecord = sanitizeMigratedRecord(decryptedPayload, sourceVersion);
      const providers = createEmptyProviderMap();
      if (migratedRecord) {
        providers[DEFAULT_PROVIDER_ID] = migratedRecord;
      }

      if (!persistMigration) {
        return {
          ok: true,
          status: VaultStatus.OK,
          persisted: true,
          migrated: true,
          providers,
          storageWarning: null
        };
      }

      try {
        this._writeProvidersEnvelope(providers);
        return {
          ok: true,
          status: VaultStatus.OK,
          persisted: true,
          migrated: true,
          providers,
          storageWarning: null
        };
      } catch (_) {
        // Non-destructive: preserve original v1/v2 file on disk if migration write fails.
        return {
          ok: true,
          status: VaultStatus.OK,
          persisted: false,
          migrated: false,
          providers,
          storageWarning: 'Vault migration could not be persisted; original vault file was preserved'
        };
      }
    }

    if (!decryptedPayload.providers || typeof decryptedPayload.providers !== 'object' || Array.isArray(decryptedPayload.providers)) {
      const quarantinedPath = this._quarantineCorruptFile();
      return {
        ok: false,
        status: VaultStatus.CORRUPTED,
        persisted: false,
        migrated: false,
        providers: createEmptyProviderMap(),
        quarantinedPath,
        storageWarning: quarantinedPath
          ? 'Stored session payload was corrupted and quarantined'
          : 'Stored session payload was corrupted and preserved'
      };
    }

    const providers = copyProviderMap(decryptedPayload.providers);
    let migrated = false;
    if (
      Object.prototype.hasOwnProperty.call(providers, DEFAULT_PROVIDER_ID) &&
      isSingleSpotifyWebRecord(providers[DEFAULT_PROVIDER_ID])
    ) {
      const normalized = normalizeSpotifyMultiAccountRecord(providers[DEFAULT_PROVIDER_ID]);
      if (normalized.migrated && normalized.record) {
        providers[DEFAULT_PROVIDER_ID] = normalized.record;
        migrated = true;
      }
    }

    if (migrated && persistMigration) {
      try {
        this._writeProvidersEnvelope(providers);
      } catch (_) {
        return {
          ok: true,
          status: VaultStatus.OK,
          persisted: false,
          migrated: false,
          providers,
          storageWarning: 'Vault migration could not be persisted; original vault file was preserved'
        };
      }
    }

    return {
      ok: true,
      status: VaultStatus.OK,
      persisted: true,
      migrated,
      providers,
      storageWarning: null
    };
  }

  getProvider(providerId) {
    const id = validateProviderId(providerId);
    const state = this._readAllProviders({ persistMigration: true });

    if (!state.ok) {
      return {
        ok: false,
        status: state.status,
        persisted: false,
        data: null,
        ...(state.error ? { error: state.error } : {}),
        ...(state.quarantinedPath ? { quarantinedPath: state.quarantinedPath } : {}),
        storageWarning: state.storageWarning || null
      };
    }

    const record = Object.prototype.hasOwnProperty.call(state.providers, id) ? state.providers[id] : null;
    if (!record) {
      return {
        ok: true,
        status: VaultStatus.EMPTY,
        persisted: state.migrated ? true : false,
        ...(state.migrated ? { migrated: true } : {}),
        data: null,
        storageWarning: state.storageWarning || null
      };
    }

    return {
      ok: true,
      status: state.status === VaultStatus.IN_MEMORY_ONLY ? VaultStatus.IN_MEMORY_ONLY : VaultStatus.OK,
      persisted: state.status !== VaultStatus.IN_MEMORY_ONLY && state.persisted,
      ...(state.migrated ? { migrated: true } : {}),
      data: cloneValue(record),
      storageWarning: state.storageWarning || null
    };
  }

  saveProvider(providerId, sessionData) {
    const id = validateProviderId(providerId);
    if (!sessionData || typeof sessionData !== 'object' || Array.isArray(sessionData)) {
      throw new Error('Session data must be an object');
    }

    const availability = this.checkStorageAvailability();
    if (!availability.available) {
      if (this.allowInMemoryFallback) {
        const nextProviders = this._memoryProviders
          ? copyProviderMap(this._memoryProviders)
          : createEmptyProviderMap();
        nextProviders[id] = cloneValue(sessionData);
        this._memoryProviders = nextProviders;
        return {
          ok: true,
          status: VaultStatus.IN_MEMORY_ONLY,
          persisted: false,
          inMemoryOnly: true,
          storageWarning: availability.reason
        };
      }

      return {
        ok: false,
        status: VaultStatus.UNSUPPORTED_STORAGE,
        persisted: false,
        inMemoryOnly: false,
        storageWarning: availability.reason
      };
    }

    if (!this.vaultPath) {
      return {
        ok: false,
        status: VaultStatus.UNSUPPORTED_STORAGE,
        persisted: false,
        inMemoryOnly: false,
        storageWarning: 'Vault path is not configured'
      };
    }

    // Read-modify-write preserving all sibling providers.
    const existing = this._readAllProviders({ persistMigration: false });
    let nextProviders;
    if (existing.ok) {
      nextProviders = copyProviderMap(existing.providers);
    } else if (existing.status === VaultStatus.CORRUPTED && existing.quarantinedPath) {
      // Corrupt file was safely quarantined; start a fresh v3 envelope.
      nextProviders = createEmptyProviderMap();
    } else {
      // Fail closed if storage is unavailable, decrypt failed, or the corrupt file could not be quarantined.
      return {
        ok: false,
        status: existing.status,
        persisted: false,
        inMemoryOnly: false,
        ...(existing.error ? { error: existing.error } : {}),
        ...(existing.quarantinedPath ? { quarantinedPath: existing.quarantinedPath } : {}),
        storageWarning: existing.storageWarning || 'OS credential encryption is not available'
      };
    }

    nextProviders[id] = cloneValue(sessionData);
    this._writeProvidersEnvelope(nextProviders);
    this._memoryProviders = null;

    return {
      ok: true,
      status: VaultStatus.OK,
      persisted: true,
      inMemoryOnly: false,
      storageWarning: null
    };
  }

  deleteProvider(providerId) {
    const id = validateProviderId(providerId);

    if (this._memoryProviders) {
      const existed = Object.prototype.hasOwnProperty.call(this._memoryProviders, id);
      if (existed) {
        delete this._memoryProviders[id];
      }
      const remaining = Object.keys(this._memoryProviders);
      if (remaining.length === 0) {
        this._memoryProviders = null;
      }
      return {
        ok: true,
        status: VaultStatus.IN_MEMORY_ONLY,
        deleted: existed,
        remainingProviders: remaining,
        storageWarning: null
      };
    }

    if (!this.vaultPath || !fs.existsSync(this.vaultPath)) {
      return {
        ok: true,
        status: VaultStatus.EMPTY,
        deleted: false,
        remainingProviders: [],
        storageWarning: null
      };
    }

    const availability = this.checkStorageAvailability();
    if (!availability.available) {
      // Fail closed so deleting one provider never wipes another unreadable provider.
      return {
        ok: false,
        status: VaultStatus.UNSUPPORTED_STORAGE,
        deleted: false,
        remainingProviders: [],
        storageWarning: availability.reason
      };
    }

    const existing = this._readAllProviders({ persistMigration: false });
    if (!existing.ok) {
      return {
        ok: false,
        status: existing.status,
        deleted: false,
        remainingProviders: [],
        ...(existing.error ? { error: existing.error } : {}),
        ...(existing.quarantinedPath ? { quarantinedPath: existing.quarantinedPath } : {}),
        storageWarning: existing.storageWarning || null
      };
    }

    const nextProviders = copyProviderMap(existing.providers);
    const existed = Object.prototype.hasOwnProperty.call(nextProviders, id);
    if (existed) {
      delete nextProviders[id];
    }

    const remaining = Object.keys(nextProviders);
    if (remaining.length === 0) {
      try {
        fs.unlinkSync(this.vaultPath);
      } catch (_) {}
    } else if (existed || existing.migrated) {
      this._writeProvidersEnvelope(nextProviders);
    }

    return {
      ok: true,
      status: VaultStatus.OK,
      deleted: existed,
      remainingProviders: remaining,
      storageWarning: null
    };
  }

  listProviders() {
    const state = this._readAllProviders({ persistMigration: true });
    if (!state.ok) {
      return {
        ok: false,
        status: state.status,
        providers: [],
        ...(state.error ? { error: state.error } : {}),
        ...(state.quarantinedPath ? { quarantinedPath: state.quarantinedPath } : {}),
        storageWarning: state.storageWarning || null
      };
    }
    return {
      ok: true,
      status: state.status,
      providers: Object.keys(state.providers),
      ...(state.migrated ? { migrated: true } : {}),
      storageWarning: state.storageWarning || null
    };
  }

  save(sessionData) {
    return this.saveProvider(DEFAULT_PROVIDER_ID, sessionData);
  }

  load() {
    return this.getProvider(DEFAULT_PROVIDER_ID);
  }

  _quarantineCorruptFile() {
    if (!this.vaultPath || !fs.existsSync(this.vaultPath)) return null;
    const quarantinedPath = `${this.vaultPath}.corrupt.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
    try {
      fs.renameSync(this.vaultPath, quarantinedPath);
      return quarantinedPath;
    } catch (_) {
      // Non-destructive: do not unlink an un-quarantined file that may contain recoverable data.
      return null;
    }
  }

  clear() {
    return this.deleteProvider(DEFAULT_PROVIDER_ID);
  }

  clearAll() {
    this._memoryProviders = null;
    if (this.vaultPath && fs.existsSync(this.vaultPath)) {
      try {
        fs.unlinkSync(this.vaultPath);
      } catch (_) {}
    }
    return { ok: true };
  }
}

module.exports = {
  ExternalSessionVault,
  VAULT_SCHEMA_VERSION,
  DEFAULT_PROVIDER_ID,
  VaultStatus,
  isMultiAccountRecord,
  normalizeSpotifyMultiAccountRecord
};
