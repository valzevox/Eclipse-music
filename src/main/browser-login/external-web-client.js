'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WEB_ORIGIN = 'https://open.spotify.com';
const TOKEN_ENDPOINT = 'https://open.spotify.com/api/token';
const SERVER_TIME_ENDPOINT = 'https://open.spotify.com/api/server-time';
const CLIENT_TOKEN_ENDPOINT = 'https://clienttoken.spotify.com/v1/clienttoken';
const PATHFINDER_ENDPOINT = 'https://api-partner.spotify.com/pathfinder/v1/query';
const SECRETS_ENDPOINT = 'https://code.thetadev.de/ThetaDev/spotify-secrets/raw/branch/main/secrets/secretDict.json';
const WEB_PLAYER_CDN = 'https://open.spotifycdn.com/cdn/build/web-player/';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const FALLBACK_SECRET = {
  version: 61,
  bytes: [44, 55, 47, 42, 70, 40, 34, 114, 76, 74, 50, 111, 120, 97, 75, 76, 94, 102, 43, 69, 49, 120, 118, 80, 64, 78]
};

const OPERATIONS = ['fetchPlaylist', 'fetchLibraryTracks', 'libraryV3', 'profileAttributes'];
const PLAYLIST_PAGE_SIZE = 343;
const LIBRARY_PAGE_SIZE = 50;

function createWebClientError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  if (extra.httpStatus !== undefined) err.httpStatus = extra.httpStatus;
  return err;
}

function generateTotp(secretBytes, unixSeconds) {
  const keyStr = secretBytes.map((b, i) => String(b ^ ((i % 33) + 9))).join('');
  const step = Math.floor(unixSeconds / 30);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', Buffer.from(keyStr, 'utf8')).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff)
  ) % 1000000;
  return String(code).padStart(6, '0');
}

function extractBetween(text, startMarker, endMarker) {
  const startIdx = text.indexOf(startMarker);
  if (startIdx === -1) return null;
  const from = startIdx + startMarker.length;
  const endIdx = text.indexOf(endMarker, from);
  if (endIdx === -1) return null;
  return text.slice(from, endIdx);
}

function findQueryHash(jsText, operation) {
  const marker = `"${operation}","query","`;
  const hash = extractBetween(jsText, marker, '"');
  if (hash && /^[0-9a-f]{64}$/i.test(hash)) {
    return hash;
  }
  return null;
}

function parseIdMap(slice) {
  const closeIdx = slice.indexOf('}');
  if (closeIdx === -1) return null;
  const body = slice.slice(1, closeIdx);
  if (!body) return null;
  const entries = [];
  for (const part of body.split(',')) {
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) return null;
    const id = part.slice(0, colonIdx);
    const rawVal = part.slice(colonIdx + 1);
    if (!id || !/^\d+$/.test(id)) return null;
    if (!rawVal.startsWith('"') || !rawVal.endsWith('"') || rawVal.length < 3) return null;
    const val = rawVal.slice(1, -1);
    if (val.includes('"')) return null;
    entries.push([id, val]);
  }
  return entries.length > 1 ? entries : null;
}

function extractChunkUrls(jsText) {
  const maps = [];
  for (let i = 0; i < jsText.length; i++) {
    if (jsText[i] === '{') {
      const parsed = parseIdMap(jsText.slice(i, i + 4096));
      if (parsed) maps.push(parsed);
    }
  }
  const isHex8 = (v) => /^[0-9a-f]{8}$/i.test(v);
  const nameMaps = maps.filter((m) => m.some(([, v]) => !isHex8(v)));
  const hashMaps = maps.filter((m) => m.every(([, v]) => isHex8(v)));
  const urls = new Set();
  for (const names of nameMaps) {
    for (const hashes of hashMaps) {
      const hashById = new Map(hashes);
      for (const [id, name] of names) {
        const h = hashById.get(id);
        if (h) urls.add(`${WEB_PLAYER_CDN}${name}.${h}.js`);
      }
    }
  }
  return Array.from(urls).sort();
}

