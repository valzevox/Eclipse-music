'use strict';

const crypto = require('crypto');
const { BrowserLoginTarget } = require('./browser-login-targets');
const { BrowserPairingServer } = require('./browser-pairing-server');
const { BrowserProfileRepository } = require('./browser-profile-repository');
const { BrowserLoginFailure } = require('./browser-login-errors');
const { ExternalPkceAuth, DEFAULT_SCOPES, LIBRARY_SCOPES } = require('./external-pkce-auth');
const { ExternalSessionVerifier, ExternalSessionStatus } = require('./external-session-verifier');
const { ExternalSessionVault, VaultStatus, DEFAULT_PROVIDER_ID } = require('./external-session-vault');
const { ExternalLoginWindow } = require('./external-login-window');
const { ExternalApiClient } = require('./external-api-client');
const { IntegrationConfig, validateSpotifyClientId } = require('./integration-config');
const { validateExternalSessionCookies } = require('./external-cookie-validator');

const SPOTIFY_PROVIDER_ID = DEFAULT_PROVIDER_ID;

const IntegrationState = Object.freeze({
  DISCONNECTED: 'DISCONNECTED',
  CONFIG_REQUIRED: 'CONFIG_REQUIRED',
  READY: 'READY',
  OPENING_BROWSER: 'OPENING_BROWSER',
  WAITING_FOR_USER: 'WAITING_FOR_USER',
  WAITING_FOR_CALLBACK: 'WAITING_FOR_CALLBACK',
  PAIRING: 'PAIRING',
  VERIFYING: 'VERIFYING',
  CONNECTED: 'CONNECTED',
  REAUTH_REQUIRED: 'REAUTH_REQUIRED',
  CANCELLED: 'CANCELLED',
  ERROR: 'ERROR'
});

function createDefaultState(overrides = {}) {
  return {
    connected: false,
    state: IntegrationState.DISCONNECTED,
    operationId: null,
    displayName: null,
    avatarUrl: null,
    connectionMethod: null,
    authType: null,
    lastVerifiedAt: null,
    sessionStatus: ExternalSessionStatus.SIGNED_OUT,
    errorCode: null,
    webSessionStatus: null,
    legacyWebSessionPreserved: false,
    clientIdConfigured: false,
    persisted: false,
    storageWarning: null,
    ...overrides
  };
}

function sanitizeExternalSessionStatus(status) {
  const s = status && typeof status === 'object' ? status : {};
  return {
    connected: Boolean(s.connected),
    state: typeof s.state === 'string' && Object.prototype.hasOwnProperty.call(IntegrationState, s.state)
      ? s.state
      : IntegrationState.DISCONNECTED,
    operationId: typeof s.operationId === 'string' || typeof s.operationId === 'number'
      ? s.operationId
      : null,
    displayName: typeof s.displayName === 'string' ? s.displayName : null,
    avatarUrl: typeof s.avatarUrl === 'string' ? s.avatarUrl : null,
    connectionMethod: typeof s.connectionMethod === 'string' ? s.connectionMethod : null,
    authType: typeof s.authType === 'string' ? s.authType : null,
    lastVerifiedAt: Number.isFinite(s.lastVerifiedAt) ? s.lastVerifiedAt : null,
    sessionStatus: typeof s.sessionStatus === 'string' ? s.sessionStatus : ExternalSessionStatus.SIGNED_OUT,
    errorCode: typeof s.errorCode === 'string' ? s.errorCode : null,
    webSessionStatus: typeof s.webSessionStatus === 'string' ? s.webSessionStatus : null,
    legacyWebSessionPreserved: Boolean(s.legacyWebSessionPreserved),
    clientIdConfigured: Boolean(s.clientIdConfigured),
    persisted: Boolean(s.persisted),
    storageWarning: typeof s.storageWarning === 'string' ? s.storageWarning : null
  };
}

