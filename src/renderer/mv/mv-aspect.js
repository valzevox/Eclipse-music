/**
 * MvAspectController - Aspect ratio modes (Original, Zoom to Fill, Ultrawide 21:9 Auto Crop).
 * Samples DirectVideoEngine frames on a tiny downscaled canvas (1-2 Hz) when visible & playing.
 * Never runs on audio thread or karaoke animation loop; falls back to Original on CORS/dark scenes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MvAspectController = factory().MvAspectController;
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const VALID_MODES = new Set(['original', 'fill', 'auto']);
  const SAMPLE_WIDTH = 96;
  const SAMPLE_HEIGHT = 54;
  const SAMPLE_INTERVAL_MS = 650;
  const BLACK_LUMA_THRESHOLD = 18;
  const DARK_SCENE_CENTER_LUMA = 22;
  const MAX_CROP_SCALE = 1.42;
  const MIN_CROP_DELTA = 0.04;
  const CONFIRM_FRAMES = 2;

  function analyzeFrameData(data, width, height) {
    if (!data || width <= 0 || height <= 0) {
      return { valid: false, scale: 1 };
    }

    const rowIsBlack = (y) => {
      let darkCount = 0;
      const rowOffset = y * width * 4;
      for (let x = 0; x < width; x++) {
        const i = rowOffset + x * 4;
        const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        if (luma <= BLACK_LUMA_THRESHOLD) darkCount++;
      }
      return darkCount / width >= 0.94;
    };

    let topBars = 0;
    while (topBars < Math.floor(height * 0.25) && rowIsBlack(topBars)) {
      topBars++;
    }

    let bottomBars = 0;
    while (bottomBars < Math.floor(height * 0.25) && rowIsBlack(height - 1 - bottomBars)) {
      bottomBars++;
    }

    // Center region luma check to avoid false-positive crop on dark scenes
    const yStart = Math.floor(height * 0.3);
    const yEnd = Math.floor(height * 0.7);
    let centerLumaSum = 0;
    let centerPixels = 0;
    for (let y = yStart; y < yEnd; y++) {
      const rowOffset = y * width * 4;
      for (let x = 0; x < width; x++) {
        const i = rowOffset + x * 4;
        centerLumaSum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        centerPixels++;
      }
    }
    const centerAvgLuma = centerPixels > 0 ? centerLumaSum / centerPixels : 0;
    if (centerAvgLuma < DARK_SCENE_CENTER_LUMA) {
      return { valid: false, reason: 'dark_scene', scale: 1 };
    }

    const totalBarRows = topBars + bottomBars;
    if (totalBarRows < Math.floor(height * 0.1)) {
      return { valid: true, scale: 1 };
    }

    const activeHeight = Math.max(1, height - totalBarRows);
    const rawScale = height / activeHeight;
    const clampedScale = Math.min(MAX_CROP_SCALE, Math.max(1, Number(rawScale.toFixed(3))));
    return { valid: true, scale: clampedScale };
  }

  class MvAspectController {
    constructor(options = {}) {
      this._mode = VALID_MODES.has(options.initialMode) ? options.initialMode : 'original';
      this._onPersist = typeof options.onPersist === 'function' ? options.onPersist : null;
      this._isVisible = typeof options.isVisible === 'function' ? options.isVisible : () => true;
      this._createCanvas = typeof options.createCanvas === 'function'
        ? options.createCanvas
        : () => (typeof document !== 'undefined' ? document.createElement('canvas') : null);
      this._videoEl = null;
      this._timer = null;
      this._canvas = null;
      this._ctx = null;
      this._currentScale = 1;
      this._pendingScale = null;
      this._pendingCount = 0;
      this._tainted = false;
    }

    getMode() {
      return this._mode;
    }

    getCurrentScale() {
      return this._currentScale;
    }

    setMode(mode) {
      const next = VALID_MODES.has(mode) ? mode : 'original';
      this._mode = next;
      this._pendingScale = null;
      this._pendingCount = 0;
      if (next !== 'auto') {
        this._currentScale = 1;
        this._stopSampler();
      } else if (this._videoEl && !this._tainted) {
        this._startSampler();
      }
      if (this._onPersist) {
        try { this._onPersist(next); } catch (_) {}
      }
      this.apply();
    }

    attachVideo(videoEl) {
      this._videoEl = videoEl || null;
      this._tainted = false;
      this._currentScale = 1;
      this._pendingScale = null;
      this._pendingCount = 0;
      this.apply();
      if (this._mode === 'auto' && this._videoEl) {
        this._startSampler();
      } else {
        this._stopSampler();
      }
    }

    apply() {
      const v = this._videoEl;
      if (!v || !v.style) return;
      if (this._mode === 'fill') {
        v.style.objectFit = 'cover';
        v.style.transform = 'scale(1)';
        v.style.transformOrigin = 'center center';
      } else if (this._mode === 'auto') {
        v.style.objectFit = 'contain';
        v.style.transform = `scale(${this._currentScale})`;
        v.style.transformOrigin = 'center center';
      } else {
        v.style.objectFit = 'contain';
        v.style.transform = 'scale(1)';
        v.style.transformOrigin = 'center center';
      }
    }

    _ensureCanvas() {
      if (this._canvas && this._ctx) return true;
      const canvas = this._createCanvas();
      if (!canvas) return false;
      canvas.width = SAMPLE_WIDTH;
      canvas.height = SAMPLE_HEIGHT;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return false;
      this._canvas = canvas;
      this._ctx = ctx;
      return true;
    }

    sampleFrame() {
      if (this._mode !== 'auto' || this._tainted || !this._videoEl) return false;
      const v = this._videoEl;
      if (!this._isVisible()) return false;
      if (v.paused || v.ended || (v.readyState !== undefined && v.readyState < 2)) return false;
      if (!v.videoWidth || !v.videoHeight) return false;
      if (!this._ensureCanvas()) return false;

      try {
        this._ctx.drawImage(v, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
        const img = this._ctx.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
        const result = analyzeFrameData(img.data, SAMPLE_WIDTH, SAMPLE_HEIGHT);
        if (!result.valid) {
          return false;
        }
        const targetScale = result.scale;
        if (Math.abs(targetScale - this._currentScale) < MIN_CROP_DELTA) {
          this._pendingScale = null;
          this._pendingCount = 0;
          return true;
        }
        if (this._pendingScale !== null && Math.abs(targetScale - this._pendingScale) < MIN_CROP_DELTA) {
          this._pendingCount++;
        } else {
          this._pendingScale = targetScale;
          this._pendingCount = 1;
        }
        if (this._pendingCount >= CONFIRM_FRAMES) {
          this._currentScale = targetScale;
          this._pendingScale = null;
          this._pendingCount = 0;
          this.apply();
        }
        return true;
      } catch (err) {
        const isSecurityError = Boolean(err && (err.name === 'SecurityError' || err.code === 18));
        if (isSecurityError) {
          // SecurityError (CORS-tainted canvas) -> disable Auto Crop for this video element and fallback Original
          this._tainted = true;
          this._currentScale = 1;
          this._pendingScale = null;
          this._pendingCount = 0;
          this._stopSampler();
          this.apply();
          return false;
        }
        // Transient canvas/decode error -> skip current sample safely and allow next retry
        return false;
      }
    }

    _startSampler() {
      this._stopSampler();
      this._timer = setInterval(() => this.sampleFrame(), SAMPLE_INTERVAL_MS);
    }

    _stopSampler() {
      if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
      }
    }

    detach() {
      this._stopSampler();
      if (this._videoEl && this._videoEl.style) {
        this._videoEl.style.objectFit = 'contain';
        this._videoEl.style.transform = 'scale(1)';
      }
      this._videoEl = null;
      this._currentScale = 1;
      this._pendingScale = null;
      this._pendingCount = 0;
    }

    dispose() {
      this.detach();
      this._canvas = null;
      this._ctx = null;
    }
  }

  return {
    MvAspectController,
    analyzeFrameData,
    MAX_CROP_SCALE
  };
}));
