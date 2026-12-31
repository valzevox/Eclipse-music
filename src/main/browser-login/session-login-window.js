// src/main/browser-login/session-login-window.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/session-login-window.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');
const { BrowserLoginFailure, BrowserLoginException } = require('./browser-login-errors');

const SLOW_MS = 20000;
const EMPTY_MS = 12000;
const DEFAULT_POLL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 300000;
const CONNECTED_CLOSE_DELAY_MS = 700;
const SOUNDCLOUD_MAX_REFRESH_WAITS = 5;

const SHELL_HTML_PATH = path.resolve(__dirname, '..', '..', 'renderer', 'session-login-shell.html');
const SHELL_PRELOAD_PATH = path.resolve(__dirname, 'session-login-shell-preload.js');

const IPC_CHANNELS = Object.freeze({
  CANCEL: 'session-login:cancel',
  RETRY: 'session-login:retry',
  CLOSE: 'session-login:close',
  SLOT_BOUNDS: 'session-login:slot-bounds',
  STATE: 'session-login:state'
});

const EMPTY_BODY_CHECK_SCRIPT =
  "(function(){var b=document.body;if(!b)return 'empty';return (b.innerText||'').trim()||b.querySelector('iframe,input,button')?'ok':'empty'})()";

const SP_DC_PATTERN = /^[A-Za-z0-9_\-]{20,1000}$/;
const SC_OAUTH_TOKEN_PATTERN = /^[A-Za-z0-9._\-]{16,4096}$/;
const SC_REFRESH_TOKEN_PATTERN = /^[^\s;,"]{16,4096}$/;

const PROVIDER_CONFIGS = Object.freeze({
  youtube: Object.freeze({
    id: 'youtube',
    displayName: 'YouTube Music',
    startUrl: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F',
    landingHosts: Object.freeze(['music.youtube.com', 'www.youtube.com', 'm.youtube.com']),
    requireLandingHostForCapture: true,
    allowedHosts: Object.freeze([
      'accounts.google.com',
      '.google.com',
      'accounts.youtube.com',
      'music.youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      '.gstatic.com',
      '.googleusercontent.com',
      '.ggpht.com',
      'youtube.com',
      '.youtube.com'
    ]),
    cookieDomains: Object.freeze(['youtube.com', '.youtube.com']),
    cookieUrls: Object.freeze(['https://www.youtube.com', 'https://music.youtube.com']),
    pollIntervalMs: DEFAULT_POLL_MS
  }),
  spotify: Object.freeze({
    id: 'spotify',
    displayName: 'Spotify',
    startUrl: 'https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F',
    landingHosts: Object.freeze(['open.spotify.com']),
    requireLandingHostForCapture: false,
    allowedHosts: Object.freeze([
      'accounts.spotify.com',
      'open.spotify.com',
      '.spotify.com',
      '.scdn.co',
      'accounts.google.com',
      '.google.com',
      '.gstatic.com',
      'appleid.apple.com',
      'facebook.com',
      '.facebook.com',
      '.fbcdn.net'
    ]),
    cookieDomains: Object.freeze(['spotify.com', '.spotify.com']),
    cookieUrls: Object.freeze(['https://open.spotify.com', 'https://spotify.com']),
    pollIntervalMs: DEFAULT_POLL_MS
  }),
  soundcloud: Object.freeze({
    id: 'soundcloud',
    displayName: 'SoundCloud',
    startUrl: 'https://soundcloud.com/signin',
    landingHosts: Object.freeze(['soundcloud.com', 'm.soundcloud.com']),
    requireLandingHostForCapture: false,
    allowedHosts: Object.freeze([
      'soundcloud.com',
      '.soundcloud.com',
      '.sndcdn.com',
      '.soundcloud.cloud',
      'accounts.google.com',
      '.google.com',
      '.gstatic.com',
      'appleid.apple.com',
      'facebook.com',
      '.facebook.com',
      '.fbcdn.net'
    ]),
    cookieDomains: Object.freeze(['soundcloud.com', '.soundcloud.com']),
    cookieUrls: Object.freeze(['https://soundcloud.com', 'https://m.soundcloud.com']),
    pollIntervalMs: DEFAULT_POLL_MS,
    maxRefreshWaits: SOUNDCLOUD_MAX_REFRESH_WAITS
  })
});

function getProviderConfig(provider) {
  if (typeof provider !== 'string') {
    throw new TypeError('Provider must be a non-empty string');
  }
  const key = provider.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_CONFIGS, key)) {
    throw new TypeError(`Unsupported login provider: ${key}`);
  }
  return PROVIDER_CONFIGS[key];
}

function formatNetworkBlockedMessage(displayName) {
  return `${displayName} can't be reached on this network. Some internet providers block it. Switch to another network or turn on a VPN, then try again.`;
}

function parseSafeHttpsHost(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.port && parsed.port !== '443') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith('.') || host.includes('..') || /\s/.test(host)) return null;
  return host;
}

function matchesHostRule(hostname, rule) {
  if (!hostname || !rule) return false;
  const host = hostname.toLowerCase();
  const normRule = rule.toLowerCase();
  if (normRule.startsWith('.')) {
    const bare = normRule.slice(1);
    return host === bare || host.endsWith(normRule);
  }
  return host === normRule;
}

function isAllowedNavigationUrl(provider, rawUrl) {
  const config = getProviderConfig(provider);
  const host = parseSafeHttpsHost(rawUrl);
  if (!host) return false;
  return config.allowedHosts.some((rule) => matchesHostRule(host, rule));
}