function pickArtUrl(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  const valid = sources.filter((s) => s && typeof s.url === 'string' && s.url.startsWith('https://'));
  if (valid.length === 0) return null;
  const atLeast60 = valid.filter((s) => Number(s.width) >= 60).sort((a, b) => Number(a.width) - Number(b.width));
  return (atLeast60[0] || valid[0]).url;
}

function normalizePathfinderTrack(entry) {
  if (!entry || typeof entry !== 'object') return null;
  let track = entry.itemV2 || entry.item || entry.track || entry;
  if (track && typeof track === 'object' && track.data && typeof track.data === 'object') {
    track = track.data;
  }
  if (!track || typeof track !== 'object') return null;
  const name = typeof track.name === 'string' ? track.name.trim() : '';
  if (!name) return null;

  if (track.__typename === 'LocalTrack') {
    const rawArtist = typeof track.artistName === 'string' ? track.artistName : '';
    const artists = rawArtist.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    return {
      id: null,
      title: name,
      artist: artists.join(', '),
      artists,
      album: null,
      durationMs: null,
      coverUrl: null,
      local: true
    };
  }

  const rawArtists = (track.artists && Array.isArray(track.artists.items))
    ? track.artists.items
    : (Array.isArray(track.artists) ? track.artists : []);
  const artists = rawArtists
    .map((a) => (a && a.profile && typeof a.profile.name === 'string' ? a.profile.name : (a && typeof a.name === 'string' ? a.name : '')))
    .map((s) => s.trim())
    .filter(Boolean);
  if (artists.length === 0) return null;

  const durationMs = [
    track.trackDuration && track.trackDuration.totalMilliseconds,
    track.duration && track.duration.totalMilliseconds,
    track.duration_ms
  ].find((v) => Number.isFinite(v)) || null;

  const coverUrl = pickArtUrl(track.albumOfTrack && track.albumOfTrack.coverArt && track.albumOfTrack.coverArt.sources);
  const uri = typeof track.uri === 'string' ? track.uri : '';
  const id = uri.startsWith('spotify:track:') ? uri.slice('spotify:track:'.length) : (typeof track.id === 'string' ? track.id : null);

  return {
    id,
    title: name,
    artist: artists.join(', '),
    artists,
    album: track.albumOfTrack && typeof track.albumOfTrack.name === 'string' ? track.albumOfTrack.name.trim() : null,
    durationMs,
    coverUrl,
    local: false
  };
}

class ExternalWebClient {
  constructor(options = {}) {
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
    this.cachePath = typeof options.cachePath === 'string' ? options.cachePath : null;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this._serverTimeOffsetSec = null;
    this._cachedSecret = null;
    this._cachedHashes = null;
    this._sessionCache = new Map();
  }

  clearCache(spDc = null) {
    if (spDc) {
      this._sessionCache.delete(spDc);
    } else {
      this._sessionCache.clear();
    }
  }

