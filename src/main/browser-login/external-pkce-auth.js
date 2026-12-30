'use strict';

const http = require('http');
const crypto = require('crypto');

const DEFAULT_AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const DEFAULT_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const DEFAULT_SCOPES = ['user-read-private'];
const LIBRARY_SCOPES = [
  'user-library-read',
  'playlist-read-private'
];
const LIBRARY_EXPORT_SCOPES = LIBRARY_SCOPES;
const DISALLOWED_PLAYBACK_SCOPES = new Set([
  'streaming',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'app-remote-control'
]);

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
    throw new Error('Invalid PKCE code verifier');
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

function assertHttpsUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw new Error(`Invalid ${label} URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} URL must use HTTPS`);
  }
  return parsed;
}

class ExternalPkceAuth {
  constructor(options = {}) {
    this.clientId = typeof options.clientId === 'string' ? options.clientId.trim() : '';
    this.authorizeUrl = options.authorizeUrl || DEFAULT_AUTHORIZE_URL;
    this.tokenUrl = options.tokenUrl || DEFAULT_TOKEN_URL;
    this.scopes = this._resolveScopes(options.scopes, options.includeLibraryScopes);
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 180000;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.openExternal = typeof options.openExternal === 'function' ? options.openExternal : null;
    this.callbackPath = options.callbackPath || '/callback';
    this.port = Number.isInteger(options.port) && options.port > 0 && options.port <= 65535
      ? options.port
      : 0;

    this._server = null;
    this._timer = null;
    this._activeReject = null;
    this._cancelled = false;
  }

  _resolveScopes(scopes, includeLibraryScopes = false) {
    const base = Array.isArray(scopes) && scopes.length > 0
      ? scopes
      : (includeLibraryScopes ? [...DEFAULT_SCOPES, ...LIBRARY_SCOPES] : DEFAULT_SCOPES);
    const seen = new Set();
    const filtered = [];
    for (const raw of base) {
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (!s || DISALLOWED_PLAYBACK_SCOPES.has(s) || seen.has(s)) continue;
      seen.add(s);
      filtered.push(s);
    }
    return filtered.length > 0 ? filtered : [...DEFAULT_SCOPES];
  }

  isActive() {
    return Boolean(this._server);
  }

  cancel(reason = 'PKCE_CANCELLED') {
    this._cancelled = true;
    this._cleanup();
    if (this._activeReject) {
      const reject = this._activeReject;
      this._activeReject = null;
      const err = new Error('External PKCE authentication cancelled');
      err.code = reason;
      reject(err);
    }
  }

