'use strict';

const crypto = require('crypto');
const { ExternalSessionStatus } = require('./external-session-verifier');
const {
  ExternalSessionVault,
  VaultStatus,
  DEFAULT_PROVIDER_ID,
  normalizeSpotifyMultiAccountRecord
} = require('./external-session-vault');
const { ExternalWebClient, validateSpDc } = require('./external-web-client');

const SPOTIFY_PROVIDER_ID = DEFAULT_PROVIDER_ID;

const IntegrationState = Object.freeze({
  DISCONNECTED: 'DISCONNECTED',
  VERIFYING: 'VERIFYING',
  CONNECTED: 'CONNECTED',
  UNVERIFIED: 'UNVERIFIED',
  EXPIRED: 'EXPIRED',
  TEMP_REFUSAL: 'TEMP_REFUSAL',
  REAUTH_REQUIRED: 'REAUTH_REQUIRED',
  CANCELLED: 'CANCELLED',
  ERROR: 'ERROR'
});

function createServiceError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  if (extra.httpStatus !== undefined) err.httpStatus = extra.httpStatus;
  return err;
}

function sanitizeAvatarUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch (_) {
    return null;
  }
}

function generateOperationId() {
  return `sp_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function sanitizeAccountEntry(entry, activeAccountId) {
  if (!entry || typeof entry !== 'object') return null;
  const acct = entry.account && typeof entry.account === 'object' ? entry.account : {};
  const id = typeof entry.id === 'string' && entry.id.trim()
    ? entry.id.trim()
    : (typeof acct.id === 'string' && acct.id.trim() ? acct.id.trim() : null);
  if (!id) return null;
  const displayName = typeof acct.displayName === 'string' && acct.displayName.trim()
    ? acct.displayName.trim()
    : (typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : null);
  const avatarUrl = sanitizeAvatarUrl(acct.avatarUrl || entry.avatarUrl || null);
  return {
    id,
    displayName,
    avatarUrl,
    expired: Boolean(entry.expired),
    lastVerifiedAt: Number.isFinite(entry.lastVerifiedAt) ? entry.lastVerifiedAt : null,
    isActive: Boolean(activeAccountId && id === activeAccountId)
  };
}

function sanitizeExternalSessionStatus(status) {
  const s = status && typeof status === 'object' ? status : {};
  const activeAccountId = typeof s.activeAccountId === 'string' && s.activeAccountId.trim()
    ? s.activeAccountId.trim()
    : null;
  const rawAccounts = Array.isArray(s.accounts) ? s.accounts : [];
  const accounts = rawAccounts
    .map((entry) => sanitizeAccountEntry(entry, activeAccountId))
    .filter(Boolean);

  return {
    connected: Boolean(s.connected),
    state: typeof s.state === 'string' && Object.prototype.hasOwnProperty.call(IntegrationState, s.state)
      ? s.state
      : IntegrationState.DISCONNECTED,
    operationId: (typeof s.operationId === 'string' || typeof s.operationId === 'number')
      ? s.operationId
      : null,
    activeAccountId,
    accounts,
    displayName: typeof s.displayName === 'string' && s.displayName.trim() ? s.displayName.trim() : null,
    avatarUrl: sanitizeAvatarUrl(s.avatarUrl),
    errorCode: typeof s.errorCode === 'string' && s.errorCode.trim() ? s.errorCode.trim() : null,
    persisted: Boolean(s.persisted),
    storageWarning: typeof s.storageWarning === 'string' && s.storageWarning.trim() ? s.storageWarning.trim() : null
  };
}

function isConfirmedAuthError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.httpStatus === 401 || err.httpStatus === 403) return true;
  return err.code === 'EXPIRED' || err.code === 'SIGNED_OUT' || err.code === 'INVALID_COOKIE';
}

function normalizeStore(rawRecord) {
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return { activeAccountId: null, accounts: [] };
  }
  const normalized = normalizeSpotifyMultiAccountRecord(rawRecord).record;
  if (!normalized || !Array.isArray(normalized.accounts)) {
    return { activeAccountId: null, accounts: [] };
  }

  const accounts = [];
  const seen = new Set();
  for (const raw of normalized.accounts) {
    if (!raw || typeof raw !== 'object') continue;
    const spDc = typeof raw.spDc === 'string' ? raw.spDc.trim() : '';
    if (!spDc) continue;
    const acct = raw.account && typeof raw.account === 'object' ? raw.account : {};
    const id = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : (typeof acct.id === 'string' && acct.id.trim() ? acct.id.trim() : 'legacy_spotify');
    if (seen.has(id)) continue;
    seen.add(id);
    const displayName = typeof acct.displayName === 'string' && acct.displayName.trim()
      ? acct.displayName.trim()
      : (typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : null);
    const avatarUrl = sanitizeAvatarUrl(acct.avatarUrl || raw.avatarUrl || null);
    accounts.push({
      id,
      authType: 'web_session',
      mode: 'web',
      spDc,
      account: {
        id,
        displayName,
        avatarUrl
      },
      expired: Boolean(raw.expired),
      lastVerifiedAt: Number.isFinite(raw.lastVerifiedAt) ? raw.lastVerifiedAt : null
    });
  }

  const activeExists = typeof normalized.activeAccountId === 'string' &&
    accounts.some((entry) => entry.id === normalized.activeAccountId);
  return {
    activeAccountId: activeExists
      ? normalized.activeAccountId
      : (accounts.length > 0 ? accounts[0].id : null),
    accounts
  };
}

class ExternalSessionService {
  constructor(options = {}) {
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();

    // Lazy safeStorage: constructor never queries safeStorage or reads the vault file.
    this.vault = options.vault || new ExternalSessionVault({
      vaultPath: options.vaultPath,
      safeStorage: options.safeStorage,
      platform: options.platform,
      allowInMemoryFallback: options.allowInMemoryFallback === true
    });

    this.webClient = options.webClient || new ExternalWebClient({
      fetchImpl: options.fetchImpl,
      cachePath: options.cachePath || options.queryCachePath || null,
      nowFn: this.nowFn
    });

    this._store = { activeAccountId: null, accounts: [] };
    this._persisted = false;
    this._storageWarning = null;
    this._generation = 0;
    this._activeOperationId = null;
    this._initPromise = null;
    this._initialized = false;
    this._state = sanitizeExternalSessionStatus({
      connected: false,
      state: IntegrationState.DISCONNECTED
    });
  }

  getVault() {
    return this.vault;
  }

  _getActiveAccount(store = this._store) {
    if (!store || !Array.isArray(store.accounts) || store.accounts.length === 0) {
      return null;
    }
    if (store.activeAccountId) {
      const match = store.accounts.find((a) => a.id === store.activeAccountId);
      if (match) return match;
    }
    return store.accounts[0];
  }

  _vaultLoadSpotify() {
    if (typeof this.vault.getProvider === 'function') {
      return this.vault.getProvider(SPOTIFY_PROVIDER_ID);
    }
    return this.vault.load();
  }

  _vaultSaveSpotify(record) {
    if (typeof this.vault.saveProvider === 'function') {
      return this.vault.saveProvider(SPOTIFY_PROVIDER_ID, record);
    }
    return this.vault.save(record);
  }

  _vaultDeleteSpotify() {
    if (typeof this.vault.deleteProvider === 'function') {
      return this.vault.deleteProvider(SPOTIFY_PROVIDER_ID);
    }
    return this.vault.clear();
  }

  _beginOperation(operationId) {
    const gen = ++this._generation;
    const opId = (typeof operationId === 'string' && operationId.trim()) || typeof operationId === 'number'
      ? operationId
      : generateOperationId();
    this._activeOperationId = opId;
    return { gen, opId };
  }

  _endOperation(gen) {
    if (gen === this._generation) {
      this._activeOperationId = null;
    }
  }

  _setState(overrides = {}) {
    const active = this._getActiveAccount();
    this._state = sanitizeExternalSessionStatus({
      connected: false,
      state: IntegrationState.DISCONNECTED,
      operationId: overrides.operationId !== undefined ? overrides.operationId : this._activeOperationId,
      activeAccountId: overrides.activeAccountId !== undefined
        ? overrides.activeAccountId
        : (active ? active.id : null),
      accounts: overrides.accounts !== undefined ? overrides.accounts : this._store.accounts,
      displayName: overrides.displayName !== undefined
        ? overrides.displayName
        : (active && active.account ? active.account.displayName : null),
      avatarUrl: overrides.avatarUrl !== undefined
        ? overrides.avatarUrl
        : (active && active.account ? active.account.avatarUrl : null),
      errorCode: overrides.errorCode !== undefined ? overrides.errorCode : null,
      persisted: overrides.persisted !== undefined ? overrides.persisted : this._persisted,
      storageWarning: overrides.storageWarning !== undefined ? overrides.storageWarning : this._storageWarning,
      ...overrides
    });
    if (this.onStateChange) {
      try {
        this.onStateChange(this.getStatus());
      } catch (_) {}
    }
    return this.getStatus();
  }

  getStatus() {
    return sanitizeExternalSessionStatus(this._state);
  }

  /**
   * Idempotent post-app.whenReady() initialization.
   * Restores multi-account Spotify records and migrates legacy single-record
   * sessions non-destructively without ever claiming CONNECTED prior to live verification.
   */
  async initialize() {
    if (this._initialized) {
      return this.getStatus();
    }
    if (this._initPromise) {
      return await this._initPromise;
    }

    const run = async () => {
      const { gen, opId } = this._beginOperation('init');
      try {
        const loaded = this._vaultLoadSpotify();
        if (gen !== this._generation) {
          return this.getStatus();
        }

        if (!loaded || !loaded.ok) {
          this._store = { activeAccountId: null, accounts: [] };
          this._persisted = false;
          this._storageWarning = (loaded && loaded.storageWarning) || null;
          this._initialized = true;
          return this._setState({
            connected: false,
            state: IntegrationState.ERROR,
            operationId: opId,
            activeAccountId: null,
            accounts: [],
            displayName: null,
            avatarUrl: null,
            errorCode: (loaded && loaded.status) || VaultStatus.CORRUPTED,
            persisted: false,
            storageWarning: this._storageWarning
          });
        }

        if (!loaded.data) {
          this._store = { activeAccountId: null, accounts: [] };
          this._persisted = false;
          this._storageWarning = loaded.storageWarning || null;
          this._initialized = true;
          return this._setState({
            connected: false,
            state: IntegrationState.DISCONNECTED,
            operationId: opId,
            activeAccountId: null,
            accounts: [],
            displayName: null,
            avatarUrl: null,
            errorCode: null,
            persisted: false,
            storageWarning: this._storageWarning
          });
        }

        // Preserve legacy PKCE-only records non-destructively while requiring web-session sign-in.
        const isLegacyPkceOnly = !Array.isArray(loaded.data.accounts) &&
          loaded.data.authType === 'pkce' &&
          !loaded.data.spDc;
        if (isLegacyPkceOnly) {
          this._store = { activeAccountId: null, accounts: [] };
          this._persisted = Boolean(loaded.persisted);
          this._storageWarning = loaded.storageWarning || 'Legacy session preserved; sign in with Spotify web session';
          this._initialized = true;
          return this._setState({
            connected: false,
            state: IntegrationState.REAUTH_REQUIRED,
            operationId: opId,
            activeAccountId: null,
            accounts: [],
            displayName: typeof loaded.data.displayName === 'string' ? loaded.data.displayName : null,
            avatarUrl: sanitizeAvatarUrl(loaded.data.avatarUrl),
            errorCode: 'REAUTH_REQUIRED',
            persisted: this._persisted,
            storageWarning: this._storageWarning
          });
        }

        const store = normalizeStore(loaded.data);
        this._store = store;
        this._persisted = Boolean(loaded.persisted);
        this._storageWarning = loaded.storageWarning || null;
        this._initialized = true;

        const active = this._getActiveAccount(store);
        if (!active) {
          return this._setState({
            connected: false,
            state: IntegrationState.DISCONNECTED,
            operationId: opId,
            activeAccountId: null,
            accounts: [],
            displayName: null,
            avatarUrl: null,
            errorCode: null,
            persisted: false,
            storageWarning: this._storageWarning
          });
        }

        // Never report CONNECTED solely because a stored record exists.
        return this._setState({
          connected: false,
          state: active.expired ? IntegrationState.EXPIRED : IntegrationState.UNVERIFIED,
          operationId: opId,
          errorCode: active.expired ? 'EXPIRED' : null,
          persisted: this._persisted,
          storageWarning: this._storageWarning
        });
      } finally {
        this._endOperation(gen);
      }
    };

    this._initPromise = run().finally(() => {
      this._initPromise = null;
    });
    return await this._initPromise;
  }

  /**
   * Validates sp_dc, clears token cache for that cookie, performs live profile verification,
   * checks isCurrentOperation() before persisting, and returns sanitized status.
   * Reports CONNECTED only after both profile verification and vault persistence succeed.
   */
  async verifyAndSaveWebSession({ spDc, operationId, isCurrentOperation } = {}) {
    const { gen, opId } = this._beginOperation(operationId);
    const isCurrent = () => gen === this._generation && (typeof isCurrentOperation !== 'function' || Boolean(isCurrentOperation()));

    try {
      let cleanSpDc;
      try {
        cleanSpDc = validateSpDc(spDc);
      } catch (err) {
        if (isCurrent() && !this._getActiveAccount()) {
          this._setState({
            connected: false,
            state: IntegrationState.ERROR,
            operationId: opId,
            errorCode: (err && err.code) || 'INVALID_COOKIE'
          });
        }
        throw createServiceError((err && err.code) || 'INVALID_COOKIE', 'Invalid Spotify session cookie');
      }

      this.webClient.clearCache(cleanSpDc);

      let profile;
      try {
        profile = await this.webClient.getProfile(cleanSpDc);
      } catch (err) {
        const code = (err && typeof err.code === 'string' && err.code) || 'UPSTREAM_ERROR';
        if (isCurrent() && !this._getActiveAccount()) {
          const nextState = isConfirmedAuthError(err)
            ? IntegrationState.EXPIRED
            : IntegrationState.TEMP_REFUSAL;
          this._setState({
            connected: false,
            state: nextState,
            operationId: opId,
            errorCode: code
          });
        }
        throw createServiceError(code, 'Failed to verify Spotify web session', { httpStatus: err && err.httpStatus });
      }

      if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string' || !profile.id.trim()) {
        throw createServiceError('INVALID_PROFILE', 'Spotify profile verification returned invalid data');
      }

      if (!isCurrent()) {
        return this.getStatus();
      }

      const accountId = profile.id.trim();
      const displayName = typeof profile.displayName === 'string' && profile.displayName.trim()
        ? profile.displayName.trim()
        : accountId;
      const avatarUrl = sanitizeAvatarUrl(profile.avatarUrl);
      const entry = {
        id: accountId,
        authType: 'web_session',
        mode: 'web',
        spDc: cleanSpDc,
        account: {
          id: accountId,
          displayName,
          avatarUrl
        },
        expired: false,
        lastVerifiedAt: this.nowFn()
      };

      const existingIdx = this._store.accounts.findIndex((a) => a.id === accountId);
      const nextAccounts = this._store.accounts.map((a) => ({
        ...a,
        account: { ...a.account }
      }));
      if (existingIdx >= 0) {
        nextAccounts[existingIdx] = entry;
      } else {
        nextAccounts.push(entry);
      }
      const nextStore = {
        activeAccountId: accountId,
        accounts: nextAccounts
      };

      if (!isCurrent()) {
        return this.getStatus();
      }

      const saveRes = this._vaultSaveSpotify(nextStore);
      if (!isCurrent()) {
        return this.getStatus();
      }
      if (!saveRes || !saveRes.ok || saveRes.persisted !== true) {
        const storageWarning = (saveRes && saveRes.storageWarning) || 'Session could not be persisted to secure storage';
        const errorCode = (saveRes && saveRes.status) || ExternalSessionStatus.UNSUPPORTED_STORAGE;
        return this._setState({
          connected: false,
          state: IntegrationState.ERROR,
          operationId: opId,
          errorCode,
          persisted: false,
          storageWarning
        });
      }

      if (!isCurrent()) {
        return this.getStatus();
      }

      this._store = nextStore;
      this._persisted = true;
      this._storageWarning = saveRes.storageWarning || null;
      this._initialized = true;

      return this._setState({
        connected: true,
        state: IntegrationState.CONNECTED,
        operationId: opId,
        activeAccountId: accountId,
        accounts: nextStore.accounts,
        displayName,
        avatarUrl,
        errorCode: null,
        persisted: true,
        storageWarning: this._storageWarning
      });
    } finally {
      this._endOperation(gen);
    }
  }

  /**
   * Performs live verification of the active Spotify web session.
   * Confirmed 401/EXPIRED/SIGNED_OUT marks expired: true keeping the account record for reconnect.
   * Transient 429/5xx/network failures set TEMP_REFUSAL while preserving the session intact.
   */
  async verifyActiveSession() {
    const active = this._getActiveAccount();
    if (!active) {
      return this._setState({
        connected: false,
        state: IntegrationState.DISCONNECTED,
        activeAccountId: null,
        accounts: [],
        displayName: null,
        avatarUrl: null,
        errorCode: null
      });
    }

    const { gen, opId } = this._beginOperation();
    const targetId = active.id;
    const targetSpDc = active.spDc;

    try {
      let profile;
      try {
        profile = await this.webClient.getProfile(targetSpDc);
      } catch (err) {
        if (gen !== this._generation) {
          return this.getStatus();
        }
        if (isConfirmedAuthError(err)) {
          this._markAccountExpired(targetId, true);
          return this._setState({
            connected: false,
            state: IntegrationState.EXPIRED,
            operationId: opId,
            errorCode: (err && err.code) || 'EXPIRED'
          });
        }
        // Transient refusal (429/5xx/network/upstream): preserve session intact.
        return this._setState({
          connected: false,
          state: IntegrationState.TEMP_REFUSAL,
          operationId: opId,
          errorCode: (err && err.code) || 'TEMP_REFUSAL'
        });
      }

      if (gen !== this._generation) {
        return this.getStatus();
      }

      if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string' || !profile.id.trim()) {
        return this._setState({
          connected: false,
          state: IntegrationState.TEMP_REFUSAL,
          operationId: opId,
          errorCode: 'INVALID_PROFILE'
        });
      }

      const verifiedId = profile.id.trim();
      const displayName = typeof profile.displayName === 'string' && profile.displayName.trim()
        ? profile.displayName.trim()
        : verifiedId;
      const avatarUrl = sanitizeAvatarUrl(profile.avatarUrl);
      const nextAccounts = this._store.accounts.map((a) => {
        if (a.id !== targetId) {
          return { ...a, account: { ...a.account } };
        }
        return {
          ...a,
          id: verifiedId,
          account: {
            id: verifiedId,
            displayName,
            avatarUrl
          },
          expired: false,
          lastVerifiedAt: this.nowFn()
        };
      });
      const nextStore = {
        activeAccountId: this._store.activeAccountId === targetId ? verifiedId : this._store.activeAccountId,
        accounts: nextAccounts
      };

      const saveRes = this._vaultSaveSpotify(nextStore);
      if (gen !== this._generation) {
        return this.getStatus();
      }
      if (!saveRes || !saveRes.ok || saveRes.persisted !== true) {
        return this._setState({
          connected: false,
          state: IntegrationState.ERROR,
          operationId: opId,
          errorCode: (saveRes && saveRes.status) || ExternalSessionStatus.UNSUPPORTED_STORAGE,
          persisted: false,
          storageWarning: (saveRes && saveRes.storageWarning) || 'Session could not be persisted to secure storage'
        });
      }

      this._store = nextStore;
      this._persisted = true;
      this._storageWarning = saveRes.storageWarning || null;

      return this._setState({
        connected: true,
        state: IntegrationState.CONNECTED,
        operationId: opId,
        errorCode: null,
        persisted: true,
        storageWarning: this._storageWarning
      });
    } finally {
      this._endOperation(gen);
    }
  }

  _markAccountExpired(accountId, expired) {
    let changed = false;
    const nextAccounts = this._store.accounts.map((a) => {
      if (a.id !== accountId) {
        return { ...a, account: { ...a.account } };
      }
      if (Boolean(a.expired) !== Boolean(expired) || !expired) {
        changed = true;
      }
      return {
        ...a,
        account: { ...a.account },
        expired: Boolean(expired),
        ...(!expired ? { lastVerifiedAt: this.nowFn() } : {})
      };
    });
    if (!changed) return;

    const nextStore = {
      activeAccountId: this._store.activeAccountId,
      accounts: nextAccounts
    };
    this._store = nextStore;
    const saveRes = this._vaultSaveSpotify(nextStore);
    if (saveRes && saveRes.ok) {
      this._persisted = Boolean(saveRes.persisted);
      this._storageWarning = saveRes.storageWarning || null;
    } else if (saveRes) {
      this._storageWarning = saveRes.storageWarning || this._storageWarning;
    }
  }

  async _withActiveAccount(fn) {
    const active = this._getActiveAccount();
    if (!active) {
      throw createServiceError('SIGNED_OUT', 'Spotify session is not connected');
    }
    const targetId = active.id;
    const targetSpDc = active.spDc;
    try {
      const result = await fn(active);
      if (active.expired && this._store.accounts.some((a) => a.id === targetId && a.spDc === targetSpDc)) {
        this._markAccountExpired(targetId, false);
        if (this._store.activeAccountId === targetId) {
          this._setState({
            connected: this._persisted,
            state: this._persisted ? IntegrationState.CONNECTED : IntegrationState.UNVERIFIED,
            errorCode: null
          });
        }
      }
      return result;
    } catch (err) {
      if (isConfirmedAuthError(err)) {
        const stillSame = this._store.accounts.some((a) => a.id === targetId && a.spDc === targetSpDc);
        if (stillSame) {
          this._markAccountExpired(targetId, true);
          if (this._store.activeAccountId === targetId) {
            this._setState({
              connected: false,
              state: IntegrationState.EXPIRED,
              errorCode: (err && err.code) || 'EXPIRED'
            });
          }
        }
      }
      throw err;
    }
  }

  async getProfile() {
    return await this._withActiveAccount((active) => this.webClient.getProfile(active.spDc));
  }

  async getPlaylists(opts = {}) {
    return await this._withActiveAccount((active) => this.webClient.getPlaylists(active.spDc, opts));
  }

  async getLikedTracks(opts = {}) {
    return await this._withActiveAccount((active) => this.webClient.getLikedTracks(active.spDc, opts));
  }

  async getPlaylistItems(playlistId, opts = {}) {
    return await this._withActiveAccount((active) => this.webClient.getPlaylistTracks(active.spDc, playlistId, opts));
  }

  async getSavedAlbums() {
    const active = this._getActiveAccount();
    if (!active) {
      throw createServiceError('SIGNED_OUT', 'Spotify session is not connected');
    }
    return await this.webClient.getSavedAlbums();
  }

  switchAccount(accountId) {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw createServiceError('INVALID_ARGUMENT', 'Account ID is required');
    }
    const targetId = accountId.trim();
    const target = this._store.accounts.find((a) => a.id === targetId);
    if (!target) {
      throw createServiceError('ACCOUNT_NOT_FOUND', 'Spotify account not found');
    }

    this._generation += 1;
    this._activeOperationId = null;
    this.webClient.clearCache();

    const nextStore = {
      activeAccountId: target.id,
      accounts: this._store.accounts.map((a) => ({ ...a, account: { ...a.account } }))
    };
    const saveRes = this._vaultSaveSpotify(nextStore);
    if (!saveRes || !saveRes.ok || saveRes.persisted !== true) {
      return this._setState({
        connected: false,
        state: IntegrationState.ERROR,
        errorCode: (saveRes && saveRes.status) || ExternalSessionStatus.UNSUPPORTED_STORAGE,
        persisted: false,
        storageWarning: (saveRes && saveRes.storageWarning) || 'Session could not be persisted to secure storage'
      });
    }

    this._store = nextStore;
    this._persisted = true;
    this._storageWarning = saveRes.storageWarning || null;

    return this._setState({
      connected: false,
      state: target.expired ? IntegrationState.EXPIRED : IntegrationState.UNVERIFIED,
      errorCode: target.expired ? 'EXPIRED' : null,
      persisted: true,
      storageWarning: this._storageWarning
    });
  }

  removeAccount(accountId) {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw createServiceError('INVALID_ARGUMENT', 'Account ID is required');
    }
    const targetId = accountId.trim();
    const removed = this._store.accounts.find((a) => a.id === targetId);
    if (!removed) {
      return this.getStatus();
    }

    this._generation += 1;
    this._activeOperationId = null;
    this.webClient.clearCache(removed.spDc);

    const remaining = this._store.accounts
      .filter((a) => a.id !== targetId)
      .map((a) => ({ ...a, account: { ...a.account } }));

    if (remaining.length === 0) {
      return this.disconnect();
    }

    const removedActive = this._store.activeAccountId === targetId;
    const nextActiveId = removedActive ? remaining[0].id : this._store.activeAccountId;
    const nextStore = {
      activeAccountId: nextActiveId,
      accounts: remaining
    };
    const saveRes = this._vaultSaveSpotify(nextStore);
    if (!saveRes || !saveRes.ok) {
      return this._setState({
        connected: false,
        state: IntegrationState.ERROR,
        errorCode: (saveRes && saveRes.status) || ExternalSessionStatus.UNSUPPORTED_STORAGE,
        persisted: false,
        storageWarning: (saveRes && saveRes.storageWarning) || 'Session could not be persisted to secure storage'
      });
    }

    this._store = nextStore;
    this._persisted = Boolean(saveRes.persisted);
    this._storageWarning = saveRes.storageWarning || null;

    const nextActive = this._getActiveAccount(nextStore);
    if (removedActive) {
      return this._setState({
        connected: false,
        state: nextActive && nextActive.expired ? IntegrationState.EXPIRED : IntegrationState.UNVERIFIED,
        errorCode: nextActive && nextActive.expired ? 'EXPIRED' : null
      });
    }
    return this._setState({
      connected: this._state.connected,
      state: this._state.state,
      errorCode: this._state.errorCode
    });
  }

  disconnect() {
    const delRes = this._vaultDeleteSpotify();
    if (!delRes || delRes.ok !== true) {
      const error = (delRes && (delRes.storageWarning || delRes.error || delRes.status)) ||
        'Failed to remove stored Spotify session';
      return {
        ...this.getStatus(),
        success: false,
        error
      };
    }
    this._generation += 1;
    this._activeOperationId = null;
    this.webClient.clearCache();
    this._store = { activeAccountId: null, accounts: [] };
    this._persisted = false;
    this._storageWarning = null;
    return this._setState({
      connected: false,
      state: IntegrationState.DISCONNECTED,
      operationId: null,
      activeAccountId: null,
      accounts: [],
      displayName: null,
      avatarUrl: null,
      errorCode: null,
      persisted: false,
      storageWarning: null
    });
  }

  logout() {
    return this.disconnect();
  }
}

module.exports = {
  ExternalSessionService,
  ExternalSessionStatus,
  IntegrationState,
  sanitizeExternalSessionStatus,
  SPOTIFY_PROVIDER_ID
};
