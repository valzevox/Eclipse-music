// src/main/browser-login/ytm-tv-device-auth.js
// language: JavaScript (CommonJS) / file: src/main/browser-login/ytm-tv-device-auth.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const { Innertube, ClientType, Log } = require('youtubei.js');

const YT_TV_DEVICE_CODE_URL = 'https://www.youtube.com/o/oauth2/device/code';
const YT_TV_TOKEN_URL = 'https://www.youtube.com/o/oauth2/token';
const YT_TV_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const YT_TV_ACTIVATE_BASE_URL = 'https://www.youtube.com/activate';
const YT_TV_SCOPE = 'http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content';
const YT_TV_CLIENT_NAME = 'TVHTML5';
const YOUTUBEI_JS_VERSION = '18.3.0';

const DEFAULT_TIMEOUT_MS = 300000;
const DEFAULT_POLL_INTERVAL_SEC = 5;
const SLOW_DOWN_INCREMENT_SEC = 5;
const DEFAULT_RETRY_COOLDOWN_MS = 1000;

const PROTECTED_VAULT_BASENAMES = new Set([
  'ytm-accounts.enc',
  '.ytm-master-key.bin',
  'google-oauth.enc'
]);

const OAUTH_IPC_CHANNELS = Object.freeze({
  CANCEL: 'ytm-oauth:cancel',
  RETRY: 'ytm-oauth:retry',
  CLOSE: 'ytm-oauth:close',
  COPY_CODE: 'ytm-oauth:copy-code',
  OPEN_ACTIVATE: 'ytm-oauth:open-activate',
  STATE: 'ytm-oauth:state'
});

const YTM_TV_OAUTH_CAPABILITIES = Object.freeze({
  identity: true,
  home: true,
  likes: true,
  playlists: true,
  savedAlbums: false,
  lyrics: false,
  uploads: false,
  webRemixCookies: false
});

const YTM_TV_OAUTH_LIMITATIONS = Object.freeze([
  'TVHTML5 OAuth supports account identity, home, liked songs, and playlists.',
  'Full WEB_REMIX cookies, saved albums parity, lyrics, and uploads require browser cookies.'
]);

const YTM_TV_PHASE_COPY = Object.freeze({
  requesting_code: Object.freeze({
    statusText: 'Requesting code...',
    helperText: 'Requesting a YouTube TV device activation code.'
  }),
  opening_browser: Object.freeze({
    statusText: 'Requesting code...',
    helperText: 'Preparing YouTube TV device activation.'
  }),
  waiting_for_authorization: Object.freeze({
    statusText: 'Waiting for approval...',
    helperText: 'Enter the code in your browser at youtube.com/activate to connect.'
  }),
  verifying_account: Object.freeze({
    statusText: 'Verifying YouTube account...',
    helperText: 'Checking your YouTube TV account identity.'
  }),
  persisting: Object.freeze({
    statusText: 'Saving encrypted session...',
    helperText: 'Encrypting session credentials locally.'
  }),
  CONNECTED: Object.freeze({
    statusText: 'Connected',
    helperText: 'Your YouTube Music TV OAuth session is connected.'
  }),
  CANCELLED: Object.freeze({
    statusText: 'Sign-in cancelled',
    helperText: 'You can start YouTube TV sign-in again anytime.'
  }),
  FAILED: Object.freeze({
    statusText: 'Sign-in failed',
    helperText: 'Please review the message below and try again.'
  }),
  NETWORK_BLOCKED: Object.freeze({
    statusText: 'Unable to reach YouTube',
    helperText: 'Check your network connection or proxy settings and try again.'
  })
});

function sanitizeOAuthSecretText(text, secrets = []) {
  let out = typeof text === 'string' ? text : String(text || '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.trim().length >= 4) {
      out = out.split(s.trim()).join('[REDACTED]');
    }
  }
  return out
    .replace(/(?:OAuth|Bearer)\s+\S+/gi, '[REDACTED]')
    .replace(/(?:access_token|refresh_token|client_secret|device_code)=[^&\s]+/gi, '[REDACTED]');
}

function assertNotProtectedVaultPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    const err = new Error('Invalid TV OAuth vault path');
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

function readTvOAuthVault({ filePath, safeStorage } = {}) {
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
      error: 'OS secure storage is unavailable to decrypt ytm-tv-oauth.enc.'
    };
  }
  try {
    const raw = fs.readFileSync(filePath);
    if (!raw || raw.length === 0) {
      return {
        status: 'CORRUPTED_VAULT',
        data: null,
        error: 'ytm-tv-oauth.enc is empty or corrupted.'
      };
    }
    const decrypted = safeStorage.decryptString(raw);
    const parsed = JSON.parse(decrypted);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        status: 'CORRUPTED_VAULT',
        data: null,
        error: 'ytm-tv-oauth.enc contains an invalid payload.'
      };
    }
    return { status: 'OK', data: parsed };
  } catch (_) {
    return {
      status: 'CORRUPTED_VAULT',
      data: null,
      error: 'Failed to decrypt ytm-tv-oauth.enc.'
    };
  }
}

function writeTvOAuthVault({ filePath, safeStorage, payload } = {}) {
  assertNotProtectedVaultPath(filePath);
  if (
    !safeStorage ||
    typeof safeStorage.isEncryptionAvailable !== 'function' ||
    !safeStorage.isEncryptionAvailable() ||
    typeof safeStorage.encryptString !== 'function'
  ) {
    const err = new Error('OS secure storage is unavailable. Refusing to store YouTube TV OAuth tokens unencrypted.');
    err.code = 'SECURE_STORAGE_UNAVAILABLE';
    throw err;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const err = new Error('Invalid YouTube TV OAuth session payload');
    err.code = 'INVALID_PAYLOAD';
    throw err;
  }

  const serialized = JSON.stringify(payload);
  const encrypted = safeStorage.encryptString(serialized);
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    const err = new Error('Failed to encrypt YouTube TV OAuth session payload');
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
    const wrap = new Error('Failed to persist encrypted YouTube TV OAuth session');
    wrap.code = err && err.code ? err.code : 'ACCOUNT_PERSISTENCE_FAILED';
    throw wrap;
  }
}

function removeTvOAuthVault(filePath) {
  assertNotProtectedVaultPath(filePath);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

async function getTvClientIdentity({ env = process.env } = {}) {
  const envId = env && typeof env.ECLIPSE_YT_TV_CLIENT_ID === 'string' ? env.ECLIPSE_YT_TV_CLIENT_ID.trim() : '';
  const envSecret = env && typeof env.ECLIPSE_YT_TV_CLIENT_SECRET === 'string' ? env.ECLIPSE_YT_TV_CLIENT_SECRET.trim() : '';
  if (envId && envSecret) {
    return { client_id: envId, client_secret: envSecret };
  }

  const yt = await import('youtubei.js');
  if (yt.Log && typeof yt.Log.setLevel === 'function' && yt.Log.Level) {
    yt.Log.setLevel(yt.Log.Level.NONE);
  }
  const session = await yt.Session.create({
    retrieve_innertube_config: false,
    generate_session_locally: true
  });
  const oauth2 = new yt.OAuth2(session);
  const identity = await oauth2.getClientID();
  if (!identity || typeof identity.client_id !== 'string' || !identity.client_id.trim()) {
    const err = new Error('Unable to obtain YouTube TV client identity.');
    err.code = 'TV_CLIENT_ID_UNAVAILABLE';
    throw err;
  }
  return {
    client_id: identity.client_id.trim(),
    client_secret: typeof identity.client_secret === 'string' ? identity.client_secret.trim() : ''
  };
}

function buildActivateUrl(verificationUrl, userCode) {
  const base = typeof verificationUrl === 'string' && verificationUrl.startsWith('https://')
    ? verificationUrl
    : YT_TV_ACTIVATE_BASE_URL;
  const url = new URL(base);
  if (typeof userCode === 'string' && userCode.trim()) {
    url.searchParams.set('user_code', userCode.trim());
  }
  return url.toString();
}

function isNetworkFailureError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  return (
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'ENETUNREACH' ||
    code === 'NETWORK_BLOCKED'
  );
}

const _inFlightRefreshes = new Map();

async function refreshAccessToken({ refreshToken, fetchImpl = fetch, env = process.env, getClientIdentity = getTvClientIdentity } = {}) {
  const cleanRefresh = typeof refreshToken === 'string' ? refreshToken.trim() : '';
  if (!cleanRefresh) {
    const err = new Error('Missing YouTube TV refresh token.');
    err.code = 'TOKEN_EXPIRED';
    throw err;
  }

  if (_inFlightRefreshes.has(cleanRefresh)) {
    return _inFlightRefreshes.get(cleanRefresh);
  }

  const promise = (async () => {
    const { client_id, client_secret } = await getClientIdentity({ env });
    const res = await fetchImpl(YT_TV_TOKEN_URL, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id,
        client_secret,
        refresh_token: cleanRefresh,
        grant_type: 'refresh_token'
      })
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data.access_token !== 'string' || !data.access_token.trim()) {
      const code = (data && data.error === 'invalid_grant') ? 'EXPIRED' : 'TOKEN_REFRESH_FAILED';
      const err = new Error(sanitizeOAuthSecretText(
        (data && (data.error_description || data.error)) || `Token refresh failed (${res.status})`,
        [client_secret, cleanRefresh]
      ));
      err.code = code;
      err.httpStatus = res.status;
      throw err;
    }
    return data;
  })();

  _inFlightRefreshes.set(cleanRefresh, promise);
  try {
    return await promise;
  } finally {
    if (_inFlightRefreshes.get(cleanRefresh) === promise) {
      _inFlightRefreshes.delete(cleanRefresh);
    }
  }
}

