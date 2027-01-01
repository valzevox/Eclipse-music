// src/main/sync-vault.js
// JavaScript (CommonJS) / src/main/sync-vault.js / Node.js / Electron Main / Eclipse PC
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const syncCore = require('../shared/sync-core');

const VAULT_VERSION = 1;
const DEFAULT_CATEGORIES = Object.freeze({
  library: true,
  history: true,
  settings: true,
  continue: true
});
const MAX_PAIRED_DEVICES = 32;
const MAX_DEVICE_NAME_LEN = 64;
const MAX_SIGNALING_URL_LEN = 512;

function sanitizeDeviceName(raw) {
  if (typeof raw !== 'string') return 'Eclipse Desktop';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_DEVICE_NAME_LEN);
  return cleaned || 'Eclipse Desktop';
}

function validateSignalingUrl(rawUrl, opts) {
  const allowInsecureWs = Boolean(opts && opts.allowInsecureWs);
  if (rawUrl === null || rawUrl === undefined || rawUrl === '') {
    return { ok: true, value: '' };
  }
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'Signaling server URL must be a string', value: '' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > MAX_SIGNALING_URL_LEN) {
    return { ok: false, error: 'Signaling server URL is too long', value: '' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, error: 'Invalid signaling server URL', value: '' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Signaling server URL must not contain credentials', value: '' };
  }
  if (parsed.protocol === 'wss:') {
    return { ok: true, value: parsed.toString() };
  }
  if (allowInsecureWs && parsed.protocol === 'ws:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return { ok: true, value: parsed.toString() };
  }
  return { ok: false, error: 'Signaling server URL must use wss://', value: '' };
}

function normalizeCategories(raw) {
  const out = { ...DEFAULT_CATEGORIES };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of Object.keys(DEFAULT_CATEGORIES)) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  return out;
}

function normalizePairedDevices(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const deviceId = typeof entry.deviceId === 'string' ? entry.deviceId.trim().toLowerCase() : '';
    if (!syncCore.isValidDeviceId(deviceId) || seen.has(deviceId)) continue;
    seen.add(deviceId);
    const pairedAt = (typeof entry.pairedAt === 'number' && Number.isFinite(entry.pairedAt) && entry.pairedAt > 0)
      ? Math.floor(entry.pairedAt)
      : Date.now();
    out.push({
      deviceId,
      name: sanitizeDeviceName(entry.name),
      pairedAt
    });
    if (out.length >= MAX_PAIRED_DEVICES) break;
  }
  return out;
}

function validateVaultPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId.trim().toLowerCase() : '';
  if (!syncCore.isValidDeviceId(deviceId)) return null;

  const hasGroup = raw.groupId !== null && raw.groupId !== undefined && raw.groupId !== '';
  let groupId = null;
  let groupSecret = null;
  if (hasGroup) {
    const gId = typeof raw.groupId === 'string' ? raw.groupId.trim().toLowerCase() : '';
    const gSec = typeof raw.groupSecret === 'string' ? raw.groupSecret.trim().toLowerCase() : '';
    if (!syncCore.isValidGroupId(gId) || !syncCore.isValidGroupSecret(gSec)) return null;
    groupId = gId;
    groupSecret = gSec;
  }

  const sigCheck = validateSignalingUrl(raw.signalingUrl || '');
  if (!sigCheck.ok) return null;

  const updatedAt = (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0)
    ? Math.floor(raw.updatedAt)
    : Date.now();

  return {
    v: VAULT_VERSION,
    enabled: Boolean(raw.enabled),
    groupId,
    groupSecret,
    deviceId,
    deviceName: sanitizeDeviceName(raw.deviceName),
    pairedDevices: normalizePairedDevices(raw.pairedDevices),
    signalingUrl: sigCheck.value,
    categories: normalizeCategories(raw.categories),
    updatedAt
  };
}

