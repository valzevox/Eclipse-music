// src/main/youtube-data.js
// language: JavaScript (CommonJS) / file: src/main/youtube-data.js / runtime: Node.js / Electron Main / target: Eclipse PC
'use strict';

const API_BASE = 'https://www.googleapis.com/youtube/v3';

const YTM_OAUTH_CAPABILITIES = Object.freeze({
  accountIdentity: true,
  likedSongs: true,
  likedSongsLimit: 1000,
  playlists: true,
  savedAlbums: false,
  innertubeOnlyData: false,
  playbackStreamAuth: false,
  brandAccountSwitcher: false
});

const YTM_OAUTH_LIMITATIONS = Object.freeze([
  'Liked videos are capped at the 1,000 most recent items via YouTube Data API v3.',
  'Saved albums are unavailable via Google Desktop OAuth (requires session cookies).',
  'InnerTube-only data (home, history, uploads, lyrics, album pages, explore/charts) is unavailable via OAuth.',
  'Account-gated playback stream authorization requires YouTube Music session cookies.',
  'Brand Account switching is unavailable via OAuth; pick the desired channel during Google sign-in.'
]);

function redactTokenText(text, accessToken) {
  let out = typeof text === 'string' ? text : String(text || '');
  if (typeof accessToken === 'string' && accessToken.length > 0) {
    out = out.split(accessToken).join('[REDACTED]');
  }
  return out
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]');
}

// Cascading Thumbnail Ladder (maxres -> sddefault -> hq720 -> hqdefault)
function thumbnailUrl(thumbnails, videoId = null) {
  if (thumbnails && typeof thumbnails === 'object') {
    for (const key of ['maxres', 'standard', 'high', 'medium', 'default']) {
      if (thumbnails[key] && thumbnails[key].url) return thumbnails[key].url;
    }
  }
  if (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  }
  return '';
}

function httpsThumbnailUrl(thumbnails) {
  const url = thumbnailUrl(thumbnails, null);
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

function getCascadingThumbnails(videoId) {
  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return [];
  return [
    `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/sddefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/hq720.jpg`,
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
  ];
}

function durationInSeconds(value) {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value || '');
  if (!match) return 0;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

function extractApiErrorReasons(data) {
  if (!data || !data.error || !Array.isArray(data.error.errors)) return [];
  return data.error.errors
    .map((entry) => (entry && typeof entry.reason === 'string' ? entry.reason : ''))
    .filter(Boolean);
}

async function fetchJson(url, accessToken, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`
    },
    redirect: 'error',
    signal: AbortSignal.timeout(30000)
  });
  let data;
  try {
    data = await response.json();
  } catch (_) {
    data = {};
  }
  if (!response.ok) {
    const reasons = extractApiErrorReasons(data);
    const rawMessage = data && data.error && typeof data.error.message === 'string'
      ? data.error.message
      : `YouTube API request failed: HTTP ${response.status}`;
    const safeMessage = redactTokenText(rawMessage, accessToken);

    let err;
    if (reasons.includes('youtubeSignupRequired')) {
      err = new Error('This Google account does not have a YouTube channel yet. Create a YouTube channel and try again.');
      err.code = 'YOUTUBE_SIGNUP_REQUIRED';
    } else if (response.status === 401) {
      err = new Error(safeMessage || 'Google OAuth access token expired or was rejected.');
      err.code = 'TOKEN_EXPIRED';
    } else if (response.status === 403) {
      const isQuota = reasons.some((r) => r === 'quotaExceeded' || r === 'dailyLimitExceeded' || r === 'rateLimitExceeded');
      err = new Error(safeMessage);
      err.code = isQuota ? 'QUOTA_EXCEEDED' : 'FORBIDDEN';
    } else if (response.status === 429) {
      err = new Error(safeMessage || 'YouTube API rate limit reached. Please try again shortly.');
      err.code = 'RATE_LIMITED';
    } else if (response.status >= 500) {
      err = new Error(safeMessage || 'YouTube API is temporarily unavailable.');
      err.code = 'UPSTREAM_UNAVAILABLE';
    } else {
      err = new Error(safeMessage);
      err.code = `HTTP_${response.status}`;
    }
    err.httpStatus = response.status;
    err.reasons = reasons;
    throw err;
  }
  return data;
}

async function fetchChannelIdentity(accessToken, fetchImpl = fetch) {
  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    const err = new Error('Missing Google OAuth access token');
    err.code = 'TOKEN_MISSING';
    throw err;
  }
  const url = new URL(`${API_BASE}/channels`);
  url.searchParams.set('part', 'snippet');
  url.searchParams.set('mine', 'true');
  const data = await fetchJson(url, accessToken.trim(), fetchImpl);
  const item = data && Array.isArray(data.items) && data.items.length > 0 ? data.items[0] : null;
  if (!item || !item.id || typeof item.id !== 'string' || !item.id.trim()) {
    const err = new Error('No YouTube channel was found for this Google account.');
    err.code = 'NO_CHANNEL';
    throw err;
  }
  const snippet = item.snippet && typeof item.snippet === 'object' ? item.snippet : {};
  const id = item.id.trim();
  const displayName = typeof snippet.title === 'string' && snippet.title.trim()
    ? snippet.title.trim()
    : id;
  const handle = typeof snippet.customUrl === 'string' && snippet.customUrl.trim()
    ? snippet.customUrl.trim()
    : null;
  const avatarUrl = httpsThumbnailUrl(snippet.thumbnails);
  return {
    id,
    displayName,
    handle,
    avatarUrl
  };
}

async function listAll(path, params, accessToken, fetchImpl) {
  const items = [];
  const pageTokens = new Set();
  let pageToken = '';
  let totalResults = 0;
  do {
    const url = new URL(`${API_BASE}/${path}`);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, String(value));
    }
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const page = await fetchJson(url, accessToken, fetchImpl);
    if (Array.isArray(page.items)) items.push(...page.items);
    totalResults = Math.max(totalResults, Number(page.pageInfo && page.pageInfo.totalResults) || 0);
    pageToken = page.nextPageToken || '';
    if (pageToken && pageTokens.has(pageToken)) {
      throw new Error('YouTube API returned a repeated page token');
    }
    if (pageToken) pageTokens.add(pageToken);
  } while (pageToken);
  return { items, totalResults };
}

function mapTrack(item, platform) {
  const snippet = item && item.snippet;
  const id = (item && item.contentDetails && item.contentDetails.videoId) ||
    (snippet && snippet.resourceId && snippet.resourceId.videoId);
  if (!id || !snippet) return null;
  return {
    title: snippet.title || 'untitled',
    artist: snippet.videoOwnerChannelTitle || snippet.channelTitle || '',
    duration: 0,
    id,
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
    platform,
    thumbnail: thumbnailUrl(snippet.thumbnails),
    cover: thumbnailUrl(snippet.thumbnails)
  };
}

function mapVideo(video, platform) {
  const snippet = video && video.snippet;
  if (!video || !video.id || !snippet) return null;
  const cover = thumbnailUrl(snippet.thumbnails);
  return {
    title: snippet.title || 'untitled',
    artist: snippet.channelTitle || '',
    duration: durationInSeconds(video.contentDetails && video.contentDetails.duration),
    id: video.id,
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`,
    platform,
    thumbnail: cover,
    cover
  };
}

