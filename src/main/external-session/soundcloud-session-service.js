// src/main/external-session/soundcloud-session-service.js
// language: JavaScript (CommonJS) / file: src/main/external-session/soundcloud-session-service.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const {
  SoundCloudSessionApi,
  scTokenFrom,
  scRefreshFrom,
  createSoundCloudSessionApiError
} = require('./soundcloud-session-api');

const DEFAULT_PROVIDER_ID = 'soundcloud';
const DEFAULT_EARLY_REFRESH_MS = 5 * 60 * 1000;
const DEFAULT_REFRESH_TIMEOUT_MS = 15000;
const SOUNDCLOUD_TOKEN_URL = 'https://secure.soundcloud.com/oauth/token';
const SOUNDCLOUD_TOKEN_HOST = 'secure.soundcloud.com';
const CLIENT_ID_PATTERN = /^[A-Za-z0-9]{16,64}$/;

const SoundCloudSessionState = Object.freeze({
  NOT_CONNECTED: 'NOT_CONNECTED',
  CONNECTED: 'CONNECTED',
  EXPIRED: 'EXPIRED',
  FAILED: 'FAILED'
});

function createSessionError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.provider = 'soundcloud';
  if (extra.status !== undefined) {
    err.status = extra.status;
    err.httpStatus = extra.status;
  }
  if (extra.isTransient !== undefined) err.isTransient = Boolean(extra.isTransient);
  if (extra.cancelled !== undefined) err.cancelled = Boolean(extra.cancelled);
  if (extra.reason !== undefined) err.reason = extra.reason;
  if (extra.retryAfterMs !== undefined) err.retryAfterMs = extra.retryAfterMs;
  if (extra.storageWarning !== undefined) err.storageWarning = extra.storageWarning;
  return err;
}

function claimsOf(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    const decoded = Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function computeTokenUntil(token, nowMs) {
  const claims = claimsOf(token);
  if (!claims) return undefined;
  const exp = Number(claims.exp);
  const iat = Number(claims.iat);
  const life = exp - iat;
  if (!Number.isFinite(life) || life <= 0) return undefined;
  return nowMs + life * 1000;
}

function sanitizeAvatarUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch (_) {
    return null;
  }
}

function sanitizeProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = raw.id !== undefined && raw.id !== null && String(raw.id).trim()
    ? String(raw.id).trim()
    : null;
  const username = typeof raw.username === 'string' && raw.username.trim()
    ? raw.username.trim()
    : null;
  const rawDisplay = typeof raw.full_name === 'string' && raw.full_name.trim()
    ? raw.full_name.trim()
    : (typeof raw.fullName === 'string' && raw.fullName.trim()
      ? raw.fullName.trim()
      : (typeof raw.displayName === 'string' && raw.displayName.trim()
        ? raw.displayName.trim()
        : username));
  const displayName = rawDisplay || null;
  const avatarUrl = sanitizeAvatarUrl(raw.avatar_url || raw.avatarUrl || null);

  if (!id || !displayName) return null;
  return { id, displayName, username, avatarUrl };
}

function sanitizeAccountView(account, activeAccountId) {
  if (!account || typeof account !== 'object') return null;
  return {
    id: account.id,
    authType: 'session',
    me: sanitizeProfile(account.me),
    expired: Boolean(account.expired),
    lastVerifiedAt: Number.isFinite(account.lastVerifiedAt) ? account.lastVerifiedAt : null,
    active: account.id === activeAccountId
  };
}

