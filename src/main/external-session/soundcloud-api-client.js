// src/main/external-session/soundcloud-api-client.js
// language: JavaScript (CommonJS) / file: src/main/external-session/soundcloud-api-client.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const DEFAULT_SOUNDCLOUD_API_BASE_URL = 'https://api.soundcloud.com';
const DEFAULT_ALLOWED_API_HOSTS = Object.freeze(['api.soundcloud.com']);
const DEFAULT_TIMEOUT_MS = 15000;
const FORBIDDEN_CREDENTIAL_QUERY_PARAMS = new Set(['oauth_token', 'access_token']);

function createSoundCloudApiError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.provider = 'soundcloud';
  if (extra.httpStatus !== undefined) err.httpStatus = extra.httpStatus;
  if (extra.retryAfterMs !== undefined) err.retryAfterMs = extra.retryAfterMs;
  if (extra.isTransient !== undefined) err.isTransient = Boolean(extra.isTransient);
  if (extra.reason !== undefined) err.reason = extra.reason;
  return err;
}

function parseRetryAfterMs(headerValue, nowFn = () => Date.now()) {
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

function buildAllowedHostSet(allowedHosts) {
  const source = Array.isArray(allowedHosts) && allowedHosts.length > 0
    ? allowedHosts
    : DEFAULT_ALLOWED_API_HOSTS;
  const set = new Set();
  for (const host of source) {
    if (typeof host === 'string' && host.trim()) {
      set.add(host.trim().toLowerCase());
    }
  }
  return set.size > 0 ? set : new Set(DEFAULT_ALLOWED_API_HOSTS);
}

function validateSoundCloudApiUrl(rawUrl, allowedHosts = DEFAULT_ALLOWED_API_HOSTS) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw createSoundCloudApiError('INVALID_API_URL', 'SoundCloud API URL must be a non-empty string');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    throw createSoundCloudApiError('INVALID_API_URL', 'Invalid SoundCloud API URL');
  }

  if (parsed.protocol !== 'https:') {
    throw createSoundCloudApiError('INVALID_API_URL', 'SoundCloud API URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw createSoundCloudApiError('INVALID_API_URL', 'SoundCloud API URL must not include embedded credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw createSoundCloudApiError('INVALID_API_URL', 'SoundCloud API URL must use the default HTTPS port');
  }

  const hostSet = allowedHosts instanceof Set ? allowedHosts : buildAllowedHostSet(allowedHosts);
  if (!hostSet.has(parsed.hostname.toLowerCase())) {
    throw createSoundCloudApiError('INVALID_API_URL', 'SoundCloud API URL host is not allowlisted');
  }

  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_CREDENTIAL_QUERY_PARAMS.has(key.toLowerCase())) {
      throw createSoundCloudApiError('INVALID_API_URL', 'Credentials must not be passed in query parameters');
    }
  }

  return parsed.toString();
}

function normalizeAccessToken(accessToken) {
  if (typeof accessToken !== 'string') {
    throw createSoundCloudApiError('AUTH_REQUIRED', 'SoundCloud access token is missing');
  }
  const trimmed = accessToken.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw createSoundCloudApiError('AUTH_REQUIRED', 'SoundCloud access token is invalid');
  }
  return trimmed;
}

function createComposedAbortSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  let onExternalAbort = null;

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;

  timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeout);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }

  if (externalSignal && typeof externalSignal === 'object') {
    if (externalSignal.aborted) {
      controller.abort();
    } else if (typeof externalSignal.addEventListener === 'function') {
      onExternalAbort = () => {
        controller.abort();
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    isExternallyAborted: () => Boolean(externalSignal && externalSignal.aborted && !timedOut),
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (onExternalAbort && externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
        onExternalAbort = null;
      }
    }
  };
}

function normalizePageSize(pageSize) {
  if (pageSize === undefined || pageSize === null) return null;
  const num = Number(pageSize);
  if (!Number.isFinite(num)) return null;
  return Math.max(1, Math.min(200, Math.floor(num)));
}

class SoundCloudApiClient {
  constructor(options = {}) {
    this.allowedHosts = buildAllowedHostSet(options.allowedHosts);
    const rawBaseUrl = options.baseUrl || DEFAULT_SOUNDCLOUD_API_BASE_URL;
    this.baseUrl = validateSoundCloudApiUrl(rawBaseUrl, this.allowedHosts).replace(/\/+$/, '');
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  }

  validateUrl(rawUrl) {
    return validateSoundCloudApiUrl(rawUrl, this.allowedHosts);
  }

