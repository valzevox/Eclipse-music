'use strict';

const DEFAULT_API_BASE_URL = 'https://api.spotify.com/v1';

function assertHttpsBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw new Error('Invalid external API base URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('External API base URL must use HTTPS');
  }
  return parsed.toString().replace(/\/+$/, '');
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

function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createApiError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  if (extra.httpStatus !== undefined) err.httpStatus = extra.httpStatus;
  if (extra.retryAfterMs !== undefined) err.retryAfterMs = extra.retryAfterMs;
  return err;
}

function normalizeTrackItem(entry) {
  const item = entry && typeof entry === 'object'
    ? (entry.item && typeof entry.item === 'object' ? entry.item : (entry.track && typeof entry.track === 'object' ? entry.track : null))
    : null;
  if (!item || typeof item.name !== 'string' || !item.name.trim()) return null;
  const artists = Array.isArray(item.artists)
    ? item.artists.map((a) => (a && typeof a.name === 'string' ? a.name.trim() : '')).filter(Boolean)
    : [];
  const album = item.album && typeof item.album === 'object' ? item.album : null;
  const images = album && Array.isArray(album.images) ? album.images : [];
  const coverUrl = images[0] && typeof images[0].url === 'string' ? images[0].url : null;
  const externalUrl = item.external_urls && typeof item.external_urls.spotify === 'string'
    ? item.external_urls.spotify
    : null;
  return {
    id: typeof item.id === 'string' ? item.id : null,
    title: item.name.trim(),
    artist: artists.join(', '),
    artists,
    album: album && typeof album.name === 'string' ? album.name.trim() : null,
    durationMs: Number.isFinite(item.duration_ms) ? item.duration_ms : null,
    coverUrl,
    externalUrl
  };
}

function normalizeAlbumItem(entry) {
  const album = entry && typeof entry === 'object'
    ? (entry.album && typeof entry.album === 'object' ? entry.album : null)
    : null;
  if (!album || typeof album.name !== 'string' || !album.name.trim()) return null;
  const artists = Array.isArray(album.artists)
    ? album.artists.map((a) => (a && typeof a.name === 'string' ? a.name.trim() : '')).filter(Boolean)
    : [];
  const images = Array.isArray(album.images) ? album.images : [];
  const coverUrl = images[0] && typeof images[0].url === 'string' ? images[0].url : null;
  const externalUrl = album.external_urls && typeof album.external_urls.spotify === 'string'
    ? album.external_urls.spotify
    : null;
  return {
    id: typeof album.id === 'string' ? album.id : null,
    title: album.name.trim(),
    artist: artists.join(', '),
    artists,
    releaseDate: typeof album.release_date === 'string' ? album.release_date : null,
    totalTracks: Number.isFinite(album.total_tracks) ? album.total_tracks : null,
    albumType: typeof album.album_type === 'string' ? album.album_type : null,
    coverUrl,
    externalUrl,
    addedAt: typeof entry.added_at === 'string' ? entry.added_at : null
  };
}

class ExternalApiClient {
  constructor(options = {}) {
    this.baseUrl = assertHttpsBaseUrl(options.baseUrl || DEFAULT_API_BASE_URL);
    this.getAccessToken = typeof options.getAccessToken === 'function' ? options.getAccessToken : null;
    this.refreshAccessToken = typeof options.refreshAccessToken === 'function' ? options.refreshAccessToken : null;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : sleep;
    this.maxRateLimitRetries = Number.isInteger(options.maxRateLimitRetries) && options.maxRateLimitRetries >= 0
      ? options.maxRateLimitRetries
      : 2;
    this.maxServerRetries = Number.isInteger(options.maxServerRetries) && options.maxServerRetries >= 0
      ? options.maxServerRetries
      : 1;
    this.maxRetryAfterMs = Number.isFinite(options.maxRetryAfterMs) && options.maxRetryAfterMs >= 0
      ? options.maxRetryAfterMs
      : 5000;
  }

