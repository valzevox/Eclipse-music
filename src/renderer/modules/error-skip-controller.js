// JavaScript / error-skip-controller.js / Browser & Node / 7s Error Skip Countdown Controller (P0-C)
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/track-identity'));
  } else {
    root.EclipseErrorSkipController = factory(root.EclipseTrackIdentity);
  }
}(typeof self !== 'undefined' ? self : this, function (trackIdentity) {
  const DEFAULT_COUNTDOWN_MS = 7000;
  const VALID_REASONS = new Set([
    'timeout',
    'low_confidence',
    'original_id_unavailable',
    'user_skip',
    'device_error'
  ]);

  class ErrorSkipController {
    constructor(options = {}) {
      this._countdownMs = Number.isFinite(options.countdownMs) ? options.countdownMs : DEFAULT_COUNTDOWN_MS;
      this._getCurrentGeneration = typeof options.getCurrentGeneration === 'function' ? options.getCurrentGeneration : () => 0;
      this._getCurrentTrackId = typeof options.getCurrentTrackId === 'function' ? options.getCurrentTrackId : () => null;
      this._onSkip = typeof options.onSkip === 'function' ? options.onSkip : () => {};
      this._onRetry = typeof options.onRetry === 'function' ? options.onRetry : () => {};
      this._onTick = typeof options.onTick === 'function' ? options.onTick : () => {};
      this._onCancel = typeof options.onCancel === 'function' ? options.onCancel : () => {};
      this._timer = null;
      this._tickTimer = null;
      this._activeToken = null;
      this._disposed = false;
      this._failedCache = new Map();
    }

    classifyTrack(track) {
      return trackIdentity && typeof trackIdentity.classifyTrackIdProvenance === 'function'
        ? trackIdentity.classifyTrackIdProvenance(track)
        : { idType: 'unknown', source: 'none' };
    }

    recordFailure(trackId, reason) {
      if (!trackId) return;
      const normReason = VALID_REASONS.has(reason) ? reason : 'timeout';
      this._failedCache.set(String(trackId), { reason: normReason, at: Date.now() });
    }

    getFailureRecord(trackId) {
      return trackId ? (this._failedCache.get(String(trackId)) || null) : null;
    }

    startCountdown({ track, reason = 'timeout', generation }) {
      if (this._disposed) return false;
      this.cancel('restarted');
      const trackId = track ? (track.id || track.songId || null) : null;
      const gen = generation !== undefined ? generation : this._getCurrentGeneration();
      this.recordFailure(trackId, reason);

      const token = { trackId, generation: gen, reason };
      this._activeToken = token;
      const startedAt = Date.now();
      this._onTick({ remainingMs: this._countdownMs, remainingSec: Math.ceil(this._countdownMs / 1000), trackId, reason });

      this._tickTimer = setInterval(() => {
        if (this._disposed || this._activeToken !== token) return;
        const remMs = Math.max(0, this._countdownMs - (Date.now() - startedAt));
        this._onTick({ remainingMs: remMs, remainingSec: Math.ceil(remMs / 1000), trackId, reason });
      }, 1000);
      if (this._tickTimer && typeof this._tickTimer.unref === 'function') {
        this._tickTimer.unref();
      }

      this._timer = setTimeout(() => {
        this._timer = null;
        if (this._tickTimer) {
          clearInterval(this._tickTimer);
          this._tickTimer = null;
        }
        if (this._disposed || this._activeToken !== token) return;
        if (this._getCurrentGeneration() !== token.generation) return;
        if (token.trackId && this._getCurrentTrackId() !== token.trackId) return;
        this._activeToken = null;
        this._onSkip({ trackId: token.trackId, reason: token.reason });
      }, this._countdownMs);

      if (this._timer && typeof this._timer.unref === 'function') {
        this._timer.unref();
      }
      return true;
    }

    cancel(why = 'user_cancel') {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      if (this._tickTimer) {
        clearInterval(this._tickTimer);
        this._tickTimer = null;
      }
      if (this._activeToken) {
        const prev = this._activeToken;
        this._activeToken = null;
        this._onCancel({ ...prev, why });
      }
    }

    retryNow() {
      const tok = this._activeToken;
      this.cancel('retry_now');
      if (tok && !this._disposed) {
        this._onRetry({ trackId: tok.trackId, reason: tok.reason });
      }
    }

    skipNow() {
      const tok = this._activeToken;
      this.cancel('user_skip');
      if (tok && !this._disposed) {
        this._onSkip({ trackId: tok.trackId, reason: 'user_skip' });
      }
    }

    isActive() {
      return Boolean(this._activeToken && this._timer);
    }

    dispose() {
      this._disposed = true;
      this.cancel('dispose');
      this._failedCache.clear();
    }
  }

  return {
    DEFAULT_COUNTDOWN_MS,
    VALID_REASONS,
    ErrorSkipController
  };
}));
