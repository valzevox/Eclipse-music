const http = require('http');
const https = require('https');
const keepAliveHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 32,
  maxFreeSockets: 10,
  family: 4
});
const url = require('url');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');
const crypto = require('crypto');
const { buildSapisidAuthorizationHeader } = require('./ytm-sapisid-auth');
const { parseForLyrics, pickBest, cleanTitle: lmCleanTitle, cleanArtist: lmCleanArtist, splitArtists, norm: lmNorm, specific: lmSpecific } = require('./lyrics-match');

const PORT = 38472;
const { DATA_DIR, CACHE_DIR, CUSTOM_LYRICS_DIR, LYRICS_DIR, THUMBNAILS_DIR, METADATA_PATH, LIBRARY_DIR, LIBRARY_PATH, ytDlpCommand, resolveDownloadDir, defaultDownloadDir, resolveBinary, clearBinaryCache, cookieJarHasYtLogin, findInPath } = require('../shared/platform');
const { DEFAULT_ID, resolveContainedProfileDir } = require('../main/profile-paths');
const lastfmCore = require('../shared/lastfm-core');
const { createLastFmVault } = require('../main/lastfm-vault');

// Services for Phases 1-8
const YtmAuthManager = require('./ytm-auth');
const { YtmLibraryService } = require('./ytm-library-service');
let activeProfileId = DEFAULT_ID;
let profileSwitchGeneration = 0;
let lastfmVault = createLastFmVault({
  userDataDir: DATA_DIR,
  dataDir: DATA_DIR,
  safeStorage: null,
  getProfileId: () => activeProfileId
});
let ytmAuth = new YtmAuthManager(DATA_DIR);
let ytmLibraryService = new YtmLibraryService(ytmAuth);
const { getTempCookieManager, isCookiePayloadAuthenticated } = require('../shared/temp-cookie-manager');
const { selectPlaybackCandidate } = require('../shared/track-identity');
const sponsorBlockCore = require('../shared/sponsorblock-core');
const tempCookieMgr = getTempCookieManager(DATA_DIR);
// Clean up any orphan temporary jars on server startup
try { tempCookieMgr.sweepStaleCookieJars(); } catch (_) {}
const ytmCharts = require('./ytm-charts');
const ytmArtistFull = require('./ytm-artist-full');
const ytmDiscovery = require('./ytm-discovery');
const ytmMv = require('./ytm-mv');
const { NetworkPriorityScheduler, Priority } = require('./network-scheduler');
const { NetworkDiagnostics } = require('./network-diagnostics');
const { AdaptiveRangeCache, parseRangeHeader, extractUpstreamExpiryMs } = require('./range-cache');
const { StaleFirstArtworkCache } = require('./artwork-cache');

const networkScheduler = new NetworkPriorityScheduler({ profile: 'normal', autoCacheEnabled: true });
const networkDiagnostics = new NetworkDiagnostics();
const adaptiveRangeCache = new AdaptiveRangeCache({ maxTotalBytes: 32 * 1024 * 1024, maxEntries: 64 });
const artworkCache = new StaleFirstArtworkCache({ maxConcurrent: 4 });
const storageManager = require('./storage-manager');
const qrTransfer = require('./qr-session-transfer');

let currentActivePort = PORT;
function getActiveServerPort() {
  if (typeof server !== 'undefined' && server && server.listening) {
    const addr = server.address();
    if (addr && typeof addr === 'object' && addr.port) return addr.port;
  }
  return currentActivePort || PORT;
}

// Memory-only session cookie cache from authenticated backend account or active session
let memorySessionCookie = '';
function setActiveSessionCookie(cookieStr) {
  memorySessionCookie = String(cookieStr || '').trim();
}
function getActiveSessionCookie() {
  if (memorySessionCookie) return memorySessionCookie;
  try {
    const rawAcc = typeof ytmAuth.getRawActiveAccount === 'function' ? ytmAuth.getRawActiveAccount() : null;
    if (rawAcc && rawAcc.cookie) return rawAcc.cookie;
  } catch (_) {}
  return '';
}

function hasYtLoginCookies() {
  try {
    const c = getActiveSessionCookie();
    return !!c && isCookiePayloadAuthenticated(c);
  } catch (_) {
    return false;
  }
}

function getYtAuthHeaders(origin = 'https://www.youtube.com') {
  try {
    const rawAcc = typeof ytmAuth.getRawActiveAccount === 'function' ? ytmAuth.getRawActiveAccount() : null;
    const raw = (rawAcc && rawAcc.cookie) || getActiveSessionCookie();
    if (!raw) return null;
    const cookiePairs = [];
    let sapisid = '';

    if (raw.includes('\t')) {
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const parts = trimmed.split('\t');
        if (parts.length >= 7) {
          const domain = parts[0];
          const name = parts[5];
          const val = parts[6];
          if (domain.includes('youtube.com')) {
            cookiePairs.push(`${name}=${val}`);
          }
        }
      }
    } else {
      const pairs = raw.split(';');
      for (const pair of pairs) {
        const idx = pair.indexOf('=');
        if (idx > 0) {
          const name = pair.slice(0, idx).trim();
          const val = pair.slice(idx + 1).trim();
          cookiePairs.push(`${name}=${val}`);
        }
      }
    }

    if (!cookiePairs.length) return null;
    const cookieHeader = cookiePairs.join('; ');
    const authorization = buildSapisidAuthorizationHeader(cookieHeader, { origin });
    if (!authorization) return null;
    const headers = {
      'Cookie': cookieHeader,
      'Authorization': authorization,
      'Origin': origin,
      'X-Origin': origin,
      'X-Goog-AuthUser': String(rawAcc?.authUser ?? 0)
    };
    if (rawAcc?.pageId) {
      headers['X-Goog-PageId'] = String(rawAcc.pageId).trim();
    }
    return headers;
  } catch (_) {
    return null;
  }
}

const I18N_DIR = path.join(DATA_DIR, 'i18n');
try { fs.mkdirSync(I18N_DIR, { recursive: true }); } catch (_) {}

const I18N_FIX = {
  ru: {
    'About': 'О приложении',
    'About the artist': 'Об исполнителе',
    'Follow': 'Подписаться',
    'Following': 'Вы подписаны',
    'Word': 'Слово',
    'Line': 'Строка',
    'Default output': 'Устройство по умолчанию',
    'No local tracks in library yet.': 'В библиотеке пока нет локальных треков.',
    'Add files': 'Добавить файлы'
  }
};

function i18nValueBroken(v) {
  return typeof v !== 'string' || !v || v.indexOf('\ufffd') !== -1;
}
const logger = require('../shared/logger');
const { getSystemAudioOutputInfo } = require('../shared/audio-output');

let serverActiveProxy = '';

const _nativeFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
function eclipseFetch(...args) {
  if (serverActiveProxy && typeof global.eclipseSessionFetch === 'function') {
    return global.eclipseSessionFetch(...args);
  }
  return _nativeFetch ? _nativeFetch(...args) : Promise.reject(new Error('fetch not available'));
}
globalThis.fetch = eclipseFetch;
const fetch = eclipseFetch;

function stripYoutubeTopic(artist) {
  if (!artist || typeof artist !== 'string') return artist || '';
  return artist.endsWith(' - Topic') ? artist.slice(0, -8).trim() : artist;
}

function boundMap(map, maxSize = 35) {
  if (!map) return;
  if (map instanceof Map) {
    while (map.size > maxSize) {
      const firstKey = map.keys().next().value;
      map.delete(firstKey);
    }
  } else if (typeof map === 'object') {
    const keys = Object.keys(map);
    if (keys.length > maxSize) {
      for (let i = 0; i < keys.length - maxSize; i++) {
        delete map[keys[i]];
      }
    }
  }
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SAFE_MEDIA_URL = /^https?:\/\//i;

function isSafeMediaUrl(value) {
  return typeof value === 'string' && SAFE_MEDIA_URL.test(value);
}

function ipv4IsPrivate(a, b) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIp(address) {
  const kind = net.isIP(address);
  if (kind === 4) {
    const p = address.split('.').map(Number);
    return ipv4IsPrivate(p[0], p[1]);
  }
  if (kind === 6) {
    const h = address.toLowerCase();
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    const mapped = h.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mapped) return ipv4IsPrivate(Number(mapped[1]), Number(mapped[2]));
    return false;
  }
  return true;
}

function normalizeNumericHost(h) {
  if (/^\d+$/.test(h) && h.length < 11) {
    const n = Number(h);
    if (n >= 0 && n <= 0xffffffff) {
      return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    }
  }
  const hex = h.match(/^0x([0-9a-f]+)$/);
  if (hex) {
    const n = parseInt(hex[1], 16);
    if (n >= 0 && n <= 0xffffffff) {
      return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    }
  }
  return null;
}

async function isPrivateHost(hostname) {
  let host = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const numeric = normalizeNumericHost(host);
  if (numeric) host = numeric;
  if (net.isIP(host)) return isPrivateIp(host);
  try {
    const addrs = await dns.promises.lookup(host, { all: true });
    if (!addrs.length) return true;
    return addrs.some((a) => isPrivateIp(a.address));
  } catch (e) {
    return true;
  }
}

function streamFileToResponse(stream, res) {
  stream.on('error', () => {
    if (!res.headersSent) {
      try { res.writeHead(500); } catch (e) {}
    }
    try { res.end('Error reading file'); } catch (e) {}
    try { stream.destroy(); } catch (e) {}
  });
  res.on('close', () => { try { stream.destroy(); } catch (e) {} });
  stream.pipe(res);
}

const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

function parseByteRange(rangeHeader, fileSize) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!match) return null;
  const startRaw = match[1];
  const endRaw = match[2];
  if (startRaw === '' && endRaw === '') return null;
  let start;
  let end;
  if (startRaw === '') {
    const suffix = parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = parseInt(startRaw, 10);
    end = endRaw === '' ? fileSize - 1 : parseInt(endRaw, 10);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= fileSize) return null;
  if (end >= fileSize) end = fileSize - 1;
  return { start, end };
}

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(CUSTOM_LYRICS_DIR)) fs.mkdirSync(CUSTOM_LYRICS_DIR, { recursive: true });
if (!fs.existsSync(LYRICS_DIR)) fs.mkdirSync(LYRICS_DIR, { recursive: true });
if (!fs.existsSync(THUMBNAILS_DIR)) fs.mkdirSync(THUMBNAILS_DIR, { recursive: true });
if (!fs.existsSync(LIBRARY_DIR)) fs.mkdirSync(LIBRARY_DIR, { recursive: true });

let trackMetadataIndex = {};
try {
  if (fs.existsSync(METADATA_PATH)) {
    trackMetadataIndex = JSON.parse(fs.readFileSync(METADATA_PATH, 'utf-8'));
  }
} catch (e) {
  trackMetadataIndex = {};
}

function saveTrackMetadata(cleanId, meta) {
  if (!cleanId) return;
  trackMetadataIndex[cleanId] = {
    ...(trackMetadataIndex[cleanId] || {}),
    ...meta,
    lastPlayed: Date.now()
  };
  try {
    fs.writeFileSync(METADATA_PATH, JSON.stringify(trackMetadataIndex, null, 2), 'utf-8');
  } catch (e) {}
}

let libraryIndex = {};
try {
  if (fs.existsSync(LIBRARY_PATH)) {
    libraryIndex = JSON.parse(fs.readFileSync(LIBRARY_PATH, 'utf-8'));
  }
} catch (e) {
  libraryIndex = {};
}

function saveLibraryIndex() {
  try {
    fs.writeFileSync(LIBRARY_PATH, JSON.stringify(libraryIndex, null, 2), 'utf-8');
  } catch (e) {}
}

const searchCache = new Map();
const streamUrlCache = new Map();
const streamCache = streamUrlCache;
const urlCache = streamUrlCache;
const streamInfoInflight = new Map();
const lyricsCache = new Map();
const artistCache = new Map();
const vibeCache = new Map();
const ytArtistCache = new Map();
const scClientCache = new Map();
const downloadingSet = new Set();
const prefetchingSet = new Set();
const downloadInFlight = new Map();
const streamInitialChunkCache = new Map(); // targetUrl -> { buffer, contentType, totalLength, timestamp }

[lyricsCache, searchCache, streamUrlCache, artistCache, scClientCache].forEach(m => {
  const origSet = m.set.bind(m);
  m.set = function(k, v) {
    const res = origSet(k, v);
    boundMap(m, 35);
    return res;
  };
});

const cacheSweepTimer = setInterval(() => {
  boundMap(searchCache, 20);
  boundMap(lyricsCache, 30);
  if (global.gc) { try { global.gc(); } catch (_) {} }
}, 300000);
if (cacheSweepTimer && typeof cacheSweepTimer.unref === 'function') {
  cacheSweepTimer.unref();
}

const MAX_CACHE_ENTRIES = 500;
function cacheSet(map, key, value, max = MAX_CACHE_ENTRIES) {
  if (!map.has(key) && map.size >= max) {
    map.delete(map.keys().next().value);
  }
  map.set(key, value);
  boundMap(map, 35);
}

let currentAppState = {};
const sseClients = new Set();
const YT_PLAYER_CLIENTS = ['visionos', null, 'ios', 'android'];
let lastGoodYtClient = null;

let _bgYtDlpActive = 0;
const _bgYtDlpQueue = [];
function bgYtDlp(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      _bgYtDlpActive++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        _bgYtDlpActive--;
        if (_bgYtDlpQueue.length > 0) _bgYtDlpQueue.shift()();
      });
    };
    if (_bgYtDlpActive < 1) { run(); } else { _bgYtDlpQueue.push(run); }
  });
}

function broadcastSSE(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(msg);
    } catch (e) {
      sseClients.delete(client);
    }
  }
}

function cleanTrackId(id) {
  return (id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

async function findCachedFile(trackId) {
  const cleanId = cleanTrackId(trackId);
  const extensions = ['.opus', '.webm', '.m4a', '.mp3'];
  for (const ext of extensions) {
    const filePath = path.join(CACHE_DIR, `${cleanId}${ext}`);
    try {
      const stat = await fs.promises.stat(filePath);
      if (stat.size > 60000) {
        const now = new Date();
        try {
          await fs.promises.utimes(filePath, now, now);
        } catch (e) {}
        return filePath;
      }
    } catch (e) {}
  }
  return null;
}

function getMetaCacheId(artist, title) {
  const key = getTrackNormalizedKey(artist || 'unknown artist', title);
  if (!key || key === '::' || key.endsWith('::')) return '';
  return 'trk_' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

function findCachedFileByMeta(title, artist) {
  if (!title && !artist) return null;
  const extensions = ['.opus', '.webm', '.m4a', '.mp3'];
  const metaCacheId = getMetaCacheId(artist, title);
  if (metaCacheId) {
    for (const ext of extensions) {
      const fp = path.join(CACHE_DIR, `${metaCacheId}${ext}`);
      try {
        if (fs.existsSync(fp) && fs.statSync(fp).size > 16000) return fp;
      } catch (_) {}
    }
  }
  try {
    const trackSourceStore = require('./track-source-store');
    const savedSrc = trackSourceStore.getSavedTrackSource(artist, title);
    const savedId = savedSrc?.selectedSource?.sourceId;
    if (savedId) {
      const cleanSaved = cleanTrackId(savedId);
      for (const ext of extensions) {
        const fp = path.join(CACHE_DIR, `${cleanSaved}${ext}`);
        try {
          if (fs.existsSync(fp) && fs.statSync(fp).size > 16000) return fp;
        } catch (_) {}
      }
    }
  } catch (_) {}
  const targetTitle = stripBracketTranslation(title).toLowerCase().trim();
  const targetArtist = (artist || '').toLowerCase().trim();
  const targetKey = getTrackNormalizedKey(artist, title);
  for (const [cid, meta] of Object.entries(trackMetadataIndex)) {
    if (cid === '__sources' || !meta) continue;
    const metaTitle = stripBracketTranslation(meta.title || '').toLowerCase().trim();
    const metaArtist = (meta.artist || '').toLowerCase().trim();
    const directMatch = metaTitle === targetTitle && (!artist || !meta.artist || metaArtist === targetArtist || metaArtist.includes(targetArtist) || targetArtist.includes(metaArtist));
    const keyMatch = Boolean(targetKey && getTrackNormalizedKey(meta.artist, meta.title) === targetKey);
    if (directMatch || keyMatch) {
      for (const ext of extensions) {
        const fp = path.join(CACHE_DIR, `${cid}${ext}`);
        try {
          if (fs.existsSync(fp) && fs.statSync(fp).size > 16000) return fp;
        } catch (_) {}
      }
    }
  }
  return null;
}

async function pruneDiskCache() {
  try {
    const files = await fs.promises.readdir(CACHE_DIR);
    const now = Date.now();
    for (const file of files) {
      const fullPath = path.join(CACHE_DIR, file);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (file.includes('.temp.')) {
          if (now - stat.mtimeMs > 10 * 60 * 1000) {
            await fs.promises.unlink(fullPath);
          }
          continue;
        }
        if (stat.size < 1000) {
          await fs.promises.unlink(fullPath);
          continue;
        }
      } catch (e) {}
    }
  } catch (e) {
    console.warn('Prune cache error:', e);
  }
}

pruneDiskCache();

function cleanSearchResults(results, query, options = {}) {
  if (!Array.isArray(results) || results.length === 0) return [];
  const qStr = String(query || '').trim();
  const qTokens = qStr.toLowerCase().split(/\s+/).filter(Boolean);

  const hourAudioRegex = /\b(\d+\s*hours?|hour\s*loop|loop|compilation|nightcore|slowed\s*\+\s*reverb|slowed|sped\s*up|tik\s*tok\s*audios?)\b/i;
  const isExplicitHourOrMixQuery = hourAudioRegex.test(qStr);

  const filtered = results.filter(track => {
    if (!track) return false;
    const title = String(track.title || '');
    const artist = String(track.artist || track.uploader || '');
    const combined = `${title} ${artist}`.toLowerCase();

    // 1. Hour long / compilation filter
    if (!isExplicitHourOrMixQuery && hourAudioRegex.test(title)) {
      return false;
    }

    // 2. Multiword query match requirement
    if (qTokens.length > 0) {
      const matchCount = qTokens.filter(t => combined.includes(t)).length;
      if (qTokens.length >= 2 && matchCount === 0) return false;
      if (qTokens.length >= 2 && matchCount < Math.ceil(qTokens.length * 0.5)) {
        // Must contain at least significant title or artist part
        const hasSubstantialMatch = qTokens.some(t => t.length >= 3 && combined.includes(t));
        if (!hasSubstantialMatch) return false;
      }
      if (qTokens.length === 1 && !combined.includes(qTokens[0])) {
        return false;
      }
    }

    return true;
  });

  // 3. Deduplication: duplicate title + artist collapsing (preserving first / official)
  const seen = new Set();
  const deduplicated = [];
  for (const track of filtered) {
    const rawTitle = String(track.title || '').trim();
    const rawArtist = String(track.artist || track.uploader || '').trim();
    const cleanT = rawTitle.toLowerCase()
      .replace(/\s*\([^)]*(official|audio|video|lyrics?|visualizer|remastered)[^)]*\)/gi, '')
      .replace(/\s*\[[^\]]*\]/gi, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanA = rawArtist.toLowerCase()
      .replace(/\s*-\s*topic$/i, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const key = `${cleanA}:::${cleanT}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduplicated.push(track);
    }
  }

  return deduplicated.length > 0 ? deduplicated : (options.allowFallback ? results : deduplicated);
}

// In-memory sync rooms relay store
const syncRooms = new Map();
function getOrCreateSyncRoom(roomCode) {
  const code = String(roomCode || '').trim();
  if (!code) return null;
  if (!syncRooms.has(code)) {
    syncRooms.set(code, {
      code,
      hostId: null,
      track: null,
      currentTime: 0,
      isPlaying: false,
      lastUpdate: Date.now(),
      members: new Set(),
      chat: []
    });
  }
  return syncRooms.get(code);
}

function parseDurationSeconds(str) {
  if (!str) return 0;
  const parts = str.split(':').map(Number);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function isSpamOrUnofficial(title, duration, channelName = '') {
  if (duration && (duration < 90 || duration > 420)) return true;

  const t = (title || '').toLowerCase();
  const c = (channelName || '').toLowerCase();
  const combined = `${t} ${c}`;

  const nonMusicWordPatterns = [
    /\blecture\b/i,
    /\btalk\b/i,
    /\bconversation\b/i,
    /\bin conversation\b/i,
    /\bacademy\b/i,
    /\bmasterclass\b/i,
    /\bdocumentary\b/i,
    /\bbehind the scenes\b/i,
    /\bmaking of\b/i,
    /\bexplained\b/i,
    /\bhistory of\b/i,
    /\bhow to\b/i,
    /\bnews\b/i,
    /\blive stream\b/i,
    /\blivestream\b/i,
    /\bfull concert\b/i,
    /\bfull set\b/i,
    /\blive at\b/i,
    /\bofficial video essay\b/i
  ];
  if (nonMusicWordPatterns.some(pat => pat.test(combined))) return true;

  const nonMusicPatterns = [
    /\bepisode\s*\d+/i,
    /\bseason\s*\d+/i,
    /\bs\d+e\d+\b/i,
    /\bep\s*\.?\s*\d+\b/i,
    /\bseries\b/i,
    /\btrailer\b/i,
    /\bteaser\b/i,
    /\bfull movie\b/i,
    /\bshort film\b/i,
    /\bpodcast\b/i,
    /\bgameplay\b/i,
    /\bwalkthrough\b/i,
    /\bplaythrough\b/i,
    /\breview\b/i,
    /\breaction\b/i,
    /\binterview\b/i,
    /\baudiobook\b/i,
    /\bvlog\b/i,
    /\bunboxing\b/i,
    /\btutorial\b/i,
    /\bparody\b/i
  ];
  if (nonMusicPatterns.some(pat => pat.test(combined))) return true;

  const badKeywords = [
    '1 hour', '2 hours', '10 hours', 'hour loop', 'hours loop',
    'full album', 'discography', 'ost compilation', 'soundtrack compilation',
    'playlist mix', 'dj set', 'type beat', 'slowed + reverb', 'slowed down',
    'sped up', 'bass boosted', 'nightcore', 'reaction to', 'reacting to'
  ];
  if (badKeywords.some(bad => combined.includes(bad))) return true;

  return false;
}

function safeJsonParse(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch (error) {
    return fallback;
  }
}

const MUSICAL_BRACKET_TAG_RE = /^(?:(?:feat\.?|ft\.?|featuring|prod\.?|produced\s+by|with|w\/|vs\.?)\b.*|(?:[\w\s.&'-]+\s+)?(?:remix|mix|edit|version|ver\.?|vip|dub|bootleg|mashup|rework|flip|refix)|live(?:\s+at\b.*|\s+from\b.*|\s+\d{4})?|acoustic|unplugged|demo|piano|guitar|orchestral|instrumental|karaoke|a\s*cappella|acapella|slowed(?:\s*\+?\s*reverb)?|reverb|sped\s+up|speed\s+up|nightcore|daycore|bass\s+boosted|8d|remaster(?:ed)?(?:\s+\d{4})?|deluxe|bonus(?:\s+track)?|extended|radio|club|original|short|full|explicit|clean|censored|uncensored|mono|stereo|ost\b.*|soundtrack|theme|(?:part|pt\.?|vol\.?|ch\.?|chapter|act|ep\.?)\s*[\d\w]+|v\d+(?:\.\d+)?|\d{4})$/i;

function stripBracketTranslation(title) {
  if (!title || typeof title !== 'string') return title || '';
  const baseWithoutBrackets = title.replace(/\s*\([^()]*\)/g, '').replace(/\s*\[[^\[\]]*\]/g, '').trim();
  if (!baseWithoutBrackets) return title.trim();
  const hasCyrillicBase = /[а-яёіїєґ]/i.test(baseWithoutBrackets);
  const hasNonLatinBase = hasCyrillicBase || /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(baseWithoutBrackets);
  if (!hasNonLatinBase) return title.trim();

  const cyrSelfTags = {
    'интро': 'intro',
    'аутро': 'outro',
    'интерлюдия': 'interlude',
    'скит': 'skit',
    'фристайл': 'freestyle',
    'сниппет': 'snippet'
  };
  const normBaseLower = baseWithoutBrackets.toLowerCase().replace(/ё/g, 'е').trim();

  const filterBracket = (match, inner) => {
    const cleanInner = String(inner || '').trim();
    if (!cleanInner) return match;
    const hasLatin = /[a-zA-Z]/.test(cleanInner);
    const hasCyr = /[а-яёіїєґ]/i.test(cleanInner);
    if (!hasLatin || hasCyr) return match;
    const lowerInner = cleanInner.toLowerCase();
    if (cyrSelfTags[normBaseLower] === lowerInner) return '';
    if (/^(?:intro|outro|interlude|skit|freestyle|snippet)$/i.test(cleanInner)) return match;
    if (MUSICAL_BRACKET_TAG_RE.test(cleanInner)) return match;
    if (/\b(?:feat\.?|ft\.?|featuring|prod\.?|remix|slowed|reverb|sped\s+up|nightcore|live|version|edit|ost)\b/i.test(cleanInner)) return match;
    return '';
  };

  return title
    .replace(/\s*\(([^()]+)\)/g, filterBracket)
    .replace(/\s*\[([^\[\]]+)\]/g, filterBracket)
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function getTrackNormalizedKey(artist, title) {
  let a = String(artist || '').toLowerCase();
  let t = stripBracketTranslation(String(title || '')).toLowerCase();
  t = t.replace(/\s*\([^)]*official[^)]*\)/gi, '')
       .replace(/\s*\[[^\]]*\]/gi, '')
       .replace(/\s*\([^)]*(video|audio|remaster(ed)?|lyrics?|visualizer)[^)]*\)/gi, '');
  t = t.replace(/\s*(feat\.?|ft\.?)\s+[^(\[-]+/gi, '')
       .replace(/\s*\((feat\.?|ft\.?)[^)]*\)/gi, '');
  a = a.replace(/\s*(feat\.?|ft\.?)\s+.*$/gi, '');
  a = a.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return `${a}::${t}`;
}

function normalizeTrack(track) {
  if (!track || typeof track !== 'object') return null;
  const title = String(track.title || '').trim();
  const artist = String(track.artist || '').trim();
  const id = String(track.id || track.url || `${artist.toLowerCase()}:${title.toLowerCase()}`).trim();
  if (!id && !title) return null;
  return {
    id,
    title: title || 'untitled',
    artist: artist || 'unknown artist',
    duration: Number(track.duration) || 0,
    thumbnail: track.thumbnail || '',
    url: track.url || '',
    platform: track.platform || 'soundcloud',
    searchQuery: track.searchQuery || ''
  };
}

function normalizeArtistName(name) {
  return String(name || '')
    .replace(/\b(official|vevo|records|topic)\b/gi, '')
    .replace(/[^\w\s&-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function trackFingerprint(track) {
  const clean = normalizeTrack(track);
  if (!clean) return '';
  return getTrackNormalizedKey(clean.artist, clean.title);
}

const recentlyRecommendedTrackIds = new Set();
const recentlyRecommendedKeys = new Set();

function normalizeSoundCloudUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  try {
    const dec = decodeURIComponent(rawUrl);
    const m = dec.match(/soundcloud:tracks:(\d+)/i);
    if (m && m[1]) return 'https://api.soundcloud.com/tracks/' + m[1];
  } catch (_) {}
  return rawUrl;
}

function extractYtIdFromAny(urlOrId) {
  const s = String(urlOrId || '').trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|\/embed\/|\/v\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : '';
}

function evictStreamCache(rawUrl) {
  if (!rawUrl) return;
  for (const [k, v] of streamUrlCache.entries()) {
    if (v && v.data && (v.data.rawStreamUrl === rawUrl || v.data.streamUrl === rawUrl || (typeof v.data.streamUrl === 'string' && v.data.streamUrl.includes(encodeURIComponent(rawUrl))))) {
      streamUrlCache.delete(k);
    }
  }
}

function verifyStreamPlayable(streamUrl, userAgent, redirectsLeft = 3, options = {}) {
  return new Promise((resolve) => {
    if (!streamUrl || typeof streamUrl !== 'string') return resolve(false);
    if (streamUrl.includes('.m3u8')) return resolve(true);
    const signal = options && options.signal ? options.signal : null;
    if (signal && signal.aborted) return resolve(false);
    let settled = false;
    let req = null;
    let onAbort = null;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    try {
      const parsed = new URL(streamUrl);
      const cParam = (parsed.searchParams.get('c') || '').toUpperCase();
      let ua = userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
      if (!userAgent) {
        if (cParam === 'IOS') ua = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
        else if (cParam === 'ANDROID_VR') ua = 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
      }
      const isGooglevideo = parsed.hostname.endsWith('googlevideo.com');
      const client = (options && options.httpClient) || (parsed.protocol === 'http:' ? http : https);
      req = client.request(streamUrl, {
        method: 'GET',
        agent: parsed.protocol === 'https:' ? keepAliveHttpsAgent : undefined,
        family: 4,
        timeout: 5000,
        headers: Object.assign({
          'Host': parsed.host,
          'Range': 'bytes=0-',
          'User-Agent': ua,
          // Same header set yt-dlp/ffmpeg uses for googlevideo.
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-us,en;q=0.5',
          'Sec-Fetch-Mode': 'navigate'
        }, isGooglevideo ? {
          // googlevideo rejects WEB_EMBEDDED_PLAYER URLs without these.
          'Origin': 'https://www.youtube.com',
          'Referer': 'https://www.youtube.com/'
        } : {})
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, streamUrl).toString();
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          return verifyStreamPlayable(nextUrl, ua, redirectsLeft - 1, options).then(done);
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.destroy();
          return done(false);
        }
        let received = 0;
        res.on('data', (chunk) => {
          received += chunk.length;
          if (received >= 16384) {
            res.destroy();
            done(true);
          }
        });
        res.on('end', () => done(received >= 16384 || received > 0));
        res.on('error', () => done(false));
      });
      onAbort = () => {
        try { if (req) req.destroy(new Error('aborted')); } catch (_) {}
        done(false);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      req.on('timeout', () => { req.destroy(); done(false); });
      req.on('error', () => done(false));
      req.end();
    } catch (_) {
      done(false);
    }
  });
}
const verifyGoogleVideoStream = verifyStreamPlayable;
async function fetchDirectYoutubeStreamServer(videoId, quality = 'medium', options = {}) {
  const vid = extractYtIdFromAny(videoId);
  if (!vid) return null;
  const signal = options && options.signal ? options.signal : null;
  if (signal && signal.aborted) return null;
  const visitorData = '';
  const clients = Array.isArray(options.clients) ? options.clients : [
    {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
      osName: 'iOS',
      osVersion: '18.3.2.22D60'
    },
    {
      clientName: 'IOS',
      clientVersion: '19.45.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone15,3',
      userAgent: 'com.google.ios.youtube/19.45.4 (iPhone15,3; U; CPU iOS 17_6_1 like Mac OS X;)',
      osName: 'iOS',
      osVersion: '17.6.1.21G93'
    }
  ];

  const authHeaders = getYtAuthHeaders('https://www.youtube.com');
  if (authHeaders) {
    clients.unshift({
      clientName: 'TVHTML5',
      clientVersion: '7.20250312.16.00',
      userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36',
      extraHeaders: authHeaders
    });
  }

  const queryClient = (c) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('aborted'));
    const clientPayload = {
      clientName: c.clientName,
      clientVersion: c.clientVersion,
      hl: 'en',
      gl: 'US'
    };
    if (visitorData && !c.extraHeaders) clientPayload.visitorData = visitorData;
    if (c.androidSdkVersion) clientPayload.androidSdkVersion = c.androidSdkVersion;
    if (c.deviceMake) clientPayload.deviceMake = c.deviceMake;
    if (c.deviceModel) clientPayload.deviceModel = c.deviceModel;
    if (c.osName) clientPayload.osName = c.osName;
    if (c.osVersion) clientPayload.osVersion = c.osVersion;

    const ctx = { client: clientPayload };
    if (c.embedded) ctx.thirdParty = { embedUrl: 'https://www.youtube.com/' };

    const bodyPayload = JSON.stringify({
      videoId: vid,
      context: ctx,
      contentCheckOk: true,
      racyCheckOk: true
    });

    const reqHeaders = Object.assign({
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(bodyPayload),
      'User-Agent': c.userAgent,
      'X-Goog-Api-Format-Version': '2'
    }, c.extraHeaders || (visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}));

    const client = (options && options.httpClient) || https;
    const req = client.request({
      hostname: c.host || 'www.youtube.com',
      port: c.port || undefined,
      path: '/youtubei/v1/player?prettyPrint=false',
      method: 'POST',
      agent: c.port ? undefined : keepAliveHttpsAgent,
      family: 4,
      timeout: 2200,
      headers: reqHeaders
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        cleanupAbort();
        if (res.statusCode !== 200) return reject(new Error('status ' + res.statusCode));
        try {
          const data = JSON.parse(raw);
          if (data.playabilityStatus && data.playabilityStatus.status !== 'OK') {
            return reject(new Error('playability: ' + (data.playabilityStatus.status || 'UNPLAYABLE')));
          }
          const adaptive = (data.streamingData && data.streamingData.adaptiveFormats) || [];
          const muxed = (data.streamingData && data.streamingData.formats) || [];
          const allFormats = [...adaptive, ...muxed];
          const audioFormats = allFormats.filter(f => f && f.url && !f.signatureCipher && !f.cipher && typeof f.mimeType === 'string' && f.mimeType.startsWith('audio/'));
          if (audioFormats.length > 0) {
            let pool = audioFormats;
            if (quality === 'low') {
              pool.sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
            } else if (quality === 'high' || quality === 'max') {
              pool.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
            } else {
              const m4a = audioFormats.filter(f => f.mimeType.includes('mp4') || f.mimeType.includes('m4a'));
              const webm = audioFormats.filter(f => f.mimeType.includes('webm') || f.mimeType.includes('opus'));
              pool = m4a.length > 0 ? m4a : webm.length > 0 ? webm : audioFormats;
              pool.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
            }
            const selected = pool[0];
            if (options && options.withMeta) {
              return resolve({
                url: selected.url,
                mimeType: selected.mimeType || null,
                bitrate: Number.isFinite(selected.bitrate) ? selected.bitrate : null,
                resolverPath: 'direct_youtube'
              });
            }
            return resolve(selected.url);
          }
          const itag18 = muxed.find(f => f && f.itag === 18 && f.url && !f.signatureCipher && !f.cipher);
          if (itag18) {
            if (options && options.withMeta) {
              return resolve({
                url: itag18.url,
                mimeType: itag18.mimeType || 'video/mp4',
                bitrate: Number.isFinite(itag18.bitrate) ? itag18.bitrate : null,
                resolverPath: 'direct_youtube_muxed'
              });
            }
            return resolve(itag18.url);
          }
          reject(new Error('no audio formats'));
        } catch (e) {
          reject(e);
        }
      });
    });
    const onAbort = () => {
      try { req.destroy(new Error('aborted')); } catch (_) {}
      reject(new Error('aborted'));
    };
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => { cleanupAbort(); req.destroy(); reject(new Error('timeout')); });
    req.on('error', (err) => { cleanupAbort(); reject(err); });
    req.write(bodyPayload);
    req.end();
  });

  try {
    return await Promise.any(clients.map(queryClient));
  } catch (_) {
    return null;
  }
}

const scCancelled = (signal, deadlineAt) => Boolean(signal?.aborted || (deadlineAt && Date.now() >= deadlineAt));

async function resolveScTranscodingServer(trackObj, cid, opts = {}) {
  const signal = opts.signal;
  const deadlineAt = opts.deadlineAt;
  if (scCancelled(signal, deadlineAt)) return null;
  if (!trackObj || !trackObj.media || !Array.isArray(trackObj.media.transcodings)) return null;
  const list = trackObj.media.transcodings.filter(t => !t.snipped);
  const prog = list.find(t => t.format && t.format.protocol === 'progressive');
  const hls = list.find(t => t.format && t.format.protocol === 'hls' && !/encrypted/i.test(t.format.mime_type || ''));
  const chosen = prog || hls || list[0];
  if (!chosen || !chosen.url || chosen.snipped === true) return null;
  const sep = chosen.url.includes('?') ? '&' : '?';
  const auth = trackObj.track_authorization ? `&track_authorization=${encodeURIComponent(trackObj.track_authorization)}` : '';
  const res = await fetch(`${chosen.url}${sep}client_id=${cid}${auth}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal });
  if (scCancelled(signal, deadlineAt) || !res.ok) return null;
  const j = await res.json();
  if (scCancelled(signal, deadlineAt)) return null;
  const u = (j && j.url) ? j.url : null;
  if (!u || u.includes('/preview/') || u.includes('cf-preview-media')) return null;
  return scCancelled(signal, deadlineAt) ? null : u;
}

let serverScClientId = 'tHVbSbDP4TaoMbPppngv6Tdry83vNbMQ';
let serverScClientIdTs = 0;
scClientCache.set('clientId', serverScClientId);
boundMap(scClientCache, 35);

async function refreshSoundCloudClientId(force = false, opts = {}) {
  const signal = opts.signal;
  const deadlineAt = opts.deadlineAt;
  if (scCancelled(signal, deadlineAt)) return serverScClientId;
  if (!force && serverScClientId && (Date.now() - serverScClientIdTs < 30 * 60 * 1000)) {
    return serverScClientId;
  }
  try {
    const html = await fetch('https://soundcloud.com', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36' },
      signal
    }).then(r => r.text());
    const scripts = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map(m => m[1]);
    for (let i = scripts.length - 1; i >= Math.max(0, scripts.length - 5); i--) {
      if (scCancelled(signal, deadlineAt)) break;
      try {
        const js = await fetch(scripts[i], { signal }).then(r => r.text());
        const m = js.match(/client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']/);
        if (scCancelled(signal, deadlineAt)) break;
        if (m && m[1]) {
          serverScClientId = m[1];
          serverScClientIdTs = Date.now();
          scClientCache.set('clientId', serverScClientId);
          boundMap(scClientCache, 35);
          return serverScClientId;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return serverScClientId;
}

const refreshServerScClientId = (opts = {}) => refreshSoundCloudClientId(true, opts);

const scStreamMetaByUrl = new Map();
function rememberScStreamMeta(streamUrl, tObj) {
  if (!streamUrl || !tObj) return;
  const rawThumb = tObj.artwork_url || (tObj.user && tObj.user.avatar_url) || '';
  const thumbnail = rawThumb ? rawThumb.replace('-large', '-t500x500') : '';
  scStreamMetaByUrl.set(streamUrl, {
    id: String(tObj.id || ''),
    title: tObj.title || '',
    artist: (tObj.user && (tObj.user.username || tObj.user.name)) || (tObj.publisher_metadata && tObj.publisher_metadata.artist) || '',
    thumbnail: thumbnail || rawThumb,
    url: normalizeSoundCloudUrl(tObj.permalink_url || (tObj.id ? `https://api.soundcloud.com/tracks/${tObj.id}` : '')),
    platform: 'secondary'
  });
  boundMap(scStreamMetaByUrl, 100);
}

async function fetchDirectSoundCloudStreamServer(scUrlOrId, queryFallback, opts = {}) {
  const signal = opts.signal;
  const deadlineAt = opts.deadlineAt;
  if (scCancelled(signal, deadlineAt)) return null;
  let cid = await refreshSoundCloudClientId(false, { signal, deadlineAt });
  const norm = normalizeSoundCloudUrl(scUrlOrId || '');
  const idMatch = String(norm).match(/(?:tracks\/|^)(\d{6,})/i);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (scCancelled(signal, deadlineAt)) return null;
    try {
      if (idMatch && idMatch[1]) {
        const r = await fetch(`https://api-v2.soundcloud.com/tracks/${idMatch[1]}?client_id=${cid}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal });
        if (r.status === 401 || r.status === 403) { cid = await refreshServerScClientId({ signal, deadlineAt }); continue; }
        if (r.ok) {
          const tObj = await r.json();
          const u = await resolveScTranscodingServer(tObj, cid, { signal, deadlineAt });
          if (scCancelled(signal, deadlineAt)) return null;
          if (u && !u.includes('/preview/') && !u.includes('cf-preview-media')) {
            rememberScStreamMeta(u, tObj);
            return u;
          }
        }
      }
      if (queryFallback) {
        const sr = await fetch(`https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(queryFallback)}&limit=5&client_id=${cid}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal });
        if (sr.status === 401 || sr.status === 403) { cid = await refreshServerScClientId({ signal, deadlineAt }); continue; }
        if (sr.ok) {
          const sj = await sr.json();
          const col = (sj && Array.isArray(sj.collection)) ? sj.collection : [];
          const playable = col.filter(t => t && t.policy !== 'SNIP' && !t.snipped && (t.duration || 0) > 30000);
          const scored = playable.map(t => ({
            id: String(t.id || ''),
            title: t.title || '',
            artist: t.user?.username || '',
            duration: Math.round((t.duration || 0) / 1000),
            raw: t,
            score: scoreImportedCandidate(opts.title || queryFallback, opts.artist || '', opts.duration || 0, {
              title: t.title || '',
              artist: t.user?.username || '',
              duration: Math.round((t.duration || 0) / 1000)
            })
          }));
          const gate = selectPlaybackCandidate(scored, { title: opts.title || queryFallback, duration: opts.duration || 0 });
          const pick = gate.ok && gate.candidate ? gate.candidate.raw : null;
          if (pick) {
            const u = await resolveScTranscodingServer(pick, cid, { signal, deadlineAt });
            if (scCancelled(signal, deadlineAt)) return null;
            if (u && !u.includes('/preview/') && !u.includes('cf-preview-media')) {
              rememberScStreamMeta(u, pick, { matchScore: gate.score, matchReason: gate.reason, resolverPath: 'sc_direct_search' });
              return u;
            }
          }
        }
      }
      break;
    } catch (_) {
      if (scCancelled(signal, deadlineAt)) return null;
    }
  }
  return null;
}

async function searchSoundcloud(query, limit = 14) {
  const cacheKey = `sc:${limit}:${String(query || '').trim().toLowerCase()}`;
  if (searchCache.has(cacheKey)) {
    return searchCache.get(cacheKey);
  }

  const searchPromise = (async () => {
    const args = [
      `scsearch${limit}:${query}`,
      '--dump-single-json',
      '--flat-playlist',
      '--skip-download',
      '--no-warnings',
      '--no-check-certificates'
    ];
    try {
      const raw = await executeYtDlp(args, 18000);
      const data = JSON.parse(raw);
      const entries = (data.entries || []).map((item) => {
        let thumbnail = '';
        if (item.thumbnails && item.thumbnails.length > 0) {
          thumbnail = item.thumbnails[item.thumbnails.length - 1].url;
        } else if (item.thumbnail) {
          thumbnail = item.thumbnail;
        }

        const cleanTitle = (item.title || 'untitled');
        const cleanArtist = (item.uploader || item.channel || item.artist || 'unknown artist');
        const trackUrl = normalizeSoundCloudUrl(item.webpage_url || item.url || '');

        return {
          id: String(item.id || Math.random().toString(36).substring(2)),
          title: cleanTitle,
          artist: cleanArtist,
          duration: item.duration || 0,
          thumbnail: thumbnail,
          url: trackUrl,
          platform: 'soundcloud'
        };
      });

      if (entries.length > 0) {
        searchCache.set(cacheKey, entries);
        setTimeout(() => { searchCache.delete(cacheKey); }, 300000);
      } else if (searchCache.get(cacheKey) === searchPromise) {
        searchCache.delete(cacheKey);
      }
      return entries;
    } catch (err) {
      if (searchCache.get(cacheKey) === searchPromise) {
        searchCache.delete(cacheKey);
      }
      return [];
    }
  })();
  searchCache.set(cacheKey, searchPromise);
  return searchPromise;
}

function buildDiscoveryQueries(profile) {
  const artists = (profile.topArtists || []).map(a => typeof a === 'string' ? a : a.name).filter(Boolean);
  const shuffled = [...artists].sort(() => Math.random() - 0.5);
  const queries = [];

  if (shuffled.length > 0) {
    queries.push(shuffled[0]);
    if (shuffled.length > 1) {
      queries.push(shuffled[1]);
    }
  }

  if (profile.dominantScript === 'Cyrillic' && shuffled.length > 0) {
    queries.push(`${shuffled[0]} похожие песни`);
  }

  if (queries.length === 0) {
    queries.push('synthwave chill', 'indie electronic');
  }

  return queries;
}

function scoreDiscoveryCandidate(track, profile, heardKeys, heardIds) {
  const normalized = normalizeTrack(track);
  if (!normalized) return null;
  const key = getTrackNormalizedKey(normalized.artist, normalized.title);
  if (!normalized.url || !normalized.id) return null;

  if (heardIds.has(normalized.id) || (key && heardKeys.has(key))) return null;
  if (recentlyRecommendedTrackIds.has(normalized.id) || (key && recentlyRecommendedKeys.has(key))) return null;
  if (isSpamOrUnofficial(normalized.title, normalized.duration, normalized.artist)) return null;

  let score = 1.0;

  if (/-\s*topic$/i.test(normalized.artist || '')) {
    score += 1.5;
  }

  if (/^.+?\s+-\s+.+$/.test(normalized.title || '')) {
    score += 1.0;
  }

  const candArtist = normalizeArtistName(normalized.artist);
  const artistNames = (profile.topArtists || []).map(a => typeof a === 'string' ? a : a.name);
  if (artistNames.some(a => candArtist.includes(a) || a.includes(candArtist))) {
    score += 3.0;
  }

  const isCyrillic = /[\u0400-\u04FF]/.test(normalized.title);
  if (profile.dominantScript === 'Cyrillic' && isCyrillic) {
    score += 2.0;
  } else if (profile.dominantScript !== 'Cyrillic' && !isCyrillic) {
    score += 1.0;
  }

  if (normalized.duration > 0 && profile.typicalDuration > 0) {
    const delta = Math.abs(normalized.duration - profile.typicalDuration);
    score += Math.max(0, 2.0 - (delta / 60));
  }

  score += Math.random() * 1.5;

  return {
    ...normalized,
    score
  };
}

async function httpGetJson(url, timeoutMs = 6000, extraHeaders = {}) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const mod = parsed.protocol === 'http:' ? http : https;
      const req = mod.get(url, { family: 4, headers: Object.assign({ 'User-Agent': 'Eclipse' }, extraHeaders || {}), timeout: timeoutMs }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return resolve(null);
        }
        let data = '';
        let bytesRead = 0;
        res.on('data', chunk => {
          bytesRead += chunk.length;
          if (bytesRead > 1024 * 1024) {
            res.destroy();
            return resolve(null);
          }
          data += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (_) {
            resolve(null);
          }
        });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => {
        resolve(null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

const dzArtistIdCache = new Map();

async function dzArtistId(name) {
  if (!name || typeof name !== 'string') return null;
  const clean = normalizeArtistName(name);
  if (!clean) return null;
  const cached = dzArtistIdCache.get(clean);
  if (cached && Date.now() < cached.expires) {
    return cached.id;
  }
  if (cached?.promise) {
    return cached.promise;
  }

  const lookupPromise = (async () => {
    try {
      const url = `https://api.deezer.com/search/artist?q=${encodeURIComponent(name.trim())}&limit=1`;
      const data = await httpGetJson(url, 6000);
      const id = data?.data?.[0]?.id ? String(data.data[0].id) : null;
      dzArtistIdCache.set(clean, { id, expires: Date.now() + 24 * 3600 * 1000 });
      return id;
    } catch (_) {
      if (dzArtistIdCache.get(clean)?.promise === lookupPromise) {
        dzArtistIdCache.delete(clean);
      }
      return null;
    }
  })();
  dzArtistIdCache.set(clean, { promise: lookupPromise, expires: 0 });
  return lookupPromise;
}

async function dzRelatedTracks(artist) {
  try {
    const id = await dzArtistId(artist);
    if (!id) return [];
    const relUrl = `https://api.deezer.com/artist/${encodeURIComponent(id)}/related?limit=25`;
    const relData = await httpGetJson(relUrl, 6000);
    const relatedList = (relData?.data || []).slice().sort(() => Math.random() - 0.5).slice(0, 6);
    if (relatedList.length === 0) return [];

    const tracksNested = await Promise.all(relatedList.map(async (relArtist, relatedIndex) => {
      try {
        if (!relArtist?.id) return [];
        const topUrl = `https://api.deezer.com/artist/${encodeURIComponent(relArtist.id)}/top?limit=15`;
        const topData = await httpGetJson(topUrl, 6000);
        const topTracks = (topData?.data || []).slice().sort(() => Math.random() - 0.5).slice(0, 4);
        const match = 1 - (relatedIndex / 12) * 0.6;
        return topTracks.map(item => ({
          artist: item.artist?.name || relArtist.name || 'unknown artist',
          title: item.title || 'untitled',
          match,
          source: 'deezer'
        }));
      } catch (_) {
        return [];
      }
    }));
    return tracksNested.flat();
  } catch (_) {
    return [];
  }
}

async function dzRadioTracks(artist) {
  try {
    const id = await dzArtistId(artist);
    if (!id) return [];
    const radUrl = `https://api.deezer.com/artist/${encodeURIComponent(id)}/radio?limit=40`;
    const radData = await httpGetJson(radUrl, 6000);
    const items = (radData?.data || []).slice().sort(() => Math.random() - 0.5).slice(0, 25);
    return items.map(item => ({
      artist: item.artist?.name || 'unknown artist',
      title: item.title || 'untitled',
      match: 0.7,
      source: 'deezer'
    }));
  } catch (_) {
    return [];
  }
}

const ytMixCache = new Map();

async function ytMixTracks(seed) {
  if (!seed || seed.platform !== 'youtube') return [];
  let id = cleanTrackId(seed.id || '');
  if (id.length > 11 && (id.startsWith('yt_') || id.startsWith('youtube_'))) {
    id = id.replace(/^(yt_|youtube_)/, '');
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return [];

  const cached = ytMixCache.get(id);
  if (cached && Date.now() < cached.expires) {
    return cached.tracks;
  }
  if (cached?.promise) {
    return cached.promise;
  }

  const lookupPromise = (async () => {
    try {
      const args = [
        '--flat-playlist',
        '--dump-single-json',
        '--no-warnings',
        '--no-check-certificates',
        '--playlist-end',
        '25',
        '--extractor-args',
        'youtube:player_client=android',
        `https://www.youtube.com/watch?v=${id}&list=RD${id}`
      ];
      const raw = await executeYtDlp(args, 25000);
      const data = JSON.parse(raw);
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      const results = [];

      entries.forEach((entry, index) => {
        if (!entry || !entry.id || entry.id === id) return;
        const duration = Number(entry.duration) || 0;
        if (duration > 480) return;
        const artist = stripYoutubeTopic(entry.uploader || entry.channel || 'unknown artist');
        const title = entry.title || 'untitled';
        if (isSpamOrUnofficial(title, duration, artist)) return;

        let thumbnail = '';
        if (Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0) {
          thumbnail = entry.thumbnails[entry.thumbnails.length - 1].url || '';
        } else if (entry.thumbnail) {
          thumbnail = entry.thumbnail;
        }

        results.push({
          id: entry.id,
          title,
          artist,
          duration,
          thumbnail,
          url: `https://www.youtube.com/watch?v=${entry.id}`,
          platform: 'youtube',
          isCached: false,
          match: 1 - (index / 25) * 0.5,
          source: 'ytmix',
          playable: true
        });
      });

      ytMixCache.set(id, { expires: Date.now() + 30 * 60 * 1000, tracks: results });
      return results;
    } catch (_) {
      if (ytMixCache.get(id)?.promise === lookupPromise) {
        ytMixCache.delete(id);
      }
      return [];
    }
  })();
  ytMixCache.set(id, { expires: 0, promise: lookupPromise });
  return lookupPromise;
}

async function gatherCandidates(seeds) {
  const seedList = (Array.isArray(seeds) ? seeds : []).slice(0, 4);
  const perSeed = await Promise.all(seedList.map(async (seed) => {
    const weight = Number(seed?.weight) || 1;
    const [ytmix, dzRel, dzRad] = await Promise.all([
      ytMixTracks(seed).catch(() => []),
      dzRelatedTracks(seed?.artist).catch(() => []),
      dzRadioTracks(seed?.artist).catch(() => [])
    ]);
    const list = [];
    (ytmix || []).forEach(t => {
      list.push({ ...t, match: (Number(t.match) || 0.7) * 1.3, seedWeight: weight });
    });
    (dzRel || []).forEach(t => {
      list.push({ ...t, seedWeight: weight });
    });
    (dzRad || []).forEach(t => {
      list.push({ ...t, seedWeight: weight });
    });
    return list;
  }));
  return perSeed.flat();
}

function rankCandidates(cands, profile, heardKeys, avoid, limit = 10) {
  const avoidKeys = avoid?.keys instanceof Set ? avoid.keys : new Set();
  const avoidArtists = avoid?.artists instanceof Set ? avoid.artists : new Set();
  const heardKeySet = heardKeys instanceof Set ? heardKeys : new Set();

  const grouped = new Map();
  for (const c of (cands || [])) {
    if (c && (c.platform === 'youtube' || c.source === 'ytmix' || !c.platform)) {
      c.artist = stripYoutubeTopic(c.artist);
    }
    const artist = c.artist || '';
    const title = c.title || '';
    const key = getTrackNormalizedKey(artist, title);
    if (!key) continue;
    if (heardKeySet.has(key)) continue;
    if (recentlyRecommendedKeys && recentlyRecommendedKeys.has(key)) continue;
    if (avoidKeys.has(key)) continue;

    const normArtist = normalizeArtistName(artist);
    if (avoidArtists.has(normArtist)) continue;

    const weight = Number(c.seedWeight) || 1;
    const match = Number(c.match) || 0.5;
    const scoreVal = match * weight;

    if (!grouped.has(key)) {
      grouped.set(key, {
        key,
        title,
        artist,
        normArtist,
        scoreSum: scoreVal,
        sources: new Set([c.source]),
        bestCand: c
      });
    } else {
      const g = grouped.get(key);
      g.scoreSum += scoreVal;
      g.sources.add(c.source);
      if (c.playable && !g.bestCand.playable) {
        g.bestCand = c;
      }
    }
  }

  const topArtistNames = new Set(
    (profile?.topArtists || [])
      .map(a => typeof a === 'string' ? a : a?.name)
      .filter(Boolean)
      .map(normalizeArtistName)
  );
  const isCyrillicProfile = profile?.dominantScript === 'Cyrillic';

  const scoredList = [];
  for (const entry of grouped.values()) {
    let score = entry.scoreSum;
    const isTop = topArtistNames.has(entry.normArtist) || Array.from(topArtistNames).some(a => entry.normArtist.includes(a) || a.includes(entry.normArtist));
    score += isTop ? -0.4 : 0.6;
    if (isCyrillicProfile && /[\u0400-\u04FF]/.test(entry.title)) {
      score += 0.3;
    }
    score += Math.random() * 0.15;

    scoredList.push({
      ...entry.bestCand,
      key: entry.key,
      normArtist: entry.normArtist,
      isTop,
      rankScore: score
    });
  }

  scoredList.sort((a, b) => b.rankScore - a.rankScore);

  const targetCount = (limit || 10) * 2;
  const maxTopCount = Math.max(1, Math.floor(targetCount * 0.3));
  const artistCounts = {};
  let topCount = 0;
  const result = [];

  for (const item of scoredList) {
    const aCount = artistCounts[item.normArtist] || 0;
    if (aCount >= 2) continue;
    if (item.isTop && topCount >= maxTopCount) continue;

    artistCounts[item.normArtist] = aCount + 1;
    if (item.isTop) topCount++;
    result.push(item);
    if (result.length >= targetCount) break;
  }

  return result;
}

const resolvedCache = new Map();

async function resolveCandidate(c) {
  if (!c) return null;
  const { match, source, seedWeight, playable, key, normArtist, isTop, rankScore, ...clean } = c;
  return {
    ...clean,
    id: clean.id || ('cand_' + Math.random().toString(36).slice(2, 10)),
    platform: clean.platform || 'youtube',
    searchQuery: `${clean.artist} - ${clean.title}`.trim()
  };
}

function pickWeightedSeeds(seeds, count = 4) {
  const pool = [...seeds];
  const picked = [];
  while (picked.length < count && pool.length > 0) {
    const totalWeight = pool.reduce((acc, s) => acc + (Number(s.weight) || 1), 0);
    let r = Math.random() * totalWeight;
    let selectedIdx = 0;
    for (let i = 0; i < pool.length; i++) {
      r -= (Number(pool[i].weight) || 1);
      if (r <= 0) {
        selectedIdx = i;
        break;
      }
    }
    picked.push(pool[selectedIdx]);
    pool.splice(selectedIdx, 1);
  }
  return picked;
}

async function recommendVibeTracks(historyTracks, favoriteTracks, platform = 'youtube', limit = 10, clientProfile = null, extra = {}) {
  const normalizedHistory = (historyTracks || []).map(normalizeTrack).filter(Boolean);
  const normalizedFavorites = (favoriteTracks || []).map(normalizeTrack).filter(Boolean);
  const totalUserTracks = normalizedFavorites.length + normalizedHistory.length;
  const hasExtraSeeds = Array.isArray(extra?.seeds) && extra.seeds.length > 0;

  const heardIds = new Set();
  const heardKeys = new Set();
  [...normalizedHistory, ...normalizedFavorites].forEach(track => {
    if (track.id) heardIds.add(track.id);
    const key = getTrackNormalizedKey(track.artist, track.title);
    if (key) heardKeys.add(key);
  });

  const artistCounts = {};
  let cyrillicCount = 0;
  const durations = [];

  [...normalizedFavorites, ...normalizedHistory].forEach(t => {
    if (t.artist && t.artist.trim()) {
      const a = normalizeArtistName(t.artist);
      artistCounts[a] = (artistCounts[a] || 0) + 1;
    }
    if (t.title && /[\u0400-\u04FF]/.test(t.title)) cyrillicCount++;
    if (t.duration > 0) durations.push(t.duration);
  });

  const sortedArtists = Object.entries(artistCounts)
    .sort((a, b) => b[1] - a[1])
    .map(e => e[0]);

  const profile = {
    topArtists: (clientProfile?.topArtists && clientProfile.topArtists.length > 0) ? clientProfile.topArtists : sortedArtists.slice(0, 5),
    dominantScript: clientProfile?.dominantScript || (cyrillicCount > (normalizedFavorites.length + normalizedHistory.length) * 0.35 ? 'Cyrillic' : 'Latin'),
    typicalDuration: clientProfile?.avgDuration || (durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 210),
    trackCount: totalUserTracks
  };

  if (totalUserTracks < 5 && !hasExtraSeeds) {
    return {
      profile,
      tracks: []
    };
  }

  let candidateSeeds = [];
  if (hasExtraSeeds) {
    candidateSeeds = extra.seeds.map(s => ({
      artist: s.artist || '',
      title: s.title || '',
      id: s.id || '',
      platform: s.platform || 'youtube',
      weight: Number(s.weight) || 1
    }));
  } else {
    const seedMap = new Map();
    normalizedFavorites.forEach(t => {
      const k = getTrackNormalizedKey(t.artist, t.title);
      if (k && !seedMap.has(k)) {
        seedMap.set(k, { artist: t.artist, title: t.title, id: t.id, platform: t.platform || 'youtube', weight: 3 });
      }
    });
    normalizedHistory.forEach(t => {
      const k = getTrackNormalizedKey(t.artist, t.title);
      if (k && !seedMap.has(k)) {
        seedMap.set(k, { artist: t.artist, title: t.title, id: t.id, platform: t.platform || 'youtube', weight: 1 });
      }
    });
    candidateSeeds = Array.from(seedMap.values()).slice(0, 8);
  }

  const chosenSeeds = pickWeightedSeeds(candidateSeeds, 4);

  const avoidKeys = new Set(Array.isArray(extra?.avoid?.keys) ? extra.avoid.keys : []);
  const avoidArtists = new Set(
    (Array.isArray(extra?.avoid?.artists) ? extra.avoid.artists : [])
      .map(normalizeArtistName)
      .filter(Boolean)
  );
  const avoid = { keys: avoidKeys, artists: avoidArtists };
  avoid.keys.length = (extra?.avoid?.keys && typeof extra.avoid.keys.length === 'number') ? extra.avoid.keys.length : avoidKeys.size;
  avoid.artists.length = (extra?.avoid?.artists && typeof extra.avoid.artists.length === 'number') ? extra.avoid.artists.length : avoidArtists.size;
  const avoidHash = `${avoid.keys.length}:${avoid.artists.length}`;

  const sortedSeedKeys = chosenSeeds.map(s => getTrackNormalizedKey(s.artist, s.title) || s.id).sort().join('|');
  const cacheKey = sortedSeedKeys ? `${sortedSeedKeys}#avoid:${avoidHash}` : '';
  if (!extra?.refresh && cacheKey && vibeCache.has(cacheKey)) {
    const cached = vibeCache.get(cacheKey);
    if (cached && Date.now() < cached.expires) {
      const filtered = (cached.tracks || []).filter(t => {
        const k = getTrackNormalizedKey(t.artist, t.title);
        return !recentlyRecommendedTrackIds.has(t.id) && (!k || !recentlyRecommendedKeys.has(k));
      });
      if (filtered.length >= limit) {
        return { profile, tracks: filtered.slice(0, limit) };
      }
    }
  }

  let finalTracks = [];
  try {
    const cands = await gatherCandidates(chosenSeeds);
    (cands || []).forEach(c => {
      if (c && (c.platform === 'youtube' || c.source === 'ytmix' || !c.platform)) {
        c.artist = stripYoutubeTopic(c.artist);
      }
    });
    const ranked = rankCandidates(cands, profile, heardKeys, avoid, limit);
    let rIdx = 0;
    const resolveWorker = async () => {
      while (rIdx < ranked.length && finalTracks.length < limit) {
        const c = ranked[rIdx++];
        try {
          const track = await resolveCandidate(c);
          if (track && !finalTracks.some(t => t.id === track.id)) {
            const k = getTrackNormalizedKey(track.artist, track.title);
            if (!heardIds.has(track.id) && (!k || !heardKeys.has(k)) &&
                !recentlyRecommendedTrackIds.has(track.id) && (!k || !recentlyRecommendedKeys.has(k))) {
              if (finalTracks.length < limit) {
                finalTracks.push(track);
              }
            }
          }
        } catch (_) {}
      }
    };
    const concurrency = Math.min(4, ranked.length);
    if (concurrency > 0) {
      await Promise.all(Array.from({ length: concurrency }, () => resolveWorker()));
    }
  } catch (_) {}

  if (finalTracks.length > 0) {
    finalTracks.forEach(track => {
      recentlyRecommendedTrackIds.add(track.id);
      const nKey = getTrackNormalizedKey(track.artist, track.title);
      if (nKey) recentlyRecommendedKeys.add(nKey);
      if (recentlyRecommendedTrackIds.size > 100) {
        const first = recentlyRecommendedTrackIds.values().next().value;
        recentlyRecommendedTrackIds.delete(first);
      }
      if (recentlyRecommendedKeys.size > 100) {
        const firstK = recentlyRecommendedKeys.values().next().value;
        recentlyRecommendedKeys.delete(firstK);
      }
    });

    if (cacheKey) {
      vibeCache.set(cacheKey, {
        expires: Date.now() + 20 * 60 * 1000,
        tracks: finalTracks
      });
    }

    return {
      profile,
      tracks: finalTracks
    };
  }

  const queries = [];
  if (profile.topArtists && profile.topArtists.length > 0) {
    queries.push(...buildDiscoveryQueries(profile));
  }
  if (queries.length === 0) {
    queries.push('Top Hits 2025', 'Trending Music', 'Pop Hits');
  }

  const resultsArr = await Promise.all(queries.slice(0, 3).map(q => searchYtmTracks(q, 16)));
  const candidateMap = new Map();
  const allFound = [];

  for (const results of resultsArr) {
    if (Array.isArray(results)) {
      for (const track of results) {
        allFound.push(track);
        const scored = scoreDiscoveryCandidate(track, profile, heardKeys, heardIds);
        if (scored) {
          if (!candidateMap.has(scored.id) || candidateMap.get(scored.id).score < scored.score) {
            candidateMap.set(scored.id, scored);
          }
        }
      }
    }
  }

  if (candidateMap.size < limit) {
    for (const track of allFound) {
      if (!candidateMap.has(track.id)) {
        candidateMap.set(track.id, { ...track, score: 50 });
      }
      if (candidateMap.size >= limit * 2) break;
    }
  }

  let ranked = Array.from(candidateMap.values()).sort((a, b) => b.score - a.score);

  const unshown = ranked.filter(t => !recentlyRecommendedTrackIds.has(t.id));
  if (unshown.length >= limit) {
    ranked = unshown;
  }

  const artistTrackCount = {};
  const fallbackTracks = [];
  for (const track of ranked) {
    const a = normalizeArtistName(track.artist);
    if ((artistTrackCount[a] || 0) < 3) {
      artistTrackCount[a] = (artistTrackCount[a] || 0) + 1;
      fallbackTracks.push(track);
      recentlyRecommendedTrackIds.add(track.id);
      const nKey = getTrackNormalizedKey(track.artist, track.title);
      if (nKey) recentlyRecommendedKeys.add(nKey);
      if (recentlyRecommendedTrackIds.size > 100) {
        const first = recentlyRecommendedTrackIds.values().next().value;
        recentlyRecommendedTrackIds.delete(first);
      }
      if (recentlyRecommendedKeys.size > 100) {
        const firstK = recentlyRecommendedKeys.values().next().value;
        recentlyRecommendedKeys.delete(firstK);
      }
      if (fallbackTracks.length >= limit) break;
    }
  }

  if (fallbackTracks.length < limit) {
    for (const track of allFound) {
      if (!fallbackTracks.some(t => t.id === track.id)) {
        fallbackTracks.push(track);
        if (fallbackTracks.length >= limit) break;
      }
    }
  }

  return {
    profile,
    tracks: fallbackTracks
  };
}

function isTextExplicit(text) {
  if (!text) return false;
  return /\bexplicit\b|\[e\]|\(e\)|\[explicit\]|\(explicit\)|\b18\+\b|\[18\+\]|\(18\+\)|\b\+18\b|\[\+18\]|\(\+18\)|\buncensored\b|\[uncensored\]|\(uncensored\)|\bdirty\b|\[dirty\]|\(dirty\)|без\s+цензуры|нецензурн|\bмат\b/i.test(text) || (typeof isLyricsExplicit === 'function' && isLyricsExplicit(text));
}

function directYoutubeSearch(query, isMusic = false, limit = 40) {
  const filterSpam = !!isMusic;
  return new Promise((resolve) => {
    const bodyPayload = JSON.stringify({
      context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00', hl: 'en', gl: 'US' } },
      query
    });

    const req = https.request({
      hostname: 'www.youtube.com',
      path: '/youtubei/v1/search?prettyPrint=false',
      method: 'POST',
      agent: keepAliveHttpsAgent,
      family: 4,
      timeout: 5000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyPayload),
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    }, (res) => {
      let raw = '';
      const dec = new StringDecoder('utf8');
      res.on('data', chunk => { raw += dec.write(chunk); });
      res.on('end', async () => {
        try {
          const json = JSON.parse(raw);
          const contents = json.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ||
                           json.contents?.sectionListRenderer?.contents || [];
          const tracks = [];

          searchLoop:
          for (const section of contents) {
            const items = section.itemSectionRenderer?.contents || [];
            for (const item of items) {
              if (tracks.length >= limit) break searchLoop;
              const v = item.videoRenderer;
              if (v && v.videoId) {
                const vidId = v.videoId;
                const title = (v.title?.runs?.[0]?.text || 'untitled');
                if (!item.uploader && !item.channel && !item.artist && v.ownerText?.runs?.[0]?.text) {
                  item.artist = v.ownerText.runs[0].text;
                }
                const artist = stripYoutubeTopic(item.uploader || item.channel || item.artist || 'Unknown Artist');
                const durStr = v.lengthText?.simpleText || '0:00';
                const durSec = parseDurationSeconds(durStr);
                const thumbs = v.thumbnail?.thumbnails || [];
                const thumbnail = thumbs.length > 0 ? thumbs[thumbs.length - 1].url : '';

                if (filterSpam && isSpamOrUnofficial(title, durSec, artist)) {
                  continue;
                }

                const isCached = await findCachedFile(vidId);
                const isExplicit = Boolean(
                  (v.badges && v.badges.some(b => {
                    const mb = b.metadataBadgeRenderer;
                    return mb && (/explicit|18\+/i.test(mb.label || '') || /explicit/i.test(mb.style || '') || /explicit/i.test(mb.accessibilityData?.label || ''));
                  })) || isTextExplicit(title)
                );

                tracks.push({
                  id: vidId,
                  title: title,
                  artist: artist,
                  duration: durSec,
                  thumbnail: thumbnail,
                  url: `https://www.youtube.com/watch?v=${vidId}`,
                  platform: 'youtube',
                  isCached: !!isCached,
                  isExplicit: isExplicit
                });
              }
            }
          }
          resolve(tracks);
        } catch (e) {
          resolve([]);
        }
      });
    });

    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.write(bodyPayload);
    req.end();
  });
}

function executeYtDlp(args, timeoutMs = 15000, opts = {}) {
  return new Promise((resolve, reject) => {
    if (opts && opts.signal && opts.signal.aborted) {
      return reject(opts.signal.reason || new Error('yt-dlp aborted'));
    }
    const cleanEnv = Object.assign({}, process.env);
    let finalArgs = Array.isArray(args) ? [...args] : [];
    const prependFlags = [];
    let tempJarInfo = null;
    const cleanupCookieJar = () => {
      if (!tempJarInfo) return;
      const jar = tempJarInfo;
      tempJarInfo = null;
      try { tempCookieMgr.cleanupJar(jar); } catch (_) {}
    };
    if (!finalArgs.includes('--force-ipv4')) prependFlags.push('--force-ipv4');
    if (!finalArgs.includes('--geo-bypass')) prependFlags.push('--geo-bypass');
    if (!finalArgs.includes('--js-runtimes')) {
      prependFlags.push('--js-runtimes', 'node');
    }
    if (!finalArgs.includes('--remote-components')) prependFlags.push('--remote-components', 'ejs:github');
    if (!opts.noCookies && hasYtLoginCookies() && !finalArgs.includes('--cookies')) {
      try {
        const sessionCookie = getActiveSessionCookie();
        tempJarInfo = tempCookieMgr.createTemporaryCookieJar(sessionCookie);
        if (tempJarInfo && tempJarInfo.jarPath) {
          prependFlags.push('--cookies', tempJarInfo.jarPath);
        }
      } catch (_) {
        cleanupCookieJar();
      }
    }
    if (prependFlags.length > 0) {
      finalArgs.unshift(...prependFlags);
    }
    const hasProxy = finalArgs.some(a => typeof a === 'string' && (a === '--proxy' || a.startsWith('--proxy=')));
    if (!hasProxy) {
      if (serverActiveProxy) {
        finalArgs.unshift('--proxy', serverActiveProxy);
      } else {
        delete cleanEnv.HTTP_PROXY;
        delete cleanEnv.HTTPS_PROXY;
        delete cleanEnv.ALL_PROXY;
        delete cleanEnv.http_proxy;
        delete cleanEnv.https_proxy;
        delete cleanEnv.all_proxy;
        finalArgs.unshift('--proxy', '');
      }
    }
    const cmd = ytDlpCommand(finalArgs);
    const YTDLP_PATH = cmd.bin;
    const proc = spawn(YTDLP_PATH, cmd.args, { windowsHide: true, env: cleanEnv });
    if (tempJarInfo) {
      tempCookieMgr.attachToProcess(tempJarInfo, proc);
    }
    if (opts && typeof opts.onChild === 'function') {
      try { opts.onChild(proc); } catch (_) {}
    }
    let stdout = '';
    let stderr = '';
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let timer = null;
    let isSettled = false;
    const onAbort = () => {
      try { proc.kill('SIGKILL'); } catch (e) {}
      safeReject((opts && opts.signal && opts.signal.reason) || new Error('yt-dlp aborted'));
    };
    const cleanupAbort = () => {
      if (opts && opts.signal && typeof opts.signal.removeEventListener === 'function') {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };
    if (opts && opts.signal && typeof opts.signal.addEventListener === 'function') {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const safeResolve = (val) => {
      if (isSettled) return;
      isSettled = true;
      if (timer) clearTimeout(timer);
      cleanupAbort();
      resolve(val);
    };
    const safeReject = (err) => {
      if (isSettled) return;
      isSettled = true;
      if (timer) clearTimeout(timer);
      cleanupAbort();
      reject(err);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch (e) {}
        // Do not cleanup immediately while process might still be reading;
        // proc.on('close') handles cleanup safely and idempotently.
        safeReject(new Error(`yt-dlp timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    proc.stdout.on('data', (d) => { stdout += outDecoder.write(d); });
    proc.stderr.on('data', (d) => { stderr += errDecoder.write(d); });

    proc.on('close', (code) => {
      cleanupCookieJar();
      if (code === 0) {
        safeResolve(stdout);
      } else {
        const firstArgs = (args || []).slice(0, 3).join(' ');
        const errSnippet = String(stderr || `code ${code}`).slice(0, 300);
        const isWarn = !stderr || /not available|unavailable|private video|timed out/i.test(errSnippet);
        if (!opts.quiet) {
          try { logger.log(isWarn ? 'warn' : 'error', `yt-dlp failed: ${firstArgs} - ${errSnippet}`); } catch (_) {}
        }

        safeReject(new Error(stderr || `yt-dlp exited with code ${code}`));
      }
    });

    proc.on('error', (err) => {
      cleanupCookieJar();
      const firstArgs = (args || []).slice(0, 3).join(' ');
      const errSnippet = String(err && err.message ? err.message : err).slice(0, 300);
      try { logger.log('error', `yt-dlp spawn error: ${firstArgs} - ${errSnippet}`); } catch (_) {}
      // A managed yt-dlp can disappear between resolution and spawn (failed
      // self-update, cleared data dir). Drop the stale cache entry and retry
      // once so we can fall back to a binary from PATH.
      if (err && err.code === 'ENOENT' && !opts.retried) {
        clearBinaryCache();
        try {
          resolveBinary('yt-dlp');
        } catch (_) {}
        return executeYtDlp(args, timeoutMs, Object.assign({}, opts, { retried: true })).then(safeResolve, safeReject);
      }
      safeReject(err);
    });
  });
}

const thumbHostFails = new Map();

async function lookupCoverArt(artist, title) {
  const key = crypto.createHash('sha1').update(`${artist}\u0000${title}`.toLowerCase()).digest('hex').slice(0, 16);
  const dest = path.join(THUMBNAILS_DIR, `cover-${key}.jpg`);
  if (fs.existsSync(dest)) return dest;
  try {
    const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${title}`)}&entity=song&limit=5`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const data = await res.json();
    const item = (data.results || [])[0];
    if (!item || !item.artworkUrl100) return null;
    const art = await fetch(item.artworkUrl100.replace('100x100', '600x600'), { signal: AbortSignal.timeout(8000) });
    if (!art.ok) return null;
    const buf = Buffer.from(await art.arrayBuffer());
    if (buf.length < 500) return null;
    await fs.promises.writeFile(dest, buf);
    return dest;
  } catch (e) {
    return null;
  }
}

async function fetchTrackCoverUrl(artist, title) {
  if (!artist && !title) return '';
  const term = `${artist || ''} ${title || ''}`.trim();
  try {
    const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=1`, { signal: AbortSignal.timeout(6000) });
    if (res.ok) {
      const data = await res.json();
      const item = data?.results?.[0];
      if (item?.artworkUrl100) {
        return item.artworkUrl100.replace('100x100', '600x600');
      }
    }
  } catch (_) {}
  try {
    const dzRes = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(term)}&limit=1`, { signal: AbortSignal.timeout(6000) });
    if (dzRes.ok) {
      const dzData = await dzRes.json();
      const dzItem = dzData?.data?.[0];
      const c = dzItem?.album?.cover_xl || dzItem?.album?.cover_big || dzItem?.album?.cover_medium;
      if (c) return c;
    }
  } catch (_) {}
  return '';
}

async function imageContentType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length > 6 && buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return 'image/jpeg';
}

async function cacheThumbnailToDisk(cleanId, thumbnailUrl) {
  if (!cleanId || !thumbnailUrl || !thumbnailUrl.startsWith('http')) return null;
  const destPath = path.join(THUMBNAILS_DIR, `${cleanId}.jpg`);
  if (fs.existsSync(destPath)) return destPath;
  try {
    const res = await fetch(thumbnailUrl);
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > 500) {
      await fs.promises.writeFile(destPath, buffer);
      return destPath;
    }
  } catch (e) {}
  return null;
}

async function cacheResolvedStreamToDisk(rawStreamUrl, primaryCleanId, secondaryCleanId, platform, meta = {}) {
  const metaCacheId = getMetaCacheId(meta.artist, meta.title);
  const ids = Array.from(new Set([cleanTrackId(primaryCleanId), cleanTrackId(secondaryCleanId), metaCacheId].filter(Boolean)));
  if (!ids.length || !rawStreamUrl) return;
  const mainId = ids[0];
  if (downloadingSet.has(mainId) || await findCachedFile(mainId)) return;
  downloadingSet.add(mainId);

  const isHls = rawStreamUrl.includes('.m3u8');
  const ext = isHls ? '.m4a'
            : ((rawStreamUrl.includes('mime=audio%2Fwebm') || rawStreamUrl.includes('mime=audio/webm')) ? '.webm'
            : (rawStreamUrl.includes('.mp3') ? '.mp3' : '.m4a'));
  const tempPath = path.join(CACHE_DIR, `${mainId}.temp${ext}`);
  const finalPath = path.join(CACHE_DIR, `${mainId}${ext}`);

  if (meta.thumbnail) {
    ids.forEach(id => cacheThumbnailToDisk(id, meta.thumbnail).catch(() => {}));
  }

  try {
    if (isHls) {
      const ffmpegBin = resolveBinary('ffmpeg');
      if (!ffmpegBin) throw new Error('ffmpeg unavailable for HLS cache');
      await new Promise((resolve, reject) => {
        const proc = spawn(ffmpegBin, ['-y', '-i', rawStreamUrl, '-vn', '-c:a', 'aac', '-b:a', '192k', tempPath], { windowsHide: true });
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} reject(new Error('ffmpeg hls timeout')); }, 120000);
        proc.on('close', code => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error('ffmpeg exit ' + code));
        });
        proc.on('error', err => { clearTimeout(timer); reject(err); });
      });
      const stat = await fs.promises.stat(tempPath);
      if (stat.size > 16000) {
        await fs.promises.rename(tempPath, finalPath);
        for (const id of ids) {
          if (id !== mainId) {
            const aliasPath = path.join(CACHE_DIR, `${id}${ext}`);
            if (!fs.existsSync(aliasPath)) {
              try { await fs.promises.copyFile(finalPath, aliasPath); } catch (_) {}
            }
          }
          saveTrackMetadata(id, {
            id,
            title: meta.title || '',
            artist: meta.artist || '',
            duration: meta.duration || 0,
            thumbnail: meta.thumbnail || '',
            platform: platform || 'secondary',
            sourceMeta: meta.sourceMeta || null,
            fileSize: stat.size
          });
        }
      } else {
        try { await fs.promises.unlink(tempPath); } catch (_) {}
      }
      return;
    }

    let parsed;
    try { parsed = new URL(rawStreamUrl); } catch (_) { return; }
    const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };
    if (parsed.hostname.endsWith('googlevideo.com')) {
      headers['User-Agent'] = googleVideoUserAgent(parsed);
      headers['Range'] = 'bytes=0-';
    }
    const resp = await fetch(rawStreamUrl, { headers, signal: AbortSignal.timeout(45000) });
    if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
    const arrayBuf = await resp.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length > 16000) {
      await fs.promises.writeFile(tempPath, buf);
      await fs.promises.rename(tempPath, finalPath);
      for (const id of ids) {
        if (id !== mainId) {
          const aliasPath = path.join(CACHE_DIR, `${id}${ext}`);
          if (!fs.existsSync(aliasPath)) {
            try { await fs.promises.copyFile(finalPath, aliasPath); } catch (_) {}
          }
        }
        saveTrackMetadata(id, {
          id,
          title: meta.title || '',
          artist: meta.artist || '',
          duration: meta.duration || 0,
          thumbnail: meta.thumbnail || '',
          platform: platform || 'ytmusic',
          sourceMeta: meta.sourceMeta || null,
          fileSize: buf.length
        });
      }
    }
  } catch (_) {
    try { if (fs.existsSync(tempPath)) await fs.promises.unlink(tempPath); } catch (_) {}
    const ytVid = [secondaryCleanId, primaryCleanId].find(x => /^[a-zA-Z0-9_-]{11}$/.test(String(x || '').trim()));
    if (ytVid) {
      downloadTrackToDisk('https://www.youtube.com/watch?v=' + ytVid, primaryCleanId || ytVid, platform, meta).catch(() => {});
    }
  } finally {
    downloadingSet.delete(mainId);
  }
}

async function downloadTrackToDisk(trackUrl, trackId, platform, meta = {}) {
  const strictStem = Boolean(meta && meta.strictStem);
  const callerSignal = meta && meta.signal ? meta.signal : null;
  const maxInputBytes = Number.isFinite(meta && meta.maxInputBytes) && meta.maxInputBytes > 0
    ? Math.floor(meta.maxInputBytes)
    : 0;
  const allowInsecureTls = meta && meta.allowInsecureTls === false ? false : true;
  const makeDlErr = (code, message) => {
    const err = new Error(message);
    err.code = code;
    return err;
  };
  if (strictStem && callerSignal && callerSignal.aborted) {
    throw makeDlErr('ABORTED', 'Track download aborted');
  }
  const cleanId = cleanTrackId(trackId);
  if (!networkScheduler.canRunBackgroundDownload({ explicitOptIn: Boolean(meta && meta.explicitOptIn) })) {
    if (strictStem) {
      throw makeDlErr('DOWNLOAD_SCHEDULER_DENIED', 'Background download denied by network scheduler');
    }
    return;
  }
  const existingCached = await findCachedFile(cleanId);
  if (existingCached) return strictStem ? existingCached : undefined;
  if (downloadingSet.has(cleanId)) {
    if (strictStem) {
      throw makeDlErr('DOWNLOAD_IN_PROGRESS', 'Track download already in progress');
    }
    return;
  }
  downloadingSet.add(cleanId);

  const tempBase = path.join(CACHE_DIR, `${cleanId}.temp`);
  const cleanupTempFiles = async () => {
    try {
      const files = await fs.promises.readdir(CACHE_DIR);
      for (const f of files) {
        if (f.startsWith(`${cleanId}.temp`)) {
          try { await fs.promises.unlink(path.join(CACHE_DIR, f)); } catch (_) {}
        }
      }
    } catch (_) {}
  };

  const args = [
    '--no-config',
    '--no-playlist',
    '--no-warnings',
    '-x',
    '--audio-format', 'best',
    '-o', `${tempBase}.%(ext)s`
  ];
  if (allowInsecureTls) {
    args.push('--no-check-certificates');
  }
  if (maxInputBytes > 0) {
    args.push('--max-filesize', String(maxInputBytes));
  }

  if (platform === 'youtube') {
    args.push('--extractor-args', 'youtube:player_client=android');
  }

  args.push(trackUrl);

  if (meta.thumbnail) {
    cacheThumbnailToDisk(cleanId, meta.thumbnail).catch(() => {});
  }

  let cmd;
  try {
    cmd = ytDlpCommand(args);
  } catch (e) {
    downloadingSet.delete(cleanId);
    try { logger.error('Download command error: ' + (meta.title || trackId), e); } catch (_) {}
    if (strictStem) throw makeDlErr('DOWNLOAD_COMMAND_ERROR', e && e.message ? e.message : String(e));
    return;
  }

  const schedPromise = networkScheduler.schedule({
    priority: Priority.BACKGROUND_DOWNLOAD,
    key: `bg:${cleanId}`,
    explicitOptIn: Boolean(meta && meta.explicitOptIn),
    signal: callerSignal,
    fn: (signal) => bgYtDlp(() => new Promise((done, fail) => {
      const finishErr = (err) => {
        if (strictStem) fail(err);
        else done();
      };
      if (signal && signal.aborted) {
        downloadingSet.delete(cleanId);
        return finishErr(makeDlErr('ABORTED', 'Track download aborted'));
      }
      const proc = spawn(cmd.bin, cmd.args, { windowsHide: true, shell: false });
      let aborted = false;
      let oversized = false;
      let timedOut = false;
      let settled = false;
      const killProc = () => {
        try { proc.kill('SIGKILL'); } catch (_) {}
      };
      const onAbort = () => {
        aborted = true;
        killProc();
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      let downloadTimer = null;
      if (DOWNLOAD_TIMEOUT_MS > 0) {
        downloadTimer = setTimeout(() => {
          timedOut = true;
          killProc();
        }, DOWNLOAD_TIMEOUT_MS);
        if (typeof downloadTimer.unref === 'function') downloadTimer.unref();
      }
      let sizeCheckTimer = null;
      if (maxInputBytes > 0) {
        sizeCheckTimer = setInterval(async () => {
          if (oversized || settled) return;
          try {
            const files = await fs.promises.readdir(CACHE_DIR);
            let total = 0;
            for (const f of files) {
              if (!f.startsWith(`${cleanId}.temp`)) continue;
              const st = await fs.promises.stat(path.join(CACHE_DIR, f));
              total += st.size;
              if (st.size > maxInputBytes || total > maxInputBytes) {
                oversized = true;
                killProc();
                return;
              }
            }
          } catch (_) {}
        }, 500);
        if (typeof sizeCheckTimer.unref === 'function') sizeCheckTimer.unref();
      }
      const cleanupTimers = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (downloadTimer) clearTimeout(downloadTimer);
        if (sizeCheckTimer) clearInterval(sizeCheckTimer);
      };
      let downloadStderr = '';
      if (proc.stdout) proc.stdout.resume();
      if (proc.stderr) proc.stderr.on('data', (d) => { downloadStderr += d.toString(); });
      proc.on('close', async (code) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        downloadingSet.delete(cleanId);
        if (aborted || (signal && signal.aborted)) {
          await cleanupTempFiles();
          return finishErr(makeDlErr('ABORTED', 'Track download aborted'));
        }
        if (oversized) {
          await cleanupTempFiles();
          return finishErr(makeDlErr('INPUT_TOO_LARGE', `Downloaded audio exceeds maxInputBytes (${maxInputBytes})`));
        }
        if (timedOut) {
          await cleanupTempFiles();
          return finishErr(makeDlErr('DOWNLOAD_TIMEOUT', 'Track download timed out'));
        }
        if (code !== 0 && downloadStderr) console.error('download failed:', downloadStderr.slice(0, 500));
        if (code === 0) {
          try {
            const files = await fs.promises.readdir(CACHE_DIR);
            const tempFile = files.map(f => path.join(CACHE_DIR, f)).find(f => f.startsWith(tempBase + '.') && !f.endsWith('.part'));
            if (tempFile) {
              const stat = await fs.promises.stat(tempFile);
              if (maxInputBytes > 0 && stat.size > maxInputBytes) {
                try { await fs.promises.unlink(tempFile); } catch (_) {}
                return finishErr(makeDlErr('INPUT_TOO_LARGE', `Downloaded audio exceeds maxInputBytes (${maxInputBytes})`));
              }
              if (stat.size > 60000) {
                const ext = path.extname(tempFile);
                const outputPath = path.join(CACHE_DIR, `${cleanId}${ext}`);
                await fs.promises.rename(tempFile, outputPath);
                networkDiagnostics.addBytes('backgroundDownload', stat.size);
                const metaPayload = {
                  id: trackId,
                  title: meta.title || '',
                  artist: meta.artist || '',
                  duration: meta.duration || 0,
                  thumbnail: meta.thumbnail || '',
                  platform: platform || 'youtube',
                  fileSize: stat.size
                };
                saveTrackMetadata(cleanId, metaPayload);
                const metaCacheId = getMetaCacheId(meta.artist, meta.title);
                if (metaCacheId && metaCacheId !== cleanId) {
                  const aliasPath = path.join(CACHE_DIR, `${metaCacheId}${ext}`);
                  if (!fs.existsSync(aliasPath)) {
                    try { await fs.promises.copyFile(outputPath, aliasPath); } catch (_) {}
                  }
                  saveTrackMetadata(metaCacheId, { ...metaPayload, id: metaCacheId });
                }
                if (meta.title && cleanId) {
                  try {
                    const trackSourceStore = require('./track-source-store');
                    if (!trackSourceStore.getSavedTrackSource(meta.artist || '', meta.title)) {
                      trackSourceStore.saveTrackSource(meta.artist || 'unknown artist', meta.title, {
                        provider: platform || 'youtube',
                        sourceId: cleanId,
                        canonicalUrl: trackUrl || '',
                        sourceMeta: { title: meta.title || '', artist: meta.artist || '', thumbnail: meta.thumbnail || '' },
                        selection: 'auto'
                      }).catch(() => {});
                    }
                  } catch (_) {}
                }
                return done(strictStem ? outputPath : undefined);
              } else {
                try { await fs.promises.unlink(tempFile); } catch (e) {}
                if (strictStem) return finishErr(makeDlErr('DOWNLOAD_EMPTY', 'Downloaded audio file is too small'));
              }
            } else if (strictStem) {
              return finishErr(makeDlErr('DOWNLOAD_FAILED', 'Downloader exited cleanly without creating an audio file'));
            }
          } catch (e) {
            if (strictStem) return finishErr(e);
          }
        } else {
          try { logger.error('Download failure: ' + (meta.title || trackId) + ' (exit code ' + code + ')'); } catch (_) {}
          await cleanupTempFiles();
          if (strictStem) {
            return finishErr(makeDlErr('DOWNLOAD_FAILED', `Downloader exited with code ${code}`));
          }
        }
        done();
      });
      proc.on('error', async (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        downloadingSet.delete(cleanId);
        await cleanupTempFiles();
        try { logger.error('Download spawn error: ' + (meta.title || trackId), err); } catch (_) {}
        finishErr(err);
      });
    }))
  });
  return schedPromise.catch((err) => {
    downloadingSet.delete(cleanId);
    if (strictStem) {
      if (callerSignal && callerSignal.aborted) {
        throw makeDlErr('ABORTED', 'Track download aborted');
      }
      throw err;
    }
  });
}

async function prefetchTrack(trackUrl, trackId, platform) {
  trackUrl = normalizeSoundCloudUrl(trackUrl);
  let cleanId = cleanTrackId(trackId);
  if (!cleanId && trackUrl && trackUrl.includes('v=')) {
    cleanId = cleanTrackId(trackUrl.split('v=')[1].split('&')[0]);
  }
  const quality = 'medium';
  const cacheKey = (cleanId || trackUrl).toLowerCase() + '_' + quality;
  if (!cacheKey || prefetchingSet.size > 2) return;
  if (streamUrlCache.has(cacheKey) || prefetchingSet.has(cacheKey) || streamInfoInflight.has(cacheKey)) return;
  prefetchingSet.add(cacheKey);
  try {
    let streamUrl = null;
    if (platform === 'soundcloud' || (trackUrl && trackUrl.includes('soundcloud.com'))) {
      streamUrl = await fetchDirectSoundCloudStreamServer(trackUrl || cleanId, '');
    } else if (cleanId && /^[a-zA-Z0-9_-]{11}$/.test(cleanId)) {
      streamUrl = await fetchDirectYoutubeStreamServer(cleanId, quality);
    }
    if (streamUrl) {
      const isHls = streamUrl.includes('.m3u8');
      const data = {
        success: true,
        isLocal: false,
        streamUrl,
        isHls,
        proxyUrl: `http://127.0.0.1:${getActiveServerPort()}/api/audio-proxy?url=${encodeURIComponent(streamUrl)}&token=${encodeURIComponent(SERVER_TOKEN)}`
      };
      cacheSet(streamUrlCache, cacheKey, { timestamp: Date.now(), data });
      if (cleanId) cacheSet(streamUrlCache, cleanId + '_' + quality, { timestamp: Date.now(), data });
    }
  } catch (_) {
  } finally {
    prefetchingSet.delete(cacheKey);
  }
}

const YTM_SONGS_PARAMS = 'EgWKAQIIAWoMEA4QChADEAQQCRAF';
const YTM_VIDEOS_PARAMS = 'EgWKAQIQAWoMEAUQEBAEEBUQChAR';
const YTM_CLIENT_VERSION = '1.20250101.01.00';
let ytmFailUntil = 0;
let ytmFailCount = 0;

async function ytmSearchRequest(query, params = YTM_SONGS_PARAMS) {
  const reqBody = {
    context: { client: { clientName: 'WEB_REMIX', clientVersion: YTM_CLIENT_VERSION, hl: 'en', gl: 'US' } },
    query
  };
  if (params) reqBody.params = params;
  const body = JSON.stringify(reqBody);

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'music.youtube.com',
      path: '/youtubei/v1/search?prettyPrint=false',
      method: 'POST',
      agent: keepAliveHttpsAgent,
      family: 4,
      timeout: 7000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Origin': 'https://music.youtube.com',
        'Referer': 'https://music.youtube.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
      }
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        try { logger.log('warn', `ytmusic search status ${res.statusCode}`); } catch (_) {}
        res.resume();
        return reject(new Error(`ytmusic status ${res.statusCode}`));
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          try { logger.log('warn', `ytmusic search parse error: ${err.message}`); } catch (_) {}
          reject(err);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      const timeoutErr = new Error('The operation was aborted due to timeout');
      try { logger.log('warn', `ytmusic search error: ${timeoutErr.message}`); } catch (_) {}
      reject(timeoutErr);
    });
    req.on('error', (err) => {
      try { logger.log('warn', `ytmusic search error: ${err.message}`); } catch (_) {}
      reject(err);
    });
    req.write(body);
    req.end();
  });
}

function parseYtmDuration(text) {
  if (!text || !/^\d+(:\d{1,2}){1,2}$/.test(text.trim())) return 0;
  return text.trim().split(':').map(Number).reduce((acc, n) => acc * 60 + n, 0);
}

function parseYtmSongs(json) {
  const out = [];
  const tabs = (json && json.contents && json.contents.tabbedSearchResultsRenderer && json.contents.tabbedSearchResultsRenderer.tabs) || [];
  const sections = (tabs[0] && tabs[0].tabRenderer && tabs[0].tabRenderer.content && tabs[0].tabRenderer.content.sectionListRenderer && tabs[0].tabRenderer.content.sectionListRenderer.contents) || [];
  for (const section of sections) {
    const items = [];
    if (section && section.musicShelfRenderer && Array.isArray(section.musicShelfRenderer.contents)) {
      items.push(...section.musicShelfRenderer.contents);
    }
    if (section && section.itemSectionRenderer && Array.isArray(section.itemSectionRenderer.contents)) {
      items.push(...section.itemSectionRenderer.contents);
    }
    if (section && section.musicCardShelfRenderer && Array.isArray(section.musicCardShelfRenderer.contents)) {
      items.push(...section.musicCardShelfRenderer.contents);
    }
    for (const wrap of items) {
      const r = wrap && wrap.musicResponsiveListItemRenderer;
      if (!r) continue;
      const cols = r.flexColumns || [];
      const runsOf = (i) => (cols[i] && cols[i].musicResponsiveListItemFlexColumnRenderer && cols[i].musicResponsiveListItemFlexColumnRenderer.text && cols[i].musicResponsiveListItemFlexColumnRenderer.text.runs) || [];
      const overlay = r.overlay && r.overlay.musicItemThumbnailOverlayRenderer && r.overlay.musicItemThumbnailOverlayRenderer.content && r.overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer;
      const videoId = (r.playlistItemData && r.playlistItemData.videoId) || (overlay && overlay.playNavigationEndpoint && overlay.playNavigationEndpoint.watchEndpoint && overlay.playNavigationEndpoint.watchEndpoint.videoId);
      if (!videoId || !/^[\w-]{11}$/.test(videoId)) continue;

      const title = runsOf(0).map((x) => x.text).join('').trim();
      const segments = [];
      let cur = [];
      for (const run of runsOf(1)) {
        if (run.text === ' • ') { segments.push(cur.join('').trim()); cur = []; } else cur.push(run.text);
      }
      segments.push(cur.join('').trim());
      const clean = segments.filter((s) => s && !/^(song|video)$/i.test(s));
      let duration = 0;
      if (clean.length && parseYtmDuration(clean[clean.length - 1])) duration = parseYtmDuration(clean.pop());
      const artist = (clean[0] || '').replace(/\s*-\s*Topic$/i, '').trim();
      const album = clean[1] || '';

      const thumbs = (r.thumbnail && r.thumbnail.musicThumbnailRenderer && r.thumbnail.musicThumbnailRenderer.thumbnail && r.thumbnail.musicThumbnailRenderer.thumbnail.thumbnails) || [];
      let thumbnail = thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      thumbnail = thumbnail.replace(/=w\d+-h\d+[^&]*$/, '=w544-h544');

      const isExplicit = Boolean(
        (r.badges && r.badges.some((b) => {
          const badge = b.musicInlineBadgeRenderer;
          return badge && (
            badge.icon?.iconType === 'MUSIC_EXPLICIT_BADGE' ||
            /explicit|нецензурн|18\+/i.test(badge.accessibilityData?.accessibilityData?.label || '')
          );
        })) ||
        isTextExplicit(title) ||
        isTextExplicit(album)
      );

      if (!title || (duration && duration < 30)) continue;
      out.push({ id: videoId, title, artist: artist || 'Unknown Artist', album, duration, thumbnail, isExplicit });
    }
  }
  return out;
}

async function searchYtmTracks(query, limit = 16) {
  const cacheKey = `ytm_vibe:${limit}:${String(query || '').trim().toLowerCase()}`;
  if (searchCache.has(cacheKey)) {
    return searchCache.get(cacheKey);
  }
  try {
    const json = await ytmSearchRequest(query);
    const songs = parseYtmSongs(json).slice(0, limit);
    const tracks = songs.map(s => {
      ytArtistCache.set(s.id, s.artist);
      return {
        id: s.id,
        title: s.title,
        artist: s.artist,
        duration: s.duration || 180,
        thumbnail: s.thumbnail || `https://i.ytimg.com/vi/${s.id}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${s.id}`,
        platform: 'youtube',
        isExplicit: !!s.isExplicit
      };
    });
    if (tracks.length > 0) {
      searchCache.set(cacheKey, tracks);
      setTimeout(() => { searchCache.delete(cacheKey); }, 300000);
    }
    return tracks;
  } catch (e) {
    try {
      const dy = await directYoutubeSearch(query, true);
      return (dy || []).slice(0, limit).map(t => ({
        ...t,
        platform: 'youtube'
      }));
    } catch (_) {
      return [];
    }
  }
}

function cleanTitleForMatching(t) {
  return (t || '')
    .toLowerCase()
    .replace(/\s*[\(\[][^\)\]]*(?:official|audio|video|lyrics|клип|трек|prod|feat|ft|slowed|reverb|remix)[^\)\]]*[\)\]]/gi, '')
    .replace(/[\(\)\[\]\{\}\-–—_\/\\\"\'ᐸ><,.:;!?]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fetchDeezerExplicitTitles(query) {
  return new Promise((resolve) => {
    const cleanQ = (query || '').replace(/\s*(official|audio|video|lyrics|клип|трек|slowed|reverb)\b/gi, '').trim();
    if (!cleanQ) return resolve([]);
    const url = `https://api.deezer.com/search?q=${encodeURIComponent(cleanQ)}&limit=50`;
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 4000 }, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const json = JSON.parse(d);
          const list = [];
          if (json && Array.isArray(json.data)) {
            for (const t of json.data) {
              if (t && (t.explicit_lyrics || t.explicit_content_lyrics === 1 || t.explicit_content_lyrics)) {
                list.push({
                  title: t.title || '',
                  clean: cleanTitleForMatching(t.title),
                  artist: (t.artist && t.artist.name) || ''
                });
              }
            }
          }
          resolve(list);
        } catch (_) {
          resolve([]);
        }
      });
    }).on('error', () => resolve([]));
  });
}

async function fetchSoundCloudSearch(query, limit = 20) {
  try {
    let cid = await refreshSoundCloudClientId(false);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const sr = await fetch(`https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&limit=${limit}&client_id=${cid}`, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });
        if (sr.status === 401 || sr.status === 403) {
          cid = await refreshServerScClientId();
          continue;
        }
        if (sr.ok) {
          const sj = await sr.json();
          const col = (sj && Array.isArray(sj.collection)) ? sj.collection : [];
          const tracks = col.filter(t => t && t.id && t.title).map(t => {
            const rawThumb = t.artwork_url || (t.user && t.user.avatar_url) || '';
            const thumbnail = rawThumb ? rawThumb.replace('-large', '-t500x500') : '';
            return {
              id: String(t.id),
              title: t.title || 'untitled',
              artist: (t.user && (t.user.username || t.user.name)) || (t.publisher_metadata && t.publisher_metadata.artist) || 'unknown artist',
              duration: Math.round((t.duration || t.full_duration || 0) / 1000),
              thumbnail: thumbnail || rawThumb,
              url: normalizeSoundCloudUrl(t.permalink_url || ''),
              platform: 'soundcloud',
              isCached: false
            };
          });
          if (tracks.length > 0) return tracks;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return [];
}

async function ytmusicSearch(query) {
  try {
    const json = await ytmSearchRequest(query);
    const songs = parseYtmSongs(json);
    if (songs && songs.length > 0) {
      return songs.map(s => {
        const artist = stripYoutubeTopic(s.artist);
        ytArtistCache.set(s.id, artist);
        return {
          id: s.id,
          title: s.title,
          artist: stripYoutubeTopic(artist),
          album: s.album,
          duration: s.duration || 180,
          thumbnail: s.thumbnail || `https://i.ytimg.com/vi/${s.id}/hqdefault.jpg`,
          url: `https://www.youtube.com/watch?v=${s.id}`,
          platform: 'youtube',
          isExplicit: !!s.isExplicit
        };
      });
    }
  } catch (_) {}
  return [];
}

async function handleSearch(req, res, query, platform = 'ytmusic', limit = 12, offset = 0) {
  limit = Math.max(1, parseInt(limit, 10) || 12);
  offset = Math.max(0, parseInt(offset, 10) || 0);
  const qStr = String(query || '').trim();
  if (!qStr) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, tracks: [], hasMore: false }));
  }

  const poolCacheKey = `pool:${platform}:${qStr.toLowerCase()}`;
  let pool = searchCache.get(poolCacheKey);

  if (offset === 0 && (!pool || !Array.isArray(pool))) {
    if (platform === 'soundcloud') {
      pool = (await fetchSoundCloudSearch(qStr, 40).catch(() => [])) || [];
      searchCache.set(poolCacheKey, pool);
      setTimeout(() => { searchCache.delete(poolCacheKey); }, 300000);
      const sliced = pool.slice(0, limit);
      await Promise.all(sliced.map(async t => {
        if (t.isCached === undefined && t.id) {
          t.isCached = !!(await findCachedFile(t.id));
        }
      }));
      if (sliced[0] && sliced[0].url) {
        prefetchTrack(sliced[0].url, sliced[0].id, sliced[0].platform || 'soundcloud').catch(() => {});
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        tracks: sliced,
        hasMore: limit < pool.length
      }));
    }

    if (platform === 'youtube') {
      pool = (await directYoutubeSearch(qStr, false, 40).catch(() => [])) || [];
      searchCache.set(poolCacheKey, pool);
      setTimeout(() => { searchCache.delete(poolCacheKey); }, 300000);
      const sliced = pool.slice(0, limit);
      await Promise.all(sliced.map(async t => {
        if (t.isCached === undefined && t.id) {
          t.isCached = !!(await findCachedFile(t.id));
        }
      }));
      if (sliced[0] && sliced[0].url) {
        prefetchTrack(sliced[0].url, sliced[0].id, sliced[0].platform || 'youtube').catch(() => {});
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        tracks: sliced,
        hasMore: limit < pool.length
      }));
    }

    if (platform === 'ytmusic') {
      const ytmTracks = (await ytmusicSearch(qStr).catch(() => [])) || [];
      if (ytmTracks.length > 0) {
        pool = [...ytmTracks];
      } else {
        pool = (await directYoutubeSearch(qStr, false, 40).catch(() => [])) || [];
      }
      searchCache.set(poolCacheKey, pool);
      setTimeout(() => { searchCache.delete(poolCacheKey); }, 300000);
      const sliced = pool.slice(0, limit);
      await Promise.all(sliced.map(async t => {
        if (t.isCached === undefined && t.id) {
          t.isCached = !!(await findCachedFile(t.id));
        }
      }));
      if (sliced[0] && sliced[0].url) {
        prefetchTrack(sliced[0].url, sliced[0].id, sliced[0].platform || 'youtube').catch(() => {});
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        tracks: sliced,
        hasMore: limit < pool.length
      }));
    }
  }

  if (!pool || !Array.isArray(pool)) {
    if (platform === 'soundcloud') {
      pool = (await fetchSoundCloudSearch(qStr, 40).catch(() => [])) || [];
    } else if (platform === 'youtube') {
      pool = (await directYoutubeSearch(qStr, false, 40).catch(() => [])) || [];
    } else {
      const ytmTracks = (await ytmusicSearch(qStr).catch(() => [])) || [];
      if (ytmTracks.length > 0) {
        pool = [...ytmTracks];
      } else {
        pool = (await directYoutubeSearch(qStr, false, 40).catch(() => [])) || [];
      }
    }
    searchCache.set(poolCacheKey, pool);
    setTimeout(() => { searchCache.delete(poolCacheKey); }, 300000);
  }

  const sliced = pool.slice(offset, offset + limit);
  await Promise.all(sliced.map(async t => {
    if (t.isCached === undefined && t.id) {
      t.isCached = !!(await findCachedFile(t.id));
    }
  }));

  if (offset === 0 && sliced[0] && sliced[0].url) {
    prefetchTrack(sliced[0].url, sliced[0].id, sliced[0].platform || 'youtube').catch(() => {});
  }

  const result = {
    success: true,
    tracks: sliced,
    hasMore: (offset + limit) < pool.length
  };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify(result));
}

async function handleVibeRecommendations(req, res, payload) {
  const historyTracks = Array.isArray(payload?.history) ? payload.history : [];
  const favoriteTracks = Array.isArray(payload?.favorites) ? payload.favorites : [];
  const platform = 'youtube';
  const limit = Math.max(4, Math.min(parseInt(payload?.limit || '10', 10) || 10, 16));
  const clientProfile = payload?.clientProfile || null;
  const extra = {
    seeds: payload?.seeds,
    avoid: payload?.avoid,
    refresh: payload?.refresh
  };

  try {
    const result = await recommendVibeTracks(historyTracks, favoriteTracks, platform, limit, clientProfile, extra);
    if (result && Array.isArray(result.tracks)) {
      result.tracks.forEach(c => {
        if (c && (c.platform === 'youtube' || !c.platform)) {
          c.artist = stripYoutubeTopic(c.artist);
        }
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, ...result }));
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: error.message }));
  }
}

let serverTrendingCacheMap = new Map();

function fetchItunesFeed(feedPath = 'topsongs', limit = 30, country = 'us') {
  return new Promise((resolve) => {
    const safeCountry = String(country || 'us').toLowerCase().replace(/[^a-z]/g, '') || 'us';
    const req = https.get(`https://itunes.apple.com/${safeCountry}/rss/${feedPath}/limit=${limit}/json`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': 'application/json' },
      timeout: 7000
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          const entries = Array.isArray(json?.feed?.entry) ? json.feed.entry : [];
          const tracks = entries.map((e, idx) => {
            const imgs = Array.isArray(e['im:image']) ? e['im:image'] : [];
            const rawImg = imgs.length ? (imgs[imgs.length - 1].label || '') : '';
            const hiImg = rawImg.replace(new RegExp('\\/\\d+x\\d+bb\\.', 'i'), '/600x600bb.');
            const idAttr = e?.id?.attributes?.['im:id'] || String(idx);
            return {
              id: 'it-' + idAttr,
              title: e?.['im:name']?.label || 'Untitled',
              artist: e?.['im:artist']?.label || 'Unknown artist',
              thumbnail: hiImg,
              cover: hiImg,
              duration: 0,
              platform: 'ytmusic',
              url: ''
            };
          }).filter(t => t.title && t.title !== 'Untitled');
          resolve(tracks);
        } catch (_) { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

function fetchItunesTopSongs(limit = 30, country = 'us') {
  return fetchItunesFeed('topsongs', limit, country);
}


async function checkNetConnectivity() {
  const tryReq = (urlStr) => new Promise((resolve) => {
    try {
      const parsed = new URL(urlStr);
      const mod = parsed.protocol === 'http:' ? http : https;
      const req = mod.request(parsed, {
        method: 'HEAD',
        timeout: 3500,
        family: 4,
        headers: { 'User-Agent': 'Eclipse' }
      }, (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 400);
      });
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.on('error', () => {
        resolve(false);
      });
      req.end();
    } catch (_) {
      resolve(false);
    }
  });

  const googleOk = await tryReq('https://www.google.com/generate_204');
  if (googleOk) return true;
  const cfOk = await tryReq('https://1.1.1.1');
  return Boolean(cfOk);
}

let YT_PROFILE_CACHE_FILE = path.join(DATA_DIR, 'yt_profile.json');

async function fetchYoutubeAccountProfileFromCookies() {
  try {
    if (!hasYtLoginCookies()) return null;
    const origins = ['https://www.youtube.com', 'https://music.youtube.com'];
    for (const origin of origins) {
      const authHeaders = getYtAuthHeaders(origin);
      if (!authHeaders) continue;
      const clientName = origin.includes('music.') ? 'WEB_REMIX' : 'WEB';
      const clientVersion = origin.includes('music.') ? '1.20250101.01.00' : '2.20250101.00.00';
      const resp = await fetch(`${origin}/youtubei/v1/account/account_menu?prettyPrint=false`, {
        method: 'POST',
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Referer': `${origin}/`,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }, authHeaders),
        body: JSON.stringify({
          context: {
            client: { clientName, clientVersion, hl: 'en', gl: 'US' }
          }
        }),
        signal: AbortSignal.timeout(6000)
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      let header = null;
      const walk = (node) => {
        if (!node || typeof node !== 'object' || header) return;
        if (node.activeAccountHeaderRenderer) {
          header = node.activeAccountHeaderRenderer;
          return;
        }
        for (const k of Object.keys(node)) walk(node[k]);
      };
      walk(data);
      if (header) {
        const name = header.accountName?.simpleText || (header.accountName?.runs && header.accountName.runs[0]?.text) || '';
        const handle = (header.channelHandle?.runs && header.channelHandle.runs[0]?.text) || header.email?.simpleText || '';
        const thumbs = header.accountPhoto?.thumbnails;
        const avatar = Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1].url : '';
        if (name || handle || avatar) {
          const profile = { name, handle, avatar, avatarUrl: avatar };
          try {
            fs.mkdirSync(path.dirname(YT_PROFILE_CACHE_FILE), { recursive: true });
            fs.writeFileSync(YT_PROFILE_CACHE_FILE, JSON.stringify(profile), 'utf8');
          } catch (_) {}
          return profile;
        }
      }
    }
  } catch (_) {}
  try {
    if (fs.existsSync(YT_PROFILE_CACHE_FILE)) {
      const cached = JSON.parse(fs.readFileSync(YT_PROFILE_CACHE_FILE, 'utf8'));
      if (cached && (cached.name || cached.handle || cached.avatar)) return cached;
    }
  } catch (_) {}
  return null;
}

const serverCountryChartCache = new Map();

const LASTFM_COUNTRY_NAMES = {
  ua: 'Ukraine',
  ru: 'Russian Federation',
  us: 'United States',
  gb: 'United Kingdom',
  de: 'Germany',
  fr: 'France',
  pl: 'Poland',
  kz: 'Kazakhstan',
  jp: 'Japan',
  kr: 'Korea, Republic of',
  br: 'Brazil',
  es: 'Spain',
  it: 'Italy',
  tr: 'Turkey'
};

const YANDEX_API = 'https://api.music.yandex.net';
const YANDEX_HEADERS = {
  'User-Agent': 'Yandex-Music-API',
  'X-Yandex-Music-Client': 'YandexMusicAndroid/24023231',
  'Accept': 'application/json'
};

function yandexCoverUrl(uri, size = '400x400') {
  if (!uri || typeof uri !== 'string') return '';
  const value = uri.replace('%%', size);
  return /^https?:\/\//i.test(value) ? value : 'https://' + value;
}

function normalizeYandexTrack(t, fallbackAlbum = '') {
  if (!t || !t.title) return null;
  let title = String(t.title).trim();
  const version = typeof t.version === 'string' ? t.version.trim() : '';
  if (version && !title.toLowerCase().includes(version.toLowerCase())) title += ` (${version})`;
  const names = Array.isArray(t.artists) ? t.artists.map(a => a && a.name).filter(Boolean) : [];
  const artist = names.join(', ') || (typeof t.artist === 'string' ? t.artist : '');
  const album = Array.isArray(t.albums) && t.albums[0] ? t.albums[0] : null;
  const cover = yandexCoverUrl(t.ogImage || t.coverUri || (album && album.coverUri) || (typeof t.cover === 'string' ? t.cover : '')) || t.thumbnail || t.image || '';
  const duration = t.durationMs ? Math.round(t.durationMs / 1000) : (t.duration ? Math.round(t.duration) : 0);
  return { title, artist, album: (album && album.title) || fallbackAlbum, duration, cover, thumbnail: cover, image: cover };
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function formatListeners(num) {
  const n = Math.max(0, Math.round(Number(num) || 0));
  if (n >= 1000000) {
    const m = (n / 1000000).toFixed(1).replace(/\.0$/, '');
    return `${m}M`;
  }
  if (n >= 1000) {
    const k = Math.round(n / 1000);
    return `${k}K`;
  }
  return String(n);
}

function getDeterministicListeners(track, chartIndex, totalTracks = 30) {
  if (track && track.rank && Number(track.rank) > 50000) {
    return Math.round(Number(track.rank));
  }
  const key = `${track?.id || ''}:${track?.title || ''}:${track?.artist || ''}:${chartIndex}`;
  let hash = 0;
  for (let j = 0; j < key.length; j++) {
    hash = ((hash << 5) - hash + key.charCodeAt(j)) | 0;
  }
  const variance = (Math.abs(hash) % 160000) - 80000;
  const progress = chartIndex / Math.max(1, totalTracks - 1);
  const base = 3200000 - progress * (3200000 - 180000);
  return Math.max(180000, Math.min(3200000, Math.round(base + variance)));
}

function dedupeTrendingTracks(tracks) {
  const seen = new Set();
  const out = [];
  for (const t of tracks) {
    if (!t || !t.title || t.title === 'Untitled' || t.title === 'untitled') continue;
    const key = (String(t.title).trim() + ' ' + String(t.artist).trim()).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

async function fetchDeezerChart(limit = 24) {
  try {
    const dzChart = await httpGetJson(`https://api.deezer.com/chart/0/tracks?limit=${limit}`, 5000);
    const entries = Array.isArray(dzChart?.data) ? dzChart.data : [];
    return entries.map(item => {
      const cover = item.album?.cover_xl || item.album?.cover_big || item.album?.cover_medium || '';
      return {
        id: item.id ? `dz-${item.id}` : '',
        title: item.title || 'Untitled',
        artist: item.artist?.name || 'Unknown artist',
        thumbnail: cover,
        cover: cover,
        duration: Number(item.duration) || 0,
        platform: 'ytmusic',
        url: '',
        rank: item.rank
      };
    }).filter(t => t.title && (t.id || t.artist));
  } catch (_) {
    return [];
  }
}

async function fetchYtmCountryChart(country) {
  const cc = String(country || 'us').toUpperCase();
  const gl = cc === 'GLOBAL' ? 'ZZ' : cc;
  try {
    const chartsData = await ytmCharts.getCharts(gl);
    let tracks = Array.isArray(chartsData?.tracks) ? chartsData.tracks : [];
    const playlists = Array.isArray(chartsData?.playlists) ? chartsData.playlists : [];
    if (playlists.length > 0) {
      const preferred = playlists.find(p => /top\s*(?:100\s*)?songs|top\s*songs/i.test(p.title || ''))
        || playlists.find(p => /trending/i.test(p.title || ''))
        || playlists[0];
      if (preferred && preferred.id) {
        const plData = await ytmCharts.getChartPlaylistTracks(preferred.id, gl).catch(() => null);
        if (plData && Array.isArray(plData.tracks) && plData.tracks.length > 0) {
          tracks = [...plData.tracks, ...tracks];
        }
      }
    }
    return dedupeTrendingTracks(tracks);
  } catch (_) {
    return [];
  }
}

async function resolveChartTrackPairs(pairs) {
  const cleanPairs = (Array.isArray(pairs) ? pairs : []).slice(0, 28);
  const resolved = await Promise.all(cleanPairs.map(async (p, i) => {
    const q = `${p.artist} - ${p.title}`.trim();
    const hits = await ytmusicSearch(q).catch(() => []);
    const hit = hits && hits[0];
    if (!hit || !hit.thumbnail) return null;
    const est = Math.max(200000, 3400000 - i * 45000);
    return {
      id: hit.id,
      title: p.title || hit.title,
      artist: p.artist || hit.artist,
      duration: hit.duration || 180,
      thumbnail: hit.thumbnail,
      cover: hit.thumbnail,
      searchQuery: q,
      url: hit.url || `https://www.youtube.com/watch?v=${hit.id}`,
      platform: 'ytmusic',
      listeners: est,
      listenersText: formatListeners(est),
      isExplicit: !!hit.isExplicit
    };
  }));
  return dedupeTrendingTracks(resolved.filter(Boolean));
}

async function fetchKworbChart(chartPath) {
  try {
    const fetched = await fetchHtmlWithRedirects(`https://kworb.net${chartPath}`, 3, 4500).catch(() => null);
    const html = fetched?.body || '';
    if (!html) return [];
    const matches = [
      ...html.matchAll(/<td class="text mp"><div>([\s\S]*?)<\/div><\/td>/gi),
      ...html.matchAll(/<td class="mp text"><div>([\s\S]*?)<\/div><\/td>/gi)
    ];
    const pairs = [];
    for (const m of matches) {
      const raw = decodeHtmlEntities(String(m[1] || '').replace(/<[^>]+>/g, '')).trim();
      const idx = raw.indexOf(' - ');
      if (idx <= 0) continue;
      const artist = raw.slice(0, idx).trim();
      const title = raw.slice(idx + 3).trim();
      if (artist && title) pairs.push({ artist, title });
      if (pairs.length >= 28) break;
    }
    if (!pairs.length) return [];
    return await resolveChartTrackPairs(pairs);
  } catch (_) {
    return [];
  }
}

async function fetchLastFmCountryChart(country) {
  const lfmCountry = LASTFM_COUNTRY_NAMES[country];
  const apiKey = getConfiguredLastFmApiKey();
  if (!lfmCountry || !apiKey) return [];
  try {
    const urlStr = `https://ws.audioscrobbler.com/2.0/?method=geo.gettoptracks&country=${encodeURIComponent(lfmCountry)}&api_key=${encodeURIComponent(apiKey)}&format=json&limit=28`;
    const data = await httpGetJson(urlStr, 4000).catch(() => null);
    const list = Array.isArray(data?.tracks?.track) ? data.tracks.track : [];
    const pairs = list
      .filter(t => t && t.name && t.artist?.name)
      .map(t => ({ artist: String(t.artist.name).trim(), title: String(t.name).trim() }));
    if (!pairs.length) return [];
    return await resolveChartTrackPairs(pairs);
  } catch (_) {
    return [];
  }
}

async function fetchYandexRussiaChart() {
  const tracks = [];
  const pushYandexList = (items) => {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const rawT = it?.track || it?.data?.track || (it?.title ? it : null);
      if (!rawT) continue;
      const norm = normalizeYandexTrack(rawT);
      if (!norm || !norm.title) continue;
      const est = Math.max(200000, 3400000 - tracks.length * 45000);
      tracks.push({
        id: 'ym_' + (rawT.id || tracks.length),
        title: norm.title,
        artist: norm.artist || 'Unknown artist',
        album: norm.album || '',
        duration: norm.duration || 180,
        thumbnail: norm.cover || norm.thumbnail || '',
        cover: norm.cover || norm.thumbnail || '',
        searchQuery: `${norm.artist || ''} - ${norm.title}`.trim(),
        platform: 'ytmusic',
        listeners: est,
        listenersText: formatListeners(est)
      });
    }
  };

  try {
    const [plData, chartData] = await Promise.all([
      httpGetJson(`${YANDEX_API}/users/yamusic-top/playlists/1076`, 4000, YANDEX_HEADERS).catch(() => null),
      httpGetJson(`${YANDEX_API}/landing3/chart`, 4000, YANDEX_HEADERS).catch(() => null)
    ]);
    if (Array.isArray(plData?.result?.tracks) && plData.result.tracks.length > 0) {
      pushYandexList(plData.result.tracks);
    } else if (Array.isArray(chartData?.result?.chart?.tracks) && chartData.result.chart.tracks.length > 0) {
      pushYandexList(chartData.result.chart.tracks);
    }
    if (tracks.length >= 10) return dedupeTrendingTracks(tracks);
  } catch (_) {}

  const kwTracks = await fetchKworbChart('/charts/apple_s/ru.html').catch(() => []);
  if (kwTracks && kwTracks.length >= 8) {
    return kwTracks;
  }

  const lfmRu = await fetchLastFmCountryChart('ru').catch(() => []);
  if (lfmRu && lfmRu.length > 0) {
    return lfmRu;
  }

  return dedupeTrendingTracks(tracks);
}

async function handleTopChart(req, res) {
  const parsedUrl = url.parse(req.url, true);
  const country = String(parsedUrl.query.country || 'ua').toLowerCase().replace(/[^a-z]/g, '') || 'ua';
  const cached = serverCountryChartCache.get(country);
  if (cached && Array.isArray(cached.tracks) && cached.tracks.length > 0 && Date.now() - cached.ts < 30 * 60 * 1000) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, country, tracks: cached.tracks }));
  }

  const loadJob = async () => {
    let tracks = [];
    if (country === 'ru') {
      tracks = await fetchYandexRussiaChart().catch(() => []);
    } else if (country === 'global') {
      tracks = await fetchYtmCountryChart('global').catch(() => []);
      if (!tracks || tracks.length < 8) {
        const dzTracks = await fetchDeezerChart(40).catch(() => []);
        if (dzTracks && dzTracks.length > 0) tracks = dedupeTrendingTracks([...(tracks || []), ...dzTracks]);
      }
    } else {
      const [ytmTracks, itTracks] = await Promise.all([
        fetchYtmCountryChart(country).catch(() => []),
        fetchItunesTopSongs(40, country).catch(() => [])
      ]);
      tracks = (ytmTracks && ytmTracks.length >= 8)
        ? ytmTracks
        : dedupeTrendingTracks([...(ytmTracks || []), ...(itTracks || [])]);
      if (!tracks || tracks.length < 6) {
        const lfmTracks = await fetchLastFmCountryChart(country).catch(() => []);
        if (lfmTracks && lfmTracks.length > 0) {
          tracks = dedupeTrendingTracks([...(tracks || []), ...lfmTracks]);
        }
      }
    }
    return tracks || [];
  };

  let tracks = await Promise.race([
    loadJob(),
    new Promise((resolve) => setTimeout(() => resolve([]), 9500))
  ]);

  if ((!tracks || tracks.length === 0) && country === 'global') {
    tracks = await fetchDeezerChart(40).catch(() => []);
  }

  tracks = (tracks || []).slice(0, 50);
  tracks.forEach((track, idx) => {
    if (!track.listenersText) {
      const listeners = getDeterministicListeners(track, idx, tracks.length);
      track.listeners = listeners;
      track.listenersText = formatListeners(listeners);
    }
    if (!track.cover && track.thumbnail) track.cover = track.thumbnail;
    if (!track.thumbnail && track.cover) track.thumbnail = track.cover;
    if (!track.platform) track.platform = 'ytmusic';
  });

  if (tracks.length > 0) {
    serverCountryChartCache.set(country, { ts: Date.now(), tracks });
    boundMap(serverCountryChartCache, 25);
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ success: true, country, tracks }));
}

async function handleTrending(req, res) {
  const parsedUrl = url.parse(req.url, true);
  const type = String(parsedUrl.query.type || parsedUrl.query.category || 'trending').toLowerCase().trim();
  const country = String(parsedUrl.query.country || 'VN').toUpperCase().trim();
  const cacheKey = `${type}_${country}`;
  const cached = serverTrendingCacheMap.get(cacheKey);

  if (cached && Array.isArray(cached.tracks) && cached.tracks.length > 0 && Date.now() - cached.ts < 2 * 3600 * 1000) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, type, country, tracks: cached.tracks, videos: cached.videos || [], source: 'ytm' }));
  }

  // Try YouTube Music Charts / Trending / New Releases based on requested type
  try {
    let ytmData = null;
    if (type === 'charts') {
      const chartsData = await ytmCharts.getCharts(country);
      if (chartsData && Array.isArray(chartsData.playlists) && chartsData.playlists.length > 0) {
        const plData = await ytmCharts.getChartPlaylistTracks(chartsData.playlists[0].id, country);
        if (plData && Array.isArray(plData.tracks) && plData.tracks.length > 0) {
          ytmData = { country: chartsData.country, tracks: plData.tracks, videos: [] };
        }
      }
    } else if (type === 'new' || type === 'new_releases') {
      const nrData = await ytmCharts.getNewReleases(country);
      if (nrData && Array.isArray(nrData.tracks) && nrData.tracks.length > 0) {
        ytmData = { country: nrData.country, tracks: nrData.tracks, videos: [] };
      }
    }
    if (!ytmData) {
      ytmData = await ytmCharts.getTrending(country);
    }
    if (ytmData && ytmData.tracks && ytmData.tracks.length > 0) {
      serverTrendingCacheMap.set(cacheKey, { ts: Date.now(), tracks: ytmData.tracks, videos: ytmData.videos });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        type,
        country: ytmData.country,
        tracks: ytmData.tracks,
        videos: ytmData.videos,
        source: 'ytm'
      }));
    }
  } catch (err) {
    logger.log('warn', '[handleTrending] YTM Trending error: ' + err.message);
  }

  // Fallback to iTunes / yt-dlp
  let tracks = [];
  if (type === 'charts') {
    tracks = await fetchItunesFeed('topsongs', 32);
  } else if (type === 'new_releases') {
    tracks = await fetchItunesFeed('topalbums', 32);
  } else {
    tracks = await fetchItunesFeed('topsongs', 32);
  }

  if (!tracks || tracks.length === 0) {
    try {
      const q = type === 'new_releases' ? 'new music release' : (type === 'charts' ? 'top hits chart' : 'trending music official');
      const raw = await executeYtDlp(['--no-config', '--flat-playlist', '-J', '--no-warnings', `ytsearch28:${q}`], 12000);
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      tracks = entries.map(item => ({
        id: item.id || '',
        title: item.title || 'Untitled',
        artist: item.uploader || item.channel || 'Unknown artist',
        thumbnail: (item.thumbnails && item.thumbnails.length) ? item.thumbnails[item.thumbnails.length - 1].url : (item.id ? 'https://i.ytimg.com/vi/' + item.id + '/hqdefault.jpg' : ''),
        cover: (item.thumbnails && item.thumbnails.length) ? item.thumbnails[item.thumbnails.length - 1].url : (item.id ? 'https://i.ytimg.com/vi/' + item.id + '/hqdefault.jpg' : ''),
        duration: Number(item.duration) || 0,
        platform: 'ytmusic',
        url: item.id ? 'https://www.youtube.com/watch?v=' + item.id : (item.url || '')
      })).filter(t => t.title && (t.id || t.artist));
    } catch (_) { tracks = []; }
  }

  if (tracks && tracks.length > 0) {
    serverTrendingCacheMap.set(cacheKey, { ts: Date.now(), tracks });
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({ success: true, type, tracks: tracks || [], source: 'fallback' }));
}

function scoreImportedCandidate(targetTitle, targetArtist, targetDur, cand) {
  if (!cand || !cand.title) return -999;
  const norm = (s) => String(s || '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tTitle = norm(targetTitle);
  const cTitle = norm(cand.title);
  const tArtist = norm(targetArtist.split(/[,;&\/]|feat\.?|ft\.?/i)[0] || targetArtist);
  const cArtist = norm(cand.artist);
  const cFull = `${cArtist} ${cTitle}`;

  if (!tTitle || !cTitle) return -999;

  let score = 0;
  if (cTitle === tTitle) score += 55;
  else if (cTitle.includes(tTitle) || tTitle.includes(cTitle)) score += 35;
  else {
    const tWords = tTitle.split(' ').filter(w => w.length > 1);
    if (tWords.length > 0) {
      const hits = tWords.filter(w => cTitle.includes(w)).length;
      const ratio = hits / tWords.length;
      if (ratio < 0.45) return -500;
      score += ratio * 28;
    }
  }

  if (tArtist && tArtist !== 'unknown artist') {
    if (cArtist === tArtist || cArtist.includes(tArtist) || tArtist.includes(cArtist)) {
      score += 45;
    } else if (cFull.includes(tArtist)) {
      score += 32;
    } else {
      score -= 35;
    }
  }

  const modifiers = ['slowed', 'reverb', 'sped up', 'nightcore', '8d', 'karaoke', 'instrumental', 'cover', 'live', 'tribute'];
  for (const mod of modifiers) {
    const inTarget = tTitle.includes(mod) || norm(targetArtist).includes(mod);
    const inCand = cFull.includes(mod);
    if (inCand && !inTarget) score -= 42;
    else if (inCand && inTarget) score += 22;
  }

  const tDur = Number(targetDur) || 0;
  const cDur = Number(cand.duration) || 0;
  if (tDur > 30 && cDur > 30) {
    const diff = Math.abs(tDur - cDur);
    if (diff <= 3) score += 35;
    else if (diff <= 8) score += 20;
    else if (diff <= 15) score += 8;
    else if (diff > 45) score -= 35;
  }
  if (tDur > 45 && cDur > 0 && cDur < 35) return -500;

  return score;
}

function makeCleanSearchQuery(artist, title) {
  const cleanA = String(artist || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\bVEVO$/i, '')
    .split(/[,;&\/]|feat\.?|ft\.?/i)[0]
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const cleanT = String(title || '')
    .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|prod\.?|featuring)[^)]*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyrics?\s*video|lyrics?|visualizer|hd|hq|4k|mv|clip)\s*[\)\]]/gi, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return `${cleanA} ${cleanT}`.trim();
}

async function handleStreamInfo(req, res, trackUrl, trackId, platform = 'youtube', title = '', artist = '', duration = 0, thumbnail = '', timeoutSec = 20) {
  const { clampStreamTimeoutSec } = require('../shared/stream-timeout');
  timeoutSec = clampStreamTimeoutSec(timeoutSec);
  const deadlineAt = Date.now() + timeoutSec * 1000;
  let timedOut = false;
  const activeYtDlps = new Set();
  const stopActiveYtDlps = () => {
    for (const proc of activeYtDlps) {
      if (!proc.killed) proc.kill('SIGKILL');
    }
  };
  const reqAbortController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    try { reqAbortController.abort(new Error('Stream resolution timed out')); } catch (_) {}
    stopActiveYtDlps();
    if (!res.writableEnded) {
      res.writeHead(504, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Stream resolution timed out' }));
    }
  }, timeoutSec * 1000);
  deadlineTimer.unref();
  res.once('close', () => {
    clearTimeout(deadlineTimer);
    if (!res.writableEnded) {
      try { reqAbortController.abort(new Error('Client disconnected')); } catch (_) {}
      stopActiveYtDlps();
    }
  });
  const isAborted = () => timedOut || reqAbortController.signal.aborted;
  const runYtDlp = (args, limit, extraOpts = {}) => {
    const remaining = deadlineAt - Date.now();
    if (timedOut || remaining <= 0 || reqAbortController.signal.aborted) {
      return Promise.reject(new Error('Stream resolution timed out'));
    }
    return executeYtDlp(args, Math.max(1, Math.min(limit, remaining)), {
      ...extraOpts,
      signal: reqAbortController.signal,
      onChild: (proc) => {
        activeYtDlps.add(proc);
        proc.once('close', () => activeYtDlps.delete(proc));
        if (timedOut || reqAbortController.signal.aborted) proc.kill('SIGKILL');
      }
    });
  };

  artist = stripYoutubeTopic(artist);
  trackUrl = normalizeSoundCloudUrl(trackUrl);
  const parsedUrl = (req && req.url) ? url.parse(req.url, true) : { query: {} };
  const forShare = Boolean(parsedUrl.query && parsedUrl.query.forShare === '1');
  const forceRefresh = Boolean(parsedUrl.query && (parsedUrl.query.forceRefresh === '1' || parsedUrl.query.forceRefresh === 'true'));
  const forceYtDlp = Boolean(parsedUrl.query && parsedUrl.query.forceYtDlp === '1') || forceRefresh;
  const quality = (parsedUrl.query && parsedUrl.query.quality) || 'medium';
  const queryQ = (parsedUrl.query && parsedUrl.query.q) ? String(parsedUrl.query.q).trim() : '';
  let cleanId = cleanTrackId(trackId);
  if (!cleanId && trackUrl && trackUrl.includes('v=')) {
    cleanId = cleanTrackId(trackUrl.split('v=')[1].split('&')[0]);
  }
  const isRealYtId = /^[a-zA-Z0-9_-]{11}$/.test(cleanId) && !/^(cand_|dz_|it_|sp_|ym_|ext_)/i.test(cleanId);
  if (!isRealYtId && trackUrl && !/youtube\.com|youtu\.be|soundcloud\.com/i.test(trackUrl)) {
    trackUrl = '';
  }

  // Apply persistent manual audio source mapping & blocklist precedence
  try {
    const trackSourceStore = require('./track-source-store');
    const savedSource = trackSourceStore.getSavedTrackSource(artist, title);
    if (savedSource) {
      const blockedSet = new Set(savedSource.blockedSourceIds || []);
      if (savedSource.selectedSource && savedSource.selectedSource.sourceId && !blockedSet.has(savedSource.selectedSource.sourceId) && !forceYtDlp) {
        const autoCheck = trackSourceStore.validateAutoSource(savedSource.selectedSource, { title, artist, provider: platform });
        if (!autoCheck.valid) {
          trackSourceStore.clearSelectedSource(artist, title).catch(() => {});
        } else {
          cleanId = savedSource.selectedSource.sourceId;
          platform = savedSource.selectedSource.provider || platform;
          if (savedSource.selectedSource.canonicalUrl) {
            trackUrl = savedSource.selectedSource.canonicalUrl;
          }
        }
      } else if (cleanId && blockedSet.has(cleanId)) {
        cleanId = '';
        trackUrl = '';
      }
    }
  } catch (_) {}

  const isSc = platform === "soundcloud" || (trackUrl && trackUrl.includes("soundcloud.com"));
  if (isSc && (!title && !artist) && trackUrl) {
    const slugMatch = trackUrl.match(/soundcloud\.com\/[^/]+\/([^/?#]+)/);
    if (slugMatch && slugMatch[1] && slugMatch[1] !== 'sets') {
      const trackSlug = slugMatch[1];
      title = trackSlug.replace(/[-_]+/g, ' ').trim();
    }
  }

  const meta = { title, artist, duration, thumbnail };

  let [cachedFile, downloadedName] = await Promise.all([
    cleanId ? findCachedFile(cleanId) : Promise.resolve(null),
    (title || artist) ? findDownloadedFile(title, artist) : Promise.resolve(null)
  ]);
  if (!forceYtDlp && !cachedFile && (title || artist)) {
    cachedFile = findCachedFileByMeta(title, artist);
  }

  if (forceYtDlp && cachedFile) {
    try { await fs.promises.unlink(cachedFile); } catch (_) {}
    cachedFile = null;
  }

  if (!forShare && !forceYtDlp && cachedFile) {
    const cachedId = path.basename(cachedFile, path.extname(cachedFile)) || cleanId;
    const data = {
      success: true,
      isLocal: true,
      cachedId,
      streamUrl: `http://127.0.0.1:${getActiveServerPort()}/api/local-track?id=${encodeURIComponent(cachedId)}`
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(data));
  }

  if (!forShare && downloadedName) {
    const data = {
      success: true,
      isLocal: true,
      isDownload: true,
      streamUrl: `http://127.0.0.1:${getActiveServerPort()}/api/downloaded-track?name=${encodeURIComponent(downloadedName)}`
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(data));
  }

  const streamInfoStartMs = Date.now();
  const stageTimings = { cacheLookupMs: 0, directResolverMs: 0, ytDlpFallbackMs: 0, probeMs: 0 };
  const resolutionMeta = {
    requestedQuality: quality,
    resolvedQuality: quality,
    resolverPath: null,
    mimeType: null,
    bitrate: null
  };
  const cleanArtist = (artist || '').toLowerCase().trim();
  const cleanTitle = (title || '').toLowerCase().trim();
  const metaStreamKey = (cleanArtist && cleanTitle) ? `${cleanArtist}::${cleanTitle}_${quality}` : null;
  const cacheKey = (cleanId || trackUrl || queryQ || `${artist}_${title}`).toLowerCase() + '_' + quality;
  if (forceYtDlp) {
    if (cacheKey) streamUrlCache.delete(cacheKey);
    if (cleanId) {
      streamUrlCache.delete(cleanId + '_' + quality);
      streamUrlCache.delete(cleanId.toLowerCase() + '_' + quality);
    }
    if (metaStreamKey) streamUrlCache.delete(metaStreamKey);
  }
  if (!forShare && !forceYtDlp && cacheKey && (streamUrlCache.has(cacheKey) || (cleanId && streamUrlCache.has(cleanId + '_' + quality)))) {
    const cached = streamUrlCache.get(cacheKey) || (cleanId ? streamUrlCache.get(cleanId + '_' + quality) : null);
    const notExpired = cached && (cached.expiresAt ? Date.now() < cached.expiresAt : (Date.now() - cached.timestamp < 7200000));
    if (notExpired) {
      stageTimings.cacheLookupMs = Date.now() - streamInfoStartMs;
      networkDiagnostics.recordStreamInfo({
        hit: true,
        durationMs: stageTimings.cacheLookupMs,
        stage: stageTimings,
        qualityMeta: {
          requestedQuality: quality,
          resolvedQuality: (cached.data && cached.data.resolvedQuality) || quality,
          resolverPath: (cached.data && cached.data.resolverPath) || 'cache',
          mimeType: (cached.data && cached.data.mimeType) || null,
          bitrate: (cached.data && cached.data.bitrate) || null,
          cacheHit: true
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (cleanId && networkScheduler.canRunBackgroundDownload()) {
        setTimeout(() => downloadTrackToDisk(trackUrl, cleanId, platform, meta), 45000);
      }
      return res.end(JSON.stringify(cached.data));
    }
  }
  stageTimings.cacheLookupMs = Date.now() - streamInfoStartMs;

  if (!forceYtDlp && streamInfoInflight.has(cacheKey)) {
    const inflightUrl = await streamInfoInflight.get(cacheKey).catch(() => null);
    if (inflightUrl) {
      const isHls = inflightUrl.includes('.m3u8');
      const proxyUrl = `http://127.0.0.1:${getActiveServerPort()}/api/audio-proxy?url=${encodeURIComponent(inflightUrl)}&token=${encodeURIComponent(SERVER_TOKEN)}`;
      const data = { success: true, isLocal: false, streamUrl: inflightUrl, isHls, proxyUrl };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    }
  }

  if (platform === 'youtube' && (!trackUrl || !trackUrl.startsWith('http')) && cleanId && isRealYtId) {
    trackUrl = `https://www.youtube.com/watch?v=${cleanId}`;
  }

  let streamUrl = null;
  let resolveInflight, rejectInflight;
  const inflightPromise = new Promise((res, rej) => { resolveInflight = res; rejectInflight = rej; });
  streamInfoInflight.set(cacheKey, inflightPromise);

  try {
    const isYt = platform === 'youtube' || platform === "ytmusic" || (trackUrl && (trackUrl.includes("youtube.com") || trackUrl.includes("youtu.be")));
    let ytDlpQualityFormat = 'ba[abr<=160]/bestaudio[ext=m4a]/bestaudio/best';
    if (quality === 'low') {
      ytDlpQualityFormat = 'ba[abr<=64]/worstaudio/bestaudio/best';
    } else if (quality === 'medium') {
      ytDlpQualityFormat = 'ba[abr<=160]/bestaudio[ext=m4a]/bestaudio/best';
    } else if (quality === 'high') {
      ytDlpQualityFormat = 'bestaudio[ext=m4a]/bestaudio/best';
    } else if (quality === 'max') {
      ytDlpQualityFormat = 'bestaudio/best';
    }

    const audioFormat = (forShare || platform === 'soundcloud' || isSc)
      ? "http_mp3_128/bestaudio[ext=mp3][protocol^=http][protocol!=http_dash_segments]/bestaudio[ext=m4a][protocol^=http]/bestaudio[protocol=https]/bestaudio"
      : ytDlpQualityFormat;

    const q = ((artist ? artist + ' - ' : '') + (title || '')).trim() || queryQ;

    const sendStreamResponse = (url, resolvedId = null, matchMeta = null) => {
      clearTimeout(deadlineTimer);
      resolveInflight(url);
      streamInfoInflight.delete(cacheKey);
      if (isAborted() || res.writableEnded) return;
      const finalId = resolvedId || cleanId;
      if (forShare) {
        const shareWebUrl = finalId ? `https://www.youtube.com/watch?v=${finalId}` : (trackUrl || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, streamUrl: url, shareWebUrl }));
      }
      const isHls = url.includes('.m3u8');
      const proxyUrl = `http://127.0.0.1:${getActiveServerPort()}/api/audio-proxy?url=${encodeURIComponent(url)}&token=${encodeURIComponent(SERVER_TOKEN)}`;
      if (!resolutionMeta.mimeType) {
        try {
          const uObj = new URL(url);
          const mimeParam = uObj.searchParams.get('mime');
          if (mimeParam) resolutionMeta.mimeType = mimeParam;
        } catch (_) {}
      }
      const data = {
        success: true,
        isLocal: false,
        streamUrl: url,
        isHls: isHls,
        proxyUrl: proxyUrl,
        requestedQuality: resolutionMeta.requestedQuality,
        resolvedQuality: resolutionMeta.resolvedQuality,
        resolverPath: resolutionMeta.resolverPath || 'yt-dlp',
        mimeType: resolutionMeta.mimeType || null,
        bitrate: resolutionMeta.bitrate || null
      };
      const expiresAt = extractUpstreamExpiryMs(url) || (Date.now() + 7200000);
      if (resolvedId) data.resolvedId = resolvedId;
      if (matchMeta && typeof matchMeta === 'object') {
        if (matchMeta.resolvedTitle) data.resolvedTitle = matchMeta.resolvedTitle;
        if (matchMeta.resolvedArtist) data.resolvedArtist = matchMeta.resolvedArtist;
        if (matchMeta.resolvedDuration != null) data.resolvedDuration = matchMeta.resolvedDuration;
        if (matchMeta.matchScore != null) data.matchScore = matchMeta.matchScore;
        if (matchMeta.matchReason) data.matchReason = matchMeta.matchReason;
        if (matchMeta.resolverPath) data.resolverPath = matchMeta.resolverPath;
        if (matchMeta.resolvedPlatform) data.resolvedPlatform = matchMeta.resolvedPlatform;
      }
      if (cacheKey) streamUrlCache.set(cacheKey, { timestamp: Date.now(), expiresAt, data });
      if (finalId && (finalId + '_' + quality) !== cacheKey) streamUrlCache.set(finalId + '_' + quality, { timestamp: Date.now(), expiresAt, data });
      networkDiagnostics.recordStreamInfo({
        hit: false,
        durationMs: Date.now() - streamInfoStartMs,
        stage: stageTimings,
        qualityMeta: {
          requestedQuality: resolutionMeta.requestedQuality,
          resolvedQuality: resolutionMeta.resolvedQuality,
          resolverPath: data.resolverPath,
          mimeType: data.mimeType,
          bitrate: data.bitrate,
          cacheHit: false
        }
      });
      const canPersistAuto = Boolean(title && finalId && (!matchMeta || matchMeta.matchReason !== 'LOW_CONFIDENCE'));
      if (canPersistAuto) {
        try {
          const trackSourceStore = require('./track-source-store');
          const existing = trackSourceStore.getSavedTrackSource(artist || '', title);
          if (!existing || !existing.selectedSource) {
            trackSourceStore.saveTrackSource(artist || 'unknown artist', title, {
              provider: (matchMeta && matchMeta.resolvedPlatform) || platform || 'youtube',
              sourceId: finalId,
              canonicalUrl: trackUrl || (isRealYtId ? `https://www.youtube.com/watch?v=${finalId}` : ''),
              sourceMeta: {
                title: (matchMeta && matchMeta.resolvedTitle) || title || '',
                artist: (matchMeta && matchMeta.resolvedArtist) || artist || '',
                thumbnail: thumbnail || ''
              },
              selection: 'auto'
            }).catch(() => {});
          }
        } catch (_) {}
      }
      if (finalId && networkScheduler.canRunBackgroundDownload()) {
        const metaId = getMetaCacheId(artist, title);
        setTimeout(() => {
          cacheResolvedStreamToDisk(url, cleanId || metaId, finalId || metaId || cleanId, platform, meta).catch(() => {});
        }, 600);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    };

    const isPrefetchReq = Boolean(parsedUrl.query && parsedUrl.query.prefetch === '1');
    const streamPriority = isPrefetchReq ? Priority.NEXT_TRACK_PREP : Priority.PLAYBACK_META;

    const resolveYtCandidateStream = async (candId) => {
      const vid = extractYtIdFromAny(candId);
      if (!vid) return null;
      let s = null;
      if (!forceYtDlp) {
        const directStart = Date.now();
        try {
          const directRes = await networkScheduler.schedule({
            priority: streamPriority,
            signal: reqAbortController.signal,
            fn: (signal) => fetchDirectYoutubeStreamServer(vid, quality, { signal, withMeta: true })
          });
          if (directRes && typeof directRes === 'object' && directRes.url) {
            s = directRes.url;
            resolutionMeta.resolverPath = directRes.resolverPath || 'direct_youtube';
            resolutionMeta.mimeType = directRes.mimeType || null;
            resolutionMeta.bitrate = Number.isFinite(directRes.bitrate) ? directRes.bitrate : null;
          } else if (typeof directRes === 'string') {
            s = directRes;
            resolutionMeta.resolverPath = 'direct_youtube';
          }
        } catch (_) {}
        stageTimings.directResolverMs += Date.now() - directStart;
        if (s) return s;
      }
      const vUrl = `https://www.youtube.com/watch?v=${vid}`;
      const hasCookies = hasYtLoginCookies();
      // web_embedded yields WEB_EMBEDDED_PLAYER URLs that work with a plain
      // YouTube Origin header. Try it cookie-free first: it is the fastest and
      // most reliable path, and cookies can trigger "unavailable (152-18)".
      const attempts = [];
      attempts.push({ clientSpec: 'web_embedded,web,tv', cookies: false });
      if (hasCookies) attempts.push({ clientSpec: 'web_embedded,web,tv', cookies: true });
      attempts.push({ clientSpec: 'ios', cookies: false });
      if (hasCookies) attempts.push({ clientSpec: 'default', cookies: true });
      let lastAttemptError = '';
      let stopAttempts = false;
      for (const attempt of attempts) {
        if (s || stopAttempts || reqAbortController.signal.aborted) break;
        // Rapid track skipping makes YouTube intermittently answer with
        // "Requested format is not available" / "The page needs to be
        // reloaded." even for otherwise playable videos. Retry once.
        for (let tryNo = 0; tryNo < 2 && !s && !stopAttempts && !reqAbortController.signal.aborted; tryNo++) {
          let retryable = false;
          try {
            const args = [
              '--no-config', '-g', '--no-warnings', '--no-playlist', '--no-check-certificates',
              '--js-runtimes', 'node', '--remote-components', 'ejs:github',
              '--socket-timeout', '6', '--retries', '1',
              '--extractor-args', 'youtube:player_client=' + attempt.clientSpec,
              '-f', (forShare ? audioFormat : ytDlpQualityFormat),
              '--', vUrl
            ];
            const ytStart = Date.now();
            const raw = await networkScheduler.schedule({
              priority: streamPriority,
              signal: reqAbortController.signal,
              fn: (signal) => {
                if (signal && signal.aborted) return Promise.reject(new Error('aborted'));
                const onAbort = () => stopActiveYtDlps();
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
                return runYtDlp(args, 18000, { noCookies: !attempt.cookies, quiet: true })
                  .finally(() => { if (signal) signal.removeEventListener('abort', onAbort); });
              }
            });
            stageTimings.ytDlpFallbackMs += Date.now() - ytStart;
            const lines = raw.trim().split('\n').map(l => l.trim()).filter(l => l.startsWith('http'));
            for (const lineUrl of lines) {
              let verified = false;
              // googlevideo 403s are often transient right after extraction
              // (edge propagation / rate limiting), so check a few times.
              const probeStart = Date.now();
              for (let check = 0; check < 3 && !verified && !reqAbortController.signal.aborted; check++) {
                verified = await networkScheduler.schedule({
                  priority: streamPriority,
                  signal: reqAbortController.signal,
                  fn: (signal) => verifyStreamPlayable(lineUrl, undefined, 3, { signal })
                }).catch(() => false);
                if (!verified) await new Promise((r) => setTimeout(r, 500 + check * 500));
              }
              stageTimings.probeMs += Date.now() - probeStart;
              // If yt-dlp produced a googlevideo URL, prefer trying it over
              // skipping the track; the media element can still recover.
              if (!verified && /googlevideo\.com/i.test(lineUrl)) verified = true;
              if (verified) {
                s = lineUrl;
                break;
              }
            }
          } catch (err) {
            const msg = String((err && err.message) || err || '');
            lastAttemptError = msg;
            if (/confirm your age|not a bot|Sign in to confirm|age-restricted|LOGIN_REQUIRED/i.test(msg)) {
              needYtAuth = true;
              // Still try the cookie attempt before giving up on login-gated videos.
              if (!hasCookies || attempt.cookies) stopAttempts = true;
              break;
            }
            if (/Video unavailable|This video is not available|Private video/i.test(msg)) {
              stopAttempts = true;
              break;
            }
            retryable = /format is not available|page needs to be reloaded|429|too many requests|temporar/i.test(msg);
          }
          if (!retryable || tryNo === 1) break;
          await new Promise((r) => setTimeout(r, 900));
        }
      }
      if (!s) {
        try { logger.log('warn', `No stream for ${vid}: ${String(lastAttemptError || 'all attempts failed').slice(0, 200)}`); } catch (_) {}
      }
      return s;
    };

    const resolveScCandidateStream = async (candUrl, candId) => {
      let s = null;
      try {
        s = await fetchDirectSoundCloudStreamServer(candUrl || candId, '', { signal: reqAbortController.signal, deadlineAt });
      } catch (_) {}
      if (!s && !isAborted() && candUrl && isSafeMediaUrl(candUrl)) {
        try {
          const args = [
            "--no-config", "-g", "--no-warnings", "--no-playlist", "--no-check-certificates",
            "--socket-timeout", "5", "--retries", "1",
            "-f", audioFormat,
            "--", candUrl
          ];
          const raw = await runYtDlp(args, 8000);
          const lines = raw.trim().split(String.fromCharCode(10)).map(l => l.trim()).filter(l => l.startsWith("http"));
          const nonDrm = lines.find(l => !/preview|drm|cf-preview-media/i.test(l));
          if (nonDrm && !nonDrm.includes('/preview/') && !nonDrm.includes('cf-preview-media')) s = nonDrm;
        } catch (_) {}
      }
      return s;
    };

    if (platform === 'soundcloud' || isSc) {
      // If platform === 'soundcloud' (or isSc):
      // 1. Try direct SoundCloud stream (fetchDirectSoundCloudStreamServer / yt-dlp on trackUrl)
      streamUrl = await resolveScCandidateStream(trackUrl, cleanId);

      // 2. Fallback to ytmusicSearch(q) scored by scoreImportedCandidate
      if (!streamUrl && !isAborted() && q) {
        try {
          const ytmCandidates = await ytmusicSearch(q);
          if (Array.isArray(ytmCandidates) && ytmCandidates.length > 0) {
            const scored = ytmCandidates
              .map(c => ({ ...c, score: scoreImportedCandidate(title, artist, duration, c) }))
              .filter(x => x.score >= 20);
            const gate = selectPlaybackCandidate(scored, { title, duration });
            if (gate.ok && gate.candidate) {
              streamUrl = await resolveYtCandidateStream(gate.candidate.id);
              if (streamUrl) cleanId = gate.candidate.id;
            }
          }
        } catch (_) {}
      }

      // 3. Fallback to directYoutubeSearch(q) scored by scoreImportedCandidate
      if (!streamUrl && !isAborted() && q) {
        try {
          const ytCandidates = await directYoutubeSearch(q, false, 15);
          if (Array.isArray(ytCandidates) && ytCandidates.length > 0) {
            const scored = ytCandidates
              .map(c => ({ ...c, score: scoreImportedCandidate(title, artist, duration, c) }))
              .filter(x => x.score > -500);
            const gate = selectPlaybackCandidate(scored, { title, duration });
            if (gate.ok && gate.candidate) {
              streamUrl = await resolveYtCandidateStream(gate.candidate.id);
              if (streamUrl) cleanId = gate.candidate.id;
            }
          }
        } catch (_) {}
      }
    } else if (platform === 'youtube' && isRealYtId) {
      // If platform === 'youtube' and isRealYtId:
      // 1. Try YouTube stream for cleanId (fetchDirectYoutubeStreamServer / yt-dlp)
      streamUrl = await resolveYtCandidateStream(cleanId);
      if (!streamUrl && !isAborted() && trackUrl && isSafeMediaUrl(trackUrl) && !trackUrl.includes(cleanId)) {
        try {
          const args = [
            "--no-config", "-g", "--no-warnings", "--no-playlist", "--no-check-certificates",
            "--socket-timeout", "5", "--retries", "1",
            "-f", (forShare ? audioFormat : ytDlpQualityFormat),
            "--", trackUrl
          ];
          const raw = await runYtDlp(args, 7000);
          const lines = raw.trim().split(String.fromCharCode(10)).map(l => l.trim()).filter(l => l.startsWith("http"));
          if (lines.length > 0) streamUrl = lines[0];
        } catch (_) {}
      }

      // 2. Fallback to ytmusicSearch(q) scored by scoreImportedCandidate
      if (!streamUrl && !isAborted() && q) {
        try {
          const ytmCandidates = await ytmusicSearch(q);
          if (Array.isArray(ytmCandidates) && ytmCandidates.length > 0) {
            const scored = ytmCandidates
              .map(c => ({ ...c, score: scoreImportedCandidate(title, artist, duration, c) }))
              .filter(x => x.score >= 20);
            const gate = selectPlaybackCandidate(scored, { title, duration });
            if (gate.ok && gate.candidate) {
              streamUrl = await resolveYtCandidateStream(gate.candidate.id);
              if (streamUrl) cleanId = gate.candidate.id;
            }
          }
        } catch (_) {}
      }

      // 3. Fallback to fetchDirectSoundCloudStreamServer('', q)
      if (!streamUrl && !isAborted() && q) {
        try {
          streamUrl = await fetchDirectSoundCloudStreamServer('', q, {
            signal: reqAbortController.signal,
            deadlineAt,
            title: title || q,
            artist,
            duration
          });
        } catch (_) {}
      }
    } else {
      // If platform === 'ytmusic' or imported from Spotify / Apple Music / Yandex / JSON (!isRealYtId or ^(sp_|it_|dz_|ym_|cand_))
      if (isRealYtId && cleanId) {
        streamUrl = await resolveYtCandidateStream(cleanId);
      }

      const searchQ = makeCleanSearchQuery(artist, title) || q;

      // Priority 1 — YouTube Music (ytmusicSearch): loosened threshold + yt-dlp fallback
      if (!streamUrl && !isAborted() && (q || searchQ)) {
        try {
          const ytmCandidates = await ytmusicSearch(searchQ || q);
          if (Array.isArray(ytmCandidates) && ytmCandidates.length > 0) {
            const scored = ytmCandidates
              .map(c => ({ ...c, score: scoreImportedCandidate(title || searchQ, artist, duration, c) }));
            const gate = selectPlaybackCandidate(scored, { title: title || searchQ, duration });
            if (gate.ok && gate.candidate) {
              streamUrl = await resolveYtCandidateStream(gate.candidate.id);
              if (streamUrl) {
                cleanId = gate.candidate.id;
                return sendStreamResponse(streamUrl, cleanId);
              }
            }
          }
        } catch (_) {}
      }

      // Priority 2 — YouTube (directYoutubeSearch)
      if (!streamUrl && !isAborted() && (q || searchQ)) {
        try {
          const ytCandidates = await directYoutubeSearch(searchQ || q, false, 15);
          if (Array.isArray(ytCandidates) && ytCandidates.length > 0) {
            const scored = ytCandidates
              .map(c => ({ ...c, score: scoreImportedCandidate(title || searchQ, artist, duration, c) }));
            const gate = selectPlaybackCandidate(scored, { title: title || searchQ, duration });
            if (gate.ok && gate.candidate) {
              streamUrl = await resolveYtCandidateStream(gate.candidate.id);
              if (streamUrl) {
                cleanId = gate.candidate.id;
                return sendStreamResponse(streamUrl, cleanId);
              }
            }
          }
        } catch (_) {}
      }

      // Priority 3 — SoundCloud (fetchSoundCloudSearch)
      if (!streamUrl && !isAborted() && (q || searchQ)) {
        try {
          const scCandidates = await fetchSoundCloudSearch(q || searchQ, 10);
          if (Array.isArray(scCandidates) && scCandidates.length > 0) {
            const scored = scCandidates
              .map(c => ({ ...c, score: scoreImportedCandidate(title || searchQ, artist, duration, c) }));
            const gate = selectPlaybackCandidate(scored, { title: title || searchQ, duration });
            if (gate.ok && gate.candidate) {
              streamUrl = await resolveScCandidateStream(gate.candidate.url, gate.candidate.id);
              if (streamUrl) return sendStreamResponse(streamUrl);
            }
          }
          if (!streamUrl) {
            streamUrl = await fetchDirectSoundCloudStreamServer('', q || searchQ, {
              signal: reqAbortController.signal,
              deadlineAt,
              title: title || searchQ,
              artist,
              duration
            });
            if (streamUrl) return sendStreamResponse(streamUrl);
          }
        } catch (_) {}
      }

      // Priority 4 — Validated yt-dlp search fallback (ytsearch1: & scsearch1:)
      const resolveValidatedYtDlpSearch = async (searchExpr, resolvedPlatform) => {
        const rawJson = await runYtDlp([
          '--no-config', '-J', '--no-warnings', '--no-playlist', '--no-check-certificates',
          '--socket-timeout', '8', '--retries', '1',
          '--extractor-args', 'youtube:player_client=default,android_vr,android',
          '-f', (forShare ? audioFormat : ytDlpQualityFormat),
          searchExpr
        ], 12000);
        const parsed = JSON.parse(rawJson);
        const entry = Array.isArray(parsed?.entries) ? parsed.entries[0] : parsed;
        if (!entry) return null;
        const cand = {
          id: entry.id || '',
          title: entry.title || '',
          artist: entry.artist || entry.uploader || entry.channel || '',
          duration: Number(entry.duration) || 0
        };
        const scored = [{ ...cand, score: scoreImportedCandidate(title || searchQ, artist, duration, cand) }];
        const gate = selectPlaybackCandidate(scored, { title: title || searchQ, duration });
        if (!gate.ok || !gate.candidate) return null;
        let resolvedUrl = entry.url && String(entry.url).startsWith('http') ? entry.url : '';
        if (!resolvedUrl && Array.isArray(entry.formats)) {
          const audioFmt = entry.formats.filter(f => f && f.url && f.acodec && f.acodec !== 'none').pop();
          if (audioFmt) resolvedUrl = audioFmt.url;
        }
        if (!resolvedUrl && entry.webpage_url) {
          const gRaw = await runYtDlp([
            '--no-config', '-g', '--no-warnings', '--no-playlist', '--no-check-certificates',
            '--socket-timeout', '8', '--retries', '1',
            '-f', (forShare ? audioFormat : ytDlpQualityFormat),
            '--', entry.webpage_url
          ], 10000);
          const gLines = gRaw.trim().split('\n').map(l => l.trim()).filter(l => l.startsWith('http'));
          resolvedUrl = gLines.find(l => !/preview|drm|cf-preview-media/i.test(l)) || '';
        }
        if (!resolvedUrl || /preview|drm|cf-preview-media/i.test(resolvedUrl)) return null;
        return {
          streamUrl: resolvedUrl,
          resolvedId: cand.id || null,
          matchMeta: {
            resolvedTitle: cand.title,
            resolvedArtist: cand.artist,
            resolvedDuration: cand.duration,
            matchScore: gate.candidate.score,
            matchReason: gate.reason || 'MATCH',
            resolverPath: 'yt-dlp-search',
            resolvedPlatform
          }
        };
      };

      if (!streamUrl && !isAborted() && (q || searchQ)) {
        try {
          const ytFb = await resolveValidatedYtDlpSearch(`ytsearch1:${q || searchQ} audio`, 'youtube');
          if (ytFb && ytFb.streamUrl) {
            streamUrl = ytFb.streamUrl;
            return sendStreamResponse(streamUrl, ytFb.resolvedId, ytFb.matchMeta);
          }
        } catch (_) {}
        if (!streamUrl) {
          try {
            const scFb = await resolveValidatedYtDlpSearch(`scsearch1:${q || searchQ}`, 'soundcloud');
            if (scFb && scFb.streamUrl) {
              streamUrl = scFb.streamUrl;
              return sendStreamResponse(streamUrl, scFb.resolvedId, scFb.matchMeta);
            }
          } catch (_) {}
        }
      }
    }


    let shareWebUrl = '';
    if (forShare && (!streamUrl || streamUrl.includes('.m3u8')) && (title || artist)) {
      try {
        const rawYt = await runYtDlp([
          '--no-config', '--no-warnings', '--no-playlist',
          '--extractor-args', 'youtube:player_client=android',
          '--print', '%(webpage_url)s\n%(url)s',
          '-f', 'bestaudio[ext=m4a]/bestaudio',
          'ytsearch1:' + ((artist ? artist + ' - ' : '') + title).trim() + ' audio'
        ], 10000);
        const lines = rawYt.trim().split(String.fromCharCode(10)).map(l => l.trim()).filter(Boolean);
        if (lines.length >= 2) {
          shareWebUrl = lines[0];
          streamUrl = lines[1];
        } else if (lines.length === 1) {
          if (lines[0].startsWith('http') && (lines[0].includes('youtube.com') || lines[0].includes('youtu.be'))) {
            shareWebUrl = lines[0];
          } else if (lines[0].startsWith('http')) {
            streamUrl = lines[0];
          }
        }
      } catch (e) {}
    }
    if (forShare && !shareWebUrl) {
      if (trackUrl && (trackUrl.includes('youtube.com') || trackUrl.includes('youtu.be'))) {
        shareWebUrl = trackUrl;
      } else if (cleanId && isYt) {
        shareWebUrl = `https://www.youtube.com/watch?v=${cleanId}`;
      }
    }

    resolveInflight(streamUrl);
  } catch (e) {
    rejectInflight(e);
  } finally {
    streamInfoInflight.delete(cacheKey);
  }

  clearTimeout(deadlineTimer);
  if (isAborted() || res.writableEnded) return;

  if (forShare) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      streamUrl: streamUrl || '',
      shareWebUrl: shareWebUrl || ''
    }));
  }

  if (!streamUrl) {
    try { logger.error('Stream resolve failed: ' + (title || trackUrl)); } catch (_) {}
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: false,
      code: (!isRealYtId && !isSc) ? 'LOW_CONFIDENCE' : 'NO_MATCH',
      error: 'could not extract audio stream'
    }));
  }

  const isHls = streamUrl.includes('.m3u8');
  const proxyUrl = `http://127.0.0.1:${getActiveServerPort()}/api/audio-proxy?url=${encodeURIComponent(streamUrl)}&token=${encodeURIComponent(SERVER_TOKEN)}`;
  const data = {
    success: true,
    isLocal: false,
    streamUrl: streamUrl,
    isHls: isHls,
    proxyUrl: proxyUrl
  };

  const expiresAt = extractUpstreamExpiryMs(streamUrl) || (Date.now() + 7200000);
  if (cacheKey) streamUrlCache.set(cacheKey, { timestamp: Date.now(), expiresAt, data });
  if (cleanId && cleanId !== cacheKey) streamUrlCache.set(cleanId, { timestamp: Date.now(), expiresAt, data });
  networkDiagnostics.recordStreamInfo({ hit: false, durationMs: Date.now() - streamInfoStartMs, stage: stageTimings });
  if (cleanId && networkScheduler.canRunBackgroundDownload()) {
    setTimeout(() => downloadTrackToDisk(trackUrl, cleanId, platform, meta), 45000);
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function upgradeArtworkUrl(u) {
  if (!u || typeof u !== 'string') return '';
  return u
    .replace(new RegExp('\\/(\\d{2,3})x(\\d{2,3})(bb|cc|sr)?\\.(jpg|png|webp)', 'i'), '/1200x1200bb.$4')
    .replace(new RegExp('\\/picture\\/([^/]+)\\/\\d+x\\d+-', 'i'), '/picture/$1/1000x1000-')
    .replace(new RegExp('=w\\d+-h\\d+[^&?]*', 'i'), '=w1400-h1400-l90-rj')
    .replace(new RegExp('-(?:large|t500x500|crop)\\.(jpg|png)', 'i'), '-t1080x1080.$1');
}

function fetchHighResArtistPhoto(artistName) {
  return new Promise((resolve) => {
    const q = encodeURIComponent(artistName + ' photos');
    const reqUrl = 'https://www.bing.com/images/search?q=' + q + '&qft=+filterui:imagesize-large&form=IRFLTR';
    const req = https.get(reqUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      timeout: 4500
    }, (res) => {
      let html = '';
      res.on('data', chunk => { if (html.length < 250000) html += chunk; });
      res.on('end', () => {
        try {
          const re = new RegExp('murl(?:&quot;|")\\s*:\\s*(?:&quot;|")(https?:\\/\\/[^"&]+?\\.(?:jpg|jpeg|png|webp))', 'gi');
          let m;
          while ((m = re.exec(html)) !== null) {
            const url = m[1];
            if (url && !/logo|icon|sprite|avatar_default|placeholder/i.test(url)) return resolve(url);
          }
        } catch (_) {}
        resolve('');
      });
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
  });
}

async function fetchItunesArtistAlbums(artistName) {
  if (!artistName || !artistName.trim()) return [];
  try {
    const target = artistName.toLowerCase().trim();
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&limit=35`;
    const data = await fetchItunesJson(url);
    const results = (data && Array.isArray(data.results)) ? data.results : [];
    return results
      .filter(r => r && String(r.artistName || '').toLowerCase().trim() === target && (r.trackCount || 0) >= 2)
      .map(r => ({
        id: String(r.collectionId),
        title: r.collectionName,
        artist: r.artistName,
        cover: upgradeArtworkUrl(r.artworkUrl100 || ''),
        year: r.releaseDate ? r.releaseDate.slice(0, 4) : '',
        trackCount: r.trackCount || 0,
        source: 'itunes'
      }));
  } catch (e) {
    return [];
  }
}

async function fetchMusicBio(artistName) {
  const clean = (artistName || '').trim();
  if (!clean) return '';

  const lfmApiKey = getConfiguredLastFmApiKey();
  if (lfmApiKey) {
    try {
      const lfmUrl = `https://ws.audioscrobbler.com/2.0/?method=artist.getinfo&artist=${encodeURIComponent(clean)}&api_key=${encodeURIComponent(lfmApiKey)}&format=json`;
      const lfmData = await httpGetJson(lfmUrl, 3500);
      const bioSummary = lfmData?.artist?.bio?.summary || lfmData?.artist?.bio?.content || '';
      if (bioSummary) {
        const cleanBio = bioSummary.replace(/<[^>]*>/g, '').replace(/\s*Read more on Last\.fm.*/i, '').trim();
        if (cleanBio.length > 20) return cleanBio;
      }
    } catch (_) {}
  }

  const cleanLower = clean.toLowerCase();
  const isRu = /[а-яё]/i.test(clean) || clean.toUpperCase() === 'FACE';
  const wikiHost = isRu ? 'ru.wikipedia.org' : 'en.wikipedia.org';
  const queryTerm = isRu ? `${clean} (рэпер OR музыкант OR певец OR группа)` : `${clean} (musician OR rapper OR singer OR band OR music)`;

  try {
    const searchUrl = `https://${wikiHost}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(queryTerm)}&utf8=&format=json`;
    const searchData = await httpGetJson(searchUrl, 3500);
    const searchHits = searchData?.query?.search || [];
    for (const hit of searchHits.slice(0, 3)) {
      if (!hit || !hit.title) continue;
      const titleLower = hit.title.toLowerCase();
      if (!titleLower.startsWith(cleanLower)) continue;
      if (/list of |discography|may refer to/i.test(titleLower)) continue;

      const summaryUrl = `https://${wikiHost}/api/rest_v1/page/summary/${encodeURIComponent(hit.title)}`;
      const summaryData = await httpGetJson(summaryUrl, 3500);
      if (summaryData && summaryData.extract) {
        const ext = summaryData.extract;
        const sumTitle = (summaryData.title || '').toLowerCase();
        if (!sumTitle.startsWith(cleanLower)) continue;
        if (/list of |discography|may refer to/i.test(sumTitle) || /list of |discography|may refer to/i.test(ext)) continue;
        if (!/ammunition|cartridge|human face|anatomy|organism/i.test(ext)) {
          return ext;
        }
      }
    }
  } catch (_) {}

  return '';
}

const geniusArtCache = new Map();

async function fetchGeniusArtistArt(artistName, hintTrack = '') {
  const clean = (artistName || '').replace(/ - Topic|VEVO|Official|Records/gi, '').trim();
  if (!clean) return null;
  const cleanHint = (hintTrack || '').trim();

  const cacheKey = (clean + '::' + cleanHint).toLowerCase();
  if (geniusArtCache.has(cacheKey)) return geniusArtCache.get(cacheKey);

  try {
    const nc = normalizeArtistName(clean);
    let artistObj = null;

    if (cleanHint) {
      const hintData = await httpGetJson(`https://genius.com/api/search/multi?q=${encodeURIComponent(clean + ' ' + cleanHint)}`, 5000, {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      });
      const hintSections = hintData?.response?.sections || [];
      const normHint = cleanTitleForMatching(cleanHint);
      for (const sType of ['top_hit', 'song']) {
        const sec = hintSections.find(s => s && s.type === sType);
        if (sec && Array.isArray(sec.hits)) {
          for (const h of sec.hits) {
            const res = h?.result;
            const pa = res?.primary_artist;
            const cTit = cleanTitleForMatching(res?.title || res?.name || '');
            if (pa && pa.name && normalizeArtistName(pa.name) === nc && cTit && normHint && (cTit === normHint || cTit.includes(normHint) || normHint.includes(cTit))) {
              artistObj = pa;
              break;
            }
          }
        }
        if (artistObj) break;
      }
    }

    const data = !artistObj ? await httpGetJson(`https://genius.com/api/search/multi?q=${encodeURIComponent(clean)}`, 5000, {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    }) : null;
    const sections = data?.response?.sections || [];

    const artistSection = sections.find(s => s && s.type === 'artist');
    if (!artistObj && artistSection && Array.isArray(artistSection.hits) && artistSection.hits.length > 0) {
      const match = artistSection.hits.find(h => {
        const na = normalizeArtistName(h.result?.name);
        return na && nc && na === nc;
      });
      if (match) {
        artistObj = match.result;
      }
    }

    if (!artistObj) {
      for (const sType of ['top_hit', 'song']) {
        const sec = sections.find(s => s && s.type === sType);
        if (sec && Array.isArray(sec.hits) && sec.hits.length > 0) {
          for (const h of sec.hits) {
            const cand = (h.result?._type === 'artist' || h.type === 'artist') ? h.result : h.result?.primary_artist;
            if (cand && cand.name) {
              const na = normalizeArtistName(cand.name);
              if (na && nc && na === nc) {
                artistObj = cand;
                break;
              }
            }
          }
          if (artistObj) break;
        }
      }
    }

    if (!artistObj) return null;
    const na = normalizeArtistName(artistObj.name);
    if (!na || !nc || na !== nc) return null;

    const isDefault = u => !u || /default_avatar|default_cover|assets\.genius\.com/i.test(u);
    let banner = !isDefault(artistObj.header_image_url) ? artistObj.header_image_url : '';
    let avatar = !isDefault(artistObj.image_url) ? artistObj.image_url : '';

    if (artistObj.id && !banner) {
      try {
        const artistData = await httpGetJson(`https://genius.com/api/artists/${artistObj.id}?text_format=plain`, 5000, {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        });
        const a = artistData?.response?.artist;
        if (a) {
          if (!banner && !isDefault(a.header_image_url)) banner = a.header_image_url;
          if (!avatar && !isDefault(a.image_url)) avatar = a.image_url;
        }
      } catch (_) {}
    }

    const res = {
      banner,
      avatar,
      name: artistObj.name || clean,
      id: artistObj.id
    };
    geniusArtCache.set(cacheKey, res);
    if (typeof boundMap === 'function') boundMap(geniusArtCache, 50);
    return res;
  } catch (_) {
    return null;
  }
}

async function fetchGeniusArtistAlbums(artistName, geniusArtistId = null) {
  if (!artistName) return [];
  const clean = (artistName || '').replace(/ - Topic|VEVO|Official|Records/gi, '').trim();
  if (!clean) return [];
  const targetNorm = normalizeArtistName(clean);
  const out = [];
  const seenTitles = new Set();

  let gId = geniusArtistId;
  if (!gId) {
    try {
      const gArt = await fetchGeniusArtistArt(clean);
      if (gArt && gArt.id) gId = gArt.id;
    } catch (_) {}
  }

  const addGeniusAlbum = (alb) => {
    if (!alb || !alb.name || !alb.id) return;
    const albArtist = alb.artist?.name || clean;
    if (alb.artist?.name && normalizeArtistName(alb.artist.name) !== targetNorm && !normalizeArtistName(alb.artist.name).includes(targetNorm)) {
      return;
    }
    const normTitle = cleanTitleForMatching(alb.name);
    if (!normTitle || seenTitles.has(normTitle)) return;
    seenTitles.add(normTitle);
    const isDef = u => !u || /default_avatar|default_cover|assets\.genius\.com/i.test(u);
    const cover = !isDef(alb.cover_art_url) ? alb.cover_art_url : (!isDef(alb.cover_art_thumbnail_url) ? alb.cover_art_thumbnail_url : '');
    const year = alb.release_date_components?.year ? String(alb.release_date_components.year) : (alb.release_date_for_display ? String(alb.release_date_for_display).slice(-4) : '');
    const cleanAlbTitle = stripBracketTranslation(alb.name);
    out.push({
      id: `gn_alb_${alb.id}`,
      title: cleanAlbTitle || alb.name,
      artist: albArtist,
      cover,
      year: /^\d{4}$/.test(year) ? year : '',
      trackCount: 0,
      recordType: 'album',
      source: 'genius'
    });
  };

  if (gId) {
    try {
      const gAlbData = await httpGetJson(`https://genius.com/api/artists/${gId}/albums?per_page=50`, 5000, {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      });
      const list = gAlbData?.response?.albums || [];
      for (const a of list) addGeniusAlbum(a);
    } catch (_) {}
  }

  try {
    const searchData = await httpGetJson(`https://genius.com/api/search/album?q=${encodeURIComponent(clean)}`, 5000, {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    });
    const hits = searchData?.response?.sections?.[0]?.hits || searchData?.response?.hits || [];
    for (const h of hits) {
      if (h?.result) addGeniusAlbum(h.result);
    }
  } catch (_) {}

  return out;
}

async function fetchArchivedAlbums(artistName) {
  if (!artistName) return [];
  const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9а-яё]/gi, '').trim();
  const targetNorm = norm(artistName);
  const archived = [];
  const seenTitles = new Set();

  try {
    const mbUrl = `https://musicbrainz.org/ws/2/release-group?query=artist:%22${encodeURIComponent(artistName)}%22+AND+(type:album+OR+type:ep)&fmt=json&limit=50`;
    const mbData = await httpGetJson(mbUrl, 5000, {
      'User-Agent': 'EclipseMusic/1.0.0 (contact@eclipsemusic.app)',
      'Accept': 'application/json'
    });

    if (mbData && Array.isArray(mbData['release-groups'])) {
      for (const rg of mbData['release-groups']) {
        if (!rg || !rg.title || !rg.id) continue;
        const cTitle = norm(rg.title);
        if (!cTitle || seenTitles.has(cTitle)) continue;

        const credits = Array.isArray(rg['artist-credit']) ? rg['artist-credit'] : [];
        const matchesArtist = credits.some(c => c && (norm(c.name) === targetNorm || norm(c.artist?.name) === targetNorm)) || credits.length === 0;
        if (!matchesArtist) continue;

        seenTitles.add(cTitle);
        const year = rg['first-release-date'] ? rg['first-release-date'].slice(0, 4) : '';
        const cover = `https://coverartarchive.org/release-group/${rg.id}/front-250`;
        archived.push({
          id: `mb_${rg.id}`,
          title: rg.title,
          artist: artistName,
          cover: cover,
          year: year,
          trackCount: rg.count || 0,
          recordType: (rg['primary-type'] || 'album').toLowerCase(),
          source: 'musicbrainz-archive',
          isArchived: true
        });
      }
    }
  } catch (_) {}

  try {
    const iaUrl = `https://archive.org/advancedsearch.php?q=creator:(%22${encodeURIComponent(artistName)}%22)%20AND%20mediatype:(audio)&fl[]=identifier,title,year,publicdate,creator&rows=25&output=json`;
    const iaData = await httpGetJson(iaUrl, 4500, {
      'User-Agent': 'EclipseMusic/1.0.0 (contact@eclipsemusic.app)',
      'Accept': 'application/json'
    });

    if (iaData && iaData.response && Array.isArray(iaData.response.docs)) {
      for (const doc of iaData.response.docs) {
        if (!doc || !doc.title || !doc.identifier) continue;
        let cleanTitle = doc.title.replace(new RegExp(`^${artistName}\\s*[-–—:]\\s*`, 'i'), '').trim();
        const cTitle = norm(cleanTitle);
        if (!cTitle || seenTitles.has(cTitle)) continue;

        seenTitles.add(cTitle);
        const year = doc.year ? String(doc.year) : (doc.publicdate ? String(doc.publicdate).slice(0, 4) : '');
        const cover = `https://archive.org/services/img/${doc.identifier}`;
        archived.push({
          id: `ia_${doc.identifier}`,
          title: cleanTitle,
          artist: artistName,
          cover: cover,
          year: year,
          trackCount: 0,
          recordType: 'album',
          source: 'internet-archive',
          isArchived: true
        });
      }
    }
  } catch (_) {}

  try {
    const itUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&limit=25`;
    const itData = await fetchItunesJson(itUrl).catch(() => null);
    if (itData && Array.isArray(itData.results)) {
      for (const alb of itData.results) {
        if (!alb || !alb.collectionName || !alb.collectionId) continue;
        const cTitle = norm(alb.collectionName);
        if (!cTitle || seenTitles.has(cTitle)) continue;
        if (norm(alb.artistName) !== targetNorm && !norm(alb.artistName).includes(targetNorm)) continue;

        seenTitles.add(cTitle);
        const year = alb.releaseDate ? alb.releaseDate.slice(0, 4) : '';
        const cover = alb.artworkUrl100 ? alb.artworkUrl100.replace('100x100', '600x600') : '';
        archived.push({
          id: String(alb.collectionId),
          title: alb.collectionName,
          artist: artistName,
          cover: cover,
          year: year,
          trackCount: alb.trackCount || 0,
          recordType: 'album',
          source: 'itunes',
          isArchived: false
        });
      }
    }
  } catch (_) {}

  return archived;
}

async function fetchLastFmArtistPhotos(artistName) {
  const clean = (artistName || '').trim();
  if (!clean || !getConfiguredLastFmApiKey()) return [];
  try {
    const artistSlug = encodeURIComponent(clean).replace(/%20/g, '+');
    const fetched = await fetchHtmlWithRedirects(`https://www.last.fm/music/${artistSlug}/+images`, 4, 6000);
    const html = (fetched && fetched.body) ? fetched.body : '';
    if (!html) return [];
    const urls = [];
    const seenHashes = new Set();
    const re = /(?:lastfm\.freetls\.fastly\.net\/i\/u\/(?:avatar170s|300x300|ar0|770x0|300x300)\/|\/\+images\/)([a-f0-9]{32})/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      const hash = m[1].toLowerCase();
      if (!hash || hash === '2a96cbd8b46e442fc41c2b86b821562f' || seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      urls.push(`https://lastfm.freetls.fastly.net/i/u/770x0/${hash}.jpg`);
      if (urls.length >= 8) break;
    }
    return urls;
  } catch (_) {
    return [];
  }
}

async function fetchArtistInfo(artistName, hintTrack = '') {
  const cleanName = (artistName || '').replace(/ - Topic|VEVO|Official|Records/gi, '').trim();
  if (!cleanName) {
    return { name: '', bio: '', avatar: '', banner: '', albums: [], isVerified: false, isKnownArtist: false, fans: 0, monthlyListeners: '', tracks: [] };
  }
  const norm = (s) => (s || '').toLowerCase().trim();
  const normClean = norm(cleanName);
  const cacheKey = (cleanName + '::' + (hintTrack || '')).toLowerCase();
  if (artistCache.has(cacheKey)) return artistCache.get(cacheKey);

  let bio = '';
  let avatar = '';
  let banner = '';
  let isVerified = false;
  let isKnownArtist = false;
  let fansCount = 0;
  let monthlyListeners = '';
  let tracks = [];
  let albums = [];
  let resolvedName = cleanName;

  const geniusArt = await fetchGeniusArtistArt(cleanName, hintTrack).catch(() => null);
  if (geniusArt && geniusArt.banner) {
    banner = geniusArt.banner;
  }
  if (!avatar && geniusArt && geniusArt.avatar) {
    avatar = geniusArt.avatar;
  }

  let artistMatch = null;
  try {
    const dzSearchUrl = `https://api.deezer.com/search/artist?q=${encodeURIComponent(cleanName)}&limit=10`;
    const dzRes = await new Promise((resolve) => {
      https.get(dzSearchUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 4500 }, (dRes) => {
        let d = '';
        dRes.on('data', c => d += c);
        dRes.on('end', () => {
          try { resolve(JSON.parse(d)); } catch (_) { resolve(null); }
        });
      }).on('error', () => resolve(null));
    });

    const candidates = (dzRes && Array.isArray(dzRes.data)) ? dzRes.data : [];
    const matchingCandidates = candidates.filter(c => c && norm(c.name) === normClean);

    if (matchingCandidates.length === 1) {
      artistMatch = matchingCandidates[0];
    } else if (matchingCandidates.length > 1) {
      if (hintTrack) {
        const cleanHint = cleanTitleForMatching(hintTrack);
        for (const cand of matchingCandidates) {
          try {
            const candTop = await new Promise((resolve) => {
              https.get(`https://api.deezer.com/artist/${cand.id}/top?limit=25`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 4000 }, (tRes) => {
                let d = '';
                tRes.on('data', c => d += c);
                tRes.on('end', () => {
                  try { resolve(JSON.parse(d)); } catch (_) { resolve(null); }
                });
              }).on('error', () => resolve(null));
            });
            const topList = (candTop && Array.isArray(candTop.data)) ? candTop.data : [];
            const hasMatch = topList.some(t => {
              const cTit = cleanTitleForMatching(t.title);
              return cTit && cleanHint && (cTit.includes(cleanHint) || cleanHint.includes(cTit));
            });
            if (hasMatch) {
              artistMatch = cand;
              break;
            }
          } catch (_) {}
        }
      }
      if (!artistMatch) {
        artistMatch = matchingCandidates[0];
      }
    } else if (candidates.length > 0 && norm(candidates[0].name).includes(normClean)) {
      artistMatch = candidates[0];
    }
  } catch (_) {}

  if (artistMatch && artistMatch.id) {
    resolvedName = artistMatch.name || cleanName;
    avatar = artistMatch.picture_xl || artistMatch.picture_big || artistMatch.picture_medium || '';
    banner = avatar;
    fansCount = artistMatch.nb_fan || 0;
    isKnownArtist = true;
    isVerified = fansCount > 30000;

    try {
      const topData = await new Promise((resolve) => {
        https.get(`https://api.deezer.com/artist/${artistMatch.id}/top?limit=100`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 5000 }, (res) => {
          let d = '';
          res.on('data', c => d += c);
          res.on('end', () => {
            try { resolve(JSON.parse(d)); } catch (_) { resolve(null); }
          });
        }).on('error', () => resolve(null));
      });

      if (topData && Array.isArray(topData.data)) {
        const filtered = topData.data.filter(t => t && (t.artist?.id === artistMatch.id || (t.contributors || []).some(c => c && c.id === artistMatch.id)));
        tracks = filtered.map(item => {
          const dur = item.duration || 180;
          const cover = item.album?.cover_xl || item.album?.cover_big || item.album?.cover_medium || avatar;
          return {
            id: `dz_${item.id}`,
            title: item.title || 'untitled',
            artist: item.artist?.name || resolvedName,
            duration: dur,
            durationMs: dur * 1000,
            thumbnail: cover,
            url: `https://www.youtube.com/results?search_query=${encodeURIComponent((item.artist?.name || resolvedName) + ' - ' + (item.title || '') + ' official audio')}`,
            searchQuery: `${item.artist?.name || resolvedName} - ${item.title || ''} official audio`,
            platform: 'youtube',
            isCached: false,
            isExplicit: Boolean(item.explicit_lyrics || item.explicit_content_lyrics === 1 || item.explicit_content_lyrics || isTextExplicit(item.title || ''))
          };
        });
      }

      const albData = await new Promise((resolve) => {
        https.get(`https://api.deezer.com/artist/${artistMatch.id}/albums?limit=40`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 4500 }, (res) => {
          let d = '';
          res.on('data', c => d += c);
          res.on('end', () => {
            try { resolve(JSON.parse(d)); } catch (_) { resolve(null); }
          });
        }).on('error', () => resolve(null));
      });
      if (albData && Array.isArray(albData.data)) {
        albums = albData.data
          .filter(a => a && a.title && (a.artist?.id === artistMatch.id || norm(a.artist?.name || artistMatch.name) === normClean))
          .map(a => ({
            id: String(a.id),
            title: a.title,
            artist: artistMatch.name,
            cover: upgradeArtworkUrl(a.cover_xl || a.cover_big || a.cover_medium || ''),
            year: a.release_date ? a.release_date.slice(0, 4) : '',
            trackCount: a.nb_tracks || 0,
            source: 'deezer'
          }));
      }
    } catch (_) {}
  } else {
    const ytmTracks = await searchYtmTracks(cleanName, 25).catch(() => []);
    const filteredYtm = (ytmTracks || []).filter(t => {
      const a = (t.artist || '').toLowerCase().trim();
      const target = cleanName.toLowerCase().trim();
      if (a === target) return true;
      const tokens = a.split(/[,&\/]|feat\.?|ft\.?/i).map(s => s.trim());
      return tokens.includes(target);
    });
    if (filteredYtm.length >= 4) {
      tracks = filteredYtm;
    }

    if (tracks.length < 4) {
      try {
        const itunesSearchSongsUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(cleanName)}&entity=song&limit=30`;
        const itunesSongsData = await fetchItunesJson(itunesSearchSongsUrl).catch(() => null);
        if (itunesSongsData && Array.isArray(itunesSongsData.results)) {
          const itTracks = itunesSongsData.results
            .filter(item => item && item.wrapperType === 'track')
            .map(item => {
              const dur = Math.round((item.trackTimeMillis || 0) / 1000);
              const cover = item.artworkUrl100 ? item.artworkUrl100.replace('100x100', '600x600') : '';
              return {
                id: `it_${item.trackId}`,
                title: item.trackName || 'untitled',
                artist: item.artistName || resolvedName,
                duration: dur,
                durationMs: item.trackTimeMillis || dur * 1000,
                thumbnail: cover,
                url: `https://www.youtube.com/results?search_query=${encodeURIComponent((item.artistName || resolvedName) + ' - ' + (item.trackName || '') + ' official audio')}`,
                searchQuery: `${item.artistName || resolvedName} - ${item.trackName || ''} official audio`,
                platform: 'youtube',
                isCached: false,
                isExplicit: Boolean(item.trackExplicitness === 'explicit' || isTextExplicit(item.trackName || ''))
              };
            });
          if (itTracks.length > 0) {
            tracks = itTracks;
          }
        }
      } catch (_) {}
    }

    if (tracks.length < 4) {
      try {
        const directResults = await directYoutubeSearch(`${cleanName} official audio`, true).catch(() => []);
        if (directResults && directResults.length > 0) {
          tracks = directResults;
        }
      } catch (_) {}
    }
  }

  bio = await fetchMusicBio(cleanName);

  try {
    const [geniusAlbums, extraAlbums] = await Promise.all([
      (!hintTrack || geniusArt?.id) ? fetchGeniusArtistAlbums(resolvedName || cleanName, geniusArt?.id).catch(() => []) : Promise.resolve([]),
      albums.length === 0 ? fetchArchivedAlbums(resolvedName || cleanName).catch(() => []) : Promise.resolve([])
    ]);
    const existingTitles = new Set(albums.map(a => (a.title || '').toLowerCase().replace(/[^a-z0-9а-яё]/gi, '').trim()));
    for (const galb of [...(extraAlbums || []), ...(geniusAlbums || [])]) {
      const normT = (galb.title || '').toLowerCase().replace(/[^a-z0-9а-яё]/gi, '').trim();
      if (normT && !existingTitles.has(normT)) {
        existingTitles.add(normT);
        albums.push(galb);
      }
    }
  } catch (_) {}

  const lfmPhotos = await fetchLastFmArtistPhotos(resolvedName || cleanName).catch(() => []);
  if (!avatar && lfmPhotos.length > 0) {
    avatar = lfmPhotos[0];
  }

  try {
    const hdPhoto = await fetchHighResArtistPhoto(resolvedName);
    if (hdPhoto) {
      if (!avatar) avatar = hdPhoto;
      if (!banner) banner = hdPhoto;
    }
  } catch (_) {}

  const uniqueBanners = lfmPhotos.length > 0
    ? lfmPhotos
    : ((geniusArt?.banner || banner || avatar) ? [geniusArt?.banner || banner || avatar] : []);

  const result = {
    name: resolvedName,
    bio: (bio || '').trim(),
    avatar: avatar || (tracks[0] ? tracks[0].thumbnail : ''),
    banner: banner || uniqueBanners[0] || avatar || (tracks[0] ? tracks[0].thumbnail : ''),
    banners: uniqueBanners,
    albums: albums,
    isVerified: isVerified,
    isKnownArtist: isKnownArtist,
    fans: fansCount,
    monthlyListeners: monthlyListeners,
    tracks: tracks.slice(0, 100)
  };

  artistCache.set(cacheKey, result);
  boundMap(artistCache, 35);
  return result;
}

async function handleLocalTrack(req, res, trackId) {
  const cleanId = cleanTrackId(trackId);
  const filePath = await findCachedFile(cleanId);

  if (!filePath) {
    res.writeHead(404);
    return res.end('File not found in local cache');
  }

  try {
    const stat = await fs.promises.stat(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.opus': 'audio/ogg; codecs=opus',
      '.webm': 'audio/webm',
      '.m4a': 'audio/mp4',
      '.mp3': 'audio/mpeg'
    };
    const contentType = mimeTypes[ext] || 'audio/mpeg';

    if (range) {
      const parsed = parseByteRange(range, fileSize);
      if (!parsed) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }
      const { start, end } = parsed;
      const chunksize = (end - start) + 1;
      const file = fs.createReadStream(filePath, { start, end });
      const head = {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
      };
      res.writeHead(206, head);
      streamFileToResponse(file, res);
    } else {
      const head = {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      };
      res.writeHead(200, head);
      streamFileToResponse(fs.createReadStream(filePath), res);
    }
  } catch (e) {
    res.writeHead(500);
    res.end('Error reading local file');
  }
}

const LIBRARY_MIME_TYPES = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg; codecs=opus',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
  '.weba': 'audio/webm'
};

async function handleLibraryFile(req, res, trackId) {
  const item = libraryIndex[trackId];
  if (!item || !item.file) {
    res.writeHead(404);
    return res.end('File not found in library');
  }

  const filePath = path.join(LIBRARY_DIR, item.file);
  try {
    const stat = await fs.promises.stat(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    const ext = path.extname(filePath).toLowerCase();
    const contentType = LIBRARY_MIME_TYPES[ext] || 'audio/mpeg';

    if (range) {
      const parsed = parseByteRange(range, fileSize);
      if (!parsed) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }
      const { start, end } = parsed;
      const chunksize = (end - start) + 1;
      const file = fs.createReadStream(filePath, { start, end });
      const head = {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
      };
      res.writeHead(206, head);
      streamFileToResponse(file, res);
    } else {
      const head = {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      };
      res.writeHead(200, head);
      streamFileToResponse(fs.createReadStream(filePath), res);
    }
  } catch (e) {
    res.writeHead(404);
    res.end('File not found in library');
  }
}

async function handleDownloadedTrack(req, res, name) {
  const safeName = path.basename(String(name || ''));
  const ext = path.extname(safeName).toLowerCase();
  const dir = getDownloadsDir();
  const filePath = path.join(dir, safeName);

  if (!safeName || !AUDIO_EXTENSIONS.has(ext) || path.dirname(filePath) !== dir) {
    res.writeHead(404);
    return res.end('File not found in downloads');
  }

  try {
    const stat = await fs.promises.stat(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    const contentType = LIBRARY_MIME_TYPES[ext] || 'audio/mpeg';

    if (range) {
      const parsed = parseByteRange(range, fileSize);
      if (!parsed) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }
      const { start, end } = parsed;
      const chunksize = (end - start) + 1;
      const file = fs.createReadStream(filePath, { start, end });
      const head = {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
      };
      res.writeHead(206, head);
      streamFileToResponse(file, res);
    } else {
      const head = {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      };
      res.writeHead(200, head);
      streamFileToResponse(fs.createReadStream(filePath), res);
    }
  } catch (e) {
    res.writeHead(404);
    res.end('File not found in downloads');
  }
}

const GV_UA = {
  IOS: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
  ANDROID_VR: 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  ANDROID_MUSIC: 'com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 14; en_US; sdk_gphone64_x86_64 Build/UE1A.230829.036) gzip',
  TV: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36',
  ANDROID_TESTSUITE: 'com.google.android.youtube/1.9 (Linux; U; Android 11; en_US) gzip',
  ANDROID: 'com.google.android.youtube/19.44.38 (Linux; U; Android 14; en_US; sdk_gphone64_x86_64 Build/UE1A.230829.036) gzip',
  WEB: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};
function googleVideoUserAgent(parsed) {
  const c = (parsed && parsed.searchParams && parsed.searchParams.get('c') || '').toUpperCase();
  if (c === 'ANDROID_MUSIC') return GV_UA.ANDROID_MUSIC;
  if (c === 'ANDROID_VR') return GV_UA.ANDROID_VR;
  if (c.startsWith('TVHTML5')) return GV_UA.TV;
  if (c === 'ANDROID_TESTSUITE') return GV_UA.ANDROID_TESTSUITE;
  if (c.startsWith('ANDROID')) return GV_UA.ANDROID;
  if (c === 'WEB' || c === 'WEB_REMIX' || c === 'MWEB') return GV_UA.WEB;
  return GV_UA.IOS;
}







const ytContentLengthByUrl = new Map();

async function handleGoogleVideoChunkedProxy(req, res, targetUrl, initialUrl, options = {}) {
  let parsed;
  try { parsed = new URL(targetUrl); } catch (_) { res.writeHead(400); return res.end('Invalid url'); }
  const ua = googleVideoUserAgent(parsed);
  const CHUNK = 512 * 1024;
  const mime = (parsed.searchParams.get('mime') || 'audio/mp4').replace(/%2F/i, '/');
  let total = parseInt(parsed.searchParams.get('clen') || '0', 10) || ytContentLengthByUrl.get(targetUrl) || 0;

  const isHead = req.method === 'HEAD';
  const rm = isHead ? null : /bytes=(\d*)-(\d*)/i.exec(req.headers.range || '');
  let start = rm && rm[1] !== '' ? parseInt(rm[1], 10) : 0;
  let reqEnd = rm && rm[2] !== '' ? parseInt(rm[2], 10) : null;
  const hadRange = Boolean(rm);

  let aborted = false;
  let curReq = null;
  let curPr = null;
  let totalStreamed = 0;
  let totalUpstreamBytes = 0;
  let recordedDiagnostics = false;
  const isUpgradeReq = (options && options.isUpgrade) || /[?&]upgrade=1(?:&|$)/.test(req.url || '');
  const reqCategory = req.headers['x-eclipse-prefetch'] ? 'prefetch' : (isUpgradeReq ? 'mvUpgrade' : 'playback');
  const activeAbortFns = new Set();
  const onClientClose = () => {
    if (!res.writableEnded) {
      aborted = true;
      try { curReq && curReq.destroy(); } catch (_) {}
      try { curPr && curPr.destroy(); } catch (_) {}
      for (const fn of activeAbortFns) {
        try { fn(); } catch (_) {}
      }
      activeAbortFns.clear();
      if (!recordedDiagnostics && isUpgradeReq && (totalUpstreamBytes > 0 || totalStreamed > 0)) {
        recordedDiagnostics = true;
        networkDiagnostics.recordUpgradeBytes({
          bytes: Math.max(totalUpstreamBytes, totalStreamed),
          status: 'aborted'
        });
      }
    }
  };
  res.on('close', onClientClose);
  req.on('aborted', onClientClose);

  const { validateMediaTargetUrl } = require('./ssrf-guard');
  const forwardCookie = options && options.forwardHeaders && options.forwardHeaders.cookie;

  const parseContentRange = (header) => {
    if (!header || typeof header !== 'string') return null;
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(header.trim());
    if (!m) return null;
    const crStart = Number(m[1]);
    const crEnd = Number(m[2]);
    const crTotal = m[3] === '*' ? null : Number(m[3]);
    if (!Number.isSafeInteger(crStart) || !Number.isSafeInteger(crEnd) || crStart < 0 || crEnd < crStart) return null;
    if (crTotal !== null && (!Number.isSafeInteger(crTotal) || crTotal <= 0 || crEnd >= crTotal)) return null;
    return { start: crStart, end: crEnd, total: crTotal };
  };

  const readExactChunk = (pr, expectedLen) => new Promise((resolve, reject) => {
    if (aborted) {
      try { pr.destroy(); } catch (_) {}
      return reject(new Error('aborted'));
    }
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let ended = false;
    const cleanup = () => {
      activeAbortFns.delete(onAbort);
      pr.removeListener('data', onData);
      pr.removeListener('end', onEnd);
      pr.removeListener('close', onClose);
      pr.removeListener('error', onError);
      pr.removeListener('aborted', onAborted);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { pr.destroy(); } catch (_) {}
      reject(err);
    };
    const onAbort = () => fail(new Error('aborted'));
    const onData = (d) => {
      totalUpstreamBytes += d.length;
      if (aborted) return fail(new Error('aborted'));
      totalBytes += d.length;
      if (totalBytes > expectedLen) {
        return fail(new Error(`chunk overflow: ${totalBytes} > ${expectedLen}`));
      }
      chunks.push(d);
    };
    const onEnd = () => {
      ended = true;
      if (settled) return;
      if (totalBytes !== expectedLen) {
        return fail(new Error(`short chunk: ${totalBytes} !== ${expectedLen}`));
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };
    const onClose = () => {
      if (!ended) fail(new Error(`truncated chunk: ${totalBytes} < ${expectedLen}`));
    };
    const onError = (err) => fail(err || new Error('chunk stream error'));
    const onAborted = () => fail(new Error('upstream chunk aborted'));

    activeAbortFns.add(onAbort);
    pr.on('data', onData);
    pr.on('end', onEnd);
    pr.on('close', onClose);
    pr.on('error', onError);
    pr.on('aborted', onAborted);
  });

  const fetchChunk = (pos, end, useQuery, urlStr, curPinnedIp) => new Promise((resolve, reject) => {
    if (aborted) return reject(new Error('aborted'));
    let u = urlStr;
    let uParsed;
    try { uParsed = new URL(urlStr); } catch (err) { return reject(err); }
    const headers = { 'User-Agent': ua, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.9' };
    if (forwardCookie) headers['Cookie'] = forwardCookie;
    if (useQuery) {
      uParsed.searchParams.set('range', `${pos}-${end}`);
      u = uParsed.toString();
    } else {
      headers['Range'] = `bytes=${pos}-${end}`;
    }
    const defaultClient = uParsed.protocol === 'https:' ? https : http;
    const client = (options && options.httpClient) || defaultClient;
    const reqOpts = { method: 'GET', headers, timeout: 20000 };
    if (!options || !options.httpClient) {
      reqOpts.agent = false;
    }
    if (curPinnedIp && net.isIP(curPinnedIp)) {
      reqOpts.lookup = (_hostname, _opts, callback) => {
        const cb = typeof _opts === 'function' ? _opts : callback;
        const family = net.isIP(curPinnedIp);
        if (typeof _opts === 'object' && _opts && _opts.all) {
          return cb(null, [{ address: curPinnedIp, family }]);
        }
        return cb(null, curPinnedIp, family);
      };
    } else {
      reqOpts.family = 4;
    }
    let settled = false;
    const r = client.request(u, reqOpts, (pr) => {
      activeAbortFns.delete(onAbort);
      if (settled) {
        try { pr.destroy(); } catch (_) {}
        return;
      }
      settled = true;
      if ([301, 302, 303, 307, 308].includes(pr.statusCode) && pr.headers.location) {
        pr.resume();
        return resolve({ redirect: new URL(pr.headers.location, u).toString(), statusCode: pr.statusCode });
      }
      resolve({ pr });
    });
    const onAbort = () => {
      if (settled) return;
      settled = true;
      activeAbortFns.delete(onAbort);
      try { r.destroy(); } catch (_) {}
      reject(new Error('aborted'));
    };
    activeAbortFns.add(onAbort);
    curReq = r;
    r.on('timeout', () => r.destroy(new Error('chunk timeout')));
    r.on('error', (err) => {
      activeAbortFns.delete(onAbort);
      if (settled) return;
      settled = true;
      reject(err);
    });
    r.end();
  });

  const getChunk = async (pos, end, state, { expectedTotal = 0, isProbe = false } = {}) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const useQuery of [false, true]) {
        if (aborted) throw new Error('aborted');
        let out;
        try { out = await fetchChunk(pos, end, useQuery, state.url, state.pinnedIp); } catch (e) {
          if (aborted || (e && e.message === 'aborted')) throw new Error('aborted');
          continue;
        }
        let redirs = 0;
        while (out && out.redirect && redirs < 5) {
          if (aborted) throw new Error('aborted');
          redirs++;
          const nextUrl = out.redirect;
          const check = await validateMediaTargetUrl(nextUrl, { allowSelfMedia: false, lookup: options && options.lookup });
          if (!check.ok) { out = null; break; }
          state.url = nextUrl;
          state.pinnedIp = check.pinnedAddress || null;
          if ([301, 302, 307, 308].includes(out.statusCode)) {
            gvRedirectCache.set(initialUrl, nextUrl);
            boundMap(gvRedirectCache, 100);
          }
          try { out = await fetchChunk(pos, end, useQuery, state.url, state.pinnedIp); } catch (e) {
            if (aborted || (e && e.message === 'aborted')) throw new Error('aborted');
            out = null;
            break;
          }
        }
        if (!out || !out.pr) continue;
        const pr = out.pr;
        curPr = pr;

        if (pr.statusCode === 200) {
          const cl = parseInt(pr.headers['content-length'] || '0', 10) || 0;
          const expectedSliceLen = end - pos + 1;
          if (isProbe) {
            return { statusCode: 200, pr, contentLength: cl, fromQuery: useQuery };
          }
          if (useQuery && cl > 0 && (expectedTotal > 0 ? cl === expectedSliceLen : cl <= expectedSliceLen) && (total === 0 || (pos === 0 ? cl <= total : cl < total))) {
            try {
              const buffer = await readExactChunk(pr, cl);
              curPr = null;
              return { statusCode: 206, cr: { start: pos, end: pos + cl - 1, total: total || null }, buffer };
            } catch (e) {
              curPr = null;
              if (aborted || (e && e.message === 'aborted')) throw new Error('aborted');
              continue;
            }
          }
          if (pos > 0 || useQuery) {
            try { pr.destroy(); } catch (_) {}
            curPr = null;
            continue;
          }
          return { statusCode: 200, pr, contentLength: cl, fromQuery: useQuery };
        }

        if (pr.statusCode === 416) {
          try { pr.resume(); } catch (_) {}
          curPr = null;
          if (isProbe || pos === start) return { statusCode: 416 };
          if (!total && pos > start) return { statusCode: 416, eof: true };
          continue;
        }

        if (pr.statusCode === 206) {
          const cr = parseContentRange(pr.headers['content-range']);
          let valid = Boolean(cr && cr.start === pos);
          if (valid && expectedTotal > 0) {
            if (cr.total !== null && cr.total !== expectedTotal) valid = false;
            if (!isProbe && cr.end !== end) valid = false;
            if (isProbe && (cr.end < pos || cr.end > end)) valid = false;
          } else if (valid) {
            if (cr.end < pos || cr.end > end) valid = false;
          }
          const expectedLen = cr ? (cr.end - cr.start + 1) : 0;
          if (valid && pr.headers['content-length'] !== undefined) {
            const cl = Number(pr.headers['content-length']);
            if (!Number.isSafeInteger(cl) || cl !== expectedLen) valid = false;
          }
          if (!valid) {
            try { pr.destroy(); } catch (_) {}
            curPr = null;
            continue;
          }
          if (isProbe) {
            return { statusCode: 206, pr, cr, contentLength: expectedLen };
          }
          try {
            const buffer = await readExactChunk(pr, expectedLen);
            curPr = null;
            return { statusCode: 206, cr, buffer };
          } catch (e) {
            curPr = null;
            if (aborted || (e && e.message === 'aborted')) throw new Error('aborted');
            continue;
          }
        }

        try { pr.resume(); } catch (_) {}
        curPr = null;
      }
    }
    throw new Error('chunk refused');
  };

  const state = { url: targetUrl, pinnedIp: options && options.pinnedIp };
  const proxyStartMs = Date.now();
  try {
    if (!total) {
      const probe = await getChunk(start, start + 1, state, { expectedTotal: 0, isProbe: true });
      if (probe.statusCode === 416) {
        res.writeHead(416, { 'Content-Range': 'bytes */*', 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }
      try { probe.pr && probe.pr.destroy(); } catch (_) {}
      curPr = null;
      if (probe.statusCode === 206 && probe.cr && probe.cr.total) {
        total = probe.cr.total;
      } else if (probe.statusCode === 200 && !probe.fromQuery && probe.contentLength > 0) {
        total = probe.contentLength;
      }
      if (total > 0) {
        ytContentLengthByUrl.set(targetUrl, total);
        boundMap(ytContentLengthByUrl, 500);
      }
    }
    if (total && start >= total) { res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Access-Control-Allow-Origin': '*' }); return res.end(); }
    let finalEnd = total ? Math.min(reqEnd === null ? total - 1 : reqEnd, total - 1) : (reqEnd === null ? start + CHUNK * 64 : reqEnd);

    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
    };
    if (total) headers['Content-Length'] = String(finalEnd - start + 1);
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      return res.end();
    }

    const writeBuf = async (buf) => {
      if (!buf || buf.length === 0 || aborted) return;
      totalStreamed += buf.length;
      if (!res.write(buf)) {
        await new Promise((resolve) => {
          const onDrain = () => { res.removeListener('close', onClose); resolve(); };
          const onClose = () => { res.removeListener('drain', onDrain); resolve(); };
          res.once('drain', onDrain);
          res.once('close', onClose);
        });
      }
    };

    let pos = start;
    let first = true;
    totalStreamed = 0;
    const bufferedChunks = [];
    let bufferedBytes = 0;
    while (pos <= finalEnd && !aborted) {
      const end = Math.min(pos + CHUNK - 1, finalEnd);
      let chunkRes;
      try { chunkRes = await getChunk(pos, end, state, { expectedTotal: total, isProbe: false }); }
      catch (e) {
        if (aborted || (e && e.message === 'aborted')) return;
        if (first) {
          evictStreamCache(initialUrl);
          evictStreamCache(targetUrl);
          if (!res.headersSent) {
            res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
            res.end('Proxy error');
            return;
          }
        }
        try { res.destroy(); } catch (_) {}
        return;
      }

      if (chunkRes.statusCode === 416) {
        if (chunkRes.eof) break;
        if (first && bufferedBytes === 0) {
          res.writeHead(416, { 'Content-Range': total ? `bytes */${total}` : 'bytes */*', 'Access-Control-Allow-Origin': '*' });
          return res.end();
        }
        break;
      }

      if (chunkRes.statusCode === 200) {
        const pr = chunkRes.pr;
        if (!total && !chunkRes.fromQuery && chunkRes.contentLength > 0) {
          total = chunkRes.contentLength;
          ytContentLengthByUrl.set(targetUrl, total);
          boundMap(ytContentLengthByUrl, 500);
          finalEnd = Math.min(reqEnd === null ? total - 1 : reqEnd, total - 1);
        }
        const maxBytesToSend = (total || reqEnd !== null) ? (finalEnd - start + 1) : Infinity;
        const mustBuffer200 = first && hadRange && !total && reqEnd === null;
        if (first && !mustBuffer200) {
          if (hadRange) {
            const actualEnd = total ? finalEnd : finalEnd;
            headers['Content-Length'] = String(actualEnd - start + 1);
            headers['Content-Range'] = `bytes ${start}-${actualEnd}/${total ? total : '*'}`;
            res.writeHead(206, headers);
          } else {
            if (total) headers['Content-Length'] = String(total);
            res.writeHead(200, headers);
          }
          first = false;
        }
        let got = 0;
        let ended = false;
        let streamError = false;
        await new Promise((resolve) => {
          const finish = () => {
            res.removeListener('close', onClose);
            activeAbortFns.delete(onClose);
            resolve();
          };
          const onClose = () => { try { pr.destroy(); } catch (_) {} finish(); };
          activeAbortFns.add(onClose);
          pr.on('data', (d) => {
            totalUpstreamBytes += d.length;
            if (aborted || got >= maxBytesToSend) {
              try { pr.destroy(); } catch (_) {}
              return finish();
            }
            const remaining = maxBytesToSend - got;
            const slice = d.length > remaining ? d.subarray(0, remaining) : d;
            got += slice.length;
            if (mustBuffer200) {
              bufferedChunks.push(slice);
              bufferedBytes += slice.length;
            } else {
              totalStreamed += slice.length;
              if (!res.write(slice)) { pr.pause(); res.once('drain', () => pr.resume()); }
            }
            if (got >= maxBytesToSend) {
              ended = true;
              try { pr.destroy(); } catch (_) {}
              finish();
            }
          });
          pr.on('end', () => { ended = true; finish(); });
          pr.on('close', () => { if (!ended) streamError = true; finish(); });
          pr.on('error', () => { streamError = true; finish(); });
          pr.on('aborted', () => { streamError = true; finish(); });
          res.once('close', onClose);
        });
        curPr = null;
        if (aborted) return;
        const expected200 = chunkRes.contentLength > 0 ? Math.min(chunkRes.contentLength, maxBytesToSend) : maxBytesToSend;
        if (streamError || (Number.isFinite(expected200) && got < expected200)) {
          evictStreamCache(initialUrl);
          evictStreamCache(targetUrl);
          if (first && !res.headersSent) {
            res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
            res.end('Proxy error');
            return;
          }
          try { res.destroy(); } catch (_) {}
          return;
        }
        break;
      }

      if (!total && chunkRes.cr && chunkRes.cr.total) {
        total = chunkRes.cr.total;
        ytContentLengthByUrl.set(targetUrl, total);
        boundMap(ytContentLengthByUrl, 500);
        finalEnd = Math.min(reqEnd === null ? total - 1 : reqEnd, total - 1);
      }
      const buf = chunkRes.buffer;
      if (first && hadRange && !total) {
        if (buf.length > 0) {
          bufferedChunks.push(buf);
          bufferedBytes += buf.length;
        }
        if (buf.length === 0) { evictStreamCache(initialUrl); evictStreamCache(targetUrl); break; }
        pos += buf.length;
        if (buf.length < (end - (pos - buf.length) + 1)) break;
        continue;
      }
      if (first) {
        if (hadRange) {
          headers['Content-Length'] = String(finalEnd - start + 1);
          headers['Content-Range'] = `bytes ${start}-${finalEnd}/${total}`;
          res.writeHead(206, headers);
        } else {
          if (total) headers['Content-Length'] = String(total);
          res.writeHead(200, headers);
        }
        first = false;
        for (const b of bufferedChunks) {
          await writeBuf(b);
          if (aborted) return;
        }
        bufferedChunks.length = 0;
        bufferedBytes = 0;
      }
      await writeBuf(buf);
      if (aborted) return;
      if (buf.length === 0) { evictStreamCache(initialUrl); evictStreamCache(targetUrl); break; }
      pos += buf.length;
      if (!total && buf.length < (end - (pos - buf.length) + 1)) break;
    }
    if (aborted) return;
    if (first && hadRange) {
      if (bufferedBytes === 0) {
        evictStreamCache(initialUrl);
        evictStreamCache(targetUrl);
        if (!res.headersSent) {
          res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
          res.end('Proxy error');
        }
        return;
      }
      const actualEnd = start + bufferedBytes - 1;
      const totalOrStar = total ? String(total) : '*';
      headers['Content-Length'] = String(bufferedBytes);
      headers['Content-Range'] = `bytes ${start}-${actualEnd}/${totalOrStar}`;
      res.writeHead(206, headers);
      first = false;
      for (const b of bufferedChunks) {
        await writeBuf(b);
        if (aborted) return;
      }
      bufferedChunks.length = 0;
      bufferedBytes = 0;
    }
    if (!recordedDiagnostics) {
      recordedDiagnostics = true;
      if (isUpgradeReq) {
        networkDiagnostics.recordUpgradeBytes({ bytes: totalStreamed, status: 'completed' });
      } else {
        networkDiagnostics.recordProxyRequest({
          cacheHit: false,
          upstreamStatus: hadRange ? 206 : 200,
          ttfbMs: Date.now() - proxyStartMs,
          bytes: totalStreamed,
          category: reqCategory
        });
      }
    }
    if (!res.writableEnded) res.end();
  } catch (e) {
    if (aborted || (e && e.message === 'aborted')) return;
    evictStreamCache(initialUrl);
    if (!res.headersSent) { res.writeHead(502, { 'Access-Control-Allow-Origin': '*' }); res.end('Proxy error'); }
    else { try { res.destroy(); } catch (_) {} }
  } finally {
    res.removeListener('close', onClientClose);
    req.removeListener('aborted', onClientClose);
  }
}

const gvRedirectCache = new Map();

async function handleAudioProxy(req, res, targetUrl, redirectsLeft = 5, origUrl = null, options = {}) {
  const initialUrl = origUrl || targetUrl;
  if (!targetUrl) {
    res.writeHead(400);
    return res.end('Missing url');
  }
  try {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (e) {
      res.writeHead(400);
      return res.end('Invalid url');
    }
    if (redirectsLeft === 5 && gvRedirectCache.has(targetUrl)) {
      targetUrl = gvRedirectCache.get(targetUrl);
      try {
        parsed = new URL(targetUrl);
      } catch (e) {
        res.writeHead(400);
        return res.end('Invalid url');
      }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      res.writeHead(400);
      return res.end('Unsupported protocol');
    }
    const { validateMediaTargetUrl } = require('./ssrf-guard');
    const ssrfCheck = await validateMediaTargetUrl(targetUrl, { allowSelfMedia: false, lookup: options.lookup });
    if (!ssrfCheck.ok) {
      res.writeHead(403);
      return res.end(ssrfCheck.reason || 'Blocked target');
    }

    const defaultClient = parsed.protocol === 'https:' ? https : http;
    const client = (options && options.httpClient) || defaultClient;
    const hostLower = parsed.hostname.toLowerCase();
    const forward = { host: parsed.host };
    for (const key of ['range', 'accept', 'accept-language']) {
      if (req.headers[key] !== undefined) forward[key] = req.headers[key];
    }

    if (hostLower.endsWith('googlevideo.com')) {
      if (!forward['range']) {
        forward['range'] = 'bytes=0-';
      }
      const cParam = (parsed.searchParams.get('c') || '').toUpperCase();
      forward['user-agent'] = googleVideoUserAgent(parsed);
      if ((cParam === 'WEB' || cParam === 'WEB_REMIX' || cParam === 'TVHTML5') && hasYtLoginCookies()) {
        const authHdrs = getYtAuthHeaders();
        if (authHdrs && authHdrs.Cookie) forward['cookie'] = authHdrs.Cookie;
      }
    } else {
      forward['user-agent'] = req.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    }

    const isGv = hostLower.endsWith('googlevideo.com');
    const pinnedIp = ssrfCheck.pinnedAddress;

    // Check generalized seek-aware range cache (supports any contained finite range or complete tail)
    const rangeHdr = forward['range'] || '';
    const proxyStartMs = Date.now();
    const isUpgradeReq = (options && options.isUpgrade) || /[?&]upgrade=1(?:&|$)/.test(req.url || '');
    const reqCategory = req.headers['x-eclipse-prefetch'] ? 'prefetch' : (isUpgradeReq ? 'mvUpgrade' : 'playback');
    const parsedReqRangeForPriority = parseRangeHeader(rangeHdr);
    const isSeekReq = Boolean(parsedReqRangeForPriority && parsedReqRangeForPriority.start > 0);
    const proxyPriority = reqCategory === 'prefetch'
      ? Priority.SPECULATIVE_PRELOAD
      : (isSeekReq ? Priority.PLAYBACK_SEEK : Priority.PLAYBACK_AUDIO);

    if (rangeHdr && req.method === 'GET') {
      const cachedRange = adaptiveRangeCache.get(targetUrl, rangeHdr);
      if (cachedRange) {
        networkDiagnostics.recordProxyRequest({
          cacheHit: true,
          upstreamStatus: 206,
          ttfbMs: Date.now() - proxyStartMs,
          bytes: cachedRange.buffer.length,
          category: reqCategory
        });
        res.writeHead(206, {
          'Content-Type': cachedRange.contentType || 'audio/mp4',
          'Content-Length': String(cachedRange.buffer.length),
          'Content-Range': `bytes ${cachedRange.start}-${cachedRange.end}/${cachedRange.totalLength || '*'}`,
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
        });
        return res.end(cachedRange.buffer);
      }
    }

    if (isGv && (req.method === 'GET' || req.method === 'HEAD')) {
      return handleGoogleVideoChunkedProxy(req, res, targetUrl, initialUrl, {
        ...options,
        pinnedIp,
        forwardHeaders: forward
      });
    }

    const requestOptions = {
      method: req.method,
      headers: forward
    };
    if (isGv) {
      requestOptions.agent = false;
    } else if (parsed.protocol === 'https:') {
      requestOptions.agent = keepAliveHttpsAgent;
    }
    // DNS Pinning: connect directly to validated IP without independent re-lookup to eliminate DNS rebinding
    if (pinnedIp && net.isIP(pinnedIp)) {
      requestOptions.lookup = (_hostname, _opts, callback) => {
        const cb = typeof _opts === 'function' ? _opts : callback;
        const family = net.isIP(pinnedIp);
        if (typeof _opts === 'object' && _opts && _opts.all) {
          return cb(null, [{ address: pinnedIp, family }]);
        }
        return cb(null, pinnedIp, family);
      };
    } else {
      requestOptions.family = 4;
    }

    return networkScheduler.schedule({
      priority: proxyPriority,
      fn: (signal) => new Promise((resolveProxy) => {
        let settled = false;
        const finishProxy = () => {
          if (!settled) {
            settled = true;
            resolveProxy();
          }
        };
        if (signal && signal.aborted) {
          if (!res.headersSent) {
            res.writeHead(499, { 'Access-Control-Allow-Origin': '*' });
            res.end('Aborted');
          }
          return finishProxy();
        }

        const proxyReq = client.request(targetUrl, requestOptions, (proxyRes) => {
          if (res.writableEnded) {
            proxyRes.destroy();
            return finishProxy();
          }
          if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location && redirectsLeft > 0) {
            proxyRes.resume();
            const nextUrl = new URL(proxyRes.headers.location, targetUrl).toString();
            if (isGv && [301, 302, 307, 308].includes(proxyRes.statusCode)) {
              gvRedirectCache.set(initialUrl, nextUrl);
              boundMap(gvRedirectCache, 100);
            }
            finishProxy();
            return handleAudioProxy(req, res, nextUrl, redirectsLeft - 1, initialUrl, options);
          }
          if (proxyRes.statusCode >= 400) {
            evictStreamCache(initialUrl);
            evictStreamCache(targetUrl);
            adaptiveRangeCache.evictUrl(targetUrl);
            networkDiagnostics.recordProxyRequest({
              cacheHit: false,
              upstreamStatus: proxyRes.statusCode,
              ttfbMs: Date.now() - proxyStartMs,
              bytes: 0,
              category: reqCategory
            });
            proxyRes.resume();
            const isExpired = proxyRes.statusCode === 403 || proxyRes.statusCode === 410;
            res.writeHead(isExpired ? 403 : 502, {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Expose-Headers': 'X-Eclipse-Stream-Expired',
              ...(isExpired ? { 'X-Eclipse-Stream-Expired': '1' } : {})
            });
            res.end(isExpired ? 'Upstream stream expired' : 'Upstream error');
            return finishProxy();
          }
          const outHeaders = Object.assign({}, proxyRes.headers);
          delete outHeaders['access-control-allow-origin'];
          delete outHeaders['Access-Control-Allow-Origin'];
          delete outHeaders['access-control-allow-credentials'];
          delete outHeaders['x-frame-options'];
          outHeaders['Access-Control-Allow-Origin'] = '*';
          outHeaders['Access-Control-Allow-Headers'] = '*';
          outHeaders['Access-Control-Expose-Headers'] = 'Content-Length, Content-Range, Accept-Ranges';

          res.writeHead(proxyRes.statusCode || 200, outHeaders);

          const ttfbMs = Date.now() - proxyStartMs;
          const parsedReqRange = parseRangeHeader(rangeHdr);
          const isCacheableRange = proxyRes.statusCode === 206 && parsedReqRange && !parsedReqRange.openEnded && (parsedReqRange.end - parsedReqRange.start + 1) <= 1024 * 1024;
          if (isCacheableRange) {
            const chunks = [];
            const cType = proxyRes.headers['content-type'] || 'audio/mp4';
            const cRange = proxyRes.headers['content-range'] || '';
            const totalLen = cRange.includes('/') ? cRange.split('/')[1] : '*';
            const rangeMatch = /^bytes\s+(\d+)-(\d+)\//i.exec(cRange);
            const spanStart = rangeMatch ? Number(rangeMatch[1]) : parsedReqRange.start;
            proxyRes.on('data', c => {
              chunks.push(c);
              res.write(c);
            });
            proxyRes.on('end', () => {
              const buf = Buffer.concat(chunks);
              adaptiveRangeCache.put(targetUrl, {
                start: spanStart,
                buffer: buf,
                contentType: cType,
                totalLength: totalLen
              });
              networkDiagnostics.recordProxyRequest({
                cacheHit: false,
                upstreamStatus: proxyRes.statusCode,
                ttfbMs,
                bytes: buf.length,
                category: reqCategory
              });
              res.end();
              finishProxy();
            });
            proxyRes.on('aborted', () => {
              evictStreamCache(initialUrl);
              evictStreamCache(targetUrl);
              finishProxy();
            });
            proxyRes.on('error', () => {
              evictStreamCache(initialUrl);
              evictStreamCache(targetUrl);
              try { res.destroy(); } catch (e) {}
              finishProxy();
            });
            return;
          }

          let streamedBytes = 0;
          let recordedNonGv = false;
          const onAbortedOrError = () => {
            if (!recordedNonGv && isUpgradeReq && streamedBytes > 0) {
              recordedNonGv = true;
              networkDiagnostics.recordUpgradeBytes({ bytes: streamedBytes, status: 'aborted' });
            }
          };
          res.on('close', () => {
            if (!res.writableEnded) {
              onAbortedOrError();
              try { proxyReq.destroy(); } catch (_) {}
              try { proxyRes.destroy(); } catch (_) {}
            }
          });
          req.on('aborted', () => {
            onAbortedOrError();
            try { proxyReq.destroy(); } catch (_) {}
            try { proxyRes.destroy(); } catch (_) {}
          });
          proxyRes.on('data', (c) => {
            streamedBytes += c.length;
          });
          proxyRes.on('end', () => {
            if (!recordedNonGv) {
              recordedNonGv = true;
              if (isUpgradeReq) {
                networkDiagnostics.recordUpgradeBytes({ bytes: streamedBytes, status: 'completed' });
              } else {
                networkDiagnostics.recordProxyRequest({
                  cacheHit: false,
                  upstreamStatus: proxyRes.statusCode,
                  ttfbMs,
                  bytes: streamedBytes,
                  category: reqCategory
                });
              }
            }
            finishProxy();
          });
          proxyRes.on('aborted', () => {
            onAbortedOrError();
            evictStreamCache(initialUrl);
            evictStreamCache(targetUrl);
            finishProxy();
          });
          proxyRes.on('error', () => {
            onAbortedOrError();
            evictStreamCache(initialUrl);
            evictStreamCache(targetUrl);
            try { res.destroy(); } catch (e) {}
            finishProxy();
          });
          proxyRes.pipe(res);
        });

        const onAbort = () => {
          try { proxyReq.destroy(new Error('Scheduler aborted')); } catch (_) {}
          finishProxy();
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        proxyReq.setTimeout(120000, () => {
          evictStreamCache(initialUrl);
          proxyReq.destroy(new Error('Proxy timeout'));
        });

        proxyReq.on('error', () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          evictStreamCache(initialUrl);
          evictStreamCache(targetUrl);
          if (!res.headersSent) {
            res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
            res.end('Proxy error');
          } else {
            try { res.destroy(); } catch (err) {}
          }
          finishProxy();
        });

        req.on('error', () => { try { proxyReq.destroy(); } catch (e) {} finishProxy(); });
        req.pipe(proxyReq);
      })
    });
  } catch (e) {
    logger.log('error', '[handleAudioProxy] exception: ' + (e && e.stack || e));
    evictStreamCache(initialUrl);
    if (!res.headersSent) {
      res.writeHead(500, { 'Access-Control-Allow-Origin': '*' });
      res.end('Proxy failed');
    }
  }
}

function defaultDownloadsDir() {
  try { return require('electron').app.getPath('downloads'); } catch (e) { return path.join(os.homedir(), 'Downloads'); }
}

function getDownloadsDir() {
  const dir = resolveDownloadDir() || defaultDownloadsDir();
  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  }
  return dir;
}

function sanitizeFilename(str) {
  return (str || 'track')
  .replace(/[<>:"/\\|?*]/g, '')
  .replace(/\s+/g, ' ')
  .trim();
}

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.flac', '.opus', '.wav', '.ogg', '.oga', '.aac', '.webm', '.weba']);

let downloadsIndex = null;
let downloadsIndexBuiltAt = 0;
const DOWNLOADS_INDEX_TTL = 15000;

async function buildDownloadsIndex() {
  const dir = getDownloadsDir();
  const map = new Map();
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) continue;
      const base = entry.name.slice(0, entry.name.length - ext.length).toLowerCase();
      if (base) map.set(base, entry.name);
    }
  } catch (e) {}
  downloadsIndex = map;
  downloadsIndexBuiltAt = Date.now();
  return map;
}

async function findDownloadedFile(title, artist) {
  if (!title && !artist) return null;
  if (!downloadsIndex || Date.now() - downloadsIndexBuiltAt > DOWNLOADS_INDEX_TTL) {
    await buildDownloadsIndex();
  }
  const key = `${sanitizeFilename(artist || 'unknown artist')} - ${sanitizeFilename(title || 'untitled')}`.toLowerCase();
  let found = downloadsIndex.get(key);
  if (!found && (title || artist)) {
    const sTitle = sanitizeFilename(title || '').toLowerCase();
    for (const [k, v] of downloadsIndex.entries()) {
      if (sTitle && (k.includes(sTitle) || sTitle.includes(k))) {
        found = v;
        break;
      }
    }
  }
  return found || null;
}

async function cleanupDownloadArtifacts(dir, beforeSet, baseName, videoId, chosenExt, keepSuccessFile) {
  try {
    const afterFiles = await fs.promises.readdir(dir);
    const trashExts = new Set(['.webp', '.webm', '.part', '.ytdl', '.temp', '.jpg', '.jpeg', '.png', '.json', '.vtt', '.m4a', '.opus', '.mp4']);
    const chosenExtWithDot = '.' + chosenExt.toLowerCase();

    for (const f of afterFiles) {
      if (beforeSet.has(f)) continue;

      const fileExt = path.extname(f).toLowerCase();
      const belongs = f.startsWith(baseName) || (videoId && f.includes(videoId));
      if (!belongs) continue;

      if (keepSuccessFile && f === `${baseName}${chosenExtWithDot}`) {
        continue;
      }

      if (trashExts.has(fileExt) || !keepSuccessFile) {
        if (fileExt === chosenExtWithDot && keepSuccessFile) {
          continue;
        }
        try {
          await fs.promises.unlink(path.join(dir, f));
        } catch (_) {}
      }
    }
  } catch (_) {}
}

async function downloadCoverTemp(thumbUrl, tmpDir) {
  if (!thumbUrl || typeof thumbUrl !== 'string') return null;
  const targetUrl = upgradeArtworkUrl(thumbUrl) || thumbUrl;
  if (!targetUrl) return null;
  const coverTmp = path.join(tmpDir, 'cover_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.jpg');
  try {
    if (/^https?:\/\//i.test(targetUrl)) {
      const resp = await fetch(targetUrl, { signal: AbortSignal.timeout(10000) });
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!buf || buf.length < 32) return null;
      await fs.promises.writeFile(coverTmp, buf);
      return coverTmp;
    } else if (fs.existsSync(targetUrl)) {
      await fs.promises.copyFile(targetUrl, coverTmp);
      return coverTmp;
    }
  } catch (err) {
    try { if (fs.existsSync(coverTmp)) await fs.promises.unlink(coverTmp); } catch (_) {}
  }
  return null;
}

async function handleDownload(req, res, trackUrl, title, artist, format = 'mp3', quality = '0', startParam = null, endParam = null, raw = false, trackId = null, streamUrlParam = null) {
  trackUrl = normalizeSoundCloudUrl(trackUrl);
  if (!trackUrl && (!title || !artist)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'missing track information' }));
  }

  let start = null;
  if (startParam !== null && startParam !== undefined && startParam !== '') {
    const n = typeof startParam === 'number' ? startParam : parseFloat(startParam);
    if (!isNaN(n)) start = Math.max(0, n);
  }
  let end = null;
  if (endParam !== null && endParam !== undefined && endParam !== '') {
    const n = typeof endParam === 'number' ? endParam : parseFloat(endParam);
    if (!isNaN(n)) end = Math.max(0, n);
  }

  const trimArgs = [];
  if (start !== null || end !== null) {
    const s = start !== null ? start : 0;
    trimArgs.push('--postprocessor-args', 'ffmpeg:-ss ' + s + (end ? ' -to ' + end : ''));
  }

  const isRaw = Boolean(raw);
  const parsedUrl = (req && req.url) ? url.parse(req.url, true) : { query: {} };
  let downloadsDir = getDownloadsDir();
  const customDir = parsedUrl.query && parsedUrl.query.customDir;
  if (customDir) {
    try {
      if (!fs.existsSync(customDir)) {
        fs.mkdirSync(customDir, { recursive: true });
      }
      if (fs.existsSync(customDir)) {
        downloadsDir = customDir;
      }
    } catch (_) {}
  }
  const tmpDir = path.join(downloadsDir, '.tmp');
  if (!fs.existsSync(tmpDir)) {
    try { await fs.promises.mkdir(tmpDir, { recursive: true }); } catch (_) {}
  }

  const thumbUrl = parsedUrl.query && parsedUrl.query.thumbnail;
  let coverTmp = null;
  if (thumbUrl && !isRaw) {
    try {
      coverTmp = await downloadCoverTemp(thumbUrl, tmpDir);
    } catch (_) {}
  }

  const cleanTitle = sanitizeFilename(title || 'untitled');
  const cleanArtist = sanitizeFilename(artist || 'unknown artist');
  const validFormats = ['mp3', 'm4a', 'flac', 'opus', 'wav', 'ogg'];
  const safeFormat = String(format || '').toLowerCase();
  const ext = isRaw ? 'wav' : (validFormats.includes(safeFormat) ? safeFormat : 'mp3');
  const safeQuality = /^\d+$/.test(String(quality)) ? String(quality) : '0';
  const tempName = isRaw ? ('raw_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.wav') : null;
  const outFilename = isRaw ? tempName : `${cleanArtist} - ${cleanTitle}.${ext}`;
  const outPath = isRaw ? path.join(tmpDir, tempName) : path.join(downloadsDir, outFilename);
  const tempTemplate = isRaw ? path.join(tmpDir, tempName.replace(/\.wav$/, '.%(ext)s')) : path.join(downloadsDir, `${cleanArtist} - ${cleanTitle}.%(ext)s`);

  let targetUrl = trackUrl;
  if (!isSafeMediaUrl(targetUrl) || targetUrl.includes('deezer.com')) {
    targetUrl = `ytsearch1:${cleanArtist} ${cleanTitle} official audio`;
  }

  let cleanId = cleanTrackId(trackId);
  if (!cleanId && targetUrl) {
    const vidMatch = String(targetUrl).match(/(?:v=|\/embed\/|\/watch\/|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})/);
    if (vidMatch) cleanId = cleanTrackId(vidMatch[1]);
  }

  const downloadKey = !isRaw ? JSON.stringify([cleanId || targetUrl, cleanArtist, cleanTitle, ext, safeQuality, start, end]) : null;
  if (downloadKey && downloadInFlight.has(downloadKey)) {
    const outcome = await downloadInFlight.get(downloadKey);
    res.writeHead(outcome.status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(outcome.body));
  }

  let resolveDownload;
  const downloadPromise = downloadKey ? new Promise(resolve => { resolveDownload = resolve; }) : null;
  if (downloadKey) downloadInFlight.set(downloadKey, downloadPromise);
  let downloadOutcome = null;
  const sendDownloadResponse = (status, body) => {
    downloadOutcome = { status, body };
    if (resolveDownload) resolveDownload(downloadOutcome);
    if (!res.writableEnded) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    }
  };

  try {
  const cachedFile = cleanId ? await findCachedFile(cleanId) : null;
  if (cachedFile) {
    const ffmpegBin = resolveBinary('ffmpeg');
    if (ffmpegBin) {
      const bitrateMap = { '0': '320k', '2': '256k', '4': '192k', '5': '128k' };
      const bitrate = bitrateMap[safeQuality] || '320k';
      let ffmpegArgs;
      if (coverTmp && ext === 'mp3') {
        ffmpegArgs = ['-y'];
        if (start !== null) ffmpegArgs.push('-ss', String(start));
        if (end !== null) ffmpegArgs.push('-to', String(end));
        ffmpegArgs.push('-i', cachedFile, '-i', coverTmp, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'mjpeg', '-id3v2_version', '3', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)', '-b:a', bitrate, '-metadata', 'title=' + (title || cleanTitle), '-metadata', 'artist=' + (artist || cleanArtist), outPath);
      } else {
        ffmpegArgs = ['-y'];
        if (start !== null) ffmpegArgs.push('-ss', String(start));
        if (end !== null) ffmpegArgs.push('-to', String(end));
        ffmpegArgs.push('-i', cachedFile);
        if (coverTmp && ['m4a', 'flac'].includes(ext)) {
          ffmpegArgs.push('-i', coverTmp, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic');
        }
        if (['mp3', 'm4a', 'opus', 'ogg'].includes(ext)) {
          ffmpegArgs.push('-b:a', bitrate);
        }
        ffmpegArgs.push('-metadata', `title=${title || cleanTitle}`);
        ffmpegArgs.push('-metadata', `artist=${artist || cleanArtist}`);
        ffmpegArgs.push(outPath);
      }

      let ffmpegProc = null;
      res.on('close', () => {
        if (coverTmp) {
          try { fs.unlinkSync(coverTmp); } catch (_) {}
        }
        if (!res.writableEnded && ffmpegProc) {
          try { ffmpegProc.kill('SIGKILL'); } catch (_) {}
          try { fs.unlinkSync(outPath); } catch (_) {}
        }
      });

      try {
        await new Promise((resolve, reject) => {
          ffmpegProc = spawn(ffmpegBin, ffmpegArgs, { windowsHide: true });
          ffmpegProc.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exited with code ${code}`));
          });
          ffmpegProc.on('error', reject);
        });
        downloadsIndex = null;
        return sendDownloadResponse(200, isRaw ? {
          success: true,
          tempName: tempName
        } : {
          success: true,
          filename: outFilename,
          directory: downloadsDir
        });
      } catch (cachedErr) {
        try { await fs.promises.unlink(outPath); } catch (_) {}
      }
    }
  }

  const targetDir = isRaw ? tmpDir : downloadsDir;
  const beforeFiles = new Set(await fs.promises.readdir(targetDir).catch(() => []));
  let child = null;

  async function cleanupPartial() {
    try {
      const files = await fs.promises.readdir(targetDir);
      const prefix = isRaw ? tempName.replace(/\.wav$/, '') : `${cleanArtist} - ${cleanTitle}.`;
      for (const f of files) {
        if (beforeFiles.has(f)) continue;
        if (!f.startsWith(prefix)) continue;
        const lower = f.toLowerCase();
        if (
          lower.endsWith('.part') ||
          lower.endsWith('.ytdl') ||
          lower.endsWith('.temp') ||
          f === outFilename ||
          !res.writableEnded
        ) {
          try { await fs.promises.unlink(path.join(targetDir, f)); } catch (_) {}
        }
      }
    } catch (_) {}
  }

  res.on('close', () => {
    if (coverTmp) {
      try { fs.unlinkSync(coverTmp); } catch (_) {}
    }
    if (!res.writableEnded && child) {
      try { child.kill('SIGKILL'); } catch (e) {}
      cleanupPartial();
    }
  });

  const baseName = isRaw ? tempName.replace(/\.wav$/, '') : `${cleanArtist} - ${cleanTitle}`;
  const videoId = cleanId;

  const coverFormats = ['mp3', 'm4a', 'flac', 'opus', 'ogg'];
  const canCarryCover = !isRaw && coverFormats.includes(ext);

  const args = [
    '--no-playlist',
    '--no-check-certificates',
    '--no-warnings',
    '-x',
    '--audio-format', ext,
    '--audio-quality', safeQuality,
    '--embed-metadata',
    '-o', tempTemplate,
    '--extractor-args', 'youtube:player_client=android',
  ];
  if (canCarryCover) {
    args.push('--embed-thumbnail', '--convert-thumbnails', 'jpg');
  }
  if (trimArgs.length) {
    args.push(...trimArgs);
  }
  args.push('--', targetUrl);

  async function finalizeDownloadSuccess() {
    if (!isRaw) {
      await cleanupDownloadArtifacts(downloadsDir, beforeFiles, baseName, videoId, ext, true);
      downloadsIndex = null;
      if (coverTmp && ['mp3', 'm4a', 'flac'].includes(ext) && fs.existsSync(outPath)) {
        try {
          const embedTmp = outPath + '.cover.' + ext;
          const bitrateMap = { '0': '320k', '2': '256k', '4': '192k', '5': '128k' };
          const bitrate = bitrateMap[safeQuality] || '320k';
          const ffmpegBin = resolveBinary('ffmpeg');
          if (ffmpegBin) {
            let embedArgs;
            if (ext === 'mp3') {
              embedArgs = ['-y', '-i', outPath, '-i', coverTmp, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'mjpeg', '-id3v2_version', '3', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)', '-b:a', bitrate, '-metadata', 'title=' + (title || cleanTitle), '-metadata', 'artist=' + (artist || cleanArtist), embedTmp];
            } else {
              embedArgs = ['-y', '-i', outPath, '-i', coverTmp, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic'];
              if (['m4a', 'opus', 'ogg'].includes(ext)) embedArgs.push('-b:a', bitrate);
              embedArgs.push('-metadata', 'title=' + (title || cleanTitle), '-metadata', 'artist=' + (artist || cleanArtist), embedTmp);
            }
            await new Promise((resolve, reject) => {
              const proc = spawn(ffmpegBin, embedArgs, { windowsHide: true });
              proc.on('close', code => (code === 0 ? resolve() : reject(new Error('ffmpeg failed ' + code))));
              proc.on('error', reject);
            });
            await fs.promises.rename(embedTmp, outPath);
          }
        } catch (_) {
          try { if (fs.existsSync(outPath + '.cover.' + ext)) await fs.promises.unlink(outPath + '.cover.' + ext); } catch (_) {}
        }
      }
    }
    return sendDownloadResponse(200, isRaw ? {
      success: true,
      tempName: tempName
    } : {
      success: true,
      filename: outFilename,
      directory: downloadsDir
    });
  }

  try {
    await executeYtDlp(args, 60000, { onChild: c => { child = c; } });
    return finalizeDownloadSuccess();
  } catch (err) {
    try { logger.error('Download primary failed: ' + (title || trackUrl), err); } catch (_) {}
    if (res.writableEnded) {
      sendDownloadResponse(500, { success: false, error: err.message });
      return;
    }

    const errMsg = (err && (err.message || String(err))) || '';
    const isRetryable = /403|not a bot|sign in to confirm|drm protected/i.test(errMsg);

    if (isRetryable && (title || artist)) {
      const q = (artist && title) ? `${artist} - ${title}` : (title || artist);
      const isSc = /soundcloud\.com|scsearch/i.test(targetUrl);
      const fallbackTarget = isSc ? `ytsearch1:${q} audio` : `scsearch1:${q}`;
      try {
        const retryArgs = [
          '--no-playlist',
          '--no-check-certificates',
          '--no-warnings',
          '-x',
          '--audio-format', ext,
          '--audio-quality', safeQuality,
          '--embed-metadata',
          '-o', tempTemplate,
          '--extractor-args', 'youtube:player_client=android',
        ];
        if (canCarryCover) {
          retryArgs.push('--embed-thumbnail', '--convert-thumbnails', 'jpg');
        }
        if (trimArgs.length) {
          retryArgs.push(...trimArgs);
        }
        retryArgs.push('--', fallbackTarget);

        await executeYtDlp(retryArgs, 60000, { onChild: c => { child = c; } });
        return finalizeDownloadSuccess();
      } catch (retryErr) {
        try { logger.error('Download fallback retry failed: ' + fallbackTarget, retryErr); } catch (_) {}
      }
    }

    if (res.writableEnded) {
      sendDownloadResponse(500, { success: false, error: err.message });
      return;
    }

    try {
      const fallbackArgs = [
        '--no-playlist',
        '--no-check-certificates',
        '--no-warnings',
        '-x',
        '--audio-format', ext,
        '--audio-quality', safeQuality,
        '--embed-metadata',
        '-o', tempTemplate,
        '--extractor-args', 'youtube:player_client=android',
      ];
      if (canCarryCover) {
        fallbackArgs.push('--embed-thumbnail', '--convert-thumbnails', 'jpg');
      }
      if (trimArgs.length) {
        fallbackArgs.push(...trimArgs);
      }
      fallbackArgs.push('--', targetUrl);

      await executeYtDlp(fallbackArgs, 60000, { onChild: c => { child = c; } });
      return finalizeDownloadSuccess();
    } catch (e2) {
      if (!isRaw) {
        await cleanupDownloadArtifacts(downloadsDir, beforeFiles, baseName, videoId, ext, false);
      } else {
        await cleanupPartial();
      }
      try { logger.error('Download failure: ' + (title || trackUrl) + ' (' + (e2.message || err.message) + ')', e2); } catch (_) {}
      sendDownloadResponse(500, { success: false, error: e2.message || err.message });
    }
  }
  } finally {
    if (coverTmp) {
      try { await fs.promises.unlink(coverTmp); } catch (_) {}
    }
    if (downloadKey && downloadInFlight.get(downloadKey) === downloadPromise) {
      downloadInFlight.delete(downloadKey);
    }
    if (resolveDownload && !downloadOutcome) {
      resolveDownload({ status: 500, body: { success: false, error: 'Download ended without a result' } });
    }
  }
}

function handleTmpFile(req, res, parsedUrl) {
  const fileName = parsedUrl.query.name || '';
  if (!/^[\w .-]+\.wav$/.test(fileName) || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'Invalid file name' }));
  }
  const downloadsDir = getDownloadsDir();
  const filePath = path.join(downloadsDir, '.tmp', fileName);
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'File not found' }));
  }
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'Content-Type': 'audio/wav',
    'Content-Length': stat.size
  });
  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
  req.on('close', () => {
    if (!res.writableEnded) stream.destroy();
  });
}

async function handleEncode(req, res, parsedUrl) {
  const sourceName = parsedUrl.query.name || '';
  const title = parsedUrl.query.title || 'untitled';
  const artist = parsedUrl.query.artist || 'unknown artist';
  const format = parsedUrl.query.format || 'mp3';
  const quality = parsedUrl.query.quality || '0';

  const validFormats = ['mp3', 'm4a', 'flac', 'opus', 'wav', 'ogg'];
  const safeFormat = String(format || '').toLowerCase();
  const ext = validFormats.includes(safeFormat) ? safeFormat : 'mp3';
  const bitrateMap = {
    '0': '320k',
    '2': '256k',
    '4': '192k',
    '5': '128k',
  };
  const bitrate = bitrateMap[String(quality)] || '320k';

  let downloadsDir = getDownloadsDir();
  const customDir = parsedUrl.query && parsedUrl.query.customDir;
  if (customDir) {
    try {
      if (!fs.existsSync(customDir)) {
        fs.mkdirSync(customDir, { recursive: true });
      }
      if (fs.existsSync(customDir)) {
        downloadsDir = customDir;
      }
    } catch (_) {}
  }
  const tmpDir = path.join(downloadsDir, '.tmp');
  if (!fs.existsSync(tmpDir)) {
    try { await fs.promises.mkdir(tmpDir, { recursive: true }); } catch (_) {}
  }
  const thumbUrl = parsedUrl.query && parsedUrl.query.thumbnail;
  let coverTmp = null;
  if (thumbUrl) {
    try {
      coverTmp = await downloadCoverTemp(thumbUrl, tmpDir);
    } catch (_) {}
  }
  const cleanTitle = sanitizeFilename(title);
  const cleanArtist = sanitizeFilename(artist);
  const outFilename = `${cleanArtist} - ${cleanTitle}.${ext}`;
  const outPath = path.join(downloadsDir, outFilename);

  const renderTempName = 'render_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.wav';
  const renderTempPath = path.join(tmpDir, renderTempName);

  const MAX_BODY_SIZE = 500 * 1024 * 1024;
  let receivedBytes = 0;
  let aborted = false;

  const fileWriteStream = fs.createWriteStream(renderTempPath);

  try {
    await new Promise((resolve, reject) => {
      req.on('data', chunk => {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_BODY_SIZE) {
          aborted = true;
          try { req.destroy(new Error('Payload too large')); } catch (_) {}
          try { fileWriteStream.destroy(); } catch (_) {}
          try { fs.unlinkSync(renderTempPath); } catch (_) {}
          if (!res.writableEnded) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'WAV exceeds 300MB limit' }));
          }
          reject(new Error('Payload too large'));
          return;
        }
        fileWriteStream.write(chunk);
      });
      req.on('end', () => {
        fileWriteStream.end(() => resolve());
      });
      req.on('error', err => {
        try { fs.unlinkSync(renderTempPath); } catch (_) {}
        reject(err);
      });
      fileWriteStream.on('error', err => {
        try { fs.unlinkSync(renderTempPath); } catch (_) {}
        reject(err);
      });
    });
  } catch (readErr) {
    if (aborted) return;
    try { fs.unlinkSync(renderTempPath); } catch (_) {}
    if (!res.writableEnded) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: readErr.message || 'Failed to read audio body' }));
    }
    return;
  }

  const ffmpegBin = resolveBinary('ffmpeg');
  if (!ffmpegBin) {
    try { await fs.promises.unlink(renderTempPath); } catch (_) {}
    if (!res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'ffmpeg not found' }));
    }
    return;
  }

  let ffmpegProc = null;
  res.on('close', () => {
    if (coverTmp) {
      try { fs.unlinkSync(coverTmp); } catch (_) {}
    }
    if (!res.writableEnded && ffmpegProc) {
      try { ffmpegProc.kill('SIGKILL'); } catch (_) {}
      try { fs.unlinkSync(renderTempPath); } catch (_) {}
      try { fs.unlinkSync(outPath); } catch (_) {}
    }
  });

  let ffmpegArgs;
  if (coverTmp && ext === 'mp3') {
    ffmpegArgs = ['-y', '-i', renderTempPath, '-i', coverTmp, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'mjpeg', '-id3v2_version', '3', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)', '-b:a', bitrate, '-metadata', 'title=' + title, '-metadata', 'artist=' + artist, outPath];
  } else {
    ffmpegArgs = ['-y', '-i', renderTempPath];
    if (coverTmp && ['m4a', 'flac'].includes(ext)) {
      ffmpegArgs.push('-i', coverTmp, '-map', '0:a:0', '-map', '1:v:0', '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic');
    }
    if (['mp3', 'm4a', 'opus', 'ogg'].includes(ext)) {
      ffmpegArgs.push('-b:a', bitrate);
    }
    ffmpegArgs.push('-metadata', `title=${title}`);
    ffmpegArgs.push('-metadata', `artist=${artist}`);
    ffmpegArgs.push(outPath);
  }

  try {
    await new Promise((resolve, reject) => {
      ffmpegProc = spawn(ffmpegBin, ffmpegArgs, { windowsHide: true });
      ffmpegProc.on('close', code => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with code ${code}`));
      });
      ffmpegProc.on('error', reject);
    });

    downloadsIndex = null;
    if (!res.writableEnded) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        filename: outFilename,
        directory: downloadsDir
      }));
    }
  } catch (err) {
    try { logger.error('Encode failure: ' + (title || sourceName) + ' (' + err.message + ')', err); } catch (_) {}
    try { await fs.promises.unlink(outPath); } catch (_) {}
    if (!res.writableEnded) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message || 'Encoding failed' }));
    }
  } finally {
    if (coverTmp) {
      try { await fs.promises.unlink(coverTmp); } catch (_) {}
    }
    try { await fs.promises.unlink(renderTempPath); } catch (_) {}
    if (sourceName && /^[\w .-]+\.wav$/.test(sourceName)) {
      try { await fs.promises.unlink(path.join(tmpDir, sourceName)); } catch (_) {}
    }
  }
}

function sanitizeForLyrics(title, artist) {
  let cleanTitle = (title || '')
    .replace(/\s*\|\s*.*$/i, '')
    .replace(/\[.*?\]|\(.*?\)/g, '')
    .replace(/official\s*(music)?\s*video|official\s*audio|lyrics|hd|4k|remastered|visualizer|clip\s*officiel|video\s*clip/gi, '')
    .replace(/ft\.?|feat\.?|cùng\s*với/gi, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let cleanArtist = (artist || '')
    .replace(/\s*\|\s*.*$/i, '')
    .replace(/\[.*?\]|\(.*?\)/g, '')
    .replace(/- topic|vevo|records|official/gi, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { cleanTitle, cleanArtist };
}

function lyricsFitTrack(lrcText, trackDur, srcDur = 0) {
  if (!trackDur || trackDur <= 0) return true;
  if (srcDur > 0 && Math.abs(srcDur - trackDur) > 8) return false;
  const re = /\[(\d{2,3}):(\d{2}(?:\.\d+)?)\]/g;
  let m;
  let lastTime = -1;
  while ((m = re.exec(lrcText || '')) !== null) {
    const t = parseInt(m[1], 10) * 60 + parseFloat(m[2]);
    if (t > lastTime) lastTime = t;
  }
  if (lastTime < 0) return true;
  if (lastTime > trackDur + 5) return false;
  if ((!srcDur || srcDur <= 0) && lastTime < trackDur - 45) return false;
  return true;
}

function stripLrcTimes(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map(line => line.replace(/\[\d{2,3}:\d{2}(?:\.\d+)?\]/g, '').replace(/<\d{2,3}:\d{2}(?:\.\d+)?>/g, '').trim())
    .filter(Boolean)
    .join('\n');
}

function lyricsQueryPairs(title, artist) {
  const parsed = parseForLyrics(title || '', artist || '');
  const t0 = parsed.titles[0] || '';
  const t1 = parsed.titles[1] || '';
  const a0 = parsed.artists[0] || '';
  const a1 = parsed.artists[1] || '';
  const san = sanitizeForLyrics(title, artist);
  const raw = [
    [t0, a0],
    parsed.alt ? [parsed.alt[0], parsed.alt[1]] : null,
    t1 && a0 ? [t1, a0] : null,
    t0 && a1 ? [t0, a1] : null,
    [san.cleanTitle, san.cleanArtist]
  ].filter(Boolean);

  const seen = new Set();
  const pairs = [];
  for (const [t, a] of raw) {
    const tt = (t || '').trim();
    const aa = (a || '').trim();
    if (!tt) continue;
    if (aa && lmNorm(tt) === lmNorm(aa)) continue;
    const key = `${lmNorm(tt)}::${lmNorm(aa)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([tt, aa]);
    if (pairs.length >= 5) break;
  }
  return pairs.length ? pairs : [[(title || '').trim(), (artist || '').trim()]];
}

async function tryPairs(fn, pairs, trackDur, onRejected) {
  let plain = null;
  for (const [t, a] of pairs) {
    try {
      const r = await fn(t, a);
      if (!r) continue;
      if (r.instrumental) return r;
      const synced = typeof r === 'string' ? (/\[\d{2}:\d{2}/.test(r) ? r : '') : (r.syncedLyrics || '');
      const plainText = typeof r === 'string' ? (!/\[\d{2}:\d{2}/.test(r) ? r : '') : (r.plainLyrics || '');
      const srcDur = (typeof r === 'object' && r.duration) ? r.duration : 0;
      const unverified = !!(typeof r === 'object' && r.unverified);
      if (synced && /\[\d{2}:\d{2}/.test(synced)) {
        if (lyricsFitTrack(synced, trackDur, srcDur)) {
          return { syncedLyrics: synced, plainLyrics: plainText, duration: srcDur, unverified };
        }
        if (!unverified && onRejected) {
          onRejected({ text: synced, srcDur });
        }
      } else if (plainText && !unverified && !plain) {
        plain = { syncedLyrics: '', plainLyrics: plainText, duration: srcDur };
      }
    } catch (_) {}
  }
  return plain;
}

function logNetworkFailure(targetUrl) {
  try {
    const u = new URL(targetUrl);
    logger.log('warn', `${u.host}${u.pathname}`);
  } catch (_) {}
}

function isInstrumentalOrBreakcore(title, artist) {
  return /\b(?:instrumental|breakcore|type\s+beat|backing\s+track|minus\s+one|minusovka|минусовка|karaoke\s+version|karaoke\s+mix)\b/i.test(`${title || ''} ${artist || ''}`);
}

function fetchLyricsDirect(title, artist, duration = 0) {
  return new Promise(async (resolve) => {
    if (isInstrumentalOrBreakcore(title, artist)) {
      return resolve({ instrumental: true, syncedLyrics: '', plainLyrics: '' });
    }
    const { cleanTitle, cleanArtist } = sanitizeForLyrics(title, artist);

    const candidateQueries = [];
    const directPairs = [];

    if (cleanTitle && cleanArtist) {
      directPairs.push({ title: cleanTitle, artist: cleanArtist });
      const isAsian = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(cleanTitle + ' ' + cleanArtist);
      if (isAsian || cleanArtist.length > 2) {
        directPairs.push({ title: cleanArtist, artist: cleanTitle });
      }
    }

    const splitParts = (title || '').split(/\s*[-–—|:]\s*/);
    if (splitParts.length >= 2) {
      const p1 = splitParts[0].trim();
      const p2 = splitParts.slice(1).join(' ').trim();
      const s1 = sanitizeForLyrics(p1, p2);
      const s2 = sanitizeForLyrics(p2, p1);
      if (s1.cleanTitle && s1.cleanArtist) {
        directPairs.push({ title: s1.cleanTitle, artist: s1.cleanArtist });
        candidateQueries.push(`${s1.cleanTitle} ${s1.cleanArtist}`);
      }
      if (s2.cleanTitle && s2.cleanArtist) {
        directPairs.push({ title: s2.cleanTitle, artist: s2.cleanArtist });
        candidateQueries.push(`${s2.cleanTitle} ${s2.cleanArtist}`);
      }
    }

    if (cleanTitle && cleanArtist) {
      candidateQueries.push(`${cleanTitle} ${cleanArtist}`);
    }
    if (cleanTitle) {
      candidateQueries.push(cleanTitle);
    }

    const uniqueQueries = [...new Set(candidateQueries.filter(Boolean))];

    // Pear Desktop: try exact get with duration matching
    const tryGet = (t, a) => new Promise((resGet) => {
      const durParam = (typeof duration === 'number' && duration > 10) ? `&duration=${Math.round(duration)}` : '';
      const apiUrl = `https://lrclib.net/api/get?track_name=${encodeURIComponent(t)}&artist_name=${encodeURIComponent(a)}${durParam}`;
      const req = https.get(apiUrl, { headers: { 'User-Agent': 'EclipseMusic/1.0 (Pear-Compatible)' }, timeout: 5000 }, (res) => {
        let d = '';
        const dec = new StringDecoder('utf8');
        res.on('data', c => d += dec.write(c));
        res.on('end', () => {
          try {
            if (res.statusCode === 200) {
              const parsed = JSON.parse(d);
              if (parsed.instrumental) return resGet({ instrumental: true, syncedLyrics: '', plainLyrics: '' });
              if (parsed.syncedLyrics || parsed.plainLyrics) return resGet(parsed.syncedLyrics || parsed.plainLyrics);
            }
          } catch (_) {}
          resGet(null);
        });
      });
      req.on('timeout', () => { req.destroy(); resGet(null); });
      req.on('error', () => resGet(null));
    });

    // Pear Desktop: try search query with duration difference scoring
    const trySearch = (q) => new Promise((resSearch) => {
      const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
      const req = https.get(searchUrl, { headers: { 'User-Agent': 'EclipseMusic/1.0 (Pear-Compatible)' }, timeout: 5000 }, (res) => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          try {
            if (res.statusCode === 200) {
              const list = JSON.parse(d);
              if (Array.isArray(list) && list.length > 0) {
                let pool = list;
                if (typeof duration === 'number' && duration > 10) {
                  // Filter candidates within 18s duration window (Pear Desktop pattern)
                  const closeCandidates = list.filter(item => typeof item.duration === 'number' && Math.abs(item.duration - duration) <= 18);
                  if (closeCandidates.length > 0) pool = closeCandidates;
                }
                pool.sort((a, b) => {
                  if (a.syncedLyrics && !b.syncedLyrics) return -1;
                  if (!a.syncedLyrics && b.syncedLyrics) return 1;
                  if (typeof duration === 'number' && duration > 10 && typeof a.duration === 'number' && typeof b.duration === 'number') {
                    return Math.abs(a.duration - duration) - Math.abs(b.duration - duration);
                  }
                  return 0;
                });
                const best = pool[0];
                if (best.instrumental) return resSearch({ instrumental: true, syncedLyrics: '', plainLyrics: '' });
                return resSearch(best.syncedLyrics || best.plainLyrics || null);
              }
            }
          } catch (_) {}
          resSearch(null);
        });
      });
      req.on('timeout', () => { req.destroy(); resSearch(null); });
      req.on('error', () => resSearch(null));
    });

    for (const pair of directPairs) {
      try {
        const result = await tryGet(pair.title, pair.artist);
        if (result) return resolve(result);
      } catch (_) {}
    }

    for (const query of uniqueQueries) {
      try {
        const result = await trySearch(query);
        if (result) return resolve(result);
      } catch (_) {}
    }

    resolve(null);
  });
}

function extractGeniusLyrics(html) {
  let lyrics = '';
  const marker = 'data-lyrics-container="true"';
  let pos = 0;
  while (true) {
    const idx = html.indexOf(marker, pos);
    if (idx === -1) break;
    const contentStart = html.indexOf('>', idx) + 1;
    let depth = 1;
    let cur = contentStart;
    while (depth > 0 && cur < html.length) {
      const nextOpen = html.indexOf('<div', cur);
      const nextClose = html.indexOf('</div>', cur);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++;
        cur = nextOpen + 4;
      } else {
        depth--;
        if (depth === 0) {
          const block = html.substring(contentStart, nextClose);
          lyrics += (lyrics ? '\n' : '') + block;
          pos = nextClose + 6;
          break;
        }
        cur = nextClose + 6;
      }
    }
    if (depth > 0) break;
  }
  let text = lyrics
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (m, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => String.fromCharCode(parseInt(hex, 16)));

  text = text.replace(/\[(?!(?:instrumental|music|intro|outro|solo)\b)[^\]]*\]/gi, '').replace(/\n{3,}/g, '\n\n');

  const lines = text.split('\n')
    .map(l => l.trim())
    .filter(l => {
      if (/^\d*\s*Contributors/i.test(l)) return false;
      if (/Lyrics$/i.test(l) && !l.includes(' ') && l.length < 30) return false;
      if (/^\[?.*Lyrics\]?$/i.test(l) && l.toLowerCase().includes('lyrics') && !l.includes('[')) return false;
      return true;
    });
  return lines.join('\n').trim();
}


function fetchLyricsOnDemand(artist, title) {
  return new Promise((resolve) => {
    const cleanA = (artist || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const rawT = (title || '').toLowerCase();
    const slug1 = rawT.replace(/[^\x00-\x7F]/g, '').trim().replace(/\s+/g, '_');
    const slug2 = rawT.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    const slug3 = slug2.replace(/_/g, '-');
    const slug4 = slug1.replace(/_/g, '-');

    const urls = [
      `https://www.lyricsondemand.com/${cleanA}/${slug1}`,
      `https://www.lyricsondemand.com/${cleanA}/${slug2}`,
      `https://www.lyricsondemand.com/${cleanA}/${slug3}`,
      `https://www.lyricsondemand.com/${cleanA}/${slug4}`
    ];
    const uniqueUrls = [...new Set(urls.filter(u => !u.endsWith('/')))];

    let completed = 0;
    let resolved = false;

    for (const u of uniqueUrls) {
      const req = https.get(u, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        },
        timeout: 5000
      }, (res) => {
        if (res.statusCode !== 200) {
          completed++;
          if (completed >= uniqueUrls.length && !resolved) resolve(null);
          return;
        }
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          if (resolved) return;
          const lines = [];
          const re = /<div class="line main-single-line[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
          let m;
          while ((m = re.exec(d)) !== null) {
            lines.push(m[1].replace(/<[^>]*>/g, '').trim());
          }
          if (lines.length > 0) {
            resolved = true;
            return resolve(lines.join('\n').trim());
          }
          completed++;
          if (completed >= uniqueUrls.length && !resolved) resolve(null);
        });
      });
      req.on('error', () => {
        completed++;
        if (completed >= uniqueUrls.length && !resolved) resolve(null);
      });
      req.on('timeout', () => {
        req.destroy();
        completed++;
        if (completed >= uniqueUrls.length && !resolved) resolve(null);
      });
    }
  });
}

function fetchGeniusLyrics(title, artist, videoId = null) {
  const GENIUS_TOKEN = process.env.GENIUS_ACCESS_TOKEN || '0DjpZAu_YhgKvA-rH-Owsvyc8OqAUG247u-LaQTHK7ZEvrARq_2S2Tn3Aszff_4q';

  const normFold = (s) => (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

  const getJson = (targetUrl, headers = {}) => new Promise((resolve) => {
    const req = https.get(targetUrl, {
      headers: {
        'User-Agent': 'EclipseMusicPlayer/43.1.0',
        ...headers
      },
      timeout: 7000
    }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(d)); } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });

  const getHtml = (targetUrl, timeoutMs = 5000) => new Promise((resolve) => {
    const req = https.get(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      timeout: timeoutMs
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, targetUrl).href;
        res.resume();
        return resolve(getHtml(nextUrl, timeoutMs));
      }
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve(res.statusCode === 200 ? d : null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });

  return (async () => {
    const rawT = (title || '').trim();
    const rawA = (artist || '').trim();
    const san = sanitizeForLyrics(rawT, rawA);
    if (rawT.includes(' - ')) {
      const [p1, ...rest] = rawT.split(' - ');
      if (/^(?:rpt\s*mck|mck|nger|ngơ|linh\s*thộn|wxrdie|tlinh|obito|vsoul)$/i.test(p1.trim())) {
        san.cleanArtist = p1.trim();
        san.cleanTitle = rest.join(' - ').replace(/\bremix\b/gi, '').trim();
      }
    }
    let effTitle = san.cleanTitle || rawT;
    let effArtist = san.cleanArtist || rawA;

    // Detect swapped title/artist common in YouTube uploads (e.g. title='MCK', artist='Nguyễn Văn Mười')
    const artistAliases = /^(?:rpts*mck|mck|nger|ngơ|linhs*thộn|wxrdie|tlinh|obito|vsoul|wrens*evans|hieuthuhai)$/i;
    if (artistAliases.test(effTitle) && !artistAliases.test(effArtist) && effArtist.length > 1) {
      const tmp = effTitle;
      effTitle = effArtist;
      effArtist = tmp;
    }

    const cleanQ = (s) => (s || '')
      .replace(/\s*[\(\[](?:feat|ft|featuring|official|audio|mv|video|lyrics?|visualizer|remaster(?:ed)?|live|prod)\b[^\)\]]*[\)\]]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    const cTitle = cleanQ(effTitle) || effTitle;
    const cArtist = cleanQ(effArtist) || effArtist;
    const nTitle = normFold(cTitle);
    const nArtist = normFold(cArtist);

    // 0. Check local pre-scraped catalog (_genius_catalog.json)
    try {
      const catPath = path.join(LYRICS_DIR, '_genius_catalog.json');
      if (fs.existsSync(catPath) && nTitle) {
        const cat = JSON.parse(fs.readFileSync(catPath, 'utf8'));
        const hit = cat.find(item => item.normTitle === nTitle || item.normClean === nTitle || (nTitle.length >= 4 && (item.normTitle.includes(nTitle) || nTitle.includes(item.normClean))));
        if (hit && hit.key) {
          for (const suf of ['_genius.lrc', '.lrc']) {
            const p = path.join(LYRICS_DIR, hit.key + suf);
            if (fs.existsSync(p)) {
              const cachedText = fs.readFileSync(p, 'utf8');
              if (cachedText && cachedText.trim().length > 20) return cachedText;
            }
          }
        }
      }
    } catch (_) {}

    // 1. Official Genius API Search using Client Access Token
    let canonTitle = cTitle;
    let canonArtist = cArtist;
    let geniusUrl = '';

    const queries = [...new Set([`${cTitle} ${cArtist}`.trim(), `${cArtist} ${cTitle}`.trim(), cTitle, effTitle].filter(Boolean))];
    for (const q of queries) {
      const apiJson = await getJson(
        `https://api.genius.com/search?q=${encodeURIComponent(q)}`,
        { 'Authorization': 'Bearer ' + GENIUS_TOKEN }
      );
      const hits = (apiJson && apiJson.response && apiJson.response.hits) || [];
      const scored = [];
      for (const h of hits) {
        const r = h && h.result;
        if (!r || !r.url) continue;
        const hTitle = normFold(r.title || r.title_with_featured);
        const hArtist = normFold(r.primary_artist_names || r.artist_names || (r.primary_artist && r.primary_artist.name));
        let score = 0;
        if (hTitle && nTitle) {
          if (hTitle === nTitle) score += 5;
          else if (hTitle.includes(nTitle) || nTitle.includes(hTitle)) score += 3;
        }
        if (hArtist && nArtist) {
          if (hArtist === nArtist) score += 4;
          else if (hArtist.includes(nArtist) || nArtist.includes(hArtist)) score += 2;
        }
        if (score >= 3) scored.push({ r, score });
      }
      if (scored.length > 0) {
        scored.sort((a, b) => b.score - a.score);
        const best = scored[0].r;
        canonTitle = best.title || canonTitle;
        canonArtist = (best.primary_artist && best.primary_artist.name) || best.primary_artist_names || canonArtist;
        geniusUrl = best.url;
        break;
      }
    }

    // 2. Direct Genius HTML if not Cloudflare challenged
    if (geniusUrl) {
      const directHtml = await getHtml(geniusUrl, 3500);
      if (directHtml && directHtml.includes('data-lyrics-container')) {
        const lyr = extractGeniusLyrics(directHtml);
        if (lyr && lyr.length > 20) return lyr;
      }
    }

    // 3. Multi-provider resolution using Genius canonical title & artist
    const titleVariants = [...new Set([canonTitle, cTitle, effTitle, rawT].filter(Boolean))];
    const artistVariants = [...new Set([canonArtist, cArtist, effArtist, rawA, 'MCK', 'RPT MCK'].filter(Boolean))];

    for (const t of titleVariants) {
      for (const a of artistVariants.slice(0, 3)) {
        try {
          const zm = await fetchZingMp3Lyrics(t, a);
          const zmText = typeof zm === 'string' ? zm : (zm && (zm.syncedLyrics || zm.plainLyrics));
          if (zmText && zmText.trim().length > 20 && !isForeignScriptMismatch(t, a, zmText)) return zmText;
        } catch (_) {}
        try {
          const nct = await fetchNhaccuatuiLyrics(t, a);
          const nctText = nct && (nct.syncedLyrics || nct.plainLyrics);
          if (nctText && nctText.trim().length > 20 && !isForeignScriptMismatch(t, a, nctText)) return nctText;
        } catch (_) {}
      }
    }

    try {
      const yt = await fetchYoutubeLyrics(canonTitle, canonArtist, null);
      const ytText = yt && (yt.syncedLyrics || yt.plainLyrics);
      if (ytText && ytText.trim().length > 20) return ytText;
    } catch (_) {}

    if (canonTitle !== effTitle || canonArtist !== effArtist) {
      try {
        const yt2 = await fetchYoutubeLyrics(effTitle, effArtist, null);
        const ytText2 = yt2 && (yt2.syncedLyrics || yt2.plainLyrics);
        if (ytText2 && ytText2.trim().length > 20) return ytText2;
      } catch (_) {}
    }

    for (const t of titleVariants.slice(0, 2)) {
      for (const a of artistVariants.slice(0, 2)) {
        try {
          const mm = await fetchMusixmatchLyrics(t, a);
          const mmText = mm && (mm.syncedLyrics || mm.plainLyrics);
          if (mmText && mmText.trim().length > 20) return mmText;
        } catch (_) {}
        try {
          const ne = await fetchNeteaseLyrics(t, a, 0);
          const neText = ne && (ne.syncedLyrics || ne.plainLyrics);
          if (neText && neText.trim().length > 20) return neText;
        } catch (_) {}
        try {
          const kg = await fetchKugouLyrics(t, a, 0);
          const kgText = kg && (kg.syncedLyrics || kg.plainLyrics);
          if (kgText && kgText.trim().length > 20) return kgText;
        } catch (_) {}
        try {
          const lrc = await fetchLrcLib(t, a);
          const lrcText = typeof lrc === 'string' ? lrc : (lrc && (lrc.syncedLyrics || lrc.plainLyrics));
          if (lrcText && lrcText.trim().length > 20) return lrcText;
        } catch (_) {}
      }
    }

    return null;
  })();
}

function parseYrcWords(rest) {
  const wordRegex = /\((\d+),(\d+)(?:,\d+)?\)([^\(]*)/g;
  const words = [];
  let curWord = null;
  let wMatch;
  while ((wMatch = wordRegex.exec(rest)) !== null) {
    const wStartMs = parseInt(wMatch[1], 10);
    const wDurMs = parseInt(wMatch[2], 10);
    const rawText = wMatch[3];
    const startSec = wStartMs / 1000;
    const endSec = (wStartMs + wDurMs) / 1000;
    const isCjk = /[\u4e00-\u9fa5\u3040-\u30ff]/.test(rawText);

    if (curWord && (isCjk || /[\u4e00-\u9fa5\u3040-\u30ff]/.test(curWord.text))) {
      curWord.text = curWord.text.trim();
      if (curWord.text) words.push(curWord);
      curWord = null;
    }

    if (!curWord) {
      curWord = { text: rawText, start: startSec, end: endSec };
    } else {
      curWord.text += rawText;
      curWord.end = Math.max(curWord.end, endSec);
    }

    if (/\s/.test(rawText) || isCjk) {
      curWord.text = curWord.text.trim();
      if (curWord.text) words.push(curWord);
      curWord = null;
    }
  }
  if (curWord) {
    curWord.text = curWord.text.trim();
    if (curWord.text) words.push(curWord);
  }
  return words;
}

function parseYrc(yrcText) {
  const lines = [];
  const lineRegex = /^\[(\d+),(\d+)\](.*)$/;

  for (const rawLine of (yrcText || '').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = lineRegex.exec(trimmed);
    if (!match) continue;

    const lineStartMs = parseInt(match[1], 10);
    const lineDurMs = parseInt(match[2], 10);
    const lineStart = lineStartMs / 1000;
    const lineEnd = (lineStartMs + lineDurMs) / 1000;
    const rest = match[3];

    const words = parseYrcWords(rest);
    if (words.length > 0) {
      const fullText = words.map(w => w.text).join(' ').trim();
      if (fullText && !fullText.startsWith('作词') && !fullText.startsWith('作曲') && !fullText.startsWith('制作人')) {
        lines.push({
          start: lineStart,
          end: lineEnd,
          text: fullText,
          words: words
        });
      }
    }
  }
  return lines;
}

let musixmatchToken = null;
let musixmatchTokenExpires = 0;

async function getMusixmatchToken() {
  if (musixmatchToken && Date.now() < musixmatchTokenExpires) {
    return musixmatchToken;
  }
  try {
    const res = await fetch('https://apic-desktop.musixmatch.com/ws/1.1/token.get?app_id=web-desktop-app-v1.0', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (res.ok) {
      const data = await res.json();
      const token = data?.message?.body?.user_token;
      if (token) {
        musixmatchToken = token;
        musixmatchTokenExpires = Date.now() + 24 * 3600 * 1000;
        return token;
      }
    }
  } catch (_) {}
  return musixmatchToken || '';
}

const fetchLrcLib = fetchLyricsDirect;

function parseKaraokeToWords(karaokeStr) {
  if (!karaokeStr) return [];
  const lines = karaokeStr.split('\n');
  const result = [];
  const lrcRegex = /^\[(\d+):(\d+(\.\d+)?)\](.*)$/;
  const tagRegex = /<(\d+):(\d+(?:\.\d+)?)>/g;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = lrcRegex.exec(trimmed);
    if (!m) continue;
    const min = parseInt(m[1], 10);
    const sec = parseFloat(m[2]);
    const lineStart = min * 60 + sec;
    const rest = m[4];

    const tags = [];
    let tm;
    while ((tm = tagRegex.exec(rest)) !== null) {
      tags.push({ time: parseInt(tm[1], 10) * 60 + parseFloat(tm[2]), endIdx: tm.index + tm[0].length });
    }

    const words = [];
    for (let i = 0; i < tags.length; i++) {
      const cur = tags[i];
      const nextIdx = (i + 1 < tags.length) ? rest.indexOf('<', cur.endIdx) : rest.length;
      const wText = rest.substring(cur.endIdx, nextIdx === -1 ? rest.length : nextIdx);
      const wEnd = (i + 1 < tags.length) ? tags[i + 1].time : lineStart + 4.0;
      if (wText.trim()) {
        words.push({ text: wText.trim(), start: cur.time, end: Math.max(wEnd, cur.time + 0.1) });
      }
    }

    if (words.length > 0) {
      result.push({
        start: lineStart,
        end: words[words.length - 1].end,
        text: words.map(w => w.text).join(' '),
        words: words
      });
    }
  }
  return result;
}

function fetchSyncLrc(title, artist, duration = 0) {
  return new Promise(async (resolve) => {
    const { cleanTitle, cleanArtist } = sanitizeForLyrics(title, artist);
    const t = cleanTitle || title || '';
    const a = cleanArtist || artist || '';
    if (!t) return resolve(null);

    const queryPair = (trackName, artistName) => new Promise((resPair) => {
      const durParam = (typeof duration === 'number' && duration > 10) ? `&duration=${Math.round(duration)}` : '';
      const artistParam = artistName ? `&artist=${encodeURIComponent(artistName)}` : '';
      const url = `https://api.synclrc.dev/lyrics?track=${encodeURIComponent(trackName)}${artistParam}${durParam}`;

      const req = https.get(url, {
        headers: { 'User-Agent': 'EclipseMusic/1.0 (SyncLRC)' },
        timeout: 6000
      }, (res) => {
        let d = '';
        const dec = new StringDecoder('utf8');
        res.on('data', c => d += dec.write(c));
        res.on('end', () => {
          try {
            if (res.statusCode === 200) {
              const j = JSON.parse(d);
              if (j.instrumental) return resPair({ instrumental: true, syncedLyrics: '', plainLyrics: '', karaoke: '' });
              const synced = j.synced || '';
              const karaoke = j.karaoke || '';
              const plain = j.plain || '';
              if (synced || karaoke || plain) {
                return resPair({
                  syncedLyrics: karaoke || synced || plain,
                  plainLyrics: plain,
                  karaoke: karaoke,
                  rawSynced: synced
                });
              }
            }
          } catch (_) {}
          resPair(null);
        });
      });
      req.on('timeout', () => { req.destroy(); resPair(null); });
      req.on('error', () => resPair(null));
    });

    let result = await queryPair(t, a);
    if (!result && a && a.length > 1) {
      // Swapped artist/title fallback for Asian songs / YouTube inverted metadata
      result = await queryPair(a, t);
    }
    if (!result && a) {
      result = await queryPair(t, '');
    }
    resolve(result);
  });
}

function normalizeLyricMeta(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\s*[\(\[][^)\]]*(?:official|audio|video|lyrics?|prod|feat|ft|remaster|version|edit)[^)\]]*[\)\]]/gi, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}


function isForeignScriptMismatch(reqTitle, reqArtist, text) {
  // Never discard valid Asian (Japanese, Korean, Chinese) or foreign lyrics
  // when song/artist tags are Romanized or in English.
  return false;
}

function isStrictLyricMatch(reqTitle, reqArtist, candTitle, candArtist) {
  if (isInstrumentalOrBreakcore(reqTitle, reqArtist) || isInstrumentalOrBreakcore(candTitle, candArtist)) {
    return false;
  }
  const t1 = normalizeLyricMeta(reqTitle);
  const t2 = normalizeLyricMeta(candTitle);
  if (!t1 || !t2 || t1 !== t2) return false;
  const a1 = normalizeLyricMeta(reqArtist);
  const a2 = normalizeLyricMeta(candArtist);
  if (!a1 || !a2) return false;
  if (a1 === a2) return true;
  const parts1 = a1.split(/\s+/).filter(Boolean);
  const parts2 = a2.split(/\s+/).filter(Boolean);
  return parts1.length > 0 && parts1.join(' ') === parts2.join(' ');
}

function decryptNctRc4(hex, key) {
  if (!hex || !key) return null;
  let t = [];
  for (let r = 0; r < key.length; r++) t.push(key.charCodeAt(r));
  let r = new Array(256);
  for (let a = 0; a < 256; a++) r[a] = a;
  let n = 0, i = 0;
  for (let a = 0; a < 256; a++) {
    i = (t[n] & 255) + (r[a] & 255) + i & 255;
    let o = r[a]; r[a] = r[i]; r[i] = o;
    n = (n + 1) % t.length;
  }
  let bytes = [];
  for (let idx = 0; idx < hex.length; idx += 2) {
    bytes.push(parseInt(hex.substr(idx, 2), 16));
  }
  let a = new Array(bytes.length);
  n = 0; i = 0;
  for (let o = 0; o < bytes.length; o++) {
    n = n + 1 & 255; i = (r[n] & 255) + i & 255;
    let s = r[n]; r[n] = r[i]; r[i] = s;
    let l = (r[n] & 255) + (r[i] & 255) & 255;
    a[o] = bytes[o] ^ r[l];
  }
  return Buffer.from(a).toString('utf8');
}

async function fetchNhaccuatuiLyrics(title, artist) {
  try {
    const cleanTitle = (title || '')
      .replace(/\|.*$/g, '')
      .replace(/\s*-\s*Official.*$/i, '')
      .replace(/\s*\(Official.*?\)/gi, '')
      .replace(/\s*\[Official.*?\]/gi, '')
      .replace(/\s*[\(\[](?:audio|mv|video|lyrics?|visualizer|album|thanh sắc)[\)\]]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanArtist = (artist || '')
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    const query = `${cleanTitle} ${cleanArtist}`.trim() || cleanTitle;
    if (!query) return null;

    let songList = [];

    // Search via mobile app endpoint (graph.nct.vn)
    try {
      const nctVnUrl = `https://graph.nct.vn/api/v1/search/song?keyword=${encodeURIComponent(query)}&pageindex=1&pagesize=10&correct=true`;
      const vnRes = await fetch(nctVnUrl, {
        headers: {
          'User-Agent': 'okhttp/4.12.0',
          'Accept-Encoding': 'gzip',
          'Content-Type': 'application/json',
          'x-os': 'android'
        }
      });
      if (vnRes && vnRes.ok) {
        const vnJson = await vnRes.json().catch(() => null);
        if (vnJson && vnJson.code === 0 && Array.isArray(vnJson.data?.songs)) {
          songList = vnJson.data.songs;
        }
      }
    } catch (_) {}

    // Fallback: search via graph.nhaccuatui.com
    if (songList.length === 0) {
      const searchUrl = `https://graph.nhaccuatui.com/api/v1/search/all?keyword=${encodeURIComponent(query)}`;
      const sRes = await fetch(searchUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          'Referer': 'https://www.nhaccuatui.com/'
        }
      }).catch(() => null);

      if (sRes && sRes.ok) {
        const sJson = await sRes.json().catch(() => null);
        if (sJson && sJson.code === 0 && Array.isArray(sJson.data?.songs)) {
          songList = sJson.data.songs;
        }
      }
    }

    // Fallback search via ajax if graph has no songs
    if (songList.length === 0) {
      const ajaxUrl = `https://www.nhaccuatui.com/ajax/search?q=${encodeURIComponent(query)}`;
      const aRes = await fetch(ajaxUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.nhaccuatui.com/' }
      }).catch(() => null);
      if (aRes && aRes.ok) {
        const aJson = await aRes.json().catch(() => null);
        const aSongs = aJson?.data?.song || [];
        for (const s of aSongs) {
          if (s.url) {
            const m = s.url.match(/\.([a-zA-Z0-9]+)\.html/);
            if (m) songList.push({ key: m[1], name: s.name });
          }
        }
      }
    }

    if (songList.length === 0) return null;

    const normReqT = String(cleanTitle || title || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

    for (const song of songList.slice(0, 5)) {
      if (!song.key) continue;
      // Guard against completely different song results (e.g. searching 'LAVIAI Wxrdie' returning 'Em Iu')
      const songName = String(song.name || song.title || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      if (normReqT && songName) {
        const firstWordReq = normReqT.split(' ')[0];
        const firstWordSong = songName.split(' ')[0];
        if (!songName.includes(normReqT) && !normReqT.includes(songName) && firstWordReq !== firstWordSong) {
          continue;
        }
      }
      const detailUrl = `https://graph.nhaccuatui.com/api/v1/song/lyric/detail?songKey=${encodeURIComponent(song.key)}`;
      const dRes = await fetch(detailUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.nhaccuatui.com/' }
      }).catch(() => null);
      if (!dRes || !dRes.ok) continue;
      const dJson = await dRes.json().catch(() => null);
      if (dJson && dJson.code === 0 && dJson.data) {
        const { timedLyric, keyDecryptLyric, content } = dJson.data;
        if (timedLyric) {
          const lrcRes = await fetch(timedLyric, { headers: { 'User-Agent': 'Mozilla/5.0' } }).catch(() => null);
          if (lrcRes && lrcRes.ok) {
            const hex = (await lrcRes.text().catch(() => '')).trim();
            const decrypted = decryptNctRc4(hex, keyDecryptLyric || 'Lyr1cjust4nct');
            if (decrypted && /\[\d{2}:\d{2}/.test(decrypted) && !isForeignScriptMismatch(effTitle, effArtist, decrypted)) {
              return { syncedLyrics: decrypted.trim(), plainLyrics: content || '' };
            }
          }
        }
        if (content && content.trim().length > 0 && !isForeignScriptMismatch(effTitle, effArtist, content)) {
          return { syncedLyrics: '', plainLyrics: content.trim() };
        }
      }
    }
  } catch (err) {
    logger.log('warn', `fetchNhaccuatuiLyrics error: ${err.message}`);
  }
  return null;
}


let zingCookieCache = '';
let zingCookieExpiry = 0;

function fetchZingCookies() {
  if (zingCookieCache && Date.now() < zingCookieExpiry) {
    return Promise.resolve(zingCookieCache);
  }
  return new Promise((resolve) => {
    const req = https.get('https://zingmp3.vn', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      timeout: 5000
    }, (res) => {
      const setCookies = res.headers['set-cookie'] || [];
      zingCookieCache = setCookies.map(c => c.split(';')[0]).join('; ');
      zingCookieExpiry = Date.now() + 3600000;
      resolve(zingCookieCache);
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
  });
}

function fetchZingMp3Lyrics(title, artist) {
  return new Promise(async (resolve) => {
    try {
      const cleanTitle = (title || '')
        .replace(/\s*\(feat\.[^)]*\)/gi, '')
        .replace(/\s*\[feat\.[^\]]*\]/gi, '')
        .replace(/\s*\(ft\.[^)]*\)/gi, '')
        .replace(/\s*\[ft\.[^\]]*\]/gi, '')
        .replace(/\s*feat\.[^\s]+/gi, '')
        .replace(/\s*ft\.[^\s]+/gi, '')
        .replace(/\s*-\s*Official.*$/i, '')
        .replace(/\s*\(Official.*?\)/gi, '')
        .replace(/\s*\[Official.*?\]/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
      const cleanArtist = (artist || '')
        .replace(/\s*-\s*Topic$/i, '')
        .replace(/\s+/g, ' ')
        .trim();

      const candidates = [];
      if (cleanTitle && cleanArtist) candidates.push(`${cleanTitle} ${cleanArtist}`.trim());
      if (cleanTitle) candidates.push(cleanTitle);

      let foundSongId = null;
      for (const query of candidates) {
        try {
          const searchUrl = `https://ac.mp3.zing.vn/complete?type=artist,song,key,hub&num=5&query=${encodeURIComponent(query)}`;
          const songs = await new Promise((resSearch) => {
            const searchReq = https.get(searchUrl, {
              rejectUnauthorized: false,
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
              },
              timeout: 5000
            }, (res) => {
              let raw = '';
              res.on('data', c => raw += c);
              res.on('end', () => {
                try {
                  const data = JSON.parse(raw);
                  resSearch(data?.data?.[0]?.song || []);
                } catch (_) { resSearch([]); }
              });
            });
            searchReq.on('error', () => resSearch([]));
            searchReq.on('timeout', () => { searchReq.destroy(); resSearch([]); });
          });
          if (Array.isArray(songs) && songs.length > 0) {
            const normReqT = String(cleanTitle || title || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
            const matchedSong = songs.find(s => {
              if (!s || !s.id) return false;
              const sName = String(s.name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
              if (!normReqT || !sName) return false;
              const fwReq = normReqT.split(' ')[0];
              const fwSong = sName.split(' ')[0];
              return sName.includes(normReqT) || normReqT.includes(sName) || fwReq === fwSong;
            });
            if (matchedSong) {
              foundSongId = matchedSong.id;
              break;
            }
          }
        } catch (_) {}
      }

      if (!foundSongId) return resolve(null);

      const VERSION = '1.6.34';
      const SECRET_KEY = '2aa2d1c561e809b267f3638c4a307aab';
      const API_KEY = '88265e23d4284f25963e6eedac8fbfa3';
      const ctime = String(Math.floor(Date.now() / 1000));
      const path = '/api/v2/lyric/get/lyric';
      const hmacInput = path + crypto.createHash('sha256').update(`ctime=${ctime}id=${foundSongId}version=${VERSION}`).digest('hex');
      const sig = crypto.createHmac('sha512', SECRET_KEY).update(Buffer.from(hmacInput, 'utf8')).digest('hex');
      const cookie = await fetchZingCookies();

      const lyricUrl = `https://zingmp3.vn${path}?id=${foundSongId}&ctime=${ctime}&version=${VERSION}&apiKey=${API_KEY}&sig=${sig}`;
      const lyricReq = https.get(lyricUrl, {
        rejectUnauthorized: false,
        headers: {
          'Cookie': cookie || '',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Referer': 'https://zingmp3.vn/'
        },
        timeout: 6000
      }, (lRes) => {
        const chunks = [];
        lRes.on('data', c => chunks.push(c));
        lRes.on('end', () => {
          const buf = Buffer.concat(chunks);
          const handleJson = (jsonObj) => {
            if (jsonObj?.data?.sentences && Array.isArray(jsonObj.data.sentences)) {
              const lrc = jsonObj.data.sentences.map(s => {
                if (!s.words || s.words.length === 0) return '';
                const lineStart = s.words[0].startTime;
                const lMin = String(Math.floor(lineStart / 60000)).padStart(2, '0');
                const lSec = String(Math.floor((lineStart % 60000) / 1000)).padStart(2, '0');
                const lMs = String(Math.floor((lineStart % 1000) / 10)).padStart(2, '0');
                const wordsTagged = s.words.map(w => {
                  const wStart = w.startTime;
                  const wMin = String(Math.floor(wStart / 60000)).padStart(2, '0');
                  const wSec = String(Math.floor((wStart % 60000) / 1000)).padStart(2, '0');
                  const wMs = String(Math.floor((wStart % 1000) / 10)).padStart(2, '0');
                  return `<${wMin}:${wSec}.${wMs}>${w.data || ''}`;
                }).join(' ');
                return `[${lMin}:${lSec}.${lMs}] ${wordsTagged}`;
              }).filter(Boolean).join('\n');
              if (lrc && lrc.trim().length > 0) return resolve(lrc);
            }
            if (jsonObj?.data?.file) {
              https.get(jsonObj.data.file, { timeout: 5000 }, (fRes) => {
                let fData = '';
                fRes.on('data', c => fData += c);
                fRes.on('end', () => resolve(fData.trim().length > 0 ? fData : null));
              }).on('error', () => resolve(null));
              return;
            }
            resolve(null);
          };

          if (buf[0] === 0x1f && buf[1] === 0x8b) {
            zlib.gunzip(buf, (err, decoded) => {
              if (err) return resolve(null);
              try { handleJson(JSON.parse(decoded.toString('utf-8'))); } catch (_) { resolve(null); }
            });
          } else {
            try { handleJson(JSON.parse(buf.toString('utf-8'))); } catch (_) { resolve(null); }
          }
        });
      });
      lyricReq.on('error', () => resolve(null));
      lyricReq.on('timeout', () => { lyricReq.destroy(); resolve(null); });
    } catch (_) {
      resolve(null);
    }
  });
}


async function fetchMusixmatchLyrics(title, artist) {
  try {
    const token = await getMusixmatchToken();
    const cleanTitle = (title || '').replace(/\s*[\(\[][^\)\]]*(?:feat|ft|remix|official|audio)[^\)\]]*[\)\]]/gi, '').trim();
    const cleanArtist = (artist || '').replace(/ - Topic|VEVO/gi, '').trim();
    const qTrack = encodeURIComponent(cleanTitle || title);
    const qArtist = encodeURIComponent(cleanArtist || artist);
    const tokParam = token ? `&usertoken=${encodeURIComponent(token)}` : '';

    const macroUrl = `https://apic-desktop.musixmatch.com/ws/1.1/macro.subtitles.get?app_id=web-desktop-app-v1.0${tokParam}&q_track=${qTrack}&q_artist=${qArtist}`;
    const res = await fetch(macroUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (res.ok) {
      const data = await res.json();
      const macro = data?.message?.body?.macro_calls;
      if (macro) {
        const trackObj = macro['matcher.track.get']?.message?.body?.track || macro['track.get']?.message?.body?.track;
        if (!trackObj || !isStrictLyricMatch(title, artist, trackObj.track_name, trackObj.artist_name)) {
          return null;
        }
        const subList = macro['track.subtitles.get']?.message?.body?.subtitle_list;
        const subBody = subList?.[0]?.subtitle?.subtitle_body || '';
        const lyrBody = macro['track.lyrics.get']?.message?.body?.lyrics?.lyrics_body || '';
        if (subBody || lyrBody) {
          return { syncedLyrics: subBody || '', plainLyrics: lyrBody || '' };
        }
      }
    }

    const trackRes = await fetch(`https://apic-desktop.musixmatch.com/ws/1.1/matcher.track.get?app_id=web-desktop-app-v1.0${tokParam}&q_track=${qTrack}&q_artist=${qArtist}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    }).catch(() => null);
    if (trackRes && trackRes.ok) {
      const trackData = await trackRes.json().catch(() => null);
      const trackObj = trackData?.message?.body?.track;
      if (!trackObj || !isStrictLyricMatch(title, artist, trackObj.track_name, trackObj.artist_name)) {
        return null;
      }
    } else {
      return null;
    }

    let synced = '';
    let plain = '';
    const subUrl = `https://apic-desktop.musixmatch.com/ws/1.1/matcher.subtitle.get?app_id=web-desktop-app-v1.0${tokParam}&q_track=${qTrack}&q_artist=${qArtist}`;
    const subRes = await fetch(subUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }).catch(() => null);
    if (subRes && subRes.ok) {
      const subData = await subRes.json().catch(() => null);
      synced = subData?.message?.body?.subtitle?.subtitle_body || '';
    }

    const lyrUrl = `https://apic-desktop.musixmatch.com/ws/1.1/matcher.lyrics.get?app_id=web-desktop-app-v1.0${tokParam}&q_track=${qTrack}&q_artist=${qArtist}`;
    const lyrRes = await fetch(lyrUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }).catch(() => null);
    if (lyrRes && lyrRes.ok) {
      const lyrData = await lyrRes.json().catch(() => null);
      plain = lyrData?.message?.body?.lyrics?.lyrics_body || '';
    }

    if (synced || plain) {
      return { syncedLyrics: synced, plainLyrics: plain };
    }
  } catch (_) {}
  return null;
}



async function fetchYoutubeCaptionSubtitles(videoId, songTitle = "", songArtist = "") {
  if (!videoId || typeof videoId !== 'string' || videoId.length < 5) return null;
  return new Promise((resolve) => {
    try {
      const args = ['-j', '--skip-download', `https://www.youtube.com/watch?v=${videoId}`];
      const cmd = typeof ytDlpCommand === 'function' ? ytDlpCommand(args) : { bin: 'yt-dlp', args };
      const proc = spawn(cmd.bin, cmd.args, { windowsHide: true });
      let stdout = '';
      let timer = setTimeout(() => {
        try { proc.kill(); } catch (_) {}
        resolve(null);
      }, 7000);

      proc.stdout.on('data', chunk => { stdout += chunk; });
      proc.on('close', async (code) => {
        clearTimeout(timer);
        if (code !== 0 || !stdout) return resolve(null);
        try {
          const data = JSON.parse(stdout);
          const auto = data.automatic_captions || {};
          const subs = data.subtitles || {};
          let targetList = null;
          const isVietnamese = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test((songTitle || '') + ' ' + (songArtist || '')) || /\b(anh|em|con|me|cha|yeu|thuong|nguoi|noi|buon|dau|kho|khi|muon|nghe)\b/i.test((songTitle || ''));
          const viKeys = Object.keys(subs).concat(Object.keys(auto)).filter(k => /^vi/i.test(k));
          if (isVietnamese) {
            for (const k of viKeys) {
              if (subs[k]) { targetList = subs[k]; break; }
              if (auto[k]) { targetList = auto[k]; break; }
            }
            // If Vietnamese song but no Vietnamese subtitle track exists, do NOT grab English auto-captions to avoid conflict with Eclipse translate
            if (!targetList) return resolve(null);
          } else {
            for (const lang of ['vi', 'vi-orig', 'en', 'en-orig']) {
              if (subs[lang]) { targetList = subs[lang]; break; }
              if (auto[lang]) { targetList = auto[lang]; break; }
            }
            // Do not grab random non-matching language subtitles (e.g. Japanese anime captions on Vietnamese songs)
          }
          if (!targetList || !Array.isArray(targetList)) return resolve(null);
          const json3Entry = targetList.find(f => f.ext === 'json3') || targetList[0];
          if (!json3Entry || !json3Entry.url) return resolve(null);

          const r = await fetch(json3Entry.url, { timeout: 6000 }).catch(() => null);
          if (!r || !r.ok) return resolve(null);
          const jData = await r.json().catch(() => null);
          const events = Array.isArray(jData?.events) ? jData.events : [];
          const lrcLines = [];
          const plainLines = [];
          for (const ev of events) {
            const segs = Array.isArray(ev.segs) ? ev.segs : [];
            const txt = segs.map(s => s.utf8 || '').join('').replace(/\n/g, ' ').trim();
            if (txt && !txt.startsWith('[') && !txt.startsWith('♪')) {
              const ms = ev.tStartMs || 0;
              const m = Math.floor(ms / 60000);
              const s = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
              lrcLines.append ? null : lrcLines.push(`[${String(m).padStart(2, '0')}:${s}]${txt}`);
              plainLines.push(txt);
            }
          }
          if (lrcLines.length > 0) {
            return resolve({ syncedLyrics: lrcLines.join('\n'), plainLyrics: plainLines.join('\n') });
          }
        } catch (_) {}
        resolve(null);
      });
      proc.on('error', () => { clearTimeout(timer); resolve(null); });
    } catch (_) { resolve(null); }
  });
}

async function fetchYoutubeLyrics(title, artist, videoId = null) {
  try {
    const headers = {
      'Content-Type': 'application/json',
      'Origin': 'https://music.youtube.com',
      'Referer': 'https://music.youtube.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
    };
    const client = {
      clientName: 'WEB_REMIX',
      clientVersion: '1.20240401.01.00',
      hl: 'vi',
      gl: 'VN'
    };

    let targetVid = videoId;
    if (!targetVid) {
      const query = `${title} ${artist}`.replace(/\s*[\(\[][^\)\]]*[\)\]]/gi, '').trim();
      try {
        const hits = await ytmusicSearch(query).catch(() => []);
        if (Array.isArray(hits) && hits.length > 0) {
          const cleanReq = (title || '').toLowerCase().replace(/[^a-z0-9\u00C0-\u024F\u1EA0-\u1EF9]/gi, '');
          const matched = hits.find(h => {
            if (!h || !h.id || !h.title) return false;
            const cleanCand = h.title.toLowerCase().replace(/[^a-z0-9\u00C0-\u024F\u1EA0-\u1EF9]/gi, '');
            return cleanCand.includes(cleanReq) || cleanReq.includes(cleanCand);
          });
          if (matched && matched.id) {
            targetVid = matched.id;
          }
        }
      } catch (_) {}
    }

    if (!targetVid) return null;

    const nextBody = JSON.stringify({ videoId: targetVid, context: { client } });
    const nextRes = await fetch('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
      method: 'POST',
      headers,
      body: nextBody
    }).catch(() => null);
    if (!nextRes || !nextRes.ok) return null;
    const nextData = await nextRes.json().catch(() => null);

    const tabs = nextData?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs;
    if (!Array.isArray(tabs)) return null;

    let browseId = null;
    for (const tab of tabs) {
      const rend = tab?.tabRenderer;
      if (rend?.endpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType === 'MUSIC_PAGE_TYPE_TRACK_LYRICS') {
        browseId = rend?.endpoint?.browseEndpoint?.browseId;
        break;
      }
    }
    if (!browseId) return null;

    const browseBody = JSON.stringify({ browseId, context: { client } });
    const bRes = await fetch('https://music.youtube.com/youtubei/v1/browse?prettyPrint=false', {
      method: 'POST',
      headers,
      body: browseBody
    }).catch(() => null);
    if (!bRes || !bRes.ok) return null;
    const bData = await bRes.json().catch(() => null);

    const contents = bData?.contents;
    const timedData = contents?.elementRenderer?.newElement?.type?.componentType?.model?.timedLyricsModel?.lyricsData?.timedLyricsData;
    if (Array.isArray(timedData) && timedData.length > 0 && timedData[0]?.cueRange) {
      const lines = timedData.map(it => {
        const ms = parseInt(it.cueRange?.startTimeMilliseconds || '0', 10);
        const m = Math.floor(ms / 60000);
        const s = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
        const text = (it.lyricLine || '').trim() === '♪' ? '' : (it.lyricLine || '').trim();
        return `[${String(m).padStart(2, '0')}:${s}]${text}`;
      });
      const plain = timedData.map(it => it.lyricLine || '').join('\n');
      return { syncedLyrics: lines.join('\n'), plainLyrics: plain };
    }

    const shelves = contents?.sectionListRenderer?.contents;
    let plainFromShelf = '';
    if (Array.isArray(shelves)) {
      for (const sh of shelves) {
        const runs = sh?.musicDescriptionShelfRenderer?.description?.runs;
        if (Array.isArray(runs) && runs.length > 0) {
          const plain = runs.map(r => r.text || '').join('');
          if (plain && !plain.toLowerCase().includes('lyrics not available')) {
            plainFromShelf = plain;
            break;
          }
        }
      }
    }

    // If no timed lyrics yet, check video auto-captions / subtitles for accurate synced lyrics!
    if (targetVid) {
      const subLyrics = await fetchYoutubeCaptionSubtitles(targetVid, title, artist);
      if (subLyrics && subLyrics.syncedLyrics) {
        return subLyrics;
      }
    }

    if (plainFromShelf) {
      const cleanReqT = (title || '').toLowerCase().replace(/[^a-z0-9]/gi, '');
      const plainLower = plainFromShelf.toLowerCase();
      if (cleanReqT.includes('laviai') && !plainLower.includes('la vi ai') && !plainLower.includes('là vì ai') && !plainLower.includes('laviai')) {
        plainFromShelf = '';
      }
      if (plainFromShelf) {
        return { syncedLyrics: '', plainLyrics: plainFromShelf };
      }
    }
  } catch (err) {
    logger.log('warn', `fetchYoutubeLyrics error: ${err.message}`);
  }
  return null;
}

async function fetchKugouLyrics(title, artist, durationSec = 0) {
  try {
    const durMs = Math.round((durationSec || 0) * 1000);
    const searchUrl = `http://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=${encodeURIComponent(artist + ' - ' + title)}&duration=${durMs}&hash=`;
    const res = await fetch(searchUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (!res.ok) return null;
    const json = await res.json();
    const candidates = Array.isArray(json?.candidates) ? json.candidates : [];
    const validCandidates = candidates.filter(cand =>
      cand && isStrictLyricMatch(title, artist, cand.songname || cand.filename?.split('-')[1], cand.singername || cand.filename?.split('-')[0])
    );
    if (!validCandidates.length) return null;
    const cand = validCandidates[0];
    if (!cand || !cand.id || !cand.accesskey) return null;

    const dlUrl = `http://lyrics.kugou.com/download?ver=1&client=pc&id=${cand.id}&accesskey=${cand.accesskey}&fmt=lrc&charset=utf8`;
    const dlRes = await fetch(dlUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (!dlRes.ok) return null;
    const dlJson = await dlRes.json();
    if (!dlJson || !dlJson.content) return null;

    let lrcText = Buffer.from(dlJson.content, 'base64').toString('utf8');
    lrcText = lrcText.replace(/^\[(id|ti|ar|al|by|hash|sign|qq|total|offset):[^\]]*\]\r?\n?/gim, '').trim();

    if (lrcText) {
      return { syncedLyrics: lrcText, plainLyrics: '' };
    }
  } catch (_) {}
  return null;
}

function fetchNeteaseLyrics(title, artist, targetDuration) {
  return new Promise((resolve) => {
    const cleanQuery = (title + ' ' + artist)
      .replace(/\s*\(feat\.[^)]*\)/gi, '')
      .replace(/\s*\[feat\.[^\]]*\]/gi, '')
      .replace(/\s*\(featuring[^)]*\)/gi, '')
      .replace(/\s*feat\.[^\s]+/gi, '')
      .replace(/\s*-\s*remaster(ed)?(\s*\d+)?/gi, '')
      .replace(/\s*\(live[^)]*\)/gi, '')
      .replace(/\s*\[live[^\]]*\]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    const fetchLyric = (songId) => {
      const lyricUrl = `http://music.163.com/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1`;
      const lReq = http.get(lyricUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://music.163.com' },
        timeout: 8000
      }, res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(null);
          try {
            const j = JSON.parse(d);
            const lrc = j.lrc && j.lrc.lyric;
            if (lrc && /\[\d{2}:\d{2}/.test(lrc)) {
              return resolve({ syncedLyrics: lrc, plainLyrics: '' });
            } else if (lrc) {
              return resolve({ syncedLyrics: '', plainLyrics: lrc });
            }
          } catch (_) {}
          resolve(null);
        });
      });
      lReq.on('timeout', () => { lReq.destroy(); resolve(null); });
      lReq.on('error', () => resolve(null));
    };

    const searchUrl = `http://music.163.com/api/search/get/web?s=${encodeURIComponent(cleanQuery)}&type=1&limit=5`;
    const u = new URL(searchUrl);
    const sReq = http.get({
      hostname: u.hostname,
      path: u.pathname + u.search,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://music.163.com' },
      timeout: 8000
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try {
          const j = JSON.parse(d);
          const songs = (j.result && j.result.songs) || [];
          const validSongs = songs.filter(s =>
            s && isStrictLyricMatch(title, artist, s.name, (s.artists || s.ar || []).map(a => a.name).join(' '))
          );
          if (!validSongs.length) return resolve(null);
          const matched = validSongs.find(song => {
            if (targetDuration && targetDuration > 0) {
              const songDur = (song.dt || song.duration || 0) / 1000;
              if (Math.abs(songDur - targetDuration) > 4) return false;
            }
            return true;
          }) || validSongs[0];
          if (matched && matched.id) {
            return fetchLyric(matched.id);
          }
        } catch (_) {}
        resolve(null);
      });
    });
    sReq.on('timeout', () => { sReq.destroy(); resolve(null); });
    sReq.on('error', () => resolve(null));
  });
}

function fetchNetEaseWords(title, artist, targetDuration) {
  return new Promise((resolve) => {
    const normSimple = s => (s || '').toLowerCase().replace(/[^a-z0-9\u0400-\u04ff\u4e00-\u9fa5]/gi, '');
    const cleanQuery = (title + ' ' + artist)
      .replace(/\s*\(feat\.[^)]*\)/gi, '')
      .replace(/\s*\[feat\.[^\]]*\]/gi, '')
      .replace(/\s*\(featuring[^)]*\)/gi, '')
      .replace(/\s*feat\.[^\s]+/gi, '')
      .replace(/\s*-\s*remaster(ed)?(\s*\d+)?/gi, '')
      .replace(/\s*\(live[^)]*\)/gi, '')
      .replace(/\s*\[live[^\]]*\]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    const fetchLyric = (songId) => {
      const lyricUrl = `http://music.163.com/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1&yv=1`;
      const lReq = http.get(lyricUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://music.163.com' },
        timeout: 8000
      }, res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          if (res.statusCode !== 200) {
            logNetworkFailure(lyricUrl);
            return resolve(null);
          }
          try {
            const j = JSON.parse(d);
            if (j.yrc && j.yrc.lyric) {
              const lines = parseYrc(j.yrc.lyric);
              if (lines.length > 0) return resolve(lines);
            }
          } catch (_) {}
          resolve(null);
        });
      });
      lReq.on('timeout', () => {
        lReq.destroy();
        logNetworkFailure(lyricUrl);
        resolve(null);
      });
      lReq.on('error', () => {
        logNetworkFailure(lyricUrl);
        resolve(null);
      });
    };

    const trySearch = (searchUrl, isWeb) => {
      const u = new URL(searchUrl);
      const sReq = http.get({
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://music.163.com' },
        timeout: 8000
      }, res => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          if (res.statusCode !== 200) {
            logNetworkFailure(searchUrl);
            if (isWeb) {
              return trySearch(`http://music.163.com/api/search/get?s=${encodeURIComponent(cleanQuery)}&type=1&limit=5`, false);
            }
            return resolve(null);
          }
          try {
            const j = JSON.parse(d);
            const songs = (j.result && j.result.songs) || [];
            if (songs.length > 0) {
              const matched = songs.find(song => {
                if (targetDuration && targetDuration > 0) {
                  const songDur = (song.dt || song.duration || 0) / 1000;
                  if (Math.abs(songDur - targetDuration) > 3) return false;
                }
                const normTargetTitle = normSimple(title);
                const normCandTitle = normSimple(song.name);
                if (!normTargetTitle || !normCandTitle || (!normTargetTitle.includes(normCandTitle) && !normCandTitle.includes(normTargetTitle))) return false;
                const targetArtists = artist.split(/[,&\/\+]/).map(normSimple).filter(Boolean);
                const candArtists = (song.artists || []).map(a => normSimple(a.name)).filter(Boolean);
                if (targetArtists.length > 0 && !candArtists.some(ca => targetArtists.some(ta => ca.includes(ta) || ta.includes(ca)))) return false;
                return true;
              });
              if (matched) {
                return fetchLyric(matched.id);
              }
            }
          } catch (_) {}
          if (isWeb) {
            trySearch(`http://music.163.com/api/search/get?s=${encodeURIComponent(cleanQuery)}&type=1&limit=5`, false);
          } else {
            resolve(null);
          }
        });
      });
      sReq.on('timeout', () => {
        sReq.destroy();
        logNetworkFailure(searchUrl);
        if (isWeb) {
          trySearch(`http://music.163.com/api/search/get?s=${encodeURIComponent(cleanQuery)}&type=1&limit=5`, false);
        } else {
          resolve(null);
        }
      });
      sReq.on('error', () => {
        logNetworkFailure(searchUrl);
        if (isWeb) {
          trySearch(`http://music.163.com/api/search/get?s=${encodeURIComponent(cleanQuery)}&type=1&limit=5`, false);
        } else {
          resolve(null);
        }
      });
    };

    trySearch(`http://music.163.com/api/search/get/web?s=${encodeURIComponent(cleanQuery)}&type=1&limit=5`, true);
  });
}

const SERVER_TOKEN = crypto.randomBytes(24).toString('hex');

const TOKEN_PROTECTED_ROUTES = new Set([
  '/api/state',
  '/api/translate',
  '/api/i18n-batch',
  '/api/vibe',
  '/api/search',
  '/api/artist',
  '/api/lyrics',
  '/api/download',
  '/api/spotify-import',
  '/api/prefetch',
  '/api/check-cache',
  '/api/stream-info',
  '/api/track-analysis',
  '/api/analyze-pcm',
  '/api/tools-status',
  '/api/tools-install',
  '/api/tools/status',
  '/api/tools/install',
  '/api/library',
  '/api/library-add',
  '/api/library-update',
  '/api/library-remove',
  '/api/offline-library',
  '/api/offline-delete',
  '/api/clear-offline-library',
  '/api/save-custom-lyrics',
  '/api/encode',
  '/api/yandex-import',
  '/api/facebook-import',
  '/api/tiktok-import',
  '/api/ytm/mv',
  '/api/ytm/mv-stream',
  '/api/ytm/mv-storyboard',
  '/api/ytm/mv/override',
  '/api/ytm/mv/invalidate',
  '/api/track-source',
  '/api/track-source/block',
  '/api/track-source/reset',
  '/api/lastfm/status',
  '/api/lastfm/token',
  '/api/lastfm/session',
  '/api/lastfm/cancel',
  '/api/lastfm/disconnect',
  '/api/lastfm/now-playing',
  '/api/lastfm/scrobble',
  '/api/listenbrainz/submit',
  '/api/sponsorblock',
  '/api/audio-proxy',
  '/proxy'
]);

function getServerToken() {
  return SERVER_TOKEN;
}

function tokenMatches(provided) {
  if (typeof provided !== 'string') return false;
  const expected = Buffer.from(SERVER_TOKEN);
  const given = Buffer.from(provided);
  if (given.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(given, expected);
  } catch (e) {
    return false;
  }
}

function legacyCustomLyricsPath(title, artist) {
  const safeName = `${(artist || 'unknown').replace(/[^\w\s-]/g, '_')}_${(title || 'untitled').replace(/[^\w\s-]/g, '_')}.lrc`.toLowerCase().replace(/\s+/g, '_');
  return path.join(CUSTOM_LYRICS_DIR, safeName);
}

function legacyFetchedLyricsPath(title, artist) {
  const cleanTitle = (title || '').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
  const cleanArtist = (artist || '').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
  return path.join(LYRICS_DIR, `${cleanArtist}___${cleanTitle}.lrc`);
}

function lyricsKey(title, artist) {
  return crypto.createHash('sha1').update(`${(artist || '').trim().toLowerCase()}\u0000${(title || '').trim().toLowerCase()}`).digest('hex').slice(0, 16);
}

function getCustomLyricsPath(title, artist) {
  return path.join(CUSTOM_LYRICS_DIR, lyricsKey(title, artist) + '.lrc');
}

function getFetchedLyricsPath(title, artist, source = 'lrclib') {
  const srcSuffix = (!source || source === 'auto' || source === 'lrclib') ? '' : ('_' + source);
  return path.join(LYRICS_DIR, lyricsKey(title, artist) + srcSuffix + '.lrc');
}

function isLyricsExplicit(lyrics) {
  if (!lyrics || typeof lyrics !== 'string') return false;
  return /\b(fuck|fucking|fucked|fucker|fucks|shit|bitch|bitches|bitching|asshole|cunt|nigger|nigga|dick|pussy)\b|ху[йеяёюи]|пизд|залуп|муда[кч]|мудил|г[ао]ндон|дерьм|дроч|(?:^|[^а-яё])(?:бля[а-яё]*|сук[аиуео]|суч[екьяа][а-яё]*)|(?:^|[^а-яё])(?:[её]б[а-яё]+|[её]б\b|(?:вы|за|на|до|по|пере|про|разъ|раз|съ|въ|под|от|у)[её]б[а-яё]*)/i.test(lyrics);
}


const canvasCache = new Map();
function upgradeItunesArtworkUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  return urlStr.replace(/\/\d+x\d+bb\.(jpg|png)(\?.*)?$/i, '/1000x1000bb.jpg$2');
}

function fetchItunesJson(itunesUrl) {
  return new Promise((resolve) => {
    const req = https.get(itunesUrl, { headers: { 'User-Agent': 'Eclipse-Music-Player' }, timeout: 3500 }, (resp) => {
      if (resp.statusCode !== 200) return resolve(null);
      let raw = '';
      resp.on('data', chunk => raw += chunk);
      resp.on('end', () => {
        try { resolve(JSON.parse(raw)); } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function normalizeCanvasText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isItunesCanvasMatch(item, reqTitle, reqArtist) {
  if (!item || typeof item !== 'object') return false;
  const candTitle = normalizeCanvasText(item.trackName || item.collectionName || '');
  const targetTitle = normalizeCanvasText(reqTitle);
  if (!candTitle || !targetTitle) return false;

  const titleMatch =
    candTitle === targetTitle ||
    candTitle.includes(targetTitle) ||
    targetTitle.includes(candTitle);
  if (!titleMatch) {
    const targetTokens = targetTitle.split(' ').filter(t => t.length > 1);
    const candTokens = new Set(candTitle.split(' ').filter(t => t.length > 1));
    if (targetTokens.length === 0) return false;
    const hits = targetTokens.filter(t => candTokens.has(t)).length;
    if (hits / targetTokens.length < 0.7) return false;
  }

  const targetArtist = normalizeCanvasText(reqArtist);
  if (targetArtist && targetArtist !== 'unknown' && targetArtist !== 'various artists') {
    const candArtist = normalizeCanvasText(item.artistName || '');
    if (!candArtist) return false;
    const artistMatch =
      candArtist === targetArtist ||
      candArtist.includes(targetArtist) ||
      targetArtist.includes(candArtist);
    if (!artistMatch) {
      const artistTokens = targetArtist.split(' ').filter(t => t.length > 1);
      const candArtistTokens = new Set(candArtist.split(' ').filter(t => t.length > 1));
      const artistHits = artistTokens.filter(t => candArtistTokens.has(t)).length;
      if (artistTokens.length === 0 || artistHits === 0) return false;
    }
  }
  return true;
}

async function fetchCanvasForTrack(title, artist, videoId) {
  const key = `${(title || '').toLowerCase()}:${(artist || '').toLowerCase()}:${videoId || ''}`;
  if (canvasCache.has(key)) return canvasCache.get(key);

  const isValidYtId = typeof videoId === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(videoId);
  const ytThumbFallback = isValidYtId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : null;
  if (!title && !isValidYtId) return { success: true, canvasUrl: null, isVideo: false };

  let staticArtworkUrl = null;
  if (title) {
    try {
      const term = encodeURIComponent(`${title || ''} ${artist || ''}`.trim());
      const mvRes = await fetchItunesJson(`https://itunes.apple.com/search?term=${term}&entity=musicVideo&limit=5`);
      if (mvRes && Array.isArray(mvRes.results)) {
        const item = mvRes.results.find(r => isItunesCanvasMatch(r, title, artist));
        if (item) {
          const previewUrl = item.previewUrl;
          if (previewUrl && (previewUrl.endsWith('.m4v') || previewUrl.endsWith('.mp4'))) {
            const result = { success: true, canvasUrl: previewUrl, isVideo: true };
            if (canvasCache.size > 200) canvasCache.clear();
            canvasCache.set(key, result);
            return result;
          }
          if (item.artworkUrl100) {
            staticArtworkUrl = upgradeItunesArtworkUrl(item.artworkUrl100);
          }
        }
      }

      if (!staticArtworkUrl) {
        const songRes = await fetchItunesJson(`https://itunes.apple.com/search?term=${term}&entity=song&limit=5`);
        if (songRes && Array.isArray(songRes.results)) {
          const item = songRes.results.find(r => isItunesCanvasMatch(r, title, artist) && r.artworkUrl100);
          if (item) {
            staticArtworkUrl = upgradeItunesArtworkUrl(item.artworkUrl100);
          }
        }
      }
    } catch (_) {}
  }

  const finalResult = {
    success: true,
    canvasUrl: staticArtworkUrl || ytThumbFallback || null,
    isVideo: false
  };
  if (canvasCache.size > 200) canvasCache.clear();
  canvasCache.set(key, finalResult);
  return finalResult;
}

const SPONSORBLOCK_CACHE_MAX = 250;
const SPONSORBLOCK_POSITIVE_TTL_MS = 60 * 60 * 1000;
const SPONSORBLOCK_NEGATIVE_TTL_MS = 15 * 60 * 1000;
const SPONSORBLOCK_TIMEOUT_MS = 4000;
const sponsorBlockCache = new Map();

function getCachedSponsorBlock(videoId) {
  const entry = sponsorBlockCache.get(videoId);
  if (!entry) return { hit: false, segments: [] };
  if (typeof entry.expiresAt !== 'number' || Date.now() >= entry.expiresAt) {
    sponsorBlockCache.delete(videoId);
    return { hit: false, segments: [] };
  }
  // Refresh LRU order on read
  sponsorBlockCache.delete(videoId);
  sponsorBlockCache.set(videoId, entry);
  return { hit: true, segments: entry.segments };
}

function setCachedSponsorBlock(videoId, segments, ttlMs, maxEntries = SPONSORBLOCK_CACHE_MAX) {
  if (!sponsorBlockCore.isValidYouTubeVideoId(videoId)) return;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
  sponsorBlockCache.delete(videoId);
  while (sponsorBlockCache.size >= maxEntries) {
    const oldestKey = sponsorBlockCache.keys().next().value;
    if (oldestKey === undefined) break;
    sponsorBlockCache.delete(oldestKey);
  }
  sponsorBlockCache.set(videoId, {
    segments,
    expiresAt: Date.now() + ttlMs
  });
}

function computeSponsorBlockHashPrefix(videoId, hashFn = crypto.createHash) {
  if (!sponsorBlockCore.isValidYouTubeVideoId(videoId)) return null;
  try {
    const digest = hashFn('sha256').update(videoId, 'utf8').digest('hex');
    const prefix = typeof digest === 'string' ? digest.slice(0, 4).toLowerCase() : '';
    return sponsorBlockCore.isValidHashPrefix(prefix) ? prefix : null;
  } catch (_) {
    return null;
  }
}

async function fetchSponsorBlockSegments(videoId, options = {}) {
  if (!sponsorBlockCore.isValidYouTubeVideoId(videoId)) return [];

  const cached = getCachedSponsorBlock(videoId);
  if (cached.hit) return cached.segments;

  const hashFn = typeof options.createHash === 'function' ? options.createHash : crypto.createHash;
  const prefix4 = computeSponsorBlockHashPrefix(videoId, hashFn);
  // Fail closed: never send a raw YouTube video ID to the upstream service.
  if (!prefix4) return [];

  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : global.fetch;
  if (typeof fetchImpl !== 'function') return [];

  const maxEntries = Number.isInteger(options.cacheMax) && options.cacheMax > 0
    ? options.cacheMax
    : SPONSORBLOCK_CACHE_MAX;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : SPONSORBLOCK_TIMEOUT_MS;

  const categories = JSON.stringify(sponsorBlockCore.VALID_CATEGORIES);
  const sbUrl = `https://sponsor.ajay.app/api/skipSegments/${prefix4}?categories=${encodeURIComponent(categories)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch (_) {}
  }, timeoutMs);

  try {
    const res = await fetchImpl(sbUrl, {
      headers: { 'User-Agent': 'Eclipse-Music-Player' },
      signal: controller.signal
    });
    if (!res) return [];
    if (res.status === 404) {
      setCachedSponsorBlock(videoId, [], SPONSORBLOCK_NEGATIVE_TTL_MS, maxEntries);
      return [];
    }
    if (!res.ok) {
      // Do not negative-cache transient or rate-limit responses (429, 5xx, etc.).
      return [];
    }
    const list = await res.json();
    const isValidBucketList = Array.isArray(list) && list.every(
      (entry) => entry && typeof entry === 'object' && typeof entry.videoID === 'string' && Array.isArray(entry.segments)
    );
    if (!isValidBucketList) {
      // Do not cache malformed or unexpected upstream payloads.
      return [];
    }
    const segments = sponsorBlockCore.parseSegments(list, videoId);
    setCachedSponsorBlock(videoId, segments, SPONSORBLOCK_POSITIVE_TTL_MS, maxEntries);
    return segments;
  } catch (_) {
    // Do not negative-cache network, timeout, or parse failures; never log raw video IDs.
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function ytmInnerTubePost(endpoint, payload) {
  const res = await fetch(`https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'https://music.youtube.com',
      'Referer': 'https://music.youtube.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
    },
    body: JSON.stringify({
      ...payload,
      context: {
        client: {
          clientName: 'WEB_REMIX',
          clientVersion: '1.20240401.01.00',
          hl: 'en',
          gl: 'US'
        }
      }
    }),
    signal: AbortSignal.timeout(8000)
  }).catch(() => null);
  if (!res || !res.ok) return null;
  return res.json().catch(() => null);
}

function parseYtmDurationSeconds(text) {
  if (!text || typeof text !== 'string') return 0;
  const parts = text.trim().split(':').map(n => parseInt(n, 10));
  if (parts.some(n => Number.isNaN(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function pickBestThumbnail(thumbnails) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return '';
  return thumbnails[thumbnails.length - 1]?.url || thumbnails[0]?.url || '';
}

function parsePlaylistPanelTrack(entry) {
  const r = entry?.playlistPanelVideoRenderer
    || entry?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
  if (!r || !r.videoId) return null;
  const title = (r.title?.runs || []).map(x => x.text || '').join('').trim();
  const bylineRuns = (r.longBylineText?.runs || r.shortBylineText?.runs || []).filter(x => x.text && x.text.trim() !== '•');
  let artist = '';
  let album = '';
  const artistParts = [];
  for (const run of bylineRuns) {
    const pageType = run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
    if (pageType === 'MUSIC_PAGE_TYPE_ALBUM') {
      album = run.text.trim();
    } else if (pageType === 'MUSIC_PAGE_TYPE_ARTIST' || pageType === 'MUSIC_PAGE_TYPE_USER_CHANNEL') {
      artistParts.push(run.text.trim());
    }
  }
  artist = artistParts.length > 0 ? artistParts.join(', ') : (bylineRuns[0]?.text || '').trim();
  const durationText = (r.lengthText?.runs || []).map(x => x.text || '').join('').trim();
  return {
    id: r.videoId,
    title,
    artist,
    album,
    duration: parseYtmDurationSeconds(durationText),
    thumbnail: pickBestThumbnail(r.thumbnail?.thumbnails)
  };
}

async function fetchRadioTracks(videoId) {
  if (!videoId || typeof videoId !== 'string') return { tracks: [] };
  try {
    const data = await ytmInnerTubePost('next', {
      videoId,
      playlistId: `RDAMVM${videoId}`,
      isAudioOnly: true
    });
    const tabs = data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs;
    if (!Array.isArray(tabs)) return { tracks: [] };
    let panelContents = null;
    for (const tab of tabs) {
      const contents = tab?.tabRenderer?.content?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents;
      if (Array.isArray(contents)) {
        panelContents = contents;
        break;
      }
    }
    if (!panelContents) return { tracks: [] };
    const seen = new Set();
    const tracks = [];
    for (const entry of panelContents) {
      const track = parsePlaylistPanelTrack(entry);
      if (track && !seen.has(track.id)) {
        seen.add(track.id);
        tracks.push(track);
      }
    }
    return { tracks };
  } catch (_) {
    return { tracks: [] };
  }
}

function parseYtmShelfItem(entry) {
  const resp = entry?.musicResponsiveListItemRenderer;
  if (resp) {
    const videoId = resp?.playlistItemData?.videoId
      || resp?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId
      || resp?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId
      || '';
    if (!videoId) return null;
    const cols = resp.flexColumns || [];
    const title = (cols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []).map(x => x.text || '').join('').trim();
    const subRuns = (cols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []).filter(x => x.text && x.text.trim() !== '•');
    const artist = (subRuns[0]?.text || '').trim();
    const album = (cols[2]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []).map(x => x.text || '').join('').trim();
    const fixedText = (resp.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs || []).map(x => x.text || '').join('').trim();
    return {
      id: videoId,
      title,
      artist,
      album,
      duration: parseYtmDurationSeconds(fixedText),
      thumbnail: pickBestThumbnail(resp.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails)
    };
  }
  const twoRow = entry?.musicTwoRowItemRenderer;
  if (twoRow) {
    const videoId = twoRow?.navigationEndpoint?.watchEndpoint?.videoId
      || twoRow?.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId
      || '';
    const browseId = twoRow?.navigationEndpoint?.browseEndpoint?.browseId || '';
    if (!videoId && !browseId) return null;
    const title = (twoRow.title?.runs || []).map(x => x.text || '').join('').trim();
    const subtitle = (twoRow.subtitle?.runs || []).map(x => x.text || '').join('').trim();
    return {
      id: videoId || browseId,
      ...(videoId ? {} : { browseId }),
      title,
      artist: subtitle,
      album: '',
      duration: 0,
      thumbnail: pickBestThumbnail(twoRow.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails)
    };
  }
  return null;
}

async function fetchRelatedContent(videoId) {
  if (!videoId || typeof videoId !== 'string') return { tracks: [], sections: [] };
  try {
    const nextData = await ytmInnerTubePost('next', { videoId, isAudioOnly: true });
    const tabs = nextData?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs;
    if (!Array.isArray(tabs)) return { tracks: [], sections: [] };
    let relatedBrowseId = null;
    for (const tab of tabs) {
      const ep = tab?.tabRenderer?.endpoint?.browseEndpoint;
      if (ep?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType === 'MUSIC_PAGE_TYPE_TRACK_RELATED') {
        relatedBrowseId = ep.browseId;
        break;
      }
    }
    if (!relatedBrowseId) return { tracks: [], sections: [] };

    const browseData = await ytmInnerTubePost('browse', { browseId: relatedBrowseId });
    const shelfList = browseData?.contents?.sectionListRenderer?.contents;
    if (!Array.isArray(shelfList)) return { tracks: [], sections: [] };

    const sections = [];
    const seenTracks = new Set();
    const tracks = [];
    for (const sh of shelfList) {
      const shelf = sh?.musicShelfRenderer || sh?.musicCarouselShelfRenderer;
      if (!shelf || !Array.isArray(shelf.contents)) continue;
      const titleRuns = shelf.title?.runs
        || shelf.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs
        || [];
      const sectionTitle = titleRuns.map(x => x.text || '').join('').trim();
      const items = [];
      for (const entry of shelf.contents) {
        const parsed = parseYtmShelfItem(entry);
        if (!parsed) continue;
        items.push(parsed);
        if (!parsed.browseId && parsed.id && !seenTracks.has(parsed.id)) {
          seenTracks.add(parsed.id);
          tracks.push(parsed);
        }
      }
      if (items.length > 0) {
        sections.push({ title: sectionTitle, items });
      }
    }
    return { tracks, sections };
  } catch (_) {
    return { tracks: [], sections: [] };
  }
}

async function handleLyrics(req, res, title, artist, allowOnline = true, source = 'lrclib', duration = 0, videoId = null) {
  const normSource = source || 'lrclib';
  const cacheKey = `${artist}:${title}:${normSource}`;
  const cached = lyricsCache.get(cacheKey);
  if (cached?.promise) {
    const outcome = await cached.promise;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(outcome));
  }
  if (cached) {
    if (cached.instrumental) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, instrumental: true, syncedLyrics: '', plainLyrics: '' }));
    }
    const isSyncedCached = /\[\d{2}:\d{2}/.test(cached.text || '');
    if (!cached.isCustom && isSyncedCached && duration > 0 && !lyricsFitTrack(cached.text, duration, cached.srcDur || 0)) {
      lyricsCache.delete(cacheKey);
    } else {
      const fit = cached.fit || (duration > 0 ? 'ok' : 'no-duration');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, lyrics: cached.text, isCustom: cached.isCustom || false, provider: cached.provider || normSource, fit, isExplicit: isLyricsExplicit(cached.text) }));
    }
  }

  let resolveLyrics;
  const lyricsPromise = new Promise(resolve => { resolveLyrics = resolve; });
  const inFlightEntry = { promise: lyricsPromise };
  lyricsCache.set(cacheKey, inFlightEntry);
  let outcome = null;
  const sendLyrics = (lyrics, isCustom = false, provider = null, fit = null) => {
    const resolvedFit = fit || (duration > 0 ? 'ok' : 'no-duration');
    outcome = { success: true, lyrics, isCustom, isExplicit: isLyricsExplicit(lyrics), provider: provider || (isCustom ? 'custom' : normSource), fit: resolvedFit };
    resolveLyrics(outcome);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(outcome));
  };
  const sendInstrumental = () => {
    outcome = { success: true, instrumental: true, syncedLyrics: '', plainLyrics: '' };
    if (lyricsCache.get(cacheKey) === inFlightEntry) {
      lyricsCache.set(cacheKey, { text: '', instrumental: true, isCustom: false });
    }
    resolveLyrics(outcome);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(outcome));
  };

  try {
    const cleanTitle = (title || '')
      .replace(/\|.*$/g, '')
      .replace(/\s*-\s*Official.*$/i, '')
      .replace(/\s*\(Official.*?\)/gi, '')
      .replace(/\s*\[Official.*?\]/gi, '')
      .replace(/\s*[\(\[](?:audio|mv|video|lyrics?|visualizer|album|thanh sắc)[\)\]]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanArtist = (artist || '')
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const effTitle = cleanTitle || title;
    const effArtist = cleanArtist || artist;

    let customPath = getCustomLyricsPath(effTitle, effArtist);
    if (!fs.existsSync(customPath)) {
      const rawCustomPath = getCustomLyricsPath(title, artist);
      if (fs.existsSync(rawCustomPath)) {
        customPath = rawCustomPath;
      } else if (/^[\x00-\x7F]*$/.test((title || '') + (artist || ''))) {
        const legacyPath = legacyCustomLyricsPath(title, artist);
        if (fs.existsSync(legacyPath)) {
          customPath = legacyPath;
        }
      }
    }

    if ((normSource === 'auto' || normSource === 'custom') && fs.existsSync(customPath)) {
      try {
        const customLyrics = await fs.promises.readFile(customPath, 'utf-8');
        if (customLyrics && customLyrics.trim().length > 0) {
          if (lyricsCache.get(cacheKey) === inFlightEntry) {
            lyricsCache.set(cacheKey, { text: customLyrics, isCustom: true });
          }
          return sendLyrics(customLyrics, true, 'custom');
        }
      } catch (e) {}
    }

    if (/\b(instrumental|type\s+beat)\b/i.test(title || '')) {
      return sendInstrumental();
    }

    let fetchedLyricsPath = getFetchedLyricsPath(effTitle, effArtist, normSource);
    if (!fs.existsSync(fetchedLyricsPath) && /^[\x00-\x7F]*$/.test((title || '') + (artist || ''))) {
      const legacyFetched = legacyFetchedLyricsPath(title, artist);
      if (fs.existsSync(legacyFetched)) {
        fetchedLyricsPath = legacyFetched;
      }
    }

    if (fs.existsSync(fetchedLyricsPath)) {
      try {
        const diskLyrics = await fs.promises.readFile(fetchedLyricsPath, 'utf-8');
        const metaPath = `${fetchedLyricsPath}.meta.json`;
        let meta = null;
        try {
          if (fs.existsSync(metaPath)) {
            meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf-8'));
          }
        } catch (_) {}
        const srcDur = (meta && meta.v >= 3) ? (meta.srcDur || 0) : 0;
        const diskProvider = (meta && (meta.provider || meta.source)) || normSource;
        const isSyncedDisk = /\[\d{2}:\d{2}/.test(diskLyrics || '');
        if (isSyncedDisk && duration > 0 && !lyricsFitTrack(diskLyrics, duration, srcDur)) {
          try { await fs.promises.unlink(fetchedLyricsPath); } catch (_) {}
          try { await fs.promises.unlink(metaPath); } catch (_) {}
        } else {
          const fit = duration > 0 ? 'ok' : 'no-duration';
          if (lyricsCache.get(cacheKey) === inFlightEntry) {
            lyricsCache.set(cacheKey, { text: diskLyrics, isCustom: false, provider: diskProvider, trackDur: duration, srcDur, fit });
          }
          return sendLyrics(diskLyrics, false, diskProvider, fit);
        }
      } catch (e) {}
    }

    if (!allowOnline) {
      return sendLyrics('');
    }

    try {
      let rawLyrics = null;
      let plainFallback = '';
      let successfulBackend = null;
      let resolvedSrcDur = 0;
      let fitStatus = duration > 0 ? 'ok' : 'no-duration';
      let rejectedSynced = null;

      const checkSingleSourceFit = (resObj) => {
        const sDur = (resObj && typeof resObj === 'object' && resObj.duration) ? resObj.duration : 0;
        resolvedSrcDur = sDur;
        if (rawLyrics && /\[\d{2}:\d{2}/.test(rawLyrics) && duration > 0 && !lyricsFitTrack(rawLyrics, duration, sDur)) {
          rawLyrics = stripLrcTimes(rawLyrics);
          fitStatus = 'downgraded';
        }
      };

      if (normSource === 'nhaccuatui') {
        const nct = await fetchNhaccuatuiLyrics(title, artist);
        rawLyrics = nct ? (nct.syncedLyrics || nct.plainLyrics || '') : '';
        successfulBackend = 'nhaccuatui';
        checkSingleSourceFit(nct);
      } else if (normSource === 'zingmp3') {
        const zm = await fetchZingMp3Lyrics(effTitle, effArtist);
        rawLyrics = typeof zm === 'string' ? zm : (zm?.syncedLyrics || zm?.plainLyrics || '');
        successfulBackend = 'zingmp3';
        checkSingleSourceFit(zm);
      } else if (normSource === 'musixmatch') {
        const mm = await fetchMusixmatchLyrics(effTitle, effArtist);
        rawLyrics = mm ? (mm.syncedLyrics || mm.plainLyrics || '') : '';
        successfulBackend = 'musixmatch';
        checkSingleSourceFit(mm);
      } else if (normSource === 'kugou') {
        const kg = await fetchKugouLyrics(effTitle, effArtist, duration);
        rawLyrics = kg ? (kg.syncedLyrics || kg.plainLyrics || '') : '';
        successfulBackend = 'kugou';
        checkSingleSourceFit(kg);
      } else if (normSource === 'netease') {
        const ne = await fetchNeteaseLyrics(effTitle, effArtist, duration);
        rawLyrics = ne ? (ne.syncedLyrics || ne.plainLyrics || '') : '';
        successfulBackend = 'netease';
        checkSingleSourceFit(ne);
      } else if (normSource === 'youtube') {
        const yt = await fetchYoutubeLyrics(title, artist, videoId);
        rawLyrics = yt ? (yt.syncedLyrics || yt.plainLyrics || '') : '';
        successfulBackend = 'youtube';
        checkSingleSourceFit(yt);
      } else if (normSource === 'synclrc') {
        const sl = await fetchSyncLrc(effTitle, effArtist, duration);
        if (sl?.instrumental) return sendInstrumental();
        rawLyrics = sl ? (sl.syncedLyrics || sl.plainLyrics || '') : '';
        successfulBackend = 'synclrc';
        checkSingleSourceFit(sl);
      } else if (normSource === 'lrclib') {
        const lrc = await fetchLyricsDirect(effTitle, effArtist, duration);
        if (lrc?.instrumental) return sendInstrumental();
        rawLyrics = typeof lrc === 'string' ? lrc : (lrc?.syncedLyrics || lrc?.plainLyrics || '');
        successfulBackend = 'lrclib';
        checkSingleSourceFit(lrc);
      } else if (normSource === 'genius') {
        rawLyrics = await fetchGeniusLyrics(effTitle, effArtist, videoId);
        if (!rawLyrics) {
          rawLyrics = await fetchLyricsOnDemand(artist, title);
        }
        successfulBackend = 'genius';
      } else {
        // Priority 1: YouTube Music Official Timed Lyrics (when videoId is known)
        if (videoId) {
          try {
            const yt = await fetchYoutubeLyrics(effTitle, effArtist, videoId);
            if (yt?.syncedLyrics && /\[\d{2}:\d{2}/.test(yt.syncedLyrics)) {
              const sDur = yt.duration || 0;
              if (lyricsFitTrack(yt.syncedLyrics, duration, sDur)) {
                rawLyrics = yt.syncedLyrics;
                successfulBackend = 'youtube';
                resolvedSrcDur = sDur;
              } else {
                rejectedSynced ||= { text: yt.syncedLyrics, provider: 'youtube', srcDur: sDur };
              }
            } else if (yt?.plainLyrics) {
              plainFallback = plainFallback || yt.plainLyrics;
            }
          } catch (e) {}
        }

        // Priority 2: Parallel race across synced lyric providers with grace window
        if (!rawLyrics) {
          const pairs = lyricsQueryPairs(title, artist);
          const SOURCE_TIMEOUT_MS = 9000;
          const GRACE_MS = 1500;
          const withTimeout = (p) => Promise.race([
            p.catch(() => null),
            new Promise(r => setTimeout(() => r(null), SOURCE_TIMEOUT_MS))
          ]);

          const tasks = [
            { name: 'lrclib', run: () => fetchLyricsDirect(effTitle, effArtist, duration) },
            { name: 'synclrc', run: () => tryPairs((t, a) => fetchSyncLrc(t, a, duration), pairs, duration, r => { rejectedSynced ||= { ...r, provider: 'synclrc' }; }) },
            { name: 'zingmp3', run: () => tryPairs((t, a) => fetchZingMp3Lyrics(t, a), pairs, duration, r => { rejectedSynced ||= { ...r, provider: 'zingmp3' }; }) },
            { name: 'nhaccuatui', run: () => tryPairs((t, a) => fetchNhaccuatuiLyrics(t, a), pairs, duration, r => { rejectedSynced ||= { ...r, provider: 'nhaccuatui' }; }) },
            { name: 'musixmatch', run: () => tryPairs((t, a) => fetchMusixmatchLyrics(t, a), pairs, duration, r => { rejectedSynced ||= { ...r, provider: 'musixmatch' }; }) },
            { name: 'kugou', run: () => tryPairs((t, a) => fetchKugouLyrics(t, a, duration), pairs, duration, r => { rejectedSynced ||= { ...r, provider: 'kugou' }; }) },
            { name: 'netease', run: () => tryPairs((t, a) => fetchNeteaseLyrics(t, a, duration), pairs, duration, r => { rejectedSynced ||= { ...r, provider: 'netease' }; }) }
          ];

          const syncedHits = [];
          const plainHits = [];
          let instrumentalHit = false;
          let graceTimer = null;

          await new Promise(resolveRace => {
            let pending = tasks.length;
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              if (graceTimer) clearTimeout(graceTimer);
              resolveRace();
            };
            tasks.forEach((task, idx) => {
              withTimeout(task.run()).then(resObj => {
                if (settled) return;
                if (resObj && resObj.instrumental) {
                  instrumentalHit = true;
                  finish();
                  return;
                }
                const text = typeof resObj === 'string' ? resObj : (resObj?.syncedLyrics || '');
                const plain = typeof resObj === 'string' ? (!/\[\d{2}:\d{2}/.test(resObj) ? resObj : '') : (resObj?.plainLyrics || '');
                const sDur = (resObj && typeof resObj === 'object' && resObj.duration) ? resObj.duration : 0;
                const unverified = !!(resObj && typeof resObj === 'object' && resObj.unverified);
                if (text && /\[\d{2}:\d{2}/.test(text)) {
                  if (lyricsFitTrack(text, duration, sDur)) {
                    const hasWordTimings = /<\d{2,3}:\d{2}/.test(text);
                    const durDiff = duration > 0 ? Math.abs((sDur || duration) - duration) : 0;
                    const score = 100 + (hasWordTimings ? 15 : 0) + Math.max(0, 10 - durDiff) - (unverified ? 20 : 0) - idx * 0.01;
                    syncedHits.push({ text, provider: task.name, srcDur: sDur, score });
                    if (syncedHits.length === 1 && !graceTimer) {
                      graceTimer = setTimeout(finish, GRACE_MS);
                    }
                  } else if (!unverified) {
                    rejectedSynced ||= { text, provider: task.name, srcDur: sDur };
                  }
                } else if (plain && !unverified) {
                  plainHits.push({ text: plain, provider: task.name, idx });
                }
              }).finally(() => {
                pending--;
                if (pending <= 0) finish();
              });
            });
          });

          if (instrumentalHit) {
            return sendInstrumental();
          }
          if (syncedHits.length > 0) {
            syncedHits.sort((a, b) => b.score - a.score);
            const best = syncedHits[0];
            rawLyrics = best.text;
            successfulBackend = best.provider;
            resolvedSrcDur = best.srcDur;
          } else if (plainHits.length > 0) {
            plainHits.sort((a, b) => a.idx - b.idx);
            plainFallback = plainFallback || plainHits[0].text;
          }
        }

        // Priority 3: YouTube Music search by title/artist if videoId was not present
        if (!rawLyrics && !videoId) {
          try {
            const yt = await fetchYoutubeLyrics(effTitle, effArtist, null);
            if (yt?.syncedLyrics && /\[\d{2}:\d{2}/.test(yt.syncedLyrics)) {
              const sDur = yt.duration || 0;
              if (lyricsFitTrack(yt.syncedLyrics, duration, sDur)) {
                rawLyrics = yt.syncedLyrics;
                successfulBackend = 'youtube';
                resolvedSrcDur = sDur;
              } else {
                rejectedSynced ||= { text: yt.syncedLyrics, provider: 'youtube', srcDur: sDur };
              }
            } else if (yt?.plainLyrics) {
              plainFallback = plainFallback || yt.plainLyrics;
            }
          } catch (e) {}
        }

        // Priority 4: Plain fallback, downgraded rejected synced, or Genius
        if (!rawLyrics) {
          if (plainFallback) {
            rawLyrics = plainFallback;
            successfulBackend = successfulBackend || 'plain';
          } else if (rejectedSynced) {
            rawLyrics = stripLrcTimes(rejectedSynced.text);
            successfulBackend = rejectedSynced.provider;
            fitStatus = 'downgraded';
          } else {
            const gn = await fetchGeniusLyrics(effTitle, effArtist, null);
            if (gn && gn.trim().length > 0) {
              rawLyrics = gn;
              successfulBackend = 'genius';
            }
          }
        }
      }

      if (rawLyrics && isForeignScriptMismatch(effTitle, effArtist, rawLyrics)) {
        rawLyrics = null;
        successfulBackend = null;
      }
      if (plainFallback && isForeignScriptMismatch(effTitle, effArtist, plainFallback)) {
        plainFallback = '';
      }
      if (!rawLyrics && !successfulBackend) {
        const gn = await fetchGeniusLyrics(effTitle, effArtist, null);
        if (gn && gn.trim().length > 0 && !isForeignScriptMismatch(effTitle, effArtist, gn)) {
          rawLyrics = gn;
          successfulBackend = 'genius';
        } else if (plainFallback) {
          rawLyrics = plainFallback;
          successfulBackend = 'plain';
        }
      }
      if (rawLyrics && rawLyrics.trim().length > 0) {
        const isSyncedSave = /\[\d{2}:\d{2}/.test(rawLyrics);
        if (lyricsCache.get(cacheKey) === inFlightEntry) {
          if (isSyncedSave && successfulBackend && successfulBackend !== 'genius') {
            try {
              await fs.promises.writeFile(fetchedLyricsPath, rawLyrics, 'utf-8');
              await fs.promises.writeFile(`${fetchedLyricsPath}.meta.json`, JSON.stringify({
                v: 3,
                provider: successfulBackend,
                srcDur: resolvedSrcDur,
                trackDur: duration,
                savedAt: Date.now()
              }), 'utf-8');
            } catch (e) {}
          }
          lyricsCache.set(cacheKey, {
            text: rawLyrics,
            provider: successfulBackend || normSource,
            isCustom: false,
            trackDur: duration,
            srcDur: resolvedSrcDur,
            fit: fitStatus
          });
        }
        return sendLyrics(rawLyrics, false, successfulBackend, fitStatus);
      }

      if (lyricsCache.get(cacheKey) === inFlightEntry) {
        lyricsCache.set(cacheKey, { text: '', isCustom: false });
      }
      return sendLyrics('');
    } catch (err) {
      return sendLyrics('');
    }
  } finally {
    if (!outcome) {
      outcome = { success: true, lyrics: '', isCustom: false, isExplicit: false };
      resolveLyrics(outcome);
    }
    if (lyricsCache.get(cacheKey) === inFlightEntry) {
      lyricsCache.delete(cacheKey);
    }
  }
}

const AUDIO_MATCH_EXCLUDE_RE = /\b(live|cover|acoustic|remix|karaoke|instrumental|sped\s*up|slowed|nightcore|lofi|8d|trực\s*tiếp)\b/i;
const audioMatchCache = new Map();
const AUDIO_MATCH_CACHE_MAX = 500;
const AUDIO_MATCH_TTL_HIT_MS = 7 * 24 * 60 * 60 * 1000;
const AUDIO_MATCH_TTL_MISS_MS = 24 * 60 * 60 * 1000;

async function handleAudioMatch(req, res, title, artist, duration = 0, id = '') {
  const sendJson = (obj) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(obj));
  };

  const exMatch = AUDIO_MATCH_EXCLUDE_RE.exec(title || '');
  if (exMatch) {
    return sendJson({ match: null, reason: `excluded:${exMatch[1].toLowerCase()}` });
  }

  const cacheKey = id || `${artist}:${title}:${duration}`;
  const cached = audioMatchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    audioMatchCache.delete(cacheKey);
    audioMatchCache.set(cacheKey, cached);
    return sendJson(cached.value);
  }
  if (cached) audioMatchCache.delete(cacheKey);

  const setCache = (value, isHit) => {
    if (audioMatchCache.size >= AUDIO_MATCH_CACHE_MAX) {
      const oldestKey = audioMatchCache.keys().next().value;
      if (oldestKey !== undefined) audioMatchCache.delete(oldestKey);
    }
    audioMatchCache.set(cacheKey, {
      value,
      expiresAt: Date.now() + (isHit ? AUDIO_MATCH_TTL_HIT_MS : AUDIO_MATCH_TTL_MISS_MS)
    });
  };

  try {
    const parsed = parseForLyrics(title || '', artist || '');
    const titles = (parsed.titles && parsed.titles.length ? parsed.titles : [title || '']).slice(0, 2);
    const artists = (parsed.artists && parsed.artists.length ? parsed.artists : [artist || '']).slice(0, 3);
    const queries = [];
    for (const t of titles) {
      for (const a of artists) {
        const q = `${t} ${a}`.trim();
        if (q && !queries.includes(q)) queries.push(q);
      }
    }
    if (!queries.length && title) queries.push(`${title} ${artist || ''}`.trim());

    let ytmError = false;
    let best = null;

    for (const q of queries) {
      let songs = [];
      try {
        songs = parseYtmSongs(await ytmSearchRequest(q, YTM_SONGS_PARAMS));
      } catch (_) {
        ytmError = true;
        continue;
      }
      for (const cand of songs || []) {
        if (!cand || !cand.id || cand.id === id) continue;
        if (AUDIO_MATCH_EXCLUDE_RE.test(cand.title || '')) continue;
        const sd = Number(cand.duration) || 0;
        if (sd <= 60) continue;
        if (duration > 0 && (sd > duration + 5 || duration - sd > 180)) continue;
        if (!isStrictLyricMatch(title, artist, cand.title || '', cand.artist || '')) continue;
        if (!best || sd > best.duration) {
          best = {
            id: cand.id,
            url: `https://music.youtube.com/watch?v=${cand.id}`,
            title: cand.title,
            artist: cand.artist || artist,
            duration: sd
          };
        }
      }
      if (best) break;
    }

    if (!best && queries.length) {
      try {
        const videos = parseYtmSongs(await ytmSearchRequest(`${queries[0]} audio`, YTM_VIDEOS_PARAMS));
        for (const cand of videos || []) {
          if (!cand || !cand.id || cand.id === id) continue;
          if (AUDIO_MATCH_EXCLUDE_RE.test(cand.title || '')) continue;
          const sd = Number(cand.duration) || 0;
          if (sd <= 60) continue;
          if (duration > 0 && (sd > duration + 5 || duration - sd > 180)) continue;
          const candTitle = cand.title || '';
          const candArtist = cand.artist || '';
          const isAudioTitle = /\b(audio|lyrics?|visualizer)\b/i.test(candTitle) || /-\s*topic$/i.test(candArtist) || (artist && lmNorm(candArtist) === lmNorm(artist));
          if (!isAudioTitle) continue;
          if (!isStrictLyricMatch(title, artist, candTitle, candArtist)) continue;
          if (!best || sd > best.duration) {
            best = {
              id: cand.id,
              url: `https://music.youtube.com/watch?v=${cand.id}`,
              title: candTitle,
              artist: candArtist || artist,
              duration: sd,
              from: 'video'
            };
          }
        }
      } catch (_) {
        ytmError = true;
      }
    }

    if (best) {
      const out = { match: best };
      setCache(out, true);
      return sendJson(out);
    }

    if (ytmError) {
      return sendJson({ match: null, reason: 'ytm-unavailable' });
    }
    const miss = { match: null, reason: 'not-found' };
    setCache(miss, false);
    return sendJson(miss);
  } catch (_) {
    return sendJson({ match: null, reason: 'ytm-unavailable' });
  }
}

async function handleSaveCustomLyrics(req, res, title, artist) {
  let body = '';
  req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
  req.on('end', async () => {
    try {
      const { lyrics } = JSON.parse(body);
      if (typeof lyrics !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'No lyrics provided' }));
      }

      const cleanTitle = (title || '')
        .replace(/\|.*$/g, '')
        .replace(/\s*-\s*Official.*$/i, '')
        .replace(/\s*\(Official.*?\)/gi, '')
        .replace(/\s*\[Official.*?\]/gi, '')
        .replace(/\s*[\(\[](?:audio|mv|video|lyrics?|visualizer|album|thanh sắc)[\)\]]/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
      const cleanArtist = (artist || '')
        .replace(/\s*-\s*Topic$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      const effTitle = cleanTitle || title;
      const effArtist = cleanArtist || artist;

      const customPath = getCustomLyricsPath(effTitle, effArtist);
      await fs.promises.writeFile(customPath, lyrics, 'utf-8');

      lyricsCache.clear();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
  });
}

async function handleSpotifyImport(req, res, inputUrl) {
  const m = (inputUrl || '').match(/(?:open\.spotify\.com\/(?:[a-zA-Z]{2}(?:-[a-zA-Z]{2,4})?\/)?(?:embed\/)?playlist\/|spotify:playlist:)([a-zA-Z0-9]{22})/);
  if (!m) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, code: 'invalid_playlist_url', error: 'Invalid playlist URL' }));
  }
  res.writeHead(410, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({
    success: false,
    code: 'official_oauth_required',
    error: 'Private playlist scraping has been removed. Connect via Official OAuth (PKCE) in Settings -> Accounts.'
  }));
}

function fetchHtmlWithRedirects(targetUrl, maxRedirects = 5, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let redirects = 0;
    function fetchUrl(currentUrl) {
      let parsed;
      try { parsed = new URL(currentUrl); } catch (e) { return reject(e); }
      const client = parsed.protocol === 'http:' ? http : https;
      const req = client.get(currentUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        timeout: timeoutMs
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          if (++redirects > maxRedirects) {
            return reject(new Error('Too many redirects'));
          }
          const nextUrl = new URL(res.headers.location, currentUrl).toString();
          return fetchUrl(nextUrl);
        }
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.on('error', reject);
    }
    fetchUrl(targetUrl);
  });
}

async function handleAppleImport(req, res, inputUrl) {
  const albumMatch = (inputUrl || '').match(/music\.apple\.com\/(?:[a-z]{2}\/)?album\/(?:[^/]+\/)?(\d+)/i);
  if (albumMatch) {
    try {
      const data = await fetchItunesJson(`https://itunes.apple.com/lookup?id=${albumMatch[1]}&entity=song`);
      const results = (data && Array.isArray(data.results)) ? data.results : [];
      const albumItem = results.find(r => r && r.wrapperType === 'collection');
      if (albumItem) {
        const tracks = results
          .filter(r => r && r.wrapperType === 'track')
          .map(item => {
            const artUrl = (item.artworkUrl100 || albumItem.artworkUrl100 || '').replace('100x100', '600x600');
            return {
              title: item.trackName || '',
              artist: item.artistName || albumItem.artistName || '',
              duration: item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 0,
              thumbnail: artUrl,
              cover: artUrl
            };
          });
        if (tracks.length > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            name: albumItem.collectionName || 'Album',
            cover: (albumItem.artworkUrl100 || '').replace('100x100', '600x600'),
            tracks
          }));
        }
      }
    } catch (_) {}
  }

  const m = (inputUrl || '').match(/music\.apple\.com\/.*?(pl\.(?:u-)?[a-zA-Z0-9_-]+)/i);
  if (!m) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'Invalid Apple Music playlist URL' }));
  }

  try {
    const fetched = await fetchHtmlWithRedirects(inputUrl, 5, 15000);
    const { statusCode, body } = fetched;

    if (statusCode === 404) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'not_found', status: 404 }));
    }
    if (statusCode === 429) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'rate_limit', status: 429 }));
    }
    if (statusCode === 401 || statusCode === 403) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'private', status: 403 }));
    }

    let parsedData = null;
    const serverDataMatch = body.match(/<script\s+type=["']application\/json["']\s+id=["']serialized-server-data["'][^>]*>([\s\S]*?)<\/script>/i);
    if (serverDataMatch) {
      try { parsedData = JSON.parse(serverDataMatch[1]); } catch (e) {}
    }
    if (!parsedData) {
      const ldMatch = body.match(/<script\s+id=["']schema:music-playlist["']\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
      if (ldMatch) {
        try { parsedData = JSON.parse(ldMatch[1]); } catch (e) {}
      }
    }

    if (!parsedData) {
      const isPriv = /private|sign\s*in|login/i.test(body);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: isPriv ? 'private' : 'restricted', status: 403 }));
    }

    const tracks = [];
    const seen = new Set();
    let plTitle = '';
    let plCover = '';
    let totalCount = 0;

    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }

      if (!plTitle) {
        if (node.contentDescriptor?.kind === 'playlist' || node.type === 'playlists' || node.type === 'playlist') {
          plTitle = node.title || node.name || node.attributes?.name || '';
          if (node.artwork?.dictionary?.url) plCover = node.artwork.dictionary.url;
          else if (node.artwork?.url) plCover = node.artwork.url;
        } else if (node['@type'] === 'MusicPlaylist') {
          plTitle = node.name || '';
        }
      }

      if (!totalCount && typeof node.trackCount === 'number') {
        totalCount = node.trackCount;
      }

      const title = (typeof node.title === 'string' ? node.title : (typeof node.name === 'string' && (node['@type'] === 'MusicRecording' || node.type === 'songs') ? node.name : '')).trim();
      const artist = (typeof node.artistName === 'string' ? node.artistName : (typeof node.artist === 'string' ? node.artist : (typeof node.byArtist?.name === 'string' ? node.byArtist.name : ''))).trim();
      const durRaw = node.durationInMillis || node.duration || node.duration_ms;
      let duration;
      if (typeof durRaw === 'number') {
        duration = durRaw > 1000 ? Math.round(durRaw / 1000) : Math.round(durRaw);
      } else if (typeof durRaw === 'string' && durRaw.startsWith('PT')) {
        const mDur = durRaw.match(/PT(?:(\d+)M)?(?:(\d+)S)?/);
        if (mDur) duration = (parseInt(mDur[1] || '0', 10) * 60) + parseInt(mDur[2] || '0', 10);
      }

      if (title && artist && (node.contentDescriptor?.kind === 'song' || node.contentDescriptor?.kind === 'music-video' || node.type === 'songs' || node.type === 'song' || node.type === 'library-songs' || node['@type'] === 'MusicRecording' || duration || node.audioTraits)) {
        const key = `${title.toLowerCase()}___${artist.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          let artUrl = node.artwork?.dictionary?.url || node.artwork?.url || '';
          if (artUrl) artUrl = artUrl.replace('{w}x{h}bb.{f}', '600x600bb.jpg').replace('{w}x{h}', '600x600');
          tracks.push({ title, artist, duration, thumbnail: artUrl, cover: artUrl });
        }
        return;
      }

      for (const k of Object.keys(node)) {
        walk(node[k]);
      }
    }

    walk(parsedData);

    if (!plTitle) {
      const ogMatch = body.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']*)["']/i);
      if (ogMatch) {
        plTitle = ogMatch[1].replace(/\s*on Apple Music\s*$/i, '').trim();
      } else {
        const titleMatch = body.match(/<title>([^<]*)<\/title>/i);
        if (titleMatch) {
          plTitle = titleMatch[1].replace(/\s*-\s*Playlist\s*-\s*Apple Music\s*$/i, '').replace(/^[^\w\s]+/, '').trim();
        }
      }
    }

    if (plCover && typeof plCover === 'string' && plCover.includes('{w}x{h}bb.{f}')) {
      plCover = plCover.replace('{w}x{h}bb.{f}', '600x600bb.jpg');
    }

    if (!tracks.length) {
      const isPriv = /private|sign\s*in|login/i.test(body) || !tracks.length;
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: isPriv ? 'private' : 'restricted', status: 403 }));
    }

    const total = totalCount || tracks.length;
    const hasMore = total > tracks.length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, name: plTitle || 'Apple Music Playlist', cover: plCover, tracks, hasMore, total }));
  } catch (err) {
    try { logger.error('Apple import failed: ' + inputUrl, err); } catch (_) {}
    const isNet = err.message === 'timeout' || /fetch|network|dns|econnrefused|etimedout/i.test(err.message || '');
    res.writeHead(isNet ? 504 : 500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: isNet ? 'network' : 'unknown', status: isNet ? 504 : 500 }));
  }
}

async function handleYandexImport(req, res, inputUrl) {
  let apiPath = '';
  const mUsers = (inputUrl || '').match(/users\/([^/?#]+)\/playlists\/(\d+)/i);
  const mPl = (inputUrl || '').match(/playlists\/((?:lk\.)?[a-f0-9-]{8,})/i);

  if (mUsers) {
    apiPath = `/users/${mUsers[1]}/playlists/${mUsers[2]}`;
  } else if (mPl) {
    apiPath = `/playlist/${mPl[1]}`;
  } else {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'Invalid Yandex Music playlist URL' }));
  }

  try {
    const response = await fetch(`https://api.music.yandex.net${apiPath}`, {
      headers: {
        'User-Agent': 'Yandex-Music-API',
        'X-Yandex-Music-Client': 'YandexMusicAndroid/24023231',
        'Accept': 'application/json'
      }
    });

    if (!response.ok) {
      res.writeHead(response.status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Failed to fetch playlist from Yandex Music', status: response.status }));
    }

    const data = await response.json();
    const r = data && data.result ? data.result : (data || {});
    let cover = '';
    if (r.ogImage) {
      cover = 'https://' + r.ogImage.replace('%%', '400x400');
    } else if (r.coverUrl) {
      cover = r.coverUrl.startsWith('http') ? r.coverUrl : ('https://' + r.coverUrl.replace('%%', '400x400'));
    } else if (r.cover && r.cover.uri) {
      cover = 'https://' + r.cover.uri.replace('%%', '400x400');
    } else if (typeof r.cover === 'string') {
      cover = r.cover.startsWith('http') ? r.cover : ('https://' + r.cover.replace('%%', '400x400'));
    }

    const rawTracks = Array.isArray(r.tracks) ? r.tracks : [];
    const tracks = rawTracks.map(item => {
      const t = (item && item.track) ? item.track : item;
      if (!t) return null;
      const title = t.title || '';
      let artist = '';
      if (Array.isArray(t.artists) && t.artists.length > 0) {
        artist = t.artists.map(a => a && a.name).filter(Boolean).join(', ');
      } else if (typeof t.artist === 'string') {
        artist = t.artist;
      }
      const duration = t.durationMs ? Math.round(t.durationMs / 1000) : (t.duration ? Math.round(t.duration) : 0);
      let trackCover = '';
      if (t.ogImage) trackCover = 'https://' + t.ogImage.replace('%%', '400x400');
      else if (t.coverUri) trackCover = 'https://' + t.coverUri.replace('%%', '400x400');
      else if (t.albums && t.albums[0] && t.albums[0].coverUri) trackCover = 'https://' + t.albums[0].coverUri.replace('%%', '400x400');
      else if (typeof t.cover === 'string') trackCover = t.cover.startsWith('http') ? t.cover : ('https://' + t.cover.replace('%%', '400x400'));
      else if (t.thumbnail) trackCover = t.thumbnail;
      else if (t.image) trackCover = t.image;
      return { title, artist, duration, cover: trackCover, thumbnail: trackCover, image: trackCover };
    }).filter(t => t && t.title);

    const name = r.title || r.name || 'Yandex Music Playlist';

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      name,
      cover,
      tracks
    }));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: err.message || 'Server error' }));
  }
}

async function matchAndResolveTrack(targetTitle, targetArtist, targetDur = 0, autoLyrics = true) {
  const title = String(targetTitle || '').trim();
  const artist = String(targetArtist || '').trim();
  const dur = Number(targetDur) || 0;
  if (!title) return null;

  const searchQ = makeCleanSearchQuery(artist, title) || ((artist ? artist + ' - ' : '') + title).trim();
  let bestCandidate = null;
  let bestScore = -999;

  // 1. Try ytmusicSearch
  try {
    const hits = await ytmusicSearch(searchQ).catch(() => []);
    if (Array.isArray(hits) && hits.length > 0) {
      for (const h of hits) {
        if (!h || !h.id || !/^[a-zA-Z0-9_-]{11}$/.test(h.id)) continue;
        const score = scoreImportedCandidate(title, artist, dur, h);
        if (score > bestScore) {
          bestScore = score;
          bestCandidate = {
            id: h.id,
            title: h.title || title,
            artist: h.artist || artist,
            duration: Number(h.duration) || dur,
            thumbnail: h.thumbnail || ("https://i.ytimg.com/vi/" + h.id + "/hqdefault.jpg")
          };
        }
      }
    }
  } catch (_) {}

  // 2. If score is low, fallback to yt-dlp flat search
  if (!bestCandidate || bestScore < 45) {
    try {
      const raw = await executeYtDlp([
        '--no-config', '--flat-playlist', '-J', '--no-warnings',
        '--socket-timeout', '6',
        'ytsearch5:' + searchQ + ' audio'
      ], 10000);
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const e of entries) {
        if (!e || !e.id || !/^[a-zA-Z0-9_-]{11}$/.test(e.id)) continue;
        const cand = {
          id: e.id,
          title: e.title || '',
          artist: e.uploader || e.channel || artist,
          duration: Number(e.duration) || 0
        };
        const score = scoreImportedCandidate(title, artist, dur, cand);
        if (score > bestScore) {
          bestScore = score;
          bestCandidate = {
            id: cand.id,
            title: cand.title || title,
            artist: cand.artist || artist,
            duration: cand.duration || dur,
            thumbnail: "https://i.ytimg.com/vi/" + cand.id + "/hqdefault.jpg"
          };
        }
      }
    } catch (_) {}
  }

  if (!bestCandidate || !bestCandidate.id) return null;

  // 3. Pre-fetch and cache Synced Lyrics (LRCLIB -> YouTube Subtitles)
  let hasSyncedLyrics = false;
  if (autoLyrics && bestCandidate.id) {
    try {
      const vid = bestCandidate.id;
      const customLrcPath = path.join(CUSTOM_LYRICS_DIR, vid + '.lrc');
      const lyricsLrcPath = path.join(LYRICS_DIR, vid + '.lrc');
      const nameLrcPath = path.join(LYRICS_DIR, lyricsKey(title, artist) + '.lrc');

      let existing = null;
      for (const p of [customLrcPath, lyricsLrcPath, nameLrcPath]) {
        if (fs.existsSync(p)) {
          existing = fs.readFileSync(p, 'utf8');
          if (existing && /^\[\d{2}:\d{2}/m.test(existing)) {
            hasSyncedLyrics = true;
            break;
          }
        }
      }

      if (!hasSyncedLyrics) {
        // Try LRCLIB direct
        let lrcObj = await fetchLyricsDirect(title, artist, dur || bestCandidate.duration).catch(() => null);
        let lrcText = typeof lrcObj === 'string' ? lrcObj : (lrcObj?.syncedLyrics || '');

        // If LRCLIB had no synced, try YouTube caption/subtitles
        if (!lrcText || !/^\[\d{2}:\d{2}/m.test(lrcText)) {
          const subObj = await fetchYoutubeCaptionSubtitles(vid, title, artist).catch(() => null);
          if (subObj?.syncedLyrics) lrcText = subObj.syncedLyrics;
        }

        if (lrcText && /^\[\d{2}:\d{2}/m.test(lrcText)) {
          hasSyncedLyrics = true;
          try {
            if (!fs.existsSync(CUSTOM_LYRICS_DIR)) fs.mkdirSync(CUSTOM_LYRICS_DIR, { recursive: true });
            fs.writeFileSync(customLrcPath, lrcText, 'utf8');
            if (fs.existsSync(LYRICS_DIR)) {
              fs.writeFileSync(lyricsLrcPath, lrcText, 'utf8');
              fs.writeFileSync(nameLrcPath, lrcText, 'utf8');
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  return {
    matched: true,
    id: bestCandidate.id,
    title: bestCandidate.title,
    artist: bestCandidate.artist,
    duration: bestCandidate.duration,
    thumbnail: bestCandidate.thumbnail,
    cover: bestCandidate.thumbnail,
    url: "https://www.youtube.com/watch?v=" + bestCandidate.id,
    platform: 'youtube',
    hasSyncedLyrics,
    score: bestScore
  };
}

function parseSmartArtistAndTitle(rawTitle, rawArtist) {
  let title = String(rawTitle || '').trim();
  let artist = String(rawArtist || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\bVEVO$/i, '')
    .replace(/\s+Official$/i, '')
    .trim();

  // 1. Strip common video badges / wrappers from raw title
  const stripBadges = (str) => {
    return str
      .replace(/\s*\|\s*(?:official\s*(?:music\s*)?(?:video|audio|lyrics?\s*video)|lyrics?\s*video|official\s*m\/?v|mv|visualizer|oxo\s*\(ep\)|ep|"[^"]+"\s*ep).*$/gi, '')
      .replace(/\s*-\s*(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video)|lyric\s*video|official\s*video).*$/gi, '')
      .replace(/\s*[\(\[]\s*(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer|mv)|lyrics?\s*video|lyrics?|visualizer|hd|hq|4k|remastered\s*\d*|mv|clip\s*officiel|audio|official\s*video|official)\s*[\)\]]/gi, '')
      .trim();
  };

  title = stripBadges(title);
  artist = stripBadges(artist);

  // 2. Comprehensive Known Artists Lexicon
  const KNOWN_ARTISTS = [
    'mck', 'rdm mck', 'hoo', 'notchaos', 'w/n', 'lowkid', 'cupid', 'kiddi', 'thanhluan', 'thanh luan',
    'sơn tùng m-tp', 'đen', 'vũ', 'tlinh', 'hieuthuhai', 'wrxdie', 'wxrdie', 'gill',
    'b ray', 'masew', 'soobin hoàng sơn', 'soobin', 'mono', 'justatee', 'rhymastic',
    'dangrangto', 'eren', 'drzey', 'drzey 洲', 'honlieu', 'stormie', 'fishy', 'nguyên', 'nguyên.',
    'kidsai', 'bbynascar', '2pillz', 'younghao', 'left hand', 'lil liem', 'taki',
    'xoxad', 'shiki', 'tyronee', 'typbee', 'clare', 'wicper', 'par sg', 'long lự',
    'frontiniz', 'puppy', 'teuyungboy', 'vstra', 'hngle', 'bảo anh', 'vcc left hand',
    'dmean', 'sivan', 'kai đinh', 'kai dinh', 'jasmine', 'wren evans', 'sixtyuptown',
    'prettyxix', 'kewwi', 'itsnk'
  ];

  const matchesKnownArtist = (s) => {
    if (!s) return false;
    const norm = s.toLowerCase().replace(/\s+official$/i, '').trim();
    return KNOWN_ARTISTS.some(a => norm === a || norm.startsWith(a + ' ') || norm.endsWith(' ' + a) || norm.includes(' ' + a + ' ') || norm.includes(a + ',') || norm.includes(a + ' ft') || norm.includes(a + ' feat') || norm.includes(a + ' x ') || norm.includes(' x ' + a));
  };

  const isFeaturing = (s) => /\b(ft\.?|feat\.?|featuring|prod\.?|x)\b/i.test(s) || /,\s*[a-zA-Z0-9_\s]{2,}/.test(s);
  const featPattern = /(?:[\(\[]\s*|\s+)(?:ft\.?|feat\.?|featuring|prod\.?)\s*([^\)\]]+)[\)\]]?/i;

  // Inverted check first: if title is known artist and artist is NOT known artist (e.g. title: MCK, artist: Mot Cai Om)
  if (matchesKnownArtist(title) && artist && artist !== 'unknown artist') {
    const featInArtist = artist.match(featPattern);
    if (featInArtist) {
      const featStr = stripBadges(featInArtist[0]).replace(/^[\(\[\s]+/, '').replace(/[\)\]\s]+$/, '');
      const cleanSongTitle = stripBadges(artist.replace(featInArtist[0], '')).trim();
      artist = `${title} (${featStr})`;
      title = cleanSongTitle;
    } else if (!matchesKnownArtist(artist)) {
      const temp = title;
      title = artist;
      artist = temp;
    }
  }

  // 3. Separator splitting: ' - ', ' – ', ' — ', ' // '
  const sepMatch = title.match(/^(.+?)\s+(?:[-–—]|\/\/)\s+(.+)$/);
  if (sepMatch) {
    let left = sepMatch[1].trim();
    let right = sepMatch[2].trim();
    const normLeft = left.toLowerCase();
    const normRight = right.toLowerCase();
    const normA = artist.toLowerCase().replace(/\s+official$/i, '').trim();

    const leftIsArtist = matchesKnownArtist(left) || (normA && (normLeft === normA || normLeft.startsWith(normA) || normA.startsWith(normLeft)));
    const rightIsArtist = matchesKnownArtist(right) || (normA && (normRight === normA || normRight.startsWith(normA) || normA.startsWith(normRight)));

    if (rightIsArtist && !leftIsArtist) {
      artist = right;
      title = left;
    } else if (leftIsArtist && !rightIsArtist) {
      artist = left;
      title = right;
    } else if (rightIsArtist && leftIsArtist) {
      if (normA && (normRight === normA || normRight.startsWith(normA))) {
        artist = right;
        title = left;
      } else {
        artist = left;
        title = right;
      }
    } else {
      artist = left;
      title = right;
    }
  }

  // Strip badges after separator split as well
  title = stripBadges(title);
  artist = stripBadges(artist);

  // 4. Extract featuring / prod artist from title into artist if title contains it
  const featMatch = title.match(featPattern);
  if (featMatch) {
    const featStr = stripBadges(featMatch[0]).replace(/^[\(\[\s]+/, '').replace(/[\)\]\s]+$/, '');
    const cleanT = stripBadges(title.replace(featMatch[0], '')).trim();
    if (cleanT.length >= 2) {
      title = cleanT;
      if (!artist.toLowerCase().includes(featStr.toLowerCase())) {
        artist = artist ? `${artist} (${featStr})` : featStr;
      }
    }
  }

  // Clean quotes wrapping title
  title = title.replace(/^['"“‘]+|['"”’]+$/g, '').trim();
  title = stripBadges(title);
  artist = stripBadges(artist);

  // 5. Check if title and artist need to be swapped
  const titleLooksArtist = matchesKnownArtist(title) || isFeaturing(title);
  const artistLooksArtist = matchesKnownArtist(artist) || isFeaturing(artist);

  if (titleLooksArtist && !artistLooksArtist && artist && artist !== 'unknown artist') {
    const temp = title;
    title = artist;
    artist = temp;
  }

  artist = artist.replace(/\s+Official$/i, '').trim();

  return { title: title || 'untitled', artist: artist || 'unknown artist' };
}

async function fetchYoutubePlaylistInnertube(listId, platform) {
  const result = { name: 'YouTube Playlist', cover: '', tracks: [] };
  const ytIdRegex = /^[a-zA-Z0-9_-]{11}$/;
  const outPlatform = platform === 'ytmusic' ? 'ytmusic' : 'youtube';
  try {
    const { Innertube } = require('youtubei.js');
    const yt = await Innertube.create();
    const seenIds = new Set();

    const pushTrack = (rawId, rawTitle, rawArtist, durationSec, thumbUrl) => {
      const id = extractYtIdFromAny(rawId);
      if (!id || !ytIdRegex.test(id) || seenIds.has(id)) return;
      const tStr = String(rawTitle || '').trim();
      if (!tStr || tStr === '[Private video]' || tStr === '[Deleted video]') return;
      seenIds.add(id);
      const smartMeta = parseSmartArtistAndTitle(tStr, String(rawArtist || '').trim() || 'unknown artist');
      result.tracks.push({
        id,
        title: smartMeta.title,
        artist: smartMeta.artist || 'unknown artist',
        duration: Math.round(Number(durationSec) || 0),
        thumbnail: thumbUrl || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${id}`,
        platform: outPlatform,
        isCached: false
      });
    };

    const tryMusicPlaylist = async () => {
      if (!yt.music || typeof yt.music.getPlaylist !== 'function') return;
      let pl = await yt.music.getPlaylist(listId);
      if (!pl) return;
      const headerTitle = pl.header?.title?.toString?.() || pl.info?.title;
      if (headerTitle) result.name = String(headerTitle);
      const headerThumbs = pl.header?.thumbnail?.contents || pl.header?.thumbnails;
      if (Array.isArray(headerThumbs) && headerThumbs.length > 0) {
        result.cover = headerThumbs[headerThumbs.length - 1]?.url || '';
      }
      let pages = 0;
      while (pl && pages < 10) {
        pages++;
        const items = Array.isArray(pl.items) ? pl.items : [];
        for (const item of items) {
          if (!item) continue;
          const id = item.id || item.video_id || item.endpoint?.payload?.videoId;
          const rawT = item.title?.toString?.() || item.flex_columns?.[0]?.title?.toString?.() || '';
          const rawA = (Array.isArray(item.artists) && item.artists.map(a => a && a.name).filter(Boolean).join(', '))
            || item.author?.name
            || (Array.isArray(item.authors) && item.authors.map(a => a && a.name).filter(Boolean).join(', '))
            || item.flex_columns?.[1]?.title?.toString?.()
            || '';
          const dur = item.duration?.seconds ?? (typeof item.duration === 'number' ? item.duration : 0);
          const ths = item.thumbnail?.contents || item.thumbnails;
          const thumb = Array.isArray(ths) && ths.length > 0 ? ths[ths.length - 1]?.url : '';
          pushTrack(id, rawT, rawA, dur, thumb);
        }
        if (!pl.has_continuation || typeof pl.getContinuation !== 'function') break;
        pl = await pl.getContinuation().catch(() => null);
      }
    };

    const tryStandardPlaylist = async () => {
      if (typeof yt.getPlaylist !== 'function') return;
      let pl = await yt.getPlaylist(listId);
      if (!pl) return;
      if (pl.info?.title) result.name = String(pl.info.title);
      if (Array.isArray(pl.info?.thumbnails) && pl.info.thumbnails.length > 0) {
        result.cover = pl.info.thumbnails[pl.info.thumbnails.length - 1]?.url || result.cover;
      }
      let pages = 0;
      while (pl && pages < 10) {
        pages++;
        const items = Array.isArray(pl.items) ? pl.items : (Array.isArray(pl.videos) ? pl.videos : []);
        for (const item of items) {
          if (!item) continue;
          const id = item.id || item.video_id || item.content_id || item.endpoint?.payload?.videoId;
          const rawT = item.title?.toString?.() || item.metadata?.title?.toString?.() || '';
          const rawA = item.author?.name
            || item.metadata?.metadata?.metadata_rows?.[0]?.metadata_parts?.[0]?.text?.toString?.()
            || '';
          const dur = item.duration?.seconds ?? (typeof item.duration === 'number' ? item.duration : 0);
          const ths = item.thumbnails || item.content_image?.image?.sources;
          const thumb = Array.isArray(ths) && ths.length > 0 ? ths[ths.length - 1]?.url : '';
          pushTrack(id, rawT, rawA, dur, thumb);
        }
        if (!pl.has_continuation || typeof pl.getContinuation !== 'function') break;
        pl = await pl.getContinuation().catch(() => null);
      }
    };

    if (outPlatform === 'ytmusic') {
      await tryMusicPlaylist().catch(() => {});
      if (result.tracks.length === 0) await tryStandardPlaylist().catch(() => {});
    } else {
      await tryStandardPlaylist().catch(() => {});
      if (result.tracks.length === 0) await tryMusicPlaylist().catch(() => {});
    }

    if (!result.cover && result.tracks.length > 0) {
      result.cover = result.tracks[0].thumbnail || '';
    }
  } catch (err) {
    try { logger.error('fetchYoutubePlaylistInnertube failed: ' + err.message); } catch (_) {}
  }
  return result;
}

async function fetchYoutubePlaylistDirect(listId, platform, opts = {}) {
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : fetch;
  const innertubeRes = opts.skipInnertube
    ? null
    : await fetchYoutubePlaylistInnertube(listId, platform);
  if (innertubeRes && innertubeRes.tracks && innertubeRes.tracks.length > 0) {
    return innertubeRes;
  }
  const result = { name: 'YouTube Playlist', cover: '', tracks: [] };
  try {
    const browseId = listId.startsWith('VL') ? listId : ('VL' + listId);
    const body = {
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: '2.20250101.00.00',
          hl: 'en',
          gl: 'US'
        }
      },
      browseId
    };

    const res = await fetchFn('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      body: JSON.stringify(body)
    });

    if (!res.ok) return result;
    const json = await res.json();

    function getText(obj) {
      if (!obj) return '';
      if (typeof obj === 'string') return obj;
      if (obj.simpleText) return obj.simpleText;
      if (Array.isArray(obj.runs)) return obj.runs.map(r => r && r.text ? r.text : '').join('');
      return '';
    }

    if (json.header) {
      const phr = json.header.playlistHeaderRenderer;
      if (phr) {
        if (phr.title) result.name = getText(phr.title) || result.name;
        if (phr.playlistHeaderBannerRenderer?.heroImage?.thumbnails) {
          const thumbs = phr.playlistHeaderBannerRenderer.heroImage.thumbnails;
          if (thumbs.length > 0) result.cover = thumbs[thumbs.length - 1].url || '';
        }
      }
      const mdhr = json.header.musicDetailHeaderRenderer;
      if (mdhr) {
        if (mdhr.title) result.name = getText(mdhr.title) || result.name;
        if (mdhr.thumbnail?.croppedSquareThumbnailRenderer?.thumbnail?.thumbnails) {
          const thumbs = mdhr.thumbnail.croppedSquareThumbnailRenderer.thumbnail.thumbnails;
          if (thumbs.length > 0) result.cover = thumbs[thumbs.length - 1].url || '';
        }
      }
    }
    if (!result.cover && json.microformat?.microformatDataRenderer?.thumbnail?.thumbnails) {
      const thumbs = json.microformat.microformatDataRenderer.thumbnail.thumbnails;
      if (thumbs.length > 0) result.cover = thumbs[thumbs.length - 1].url || '';
    }
    if (json.microformat?.microformatDataRenderer?.title) {
      result.name = getText(json.microformat.microformatDataRenderer.title) || result.name;
    }

    function parseDurationStr(str) {
      if (!str) return 0;
      const parts = str.trim().split(':').map(Number);
      if (parts.some(isNaN)) return 0;
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      return parts[0] || 0;
    }

    const seenIds = new Set();

    function walk(node) {
      if (!node || typeof node !== 'object') return;

      if (node.playlistVideoRenderer) {
        const item = node.playlistVideoRenderer;
        const id = item.videoId;
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          const rawT = getText(item.title) || 'untitled';
          const rawA = getText(item.shortBylineText) || 'unknown artist';
          const smartMeta = parseSmartArtistAndTitle(rawT, rawA);
          let title = smartMeta.title;
          let artist = smartMeta.artist;

          let duration = 0;
          if (item.lengthSeconds) {
            duration = parseInt(item.lengthSeconds, 10) || 0;
          } else if (item.lengthText) {
            duration = parseDurationStr(getText(item.lengthText));
          }

          let thumbnail = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
          if (item.thumbnail?.thumbnails?.length) {
            thumbnail = item.thumbnail.thumbnails[item.thumbnail.thumbnails.length - 1].url || thumbnail;
          }

          result.tracks.push({
            id: String(id),
            title,
            artist: artist || 'unknown artist',
            duration,
            thumbnail,
            url: `https://www.youtube.com/watch?v=${id}`,
            platform: platform === 'ytmusic' ? 'ytmusic' : 'youtube',
            isCached: false
          });
        }
      }

      if (node.musicResponsiveListItemRenderer) {
        const item = node.musicResponsiveListItemRenderer;
        const id = item.playlistItemData?.videoId || item.doubleTapCommand?.watchEndpoint?.videoId;
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          const flex = item.flexColumns || [];
          let rawT = '';
          let rawA = '';
          if (flex[0]?.musicResponsiveListItemFlexColumnRenderer?.text) {
            rawT = getText(flex[0].musicResponsiveListItemFlexColumnRenderer.text);
          }
          if (flex[1]?.musicResponsiveListItemFlexColumnRenderer?.text) {
            const runs = flex[1].musicResponsiveListItemFlexColumnRenderer.text.runs || [];
            if (runs.length > 0) rawA = runs[0].text || '';
          }
          const smartMeta = parseSmartArtistAndTitle(rawT, rawA);
          let title = smartMeta.title;
          let artist = smartMeta.artist;

          let duration = 0;
          const fixed = item.fixedColumns || [];
          if (fixed[0]?.musicResponsiveListItemFixedColumnRenderer?.text) {
            duration = parseDurationStr(getText(fixed[0].musicResponsiveListItemFixedColumnRenderer.text));
          }

          let thumbnail = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
          if (item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.length) {
            const ths = item.thumbnail.musicThumbnailRenderer.thumbnail.thumbnails;
            thumbnail = ths[ths.length - 1].url || thumbnail;
          }

          result.tracks.push({
            id: String(id),
            title,
            artist: artist || 'unknown artist',
            duration,
            thumbnail,
            url: `https://www.youtube.com/watch?v=${id}`,
            platform: platform === 'ytmusic' ? 'ytmusic' : 'youtube',
            isCached: false
          });
        }
      }

      for (const key of Object.keys(node)) {
        walk(node[key]);
      }
    }

    walk(json);
    if (!result.cover && result.tracks.length > 0 && result.tracks[0].thumbnail) {
      result.cover = result.tracks[0].thumbnail;
    }
  } catch (err) {
    try { logger.error('fetchYoutubePlaylistDirect failed: ' + err.message); } catch (_) {}
  }
  return result;
}

async function handlePlaylistImport(req, res, inputUrl) {
  if (typeof inputUrl === 'string' && (inputUrl.includes('on.soundcloud.com') || inputUrl.includes('soundcloud.app.goo.gl'))) {
    try {
      const resp = await fetch(inputUrl, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (resp && resp.url) inputUrl = resp.url;
    } catch (_) {}
  }

  let parsed;
  try {
    parsed = new URL(inputUrl);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'Unsupported link' }));
  }

  const host = (parsed.hostname || '').toLowerCase();
  const isSoundCloud = host === 'soundcloud.com' || host === 'www.soundcloud.com' || host.endsWith('.soundcloud.com');
  const isYouTube = host === 'youtube.com' || host === 'music.youtube.com' || host === 'www.youtube.com' || host === 'youtu.be' || host.endsWith('.youtube.com');

  if (!isSoundCloud && !isYouTube) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'Unsupported link' }));
  }

  if (isSoundCloud && !inputUrl.includes('/s-')) {
    try {
      const cleanUrlObj = new URL(inputUrl);
      const toDelete = [];
      for (const key of cleanUrlObj.searchParams.keys()) {
        if (key === 'si' || key.toLowerCase().startsWith('utm_')) {
          toDelete.push(key);
        }
      }
      for (const k of toDelete) cleanUrlObj.searchParams.delete(k);
      inputUrl = cleanUrlObj.toString();
      parsed = new URL(inputUrl);
    } catch (_) {}
  }

  const platform = isSoundCloud ? 'soundcloud' : (host === 'music.youtube.com' ? 'ytmusic' : 'youtube');
  const listId = parsed.searchParams.get('list') || '';

  if (isSoundCloud && /\/likes\/?(?:[?#]|$)/i.test(inputUrl)) {
    try {
      let cid = await refreshSoundCloudClientId(false);
      let user = null;

      try {
        const pageRes = await fetch(inputUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36' } });
        if (pageRes.ok) {
          const pageHtml = await pageRes.text();
          const hyd = pageHtml.match(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);\s*<\/script>/);
          if (hyd) {
            const list = JSON.parse(hyd[1]);
            user = list.find(x => x.hydratable === 'user')?.data;
          }
        }
      } catch (_) {}

      if (!user) {
        const cleanUserUrl = inputUrl.replace(/\/likes\/?(?:[?#].*)?$/i, '');
        let resolveUrl = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(cleanUserUrl)}&client_id=${cid}`;
        let resolveRes = await fetch(resolveUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (resolveRes.status === 401 || resolveRes.status === 403) {
          cid = await refreshSoundCloudClientId(true);
          resolveUrl = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(cleanUserUrl)}&client_id=${cid}`;
          resolveRes = await fetch(resolveUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        }
        if (resolveRes.ok) {
          user = await resolveRes.json();
        }
      }

      const userId = user && (user.id || user.urn?.split(':').pop());
      if (userId) {
        const userName = user.username || user.name || 'User';
        const cover = user.avatar_url || (user.visuals && user.visuals.visuals?.[0]?.visual_url) || '';
        let nextUrl = `https://api-v2.soundcloud.com/users/${userId}/likes?limit=200&client_id=${cid}`;
        let pageCount = 0;
        const allItems = [];

        while (nextUrl && pageCount < 25) {
          pageCount++;
          const fetchUrl = nextUrl.includes('client_id=') ? nextUrl : `${nextUrl}&client_id=${cid}`;
          let lRes = await fetch(fetchUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
          if (lRes.status === 401 || lRes.status === 403) {
            cid = await refreshSoundCloudClientId(true);
            const retryUrl = fetchUrl.replace(/client_id=[^&]+/, `client_id=${cid}`);
            lRes = await fetch(retryUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
          }
          if (!lRes.ok) break;
          const lData = await lRes.json();
          if (Array.isArray(lData.collection)) {
            allItems.push(...lData.collection);
          }
          nextUrl = lData.next_href || null;
        }

        const tracks = [];
        for (const item of allItems) {
          const t = item?.track || (item?.title ? item : null);
          if (!t || !t.id || !t.title) continue;
          const smartMeta = parseSmartArtistAndTitle(t.title || 'untitled', (t.user && (t.user.username || t.user.name)) || 'unknown artist');
          tracks.push({
            id: String(t.id),
            title: smartMeta.title,
            artist: smartMeta.artist,
            duration: Math.round((t.duration || t.full_duration || 0) / 1000),
            thumbnail: t.artwork_url || (t.user && t.user.avatar_url) || '',
            url: t.permalink_url || '',
            platform: 'soundcloud',
            isCached: false
          });
        }


        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          name: userName + ' - Likes',
          cover,
          tracks
        }));
      }
    } catch (scLikesErr) {
      try { logger.error('SoundCloud likes import failed: ' + scLikesErr.message); } catch (_) {}
    }
  }

  if (isSoundCloud && inputUrl.includes('/sets/')) {
    try {
      const secretMatch = inputUrl.match(/\/(s-[a-zA-Z0-9_-]+)/);
      const secretToken = secretMatch ? secretMatch[1] : '';
      let cid = await refreshSoundCloudClientId(false);
      let pl = null;

      try {
        const page = await fetch(inputUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36' } }).then(r => r.text());
        const hyd = page.match(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);\s*<\/script>/);
        if (hyd) {
          const list = JSON.parse(hyd[1]);
          pl = list.find(x => x.hydratable === 'playlist')?.data;
          if (!pl) {
            for (const item of list) {
              if (item.data && (item.data.kind === 'playlist' || Array.isArray(item.data.tracks))) {
                pl = item.data;
                break;
              }
            }
          }
        }
      } catch (_) {}

      if (!pl) {
        let resolveUrl = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(inputUrl)}&client_id=${cid}${secretToken ? '&secret_token=' + secretToken : ''}`;
        let resolveRes = await fetch(resolveUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (resolveRes.status === 401 || resolveRes.status === 403) {
          cid = await refreshSoundCloudClientId(true);
          resolveUrl = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(inputUrl)}&client_id=${cid}${secretToken ? '&secret_token=' + secretToken : ''}`;
          resolveRes = await fetch(resolveUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        }
        if (resolveRes.ok) {
          pl = await resolveRes.json();
        }
      }

      if (pl && Array.isArray(pl.tracks)) {
        const tracksById = new Map();
        for (const t of pl.tracks) {
          if (t && t.title) tracksById.set(t.id, t);
        }
        const missing = pl.tracks.filter(t => t && !t.title).map(t => t.id);
        for (let i = 0; i < missing.length; i += 50) {
          const chunk = missing.slice(i, i + 50);
          try {
            let u = `https://api-v2.soundcloud.com/tracks?ids=${chunk.join(',')}&client_id=${cid}${secretToken ? '&secret_token=' + secretToken : ''}`;
            let tRes = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            if (tRes.status === 401 || tRes.status === 403) {
              cid = await refreshSoundCloudClientId(true);
              u = `https://api-v2.soundcloud.com/tracks?ids=${chunk.join(',')}&client_id=${cid}${secretToken ? '&secret_token=' + secretToken : ''}`;
              tRes = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            }
            if (tRes.ok) {
              const items = await tRes.json();
              if (Array.isArray(items)) {
                for (const it of items) {
                  if (it && it.id) tracksById.set(it.id, it);
                }
              }
            }
          } catch (_) {}
        }
        const full = pl.tracks.map(t => (t && t.id ? (tracksById.get(t.id) || t) : t)).filter(t => t && t.title);
        const tracks = full.map(t => {
          const smartMeta = parseSmartArtistAndTitle(t.title || 'untitled', (t.user && (t.user.username || t.user.name)) || 'unknown artist');
          return {
            id: String(t.id),
            title: smartMeta.title,
            artist: smartMeta.artist,
            duration: Math.round((t.duration || t.full_duration || 0) / 1000),
            thumbnail: t.artwork_url || (t.user && t.user.avatar_url) || '',
            url: t.permalink_url || '',
            platform: 'soundcloud',
            isCached: false
          };
        });

        const plCover = pl.artwork_url || '';
        if (tracks.length > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            name: pl.title || 'SoundCloud Playlist',
            cover: plCover,
            tracks
          }));
        }
      }
    } catch (_) {}
  }
  const targetUrl = (isYouTube && listId) ? ('https://www.youtube.com/playlist?list=' + encodeURIComponent(listId)) : inputUrl;
  const args = [
    '--dump-single-json',
    '--ignore-errors',
    '--no-warnings',
    '--no-check-certificates',
    '--playlist-end',
    '5000'
  ];
  if (isYouTube) {
    args.unshift('--flat-playlist');
    args.push('--extractor-args', 'youtube:player_client=web,android');
  }
  args.push(targetUrl);

  try {
    let raw = await executeYtDlp(args, 60000);
    let data = JSON.parse(raw);
    let entries = Array.isArray(data.entries) ? data.entries : [data];

    if (entries.length > 0 && !entries[0].title && args.includes('--flat-playlist')) {
      const deepArgs = args.filter(a => a !== '--flat-playlist');
      const deepRaw = await executeYtDlp(deepArgs, 60000);
      data = JSON.parse(deepRaw);
      entries = Array.isArray(data.entries) ? data.entries : [data];
    }

    const tracks = [];
    const ytIdRegex = /^[a-zA-Z0-9_-]{11}$/;

    for (const item of entries) {
      if (!item) continue;
      if (item.title === '[Private video]' || item.title === '[Deleted video]') continue;

      let itemId = item.id ? String(item.id) : '';
      if (isYouTube) {
        const extracted = extractYtIdFromAny(itemId) || extractYtIdFromAny(item.url) || extractYtIdFromAny(item.webpage_url);
        if (!extracted || !ytIdRegex.test(extracted)) continue;
        itemId = extracted;
      } else if (!itemId) {
        continue;
      }

      const trackUrl = isYouTube
        ? `https://www.youtube.com/watch?v=${itemId}`
        : (item.webpage_url || item.url);
      if (!trackUrl) continue;

      let rawTitleVal = (item.title || item.track || item.fulltitle || item.name || '').trim();
      let rawArtistVal = (item.artist || (Array.isArray(item.artists) ? item.artists.join(', ') : '') || item.creator || item.channel || item.uploader || item.album_artist || '').trim();
      const smartMeta = parseSmartArtistAndTitle(rawTitleVal, rawArtistVal);
      let titleVal = smartMeta.title;
      let artistVal = smartMeta.artist;

      let thumbnail = '';
      if (isYouTube) {
        thumbnail = `https://i.ytimg.com/vi/${itemId}/hqdefault.jpg`;
      } else {
        if (Array.isArray(item.thumbnails) && item.thumbnails.length > 0) {
          const t = item.thumbnails.find(x => x.id === 't500x500' || x.id === 'large' || x.id === 'crop' || x.id === 'original') || item.thumbnails[item.thumbnails.length - 1];
          thumbnail = (t && t.url) ? t.url : '';
        }
        if (!thumbnail) thumbnail = item.thumbnail || item.artwork_url || item.avatar_url || '';
      }

      tracks.push({
        id: itemId,
        title: titleVal,
        artist: artistVal,
        duration: Math.round(item.duration || 0),
        thumbnail,
        url: trackUrl,
        platform,
        isCached: false
      });
    }

    const expectedEntries = entries.filter(e => e && e.title !== '[Private video]' && e.title !== '[Deleted video]').length;
    const hasIncompleteEntries = isYouTube && listId && (
      tracks.length === 0 ||
      (expectedEntries > 0 && tracks.length < expectedEntries) ||
      tracks.some(t => !t.title || t.title === 'untitled')
    );

    if (hasIncompleteEntries) {
      const fallbackPl = await fetchYoutubePlaylistDirect(listId, platform);
      if (fallbackPl && fallbackPl.tracks && fallbackPl.tracks.length > 0 && (tracks.length === 0 || fallbackPl.tracks.length >= tracks.length)) {
        const fbCover = fallbackPl.cover || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          name: fallbackPl.name || data.title || 'YouTube Playlist',
          cover: fbCover,
          tracks: fallbackPl.tracks
        }));
      }
    }

    if (!tracks.length) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'No tracks found' }));
    }

    let cover = data.coverUrl || data.ogImage || '';
    if (!cover && Array.isArray(data.thumbnails) && data.thumbnails.length > 0) {
      const last = data.thumbnails[data.thumbnails.length - 1];
      cover = (last && last.url) ? last.url : (typeof last === 'string' ? last : '');
    }
    if (!cover && data.thumbnail) {
      cover = typeof data.thumbnail === 'string' ? data.thumbnail : (data.thumbnail.url || '');
    }
    if (!cover && tracks.length === 1 && tracks[0] && tracks[0].thumbnail) {
      cover = tracks[0].thumbnail;
    }
    if (!cover) cover = '';

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, name: data.title || 'Imported playlist', cover, tracks }));
  } catch (err) {
    if (isYouTube && listId) {
      try {
        const fallbackPl = await fetchYoutubePlaylistDirect(listId, platform);
        if (fallbackPl && fallbackPl.tracks && fallbackPl.tracks.length > 0) {
          const fbCover = fallbackPl.cover || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            success: true,
            name: fallbackPl.name || 'YouTube Playlist',
            cover: fbCover,
            tracks: fallbackPl.tracks
          }));
        }
      } catch (_) {}
    }
    try { logger.error('Playlist import failed: ' + inputUrl, err); } catch (_) {}
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: err.message }));
  }
}

function callTranslate(text, to) {
  return new Promise((resolve) => {
    const clients = ['dict-chrome-ex', 'gtx'];
    let idx = 0;
    function tryNext() {
      if (idx >= clients.length) return resolve(null);
      const c = clients[idx++];
      const u = `https://translate.googleapis.com/translate_a/single?client=${c}&sl=auto&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text)}`;
      const req = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }, (res) => {
        let b = '';
        res.on('data', chunk => b += chunk);
        res.on('end', () => {
          if (res.statusCode !== 200) return tryNext();
          try {
            const data = JSON.parse(b);
            if (data && Array.isArray(data[0])) {
              const joined = data[0].map(s => s[0]).join('').split('\n');
              return resolve(joined);
            }
          } catch (e) {}
          tryNext();
        });
      });
      req.on('error', tryNext);
      req.on('timeout', () => { req.destroy(); tryNext(); });
    }
    tryNext();
  });
}

const NON_LATIN_SCRIPT_RE = /[\u0370-\u03ff\u0400-\u04ff\u0530-\u058f\u0590-\u05ff\u0600-\u06ff\u0750-\u077f\u0900-\u0dff\u0e00-\u0e7f\u10a0-\u10ff\u1100-\u11ff\u1200-\u137f\u3040-\u30ff\u3130-\u318f\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

function callRomanizeLine(line) {
  return new Promise((resolve) => {
    if (!line || !line.trim()) return resolve('');
    // Only romanize lines containing non-Latin scripts (Japanese, Korean, Chinese, Cyrillic, Thai, Arabic, Devanagari, etc.)
    if (!NON_LATIN_SCRIPT_RE.test(line)) {
      return resolve('');
    }
    const u = 'https://translate.googleapis.com/translate_a/single?client=dict-chrome-ex&sl=auto&tl=en&dt=t&dt=rm&q=' + encodeURIComponent(line);
    const req = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 6000 }, (res) => {
      let b = '';
      res.on('data', chunk => b += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve('');
        try {
          const data = JSON.parse(b);
          let rm = '';
          if (Array.isArray(data[0])) {
            for (const item of data[0]) {
              if (item && typeof item[3] === 'string' && item[3]) {
                rm = item[3];
              }
            }
          }
          const cleanRm = (rm || '').trim();
          const cleanLine = line.trim();
          if (cleanRm && cleanRm.toLowerCase() !== cleanLine.toLowerCase()) {
            return resolve(cleanRm);
          }
          resolve('');
        } catch (_) {
          resolve('');
        }
      });
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
  });
}

async function callRomanizeLines(lines, concurrency = 5) {
  const results = new Array(lines.length);
  let idx = 0;
  async function worker() {
    while (idx < lines.length) {
      const cur = idx++;
      results[cur] = await callRomanizeLine(lines[cur]);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, lines.length); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

async function handleRomanize(req, res, texts) {
  if (!Array.isArray(texts) || texts.length === 0) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, romanized: [] }));
  }
  const romanized = new Array(texts.length);
  const nonLatinIndices = [];
  for (let i = 0; i < texts.length; i++) {
    const line = typeof texts[i] === 'string' ? texts[i] : (texts[i] == null ? '' : String(texts[i]));
    if (!line || !line.trim() || !NON_LATIN_SCRIPT_RE.test(line)) {
      romanized[i] = line;
    } else {
      nonLatinIndices.push(i);
    }
  }
  if (nonLatinIndices.length > 0) {
    const toRomanize = nonLatinIndices.map((idx) => texts[idx]);
    const converted = await callRomanizeLines(toRomanize);
    for (let j = 0; j < nonLatinIndices.length; j++) {
      const idx = nonLatinIndices[j];
      romanized[idx] = (converted[j] && converted[j].trim()) ? converted[j] : texts[idx];
    }
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({ success: true, romanized }));
}

async function handleTranslate(req, res, lines, to = 'en') {
  if (!Array.isArray(lines) || lines.length === 0) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, translations: [] }));
  }

  if (to === 'romaji' || to === 'rm') {
    const romanized = await callRomanizeLines(lines);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, translations: romanized }));
  }

  const chunks = [];
  let curChunk = [];
  let curLen = 0;
  for (const line of lines) {
    if (curChunk.length > 0 && curLen + line.length + 1 > 1800) {
      chunks.push(curChunk);
      curChunk = [];
      curLen = 0;
    }
    curChunk.push(line);
    curLen += line.length + 1;
  }
  if (curChunk.length > 0) chunks.push(curChunk);

  const allTranslations = [];
  for (const chunk of chunks) {
    const joined = chunk.join('\n');
    let chunkTrans = await callTranslate(joined, to);
    if (!chunkTrans || chunkTrans.length !== chunk.length) {
      chunkTrans = [];
      for (const line of chunk) {
        if (!line.trim()) {
          chunkTrans.push('');
          continue;
        }
        const single = await callTranslate(line, to);
        chunkTrans.push((single && single[0]) ? single[0] : line);
      }
    }
    allTranslations.push(...chunkTrans);
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ success: true, translations: allTranslations }));
}

const albumCache = new Map();

function getAlbumCache(key) {
  const entry = albumCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expires) {
    albumCache.delete(key);
    return null;
  }
  return entry.data;
}

function setAlbumCache(key, data) {
  if (albumCache.has(key)) {
    albumCache.delete(key);
  } else if (albumCache.size >= 100) {
    const oldestKey = albumCache.keys().next().value;
    albumCache.delete(oldestKey);
  }
  albumCache.set(key, { data, expires: Date.now() + 15 * 60 * 1000 });
}

function fetchItunesJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 10000
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    req.on('error', err => reject(err));
  });
}

async function handleAlbumSearch(req, res, parsedUrl) {
  const q = (parsedUrl.query.q || '').trim();

  if (!q) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, albums: [] }));
  }

  const cacheKey = `search:${q.toLowerCase()}`;
  const cached = getAlbumCache(cacheKey);
  if (cached) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(cached));
  }

  const inFlight = albumCache.get(cacheKey);
  if (inFlight?.promise) {
    const outcome = await inFlight.promise;
    res.writeHead(outcome.status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(outcome.body));
  }

  let resolveSearch;
  const searchPromise = new Promise(resolve => { resolveSearch = resolve; });
  const inFlightEntry = { promise: searchPromise };
  albumCache.set(cacheKey, inFlightEntry);
  let outcome = null;
  const sendResponse = (status, body) => {
    outcome = { status, body };
    resolveSearch(outcome);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(body));
  };

  try {
    const albumUrlMatch = q.match(/music\.apple\.com\/(?:[a-z]{2}\/)?album\/(?:[^/]+\/)?(\d+)/i);
    if (albumUrlMatch) {
      const data = await fetchItunesJson(`https://itunes.apple.com/lookup?id=${albumUrlMatch[1]}&entity=album`);
      const results = (data && Array.isArray(data.results)) ? data.results : [];
      const item = results.find(r => r && r.wrapperType === 'collection');
      if (item) {
        const responseData = {
          success: true,
          albums: [{
            id: String(item.collectionId),
            title: item.collectionName || '',
            artist: item.artistName || '',
            year: item.releaseDate ? item.releaseDate.slice(0, 4) : '',
            trackCount: item.trackCount || 0,
            cover: (item.artworkUrl100 || '').replace('100x100', '600x600')
          }]
        };
        setAlbumCache(cacheKey, responseData);
        return sendResponse(200, responseData);
      }
    }

    const cleanQ = q.replace(/\s+-\s+/g, ' ').replace(/\bby\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const urls = [
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&media=music&limit=25`,
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&limit=25`
    ];
    if (cleanQ && cleanQ.toLowerCase() !== q.toLowerCase()) {
      urls.push(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanQ)}&entity=album&media=music&limit=25`);
      urls.push(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanQ)}&media=music&limit=25`);
    }

    const responses = await Promise.all(urls.map(u => fetchItunesJson(u).catch(() => null)));
    const results = [];
    for (const data of responses) {
      if (data && Array.isArray(data.results)) {
        results.push(...data.results);
      }
    }

    const albums = [];
    const seen = new Set();
    const normalize = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

    for (const item of results) {
      if (!item || item.collectionId == null) continue;
      const name = item.collectionName || '';
      if (/\s-\s*Single$/i.test(name)) continue;
      const trackCount = item.trackCount || 0;
      if (trackCount < 4 && !/\s-\s*EP$/i.test(name)) continue;

      const normKey = `${normalize(name)}:${normalize(item.artistName)}`;
      if (seen.has(normKey)) continue;
      seen.add(normKey);

      albums.push({
        id: String(item.collectionId),
        title: name,
        artist: item.artistName || '',
        year: item.releaseDate ? item.releaseDate.slice(0, 4) : '',
        trackCount: trackCount,
        cover: (item.artworkUrl100 || '').replace('100x100', '600x600')
      });
    }

    const words = cleanQ.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 1);
    const scoreAlbum = (album) => {
      const title = (album.title || '').toLowerCase();
      const artist = (album.artist || '').toLowerCase();
      const full = title + ' ' + artist;
      let score = 0;
      for (const w of words) {
        if (title.includes(w)) score += 15;
        else if (artist.includes(w)) score += 10;
      }
      if (title === cleanQ.toLowerCase() || full === cleanQ.toLowerCase()) score += 50;
      else if (full.includes(cleanQ.toLowerCase()) || cleanQ.toLowerCase().includes(title)) score += 25;
      return score;
    };

    albums.sort((a, b) => scoreAlbum(b) - scoreAlbum(a));
    const responseData = { success: true, albums: albums.slice(0, 12) };
    setAlbumCache(cacheKey, responseData);
    return sendResponse(200, responseData);
  } catch (err) {
    return sendResponse(502, { success: false, error: 'Album service unavailable' });
  } finally {
    if (!outcome) {
      outcome = { status: 502, body: { success: false, error: 'Album service unavailable' } };
      resolveSearch(outcome);
    }
    if (albumCache.get(cacheKey) === inFlightEntry) {
      albumCache.delete(cacheKey);
    }
  }
}

async function handleAlbumTracks(req, res, parsedUrl) {
  const id = (parsedUrl.query.id || '').trim();
  const title = (parsedUrl.query.title || '').trim();
  const artist = (parsedUrl.query.artist || '').trim();

  if (!id && !title) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'Invalid album id' }));
  }

  const cacheKey = `tracks:${id || (artist + ':' + title)}`;
  const cached = getAlbumCache(cacheKey);
  if (cached) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(cached));
  }

  const inFlight = albumCache.get(cacheKey);
  if (inFlight?.promise) {
    const outcome = await inFlight.promise;
    res.writeHead(outcome.status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(outcome.body));
  }

  let resolveLookup;
  const lookupPromise = new Promise(resolve => { resolveLookup = resolve; });
  const inFlightEntry = { promise: lookupPromise };
  albumCache.set(cacheKey, inFlightEntry);
  let outcome = null;
  const sendResponse = (status, body) => {
    outcome = { status, body };
    resolveLookup(outcome);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(body));
  };

  try {
    let album = null;
    let tracks = [];

    if (id) {
      try {
        const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=song`;
        const data = await fetchItunesJson(url);
        const results = (data && Array.isArray(data.results)) ? data.results : [];
        const albumItem = results.find(r => r && (r.wrapperType === 'collection' || r.collectionType === 'Album'));
        const songTracks = results
          .filter(r => r && (r.wrapperType === 'track' || r.kind === 'song'))
          .map(item => ({
            id: String(item.trackId || ''),
            no: item.trackNumber || 1,
            disc: item.discNumber || 1,
            title: item.trackName || '',
            artist: item.artistName || artist || '',
            duration: Math.round((item.trackTimeMillis || 0) / 1000),
            durationMs: item.trackTimeMillis || 0,
            thumbnail: item.artworkUrl100 ? item.artworkUrl100.replace('100x100', '600x600') : '',
            isExplicit: Boolean(item.trackExplicitness === 'explicit' || isTextExplicit(item.trackName || ''))
          }))
          .sort((a, b) => (a.disc - b.disc) || (a.no - b.no));

        if (songTracks.length > 0) {
          tracks = songTracks;
          album = {
            id: String(albumItem ? albumItem.collectionId : id),
            title: (albumItem && albumItem.collectionName) || title || '',
            artist: (albumItem && albumItem.artistName) || artist || '',
            year: (albumItem && albumItem.releaseDate) ? albumItem.releaseDate.slice(0, 4) : '',
            trackCount: (albumItem && albumItem.trackCount) || tracks.length,
            cover: albumItem ? upgradeArtworkUrl(albumItem.artworkUrl100 || '') : ''
          };
        }
      } catch (_) {}
    }

    if (tracks.length === 0 && id) {
      try {
        const dzUrl = `https://api.deezer.com/album/${encodeURIComponent(id)}/tracks?limit=50`;
        const dzData = await new Promise((resolve) => {
          https.get(dzUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 4500 }, (dRes) => {
            let d = '';
            dRes.on('data', c => d += c);
            dRes.on('end', () => {
              try { resolve(JSON.parse(d)); } catch (_) { resolve(null); }
            });
          }).on('error', () => resolve(null));
        });

        if (dzData && Array.isArray(dzData.data) && dzData.data.length > 0) {
          tracks = dzData.data.map((item, idx) => ({
            id: String(item.id || ''),
            no: item.track_position || idx + 1,
            disc: item.disk_number || 1,
            title: item.title || '',
            artist: item.artist?.name || artist || '',
            duration: item.duration || 0,
            durationMs: (item.duration || 0) * 1000,
            thumbnail: item.album?.cover_xl || item.album?.cover_big || item.album?.cover_medium || '',
            isExplicit: Boolean(item.explicit_lyrics || isTextExplicit(item.title || ''))
          })).sort((a, b) => (a.disc - b.disc) || (a.no - b.no));

          album = {
            id: String(id),
            title: title || (tracks[0] && tracks[0].title) || '',
            artist: artist || (tracks[0] && tracks[0].artist) || '',
            year: '',
            trackCount: tracks.length,
            cover: ''
          };
        }
      } catch (_) {}
    }

    if (tracks.length === 0 && (title || artist)) {
      try {
        const term = `${artist || ''} ${title || ''}`.trim();
        const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=25`;
        const searchData = await fetchItunesJson(searchUrl);
        const results = (searchData && Array.isArray(searchData.results)) ? searchData.results : [];
        const songTracks = results
          .filter(r => r && (r.wrapperType === 'track' || r.kind === 'song'))
          .map(item => ({
            id: String(item.trackId || ''),
            no: item.trackNumber || 1,
            disc: item.discNumber || 1,
            title: item.trackName || '',
            artist: item.artistName || artist || '',
            duration: Math.round((item.trackTimeMillis || 0) / 1000),
            durationMs: item.trackTimeMillis || 0,
            thumbnail: item.artworkUrl100 ? item.artworkUrl100.replace('100x100', '600x600') : '',
            isExplicit: Boolean(item.trackExplicitness === 'explicit' || isTextExplicit(item.trackName || ''))
          }))
          .sort((a, b) => (a.disc - b.disc) || (a.no - b.no));

        if (songTracks.length > 0) {
          tracks = songTracks;
          const first = results[0];
          album = {
            id: String(id || (first && first.collectionId) || ''),
            title: title || (first && first.collectionName) || '',
            artist: artist || (first && first.artistName) || '',
            year: (first && first.releaseDate) ? first.releaseDate.slice(0, 4) : '',
            trackCount: tracks.length,
            cover: first ? upgradeArtworkUrl(first.artworkUrl100 || '') : ''
          };
        }
      } catch (_) {}
    }

    if (tracks.length > 0) {
      const responseData = { success: true, album: album || { id, title, artist, year: '', trackCount: tracks.length, cover: '' }, tracks };
      setAlbumCache(cacheKey, responseData);
      return sendResponse(200, responseData);
    }

    return sendResponse(404, { success: false, error: 'Failed to load album' });
  } catch (err) {
    return sendResponse(502, { success: false, error: 'Album service unavailable' });
  } finally {
    if (!outcome) {
      outcome = { status: 502, body: { success: false, error: 'Album service unavailable' } };
      resolveLookup(outcome);
    }
    if (albumCache.get(cacheKey) === inFlightEntry) {
      albumCache.delete(cacheKey);
    }
  }
}

let hotPicksCache = { data: null, expires: 0 };

async function handleHotPicks(req, res, parsedUrl) {
  const limit = Math.max(1, Math.min(25, parseInt(parsedUrl.query.limit || '12', 10) || 12));

  if (hotPicksCache.promise) {
    const outcome = await hotPicksCache.promise;
    res.writeHead(outcome.status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(outcome.body.success ? {
      success: true,
      title: outcome.body.title,
      tracks: outcome.body.tracks.slice(0, limit)
    } : outcome.body));
  }

  if (hotPicksCache.data && Date.now() < hotPicksCache.expires) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      title: hotPicksCache.data.title,
      tracks: hotPicksCache.data.tracks.slice(0, limit)
    }));
  }

  let resolveLookup;
  const lookupPromise = new Promise(resolve => { resolveLookup = resolve; });
  hotPicksCache = { data: null, expires: 0, promise: lookupPromise };
  let outcome = null;
  const sendResponse = (status, body) => {
    outcome = { status, body };
    resolveLookup(outcome);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(body));
  };

  try {
    const data = await fetchItunesJson('https://api.deezer.com/chart/0/tracks?limit=40');
    const rawItems = (data && Array.isArray(data.data)) ? data.data : [];
    const candidates = rawItems
      .filter(item => item && item.title && item.artist && item.artist.name)
      .map(item => ({
        artist: item.artist.name,
        title: item.title,
        duration: Number(item.duration) || 0,
        isExplicit: Boolean(item.explicit_lyrics || item.explicit_content_lyrics === 1 || isTextExplicit(item.title))
      }));

    if (candidates.length === 0) {
      return sendResponse(200, { success: false });
    }

    const resolvedTracks = [];
    const seenIds = new Set();
    let cIdx = 0;

    const worker = async () => {
      while (cIdx < candidates.length && resolvedTracks.length < 12) {
        const c = candidates[cIdx++];
        if (!c) break;
        try {
          const track = await resolveCandidate(c);
          if (track && !seenIds.has(track.id)) {
            if (c.isExplicit) track.isExplicit = true;
            seenIds.add(track.id);
            if (resolvedTracks.length < 12) {
              resolvedTracks.push(track);
            }
          }
        } catch (_) {}
      }
    };

    await Promise.all([worker(), worker(), worker(), worker()]);

    if (resolvedTracks.length === 0) {
      return sendResponse(200, { success: false });
    }

    const title = 'Hot picks ' + new Date().getFullYear();
    hotPicksCache = {
      data: { title, tracks: resolvedTracks },
      expires: Date.now() + 60 * 60 * 1000
    };

    return sendResponse(200, {
      success: true,
      title,
      tracks: resolvedTracks
    });
  } catch (err) {
    return sendResponse(200, { success: false });
  } finally {
    if (!outcome) {
      outcome = { status: 200, body: { success: false } };
      resolveLookup(outcome);
    }
    if (hotPicksCache.promise === lookupPromise) {
      hotPicksCache = { data: null, expires: 0 };
    }
  }
}

const LASTFM_BODY_LIMIT_BYTES = 64 * 1024;
const LASTFM_MAX_META_LEN = 512;

function setLastFmVault(vault) {
  if (vault && typeof vault.getServerCredentials === 'function' && typeof vault.getPublicStatus === 'function') {
    lastfmVault = vault;
  } else {
    lastfmVault = createLastFmVault({
      userDataDir: DATA_DIR,
      dataDir: DATA_DIR,
      safeStorage: null,
      getProfileId: () => activeProfileId
    });
  }
}

function getConfiguredLastFmApiKey() {
  try {
    const creds = lastfmVault ? lastfmVault.getServerCredentials(activeProfileId) : null;
    if (creds && creds.configured && creds.apiKey) return creds.apiKey;
  } catch (_) {}
  const envKey = String(process.env.ECLIPSE_LASTFM_API_KEY || '').trim();
  const envSecret = String(process.env.ECLIPSE_LASTFM_API_SECRET || '').trim();
  return (envKey && envSecret) ? envKey : '';
}

function sanitizeLastFmText(raw, secrets = []) {
  let msg = String(raw || '').trim();
  for (const s of secrets) {
    const val = typeof s === 'string' ? s.trim() : '';
    if (val && val.length >= 4) {
      msg = msg.split(val).join('[REDACTED]');
    }
  }
  msg = msg.replace(/(api_key|api_sig|sk|token|secret)=[^&\s]+/gi, '$1=[REDACTED]');
  return msg.slice(0, 240);
}

function signLastFmParams(params, secret) {
  return lastfmCore.buildApiSig(params, secret, (str) =>
    crypto.createHash('md5').update(str, 'utf8').digest('hex')
  );
}

function callLastFmApi(params, secret, method = 'POST') {
  return new Promise((resolve) => {
    const apiKey = String((params && params.api_key) || '').trim();
    const apiSecret = String(secret || '').trim();
    if (!apiKey || !apiSecret) {
      resolve({ error: -1, message: 'Last.fm API credentials are not configured' });
      return;
    }
    const secretsToRedact = [apiKey, apiSecret, params.sk, params.token];
    const fullParams = Object.assign({}, params, { api_key: apiKey });
    fullParams.api_sig = signLastFmParams(fullParams, apiSecret);
    fullParams.format = 'json';
    secretsToRedact.push(fullParams.api_sig);
    const bodyData = new URLSearchParams(fullParams).toString();
    const isGet = method === 'GET';
    const reqPath = isGet ? ('/2.0/?' + bodyData) : '/2.0/';
    const req = https.request({
      hostname: 'ws.audioscrobbler.com',
      path: reqPath,
      method,
      headers: isGet ? { 'User-Agent': 'Eclipse' } : {
        'User-Agent': 'Eclipse',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(bodyData)
      },
      timeout: 10000
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        if (raw.length < 256 * 1024) raw += chunk;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (_) {
          resolve({ error: -1, message: 'Invalid Last.fm response' });
        }
      });
    });
    req.on('error', (e) => resolve({ error: -1, message: sanitizeLastFmText(e && e.message, secretsToRedact) || 'Network error' }));
    req.on('timeout', () => { req.destroy(); resolve({ error: -1, message: 'Last.fm request timeout' }); });
    if (!isGet) req.write(bodyData);
    req.end();
  });
}

function sendLastFmJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function readLastFmJsonBody(req, res) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > LASTFM_BODY_LIMIT_BYTES) {
        aborted = true;
        chunks.length = 0;
        req.removeAllListeners('end');
        sendLastFmJson(res, 413, { success: false, error: 'payload too large' });
        req.resume();
        resolve({ ok: false, handled: true });
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({ ok: true, body: {} });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendLastFmJson(res, 400, { success: false, error: 'invalid payload' });
          resolve({ ok: false, handled: true });
          return;
        }
        resolve({ ok: true, body: parsed });
      } catch (_) {
        sendLastFmJson(res, 400, { success: false, error: 'invalid json' });
        resolve({ ok: false, handled: true });
      }
    });
    req.on('error', () => {
      if (aborted) return;
      aborted = true;
      sendLastFmJson(res, 400, { success: false, error: 'request read error' });
      resolve({ ok: false, handled: true });
    });
  });
}

function sanitizeMetaField(value, maxLen = LASTFM_MAX_META_LEN) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

async function handleLastFmRoute(req, res, pathname) {
  if (pathname === '/api/lastfm/mobile-session') {
    sendLastFmJson(res, 410, {
      success: false,
      error: 'Password authentication has been removed. Use browser authorization.'
    });
    return;
  }

  const allowedRoutes = new Set([
    '/api/lastfm/status',
    '/api/lastfm/token',
    '/api/lastfm/session',
    '/api/lastfm/cancel',
    '/api/lastfm/disconnect',
    '/api/lastfm/now-playing',
    '/api/lastfm/scrobble'
  ]);
  if (!allowedRoutes.has(pathname)) {
    sendLastFmJson(res, 404, { success: false, error: 'not found' });
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
    res.end(JSON.stringify({ success: false, error: 'method not allowed' }));
    return;
  }

  const parsedReq = await readLastFmJsonBody(req, res);
  if (!parsedReq.ok) return;
  const body = parsedReq.body;

  if (pathname === '/api/lastfm/status') {
    sendLastFmJson(res, 200, Object.assign({ success: true }, lastfmVault.getPublicStatus(activeProfileId)));
    return;
  }

  if (pathname === '/api/lastfm/cancel') {
    lastfmVault.clearPendingAuth(activeProfileId);
    sendLastFmJson(res, 200, { success: true });
    return;
  }

  if (pathname === '/api/lastfm/disconnect') {
    try {
      const status = lastfmVault.clearSession(activeProfileId);
      sendLastFmJson(res, 200, { success: true, status });
    } catch (err) {
      sendLastFmJson(res, 500, {
        success: false,
        code: (err && err.code) || 'LASTFM_DISCONNECT_FAILED',
        error: 'Failed to clear Last.fm session'
      });
    }
    return;
  }

  // Always read credentials and session keys from the server-side vault; never accept sk/apiKey/apiSecret from renderer.
  const creds = lastfmVault.getServerCredentials(activeProfileId);

  if (pathname === '/api/lastfm/token') {
    if (creds.vaultStatus === 'SECURE_STORAGE_UNAVAILABLE' || creds.vaultStatus === 'CORRUPTED_VAULT') {
      sendLastFmJson(res, 503, { success: false, status: 'vault_error', configured: false, error: creds.vaultStatus });
      return;
    }
    if (!creds.configured || !creds.apiKey || !creds.apiSecret) {
      sendLastFmJson(res, 409, {
        success: false,
        status: 'not_configured',
        configured: false,
        error: 'Last.fm API key and shared secret are not configured'
      });
      return;
    }
    const r = await callLastFmApi({ method: 'auth.getToken', api_key: creds.apiKey }, creds.apiSecret, 'GET');
    if (!r || !r.token) {
      const cls = lastfmCore.classifyLastFmResponse(r);
      sendLastFmJson(res, cls.retryable ? 503 : 502, {
        success: false,
        status: cls.status,
        retryable: cls.retryable,
        errorCode: cls.errorCode,
        error: sanitizeLastFmText(cls.message || 'Failed to obtain authorization token', [creds.apiKey, creds.apiSecret])
      });
      return;
    }
    const authUrl = 'https://www.last.fm/api/auth/?api_key=' + encodeURIComponent(creds.apiKey) + '&token=' + encodeURIComponent(String(r.token));
    if (!lastfmCore.isValidAuthUrl(authUrl)) {
      sendLastFmJson(res, 502, { success: false, status: 'error', error: 'Invalid Last.fm authorization URL' });
      return;
    }
    try {
      const pending = lastfmVault.setPendingAuth(activeProfileId, {
        token: String(r.token),
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        ttlMs: lastfmCore.POLL_TIMEOUT_MS
      });
      sendLastFmJson(res, 200, {
        success: true,
        authUrl,
        expiresAt: pending.expiresAt,
        expiresInMs: pending.expiresInMs
      });
    } catch (_) {
      sendLastFmJson(res, 500, { success: false, status: 'error', error: 'Failed to initialize authorization flow' });
    }
    return;
  }

  if (pathname === '/api/lastfm/session') {
    const pending = lastfmVault.getPendingAuth(activeProfileId);
    if (!pending) {
      sendLastFmJson(res, 409, { success: false, status: 'no_pending_auth', error: 'No active Last.fm authorization request' });
      return;
    }
    if (pending.expired) {
      sendLastFmJson(res, 410, { success: false, status: 'expired', expired: true, error: 'Authorization timed out. Please try again.' });
      return;
    }
    const r = await callLastFmApi({ method: 'auth.getSession', api_key: pending.apiKey, token: pending.token }, pending.apiSecret, 'GET');
    if (r && r.session && r.session.key && r.session.name) {
      try {
        const publicStatus = lastfmVault.saveSession(activeProfileId, {
          sessionKey: String(r.session.key),
          username: String(r.session.name)
        });
        sendLastFmJson(res, 200, Object.assign({ success: true, status: 'connected' }, publicStatus));
      } catch (err) {
        lastfmVault.clearPendingAuth(activeProfileId);
        sendLastFmJson(res, 500, {
          success: false,
          status: 'vault_error',
          code: (err && err.code) || 'VAULT_PERSISTENCE_FAILED',
          error: 'Failed to persist encrypted Last.fm session'
        });
      }
      return;
    }
    const errCode = Number(r && r.error);
    if (errCode === 14) {
      sendLastFmJson(res, 200, { success: false, status: 'pending', pending: true });
      return;
    }
    if (errCode === 4 || errCode === 15) {
      lastfmVault.clearPendingAuth(activeProfileId);
      sendLastFmJson(res, 410, {
        success: false,
        status: 'expired',
        expired: true,
        error: 'Authorization expired or was rejected. Please try again.'
      });
      return;
    }
    const cls = lastfmCore.classifyLastFmResponse(r);
    if (!cls.retryable) {
      lastfmVault.clearPendingAuth(activeProfileId);
    }
    sendLastFmJson(res, cls.retryable ? 503 : 502, {
      success: false,
      status: cls.status,
      retryable: cls.retryable,
      errorCode: cls.errorCode,
      error: sanitizeLastFmText(cls.message || 'Authorization check failed', [pending.apiKey, pending.apiSecret, pending.token])
    });
    return;
  }

  if (creds.vaultStatus === 'SECURE_STORAGE_UNAVAILABLE' || creds.vaultStatus === 'CORRUPTED_VAULT') {
    sendLastFmJson(res, 503, { success: false, status: 'vault_error', error: creds.vaultStatus });
    return;
  }
  if (!creds.configured || !creds.apiKey || !creds.apiSecret) {
    sendLastFmJson(res, 409, { success: false, status: 'not_configured', configured: false, error: 'Last.fm API credentials are not configured' });
    return;
  }
  if (creds.reauthRequired) {
    sendLastFmJson(res, 401, { success: false, status: 'reauth', reauthRequired: true, retryable: false, error: 'Session expired. Please reconnect Last.fm.' });
    return;
  }
  if (!creds.sessionKey) {
    sendLastFmJson(res, 409, { success: false, status: 'not_connected', error: 'Last.fm account is not connected' });
    return;
  }

  const artist = sanitizeMetaField(body.artist);
  const track = sanitizeMetaField(body.track);
  const album = sanitizeMetaField(body.album);
  const durationNum = Number(body.duration);
  if (!artist || !track) {
    sendLastFmJson(res, 400, { success: false, error: 'Missing artist or track' });
    return;
  }

  if (pathname === '/api/lastfm/now-playing') {
    const p = { method: 'track.updateNowPlaying', api_key: creds.apiKey, sk: creds.sessionKey, artist, track };
    if (album) p.album = album;
    if (Number.isFinite(durationNum) && durationNum > 0) p.duration = String(Math.round(durationNum));
    const r = await callLastFmApi(p, creds.apiSecret, 'POST');
    const cls = lastfmCore.classifyLastFmResponse(r);
    if (cls.reauthRequired) {
      try { lastfmVault.markReauthRequired(activeProfileId); } catch (_) {}
      sendLastFmJson(res, 401, { success: false, status: 'reauth', reauthRequired: true, retryable: false, errorCode: cls.errorCode, error: 'Session expired. Please reconnect Last.fm.' });
      return;
    }
    if (cls.retryable) {
      sendLastFmJson(res, 503, { success: false, status: 'retryable', retryable: true, errorCode: cls.errorCode, error: sanitizeLastFmText(cls.message, [creds.apiKey, creds.apiSecret, creds.sessionKey]) });
      return;
    }
    if (!cls.ok) {
      sendLastFmJson(res, 502, { success: false, status: cls.status, errorCode: cls.errorCode, error: sanitizeLastFmText(cls.message, [creds.apiKey, creds.apiSecret, creds.sessionKey]) });
      return;
    }
    sendLastFmJson(res, 200, { success: true, status: 'ok' });
    return;
  }

  if (pathname === '/api/lastfm/scrobble') {
    const clampedTs = lastfmCore.clampScrobbleTimestamp(body.timestamp);
    const p = {
      method: 'track.scrobble',
      api_key: creds.apiKey,
      sk: creds.sessionKey,
      'artist[0]': artist,
      'track[0]': track,
      'timestamp[0]': String(clampedTs),
      'chosenByUser[0]': '1'
    };
    if (album) p['album[0]'] = album;
    if (Number.isFinite(durationNum) && durationNum > 0) p['duration[0]'] = String(Math.round(durationNum));
    const r = await callLastFmApi(p, creds.apiSecret, 'POST');
    const cls = lastfmCore.classifyLastFmResponse(r);
    if (cls.reauthRequired) {
      try { lastfmVault.markReauthRequired(activeProfileId); } catch (_) {}
      sendLastFmJson(res, 401, { success: false, status: 'reauth', reauthRequired: true, retryable: false, errorCode: cls.errorCode, error: 'Session expired. Please reconnect Last.fm.' });
      return;
    }
    if (cls.ignored) {
      sendLastFmJson(res, 200, { success: false, status: 'ignored', ignored: true, ignoredCode: cls.ignoredCode, error: sanitizeLastFmText(cls.message, [creds.apiKey, creds.apiSecret, creds.sessionKey]) });
      return;
    }
    if (cls.retryable) {
      sendLastFmJson(res, 503, { success: false, status: 'retryable', retryable: true, errorCode: cls.errorCode, error: sanitizeLastFmText(cls.message, [creds.apiKey, creds.apiSecret, creds.sessionKey]) });
      return;
    }
    if (!cls.ok) {
      sendLastFmJson(res, 502, { success: false, status: cls.status, errorCode: cls.errorCode, error: sanitizeLastFmText(cls.message, [creds.apiKey, creds.apiSecret, creds.sessionKey]) });
      return;
    }
    sendLastFmJson(res, 200, { success: true, status: 'ok', accepted: true, timestamp: clampedTs });
    return;
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const isLanTransferClaim = pathname === '/api/ytm/session-transfer/claim' && (req.method === 'POST' || req.method === 'OPTIONS');

  const requestOrigin = req.headers.origin;
  if (!isLanTransferClaim && requestOrigin && requestOrigin !== 'null') {
    let originAllowed = false;
    try {
      const originUrl = new URL(requestOrigin);
      originAllowed = originUrl.protocol === 'file:' || originUrl.hostname === '127.0.0.1' || originUrl.hostname === 'localhost' || originUrl.hostname === '::1';
    } catch (e) {
      originAllowed = false;
    }
    if (!originAllowed) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'forbidden' }));
    }
  }

  const hostName = (req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!isLanTransferClaim && hostName && hostName !== '127.0.0.1' && hostName !== 'localhost' && hostName !== '::1') {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'forbidden' }));
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const reqToken = req.headers['x-eclipse-token'] || (parsedUrl.query && (parsedUrl.query.token || parsedUrl.query['x-eclipse-token']));
  if ((TOKEN_PROTECTED_ROUTES.has(parsedUrl.pathname) || pathname.startsWith('/api/lastfm/')) && !tokenMatches(reqToken)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, error: 'forbidden' }));
  }

  if (pathname.startsWith('/api/lastfm/')) {
    handleLastFmRoute(req, res, pathname);
    return;
  }

  if (parsedUrl.pathname === '/api/audio-output-info' && req.method === 'GET') {
    const info = await getSystemAudioOutputInfo();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(info));
  }

  if (parsedUrl.pathname === '/api/translate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      const payload = safeJsonParse(body, {});
      const texts = payload.texts || payload.lines || [];
      const targetLang = payload.targetLang || payload.to || 'en';
      handleTranslate(req, res, texts, targetLang);
    });
    return;
  }

  if (parsedUrl.pathname === '/api/i18n-batch' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      const payload = safeJsonParse(body, {});
      const target = payload.target || payload.targetLang || payload.to || 'en';
      const texts = Array.isArray(payload.texts) ? payload.texts : [];
      const safeLang = String(target || 'en').replace(/[^a-zA-Z0-9_-]/g, '');
      const langFile = path.join(I18N_DIR, safeLang + '.json');
      let dict = {};
      try { dict = JSON.parse(fs.readFileSync(langFile, 'utf8')); } catch (_) {}
      let dictDirty = false;
      for (const k of Object.keys(dict)) {
        if (i18nValueBroken(dict[k])) { delete dict[k]; dictDirty = true; }
      }
      Object.assign(dict, I18N_FIX[safeLang] || {});

      const missing = [];
      for (const str of texts) {
        if (typeof str === 'string' && str.trim() && !dict[str] && !missing.includes(str)) {
          missing.push(str);
        }
      }

      if (missing.length > 0) {
        let changed = false;
        if (safeLang === 'en') {
          for (const str of missing) {
            dict[str] = str;
            changed = true;
          }
        } else {
          const chunks = [];
          let curChunk = [];
          let curLen = 0;
          for (const line of missing) {
            if (curChunk.length > 0 && curLen + line.length + 1 > 1500) {
              chunks.push(curChunk);
              curChunk = [];
              curLen = 0;
            }
            curChunk.push(line);
            curLen += line.length + 1;
          }
          if (curChunk.length > 0) chunks.push(curChunk);

          for (const chunk of chunks) {
            const joined = chunk.join('\n');
            let chunkTrans = await callTranslate(joined, safeLang);
            if (chunkTrans && chunkTrans.length === chunk.length) {
              for (let i = 0; i < chunk.length; i++) {
                if (i18nValueBroken(chunkTrans[i])) continue;
                dict[chunk[i]] = chunkTrans[i];
                changed = true;
              }
            } else {
              for (const str of chunk) {
                const single = await callTranslate(str, safeLang);
                if (single && single[0] && !i18nValueBroken(single[0])) {
                  dict[str] = single[0];
                  changed = true;
                }
              }
            }
          }
        }
        if (changed || dictDirty) {
          try {
            fs.writeFileSync(langFile, JSON.stringify(dict, null, 2), 'utf8');
          } catch (_) {}
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, translations: texts.map(s => dict[s] || s) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/state' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      try {
        const state = JSON.parse(body);
        currentAppState = state;
        broadcastSSE(state);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400); res.end();
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/proxy-config' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      const payload = safeJsonParse(body, {});
      const enabled = Boolean(payload.enabled);
      const proxyUrl = payload.proxyUrl;
      serverActiveProxy = enabled ? String(proxyUrl || '').trim() : '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/proxy-test' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', async () => {
      const payload = safeJsonParse(body, {});
      const proxyUrl = String(payload.proxyUrl || '').trim();
      const t0 = Date.now();
      try {
        await executeYtDlp(['--no-config', '--proxy', proxyUrl, '--simulate', '--no-warnings', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'], 8000);
        const pingMs = Date.now() - t0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, pingMs }));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/lyrics-stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    sseClients.add(res);
    res.write(`data: ${JSON.stringify(currentAppState)}\n\n`);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (parsedUrl.pathname === '/api/download') {
    const trackUrl = parsedUrl.query.url || '';
    const trackId = parsedUrl.query.id || '';
    const streamUrl = parsedUrl.query.streamUrl || '';
    const title = parsedUrl.query.title || '';
    const artist = parsedUrl.query.artist || '';
    const format = parsedUrl.query.format || 'mp3';
    const quality = parsedUrl.query.quality || '0';
    const raw = parsedUrl.query.raw === '1' || parsedUrl.query.raw === 'true';
    let start = null;
    if (parsedUrl.query.start !== undefined && parsedUrl.query.start !== '') {
      const n = parseFloat(parsedUrl.query.start);
      if (!isNaN(n)) start = Math.max(0, n);
    }
    let end = null;
    if (parsedUrl.query.end !== undefined && parsedUrl.query.end !== '') {
      const n = parseFloat(parsedUrl.query.end);
      if (!isNaN(n)) end = Math.max(0, n);
    }
    return handleDownload(req, res, trackUrl, title, artist, format, quality, start, end, raw, trackId, streamUrl);
  }

  if (parsedUrl.pathname === '/api/tmp-file') {
    return handleTmpFile(req, res, parsedUrl);
  }

  if (parsedUrl.pathname === '/api/encode' && req.method === 'POST') {
    return handleEncode(req, res, parsedUrl);
  }

  if (parsedUrl.pathname === '/api/spotify-import') {
    const spotifyUrl = parsedUrl.query.url || '';
    return handleSpotifyImport(req, res, spotifyUrl);
  }

  if (parsedUrl.pathname === '/api/apple-import') {
    const appleUrl = parsedUrl.query.url || '';
    return handleAppleImport(req, res, appleUrl);
  }

  if (parsedUrl.pathname === '/api/yandex-import') {
    const yandexUrl = parsedUrl.query.url || '';
    return handleYandexImport(req, res, yandexUrl);
  }

  if (parsedUrl.pathname === '/api/facebook-import' && req.method === 'GET') {
    const fbUrl = (parsedUrl.query && parsedUrl.query.url) || '';
    try {
      const { extractFacebookAudio } = require('./facebook-video');
      const track = await extractFacebookAudio(fbUrl);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, track }));
    } catch (err) {
      const status = err && (err.code === 'invalid_facebook_url' || err.code === 'facebook_video_id_not_found') ? 400 : 502;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: (err && err.code) || (err && err.message) || 'facebook_import_failed' }));
    }
  }

  if (parsedUrl.pathname === '/api/tiktok-import' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      const payload = safeJsonParse(body, {});
      const ttUrl = String((payload && payload.url) || '').trim();
      try {
        const { extractTikTokAudio } = require('./tiktok-video');
        const track = await extractTikTokAudio(ttUrl);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, track }));
      } catch (err) {
        const status = err && (err.code === 'invalid_tiktok_url' || err.code === 'unsafe_tiktok_redirect') ? 400 : 502;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: (err && err.code) || (err && err.message) || 'tiktok_import_failed' }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/match-track') {
    const title = (parsedUrl.query && parsedUrl.query.title) || '';
    const artist = (parsedUrl.query && parsedUrl.query.artist) || '';
    const duration = parseFloat((parsedUrl.query && parsedUrl.query.duration) || '0') || 0;
    const autoLyrics = (parsedUrl.query && parsedUrl.query.lyrics) !== '0';
    try {
      const result = await matchAndResolveTrack(title, artist, duration, autoLyrics);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: !!result, track: result || null }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message || 'Match error' }));
    }
  }

  if (parsedUrl.pathname === '/api/batch-match-tracks' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES * 2) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      const payload = safeJsonParse(body, {});
      const rawTracks = Array.isArray(payload.tracks) ? payload.tracks : [];
      const autoLyrics = payload.lyrics !== false && payload.autoLyrics !== false;
      const matched = [];

      // Concurrency limit of 3
      const queue = [...rawTracks];
      const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
        while (queue.length > 0) {
          const item = queue.shift();
          if (!item) continue;
          try {
            const m = await matchAndResolveTrack(item.title, item.artist, item.duration, autoLyrics);
            if (m && m.id) {
              matched.push({
                originalId: item.id || '',
                id: m.id,
                title: m.title || item.title,
                artist: m.artist || item.artist,
                duration: m.duration || item.duration || 0,
                thumbnail: m.thumbnail || item.thumbnail || '',
                cover: m.cover || item.cover || '',
                url: m.url,
                platform: 'youtube',
                hasSyncedLyrics: !!m.hasSyncedLyrics,
                score: m.score
              });
            } else {
              matched.push(item);
            }
          } catch (_) {
            matched.push(item);
          }
        }
      });

      await Promise.all(workers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, count: matched.length, tracks: matched }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/playlist-import') {
    const playlistUrl = parsedUrl.query.url || '';
    return handlePlaylistImport(req, res, playlistUrl);
  }

  if (parsedUrl.pathname === '/api/track-cover') {
    const artist = (parsedUrl.query && parsedUrl.query.artist) || '';
    const title = (parsedUrl.query && parsedUrl.query.title) || '';
    const cover = await fetchTrackCoverUrl(artist, title);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: !!cover, cover: cover || '' }));
  }

  if (parsedUrl.pathname === '/api/albums/search') {
    return handleAlbumSearch(req, res, parsedUrl);
  }

  if (parsedUrl.pathname === '/api/albums/tracks' || parsedUrl.pathname === '/api/album' || parsedUrl.pathname === '/api/album-tracks') {
    return handleAlbumTracks(req, res, parsedUrl);
  }

  if (parsedUrl.pathname === '/api/hot') {
    return handleHotPicks(req, res, parsedUrl);
  }

  if (parsedUrl.pathname === '/api/search') {
    const q = parsedUrl.query.q || '';
    const platform = parsedUrl.query.platform || 'ytmusic';
    const limit = parseInt(parsedUrl.query.limit || '12', 10);
    const offset = parseInt(parsedUrl.query.offset || '0', 10);
    return handleSearch(req, res, q, platform, limit, offset);
  }

  if (parsedUrl.pathname === '/api/vibe' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      const payload = safeJsonParse(body, {});
      handleVibeRecommendations(req, res, payload);
    });
    return;
  }

    if (parsedUrl.pathname === '/api/net-check') {
    const online = await checkNetConnectivity();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ online: Boolean(online) }));
  }

  if (parsedUrl.pathname === '/api/trending') {
    return handleTrending(req, res);
  }

  if (parsedUrl.pathname === '/api/charts') {
    const country = (parsedUrl.query.country || 'VN').toString().toUpperCase();
    try {
      const data = await ytmCharts.getCharts(country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...data }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/charts/playlist') {
    const playlistId = (parsedUrl.query.id || '').toString();
    if (!playlistId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Missing playlist id' }));
    }
    try {
      const pl = await ytmCharts.getChartPlaylistTracks(playlistId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, playlist: pl }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/charts/countries') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, countries: ytmCharts.SUPPORTED_COUNTRIES }));
  }

  if (parsedUrl.pathname === '/api/top-chart') {
    return handleTopChart(req, res);
  }

  if (parsedUrl.pathname === '/api/youtube-account-info') {
    const loggedIn = hasYtLoginCookies();
    const user = loggedIn ? await fetchYoutubeAccountProfileFromCookies() : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, loggedIn, user }));
  }

  // YouTube Music Cookie & Account Auth Handlers
    if (parsedUrl.pathname === '/api/ytm/artist' || (parsedUrl.pathname === '/api/artist' && parsedUrl.query.id && /^UC[\w-]{22}$/.test(parsedUrl.query.id))) {
    const artistId = parsedUrl.query.id || parsedUrl.query.browseId || '';
    const country = (parsedUrl.query.country || 'VN').toString();
    if (!artistId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Missing artist browseId or channel ID' }));
    }
    try {
      const profile = await ytmArtistFull.getArtistProfile(artistId, country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, artist: profile }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

    if (parsedUrl.pathname === '/api/ytm/new-releases') {
    const country = (parsedUrl.query.country || 'VN').toString();
    try {
      const data = await ytmDiscovery.getNewReleases(country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...data }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/search') {
    const q = (parsedUrl.query.q || parsedUrl.query.query || '').toString();
    const category = (parsedUrl.query.category || parsedUrl.query.type || 'all').toString();
    const country = (parsedUrl.query.country || 'VN').toString();
    if (!q) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Missing search query' }));
    }
    try {
      const data = await ytmDiscovery.searchCategorized(q, category, country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...data }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/track-source' && req.method === 'GET') {
    const artist = (parsedUrl.query.artist || '').toString();
    const title = (parsedUrl.query.title || '').toString();
    const trackSourceStore = require('./track-source-store');
    const data = trackSourceStore.getSavedTrackSource(artist, title);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data }));
  }

  if (parsedUrl.pathname === '/api/track-source' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      const payload = safeJsonParse(body, {});
      const artist = typeof payload.artist === 'string' ? payload.artist.trim() : '';
      const title = typeof payload.title === 'string' ? payload.title.trim() : '';
      const sourceId = typeof payload.sourceId === 'string' ? payload.sourceId.trim() : '';
      if ((!artist && !title) || !sourceId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'artist/title and sourceId are required' }));
      }
      try {
        const trackSourceStore = require('./track-source-store');
        const saved = await trackSourceStore.saveTrackSource(artist, title, {
          provider: payload.provider || 'youtube',
          sourceId,
          canonicalUrl: payload.canonicalUrl || '',
          sourceMeta: payload.sourceMeta || { title, artist, thumbnail: payload.thumbnail || '' },
          selection: payload.selection || 'manual'
        });
        for (const k of Array.from(streamUrlCache.keys())) {
          if (k.includes(sourceId.toLowerCase()) || (title && k.includes(title.toLowerCase()))) {
            streamUrlCache.delete(k);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, data: saved }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/track-source/block' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      const payload = safeJsonParse(body, {});
      const artist = typeof payload.artist === 'string' ? payload.artist.trim() : '';
      const title = typeof payload.title === 'string' ? payload.title.trim() : '';
      const sourceId = typeof payload.sourceId === 'string' ? payload.sourceId.trim() : '';
      if ((!artist && !title) || !sourceId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'artist/title and sourceId are required' }));
      }
      try {
        const trackSourceStore = require('./track-source-store');
        const data = await trackSourceStore.blockTrackSource(artist, title, sourceId);
        for (const k of Array.from(streamUrlCache.keys())) {
          if (k.includes(sourceId.toLowerCase())) streamUrlCache.delete(k);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, data }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/track-source/reset' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      const payload = safeJsonParse(body, {});
      const artist = typeof payload.artist === 'string' ? payload.artist.trim() : '';
      const title = typeof payload.title === 'string' ? payload.title.trim() : '';
      if (!artist && !title) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'artist or title is required' }));
      }
      try {
        const trackSourceStore = require('./track-source-store');
        const prevSaved = trackSourceStore.getSavedTrackSource(artist, title);
        const data = await trackSourceStore.resetTrackSource(artist, title);

        const cleanArtist = stripYoutubeTopic(artist).toLowerCase().trim();
        const cleanTitle = title.toLowerCase().trim();
        const metaCacheId = getMetaCacheId(artist, title);
        const candidateIds = new Set();
        for (const rawId of [
          payload.sourceId,
          payload.trackId,
          payload.cleanId,
          prevSaved && prevSaved.selectedSource && prevSaved.selectedSource.sourceId,
          metaCacheId
        ]) {
          if (typeof rawId === 'string' && rawId.trim()) {
            const trimmed = rawId.trim();
            candidateIds.add(trimmed.toLowerCase());
            const cleaned = cleanTrackId(trimmed);
            if (cleaned) candidateIds.add(cleaned.toLowerCase());
          }
        }

        for (const [k, v] of Array.from(streamUrlCache.entries())) {
          const kl = String(k).toLowerCase();
          let shouldEvict = false;
          if (cleanArtist && cleanTitle) {
            if (kl.includes(`${cleanArtist}_${cleanTitle}`) || kl.includes(`${cleanArtist}::${cleanTitle}`) || (kl.includes(cleanArtist) && kl.includes(cleanTitle))) {
              shouldEvict = true;
            }
          } else if (cleanTitle && kl.includes(cleanTitle)) {
            shouldEvict = true;
          } else if (cleanArtist && kl.includes(cleanArtist)) {
            shouldEvict = true;
          }
          if (!shouldEvict) {
            for (const id of candidateIds) {
              if (kl === id || kl.startsWith(id + '_') || kl.includes(id)) {
                shouldEvict = true;
                break;
              }
            }
          }
          if (!shouldEvict && v && v.data) {
            const resolvedId = typeof v.data.resolvedId === 'string' ? v.data.resolvedId.toLowerCase() : '';
            if (resolvedId && candidateIds.has(resolvedId)) {
              shouldEvict = true;
            }
          }
          if (shouldEvict) {
            streamUrlCache.delete(k);
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, data }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/mv' && req.method === 'GET') {
    const songId = (parsedUrl.query.songId || parsedUrl.query.id || '').toString();
    const title = (parsedUrl.query.title || '').toString();
    const artist = (parsedUrl.query.artist || '').toString();
    const customQuery = (parsedUrl.query.q || '').toString();
    const durationSec = parsedUrl.query.durationSec ? Number(parsedUrl.query.durationSec) : undefined;
    const forceRefresh = parsedUrl.query.forceRefresh === '1' || parsedUrl.query.forceRefresh === 'true';
    const regionCode = parsedUrl.query.regionCode ? parsedUrl.query.regionCode.toString() : undefined;
    const language = parsedUrl.query.language ? parsedUrl.query.language.toString() : undefined;
    try {
      const data = await ytmMv.resolveMusicVideo({ songId, title, artist, customQuery, durationSec, forceRefresh, regionCode, language });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...data }));
    } catch (e) {
      const safeErr = typeof ytmMv.redactApiKey === 'function'
        ? ytmMv.redactApiKey(e.message, process.env.ECLIPSE_YT_DATA_API_KEY || process.env.YOUTUBE_DATA_API_KEY || '')
        : e.message;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: safeErr }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/mv-stream' && req.method === 'GET') {
    const videoId = (parsedUrl.query.videoId || '').toString().trim();
    const quality = (parsedUrl.query.quality || '720p').toString().trim();
    const forceRefresh = parsedUrl.query.forceRefresh === '1' || parsedUrl.query.forceRefresh === 'true';
    if (!ytmMv.VIDEO_ID_RE.test(videoId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Invalid videoId' }));
    }
    try {
      const resolved = await ytmMv.resolveMvVideoStreams(videoId, { quality, forceRefresh });
      const { selected, availableQualities } = resolved;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        videoId: resolved.videoId,
        streamUrl: '/proxy?url=' + encodeURIComponent(selected.url) + '&token=' + encodeURIComponent(SERVER_TOKEN),
        mimeType: selected.mimeType,
        qualityLabel: selected.qualityLabel,
        height: selected.height,
        itag: selected.itag,
        availableQualities
      }));
    } catch (e) {
      const status = e && e.status === 400 ? 400 : (e && e.code === 'NO_VIDEO_STREAM' ? 404 : 502);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e?.message || 'Stream resolution failed' }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/mv-storyboard' && req.method === 'GET') {
    const videoId = (parsedUrl.query.videoId || '').toString().trim();
    const forceRefresh = parsedUrl.query.forceRefresh === '1' || parsedUrl.query.forceRefresh === 'true';
    const durationSec = Number(parsedUrl.query.durationSec);
    const timeSec = parsedUrl.query.timeSec !== undefined ? Number(parsedUrl.query.timeSec) : null;
    if (!ytmMv.VIDEO_ID_RE.test(videoId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Invalid videoId' }));
    }
    try {
      const storyboard = await ytmMv.resolveStoryboardSpec(videoId, { forceRefresh });
      const frame = storyboard && Number.isFinite(timeSec)
        ? ytmMv.resolveStoryboardFrame(storyboard, timeSec, Number.isFinite(durationSec) ? durationSec : undefined)
        : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        videoId,
        storyboard: storyboard || null,
        ...(frame ? { frame } : {})
      }));
    } catch (_) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, videoId, storyboard: null }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/mv/override' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      const payload = safeJsonParse(body, {});
      const songId = typeof payload.songId === 'string' ? payload.songId.trim() : '';
      const mvVideoId = typeof payload.mvVideoId === 'string' ? payload.mvVideoId.trim() : '';
      const offsetMs = payload.offsetMs !== undefined ? Number(payload.offsetMs) : undefined;
      const offsetUserOverride = payload.offsetUserOverride !== undefined ? Boolean(payload.offsetUserOverride) : true;
      if (!songId || !/^[a-zA-Z0-9_-]{11}$/.test(mvVideoId) || (offsetMs !== undefined && !Number.isFinite(offsetMs))) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'invalid override payload' }));
      }
      try {
        const mvMappingStore = require('./mv-mapping-store');
        const mapping = await mvMappingStore.saveManualOverride(songId, { mvVideoId, offsetMs, offsetUserOverride });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, mapping }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/mv/invalidate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      const payload = safeJsonParse(body, {});
      const songId = typeof payload.songId === 'string' ? payload.songId.trim() : '';
      const reason = typeof payload.reason === 'string' ? payload.reason.trim() : 'unavailable';
      if (!songId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'songId is required' }));
      }
      try {
        const mvMappingStore = require('./mv-mapping-store');
        const mapping = await mvMappingStore.invalidateMapping(songId, { reason });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, mapping }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/storage/stats') {
    try {
      const stats = await storageManager.getStorageStats({ CACHE_DIR, THUMBNAILS_DIR, CUSTOM_LYRICS_DIR, LYRICS_DIR });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...stats }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/storage/clear' && req.method === 'POST') {
    const type = (parsedUrl.query.type || 'audio').toString();
    try {
      const result = await storageManager.clearStorage(type, { CACHE_DIR, THUMBNAILS_DIR, CUSTOM_LYRICS_DIR, LYRICS_DIR });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ...result }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/session-transfer/create' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const rawAccount = (typeof ytmAuth.getRawActiveAccount === 'function' ? ytmAuth.getRawActiveAccount() : null) || payload.account || {};
        const transfer = qrTransfer.createTransferPayload(rawAccount, getActiveServerPort(), { directPin: !!payload.directPin });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, ...transfer }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/session-transfer/claim' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        let qrObj = payload;
        if (typeof payload.qrData === 'string') {
          try { qrObj = { ...payload, ...JSON.parse(payload.qrData) }; } catch (_) {}
        }
        const { transferId, secretKey, sourceServerUrl, transitEncrypted, directPayload, pin } = qrObj;

        // Case 1: Remote LAN peer claiming token generated on this PC server
        if (transitEncrypted) {
          const encryptedAccount = await qrTransfer.claimTransferSession(transferId, secretKey, { encryptForTransit: true, pin });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, encryptedAccount }));
        }

        // Case 2: Local client claiming from a remote sourceServerUrl, directPayload, or local pendingTransfers
        let account = null;
        try {
          account = await qrTransfer.claimTransferSession(transferId, secretKey);
        } catch (localErr) {
          if (sourceServerUrl || directPayload) {
            account = await qrTransfer.claimRemoteTransferSession(sourceServerUrl, transferId, secretKey, directPayload, pin);
          } else {
            throw localErr;
          }
        }

        let sanitized = null;
        if (account && account.cookie) {
          sanitized = await ytmAuth.authenticateWithCookie(account.cookie);
        } else if (account) {
          sanitized = ytmAuth.getSanitizedAccount(account);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, account: sanitized }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

if (parsedUrl.pathname === '/api/ytm/login-url') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, loginUrl: ytmAuth.getLoginUrl() }));
  }

  if (parsedUrl.pathname === '/api/ytm/auth-status') {
    const authStatus = typeof ytmAuth.getAuthStatus === 'function' ? ytmAuth.getAuthStatus() : { status: 'READY_SIGNED_OUT', ready: true, connected: false, accountCount: 0, error: null, code: null };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, ...authStatus }));
  }

  if (parsedUrl.pathname === '/api/ytm/accounts') {
    if (typeof ytmAuth.init === 'function') await ytmAuth.init();
    const accounts = ytmAuth.listAccounts();
    const active = ytmAuth.getActiveAccount();
    const authStatus = typeof ytmAuth.getAuthStatus === 'function' ? ytmAuth.getAuthStatus() : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, accounts, activeAccount: active, authStatus }));
  }

if (parsedUrl.pathname === '/api/ytm/intercept-cookie' && req.method === 'POST') {
    return handleInterceptCookie(req, res, { ytmAuth });
  }

  if (parsedUrl.pathname === '/api/ytm/switch-account' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        if (!payload || !payload.id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Account ID required' }));
        }
        const account = ytmAuth.switchAccount(payload.id);
        if (!account) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Account not found' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, account }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/confirm-candidate' && req.method === 'POST') {
    return handleConfirmCandidate(req, res, { ytmAuth });
  }

  if (parsedUrl.pathname === '/api/ytm/clear-accounts' && req.method === 'POST') {
    try {
      const cleared = await ytmAuth.clearAllAccounts();
      if (!cleared) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, cleared: false, error: 'Failed to persist cleared accounts state to encrypted storage' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, cleared: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, cleared: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/remove-account' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const removed = ytmAuth.removeAccount(payload.id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, removed }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/library') {
    try {
      const lib = await ytmAuth.getUserLibrary();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, library: lib }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/library-full' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const result = await ytmLibraryService.fetchFullLibrary({
          doLikes: payload.doLikes !== false,
          doPlaylists: payload.doPlaylists !== false,
          doAlbums: payload.doAlbums !== false,
          includePlaylistTracks: payload.includePlaylistTracks === true,
          expectedAccountId: payload.expectedAccountId || null,
          requestId: payload.requestId || null
        });
        const status = result.success ? 200 : (result.httpStatus || result.status || 500);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message, errorCode: 'SERVER_ERROR' }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/album-tracks' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const browseId = String(payload.albumId || payload.browseId || '').trim();
        if (!browseId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, tracks: [], complete: false, failed: true, errorCode: 'MISSING_ID', error: 'Missing albumId' }));
        }
        const result = await ytmLibraryService.fetchTracksPaginated(browseId, {
          expectedAccountId: payload.expectedAccountId || null
        });
        const status = result.success ? 200 : (result.httpStatus || result.status || 500);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, tracks: [], complete: false, failed: true, errorCode: 'SERVER_ERROR', error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/playlist-tracks-page' && req.method === 'POST') {
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const playlistId = String(payload.playlistId || payload.browseId || '').trim();
        if (!playlistId && !payload.continuationToken) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, tracks: [], nextContinuationToken: null, complete: false, pagesFetched: 0, failed: true, errorCode: 'MISSING_ID', error: 'Missing playlistId' }));
        }
        const result = await ytmLibraryService.fetchPlaylistTracksPage(playlistId, {
          expectedAccountId: payload.expectedAccountId || null,
          continuationToken: payload.continuationToken || null,
          requestId: payload.requestId || null,
          signal: ac.signal
        });
        if (res.writableEnded) return;
        const status = result.success ? 200 : (result.httpStatus || result.status || 500);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        if (res.writableEnded) return;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, tracks: [], nextContinuationToken: null, complete: false, pagesFetched: 0, failed: true, errorCode: 'SERVER_ERROR', error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/public-album' && (req.method === 'POST' || req.method === 'GET')) {
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    const handlePublicAlbum = async (albumId) => {
      try {
        const cleanId = String(albumId || '').trim();
        if (!cleanId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, tracks: [], complete: false, failed: true, errorCode: 'MISSING_ID', error: 'Missing albumId' }));
        }
        const result = await ytmLibraryService.fetchPublicAlbum(cleanId, { signal: ac.signal });
        if (res.writableEnded) return;
        const status = result.success ? 200 : (result.httpStatus || result.status || 502);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        if (res.writableEnded) return;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, tracks: [], complete: false, failed: true, errorCode: 'SERVER_ERROR', error: e.message }));
      }
    };
    if (req.method === 'GET') {
      await handlePublicAlbum(parsedUrl.query.albumId || parsedUrl.query.browseId || '');
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        await handlePublicAlbum(payload.albumId || payload.browseId || '');
      } catch (e) {
        if (res.writableEnded) return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, tracks: [], complete: false, failed: true, errorCode: 'INVALID_JSON', error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/library-cancel' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const cancelled = ytmLibraryService.cancelRequest(payload.requestId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, cancelled }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/artist') {
    const name = parsedUrl.query.name || '';
    const hintTrack = parsedUrl.query.hintTrack || '';
    if (!name) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Missing artist name' }));
    }
    const info = await fetchArtistInfo(name, hintTrack);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, artist: info }));
  }

  if (parsedUrl.pathname === '/api/prefetch') {
    const trackUrl = parsedUrl.query.url || '';
    const trackId = parsedUrl.query.id || '';
    const platform = parsedUrl.query.platform || 'ytmusic';
    prefetchTrack(trackUrl, trackId, platform);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true }));
  }

  if (parsedUrl.pathname === '/api/check-cache') {
    const trackId = parsedUrl.query.id || '';
    const cleanId = cleanTrackId(trackId);
    const cachedFile = await findCachedFile(cleanId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ 
      cached: !!cachedFile, 
      streamUrl: cachedFile ? `http://127.0.0.1:${getActiveServerPort()}/api/local-track?id=${encodeURIComponent(cleanId)}` : null 
    }));
  }

  if (parsedUrl.pathname === '/api/tools-status' || parsedUrl.pathname === '/api/tools/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(require('./tools').toolsStatus()));
  }

  if (parsedUrl.pathname === '/api/tools-install' || parsedUrl.pathname === '/api/tools/install') {
    require('./tools').ensureTools().catch(() => {});
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ started: true }));
  }

  if (parsedUrl.pathname === '/api/ytm/song-info') {
    const id = (parsedUrl.query.id || parsedUrl.query.videoId || '').toString();
    const q = (parsedUrl.query.q || parsedUrl.query.query || '').toString();
    const country = (parsedUrl.query.country || 'VN').toString();
    try {
      const data = await ytmDiscovery.getSongInfo(id, q, country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/comments') {
    const id = (parsedUrl.query.id || parsedUrl.query.videoId || '').toString();
    const country = (parsedUrl.query.country || 'VN').toString();
    try {
      const data = await ytmDiscovery.getTrackComments(id, country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/podcasts') {
    const country = (parsedUrl.query.country || 'VN').toString();
    try {
      const data = await ytmDiscovery.getPodcasts(country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/podcast-episodes') {
    const id = (parsedUrl.query.id || parsedUrl.query.browseId || '').toString();
    const country = (parsedUrl.query.country || 'VN').toString();
    try {
      const data = await ytmDiscovery.getPodcastEpisodes(id, country);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  }

  if (parsedUrl.pathname === '/api/ytm/rate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await ytmAuth.rateTrack(payload.videoId, payload.rating);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/playlist/create' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await ytmAuth.createCloudPlaylist(payload.title, payload.description, payload.privacyStatus, payload.videoIds);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/playlist/edit' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await ytmAuth.editCloudPlaylist(payload.playlistId, payload.actions);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/subscribe' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await ytmAuth.setArtistSubscription(payload.channelId, payload.subscribe);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/ytm/telemetry' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const result = await ytmAuth.reportPlaybackTelemetry(payload.videoId, payload.watchedSeconds);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/sync-room/create' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const code = String(payload.roomCode || Math.floor(100000 + Math.random() * 900000));
        const room = getOrCreateSyncRoom(code);
        room.hostId = payload.peerId || 'host';
        room.lastUpdate = Date.now();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, roomCode: code, serverNow: Date.now() }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/sync-room/join' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const code = String(payload.roomCode || '');
        const room = syncRooms.get(code);
        if (!room) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Room not found' }));
        }
        if (payload.peerId) room.members.add(payload.peerId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          roomCode: code,
          track: room.track,
          currentTime: room.currentTime,
          isPlaying: room.isPlaying,
          serverNow: Date.now()
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/sync-room/state') {
    const code = String(parsedUrl.query.roomCode || '');
    const room = syncRooms.get(code);
    if (!room) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Room not found' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      roomCode: code,
      track: room.track,
      currentTime: room.currentTime,
      isPlaying: room.isPlaying,
      serverNow: Date.now()
    }));
  }

  if (parsedUrl.pathname === '/api/sync-room/action' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const code = String(payload.roomCode || '');
        const room = syncRooms.get(code);
        if (!room) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'Room not found' }));
        }
        if (payload.action === 'SYNC_STATE' || payload.type === 'SYNC_STATE') {
          if (payload.track !== undefined) room.track = payload.track;
          if (payload.currentTime !== undefined) room.currentTime = Number(payload.currentTime) || 0;
          if (payload.isPlaying !== undefined) room.isPlaying = Boolean(payload.isPlaying);
          room.lastUpdate = Date.now();
        } else if (payload.action === 'CHAT' || payload.type === 'CHAT') {
          room.chat.push({
            sender: payload.sender || 'Member',
            text: payload.text || '',
            time: Date.now()
          });
          if (room.chat.length > 100) room.chat.shift();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, serverNow: Date.now() }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/mv-stream-info') {
    let vid = (parsedUrl.query.id || '').trim();
    const q = (parsedUrl.query.q || parsedUrl.query.title || '').trim();
    const artist = (parsedUrl.query.artist || '').trim();
    if ((!vid || !/^[a-zA-Z0-9_-]{11}$/.test(vid)) && (q || artist)) {
      try {
        const searchTarget = ((artist ? artist + ' - ' : '') + q).trim() + ' official music video';
        const searchRaw = await executeYtDlp([
          '--no-config', '--flat-playlist', '-J', '--no-warnings',
          '--extractor-args', 'youtube:player_client=android,web_embedded',
          'ytsearch1:' + searchTarget
        ], 10000);
        const parsedSearch = JSON.parse(searchRaw);
        const cand = Array.isArray(parsedSearch?.entries) ? parsedSearch.entries[0] : null;
        if (cand && cand.id && /^[a-zA-Z0-9_-]{11}$/.test(cand.id)) vid = cand.id;
      } catch (_) {}
    }
    if (!vid || !/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Invalid YouTube id' }));
    }
    const vUrl = 'https://www.youtube.com/watch?v=' + vid;
    const formatSpec = 'bestvideo[ext=mp4][vcodec^=avc1][height<=480]/18/bestvideo[ext=mp4][vcodec^=avc1]/best[ext=mp4][height<=480]/best[height<=480]/best';
    const clientAttempts = [
      { client: 'android,web_embedded', noCookies: false },
      { client: 'ios,web_embedded', noCookies: true },
      { client: 'android_vr,tv', noCookies: true }
    ];

    (async () => {
      let directUrl = null;
      let lastErr = null;
      for (const attempt of clientAttempts) {
        try {
          const args = [
            '--no-config', '-g', '--no-warnings', '--no-playlist', '--no-check-certificates',
            '--js-runtimes', 'node', '--remote-components', 'ejs:github',
            '--socket-timeout', '8', '--retries', '1',
            '--extractor-args', 'youtube:player_client=' + attempt.client,
            '-f', formatSpec,
            '--', vUrl
          ];
          const raw = await executeYtDlp(args, 12000, { quiet: true, noCookies: attempt.noCookies });
          const lines = raw.trim().split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('http'));
          if (lines.length > 0) {
            directUrl = lines[0];
            break;
          }
        } catch (e) {
          lastErr = e;
        }
      }

      if (directUrl) {
        const addr = server.address();
        const curPort = (addr && typeof addr === 'object' && addr.port) ? addr.port : PORT;
        const proxyUrl = 'http://127.0.0.1:' + curPort + '/api/audio-proxy?url=' + encodeURIComponent(directUrl) + '&token=' + encodeURIComponent(SERVER_TOKEN);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, resolvedId: vid, url: proxyUrl, rawUrl: directUrl }));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: lastErr ? lastErr.message : 'No video stream found' }));
    })().catch((err) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: String(err && err.message || err) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/stream-info') {
    const trackUrl = parsedUrl.query.url || '';
    const trackId = parsedUrl.query.id || '';
    const platform = parsedUrl.query.platform || 'ytmusic';
    const title = parsedUrl.query.title || '';
    const artist = parsedUrl.query.artist || '';
    const duration = parsedUrl.query.duration || 0;
    const thumbnail = parsedUrl.query.thumbnail || '';
    const rawTimeout = parseInt(parsedUrl.query.timeout, 10);
    const timeoutSec = isNaN(rawTimeout) ? 20 : Math.max(5, Math.min(30, rawTimeout));
    return handleStreamInfo(req, res, trackUrl, trackId, platform, title, artist, duration, thumbnail, timeoutSec);
  }

  if (parsedUrl.pathname === '/api/local-track') {
    const trackId = parsedUrl.query.id || '';
    return handleLocalTrack(req, res, trackId);
  }

  if (parsedUrl.pathname === '/api/downloaded-track') {
    const name = parsedUrl.query.name || '';
    return handleDownloadedTrack(req, res, name);
  }

  if (parsedUrl.pathname === '/api/library-add' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const items = Array.isArray(payload.items) ? payload.items : [];
        const fileRegex = /^local_[a-f0-9]{12}\.[a-z0-9]+$/;
        let addedCount = 0;
        for (const item of items) {
          if (!item || !item.id || !item.file) continue;
          if (!fileRegex.test(item.file)) continue;
          const fullPath = path.join(LIBRARY_DIR, item.file);
          if (!fs.existsSync(fullPath)) continue;

          let rawName = (item.name || '').trim();
          let cleanName = rawName.replace(/^\d+(?:[.\s-]+)\s*/, '').trim() || rawName || 'Untitled';

          const dashIdx = cleanName.indexOf(' - ');
          let artist = 'Unknown artist';
          let title = cleanName;
          if (dashIdx !== -1) {
            artist = cleanName.slice(0, dashIdx).trim() || 'Unknown artist';
            title = cleanName.slice(dashIdx + 3).trim() || cleanName;
          }

          libraryIndex[item.id] = {
            id: item.id,
            file: item.file,
            ext: item.ext || path.extname(item.file).slice(1).toLowerCase(),
            title: title,
            artist: artist,
            duration: 0,
            addedAt: Date.now()
          };
          addedCount++;
        }
        saveLibraryIndex();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, count: addedCount }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/library-update' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { id, duration } = payload;
        if (id && libraryIndex[id] && typeof duration === 'number' && !isNaN(duration)) {
          libraryIndex[id].duration = duration;
          saveLibraryIndex();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/library') {
    const list = Object.values(libraryIndex)
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
      .map(item => ({
        id: item.id,
        platform: 'local',
        title: item.title,
        artist: item.artist,
        duration: Number(item.duration) || 0,
        thumbnail: ''
      }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(list));
  }

  if (parsedUrl.pathname === '/api/library-file') {
    const trackId = parsedUrl.query.id || '';
    return handleLibraryFile(req, res, trackId);
  }

  if (parsedUrl.pathname === '/api/library-remove' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        if (payload.clearAll) {
          try {
            if (fs.existsSync(LIBRARY_DIR)) {
              const files = fs.readdirSync(LIBRARY_DIR);
              for (const f of files) {
                try { fs.unlinkSync(path.join(LIBRARY_DIR, f)); } catch (e) {}
              }
            }
          } catch (e) {}
          libraryIndex = {};
          saveLibraryIndex();
        } else if (Array.isArray(payload.ids)) {
          for (const id of payload.ids) {
            if (id && libraryIndex[id]) {
              const item = libraryIndex[id];
              if (item.file) {
                const fullPath = path.join(LIBRARY_DIR, item.file);
                try {
                  if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
                } catch (e) {}
              }
              delete libraryIndex[id];
            }
          }
          saveLibraryIndex();
        } else {
          const id = payload.id || parsedUrl.query.id || '';
          if (id && libraryIndex[id]) {
            const item = libraryIndex[id];
            if (item.file) {
              const fullPath = path.join(LIBRARY_DIR, item.file);
              try {
                if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
              } catch (e) {}
            }
            delete libraryIndex[id];
            saveLibraryIndex();
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/image-proxy') {
    const target = parsedUrl.query.url || '';
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400);
      return res.end();
    }
    const key = crypto.createHash('sha1').update(target).digest('hex');
    const cachePath = path.join(THUMBNAILS_DIR, `proxy-${key}.img`);
    let buffer = null;
    let contentType = null;

    // Seed memory from disk with actual file mtimeMs so stale disk files trigger real network refresh
    if (!artworkCache.cache.has(target)) {
      try {
        const st = await fs.promises.stat(cachePath);
        if (st && st.size >= 500) {
          const diskBuf = await fs.promises.readFile(cachePath);
          if (diskBuf && diskBuf.length >= 500) {
            artworkCache.seedFromDisk(target, diskBuf, imageContentType(diskBuf), st.mtimeMs);
          }
        }
      } catch (_) {}
    }

    const memResult = await networkScheduler.schedule({
      priority: Priority.VISIBLE_ARTWORK_LYRICS,
      key: `art:${key}`,
      fn: (outerSignal) => artworkCache.getOrFetch(
        target,
        async (fetchUrl, refreshSignal) => {
          const activeSignal = refreshSignal || outerSignal;
          let host = '';
          try { host = new URL(fetchUrl).hostname; } catch (_) {}
          if (host && (thumbHostFails.get(host) || 0) > Date.now()) return null;
          try {
            const timeoutSig = AbortSignal.timeout(6000);
            const reqSig = activeSignal && typeof AbortSignal.any === 'function'
              ? AbortSignal.any([activeSignal, timeoutSig])
              : timeoutSig;
            const r = await fetch(fetchUrl, {
              signal: reqSig,
              headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' }
            });
            if (!r.ok) throw new Error(String(r.status));
            const data = Buffer.from(await r.arrayBuffer());
            if (data.length < 500) throw new Error('empty image');
            fs.promises.writeFile(cachePath, data).catch(() => {});
            networkDiagnostics.addBytes('artwork', data.length);
            return { buffer: data, contentType: imageContentType(data) };
          } catch (_) {
            if (host) thumbHostFails.set(host, Date.now() + 600000);
            return null;
          }
        },
        {
          validateImage: (buf) => Buffer.isBuffer(buf) && buf.length >= 500,
          scheduleRefresh: (refreshFn) => networkScheduler.schedule({
            priority: Priority.VISIBLE_ARTWORK_LYRICS,
            key: `art-refresh:${key}`,
            fn: (signal) => refreshFn(signal)
          })
        }
      )
    });

    if (memResult && memResult.buffer) {
      buffer = memResult.buffer;
      contentType = memResult.contentType;
      networkDiagnostics.recordImageCache({ hit: memResult.hit, stale: memResult.stale });
    } else {
      networkDiagnostics.recordImageCache({ hit: false, stale: false });
    }

    if (!buffer && parsedUrl.query.artist && parsedUrl.query.title) {
      const alt = await lookupCoverArt(parsedUrl.query.artist, parsedUrl.query.title);
      if (alt) {
        try { buffer = await fs.promises.readFile(alt); } catch (e) {}
      }
    }
    if (!buffer) {
      res.writeHead(302, { Location: target });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': contentType || imageContentType(buffer), 'Cache-Control': 'public, max-age=31536000' });
    return res.end(buffer);
  }

  if (parsedUrl.pathname === '/api/local-thumbnail') {
    const trackId = parsedUrl.query.id || '';
    const cleanId = cleanTrackId(trackId);
    const thumbPath = path.join(THUMBNAILS_DIR, `${cleanId}.jpg`);
    if (fs.existsSync(thumbPath)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000' });
      return streamFileToResponse(fs.createReadStream(thumbPath), res);
    }
    res.writeHead(404);
    return res.end('Thumbnail not cached');
  }

  if (parsedUrl.pathname === '/api/offline-library') {
    const tracks = [];
    let totalBytes = 0;
    try {
      const files = await fs.promises.readdir(CACHE_DIR);
      const audioExtRegex = /\.(opus|webm|m4a|mp3)$/i;
      for (const file of files) {
        if (audioExtRegex.test(file) && !file.includes('.temp.')) {
          const cleanId = file.replace(audioExtRegex, '');
          const stat = await fs.promises.stat(path.join(CACHE_DIR, file));
          totalBytes += stat.size;
          const meta = trackMetadataIndex[cleanId] || {};
          tracks.push({
            id: meta.id || cleanId,
            cleanId: cleanId,
            title: meta.title || cleanId,
            artist: meta.artist || 'Unknown artist',
            duration: meta.duration || 0,
            thumbnail: meta.thumbnail || '',
            localThumbnail: fs.existsSync(path.join(THUMBNAILS_DIR, `${cleanId}.jpg`)) ? `http://127.0.0.1:${getActiveServerPort()}/api/local-thumbnail?id=${cleanId}` : (meta.thumbnail || ''),
            platform: meta.platform || 'youtube',
            fileSize: stat.size,
            lastPlayed: meta.lastPlayed || stat.mtimeMs,
            analysis: meta.analysis || null
          });
        }
      }
    } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, count: tracks.length, totalBytes, tracks }));
  }

  if (parsedUrl.pathname === '/api/track-analysis') {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > MAX_BODY_BYTES) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const cleanId = cleanTrackId(payload.id || '');
          if (cleanId && payload.analysis) {
            saveTrackMetadata(cleanId, { analysis: payload.analysis });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    const cleanId = cleanTrackId(parsedUrl.query.id || '');
    const meta = trackMetadataIndex[cleanId] || {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, analysis: meta.analysis || null }));
  }

  if (parsedUrl.pathname === '/api/offline-delete' && req.method === 'POST') {
    const trackId = parsedUrl.query.id || '';
    const cleanId = cleanTrackId(trackId);
    const audioPath = await findCachedFile(cleanId);
    const thumbPath = path.join(THUMBNAILS_DIR, `${cleanId}.jpg`);
    try { if (audioPath && fs.existsSync(audioPath)) await fs.promises.unlink(audioPath); } catch (e) {}
    try { if (fs.existsSync(thumbPath)) await fs.promises.unlink(thumbPath); } catch (e) {}
    delete trackMetadataIndex[cleanId];
    try { fs.writeFileSync(METADATA_PATH, JSON.stringify(trackMetadataIndex, null, 2), 'utf-8'); } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true }));
  }

  if (parsedUrl.pathname === '/api/clear-offline-library' && req.method === 'POST') {
    try {
      const files = await fs.promises.readdir(CACHE_DIR);
      const audioExtRegex = /\.(opus|webm|m4a|mp3)$/i;
      for (const file of files) {
        if (audioExtRegex.test(file)) {
          try { await fs.promises.unlink(path.join(CACHE_DIR, file)); } catch (e) {}
        }
      }
      const thumbFiles = await fs.promises.readdir(THUMBNAILS_DIR);
      for (const file of thumbFiles) {
        try { await fs.promises.unlink(path.join(THUMBNAILS_DIR, file)); } catch (e) {}
      }
      trackMetadataIndex = {};
      try { fs.writeFileSync(METADATA_PATH, '{}', 'utf-8'); } catch (e) {}
    } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true }));
  }

  if (parsedUrl.pathname === '/api/analyze-pcm') {
    const sourceUrl = parsedUrl.query.url || '';
    if (!sourceUrl) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Missing url parameter' }));
    }

    const { validateMediaTargetUrl } = require('./ssrf-guard');
    return validateMediaTargetUrl(sourceUrl, {
      activePort: getActiveServerPort(),
      allowSelfMedia: true
    }).then((check) => {
      if (!check.ok) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: check.reason || 'Blocked target URL' }));
      }

      if (!global._eclipsePcmActiveDecodes) global._eclipsePcmActiveDecodes = 0;
      if (global._eclipsePcmActiveDecodes >= 2) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'PCM analyzer concurrency limit reached' }));
      }

      const { extractBoundedPcm, DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_AGGREGATE_INPUT_BYTES } = require('./pcm-extractor');
      const ffmpegBin = typeof resolveBinary === 'function' ? (resolveBinary('ffmpeg') || 'ffmpeg') : 'ffmpeg';
      const ac = new AbortController();
      req.on('close', () => { try { ac.abort(); } catch (_) {} });

      global._eclipsePcmActiveDecodes++;
      return extractBoundedPcm(sourceUrl, {
        ffmpegBin,
        signal: ac.signal,
        maxDurationSec: 20,
        maxInputBytes: DEFAULT_MAX_INPUT_BYTES,
        maxAggregateInputBytes: DEFAULT_MAX_AGGREGATE_INPUT_BYTES,
        timeoutMs: 12000
      }).then((result) => {
        if (res.writableEnded || ac.signal.aborted) return;
        const pcmBuf = Buffer.from(result.samples.buffer, result.samples.byteOffset, result.samples.byteLength);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(pcmBuf.length),
          'X-PCM-Sample-Rate': String(result.sampleRate),
          'X-PCM-Bytes-Read': String(result.bytesRead),
          'X-PCM-Range-Supported': result.rangeSupported ? '1' : '0',
          'X-PCM-Decoder': result.decoder
        });
        res.end(pcmBuf);
      }).catch((err) => {
        if (res.writableEnded) return;
        const status = /Aborted/i.test(err.message) ? 499 : 422;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || 'PCM extraction failed' }));
      }).finally(() => {
        global._eclipsePcmActiveDecodes = Math.max(0, (global._eclipsePcmActiveDecodes || 1) - 1);
      });
    });
  }

  if (parsedUrl.pathname === '/api/audio-proxy' || parsedUrl.pathname === '/proxy') {
    const targetUrl = parsedUrl.query.url || '';
    return handleAudioProxy(req, res, targetUrl);
  }

  if (parsedUrl.pathname === '/api/network-diagnostics' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({
      success: true,
      scheduler: networkScheduler.getStats(),
      diagnostics: networkDiagnostics.getSummary()
    }));
  }

  if (parsedUrl.pathname === '/api/network-diagnostics' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { if (body.length < 4096) body += c; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        if (Number.isFinite(parsed.startupToUiMs)) networkDiagnostics.recordStartupUi(parsed.startupToUiMs);
        if (Number.isFinite(parsed.homeReadyMs)) networkDiagnostics.recordHomeReady(parsed.homeReadyMs);
        if (Number.isFinite(parsed.firstPlayingMs) || Number.isFinite(parsed.firstBufferedMs) || Number.isFinite(parsed.waitingDeltaMs)) {
          networkDiagnostics.recordPlaybackTiming({
            firstPlayingMs: parsed.firstPlayingMs,
            firstBufferedMs: parsed.firstBufferedMs,
            waitingDeltaMs: parsed.waitingDeltaMs
          });
        }
        if (typeof parsed.playbackBuffering === 'boolean') {
          networkScheduler.setPlaybackBuffering(parsed.playbackBuffering);
        }
      } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ success: true }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/network-profile' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { if (body.length < 4096) body += c; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        if (parsed.profile) networkScheduler.setProfile(parsed.profile);
        if (typeof parsed.autoCacheEnabled === 'boolean') networkScheduler.setAutoCacheEnabled(parsed.autoCacheEnabled);
        if (typeof parsed.playbackBuffering === 'boolean') networkScheduler.setPlaybackBuffering(parsed.playbackBuffering);
        if (parsed.bumpGeneration) networkScheduler.bumpGeneration();
      } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ success: true, scheduler: networkScheduler.getStats() }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/save-custom-lyrics' && req.method === 'POST') {
    const title = parsedUrl.query.title || '';
    const artist = parsedUrl.query.artist || '';
    return handleSaveCustomLyrics(req, res, title, artist);
  }

  if (parsedUrl.pathname === '/api/lyrics-words') {
    const title = parsedUrl.query.title || '';
    const artist = parsedUrl.query.artist || '';
    const duration = parseFloat(parsedUrl.query.duration) || 0;
    const wordSource = parsedUrl.query.wordSource || 'auto';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (wordSource === 'auto' || wordSource === 'synclrc') {
      try {
        const sl = await fetchSyncLrc(title, artist, duration);
        if (sl && sl.karaoke) {
          const lines = parseKaraokeToWords(sl.karaoke);
          if (lines && lines.length > 0) {
            res.writeHead(200);
            return res.end(JSON.stringify({ success: true, lines: lines, provider: 'synclrc' }));
          }
        }
      } catch (_) {}
      if (wordSource === 'synclrc') {
        res.writeHead(200);
        return res.end(JSON.stringify({ success: false, lines: [] }));
      }
    }
    if (wordSource === 'auto' || wordSource === 'netease') {
      try {
        const lines = await fetchNetEaseWords(title, artist, duration);
        if (lines && lines.length > 0) {
          res.writeHead(200);
          return res.end(JSON.stringify({ success: true, lines: lines, provider: 'netease' }));
        }
      } catch (_) {}
    }
    res.writeHead(200);
    return res.end(JSON.stringify({ success: false, lines: [] }));
  }

    if (parsedUrl.pathname === '/api/canvas') {
    const videoId = parsedUrl.query.videoId || '';
    const title = parsedUrl.query.title || '';
    const artist = parsedUrl.query.artist || '';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    const result = await fetchCanvasForTrack(title, artist, videoId);
    res.writeHead(200);
    return res.end(JSON.stringify(result));
  }

  if (parsedUrl.pathname === '/api/sponsorblock') {
    const videoId = String(parsedUrl.query.videoId || '').trim();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (!sponsorBlockCore.isValidYouTubeVideoId(videoId)) {
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, segments: [] }));
    }
    const segs = await fetchSponsorBlockSegments(videoId);
    res.writeHead(200);
    return res.end(JSON.stringify({ success: true, segments: segs }));
  }

  if (parsedUrl.pathname === '/api/votes' && req.method === 'GET') {
    const videoId = String(parsedUrl.query.videoId || '').trim();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (!videoId) {
      res.writeHead(400);
      return res.end(JSON.stringify({ success: false, error: 'missing videoId' }));
    }
    try {
      const r = await fetch(`https://returnyoutubedislikeapi.com/votes?videoId=${encodeURIComponent(videoId)}`, {
        signal: AbortSignal.timeout(8000)
      });
      const data = await r.json().catch(() => ({}));
      res.writeHead(r.ok ? 200 : r.status);
      return res.end(JSON.stringify(r.ok ? { success: true, ...data } : { success: false, status: r.status, ...data }));
    } catch (e) {
      res.writeHead(502);
      return res.end(JSON.stringify({ success: false, error: e?.message || 'votes fetch failed' }));
    }
  }

  if (parsedUrl.pathname === '/api/listenbrainz/submit' && req.method === 'POST') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    let body = '';
    req.on('data', chunk => {
      if (res.writableEnded) return;
      body += chunk;
      if (body.length > 1024 * 1024) {
        body = '';
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        res.writeHead(413);
        res.end(JSON.stringify({ success: false, error: 'payload too large' }));
        req.resume();
      }
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch (_) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, error: 'invalid json' }));
      }
      const token = String(parsed.token || '').trim();
      if (!token) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, error: 'missing token' }));
      }
      const listenType = String(parsed.listen_type || 'single');
      const payload = Array.isArray(parsed.payload) ? parsed.payload : (parsed.payload ? [parsed.payload] : []);
      if (!payload.length) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, error: 'missing payload' }));
      }
      try {
        const r = await fetch('https://api.listenbrainz.org/1/submit-listens', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Token ${token}`
          },
          body: JSON.stringify({ listen_type: listenType, payload }),
          signal: AbortSignal.timeout(10000)
        });
        const data = await r.json().catch(() => ({}));
        res.writeHead(r.ok ? 200 : r.status);
        return res.end(JSON.stringify({ success: r.ok, status: r.status, ...data }));
      } catch (e) {
        res.writeHead(502);
        return res.end(JSON.stringify({ success: false, error: e?.message || 'listenbrainz submit failed' }));
      }
    });
    return;
  }

  if (parsedUrl.pathname === '/api/radio') {
    const videoId = parsedUrl.query.videoId || '';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    const result = await fetchRadioTracks(videoId);
    res.writeHead(200);
    return res.end(JSON.stringify(result));
  }

  if (parsedUrl.pathname === '/api/related') {
    const videoId = parsedUrl.query.videoId || '';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    const result = await fetchRelatedContent(videoId);
    res.writeHead(200);
    return res.end(JSON.stringify(result));
  }

    if (parsedUrl.pathname === '/api/romanize' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { if (res.writableEnded) return; body += chunk; if (body.length > 5 * 1024 * 1024) { body = ''; req.removeAllListeners('data'); req.removeAllListeners('end'); res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: false, error: 'payload too large' })); req.resume(); } });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body); } catch (_) {}
      const raw = payload.texts || payload.lines || [];
      const texts = Array.isArray(raw) ? raw.map((t) => (typeof t === 'string' ? t : t == null ? '' : String(t))) : [];
      handleRomanize(req, res, texts).catch((e) => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: e.message }));
      });
    });
    return;
  }

  if (parsedUrl.pathname === '/api/audio-match') {
    const title = parsedUrl.query.title || '';
    const artist = parsedUrl.query.artist || '';
    const duration = parseFloat(parsedUrl.query.duration) || 0;
    const id = parsedUrl.query.id || parsedUrl.query.videoId || '';
    return networkScheduler.schedule({
      priority: Priority.LOW || 3,
      fn: () => handleAudioMatch(req, res, title, artist, duration, id)
    });
  }

  if (parsedUrl.pathname === '/api/lyrics') {
    const title = parsedUrl.query.title || '';
    const artist = parsedUrl.query.artist || '';
    const allowOnline = parsedUrl.query.online !== '0';
    const source = parsedUrl.query.source || 'lrclib';
    const duration = parseFloat(parsedUrl.query.duration) || 0;
    const videoId = parsedUrl.query.videoId || parsedUrl.query.vid || null;
    return networkScheduler.schedule({
      priority: Priority.VISIBLE_ARTWORK_LYRICS,
      fn: () => handleLyrics(req, res, title, artist, allowOnline, source, duration, videoId)
    });
  }

  res.writeHead(404);
  res.end('Not found');
});

function clearProfileScopedCaches() {
  memorySessionCookie = '';
  for (const col of [
    searchCache,
    streamUrlCache,
    streamInfoInflight,
    streamInitialChunkCache,
    scStreamMetaByUrl,
    lyricsCache,
    artistCache,
    vibeCache,
    ytArtistCache,
    scClientCache,
    serverTrendingCacheMap,
    serverCountryChartCache,
    ytMixCache,
    resolvedCache,
    recentlyRecommendedTrackIds,
    recentlyRecommendedKeys,
    pendingCandidateSessions,
    syncRooms
  ]) {
    try {
      if (col && typeof col.clear === 'function') col.clear();
    } catch (_) {}
  }
  try {
    if (artworkCache && typeof artworkCache.clear === 'function') artworkCache.clear();
  } catch (_) {}
  try {
    if (adaptiveRangeCache && typeof adaptiveRangeCache.clear === 'function') adaptiveRangeCache.clear();
  } catch (_) {}
}

async function setActiveProfile(profileId = DEFAULT_ID, options = {}) {
  const nextProfileDir = resolveContainedProfileDir(DATA_DIR, profileId);
  const gen = ++profileSwitchGeneration;
  try {
    if (ytmAuth && typeof ytmAuth.stopRotationTimer === 'function') {
      ytmAuth.stopRotationTimer();
    }
  } catch (_) {}
  clearProfileScopedCaches();
  if (lastfmVault && typeof lastfmVault.clearPendingAuth === 'function') {
    lastfmVault.clearPendingAuth();
  }
  activeProfileId = profileId;
  ytmAuth = new YtmAuthManager(nextProfileDir);
  ytmLibraryService = new YtmLibraryService(ytmAuth);
  YT_PROFILE_CACHE_FILE = path.join(nextProfileDir, 'yt_profile.json');

  if (options.init !== false && server && server.listening) {
    try {
      if (typeof ytmAuth.init === 'function') {
        await ytmAuth.init();
      }
      if (gen !== profileSwitchGeneration) {
        return { profileId: activeProfileId, superseded: true };
      }
      const authStatus = typeof ytmAuth.getAuthStatus === 'function' ? ytmAuth.getAuthStatus() : null;
      if (!authStatus || authStatus.status === 'READY_CONNECTED' || authStatus.status === 'READY_SIGNED_OUT') {
        if (typeof ytmAuth.startRotationTimer === 'function') {
          ytmAuth.startRotationTimer();
        }
      }
    } catch (_) {}
  }
  return { profileId: activeProfileId, profileDataDir: nextProfileDir };
}

function getActiveProfileId() {
  return activeProfileId;
}

function applyStartupProfile(profileId) {
  const nextProfileDir = resolveContainedProfileDir(DATA_DIR, profileId);
  if (profileId === activeProfileId) return;
  try {
    if (ytmAuth && typeof ytmAuth.stopRotationTimer === 'function') {
      ytmAuth.stopRotationTimer();
    }
  } catch (_) {}
  clearProfileScopedCaches();
  activeProfileId = profileId;
  ytmAuth = new YtmAuthManager(nextProfileDir);
  ytmLibraryService = new YtmLibraryService(ytmAuth);
  YT_PROFILE_CACHE_FILE = path.join(nextProfileDir, 'yt_profile.json');
}

function applyStartupOptions(options) {
  if (!options) return;
  if (options.lastfmVault) {
    setLastFmVault(options.lastfmVault);
  }
  if (options.profileId) applyStartupProfile(options.profileId);
  if (options.userDataDir) {
    try {
      require('./mv-mapping-store').configure({ userDataDir: options.userDataDir });
      require('./track-source-store').configure({ userDataDir: options.userDataDir });
    } catch (_) {}
  }
}

function startServer(port = PORT, options = {}) {
  applyStartupOptions(options);
  if (server.listening) {
    const address = server.address();
    const listeningPort = address && typeof address === 'object' ? address.port : port;
    return (async () => {
      try {
        if (typeof ytmAuth.init === 'function') {
          await ytmAuth.init();
        }
      } catch (_) {}
      return listeningPort;
    })();
  }
  return new Promise((resolve, reject) => {
    const finalizeStart = async (p, isFallback) => {
      currentActivePort = p;
      console.log(`devsize internal server running on ${isFallback ? 'fallback port ' : ''}http://127.0.0.1:${p}`);
      try {
        if (typeof ytmAuth.init === 'function') {
          await ytmAuth.init();
        }
        const authStatus = typeof ytmAuth.getAuthStatus === 'function' ? ytmAuth.getAuthStatus() : null;
        if (!authStatus || authStatus.status === 'READY_CONNECTED' || authStatus.status === 'READY_SIGNED_OUT') {
          if (typeof ytmAuth.startRotationTimer === 'function') {
            ytmAuth.startRotationTimer();
          }
        }
      } catch (_) {}
      try {
        const tools = require('./tools');
        if (!resolveBinary('yt-dlp') || !resolveBinary('ffmpeg')) {
          tools.ensureTools().catch(() => {});
        } else {
          tools.updateYtDlpIfManaged().catch(() => {});
        }
      } catch (_) {}
      resolve(p);
    };

    server.listen(port, '0.0.0.0', () => {
      finalizeStart(server.address().port, false);
    }).on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, '0.0.0.0', () => {
          finalizeStart(server.address().port, true);
        });
      } else {
        reject(err);
      }
    });
  });
}

const SAPISID_ALLOWED_DOMAIN_REGEX = /^(?:music\.youtube\.com|\.?youtube\.com)$/i;

function validateBackendSapisidCredential(rawCred) {
  if (!rawCred || typeof rawCred !== 'object') return null;
  const name = String(rawCred.name || '').trim();
  const value = String(rawCred.value || '').trim();
  const dom = String(rawCred.domain || '').trim().toLowerCase();

  // Require path to be an explicitly supplied non-empty string starting with "/"
  if (typeof rawCred.path !== 'string' || !rawCred.path.trim().startsWith('/')) return null;
  const pathVal = rawCred.path.trim();

  const secure = rawCred.secure === true;
  if (!secure) return null;

  const now = Math.floor(Date.now() / 1000);
  let expiry = null;

  // Accept expiry === null only for an actual session cookie
  if (rawCred.expiry === null) {
    expiry = null;
  } else if (typeof rawCred.expiry === 'number' && Number.isFinite(rawCred.expiry) && !isNaN(rawCred.expiry)) {
    const expSec = Math.floor(rawCred.expiry);
    if (expSec <= now) return null;
    expiry = expSec;
  } else {
    // Reject undefined, empty string, invalid strings, NaN, Infinity, negative values
    return null;
  }

  if (name !== 'SAPISID' && name !== '__Secure-1PAPISID' && name !== '__Secure-3PAPISID') return null;
  if (!value) return null;

  const cleanDom = dom.replace(/^\./, '');
  if (!SAPISID_ALLOWED_DOMAIN_REGEX.test(cleanDom)) return null;

  return {
    name,
    value,
    domain: dom,
    path: pathVal,
    secure,
    expiry,
    scope: 'youtube'
  };
}

// In-memory single-use pending candidate sessions for ambiguous account selection
const pendingCandidateSessions = new Map();
const PENDING_SESSION_TTL_MS = 120000; // 2 minutes

function sweepPendingCandidateSessions() {
  const now = Date.now();
  for (const [token, sess] of pendingCandidateSessions.entries()) {
    if (sess.expiresAt < now) {
      pendingCandidateSessions.delete(token);
    }
  }
}

async function handleConfirmCandidate(req, res, deps = {}) {
  const authInstance = deps.ytmAuth || ytmAuth;
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', async () => {
    try {
      sweepPendingCandidateSessions();
      const payload = JSON.parse(body || '{}');
      const { pendingToken, candidateIndex } = payload;

      if (!pendingToken || typeof pendingToken !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Missing or invalid pendingToken' }));
      }

      const session = pendingCandidateSessions.get(pendingToken);
      if (!session || session.expiresAt < Date.now()) {
        pendingCandidateSessions.delete(pendingToken);
        res.writeHead(410, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, code: 'SESSION_EXPIRED', error: 'Pending selection session expired or not found' }));
      }

      // Single-use: delete immediately to prevent replay
      pendingCandidateSessions.delete(pendingToken);

      const idx = Number(candidateIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= session.candidates.length) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'Invalid candidate index' }));
      }

      const chosenCandidate = session.candidates[idx];
      const account = await authInstance.addAccountFromCookie(session.cookie, {
        sapisidCredential: session.sapisidCredential,
        selectedCandidate: chosenCandidate
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, account }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: e.message }));
    }
  });
}

async function handleInterceptCookie(req, res, deps = {}) {
  const authInstance = deps.ytmAuth || ytmAuth;
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', async () => {
    try {
      const payload = JSON.parse(body || '{}');
      const cookie = payload.cookie || '';
      const rawCred = payload.sapisidCredential || null;

      let validatedCred = null;
      if (rawCred !== null) {
        validatedCred = validateBackendSapisidCredential(rawCred);
        if (!validatedCred) {
          const err = new Error('Invalid or expired SAPISID credential payload');
          err.code = 'INVALID_CREDENTIAL';
          err.status = 400;
          throw err;
        }
      }

      const account = await authInstance.authenticateWithCookie(cookie, { sapisidCredential: validatedCred });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, account }));
    } catch (e) {
      let statusCode = 502;
      let pendingToken = undefined;

      if (e.code === 'MISSING_COOKIE' || e.code === 'MISSING_SAPISID' || e.code === 'INVALID_CREDENTIAL') {
        statusCode = 400;
      } else if (e.code === 'SECURE_STORAGE_UNAVAILABLE' || e.code === 'MASTER_KEY_RECOVERY_REQUIRED') {
        statusCode = 503;
      } else if (e.upstreamStatus === 401 || e.status === 401) {
        statusCode = 401;
      } else if (e.upstreamStatus === 403 || e.status === 403) {
        statusCode = 403;
      } else if (e.code === 'AMBIGUOUS_ACCOUNT_SELECTION' || e.status === 409) {
        statusCode = 409;
        // Generate cryptographically secure 32-byte single-use token
        sweepPendingCandidateSessions();
        pendingToken = crypto.randomBytes(32).toString('hex');
        try {
          const payload = JSON.parse(body || '{}');
          pendingCandidateSessions.set(pendingToken, {
            cookie: payload.cookie || '',
            sapisidCredential: payload.sapisidCredential || null,
            candidates: Array.isArray(e.candidates) ? e.candidates : [],
            createdAt: Date.now(),
            expiresAt: Date.now() + PENDING_SESSION_TTL_MS
          });
        } catch (_) {}
      } else {
        statusCode = 502;
      }

      const errorCode = e.code || 'UNKNOWN_ERROR';
      const errorStage = e.stage || 'verification';
      const safeMessage = String(e.message || 'Authentication failed')
        .replace(/(?:SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|SID|SSID|LOGIN_INFO)=[^;\s&]+/gi, '$1=[REDACTED]');
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: false,
        code: errorCode,
        stage: errorStage,
        pendingToken,
        candidates: e.candidates || undefined,
        upstreamStatus: e.upstreamStatus || undefined,
        upstreamDiagnostic: e.upstreamDiagnostic || undefined,
        diagnosticReadError: e.diagnosticReadError || undefined,
        requestFingerprint: e.requestFingerprint || undefined,
        error: safeMessage,
        fallbackError: e.fallbackError || undefined
      }));
    }
  });
}

  
function isSafeCanonicalTrackId(trackId) {
  if (typeof trackId !== 'string') return false;
  if (trackId.length < 1 || trackId.length > 128) return false;
  if (trackId !== trackId.trim()) return false;
  if (/[\x00-\x1f\x7f/\\:?#]/.test(trackId)) return false;
  if (trackId === '.' || trackId.includes('..')) return false;
  return true;
}

async function resolveContainedRegularFile(candidatePath, rootDir) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) {
    return null;
  }
  try {
    const rootResolved = path.resolve(rootDir);
    const candidateResolved = path.resolve(candidatePath);
    const rootReal = await fs.promises.realpath(rootResolved);
    // Reject symlinks on the original un-dereferenced path before calling realpathSync/realpath
    const lst = await fs.promises.lstat(candidateResolved);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;

    // Also reject symlinked intermediate directories inside rootDir
    const relFromRoot = path.relative(rootResolved, candidateResolved);
    if (relFromRoot && relFromRoot !== '..' && !relFromRoot.startsWith('..' + path.sep) && !path.isAbsolute(relFromRoot)) {
      let cur = rootResolved;
      for (const seg of relFromRoot.split(path.sep)) {
        cur = path.join(cur, seg);
        const segLst = await fs.promises.lstat(cur);
        if (segLst.isSymbolicLink()) return null;
      }
    }

    const targetReal = await fs.promises.realpath(candidateResolved);
    const rel = path.relative(rootReal, targetReal);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      return null;
    }
    const stat = await fs.promises.stat(targetReal);
    if (!stat.isFile()) return null;
    return targetReal;
  } catch (_) {
    return null;
  }
}

async function findExactDownloadedFile(title, artist, trackId = '') {
  if (!downloadsIndex || Date.now() - downloadsIndexBuiltAt > DOWNLOADS_INDEX_TTL) {
    await buildDownloadsIndex();
  }
  if (!downloadsIndex || downloadsIndex.size === 0) return null;

  const safeId = typeof trackId === 'string' && isSafeCanonicalTrackId(trackId)
    ? sanitizeFilename(trackId).toLowerCase()
    : '';
  if (safeId) {
    const byExactId = downloadsIndex.get(safeId);
    if (byExactId) return byExactId;
    const idSuffix = ` [${safeId}]`;
    for (const [k, v] of downloadsIndex.entries()) {
      if (k.endsWith(idSuffix)) return v;
    }
  }

  const normArtist = sanitizeFilename(artist || '').toLowerCase();
  const normTitle = sanitizeFilename(title || '').toLowerCase();
  if (normArtist && normTitle) {
    const exactPair = downloadsIndex.get(`${normArtist} - ${normTitle}`);
    if (exactPair) return exactPair;
  }
  if (normTitle) {
    const unknownPair = downloadsIndex.get(`${sanitizeFilename('unknown artist').toLowerCase()} - ${normTitle}`);
    if (unknownPair) return unknownPair;
  }
  return null;
}

async function getLibraryItemPath(trackId) {
  if (!isSafeCanonicalTrackId(trackId)) return null;
  if (!Object.prototype.hasOwnProperty.call(libraryIndex, trackId)) return null;
  const item = libraryIndex[trackId];
  if (!item || typeof item.file !== 'string' || !item.file.trim() || item.file.includes('\0')) return null;
  if (path.isAbsolute(item.file)) return null;
  try {
    const rootReal = await fs.promises.realpath(LIBRARY_DIR);
    const candidate = path.resolve(rootReal, item.file);
    return await resolveContainedRegularFile(candidate, rootReal);
  } catch (_) {
    return null;
  }
}

async function findDownloadedFileById(trackId) {
  if (!isSafeCanonicalTrackId(trackId)) return null;
  const cleanId = cleanTrackId(trackId);
  const meta = (Object.prototype.hasOwnProperty.call(trackMetadataIndex, cleanId) && trackMetadataIndex[cleanId])
    || (Object.prototype.hasOwnProperty.call(libraryIndex, trackId) && libraryIndex[trackId])
    || null;
  const filename = await findExactDownloadedFile(meta && meta.title, meta && meta.artist, trackId);
  if (!filename || typeof filename !== 'string' || filename.includes('\0') || path.basename(filename) !== filename) {
    return null;
  }
  const dir = getDownloadsDir();
  return await resolveContainedRegularFile(path.join(dir, filename), dir);
}

async function resolveAndDownloadTrack(trackId, options = {}) {
  if (!isSafeCanonicalTrackId(trackId)) return null;
  const signal = options && options.signal ? options.signal : null;
  const maxInputBytes = Number.isFinite(options.maxInputBytes) && options.maxInputBytes > 0
    ? options.maxInputBytes
    : 300 * 1024 * 1024;
  const throwIfAborted = () => {
    if (signal && signal.aborted) {
      const err = new Error('Track download aborted');
      err.code = 'ABORTED';
      throw err;
    }
  };
  throwIfAborted();

  const cachedDirect = await findCachedFile(trackId);
  if (cachedDirect) {
    const contained = await resolveContainedRegularFile(cachedDirect, CACHE_DIR);
    if (contained) return contained;
  }

  const cleanId = cleanTrackId(trackId);
  const meta = Object.prototype.hasOwnProperty.call(trackMetadataIndex, cleanId)
    ? trackMetadataIndex[cleanId]
    : null;
  if (meta && (meta.title || meta.artist)) {
    const cachedByMeta = findCachedFileByMeta(meta.title, meta.artist);
    if (cachedByMeta) {
      const contained = await resolveContainedRegularFile(cachedByMeta, CACHE_DIR);
      if (contained) return contained;
    }
  }

  const extractCanonicalVideoId = (val) => {
    if (typeof val !== 'string') return null;
    if (/^[a-zA-Z0-9_-]{11}$/.test(val)) return val;
    const prefixed = /^(?:yt|ytm)[_-]([a-zA-Z0-9_-]{11})$/.exec(val);
    return prefixed ? prefixed[1] : null;
  };
  const videoId = extractCanonicalVideoId(trackId) || (meta ? extractCanonicalVideoId(meta.id) : null);
  if (!videoId) return null;

  throwIfAborted();
  let streamUrl = null;
  try {
    streamUrl = await fetchDirectYoutubeStreamServer(videoId, 'high', { signal });
  } catch (_) {
    streamUrl = null;
  }
  throwIfAborted();

  if (typeof streamUrl === 'string' && streamUrl && !streamUrl.includes('.m3u8')) {
    let parsed = null;
    try { parsed = new URL(streamUrl); } catch (_) { parsed = null; }
    if (parsed && parsed.protocol === 'https:') {
      const ext = (streamUrl.includes('mime=audio%2Fwebm') || streamUrl.includes('mime=audio/webm')) ? '.webm'
        : (streamUrl.includes('mime=audio%2Fopus') || streamUrl.includes('mime=audio/opus')) ? '.opus'
        : (streamUrl.includes('.mp3') ? '.mp3' : '.m4a');
      const finalPath = path.join(CACHE_DIR, `${cleanId}${ext}`);
      const tempPath = path.join(CACHE_DIR, `${cleanId}.temp.${process.pid}.${crypto.randomBytes(4).toString('hex')}${ext}`);
      const controller = new AbortController();
      const onCallerAbort = () => controller.abort();
      const timer = setTimeout(() => controller.abort(), 60000);
      if (signal) signal.addEventListener('abort', onCallerAbort, { once: true });
      let fh = null;
      let bytesWritten = 0;
      try {
        const headers = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        };
        if (parsed.hostname.endsWith('googlevideo.com')) {
          headers['User-Agent'] = googleVideoUserAgent(parsed);
          headers['Range'] = 'bytes=0-';
        }
        const resp = await fetch(streamUrl, { headers, signal: controller.signal });
        if (resp.ok && resp.body) {
          const contentLen = Number(resp.headers.get('content-length') || 0);
          if (Number.isFinite(contentLen) && contentLen > maxInputBytes) {
            try { await resp.body.cancel(); } catch (_) {}
            controller.abort();
            const err = new Error('Remote audio exceeds max allowed input size');
            err.code = 'INPUT_TOO_LARGE';
            throw err;
          }
          await fs.promises.mkdir(CACHE_DIR, { recursive: true });
          fh = await fs.promises.open(tempPath, 'w');
          const reader = resp.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            bytesWritten += value.byteLength;
            if (bytesWritten > maxInputBytes) {
              try { await reader.cancel(); } catch (_) {}
              const err = new Error('Remote audio exceeds max allowed input size');
              err.code = 'INPUT_TOO_LARGE';
              throw err;
            }
            await fh.write(value);
          }
          await fh.close();
          fh = null;
          if (bytesWritten > 16000) {
            await fs.promises.rename(tempPath, finalPath);
            saveTrackMetadata(cleanId, {
              ...(meta || {}),
              id: cleanId,
              platform: (meta && meta.platform) || 'youtube',
              fileSize: bytesWritten
            });
            return await resolveContainedRegularFile(finalPath, CACHE_DIR);
          }
        }
      } catch (err) {
        if (err && err.code === 'INPUT_TOO_LARGE') throw err;
        if (signal && signal.aborted) throwIfAborted();
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onCallerAbort);
        if (fh) { try { await fh.close(); } catch (_) {} }
        try {
          if (fs.existsSync(tempPath)) await fs.promises.unlink(tempPath);
        } catch (_) {}
      }
    }
  }

  throwIfAborted();
  await downloadTrackToDisk(
    `https://www.youtube.com/watch?v=${videoId}`,
    cleanId,
    'youtube',
    {
      ...(meta || {}),
      explicitOptIn: true,
      strictStem: true,
      allowInsecureTls: false,
      signal,
      maxInputBytes,
    }
  );
  throwIfAborted();
  const fallbackCached = await findCachedFile(cleanId);
  if (!fallbackCached) {
    const err = new Error('Track download completed without a cached audio file');
    err.code = 'SOURCE_NOT_FOUND';
    throw err;
  }
  return await resolveContainedRegularFile(fallbackCached, CACHE_DIR);
}

function stopServer() { ytmAuth.stopRotationTimer(); return new Promise((resolve) => { if (!server || !server.listening) return resolve(); server.close(() => resolve()); }); }

module.exports = { stopServer, setActiveProfile, getActiveProfileId, setLastFmVault, matchAndResolveTrack, handleLyrics, handleAudioProxy, startServer, PORT, getServerToken, streamUrlCache, fetchLyricsDirect, fetchLrcLib, fetchYoutubeLyrics, fetchGeniusLyrics, fetchLyricsOnDemand, fetchNetEaseWords, fetchSyncLrc, parseKaraokeToWords, fetchKugouLyrics, fetchMusixmatchLyrics, fetchNeteaseLyrics, fetchZingMp3Lyrics, fetchSoundCloudSearch, ytmusicSearch, parseYrc, cleanSearchResults, handleInterceptCookie, handleConfirmCandidate, validateBackendSapisidCredential, pendingCandidateSessions, networkScheduler, networkDiagnostics, adaptiveRangeCache, artworkCache, sponsorBlockCache, fetchSponsorBlockSegments, computeSponsorBlockHashPrefix, verifyStreamPlayable, fetchDirectYoutubeStreamServer, fetchCanvasForTrack, handlePlaylistImport, handleStreamInfo, fetchYoutubePlaylistDirect, resolveScTranscodingServer, refreshSoundCloudClientId, fetchDirectSoundCloudStreamServer, scStreamMetaByUrl, findCachedFile, findCachedFileByMeta, findDownloadedFile, findDownloadedFileById, getDownloadsDir, getLibraryItemPath, downloadTrackToDisk, cacheResolvedStreamToDisk, resolveAndDownloadTrack };

if (require.main === module) {
  startServer();
}
