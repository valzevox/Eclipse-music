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
      const listenPayload = window.EclipseListenBrainzCore.buildListenPayload(type, track, listenedAtSec);
      if (!listenPayload) return false;
      try {
        const port = serverPort || window.__eclipseServerPort || '';
        const base = port ? `http://127.0.0.1:${port}` : '';
        const headers = { 'Content-Type': 'application/json' };
        const serverToken = (window.electronAPI && window.electronAPI.serverToken)
          || (typeof state !== 'undefined' && state && state.serverToken)
          || '';
        if (serverToken) headers['X-Eclipse-Token'] = serverToken;
        const res = await fetch(`${base}/api/listenbrainz/submit`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            token,
            listen_type: listenPayload.listen_type,
            payload: listenPayload.payload,
          }),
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
  const COMP_LEGACY_KEY = 'eclipse_compressor';
  const COMP_KEY = 'eclipse_fx_compressor';
  const CENTER_VOCAL_KEY = 'eclipse_fx_center_vocal';
  let lastReplayGainResult = null;

  function clampFinite(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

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

  function normalizeReplayGainMode(mode) {
    if (mode === 'track' || mode === 'album' || mode === 'off' || mode === 'track-fallback') return mode;
    return null;
  }

  function getReplayGainMode() {
    try {
      const mode = normalizeReplayGainMode(localStorage.getItem(RG_MODE_KEY));
      if (mode) return mode;
      return localStorage.getItem(RG_LEGACY_KEY) === '0' ? 'off' : 'track';
    } catch (_) {
      return 'track';
    }
  }

  function setReplayGainMode(mode, currentTrack) {
    const next = normalizeReplayGainMode(mode) || 'track';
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
    let rmsEnabled = false;
    let rmsGainDb = 0;
    try {
      rmsEnabled = localStorage.getItem('eclipse_rms_normalize') === '1';
      rmsGainDb = Number(localStorage.getItem('eclipse_rms_gain_db') || 0);
    } catch (_) {}
    const result = window.EclipseReplayGainCore.composeNormalizationGain(track, {
      mode,
      rmsNormalizeEnabled: rmsEnabled,
      rmsGainDb,
    });
    lastReplayGainResult = result ? { ...result } : null;
    window.audioEngine.setReplayGainDb(result.gainDb, deckId);
    return result;
  }

  window.EclipseReplayGain = {
    getMode: getReplayGainMode,
    setMode: setReplayGainMode,
    apply: applyReplayGain,
    getLastResult: () => (lastReplayGainResult ? { ...lastReplayGainResult } : null),
  };

  const COMP_DEFAULT = {
    enabled: false,
    threshold: -18,
    ratio: 4,
    attack: 0.01,
    release: 0.15,
    knee: 6,
    makeupGainDb: 0,
  };

  function readCompressorState() {
    try {
      const raw = localStorage.getItem(COMP_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            enabled: Boolean(parsed.enabled),
            threshold: clampFinite(parsed.threshold, -60, 0, COMP_DEFAULT.threshold),
            ratio: clampFinite(parsed.ratio, 1, 20, COMP_DEFAULT.ratio),
            attack: clampFinite(parsed.attack, 0.001, 1, COMP_DEFAULT.attack),
            release: clampFinite(parsed.release, 0.01, 1, COMP_DEFAULT.release),
            knee: clampFinite(parsed.knee, 0, 40, COMP_DEFAULT.knee),
            makeupGainDb: clampFinite(parsed.makeupGainDb, -24, 24, COMP_DEFAULT.makeupGainDb),
          };
        }
      }
      const legacy = localStorage.getItem(COMP_LEGACY_KEY) === '1';
      return { ...COMP_DEFAULT, enabled: legacy };
    } catch (_) {
      return { ...COMP_DEFAULT };
    }
  }

  function applyCompressor(state) {
    if (!window.audioEngine) return;
    if (typeof window.audioEngine.setCompressor === 'function') {
      window.audioEngine.setCompressor(state);
    } else if (typeof window.audioEngine.setCompressorEnabled === 'function') {
      window.audioEngine.setCompressorEnabled(Boolean(state.enabled));
    }
  }

  function writeCompressorState(next) {
    const clean = {
      enabled: Boolean(next.enabled),
      threshold: clampFinite(next.threshold, -60, 0, COMP_DEFAULT.threshold),
      ratio: clampFinite(next.ratio, 1, 20, COMP_DEFAULT.ratio),
      attack: clampFinite(next.attack, 0.001, 1, COMP_DEFAULT.attack),
      release: clampFinite(next.release, 0.01, 1, COMP_DEFAULT.release),
      knee: clampFinite(next.knee, 0, 40, COMP_DEFAULT.knee),
      makeupGainDb: clampFinite(next.makeupGainDb, -24, 24, COMP_DEFAULT.makeupGainDb),
    };
    writeJsonStorage(COMP_KEY, clean);
    try { localStorage.setItem(COMP_LEGACY_KEY, clean.enabled ? '1' : '0'); } catch (_) {}
    applyCompressor(clean);
    return clean;
  }

  function getCompressorEnabled() {
    return readCompressorState().enabled;
  }

  function setCompressorEnabled(enabled) {
    const cur = readCompressorState();
    return writeCompressorState({ ...cur, enabled: Boolean(enabled) }).enabled;
  }

  window.EclipseCompressor = {
    isEnabled: getCompressorEnabled,
    getState: readCompressorState,
    setEnabled: setCompressorEnabled,
    setThreshold: (val) => writeCompressorState({ ...readCompressorState(), threshold: val }),
    setRatio: (val) => writeCompressorState({ ...readCompressorState(), ratio: val }),
    setAttack: (val) => writeCompressorState({ ...readCompressorState(), attack: val }),
    setRelease: (val) => writeCompressorState({ ...readCompressorState(), release: val }),
    setKnee: (val) => writeCompressorState({ ...readCompressorState(), knee: val }),
    setMakeupGain: (val) => writeCompressorState({ ...readCompressorState(), makeupGainDb: val }),
    setParams: (patch = {}) => {
      const cur = readCompressorState();
      return writeCompressorState({
        ...cur,
        ...(patch && typeof patch === 'object' ? patch : {}),
      });
    },
    getReductionDb: () => {
      if (window.audioEngine && typeof window.audioEngine.getCompressorReductionDb === 'function') {
        const r = Number(window.audioEngine.getCompressorReductionDb());
        return Number.isFinite(r) ? r : 0;
      }
      if (window.audioEngine && window.audioEngine.standaloneCompressor) {
        const r = Number(window.audioEngine.standaloneCompressor.reduction);
        return Number.isFinite(r) ? r : 0;
      }
      return 0;
    },
    reset: () => writeCompressorState({ ...COMP_DEFAULT }),
  };

  const TUBE_WARMTH_KEY = 'eclipse_tube_warmth_state';
  const TUBE_WARMTH_DEFAULT = { enabled: false, drive: 0.35, mix: 0.35 };
  function normalizeTubeWarmth(st) {
    return {
      enabled: Boolean(st && st.enabled),
      drive: clampFinite(st && st.drive, 0, 1, TUBE_WARMTH_DEFAULT.drive),
      mix: clampFinite(st && st.mix, 0, 1, TUBE_WARMTH_DEFAULT.mix),
    };
  }
  function applyTubeWarmth(state) {
    if (window.audioEngine && typeof window.audioEngine.setTubeWarmth === 'function') {
      window.audioEngine.setTubeWarmth(state);
    }
  }
  function writeTubeWarmth(next) {
    const clean = normalizeTubeWarmth(next);
    writeJsonStorage(TUBE_WARMTH_KEY, clean);
    applyTubeWarmth(clean);
    return clean;
  }
  window.EclipseTubeWarmth = {
    getState: () => normalizeTubeWarmth(readJsonStorage(TUBE_WARMTH_KEY, TUBE_WARMTH_DEFAULT)),
    setEnabled: (enabled) => writeTubeWarmth({ ...window.EclipseTubeWarmth.getState(), enabled: Boolean(enabled) }),
    setDrive: (drive) => writeTubeWarmth({ ...window.EclipseTubeWarmth.getState(), drive }),
    setMix: (mix) => writeTubeWarmth({ ...window.EclipseTubeWarmth.getState(), mix }),
    setParams: ({ drive, mix } = {}) => {
      const cur = window.EclipseTubeWarmth.getState();
      return writeTubeWarmth({
        ...cur,
        drive: drive !== undefined ? drive : cur.drive,
        mix: mix !== undefined ? mix : cur.mix,
      });
    },
    reset: () => writeTubeWarmth({ ...TUBE_WARMTH_DEFAULT }),
  };

  const BASS_ENHANCER_KEY = 'eclipse_bass_enhancer_state';
  const BASS_ENHANCER_DEFAULT = { enabled: false, amount: 0.35, freq: 90 };
  function normalizeBassEnhancer(st) {
    return {
      enabled: Boolean(st && st.enabled),
      amount: clampFinite(st && st.amount, 0, 1, BASS_ENHANCER_DEFAULT.amount),
      freq: clampFinite(st && st.freq, 40, 200, BASS_ENHANCER_DEFAULT.freq),
    };
  }
  function applyBassEnhancer(state) {
    if (window.audioEngine && typeof window.audioEngine.setBassEnhancer === 'function') {
      window.audioEngine.setBassEnhancer({
        enabled: Boolean(state.enabled),
        amount: state.amount,
        freq: state.freq,
        gainDb: state.amount * 10,
        frequency: state.freq,
      });
    }
  }
  function writeBassEnhancer(next) {
    const clean = normalizeBassEnhancer(next);
    writeJsonStorage(BASS_ENHANCER_KEY, clean);
    applyBassEnhancer(clean);
    return clean;
  }
  window.EclipseBassEnhancer = {
    getState: () => normalizeBassEnhancer(readJsonStorage(BASS_ENHANCER_KEY, BASS_ENHANCER_DEFAULT)),
    setEnabled: (enabled) => writeBassEnhancer({ ...window.EclipseBassEnhancer.getState(), enabled: Boolean(enabled) }),
    setAmount: (amount) => writeBassEnhancer({ ...window.EclipseBassEnhancer.getState(), amount }),
    setFreq: (freq) => writeBassEnhancer({ ...window.EclipseBassEnhancer.getState(), freq }),
    setParams: ({ amount, freq } = {}) => {
      const cur = window.EclipseBassEnhancer.getState();
      return writeBassEnhancer({
        ...cur,
        amount: amount !== undefined ? amount : cur.amount,
        freq: freq !== undefined ? freq : cur.freq,
      });
    },
    reset: () => writeBassEnhancer({ ...BASS_ENHANCER_DEFAULT }),
  };

  const CROSSFEED_KEY = 'eclipse_crossfeed_state';
  const CROSSFEED_PRESETS = {
    light: { level: 0.25, cutoffHz: 650 },
    medium: { level: 0.45, cutoffHz: 700 },
    strong: { level: 0.65, cutoffHz: 700 },
  };
  const CROSSFEED_DEFAULT = { enabled: false, level: 0.45, preset: 'medium', cutoffHz: 700 };
  function nearestCrossfeedPreset(level) {
    if (level <= 0.35) return 'light';
    if (level <= 0.55) return 'medium';
    return 'strong';
  }
  function normalizeCrossfeed(st) {
    const rawLevel = clampFinite(st && st.level, 0, 1, CROSSFEED_DEFAULT.level);
    const rawPreset = typeof (st && st.preset) === 'string' ? st.preset.trim().toLowerCase() : '';
    const preset = CROSSFEED_PRESETS[rawPreset] ? rawPreset : nearestCrossfeedPreset(rawLevel);
    const defaultCutoff = CROSSFEED_PRESETS[preset].cutoffHz;
    const cutoffHz = clampFinite(st && st.cutoffHz, 300, 2000, defaultCutoff);
    return {
      enabled: Boolean(st && st.enabled),
      level: rawLevel,
      preset,
      cutoffHz,
    };
  }
  function applyCrossfeed(state) {
    if (window.audioEngine && typeof window.audioEngine.setCrossfeed === 'function') {
      window.audioEngine.setCrossfeed({
        enabled: Boolean(state.enabled),
        level: state.level,
        preset: state.preset,
        cutoffHz: state.cutoffHz,
      });
    }
  }
  function writeCrossfeed(next) {
    const clean = normalizeCrossfeed(next);
    writeJsonStorage(CROSSFEED_KEY, clean);
    applyCrossfeed(clean);
    return clean;
  }
  window.EclipseCrossfeed = {
    getState: () => normalizeCrossfeed(readJsonStorage(CROSSFEED_KEY, CROSSFEED_DEFAULT)),
    setEnabled: (enabled) => writeCrossfeed({ ...window.EclipseCrossfeed.getState(), enabled: Boolean(enabled) }),
    setPreset: (presetName) => {
      const key = typeof presetName === 'string' ? presetName.trim().toLowerCase() : 'medium';
      const p = CROSSFEED_PRESETS[key] || CROSSFEED_PRESETS.medium;
      const cur = window.EclipseCrossfeed.getState();
      return writeCrossfeed({
        ...cur,
        preset: CROSSFEED_PRESETS[key] ? key : 'medium',
        level: p.level,
        cutoffHz: p.cutoffHz,
      });
    },
    setLevel: (level) => {
      if (typeof level === 'string') {
        const key = level.trim().toLowerCase();
        if (CROSSFEED_PRESETS[key]) return window.EclipseCrossfeed.setPreset(key);
      }
      const cur = window.EclipseCrossfeed.getState();
      const safeLevel = clampFinite(level, 0, 1, cur.level);
      const preset = nearestCrossfeedPreset(safeLevel);
      return writeCrossfeed({
        ...cur,
        level: safeLevel,
        preset,
        cutoffHz: CROSSFEED_PRESETS[preset].cutoffHz,
      });
    },
    reset: () => writeCrossfeed({ ...CROSSFEED_DEFAULT }),
  };

  const CENTER_VOCAL_DEFAULT = { enabled: false, strength: 0.7, lowHz: 160, highHz: 6500 };
  function normalizeCenterVocal(st) {
    const lowHz = clampFinite(st && st.lowHz, 80, 300, CENTER_VOCAL_DEFAULT.lowHz);
    const highHz = clampFinite(st && st.highHz, 3000, 10000, CENTER_VOCAL_DEFAULT.highHz);
    return {
      enabled: Boolean(st && st.enabled),
      strength: clampFinite(st && st.strength, 0, 1, CENTER_VOCAL_DEFAULT.strength),
      lowHz: Math.min(lowHz, highHz - 100),
      highHz,
    };
  }
  function applyCenterVocal(state) {
    if (window.audioEngine && typeof window.audioEngine.setCenterVocalReduction === 'function') {
      window.audioEngine.setCenterVocalReduction(state);
    }
  }
  function writeCenterVocal(next) {
    const clean = normalizeCenterVocal(next);
    writeJsonStorage(CENTER_VOCAL_KEY, clean);
    applyCenterVocal(clean);
    return clean;
  }
  window.EclipseCenterVocal = {
    getState: () => normalizeCenterVocal(readJsonStorage(CENTER_VOCAL_KEY, CENTER_VOCAL_DEFAULT)),
    setEnabled: (enabled) => writeCenterVocal({ ...window.EclipseCenterVocal.getState(), enabled: Boolean(enabled) }),
    setStrength: (strength) => writeCenterVocal({ ...window.EclipseCenterVocal.getState(), strength }),
    setParams: (patch = {}) => {
      const cur = window.EclipseCenterVocal.getState();
      return writeCenterVocal({
        ...cur,
        ...(patch && typeof patch === 'object' ? patch : {}),
      });
    },
    reset: () => writeCenterVocal({ ...CENTER_VOCAL_DEFAULT }),
  };

  const PLAY_PAUSE_FADE_KEY = 'eclipse_play_pause_fade_state';
  const PLAY_PAUSE_FADE_DEFAULT = { enabled: false, durationMs: 120 };
  function setPlayPauseFadeDurationMs(ms) {
    const cur = readJsonStorage(PLAY_PAUSE_FADE_KEY, PLAY_PAUSE_FADE_DEFAULT);
    const safeMs = Number.isFinite(Number(ms)) ? Math.max(0, Math.min(2000, Math.round(Number(ms)))) : cur.durationMs;
    const next = { ...cur, durationMs: safeMs };
    writeJsonStorage(PLAY_PAUSE_FADE_KEY, next);
    return next;
  }
  window.EclipsePlayPauseFade = {
    getState: () => readJsonStorage(PLAY_PAUSE_FADE_KEY, PLAY_PAUSE_FADE_DEFAULT),
    setEnabled: (enabled) => {
      const next = { ...readJsonStorage(PLAY_PAUSE_FADE_KEY, PLAY_PAUSE_FADE_DEFAULT), enabled: Boolean(enabled) };
      writeJsonStorage(PLAY_PAUSE_FADE_KEY, next);
      return next;
    },
    setDurationMs: setPlayPauseFadeDurationMs,
    setDuration: setPlayPauseFadeDurationMs,
    reset: () => {
      const next = { ...PLAY_PAUSE_FADE_DEFAULT };
      writeJsonStorage(PLAY_PAUSE_FADE_KEY, next);
      return next;
    },
  };

  function hydrateAudioFxOnEngineReady() {
    applyCompressor(window.EclipseCompressor.getState());
    applyTubeWarmth(window.EclipseTubeWarmth.getState());
    applyBassEnhancer(window.EclipseBassEnhancer.getState());
    applyCrossfeed(window.EclipseCrossfeed.getState());
    applyCenterVocal(window.EclipseCenterVocal.getState());
    window.EclipsePlayPauseFade.getState();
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
