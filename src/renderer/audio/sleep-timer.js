(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseSleepTimer = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FADE_STORAGE_KEY = 'eclipse_sleep_fade';
  const VALID_FADE_SECONDS = [0, 5, 15, 30];
  const DEFAULT_FADE_SECONDS = 5;

  function clampMinutes(val) {
    const n = Math.floor(Number(val));
    if (!Number.isFinite(n) || n < 1) return null;
    return Math.min(720, n);
  }

  function clampSongs(val) {
    const n = Math.floor(Number(val));
    if (!Number.isFinite(n) || n < 1) return null;
    return Math.min(99, n);
  }

  function normalizeFadeSeconds(val) {
    const n = Number(val);
    return VALID_FADE_SECONDS.includes(n) ? n : DEFAULT_FADE_SECONDS;
  }

  function getPersistedFadeSeconds(storage) {
    try {
      const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
      if (!store) return DEFAULT_FADE_SECONDS;
      const raw = store.getItem(FADE_STORAGE_KEY);
      if (raw === null || raw === undefined || raw === '') return DEFAULT_FADE_SECONDS;
      return normalizeFadeSeconds(raw);
    } catch (_) {
      return DEFAULT_FADE_SECONDS;
    }
  }

  function setPersistedFadeSeconds(val, storage) {
    const normalized = normalizeFadeSeconds(val);
    try {
      const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
      if (store) store.setItem(FADE_STORAGE_KEY, String(normalized));
    } catch (_) {}
    return normalized;
  }

  function computeClockEndsAt(clockStr, nowMs) {
    if (typeof clockStr !== 'string') return null;
    const match = clockStr.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;

    const now = new Date(typeof nowMs === 'number' ? nowMs : Date.now());
    const target = new Date(now.getTime());
    target.setHours(hours, minutes, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target.getTime();
  }

  function createMinutesTimer(minutesInput, nowMs) {
    const minutes = clampMinutes(minutesInput);
    if (!minutes) return null;
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    return {
      mode: 'minutes',
      minutes,
      endsAt: now + minutes * 60000
    };
  }

  function createClockTimer(clockStr, nowMs) {
    const endsAt = computeClockEndsAt(clockStr, nowMs);
    if (!endsAt) return null;
    return {
      mode: 'clock',
      clock: clockStr.trim(),
      endsAt
    };
  }

  function createEndOfTrackTimer() {
    return { mode: 'end' };
  }

  function createSongsTimer(songsInput) {
    const total = clampSongs(songsInput);
    if (!total) return null;
    // Current song counts as 1st
    return {
      mode: 'songs',
      total,
      remaining: total
    };
  }

  function createEndOfQueueTimer() {
    return { mode: 'end_of_queue' };
  }

  function isTimeBased(timer) {
    return Boolean(timer && (timer.mode === 'minutes' || timer.mode === 'clock'));
  }

  function extendTimerMinutes(timer, extraMinutes = 5) {
    if (!isTimeBased(timer)) return timer;
    const addMs = Math.max(1, Number(extraMinutes) || 5) * 60000;
    return Object.assign({}, timer, {
      endsAt: timer.endsAt + addMs,
      minutes: timer.mode === 'minutes' ? Math.min(720, (timer.minutes || 0) + extraMinutes) : timer.minutes
    });
  }

  function shouldBlockAutoMix(timer, context) {
    if (!timer) return false;
    if (timer.mode === 'end') return true;
    if (timer.mode === 'end_of_queue') {
      return Boolean(context && context.isAtQueueEnd);
    }
    if (timer.mode === 'songs') {
      return (timer.remaining || 0) <= 1;
    }
    return false;
  }

  function shouldOverrideRepeatAndQueueExtension(timer) {
    return Boolean(timer && timer.mode === 'end_of_queue');
  }

  function onTrackEnded(timer, context) {
    if (!timer) {
      return { timer: null, shouldStop: false };
    }
    const isManualSkip = Boolean(context && context.isManualSkip);
    const isAtQueueEnd = Boolean(context && context.isAtQueueEnd);

    if (timer.mode === 'end') {
      if (isManualSkip) {
        return { timer, shouldStop: false };
      }
      return { timer: null, shouldStop: true };
    }

    if (timer.mode === 'songs') {
      if (isManualSkip) {
        return { timer, shouldStop: false };
      }
      const nextRemaining = (timer.remaining || 1) - 1;
      if (nextRemaining <= 0) {
        return { timer: null, shouldStop: true };
      }
      return {
        timer: Object.assign({}, timer, { remaining: nextRemaining }),
        shouldStop: false
      };
    }

    if (timer.mode === 'end_of_queue') {
      if (isAtQueueEnd && !isManualSkip) {
        return { timer: null, shouldStop: true };
      }
      return { timer, shouldStop: false };
    }

    return { timer, shouldStop: false };
  }

  function formatStatus(timer, nowMs) {
    if (!timer) return 'Off';
    if (timer.mode === 'end') return 'End of track';
    if (timer.mode === 'end_of_queue') return 'End of queue';
    if (timer.mode === 'songs') {
      const rem = Math.max(1, timer.remaining || 1);
      return rem === 1 ? '1 song left' : `${rem} songs left`;
    }
    if (isTimeBased(timer)) {
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      const left = Math.max(0, timer.endsAt - now);
      const totalSecs = Math.floor(left / 1000);
      const hours = Math.floor(totalSecs / 3600);
      const mins = Math.floor((totalSecs % 3600) / 60);
      const secs = totalSecs % 60;
      if (hours > 0) {
        return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      }
      return `${mins}:${String(secs).padStart(2, '0')}`;
    }
    return 'Off';
  }

  return {
    FADE_STORAGE_KEY,
    VALID_FADE_SECONDS,
    DEFAULT_FADE_SECONDS,
    clampMinutes,
    clampSongs,
    normalizeFadeSeconds,
    getPersistedFadeSeconds,
    setPersistedFadeSeconds,
    computeClockEndsAt,
    createMinutesTimer,
    createClockTimer,
    createEndOfTrackTimer,
    createSongsTimer,
    createEndOfQueueTimer,
    isTimeBased,
    extendTimerMinutes,
    shouldBlockAutoMix,
    shouldOverrideRepeatAndQueueExtension,
    onTrackEnded,
    formatStatus
  };
}));
