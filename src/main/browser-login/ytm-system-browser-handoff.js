// src/main/browser-login/ytm-system-browser-handoff.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/ytm-system-browser-handoff.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { BrowserLoginFailure } = require('./browser-login-errors');
const { DEFAULT_TRUSTED_CHROME_EXTENSION_ID } = require('./browser-login-targets');
const { extractYoutubeCredentials } = require('./session-login-window');

const GOOGLE_YTM_SIGNIN_URL = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F';
const DEFAULT_LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_TIMEOUT_MS = 300000;
const DEFAULT_BRIDGE_HINT_DELAY_MS = 12000;
const DEFAULT_CONNECTED_CLOSE_DELAY_MS = 700;
const MAX_BODY_BYTES = 64 * 1024;
const RATE_LIMIT_MAX_REQUESTS = 5;
const UNAUTH_RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_WINDOW_MS = 60000;
const NONCE_HEX_REGEX = /^[0-9a-f]{64}$/i;
const FORBIDDEN_CALLBACK_FIELDS = Object.freeze(['callback', 'callbackUrl', 'redirectUrl', 'redirectUri', 'returnUrl', 'url']);
const FORBIDDEN_QUERY_PARAMS = Object.freeze(['nonce', 'token', 'cookie', 'cookies', 'callback', 'redirect', 'url']);

const COMPANION_HTML_PATH = path.resolve(__dirname, '..', '..', 'renderer', 'ytm-handoff-companion.html');
const COMPANION_PRELOAD_PATH = path.resolve(__dirname, 'ytm-handoff-preload.js');

const COMPANION_IPC_CHANNELS = Object.freeze({
  CANCEL: 'ytm-handoff:cancel',
  RETRY: 'ytm-handoff:retry',
  CLOSE: 'ytm-handoff:close',
  OPEN_EXTENSION_FOLDER: 'ytm-handoff:open-extension-folder',
  STATE: 'ytm-handoff:state'
});

const STATUS_MESSAGES = Object.freeze({
  opening_browser: 'Opening browser...',
  waiting_google_signin: 'Waiting for Google sign-in...',
  waiting_bridge: 'Waiting for Eclipse Connect...',
  verifying: 'Verifying YouTube Music session...',
  connected: 'Connected',
  bridge_missing: 'Browser bridge not available',
  cancelled: 'Sign-in cancelled',
  failed: 'Google sign-in could not be completed',
  browser_launch_failed: 'Google sign-in could not be completed'
});

const DIAGNOSTIC_CATEGORIES = Object.freeze({
  GOOGLE_POLICY_REJECTED: 'GOOGLE_POLICY_REJECTED',
  NETWORK_ERROR: 'NETWORK_ERROR',
  SESSION_CAPTURE_ERROR: 'SESSION_CAPTURE_ERROR',
  YTM_VERIFICATION_ERROR: 'YTM_VERIFICATION_ERROR',
  VAULT_RECOVERY: 'VAULT_RECOVERY',
  BROWSER_LAUNCH_FAILED: 'BROWSER_LAUNCH_FAILED'
});

const HANDOFF_INLINE_SCRIPT = [
  "(function () {",
  "  'use strict';",
  "  var hash = window.location.hash ? window.location.hash.slice(1) : '';",
  "  var params = new URLSearchParams(hash);",
  "  var portRaw = params.get('port') || '';",
  "  var nonceRaw = params.get('nonce') || '';",
  "  var portEl = document.getElementById('handoff-port');",
  "  var nonceEl = document.getElementById('handoff-nonce');",
  "  var statusEl = document.getElementById('handoff-status');",
  "  var validPort = /^[0-9]{4,5}$/.test(portRaw) && Number(portRaw) > 1024 && Number(portRaw) <= 65535;",
  "  var validNonce = /^[0-9a-f]{64}$/i.test(nonceRaw);",
  "  if (portEl) portEl.textContent = validPort ? portRaw : 'Unavailable';",
  "  if (nonceEl) nonceEl.textContent = validNonce ? nonceRaw : 'Open this page from Eclipse';",
  "  if (statusEl) {",
  "    statusEl.textContent = (validPort && validNonce)",
  "      ? 'Ready to pair with Eclipse Connect.'",
  "      : 'Missing active pairing details. Restart sign-in from Eclipse.';",
  "  }",
  "}());"
].join('\n');

const HANDOFF_SCRIPT_HASH = crypto.createHash('sha256').update(HANDOFF_INLINE_SCRIPT, 'utf8').digest('base64');

const HANDOFF_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  `script-src 'sha256-${HANDOFF_SCRIPT_HASH}'`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ');