async function addDurations(tracks, accessToken, fetchImpl) {
  const ids = [...new Set(tracks.map((track) => track.id))];
  const durations = new Map();
  for (let index = 0; index < ids.length; index += 50) {
    const url = new URL(`${API_BASE}/videos`);
    url.searchParams.set('part', 'contentDetails');
    url.searchParams.set('id', ids.slice(index, index + 50).join(','));
    const result = await fetchJson(url, accessToken, fetchImpl);
    for (const video of result.items || []) {
      if (video.id && video.contentDetails) {
        durations.set(video.id, durationInSeconds(video.contentDetails.duration));
      }
    }
  }
  for (const track of tracks) {
    track.duration = durations.get(track.id) || 0;
  }
}

async function fetchYouTubeLibrary(accessToken, options = {}, fetchImpl = fetch) {
  if (!accessToken) throw new Error('Sign in to Google before importing your YouTube library');
  const platform = options.platform === 'ytmusic' ? 'ytmusic' : 'youtube';
  const doLikes = options.doLikes !== false;
  const doPlaylists = options.doPlaylists !== false;
  const likedVideos = doLikes
    ? await listAll('videos', {
      part: 'snippet,contentDetails',
      myRating: 'like',
      maxResults: 50
    }, accessToken, fetchImpl)
    : { items: [], totalResults: 0 };
  const likes = likedVideos.items.map((item) => mapVideo(item, platform)).filter(Boolean);
  const userPlaylists = doPlaylists
    ? await listAll('playlists', {
      part: 'snippet,contentDetails',
      mine: true,
      maxResults: 50
    }, accessToken, fetchImpl)
    : { items: [] };
  const playlists = [];
  for (const item of userPlaylists.items) {
    if (!item.id || !item.snippet) continue;
    const playlistTracks = await listAll('playlistItems', {
      part: 'snippet,contentDetails',
      playlistId: item.id,
      maxResults: 50
    }, accessToken, fetchImpl);
    playlists.push({
      id: item.id,
      name: item.snippet.title || 'Playlist',
      cover: thumbnailUrl(item.snippet.thumbnails),
      tracks: playlistTracks.items.map((track) => mapTrack(track, platform)).filter(Boolean)
    });
  }
  await addDurations(
    playlists.flatMap((playlist) => playlist.tracks),
    accessToken,
    fetchImpl
  );
  return {
    likes,
    likedTracks: likes,
    playlists,
    savedAlbums: [],
    likedTracksLimit: 1000,
    partial: true,
    capabilities: YTM_OAUTH_CAPABILITIES,
    limitations: [...YTM_OAUTH_LIMITATIONS],
    warning: likedVideos.totalResults > 1000
      ? 'YouTube API only provides the most recent 1,000 liked videos.'
      : ''
  };
}

module.exports = {
  YTM_OAUTH_CAPABILITIES,
  YTM_OAUTH_LIMITATIONS,
  fetchChannelIdentity,
  fetchYouTubeLibrary,
  durationInSeconds,
  thumbnailUrl,
  getCascadingThumbnails
};
