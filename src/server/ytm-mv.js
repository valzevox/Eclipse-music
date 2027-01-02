// JavaScript / ytm-mv.js / Node.js / Music Video Resolver (Official YouTube Data API v3 + Fallback)
// Part of Eclipse Music Player — MIT License

const { execFile } = require('node:child_process');
const { Innertube } = require('youtubei.js');
const mvMappingStore = require('./mv-mapping-store');
const { ytDlpCommand } = require('../shared/platform');

const CONFIDENCE_THRESHOLD = 0.50;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_DATA_API_BASE = 'https://www.googleapis.com/youtube/v3';
const DEFAULT_REGION = 'VN';
const DEFAULT_LANGUAGE = 'vi';
const POSITIVE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const NEGATIVE_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const STREAM_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_CACHE_ENTRIES = 200;
const API_TIMEOUT_MS = 8000;

const VISIONOS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const QUALITY_HEIGHT_MAP = {
  auto: Infinity,
  '1080p': 1080,
  '720p': 720,
  '480p': 480,
  '360p': 360
};
const STANDARD_QUALITY_BUCKETS = [
  { label: '1080p', height: 1080 },
  { label: '720p', height: 720 },
  { label: '480p', height: 480 },
  { label: '360p', height: 360 }
];

const discoveryCache = new Map();
const inflightLookups = new Map();
const streamCache = new Map();
const inflightStreamLookups = new Map();
const streamLookupVersionByVid = new Map();
const storyboardCache = new Map();
const inflightStoryboardLookups = new Map();
const storyboardLookupVersionByVid = new Map();

let innertubePromise = null;
async function getInnertube() {
  if (!innertubePromise) {
    innertubePromise = Innertube.create({ gl: DEFAULT_REGION, hl: DEFAULT_LANGUAGE });
  }
  return await innertubePromise;
}

function getYouTubeDataApiKey(opts = {}) {
  const raw = opts.apiKey ?? process.env.ECLIPSE_YT_DATA_API_KEY ?? process.env.YOUTUBE_DATA_API_KEY ?? '';
  return String(raw).trim();
}

function redactApiKey(input, apiKey = '') {
  let text = String(input || '');
  if (apiKey) {
    text = text.split(apiKey).join('[REDACTED]');
  }
  text = text.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
  return text;
}