function assertSafeStorageReady(safeStorage, isAppReady) {
  if (typeof isAppReady === 'function' && !isAppReady()) {
    const err = new Error('Refusing to access secure storage before app is ready.');
    err.code = 'APP_NOT_READY';
    throw err;
  }
  if (
    !safeStorage ||
    typeof safeStorage.isEncryptionAvailable !== 'function' ||
    !safeStorage.isEncryptionAvailable()
  ) {
    const err = new Error('OS secure storage is unavailable.');
    err.code = 'SECURE_STORAGE_UNAVAILABLE';
    throw err;
  }
}

function readSyncGroupVault({ filePath, safeStorage, isAppReady } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { status: 'MISSING', data: null };
  }
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      return { status: 'UNSAFE_SYMLINK', data: null, error: 'Refusing to follow symlinked sync vault.' };
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'MISSING', data: null };
    return { status: 'READ_ERROR', data: null, error: 'Failed to inspect sync vault.' };
  }

  try {
    assertSafeStorageReady(safeStorage, isAppReady);
  } catch (err) {
    return { status: err.code || 'SECURE_STORAGE_UNAVAILABLE', data: null, error: err.message };
  }

  try {
    const raw = fs.readFileSync(filePath);
    if (!raw || raw.length === 0) {
      return { status: 'CORRUPTED_VAULT', data: null, error: 'sync-group.enc is empty or corrupted.' };
    }
    const decrypted = safeStorage.decryptString(raw);
    const parsed = JSON.parse(decrypted);
    const validated = validateVaultPayload(parsed);
    if (!validated) {
      return { status: 'CORRUPTED_VAULT', data: null, error: 'sync-group.enc payload failed validation.' };
    }
    return { status: 'OK', data: validated };
  } catch (_) {
    return { status: 'CORRUPTED_VAULT', data: null, error: 'Failed to decrypt sync-group.enc.' };
  }
}

function writeSyncGroupVault({ filePath, safeStorage, payload, isAppReady } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    const err = new Error('Invalid sync vault path');
    err.code = 'INVALID_VAULT_PATH';
    throw err;
  }
  assertSafeStorageReady(safeStorage, isAppReady);
  if (typeof safeStorage.encryptString !== 'function') {
    const err = new Error('OS secure storage encryptString is unavailable.');
    err.code = 'SECURE_STORAGE_UNAVAILABLE';
    throw err;
  }
  const validated = validateVaultPayload(payload);
  if (!validated) {
    const err = new Error('Invalid sync group vault payload');
    err.code = 'INVALID_PAYLOAD';
    throw err;
  }

  try {
    const existing = fs.lstatSync(filePath);
    if (existing.isSymbolicLink()) {
      const err = new Error('Refusing to overwrite symlinked sync vault.');
      err.code = 'UNSAFE_SYMLINK';
      throw err;
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const encrypted = safeStorage.encryptString(JSON.stringify(validated));
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    const err = new Error('Failed to encrypt sync group vault.');
    err.code = 'SECURE_STORAGE_UNAVAILABLE';
    throw err;
  }

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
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
    return { persisted: true, data: validated };
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function removeSyncGroupVault(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return { removed: false };
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      const err = new Error('Refusing to delete symlinked sync vault.');
      err.code = 'UNSAFE_SYMLINK';
      throw err;
    }
    fs.unlinkSync(filePath);
    return { removed: true };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { removed: false };
    throw err;
  }
}

function redactSyncGroupSummary(record, opts) {
  const o = opts || {};
  const profileId = typeof o.profileId === 'string' && o.profileId ? o.profileId : 'default';
  const vaultStatus = typeof o.vaultStatus === 'string' && o.vaultStatus ? o.vaultStatus : 'MISSING';
  const vaultError = typeof o.vaultError === 'string' ? o.vaultError : null;
  if (!record) {
    return {
      profileId,
      enabled: false,
      configured: false,
      deviceId: null,
      deviceName: 'Eclipse Desktop',
      groupId: null,
      hasGroupSecret: false,
      pairedDevices: [],
      signalingUrl: '',
      categories: { ...DEFAULT_CATEGORIES },
      updatedAt: 0,
      vaultStatus,
      vaultError
    };
  }
  return {
    profileId,
    enabled: Boolean(record.enabled),
    configured: Boolean(record.groupId && record.groupSecret),
    deviceId: record.deviceId || null,
    deviceName: record.deviceName || 'Eclipse Desktop',
    groupId: record.groupId || null,
    hasGroupSecret: Boolean(record.groupSecret),
    pairedDevices: (record.pairedDevices || []).map((d) => ({
      deviceId: d.deviceId,
      name: d.name,
      pairedAt: d.pairedAt
    })),
    signalingUrl: record.signalingUrl || '',
    categories: { ...DEFAULT_CATEGORIES, ...(record.categories || {}) },
    updatedAt: record.updatedAt || 0,
    vaultStatus,
    vaultError
  };
}