async function revokeToken(arg = {}) {
  const token = typeof arg === 'string' ? arg : arg?.token;
  const fetchImpl = (arg && typeof arg === 'object' && typeof arg.fetchImpl === 'function')
    ? arg.fetchImpl
    : fetch;
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) return { revoked: false };
  try {
    const res = await fetchImpl(YT_TV_REVOKE_URL, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: cleanToken }).toString()
    });
    return { revoked: res.ok };
  } catch (_) {
    return { revoked: false };
  }
}

function extractTextFromRuns(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val.simpleText === 'string') return val.simpleText.trim();
  if (Array.isArray(val.runs)) {
    return val.runs.map((r) => (r && typeof r.text === 'string' ? r.text : '')).join('').trim();
  }
  return '';
}

function findFirstByKey(node, targetKey, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 14) return null;
  if (Object.prototype.hasOwnProperty.call(node, targetKey) && node[targetKey] && typeof node[targetKey] === 'object') {
    return node[targetKey];
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirstByKey(item, targetKey, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const key of Object.keys(node)) {
    const found = findFirstByKey(node[key], targetKey, depth + 1);
    if (found) return found;
  }
  return null;
}

function isPlaceholderAccountText(str) {
  if (!str) return true;
  const normalized = str.trim();
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  return lower === 'n/a' || lower === '[object object]' || lower === 'null' || lower === 'undefined';
}

function extractAccountText(value) {
  if (!value) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return isPlaceholderAccountText(trimmed) ? '' : trimmed;
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') {
      const trimmed = value.text.trim();
      if (!isPlaceholderAccountText(trimmed)) return trimmed;
    }
    const fromRuns = extractTextFromRuns(value);
    if (fromRuns && !isPlaceholderAccountText(fromRuns)) return fromRuns;
    if (typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
      const str = String(value.toString()).trim();
      if (!isPlaceholderAccountText(str)) return str;
    }
  }
  return '';
}

function extractHttpsUrlFromList(thumbs) {
  if (!Array.isArray(thumbs)) return null;
  for (let i = thumbs.length - 1; i >= 0; i -= 1) {
    const entry = thumbs[i];
    const raw = entry && typeof entry.url === 'string'
      ? entry.url.trim()
      : (typeof entry === 'string' ? entry.trim() : '');
    if (!raw) continue;
    const normalized = raw.startsWith('//') ? `https:${raw}` : raw;
    if (normalized.startsWith('https://')) {
      return normalized;
    }
  }
  return null;
}

function extractHttpsAvatarUrl(photo) {
  if (!photo || typeof photo !== 'object') return null;
  const candidates = [
    Array.isArray(photo) ? photo : null,
    Array.isArray(photo.contents) ? photo.contents : null,
    Array.isArray(photo.thumbnails) ? photo.thumbnails : null,
    Array.isArray(photo.image) ? photo.image : null,
    Array.isArray(photo.primary_thumbnail?.image) ? photo.primary_thumbnail.image : null,
    typeof photo.array === 'function' ? photo.array() : null
  ];
  for (const list of candidates) {
    const hit = extractHttpsUrlFromList(list);
    if (hit) return hit;
  }
  return null;
}

function extractTvThumbnailUrl(node) {
  if (!node || typeof node !== 'object') return '';
  const candidates = [
    node.thumbnails,
    node.thumbnail?.contents,
    node.thumbnail?.thumbnails,
    node.thumbnail,
    node.content_image?.image,
    node.content_image?.primary_thumbnail?.image,
    node.sidebar_thumbnails
  ];
  for (const candidate of candidates) {
    const hit = extractHttpsAvatarUrl(candidate);
    if (hit) return hit;
  }
  return '';
}

function isAutoPlaylistId(id) {
  const bare = String(id || '').trim().replace(/^VL/, '');
  return /^(?:LM|LL|WL|SE|FL)$/.test(bare) || /^RD/.test(bare) || /^OLAK5uy/.test(bare);
}

function extractTvHttpStatus(err) {
  if (!err || typeof err !== 'object') return null;
  const info = err.info && typeof err.info === 'object' ? err.info : null;
  const rawStatus = err.httpStatus ?? err.status ?? err.response?.status ?? info?.status ?? info?.code;
  if (typeof rawStatus === 'number' && Number.isFinite(rawStatus)) return rawStatus;
  if (typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus.trim())) return Number(rawStatus.trim());
  return null;
}

function isTvTransientError(err) {
  if (!err) return false;
  if (err.code === 'TRANSIENT_ERROR') return true;
  if (isNetworkFailureError(err)) return true;
  const httpStatus = extractTvHttpStatus(err);
  if (Number.isFinite(httpStatus) && httpStatus >= 500) return true;
  const msg = String(err.message || '');
  return /network|timeout|timed out|econn|enotfound|etimedout|eai_again|enetunreach|fetch failed|socket hang up/i.test(msg);
}

function normalizeTvOAuthCredentials(tokensOrAccessToken, options = {}) {
  const raw = typeof tokensOrAccessToken === 'string'
    ? { accessToken: tokensOrAccessToken }
    : (tokensOrAccessToken && typeof tokensOrAccessToken === 'object' ? tokensOrAccessToken : {});

  const accessToken = typeof (raw.accessToken ?? raw.access_token) === 'string'
    ? (raw.accessToken ?? raw.access_token).trim()
    : '';
  const refreshToken = typeof (raw.refreshToken ?? raw.refresh_token ?? options.refreshToken) === 'string'
    ? (raw.refreshToken ?? raw.refresh_token ?? options.refreshToken).trim()
    : '';

  const rawExpiry = raw.expiry_date ?? raw.expiresAt ?? options.expiresAt;
  const rawExpiresIn = raw.expires_in ?? raw.expiresIn ?? options.expiresIn;
  let expiryDate = '';
  if (typeof rawExpiry === 'string' && rawExpiry.trim() && !Number.isNaN(Date.parse(rawExpiry))) {
    expiryDate = new Date(rawExpiry).toISOString();
  } else if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry) && rawExpiry > 0) {
    expiryDate = new Date(rawExpiry).toISOString();
  } else if (typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0) {
    expiryDate = new Date(Date.now() + rawExpiresIn * 1000).toISOString();
  } else {
    expiryDate = new Date(Date.now() + 3600 * 1000).toISOString();
  }

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expiry_date: expiryDate
  };
}

function extractSafeTvVerifyErrorDiagnostics(error, secrets = []) {
  const info = error && typeof error.info === 'object' && error.info ? error.info : null;
  const rawStatus = error?.status ?? error?.httpStatus ?? error?.response?.status ?? info?.status ?? info?.code;
  const httpStatus = typeof rawStatus === 'number' && Number.isFinite(rawStatus)
    ? rawStatus
    : (typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus.trim()) ? Number(rawStatus.trim()) : null);

  let parsedBody = null;
  const rawBody = typeof error?.info === 'string'
    ? error.info
    : (typeof error?.body === 'string' ? error.body : '');
  if (rawBody && rawBody.trim().startsWith('{')) {
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      parsedBody = null;
    }
  }

  const errorCode = error?.errorCode
    || info?.error?.status
    || parsedBody?.error?.status
    || (typeof error?.code === 'string' ? error.code : null)
    || null;
  const reason = sanitizeOAuthSecretText(
    info?.error?.message
      || parsedBody?.error?.message
      || error?.reason
      || error?.message
      || (rawBody ? rawBody.slice(0, 240) : '')
      || 'Unknown account verification error',
    secrets
  ).slice(0, 240);

  return {
    httpStatus,
    errorCode,
    reason,
    diagnosticCategory: 'ACCOUNT_VERIFY_FAILED',
    clientName: YT_TV_CLIENT_NAME,
    youtubeiVersion: YOUTUBEI_JS_VERSION
  };
}

function normalizeObservedArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value.array === 'function') {
    const arr = value.array();
    if (Array.isArray(arr)) return arr;
  }
  if (value && typeof value[Symbol.iterator] === 'function') {
    return Array.from(value);
  }
  return [];
}

function extractTvAccountFromInfo(info) {
  const contents = Array.isArray(info?.contents) ? info.contents[0] : info?.contents;
  const section = contents && typeof contents === 'object' ? contents : null;
  const rawItems = section ? normalizeObservedArray(section.contents) : [];

  // Filter strictly to AccountItem entries (account_name present; ignore CompactLink and AccountItemSectionHeader.title)
  const accountItems = rawItems.filter((item) => (
    item
    && typeof item === 'object'
    && item.account_name !== undefined
    && item.account_name !== null
  ));

  let selected = accountItems.find((item) => item.is_selected === true) || null;
  if (!selected) {
    if (accountItems.length === 1) {
      selected = accountItems[0];
    } else {
      const err = new Error('YouTube TV account profile is unavailable or ambiguous.');
      err.code = 'ACCOUNT_PROFILE_UNAVAILABLE';
      throw err;
    }
  }

  const displayName = extractAccountText(selected.account_name);
  if (!displayName) {
    const err = new Error('YouTube TV account profile name is missing.');
    err.code = 'ACCOUNT_PROFILE_UNAVAILABLE';
    throw err;
  }

  const handle = extractAccountText(selected.channel_handle) || null;
  const avatarUrl = extractHttpsAvatarUrl(selected.account_photo);
  const endpointRaw = selected.endpoint && typeof selected.endpoint === 'object'
    ? (
      selected.endpoint.payload?.browseId
      || selected.endpoint.payload?.channelId
      || selected.endpoint.browseId
      || selected.endpoint.channelId
      || selected.endpoint.metadata?.api_url
      || ''
    )
    : '';
  const idSource = (typeof endpointRaw === 'string' && endpointRaw.trim())
    ? endpointRaw.trim()
    : (handle || displayName);
  const id = `yt_tv_${crypto.createHash('sha256').update(idSource).digest('hex').slice(0, 16)}`;

  return {
    id,
    name: displayName,
    displayName,
    handle,
    avatarUrl,
    identityType: 'yt_tv_device_oauth'
  };
}

