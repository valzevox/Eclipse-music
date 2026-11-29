const test = require('node:test');
const assert = require('node:assert/strict');

const MvSyncController = require('../src/renderer/mv/mv-sync-controller');
const {
  DirectVideoEngine,
  IFrameEngine,
  ALLOWED_YT_ORIGINS,
  isValidVideoId
} = require('../src/renderer/mv/mv-player');

function createMockAudio({ paused = false, currentTime = 10, playbackRate = 1 } = {}) {
  const listeners = new Map();
  return {
    paused,
    ended: false,
    currentTime,
    playbackRate,
    pauseCalls: 0,
    playCalls: 0,
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      listeners.get(ev)?.delete(fn);
    },
    emit(ev) {
      for (const fn of Array.from(listeners.get(ev) || [])) fn();
    },
    pause() {
      this.paused = true;
      this.pauseCalls++;
      this.emit('pause');
    },
    play() {
      this.paused = false;
      this.playCalls++;
      this.emit('play');
      return Promise.resolve();
    }
  };
}

function createMockEngine({ autoConfirm = true, ready = true } = {}) {
  const listeners = new Map();
  let state = 'IDLE';
  let pos = 0;
  let muted = true;
  let playbackRate = 1;
  let disposed = false;
  let isReadyFlag = ready;
  let quality = '720p';
  const calls = [];

  return {
    calls,
    get muted() { return muted; },
    get playbackRate() { return playbackRate; },
    get disposed() { return disposed; },
    get quality() { return quality; },
    isReady() { return isReadyFlag && !disposed; },
    setReady(val) {
      isReadyFlag = Boolean(val);
      if (isReadyFlag) this.emit('ready');
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    emit(ev, payload) {
      for (const fn of Array.from(listeners.get(ev) || [])) fn(payload);
    },
    async load(source, startSec) {
      calls.push(['load', source, startSec]);
      pos = startSec || 0;
      state = isReadyFlag ? 'READY' : 'LOADING';
      if (isReadyFlag) this.emit('ready');
    },
    async setQuality(q, seekSec) {
      quality = q;
      calls.push(['setQuality', q, seekSec]);
      if (Number.isFinite(seekSec)) pos = seekSec;
    },
    async play() {
      calls.push(['play']);
      if (autoConfirm) {
        state = 'PLAYING';
        this.emit('stateChange', 'PLAYING');
      }
    },
    pause() {
      calls.push(['pause']);
      state = 'PAUSED';
      this.emit('stateChange', 'PAUSED');
    },
    seek(sec) {
      calls.push(['seek', sec]);
      pos = sec;
    },
    setPlaybackRate(r) {
      playbackRate = r;
      calls.push(['setPlaybackRate', r]);
    },
    getPlaybackRate() { return playbackRate; },
    setMuted(m) {
      muted = Boolean(m);
      calls.push(['setMuted', muted]);
    },
    _destroyCurrentPlayer() {
      calls.push(['destroyCurrentPlayer']);
    },
    getPosition() { return pos; },
    setPosition(p) { pos = p; },
    getState() { return state; },
    dispose() {
      disposed = true;
      listeners.clear();
    }
  };
}

test('Master-clock sync: nativeAudio stays playing when switching to Video, video stays muted, and audio events drive video', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 12, playbackRate: 1 });
  const engine = createMockEngine({ autoConfirm: true });

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vid12345678', offsetMs: 1500 })
  });

  await ctrl.setTrack({ id: 'song-1', title: 'Test' });
  await ctrl.switchToVideo();

  assert.equal(ctrl.isMvActive(), true);
  assert.equal(ctrl.preferredMode, 'video');
  // Master clock invariant: nativeAudio NEVER pauses
  assert.equal(audio.paused, false);
  assert.equal(audio.pauseCalls, 0);
  // Video stays muted
  assert.equal(engine.muted, true);
  assert.equal(engine.getState(), 'PLAYING');

  // Initial seek used songTimeMs (12000) + offsetMs (1500) = 13.5s
  const seekCall = engine.calls.find((c) => c[0] === 'seek');
  assert.ok(seekCall);
  assert.equal(seekCall[1], 13.5);

  // nativeAudio seeked -> video follows immediately
  audio.currentTime = 30;
  audio.emit('seeked');
  assert.equal(engine.getPosition(), 31.5);

  // nativeAudio ratechange -> video follows immediately
  audio.playbackRate = 1.25;
  audio.emit('ratechange');
  assert.equal(engine.getPlaybackRate(), 1.25);

  // nativeAudio pause -> video pauses; nativeAudio play -> video plays
  audio.pause();
  assert.equal(engine.getState(), 'PAUSED');
  audio.play();
  assert.equal(engine.getState(), 'PLAYING');

  // Switch back to Song -> nativeAudio remains playing untouched
  ctrl.switchToSong();
  assert.equal(ctrl.isMvActive(), false);
  assert.equal(ctrl.preferredMode, 'song');
  assert.equal(audio.paused, false);
  ctrl.dispose();
});