function derivePairingKey(code, nonceA, nonceB) {
  const msg = `${code}:${nonceA.toLowerCase()}:${nonceB.toLowerCase()}`;
  const keyBytes = Buffer.from('eclipse-pair-v1', 'utf8');
  return crypto.createHmac('sha256', keyBytes).update(msg, 'utf8').digest('hex');
}

function computePairingProof(pairKeyHex, role, fields) {
  const keyBytes = Buffer.from(pairKeyHex, 'hex');
  const payload = [role, ...fields].map((p) => `${String(p).length}:${String(p)}`).join(';');
  return crypto.createHmac('sha256', keyBytes).update(payload, 'utf8').digest('hex');
}

class SyncVaultService {
  constructor({
    getProfilePaths,
    getProfileId,
    safeStorage,
    isAppReady,
    now,
    rng,
    defaultDeviceName,
    allowInsecureWs
  } = {}) {
    this._getProfilePaths = getProfilePaths;
    this._getProfileId = getProfileId || (() => 'default');
    this._safeStorage = safeStorage;
    this._isAppReady = isAppReady || (() => true);
    this._now = now || (() => Date.now());
    this._rng = rng;
    this._defaultDeviceName = sanitizeDeviceName(defaultDeviceName || 'Eclipse Desktop');
    this._allowInsecureWs = Boolean(allowInsecureWs);

    this._loadedProfileId = null;
    this._record = null;
    this._vaultStatus = 'MISSING';
    this._vaultError = null;
    this._replayCache = new syncCore.NonceReplayCache();
    this._pairingSession = null;
  }

  _currentPaths() {
    const pid = this._getProfileId();
    const paths = typeof this._getProfilePaths === 'function' ? this._getProfilePaths(pid) : null;
    if (!paths || !paths.syncGroupEnc) {
      const err = new Error('Sync vault path unavailable for active profile');
      err.code = 'INVALID_VAULT_PATH';
      throw err;
    }
    return { profileId: pid, filePath: paths.syncGroupEnc };
  }

  _ensureLoaded() {
    const { profileId, filePath } = this._currentPaths();
    if (this._loadedProfileId === profileId) {
      return { profileId, filePath };
    }
    this._pairingSession = null;
    this._replayCache.clear();
    const res = readSyncGroupVault({
      filePath,
      safeStorage: this._safeStorage,
      isAppReady: this._isAppReady
    });
    this._loadedProfileId = profileId;
    this._vaultStatus = res.status;
    this._vaultError = res.error || null;
    this._record = res.status === 'OK' ? res.data : null;
    return { profileId, filePath };
  }

  _persist(filePath, profileId, nextRecord) {
    const written = writeSyncGroupVault({
      filePath,
      safeStorage: this._safeStorage,
      payload: nextRecord,
      isAppReady: this._isAppReady
    });
    this._loadedProfileId = profileId;
    this._record = written.data;
    this._vaultStatus = 'OK';
    this._vaultError = null;
    return written.data;
  }

  _ensureCanMutate() {
    if (this._vaultStatus === 'CORRUPTED_VAULT' || this._vaultStatus === 'UNSAFE_SYMLINK') {
      const err = new Error(this._vaultError || 'Existing sync vault cannot be decrypted; leave/reset group explicitly to continue.');
      err.code = this._vaultStatus;
      throw err;
    }
  }

  getSummary() {
    const { profileId } = this._ensureLoaded();
    return redactSyncGroupSummary(this._record, {
      profileId,
      vaultStatus: this._vaultStatus,
      vaultError: this._vaultError
    });
  }

