// src/main/browser-login/ytm-oauth-desktop.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/ytm-oauth-desktop.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  GOOGLE_SCOPES,
  OAUTH_AUTH_URL,
  createCodeVerifier,
  createCodeChallenge,
  createOAuthState,
  createAuthorizationUrl,
  exchangeAuthorizationCode,
  sanitizeOAuthSecretText
} = require('../google-oauth');
const { YTM_OAUTH_CAPABILITIES, YTM_OAUTH_LIMITATIONS } = require('../youtube-data');

const OAUTH_CALLBACK_PATH = '/oauth2callback';
const DEFAULT_TIMEOUT_MS = 300000;
const DEFAULT_RETRY_COOLDOWN_MS = 1000;
const MAX_QUERY_LENGTH = 4096;
const MAX_PARAM_VALUE_LENGTH = 2048;
const ALLOWED_QUERY_KEYS = new Set([
  'state',
  'code',
  'error',
  'error_description',
  'scope',
  'authuser',
  'prompt',
  'hd',
  'iss'
]);

const PROTECTED_VAULT_BASENAMES = new Set([
  'ytm-accounts.enc',
  '.ytm-master-key.bin'
]);

const OAUTH_IPC_CHANNELS = Object.freeze({
  CANCEL: 'ytm-oauth:cancel',
  RETRY: 'ytm-oauth:retry',
  CLOSE: 'ytm-oauth:close',
  STATE: 'ytm-oauth:state'
});

const YTM_OAUTH_PHASE_COPY = Object.freeze({
  opening_browser: Object.freeze({
    statusText: 'Opening browser...',
    helperText: 'Launching your default browser for Google authorization.'
  }),
  waiting_for_authorization: Object.freeze({
    statusText: 'Waiting for Google authorization...',
    helperText: 'Complete Google authorization in your default browser to connect YouTube Music.'
  }),
  callback_received: Object.freeze({
    statusText: 'Authorization received...',
    helperText: 'Returning to Eclipse to finish connecting.'
  }),
  exchanging_token: Object.freeze({
    statusText: 'Exchanging authorization token...',
    helperText: 'Completing PKCE token exchange with Google.'
  }),
  verifying_account: Object.freeze({
    statusText: 'Verifying Google / YouTube account...',
    helperText: 'Checking your YouTube channel identity.'
  }),
  persisting: Object.freeze({
    statusText: 'Saving encrypted session...',
    helperText: 'Encrypting session credentials locally.'
  }),
  CONNECTED: Object.freeze({
    statusText: 'Connected',
    helperText: 'Your YouTube Music Google OAuth session is connected.'
  }),
  CANCELLED: Object.freeze({
    statusText: 'Sign-in cancelled',
    helperText: 'You can start Google sign-in again anytime.'
  }),
  FAILED: Object.freeze({
    statusText: 'Sign-in failed',
    helperText: 'Please review the message below and try again.'
  }),
  NETWORK_BLOCKED: Object.freeze({
    statusText: 'Unable to reach Google',
    helperText: 'Check your network connection or proxy settings and try again.'
  })
});

function assertNotProtectedVaultPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    const err = new Error('Invalid Google OAuth vault path');
    err.code = 'INVALID_VAULT_PATH';
    throw err;
  }
  const base = path.basename(filePath).toLowerCase();
  if (PROTECTED_VAULT_BASENAMES.has(base)) {
    const err = new Error(`Refusing to modify protected file: ${base}`);
    err.code = 'PROTECTED_VAULT_FILE';
    throw err;
  }
}

function readGoogleOAuthVault({ filePath, safeStorage } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { status: 'MISSING', data: null };
  }
  try {
    if (!fs.existsSync(filePath)) {
      return { status: 'MISSING', data: null };
    }
  } catch (_) {
    return { status: 'MISSING', data: null };
  }
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable()) {
    return {
      status: 'SECURE_STORAGE_UNAVAILABLE',
      data: null,
      error: 'OS secure storage is unavailable to decrypt google-oauth.enc.'
    };
  }
  try {
    const raw = fs.readFileSync(filePath);
    if (!raw || raw.length === 0) {
      return {
        status: 'CORRUPTED_VAULT',
        data: null,
        error: 'google-oauth.enc is empty or corrupted.'
      };
    }
    const decrypted = safeStorage.decryptString(raw);
    const parsed = JSON.parse(decrypted);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        status: 'CORRUPTED_VAULT',
        data: null,
        error: 'google-oauth.enc contains an invalid payload.'
      };
    }
    return { status: 'OK', data: parsed };
  } catch (_) {
    return {
      status: 'CORRUPTED_VAULT',
      data: null,
      error: 'Failed to decrypt google-oauth.enc.'
    };
  }
}

