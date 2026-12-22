// src/renderer/modules/stem-ui.js
// Glassmorphism UI controller for AI vocal/instrumental separation inside the audio modal.

const SEPARATION_STATUS = Object.freeze({
  IDLE: 'idle',
  QUEUED: 'queued',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

const MODEL_STATUS = Object.freeze({
  BLOCKED: 'BLOCKED',
  VERIFIED: 'VERIFIED',
  USER_VERIFIED: 'USER_VERIFIED',
});

const STEM_UI_MODES = Object.freeze(['original', 'vocals', 'instrumental', 'custom']);

const STAGE_LABELS = Object.freeze({
  staging: 'Preparing audio',
  loading_model: 'Loading model',
  separating: 'Separating stems',
  writing_cache: 'Saving to cache',
  complete: 'Complete',
  error: 'Failed',
  cancelled: 'Cancelled',
});

const VALID_TRANSITIONS = Object.freeze({
  [SEPARATION_STATUS.IDLE]: new Set([SEPARATION_STATUS.QUEUED]),
  [SEPARATION_STATUS.QUEUED]: new Set([
    SEPARATION_STATUS.PROCESSING,
    SEPARATION_STATUS.COMPLETED,
    SEPARATION_STATUS.CANCELLED,
    SEPARATION_STATUS.FAILED,
  ]),
  [SEPARATION_STATUS.PROCESSING]: new Set([
    SEPARATION_STATUS.COMPLETED,
    SEPARATION_STATUS.FAILED,
    SEPARATION_STATUS.CANCELLED,
  ]),
  [SEPARATION_STATUS.COMPLETED]: new Set([SEPARATION_STATUS.QUEUED, SEPARATION_STATUS.IDLE]),
  [SEPARATION_STATUS.FAILED]: new Set([SEPARATION_STATUS.QUEUED, SEPARATION_STATUS.IDLE]),
  [SEPARATION_STATUS.CANCELLED]: new Set([SEPARATION_STATUS.QUEUED, SEPARATION_STATUS.IDLE]),
});

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(num) / Math.log(1024)));
  const val = num / Math.pow(1024, idx);
  return `${idx === 0 ? val : val.toFixed(1)} ${units[idx]}`;
}

function formatStageLabel(stage) {
  if (!stage) return '';
  const key = String(stage).trim().toLowerCase();
  return STAGE_LABELS[key] || String(stage);
}

function formatProviderBadge(provider) {
  if (!provider) return '';
  const p = String(provider).trim().toLowerCase();
  if (p === 'dml') return 'DML';
  if (p === 'cpu') return 'CPU';
  return String(provider).trim().toUpperCase();
}

function isVerifiedModelStatus(status) {
  return status === MODEL_STATUS.VERIFIED || status === MODEL_STATUS.USER_VERIFIED;
}

function normalizeModelList(raw) {
  if (Array.isArray(raw)) return raw.filter((m) => m && typeof m === 'object' && m.id);
  if (raw && Array.isArray(raw.models)) return raw.models.filter((m) => m && typeof m === 'object' && m.id);
  return [];
}

function createEmptyImportForm() {
  return {
    open: false,
    submitting: false,
    label: '',
    nFft: '',
    hopLength: '',
    dimF: '',
    dimT: '',
    sampleRate: '',
    compensate: '',
    overlap: '0.25',
    inputName: '',
    outputName: '',
    primaryStem: 'vocals',
    acknowledgedLicense: false,
    error: null,
    notice: null,
  };
}

function clampPercent(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(150, Math.max(0, Math.round(num)));
}

function parseStrictPositiveInt(raw, fieldName) {
  const trimmed = String(raw ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${fieldName} must be a positive integer.`);
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${fieldName} must be a positive integer.`);
  }
  return num;
}

function parseStrictFinite(raw, fieldName) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new Error(`${fieldName} is required.`);
  const num = Number(trimmed);
  if (!Number.isFinite(num)) throw new Error(`${fieldName} must be a finite number.`);
  return num;
}

class StemUIController {
  /**
   * @param {Object} [options]
   * @param {HTMLElement} [options.container] Optional mount container
   * @param {Object} [options.mixer] Optional StemMixer instance
   * @param {Object} [options.api] Optional separation IPC API bridge
   * @param {Function} [options.getCurrentTrack] Callback() => track
   * @param {Function} [options.getPlaybackState] Callback() => ({ currentTime, playbackRate, paused, preservesPitch })
   * @param {Function} [options.onFallbackNotice] Callback({ reason, message, error, previousMode })
   * @param {Function} [options.onStart] Legacy callback({ trackId, modelId })
   * @param {Function} [options.onCancel] Legacy callback({ jobId, trackId })
   * @param {Function} [options.onRetry] Legacy callback({ trackId, modelId })
   * @param {Function} [options.onStateChange] Callback(state)
   */
  constructor(options = {}) {
    this.mixer = options.mixer || null;
    this.api = options.api || null;
    this.getCurrentTrack = typeof options.getCurrentTrack === 'function' ? options.getCurrentTrack : null;
    this.getPlaybackState = typeof options.getPlaybackState === 'function' ? options.getPlaybackState : null;
    this.onFallbackNotice = typeof options.onFallbackNotice === 'function' ? options.onFallbackNotice : null;

    this.onStart = typeof options.onStart === 'function' ? options.onStart : null;
    this.onCancel = typeof options.onCancel === 'function' ? options.onCancel : null;
    this.onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

    this.state = {
      status: SEPARATION_STATUS.IDLE,
      stage: null,
      modelStatus: MODEL_STATUS.BLOCKED,
      selectedModelId: null,
      models: [],
      progress: 0,
      completedChunks: 0,
      totalChunks: 0,
      cacheSizeBytes: 0,
      cacheEntryCount: 0,
      cacheBusy: false,
      trackId: null,
      trackTitle: null,
      jobId: null,
      cached: false,
      activeMode: 'original',
      vocalsPercent: 100,
      instrumentalPercent: 100,
      vocalsMuted: false,
      instrumentalMuted: false,
      activeProvider: null,
      providerFallbackReason: null,
      runtimeAvailable: null,
      runtimeVersion: null,
      runtimeError: null,
      executionProviders: [],
      dmlSupported: false,
      cpuSupported: false,
      initError: null,
      errorMessage: null,
      fallbackNotice: null,
    };

    this._importForm = createEmptyImportForm();
    this._listeners = new Set();
    this._container = null;
    this._unsubscribeProgress = null;
    this._pendingTrackRefreshGen = 0;

    this._ownedModeChangeHandler = null;
    if (this.mixer && typeof this.mixer.onModeChange !== 'function') {
      this._ownedModeChangeHandler = (mode) => {
        if (this.state.activeMode !== mode) {
          this.state.activeMode = mode;
          this._emit();
        }
      };
      this.mixer.onModeChange = this._ownedModeChangeHandler;
    }

    if (this.api && typeof this.api.onProgress === 'function') {
      this._unsubscribeProgress = this.api.onProgress((evt) => this.handleProgress(evt));
    }

    if (options.container) {
      this.mount(options.container);
    }
  }

  _getSelectedModel() {
    if (!Array.isArray(this.state.models) || this.state.models.length === 0) return null;
    if (this.state.selectedModelId) {
      const found = this.state.models.find((m) => m.id === this.state.selectedModelId);
      if (found) return found;
    }
    return this.state.models[0] || null;
  }