function isLandingUrl(provider, rawUrl) {
  const config = getProviderConfig(provider);
  const host = parseSafeHttpsHost(rawUrl);
  if (!host) return false;
  return config.landingHosts.includes(host);
}

function matchesStrictCookieDomain(provider, rawDomain) {
  const config = getProviderConfig(provider);
  if (typeof rawDomain !== 'string') return false;
  const clean = rawDomain.trim().toLowerCase();
  if (!clean || clean.includes('..') || /\s/.test(clean) || clean.endsWith('.')) return false;
  return config.cookieDomains.includes(clean);
}

function isCookieExpired(cookie, nowSeconds) {
  const rawExp = cookie && cookie.expirationDate !== undefined ? cookie.expirationDate : cookie && cookie.expiry;
  if (rawExp === undefined || rawExp === null || rawExp === 0) return false;
  const exp = Number(rawExp);
  if (!Number.isFinite(exp) || exp < 0) return true;
  return exp < nowSeconds;
}

function normalizeCookieRecord(cookie) {
  return {
    name: String(cookie.name),
    value: String(cookie.value),
    domain: String(cookie.domain).trim().toLowerCase(),
    path: typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/',
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    hostOnly: cookie.hostOnly === true,
    expirationDate: Number.isFinite(Number(cookie.expirationDate)) ? Number(cookie.expirationDate) : null
  };
}

function isHeaderSafeCookieValue(name, value) {
  if (typeof name !== 'string' || !name || /[\s;=,\r\n]/.test(name)) return false;
  if (typeof value !== 'string' || !value || /[;\r\n]/.test(value)) return false;
  return true;
}

function buildCookieHeader(records) {
  const byName = new Map();
  for (const c of records) {
    if (!c || !isHeaderSafeCookieValue(c.name, c.value)) continue;
    const prev = byName.get(c.name);
    if (!prev || (prev.domain === '.youtube.com' && c.domain === 'youtube.com')) {
      byName.set(c.name, c);
    }
  }
  const parts = [];
  for (const [name, rec] of byName.entries()) {
    parts.push(`${name}=${rec.value}`);
  }
  return parts.join('; ');
}

