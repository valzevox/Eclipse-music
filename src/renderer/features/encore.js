// JavaScript / encore.js / Browser & Node / Runtime Wrapper for Encore Actual-Listening Tracker
(function (root, factory) {
  const core = (typeof module === 'object' && module.exports)
    ? require('../../shared/encore-core')
    : root.EclipseEncoreCore;
  const api = factory(core);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.EclipseEncore = api.createEncoreRuntime({
      storage: typeof localStorage !== 'undefined' ? localStorage : null,
      win: typeof window !== 'undefined' ? window : null,
      doc: typeof document !== 'undefined' ? document : null
    });
    root.EclipseEncore.init();
  }
}(typeof self !== 'undefined' ? self : this, function (core) {
  'use strict';

  const SAVE_DEBOUNCE_MS = 5000;
  const STORAGE_KEY = core ? core.STORAGE_KEY : 'eclipse_listens_v1';

  function createEncoreRuntime(options = {}) {
    const storage = options.storage !== undefined
      ? options.storage
      : (typeof localStorage !== 'undefined' ? localStorage : null);
    const win = options.win !== undefined
      ? options.win
      : (typeof window !== 'undefined' ? window : null);
    const doc = options.doc !== undefined
      ? options.doc
      : (typeof document !== 'undefined' ? document : null);
    const nowFn = typeof options.now === 'function' ? options.now : () => new Date();
    const setTimeoutFn = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    const clearTimeoutFn = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
    const saveDebounceMs = Number.isFinite(options.saveDebounceMs) ? options.saveDebounceMs : SAVE_DEBOUNCE_MS;

    let saveTimer = null;
    let initialized = false;
    let destroyed = false;
    let activeDeck = 'native';
    let attachedAudio = null;
    const listeners = [];

    function readDb() {
      if (!storage || typeof storage.getItem !== 'function') return core.createEmptyDb();
      try {
        const raw = storage.getItem(STORAGE_KEY);
        if (!raw) return core.createEmptyDb();
        return core.normalizeDb(JSON.parse(raw));
      } catch (_) {
        return core.createEmptyDb();
      }
    }

    let tracker = core.createTracker({
      db: readDb(),
      now: nowFn,
      onDirty: () => {
        saveSoon();
      },
      onPlayCounted: () => {
        refresh();
      }
    });

    function saveNow() {
      if (saveTimer !== null) {
        clearTimeoutFn(saveTimer);
        saveTimer = null;
      }
      if (!storage || typeof storage.setItem !== 'function') return false;
      const db = tracker.getDb();
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(db));
        return true;
      } catch (_) {
        try {
          core.compact(db, core.QUOTA_KEEP_DAYS, nowFn());
          storage.setItem(STORAGE_KEY, JSON.stringify(db));
          return true;
        } catch (__) {
          return false;
        }
      }
    }

    function saveSoon() {
      if (saveTimer !== null) return;
      saveTimer = setTimeoutFn(() => {
        saveTimer = null;
        saveNow();
      }, saveDebounceMs);
    }

    function addManagedListener(target, type, handler, opts) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, opts);
      listeners.push({ target, type, handler, opts });
    }

    function removeAllListeners() {
      while (listeners.length > 0) {
        const rec = listeners.pop();
        try {
          if (rec.target && typeof rec.target.removeEventListener === 'function') {
            rec.target.removeEventListener(rec.type, rec.handler, rec.opts);
          }
        } catch (_) {}
      }
      attachedAudio = null;
    }

    function readLegacyHistory() {
      const coreState = win && win.EclipseCore && win.EclipseCore.state;
      if (coreState && Array.isArray(coreState.history) && coreState.history.length > 0) {
        return coreState.history;
      }
      if (storage && typeof storage.getItem === 'function') {
        const keys = ['eclipse_history', 'devsize_history'];
        for (let i = 0; i < keys.length; i++) {
          try {
            const raw = storage.getItem(keys[i]);
            if (raw) {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed) && parsed.length > 0) return parsed;
            }
          } catch (_) {}
        }
      }
      return [];
    }

    function maybeSeedFromHistory() {
      const db = tracker.getDb();
      if (db.imported === true) return 0;
      const hist = readLegacyHistory();
      if (hist.length === 0 && !(win && win.EclipseCore && win.EclipseCore.state)) {
        return 0;
      }
      const count = core.seedFromHistory(db, hist);
      saveNow();
      return count;
    }

    function getNativeAudio() {
      if (attachedAudio) return attachedAudio;
      if (win && win.EclipseCore && win.EclipseCore.audio) return win.EclipseCore.audio;
      if (doc && typeof doc.getElementById === 'function') return doc.getElementById('native-audio');
      return null;
    }

    function getAuxAudio() {
      const coreState = win && win.EclipseCore && win.EclipseCore.state;
      if (coreState && coreState.secondaryAudio) return coreState.secondaryAudio;
      if (doc && typeof doc.getElementById === 'function') return doc.getElementById('eclipse-aux-audio');
      return null;
    }

    function shouldIgnoreDeck(source) {
      const coreState = win && win.EclipseCore && win.EclipseCore.state;
      const nativeEl = getNativeAudio();
      const auxEl = getAuxAudio();
      const deck = source || activeDeck || 'native';

      if (deck === 'aux') {
        // Never double-count aux while native is active and playing
        if (activeDeck === 'native' && nativeEl && !nativeEl.paused) return true;
        return false;
      }
      if (deck === 'native') {
        // During AutoMix handover, native pre-buffers muted while aux is audible
        if (nativeEl && nativeEl.muted && auxEl && !auxEl.paused && coreState && coreState._autoMixHandover) {
          return true;
        }
        // Do not double-count if aux explicitly owns the active playback session and is playing
        if (activeDeck === 'aux' && auxEl && !auxEl.paused) return true;
      }
      return false;
    }

    function startTrack(track, currentTime = 0, source = 'native') {
      if (destroyed) return null;
      maybeSeedFromHistory();
      activeDeck = source || 'native';
      return tracker.startTrack(track, currentTime, nowFn());
    }

    function onTimeUpdate(payload = {}) {
      if (destroyed) return { counted: false, flushed: false, delta: 0, secs: 0, pending: 0, ignored: true };
      let opts = payload;
      if (!opts || typeof opts !== 'object') {
        const audio = getNativeAudio();
        opts = {
          currentTime: audio ? audio.currentTime : 0,
          paused: audio ? !!audio.paused : true,
          durationSec: audio && Number.isFinite(audio.duration) ? audio.duration : 0,
          source: 'native'
        };
      }
      const source = opts.source || 'native';
      if (shouldIgnoreDeck(source)) {
        return { counted: false, flushed: false, delta: 0, secs: 0, pending: 0, ignored: true };
      }
      return tracker.onTimeUpdate({
        currentTime: opts.currentTime,
        paused: !!opts.paused,
        durationSec: opts.durationSec,
        now: opts.now || nowFn()
      });
    }

    function onSeeked(currentTime, source = 'native') {
      if (destroyed) return;
      if (source && source !== activeDeck) return;
      tracker.onSeeked(currentTime);
    }

    function onEnded(source = 'native') {
      if (destroyed) return false;
      if (source && source !== activeDeck) return false;
      const flushed = tracker.onEnded(nowFn());
      if (flushed) saveNow();
      return flushed;
    }

    function onPlayAfterEnded(track, currentTime = 0, source = 'native') {
      if (destroyed) return false;
      if (source && shouldIgnoreDeck(source)) return false;
      const restarted = tracker.onPlayAfterEnded(track, currentTime, nowFn());
      if (restarted && source) activeDeck = source;
      return restarted;
    }

    function flush() {
      const flushed = tracker.flush(nowFn());
      saveNow();
      return flushed;
    }

    function getSnapshot(periodDays = 30) {
      tracker.flush(nowFn());
      return core.summarizeForPeriod(tracker.getDb(), periodDays, nowFn());
    }

    function own() {
      tracker.flush(nowFn());
      return tracker.getDb();
    }

    function refresh() {
      if (!win || typeof win.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
      try {
        win.dispatchEvent(new CustomEvent('eclipse:encore-updated'));
      } catch (_) {}
    }

    function compact(keepDays = core.DEFAULT_KEEP_DAYS) {
      const changed = core.compact(tracker.getDb(), keepDays, nowFn());
      if (changed) saveNow();
      return changed;
    }

    function attachAudio(audioEl, source = 'native') {
      if (!audioEl || typeof audioEl.addEventListener !== 'function') return false;
      if (attachedAudio === audioEl) return false;
      const onTu = () => onTimeUpdate({
        currentTime: audioEl.currentTime || 0,
        paused: !!audioEl.paused,
        durationSec: Number.isFinite(audioEl.duration) ? audioEl.duration : 0,
        source
      });
      const onSk = () => onSeeked(audioEl.currentTime || 0, source);
      const onEd = () => onEnded(source);
      const onPl = () => {
        const coreState = win && win.EclipseCore && win.EclipseCore.state;
        const curTrack = (coreState && coreState.currentTrack) || null;
        onPlayAfterEnded(curTrack, audioEl.currentTime || 0, source);
      };
      addManagedListener(audioEl, 'timeupdate', onTu);
      addManagedListener(audioEl, 'seeked', onSk);
      addManagedListener(audioEl, 'ended', onEd);
      addManagedListener(audioEl, 'play', onPl);
      attachedAudio = audioEl;
      return true;
    }

    function init(initOpts = {}) {
      if (initialized && !destroyed) return api;
      destroyed = false;
      initialized = true;

      try { compact(core.DEFAULT_KEEP_DAYS); } catch (_) {}
      maybeSeedFromHistory();

      if (doc) {
        addManagedListener(doc, 'visibilitychange', () => {
          if (doc.hidden) flush();
        });
      }
      if (win) {
        addManagedListener(win, 'pagehide', () => flush());
        addManagedListener(win, 'beforeunload', () => flush());
        addManagedListener(win, 'eclipse:track', (e) => {
          const track = e && e.detail;
          if (!track) return;
          const cur = tracker.getCurrent();
          const nextKey = core.trackKey(track);
          if (!cur || cur.ended || nextKey !== cur.key) {
            const audio = getNativeAudio();
            startTrack(track, audio ? audio.currentTime || 0 : 0, 'native');
          }
        });
      }

      if (initOpts.audio) {
        attachAudio(initOpts.audio, initOpts.source || 'native');
      }
      return api;
    }

    function destroy() {
      if (destroyed) return;
      flush();
      removeAllListeners();
      if (saveTimer !== null) {
        clearTimeoutFn(saveTimer);
        saveTimer = null;
      }
      initialized = false;
      destroyed = true;
    }

    function getDebugState() {
      const db = tracker.getDb();
      const cur = tracker.getCurrent();
      return {
        initialized,
        destroyed,
        listening: Boolean(cur && !cur.ended),
        activeDeck,
        currentTrackKey: cur ? cur.key : null,
        currentSecs: cur ? cur.secs : 0,
        pendingSecs: cur ? cur.pending : 0,
        counted: cur ? cur.counted : false,
        ended: cur ? cur.ended : false,
        lastTime: cur ? cur.last : 0,
        hasSaveTimer: saveTimer !== null,
        attachedListenerCount: listeners.length,
        dbStats: {
          days: Object.keys(db.days || {}).length,
          tracks: Object.keys(db.tracks || {}).length,
          hasOld: Boolean(db.old),
          imported: Boolean(db.imported)
        }
      };
    }

    const api = {
      init,
      attachAudio,
      startTrack,
      onTimeUpdate,
      onSeeked,
      onEnded,
      onPlayAfterEnded,
      flush,
      getSnapshot,
      own,
      refresh,
      compact,
      destroy,
      getDebugState
    };

    return api;
  }

  return { createEncoreRuntime, SAVE_DEBOUNCE_MS, STORAGE_KEY };
}));
