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
    const host = document.querySelector('.np-meta') || document.querySelector('.now-playing-meta');
    if (!host) return;
    let badge = host.querySelector('[data-ryd-badge]');
    if (!votes || localStorage.getItem('eclipse_ryd_enabled') === '0') {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement('div');
      badge.setAttribute('data-ryd-badge', '1');
      badge.style.cssText = 'font-size:11px;opacity:.82;margin-top:2px;display:inline-flex;gap:8px;align-items:center;';
      host.appendChild(badge);
    }
    const fmt = window.EclipseRydCore ? window.EclipseRydCore.formatCount : String;
    badge.textContent = `👍 ${fmt(votes.likes)} · 👎 ${fmt(votes.dislikes)}`;
  }

  async function updateVotesForTrack(track) {
    const id = track && (track.videoId || track.id);
    const isYt = track && (!track.platform || track.platform === 'youtube' || track.source === 'youtube');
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
      const res = await fetch(`https://returnyoutubedislikeapi.com/votes?videoId=${encodeURIComponent(id)}`);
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

  // #8 ListenBrainz Scrobbler
  window.EclipseListenBrainz = {
    submit: async (type, track, listenedAtSec) => {
      const token = (localStorage.getItem('eclipse_listenbrainz_token') || '').trim();
      if (!token || !window.EclipseListenBrainzCore) return false;
      const body = window.EclipseListenBrainzCore.buildListenPayload(type, track, listenedAtSec);
      if (!body) return false;
      try {
        const res = await fetch('https://api.listenbrainz.org/1/submit-listens', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Token ${token}`,
          },
          body: JSON.stringify(body),
        });
        return res.ok;
      } catch (_) {
        return false;
      }
    },
  };

  // #11 ReplayGain
  function applyReplayGain(track) {
    if (!track || track.loudnessDb == null || localStorage.getItem('eclipse_replaygain') === '0') return;
    if (!window.EclipseReplayGainCore || !window.audioEngine || typeof window.audioEngine.setNormalizeGainDb !== 'function') return;
    const db = window.EclipseReplayGainCore.loudnessDbToGainDb(track.loudnessDb);
    window.audioEngine.setNormalizeGainDb(db);
  }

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
})();