function normalizeSoundCloudCookieValue(raw, prefixRegex) {
  if (typeof raw !== 'string') return '';
  let val = raw.trim();
  if (!val) return '';
  try {
    if (val.includes('%')) {
      val = decodeURIComponent(val);
    }
  } catch (_) {
    // Keep trimmed raw value if percent-encoding is malformed; regex below rejects invalid tokens.
  }
  val = val.trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  if (prefixRegex) {
    val = val.replace(prefixRegex, '').trim();
  }
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function deduplicateCookies(rawCookies) {
  const seen = new Set();
  const out = [];
  for (const c of rawCookies) {
    if (!c || typeof c !== 'object' || typeof c.name !== 'string' || typeof c.value !== 'string') continue;
    const dom = typeof c.domain === 'string' ? c.domain.trim().toLowerCase() : '';
    const p = typeof c.path === 'string' ? c.path : '/';
    const key = `${c.name}\0${dom}\0${p}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function extractYoutubeCredentials(cookies, options = {}) {
  const nowSeconds = Number.isFinite(options.nowSeconds) ? options.nowSeconds : Math.floor(Date.now() / 1000);
  if (!Array.isArray(cookies) || cookies.length === 0) return null;

  const filtered = [];
  for (const c of cookies) {
    if (!c || typeof c !== 'object') continue;
    if (!matchesStrictCookieDomain('youtube', c.domain)) continue;
    if (typeof c.name !== 'string' || typeof c.value !== 'string' || !c.value.trim()) continue;
    if (isCookieExpired(c, nowSeconds)) continue;
    if (c.name.startsWith('__Secure-') && c.secure !== true) continue;
    if (!isHeaderSafeCookieValue(c.name, c.value)) continue;
    filtered.push(normalizeCookieRecord(c));
  }

  if (filtered.length === 0) return null;
  const byName = new Map();
  for (const rec of filtered) {
    byName.set(rec.name, rec.value);
  }

  const hasSapisid = Boolean(
    byName.get('SAPISID') ||
    byName.get('__Secure-1PAPISID') ||
    byName.get('__Secure-3PAPISID')
  );
  const hasSid = Boolean(
    byName.get('SID') ||
    byName.get('__Secure-3PSID')
  );

  if (!hasSapisid || !hasSid) return null;

  return {
    provider: 'youtube',
    cookies: filtered,
    cookieHeader: buildCookieHeader(filtered),
    credentials: {
      sapisid: byName.get('SAPISID') || '',
      secure1papisid: byName.get('__Secure-1PAPISID') || '',
      secure3papisid: byName.get('__Secure-3PAPISID') || '',
      sid: byName.get('SID') || '',
      secure3psid: byName.get('__Secure-3PSID') || ''
    }
  };
}

function extractSpotifyCredentials(cookies, options = {}) {
  const nowSeconds = Number.isFinite(options.nowSeconds) ? options.nowSeconds : Math.floor(Date.now() / 1000);
  if (!Array.isArray(cookies) || cookies.length === 0) return null;

  const candidates = [];
  const distinctValues = new Set();
  for (const c of cookies) {
    if (!c || typeof c !== 'object' || c.name !== 'sp_dc') continue;
    if (!matchesStrictCookieDomain('spotify', c.domain)) continue;
    if (c.secure !== true) continue;
    if (isCookieExpired(c, nowSeconds)) continue;
    if (typeof c.value !== 'string') continue;
    const val = c.value.trim();
    if (!SP_DC_PATTERN.test(val)) continue;
    candidates.push(normalizeCookieRecord({ ...c, value: val }));
    distinctValues.add(val);
  }

  if (candidates.length === 0 || distinctValues.size !== 1) return null;

  const chosen = candidates[0];
  return {
    provider: 'spotify',
    spDc: chosen.value,
    cookies: [chosen],
    cookieHeader: `sp_dc=${chosen.value}`
  };
}

function extractSoundCloudCredentials(cookies, options = {}) {
  const nowSeconds = Number.isFinite(options.nowSeconds) ? options.nowSeconds : Math.floor(Date.now() / 1000);
  if (!Array.isArray(cookies) || cookies.length === 0) return null;

  const filtered = [];
  let token = '';
  let refreshToken = '';

  for (const c of cookies) {
    if (!c || typeof c !== 'object') continue;
    if (!matchesStrictCookieDomain('soundcloud', c.domain)) continue;
    if (c.secure !== true) continue;
    if (isCookieExpired(c, nowSeconds)) continue;
    if (typeof c.name !== 'string' || typeof c.value !== 'string') continue;

    if (c.name === 'oauth_token') {
      const cleaned = normalizeSoundCloudCookieValue(c.value, /^(?:oauth_token=|OAuth\s+)/i);
      if (SC_OAUTH_TOKEN_PATTERN.test(cleaned)) {
        token = cleaned;
        filtered.push(normalizeCookieRecord({ ...c, value: cleaned }));
      }
    } else if (c.name === 'oauth_refresh_token') {
      const cleaned = normalizeSoundCloudCookieValue(c.value, /^oauth_refresh_token=/i);
      if (SC_REFRESH_TOKEN_PATTERN.test(cleaned)) {
        refreshToken = cleaned;
        filtered.push(normalizeCookieRecord({ ...c, value: cleaned }));
      }
    }
  }

  if (!token) return null;

  return {
    provider: 'soundcloud',
    token,
    refreshToken,
    hasRefreshToken: Boolean(refreshToken),
    cookies: filtered,
    cookieHeader: buildCookieHeader(filtered)
  };
}

function extractProviderCredentials(provider, cookies, options = {}) {
  const config = getProviderConfig(provider);
  if (config.id === 'youtube') return extractYoutubeCredentials(cookies, options);
  if (config.id === 'spotify') return extractSpotifyCredentials(cookies, options);
  return extractSoundCloudCredentials(cookies, options);
}

function computeResponsiveWindowSize(parentWindow) {
  let parentW = 1280;
  let parentH = 800;
  if (parentWindow && typeof parentWindow.isDestroyed === 'function' && !parentWindow.isDestroyed()) {
    if (typeof parentWindow.getBounds === 'function') {
      const b = parentWindow.getBounds();
      if (b && Number.isFinite(b.width) && b.width > 0) parentW = b.width;
      if (b && Number.isFinite(b.height) && b.height > 0) parentH = b.height;
    }
  }
  const width = Math.max(480, Math.min(760, Math.round(parentW * 0.94)));
  const height = Math.max(420, Math.min(680, Math.round(parentH * 0.88)));
  return { width, height };
}

function clampSlotBounds(rect, windowSize) {
  const maxW = Math.max(100, Math.floor((windowSize && windowSize.width) || 760));
  const maxH = Math.max(100, Math.floor((windowSize && windowSize.height) || 680));
  const fallback = {
    x: 0,
    y: Math.min(76, Math.floor(maxH * 0.2)),
    width: maxW,
    height: Math.max(100, maxH - Math.min(76, Math.floor(maxH * 0.2)))
  };
  if (!rect || typeof rect !== 'object') return fallback;
  const rx = Number(rect.x);
  const ry = Number(rect.y);
  const rw = Number(rect.width);
  const rh = Number(rect.height);
  if (![rx, ry, rw, rh].every(Number.isFinite)) return fallback;

  const x = Math.max(0, Math.min(maxW - 1, Math.round(rx)));
  const y = Math.max(0, Math.min(maxH - 1, Math.round(ry)));
  const width = Math.max(0, Math.min(maxW - x, Math.round(rw)));
  const height = Math.max(0, Math.min(maxH - y, Math.round(rh)));
  return { x, y, width, height };
}

function createPopupError(reason, code, message, extra = {}) {
  const err = new BrowserLoginException(reason, message);
  err.code = code;
  if (extra.cancelled) err.cancelled = true;
  if (extra.unreachable) err.unreachable = true;
  return err;
}

class SessionLoginWindow {
  constructor(options = {}) {
    this.config = getProviderConfig(options.provider);
    this.provider = this.config.id;
    this.parentWindow = options.parentWindow || null;
    this.keepOpenOnCapture = Boolean(options.keepOpenOnCapture);
    this.onPhase = typeof options.onPhase === 'function' ? options.onPhase : null;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.slowMs = Number.isFinite(options.slowMs) && options.slowMs > 0
      ? options.slowMs
      : SLOW_MS;
    this.emptyMs = Number.isFinite(options.emptyMs) && options.emptyMs > 0
      ? options.emptyMs
      : EMPTY_MS;
    this.pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : this.config.pollIntervalMs;
    this.shellHtmlPath = typeof options.shellHtmlPath === 'string' && options.shellHtmlPath
      ? options.shellHtmlPath
      : SHELL_HTML_PATH;
    this.shellPreloadPath = typeof options.shellPreloadPath === 'string' && options.shellPreloadPath
      ? options.shellPreloadPath
      : SHELL_PRELOAD_PATH;

    // Dependency injection hooks so unit tests run 100% offline without Electron.
    const electronFallback = () => require('electron');
    this._BrowserWindowClass = options.BrowserWindowClass || null;
    this._WebContentsViewClass = options.WebContentsViewClass || null;
    this._sessionApi = options.sessionApi || null;
    this._appApi = options.appApi !== undefined ? options.appApi : null;
    this._ipcMainApi = options.ipcMainApi !== undefined ? options.ipcMainApi : null;
    this._getElectron = () => electronFallback();
    this._nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this._setTimeout = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    this._clearTimeout = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
    this._setInterval = typeof options.setInterval === 'function' ? options.setInterval : setInterval;
    this._clearInterval = typeof options.clearInterval === 'function' ? options.clearInterval : clearInterval;

    const randHex = crypto.randomBytes(8).toString('hex');
    this.partition = `temp-session-login-${this.provider}-${this._nowFn()}-${randHex}`;

    this._shellWindow = null;
    this._view = null;
    this._session = null;
    this._childWindows = new Set();
    this._ipcListeners = [];
    this._boundCleanups = [];
    this._beforeQuitHandler = null;

    this._pollTimer = null;
    this._slowTimer = null;
    this._emptyTimer = null;
    this._timeoutTimer = null;
    this._connectedTimer = null;

    this._phase = 'OPENING';
    this._networkBlocked = false;
    this._verifying = false;
    this._connected = false;
    this._captured = false;
    this._settled = false;
    this._closed = false;
    this._checkingCookies = false;
    this._refreshWaitTicks = 0;
    this._windowSize = { width: 760, height: 680 };
    this._slotBounds = null;
    this._lastShellState = null;

    this._resolve = null;
    this._reject = null;
    this._activeApp = null;
    this._activeIpcMain = null;
  }

  isActive() {
    return Boolean(this._shellWindow && !this._isWinDestroyed(this._shellWindow) && !this._closed);
  }

  isNetworkBlocked() {
    return this._networkBlocked;
  }

  getPhase() {
    return this._phase;
  }

  open() {
    if (this.provider === 'youtube') {
      const err = new Error('Google sign-in must use the system browser.');
      err.code = 'EMBEDDED_GOOGLE_LOGIN_FORBIDDEN';
      err.reason = 'EMBEDDED_GOOGLE_LOGIN_FORBIDDEN';
      return Promise.reject(err);
    }
    if (this._shellWindow || this._closed) {
      return Promise.reject(new Error('Session login window cannot be opened more than once'));
    }

    const BrowserWindowClass = this._BrowserWindowClass || this._getElectron().BrowserWindow;
    const WebContentsViewClass = this._WebContentsViewClass || this._getElectron().WebContentsView;
    const sessionApi = this._sessionApi || this._getElectron().session;
    const appApi = this._appApi !== null ? this._appApi : (this._BrowserWindowClass ? null : this._getElectron().app);
    const ipcMainApi = this._ipcMainApi !== null ? this._ipcMainApi : (this._BrowserWindowClass ? null : this._getElectron().ipcMain);

    if (!BrowserWindowClass || !WebContentsViewClass || !sessionApi) {
      return Promise.reject(new Error('Electron BrowserWindow, WebContentsView, or session unavailable'));
    }

    this._activeApp = appApi || null;
    this._activeIpcMain = ipcMainApi || null;

    return new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;

      try {
        const ses = sessionApi.fromPartition(this.partition, { cache: false });
        this._session = ses;

        const size = computeResponsiveWindowSize(this.parentWindow);
        this._windowSize = size;
        this._slotBounds = clampSlotBounds(null, size);

        const parent = this.parentWindow && !this._isWinDestroyed(this.parentWindow)
          ? this.parentWindow
          : undefined;

        const shellWin = new BrowserWindowClass({
          width: size.width,
          height: size.height,
          minWidth: 480,
          minHeight: 420,
          show: true,
          frame: false,
          transparent: true,
          resizable: true,
          modal: Boolean(parent),
          parent,
          backgroundColor: '#00000000',
          hasShadow: true,
          autoHideMenuBar: true,
          title: `Sign in to ${this.config.displayName}`,
          webPreferences: {
            preload: this.shellPreloadPath,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            allowRunningInsecureContent: false,
            devTools: false
          }
        });
        this._shellWindow = shellWin;

        const shellWc = shellWin.webContents;
        if (shellWc) {
          if (typeof shellWc.setWindowOpenHandler === 'function') {
            shellWc.setWindowOpenHandler(() => ({ action: 'deny' }));
          }
          this._on(shellWc, 'will-navigate', (event) => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
          });
          this._on(shellWc, 'did-finish-load', () => {
            if (this._lastShellState) {
              this._sendShellState(this._lastShellState);
            }
          });
        }

        // Isolated WebContentsView: strictly ZERO preload, ephemeral in-memory partition.
        const view = new WebContentsViewClass({
          webPreferences: {
            partition: this.partition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            allowRunningInsecureContent: false,
            devTools: false
          }
        });
        this._view = view;

        if (shellWin.contentView && typeof shellWin.contentView.addChildView === 'function') {
          shellWin.contentView.addChildView(view);
        }
        this._applyViewBounds();
        this._setViewVisible(false);

        this._bindShellIpc(ipcMainApi);
        this._bindWindowLifecycle(shellWin, appApi);
        this._bindViewEvents(view.webContents, BrowserWindowClass);

        this._timeoutTimer = this._setTimeout(() => {
          if (this._settled || this._verifying || this._connected) return;
          const err = createPopupError(
            BrowserLoginFailure.PAIRING_EXPIRED,
            'LOGIN_WINDOW_TIMEOUT',
            'Login window timed out'
          );
          this._rejectAndCleanup(err);
        }, this.timeoutMs);

        this._updateShellState({
          phase: 'OPENING',
          statusText: `Connecting to ${this.config.displayName}...`,
          helperText: 'Your sign-in stays in an isolated temporary window.',
          errorMessage: '',
          networkBlocked: false,
          canRetry: false
        });
        this._emitPhase('OPENING');

        if (typeof shellWin.loadFile === 'function') {
          Promise.resolve(shellWin.loadFile(this.shellHtmlPath)).catch(() => {});
        } else if (typeof shellWin.loadURL === 'function') {
          Promise.resolve(shellWin.loadURL(pathToFileURL(path.resolve(this.shellHtmlPath)).href)).catch(() => {});
        }

        this._startAttempt();
      } catch (err) {
        this._rejectAndCleanup(err || new Error('Failed to open session login window'));
      }
    });
  }

  retry() {
    if (this._closed || this._verifying || this._connected || this._captured) return;
    if (!this._view || !this._view.webContents) return;
    this._startAttempt();
  }

  cancel(reason = 'LOGIN_WINDOW_CANCELLED') {
    if (this._closed) return;
    if (this._connected || this._verifying) {
      this._cleanup();
      return;
    }
    if (!this._settled) {
      const err = this._networkBlocked
        ? createPopupError(
          BrowserLoginFailure.SESSION_REJECTED,
          'NETWORK_BLOCKED',
          formatNetworkBlockedMessage(this.config.displayName),
          { cancelled: true, unreachable: true }
        )
        : createPopupError(
          BrowserLoginFailure.PAIRING_CANCELLED,
          reason,
          'Sign-in cancelled',
          { cancelled: true }
        );
      this._rejectAndCleanup(err);
      return;
    }
    this._cleanup();
  }

  close() {
    if (this._closed) return;
    if (!this._settled) {
      this.cancel('LOGIN_WINDOW_CLOSED');
      return;
    }
    this._cleanup();
  }

  setVerifying(text) {
    if (this._closed) return;
    this._verifying = true;
    this._stopPollingAndLoadTimers();
    this._destroyChildWindows();
    this._setViewVisible(false);
    this._updateShellState({
      phase: 'VERIFYING',
      statusText: typeof text === 'string' && text.trim() ? text.trim() : 'Verifying your account...',
      helperText: 'Confirming your session and saving it securely.',
      errorMessage: '',
      networkBlocked: false,
      canRetry: false
    });
    this._emitPhase('VERIFYING');
  }

  setConnected(accountSummary = null, closeDelayMs = CONNECTED_CLOSE_DELAY_MS) {
    if (this._closed) return Promise.resolve();
    this._verifying = false;
    this._connected = true;
    this._stopPollingAndLoadTimers();
    this._destroyChildWindows();
    this._setViewVisible(false);

    const safeName = accountSummary && typeof accountSummary.displayName === 'string'
      ? accountSummary.displayName.trim()
      : '';

    this._updateShellState({
      phase: 'CONNECTED',
      statusText: `Connected to ${this.config.displayName}`,
      helperText: safeName ? `Signed in as ${safeName}` : 'Your account is ready.',
      errorMessage: '',
      networkBlocked: false,
      canRetry: false
    });
    this._emitPhase('CONNECTED');

    const delay = Number.isFinite(closeDelayMs) && closeDelayMs >= 0
      ? closeDelayMs
      : CONNECTED_CLOSE_DELAY_MS;

    if (this._connectedTimer) {
      this._clearTimeout(this._connectedTimer);
      this._connectedTimer = null;
    }

    return new Promise((resolve) => {
      this._connectedTimer = this._setTimeout(() => {
        this._connectedTimer = null;
        Promise.resolve(this._cleanup()).finally(resolve);
      }, delay);
    });
  }

  setFailed(message) {
    if (this._closed) return;
    this._verifying = false;
    this._connected = false;
    this._stopPollingAndLoadTimers();
    this._destroyChildWindows();
    this._setViewVisible(false);

    const safeMsg = typeof message === 'string' && message.trim()
      ? message.trim()
      : `Could not complete sign-in to ${this.config.displayName}. Please try again.`;

    this._updateShellState({
      phase: 'FAILED',
      statusText: 'Sign-in failed',
      helperText: '',
      errorMessage: safeMsg,
      networkBlocked: false,
      canRetry: !this._captured
    });
    this._emitPhase('FAILED', { message: safeMsg });
  }

  setNetworkBlocked(message) {
    if (this._closed || this._connected) return;
    this._verifying = false;
    this._triggerNetworkBlocked(message);
  }

  _startAttempt() {
    this._networkBlocked = false;
    this._refreshWaitTicks = 0;
    this._clearLoadTimers();
    this._startPolling();

    this._updateShellState({
      phase: 'WAITING_FOR_USER',
      statusText: `Sign in to ${this.config.displayName}`,
      helperText: 'Your sign-in stays in an isolated temporary window.',
      errorMessage: '',
      networkBlocked: false,
      canRetry: false
    });
    this._emitPhase('WAITING_FOR_USER');

    this._applyViewBounds();
    this._setViewVisible(true);

    this._startSlowTimer();

    const wc = this._view && this._view.webContents;
    if (wc && typeof wc.loadURL === 'function') {
      Promise.resolve(wc.loadURL(this.config.startUrl)).catch((err) => {
        if (this._closed || this._settled || this._verifying || this._connected) return;
        const code = err && typeof err.errno === 'number' ? err.errno : undefined;
        if (code === -3) return; // ERR_ABORTED
        this._triggerNetworkBlocked();
      });
    }
  }

  _bindShellIpc(ipcMainApi) {
    if (!ipcMainApi || typeof ipcMainApi.on !== 'function') return;

    const isFromShell = (event) => {
      if (!this._shellWindow || this._isWinDestroyed(this._shellWindow)) return false;
      const shellWc = this._shellWindow.webContents;
      if (!event || !event.sender || event.sender !== shellWc) return false;
      if (shellWc && shellWc.mainFrame !== undefined && event.senderFrame !== shellWc.mainFrame) {
        return false;
      }
      return true;
    };

    const register = (channel, handler) => {
      const wrapped = (event, payload) => {
        if (!isFromShell(event)) return;
        handler(payload);
      };
      ipcMainApi.on(channel, wrapped);
      this._ipcListeners.push({ channel, handler: wrapped });
    };

    register(IPC_CHANNELS.CANCEL, () => this.cancel('LOGIN_WINDOW_CANCELLED'));
    register(IPC_CHANNELS.CLOSE, () => this.close());
    register(IPC_CHANNELS.RETRY, () => this.retry());
    register(IPC_CHANNELS.SLOT_BOUNDS, (rect) => {
      if (this._closed) return;
      this._slotBounds = clampSlotBounds(rect, this._getShellContentSize());
      this._applyViewBounds();
    });
  }

  _bindWindowLifecycle(shellWin, appApi) {
    this._on(shellWin, 'resize', () => {
      if (this._closed || this._isWinDestroyed(shellWin)) return;
      this._windowSize = this._getShellContentSize();
      this._slotBounds = clampSlotBounds(this._slotBounds, this._windowSize);
      this._applyViewBounds();
    });

    this._on(shellWin, 'closed', () => {
      if (this._closed) return;
      if (!this._settled) {
        this.cancel('LOGIN_WINDOW_CLOSED');
      } else {
        this._cleanup();
      }
    });

    if (appApi && typeof appApi.on === 'function') {
      this._beforeQuitHandler = () => {
        this.cancel('APP_EXIT');
      };
      appApi.on('before-quit', this._beforeQuitHandler);
    }
  }

  _bindViewEvents(wc, BrowserWindowClass) {
    if (!wc) return;

    this._attachNavigationGuards(wc, BrowserWindowClass, false);

    this._on(wc, 'did-commit', () => {
      this._handleNavigationCommitted();
    });

    this._on(wc, 'did-navigate', (_event, targetUrl) => {
      this._handleNavigationCommitted();
      if (!this._closed && !this._settled && !this._verifying && !this._networkBlocked) {
        this._checkCookies({ isPollTick: false, currentUrl: targetUrl }).catch(() => {});
      }
    });

    this._on(wc, 'did-redirect-navigation', (_event, targetUrl) => {
      if (!this._closed && !this._settled && !this._verifying && !this._networkBlocked) {
        this._checkCookies({ isPollTick: false, currentUrl: targetUrl }).catch(() => {});
      }
    });

    this._on(wc, 'did-finish-load', () => {
      if (this._closed || this._settled || this._verifying || this._connected) return;
      this._clearSlowTimer();
      if (this._networkBlocked) return;
      this._startEmptyCheckTimer(wc);
      this._checkCookies({ isPollTick: false }).catch(() => {});
    });

    this._on(wc, 'did-fail-load', (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
      if (this._closed || this._settled || this._verifying || this._connected) return;
      if (isMainFrame !== true) return;
      if (errorCode === -3) return; // ERR_ABORTED
      this._triggerNetworkBlocked();
    });
  }

  _attachNavigationGuards(wc, BrowserWindowClass, isChildPopup) {
    if (!wc) return;

    if (typeof wc.setWindowOpenHandler === 'function') {
      wc.setWindowOpenHandler((details) => {
        const targetUrl = details && typeof details.url === 'string' ? details.url : '';
        if (!isAllowedNavigationUrl(this.provider, targetUrl)) {
          return { action: 'deny' };
        }
        const parent = this._shellWindow && !this._isWinDestroyed(this._shellWindow)
          ? this._shellWindow
          : undefined;
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: Math.min(540, this._windowSize.width),
            height: Math.min(640, this._windowSize.height),
            parent,
            modal: Boolean(parent),
            autoHideMenuBar: true,
            title: `Sign in to ${this.config.displayName}`,
            webPreferences: {
              partition: this.partition,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              webSecurity: true,
              allowRunningInsecureContent: false,
              devTools: false
            }
          }
        };
      });
    }

    this._on(wc, 'did-create-window', (childWin) => {
      if (!childWin || this._closed) {
        if (childWin && !this._isWinDestroyed(childWin)) {
          try { childWin.destroy(); } catch (_) {}
        }
        return;
      }
      this._childWindows.add(childWin);
      const childWc = childWin.webContents;
      if (childWc) {
        this._attachNavigationGuards(childWc, BrowserWindowClass, true);
        this._on(childWc, 'did-finish-load', () => {
          if (!this._closed && !this._settled && !this._verifying && !this._networkBlocked) {
            this._checkCookies({ isPollTick: false }).catch(() => {});
          }
        });
        this._on(childWc, 'did-navigate', (_event, targetUrl) => {
          if (!this._closed && !this._settled && !this._verifying && !this._networkBlocked) {
            this._checkCookies({ isPollTick: false, currentUrl: targetUrl }).catch(() => {});
          }
        });
      }
      this._on(childWin, 'closed', () => {
        this._childWindows.delete(childWin);
      });
    });

    const guardUrl = (event, targetUrl) => {
      if (!isAllowedNavigationUrl(this.provider, targetUrl)) {
        if (event && typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
      }
    };

    this._on(wc, 'will-navigate', guardUrl);
    this._on(wc, 'will-redirect', guardUrl);

    if (isChildPopup && typeof wc.setAudioMuted === 'function') {
      wc.setAudioMuted(true);
    }
  }

  _handleNavigationCommitted() {
    // LoginNotice contract: once failed/blocked, error page commits MUST NOT clear notice.
    if (this._closed || this._networkBlocked || this._verifying || this._connected) return;
    this._clearSlowTimer();
  }

  _startSlowTimer() {
    this._clearSlowTimer();
    this._slowTimer = this._setTimeout(() => {
      this._slowTimer = null;
      if (this._closed || this._settled || this._verifying || this._connected || this._networkBlocked) return;
      this._triggerNetworkBlocked();
    }, this.slowMs);
  }

  _clearSlowTimer() {
    if (this._slowTimer) {
      this._clearTimeout(this._slowTimer);
      this._slowTimer = null;
    }
  }

  _startEmptyCheckTimer(wc) {
    this._clearEmptyTimer();
    this._emptyTimer = this._setTimeout(() => {
      this._emptyTimer = null;
      if (this._closed || this._settled || this._verifying || this._connected || this._networkBlocked) return;
      if (!wc || typeof wc.executeJavaScript !== 'function') return;
      Promise.resolve(wc.executeJavaScript(EMPTY_BODY_CHECK_SCRIPT, true))
        .then((result) => {
          if (this._closed || this._settled || this._verifying || this._connected || this._networkBlocked) return;
          if (result === 'empty') {
            this._triggerNetworkBlocked();
          }
        })
        .catch(() => {});
    }, this.emptyMs);
  }

  _clearEmptyTimer() {
    if (this._emptyTimer) {
      this._clearTimeout(this._emptyTimer);
      this._emptyTimer = null;
    }
  }

  _clearLoadTimers() {
    this._clearSlowTimer();
    this._clearEmptyTimer();
  }

  _startPolling() {
    this._stopPolling();
    if (this.provider === 'youtube' && !this.config.pollIntervalMs) return;
    this._pollTimer = this._setInterval(() => {
      if (this._closed || this._settled || this._verifying || this._connected || this._networkBlocked) return;
      this._checkCookies({ isPollTick: true }).catch(() => {});
    }, this.pollIntervalMs);
  }

  _stopPolling() {
    if (this._pollTimer) {
      this._clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  _stopPollingAndLoadTimers() {
    this._stopPolling();
    this._clearLoadTimers();
  }

  _triggerNetworkBlocked(customMessage) {
    if (this._closed || this._connected) return;
    this._networkBlocked = true;
    this._clearLoadTimers();
    this._stopPolling();
    this._setViewVisible(false);

    const msg = typeof customMessage === 'string' && customMessage.trim()
      ? customMessage.trim()
      : formatNetworkBlockedMessage(this.config.displayName);

    this._updateShellState({
      phase: 'NETWORK_BLOCKED',
      statusText: `Can't reach ${this.config.displayName}`,
      helperText: '',
      errorMessage: msg,
      networkBlocked: true,
      canRetry: true
    });
    this._emitPhase('NETWORK_BLOCKED', { message: msg, unreachable: true });
  }

  async _checkCookies(options = {}) {
    if (this._closed || this._settled || this._verifying || this._connected || this._networkBlocked) return;
    if (this._checkingCookies || !this._session || !this._session.cookies) return;

    const wc = this._view && this._view.webContents;
    const currentUrl = typeof options.currentUrl === 'string' && options.currentUrl
      ? options.currentUrl
      : (wc && typeof wc.getURL === 'function' ? wc.getURL() : '');

    if (this.config.requireLandingHostForCapture && !isLandingUrl(this.provider, currentUrl)) {
      return;
    }

    this._checkingCookies = true;
    try {
      const collected = [];
      for (const url of this.config.cookieUrls) {
        try {
          const list = await this._session.cookies.get({ url });
          if (Array.isArray(list)) collected.push(...list);
        } catch (_) {}
      }

      if (this._closed || this._settled || this._verifying || this._connected || this._networkBlocked) return;
      if (collected.length === 0) return;

      const unique = deduplicateCookies(collected);
      const extracted = extractProviderCredentials(this.provider, unique, {
        nowSeconds: Math.floor(this._nowFn() / 1000)
      });
      if (!extracted) return;

      // SoundCloud delayed refresh wait: wait up to 5 poll ticks (~5s) if oauth_token arrived first.
      if (this.provider === 'soundcloud' && !extracted.hasRefreshToken) {
        const maxWaits = this.config.maxRefreshWaits || SOUNDCLOUD_MAX_REFRESH_WAITS;
        if (options.isPollTick) {
          if (this._refreshWaitTicks < maxWaits) {
            this._refreshWaitTicks += 1;
            return;
          }
        } else {
          return;
        }
      }

      this._captured = true;
      this._settled = true;
      this._stopPollingAndLoadTimers();

      const resolve = this._resolve;
      this._resolve = null;
      this._reject = null;

      if (this.keepOpenOnCapture) {
        this._destroyChildWindows();
        this._setViewVisible(false);
      } else {
        this._cleanup();
      }

      if (resolve) resolve(extracted);
    } finally {
      this._checkingCookies = false;
    }
  }

  _rejectAndCleanup(err) {
    if (this._settled) {
      this._cleanup();
      return;
    }
    this._settled = true;
    const reject = this._reject;
    this._resolve = null;
    this._reject = null;
    this._cleanup();
    if (reject) reject(err);
  }

  _destroyChildWindows() {
    for (const child of Array.from(this._childWindows)) {
      this._childWindows.delete(child);
      if (child && !this._isWinDestroyed(child)) {
        try { child.destroy(); } catch (_) {}
      }
    }
  }

  _cleanup() {
    if (this._closed) return Promise.resolve([]);
    this._closed = true;

    this._stopPollingAndLoadTimers();
    if (this._timeoutTimer) {
      this._clearTimeout(this._timeoutTimer);
      this._timeoutTimer = null;
    }
    if (this._connectedTimer) {
      this._clearTimeout(this._connectedTimer);
      this._connectedTimer = null;
    }

    if (this._activeApp && this._beforeQuitHandler && typeof this._activeApp.removeListener === 'function') {
      try { this._activeApp.removeListener('before-quit', this._beforeQuitHandler); } catch (_) {}
    }
    this._beforeQuitHandler = null;

    if (this._activeIpcMain && typeof this._activeIpcMain.removeListener === 'function') {
      for (const { channel, handler } of this._ipcListeners) {
        try { this._activeIpcMain.removeListener(channel, handler); } catch (_) {}
      }
    }
    this._ipcListeners = [];

    for (const detach of this._boundCleanups) {
      try { detach(); } catch (_) {}
    }
    this._boundCleanups = [];

    this._destroyChildWindows();

    const view = this._view;
    this._view = null;
    const shellWin = this._shellWindow;
    this._shellWindow = null;

    if (view) {
      try {
        if (typeof view.setVisible === 'function') view.setVisible(false);
      } catch (_) {}
      if (shellWin && !this._isWinDestroyed(shellWin) && shellWin.contentView && typeof shellWin.contentView.removeChildView === 'function') {
        try { shellWin.contentView.removeChildView(view); } catch (_) {}
      }
      if (view.webContents && typeof view.webContents.close === 'function') {
        try { view.webContents.close(); } catch (_) {}
      }
    }

    if (shellWin && !this._isWinDestroyed(shellWin)) {
      try { shellWin.destroy(); } catch (_) {}
    }

    const ses = this._session;
    this._session = null;
    const cleanupTasks = [];
    if (ses) {
      try {
        if (typeof ses.clearStorageData === 'function') {
          cleanupTasks.push(Promise.resolve(ses.clearStorageData()));
        }
        if (typeof ses.clearCache === 'function') {
          cleanupTasks.push(Promise.resolve(ses.clearCache()));
        }
      } catch (_) {}
    }

    this._activeApp = null;
    this._activeIpcMain = null;
    this._resolve = null;
    this._reject = null;

    return cleanupTasks.length > 0 ? Promise.allSettled(cleanupTasks) : Promise.resolve([]);
  }

  _updateShellState(partial) {
    const state = {
      provider: this.provider,
      displayName: this.config.displayName,
      phase: partial.phase,
      statusText: partial.statusText || '',
      helperText: partial.helperText || '',
      errorMessage: partial.errorMessage || '',
      networkBlocked: Boolean(partial.networkBlocked),
      canRetry: Boolean(partial.canRetry),
      retryLabel: 'Try again',
      closeLabel: 'Close',
      cancelLabel: 'Cancel'
    };
    this._phase = state.phase;
    this._lastShellState = state;
    this._sendShellState(state);
  }

  _sendShellState(state) {
    const shellWin = this._shellWindow;
    if (!shellWin || this._isWinDestroyed(shellWin)) return;
    const wc = shellWin.webContents;
    if (wc && typeof wc.send === 'function') {
      try {
        wc.send(IPC_CHANNELS.STATE, state);
      } catch (_) {}
    }
  }

  _emitPhase(phase, extra = {}) {
    if (typeof this.onPhase !== 'function') return;
    try {
      this.onPhase(phase, { provider: this.provider, ...extra });
    } catch (_) {}
  }

  _getShellContentSize() {
    const shellWin = this._shellWindow;
    if (shellWin && !this._isWinDestroyed(shellWin)) {
      if (typeof shellWin.getContentBounds === 'function') {
        const b = shellWin.getContentBounds();
        if (b && Number.isFinite(b.width) && Number.isFinite(b.height)) {
          return { width: b.width, height: b.height };
        }
      }
      if (typeof shellWin.getBounds === 'function') {
        const b = shellWin.getBounds();
        if (b && Number.isFinite(b.width) && Number.isFinite(b.height)) {
          return { width: b.width, height: b.height };
        }
      }
    }
    return this._windowSize;
  }

  _applyViewBounds() {
    if (!this._view || typeof this._view.setBounds !== 'function') return;
    const bounds = clampSlotBounds(this._slotBounds, this._getShellContentSize());
    try {
      this._view.setBounds(bounds);
    } catch (_) {}
  }

  _setViewVisible(visible) {
    if (!this._view) return;
    try {
      if (typeof this._view.setVisible === 'function') {
        this._view.setVisible(Boolean(visible));
      } else if (!visible && typeof this._view.setBounds === 'function') {
        this._view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      }
    } catch (_) {}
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
  SessionLoginWindow,
  PROVIDER_CONFIGS,
  IPC_CHANNELS,
  SLOW_MS,
  EMPTY_MS,
  DEFAULT_POLL_MS,
  CONNECTED_CLOSE_DELAY_MS,
  SOUNDCLOUD_MAX_REFRESH_WAITS,
  EMPTY_BODY_CHECK_SCRIPT,
  getProviderConfig,
  formatNetworkBlockedMessage,
  parseSafeHttpsHost,
  matchesHostRule,
  isAllowedNavigationUrl,
  isLandingUrl,
  matchesStrictCookieDomain,
  extractYoutubeCredentials,
  extractSpotifyCredentials,
  extractSoundCloudCredentials,
  extractProviderCredentials,
  computeResponsiveWindowSize,
  clampSlotBounds
};
