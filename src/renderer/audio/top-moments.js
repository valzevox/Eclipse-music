// JavaScript / top-moments.js / Browser & Node / Top Moment Seekbar Markers
// Part of Eclipse Music Player — MIT License

(function () {
  const STORAGE_KEY = 'eclipse_top_moments';
  const LEGACY_STORAGE_KEY = 'eclipse_top_moments_v1';
  const SEEKBAR_IDS = ['scrubber-track', 'tvk-scrubber-track'];
  let migrated = false;

  function normalizeMetaKey(track) {
    if (!track || typeof track !== 'object') return '';
    const artist = String(track.artist || '').toLowerCase().trim();
    const title = String(track.title || '').toLowerCase().trim();
    if (!artist && !title) return '';
    return `${artist}::${title}`;
  }

  function normalizeLegacyDashKey(track) {
    if (!track || typeof track !== 'object') return '';
    const artist = String(track.artist || '').trim().toLowerCase();
    const title = String(track.title || '').trim().toLowerCase();
    if (!artist || !title) return '';
    return `${artist} - ${title}`;
  }

  function getTrackKey(track) {
    if (!track) return '';
    if (typeof track === 'string' || typeof track === 'number') return String(track);
    const globalCanonical = (typeof globalThis !== 'undefined' && typeof globalThis.getTrackCanonicalId === 'function')
      ? globalThis.getTrackCanonicalId
      : (typeof window !== 'undefined' && typeof window.getTrackCanonicalId === 'function' ? window.getTrackCanonicalId : null);
    if (globalCanonical) {
      const cid = globalCanonical(track);
      if (cid) return String(cid);
    }
    if (track.canonicalId) return String(track.canonicalId);
    const platform = track.platform || 'yt';
    if (track.id) return `${platform}:${track.id}`;
    if (track.url || track.videoId) return `${platform}:${track.url || track.videoId}`;
    const t = String(track.title || '').trim().toLowerCase();
    const a = String(track.artist || '').trim().toLowerCase();
    const d = Math.round(Number(track.duration) || 0);
    if (!t && !a) return '';
    return `${platform}:${t}|${a}|${d}`;
  }

  function normalizeMomentList(val) {
    if (Array.isArray(val)) {
      return val
        .filter((m) => m && Number.isFinite(Number(m.timeSec)) && Number(m.timeSec) >= 0)
        .map((m, idx) => ({
          id: m.id ? String(m.id) : `tm_${idx}_${Math.round(Number(m.timeSec) * 10)}`,
          timeSec: Math.round(Number(m.timeSec) * 10) / 10,
          label: String(m.label || 'Top Moment').slice(0, 40)
        }))
        .sort((a, b) => a.timeSec - b.timeSec);
    }
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return [{ id: 'tm_pin', timeSec: Math.round(val * 10) / 10, label: 'Top Moment' }];
    }
    return [];
  }

  function mergeMomentLists(baseList, extraList) {
    const merged = [...baseList];
    for (const item of extraList) {
      const dup = merged.some((m) => m.id === item.id || Math.abs(m.timeSec - item.timeSec) < 0.2);
      if (!dup) merged.push(item);
    }
    merged.sort((a, b) => a.timeSec - b.timeSec);
    return merged;
  }

  function migrateLegacy(store) {
    if (migrated || !store) return;
    migrated = true;
    try {
      const legacyRaw = store.getItem(LEGACY_STORAGE_KEY);
      if (!legacyRaw) return;
      const legacy = JSON.parse(legacyRaw);
      if (legacy && typeof legacy === 'object') {
        const currentRaw = store.getItem(STORAGE_KEY);
        const current = currentRaw ? JSON.parse(currentRaw) : {};
        const merged = (current && typeof current === 'object') ? { ...current } : {};
        for (const [k, v] of Object.entries(legacy)) {
          const incoming = normalizeMomentList(v);
          if (!incoming.length) continue;
          if (merged[k] === undefined) {
            merged[k] = incoming;
          } else {
            merged[k] = mergeMomentLists(normalizeMomentList(merged[k]), incoming);
          }
        }
        store.setItem(STORAGE_KEY, JSON.stringify(merged));
      }
      if (typeof store.removeItem === 'function') {
        store.removeItem(LEGACY_STORAGE_KEY);
      }
    } catch (_) {}
  }

  function resetMigrationForTest() {
    migrated = false;
  }

  function readAll(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return {};
    migrateLegacy(store);
    try {
      const raw = store.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function writeAll(data, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return;
    try {
      store.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (_) {}
  }

  function getCandidateLegacyKeys(track, primaryKey) {
    const keys = [];
    if (track && typeof track === 'object') {
      if (track.id) {
        const rawId = String(track.id);
        if (rawId !== primaryKey) keys.push(rawId);
      }
      const metaKey = normalizeMetaKey(track);
      if (metaKey && metaKey !== primaryKey) keys.push(metaKey);
      const dashKey = normalizeLegacyDashKey(track);
      if (dashKey && dashKey !== primaryKey) keys.push(dashKey);
    }
    return keys;
  }

  function resolveAndMigrateTrackMoments(track, storage) {
    const primaryKey = getTrackKey(track);
    if (!primaryKey) return { primaryKey: '', list: [], all: {} };
    const all = readAll(storage);
    let list = normalizeMomentList(all[primaryKey]);
    let dirty = false;

    const legacyKeys = getCandidateLegacyKeys(track, primaryKey);
    for (const lk of legacyKeys) {
      if (all[lk] !== undefined) {
        const legacyList = normalizeMomentList(all[lk]);
        if (legacyList.length) {
          list = mergeMomentLists(list, legacyList);
          dirty = true;
        }
        if (lk !== normalizeMetaKey(track)) {
          delete all[lk];
          dirty = true;
        }
      }
    }

    if (dirty) {
      if (list.length) {
        all[primaryKey] = list;
        const metaKey = normalizeMetaKey(track);
        if (metaKey && metaKey !== primaryKey) all[metaKey] = list;
      } else {
        delete all[primaryKey];
      }
      writeAll(all, storage);
    }

    return { primaryKey, list, all };
  }

  function getMoments(track, storage) {
    const { list } = resolveAndMigrateTrackMoments(track, storage);
    return list;
  }

  function addMoment(track, { timeSec, label = 'Top Moment' } = {}, storage) {
    const { primaryKey, list, all } = resolveAndMigrateTrackMoments(track, storage);
    if (!primaryKey || !Number.isFinite(timeSec) || timeSec < 0) return null;
    const entry = {
      id: `tm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timeSec: Math.round(timeSec * 10) / 10,
      label: String(label || 'Top Moment').slice(0, 40)
    };
    const next = [...list, entry].sort((a, b) => a.timeSec - b.timeSec);
    all[primaryKey] = next;
    const metaKey = normalizeMetaKey(track);
    if (metaKey && metaKey !== primaryKey) {
      all[metaKey] = next;
    }
    writeAll(all, storage);
    return entry;
  }

  function removeMoment(track, momentId, storage) {
    const { primaryKey, list, all } = resolveAndMigrateTrackMoments(track, storage);
    if (!primaryKey || !momentId) return false;
    const next = list.filter((m) => m.id !== momentId);
    if (next.length === list.length) return false;
    if (next.length) {
      all[primaryKey] = next;
    } else {
      delete all[primaryKey];
    }
    const metaKey = normalizeMetaKey(track);
    if (metaKey && metaKey !== primaryKey) {
      if (next.length) all[metaKey] = next;
      else delete all[metaKey];
    }
    writeAll(all, storage);
    return true;
  }

  function clearMoments(track, storage) {
    const { primaryKey, all } = resolveAndMigrateTrackMoments(track, storage);
    if (!primaryKey) return false;
    let changed = false;
    if (all[primaryKey] !== undefined) {
      delete all[primaryKey];
      changed = true;
    }
    for (const lk of getCandidateLegacyKeys(track, primaryKey)) {
      if (all[lk] !== undefined) {
        delete all[lk];
        changed = true;
      }
    }
    if (changed) writeAll(all, storage);
    return changed;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function getSeekbarContainers(doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d) return [];
    return SEEKBAR_IDS.map((id) => d.getElementById(id)).filter(Boolean);
  }

  function computePinLeft(containerEl, ratio) {
    const clamped = Math.max(0, Math.min(1, ratio));
    if (containerEl && containerEl.id === 'tvk-scrubber-track') {
      const rowW = containerEl.clientWidth || 0;
      if (rowW > 0) {
        const pad = 10;
        const px = pad + clamped * Math.max(0, rowW - 2 * pad);
        return `${px}px`;
      }
      return `${(clamped * 100).toFixed(4)}%`;
    }
    return `calc(5.5px + (100% - 11px) * ${clamped.toFixed(4)})`;
  }

  function renderMarkers(track, durationSec, containerEl, onSeek, storage) {
    if (!containerEl || typeof document === 'undefined') return 0;
    containerEl.querySelectorAll('.eclipse-top-moment-pin, .top-moment-pin').forEach((n) => n.remove());
    if (!track || !Number.isFinite(durationSec) || durationSec <= 0) return 0;
    const moments = getMoments(track, storage);
    let count = 0;
    for (const m of moments) {
      if (m.timeSec > durationSec) continue;
      const ratio = Math.max(0, Math.min(1, m.timeSec / durationSec));
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'eclipse-top-moment-pin';
      pin.dataset.momentId = m.id;
      pin.dataset.timeSec = String(m.timeSec);
      pin.title = `${m.label} (${formatTime(m.timeSec)}) — click to jump, right-click to remove`;
      pin.setAttribute('aria-label', `${m.label} at ${formatTime(m.timeSec)}`);
      pin.style.cssText = `position:absolute;left:${computePinLeft(containerEl, ratio)};top:50%;width:10px;height:10px;border-radius:50%;background:#a855f7;border:1.5px solid #fff;transform:translate(-50%,-50%);cursor:pointer;z-index:12;padding:0;box-shadow:0 1px 4px rgba(0,0,0,0.45);`;
      pin.onclick = (e) => {
        e.stopPropagation();
        if (typeof onSeek === 'function') onSeek(m.timeSec);
      };
      const handleRemove = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (removeMoment(track, m.id, storage)) {
          renderAllMarkers(track, durationSec, onSeek, storage);
          if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
            window.showToast('Top moment removed');
          }
        }
      };
      pin.oncontextmenu = handleRemove;
      pin.onkeydown = (e) => {
        if (e.key === 'Delete' || e.key === 'Backspace') {
          handleRemove(e);
        }
      };
      containerEl.appendChild(pin);
      count++;
    }
    return count;
  }

  function renderAllMarkers(track, durationSec, onSeek, storage) {
    const containers = getSeekbarContainers();
    let total = 0;
    for (const container of containers) {
      total += renderMarkers(track, durationSec, container, onSeek, storage);
    }
    return total;
  }

  function promptAddMoment(track, storage) {
    if (!track || typeof document === 'undefined') return null;
    const audio = document.getElementById('native-audio') || document.querySelector('audio');
    const timeSec = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const entry = addMoment(track, { timeSec, label: 'Top Moment' }, storage);
    if (entry && typeof window !== 'undefined' && typeof window.showToast === 'function') {
      window.showToast(`Marked Top Moment at ${Math.floor(timeSec)}s`, 'success');
    }
    const reliableDur = (typeof window !== 'undefined' && typeof window.getReliableTrackDuration === 'function')
      ? window.getReliableTrackDuration()
      : 0;
    const durationSec = reliableDur || (audio && Number.isFinite(audio.duration) ? audio.duration : 0) || Number(track.duration) || 0;
    renderAllMarkers(track, durationSec, (sec) => {
      if (audio) audio.currentTime = sec;
    }, storage);
    return entry;
  }

  const api = {
    STORAGE_KEY,
    LEGACY_STORAGE_KEY,
    SEEKBAR_IDS,
    getTrackKey,
    getMoments,
    addMoment,
    removeMoment,
    clearMoments,
    renderMarkers,
    renderAllMarkers,
    promptAddMoment,
    resetMigrationForTest
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    window.EclipseTopMoments = api;
  }
})();