  getPeerAuthState() {
    const { profileId } = this._ensureLoaded();
    if (!this._record || !this._record.groupId || !this._record.groupSecret) {
      return {
        profileId,
        configured: false,
        enabled: false,
        deviceId: this._record ? this._record.deviceId : null,
        deviceName: this._record ? this._record.deviceName : this._defaultDeviceName,
        groupId: null,
        pairedDeviceIds: [],
        signalingUrl: this._record ? this._record.signalingUrl : '',
        categories: this._record ? { ...this._record.categories } : { ...DEFAULT_CATEGORIES }
      };
    }
    return {
      profileId,
      configured: true,
      enabled: Boolean(this._record.enabled),
      deviceId: this._record.deviceId,
      deviceName: this._record.deviceName,
      groupId: this._record.groupId,
      pairedDeviceIds: this._record.pairedDevices.map((d) => d.deviceId),
      signalingUrl: this._record.signalingUrl,
      categories: { ...this._record.categories }
    };
  }

  ensureIdentity() {
    const { profileId, filePath } = this._ensureLoaded();
    this._ensureCanMutate();
    if (this._record) return this._record;
    const initial = {
      v: VAULT_VERSION,
      enabled: false,
      groupId: null,
      groupSecret: null,
      deviceId: syncCore.generateDeviceId({ rng: this._rng }),
      deviceName: this._defaultDeviceName,
      pairedDevices: [],
      signalingUrl: '',
      categories: { ...DEFAULT_CATEGORIES },
      updatedAt: this._now()
    };
    return this._persist(filePath, profileId, initial);
  }

