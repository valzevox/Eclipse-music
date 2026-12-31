// src/main/external-session/soundcloud-session-api.js
// language: JavaScript (CommonJS) / file: src/main/external-session/soundcloud-session-api.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const API_HOST = 'api-v2.soundcloud.com';
const API_BASE_URL = `https://${API_HOST}`;
const SOUNDCLOUD_HOME_URL = 'https://soundcloud.com';
const ASSET_HOST = 'a-v2.sndcdn.com';
const DEFAULT_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGES = 30;
const MAX_LIKED_TRACKS = 500;
const MAX_PLAY_HISTORY = 100;
const MAX_PLAYLISTS = 200;
const MAX_ALBUMS = 200;
const MAX_PLAYLIST_TRACKS = 5000;
const TRACK_BATCH_SIZE = 50;
const MAX_SCRAPE_SCRIPTS = 8;

const FORBIDDEN_CREDENTIAL_QUERY_PARAMS = new Set([
  'oauth_token',
  'access_token',
  'refresh_token',
  'client_secret'
]);

const TOKEN_PATTERN = /^[A-Za-z0-9._\-]{16,4096}$/;
const REFRESH_PATTERN = /^[^\s;,"]{16,4096}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9]{16,64}$/;
const SCRAPE_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function createSoundCloudSessionApiError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.provider = 'soundcloud';
  if (extra.status !== undefined) {
    err.status = extra.status;
    err.httpStatus = extra.status;
  } else if (extra.httpStatus !== undefined) {
    err.status = extra.httpStatus;
    err.httpStatus = extra.httpStatus;
  }
  if (extra.retryAfterMs !== undefined) err.retryAfterMs = extra.retryAfterMs;
  if (extra.isTransient !== undefined) err.isTransient = Boolean(extra.isTransient);
  if (extra.reason !== undefined) err.reason = extra.reason;
  return err;
}

function stripOuterQuotes(value) {
  let out = value.trim();
  if (out.length >= 2 && ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("'") && out.endsWith("'")))) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function scTokenFrom(raw) {
  if (typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  const cookieMatch = candidate.match(/(?:^|;\s*)oauth_token=([^;]+)/i);
  if (cookieMatch) {
    candidate = cookieMatch[1].trim();
  }

  candidate = stripOuterQuotes(candidate);
  if (candidate.includes('%')) {
    try {
      candidate = decodeURIComponent(candidate).trim();
    } catch (_) {
      return null;
    }
    candidate = stripOuterQuotes(candidate);
  }

  if (/^OAuth\s+/i.test(candidate)) {
    candidate = stripOuterQuotes(candidate.replace(/^OAuth\s+/i, ''));
  }

  return TOKEN_PATTERN.test(candidate) ? candidate : null;
}

function scRefreshFrom(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return REFRESH_PATTERN.test(trimmed) ? trimmed : null;
}

function validateSoundCloudV2Url(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw createSoundCloudSessionApiError('INVALID_API_URL', 'SoundCloud API URL must be a non-empty string');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    throw createSoundCloudSessionApiError('INVALID_API_URL', 'Invalid SoundCloud API URL');
  }

  if (parsed.protocol !== 'https:') {
    throw createSoundCloudSessionApiError('INVALID_API_URL', 'SoundCloud API URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw createSoundCloudSessionApiError('INVALID_API_URL', 'SoundCloud API URL must not include embedded credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw createSoundCloudSessionApiError('INVALID_API_URL', 'SoundCloud API URL must use the default HTTPS port');
  }
  if (parsed.hostname.toLowerCase() !== API_HOST) {
    throw createSoundCloudSessionApiError('INVALID_API_URL', 'SoundCloud API URL host must be api-v2.soundcloud.com');
  }

  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_CREDENTIAL_QUERY_PARAMS.has(key.toLowerCase())) {
      throw createSoundCloudSessionApiError('INVALID_API_URL', 'Credentials must not be passed in query parameters');
    }
  }

  return parsed.toString();
}

function validateAssetScriptUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  if (parsed.hostname.toLowerCase() !== ASSET_HOST) return null;
  if (!parsed.pathname.startsWith('/assets/') || !parsed.pathname.endsWith('.js')) return null;
  return parsed.toString();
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

function createComposedAbortSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  let onExternalAbort = null;
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;

  const timer = setTimeout(() => {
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

function normalizeResourceId(rawId, label) {
  if (rawId === undefined || rawId === null) {
    throw createSoundCloudSessionApiError('INVALID_API_URL', `${label} is required`);
  }
  const str = String(rawId).trim();
  if (!str || !/^[A-Za-z0-9:_\-]+$/.test(str)) {
    throw createSoundCloudSessionApiError('INVALID_API_URL', `${label} is invalid`);
  }
  return encodeURIComponent(str);
}

function isTrackComplete(track) {
  return Boolean(
    track &&
    typeof track === 'object' &&
    typeof track.title === 'string' &&
    track.title.length > 0 &&
    track.user &&
    typeof track.user === 'object' &&
    typeof track.duration === 'number'
  );
}

function applyClientId(validatedUrl, clientId) {
  const parsed = new URL(validatedUrl);
  if (clientId && CLIENT_ID_PATTERN.test(clientId)) {
    parsed.searchParams.set('client_id', clientId);
  } else {
    parsed.searchParams.delete('client_id');
  }
  return validateSoundCloudV2Url(parsed.toString());
}

class SoundCloudSessionApi {
  constructor(options = {}) {
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
    this.clientIdTtlMs = Number.isFinite(options.clientIdTtlMs) && options.clientIdTtlMs > 0
      ? options.clientIdTtlMs
      : DEFAULT_CLIENT_ID_TTL_MS;
    this._injectedGetClientId = typeof options.getClientId === 'function' ? options.getClientId : null;
    this._injectedResetClientId = typeof options.resetClientId === 'function' ? options.resetClientId : null;

    this._clientId = null;
    this._clientIdExpiresAt = 0;
    this._clientIdInFlight = null;
  }

  validateUrl(rawUrl) {
    return validateSoundCloudV2Url(rawUrl);
  }

  resetClientId() {
    this._clientId = null;
    this._clientIdExpiresAt = 0;
    this._clientIdInFlight = null;
    if (this._injectedResetClientId) {
      try {
        this._injectedResetClientId();
      } catch (_) {}
    }
  }

  async _scrapeClientId(options = {}) {
    const composed = createComposedAbortSignal(options.timeoutMs || this.timeoutMs, options.signal);
    try {
      const homeRes = await this.fetchImpl(SOUNDCLOUD_HOME_URL, {
        method: 'GET',
        headers: { 'User-Agent': SCRAPE_USER_AGENT, Accept: 'text/html' },
        redirect: 'error',
        signal: composed.signal
      });
      if (!homeRes || !homeRes.ok) return null;
      const html = await homeRes.text();
      if (typeof html !== 'string' || !html) return null;

      const scriptUrls = [];
      const scriptRegex = /src=["'](https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js)["']/gi;
      let match;
      while ((match = scriptRegex.exec(html)) !== null) {
        const validated = validateAssetScriptUrl(match[1]);
        if (validated) scriptUrls.push(validated);
      }

      const startIndex = Math.max(0, scriptUrls.length - MAX_SCRAPE_SCRIPTS);
      for (let i = scriptUrls.length - 1; i >= startIndex; i--) {
        if (composed.signal.aborted) break;
        try {
          const jsRes = await this.fetchImpl(scriptUrls[i], {
            method: 'GET',
            headers: { 'User-Agent': SCRAPE_USER_AGENT },
            redirect: 'error',
            signal: composed.signal
          });
          if (!jsRes || !jsRes.ok) continue;
          const js = await jsRes.text();
          if (typeof js !== 'string' || !js) continue;
          const cidMatch = js.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{16,64})["']/) ||
            js.match(/["']client_id["']\s*:\s*["']([A-Za-z0-9]{16,64})["']/);
          if (cidMatch && CLIENT_ID_PATTERN.test(cidMatch[1])) {
            return cidMatch[1];
          }
        } catch (_) {}
      }
      return null;
    } catch (_) {
      return null;
    } finally {
      composed.cleanup();
    }
  }

  async getClientId(options = {}) {
    const force = Boolean(options.force);
    if (!force && this._clientId && this.nowFn() < this._clientIdExpiresAt) {
      return this._clientId;
    }
    if (!force && this._clientIdInFlight) {
      return await this._clientIdInFlight;
    }

    const job = (async () => {
      let resolved = null;
      if (this._injectedGetClientId) {
        try {
          resolved = await this._injectedGetClientId({ force, signal: options.signal });
        } catch (_) {
          resolved = null;
        }
      } else {
        resolved = await this._scrapeClientId(options);
      }
      const clean = typeof resolved === 'string' && CLIENT_ID_PATTERN.test(resolved.trim())
        ? resolved.trim()
        : null;
      if (clean) {
        this._clientId = clean;
        this._clientIdExpiresAt = this.nowFn() + this.clientIdTtlMs;
      }
      return clean;
    })();

    this._clientIdInFlight = job;
    try {
      return await job;
    } finally {
      if (this._clientIdInFlight === job) {
        this._clientIdInFlight = null;
      }
    }
  }

  _buildTargetUrl(urlOrPath, queryParams) {
    if (typeof urlOrPath !== 'string' || !urlOrPath.trim()) {
      throw createSoundCloudSessionApiError('INVALID_API_URL', 'SoundCloud API endpoint is invalid');
    }
    const trimmed = urlOrPath.trim();
    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) || trimmed.startsWith('//')) {
      return this.validateUrl(trimmed);
    }
    const cleanPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    const url = new URL(`${API_BASE_URL}${cleanPath}`);
    if (queryParams && typeof queryParams === 'object') {
      for (const [key, value] of Object.entries(queryParams)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return this.validateUrl(url.toString());
  }

  async _performFetch(url, token, options = {}) {
    const composed = createComposedAbortSignal(options.timeoutMs || this.timeoutMs, options.signal);
    try {
      return await this.fetchImpl(url, {
        method: options.method || 'GET',
        headers: {
          Authorization: `OAuth ${token}`,
          Accept: 'application/json'
        },
        redirect: 'error',
        signal: composed.signal
      });
    } catch (_) {
      if (composed.isExternallyAborted()) {
        throw createSoundCloudSessionApiError('ABORTED', 'SoundCloud API request was cancelled', {
          isTransient: false,
          reason: 'ABORTED'
        });
      }
      if (composed.isTimedOut()) {
        throw createSoundCloudSessionApiError('TRANSIENT_ERROR', 'SoundCloud API request timed out', {
          isTransient: true,
          reason: 'TIMEOUT'
        });
      }
      throw createSoundCloudSessionApiError('TRANSIENT_ERROR', 'Network error while calling SoundCloud API', {
        isTransient: true,
        reason: 'NETWORK_ERROR'
      });
    } finally {
      composed.cleanup();
    }
  }

  async request(urlOrPath, rawToken, options = {}) {
    const token = scTokenFrom(rawToken);
    if (!token) {
      throw createSoundCloudSessionApiError('AUTH', 'SoundCloud access token is missing or invalid', {
        status: 401,
        isTransient: false
      });
    }

    const baseUrl = this._buildTargetUrl(urlOrPath, options.query);
    const hasClientIdParam = new URL(baseUrl).searchParams.has('client_id');
    let activeClientId = hasClientIdParam ? null : await this.getClientId({ signal: options.signal, timeoutMs: options.timeoutMs });
    let targetUrl = hasClientIdParam ? baseUrl : applyClientId(baseUrl, activeClientId);

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this._performFetch(targetUrl, token, options);

      if (res.status === 401) {
        if (attempt === 0) {
          this.resetClientId();
          activeClientId = await this.getClientId({ force: true, signal: options.signal, timeoutMs: options.timeoutMs });
          targetUrl = applyClientId(baseUrl, activeClientId);
          continue;
        }
        throw createSoundCloudSessionApiError('AUTH', 'SoundCloud authentication rejected', {
          status: 401,
          isTransient: false
        });
      }

      if (res.status === 403) {
        if (attempt === 0) {
          this.resetClientId();
          activeClientId = await this.getClientId({ force: true, signal: options.signal, timeoutMs: options.timeoutMs });
          targetUrl = applyClientId(baseUrl, activeClientId);
          continue;
        }
        throw createSoundCloudSessionApiError('API_ERROR', 'SoundCloud denied access to this resource', {
          status: 403,
          isTransient: false
        });
      }

      if (res.status === 429) {
        const retryAfterHeader = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('retry-after')
          : null;
        throw createSoundCloudSessionApiError('RATE_LIMITED', 'SoundCloud API rate limit reached', {
          status: 429,
          retryAfterMs: parseRetryAfterMs(retryAfterHeader, this.nowFn),
          isTransient: true
        });
      }

      if (res.status >= 500 && res.status <= 599) {
        throw createSoundCloudSessionApiError('TRANSIENT_ERROR', `SoundCloud API returned HTTP ${res.status}`, {
          status: res.status,
          isTransient: true,
          reason: 'HTTP_5XX'
        });
      }

      if (!res.ok) {
        throw createSoundCloudSessionApiError('API_ERROR', `SoundCloud API request failed with HTTP ${res.status}`, {
          status: res.status,
          isTransient: false
        });
      }

      if (res.status === 204) return null;

      try {
        return await res.json();
      } catch (_) {
        throw createSoundCloudSessionApiError('INVALID_RESPONSE', 'SoundCloud API returned invalid JSON', {
          status: res.status,
          isTransient: false
        });
      }
    }

    throw createSoundCloudSessionApiError('API_ERROR', 'SoundCloud API request exhausted retries', {
      isTransient: false
    });
  }

  async _collectPages(initialPath, token, options = {}) {
    const maxItems = Number.isFinite(options.maxItems) && options.maxItems > 0 ? Math.floor(options.maxItems) : 500;
    const maxPages = Number.isFinite(options.maxPages) && options.maxPages > 0
      ? Math.min(MAX_PAGES, Math.floor(options.maxPages))
      : MAX_PAGES;
    const pageSize = Number.isFinite(options.pageSize) && options.pageSize > 0
      ? Math.min(200, Math.floor(options.pageSize))
      : DEFAULT_PAGE_SIZE;
    const unwrap = typeof options.unwrap === 'function' ? options.unwrap : (item) => item;
    const dedupKey = typeof options.dedupKey === 'function'
      ? options.dedupKey
      : (item) => (item && (item.id !== undefined && item.id !== null) ? String(item.id) : null);

    const results = [];
    const seenIds = new Set();
    const seenNextHrefs = new Set();
    let nextTarget = initialPath;
    let isFirst = true;

    for (let page = 0; page < maxPages && nextTarget && results.length < maxItems; page++) {
      const data = await this.request(nextTarget, token, {
        method: 'GET',
        query: isFirst ? { limit: String(pageSize), linked_partitioning: '1' } : undefined,
        signal: options.signal,
        timeoutMs: options.timeoutMs
      });
      isFirst = false;

      let collection;
      let rawNextHref = '';
      if (Array.isArray(data)) {
        collection = data;
      } else if (data && typeof data === 'object') {
        collection = Array.isArray(data.collection) ? data.collection : [];
        rawNextHref = typeof data.next_href === 'string' ? data.next_href.trim() : '';
      } else {
        throw createSoundCloudSessionApiError('INVALID_RESPONSE', 'Unexpected SoundCloud paginated response format');
      }

      for (const entry of collection) {
        if (results.length >= maxItems) break;
        if (!entry || typeof entry !== 'object') continue;
        const item = unwrap(entry);
        if (!item || typeof item !== 'object') continue;
        const key = dedupKey(item, entry);
        if (key !== null) {
          if (seenIds.has(key)) continue;
          seenIds.add(key);
        }
        results.push(item);
      }

      if (!rawNextHref || results.length >= maxItems) break;
      const validatedNext = this.validateUrl(rawNextHref);
      if (seenNextHrefs.has(validatedNext)) break;
      seenNextHrefs.add(validatedNext);
      nextTarget = validatedNext;
    }

    return results;
  }

  async getMe(token, options = {}) {
    const data = await this.request('/me', token, {
      method: 'GET',
      signal: options.signal,
      timeoutMs: options.timeoutMs
    });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw createSoundCloudSessionApiError('INVALID_RESPONSE', 'Unexpected SoundCloud profile response format');
    }
    return data;
  }

  async getLikedTracks(token, userId, options = {}) {
    const safeUserId = normalizeResourceId(userId, 'SoundCloud user ID');
    return await this._collectPages(`/users/${safeUserId}/track_likes`, token, {
      ...options,
      maxItems: Math.min(MAX_LIKED_TRACKS, Number(options.maxItems) || MAX_LIKED_TRACKS),
      unwrap: (entry) => (entry.track && typeof entry.track === 'object' ? entry.track : entry),
      dedupKey: (item) => (item && item.id !== undefined && item.id !== null ? String(item.id) : null)
    });
  }

  async getPlayHistory(token, options = {}) {
    return await this._collectPages('/me/play-history/tracks', token, {
      ...options,
      maxItems: Math.min(MAX_PLAY_HISTORY, Number(options.maxItems) || MAX_PLAY_HISTORY),
      unwrap: (entry) => (entry.track && typeof entry.track === 'object' ? entry.track : entry),
      dedupKey: (item, entry) => {
        const id = item && item.id !== undefined && item.id !== null ? String(item.id) : null;
        if (!id) return null;
        return entry && entry.played_at ? `${id}:${String(entry.played_at)}` : id;
      }
    });
  }

  async getPlaylists(token, userId, options = {}) {
    const safeUserId = normalizeResourceId(userId, 'SoundCloud user ID');
    return await this._collectPages(`/users/${safeUserId}/playlists_without_albums`, token, {
      ...options,
      maxItems: Math.min(MAX_PLAYLISTS, Number(options.maxItems) || MAX_PLAYLISTS),
      unwrap: (entry) => (entry.playlist && typeof entry.playlist === 'object' ? entry.playlist : entry),
      dedupKey: (item) => (item && item.id !== undefined && item.id !== null ? String(item.id) : null)
    });
  }

  async getAlbums(token, userId, options = {}) {
    const safeUserId = normalizeResourceId(userId, 'SoundCloud user ID');
    return await this._collectPages(`/users/${safeUserId}/albums`, token, {
      ...options,
      maxItems: Math.min(MAX_ALBUMS, Number(options.maxItems) || MAX_ALBUMS),
      unwrap: (entry) => (entry.playlist && typeof entry.playlist === 'object' ? entry.playlist : entry),
      dedupKey: (item) => (item && item.id !== undefined && item.id !== null ? String(item.id) : null)
    });
  }

  async getPlaylistTracks(token, playlistId, options = {}) {
    const safePlaylistId = normalizeResourceId(playlistId, 'SoundCloud playlist ID');
    const data = await this.request(`/playlists/${safePlaylistId}`, token, {
      method: 'GET',
      query: { representation: 'full' },
      signal: options.signal,
      timeoutMs: options.timeoutMs
    });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw createSoundCloudSessionApiError('INVALID_RESPONSE', 'Unexpected SoundCloud playlist response format');
    }

    const rawTracks = Array.isArray(data.tracks) ? data.tracks.slice(0, MAX_PLAYLIST_TRACKS) : [];
    const missingIds = [];
    const seenMissing = new Set();

    for (const track of rawTracks) {
      if (!track || typeof track !== 'object') continue;
      if (!isTrackComplete(track) && track.id !== undefined && track.id !== null) {
        const idStr = String(track.id).trim();
        if (/^\d+$/.test(idStr) && !seenMissing.has(idStr)) {
          seenMissing.add(idStr);
          missingIds.push(idStr);
        }
      }
    }

    const hydratedById = new Map();
    for (let i = 0; i < missingIds.length; i += TRACK_BATCH_SIZE) {
      const batch = missingIds.slice(i, i + TRACK_BATCH_SIZE);
      const batchData = await this.request('/tracks', token, {
        method: 'GET',
        query: { ids: batch.join(',') },
        signal: options.signal,
        timeoutMs: options.timeoutMs
      });
      const list = Array.isArray(batchData)
        ? batchData
        : (batchData && Array.isArray(batchData.collection) ? batchData.collection : []);
      for (const track of list) {
        if (track && typeof track === 'object' && track.id !== undefined && track.id !== null) {
          hydratedById.set(String(track.id), track);
        }
      }
    }

    const resolved = [];
    for (const track of rawTracks) {
      if (!track || typeof track !== 'object') continue;
      const idStr = track.id !== undefined && track.id !== null ? String(track.id) : null;
      if (!isTrackComplete(track) && idStr && hydratedById.has(idStr)) {
        resolved.push(hydratedById.get(idStr));
      } else {
        resolved.push(track);
      }
    }
    return resolved;
  }
}

module.exports = {
  SoundCloudSessionApi,
  scTokenFrom,
  scRefreshFrom,
  validateSoundCloudV2Url,
  validateAssetScriptUrl,
  createSoundCloudSessionApiError,
  API_HOST,
  API_BASE_URL,
  DEFAULT_CLIENT_ID_TTL_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGES,
  MAX_LIKED_TRACKS,
  MAX_PLAY_HISTORY,
  MAX_PLAYLISTS,
  MAX_ALBUMS,
  MAX_PLAYLIST_TRACKS,
  TRACK_BATCH_SIZE
};
