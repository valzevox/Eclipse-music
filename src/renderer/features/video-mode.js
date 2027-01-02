// JavaScript / video-mode.js / Browser & Node / Unified Persistent MV Surface & Controls
// Part of Eclipse Music Player — MIT License

(function () {
  const VALID_SURFACES = new Set(['now-playing', 'video-page', 'fullscreen', 'mini-player']);

  class UnifiedVideoMode {
    constructor(options = {}) {
      this.document = options.document || (typeof document !== 'undefined' ? document : null);
      this.syncController = options.syncController || null;
      this.surface = 'now-playing';
      this.containers = new Map();
      this.videoElement = options.videoElement || null;
      this.loading = false;
      this.buffering = false;
      this.fallbackActive = false;
      this.quality = options.quality || '720p';
      this.availableQualities = Array.isArray(options.availableQualities)
        ? options.availableQualities
        : ['1080p', '720p', '480p', '360p'];
      this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
      this.onFallback = typeof options.onFallback === 'function' ? options.onFallback : null;
    }

    getPersistentVideoElement() {
      if (this.videoElement) return this.videoElement;
      if (!this.document || typeof this.document.createElement !== 'function') return null;
      const el = this.document.createElement('video');
      el.className = 'eclipse-unified-mv-video';
      el.muted = true;
      el.playsInline = true;
      el.preload = 'auto';
      this.videoElement = el;
      return el;
    }

    registerContainer(surface, containerEl) {
      if (!VALID_SURFACES.has(surface) || !containerEl) return false;
      this.containers.set(surface, containerEl);
      if (this.surface === surface) {
        this._mountToContainer(containerEl);
      }
      return true;
    }

    _mountToContainer(containerEl) {
      const video = this.getPersistentVideoElement();
      if (!video || !containerEl || typeof containerEl.appendChild !== 'function') return false;
      // Reparent the same <video> node without resetting src or currentTime
      if (video.parentNode !== containerEl) {
        containerEl.appendChild(video);
      }
      return true;
    }

    switchSurface(surface) {
      if (!VALID_SURFACES.has(surface)) return false;
      this.surface = surface;
      const target = this.containers.get(surface);
      if (target) {
        this._mountToContainer(target);
      }
      this._emitState();
      return true;
    }

    setLoading(loading) {
      this.loading = Boolean(loading);
      this._emitState();
    }

    setBuffering(buffering) {
      this.buffering = Boolean(buffering);
      this._emitState();
    }

    setQuality(quality) {
      if (!quality) return Promise.resolve();
      this.quality = quality;
      this._emitState();
      if (this.syncController && typeof this.syncController.setQuality === 'function') {
        return this.syncController.setQuality(quality);
      }
      return Promise.resolve();
    }

    adjustOffsetMs(deltaMs) {
      const current = Number(this.syncController?.offsetMs || 0);
      const next = current + (Number.isFinite(deltaMs) ? deltaMs : 0);
      if (this.syncController && typeof this.syncController.setOffsetMs === 'function') {
        this.syncController.setOffsetMs(next);
      }
      this._emitState();
      return next;
    }

    triggerFallback(reason = 'error') {
      this.fallbackActive = true;
      this.loading = false;
      this.buffering = false;
      if (this.syncController && typeof this.syncController.switchToSong === 'function') {
        this.syncController.switchToSong({ keepPreferred: true });
      }
      if (this.onFallback) {
        this.onFallback({ reason, surface: this.surface });
      }
      this._emitState();
    }

    clearFallback() {
      this.fallbackActive = false;
      this._emitState();
    }

    getState() {
      return {
        surface: this.surface,
        loading: this.loading,
        buffering: this.buffering,
        fallbackActive: this.fallbackActive,
        quality: this.quality,
        availableQualities: [...this.availableQualities],
        offsetMs: Number(this.syncController?.offsetMs || 0)
      };
    }

    _emitState() {
      if (this.onStateChange) {
        this.onStateChange(this.getState());
      }
    }
  }

  if (typeof module !== 'undefined') {
    module.exports = UnifiedVideoMode;
  } else {
    window.UnifiedVideoMode = UnifiedVideoMode;
  }
})();
