// src/main/external-session/soundcloud-auth-service.js
// language: JavaScript (CommonJS) / file: src/main/external-session/soundcloud-auth-service.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const http = require('http');
const crypto = require('crypto');
const { SoundCloudApiClient, parseRetryAfterMs } = require('./soundcloud-api-client');

const DEFAULT_PROVIDER_ID = 'soundcloud';
const DEFAULT_AUTHORIZE_URL = 'https://secure.soundcloud.com/authorize';
const ALLOWED_AUTHORIZE_HOSTS = Object.freeze(['secure.soundcloud.com']);
const DEFAULT_CALLBACK_PATH = '/callback';
const DEFAULT_CALLBACK_TIMEOUT_MS = 180000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_REVOKE_TIMEOUT_MS = 5000;
const DEFAULT_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const BROKER_NOT_CONFIGURED_MESSAGE =
  'SoundCloud account login requires an Eclipse OAuth broker server because SoundCloud requires a confidential client secret for token exchange and refresh.';
const BROKER_URL_INVALID_MESSAGE =
  'Configured SoundCloud OAuth broker URL is invalid. Use HTTPS (or HTTP only for 127.0.0.1 / [::1] local testing).';

const SoundCloudAuthState = Object.freeze({
  CONFIG_REQUIRED: 'CONFIG_REQUIRED',
  DISCONNECTED: 'DISCONNECTED',
  READY: 'READY',
  OPENING_BROWSER: 'OPENING_BROWSER',
  WAITING_FOR_CALLBACK: 'WAITING_FOR_CALLBACK',
  VERIFYING: 'VERIFYING',
  CONNECTED: 'CONNECTED',
  REAUTH_REQUIRED: 'REAUTH_REQUIRED',
  CANCELLED: 'CANCELLED',
  ERROR: 'ERROR'
});

const SoundCloudAuthStatus = Object.freeze({
  BLOCKED_CONFIG: 'BLOCKED_CONFIG',
  DISCONNECTED: 'DISCONNECTED',
  READY: 'READY',
  SIGNING_IN: 'SIGNING_IN',
  VERIFYING: 'VERIFYING',
  CONNECTED: 'CONNECTED',
  REAUTH_REQUIRED: 'REAUTH_REQUIRED',
  CANCELLED: 'CANCELLED',
  ERROR: 'ERROR'
});

function toBase64Url(buffer) {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function generateCodeVerifier(byteLength = 64) {
  return toBase64Url(crypto.randomBytes(byteLength));
}

function generateCodeChallenge(codeVerifier) {
  if (typeof codeVerifier !== 'string' || codeVerifier.length < 43) {
    throw createAuthError('PKCE_VERIFIER_INVALID', 'Invalid PKCE code verifier');
  }
  const digest = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest();
  return toBase64Url(digest);
}

function generateStateNonce(byteLength = 32) {
  return toBase64Url(crypto.randomBytes(byteLength));
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createAuthError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.provider = 'soundcloud';
  if (extra.status !== undefined) err.status = extra.status;
  if (extra.state !== undefined) err.state = extra.state;
  if (extra.reason !== undefined) err.reason = extra.reason;
  if (extra.httpStatus !== undefined) err.httpStatus = extra.httpStatus;
  if (extra.retryAfterMs !== undefined) err.retryAfterMs = extra.retryAfterMs;
  if (extra.isTransient !== undefined) err.isTransient = Boolean(extra.isTransient);
  if (extra.storageWarning !== undefined) err.storageWarning = extra.storageWarning;
  return err;
}

function normalizeAndValidateBrokerUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { configured: false, valid: false, url: null, reason: 'SOUNDCLOUD_BROKER_NOT_CONFIGURED' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { configured: false, valid: false, url: null, reason: 'SOUNDCLOUD_BROKER_NOT_CONFIGURED' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { configured: true, valid: false, url: null, reason: 'SOUNDCLOUD_BROKER_URL_INVALID' };
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { configured: true, valid: false, url: null, reason: 'SOUNDCLOUD_BROKER_URL_INVALID' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && (hostname === '127.0.0.1' || hostname === '[::1]');
  if (!isHttps && !isLoopbackHttp) {
    return { configured: true, valid: false, url: null, reason: 'SOUNDCLOUD_BROKER_URL_INVALID' };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return {
    configured: true,
    valid: true,
    url: `${parsed.origin}${normalizedPath}`,
    reason: null
  };
}

function validateAuthorizeUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw createAuthError('BROKER_CONFIG_INVALID', 'Broker returned an invalid SoundCloud authorize URL');
  }
  if (parsed.protocol !== 'https:') {
    throw createAuthError('BROKER_CONFIG_INVALID', 'SoundCloud authorize URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw createAuthError('BROKER_CONFIG_INVALID', 'SoundCloud authorize URL must not include credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw createAuthError('BROKER_CONFIG_INVALID', 'SoundCloud authorize URL must use the default HTTPS port');
  }
  if (!ALLOWED_AUTHORIZE_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw createAuthError('BROKER_CONFIG_INVALID', 'SoundCloud authorize URL host is not allowlisted');
  }
  return parsed.toString();
}

function sanitizeProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return null;
  }
  const id = profile.id !== undefined && profile.id !== null ? String(profile.id) : null;
  const urn = typeof profile.urn === 'string' && profile.urn.trim() ? profile.urn.trim() : null;
  const username = typeof profile.username === 'string' && profile.username.trim()
    ? profile.username.trim()
    : (typeof profile.full_name === 'string' && profile.full_name.trim() ? profile.full_name.trim() : null);
  const fullName = typeof profile.full_name === 'string' && profile.full_name.trim()
    ? profile.full_name.trim()
    : (typeof profile.fullName === 'string' && profile.fullName.trim()
      ? profile.fullName.trim()
      : (typeof profile.displayName === 'string' && profile.displayName.trim() ? profile.displayName.trim() : null));
  const permalinkUrl = typeof profile.permalink_url === 'string' && profile.permalink_url.trim()
    ? profile.permalink_url.trim()
    : (typeof profile.permalinkUrl === 'string' && profile.permalinkUrl.trim() ? profile.permalinkUrl.trim() : null);
  const avatarUrl = typeof profile.avatar_url === 'string' && profile.avatar_url.trim()
    ? profile.avatar_url.trim()
    : (typeof profile.avatarUrl === 'string' && profile.avatarUrl.trim() ? profile.avatarUrl.trim() : null);

  if (!id && !urn && !username) {
    return null;
  }

  return {
    id,
    urn,
    username,
    displayName: fullName || username || id,
    permalinkUrl,
    avatarUrl
  };
}

function parseTokenPayload(data, nowFn, fallbackScope = null) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const accessToken = typeof data.accessToken === 'string' && data.accessToken.trim()
    ? data.accessToken.trim()
    : (typeof data.access_token === 'string' && data.access_token.trim() ? data.access_token.trim() : null);
  if (!accessToken) {
    return null;
  }
  const refreshToken = typeof data.refreshToken === 'string' && data.refreshToken.trim()
    ? data.refreshToken.trim()
    : (typeof data.refresh_token === 'string' && data.refresh_token.trim() ? data.refresh_token.trim() : null);
  const rawExpiresAt = data.expiresAt !== undefined ? Number(data.expiresAt) : Number(data.expires_at);
  const rawExpiresIn = data.expiresIn !== undefined ? Number(data.expiresIn) : Number(data.expires_in);
  let expiresAt;
  if (Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    expiresAt = rawExpiresAt;
  } else if (Number.isFinite(rawExpiresIn) && rawExpiresIn > 0) {
    expiresAt = nowFn() + Math.floor(rawExpiresIn * 1000);
  } else {
    expiresAt = nowFn() + 3600 * 1000;
  }
  const scope = typeof data.scope === 'string' && data.scope.trim()
    ? data.scope.trim()
    : fallbackScope;

  return {
    accessToken,
    refreshToken,
    tokenType: 'OAuth',
    scope,
    expiresAt
  };
}

function createRequestAbortSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let onExternalAbort = null;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  if (externalSignal && typeof externalSignal === 'object') {
    if (externalSignal.aborted) {
      controller.abort();
    } else if (typeof externalSignal.addEventListener === 'function') {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    isExternallyAborted: () => Boolean(externalSignal && externalSignal.aborted && !timedOut),
    cleanup: () => {
      clearTimeout(timer);
      if (onExternalAbort && externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
        onExternalAbort = null;
      }
    }
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function writeCallbackHtml(res, statusCode, heading, detail) {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Eclipse SoundCloud Sign-In</title></head>' +
    `<body style="font-family:system-ui,sans-serif;background:#121214;color:#f5f5f7;padding:32px;">` +
    `<h3>${escapeHtml(heading)}</h3><p>${escapeHtml(detail)}</p></body></html>`;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(html);
}

class SoundCloudAuthService {
  constructor(options = {}) {
    this.vault = options.vault || null;
    this.config = options.config || null;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.openExternal = typeof options.openExternal === 'function' ? options.openExternal : null;
    this.apiClient = options.apiClient || new SoundCloudApiClient({ fetchImpl: this.fetchImpl });
    this._explicitBrokerUrl = typeof options.brokerUrl === 'string' ? options.brokerUrl : null;
    this.providerId = typeof options.providerId === 'string' && options.providerId.trim()
      ? options.providerId.trim()
      : DEFAULT_PROVIDER_ID;
    this.callbackPath = typeof options.callbackPath === 'string' && options.callbackPath.startsWith('/')
      ? options.callbackPath
      : DEFAULT_CALLBACK_PATH;
    this.callbackTimeoutMs = Number.isFinite(options.callbackTimeoutMs) && options.callbackTimeoutMs > 0
      ? options.callbackTimeoutMs
      : DEFAULT_CALLBACK_TIMEOUT_MS;
    this.requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this.revokeTimeoutMs = Number.isFinite(options.revokeTimeoutMs) && options.revokeTimeoutMs > 0
      ? options.revokeTimeoutMs
      : DEFAULT_REVOKE_TIMEOUT_MS;
    this.refreshMarginMs = Number.isFinite(options.refreshMarginMs) && options.refreshMarginMs >= 0
      ? options.refreshMarginMs
      : DEFAULT_REFRESH_MARGIN_MS;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();

    this._hydrated = false;
    this._session = null;
    this._inMemoryOnly = false;
    this._storageWarning = null;
    this._state = SoundCloudAuthState.DISCONNECTED;
    this._status = SoundCloudAuthStatus.DISCONNECTED;
    this._reason = null;
    this._message = null;

    this._generation = 0;
    this._activeOperationId = null;
    this._activeServer = null;
    this._activeTimer = null;
    this._activeCallbackReject = null;
    this._activeAbortController = null;
    this._refreshPromise = null;
  }

  _resolveBrokerInfo() {
    let raw = null;
    if (this._explicitBrokerUrl !== null && this._explicitBrokerUrl.trim() !== '') {
      raw = this._explicitBrokerUrl;
    } else if (typeof process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL === 'string' && process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL.trim() !== '') {
      raw = process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL;
    } else if (this.config && typeof this.config.getSoundCloudBrokerUrl === 'function') {
      const fromConfig = this.config.getSoundCloudBrokerUrl();
      if (typeof fromConfig === 'string' && fromConfig.trim() !== '') {
        raw = fromConfig;
      }
    }
    return normalizeAndValidateBrokerUrl(raw);
  }

  _createBlockedConfigStatus(brokerInfo) {
    const isInvalid = brokerInfo && brokerInfo.reason === 'SOUNDCLOUD_BROKER_URL_INVALID';
    return {
      provider: this.providerId,
      state: SoundCloudAuthState.CONFIG_REQUIRED,
      status: SoundCloudAuthStatus.BLOCKED_CONFIG,
      connected: false,
      configured: false,
      reason: isInvalid ? 'SOUNDCLOUD_BROKER_URL_INVALID' : 'SOUNDCLOUD_BROKER_NOT_CONFIGURED',
      message: isInvalid ? BROKER_URL_INVALID_MESSAGE : BROKER_NOT_CONFIGURED_MESSAGE
    };
  }

  _nextOperation(requestedOperationId) {
    this._generation += 1;
    const opId = typeof requestedOperationId === 'string' && requestedOperationId.trim()
      ? requestedOperationId.trim()
      : `sc-op-${this._generation}-${crypto.randomBytes(4).toString('hex')}`;
    this._activeOperationId = opId;
    return { generation: this._generation, operationId: opId };
  }

  _isCurrentOperation(generation, operationId) {
    if (generation !== this._generation) return false;
    if (operationId !== undefined && operationId !== this._activeOperationId) return false;
    return true;
  }

  _setFlowState(state, status, reason = null, message = null) {
    this._state = state;
    this._status = status;
    this._reason = reason;
    this._message = message;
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
      this._storageWarning = 'Failed to read SoundCloud session from secure storage';
      this._hydrated = true;
      return;
    }

    this._hydrated = true;
    if (!loaded || typeof loaded !== 'object') return;

    if (loaded.status === 'UNSUPPORTED_STORAGE' || loaded.status === 'CORRUPTED') {
      this._storageWarning = loaded.storageWarning || 'Secure storage is unavailable';
      this._inMemoryOnly = false;
      this._session = null;
      this._setFlowState(
        SoundCloudAuthState.ERROR,
        SoundCloudAuthStatus.ERROR,
        loaded.status,
        this._storageWarning
      );
      return;
    }

    this._storageWarning = loaded.storageWarning || null;
    this._inMemoryOnly = Boolean(loaded.inMemoryOnly || loaded.status === 'IN_MEMORY_ONLY');

    const record = loaded.data && typeof loaded.data === 'object' ? loaded.data : null;
    if (!record) {
      this._session = null;
      if (this._state !== SoundCloudAuthState.OPENING_BROWSER &&
          this._state !== SoundCloudAuthState.WAITING_FOR_CALLBACK &&
          this._state !== SoundCloudAuthState.VERIFYING) {
        this._setFlowState(SoundCloudAuthState.DISCONNECTED, SoundCloudAuthStatus.DISCONNECTED);
      }
      return;
    }

    this._session = {
      ...record,
      provider: this.providerId,
      account: sanitizeProfile(record.account)
    };

    if (this._session.reauthRequired === true) {
      this._setFlowState(
        SoundCloudAuthState.REAUTH_REQUIRED,
        SoundCloudAuthStatus.REAUTH_REQUIRED,
        this._session.lastErrorCode || 'REAUTH_REQUIRED',
        'SoundCloud session expired. Please sign in again.'
      );
    } else if (this._session.accessToken || this._session.refreshToken) {
      this._setFlowState(SoundCloudAuthState.CONNECTED, SoundCloudAuthStatus.CONNECTED);
    } else {
      this._setFlowState(
        SoundCloudAuthState.REAUTH_REQUIRED,
        SoundCloudAuthStatus.REAUTH_REQUIRED,
        'REAUTH_REQUIRED',
        'SoundCloud session requires re-authentication.'
      );
    }
  }

  _persistSessionRecord(record) {
    if (!this.vault || typeof this.vault.saveProvider !== 'function') {
      throw createAuthError('VAULT_UNAVAILABLE', 'Secure session vault is not configured');
    }
    const result = this.vault.saveProvider(this.providerId, record);
    if (!result || result.ok !== true) {
      const warning = result && result.storageWarning ? result.storageWarning : 'Failed to persist SoundCloud session securely';
      this._storageWarning = warning;
      throw createAuthError('VAULT_PERSIST_FAILED', warning, {
        storageWarning: warning
      });
    }
    this._inMemoryOnly = Boolean(result.inMemoryOnly || result.status === 'IN_MEMORY_ONLY');
    this._storageWarning = result.storageWarning || null;
    return result;
  }

  getStatus() {
    const brokerInfo = this._resolveBrokerInfo();
    if (!brokerInfo.valid) {
      return this._createBlockedConfigStatus(brokerInfo);
    }

    this._hydrateFromVault(false);

    const session = this._session;
    const isConnected = Boolean(
      session &&
      session.reauthRequired !== true &&
      (session.accessToken || session.refreshToken) &&
      this._state === SoundCloudAuthState.CONNECTED
    );

    const resolvedState = this._state === SoundCloudAuthState.CONFIG_REQUIRED
      ? SoundCloudAuthState.DISCONNECTED
      : this._state;
    const resolvedStatus = this._status === SoundCloudAuthStatus.BLOCKED_CONFIG
      ? SoundCloudAuthStatus.DISCONNECTED
      : this._status;

    return {
      provider: this.providerId,
      state: resolvedState,
      status: resolvedStatus,
      connected: isConnected,
      configured: true,
      reauthRequired: Boolean(session && session.reauthRequired === true),
      account: session ? sanitizeProfile(session.account) : null,
      connectedAt: session && Number.isFinite(session.connectedAt) ? session.connectedAt : null,
      updatedAt: session && Number.isFinite(session.updatedAt) ? session.updatedAt : null,
      expiresAt: session && Number.isFinite(session.expiresAt) ? session.expiresAt : null,
      scope: session && typeof session.scope === 'string' ? session.scope : null,
      reason: this._reason,
      message: this._message,
      inMemoryOnly: this._inMemoryOnly,
      storageWarning: this._storageWarning,
      operationId: this._activeOperationId
    };
  }

  _cleanupActiveLogin() {
    if (this._activeTimer) {
      clearTimeout(this._activeTimer);
      this._activeTimer = null;
    }
    if (this._activeAbortController) {
      try {
        this._activeAbortController.abort();
      } catch (_) {}
      this._activeAbortController = null;
    }
    if (this._activeServer) {
      const server = this._activeServer;
      this._activeServer = null;
      try {
        server.close();
      } catch (_) {}
    }
    this._activeCallbackReject = null;
  }

  cancelLogin(reason = 'CANCELLED') {
    const hadActiveFlow = Boolean(
      this._activeServer ||
      this._activeAbortController ||
      this._state === SoundCloudAuthState.OPENING_BROWSER ||
      this._state === SoundCloudAuthState.WAITING_FOR_CALLBACK ||
      this._state === SoundCloudAuthState.VERIFYING
    );

    this._generation += 1;
    const reject = this._activeCallbackReject;
    this._cleanupActiveLogin();

    if (typeof reject === 'function') {
      reject(createAuthError(reason, 'SoundCloud sign-in was cancelled', {
        status: SoundCloudAuthStatus.CANCELLED,
        state: SoundCloudAuthState.CANCELLED
      }));
    }

    const brokerInfo = this._resolveBrokerInfo();
    if (!brokerInfo.valid) {
      return this._createBlockedConfigStatus(brokerInfo);
    }

    if (this._session && this._session.reauthRequired === true) {
      this._setFlowState(
        SoundCloudAuthState.REAUTH_REQUIRED,
        SoundCloudAuthStatus.REAUTH_REQUIRED,
        this._session.lastErrorCode || 'REAUTH_REQUIRED',
        'SoundCloud session expired. Please sign in again.'
      );
    } else if (this._session && (this._session.accessToken || this._session.refreshToken)) {
      this._setFlowState(SoundCloudAuthState.CONNECTED, SoundCloudAuthStatus.CONNECTED);
    } else if (hadActiveFlow) {
      this._setFlowState(SoundCloudAuthState.CANCELLED, SoundCloudAuthStatus.CANCELLED, reason, 'SoundCloud sign-in was cancelled.');
    } else {
      this._setFlowState(SoundCloudAuthState.DISCONNECTED, SoundCloudAuthStatus.DISCONNECTED);
    }

    return this.getStatus();
  }

  async _fetchBrokerJson(url, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : this.requestTimeoutMs;
    const composed = createRequestAbortSignal(timeoutMs, options.signal);

    const headers = { Accept: 'application/json' };
    let body;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    let res;
    try {
      res = await this.fetchImpl(url, {
        method: options.method || 'GET',
        headers,
        body,
        redirect: 'error',
        signal: composed.signal
      });
    } catch (_) {
      if (composed.isExternallyAborted()) {
        throw createAuthError('CANCELLED', 'SoundCloud broker request was cancelled', {
          status: SoundCloudAuthStatus.CANCELLED,
          state: SoundCloudAuthState.CANCELLED
        });
      }
      throw createAuthError(
        'TRANSIENT_ERROR',
        composed.isTimedOut()
          ? 'SoundCloud OAuth broker request timed out'
          : 'Network error while contacting SoundCloud OAuth broker',
        {
          isTransient: true,
          reason: composed.isTimedOut() ? 'TIMEOUT' : 'NETWORK_ERROR'
        }
      );
    } finally {
      composed.cleanup();
    }

    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }

    return { res, data };
  }

  async _fetchBrokerConfig(brokerBaseUrl, signal) {
    const { res, data } = await this._fetchBrokerJson(`${brokerBaseUrl}/v1/oauth/soundcloud/config`, {
      method: 'GET',
      signal
    });

    if (res.status === 429) {
      const retryAfterHeader = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('retry-after')
        : null;
      throw createAuthError('RATE_LIMITED', 'SoundCloud OAuth broker rate limit reached', {
        httpStatus: 429,
        retryAfterMs: parseRetryAfterMs(retryAfterHeader, this.nowFn),
        isTransient: true
      });
    }

    if (!res.ok) {
      throw createAuthError(
        res.status >= 500 ? 'TRANSIENT_ERROR' : 'BROKER_CONFIG_INVALID',
        `SoundCloud OAuth broker config failed with HTTP ${res.status}`,
        { httpStatus: res.status, isTransient: res.status >= 500 }
      );
    }

    const clientId = data && typeof data.clientId === 'string' && data.clientId.trim()
      ? data.clientId.trim()
      : (data && typeof data.client_id === 'string' && data.client_id.trim() ? data.client_id.trim() : null);

    if (!clientId) {
      throw createAuthError('BROKER_CONFIG_INVALID', 'SoundCloud OAuth broker did not return a public clientId');
    }

    const rawAuthorizeUrl = data && typeof data.authorizeUrl === 'string' && data.authorizeUrl.trim()
      ? data.authorizeUrl.trim()
      : (data && typeof data.authorize_url === 'string' && data.authorize_url.trim()
        ? data.authorize_url.trim()
        : DEFAULT_AUTHORIZE_URL);
    const authorizeUrl = validateAuthorizeUrl(rawAuthorizeUrl);

    const scope = data && typeof data.scope === 'string' && data.scope.trim()
      ? data.scope.trim()
      : null;

    return { clientId, authorizeUrl, scope };
  }

  _waitForLoopbackCallback({ authorizeUrl, clientId, codeChallenge, expectedState, scope, openExternal, onAuthUrl, generation, operationId }) {
    return new Promise((resolve, reject) => {
      this._activeCallbackReject = reject;
      let settled = false;
      let callbackConsumed = false;

      const finishError = (err) => {
        if (settled) return;
        settled = true;
        this._activeCallbackReject = null;
        if (this._isCurrentOperation(generation, operationId)) {
          this._cleanupActiveLogin();
        }
        reject(err);
      };

      const finishSuccess = (result) => {
        if (settled) return;
        settled = true;
        this._activeCallbackReject = null;
        if (this._activeTimer) {
          clearTimeout(this._activeTimer);
          this._activeTimer = null;
        }
        if (this._activeServer) {
          const serverRef = this._activeServer;
          this._activeServer = null;
          try {
            serverRef.close();
          } catch (_) {}
        }
        resolve(result);
      };

      const server = http.createServer((req, res) => {
        try {
          const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (reqUrl.pathname !== this.callbackPath) {
            res.writeHead(404, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Cache-Control': 'no-store'
            });
            res.end('Not found');
            return;
          }

          if (req.method !== 'GET') {
            res.writeHead(405, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Allow': 'GET',
              'Cache-Control': 'no-store'
            });
            res.end('Method not allowed');
            return;
          }

          if (callbackConsumed || settled || !this._isCurrentOperation(generation, operationId)) {
            writeCallbackHtml(
              res,
              409,
              'Sign-in callback already consumed.',
              'You may return to Eclipse.'
            );
            return;
          }

          if (reqUrl.searchParams.getAll('code').length > 1 || reqUrl.searchParams.getAll('state').length > 1) {
            writeCallbackHtml(
              res,
              400,
              'Authentication failed.',
              'Duplicate callback parameters were received. You may return to Eclipse.'
            );
            finishError(createAuthError('PKCE_DUPLICATE_PARAMS', 'Duplicate OAuth callback parameters'));
            return;
          }

          const oauthError = reqUrl.searchParams.get('error');
          const returnedState = reqUrl.searchParams.get('state');
          const code = reqUrl.searchParams.get('code');

          if (!constantTimeEqual(returnedState || '', expectedState)) {
            writeCallbackHtml(
              res,
              400,
              'Authentication failed.',
              'Invalid OAuth state parameter. You may return to Eclipse.'
            );
            finishError(createAuthError('PKCE_STATE_MISMATCH', 'OAuth state mismatch'));
            return;
          }

          if (oauthError) {
            writeCallbackHtml(
              res,
              400,
              'Authentication cancelled.',
              'SoundCloud sign-in was denied or cancelled. You may return to Eclipse.'
            );
            finishError(createAuthError('PKCE_ACCESS_DENIED', 'SoundCloud authorization was denied', {
              status: SoundCloudAuthStatus.CANCELLED,
              state: SoundCloudAuthState.CANCELLED
            }));
            return;
          }

          if (!code || typeof code !== 'string') {
            writeCallbackHtml(
              res,
              400,
              'Authentication failed.',
              'Missing authorization code in callback. You may return to Eclipse.'
            );
            finishError(createAuthError('PKCE_CODE_MISSING', 'Missing authorization code in callback'));
            return;
          }

          callbackConsumed = true;
          writeCallbackHtml(
            res,
            200,
            'Authorization code received.',
            'Verifying your SoundCloud session with Eclipse. You may return to Eclipse.'
          );

          const addr = server.address();
          const redirectUri = `http://127.0.0.1:${addr.port}${this.callbackPath}`;
          finishSuccess({ code, redirectUri, state: returnedState });
        } catch (_) {
          res.writeHead(400, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end('Bad request');
          finishError(createAuthError('PKCE_CALLBACK_ERROR', 'Malformed OAuth callback request'));
        }
      });

      this._activeServer = server;

      server.on('error', () => {
        finishError(createAuthError('PKCE_SERVER_ERROR', 'Failed to start loopback OAuth callback server'));
      });

      server.listen(0, '127.0.0.1', async () => {
        if (settled || !this._isCurrentOperation(generation, operationId)) {
          try {
            server.close();
          } catch (_) {}
          return;
        }

        const addr = server.address();
        const redirectUri = `http://127.0.0.1:${addr.port}${this.callbackPath}`;
        const authUrl = new URL(authorizeUrl);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('state', expectedState);
        if (scope) {
          authUrl.searchParams.set('scope', scope);
        }

        this._timer = setTimeout(() => {
          finishError(createAuthError('PKCE_TIMEOUT', 'SoundCloud authentication timed out'));
        }, this.callbackTimeoutMs);
        if (this._timer && typeof this._timer.unref === 'function') {
          this._timer.unref();
        }
        this._activeTimer = this._timer;

        this._setFlowState(SoundCloudAuthState.WAITING_FOR_CALLBACK, SoundCloudAuthStatus.SIGNING_IN);

        try {
          if (typeof onAuthUrl === 'function') {
            onAuthUrl(authUrl.toString(), { redirectUri, operationId });
          }
          if (typeof openExternal === 'function') {
            await openExternal(authUrl.toString());
          }
        } catch (_) {
          finishError(createAuthError('PKCE_BROWSER_LAUNCH_FAILED', 'Failed to open system browser for SoundCloud sign-in'));
        }
      });
    });
  }

  async _exchangeCodeViaBroker(brokerBaseUrl, payload, signal) {
    const { res, data } = await this._fetchBrokerJson(`${brokerBaseUrl}/v1/oauth/soundcloud/exchange`, {
      method: 'POST',
      body: {
        code: payload.code,
        codeVerifier: payload.codeVerifier,
        redirectUri: payload.redirectUri,
        state: payload.state
      },
      signal
    });

    if (res.status === 429) {
      const retryAfterHeader = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('retry-after')
        : null;
      throw createAuthError('RATE_LIMITED', 'SoundCloud OAuth broker rate limit reached', {
        httpStatus: 429,
        retryAfterMs: parseRetryAfterMs(retryAfterHeader, this.nowFn),
        isTransient: true
      });
    }

    if (res.status === 400 || res.status === 401) {
      const brokerErr = data && (data.error || data.code);
      const isReauth = brokerErr === 'invalid_grant' || brokerErr === 'REAUTH_REQUIRED';
      throw createAuthError(
        isReauth ? 'REAUTH_REQUIRED' : 'TOKEN_EXCHANGE_REJECTED',
        `SoundCloud token exchange failed with HTTP ${res.status}`,
        { httpStatus: res.status, isTransient: false }
      );
    }

    if (!res.ok) {
      throw createAuthError('TRANSIENT_ERROR', `SoundCloud token exchange failed with HTTP ${res.status}`, {
        httpStatus: res.status,
        isTransient: res.status >= 500
      });
    }

    const parsed = parseTokenPayload(data, this.nowFn);
    if (!parsed) {
      throw createAuthError('INVALID_TOKEN_RESPONSE', 'SoundCloud OAuth broker returned an invalid token payload');
    }
    return parsed;
  }

  async startLogin(options = {}) {
    const brokerInfo = this._resolveBrokerInfo();
    if (!brokerInfo.valid) {
      const blocked = this._createBlockedConfigStatus(brokerInfo);
      throw createAuthError(blocked.status, blocked.message, {
        status: blocked.status,
        state: blocked.state,
        reason: blocked.reason
      });
    }

    this._hydrateFromVault(false);

    if (this._activeServer || this._activeAbortController) {
      this.cancelLogin('SUPERSEDED');
    }

    const { generation, operationId } = this._nextOperation(options.operationId);
    const abortController = new AbortController();
    this._activeAbortController = abortController;
    this._setFlowState(SoundCloudAuthState.OPENING_BROWSER, SoundCloudAuthStatus.SIGNING_IN);

    const openExternal = typeof options.openExternal === 'function' ? options.openExternal : this.openExternal;

    try {
      const brokerConfig = await this._fetchBrokerConfig(brokerInfo.url, abortController.signal);
      if (!this._isCurrentOperation(generation, operationId)) {
        return { stale: true, operationId, ...this.getStatus() };
      }

      const codeVerifier = generateCodeVerifier();
      const codeChallenge = generateCodeChallenge(codeVerifier);
      const expectedState = generateStateNonce();

      const callbackResult = await this._waitForLoopbackCallback({
        authorizeUrl: brokerConfig.authorizeUrl,
        clientId: brokerConfig.clientId,
        codeChallenge,
        expectedState,
        scope: typeof options.scope === 'string' && options.scope.trim() ? options.scope.trim() : brokerConfig.scope,
        openExternal,
        onAuthUrl: options.onAuthUrl,
        generation,
        operationId
      });

      if (!this._isCurrentOperation(generation, operationId)) {
        return { stale: true, operationId, ...this.getStatus() };
      }

      this._setFlowState(SoundCloudAuthState.VERIFYING, SoundCloudAuthStatus.VERIFYING);

      const tokens = await this._exchangeCodeViaBroker(
        brokerInfo.url,
        {
          code: callbackResult.code,
          codeVerifier,
          redirectUri: callbackResult.redirectUri,
          state: callbackResult.state
        },
        abortController.signal
      );

      if (!this._isCurrentOperation(generation, operationId)) {
        return { stale: true, operationId, ...this.getStatus() };
      }

      const rawProfile = await this.apiClient.getMe(tokens.accessToken, {
        signal: abortController.signal,
        timeoutMs: this.requestTimeoutMs
      });

      if (!this._isCurrentOperation(generation, operationId)) {
        return { stale: true, operationId, ...this.getStatus() };
      }

      const sanitizedProfile = sanitizeProfile(rawProfile);
      if (!sanitizedProfile) {
        throw createAuthError(
          'INVALID_PROFILE_RESPONSE',
          'SoundCloud profile verification returned an invalid profile'
        );
      }

      const now = this.nowFn();
      const record = {
        provider: this.providerId,
        authType: 'broker_pkce',
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || null,
        tokenType: 'OAuth',
        scope: tokens.scope || brokerConfig.scope || null,
        expiresAt: tokens.expiresAt,
        account: sanitizedProfile,
        reauthRequired: false,
        lastErrorCode: null,
        brokerUrl: brokerInfo.url,
        connectedAt: now,
        updatedAt: now
      };

      this._persistSessionRecord(record);
      this._session = record;
      this._setFlowState(SoundCloudAuthState.CONNECTED, SoundCloudAuthStatus.CONNECTED);
      this._cleanupActiveLogin();

      return this.getStatus();
    } catch (err) {
      if (this._isCurrentOperation(generation, operationId)) {
        this._cleanupActiveLogin();
        if (err && (err.code === 'CANCELLED' || err.code === 'PKCE_ACCESS_DENIED' || err.code === 'SUPERSEDED')) {
          if (this._session && this._session.reauthRequired === true) {
            this._setFlowState(SoundCloudAuthState.REAUTH_REQUIRED, SoundCloudAuthStatus.REAUTH_REQUIRED, 'REAUTH_REQUIRED');
          } else if (this._session && (this._session.accessToken || this._session.refreshToken)) {
            this._setFlowState(SoundCloudAuthState.CONNECTED, SoundCloudAuthStatus.CONNECTED);
          } else {
            this._setFlowState(SoundCloudAuthState.CANCELLED, SoundCloudAuthStatus.CANCELLED, err.code, err.message);
          }
        } else if (err && err.code === 'INVALID_PROFILE_RESPONSE') {
          this._setFlowState(
            SoundCloudAuthState.ERROR,
            SoundCloudAuthStatus.ERROR,
            err.code,
            err.message
          );
        } else if (this._session && this._session.reauthRequired !== true && (this._session.accessToken || this._session.refreshToken)) {
          this._setFlowState(SoundCloudAuthState.CONNECTED, SoundCloudAuthStatus.CONNECTED);
        } else {
          this._setFlowState(
            SoundCloudAuthState.ERROR,
            SoundCloudAuthStatus.ERROR,
            err && err.code ? err.code : 'LOGIN_FAILED',
            err && err.message ? err.message : 'SoundCloud sign-in failed'
          );
        }
      }
      throw err;
    }
  }

  _markReauthRequired(errorCode = 'REAUTH_REQUIRED') {
    const now = this.nowFn();
    const existing = this._session || { provider: this.providerId, authType: 'broker_pkce', connectedAt: now };
    const updated = {
      ...existing,
      provider: this.providerId,
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      reauthRequired: true,
      lastErrorCode: errorCode,
      updatedAt: now
    };
    this._session = updated;
    this._setFlowState(
      SoundCloudAuthState.REAUTH_REQUIRED,
      SoundCloudAuthStatus.REAUTH_REQUIRED,
      errorCode,
      'SoundCloud session expired. Please sign in again.'
    );
    try {
      this._persistSessionRecord(updated);
    } catch (_) {
      // Keep in-memory reauthRequired state even if vault write fails.
    }
  }

  async refreshAccessToken() {
    if (this._refreshPromise) {
      return await this._refreshPromise;
    }

    const promise = this._performRefresh();
    this._refreshPromise = promise;
    try {
      return await promise;
    } finally {
      if (this._refreshPromise === promise) {
        this._refreshPromise = null;
      }
    }
  }

  async _performRefresh() {
    const brokerInfo = this._resolveBrokerInfo();
    if (!brokerInfo.valid) {
      const blocked = this._createBlockedConfigStatus(brokerInfo);
      throw createAuthError(blocked.status, blocked.message, {
        status: blocked.status,
        state: blocked.state,
        reason: blocked.reason
      });
    }

    this._hydrateFromVault(false);
    const expectedGeneration = this._generation;
    const current = this._session;
    if (!current || !current.refreshToken) {
      this._markReauthRequired('REAUTH_REQUIRED');
      throw createAuthError('REAUTH_REQUIRED', 'SoundCloud refresh token is unavailable; please sign in again');
    }

    const { res, data } = await this._fetchBrokerJson(`${brokerInfo.url}/v1/oauth/soundcloud/refresh`, {
      method: 'POST',
      body: { refreshToken: current.refreshToken }
    });

    if (expectedGeneration !== this._generation) {
      throw createAuthError('CANCELLED', 'SoundCloud session changed during token refresh', {
        status: SoundCloudAuthStatus.CANCELLED,
        state: SoundCloudAuthState.CANCELLED
      });
    }

    if (res.status === 429) {
      const retryAfterHeader = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('retry-after')
        : null;
      throw createAuthError('RATE_LIMITED', 'SoundCloud token refresh was rate limited', {
        httpStatus: 429,
        retryAfterMs: parseRetryAfterMs(retryAfterHeader, this.nowFn),
        isTransient: true
      });
    }

    if (res.status === 400 || res.status === 401) {
      this._markReauthRequired('REAUTH_REQUIRED');
      throw createAuthError('REAUTH_REQUIRED', 'SoundCloud session expired. Please sign in again.', {
        httpStatus: res.status,
        isTransient: false
      });
    }

    if (!res.ok) {
      throw createAuthError('TRANSIENT_ERROR', `SoundCloud token refresh failed with HTTP ${res.status}`, {
        httpStatus: res.status,
        isTransient: true
      });
    }

    const parsed = parseTokenPayload(data, this.nowFn, current.scope || null);
    if (!parsed) {
      throw createAuthError('TRANSIENT_ERROR', 'SoundCloud OAuth broker returned an invalid refresh payload', {
        isTransient: true
      });
    }

    const updated = {
      ...current,
      provider: this.providerId,
      authType: current.authType || 'broker_pkce',
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken || current.refreshToken,
      tokenType: 'OAuth',
      scope: parsed.scope || current.scope || null,
      expiresAt: parsed.expiresAt,
      reauthRequired: false,
      lastErrorCode: null,
      brokerUrl: brokerInfo.url,
      updatedAt: this.nowFn()
    };

    // Retain the rotated single-use refresh token in memory first, then persist to vault BEFORE returning.
    this._session = updated;
    this._persistSessionRecord(updated);
    this._setFlowState(SoundCloudAuthState.CONNECTED, SoundCloudAuthStatus.CONNECTED);

    return {
      accessToken: updated.accessToken,
      expiresAt: updated.expiresAt,
      scope: updated.scope,
      rotated: Boolean(parsed.refreshToken && parsed.refreshToken !== current.refreshToken)
    };
  }

  async _ensureValidAccessToken({ forceRefresh = false } = {}) {
    const brokerInfo = this._resolveBrokerInfo();
    if (!brokerInfo.valid) {
      const blocked = this._createBlockedConfigStatus(brokerInfo);
      throw createAuthError(blocked.status, blocked.message, {
        status: blocked.status,
        state: blocked.state,
        reason: blocked.reason
      });
    }

    this._hydrateFromVault(false);
    const current = this._session;
    if (!current) {
      throw createAuthError('AUTH_REQUIRED', 'SoundCloud account is not connected');
    }
    if (current.reauthRequired === true) {
      throw createAuthError('REAUTH_REQUIRED', 'SoundCloud session expired. Please sign in again.');
    }

    const expiresAt = Number(current.expiresAt);
    const needsRefresh =
      forceRefresh ||
      !current.accessToken ||
      !Number.isFinite(expiresAt) ||
      this.nowFn() >= expiresAt - this.refreshMarginMs;

    if (needsRefresh) {
      if (!current.refreshToken) {
        this._markReauthRequired('REAUTH_REQUIRED');
        throw createAuthError('REAUTH_REQUIRED', 'SoundCloud session expired. Please sign in again.');
      }
      const refreshed = await this.refreshAccessToken();
      return refreshed.accessToken;
    }

    return current.accessToken;
  }

  async _callAuthorized(apiCall, options = {}) {
    const expectedGeneration = this._generation;
    const token = await this._ensureValidAccessToken({ forceRefresh: false });
    if (expectedGeneration !== this._generation) {
      throw createAuthError('CANCELLED', 'SoundCloud session changed during request');
    }

    try {
      return await apiCall(token);
    } catch (err) {
      if (!err || err.code !== 'AUTH_REQUIRED') {
        throw err;
      }
      if (expectedGeneration !== this._generation) {
        throw createAuthError('CANCELLED', 'SoundCloud session changed during request');
      }
      const refreshedToken = await this._ensureValidAccessToken({ forceRefresh: true });
      if (expectedGeneration !== this._generation) {
        throw createAuthError('CANCELLED', 'SoundCloud session changed during request');
      }
      try {
        return await apiCall(refreshedToken);
      } catch (retryErr) {
        if (retryErr && retryErr.code === 'AUTH_REQUIRED') {
          this._markReauthRequired('REAUTH_REQUIRED');
          throw createAuthError('REAUTH_REQUIRED', 'SoundCloud session expired. Please sign in again.', {
            httpStatus: 401,
            isTransient: false
          });
        }
        throw retryErr;
      }
    }
  }

  async _getCollection(methodName, options = {}) {
    const reqOptions = {
      pageSize: options.pageSize,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    };
    if (typeof options.nextHref === 'string' && options.nextHref.trim()) {
      return await this._callAuthorized(
        (token) => this.apiClient.fetchPage(options.nextHref, token, reqOptions),
        options
      );
    }
    return await this._callAuthorized(
      (token) => this.apiClient[methodName](token, reqOptions),
      options
    );
  }

  async getLikedTracks(options = {}) {
    return await this._getCollection('getLikedTracks', options);
  }

  async getLikedPlaylists(options = {}) {
    return await this._getCollection('getLikedPlaylists', options);
  }

  async getUserUploads(options = {}) {
    return await this._getCollection('getUserUploads', options);
  }

  async getUserPlaylists(options = {}) {
    return await this._getCollection('getUserPlaylists', options);
  }

  async fetchPage(nextHref, options = {}) {
    const reqOptions = {
      signal: options.signal,
      timeoutMs: options.timeoutMs
    };
    return await this._callAuthorized(
      (token) => this.apiClient.fetchPage(nextHref, token, reqOptions),
      options
    );
  }

  async disconnect(options = {}) {
    this._hydrateFromVault(false);
    const previousSession = this._session;
    const revokePayload = previousSession
      ? {
          refreshToken: previousSession.refreshToken || null,
          accessToken: previousSession.accessToken || null
        }
      : null;
    const gen = ++this._generation;
    const reject = this._activeCallbackReject;
    this._cleanupActiveLogin();

    if (typeof reject === 'function') {
      reject(createAuthError('CANCELLED', 'SoundCloud sign-in was cancelled by disconnect', {
        status: SoundCloudAuthStatus.CANCELLED,
        state: SoundCloudAuthState.CANCELLED
      }));
    }

    // Clear local session and vault entry BEFORE any slow remote revoke so a new login cannot be wiped.
    this._session = null;
    this._inMemoryOnly = false;
    this._storageWarning = null;
    this._activeOperationId = null;

    if (this.vault && typeof this.vault.deleteProvider === 'function') {
      this.vault.deleteProvider(this.providerId);
    }

    const brokerInfo = this._resolveBrokerInfo();
    if (!brokerInfo.valid) {
      return this._createBlockedConfigStatus(brokerInfo);
    }

    this._setFlowState(SoundCloudAuthState.DISCONNECTED, SoundCloudAuthStatus.DISCONNECTED);

    if (options.revokeRemote !== false && revokePayload && (revokePayload.refreshToken || revokePayload.accessToken)) {
      try {
        await this._fetchBrokerJson(`${brokerInfo.url}/v1/oauth/soundcloud/revoke`, {
          method: 'POST',
          body: revokePayload,
          timeoutMs: this.revokeTimeoutMs
        });
      } catch (_) {
        // Remote revoke is best-effort; local disconnect already completed.
      }
    }

    if (gen !== this._generation) {
      return this.getStatus();
    }

    return this.getStatus();
  }

  dispose() {
    this.cancelLogin('DISPOSED');
  }
}

module.exports = {
  SoundCloudAuthService,
  SoundCloudAuthState,
  SoundCloudAuthStatus,
  DEFAULT_PROVIDER_ID,
  DEFAULT_AUTHORIZE_URL,
  BROKER_NOT_CONFIGURED_MESSAGE,
  BROKER_URL_INVALID_MESSAGE,
  normalizeAndValidateBrokerUrl,
  generateCodeVerifier,
  generateCodeChallenge,
  generateStateNonce
};
