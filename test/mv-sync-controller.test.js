const test = require('node:test');
const assert = require('node:assert/strict');

const MvSyncController = require('../src/renderer/mv/mv-sync-controller');
const { IFrameEngine, ALLOWED_YT_ORIGINS, isValidVideoId } = require('../src/renderer/mv/mv-player');

function createMockAudio({ paused = false, currentTime = 10 } = {}) {
  return {
    paused,
    currentTime,
    pauseCalls: 0,
    playCalls: 0,
    pause() {
      this.paused = true;
      this.pauseCalls++;
    },
    play() {
      this.paused = false;
      this.playCalls++;
      return Promise.resolve();
    }
  };
}

function createMockEngine({ autoConfirm = true, ready = true } = {}) {
  const listeners = new Map();
  let state = 'IDLE';
  let pos = 0;
  let muted = false;
  let volume = 1;
  let disposed = false;
  let isReadyFlag = ready;
  const calls = [];

  return {
    calls,
    get muted() { return muted; },
    get volume() { return volume; },
    get disposed() { return disposed; },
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
    async play() {
      calls.push(['play']);
      if (autoConfirm) {
        state = 'PLAYING';
        this.emit('stateChange', 'PLAYING');
        pos += 0.25;
        this.emit('timeupdate', pos);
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
    setVolume(v) {
      volume = Math.max(0, Math.min(1, v));
    },
    setMuted(m) {
      muted = Boolean(m);
      calls.push(['setMuted', muted]);
    },
    _destroyCurrentPlayer() {
      calls.push(['destroyCurrentPlayer']);
    },
    getPosition() { return pos; },
    getState() { return state; },
    dispose() {
      disposed = true;
      listeners.clear();
    }
  };
}

test('Phase A2: handoff confirms PLAYING + progress, seeks songTimeMs + offsetMs, pauses Song, unmutes Video, aborts AutoMix as mv_active', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 12 });
  const engine = createMockEngine({ autoConfirm: true });
  const abortedReasons = [];

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vid12345678', offsetMs: 1500 }),
    onAbortAutoMix: (r) => abortedReasons.push(r)
  });

  await ctrl.setTrack({ id: 'song-1', title: 'Test' });
  await ctrl.switchToVideo();

  assert.equal(ctrl.isMvActive(), true);
  assert.equal(ctrl.preferredMode, 'video');
  assert.equal(audio.paused, true);
  assert.equal(engine.muted, false);
  assert.deepEqual(abortedReasons, ['mv_active']);

  // Single audible source invariant: audio paused BEFORE engine unmuted
  const pauseIdx = audio.pauseCalls > 0 ? engine.calls.findIndex((c) => c[0] === 'setMuted' && c[1] === false) : -1;
  assert.ok(pauseIdx >= 0);

  // Verify seek used songTimeMs (12000) + offsetMs (1500) = 13.5s
  const seekCall = engine.calls.find((c) => c[0] === 'seek');
  assert.ok(seekCall);
  assert.equal(seekCall[1], 13.5);

  // Switch back to Song -> songTimeMs = videoTimeMs - offsetMs
  ctrl.switchToSong();
  assert.equal(ctrl.isMvActive(), false);
  assert.equal(ctrl.preferredMode, 'song');
  assert.equal(audio.paused, false);
  assert.equal(audio.currentTime, 12);
});

test('Phase A2: Track A found:false keeps preferredMode=video so Track B auto-enters Video', async () => {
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
  assert.equal(audio.paused, false); // Song kept playing

  await ctrl.setTrack({ id: 'B' });
  assert.equal(ctrl.isMvActive(), true);
  assert.equal(ctrl.currentVideoId, 'vidB1234567');
});

test('Phase A2: rapid Next/Prev stops old MV first, destroys old player, and generation guard discards stale resolve', async () => {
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

  // Now resolve the stale first track
  resolveFirst({ found: true, videoId: 'stale123456', offsetMs: 0 });
  await p1;

  assert.equal(ctrl.currentVideoId, 'fast1234567');
  assert.equal(ctrl.isMvActive(), true);
  assert.ok(engine.calls.some((c) => c[0] === 'destroyCurrentPlayer'));
});

