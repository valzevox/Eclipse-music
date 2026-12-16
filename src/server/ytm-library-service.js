// d:/Eclipse/eclipse-pc/src/server/ytm-library-service.js
// JS / ytm-library-service.js / Node / Eclipse PC Backend
'use strict';

const crypto = require('crypto');
const { WEB_REMIX_CLIENT } = require('./ytm-client-config');
const { buildSapisidAuthorizationHeader } = require('./ytm-sapisid-auth');

const MAX_TRACK_PAGES = 30;
const MAX_COLLECTION_PAGES = 20;

function extractText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map(r => (r && r.text) || '').join('');
  return '';
}

function parseDurationSec(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? Math.round(val) : null;
  const str = String(val).trim();
  const m = str.match(/(?:(\d+):)?(\d+):(\d+)/);
  if (m) {
    const sec = m[1]
      ? parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10)
      : parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
    return sec > 0 ? sec : null;
  }
  return null;
}

function isAutoPlaylistId(id) {
  const bare = String(id || '').replace(/^VL/, '');
  return /^(?:LM|LL|WL|SE|FL)$/.test(bare) || /^RD/.test(bare) || /^OLAK5uy/.test(bare);
}

function hasPlaylistScopeItem(o) {
  let hit = false;
  const visited = new Set();
  const w = (x) => {
    if (hit || !x || typeof x !== 'object' || visited.has(x)) return;
    visited.add(x);
    if (Array.isArray(x)) {
      for (const item of x) w(item);
      return;
    }
    if (x.playlistVideoRenderer || (x.musicResponsiveListItemRenderer && x.musicResponsiveListItemRenderer.playlistItemData)) {
      hit = true;
      return;
    }
    for (const k of Object.keys(x)) w(x[k]);
  };
  w(o);
  return hit;
}

function playlistScopes(root) {
  const scopes = [];
  const visited = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object' || visited.has(o)) return;
    visited.add(o);
    if (Array.isArray(o)) {
      for (const item of o) walk(item);
      return;
    }
    if (o.musicPlaylistShelfRenderer) { scopes.push(o.musicPlaylistShelfRenderer); return; }
    if (o.musicPlaylistShelfContinuation) { scopes.push(o.musicPlaylistShelfContinuation); return; }
    if (o.playlistVideoListRenderer) { scopes.push(o.playlistVideoListRenderer); return; }
    if (o.playlistVideoListContinuation) { scopes.push(o.playlistVideoListContinuation); return; }
    const act = o.appendContinuationItemsAction || o.reloadContinuationItemsCommand;
    if (act && Array.isArray(act.continuationItems)) {
      if (/pl-video-list|playlist|browse-feedVL/i.test(String(act.targetId || '')) || hasPlaylistScopeItem(act.continuationItems)) {
        scopes.push(act.continuationItems);
      }
      return;
    }
    for (const k of Object.keys(o)) {
      if (k === 'musicCarouselShelfRenderer' || k === 'musicShelfRenderer') continue;
      walk(o[k]);
    }
  };
  walk(root);
  return scopes;
}

function extractTracksFromPage(root, globalSeenIds = new Set(), { scoped = false } = {}) {
  const tracks = [];
  let looseScoped = false;
  let targets = [root];
  if (scoped) {
    const scopes = playlistScopes(root);
    if (scopes.length > 0) {
      targets = scopes;
    } else {
      looseScoped = true;
    }
  }
  function walk(node, visited = new Set()) {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    if (looseScoped) {
      if (node.musicCarouselShelfRenderer || node.lockupViewModel) return;
      const shelf = node.musicShelfRenderer || node.musicShelfContinuation;
      if (shelf && /suggest|recommend|đề xuất/i.test(extractText(shelf.title))) return;
    }
    if (node.musicResponsiveListItemRenderer) {
      const r = node.musicResponsiveListItemRenderer;
      let videoId = (r.playlistItemData && r.playlistItemData.videoId) ? r.playlistItemData.videoId : null;
      if (!videoId) {
        const findVid = (obj) => {
          if (!obj || typeof obj !== 'object') return null;
          if (obj.watchEndpoint && typeof obj.watchEndpoint.videoId === 'string') return obj.watchEndpoint.videoId;
          for (const k of Object.keys(obj)) {
            const v = findVid(obj[k]);
            if (v) return v;
          }
          return null;
        };
        videoId = findVid(r);
      }
      if (videoId && !globalSeenIds.has(videoId)) {
        globalSeenIds.add(videoId);
        const title = extractText(r.flexColumns && r.flexColumns[0] && r.flexColumns[0].musicResponsiveListItemFlexColumnRenderer && r.flexColumns[0].musicResponsiveListItemFlexColumnRenderer.text) || 'Untitled';
        let artist = '';
        if (r.flexColumns && r.flexColumns[1]) {
          const runs = r.flexColumns[1].musicResponsiveListItemFlexColumnRenderer && r.flexColumns[1].musicResponsiveListItemFlexColumnRenderer.text && r.flexColumns[1].musicResponsiveListItemFlexColumnRenderer.text.runs;
          if (Array.isArray(runs) && runs.length > 0) {
            artist = runs[0].text || '';
          } else {
            artist = extractText(r.flexColumns[1].musicResponsiveListItemFlexColumnRenderer && r.flexColumns[1].musicResponsiveListItemFlexColumnRenderer.text);
          }
        }
        let duration = null;
        const findDur = (obj) => {
          if (!obj || typeof obj !== 'object' || duration !== null) return;
          if (Array.isArray(obj.runs)) {
            for (const ru of obj.runs) {
              if (ru && ru.text && /^\d+:\d+(:\d+)?$/.test(ru.text.trim())) {
                duration = parseDurationSec(ru.text.trim());
                if (duration !== null) return;
              }
            }
          }
          for (const k of Object.keys(obj)) {
            if (duration === null) findDur(obj[k]);
          }
        };
        findDur(r);
        const thumbs = r.thumbnail && r.thumbnail.musicThumbnailRenderer && r.thumbnail.musicThumbnailRenderer.thumbnail && r.thumbnail.musicThumbnailRenderer.thumbnail.thumbnails;
        const cover = (Array.isArray(thumbs) && thumbs.length > 0) ? thumbs[thumbs.length - 1].url : '';
        tracks.push({
          id: videoId,
          videoId,
          title,
          artist,
          duration,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          platform: 'ytmusic',
          cover,
          thumbnail: cover
        });
      }
    } else if (node.playlistVideoRenderer || node.videoRenderer || node.compactVideoRenderer) {
      const r = node.playlistVideoRenderer || node.videoRenderer || node.compactVideoRenderer;
      const videoId = r.videoId;
      if (videoId && !globalSeenIds.has(videoId)) {
        globalSeenIds.add(videoId);
        const title = extractText(r.title) || 'Untitled';
        const artist = extractText(r.shortBylineText) || extractText(r.ownerText) || '';
        const duration = r.lengthSeconds ? parseDurationSec(parseInt(r.lengthSeconds, 10)) : parseDurationSec(extractText(r.lengthText));
        const thumbs = (r.thumbnail && r.thumbnail.thumbnails) || (r.thumbnails && r.thumbnails[0] && r.thumbnails[0].thumbnails);
        const cover = (Array.isArray(thumbs) && thumbs.length > 0) ? thumbs[thumbs.length - 1].url : '';
        tracks.push({
          id: videoId,
          videoId,
          title,
          artist,
          duration,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          platform: 'ytmusic',
          cover,
          thumbnail: cover
        });
      }
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visited);
    } else {
      for (const k of Object.keys(node)) walk(node[k], visited);
    }
  }
  for (const target of targets) walk(target);
  return tracks;
}