async function fetchTvAccount(tokensOrAccessToken, options = {}) {
  const credentials = normalizeTvOAuthCredentials(tokensOrAccessToken, options);
  if (!credentials.access_token) {
    const err = new Error('Missing YouTube TV access token.');
    err.code = 'OAUTH_TOKEN_MISSING';
    throw err;
  }

  const secrets = [credentials.access_token, credentials.refresh_token];
  const createInnertube = typeof options.createInnertube === 'function'
    ? options.createInnertube
    : (cfg) => Innertube.create(cfg);

  try {
    if (Log && typeof Log.setLevel === 'function' && Log.Level) {
      Log.setLevel(Log.Level.NONE);
    }
    const yt = await createInnertube({
      client_type: ClientType.TV,
      retrieve_player: false
    });
    await yt.session.signIn(credentials);
    const info = await yt.account.getInfo();
    return extractTvAccountFromInfo(info);
  } catch (error) {
    if (error && error.code === 'ACCOUNT_PROFILE_UNAVAILABLE') {
      throw error;
    }
    const diag = extractSafeTvVerifyErrorDiagnostics(error, secrets);
    const statusLabel = diag.httpStatus ? ` (${diag.httpStatus})` : '';
    const err = new Error(`Failed to verify YouTube TV account${statusLabel}: ${diag.reason}`);
    err.code = diag.httpStatus === 401 || diag.httpStatus === 403 ? 'EXPIRED' : 'ACCOUNT_VERIFY_FAILED';
    err.httpStatus = diag.httpStatus;
    err.errorCode = diag.errorCode;
    err.reason = diag.reason;
    err.diagnosticCategory = diag.diagnosticCategory;
    err.clientName = diag.clientName;
    err.youtubeiVersion = diag.youtubeiVersion;
    throw err;
  }
}

