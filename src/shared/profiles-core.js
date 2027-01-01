// src/shared/profiles-core.js
// JavaScript (UMD) / src/shared/profiles-core.js / Node.js & Browser Renderer / Eclipse PC
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.EclipseProfilesCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  const LIST_KEY = 'eclipse_profiles';
  const ACTIVE_KEY = 'eclipse_profile_active';
  const PREFIX = 'eclipse_p:';
  const DEFAULT_ID = 'default';
  const ID_RE = /^[a-z0-9]{4,16}$/;
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const MAX_NAME_LEN = 24;
  const MAX_EMOJI_LEN = 16;
  const DEFAULT_COLOR = '#8b5cf6';
  const DEFAULT_EMOJI = '🎧';
  const DEFAULT_NAME = 'Default';
  const BACKUP_VERSION = 1;
  const BACKUP_FORMAT = 'eclipse-profile-backup';
  const BACKUP_MAX_BYTES = 8 * 1024 * 1024;
  const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);

  const PROFILE_COLORS = Object.freeze([
    '#8b5cf6',
    '#ec4899',
    '#06b6d4',
    '#10b981',
    '#f59e0b',
    '#ef4444'
  ]);

  const PROFILE_ICONS = Object.freeze([
    'headphones', 'music', 'moon', 'spark', 'flame', 'night-sky',
    'piano', 'guitar', 'microphone', 'coffee', 'heart', 'waves'
  ]);

  const LEGACY_EMOJI_TO_ICON = Object.freeze({
    '🎧': 'headphones',
    '🎵': 'music',
    '🌙': 'moon',
    '⚡': 'spark',
    '🔥': 'flame',
    '🌌': 'night-sky',
    '🎹': 'piano',
    '🎸': 'guitar',
    '🎙️': 'microphone',
    '🎙': 'microphone',
    '☕': 'coffee',
    '💜': 'heart',
    '🌊': 'waves'
  });

  function normalizeProfileIcon(value) {
    if (typeof value !== 'string') return 'headphones';
    const trimmed = value.trim();
    if (PROFILE_ICONS.includes(trimmed)) return trimmed;
    if (Object.prototype.hasOwnProperty.call(LEGACY_EMOJI_TO_ICON, trimmed)) {
      return LEGACY_EMOJI_TO_ICON[trimmed];
    }
    return 'headphones';
  }

  // Explicit PC device-shared allowlist. Anything NOT listed here or matching
  // DEVICE_PREFIXES belongs exclusively to the active profile.
  const DEVICE_KEYS = new Set([
    LIST_KEY,
    ACTIVE_KEY,
    'eclipse_perf_mode',
    'eclipse_global_media_keys',
    'eclipse_tray_on_close',
    'eclipse_audio_output_device',
    'eclipse_stream_timeout_sec',
    'eclipse_auto_cache',
    'eclipse_download_dir',
    'eclipse_data_saver',
    'eclipse_proxy_active_id',
    'eclipse_proxy_enabled',
    'eclipse_proxy_list',
    'eclipse_app_icon',
    'eclipse_ignored_update_ver',
    'eclipse_scale_rebased_v2',
    'eclipse_user_initialized_v1',
    'eclipse_ctx_tip_v2',
    'eclipse_donate_dismissed',
    'eclipse_donate_last_prompt',
    'eclipse_lan_last_device',
    'eclipse_discord_client_id',
    'devsize_discord_rpc',
    'eclipse_removed_local_paths',
    'eclipse_local_files',
    'devsize_local_files',
    'eclipse_local_tracks',
    'devsize_local_tracks',
    'eclipse_holiday_seen',
    'eclipse_new_seen'
  ]);

  const DEVICE_PREFIXES = Object.freeze([
    'eclipse_audio_analysis_',
    'eclipse_secret_',
    'eclipse_i18n_cache_',
    'eclipse_discord_'
  ]);

  // Secret and sync keys excluded from portable backups and filtered on legacy import.
  const SECRET_EXACT_KEYS = new Set([
    'eclipse_lastfm_sk',
    'eclipse_lastfm_apikey',
    'eclipse_lastfm_apisecret',
    'eclipse_listenbrainz_token',
    'yt_cookie',
    'yt_cookies',
    'google_oauth',
    'ytm_tv_oauth',
    'eclipse_oauth_token',
    'eclipse_auth_token'
  ]);

  const SECRET_PREFIXES = Object.freeze([
    'eclipse_secret_',
    'eclipse_sync_'
  ]);

  const SECRET_KEY_RE = /(?:_sk|_token|_apikey|_apisecret|_secret|_password|_cookie|_cookies|_oauth|access_token|refresh_token|client_secret|session_key|api_key|api_secret|bearer)$/i;

  // Explicit allowlist of non-secret profile-owned keys permitted in v1 portable backups.
  const BACKUP_ALLOWLIST_KEYS = new Set([
    'devsize_playlists',
    'devsize_favorites',
    'eclipse_saved_albums',
    'devsize_history',
    'eclipse_deleted_album_keys',
    'eclipse_deleted_ytm_playlists',
    'eclipse_favorite_artists',
    'eclipse_unfollowed_artists',
    'eclipse_pinned_tracks',
    'eclipse_sidebar_pinned_tracks',
    'eclipse_pinned_playlists',
    'eclipse_listens_v1',
    'eclipse_top_moments',
    'eclipse_top_moments_v1',
    'eclipse_blocked_tracks',
    'eclipse_blocked_audio_sources',
    'eclipse_track_renames',
    'eclipse_track_trims',
    'eclipse_queue_state',
    'eclipse_search_history_v2',
    'eclipse_user_nickname',
    'eclipse_user_avatar',
    'devsize_custom_presets',
    'eclipse_custom_eq_presets',
    'eclipse_smart_playlists',
    'eclipse_playback_settings',
    'eclipse_ui_lang',
    'eclipse_theme_mode',
    'eclipse_theme_preset',
    'eclipse_accent_color',
    'eclipse_custom_color',
    'eclipse_theme_hue',
    'eclipse_theme_intensity',
    'eclipse_theme_brightness',
    'eclipse_palette_style',
    'eclipse_corner_radius',
    'eclipse_ui_alpha',
    'eclipse_canvas_ui_alpha',
    'eclipse_text_alpha',
    'eclipse_font_scale',
    'eclipse_ui_scale',
    'eclipse_interface_font',
    'eclipse_icon_pack',
    'eclipse_search_pos',
    'eclipse_engine_api',
    'eclipse_compact_engine_btns',
    'eclipse_hide_engine_btns',
    'eclipse_hide_titlebar',
    'eclipse_autohide_timestamps',
    'eclipse_no_hand_cursor',
    'eclipse_classic_sidebar',
    'eclipse_home_layout',
    'eclipse_sidebar_order',
    'eclipse_audio_quality',
    'eclipse_crossfade',
    'eclipse_normalize',
    'eclipse_skip_silence',
    'eclipse_sponsorblock',
    'eclipse_automix_dj',
    'eclipse_prefer_official_audio',
    'eclipse_smooth_presets',
    'eclipse_persist_sound_settings',
    'eclipse_wavy_progress',
    'eclipse_progress_knob',
    'eclipse_progress_bg',
    'eclipse_bar_wave',
    'eclipse_bar_viz_opacity',
    'eclipse_bar_viz_sens',
    'eclipse_bar_viz_smooth',
    'eclipse_viz_connected',
    'eclipse_m3_cover',
    'eclipse_m3_hero_covers',
    'eclipse_explicit_tag',
    'eclipse_tr_enabled',
    'eclipse_tr_lang',
    'eclipse_tr_auto',
    'eclipse_lyrics_ease',
    'eclipse_lyrics_speed',
    'eclipse_lyrics_source',
    'eclipse_word_source',
    'eclipse_lyrics_wordstyle',
    'eclipse_lyrics_tightness',
    'eclipse_lyrics_autoscroll',
    'eclipse_online_lyrics',
    'eclipse_karaoke_words',
    'eclipse_mesh_gradient',
    'eclipse_mesh_brightness',
    'eclipse_mesh_cover_color',
    'eclipse_mesh_follow_intensity',
    'eclipse_cover_bg',
    'eclipse_cover_bg_brightness',
    'eclipse_bg_opacity',
    'eclipse_bg_blur',
    'eclipse_track_banners',
    'eclipse_banner_fit',
    'eclipse_banner_blur',
    'eclipse_banner_opacity',
    'eclipse_banner_fade',
    'eclipse_reduce_motion',
    'eclipse_like_album_tracks',
    'eclipse_show_albums',
    'eclipse_show_local',
    'eclipse_search_artists'
  ]);

  function hasOwn(obj, key) {
    return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
  }

  function validId(id) {
    if (typeof id !== 'string') return false;
    if (FORBIDDEN_IDS.has(id)) return false;
    if (id === DEFAULT_ID) return true;
    return ID_RE.test(id);
  }

  function assertValidId(id) {
    if (!validId(id)) {
      const err = new Error('Invalid profile ID');
      err.code = 'INVALID_PROFILE_ID';
      throw err;
    }
    return id;
  }

  function isDeviceKey(key) {
    const k = String(key || '');
    if (DEVICE_KEYS.has(k)) return true;
    for (let i = 0; i < DEVICE_PREFIXES.length; i++) {
      if (k.startsWith(DEVICE_PREFIXES[i])) return true;
    }
    return false;
  }

  function isSecretKey(key) {
    const k = String(key || '');
    const lower = k.toLowerCase();
    if (SECRET_EXACT_KEYS.has(lower)) return true;
    for (let i = 0; i < SECRET_PREFIXES.length; i++) {
      if (lower.startsWith(SECRET_PREFIXES[i])) return true;
    }
    return SECRET_KEY_RE.test(k);
  }

  function isBackupAllowedKey(key) {
    const k = String(key || '');
    if (!k || FORBIDDEN_IDS.has(k)) return false;
    if (!BACKUP_ALLOWLIST_KEYS.has(k)) return false;
    if (isDeviceKey(k)) return false;
    if (isSecretKey(k)) return false;
    return true;
  }

  function nsOf(id) {
    assertValidId(id);
    return id === DEFAULT_ID ? '' : `${PREFIX}${id}:`;
  }

  function toRawKey(logicalKey, profileId) {
    const k = String(logicalKey);
    if (isDeviceKey(k)) return k;
    return nsOf(profileId) + k;
  }

  function fromRawKey(rawKey, profileId) {
    const k = String(rawKey);
    if (isDeviceKey(k)) return k;
    const id = assertValidId(profileId);
    if (id === DEFAULT_ID) {
      return k.startsWith(PREFIX) ? null : k;
    }
    const ns = `${PREFIX}${id}:`;
    return k.startsWith(ns) ? k.slice(ns.length) : null;
  }

  function isRawKeyOwnedByProfile(rawKey, profileId) {
    const k = String(rawKey);
    if (isDeviceKey(k)) return false;
    const id = assertValidId(profileId);
    if (id === DEFAULT_ID) {
      return !k.startsWith(PREFIX);
    }
    return k.startsWith(`${PREFIX}${id}:`);
  }

  function extractProfileIdFromRawKey(rawKey) {
    const k = String(rawKey || '');
    if (!k.startsWith(PREFIX)) return null;
    const rest = k.slice(PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return null;
    const candidate = rest.slice(0, sep);
    if (candidate === DEFAULT_ID || !validId(candidate)) return null;
    return candidate;
  }

  function trimGraphemes(str, maxLen) {
    const s = String(str == null ? '' : str).trim();
    if (!s) return '';
    return s.length <= maxLen ? s : s.slice(0, maxLen);
  }

  function sanitizeProfileMeta(input, existing) {
    const base = existing && typeof existing === 'object' ? existing : {};
    const src = input && typeof input === 'object' ? input : {};
    const rawName = hasOwn(src, 'name') ? src.name : base.name;
    const name = trimGraphemes(rawName, MAX_NAME_LEN) || (base.id === DEFAULT_ID ? DEFAULT_NAME : 'Profile');
    const rawEmoji = hasOwn(src, 'emoji') ? src.emoji : base.emoji;
    const emoji = normalizeProfileIcon(rawEmoji);
    const rawColor = hasOwn(src, 'color') ? String(src.color || '').trim() : String(base.color || '');
    const color = COLOR_RE.test(rawColor) ? rawColor.toLowerCase() : DEFAULT_COLOR;
    const out = {
      id: existing ? existing.id : src.id,
      name,
      color,
      emoji,
      created: Number.isFinite(base.created) ? base.created : (Number.isFinite(src.created) ? src.created : Date.now())
    };
    if (hasOwn(src, 'ytAccountId')) {
      const yt = typeof src.ytAccountId === 'string' ? src.ytAccountId.trim() : '';
      if (yt) out.ytAccountId = yt.slice(0, 128);
    } else if (typeof base.ytAccountId === 'string' && base.ytAccountId.trim()) {
      out.ytAccountId = base.ytAccountId.trim().slice(0, 128);
    }
    return out;
  }

  function defaultProfile() {
    return {
      id: DEFAULT_ID,
      name: DEFAULT_NAME,
      color: DEFAULT_COLOR,
      emoji: DEFAULT_EMOJI,
      created: 0
    };
  }

  function generateId(existingSet) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (let attempt = 0; attempt < 64; attempt++) {
      let id = '';
      if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(8);
        globalThis.crypto.getRandomValues(bytes);
        for (let i = 0; i < 8; i++) id += alphabet[bytes[i] % alphabet.length];
      } else {
        for (let i = 0; i < 8; i++) id += alphabet[Math.floor(Math.random() * alphabet.length)];
      }
      if (validId(id) && id !== DEFAULT_ID && (!existingSet || !existingSet.has(id))) {
        return id;
      }
    }
    throw new Error('Unable to generate unique profile ID');
  }

  function writeRawValue(mapObj, rawKey, value, saveFn) {
    const hadPrev = hasOwn(mapObj, rawKey);
    const prevVal = hadPrev ? mapObj[rawKey] : undefined;
    mapObj[rawKey] = String(value);
    if (typeof saveFn === 'function') {
      try {
        const res = saveFn(mapObj, rawKey, mapObj[rawKey]);
        if (res === false) {
          throw new Error('Storage write failed');
        }
      } catch (err) {
        if (hadPrev) mapObj[rawKey] = prevVal;
        else delete mapObj[rawKey];
        throw err;
      }
    }
  }

  function deleteRawKeys(mapObj, keys, saveFn) {
    const backups = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (hasOwn(mapObj, k)) {
        backups.push([k, mapObj[k]]);
        delete mapObj[k];
      }
    }
    if (backups.length === 0) return 0;
    if (typeof saveFn === 'function') {
      try {
        const res = saveFn(mapObj, null, null);
        if (res === false) {
          throw new Error('Storage write failed');
        }
      } catch (err) {
        for (let i = 0; i < backups.length; i++) {
          mapObj[backups[i][0]] = backups[i][1];
        }
        throw err;
      }
    }
    return backups.length;
  }

  function list(mapObj) {
    const store = mapObj && typeof mapObj === 'object' ? mapObj : {};
    const seen = new Set();
    const profiles = [];

    const raw = hasOwn(store, LIST_KEY) ? store[LIST_KEY] : null;
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (let i = 0; i < parsed.length; i++) {
            const entry = parsed[i];
            if (!entry || typeof entry !== 'object' || !validId(entry.id) || seen.has(entry.id)) continue;
            seen.add(entry.id);
            profiles.push(sanitizeProfileMeta(entry, { id: entry.id, created: Number.isFinite(entry.created) ? entry.created : 0 }));
          }
        }
      } catch (_) {}
    }

    if (!seen.has(DEFAULT_ID)) {
      seen.add(DEFAULT_ID);
      profiles.unshift(defaultProfile());
    }

    // Recover orphaned eclipse_p:<id>:* namespaces if eclipse_profiles is missing or lost an entry.
    const keys = Object.keys(store);
    const orphanIds = [];
    for (let i = 0; i < keys.length; i++) {
      const pid = extractProfileIdFromRawKey(keys[i]);
      if (pid && !seen.has(pid)) {
        seen.add(pid);
        orphanIds.push(pid);
      }
    }
    orphanIds.sort();
    for (let i = 0; i < orphanIds.length; i++) {
      const pid = orphanIds[i];
      profiles.push({
        id: pid,
        name: `Profile ${pid.slice(0, 4)}`,
        color: PROFILE_COLORS[(profiles.length) % PROFILE_COLORS.length],
        emoji: DEFAULT_EMOJI,
        created: 0
      });
    }

    return profiles;
  }

  function getActiveId(mapObj) {
    const store = mapObj && typeof mapObj === 'object' ? mapObj : {};
    const candidate = hasOwn(store, ACTIVE_KEY) ? String(store[ACTIVE_KEY] || '').trim() : '';
    if (!validId(candidate)) return DEFAULT_ID;
    const profiles = list(store);
    return profiles.some((p) => p.id === candidate) ? candidate : DEFAULT_ID;
  }

  function create(mapObj, meta, opts) {
    if (!mapObj || typeof mapObj !== 'object') {
      throw new Error('Invalid storage map');
    }
    const options = opts && typeof opts === 'object' ? opts : {};
    const profiles = list(mapObj);
    const existingIds = new Set(profiles.map((p) => p.id));
    let id;
    if (options.id !== undefined) {
      assertValidId(options.id);
      if (options.id === DEFAULT_ID || existingIds.has(options.id)) {
        const err = new Error('Profile ID already exists or is reserved');
        err.code = 'INVALID_PROFILE_ID';
        throw err;
      }
      id = options.id;
    } else {
      id = generateId(existingIds);
    }
    const profile = sanitizeProfileMeta(
      Object.assign({}, meta || {}, { id, created: Date.now() }),
      { id, created: Date.now(), color: PROFILE_COLORS[profiles.length % PROFILE_COLORS.length], emoji: DEFAULT_EMOJI }
    );
    const nextProfiles = profiles.concat([profile]);
    writeRawValue(mapObj, LIST_KEY, JSON.stringify(nextProfiles), options.saveFn);
    return { profile, profiles: nextProfiles };
  }

  function update(mapObj, id, patch, opts) {
    assertValidId(id);
    const options = opts && typeof opts === 'object' ? opts : {};
    const profiles = list(mapObj);
    const idx = profiles.findIndex((p) => p.id === id);
    if (idx === -1) {
      const err = new Error('Profile not found');
      err.code = 'PROFILE_NOT_FOUND';
      throw err;
    }
    const updated = sanitizeProfileMeta(patch, profiles[idx]);
    const nextProfiles = profiles.slice();
    nextProfiles[idx] = updated;
    writeRawValue(mapObj, LIST_KEY, JSON.stringify(nextProfiles), options.saveFn);
    return { profile: updated, profiles: nextProfiles };
  }

  function ownRawKeys(mapObj, profileId) {
    const id = assertValidId(profileId);
    const store = mapObj && typeof mapObj === 'object' ? mapObj : {};
    const keys = Object.keys(store);
    const result = [];
    for (let i = 0; i < keys.length; i++) {
      if (isRawKeyOwnedByProfile(keys[i], id)) {
        result.push(keys[i]);
      }
    }
    return result;
  }

  function ownKeys(mapObj, profileId) {
    const id = assertValidId(profileId);
    const rawKeys = ownRawKeys(mapObj, id);
    const ns = nsOf(id);
    return ns ? rawKeys.map((k) => k.slice(ns.length)) : rawKeys;
  }

  function remove(mapObj, id, activeId, opts) {
    assertValidId(id);
    const options = opts && typeof opts === 'object' ? opts : {};
    if (id === DEFAULT_ID) {
      const err = new Error('Cannot delete the default profile');
      err.code = 'PROTECTED_PROFILE';
      throw err;
    }
    const profiles = list(mapObj);
    if (profiles.length <= 1) {
      const err = new Error('Cannot delete the last remaining profile');
      err.code = 'LAST_PROFILE';
      throw err;
    }
    const currentActive = validId(activeId) ? activeId : getActiveId(mapObj);
    if (id === currentActive) {
      const err = new Error('Cannot delete the active profile');
      err.code = 'ACTIVE_PROFILE';
      throw err;
    }
    const idx = profiles.findIndex((p) => p.id === id);
    if (idx === -1) {
      const err = new Error('Profile not found');
      err.code = 'PROFILE_NOT_FOUND';
      throw err;
    }
    const nextProfiles = profiles.filter((p) => p.id !== id);
    const keysToDelete = ownRawKeys(mapObj, id);
    const prevListHad = hasOwn(mapObj, LIST_KEY);
    const prevListVal = prevListHad ? mapObj[LIST_KEY] : undefined;
    const keyBackups = keysToDelete.map((k) => [k, mapObj[k]]);

    mapObj[LIST_KEY] = JSON.stringify(nextProfiles);
    for (let i = 0; i < keysToDelete.length; i++) {
      delete mapObj[keysToDelete[i]];
    }
    if (typeof options.saveFn === 'function') {
      try {
        const res = options.saveFn(mapObj, null, null);
        if (res === false) throw new Error('Storage write failed');
      } catch (err) {
        if (prevListHad) mapObj[LIST_KEY] = prevListVal;
        else delete mapObj[LIST_KEY];
        for (let i = 0; i < keyBackups.length; i++) {
          mapObj[keyBackups[i][0]] = keyBackups[i][1];
        }
        throw err;
      }
    }
    return { removedId: id, removedKeys: keysToDelete.length, profiles: nextProfiles };
  }

  function setActive(mapObj, id, opts) {
    assertValidId(id);
    const options = opts && typeof opts === 'object' ? opts : {};
    const profiles = list(mapObj);
    if (!profiles.some((p) => p.id === id)) {
      const err = new Error('Profile not found');
      err.code = 'PROFILE_NOT_FOUND';
      throw err;
    }
    writeRawValue(mapObj, ACTIVE_KEY, id, options.saveFn);
    return id;
  }

  // Creates a profile-scoped view wrapping a raw diskMap object.
  // The active profile ID is frozen for the lifetime of the view so unload/beforeunload
  // writes always land in the outgoing profile and never leak into the next profile.
  function createStorageView(mapObj, profileId, hooks) {
    const frozenId = assertValidId(profileId);
    const store = mapObj && typeof mapObj === 'object' ? mapObj : {};
    const cb = hooks && typeof hooks === 'object' ? hooks : {};

    function visibleRawEntries() {
      const keys = Object.keys(store);
      const out = [];
      for (let i = 0; i < keys.length; i++) {
        const raw = keys[i];
        const logical = fromRawKey(raw, frozenId);
        if (logical !== null) out.push([logical, raw]);
      }
      return out;
    }

    return {
      getActiveId() {
        return frozenId;
      },
      toRawKey(logicalKey) {
        return toRawKey(logicalKey, frozenId);
      },
      getItem(logicalKey) {
        const raw = toRawKey(logicalKey, frozenId);
        return hasOwn(store, raw) ? store[raw] : null;
      },
      setItem(logicalKey, val) {
        const logical = String(logicalKey);
        const raw = toRawKey(logical, frozenId);
        const v = String(val);
        const hadPrev = hasOwn(store, raw);
        const prevVal = hadPrev ? store[raw] : undefined;
        if (hadPrev && prevVal === v) return false;
        store[raw] = v;
        if (typeof cb.onWrite === 'function') {
          try {
            const res = cb.onWrite(logical, v, raw, frozenId, 'set');
            if (res === false) {
              throw new Error('Storage write failed');
            }
          } catch (err) {
            if (hadPrev) store[raw] = prevVal;
            else delete store[raw];
            if (typeof cb.onError === 'function') cb.onError(err, logical, raw);
            throw err;
          }
        }
        return true;
      },
      removeItem(logicalKey) {
        const logical = String(logicalKey);
        const raw = toRawKey(logical, frozenId);
        if (!hasOwn(store, raw)) return false;
        const prevVal = store[raw];
        delete store[raw];
        if (typeof cb.onWrite === 'function') {
          try {
            const res = cb.onWrite(logical, null, raw, frozenId, 'remove');
            if (res === false) {
              throw new Error('Storage write failed');
            }
          } catch (err) {
            store[raw] = prevVal;
            if (typeof cb.onError === 'function') cb.onError(err, logical, raw);
            throw err;
          }
        }
        return true;
      },
      clear() {
        // Only clear keys owned by this frozen profile. Never wipe device keys or other profiles.
        const toDelete = ownRawKeys(store, frozenId);
        if (toDelete.length === 0) return 0;
        const backups = toDelete.map((k) => [k, store[k]]);
        for (let i = 0; i < toDelete.length; i++) {
          delete store[toDelete[i]];
        }
        if (typeof cb.onWrite === 'function') {
          try {
            const res = cb.onWrite(null, null, null, frozenId, 'clear');
            if (res === false) {
              throw new Error('Storage write failed');
            }
          } catch (err) {
            for (let i = 0; i < backups.length; i++) {
              store[backups[i][0]] = backups[i][1];
            }
            if (typeof cb.onError === 'function') cb.onError(err, null, null);
            throw err;
          }
        }
        return toDelete.length;
      },
      key(index) {
        const entries = visibleRawEntries();
        return entries[index] !== undefined ? entries[index][0] : null;
      },
      get length() {
        return visibleRawEntries().length;
      }
    };
  }

  function byteLengthUtf8(str) {
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
      return Buffer.byteLength(str, 'utf8');
    }
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).length;
    }
    return str.length * 2;
  }

  function exportProfileBackup(mapObj, profileId, opts) {
    const id = assertValidId(profileId);
    const options = opts && typeof opts === 'object' ? opts : {};
    const store = mapObj && typeof mapObj === 'object' ? mapObj : {};
    const profiles = list(store);
    const meta = profiles.find((p) => p.id === id) || defaultProfile();
    const ns = nsOf(id);
    const data = Object.create(null);

    const keys = Object.keys(store);
    for (let i = 0; i < keys.length; i++) {
      const raw = keys[i];
      if (!isRawKeyOwnedByProfile(raw, id)) continue;
      const logical = ns ? raw.slice(ns.length) : raw;
      if (!isBackupAllowedKey(logical)) continue;
      if (typeof store[raw] === 'string') {
        data[logical] = store[raw];
      }
    }

    const backup = {
      format: BACKUP_FORMAT,
      v: BACKUP_VERSION,
      exportedAt: Date.now(),
      profile: {
        name: meta.name,
        color: meta.color,
        emoji: meta.emoji
      },
      data: Object.assign({}, data)
    };

    if (options.librarySnapshot && typeof options.librarySnapshot === 'object') {
      const snap = options.librarySnapshot;
      backup.librarySnapshot = {
        albums: Array.isArray(snap.albums) ? snap.albums : [],
        playlists: Array.isArray(snap.playlists) ? snap.playlists : [],
        favorites: Array.isArray(snap.favorites) ? snap.favorites : [],
        history: Array.isArray(snap.history) ? snap.history : []
      };
    }

    const serialized = JSON.stringify(backup);
    if (byteLengthUtf8(serialized) > BACKUP_MAX_BYTES) {
      const err = new Error('Profile backup exceeds maximum allowed size (8 MB)');
      err.code = 'BACKUP_TOO_LARGE';
      throw err;
    }
    return backup;
  }

  function validateProfileBackup(rawOrObj) {
    let parsed = rawOrObj;
    if (typeof rawOrObj === 'string') {
      if (byteLengthUtf8(rawOrObj) > BACKUP_MAX_BYTES) {
        return { ok: false, error: 'Backup file exceeds 8 MB limit', code: 'BACKUP_TOO_LARGE' };
      }
      try {
        parsed = JSON.parse(rawOrObj);
      } catch (_) {
        return { ok: false, error: 'Backup file is not valid JSON', code: 'INVALID_JSON' };
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Invalid backup structure', code: 'INVALID_SCHEMA' };
    }
    if (parsed.v !== BACKUP_VERSION) {
      return { ok: false, error: `Unsupported backup version: ${String(parsed.v)}`, code: 'UNSUPPORTED_VERSION' };
    }
    if (parsed.format !== undefined && parsed.format !== BACKUP_FORMAT) {
      return { ok: false, error: 'Unrecognized backup format identifier', code: 'INVALID_FORMAT' };
    }
    if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return { ok: false, error: 'Backup data must be an object', code: 'INVALID_SCHEMA' };
    }

    let serialized;
    try {
      serialized = JSON.stringify(parsed);
    } catch (_) {
      return { ok: false, error: 'Backup cannot be serialized', code: 'INVALID_SCHEMA' };
    }
    if (byteLengthUtf8(serialized) > BACKUP_MAX_BYTES) {
      return { ok: false, error: 'Backup exceeds 8 MB limit', code: 'BACKUP_TOO_LARGE' };
    }

    const cleanData = {};
    const strippedKeys = [];
    const dataKeys = Object.keys(parsed.data);
    for (let i = 0; i < dataKeys.length; i++) {
      const k = dataKeys[i];
      if (!isBackupAllowedKey(k)) {
        strippedKeys.push(k);
        continue;
      }
      const val = parsed.data[k];
      if (typeof val === 'string') {
        cleanData[k] = val;
      } else if (val !== undefined && val !== null) {
        strippedKeys.push(k);
      }
    }

    const profileMeta = parsed.profile && typeof parsed.profile === 'object' && !Array.isArray(parsed.profile)
      ? {
          name: trimGraphemes(parsed.profile.name, MAX_NAME_LEN) || 'Imported',
          color: COLOR_RE.test(String(parsed.profile.color || '')) ? String(parsed.profile.color).toLowerCase() : DEFAULT_COLOR,
          emoji: trimGraphemes(parsed.profile.emoji, MAX_EMOJI_LEN) || DEFAULT_EMOJI
        }
      : null;

    let librarySnapshot = null;
    if (parsed.librarySnapshot !== undefined) {
      if (!parsed.librarySnapshot || typeof parsed.librarySnapshot !== 'object' || Array.isArray(parsed.librarySnapshot)) {
        return { ok: false, error: 'Invalid librarySnapshot in backup', code: 'INVALID_SCHEMA' };
      }
      const snap = parsed.librarySnapshot;
      for (const field of ['albums', 'playlists', 'favorites', 'history']) {
        if (snap[field] !== undefined && !Array.isArray(snap[field])) {
          return { ok: false, error: `librarySnapshot.${field} must be an array`, code: 'INVALID_SCHEMA' };
        }
      }
      librarySnapshot = {
        albums: Array.isArray(snap.albums) ? snap.albums : [],
        playlists: Array.isArray(snap.playlists) ? snap.playlists : [],
        favorites: Array.isArray(snap.favorites) ? snap.favorites : [],
        history: Array.isArray(snap.history) ? snap.history : []
      };
    }

    return {
      ok: true,
      backup: {
        format: BACKUP_FORMAT,
        v: BACKUP_VERSION,
        exportedAt: Number.isFinite(parsed.exportedAt) ? parsed.exportedAt : null,
        profile: profileMeta,
        data: cleanData,
        ...(librarySnapshot ? { librarySnapshot } : {})
      },
      strippedKeys
    };
  }

  function importProfileBackup(mapObj, rawOrObj, targetProfileId, opts) {
    const id = assertValidId(targetProfileId);
    const options = opts && typeof opts === 'object' ? opts : {};
    const validated = validateProfileBackup(rawOrObj);
    if (!validated.ok) return validated;

    const cleanData = validated.backup.data;
    const keys = Object.keys(cleanData);
    const backups = [];
    for (let i = 0; i < keys.length; i++) {
      const raw = toRawKey(keys[i], id);
      backups.push([raw, hasOwn(mapObj, raw), hasOwn(mapObj, raw) ? mapObj[raw] : undefined]);
      mapObj[raw] = cleanData[keys[i]];
    }

    if (typeof options.saveFn === 'function') {
      try {
        const res = options.saveFn(mapObj, null, null);
        if (res === false) throw new Error('Storage write failed');
      } catch (err) {
        for (let i = 0; i < backups.length; i++) {
          const [raw, had, prev] = backups[i];
          if (had) mapObj[raw] = prev;
          else delete mapObj[raw];
        }
        return { ok: false, error: err && err.message ? err.message : 'Storage write failed', code: 'WRITE_FAILED' };
      }
    }

    return {
      ok: true,
      profileId: id,
      importedKeys: keys.length,
      strippedKeys: validated.strippedKeys,
      librarySnapshot: validated.backup.librarySnapshot || null,
      profile: validated.backup.profile
    };
  }

  // Filters legacy .rfacc imports so secrets, sync keys, profile registry,
  // and other profiles' namespaced keys cannot be imported or leak across profiles.
  function filterLegacyImportKeys(rawMap) {
    const filtered = {};
    const strippedKeys = [];
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
      return { filtered, strippedKeys };
    }
    const keys = Object.keys(rawMap);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (
        !k ||
        FORBIDDEN_IDS.has(k) ||
        k === LIST_KEY ||
        k === ACTIVE_KEY ||
        k.startsWith(PREFIX) ||
        isSecretKey(k) ||
        isDeviceKey(k)
      ) {
        strippedKeys.push(k);
        continue;
      }
      const val = rawMap[k];
      if (val !== undefined && val !== null) {
        filtered[k] = typeof val === 'string' ? val : JSON.stringify(val);
      }
    }
    return { filtered, strippedKeys };
  }

  return {
    LIST_KEY,
    ACTIVE_KEY,
    PREFIX,
    DEFAULT_ID,
    PROFILE_COLORS,
    PROFILE_ICONS,
    LEGACY_EMOJI_TO_ICON,
    normalizeProfileIcon,
    DEVICE_KEYS,
    DEVICE_PREFIXES,
    BACKUP_VERSION,
    BACKUP_FORMAT,
    BACKUP_MAX_BYTES,
    BACKUP_ALLOWLIST_KEYS,
    validId,
    assertValidId,
    isDeviceKey,
    isSecretKey,
    isBackupAllowedKey,
    nsOf,
    toRawKey,
    fromRawKey,
    isRawKeyOwnedByProfile,
    extractProfileIdFromRawKey,
    sanitizeProfileMeta,
    generateId,
    list,
    getActiveId,
    create,
    update,
    remove,
    setActive,
    ownKeys,
    ownRawKeys,
    createStorageView,
    exportProfileBackup,
    validateProfileBackup,
    importProfileBackup,
    filterLegacyImportKeys
  };
});