function extractAlbumsFromPage(root, seenIds = new Set()) {
  const albums = [];
  function walk(node, visited = new Set()) {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    if (node.musicTwoRowItemRenderer) {
      const r = node.musicTwoRowItemRenderer;
      const title = extractText(r.title);
      const browseId = r.navigationEndpoint && r.navigationEndpoint.browseEndpoint && r.navigationEndpoint.browseEndpoint.browseId;
      if (browseId && !seenIds.has(browseId)) {
        seenIds.add(browseId);
        let artist = '';
        let year = '';
        if (r.subtitle) {
          const rawSub = extractText(r.subtitle);
          const yearMatch = rawSub.match(/\b(19|20)\d{2}\b/);
          if (yearMatch) year = yearMatch[0];
          artist = rawSub.replace(/^Album\s*•\s*/i, '').replace(/\s*•\s*(19|20)\d{2}.*$/, '').trim();
        }
        const thumbs = r.thumbnailRenderer && r.thumbnailRenderer.musicThumbnailRenderer && r.thumbnailRenderer.musicThumbnailRenderer.thumbnail && r.thumbnailRenderer.musicThumbnailRenderer.thumbnail.thumbnails;
        const cover = (Array.isArray(thumbs) && thumbs.length > 0) ? thumbs[thumbs.length - 1].url : '';
        albums.push({ id: browseId, title: title || 'Album', artist, year, cover, type: 'Album', entityType: 'album', platform: 'ytmusic' });
      }
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visited);
    } else {
      for (const k of Object.keys(node)) walk(node[k], visited);
    }
  }
  walk(root);
  return albums;
}

function extractPlaylistsFromPage(root, seenIds = new Set()) {
  const playlists = [];
  function walk(node, visited = new Set()) {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    if (node.musicTwoRowItemRenderer) {
      const r = node.musicTwoRowItemRenderer;
      const title = extractText(r.title);
      let browseId = r.navigationEndpoint && r.navigationEndpoint.browseEndpoint && r.navigationEndpoint.browseEndpoint.browseId;
      if (!browseId) {
        const findBrowse = (obj) => {
          if (!obj || typeof obj !== 'object') return null;
          if (obj.browseEndpoint && typeof obj.browseEndpoint.browseId === 'string') return obj.browseEndpoint.browseId;
          for (const k of Object.keys(obj)) {
            const b = findBrowse(obj[k]);
            if (b) return b;
          }
          return null;
        };
        browseId = findBrowse(r);
      }
      if (browseId && !seenIds.has(browseId) && (browseId.startsWith('VL') || browseId.startsWith('PL') || browseId.startsWith('MPREb_') || browseId.includes('playlist') || browseId.startsWith('RD'))) {
        seenIds.add(browseId);
        const thumbs = r.thumbnailRenderer && r.thumbnailRenderer.musicThumbnailRenderer && r.thumbnailRenderer.musicThumbnailRenderer.thumbnail && r.thumbnailRenderer.musicThumbnailRenderer.thumbnail.thumbnails;
        const cover = (Array.isArray(thumbs) && thumbs.length > 0) ? thumbs[thumbs.length - 1].url : '';
        playlists.push({ id: browseId, name: title || 'Playlist', cover });
      }
    } else if (node.gridPlaylistRenderer || node.playlistRenderer || node.compactPlaylistRenderer) {
      const r = node.gridPlaylistRenderer || node.playlistRenderer || node.compactPlaylistRenderer;
      const id = r.playlistId || (r.navigationEndpoint && r.navigationEndpoint.browseEndpoint && r.navigationEndpoint.browseEndpoint.browseId);
      const title = extractText(r.title);
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        const thumbs = (r.thumbnail && r.thumbnail.thumbnails) || (r.thumbnails && r.thumbnails[0] && r.thumbnails[0].thumbnails);
        const cover = (Array.isArray(thumbs) && thumbs.length > 0) ? thumbs[thumbs.length - 1].url : '';
        playlists.push({ id, name: title || 'Playlist', cover });
      }
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visited);
    } else {
      for (const k of Object.keys(node)) walk(node[k], visited);
    }
  }
  walk(root);
  return playlists;
}