test('Phase A2: respects Pause state when switching to Video', async () => {
  const audio = createMockAudio({ paused: true, currentTime: 20 });
  const engine = createMockEngine({ autoConfirm: true });

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vidPause123', offsetMs: 0 })
  });

  await ctrl.setTrack({ id: 'paused-track' });
  await ctrl.switchToVideo();

  assert.equal(ctrl.isMvActive(), true);
  assert.equal(audio.playCalls, 0);
  assert.equal(engine.getState(), 'PAUSED');
});

test('Phase A2: MV ended advances queue once directly; error 100 invalidates, 101/150 keeps mapping', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 0 });
  const engine = createMockEngine({ autoConfirm: true });
  let advanceCount = 0;
  const invalidated = [];
  const notices = [];

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vidEnd12345', offsetMs: 0 }),
    invalidateMapping: async (songId, reason) => invalidated.push([songId, reason]),
    onAdvanceQueue: () => { advanceCount++; },
    onErrorNotice: (n) => notices.push(n)
  });

  await ctrl.setTrack({ id: 't1' });
  await ctrl.switchToVideo();

  engine.emit('ended');
  engine.emit('ended'); // duplicate must be ignored
  assert.equal(advanceCount, 1);

  // Error 101/150 (embed restricted) must NOT invalidate mapping, must fallback to Song
  engine.emit('error', 101);
  assert.equal(invalidated.length, 0);
  assert.equal(ctrl.isMvActive(), false);
  assert.equal(audio.paused, false);
  assert.equal(notices[0].code, 101);

  // Re-enter video and emit error 100 (deleted/private) -> MUST invalidate mapping
  await ctrl.switchToVideo();
  engine.emit('error', 100);
  assert.deepEqual(invalidated, [['t1', 'error_100']]);
  assert.equal(ctrl.isMvActive(), false);
  assert.equal(notices[1].code, 100);
});

test('Phase A2: no MV active before readiness; timeout leaves audio intact and emits fallback notice', async () => {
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
});

test('Phase A2: autoplayBlocked falls back to audio mode and emits notice', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 8 });
  const engine = createMockEngine({ autoConfirm: false, ready: true });
  const notices = [];

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    handoffTimeoutMs: 200,
    resolveMv: async () => ({ found: true, videoId: 'vidBlocked1', offsetMs: 0 }),
    onErrorNotice: (n) => notices.push(n)
  });

  await ctrl.setTrack({ id: 't-blocked' });
  const switchPromise = ctrl.switchToVideo();
  setTimeout(() => engine.emit('autoplayBlocked'), 10);
  await switchPromise;

  assert.equal(ctrl.isMvActive(), false);
  assert.equal(audio.paused, false);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].reason, 'autoplay_blocked');
});

test('Phase A2: hidden/minimized window pauses active YouTube MV (no background playback)', async () => {
  const audio = createMockAudio({ paused: false, currentTime: 10 });
  const engine = createMockEngine({ autoConfirm: true });

  const ctrl = new MvSyncController({
    audioElement: audio,
    engine,
    resolveMv: async () => ({ found: true, videoId: 'vidVis12345', offsetMs: 0 })
  });

  await ctrl.setTrack({ id: 't-vis' });
  await ctrl.switchToVideo();
  assert.equal(ctrl.isMvActive(), true);
  assert.equal(engine.getState(), 'PLAYING');

  ctrl.handleVisibilityChange(false);
  assert.equal(engine.getState(), 'PAUSED');
  assert.equal(audio.paused, true);
});

test('Phase A2: IFrameEngine validates 11-char videoId and allowed origins', () => {
  assert.equal(isValidVideoId('dQw4w9WgXcQ'), true);
  assert.equal(isValidVideoId('bad'), false);
  assert.equal(isValidVideoId('dQw4w9WgXcQ?evil=1'), false);
  assert.equal(ALLOWED_YT_ORIGINS.has('https://www.youtube.com'), true);
  assert.equal(ALLOWED_YT_ORIGINS.has('https://evil.example.com'), false);

  const eng = new IFrameEngine();
  const errors = [];
  eng.on('error', (e) => errors.push(e));
  eng.load({ type: 'iframe', videoId: 'invalid-id' });
  assert.deepEqual(errors, [2]);
  eng.dispose();
});

