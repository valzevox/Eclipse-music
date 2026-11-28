// JavaScript / track-source-ui.js / Browser & Node / Audio Source Picker & Bulk Re-search
// Part of Eclipse Music Player — MIT License

(function () {
  let playbackResumeGeneration = 0;
  let bulkResearchGeneration = 0;
  let activeBulkAbortController = null;

  const MIN_CANDIDATE_CONFIDENCE = 1.5;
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

  function pickBestCandidate(candidates, track) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const targetTitle = String(track?.title || '').toLowerCase().trim();
    const targetArtist = String(track?.artist || '').toLowerCase().trim();
    const targetDuration = normalizeDurationSec(track);
    const targetTags = extractVersionTags(targetTitle);

    let best = null;
    let bestScore = -Infinity;

    for (const c of candidates) {
      if (!c || !c.id) continue;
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

      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    if (!best || bestScore < MIN_CANDIDATE_CONFIDENCE) {
      return null;
    }
    return best;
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
        if (!q) {
          failed++;
          continue;
        }
        try {
          const searchUrl = `${apiBase}/api/search?q=${encodeURIComponent(q)}&platform=${encodeURIComponent(platform)}`;
          const fetchOpts = { headers: authHeaders(token) };
          if (controller) fetchOpts.signal = controller.signal;
          const resp = await fetchFn(searchUrl, fetchOpts);
          if (isAborted()) break;
          if (resp && resp.ok === false) {
            failed++;
            continue;
          }
          const data = await resp.json();
          if (isAborted()) break;
          const list = normalizeSearchResults(data);
          const best = pickBestCandidate(list, track);
          if (!best || !best.id) {
            failed++;
            continue;
          }

          // Preserve currently playing track identity if it matches
          const isCurrent = currentTrackId && (track.id === currentTrackId);
          if (!isCurrent) {
            track.id = best.id;
            track.platform = best.platform || platform;
            track.url = best.url || `https://www.youtube.com/watch?v=${best.id}`;
            if (best.thumbnail) track.thumbnail = best.thumbnail;
            clearTrackPreloadFields(track);
          }

          const saveOpts = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
            body: JSON.stringify({
              artist: track.artist || '',
              title: track.title || '',
              provider: best.platform || platform,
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
        }
        if (typeof options.onProgress === 'function' && !isAborted()) {
          options.onProgress({ done: updated + failed, total: targets.length, updated, failed });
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

  async function openChangeAudioSourceModal(track) {
    if (!track || typeof document === 'undefined') return;
    const { apiBase, token } = getApiConfig();
    const q = `${track.artist || ''} ${track.title || ''}`.trim();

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

    card.querySelector('#ts-close-btn').onclick = () => { modal.style.display = 'none'; };

    try {
      const resp = await fetch(`${apiBase}/api/search?q=${encodeURIComponent(q)}&platform=${encodeURIComponent(track.platform || 'ytmusic')}`, {
        headers: authHeaders(token)
      });
      if (!resp.ok) throw new Error(`Search failed (${resp.status})`);
      const data = await resp.json();
      const list = normalizeSearchResults(data).slice(0, 8);
      const listEl = card.querySelector('#ts-list');
      listEl.innerHTML = '';

      const resetBtn = document.createElement('button');
      resetBtn.textContent = 'Reset to Auto Source';
      resetBtn.style.cssText = 'width:100%;padding:8px 12px;margin-bottom:10px;border-radius:10px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14);color:#fff;cursor:pointer;font-size:12px;';
      resetBtn.onclick = async () => {
        resetBtn.disabled = true;
        try {
          const resetResp = await fetch(`${apiBase}/api/track-source/reset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
            body: JSON.stringify({ artist: track.artist || '', title: track.title || '' })
          });
          const resetData = await resetResp.json().catch(() => ({}));
          if (!resetResp.ok || resetData?.success === false) {
            throw new Error(resetData?.error || `Reset failed (${resetResp.status})`);
          }

          const wasCurrent = isSameTrack(window.state?.currentTrack, track);
          const resumeAt = wasCurrent ? (window.el?.nativeAudio?.currentTime || 0) : 0;

          clearManualSourceFields(track);
          if (wasCurrent && window.state.currentTrack && window.state.currentTrack !== track) {
            clearManualSourceFields(window.state.currentTrack);
          }

          if (wasCurrent && q) {
            try {
              const autoResp = await fetch(`${apiBase}/api/search?q=${encodeURIComponent(q)}&platform=${encodeURIComponent(track.platform || 'ytmusic')}`, {
                headers: authHeaders(token)
              });
              if (autoResp.ok) {
                const autoData = await autoResp.json();
                const autoBest = pickBestCandidate(normalizeSearchResults(autoData), track);
                if (autoBest && autoBest.id) {
                  track.id = autoBest.id;
                  track.platform = autoBest.platform || track.platform || 'ytmusic';
                  track.url = autoBest.url || `https://www.youtube.com/watch?v=${autoBest.id}`;
                  if (window.state.currentTrack && window.state.currentTrack !== track) {
                    window.state.currentTrack.id = track.id;
                    window.state.currentTrack.platform = track.platform;
                    window.state.currentTrack.url = track.url;
                  }
                }
              }
            } catch (_) {}
            await restartTrackWithResume(track, resumeAt);
          }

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
    isLocalTrack,
    normalizeSearchResults,
    pickBestCandidate,
    restartTrackWithResume,
    cancelBulkResearch,
    bulkResearchPlaylistTracks,
    openChangeAudioSourceModal
  };

  if (typeof module !== 'undefined') {
    module.exports = api;
  } else {
    window.EclipseTrackSourceUI = api;
  }
})();
