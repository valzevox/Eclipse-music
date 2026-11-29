// JavaScript / track-source-ui.js / Browser & Node / Audio Source Picker & Bulk Re-search
// Part of Eclipse Music Player — MIT License

(function () {
  let playbackResumeGeneration = 0;
  let bulkResearchGeneration = 0;
  let activeBulkAbortController = null;
  let resetSourceGeneration = 0;
  let activeResetAbortController = null;
  let modalSearchAbortController = null;
  const pendingCacheCleanups = new Set();
  const pendingCleanupTimers = new Map();
  const inFlightCleanups = new Map();
  let activeFlushPromise = null;
  const PENDING_CACHE_CLEANUPS_KEY = 'eclipse_pending_cache_cleanups';
  const DEFAULT_CLEANUP_RETRY_DELAYS_MS = [2000, 8000, 30000];
  const DEFAULT_CLEANUP_MAX_RETRIES = 3;

  function getCleanupStorage(options = {}) {
    if (options && options.storage) return options.storage;
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch (_) {}
    return null;
  }

  function loadPersistedCleanups(storage) {
    if (!storage || typeof storage.getItem !== 'function') return [];
    try {
      const raw = storage.getItem(PENDING_CACHE_CLEANUPS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((id) => String(id || '').trim()).filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  }

  function savePersistedCleanups(storage) {
    if (!storage || typeof storage.setItem !== 'function') return;
    try {
      const list = Array.from(pendingCacheCleanups);
      if (list.length === 0 && typeof storage.removeItem === 'function') {
        storage.removeItem(PENDING_CACHE_CLEANUPS_KEY);
      } else {
        storage.setItem(PENDING_CACHE_CLEANUPS_KEY, JSON.stringify(list));
      }
    } catch (_) {}
  }

  for (const id of loadPersistedCleanups(getCleanupStorage())) {
    pendingCacheCleanups.add(id);
  }

  const DEFAULT_PLATFORM_ORDER = ['ytmusic', 'soundcloud', 'youtube'];
  const MIN_CANDIDATE_CONFIDENCE = 1.5;
  const EARLY_STOP_CONFIDENCE = 6.5;
  const VERSION_TAGS = [
    'clean',
    'explicit',
    'live',
    'remix',
    'acoustic',
    'karaoke',
    'cover',
    'sped up',
    'slowed',
    'instrumental'
  ];
  const HEAVY_PENALTY_TAGS = new Set(['karaoke', 'cover', 'sped up', 'slowed', 'instrumental']);

  function getApiConfig() {
    const port = (typeof window !== 'undefined' && window.state && window.state.serverPort) || 3000;
    const token = (typeof window !== 'undefined' && ((window.electronAPI && window.electronAPI.serverToken) || (window.state && window.state.serverToken))) || '';
    return {
      apiBase: `http://127.0.0.1:${port}`,
      token
    };
  }

  function authHeaders(token) {
    return token ? { 'X-Eclipse-Token': token } : {};
  }

  function isLocalTrack(track) {
    if (!track) return true;
    return Boolean(track.isLocal || track.platform === 'local' || track.path || track.filePath);
  }

  function normalizeSearchResults(data) {
    if (Array.isArray(data?.tracks)) return data.tracks;
    if (Array.isArray(data?.results)) return data.results;
    if (Array.isArray(data)) return data;
    return [];
  }

  function tokenize(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(Boolean);
  }

  function tokenSimilarity(a, b) {
    const ta = tokenize(a);
    const tb = tokenize(b);
    if (ta.length === 0 || tb.length === 0) return 0;
    const setA = new Set(ta);
    const setB = new Set(tb);
    let intersection = 0;
    for (const tok of setA) {
      if (setB.has(tok)) intersection++;
    }
    const union = new Set([...setA, ...setB]).size;
    return union > 0 ? intersection / union : 0;
  }

  function extractVersionTags(text) {
    const lower = String(text || '').toLowerCase();
    const found = new Set();
    for (const tag of VERSION_TAGS) {
      const escaped = tag.replace(/\s+/g, '\\s+');
      const re = new RegExp(`\\b${escaped}\\b`, 'i');
      if (re.test(lower)) found.add(tag);
    }
    return found;
  }

  function normalizeDurationSec(track) {
    if (!track) return 0;
    const raw = Number(track.durationSec ?? track.duration ?? track.lengthSeconds ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw > 10000 ? raw / 1000 : raw;
  }

  function scoreCandidate(c, track) {
    if (!c || !c.id) return -Infinity;
    const targetTitle = String(track?.title || '').toLowerCase().trim();
    const targetArtist = String(track?.artist || '').toLowerCase().trim();
    const targetDuration = normalizeDurationSec(track);
    const targetTags = extractVersionTags(targetTitle);

    const ct = String(c.title || '').toLowerCase().trim();
    const ca = String(c.artist || '').toLowerCase().trim();
    let score = 0;

    // Title similarity & containment
    const titleSim = tokenSimilarity(targetTitle, ct);
    score += titleSim * 4;
    if (targetTitle && ct === targetTitle) score += 2;
    else if (targetTitle && ct.includes(targetTitle)) score += 1;

    // Artist similarity & containment
    const artistSim = tokenSimilarity(targetArtist, ca);
    score += artistSim * 3;
    if (targetArtist && ca === targetArtist) score += 1.5;
    else if (targetArtist && ca.includes(targetArtist)) score += 0.75;

    // Duration tolerance
    const candDuration = normalizeDurationSec(c);
    if (targetDuration > 0 && candDuration > 0) {
      const diff = Math.abs(targetDuration - candDuration);
      if (diff <= 5) score += 2;
      else if (diff <= 15) score += 1;
      else if (diff > 45) score -= 2.5;
    }

    // Version tag matching
    const candTags = extractVersionTags(ct);
    for (const tag of candTags) {
      if (targetTags.has(tag)) {
        score += 1.5;
      } else {
        score -= HEAVY_PENALTY_TAGS.has(tag) ? 3 : 1.5;
      }
    }
    for (const tag of targetTags) {
      if (!candTags.has(tag)) {
        score -= 1;
      }
    }

    return score;
  }

  function pickBestCandidate(candidates, track, options = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const minConfidence = Number.isFinite(options.minConfidence) ? options.minConfidence : MIN_CANDIDATE_CONFIDENCE;
    const blockedSet = options.blockedIds instanceof Set
      ? options.blockedIds
      : new Set(Array.isArray(options.blockedIds) ? options.blockedIds : []);

    let best = null;
    let bestScore = -Infinity;

    for (const c of candidates) {
      if (!c || !c.id || blockedSet.has(c.id)) continue;
      const score = scoreCandidate(c, track);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    if (!best || bestScore < minConfidence) {
      return null;
    }
    return best;
  }

  function buildPlatformOrder(track, options = {}) {
    const configured = Array.isArray(options.platforms) && options.platforms.length > 0
      ? options.platforms
      : (Array.isArray(options.platformOrder) && options.platformOrder.length > 0
        ? options.platformOrder
        : (typeof window !== 'undefined' && Array.isArray(window.state?.sourcePlatformOrder) && window.state.sourcePlatformOrder.length > 0
          ? window.state.sourcePlatformOrder
          : DEFAULT_PLATFORM_ORDER));

    const currentPlatform = options.platform || track?.platform;
    const raw = [currentPlatform, ...configured];
    const seen = new Set();
    const order = [];
    for (const p of raw) {
      const norm = String(p || '').trim().toLowerCase();
      if (!norm || norm === 'local' || seen.has(norm)) continue;
      seen.add(norm);
      order.push(norm);
    }
    return order.length > 0 ? order : [...DEFAULT_PLATFORM_ORDER];
  }

  async function searchAcrossPlatforms(track, options = {}) {
    const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) throw new Error('fetch is unavailable');
    const q = `${track?.artist || ''} ${track?.title || ''}`.trim();
    if (!q) return { best: null, bestScore: -Infinity, platform: null, candidates: [], aborted: false };

    const { apiBase, token } = options.apiBase
      ? { apiBase: options.apiBase, token: options.token || '' }
      : getApiConfig();
    const platforms = buildPlatformOrder(track, options);
    const minConfidence = Number.isFinite(options.minConfidence) ? options.minConfidence : MIN_CANDIDATE_CONFIDENCE;
    const earlyStopConfidence = Number.isFinite(options.earlyStopConfidence) ? options.earlyStopConfidence : EARLY_STOP_CONFIDENCE;
    const signal = options.signal || null;
    const collectAll = Boolean(options.collectAll);
    const blockedSet = options.blockedIds instanceof Set
      ? options.blockedIds
      : new Set(Array.isArray(options.blockedIds) ? options.blockedIds : []);

    let best = null;
    let bestScore = -Infinity;
    let bestPlatform = null;
    const allCandidates = [];
    const seenIds = new Set();

    for (const plat of platforms) {
      if (signal && signal.aborted) {
        return { best: null, bestScore: -Infinity, platform: null, candidates: allCandidates, aborted: true };
      }
      try {
        const searchUrl = `${apiBase}/api/search?q=${encodeURIComponent(q)}&platform=${encodeURIComponent(plat)}`;
        const fetchOpts = { headers: authHeaders(token) };
        if (signal) fetchOpts.signal = signal;
        const resp = await fetchFn(searchUrl, fetchOpts);
        if (signal && signal.aborted) {
          return { best: null, bestScore: -Infinity, platform: null, candidates: allCandidates, aborted: true };
        }
        if (!resp || resp.ok === false) continue;
        const data = await resp.json();
        if (signal && signal.aborted) {
          return { best: null, bestScore: -Infinity, platform: null, candidates: allCandidates, aborted: true };
        }
        const list = normalizeSearchResults(data);
        for (const item of list) {
          if (!item || !item.id || blockedSet.has(item.id)) continue;
          const normalized = item.platform ? item : { ...item, platform: plat };
          if (collectAll && !seenIds.has(normalized.id)) {
            seenIds.add(normalized.id);
            allCandidates.push(normalized);
          }
          const score = scoreCandidate(normalized, track);
          if (score > bestScore) {
            bestScore = score;
            best = normalized;
            bestPlatform = normalized.platform || plat;
          }
        }
        if (!collectAll && best && bestScore >= earlyStopConfidence) {
          break;
        }
      } catch (err) {
        if ((signal && signal.aborted) || (err && err.name === 'AbortError')) {
          return { best: null, bestScore: -Infinity, platform: null, candidates: allCandidates, aborted: true };
        }
      }
    }

    if (!best || bestScore < minConfidence) {
      return { best: null, bestScore, platform: null, candidates: allCandidates, aborted: false };
    }
    return { best, bestScore, platform: bestPlatform, candidates: allCandidates, aborted: false };
  }

  function isSameTrack(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.id && b.id && a.id === b.id) return true;
    const at = String(a.title || '').toLowerCase().trim();
    const bt = String(b.title || '').toLowerCase().trim();
    const aa = String(a.artist || '').toLowerCase().trim();
    const ba = String(b.artist || '').toLowerCase().trim();
    return Boolean(at && bt && at === bt && aa === ba);
  }

  function clearTrackPreloadFields(track) {
    if (!track) return;
    delete track._preloadedStreamUrl;
    delete track._preloadedStreamQuality;
    delete track._preloadedStreamUrlExpires;
  }

  function clearManualSourceFields(track) {
    if (!track) return;
    clearTrackPreloadFields(track);
    delete track.sourceId;
    delete track.canonicalUrl;
    delete track.selection;
    if (Object.prototype.hasOwnProperty.call(track, '_originalId')) {
      track.id = track._originalId;
      track.platform = track._originalPlatform;
      track.url = track._originalUrl;
      delete track._originalId;
      delete track._originalPlatform;
      delete track._originalUrl;
    } else if (!isLocalTrack(track)) {
      delete track.url;
    }
  }

  async function restartTrackWithResume(track, resumeAt = 0) {
    if (typeof window === 'undefined' || !window.state || !isSameTrack(window.state.currentTrack, track)) {
      return false;
    }
    if (typeof window.playTrack !== 'function') {
      return false;
    }

    const gen = ++playbackResumeGeneration;
    const audio = window.el && window.el.nativeAudio;
    const shouldSeek = Number.isFinite(resumeAt) && resumeAt > 0.5 && audio && typeof audio.addEventListener === 'function';

    let cleanup = () => {};
    if (shouldSeek) {
      let timerId = null;
      const applySeek = () => {
        if (gen !== playbackResumeGeneration || !isSameTrack(window.state?.currentTrack, track)) {
          cleanup();
          return;
        }
        const dur = Number(audio.duration);
        const target = Number.isFinite(dur) && dur > 0 ? Math.min(resumeAt, Math.max(0, dur - 0.5)) : resumeAt;
        try {
          audio.currentTime = target;
        } catch (_) {}
        cleanup();
      };
      const onAbort = () => cleanup();
      cleanup = () => {
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }
        audio.removeEventListener('loadedmetadata', applySeek);
        audio.removeEventListener('playing', applySeek);
        audio.removeEventListener('seeking', onAbort);
        audio.removeEventListener('error', onAbort);
      };
      audio.addEventListener('loadedmetadata', applySeek);
      audio.addEventListener('playing', applySeek);
      audio.addEventListener('seeking', onAbort);
      audio.addEventListener('error', onAbort);
      timerId = setTimeout(cleanup, 15000);
    }

    try {
      await window.playTrack(
        track,
        window.state.queue,
        window.state.queueIndex,
        window.state.currentTrackContext
      );
      return true;
    } catch (err) {
      playbackResumeGeneration++;
      cleanup();
      throw err;
    }
  }

  function isTrackIdReferencedElsewhere(targetId, excludeTrack, options = {}) {
    if (!targetId) return false;
    const idStr = String(targetId);
    const checkList = (list) => {
      if (!Array.isArray(list)) return false;
      for (const item of list) {
        if (!item || item === excludeTrack) continue;
        if (item.id && String(item.id) === idStr) return true;
        if (item.resolvedYtId && String(item.resolvedYtId) === idStr) return true;
      }
      return false;
    };

    if (checkList(options.tracks)) return true;
    if (checkList(options.libraryTracks)) return true;
    if (checkList(options.queue)) return true;
    if (Array.isArray(options.allPlaylists)) {
      for (const pl of options.allPlaylists) {
        if (pl && checkList(pl.tracks)) return true;
      }
    }
    if (options.currentTrackId && String(options.currentTrackId) === idStr) return true;

    if (typeof window !== 'undefined' && window.state) {
      const st = window.state;
      if (st.currentTrack && st.currentTrack !== excludeTrack && String(st.currentTrack.id || '') === idStr) return true;
      if (checkList(st.queue)) return true;
      if (checkList(st.favorites)) return true;
      if (checkList(st.history)) return true;
      if (checkList(st.localTracks)) return true;
      if (checkList(st.localFiles)) return true;
      if (Array.isArray(st.playlists)) {
        for (const pl of st.playlists) {
          if (pl && checkList(pl.tracks)) return true;
        }
      }
    }
    return false;
  }

  function clearCleanupTimer(idStr) {
    const existing = pendingCleanupTimers.get(idStr);
    if (existing) {
      clearTimeout(existing);
      pendingCleanupTimers.delete(idStr);
    }
  }

  async function executeOfflineDeleteWithRetry(idStr, track, options = {}, attemptIndex = 0) {
    const storage = getCleanupStorage(options);
    if (!idStr || idStr.startsWith('local_') || isTrackIdReferencedElsewhere(idStr, track, options)) {
      clearCleanupTimer(idStr);
      pendingCacheCleanups.delete(idStr);
      savePersistedCleanups(storage);
      return { status: 'skipped' };
    }

    const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) return { status: 'failed' };
    const { apiBase, token } = options.apiBase
      ? { apiBase: options.apiBase, token: options.token || '' }
      : getApiConfig();

    try {
      const resp = await fetchFn(`${apiBase}/api/offline-delete?id=${encodeURIComponent(idStr)}`, {
        method: 'POST',
        headers: authHeaders(token)
      });
      if (resp && resp.ok === false) {
        throw new Error(`offline-delete failed (${resp.status})`);
      }
      clearCleanupTimer(idStr);
      pendingCacheCleanups.delete(idStr);
      savePersistedCleanups(storage);
      return { status: 'succeeded' };
    } catch (err) {
      if (typeof options.onCacheCleanupError === 'function') {
        options.onCacheCleanupError(idStr, err);
      }
      const retryDelays = Array.isArray(options.retryDelaysMs)
        ? options.retryDelaysMs
        : DEFAULT_CLEANUP_RETRY_DELAYS_MS;
      const maxRetries = Number.isFinite(options.maxRetries)
        ? Math.max(0, options.maxRetries)
        : DEFAULT_CLEANUP_MAX_RETRIES;

      if (attemptIndex < maxRetries) {
        const delay = retryDelays.length > 0
          ? Math.max(0, Number(retryDelays[Math.min(attemptIndex, retryDelays.length - 1)]) || 0)
          : 0;
        if (options.awaitRetries) {
          await new Promise((r) => setTimeout(r, delay));
          return executeOfflineDeleteWithRetry(idStr, track, options, attemptIndex + 1);
        }
        clearCleanupTimer(idStr);
        const timer = setTimeout(() => {
          pendingCleanupTimers.delete(idStr);
          runCleanupAttempt(idStr, track, options, attemptIndex + 1);
        }, delay);
        if (timer && typeof timer.unref === 'function') timer.unref();
        pendingCleanupTimers.set(idStr, timer);
        return { status: 'retrying' };
      }

      clearCleanupTimer(idStr);
      savePersistedCleanups(storage);
      return { status: 'failed' };
    }
  }

  function runCleanupAttempt(idStr, track, options = {}, attemptIndex = 0) {
    if (inFlightCleanups.has(idStr)) {
      return inFlightCleanups.get(idStr);
    }
    const p = executeOfflineDeleteWithRetry(idStr, track, options, attemptIndex)
      .finally(() => {
        if (inFlightCleanups.get(idStr) === p) {
          inFlightCleanups.delete(idStr);
        }
      });
    inFlightCleanups.set(idStr, p);
    return p;
  }

  function scheduleOfflineCacheCleanup(prevId, newId, track, options = {}) {
    if (!prevId || !newId || String(prevId) === String(newId)) return false;
    const idStr = String(prevId);
    if (isLocalTrack(track) || idStr.startsWith('local_')) return false;
    if (isTrackIdReferencedElsewhere(idStr, track, options)) return false;

    const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) return false;

    const storage = getCleanupStorage(options);
    pendingCacheCleanups.add(idStr);
    savePersistedCleanups(storage);
    clearCleanupTimer(idStr);

    Promise.resolve().then(() => runCleanupAttempt(idStr, track, options, 0));
    return true;
  }

  async function flushPendingCacheCleanups(options = {}) {
    if (activeFlushPromise) {
      return activeFlushPromise;
    }

    activeFlushPromise = (async () => {
      const storage = getCleanupStorage(options);
      for (const id of loadPersistedCleanups(storage)) {
        pendingCacheCleanups.add(id);
      }
      const ids = Array.from(pendingCacheCleanups);
      if (ids.length === 0) {
        return { total: 0, succeeded: 0, failed: 0, skipped: 0 };
      }

      const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
      if (!fetchFn) {
        return { total: ids.length, succeeded: 0, failed: 0, skipped: ids.length };
      }

      let succeeded = 0;
      let failed = 0;
      let skipped = 0;
      const retryOpts = { ...options, awaitRetries: true };

      for (const idStr of ids) {
        clearCleanupTimer(idStr);
        let res = await runCleanupAttempt(idStr, null, retryOpts, 0);
        if (res && res.status === 'retrying') {
          clearCleanupTimer(idStr);
          res = await runCleanupAttempt(idStr, null, retryOpts, 0);
        }
        if (res.status === 'succeeded') succeeded++;
        else if (res.status === 'skipped') skipped++;
        else failed++;
      }

      return { total: ids.length, succeeded, failed, skipped };
    })();

    try {
      return await activeFlushPromise;
    } finally {
      activeFlushPromise = null;
    }
  }

  function cancelBulkResearch() {
    bulkResearchGeneration++;
    if (activeBulkAbortController) {
      try {
        activeBulkAbortController.abort();
      } catch (_) {}
      activeBulkAbortController = null;
    }
  }

  async function bulkResearchPlaylistTracks(tracks, options = {}) {
    if (!Array.isArray(tracks) || tracks.length === 0) {
      return { total: 0, updated: 0, skipped: 0, failed: 0, aborted: false };
    }
    const concurrency = Math.max(1, Math.min(5, Number(options.concurrency) || 3));
    const platform = options.platform || 'ytmusic';
    const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) throw new Error('fetch is unavailable');

    cancelBulkResearch();
    const gen = bulkResearchGeneration;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeBulkAbortController = controller;

    const externalSignal = options.signal;
    const onExternalAbort = () => {
      if (controller && !controller.signal.aborted) {
        controller.abort();
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else if (typeof externalSignal.addEventListener === 'function') {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const isAborted = () => Boolean(
      gen !== bulkResearchGeneration ||
      (controller && controller.signal.aborted) ||
      (externalSignal && externalSignal.aborted)
    );

    const { apiBase, token } = options.apiBase ? { apiBase: options.apiBase, token: options.token || '' } : getApiConfig();
    const currentTrackId = options.currentTrackId || null;

    const targets = tracks.filter((t) => t && !isLocalTrack(t));
    const skipped = tracks.length - targets.length;
    let updated = 0;
    let failed = 0;
    let cursor = 0;

    async function worker() {
      while (cursor < targets.length && !isAborted()) {
        const idx = cursor++;
        const track = targets[idx];
        const q = `${track.artist || ''} ${track.title || ''}`.trim();
        try {
          if (!q) {
            failed++;
            continue;
          }
          const searchRes = await searchAcrossPlatforms(track, {
            apiBase,
            token,
            fetchFn,
            platform,
            platforms: options.platforms,
            signal: controller ? controller.signal : undefined,
            earlyStopConfidence: options.earlyStopConfidence,
            minConfidence: options.minConfidence
          });
          if (isAborted() || searchRes.aborted) break;
          const best = searchRes.best;
          if (!best || !best.id) {
            failed++;
            continue;
          }

          const prevId = track.id;
          const resolvedPlatform = best.platform || searchRes.platform || platform;
          const isCurrent = currentTrackId && (track.id === currentTrackId);
          if (!isCurrent) {
            track.id = best.id;
            track.platform = resolvedPlatform;
            track.url = best.url || `https://www.youtube.com/watch?v=${best.id}`;
            if (best.thumbnail) track.thumbnail = best.thumbnail;
            clearTrackPreloadFields(track);
            if (prevId && prevId !== best.id) {
              scheduleOfflineCacheCleanup(prevId, best.id, track, {
                ...options,
                tracks,
                apiBase,
                token,
                fetchFn,
                currentTrackId
              });
            }
          }

          const saveOpts = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
            body: JSON.stringify({
              artist: track.artist || '',
              title: track.title || '',
              provider: resolvedPlatform,
              sourceId: best.id,
              canonicalUrl: best.url || `https://www.youtube.com/watch?v=${best.id}`,
              sourceMeta: {
                title: best.title || track.title || '',
                artist: best.artist || track.artist || '',
                thumbnail: best.thumbnail || track.thumbnail || ''
              },
              selection: 'auto'
            })
          };
          if (controller) saveOpts.signal = controller.signal;
          const saveResp = await fetchFn(`${apiBase}/api/track-source`, saveOpts);
          if (isAborted()) break;
          if (saveResp && saveResp.ok === false) {
            failed++;
            continue;
          }
          updated++;
        } catch (err) {
          if (isAborted() || (err && err.name === 'AbortError')) break;
          failed++;
        } finally {
          if (typeof options.onProgress === 'function' && !isAborted()) {
            options.onProgress({ done: updated + failed, total: targets.length, updated, failed });
          }
        }
      }
    }

    try {
      const workers = Array.from({ length: Math.min(concurrency, targets.length) }, () => worker());
      await Promise.all(workers);
    } finally {
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (activeBulkAbortController === controller) {
        activeBulkAbortController = null;
      }
    }

    const result = { total: targets.length, updated, skipped, failed, aborted: isAborted() };
    if (typeof options.onComplete === 'function' && !result.aborted) {
      options.onComplete(result);
    }
    return result;
  }

  function cancelResetTrackAudioSource() {
    resetSourceGeneration++;
    if (activeResetAbortController) {
      try {
        activeResetAbortController.abort();
      } catch (_) {}
      activeResetAbortController = null;
    }
  }

  async function resetTrackAudioSource(track, options = {}) {
    if (!track || isLocalTrack(track)) {
      return { success: false, skipped: true };
    }
    const fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) throw new Error('fetch is unavailable');

    cancelResetTrackAudioSource();
    const gen = resetSourceGeneration;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeResetAbortController = controller;

    const externalSignal = options.signal;
    const onExternalAbort = () => {
      if (controller && !controller.signal.aborted) controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else if (typeof externalSignal.addEventListener === 'function') {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const isAborted = () => Boolean(
      gen !== resetSourceGeneration ||
      (controller && controller.signal.aborted) ||
      (externalSignal && externalSignal.aborted)
    );

    const { apiBase, token } = options.apiBase
      ? { apiBase: options.apiBase, token: options.token || '' }
      : getApiConfig();
    const q = `${track.artist || ''} ${track.title || ''}`.trim();

    try {
      const resetOpts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
        body: JSON.stringify({ artist: track.artist || '', title: track.title || '' })
      };
      if (controller) resetOpts.signal = controller.signal;
      const resetResp = await fetchFn(`${apiBase}/api/track-source/reset`, resetOpts);
      if (isAborted()) return { success: false, aborted: true };
      const resetData = await resetResp.json().catch(() => ({}));
      if (!resetResp.ok || resetData?.success === false) {
        throw new Error(resetData?.error || `Reset failed (${resetResp.status})`);
      }

      const wasCurrent = typeof window !== 'undefined' && isSameTrack(window.state?.currentTrack, track);
      const resumeAt = wasCurrent ? (window.el?.nativeAudio?.currentTime || 0) : 0;

      clearManualSourceFields(track);
      delete track.resolvedYtId;
      delete track.streamUrl;
      if (wasCurrent && window.state.currentTrack && window.state.currentTrack !== track) {
        clearManualSourceFields(window.state.currentTrack);
        delete window.state.currentTrack.resolvedYtId;
        delete window.state.currentTrack.streamUrl;
      }

      let resolvedCandidate = null;
      if (q && options.resolveAuto !== false) {
        const searchRes = await searchAcrossPlatforms(track, {
          apiBase,
          token,
          fetchFn,
          platforms: options.platforms,
          signal: controller ? controller.signal : undefined,
          earlyStopConfidence: options.earlyStopConfidence,
          minConfidence: options.minConfidence
        });
        if (isAborted() || searchRes.aborted) return { success: false, aborted: true };
        if (searchRes.best && searchRes.best.id) {
          resolvedCandidate = searchRes.best;
          const resolvedPlatform = searchRes.best.platform || searchRes.platform || track.platform || 'ytmusic';
          track.id = searchRes.best.id;
          track.platform = resolvedPlatform;
          track.url = searchRes.best.url || `https://www.youtube.com/watch?v=${searchRes.best.id}`;
          if (wasCurrent && window.state.currentTrack && window.state.currentTrack !== track) {
            window.state.currentTrack.id = track.id;
            window.state.currentTrack.platform = track.platform;
            window.state.currentTrack.url = track.url;
          }
        }
      }

      if (wasCurrent && !isAborted()) {
        await restartTrackWithResume(track, resumeAt);
      }

      return { success: true, candidate: resolvedCandidate, wasCurrent };
    } finally {
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      if (activeResetAbortController === controller) {
        activeResetAbortController = null;
      }
    }
  }

  async function openChangeAudioSourceModal(track) {
    if (!track || typeof document === 'undefined') return;
    const { apiBase, token } = getApiConfig();
    const q = `${track.artist || ''} ${track.title || ''}`.trim();

    if (modalSearchAbortController) {
      try { modalSearchAbortController.abort(); } catch (_) {}
    }
    modalSearchAbortController = typeof AbortController === 'function' ? new AbortController() : null;
    const modalSignal = modalSearchAbortController ? modalSearchAbortController.signal : undefined;

    let modal = document.getElementById('eclipse-track-source-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'eclipse-track-source-modal';
      modal.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.6);backdrop-filter:blur(8px);';
      document.body.appendChild(modal);
    }

    const card = document.createElement('div');
    card.style.cssText = 'width:440px;max-width:92vw;max-height:75vh;overflow:auto;padding:18px;border-radius:18px;background:rgba(20,20,32,0.94);backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.12);color:#fff;';
    card.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;"><strong style="font-size:15px;">Change Audio Source</strong><button id="ts-close-btn" style="background:none;border:none;color:#fff;font-size:20px;cursor:pointer;">×</button></div><div id="ts-list" style="font-size:13px;opacity:0.8;">Searching alternative sources...</div>';
    modal.innerHTML = '';
    modal.appendChild(card);
    modal.style.display = 'flex';

    card.querySelector('#ts-close-btn').onclick = () => {
      if (modalSearchAbortController) {
        try { modalSearchAbortController.abort(); } catch (_) {}
      }
      modal.style.display = 'none';
    };

    try {
      const searchRes = await searchAcrossPlatforms(track, {
        apiBase,
        token,
        signal: modalSignal,
        collectAll: true
      });
      if (searchRes.aborted) return;
      const list = searchRes.candidates.slice(0, 8);
      const listEl = card.querySelector('#ts-list');
      listEl.innerHTML = '';

      const resetBtn = document.createElement('button');
      resetBtn.textContent = 'Reset to Auto Source';
      resetBtn.style.cssText = 'width:100%;padding:8px 12px;margin-bottom:10px;border-radius:10px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14);color:#fff;cursor:pointer;font-size:12px;';
      resetBtn.onclick = async () => {
        resetBtn.disabled = true;
        try {
          const res = await resetTrackAudioSource(track);
          if (res && res.aborted) return;
          modal.style.display = 'none';
          if (typeof window.showToast === 'function') window.showToast('Audio source reset to auto', 'info');
        } catch (err) {
          resetBtn.disabled = false;
          if (typeof window.showToast === 'function') window.showToast(err?.message || 'Failed to reset audio source', 'error');
        }
      };
      listEl.appendChild(resetBtn);

      if (list.length === 0) {
        const emptyEl = document.createElement('div');
        emptyEl.style.cssText = 'padding:12px 4px;font-size:12px;opacity:0.75;text-align:center;';
        emptyEl.textContent = 'No alternative sources found.';
        listEl.appendChild(emptyEl);
        return;
      }

      for (const cand of list) {
        const row = document.createElement('button');
        row.style.cssText = 'display:flex;flex-direction:column;align-items:flex-start;width:100%;text-align:left;padding:9px 11px;margin-bottom:6px;border-radius:10px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);color:#fff;cursor:pointer;';
        const t = document.createElement('span');
        t.style.cssText = 'font-size:13px;font-weight:600;';
        t.textContent = cand.title || cand.id;
        const sub = document.createElement('span');
        sub.style.cssText = 'font-size:11px;opacity:0.7;';
        sub.textContent = `${cand.artist || ''} • ${cand.platform || 'youtube'}`;
        row.appendChild(t);
        row.appendChild(sub);
        row.onclick = async () => {
          row.disabled = true;
          try {
            if (track.id && track.id !== cand.id) {
              await fetch(`${apiBase}/api/track-source/block`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
                body: JSON.stringify({ artist: track.artist || '', title: track.title || '', sourceId: track.id })
              }).catch(() => {});
            }
            const saveResp = await fetch(`${apiBase}/api/track-source`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
              body: JSON.stringify({
                artist: track.artist || '',
                title: track.title || '',
                provider: cand.platform || 'youtube',
                sourceId: cand.id,
                canonicalUrl: cand.url || `https://www.youtube.com/watch?v=${cand.id}`,
                sourceMeta: { title: cand.title || track.title, artist: cand.artist || track.artist, thumbnail: cand.thumbnail || '' },
                selection: 'manual'
              })
            });
            const saveData = await saveResp.json().catch(() => ({}));
            if (!saveResp.ok || saveData?.success === false) {
              throw new Error(saveData?.error || `Failed to save source (${saveResp.status})`);
            }

            const wasCurrent = isSameTrack(window.state?.currentTrack, track);
            const resumeAt = wasCurrent ? (window.el?.nativeAudio?.currentTime || 0) : 0;

            if (!Object.prototype.hasOwnProperty.call(track, '_originalId')) {
              track._originalId = track.id;
              track._originalPlatform = track.platform;
              track._originalUrl = track.url;
            }
            track.id = cand.id;
            track.platform = cand.platform || 'youtube';
            track.url = cand.url || `https://www.youtube.com/watch?v=${cand.id}`;
            track.selection = 'manual';
            clearTrackPreloadFields(track);

            if (wasCurrent && window.state.currentTrack && window.state.currentTrack !== track) {
              window.state.currentTrack.id = track.id;
              window.state.currentTrack.platform = track.platform;
              window.state.currentTrack.url = track.url;
              window.state.currentTrack.selection = 'manual';
              clearTrackPreloadFields(window.state.currentTrack);
            }

            if (wasCurrent) {
              await restartTrackWithResume(track, resumeAt);
            }

            modal.style.display = 'none';
            if (typeof window.showToast === 'function') window.showToast('Audio source updated', 'success');
          } catch (err) {
            row.disabled = false;
            if (typeof window.showToast === 'function') window.showToast(err?.message || 'Failed to update audio source', 'error');
          }
        };
        listEl.appendChild(row);
      }
    } catch (err) {
      const listEl = card.querySelector('#ts-list');
      if (listEl) listEl.textContent = 'Failed to load alternative sources.';
    }
  }

  const api = {
    DEFAULT_PLATFORM_ORDER,
    MIN_CANDIDATE_CONFIDENCE,
    EARLY_STOP_CONFIDENCE,
    isLocalTrack,
    normalizeSearchResults,
    scoreCandidate,
    pickBestCandidate,
    buildPlatformOrder,
    searchAcrossPlatforms,
    isTrackIdReferencedElsewhere,
    PENDING_CACHE_CLEANUPS_KEY,
    scheduleOfflineCacheCleanup,
    flushPendingCacheCleanups,
    getPendingCacheCleanups: () => Array.from(pendingCacheCleanups),
    restartTrackWithResume,
    cancelBulkResearch,
    bulkResearchPlaylistTracks,
    cancelResetTrackAudioSource,
    resetTrackAudioSource,
    openChangeAudioSourceModal
  };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    window.EclipseTrackSourceUI = api;
  }
})();
