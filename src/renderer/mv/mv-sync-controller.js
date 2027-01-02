// JavaScript / mv-sync-controller.js / Browser & Node / Master-Clock MV Sync Controller
// Part of Eclipse Music Player — MIT License

(function () {
  const HARD_SEEK_DRIFT_SEC = 0.35;
  const NUDGE_DRIFT_SEC = 0.08;
  const DRIFT_CHECK_INTERVAL_MS = 250;

  class SoundMatchCalibrator {
    constructor(options = {}) {
      this.cache = new Map(); // `${trackId}:${videoId}` -> [{ songSec, videoSec }, ...]
      this.maxCacheEntries = Number.isFinite(options.maxCacheEntries) ? options.maxCacheEntries : 100;
      this.workerFactory = typeof options.workerFactory === 'function' ? options.workerFactory : null;
      this._activeWorker = null;
      this._activeJobId = 0;
    }

    static buildCacheKey(trackId, videoId) {
      return `${String(trackId || '')}:${String(videoId || '')}`;
    }

    getCachedMapping(trackId, videoId) {
      if (!trackId || !videoId) return null;
      const key = SoundMatchCalibrator.buildCacheKey(trackId, videoId);
      return this.cache.get(key) || null;
    }

    setCachedMapping(trackId, videoId, mapping) {
      if (!trackId || !videoId || !Array.isArray(mapping) || mapping.length === 0) return;
      const key = SoundMatchCalibrator.buildCacheKey(trackId, videoId);
      if (this.cache.has(key)) {
        this.cache.delete(key);
      } else if (this.cache.size >= this.maxCacheEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, mapping);
    }

    cancel() {
      this._activeJobId++;
      if (this._activeWorker) {
        try { this._activeWorker.terminate(); } catch (_) {}
        this._activeWorker = null;
      }
    }

    /**
     * Compare short segment energy/frequency profiles and produce a piecewise time mapping.
     * Each profile entry: { timeSec, energy, spectralCentroid? }
     */
    static computePiecewiseMapping(songProfile = [], videoProfile = []) {
      if (!Array.isArray(songProfile) || !Array.isArray(videoProfile) || songProfile.length === 0 || videoProfile.length === 0) {
        return [{ songSec: 0, videoSec: 0 }];
      }
      const mapping = [];
      for (const s of songProfile) {
        const sTime = Number(s?.timeSec);
        const sEnergy = Number(s?.energy);
        if (!Number.isFinite(sTime) || !Number.isFinite(sEnergy)) continue;
        let bestVideo = null;
        let bestDist = Infinity;
        for (const v of videoProfile) {
          const vTime = Number(v?.timeSec);
          const vEnergy = Number(v?.energy);
          if (!Number.isFinite(vTime) || !Number.isFinite(vEnergy)) continue;
          const eDiff = Math.abs(sEnergy - vEnergy);
          const cDiff = (Number.isFinite(s.spectralCentroid) && Number.isFinite(v.spectralCentroid))
            ? Math.abs(s.spectralCentroid - v.spectralCentroid) * 0.001
            : 0;
          const tPenalty = Math.abs(sTime - vTime) * 0.01;
          const dist = eDiff + cDiff + tPenalty;
          if (dist < bestDist) {
            bestDist = dist;
            bestVideo = vTime;
          }
        }
        if (bestVideo !== null) {
          mapping.push({ songSec: sTime, videoSec: bestVideo });
        }
      }
      if (mapping.length === 0) return [{ songSec: 0, videoSec: 0 }];
      mapping.sort((a, b) => a.songSec - b.songSec);
      return mapping;
    }

    static interpolate(mapping, songSec) {
      if (!Array.isArray(mapping) || mapping.length === 0) return songSec;
      if (mapping.length === 1) {
        return Math.max(0, songSec + (mapping[0].videoSec - mapping[0].songSec));
      }
      if (songSec <= mapping[0].songSec) {
        return Math.max(0, songSec + (mapping[0].videoSec - mapping[0].songSec));
      }
      const last = mapping[mapping.length - 1];
      if (songSec >= last.songSec) {
        return Math.max(0, songSec + (last.videoSec - last.songSec));
      }
      for (let i = 0; i < mapping.length - 1; i++) {
        const a = mapping[i];
        const b = mapping[i + 1];
        if (songSec >= a.songSec && songSec <= b.songSec) {
          const span = b.songSec - a.songSec;
          const t = span > 0 ? (songSec - a.songSec) / span : 0;
          return Math.max(0, a.videoSec + t * (b.videoSec - a.videoSec));
        }
      }
      return songSec;
    }

    async calibrate(trackId, videoId, songProfile, videoProfile) {
      if (!trackId || !videoId) return null;
      const cached = this.getCachedMapping(trackId, videoId);
      if (cached) return cached;

      this.cancel();
      const jobId = ++this._activeJobId;

      if (this.workerFactory) {
        return new Promise((resolve) => {
          let settled = false;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            if (this._activeWorker) {
              try { this._activeWorker.terminate(); } catch (_) {}
              this._activeWorker = null;
            }
            resolve(val);
          };
          try {
            const worker = this.workerFactory();
            this._activeWorker = worker;
            worker.onmessage = (ev) => {
              if (jobId !== this._activeJobId) {
                finish(null);
                return;
              }
              const mapping = ev?.data?.mapping || SoundMatchCalibrator.computePiecewiseMapping(songProfile, videoProfile);
              this.setCachedMapping(trackId, videoId, mapping);
              finish(mapping);
            };
            worker.onerror = () => finish(null);
            worker.postMessage({ jobId, trackId, videoId, songProfile, videoProfile });
          } catch (_) {
            finish(null);
          }
        });
      }

      const mapping = SoundMatchCalibrator.computePiecewiseMapping(songProfile, videoProfile);
      if (jobId !== this._activeJobId) return null;
      this.setCachedMapping(trackId, videoId, mapping);
      return mapping;
    }
  }

  class MvSyncController {
    constructor(options = {}) {
      this.preferredMode = 'song'; // 'song' | 'video'
      this.activeMode = 'song';    // 'song' | 'video'
      this.generation = 0;
      this.currentTrack = null;
      this.currentVideoId = null;
      this.offsetMs = 0;
      this.quality = options.quality || '720p';
      this.handoffTimeoutMs = Number.isFinite(options.handoffTimeoutMs) ? options.handoffTimeoutMs : 8000;

      this.audioElement = options.audioElement || null;
      this.engine = options.engine || null;
      this.resolveMv = options.resolveMv || null;
      this.invalidateMapping = options.invalidateMapping || null;
      this.onAdvanceQueue = options.onAdvanceQueue || null;
      this.onAbortAutoMix = options.onAbortAutoMix || null;
      this.onStateChange = options.onStateChange || null;
      this.onCandidates = options.onCandidates || null;
      this.onErrorNotice = options.onErrorNotice || null;

      this._unsubEngine = null;
      this._unsubAudio = null;
      this._driftTimer = null;
      this._visible = true;
      this._endedHandledGen = -1;
      this._disposed = false;
      this._isRecovering = false;
      this.soundMatch = options.soundMatch instanceof SoundMatchCalibrator
        ? options.soundMatch
        : new SoundMatchCalibrator(options.soundMatchOptions || {});

      if (this.audioElement) {
        this._attachAudioListeners();
      }
      if (this.engine) {
        this.engine.getTargetTime = () => this._getTargetVideoSec();
      }
    }

    isMvActive() {
      return this.activeMode === 'video';
    }

    setAudioElement(audio) {
      this._detachAudioListeners();
      this.audioElement = audio;
      if (this.audioElement && !this._disposed) {
        this._attachAudioListeners();
      }
    }

    setEngine(engine) {
      this._detachEngineListeners();
      this.engine = engine;
      if (this.engine) {
        this.engine.getTargetTime = () => this._getTargetVideoSec();
      }
    }

    setOffsetMs(offsetMs) {
      this.offsetMs = Number.isFinite(offsetMs) ? offsetMs : 0;
      if (this.activeMode === 'video' && this.engine) {
        this.engine.seek?.(this._getTargetVideoSec());
      }
    }

    getVideoTimeForSongTime(songSec) {
      const s = Number.isFinite(songSec) ? songSec : 0;
      const trackId = this.currentTrack?.id || this.currentTrack?.songId || '';
      const cachedMapping = (trackId && this.currentVideoId)
        ? this.soundMatch.getCachedMapping(trackId, this.currentVideoId)
        : null;
      const mapped = cachedMapping ? SoundMatchCalibrator.interpolate(cachedMapping, s) : s;
      return Math.max(0, mapped + (this.offsetMs || 0) / 1000);
    }

    async calibrateSoundMatch(trackId, videoId, songProfile, videoProfile) {
      const gen = this.generation;
      const mapping = await this.soundMatch.calibrate(trackId, videoId, songProfile, videoProfile);
      const currentTrackId = this.currentTrack?.id || this.currentTrack?.songId || '';
      // Reject stale mappings if track or video changed while calibrating
      if (this._disposed || gen !== this.generation || (currentTrackId && currentTrackId !== trackId) || (this.currentVideoId && this.currentVideoId !== videoId)) {
        return null;
      }
      return mapping;
    }

    cancelSoundMatch() {
      this.soundMatch.cancel();
    }

    setQuality(quality) {
      this.quality = quality || '720p';
      if (this.engine && typeof this.engine.setQuality === 'function') {
        return this.engine.setQuality(this.quality, this._getTargetVideoSec());
      }
      return Promise.resolve();
    }

    _emitState() {
      if (typeof this.onStateChange === 'function') {
        this.onStateChange({
          preferredMode: this.preferredMode,
          activeMode: this.activeMode,
          videoId: this.currentVideoId,
          offsetMs: this.offsetMs,
          quality: this.quality,
          generation: this.generation
        });
      }
    }

    _detachEngineListeners() {
      if (this._unsubEngine) {
        try { this._unsubEngine(); } catch (_) {}
        this._unsubEngine = null;
      }
    }

    _detachAudioListeners() {
      if (this._unsubAudio) {
        try { this._unsubAudio(); } catch (_) {}
        this._unsubAudio = null;
      }
    }

    _attachAudioListeners() {
      this._detachAudioListeners();
      const audio = this.audioElement;
      if (!audio || typeof audio.addEventListener !== 'function') return;

      const onPlay = () => {
        if (this._disposed || this.activeMode !== 'video' || !this.engine || !this._visible) return;
        const target = this._getTargetVideoSec();
        const pos = Number(this.engine.getPosition?.()) || 0;
        if (Math.abs(target - pos) > HARD_SEEK_DRIFT_SEC) {
          this.engine.seek?.(target);
        }
        this.engine.setPlaybackRate?.(this._getAudioRate());
        this.engine.play?.();
      };

      const onPause = () => {
        if (this._disposed || this.activeMode !== 'video' || !this.engine) return;
        this.engine.pause?.();
      };

      const onSeeked = () => {
        if (this._disposed || this.activeMode !== 'video' || !this.engine) return;
        this.engine.seek?.(this._getTargetVideoSec());
      };

      const onRateChange = () => {
        if (this._disposed || this.activeMode !== 'video' || !this.engine) return;
        this.engine.setPlaybackRate?.(this._getAudioRate());
      };

      const onTimeUpdate = () => {
        if (this._disposed || this.activeMode !== 'video') return;
        this.correctDrift();
      };

      audio.addEventListener('play', onPlay);
      audio.addEventListener('pause', onPause);
      audio.addEventListener('seeked', onSeeked);
      audio.addEventListener('ratechange', onRateChange);
      audio.addEventListener('timeupdate', onTimeUpdate);

      this._unsubAudio = () => {
        try { audio.removeEventListener('play', onPlay); } catch (_) {}
        try { audio.removeEventListener('pause', onPause); } catch (_) {}
        try { audio.removeEventListener('seeked', onSeeked); } catch (_) {}
        try { audio.removeEventListener('ratechange', onRateChange); } catch (_) {}
        try { audio.removeEventListener('timeupdate', onTimeUpdate); } catch (_) {}
      };
    }

    _startDriftLoop() {
      this._stopDriftLoop();
      this._driftTimer = setInterval(() => {
        if (this._disposed || this.activeMode !== 'video') {
          this._stopDriftLoop();
          return;
        }
        this.correctDrift();
      }, DRIFT_CHECK_INTERVAL_MS);
      if (this._driftTimer && typeof this._driftTimer.unref === 'function') {
        this._driftTimer.unref();
      }
    }

    _stopDriftLoop() {
      if (this._driftTimer) {
        clearInterval(this._driftTimer);
        this._driftTimer = null;
      }
    }

    _getAudioRate() {
      const r = Number(this.audioElement?.playbackRate);
      return Number.isFinite(r) && r > 0 ? r : 1;
    }

    _getSongTimeMs() {
      return Math.max(0, (this.audioElement?.currentTime || 0) * 1000);
    }

    _getTargetVideoSec() {
      return Math.max(0, (this._getSongTimeMs() + this.offsetMs) / 1000);
    }

    _isAudioPlaying() {
      return Boolean(this.audioElement && !this.audioElement.paused);
    }

    correctDrift() {
      if (this._disposed || !this._visible || this._isRecovering || this.activeMode !== 'video' || !this.engine || !this.audioElement) {
        return;
      }
      if (this.audioElement.paused) {
        if (this.engine.getState?.() === 'PLAYING') {
          try { this.engine.pause?.(); } catch (_) {}
        }
        return;
      }

      const baseRate = this._getAudioRate();
      const targetSec = this._getTargetVideoSec();
      const videoSec = Number(this.engine.getPosition?.()) || 0;
      const drift = targetSec - videoSec;
      const absDrift = Math.abs(drift);

      if (absDrift > HARD_SEEK_DRIFT_SEC) {
        this.engine.seek?.(targetSec);
        this.engine.setPlaybackRate?.(baseRate);
      } else if (absDrift >= NUDGE_DRIFT_SEC) {
        const nudge = drift > 0 ? 1.03 : 0.97;
        this.engine.setPlaybackRate?.(baseRate * nudge);
      } else {
        this.engine.setPlaybackRate?.(baseRate);
      }
    }

    _stopOldEngine() {
      this._stopDriftLoop();
      this._detachEngineListeners();
      this._isRecovering = false;
      if (this.engine) {
        try { this.engine.setMuted?.(true); } catch (_) {}
        try { this.engine.pause?.(); } catch (_) {}
        if (typeof this.engine._destroyCurrentPlayer === 'function') {
          try { this.engine._destroyCurrentPlayer(); } catch (_) {}
        }
      }
      this.activeMode = 'song';
      this.currentVideoId = null;
    }

    handleVisibilityChange(visible) {
      if (this._disposed) return;
      this._visible = Boolean(visible);
      if (this.activeMode !== 'video' || !this.engine) return;

      if (!this._visible) {
        // Pause <video> ONLY; NEVER pause nativeAudio!
        try { this.engine.pause?.(); } catch (_) {}
      } else {
        // Resume & re-sync <video> to nativeAudio master clock
        const targetSec = this._getTargetVideoSec();
        try { this.engine.seek?.(targetSec); } catch (_) {}
        try { this.engine.setPlaybackRate?.(this._getAudioRate()); } catch (_) {}
        if (this._isAudioPlaying()) {
          try { this.engine.play?.(); } catch (_) {}
        }
      }
    }

    async setTrack(track, options = {}) {
      if (this._disposed) return;
      const gen = ++this.generation;
      this._endedHandledGen = -1;

      this._stopOldEngine();
      this.currentTrack = track || null;
      this._emitState();

      if (!track || this.preferredMode !== 'video') {
        return;
      }

      const shouldPlay = options.wasPlaying !== undefined ? Boolean(options.wasPlaying) : this._isAudioPlaying();
      await this._resolveAndHandoff(track, gen, shouldPlay);
    }

    async switchToVideo() {
      if (this._disposed || !this.currentTrack) return;
      this.preferredMode = 'video';
      const gen = ++this.generation;
      this._endedHandledGen = -1;
      this.currentVideoId = null;
      const shouldPlay = this._isAudioPlaying();
      this._emitState();
      await this._resolveAndHandoff(this.currentTrack, gen, shouldPlay);
    }

    switchToSong({ keepPreferred = false } = {}) {
      if (!keepPreferred) {
        this.preferredMode = 'song';
      }
      const gen = ++this.generation;
      this._stopOldEngine();
      this._emitState();
      // nativeAudio is master clock and was never paused; keep it running untouched.
      return gen;
    }

    async _resolveAndHandoff(track, gen, shouldPlay) {
      if (typeof this.resolveMv !== 'function' || !this.engine) return;

      let resolved;
      try {
        resolved = await this.resolveMv(track, gen);
      } catch (_) {
        return;
      }

      if (this._disposed || gen !== this.generation) return;

      if (!resolved || !resolved.found || !resolved.videoId) {
        this.activeMode = 'song';
        this._emitState();
        if (resolved?.reason === 'OFFLINE') {
          if (typeof this.onErrorNotice === 'function') {
            this.onErrorNotice({ code: 'OFFLINE', reason: 'offline', track, resolved });
          }
          return;
        }
        if (resolved?.reason === 'AUTH_ERROR' || resolved?.reason === 'QUOTA_EXCEEDED' || resolved?.reason === 'NETWORK_ERROR' || resolved?.reason === 'STREAM_RESOLVE_FAILED' || resolved?.reason === 'NO_VIDEO_STREAM') {
          if (typeof this.onErrorNotice === 'function') {
            this.onErrorNotice({ code: resolved.reason, reason: resolved.reason, track, resolved });
          }
        }
        if (typeof this.onCandidates === 'function') {
          this.onCandidates({
            reason: resolved?.reason || 'LOW_CONFIDENCE',
            candidates: resolved?.candidates || [],
            track
          });
        }
        return;
      }

      this.currentVideoId = resolved.videoId;
      this.offsetMs = Number.isFinite(resolved.offsetMs) ? resolved.offsetMs : 0;
      this._emitState();

      this._detachEngineListeners();
      const unsubs = [];
      let autoplayBlocked = false;
      if (typeof this.engine.on === 'function') {
        unsubs.push(this.engine.on('ended', () => {
          if (this._disposed || gen !== this.generation || this._endedHandledGen === gen) return;
          this._endedHandledGen = gen;
          // Master clock nativeAudio drives queue advancement when playing;
          // only advance if no audioElement is attached or audioElement is already ended.
          if ((!this.audioElement || this.audioElement.ended) && typeof this.onAdvanceQueue === 'function') {
            this.onAdvanceQueue();
          }
        }));
        unsubs.push(this.engine.on('error', (code) => {
          if (this._disposed || gen !== this.generation) return;
          this._isRecovering = false;
          this._handleEngineError(code, track, resolved);
        }));
        unsubs.push(this.engine.on('recoveryState', (recovering) => {
          if (this._disposed || gen !== this.generation) return;
          this._isRecovering = Boolean(recovering);
        }));
        unsubs.push(this.engine.on('autoplayBlocked', () => {
          if (this._disposed || gen !== this.generation) return;
          autoplayBlocked = true;
          this._stopOldEngine();
          this._emitState();
          if (typeof this.onErrorNotice === 'function') {
            this.onErrorNotice({ code: 'AUTOPLAY_BLOCKED', reason: 'autoplay_blocked', track, resolved });
          }
        }));
      }
      this._unsubEngine = () => {
        for (const u of unsubs) {
          try { if (typeof u === 'function') u(); } catch (_) {}
        }
      };

      // Master-clock invariant:
      // 1. nativeAudio NEVER pauses when switching to Video.
      // 2. <video> stays muted and syncs to nativeAudio.currentTime + offsetMs / 1000.
      const initialStartSec = this._getTargetVideoSec();
      try {
        this.engine.setMuted?.(true);
        await this.engine.load({ type: 'direct', videoId: resolved.videoId, quality: this.quality }, initialStartSec);
        if (this._disposed || gen !== this.generation || autoplayBlocked) return;

        const isReady = await this._waitForReady(gen);
        if (!isReady || this._disposed || gen !== this.generation || autoplayBlocked) {
          if (!autoplayBlocked && gen === this.generation) {
            this._stopOldEngine();
            this._emitState();
            if (typeof this.onErrorNotice === 'function') {
              this.onErrorNotice({ code: 'NOT_READY_TIMEOUT', reason: 'timeout', track, resolved });
            }
          }
          return;
        }

        const targetVideoSec = this._getTargetVideoSec();
        this.engine.seek?.(targetVideoSec);
        this.engine.setPlaybackRate?.(this._getAudioRate());
        this.engine.setMuted?.(true);

        const audioPlaying = this.audioElement ? this._isAudioPlaying() : shouldPlay;
        if (audioPlaying && this._visible) {
          await this.engine.play?.();
        } else {
          this.engine.pause?.();
        }

        if (this._disposed || gen !== this.generation || autoplayBlocked) return;

        this.activeMode = 'video';
        this._startDriftLoop();
        this._emitState();
      } catch (_) {
        if (gen === this.generation) {
          this._stopOldEngine();
          this._emitState();
        }
      }
    }

    _waitForReady(gen) {
      return new Promise((resolve) => {
        if (!this.engine || gen !== this.generation) return resolve(false);
        if (typeof this.engine.isReady === 'function') {
          if (this.engine.isReady()) return resolve(true);
        } else {
          return resolve(true);
        }

        let settled = false;
        let unsubReady = null;
        let unsubState = null;
        let unsubError = null;

        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { if (unsubReady) unsubReady(); } catch (_) {}
          try { if (unsubState) unsubState(); } catch (_) {}
          try { if (unsubError) unsubError(); } catch (_) {}
          resolve(ok);
        };

        const timer = setTimeout(() => finish(false), this.handoffTimeoutMs);

        if (typeof this.engine.on === 'function') {
          unsubReady = this.engine.on('ready', () => {
            if (this._disposed || gen !== this.generation) return finish(false);
            finish(true);
          });
          unsubState = this.engine.on('stateChange', (st) => {
            if (this._disposed || gen !== this.generation) return finish(false);
            if (st === 'READY' || st === 'PLAYING' || st === 'PAUSED' || st === 'CUED') {
              finish(true);
            }
          });
          unsubError = this.engine.on('error', () => finish(false));
        }
      });
    }

    _handleEngineError(code, track, resolved) {
      const numCode = Number(code);
      const songId = track?.id || track?.songId || '';
      if (numCode === 100 && songId && typeof this.invalidateMapping === 'function') {
        Promise.resolve(this.invalidateMapping(songId, 'error_100')).catch(() => {});
      }
      // Fall back cleanly to Song mode without interrupting nativeAudio
      this.switchToSong({ keepPreferred: true });
      if (typeof this.onErrorNotice === 'function') {
        this.onErrorNotice({ code: Number.isFinite(numCode) ? numCode : code, track, resolved });
      }
    }

    dispose() {
      if (this._disposed) return;
      this._disposed = true;
      this.generation++;
      this.soundMatch.cancel();
      this._detachAudioListeners();
      this._stopOldEngine();
      if (this.engine && typeof this.engine.dispose === 'function') {
        try { this.engine.dispose(); } catch (_) {}
      }
    }
  }

  MvSyncController.SoundMatchCalibrator = SoundMatchCalibrator;

  if (typeof module !== 'undefined') {
    module.exports = MvSyncController;
  } else {
    window.MvSyncController = MvSyncController;
    window.EclipseSoundMatchCalibrator = SoundMatchCalibrator;
  }
})();
