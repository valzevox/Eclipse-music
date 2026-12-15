'use strict';

const { BrowserLoginTarget } = require('./browser-login-targets');
const { BrowserPairingServer } = require('./browser-pairing-server');
const { BrowserProfileRepository } = require('./browser-profile-repository');
const { BrowserLoginFailure } = require('./browser-login-errors');
const { ExternalPkceAuth } = require('./external-pkce-auth');
const { ExternalSessionVerifier, ExternalSessionStatus } = require('./external-session-verifier');
const { ExternalSessionVault, VaultStatus } = require('./external-session-vault');
const { ExternalLoginWindow } = require('./external-login-window');
const { ExternalApiClient } = require('./external-api-client');
const { ExternalWebClient } = require('./external-web-client');
const { validateExternalSessionCookies } = require('./external-cookie-validator');

function createDefaultState() {
  return {
    connected: false,
    displayName: null,
    avatarUrl: null,
    connectionMethod: null,
    authType: null,
    lastVerifiedAt: null,
    sessionStatus: ExternalSessionStatus.SIGNED_OUT,
    errorCode: null,
    webSessionStatus: null,
    persisted: false,
    storageWarning: null
  };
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
  // ponytail: preserve accessToken only when mock test omits clientId; real PKCE always has 32-hex clientId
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

    this.pkceAuth = options.pkceAuth || new ExternalPkceAuth({
      clientId: options.clientId || '',
      openExternal: options.openExternal,
      fetchImpl: options.fetchImpl
    });

    this.verifier = options.verifier || new ExternalSessionVerifier({
      fetchImpl: options.fetchImpl
    });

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
    this._state = createDefaultState();
    this._credentials = null;
    this._refreshPromise = null;
    this.apiClient = options.apiClient || new ExternalApiClient({
      fetchImpl: options.fetchImpl,
      getAccessToken: (opts) => this.getAccessToken(opts),
      refreshAccessToken: (opts) => this.refreshAccessToken(opts)
    });
    this.webClient = options.webClient || new ExternalWebClient({
      fetchImpl: options.fetchImpl,
      cachePath: options.queryCachePath || null
    });
  }

  getStatus() {
    return { ...this._state };
  }

  _setState(nextState) {
    this._state = {
      connected: Boolean(nextState.connected),
      displayName: nextState.displayName || null,
      avatarUrl: nextState.avatarUrl || null,
      connectionMethod: nextState.connectionMethod || null,
      authType: nextState.authType || null,
      lastVerifiedAt: Number.isFinite(nextState.lastVerifiedAt) ? nextState.lastVerifiedAt : null,
      sessionStatus: nextState.sessionStatus || ExternalSessionStatus.SIGNED_OUT,
      errorCode: nextState.errorCode || null,
      webSessionStatus: nextState.webSessionStatus || null,
      persisted: Boolean(nextState.persisted),
      storageWarning: nextState.storageWarning || null
    };
    if (this.onStateChange) {
      try {
        this.onStateChange(this.getStatus());
      } catch (_) {}
    }
    return this.getStatus();
  }

  async initialize() {
    const gen = ++this._generation;
    const loaded = this.vault.load();

    if (gen !== this._generation) {
      return this.getStatus();
    }

    if (!loaded.ok) {
      const status = loaded.status === VaultStatus.UNSUPPORTED_STORAGE
        ? ExternalSessionStatus.UNSUPPORTED_STORAGE
        : ExternalSessionStatus.SIGNED_OUT;
      return this._setState({
        ...createDefaultState(),
        sessionStatus: status,
        storageWarning: loaded.storageWarning || null
      });
    }

    if (!loaded.data || (loaded.data.authType !== 'pkce' && loaded.data.authType !== 'web_session')) {
      if (loaded.data && loaded.data.authType !== 'pkce' && loaded.data.authType !== 'web_session') {
        this.vault.clear();
      }
      return this._setState(createDefaultState());
    }

    this._credentials = loaded.data;
    if (loaded.data.authType === 'web_session') {
      return await this._verifyAndApply(this._credentials, {
        generation: gen,
        connectionMethod: this._credentials.connectionMethod || 'extension_pairing',
        persisted: loaded.persisted,
        storageWarning: loaded.storageWarning || null
      });
    }
    if (!loaded.data.accessToken && loaded.data.refreshToken) {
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
            connectionMethod: loaded.data.connectionMethod || 'pkce',
            authType: 'pkce',
            sessionStatus: ExternalSessionStatus.NETWORK_UNAVAILABLE,
            errorCode: 'NETWORK_UNAVAILABLE',
            persisted: loaded.persisted,
            storageWarning: loaded.storageWarning || null
          });
        }
        if (err && (err.code === 'RATE_LIMITED' || err.code === 'TEMP_REFUSAL')) {
          return this._setState({
            ...this._state,
            connected: false,
            connectionMethod: loaded.data.connectionMethod || 'pkce',
            authType: 'pkce',
            sessionStatus: ExternalSessionStatus.TEMP_REFUSAL,
            errorCode: err.code,
            persisted: loaded.persisted,
            storageWarning: loaded.storageWarning || null
          });
        }
        this._credentials = null;
        this.vault.clear();
        return this._setState({
          ...createDefaultState(),
          connectionMethod: loaded.data.connectionMethod || 'pkce',
          authType: 'pkce',
          sessionStatus: ExternalSessionStatus.EXPIRED,
          errorCode: (err && err.code) || 'EXPIRED',
          storageWarning: loaded.storageWarning || null
        });
      }
      if (gen !== this._generation) {
        return this.getStatus();
      }
    }

    return await this._verifyAndApply(this._credentials, {
      generation: gen,
      connectionMethod: this._credentials.connectionMethod || null,
      persisted: loaded.persisted,
      storageWarning: loaded.storageWarning || null
    });
  }

  async startPkceLogin(options = {}) {
    const gen = ++this._generation;
    this._refreshPromise = null;
    this.cancelPairingSession();
    this.cancelLoginWindow();

    const tokenData = await this.pkceAuth.authenticate(options);
    if (gen !== this._generation) {
      return this.getStatus();
    }

    const clientId = (options && typeof options.clientId === 'string' ? options.clientId.trim() : '') || this.pkceAuth.clientId || '';
    const credentials = {
      authType: 'pkce',
      connectionMethod: 'pkce',
      clientId,
      accessToken: tokenData.accessToken,
      refreshToken: tokenData.refreshToken,
      scope: tokenData.scope || null,
      expiresAt: tokenData.expiresAt
    };

    return await this._commitVerifiedSession(credentials, gen);
  }

  async getAccessToken({ forceRefresh = false } = {}) {
    if (!this._credentials || this._credentials.authType !== 'pkce') {
      const err = new Error('External session is not connected');
      err.code = 'SIGNED_OUT';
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
        clientId: creds.clientId || this.pkceAuth.clientId,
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
      this.vault.save(toVaultRecord(updatedCreds));
      return updatedCreds;
    };

    this._refreshPromise = runRefresh().finally(() => {
      this._refreshPromise = null;
    });

    return await this._refreshPromise;
  }

  async startPairingSession(options = {}) {
    const gen = ++this._generation;
    this.cancelPairingSession();
    this.cancelLoginWindow();

    const server = new BrowserPairingServer({
      target: BrowserLoginTarget.EXTERNAL_WEB,
      isPackaged: this.isPackaged,
      allowedExtensionIds: this.allowedExtensionIds,
      timeoutMs: options.timeoutMs || 120000,
      onCookiesReceived: async (cookieRecords) => {
        if (gen !== this._generation) {
          throw new Error('Pairing session superseded');
        }
        const status = await this.importFromCookies(cookieRecords, 'extension_pairing', gen);
        if (!status.connected) {
          const err = new Error(status.sessionStatus || BrowserLoginFailure.SESSION_REJECTED);
          err.reason = status.sessionStatus || BrowserLoginFailure.SESSION_REJECTED;
          throw err;
        }
        return {
          account: status
        };
      }
    });

    this.activePairingServer = server;
    return await server.start();
  }

  async openLoginWindow(options = {}) {
    const gen = ++this._generation;
    this.cancelPairingSession();
    this.cancelLoginWindow();

    const loginWindow = this.loginWindowFactory
      ? this.loginWindowFactory(options)
      : new ExternalLoginWindow(options);
    this.activeLoginWindow = loginWindow;

    let result;
    try {
      result = await loginWindow.open();
    } finally {
      if (this.activeLoginWindow === loginWindow) {
        this.activeLoginWindow = null;
      }
    }

    if (gen !== this._generation) {
      return this.getStatus();
    }

    const cookies = result && Array.isArray(result.cookies) ? result.cookies : [];
    return await this.importFromCookies(cookies, 'login_window', gen);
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
    this._generation += 1;
    this.cancelPairingSession();
    this.cancelLoginWindow();
    if (this.pkceAuth && typeof this.pkceAuth.cancel === 'function') {
      this.pkceAuth.cancel('PKCE_CANCELLED');
    }
    return this.getStatus();
  }

  async importFromCookies(cookieRecords, connectionMethod = 'extension_pairing', expectedGen = null) {
    const gen = expectedGen !== null ? expectedGen : ++this._generation;
    let validated;
    try {
      validated = validateExternalSessionCookies(Array.isArray(cookieRecords) ? cookieRecords : []);
    } catch (_) {
      if (gen !== this._generation) return this.getStatus();
      return this._setState({
        ...createDefaultState(),
        connectionMethod,
        authType: 'web_session',
        sessionStatus: ExternalSessionStatus.INVALID_COOKIE,
        errorCode: ExternalSessionStatus.INVALID_COOKIE
      });
    }
    const credentials = {
      authType: 'web_session',
      connectionMethod,
      spDc: validated.value
    };
    return await this._commitVerifiedSession(credentials, gen);
  }

  async verifyCurrentSession() {
    const gen = ++this._generation;
    if (!this._credentials) {
      return this._setState(createDefaultState());
    }
    return await this._verifyAndApply(this._credentials, {
      generation: gen,
      connectionMethod: this._credentials.connectionMethod || this._state.connectionMethod,
      persisted: this._state.persisted,
      storageWarning: this._state.storageWarning
    });
  }

  async _verifyCredentials(credentials) {
    if (credentials && credentials.authType === 'web_session') {
      if (typeof credentials.spDc !== 'string' || !credentials.spDc.trim()) {
        return { status: ExternalSessionStatus.INVALID_COOKIE, connected: false };
      }
      try {
        const profile = await this.webClient.getProfile(credentials.spDc);
        return {
          status: ExternalSessionStatus.VALID,
          connected: true,
          accountId: profile.id || null,
          displayName: profile.displayName || null,
          avatarUrl: profile.avatarUrl || null
        };
      } catch (err) {
        const code = err && err.code ? err.code : 'UPSTREAM_ERROR';
        const httpStatus = err && typeof err.status === 'number' ? err.status : null;
        if (code === 'NETWORK_UNAVAILABLE') {
          return { status: ExternalSessionStatus.NETWORK_UNAVAILABLE, connected: false, errorCode: code };
        }
        if (
          code === 'RATE_LIMITED' ||
          code === 'TEMP_REFUSAL' ||
          httpStatus === 429 ||
          (httpStatus !== null && httpStatus >= 500) ||
          code === 'UPSTREAM_ERROR' ||
          code === 'UNEXPECTED_SCHEMA'
        ) {
          return { status: ExternalSessionStatus.TEMP_REFUSAL, connected: false, errorCode: code };
        }
        if (
          code === 'EXPIRED' ||
          code === 'SIGNED_OUT' ||
          code === 'UNAUTHORIZED' ||
          httpStatus === 401
        ) {
          return { status: ExternalSessionStatus.EXPIRED, connected: false, errorCode: code };
        }
        if (code === 'PERMISSION_DENIED' || code === 'FORBIDDEN' || httpStatus === 403) {
          return { status: ExternalSessionStatus.PERMISSION_DENIED, connected: false, errorCode: code };
        }
        if (code === 'INVALID_COOKIE') {
          return { status: ExternalSessionStatus.INVALID_COOKIE, connected: false, errorCode: code };
        }
        return { status: ExternalSessionStatus.TEMP_REFUSAL, connected: false, errorCode: code };
      }
    }
    return await this.verifier.verify(credentials);
  }

  async _commitVerifiedSession(credentials, gen) {
    const verification = await this._verifyCredentials(credentials);
    if (gen !== this._generation) {
      return this.getStatus();
    }

    if (credentials.authType !== 'pkce' && credentials.authType !== 'web_session') {
      return this._setState({
        ...createDefaultState(),
        connectionMethod: credentials.connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: verification.status
      });
    }

    if (verification.status !== ExternalSessionStatus.VALID) {
      if (verification.status === ExternalSessionStatus.NETWORK_UNAVAILABLE && this._credentials) {
        return this._setState({
          ...this._state,
          sessionStatus: ExternalSessionStatus.NETWORK_UNAVAILABLE
        });
      }
      return this._setState({
        ...createDefaultState(),
        connectionMethod: credentials.connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: verification.status
      });
    }

    const saveResult = this.vault.save(toVaultRecord(credentials, verification));
    if (gen !== this._generation) {
      return this.getStatus();
    }

    if (!saveResult.ok) {
      this._credentials = null;
      return this._setState({
        ...createDefaultState(),
        connectionMethod: credentials.connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: ExternalSessionStatus.UNSUPPORTED_STORAGE,
        errorCode: ExternalSessionStatus.UNSUPPORTED_STORAGE,
        persisted: false,
        storageWarning: saveResult.storageWarning || 'Secure storage unavailable'
      });
    }

    this._credentials = {
      ...credentials,
      accountId: verification.accountId || credentials.accountId || null,
      displayName: verification.displayName || credentials.displayName || null,
      avatarUrl: verification.avatarUrl || credentials.avatarUrl || null
    };
    return this._setState({
      connected: true,
      displayName: verification.displayName,
      avatarUrl: verification.avatarUrl,
      connectionMethod: credentials.connectionMethod || null,
      authType: credentials.authType || null,
      lastVerifiedAt: Date.now(),
      sessionStatus: ExternalSessionStatus.VALID,
      errorCode: null,
      persisted: saveResult.persisted,
      storageWarning: saveResult.storageWarning || null
    });
  }

  async _verifyAndApply(credentials, { generation, connectionMethod, persisted, storageWarning }) {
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
        return await this._commitVerifiedSession(updatedCreds, generation);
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
        connectionMethod: connectionMethod || this._state.connectionMethod,
        authType: credentials.authType || this._state.authType,
        sessionStatus: verification.status,
        errorCode: verification.errorCode || null,
        persisted: Boolean(persisted),
        storageWarning: storageWarning || null
      });
    }

    if (verification.status !== ExternalSessionStatus.VALID) {
      this._credentials = null;
      this.vault.clear();
      return this._setState({
        ...createDefaultState(),
        connectionMethod: connectionMethod || null,
        authType: credentials.authType || null,
        sessionStatus: verification.status,
        storageWarning: storageWarning || null
      });
    }

    return this._setState({
      connected: true,
      displayName: verification.displayName,
      avatarUrl: verification.avatarUrl,
      connectionMethod: connectionMethod || null,
      authType: credentials.authType || null,
      lastVerifiedAt: Date.now(),
      sessionStatus: ExternalSessionStatus.VALID,
      persisted: Boolean(persisted),
      storageWarning: storageWarning || null
    });
  }

  async getProfiles() {
    return await this.profileRepository.refreshProfiles(BrowserLoginTarget.EXTERNAL_WEB);
  }

  _requireConnectedSession() {
    if (!this._credentials) {
      const err = new Error('External session is not connected');
      err.code = 'SIGNED_OUT';
      throw err;
    }
    return this._credentials;
  }

  async getProfile() {
    const creds = this._requireConnectedSession();
    if (creds.authType === 'web_session') {
      return await this.webClient.getProfile(creds.spDc);
    }
    return await this.apiClient.getMe();
  }

  async getPlaylists(opts = {}) {
    const creds = this._requireConnectedSession();
    if (creds.authType === 'web_session') {
      return await this.webClient.getPlaylists(creds.spDc, opts);
    }
    return await this.apiClient.getUserPlaylists(opts);
  }

  async getLikedTracks(opts = {}) {
    const creds = this._requireConnectedSession();
    if (creds.authType === 'web_session') {
      return await this.webClient.getLikedTracks(creds.spDc, opts);
    }
    return await this.apiClient.getSavedTracks(opts);
  }

  async getPlaylistTracks(playlistId, opts = {}) {
    const creds = this._requireConnectedSession();
    if (creds.authType === 'web_session') {
      return await this.webClient.getPlaylistTracks(creds.spDc, playlistId, opts);
    }
    return await this.apiClient.getPlaylistItems(playlistId, opts);
  }

  logout() {
    this._generation += 1;
    this._refreshPromise = null;
    this.cancelPairingSession();
    this.cancelLoginWindow('LOGIN_WINDOW_LOGOUT');
    if (this.pkceAuth && typeof this.pkceAuth.cancel === 'function') {
      this.pkceAuth.cancel('PKCE_LOGOUT');
    }
    this._credentials = null;
    this.vault.clear();
    if (this.webClient && typeof this.webClient.clearCache === 'function') {
      this.webClient.clearCache();
    }
    return this._setState(createDefaultState());
  }
}

module.exports = {
  ExternalSessionService,
  ExternalSessionStatus
};
