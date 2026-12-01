/**
 * StoryboardPreviewController - Hover thumbnail + timestamp preview for seekbars.
 * Uses Audio Master Clock time converted via MvSyncController.getVideoTimeForSongTime().
 * Never mutates nativeAudio.currentTime or triggers seek.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.StoryboardPreviewController = factory().StoryboardPreviewController;
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const MAX_SHEET_CACHE = 8;
  const HOVER_THROTTLE_MS = 24;

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const mm = hrs > 0 ? String(mins).padStart(2, '0') : String(mins);
    const ss = String(secs).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function resolveFrameFromSpec(parsedSpec, timeSec, durationSec = 0) {
    if (!parsedSpec || !Array.isArray(parsedSpec.levels) || parsedSpec.levels.length === 0) {
      return null;
    }
    const level = parsedSpec.levels[parsedSpec.levels.length - 1];
    const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
    const clampedSec = dur > 0
      ? Math.max(0, Math.min(dur, Number(timeSec) || 0))
      : Math.max(0, Number(timeSec) || 0);

    const intervalSec = level.intervalMs > 0
      ? level.intervalMs / 1000
      : (dur > 0 && level.count > 1 ? dur / level.count : 2);

    let frameIndex = intervalSec > 0 ? Math.floor(clampedSec / intervalSec) : 0;
    frameIndex = Math.max(0, Math.min(level.count - 1, frameIndex));

    const perSheet = level.cols * level.rows;
    const sheetIndex = Math.floor(frameIndex / perSheet);
    const indexInSheet = frameIndex % perSheet;
    const row = Math.floor(indexInSheet / level.cols);
    const col = indexInSheet % level.cols;

    let sheetUrl = String(parsedSpec.baseUrl || '')
      .replace('$L', String(level.levelIndex))
      .replace('$N', level.name)
      .replace('$M', String(sheetIndex));

    if (level.sigh) {
      sheetUrl += (sheetUrl.includes('?') ? '&' : '?') + 'sigh=' + encodeURIComponent(level.sigh);
    }

    return {
      sheetUrl,
      sheetIndex,
      frameIndex,
      row,
      col,
      width: level.width,
      height: level.height,
      cols: level.cols,
      rows: level.rows,
      x: col * level.width,
      y: row * level.height,
      timeSec: clampedSec
    };
  }

  class StoryboardPreviewController {
    constructor(options = {}) {
      this._getDurationSec = options.getDurationSec || (() => 0);
      this._getVideoTimeForSongTime = options.getVideoTimeForSongTime || ((s) => Math.max(0, Number(s) || 0));
      this._isMvActive = options.isMvActive || (() => false);
      this._fetchStoryboard = typeof options.fetchStoryboard === 'function' ? options.fetchStoryboard : null;
      this._spec = null;
      this._videoId = null;
      this._sheetCache = new Map();
      this._bindings = [];
      this._tooltipEl = null;
      this._thumbEl = null;
      this._timeEl = null;
      this._lastHoverAt = 0;
      this._pendingRaf = 0;
      this._requestGen = 0;
      this._pendingVideoId = null;
      this._pendingSyncGen = null;
      this._pendingPromise = null;
    }

    invalidate() {
      this._requestGen++;
      this._pendingVideoId = null;
      this._pendingSyncGen = null;
      this._pendingPromise = null;
      this.clear();
    }

    async refreshForVideo(videoId, { syncController = null, expectedGen = null } = {}) {
      const vid = videoId ? String(videoId).trim() : null;
      const reqGen = ++this._requestGen;
      if (!vid) {
        this._pendingVideoId = null;
        this._pendingSyncGen = null;
        this._pendingPromise = null;
        this.clear();
        return null;
      }

      this._pendingVideoId = vid;
      this._pendingSyncGen = expectedGen;

      if (!this._fetchStoryboard) {
        return null;
      }

      const task = (async () => {
        try {
          const spec = await this._fetchStoryboard(vid);
          if (reqGen !== this._requestGen) return null;
          if (syncController) {
            if (expectedGen !== null && syncController.generation !== expectedGen) return null;
            if (syncController.preferredMode !== 'video') return null;
            if (syncController.currentVideoId !== vid) return null;
          }
          if (spec) {
            this.setStoryboard(spec, vid);
            return spec;
          }
          this.clear();
          return null;
        } catch (_) {
          if (reqGen === this._requestGen) this.clear();
          return null;
        }
      })();

      this._pendingPromise = task;
      return task;
    }

    handleSyncState(st, syncController = null) {
      if (!st || st.preferredMode !== 'video' || !st.videoId) {
        this.invalidate();
        return null;
      }
      if (this._pendingVideoId === st.videoId && this._pendingSyncGen === st.generation) {
        return this._pendingPromise;
      }
      return this.refreshForVideo(st.videoId, {
        syncController,
        expectedGen: st.generation
      });
    }

    setStoryboard(spec, videoId) {
      const nextVid = videoId || null;
      if (this._videoId !== nextVid) {
        this._sheetCache.clear();
      }
      this._spec = spec || null;
      this._videoId = nextVid;
      if (!this._spec) {
        this.hide();
      }
    }

    clear() {
      this._spec = null;
      this._videoId = null;
      this._sheetCache.clear();
      this.hide();
    }

    _ensureTooltip() {
      if (this._tooltipEl || typeof document === 'undefined') return this._tooltipEl;
      const el = document.createElement('div');
      el.className = 'mv-storyboard-tooltip';
      el.style.cssText = [
        'position:fixed',
        'z-index:99999',
        'pointer-events:none',
        'display:none',
        'flex-direction:column',
        'align-items:center',
        'gap:4px',
        'padding:4px',
        'border-radius:8px',
        'background:rgba(12,12,18,0.92)',
        'border:1px solid rgba(255,255,255,0.14)',
        'box-shadow:0 8px 24px rgba(0,0,0,0.55)',
        'backdrop-filter:blur(12px)',
        'transform:translate(-50%,-100%)'
      ].join(';');

      const thumb = document.createElement('div');
      thumb.className = 'mv-storyboard-thumb';
      thumb.style.cssText = 'border-radius:4px;background-repeat:no-repeat;background-color:#0b0b10;overflow:hidden;';

      const time = document.createElement('div');
      time.className = 'mv-storyboard-time';
      time.style.cssText = 'font-size:11px;font-weight:600;color:#fff;font-variant-numeric:tabular-nums;line-height:1.2;';

      el.appendChild(thumb);
      el.appendChild(time);
      document.body.appendChild(el);
      this._tooltipEl = el;
      this._thumbEl = thumb;
      this._timeEl = time;
      return el;
    }

    _touchSheet(url) {
      if (!url) return;
      if (this._sheetCache.has(url)) {
        const img = this._sheetCache.get(url);
        this._sheetCache.delete(url);
        this._sheetCache.set(url, img);
        return img;
      }
      if (this._sheetCache.size >= MAX_SHEET_CACHE) {
        const oldest = this._sheetCache.keys().next().value;
        if (oldest !== undefined) this._sheetCache.delete(oldest);
      }
      let img = null;
      if (typeof Image === 'function') {
        img = new Image();
        img.decoding = 'async';
        img.src = url;
      }
      this._sheetCache.set(url, img);
      return img;
    }

    resolveFrameAtSongTime(songSec) {
      if (!this._spec || !this._isMvActive()) return null;
      const durationSec = Number(this._getDurationSec()) || 0;
      const videoSec = this._getVideoTimeForSongTime(songSec);
      return resolveFrameFromSpec(this._spec, videoSec, durationSec);
    }

    showAtPointer(clientX, targetEl, songSec) {
      const frame = this.resolveFrameAtSongTime(songSec);
      if (!frame || !targetEl) {
        this.hide();
        return null;
      }
      const tooltip = this._ensureTooltip();
      if (!tooltip) return frame;

      this._touchSheet(frame.sheetUrl);

      const scale = frame.width > 0 ? Math.min(1, 160 / frame.width) : 1;
      const dispW = Math.round(frame.width * scale);
      const dispH = Math.round(frame.height * scale);
      const bgW = Math.round(frame.width * frame.cols * scale);
      const bgH = Math.round(frame.height * frame.rows * scale);
      const bgX = -Math.round(frame.x * scale);
      const bgY = -Math.round(frame.y * scale);

      this._thumbEl.style.width = `${dispW}px`;
      this._thumbEl.style.height = `${dispH}px`;
      this._thumbEl.style.backgroundImage = `url("${frame.sheetUrl}")`;
      this._thumbEl.style.backgroundSize = `${bgW}px ${bgH}px`;
      this._thumbEl.style.backgroundPosition = `${bgX}px ${bgY}px`;
      this._timeEl.textContent = formatTime(songSec);

      const rect = targetEl.getBoundingClientRect();
      const clampedX = Math.max(rect.left + dispW / 2 + 8, Math.min(rect.right - dispW / 2 - 8, clientX));
      tooltip.style.left = `${Math.round(clampedX)}px`;
      tooltip.style.top = `${Math.round(rect.top - 10)}px`;
      tooltip.style.display = 'flex';
      return frame;
    }

    hide() {
      if (this._tooltipEl) {
        this._tooltipEl.style.display = 'none';
      }
    }

    attachToSeekbar(el) {
      if (!el || typeof el.addEventListener !== 'function') return;
      const onMove = (e) => {
        if (!this._spec || !this._isMvActive()) {
          this.hide();
          return;
        }
        const now = Date.now();
        if (now - this._lastHoverAt < HOVER_THROTTLE_MS) return;
        this._lastHoverAt = now;

        const rect = el.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const durationSec = Number(this._getDurationSec()) || 0;
        if (durationSec <= 0) return;
        this.showAtPointer(e.clientX, el, ratio * durationSec);
      };
      const onLeave = () => this.hide();

      el.addEventListener('pointermove', onMove, { passive: true });
      el.addEventListener('pointerleave', onLeave, { passive: true });
      this._bindings.push({ el, onMove, onLeave });
    }

    dispose() {
      for (const b of this._bindings) {
        b.el.removeEventListener('pointermove', b.onMove);
        b.el.removeEventListener('pointerleave', b.onLeave);
      }
      this._bindings = [];
      this.clear();
      if (this._tooltipEl && this._tooltipEl.parentNode) {
        this._tooltipEl.parentNode.removeChild(this._tooltipEl);
      }
      this._tooltipEl = null;
    }
  }

  return {
    StoryboardPreviewController,
    resolveFrameFromSpec,
    formatTime
  };
}));