  _hasUsableStems() {
    if (this.state.cached) return true;
    if (this.mixer && (this.mixer.stemsReady || this.mixer._stemsLoaded)) return true;
    return false;
  }

  _canSeparateNow() {
    if (!isVerifiedModelStatus(this.state.modelStatus)) return false;
    if (this.state.runtimeAvailable === false) return false;
    return true;
  }

  _getSeparateDisabledReason() {
    if (this.state.initError) return `Separation unavailable: ${this.state.initError}`;
    if (!isVerifiedModelStatus(this.state.modelStatus)) {
      return 'Default model unavailable: weight license is not verified.';
    }
    if (this.state.runtimeAvailable === false) {
      return this.state.runtimeError || 'ONNX Runtime is unavailable on this platform.';
    }
    if (!this.state.trackId) return 'Play or select a track to separate stems.';
    if (this.state.status === SEPARATION_STATUS.QUEUED || this.state.status === SEPARATION_STATUS.PROCESSING) {
      return 'Separation is already running.';
    }
    return '';
  }

  _getStemModeDisabledReason() {
    if (this._hasUsableStems()) return '';
    if (!isVerifiedModelStatus(this.state.modelStatus)) {
      return 'No verified model installed and no cached stems for this track.';
    }
    if (this.state.runtimeAvailable === false) {
      return this.state.runtimeError || 'ONNX Runtime is unavailable on this platform.';
    }
    return 'Separate this track first to enable stem playback modes.';
  }