function findContinuationToken(root, { scoped = false } = {}) {
  let found = null;
  function walk(node, visited = new Set()) {
    if (!node || typeof node !== 'object' || found) return;
    if (visited.has(node)) return;
    visited.add(node);
    if (node.continuationCommand && typeof node.continuationCommand.token === 'string' && node.continuationCommand.token) {
      found = node.continuationCommand.token;
      return;
    }
    if (node.nextContinuationData && typeof node.nextContinuationData.continuation === 'string' && node.nextContinuationData.continuation) {
      found = node.nextContinuationData.continuation;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visited);
    } else {
      for (const k of Object.keys(node)) walk(node[k], visited);
    }
  }
  if (scoped) {
    const scopes = playlistScopes(root);
    if (scopes.length === 0) {
      const jsonStr = JSON.stringify(root || {});
      if (jsonStr.includes('musicCarouselShelfRenderer') || jsonStr.includes('itemSectionRenderer') || jsonStr.includes('musicShelfRenderer') || jsonStr.includes('continuationContents')) {
        return null;
      }
      walk(root);
      return found;
    }
    for (const scope of scopes) {
      walk(scope);
      if (found) break;
    }
    return found;
  }
  walk(root);
  return found;
}

function parseRetryAfterSeconds(headerVal) {
  if (!headerVal) return null;
  const trimmed = String(headerVal).trim();
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.max(1, Math.ceil((ts - Date.now()) / 1000));
  }
  return null;
}

function buildActiveAccountHeaders(account) {
  if (!account || typeof account.cookie !== 'string' || !account.cookie.trim()) {
    return null;
  }
  const cookieStr = account.cookie.trim();
  const origin = WEB_REMIX_CLIENT.origin;
  const authorization = buildSapisidAuthorizationHeader(cookieStr, { origin });
  if (!authorization) return null;

  const headers = {
    'Cookie': cookieStr,
    'Authorization': authorization,
    'Content-Type': 'application/json',
    'Origin': origin,
    'Referer': WEB_REMIX_CLIENT.referer,
    'X-Origin': origin,
    'X-YouTube-Client-Name': WEB_REMIX_CLIENT.xYouTubeClientName,
    'X-YouTube-Client-Version': WEB_REMIX_CLIENT.clientVersion,
    'X-Goog-AuthUser': String(account.authUser ?? 0),
    'User-Agent': WEB_REMIX_CLIENT.defaultUserAgent
  };
  if (account.pageId && String(account.pageId).trim()) {
    headers['X-Goog-PageId'] = String(account.pageId).trim();
  }
  return headers;
}