  async request(endpointPath, options = {}) {
    const explicitToken = typeof options.accessToken === 'string' && options.accessToken.trim()
      ? options.accessToken.trim()
      : null;
    if (!explicitToken && !this.getAccessToken) {
      throw createApiError('SIGNED_OUT', 'External session is not connected');
    }

    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = `${this.baseUrl}${cleanPath}`;
    const method = options.method || 'GET';

    let refreshedOn401 = false;
    let rateLimitRetries = 0;
    let serverRetries = 0;

    while (true) {
      const accessToken = explicitToken || await this.getAccessToken({ forceRefresh: false });
      if (!accessToken || typeof accessToken !== 'string') {
        throw createApiError('SIGNED_OUT', 'External session is not connected');
      }

      let res;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json'
          },
          signal: AbortSignal.timeout(15000)
        });
      } catch (_) {
        throw createApiError('NETWORK_UNAVAILABLE', 'Network unavailable while calling external Web API');
      }

      if (res.status === 401) {
        if (!explicitToken && !refreshedOn401 && this.refreshAccessToken) {
          refreshedOn401 = true;
          await this.refreshAccessToken({ force: true });
          continue;
        }
        throw createApiError('EXPIRED', 'External session expired or unauthorized (401)', { httpStatus: 401 });
      }

      if (res.status === 403) {
        throw createApiError(
          'PERMISSION_DENIED',
          'Access denied (403): account may not be allowlisted in Development Mode or lacks required scope',
          { httpStatus: 403 }
        );
      }

      if (res.status === 429) {
        const retryHeader = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('retry-after')
          : null;
        const retryAfterMs = parseRetryAfterMs(retryHeader, this.nowFn);
        if (
          rateLimitRetries < this.maxRateLimitRetries &&
          retryAfterMs !== null &&
          retryAfterMs <= this.maxRetryAfterMs
        ) {
          rateLimitRetries += 1;
          await this.sleepFn(retryAfterMs);
          continue;
        }
        throw createApiError('RATE_LIMITED', 'External Web API rate limit exceeded (429)', {
          httpStatus: 429,
          retryAfterMs
        });
      }

      if (res.status >= 500) {
        if (serverRetries < this.maxServerRetries) {
          serverRetries += 1;
          await this.sleepFn(250 * serverRetries);
          continue;
        }
        throw createApiError('UPSTREAM_ERROR', `External Web API server error (${res.status})`, {
          httpStatus: res.status
        });
      }

      if (!res.ok) {
        throw createApiError('UPSTREAM_ERROR', `External Web API request failed (${res.status})`, {
          httpStatus: res.status
        });
      }

      try {
        return await res.json();
      } catch (_) {
        throw createApiError('UPSTREAM_ERROR', 'Invalid JSON response from external Web API', {
          httpStatus: res.status
        });
      }
    }
  }

  async getMe() {
    const profile = await this.request('/me');
    if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string' || !profile.id.trim()) {
      throw createApiError('UPSTREAM_ERROR', 'Invalid profile payload from external Web API');
    }
    const images = Array.isArray(profile.images) ? profile.images : [];
    let avatarUrl = null;
    if (images[0] && typeof images[0].url === 'string') {
      try {
        const parsed = new URL(images[0].url);
        if (parsed.protocol === 'https:') avatarUrl = parsed.toString();
      } catch (_) {}
    }
    return {
      id: profile.id.trim(),
      displayName: typeof profile.display_name === 'string' && profile.display_name.trim()
        ? profile.display_name.trim()
        : profile.id.trim(),
      avatarUrl,
      externalUrl: profile.external_urls && typeof profile.external_urls.spotify === 'string'
        ? profile.external_urls.spotify
        : null
    };
  }

  async getSavedTracks({ limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const data = await this.request(`/me/tracks?limit=${safeLimit}&offset=${safeOffset}`);
    const rawItems = Array.isArray(data && data.items) ? data.items : [];
    return {
      items: rawItems.map(normalizeTrackItem).filter(Boolean),
      total: Number.isFinite(data && data.total) ? data.total : rawItems.length,
      next: data && typeof data.next === 'string' ? data.next : null
    };
  }

  async getSavedAlbums({ accessToken, limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const reqOpts = typeof accessToken === 'string' && accessToken.trim()
      ? { accessToken: accessToken.trim() }
      : {};
    const data = await this.request(`/me/albums?limit=${safeLimit}&offset=${safeOffset}`, reqOpts);
    const rawItems = Array.isArray(data && data.items) ? data.items : [];
    return {
      items: rawItems.map(normalizeAlbumItem).filter(Boolean),
      total: Number.isFinite(data && data.total) ? data.total : rawItems.length,
      next: data && typeof data.next === 'string' ? data.next : null
    };
  }

  async getUserPlaylists({ limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const data = await this.request(`/me/playlists?limit=${safeLimit}&offset=${safeOffset}`);
    const rawItems = Array.isArray(data && data.items) ? data.items : [];
    return {
      items: rawItems
        .filter((p) => p && typeof p === 'object' && typeof p.id === 'string')
        .map((p) => ({
          id: p.id,
          name: typeof p.name === 'string' ? p.name : 'Untitled Playlist',
          ownerId: p.owner && typeof p.owner.id === 'string' ? p.owner.id : null,
          totalItems: p.items && Number.isFinite(p.items.total) ? p.items.total : null,
          externalUrl: p.external_urls && typeof p.external_urls.spotify === 'string'
            ? p.external_urls.spotify
            : null
        })),
      total: Number.isFinite(data && data.total) ? data.total : rawItems.length,
      next: data && typeof data.next === 'string' ? data.next : null
    };
  }

  async getPlaylist(playlistId) {
    if (typeof playlistId !== 'string' || !/^[A-Za-z0-9]{10,64}$/.test(playlistId.trim())) {
      throw createApiError('INVALID_ARGUMENT', 'Invalid playlist ID');
    }
    const id = playlistId.trim();
    const data = await this.request(`/playlists/${encodeURIComponent(id)}`);
    const itemsContainer = data && data.items && typeof data.items === 'object' ? data.items : null;
    const rawItems = itemsContainer && Array.isArray(itemsContainer.items) ? itemsContainer.items : null;
    return {
      id: typeof data.id === 'string' ? data.id : id,
      name: typeof data.name === 'string' ? data.name : 'Untitled Playlist',
      externalUrl: data && data.external_urls && typeof data.external_urls.spotify === 'string'
        ? data.external_urls.spotify
        : null,
      itemsRestricted: rawItems === null,
      items: rawItems ? rawItems.map(normalizeTrackItem).filter(Boolean) : [],
      total: itemsContainer && Number.isFinite(itemsContainer.total) ? itemsContainer.total : null,
      next: itemsContainer && typeof itemsContainer.next === 'string' ? itemsContainer.next : null
    };
  }

  async getPlaylistItems(playlistId, { limit = 100, offset = 0 } = {}) {
    if (typeof playlistId !== 'string' || !/^[A-Za-z0-9]{10,64}$/.test(playlistId.trim())) {
      throw createApiError('INVALID_ARGUMENT', 'Invalid playlist ID');
    }
    const id = playlistId.trim();
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 100));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const data = await this.request(`/playlists/${encodeURIComponent(id)}/items?limit=${safeLimit}&offset=${safeOffset}`);
    const rawItems = Array.isArray(data && data.items) ? data.items : null;
    return {
      itemsRestricted: rawItems === null,
      items: rawItems ? rawItems.map(normalizeTrackItem).filter(Boolean) : [],
      total: Number.isFinite(data && data.total) ? data.total : (rawItems ? rawItems.length : 0),
      next: data && typeof data.next === 'string' ? data.next : null
    };
  }
}

module.exports = {
  ExternalApiClient,
  DEFAULT_API_BASE_URL,
  parseRetryAfterMs,
  normalizeTrackItem,
  normalizeAlbumItem
};
