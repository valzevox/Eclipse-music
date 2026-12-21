// src/renderer/audio/stem-mixer.js
// Authoritative master-clock stem mixer with zero-click crossfade and automatic rollback.

const STEM_MODES = Object.freeze({
  ORIGINAL: 'original',
  VOCALS: 'vocals',
  INSTRUMENTAL: 'instrumental',
  CUSTOM: 'custom',
});

const VALID_MODES = new Set(Object.values(STEM_MODES));

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

class StemMixer {
  /**
   * @param {Object} [options]
   * @param {Object} [options.audioContext] WebAudio AudioContext (optional)
   * @param {Object} [options.originalGainNode] GainNode for original track
   * @param {Object} [options.vocalsGainNode] GainNode for vocals stem
   * @param {Object} [options.instrumentalGainNode] GainNode for instrumental stem
   * @param {Object} [options.vocalsEl] HTMLMediaElement for vocals stem
   * @param {Object} [options.instrumentalEl] HTMLMediaElement for instrumental stem
   * @param {number} [options.crossfadeSec=0.03] Zero-click crossfade duration in seconds
   * @param {number} [options.deadbandSec=0.025] Drift deadband in seconds
   * @param {number} [options.hardSeekThresholdSec=0.25] Hard-seek threshold in seconds
   * @param {number} [options.maxRateAdjust=0.04] Max playbackRate nudge (+/-)
   * @param {number} [options.rateKp=0.5] Proportional gain for drift correction
   * @param {Function} [options.onModeChange] Callback(mode, prevMode)
   * @param {Function} [options.onRollback] Callback({ reason, error, previousMode })
   */
  constructor(options = {}) {
    this.audioContext = options.audioContext || null;
    this.originalGainNode = options.originalGainNode || null;
    this.vocalsGainNode = options.vocalsGainNode || null;
    this.instrumentalGainNode = options.instrumentalGainNode || null;

    this.vocalsEl = options.vocalsEl || null;
    this.instrumentalEl = options.instrumentalEl || null;

    this.crossfadeSec = clamp(options.crossfadeSec ?? 0.03, 0.005, 0.5);
    this.deadbandSec = clamp(options.deadbandSec ?? 0.025, 0.001, 0.2);
    this.hardSeekThresholdSec = clamp(options.hardSeekThresholdSec ?? 0.25, 0.05, 2.0);
    this.maxRateAdjust = clamp(options.maxRateAdjust ?? 0.04, 0.005, 0.15);
    this.rateKp = clamp(options.rateKp ?? 0.5, 0.05, 2.0);

    this.onModeChange = typeof options.onModeChange === 'function' ? options.onModeChange : null;
    this.onRollback = typeof options.onRollback === 'function' ? options.onRollback : null;

    this.mode = STEM_MODES.ORIGINAL;
    this.vocalsGain = 1.0;
    this.instrumentalGain = 1.0;
    this.vocalsMuted = false;
    this.instrumentalMuted = false;
    this.stemsReady = false;
    this.lastError = null;

    this._errorListeners = [];
    this._bindElementErrors();
    this._applyGains(false);
  }

  _bindElementErrors() {
    this._unbindElementErrors();
    for (const [label, el] of [
      ['vocals', this.vocalsEl],
      ['instrumental', this.instrumentalEl],
    ]) {
      if (el && typeof el.addEventListener === 'function') {
        const handler = (err) => {
          this.rollbackToOriginal(`stem-element-error:${label}`, err);
        };
        el.addEventListener('error', handler);
        this._errorListeners.push({ el, handler });
      }
    }
  }

  _unbindElementErrors() {
    for (const { el, handler } of this._errorListeners) {
      if (el && typeof el.removeEventListener === 'function') {
        el.removeEventListener('error', handler);
      }
    }
    this._errorListeners = [];
  }

  attachElements({ vocalsEl, instrumentalEl } = {}) {
    if (vocalsEl !== undefined) this.vocalsEl = vocalsEl;
    if (instrumentalEl !== undefined) this.instrumentalEl = instrumentalEl;
    this._bindElementErrors();
  }

  getTargetGains() {
    switch (this.mode) {
      case STEM_MODES.VOCALS:
        return { original: 0, vocals: 1, instrumental: 0 };
      case STEM_MODES.INSTRUMENTAL:
        return { original: 0, vocals: 0, instrumental: 1 };
      case STEM_MODES.CUSTOM:
        return {
          original: 0,
          vocals: this.vocalsMuted ? 0 : this.vocalsGain,
          instrumental: this.instrumentalMuted ? 0 : this.instrumentalGain,
        };
      case STEM_MODES.ORIGINAL:
      default:
        return { original: 1, vocals: 0, instrumental: 0 };
    }
  }

  _rampGainNode(gainNode, targetValue, useCrossfade) {
    if (!gainNode || !gainNode.gain) return;
    const param = gainNode.gain;
    const now = this.audioContext && Number.isFinite(this.audioContext.currentTime)
      ? this.audioContext.currentTime
      : 0;

    if (
      useCrossfade &&
      typeof param.cancelScheduledValues === 'function' &&
      typeof param.setValueAtTime === 'function' &&
      typeof param.linearRampToValueAtTime === 'function'
    ) {
      const current = Number.isFinite(param.value) ? param.value : targetValue;
      param.cancelScheduledValues(now);
      param.setValueAtTime(current, now);
      param.linearRampToValueAtTime(targetValue, now + this.crossfadeSec);
    } else {
      param.value = targetValue;
    }
  }