function normalizeStoredAccount(raw, nowFn) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const profile = sanitizeProfile(raw.me || raw.account);
  const rawId = raw.id !== undefined && raw.id !== null && String(raw.id).trim()
    ? String(raw.id).trim()
    : (profile ? profile.id : (typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null));
  if (!rawId) return null;

  const token = scTokenFrom(raw.token || raw.accessToken || '');
  const refresh = scRefreshFrom(raw.refresh || raw.refreshToken || '');
  const expired = Boolean(raw.expired || raw.reauthRequired);

  if (!token && !refresh && !expired) return null;

  let until;
  if (Number.isFinite(raw.until) && raw.until > 0) {
    until = raw.until;
  } else if (Number.isFinite(raw.expiresAt) && raw.expiresAt > 0) {
    until = raw.expiresAt;
  } else if (token) {
    until = computeTokenUntil(token, nowFn());
  }

  const normalized = {
    id: rawId,
    authType: 'session',
    token: token || '',
    refresh: refresh || null,
    me: profile || { id: rawId, displayName: rawId, username: null, avatarUrl: null },
    expired,
    lastVerifiedAt: Number.isFinite(raw.lastVerifiedAt)
      ? raw.lastVerifiedAt
      : (Number.isFinite(raw.updatedAt) ? raw.updatedAt : null)
  };
  if (until !== undefined) {
    normalized.until = until;
  }
  return normalized;
}

function validateTokenEndpointUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== SOUNDCLOUD_TOKEN_HOST) {
    throw createSessionError('INVALID_API_URL', 'SoundCloud token endpoint is invalid');
  }
  if (parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    throw createSessionError('INVALID_API_URL', 'SoundCloud token endpoint is invalid');
  }
  return parsed.toString();
}

function parseRetryAfterMs(headerValue, nowFn) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return null;
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(0, targetMs - nowFn());
}

function createAbortWithTimeout(timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => clearTimeout(timer)
  };
}

function cloneAccount(acc) {
  const copy = {
    id: acc.id,
    authType: 'session',
    token: acc.token,
    refresh: acc.refresh || null,
    me: acc.me ? { ...acc.me } : null,
    expired: Boolean(acc.expired),
    lastVerifiedAt: Number.isFinite(acc.lastVerifiedAt) ? acc.lastVerifiedAt : null
  };
  if (Number.isFinite(acc.until)) {
    copy.until = acc.until;
  }
  return copy;
}

class SoundCloudSessionService {
  constructor(options = {}) {
    this.vault = options.vault || null;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.providerId = typeof options.providerId === 'string' && options.providerId.trim()
      ? options.providerId.trim()
      : DEFAULT_PROVIDER_ID;
    this.earlyRefreshMs = Number.isFinite(options.earlyRefreshMs) && options.earlyRefreshMs >= 0
      ? options.earlyRefreshMs
      : DEFAULT_EARLY_REFRESH_MS;
    this.refreshTimeoutMs = Number.isFinite(options.refreshTimeoutMs) && options.refreshTimeoutMs > 0
      ? options.refreshTimeoutMs
      : DEFAULT_REFRESH_TIMEOUT_MS;
    this.apiClient = options.apiClient || new SoundCloudSessionApi({
      fetchImpl: this.fetchImpl,
      nowFn: this.nowFn
    });

    // Lazy vault hydration: never touch safeStorage or disk during construction.
    this._hydrated = false;
    this._accounts = [];
    this._activeAccountId = null;
    this._storageFailed = false;
    this._inMemoryOnly = false;
    this._storageWarning = null;
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    this._generation = 0;
    this._refreshJobs = new Map();
  }

  initialize() {
    this._hydrateFromVault(true);
    return this.getStatus();
  }

