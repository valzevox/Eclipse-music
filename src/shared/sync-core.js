// src/shared/sync-core.js
// JavaScript / sync-core.js / Node & Browser / Pure persistent peer sync core model, validation, and crypto proofs
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseSyncCore = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  const nodeCrypto = (
    typeof require === 'function' &&
    typeof process === 'object' &&
    process &&
    process.versions &&
    process.versions.node
  ) ? (function loadNodeCrypto() {
    try { return require('crypto'); } catch (_) { return null; }
  }()) : null;

  // --- Protocol & Policy Constants ---
  const SCHEMA_VERSION = 1;
  const LINK_CODE_LEN = 8;
  const LINK_CODE_TTL_MS = 5 * 60 * 1000;
  const KEEP_TOMBSTONES_MS = 120 * 24 * 60 * 60 * 1000;
  const CONTINUE_WITHIN_MS = 12 * 3600 * 1000;
  const DISMISS_FOR_MS = 30 * 60 * 1000;
  const MAX_PROOF_SKEW_MS = 2 * 60 * 1000;
  const MAX_NONCE_CACHE_SIZE = 1024;
  const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
  const MAX_PLAYLISTS = 500;
  const MAX_TRACKS_PER_PLAYLIST = 2000;
  const MAX_HISTORY_ITEMS = 100;
  const MAX_LIST_ITEMS = 5000;
  const MAX_ENCORE_DAYS = 500;
  const MAX_ENCORE_TRACKS = 10000;
  const MAX_SETTINGS_BYTES = 256 * 1024;
  const MAX_STR_LEN = 4096;

  // 32 unambiguous symbols (omits 0, O, 1, I) so random byte & 31 has zero modulo bias.
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CODE_CHAR_SET = new Set(CODE_CHARS.split(''));

  const ALLOWED_MESSAGE_TYPES = Object.freeze([
    'hello',
    'proof',
    'proof-ack',
    'delta',
    'ack',
    'np',
    'listens',
    'bye'
  ]);
  const ALLOWED_MESSAGE_TYPE_SET = new Set(ALLOWED_MESSAGE_TYPES);
  const DEFAULT_ALLOW_UNPAIRED_TYPES = Object.freeze(['hello', 'proof', 'bye']);

  const HEX_RE = /^[a-f0-9]+$/i;
  const DEVICE_ID_RE = /^[a-f0-9]{16,64}$/;
  const GROUP_ID_RE = /^[a-f0-9]{16,64}$/;
  const GROUP_SECRET_RE = /^[a-f0-9]{64}$/;
  const NONCE_RE = /^[a-f0-9]{32,128}$/;
  const PROOF_RE = /^[a-f0-9]{64}$/;
  const PEER_ID_RE = /^eclipse-(?:link-[A-HJ-NP-Z2-9]{8}|j-[a-f0-9]{16,32}|[a-f0-9]{16,64})$/;
  const PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

  const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  // --- PC-Compatible Data Model & Key Allowlists ---
  const SYNC_LIST_DEFS = Object.freeze({
    playlists: Object.freeze({ key: 'devsize_playlists', aliases: Object.freeze([]), cat: 'library' }),
    favorites: Object.freeze({ key: 'devsize_favorites', aliases: Object.freeze([]), cat: 'library' }),
    albums: Object.freeze({ key: 'eclipse_saved_albums', aliases: Object.freeze(['devsize_saved_albums']), cat: 'library' }),
    artists: Object.freeze({ key: 'eclipse_favorite_artists', aliases: Object.freeze(['eclipse_followed_artists']), cat: 'library' }),
    history: Object.freeze({ key: 'devsize_history', aliases: Object.freeze([]), cat: 'history', cap: MAX_HISTORY_ITEMS, sortBy: 'playedAtDesc' })
  });
  const SYNC_LIST_NAMES = Object.freeze(Object.keys(SYNC_LIST_DEFS));
  const SYNC_LIST_NAME_SET = new Set(SYNC_LIST_NAMES);

  const SYNC_SPECIAL_KEYS = Object.freeze({
    listens: Object.freeze({ key: 'eclipse_listens_v1', cat: 'history' }),
    np: Object.freeze({ key: 'eclipse_sync_np', cat: 'continue' })
  });

  const STORAGE_KEY_TO_LIST = Object.freeze((function buildStorageMap() {
    const map = {};
    for (const name of SYNC_LIST_NAMES) {
      const def = SYNC_LIST_DEFS[name];
      map[def.key] = name;
      for (const alias of def.aliases) map[alias] = name;
    }
    return map;
  }()));

  // Profile-owned appearance, lyrics, playback preference, trim, and block settings.
  // Credentials, OAuth/session blobs, device hardware, and window/tray keys are excluded.
  const SYNC_SETTINGS_ALLOWLIST = Object.freeze([
    'devsize_custom_presets',
    'devsize_vfx',
    'eclipse_active_preset',
    'eclipse_audio_normalize',
    'eclipse_automix',
    'eclipse_automix_auto',
    'eclipse_automix_dj_filter',
    'eclipse_automix_mode',
    'eclipse_automix_skip_album',
    'eclipse_banner_blur',
    'eclipse_banner_fade',
    'eclipse_banner_fit',
    'eclipse_banner_opacity',
    'eclipse_bar_viz_opacity',
    'eclipse_bar_viz_pos',
    'eclipse_bar_wave',
    'eclipse_bg_blur',
    'eclipse_bg_opacity',
    'eclipse_bg_url',
    'eclipse_blocked_artists',
    'eclipse_blocked_audio_sources',
    'eclipse_blocked_tracks',
    'eclipse_canvas_auto_alpha',
    'eclipse_canvas_enabled',
    'eclipse_canvas_ui_alpha',
    'eclipse_compact_engine_btns',
    'eclipse_corner_radius',
    'eclipse_cover_bg_brightness',
    'eclipse_crossfade',
    'eclipse_font',
    'eclipse_font_scale',
    'eclipse_gradient_tight',
    'eclipse_hide_engine_btns',
    'eclipse_highlight_buttons',
    'eclipse_home_layout',
    'eclipse_home_order',
    'eclipse_icon_pack',
    'eclipse_like_album_tracks',
    'eclipse_lyrics_ease',
    'eclipse_lyrics_gradient_tightness',
    'eclipse_lyrics_offsets',
    'eclipse_lyrics_source',
    'eclipse_lyrics_speed',
    'eclipse_lyrics_word_style',
    'eclipse_m3_cover',
    'eclipse_m3_hero_covers',
    'eclipse_mesh_brightness',
    'eclipse_mesh_cfg',
    'eclipse_mini_lyrics',
    'eclipse_mv_aspect',
    'eclipse_no_hand_cursor',
    'eclipse_now_playing_mode',
    'eclipse_palette_style',
    'eclipse_per_track_audio_config',
    'eclipse_prefer_official_audio',
    'eclipse_progress_bg',
    'eclipse_progress_knob',
    'eclipse_repeat_mode',
    'eclipse_repeat_n',
    'eclipse_rms_gain_db',
    'eclipse_rms_normalize',
    'eclipse_ryd_enabled',
    'eclipse_show_albums',
    'eclipse_show_explicit',
    'eclipse_shuffle',
    'eclipse_sidebar_order',
    'eclipse_skip_silence_enabled',
    'eclipse_smooth_presets',
    'eclipse_sponsorblock_categories',
    'eclipse_sponsorblock_enabled',
    'eclipse_text_alpha',
    'eclipse_theme_accent',
    'eclipse_theme_brightness',
    'eclipse_theme_intensity',
    'eclipse_theme_mode',
    'eclipse_theme_preset',
    'eclipse_tr_auto',
    'eclipse_tr_enabled',
    'eclipse_tr_lang',
    'eclipse_track_art',
    'eclipse_track_renames',
    'eclipse_track_trims',
    'eclipse_ui_alpha',
    'eclipse_ui_alpha_auto',
    'eclipse_ui_alpha_light_auto',
    'eclipse_ui_alpha_light_prev',
    'eclipse_ui_alpha_prev',
    'eclipse_ui_lang',
    'eclipse_viz_connected',
    'eclipse_viz_sens',
    'eclipse_viz_smooth',
    'eclipse_wavy_progress',
    'eclipse_word_source'
  ]);
  const SYNC_SETTINGS_ALLOWLIST_SET = new Set(SYNC_SETTINGS_ALLOWLIST);

  const EXCLUDED_SYNC_KEYS = Object.freeze(new Set([
    'devsize_discord_rpc',
    'devsize_favorites_backup_v1',
    'devsize_local_files',
    'devsize_local_tracks',
    'devsize_playlists_backup_v1',
    'devsize_ui_scale',
    'eclipse_adv_open',
    'eclipse_adv_reduce_motion',
    'eclipse_app_icon',
    'eclipse_artist_meta_cache',
    'eclipse_audio_output_device',
    'eclipse_audio_quality',
    'eclipse_audio_settings',
    'eclipse_auto_cache',
    'eclipse_banner_media',
    'eclipse_cloud_sync_enabled',
    'eclipse_ctx_tip_v2',
    'eclipse_custom_css',
    'eclipse_custom_css_backup',
    'eclipse_data_saver',
    'eclipse_deleted_album_keys',
    'eclipse_deleted_ytm_playlists',
    'eclipse_discord_artist_status',
    'eclipse_discord_client_id',
    'eclipse_discord_show_button',
    'eclipse_discord_show_paused',
    'eclipse_discord_show_time',
    'eclipse_donate_dismissed',
    'eclipse_donate_last_prompt',
    'eclipse_download_dir',
    'eclipse_download_format',
    'eclipse_global_media_keys',
    'eclipse_home_pane',
    'eclipse_hq_enabled',
    'eclipse_hq_settings',
    'eclipse_ignored_update_ver',
    'eclipse_lastfm_apikey',
    'eclipse_lastfm_apisecret',
    'eclipse_lastfm_enabled',
    'eclipse_lastfm_sk',
    'eclipse_lastfm_user',
    'eclipse_listenbrainz_token',
    'eclipse_local_files',
    'eclipse_local_sort',
    'eclipse_local_tracks',
    'eclipse_mix_feedback',
    'eclipse_muted',
    'eclipse_my_wave_cache',
    'eclipse_perf_mode',
    'eclipse_persist_sound_settings',
    'eclipse_platform',
    'eclipse_playback_resume',
    'eclipse_profile_active',
    'eclipse_profiles',
    'eclipse_proxy_active_id',
    'eclipse_proxy_enabled',
    'eclipse_proxy_list',
    'eclipse_queue_panel_open',
    'eclipse_removed_local_paths',
    'eclipse_right_panel_width',
    'eclipse_saved_albums_backup_v1',
    'eclipse_scale_rebased_v2',
    'eclipse_search_artists',
    'eclipse_search_history_v2',
    'eclipse_search_pos',
    'eclipse_settings_cat',
    'eclipse_share_base_url',
    'eclipse_show_local',
    'eclipse_spatial_8d',
    'eclipse_tracks_played_count',
    'eclipse_tray_on_close',
    'eclipse_tvk',
    'eclipse_tvk_auto_zen',
    'eclipse_tvk_visualizer',
    'eclipse_tvk_visualizer_lyrics',
    'eclipse_tvk_visualizer_opacity',
    'eclipse_unfollowed_artists',
    'eclipse_user_initialized_v1',
    'eclipse_volume',
    'eclipse_ytm_account'
  ]));

  const EXCLUDED_SYNC_KEY_PATTERNS = Object.freeze([
    /_sk$/i,
    /_token$/i,
    /_apikey$/i,
    /_apisecret$/i,
    /_secret$/i,
    /_password$/i,
    /_cookies?$/i,
    /^eclipse_secret_/i,
    /^eclipse_sync_/i,
    /^eclipse_proxy_/i,
    /^eclipse_local_/i,
    /^devsize_local_/i,
    /^eclipse_auth_/i,
    /^eclipse_oauth_/i,
    /^eclipse_session_/i,
    /^eclipse_lastfm_/i,
    /^eclipse_listenbrainz_/i,
    /^eclipse_discord_/i,
    /^devsize_discord_/i,
    /^eclipse_i18n_cache_/i,
    /^eclipse_audio_analysis_/i,
    /_backup_v\d+$/i,
    /(secret|token|apikey|apisecret|password|credential|oauth|cookie|sapisid|session)/i
  ]);

  const REDACT_NORMALIZED_KEYS = new Set([
    'secret',
    'groupsecret',
    'proof',
    'nonce',
    'token',
    'accesstoken',
    'refreshtoken',
    'idtoken',
    'apikey',
    'apisecret',
    'password',
    'passwd',
    'sk',
    'accountid',
    'linkcode',
    'cookie',
    'cookies',
    'sapisid',
    'authorization',
    'authheader',
    'clientsecret',
    'sessiontoken',
    'sessionid'
  ]);
  const REDACT_KEY_SUFFIX_RE = /(secret|token|apikey|apisecret|password|credential|cookie|sapisid|linkcode|proof|nonce|_sk)$/i;

  const URL_FIELD_NAMES = new Set(['url', 'thumbnail', 'cover', 'artwork', 'avatar', 'th', 'u', 'bgUrl', 'banner', 'image', 'src', 'eclipse_bg_url', 'eclipse_track_art']);
  const SENSITIVE_QUERY_RE = /(?:^|[?&#])(token|access_token|auth|signature|sig|lsig|cookie|sapisid|key|expires|x-eclipse-token|api_key|apikey)=/i;
  const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

  function stripSensitiveUrlQuery(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    const s = rawUrl.trim();
    if (!s || !isSafeUrl(s)) return '';
    let out = s;
    const hashIdx = out.indexOf('#');
    if (hashIdx >= 0) {
      const frag = out.slice(hashIdx + 1);
      if (SENSITIVE_QUERY_RE.test(frag)) {
        out = out.slice(0, hashIdx);
      }
    }
    const qIdx = out.indexOf('?');
    if (qIdx >= 0) {
      const queryPart = out.slice(qIdx + 1).split('#')[0];
      if (SENSITIVE_QUERY_RE.test(queryPart)) {
        out = out.slice(0, qIdx);
      }
    }
    return out;
  }

  // --- Low-Level Encoding, Hashing & Crypto Primitives ---
  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function isDangerousKey(key) {
    return typeof key !== 'string' || key.length === 0 || DANGEROUS_KEYS.has(key);
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function utf8ToBytes(str) {
    const s = String(str);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(s);
    }
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      const b = Buffer.from(s, 'utf8');
      return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    }
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          c = 0x10000 + (((c - 0xd800) << 10) | (next - 0xdc00));
          i++;
          out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        } else {
          out.push(0xef, 0xbf, 0xbd);
        }
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function utf8ByteLength(str) {
    return utf8ToBytes(str).length;
  }

  function bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function hexToBytes(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0 || !HEX_RE.test(hex)) {
      return null;
    }
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  function getRandomBytes(length, rng) {
    const n = Number(length);
    if (!Number.isInteger(n) || n <= 0 || n > 1024) {
      throw new RangeError('Invalid random byte length');
    }
    if (typeof rng === 'function') {
      const provided = rng(n);
      if (!(provided instanceof Uint8Array) || provided.length !== n) {
        throw new TypeError('Injected rng must return Uint8Array of requested length');
      }
      return new Uint8Array(provided);
    }
    const gCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
    if (gCrypto && typeof gCrypto.getRandomValues === 'function') {
      const buf = new Uint8Array(n);
      gCrypto.getRandomValues(buf);
      return buf;
    }
    if (nodeCrypto && typeof nodeCrypto.randomBytes === 'function') {
      const buf = nodeCrypto.randomBytes(n);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
    }
    throw new Error('CSPRNG unavailable');
  }

  // Pure-JS SHA-256 (FIPS 180-4) used for browser/WebView fallback and deterministic cross-runtime parity.
  const SHA256_K = new Uint32Array(64);
  const SHA256_H0 = new Uint32Array(8);
  (function initSha256Tables() {
    const primes = [];
    for (let n = 2; primes.length < 64; n++) {
      let prime = true;
      for (let i = 0; i < primes.length; i++) {
        if (n % primes[i] === 0) { prime = false; break; }
      }
      if (prime) primes.push(n);
    }
    const frac = (x) => ((x - Math.floor(x)) * 0x100000000) >>> 0;
    for (let i = 0; i < 64; i++) {
      SHA256_K[i] = frac(Math.cbrt(primes[i]));
      if (i < 8) SHA256_H0[i] = frac(Math.sqrt(primes[i]));
    }
  }());

  function sha256Bytes(inputBytes) {
    const bytes = inputBytes instanceof Uint8Array ? inputBytes : utf8ToBytes(inputBytes);
    const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const dv = new DataView(padded.buffer);
    const bitLen = bytes.length * 8;
    dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = SHA256_H0[0], h1 = SHA256_H0[1], h2 = SHA256_H0[2], h3 = SHA256_H0[3];
    let h4 = SHA256_H0[4], h5 = SHA256_H0[5], h6 = SHA256_H0[6], h7 = SHA256_H0[7];
    const w = new Uint32Array(64);
    const ror = (x, n) => (x >>> n) | (x << (32 - n));

    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ror(e, 6) ^ ror(e, 11) ^ ror(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
        const S0 = ror(a, 2) ^ ror(a, 13) ^ ror(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, h0 >>> 0, false);
    outView.setUint32(4, h1 >>> 0, false);
    outView.setUint32(8, h2 >>> 0, false);
    outView.setUint32(12, h3 >>> 0, false);
    outView.setUint32(16, h4 >>> 0, false);
    outView.setUint32(20, h5 >>> 0, false);
    outView.setUint32(24, h6 >>> 0, false);
    outView.setUint32(28, h7 >>> 0, false);
    return out;
  }

  function sha256(input) {
    if (nodeCrypto && typeof nodeCrypto.createHash === 'function') {
      const buf = input instanceof Uint8Array ? Buffer.from(input) : Buffer.from(String(input), 'utf8');
      return nodeCrypto.createHash('sha256').update(buf).digest('hex');
    }
    return bytesToHex(sha256Bytes(input));
  }

  // RFC 2104 HMAC-SHA-256 pure-JS implementation (used when Node crypto is absent or explicitly requested).
  function hmacSha256Pure(keyBytes, msgBytes) {
    const blockSize = 64;
    const key = keyBytes.length > blockSize ? sha256Bytes(keyBytes) : keyBytes;
    const ipad = new Uint8Array(blockSize);
    const opad = new Uint8Array(blockSize);
    for (let i = 0; i < blockSize; i++) {
      const k = i < key.length ? key[i] : 0;
      ipad[i] = k ^ 0x36;
      opad[i] = k ^ 0x5c;
    }
    const inner = new Uint8Array(blockSize + msgBytes.length);
    inner.set(ipad);
    inner.set(msgBytes, blockSize);
    const innerHash = sha256Bytes(inner);
    const outer = new Uint8Array(blockSize + innerHash.length);
    outer.set(opad);
    outer.set(innerHash, blockSize);
    return sha256Bytes(outer);
  }

  function hmacSha256Hex(keyBytesOrHex, message, opts) {
    const o = opts || {};
    const keyBytes = keyBytesOrHex instanceof Uint8Array
      ? keyBytesOrHex
      : (hexToBytes(String(keyBytesOrHex)) || utf8ToBytes(String(keyBytesOrHex)));
    const msgBytes = message instanceof Uint8Array ? message : utf8ToBytes(String(message));
    if (typeof o.hmacSha256 === 'function') {
      return String(o.hmacSha256(keyBytes, msgBytes)).toLowerCase();
    }
    if (!o.forcePureJs && nodeCrypto && typeof nodeCrypto.createHmac === 'function') {
      return nodeCrypto.createHmac('sha256', Buffer.from(keyBytes)).update(Buffer.from(msgBytes)).digest('hex');
    }
    return bytesToHex(hmacSha256Pure(keyBytes, msgBytes));
  }

  function constantTimeEqualBytes(a, b) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
    const maxLen = Math.max(a.length, b.length, 32);
    let diff = a.length ^ b.length;
    if (a.length === b.length && nodeCrypto && typeof nodeCrypto.timingSafeEqual === 'function') {
      return nodeCrypto.timingSafeEqual(a, b);
    }
    for (let i = 0; i < maxLen; i++) {
      const x = i < a.length ? a[i] : 0;
      const y = i < b.length ? b[i] : 0;
      diff |= (x ^ y);
    }
    return diff === 0;
  }

  function constantTimeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = hexToBytes(a);
    const bb = hexToBytes(b);
    if (!ba || !bb) {
      // Perform bounded dummy XOR work before rejecting malformed hex input.
      const fallbackA = utf8ToBytes(a);
      const fallbackB = utf8ToBytes(b);
      constantTimeEqualBytes(fallbackA, fallbackB);
      return false;
    }
    return constantTimeEqualBytes(ba, bb);
  }

  // --- Canonical Serialization & FNV-1a 32-bit Fingerprints ---
  function canonicalStringify(value, seen) {
    if (value === null) return 'null';
    const t = typeof value;
    if (t === 'boolean') return value ? 'true' : 'false';
    if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    if (t === 'string') return JSON.stringify(value);
    if (t !== 'object') return 'null';

    const tracker = seen || new WeakSet();
    if (tracker.has(value)) throw new TypeError('Circular reference in canonicalStringify');
    tracker.add(value);
    try {
      if (Array.isArray(value)) {
        const items = [];
        for (let i = 0; i < value.length; i++) {
          items.push(value[i] === undefined ? 'null' : canonicalStringify(value[i], tracker));
        }
        return '[' + items.join(',') + ']';
      }
      if (typeof value.toJSON === 'function') {
        return canonicalStringify(value.toJSON(), tracker);
      }
      const keys = Object.keys(value).filter((k) => !isDangerousKey(k) && value[k] !== undefined).sort();
      const parts = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = value[k];
        if (typeof v === 'function' || typeof v === 'symbol') continue;
        parts.push(JSON.stringify(k) + ':' + canonicalStringify(v, tracker));
      }
      return '{' + parts.join(',') + '}';
    } finally {
      tracker.delete(value);
    }
  }

  function hash(str) {
    const s = String(str);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function fingerprint(value) {
    return hash(typeof value === 'string' ? value : canonicalStringify(value));
  }

  // --- Validators & Key Filters ---
  function isValidDeviceId(id) {
    return typeof id === 'string' && DEVICE_ID_RE.test(id);
  }

  function isValidGroupId(id) {
    return typeof id === 'string' && GROUP_ID_RE.test(id);
  }

  function isValidGroupSecret(secret) {
    return typeof secret === 'string' && GROUP_SECRET_RE.test(secret);
  }

  function isValidNonce(nonce) {
    return typeof nonce === 'string' && NONCE_RE.test(nonce);
  }

  function isValidProof(proof) {
    return typeof proof === 'string' && PROOF_RE.test(proof);
  }

  function isValidPeerId(peerId) {
    return typeof peerId === 'string' && PEER_ID_RE.test(peerId);
  }

  function isValidProfileId(profileId) {
    return typeof profileId === 'string' && !isDangerousKey(profileId) && PROFILE_ID_RE.test(profileId);
  }

  function isValidYtId(value) {
    return typeof value === 'string' && YT_ID_RE.test(value);
  }

  function normalizeLinkCode(code) {
    if (typeof code !== 'string') return '';
    return code.toUpperCase().replace(/[\s-]+/g, '');
  }

  function isValidLinkCode(code, len) {
    const expectedLen = Number.isInteger(len) && len > 0 ? len : LINK_CODE_LEN;
    const norm = normalizeLinkCode(code);
    if (norm.length !== expectedLen) return false;
    for (let i = 0; i < norm.length; i++) {
      if (!CODE_CHAR_SET.has(norm[i])) return false;
    }
    return true;
  }

  function isSafeUrl(raw) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!s) return true;
    if (s.length > MAX_STR_LEN) return false;
    if (/[\u0000-\u001f\u007f\s]/.test(s)) return false;
    try {
      const parsed = new URL(s);
      if (parsed.protocol !== 'https:') return false;
      if (!parsed.hostname) return false;
      if (parsed.username || parsed.password) return false;
      return true;
    } catch (_) {
      return false;
    }
  }

  function isSafeTrackRef(raw) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!s) return true;
    if (isValidYtId(s)) return true;
    return isSafeUrl(s);
  }

  function resolveCanonicalListName(key) {
    if (typeof key !== 'string' || isDangerousKey(key)) return null;
    if (SYNC_LIST_NAME_SET.has(key)) return key;
    return hasOwn(STORAGE_KEY_TO_LIST, key) ? STORAGE_KEY_TO_LIST[key] : null;
  }

  function resolveStorageKey(canonicalOrStorageKey) {
    const listName = resolveCanonicalListName(canonicalOrStorageKey);
    if (!listName) return null;
    return SYNC_LIST_DEFS[listName].key;
  }

  function isExcludedSyncKey(key) {
    if (typeof key !== 'string' || isDangerousKey(key)) return true;
    if (EXCLUDED_SYNC_KEYS.has(key)) return true;
    for (let i = 0; i < EXCLUDED_SYNC_KEY_PATTERNS.length; i++) {
      if (EXCLUDED_SYNC_KEY_PATTERNS[i].test(key)) return true;
    }
    return false;
  }

  function isSyncableSettingKey(key) {
    if (isExcludedSyncKey(key)) return false;
    return SYNC_SETTINGS_ALLOWLIST_SET.has(key);
  }

  function isSafeTrackArtValue(val, depth) {
    const d = depth || 0;
    if (d > 6) return false;
    if (val === null || val === undefined) return true;
    if (typeof val === 'string') return val === '' || isSafeUrl(val);
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        if (!isSafeTrackArtValue(val[i], d + 1)) return false;
      }
      return true;
    }
    if (isPlainObject(val)) {
      for (const k of Object.keys(val)) {
        if (isDangerousKey(k)) return false;
        const v = val[k];
        if (v === null || v === undefined) continue;
        if (typeof v === 'string') {
          if (v === '') continue;
          if (d === 0 || URL_FIELD_NAMES.has(k) || URI_SCHEME_RE.test(v.trim())) {
            if (!isSafeUrl(v)) return false;
          }
        } else if (typeof v === 'object') {
          if (!isSafeTrackArtValue(v, d + 1)) return false;
        } else if (typeof v !== 'number' && typeof v !== 'boolean') {
          return false;
        }
      }
      return true;
    }
    return false;
  }

  function isSafeSettingValue(key, val) {
    if (key === 'eclipse_bg_url') {
      return val === null || val === undefined || (typeof val === 'string' && isSafeUrl(val));
    }
    if (key === 'eclipse_track_art') {
      return isSafeTrackArtValue(val, 0);
    }
    return true;
  }

  function filterSyncSettings(settingsObj) {
    const out = {};
    if (!isPlainObject(settingsObj)) return out;
    for (const key of Object.keys(settingsObj)) {
      if (!isSyncableSettingKey(key)) continue;
      const val = settingsObj[key];
      if (!isSafeSettingValue(key, val)) continue;
      if (val !== undefined) out[key] = val;
    }
    return out;
  }

  // --- Identity, Pairing Codes, Replay Cache & Membership Proofs ---
  function generateLinkCode(opts) {
    const o = typeof opts === 'function' ? { rng: opts } : (opts || {});
    const len = Number.isInteger(o.len) && o.len > 0 ? o.len : LINK_CODE_LEN;
    const bytes = getRandomBytes(len, o.rng);
    let code = '';
    for (let i = 0; i < len; i++) {
      code += CODE_CHARS[bytes[i] & 31];
    }
    return code;
  }

  function createLinkCodeRecord(opts) {
    const o = opts || {};
    const nowMs = typeof o.nowMs === 'number' && Number.isFinite(o.nowMs) ? o.nowMs : Date.now();
    const ttlMs = typeof o.ttlMs === 'number' && Number.isFinite(o.ttlMs) && o.ttlMs > 0 ? o.ttlMs : LINK_CODE_TTL_MS;
    return {
      code: generateLinkCode(o),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs
    };
  }

  function isLinkCodeExpired(recordOrCreatedAt, nowMs, ttlMs) {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const ttl = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : LINK_CODE_TTL_MS;
    if (recordOrCreatedAt && typeof recordOrCreatedAt === 'object') {
      const createdAt = recordOrCreatedAt.createdAtMs;
      const expiresAt = recordOrCreatedAt.expiresAtMs;
      if (typeof createdAt === 'number' && (!Number.isFinite(createdAt) || createdAt <= 0 || createdAt > now + MAX_PROOF_SKEW_MS)) {
        return true;
      }
      if (typeof expiresAt === 'number') {
        if (!Number.isFinite(expiresAt) || expiresAt <= 0) return true;
        return now >= expiresAt;
      }
      if (typeof createdAt === 'number') {
        return now - createdAt >= ttl;
      }
      return true;
    }
    if (typeof recordOrCreatedAt !== 'number' || !Number.isFinite(recordOrCreatedAt) || recordOrCreatedAt <= 0) {
      return true;
    }
    if (recordOrCreatedAt > now + MAX_PROOF_SKEW_MS) return true;
    return now - recordOrCreatedAt >= ttl;
  }

  function generateGroupId(opts) {
    const o = typeof opts === 'function' ? { rng: opts } : (opts || {});
    return bytesToHex(getRandomBytes(16, o.rng));
  }

  function generateGroupSecret(opts) {
    const o = typeof opts === 'function' ? { rng: opts } : (opts || {});
    return bytesToHex(getRandomBytes(32, o.rng));
  }

  function generateDeviceId(opts) {
    const o = typeof opts === 'function' ? { rng: opts } : (opts || {});
    return bytesToHex(getRandomBytes(16, o.rng));
  }

  function generateNonce(opts) {
    const o = typeof opts === 'function' ? { rng: opts } : (opts || {});
    return bytesToHex(getRandomBytes(16, o.rng));
  }

  function createGroup(opts) {
    const o = opts || {};
    const nowMs = typeof o.nowMs === 'number' && Number.isFinite(o.nowMs) ? o.nowMs : Date.now();
    return {
      id: generateGroupId(o),
      secret: generateGroupSecret(o),
      createdAtMs: nowMs
    };
  }

  function shouldInitiateConnection(localDeviceId, remoteDeviceId) {
    if (!isValidDeviceId(localDeviceId) || !isValidDeviceId(remoteDeviceId)) {
      return false;
    }
    if (localDeviceId === remoteDeviceId) return false;
    return localDeviceId < remoteDeviceId;
  }

  class NonceReplayCache {
    constructor(opts) {
      const o = opts || {};
      this.maxSize = Number.isInteger(o.maxSize) && o.maxSize > 0 ? o.maxSize : MAX_NONCE_CACHE_SIZE;
      this.ttlMs = typeof o.ttlMs === 'number' && Number.isFinite(o.ttlMs) && o.ttlMs > 0 ? o.ttlMs : MAX_PROOF_SKEW_MS * 2;
      this._entries = new Map();
    }

    get size() {
      return this._entries.size;
    }

    _prune(nowMs) {
      // Match verifyProof's inclusive boundary (reject only strictly past expiry).
      for (const [key, expiresAt] of this._entries.entries()) {
        if (nowMs > expiresAt) this._entries.delete(key);
      }
    }

    has(scopeKey, nonce, nowMs) {
      const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
      this._prune(now);
      const key = String(scopeKey) + '|' + String(nonce).toLowerCase();
      return this._entries.has(key);
    }

    checkAndRecord(scopeKey, nonce, nowMs) {
      const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
      this._prune(now);
      const key = String(scopeKey) + '|' + String(nonce).toLowerCase();
      if (this._entries.has(key)) return false;
      while (this._entries.size >= this.maxSize) {
        const oldestKey = this._entries.keys().next().value;
        if (oldestKey === undefined) break;
        this._entries.delete(oldestKey);
      }
      this._entries.set(key, now + this.ttlMs);
      return true;
    }

    clear() {
      this._entries.clear();
    }
  }

  function proofCanonicalInput(params) {
    const parts = [
      'eclipse-sync-proof-v1',
      params.groupId,
      params.deviceId,
      params.peerId,
      params.nonce.toLowerCase(),
      String(Math.floor(params.timestampMs))
    ];
    return parts.map((p) => p.length + ':' + p).join(';');
  }

  function computeProof(params, opts) {
    if (!isPlainObject(params)) throw new TypeError('Proof parameters must be an object');
    if (!isValidGroupId(params.groupId)) throw new TypeError('Invalid groupId');
    if (!isValidGroupSecret(params.groupSecret)) throw new TypeError('Invalid groupSecret');
    if (!isValidDeviceId(params.deviceId)) throw new TypeError('Invalid deviceId');
    if (!isValidPeerId(params.peerId)) throw new TypeError('Invalid peerId');
    if (!isValidNonce(params.nonce)) throw new TypeError('Invalid nonce');
    if (typeof params.timestampMs !== 'number' || !Number.isFinite(params.timestampMs) || params.timestampMs <= 0) {
      throw new TypeError('Invalid timestampMs');
    }
    const secretBytes = hexToBytes(params.groupSecret);
    if (!secretBytes || secretBytes.length !== 32) throw new TypeError('Invalid groupSecret bytes');
    const canonical = proofCanonicalInput(params);
    return hmacSha256Hex(secretBytes, canonical, opts);
  }

  function isDevicePaired(pairedDeviceIds, deviceId) {
    if (!pairedDeviceIds) return true;
    if (pairedDeviceIds instanceof Set) return pairedDeviceIds.has(deviceId);
    if (Array.isArray(pairedDeviceIds)) return pairedDeviceIds.includes(deviceId);
    return false;
  }

  function verifyProof(params, opts) {
    if (!isPlainObject(params)) return { ok: false, reason: 'invalid_params' };
    if (!isValidGroupId(params.groupId)) return { ok: false, reason: 'invalid_group_id' };
    if (!isValidGroupSecret(params.groupSecret)) return { ok: false, reason: 'invalid_secret' };
    if (!isValidDeviceId(params.deviceId)) return { ok: false, reason: 'invalid_device_id' };
    if (!isValidPeerId(params.peerId)) return { ok: false, reason: 'invalid_peer_id' };
    if (!isValidNonce(params.nonce)) return { ok: false, reason: 'invalid_nonce' };
    if (typeof params.timestampMs !== 'number' || !Number.isFinite(params.timestampMs) || params.timestampMs <= 0) {
      return { ok: false, reason: 'invalid_timestamp' };
    }
    if (!isValidProof(params.proof)) return { ok: false, reason: 'invalid_proof' };

    const expectedGroupId = params.expectedGroupId;
    if (expectedGroupId !== undefined && expectedGroupId !== null && params.groupId !== expectedGroupId) {
      return { ok: false, reason: 'group_mismatch' };
    }
    if (params.pairedDeviceIds !== undefined && params.pairedDeviceIds !== null) {
      if (!isDevicePaired(params.pairedDeviceIds, params.deviceId)) {
        return { ok: false, reason: 'unpaired_device' };
      }
    }

    const nowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
    const maxSkewMs = typeof params.maxSkewMs === 'number' && Number.isFinite(params.maxSkewMs) && params.maxSkewMs >= 0
      ? params.maxSkewMs
      : MAX_PROOF_SKEW_MS;
    if (Math.abs(nowMs - params.timestampMs) > maxSkewMs) {
      return { ok: false, reason: 'timestamp_skew' };
    }

    let expected;
    try {
      expected = computeProof(params, opts);
    } catch (_) {
      return { ok: false, reason: 'invalid_params' };
    }

    const equalFn = opts && typeof opts.constantTimeEqualHex === 'function'
      ? opts.constantTimeEqualHex
      : constantTimeEqualHex;
    if (!equalFn(expected, params.proof.toLowerCase())) {
      return { ok: false, reason: 'proof_mismatch' };
    }

    // Record nonce only after cryptographic verification succeeds so forged proofs cannot pollute cache.
    if (params.replayCache && typeof params.replayCache.checkAndRecord === 'function') {
      if (!params.replayCache.checkAndRecord(params.groupId, params.nonce, nowMs)) {
        return { ok: false, reason: 'replayed_nonce' };
      }
    }

    return { ok: true, reason: null };
  }

  // --- Metadata Tuples, Tombstones, List/Map/ById Merges ---
  function isGone(metaEntry) {
    return Boolean(Array.isArray(metaEntry) && metaEntry[2] === 1);
  }

  function isValidMetaTuple(tuple) {
    if (!Array.isArray(tuple) || tuple.length < 2 || tuple.length > 3) return false;
    if (typeof tuple[0] !== 'number' || !Number.isFinite(tuple[0]) || tuple[0] < 0) return false;
    if (typeof tuple[1] !== 'string' || tuple[1].length > 64) return false;
    if (tuple.length === 3 && tuple[2] !== 0 && tuple[2] !== 1) return false;
    return true;
  }

  function remoteWins(localMeta, remoteMeta) {
    if (!remoteMeta) return false;
    if (!localMeta) return true;
    if (remoteMeta[0] !== localMeta[0]) return remoteMeta[0] > localMeta[0];
    return String(remoteMeta[1] || '') > String(localMeta[1] || '');
  }

  // First look (prevMeta == null) dates entries to `base` (default 1) so pre-link state never clobbers newer edits.
  function stampList(prevMeta, items, keyOf, nowMs, base) {
    const firstBase = typeof base === 'number' && Number.isFinite(base) ? base : 1;
    const first = !prevMeta;
    const prev = isPlainObject(prevMeta) ? prevMeta : {};
    const meta = {};
    const seen = new Set();

    for (const it of items || []) {
      const k = keyOf(it);
      if (isDangerousKey(k) || seen.has(k)) continue;
      seen.add(k);
      const fp = fingerprint(it);
      const p = hasOwn(prev, k) ? prev[k] : null;
      meta[k] = p && !isGone(p) && p[1] === fp ? p : [first ? firstBase : nowMs, fp];
    }

    for (const k of Object.keys(prev)) {
      if (isDangerousKey(k) || seen.has(k)) continue;
      const p = prev[k];
      meta[k] = isGone(p) ? p : [nowMs, '', 1];
    }
    return meta;
  }

  function mergeList(local, remote, keyOf, opts) {
    const l = local || {};
    const r = remote || {};
    const o = opts || {};
    const lItems = new Map();
    const rItems = new Map();

    for (const it of l.items || []) {
      const k = keyOf(it);
      if (!isDangerousKey(k) && !lItems.has(k)) lItems.set(k, it);
    }
    for (const it of r.items || []) {
      const k = keyOf(it);
      if (!isDangerousKey(k) && !rItems.has(k)) rItems.set(k, it);
    }

    const lMeta = isPlainObject(l.meta) ? l.meta : {};
    const rMeta = isPlainObject(r.meta) ? r.meta : {};
    const allKeys = new Set([
      ...Object.keys(lMeta).filter((k) => !isDangerousKey(k)),
      ...Object.keys(rMeta).filter((k) => !isDangerousKey(k))
    ]);

    const meta = {};
    const pick = {};
    for (const k of allKeys) {
      const lm = hasOwn(lMeta, k) && isValidMetaTuple(lMeta[k]) ? lMeta[k] : null;
      const rm = hasOwn(rMeta, k) && isValidMetaTuple(rMeta[k]) ? rMeta[k] : null;
      const useRemote = Boolean(rm) && remoteWins(lm, rm) && (isGone(rm) || rItems.has(k));
      if (useRemote) {
        meta[k] = rm;
        pick[k] = 'r';
      } else if (lm) {
        meta[k] = lm;
        pick[k] = 'l';
      } else if (rm && (isGone(rm) || rItems.has(k))) {
        meta[k] = rm;
        pick[k] = 'r';
      }
    }

    const out = [];
    const placed = new Set();
    const take = (k) => {
      if (hasOwn(meta, k) && isGone(meta[k])) return;
      const it = pick[k] === 'r' ? rItems.get(k) : (lItems.has(k) ? lItems.get(k) : rItems.get(k));
      if (it !== undefined) out.push(it);
    };

    for (const k of lItems.keys()) {
      placed.add(k);
      take(k);
    }
    for (const k of rItems.keys()) {
      if (!placed.has(k)) {
        placed.add(k);
        take(k);
      }
    }

    let items = typeof o.sort === 'function' ? out.slice().sort(o.sort) : out;
    if (Number.isInteger(o.cap) && o.cap > 0) items = items.slice(0, o.cap);

    const prevArr = Array.isArray(l.items) ? l.items : [];
    const changed = items.length !== prevArr.length ||
      items.some((it, i) => fingerprint(it) !== fingerprint(prevArr[i]));
    return { items, meta, changed };
  }

  // Settings map: pass base = 0 for a joiner so pre-link defaults never overwrite the host's settings.
  function stampMap(prevMeta, values, nowMs, base) {
    const firstBase = typeof base === 'number' && Number.isFinite(base) ? base : 1;
    const first = !prevMeta;
    const prev = isPlainObject(prevMeta) ? prevMeta : {};
    const vals = isPlainObject(values) ? values : {};
    const meta = {};

    for (const k of Object.keys(vals)) {
      if (isDangerousKey(k)) continue;
      const v = vals[k];
      if (v === undefined) continue;
      const fp = v === null ? '' : fingerprint(v);
      const p = hasOwn(prev, k) ? prev[k] : null;
      meta[k] = p && !isGone(p) && p[1] === fp ? p : [first ? firstBase : nowMs, fp];
    }
    return meta;
  }

  function mergeMap(local, remote, opts) {
    const l = local || {};
    const r = remote || {};
    const o = opts || {};
    const onlySyncable = Boolean(o.onlySyncable);
    const values = {};
    const meta = {};
    const changedKeys = [];

    const lValues = isPlainObject(l.values) ? l.values : {};
    const lMeta = isPlainObject(l.meta) ? l.meta : {};
    const rValues = isPlainObject(r.values) ? r.values : {};
    const rMeta = isPlainObject(r.meta) ? r.meta : {};

    for (const k of Object.keys(lValues)) {
      if (isDangerousKey(k) || (onlySyncable && !isSyncableSettingKey(k))) continue;
      values[k] = lValues[k];
    }
    for (const k of Object.keys(lMeta)) {
      if (isDangerousKey(k) || (onlySyncable && !isSyncableSettingKey(k))) continue;
      if (isValidMetaTuple(lMeta[k])) meta[k] = lMeta[k];
    }

    for (const k of Object.keys(rMeta)) {
      if (isDangerousKey(k) || (onlySyncable && !isSyncableSettingKey(k))) continue;
      if (!hasOwn(rValues, k)) continue;
      const rm = rMeta[k];
      if (!isValidMetaTuple(rm)) continue;
      const lm = hasOwn(meta, k) ? meta[k] : null;
      if (!remoteWins(lm, rm)) continue;
      if (!isSafeSettingValue(k, rValues[k])) {
        continue;
      }
      meta[k] = rm;
      const hadKey = hasOwn(values, k);
      const prevFp = hadKey ? (values[k] === null ? '' : fingerprint(values[k])) : null;
      const nextFp = rValues[k] === null ? '' : fingerprint(rValues[k]);
      if (!hadKey || prevFp !== nextFp) {
        values[k] = rValues[k];
        changedKeys.push(k);
      }
    }

    return { values, meta, changedKeys, changed: changedKeys.length > 0 };
  }

  function mergeById(local, remote, skipId) {
    const out = {};
    if (isPlainObject(local)) {
      for (const id of Object.keys(local)) {
        if (isDangerousKey(id)) continue;
        out[id] = local[id];
      }
    }
    let changed = false;
    if (isPlainObject(remote)) {
      for (const id of Object.keys(remote)) {
        if (isDangerousKey(id) || id === skipId) continue;
        const r = remote[id];
        if (!isPlainObject(r) || typeof r.t !== 'number' || !Number.isFinite(r.t)) continue;
        const l = hasOwn(out, id) ? out[id] : null;
        if (!l || typeof l.t !== 'number' || !Number.isFinite(l.t) || r.t > l.t || (r.t === l.t && fingerprint(r) > fingerprint(l))) {
          if (!l || fingerprint(r) !== fingerprint(l)) {
            out[id] = r;
            changed = true;
          }
        }
      }
    }
    return { value: out, changed };
  }

  function pruneMeta(meta, nowMs, keepMs) {
    const maxAge = typeof keepMs === 'number' && Number.isFinite(keepMs) && keepMs > 0 ? keepMs : KEEP_TOMBSTONES_MS;
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const out = {};
    if (!isPlainObject(meta)) return out;
    for (const k of Object.keys(meta)) {
      if (isDangerousKey(k)) continue;
      const m = meta[k];
      if (!isValidMetaTuple(m)) continue;
      if (!isGone(m) || (now - m[0] < maxAge)) {
        out[k] = m;
      }
    }
    return out;
  }

  // --- Encore Listening Stats Merge (eclipse_listens_v1) ---
  function round2(n) {
    const v = Number(n);
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
  }

  function safeNonNeg(n) {
    const v = Number(n);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  }

  function normalizeHours24(arr) {
    const out = new Array(24).fill(0);
    if (Array.isArray(arr)) {
      for (let i = 0; i < 24; i++) {
        out[i] = round2(safeNonNeg(arr[i]));
      }
    }
    return out;
  }

  function sanitizeEncoreTrackMeta(raw) {
    if (!isPlainObject(raw)) return null;
    const url = typeof raw.u === 'string' ? stripSensitiveUrlQuery(raw.u) : '';
    const th = typeof raw.th === 'string' ? stripSensitiveUrlQuery(raw.th) : '';
    const idRaw = typeof raw.id === 'string' ? raw.id.trim().slice(0, 256) : '';
    const pRaw = typeof raw.p === 'string' ? raw.p.trim().slice(0, 64) : '';
    const dur = safeNonNeg(raw.d);
    return {
      t: typeof raw.t === 'string' ? raw.t.slice(0, 512) : '',
      a: typeof raw.a === 'string' ? raw.a.slice(0, 512) : '',
      th,
      id: idRaw,
      p: pRaw,
      u: url,
      d: dur > 0 ? Math.round(dur) : 0
    };
  }

  function validateEncoreDb(raw) {
    if (!isPlainObject(raw)) return { ok: false, reason: 'encore_not_object' };
    if (raw.v !== SCHEMA_VERSION) return { ok: false, reason: 'encore_bad_version' };
    if (!isPlainObject(raw.days)) return { ok: false, reason: 'encore_bad_days' };

    const dayKeys = Object.keys(raw.days);
    if (dayKeys.length > MAX_ENCORE_DAYS) return { ok: false, reason: 'encore_too_many_days' };
    for (const dKey of dayKeys) {
      if (isDangerousKey(dKey) || !DAY_KEY_RE.test(dKey)) return { ok: false, reason: 'encore_bad_day_key' };
      const bucket = raw.days[dKey];
      if (!isPlainObject(bucket)) return { ok: false, reason: 'encore_bad_bucket' };
      if (bucket.k !== undefined) {
        if (!isPlainObject(bucket.k)) return { ok: false, reason: 'encore_bad_bucket_k' };
        for (const tKey of Object.keys(bucket.k)) {
          if (isDangerousKey(tKey) || tKey.length > 512) return { ok: false, reason: 'encore_bad_track_key' };
          const pair = bucket.k[tKey];
          if (!Array.isArray(pair) || pair.length < 2) return { ok: false, reason: 'encore_bad_pair' };
          if (typeof pair[0] !== 'number' || !Number.isFinite(pair[0]) || pair[0] < 0) return { ok: false, reason: 'encore_bad_pair' };
          if (typeof pair[1] !== 'number' || !Number.isFinite(pair[1]) || pair[1] < 0) return { ok: false, reason: 'encore_bad_pair' };
        }
      }
      if (bucket.h !== undefined) {
        if (!Array.isArray(bucket.h) || bucket.h.length !== 24) return { ok: false, reason: 'encore_bad_hours' };
        for (let i = 0; i < 24; i++) {
          if (typeof bucket.h[i] !== 'number' || !Number.isFinite(bucket.h[i]) || bucket.h[i] < 0) {
            return { ok: false, reason: 'encore_bad_hours' };
          }
        }
      }
    }

    if (raw.tracks !== undefined) {
      if (!isPlainObject(raw.tracks)) return { ok: false, reason: 'encore_bad_tracks' };
      const trackKeys = Object.keys(raw.tracks);
      if (trackKeys.length > MAX_ENCORE_TRACKS) return { ok: false, reason: 'encore_too_many_tracks' };
      for (const tKey of trackKeys) {
        if (isDangerousKey(tKey) || tKey.length > 512) return { ok: false, reason: 'encore_bad_track_key' };
        const meta = raw.tracks[tKey];
        if (!isPlainObject(meta)) return { ok: false, reason: 'encore_bad_track_meta' };
        if (meta.u !== undefined && meta.u !== '' && (typeof meta.u !== 'string' || !isSafeUrl(meta.u))) {
          return { ok: false, reason: 'unsafe_url' };
        }
        if (meta.th !== undefined && meta.th !== '' && (typeof meta.th !== 'string' || !isSafeUrl(meta.th))) {
          return { ok: false, reason: 'unsafe_url' };
        }
      }
    }

    if (raw.old !== undefined) {
      if (!isPlainObject(raw.old)) return { ok: false, reason: 'encore_bad_old' };
      if (raw.old.k !== undefined) {
        if (!isPlainObject(raw.old.k)) return { ok: false, reason: 'encore_bad_old_k' };
        for (const tKey of Object.keys(raw.old.k)) {
          if (isDangerousKey(tKey) || tKey.length > 512) return { ok: false, reason: 'encore_bad_track_key' };
          const pair = raw.old.k[tKey];
          if (!Array.isArray(pair) || pair.length < 2) return { ok: false, reason: 'encore_bad_pair' };
          if (typeof pair[0] !== 'number' || !Number.isFinite(pair[0]) || pair[0] < 0) return { ok: false, reason: 'encore_bad_pair' };
          if (typeof pair[1] !== 'number' || !Number.isFinite(pair[1]) || pair[1] < 0) return { ok: false, reason: 'encore_bad_pair' };
        }
      }
      if (raw.old.h !== undefined) {
        if (!Array.isArray(raw.old.h) || raw.old.h.length !== 24) return { ok: false, reason: 'encore_bad_hours' };
        for (let i = 0; i < 24; i++) {
          if (typeof raw.old.h[i] !== 'number' || !Number.isFinite(raw.old.h[i]) || raw.old.h[i] < 0) {
            return { ok: false, reason: 'encore_bad_hours' };
          }
        }
      }
      if (raw.old.days !== undefined && (typeof raw.old.days !== 'number' || !Number.isFinite(raw.old.days) || raw.old.days < 0)) {
        return { ok: false, reason: 'encore_bad_old_days' };
      }
      if (raw.old.secs !== undefined && (typeof raw.old.secs !== 'number' || !Number.isFinite(raw.old.secs) || raw.old.secs < 0)) {
        return { ok: false, reason: 'encore_bad_old_secs' };
      }
    }
    return { ok: true, reason: null };
  }

  function normalizeEncoreDb(raw) {
    const db = { v: SCHEMA_VERSION, tracks: {}, days: {} };
    if (!isPlainObject(raw) || raw.v !== SCHEMA_VERSION || !isPlainObject(raw.days)) return db;

    if (isPlainObject(raw.tracks)) {
      for (const tKey of Object.keys(raw.tracks)) {
        if (isDangerousKey(tKey) || tKey.length > 512) continue;
        const cleaned = sanitizeEncoreTrackMeta(raw.tracks[tKey]);
        if (cleaned) db.tracks[tKey] = cleaned;
      }
    }
    for (const dKey of Object.keys(raw.days)) {
      if (isDangerousKey(dKey) || !DAY_KEY_RE.test(dKey)) continue;
      const bucket = raw.days[dKey];
      if (!isPlainObject(bucket)) continue;
      const kMap = {};
      if (isPlainObject(bucket.k)) {
        for (const tKey of Object.keys(bucket.k)) {
          if (isDangerousKey(tKey) || tKey.length > 512) continue;
          const pair = bucket.k[tKey];
          if (!Array.isArray(pair) || pair.length < 2) continue;
          kMap[tKey] = [Math.max(0, Math.floor(safeNonNeg(pair[0]))), round2(safeNonNeg(pair[1]))];
        }
      }
      db.days[dKey] = { k: kMap, h: normalizeHours24(bucket.h) };
    }
    if (isPlainObject(raw.old)) {
      const oldK = {};
      if (isPlainObject(raw.old.k)) {
        for (const tKey of Object.keys(raw.old.k)) {
          if (isDangerousKey(tKey) || tKey.length > 512) continue;
          const pair = raw.old.k[tKey];
          if (!Array.isArray(pair) || pair.length < 2) continue;
          oldK[tKey] = [Math.max(0, Math.floor(safeNonNeg(pair[0]))), round2(safeNonNeg(pair[1]))];
        }
      }
      db.old = {
        k: oldK,
        h: normalizeHours24(raw.old.h),
        days: Math.max(0, Math.floor(safeNonNeg(raw.old.days))),
        secs: round2(safeNonNeg(raw.old.secs))
      };
    }
    if (raw.imported === true) db.imported = true;
    return db;
  }

  function mergeEncoreTrackMeta(a, b) {
    if (!a) return b;
    if (!b) return a;
    const pickStr = (x, y) => {
      if (!x) return y;
      if (!y) return x;
      return y > x ? y : x;
    };
    return {
      t: pickStr(a.t, b.t),
      a: pickStr(a.a, b.a),
      th: pickStr(a.th, b.th),
      id: pickStr(a.id, b.id),
      p: pickStr(a.p, b.p),
      u: pickStr(a.u, b.u),
      d: Math.max(a.d || 0, b.d || 0)
    };
  }

  // Element-wise max per day/track/hour guarantees idempotent, commutative, non-destructive merges.
  function mergeEncoreStats(localDb, remoteDb) {
    const l = normalizeEncoreDb(localDb);
    const r = normalizeEncoreDb(remoteDb);
    const merged = { v: SCHEMA_VERSION, tracks: {}, days: {} };

    const trackKeys = new Set([...Object.keys(l.tracks), ...Object.keys(r.tracks)]);
    for (const tk of Array.from(trackKeys).sort()) {
      merged.tracks[tk] = mergeEncoreTrackMeta(
        hasOwn(l.tracks, tk) ? l.tracks[tk] : null,
        hasOwn(r.tracks, tk) ? r.tracks[tk] : null
      );
    }

    const dayKeys = new Set([...Object.keys(l.days), ...Object.keys(r.days)]);
    for (const dk of Array.from(dayKeys).sort()) {
      const lb = hasOwn(l.days, dk) ? l.days[dk] : { k: {}, h: new Array(24).fill(0) };
      const rb = hasOwn(r.days, dk) ? r.days[dk] : { k: {}, h: new Array(24).fill(0) };
      const kMap = {};
      const kKeys = new Set([...Object.keys(lb.k), ...Object.keys(rb.k)]);
      for (const tk of Array.from(kKeys).sort()) {
        const lp = hasOwn(lb.k, tk) ? lb.k[tk] : [0, 0];
        const rp = hasOwn(rb.k, tk) ? rb.k[tk] : [0, 0];
        kMap[tk] = [Math.max(lp[0], rp[0]), round2(Math.max(lp[1], rp[1]))];
      }
      const h = new Array(24);
      for (let i = 0; i < 24; i++) h[i] = round2(Math.max(lb.h[i], rb.h[i]));
      merged.days[dk] = { k: kMap, h };
    }

    if (l.old || r.old) {
      const lo = l.old || { k: {}, h: new Array(24).fill(0), days: 0, secs: 0 };
      const ro = r.old || { k: {}, h: new Array(24).fill(0), days: 0, secs: 0 };
      const oldK = {};
      const oldKeys = new Set([...Object.keys(lo.k), ...Object.keys(ro.k)]);
      for (const tk of Array.from(oldKeys).sort()) {
        const lp = hasOwn(lo.k, tk) ? lo.k[tk] : [0, 0];
        const rp = hasOwn(ro.k, tk) ? ro.k[tk] : [0, 0];
        oldK[tk] = [Math.max(lp[0], rp[0]), round2(Math.max(lp[1], rp[1]))];
      }
      const oldH = new Array(24);
      for (let i = 0; i < 24; i++) oldH[i] = round2(Math.max(lo.h[i], ro.h[i]));
      merged.old = {
        k: oldK,
        h: oldH,
        days: Math.max(lo.days, ro.days),
        secs: round2(Math.max(lo.secs, ro.secs))
      };
    }

    if (l.imported === true || r.imported === true) merged.imported = true;
    const changed = canonicalStringify(merged) !== canonicalStringify(l);
    return { db: merged, changed };
  }

  // --- Continue-Listening Merge ---
  function sanitizeNpEntry(entry) {
    if (!isPlainObject(entry) || typeof entry.t !== 'number' || !Number.isFinite(entry.t) || entry.t <= 0) {
      return null;
    }
    const clean = { t: entry.t };
    if (typeof entry.pos === 'number' && Number.isFinite(entry.pos) && entry.pos >= 0) clean.pos = entry.pos;
    if (typeof entry.playing === 'boolean') clean.playing = entry.playing;
    if (typeof entry.dismissed === 'boolean') clean.dismissed = entry.dismissed;
    if (typeof entry.deviceId === 'string' && isValidDeviceId(entry.deviceId)) clean.deviceId = entry.deviceId;
    if (isPlainObject(entry.track)) {
      const tr = entry.track;
      const trackOut = {};
      if (typeof tr.id === 'string') trackOut.id = tr.id.slice(0, 256);
      if (typeof tr.videoId === 'string' && isValidYtId(tr.videoId)) trackOut.videoId = tr.videoId;
      if (typeof tr.title === 'string') trackOut.title = tr.title.slice(0, 512);
      if (typeof tr.artist === 'string') trackOut.artist = tr.artist.slice(0, 512);
      if (typeof tr.duration === 'number' && Number.isFinite(tr.duration) && tr.duration >= 0) trackOut.duration = tr.duration;
      if (typeof tr.url === 'string' && isSafeTrackRef(tr.url)) trackOut.url = tr.url.trim();
      if (typeof tr.thumbnail === 'string' && isSafeUrl(tr.thumbnail)) trackOut.thumbnail = tr.thumbnail.trim();
      if (typeof tr.cover === 'string' && isSafeUrl(tr.cover)) trackOut.cover = tr.cover.trim();
      clean.track = trackOut;
    } else if (entry.track === null) {
      clean.track = null;
    }
    return clean;
  }

  function mergeContinueListening(localNp, remoteNp, nowMs, dismissedAtMs, opts) {
    const o = opts || {};
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const withinMs = typeof o.withinMs === 'number' && Number.isFinite(o.withinMs) && o.withinMs > 0 ? o.withinMs : CONTINUE_WITHIN_MS;
    const dismissForMs = typeof o.dismissForMs === 'number' && Number.isFinite(o.dismissForMs) && o.dismissForMs > 0 ? o.dismissForMs : DISMISS_FOR_MS;
    const localDismiss = typeof dismissedAtMs === 'number' && Number.isFinite(dismissedAtMs) && dismissedAtMs > 0 ? dismissedAtMs : 0;

    const l = sanitizeNpEntry(localNp);
    const r = sanitizeNpEntry(remoteNp);
    const isFresh = (entry) => Boolean(entry && entry.t <= now + MAX_PROOF_SKEW_MS && (now - entry.t) < withinMs);

    const lOk = isFresh(l);
    const rOk = isFresh(r);

    let winner = null;
    if (lOk && rOk) {
      if (r.t > l.t) winner = r;
      else if (r.t < l.t) winner = l;
      else winner = fingerprint(r) > fingerprint(l) ? r : l;
    } else if (rOk) {
      winner = r;
    } else if (lOk) {
      winner = l;
    }

    if (!winner) {
      return { value: null, dismissed: false, changed: l !== null };
    }

    if (winner.dismissed === true) {
      return { value: null, dismissed: true, changed: Boolean(l && !l.dismissed) };
    }

    const dismissActive = localDismiss > 0 && (now - localDismiss) < dismissForMs;
    if (dismissActive && winner.t <= localDismiss) {
      return { value: null, dismissed: true, changed: false };
    }

    const changed = !l || fingerprint(winner) !== fingerprint(l);
    return { value: winner, dismissed: false, changed };
  }

  // --- Strict Message Schema & Payload Validator ---
  function validateUrlsInObject(obj, depth) {
    if (depth > 8) return false;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        if (!validateUrlsInObject(obj[i], depth + 1)) return false;
      }
      return true;
    }
    if (!isPlainObject(obj)) return true;
    for (const k of Object.keys(obj)) {
      if (isDangerousKey(k)) return false;
      const v = obj[k];
      if (URL_FIELD_NAMES.has(k)) {
        if (v !== null && v !== undefined && v !== '') {
          if (typeof v !== 'string') return false;
          if (k === 'url' || k === 'u') {
            if (!isSafeTrackRef(v)) return false;
          } else if (!isSafeUrl(v)) {
            return false;
          }
        }
      } else if (typeof v === 'object' && v !== null) {
        if (!validateUrlsInObject(v, depth + 1)) return false;
      }
    }
    return true;
  }

  function validateMetaMap(metaMap) {
    if (!isPlainObject(metaMap)) return false;
    for (const k of Object.keys(metaMap)) {
      if (isDangerousKey(k)) return false;
      if (!isValidMetaTuple(metaMap[k])) return false;
    }
    return true;
  }

  function validateDeltaPayload(msg, opts) {
    const maxPlaylists = Number.isInteger(opts.maxPlaylists) && opts.maxPlaylists > 0 ? opts.maxPlaylists : MAX_PLAYLISTS;
    const maxTracksPerPlaylist = Number.isInteger(opts.maxTracksPerPlaylist) && opts.maxTracksPerPlaylist > 0
      ? opts.maxTracksPerPlaylist
      : MAX_TRACKS_PER_PLAYLIST;
    const maxHistoryItems = Number.isInteger(opts.maxHistoryItems) && opts.maxHistoryItems > 0 ? opts.maxHistoryItems : MAX_HISTORY_ITEMS;
    const maxListItems = Number.isInteger(opts.maxListItems) && opts.maxListItems > 0 ? opts.maxListItems : MAX_LIST_ITEMS;
    const maxSettingsBytes = Number.isInteger(opts.maxSettingsBytes) && opts.maxSettingsBytes > 0 ? opts.maxSettingsBytes : MAX_SETTINGS_BYTES;

    if (msg.lists !== undefined) {
      if (!isPlainObject(msg.lists)) return 'invalid_lists';
      for (const name of Object.keys(msg.lists)) {
        if (isDangerousKey(name) || !SYNC_LIST_NAME_SET.has(name)) return 'unknown_list';
        const section = msg.lists[name];
        if (!isPlainObject(section)) return 'invalid_list_section';
        if (!Array.isArray(section.items)) return 'invalid_list_items';

        if (name === 'playlists') {
          if (section.items.length > maxPlaylists) return 'too_many_playlists';
          for (const pl of section.items) {
            if (!isPlainObject(pl)) return 'invalid_playlist';
            const tracks = pl.tracks !== undefined ? pl.tracks : pl.songs;
            if (tracks !== undefined) {
              if (!Array.isArray(tracks)) return 'invalid_playlist_tracks';
              if (tracks.length > maxTracksPerPlaylist) return 'too_many_tracks';
            }
            if (!validateUrlsInObject(pl, 0)) return 'unsafe_url';
          }
        } else if (name === 'history') {
          if (section.items.length > maxHistoryItems) return 'too_many_history_items';
          if (!validateUrlsInObject(section.items, 0)) return 'unsafe_url';
        } else {
          if (section.items.length > maxListItems) return 'too_many_items';
          if (!validateUrlsInObject(section.items, 0)) return 'unsafe_url';
        }

        if (section.meta !== undefined && !validateMetaMap(section.meta)) return 'invalid_meta';
      }
    }

    if (msg.settings !== undefined) {
      if (!isPlainObject(msg.settings)) return 'invalid_settings';
      const values = msg.settings.values !== undefined ? msg.settings.values : msg.settings;
      if (!isPlainObject(values)) return 'invalid_settings';
      try {
        if (utf8ByteLength(JSON.stringify(values)) > maxSettingsBytes) return 'settings_too_large';
      } catch (_) {
        return 'invalid_settings';
      }
      for (const key of Object.keys(values)) {
        if (isDangerousKey(key)) return 'invalid_setting_key';
        if (isExcludedSyncKey(key)) return 'excluded_setting_key';
        if (!isSyncableSettingKey(key)) return 'disallowed_setting_key';
        if (!isSafeSettingValue(key, values[key])) {
          return 'unsafe_url';
        }
      }
      if (msg.settings.meta !== undefined && !validateMetaMap(msg.settings.meta)) return 'invalid_meta';
    }

    return null;
  }

  function validateMessage(rawMsg, opts) {
    const o = opts || {};
    const maxBytes = Number.isInteger(o.maxBytes) && o.maxBytes > 0 ? o.maxBytes : MAX_MESSAGE_BYTES;
    const allowUnpairedTypes = Array.isArray(o.allowUnpairedTypes) ? o.allowUnpairedTypes : DEFAULT_ALLOW_UNPAIRED_TYPES;

    let msg = rawMsg;
    if (typeof rawMsg === 'string') {
      if (utf8ByteLength(rawMsg) > maxBytes) return { ok: false, value: null, reason: 'message_too_large' };
      try {
        msg = JSON.parse(rawMsg);
      } catch (_) {
        return { ok: false, value: null, reason: 'invalid_json' };
      }
    } else {
      let serialized;
      try {
        serialized = JSON.stringify(rawMsg);
      } catch (_) {
        return { ok: false, value: null, reason: 'invalid_json' };
      }
      if (typeof serialized !== 'string' || utf8ByteLength(serialized) > maxBytes) {
        return { ok: false, value: null, reason: 'message_too_large' };
      }
    }

    if (!isPlainObject(msg)) return { ok: false, value: null, reason: 'not_object' };
    if (msg.v !== SCHEMA_VERSION) return { ok: false, value: null, reason: 'bad_version' };
    if (typeof msg.type !== 'string' || !ALLOWED_MESSAGE_TYPE_SET.has(msg.type)) {
      return { ok: false, value: null, reason: 'unknown_type' };
    }
    if (!isValidGroupId(msg.groupId)) return { ok: false, value: null, reason: 'invalid_group_id' };
    if (o.expectedGroupId !== undefined && o.expectedGroupId !== null && msg.groupId !== o.expectedGroupId) {
      return { ok: false, value: null, reason: 'group_mismatch' };
    }
    if (!isValidDeviceId(msg.deviceId)) return { ok: false, value: null, reason: 'invalid_device_id' };
    if (msg.peerId !== undefined && !isValidPeerId(msg.peerId)) return { ok: false, value: null, reason: 'invalid_peer_id' };
    if (typeof msg.ts !== 'number' || !Number.isFinite(msg.ts) || msg.ts < 0) {
      return { ok: false, value: null, reason: 'invalid_timestamp' };
    }

    if (o.pairedDeviceIds !== undefined && o.pairedDeviceIds !== null && !allowUnpairedTypes.includes(msg.type)) {
      if (!isDevicePaired(o.pairedDeviceIds, msg.deviceId)) {
        return { ok: false, value: null, reason: 'unpaired_peer' };
      }
    }

    if (msg.type === 'hello') {
      if (!isValidNonce(msg.nonce)) return { ok: false, value: null, reason: 'invalid_nonce' };
      if (msg.name !== undefined && (typeof msg.name !== 'string' || msg.name.length > 128)) {
        return { ok: false, value: null, reason: 'invalid_name' };
      }
    } else if (msg.type === 'proof') {
      if (!isValidPeerId(msg.peerId)) return { ok: false, value: null, reason: 'invalid_peer_id' };
      if (!isValidNonce(msg.nonce)) return { ok: false, value: null, reason: 'invalid_nonce' };
      if (typeof msg.timestampMs !== 'number' || !Number.isFinite(msg.timestampMs) || msg.timestampMs <= 0) {
        return { ok: false, value: null, reason: 'invalid_timestamp' };
      }
      if (!isValidProof(msg.proof)) return { ok: false, value: null, reason: 'invalid_proof' };
    } else if (msg.type === 'proof-ack') {
      if (!isValidNonce(msg.nonce)) return { ok: false, value: null, reason: 'invalid_nonce' };
      if (typeof msg.ok !== 'boolean') return { ok: false, value: null, reason: 'invalid_proof_ack' };
      if (msg.proof !== undefined && !isValidProof(msg.proof)) return { ok: false, value: null, reason: 'invalid_proof' };
    } else if (msg.type === 'bye') {
      if (msg.reason !== undefined && (typeof msg.reason !== 'string' || msg.reason.length > 128)) {
        return { ok: false, value: null, reason: 'invalid_reason' };
      }
      if (msg.nonce !== undefined && !isValidNonce(msg.nonce)) return { ok: false, value: null, reason: 'invalid_nonce' };
      if (msg.proof !== undefined && !isValidProof(msg.proof)) return { ok: false, value: null, reason: 'invalid_proof' };
    } else if (msg.type === 'ack') {
      const hasAckId = typeof msg.ackId === 'string' && msg.ackId.length > 0 && msg.ackId.length <= 128;
      const hasSeq = typeof msg.seq === 'number' && Number.isInteger(msg.seq) && msg.seq >= 0;
      if (!hasAckId && !hasSeq) return { ok: false, value: null, reason: 'invalid_ack' };
    } else if (msg.type === 'np') {
      if (msg.np !== null) {
        if (!isPlainObject(msg.np) || typeof msg.np.t !== 'number' || !Number.isFinite(msg.np.t) || msg.np.t <= 0) {
          return { ok: false, value: null, reason: 'invalid_np' };
        }
        if (!validateUrlsInObject(msg.np, 0)) return { ok: false, value: null, reason: 'unsafe_url' };
      }
    } else if (msg.type === 'listens') {
      const res = validateEncoreDb(msg.listens);
      if (!res.ok) return { ok: false, value: null, reason: res.reason };
    } else if (msg.type === 'delta') {
      const err = validateDeltaPayload(msg, o);
      if (err) return { ok: false, value: null, reason: err };
    }

    return { ok: true, value: msg, reason: null };
  }

  // --- Profile-Isolated Sync State & Secret-Redacting Logs ---
  function createSyncState(profileId, opts) {
    if (!isValidProfileId(profileId)) {
      throw new TypeError('Invalid profileId');
    }
    const o = opts || {};
    const nowMs = typeof o.nowMs === 'number' && Number.isFinite(o.nowMs) ? o.nowMs : Date.now();
    const deviceId = o.deviceId !== undefined ? o.deviceId : generateDeviceId(o);
    if (!isValidDeviceId(deviceId)) throw new TypeError('Invalid deviceId');

    const group = o.group !== undefined ? {
      id: o.group.id,
      secret: o.group.secret,
      createdAtMs: typeof o.group.createdAtMs === 'number' && Number.isFinite(o.group.createdAtMs) ? o.group.createdAtMs : nowMs
    } : createGroup(o);

    if (!isValidGroupId(group.id)) throw new TypeError('Invalid groupId');
    if (!isValidGroupSecret(group.secret)) throw new TypeError('Invalid groupSecret');

    return {
      v: SCHEMA_VERSION,
      profileId,
      deviceId,
      group,
      peers: {},
      meta: {
        playlists: {},
        favorites: {},
        albums: {},
        artists: {},
        history: {},
        settings: {}
      },
      replayCache: new NonceReplayCache(o.replayCacheOpts),
      createdAtMs: nowMs
    };
  }

  function canAcceptMessageForState(state, rawMsg, opts) {
    if (!isPlainObject(state) || !isValidProfileId(state.profileId) || !isPlainObject(state.group)) {
      return { ok: false, value: null, reason: 'invalid_state' };
    }
    const paired = new Set();
    if (isPlainObject(state.peers)) {
      for (const id of Object.keys(state.peers)) {
        if (isDangerousKey(id) || !isValidDeviceId(id)) continue;
        const p = state.peers[id];
        if (p && !p.del) paired.add(id);
      }
    }
    const mergedOpts = Object.assign({}, opts || {}, {
      expectedGroupId: state.group.id,
      pairedDeviceIds: paired
    });
    return validateMessage(rawMsg, mergedOpts);
  }

  function shouldRedactKey(key) {
    if (typeof key !== 'string') return false;
    const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, '').replace(/_/g, '');
    if (REDACT_NORMALIZED_KEYS.has(normalized)) return true;
    return REDACT_KEY_SUFFIX_RE.test(key);
  }

  function redactForLog(input, seen) {
    if (input === null || input === undefined) return input;
    const t = typeof input;
    if (t === 'string' || t === 'number' || t === 'boolean') return input;
    if (t === 'bigint') return input.toString();
    if (t === 'function' || t === 'symbol') return '[NonSerializable]';
    if (input instanceof Date) return Number.isFinite(input.getTime()) ? input.toISOString() : '[InvalidDate]';
    if (input instanceof RegExp) return input.toString();

    const tracker = seen || new WeakSet();
    if (tracker.has(input)) return '[Circular]';
    tracker.add(input);
    try {
      if (input instanceof Error) {
        return {
          name: input.name,
          message: input.message
        };
      }
      if (Array.isArray(input)) {
        return input.map((item) => redactForLog(item, tracker));
      }
      const out = {};
      for (const key of Object.keys(input)) {
        if (isDangerousKey(key)) continue;
        if (shouldRedactKey(key)) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = redactForLog(input[key], tracker);
        }
      }
      return out;
    } finally {
      tracker.delete(input);
    }
  }

  return Object.freeze({
    // Constants
    SCHEMA_VERSION,
    LINK_CODE_LEN,
    LINK_CODE_TTL_MS,
    KEEP_TOMBSTONES_MS,
    CONTINUE_WITHIN_MS,
    DISMISS_FOR_MS,
    MAX_PROOF_SKEW_MS,
    MAX_NONCE_CACHE_SIZE,
    MAX_MESSAGE_BYTES,
    MAX_PLAYLISTS,
    MAX_TRACKS_PER_PLAYLIST,
    MAX_HISTORY_ITEMS,
    MAX_LIST_ITEMS,
    MAX_SETTINGS_BYTES,
    CODE_CHARS,
    ALLOWED_MESSAGE_TYPES,
    SYNC_LIST_DEFS,
    SYNC_LIST_NAMES,
    SYNC_SPECIAL_KEYS,
    SYNC_SETTINGS_ALLOWLIST,
    EXCLUDED_SYNC_KEYS,
    // Low-level crypto & hashing
    utf8ByteLength,
    hash,
    fingerprint,
    canonicalStringify,
    sha256,
    hmacSha256Hex,
    constantTimeEqualBytes,
    constantTimeEqualHex,
    // Validators & allowlists
    isValidDeviceId,
    isValidGroupId,
    isValidGroupSecret,
    isValidNonce,
    isValidProof,
    isValidPeerId,
    isValidProfileId,
    isValidYtId,
    normalizeLinkCode,
    isValidLinkCode,
    isSafeUrl,
    isSafeTrackRef,
    stripSensitiveUrlQuery,
    resolveCanonicalListName,
    resolveStorageKey,
    isExcludedSyncKey,
    isSyncableSettingKey,
    filterSyncSettings,
    // Identity, pairing & proofs
    generateLinkCode,
    createLinkCodeRecord,
    isLinkCodeExpired,
    generateGroupId,
    generateGroupSecret,
    generateDeviceId,
    generateNonce,
    createGroup,
    shouldInitiateConnection,
    NonceReplayCache,
    computeProof,
    verifyProof,
    // Conflict resolution & tombstones
    isGone,
    remoteWins,
    stampList,
    mergeList,
    stampMap,
    mergeMap,
    mergeById,
    pruneMeta,
    // Encore & continue-listening merges
    validateEncoreDb,
    mergeEncoreStats,
    mergeContinueListening,
    // Message schema validation
    validateMessage,
    // Profile state & log redaction
    createSyncState,
    canAcceptMessageForState,
    redactForLog
  });
}));