  updateConfig(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const { profileId, filePath } = this._ensureLoaded();
    this._ensureCanMutate();
    const base = this._record || this.ensureIdentity();
    let signalingUrl = base.signalingUrl;
    if (Object.prototype.hasOwnProperty.call(p, 'signalingUrl')) {
      const check = validateSignalingUrl(p.signalingUrl, { allowInsecureWs: this._allowInsecureWs });
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = 'INVALID_SIGNALING_URL';
        throw err;
      }
      signalingUrl = check.value;
    }
    const next = {
      ...base,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : base.enabled,
      deviceName: typeof p.deviceName === 'string' ? sanitizeDeviceName(p.deviceName) : base.deviceName,
      signalingUrl,
      categories: p.categories ? normalizeCategories({ ...base.categories, ...p.categories }) : base.categories,
      updatedAt: this._now()
    };
    this._persist(filePath, profileId, next);
    return this.getSummary();
  }

  createGroup(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const { profileId, filePath } = this._ensureLoaded();
    this._ensureCanMutate();
    const existing = this._record;
    let signalingUrl = existing ? existing.signalingUrl : '';
    if (Object.prototype.hasOwnProperty.call(o, 'signalingUrl')) {
      const check = validateSignalingUrl(o.signalingUrl, { allowInsecureWs: this._allowInsecureWs });
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = 'INVALID_SIGNALING_URL';
        throw err;
      }
      signalingUrl = check.value;
    }
    const deviceId = (existing && syncCore.isValidDeviceId(existing.deviceId))
      ? existing.deviceId
      : syncCore.generateDeviceId({ rng: this._rng });
    const next = {
      v: VAULT_VERSION,
      enabled: o.enabled !== undefined ? Boolean(o.enabled) : true,
      groupId: syncCore.generateGroupId({ rng: this._rng }),
      groupSecret: syncCore.generateGroupSecret({ rng: this._rng }),
      deviceId,
      deviceName: o.deviceName ? sanitizeDeviceName(o.deviceName) : (existing ? existing.deviceName : this._defaultDeviceName),
      pairedDevices: [],
      signalingUrl,
      categories: o.categories ? normalizeCategories(o.categories) : (existing ? existing.categories : { ...DEFAULT_CATEGORIES }),
      updatedAt: this._now()
    };
    this._replayCache.clear();
    this._persist(filePath, profileId, next);
    return this.getSummary();
  }

  leaveGroup() {
    const { profileId, filePath } = this._ensureLoaded();
    this._pairingSession = null;
    this._replayCache.clear();
    removeSyncGroupVault(filePath);
    this._loadedProfileId = profileId;
    this._record = null;
    this._vaultStatus = 'MISSING';
    this._vaultError = null;
    return this.getSummary();
  }

  addPairedDevice(device) {
    const { profileId, filePath } = this._ensureLoaded();
    this._ensureCanMutate();
    if (!this._record || !this._record.groupId) {
      const err = new Error('No sync group configured');
      err.code = 'NO_GROUP';
      throw err;
    }
    const deviceId = typeof device?.deviceId === 'string' ? device.deviceId.trim().toLowerCase() : '';
    if (!syncCore.isValidDeviceId(deviceId)) {
      const err = new Error('Invalid peer device ID');
      err.code = 'INVALID_DEVICE_ID';
      throw err;
    }
    if (deviceId === this._record.deviceId) {
      return this.getSummary();
    }
    const name = sanitizeDeviceName(device?.name);
    const others = this._record.pairedDevices.filter((d) => d.deviceId !== deviceId);
    if (others.length >= MAX_PAIRED_DEVICES) {
      const err = new Error('Paired device limit reached');
      err.code = 'DEVICE_LIMIT_REACHED';
      throw err;
    }
    others.push({ deviceId, name, pairedAt: this._now() });
    this._persist(filePath, profileId, {
      ...this._record,
      pairedDevices: others,
      updatedAt: this._now()
    });
    return this.getSummary();
  }

  removePairedDevice(deviceId) {
    const { profileId, filePath } = this._ensureLoaded();
    this._ensureCanMutate();
    if (!this._record) return this.getSummary();
    const target = typeof deviceId === 'string' ? deviceId.trim().toLowerCase() : '';
    const filtered = this._record.pairedDevices.filter((d) => d.deviceId !== target);
    this._persist(filePath, profileId, {
      ...this._record,
      pairedDevices: filtered,
      updatedAt: this._now()
    });
    return this.getSummary();
  }

  computeProof({ peerId, nonce, timestampMs } = {}) {
    this._ensureLoaded();
    if (!this._record || !this._record.groupId || !this._record.groupSecret) {
      return { ok: false, reason: 'no_group' };
    }
    try {
      const ts = typeof timestampMs === 'number' && Number.isFinite(timestampMs) ? timestampMs : this._now();
      const proof = syncCore.computeProof({
        groupId: this._record.groupId,
        groupSecret: this._record.groupSecret,
        deviceId: this._record.deviceId,
        peerId,
        nonce,
        timestampMs: ts
      });
      return {
        ok: true,
        groupId: this._record.groupId,
        deviceId: this._record.deviceId,
        deviceName: this._record.deviceName,
        timestampMs: ts,
        proof
      };
    } catch (_) {
      return { ok: false, reason: 'invalid_params' };
    }
  }

  verifyProof({ groupId, deviceId, peerId, nonce, timestampMs, proof, checkPaired = true } = {}) {
    this._ensureLoaded();
    if (!this._record || !this._record.groupId || !this._record.groupSecret) {
      return { ok: false, reason: 'no_group' };
    }
    return syncCore.verifyProof({
      groupId,
      groupSecret: this._record.groupSecret,
      expectedGroupId: this._record.groupId,
      deviceId,
      peerId,
      nonce,
      timestampMs,
      proof,
      pairedDeviceIds: checkPaired ? this._record.pairedDevices.map((d) => d.deviceId) : null,
      nowMs: this._now(),
      replayCache: this._replayCache
    });
  }

  createPairingSession() {
    this._ensureLoaded();
    this._ensureCanMutate();
    if (!this._record || !this._record.groupId || !this._record.groupSecret) {
      this.createGroup({ enabled: true });
    }
    const nowMs = this._now();
    const record = syncCore.createLinkCodeRecord({ rng: this._rng, nowMs });
    this._pairingSession = {
      code: record.code,
      createdAtMs: record.createdAtMs,
      expiresAtMs: record.expiresAtMs,
      used: false,
      nonceA: null,
      challenges: new Map()
    };
    return {
      ok: true,
      code: record.code,
      createdAtMs: record.createdAtMs,
      expiresAt: record.expiresAtMs,
      peerId: `eclipse-link-${record.code}`,
      groupId: this._record.groupId,
      deviceId: this._record.deviceId,
      deviceName: this._record.deviceName
    };
  }

  cancelPairingSession() {
    this._pairingSession = null;
    return { ok: true };
  }

  issuePairingChallenge({ joinerDeviceId, joinerPeerId, nonceB } = {}) {
    this._ensureLoaded();
    const session = this._pairingSession;
    const nowMs = this._now();
    if (!session || session.used || syncCore.isLinkCodeExpired(session, nowMs)) {
      this._pairingSession = null;
      return { ok: false, reason: 'code_expired' };
    }
    if (!syncCore.isValidDeviceId(joinerDeviceId) || !syncCore.isValidPeerId(joinerPeerId) || !syncCore.isValidNonce(nonceB)) {
      return { ok: false, reason: 'invalid_params' };
    }
    if (session.challenges.size >= 16) {
      const firstKey = session.challenges.keys().next().value;
      if (firstKey !== undefined) session.challenges.delete(firstKey);
    }
    const nonceA = syncCore.generateNonce({ rng: this._rng });
    session.challenges.set(joinerDeviceId, {
      joinerPeerId,
      nonceA,
      nonceB: nonceB.toLowerCase(),
      timestampMs: nowMs
    });
    return {
      ok: true,
      nonceA,
      timestampMs: nowMs,
      deviceId: this._record.deviceId,
      deviceName: this._record.deviceName
    };
  }

  verifyPairingAndAccept({ joinerDeviceId, joinerName, joinerPeerId, pairProofB } = {}) {
    const { profileId, filePath } = this._ensureLoaded();
    const session = this._pairingSession;
    const nowMs = this._now();
    if (!session || session.used || syncCore.isLinkCodeExpired(session, nowMs)) {
      this._pairingSession = null;
      return { ok: false, reason: 'code_expired' };
    }
    if (!syncCore.isValidDeviceId(joinerDeviceId) || !syncCore.isValidProof(pairProofB)) {
      return { ok: false, reason: 'invalid_params' };
    }
    const challenge = session.challenges.get(joinerDeviceId);
    if (!challenge || challenge.joinerPeerId !== joinerPeerId) {
      return { ok: false, reason: 'missing_challenge' };
    }
    if (Math.abs(nowMs - challenge.timestampMs) > syncCore.MAX_PROOF_SKEW_MS) {
      session.challenges.delete(joinerDeviceId);
      return { ok: false, reason: 'timestamp_skew' };
    }
    const pairKey = derivePairingKey(session.code, challenge.nonceA, challenge.nonceB);
    const expectedB = computePairingProof(pairKey, 'B', [joinerDeviceId, joinerPeerId, challenge.nonceA, challenge.timestampMs]);
    if (!syncCore.constantTimeEqualHex(expectedB, pairProofB.toLowerCase())) {
      session.challenges.delete(joinerDeviceId);
      return { ok: false, reason: 'code_mismatch' };
    }

    session.used = true;
    this._pairingSession = null;
    this.addPairedDevice({ deviceId: joinerDeviceId, name: joinerName });

    const ts = this._now();
    const pairProofA = computePairingProof(pairKey, 'A', [
      this._record.groupId,
      this._record.groupSecret,
      this._record.deviceId,
      challenge.nonceB,
      ts
    ]);
    return {
      ok: true,
      pairAccept: {
        groupId: this._record.groupId,
        groupSecret: this._record.groupSecret,
        deviceId: this._record.deviceId,
        deviceName: this._record.deviceName,
        timestampMs: ts,
        pairProofA
      },
      summary: redactSyncGroupSummary(this._record, {
        profileId,
        vaultStatus: this._vaultStatus,
        vaultError: this._vaultError
      })
    };
  }

  prepareJoinProof({ code, hostDeviceId, nonceA, nonceB, timestampMs, localPeerId } = {}) {
    this._ensureLoaded();
    this._ensureCanMutate();
    const normalized = syncCore.normalizeLinkCode(code);
    if (!syncCore.isValidLinkCode(normalized)) return { ok: false, reason: 'invalid_code' };
    if (!syncCore.isValidDeviceId(hostDeviceId) || !syncCore.isValidNonce(nonceA) || !syncCore.isValidNonce(nonceB) || !syncCore.isValidPeerId(localPeerId)) {
      return { ok: false, reason: 'invalid_params' };
    }
    const identity = this.ensureIdentity();
    const pairKey = derivePairingKey(normalized, nonceA, nonceB);
    const pairProofB = computePairingProof(pairKey, 'B', [identity.deviceId, localPeerId, nonceA, timestampMs]);
    return {
      ok: true,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      pairProofB
    };
  }

  acceptPairing({ code, nonceA, nonceB, pairAccept, signalingUrl } = {}) {
    const { profileId, filePath } = this._ensureLoaded();
    this._ensureCanMutate();
    const normalized = syncCore.normalizeLinkCode(code);
    if (!syncCore.isValidLinkCode(normalized)) return { ok: false, reason: 'invalid_code' };
    if (!pairAccept || typeof pairAccept !== 'object') return { ok: false, reason: 'invalid_payload' };
    const { groupId, groupSecret, deviceId: hostDeviceId, deviceName: hostName, timestampMs, pairProofA } = pairAccept;
    if (
      !syncCore.isValidGroupId(groupId) ||
      !syncCore.isValidGroupSecret(groupSecret) ||
      !syncCore.isValidDeviceId(hostDeviceId) ||
      !syncCore.isValidProof(pairProofA) ||
      !syncCore.isValidNonce(nonceA) ||
      !syncCore.isValidNonce(nonceB) ||
      typeof timestampMs !== 'number' ||
      !Number.isFinite(timestampMs)
    ) {
      return { ok: false, reason: 'invalid_payload' };
    }
    if (Math.abs(this._now() - timestampMs) > syncCore.MAX_PROOF_SKEW_MS) {
      return { ok: false, reason: 'timestamp_skew' };
    }
    const pairKey = derivePairingKey(normalized, nonceA, nonceB);
    const expectedA = computePairingProof(pairKey, 'A', [groupId, groupSecret, hostDeviceId, nonceB, timestampMs]);
    if (!syncCore.constantTimeEqualHex(expectedA, pairProofA.toLowerCase())) {
      return { ok: false, reason: 'proof_mismatch' };
    }

    const identity = this.ensureIdentity();
    let nextSigUrl = identity.signalingUrl;
    if (signalingUrl !== undefined) {
      const check = validateSignalingUrl(signalingUrl, { allowInsecureWs: this._allowInsecureWs });
      if (!check.ok) return { ok: false, reason: 'invalid_signaling_url' };
      nextSigUrl = check.value;
    }

    const next = {
      v: VAULT_VERSION,
      enabled: true,
      groupId: groupId.toLowerCase(),
      groupSecret: groupSecret.toLowerCase(),
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      pairedDevices: [{
        deviceId: hostDeviceId.toLowerCase(),
        name: sanitizeDeviceName(hostName),
        pairedAt: this._now()
      }],
      signalingUrl: nextSigUrl,
      categories: identity.categories || { ...DEFAULT_CATEGORIES },
      updatedAt: this._now()
    };
    this._replayCache.clear();
    this._persist(filePath, profileId, next);
    return {
      ok: true,
      summary: this.getSummary()
    };
  }

  dispose() {
    this._pairingSession = null;
    this._replayCache.clear();
    this._record = null;
    this._loadedProfileId = null;
  }
}

module.exports = {
  VAULT_VERSION,
  DEFAULT_CATEGORIES,
  MAX_PAIRED_DEVICES,
  sanitizeDeviceName,
  validateSignalingUrl,
  normalizeCategories,
  normalizePairedDevices,
  validateVaultPayload,
  readSyncGroupVault,
  writeSyncGroupVault,
  removeSyncGroupVault,
  redactSyncGroupSummary,
  derivePairingKey,
  computePairingProof,
  SyncVaultService
};