  _hydrateFromVault(force = false) {
    if (this._hydrated && !force) return;
    if (!this.vault || typeof this.vault.getProvider !== 'function') {
      this._hydrated = true;
      return;
    }

    let loaded;
    try {
      loaded = this.vault.getProvider(this.providerId);
    } catch (_) {
      this._hydrated = true;
      this._storageFailed = true;
      this._accounts = [];
      this._activeAccountId = null;
      this._storageWarning = 'Failed to read SoundCloud session from secure storage';
      this._lastErrorCode = 'VAULT_READ_FAILED';
      this._lastErrorMessage = this._storageWarning;
      return;
    }

    this._hydrated = true;
    if (!loaded || typeof loaded !== 'object') return;

    if (loaded.status === 'UNSUPPORTED_STORAGE' || loaded.status === 'CORRUPTED' || loaded.ok === false) {
      this._storageFailed = true;
      this._inMemoryOnly = false;
      this._accounts = [];
      this._activeAccountId = null;
      this._storageWarning = loaded.storageWarning || 'Secure storage is unavailable';
      this._lastErrorCode = loaded.status || 'VAULT_ERROR';
      this._lastErrorMessage = this._storageWarning;
      return;
    }

    this._storageFailed = false;
    this._storageWarning = loaded.storageWarning || null;
    this._inMemoryOnly = Boolean(loaded.inMemoryOnly || loaded.status === 'IN_MEMORY_ONLY');

    const data = loaded.data && typeof loaded.data === 'object' && !Array.isArray(loaded.data)
      ? loaded.data
      : null;
    if (!data) {
      this._accounts = [];
      this._activeAccountId = null;
      return;
    }

    const parsedAccounts = [];
    let activeId = null;

    if (Array.isArray(data.accounts)) {
      const seen = new Set();
      for (const item of data.accounts) {
        const normalized = normalizeStoredAccount(item, this.nowFn);
        if (!normalized || seen.has(normalized.id)) continue;
        seen.add(normalized.id);
        parsedAccounts.push(normalized);
      }
      if (typeof data.activeAccountId === 'string' && parsedAccounts.some((a) => a.id === data.activeAccountId)) {
        activeId = data.activeAccountId;
      } else if (parsedAccounts.length > 0) {
        activeId = parsedAccounts[0].id;
      }
    } else {
      // Non-destructive in-memory migration for legacy single-record vault entries.
      const legacy = normalizeStoredAccount(data, this.nowFn);
      if (legacy) {
        parsedAccounts.push(legacy);
        activeId = legacy.id;
      }
    }

    this._accounts = parsedAccounts;
    this._activeAccountId = activeId;
  }

  _persistAccounts(nextAccounts, nextActiveAccountId) {
    if (!this.vault || typeof this.vault.saveProvider !== 'function') {
      throw createSessionError('VAULT_UNAVAILABLE', 'Secure session vault is not configured');
    }

    const payload = {
      activeAccountId: nextActiveAccountId || null,
      accounts: nextAccounts.map(cloneAccount)
    };

    const result = this.vault.saveProvider(this.providerId, payload);
    if (!result || result.ok !== true) {
      const warning = (result && result.storageWarning) || 'Failed to persist SoundCloud session securely';
      this._storageWarning = warning;
      this._storageFailed = result && (result.status === 'UNSUPPORTED_STORAGE' || result.status === 'CORRUPTED');
      throw createSessionError('VAULT_PERSIST_FAILED', warning, { storageWarning: warning });
    }

    this._storageFailed = false;
    this._inMemoryOnly = Boolean(result.inMemoryOnly || result.status === 'IN_MEMORY_ONLY');
    this._storageWarning = result.storageWarning || null;
    this._accounts = payload.accounts.map(cloneAccount);
    this._activeAccountId = payload.activeAccountId;
    return result;
  }

  _findAccount(accountId) {
    const id = accountId !== undefined && accountId !== null ? String(accountId).trim() : this._activeAccountId;
    if (!id) return null;
    return this._accounts.find((a) => a.id === id) || null;
  }

  getStatus() {
    this._hydrateFromVault(false);

    const active = this._findAccount(this._activeAccountId) || (this._accounts.length > 0 ? this._accounts[0] : null);
    let state = SoundCloudSessionState.NOT_CONNECTED;

    if (this._storageFailed && !active) {
      state = SoundCloudSessionState.FAILED;
    } else if (!active) {
      state = SoundCloudSessionState.NOT_CONNECTED;
    } else if (active.expired === true || !active.token) {
      state = SoundCloudSessionState.EXPIRED;
    } else {
      state = SoundCloudSessionState.CONNECTED;
    }

    const activeId = active ? active.id : null;
    return {
      provider: this.providerId,
      state,
      connected: state === SoundCloudSessionState.CONNECTED,
      expired: state === SoundCloudSessionState.EXPIRED,
      activeAccountId: activeId,
      account: active ? sanitizeAccountView(active, activeId) : null,
      me: active ? sanitizeProfile(active.me) : null,
      accounts: this._accounts.map((a) => sanitizeAccountView(a, activeId)),
      lastVerifiedAt: active && Number.isFinite(active.lastVerifiedAt) ? active.lastVerifiedAt : null,
      inMemoryOnly: this._inMemoryOnly,
      storageWarning: this._storageWarning,
      errorCode: this._lastErrorCode,
      message: this._lastErrorMessage
    };
  }