  _applyGains(useCrossfade = true) {
    const targets = this.getTargetGains();
    this._rampGainNode(this.originalGainNode, targets.original, useCrossfade);
    this._rampGainNode(this.vocalsGainNode, targets.vocals, useCrossfade);
    this._rampGainNode(this.instrumentalGainNode, targets.instrumental, useCrossfade);
    return targets;
  }

  setMode(mode) {
    if (!VALID_MODES.has(mode)) {
      throw new Error(`Invalid stem mode: ${mode}`);
    }
    const prevMode = this.mode;
    this.mode = mode;
    const targets = this._applyGains(true);
    if (prevMode !== mode && this.onModeChange) {
      this.onModeChange(mode, prevMode);
    }
    return { mode: this.mode, targets };
  }

  setStemGain(stem, value) {
    const clamped = clamp(value, 0, 1);
    if (stem === 'vocals') {
      this.vocalsGain = clamped;
    } else if (stem === 'instrumental') {
      this.instrumentalGain = clamped;
    } else {
      throw new Error(`Unknown stem: ${stem}`);
    }
    return this._applyGains(true);
  }

  setStemMuted(stem, muted) {
    const flag = Boolean(muted);
    if (stem === 'vocals') {
      this.vocalsMuted = flag;
    } else if (stem === 'instrumental') {
      this.instrumentalMuted = flag;
    } else {
      throw new Error(`Unknown stem: ${stem}`);
    }
    return this._applyGains(true);
  }

  /**
   * Synchronize a single stem element to the authoritative master clock.
   * Returns the action taken: 'hard-seek' | 'rate-adjust' | 'in-sync' | 'noop'.
   */
  syncToMaster(masterTime, stemEl, baseRate = 1.0) {
    if (!stemEl || !Number.isFinite(masterTime)) {
      return { action: 'noop', drift: 0, playbackRate: baseRate };
    }
    const current = Number(stemEl.currentTime);
    if (!Number.isFinite(current)) {
      return { action: 'noop', drift: 0, playbackRate: baseRate };
    }

    const drift = masterTime - current;
    const absDrift = Math.abs(drift);

    if (absDrift > this.hardSeekThresholdSec) {
      stemEl.currentTime = masterTime;
      stemEl.playbackRate = baseRate;
      return { action: 'hard-seek', drift, playbackRate: baseRate };
    }

    if (absDrift > this.deadbandSec) {
      const adjust = clamp(drift * this.rateKp, -this.maxRateAdjust, this.maxRateAdjust);
      const nextRate = clamp(baseRate + adjust, 0.5, 2.0);
      stemEl.playbackRate = nextRate;
      return { action: 'rate-adjust', drift, playbackRate: nextRate };
    }

    if (stemEl.playbackRate !== baseRate) {
      stemEl.playbackRate = baseRate;
    }
    return { action: 'in-sync', drift, playbackRate: baseRate };
  }

  syncStems(masterTime, baseRate = 1.0) {
    return {
      vocals: this.syncToMaster(masterTime, this.vocalsEl, baseRate),
      instrumental: this.syncToMaster(masterTime, this.instrumentalEl, baseRate),
    };
  }

  /**
   * Play stem elements; if any stem playback rejects, automatically roll back to Original.
   */
  async playStems(masterTime = null) {
    const els = [this.vocalsEl, this.instrumentalEl].filter(Boolean);
    if (els.length === 0) {
      return { ok: false, rolledBack: true, reason: 'no-stem-elements' };
    }

    if (Number.isFinite(masterTime)) {
      this.syncStems(masterTime);
    }

    try {
      await Promise.all(
        els.map((el) => {
          if (typeof el.play === 'function') {
            return Promise.resolve(el.play());
          }
          return Promise.resolve();
        })
      );
      this.stemsReady = true;
      return { ok: true, rolledBack: false };
    } catch (err) {
      this.rollbackToOriginal('stem-play-rejected', err);
      return { ok: false, rolledBack: true, error: err };
    }
  }

  pauseStems() {
    for (const el of [this.vocalsEl, this.instrumentalEl]) {
      if (el && typeof el.pause === 'function') {
        try {
          el.pause();
        } catch (_) {}
      }
    }
  }

  rollbackToOriginal(reason = 'stem-error', error = null) {
    const previousMode = this.mode;
    this.lastError = error || new Error(reason);
    this.stemsReady = false;
    this.pauseStems();
    this.mode = STEM_MODES.ORIGINAL;
    this._applyGains(true);

    if (previousMode !== STEM_MODES.ORIGINAL && this.onModeChange) {
      this.onModeChange(STEM_MODES.ORIGINAL, previousMode);
    }
    if (this.onRollback) {
      this.onRollback({ reason, error: this.lastError, previousMode });
    }
    return { mode: this.mode, previousMode, reason };
  }

  dispose() {
    this.pauseStems();
    this._unbindElementErrors();
    this.onModeChange = null;
    this.onRollback = null;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { StemMixer, STEM_MODES };
}
if (typeof globalThis !== 'undefined') {
  globalThis.EclipseStemMixer = { StemMixer, STEM_MODES };
}