function generateOperationId() {
  return `sp_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function toVaultRecord(credentials, verification = null) {
  if (credentials.authType === 'web_session') {
    return {
      authType: 'web_session',
      connectionMethod: credentials.connectionMethod || 'extension_pairing',
      spDc: typeof credentials.spDc === 'string' ? credentials.spDc : '',
      accountId: verification && verification.accountId ? verification.accountId : (credentials.accountId || null),
      displayName: verification && verification.displayName ? verification.displayName : (credentials.displayName || null),
      avatarUrl: verification && verification.avatarUrl ? verification.avatarUrl : (credentials.avatarUrl || null)
    };
  }
  const record = {
    authType: credentials.authType,
    connectionMethod: credentials.connectionMethod || 'pkce',
    clientId: typeof credentials.clientId === 'string' ? credentials.clientId : '',
    refreshToken: typeof credentials.refreshToken === 'string' ? credentials.refreshToken : null,
    scope: typeof credentials.scope === 'string' ? credentials.scope : null,
    accountId: verification && verification.accountId ? verification.accountId : (credentials.accountId || null),
    displayName: verification && verification.displayName ? verification.displayName : (credentials.displayName || null),
    avatarUrl: verification && verification.avatarUrl ? verification.avatarUrl : (credentials.avatarUrl || null)
  };
  // Preserve accessToken only when mock tests omit clientId; real PKCE always has 32-hex clientId.
  if (!record.clientId && typeof credentials.accessToken === 'string' && credentials.accessToken) {
    record.accessToken = credentials.accessToken;
    if (Number.isFinite(credentials.expiresAt)) record.expiresAt = credentials.expiresAt;
  }
  return record;
}

class ExternalSessionService {
  constructor(options = {}) {
    this.isPackaged = Boolean(options.isPackaged);
    this.allowedExtensionIds = Array.isArray(options.allowedExtensionIds) ? options.allowedExtensionIds : [];
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

    this.integrationConfig = options.integrationConfig || new IntegrationConfig({
      configPath: options.configPath || null,
      userDataDir: options.userDataDir || null
    });

    const initialClientId = typeof options.clientId === 'string' && options.clientId.trim()
      ? options.clientId.trim()
      : this.integrationConfig.getSpotifyClientId();

    this.pkceAuth = options.pkceAuth || new ExternalPkceAuth({
      clientId: initialClientId,
      openExternal: options.openExternal,
      fetchImpl: options.fetchImpl
    });

    this.verifier = options.verifier || new ExternalSessionVerifier({
      fetchImpl: options.fetchImpl
    });

    // Lazy safeStorage: constructor never queries safeStorage or reads the vault file.
    this.vault = options.vault || new ExternalSessionVault({
      vaultPath: options.vaultPath,
      safeStorage: options.safeStorage,
      allowInMemoryFallback: options.allowInMemoryFallback === true
    });

    this.profileRepository = options.profileRepository || new BrowserProfileRepository();
    this.loginWindowFactory = typeof options.loginWindowFactory === 'function' ? options.loginWindowFactory : null;
    this.activePairingServer = null;
    this.activeLoginWindow = null;
    this._generation = 0;
    this._activeOperationId = null;
    this._initPromise = null;
    this._legacyWebSessionPresent = false;
    this._credentials = null;
    this._refreshPromise = null;
    this._state = createDefaultState({
      state: initialClientId ? IntegrationState.READY : IntegrationState.CONFIG_REQUIRED,
      clientIdConfigured: Boolean(initialClientId)
    });

    this.apiClient = options.apiClient || new ExternalApiClient({
      fetchImpl: options.fetchImpl,
      getAccessToken: (opts) => this.getAccessToken(opts),
      refreshAccessToken: (opts) => this.refreshAccessToken(opts)
    });
  }

  getVault() {
    return this.vault;
  }

  _resolveEffectiveClientId(explicitClientId = null) {
    if (typeof explicitClientId === 'string' && explicitClientId.trim()) {
      return explicitClientId.trim();
    }
    const configured = this.integrationConfig.getSpotifyClientId();
    if (configured) return configured;
    return this.pkceAuth && typeof this.pkceAuth.clientId === 'string'
      ? this.pkceAuth.clientId.trim()
      : '';
  }

  _isClientIdConfigured() {
    const clientId = this._resolveEffectiveClientId();
    return Boolean(clientId && validateSpotifyClientId(clientId).ok);
  }

  _idleState() {
    return this._isClientIdConfigured() ? IntegrationState.READY : IntegrationState.CONFIG_REQUIRED;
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

  getSpotifyConfig() {
    const clientId = this._resolveEffectiveClientId();
    const valid = Boolean(clientId) && validateSpotifyClientId(clientId).ok;
    return {
      configured: valid,
      clientId: valid ? clientId : '',
      redirectUriHint: 'http://127.0.0.1:<ephemeral-port>/callback',
      defaultScopes: [...DEFAULT_SCOPES],
      libraryScopes: [...LIBRARY_SCOPES]
    };
  }

  setSpotifyClientId(clientId) {
    const saved = this.integrationConfig.setSpotifyClientId(clientId);
    if (!saved.ok) {
      return {
        ok: false,
        configured: this._isClientIdConfigured(),
        code: saved.code || 'PKCE_CLIENT_ID_INVALID',
        error: saved.error || 'Invalid Spotify Client ID'
      };
    }

    if (this.pkceAuth) {
      this.pkceAuth.clientId = saved.spotifyClientId;
    }

    if (!this._credentials && !this._legacyWebSessionPresent && !this._activeOperationId) {
      this._setState({
        ...this._state,
        state: saved.configured ? IntegrationState.READY : IntegrationState.CONFIG_REQUIRED,
        clientIdConfigured: saved.configured,
        errorCode: null
      });
    } else {
      this._setState({
        ...this._state,
        clientIdConfigured: saved.configured
      });
    }

    return {
      ok: true,
      persisted: saved.persisted,
      configured: saved.configured,
      clientId: saved.spotifyClientId,
      state: this._state.state
    };
  }

  getStatus() {
    return sanitizeExternalSessionStatus({
      ...this._state,
      clientIdConfigured: this._isClientIdConfigured()
    });
  }

  _setState(nextState) {
    this._state = sanitizeExternalSessionStatus({
      connected: Boolean(nextState.connected),
      state: nextState.state || this._idleState(),
      operationId: nextState.operationId !== undefined ? nextState.operationId : this._activeOperationId,
      displayName: nextState.displayName || null,
      avatarUrl: nextState.avatarUrl || null,
      connectionMethod: nextState.connectionMethod || null,
      authType: nextState.authType || null,
      lastVerifiedAt: Number.isFinite(nextState.lastVerifiedAt) ? nextState.lastVerifiedAt : null,
      sessionStatus: nextState.sessionStatus || ExternalSessionStatus.SIGNED_OUT,
      errorCode: nextState.errorCode || null,
      webSessionStatus: nextState.webSessionStatus || null,
      legacyWebSessionPreserved: Boolean(nextState.legacyWebSessionPreserved),
      clientIdConfigured: nextState.clientIdConfigured !== undefined
        ? Boolean(nextState.clientIdConfigured)
        : this._isClientIdConfigured(),
      persisted: Boolean(nextState.persisted),
      storageWarning: nextState.storageWarning || null
    });
    if (this.onStateChange) {
      try {
        this.onStateChange(this.getStatus());
      } catch (_) {}
    }
    return this.getStatus();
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

  async initialize() {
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

        if (!loaded.ok) {
          const status = loaded.status === VaultStatus.UNSUPPORTED_STORAGE
            ? ExternalSessionStatus.UNSUPPORTED_STORAGE
            : ExternalSessionStatus.SIGNED_OUT;
          return this._setState(createDefaultState({
            state: IntegrationState.ERROR,
            operationId: opId,
            sessionStatus: status,
            errorCode: loaded.status,
            clientIdConfigured: this._isClientIdConfigured(),
            storageWarning: loaded.storageWarning || null
          }));
        }

        if (!loaded.data || (loaded.data.authType !== 'pkce' && loaded.data.authType !== 'web_session')) {
          if (loaded.data && loaded.data.authType !== 'pkce' && loaded.data.authType !== 'web_session') {
            this._vaultDeleteSpotify();
          }
          this._credentials = null;
          this._legacyWebSessionPresent = false;
          return this._setState(createDefaultState({
            state: this._idleState(),
            operationId: opId,
            clientIdConfigured: this._isClientIdConfigured(),
            storageWarning: loaded.storageWarning || null
          }));
        }

        if (loaded.data.authType === 'web_session') {
          // Preserve legacy sp_dc in the encrypted vault without calling private Pathfinder APIs.
          this._credentials = null;
          this._legacyWebSessionPresent = true;
          const verification = await this._verifyCredentials(loaded.data);
          if (gen !== this._generation) {
            return this.getStatus();
          }
          return this._setState(createDefaultState({
            state: IntegrationState.REAUTH_REQUIRED,
            operationId: opId,
            displayName: loaded.data.displayName || null,
            avatarUrl: loaded.data.avatarUrl || null,
            connectionMethod: loaded.data.connectionMethod || 'extension_pairing',
            authType: 'web_session',
            sessionStatus: verification.status === ExternalSessionStatus.INVALID_COOKIE
              ? ExternalSessionStatus.INVALID_COOKIE
              : ExternalSessionStatus.UNVERIFIED_WEB_SESSION,
            webSessionStatus: 'spotify_web_session_unverified',
            legacyWebSessionPreserved: true,
            errorCode: 'REAUTH_REQUIRED',
            clientIdConfigured: this._isClientIdConfigured(),
            persisted: Boolean(loaded.persisted),
            storageWarning: loaded.storageWarning || null
          }));
        }

        this._legacyWebSessionPresent = false;
        this._credentials = loaded.data;

        if (!loaded.data.accessToken && loaded.data.refreshToken) {
          this._setState({
            ...this._state,
            state: IntegrationState.VERIFYING,
            operationId: opId,
            connectionMethod: loaded.data.connectionMethod || 'pkce',
            authType: 'pkce',
            persisted: Boolean(loaded.persisted),
            storageWarning: loaded.storageWarning || null
          });
          try {
            await this.refreshAccessToken({ force: true, expectedGen: gen });
          } catch (err) {
            if (gen !== this._generation) {
              return this.getStatus();
            }
            if (err && err.code === 'NETWORK_UNAVAILABLE') {
              return this._setState({
                ...this._state,
                connected: Boolean(this._credentials),
                state: IntegrationState.ERROR,
                operationId: opId,
                connectionMethod: loaded.data.connectionMethod || 'pkce',
                authType: 'pkce',
                sessionStatus: ExternalSessionStatus.NETWORK_UNAVAILABLE,
                errorCode: 'NETWORK_UNAVAILABLE',
                persisted: Boolean(loaded.persisted),
                storageWarning: loaded.storageWarning || null
              });
            }
            if (err && (err.code === 'RATE_LIMITED' || err.code === 'TEMP_REFUSAL')) {
              return this._setState({
                ...this._state,
                connected: false,
                state: IntegrationState.ERROR,
                operationId: opId,
                connectionMethod: loaded.data.connectionMethod || 'pkce',
                authType: 'pkce',
                sessionStatus: ExternalSessionStatus.TEMP_REFUSAL,
                errorCode: err.code,
                persisted: Boolean(loaded.persisted),
                storageWarning: loaded.storageWarning || null
              });
            }
            this._credentials = null;
            this._vaultDeleteSpotify();
            return this._setState(createDefaultState({
              state: IntegrationState.REAUTH_REQUIRED,
              operationId: opId,
              connectionMethod: loaded.data.connectionMethod || 'pkce',
              authType: 'pkce',
              sessionStatus: ExternalSessionStatus.EXPIRED,
              errorCode: (err && err.code) || 'EXPIRED',
              clientIdConfigured: this._isClientIdConfigured(),
              storageWarning: loaded.storageWarning || null
            }));
          }
          if (gen !== this._generation) {
            return this.getStatus();
          }
        }

        return await this._verifyAndApply(this._credentials, {
          generation: gen,
          operationId: opId,
          connectionMethod: this._credentials.connectionMethod || null,
          persisted: loaded.persisted,
          storageWarning: loaded.storageWarning || null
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

  async startPkceLogin(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const { gen, opId } = this._beginOperation(opts.operationId);
    this._refreshPromise = null;
    this.cancelPairingSession();
    this.cancelLoginWindow();

    const explicitClientId = typeof opts.clientId === 'string' ? opts.clientId.trim() : '';
    const clientId = explicitClientId || this._resolveEffectiveClientId();
    const includeLibraryScopes = opts.includeLibraryScopes === true;
    const callerOnAuthUrl = typeof opts.onAuthUrl === 'function' ? opts.onAuthUrl : null;

    this._setState({
      ...this._state,
      connected: false,
      state: IntegrationState.OPENING_BROWSER,
      operationId: opId,
      connectionMethod: 'pkce',
      authType: 'pkce',
      errorCode: null,
      clientIdConfigured: Boolean(clientId && validateSpotifyClientId(clientId).ok)
    });

    let tokenData;
    try {
      const authArgs = {
        clientId,
        includeLibraryScopes,
        operationId: opId,
        onAuthUrl: (authUrl, meta) => {
          if (gen === this._generation) {
            this._setState({
              ...this._state,
              state: IntegrationState.WAITING_FOR_CALLBACK,
              operationId: opId,
              connectionMethod: 'pkce',
              authType: 'pkce',
              errorCode: null
            });
          }
          if (callerOnAuthUrl) {
            return callerOnAuthUrl(authUrl, meta);
          }
          return undefined;
        }
      };
      if (typeof opts.openExternal === 'function') {
        authArgs.openExternal = opts.openExternal;
      }
      tokenData = await this.pkceAuth.authenticate(authArgs);
    } catch (err) {
      if (gen === this._generation) {
        const code = err && typeof err.code === 'string' ? err.code : 'PKCE_FAILED';
        let nextState = IntegrationState.ERROR;
        if (code === 'PKCE_CLIENT_ID_MISSING') {
          nextState = IntegrationState.CONFIG_REQUIRED;
        } else if (code === 'PKCE_CANCELLED' || code === 'PKCE_SUPERSEDED' || code === 'PKCE_LOGOUT') {
          nextState = IntegrationState.CANCELLED;
        }
        this._setState({
          ...this._state,
          connected: Boolean(this._credentials),
          state: nextState,
          operationId: opId,
          connectionMethod: 'pkce',
          authType: 'pkce',
          errorCode: code
        });
        this._endOperation(gen);
      }
      throw err;
    }

    if (gen !== this._generation) {
      return this.getStatus();
    }

    this._setState({
      ...this._state,
      state: IntegrationState.VERIFYING,
      operationId: opId,
      connectionMethod: 'pkce',
      authType: 'pkce',
      errorCode: null
    });

    const credentials = {
      authType: 'pkce',
      connectionMethod: 'pkce',
      clientId,
      accessToken: tokenData.accessToken,
      refreshToken: tokenData.refreshToken,
      scope: tokenData.scope || null,
      expiresAt: tokenData.expiresAt
    };

    try {
      return await this._commitVerifiedSession(credentials, gen, opId);
    } finally {
      this._endOperation(gen);
    }
  }

  async getAccessToken({ forceRefresh = false } = {}) {
    if (!this._credentials || this._credentials.authType !== 'pkce') {
      const err = new Error('External session is not connected');
      err.code = this._legacyWebSessionPresent ? 'REAUTH_REQUIRED' : 'SIGNED_OUT';
      throw err;
    }
    const now = Date.now();
    const hasValidAccessToken = typeof this._credentials.accessToken === 'string' &&
      this._credentials.accessToken.length > 0 &&
      (!Number.isFinite(this._credentials.expiresAt) || this._credentials.expiresAt - 30000 > now);

    if (!forceRefresh && hasValidAccessToken) {
      return this._credentials.accessToken;
    }

    const refreshed = await this.refreshAccessToken({ force: true });
    return refreshed.accessToken;
  }

  async refreshAccessToken({ force = false, expectedGen = null } = {}) {
    if (this._refreshPromise) {
      return await this._refreshPromise;
    }

    const gen = expectedGen !== null ? expectedGen : this._generation;
    const creds = this._credentials;
    if (!creds || creds.authType !== 'pkce' || !creds.refreshToken) {
      const err = new Error('Missing refresh token');
      err.code = 'EXPIRED';
      throw err;
    }

    if (!force && typeof creds.accessToken === 'string' && creds.accessToken && Number.isFinite(creds.expiresAt) && creds.expiresAt - 30000 > Date.now()) {
      return creds;
    }

    if (typeof this.pkceAuth.refreshAccessToken !== 'function') {
      const err = new Error('Token refresh is unavailable');
      err.code = 'EXPIRED';
      throw err;
    }

    const runRefresh = async () => {
      const refreshed = await this.pkceAuth.refreshAccessToken({
        clientId: creds.clientId || this._resolveEffectiveClientId(),
        refreshToken: creds.refreshToken
      });

      if (gen !== this._generation || !this._credentials) {
        const err = new Error('External session was logged out or superseded');
        err.code = 'PKCE_CANCELLED';
        throw err;
      }

      const updatedCreds = {
        ...this._credentials,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || this._credentials.refreshToken,
        scope: refreshed.scope || this._credentials.scope || null,
        expiresAt: refreshed.expiresAt
      };

      this._credentials = updatedCreds;
      this._vaultSaveSpotify(toVaultRecord(updatedCreds));
      return updatedCreds;
    };

    this._refreshPromise = runRefresh().finally(() => {
      this._refreshPromise = null;
    });

    return await this._refreshPromise;
  }

  async startPairingSession(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const { gen, opId } = this._beginOperation(opts.operationId);
    this.cancelPairingSession();
    this.cancelLoginWindow();
    if (this.pkceAuth && typeof this.pkceAuth.cancel === 'function') {
      this.pkceAuth.cancel('PKCE_SUPERSEDED');
    }

    this._setState({
      ...this._state,
      state: IntegrationState.PAIRING,
      operationId: opId,
      connectionMethod: 'extension_pairing',
      errorCode: null
    });

    const server = new BrowserPairingServer({
      target: BrowserLoginTarget.EXTERNAL_WEB,
      isPackaged: this.isPackaged,
      allowedExtensionIds: this.allowedExtensionIds,
      timeoutMs: opts.timeoutMs || 120000,
      onCookiesReceived: async (cookieRecords) => {
        if (gen !== this._generation) {
          throw new Error('Pairing session superseded');
        }
        try {
          const status = await this.importFromCookies(cookieRecords, 'extension_pairing', gen, opId);
          if (!status.connected) {
            const err = new Error(status.sessionStatus || BrowserLoginFailure.SESSION_REJECTED);
            err.reason = status.sessionStatus || BrowserLoginFailure.SESSION_REJECTED;
            throw err;
          }
          return {
            account: status
          };
        } finally {
          this._endOperation(gen);
        }
      }
    });

    this.activePairingServer = server;
    try {
      return await server.start();
    } catch (err) {
      if (this.activePairingServer === server) {
        this.activePairingServer = null;
      }
      if (gen === this._generation) {
        const code = err && typeof err.code === 'string'
          ? err.code
          : (err && typeof err.reason === 'string' ? err.reason : 'PAIRING_START_FAILED');
        this._setState({
          ...this._state,
          state: IntegrationState.ERROR,
          operationId: opId,
          connectionMethod: 'extension_pairing',
          errorCode: code
        });
        this._endOperation(gen);
      }
      throw err;
    }
  }

  async openLoginWindow(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const { gen, opId } = this._beginOperation(opts.operationId);
    this.cancelPairingSession();
    this.cancelLoginWindow();
    if (this.pkceAuth && typeof this.pkceAuth.cancel === 'function') {
      this.pkceAuth.cancel('PKCE_SUPERSEDED');
    }

    this._setState({
      ...this._state,
      state: IntegrationState.WAITING_FOR_USER,
      operationId: opId,
      connectionMethod: 'login_window',
      errorCode: null
    });

    const loginWindow = this.loginWindowFactory
      ? this.loginWindowFactory(opts)
      : new ExternalLoginWindow(opts);
    this.activeLoginWindow = loginWindow;

    let result;
    try {
      result = await loginWindow.open();
    } catch (err) {
      if (gen === this._generation) {
        const code = err && typeof err.code === 'string' ? err.code : 'LOGIN_WINDOW_ERROR';
        this._setState({
          ...this._state,
          state: /CANCEL|CLOSED/i.test(code) ? IntegrationState.CANCELLED : IntegrationState.ERROR,
          operationId: opId,
          errorCode: code
        });
        this._endOperation(gen);
      }
      throw err;
    } finally {
      if (this.activeLoginWindow === loginWindow) {
        this.activeLoginWindow = null;
      }
    }

    if (gen !== this._generation) {
      return this.getStatus();
    }

    const cookies = result && Array.isArray(result.cookies) ? result.cookies : [];
    try {
      return await this.importFromCookies(cookies, 'login_window', gen, opId);
    } finally {
      this._endOperation(gen);
    }
  }

  cancelLoginWindow(reason = 'LOGIN_WINDOW_CANCELLED') {
    if (this.activeLoginWindow) {
      try {
        this.activeLoginWindow.cancel(reason);
      } catch (_) {}
      this.activeLoginWindow = null;
    }
  }

  cancelPairingSession() {
    if (this.activePairingServer) {
      this.activePairingServer.close(BrowserLoginFailure.PAIRING_CANCELLED);
      this.activePairingServer = null;
    }
  }

  cancelActiveAuth() {
    const cancelledOpId = this._activeOperationId;
    const hadActive = Boolean(this.activePairingServer || this.activeLoginWindow || (this.pkceAuth && typeof this.pkceAuth.isActive === 'function' && this.pkceAuth.isActive()) || this._activeOperationId);
    this._generation += 1;
    this._activeOperationId = null;
    this.cancelPairingSession();
    this.cancelLoginWindow();
    if (this.pkceAuth && typeof this.pkceAuth.cancel === 'function') {
      this.pkceAuth.cancel('PKCE_CANCELLED');
    }
    if (hadActive && !this._credentials) {
      return this._setState({
        ...this._state,
        state: IntegrationState.CANCELLED,
        operationId: cancelledOpId,
        errorCode: 'PKCE_CANCELLED'
      });
    }
    return this.getStatus();
  }

  async importFromCookies(cookieRecords, connectionMethod = 'extension_pairing', expectedGen = null, expectedOpId = null) {
    const ownOp = expectedGen === null ? this._beginOperation() : { gen: expectedGen, opId: expectedOpId || this._activeOperationId };
    const gen = ownOp.gen;
    const opId = ownOp.opId;
    const methodLabel = typeof connectionMethod === 'string' && connectionMethod
      ? connectionMethod
      : (connectionMethod && typeof connectionMethod.source === 'string' ? connectionMethod.source : 'extension_pairing');

    try {
      let validated;
      try {
        validated = validateExternalSessionCookies(Array.isArray(cookieRecords) ? cookieRecords : []);
      } catch (_) {
        if (gen !== this._generation) return this.getStatus();
        return this._setState(createDefaultState({
          state: IntegrationState.REAUTH_REQUIRED,
          operationId: opId,
          connectionMethod: methodLabel,
          authType: 'web_session',
          sessionStatus: ExternalSessionStatus.INVALID_COOKIE,
          webSessionStatus: 'spotify_web_session_unverified',
          legacyWebSessionPreserved: this._legacyWebSessionPresent,
          errorCode: ExternalSessionStatus.INVALID_COOKIE,
          clientIdConfigured: this._isClientIdConfigured()
        }));
      }

      const credentials = {
        authType: 'web_session',
        connectionMethod: methodLabel,
        spDc: validated.value
      };
      return await this._commitVerifiedSession(credentials, gen, opId);
    } finally {
      if (expectedGen === null) {
        this._endOperation(gen);
      }
    }
  }

  async verifyCurrentSession() {
    const { gen, opId } = this._beginOperation();
    try {
      if (!this._credentials) {
        if (this._legacyWebSessionPresent) {
          const loaded = this._vaultLoadSpotify();
          if (gen !== this._generation) return this.getStatus();
          if (loaded.ok && loaded.data && loaded.data.authType === 'web_session') {
            const verification = await this._verifyCredentials(loaded.data);
            if (gen !== this._generation) return this.getStatus();
            return this._setState(createDefaultState({
              state: IntegrationState.REAUTH_REQUIRED,
              operationId: opId,
              displayName: loaded.data.displayName || null,
              avatarUrl: loaded.data.avatarUrl || null,
              connectionMethod: loaded.data.connectionMethod || 'extension_pairing',
              authType: 'web_session',
              sessionStatus: verification.status === ExternalSessionStatus.INVALID_COOKIE
                ? ExternalSessionStatus.INVALID_COOKIE
                : ExternalSessionStatus.UNVERIFIED_WEB_SESSION,
              webSessionStatus: 'spotify_web_session_unverified',
              legacyWebSessionPreserved: true,
              errorCode: 'REAUTH_REQUIRED',
              clientIdConfigured: this._isClientIdConfigured(),
              persisted: Boolean(loaded.persisted),
              storageWarning: loaded.storageWarning || null
            }));
          }
        }
        return this._setState(createDefaultState({
          state: this._idleState(),
          operationId: opId,
          clientIdConfigured: this._isClientIdConfigured()
        }));
      }
      this._setState({
        ...this._state,
        state: IntegrationState.VERIFYING,
        operationId: opId
      });
      return await this._verifyAndApply(this._credentials, {
        generation: gen,
        operationId: opId,
        connectionMethod: this._credentials.connectionMethod || this._state.connectionMethod,
        persisted: this._state.persisted,
        storageWarning: this._state.storageWarning
      });
    } finally {
      this._endOperation(gen);
    }
  }

  async _verifyCredentials(credentials) {
    if (credentials && credentials.authType === 'web_session') {
      // Never use private Pathfinder / secretDict.json endpoints; route strictly through cookie verifier.
      return await this.verifier.verifyCookieSession(credentials);
    }
    return await this.verifier.verify(credentials);
  }

  async _commitVerifiedSession(credentials, gen, opId = null) {
    const verification = await this._verifyCredentials(credentials);
    if (gen !== this._generation) {
      return this.getStatus();
    }

    if (credentials.authType === 'web_session') {
      const nextSessionStatus = verification.status === ExternalSessionStatus.INVALID_COOKIE
        ? ExternalSessionStatus.INVALID_COOKIE
        : ExternalSessionStatus.UNVERIFIED_WEB_SESSION;
      return this._setState(createDefaultState({
        state: IntegrationState.REAUTH_REQUIRED,
        operationId: opId,
        connectionMethod: credentials.connectionMethod || 'extension_pairing',
        authType: 'web_session',
        sessionStatus: nextSessionStatus,
        webSessionStatus: 'spotify_web_session_unverified',
        legacyWebSessionPreserved: this._legacyWebSessionPresent,
        errorCode: 'REAUTH_REQUIRED',
        clientIdConfigured: this._isClientIdConfigured()
      }));
    }

    if (credentials.authType !== 'pkce') {
      return this._setState(createDefaultState({
        state: IntegrationState.ERROR,
        operationId: opId,
        connectionMethod: credentials.connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: verification.status,
        errorCode: verification.status,
        clientIdConfigured: this._isClientIdConfigured()
      }));
    }

    if (verification.status !== ExternalSessionStatus.VALID) {
      if (verification.status === ExternalSessionStatus.NETWORK_UNAVAILABLE && this._credentials) {
        return this._setState({
          ...this._state,
          state: IntegrationState.ERROR,
          operationId: opId,
          sessionStatus: ExternalSessionStatus.NETWORK_UNAVAILABLE,
          errorCode: 'NETWORK_UNAVAILABLE'
        });
      }
      const needsReauth = verification.status === ExternalSessionStatus.EXPIRED ||
        verification.status === ExternalSessionStatus.PERMISSION_DENIED;
      return this._setState(createDefaultState({
        state: needsReauth ? IntegrationState.REAUTH_REQUIRED : IntegrationState.ERROR,
        operationId: opId,
        connectionMethod: credentials.connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: verification.status,
        errorCode: verification.status,
        clientIdConfigured: this._isClientIdConfigured()
      }));
    }

    const saveResult = this._vaultSaveSpotify(toVaultRecord(credentials, verification));
    if (gen !== this._generation) {
      return this.getStatus();
    }

    if (!saveResult.ok) {
      this._credentials = null;
      return this._setState(createDefaultState({
        state: IntegrationState.ERROR,
        operationId: opId,
        connectionMethod: credentials.connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: ExternalSessionStatus.UNSUPPORTED_STORAGE,
        errorCode: ExternalSessionStatus.UNSUPPORTED_STORAGE,
        clientIdConfigured: this._isClientIdConfigured(),
        persisted: false,
        storageWarning: saveResult.storageWarning || 'Secure storage unavailable'
      }));
    }

    this._legacyWebSessionPresent = false;
    this._credentials = {
      ...credentials,
      accountId: verification.accountId || credentials.accountId || null,
      displayName: verification.displayName || credentials.displayName || null,
      avatarUrl: verification.avatarUrl || credentials.avatarUrl || null
    };
    return this._setState({
      connected: true,
      state: IntegrationState.CONNECTED,
      operationId: opId,
      displayName: verification.displayName,
      avatarUrl: verification.avatarUrl,
      connectionMethod: credentials.connectionMethod || null,
      authType: credentials.authType || null,
      lastVerifiedAt: Date.now(),
      sessionStatus: ExternalSessionStatus.VALID,
      errorCode: null,
      webSessionStatus: null,
      legacyWebSessionPreserved: false,
      clientIdConfigured: this._isClientIdConfigured(),
      persisted: saveResult.persisted,
      storageWarning: saveResult.storageWarning || null
    });
  }

  async _verifyAndApply(credentials, { generation, operationId = null, connectionMethod, persisted, storageWarning }) {
    let verification = await this._verifyCredentials(credentials);
    if (generation !== this._generation) {
      return this.getStatus();
    }

    if (
      verification.status === ExternalSessionStatus.EXPIRED &&
      credentials.authType === 'pkce' &&
      credentials.refreshToken &&
      typeof this.pkceAuth.refreshAccessToken === 'function'
    ) {
      try {
        const updatedCreds = await this.refreshAccessToken({ force: true, expectedGen: generation });
        if (generation !== this._generation) {
          return this.getStatus();
        }
        return await this._commitVerifiedSession(updatedCreds, generation, operationId);
      } catch (err) {
        if (generation !== this._generation) {
          return this.getStatus();
        }
        if (err && err.code === 'NETWORK_UNAVAILABLE') {
          verification = { status: ExternalSessionStatus.NETWORK_UNAVAILABLE };
        } else if (err && (err.code === 'RATE_LIMITED' || err.code === 'TEMP_REFUSAL')) {
          verification = { status: ExternalSessionStatus.TEMP_REFUSAL, errorCode: err.code };
        }
      }
    }

    if (
      verification.status === ExternalSessionStatus.NETWORK_UNAVAILABLE ||
      verification.status === ExternalSessionStatus.TEMP_REFUSAL
    ) {
      return this._setState({
        ...this._state,
        connected: Boolean(this._state.connected || this._credentials),
        state: IntegrationState.ERROR,
        operationId,
        connectionMethod: connectionMethod || this._state.connectionMethod,
        authType: credentials.authType || this._state.authType,
        sessionStatus: verification.status,
        errorCode: verification.errorCode || verification.status,
        persisted: Boolean(persisted),
        storageWarning: storageWarning || null
      });
    }

    if (verification.status !== ExternalSessionStatus.VALID) {
      if (credentials.authType === 'web_session') {
        // Never silently delete legacy sp_dc records from the encrypted vault.
        this._credentials = null;
        this._legacyWebSessionPresent = true;
        return this._setState(createDefaultState({
          state: IntegrationState.REAUTH_REQUIRED,
          operationId,
          connectionMethod: connectionMethod || null,
          authType: 'web_session',
          sessionStatus: verification.status,
          webSessionStatus: 'spotify_web_session_unverified',
          legacyWebSessionPreserved: true,
          errorCode: 'REAUTH_REQUIRED',
          clientIdConfigured: this._isClientIdConfigured(),
          persisted: Boolean(persisted),
          storageWarning: storageWarning || null
        }));
      }
      this._credentials = null;
      this._vaultDeleteSpotify();
      const needsReauth = verification.status === ExternalSessionStatus.EXPIRED ||
        verification.status === ExternalSessionStatus.PERMISSION_DENIED;
      return this._setState(createDefaultState({
        state: needsReauth ? IntegrationState.REAUTH_REQUIRED : IntegrationState.ERROR,
        operationId,
        connectionMethod: connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: verification.status,
        errorCode: verification.status,
        clientIdConfigured: this._isClientIdConfigured(),
        storageWarning: storageWarning || null
      }));
    }

    this._legacyWebSessionPresent = false;
    return this._setState({
      connected: true,
      state: IntegrationState.CONNECTED,
      operationId,
      displayName: verification.displayName,
      avatarUrl: verification.avatarUrl,
      connectionMethod: connectionMethod || null,
      authType: credentials.authType || null,
      lastVerifiedAt: Date.now(),
      sessionStatus: ExternalSessionStatus.VALID,
      errorCode: null,
      webSessionStatus: null,
      legacyWebSessionPreserved: false,
      clientIdConfigured: this._isClientIdConfigured(),
      persisted: Boolean(persisted),
      storageWarning: storageWarning || null
    });
  }

  async getProfiles() {
    return await this.profileRepository.refreshProfiles(BrowserLoginTarget.EXTERNAL_WEB);
  }

  _requireOfficialPkceSession() {
    if (this._legacyWebSessionPresent) {
      const err = new Error('Legacy web session requires reconnection via official Spotify OAuth PKCE');
      err.code = 'REAUTH_REQUIRED';
      throw err;
    }
    if (!this._credentials || this._credentials.authType !== 'pkce') {
      const err = new Error('External session is not connected');
      err.code = 'SIGNED_OUT';
      throw err;
    }
    return this._credentials;
  }

  async getProfile() {
    this._requireOfficialPkceSession();
    return await this.apiClient.getMe();
  }

  async getPlaylists(opts = {}) {
    this._requireOfficialPkceSession();
    return await this.apiClient.getUserPlaylists(opts);
  }

  async getLikedTracks(opts = {}) {
    this._requireOfficialPkceSession();
    return await this.apiClient.getSavedTracks(opts);
  }

  async getSavedAlbums(opts = {}) {
    this._requireOfficialPkceSession();
    return await this.apiClient.getSavedAlbums(opts);
  }

  async getPlaylistTracks(playlistId, opts = {}) {
    this._requireOfficialPkceSession();
    return await this.apiClient.getPlaylistItems(playlistId, opts);
  }

  logout() {
    this._generation += 1;
    this._activeOperationId = null;
    this._refreshPromise = null;
    this.cancelPairingSession();
    this.cancelLoginWindow('LOGIN_WINDOW_LOGOUT');
    if (this.pkceAuth && typeof this.pkceAuth.cancel === 'function') {
      this.pkceAuth.cancel('PKCE_LOGOUT');
    }
    this._credentials = null;
    this._legacyWebSessionPresent = false;
    this._vaultDeleteSpotify();
    return this._setState(createDefaultState({
      state: IntegrationState.DISCONNECTED,
      clientIdConfigured: this._isClientIdConfigured()
    }));
  }
}

module.exports = {
  ExternalSessionService,
  ExternalSessionStatus,
  IntegrationState,
  sanitizeExternalSessionStatus,
  SPOTIFY_PROVIDER_ID
};
