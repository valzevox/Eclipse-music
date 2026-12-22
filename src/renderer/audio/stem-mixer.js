// src/renderer/audio/stem-mixer.js
// Authoritative master-clock stem mixer with zero-click crossfade and automatic rollback.

const STEM_MODES = Object.freeze({
  ORIGINAL: 'original',
  VOCALS: 'vocals',
  INSTRUMENTAL: 'instrumental',
  CUSTOM: 'custom',
});

const VALID_MODES = new Set(Object.values(STEM_MODES));
const DEFAULT_ALLOWED_PROTOCOLS = Object.freeze(['eclipse-stem:']);

function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function normalizeRate(value, fallback = 1.0) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return clamp(num, 0.25, 4.0);
}

function mirrorPreservesPitch(targetEl, sourceState = null) {
  if (!targetEl || !sourceState) return;
  const pp = typeof sourceState.preservesPitch === 'boolean'
    ? sourceState.preservesPitch
    : (typeof sourceState.webkitPreservesPitch === 'boolean'
      ? sourceState.webkitPreservesPitch
      : (typeof sourceState.mozPreservesPitch === 'boolean' ? sourceState.mozPreservesPitch : undefined));
  if (typeof pp === 'boolean') {
    try {
      targetEl.preservesPitch = pp;
      targetEl.webkitPreservesPitch = typeof sourceState.webkitPreservesPitch === 'boolean'
        ? sourceState.webkitPreservesPitch
        : pp;
      targetEl.mozPreservesPitch = typeof sourceState.mozPreservesPitch === 'boolean'
        ? sourceState.mozPreservesPitch
        : pp;
    } catch (_) {}
  }
}