test('Drift correction: >0.35s hard seeks, 0.08..0.35s nudges playbackRate (0.97..1.03), <0.08s matches audio rate', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 20, playbackRate: 1 });
  const engine = createMockEngine({ autoConfirm: true });

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vidDrift123', offsetMs: 0 })
  });

  await ctrl.setTrack({ id: 't-drift' });
  await ctrl.switchToVideo();

  // 1. Video behind by 0.20s (0.08 <= |drift| <= 0.35) -> nudge 1.03x
  engine.setPosition(19.80);
  ctrl.correctDrift();
  assert.equal(engine.getPlaybackRate(), 1.03);

  // 2. Video ahead by 0.15s -> nudge 0.97x
  engine.setPosition(20.15);
  ctrl.correctDrift();
  assert.equal(engine.getPlaybackRate(), 0.97);

  // 3. Drift within < 0.08s -> restore exact audio playbackRate
  engine.setPosition(19.96);
  ctrl.correctDrift();
  assert.equal(engine.getPlaybackRate(), 1);

  // 4. Drift > 0.35s -> hard seek to target and reset rate
  engine.setPosition(18.5);
  ctrl.correctDrift();
  assert.equal(engine.getPosition(), 20);
  assert.equal(engine.getPlaybackRate(), 1);

  ctrl.dispose();
});

test('Visibility change: hidden pauses <video> ONLY (never nativeAudio); visible re-syncs & resumes <video>', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 10 });
  const engine = createMockEngine({ autoConfirm: true });

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vidVis12345', offsetMs: 500 })
  });

  await ctrl.setTrack({ id: 't-vis' });
  await ctrl.switchToVideo();
  assert.equal(ctrl.isMvActive(), true);
  assert.equal(engine.getState(), 'PLAYING');

  // Hide window -> video pauses, nativeAudio keeps playing
  ctrl.handleVisibilityChange(false);
  assert.equal(engine.getState(), 'PAUSED');
  assert.equal(audio.paused, false);
  assert.equal(audio.pauseCalls, 0);

  // Audio advances while hidden
  audio.currentTime = 42;

  // Show window -> video seeks to 42.5s and resumes
  ctrl.handleVisibilityChange(true);
  assert.equal(engine.getPosition(), 42.5);
  assert.equal(engine.getState(), 'PLAYING');
  assert.equal(audio.paused, false);

  ctrl.dispose();
});

test('Quality switching: DirectVideoEngine fetches new quality stream and seeks to current nativeAudio position', async () => {
  const fetchedUrls = [];
  const fakeVideo = {
    id: '',
    muted: false,
    defaultMuted: false,
    playsInline: false,
    preload: '',
    controls: true,
    playbackRate: 1,
    currentTime: 0,
    paused: false,
    readyState: 1,
    style: {},
    _listeners: new Map(),
    addEventListener(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, new Set());
      this._listeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      this._listeners.get(ev)?.delete(fn);
    },
    load() {},
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; }
  };

  const prevDoc = global.document;
  global.document = {
    createElement: (tag) => (tag === 'video' ? fakeVideo : { style: {} })
  };

  try {
    const engine = new DirectVideoEngine({
      apiBase: 'http://127.0.0.1:38472',
      fetch: async (url) => {
        fetchedUrls.push(url);
        const q = new URL(url).searchParams.get('quality');
        return {
          ok: true,
          json: async () => ({
            success: true,
            videoId: 'dQw4w9WgXcQ',
            streamUrl: `/proxy?url=https%3A%2F%2Fexample.com%2F${q}.mp4`,
            qualityLabel: q,
            availableQualities: ['auto', '1080p', '720p', '480p', '360p']
          })
        };
      }
    });

    const audio = createMockAudio({ paused: false, currentTime: 25 });
    const ctrl = new MvSyncController({
      audioElement: audio,
      engine,
      resolveMv: async () => ({ found: true, videoId: 'dQw4w9WgXcQ', offsetMs: 0 })
    });

    await ctrl.setTrack({ id: 't-q' });
    await ctrl.switchToVideo();

    assert.equal(fakeVideo.muted, true);
    assert.equal(fakeVideo.playsInline, true);
    assert.equal(fakeVideo.preload, 'auto');
    assert.equal(fakeVideo.controls, false);
    assert.ok(fetchedUrls[0].includes('/api/ytm/mv-stream?videoId=dQw4w9WgXcQ&quality=720p'));

    audio.currentTime = 55;
    await ctrl.setQuality('1080p');
    assert.ok(fetchedUrls[1].includes('/api/ytm/mv-stream?videoId=dQw4w9WgXcQ&quality=1080p'));
    assert.equal(fakeVideo.currentTime, 55);
    assert.equal(fakeVideo.muted, true);

    ctrl.dispose();
  } finally {
    global.document = prevDoc;
  }
});