const HANDOFF_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="referrer" content="no-referrer">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Eclipse — Connect YouTube Music</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: radial-gradient(circle at 18% 12%, rgba(208, 188, 255, 0.14), transparent 44%),
                  radial-gradient(circle at 82% 88%, rgba(255, 77, 109, 0.12), transparent 46%),
                  #0c0e16;
      color: #f2eff7;
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: min(520px, 100%);
      background: rgba(14, 16, 24, 0.94);
      border: 1px solid rgba(255, 255, 255, 0.10);
      border-radius: 26px;
      padding: 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
      backdrop-filter: blur(22px) saturate(1.2);
      -webkit-backdrop-filter: blur(22px) saturate(1.2);
    }
    .eyebrow {
      font-size: 11px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: #d0bcff;
      margin-bottom: 8px;
    }
    h1 {
      margin: 0 0 8px 0;
      font-size: 22px;
      font-weight: 600;
      letter-spacing: -0.02em;
    }
    p {
      margin: 0 0 18px 0;
      font-size: 14px;
      line-height: 1.5;
      color: rgba(230, 225, 229, 0.72);
    }
    .steps {
      margin: 0 0 18px 0;
      padding: 14px 16px;
      border-radius: 16px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.08);
      font-size: 13px;
      line-height: 1.55;
      color: #f2eff7;
    }
    .steps div + div { margin-top: 8px; }
    .cta {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 44px;
      border-radius: 999px;
      background: #d0bcff;
      color: #1c1330;
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      margin-bottom: 18px;
    }
    .cta:hover { background: #dfd2ff; }
    .meta {
      border-radius: 16px;
      background: rgba(10, 12, 18, 0.88);
      border: 1px solid rgba(255, 255, 255, 0.08);
      padding: 14px 16px;
    }
    .meta-row {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .meta-row + .meta-row { margin-top: 12px; }
    .label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: rgba(230, 225, 229, 0.56);
    }
    .value {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      color: #f2eff7;
      word-break: break-all;
      user-select: all;
    }
    .status {
      margin-top: 14px;
      font-size: 12px;
      color: rgba(230, 225, 229, 0.68);
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="eyebrow">Eclipse System Browser Handoff</div>
    <h1>Connect YouTube Music</h1>
    <p>Sign in with your regular browser so Google sees a supported browser with full security controls. Eclipse never embeds or automates Google sign-in.</p>
    <div class="steps">
      <div><strong>1.</strong> Open Google Sign-In below and finish signing in to YouTube Music.</div>
      <div><strong>2.</strong> Click the <strong>Eclipse Connect</strong> extension icon in your browser toolbar to finish pairing.</div>
    </div>
    <a class="cta" href="${GOOGLE_YTM_SIGNIN_URL}" target="_blank" rel="noopener noreferrer">Open Google Sign-In</a>
    <section class="meta" aria-label="Active local pairing details">
      <div class="meta-row">
        <span class="label">Loopback Port</span>
        <code id="handoff-port" class="value">Loading...</code>
      </div>
      <div class="meta-row">
        <span class="label">One-Time Nonce</span>
        <code id="handoff-nonce" class="value">Loading...</code>
      </div>
    </section>
    <div id="handoff-status" class="status" aria-live="polite">Checking active pairing details...</div>
  </main>
  <script>${HANDOFF_INLINE_SCRIPT}</script>
</body>
</html>`;

function resolveExtensionFolderPath(options = {}) {
  if (typeof options.extensionFolderPath === 'string' && options.extensionFolderPath.trim()) {
    return options.extensionFolderPath.trim();
  }
  const resourcesPath = typeof options.resourcesPath === 'string'
    ? options.resourcesPath
    : (typeof process.resourcesPath === 'string' ? process.resourcesPath : '');
  const isPackaged = Boolean(options.isPackaged);
  if (isPackaged && resourcesPath) {
    const packagedDir = path.join(resourcesPath, 'extension');
    if (fs.existsSync(packagedDir)) return packagedDir;
  }
  const devDir = path.resolve(__dirname, '..', '..', 'extensions', 'eclipse-connect');
  if (fs.existsSync(devDir)) return devDir;
  if (resourcesPath) {
    const fallbackPackagedDir = path.join(resourcesPath, 'extension');
    if (fs.existsSync(fallbackPackagedDir)) return fallbackPackagedDir;
  }
  return devDir;
}

function createHandoffError(reason, code, message, extra = {}) {
  const err = new Error(message || code || reason);
  err.reason = reason;
  err.code = code || reason;
  if (extra.cancelled) err.cancelled = true;
  if (extra.unreachable) err.unreachable = true;
  if (extra.diagnosticCategory) err.diagnosticCategory = extra.diagnosticCategory;
  if (extra.diagnostics) err.diagnostics = extra.diagnostics;
  return err;
}

function buildDiagnostics({ diagnosticCategory = null, ytmPhase = 'opening_browser', bridgeDetected = false } = {}) {
  const safeCategory = (typeof diagnosticCategory === 'string' && Object.prototype.hasOwnProperty.call(DIAGNOSTIC_CATEGORIES, diagnosticCategory))
    ? diagnosticCategory
    : null;
  const versions = (process && process.versions && typeof process.versions === 'object') ? process.versions : {};
  return {
    diagnosticCategory: safeCategory,
    ytmPhase: typeof ytmPhase === 'string' ? ytmPhase : 'opening_browser',
    bridgeDetected: Boolean(bridgeDetected),
    browserType: 'system_default',
    electronVersion: typeof versions.electron === 'string' ? versions.electron : '',
    chromiumVersion: typeof versions.chrome === 'string' ? versions.chrome : '',
    os: `${os.platform()} ${os.release()}`
  };
}

function constantTimeHexEqual(expectedHex, providedHex) {
  if (typeof expectedHex !== 'string' || typeof providedHex !== 'string') return false;
  if (!NONCE_HEX_REGEX.test(expectedHex) || !NONCE_HEX_REGEX.test(providedHex)) return false;
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(providedHex.toLowerCase(), 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

function deduplicateCookieList(rawCookies) {
  const seen = new Set();
  const out = [];
  for (const c of rawCookies) {
    if (!c || typeof c !== 'object' || typeof c.name !== 'string' || typeof c.value !== 'string') continue;
    const dom = typeof c.domain === 'string' ? c.domain.trim().toLowerCase() : '';
    const p = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
    const key = `${c.name.trim()}\0${dom}\0${p}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function filterNonExpiredCookies(rawCookies, nowSeconds) {
  const out = [];
  for (const c of rawCookies) {
    if (!c || typeof c !== 'object') continue;
    const rawExp = c.expirationDate !== undefined ? c.expirationDate : c.expiry;
    if (rawExp !== undefined && rawExp !== null && rawExp !== 0) {
      const exp = Number(rawExp);
      if (!Number.isFinite(exp) || exp <= nowSeconds) continue;
    }
    out.push(c);
  }
  return out;
}

function sanitizeDiagnosticText(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/(?:OAuth|Bearer)\s+\S+/gi, '[REDACTED]')
    .replace(/SAPISID(?:1P|3P)?HASH\s+\S+/gi, '[REDACTED]')
    .replace(/(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|__Secure-1PSID|__Secure-3PSID|__Secure-1PSIDTS|__Secure-3PSIDTS|SID|HSID|SSID|APISID|LOGIN_INFO|sp_dc|oauth_token|oauth_refresh_token|access_token|refresh_token|client_secret|nonce)=[^;\s&]+/gi, '[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\b[0-9a-f]{32,}\b/gi, '[REDACTED_KEY]')
    .trim();
  return cleaned.length > 300 ? `${cleaned.slice(0, 297)}...` : cleaned;
}

function isAllowedLoopbackHostHeader(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const clean = hostHeader.trim().toLowerCase();
  return clean === `${DEFAULT_LOOPBACK_HOST}:${port}`;
}

function readJsonBodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers && req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        reject(createHandoffError(BrowserLoginFailure.INVALID_DATA, 'PAYLOAD_TOO_LARGE', 'Request body exceeds maximum size'));
        return;
      }
    }

    let total = 0;
    let settled = false;
    const chunks = [];

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        try { req.pause(); } catch (_) {}
        fail(createHandoffError(BrowserLoginFailure.INVALID_DATA, 'PAYLOAD_TOO_LARGE', 'Request body exceeds maximum size'));
        return;
      }
      chunks.push(buf);
    });

    req.on('error', () => {
      fail(createHandoffError(BrowserLoginFailure.INVALID_DATA, 'INVALID_BODY', 'Failed to read request body'));
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const rawText = Buffer.concat(chunks).toString('utf8').trim();
      if (!rawText) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(rawText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(createHandoffError(BrowserLoginFailure.INVALID_DATA, 'INVALID_JSON', 'Request body must be a JSON object'));
          return;
        }
        resolve(parsed);
      } catch (_) {
        reject(createHandoffError(BrowserLoginFailure.INVALID_DATA, 'INVALID_JSON', 'Malformed JSON body'));
      }
    });
  });
}