function writeGoogleOAuthVault({ filePath, safeStorage, payload } = {}) {
  assertNotProtectedVaultPath(filePath);
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable() || typeof safeStorage.encryptString !== 'function') {
    const err = new Error('OS secure storage is unavailable. Refusing to store Google OAuth tokens unencrypted.');
    err.code = 'SECURE_STORAGE_UNAVAILABLE';
    throw err;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const err = new Error('Invalid Google OAuth session payload');
    err.code = 'INVALID_PAYLOAD';
    throw err;
  }

  const serialized = JSON.stringify(payload);
  const encrypted = safeStorage.encryptString(serialized);
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    const err = new Error('Failed to encrypt Google OAuth session payload');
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
    return { persisted: true };
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    const wrap = new Error('Failed to persist encrypted Google OAuth session');
    wrap.code = err && err.code ? err.code : 'ACCOUNT_PERSISTENCE_FAILED';
    throw wrap;
  }
}

function removeGoogleOAuthVault(filePath) {
  assertNotProtectedVaultPath(filePath);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

function safeEqualUtf8(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseStrictCallbackRequest(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return { ok: false, status: 400, reason: 'EMPTY_URL' };
  }
  if (rawUrl.includes('#')) {
    return { ok: false, status: 400, reason: 'FRAGMENT_FORBIDDEN' };
  }
  const qIndex = rawUrl.indexOf('?');
  const rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  if (rawPath !== OAUTH_CALLBACK_PATH) {
    return { ok: false, status: 404, reason: 'PATH_NOT_FOUND' };
  }
  const rawQuery = qIndex === -1 ? '' : rawUrl.slice(qIndex + 1);
  if (!rawQuery) {
    return { ok: false, status: 400, reason: 'MISSING_QUERY' };
  }
  if (rawQuery.length > MAX_QUERY_LENGTH) {
    return { ok: false, status: 400, reason: 'QUERY_TOO_LARGE' };
  }

  const params = Object.create(null);
  const pairs = rawQuery.split('&');
  for (const pair of pairs) {
    if (!pair) {
      return { ok: false, status: 400, reason: 'EMPTY_PARAM_PAIR' };
    }
    const eqIndex = pair.indexOf('=');
    const rawKey = eqIndex === -1 ? pair : pair.slice(0, eqIndex);
    const rawVal = eqIndex === -1 ? '' : pair.slice(eqIndex + 1);
    let key;
    let val;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, '%20'));
      val = decodeURIComponent(rawVal.replace(/\+/g, '%20'));
    } catch (_) {
      return { ok: false, status: 400, reason: 'INVALID_ENCODING' };
    }
    if (!key || !ALLOWED_QUERY_KEYS.has(key)) {
      return { ok: false, status: 400, reason: 'UNEXPECTED_PARAM' };
    }
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return { ok: false, status: 400, reason: 'DUPLICATE_PARAM' };
    }
    if (val.length > MAX_PARAM_VALUE_LENGTH) {
      return { ok: false, status: 400, reason: 'PARAM_TOO_LARGE' };
    }
    params[key] = val;
  }

  return { ok: true, params };
}

