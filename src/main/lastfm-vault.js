// src/main/lastfm-vault.js
// JavaScript (CommonJS) / src/main/lastfm-vault.js / Node.js / Electron Main / Eclipse PC
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DEFAULT_ID, assertValidId, getProfileVaultPaths } = require('./profile-paths');
const { POLL_TIMEOUT_MS } = require('../shared/lastfm-core');

const VAULT_VERSION = 1;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WHITESPACE_RE = /\s/;

function assertNotSymlink(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    const err = new Error('Refusing to follow symlink for Last.fm vault');
    err.code = 'UNSAFE_SYMLINK';
    throw err;
  }
  return true;
}

function validateCredentialField(value, name, minLen = 8, maxLen = 128) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) return '';
  if (CONTROL_CHAR_RE.test(trimmed) || WHITESPACE_RE.test(trimmed)) return '';
  return trimmed;
}

function validateSessionKey(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length < 4 || trimmed.length > 256) return '';
  if (CONTROL_CHAR_RE.test(trimmed) || WHITESPACE_RE.test(trimmed)) return '';
  return trimmed;
}

function validateUsername(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return '';
  if (CONTROL_CHAR_RE.test(trimmed)) return '';
  return trimmed;
}

function createLastFmVault({ userDataDir, dataDir, safeStorage = null, env = process.env, getProfileId = () => DEFAULT_ID, nowFn = () => Date.now() } = {}) {
  const pendingAuthByProfile = new Map();

  function resolveProfileId(profileId) {
    const candidate = profileId === undefined || profileId === null || profileId === ''
      ? getProfileId()
      : profileId;
    return assertValidId(String(candidate || DEFAULT_ID));
  }

  function resolveVaultPath(profileId) {
    const id = resolveProfileId(profileId);
    const paths = getProfileVaultPaths({ userDataDir, dataDir }, id);
    return { profileId: id, filePath: paths.lastfmAuthEnc };
  }

  function isEncryptionReady() {
    return Boolean(
      safeStorage &&
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable() &&
      typeof safeStorage.encryptString === 'function' &&
      typeof safeStorage.decryptString === 'function'
    );
  }

  function readRawVault(profileId) {
    let resolved;
    try {
      resolved = resolveVaultPath(profileId);
    } catch (err) {
      return { status: 'CORRUPTED_VAULT', data: null, error: 'Invalid profile vault path' };
    }
    const { filePath } = resolved;
    let exists = false;
    try {
      exists = assertNotSymlink(filePath);
    } catch (_) {
      return { status: 'CORRUPTED_VAULT', data: null, error: 'Unsafe symlink rejected for Last.fm vault' };
    }
    if (!exists) return { status: 'MISSING', data: null };
    if (!isEncryptionReady()) {
      return {
        status: 'SECURE_STORAGE_UNAVAILABLE',
        data: null,
        error: 'OS secure storage is unavailable to decrypt lastfm-auth.enc.'
      };
    }
    try {
      const raw = fs.readFileSync(filePath);
      if (!raw || raw.length === 0) {
        return { status: 'CORRUPTED_VAULT', data: null, error: 'lastfm-auth.enc is empty or corrupted.' };
      }
      const decrypted = safeStorage.decryptString(raw);
      const parsed = JSON.parse(decrypted);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 'CORRUPTED_VAULT', data: null, error: 'lastfm-auth.enc contains an invalid payload.' };
      }
      return {
        status: 'OK',
        data: {
          version: VAULT_VERSION,
          apiKey: validateCredentialField(parsed.apiKey, 'apiKey'),
          apiSecret: validateCredentialField(parsed.apiSecret, 'apiSecret'),
          sessionKey: validateSessionKey(parsed.sessionKey),
          username: validateUsername(parsed.username),
          reauthRequired: Boolean(parsed.reauthRequired),
          updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0
        }
      };
    } catch (_) {
      return { status: 'CORRUPTED_VAULT', data: null, error: 'Failed to decrypt lastfm-auth.enc.' };
    }
  }

  function writeRawVault(profileId, payload) {
    const { filePath } = resolveVaultPath(profileId);
    assertNotSymlink(filePath);
    if (!isEncryptionReady()) {
      const err = new Error('OS secure storage is unavailable. Refusing to store Last.fm credentials unencrypted.');
      err.code = 'SECURE_STORAGE_UNAVAILABLE';
      throw err;
    }
    const serialized = JSON.stringify({
      version: VAULT_VERSION,
      apiKey: payload.apiKey || '',
      apiSecret: payload.apiSecret || '',
      sessionKey: payload.sessionKey || '',
      username: payload.username || '',
      reauthRequired: Boolean(payload.reauthRequired),
      updatedAt: nowFn()
    });
    const encrypted = safeStorage.encryptString(serialized);
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      const err = new Error('Failed to encrypt Last.fm vault payload.');
      err.code = 'SECURE_STORAGE_UNAVAILABLE';
      throw err;
    }
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    assertNotSymlink(filePath);
    const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    let fd = null;
    try {
      fd = fs.openSync(tmpPath, 'w', 0o600);
      fs.writeFileSync(fd, encrypted);
      try { fs.fsyncSync(fd); } catch (_) {}
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmpPath, filePath);
      try { fs.chmodSync(filePath, 0o600); } catch (_) {}
      return true;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
      const wrap = new Error('Failed to persist encrypted Last.fm vault.');
      wrap.code = (err && err.code) || 'VAULT_PERSISTENCE_FAILED';
      throw wrap;
    }
  }

  function removeRawVault(profileId) {
    const { filePath } = resolveVaultPath(profileId);
    if (assertNotSymlink(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  }

  function getEnvCredentials() {
    const apiKey = validateCredentialField(env && env.ECLIPSE_LASTFM_API_KEY, 'ECLIPSE_LASTFM_API_KEY');
    const apiSecret = validateCredentialField(env && env.ECLIPSE_LASTFM_API_SECRET, 'ECLIPSE_LASTFM_API_SECRET');
    if (apiKey && apiSecret) return { apiKey, apiSecret };
    return { apiKey: '', apiSecret: '' };
  }

  function getServerCredentials(profileId) {
    const id = resolveProfileId(profileId);
    const vault = readRawVault(id);
    const vaultHealthy = vault.status === 'OK' || vault.status === 'MISSING';
    const data = vault.status === 'OK' ? vault.data : null;

    if (data && data.apiKey && data.apiSecret) {
      return {
        profileId: id,
        configured: true,
        source: 'vault',
        apiKey: data.apiKey,
        apiSecret: data.apiSecret,
        sessionKey: data.reauthRequired ? '' : data.sessionKey,
        username: data.username,
        hasCustomKey: true,
        reauthRequired: Boolean(data.reauthRequired),
        vaultStatus: vault.status
      };
    }

    const envCreds = getEnvCredentials();
    if (envCreds.apiKey && envCreds.apiSecret) {
      return {
        profileId: id,
        configured: true,
        source: 'env',
        apiKey: envCreds.apiKey,
        apiSecret: envCreds.apiSecret,
        sessionKey: (vaultHealthy && data && !data.reauthRequired) ? data.sessionKey : '',
        username: (vaultHealthy && data) ? data.username : '',
        hasCustomKey: false,
        reauthRequired: Boolean(vaultHealthy && data && data.reauthRequired),
        vaultStatus: vault.status
      };
    }

    return {
      profileId: id,
      configured: false,
      source: 'not_configured',
      apiKey: '',
      apiSecret: '',
      sessionKey: '',
      username: (vaultHealthy && data) ? data.username : '',
      hasCustomKey: false,
      reauthRequired: Boolean(vaultHealthy && data && data.reauthRequired),
      vaultStatus: vault.status
    };
  }

  function getPublicStatus(profileId) {
    const creds = getServerCredentials(profileId);
    const vaultHealthy = creds.vaultStatus === 'OK' || creds.vaultStatus === 'MISSING';
    const connected = Boolean(
      vaultHealthy &&
      creds.configured &&
      creds.sessionKey &&
      creds.username &&
      !creds.reauthRequired
    );
    return {
      configured: Boolean(creds.configured),
      source: creds.source,
      connected,
      username: vaultHealthy ? (creds.username || '') : '',
      hasCustomKey: Boolean(creds.hasCustomKey),
      reauthRequired: Boolean(vaultHealthy && creds.reauthRequired),
      vaultError: vaultHealthy ? '' : creds.vaultStatus
    };
  }

  function saveCredentials(profileId, input) {
    const id = resolveProfileId(profileId);
    const apiKey = validateCredentialField(input && input.apiKey, 'apiKey');
    const apiSecret = validateCredentialField(input && input.apiSecret, 'apiSecret');
    if (!apiKey || !apiSecret) {
      const err = new Error('Please enter a valid Last.fm API Key and Shared Secret.');
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }
    const existing = readRawVault(id);
    if (existing.status === 'SECURE_STORAGE_UNAVAILABLE' || existing.status === 'CORRUPTED_VAULT') {
      const err = new Error(existing.error || 'Last.fm vault is unavailable.');
      err.code = existing.status;
      throw err;
    }
    const prev = existing.status === 'OK' ? existing.data : {};
    const keyChanged = prev.apiKey && prev.apiKey !== apiKey;
    writeRawVault(id, {
      apiKey,
      apiSecret,
      sessionKey: keyChanged ? '' : (prev.sessionKey || ''),
      username: keyChanged ? '' : (prev.username || ''),
      reauthRequired: keyChanged ? false : Boolean(prev.reauthRequired)
    });
    pendingAuthByProfile.delete(id);
    return getPublicStatus(id);
  }

  function saveSession(profileId, input) {
    const id = resolveProfileId(profileId);
    const sessionKey = validateSessionKey(input && input.sessionKey);
    const username = validateUsername(input && input.username);
    if (!sessionKey || !username) {
      const err = new Error('Invalid Last.fm session response.');
      err.code = 'INVALID_SESSION';
      throw err;
    }
    const existing = readRawVault(id);
    if (existing.status === 'SECURE_STORAGE_UNAVAILABLE' || existing.status === 'CORRUPTED_VAULT') {
      const err = new Error(existing.error || 'Last.fm vault is unavailable.');
      err.code = existing.status;
      throw err;
    }
    const prev = existing.status === 'OK' ? existing.data : {};
    writeRawVault(id, {
      apiKey: prev.apiKey || '',
      apiSecret: prev.apiSecret || '',
      sessionKey,
      username,
      reauthRequired: false
    });
    pendingAuthByProfile.delete(id);
    return getPublicStatus(id);
  }

  function markReauthRequired(profileId) {
    const id = resolveProfileId(profileId);
    const existing = readRawVault(id);
    if (existing.status !== 'OK') return getPublicStatus(id);
    const prev = existing.data;
    writeRawVault(id, {
      apiKey: prev.apiKey || '',
      apiSecret: prev.apiSecret || '',
      sessionKey: '',
      username: prev.username || '',
      reauthRequired: true
    });
    return getPublicStatus(id);
  }

  function clearSession(profileId) {
    const id = resolveProfileId(profileId);
    pendingAuthByProfile.delete(id);
    const existing = readRawVault(id);
    if (existing.status === 'MISSING') return getPublicStatus(id);
    if (existing.status !== 'OK') {
      const err = new Error(existing.error || 'Last.fm vault is unavailable.');
      err.code = existing.status;
      throw err;
    }
    const prev = existing.data;
    if (prev.apiKey && prev.apiSecret) {
      writeRawVault(id, {
        apiKey: prev.apiKey,
        apiSecret: prev.apiSecret,
        sessionKey: '',
        username: '',
        reauthRequired: false
      });
    } else {
      removeRawVault(id);
    }
    return getPublicStatus(id);
  }

  function clearCredentials(profileId) {
    const id = resolveProfileId(profileId);
    pendingAuthByProfile.delete(id);
    removeRawVault(id);
    return getPublicStatus(id);
  }

  function setPendingAuth(profileId, { token, apiKey, apiSecret, ttlMs = POLL_TIMEOUT_MS } = {}) {
    const id = resolveProfileId(profileId);
    const t = validateSessionKey(token);
    const k = validateCredentialField(apiKey, 'apiKey');
    const s = validateCredentialField(apiSecret, 'apiSecret');
    if (!t || !k || !s) {
      const err = new Error('Invalid pending Last.fm authorization state.');
      err.code = 'INVALID_PENDING_AUTH';
      throw err;
    }
    const createdAt = nowFn();
    const expiresAt = createdAt + Math.max(1000, Math.min(Number(ttlMs) || POLL_TIMEOUT_MS, POLL_TIMEOUT_MS));
    pendingAuthByProfile.set(id, { token: t, profileId: id, apiKey: k, apiSecret: s, createdAt, expiresAt });
    return { expiresAt, expiresInMs: expiresAt - createdAt };
  }

  function getPendingAuth(profileId) {
    const id = resolveProfileId(profileId);
    const entry = pendingAuthByProfile.get(id);
    if (!entry) return null;
    if (nowFn() >= entry.expiresAt) {
      pendingAuthByProfile.delete(id);
      return { expired: true, profileId: id };
    }
    return Object.assign({ expired: false }, entry);
  }

  function clearPendingAuth(profileId) {
    if (profileId === undefined || profileId === null || profileId === '') {
      pendingAuthByProfile.clear();
      return;
    }
    try {
      pendingAuthByProfile.delete(resolveProfileId(profileId));
    } catch (_) {
      pendingAuthByProfile.clear();
    }
  }

  return {
    getPublicStatus,
    getServerCredentials,
    saveCredentials,
    saveSession,
    markReauthRequired,
    clearSession,
    clearCredentials,
    setPendingAuth,
    getPendingAuth,
    clearPendingAuth,
    resolveVaultPath
  };
}

module.exports = {
  createLastFmVault,
  validateCredentialField,
  validateSessionKey,
  validateUsername
};