class YtmSystemBrowserHandoff {
  constructor(options = {}) {
    this.provider = 'youtube';
    this.operationId = typeof options.operationId === 'string' && options.operationId.trim()
      ? options.operationId.trim()
      : `youtube_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
    this.parentWindow = options.parentWindow || null;
    this.onPhase = typeof options.onPhase === 'function' ? options.onPhase : null;
    this.onDispose = typeof options.onDispose === 'function' ? options.onDispose : null;
    this.trustedExtensionId = typeof options.trustedExtensionId === 'string' && /^[a-p]{32}$/.test(options.trustedExtensionId)
      ? options.trustedExtensionId
      : DEFAULT_TRUSTED_CHROME_EXTENSION_ID;
    this.trustedOrigin = `chrome-extension://${this.trustedExtensionId}`;

    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.bridgeHintDelayMs = Number.isFinite(options.bridgeHintDelayMs) && options.bridgeHintDelayMs >= 0
      ? options.bridgeHintDelayMs
      : DEFAULT_BRIDGE_HINT_DELAY_MS;
    this.maxBodyBytes = Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? Math.min(options.maxBodyBytes, MAX_BODY_BYTES)
      : MAX_BODY_BYTES;
    this.rateLimitMax = Number.isFinite(options.rateLimitMax) && options.rateLimitMax > 0
      ? Math.min(options.rateLimitMax, RATE_LIMIT_MAX_REQUESTS)
      : RATE_LIMIT_MAX_REQUESTS;
    this.rateLimitWindowMs = Number.isFinite(options.rateLimitWindowMs) && options.rateLimitWindowMs > 0
      ? options.rateLimitWindowMs
      : RATE_LIMIT_WINDOW_MS;

    this.companionHtmlPath = typeof options.companionHtmlPath === 'string' && options.companionHtmlPath
      ? options.companionHtmlPath
      : COMPANION_HTML_PATH;
    this.companionPreloadPath = typeof options.companionPreloadPath === 'string' && options.companionPreloadPath
      ? options.companionPreloadPath
      : COMPANION_PRELOAD_PATH;
    this.extensionFolderPath = resolveExtensionFolderPath(options);

    // Dependency injection hooks for offline deterministic unit testing.
    const electronFallback = () => require('electron');
    this._BrowserWindowClass = options.BrowserWindowClass !== undefined ? options.BrowserWindowClass : null;
    this._shellApi = options.shell !== undefined ? options.shell : null;
    this._ipcMainApi = options.ipcMain !== undefined ? options.ipcMain : null;
    this._getElectron = () => electronFallback();
    this._nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this._setTimeout = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    this._clearTimeout = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;

    this._server = null;
    this._port = 0;
    this._activeNonce = null;
    this._nonceExpiresAt = 0;
    this._nonceConsumed = false;
    this._rateHits = { hello: [], pair: [], unauth: [] };

    this._companionWindow = null;
    this._ipcListeners = [];
    this._boundCleanups = [];
    this._timeoutTimer = null;
    this._bridgeHintTimer = null;
    this._connectedTimer = null;

    this._generation = 0;
    this._ytmPhase = 'opening_browser';
    this._bridgeDetected = false;
    this._diagnostics = buildDiagnostics({ ytmPhase: 'opening_browser', bridgeDetected: false });
    this._lastCompanionState = null;

    this._opened = false;
    this._verifying = false;
    this._connected = false;
    this._captured = false;
    this._settled = false;
    this._closed = false;

    this._resolve = null;
    this._reject = null;
    this._activeIpcMain = null;
  }