  getState() {
    const selectedModel = this._getSelectedModel();
    const stemsAvailable = this._hasUsableStems();
    return {
      ...this.state,
      models: this.state.models.map((m) => ({ ...m })),
      selectedModel: selectedModel ? { ...selectedModel } : null,
      executionProviders: [...this.state.executionProviders],
      cacheSizeFormatted: formatBytes(this.state.cacheSizeBytes),
      stageLabel: formatStageLabel(this.state.stage),
      canSeparate: this._canSeparateNow(),
      stemsAvailable,
      importFormOpen: this._importForm.open,
    };
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit() {
    const snapshot = this.getState();
    if (this.onStateChange) this.onStateChange(snapshot);
    for (const listener of this._listeners) {
      listener(snapshot);
    }
    if (this._container) {
      this.render();
    }
  }

  setModelStatus(status) {
    if (
      status !== MODEL_STATUS.BLOCKED &&
      status !== MODEL_STATUS.VERIFIED &&
      status !== MODEL_STATUS.USER_VERIFIED
    ) {
      throw new Error(`Invalid model status: ${status}`);
    }
    this.state.modelStatus = status;
    this._emit();
    return this.getState();
  }

  setCacheSize(bytes, entryCount = undefined) {
    const num = Number(bytes);
    this.state.cacheSizeBytes = Number.isFinite(num) && num >= 0 ? num : 0;
    if (entryCount !== undefined) {
      const cnt = Number(entryCount);
      this.state.cacheEntryCount = Number.isFinite(cnt) && cnt >= 0 ? Math.floor(cnt) : 0;
    }
    this._emit();
    return this.getState();
  }

  setFallbackNotice(reason, error = null) {
    const errText = error ? String(error.message || error) : '';
    const detail = errText ? `${reason}: ${errText}` : String(reason || 'Switched back to Original playback.');
    this.state.fallbackNotice = detail;
    this.state.activeMode = 'original';
    if (this.onFallbackNotice) {
      this.onFallbackNotice({ reason, message: detail, error });
    }
    this._emit();
    return this.getState();
  }

  transition(nextStatus, patch = {}) {
    const allowed = VALID_TRANSITIONS[this.state.status];
    if (!allowed || !allowed.has(nextStatus)) {
      throw new Error(`Invalid state transition: ${this.state.status} -> ${nextStatus}`);
    }

    this.state.status = nextStatus;
    if (patch.trackId !== undefined) this.state.trackId = patch.trackId;
    if (patch.jobId !== undefined) this.state.jobId = patch.jobId;
    if (patch.stage !== undefined) this.state.stage = patch.stage;
    if (patch.errorMessage !== undefined) this.state.errorMessage = patch.errorMessage;
    if (patch.cached !== undefined) this.state.cached = Boolean(patch.cached);
    if (patch.activeProvider !== undefined) this.state.activeProvider = patch.activeProvider || null;
    if (patch.completedChunks !== undefined) this.state.completedChunks = Math.max(0, Number(patch.completedChunks) || 0);
    if (patch.totalChunks !== undefined) this.state.totalChunks = Math.max(0, Number(patch.totalChunks) || 0);

    if (patch.progress !== undefined) {
      const p = Number(patch.progress);
      this.state.progress = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0;
    } else if (nextStatus === SEPARATION_STATUS.COMPLETED) {
      this.state.progress = 100;
    } else if (nextStatus === SEPARATION_STATUS.IDLE || nextStatus === SEPARATION_STATUS.QUEUED) {
      this.state.progress = 0;
      this.state.completedChunks = 0;
      this.state.totalChunks = 0;
    }

    if (nextStatus !== SEPARATION_STATUS.FAILED) {
      this.state.errorMessage = null;
    }

    this._emit();
    return this.getState();
  }

  _forceStatus(nextStatus, patch = {}) {
    if (this.state.status === nextStatus) {
      if (patch.stage !== undefined) this.state.stage = patch.stage;
      if (patch.jobId !== undefined) this.state.jobId = patch.jobId;
      if (patch.errorMessage !== undefined) this.state.errorMessage = patch.errorMessage;
      if (patch.cached !== undefined) this.state.cached = Boolean(patch.cached);
      if (patch.activeProvider !== undefined) this.state.activeProvider = patch.activeProvider || null;
      if (patch.completedChunks !== undefined) this.state.completedChunks = Math.max(0, Number(patch.completedChunks) || 0);
      if (patch.totalChunks !== undefined) this.state.totalChunks = Math.max(0, Number(patch.totalChunks) || 0);
      if (patch.progress !== undefined) {
        const p = Number(patch.progress);
        this.state.progress = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : this.state.progress;
      }
      this._emit();
      return this.getState();
    }
    if (VALID_TRANSITIONS[this.state.status]?.has(nextStatus)) {
      return this.transition(nextStatus, patch);
    }
    this.state.status = nextStatus;
    if (patch.stage !== undefined) this.state.stage = patch.stage;
    if (patch.jobId !== undefined) this.state.jobId = patch.jobId;
    if (patch.errorMessage !== undefined) this.state.errorMessage = patch.errorMessage;
    if (patch.cached !== undefined) this.state.cached = Boolean(patch.cached);
    if (patch.activeProvider !== undefined) this.state.activeProvider = patch.activeProvider || null;
    if (patch.completedChunks !== undefined) this.state.completedChunks = Math.max(0, Number(patch.completedChunks) || 0);
    if (patch.totalChunks !== undefined) this.state.totalChunks = Math.max(0, Number(patch.totalChunks) || 0);
    if (patch.progress !== undefined) {
      const p = Number(patch.progress);
      this.state.progress = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0;
    } else if (nextStatus === SEPARATION_STATUS.COMPLETED) {
      this.state.progress = 100;
    }
    if (nextStatus !== SEPARATION_STATUS.FAILED) {
      this.state.errorMessage = null;
    }
    this._emit();
    return this.getState();
  }

  setProgress(progress) {
    if (this.state.status !== SEPARATION_STATUS.PROCESSING && this.state.status !== SEPARATION_STATUS.QUEUED) {
      return this.getState();
    }
    const p = Number(progress);
    this.state.progress = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : this.state.progress;
    this._emit();
    return this.getState();
  }

  setCurrentTrack(track) {
    const nextId = track && track.id ? String(track.id) : null;
    const nextTitle = track && track.title ? String(track.title) : null;
    const changed = nextId !== this.state.trackId;
    this.state.trackId = nextId;
    this.state.trackTitle = nextTitle;
    if (changed) {
      this.state.activeMode = 'original';
      this.state.cached = false;
      this.state.jobId = null;
      this.state.stage = null;
      this.state.progress = 0;
      this.state.completedChunks = 0;
      this.state.totalChunks = 0;
      this.state.activeProvider = null;
      this.state.providerFallbackReason = null;
      this.state.errorMessage = null;
      this.state.fallbackNotice = null;
      this.state.status = SEPARATION_STATUS.IDLE;
    }
    this._emit();
    if (nextId && this.api) {
      this.refreshTrackStatus(nextId).catch(() => {});
    }
    return this.getState();
  }

  async hydrate() {
    if (!this.api) {
      this._emit();
      return this.getState();
    }
    await Promise.allSettled([
      this.refreshCapabilities(),
      this.refreshModels(),
      this.refreshCacheStats(),
      this.refreshInitStatus(),
    ]);
    const currentTrack = this.getCurrentTrack ? this.getCurrentTrack() : null;
    if (currentTrack && currentTrack.id) {
      this.state.trackId = String(currentTrack.id);
      this.state.trackTitle = currentTrack.title ? String(currentTrack.title) : null;
      await this.refreshTrackStatus(this.state.trackId).catch(() => {});
    }
    this._emit();
    return this.getState();
  }

  async refreshInitStatus() {
    if (!this.api || typeof this.api.getInitStatus !== 'function') return null;
    try {
      const info = await this.api.getInitStatus();
      if (info && info.initialized === false) {
        this.state.initError = info.error ? String(info.error) : 'Backend initialization failed.';
      } else {
        this.state.initError = null;
      }
      this._emit();
      return info;
    } catch (err) {
      this.state.initError = String(err && err.message ? err.message : err);
      this._emit();
      return null;
    }
  }

  async refreshCapabilities() {
    if (!this.api || typeof this.api.getCapabilities !== 'function') return null;
    try {
      const caps = await this.api.getCapabilities();
      if (caps && typeof caps === 'object') {
        this.state.runtimeAvailable = Boolean(caps.runtimeAvailable);
        this.state.runtimeVersion = caps.runtimeVersion ? String(caps.runtimeVersion) : null;
        this.state.runtimeError = caps.runtimeError ? String(caps.runtimeError) : null;
        this.state.executionProviders = Array.isArray(caps.executionProviders)
          ? caps.executionProviders.map((p) => String(p))
          : [];
        this.state.dmlSupported = Boolean(caps.dmlSupported || this.state.executionProviders.includes('dml'));
        this.state.cpuSupported = Boolean(caps.cpuSupported || this.state.executionProviders.includes('cpu'));
      }
      this._emit();
      return caps;
    } catch (err) {
      this.state.runtimeAvailable = false;
      this.state.runtimeError = String(err && err.message ? err.message : err);
      this._emit();
      return null;
    }
  }

  async refreshModels() {
    if (!this.api || typeof this.api.getModels !== 'function') return [];
    try {
      const raw = await this.api.getModels();
      const models = normalizeModelList(raw);
      this.state.models = models;

      let chosen = this.state.selectedModelId
        ? models.find((m) => m.id === this.state.selectedModelId)
        : null;
      if (!chosen) {
        chosen = models.find((m) => isVerifiedModelStatus(m.status)) || models[0] || null;
      }
      this.state.selectedModelId = chosen ? chosen.id : null;
      this.state.modelStatus = chosen && isVerifiedModelStatus(chosen.status)
        ? chosen.status
        : MODEL_STATUS.BLOCKED;
      this._emit();
      return models;
    } catch (_) {
      this._emit();
      return [];
    }
  }

  selectModel(modelId) {
    const found = this.state.models.find((m) => m.id === modelId);
    if (!found) return this.getState();
    this.state.selectedModelId = found.id;
    this.state.modelStatus = isVerifiedModelStatus(found.status)
      ? found.status
      : MODEL_STATUS.BLOCKED;
    this._emit();
    if (this.state.trackId && this.api) {
      this.refreshTrackStatus(this.state.trackId).catch(() => {});
    }
    return this.getState();
  }

  async refreshCacheStats() {
    if (!this.api || typeof this.api.getCacheStats !== 'function') return null;
    try {
      const stats = await this.api.getCacheStats();
      if (stats && typeof stats === 'object') {
        const total = Number(stats.totalBytes);
        const count = Number(stats.entryCount);
        this.state.cacheSizeBytes = Number.isFinite(total) && total >= 0 ? total : 0;
        this.state.cacheEntryCount = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
      }
      this._emit();
      return stats;
    } catch (_) {
      return null;
    }
  }

  async refreshTrackStatus(trackId = this.state.trackId) {
    if (!trackId || !this.api || typeof this.api.getStatus !== 'function') return null;
    const gen = ++this._pendingTrackRefreshGen;
    try {
      const status = await this.api.getStatus(trackId);
      if (gen !== this._pendingTrackRefreshGen || trackId !== this.state.trackId) return null;
      if (status && typeof status === 'object') {
        this.state.cached = Boolean(status.cached);
        if (status.jobId) this.state.jobId = String(status.jobId);
        if (status.activeProvider) this.state.activeProvider = String(status.activeProvider);
        if (status.stage) this.state.stage = String(status.stage);
        if (status.activeMode && STEM_UI_MODES.includes(status.activeMode)) {
          this.state.activeMode = this.mixer ? this.mixer.mode : status.activeMode;
        }
        const st = String(status.state || status.status || '').toLowerCase();
        if (st === 'queued') {
          this._forceStatus(SEPARATION_STATUS.QUEUED, { progress: status.progress ?? 0 });
        } else if (st === 'processing' || st === 'running' || st === 'separating' || st === 'staging') {
          this._forceStatus(SEPARATION_STATUS.PROCESSING, { progress: status.progress ?? this.state.progress });
        } else if (st === 'completed' || st === 'complete' || status.cached) {
          this._forceStatus(SEPARATION_STATUS.COMPLETED, {
            stage: 'complete',
            progress: 100,
            cached: true,
          });
        } else if (st === 'failed' || st === 'error') {
          this._forceStatus(SEPARATION_STATUS.FAILED, {
            stage: 'error',
            errorMessage: status.errorMessage || status.error || status.message || 'Separation failed.',
          });
        } else if (st === 'cancelled') {
          this._forceStatus(SEPARATION_STATUS.CANCELLED, { stage: 'cancelled' });
        } else {
          this._emit();
        }
      }
      return status;
    } catch (_) {
      return null;
    }
  }

  handleProgress(evt) {
    if (!evt || typeof evt !== 'object') return this.getState();
    const evtTrackId = evt.trackId ? String(evt.trackId) : null;
    const type = String(evt.type || evt.event || evt.status || '').toLowerCase();
    const stage = evt.stage ? String(evt.stage).toLowerCase() : null;

    if (evtTrackId && this.state.trackId && evtTrackId !== this.state.trackId) {
      if (type === 'complete' || stage === 'complete') {
        this.refreshCacheStats().catch(() => {});
      }
      return this.getState();
    }

    if (evt.jobId) this.state.jobId = String(evt.jobId);
    if (evt.activeProvider) this.state.activeProvider = String(evt.activeProvider);
    if (evt.fallbackReason) this.state.providerFallbackReason = String(evt.fallbackReason);
    if (evt.completedChunks !== undefined) this.state.completedChunks = Math.max(0, Number(evt.completedChunks) || 0);
    if (evt.totalChunks !== undefined) this.state.totalChunks = Math.max(0, Number(evt.totalChunks) || 0);

    if (type === 'complete' || stage === 'complete') {
      this._forceStatus(SEPARATION_STATUS.COMPLETED, {
        stage: 'complete',
        progress: 100,
        cached: true,
        activeProvider: evt.activeProvider || this.state.activeProvider,
      });
      this.refreshCacheStats().catch(() => {});
      return this.getState();
    }

    if (type === 'cancelled' || stage === 'cancelled') {
      this._forceStatus(SEPARATION_STATUS.CANCELLED, { stage: 'cancelled' });
      return this.getState();
    }

    if (type === 'error' || stage === 'error') {
      const msg = evt.message || evt.errorMessage || evt.error || 'Separation failed.';
      this._forceStatus(SEPARATION_STATUS.FAILED, {
        stage: 'error',
        errorMessage: String(msg),
      });
      if (this.state.activeMode !== 'original') {
        this.setFallbackNotice('Original playback kept active', msg);
      }
      return this.getState();
    }

    const rawProgress = Number(evt.progress);
    const pct = Number.isFinite(rawProgress)
      ? (rawProgress > 0 && rawProgress <= 1 && !evt.isPercent ? Math.round(rawProgress * 100) : Math.round(rawProgress))
      : this.state.progress;

    this._forceStatus(SEPARATION_STATUS.PROCESSING, {
      stage: stage || this.state.stage || 'separating',
      progress: Math.min(99, Math.max(0, pct)),
      completedChunks: evt.completedChunks,
      totalChunks: evt.totalChunks,
    });
    return this.getState();
  }

  start(trackId = null) {
    if (!this._canSeparateNow()) {
      return { ok: false, reason: 'model-blocked', state: this.getState() };
    }
    const targetTrackId = trackId || this.state.trackId || (this.getCurrentTrack?.()?.id ?? null);
    this.state.fallbackNotice = null;
    this.transition(SEPARATION_STATUS.QUEUED, {
      trackId: targetTrackId,
      stage: 'staging',
      progress: 0,
      errorMessage: null,
    });
    if (this.onStart) this.onStart({ trackId: this.state.trackId, modelId: this.state.selectedModelId });

    if (this.api && typeof this.api.start === 'function' && targetTrackId) {
      Promise.resolve(this.api.start(targetTrackId, this.state.selectedModelId, {}))
        .then((res) => {
          if (!res || res.accepted === false) {
            const msg = (res && (res.message || res.error || res.reason)) || 'Separation request was rejected.';
            this._forceStatus(SEPARATION_STATUS.FAILED, { stage: 'error', errorMessage: String(msg) });
            return;
          }
          if (res.jobId) this.state.jobId = String(res.jobId);
          if (res.cached || res.state === 'completed' || res.state === 'complete') {
            this._forceStatus(SEPARATION_STATUS.COMPLETED, { stage: 'complete', progress: 100, cached: true });
            this.refreshCacheStats().catch(() => {});
          } else {
            this._emit();
          }
        })
        .catch((err) => {
          const msg = String(err && err.message ? err.message : err);
          this._forceStatus(SEPARATION_STATUS.FAILED, { stage: 'error', errorMessage: msg });
        });
    }

    return { ok: true, state: this.getState() };
  }

  cancel() {
    if (
      this.state.status !== SEPARATION_STATUS.QUEUED &&
      this.state.status !== SEPARATION_STATUS.PROCESSING
    ) {
      return { ok: false, reason: 'not-cancellable', state: this.getState() };
    }
    const jobId = this.state.jobId;
    const trackId = this.state.trackId;
    this.transition(SEPARATION_STATUS.CANCELLED, { stage: 'cancelled' });
    if (this.onCancel) this.onCancel({ jobId, trackId });
    if (this.api && typeof this.api.cancel === 'function') {
      Promise.resolve(this.api.cancel({ jobId, trackId })).catch(() => {});
    }
    return { ok: true, state: this.getState() };
  }

  retry() {
    if (
      this.state.status !== SEPARATION_STATUS.FAILED &&
      this.state.status !== SEPARATION_STATUS.CANCELLED
    ) {
      return { ok: false, reason: 'not-retryable', state: this.getState() };
    }
    if (!this._canSeparateNow()) {
      return { ok: false, reason: 'model-blocked', state: this.getState() };
    }
    this.state.fallbackNotice = null;
    this.transition(SEPARATION_STATUS.QUEUED, { stage: 'staging', progress: 0 });
    if (this.onRetry) this.onRetry({ trackId: this.state.trackId, modelId: this.state.selectedModelId });

    if (this.api && typeof this.api.start === 'function' && this.state.trackId) {
      Promise.resolve(this.api.start(this.state.trackId, this.state.selectedModelId, { force: false }))
        .then((res) => {
          if (!res || res.accepted === false) {
            const msg = (res && (res.message || res.error || res.reason)) || 'Retry was rejected.';
            this._forceStatus(SEPARATION_STATUS.FAILED, { stage: 'error', errorMessage: String(msg) });
            return;
          }
          if (res.jobId) this.state.jobId = String(res.jobId);
          if (res.cached) {
            this._forceStatus(SEPARATION_STATUS.COMPLETED, { stage: 'complete', progress: 100, cached: true });
            this.refreshCacheStats().catch(() => {});
          } else {
            this._emit();
          }
        })
        .catch((err) => {
          this._forceStatus(SEPARATION_STATUS.FAILED, {
            stage: 'error',
            errorMessage: String(err && err.message ? err.message : err),
          });
        });
    }
    return { ok: true, state: this.getState() };
  }

  async setMode(mode) {
    if (!STEM_UI_MODES.includes(mode)) {
      throw new Error(`Invalid stem mode: ${mode}`);
    }
    if (mode === 'original') {
      this.state.activeMode = 'original';
      this.state.fallbackNotice = null;
      if (this.mixer && typeof this.mixer.setMode === 'function') {
        this.mixer.setMode('original');
      }
      if (this.api && typeof this.api.setActiveMode === 'function' && this.state.trackId) {
        Promise.resolve(this.api.setActiveMode({ trackId: this.state.trackId, mode: 'original' })).catch(() => {});
      }
      this._emit();
      return { ok: true, mode: 'original' };
    }

    if (!this._hasUsableStems()) {
      return { ok: false, reason: 'stems-unavailable', mode: this.state.activeMode };
    }

    try {
      if (this.mixer && !this.mixer._stemsLoaded && this.api && typeof this.api.getStemFiles === 'function') {
        const files = await this.api.getStemFiles({
          trackId: this.state.trackId,
          modelId: this.state.selectedModelId || undefined,
        });
        const vocalsUrl = (files && files.stems && files.stems.vocals) || (files && files.vocalsUrl) || null;
        const instrumentalUrl = (files && files.stems && files.stems.instrumental) || (files && files.instrumentalUrl) || null;
        if (!vocalsUrl || !instrumentalUrl) {
          throw new Error('Cached stem files are missing or unavailable.');
        }
        if (files.activeProvider) this.state.activeProvider = String(files.activeProvider);
        const loadRes = await this.mixer.loadStems({
          vocalsUrl,
          instrumentalUrl,
          trackId: this.state.trackId,
          cacheKey: files.cacheKey || null,
          duration: files.durationSec ?? files.duration ?? null,
          sampleRate: files.sampleRate ?? null,
        });
        if (!loadRes || !loadRes.ok) {
          throw (loadRes && loadRes.error) || new Error((loadRes && loadRes.reason) || 'Failed to load stem audio.');
        }
      }

      if (this.mixer && typeof this.mixer.setMode === 'function') {
        this.mixer.setMode(mode);
      }
      if (mode === 'custom' && this.mixer && typeof this.mixer.setCustomGains === 'function') {
        this.mixer.setCustomGains({
          vocals: this.state.vocalsPercent / 100,
          instrumental: this.state.instrumentalPercent / 100,
          vocalsMuted: this.state.vocalsMuted,
          instrumentalMuted: this.state.instrumentalMuted,
        });
      }

      this.state.activeMode = mode;
      this.state.fallbackNotice = null;

      if (this.mixer && this.getPlaybackState) {
        const pb = this.getPlaybackState();
        if (pb && !pb.paused && Number.isFinite(pb.currentTime)) {
          const playRes = await this.mixer.playStems(pb.currentTime, pb.playbackRate || 1.0);
          if (!playRes || !playRes.ok) {
            throw (playRes && playRes.error) || new Error('Stem playback failed.');
          }
          if (typeof this.mixer.startSyncLoop === 'function') {
            this.mixer.startSyncLoop(this.getPlaybackState);
          }
        }
      }

      if (this.api && typeof this.api.setActiveMode === 'function' && this.state.trackId) {
        Promise.resolve(this.api.setActiveMode({
          trackId: this.state.trackId,
          mode,
          gains: {
            vocals: this.state.vocalsPercent / 100,
            instrumental: this.state.instrumentalPercent / 100,
            vocalsMuted: this.state.vocalsMuted,
            instrumentalMuted: this.state.instrumentalMuted,
          },
        })).catch(() => {});
      }

      this._emit();
      return { ok: true, mode };
    } catch (err) {
      const hadActiveStemMode = this.state.activeMode !== 'original' || Boolean(this.mixer && this.mixer.mode !== 'original');
      if (this.mixer && typeof this.mixer.resetToOriginal === 'function') {
        this.mixer.resetToOriginal('stem_mode_failed', err);
      }
      if (!hadActiveStemMode) {
        this.state.activeMode = 'original';
        this.state.errorMessage = String(err && err.message ? err.message : err);
        this._emit();
      } else if (!this.mixer || typeof this.mixer.onFallback !== 'function') {
        this.setFallbackNotice('Reverted to Original playback', err);
      }
      return { ok: false, reason: 'stem_mode_failed', error: err, mode: 'original' };
    }
  }

  _applyCustomGainsToMixer() {
    if (this.mixer && typeof this.mixer.setCustomGains === 'function') {
      this.mixer.setCustomGains({
        vocals: this.state.vocalsPercent / 100,
        instrumental: this.state.instrumentalPercent / 100,
        vocalsMuted: this.state.vocalsMuted,
        instrumentalMuted: this.state.instrumentalMuted,
      });
    }
    if (this.api && typeof this.api.setActiveMode === 'function' && this.state.trackId && this.state.activeMode === 'custom') {
      Promise.resolve(this.api.setActiveMode({
        trackId: this.state.trackId,
        mode: 'custom',
        gains: {
          vocals: this.state.vocalsPercent / 100,
          instrumental: this.state.instrumentalPercent / 100,
          vocalsMuted: this.state.vocalsMuted,
          instrumentalMuted: this.state.instrumentalMuted,
        },
      })).catch(() => {});
    }
  }

  setCustomGain(stem, percent, { skipRender = false } = {}) {
    const val = clampPercent(percent, 100);
    if (stem === 'vocals') {
      this.state.vocalsPercent = val;
    } else if (stem === 'instrumental') {
      this.state.instrumentalPercent = val;
    } else {
      return;
    }
    this._applyCustomGainsToMixer();
    if (!skipRender) {
      this._emit();
    } else if (this.onStateChange) {
      this.onStateChange(this.getState());
    }
  }

  toggleCustomMute(stem) {
    if (stem === 'vocals') {
      this.state.vocalsMuted = !this.state.vocalsMuted;
    } else if (stem === 'instrumental') {
      this.state.instrumentalMuted = !this.state.instrumentalMuted;
    } else {
      return;
    }
    this._applyCustomGainsToMixer();
    this._emit();
  }

  async clearCache() {
    if (!this.api || typeof this.api.deleteCache !== 'function' || this.state.cacheBusy) {
      return { ok: false, reason: 'unavailable' };
    }
    this.state.cacheBusy = true;
    this._emit();
    try {
      const res = await this.api.deleteCache({ all: true });
      if (this.state.activeMode !== 'original' && this.mixer && !this.mixer.stemsReady) {
        this.state.activeMode = 'original';
      }
      await this.refreshCacheStats();
      if (this.state.trackId) {
        await this.refreshTrackStatus(this.state.trackId);
      }
      if (res && Number(res.skippedActiveCount) > 0) {
        this.state.fallbackNotice = `Cleared cache (${res.skippedActiveCount} active entry kept in use).`;
      }
      return { ok: true, result: res };
    } catch (err) {
      this.state.errorMessage = String(err && err.message ? err.message : err);
      return { ok: false, error: err };
    } finally {
      this.state.cacheBusy = false;
      this._emit();
    }
  }

  async submitImportModelForm() {
    if (!this.api || typeof this.api.importModel !== 'function') {
      this._importForm.error = 'Model import bridge is unavailable.';
      this._emit();
      return { ok: false, reason: 'api-unavailable' };
    }
    if (!this._importForm.acknowledgedLicense) {
      this._importForm.error = 'You must confirm legal rights to use this ONNX model.';
      this._emit();
      return { ok: false, reason: 'license-not-acknowledged' };
    }

    let spec;
    try {
      const nFft = parseStrictPositiveInt(this._importForm.nFft, 'nFft');
      if (nFft < 16 || nFft % 2 !== 0) {
        throw new Error('nFft must be an even integer >= 16.');
      }
      const hopLength = parseStrictPositiveInt(this._importForm.hopLength, 'hopLength');
      if (hopLength > nFft) {
        throw new Error('hopLength must be <= nFft.');
      }
      const maxBins = Math.floor(nFft / 2) + 1;
      const dimF = parseStrictPositiveInt(this._importForm.dimF, 'dimF');
      if (dimF > maxBins) {
        throw new Error(`dimF must be <= ${maxBins} (floor(nFft / 2) + 1).`);
      }
      const dimT = parseStrictPositiveInt(this._importForm.dimT, 'dimT');
      const sampleRate = parseStrictPositiveInt(this._importForm.sampleRate, 'sampleRate');
      if (sampleRate < 8000 || sampleRate > 192000) {
        throw new Error('sampleRate must be between 8000 and 192000.');
      }
      const compensate = parseStrictFinite(this._importForm.compensate, 'compensate');
      if (compensate <= 0 || compensate > 4) {
        throw new Error('compensate must be > 0 and <= 4.');
      }
      const overlap = parseStrictFinite(this._importForm.overlap, 'overlap');
      if (overlap < 0 || overlap >= 1) {
        throw new Error('overlap must be >= 0 and < 1.');
      }
      const inputName = String(this._importForm.inputName || '').trim();
      const outputName = String(this._importForm.outputName || '').trim();
      if (!inputName) throw new Error('inputName is required.');
      if (!outputName) throw new Error('outputName is required.');
      const primaryStem = this._importForm.primaryStem === 'instrumental' ? 'instrumental' : 'vocals';

      spec = {
        nFft,
        hopLength,
        dimF,
        dimT,
        sampleRate,
        compensate,
        overlap,
        inputName,
        outputName,
        primaryStem,
      };
    } catch (err) {
      this._importForm.error = String(err && err.message ? err.message : err);
      this._emit();
      return { ok: false, reason: 'invalid-spec', error: err };
    }

    this._importForm.submitting = true;
    this._importForm.error = null;
    this._importForm.notice = null;
    this._emit();

    try {
      const label = String(this._importForm.label || '').trim() || undefined;
      const res = await this.api.importModel({
        acknowledgedLicense: true,
        spec,
        label,
      });
      if (res && res.cancelled) {
        this._importForm.submitting = false;
        this._importForm.notice = 'Model import cancelled.';
        this._emit();
        return { ok: false, cancelled: true };
      }
      if (res && res.ok === false) {
        throw new Error(res.message || res.error || res.code || 'Model import failed.');
      }
      const importedId = (res && res.model && res.model.id) || (res && res.id) || null;
      this._importForm = createEmptyImportForm();
      this._importForm.notice = 'Local ONNX model imported and verified.';
      await this.refreshModels();
      if (importedId) {
        this.selectModel(importedId);
      }
      return { ok: true, result: res };
    } catch (err) {
      this._importForm.submitting = false;
      this._importForm.error = String(err && err.message ? err.message : err);
      this._emit();
      return { ok: false, error: err };
    }
  }

  mount(container) {
    this._container = container || null;
    if (this._container) {
      this.render();
    }
  }

  destroy() {
    if (this._unsubscribeProgress) {
      try { this._unsubscribeProgress(); } catch (_) {}
      this._unsubscribeProgress = null;
    }
    if (this.mixer && this._ownedModeChangeHandler && this.mixer.onModeChange === this._ownedModeChangeHandler) {
      this.mixer.onModeChange = null;
    }
    this._ownedModeChangeHandler = null;
    this._listeners.clear();
    this._container = null;
  }

  render() {
    if (!this._container) return;
    const s = this.getState();
    const isBlocked = !isVerifiedModelStatus(s.modelStatus);
    const isActive = s.status === SEPARATION_STATUS.QUEUED || s.status === SEPARATION_STATUS.PROCESSING;
    const isRetryable = s.status === SEPARATION_STATUS.FAILED || s.status === SEPARATION_STATUS.CANCELLED;
    const separateDisabledReason = this._getSeparateDisabledReason();
    const stemModeDisabledReason = this._getStemModeDisabledReason();
    const separateDisabled = Boolean(separateDisabledReason);
    const stemsLocked = !s.stemsAvailable;
    const activeModel = s.selectedModel;
    const providerLabel = formatProviderBadge(s.activeProvider);
    const runtimeText = s.runtimeAvailable === null
      ? 'Checking runtime...'
      : (s.runtimeAvailable
        ? `ONNX Runtime${s.runtimeVersion ? ` v${s.runtimeVersion}` : ''}`
        : `Runtime unavailable${s.runtimeError ? `: ${s.runtimeError}` : ''}`);
    const stageText = s.stageLabel || s.status;
    const chunkText = s.totalChunks > 0 ? ` (${s.completedChunks}/${s.totalChunks} chunks)` : '';
    const form = this._importForm;

    const badgeBorder = isBlocked ? 'rgba(248, 113, 113, 0.42)' : 'rgba(52, 211, 153, 0.45)';
    const badgeBg = isBlocked ? 'rgba(239, 68, 68, 0.14)' : 'rgba(16, 185, 129, 0.14)';
    const badgeColor = isBlocked ? '#fca5a5' : '#6ee7b7';

    const modelOptionsHtml = s.models.length > 0
      ? s.models.map((m) => {
          const selectedAttr = m.id === s.selectedModelId ? ' selected' : '';
          const label = `${m.name || m.id} [${m.status || 'UNKNOWN'}]`;
          return `<option value="${escapeHtml(m.id)}"${selectedAttr}>${escapeHtml(label)}</option>`;
        }).join('')
      : '<option value="">uvr-mdx-net-voc-ft [BLOCKED]</option>';

    const modeButtonsHtml = [
      { id: 'original', label: 'Original' },
      { id: 'vocals', label: 'Vocals' },
      { id: 'instrumental', label: 'Instrumental' },
      { id: 'custom', label: 'Custom' },
    ].map(({ id, label }) => {
      const isSelected = s.activeMode === id;
      const disabled = id !== 'original' && stemsLocked;
      const activeStyle = isSelected
        ? 'background:rgba(124,58,237,0.34); border-color:rgba(168,85,247,0.75); color:#f8f6ff;'
        : 'background:rgba(255,255,255,0.05); border-color:rgba(255,255,255,0.12); color:rgba(244,243,255,0.82);';
      const disStyle = disabled ? 'opacity:0.42; cursor:not-allowed;' : 'cursor:pointer;';
      const titleAttr = disabled && stemModeDisabledReason
        ? ` title="${escapeHtml(stemModeDisabledReason)}"`
        : '';
      return `<button type="button" data-stem-mode="${escapeHtml(id)}" aria-pressed="${isSelected ? 'true' : 'false'}"${disabled ? ' disabled' : ''}${titleAttr} style="width:100%; min-width:0; box-sizing:border-box; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:6px 8px; border-radius:999px; border:1px solid; font-size:11.5px; font-weight:600; transition:all 160ms ease; ${activeStyle} ${disStyle}">${escapeHtml(label)}</button>`;
    }).join('');

    const providerBadgesHtml = [];
    if (s.runtimeAvailable) {
      if (s.dmlSupported) {
        providerBadgesHtml.push('<span style="font-size:10px; padding:1px 6px; border-radius:999px; background:rgba(124,58,237,0.22); border:1px solid rgba(168,85,247,0.45); color:#ddd6fe;">DirectML</span>');
      }
      if (s.cpuSupported) {
        providerBadgesHtml.push('<span style="font-size:10px; padding:1px 6px; border-radius:999px; background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.16); color:rgba(244,243,255,0.82);">CPU</span>');
      }
    }

    const activeProviderBadgeHtml = providerLabel
      ? `<span class="eclipse-stem-provider-badge" style="font-size:10px; padding:1px 7px; border-radius:999px; background:rgba(56,189,248,0.14); border:1px solid rgba(56,189,248,0.4); color:#bae6fd;">${escapeHtml(providerLabel)}</span>`
      : '';

    this._container.innerHTML = `
      <div class="eclipse-stem-panel setting-item" style="box-sizing:border-box; min-width:0; backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px); background:rgba(18,16,28,0.72); border:1px solid rgba(255,255,255,0.1); border-radius:14px; padding:14px; color:#f4f3ff; margin-top:12px; display:flex; flex-direction:column; gap:10px;">
        <div class="eclipse-stem-header" style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <span style="font-weight:600; font-size:13px; letter-spacing:0.01em;">AI Vocal / Instrumental Separation</span>
          <div style="display:flex; align-items:center; gap:6px;">
            ${activeProviderBadgeHtml}
            <span class="eclipse-stem-model-badge" data-model-status="${escapeHtml(s.modelStatus)}" style="font-size:10.5px; font-weight:600; padding:2px 8px; border-radius:999px; border:1px solid ${badgeBorder}; background:${badgeBg}; color:${badgeColor};">
              ${escapeHtml(s.modelStatus)}
            </span>
          </div>
        </div>

        <div class="eclipse-stem-modes" role="group" aria-label="Stem playback mode" style="display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:6px;">
          ${modeButtonsHtml}
        </div>
        ${stemsLocked && stemModeDisabledReason ? `<div style="font-size:11px; color:rgba(244,243,255,0.58);">${escapeHtml(stemModeDisabledReason)}</div>` : ''}

        ${s.activeMode === 'custom' ? `
          <div class="eclipse-stem-custom-controls" style="background:rgba(255,255,255,0.035); border:1px solid rgba(255,255,255,0.08); border-radius:10px; padding:10px; display:flex; flex-direction:column; gap:8px;">
            <div style="display:flex; flex-direction:column; gap:4px;">
              <div style="display:flex; justify-content:space-between; align-items:center; font-size:11.5px;">
                <span>Vocals</span>
                <div style="display:flex; align-items:center; gap:6px;">
                  <span data-stem-val="vocals" style="font-variant-numeric:tabular-nums; opacity:0.86;">${escapeHtml(s.vocalsPercent)}%</span>
                  <button type="button" data-stem-mute="vocals" aria-pressed="${s.vocalsMuted ? 'true' : 'false'}" style="font-size:10.5px; padding:2px 8px; border-radius:999px; border:1px solid ${s.vocalsMuted ? 'rgba(248,113,113,0.55)' : 'rgba(255,255,255,0.16)'}; background:${s.vocalsMuted ? 'rgba(239,68,68,0.2)' : 'rgba(255,255,255,0.06)'}; color:${s.vocalsMuted ? '#fecaca' : '#f4f3ff'}; cursor:pointer;">${s.vocalsMuted ? 'Muted' : 'Mute'}</button>
                </div>
              </div>
              <input type="range" class="pill-range" data-stem-gain="vocals" min="0" max="150" step="1" value="${escapeHtml(s.vocalsPercent)}" aria-label="Vocals gain" />
            </div>
            <div style="display:flex; flex-direction:column; gap:4px;">
              <div style="display:flex; justify-content:space-between; align-items:center; font-size:11.5px;">
                <span>Instrumental</span>
                <div style="display:flex; align-items:center; gap:6px;">
                  <span data-stem-val="instrumental" style="font-variant-numeric:tabular-nums; opacity:0.86;">${escapeHtml(s.instrumentalPercent)}%</span>
                  <button type="button" data-stem-mute="instrumental" aria-pressed="${s.instrumentalMuted ? 'true' : 'false'}" style="font-size:10.5px; padding:2px 8px; border-radius:999px; border:1px solid ${s.instrumentalMuted ? 'rgba(248,113,113,0.55)' : 'rgba(255,255,255,0.16)'}; background:${s.instrumentalMuted ? 'rgba(239,68,68,0.2)' : 'rgba(255,255,255,0.06)'}; color:${s.instrumentalMuted ? '#fecaca' : '#f4f3ff'}; cursor:pointer;">${s.instrumentalMuted ? 'Muted' : 'Mute'}</button>
                </div>
              </div>
              <input type="range" class="pill-range" data-stem-gain="instrumental" min="0" max="150" step="1" value="${escapeHtml(s.instrumentalPercent)}" aria-label="Instrumental gain" />
            </div>
          </div>
        ` : ''}

        <div class="eclipse-stem-model-panel" style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:10px; padding:9px 10px; display:flex; flex-direction:column; gap:6px; font-size:11.5px;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <span style="opacity:0.75;">Model &amp; License</span>
            <select data-stem-action="select-model" aria-label="Separation model" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(12,10,20,0.85); color:#f4f3ff; border:1px solid rgba(255,255,255,0.14); border-radius:8px; padding:3px 7px; font-size:11px;">
              ${modelOptionsHtml}
            </select>
          </div>
          ${activeModel ? `<div style="font-size:11px; opacity:0.72;">ID: ${escapeHtml(activeModel.id)} &middot; License: ${escapeHtml(activeModel.license || 'NOT_VERIFIED')}</div>` : ''}
          ${isBlocked ? `<div class="eclipse-stem-blocked-note" style="font-size:11px; color:#fca5a5; line-height:1.4;">Default model unavailable: weight license is not verified. Original playback remains active.</div>` : ''}
          <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px; opacity:0.84;">
            <span>${escapeHtml(runtimeText)}</span>
            <div style="display:flex; gap:4px; align-items:center;">${providerBadgesHtml.join('')}</div>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:2px;">
            <button type="button" class="btn-outline-pill" data-action="toggle-import-form" style="font-size:11px; padding:4px 10px;">
              ${form.open ? 'Close Model Import' : 'Import Local Model (.onnx)'}
            </button>
          </div>
        </div>

        ${form.open ? `
          <form class="eclipse-stem-import-form" data-stem-import-form style="background:rgba(12,10,20,0.72); border:1px solid rgba(168,85,247,0.3); border-radius:10px; padding:10px; display:flex; flex-direction:column; gap:7px; font-size:11px;">
            <div style="font-weight:600; font-size:12px;">Import Local ONNX Model</div>
            <div style="opacity:0.72;">Confirm the exact model tensor and STFT geometry below. A native file dialog will open on submit.</div>
            <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">Label (optional)
              <input type="text" data-import-field="label" value="${escapeHtml(form.label)}" placeholder="Local vocal model" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
            </label>
            <div style="display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:6px;">
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">nFft (even, required)
                <input type="number" min="16" step="2" data-import-field="nFft" value="${escapeHtml(form.nFft)}" placeholder="e.g. 6144 or 7680" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">hopLength
                <input type="number" min="1" step="1" data-import-field="hopLength" value="${escapeHtml(form.hopLength)}" placeholder="e.g. 1024" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">dimF
                <input type="number" min="1" step="1" data-import-field="dimF" value="${escapeHtml(form.dimF)}" placeholder="e.g. 3072" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">dimT
                <input type="number" min="1" step="1" data-import-field="dimT" value="${escapeHtml(form.dimT)}" placeholder="e.g. 256" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">sampleRate
                <input type="number" min="8000" max="192000" step="1" data-import-field="sampleRate" value="${escapeHtml(form.sampleRate)}" placeholder="44100" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">compensate
                <input type="number" min="0.01" max="4" step="0.01" data-import-field="compensate" value="${escapeHtml(form.compensate)}" placeholder="e.g. 1.035" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">overlap (0..&lt;1)
                <input type="number" min="0" max="0.99" step="0.05" data-import-field="overlap" value="${escapeHtml(form.overlap)}" placeholder="0.25" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">primaryStem
                <select data-import-field="primaryStem" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(18,16,28,0.92); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;">
                  <option value="vocals"${form.primaryStem === 'vocals' ? ' selected' : ''}>vocals</option>
                  <option value="instrumental"${form.primaryStem === 'instrumental' ? ' selected' : ''}>instrumental</option>
                </select>
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">inputName
                <input type="text" data-import-field="inputName" value="${escapeHtml(form.inputName)}" placeholder="input" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
              <label style="display:flex; flex-direction:column; gap:2px; min-width:0;">outputName
                <input type="text" data-import-field="outputName" value="${escapeHtml(form.outputName)}" placeholder="output" style="width:100%; min-width:0; box-sizing:border-box; background:rgba(255,255,255,0.06); color:#fff; border:1px solid rgba(255,255,255,0.14); border-radius:6px; padding:4px 6px; font-size:11px;" />
              </label>
            </div>
            <label style="display:flex; align-items:flex-start; gap:7px; margin-top:2px; cursor:pointer; line-height:1.35;">
              <input type="checkbox" data-import-field="acknowledgedLicense"${form.acknowledgedLicense ? ' checked' : ''} />
              <span>I confirm I have the legal right to use this ONNX model</span>
            </label>
            ${form.error ? `<div style="color:#fca5a5; font-size:11px;">${escapeHtml(form.error)}</div>` : ''}
            <div style="display:flex; gap:8px; justify-content:flex-end;">
              <button type="button" class="btn-outline-pill" data-action="toggle-import-form" style="font-size:11px; padding:4px 10px;">Cancel</button>
              <button type="submit" class="btn-outline-pill" data-action="submit-import-model"${form.submitting || !form.acknowledgedLicense ? ' disabled' : ''} style="font-size:11px; padding:4px 12px; border-color:rgba(168,85,247,0.65);">${form.submitting ? 'Verifying...' : 'Choose .onnx File &amp; Import'}</button>
            </div>
          </form>
        ` : ''}
        ${!form.open && form.notice ? `<div style="font-size:11px; color:#6ee7b7;">${escapeHtml(form.notice)}</div>` : ''}

        <div class="eclipse-stem-status" style="font-size:11.5px; opacity:0.86; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <span>Stage: <strong>${escapeHtml(stageText)}</strong> (${escapeHtml(s.progress)}%)${escapeHtml(chunkText)}</span>
          <span>Cache: ${escapeHtml(s.cacheSizeFormatted)}${s.cacheEntryCount > 0 ? ` (${escapeHtml(s.cacheEntryCount)})` : ''}</span>
        </div>
        <div class="eclipse-stem-progress-track" style="height:6px; border-radius:999px; background:rgba(255,255,255,0.08); overflow:hidden;">
          <div class="eclipse-stem-progress-fill" style="height:100%; width:${escapeHtml(s.progress)}%; background:linear-gradient(90deg, #7c3aed, #a855f7); transition:width 180ms ease;"></div>
        </div>

        ${s.initError ? `<div class="eclipse-stem-error" style="font-size:11.5px; color:#fca5a5;">${escapeHtml(s.initError)}</div>` : ''}
        ${s.errorMessage ? `<div class="eclipse-stem-error" style="font-size:11.5px; color:#fca5a5;">${escapeHtml(s.errorMessage)}</div>` : ''}
        ${s.fallbackNotice ? `<div class="eclipse-stem-fallback" style="font-size:11px; color:#fde68a; background:rgba(251,191,36,0.08); border:1px solid rgba(251,191,36,0.28); border-radius:8px; padding:5px 8px;">${escapeHtml(s.fallbackNotice)}</div>` : ''}

        <div class="eclipse-stem-actions" style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
          ${!isActive && !isRetryable ? `<button type="button" class="btn-outline-pill" data-action="start"${separateDisabled ? ' disabled' : ''}${separateDisabledReason ? ` title="${escapeHtml(separateDisabledReason)}"` : ''} style="font-size:11.5px; padding:5px 12px;">Separate Track</button>` : ''}
          ${isActive ? '<button type="button" class="btn-outline-pill" data-action="cancel" style="font-size:11.5px; padding:5px 12px;">Cancel</button>' : ''}
          ${isRetryable ? `<button type="button" class="btn-outline-pill" data-action="retry"${separateDisabled ? ' disabled' : ''}${separateDisabledReason ? ` title="${escapeHtml(separateDisabledReason)}"` : ''} style="font-size:11.5px; padding:5px 12px;">Retry</button>` : ''}
          <button type="button" class="btn-outline-pill" data-action="clear-cache"${s.cacheBusy || (s.cacheSizeBytes <= 0 && s.cacheEntryCount <= 0) ? ' disabled' : ''} style="margin-left:auto; font-size:11px; padding:5px 10px;">${s.cacheBusy ? 'Clearing...' : 'Clear Cache'}</button>
        </div>
      </div>
    `;

    const startBtn = this._container.querySelector('[data-action="start"]');
    if (startBtn) startBtn.onclick = () => this.start(this.state.trackId);

    const cancelBtn = this._container.querySelector('[data-action="cancel"]');
    if (cancelBtn) cancelBtn.onclick = () => this.cancel();

    const retryBtn = this._container.querySelector('[data-action="retry"]');
    if (retryBtn) retryBtn.onclick = () => this.retry();

    const clearCacheBtn = this._container.querySelector('[data-action="clear-cache"]');
    if (clearCacheBtn) clearCacheBtn.onclick = () => this.clearCache();

    const modelSelect = this._container.querySelector('[data-stem-action="select-model"]');
    if (modelSelect) {
      modelSelect.onchange = (e) => this.selectModel(e.target.value);
    }

    this._container.querySelectorAll('[data-stem-mode]').forEach((btn) => {
      btn.onclick = () => {
        const mode = btn.getAttribute('data-stem-mode');
        if (mode) this.setMode(mode);
      };
    });

    this._container.querySelectorAll('[data-stem-gain]').forEach((input) => {
      input.oninput = (e) => {
        const stem = input.getAttribute('data-stem-gain');
        const nextVal = clampPercent(e.target.value, 100);
        const valEl = this._container.querySelector(`[data-stem-val="${stem}"]`);
        if (valEl) valEl.textContent = `${nextVal}%`;
        this.setCustomGain(stem, nextVal, { skipRender: true });
      };
    });

    this._container.querySelectorAll('[data-stem-mute]').forEach((btn) => {
      btn.onclick = () => {
        const stem = btn.getAttribute('data-stem-mute');
        if (stem) this.toggleCustomMute(stem);
      };
    });

    this._container.querySelectorAll('[data-action="toggle-import-form"]').forEach((btn) => {
      btn.onclick = () => {
        this._importForm.open = !this._importForm.open;
        this._importForm.error = null;
        this._emit();
      };
    });

    const importFormEl = this._container.querySelector('[data-stem-import-form]');
    if (importFormEl) {
      importFormEl.querySelectorAll('[data-import-field]').forEach((fieldEl) => {
        const key = fieldEl.getAttribute('data-import-field');
        const isCheckbox = fieldEl.type === 'checkbox';
        const handler = (e) => {
          if (isCheckbox) {
            this._importForm[key] = Boolean(e.target.checked);
            const submitBtn = importFormEl.querySelector('[data-action="submit-import-model"]');
            if (submitBtn) submitBtn.disabled = this._importForm.submitting || !this._importForm.acknowledgedLicense;
          } else {
            this._importForm[key] = e.target.value;
          }
          this._importForm.error = null;
        };
        fieldEl.oninput = handler;
        fieldEl.onchange = handler;
      });
      importFormEl.onsubmit = (e) => {
        e.preventDefault();
        this.submitImportModelForm();
      };
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    StemUIController,
    SEPARATION_STATUS,
    MODEL_STATUS,
    STAGE_LABELS,
    formatBytes,
    escapeHtml,
  };
}
if (typeof globalThis !== 'undefined') {
  globalThis.EclipseStemUI = {
    StemUIController,
    SEPARATION_STATUS,
    MODEL_STATUS,
    STAGE_LABELS,
    formatBytes,
    escapeHtml,
  };
}