function sendCallbackHtml(res, statusCode, title, bodyText) {
  const safeTitle = String(title).replace(/[&<>"']/g, '');
  const safeBody = String(bodyText).replace(/[&<>"']/g, '');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';">
<title>${safeTitle}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0e1018; color: #f2eff7; font-family: "Segoe UI", system-ui, sans-serif; }
  .card { max-width: 420px; padding: 28px 32px; border-radius: 20px; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); text-align: center; }
  h1 { margin: 0 0 10px 0; font-size: 18px; font-weight: 500; }
  p { margin: 0; font-size: 13px; color: rgba(230,225,229,0.72); line-height: 1.5; }
</style>
</head>
<body><div class="card"><h1>${safeTitle}</h1><p>${safeBody}</p></div></body>
</html>`;
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Connection': 'close'
  });
  res.end(html);
}

function sendPlainResponse(res, statusCode, text) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Connection': 'close'
  });
  res.end(text);
}

function isNetworkFailureError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  return code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'ENETUNREACH' ||
    code === 'NETWORK_BLOCKED';
}

function classifyDiagnosticCategory(err) {
  if (!err) return 'AUTH_FAILED';
  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'OAUTH_CLIENT_SECRET_REQUIRED') return 'CLIENT_CONFIG';
  if (code === 'OAUTH_TIMEOUT') return 'TIMEOUT';
  if (code === 'YOUTUBE_SIGNUP_REQUIRED' || code === 'NO_CHANNEL') return 'NO_YOUTUBE_CHANNEL';
  if (code === 'SECURE_STORAGE_UNAVAILABLE' || code === 'CORRUPTED_VAULT') return 'VAULT_RECOVERY';
  if (code === 'LOGIN_WINDOW_CANCELLED' || err.cancelled) return 'CANCELLED';
  if (isNetworkFailureError(err)) return 'NETWORK_BLOCKED';
  return 'AUTH_FAILED';
}

class YtmOAuthDesktop {
  constructor(options = {}) {
    this.operationId = typeof options.operationId === 'string' && options.operationId.trim()
      ? options.operationId.trim()
      : `youtube_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    this.parentWindow = options.parentWindow || null;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.exchangeCode = typeof options.exchangeCode === 'function'
      ? options.exchangeCode
      : (params) => exchangeAuthorizationCode(params, this.fetchImpl);
    this.verifyIdentity = typeof options.verifyIdentity === 'function' ? options.verifyIdentity : null;
    this.persistSession = typeof options.persistSession === 'function' ? options.persistSession : null;
    this.onPhase = typeof options.onPhase === 'function' ? options.onPhase : null;
    this.onDispose = typeof options.onDispose === 'function' ? options.onDispose : null;
    this.onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;
    this.companionHtmlPath = typeof options.companionHtmlPath === 'string'
      ? options.companionHtmlPath
      : path.join(__dirname, '..', '..', 'renderer', 'ytm-oauth-companion.html');
    this.preloadPath = path.join(__dirname, 'ytm-oauth-preload.js');

    this._shell = options.shell !== undefined ? options.shell : null;
    this._ipcMain = options.ipcMain !== undefined ? options.ipcMain : null;
    this._BrowserWindowClass = options.BrowserWindow !== undefined ? options.BrowserWindow : undefined;
    this._disableCompanionWindow = Boolean(options.disableCompanionWindow);

    this._window = null;
    this._server = null;
    this._timeoutTimer = null;
    this._closeDelayTimer = null;
    this._ipcBound = false;
    this._settled = false;
    this._closed = false;
    this._disposed = false;
    this._callbackConsumed = false;
    this._phase = 'opening_browser';
    this._authUrl = null;
    this._expectedState = null;
    this._codeVerifier = null;
    this._redirectUri = null;
    this._lastRetryAt = 0;

    this._resolve = null;
    this._reject = null;

    this._onIpcCancel = (event) => {
      if (!this._isValidCompanionSender(event)) return;
      this.cancel('LOGIN_WINDOW_CANCELLED');
    };
    this._onIpcClose = (event) => {
      if (!this._isValidCompanionSender(event)) return;
      if (!this._settled) {
        this.cancel('LOGIN_WINDOW_CANCELLED');
      } else {
        this.close();
      }
    };
    this._onIpcRetry = (event) => {
      if (!this._isValidCompanionSender(event)) return;
      this._handleRetry();
    };
  }

  getPhase() {
    return this._phase;
  }

  isActive() {
    return !this._settled && !this._closed && !this._disposed;
  }

  open() {
    if (this._settled || this._closed || this._server) {
      return Promise.reject(new Error('YtmOAuthDesktop cannot be opened more than once'));
    }

    const shellApi = this._resolveShell();
    if (!shellApi || typeof shellApi.openExternal !== 'function') {
      const err = new Error('System browser launcher (shell.openExternal) is unavailable.');
      err.code = 'SHELL_UNAVAILABLE';
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;

      this._startFlow(shellApi).catch((err) => {
        this._failFlow(err);
      });
    });
  }

  setVerifying(message) {
    if (this._disposed || this._closed) return;
    const text = typeof message === 'string' && message.trim()
      ? message.trim()
      : YTM_OAUTH_PHASE_COPY.verifying_account.statusText;
    this._emitPhase('verifying_account', {
      providerPhase: 'VERIFYING',
      statusText: text,
      helperText: YTM_OAUTH_PHASE_COPY.verifying_account.helperText,
      busy: true
    });
  }

  setPhase(phase, extra = {}) {
    if (this._disposed || this._closed) return;
    this._emitPhase(phase, extra);
  }

  setConnected(account, closeDelayMs = 700) {
    if (this._disposed || this._closed) return Promise.resolve();
    const safeBadge = account && typeof account === 'object'
      ? {
          displayName: typeof account.displayName === 'string' ? account.displayName : (typeof account.name === 'string' ? account.name : null),
          handle: typeof account.handle === 'string' ? account.handle : null
        }
      : null;
    this._emitPhase('CONNECTED', {
      providerPhase: 'CONNECTED',
      connected: true,
      busy: false,
      failed: false,
      cancelled: false,
      canRetry: false,
      account: safeBadge
    });
    const delay = Number.isFinite(closeDelayMs) && closeDelayMs >= 0 ? closeDelayMs : 0;
    if (delay === 0) {
      this.close();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      if (this._closeDelayTimer) {
        clearTimeout(this._closeDelayTimer);
      }
      this._closeDelayTimer = setTimeout(() => {
        this._closeDelayTimer = null;
        this.close();
        resolve();
      }, delay);
      if (typeof this._closeDelayTimer.unref === 'function') {
        this._closeDelayTimer.unref();
      }
    });
  }

  setFailed(message, meta = {}) {
    if (this._disposed || this._closed) return;
    const safeMessage = sanitizeOAuthSecretText(
      typeof message === 'string' && message.trim()
        ? message.trim()
        : 'Google sign-in failed. Please try again.',
      [this._codeVerifier, this.clientSecret]
    );
    const errorCode = meta && typeof meta.errorCode === 'string' ? meta.errorCode : 'AUTH_FAILED';
    const diagnosticCategory = meta && typeof meta.diagnosticCategory === 'string'
      ? meta.diagnosticCategory
      : 'AUTH_FAILED';
    this._emitPhase('FAILED', {
      providerPhase: 'FAILED',
      failed: true,
      busy: false,
      connected: false,
      cancelled: false,
      canRetry: true,
      errorMessage: safeMessage,
      errorCode,
      diagnosticCategory
    });
  }

  cancel(reason = 'LOGIN_WINDOW_CANCELLED') {
    if (this._disposed) return;
    const alreadySettled = this._settled;
    this._emitPhase('CANCELLED', {
      providerPhase: 'CANCELLED',
      cancelled: true,
      busy: false,
      connected: false,
      failed: false,
      canRetry: true,
      errorCode: typeof reason === 'string' ? reason : 'LOGIN_WINDOW_CANCELLED'
    });
    if (!alreadySettled) {
      const err = new Error('Sign-in cancelled');
      err.code = typeof reason === 'string' ? reason : 'LOGIN_WINDOW_CANCELLED';
      err.cancelled = true;
      this._settleReject(err);
    }
    this.close();
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._clearTimers();
    this._closeServer();
    this._unbindIpc();
    this._destroyWindow();
    this._wipeEphemeralSecrets();
    if (!this._settled) {
      const err = new Error('Sign-in window closed');
      err.code = 'LOGIN_WINDOW_CLOSED';
      err.cancelled = true;
      this._settleReject(err);
    }
    if (!this._disposed) {
      this._disposed = true;
      if (this.onDispose) {
        try { this.onDispose(); } catch (_) {}
      }
    }
  }

  dispose() {
    this.close();
  }

  async _startFlow(shellApi) {
    this._createCompanionWindow();
    this._emitPhase('opening_browser', {
      providerPhase: 'OPENING',
      busy: true
    });

    const port = await this._startLoopbackServer();
    if (this._settled || this._closed || this._disposed) {
      this._closeServer();
      return;
    }

    this._redirectUri = `http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`;
    this._codeVerifier = createCodeVerifier();
    const codeChallenge = createCodeChallenge(this._codeVerifier);
    this._expectedState = createOAuthState();

    this._authUrl = createAuthorizationUrl({
      redirectUri: this._redirectUri,
      state: this._expectedState,
      codeChallenge,
      clientId: this.clientId
    });

    if (!this._authUrl.startsWith(`${OAUTH_AUTH_URL}?`)) {
      const err = new Error('Refusing to open unexpected OAuth authorization URL');
      err.code = 'INVALID_AUTH_URL';
      throw err;
    }

    this._armTimeout();

    try {
      await Promise.resolve(shellApi.openExternal(this._authUrl));
    } catch (openErr) {
      const err = new Error(sanitizeOAuthSecretText(
        `Failed to open your default browser: ${openErr && openErr.message ? openErr.message : 'unknown error'}`,
        [this._expectedState, this._codeVerifier, this.clientSecret]
      ));
      err.code = isNetworkFailureError(openErr) ? 'NETWORK_BLOCKED' : 'OPEN_BROWSER_FAILED';
      if (isNetworkFailureError(openErr)) err.unreachable = true;
      throw err;
    }

    if (this._settled || this._closed || this._disposed) return;
    this._emitPhase('waiting_for_authorization', {
      providerPhase: 'WAITING_FOR_USER',
      busy: true
    });
  }

  _startLoopbackServer() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handleCallbackRequest(req, res);
      });
      this._server = server;
      server.on('error', (err) => {
        if (!this._settled) {
          const wrap = new Error('Failed to start local OAuth callback listener');
          wrap.code = err && err.code ? err.code : 'LOOPBACK_SERVER_ERROR';
          reject(wrap);
        }
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr !== 'object' || !Number.isInteger(addr.port) || addr.port <= 0) {
          const err = new Error('Loopback callback server did not bind a valid port');
          err.code = 'LOOPBACK_SERVER_ERROR';
          reject(err);
          return;
        }
        resolve(addr.port);
      });
    });
  }

  _handleCallbackRequest(req, res) {
    if (this._settled || this._closed || this._disposed) {
      sendPlainResponse(res, 409, 'Authorization flow is no longer active.');
      return;
    }
    if (this._callbackConsumed) {
      sendPlainResponse(res, 409, 'Authorization callback has already been used.');
      return;
    }
    if (req.method !== 'GET') {
      sendPlainResponse(res, 405, 'Method Not Allowed');
      return;
    }

    const addr = this._server && this._server.address();
    const expectedPort = addr && typeof addr === 'object' ? addr.port : null;
    const hostHeader = req.headers && req.headers.host;
    if (!expectedPort || typeof hostHeader !== 'string' || hostHeader !== `127.0.0.1:${expectedPort}`) {
      sendPlainResponse(res, 403, 'Forbidden');
      return;
    }

    const parsed = parseStrictCallbackRequest(req.url);
    if (!parsed.ok) {
      sendPlainResponse(res, parsed.status, parsed.status === 404 ? 'Not Found' : 'Bad Request');
      return;
    }

    const { params } = parsed;
    if (!params.state || !safeEqualUtf8(params.state, this._expectedState)) {
      sendPlainResponse(res, 400, 'Invalid authorization state.');
      return;
    }

    if (params.code && params.error) {
      sendPlainResponse(res, 400, 'Conflicting authorization parameters.');
      return;
    }

    if (params.error) {
      this._callbackConsumed = true;
      this._clearTimers();
      const isDenied = params.error === 'access_denied';
      sendCallbackHtml(
        res,
        200,
        isDenied ? 'Sign-in cancelled' : 'Authorization failed',
        'You may close this browser tab and return to Eclipse.'
      );
      this._closeServer();
      if (isDenied) {
        const cancelErr = new Error('Google authorization was cancelled.');
        cancelErr.code = 'LOGIN_WINDOW_CANCELLED';
        cancelErr.cancelled = true;
        this._failFlow(cancelErr, true);
      } else {
        const oauthErr = new Error(sanitizeOAuthSecretText(
          `Google authorization failed: ${params.error}`,
          [this._expectedState, this._codeVerifier, this.clientSecret]
        ));
        oauthErr.code = 'OAUTH_CALLBACK_ERROR';
        this._failFlow(oauthErr);
      }
      return;
    }

    if (!params.code || !params.code.trim()) {
      sendPlainResponse(res, 400, 'Missing authorization code.');
      return;
    }

    // Valid single-use callback accepted.
    this._callbackConsumed = true;
    this._clearTimers();
    const authCode = params.code.trim();
    const redirectUri = this._redirectUri;
    const codeVerifier = this._codeVerifier;
    this._expectedState = null;

    sendCallbackHtml(
      res,
      200,
      'Authorization received',
      'Return to Eclipse to finish connecting your YouTube Music account. You may close this tab.'
    );
    this._closeServer();

    this._emitPhase('callback_received', {
      providerPhase: 'VERIFYING',
      busy: true
    });

    this._finishAfterCallback({ authCode, redirectUri, codeVerifier }).catch((err) => {
      this._failFlow(err);
    });
  }

  async _finishAfterCallback({ authCode, redirectUri, codeVerifier }) {
    if (this._settled || this._closed || this._disposed) return;

    this._emitPhase('exchanging_token', {
      providerPhase: 'VERIFYING',
      busy: true
    });

    const tokenData = await Promise.resolve(this.exchangeCode({
      code: authCode,
      redirectUri,
      codeVerifier,
      clientId: this.clientId,
      clientSecret: this.clientSecret
    }));

    this._codeVerifier = null;

    if (this._settled || this._closed || this._disposed) return;

    if (!tokenData || typeof tokenData.access_token !== 'string' || !tokenData.access_token.trim()) {
      const err = new Error('Google token exchange did not return an access token.');
      err.code = 'OAUTH_TOKEN_MISSING';
      throw err;
    }

    const expiresInSec = Number(tokenData.expires_in);
    const tokens = {
      accessToken: tokenData.access_token.trim(),
      refreshToken: typeof tokenData.refresh_token === 'string' && tokenData.refresh_token.trim()
        ? tokenData.refresh_token.trim()
        : null,
      expiresAt: Date.now() + ((Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 3600) * 1000),
      scope: typeof tokenData.scope === 'string' && tokenData.scope.trim()
        ? tokenData.scope.trim()
        : GOOGLE_SCOPES.join(' '),
      tokenType: typeof tokenData.token_type === 'string' && tokenData.token_type.trim()
        ? tokenData.token_type.trim()
        : 'Bearer'
    };

    // Standalone mode: if caller supplied verifyIdentity/persistSession, execute them here.
    if (this.verifyIdentity || this.persistSession) {
      let account = null;
      if (this.verifyIdentity) {
        this._emitPhase('verifying_account', {
          providerPhase: 'VERIFYING',
          busy: true
        });
        account = await Promise.resolve(this.verifyIdentity(tokens));
        if (this._settled || this._closed || this._disposed) return;
      }
      let persisted = false;
      if (this.persistSession) {
        this._emitPhase('persisting', {
          providerPhase: 'VERIFYING',
          busy: true
        });
        const persistRes = await Promise.resolve(this.persistSession({ tokens, account }));
        persisted = Boolean(persistRes === true || (persistRes && persistRes.persisted === true));
        if (!persisted) {
          const err = new Error('Failed to persist encrypted Google OAuth session.');
          err.code = 'ACCOUNT_PERSISTENCE_FAILED';
          throw err;
        }
        if (this._settled || this._closed || this._disposed) return;
      }
      this._settleResolve({
        provider: 'youtube',
        authMode: 'google_oauth_desktop',
        account,
        persisted,
        capabilities: YTM_OAUTH_CAPABILITIES,
        limitations: [...YTM_OAUTH_LIMITATIONS]
      });
      return;
    }

    // ProviderAuthService mode: return in-process token bundle to youtubeAdapter.verifyAndPersist().
    this._settleResolve({
      provider: 'youtube',
      authMode: 'google_oauth_desktop',
      tokens,
      capabilities: YTM_OAUTH_CAPABILITIES,
      limitations: [...YTM_OAUTH_LIMITATIONS]
    });
  }

  _failFlow(err, isCancel = false) {
    if (this._settled) return;
    this._clearTimers();
    this._closeServer();
    this._wipeEphemeralSecrets();

    const safeMessage = sanitizeOAuthSecretText(
      err && err.message ? err.message : 'Google sign-in failed.',
      [this.clientSecret]
    );
    const errorCode = err && typeof err.code === 'string'
      ? err.code
      : (isCancel ? 'LOGIN_WINDOW_CANCELLED' : 'AUTH_FAILED');
    const diagnosticCategory = classifyDiagnosticCategory(err);
    const isNetworkBlocked = diagnosticCategory === 'NETWORK_BLOCKED';

    const outErr = err instanceof Error ? err : new Error(safeMessage);
    outErr.message = safeMessage;
    outErr.code = errorCode;
    if (isCancel || err?.cancelled) outErr.cancelled = true;
    if (isNetworkBlocked) outErr.unreachable = true;

    const terminalPhase = isCancel || outErr.cancelled
      ? 'CANCELLED'
      : (isNetworkBlocked ? 'NETWORK_BLOCKED' : 'FAILED');

    this._emitPhase(terminalPhase, {
      providerPhase: terminalPhase,
      busy: false,
      connected: false,
      cancelled: terminalPhase === 'CANCELLED',
      failed: terminalPhase === 'FAILED' || terminalPhase === 'NETWORK_BLOCKED',
      canRetry: true,
      errorMessage: safeMessage,
      errorCode,
      diagnosticCategory
    });

    this._settleReject(outErr);
  }

  _handleRetry() {
    if (this._disposed || this._closed) return;
    const now = Date.now();
    if (now - this._lastRetryAt < DEFAULT_RETRY_COOLDOWN_MS) return;
    this._lastRetryAt = now;

    if (this._phase === 'waiting_for_authorization' && this._authUrl) {
      const shellApi = this._resolveShell();
      if (shellApi && typeof shellApi.openExternal === 'function') {
        Promise.resolve(shellApi.openExternal(this._authUrl)).catch(() => {});
      }
      return;
    }

    if (this.onRetry) {
      try { this.onRetry(); } catch (_) {}
    }
  }

  _armTimeout() {
    this._clearTimers();
    this._timeoutTimer = setTimeout(() => {
      this._timeoutTimer = null;
      if (this._settled || this._closed || this._disposed) return;
      const err = new Error('Google authorization timed out. Please try again.');
      err.code = 'OAUTH_TIMEOUT';
      this._failFlow(err);
    }, this.timeoutMs);
    if (typeof this._timeoutTimer.unref === 'function') {
      this._timeoutTimer.unref();
    }
  }

  _clearTimers() {
    if (this._timeoutTimer) {
      clearTimeout(this._timeoutTimer);
      this._timeoutTimer = null;
    }
    if (this._closeDelayTimer) {
      clearTimeout(this._closeDelayTimer);
      this._closeDelayTimer = null;
    }
  }

  _closeServer() {
    const server = this._server;
    this._server = null;
    if (!server) return;
    try {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    } catch (_) {}
    try {
      server.close();
    } catch (_) {}
  }

  _wipeEphemeralSecrets() {
    this._expectedState = null;
    this._codeVerifier = null;
    this._authUrl = null;
    this._redirectUri = null;
  }

  _settleResolve(value) {
    if (this._settled) return;
    this._settled = true;
    const resolve = this._resolve;
    this._resolve = null;
    this._reject = null;
    if (resolve) resolve(value);
  }

  _settleReject(err) {
    if (this._settled) return;
    this._settled = true;
    const reject = this._reject;
    this._resolve = null;
    this._reject = null;
    if (reject) reject(err);
  }

  _emitPhase(phase, extra = {}) {
    this._phase = phase;
    const copy = YTM_OAUTH_PHASE_COPY[phase] || YTM_OAUTH_PHASE_COPY.opening_browser;
    const safeState = {
      ytmPhase: phase,
      statusText: typeof extra.statusText === 'string' && extra.statusText ? extra.statusText : copy.statusText,
      helperText: typeof extra.helperText === 'string' ? extra.helperText : copy.helperText,
      errorMessage: typeof extra.errorMessage === 'string' ? extra.errorMessage : '',
      errorCode: typeof extra.errorCode === 'string' ? extra.errorCode : null,
      diagnosticCategory: typeof extra.diagnosticCategory === 'string' ? extra.diagnosticCategory : null,
      canRetry: Boolean(extra.canRetry),
      busy: extra.busy !== undefined ? Boolean(extra.busy) : (!extra.connected && !extra.failed && !extra.cancelled),
      connected: Boolean(extra.connected),
      failed: Boolean(extra.failed),
      cancelled: Boolean(extra.cancelled),
      account: extra.account || null
    };

    this._sendToWindow(safeState);

    if (this.onPhase) {
      const providerPhase = extra.providerPhase || (
        phase === 'waiting_for_authorization' ? 'WAITING_FOR_USER'
          : phase === 'NETWORK_BLOCKED' ? 'NETWORK_BLOCKED'
            : phase === 'CONNECTED' ? 'CONNECTED'
              : phase === 'CANCELLED' ? 'CANCELLED'
                : phase === 'FAILED' ? 'FAILED'
                  : phase === 'opening_browser' ? 'OPENING'
                    : 'VERIFYING'
      );
      try {
        this.onPhase(providerPhase, {
          operationId: this.operationId,
          authMode: 'google_oauth_desktop',
          ytmPhase: phase,
          message: safeState.errorMessage || safeState.statusText,
          errorCode: safeState.errorCode,
          diagnosticCategory: safeState.diagnosticCategory
        });
      } catch (_) {}
    }
  }

  _createCompanionWindow() {
    if (this._disableCompanionWindow || this._window) return;
    const BrowserWindowClass = this._resolveBrowserWindowClass();
    if (!BrowserWindowClass) return;

    const ipcMainApi = this._resolveIpcMain();
    if (ipcMainApi && !this._ipcBound && typeof ipcMainApi.on === 'function') {
      ipcMainApi.on(OAUTH_IPC_CHANNELS.CANCEL, this._onIpcCancel);
      ipcMainApi.on(OAUTH_IPC_CHANNELS.CLOSE, this._onIpcClose);
      ipcMainApi.on(OAUTH_IPC_CHANNELS.RETRY, this._onIpcRetry);
      this._ipcBound = true;
    }

    const parentValid = Boolean(this.parentWindow && !this._isWinDestroyed(this.parentWindow));
    const win = new BrowserWindowClass({
      width: 460,
      height: 360,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      transparent: true,
      show: false,
      parent: parentValid ? this.parentWindow : undefined,
      modal: false,
      title: 'Connect YouTube Music',
      webPreferences: {
        preload: this.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        devTools: false,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false
      }
    });
    this._window = win;

    const wc = win.webContents;
    if (wc && typeof wc.setWindowOpenHandler === 'function') {
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    const allowedFileUrl = pathToFileURL(path.resolve(this.companionHtmlPath)).toString();
    if (wc && typeof wc.on === 'function') {
      wc.on('will-navigate', (event, navUrl) => {
        if (navUrl !== allowedFileUrl && event && typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
      });
    }
    if (typeof win.on === 'function') {
      win.on('closed', () => {
        this._window = null;
        if (!this._closed) {
          this.close();
        }
      });
      win.on('ready-to-show', () => {
        if (this._window && !this._isWinDestroyed(this._window) && typeof this._window.show === 'function') {
          this._window.show();
        }
      });
    }

    if (typeof win.loadFile === 'function') {
      Promise.resolve(win.loadFile(this.companionHtmlPath)).then(() => {
        this._sendToWindow({
          ytmPhase: this._phase,
          statusText: (YTM_OAUTH_PHASE_COPY[this._phase] || YTM_OAUTH_PHASE_COPY.opening_browser).statusText,
          helperText: (YTM_OAUTH_PHASE_COPY[this._phase] || YTM_OAUTH_PHASE_COPY.opening_browser).helperText,
          busy: this._phase !== 'CONNECTED' && this._phase !== 'FAILED' && this._phase !== 'CANCELLED'
        });
      }).catch(() => {});
    }
  }

  _sendToWindow(state) {
    if (!this._window || this._isWinDestroyed(this._window)) return;
    const wc = this._window.webContents;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
    if (typeof wc.send === 'function') {
      try { wc.send(OAUTH_IPC_CHANNELS.STATE, state); } catch (_) {}
    }
  }

  _isValidCompanionSender(event) {
    if (!event || !this._window || this._isWinDestroyed(this._window)) return false;
    const wc = this._window.webContents;
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return false;
    if (event.sender !== wc) return false;
    if (wc.mainFrame && event.senderFrame !== wc.mainFrame) return false;
    return true;
  }

  _unbindIpc() {
    if (!this._ipcBound) return;
    this._ipcBound = false;
    const ipcMainApi = this._resolveIpcMain();
    if (ipcMainApi && typeof ipcMainApi.removeListener === 'function') {
      try { ipcMainApi.removeListener(OAUTH_IPC_CHANNELS.CANCEL, this._onIpcCancel); } catch (_) {}
      try { ipcMainApi.removeListener(OAUTH_IPC_CHANNELS.CLOSE, this._onIpcClose); } catch (_) {}
      try { ipcMainApi.removeListener(OAUTH_IPC_CHANNELS.RETRY, this._onIpcRetry); } catch (_) {}
    }
  }

  _destroyWindow() {
    const win = this._window;
    this._window = null;
    if (!win || this._isWinDestroyed(win)) return;
    try {
      if (typeof win.destroy === 'function') {
        win.destroy();
      } else if (typeof win.close === 'function') {
        win.close();
      }
    } catch (_) {}
  }

  _isWinDestroyed(win) {
    return Boolean(!win || (typeof win.isDestroyed === 'function' && win.isDestroyed()));
  }

  _resolveElectron() {
    try {
      return require('electron');
    } catch (_) {
      return null;
    }
  }

  _resolveShell() {
    if (this._shell !== null) return this._shell;
    const electron = this._resolveElectron();
    return electron && electron.shell ? electron.shell : null;
  }

  _resolveIpcMain() {
    if (this._ipcMain !== null) return this._ipcMain;
    const electron = this._resolveElectron();
    return electron && electron.ipcMain ? electron.ipcMain : null;
  }

  _resolveBrowserWindowClass() {
    if (this._BrowserWindowClass !== undefined) return this._BrowserWindowClass;
    const electron = this._resolveElectron();
    return electron && electron.BrowserWindow ? electron.BrowserWindow : null;
  }
}

module.exports = {
  YtmOAuthDesktop,
  OAUTH_CALLBACK_PATH,
  OAUTH_IPC_CHANNELS,
  YTM_OAUTH_PHASE_COPY,
  ALLOWED_QUERY_KEYS,
  parseStrictCallbackRequest,
  readGoogleOAuthVault,
  writeGoogleOAuthVault,
  removeGoogleOAuthVault
};
