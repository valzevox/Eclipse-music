// src/renderer/modules/stem-ui.js
// Glassmorphism UI controller for Vocal Separation status, model verification, progress, cancel/retry, and cache size.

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
});

const VALID_TRANSITIONS = Object.freeze({
  [SEPARATION_STATUS.IDLE]: new Set([SEPARATION_STATUS.QUEUED]),
  [SEPARATION_STATUS.QUEUED]: new Set([
    SEPARATION_STATUS.PROCESSING,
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

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(num) / Math.log(1024)));
  const val = num / Math.pow(1024, idx);
  return `${idx === 0 ? val : val.toFixed(1)} ${units[idx]}`;
}

class StemUIController {
  /**
   * @param {Object} [options]
   * @param {Function} [options.onStart] Callback({ trackId })
   * @param {Function} [options.onCancel] Callback()
   * @param {Function} [options.onRetry] Callback({ trackId })
   * @param {Function} [options.onStateChange] Callback(state)
   */
  constructor(options = {}) {
    this.onStart = typeof options.onStart === 'function' ? options.onStart : null;
    this.onCancel = typeof options.onCancel === 'function' ? options.onCancel : null;
    this.onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;

    this.state = {
      status: SEPARATION_STATUS.IDLE,
      modelStatus: MODEL_STATUS.BLOCKED,
      progress: 0,
      cacheSizeBytes: 0,
      trackId: null,
      errorMessage: null,
    };

    this._listeners = new Set();
    this._container = null;
  }

  getState() {
    return {
      ...this.state,
      cacheSizeFormatted: formatBytes(this.state.cacheSizeBytes),
      canSeparate: this.state.modelStatus === MODEL_STATUS.VERIFIED,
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
    if (status !== MODEL_STATUS.BLOCKED && status !== MODEL_STATUS.VERIFIED) {
      throw new Error(`Invalid model status: ${status}`);
    }
    this.state.modelStatus = status;
    this._emit();
    return this.getState();
  }

  setCacheSize(bytes) {
    const num = Number(bytes);
    this.state.cacheSizeBytes = Number.isFinite(num) && num >= 0 ? num : 0;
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
    if (patch.errorMessage !== undefined) this.state.errorMessage = patch.errorMessage;
    if (patch.progress !== undefined) {
      const p = Number(patch.progress);
      this.state.progress = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0;
    } else if (nextStatus === SEPARATION_STATUS.COMPLETED) {
      this.state.progress = 100;
    } else if (nextStatus === SEPARATION_STATUS.IDLE || nextStatus === SEPARATION_STATUS.QUEUED) {
      this.state.progress = 0;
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

  start(trackId = null) {
    if (this.state.modelStatus !== MODEL_STATUS.VERIFIED) {
      return { ok: false, reason: 'model-blocked', state: this.getState() };
    }
    this.transition(SEPARATION_STATUS.QUEUED, { trackId, progress: 0 });
    if (this.onStart) this.onStart({ trackId: this.state.trackId });
    return { ok: true, state: this.getState() };
  }

  cancel() {
    if (
      this.state.status !== SEPARATION_STATUS.QUEUED &&
      this.state.status !== SEPARATION_STATUS.PROCESSING
    ) {
      return { ok: false, reason: 'not-cancellable', state: this.getState() };
    }
    this.transition(SEPARATION_STATUS.CANCELLED);
    if (this.onCancel) this.onCancel();
    return { ok: true, state: this.getState() };
  }

  retry() {
    if (
      this.state.status !== SEPARATION_STATUS.FAILED &&
      this.state.status !== SEPARATION_STATUS.CANCELLED
    ) {
      return { ok: false, reason: 'not-retryable', state: this.getState() };
    }
    if (this.state.modelStatus !== MODEL_STATUS.VERIFIED) {
      return { ok: false, reason: 'model-blocked', state: this.getState() };
    }
    this.transition(SEPARATION_STATUS.QUEUED, { progress: 0 });
    if (this.onRetry) this.onRetry({ trackId: this.state.trackId });
    return { ok: true, state: this.getState() };
  }

  mount(container) {
    this._container = container || null;
    if (this._container) {
      this.render();
    }
  }

  render() {
    if (!this._container) return;
    const s = this.getState();
    const isBlocked = s.modelStatus === MODEL_STATUS.BLOCKED;
    const isActive = s.status === SEPARATION_STATUS.QUEUED || s.status === SEPARATION_STATUS.PROCESSING;
    const isRetryable = s.status === SEPARATION_STATUS.FAILED || s.status === SEPARATION_STATUS.CANCELLED;

    this._container.innerHTML = `
      <div class="eclipse-stem-panel" style="backdrop-filter: blur(20px); background: rgba(18, 16, 28, 0.72); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 14px; padding: 14px; color: #f4f3ff;">
        <div class="eclipse-stem-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
          <span style="font-weight:600;">Vocal Separation</span>
          <span class="eclipse-stem-model-badge" data-model-status="${s.modelStatus}" style="font-size:11px; padding:2px 8px; border-radius:999px; border:1px solid rgba(255,255,255,0.14);">
            Model: ${s.modelStatus}
          </span>
        </div>
        <div class="eclipse-stem-status" style="font-size:12px; opacity:0.86; margin-bottom:8px;">
          Status: <strong>${s.status}</strong> (${s.progress}%) &middot; Cache: ${s.cacheSizeFormatted}
        </div>
        <div class="eclipse-stem-progress-track" style="height:6px; border-radius:999px; background:rgba(255,255,255,0.08); overflow:hidden; margin-bottom:10px;">
          <div class="eclipse-stem-progress-fill" style="height:100%; width:${s.progress}%; background:linear-gradient(90deg, #7c3aed, #a855f7);"></div>
        </div>
        ${s.errorMessage ? `<div class="eclipse-stem-error" style="font-size:12px; color:#fca5a5; margin-bottom:8px;">${s.errorMessage}</div>` : ''}
        <div class="eclipse-stem-actions" style="display:flex; gap:8px;">
          ${isActive ? '<button type="button" data-action="cancel">Cancel</button>' : ''}
          ${isRetryable ? `<button type="button" data-action="retry" ${isBlocked ? 'disabled' : ''}>Retry</button>` : ''}
        </div>
      </div>
    `;

    const cancelBtn = this._container.querySelector('[data-action="cancel"]');
    if (cancelBtn) cancelBtn.onclick = () => this.cancel();

    const retryBtn = this._container.querySelector('[data-action="retry"]');
    if (retryBtn) retryBtn.onclick = () => this.retry();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    StemUIController,
    SEPARATION_STATUS,
    MODEL_STATUS,
    formatBytes,
  };
}
if (typeof globalThis !== 'undefined') {
  globalThis.EclipseStemUI = {
    StemUIController,
    SEPARATION_STATUS,
    MODEL_STATUS,
    formatBytes,
  };
}
