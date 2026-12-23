
(function (global) {
  'use strict';

  class EclipseAudioEngine {
    constructor() {
      this.ctx = null;
      this.mediaSource = null;
      this.graphInitialized = false;

      // Dual-Deck Architecture: Deck A (primary) and Deck B (auxiliary)
      this.stemOriginalGain = null;
      this.stemVocalsGain = null;
      this.stemInstrumentalGain = null;
      this.stemSumBus = null;
      this._stemVocalsElement = null;
      this._stemInstrumentalElement = null;
      this._stemVocalsSource = null;
      this._stemInstrumentalSource = null;
      this._stemElementSources = typeof WeakMap === 'function' ? new WeakMap() : null;
      this.deckAGain = null;
      this.deckBGain = null;
      this.deckAReplayGain = null;
      this.deckBReplayGain = null;
      this.deckAEq = null;
      this.deckBEq = null;
      this.deckAOutputGain = null;
      this.deckBOutputGain = null;
      this.sharedBus = null;
      this.eqPreGain = null;
      this.auxMediaSource = null;
      this._auxAudioElement = null;
      this.skipSilenceAnalyserA = null;
      this.skipSilenceAnalyserB = null;

      // Master DSP stages
      this.tubeWarmth = null;
      this.bassEnhancer = null;
      this.standaloneCompressor = null;
      this.compressorMakeupGain = null;
      this.crossfeed = null;
      this.outputProtection = null;

      this.stdInput = null;
      this.dryGain = null;
      this.distortionNode = null;
      this.distortionGain = null;
      this.delayNode = null;
      this.delayTap2Node = null;
      this.delayFeedbackGain = null;
      this.delayFeedback = null;
      this.delayWetGain = null;
      this.delayGain = null;
      this.delayDryGain = null;
      this.convolverNode = null;
      this.reverbGain = null;

      this.hqInput = null;
      this.hqCompressor = null;
      this.hqBass = null;
      this.hqVocal = null;
      this.hqAir = null;
      this.hqSaturation = null;
      this.hqLimiter = null;

      this.eqLow = null;
      this.eqMid = null;
      this.eqHigh = null;
      this.eqBands = [];

      this.masterGain = null;
      this.analyserNode = null;
      this.normGain = null;
      this.normLimiter = null;
      this.levelAnalyser = null;
      this.levelBuf = null;
      this.fadeGain = null;
      this.sleepFadeGain = null;
      this._sleepFadeTimer = null;
      this._sleepTailTimer = null;
      this.bus = null;
      this._analyserConnected = false;
      this._suspendTimer = null;
      this._attachedElement = null;
      this._routingState = null;
      this._disposed = false;
      this._disposePromise = null;

      this.hqEnabled = false;
      this.hqSettings = {
        engine: 'hqmusic-3',
        preset: 'studio',
        vocal: 0,
        air: 0,
        bass: 0
      };
      this.echoDelaySettings = {
        enabled: false,
        delayTimeMs: 300,
        feedback: 0.35,
        mix: 0.0
      };
      this.audioSettings = {
        speed: 1.0,
        speedPitch: 1.0,
        pitch: 0,
        reverb: 0,
        distortion: 0,
        volume: 1.0,
        echo: 0,
        echoDelay: { ...this.echoDelaySettings },
        eq: { low: 0, mid: 0, high: 0 },
        eqBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      };
      this.isMuted = false;
      this.volume = 0.85;
    }


    _finiteClamp(val, min, max, fallback = 0) {
      if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
      return Math.max(min, Math.min(max, val));
    }

    _dbToLinear(db, minDb = -60, maxDb = 24) {
      const clamped = this._finiteClamp(db, minDb, maxDb, 0);
      return Math.pow(10, clamped / 20);
    }

    _makeTubeWarmthCurve(drive = 0.35) {
      const d = this._finiteClamp(drive, 0, 1, 0.35);
      const n = 4096;
      const curve = new Float32Array(n);
      const k = 1 + d * 4;
      const norm = Math.tanh(k);
      for (let i = 0; i < n; i++) {
        const x = (i * 2) / n - 1;
        curve[i] = norm > 0 ? Math.tanh(x * k) / norm : x;
      }
      return curve;
    }

    _makeSoftClipCurve() {
      const n = 4096;
      const curve = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const x = (i * 2) / n - 1;
        curve[i] = Math.tanh(x * 1.2) / Math.tanh(1.2);
      }
      return curve;
    }

    _createDeckEqChain(ctx) {
      const low = ctx.createBiquadFilter();
      low.type = 'lowshelf';
      low.frequency.value = 200;
      const mid = ctx.createBiquadFilter();
      mid.type = 'peaking';
      mid.frequency.value = 1000;
      mid.Q.value = 0.9;
      const high = ctx.createBiquadFilter();
      high.type = 'highshelf';
      high.frequency.value = 4000;
      low.connect(mid);
      mid.connect(high);

      const freqs = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
      const bands = freqs.map((f) => {
        const node = ctx.createBiquadFilter();
        node.type = 'peaking';
        node.frequency.value = f;
        node.Q.value = 1.1;
        node.gain.value = 0;
        return node;
      });
      high.connect(bands[0]);
      for (let i = 0; i < bands.length - 1; i++) {
        bands[i].connect(bands[i + 1]);
      }
      return {
        input: low,
        output: bands[bands.length - 1],
        low,
        mid,
        high,
        bands
      };
    }

    _createReverbImpulse(ctx) {
      const rate = ctx.sampleRate;
      const len = Math.floor(rate * 0.6);
      const impulse = ctx.createBuffer(2, len, rate);
      const left = impulse.getChannelData(0);
      const right = impulse.getChannelData(1);
      for (let i = 0; i < len; i++) {
        const decay = Math.exp(-i / (rate * 0.15));
        left[i] = (Math.random() * 2 - 1) * decay;
        right[i] = (Math.random() * 2 - 1) * decay;
      }
      return impulse;
    }

    _makeDistortionCurve(amount = 0) {
      const n = 256;
      const curve = new Float32Array(n);
      const k = amount * 2.5;
      for (let i = 0; i < n; i++) {
        const x = (i * 2) / n - 1;
        if (k <= 0) {
          curve[i] = x;
        } else {
          curve[i] = ((3 + k) * x * 20 * (Math.PI / 180)) / (Math.PI + k * Math.abs(x));
        }
      }
      return curve;
    }

    _makeHarmonicCurve(amount = 0) {
      const n = 256;
      const curve = new Float32Array(n);
      const k = amount * 0.02;
      for (let i = 0; i < n; i++) {
        const x = (i * 2) / n - 1;
        curve[i] = x - k * Math.pow(x, 3);
      }
      return curve;
    }


    init(audioElement) {
      if (!audioElement) return;
      this._disposed = false;
      this._disposePromise = null;

      if (this.ctx) {
        if (!audioElement.paused && this.ctx.state === 'suspended') {
          this.ctx.resume().catch(() => {});
        }
      } else {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC({ latencyHint: 'playback' });
      }

      if (this._attachedElement !== audioElement) {
        if (this._attachedElement && this._audioElementListeners) {
          this._attachedElement.removeEventListener('play', this._audioElementListeners.play);
          this._attachedElement.removeEventListener('pause', this._audioElementListeners.pause);
          this._attachedElement.removeEventListener('ended', this._audioElementListeners.ended);
        }
        this._attachedElement = audioElement;
        this._audioElementListeners = {
          play: () => this.resumeAudioContext(),
          pause: () => this.suspendAudioContextDebounced(5000),
          ended: () => this.suspendAudioContextDebounced(5000)
        };
        audioElement.addEventListener('play', this._audioElementListeners.play);
        audioElement.addEventListener('pause', this._audioElementListeners.pause);
        audioElement.addEventListener('ended', this._audioElementListeners.ended);
      }

      if (!this.graphInitialized) {
        try {
          this.mediaSource = this.ctx.createMediaElementSource(audioElement);

          // Dual-Deck independent chains: Deck A & Deck B -> sharedBus
          this.sharedBus = this.ctx.createGain();
          this.sharedBus.gain.value = 1.0;
          this.eqPreGain = this.sharedBus;

          this.deckAGain = this.ctx.createGain();
          this.deckAGain.gain.value = 1.0;
          this.deckAReplayGain = this.ctx.createGain();
          this.deckAReplayGain.gain.value = 1.0;
          this.deckAEq = this._createDeckEqChain(this.ctx);
          this.deckAParametricEq = {
            input: this.ctx.createGain(),
            output: this.ctx.createGain(),
            filters: []
          };
          this.deckAParametricEq.input.connect(this.deckAParametricEq.output);
          this.deckAOutputGain = this.ctx.createGain();
          this.deckAOutputGain.gain.value = 1.0;

          this.deckBGain = this.ctx.createGain();
          this.deckBGain.gain.value = 0.0;
          this.deckBReplayGain = this.ctx.createGain();
          this.deckBReplayGain.gain.value = 1.0;
          this.deckBEq = this._createDeckEqChain(this.ctx);
          this.deckBParametricEq = {
            input: this.ctx.createGain(),
            output: this.ctx.createGain(),
            filters: []
          };
          this.deckBParametricEq.input.connect(this.deckBParametricEq.output);
          this.deckBOutputGain = this.ctx.createGain();
          this.deckBOutputGain.gain.value = 1.0;

          // 3-input stem mix stage upstream of Deck A (preserves AutoMix & all DSP)
          this.stemOriginalGain = this.ctx.createGain();
          this.stemOriginalGain.gain.value = 1.0;
          this.stemVocalsGain = this.ctx.createGain();
          this.stemVocalsGain.gain.value = 0.0;
          this.stemInstrumentalGain = this.ctx.createGain();
          this.stemInstrumentalGain.gain.value = 0.0;
          this.stemSumBus = this.ctx.createGain();
          this.stemSumBus.gain.value = 1.0;

          this.mediaSource.connect(this.stemOriginalGain);
          this.stemOriginalGain.connect(this.stemSumBus);
          this.stemVocalsGain.connect(this.stemSumBus);
          this.stemInstrumentalGain.connect(this.stemSumBus);
          this.stemSumBus.connect(this.deckAGain);
          this.deckAGain.connect(this.deckAReplayGain);
          this.deckAReplayGain.connect(this.deckAEq.input);
          this.deckAEq.output.connect(this.deckAParametricEq.input);
          this.deckAParametricEq.output.connect(this.deckAOutputGain);
          this.deckAOutputGain.connect(this.sharedBus);

          this.deckBGain.connect(this.deckBReplayGain);
          this.deckBReplayGain.connect(this.deckBEq.input);
          this.deckBEq.output.connect(this.deckBParametricEq.input);
          this.deckBParametricEq.output.connect(this.deckBOutputGain);
          this.deckBOutputGain.connect(this.sharedBus);

          // Pre-DSP Skip Silence analyser taps (post-deckGain, pre-ReplayGain/EQ/FX)
          if (typeof this.ctx.createAnalyser === 'function') {
            this.skipSilenceAnalyserA = this.ctx.createAnalyser();
            this.skipSilenceAnalyserA.fftSize = 1024;
            this.deckAGain.connect(this.skipSilenceAnalyserA);
            this.skipSilenceAnalyserB = this.ctx.createAnalyser();
            this.skipSilenceAnalyserB.fftSize = 1024;
            this.deckBGain.connect(this.skipSilenceAnalyserB);
          }

          if (this._auxAudioElement) {
            this._connectAuxToDeckB();
          }
          if (this._stemVocalsElement || this._stemInstrumentalElement) {
            this._connectStemElements();
          }

          this.stdInput = this.ctx.createGain();
          this.hqInput = this.ctx.createGain();

          this.hqCompressor = this.ctx.createDynamicsCompressor();

          this.hqBass = this.ctx.createBiquadFilter();
          this.hqBass.type = 'lowshelf';
          this.hqBass.frequency.value = 80;

          this.hqVocal = this.ctx.createBiquadFilter();
          this.hqVocal.type = 'peaking';
          this.hqVocal.frequency.value = 2500;
          this.hqVocal.Q.value = 1.2;

          this.hqAir = this.ctx.createBiquadFilter();
          this.hqAir.type = 'highshelf';
          this.hqAir.frequency.value = 9000;

          this.hqSaturation = this.ctx.createWaveShaper();
          this.hqSaturation.oversample = '2x';

          this.hqLimiter = this.ctx.createDynamicsCompressor();
          this.hqLimiter.threshold.value = -1;
          this.hqLimiter.knee.value = 0;
          this.hqLimiter.ratio.value = 20;
          this.hqLimiter.attack.value = 0.005;
          this.hqLimiter.release.value = 0.05;

          this.hqInput.connect(this.hqCompressor);
          this.hqCompressor.connect(this.hqBass);
          this.hqBass.connect(this.hqVocal);
          this.hqVocal.connect(this.hqAir);
          this.hqAir.connect(this.hqSaturation);
          this.hqSaturation.connect(this.hqLimiter);

          this.dryGain = this.ctx.createGain();
          this.dryGain.gain.value = 1.0;

          this.distortionNode = this.ctx.createWaveShaper();
          this.distortionNode.oversample = 'none';
          this.distortionNode.curve = this._makeDistortionCurve(0);
          this.distortionGain = this.ctx.createGain();
          this.distortionGain.gain.value = 0.0;

          this.delayNode = this.ctx.createDelay(1.5);
          this.delayNode.delayTime.value = 0.3;
          this.delayTap2Node = this.ctx.createDelay(1.5);
          this.delayTap2Node.delayTime.value = 0.45;

          this.delayFeedbackGain = this.ctx.createGain();
          this.delayFeedbackGain.gain.value = 0.35;
          this.delayFeedback = this.delayFeedbackGain;

          this.delayWetGain = this.ctx.createGain();
          this.delayWetGain.gain.value = 0.0;
          this.delayGain = this.delayWetGain;

          this.delayDryGain = this.ctx.createGain();
          this.delayDryGain.gain.value = 1.0;

          // Multi-Tap Echo Loop: Tap 1 (0.30s) -> Feedback -> DelayNode; Tap 2 (0.45s) tapped from Tap 1
          this.delayNode.connect(this.delayFeedbackGain);
          this.delayFeedbackGain.connect(this.delayNode);
          this.delayNode.connect(this.delayTap2Node);

          this.delayNode.connect(this.delayWetGain);
          this.delayTap2Node.connect(this.delayWetGain);

          this.convolverNode = this.ctx.createConvolver();
          this.convolverNode.buffer = this._createReverbImpulse(this.ctx);
          this.reverbGain = this.ctx.createGain();
          this.reverbGain.gain.value = 0.0;

          this.masterGain = this.ctx.createGain();
          this.analyserNode = this.ctx.createAnalyser();
          this.analyserNode.fftSize = 2048;
          this.analyserNode.smoothingTimeConstant = 0.8;

          this.normGain = this.ctx.createGain();
          this.normLimiter = this.ctx.createDynamicsCompressor();
          this.normLimiter.threshold.value = -2;
          this.normLimiter.knee.value = 0;
          this.normLimiter.ratio.value = 20;
          this.normLimiter.attack.value = 0.003;
          this.normLimiter.release.value = 0.1;
          this.levelAnalyser = this.ctx.createAnalyser();
          this.levelAnalyser.fftSize = 2048;
          this.levelBuf = new Float32Array(this.levelAnalyser.fftSize);

          this.eqLow = this.ctx.createBiquadFilter();
          this.eqLow.type = 'lowshelf';
          this.eqLow.frequency.value = 200;
          this.eqMid = this.ctx.createBiquadFilter();
          this.eqMid.type = 'peaking';
          this.eqMid.frequency.value = 1000;
          this.eqMid.Q.value = 0.9;
          this.eqHigh = this.ctx.createBiquadFilter();
          this.eqHigh.type = 'highshelf';
          this.eqHigh.frequency.value = 4000;
          this.eqLow.connect(this.eqMid);
          this.eqMid.connect(this.eqHigh);

          const EQ_BAND_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
          this.eqBands = EQ_BAND_FREQS.map(f => {
            const node = this.ctx.createBiquadFilter();
            node.type = 'peaking';
            node.frequency.value = f;
            node.Q.value = 1.1;
            node.gain.value = 0;
            return node;
          });
          this.eqHigh.connect(this.eqBands[0]);
          for (let i = 0; i < this.eqBands.length - 1; i++) {
            this.eqBands[i].connect(this.eqBands[i + 1]);
          }

          this.bus = this.ctx.createGain();
          this.fadeGain = this.ctx.createGain();
          this.fadeGain.gain.value = 1.0;

          // Dedicated Sleep Timer Equal-Power Cosine Fade Node (does not mutate user master volume)
          this.sleepFadeGain = this.ctx.createGain();
          this.sleepFadeGain.gain.value = 1.0;

          // 8D Spatial Audio Panner Node (Eclipse High-Fidelity Spatial Audio)
          this.spatialPanner = null;
          if (typeof this.ctx.createPanner === 'function') {
            try {
              this.spatialPanner = this.ctx.createPanner();
              this.spatialPanner.panningModel = 'HRTF';
              this.spatialPanner.distanceModel = 'inverse';
              this.spatialPanner.refDistance = 1;
              this.spatialPanner.maxDistance = 10000;
              this.spatialPanner.rolloffFactor = 1;
              this.spatialPanner.coneInnerAngle = 360;
              this.spatialPanner.coneOuterAngle = 0;
              this.spatialPanner.coneOuterGain = 0;
              if (this.spatialPanner.positionX) {
                this.spatialPanner.positionX.setValueAtTime(0, this.ctx.currentTime);
                this.spatialPanner.positionY.setValueAtTime(0, this.ctx.currentTime);
                this.spatialPanner.positionZ.setValueAtTime(1, this.ctx.currentTime);
              } else {
                this.spatialPanner.setPosition(0, 0, 1);
              }
            } catch (_) {
              this.spatialPanner = null;
            }
          }

          this.spatial8dSettings = {
            enabled: false,
            cycleSec: 14,
            direction: 'cw',
            radius: 2.0
          };
          this._spatial8dTimer = null;
          this._spatial8dStartTime = 0;

          // Master DSP: Tube Warmth (WaveShaper 2x + wet/dry mix)
          const twInput = this.ctx.createGain();
          const twOutput = this.ctx.createGain();
          const twDry = this.ctx.createGain();
          twDry.gain.value = 1.0;
          const twWet = this.ctx.createGain();
          twWet.gain.value = 0.0;
          const twShaper = this.ctx.createWaveShaper();
          twShaper.oversample = '2x';
          twShaper.curve = this._makeTubeWarmthCurve(0.35);
          twInput.connect(twDry);
          twDry.connect(twOutput);
          twInput.connect(twShaper);
          twShaper.connect(twWet);
          twWet.connect(twOutput);
          this.tubeWarmth = { input: twInput, output: twOutput, dryGain: twDry, wetGain: twWet, shaper: twShaper };

          // Master DSP: Bass Enhancer (lowshelf + soft-clipping guard, no subharmonic synthesis)
          const beInput = this.ctx.createGain();
          const beFilter = this.ctx.createBiquadFilter();
          beFilter.type = 'lowshelf';
          beFilter.frequency.value = 85;
          beFilter.gain.value = 0;
          const beClipper = this.ctx.createWaveShaper();
          beClipper.oversample = '2x';
          beClipper.curve = this._makeSoftClipCurve();
          const beOutput = this.ctx.createGain();
          beInput.connect(beFilter);
          beFilter.connect(beClipper);
          beClipper.connect(beOutput);
          this.bassEnhancer = { input: beInput, output: beOutput, filter: beFilter, softClipper: beClipper };

          // Master DSP: Standalone Compressor + separate Makeup Gain
          this.standaloneCompressor = this.ctx.createDynamicsCompressor();
          this.standaloneCompressor.threshold.value = 0;
          this.standaloneCompressor.ratio.value = 1;
          this.standaloneCompressor.knee.value = 6;
          this.standaloneCompressor.attack.value = 0.01;
          this.standaloneCompressor.release.value = 0.15;
          this.compressorMakeupGain = this.ctx.createGain();
          this.compressorMakeupGain.gain.value = 1.0;

          // Master DSP: Real L/R Crossfeed (pre-HRTF)
          const cfInput = this.ctx.createGain();
          const cfOutput = this.ctx.createGain();
          if (typeof this.ctx.createChannelSplitter === 'function' && typeof this.ctx.createChannelMerger === 'function') {
            const cfSplitter = this.ctx.createChannelSplitter(2);
            const cfMerger = this.ctx.createChannelMerger(2);
            const cfDryL = this.ctx.createGain();
            const cfDryR = this.ctx.createGain();
            cfDryL.gain.value = 1.0;
            cfDryR.gain.value = 1.0;
            const cfCrossLtoR = this.ctx.createGain();
            const cfCrossRtoL = this.ctx.createGain();
            cfCrossLtoR.gain.value = 0.0;
            cfCrossRtoL.gain.value = 0.0;
            const cfLowpassL = this.ctx.createBiquadFilter();
            cfLowpassL.type = 'lowpass';
            cfLowpassL.frequency.value = 700;
            const cfLowpassR = this.ctx.createBiquadFilter();
            cfLowpassR.type = 'lowpass';
            cfLowpassR.frequency.value = 700;

            cfInput.connect(cfSplitter);
            cfSplitter.connect(cfDryL, 0);
            cfSplitter.connect(cfDryR, 1);
            cfDryL.connect(cfMerger, 0, 0);
            cfDryR.connect(cfMerger, 0, 1);
            cfSplitter.connect(cfLowpassL, 0);
            cfLowpassL.connect(cfCrossLtoR);
            cfCrossLtoR.connect(cfMerger, 0, 1);
            cfSplitter.connect(cfLowpassR, 1);
            cfLowpassR.connect(cfCrossRtoL);
            cfCrossRtoL.connect(cfMerger, 0, 0);
            cfMerger.connect(cfOutput);

            this.crossfeed = {
              input: cfInput,
              output: cfOutput,
              splitter: cfSplitter,
              merger: cfMerger,
              dryL: cfDryL,
              dryR: cfDryR,
              crossLtoR: cfCrossLtoR,
              crossRtoL: cfCrossRtoL,
              lowpassL: cfLowpassL,
              lowpassR: cfLowpassR
            };
          } else {
            cfInput.connect(cfOutput);
            const fallbackGain = this.ctx.createGain();
            fallbackGain.gain.value = 0.0;
            this.crossfeed = { input: cfInput, output: cfOutput, crossLtoR: fallbackGain, crossRtoL: fallbackGain };
          }

          // Output Protection (soft limiter after masterGain)
          this.outputProtection = this.normLimiter;

          this.masterGain.connect(this.tubeWarmth.input);
          this.tubeWarmth.output.connect(this.bassEnhancer.input);
          this.bassEnhancer.output.connect(this.standaloneCompressor);
          this.standaloneCompressor.connect(this.compressorMakeupGain);
          this.compressorMakeupGain.connect(this.normGain);
          this.normGain.connect(this.crossfeed.input);
          this.crossfeed.output.connect(this.analyserNode);

          if (this.spatialPanner) {
            this.analyserNode.connect(this.spatialPanner);
            this.spatialPanner.connect(this.outputProtection);
          } else {
            this.analyserNode.connect(this.outputProtection);
          }

          this.outputProtection.connect(this.fadeGain);

          this.fadeGain.connect(this.sleepFadeGain);
          this.sleepFadeGain.connect(this.ctx.destination);
          this.eqHigh.connect(this.levelAnalyser);

          this.graphInitialized = true;
          this._updateRouting();

          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('audio-engine-ready', { detail: { engine: this } }));
          }
        } catch (e) {
          console.warn('[AudioEngine] Graph initialization notice:', e);
        }
      }

      this.applySettings();
      if (audioElement.paused) this.suspendAudioContextDebounced(5000);
    }


    _isEqActive() {
      const s = this.audioSettings;
      if (s.eq && (s.eq.low !== 0 || s.eq.mid !== 0 || s.eq.high !== 0)) return true;
      if (Array.isArray(s.eqBands) && s.eqBands.some(v => v !== 0)) return true;
      return false;
    }

    _updateRouting() {
      if (!this.graphInitialized || !this.mediaSource) return;

      const s = this.audioSettings;
      const isEqOn = this._isEqActive();
      const isReverbOn = (s.reverb || 0) > 0;
      const isEchoOn = (s.echo || 0) > 0 || !!(s.echoDelay && s.echoDelay.enabled);
      const isDistortionOn = (s.distortion || 0) > 0;
      const isHqOn = !!this.hqEnabled;

      const stateKey = `${isHqOn}_${isEqOn}_${isReverbOn}_${isEchoOn}_${isDistortionOn}`;
      if (this._routingState === stateKey) {
        this._applyHqParams();
        return;
      }
      this._routingState = stateKey;

      try {
        if (this.eqPreGain) this.eqPreGain.disconnect();
        this.stdInput.disconnect();
        this.hqLimiter.disconnect();
        this.bus.disconnect();
        this.dryGain.disconnect();
        if (this.eqBands && this.eqBands.length) {
          this.eqBands[this.eqBands.length - 1].disconnect();
        }
        this.distortionNode.disconnect();
        this.distortionGain.disconnect();
        this.delayGain.disconnect();
        this.convolverNode.disconnect();
        this.reverbGain.disconnect();
      } catch (e) {}

      const inputNode = isHqOn ? this.hqLimiter : this.stdInput;
      if (isHqOn) {
        if (this.eqPreGain) {
          this.eqPreGain.connect(this.hqInput);
        } else {
          this.mediaSource.connect(this.hqInput);
        }
      } else {
        if (this.eqPreGain) {
          this.eqPreGain.connect(this.stdInput);
        } else {
          this.mediaSource.connect(this.stdInput);
        }
      }

      if (isEqOn) {
        inputNode.connect(this.eqLow);
        this.eqBands[this.eqBands.length - 1].connect(this.bus);
      } else {
        inputNode.connect(this.bus);
      }

      this.bus.connect(this.dryGain);
      this.dryGain.connect(this.masterGain);

      if (isDistortionOn) {
        this.bus.connect(this.distortionNode);
        this.distortionNode.connect(this.distortionGain);
        this.distortionGain.connect(this.masterGain);
      }

      if (isEchoOn) {
        this.bus.connect(this.delayNode);
        if (this.delayWetGain) {
          this.delayWetGain.connect(this.masterGain);
        } else if (this.delayGain) {
          this.delayGain.connect(this.masterGain);
        }
      }

      if (isReverbOn) {
        this.bus.connect(this.convolverNode);
        this.convolverNode.connect(this.reverbGain);
        this.reverbGain.connect(this.masterGain);
      }

      this._applyHqParams();
    }

    flushEffects() {
      if (!this.graphInitialized || !this.ctx) return;
      try {
        if (this.delayNode) {
          const dt = this.delayNode.delayTime.value;
          const fb = this.delayFeedback ? this.delayFeedback.gain.value : 0.35;
          try {
            this.delayNode.disconnect();
            if (this.delayFeedback) this.delayFeedback.disconnect();
          } catch (e) {}
          this.delayNode = this.ctx.createDelay(1.0);
          this.delayNode.delayTime.value = dt;
          this.delayFeedback = this.ctx.createGain();
          this.delayFeedback.gain.value = fb;
          this.delayNode.connect(this.delayFeedback);
          this.delayFeedback.connect(this.delayNode);
          if (this.delayGain) this.delayNode.connect(this.delayGain);
        }
        if (this.convolverNode) {
          try {
            this.convolverNode.disconnect();
          } catch (e) {}
          this.convolverNode = this.ctx.createConvolver();
          this.convolverNode.buffer = this._createReverbImpulse(this.ctx);
          if (this.reverbGain) this.convolverNode.connect(this.reverbGain);
        }
        this._routingState = null;
        this._updateRouting();
      } catch (e) {}
    }


    setHqEnabled(enabled) {
      this.hqEnabled = enabled;
      if (this.graphInitialized) {
        this._updateRouting();
        this._applyHqParams();
      }
    }

    setHqSettings(settings) {
      Object.assign(this.hqSettings, settings);
      if (this.graphInitialized) this._applyHqParams();
    }

    _applyHqParams() {
      if (!this.hqCompressor) return;

      if (!this.hqEnabled) {
        const ctx = this.ctx;
        if (ctx) {
          if (this.hqBass) this.hqBass.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
          if (this.hqVocal) this.hqVocal.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
          if (this.hqAir) this.hqAir.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
        }
        return;
      }

      let baseBass = 0, baseVocal = 0, baseAir = 0;
      let satAmount = 0;

      this.hqCompressor.threshold.value = -12;
      this.hqCompressor.knee.value = 10;
      this.hqCompressor.ratio.value = 1.5;
      this.hqCompressor.attack.value = 0.01;
      this.hqCompressor.release.value = 0.1;

      switch (this.hqSettings.engine) {
        case 'hqmusic-3':
          satAmount = 0.5;
          break;
        case 'glyphs-7B':
          satAmount = 0.2;
          baseAir = 2.5;
          this.hqAir.frequency.value = 9000;
          break;
        case 'fyro1.1':
          satAmount = 0.2;
          baseBass = 3.0;
          this.hqBass.frequency.value = 80;
          this.hqCompressor.ratio.value = 2.0;
          break;
      }

      this.hqSaturation.curve = this._makeHarmonicCurve(satAmount);

      this.hqBass.gain.value = Math.max(-4, Math.min(4, baseBass + (this.hqSettings.bass * 0.08)));
      this.hqVocal.gain.value = Math.max(-4, Math.min(4, baseVocal + (this.hqSettings.vocal * 0.08)));
      this.hqAir.gain.value = Math.max(-4, Math.min(4, baseAir + (this.hqSettings.air * 0.08)));
    }


    setAudioSettings(settings) {
      if (settings && settings.echoDelay) {
        this.setEchoDelay(settings.echoDelay);
      }
      Object.assign(this.audioSettings, settings);
      this.applySettings();
    }

    setEchoDelay(options = {}) {
      if (!this.echoDelaySettings) {
        this.echoDelaySettings = { enabled: false, delayTimeMs: 300, feedback: 0.35, mix: 0.0 };
      }
      if (typeof options.enabled === 'boolean') this.echoDelaySettings.enabled = options.enabled;
      if (typeof options.delayTimeMs === 'number') {
        this.echoDelaySettings.delayTimeMs = Math.max(10, Math.min(1500, options.delayTimeMs));
      }
      if (typeof options.feedback === 'number') {
        this.echoDelaySettings.feedback = Math.max(0, Math.min(0.9, options.feedback));
      }
      if (typeof options.mix === 'number') {
        this.echoDelaySettings.mix = Math.max(0, Math.min(1.0, options.mix));
      }

      this.audioSettings.echoDelay = { ...this.echoDelaySettings };

      const timeSec = this.echoDelaySettings.delayTimeMs / 1000;
      const fb = this.echoDelaySettings.feedback;
      const wet = this.echoDelaySettings.enabled ? this.echoDelaySettings.mix : 0.0;
      const dry = this.echoDelaySettings.enabled ? (1.0 - wet * 0.3) : 1.0;

      if (this.delayNode && this.delayNode.delayTime) {
        if (this.ctx && this.delayNode.delayTime.setTargetAtTime) {
          this.delayNode.delayTime.setTargetAtTime(timeSec, this.ctx.currentTime, 0.02);
        } else {
          this.delayNode.delayTime.value = timeSec;
        }
      }
      if (this.delayTap2Node && this.delayTap2Node.delayTime) {
        const tap2Sec = Math.min(1.45, timeSec * 1.5);
        if (this.ctx && this.delayTap2Node.delayTime.setTargetAtTime) {
          this.delayTap2Node.delayTime.setTargetAtTime(tap2Sec, this.ctx.currentTime, 0.02);
        } else {
          this.delayTap2Node.delayTime.value = tap2Sec;
        }
      }
      if (this.delayFeedbackGain && this.delayFeedbackGain.gain) {
        if (this.ctx && this.delayFeedbackGain.gain.setTargetAtTime) {
          this.delayFeedbackGain.gain.setTargetAtTime(fb, this.ctx.currentTime, 0.02);
        } else {
          this.delayFeedbackGain.gain.value = fb;
        }
      }
      if (this.delayWetGain && this.delayWetGain.gain) {
        if (this.ctx && this.delayWetGain.gain.setTargetAtTime) {
          this.delayWetGain.gain.setTargetAtTime(wet, this.ctx.currentTime, 0.02);
        } else {
          this.delayWetGain.gain.value = wet;
        }
      }
      if (this.delayDryGain && this.delayDryGain.gain) {
        if (this.ctx && this.delayDryGain.gain.setTargetAtTime) {
          this.delayDryGain.gain.setTargetAtTime(dry, this.ctx.currentTime, 0.02);
        } else {
          this.delayDryGain.gain.value = dry;
        }
      }

      if (this.graphInitialized) this._updateRouting();
      return { ...this.echoDelaySettings };
    }

    startSleepCosineFade(durationMs = 5000, tailSilenceMs = 800) {
      if (this._sleepFadeTimer) {
        clearInterval(this._sleepFadeTimer);
        this._sleepFadeTimer = null;
      }
      if (this._sleepTailTimer) {
        clearTimeout(this._sleepTailTimer);
        this._sleepTailTimer = null;
      }

      if (!this.sleepFadeGain || durationMs <= 0) {
        if (this._attachedElement) {
          try { this._attachedElement.pause(); } catch (_) {}
        }
        this.cancelSleepFade();
        return Promise.resolve(true);
      }

      const totalSteps = Math.max(10, Math.floor(durationMs / 30));
      const stepInterval = durationMs / totalSteps;
      let step = 0;

      return new Promise((resolve) => {
        this._sleepFadeTimer = setInterval(() => {
          step++;
          const progress = Math.min(1.0, step / totalSteps);
          // Equal-power cosine fade curve: cos(progress * PI / 2) -> 1.0 down to 0.0
          const currentGain = Math.cos(progress * Math.PI * 0.5);

          if (this.sleepFadeGain && this.sleepFadeGain.gain) {
            if (this.ctx && this.sleepFadeGain.gain.setValueAtTime) {
              this.sleepFadeGain.gain.setValueAtTime(currentGain, this.ctx.currentTime);
            } else {
              this.sleepFadeGain.gain.value = currentGain;
            }
          }

          if (progress >= 1.0) {
            clearInterval(this._sleepFadeTimer);
            this._sleepFadeTimer = null;

            // Tail silence before pausing playback
            this._sleepTailTimer = setTimeout(() => {
              this._sleepTailTimer = null;
              if (this._attachedElement) {
                try { this._attachedElement.pause(); } catch (_) {}
              }
              // Reset sleepFadeGain back to 1.0 for future playback
              if (this.sleepFadeGain && this.sleepFadeGain.gain) {
                if (this.ctx && this.sleepFadeGain.gain.setValueAtTime) {
                  this.sleepFadeGain.gain.setValueAtTime(1.0, this.ctx.currentTime);
                } else {
                  this.sleepFadeGain.gain.value = 1.0;
                }
              }
              resolve(true);
            }, Math.max(0, tailSilenceMs));
          }
        }, stepInterval);
      });
    }

    cancelSleepFade() {
      if (this._sleepFadeTimer) {
        clearInterval(this._sleepFadeTimer);
        this._sleepFadeTimer = null;
      }
      if (this._sleepTailTimer) {
        clearTimeout(this._sleepTailTimer);
        this._sleepTailTimer = null;
      }
      if (this.sleepFadeGain && this.sleepFadeGain.gain) {
        if (this.ctx && this.sleepFadeGain.gain.setValueAtTime) {
          this.sleepFadeGain.gain.setValueAtTime(1.0, this.ctx.currentTime);
        } else {
          this.sleepFadeGain.gain.value = 1.0;
        }
      }
    }

    setEq(eq) {
      if (!eq) return;
      if (!this.audioSettings.eq) this.audioSettings.eq = { low: 0, mid: 0, high: 0 };
      const clamp = v => Math.max(-12, Math.min(12, typeof v === 'number' ? v : 0));
      if (eq.low !== undefined) this.audioSettings.eq.low = clamp(eq.low);
      if (eq.mid !== undefined) this.audioSettings.eq.mid = clamp(eq.mid);
      if (eq.high !== undefined) this.audioSettings.eq.high = clamp(eq.high);
      if (this.eqLow) this.eqLow.gain.value = this.audioSettings.eq.low;
      if (this.eqMid) this.eqMid.gain.value = this.audioSettings.eq.mid;
      if (this.eqHigh) this.eqHigh.gain.value = this.audioSettings.eq.high;
      if (this.graphInitialized) this._updateRouting();
    }

    setEqBands(gains) {
      if (!Array.isArray(gains)) return;
      if (!Array.isArray(this.audioSettings.eqBands)) {
        this.audioSettings.eqBands = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      }
      const clamp = v => Math.max(-12, Math.min(12, typeof v === 'number' ? v : 0));
      for (let i = 0; i < 10; i++) {
        const val = clamp(gains[i]);
        this.audioSettings.eqBands[i] = val;
        if (this.eqBands && this.eqBands[i]) {
          if (this.ctx && this.eqBands[i].gain.setTargetAtTime) {
            this.eqBands[i].gain.setTargetAtTime(val, this.ctx.currentTime, 0.02);
          } else {
            this.eqBands[i].gain.value = val;
          }
        }
      }
      if (this.graphInitialized) this._updateRouting();
    }

    _connectAuxToDeckB() {
      if (!this.ctx || !this.deckBGain || !this._auxAudioElement) return false;
      try {
        if (!this.auxMediaSource) {
          this.auxMediaSource = this.ctx.createMediaElementSource(this._auxAudioElement);
        } else {
          try { this.auxMediaSource.disconnect(); } catch (_) {}
        }
        this.auxMediaSource.connect(this.deckBGain);
        return true;
      } catch (e) {
        console.warn('[AudioEngine] _connectAuxToDeckB notice:', e);
        return false;
      }
    }

    attachAuxAudio(auxEl) {
      if (!auxEl) return false;
      this._auxAudioElement = auxEl;

      // Defer MediaElementSource creation/connection until primary graph is initialized
      if (!this.graphInitialized || !this.ctx || !this.deckBGain) {
        return true;
      }

      return this._connectAuxToDeckB();
    }

    _getOrCreateStemSource(el) {
      if (!el || !this.ctx || typeof this.ctx.createMediaElementSource !== 'function') return null;
      if (this._stemElementSources && this._stemElementSources.has(el)) {
        return this._stemElementSources.get(el);
      }
      const source = this.ctx.createMediaElementSource(el);
      if (this._stemElementSources) {
        this._stemElementSources.set(el, source);
      }
      return source;
    }

    _syncStemElementVolume(el) {
      if (!el) return;
      const rawVol = this.isMuted ? 0 : Math.max(0, Math.min(1, Number.isFinite(this.volume) ? this.volume : 0.85));
      const vol = Number.isFinite(this.appliedElementVolume)
        ? this.appliedElementVolume
        : (rawVol <= 0 ? 0 : Math.pow(rawVol, 1.8));
      try {
        el.volume = vol;
        el.muted = this.graphInitialized ? false : !!this.isMuted;
      } catch (_) {}
    }

    _syncStemPlaybackSettings(preservesPitch, playbackRate) {
      const hasRate = typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0;
      for (const el of [this._stemVocalsElement, this._stemInstrumentalElement]) {
        if (!el) continue;
        try {
          if (typeof preservesPitch === 'boolean') {
            el.preservesPitch = preservesPitch;
            el.webkitPreservesPitch = preservesPitch;
            el.mozPreservesPitch = preservesPitch;
          }
          if (hasRate) {
            el.playbackRate = playbackRate;
          }
        } catch (_) {}
      }
    }

    _connectStemElements() {
      if (!this.ctx || !this.stemVocalsGain || !this.stemInstrumentalGain) {
        return { ok: false, connected: false, vocalsConnected: false, instrumentalConnected: false, deferred: true };
      }

      if (this._stemVocalsSource) {
        try { this._stemVocalsSource.disconnect(); } catch (_) {}
        this._stemVocalsSource = null;
      }
      if (this._stemInstrumentalSource) {
        try { this._stemInstrumentalSource.disconnect(); } catch (_) {}
        this._stemInstrumentalSource = null;
      }

      let vocalsConnected = false;
      let instrumentalConnected = false;
      try {
        if (this._stemVocalsElement) {
          this._stemVocalsSource = this._getOrCreateStemSource(this._stemVocalsElement);
          if (this._stemVocalsSource) {
            this._stemVocalsSource.connect(this.stemVocalsGain);
            vocalsConnected = true;
          }
          this._syncStemElementVolume(this._stemVocalsElement);
        }
        if (this._stemInstrumentalElement) {
          this._stemInstrumentalSource = this._getOrCreateStemSource(this._stemInstrumentalElement);
          if (this._stemInstrumentalSource) {
            this._stemInstrumentalSource.connect(this.stemInstrumentalGain);
            instrumentalConnected = true;
          }
          this._syncStemElementVolume(this._stemInstrumentalElement);
        }
        if (this._attachedElement) {
          const pp = typeof this._attachedElement.preservesPitch === 'boolean'
            ? this._attachedElement.preservesPitch
            : (this.audioSettings.speedPitch === 1.0 && this.audioSettings.pitch === 0);
          this._syncStemPlaybackSettings(pp, this._attachedElement.playbackRate);
        } else {
          const s = this.audioSettings;
          const pp = s.speedPitch === 1.0 && s.pitch === 0;
          const rate = pp ? s.speed : s.speedPitch * Math.pow(2, s.pitch / 12);
          this._syncStemPlaybackSettings(pp, rate);
        }
        return {
          ok: true,
          connected: vocalsConnected || instrumentalConnected,
          vocalsConnected,
          instrumentalConnected,
          deferred: false
        };
      } catch (e) {
        console.warn('[AudioEngine] _connectStemElements notice:', e);
        this.detachStemElements();
        return { ok: false, connected: false, vocalsConnected: false, instrumentalConnected: false, error: e };
      }
    }

    attachStemElements(vocalsEl, instEl) {
      if ((vocalsEl && (vocalsEl === this._attachedElement || vocalsEl === this._auxAudioElement)) ||
          (instEl && (instEl === this._attachedElement || instEl === this._auxAudioElement)) ||
          (vocalsEl && instEl && vocalsEl === instEl)) {
        return { ok: false, connected: false, reason: 'invalid-stem-element' };
      }

      if (this._stemVocalsSource && this._stemVocalsElement !== vocalsEl) {
        try { this._stemVocalsSource.disconnect(); } catch (_) {}
        this._stemVocalsSource = null;
      }
      if (this._stemInstrumentalSource && this._stemInstrumentalElement !== instEl) {
        try { this._stemInstrumentalSource.disconnect(); } catch (_) {}
        this._stemInstrumentalSource = null;
      }

      this._stemVocalsElement = vocalsEl || null;
      this._stemInstrumentalElement = instEl || null;

      if (this._stemVocalsElement) this._syncStemElementVolume(this._stemVocalsElement);
      if (this._stemInstrumentalElement) this._syncStemElementVolume(this._stemInstrumentalElement);

      if (!this.graphInitialized || !this.ctx || !this.stemVocalsGain || !this.stemInstrumentalGain) {
        const s = this.audioSettings;
        const pp = this._attachedElement && typeof this._attachedElement.preservesPitch === 'boolean'
          ? this._attachedElement.preservesPitch
          : (s.speedPitch === 1.0 && s.pitch === 0);
        this._syncStemPlaybackSettings(pp);
        return { ok: true, connected: false, vocalsConnected: false, instrumentalConnected: false, deferred: true };
      }

      return this._connectStemElements();
    }

    detachStemElements() {
      if (this._stemVocalsSource) {
        try { this._stemVocalsSource.disconnect(); } catch (_) {}
        this._stemVocalsSource = null;
      }
      if (this._stemInstrumentalSource) {
        try { this._stemInstrumentalSource.disconnect(); } catch (_) {}
        this._stemInstrumentalSource = null;
      }
      this._stemVocalsElement = null;
      this._stemInstrumentalElement = null;
      this.resetStemMixToOriginal(0);
    }

    setStemMixGains({ original, vocals, instrumental } = {}, rampSec = 0.03) {
      const safeRamp = this._finiteClamp(Number(rampSec), 0, 2, 0.03);
      const applyStemGain = (node, targetVal) => {
        if (!node || !node.gain || targetVal === undefined) return;
        const clamped = this._finiteClamp(Number(targetVal), 0, 2, node.gain.value);
        const param = node.gain;
        const ctxActive = this.ctx && this.ctx.state !== 'suspended' && this.ctx.state !== 'closed';
        if (ctxActive && safeRamp > 0 &&
            typeof param.cancelScheduledValues === 'function' &&
            typeof param.setValueAtTime === 'function' &&
            typeof param.linearRampToValueAtTime === 'function') {
          const t = Number.isFinite(this.ctx.currentTime) ? this.ctx.currentTime : 0;
          const current = Number.isFinite(param.value) ? param.value : clamped;
          param.cancelScheduledValues(t);
          param.setValueAtTime(current, t);
          param.linearRampToValueAtTime(clamped, t + safeRamp);
        } else if (this.ctx && typeof param.cancelScheduledValues === 'function' &&
                   typeof param.setValueAtTime === 'function') {
          const t = Number.isFinite(this.ctx.currentTime) ? this.ctx.currentTime : 0;
          param.cancelScheduledValues(t);
          param.setValueAtTime(clamped, t);
        } else {
          param.value = clamped;
        }
      };

      applyStemGain(this.stemOriginalGain, original);
      applyStemGain(this.stemVocalsGain, vocals);
      applyStemGain(this.stemInstrumentalGain, instrumental);

      return {
        original: this.stemOriginalGain ? this.stemOriginalGain.gain.value : 1.0,
        vocals: this.stemVocalsGain ? this.stemVocalsGain.gain.value : 0.0,
        instrumental: this.stemInstrumentalGain ? this.stemInstrumentalGain.gain.value : 0.0
      };
    }

    resetStemMixToOriginal(rampSec = 0.03) {
      return this.setStemMixGains({ original: 1.0, vocals: 0.0, instrumental: 0.0 }, rampSec);
    }

    getStemNodes() {
      return Object.freeze({
        originalGain: this.stemOriginalGain,
        vocalsGain: this.stemVocalsGain,
        instrumentalGain: this.stemInstrumentalGain,
        sumBus: this.stemSumBus,
        vocalsSource: this._stemVocalsSource,
        instrumentalSource: this._stemInstrumentalSource,
        vocalsElement: this._stemVocalsElement,
        instrumentalElement: this._stemInstrumentalElement
      });
    }

    setDeckGains({ deckA, deckB, rampMs = 0 } = {}) {
      if (!this.ctx) return { deckA: 1.0, deckB: 0.0 };
      const t = this.ctx.currentTime;
      const duration = Math.max(0, Number(rampMs) || 0) / 1000;

      const applyGain = (node, targetVal) => {
        if (!node || typeof targetVal !== 'number' || isNaN(targetVal)) return;
        const clamped = Math.max(0, Math.min(1, targetVal));
        if (duration > 0 && typeof node.gain.linearRampToValueAtTime === 'function') {
          node.gain.cancelScheduledValues(t);
          node.gain.setValueAtTime(node.gain.value, t);
          node.gain.linearRampToValueAtTime(clamped, t + duration);
        } else if (typeof node.gain.setValueAtTime === 'function') {
          node.gain.cancelScheduledValues(t);
          node.gain.setValueAtTime(clamped, t);
        } else {
          node.gain.value = clamped;
        }
      };

      if (deckA !== undefined) applyGain(this.deckAGain, deckA);
      if (deckB !== undefined) applyGain(this.deckBGain, deckB);

      return {
        deckA: this.deckAGain ? this.deckAGain.gain.value : 1.0,
        deckB: this.deckBGain ? this.deckBGain.gain.value : 0.0
      };
    }

    _setParamSafe(param, value, rampSec = 0) {
      if (!param || !this.ctx) return;
      const safe = this._finiteClamp(value, -1e6, 1e6, 0);
      const t = this.ctx.currentTime;
      if (rampSec > 0 && typeof param.setTargetAtTime === 'function') {
        param.setTargetAtTime(safe, t, rampSec);
      } else if (typeof param.setValueAtTime === 'function') {
        param.setValueAtTime(safe, t);
      } else {
        param.value = safe;
      }
    }

    configureDeck(deckId = 'A', config = {}) {
      const id = String(deckId || 'A').toUpperCase() === 'B' ? 'B' : 'A';
      const rgNode = id === 'B' ? this.deckBReplayGain : this.deckAReplayGain;
      const eqChain = id === 'B' ? this.deckBEq : this.deckAEq;
      const outNode = id === 'B' ? this.deckBOutputGain : this.deckAOutputGain;

      if (config.replayGainDb !== undefined && rgNode) {
        this._setParamSafe(rgNode.gain, this._dbToLinear(config.replayGainDb, -60, 24), 0.02);
      }
      if (config.outputGainDb !== undefined && outNode) {
        this._setParamSafe(outNode.gain, this._dbToLinear(config.outputGainDb, -60, 24), 0.02);
      }
      if (config.eq && eqChain) {
        if (config.eq.low !== undefined) this._setParamSafe(eqChain.low.gain, this._finiteClamp(config.eq.low, -24, 24, 0), 0.02);
        if (config.eq.mid !== undefined) this._setParamSafe(eqChain.mid.gain, this._finiteClamp(config.eq.mid, -24, 24, 0), 0.02);
        if (config.eq.high !== undefined) this._setParamSafe(eqChain.high.gain, this._finiteClamp(config.eq.high, -24, 24, 0), 0.02);
      }
      if (Array.isArray(config.eqBands) && eqChain && Array.isArray(eqChain.bands)) {
        for (let i = 0; i < eqChain.bands.length && i < config.eqBands.length; i++) {
          this._setParamSafe(eqChain.bands[i].gain, this._finiteClamp(config.eqBands[i], -24, 24, 0), 0.02);
        }
      }
      return { deckId: id, configured: Boolean(rgNode || eqChain || outNode) };
    }

    setReplayGainDb(db, deckId = 'A') {
      if (this._disposed) return false;
      return this.configureDeck(deckId, { replayGainDb: db });
    }

    setTubeWarmth({ enabled = false, drive = 0.35, mix = 0.35 } = {}) {
      if (this._disposed || !this.tubeWarmth || !this.ctx) return false;
      const on = Boolean(enabled);
      const safeDrive = this._finiteClamp(drive, 0, 1, 0.35);
      const safeMix = on ? this._finiteClamp(mix, 0, 1, 0.35) : 0;
      this.tubeWarmth.shaper.curve = this._makeTubeWarmthCurve(safeDrive);
      this._setParamSafe(this.tubeWarmth.dryGain.gain, 1 - safeMix, 0.02);
      this._setParamSafe(this.tubeWarmth.wetGain.gain, safeMix, 0.02);
      return true;
    }

    setBassEnhancer({ enabled = false, gainDb = 0, frequency = 85 } = {}) {
      if (this._disposed || !this.bassEnhancer || !this.ctx) return false;
      const on = Boolean(enabled);
      const safeGain = on ? this._finiteClamp(gainDb, -12, 12, 0) : 0;
      const safeFreq = this._finiteClamp(frequency, 30, 250, 85);
      this._setParamSafe(this.bassEnhancer.filter.gain, safeGain, 0.02);
      this._setParamSafe(this.bassEnhancer.filter.frequency, safeFreq, 0.02);
      return true;
    }

    setParametricEq(deckId = 'A', config = {}) {
      if (this._disposed || !this.ctx) return false;
      const id = String(deckId || 'A').toUpperCase() === 'B' ? 'B' : 'A';
      const peq = id === 'B' ? this.deckBParametricEq : this.deckAParametricEq;
      if (!peq || !peq.input || !peq.output) return false;

      // Disconnect previous chain to avoid orphan nodes
      try { peq.input.disconnect(); } catch (_) {}
      for (const f of peq.filters) {
        try { f.disconnect(); } catch (_) {}
      }
      peq.filters = [];

      const enabled = Boolean(config && config.enabled);
      const bands = enabled && Array.isArray(config.bands) ? config.bands : [];
      if (!enabled || bands.length === 0) {
        peq.input.connect(peq.output);
        return true;
      }

      const typeMap = {
        PK: 'peaking',
        LSC: 'lowshelf',
        HSC: 'highshelf',
        HP: 'highpass',
        LP: 'lowpass',
        peaking: 'peaking',
        lowshelf: 'lowshelf',
        highshelf: 'highshelf',
        highpass: 'highpass',
        lowpass: 'lowpass'
      };

      let prev = peq.input;
      for (const band of bands) {
        if (!band || typeof band !== 'object') continue;
        const filter = this.ctx.createBiquadFilter();
        const rawType = String(band.type || 'PK');
        filter.type = typeMap[rawType] || typeMap[rawType.toUpperCase()] || 'peaking';
        filter.frequency.value = this._finiteClamp(band.frequency ?? band.freq, 20, 20000, 1000);
        filter.Q.value = this._finiteClamp(band.Q ?? band.q, 0.1, 18, 1.0);
        filter.gain.value = this._finiteClamp(band.gain, -24, 24, 0);
        prev.connect(filter);
        peq.filters.push(filter);
        prev = filter;
      }
      prev.connect(peq.output);
      return true;
    }

    setCompressor({ enabled = false, threshold = -18, ratio = 4, attack = 0.01, release = 0.15, knee = 6, makeupGainDb = 0 } = {}) {
      if (this._disposed || !this.standaloneCompressor || !this.compressorMakeupGain || !this.ctx) return false;
      this._compressorSettings = { enabled: Boolean(enabled), threshold, ratio, attack, release, knee, makeupGainDb };
      const on = Boolean(enabled);
      if (!on) {
        this._setParamSafe(this.standaloneCompressor.threshold, 0, 0.02);
        this._setParamSafe(this.standaloneCompressor.ratio, 1, 0.02);
        this._setParamSafe(this.compressorMakeupGain.gain, 1.0, 0.02);
        return true;
      }
      this._setParamSafe(this.standaloneCompressor.threshold, this._finiteClamp(threshold, -60, 0, -18), 0.02);
      this._setParamSafe(this.standaloneCompressor.ratio, this._finiteClamp(ratio, 1, 20, 4), 0.02);
      this._setParamSafe(this.standaloneCompressor.attack, this._finiteClamp(attack, 0.001, 1, 0.01), 0.02);
      this._setParamSafe(this.standaloneCompressor.release, this._finiteClamp(release, 0.01, 1, 0.15), 0.02);
      this._setParamSafe(this.standaloneCompressor.knee, this._finiteClamp(knee, 0, 40, 6), 0.02);
      this._setParamSafe(this.compressorMakeupGain.gain, this._dbToLinear(makeupGainDb, -24, 24), 0.02);
      return true;
    }

    setCompressorEnabled(enabled) {
      return this.setCompressor({ ...(this._compressorSettings || {}), enabled: Boolean(enabled) });
    }

    setCrossfeed({ enabled = false, level = 0.3 } = {}) {
      if (this._disposed || !this.crossfeed || !this.ctx) return false;
      const on = Boolean(enabled);
      const safeLevel = on ? this._finiteClamp(level, 0, 1, 0.3) : 0;
      const dry = 1 - safeLevel * 0.5;
      const wet = safeLevel * 0.5;
      if (this.crossfeed.dryL && this.crossfeed.dryL.gain) this._setParamSafe(this.crossfeed.dryL.gain, dry, 0.02);
      if (this.crossfeed.dryR && this.crossfeed.dryR.gain) this._setParamSafe(this.crossfeed.dryR.gain, dry, 0.02);
      if (this.crossfeed.crossLtoR && this.crossfeed.crossLtoR.gain) this._setParamSafe(this.crossfeed.crossLtoR.gain, wet, 0.02);
      if (this.crossfeed.crossRtoL && this.crossfeed.crossRtoL.gain) this._setParamSafe(this.crossfeed.crossRtoL.gain, wet, 0.02);
      return true;
    }

    fadePlayPause(targetGain = 1.0, durationMs = 100) {
      if (this._disposed || !this.fadeGain || !this.ctx) return false;
      const normalizedTarget = typeof targetGain === 'boolean' ? (targetGain ? 1 : 0) : targetGain;
      const safeTarget = this._finiteClamp(normalizedTarget, 0, 1, 1.0);
      const durSec = this._finiteClamp(durationMs, 0, 2000, 100) / 1000;
      const t = this.ctx.currentTime;
      if (durSec > 0 && typeof this.fadeGain.gain.linearRampToValueAtTime === 'function') {
        this.fadeGain.gain.cancelScheduledValues(t);
        this.fadeGain.gain.setValueAtTime(this.fadeGain.gain.value, t);
        this.fadeGain.gain.linearRampToValueAtTime(safeTarget, t + durSec);
      } else {
        this._setParamSafe(this.fadeGain.gain, safeTarget, 0);
      }
      return true;
    }

    getFadeCoordinator() {
      return {
        fadeGain: this.fadeGain,
        sleepFadeGain: this.sleepFadeGain,
        fadePlayPause: (targetGain, durationMs) => this.fadePlayPause(targetGain, durationMs)
      };
    }

    getPreDspAnalyser(deckId = 'A') {
      return String(deckId || 'A').toUpperCase() === 'B'
        ? this.skipSilenceAnalyserB
        : this.skipSilenceAnalyserA;
    }

    getOutputProtectionStats() {
      const node = this.outputProtection || this.normLimiter;
      if (!node) return { active: false, reductionDb: 0 };
      return {
        active: true,
        threshold: node.threshold ? node.threshold.value : -2,
        ratio: node.ratio ? node.ratio.value : 20,
        reductionDb: typeof node.reduction === 'number' ? node.reduction : 0
      };
    }

    setVolume(volume, isMuted) {
      this.volume = volume;
      this.isMuted = isMuted;
      this._applyMasterVolume();
    }

    applySettings(audioElement) {
      const s = this.audioSettings;

      if (audioElement) {
        let nextPreservesPitch;
        let nextPlaybackRate;
        if (s.speedPitch !== 1.0 || s.pitch !== 0) {
          nextPreservesPitch = false;
          const pitchMultiplier = Math.pow(2, s.pitch / 12);
          nextPlaybackRate = s.speedPitch * pitchMultiplier;
        } else {
          nextPreservesPitch = true;
          nextPlaybackRate = s.speed;
        }
        audioElement.preservesPitch = nextPreservesPitch;
        audioElement.webkitPreservesPitch = nextPreservesPitch;
        audioElement.mozPreservesPitch = nextPreservesPitch;
        audioElement.playbackRate = nextPlaybackRate;
        this._syncStemPlaybackSettings(nextPreservesPitch, nextPlaybackRate);
      }

      if (s.eq) this.setEq(s.eq);
      if (s.eqBands) this.setEqBands(s.eqBands);

      if (this.reverbGain) this.reverbGain.gain.value = s.reverb / 100;

      if (this.delayGain) this.delayGain.gain.value = s.echo / 100;

      if (this.distortionNode && this.distortionGain) {
        if (s.distortion > 0) {
          this.distortionNode.curve = this._makeDistortionCurve(s.distortion);
          this.distortionGain.gain.value = (s.distortion / 100) * 0.75;
          if (this.dryGain) this.dryGain.gain.value = 1.0 - (s.distortion / 100) * 0.4;
        } else {
          this.distortionGain.gain.value = 0.0;
          if (this.dryGain) this.dryGain.gain.value = 1.0;
        }
      }

      if (this.graphInitialized) this._updateRouting();
      this._applyMasterVolume();
    }

    _applyMasterVolume() {
      if (this.fadeGain && this.ctx) {
        try {
          if (this.fadeGain.gain.value <= 0.01) {
            this.fadeGain.gain.cancelScheduledValues(this.ctx.currentTime);
            this.fadeGain.gain.setValueAtTime(1.0, this.ctx.currentTime);
          }
        } catch (_) {}
      }
      const rawVol = this.isMuted ? 0 : Math.max(0, Math.min(1, Number.isFinite(this.volume) ? this.volume : 0.85));
      // Pear-style exponential volume curve (hearing is logarithmic)
      const vol = rawVol <= 0 ? 0 : Math.pow(rawVol, 1.8);
      this.appliedElementVolume = vol;
      if (this._attachedElement) {
        try {
          this._attachedElement.volume = vol;
          this._attachedElement.muted = this.graphInitialized ? false : !!this.isMuted;
        } catch (_) {}
      }
      for (const stemEl of [this._stemVocalsElement, this._stemInstrumentalElement]) {
        if (!stemEl) continue;
        try {
          stemEl.volume = vol;
          stemEl.muted = this.graphInitialized ? false : !!this.isMuted;
        } catch (_) {}
      }
      if (this.masterGain) {
        this.masterGain.gain.value = this.isMuted
          ? 0
          : this._finiteClamp(this.audioSettings.volume, 0, 1, 1.0);
      }
    }

    isModified() {
      const s = this.audioSettings;
      const eqMod = s.eq ? (s.eq.low !== 0 || s.eq.mid !== 0 || s.eq.high !== 0) : false;
      const eqBandsMod = Array.isArray(s.eqBands) ? s.eqBands.some(v => v !== 0) : false;
      return s.speed !== 1.0 || s.speedPitch !== 1.0 || s.pitch !== 0 ||
        s.reverb !== 0 || s.distortion !== 0 || s.volume !== 1.0 || s.echo !== 0 || eqMod || eqBandsMod;
    }


    fadeOut(durationSec = 0.25) {
      if (this.masterGain && this.ctx) {
        const current = this.masterGain.gain.value;
        this.masterGain.gain.cancelScheduledValues(this.ctx.currentTime);
        this.masterGain.gain.setValueAtTime(Math.max(0.001, current), this.ctx.currentTime);
        this.masterGain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + durationSec);
      }
    }

    fadeIn(durationSec = 0.35) {
      if (this.masterGain && this.ctx) {
        this.masterGain.gain.cancelScheduledValues(this.ctx.currentTime);
        this.masterGain.gain.setValueAtTime(0.001, this.ctx.currentTime);
        const targetVol = (this.isMuted ? 0 : 1) * (this.audioSettings.volume || 1.0);
        this.masterGain.gain.exponentialRampToValueAtTime(
          Math.max(0.001, targetVol), this.ctx.currentTime + durationSec
        );
      }
    }


    getAnalyserNode() {
      return this.analyserNode;
    }

    setAnalyserEnabled(enabled) {
      this._analyserConnected = !!enabled;
    }

    suspendAudioContextDebounced(delayMs = 5000) {
      if (this._suspendTimer) clearTimeout(this._suspendTimer);
      this._suspendTimer = setTimeout(() => {
        this._suspendTimer = null;
        if (this.ctx && this.ctx.state === 'running') {
          this.ctx.suspend().catch(() => {});
        }
      }, delayMs);
    }

    resumeAudioContext() {
      if (this._suspendTimer) {
        clearTimeout(this._suspendTimer);
        this._suspendTimer = null;
      }
      if (this.ctx && this.ctx.state === 'suspended') {
        return this.ctx.resume().catch(() => {});
      }
    }

    setHidden(hidden) {
      if (this.analyserNode) {
        // Keep 2048 FFT resolution even when window is hidden/minimized so live BPM bass isolation (40-180Hz) stays accurate
        this.analyserNode.fftSize = 2048;
      }
      if (hidden) this.setAnalyserEnabled(false);
    }

    getFrequencyData(buffer) {
      if (!this._analyserConnected) this.setAnalyserEnabled(true);
      if (this.analyserNode) this.analyserNode.getByteFrequencyData(buffer);
    }

    getTimeDomainData(buffer) {
      if (!this._analyserConnected) this.setAnalyserEnabled(true);
      if (this.analyserNode) this.analyserNode.getByteTimeDomainData(buffer);
    }

    isSilent(thresholdDb = -50) {
      const db = this.getLevelDb();
      return db < thresholdDb;
    }

    getLevelDb() {
      if (!this.levelAnalyser) return -120;
      this.levelAnalyser.getFloatTimeDomainData(this.levelBuf);
      let sum = 0;
      for (let i = 0; i < this.levelBuf.length; i++) sum += this.levelBuf[i] * this.levelBuf[i];
      const rms = Math.sqrt(sum / this.levelBuf.length);
      return rms > 0 ? 20 * Math.log10(rms) : -120;
    }

    setSpatial8d(options = {}) {
    this.spatial8dSettings = Object.assign(this.spatial8dSettings || { enabled: false, cycleSec: 14, direction: 'cw', radius: 2.0 }, options);
    if (this.spatial8dSettings.enabled) {
      this._startSpatial8d();
    } else {
      this._stopSpatial8d();
    }
    return { ...this.spatial8dSettings };
  }

  getSpatial8dSettings() {
    return { ...this.spatial8dSettings };
  }

  _startSpatial8d() {
    if (this._spatial8dLfoX || this._spatial8dLfoZ) return;
    if (!this.spatialPanner || !this.ctx) return;

    const settings = this.spatial8dSettings || {};
    const cycleSec = Math.max(0.5, Number(settings.cycleSec) || 14);
    const freq = 1 / cycleSec;
    const radius = Math.max(0, Number(settings.radius) || 2.0);
    const dir = settings.direction === 'ccw' ? -1 : 1;

    const lfoX = this.ctx.createOscillator();
    lfoX.type = 'sine';
    lfoX.frequency.value = freq;

    const lfoZ = this.ctx.createOscillator();
    if (typeof this.ctx.createPeriodicWave === 'function' && typeof lfoZ.setPeriodicWave === 'function') {
      const real = new Float32Array([0, 1]);
      const imag = new Float32Array([0, 0]);
      lfoZ.setPeriodicWave(this.ctx.createPeriodicWave(real, imag));
    } else {
      lfoZ.type = 'sine';
    }
    lfoZ.frequency.value = freq;

    const gainX = this.ctx.createGain();
    gainX.gain.value = dir * radius;

    const gainZ = this.ctx.createGain();
    gainZ.gain.value = radius;

    lfoX.connect(gainX);
    lfoZ.connect(gainZ);

    if (this.spatialPanner.positionX) {
      gainX.connect(this.spatialPanner.positionX);
    }
    if (this.spatialPanner.positionZ) {
      gainZ.connect(this.spatialPanner.positionZ);
    }

    lfoX.start();
    lfoZ.start();

    this._spatial8dLfoX = lfoX;
    this._spatial8dLfoZ = lfoZ;
    this._spatial8dGainX = gainX;
    this._spatial8dGainZ = gainZ;
  }

  _stopSpatial8d() {
    if (this._spatial8dTimer) {
      clearInterval(this._spatial8dTimer);
      this._spatial8dTimer = null;
    }
    for (const key of ['_spatial8dLfoX', '_spatial8dLfoZ']) {
      if (this[key]) {
        try { this[key].stop(); } catch (_) {}
        try { this[key].disconnect(); } catch (_) {}
        this[key] = null;
      }
    }
    for (const key of ['_spatial8dGainX', '_spatial8dGainZ']) {
      if (this[key]) {
        try { this[key].disconnect(); } catch (_) {}
        this[key] = null;
      }
    }
    if (this.spatialPanner) {
      if (this.spatialPanner.positionX) this.spatialPanner.positionX.value = 0;
      if (this.spatialPanner.positionY) this.spatialPanner.positionY.value = 0;
      if (this.spatialPanner.positionZ) this.spatialPanner.positionZ.value = 0;
    }
  }

  setNormalizeGainDb(db) {
      if (!this.normGain || !this.ctx) return;
      this.normGain.gain.setTargetAtTime(Math.pow(10, db / 20), this.ctx.currentTime, 0.8);
    }


    isLiveStream(audioElement) {
      if (!audioElement) return false;
      const dur = audioElement.duration;
      return !isFinite(dur) || isNaN(dur);
    }


    async renderOffline(sourceBuffer, settingsOverride, hqOverride) {
      const s = settingsOverride || { ...this.audioSettings };
      const hq = hqOverride || { ...this.hqSettings };
      const useHq = this.hqEnabled;

      const speedFactor = (s.speedPitch !== 1.0 || s.pitch !== 0)
        ? s.speedPitch * Math.pow(2, s.pitch / 12)
        : s.speed;
      const outputLength = Math.ceil(sourceBuffer.length / Math.max(0.1, speedFactor));

      const offline = new OfflineAudioContext(
        sourceBuffer.numberOfChannels,
        outputLength,
        sourceBuffer.sampleRate
      );

      const src = offline.createBufferSource();
      src.buffer = sourceBuffer;
      src.playbackRate.value = speedFactor;

      const eqL = offline.createBiquadFilter(); eqL.type = 'lowshelf'; eqL.frequency.value = 200; eqL.gain.value = Math.max(-12, Math.min(12, s.eq?.low || 0));
      const eqM = offline.createBiquadFilter(); eqM.type = 'peaking'; eqM.frequency.value = 1000; eqM.Q.value = 0.9; eqM.gain.value = Math.max(-12, Math.min(12, s.eq?.mid || 0));
      const eqH = offline.createBiquadFilter(); eqH.type = 'highshelf'; eqH.frequency.value = 4000; eqH.gain.value = Math.max(-12, Math.min(12, s.eq?.high || 0));
      eqL.connect(eqM); eqM.connect(eqH);

      let offlineEqTail = eqH;
      if (Array.isArray(s.eqBands)) {
        const freqs = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
        const bands = freqs.map((f, i) => {
          const filter = offline.createBiquadFilter();
          filter.type = 'peaking';
          filter.frequency.value = f;
          filter.Q.value = 1.1;
          filter.gain.value = Math.max(-12, Math.min(12, s.eqBands[i] || 0));
          return filter;
        });
        offlineEqTail.connect(bands[0]);
        for (let i = 0; i < bands.length - 1; i++) {
          bands[i].connect(bands[i + 1]);
        }
        offlineEqTail = bands[bands.length - 1];
      }

      if (useHq) {
        const comp = offline.createDynamicsCompressor();
        comp.threshold.value = -12;
        comp.knee.value = 10;
        comp.ratio.value = hq.engine === 'fyro1.1' ? 2.0 : 1.5;
        comp.attack.value = 0.01;
        comp.release.value = 0.1;

        const bass = offline.createBiquadFilter();
        bass.type = 'lowshelf';
        bass.frequency.value = 80;
        const baseBass = hq.engine === 'fyro1.1' ? 3.0 : 0;
        bass.gain.value = Math.max(-4, Math.min(4, baseBass + (hq.bass * 0.08)));

        const vocal = offline.createBiquadFilter();
        vocal.type = 'peaking';
        vocal.frequency.value = 2500;
        vocal.Q.value = 1.2;
        vocal.gain.value = Math.max(-4, Math.min(4, hq.vocal * 0.08));

        const air = offline.createBiquadFilter();
        air.type = 'highshelf';
        air.frequency.value = 9000;
        const baseAir = hq.engine === 'glyphs-7B' ? 2.5 : 0;
        air.gain.value = Math.max(-4, Math.min(4, baseAir + (hq.air * 0.08)));

        const sat = offline.createWaveShaper();
        sat.oversample = '4x';
        const satAmount = hq.engine === 'hqmusic-3' ? 0.5 : 0.2;
        sat.curve = this._makeHarmonicCurve(satAmount);

        const limiter = offline.createDynamicsCompressor();
        limiter.threshold.value = -1;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.005;
        limiter.release.value = 0.05;

        const master = offline.createGain();
        master.gain.value = s.volume;

        src.connect(comp);
        comp.connect(bass);
        bass.connect(vocal);
        vocal.connect(air);
        air.connect(sat);
        sat.connect(limiter);
        limiter.connect(eqL);
        offlineEqTail.connect(master);
        master.connect(offline.destination);

      } else {
        const dry = offline.createGain();
        const distNode = offline.createWaveShaper();
        distNode.oversample = 'none';
        const distGain = offline.createGain();
        const delay = offline.createDelay(1.0);
        delay.delayTime.value = 0.3;
        const feedback = offline.createGain();
        feedback.gain.value = 0.35;
        const echoGain = offline.createGain();
        const conv = offline.createConvolver();
        conv.buffer = this._createReverbImpulse(offline);
        const revGain = offline.createGain();
        const master = offline.createGain();

        revGain.gain.value = s.reverb / 100;
        echoGain.gain.value = s.echo / 100;

        if (s.distortion > 0) {
          distNode.curve = this._makeDistortionCurve(s.distortion);
          distGain.gain.value = (s.distortion / 100) * 0.75;
          dry.gain.value = 1.0 - (s.distortion / 100) * 0.4;
        } else {
          distNode.curve = this._makeDistortionCurve(0);
          distGain.gain.value = 0.0;
          dry.gain.value = 1.0;
        }

        master.gain.value = s.volume;

        src.connect(eqL);

        delay.connect(feedback);
        feedback.connect(delay);

        offlineEqTail.connect(dry);
        dry.connect(master);

        offlineEqTail.connect(distNode);
        distNode.connect(distGain);
        distGain.connect(master);

        offlineEqTail.connect(delay);
        delay.connect(echoGain);
        echoGain.connect(master);

        offlineEqTail.connect(conv);
        conv.connect(revGain);
        revGain.connect(master);

        master.connect(offline.destination);
      }

      src.start(0);
      return offline.startRendering();
    }

    audioBufferToWav(buffer) {
      const numChannels = buffer.numberOfChannels;
      const sampleRate = buffer.sampleRate;
      const bitDepth = 16;

      const channels = [];
      for (let i = 0; i < numChannels; i++) {
        channels.push(buffer.getChannelData(i));
      }

      const length = channels[0].length;
      const bytesPerSample = bitDepth / 8;
      const blockAlign = numChannels * bytesPerSample;
      const dataSize = length * blockAlign;
      const headerSize = 44;
      const totalSize = headerSize + dataSize;

      const arrayBuffer = new ArrayBuffer(totalSize);
      const view = new DataView(arrayBuffer);

      const writeString = (offset, str) => {
        for (let i = 0; i < str.length; i++) {
          view.setUint8(offset + i, str.charCodeAt(i));
        }
      };

      writeString(0, 'RIFF');
      view.setUint32(4, totalSize - 8, true);
      writeString(8, 'WAVE');

      writeString(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, numChannels, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * blockAlign, true);
      view.setUint16(32, blockAlign, true);
      view.setUint16(34, bitDepth, true);

      writeString(36, 'data');
      view.setUint32(40, dataSize, true);

      let offset = 44;
      for (let i = 0; i < length; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
          const sample = Math.max(-1, Math.min(1, channels[ch][i]));
          view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
          offset += 2;
        }
      }

      return new Blob([arrayBuffer], { type: 'audio/wav' });
    }

    _safeDisconnectNode(node) {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) this._safeDisconnectNode(item);
        return;
      }
      if (typeof node.disconnect === 'function') {
        try { node.disconnect(); } catch (_) {}
        return;
      }
      if (typeof node === 'object') {
        for (const key of Object.keys(node)) {
          this._safeDisconnectNode(node[key]);
        }
      }
    }

    dispose() {
      if (this._disposePromise) return this._disposePromise;
      if (this._disposed && (!this.ctx || this.ctx.state === 'closed')) {
        return Promise.resolve();
      }

      this._disposed = true;

      if (this._suspendTimer) {
        clearTimeout(this._suspendTimer);
        this._suspendTimer = null;
      }
      if (this._sleepFadeTimer) {
        clearInterval(this._sleepFadeTimer);
        this._sleepFadeTimer = null;
      }
      if (this._sleepTailTimer) {
        clearTimeout(this._sleepTailTimer);
        this._sleepTailTimer = null;
      }
      if (this._spatial8dTimer && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(this._spatial8dTimer); } catch (_) {}
        this._spatial8dTimer = null;
      }

      for (const el of [this._attachedElement, this._auxAudioElement, this._stemVocalsElement, this._stemInstrumentalElement]) {
        try {
          if (el && typeof el.pause === 'function') el.pause();
        } catch (_) {}
      }

      if (this._attachedElement && this._audioElementListeners) {
        try {
          this._attachedElement.removeEventListener('play', this._audioElementListeners.play);
          this._attachedElement.removeEventListener('pause', this._audioElementListeners.pause);
          this._attachedElement.removeEventListener('ended', this._audioElementListeners.ended);
        } catch (_) {}
      }
      this._audioElementListeners = null;

      const now = this.ctx && typeof this.ctx.currentTime === 'number' ? this.ctx.currentTime : 0;
      for (const g of [this.fadeGain, this.sleepFadeGain]) {
        try {
          if (g && g.gain && typeof g.gain.cancelScheduledValues === 'function') {
            g.gain.cancelScheduledValues(now);
          }
        } catch (_) {}
      }

      const nodes = [
        this.mediaSource,
        this.auxMediaSource,
        this._stemVocalsSource,
        this._stemInstrumentalSource,
        this.stemOriginalGain,
        this.stemVocalsGain,
        this.stemInstrumentalGain,
        this.stemSumBus,
        this.sharedBus,
        this.deckAGain,
        this.deckBGain,
        this.deckAReplayGain,
        this.deckBReplayGain,
        this.deckAEq,
        this.deckBEq,
        this.deckAParametricEq,
        this.deckBParametricEq,
        this.deckAOutputGain,
        this.deckBOutputGain,
        this.skipSilenceAnalyserA,
        this.skipSilenceAnalyserB,
        this.eqPreGain,
        this.stdInput,
        this.hqInput,
        this.hqCompressor,
        this.hqBass,
        this.hqVocal,
        this.hqAir,
        this.hqSaturation,
        this.hqLimiter,
        this.dryGain,
        this.distortionNode,
        this.distortionGain,
        this.delayNode,
        this.delayTap2Node,
        this.delayFeedbackGain,
        this.delayWetGain,
        this.delayDryGain,
        this.convolverNode,
        this.reverbGain,
        this.eqLow,
        this.eqMid,
        this.eqHigh,
        ...(Array.isArray(this.eqBands) ? this.eqBands : []),
        this.tubeWarmth,
        this.bassEnhancer,
        this.standaloneCompressor,
        this.compressorMakeupGain,
        this.crossfeed,
        this.bus,
        this.masterGain,
        this.normGain,
        this.normLimiter,
        this.analyserNode,
        this.levelAnalyser,
        this.spatialPanner,
        this.fadeGain,
        this.sleepFadeGain
      ];

      this._safeDisconnectNode(nodes);

      this.mediaSource = null;
      this.auxMediaSource = null;
      this._attachedElement = null;
      this._stemVocalsSource = null;
      this._stemInstrumentalSource = null;
      this._stemVocalsElement = null;
      this._stemInstrumentalElement = null;
      this.stemOriginalGain = null;
      this.stemVocalsGain = null;
      this.stemInstrumentalGain = null;
      this.stemSumBus = null;
      this.sharedBus = null;
      this.deckAGain = null;
      this.deckBGain = null;
      this.deckAReplayGain = null;
      this.deckBReplayGain = null;
      this.deckAEq = null;
      this.deckBEq = null;
      this.deckAParametricEq = null;
      this.deckBParametricEq = null;
      this.deckAOutputGain = null;
      this.deckBOutputGain = null;
      this.skipSilenceAnalyserA = null;
      this.skipSilenceAnalyserB = null;
      this.tubeWarmth = null;
      this.bassEnhancer = null;
      this.standaloneCompressor = null;
      this.compressorMakeupGain = null;
      this.crossfeed = null;
      this.fadeGain = null;
      this.sleepFadeGain = null;
      this.graphInitialized = false;
      this._analyserConnected = false;

      const ctx = this.ctx;
      this.ctx = null;
      if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
        this._disposePromise = Promise.resolve()
          .then(() => ctx.close())
          .catch(() => {});
        return this._disposePromise;
      }

      this._disposePromise = Promise.resolve();
      return this._disposePromise;
    }
  }

  global.EclipseAudioEngine = EclipseAudioEngine;
  global.RiffAudioEngine = EclipseAudioEngine;

})(typeof window !== 'undefined' ? window : globalThis);