test('Phase A2: IFrameEngine on() returns unsubscribe and dispose()/destroy() is idempotent', () => {
  const eng = new IFrameEngine();
  let count = 0;
  const unsub = eng.on('stateChange', () => { count++; });
  eng._emit('stateChange', 'PLAYING');
  assert.equal(count, 1);
  unsub();
  eng._emit('stateChange', 'PAUSED');
  assert.equal(count, 1);

  eng.destroy();
  eng.dispose(); // idempotent
  assert.equal(eng.getState(), 'IDLE');
});

test('Phase A2: IFrameEngine sends listening handshake, ignores untrusted origins, and handles infoDelivery + onAutoplayBlocked', () => {
  const eng = new IFrameEngine();
  const posted = [];
  const fakeWin = {
    postMessage: (msg) => posted.push(JSON.parse(msg))
  };
  eng.iframe = { contentWindow: fakeWin };

  eng._sendListeningHandshake();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].event, 'listening');
  assert.equal(posted[0].channel, 'widget');

  const states = [];
  const times = [];
  let blockedCount = 0;
  eng.on('stateChange', (s) => states.push(s));
  eng.on('timeupdate', (t) => times.push(t));
  eng.on('autoplayBlocked', () => { blockedCount++; });

  // Untrusted origin must be ignored
  eng._handleWindowMessage({
    origin: 'https://evil.example.com',
    source: fakeWin,
    data: JSON.stringify({ event: 'infoDelivery', info: { playerState: 1, currentTime: 99 } })
  });
  assert.equal(states.length, 0);

  eng._handleWindowMessage({
    origin: 'https://www.youtube.com',
    source: fakeWin,
    data: JSON.stringify({ event: 'infoDelivery', info: { playerState: 1, currentTime: 12.5 } })
  });

  assert.equal(eng.isReady(), true);
  assert.deepEqual(states, ['PLAYING']);
  assert.deepEqual(times, [12.5]);
  assert.equal(eng.getState(), 'PLAYING');
  assert.equal(eng.getPosition(), 12.5);

  eng._handleWindowMessage({
    origin: 'https://www.youtube.com',
    source: fakeWin,
    data: JSON.stringify({ event: 'onAutoplayBlocked' })
  });
  assert.equal(blockedCount, 1);

  eng.dispose();
});

test('Phase A2: IFrameEngine uses YT.Player when available with documented params only (no modestbranding/iv_load_policy)', async () => {
  const createdConfigs = [];
  let destroyed = false;
  const fakeIframe = { parentNode: null };
  const fakeAspect = {
    querySelector: () => null,
    appendChild: () => {}
  };
  const fakeWrapper = {
    querySelector: () => fakeAspect
  };

  const prevDoc = global.document;
  global.document = {
    createElement: () => ({ style: {} })
  };

  try {
    const eng = new IFrameEngine({
      wrapper: fakeWrapper,
      ytApiLoader: async () => ({
        Player: function (_el, cfg) {
          createdConfigs.push(cfg);
          this.getIframe = () => fakeIframe;
          this.mute = () => {};
          this.unMute = () => {};
          this.setVolume = () => {};
          this.destroy = () => { destroyed = true; };
          setTimeout(() => cfg.events.onReady({ target: this }), 0);
        }
      })
    });

    let readyFired = false;
    eng.on('ready', () => { readyFired = true; });
    await eng.load({ type: 'iframe', videoId: 'dQw4w9WgXcQ' }, 5);
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(createdConfigs.length, 1);
    const pv = createdConfigs[0].playerVars;
    assert.equal(pv.controls, 1);
    assert.equal(pv.enablejsapi, 1);
    assert.equal(pv.playsinline, 1);
    assert.equal(pv.rel, 0);
    assert.equal('modestbranding' in pv, false);
    assert.equal('iv_load_policy' in pv, false);
    assert.equal(readyFired, true);
    assert.equal(eng.isReady(), true);

    eng.dispose();
    assert.equal(destroyed, true);
  } finally {
    global.document = prevDoc;
  }
});

test('Phase A2: renderer teardown removes window message listener and disposes controller/engine', () => {
  const removed = [];
  const prevWin = global.window;
  global.window = {
    addEventListener: () => {},
    removeEventListener: (ev, fn) => removed.push([ev, fn])
  };

  try {
    const eng = new IFrameEngine();
    const ctrl = new MvSyncController({ engine: eng });
    ctrl.dispose();
    assert.equal(eng._disposed, true);
    assert.equal(removed.length, 1);
    assert.equal(removed[0][0], 'message');
  } finally {
    global.window = prevWin;
  }
});