test('Error fallback: <video> error falls back cleanly to Song mode without interrupting nativeAudio', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 18 });
  const engine = createMockEngine({ autoConfirm: true });
  const invalidated = [];
  const notices = [];

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vidErr12345', offsetMs: 0 }),
    invalidateMapping: async (songId, reason) => invalidated.push([songId, reason]),
    onErrorNotice: (n) => notices.push(n)
  });

  await ctrl.setTrack({ id: 't-err' });
  await ctrl.switchToVideo();
  assert.equal(ctrl.isMvActive(), true);

  engine.emit('error', 'VIDEO_ERROR');
  assert.equal(ctrl.isMvActive(), false);
  assert.equal(audio.paused, false);
  assert.equal(audio.pauseCalls, 0);
  assert.equal(notices.length, 1);

  // Error 100 invalidates mapping and keeps audio playing
  await ctrl.switchToVideo();
  engine.emit('error', 100);
  assert.deepEqual(invalidated, [['t-err', 'error_100']]);
  assert.equal(ctrl.isMvActive(), false);
  assert.equal(audio.paused, false);

  ctrl.dispose();
});

test('Track A found:false keeps preferredMode=video so Track B auto-enters Video', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 5 });
  const engine = createMockEngine({ autoConfirm: true });

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async (track) => {
      if (track.id === 'A') return { found: false, reason: 'LOW_CONFIDENCE', candidates: [] };
      return { found: true, videoId: 'vidB1234567', offsetMs: 0 };
    }
  });

  await ctrl.setTrack({ id: 'A' });
  await ctrl.switchToVideo();
  assert.equal(ctrl.isMvActive(), false);
  assert.equal(ctrl.preferredMode, 'video');
  assert.equal(audio.paused, false);

  await ctrl.setTrack({ id: 'B' });
  assert.equal(ctrl.isMvActive(), true);
  assert.equal(ctrl.currentVideoId, 'vidB1234567');
  ctrl.dispose();
});

test('Rapid Next/Prev stops old MV first and generation guard discards stale resolve', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 3 });
  const engine = createMockEngine({ autoConfirm: true });
  let resolveFirst;

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: (track) => {
      if (track.id === 'slow') {
        return new Promise((r) => { resolveFirst = r; });
      }
      return Promise.resolve({ found: true, videoId: 'fast1234567', offsetMs: 0 });
    }
  });

  ctrl.preferredMode = 'video';
  const p1 = ctrl.setTrack({ id: 'slow' });
  const p2 = ctrl.setTrack({ id: 'fast' });
  await p2;

  resolveFirst({ found: true, videoId: 'stale123456', offsetMs: 0 });
  await p1;

  assert.equal(ctrl.currentVideoId, 'fast1234567');
  assert.equal(ctrl.isMvActive(), true);
  assert.ok(engine.calls.some((c) => c[0] === 'destroyCurrentPlayer'));
  ctrl.dispose();
});

test('Timeout before readiness leaves audio intact and emits fallback notice', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 15 });
  const engine = createMockEngine({ autoConfirm: false, ready: false });
  const notices = [];

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    handoffTimeoutMs: 30,
    resolveMv: async () => ({ found: true, videoId: 'vidTimeout1', offsetMs: 0 }),
    onErrorNotice: (n) => notices.push(n)
  });

  await ctrl.setTrack({ id: 't-timeout' });
  await ctrl.switchToVideo();

  assert.equal(ctrl.isMvActive(), false);
  assert.equal(audio.paused, false);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].reason, 'timeout');
  ctrl.dispose();
});

test('DirectVideoEngine & IFrameEngine validate 11-char videoId and allowed origins', () => {
  assert.equal(isValidVideoId('dQw4w9WgXcQ'), true);
  assert.equal(isValidVideoId('bad'), false);
  assert.equal(isValidVideoId('dQw4w9WgXcQ?evil=1'), false);
  assert.equal(ALLOWED_YT_ORIGINS.has('https://www.youtube.com'), true);
  assert.equal(ALLOWED_YT_ORIGINS.has('https://evil.example.com'), false);

  const direct = new DirectVideoEngine();
  const directErrors = [];
  direct.on('error', (e) => directErrors.push(e));
  direct.load({ videoId: 'invalid-id' });
  assert.deepEqual(directErrors, [2]);
  direct.dispose();

  const eng = new IFrameEngine();
  const errors = [];
  eng.on('error', (e) => errors.push(e));
  eng.load({ type: 'iframe', videoId: 'invalid-id' });
  assert.deepEqual(errors, [2]);
  eng.dispose();
});