  _buildEndpointUrl(endpointPath, queryParams = {}) {
    if (typeof endpointPath !== 'string' || !endpointPath.trim()) {
      throw createSoundCloudApiError('INVALID_API_URL', 'SoundCloud API endpoint path is invalid');
    }
    const trimmed = endpointPath.trim();
    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) || trimmed.startsWith('//')) {
      return this.validateUrl(trimmed);
    }
    const cleanPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    const url = new URL(`${this.baseUrl}${cleanPath}`);
    for (const [key, value] of Object.entries(queryParams)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    return this.validateUrl(url.toString());
  }

  _parsePaginatedResponse(data) {
    if (Array.isArray(data)) {
      return { items: data, nextHref: null };
    }
    if (!data || typeof data !== 'object') {
      throw createSoundCloudApiError('INVALID_RESPONSE', 'Unexpected SoundCloud paginated response format');
    }
    const items = Array.isArray(data.collection) ? data.collection : [];
    const rawNextHref = typeof data.next_href === 'string' ? data.next_href.trim() : '';
    const nextHref = rawNextHref ? this.validateUrl(rawNextHref) : null;
    return { items, nextHref };
  }

  async request(urlOrPath, accessToken, options = {}) {
    const token = normalizeAccessToken(accessToken);
    const targetUrl = typeof urlOrPath === 'string' && (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(urlOrPath.trim()) || urlOrPath.trim().startsWith('//'))
      ? this.validateUrl(urlOrPath)
      : this._buildEndpointUrl(urlOrPath, options.query);

    const method = typeof options.method === 'string' && options.method.trim()
      ? options.method.trim().toUpperCase()
      : 'GET';

    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : this.timeoutMs;
    const composed = createComposedAbortSignal(timeoutMs, options.signal);

    let res;
    try {
      res = await this.fetchImpl(targetUrl, {
        method,
        headers: {
          Authorization: `OAuth ${token}`,
          Accept: 'application/json'
        },
        redirect: 'error',
        signal: composed.signal
      });
    } catch (_) {
      if (composed.isExternallyAborted()) {
        throw createSoundCloudApiError('ABORTED', 'SoundCloud API request was cancelled', {
          isTransient: false,
          reason: 'ABORTED'
        });
      }
      if (composed.isTimedOut()) {
        throw createSoundCloudApiError('TRANSIENT_ERROR', 'SoundCloud API request timed out', {
          isTransient: true,
          reason: 'TIMEOUT'
        });
      }
      throw createSoundCloudApiError('TRANSIENT_ERROR', 'Network error while calling SoundCloud API', {
        isTransient: true,
        reason: 'NETWORK_ERROR'
      });
    } finally {
      composed.cleanup();
    }

    if (res.status === 401) {
      throw createSoundCloudApiError('AUTH_REQUIRED', 'SoundCloud authentication is required', {
        httpStatus: 401,
        isTransient: false
      });
    }

    if (res.status === 403) {
      throw createSoundCloudApiError('FORBIDDEN', 'SoundCloud denied access to this resource', {
        httpStatus: 403,
        isTransient: false
      });
    }

    if (res.status === 429) {
      const retryAfterHeader = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('retry-after')
        : null;
      throw createSoundCloudApiError('RATE_LIMITED', 'SoundCloud API rate limit reached', {
        httpStatus: 429,
        retryAfterMs: parseRetryAfterMs(retryAfterHeader, this.nowFn),
        isTransient: true
      });
    }

    if (res.status >= 500 && res.status <= 599) {
      throw createSoundCloudApiError('TRANSIENT_ERROR', `SoundCloud API returned HTTP ${res.status}`, {
        httpStatus: res.status,
        isTransient: true,
        reason: 'HTTP_5XX'
      });
    }

    if (!res.ok) {
      throw createSoundCloudApiError('API_ERROR', `SoundCloud API request failed with HTTP ${res.status}`, {
        httpStatus: res.status,
        isTransient: false
      });
    }

    if (res.status === 204) {
      return null;
    }

    try {
      return await res.json();
    } catch (_) {
      throw createSoundCloudApiError('INVALID_RESPONSE', 'SoundCloud API returned invalid JSON', {
        httpStatus: res.status,
        isTransient: false
      });
    }
  }

  async _getCollection(endpointPath, accessToken, options = {}) {
    const query = { linked_partitioning: 'true' };
    const pageSize = normalizePageSize(options.pageSize);
    if (pageSize !== null) {
      query.page_size = String(pageSize);
    }
    const data = await this.request(endpointPath, accessToken, {
      method: 'GET',
      query,
      signal: options.signal,
      timeoutMs: options.timeoutMs
    });
    return this._parsePaginatedResponse(data);
  }

  async getMe(accessToken, options = {}) {
    const data = await this.request('/me', accessToken, {
      method: 'GET',
      signal: options.signal,
      timeoutMs: options.timeoutMs
    });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw createSoundCloudApiError('INVALID_RESPONSE', 'Unexpected SoundCloud profile response format');
    }
    return data;
  }

  async getLikedTracks(accessToken, options = {}) {
    return await this._getCollection('/me/likes/tracks', accessToken, options);
  }

  async getLikedPlaylists(accessToken, options = {}) {
    return await this._getCollection('/me/likes/playlists', accessToken, options);
  }

  async getUserUploads(accessToken, options = {}) {
    return await this._getCollection('/me/tracks', accessToken, options);
  }

  async getUserPlaylists(accessToken, options = {}) {
    return await this._getCollection('/me/playlists', accessToken, options);
  }

  async fetchPage(nextHref, accessToken, options = {}) {
    const validatedUrl = this.validateUrl(nextHref);
    const data = await this.request(validatedUrl, accessToken, {
      method: 'GET',
      signal: options.signal,
      timeoutMs: options.timeoutMs
    });
    return this._parsePaginatedResponse(data);
  }
}

module.exports = {
  SoundCloudApiClient,
  DEFAULT_SOUNDCLOUD_API_BASE_URL,
  DEFAULT_ALLOWED_API_HOSTS,
  DEFAULT_TIMEOUT_MS,
  validateSoundCloudApiUrl,
  parseRetryAfterMs,
  createSoundCloudApiError
};