  async _fetchServerTimeSec() {
    const localSec = Math.floor(this.nowFn() / 1000);
    if (this._serverTimeOffsetSec !== null) {
      return localSec + this._serverTimeOffsetSec;
    }
    try {
      const res = await this.fetchImpl(SERVER_TIME_ENDPOINT, {
        method: 'GET',
        headers: { 'User-Agent': DEFAULT_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const data = await res.json();
        if (data && Number.isFinite(data.serverTime)) {
          this._serverTimeOffsetSec = Math.floor(data.serverTime) - localSec;
          return Math.floor(data.serverTime);
        }
      }
    } catch (_) {}
    return localSec;
  }

  async _fetchTotpSecret(forceRefresh = false) {
    if (this._cachedSecret && !forceRefresh) {
      return this._cachedSecret;
    }
    try {
      const res = await this.fetchImpl(SECRETS_ENDPOINT, {
        method: 'GET',
        headers: { 'User-Agent': DEFAULT_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) {
        const dict = await res.json();
        if (dict && typeof dict === 'object') {
          let bestVer = -1;
          let bestBytes = null;
          for (const [k, v] of Object.entries(dict)) {
            const ver = Number.parseInt(k, 10);
            if (Number.isFinite(ver) && Array.isArray(v) && ver > bestVer) {
              bestVer = ver;
              bestBytes = v.map((n) => Number(n) & 0xff);
            }
          }
          if (bestVer >= 0 && bestBytes && bestBytes.length > 0) {
            this._cachedSecret = { version: bestVer, bytes: bestBytes };
            return this._cachedSecret;
          }
        }
      }
    } catch (_) {}
    this._cachedSecret = FALLBACK_SECRET;
    return this._cachedSecret;
  }

  async _fetchWebPlayerBootstrap() {
    let res;
    try {
      res = await this.fetchImpl(WEB_ORIGIN, {
        method: 'GET',
        headers: { 'User-Agent': DEFAULT_UA, Accept: 'text/html' },
        signal: AbortSignal.timeout(15000)
      });
    } catch (_) {
      throw createWebClientError('NETWORK_UNAVAILABLE', 'Network unavailable while loading web player');
    }
    if (!res.ok) {
      throw createWebClientError('UPSTREAM_ERROR', `Web player bootstrap failed (${res.status})`, { httpStatus: res.status });
    }

    let deviceId = '';
    const setCookie = res.headers && typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers && typeof res.headers.get === 'function' && res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    for (const raw of setCookie) {
      if (typeof raw === 'string' && raw.startsWith('sp_t=')) {
        deviceId = raw.slice(5).split(';')[0] || '';
        break;
      }
    }

    const html = await res.text();
    const configB64 = extractBetween(html, '<script id="appServerConfig" type="text/plain">', '</script>');
    if (!configB64) {
      throw createWebClientError('UPSTREAM_ERROR', 'Web player config missing');
    }
    let clientVersion = '';
    try {
      const parsed = JSON.parse(Buffer.from(configB64.trim(), 'base64').toString('utf8'));
      clientVersion = typeof parsed.clientVersion === 'string' ? parsed.clientVersion : '';
    } catch (_) {}
    if (!clientVersion) {
      throw createWebClientError('UPSTREAM_ERROR', 'Web player clientVersion missing');
    }

    let bundleUrl = null;
    const scriptParts = html.split('<script').slice(1);
    for (const part of scriptParts) {
      const tag = part.split('>')[0] || '';
      const src = extractBetween(tag, 'src="', '"');
      if (src && src.includes('web-player/web-player') && src.endsWith('.js')) {
        bundleUrl = src;
        break;
      }
    }
    if (!bundleUrl) {
      throw createWebClientError('UPSTREAM_ERROR', 'Web player bundle URL missing');
    }

    return { deviceId, clientVersion, bundleUrl };
  }

  async _resolveQueryHashes(bundleUrl) {
    if (this._cachedHashes && this._cachedHashes.bundle === bundleUrl && this._cachedHashes.ops.fetchPlaylist) {
      return this._cachedHashes;
    }

    if (this.cachePath && fs.existsSync(this.cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
        if (cached && cached.bundle === bundleUrl && cached.ops && cached.ops.fetchPlaylist) {
          this._cachedHashes = cached;
          return cached;
        }
      } catch (_) {}
    }

    const res = await this.fetchImpl(bundleUrl, {
      method: 'GET',
      headers: { 'User-Agent': DEFAULT_UA },
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) {
      throw createWebClientError('UPSTREAM_ERROR', `Failed to fetch web player bundle (${res.status})`);
    }
    const jsText = await res.text();
    const ops = {};
    const scan = (text) => {
      for (const op of OPERATIONS) {
        if (!ops[op]) {
          const h = findQueryHash(text, op);
          if (h) ops[op] = h;
        }
      }
    };
    scan(jsText);

    if (Object.keys(ops).length < OPERATIONS.length) {
      const chunks = extractChunkUrls(jsText);
      for (let i = 0; i < chunks.length && Object.keys(ops).length < OPERATIONS.length; i += 6) {
        const batch = chunks.slice(i, i + 6);
        const texts = await Promise.all(batch.map(async (url) => {
          try {
            const r = await this.fetchImpl(url, { method: 'GET', headers: { 'User-Agent': DEFAULT_UA }, signal: AbortSignal.timeout(10000) });
            return r.ok ? await r.text() : null;
          } catch (_) {
            return null;
          }
        }));
        for (const t of texts) {
          if (t) scan(t);
        }
      }
    }

    if (!ops.fetchPlaylist) {
      throw createWebClientError('UPSTREAM_ERROR', 'Could not extract persisted query hashes from web player bundle');
    }

    const result = { bundle: bundleUrl, ops };
    this._cachedHashes = result;
    if (this.cachePath) {
      try {
        fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
        fs.writeFileSync(this.cachePath, JSON.stringify(result), 'utf8');
      } catch (_) {}
    }
    return result;
  }

  async _fetchAccessToken(spDc, deviceId, forceRefreshSecret = false) {
    const secret = await this._fetchTotpSecret(forceRefreshSecret);
    const serverTimeSec = await this._fetchServerTimeSec();
    const otp = generateTotp(secret.bytes, serverTimeSec);

    const url = new URL(TOKEN_ENDPOINT);
    url.searchParams.set('reason', 'init');
    url.searchParams.set('productType', 'web-player');
    url.searchParams.set('totp', otp);
    url.searchParams.set('totpServer', otp);
    url.searchParams.set('totpVer', String(secret.version));

    const cookieParts = [];
    if (deviceId) cookieParts.push(`sp_t=${deviceId}`);
    cookieParts.push(`sp_dc=${spDc}`);

    let res;
    try {
      res = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: 'application/json',
          Cookie: cookieParts.join('; ')
        },
        signal: AbortSignal.timeout(12000)
      });
    } catch (_) {
      throw createWebClientError('NETWORK_UNAVAILABLE', 'Network unavailable while requesting web access token');
    }

    if (res.status === 401 || res.status === 403) {
      throw createWebClientError('EXPIRED', 'Web session cookie rejected or expired', { httpStatus: res.status });
    }
    if (res.status === 429 || res.status >= 500) {
      throw createWebClientError('TEMP_REFUSAL', `Token endpoint temporary refusal (${res.status})`, { httpStatus: res.status });
    }
    if (!res.ok) {
      throw createWebClientError('UPSTREAM_ERROR', `Token endpoint failed (${res.status})`, { httpStatus: res.status });
    }

    const data = await res.json();
    if (!data || data.isAnonymous !== false || typeof data.accessToken !== 'string' || !data.accessToken) {
      if (!forceRefreshSecret) {
        return await this._fetchAccessToken(spDc, deviceId, true);
      }
      throw createWebClientError('EXPIRED', 'Received anonymous token; sp_dc cookie is invalid or expired');
    }

    return {
      accessToken: data.accessToken,
      clientId: typeof data.clientId === 'string' ? data.clientId : '',
      expiresAt: Number.isFinite(data.accessTokenExpirationTimestampMs)
        ? data.accessTokenExpirationTimestampMs
        : (this.nowFn() + 3600 * 1000)
    };
  }

  async _fetchClientToken(clientVersion, clientId, deviceId) {
    let res;
    try {
      res = await this.fetchImpl(CLIENT_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          client_data: {
            client_version: clientVersion,
            client_id: clientId,
            js_sdk_data: {
              device_brand: 'unknown',
              device_model: 'unknown',
              os: 'windows',
              os_version: 'NT 10.0',
              device_id: deviceId,
              device_type: 'computer'
            }
          }
        }),
        signal: AbortSignal.timeout(12000)
      });
    } catch (_) {
      throw createWebClientError('NETWORK_UNAVAILABLE', 'Network unavailable while requesting client token');
    }

