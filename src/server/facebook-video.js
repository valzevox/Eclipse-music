// d:\Eclipse\eclipse-pc\src\server\facebook-video.js
'use strict';

const net = require('net');

const ALLOWED_FB_PAGE_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
  'mbasic.facebook.com',
  'fb.watch',
]);

const ALLOWED_FB_CDN_SUFFIXES = [
  '.fbcdn.net',
  '.facebook.com',
  '.fbsbx.com',
];

function isPrivateOrLocalHost(hostname) {
  if (!hostname) return true;
  const lower = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    return false;
  }
  if (ipType === 6) {
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    return false;
  }
  return false;
}

function isAllowedFacebookPageUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return null;
  if (!ALLOWED_FB_PAGE_HOSTS.has(host)) return null;
  return parsed;
}

function isAllowedFacebookCdnUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return false;
  return ALLOWED_FB_CDN_SUFFIXES.some(suffix => host === suffix.slice(1) || host.endsWith(suffix));
}

function extractFacebookVideoId(rawUrl) {
  const parsed = isAllowedFacebookPageUrl(rawUrl);
  if (!parsed) return null;

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || '';

  if (host === 'fb.watch') {
    const seg = path.replace(/^\/+|\/+$/g, '').split('/')[0];
    return seg && /^[A-Za-z0-9_-]{4,}$/.test(seg) ? seg : null;
  }

  const vParam = parsed.searchParams.get('v');
  if (vParam && /^\d{5,}$/.test(vParam)) {
    return vParam;
  }

  const patterns = [
    /\/reel\/(\d{5,})/i,
    /\/videos\/(?:[^/]+\/)?(\d{5,})/i,
    /\/watch\/?\?v=(\d{5,})/i,
    /\/share\/[rv]\/([A-Za-z0-9_-]{4,})/i,
  ];
  for (const re of patterns) {
    const m = (path + parsed.search).match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

function isFacebookStreamExpired(streamUrl, nowSec = Math.floor(Date.now() / 1000)) {
  if (!streamUrl) return true;
  let parsed;
  try {
    parsed = new URL(String(streamUrl));
  } catch (_) {
    return true;
  }
  const oe = parsed.searchParams.get('oe');
  if (!oe) return false;
  const expSec = parseInt(oe, 16);
  if (!Number.isFinite(expSec)) return false;
  return expSec <= nowSec + 60;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/\\u0025/g, '%')
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractMediaFromHtml(html) {
  const text = String(html || '');
  const candidates = [];
  const patterns = [
    /"playable_url_quality_hd"\s*:\s*"([^"]+)"/g,
    /"playable_url"\s*:\s*"([^"]+)"/g,
    /"browser_native_hd_url"\s*:\s*"([^"]+)"/g,
    /"browser_native_sd_url"\s*:\s*"([^"]+)"/g,
    /<meta\s+property=["']og:video(?::url)?["']\s+content=["']([^"']+)["']/gi,
  ];

  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const url = decodeHtmlEntities(m[1]);
      if (isAllowedFacebookCdnUrl(url)) {
        candidates.push(url);
      }
    }
  }

  const titleMatch = text.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i)
    || text.match(/<title>([^<]+)<\/title>/i);
  const thumbMatch = text.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);

  const thumbnail = thumbMatch ? decodeHtmlEntities(thumbMatch[1]) : '';
  return {
    streamUrl: candidates[0] || '',
    title: titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s*\|\s*Facebook\s*$/i, '').trim() : 'Facebook Video',
    thumbnail: isAllowedFacebookCdnUrl(thumbnail) ? thumbnail : '',
  };
}

async function extractFacebookAudio(rawUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch_unavailable');
  }

  const parsed = isAllowedFacebookPageUrl(rawUrl);
  if (!parsed) {
    const err = new Error('invalid_facebook_url');
    err.code = 'invalid_facebook_url';
    throw err;
  }

  const videoId = extractFacebookVideoId(parsed.toString());
  if (!videoId) {
    const err = new Error('facebook_video_id_not_found');
    err.code = 'facebook_video_id_not_found';
    throw err;
  }

  const resp = await fetchImpl(parsed.toString(), {
    method: 'GET',
    redirect: 'manual',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (resp.status >= 300 && resp.status < 400) {
    const loc = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('location') : '';
    if (!loc || !isAllowedFacebookPageUrl(loc)) {
      const err = new Error('foreign_or_invalid_redirect');
      err.code = 'foreign_or_invalid_redirect';
      throw err;
    }
  }

  if (!resp.ok && resp.status >= 400) {
    const err = new Error(`facebook_http_${resp.status}`);
    err.code = 'facebook_fetch_failed';
    throw err;
  }

  const html = await resp.text();
  const extracted = extractMediaFromHtml(html);
  if (!extracted.streamUrl || !isAllowedFacebookCdnUrl(extracted.streamUrl)) {
    const err = new Error('facebook_audio_unavailable');
    err.code = 'audio_unavailable';
    throw err;
  }

  return {
    id: `fb_${videoId}`,
    videoId,
    platform: 'facebook',
    title: extracted.title || `Facebook Video ${videoId}`,
    artist: 'Facebook',
    thumbnail: extracted.thumbnail,
    streamUrl: extracted.streamUrl,
    sourceUrl: parsed.toString(),
    duration: 0,
  };
}

async function refreshFacebookTrack(track, opts = {}) {
  if (!track || !track.sourceUrl) {
    throw new Error('missing_source_url');
  }
  return extractFacebookAudio(track.sourceUrl, opts);
}

module.exports = {
  isAllowedFacebookPageUrl,
  isAllowedFacebookCdnUrl,
  extractFacebookVideoId,
  isFacebookStreamExpired,
  extractFacebookAudio,
  refreshFacebookTrack,
};