  async verifyAndSaveSession({ token, refresh, operationId, isCurrentOperation } = {}) {
    const startGeneration = this._generation;
    const assertCurrent = () => {
      if (startGeneration !== this._generation) {
        throw createSessionError('CANCELLED', 'SoundCloud sign-in operation was superseded', { cancelled: true });
      }
      if (typeof isCurrentOperation === 'function' && !isCurrentOperation(operationId)) {
        throw createSessionError('CANCELLED', 'SoundCloud sign-in operation is no longer current', { cancelled: true });
      }
    };

    const cleanToken = scTokenFrom(token);
    if (!cleanToken) {
      throw createSessionError('INVALID_TOKEN', 'SoundCloud session token is invalid', { status: 400 });
    }

    let cleanRefresh = null;
    if (refresh !== undefined && refresh !== null && String(refresh).trim() !== '') {
      cleanRefresh = scRefreshFrom(refresh);
      if (!cleanRefresh) {
        throw createSessionError('INVALID_REFRESH', 'SoundCloud refresh token is invalid', { status: 400 });
      }
    }

    const rawProfile = await this.apiClient.getMe(cleanToken);
    const profile = sanitizeProfile(rawProfile);
    if (!profile || !profile.id || !profile.displayName) {
      throw createSessionError('INVALID_PROFILE', 'SoundCloud profile response is missing account ID or display name');
    }

    assertCurrent();
    this._hydrateFromVault(false);
    assertCurrent();

    const nowMs = this.nowFn();
    const until = computeTokenUntil(cleanToken, nowMs);
    const nextEntry = {
      id: profile.id,
      authType: 'session',
      token: cleanToken,
      refresh: cleanRefresh,
      me: profile,
      expired: false,
      lastVerifiedAt: nowMs
    };
    if (until !== undefined) {
      nextEntry.until = until;
    }

    const nextAccounts = this._accounts.filter((a) => a.id !== profile.id).map(cloneAccount);
    nextAccounts.push(nextEntry);

    this._persistAccounts(nextAccounts, profile.id);
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    return this.getStatus();
  }

  _markAccountExpired(accountId, expectedGeneration = null, expectedRefresh = null) {
    if (expectedGeneration !== null && expectedGeneration !== this._generation) return false;
    const idx = this._accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) return false;
    if (expectedRefresh !== null && this._accounts[idx].refresh !== expectedRefresh) return false;

