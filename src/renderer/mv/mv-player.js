// JavaScript / mv-player.js / Browser & Electron / Direct Video & IFrame MV Player Engine
// Part of Eclipse Music Player — MIT License

(function () {
  const ALLOWED_YT_ORIGINS = new Set([
    'https://www.youtube.com',
    'https://www.youtube-nocookie.com'
  ]);

  function tr(str) {
    if (typeof window !== 'undefined' && typeof window.t === 'function') {
      return window.t(str);
    }
    return str;
  }

  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const VALID_QUALITIES = ['auto', '1080p', '720p', '480p', '360p'];

  function isValidVideoId(videoId) {
    return typeof videoId === 'string' && VIDEO_ID_RE.test(videoId);
  }

  function normalizeQuality(quality) {
    const q = String(quality || '720p').toLowerCase();
    return VALID_QUALITIES.includes(q) ? q : '720p';
  }

  function getSafePageOrigin() {
    if (typeof window !== 'undefined' && window.location && /^https?:\/\//i.test(window.location.origin)) {
      return window.location.origin;
    }
    return null;
  }

  class DirectVideoEngine {
    constructor(options = {}) {
      this.wrapper = options.wrapper || null;
      this.apiBase = options.apiBase || '';
      this.apiToken = options.apiToken || '';
      this.quality = normalizeQuality(options.quality || '720p');
      this.fetchImpl = typeof options.fetch === 'function'
        ? options.fetch
        : (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
      this.getTargetTime = typeof options.getTargetTime === 'function' ? options.getTargetTime : null;
      this.onVideoElement = typeof options.onVideoElement === 'function' ? options.onVideoElement : null;

      this.video = null;
      this._preloadVideo = null;
      this._preloadCleanup = null;
      this.state = 'IDLE'; // 'IDLE' | 'LOADING' | 'READY' | 'BUFFERING' | 'PLAYING' | 'PAUSED' | 'ENDED' | 'ERROR'
      this.position = 0;
      this.muted = true;
      this.playbackRate = 1;
      this.currentVideoId = null;
      this.availableQualities = [...VALID_QUALITIES];

      this._ready = false;
      this._disposed = false;
      this._loadGen = 0;
      this._listeners = new Map();
      this._videoUnsubs = [];
      this._preloadAbort = null;
      this._loadAbort = null;
      this._watchdogTimer = null;
      this._watchdogVideo = null;
      this._rvfcId = null;
      this._lastFrameCount = 0;
      this._lastFrameProgressMs = 0;
      this._watchdogGraceUntilMs = 0;
      this._stallRecoveryAttempted = false;
      this._isRecovering = false;
      this._recoveryGen = 0;
      this._recoveryTimeoutTimer = null;
    }

    on(event, handler) {
      if (typeof handler !== 'function') return () => {};
      if (!this._listeners.has(event)) this._listeners.set(event, new Set());
      const set = this._listeners.get(event);
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    }

    _emit(event, payload) {
      const set = this._listeners.get(event);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try { fn(payload); } catch (_) {}
      }
    }

    isReady() {
      return this._ready && !this._disposed;
    }

    _clearVideoListeners() {
      for (const unsub of this._videoUnsubs) {
        try { unsub(); } catch (_) {}
      }
      this._videoUnsubs = [];
    }

    _cleanupPreload() {
      if (this._preloadAbort) {
        try { this._preloadAbort.abort(); } catch (_) {}
        this._preloadAbort = null;
      this._loadAbort = null;
      }
      if (this._preloadCleanup) {
        try { this._preloadCleanup(); } catch (_) {}
        this._preloadCleanup = null;
      }
      if (this._preloadVideo) {
        try { this._preloadVideo.pause?.(); } catch (_) {}
        try {
          this._preloadVideo.removeAttribute?.('src');
          this._preloadVideo.src = '';
          this._preloadVideo.load?.();
        } catch (_) {}
        if (this._preloadVideo.parentNode) {
          try { this._preloadVideo.parentNode.removeChild(this._preloadVideo); } catch (_) {}
        }
        this._preloadVideo = null;
      }
    }

    _stopWatchdog() {
      if (this._watchdogTimer) {
        clearInterval(this._watchdogTimer);
        this._watchdogTimer = null;
      }
      if (this._rvfcId !== null && this._watchdogVideo && typeof this._watchdogVideo.cancelVideoFrameCallback === 'function') {
        try { this._watchdogVideo.cancelVideoFrameCallback(this._rvfcId); } catch (_) {}
      }
      this._rvfcId = null;
      this._watchdogVideo = null;
    }

    _clearRecoveryTimeout() {
      if (this._recoveryTimeoutTimer) {
        clearTimeout(this._recoveryTimeoutTimer);
        this._recoveryTimeoutTimer = null;
      }
    }

    _startWatchdog(video, { isRecovery = false, recoveryToken = null } = {}) {
      this._stopWatchdog();
      if (!video || this._disposed) return;
      this._watchdogVideo = video;
      const now = Date.now();
      this._watchdogGraceUntilMs = Math.max(this._watchdogGraceUntilMs, now + 3500);
      this._lastFrameProgressMs = now;
      this._lastFrameCount = typeof video.getVideoPlaybackQuality === 'function'
        ? (video.getVideoPlaybackQuality()?.totalVideoFrames || 0)
        : 0;

      let recoveryUnlocked = !isRecovery;
      let hasReceivedFrame = false;
      let hasPlayingEvent = false;

      const tryUnlockRecovery = () => {
        if (recoveryUnlocked || !this._isRecovering) return;
        if (recoveryToken !== null && recoveryToken !== this._recoveryGen) return;
        if (hasPlayingEvent && hasReceivedFrame) {
          recoveryUnlocked = true;
          this._clearRecoveryTimeout();
          this._isRecovering = false;
          this._emit('recoveryState', false);
        }
      };

      if (isRecovery && typeof video.addEventListener === 'function') {
        const onRecoveryPlaying = () => {
          if (this._disposed || this._watchdogVideo !== video) return;
          hasPlayingEvent = true;
          tryUnlockRecovery();
        };
        video.addEventListener('playing', onRecoveryPlaying, { once: true });
        this._videoUnsubs.push(() => {
          try { video.removeEventListener('playing', onRecoveryPlaying); } catch (_) {}
        });
      }

      if (isRecovery) {
        this._clearRecoveryTimeout();
        this._recoveryTimeoutTimer = setTimeout(() => {
          if (this._disposed || (recoveryToken !== null && recoveryToken !== this._recoveryGen)) return;
          if (this._isRecovering) {
            this._isRecovering = false;
            this._emit('recoveryState', false);
            if (this._stallRecoveryAttempted) {
              this._stopWatchdog();
              this.state = 'ERROR';
              this._emit('error', 'DECODER_STALL_RECOVERY_FAILED');
            }
          }
        }, 8000);
        if (this._recoveryTimeoutTimer && typeof this._recoveryTimeoutTimer.unref === 'function') {
          this._recoveryTimeoutTimer.unref();
        }
      }

      const onFrameProgress = () => {
        hasReceivedFrame = true;
        this._lastFrameProgressMs = Date.now();
        tryUnlockRecovery();
      };

      if (typeof video.requestVideoFrameCallback === 'function') {
        const onFrame = () => {
          if (this._disposed || this._watchdogVideo !== video) return;
          onFrameProgress();
          this._rvfcId = video.requestVideoFrameCallback(onFrame);
        };
        this._rvfcId = video.requestVideoFrameCallback(onFrame);
      }

      this._watchdogTimer = setInterval(() => {
        if (this._disposed || this._watchdogVideo !== video || this.video !== video) {
          this._stopWatchdog();
          return;
        }
        const t = Date.now();
        if (this._isRecovering) {
          if (typeof video.getVideoPlaybackQuality === 'function') {
            const curFrames = video.getVideoPlaybackQuality()?.totalVideoFrames || 0;
            if (curFrames > this._lastFrameCount) {
              this._lastFrameCount = curFrames;
              onFrameProgress();
            }
          }
          this._lastFrameProgressMs = t;
          return;
        }
        if (
          t < this._watchdogGraceUntilMs ||
          this.state !== 'PLAYING' ||
          video.paused ||
          video.seeking ||
          (typeof video.readyState === 'number' && video.readyState < 2)
        ) {
          this._lastFrameProgressMs = t;
          return;
        }
        if (typeof video.getVideoPlaybackQuality === 'function') {
          const curFrames = video.getVideoPlaybackQuality()?.totalVideoFrames || 0;
          if (curFrames > this._lastFrameCount) {
            this._lastFrameCount = curFrames;
            onFrameProgress();
            return;
          }
        }
        if (t - this._lastFrameProgressMs >= 4500) {
          this._handleDecoderStall(video);
        }
      }, 1000);
      if (this._watchdogTimer && typeof this._watchdogTimer.unref === 'function') {
        this._watchdogTimer.unref();
      }
    }

    async _handleDecoderStall(video) {
      if (this._disposed || this._isRecovering || this.video !== video) return;
      if (this._stallRecoveryAttempted) {
        this._stopWatchdog();
        this.state = 'ERROR';
        this._emit('error', 'DECODER_STALL_RECOVERY_FAILED');
        return;
      }
      this._stallRecoveryAttempted = true;
      this._isRecovering = true;
      const currentRecoveryToken = ++this._recoveryGen;
      this._emit('recoveryState', true);
      const gen = this._loadGen;
      const targetSec = this.getTargetTime ? this.getTargetTime() : this.getPosition();
      try {
        const info = await this._fetchStreamInfo(this.currentVideoId, this.quality, { forceRefresh: true });
        if (this._disposed || gen !== this._loadGen || currentRecoveryToken !== this._recoveryGen) {
          if (currentRecoveryToken === this._recoveryGen) {
            this._clearRecoveryTimeout();
            this._isRecovering = false;
            this._emit('recoveryState', false);
          }
          return;
        }
        this._applySourceAndSeek(video, info.fullUrl, targetSec, true, { isRecovery: true, recoveryToken: currentRecoveryToken });
        this._watchdogGraceUntilMs = Date.now() + 3500;
        this._lastFrameProgressMs = Date.now();
      } catch (err) {
        if (this._disposed || gen !== this._loadGen || currentRecoveryToken !== this._recoveryGen) return;
        this._stopWatchdog();
        this._clearRecoveryTimeout();
        this._isRecovering = false;
        this._emit('recoveryState', false);
        this.state = 'ERROR';
        this._emit('error', err?.message || 'DECODER_STALL_RECOVERY_FAILED');
      }
    }

    _destroyCurrentPlayer() {
      this._stopWatchdog();
      if (this._loadAbort) {
        try { this._loadAbort.abort(); } catch (_) {}
        this._loadAbort = null;
      }
      this._cleanupPreload();
      this._clearVideoListeners();
      this._ready = false;
      if (this.video) {
        try { this.video.pause?.(); } catch (_) {}
        try {
          this.video.removeAttribute?.('src');
          this.video.src = '';
          this.video.load?.();
        } catch (_) {}
        if (this.video.parentNode) {
          try { this.video.parentNode.removeChild(this.video); } catch (_) {}
        }
        this.video = null;
        this.onVideoElement?.(null);
      }
      this.state = 'IDLE';
    }

    _bindVideoEvents(video) {
      const bind = (ev, fn) => {
        if (typeof video.addEventListener !== 'function') return;
        video.addEventListener(ev, fn);
        this._videoUnsubs.push(() => {
          try { video.removeEventListener(ev, fn); } catch (_) {}
        });
      };

      const markReady = () => {
        if (this._disposed) return;
        if (!this._ready) {
          this._ready = true;
          if (this.state === 'LOADING') this.state = 'READY';
          this._emit('ready');
        }
      };

      bind('loadedmetadata', markReady);
      bind('canplay', markReady);
      bind('playing', () => {
        if (this._disposed) return;
        this.state = 'PLAYING';
        this._emit('stateChange', 'PLAYING');
      });
      bind('pause', () => {
        if (this._disposed || video.ended) return;
        this.state = 'PAUSED';
        this._emit('stateChange', 'PAUSED');
      });
      bind('waiting', () => {
        if (this._disposed) return;
        this.state = 'BUFFERING';
        this._emit('stateChange', 'BUFFERING');
      });
      bind('ended', () => {
        if (this._disposed) return;
        this.state = 'ENDED';
        this._emit('stateChange', 'ENDED');
        this._emit('ended');
      });
      bind('timeupdate', () => {
        if (this._disposed) return;
        this.position = Number(video.currentTime) || 0;
        this._emit('timeupdate', this.position);
      });
      bind('error', () => {
        if (this._disposed) return;
        this.state = 'ERROR';
        this._emit('error', video.error?.code || 'VIDEO_ERROR');
      });
    }

    _ensureVideoElement() {
      if (this.video) return this.video;
      if (typeof document === 'undefined') return null;

      const aspectBox = this.wrapper
        ? (this.wrapper.querySelector?.('.mv-player-aspect') || this.wrapper)
        : null;

      const video = document.createElement('video');
      video.id = 'mv-direct-video';
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.controls = false;
      if (video.style) {
        video.style.cssText = 'width:100%;height:100%;object-fit:contain;border-radius:12px;background:#000;display:block;';
      }

      this._bindVideoEvents(video);

      if (aspectBox && typeof aspectBox.appendChild === 'function') {
        aspectBox.appendChild(video);
      }
      this.video = video;
      this.onVideoElement?.(video);
      return video;
    }

    async _fetchStreamInfo(videoId, quality, opts = {}) {
      if (typeof this.fetchImpl !== 'function') {
        throw new Error('FETCH_UNAVAILABLE');
      }
      const q = normalizeQuality(quality || this.quality);
      let url = `${this.apiBase}/api/ytm/mv-stream?videoId=${encodeURIComponent(videoId)}&quality=${encodeURIComponent(q)}`;
      if (opts && opts.forceRefresh) url += '&forceRefresh=1';
      const headers = this.apiToken ? { 'X-Eclipse-Token': this.apiToken } : {};
      const ctrl = new AbortController();
      const callerSignal = opts && opts.signal;
      const onCallerAbort = () => ctrl.abort(callerSignal.reason);
      if (callerSignal) {
        if (callerSignal.aborted) {
          ctrl.abort(callerSignal.reason);
        } else {
          callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }
      const timeoutId = setTimeout(() => ctrl.abort(new Error('MV_STREAM_TIMEOUT')), 8500);
      try {
        const resp = await this.fetchImpl(url, { headers, signal: ctrl.signal });
        if (!resp || !resp.ok) {
          throw new Error(`MV_STREAM_HTTP_${resp?.status || 0}`);
        }
        const data = await resp.json();
        if (!data || !data.streamUrl) {
          throw new Error('MV_STREAM_MISSING_URL');
        }
        const fullUrl = (this.apiBase && data.streamUrl.startsWith('/'))
          ? `${this.apiBase}${data.streamUrl}`
          : data.streamUrl;
        return { ...data, fullUrl };
      } finally {
        clearTimeout(timeoutId);
        if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }

    _applySourceAndSeek(video, fullUrl, targetSec, shouldPlay, opts = {}) {
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.controls = false;
      video.playbackRate = this.playbackRate;

      const seekAndPlay = () => {
        if (this._disposed) return;
        try {
          if (Number.isFinite(targetSec) && targetSec >= 0) {
            video.currentTime = targetSec;
          }
        } catch (_) {}
        if (shouldPlay) {
          this.play();
        }
      };

      if (typeof video.addEventListener === 'function') {
        const onMeta = () => {
          video.removeEventListener('loadedmetadata', onMeta);
          seekAndPlay();
        };
        video.addEventListener('loadedmetadata', onMeta);
      }

      this._startWatchdog(video, opts);
      video.src = fullUrl;
      if (typeof video.load === 'function') {
        video.load();
      }
      if (video.readyState >= 1) {
        if (!this._ready) {
          this._ready = true;
          if (this.state === 'LOADING') this.state = 'READY';
          this._emit('ready');
        }
        seekAndPlay();
      }
    }

    async load(source, startSec = 0) {
      if (this._disposed || !source) return;
      if (!isValidVideoId(source.videoId)) {
        this.state = 'ERROR';
        this._emit('error', 2);
        return;
      }

      const gen = ++this._loadGen;
      this._stallRecoveryAttempted = false;
      this._recoveryGen++;
      this._clearRecoveryTimeout();
      if (this._isRecovering) {
        this._isRecovering = false;
        this._emit('recoveryState', false);
      }
      this._destroyCurrentPlayer();
      this.currentVideoId = source.videoId;
      if (source.quality) {
        this.quality = normalizeQuality(source.quality);
      }
      this.state = 'LOADING';
      this.position = Math.max(0, Number(startSec) || 0);

      const targetQuality = this.quality;
      const shouldProgressive = source.progressive !== false &&
        (targetQuality === '720p' || targetQuality === '1080p' || targetQuality === 'auto');
      const initialQuality = shouldProgressive ? '360p' : targetQuality;
      const loadAbort = typeof AbortController === 'function' ? new AbortController() : null;
      this._loadAbort = loadAbort;
      const loadOpts = loadAbort ? { signal: loadAbort.signal } : {};

      let info;
      try {
        info = await this._fetchStreamInfo(source.videoId, initialQuality, loadOpts);
      } catch (err) {
        if (this._disposed || gen !== this._loadGen) return;
        if (shouldProgressive) {
          try {
            info = await this._fetchStreamInfo(source.videoId, targetQuality, loadOpts);
          } catch (err2) {
            if (this._disposed || gen !== this._loadGen) return;
            this.state = 'ERROR';
            this._emit('error', err2?.message || 'STREAM_RESOLVE_FAILED');
            return;
          }
        } else {
          this.state = 'ERROR';
          this._emit('error', err?.message || 'STREAM_RESOLVE_FAILED');
          return;
        }
      } finally {
        if (this._loadAbort === loadAbort) this._loadAbort = null;
      }

      if (this._disposed || gen !== this._loadGen) return;

      if (Array.isArray(info.availableQualities) && info.availableQualities.length) {
        this.availableQualities = info.availableQualities;
      }

      const video = this._ensureVideoElement();
      if (video) {
        this._applySourceAndSeek(video, info.fullUrl, this.position, false);
      } else {
        // Headless/Node environment without DOM
        this._ready = true;
        this.state = 'READY';
        this._emit('ready');
      }

      this._emit('qualities', {
        availableQualities: this.availableQualities,
        quality: targetQuality,
        qualityLabel: info.qualityLabel || initialQuality
      });

      if (shouldProgressive && gen === this._loadGen && !this._disposed) {
        this._preloadAndUpgrade(source.videoId, targetQuality, gen, info.fullUrl);
      }
    }

    async _preloadAndUpgrade(videoId, targetQuality, gen, currentUrl) {
      this._preloadAbort = typeof AbortController === 'function' ? new AbortController() : null;
      let info;
      try {
        info = await this._fetchStreamInfo(videoId, targetQuality, this._preloadAbort ? { signal: this._preloadAbort.signal } : {});
      } catch (_) {
        return;
      }
      if (this._disposed || gen !== this._loadGen) return;

      if (Array.isArray(info.availableQualities) && info.availableQualities.length) {
        this.availableQualities = info.availableQualities;
      }

      if (!info.fullUrl || info.fullUrl === currentUrl) {
        this._emit('qualities', {
          availableQualities: this.availableQualities,
          quality: targetQuality,
          qualityLabel: info.qualityLabel || targetQuality
        });
        return;
      }

      if (typeof document === 'undefined') return;

      const bgVideo = document.createElement('video');
      bgVideo.muted = true;
      bgVideo.defaultMuted = true;
      bgVideo.playsInline = true;
      bgVideo.preload = 'auto';
      bgVideo.controls = false;
      bgVideo.playbackRate = this.playbackRate;
      if (bgVideo.style) {
        bgVideo.style.cssText = 'display:none;';
      }

      let settled = false;
      const cleanupListeners = () => {
        if (typeof bgVideo.removeEventListener === 'function') {
          bgVideo.removeEventListener('canplay', onCanPlay);
          bgVideo.removeEventListener('error', onError);
        }
      };

      const onError = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (this._preloadVideo === bgVideo) {
          this._cleanupPreload();
        }
      };

      const onCanPlay = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (this._disposed || gen !== this._loadGen) {
          try {
            bgVideo.removeAttribute?.('src');
            bgVideo.src = '';
            bgVideo.load?.();
          } catch (_) {}
          if (this._preloadVideo === bgVideo) {
            this._preloadVideo = null;
            this._preloadCleanup = null;
          }
          return;
        }

        const oldVideo = this.video;
        const wasPlaying = this.state === 'PLAYING' || Boolean(oldVideo && !oldVideo.paused);
        const swapSec = this.getTargetTime ? this.getTargetTime() : this.getPosition();

        this._clearVideoListeners();
        this._preloadVideo = null;
        this._preloadCleanup = null;

        bgVideo.id = 'mv-direct-video';
        bgVideo.muted = true;
        bgVideo.defaultMuted = true;
        bgVideo.playsInline = true;
        bgVideo.controls = false;
        bgVideo.playbackRate = this.playbackRate;
        if (bgVideo.style) {
          bgVideo.style.cssText = 'width:100%;height:100%;object-fit:contain;border-radius:12px;background:#000;display:block;';
        }
        try {
          if (Number.isFinite(swapSec) && swapSec >= 0) {
            bgVideo.currentTime = swapSec;
          }
        } catch (_) {}

        const parent = oldVideo?.parentNode || (this.wrapper ? (this.wrapper.querySelector?.('.mv-player-aspect') || this.wrapper) : null);
        if (parent && typeof parent.appendChild === 'function') {
          parent.appendChild(bgVideo);
        }
        if (oldVideo) {
          try { oldVideo.pause?.(); } catch (_) {}
          try {
            oldVideo.removeAttribute?.('src');
            oldVideo.src = '';
            oldVideo.load?.();
          } catch (_) {}
          if (oldVideo.parentNode) {
            try { oldVideo.parentNode.removeChild(oldVideo); } catch (_) {}
          }
        }

        this.video = bgVideo;
        this.onVideoElement?.(bgVideo);
        this._ready = true;
        this._bindVideoEvents(bgVideo);
        this._startWatchdog(bgVideo);
        if (wasPlaying) {
          this.play();
        }

        this._emit('qualities', {
          availableQualities: this.availableQualities,
          quality: targetQuality,
          qualityLabel: info.qualityLabel || targetQuality
        });
        this._emit('qualityUpgraded', {
          quality: targetQuality,
          qualityLabel: info.qualityLabel || targetQuality
        });
      };

      this._preloadVideo = bgVideo;
      this._preloadCleanup = cleanupListeners;

      if (typeof bgVideo.addEventListener === 'function') {
        bgVideo.addEventListener('canplay', onCanPlay);
        bgVideo.addEventListener('error', onError);
      }

      const upgradeUrl = info.fullUrl.includes('?') ? `${info.fullUrl}&upgrade=1` : `${info.fullUrl}?upgrade=1`;
      bgVideo.src = upgradeUrl;
      if (typeof bgVideo.load === 'function') {
        bgVideo.load();
      }
      if (bgVideo.readyState >= 3) {
        onCanPlay();
      }
    }

    async setQuality(quality, seekSec = null) {
      const nextQ = normalizeQuality(quality);
      this.quality = nextQ;
      if (this._disposed || !this.currentVideoId) return;

      const gen = ++this._loadGen;
      this._stallRecoveryAttempted = false;
      this._recoveryGen++;
      this._clearRecoveryTimeout();
      if (this._isRecovering) {
        this._isRecovering = false;
        this._emit('recoveryState', false);
      }
      this._cleanupPreload();
      const wasPlaying = this.state === 'PLAYING' || Boolean(this.video && !this.video.paused);
      const targetSec = Number.isFinite(seekSec)
        ? Math.max(0, seekSec)
        : this.getPosition();

      let info;
      try {
        info = await this._fetchStreamInfo(this.currentVideoId, nextQ);
      } catch (err) {
        if (this._disposed || gen !== this._loadGen) return;
        this.state = 'ERROR';
        this._emit('error', err?.message || 'QUALITY_SWITCH_FAILED');
        return;
      }

      if (this._disposed || gen !== this._loadGen) return;

      if (Array.isArray(info.availableQualities) && info.availableQualities.length) {
        this.availableQualities = info.availableQualities;
      }

      const video = this._ensureVideoElement();
      if (video) {
        this._ready = false;
        this.state = 'LOADING';
        this._applySourceAndSeek(video, info.fullUrl, targetSec, wasPlaying);
      } else {
        this.position = targetSec;
      }

      this._emit('qualities', {
        availableQualities: this.availableQualities,
        quality: this.quality,
        qualityLabel: info.qualityLabel || this.quality
      });
    }

    play() {
      if (this._disposed) return;
      if (this.video) {
        this.video.muted = true;
        try {
          const p = this.video.play?.();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) {}
      } else {
        this.state = 'PLAYING';
        this._emit('stateChange', 'PLAYING');
      }
    }

    pause() {
      if (this._disposed) return;
      if (this.video) {
        try { this.video.pause?.(); } catch (_) {}
      } else if (this.state === 'PLAYING' || this.state === 'BUFFERING') {
        this.state = 'PAUSED';
        this._emit('stateChange', 'PAUSED');
      }
    }

    seek(sec) {
      const target = Math.max(0, Number(sec) || 0);
      this.position = target;
      this._watchdogGraceUntilMs = Math.max(this._watchdogGraceUntilMs, Date.now() + 3000);
      if (this.video) {
        try { this.video.currentTime = target; } catch (_) {}
      }
    }

    setPlaybackRate(rate) {
      const clamped = Math.max(0.25, Math.min(4, Number(rate) || 1));
      this.playbackRate = clamped;
      if (this.video) {
        try { this.video.playbackRate = clamped; } catch (_) {}
      }
    }

    getPlaybackRate() {
      return this.video ? (Number(this.video.playbackRate) || this.playbackRate) : this.playbackRate;
    }

    setVolume(_vol) {
      // Master audio is driven by nativeAudio; video stays muted.
    }

    setMuted(_muted) {
      this.muted = true;
      if (this.video) {
        this.video.muted = true;
      }
    }

    getPosition() {
      return this.video ? (Number(this.video.currentTime) || 0) : this.position;
    }

    getState() {
      return this.state;
    }

    destroy() {
      this.dispose();
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      this._loadGen++;
      this._stallRecoveryAttempted = false;
      this._recoveryGen++;
      this._clearRecoveryTimeout();
      if (this._isRecovering) {
        this._isRecovering = false;
        this._emit('recoveryState', false);
      }
      this._destroyCurrentPlayer();
      this._listeners.clear();
      this.state = 'IDLE';
    }
  }

  let _ytApiPromise = null;
  function loadYouTubeIframeApi() {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return Promise.resolve(null);
    }
    if (window.YT && typeof window.YT.Player === 'function') {
      return Promise.resolve(window.YT);
    }
    if (_ytApiPromise) return _ytApiPromise;

    _ytApiPromise = new Promise((resolve) => {
      const prevReady = window.onYouTubeIframeAPIReady;
      let settled = false;
      const finish = (yt) => {
        if (settled) return;
        settled = true;
        resolve(yt || null);
      };

      const timer = setTimeout(() => finish(null), 4000);

      window.onYouTubeIframeAPIReady = () => {
        clearTimeout(timer);
        if (typeof prevReady === 'function') {
          try { prevReady(); } catch (_) {}
        }
        finish(window.YT && typeof window.YT.Player === 'function' ? window.YT : null);
      };

      if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        tag.async = true;
        tag.onerror = () => {
          clearTimeout(timer);
          finish(null);
        };
        const firstScript = document.getElementsByTagName('script')[0];
        if (firstScript && firstScript.parentNode) {
          firstScript.parentNode.insertBefore(tag, firstScript);
        } else if (document.head) {
          document.head.appendChild(tag);
        }
      }
    });

    return _ytApiPromise;
  }

  class IFrameEngine {
    constructor(options = {}) {
      this.wrapper = options.wrapper || null;
      this.iframe = null;
      this.ytPlayer = null;
      this.state = 'IDLE';
      this.position = 0;
      this.volume = 1.0;
      this.muted = false;
      this._ready = false;
      this._listeners = new Map();
      this._disposed = false;
      this._widgetId = 1;
      this._loadGen = 0;
      this._receivedDelivery = false;
      this._handshakeTimer = null;
      this._pollTimer = null;
      this._ytApiLoader = typeof options.ytApiLoader === 'function' ? options.ytApiLoader : loadYouTubeIframeApi;
      this._onWindowMessage = this._handleWindowMessage.bind(this);

      if (typeof window !== 'undefined') {
        window.addEventListener('message', this._onWindowMessage);
      }
    }

    on(event, handler) {
      if (typeof handler !== 'function') return () => {};
      if (!this._listeners.has(event)) this._listeners.set(event, new Set());
      const set = this._listeners.get(event);
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    }

    _emit(event, payload) {
      const set = this._listeners.get(event);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try { fn(payload); } catch (_) {}
      }
    }

    isReady() {
      return this._ready && !this._disposed;
    }

    _clearTimers() {
      if (this._handshakeTimer) {
        clearInterval(this._handshakeTimer);
        this._handshakeTimer = null;
      }
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
    }

    _destroyCurrentPlayer() {
      this._clearTimers();
      this._ready = false;
      if (this.ytPlayer) {
        try {
          if (typeof this.ytPlayer.destroy === 'function') {
            this.ytPlayer.destroy();
          }
        } catch (_) {}
        this.ytPlayer = null;
      }
      if (this.iframe && this.iframe.parentNode) {
        try { this.iframe.parentNode.removeChild(this.iframe); } catch (_) {}
      }
      this.iframe = null;
    }

    _startPositionPolling(gen) {
      if (this._pollTimer) clearInterval(this._pollTimer);
      this._pollTimer = setInterval(() => {
        if (this._disposed || gen !== this._loadGen || !this.ytPlayer) {
          clearInterval(this._pollTimer);
          this._pollTimer = null;
          return;
        }
        if (this.state === 'PLAYING' && typeof this.ytPlayer.getCurrentTime === 'function') {
          try {
            const t = this.ytPlayer.getCurrentTime();
            if (typeof t === 'number' && Number.isFinite(t)) {
              this.position = t;
              this._emit('timeupdate', this.position);
            }
          } catch (_) {}
        }
      }, 250);
    }

    _applyPlayerState(rawState) {
      if (rawState === 1 && this.state !== 'PLAYING') {
        this.state = 'PLAYING';
        this._emit('stateChange', 'PLAYING');
      } else if (rawState === 2 && this.state !== 'PAUSED') {
        this.state = 'PAUSED';
        this._emit('stateChange', 'PAUSED');
      } else if (rawState === 3 && this.state !== 'BUFFERING') {
        this.state = 'BUFFERING';
        this._emit('stateChange', 'BUFFERING');
      } else if (rawState === 5 && this.state !== 'CUED') {
        this.state = 'CUED';
        this._emit('stateChange', 'CUED');
      } else if (rawState === 0 && this.state !== 'ENDED') {
        this.state = 'ENDED';
        this._emit('stateChange', 'ENDED');
        this._emit('ended');
      }
    }

    _postCommand(func, args = '') {
      if (this._disposed) return;
      if (this.ytPlayer) {
        try {
          if (func === 'playVideo' && typeof this.ytPlayer.playVideo === 'function') {
            this.ytPlayer.playVideo();
            return;
          }
          if (func === 'pauseVideo' && typeof this.ytPlayer.pauseVideo === 'function') {
            this.ytPlayer.pauseVideo();
            return;
          }
          if (func === 'seekTo' && typeof this.ytPlayer.seekTo === 'function') {
            const sec = Array.isArray(args) ? args[0] : args;
            const allowSeekAhead = Array.isArray(args) && args.length > 1 ? Boolean(args[1]) : true;
            this.ytPlayer.seekTo(sec, allowSeekAhead);
            return;
          }
          if (func === 'setVolume' && typeof this.ytPlayer.setVolume === 'function') {
            const vol = Array.isArray(args) ? args[0] : args;
            this.ytPlayer.setVolume(vol);
            return;
          }
          if (func === 'mute' && typeof this.ytPlayer.mute === 'function') {
            this.ytPlayer.mute();
            return;
          }
          if (func === 'unMute' && typeof this.ytPlayer.unMute === 'function') {
            this.ytPlayer.unMute();
            return;
          }
        } catch (_) {}
      }
      if (!this.iframe || !this.iframe.contentWindow) return;
      try {
        this.iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
      } catch (_) {}
    }

    _handleWindowMessage(event) {
      if (this._disposed || !this.iframe) return;
      if (!ALLOWED_YT_ORIGINS.has(event.origin)) return;
      if (event.source !== this.iframe.contentWindow) return;
      if (!event.data) return;

      let msg = null;
      if (typeof event.data === 'string') {
        try { msg = JSON.parse(event.data); } catch (_) {}
      } else if (typeof event.data === 'object') {
        msg = event.data;
      }
      if (!msg) return;
      this._receivedDelivery = true;
      if (this._handshakeTimer) {
        clearInterval(this._handshakeTimer);
        this._handshakeTimer = null;
      }

      if (msg.event === 'onReady') {
        if (!this._ready) {
          this._ready = true;
          if (this.state === 'LOADING') this.state = 'READY';
          this._emit('ready');
        }
      }

      if ((msg.event === 'infoDelivery' || msg.event === 'initialDelivery') && msg.info) {
        if (!this._ready) {
          this._ready = true;
          if (this.state === 'LOADING') this.state = 'READY';
          this._emit('ready');
        }
        if (typeof msg.info.currentTime === 'number') {
          this.position = msg.info.currentTime;
          this._emit('timeupdate', this.position);
        }
        if (typeof msg.info.playerState === 'number') {
          this._applyPlayerState(msg.info.playerState);
        }
      }

      if (msg.event === 'onStateChange') {
        this._applyPlayerState(msg.info);
      }

      if (msg.event === 'onError') {
        this.state = 'ERROR';
        this._emit('error', msg.info);
      }

      if (msg.event === 'onAutoplayBlocked') {
        this._emit('autoplayBlocked', msg.info);
      }
    }

    _sendListeningHandshake() {
      if (this._disposed || !this.iframe || !this.iframe.contentWindow) return;
      try {
        this.iframe.contentWindow.postMessage(
          JSON.stringify({ event: 'listening', id: this._widgetId, channel: 'widget' }),
          '*'
        );
      } catch (_) {}
    }

    async load(source, startSec = 0) {
      if (this._disposed || !source || source.type !== 'iframe') return;
      if (!isValidVideoId(source.videoId)) {
        this.state = 'ERROR';
        this._emit('error', 2);
        return;
      }

      const gen = ++this._loadGen;
      this._stallRecoveryAttempted = false;
      this._recoveryGen++;
      this._clearRecoveryTimeout();
      if (this._isRecovering) {
        this._isRecovering = false;
        this._emit('recoveryState', false);
      }
      this._destroyCurrentPlayer();
      this.state = 'LOADING';
      this.position = Math.max(0, Math.floor(startSec || 0));
      this._receivedDelivery = false;

      if (!this.wrapper || typeof document === 'undefined') return;
      const aspectBox = this.wrapper.querySelector('.mv-player-aspect') || this.wrapper;
      const pageOrigin = getSafePageOrigin();

      const YT = await this._ytApiLoader();
      if (this._disposed || gen !== this._loadGen) return;

      if (YT && typeof YT.Player === 'function') {
        let mountEl = aspectBox.querySelector('#mv-youtube-player');
        if (!mountEl) {
          mountEl = document.createElement('div');
          mountEl.id = 'mv-youtube-player';
          mountEl.style.width = '100%';
          mountEl.style.height = '100%';
          aspectBox.appendChild(mountEl);
        }

        const playerVars = {
          enablejsapi: 1,
          controls: 1,
          playsinline: 1,
          rel: 0,
          start: this.position
        };
        if (pageOrigin) {
          playerVars.origin = pageOrigin;
        }

        this.ytPlayer = new YT.Player(mountEl, {
          videoId: source.videoId,
          width: '100%',
          height: '100%',
          playerVars,
          events: {
            onReady: (ev) => {
              if (this._disposed || gen !== this._loadGen) return;
              this._ready = true;
              if (this.state === 'LOADING') this.state = 'READY';
              try {
                if (ev && ev.target && typeof ev.target.getIframe === 'function') {
                  this.iframe = ev.target.getIframe();
                }
                if (this.muted && ev?.target?.mute) ev.target.mute();
                else if (!this.muted && ev?.target?.unMute) ev.target.unMute();
                if (ev?.target?.setVolume) ev.target.setVolume(Math.round(this.volume * 100));
              } catch (_) {}
              this._startPositionPolling(gen);
              this._emit('ready');
            },
            onStateChange: (ev) => {
              if (this._disposed || gen !== this._loadGen) return;
              this._applyPlayerState(ev?.data);
            },
            onError: (ev) => {
              if (this._disposed || gen !== this._loadGen) return;
              this.state = 'ERROR';
              this._emit('error', ev?.data);
            },
            onAutoplayBlocked: (ev) => {
              if (this._disposed || gen !== this._loadGen) return;
              this._emit('autoplayBlocked', ev?.data);
            }
          }
        });
        if (this.ytPlayer && typeof this.ytPlayer.getIframe === 'function') {
          try { this.iframe = this.ytPlayer.getIframe(); } catch (_) {}
        }
        return;
      }

      const params = new URLSearchParams({
        enablejsapi: '1',
        controls: '1',
        playsinline: '1',
        rel: '0',
        start: String(this.position)
      });
      if (pageOrigin) {
        params.set('origin', pageOrigin);
      }
      const embedSrc = `https://www.youtube.com/embed/${source.videoId}?${params.toString()}`;

      const iframe = document.createElement('iframe');
      iframe.id = 'mv-youtube-iframe';
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      iframe.style.border = 'none';
      iframe.style.borderRadius = '12px';
      iframe.referrerPolicy = 'strict-origin-when-cross-origin';
      iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
      iframe.allowFullscreen = true;
      aspectBox.appendChild(iframe);

      iframe.onload = () => {
        if (this._disposed || gen !== this._loadGen) return;
        this._sendListeningHandshake();
        let attempts = 0;
        if (this._handshakeTimer) clearInterval(this._handshakeTimer);
        this._handshakeTimer = setInterval(() => {
          attempts++;
          if (this._disposed || gen !== this._loadGen || this._receivedDelivery || attempts >= 12) {
            clearInterval(this._handshakeTimer);
            this._handshakeTimer = null;
            return;
          }
          this._sendListeningHandshake();
        }, 250);
      };

      iframe.src = embedSrc;
      this.iframe = iframe;
    }

    play() {
      this._postCommand('playVideo');
    }

    pause() {
      this._postCommand('pauseVideo');
      if (this.state === 'PLAYING' || this.state === 'BUFFERING') {
        this.state = 'PAUSED';
        this._emit('stateChange', 'PAUSED');
      }
    }

    seek(sec) {
      const target = Math.max(0, Number(sec) || 0);
      this.position = target;
      this._postCommand('seekTo', [target, true]);
    }

    setVolume(vol) {
      const clamped = Math.max(0, Math.min(1, Number(vol) || 0));
      this.volume = clamped;
      this._postCommand('setVolume', [Math.round(clamped * 100)]);
    }

    setMuted(muted) {
      this.muted = Boolean(muted);
      this._postCommand(this.muted ? 'mute' : 'unMute');
    }

    getPosition() {
      return this.position;
    }

    getState() {
      return this.state;
    }

    destroy() {
      this.dispose();
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      this._loadGen++;
      if (typeof window !== 'undefined') {
        window.removeEventListener('message', this._onWindowMessage);
      }
      this._destroyCurrentPlayer();
      this._listeners.clear();
      this.state = 'IDLE';
    }
  }

  class EclipseMvPlayer {
    constructor(options = {}) {
      const getEl = (id) => (typeof document !== 'undefined' && id ? document.getElementById(id) : null);
      this.audioElement = options.audioElement || null;
      this.wrapper = options.wrapper || getEl(options.wrapperId || 'mv-player-wrapper');
      this.coverContainer = options.coverContainer || getEl(options.coverContainerId || 'cover-container');
      this.btnSong = options.btnSong || getEl(options.btnSongId || 'btn-av-song');
      this.btnVideo = options.btnVideo || getEl(options.btnVideoId || 'btn-av-video');
      this.btnToggleMv = options.btnToggleMv || getEl(options.btnToggleMvId || 'btn-toggle-mv');
      this.loadingOverlay = options.loadingOverlay || getEl(options.loadingOverlayId || 'mv-loading-overlay');
      this.qualitySelect = options.qualitySelect || getEl(options.qualitySelectId || 'mv-quality-select');
      this.btnSearch = options.btnSearch || getEl(options.btnSearchId || 'btn-mv-search');
      this.statusBadge = options.statusBadge || getEl(options.statusBadgeId || 'mv-status-badge');
      this.apiBase = options.apiBase || '';
      this.apiToken = options.apiToken || '';
      this.fetchImpl = typeof options.fetch === 'function'
        ? options.fetch
        : (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
      this.onOpenPanel = options.onOpenPanel || null;
      this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
      this._disposed = false;
      this._boundHandlers = [];

      this.engine = options.engine || new DirectVideoEngine({
        wrapper: this.wrapper,
        apiBase: this.apiBase,
        apiToken: this.apiToken,
        quality: options.quality || '720p',
        onVideoElement: options.onVideoElement
      });

      const SyncCtrl = typeof window !== 'undefined' && window.MvSyncController
        ? window.MvSyncController
        : (typeof require === 'function' ? require('./mv-sync-controller') : null);

      this.sync = new SyncCtrl({
        audioElement: this.audioElement,
        engine: this.engine,
        quality: options.quality || '720p',
        resolveMv: (track) => this._fetchMv(track),
        invalidateMapping: (songId, reason) => this._invalidateMv(songId, reason),
        onAdvanceQueue: options.onAdvanceQueue || options.onNextTrack || null,
        onAbortAutoMix: options.onAbortAutoMix || null,
        onStateChange: (st) => this._syncUi(st),
        onCandidates: (info) => this._showCandidatePicker(info),
        onErrorNotice: ({ code, reason }) => {
          if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
            let msg = tr('Music video unavailable, switched to audio mode');
            if (code === 101 || code === 150) {
              msg = tr('Music Video embedding is restricted by the owner, switched to audio mode');
            } else if (code === 100) {
              msg = tr('Music Video is unavailable, private, or deleted, switched to audio mode');
            } else if (reason === 'autoplay_blocked') {
              msg = tr('Autoplay was blocked for Music Video, switched to audio mode');
            } else if (reason === 'timeout' || code === 'NOT_READY_TIMEOUT') {
              msg = tr('Music Video player timed out before becoming ready, keeping audio mode');
            } else if (reason === 'offline' || code === 'OFFLINE') {
              msg = tr('Playing offline — MV requires an internet connection');
            } else if (code === 'AUTH_ERROR' || reason === 'AUTH_ERROR') {
              msg = tr('Authentication required to access music video stream');
            } else if (code === 'QUOTA_EXCEEDED' || reason === 'QUOTA_EXCEEDED') {
              msg = tr('YouTube API quota reached, candidate picker opened');
            } else if (code === 'STREAM_RESOLVE_FAILED' || reason === 'STREAM_RESOLVE_FAILED') {
              msg = tr('Could not resolve video stream, switched to audio mode');
            } else if (code === 'NO_VIDEO_STREAM' || reason === 'NO_VIDEO_STREAM') {
              msg = tr('No direct video stream found for this video');
            } else if (code === 'NETWORK_ERROR' || reason === 'NETWORK_ERROR') {
              msg = tr('Network connection issue while retrieving music video');
            }
            window.showToast(msg, 'info');
          }
        }
      });

      if (typeof this.engine.on === 'function') {
        const unsubQ = this.engine.on('qualities', (info) => this._syncQualityUi(info));
        this._boundHandlers.push(unsubQ);
      }

      if (typeof window !== 'undefined') {
        this.init();
      }
    }

    get mode() {
      return this.sync.activeMode;
    }

    isMvActive() {
      return this.sync.isMvActive();
    }

    init() {
      const bind = (el, ev, fn) => {
        if (!el) return;
        el.addEventListener(ev, fn);
        this._boundHandlers.push(() => el.removeEventListener(ev, fn));
      };
      bind(this.btnSong, 'click', () => this.switchToSong());
      bind(this.btnVideo, 'click', () => this.switchToVideo());
      bind(this.btnToggleMv, 'click', () => this.toggle());
      bind(this.btnSearch, 'click', () => this.openCandidateSearch());
      this._initQualityDropdown(bind);
    }

    _initQualityDropdown(bind) {
      const qs = this.qualitySelect;
      if (!qs) return;
      if (qs.tagName === 'SELECT') {
        bind(qs, 'change', () => this.setQuality(qs.value));
        return;
      }
      const trigger = qs.querySelector?.('#mv-quality-trigger, .mv-quality-trigger');
      const menu = qs.querySelector?.('#mv-quality-menu, .mv-quality-menu');
      const closeMenu = () => {
        qs.classList?.remove('open');
        qs.setAttribute?.('aria-expanded', 'false');
        menu?.classList?.add('hidden');
      };
      const openMenu = () => {
        qs.classList?.add('open');
        qs.setAttribute?.('aria-expanded', 'true');
        menu?.classList?.remove('hidden');
      };
      bind(trigger, 'click', (e) => {
        e?.stopPropagation?.();
        if (qs.classList?.contains('open')) closeMenu();
        else openMenu();
      });
      const options = Array.from(qs.querySelectorAll?.('.mv-quality-option') || []);
      for (const opt of options) {
        bind(opt, 'click', (e) => {
          e?.stopPropagation?.();
          const val = normalizeQuality(opt.dataset?.value || opt.getAttribute?.('data-value') || '720p');
          this._applyQualityDropdownSelection(val);
          closeMenu();
          this.setQuality(val);
        });
      }
      if (typeof document !== 'undefined') {
        bind(document, 'click', (e) => {
          if (qs.contains && !qs.contains(e?.target)) {
            closeMenu();
          }
        });
      }
    }

    _applyQualityDropdownSelection(quality, qualityLabel = null) {
      const qs = this.qualitySelect;
      if (!qs) return;
      const q = normalizeQuality(quality);
      if (qs.tagName === 'SELECT') {
        qs.value = q;
        return;
      }
      if (qs.dataset) qs.dataset.value = q;
      const labelEl = qs.querySelector?.('#mv-quality-label, .mv-quality-label');
      if (labelEl) {
        labelEl.textContent = q === 'auto' ? tr('Auto') : q;
      }
      const fallbackBadge = qs.querySelector?.('#mv-quality-fallback-badge, .mv-quality-fallback-badge');
      if (fallbackBadge) {
        const lbl = String(qualityLabel || '').trim();
        if (lbl && q !== 'auto' && lbl.toLowerCase() !== q.toLowerCase()) {
          fallbackBadge.textContent = `→ ${lbl}`;
          fallbackBadge.classList?.remove('hidden');
        } else {
          fallbackBadge.textContent = '';
          fallbackBadge.classList?.add('hidden');
        }
      }
      const options = Array.from(qs.querySelectorAll?.('.mv-quality-option') || []);
      for (const opt of options) {
        const val = String(opt.dataset?.value || opt.getAttribute?.('data-value') || '').toLowerCase();
        const isActive = val === q;
        opt.classList?.toggle('active', isActive);
        opt.setAttribute?.('aria-selected', isActive ? 'true' : 'false');
      }
    }

    setAudioElement(audio) {
      this.audioElement = audio;
      this.sync.setAudioElement(audio);
    }

    setTrack(track) {
      this._abortMvFetch();
      return this.sync.setTrack(track);
    }

    setOffsetMs(offsetMs) {
      this.sync.setOffsetMs(offsetMs);
    }

    setQuality(quality) {
      return this.sync.setQuality(quality);
    }

    toggle() {
      if (this.sync.preferredMode === 'video') {
        return this.switchToSong();
      }
      return this.switchToVideo();
    }

    switchToVideo() {
      if (typeof this.onOpenPanel === 'function') {
        try { this.onOpenPanel(); } catch (_) {}
      }
      return this.sync.switchToVideo();
    }

    switchToSong() {
      this._abortMvFetch();
      return this.sync.switchToSong({ keepPreferred: false });
    }

    seekSongTime(songSec) {
      if (!this.isMvActive()) return;
      const target = Math.max(0, (Number(songSec) || 0) + ((this.sync.offsetMs || 0) / 1000));
      this.engine.seek(target);
    }

    handleVisibilityChange(visible) {
      if (this._disposed) return;
      this.sync.handleVisibilityChange(visible);
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      this._abortMvFetch();
      for (const unbind of this._boundHandlers) {
        try { unbind(); } catch (_) {}
      }
      this._boundHandlers = [];
      if (this.sync && typeof this.sync.dispose === 'function') {
        this.sync.dispose();
      }
    }

    _authHeaders() {
      return this.apiToken ? { 'X-Eclipse-Token': this.apiToken } : {};
    }

    _abortMvFetch() {
      if (this._mvAbortController) {
        try { this._mvAbortController.abort(); } catch (_) {}
        this._mvAbortController = null;
      }
    }

    async _fetchMv(track) {
      if (!track) return { found: false };
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { found: false, reason: 'OFFLINE' };
      }
      this._abortMvFetch();
      const ctrl = new AbortController();
      this._mvAbortController = ctrl;
      const timeoutId = setTimeout(() => ctrl.abort(new Error('MV_FETCH_TIMEOUT')), 8500);
      if (this.loadingOverlay) this.loadingOverlay.classList.remove('hidden');
      try {
        const rawId = track.id || track.songId || '';
        const isNonYt = !isValidVideoId(rawId) || (track.source && track.source !== 'youtube' && track.source !== 'ytm');
        const songId = isNonYt ? '' : rawId;
        const title = track.title || '';
        const artist = track.artist || (track.artists && track.artists[0]?.name) || '';
        const durationSec = Number.isFinite(track.duration) ? track.duration : '';
        const url = `${this.apiBase}/api/ytm/mv?songId=${encodeURIComponent(songId)}&title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}&durationSec=${encodeURIComponent(durationSec)}`;
        const doFetch = this.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
        if (!doFetch) return { found: false, reason: 'OFFLINE' };
        const resp = await doFetch(url, { headers: this._authHeaders(), signal: ctrl.signal });
        if (!resp.ok) {
          if (resp.status === 401) {
            return { found: false, reason: 'AUTH_ERROR', status: 401 };
          }
          if (resp.status === 403) {
            return { found: false, reason: 'QUOTA_EXCEEDED', status: 403 };
          }
          if (resp.status >= 500) {
            return { found: false, reason: 'STREAM_RESOLVE_FAILED', status: resp.status };
          }
          return { found: false, reason: 'NETWORK_ERROR', status: resp.status };
        }
        return await resp.json();
      } catch (fetchErr) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          return { found: false, reason: 'OFFLINE' };
        }
        return { found: false, reason: 'NETWORK_ERROR', error: fetchErr?.message };
      } finally {
        clearTimeout(timeoutId);
        if (this._mvAbortController === ctrl) this._mvAbortController = null;
        if (this.loadingOverlay) this.loadingOverlay.classList.add('hidden');
      }
    }

    async _invalidateMv(songId, reason) {
      if (!songId) return;
      await fetch(`${this.apiBase}/api/ytm/mv/invalidate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this._authHeaders() },
        body: JSON.stringify({ songId, reason })
      });
    }

    async selectCandidate(songId, mvVideoId, offsetMs = 0) {
      if (!mvVideoId) return;
      const targetSongId = songId || this.sync.currentTrack?.id || this.sync.currentTrack?.songId || mvVideoId;
      if (typeof this.fetchImpl === 'function') {
        await this.fetchImpl(`${this.apiBase}/api/ytm/mv/override`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...this._authHeaders() },
          body: JSON.stringify({ songId: targetSongId, mvVideoId, offsetMs, offsetUserOverride: true })
        });
      }
      if (!this.sync.currentTrack) {
        this.sync.currentTrack = { id: targetSongId };
      }
      await this.sync.switchToVideo();
    }

    async searchMvCandidates(query) {
      const q = String(query || '').trim();
      if (!q || typeof this.fetchImpl !== 'function') return [];
      const url = `${this.apiBase}/api/ytm/mv?q=${encodeURIComponent(q)}&title=${encodeURIComponent(q)}&forceRefresh=1`;
      const resp = await this.fetchImpl(url, { headers: this._authHeaders() });
      if (!resp || !resp.ok) return [];
      const data = await resp.json();
      if (Array.isArray(data?.candidates) && data.candidates.length) {
        return data.candidates;
      }
      if (data?.videoId) {
        return [{
          videoId: data.videoId,
          title: data.title || q,
          channelTitle: data.channelTitle || '',
          durationSec: data.durationSec,
          thumbnail: data.thumbnail,
          score: data.score || 1
        }];
      }
      return [];
    }

    async openCandidateSearch(initialQuery = '') {
      const track = this.sync.currentTrack || null;
      const defaultQuery = String(
        initialQuery ||
        [track?.title, track?.artist || (track?.artists && track.artists[0]?.name)].filter(Boolean).join(' ')
      ).trim();
      this._showCandidatePicker({ candidates: [], track, forceOpen: true, query: defaultQuery });
      if (defaultQuery) {
        try {
          const results = await this.searchMvCandidates(defaultQuery);
          this._renderCandidateList(results, track);
        } catch (_) {}
      }
    }

    _syncQualityUi(info) {
      if (!info) return;
      if (this.qualitySelect) {
        const avail = Array.isArray(info.availableQualities)
          ? new Set(info.availableQualities.map((q) => String(q).toLowerCase()))
          : null;
        if (this.qualitySelect.tagName === 'SELECT') {
          for (const opt of Array.from(this.qualitySelect.options || [])) {
            opt.disabled = false;
          }
          if (info.quality) {
            this.qualitySelect.value = info.quality;
          }
        } else {
          const options = Array.from(this.qualitySelect.querySelectorAll?.('.mv-quality-option') || []);
          for (const opt of options) {
            opt.disabled = false;
            const val = String(opt.dataset?.value || opt.getAttribute?.('data-value') || '').toLowerCase();
            const badge = opt.querySelector?.('.mv-quality-opt-badge');
            if (badge) {
              badge.textContent = (avail && val !== 'auto' && !avail.has(val)) ? '~' : '';
            }
          }
          this._applyQualityDropdownSelection(info.quality || this.sync.quality, info.qualityLabel);
        }
      }
      if (this.statusBadge && info.qualityLabel) {
        this.statusBadge.textContent = `${tr('Direct MV')} • ${info.qualityLabel}`;
      }
    }

    _syncUi(st) {
      const isVideo = st.activeMode === 'video';
      if (this.btnVideo) this.btnVideo.classList.toggle('active', isVideo);
      if (this.btnSong) this.btnSong.classList.toggle('active', !isVideo);
      if (this.btnToggleMv) this.btnToggleMv.classList.toggle('active', isVideo);
      if (this.coverContainer) this.coverContainer.classList.toggle('hidden', isVideo);
      if (this.wrapper) this.wrapper.classList.toggle('hidden', !isVideo);
      if (typeof this.onStateChange === 'function') {
        try { this.onStateChange(st); } catch (_) {}
      }
    }

    _renderCandidateList(candidates, track) {
      if (typeof document === 'undefined') return;
      const listEl = document.getElementById('mv-candidate-list');
      const modal = document.getElementById('mv-candidate-picker-modal');
      if (!listEl) return;
      listEl.innerHTML = '';
      if (!candidates || !candidates.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'font-size:12px;opacity:0.65;padding:12px 4px;text-align:center;';
        empty.textContent = tr('Enter a song title or Karaoke to search for videos');
        listEl.appendChild(empty);
        return;
      }
      for (const c of candidates) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mv-candidate-row';
        row.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%;text-align:left;padding:8px 10px;border-radius:10px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.08);color:#fff;cursor:pointer;';
        if (c.thumbnail) {
          const img = document.createElement('img');
          img.src = c.thumbnail;
          img.alt = '';
          img.style.cssText = 'width:56px;height:32px;object-fit:cover;border-radius:6px;flex-shrink:0;';
          row.appendChild(img);
        }
        const info = document.createElement('div');
        info.style.cssText = 'display:flex;flex-direction:column;min-width:0;flex:1;';
        const t = document.createElement('span');
        t.style.cssText = 'font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
        t.textContent = c.title || c.videoId;
        const sub = document.createElement('span');
        sub.style.cssText = 'font-size:11px;opacity:0.7;';
        const durText = Number.isFinite(c.durationSec) && c.durationSec > 0
          ? ` • ${Math.floor(c.durationSec / 60)}:${String(Math.floor(c.durationSec % 60)).padStart(2, '0')}`
          : '';
        const scoreText = Number.isFinite(c.score) ? ` • ${Math.round(c.score * 100)}%` : '';
        sub.textContent = `${c.channelTitle || c.artist || ''}${durText}${scoreText}`;
        info.appendChild(t);
        info.appendChild(sub);
        row.appendChild(info);
        row.onclick = () => {
          modal?.classList?.add('hidden');
          this.selectCandidate(track?.id || track?.songId, c.videoId, 0);
        };
        listEl.appendChild(row);
      }
    }

    _showCandidatePicker({ candidates = [], track, forceOpen = false, query = '', reason = '' }) {
      if (typeof document === 'undefined') {
        if (!candidates.length && !forceOpen) {
          if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
            window.showToast(tr('No confident MV match found — keeping audio playing'), 'info');
          }
        }
        return;
      }
      let modal = document.getElementById('mv-candidate-picker-modal');
      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'mv-candidate-picker-modal';
        modal.className = 'mv-candidate-picker-modal hidden';
        document.body.appendChild(modal);
      }
      modal.innerHTML = '';
      const header = document.createElement('div');
      header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-weight:600;font-size:13px;';
      header.textContent = tr('Find MV / Karaoke');
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:none;border:none;color:#fff;font-size:18px;cursor:pointer;';
      closeBtn.onclick = () => modal.classList.add('hidden');
      header.appendChild(closeBtn);
      modal.appendChild(header);

      const defaultSearchQuery = query || [track?.title, track?.artist || (track?.artists && track.artists[0]?.name)].filter(Boolean).join(' ');

      const searchRow = document.createElement('div');
      searchRow.className = 'mv-candidate-search-row';
      const input = document.createElement('input');
      input.type = 'text';
      input.id = 'mv-candidate-search-input';
      input.className = 'mv-candidate-search-input';
      input.placeholder = tr('Search MV or Karaoke...');
      input.value = defaultSearchQuery;
      const searchBtn = document.createElement('button');
      searchBtn.type = 'button';
      searchBtn.id = 'mv-candidate-search-submit';
      searchBtn.className = 'mv-candidate-search-submit';
      searchBtn.textContent = tr('Search');
      const runSearch = async () => {
        const q = input.value.trim();
        if (!q) return;
        searchBtn.disabled = true;
        try {
          const results = await this.searchMvCandidates(q);
          this._renderCandidateList(results, track);
        } finally {
          searchBtn.disabled = false;
        }
      };
      searchBtn.onclick = runSearch;
      input.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          runSearch();
        }
      };
      searchRow.appendChild(input);
      searchRow.appendChild(searchBtn);
      modal.appendChild(searchRow);

      const listEl = document.createElement('div');
      listEl.id = 'mv-candidate-list';
      listEl.className = 'mv-candidate-list';
      modal.appendChild(listEl);

      this._renderCandidateList(candidates, track);
      modal.classList.remove('hidden');
      setTimeout(() => {
        try { input.focus(); input.select(); } catch (_) {}
      }, 50);
    }
  }

  if (typeof module !== 'undefined') {
    module.exports = {
      EclipseMvPlayer,
      DirectVideoEngine,
      IFrameEngine,
      ALLOWED_YT_ORIGINS,
      VALID_QUALITIES,
      isValidVideoId,
      normalizeQuality
    };
  } else {
    window.DirectVideoEngine = DirectVideoEngine;
    window.IFrameEngine = IFrameEngine;
    window.EclipseMvPlayer = EclipseMvPlayer;
  }
})();
