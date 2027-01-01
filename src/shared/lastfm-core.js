// src/shared/lastfm-core.js
// JavaScript (UMD) / src/shared/lastfm-core.js / Node.js & Browser Renderer / Eclipse PC
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.EclipseLastFmCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  const MIN_LENGTH = 30;
  const MAX_WAIT = 240;
  const NOW_PLAYING_AFTER = 1;
  const MAX_TICK_GAP = 2.5;
  const MAX_SCROBBLE_AGE_SEC = 14 * 24 * 3600;
  const FUTURE_SKEW_SEC = 300;
  const POLL_TIMEOUT_MS = 10 * 60 * 1000;
  const POLL_INTERVAL_MS = 2500;
  const RETRYABLE_ERROR_CODES = new Set([-1, 11, 16, 29]);

  function utf8Bytes(str) {
    const s = String(str == null ? '' : str);
    const out = [];
    for (let i = 0; i < s.length; i += 1) {
      let code = s.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
          i += 1;
          out.push(
            0xf0 | (code >> 18),
            0x80 | ((code >> 12) & 0x3f),
            0x80 | ((code >> 6) & 0x3f),
            0x80 | (code & 0x3f)
          );
        } else {
          out.push(0xef, 0xbf, 0xbd);
        }
      } else if (code >= 0xd800 && code <= 0xdfff) {
        out.push(0xef, 0xbf, 0xbd);
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return out;
  }

  function add32(a, b) {
    return (a + b) | 0;
  }

  function rol32(x, c) {
    return (x << c) | (x >>> (32 - c));
  }

  function cmn(q, a, b, x, s, t) {
    return add32(rol32(add32(add32(a, q), add32(x, t)), s), b);
  }

  function md5ff(a, b, c, d, x, s, t) {
    return cmn((b & c) | ((~b) & d), a, b, x, s, t);
  }

  function md5gg(a, b, c, d, x, s, t) {
    return cmn((b & d) | (c & (~d)), a, b, x, s, t);
  }

  function md5hh(a, b, c, d, x, s, t) {
    return cmn(b ^ c ^ d, a, b, x, s, t);
  }

  function md5ii(a, b, c, d, x, s, t) {
    return cmn(c ^ (b | (~d)), a, b, x, s, t);
  }

  function hex32LE(n) {
    let hex = '';
    for (let i = 0; i < 4; i += 1) {
      const byte = (n >>> (i * 8)) & 0xff;
      hex += byte.toString(16).padStart(2, '0');
    }
    return hex;
  }

  // Pure JS RFC 1321 MD5 over UTF-8 bytes so UMD core has zero Node/DOM dependencies.
  function md5(input) {
    const bytes = utf8Bytes(input);
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLen);
    for (let i = 0; i < bytes.length; i += 1) buf[i] = bytes[i];
    buf[bytes.length] = 0x80;

    const lowBits = bitLen >>> 0;
    const highBits = Math.floor(bitLen / 0x100000000) >>> 0;
    const dv = new DataView(buf.buffer);
    dv.setUint32(paddedLen - 8, lowBits, true);
    dv.setUint32(paddedLen - 4, highBits, true);

    let a = 0x67452301;
    let b = 0xefcdab89;
    let c = 0x98badcfe;
    let d = 0x10325476;
    const x = new Int32Array(16);

    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i += 1) {
        x[i] = dv.getInt32(off + i * 4, true);
      }
      const oa = a;
      const ob = b;
      const oc = c;
      const od = d;

      a = md5ff(a, b, c, d, x[0], 7, -680876936);
      d = md5ff(d, a, b, c, x[1], 12, -389564586);
      c = md5ff(c, d, a, b, x[2], 17, 606105819);
      b = md5ff(b, c, d, a, x[3], 22, -1044525330);
      a = md5ff(a, b, c, d, x[4], 7, -176418897);
      d = md5ff(d, a, b, c, x[5], 12, 1200080426);
      c = md5ff(c, d, a, b, x[6], 17, -1473231341);
      b = md5ff(b, c, d, a, x[7], 22, -45705983);
      a = md5ff(a, b, c, d, x[8], 7, 1770035416);
      d = md5ff(d, a, b, c, x[9], 12, -1958414417);
      c = md5ff(c, d, a, b, x[10], 17, -42063);
      b = md5ff(b, c, d, a, x[11], 22, -1990404162);
      a = md5ff(a, b, c, d, x[12], 7, 1804603682);
      d = md5ff(d, a, b, c, x[13], 12, -40341101);
      c = md5ff(c, d, a, b, x[14], 17, -1502002290);
      b = md5ff(b, c, d, a, x[15], 22, 1236535329);

      a = md5gg(a, b, c, d, x[1], 5, -165796510);
      d = md5gg(d, a, b, c, x[6], 9, -1069501632);
      c = md5gg(c, d, a, b, x[11], 14, 643717713);
      b = md5gg(b, c, d, a, x[0], 20, -373897302);
      a = md5gg(a, b, c, d, x[5], 5, -701558691);
      d = md5gg(d, a, b, c, x[10], 9, 38016083);
      c = md5gg(c, d, a, b, x[15], 14, -660478335);
      b = md5gg(b, c, d, a, x[4], 20, -405537848);
      a = md5gg(a, b, c, d, x[9], 5, 568446438);
      d = md5gg(d, a, b, c, x[14], 9, -1019803690);
      c = md5gg(c, d, a, b, x[3], 14, -187363961);
      b = md5gg(b, c, d, a, x[8], 20, 1163531501);
      a = md5gg(a, b, c, d, x[13], 5, -1444681467);
      d = md5gg(d, a, b, c, x[2], 9, -51403784);
      c = md5gg(c, d, a, b, x[7], 14, 1735328473);
      b = md5gg(b, c, d, a, x[12], 20, -1926607734);

      a = md5hh(a, b, c, d, x[5], 4, -378558);
      d = md5hh(d, a, b, c, x[8], 11, -2022574463);
      c = md5hh(c, d, a, b, x[11], 16, 1839030562);
      b = md5hh(b, c, d, a, x[14], 23, -35309556);
      a = md5hh(a, b, c, d, x[1], 4, -1530992060);
      d = md5hh(d, a, b, c, x[4], 11, 1272893353);
      c = md5hh(c, d, a, b, x[7], 16, -155497632);
      b = md5hh(b, c, d, a, x[10], 23, -1094730640);
      a = md5hh(a, b, c, d, x[13], 4, 681279174);
      d = md5hh(d, a, b, c, x[0], 11, -358537222);
      c = md5hh(c, d, a, b, x[3], 16, -722521979);
      b = md5hh(b, c, d, a, x[6], 23, 76029189);
      a = md5hh(a, b, c, d, x[9], 4, -640364487);
      d = md5hh(d, a, b, c, x[12], 11, -421815835);
      c = md5hh(c, d, a, b, x[15], 16, 530742520);
      b = md5hh(b, c, d, a, x[2], 23, -995338651);

      a = md5ii(a, b, c, d, x[0], 6, -198630844);
      d = md5ii(d, a, b, c, x[7], 10, 1126891415);
      c = md5ii(c, d, a, b, x[14], 15, -1416354905);
      b = md5ii(b, c, d, a, x[5], 21, -57434055);
      a = md5ii(a, b, c, d, x[12], 6, 1700485571);
      d = md5ii(d, a, b, c, x[3], 10, -1894986606);
      c = md5ii(c, d, a, b, x[10], 15, -1051523);
      b = md5ii(b, c, d, a, x[1], 21, -2054922799);
      a = md5ii(a, b, c, d, x[8], 6, 1873313359);
      d = md5ii(d, a, b, c, x[15], 10, -30611744);
      c = md5ii(c, d, a, b, x[6], 15, -1560198380);
      b = md5ii(b, c, d, a, x[13], 21, 1309151649);
      a = md5ii(a, b, c, d, x[4], 6, -145523070);
      d = md5ii(d, a, b, c, x[11], 10, -1120210379);
      c = md5ii(c, d, a, b, x[2], 15, 718787259);
      b = md5ii(b, c, d, a, x[9], 21, -343485551);

      a = add32(a, oa);
      b = add32(b, ob);
      c = add32(c, oc);
      d = add32(d, od);
    }

    return hex32LE(a) + hex32LE(b) + hex32LE(c) + hex32LE(d);
  }

  function buildApiSig(params, secret, md5Fn) {
    if (!params || typeof params !== 'object') {
      throw new TypeError('params must be an object');
    }
    const keys = Object.keys(params)
      .filter((k) => k !== 'format' && k !== 'callback' && k !== 'api_sig' && params[k] !== undefined && params[k] !== null)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let payload = '';
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      payload += k + String(params[k]);
    }
    payload += String(secret == null ? '' : secret);
    const hasher = typeof md5Fn === 'function' ? md5Fn : md5;
    return hasher(payload);
  }

  function clampScrobbleTimestamp(timestampSec, nowSec) {
    const now = Number.isFinite(Number(nowSec)) ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);
    const raw = Number(timestampSec);
    if (!Number.isFinite(raw) || raw <= 0) return now;
    const ts = Math.floor(raw);
    const minTs = now - MAX_SCROBBLE_AGE_SEC;
    const maxTs = now + FUTURE_SKEW_SEC;
    if (ts < minTs) return minTs;
    if (ts > maxTs) return maxTs;
    return ts;
  }

  function classifyLastFmResponse(response) {
    if (!response || typeof response !== 'object') {
      return {
        ok: false,
        status: 'retryable',
        errorCode: -1,
        ignoredCode: 0,
        retryable: true,
        reauthRequired: false,
        ignored: false,
        message: 'Empty or invalid Last.fm response'
      };
    }

    if (response.error !== undefined && response.error !== null && Number(response.error) !== 0) {
      const code = Number(response.error);
      const message = String(response.message || 'Last.fm API error').trim();
      if (code === 9) {
        return {
          ok: false,
          status: 'reauth',
          errorCode: 9,
          ignoredCode: 0,
          retryable: false,
          reauthRequired: true,
          ignored: false,
          message: message || 'Invalid session key'
        };
      }
      if (RETRYABLE_ERROR_CODES.has(code)) {
        return {
          ok: false,
          status: 'retryable',
          errorCode: code,
          ignoredCode: 0,
          retryable: true,
          reauthRequired: false,
          ignored: false,
          message: message || 'Temporary Last.fm service error'
        };
      }
      return {
        ok: false,
        status: 'error',
        errorCode: Number.isFinite(code) ? code : -1,
        ignoredCode: 0,
        retryable: false,
        reauthRequired: false,
        ignored: false,
        message: message || 'Last.fm request rejected'
      };
    }

    if (response.scrobbles && typeof response.scrobbles === 'object') {
      const rawItem = response.scrobbles.scrobble;
      const item = Array.isArray(rawItem) ? rawItem[0] : rawItem;
      const ignoredCode = Number(item && item.ignoredMessage ? item.ignoredMessage.code : 0);
      if (Number.isFinite(ignoredCode) && ignoredCode !== 0) {
        const msg = String((item && item.ignoredMessage && item.ignoredMessage['#text']) || 'Scrobble ignored by Last.fm').trim();
        return {
          ok: false,
          status: 'ignored',
          errorCode: ignoredCode,
          ignoredCode,
          retryable: false,
          reauthRequired: false,
          ignored: true,
          message: msg
        };
      }
      const attr = response.scrobbles['@attr'];
      if (attr && Number(attr.ignored) > 0 && Number(attr.accepted || 0) === 0) {
        return {
          ok: false,
          status: 'ignored',
          errorCode: 0,
          ignoredCode: Number(attr.ignored),
          retryable: false,
          reauthRequired: false,
          ignored: true,
          message: 'Scrobble ignored by Last.fm'
        };
      }
    }

    return {
      ok: true,
      status: 'ok',
      errorCode: 0,
      ignoredCode: 0,
      retryable: false,
      reauthRequired: false,
      ignored: false,
      message: ''
    };
  }

  function isValidAuthUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'https:') return false;
      if (u.hostname !== 'www.last.fm' && u.hostname !== 'last.fm') return false;
      if (u.username || u.password) return false;
      if (!u.pathname.startsWith('/api/auth')) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  const NOISE_RE = /\s*[\(\[]\s*(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyrics?|audio|hd|hq|4k|remastered|explicit|clean|visualizer|mv|clip\s*officiel|slowed(?:\s*\+\s*reverb)?|sped\s*up|nightcore)\s*[\)\]]/gi;

  function stripTopicSuffix(artist) {
    return String(artist || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
  }

  function cleanMeta(track, opts) {
    if (!track || typeof track !== 'object') return { artist: '', title: '', album: '' };
    const options = opts && typeof opts === 'object' ? opts : {};
    let title = String(track.title || track.name || '').trim();
    let artist = stripTopicSuffix(track.artist || track.author || '');
    title = title.replace(NOISE_RE, '').trim();
    if (title.includes(' - ')) {
      const parts = title.split(' - ');
      const left = parts[0].trim();
      const right = parts.slice(1).join(' - ').trim();
      if (left && right && (!artist || artist.toLowerCase() === 'unknown artist' || !artist.toLowerCase().includes(left.toLowerCase()))) {
        artist = left;
        title = right;
      }
    }
    artist = stripTopicSuffix(artist);
    if (typeof options.splitArtistFn === 'function' && artist) {
      try {
        const primary = options.splitArtistFn(artist);
        if (typeof primary === 'string' && primary.trim()) artist = primary.trim();
      } catch (_) {}
    }
    const album = String(track.album || '').trim();
    return { artist: artist || '', title: title || '', album };
  }

  function trackKey(track) {
    if (!track || typeof track !== 'object') return '';
    const id = String(track.videoId || track.id || '').trim();
    const title = String(track.title || track.name || '').trim().toLowerCase();
    const artist = String(track.artist || track.author || '').trim().toLowerCase();
    if (!id && !title && !artist) return '';
    return id + '::' + title + '::' + artist;
  }

  function scrobbleTargetSeconds(durationSec) {
    const dur = Number(durationSec);
    if (!Number.isFinite(dur) || dur <= 0) return MAX_WAIT;
    if (dur < MIN_LENGTH) return null;
    return Math.min(dur / 2, MAX_WAIT);
  }

  function createScrobbleTracker() {
    let state = {
      key: '',
      startedAtSec: 0,
      playedSec: 0,
      lastWallMs: null,
      lastMediaSec: null,
      nowPlayingSent: false,
      scrobbled: false,
      passCount: 0
    };

    function reset() {
      state = {
        key: '',
        startedAtSec: 0,
        playedSec: 0,
        lastWallMs: null,
        lastMediaSec: null,
        nowPlayingSent: false,
        scrobbled: false,
        passCount: 0
      };
    }

    function beginPass(key, wallMs, mediaSec, nowSec, isRestart) {
      const startSec = Number.isFinite(Number(nowSec))
        ? Math.floor(Number(nowSec))
        : Math.floor((Number.isFinite(Number(wallMs)) ? Number(wallMs) : Date.now()) / 1000);
      state.key = key;
      state.startedAtSec = startSec;
      state.playedSec = 0;
      state.lastWallMs = Number.isFinite(Number(wallMs)) ? Number(wallMs) : null;
      state.lastMediaSec = Number.isFinite(Number(mediaSec)) ? Number(mediaSec) : 0;
      state.nowPlayingSent = false;
      state.scrobbled = false;
      state.passCount = isRestart ? state.passCount + 1 : 1;
    }

    function start(track, wallMs, mediaSec, nowSec) {
      const key = trackKey(track);
      if (!key) {
        reset();
        return { started: false, trackKey: '', startedAtSec: 0 };
      }
      const mSec = Number.isFinite(Number(mediaSec)) ? Math.max(0, Number(mediaSec)) : 0;
      if (state.key !== key) {
        beginPass(key, wallMs, mSec, nowSec, false);
      } else {
        state.lastWallMs = Number.isFinite(Number(wallMs)) ? Number(wallMs) : null;
        state.lastMediaSec = mSec;
      }
      return { started: true, trackKey: state.key, startedAtSec: state.startedAtSec };
    }

    function pause() {
      state.lastWallMs = null;
    }

    function seek(wallMs, mediaSec) {
      state.lastWallMs = Number.isFinite(Number(wallMs)) ? Number(wallMs) : null;
      state.lastMediaSec = Number.isFinite(Number(mediaSec)) ? Math.max(0, Number(mediaSec)) : state.lastMediaSec;
    }

    function update(input) {
      const cfg = input && typeof input === 'object' ? input : {};
      const key = trackKey(cfg.track);
      const wallMs = Number.isFinite(Number(cfg.wallMs)) ? Number(cfg.wallMs) : null;
      const mediaSec = Number.isFinite(Number(cfg.mediaSec)) ? Math.max(0, Number(cfg.mediaSec)) : 0;
      const durationSec = Number(cfg.durationSec);
      const nowSec = cfg.nowSec;

      if (!key || cfg.paused || cfg.seeking) {
        state.lastWallMs = null;
        if (key && state.key === key && cfg.seeking) {
          state.lastMediaSec = mediaSec;
        }
        return {
          sendNowPlaying: false,
          sendScrobble: false,
          restarted: false,
          trackKey: state.key,
          startedAtSec: state.startedAtSec,
          playedSec: state.playedSec,
          passCount: state.passCount
        };
      }

      if (state.key !== key) {
        beginPass(key, wallMs, mediaSec, nowSec, false);
        return {
          sendNowPlaying: false,
          sendScrobble: false,
          restarted: false,
          trackKey: state.key,
          startedAtSec: state.startedAtSec,
          playedSec: state.playedSec,
          passCount: state.passCount
        };
      }

      let restarted = false;
      const restartThreshold = Number.isFinite(durationSec) && durationSec > 0
        ? Math.max(10, durationSec * 0.5)
        : 25;
      if (state.scrobbled && mediaSec < 3 && (state.lastMediaSec >= restartThreshold || state.playedSec >= MIN_LENGTH || (state.lastMediaSec !== null && state.lastMediaSec - mediaSec >= 10))) {
        beginPass(key, wallMs, mediaSec, nowSec, true);
        restarted = true;
        return {
          sendNowPlaying: false,
          sendScrobble: false,
          restarted: true,
          trackKey: state.key,
          startedAtSec: state.startedAtSec,
          playedSec: state.playedSec,
          passCount: state.passCount
        };
      }

      let wallDt = 0;
      let movedDt = 0;
      if (state.lastWallMs !== null && wallMs !== null && wallMs >= state.lastWallMs) {
        wallDt = (wallMs - state.lastWallMs) / 1000;
      }
      if (state.lastMediaSec !== null && mediaSec >= state.lastMediaSec) {
        movedDt = mediaSec - state.lastMediaSec;
      }

      if (wallDt > 0 && wallDt <= MAX_TICK_GAP && movedDt > 0 && movedDt <= MAX_TICK_GAP) {
        state.playedSec += Math.min(wallDt, movedDt);
      }

      state.lastWallMs = wallMs;
      state.lastMediaSec = mediaSec;

      let sendNowPlaying = false;
      if (!state.nowPlayingSent && state.playedSec >= NOW_PLAYING_AFTER) {
        state.nowPlayingSent = true;
        sendNowPlaying = true;
      }

      let sendScrobble = false;
      if (!state.scrobbled) {
        const target = scrobbleTargetSeconds(durationSec);
        if (target !== null && state.playedSec >= target) {
          state.scrobbled = true;
          sendScrobble = true;
        }
      }

      return {
        sendNowPlaying,
        sendScrobble,
        restarted,
        trackKey: state.key,
        startedAtSec: state.startedAtSec,
        playedSec: state.playedSec,
        passCount: state.passCount
      };
    }

    function getState() {
      return Object.assign({}, state);
    }

    return { start, pause, seek, update, reset, getState };
  }

  return {
    MIN_LENGTH,
    MAX_WAIT,
    NOW_PLAYING_AFTER,
    MAX_TICK_GAP,
    MAX_SCROBBLE_AGE_SEC,
    FUTURE_SKEW_SEC,
    POLL_TIMEOUT_MS,
    POLL_INTERVAL_MS,
    md5,
    buildApiSig,
    clampScrobbleTimestamp,
    classifyLastFmResponse,
    isValidAuthUrl,
    cleanMeta,
    trackKey,
    scrobbleTargetSeconds,
    createScrobbleTracker
  };
});