    const nextAccounts = this._accounts.map(cloneAccount);
    nextAccounts[idx].expired = true;
    try {
      this._persistAccounts(nextAccounts, this._activeAccountId);
      return true;
    } catch (_) {
      this._accounts[idx].expired = true;
      return false;
    }
  }

  _clearAccountExpired(accountId, updatedProfile = null) {
    const idx = this._accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) return;
    const current = this._accounts[idx];
    const needsClear = current.expired === true;
    const profileChanged = Boolean(updatedProfile);
    if (!needsClear && !profileChanged) return;

    const nextAccounts = this._accounts.map(cloneAccount);
    nextAccounts[idx].expired = false;
    if (updatedProfile) {
      nextAccounts[idx].me = updatedProfile;
      nextAccounts[idx].lastVerifiedAt = this.nowFn();
    }
    try {
      this._persistAccounts(nextAccounts, this._activeAccountId);
    } catch (_) {}
  }

  async _resolveRefreshClientId(token) {
    const claims = claimsOf(token);
    if (claims && typeof claims.client_id === 'string' && CLIENT_ID_PATTERN.test(claims.client_id.trim())) {
      return claims.client_id.trim();
    }
    if (this.apiClient && typeof this.apiClient.getClientId === 'function') {
      const publicId = await this.apiClient.getClientId();
      if (typeof publicId === 'string' && CLIENT_ID_PATTERN.test(publicId.trim())) {
        return publicId.trim();
      }
    }
    return null;
  }

  async _renew(accountId, snapshotAcc) {
    const startGeneration = this._generation;
    const clientId = await this._resolveRefreshClientId(snapshotAcc.token);
    if (!clientId) {
      throw createSessionError('TRANSIENT_ERROR', 'Unable to resolve SoundCloud public client ID for refresh', {
        isTransient: true
      });
    }

    const tokenUrl = validateTokenEndpointUrl(SOUNDCLOUD_TOKEN_URL);
    const body = new URLSearchParams({
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: snapshotAcc.refresh
    }).toString();

    const abort = createAbortWithTimeout(this.refreshTimeoutMs);
    let res;
    try {
      res = await this.fetchImpl(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body,
        redirect: 'error',
        signal: abort.signal
      });
    } catch (_) {
      throw createSessionError(
        'TRANSIENT_ERROR',
        abort.isTimedOut()
          ? 'SoundCloud token refresh timed out'
          : 'Network error during SoundCloud token refresh',
        {
          isTransient: true,
          reason: abort.isTimedOut() ? 'TIMEOUT' : 'NETWORK_ERROR'
        }
      );
    } finally {
      abort.cleanup();
    }

    if (res.status === 400 || res.status === 401) {
      this._markAccountExpired(accountId, startGeneration, snapshotAcc.refresh);
      this._lastErrorCode = 'AUTH';
      this._lastErrorMessage = 'SoundCloud session expired. Please sign in again.';
      throw createSoundCloudSessionApiError('AUTH', 'SoundCloud session expired', {
        status: res.status,
        isTransient: false
      });
    }

    if (res.status === 403) {
      throw createSessionError('API_ERROR', 'SoundCloud token refresh was forbidden', {
        status: 403,
        isTransient: false
      });
    }

    if (res.status === 429) {
      const retryAfter = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('retry-after')
        : null;
      throw createSessionError('RATE_LIMITED', 'SoundCloud token refresh rate limited', {
        status: 429,
        retryAfterMs: parseRetryAfterMs(retryAfter, this.nowFn),
        isTransient: true
      });
    }

    if (res.status >= 500 && res.status <= 599) {
      throw createSessionError('TRANSIENT_ERROR', `SoundCloud token refresh returned HTTP ${res.status}`, {
        status: res.status,
        isTransient: true,
        reason: 'HTTP_5XX'
      });
    }

    if (!res.ok) {
      throw createSessionError('API_ERROR', `SoundCloud token refresh failed with HTTP ${res.status}`, {
        status: res.status,
        isTransient: false
      });
    }

    let data;
    try {
      data = await res.json();
    } catch (_) {
      throw createSessionError('INVALID_RESPONSE', 'SoundCloud token refresh returned invalid JSON', {
        isTransient: false
      });
    }

    const nextToken = scTokenFrom(data && data.access_token);
    if (!nextToken) {
      throw createSessionError('INVALID_RESPONSE', 'SoundCloud token refresh returned no valid access token', {
        isTransient: false
      });
    }

    const nextRefresh = scRefreshFrom(data && data.refresh_token) || snapshotAcc.refresh;
    const nextUntil = computeTokenUntil(nextToken, this.nowFn());

    if (startGeneration !== this._generation) {
      throw createSessionError('CANCELLED', 'SoundCloud session changed during refresh', { cancelled: true });
    }

    const idx = this._accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) {
      throw createSessionError('CANCELLED', 'SoundCloud account was removed during refresh', { cancelled: true });
    }

    const nextAccounts = this._accounts.map(cloneAccount);
    const updated = nextAccounts[idx];
    updated.token = nextToken;
    updated.refresh = nextRefresh;
    updated.expired = false;
    if (nextUntil !== undefined) {
      updated.until = nextUntil;
    } else {
      delete updated.until;
    }

    // Persist rotated tokens BEFORE returning the new access token.
    this._persistAccounts(nextAccounts, this._activeAccountId);
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    return nextToken;
  }

  async _ensureToken(accountId, refusedToken = null) {
    const account = this._findAccount(accountId);
    if (!account) {
      throw createSoundCloudSessionApiError('AUTH', 'SoundCloud account is not connected', {
        status: 401,
        isTransient: false
      });
    }

    const nowMs = this.nowFn();
    const expiringSoon = Number.isFinite(account.until) && (account.until - nowMs < this.earlyRefreshMs) && Boolean(account.refresh);
    const refused = Boolean(refusedToken && account.token === refusedToken);
    const needsRefresh = expiringSoon || refused || (!account.token && Boolean(account.refresh));

    if (!needsRefresh) {
      if (!account.token) {
        this._markAccountExpired(account.id);
        throw createSoundCloudSessionApiError('AUTH', 'SoundCloud session expired', {
          status: 401,
          isTransient: false
        });
      }
      return account.token;
    }

    if (!account.refresh) {
      this._markAccountExpired(account.id);
      throw createSoundCloudSessionApiError('AUTH', 'SoundCloud session expired', {
        status: 401,
        isTransient: false
      });
    }

    const existingJob = this._refreshJobs.get(account.id);
    if (existingJob) {
      return await existingJob;
    }

    const snapshot = cloneAccount(account);
    const job = this._renew(account.id, snapshot);
    this._refreshJobs.set(account.id, job);
    try {
      return await job;
    } finally {
      if (this._refreshJobs.get(account.id) === job) {
        this._refreshJobs.delete(account.id);
      }
    }
  }

  async run(accountId, fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('run requires a callback function');
    }
    this._hydrateFromVault(false);

    const targetAccount = this._findAccount(accountId);
    if (!targetAccount) {
      throw createSoundCloudSessionApiError('AUTH', 'No SoundCloud account is connected', {
        status: 401,
        isTransient: false
      });
    }

    const targetId = targetAccount.id;
    const firstToken = await this._ensureToken(targetId, null);

    try {
      const value = await fn(firstToken, targetId);
      this._clearAccountExpired(targetId);
      return value;
    } catch (err) {
      if (!err || err.code !== 'AUTH') {
        throw err;
      }

      const refreshedToken = await this._ensureToken(targetId, firstToken);
      try {
        const retryValue = await fn(refreshedToken, targetId);
        this._clearAccountExpired(targetId);
        return retryValue;
      } catch (retryErr) {
        if (retryErr && retryErr.code === 'AUTH') {
          this._markAccountExpired(targetId);
          this._lastErrorCode = 'AUTH';
          this._lastErrorMessage = 'SoundCloud session expired. Please sign in again.';
        }
        throw retryErr;
      }
    }
  }

  async _ensureUserId(accountId, token, options = {}) {
    const account = this._findAccount(accountId);
    if (account && account.me && account.me.id) {
      return account.me.id;
    }
    const rawMe = await this.apiClient.getMe(token, options);
    const profile = sanitizeProfile(rawMe);
    if (!profile || !profile.id) {
      throw createSessionError('INVALID_PROFILE', 'SoundCloud profile response is missing account ID');
    }
    this._clearAccountExpired(accountId, profile);
    return profile.id;
  }

  async verifyActiveSession(options = {}) {
    this._hydrateFromVault(false);
    const active = this._findAccount(this._activeAccountId);
    if (!active) {
      return this.getStatus();
    }

    try {
      const rawMe = await this.run(active.id, (token) => this.apiClient.getMe(token, options));
      const profile = sanitizeProfile(rawMe);
      if (profile) {
        this._clearAccountExpired(active.id, profile);
      }
      this._lastErrorCode = null;
      this._lastErrorMessage = null;
    } catch (err) {
      this._lastErrorCode = err && err.code ? err.code : 'VERIFY_FAILED';
      this._lastErrorMessage = err && err.message ? err.message : 'SoundCloud session verification failed';
    }
    return this.getStatus();
  }

  async getLikedTracks(options = {}) {
    return await this.run(options.accountId, async (token, accId) => {
      const userId = await this._ensureUserId(accId, token, options);
      return await this.apiClient.getLikedTracks(token, userId, options);
    });
  }

  async getLikedPlaylists(options = {}) {
    return await this.run(options.accountId, async (token, accId) => {
      const userId = await this._ensureUserId(accId, token, options);
      return await this.apiClient.getPlaylists(token, userId, options);
    });
  }

  async getUserAlbums(options = {}) {
    return await this.run(options.accountId, async (token, accId) => {
      const userId = await this._ensureUserId(accId, token, options);
      return await this.apiClient.getAlbums(token, userId, options);
    });
  }

  async getPlayHistory(options = {}) {
    return await this.run(options.accountId, async (token) => {
      return await this.apiClient.getPlayHistory(token, options);
    });
  }

  async getPlaylistItems(playlistId, options = {}) {
    return await this.run(options.accountId, async (token) => {
      return await this.apiClient.getPlaylistTracks(token, playlistId, options);
    });
  }

  switchAccount(accountId) {
    this._hydrateFromVault(false);
    const id = accountId !== undefined && accountId !== null ? String(accountId).trim() : '';
    const target = this._accounts.find((a) => a.id === id);
    if (!target) {
      throw createSessionError('ACCOUNT_NOT_FOUND', 'SoundCloud account not found', { status: 404 });
    }
    this._persistAccounts(this._accounts, target.id);
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    return this.getStatus();
  }

  removeAccount(accountId) {
    this._hydrateFromVault(false);
    const id = accountId !== undefined && accountId !== null ? String(accountId).trim() : '';
    if (!id || !this._accounts.some((a) => a.id === id)) {
      return this.getStatus();
    }

    this._refreshJobs.delete(id);
    const remaining = this._accounts.filter((a) => a.id !== id).map(cloneAccount);
    if (remaining.length === 0) {
      return this.disconnect();
    }

    const nextActiveId = this._activeAccountId === id ? remaining[0].id : this._activeAccountId;
    this._persistAccounts(remaining, nextActiveId);
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    return this.getStatus();
  }

  disconnect() {
    if (this.vault && typeof this.vault.deleteProvider === 'function') {
      let res;
      try {
        res = this.vault.deleteProvider(this.providerId);
      } catch (err) {
        const warning = (err && err.message) || 'Failed to remove SoundCloud session from secure storage';
        this._storageWarning = warning;
        this._storageFailed = true;
        this._lastErrorCode = 'VAULT_DELETE_FAILED';
        this._lastErrorMessage = warning;
        return { ...this.getStatus(), success: false, error: warning };
      }
      if (!res || res.ok !== true) {
        const warning = (res && res.storageWarning) || 'Failed to remove SoundCloud session from secure storage';
        this._storageWarning = warning;
        this._storageFailed = true;
        this._lastErrorCode = (res && res.status) || 'VAULT_DELETE_FAILED';
        this._lastErrorMessage = warning;
        return { ...this.getStatus(), success: false, error: warning };
      }
      this._storageWarning = res.storageWarning || null;
    } else if (this.vault) {
      const warning = 'Secure storage does not support deleting the SoundCloud session';
      this._storageWarning = warning;
      this._storageFailed = true;
      this._lastErrorCode = 'VAULT_DELETE_FAILED';
      this._lastErrorMessage = warning;
      return { ...this.getStatus(), success: false, error: warning };
    }

    this._generation += 1;
    this._refreshJobs.clear();
    this._lastErrorCode = null;
    this._lastErrorMessage = null;
    this._hydrated = true;
    this._accounts = [];
    this._activeAccountId = null;
    this._storageFailed = false;
    this._inMemoryOnly = false;
    return { ...this.getStatus(), success: true };
  }

  dispose() {
    this._generation += 1;
    this._refreshJobs.clear();
  }
}

module.exports = {
  SoundCloudSessionService,
  SoundCloudSessionState,
  claimsOf,
  computeTokenUntil,
  sanitizeProfile,
  DEFAULT_PROVIDER_ID,
  DEFAULT_EARLY_REFRESH_MS,
  DEFAULT_REFRESH_TIMEOUT_MS,
  SOUNDCLOUD_TOKEN_URL
};
