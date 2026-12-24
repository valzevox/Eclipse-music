// JavaScript / skip-silence.js / Conservative Pre-DSP Skip Silence Detector
// Part of Eclipse Music Player — MIT License

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    const api = factory();
    root.SkipSilenceDetector = api.SkipSilenceDetector;
    root.SKIP_SILENCE_STATES = api.SKIP_SILENCE_STATES;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SKIP_SILENCE_STATES = Object.freeze({
    IDLE: 'IDLE',
    SILENCE_PENDING: 'SILENCE_PENDING',
    SEEKING: 'SEEKING',
    COOLDOWN: 'COOLDOWN'
  });

  const DEFAULT_OPTIONS = Object.freeze({
    enabled: false,
    enterThresholdDb: -50,
    exitThresholdDb: -44,
    minDurationMs: 500,
    prePaddingMs: 100,
    postPaddingMs: 100,
    cooldownMs: 1200,
    quietMusicProtection: true,
    quietReplayGainDbThreshold: 4.0,
    quietDynamicRangeDbThreshold: 14.0,
    allowLyricsResync: false
  });

  function computeRmsDb(samples) {
    if (!samples || !samples.length) return -120;
    let sumSq = 0;
    let count = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (Number.isFinite(s)) {
        sumSq += s * s;
        count++;
      }
    }
    if (count === 0) return -120;
    const rms = Math.sqrt(sumSq / count);
    if (rms <= 1e-6) return -120;
    return 20 * Math.log10(rms);
  }

  function isTimestampBuffered(audio, targetTimeSec) {
    if (!audio || !audio.buffered || typeof audio.buffered.length !== 'number') {
      return false;
    }
    for (let i = 0; i < audio.buffered.length; i++) {
      const start = audio.buffered.start(i);
      const end = audio.buffered.end(i);
      if (targetTimeSec >= start && targetTimeSec <= end) {
        return true;
      }
    }
    return false;
  }

  class SkipSilenceDetector {
    constructor(options = {}) {
      this.options = { ...DEFAULT_OPTIONS, ...options };
      this.analyser = options && options.analyser ? options.analyser : null;
      this.state = SKIP_SILENCE_STATES.IDLE;
      this.silenceStartMs = null;
      this.cooldownUntilMs = 0;
      this._listeners = new Map();
    }

    isEnabled() {
      return Boolean(this.options.enabled);
    }

    setAnalyser(analyser) {
      this.analyser = analyser || null;
    }

    setEnabled(enabled) {
      this.options.enabled = !!enabled;
      if (!this.options.enabled) {
        this.reset();
      }
    }

    reset() {
      this.state = SKIP_SILENCE_STATES.IDLE;
      this.silenceStartMs = null;
      this.cooldownUntilMs = 0;
    }

    on(event, fn) {
      if (typeof fn !== 'function') return () => {};
      if (!this._listeners.has(event)) this._listeners.set(event, new Set());
      this._listeners.get(event).add(fn);
      return () => this._listeners.get(event)?.delete(fn);
    }

    _emit(event, detail) {
      const set = this._listeners.get(event);
      if (set) {
        for (const fn of set) {
          try { fn(detail); } catch (_) {}
        }
      }
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        try {
          window.dispatchEvent(new CustomEvent(event, { detail }));
        } catch (_) {}
      }
    }

    /**
     * Evaluate all safety guards before allowing a skip-silence seek.
     * Returns { allowed: boolean, reason?: string }.
     */
    checkGuards(context = {}) {
      if (!this.options.enabled) {
        return { allowed: false, reason: 'disabled' };
      }

      // 1. AutoMix / Crossfade guard
      if (
        context.isCrossfading === true ||
        context.automix?.isCrossfading === true ||
        context.automix?.transitionPhase === 'mixing' ||
        context.automix?.transitionPhase === 'dominance'
      ) {
        return { allowed: false, reason: 'automix_crossfading' };
      }

      // 2. Scrubber guard
      if (context.isDraggingScrubber === true) {
        return { allowed: false, reason: 'scrubber_dragging' };
      }

      // 3. Quiet music protection
      if (this.options.quietMusicProtection) {
        const rgDb = Number(context.replayGainDb);
        const drDb = Number(context.dynamicRangeDb);
        if (
          context.isQuietMaterial === true ||
          (Number.isFinite(rgDb) && rgDb >= this.options.quietReplayGainDbThreshold) ||
          (Number.isFinite(drDb) && drDb >= this.options.quietDynamicRangeDbThreshold)
        ) {
          return { allowed: false, reason: 'quiet_music_protection' };
        }
      }

      // 4. Preload / Buffering guard
      const audio = context.audio;
      if (audio) {
        if (typeof audio.readyState === 'number' && audio.readyState < 3) {
          return { allowed: false, reason: 'audio_not_ready' };
        }
        if (typeof context.targetTimeSec === 'number' && !isTimestampBuffered(audio, context.targetTimeSec)) {
          return { allowed: false, reason: 'target_not_buffered' };
        }
      }

      // 5. Synced lyrics guard
      if (context.hasSyncedLyrics === true && !this.options.allowLyricsResync) {
        return { allowed: false, reason: 'synced_lyrics_active' };
      }

      return { allowed: true };
    }

    /**
     * Step the conservative state machine for a single analysis frame.
     * @param {Object} params
     * @param {number} params.rmsDb - Pre-DSP RMS level in dBFS
     * @param {number} params.nowMs - Monotonic timestamp in ms
     * @param {number} [params.currentTimeSec] - Current playback position in seconds
     * @param {number} [params.nextNonSilentSec] - Candidate non-silent position in seconds
     * @param {Object} [params.context] - Guard context (automix, audio, isDraggingScrubber, hasSyncedLyrics, etc.)
     */
    evaluateFrame({ rmsDb, nowMs = Date.now(), currentTimeSec = 0, nextNonSilentSec = null, context = {} } = {}) {
      if (!this.options.enabled) {
        this.reset();
        return { action: 'none', state: this.state, reason: 'disabled' };
      }

      if (typeof rmsDb !== 'number' || !Number.isFinite(rmsDb)) {
        return { action: 'none', state: this.state, reason: 'invalid_rms' };
      }

      if (this.state === SKIP_SILENCE_STATES.COOLDOWN) {
        if (nowMs < this.cooldownUntilMs) {
          return { action: 'none', state: this.state, reason: 'cooldown' };
        }
        this.state = SKIP_SILENCE_STATES.IDLE;
      }

      if (this.state === SKIP_SILENCE_STATES.IDLE) {
        if (rmsDb < this.options.enterThresholdDb) {
          this.state = SKIP_SILENCE_STATES.SILENCE_PENDING;
          this.silenceStartMs = nowMs;
        }
        return { action: 'none', state: this.state };
      }

      if (this.state === SKIP_SILENCE_STATES.SILENCE_PENDING) {
        // Hysteresis: must exceed exitThresholdDb to cancel pending silence
        if (rmsDb > this.options.exitThresholdDb) {
          this.state = SKIP_SILENCE_STATES.IDLE;
          this.silenceStartMs = null;
          return { action: 'none', state: this.state, reason: 'hysteresis_exit' };
        }

        const elapsedMs = nowMs - (this.silenceStartMs ?? nowMs);
        if (elapsedMs < this.options.minDurationMs) {
          return { action: 'none', state: this.state, reason: 'min_duration_pending' };
        }

        const postPadSec = this.options.postPaddingMs / 1000;
        const rawTarget = typeof nextNonSilentSec === 'number'
          ? Math.max(currentTimeSec, nextNonSilentSec - postPadSec)
          : null;

        const guardResult = this.checkGuards({
          ...context,
          targetTimeSec: rawTarget ?? context.targetTimeSec
        });

        if (!guardResult.allowed) {
          return { action: 'blocked', state: this.state, reason: guardResult.reason };
        }

        this.state = SKIP_SILENCE_STATES.SEEKING;
        const seekToSec = rawTarget !== null ? rawTarget : currentTimeSec + (this.options.minDurationMs / 1000);

        if (context.hasSyncedLyrics === true && this.options.allowLyricsResync) {
          this._emit('lyrics:resync', { fromSec: currentTimeSec, toSec: seekToSec });
        }

        this.state = SKIP_SILENCE_STATES.COOLDOWN;
        this.silenceStartMs = null;
        this.cooldownUntilMs = nowMs + this.options.cooldownMs;

        return {
          action: 'seek',
          state: this.state,
          seekToSec
        };
      }

      return { action: 'none', state: this.state };
    }
  }

  return {
    SKIP_SILENCE_STATES,
    DEFAULT_OPTIONS,
    computeRmsDb,
    isTimestampBuffered,
    SkipSilenceDetector
  };
});