function extractAlbumSaveId(root) {
  if (!root || typeof root !== 'object') return null;
  let found = null;
  const seen = new Set();
  function walk(node) {
    if (found || !node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (typeof node.playlistId === 'string' && node.playlistId.startsWith('OLAK')) {
      found = node.playlistId;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else {
      for (const val of Object.values(node)) walk(val);
    }
  }
  walk(root);
  return found;
}

function parseAlbumQueueSongs(nextData) {
  const list = nextData?.contents?.singleColumnWatchNextResults?.playlist?.playlist;
  if (!list || typeof list.title !== 'string' || !list.title.startsWith('Album')) {
    return null;
  }
  const contents = Array.isArray(list.contents) ? list.contents : [];
  if (contents.length === 0) return null;
  const songs = [];
  for (const entry of contents) {
    const r = entry?.playlistPanelVideoRenderer;
    if (!r || typeof r.videoId !== 'string' || !r.videoId) return null;
    const title = extractText(r.title);
    if (!title) return null;
    const duration = parseDurationSec(extractText(r.lengthText));
    songs.push({ id: r.videoId, title, duration });
  }
  return songs;
}

function normalizeAlbumTitle(str) {
  return String(str || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function applyAlbumQueueSongs(tracks, queueSongs) {
  if (!Array.isArray(tracks) || !Array.isArray(queueSongs) || queueSongs.length !== tracks.length) {
    return tracks;
  }
  return tracks.map((track, idx) => {
    const song = queueSongs[idx];
    if (!song) return track;
    if (normalizeAlbumTitle(track.title) !== normalizeAlbumTitle(song.title)) {
      return track;
    }
    if (track.id === song.id) {
      return song.duration != null ? { ...track, duration: song.duration } : track;
    }
    return {
      ...track,
      id: song.id,
      videoId: song.id,
      url: `https://www.youtube.com/watch?v=${song.id}`,
      duration: song.duration != null ? song.duration : track.duration
    };
  });
}

class YtmLibraryService {
  constructor(ytmAuth, options = {}) {
    this.ytmAuth = ytmAuth;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.maxTrackPages = options.maxTrackPages || MAX_TRACK_PAGES;
    this.maxCollectionPages = options.maxCollectionPages || MAX_COLLECTION_PAGES;
    this.activeControllers = new Map();
  }

  _captureEpoch() {
    return this.ytmAuth && typeof this.ytmAuth.getEpoch === 'function'
      ? this.ytmAuth.getEpoch()
      : null;
  }

  _isEpochStale(startEpoch) {
    if (startEpoch === null || startEpoch === undefined) return false;
    return !!(this.ytmAuth && typeof this.ytmAuth.getEpoch === 'function' && this.ytmAuth.getEpoch() !== startEpoch);
  }

  _getActiveAccountOrThrow(expectedAccountId = null) {
    const acc = this.ytmAuth && typeof this.ytmAuth.getRawActiveAccount === 'function'
      ? this.ytmAuth.getRawActiveAccount()
      : null;
    if (!acc || !acc.cookie) {
      const err = new Error('No authenticated YouTube Music account');
      err.code = 'NOT_AUTHENTICATED';
      err.httpStatus = 401;
      throw err;
    }
    if (expectedAccountId && String(acc.id) !== String(expectedAccountId)) {
      const err = new Error('Active account changed during request');
      err.code = 'ACCOUNT_MISMATCH';
      err.httpStatus = 409;
      throw err;
    }
    const headers = buildActiveAccountHeaders(acc);
    if (!headers) {
      const err = new Error('Active account is missing a valid YouTube SAPISID credential');
      err.code = 'INVALID_CREDENTIAL';
      err.httpStatus = 401;
      throw err;
    }
    return { account: acc, headers };
  }

  cancelRequest(requestId) {
    if (!requestId) return false;
    const ctrl = this.activeControllers.get(String(requestId));
    if (ctrl) {
      ctrl.abort();
      this.activeControllers.delete(String(requestId));
      return true;
    }
    return false;
  }

  async _postBrowse(headers, browseId, continuationToken = null, signal = null) {
    const body = {
      context: {
        client: {
          clientName: WEB_REMIX_CLIENT.clientName,
          clientVersion: WEB_REMIX_CLIENT.clientVersion,
          hl: 'en'
        }
      }
    };
    let targetUrl = `${WEB_REMIX_CLIENT.origin}/youtubei/v1/browse?prettyPrint=false`;
    if (continuationToken) {
      body.continuation = continuationToken;
      targetUrl = `${targetUrl}&continuation=${encodeURIComponent(continuationToken)}`;
    } else if (browseId) {
      body.browseId = browseId;
    }

    const res = await this.fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: signal || undefined
    });

    if (!res.ok) {
      const err = new Error(`Innertube browse failed: HTTP ${res.status}`);
      err.httpStatus = res.status;
      err.status = res.status;
      err.code = res.status === 429 ? 'RATE_LIMITED' : `HTTP_${res.status}`;
      if (res.headers && typeof res.headers.get === 'function') {
        const ra = parseRetryAfterSeconds(res.headers.get('retry-after'));
        if (ra !== null) err.retryAfter = ra;
      }
      throw err;
    }
    return await res.json();
  }

  async fetchTracksPaginated(browseId, opts = {}) {
    const startEpoch = this._captureEpoch();
    const { account, headers } = this._getActiveAccountOrThrow(opts.expectedAccountId || null);
    const effectiveBrowseId = (String(browseId).startsWith('PL') && !String(browseId).startsWith('VLPL'))
      ? `VL${browseId}`
      : String(browseId);
    const scoped = /^VL/i.test(effectiveBrowseId);
    const globalSeenIds = new Set();
    const seenTokens = new Set();
    let tracks = [];
    let pagesFetched = 0;
    let continuationRemaining = false;

    try {
      const initial = await this._postBrowse(headers, effectiveBrowseId, null, opts.signal);
      pagesFetched++;
      tracks = tracks.concat(extractTracksFromPage(initial, globalSeenIds, { scoped }));
      let token = findContinuationToken(initial, { scoped });

      while (token) {
        if (seenTokens.has(token)) break;
        if (pagesFetched >= this.maxTrackPages) {
          continuationRemaining = true;
          break;
        }
        seenTokens.add(token);
        const contData = await this._postBrowse(headers, null, token, opts.signal);
        pagesFetched++;
        const pageTracks = extractTracksFromPage(contData, globalSeenIds, { scoped });
        tracks = tracks.concat(pageTracks);
        const nextToken = findContinuationToken(contData, { scoped });
        if (!nextToken || nextToken === token) {
          token = null;
        } else {
          token = nextToken;
        }
      }

      if (this._isEpochStale(startEpoch)) {
        return {
          success: false,
          stale: true,
          accountId: account.id,
          status: 409,
          httpStatus: 409,
          errorCode: 'AUTH_EPOCH_CHANGED',
          error: 'Auth epoch changed during library request'
        };
      }

      return {
        success: true,
        accountId: account.id,
        tracks,
        complete: !continuationRemaining,
        failed: false,
        errorCode: null,
        pagesFetched,
        continuationRemaining
      };
    } catch (err) {
      return {
        success: false,
        accountId: account.id,
        tracks,
        complete: false,
        failed: true,
        error: err.message,
        errorCode: err.code || (err.name === 'AbortError' ? 'ABORTED' : 'FETCH_ERROR'),
        httpStatus: err.httpStatus || err.status || null,
        retryAfter: err.retryAfter || null,
        pagesFetched,
        continuationRemaining: true
      };
    }
  }

  async fetchLikedTracks(opts = {}) {
    return await this.fetchTracksPaginated('VLLM', opts);
  }

  async fetchLikedAlbums(opts = {}) {
    const startEpoch = this._captureEpoch();
    const { account, headers } = this._getActiveAccountOrThrow(opts.expectedAccountId || null);
    const seenIds = new Set();
    const seenTokens = new Set();
    let albums = [];
    let pagesFetched = 0;
    let continuationRemaining = false;

    try {
      const initial = await this._postBrowse(headers, 'FEmusic_liked_albums', null, opts.signal);
      pagesFetched++;
      albums = albums.concat(extractAlbumsFromPage(initial, seenIds));
      let token = findContinuationToken(initial);
      while (token) {
        if (seenTokens.has(token)) break;
        if (pagesFetched >= this.maxCollectionPages) {
          continuationRemaining = true;
          break;
        }
        seenTokens.add(token);
        const contData = await this._postBrowse(headers, null, token, opts.signal);
        pagesFetched++;
        albums = albums.concat(extractAlbumsFromPage(contData, seenIds));
        const nextToken = findContinuationToken(contData);
        token = (nextToken && nextToken !== token) ? nextToken : null;
      }
      if (this._isEpochStale(startEpoch)) {
        return {
          success: false,
          stale: true,
          accountId: account.id,
          status: 409,
          httpStatus: 409,
          errorCode: 'AUTH_EPOCH_CHANGED',
          error: 'Auth epoch changed during library request'
        };
      }

      return {
        success: true,
        accountId: account.id,
        albums,
        complete: !continuationRemaining,
        failed: false,
        errorCode: null,
        pagesFetched,
        continuationRemaining
      };
    } catch (err) {
      return {
        success: false,
        accountId: account.id,
        albums,
        complete: false,
        failed: true,
        error: err.message,
        errorCode: err.code || (err.name === 'AbortError' ? 'ABORTED' : 'FETCH_ERROR'),
        httpStatus: err.httpStatus || err.status || null,
        retryAfter: err.retryAfter || null,
        pagesFetched,
        continuationRemaining: true
      };
    }
  }

  async fetchLikedPlaylists(opts = {}) {
    const startEpoch = this._captureEpoch();
    const { account, headers } = this._getActiveAccountOrThrow(opts.expectedAccountId || null);
    const seenIds = new Set();
    const seenTokens = new Set();
    let rawPlaylists = [];
    let pagesFetched = 0;
    let continuationRemaining = false;

    try {
      const initial = await this._postBrowse(headers, 'FEmusic_liked_playlists', null, opts.signal);
      pagesFetched++;
      rawPlaylists = rawPlaylists.concat(extractPlaylistsFromPage(initial, seenIds));
      let token = findContinuationToken(initial);
      while (token) {
        if (seenTokens.has(token)) break;
        if (pagesFetched >= this.maxCollectionPages) {
          continuationRemaining = true;
          break;
        }
        seenTokens.add(token);
        const contData = await this._postBrowse(headers, null, token, opts.signal);
        pagesFetched++;
        rawPlaylists = rawPlaylists.concat(extractPlaylistsFromPage(contData, seenIds));
        const nextToken = findContinuationToken(contData);
        token = (nextToken && nextToken !== token) ? nextToken : null;
      }

      const includePlaylistTracks = opts.includePlaylistTracks === true;
      const playlists = [];
      for (const pl of rawPlaylists) {
        if (isAutoPlaylistId(pl.id || pl.playlistId || pl.browseId)) continue;
        const item = {
          id: pl.id,
          name: pl.name,
          cover: pl.cover,
          tracksHydrated: false
        };
        if (typeof pl.trackCount === 'number' && Number.isFinite(pl.trackCount)) {
          item.trackCount = pl.trackCount;
        }
        if (includePlaylistTracks && pl.id) {
          const browseId = (pl.id.startsWith('PL') && !pl.id.startsWith('VLPL')) ? `VL${pl.id}` : pl.id;
          const trackRes = await this.fetchTracksPaginated(browseId, {
            expectedAccountId: opts.expectedAccountId || null,
            signal: opts.signal
          });
          if (trackRes && trackRes.errorCode === 'ABORTED') {
            const abortErr = new Error(trackRes.error || 'Request aborted');
            abortErr.code = 'ABORTED';
            throw abortErr;
          }
          if (trackRes && trackRes.success) {
            item.tracks = Array.isArray(trackRes.tracks) ? trackRes.tracks : [];
            item.complete = trackRes.complete === true;
            item.failed = Boolean(trackRes.failed);
            item.errorCode = trackRes.errorCode || null;
            item.continuationRemaining = Boolean(trackRes.continuationRemaining);
            item.tracksHydrated = item.complete && !item.failed;
          } else {
            item.tracks = [];
            item.tracksHydrated = false;
            item.complete = false;
            item.failed = true;
            item.errorCode = (trackRes && trackRes.errorCode) || 'FETCH_ERROR';
            item.continuationRemaining = Boolean(trackRes && trackRes.continuationRemaining);
          }
        }
        playlists.push(item);
      }

      if (this._isEpochStale(startEpoch)) {
        return {
          success: false,
          stale: true,
          accountId: account.id,
          status: 409,
          httpStatus: 409,
          errorCode: 'AUTH_EPOCH_CHANGED',
          error: 'Auth epoch changed during library request'
        };
      }

      return {
        success: true,
        accountId: account.id,
        playlists,
        complete: !continuationRemaining,
        failed: false,
        errorCode: null,
        pagesFetched,
        continuationRemaining
      };
    } catch (err) {
      return {
        success: false,
        accountId: account.id,
        playlists: [],
        complete: false,
        failed: true,
        error: err.message,
        errorCode: err.code || (err.name === 'AbortError' ? 'ABORTED' : 'FETCH_ERROR'),
        httpStatus: err.httpStatus || err.status || null,
        retryAfter: err.retryAfter || null,
        pagesFetched,
        continuationRemaining: true
      };
    }
  }

  async fetchPlaylistTracksPage(playlistId, opts = {}) {
    const requestId = opts.requestId ? String(opts.requestId) : null;
    const controller = new AbortController();
    if (requestId) this.activeControllers.set(requestId, controller);
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    const signal = controller.signal;
    const expectedAccountId = opts.expectedAccountId || null;
    const continuationToken = opts.continuationToken ? String(opts.continuationToken) : null;

    let account = null;
    let headers = null;
    let pagesFetched = 0;

    try {
      const startEpoch = this._captureEpoch();
      const resolved = this._getActiveAccountOrThrow(expectedAccountId);
      account = resolved.account;
      headers = resolved.headers;

      const rawId = String(playlistId || '').trim();
      if (!rawId && !continuationToken) {
        return {
          success: false,
          accountId: account.id,
          tracks: [],
          nextContinuationToken: null,
          complete: false,
          pagesFetched: 0,
          failed: true,
          errorCode: 'MISSING_ID',
          httpStatus: 400,
          retryAfter: null
        };
      }

      const effectiveBrowseId = (rawId.startsWith('PL') && !rawId.startsWith('VLPL'))
        ? `VL${rawId}`
        : rawId;

      const data = await this._postBrowse(
        headers,
        continuationToken ? null : effectiveBrowseId,
        continuationToken,
        signal
      );
      pagesFetched = 1;

      if (expectedAccountId) {
        const after = this._getActiveAccountOrThrow(expectedAccountId);
        if (after.account.id !== expectedAccountId) {
          const err = new Error('Active account changed during request');
          err.code = 'ACCOUNT_MISMATCH';
          throw err;
        }
      }

      if (this._isEpochStale(startEpoch)) {
        return {
          success: false,
          stale: true,
          accountId: account.id,
          status: 409,
          httpStatus: 409,
          errorCode: 'AUTH_EPOCH_CHANGED',
          error: 'Auth epoch changed during playlist request'
        };
      }

      const seenIds = new Set();
      const tracks = extractTracksFromPage(data, seenIds, { scoped: true });
      const rawNext = findContinuationToken(data, { scoped: true });
      const nextContinuationToken = (rawNext && rawNext !== continuationToken) ? rawNext : null;

      if (this._isEpochStale(startEpoch)) {
        return {
          success: false,
          stale: true,
          accountId: account.id,
          status: 409,
          httpStatus: 409,
          errorCode: 'AUTH_EPOCH_CHANGED',
          error: 'Auth epoch changed during library request'
        };
      }

      return {
        success: true,
        accountId: account.id,
        tracks,
        nextContinuationToken,
        complete: !nextContinuationToken,
        pagesFetched,
        failed: false,
        errorCode: null,
        httpStatus: 200,
        retryAfter: null
      };
    } catch (err) {
      return {
        success: false,
        accountId: account ? account.id : null,
        tracks: [],
        nextContinuationToken: null,
        complete: false,
        pagesFetched,
        failed: true,
        error: err.message,
        errorCode: err.code || (err.name === 'AbortError' ? 'ABORTED' : 'FETCH_ERROR'),
        httpStatus: err.httpStatus || err.status || null,
        retryAfter: err.retryAfter || null
      };
    } finally {
      if (requestId && this.activeControllers.get(requestId) === controller) {
        this.activeControllers.delete(requestId);
      }
    }
  }

  async _fetchAndroidVrAlbumQueue(playlistId, signal) {
    if (!playlistId || !String(playlistId).startsWith('OLAK')) return null;
    const body = {
      context: {
        client: {
          clientName: 'ANDROID_VR',
          clientVersion: '1.73.21',
          deviceMake: 'Pico',
          deviceModel: 'A8110',
          osName: 'Android',
          osVersion: '10',
          androidSdkVersion: 29,
          hl: 'en',
          gl: 'US'
        }
      },
      playlistId: String(playlistId),
      contentCheckOk: true,
      racyCheckOk: true
    };
    const res = await this.fetchImpl('https://youtubei.googleapis.com/youtubei/v1/next?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'com.google.android.apps.youtube.vr.pico/1.73.21 (Linux; U; Android 10; A8110 Build/QKQ1) gzip'
      },
      body: JSON.stringify(body),
      signal
    });
    if (!res.ok) return null;
    const nextData = await res.json();
    return parseAlbumQueueSongs(nextData);
  }

  async fetchPublicAlbum(albumId, opts = {}) {
    const rawId = String(albumId || '').trim();
    if (!rawId) {
      return {
        success: false,
        albumId: rawId,
        tracks: [],
        failed: true,
        error: 'Missing albumId',
        errorCode: 'MISSING_ID',
        httpStatus: 400,
        source: null,
        fallbackUsed: false,
        fallbackReason: null
      };
    }

    const signal = opts.signal || undefined;
    const anonHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Origin: WEB_REMIX_CLIENT.origin,
      Referer: `${WEB_REMIX_CLIENT.origin}/`
    };

    try {
      const data = await this._postBrowse(anonHeaders, rawId, null, signal);
      let tracks = extractTracksFromPage(data, new Set());
      const saveId = extractAlbumSaveId(data);
      if (saveId && tracks.length > 0) {
        try {
          const queueSongs = await this._fetchAndroidVrAlbumQueue(saveId, signal);
          if (queueSongs) {
            tracks = applyAlbumQueueSongs(tracks, queueSongs);
          }
        } catch (qErr) {
          if (qErr.name === 'AbortError' || qErr.code === 'ABORTED') throw qErr;
        }
      }
      return {
        success: true,
        albumId: rawId,
        tracks,
        failed: false,
        errorCode: null,
        source: 'WEB_REMIX',
        fallbackUsed: false,
        fallbackReason: null
      };
    } catch (err) {
      const isAborted = err.name === 'AbortError' || err.code === 'ABORTED' || (signal && signal.aborted);
      const shouldFallback = !isAborted && (
        err.httpStatus === 403 ||
        err.status === 403 ||
        err.httpStatus === 400 ||
        err.code === 'CONSENT_REQUIRED' ||
        err.code === 'CLIENT_DRIFT'
      );

      if (!shouldFallback) {
        return {
          success: false,
          albumId: rawId,
          tracks: [],
          failed: true,
          error: err.message,
          errorCode: isAborted ? 'ABORTED' : (err.code || 'FETCH_ERROR'),
          httpStatus: err.httpStatus || err.status || null,
          source: 'WEB_REMIX',
          fallbackUsed: false,
          fallbackReason: null
        };
      }

      const fallbackReason = err.code || `HTTP_${err.httpStatus || err.status || 403}`;
      try {
        const vrBody = {
          context: {
            client: {
              clientName: 'ANDROID_VR',
              clientVersion: '1.61.48',
              hl: 'en'
            }
          },
          browseId: rawId
        };
        const vrRes = await this.fetchImpl('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'
          },
          body: JSON.stringify(vrBody),
          signal
        });
        if (!vrRes.ok) {
          const vrErr = new Error(`ANDROID_VR album_queue failed: HTTP ${vrRes.status}`);
          vrErr.httpStatus = vrRes.status;
          vrErr.code = `HTTP_${vrRes.status}`;
          throw vrErr;
        }
        const vrData = await vrRes.json();
        let tracks = extractTracksFromPage(vrData, new Set());
        const saveId = extractAlbumSaveId(vrData);
        if (saveId && tracks.length > 0) {
          try {
            const queueSongs = await this._fetchAndroidVrAlbumQueue(saveId, signal);
            if (queueSongs) {
              tracks = applyAlbumQueueSongs(tracks, queueSongs);
            }
          } catch (qErr) {
            if (qErr.name === 'AbortError' || qErr.code === 'ABORTED') throw qErr;
          }
        }
        return {
          success: true,
          albumId: rawId,
          tracks,
          failed: false,
          errorCode: null,
          source: 'ANDROID_VR',
          fallbackUsed: true,
          fallbackReason
        };
      } catch (vrErr) {
        const vrAborted = vrErr.name === 'AbortError' || vrErr.code === 'ABORTED' || (signal && signal.aborted);
        return {
          success: false,
          albumId: rawId,
          tracks: [],
          failed: true,
          error: vrErr.message,
          errorCode: vrAborted ? 'ABORTED' : (vrErr.code || 'FETCH_ERROR'),
          httpStatus: vrErr.httpStatus || vrErr.status || null,
          source: 'ANDROID_VR',
          fallbackUsed: true,
          fallbackReason
        };
      }
    }
  }

  async fetchFullLibrary(opts = {}) {
    const requestId = opts.requestId ? String(opts.requestId) : null;
    const controller = new AbortController();
    if (requestId) this.activeControllers.set(requestId, controller);
    const mergedOpts = { ...opts, signal: opts.signal || controller.signal };

    try {
      const startEpoch = this._captureEpoch();
      const { account } = this._getActiveAccountOrThrow(opts.expectedAccountId || null);
      const doLikes = opts.doLikes !== false;
      const doPlaylists = opts.doPlaylists !== false;
      const doAlbums = opts.doAlbums !== false;

      const [likesRes, playlistsRes, albumsRes] = await Promise.all([
        doLikes ? this.fetchLikedTracks(mergedOpts) : Promise.resolve({ success: true, tracks: [], complete: true, failed: false, errorCode: null, pagesFetched: 0, continuationRemaining: false }),
        doPlaylists ? this.fetchLikedPlaylists(mergedOpts) : Promise.resolve({ success: true, playlists: [], complete: true, failed: false, errorCode: null, pagesFetched: 0, continuationRemaining: false }),
        doAlbums ? this.fetchLikedAlbums(mergedOpts) : Promise.resolve({ success: true, albums: [], complete: true, failed: false, errorCode: null, pagesFetched: 0, continuationRemaining: false })
      ]);

      if (this._isEpochStale(startEpoch)) {
        return {
          success: false,
          stale: true,
          accountId: account.id,
          status: 409,
          httpStatus: 409,
          errorCode: 'AUTH_EPOCH_CHANGED',
          error: 'Auth epoch changed during library request'
        };
      }

      const rateLimitedRes = [likesRes, playlistsRes, albumsRes].find(r => r && r.httpStatus === 429);
      if (rateLimitedRes) {
        return {
          success: false,
          accountId: account.id,
          status: 429,
          httpStatus: 429,
          retryAfter: rateLimitedRes.retryAfter || null,
          errorCode: 'RATE_LIMITED',
          error: rateLimitedRes.error || 'HTTP 429 rate limited'
        };
      }

      const abortedRes = [likesRes, playlistsRes, albumsRes].find(r => r && r.errorCode === 'ABORTED');
      if (abortedRes || (mergedOpts.signal && mergedOpts.signal.aborted)) {
        return {
          success: false,
          accountId: account.id,
          status: 499,
          httpStatus: 499,
          errorCode: 'ABORTED',
          error: (abortedRes && abortedRes.error) || 'Request aborted'
        };
      }

      const requestedSources = [
        doLikes ? { name: 'likes', res: likesRes } : null,
        doPlaylists ? { name: 'playlists', res: playlistsRes } : null,
        doAlbums ? { name: 'albums', res: albumsRes } : null
      ].filter(Boolean);
      const requestedResults = requestedSources.map(s => s.res);
      const allFailed = requestedResults.length > 0 && requestedResults.every(r => r.failed);
      const anyFailed = requestedResults.some(r => r.failed);
      const partialSuccess = !allFailed && anyFailed;
      const failedSources = requestedSources.filter(s => s.res.failed).map(s => s.name);
      const allFailedSources = [
        doLikes && likesRes.failed ? 'likes' : null,
        doPlaylists && playlistsRes.failed ? 'playlists' : null,
        doAlbums && albumsRes.failed ? 'albums' : null
      ].filter(Boolean);
      const allFailedDiagnostics = {
        accountId: account.id,
        likesCount: (likesRes.tracks || []).length,
        playlistsCount: (playlistsRes.playlists || []).length,
        albumsCount: (albumsRes.albums || []).length,
        likes: { complete: likesRes.complete, failed: likesRes.failed, errorCode: likesRes.errorCode, pagesFetched: likesRes.pagesFetched },
        playlists: { complete: playlistsRes.complete, failed: playlistsRes.failed, errorCode: playlistsRes.errorCode, pagesFetched: playlistsRes.pagesFetched },
        albums: { complete: albumsRes.complete, failed: albumsRes.failed, errorCode: albumsRes.errorCode, pagesFetched: albumsRes.pagesFetched }
      };
      if (allFailed) {
        const firstErr = requestedResults[0];
        return {
          success: false,
          accountId: account.id,
          status: firstErr.httpStatus || 502,
          httpStatus: firstErr.httpStatus || 502,
          errorCode: firstErr.errorCode || 'FETCH_ERROR',
          error: firstErr.error || 'Failed to fetch YouTube Music library',
          failedSources: allFailedSources,
          diagnostics: allFailedDiagnostics
        };
      }

      if (this._isEpochStale(startEpoch)) {
        return {
          success: false,
          stale: true,
          accountId: account.id,
          status: 409,
          httpStatus: 409,
          errorCode: 'AUTH_EPOCH_CHANGED',
          error: 'Auth epoch changed during library request'
        };
      }

      const likes = likesRes.tracks || [];
      const playlists = playlistsRes.playlists || [];
      const albums = albumsRes.albums || [];

      return {
        success: true,
        partialSuccess,
        failedSources,
        accountId: account.id,
        likes,
        likesMeta: {
          complete: likesRes.complete,
          failed: likesRes.failed,
          errorCode: likesRes.errorCode,
          pagesFetched: likesRes.pagesFetched,
          continuationRemaining: likesRes.continuationRemaining
        },
        playlists,
        playlistsMeta: {
          complete: playlistsRes.complete,
          failed: playlistsRes.failed,
          errorCode: playlistsRes.errorCode,
          pagesFetched: playlistsRes.pagesFetched,
          continuationRemaining: playlistsRes.continuationRemaining
        },
        albums,
        albumsMeta: {
          complete: albumsRes.complete,
          failed: albumsRes.failed,
          errorCode: albumsRes.errorCode,
          pagesFetched: albumsRes.pagesFetched,
          continuationRemaining: albumsRes.continuationRemaining
        },
        diagnostics: {
          likes: {
            count: likes.length,
            pagesFetched: likesRes.pagesFetched || 0,
            complete: Boolean(likesRes.complete),
            failed: Boolean(likesRes.failed),
            errorCode: likesRes.errorCode || null
          },
          playlists: {
            count: playlists.length,
            pagesFetched: playlistsRes.pagesFetched || 0,
            complete: Boolean(playlistsRes.complete),
            failed: Boolean(playlistsRes.failed),
            errorCode: playlistsRes.errorCode || null
          },
          albums: {
            count: albums.length,
            pagesFetched: albumsRes.pagesFetched || 0,
            complete: Boolean(albumsRes.complete),
            failed: Boolean(albumsRes.failed),
            errorCode: albumsRes.errorCode || null
          }
        }
      };
    } catch (err) {
      return {
        success: false,
        status: err.httpStatus || err.status || 500,
        httpStatus: err.httpStatus || err.status || 500,
        retryAfter: err.retryAfter || null,
        errorCode: err.code || (err.name === 'AbortError' ? 'ABORTED' : 'FETCH_ERROR'),
        error: err.message
      };
    } finally {
      if (requestId) this.activeControllers.delete(requestId);
    }
  }
}

module.exports = {
  YtmLibraryService,
  buildActiveAccountHeaders,
  extractTracksFromPage,
  extractAlbumsFromPage,
  extractPlaylistsFromPage,
  findContinuationToken,
  isAutoPlaylistId,
  playlistScopes,
  parseDurationSec,
  parseRetryAfterSeconds
};