  _cleanup() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._server) {
      try {
        this._server.close();
      } catch (_) {}
      this._server = null;
    }
  }

  async authenticate(options = {}) {
    const clientId = (typeof options.clientId === 'string' ? options.clientId.trim() : '') || this.clientId;
    if (!/^[a-f0-9]{32}$/i.test(clientId)) {
      const err = new Error('Missing or invalid Spotify Client ID. Enter your 32-character hex Client ID in Settings before connecting.');
      err.code = 'PKCE_CLIENT_ID_MISSING';
      throw err;
    }

    assertHttpsUrl(this.authorizeUrl, 'authorize');
    assertHttpsUrl(this.tokenUrl, 'token');

    if (this._server) {
      this.cancel('PKCE_SUPERSEDED');
    }

    this._cancelled = false;
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);
    const expectedState = generateStateNonce();
    const openExternal = typeof options.openExternal === 'function' ? options.openExternal : this.openExternal;
    const hasExplicitScopes = Array.isArray(options.scopes) && options.scopes.length > 0;
    const hasExplicitLibraryFlag = typeof options.includeLibraryScopes === 'boolean';
    const scopes = hasExplicitScopes || hasExplicitLibraryFlag
      ? this._resolveScopes(options.scopes, options.includeLibraryScopes === true)
      : this.scopes;
    const listenPort = Number.isInteger(options.port) && options.port > 0 && options.port <= 65535
      ? options.port
      : this.port;

    const { code, redirectUri } = await this._waitForCallback({
      clientId,
      codeChallenge,
      expectedState,
      scopes,
      listenPort,
      openExternal,
      onAuthUrl: options.onAuthUrl
    });

    if (this._cancelled) {
      const err = new Error('External PKCE authentication cancelled');
      err.code = 'PKCE_CANCELLED';
      throw err;
    }

    return await this.exchangeCode({
      clientId,
      code,
      redirectUri,
      codeVerifier,
      scopes
    });
  }

  _waitForCallback({ clientId, codeChallenge, expectedState, scopes, listenPort = 0, openExternal, onAuthUrl }) {
    return new Promise((resolve, reject) => {
      this._activeReject = reject;
      let settled = false;
      let callbackConsumed = false;

      const finishError = (code, message) => {
        if (settled) return;
        settled = true;
        this._activeReject = null;
        this._cleanup();
        const err = new Error(message);
        err.code = code;
        reject(err);
      };

      const finishSuccess = (result) => {
        if (settled) return;
        settled = true;
        this._activeReject = null;
        this._cleanup();
        resolve(result);
      };

      const server = http.createServer((req, res) => {
        try {
          const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (reqUrl.pathname !== this.callbackPath) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
            return;
          }

          if (callbackConsumed || settled) {
            res.writeHead(409, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Authentication callback already consumed.</h3></body></html>');
            return;
          }

          if (reqUrl.searchParams.getAll('code').length > 1 || reqUrl.searchParams.getAll('state').length > 1) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Authentication failed: duplicate callback parameters.</h3></body></html>');
            finishError('PKCE_DUPLICATE_PARAMS', 'Duplicate OAuth callback parameters');
            return;
          }

          const oauthError = reqUrl.searchParams.get('error');
          const returnedState = reqUrl.searchParams.get('state');
          const code = reqUrl.searchParams.get('code');

          if (!constantTimeEqual(returnedState || '', expectedState)) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Authentication failed: invalid state.</h3></body></html>');
            finishError('PKCE_STATE_MISMATCH', 'OAuth state mismatch');
            return;
          }

          if (oauthError) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Authentication was denied or cancelled.</h3></body></html>');
            finishError('PKCE_ACCESS_DENIED', `OAuth authorization error: ${oauthError}`);
            return;
          }

          if (!code || typeof code !== 'string') {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body><h3>Authentication failed: missing authorization code.</h3></body></html>');
            finishError('PKCE_CODE_MISSING', 'Missing authorization code in callback');
            return;
          }

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body><h3>Authorization code received — verifying with Eclipse... You may return to Eclipse.</h3></body></html>');

          callbackConsumed = true;
          const addr = server.address();
          const redirectUri = `http://127.0.0.1:${addr.port}${this.callbackPath}`;
          finishSuccess({ code, redirectUri });
        } catch (_) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad request');
          finishError('PKCE_CALLBACK_ERROR', 'Malformed OAuth callback request');
        }
      });

      this._server = server;

      server.on('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && listenPort !== 0) {
          finishError('PKCE_PORT_IN_USE', 'Loopback OAuth callback port is already in use');
          return;
        }
        finishError('PKCE_SERVER_ERROR', 'Failed to start loopback OAuth callback server');
      });

      server.listen(listenPort, '127.0.0.1', async () => {
        if (settled || this._cancelled) return;
        const addr = server.address();
        const redirectUri = `http://127.0.0.1:${addr.port}${this.callbackPath}`;

        const authUrl = new URL(this.authorizeUrl);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('state', expectedState);
        authUrl.searchParams.set('scope', (Array.isArray(scopes) && scopes.length > 0 ? scopes : this.scopes).join(' '));

        this._timer = setTimeout(() => {
          finishError('PKCE_TIMEOUT', 'External PKCE authentication timed out');
        }, this.timeoutMs);

        try {
          if (typeof onAuthUrl === 'function') {
            onAuthUrl(authUrl.toString(), { redirectUri });
          }
          if (typeof openExternal === 'function') {
            await openExternal(authUrl.toString());
          }
        } catch (_) {
          finishError('PKCE_BROWSER_LAUNCH_FAILED', 'Failed to open system browser for authentication');
        }
      });
    });
  }

  async exchangeCode({ clientId, code, redirectUri, codeVerifier, scopes }) {
    assertHttpsUrl(this.tokenUrl, 'token');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier
    });

    let res;
    try {
      res = await this.fetchImpl(this.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15000)
      });
    } catch (_) {
      const err = new Error('Network error during token exchange');
      err.code = 'NETWORK_UNAVAILABLE';
      throw err;
    }

    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }

    if (!res.ok || !data || typeof data.access_token !== 'string' || !data.access_token) {
      const err = new Error(`Token exchange failed with HTTP ${res.status}`);
      err.code = res.status === 401 || res.status === 400 ? 'PKCE_TOKEN_REJECTED' : 'TEMP_REFUSAL';
      err.httpStatus = res.status;
      throw err;
    }

    const expiresIn = Number(data.expires_in);
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + expiresIn * 1000
      : Date.now() + 3600 * 1000;

    return {
      authType: 'pkce',
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
      tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
      scope: typeof data.scope === 'string'
        ? data.scope
        : (Array.isArray(scopes) && scopes.length > 0 ? scopes : this.scopes).join(' '),
      expiresAt
    };
  }

  async refreshAccessToken({ clientId, refreshToken }) {
    const resolvedClientId = (typeof clientId === 'string' ? clientId.trim() : '') || this.clientId;
    if (!resolvedClientId || typeof refreshToken !== 'string' || !refreshToken) {
      const err = new Error('Missing client ID or refresh token');
      err.code = 'EXPIRED';
      throw err;
    }

    assertHttpsUrl(this.tokenUrl, 'token');

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: resolvedClientId
    });

    let res;
    try {
      res = await this.fetchImpl(this.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15000)
      });
    } catch (_) {
      const err = new Error('Network error during token refresh');
      err.code = 'NETWORK_UNAVAILABLE';
      throw err;
    }

    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }

    if (!res.ok || !data || typeof data.access_token !== 'string' || !data.access_token) {
      const oauthError = data && typeof data.error === 'string' ? data.error : null;
      const err = new Error(`Token refresh failed with HTTP ${res.status}`);
      if (res.status === 429) {
        err.code = 'RATE_LIMITED';
        const retryAfterRaw = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('retry-after')
          : null;
        const retrySec = Number(retryAfterRaw);
        err.retryAfterMs = Number.isFinite(retrySec) && retrySec >= 0 ? retrySec * 1000 : null;
      } else if (res.status === 400 || res.status === 401 || oauthError === 'invalid_grant') {
        err.code = 'EXPIRED';
      } else {
        err.code = 'TEMP_REFUSAL';
      }
      err.oauthError = oauthError;
      err.httpStatus = res.status;
      throw err;
    }

    const expiresIn = Number(data.expires_in);
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + expiresIn * 1000
      : Date.now() + 3600 * 1000;

    return {
      authType: 'pkce',
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === 'string' && data.refresh_token
        ? data.refresh_token
        : refreshToken,
      tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
      scope: typeof data.scope === 'string' ? data.scope : this.scopes.join(' '),
      expiresAt
    };
  }
}

module.exports = {
  ExternalPkceAuth,
  generateCodeVerifier,
  generateCodeChallenge,
  generateStateNonce,
  DEFAULT_AUTHORIZE_URL,
  DEFAULT_TOKEN_URL,
  DEFAULT_SCOPES,
  LIBRARY_SCOPES,
  LIBRARY_EXPORT_SCOPES,
  DISALLOWED_PLAYBACK_SCOPES
};
