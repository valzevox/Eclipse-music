// d:\Eclipse\eclipse-pc\src\server\tiktok-video.js
'use strict';

const net = require('net');

const ALLOWED_TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
]);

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

function isAllowedTikTokUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return null;
  if (!ALLOWED_TIKTOK_HOSTS.has(host)) return null;
  return parsed;
}

function extractTikTokVideoId(rawUrl) {
  const parsed = isAllowedTikTokUrl(rawUrl);
  if (!parsed) return null;
  const path = parsed.pathname || '';
  const m = path.match(/\/video\/(\d+)/i) || path.match(/\/t\/([A-Za-z0-9]+)/i);
  if (m && m[1]) return m[1];
  const seg = path.replace(/^\/+|\/+$/g, '').split('/')[0];
  return seg && /^[A-Za-z0-9_-]{4,}$/.test(seg) ? seg : null;
}

async function resolveTikTokRedirects(rawUrl, fetchImpl, maxRedirects = 5) {
  let current = isAllowedTikTokUrl(rawUrl);
  if (!current) {
    const err = new Error('invalid_tiktok_url');
    err.code = 'invalid_tiktok_url';
    throw err;
  }

  const host = current.hostname.toLowerCase();
  if (host !== 'vm.tiktok.com' && host !== 'vt.tiktok.com') {
    return current.toString();
  }

  for (let i = 0; i < maxRedirects; i++) {
    const resp = await fetchImpl(current.toString(), {
      method: 'HEAD',
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('location') : '';
      const nextUrl = isAllowedTikTokUrl(loc);
      if (!nextUrl) {
        const err = new Error('unsafe_tiktok_redirect');
        err.code = 'unsafe_tiktok_redirect';
        throw err;
      }
      current = nextUrl;
      const nextHost = current.hostname.toLowerCase();
      if (nextHost !== 'vm.tiktok.com' && nextHost !== 'vt.tiktok.com') {
        return current.toString();
      }
      continue;
    }
    return current.toString();
  }

  const err = new Error('too_many_redirects');
  err.code = 'too_many_redirects';
  throw err;
}

function isValidHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return (u.protocol === 'https:' || u.protocol === 'http:') && !isPrivateOrLocalHost(u.hostname);
  } catch (_) {
    return false;
  }
}

async function fetchFromTikWm(resolvedUrl, fetchImpl) {
  const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(resolvedUrl)}`;
  const resp = await fetchImpl(apiUrl, {
    method: 'GET',
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'Eclipse/1.0',
    },
  });
  if (!resp.ok) {
    const err = new Error(`tikwm_http_${resp.status}`);
    err.code = 'provider_error';
    throw err;
  }
  const json = await resp.json();
  if (!json || json.code !== 0 || !json.data) {
    const err = new Error((json && json.msg) || 'tikwm_empty_data');
    err.code = 'provider_error';
    throw err;
  }
  return json.data;
}

async function extractTikTokAudio(rawUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function' && typeof opts.providerImpl !== 'function') {
    throw new Error('fetch_unavailable');
  }

  const resolvedUrl = typeof fetchImpl === 'function'
    ? await resolveTikTokRedirects(rawUrl, fetchImpl)
    : (() => {
        const parsed = isAllowedTikTokUrl(rawUrl);
        if (!parsed) {
          const err = new Error('invalid_tiktok_url');
          err.code = 'invalid_tiktok_url';
          throw err;
        }
        return parsed.toString();
      })();

  const data = typeof opts.providerImpl === 'function'
    ? await opts.providerImpl(resolvedUrl)
    : await fetchFromTikWm(resolvedUrl, fetchImpl);

  const musicUrl = isValidHttpUrl(data && data.music)
    ? data.music
    : (isValidHttpUrl(data && data.music_info && data.music_info.play) ? data.music_info.play : '');

  if (!musicUrl) {
    const err = new Error('audio_unavailable');
    err.code = 'audio_unavailable';
    throw err;
  }

  const rawId = (data && data.id) || extractTikTokVideoId(resolvedUrl) || 'unknown';
  const cleanId = String(rawId).replace(/[^A-Za-z0-9_-]/g, '');
  const title = (data && data.music_info && data.music_info.title)
    || (data && data.title)
    || `TikTok Audio ${cleanId}`;
  const artist = (data && data.music_info && data.music_info.author)
    || (data && data.author && (data.author.nickname || data.author.unique_id))
    || 'TikTok';
  const thumbnail = isValidHttpUrl(data && data.cover)
    ? data.cover
    : (isValidHttpUrl(data && data.music_info && data.music_info.cover) ? data.music_info.cover : '');
  const duration = Number((data && data.music_info && data.music_info.duration) || (data && data.duration) || 0) || 0;

  return {
    id: `tt_${cleanId}`,
    videoId: cleanId,
    platform: 'tiktok',
    title: String(title).trim(),
    artist: String(artist).trim(),
    thumbnail,
    streamUrl: musicUrl,
    sourceUrl: resolvedUrl,
    duration,
  };
}

module.exports = {
  isAllowedTikTokUrl,
  extractTikTokVideoId,
  resolveTikTokRedirects,
  extractTikTokAudio,
};