function createAbortError(message = 'Stem load aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

class StemMixer {
  /**
   * @param {Object} [options]
   * @param {Object} [options.audioEngine] EclipseAudioEngine instance (optional)
   * @param {Object} [options.audioContext] WebAudio AudioContext (optional)
   * @param {Object} [options.originalGainNode] GainNode for original track
   * @param {Object} [options.vocalsGainNode] GainNode for vocals stem
   * @param {Object} [options.instrumentalGainNode] GainNode for instrumental stem
   * @param {Object} [options.vocalsEl] HTMLMediaElement for vocals stem
   * @param {Object} [options.instrumentalEl] HTMLMediaElement for instrumental stem
   * @param {number} [options.crossfadeSec=0.03] Zero-click crossfade duration in seconds
   * @param {number} [options.deadbandSec=0.025] Drift deadband in seconds
   * @param {number} [options.hardSeekThresholdSec=0.15] Hard-seek threshold in seconds
   * @param {number} [options.maxRateAdjust=0.04] Max playbackRate nudge (+/-)
   * @param {number} [options.rateKp=0.5] Proportional gain for drift correction
   * @param {number} [options.syncIntervalMs=100] Master-clock sync loop interval in ms
   * @param {number} [options.loadTimeoutMs=15000] Element load readiness timeout in ms
   * @param {string[]} [options.allowedProtocols=['eclipse-stem:']] Allowed stem URL protocols
   * @param {Function} [options.createAudioElement] Factory returning an HTMLMediaElement
   * @param {Function} [options.onModeChange] Callback(mode, prevMode)
   * @param {Function} [options.onRollback] Callback({ reason, error, previousMode })
   * @param {Function} [options.onFallback] Callback({ reason, error, previousMode })
   */
  constructor(options = {}) {
    this.audioEngine = options.audioEngine || null;
    this.audioContext = options.audioContext || (this.audioEngine ? this.audioEngine.ctx : null) || null;

    const engineNodes = this.audioEngine && typeof this.audioEngine.getStemNodes === 'function'
      ? this.audioEngine.getStemNodes()
      : null;

    this.originalGainNode = options.originalGainNode || (engineNodes ? engineNodes.originalGain : null);
    this.vocalsGainNode = options.vocalsGainNode || (engineNodes ? engineNodes.vocalsGain : null);
    this.instrumentalGainNode = options.instrumentalGainNode || (engineNodes ? engineNodes.instrumentalGain : null);

    this.vocalsEl = options.vocalsEl || null;
    this.instrumentalEl = options.instrumentalEl || null;

    this.crossfadeSec = clamp(options.crossfadeSec ?? 0.03, 0.005, 0.5);
    this.deadbandSec = clamp(options.deadbandSec ?? 0.025, 0.001, 0.2);
    this.hardSeekThresholdSec = clamp(options.hardSeekThresholdSec ?? 0.15, 0.05, 2.0);
    this.maxRateAdjust = clamp(options.maxRateAdjust ?? 0.04, 0.005, 0.15);
    this.rateKp = clamp(options.rateKp ?? 0.5, 0.05, 2.0);
    this.syncIntervalMs = clamp(options.syncIntervalMs ?? 100, 25, 500);
    this.loadTimeoutMs = clamp(options.loadTimeoutMs ?? 15000, 100, 60000);

    const protocols = Array.isArray(options.allowedProtocols) && options.allowedProtocols.length > 0
      ? options.allowedProtocols
      : DEFAULT_ALLOWED_PROTOCOLS;
    this.allowedProtocols = new Set(protocols.map((p) => String(p).toLowerCase()));

    this._createAudioElement = typeof options.createAudioElement === 'function'
      ? options.createAudioElement
      : () => (typeof Audio === 'function' ? new Audio() : null);

    this.onModeChange = typeof options.onModeChange === 'function' ? options.onModeChange : null;
    this.onRollback = typeof options.onRollback === 'function' ? options.onRollback : null;
    this.onFallback = typeof options.onFallback === 'function' ? options.onFallback : null;

    this.mode = STEM_MODES.ORIGINAL;
    this.vocalsGain = 1.0;
    this.instrumentalGain = 1.0;
    this.vocalsMuted = false;
    this.instrumentalMuted = false;
    this.stemsReady = false;
    this._stemsLoaded = false;
    this._isPlaying = false;
    this._disposed = false;
    this.lastError = null;

    this._activeTrackId = null;
    this._activeCacheKey = null;
    this._activeDuration = null;
    this._activeSampleRate = null;
    this._loadGeneration = 0;
    this._playGen = 0;
    this._loadAbortController = null;
    this._syncTimer = null;
    this._getMasterState = null;
    this._lastSyncStats = { vocals: null, instrumental: null, timestamp: 0 };
    this._stallDebounceMs = clamp(options.stallDebounceMs ?? 2500, 200, 15000);
    this._stallTimers = new Map();
    this._playInFlight = new WeakMap();

    this._elementListeners = [];
    this._bindElementListeners();
    this._applyGains(false);
  }

  _validateStemUrl(url, label = 'stem') {
    if (typeof url !== 'string' || !url.trim()) {
      throw new Error(`Invalid ${label} URL: empty`);
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      throw new Error(`Invalid ${label} URL: malformed`);
    }
    const proto = parsed.protocol.toLowerCase();
    if (!this.allowedProtocols.has(proto)) {
      throw new Error(`Disallowed ${label} URL protocol: ${proto}`);
    }
    if (proto === 'eclipse-stem:' && !parsed.hostname && (!parsed.pathname || parsed.pathname === '/')) {
      throw new Error(`Invalid ${label} URL: missing stem path`);
    }
    return parsed.href;
  }

  _safeGetMasterState() {
    if (typeof this._getMasterState !== 'function') return null;
    try {
      return this._getMasterState() || null;
    } catch (_) {
      return null;
    }
  }

  _clearStallTimer(el = null) {
    if (el) {
      const timer = this._stallTimers.get(el);
      if (timer) {
        clearTimeout(timer);
        this._stallTimers.delete(el);
      }
      return;
    }
    for (const timer of this._stallTimers.values()) {
      clearTimeout(timer);
    }
    this._stallTimers.clear();
  }

  _invokeElementPlay(el) {
    if (!el || typeof el.play !== 'function') return Promise.resolve();
    const existing = this._playInFlight.get(el);
    if (existing) return existing;
    let promise;
    try {
      promise = Promise.resolve(el.play());
    } catch (err) {
      return Promise.reject(err);
    }
    const tracked = promise.finally(() => {
      if (this._playInFlight.get(el) === tracked) {
        this._playInFlight.delete(el);
      }
    });
    this._playInFlight.set(el, tracked);
    return tracked;
  }

  _bindElementListeners() {
    this._unbindElementListeners();
    for (const [label, el] of [
      ['vocals', this.vocalsEl],
      ['instrumental', this.instrumentalEl],
    ]) {
      if (!el || typeof el.addEventListener !== 'function') continue;

      const clearStall = () => this._clearStallTimer(el);
      const onError = (err) => {
        clearStall();
        const mediaErr = (el.error && el.error.message) ? el.error : err;
        this.resetToOriginal('stem_media_error', mediaErr || new Error(`stem-element-error:${label}`));
      };
      const onStalled = () => {
        if (!this.stemsReady || this.mode === STEM_MODES.ORIGINAL || this._disposed) return;
        if (typeof el.readyState === 'number' && el.readyState >= 3) return;
        if (this._stallTimers.has(el)) return;
        const master = this._safeGetMasterState();
        if (master && (master.paused || master.seeking)) return;
        const timer = setTimeout(() => {
          this._stallTimers.delete(el);
          if (this._disposed || !this.stemsReady || this.mode === STEM_MODES.ORIGINAL) return;
          if (el !== this.vocalsEl && el !== this.instrumentalEl) return;
          if (typeof el.readyState === 'number' && el.readyState >= 3) return;
          const curMaster = this._safeGetMasterState();
          if (curMaster && (curMaster.paused || curMaster.seeking)) return;
          this.resetToOriginal('stem_media_error', new Error(`stem-element-stalled:${label}`));
        }, this._stallDebounceMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
        this._stallTimers.set(el, timer);
      };

      for (const [type, handler] of [
        ['error', onError],
        ['stalled', onStalled],
        ['canplay', clearStall],
        ['playing', clearStall],
        ['progress', clearStall],
      ]) {
        el.addEventListener(type, handler);
        this._elementListeners.push({ el, type, handler });
      }
    }
  }

  _unbindElementListeners() {
    this._clearStallTimer();
    for (const { el, type, handler } of this._elementListeners) {
      if (el && typeof el.removeEventListener === 'function') {
        el.removeEventListener(type, handler);
      }
    }
    this._elementListeners = [];
  }

  attachElements({ vocalsEl, instrumentalEl, audioEngine } = {}) {
    if (audioEngine !== undefined) {
      this.audioEngine = audioEngine || null;
      if (this.audioEngine && !this.audioContext) {
        this.audioContext = this.audioEngine.ctx || null;
      }
    }
    if (vocalsEl !== undefined) this.vocalsEl = vocalsEl;
    if (instrumentalEl !== undefined) this.instrumentalEl = instrumentalEl;
    if (this.audioEngine && typeof this.audioEngine.attachStemElements === 'function') {
      this.audioEngine.attachStemElements(this.vocalsEl, this.instrumentalEl);
    }
    this._bindElementListeners();
  }

  /**
   * Effective target gains. Original is NEVER muted unless stemsReady is true.
   */
  getTargetGains() {
    if (!this.stemsReady || this.mode === STEM_MODES.ORIGINAL) {
      return { original: 1, vocals: 0, instrumental: 0 };
    }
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
      default:
        return { original: 1, vocals: 0, instrumental: 0 };
    }
  }

  _rampGainNode(gainNode, targetValue, useCrossfade) {
    if (!gainNode || !gainNode.gain) return;
    const param = gainNode.gain;
    const ctx = this.audioContext || (this.audioEngine ? this.audioEngine.ctx : null);
    const now = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;

    if (
      useCrossfade &&
      (!ctx || ctx.state !== 'suspended') &&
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
    if (this.audioEngine && typeof this.audioEngine.setStemMixGains === 'function') {
      this.audioEngine.setStemMixGains(targets, useCrossfade ? this.crossfadeSec : 0);
      return targets;
    }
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

    if (mode === STEM_MODES.ORIGINAL) {
      this.stemsReady = false;
      this._playGen += 1;
      this._clearStallTimer();
    }

    // Never ramp original to 0 while stemsReady === false.
    const targets = this._applyGains(true);

    if (mode === STEM_MODES.ORIGINAL) {
      this.stopSyncLoop();
      this.pauseStems();
    }

    if (prevMode !== mode && this.onModeChange) {
      this.onModeChange(mode, prevMode);
    }
    return { mode: this.mode, targets, stemsReady: this.stemsReady };
  }

  setStemGain(stem, value) {
    const clamped = clamp(value, 0, 2);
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

  setCustomGains({ vocals, instrumental, vocalsMuted, instrumentalMuted } = {}) {
    if (vocals !== undefined) this.vocalsGain = clamp(vocals, 0, 2);
    if (instrumental !== undefined) this.instrumentalGain = clamp(instrumental, 0, 2);
    if (vocalsMuted !== undefined) this.vocalsMuted = Boolean(vocalsMuted);
    if (instrumentalMuted !== undefined) this.instrumentalMuted = Boolean(instrumentalMuted);
    const targets = this._applyGains(true);
    return {
      vocalsGain: this.vocalsGain,
      instrumentalGain: this.instrumentalGain,
      vocalsMuted: this.vocalsMuted,
      instrumentalMuted: this.instrumentalMuted,
      targets,
    };
  }

  _waitForElementReady(el, timeoutMs, signal) {
    if (!el || typeof el.addEventListener !== 'function') {
      return Promise.resolve();
    }
    if (typeof el.readyState === 'number' && el.readyState >= 3) {
      return Promise.resolve();
    }
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError());
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (typeof el.removeEventListener === 'function') {
          el.removeEventListener('canplay', onCanPlay);
          el.removeEventListener('canplaythrough', onCanPlay);
          el.removeEventListener('loadedmetadata', onMetadata);
          el.removeEventListener('error', onError);
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };

      const onCanPlay = () => finish(null);
      const onMetadata = () => {
        if (typeof el.readyState === 'number' && el.readyState >= 2) {
          finish(null);
        }
      };
      const onError = (evt) => {
        const err = (el.error && el.error.message) ? el.error : (evt || new Error('stem-media-load-error'));
        finish(err);
      };
      const onAbort = () => finish(createAbortError());

      el.addEventListener('canplay', onCanPlay);
      el.addEventListener('canplaythrough', onCanPlay);
      el.addEventListener('loadedmetadata', onMetadata);
      el.addEventListener('error', onError);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        finish(new Error(`Stem media load timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });
  }

  _releaseElement(el) {
    if (!el) return;
    try {
      if (typeof el.pause === 'function') el.pause();
    } catch (_) {}
    try {
      if ('src' in el) el.src = '';
      if (typeof el.removeAttribute === 'function') el.removeAttribute('src');
      if (typeof el.load === 'function') el.load();
    } catch (_) {}
  }

  async loadStems({
    vocalsUrl,
    instrumentalUrl,
    trackId = null,
    cacheKey = null,
    duration = null,
    sampleRate = null,
    audioEngine = undefined,
    signal = null,
  } = {}) {
    if (this._disposed) {
      return { ok: false, reason: 'disposed', error: new Error('StemMixer is disposed') };
    }

    let validVocalsUrl;
    let validInstUrl;
    try {
      validVocalsUrl = this._validateStemUrl(vocalsUrl, 'vocals');
      validInstUrl = this._validateStemUrl(instrumentalUrl, 'instrumental');
    } catch (err) {
      this.teardown();
      return { ok: false, reason: 'invalid-stem-url', error: err };
    }

    const gen = ++this._loadGeneration;
    if (this._loadAbortController) {
      try { this._loadAbortController.abort(); } catch (_) {}
    }
    const localAbort = typeof AbortController === 'function' ? new AbortController() : null;
    this._loadAbortController = localAbort;

    let forwardAbort = null;
    if (signal && localAbort) {
      if (signal.aborted) {
        localAbort.abort();
      } else if (typeof signal.addEventListener === 'function') {
        forwardAbort = () => localAbort.abort();
        signal.addEventListener('abort', forwardAbort, { once: true });
      }
    }

    this.stopSyncLoop();
    this._unbindElementListeners();
    this._isPlaying = false;
    this.stemsReady = false;
    this._stemsLoaded = false;
    this._applyGains(false);

    if (this.audioEngine && typeof this.audioEngine.detachStemElements === 'function') {
      this.audioEngine.detachStemElements();
    }
    this._releaseElement(this.vocalsEl);
    this._releaseElement(this.instrumentalEl);
    this.vocalsEl = null;
    this.instrumentalEl = null;
    this._activeTrackId = null;
    this._activeCacheKey = null;
    this._activeDuration = null;
    this._activeSampleRate = null;

    if (audioEngine !== undefined) {
      this.audioEngine = audioEngine || null;
      if (this.audioEngine && this.audioEngine.ctx) {
        this.audioContext = this.audioEngine.ctx;
      }
    }

    const vocalsEl = this._createAudioElement();
    const instrumentalEl = this._createAudioElement();
    if (!vocalsEl || !instrumentalEl) {
      if (signal && forwardAbort && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', forwardAbort);
      }
      if (this._loadAbortController === localAbort) this._loadAbortController = null;
      const err = new Error('Audio element factory unavailable');
      this.resetToOriginal('stem_load_failed', err);
      return { ok: false, reason: 'no-audio-factory', error: err };
    }

    for (const [el, url] of [[vocalsEl, validVocalsUrl], [instrumentalEl, validInstUrl]]) {
      try { el.crossOrigin = 'anonymous'; } catch (_) {}
      try { el.preload = 'auto'; } catch (_) {}
      el.src = url;
      if (typeof el.load === 'function') {
        try { el.load(); } catch (_) {}
      }
    }

    const activeSignal = localAbort ? localAbort.signal : signal;
    try {
      await Promise.all([
        this._waitForElementReady(vocalsEl, this.loadTimeoutMs, activeSignal),
        this._waitForElementReady(instrumentalEl, this.loadTimeoutMs, activeSignal),
      ]);

      if (this._disposed || gen !== this._loadGeneration || (activeSignal && activeSignal.aborted)) {
        this._releaseElement(vocalsEl);
        this._releaseElement(instrumentalEl);
        return { ok: false, reason: 'aborted', error: createAbortError() };
      }

      this.vocalsEl = vocalsEl;
      this.instrumentalEl = instrumentalEl;
      this._activeTrackId = trackId;
      this._activeCacheKey = cacheKey;
      this._activeDuration = Number.isFinite(duration) ? duration : (Number.isFinite(vocalsEl.duration) ? vocalsEl.duration : null);
      this._activeSampleRate = Number.isFinite(sampleRate) ? sampleRate : null;

      if (this.audioEngine && typeof this.audioEngine.attachStemElements === 'function') {
        const attachRes = this.audioEngine.attachStemElements(vocalsEl, instrumentalEl);
        if (attachRes && attachRes.ok === false) {
          throw attachRes.error || new Error(attachRes.reason || 'stem-attach-failed');
        }
      }

      if (this.audioEngine && this.audioEngine._attachedElement) {
        mirrorPreservesPitch(vocalsEl, this.audioEngine._attachedElement);
        mirrorPreservesPitch(instrumentalEl, this.audioEngine._attachedElement);
      }

      this._bindElementListeners();
      this._stemsLoaded = true;
      this.stemsReady = false;
      this.lastError = null;
      this._applyGains(false);

      return {
        ok: true,
        trackId: this._activeTrackId,
        cacheKey: this._activeCacheKey,
        vocalsEl,
        instrumentalEl,
        duration: this._activeDuration,
        sampleRate: this._activeSampleRate,
      };
    } catch (err) {
      this._releaseElement(vocalsEl);
      this._releaseElement(instrumentalEl);
      if (gen === this._loadGeneration && !this._disposed) {
        const isAbort = err && err.name === 'AbortError';
        if (!isAbort) {
          this.resetToOriginal('stem_load_failed', err);
        } else {
          this.stemsReady = false;
          this._stemsLoaded = false;
          this._applyGains(true);
        }
      }
      return {
        ok: false,
        reason: err && err.name === 'AbortError' ? 'aborted' : 'stem_load_failed',
        error: err,
      };
    } finally {
      if (signal && forwardAbort && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', forwardAbort);
      }
      if (this._loadAbortController === localAbort) {
        this._loadAbortController = null;
      }
    }
  }

  /**
   * Synchronize a single stem element to the authoritative master clock.
   * Returns the action taken: 'hard-seek' | 'rate-adjust' | 'in-sync' | 'noop'.
   */
  syncToMaster(masterTime, stemEl, baseRate = 1.0) {
    const safeRate = normalizeRate(baseRate, 1.0);
    if (!stemEl || !Number.isFinite(masterTime)) {
      return { action: 'noop', drift: 0, playbackRate: safeRate };
    }
    const current = Number(stemEl.currentTime);
    if (!Number.isFinite(current)) {
      return { action: 'noop', drift: 0, playbackRate: safeRate };
    }

    const clampedMaster = Math.max(0, masterTime);
    const drift = clampedMaster - current;
    const absDrift = Math.abs(drift);

    if (absDrift > this.hardSeekThresholdSec) {
      stemEl.currentTime = clampedMaster;
      stemEl.playbackRate = safeRate;
      return { action: 'hard-seek', drift, playbackRate: safeRate };
    }

    if (absDrift > this.deadbandSec) {
      const adjust = clamp(drift * this.rateKp, -this.maxRateAdjust, this.maxRateAdjust);
      const nextRate = clamp(safeRate + adjust, 0.25, 4.0);
      stemEl.playbackRate = nextRate;
      return { action: 'rate-adjust', drift, playbackRate: nextRate };
    }

    if (stemEl.playbackRate !== safeRate) {
      stemEl.playbackRate = safeRate;
    }
    return { action: 'in-sync', drift, playbackRate: safeRate };
  }

  syncStems(masterTime, baseRate = 1.0) {
    const safeRate = normalizeRate(baseRate, 1.0);
    const stats = {
      vocals: this.syncToMaster(masterTime, this.vocalsEl, safeRate),
      instrumental: this.syncToMaster(masterTime, this.instrumentalEl, safeRate),
    };
    this._lastSyncStats = { ...stats, timestamp: Date.now() };
    return stats;
  }

  startSyncLoop(getMasterState) {
    this.stopSyncLoop();
    if (typeof getMasterState === 'function') {
      this._getMasterState = getMasterState;
    }
    if (!this._getMasterState) return false;

    this._syncTimer = setInterval(() => {
      if (this._disposed || (!this._stemsLoaded && !this.stemsReady)) return;
      if (this.mode === STEM_MODES.ORIGINAL || !this.stemsReady) return;

      let state;
      try {
        state = this._getMasterState();
      } catch (_) {
        return;
      }
      if (!state || !Number.isFinite(state.currentTime)) return;

      const safeRate = normalizeRate(state.playbackRate, 1.0);
      for (const el of [this.vocalsEl, this.instrumentalEl]) {
        if (!el) continue;
        mirrorPreservesPitch(el, state);
      }

      if (state.paused) {
        this.pauseStems();
        this._isPlaying = false;
        return;
      }

      const loopPlayGen = this._playGen;
      for (const el of [this.vocalsEl, this.instrumentalEl]) {
        if (el && el.paused === true && typeof el.play === 'function' && !this._playInFlight.has(el)) {
          this._invokeElementPlay(el).catch((err) => {
            if (this._disposed || loopPlayGen !== this._playGen || this.mode === STEM_MODES.ORIGINAL) return;
            this.resetToOriginal('stem-play-rejected', err);
          });
        }
      }
      this.syncStems(state.currentTime, safeRate);
    }, this.syncIntervalMs);

    if (this._syncTimer && typeof this._syncTimer.unref === 'function') {
      this._syncTimer.unref();
    }
    return true;
  }

  stopSyncLoop() {
    if (this._syncTimer) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
    }
  }

  /**
   * Play stem elements at masterTime and baseRate. Original only crossfades out
   * after every stem element resolves play() and is verified non-paused/non-errored.
   */
  async playStems(masterTime = null, baseRate = 1.0) {
    const els = [this.vocalsEl, this.instrumentalEl].filter(Boolean);
    if (els.length === 0) {
      this.stemsReady = false;
      this._applyGains(true);
      return { ok: false, rolledBack: true, reason: 'no-stem-elements' };
    }

    const safeRate = normalizeRate(baseRate, 1.0);
    const pitchSource = this.audioEngine && this.audioEngine._attachedElement
      ? this.audioEngine._attachedElement
      : null;

    for (const el of els) {
      if (pitchSource) mirrorPreservesPitch(el, pitchSource);
      try {
        el.playbackRate = safeRate;
      } catch (_) {}
    }

    if (Number.isFinite(masterTime)) {
      this.syncStems(masterTime, safeRate);
    }

    const playGen = ++this._playGen;
    try {
      await Promise.all(els.map((el) => this._invokeElementPlay(el)));

      if (this._disposed || playGen !== this._playGen || this.mode === STEM_MODES.ORIGINAL) {
        return { ok: false, rolledBack: false, reason: 'stale-play' };
      }

      for (const el of els) {
        if (el.error) {
          throw el.error;
        }
        if (el.paused === true) {
          throw new Error('Stem element failed to enter playing state');
        }
      }

      this.stemsReady = true;
      this._isPlaying = true;
      this._applyGains(true);
      return { ok: true, rolledBack: false };
    } catch (err) {
      if (this._disposed || playGen !== this._playGen) {
        return { ok: false, rolledBack: false, reason: 'stale-play', error: err };
      }
      this.rollbackToOriginal('stem-play-rejected', err);
      return { ok: false, rolledBack: true, error: err };
    }
  }

  pauseStems() {
    this._playGen += 1;
    this._clearStallTimer();
    this._isPlaying = false;
    for (const el of [this.vocalsEl, this.instrumentalEl]) {
      if (el && typeof el.pause === 'function') {
        try {
          el.pause();
        } catch (_) {}
      }
    }
  }

  resetToOriginal(reason = 'stem-reset', error = null, options = undefined) {
    return this.rollbackToOriginal(reason, error, options);
  }

  rollbackToOriginal(reason = 'stem-error', error = null, options = undefined) {
    const silent = Boolean(options && options.silent);
    const previousMode = this.mode;
    this._playGen += 1;
    this._clearStallTimer();
    this.stopSyncLoop();
    this.lastError = error || new Error(reason);
    this.stemsReady = false;
    this._isPlaying = false;
    this.pauseStems();
    this.mode = STEM_MODES.ORIGINAL;
    this._applyGains(true);

    if (previousMode !== STEM_MODES.ORIGINAL && this.onModeChange) {
      this.onModeChange(STEM_MODES.ORIGINAL, previousMode);
    }
    if (!silent && previousMode !== STEM_MODES.ORIGINAL) {
      if (this.onRollback) {
        this.onRollback({ reason, error: this.lastError, previousMode });
      }
      if (this.onFallback) {
        this.onFallback({ reason, error: this.lastError, previousMode });
      }
    }
    return { mode: this.mode, previousMode, reason };
  }

  teardown() {
    this._loadGeneration += 1;
    this._playGen += 1;
    this._clearStallTimer();
    if (this._loadAbortController) {
      try { this._loadAbortController.abort(); } catch (_) {}
      this._loadAbortController = null;
    }
    this.stopSyncLoop();
    this._unbindElementListeners();
    this.pauseStems();

    if (this.audioEngine && typeof this.audioEngine.detachStemElements === 'function') {
      this.audioEngine.detachStemElements();
    }

    this._releaseElement(this.vocalsEl);
    this._releaseElement(this.instrumentalEl);
    this.vocalsEl = null;
    this.instrumentalEl = null;

    const prevMode = this.mode;
    this.stemsReady = false;
    this._stemsLoaded = false;
    this._isPlaying = false;
    this._activeTrackId = null;
    this._activeCacheKey = null;
    this._activeDuration = null;
    this._activeSampleRate = null;
    this.mode = STEM_MODES.ORIGINAL;
    this._applyGains(false);

    if (prevMode !== STEM_MODES.ORIGINAL && this.onModeChange) {
      this.onModeChange(STEM_MODES.ORIGINAL, prevMode);
    }
  }

  getDebugState() {
    return {
      mode: this.mode,
      stemsReady: this.stemsReady,
      stemsLoaded: this._stemsLoaded,
      isPlaying: this._isPlaying,
      activeTrackId: this._activeTrackId,
      activeCacheKey: this._activeCacheKey,
      duration: this._activeDuration,
      sampleRate: this._activeSampleRate,
      vocalsGain: this.vocalsGain,
      instrumentalGain: this.instrumentalGain,
      vocalsMuted: this.vocalsMuted,
      instrumentalMuted: this.instrumentalMuted,
      targetGains: this.getTargetGains(),
      syncLoopActive: Boolean(this._syncTimer),
      vocalsTime: this.vocalsEl ? this.vocalsEl.currentTime : null,
      instrumentalTime: this.instrumentalEl ? this.instrumentalEl.currentTime : null,
      vocalsRate: this.vocalsEl ? this.vocalsEl.playbackRate : null,
      instrumentalRate: this.instrumentalEl ? this.instrumentalEl.playbackRate : null,
      vocalsPaused: this.vocalsEl ? this.vocalsEl.paused : null,
      instrumentalPaused: this.instrumentalEl ? this.instrumentalEl.paused : null,
      lastError: this.lastError ? String(this.lastError.message || this.lastError) : null,
      lastSyncStats: this._lastSyncStats,
    };
  }

  dispose() {
    this._disposed = true;
    this.teardown();
    this._getMasterState = null;
    this.onModeChange = null;
    this.onRollback = null;
    this.onFallback = null;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { StemMixer, STEM_MODES };
}
if (typeof globalThis !== 'undefined') {
  globalThis.EclipseStemMixer = { StemMixer, STEM_MODES };
}