    if (!res.ok) {
      throw createWebClientError('UPSTREAM_ERROR', `Client token request failed (${res.status})`, { httpStatus: res.status });
    }
    const data = await res.json();
    const token = data && data.granted_token && typeof data.granted_token.token === 'string'
      ? data.granted_token.token
      : null;
    if (!token) {
      throw createWebClientError('UPSTREAM_ERROR', 'Client token missing from response');
    }
    return token;
  }

  async connect(spDc, { forceRefresh = false } = {}) {
    if (typeof spDc !== 'string' || !spDc.trim()) {
      throw createWebClientError('SIGNED_OUT', 'Missing sp_dc session cookie');
    }
    const cleanSpDc = spDc.trim();
    const cached = this._sessionCache.get(cleanSpDc);
    if (!forceRefresh && cached && cached.expiresAt - 30000 > this.nowFn()) {
      return cached;
    }

    const bootstrap = await this._fetchWebPlayerBootstrap();
    const [tokenInfo, hashes] = await Promise.all([
      this._fetchAccessToken(cleanSpDc, bootstrap.deviceId),
      this._resolveQueryHashes(bootstrap.bundleUrl)
    ]);
    const clientToken = await this._fetchClientToken(bootstrap.clientVersion, tokenInfo.clientId, bootstrap.deviceId);

    const session = {
      spDc: cleanSpDc,
      accessToken: tokenInfo.accessToken,
      clientId: tokenInfo.clientId,
      clientToken,
      clientVersion: bootstrap.clientVersion,
      expiresAt: tokenInfo.expiresAt,
      hashes
    };
    this._sessionCache.set(cleanSpDc, session);
    return session;
  }

  async query(spDc, operation, variables = {}) {
    let session = await this.connect(spDc);
    let refreshed = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      const sha256Hash = session.hashes && session.hashes.ops && session.hashes.ops[operation];
      if (!sha256Hash) {
        throw createWebClientError('UPSTREAM_ERROR', `Missing persisted query hash for ${operation}`);
      }

      const url = new URL(PATHFINDER_ENDPOINT);
      url.searchParams.set('operationName', operation);
      url.searchParams.set('variables', JSON.stringify(variables));
      url.searchParams.set('extensions', JSON.stringify({ persistedQuery: { version: 1, sha256Hash } }));

      let res;
      try {
        res = await this.fetchImpl(url.toString(), {
          method: 'POST',
          headers: {
            'User-Agent': DEFAULT_UA,
            Authorization: `Bearer ${session.accessToken}`,
            'Client-Token': session.clientToken,
            'Spotify-App-Version': session.clientVersion,
            'Accept-Language': 'en',
            'Content-Length': '0'
          },
          signal: AbortSignal.timeout(15000)
        });
      } catch (_) {
        throw createWebClientError('NETWORK_UNAVAILABLE', `Network unavailable during ${operation}`);
      }

      if (res.status === 401 && !refreshed) {
        refreshed = true;
        session = await this.connect(spDc, { forceRefresh: true });
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw createWebClientError('EXPIRED', `Session unauthorized during ${operation} (${res.status})`, { httpStatus: res.status });
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        throw createWebClientError(res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', `Pathfinder ${operation} failed (${res.status})`, { httpStatus: res.status });
      }
      if (!res.ok) {
        throw createWebClientError('UPSTREAM_ERROR', `Pathfinder ${operation} failed (${res.status})`, { httpStatus: res.status });
      }

      return await res.json();
    }
    throw createWebClientError('UPSTREAM_ERROR', `Pathfinder ${operation} exhausted retries`);
  }

  async getProfile(spDc) {
    const data = await this.query(spDc, 'profileAttributes', {});
    const profile = data && data.data && data.data.me && data.data.me.profile;
    if (!profile || typeof profile !== 'object') {
      throw createWebClientError('UPSTREAM_ERROR', 'Profile attributes missing from response');
    }
    const displayName = typeof profile.name === 'string' && profile.name.trim()
      ? profile.name.trim()
      : (typeof profile.username === 'string' ? profile.username.trim() : 'User');
    const accountId = typeof profile.username === 'string' && profile.username.trim()
      ? profile.username.trim()
      : (typeof profile.uri === 'string' ? profile.uri.split(':').pop() : displayName);
    const avatarUrl = pickArtUrl(profile.avatar && profile.avatar.sources);
    return {
      id: accountId,
      displayName,
      avatarUrl
    };
  }

  async getPlaylists(spDc, { limit = LIBRARY_PAGE_SIZE, offset = 0 } = {}) {
    const safeLimit = Math.min(LIBRARY_PAGE_SIZE, Math.max(1, Number(limit) || LIBRARY_PAGE_SIZE));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const data = await this.query(spDc, 'libraryV3', {
      filters: ['Playlists'],
      order: null,
      textFilter: null,
      features: ['LIKED_SONGS'],
      limit: safeLimit,
      offset: safeOffset,
      flatten: true,
      folderUri: null,
      includeFoldersWhenFlattening: true
    });
    const lib = data && data.data && data.data.me && data.data.me.libraryV3;
    if (!lib || typeof lib !== 'object') {
      throw createWebClientError('UPSTREAM_ERROR', 'Library response missing');
    }
    const rawItems = Array.isArray(lib.items) ? lib.items : [];
    const items = [];
    for (const entry of rawItems) {
      const item = entry && entry.item ? (entry.item.data || entry.item) : null;
      if (!item || typeof item !== 'object') continue;
      if (item.__typename === 'Playlist' && typeof item.uri === 'string' && item.uri.startsWith('spotify:playlist:')) {
        const id = item.uri.slice('spotify:playlist:'.length);
        const coverUrl = pickArtUrl(item.images && item.images.items && item.images.items[0] && item.images.items[0].sources);
        items.push({
          id,
          name: typeof item.name === 'string' ? item.name.trim() : 'Untitled Playlist',
          ownerId: item.ownerV2 && item.ownerV2.data && typeof item.ownerV2.data.name === 'string' ? item.ownerV2.data.name : null,
          totalItems: Number.isFinite(item.count) ? item.count : null,
          coverUrl
        });
      }
    }
    return {
      items,
      total: Number.isFinite(lib.totalCount) ? lib.totalCount : items.length
    };
  }

  async getLikedTracks(spDc, { limit = LIBRARY_PAGE_SIZE, offset = 0 } = {}) {
    const safeLimit = Math.min(LIBRARY_PAGE_SIZE, Math.max(1, Number(limit) || LIBRARY_PAGE_SIZE));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const data = await this.query(spDc, 'fetchLibraryTracks', {
      offset: safeOffset,
      limit: safeLimit
    });
    const tracks = data && data.data && data.data.me && data.data.me.library && data.data.me.library.tracks;
    if (!tracks || typeof tracks !== 'object') {
      throw createWebClientError('UPSTREAM_ERROR', 'Liked tracks response missing');
    }
    const rawItems = Array.isArray(tracks.items) ? tracks.items : [];
    return {
      items: rawItems.map(normalizePathfinderTrack).filter(Boolean),
      total: Number.isFinite(tracks.totalCount) ? tracks.totalCount : rawItems.length
    };
  }

  async getPlaylistTracks(spDc, playlistId, { limit = PLAYLIST_PAGE_SIZE, offset = 0 } = {}) {
    if (typeof playlistId !== 'string' || !/^[A-Za-z0-9]{10,64}$/.test(playlistId.trim())) {
      throw createWebClientError('INVALID_ARGUMENT', 'Invalid playlist ID');
    }
    const id = playlistId.trim();
    const safeLimit = Math.min(PLAYLIST_PAGE_SIZE, Math.max(1, Number(limit) || PLAYLIST_PAGE_SIZE));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const data = await this.query(spDc, 'fetchPlaylist', {
      uri: `spotify:playlist:${id}`,
      offset: safeOffset,
      limit: safeLimit,
      enableWatchFeedEntrypoint: false
    });
    const playlist = data && data.data && data.data.playlistV2;
    if (!playlist || playlist.__typename === 'NotFound') {
      throw createWebClientError('NOT_FOUND', 'Playlist not found or inaccessible');
    }
    const content = playlist.content && typeof playlist.content === 'object' ? playlist.content : {};
    const rawItems = Array.isArray(content.items) ? content.items : [];
    return {
      id,
      name: typeof playlist.name === 'string' ? playlist.name.trim() : 'Untitled Playlist',
      items: rawItems.map(normalizePathfinderTrack).filter(Boolean),
      total: Number.isFinite(content.totalCount) ? content.totalCount : rawItems.length
    };
  }
}

module.exports = {
  ExternalWebClient,
  generateTotp,
  findQueryHash,
  extractChunkUrls,
  normalizePathfinderTrack,
  FALLBACK_SECRET
};
