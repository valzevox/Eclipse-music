// JavaScript / mv-player.js / Browser & Electron / YouTube IFrame MV Player Engine
// Part of Eclipse Music Player — MIT License

(function () {
  const ALLOWED_YT_ORIGINS = new Set([
    'https://www.youtube.com',
    'https://www.youtube-nocookie.com'
  ]);

  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function isValidVideoId(videoId) {
    return typeof videoId === 'string' && VIDEO_ID_RE.test(videoId);
  }

  function getSafePageOrigin() {
    if (typeof window !== 'undefined' && window.location && /^https?:\/\//i.test(window.location.origin)) {
      return window.location.origin;
    }
    return null;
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
      this.state = 'IDLE'; // 'IDLE' | 'LOADING' | 'READY' | 'BUFFERING' | 'PLAYING' | 'PAUSED' | 'CUED' | 'ENDED' | 'ERROR'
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

      // Fallback: direct official YouTube embed iframe with documented params only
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
      this.apiBase = options.apiBase || '';
      this.apiToken = options.apiToken || '';
      this.onOpenPanel = options.onOpenPanel || null;
      this._disposed = false;
      this._boundHandlers = [];

      this.engine = new IFrameEngine({ wrapper: this.wrapper });
      const SyncCtrl = typeof window !== 'undefined' && window.MvSyncController
        ? window.MvSyncController
        : (typeof require === 'function' ? require('./mv-sync-controller') : null);

      this.sync = new SyncCtrl({
        audioElement: this.audioElement,
        engine: this.engine,
        resolveMv: (track) => this._fetchMv(track),
        invalidateMapping: (songId, reason) => this._invalidateMv(songId, reason),
        onAdvanceQueue: options.onAdvanceQueue || options.onNextTrack || null,
        onAbortAutoMix: options.onAbortAutoMix || null,
        onStateChange: (st) => this._syncUi(st),
        onCandidates: (info) => this._showCandidatePicker(info),
        onErrorNotice: ({ code, reason }) => {
          if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
            let msg = 'Music video unavailable, switched to audio mode';
            if (code === 101 || code === 150) {
              msg = 'Music Video embedding is restricted by the owner, switched to audio mode';
            } else if (code === 100) {
              msg = 'Music Video is unavailable, private, or deleted, switched to audio mode';
            } else if (reason === 'autoplay_blocked') {
              msg = 'Autoplay was blocked for Music Video, switched to audio mode';
            } else if (reason === 'timeout' || code === 'NOT_READY_TIMEOUT') {
              msg = 'Music Video player timed out before becoming ready, keeping audio mode';
            }
            window.showToast(msg, 'info');
          }
        }
      });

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
    }

    setAudioElement(audio) {
      this.audioElement = audio;
      this.sync.setAudioElement(audio);
    }

    setTrack(track) {
      return this.sync.setTrack(track);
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

    async _fetchMv(track) {
      if (!track) return { found: false };
      if (this.loadingOverlay) this.loadingOverlay.classList.remove('hidden');
      try {
        const songId = track.id || track.songId || '';
        const title = track.title || '';
        const artist = track.artist || (track.artists && track.artists[0]?.name) || '';
        const durationSec = Number.isFinite(track.duration) ? track.duration : '';
        const url = `${this.apiBase}/api/ytm/mv?songId=${encodeURIComponent(songId)}&title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}&durationSec=${encodeURIComponent(durationSec)}`;
        const resp = await fetch(url, { headers: this._authHeaders() });
        return await resp.json();
      } finally {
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
      if (!songId || !mvVideoId) return;
      await fetch(`${this.apiBase}/api/ytm/mv/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this._authHeaders() },
        body: JSON.stringify({ songId, mvVideoId, offsetMs, offsetUserOverride: true })
      });
      await this.sync.switchToVideo();
    }

    _syncUi(st) {
      const isVideo = st.activeMode === 'video';
      if (this.btnVideo) this.btnVideo.classList.toggle('active', isVideo);
      if (this.btnSong) this.btnSong.classList.toggle('active', !isVideo);
      if (this.btnToggleMv) this.btnToggleMv.classList.toggle('active', isVideo);
      if (this.coverContainer) this.coverContainer.classList.toggle('hidden', isVideo);
      if (this.wrapper) this.wrapper.classList.toggle('hidden', !isVideo);
    }

    _showCandidatePicker({ candidates = [], track }) {
      if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
        window.showToast('No confident MV match found — keeping audio playing', 'info');
      }
      if (typeof document === 'undefined' || !candidates.length) return;
      let modal = document.getElementById('mv-candidate-picker-modal');
      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'mv-candidate-picker-modal';
        modal.className = 'mv-candidate-picker-modal hidden';
        modal.style.cssText = 'position:fixed;right:24px;bottom:96px;z-index:9999;width:340px;max-height:360px;overflow:auto;padding:14px;border-radius:16px;background:rgba(18,18,28,0.88);backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.12);color:#fff;';
        document.body.appendChild(modal);
      }
      modal.innerHTML = '';
      const header = document.createElement('div');
      header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-weight:600;font-size:13px;';
      header.textContent = 'Select Music Video';
      const closeBtn = document.createElement('button');
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:none;border:none;color:#fff;font-size:18px;cursor:pointer;';
      closeBtn.onclick = () => modal.classList.add('hidden');
      header.appendChild(closeBtn);
      modal.appendChild(header);

      for (const c of candidates) {
        const row = document.createElement('button');
        row.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%;text-align:left;padding:8px 10px;margin-bottom:6px;border-radius:10px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.08);color:#fff;cursor:pointer;';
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
        sub.textContent = `${c.channelTitle || c.artist || ''}${durText} • ${Math.round((c.score || 0) * 100)}%`;
        info.appendChild(t);
        info.appendChild(sub);
        row.appendChild(info);
        row.onclick = () => {
          modal.classList.add('hidden');
          this.selectCandidate(track?.id || track?.songId, c.videoId, 0);
        };
        modal.appendChild(row);
      }
      modal.classList.remove('hidden');
    }
  }

  if (typeof module !== 'undefined') {
    module.exports = { EclipseMvPlayer, IFrameEngine, ALLOWED_YT_ORIGINS, isValidVideoId };
  } else {
    window.IFrameEngine = IFrameEngine;
    window.EclipseMvPlayer = EclipseMvPlayer;
  }
})();