function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[「【『［\[\(][^」】』］\]\)]*(?:vietsub|engsub|romaji|hiragana|kanji|lyrics?|karaoke|sub\b|audio|official)[^」】』］\]\)]*[」】』］\]\)]/gi, ' ')
    .replace(/\((?:official\s*(?:music\s*)?video|mv|m\/v|hd|4k|explicit|clean)[^)]*\)/gi, ' ')
    .replace(/\[(?:official\s*(?:music\s*)?video|mv|m\/v|hd|4k)[^\]]*\]/gi, ' ')
    .replace(/[「【『［].*?[」】』］]/gu, ' ')
    .replace(/\b(?:feat\.?|ft\.?|featuring)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NOT_THE_MV = /\b(remix|lyrics?|karaoke|cover|live|acoustic|instrumental|reaction|audio|visuali[sz]er|360|8d|slowed|reverb|nightcore|sped up|tiktok|piano|guitar|tutorial|dance practice|behind|making|teaser|trailer|mashup|fancam|shorts|hau truong|mv che|loi bai hat|beat|awards?|stage|concert|showcase|festival|performance)\b/i;
const LOOKS_LIKE_MV = /\b(mv|m v|music video|official video|official mv)\b/i;
const NOT_A_NAME = new Set(['official', 'vevo', 'music', 'channel', 'tv', 'entertainment', 'records', 'the']);
const TAG_WORDS = new Set(['official', 'music', 'video', 'mv', 'm', 'v', 'lyric', 'lyrics', 'audio', 'hd', '4k', 'visualizer', 'full', 'ver', 'version', 'performance', 'vietsub', 'live', 'color', 'coded']);

function isTopicChannel(channelName) {
  return /\s-\s*topic$/i.test(String(channelName || '').trim());
}

function leadArtistWords(artist) {
  const cleaned = String(artist || '').replace(/\s*-\s*topic$/i, '').trim();
  const lead = cleaned.split(/\s*(?:,|&|\bx\b|\bft\.?|\bfeat\.?|\bwith\b)\s*/i)[0];
  return normalizeText(lead).split(' ').filter((w) => w && !NOT_A_NAME.has(w));
}

function cleanSegment(title) {
  return String(title || '')
    .replace(/\s*[([][^)\]]*\b(official|mv|m\/v|video|audio|lyrics?|visuali[sz]er|live|performance|4k|hd|hq|remaster(ed)?)\b[^)\]]*[)\]]/gi, ' ')
    .replace(/\s*[([]\s*(feat|ft)\.?\s[^)\]]*[)\]]/gi, ' ')
    .replace(/\s*[([][^)\]]*\b(explicit|clean|radio edit|ver\.?|version|edit)\b[^)\]]*[)\]]/gi, ' ')
    .replace(/\s+-\s+[^-|]*\b(explicit|clean|radio edit|ver\.?|version)\b[^-|]*$/i, ' ')
    .replace(/\s+(feat|ft)\.?\s.*$/i, ' ')
    .replace(/\s+-\s+(official|lyrics?|audio|video).*$/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleSegments(title, artist) {
  const parts = String(title || '').split(/\s*[|｜]\s*/).map(cleanSegment).filter(Boolean);
  const words = leadArtistWords(artist);
  const tagOnly = (p) => normalizeText(p).split(' ').every((w) => !w || TAG_WORDS.has(w));
  const artistLike = (p) => {
    const w = normalizeText(p).split(' ').filter(Boolean);
    if (!words.length || !w.length) return false;
    if (w.every((x) => words.includes(x) || ['x', 'ft', 'feat', 'and'].includes(x))) return true;
    return /\s(x|ft\.?|feat\.?)\s|&|,/i.test(p) && w.some((x) => words.includes(x));
  };
  const trimTags = (p) => {
    const w = p.split(/\s+/);
    while (w.length > 1 && TAG_WORDS.has(normalizeText(w[w.length - 1]))) w.pop();
    return w.join(' ');
  };
  const named = parts.filter((p) => !tagOnly(p)).map(trimTags);
  const song = named.filter((p) => !artistLike(p));
  return song.length ? song : named;
}

function songPart(title, words) {
  const clean = String(title || '').trim();
  const sides = clean.split(/\s+[-–—]\s+/);
  if (sides.length === 2 && words.length) {
    const [a, b] = sides.map((x) => normalizeText(x).split(' '));
    if (words.every((w) => b.includes(w)) && a.join('').length >= 2) return normalizeText(sides[0]);
    if (words.every((w) => a.includes(w)) && b.join('').length >= 2) return normalizeText(sides[1]);
  }
  return normalizeText(clean);
}

function songParts(title, artist, words = leadArtistWords(artist)) {
  return titleSegments(title, artist).map((p) => songPart(p, words)).filter(Boolean);
}

function tokenOverlap(a, b) {
  const ta = new Set(normalizeText(a).split(' ').filter(Boolean));
  const tb = new Set(normalizeText(b).split(' ').filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let hits = 0;
  for (const t of ta) {
    if (tb.has(t)) hits++;
  }
  return hits / Math.max(ta.size, tb.size);
}

function parseIsoDurationSec(iso) {
  if (typeof iso !== 'string') return null;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim());
  if (!m) return null;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const s = Number(m[3] || 0);
  return h * 3600 + min * 60 + s;
}

function parseDurationSec(raw) {
  if (Number.isFinite(raw)) return raw;
  if (raw && Number.isFinite(raw.seconds)) return raw.seconds;
  const text = typeof raw === 'string' ? raw : raw?.text;
  if (!text || typeof text !== 'string') return null;
  if (/^PT/i.test(text.trim())) return parseIsoDurationSec(text);
  const parts = text.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function buildEmbedUrl(videoId) {
  return `https://www.youtube.com/embed/${videoId}?enablejsapi=1&autoplay=1&playsinline=1&rel=0&modestbranding=1`;
}

function buildCacheKey({ title, artist, customQuery, regionCode, language }) {
  return `${normalizeText(artist)}::${normalizeText(title)}::${normalizeText(customQuery)}::${String(regionCode || DEFAULT_REGION).toUpperCase()}::${String(language || DEFAULT_LANGUAGE).toLowerCase()}`;
}

function getCachedDiscovery(key, now = Date.now()) {
  const entry = discoveryCache.get(key);
  if (!entry) return null;
  if (now > entry.expiresAt) {
    discoveryCache.delete(key);
    return null;
  }
  discoveryCache.delete(key);
  discoveryCache.set(key, entry);
  return entry.value;
}

function setCachedDiscovery(key, value, ttlMs, now = Date.now()) {
  if (!key) return;
  if (discoveryCache.has(key)) {
    discoveryCache.delete(key);
  } else if (discoveryCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = discoveryCache.keys().next().value;
    if (oldestKey !== undefined) discoveryCache.delete(oldestKey);
  }
  discoveryCache.set(key, {
    value,
    expiresAt: now + ttlMs
  });
}

function clearCache() {
  discoveryCache.clear();
  inflightLookups.clear();
  streamCache.clear();
  inflightStreamLookups.clear();
  streamLookupVersionByVid.clear();
  storyboardCache.clear();
  inflightStoryboardLookups.clear();
  storyboardLookupVersionByVid.clear();
}

function scoreCandidate(candidate, track = {}) {
  const candTitleRaw = String(candidate.title?.toString?.() || candidate.title || '');
  const candTitleLower = candTitleRaw.toLowerCase();
  const candArtistRaw = String(candidate.author?.name || candidate.author?.text || candidate.channelTitle || candidate.artist || '');
  // Reject "Artist - Topic" channels: they hold YouTube's auto-generated audio tracks, never an MV
  if (isTopicChannel(candArtistRaw)) {
    return 0;
  }

  const trackTitle = String(track.title || '');
  const trackArtist = String(track.artist || '');
  const customQuery = String(track.customQuery || '');
  const trackTitleLower = trackTitle.toLowerCase();
  const intentTextLower = `${trackTitleLower} ${customQuery.toLowerCase()}`.trim();
  const intentNorm = normalizeText(intentTextLower);

  let score = 0;

  // Title similarity (up to +0.45), using Vietnamese-aware songParts when available
  const titleTarget = trackTitle || customQuery;
  const words = leadArtistWords(trackArtist);
  const parts = songParts(titleTarget, trackArtist, words);
  const candTitleNorm = normalizeText(candTitleRaw);
  const candTitleFull = normalizeText(candTitleRaw.replace(/[()[\]<>‹›]/g, ' '));
  const titleSim = Math.max(
    tokenOverlap(candTitleRaw, titleTarget),
    parts.length > 0 && parts.every((p) => candTitleNorm.includes(p) || candTitleFull.includes(p)) ? 0.95 : 0
  );
  score += titleSim * 0.45;

  // Artist / channel match (up to +0.25)
  const normTrackArtist = normalizeText(trackArtist);
  const artistSim = Math.max(
    tokenOverlap(candArtistRaw, trackArtist),
    normTrackArtist && candTitleNorm.includes(normTrackArtist) ? 0.8 : 0,
    words.length > 0 && words.every((w) => normalizeText(candArtistRaw).split(' ').includes(w)) ? 0.9 : 0
  );
  score += artistSim * 0.25;

  // Official channel / VEVO bonus (+0.15)
  const isOfficialChannel = Boolean(
    candidate.author?.is_verified ||
    candidate.author?.is_official_artist_channel ||
    /vevo|official/i.test(candArtistRaw)
  );
  if (isOfficialChannel) score += 0.15;

  // Official MV keyword bonus (+0.15)
  if (LOOKS_LIKE_MV.test(candTitleFull) || /\b(official\s*(music\s*)?video|official\s*mv|m\/v)\b/i.test(candTitleLower)) {
    score += 0.15;
  }

  // Duration proximity (+0.10 / +0.05 / -0.20)
  const candDur = parseDurationSec(candidate.duration ?? candidate.durationSec);
  const trackDur = parseDurationSec(track.durationSec);
  if (Number.isFinite(candDur) && Number.isFinite(trackDur) && trackDur > 0) {
    const diff = Math.abs(candDur - trackDur);
    if (diff <= 15) score += 0.10;
    else if (diff <= 30) score += 0.05;
    else if (diff > 90) score -= 0.20;
  }

  // Negative penalties unless original track title or customQuery explicitly contains them
  const penalties = [
    [/\b(lyric\s*video|lyrics?|loi bai hat)\b/i, 0.35],
    [/\b(official\s*audio|audio\s*only)\b/i, 0.35],
    [/\b(karaoke|instrumental|beat)\b/i, 0.45],
    [/\bcover\b/i, 0.40],
    [/\blive\b/i, 0.25],
    [/\b(sped\s*up|slowed|reverb|nightcore)\b/i, 0.40],
    [/\bremix\b/i, 0.30],
    [/\b(reaction|teaser|trailer|hau truong|behind|making)\b/i, 0.45],
    [/\b(shorts?|fan\s*edit|fan\s*made|fmv|mv che|fancam)\b|#shorts\b/i, 0.45]
  ];
  for (const [re, penalty] of penalties) {
    if ((re.test(candTitleLower) || re.test(candTitleFull)) && !(re.test(intentTextLower) || re.test(intentNorm))) {
      score -= penalty;
    }
  }

  // Never silently auto-select a weak title-only match when artist is known and mismatched
  if (normTrackArtist && artistSim < 0.2) {
    score = Math.min(score, 0.45);
  }

  return Math.max(0, Math.min(1, Number(score.toFixed(4))));
}

function normalizeCandidate(item, track) {
  const videoId = item.id || item.videoId;
  if (!videoId || !VIDEO_ID_RE.test(videoId)) return null;
  const title = item.title?.toString?.() || item.title || track.title || '';
  const artist = item.author?.name || item.author?.text || item.channelTitle || item.artist || track.artist || '';
  const durationSec = parseDurationSec(item.duration ?? item.durationSec);
  const thumbnail = item.thumbnail?.[0]?.url || item.thumbnails?.[0]?.url || item.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return {
    videoId,
    title,
    artist,
    durationSec,
    thumbnail,
    score: scoreCandidate(item, track)
  };
}

function buildQueryVariants(title, artist) {
  const normTitle = normalizeText(title);
  const normArtist = normalizeText(artist);
  const rawBase = `${artist} ${title}`.trim();
  const normBase = `${normArtist} ${normTitle}`.trim();
  const variants = [];
  if (rawBase) {
    variants.push(`${rawBase} official music video`);
    variants.push(`${rawBase} MV`);
    variants.push(`${rawBase} Music Video`);
    variants.push(`${rawBase} Official MV`);
    variants.push(`${rawBase} Karaoke`);
    variants.push(rawBase);
  }
  if (normBase && normBase !== rawBase.toLowerCase()) {
    variants.push(`${normBase} official music video`);
    variants.push(`${normBase} MV`);
    variants.push(`${normBase} official video`);
    variants.push(normBase);
  }
  return [...new Set(variants)];
}

function isVideoAllowedForEmbed(videoItem, regionCode) {
  const status = videoItem?.status || {};
  if (status.embeddable === false) return false;
  if (status.privacyStatus && status.privacyStatus !== 'public') return false;
  if (status.uploadStatus && ['rejected', 'deleted', 'failed'].includes(status.uploadStatus)) return false;
  if (videoItem?.syndicated === false || status.syndicated === false) return false;

  const restriction = videoItem?.contentDetails?.regionRestriction;
  if (restriction && regionCode) {
    const rc = String(regionCode).toUpperCase();
    if (Array.isArray(restriction.blocked) && restriction.blocked.includes(rc)) return false;
    if (Array.isArray(restriction.allowed) && !restriction.allowed.includes(rc)) return false;
  }
  return true;
}

async function fetchJsonWithTimeout(url, fetchImpl, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    let json = null;
    try {
      json = await res.json();
    } catch (_) {
      json = null;
    }
    if (!res.ok) {
      const errMsg = redactApiKey(json?.error?.message || `HTTP ${res.status}`, apiKey);
      const err = new Error(errMsg);
      err.status = res.status;
      err.isQuota = res.status === 403 || res.status === 429;
      throw err;
    }
    return json || {};
  } catch (err) {
    if (err && err.message) {
      err.message = redactApiKey(err.message, apiKey);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function searchViaYouTubeDataApi({ title, artist, customQuery, durationSec, regionCode, language, apiKey, fetchImpl }) {
  const variants = customQuery ? [customQuery.trim()] : buildQueryVariants(title, artist);
  if (variants.length === 0) {
    return { ok: false, reason: 'EMPTY_QUERY', candidates: [] };
  }

  const collectedById = new Map();
  let sawAnySearchItems = false;

  for (let i = 0; i < variants.length; i++) {
    const q = variants[i];
    const searchParams = new URLSearchParams({
      part: 'snippet',
      type: 'video',
      videoEmbeddable: 'true',
      videoSyndicated: 'true',
      videoCategoryId: '10',
      maxResults: '10',
      q,
      key: apiKey
    });
    if (regionCode) searchParams.set('regionCode', String(regionCode).toUpperCase());
    if (language) searchParams.set('relevanceLanguage', String(language).toLowerCase());

    const searchUrl = `${YT_DATA_API_BASE}/search?${searchParams.toString()}`;
    const searchJson = await fetchJsonWithTimeout(searchUrl, fetchImpl, apiKey);
    const items = Array.isArray(searchJson.items) ? searchJson.items : [];
    if (items.length > 0) sawAnySearchItems = true;

    const ids = [];
    for (const item of items) {
      const vid = item?.id?.videoId || item?.id;
      if (typeof vid === 'string' && VIDEO_ID_RE.test(vid) && !collectedById.has(vid)) {
        ids.push(vid);
      }
    }

    if (ids.length > 0) {
      const videosParams = new URLSearchParams({
        part: 'snippet,contentDetails,status',
        id: ids.join(','),
        key: apiKey
      });
      const videosUrl = `${YT_DATA_API_BASE}/videos?${videosParams.toString()}`;
      const videosJson = await fetchJsonWithTimeout(videosUrl, fetchImpl, apiKey);
      const videoItems = Array.isArray(videosJson.items) ? videosJson.items : [];

      for (const v of videoItems) {
        const vid = v?.id;
        if (typeof vid !== 'string' || !VIDEO_ID_RE.test(vid)) continue;
        if (!isVideoAllowedForEmbed(v, regionCode)) continue;

        const snippet = v.snippet || {};
        const thumbs = snippet.thumbnails || {};
        const thumbUrl = thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
        const norm = normalizeCandidate({
          id: vid,
          title: snippet.title || '',
          channelTitle: snippet.channelTitle || '',
          duration: v.contentDetails?.duration || null,
          thumbnailUrl: thumbUrl
        }, { title, artist, customQuery, durationSec });

        if (norm) collectedById.set(vid, norm);
      }
    }

    // Stop early if we already have a confident match to conserve search.list quota
    const currentBest = [...collectedById.values()].sort((a, b) => b.score - a.score)[0];
    if (currentBest && currentBest.score >= CONFIDENCE_THRESHOLD) {
      break;
    }
  }

  const scored = [...collectedById.values()].sort((a, b) => b.score - a.score);
  if (scored.length === 0) {
    return {
      ok: false,
      reason: sawAnySearchItems ? 'NO_EMBEDDABLE_RESULTS' : 'NO_RESULTS',
      candidates: []
    };
  }

  return { ok: true, candidates: scored.slice(0, 5) };
}

function extractInnertubeItems(searchRes) {
  const items = [];
  if (!searchRes || typeof searchRes !== 'object') return items;
  if (Array.isArray(searchRes.results)) {
    items.push(...searchRes.results);
  }
  if (Array.isArray(searchRes.videos)) {
    items.push(...searchRes.videos);
  }
  for (const entry of (searchRes.contents || [])) {
    if (Array.isArray(entry?.contents)) {
      items.push(...entry.contents);
    } else if (entry && (entry.id || entry.videoId)) {
      items.push(entry);
    }
  }
  return items;
}

function buildInnertubeQueryVariants(title, artist, customQuery) {
  const q = String(customQuery || '').trim();
  if (q) return [q];
  const rawBase = `${artist} ${title}`.trim();
  const normTitle = normalizeText(title);
  const normArtist = normalizeText(artist);
  const normBase = `${normArtist} ${normTitle}`.trim();
  const variants = [
    `${artist} ${title} official music video`.trim(),
    `${artist} ${title} MV`.trim(),
    `${artist} ${title} Music Video`.trim(),
    `${artist} ${title} Official MV`.trim(),
    `${artist} ${title} Karaoke`.trim(),
    rawBase,
    normBase && normBase !== rawBase.toLowerCase() ? `${normBase} MV` : null,
    `${title} ${artist}`.trim()
  ].filter(Boolean);
  return [...new Set(variants)];
}

async function searchViaInnertube({ title, artist, customQuery, durationSec, innertube }) {
  const variants = buildInnertubeQueryVariants(title, artist, customQuery);
  if (variants.length === 0) {
    return { ok: false, reason: 'EMPTY_QUERY', candidates: [] };
  }
  const yt = innertube || await getInnertube();
  const seen = new Set();
  const scored = [];

  for (const query of variants) {
    const searches = [];
    if (yt.music && typeof yt.music.search === 'function') {
      searches.push(yt.music.search(query, { type: 'video' }).catch(() => null));
    }
    if (typeof yt.search === 'function') {
      searches.push(yt.search(query, { type: 'video' }).catch(() => null));
    }
    const results = await Promise.all(searches);
    for (const searchRes of results) {
      for (const item of extractInnertubeItems(searchRes)) {
        const norm = normalizeCandidate(item, { title, artist, customQuery, durationSec });
        if (!norm || seen.has(norm.videoId)) continue;
        seen.add(norm.videoId);
        scored.push(norm);
      }
    }
    scored.sort((a, b) => b.score - a.score);
    if (scored[0] && scored[0].score >= 0.75) {
      break;
    }
  }

  return { ok: scored.length > 0, reason: scored.length > 0 ? null : 'NO_RESULTS', candidates: scored.slice(0, 5) };
}

async function resolveMusicVideo(input, legacyTitle = '', legacyArtist = '') {
  const opts = (input && typeof input === 'object')
    ? input
    : { songId: input, title: legacyTitle, artist: legacyArtist };

  const songId = String(opts.songId || opts.id || '').trim();
  const title = String(opts.title || '').trim();
  const artist = String(opts.artist || '').trim();
  const customQuery = String(opts.customQuery || opts.q || '').trim();
  const durationSec = parseDurationSec(opts.durationSec);
  const forceRefresh = Boolean(opts.forceRefresh);
  const regionCode = String(opts.regionCode || DEFAULT_REGION).trim().toUpperCase();
  const language = String(opts.language || DEFAULT_LANGUAGE).trim().toLowerCase();
  const trustedVideoId = opts.trustedVideoId && VIDEO_ID_RE.test(opts.trustedVideoId) ? opts.trustedVideoId : null;

  // 1. Check persistent mapping store (manual override or valid auto mapping)
  let manualUnavailable = false;
  let unavailableVideoId = null;
  if (songId && !customQuery) {
    const stored = mvMappingStore.getMapping(songId);
    if (stored) {
      if (stored.userOverride && !stored.unavailable && VIDEO_ID_RE.test(stored.mvVideoId)) {
        return {
          found: true,
          videoId: stored.mvVideoId,
          title,
          artist,
          confidence: 1,
          offsetMs: stored.offsetMs || 0,
          source: 'manual',
          userOverride: true,
          embedUrl: buildEmbedUrl(stored.mvVideoId),
          candidates: []
        };
      }
      if (stored.userOverride && stored.unavailable) {
        manualUnavailable = true;
        unavailableVideoId = stored.mvVideoId;
      } else if (!forceRefresh && !stored.expired && VIDEO_ID_RE.test(stored.mvVideoId)) {
        return {
          found: true,
          videoId: stored.mvVideoId,
          title,
          artist,
          confidence: stored.confidence ?? CONFIDENCE_THRESHOLD,
          offsetMs: stored.offsetMs || 0,
          source: 'auto',
          userOverride: false,
          embedUrl: buildEmbedUrl(stored.mvVideoId),
          candidates: []
        };
      }
    }
  }

  // 2. Server-verified video asset (never from renderer isVideoAsset flag)
  if (trustedVideoId && !manualUnavailable && !customQuery) {
    const offsetMs = songId ? mvMappingStore.getOffsetForVideo(songId, trustedVideoId) : 0;
    return {
      found: true,
      videoId: trustedVideoId,
      title: title || 'Official Video',
      artist,
      confidence: 1,
      offsetMs,
      source: 'trusted_video',
      userOverride: false,
      embedUrl: buildEmbedUrl(trustedVideoId),
      candidates: []
    };
  }

  if (!title && !artist && !customQuery) {
    return {
      found: false,
      reason: 'EMPTY_QUERY',
      confidenceThreshold: CONFIDENCE_THRESHOLD,
      bestScore: 0,
      candidates: []
    };
  }

  const apiKey = getYouTubeDataApiKey(opts);
  const useDataApi = Boolean(apiKey) && !opts.innertube;
  const cacheKey = buildCacheKey({ title, artist, customQuery, regionCode, language });

  // 3. Check bounded TTL discovery cache (unless forceRefresh)
  if (!forceRefresh && !opts.innertube) {
    const cached = getCachedDiscovery(cacheKey);
    if (cached) {
      if (manualUnavailable) {
        return {
          found: false,
          reason: 'MANUAL_UNAVAILABLE',
          unavailableVideoId,
          confidenceThreshold: CONFIDENCE_THRESHOLD,
          bestScore: cached.bestScore ?? 0,
          candidates: cached.candidates || [],
          cached: true
        };
      }
      if (cached.found && songId && VIDEO_ID_RE.test(cached.videoId)) {
        const saved = await mvMappingStore.saveAutoMapping(songId, {
          mvVideoId: cached.videoId,
          confidence: cached.confidence
        });
        return { ...cached, offsetMs: saved.offsetMs || 0, cached: true };
      }
      return { ...cached, cached: true };
    }
  }

  // 4. Deduplicate in-flight lookups for the same normalized track + region/language
  const runDiscovery = async () => {
    if (useDataApi) {
      const fetchImpl = opts.fetch || globalThis.fetch;
      try {
        return await searchViaYouTubeDataApi({
          title,
          artist,
          customQuery,
          durationSec,
          regionCode,
          language,
          apiKey,
          fetchImpl
        });
      } catch (err) {
        const safeMsg = redactApiKey(err?.message || 'YouTube Data API error', apiKey);
        return {
          ok: false,
          reason: err?.isQuota ? 'QUOTA_EXCEEDED' : 'API_ERROR',
          status: err?.status || null,
          error: safeMsg,
          candidates: []
        };
      }
    }
    return await searchViaInnertube({ title, artist, customQuery, durationSec, innertube: opts.innertube });
  };

  let discoveryPromise = !opts.innertube ? inflightLookups.get(cacheKey) : null;
  if (!discoveryPromise) {
    discoveryPromise = runDiscovery();
    if (!opts.innertube) {
      inflightLookups.set(cacheKey, discoveryPromise);
      discoveryPromise.finally(() => {
        if (inflightLookups.get(cacheKey) === discoveryPromise) {
          inflightLookups.delete(cacheKey);
        }
      });
    }
  }

  const discovery = await discoveryPromise;
  const top5 = discovery.candidates || [];
  const best = top5[0] || null;

  if (manualUnavailable) {
    return {
      found: false,
      reason: 'MANUAL_UNAVAILABLE',
      unavailableVideoId,
      confidenceThreshold: CONFIDENCE_THRESHOLD,
      bestScore: best?.score ?? 0,
      candidates: top5
    };
  }

  if (!discovery.ok && discovery.reason && discovery.reason !== 'NO_RESULTS') {
    const errResult = {
      found: false,
      reason: discovery.reason,
      ...(discovery.status ? { status: discovery.status } : {}),
      ...(discovery.error ? { error: discovery.error } : {}),
      confidenceThreshold: CONFIDENCE_THRESHOLD,
      bestScore: 0,
      candidates: []
    };
    if (!opts.innertube) {
      setCachedDiscovery(cacheKey, errResult, NEGATIVE_CACHE_TTL_MS);
    }
    return errResult;
  }

  if (!best || best.score < CONFIDENCE_THRESHOLD) {
    let canUseSongIdFallback = !customQuery && VIDEO_ID_RE.test(songId);
    if (canUseSongIdFallback && Number.isFinite(durationSec) && durationSec > 0 && best && Number.isFinite(best.durationSec) && best.durationSec > 0) {
      const durDiff = Math.abs(best.durationSec - durationSec);
      if (durDiff > 15) {
        canUseSongIdFallback = false;
      }
    }
    if (canUseSongIdFallback) {
      const fallbackResult = {
        found: true,
        videoId: songId,
        title: title || 'Video',
        artist,
        thumbnail: `https://i.ytimg.com/vi/${songId}/hqdefault.jpg`,
        confidence: CONFIDENCE_THRESHOLD,
        offsetMs: 0,
        source: 'song_id_fallback',
        userOverride: false,
        embedUrl: buildEmbedUrl(songId),
        candidates: top5
      };
      if (!opts.innertube) {
        setCachedDiscovery(cacheKey, fallbackResult, POSITIVE_CACHE_TTL_MS);
      }
      return fallbackResult;
    }
    const lowResult = {
      found: false,
      reason: top5.length === 0 ? (discovery.reason || 'NO_RESULTS') : 'LOW_CONFIDENCE',
      confidenceThreshold: CONFIDENCE_THRESHOLD,
      bestScore: best?.score ?? 0,
      candidates: top5
    };
    if (!opts.innertube) {
      setCachedDiscovery(cacheKey, lowResult, NEGATIVE_CACHE_TTL_MS);
    }
    return lowResult;
  }

  let offsetMs = 0;
  if (songId && !customQuery) {
    const saved = await mvMappingStore.saveAutoMapping(songId, {
      mvVideoId: best.videoId,
      confidence: best.score
    });
    offsetMs = saved.offsetMs || 0;
  }

  const successResult = {
    found: true,
    videoId: best.videoId,
    title: best.title,
    artist: best.artist,
    thumbnail: best.thumbnail,
    confidence: best.score,
    offsetMs,
    source: 'auto',
    userOverride: false,
    embedUrl: buildEmbedUrl(best.videoId),
    candidates: top5
  };

  if (!opts.innertube) {
    setCachedDiscovery(cacheKey, successResult, POSITIVE_CACHE_TTL_MS);
  }

  return successResult;
}

function getCachedStreamFormats(videoId, now = Date.now()) {
  const entry = streamCache.get(videoId);
  if (!entry) return null;
  if (now > entry.expiresAt) {
    streamCache.delete(videoId);
    return null;
  }
  streamCache.delete(videoId);
  streamCache.set(videoId, entry);
  return entry.value;
}

function setCachedStreamFormats(videoId, value, ttlMs = STREAM_CACHE_TTL_MS, now = Date.now()) {
  if (!videoId) return;
  if (streamCache.has(videoId)) {
    streamCache.delete(videoId);
  } else if (streamCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = streamCache.keys().next().value;
    if (oldestKey !== undefined) streamCache.delete(oldestKey);
  }
  streamCache.set(videoId, { value, expiresAt: now + ttlMs });
}

function normalizeVideoFormat(f, isMuxed = false) {
  if (!f || typeof f !== 'object') return null;
  if (f.signatureCipher || f.cipher) return null;
  const url = typeof f.url === 'string' ? f.url.trim() : '';
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const mimeType = String(f.mimeType || f.mime_type || '').trim();
  if (!mimeType.toLowerCase().startsWith('video/')) return null;
  const height = Number(f.height);
  if (!Number.isFinite(height) || height <= 0) return null;
  const itag = Number(f.itag);
  const fps = Number(f.fps);
  const bitrate = Number(f.bitrate || f.averageBitrate || 0);
  const qualityLabel = String(f.qualityLabel || f.quality_label || `${height}p`).trim();
  return {
    url,
    mimeType,
    qualityLabel,
    height,
    itag: Number.isFinite(itag) ? itag : null,
    fps: Number.isFinite(fps) && fps > 0 ? fps : 30,
    bitrate: Number.isFinite(bitrate) ? bitrate : 0,
    isMuxed: Boolean(isMuxed)
  };
}

function extractUsableVideoFormats(playerData) {
  const sd = playerData?.streamingData || playerData?.streaming_data || {};
  const adaptive = Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats
    : Array.isArray(sd.adaptive_formats) ? sd.adaptive_formats : [];
  const muxed = Array.isArray(sd.formats) ? sd.formats : [];

  const out = [];
  for (const f of adaptive) {
    const norm = normalizeVideoFormat(f, false);
    if (norm) out.push(norm);
  }
  for (const f of muxed) {
    const norm = normalizeVideoFormat(f, true);
    if (norm) out.push(norm);
  }
  return out;
}

function pickBestFromPool(pool, maxHeight) {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const withinCap = pool.filter((f) => f.height <= maxHeight);
  const candidates = withinCap.length > 0 ? withinCap : pool;
  const sorted = [...candidates].sort((a, b) => {
    if (withinCap.length > 0) {
      if (b.height !== a.height) return b.height - a.height;
    } else {
      if (a.height !== b.height) return a.height - b.height;
    }
    if (a.fps !== b.fps) return a.fps - b.fps;
    return b.bitrate - a.bitrate;
  });
  return sorted[0] || null;
}

function selectVideoFormat(formats, quality = '720p') {
  const qKey = String(quality || '720p').trim().toLowerCase();
  const maxHeight = Object.prototype.hasOwnProperty.call(QUALITY_HEIGHT_MAP, qKey)
    ? QUALITY_HEIGHT_MAP[qKey]
    : QUALITY_HEIGHT_MAP['720p'];

  const h264VideoOnly = formats.filter((f) =>
    !f.isMuxed &&
    /^video\/mp4/i.test(f.mimeType) &&
    /avc1/i.test(f.mimeType)
  );
  const vp9OrWebmVideoOnly = formats.filter((f) =>
    !f.isMuxed &&
    (/^video\/webm/i.test(f.mimeType) || /vp9|vp09/i.test(f.mimeType))
  );
  const otherVideoOnly = formats.filter((f) => !f.isMuxed);
  const muxedMp4 = formats.filter((f) => f.isMuxed && /^video\/mp4/i.test(f.mimeType));

  const selected =
    pickBestFromPool(h264VideoOnly, maxHeight) ||
    pickBestFromPool(vp9OrWebmVideoOnly, maxHeight) ||
    pickBestFromPool(otherVideoOnly, maxHeight) ||
    pickBestFromPool(muxedMp4, maxHeight) ||
    pickBestFromPool(formats, maxHeight);

  if (!selected) return null;

  const presentHeights = new Set(formats.map((f) => f.height));
  const availableQualities = ['auto'];
  for (const bucket of STANDARD_QUALITY_BUCKETS) {
    if (presentHeights.has(bucket.height)) {
      availableQualities.push(bucket.label);
    }
  }

  return {
    selected: {
      url: selected.url,
      mimeType: selected.mimeType,
      qualityLabel: selected.qualityLabel,
      height: selected.height,
      itag: selected.itag
    },
    availableQualities
  };
}

function hasAdaptiveVideoFormats(formats) {
  return Array.isArray(formats) && formats.some((f) => !f.isMuxed && f.height >= 360);
}

function mergeVideoFormats(primary, secondary) {
  const seen = new Set();
  const merged = [];
  for (const f of [...(primary || []), ...(secondary || [])]) {
    if (!f || !f.url) continue;
    const key = f.itag ? `itag:${f.itag}:${f.isMuxed ? 1 : 0}` : `url:${f.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(f);
  }
  return merged;
}

async function fetchPlayerFormatsViaYtDlp(videoId, ytDlpRunner) {
  let info;
  if (typeof ytDlpRunner === 'function') {
    info = await ytDlpRunner(videoId);
  } else {
    const { bin, args } = ytDlpCommand([
      '--no-config',
      '-J',
      '--no-playlist',
      '--no-warnings',
      '--extractor-args',
      'youtube:player_client=android,web_embedded,ios',
      `https://www.youtube.com/watch?v=${videoId}`
    ]);
    info = await new Promise((resolve, reject) => {
      execFile(bin, args, { timeout: 15000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err) return reject(err);
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(parseErr);
        }
      });
    });
  }

  const rawFormats = Array.isArray(info?.formats) ? info.formats : [];
  const out = [];
  for (const f of rawFormats) {
    if (!f || typeof f !== 'object') continue;
    const url = typeof f.url === 'string' ? f.url.trim() : '';
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const vcodec = String(f.vcodec || '').trim();
    if (!vcodec || vcodec === 'none') continue;
    const height = Number(f.height);
    if (!Number.isFinite(height) || height <= 0) continue;
    const acodec = String(f.acodec || '').trim();
    const isMuxed = Boolean(acodec && acodec !== 'none');
    const ext = String(f.ext || '').toLowerCase();
    const container = ext === 'webm' ? 'webm' : 'mp4';
    const mimeType = `video/${container}; codecs="${vcodec}"`;
    const itag = Number(f.format_id);
    const fps = Number(f.fps);
    const bitrate = Number(f.vbr || f.tbr || 0) * 1000;
    const qualityLabel = String(f.format_note || `${height}p`).trim();
    out.push({
      url,
      mimeType,
      qualityLabel,
      height,
      itag: Number.isFinite(itag) ? itag : null,
      fps: Number.isFinite(fps) && fps > 0 ? fps : 30,
      bitrate: Number.isFinite(bitrate) ? bitrate : 0,
      isMuxed
    });
  }
  return out;
}

async function fetchPlayerFormatsViaInnertubeHttp(videoId, fetchImpl) {
  const clients = [
    {
      clientName: 'IOS',
      clientVersion: '19.45.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      userAgent: 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
      osName: 'iPhone',
      osVersion: '18.1.0.22B83',
      hl: 'en',
      gl: 'US'
    },
    {
      clientName: 'ANDROID',
      clientVersion: '19.44.38',
      userAgent: 'com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip',
      osName: 'Android',
      osVersion: '14',
      androidSdkVersion: 34,
      hl: 'en',
      gl: 'US'
    },
    {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      userAgent: VISIONOS_UA,
      osName: 'visionOS',
      osVersion: '26.5.23O471',
      hl: 'en',
      gl: 'US'
    },
    {
      clientName: 'ANDROID_VR',
      clientVersion: '1.73.21',
      deviceMake: 'Pico',
      deviceModel: 'A8110',
      userAgent: 'com.google.android.apps.youtube.vr.pico/1.73.21 (Linux; U; Android 10; A8110 Build/QKQ1) gzip',
      osName: 'Android',
      osVersion: '10',
      androidSdkVersion: 29,
      hl: 'en',
      gl: 'US'
    }
  ];

  let lastErr = null;
  let bestFormats = [];
  for (const client of clients) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      const res = await fetchImpl('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': client.userAgent,
          'X-Goog-Api-Format-Version': '2'
        },
        body: JSON.stringify({
          context: { client },
          videoId,
          contentCheckOk: true,
          racyCheckOk: true
        }),
        signal: controller.signal
      });
      if (!res.ok) {
        lastErr = new Error(`InnerTube player HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      if (data?.playabilityStatus?.status && data.playabilityStatus.status !== 'OK') {
        lastErr = new Error(`Playability ${data.playabilityStatus.status}`);
        continue;
      }
      const formats = extractUsableVideoFormats(data);
      if (formats.length > 0) {
        bestFormats = mergeVideoFormats(bestFormats, formats);
        if (hasAdaptiveVideoFormats(bestFormats)) {
          return bestFormats;
        }
      } else {
        lastErr = new Error('No direct video formats in player response');
      }
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  if (bestFormats.length > 0) return bestFormats;
  return [];
}

async function resolveMvVideoStreams(videoId, opts = {}) {
  const vid = String(videoId || '').trim();
  if (!VIDEO_ID_RE.test(vid)) {
    const err = new Error('Invalid videoId');
    err.code = 'INVALID_VIDEO_ID';
    err.status = 400;
    throw err;
  }

  const quality = opts.quality || '720p';
  const forceRefresh = Boolean(opts.forceRefresh);

  let formats = !forceRefresh ? getCachedStreamFormats(vid) : null;
  if (!formats) {
    const lookupVersion = (streamLookupVersionByVid.get(vid) || 0) + 1;
    streamLookupVersionByVid.set(vid, lookupVersion);

    // If forceRefresh, clear any existing inflight normal lookup so future requests won't join stale work
    if (forceRefresh) {
      inflightStreamLookups.delete(vid);
    }

    let pending = !forceRefresh ? inflightStreamLookups.get(vid) : null;
    let ownLookup = false;
    if (!pending) {
      ownLookup = true;
      pending = (async () => {
        let collected = [];
        let lastErr = null;

        if (opts.innertube) {
          const info = typeof opts.innertube.getBasicInfo === 'function'
            ? await opts.innertube.getBasicInfo(vid)
            : await opts.innertube.getInfo(vid);
          collected = extractUsableVideoFormats(info);
          if (collected.length === 0) {
            throw new Error('No direct video formats available');
          }
          return collected;
        }

        const fetchImpl = opts.fetch || globalThis.fetch;
        try {
          collected = await fetchPlayerFormatsViaInnertubeHttp(vid, fetchImpl);
        } catch (httpErr) {
          lastErr = httpErr;
          if (!opts.fetch) {
            try {
              const yt = await getInnertube();
              const info = await yt.getBasicInfo(vid);
              collected = extractUsableVideoFormats(info);
            } catch (itErr) {
              lastErr = itErr;
            }
          }
        }

        const canUseYtDlp = Boolean(opts.ytDlp) || !opts.fetch;
        if (canUseYtDlp && (!hasAdaptiveVideoFormats(collected) || collected.length === 0)) {
          try {
            const ytDlpFormats = await fetchPlayerFormatsViaYtDlp(vid, opts.ytDlp);
            collected = mergeVideoFormats(collected, ytDlpFormats);
          } catch (ytDlpErr) {
            lastErr = ytDlpErr;
          }
        }

        if (collected.length === 0) {
          const err = new Error(lastErr?.message || 'Failed to resolve video streams');
          err.code = 'NO_VIDEO_STREAM';
          err.status = 404;
          throw err;
        }
        return collected;
      })();
      // Attach silent rejection handler to prevent unhandledRejection events while pending is inflight
      pending.catch(() => {});
      if (!forceRefresh) {
        inflightStreamLookups.set(vid, pending);
      }
      pending.finally(() => {
        if (!forceRefresh && inflightStreamLookups.get(vid) === pending) {
          inflightStreamLookups.delete(vid);
        }
      });
    }
    formats = await pending;
    if (streamLookupVersionByVid.get(vid) === lookupVersion) {
      setCachedStreamFormats(vid, formats, STREAM_CACHE_TTL_MS);
    } else {
      // If our lookup version is older than a newer forceRefresh that completed, use the freshly cached formats instead of stale collected ones
      const fresherCached = getCachedStreamFormats(vid);
      if (fresherCached && fresherCached.length > 0) {
        formats = fresherCached;
      }
    }
  }

  const picked = selectVideoFormat(formats, quality);
  if (!picked) {
    const err = new Error('No compatible video stream found');
    err.code = 'NO_VIDEO_STREAM';
    err.status = 404;
    throw err;
  }

  return {
    videoId: vid,
    selected: picked.selected,
    availableQualities: picked.availableQualities
  };
}

// ============================================================================
// P2-A: Storyboard Spec Parser & Frame Resolver (YouTube CDN)
// ============================================================================

const ALLOWED_STORYBOARD_HOSTS = new Set([
  'i.ytimg.com',
  'i1.ytimg.com',
  'i2.ytimg.com',
  'i3.ytimg.com',
  'i4.ytimg.com',
  'i9.ytimg.com',
  's.ytimg.com'
]);

function isTrustedStoryboardUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_STORYBOARD_HOSTS.has(host) || host.endsWith('.ytimg.com');
  } catch (_) {
    return false;
  }
}

function parseStoryboardSpec(specString) {
  if (typeof specString !== 'string' || !specString.trim()) return null;
  const parts = specString.trim().split('|');
  if (parts.length < 2) return null;

  const baseUrl = parts[0].trim();
  if (!isTrustedStoryboardUrl(baseUrl)) return null;

  const levels = [];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i].trim();
    if (!seg) continue;
    const fields = seg.split('#');
    if (fields.length < 8) continue;

    const width = Number(fields[0]);
    const height = Number(fields[1]);
    const count = Number(fields[2]);
    const cols = Number(fields[3]);
    const rows = Number(fields[4]);
    const intervalMs = Number(fields[5]);
    const name = String(fields[6] || '').trim();
    const sigh = String(fields[7] || '').trim();

    if (
      !Number.isFinite(width) || width <= 0 ||
      !Number.isFinite(height) || height <= 0 ||
      !Number.isFinite(count) || count <= 0 ||
      !Number.isFinite(cols) || cols <= 0 ||
      !Number.isFinite(rows) || rows <= 0 ||
      !Number.isFinite(intervalMs) || intervalMs < 0 ||
      !name || !sigh
    ) {
      continue;
    }

    levels.push({
      levelIndex: i - 1,
      width,
      height,
      count,
      cols,
      rows,
      intervalMs,
      name,
      sigh
    });
  }

  if (levels.length === 0) return null;
  return { baseUrl, levels };
}

function resolveStoryboardFrame(parsedSpec, timeSec, durationSec = 0, preferredLevel = -1) {
  if (!parsedSpec || !Array.isArray(parsedSpec.levels) || parsedSpec.levels.length === 0) {
    return null;
  }

  // Select highest-resolution level by default unless preferredLevel is specified
  const levelIdx = (preferredLevel >= 0 && preferredLevel < parsedSpec.levels.length)
    ? preferredLevel
    : parsedSpec.levels.length - 1;
  const level = parsedSpec.levels[levelIdx];

  const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const clampedSec = dur > 0
    ? Math.max(0, Math.min(dur, Number(timeSec) || 0))
    : Math.max(0, Number(timeSec) || 0);

  const intervalSec = level.intervalMs > 0
    ? level.intervalMs / 1000
    : (dur > 0 && level.count > 1 ? dur / level.count : 2);

  let frameIndex = intervalSec > 0 ? Math.floor(clampedSec / intervalSec) : 0;
  frameIndex = Math.max(0, Math.min(level.count - 1, frameIndex));

  const perSheet = level.cols * level.rows;
  const sheetIndex = Math.floor(frameIndex / perSheet);
  const indexInSheet = frameIndex % perSheet;
  const row = Math.floor(indexInSheet / level.cols);
  const col = indexInSheet % level.cols;

  let sheetUrl = parsedSpec.baseUrl
    .replace('$L', String(level.levelIndex))
    .replace('$N', level.name)
    .replace('$M', String(sheetIndex));

  if (sheetUrl.includes('?')) {
    sheetUrl += `&sigh=${encodeURIComponent(level.sigh)}`;
  } else {
    sheetUrl += `?sigh=${encodeURIComponent(level.sigh)}`;
  }

  if (!isTrustedStoryboardUrl(sheetUrl)) return null;

  return {
    sheetUrl,
    sheetIndex,
    frameIndex,
    row,
    col,
    width: level.width,
    height: level.height,
    cols: level.cols,
    rows: level.rows,
    x: col * level.width,
    y: row * level.height,
    timeSec: clampedSec
  };
}

function getCachedStoryboard(videoId, now = Date.now()) {
  const entry = storyboardCache.get(videoId);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    storyboardCache.delete(videoId);
    return undefined;
  }
  storyboardCache.delete(videoId);
  storyboardCache.set(videoId, entry);
  return entry.value;
}

function setCachedStoryboard(videoId, value, ttlMs = STREAM_CACHE_TTL_MS, now = Date.now()) {
  if (!videoId) return;
  if (storyboardCache.has(videoId)) {
    storyboardCache.delete(videoId);
  } else if (storyboardCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = storyboardCache.keys().next().value;
    if (oldestKey !== undefined) storyboardCache.delete(oldestKey);
  }
  storyboardCache.set(videoId, { value, expiresAt: now + ttlMs });
}

async function resolveStoryboardSpec(videoId, opts = {}) {
  const vid = String(videoId || '').trim();
  if (!VIDEO_ID_RE.test(vid)) return null;

  const forceRefresh = Boolean(opts.forceRefresh);
  if (!forceRefresh) {
    const cached = getCachedStoryboard(vid);
    if (cached !== undefined) return cached;
  }

  const ver = (storyboardLookupVersionByVid.get(vid) || 0) + 1;
  storyboardLookupVersionByVid.set(vid, ver);
  if (forceRefresh) {
    inflightStoryboardLookups.delete(vid);
  }

  let pending = !forceRefresh ? inflightStoryboardLookups.get(vid) : null;
  if (!pending) {
    pending = (async () => {
      const fetchImpl = opts.fetch || globalThis.fetch;
      if (typeof fetchImpl !== 'function') return null;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
        try {
          const res = await fetchImpl('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
              'X-Goog-Api-Format-Version': '2'
            },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: 'IOS',
                  clientVersion: '19.45.4',
                  hl: 'en',
                  gl: 'US'
                }
              },
              videoId: vid,
              contentCheckOk: true,
              racyCheckOk: true
            }),
            signal: controller.signal
          });
          if (!res || !res.ok) return null;
          const data = await res.json();
          const rawSpec = data?.storyboards?.playerStoryboardSpecRenderer?.spec;
          if (!rawSpec) return null;
          return parseStoryboardSpec(rawSpec);
        } finally {
          clearTimeout(timer);
        }
      } catch (_) {
        return null;
      }
    })();

    pending.catch(() => {});
    if (!forceRefresh) {
      inflightStoryboardLookups.set(vid, pending);
    }
    pending.finally(() => {
      if (!forceRefresh && inflightStoryboardLookups.get(vid) === pending) {
        inflightStoryboardLookups.delete(vid);
      }
    });
  }

  const result = await pending;
  if (storyboardLookupVersionByVid.get(vid) === ver) {
    setCachedStoryboard(vid, result, STREAM_CACHE_TTL_MS);
    return result;
  }
  const fresher = getCachedStoryboard(vid);
  return fresher !== undefined ? fresher : result;
}

module.exports = {
  CONFIDENCE_THRESHOLD,
  VIDEO_ID_RE,
  resolveMusicVideo,
  resolveMvVideoStreams,
  parseStoryboardSpec,
  resolveStoryboardFrame,
  resolveStoryboardSpec,
  isTrustedStoryboardUrl,
  scoreCandidate,
  normalizeText,
  isTopicChannel,
  leadArtistWords,
  cleanSegment,
  titleSegments,
  songPart,
  songParts,
  parseIsoDurationSec,
  redactApiKey,
  clearCache
};