  getPort() {
    return this._port;
  }

  getYtmPhase() {
    return this._ytmPhase;
  }

  isBridgeDetected() {
    return this._bridgeDetected;
  }

  getDiagnostics() {
    return { ...this._diagnostics };
  }

  open() {
    if (this._opened || this._closed) {
      return Promise.reject(new Error('YTM system browser handoff cannot be opened more than once'));
    }
    this._opened = true;
    const generation = ++this._generation;

    return new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;

      this._createCompanionWindow();
      this._setPhase('opening_browser', {
        helperText: 'Launching your default browser for Google sign-in.',
        busy: true,
        canRetry: false,
        showExtensionHelp: false
      });

      this._startAttempt(generation).catch((err) => {
        if (!this._isCurrentGeneration(generation) || this._settled || this._closed) return;
        this._rejectAndCleanup(err || createHandoffError(
          BrowserLoginFailure.SESSION_REJECTED,
          DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED,
          STATUS_MESSAGES.browser_launch_failed,
          { diagnosticCategory: DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED }
        ));
      });
    });
  }

  async _startAttempt(generation) {
    this._clearPairingTimers();
    this._resetNonce();

    if (!this._server) {
      await this._startLoopbackServer();
      if (!this._isCurrentGeneration(generation) || this._settled || this._closed) {
        this._stopLoopbackServer();
        return;
      }
    }

    this._timeoutTimer = this._setTimeout(() => {
      if (!this._isCurrentGeneration(generation) || this._settled || this._verifying || this._connected || this._closed) {
        return;
      }
      this._invalidateNonce();
      const diagnostics = this._setDiagnostics(DIAGNOSTIC_CATEGORIES.SESSION_CAPTURE_ERROR, 'failed');
      this._setPhase('failed', {
        helperText: 'The pairing session expired before Eclipse Connect responded.',
        errorMessage: 'The pairing session expired. Please try again.',
        canRetry: false,
        failed: true,
        showExtensionHelp: !this._bridgeDetected,
        diagnostics
      });
      this._rejectAndCleanup(createHandoffError(
        BrowserLoginFailure.PAIRING_EXPIRED,
        BrowserLoginFailure.PAIRING_EXPIRED,
        'Pairing session expired',
        { diagnosticCategory: DIAGNOSTIC_CATEGORIES.SESSION_CAPTURE_ERROR, diagnostics }
      ));
    }, this.timeoutMs);

    const handoffUrl = `http://${DEFAULT_LOOPBACK_HOST}:${this._port}/ytm-handoff#port=${this._port}&nonce=${this._activeNonce}`;
    const shellApi = this._getShellApi();
    if (!shellApi || typeof shellApi.openExternal !== 'function') {
      const diagnostics = this._setDiagnostics(DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED, 'browser_launch_failed');
      this._setPhase('browser_launch_failed', {
        helperText: 'Eclipse could not launch your system browser.',
        errorMessage: STATUS_MESSAGES.browser_launch_failed,
        failed: true,
        canRetry: false,
        showExtensionHelp: false,
        diagnostics
      });
      throw createHandoffError(
        DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED,
        DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED,
        STATUS_MESSAGES.browser_launch_failed,
        { diagnosticCategory: DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED, diagnostics }
      );
    }

    try {
      await Promise.resolve(shellApi.openExternal(handoffUrl));
    } catch (_) {
      const diagnostics = this._setDiagnostics(DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED, 'browser_launch_failed');
      this._setPhase('browser_launch_failed', {
        helperText: 'Check your default browser settings and try again.',
        errorMessage: STATUS_MESSAGES.browser_launch_failed,
        failed: true,
        canRetry: false,
        showExtensionHelp: false,
        diagnostics
      });
      throw createHandoffError(
        DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED,
        DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED,
        STATUS_MESSAGES.browser_launch_failed,
        { diagnosticCategory: DIAGNOSTIC_CATEGORIES.BROWSER_LAUNCH_FAILED, diagnostics }
      );
    }

    if (!this._isCurrentGeneration(generation) || this._settled || this._closed) {
      return;
    }

    this._setPhase('waiting_bridge', {
      helperText: 'Sign in with Google in your browser, then click Eclipse Connect.',
      busy: true,
      canRetry: true,
      showExtensionHelp: true
    });

    this._bridgeHintTimer = this._setTimeout(() => {
      if (!this._isCurrentGeneration(generation) || this._settled || this._verifying || this._connected || this._bridgeDetected || this._closed) {
        return;
      }
      this._setPhase('bridge_missing', {
        helperText: 'Load the Eclipse Connect extension in your browser, then click Connect on the handoff page.',
        busy: false,
        canRetry: true,
        showExtensionHelp: true
      });
    }, this.bridgeHintDelayMs);
  }

  retry() {
    if (this._closed || this._settled || this._verifying || this._connected || this._captured) return;
    const generation = ++this._generation;
    this._bridgeDetected = false;
    this._setPhase('opening_browser', {
      helperText: 'Opening a fresh handoff tab in your default browser.',
      busy: true,
      canRetry: false,
      showExtensionHelp: false
    });
    this._startAttempt(generation).catch((err) => {
      if (!this._isCurrentGeneration(generation) || this._settled || this._closed) return;
      this._rejectAndCleanup(err);
    });
  }

  setVerifying(text) {
    if (this._closed) return;
    this._verifying = true;
    this._clearPairingTimers();
    this._stopLoopbackServer();
    this._invalidateNonce();
    this._setPhase('verifying', {
      statusText: STATUS_MESSAGES.verifying,
      helperText: typeof text === 'string' && text.trim() ? text.trim() : 'Confirming your YouTube Music session securely.',
      busy: true,
      canRetry: false,
      showExtensionHelp: false
    }, 'VERIFYING');
  }

  setConnected(accountSummary = null, closeDelayMs = DEFAULT_CONNECTED_CLOSE_DELAY_MS) {
    if (this._closed) return Promise.resolve();
    this._verifying = false;
    this._connected = true;
    this._clearPairingTimers();
    this._stopLoopbackServer();
    this._invalidateNonce();

    const safeName = accountSummary && typeof accountSummary.displayName === 'string'
      ? accountSummary.displayName.trim()
      : '';

    this._setPhase('connected', {
      statusText: STATUS_MESSAGES.connected,
      helperText: safeName ? `Signed in as ${safeName}.` : 'Your YouTube Music account is ready.',
      connected: true,
      busy: false,
      canRetry: false,
      showExtensionHelp: false
    }, 'CONNECTED');

    const delay = Number.isFinite(closeDelayMs) && closeDelayMs >= 0
      ? closeDelayMs
      : DEFAULT_CONNECTED_CLOSE_DELAY_MS;

    if (this._connectedTimer) {
      this._clearTimeout(this._connectedTimer);
      this._connectedTimer = null;
    }

    return new Promise((resolve) => {
      this._connectedTimer = this._setTimeout(() => {
        this._connectedTimer = null;
        this.dispose();
        resolve();
      }, delay);
    });
  }

  setFailed(message, meta = {}) {
    if (this._closed) return;
    this._verifying = false;
    this._connected = false;
    this._clearPairingTimers();
    this._stopLoopbackServer();
    this._invalidateNonce();

    const category = (meta && typeof meta.diagnosticCategory === 'string')
      ? meta.diagnosticCategory
      : DIAGNOSTIC_CATEGORIES.YTM_VERIFICATION_ERROR;
    const diagnostics = this._setDiagnostics(category, 'failed');
    const rawMsg = typeof message === 'string' && message.trim()
      ? sanitizeDiagnosticText(message)
      : '';
    const safeMsg = rawMsg || STATUS_MESSAGES.failed;

    this._setPhase('failed', {
      statusText: STATUS_MESSAGES.failed,
      helperText: safeMsg,
      errorMessage: safeMsg,
      failed: true,
      busy: false,
      canRetry: false,
      showExtensionHelp: false,
      diagnostics
    }, 'FAILED');
  }

  cancel(reason = 'LOGIN_WINDOW_CANCELLED') {
    if (this._closed) return;
    if (this._connected || this._verifying) {
      this.dispose();
      return;
    }
    this._generation += 1;
    this._setPhase('cancelled', {
      statusText: STATUS_MESSAGES.cancelled,
      helperText: 'You can start connecting again at any time.',
      cancelled: true,
      busy: false,
      canRetry: false,
      showExtensionHelp: false
    }, 'CANCELLED');

    if (!this._settled) {
      this._rejectAndCleanup(createHandoffError(
        BrowserLoginFailure.PAIRING_CANCELLED,
        reason,
        STATUS_MESSAGES.cancelled,
        { cancelled: true }
      ));
      return;
    }
    this.dispose();
  }

  close() {
    if (this._closed) return;
    if (!this._settled) {
      this.cancel('LOGIN_WINDOW_CLOSED');
      return;
    }
    this.dispose();
  }

  dispose() {
    if (this._closed) return;
    this._closed = true;
    this._generation += 1;
    this._clearPairingTimers();
    if (this._connectedTimer) {
      this._clearTimeout(this._connectedTimer);
      this._connectedTimer = null;
    }
    this._invalidateNonce();
    this._stopLoopbackServer();
    this._unbindCompanionIpc();

    for (const cleanup of this._boundCleanups.splice(0)) {
      try { cleanup(); } catch (_) {}
    }

    const win = this._companionWindow;
    this._companionWindow = null;
    if (win && !this._isWinDestroyed(win)) {
      try { win.destroy(); } catch (_) {}
    }

    const reject = this._reject;
    const wasSettled = this._settled;
    this._settled = true;
    this._resolve = null;
    this._reject = null;
    this._activeIpcMain = null;

    if (!wasSettled && typeof reject === 'function') {
      reject(createHandoffError(
        BrowserLoginFailure.PAIRING_CANCELLED,
        'LOGIN_WINDOW_CLOSED',
        STATUS_MESSAGES.cancelled,
        { cancelled: true }
      ));
    }

    if (typeof this.onDispose === 'function') {
      try { this.onDispose(); } catch (_) {}
    }
  }

  _resetNonce() {
    this._activeNonce = crypto.randomBytes(32).toString('hex');
    this._nonceExpiresAt = this._nowFn() + this.timeoutMs;
    this._nonceConsumed = false;
    this._rateHits = { hello: [], pair: [], unauth: [] };
  }

  _invalidateNonce() {
    this._activeNonce = null;
    this._nonceExpiresAt = 0;
    this._nonceConsumed = true;
    this._rateHits = { hello: [], pair: [], unauth: [] };
  }

  _isNonceExpired() {
    return !this._nonceExpiresAt || this._nowFn() >= this._nonceExpiresAt;
  }

  _checkAndRecordRateLimit(bucket, maxRequests = this.rateLimitMax) {
    const key = (bucket === 'hello' || bucket === 'pair' || bucket === 'unauth') ? bucket : 'pair';
    if (!this._rateHits || typeof this._rateHits !== 'object' || Array.isArray(this._rateHits)) {
      this._rateHits = { hello: [], pair: [], unauth: [] };
    }
    const now = this._nowFn();
    const cutoff = now - this.rateLimitWindowMs;
    const recent = (this._rateHits[key] || []).filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      this._rateHits[key] = recent;
      return false;
    }
    recent.push(now);
    this._rateHits[key] = recent;
    return true;
  }

  _isCurrentGeneration(generation) {
    return this._generation === generation;
  }

  _startLoopbackServer() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch(() => {
          this._sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR' }, false);
        });
      });

      const onStartupError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };

      const onListening = () => {
        server.removeListener('error', onStartupError);
        const addr = server.address();
        this._server = server;
        this._port = addr && typeof addr === 'object' ? addr.port : 0;
        resolve(this._port);
      };

      server.once('error', onStartupError);
      server.once('listening', onListening);
      server.listen({ host: DEFAULT_LOOPBACK_HOST, port: 0 });
    });
  }

  _stopLoopbackServer() {
    const server = this._server;
    this._server = null;
    this._port = 0;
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

  async _handleRequest(req, res) {
    if (!isAllowedLoopbackHostHeader(req.headers && req.headers.host, this._port)) {
      this._sendJson(res, 403, { ok: false, error: 'HOST_REJECTED' }, false);
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${DEFAULT_LOOPBACK_HOST}:${this._port || 1}`);
    } catch (_) {
      this._sendJson(res, 400, { ok: false, error: 'INVALID_URL' }, false);
      return;
    }

    const method = String(req.method || '').toUpperCase();
    const pathname = parsedUrl.pathname;

    if (pathname === '/ytm-handoff' && method === 'GET') {
      for (const rawKey of parsedUrl.searchParams.keys()) {
        if (FORBIDDEN_QUERY_PARAMS.includes(String(rawKey).toLowerCase())) {
          this._sendJson(res, 400, { ok: false, error: 'FORBIDDEN_QUERY_PARAM' }, false);
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': HANDOFF_PAGE_CSP,
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(HANDOFF_PAGE_HTML);
      return;
    }

    const isApiRoute = pathname === '/api/extension/hello' || pathname === '/api/extension/pair';
    if (!isApiRoute) {
      this._sendJson(res, 404, { ok: false, error: 'NOT_FOUND' }, false);
      return;
    }

    const origin = req.headers && req.headers.origin;
    if (typeof origin !== 'string' || origin !== this.trustedOrigin) {
      this._sendJson(res, 403, { ok: false, error: 'ORIGIN_REJECTED' }, false);
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': this.trustedOrigin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Eclipse-Nonce',
        'Access-Control-Max-Age': '60',
        'Vary': 'Origin',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY'
      });
      res.end();
      return;
    }

    if (method !== 'POST') {
      this._sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, true);
      return;
    }

    if (this._closed || this._settled || this._verifying || this._connected || this._captured) {
      this._sendJson(res, 409, { ok: false, error: 'NO_ACTIVE_OPERATION' }, true);
      return;
    }

    if (this._isNonceExpired()) {
      this._sendJson(res, 410, { ok: false, error: 'PAIRING_EXPIRED' }, true);
      return;
    }

    if (this._nonceConsumed || !this._activeNonce) {
      this._sendJson(res, 409, { ok: false, error: 'PAIRING_REPLAYED' }, true);
      return;
    }

    const providedNonce = req.headers && req.headers['x-eclipse-nonce'];
    if (!constantTimeHexEqual(this._activeNonce, providedNonce)) {
      if (!this._checkAndRecordRateLimit('unauth', UNAUTH_RATE_LIMIT_MAX_REQUESTS)) {
        this._sendJson(res, 429, { ok: false, error: 'RATE_LIMITED' }, true);
        return;
      }
      this._sendJson(res, 403, { ok: false, error: 'INVALID_NONCE' }, true);
      return;
    }

    const routeBucket = pathname === '/api/extension/hello' ? 'hello' : 'pair';
    if (!this._checkAndRecordRateLimit(routeBucket, this.rateLimitMax)) {
      this._sendJson(res, 429, { ok: false, error: 'RATE_LIMITED' }, true);
      return;
    }

    let body;
    try {
      body = await readJsonBodyWithLimit(req, this.maxBodyBytes);
    } catch (err) {
      const status = err && err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      const code = err && err.code ? err.code : 'INVALID_BODY';
      this._sendJson(res, status, { ok: false, error: code }, true);
      return;
    }

    if (pathname === '/api/extension/hello') {
      if (body.provider !== undefined && body.provider !== 'youtube') {
        this._sendJson(res, 400, { ok: false, error: 'INVALID_PROVIDER' }, true);
        return;
      }
      if (this._bridgeHintTimer) {
        this._clearTimeout(this._bridgeHintTimer);
        this._bridgeHintTimer = null;
      }
      this._bridgeDetected = true;
      this._setPhase('waiting_google_signin', {
        statusText: STATUS_MESSAGES.waiting_google_signin,
        helperText: 'Finish signing in with Google in your browser, then click Connect in Eclipse Connect.',
        busy: true,
        canRetry: true,
        showExtensionHelp: false
      });
      this._sendJson(res, 200, { ok: true, status: 'waiting_google_signin' }, true);
      return;
    }

    // POST /api/extension/pair
    for (const forbidden of FORBIDDEN_CALLBACK_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(body, forbidden)) {
        this._sendJson(res, 400, { ok: false, error: 'UNEXPECTED_CALLBACK_FIELD' }, true);
        return;
      }
    }

    if (body.nonce !== undefined && !constantTimeHexEqual(providedNonce, body.nonce)) {
      this._sendJson(res, 403, { ok: false, error: 'INVALID_NONCE' }, true);
      return;
    }

    if (body.provider !== 'youtube') {
      this._sendJson(res, 400, { ok: false, error: 'INVALID_PROVIDER' }, true);
      return;
    }

    if (!Array.isArray(body.cookies) || body.cookies.length === 0) {
      this._sendJson(res, 400, { ok: false, error: 'INVALID_COOKIES' }, true);
      return;
    }

    // Re-check active state immediately after async body read to prevent race/replay.
    if (this._closed || this._settled || this._verifying || this._connected || this._captured) {
      this._sendJson(res, 409, { ok: false, error: 'NO_ACTIVE_OPERATION' }, true);
      return;
    }
    if (this._nonceConsumed || !this._activeNonce) {
      this._sendJson(res, 409, { ok: false, error: 'PAIRING_REPLAYED' }, true);
      return;
    }
    if (this._isNonceExpired()) {
      this._sendJson(res, 410, { ok: false, error: 'PAIRING_EXPIRED' }, true);
      return;
    }

    const nowSeconds = Math.floor(this._nowFn() / 1000);
    const deduped = deduplicateCookieList(filterNonExpiredCookies(body.cookies, nowSeconds));
    const extracted = extractYoutubeCredentials(deduped, { nowSeconds });
    if (!extracted || !Array.isArray(extracted.cookies) || extracted.cookies.length === 0) {
      this._sendJson(res, 400, { ok: false, error: 'INVALID_COOKIES' }, true);
      return;
    }

    // Atomically consume the single-use nonce and settle capture.
    this._nonceConsumed = true;
    this._activeNonce = null;
    this._captured = true;
    this._settled = true;
    this._bridgeDetected = true;
    this._clearPairingTimers();

    this._setPhase('verifying', {
      statusText: STATUS_MESSAGES.verifying,
      helperText: 'Confirming your YouTube Music session securely.',
      busy: true,
      canRetry: false,
      showExtensionHelp: false
    }, 'VERIFYING');

    const serverRef = this._server;
    const stopAfterFlush = () => {
      if (this._server === serverRef) {
        this._stopLoopbackServer();
      }
    };
    res.once('finish', stopAfterFlush);
    res.once('close', stopAfterFlush);
    if (serverRef) {
      try { serverRef.close(); } catch (_) {}
    }
    this._sendJson(res, 200, { ok: true }, true);

    const resolve = this._resolve;
    this._resolve = null;
    this._reject = null;
    if (typeof resolve === 'function') {
      resolve({ cookies: extracted.cookies });
    }
  }

  _sendJson(res, statusCode, payload, allowCors) {
    if (!res || res.writableEnded || res.headersSent) return;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY'
    };
    if (allowCors) {
      headers['Access-Control-Allow-Origin'] = this.trustedOrigin;
      headers['Vary'] = 'Origin';
    }
    if (statusCode === 413) {
      headers['Connection'] = 'close';
    }
    res.writeHead(statusCode, headers);
    res.end(JSON.stringify(payload));
  }

  _createCompanionWindow() {
    let BrowserWindowClass = this._BrowserWindowClass;
    let ipcMainApi = this._ipcMainApi;

    if (BrowserWindowClass === null) {
      try { BrowserWindowClass = this._getElectron().BrowserWindow || null; } catch (_) { BrowserWindowClass = null; }
    }
    if (ipcMainApi === null && this._BrowserWindowClass === null) {
      try { ipcMainApi = this._getElectron().ipcMain || null; } catch (_) { ipcMainApi = null; }
    }
    if (!BrowserWindowClass) return;

    const parent = this.parentWindow && !this._isWinDestroyed(this.parentWindow)
      ? this.parentWindow
      : undefined;

    const win = new BrowserWindowClass({
      width: 480,
      height: 360,
      minWidth: 420,
      minHeight: 320,
      show: true,
      frame: false,
      transparent: true,
      resizable: false,
      modal: Boolean(parent),
      parent,
      backgroundColor: '#00000000',
      hasShadow: true,
      autoHideMenuBar: true,
      title: 'Connect YouTube Music',
      webPreferences: {
        preload: this.companionPreloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        devTools: false
      }
    });
    this._companionWindow = win;
    this._activeIpcMain = ipcMainApi || null;

    const wc = win.webContents;
    if (wc) {
      if (typeof wc.setWindowOpenHandler === 'function') {
        wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      }
      this._on(wc, 'will-navigate', (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      });
      this._on(wc, 'did-finish-load', () => {
        if (this._lastCompanionState) {
          this._sendCompanionState(this._lastCompanionState);
        }
      });
    }

    this._on(win, 'closed', () => {
      if (this._closed) return;
      if (!this._settled) {
        this.cancel('LOGIN_WINDOW_CLOSED');
      } else {
        this.dispose();
      }
    });

    this._bindCompanionIpc(ipcMainApi);

    if (typeof win.loadFile === 'function') {
      Promise.resolve(win.loadFile(this.companionHtmlPath)).catch(() => {});
    } else if (typeof win.loadURL === 'function') {
      Promise.resolve(win.loadURL(pathToFileURL(path.resolve(this.companionHtmlPath)).href)).catch(() => {});
    }
  }

  _bindCompanionIpc(ipcMainApi) {
    if (!ipcMainApi || typeof ipcMainApi.on !== 'function') return;

    const register = (channel, handler) => {
      const wrapped = (event) => {
        if (!this._isCompanionIpcSender(event)) return;
        handler();
      };
      ipcMainApi.on(channel, wrapped);
      this._ipcListeners.push({ channel, handler: wrapped });
    };

    register(COMPANION_IPC_CHANNELS.CANCEL, () => this.cancel('LOGIN_WINDOW_CANCELLED'));
    register(COMPANION_IPC_CHANNELS.RETRY, () => this.retry());
    register(COMPANION_IPC_CHANNELS.CLOSE, () => this.close());
    register(COMPANION_IPC_CHANNELS.OPEN_EXTENSION_FOLDER, () => {
      const shellApi = this._getShellApi();
      if (!shellApi || typeof shellApi.openPath !== 'function') return;
      if (!this.extensionFolderPath || !fs.existsSync(this.extensionFolderPath)) return;
      Promise.resolve(shellApi.openPath(this.extensionFolderPath)).catch(() => {});
    });
  }

  _unbindCompanionIpc() {
    const ipcMainApi = this._activeIpcMain;
    if (!ipcMainApi || typeof ipcMainApi.removeListener !== 'function') {
      this._ipcListeners.length = 0;
      return;
    }
    for (const entry of this._ipcListeners.splice(0)) {
      try { ipcMainApi.removeListener(entry.channel, entry.handler); } catch (_) {}
    }
  }

  _isCompanionIpcSender(event) {
    const win = this._companionWindow;
    if (!win || this._isWinDestroyed(win) || !event) return false;
    const wc = win.webContents;
    if (!wc || event.sender !== wc) return false;
    if (!wc.mainFrame || event.senderFrame !== wc.mainFrame) return false;
    return true;
  }

  _getShellApi() {
    if (this._shellApi !== null) return this._shellApi;
    try { return this._getElectron().shell || null; } catch (_) { return null; }
  }

  _setDiagnostics(diagnosticCategory, ytmPhase) {
    this._diagnostics = buildDiagnostics({
      diagnosticCategory,
      ytmPhase: ytmPhase || this._ytmPhase,
      bridgeDetected: this._bridgeDetected
    });
    return { ...this._diagnostics };
  }

  _setPhase(ytmPhase, partial = {}, authPhase = 'WAITING_FOR_USER') {
    this._ytmPhase = ytmPhase;
    const diagnostics = partial.diagnostics
      ? { ...partial.diagnostics }
      : buildDiagnostics({
          diagnosticCategory: this._diagnostics ? this._diagnostics.diagnosticCategory : null,
          ytmPhase,
          bridgeDetected: this._bridgeDetected
        });
    this._diagnostics = diagnostics;

    const statusText = typeof partial.statusText === 'string' && partial.statusText
      ? partial.statusText
      : (STATUS_MESSAGES[ytmPhase] || STATUS_MESSAGES.opening_browser);

    const state = {
      ytmPhase,
      statusText,
      helperText: typeof partial.helperText === 'string' ? partial.helperText : '',
      errorMessage: typeof partial.errorMessage === 'string' ? partial.errorMessage : '',
      bridgeDetected: this._bridgeDetected,
      canRetry: Boolean(partial.canRetry),
      showExtensionHelp: Boolean(partial.showExtensionHelp),
      busy: Boolean(partial.busy),
      connected: Boolean(partial.connected),
      failed: Boolean(partial.failed),
      cancelled: Boolean(partial.cancelled),
      diagnostics
    };
    this._lastCompanionState = state;
    this._sendCompanionState(state);

    if (typeof this.onPhase === 'function') {
      try {
        this.onPhase(authPhase, {
          provider: this.provider,
          operationId: this.operationId,
          ytmPhase,
          bridgeDetected: this._bridgeDetected,
          message: statusText,
          diagnostics: { ...diagnostics }
        });
      } catch (_) {}
    }
  }

  _sendCompanionState(state) {
    const win = this._companionWindow;
    if (!win || this._isWinDestroyed(win)) return;
    const wc = win.webContents;
    if (wc && typeof wc.send === 'function') {
      try {
        wc.send(COMPANION_IPC_CHANNELS.STATE, state);
      } catch (_) {}
    }
  }

  _clearPairingTimers() {
    if (this._timeoutTimer) {
      this._clearTimeout(this._timeoutTimer);
      this._timeoutTimer = null;
    }
    if (this._bridgeHintTimer) {
      this._clearTimeout(this._bridgeHintTimer);
      this._bridgeHintTimer = null;
    }
  }

  _rejectAndCleanup(err) {
    if (this._settled) return;
    this._settled = true;
    const reject = this._reject;
    this._resolve = null;
    this._reject = null;
    this.dispose();
    if (typeof reject === 'function') {
      reject(err);
    }
  }

  _isWinDestroyed(win) {
    return Boolean(!win || (typeof win.isDestroyed === 'function' && win.isDestroyed()));
  }

  _on(emitter, event, handler) {
    if (!emitter || typeof emitter.on !== 'function') return;
    emitter.on(event, handler);
    this._boundCleanups.push(() => {
      if (typeof emitter.removeListener === 'function') {
        emitter.removeListener(event, handler);
      } else if (typeof emitter.off === 'function') {
        emitter.off(event, handler);
      }
    });
  }
}

module.exports = {
  YtmSystemBrowserHandoff,
  GOOGLE_YTM_SIGNIN_URL,
  HANDOFF_PAGE_CSP,
  COMPANION_IPC_CHANNELS,
  STATUS_MESSAGES,
  DIAGNOSTIC_CATEGORIES,
  MAX_BODY_BYTES,
  RATE_LIMIT_MAX_REQUESTS,
  UNAUTH_RATE_LIMIT_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
  DEFAULT_TIMEOUT_MS,
  resolveExtensionFolderPath,
  constantTimeHexEqual,
  isAllowedLoopbackHostHeader,
  sanitizeDiagnosticText
};
