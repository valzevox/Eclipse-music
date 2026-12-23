// JavaScript / port-features.js / Renderer / A-B Loop, Votes, ListenBrainz, ReplayGain, Smart Playlists
(function () {
  // #9 A-B Loop & Bookmarks
  const BOOKMARKS_KEY = 'eclipse_bookmarks';
  const abState = { a: null, b: null, enabled: false, trackId: null };

  function loadBookmarks() {
    try { return JSON.parse(localStorage.getItem(BOOKMARKS_KEY) || '{}') || {}; } catch (_) { return {}; }
  }
  function saveBookmarks(map) {
    try { localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(map)); } catch (_) {}
  }

  window.EclipseABLoop = {
    getState: () => ({ ...abState }),
    setA: (t) => { abState.a = Number.isFinite(Number(t)) ? Number(t) : null; },
    setB: (t) => { abState.b = Number.isFinite(Number(t)) ? Number(t) : null; },
    setEnabled: (v) => { abState.enabled = Boolean(v); },
    clear: () => { abState.a = null; abState.b = null; abState.enabled = false; },
    getBookmarks: (trackId) => {
      const map = loadBookmarks();
      return Array.isArray(map[trackId]) ? map[trackId] : [];
    },
    addBookmark: (trackId, time, label) => {
      if (!trackId || !window.EclipseABLoopCore) return [];
      const map = loadBookmarks();
      const next = window.EclipseABLoopCore.addBookmark(map[trackId] || [], time, label);
      map[trackId] = next;
      saveBookmarks(map);
      return next;
    },
    onTimeUpdate: (audioEl, isDraggingScrubber) => {
      if (!audioEl || isDraggingScrubber || !window.EclipseABLoopCore) return;
      const to = window.EclipseABLoopCore.shouldLoopBack({
        currentTime: audioEl.currentTime,
        a: abState.a,
        b: abState.b,
        enabled: abState.enabled,
      });
      if (to != null) audioEl.currentTime = to;
    },
  };

  // #7 Votes Badge
  const votesCache = new Map();
  let activeVotesId = null;

  function renderVotesBadge(votes) {
    const host = document.querySelector('.playbar-left .track-meta') || document.querySelector('.np-meta') || document.querySelector('.now-playing-meta');
    if (!host) return;
    let badge = host.querySelector('[data-ryd-badge]');
    if (!votes || localStorage.getItem('eclipse_ryd_enabled') === '0') {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement('div');
      badge.setAttribute('data-ryd-badge', '1');
      badge.style.cssText = 'font-size:11px;opacity:.82;margin-top:2px;display:inline-flex;gap:6px;align-items:center;';
      host.appendChild(badge);
    }
    const fmt = window.EclipseRydCore ? window.EclipseRydCore.formatCount : String;
    badge.innerHTML = `👍 ${fmt(votes.likes)} · 👎 ${fmt(votes.dislikes)} <span class="badge-new" style="font-size:9px;padding:1px 4px;">NEW</span>`;
  }

  async function updateVotesForTrack(track, serverPort) {
    const id = track && (track.videoId || track.id);
    const isYt = track && (!track.platform || track.platform === 'youtube' || track.source === 'youtube' || track.platform === 'ytmusic');
    activeVotesId = id || null;
    if (!id || !isYt || localStorage.getItem('eclipse_ryd_enabled') === '0') {
      renderVotesBadge(null);
      return;
    }
    if (votesCache.has(id)) {
      renderVotesBadge(votesCache.get(id));
      return;
    }
    try {
      const port = serverPort || window.__eclipseServerPort || '';
      const base = port ? `http://127.0.0.1:${port}` : '';
      const res = await fetch(`${base}/api/votes?id=${encodeURIComponent(id)}`);
      if (!res.ok) return;
      const json = await res.json();
      const parsed = window.EclipseRydCore ? window.EclipseRydCore.parseVotes(json) : null;
      if (!parsed) return;
      if (votesCache.size >= 100) {
        const firstKey = votesCache.keys().next().value;
        votesCache.delete(firstKey);
      }
      votesCache.set(id, parsed);
      if (activeVotesId === id) renderVotesBadge(parsed);
    } catch (_) {}
  }

  window.EclipseVotes = { update: updateVotesForTrack };

  // #8 ListenBrainz Scrobbler
  window.EclipseListenBrainz = {
    submit: async (type, track, listenedAtSec, serverPort) => {
      const token = (localStorage.getItem('eclipse_listenbrainz_token') || '').trim();
      if (!token || !window.EclipseListenBrainzCore) return false;
      const body = window.EclipseListenBrainzCore.buildListenPayload(type, track, listenedAtSec);
      if (!body) return false;
      try {
        const port = serverPort || window.__eclipseServerPort || '';
        const base = port ? `http://127.0.0.1:${port}` : '';
        const res = await fetch(`${base}/api/listenbrainz/submit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, body }),
        });
        return res.ok;
      } catch (_) {
        return false;
      }
    },
  };

  // #11 ReplayGain & Gain Composition
  const RG_MODE_KEY = 'eclipse_replaygain_mode';
  const RG_LEGACY_KEY = 'eclipse_replaygain';
  const COMP_KEY = 'eclipse_compressor';

  function getReplayGainMode() {
    const mode = localStorage.getItem(RG_MODE_KEY);
    if (mode === 'track' || mode === 'album' || mode === 'off') return mode;
    return localStorage.getItem(RG_LEGACY_KEY) === '0' ? 'off' : 'track';
  }

  function setReplayGainMode(mode, currentTrack) {
    const next = mode === 'album' || mode === 'off' ? mode : 'track';
    try {
      localStorage.setItem(RG_MODE_KEY, next);
      localStorage.setItem(RG_LEGACY_KEY, next === 'off' ? '0' : '1');
    } catch (_) {}
    if (currentTrack) applyReplayGain(currentTrack);
    return next;
  }

  function applyReplayGain(track, deckId) {
    if (!window.EclipseReplayGainCore || !window.audioEngine || typeof window.audioEngine.setReplayGainDb !== 'function') return null;
    const mode = getReplayGainMode();
    const rmsEnabled = localStorage.getItem('eclipse_rms_normalize') === '1';
    const rmsGainDb = Number(localStorage.getItem('eclipse_rms_gain_db') || 0);
    const result = window.EclipseReplayGainCore.composeNormalizationGain(track, {
      mode,
      rmsNormalizeEnabled: rmsEnabled,
      rmsGainDb,
    });
    window.audioEngine.setReplayGainDb(result.gainDb, deckId);
    return result;
  }

  function getCompressorEnabled() {
    return localStorage.getItem(COMP_KEY) === '1';
  }

  function setCompressorEnabled(enabled) {
    const next = Boolean(enabled);
    try { localStorage.setItem(COMP_KEY, next ? '1' : '0'); } catch (_) {}
    if (window.audioEngine && typeof window.audioEngine.setCompressorEnabled === 'function') {
      window.audioEngine.setCompressorEnabled(next);
    }
    return next;
  }

  window.EclipseReplayGain = {
    getMode: getReplayGainMode,
    setMode: setReplayGainMode,
    apply: applyReplayGain,
  };

  window.EclipseCompressor = {
    isEnabled: getCompressorEnabled,
    setEnabled: setCompressorEnabled,
  };

  function readJsonStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return { ...fallback };
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? { ...fallback, ...parsed } : { ...fallback };
    } catch (_) {
      return { ...fallback };
    }
  }

  function writeJsonStorage(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {}
  }

  const TUBE_WARMTH_KEY = 'eclipse_tube_warmth_state';
  const TUBE_WARMTH_DEFAULT = { enabled: false, drive: 0.35, mix: 0.35 };
  function applyTubeWarmth(state) {
    if (window.audioEngine && typeof window.audioEngine.setTubeWarmth === 'function') {
      window.audioEngine.setTubeWarmth(state);
    }
  }
  window.EclipseTubeWarmth = {
    getState: () => readJsonStorage(TUBE_WARMTH_KEY, TUBE_WARMTH_DEFAULT),
    setEnabled: (enabled) => {
      const next = { ...readJsonStorage(TUBE_WARMTH_KEY, TUBE_WARMTH_DEFAULT), enabled: Boolean(enabled) };
      writeJsonStorage(TUBE_WARMTH_KEY, next);
      applyTubeWarmth(next);
      return next;
    },
    setParams: ({ drive, mix } = {}) => {
      const cur = readJsonStorage(TUBE_WARMTH_KEY, TUBE_WARMTH_DEFAULT);
      const next = {
        ...cur,
        drive: Number.isFinite(Number(drive)) ? Math.max(0, Math.min(1, Number(drive))) : cur.drive,
        mix: Number.isFinite(Number(mix)) ? Math.max(0, Math.min(1, Number(mix))) : cur.mix,
      };
      writeJsonStorage(TUBE_WARMTH_KEY, next);
      applyTubeWarmth(next);
      return next;
    },
    reset: () => {
      const next = { ...TUBE_WARMTH_DEFAULT };
      writeJsonStorage(TUBE_WARMTH_KEY, next);
      applyTubeWarmth(next);
      return next;
    },
  };

  const BASS_ENHANCER_KEY = 'eclipse_bass_enhancer_state';
  const BASS_ENHANCER_DEFAULT = { enabled: false, amount: 0.35, freq: 90 };
  function applyBassEnhancer(state) {
    if (window.audioEngine && typeof window.audioEngine.setBassEnhancer === 'function') {
      window.audioEngine.setBassEnhancer(state);
    }
  }
  window.EclipseBassEnhancer = {
    getState: () => readJsonStorage(BASS_ENHANCER_KEY, BASS_ENHANCER_DEFAULT),
    setEnabled: (enabled) => {
      const next = { ...readJsonStorage(BASS_ENHANCER_KEY, BASS_ENHANCER_DEFAULT), enabled: Boolean(enabled) };
      writeJsonStorage(BASS_ENHANCER_KEY, next);
      applyBassEnhancer(next);
      return next;
    },
    setParams: ({ amount, freq } = {}) => {
      const cur = readJsonStorage(BASS_ENHANCER_KEY, BASS_ENHANCER_DEFAULT);
      const next = {
        ...cur,
        amount: Number.isFinite(Number(amount)) ? Math.max(0, Math.min(1, Number(amount))) : cur.amount,
        freq: Number.isFinite(Number(freq)) ? Math.max(40, Math.min(200, Number(freq))) : cur.freq,
      };
      writeJsonStorage(BASS_ENHANCER_KEY, next);
      applyBassEnhancer(next);
      return next;
    },
    reset: () => {
      const next = { ...BASS_ENHANCER_DEFAULT };
      writeJsonStorage(BASS_ENHANCER_KEY, next);
      applyBassEnhancer(next);
      return next;
    },
  };

  const CROSSFEED_KEY = 'eclipse_crossfeed_state';
  const CROSSFEED_DEFAULT = { enabled: false, level: 0.3 };
  const CROSSFEED_PRESETS = { light: 0.2, medium: 0.35, strong: 0.55 };
  function applyCrossfeed(state) {
    if (window.audioEngine && typeof window.audioEngine.setCrossfeed === 'function') {
      window.audioEngine.setCrossfeed(state);
    }
  }
  window.EclipseCrossfeed = {
    getState: () => readJsonStorage(CROSSFEED_KEY, CROSSFEED_DEFAULT),
    setEnabled: (enabled) => {
      const next = { ...readJsonStorage(CROSSFEED_KEY, CROSSFEED_DEFAULT), enabled: Boolean(enabled) };
      writeJsonStorage(CROSSFEED_KEY, next);
      applyCrossfeed(next);
      return next;
    },
    setLevel: (level) => {
      const cur = readJsonStorage(CROSSFEED_KEY, CROSSFEED_DEFAULT);
      const mapped = typeof level === 'string' && CROSSFEED_PRESETS[level.toLowerCase()] != null
        ? CROSSFEED_PRESETS[level.toLowerCase()]
        : Number(level);
      const safeLevel = Number.isFinite(mapped) ? Math.max(0, Math.min(1, mapped)) : cur.level;
      const next = { ...cur, level: safeLevel };
      writeJsonStorage(CROSSFEED_KEY, next);
      applyCrossfeed(next);
      return next;
    },
    reset: () => {
      const next = { ...CROSSFEED_DEFAULT };
      writeJsonStorage(CROSSFEED_KEY, next);
      applyCrossfeed(next);
      return next;
    },
  };

  const PLAY_PAUSE_FADE_KEY = 'eclipse_play_pause_fade_state';
  const PLAY_PAUSE_FADE_DEFAULT = { enabled: false, durationMs: 120 };
  window.EclipsePlayPauseFade = {
    getState: () => readJsonStorage(PLAY_PAUSE_FADE_KEY, PLAY_PAUSE_FADE_DEFAULT),
    setEnabled: (enabled) => {
      const next = { ...readJsonStorage(PLAY_PAUSE_FADE_KEY, PLAY_PAUSE_FADE_DEFAULT), enabled: Boolean(enabled) };
      writeJsonStorage(PLAY_PAUSE_FADE_KEY, next);
      return next;
    },
    setDurationMs: (ms) => {
      const cur = readJsonStorage(PLAY_PAUSE_FADE_KEY, PLAY_PAUSE_FADE_DEFAULT);
      const safeMs = Number.isFinite(Number(ms)) ? Math.max(0, Math.min(2000, Math.round(Number(ms)))) : cur.durationMs;
      const next = { ...cur, durationMs: safeMs };
      writeJsonStorage(PLAY_PAUSE_FADE_KEY, next);
      return next;
    },
    reset: () => {
      const next = { ...PLAY_PAUSE_FADE_DEFAULT };
      writeJsonStorage(PLAY_PAUSE_FADE_KEY, next);
      return next;
    },
  };

  function hydrateAudioFxOnEngineReady() {
    setCompressorEnabled(getCompressorEnabled());
    applyTubeWarmth(window.EclipseTubeWarmth.getState());
    applyBassEnhancer(window.EclipseBassEnhancer.getState());
    applyCrossfeed(window.EclipseCrossfeed.getState());
    if (window.audioEngine && typeof window.audioEngine.setReplayGainDb === 'function') {
      const track = window._eclipseCurrentTrack || null;
      applyReplayGain(track);
    }
  }
  window.addEventListener('audio-engine-ready', hydrateAudioFxOnEngineReady);

  // #10 Smart Playlists
  const SMART_PL_KEY = 'eclipse_smart_playlists';
  window.EclipseSmartPlaylists = {
    list: () => {
      try { return JSON.parse(localStorage.getItem(SMART_PL_KEY) || '[]') || []; } catch (_) { return []; }
    },
    save: (playlists) => {
      try { localStorage.setItem(SMART_PL_KEY, JSON.stringify(Array.isArray(playlists) ? playlists : [])); } catch (_) {}
    },
    evaluate: (tracks, rules, nowMs) => {
      if (!window.EclipseSmartPlaylistCore) return [];
      return window.EclipseSmartPlaylistCore.evaluateSmartPlaylist(tracks, rules, nowMs);
    },
  };

  window.addEventListener('eclipse:track', (ev) => {
    const track = ev && ev.detail;
    abState.a = null;
    abState.b = null;
    abState.enabled = false;
    abState.trackId = track ? (track.id || track.videoId || null) : null;
    updateVotesForTrack(track);
    applyReplayGain(track);
  });

  function initPortControls() {
    const btnA = document.getElementById('btn-ab-a');
    const btnB = document.getElementById('btn-ab-b');
    const btnLoop = document.getElementById('btn-ab-loop');
    const btnBm = document.getElementById('btn-ab-bookmark');
    const audioEl = document.getElementById('native-audio');
    const syncAbUI = () => {
      if (btnA) btnA.classList.toggle('active', abState.a != null);
      if (btnB) btnB.classList.toggle('active', abState.b != null);
      if (btnLoop) btnLoop.classList.toggle('active', abState.enabled);
    };
    if (btnA) btnA.addEventListener('click', () => {
      if (audioEl) window.EclipseABLoop.setA(audioEl.currentTime);
      syncAbUI();
    });
    if (btnB) btnB.addEventListener('click', () => {
      if (audioEl) window.EclipseABLoop.setB(audioEl.currentTime);
      syncAbUI();
    });
    if (btnLoop) btnLoop.addEventListener('click', () => {
      window.EclipseABLoop.setEnabled(!abState.enabled);
      syncAbUI();
    });
    if (btnBm) btnBm.addEventListener('click', () => {
      if (!audioEl || !abState.trackId) return;
      window.EclipseABLoop.addBookmark(abState.trackId, audioEl.currentTime, `BM ${Math.floor(audioEl.currentTime)}s`);
    });

    const prefAudioToggle = document.getElementById('toggle-prefer-official-audio');
    if (prefAudioToggle) {
      prefAudioToggle.classList.toggle('active', localStorage.getItem('eclipse_prefer_official_audio') !== '0');
      prefAudioToggle.addEventListener('click', () => {
        const next = localStorage.getItem('eclipse_prefer_official_audio') === '0';
        localStorage.setItem('eclipse_prefer_official_audio', next ? '1' : '0');
        prefAudioToggle.classList.toggle('active', next);
      });
    }

    const lbInput = document.getElementById('listenbrainz-token-input');
    const lbSave = document.getElementById('btn-listenbrainz-save');
    const lbStatus = document.getElementById('listenbrainz-status-label');
    if (lbInput) {
      const saved = localStorage.getItem('eclipse_listenbrainz_token') || '';
      lbInput.value = saved;
      if (lbStatus) lbStatus.textContent = saved ? 'Token saved' : 'Enter user token';
    }
    if (lbSave && lbInput) {
      lbSave.addEventListener('click', () => {
        const val = lbInput.value.trim();
        localStorage.setItem('eclipse_listenbrainz_token', val);
        if (lbStatus) lbStatus.textContent = val ? 'Token saved' : 'Token cleared';
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPortControls);
  } else {
    initPortControls();
  }
})();