class YtmTvDeviceAuth {
  constructor(options = {}) {
    this.operationId = typeof options.operationId === 'string' && options.operationId.trim()
      ? options.operationId.trim()
      : `youtube_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    this.parentWindow = options.parentWindow || null;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.getClientIdentity = typeof options.getClientIdentity === 'function'
      ? options.getClientIdentity
      : getTvClientIdentity;
    this.sleepImpl = typeof options.sleepImpl === 'function'
      ? options.sleepImpl
      : (ms, signal) => new Promise((resolve, reject) => {
          if (signal && signal.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            return reject(abortErr);
          }
          const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
          }, ms);
          if (typeof timer.unref === 'function') timer.unref();
          function onAbort() {
            clearTimeout(timer);
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          }
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
    this.onPhase = typeof options.onPhase === 'function' ? options.onPhase : null;
    this.onDispose = typeof options.onDispose === 'function' ? options.onDispose : null;
    this.onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;
    this.companionHtmlPath = typeof options.companionHtmlPath === 'string'
      ? options.companionHtmlPath
      : path.join(__dirname, '..', '..', 'renderer', 'ytm-oauth-companion.html');
    this.preloadPath = path.join(__dirname, 'ytm-oauth-preload.js');

    this._shell = options.shell !== undefined ? options.shell : null;
    this._clipboard = options.clipboard !== undefined ? options.clipboard : null;
    this._ipcMain = options.ipcMain !== undefined ? options.ipcMain : null;
    this._BrowserWindowClass = options.BrowserWindow !== undefined ? options.BrowserWindow : undefined;
    this._disableCompanionWindow = Boolean(options.disableCompanionWindow);

    this._window = null;
    this._abortController = null;
    this._timeoutTimer = null;
    this._closeDelayTimer = null;
    this._ipcBound = false;
    this._settled = false;
    this._closed = false;
    this._disposed = false;
    this._phase = 'requesting_code';
    this._userCode = null;
    this._verificationUrl = null;
    this._clientSecret = null;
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
    this._onIpcCopyCode = (event) => {
      if (!this._isValidCompanionSender(event)) return;
      if (this._userCode) {
        const cb = this._resolveClipboard();
        if (cb && typeof cb.writeText === 'function') {
          try { cb.writeText(this._userCode); } catch (_) {}
        }
      }
    };
    this._onIpcOpenActivate = (event) => {
      if (!this._isValidCompanionSender(event)) return;
      if (this._verificationUrl) {
        const shellApi = this._resolveShell();
        if (shellApi && typeof shellApi.openExternal === 'function') {
          Promise.resolve(shellApi.openExternal(this._verificationUrl)).catch(() => {});
        }
      }
    };
  }

  getPhase() {
    return this._phase;
  }

  isActive() {
    return !this._settled && !this._closed && !this._disposed;
  }

  open() {
    return this.startLogin();
  }

  startLogin() {
    if (this._settled || this._closed || this._abortController) {
      return Promise.reject(new Error('YtmTvDeviceAuth cannot be started more than once'));
    }

    const shellApi = this._resolveShell();
    if (!shellApi || typeof shellApi.openExternal !== 'function') {
      const err = new Error('System browser launcher (shell.openExternal) is unavailable.');
      err.code = 'SHELL_UNAVAILABLE';
      return Promise.reject(err);
    }

    this._abortController = new AbortController();

    return new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;

      this._runDeviceFlow(shellApi).catch((err) => {
        this._failFlow(err, Boolean(err && err.cancelled));
      });
    });
  }

  setVerifying(message) {
    if (this._disposed || this._closed) return;
    const text = typeof message === 'string' && message.trim()
      ? message.trim()
      : YTM_TV_PHASE_COPY.verifying_account.statusText;
    this._emitPhase('verifying_account', {
      providerPhase: 'VERIFYING',
      statusText: text,
      helperText: YTM_TV_PHASE_COPY.verifying_account.helperText,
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
      userCode: null,
      verificationUrl: null,
      account: safeBadge
    });
    const delay = Number.isFinite(closeDelayMs) && closeDelayMs >= 0 ? closeDelayMs : 0;
    if (delay === 0) {
      this.close();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      if (this._closeDelayTimer) clearTimeout(this._closeDelayTimer);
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
        : 'YouTube TV sign-in failed. Please try again.',
      [this._clientSecret]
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
    if (this._abortController && !this._abortController.signal.aborted) {
      try { this._abortController.abort(); } catch (_) {}
    }
    this._emitPhase('CANCELLED', {
      providerPhase: 'CANCELLED',
      cancelled: true,
      busy: false,
      connected: false,
      failed: false,
      canRetry: true,
      userCode: null,
      verificationUrl: null,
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
    if (this._abortController && !this._abortController.signal.aborted) {
      try { this._abortController.abort(); } catch (_) {}
    }
    this._unbindIpc();
    this._destroyWindow();
    this._userCode = null;
    this._verificationUrl = null;
    this._clientSecret = null;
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

  async _runDeviceFlow(shellApi) {
    this._createCompanionWindow();
    this._emitPhase('requesting_code', {
      providerPhase: 'OPENING',
      busy: true
    });

    const signal = this._abortController.signal;
    const { client_id, client_secret } = await this.getClientIdentity();
    this._clientSecret = client_secret;
    if (signal.aborted || this._settled || this._closed || this._disposed) return;

    const deviceRes = await this.fetchImpl(YT_TV_DEVICE_CODE_URL, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id,
        scope: YT_TV_SCOPE,
        device_id: crypto.randomUUID(),
        device_model: 'ytlr::'
      })
    });
    const deviceData = await deviceRes.json().catch(() => null);
    if (!deviceRes.ok || !deviceData || typeof deviceData.device_code !== 'string' || typeof deviceData.user_code !== 'string') {
      const err = new Error(sanitizeOAuthSecretText(
        (deviceData && (deviceData.error_description || deviceData.error)) || `Failed to get YouTube TV device code (${deviceRes.status})`,
        [client_secret]
      ));
      err.code = 'DEVICE_CODE_REQUEST_FAILED';
      throw err;
    }

    const deviceCode = deviceData.device_code;
    const userCode = deviceData.user_code.trim();
    const verificationUrl = buildActivateUrl(deviceData.verification_url, userCode);
    const expiresInSec = Number(deviceData.expires_in) > 0 ? Number(deviceData.expires_in) : 1800;
    let intervalSec = Number(deviceData.interval) > 0 ? Number(deviceData.interval) : DEFAULT_POLL_INTERVAL_SEC;

    this._userCode = userCode;
    this._verificationUrl = verificationUrl;
    this._armTimeout(Math.min(this.timeoutMs, expiresInSec * 1000));

    this._emitPhase('waiting_for_authorization', {
      providerPhase: 'WAITING_FOR_USER',
      busy: true,
      userCode,
      verificationUrl
    });

    try {
      await Promise.resolve(shellApi.openExternal(verificationUrl));
    } catch (_) {
      // Companion window still shows the code and Open youtube.com/activate button.
    }

    while (!signal.aborted && !this._settled && !this._closed && !this._disposed) {
      await this.sleepImpl(intervalSec * 1000, signal);
      if (signal.aborted || this._settled || this._closed || this._disposed) return;

      const tokenRes = await this.fetchImpl(YT_TV_TOKEN_URL, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id,
          client_secret,
          code: deviceCode,
          grant_type: 'http://oauth.net/grant_type/device/1.0'
        })
      });
      const tokenData = await tokenRes.json().catch(() => null);

      if (tokenRes.ok && tokenData && typeof tokenData.access_token === 'string' && tokenData.access_token.trim()) {
        this._clearTimers();
        const expiresIn = Number(tokenData.expires_in);
        const tokens = {
          accessToken: tokenData.access_token.trim(),
          refreshToken: typeof tokenData.refresh_token === 'string' && tokenData.refresh_token.trim()
            ? tokenData.refresh_token.trim()
            : null,
          expiresAt: Date.now() + ((Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000),
          scope: typeof tokenData.scope === 'string' && tokenData.scope.trim() ? tokenData.scope.trim() : YT_TV_SCOPE,
          tokenType: typeof tokenData.token_type === 'string' && tokenData.token_type.trim() ? tokenData.token_type.trim() : 'Bearer'
        };
        this._settleResolve({
          provider: 'youtube',
          authMode: 'yt_tv_device_oauth',
          tokens,
          capabilities: YTM_TV_OAUTH_CAPABILITIES,
          limitations: [...YTM_TV_OAUTH_LIMITATIONS]
        });
        return;
      }

      const errCode = tokenData && typeof tokenData.error === 'string' ? tokenData.error : '';
      if (errCode === 'authorization_pending') {
        continue;
      }
      if (errCode === 'slow_down') {
        intervalSec += SLOW_DOWN_INCREMENT_SEC;
        continue;
      }
      if (errCode === 'access_denied') {
        const cancelErr = new Error('YouTube TV authorization was cancelled.');
        cancelErr.code = 'LOGIN_WINDOW_CANCELLED';
        cancelErr.cancelled = true;
        throw cancelErr;
      }
      if (errCode === 'expired_token') {
        const expErr = new Error('The YouTube TV activation code expired. Please try again.');
        expErr.code = 'OAUTH_DEVICE_CODE_EXPIRED';
        throw expErr;
      }
      const err = new Error(sanitizeOAuthSecretText(
        (tokenData && (tokenData.error_description || tokenData.error)) || `YouTube TV token polling failed (${tokenRes.status})`,
        [client_secret, deviceCode]
      ));
      err.code = 'OAUTH_TOKEN_POLL_FAILED';
      throw err;
    }
  }

  _failFlow(err, isCancel = false) {
    if (this._settled) return;
    if (err && err.name === 'AbortError') {
      isCancel = true;
    }
    this._clearTimers();
    const safeMessage = sanitizeOAuthSecretText(
      err && err.message ? err.message : 'YouTube TV sign-in failed.',
      [this._clientSecret]
    );
    const errorCode = err && typeof err.code === 'string'
      ? err.code
      : (isCancel ? 'LOGIN_WINDOW_CANCELLED' : 'AUTH_FAILED');
    const isNetworkBlocked = isNetworkFailureError(err);
    const diagnosticCategory = isCancel ? 'CANCELLED' : (isNetworkBlocked ? 'NETWORK_BLOCKED' : 'AUTH_FAILED');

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
      userCode: null,
      verificationUrl: null,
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

    if (this._phase === 'waiting_for_authorization' && this._verificationUrl) {
      const shellApi = this._resolveShell();
      if (shellApi && typeof shellApi.openExternal === 'function') {
        Promise.resolve(shellApi.openExternal(this._verificationUrl)).catch(() => {});
      }
      return;
    }

    if (this.onRetry) {
      try { this.onRetry(); } catch (_) {}
    }
  }

  _armTimeout(ms) {
    this._clearTimers();
    this._timeoutTimer = setTimeout(() => {
      this._timeoutTimer = null;
      if (this._settled || this._closed || this._disposed) return;
      if (this._abortController && !this._abortController.signal.aborted) {
        try { this._abortController.abort(); } catch (_) {}
      }
      const err = new Error('YouTube TV authorization timed out. Please try again.');
      err.code = 'OAUTH_TIMEOUT';
      this._failFlow(err);
    }, ms);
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
    const copy = YTM_TV_PHASE_COPY[phase] || YTM_TV_PHASE_COPY.requesting_code;
    const userCode = extra.userCode !== undefined ? extra.userCode : this._userCode;
    const verificationUrl = extra.verificationUrl !== undefined ? extra.verificationUrl : this._verificationUrl;
    const safeState = {
      ytmPhase: phase,
      statusText: typeof extra.statusText === 'string' && extra.statusText ? extra.statusText : copy.statusText,
      helperText: typeof extra.helperText === 'string' ? extra.helperText : copy.helperText,
      userCode: typeof userCode === 'string' && userCode.trim() ? userCode.trim() : null,
      verificationUrl: typeof verificationUrl === 'string' && verificationUrl.startsWith('https://') ? verificationUrl : null,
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
                  : (phase === 'requesting_code' || phase === 'opening_browser') ? 'OPENING'
                    : 'VERIFYING'
      );
      try {
        this.onPhase(providerPhase, {
          operationId: this.operationId,
          authMode: 'yt_tv_device_oauth',
          ytmPhase: phase,
          userCode: safeState.userCode,
          verificationUrl: safeState.verificationUrl,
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
      ipcMainApi.on(OAUTH_IPC_CHANNELS.COPY_CODE, this._onIpcCopyCode);
      ipcMainApi.on(OAUTH_IPC_CHANNELS.OPEN_ACTIVATE, this._onIpcOpenActivate);
      this._ipcBound = true;
    }

    const parentValid = Boolean(this.parentWindow && !this._isWinDestroyed(this.parentWindow));
    const win = new BrowserWindowClass({
      width: 480,
      height: 430,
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
        this._emitPhase(this._phase, {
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
      try { ipcMainApi.removeListener(OAUTH_IPC_CHANNELS.COPY_CODE, this._onIpcCopyCode); } catch (_) {}
      try { ipcMainApi.removeListener(OAUTH_IPC_CHANNELS.OPEN_ACTIVATE, this._onIpcOpenActivate); } catch (_) {}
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

  _resolveClipboard() {
    if (this._clipboard !== null) return this._clipboard;
    const electron = this._resolveElectron();
    return electron && electron.clipboard ? electron.clipboard : null;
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

class YtmTvSessionManager {
  constructor(options = {}) {
    this._filePath = options.filePath || null;
    this._safeStorage = options.safeStorage || null;
    this._createInnertube = typeof options.createInnertube === 'function'
      ? options.createInnertube
      : (cfg) => Innertube.create(cfg);
    this._revokeToken = typeof options.revokeToken === 'function'
      ? options.revokeToken
      : revokeToken;
    this._onSessionChange = typeof options.onSessionChange === 'function'
      ? options.onSessionChange
      : null;

    this._yt = null;
    this._initPromise = null;
    this._generation = 0;
    this._disposeGeneration = 0;
    this._account = null;
    this._credentials = null;
    this._lastStatus = null;
    this._listeners = null;
  }

  _detachListeners(yt) {
    if (!yt || !yt.session || !this._listeners) return;
    const { onAuth, onAuthError, onUpdateCredentials } = this._listeners;
    if (typeof yt.session.off === 'function') {
      if (onAuth) yt.session.off('auth', onAuth);
      if (onAuthError) yt.session.off('auth-error', onAuthError);
      if (onUpdateCredentials) yt.session.off('update-credentials', onUpdateCredentials);
    } else if (typeof yt.session.removeListener === 'function') {
      if (onAuth) yt.session.removeListener('auth', onAuth);
      if (onAuthError) yt.session.removeListener('auth-error', onAuthError);
      if (onUpdateCredentials) yt.session.removeListener('update-credentials', onUpdateCredentials);
    }
    this._listeners = null;
  }

  _attachListeners(yt, generation) {
    if (!yt || !yt.session || typeof yt.session.on !== 'function') return;
    const onAuth = (data) => {
      if (generation !== this._generation) return;
      if (data && data.credentials) {
        this._credentials = normalizeTvOAuthCredentials(data.credentials, this._credentials || {});
      }
    };
    const onAuthError = (err) => {
      if (generation !== this._generation) return;
      const secrets = [this._credentials?.access_token, this._credentials?.refresh_token];
      const diag = extractSafeTvVerifyErrorDiagnostics(err, secrets);
      this._lastStatus = {
        connected: false,
        status: 'EXPIRED',
        code: 'EXPIRED',
        error: diag.reason || 'YouTube TV session authentication failed.',
        diagnosticCategory: 'AUTH_FAILED',
        recoveryRequired: false,
        account: this._account,
        authMode: 'yt_tv_device_oauth'
      };
      if (this._onSessionChange) {
        try { this._onSessionChange(this._lastStatus); } catch (_) {}
      }
    };
    const onUpdateCredentials = async (data) => {
      if (generation !== this._generation) return;
      try {
        const rawCreds = data && data.credentials ? data.credentials : data;
        const updated = normalizeTvOAuthCredentials(rawCreds, this._credentials || {});
        if (!updated.access_token) {
          this._lastStatus = {
            connected: false,
            status: 'EXPIRED',
            code: 'OAUTH_TOKEN_MISSING',
            error: 'Updated TV OAuth credentials missing access token.',
            diagnosticCategory: 'AUTH_FAILED',
            recoveryRequired: false,
            account: this._account,
            authMode: 'yt_tv_device_oauth'
          };
          if (this._onSessionChange) {
            try { this._onSessionChange(this._lastStatus); } catch (_) {}
          }
          return;
        }
        this._credentials = updated;
        if (this._filePath && this._safeStorage) {
          try {
            const existing = readTvOAuthVault({ filePath: this._filePath, safeStorage: this._safeStorage });
            const basePayload = existing && existing.status === 'OK' && existing.data ? existing.data : {};
            const expiresAtMs = updated.expiry_date ? new Date(updated.expiry_date).getTime() : basePayload.expiresAt;
            writeTvOAuthVault({
              filePath: this._filePath,
              safeStorage: this._safeStorage,
              payload: {
                ...basePayload,
                version: 1,
                authMode: 'yt_tv_device_oauth',
                accessToken: updated.access_token,
                refreshToken: updated.refresh_token || basePayload.refreshToken || null,
                expiresAt: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
                scope: updated.scope || basePayload.scope || null,
                tokenType: updated.token_type || basePayload.tokenType || 'Bearer',
                account: this._account || basePayload.account || null,
                capabilities: YTM_TV_OAUTH_CAPABILITIES,
                limitations: [...YTM_TV_OAUTH_LIMITATIONS],
                updatedAt: Date.now()
              }
            });
          } catch (persistErr) {
            const secrets = [updated.access_token, updated.refresh_token];
            const safeMsg = sanitizeOAuthSecretText(persistErr && persistErr.message ? persistErr.message : 'Failed to persist refreshed TV credentials.', secrets);
            const failCode = (persistErr && persistErr.code === 'SECURE_STORAGE_UNAVAILABLE') ? 'SECURE_STORAGE_UNAVAILABLE' : 'PERSIST_FAILED';
            this._generation += 1;
            this._detachListeners(yt);
            this._yt = null;
            this._lastStatus = {
              connected: false,
              status: failCode,
              code: failCode,
              error: safeMsg,
              diagnosticCategory: 'VAULT_RECOVERY',
              recoveryRequired: false,
              account: this._account,
              authMode: 'yt_tv_device_oauth'
            };
            if (this._onSessionChange) {
              try { this._onSessionChange(this._lastStatus); } catch (_) {}
            }
          }
        }
      } catch (unexpectedErr) {
        const secrets = [this._credentials?.access_token, this._credentials?.refresh_token];
        const safeMsg = sanitizeOAuthSecretText(unexpectedErr && unexpectedErr.message ? unexpectedErr.message : 'Unexpected credential update error.', secrets);
        this._generation += 1;
        this._detachListeners(yt);
        this._yt = null;
        this._lastStatus = {
          connected: false,
          status: 'PERSIST_FAILED',
          code: 'PERSIST_FAILED',
          error: safeMsg,
          diagnosticCategory: 'VAULT_RECOVERY',
          recoveryRequired: false,
          account: this._account,
          authMode: 'yt_tv_device_oauth'
        };
        if (this._onSessionChange) {
          try { this._onSessionChange(this._lastStatus); } catch (_) {}
        }
      }
    };
    this._listeners = { onAuth, onAuthError, onUpdateCredentials };
    yt.session.on('auth', onAuth);
    yt.session.on('auth-error', onAuthError);
    yt.session.on('update-credentials', onUpdateCredentials);
  }

  async initializeWithCredentials(tokensOrCredentials, options = {}) {
    const credentials = normalizeTvOAuthCredentials(tokensOrCredentials, options);
    if (!credentials.access_token) {
      const err = new Error('Missing YouTube TV access token.');
      err.code = 'OAUTH_TOKEN_MISSING';
      throw err;
    }

    const generation = ++this._generation;
    if (this._yt) {
      this._detachListeners(this._yt);
      this._yt = null;
    }

    const runInit = async () => {
      if (Log && typeof Log.setLevel === 'function' && Log.Level) {
        Log.setLevel(Log.Level.NONE);
      }
      const yt = await this._createInnertube({
        client_type: ClientType.TV,
        retrieve_player: false
      });
      if (generation !== this._generation) return null;

      this._credentials = credentials;
      this._attachListeners(yt, generation);
      await yt.session.signIn(credentials);
      if (generation !== this._generation) {
        this._detachListeners(yt);
        return null;
      }

      const info = await yt.account.getInfo();
      if (generation !== this._generation) {
        this._detachListeners(yt);
        return null;
      }

      const account = extractTvAccountFromInfo(info);

      const expiresAtMs = credentials.expiry_date ? new Date(credentials.expiry_date).getTime() : (Number.isFinite(tokensOrCredentials?.expiresAt) ? tokensOrCredentials.expiresAt : null);
      if (options.persist !== false && this._filePath && this._safeStorage) {
        try {
          writeTvOAuthVault({
            filePath: this._filePath,
            safeStorage: this._safeStorage,
            payload: {
              version: 1,
              authMode: 'yt_tv_device_oauth',
              accessToken: credentials.access_token,
              refreshToken: credentials.refresh_token || null,
              expiresAt: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
              scope: credentials.scope || tokensOrCredentials?.scope || null,
              tokenType: credentials.token_type || tokensOrCredentials?.tokenType || 'Bearer',
              account,
              capabilities: YTM_TV_OAUTH_CAPABILITIES,
              limitations: [...YTM_TV_OAUTH_LIMITATIONS],
              updatedAt: Date.now()
            }
          });
        } catch (persistErr) {
          this._detachListeners(yt);
          this._yt = null;
          this._account = null;
          throw persistErr;
        }
      }

      if (generation !== this._generation) {
        this._detachListeners(yt);
        return null;
      }

      this._yt = yt;
      this._account = account;
      this._lastStatus = {
        connected: true,
        status: 'READY_CONNECTED',
        code: null,
        error: null,
        diagnosticCategory: null,
        recoveryRequired: false,
        account,
        authMode: 'yt_tv_device_oauth',
        capabilities: YTM_TV_OAUTH_CAPABILITIES,
        limitations: [...YTM_TV_OAUTH_LIMITATIONS]
      };
      return { yt, account };
    };

    const promise = runInit();
    this._initPromise = promise;
    try {
      return await promise;
    } finally {
      if (this._initPromise === promise) {
        this._initPromise = null;
      }
    }
  }

  async restoreAndVerifySession() {
    if (this._initPromise) {
      try {
        await this._initPromise;
      } catch (_) {}
      if (this._lastStatus && this._lastStatus.connected && this._yt) {
        return this._lastStatus;
      }
    }

    if (!this._filePath || !this._safeStorage) {
      this._lastStatus = {
        connected: false,
        status: 'SIGNED_OUT',
        code: null,
        error: null,
        diagnosticCategory: null,
        recoveryRequired: false,
        account: null,
        authMode: 'yt_tv_device_oauth'
      };
      return this._lastStatus;
    }

    const vault = readTvOAuthVault({ filePath: this._filePath, safeStorage: this._safeStorage });
    if (!vault || vault.status === 'MISSING') {
      this._lastStatus = {
        connected: false,
        status: 'SIGNED_OUT',
        code: null,
        error: null,
        diagnosticCategory: null,
        recoveryRequired: false,
        account: null,
        authMode: 'yt_tv_device_oauth'
      };
      return this._lastStatus;
    }
    if (vault.status === 'SECURE_STORAGE_UNAVAILABLE') {
      this._lastStatus = {
        connected: false,
        status: 'SECURE_STORAGE_UNAVAILABLE',
        code: 'SECURE_STORAGE_UNAVAILABLE',
        error: vault.error || 'OS secure storage is unavailable.',
        diagnosticCategory: 'VAULT_RECOVERY',
        recoveryRequired: false,
        account: null,
        authMode: 'yt_tv_device_oauth'
      };
      return this._lastStatus;
    }
    if (vault.status === 'CORRUPTED_VAULT') {
      this._lastStatus = {
        connected: false,
        status: 'CORRUPTED_VAULT',
        code: 'CORRUPTED_VAULT',
        error: vault.error || 'ytm-tv-oauth.enc is corrupted.',
        diagnosticCategory: 'VAULT_RECOVERY',
        recoveryRequired: true,
        account: null,
        authMode: 'yt_tv_device_oauth'
      };
      return this._lastStatus;
    }

    const data = vault.data || {};
    const startDisposeGen = this._disposeGeneration;
    try {
      await this.initializeWithCredentials({
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        scope: data.scope,
        tokenType: data.tokenType
      }, { persist: false });
      if (this._disposeGeneration !== startDisposeGen) {
        return this._lastStatus;
      }
      return this._lastStatus;
    } catch (error) {
      if (this._disposeGeneration !== startDisposeGen) {
        return this._lastStatus;
      }
      const secrets = [data.accessToken, data.refreshToken];
      const diag = extractSafeTvVerifyErrorDiagnostics(error, secrets);
      const isRateLimited = error?.code === 'RATE_LIMITED' || diag.httpStatus === 429;
      const isExpired = !isRateLimited && (error?.code === 'EXPIRED' || diag.httpStatus === 401 || diag.httpStatus === 403);
      const isTransient = !isRateLimited && !isExpired && isTvTransientError(error);
      const statusCode = isRateLimited
        ? 'RATE_LIMITED'
        : (isExpired ? 'EXPIRED' : (isTransient ? 'TRANSIENT_ERROR' : (error?.code || 'ACCOUNT_VERIFY_FAILED')));
      this._lastStatus = {
        connected: false,
        status: statusCode,
        code: statusCode,
        error: diag.reason || sanitizeOAuthSecretText(error?.message || 'Verification failed.', secrets),
        diagnosticCategory: isExpired ? 'AUTH_FAILED' : (isTransient || isRateLimited ? 'NETWORK_ERROR' : 'AUTH_FAILED'),
        recoveryRequired: false,
        account: data.account || null,
        authMode: 'yt_tv_device_oauth'
      };
      return this._lastStatus;
    }
  }

  async verifySession() {
    return this.restoreAndVerifySession();
  }

  async getVerifiedStatus() {
    if (this._yt && this._lastStatus && this._lastStatus.connected) {
      return this._lastStatus;
    }
    if (this._lastStatus && this._lastStatus.status === 'PERSIST_FAILED') {
      return this._lastStatus;
    }
    return this.restoreAndVerifySession();
  }

  async getSession() {
    if (this._yt && this._lastStatus && this._lastStatus.connected) {
      return this._yt;
    }
    if (this._lastStatus && this._lastStatus.status === 'PERSIST_FAILED') {
      const err = new Error(this._lastStatus.error || 'Failed to persist refreshed YouTube TV credentials.');
      err.code = 'PERSIST_FAILED';
      throw err;
    }
    const status = await this.restoreAndVerifySession();
    if (!status.connected || !this._yt) {
      const err = new Error(status.error || 'YouTube TV session is not connected.');
      err.code = status.code || 'NOT_AUTHENTICATED';
      throw err;
    }
    return this._yt;
  }

  dispose() {
    this._generation++;
    this._disposeGeneration++;
    if (this._yt) {
      this._detachListeners(this._yt);
      this._yt = null;
    }
    this._initPromise = null;
    this._credentials = null;
    this._account = null;
  }

  async disconnect() {
    const token = this._credentials?.access_token || this._credentials?.refresh_token || null;
    this.dispose();
    this._lastStatus = {
      connected: false,
      status: 'SIGNED_OUT',
      code: null,
      error: null,
      diagnosticCategory: null,
      recoveryRequired: false,
      account: null,
      authMode: 'yt_tv_device_oauth'
    };
    if (this._filePath) {
      removeTvOAuthVault(this._filePath);
    }
    if (token) {
      try { await this._revokeToken(token); } catch (_) {}
    }
  }
}

function extractTvArtistNames(item) {
  if (!item || typeof item !== 'object') return [];
  const collectFromList = (list) => {
    const arr = normalizeObservedArray(list);
    const out = [];
    for (const entry of arr) {
      let name = '';
      if (typeof entry === 'string') {
        name = extractAccountText(entry);
      } else if (entry && typeof entry === 'object') {
        name = extractAccountText(entry.name) || extractAccountText(entry.text) || extractAccountText(entry);
      }
      if (name && !out.includes(name)) {
        out.push(name);
      }
    }
    return out;
  };

  // 1. Prefer item.artists[] (MusicResponsiveListItem song)
  const fromArtists = collectFromList(item.artists);
  if (fromArtists.length > 0) return fromArtists;

  // 2. Fallback to item.authors[] (MusicResponsiveListItem video)
  const fromAuthors = collectFromList(item.authors);
  if (fromAuthors.length > 0) return fromAuthors;

  // 3. Fallback to item.author (PlaylistVideo / Author)
  if (item.author !== undefined && item.author !== null) {
    let singleAuthor = '';
    if (typeof item.author === 'string') {
      singleAuthor = extractAccountText(item.author);
    } else if (typeof item.author === 'object') {
      singleAuthor = extractAccountText(item.author.name) || extractAccountText(item.author);
    }
    if (singleAuthor) return [singleAuthor];
  }

  // 4. Fallback to metadata.metadata_rows ONLY when artists/authors unavailable
  const rows = normalizeObservedArray(
    item.metadata?.metadata?.metadata_rows || item.metadata?.metadata_rows
  );
  for (const row of rows) {
    const parts = normalizeObservedArray(row?.metadata_parts);
    for (const part of parts) {
      const candidate = extractAccountText(part?.text ?? part);
      if (candidate) return [candidate];
    }
  }
  return [];
}

function mapTvPlaylistItemToTrack(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.content_type === 'string' && item.content_type.trim()) {
    const ct = item.content_type.trim().toUpperCase();
    if (ct === 'PLAYLIST' || ct === 'ALBUM' || ct === 'PODCAST' || ct === 'SHOW' || ct === 'COURSE' || ct === 'CHANNEL') {
      return null;
    }
  }
  const rawId = item.id
    ?? item.video_id
    ?? item.content_id
    ?? item.endpoint?.payload?.videoId
    ?? item.renderer_context?.command_context?.on_tap?.payload?.videoId
    ?? null;
  const videoId = extractAccountText(typeof rawId === 'number' ? String(rawId) : rawId);
  const title = extractAccountText(item.title) || extractAccountText(item.metadata?.title);
  if (!videoId || !title) return null;

  const artistNames = extractTvArtistNames(item);
  const artist = artistNames.length > 0 ? artistNames.join(', ') : 'Unknown Artist';
  const rawDuration = typeof item.duration === 'number' ? item.duration : item.duration?.seconds;
  const duration = (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0)
    ? rawDuration
    : null;
  const thumbnail = extractTvThumbnailUrl(item);

  return {
    id: videoId,
    videoId,
    title,
    artist,
    artists: artistNames,
    duration,
    thumbnail,
    cover: thumbnail,
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
    source: 'yt_tv_device_oauth',
    platform: 'ytmusic'
  };
}

function parseRawCountValue(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return (Number.isFinite(raw) && raw >= 0) ? Math.floor(raw) : null;
  }
  const text = extractAccountText(raw);
  if (!text) return null;
  const match = text.match(/^\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\s+(?:videos?|songs?|tracks?|items?|episodes?|playlists?|bài(?:\s*hát)?|bản\s*nhạc))?\s*$/i);
  if (!match) return null;
  const num = Number(match[1].replace(/,/g, ''));
  return (Number.isSafeInteger(num) && num >= 0) ? num : null;
}

function parseTvPlaylistCount(playlistOrValue, hydrationState = null) {
  if (playlistOrValue !== null && playlistOrValue !== undefined) {
    const isPrimitiveOrText = typeof playlistOrValue !== 'object'
      || typeof playlistOrValue.text === 'string'
      || Array.isArray(playlistOrValue.runs)
      || typeof playlistOrValue.simpleText === 'string'
      || (playlistOrValue.toString !== Object.prototype.toString
        && playlistOrValue.video_count === undefined
        && playlistOrValue.item_count === undefined
        && playlistOrValue.trackCount === undefined
        && playlistOrValue.track_count === undefined
        && playlistOrValue.video_count_short === undefined
        && playlistOrValue.info === undefined);

    if (isPrimitiveOrText) {
      const direct = parseRawCountValue(playlistOrValue);
      if (direct !== null) return direct;
    } else {
      const candidates = [
        playlistOrValue.video_count,
        playlistOrValue.item_count,
        playlistOrValue.trackCount,
        playlistOrValue.track_count,
        playlistOrValue.video_count_short,
        playlistOrValue.info?.total_items
      ];
      for (const candidate of candidates) {
        const parsed = parseRawCountValue(candidate);
        if (parsed !== null) return parsed;
      }

      const overlaySources = [
        playlistOrValue.content_image?.primary_thumbnail?.overlays,
        playlistOrValue.content_image?.overlays,
        playlistOrValue.thumbnail_overlays
      ];
      for (const overlays of overlaySources) {
        for (const overlay of normalizeObservedArray(overlays)) {
          const badges = normalizeObservedArray(overlay?.badges);
          for (const badge of badges) {
            const badgeText = extractAccountText(badge?.text ?? badge);
            if (badgeText && /\b(?:videos?|songs?|tracks?|items?)\b/i.test(badgeText)) {
              const parsed = parseRawCountValue(badgeText);
              if (parsed !== null) return parsed;
            }
          }
        }
      }

      const rows = normalizeObservedArray(
        playlistOrValue.metadata?.metadata?.metadata_rows || playlistOrValue.metadata?.metadata_rows
      );
      for (const row of rows) {
        for (const part of normalizeObservedArray(row?.metadata_parts)) {
          const partText = extractAccountText(part?.text ?? part);
          if (partText && /\b(?:videos?|songs?|tracks?|items?)\b/i.test(partText)) {
            const parsed = parseRawCountValue(partText);
            if (parsed !== null) return parsed;
          }
        }
      }
    }
  }

  if (
    hydrationState
    && hydrationState.tracksHydrated === true
    && hydrationState.complete === true
    && !hydrationState.hasMore
    && Array.isArray(hydrationState.tracks)
  ) {
    return hydrationState.tracks.length;
  }

  return null;
}

function isValidTvArtistString(val) {
  return Boolean(
    typeof val === 'string'
    && val.trim()
    && val.trim() !== 'Unknown Artist'
    && !isPlaceholderAccountText(val)
  );
}

function mergeTvTrackIntoList(tracks, seenIndexById, mapped) {
  const normId = String(mapped.videoId || mapped.id || '').trim();
  if (!normId) return;
  if (!seenIndexById.has(normId)) {
    seenIndexById.set(normId, tracks.length);
    tracks.push({
      ...mapped,
      id: normId,
      videoId: normId,
      artists: Array.isArray(mapped.artists) ? [...mapped.artists] : []
    });
    return;
  }
  const idx = seenIndexById.get(normId);
  const existing = tracks[idx];
  const next = { ...existing };

  if (!isValidTvArtistString(existing.artist) && isValidTvArtistString(mapped.artist)) {
    const incomingArtists = Array.isArray(mapped.artists)
      ? mapped.artists.filter((name) => isValidTvArtistString(name))
      : [];
    next.artist = mapped.artist;
    next.artists = incomingArtists.length > 0 ? incomingArtists : [mapped.artist];
  }
  const existingThumb = existing.thumbnail || existing.cover || '';
  const incomingThumb = mapped.thumbnail || mapped.cover || '';
  if (!existingThumb && incomingThumb) {
    next.thumbnail = incomingThumb;
    next.cover = incomingThumb;
  } else if (existing.thumbnail && !existing.cover) {
    next.cover = existing.thumbnail;
  } else if (existing.cover && !existing.thumbnail) {
    next.thumbnail = existing.cover;
  }
  const existingDurValid = typeof existing.duration === 'number' && Number.isFinite(existing.duration) && existing.duration > 0;
  const incomingDurValid = typeof mapped.duration === 'number' && Number.isFinite(mapped.duration) && mapped.duration > 0;
  if (!existingDurValid && incomingDurValid) {
    next.duration = mapped.duration;
  }
  tracks[idx] = next;
}

function normalizeTvFatalError(err, ctx = null) {
  const signal = ctx && ctx.signal ? ctx.signal : null;
  if ((signal && signal.aborted) || err?.code === 'CANCELLED' || err?.name === 'AbortError') {
    const out = new Error('Library sync was cancelled.');
    out.code = 'CANCELLED';
    return out;
  }
  if (
    err?.code === 'ACCOUNT_CHANGED'
    || err?.code === 'CORRUPTED_VAULT'
    || err?.code === 'SECURE_STORAGE_UNAVAILABLE'
    || err?.code === 'PERSIST_FAILED'
    || err?.code === 'ACCOUNT_VERIFY_FAILED'
    || err?.code === 'ACCOUNT_PROFILE_UNAVAILABLE'
  ) {
    return err;
  }
  const httpStatus = extractTvHttpStatus(err);
  if (err?.code === 'RATE_LIMITED' || httpStatus === 429) {
    const out = new Error(sanitizeOAuthSecretText(err?.message || 'YouTube TV rate limit reached (HTTP 429).'));
    out.code = 'RATE_LIMITED';
    out.httpStatus = 429;
    if (err?.retryAfter !== undefined) out.retryAfter = err.retryAfter;
    return out;
  }
  if (err?.code === 'EXPIRED' || httpStatus === 401 || httpStatus === 403) {
    const out = new Error(sanitizeOAuthSecretText(err?.message || 'YouTube TV session expired.'));
    out.code = 'EXPIRED';
    out.httpStatus = httpStatus || 401;
    return out;
  }
  return null;
}

async function collectPlaylistTracksWithContinuation(initialPlaylist, maxPages = 50, ctx = null) {
  const tracks = [];
  const seenIndexById = new Map();
  let page = initialPlaylist;
  let pageCount = 0;
  const checkActive = ctx && typeof ctx.checkActive === 'function' ? ctx.checkActive : null;
  const runCheckActive = () => {
    if (ctx && ctx.signal && ctx.signal.aborted) {
      const err = new Error('Library sync was cancelled.');
      err.code = 'CANCELLED';
      throw err;
    }
    if (checkActive) checkActive();
  };

  if (!page || typeof page !== 'object') {
    return {
      tracks,
      pagesFetched: 0,
      hasMore: false,
      complete: false,
      incompleteReason: 'PLAYLIST_UNAVAILABLE',
      warning: 'Playlist response was missing.'
    };
  }

  while (page && pageCount < maxPages) {
    runCheckActive();
    const items = normalizeObservedArray(page.items);
    for (const item of items) {
      const mapped = mapTvPlaylistItemToTrack(item);
      if (mapped) mergeTvTrackIntoList(tracks, seenIndexById, mapped);
    }
    pageCount++;
    if (page.has_continuation === true && typeof page.getContinuation !== 'function') {
      return {
        tracks,
        pagesFetched: pageCount,
        hasMore: true,
        complete: false,
        incompleteReason: 'CONTINUATION_UNAVAILABLE',
        warning: 'Playlist continuation is unavailable for remaining tracks.'
      };
    }
    if (!page.has_continuation) {
      return {
        tracks,
        pagesFetched: pageCount,
        hasMore: false,
        complete: true,
        incompleteReason: null,
        warning: null
      };
    }
    if (pageCount >= maxPages) {
      return {
        tracks,
        pagesFetched: pageCount,
        hasMore: true,
        complete: false,
        incompleteReason: 'MAX_PAGES_REACHED',
        warning: `Playlist tracks truncated at ${maxPages} pages.`
      };
    }
    runCheckActive();
    try {
      const nextPage = await page.getContinuation();
      runCheckActive();
      if (!nextPage || typeof nextPage !== 'object') {
        return {
          tracks,
          pagesFetched: pageCount,
          hasMore: true,
          complete: false,
          incompleteReason: 'CONTINUATION_UNAVAILABLE',
          warning: 'Playlist continuation returned no page.'
        };
      }
      page = nextPage;
    } catch (contErr) {
      const fatal = normalizeTvFatalError(contErr, ctx);
      if (fatal) throw fatal;
      return {
        tracks,
        pagesFetched: pageCount,
        hasMore: true,
        complete: false,
        incompleteReason: 'CONTINUATION_FAILED',
        warning: sanitizeOAuthSecretText(contErr?.message || 'Playlist continuation failed.')
      };
    }
  }

  return {
    tracks,
    pagesFetched: pageCount,
    hasMore: Boolean(page && page.has_continuation),
    complete: !(page && page.has_continuation),
    incompleteReason: (page && page.has_continuation) ? 'MAX_PAGES_REACHED' : null,
    warning: (page && page.has_continuation) ? `Playlist tracks truncated at ${maxPages} pages.` : null
  };
}

function classifyTvLibraryError(err) {
  const httpStatus = extractTvHttpStatus(err);
  const rawCode = (err && err.code) || null;
  if (rawCode === 'CANCELLED' || err?.name === 'AbortError') {
    return { status: 499, httpStatus: 499, errorCode: 'CANCELLED' };
  }
  if (rawCode === 'ACCOUNT_CHANGED') {
    return { status: 409, httpStatus: 409, errorCode: 'ACCOUNT_CHANGED' };
  }
  if (rawCode === 'RATE_LIMITED' || httpStatus === 429) {
    const out = { status: 429, httpStatus: 429, errorCode: 'RATE_LIMITED' };
    if (err && err.retryAfter !== undefined) out.retryAfter = err.retryAfter;
    return out;
  }
  if (
    rawCode === 'SECURE_STORAGE_UNAVAILABLE'
    || rawCode === 'CORRUPTED_VAULT'
    || rawCode === 'PERSIST_FAILED'
    || rawCode === 'ACCOUNT_PERSISTENCE_FAILED'
  ) {
    return {
      status: 500,
      httpStatus: 500,
      errorCode: rawCode === 'ACCOUNT_PERSISTENCE_FAILED' ? 'PERSIST_FAILED' : rawCode
    };
  }
  if (rawCode === 'ACCOUNT_VERIFY_FAILED' || rawCode === 'ACCOUNT_PROFILE_UNAVAILABLE') {
    return { status: 502, httpStatus: 502, errorCode: rawCode };
  }
  if (rawCode === 'EXPIRED' || httpStatus === 401 || httpStatus === 403) {
    return { status: 401, httpStatus: 401, errorCode: 'EXPIRED' };
  }
  if (isTvTransientError(err)) {
    return { status: 503, httpStatus: 503, errorCode: 'TRANSIENT_ERROR' };
  }
  return { status: 401, httpStatus: 401, errorCode: rawCode || 'NOT_AUTHENTICATED' };
}

function resolveVerifiedTvAccountId(sessionManager) {
  const raw = sessionManager?._account?.id || sessionManager?._lastStatus?.account?.id || null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'unknown' || isPlaceholderAccountText(trimmed)) return null;
  return trimmed;
}

function isSupportedTvPlaylistNode(pl) {
  if (!pl || typeof pl !== 'object') return false;
  if (pl.type === 'GridShow' || pl.constructor?.type === 'GridShow' || (typeof pl.is === 'function' && pl.is('GridShow'))) {
    return false;
  }
  if (typeof pl.content_type === 'string' && pl.content_type.trim()) {
    if (pl.content_type.trim().toUpperCase() !== 'PLAYLIST') return false;
  }
  if (typeof pl.item_type === 'string' && pl.item_type.trim()) {
    if (pl.item_type.trim().toLowerCase() !== 'playlist') return false;
  }
  return true;
}

async function fetchTvLibrary(sessionManager, options = {}) {
  const doLikes = options.doLikes !== false;
  const doPlaylists = options.doPlaylists !== false;
  const includePlaylistTracks = Boolean(options.includePlaylistTracks);
  const expectedAccountId = typeof options.expectedAccountId === 'string' && options.expectedAccountId.trim()
    ? options.expectedAccountId.trim()
    : null;
  const signal = options.signal || null;
  const maxPlaylistPages = Number.isFinite(options.maxPlaylistPages) && options.maxPlaylistPages > 0 ? options.maxPlaylistPages : 20;
  const maxTrackPages = Number.isFinite(options.maxTrackPages) && options.maxTrackPages > 0 ? options.maxTrackPages : 50;

  let startGeneration;
  let sessionEstablished = false;
  const checkActive = () => {
    if (signal && signal.aborted) {
      const err = new Error('Library sync was cancelled.');
      err.code = 'CANCELLED';
      throw err;
    }
    if (startGeneration !== undefined && typeof sessionManager?._generation === 'number' && sessionManager._generation !== startGeneration) {
      const err = new Error('YouTube TV session changed during library sync.');
      err.code = 'ACCOUNT_CHANGED';
      throw err;
    }
    const currentAccId = resolveVerifiedTvAccountId(sessionManager);
    if (expectedAccountId) {
      if (currentAccId && currentAccId !== expectedAccountId) {
        const err = new Error('YouTube TV account changed during library sync.');
        err.code = 'ACCOUNT_CHANGED';
        throw err;
      }
      if (sessionEstablished && !currentAccId) {
        const err = new Error('Verified YouTube TV account identity is unavailable.');
        err.code = 'ACCOUNT_VERIFY_FAILED';
        throw err;
      }
    }
  };

  let yt;
  try {
    checkActive();
    yt = await sessionManager.getSession();
    startGeneration = typeof sessionManager?._generation === 'number' ? sessionManager._generation : undefined;
    sessionEstablished = true;
    checkActive();
  } catch (err) {
    if (signal && signal.aborted) {
      return {
        success: false,
        status: 499,
        httpStatus: 499,
        errorCode: 'CANCELLED',
        error: 'Library sync was cancelled.'
      };
    }
    const classified = classifyTvLibraryError(err);
    return {
      success: false,
      ...classified,
      error: sanitizeOAuthSecretText(err?.message || 'YouTube TV session is not authenticated.')
    };
  }

  let likedTracks = [];
  let playlists = [];
  const warnings = [];
  let partial = false;
  let likesPrimaryFailed = false;
  let playlistsPrimaryFailed = false;
  let hadTransientFailure = false;
  const ctx = { checkActive, signal };

  if (doLikes) {
    try {
      checkActive();
      const likedPlaylist = await yt.getPlaylist('LM');
      checkActive();
      const likedResult = await collectPlaylistTracksWithContinuation(likedPlaylist, maxTrackPages, ctx);
      likedTracks = likedResult.tracks;
      if (!likedResult.complete) {
        partial = true;
        warnings.push(likedResult.warning || `Liked tracks truncated at ${likedResult.pagesFetched} pages.`);
      }
    } catch (err) {
      const fatal = normalizeTvFatalError(err, ctx);
      if (fatal) {
        const classified = classifyTvLibraryError(fatal);
        return { success: false, ...classified, error: sanitizeOAuthSecretText(fatal.message) };
      }
      likesPrimaryFailed = true;
      if (isTvTransientError(err)) hadTransientFailure = true;
      partial = true;
      warnings.push(`Liked tracks unavailable: ${sanitizeOAuthSecretText(err?.message || 'fetch failed')}`);
    }
  }

  if (doPlaylists) {
    const seenPlaylistIds = new Set();
    let fetchedFirstFeedPage = false;
    try {
      checkActive();
      let feed = await yt.getPlaylists();
      fetchedFirstFeedPage = Boolean(feed && typeof feed === 'object');
      let pageCount = 0;
      while (feed && pageCount < maxPlaylistPages) {
        checkActive();
        const rawPlaylists = normalizeObservedArray(feed?.playlists);
        for (const pl of rawPlaylists) {
          checkActive();
          if (!isSupportedTvPlaylistNode(pl)) continue;
          const rawId = pl.id
            || pl.content_id
            || pl.endpoint?.payload?.browseId
            || pl.renderer_context?.command_context?.on_tap?.payload?.browseId
            || null;
          const plId = rawId ? String(rawId).trim().replace(/^VL/, '') : null;
          if (!plId || isAutoPlaylistId(plId) || seenPlaylistIds.has(plId)) continue;
          seenPlaylistIds.add(plId);

          const plTitle = extractAccountText(pl.title) || extractAccountText(pl.metadata?.title) || 'Untitled Playlist';
          const plThumb = extractTvThumbnailUrl(pl);
          let tracks = [];
          let tracksHydrated = false;
          let complete = false;
          let failed = false;
          let continuationRemaining = false;
          let hasMore = false;

          if (includePlaylistTracks) {
            try {
              const fullPl = await yt.getPlaylist(plId);
              checkActive();
              const plResult = await collectPlaylistTracksWithContinuation(fullPl, maxTrackPages, ctx);
              tracks = plResult.tracks;
              hasMore = Boolean(plResult.hasMore);
              complete = plResult.complete === true;
              continuationRemaining = hasMore;
              tracksHydrated = complete;
              if (!complete) {
                partial = true;
                warnings.push(
                  plResult.warning
                    ? `Playlist ${plId}: ${plResult.warning}`
                    : `Playlist ${plId} tracks truncated at ${plResult.pagesFetched} pages.`
                );
              }
            } catch (plErr) {
              const fatal = normalizeTvFatalError(plErr, ctx);
              if (fatal) throw fatal;
              partial = true;
              failed = true;
              complete = false;
              tracksHydrated = false;
              warnings.push(`Playlist ${plId} tracks unavailable: ${sanitizeOAuthSecretText(plErr?.message || 'fetch failed')}`);
            }
          }

          const trackCount = parseTvPlaylistCount(pl, {
            tracks,
            tracksHydrated,
            complete,
            hasMore
          });

          playlists.push({
            id: plId,
            name: plTitle,
            title: plTitle,
            trackCount,
            tracks,
            cover: plThumb,
            thumbnail: plThumb,
            tracksHydrated,
            complete,
            failed,
            continuationRemaining,
            source: 'yt_tv_device_oauth'
          });
        }
        pageCount++;
        if (feed.has_continuation === true && typeof feed.getContinuation !== 'function') {
          partial = true;
          warnings.push('Playlist feed continuation unavailable: missing continuation loader.');
          break;
        }
        if (!feed.has_continuation) {
          feed = null;
          break;
        }
        if (pageCount >= maxPlaylistPages) {
          partial = true;
          warnings.push(`Playlist feed truncated at ${maxPlaylistPages} pages.`);
          break;
        }
        checkActive();
        try {
          const nextFeed = await feed.getContinuation();
          checkActive();
          if (!nextFeed || typeof nextFeed !== 'object') {
            partial = true;
            warnings.push('Playlist feed continuation returned no page.');
            break;
          }
          feed = nextFeed;
        } catch (contErr) {
          const fatal = normalizeTvFatalError(contErr, ctx);
          if (fatal) throw fatal;
          partial = true;
          warnings.push(`Playlist feed continuation unavailable: ${sanitizeOAuthSecretText(contErr?.message || 'fetch failed')}`);
          break;
        }
      }
    } catch (err) {
      const fatal = normalizeTvFatalError(err, ctx);
      if (fatal) {
        const classified = classifyTvLibraryError(fatal);
        return { success: false, ...classified, error: sanitizeOAuthSecretText(fatal.message) };
      }
      if (!fetchedFirstFeedPage) playlistsPrimaryFailed = true;
      if (isTvTransientError(err)) hadTransientFailure = true;
      partial = true;
      warnings.push(`Playlists unavailable: ${sanitizeOAuthSecretText(err?.message || 'fetch failed')}`);
    }
  }

  try {
    checkActive();
  } catch (err) {
    const classified = classifyTvLibraryError(err);
    return { success: false, ...classified, error: sanitizeOAuthSecretText(err.message) };
  }

  const allPrimaryFailed = (doLikes || doPlaylists)
    && (!doLikes || likesPrimaryFailed)
    && (!doPlaylists || playlistsPrimaryFailed);

  if ((allPrimaryFailed || (partial && likedTracks.length === 0 && playlists.length === 0 && (likesPrimaryFailed || playlistsPrimaryFailed)))) {
    if (hadTransientFailure) {
      return {
        success: false,
        status: 503,
        httpStatus: 503,
        errorCode: 'TRANSIENT_ERROR',
        error: warnings.join('; ') || 'Temporary network error fetching YouTube TV library.'
      };
    }
    return {
      success: false,
      status: 502,
      httpStatus: 502,
      errorCode: 'TV_LIBRARY_FETCH_FAILED',
      error: warnings.join('; ') || 'Failed to fetch YouTube TV library.'
    };
  }

  return {
    success: true,
    authMode: 'yt_tv_device_oauth',
    accountId: resolveVerifiedTvAccountId(sessionManager),
    likedTracks,
    likes: likedTracks,
    liked: likedTracks,
    playlists,
    albums: [],
    savedAlbums: [],
    partial,
    warnings,
    capabilities: YTM_TV_OAUTH_CAPABILITIES,
    limitations: [...YTM_TV_OAUTH_LIMITATIONS]
  };
}

module.exports = {
  YtmTvDeviceAuth,
  YtmTvSessionManager,
  OAUTH_IPC_CHANNELS,
  YTM_TV_PHASE_COPY,
  YTM_TV_OAUTH_CAPABILITIES,
  YTM_TV_OAUTH_LIMITATIONS,
  YT_TV_DEVICE_CODE_URL,
  YT_TV_TOKEN_URL,
  YT_TV_REVOKE_URL,
  YT_TV_ACTIVATE_BASE_URL,
  getTvClientIdentity,
  refreshAccessToken,
  revokeToken,
  extractTvAccountFromInfo,
  fetchTvAccount,
  fetchTvLibrary,
  classifyTvLibraryError,
  mapTvPlaylistItemToTrack,
  parseTvPlaylistCount,
  isAutoPlaylistId,
  collectPlaylistTracksWithContinuation,
  readTvOAuthVault,
  writeTvOAuthVault,
  removeTvOAuthVault,
  sanitizeOAuthSecretText
};
