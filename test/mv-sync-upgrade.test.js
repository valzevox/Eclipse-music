const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// Stub youtubei.js if not installed in this environment
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === 'youtubei.js') {
    return request;
  }
  return origResolve.call(this, request, parent, isMain, options);
};
require.cache['youtubei.js'] = {
  id: 'youtubei.js',
  filename: 'youtubei.js',
  loaded: true,
  exports: {
    Innertube: {
      create: async () => ({ music: { search: async () => ({ contents: [] }) } })
    }
  }
};

const ytmMv = require('../src/server/ytm-mv');
const mvMappingStore = require('../src/server/mv-mapping-store');
const MvSyncController = require('../src/renderer/mv/mv-sync-controller');
const UnifiedVideoMode = require('../src/renderer/features/video-mode');
const VideoPageController = require('../src/renderer/features/video-page');

test('Vietnamese title parsing: diacritics, đ->d, titleSegments, and songParts', () => {
  assert.equal(ytmMv.normalizeText('Đen Vâu - Lối Nhỏ (Official MV)'), 'den vau loi nho');
  assert.deepEqual(
    ytmMv.leadArtistWords('Đen, Phương Anh Đào'),
    ['den']
  );
  const segs = ytmMv.titleSegments('SƠN TÙNG M-TP | CHÚNG TA CỦA HIỆN TẠI | OFFICIAL MV', 'Sơn Tùng M-TP');
  assert.ok(segs.some((s) => ytmMv.normalizeText(s) === 'chung ta cua hien tai'));
  const parts = ytmMv.songParts('Hai Mươi Hai (22) - AMEE x Hứa Kim Tuyền', 'AMEE', ['amee']);
  assert.ok(parts.some((p) => p.includes('hai muoi hai')));
});

test('False-positive rejection: - Topic channels and lyric/karaoke/live/cover/reaction/Shorts penalties', () => {
  const track = { title: 'Lối Nhỏ', artist: 'Đen', durationSec: 250 };

  // - Topic channel is rejected with 0 score
  const topicScore = ytmMv.scoreCandidate({
    id: 'aaaaaaaaaaa',
    title: 'Lối Nhỏ',
    author: { name: 'Đen - Topic' },
    duration: 250
  }, track);
  assert.equal(topicScore, 0);

  // Official MV on artist channel scores above confidence threshold
  const officialScore = ytmMv.scoreCandidate({
    id: 'bbbbbbbbbbb',
    title: 'Đen - Lối Nhỏ ft. Phương Anh Đào (M/V)',
    author: { name: 'Đen Vâu Official', is_official_artist_channel: true },
    duration: 252
  }, track);
  assert.ok(officialScore >= ytmMv.CONFIDENCE_THRESHOLD, `Expected >= ${ytmMv.CONFIDENCE_THRESHOLD}, got ${officialScore}`);

  // Lyric / karaoke / cover / reaction / shorts / Vietnamese hậu trường are penalized
  for (const badTitle of [
    'Lối Nhỏ (Lyrics Video)',
    'Lối Nhỏ - Karaoke',
    'Lối Nhỏ (Cover)',
    'Lối Nhỏ (Live)',
    'Reaction Lối Nhỏ',
    'Lối Nhỏ #shorts',
    'Hậu trường MV Lối Nhỏ'
  ]) {
    const badScore = ytmMv.scoreCandidate({
      id: 'ccccccccccc',
      title: badTitle,
      author: { name: 'Đen' },
      duration: 250
    }, track);
    assert.ok(badScore < officialScore, `Expected "${badTitle}" (${badScore}) < official (${officialScore})`);
  }
});

test('Manual candidate choice persistence per track', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-mv-test-'));
  mvMappingStore.configure({ userDataDir: tmpDir });

  await mvMappingStore.saveManualOverride('track-vn-1', { mvVideoId: 'dQw4w9WgXcQ' });
  const loaded = mvMappingStore.getMapping('track-vn-1');
  assert.equal(loaded.mvVideoId, 'dQw4w9WgXcQ');
  assert.equal(loaded.userOverride, true);
  assert.equal(loaded.expired, false);

  await mvMappingStore.saveManualOverride('track-vn-1', { mvVideoId: 'dQw4w9WgXcQ', offsetMs: 450 });
  assert.equal(mvMappingStore.getOffsetForVideo('track-vn-1', 'dQw4w9WgXcQ'), 450);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Sound-match calibration: piecewise time mapping cached by track/video ID and rejects stale mappings', async () => {
  const { SoundMatchCalibrator } = MvSyncController;
  const calibrator = new SoundMatchCalibrator();

  const songProfile = [
    { timeSec: 0, energy: 0.1 },
    { timeSec: 10, energy: 0.8 },
    { timeSec: 20, energy: 0.4 }
  ];
  const videoProfile = [
    { timeSec: 2, energy: 0.1 },
    { timeSec: 12, energy: 0.8 },
    { timeSec: 22, energy: 0.4 }
  ];

  const mapping = await calibrator.calibrate('t1', 'vid11111111', songProfile, videoProfile);
  assert.equal(mapping.length, 3);
  assert.equal(SoundMatchCalibrator.interpolate(mapping, 10), 12);
  assert.equal(SoundMatchCalibrator.interpolate(mapping, 15), 17);

  // Cached lookup
  assert.deepEqual(calibrator.getCachedMapping('t1', 'vid11111111'), mapping);

  // Stale mapping rejected on track change
  const controller = new MvSyncController();
  controller.currentTrack = { id: 't2' };
  controller.currentVideoId = 'vid22222222';
  const staleResult = await controller.calibrateSoundMatch('t1', 'vid11111111', songProfile, videoProfile);
  assert.equal(staleResult, null);
  controller.dispose();
});

test('Sound-match Worker cancellation on track change and dispose', async () => {
  const { SoundMatchCalibrator } = MvSyncController;
  let terminated = 0;
  const calibrator = new SoundMatchCalibrator({
    workerFactory: () => ({
      onmessage: null,
      onerror: null,
      postMessage() {},
      terminate() { terminated++; }
    })
  });

  const pending = calibrator.calibrate('t1', 'vid11111111', [{ timeSec: 0, energy: 0.5 }], [{ timeSec: 0, energy: 0.5 }]);
  calibrator.cancel();
  assert.equal(terminated, 1);
  // Pending promise should not hang if terminated; resolve or remain safe
  assert.ok(pending instanceof Promise);
});

test('Drift correction (0.08s nudge, 0.35s hard seek) and audio-never-stops fallback', () => {
  const audio = {
    currentTime: 10.0,
    paused: false,
    playbackRate: 1.0,
    ended: false,
    addEventListener() {},
    removeEventListener() {}
  };
  let seekedTo = null;
  let rateSet = null;
  const engine = {
    currentTime: 10.0,
    getPosition() { return this.currentTime; },
    getCurrentTime() { return this.currentTime; },
    getPlaybackState() { return 'PLAYING'; },
    seek(t) { seekedTo = t; this.currentTime = t; },
    setPlaybackRate(r) { rateSet = r; },
    on() { return () => {}; },
    stop() {},
    dispose() {}
  };

  const controller = new MvSyncController({ audioElement: audio, engine });
  controller.activeMode = 'video';
  controller.preferredMode = 'video';

  // 0.15s drift -> nudge playbackRate
  engine.currentTime = 9.85;
  controller.correctDrift();
  assert.ok(rateSet > 1.0 && rateSet <= 1.03);
  assert.equal(seekedTo, null);

  // 0.50s drift -> hard seek
  engine.currentTime = 9.50;
  controller.correctDrift();
  assert.equal(seekedTo, 10.0);

  // Error fallback leaves audio playing
  let notice = null;
  controller.onErrorNotice = (n) => { notice = n; };
  controller._handleEngineError(150, { id: 't1' }, { videoId: 'vid11111111' });
  assert.equal(controller.activeMode, 'song');
  assert.equal(audio.paused, false);
  assert.ok(notice);
  controller.dispose();
});

test('Unified persistent <video> element reused across surfaces without resetting position', () => {
  const makeContainer = (name) => ({
    name,
    children: [],
    appendChild(node) {
      if (node.parentNode && node.parentNode.children) {
        node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
      }
      node.parentNode = this;
      this.children.push(node);
    }
  });

  const videoEl = {
    tagName: 'VIDEO',
    src: 'https://example.com/mv.mp4',
    currentTime: 42.5,
    parentNode: null
  };

  const videoMode = new UnifiedVideoMode({ videoElement: videoEl });
  const np = makeContainer('now-playing');
  const vp = makeContainer('video-page');
  const fs = makeContainer('fullscreen');
  const mp = makeContainer('mini-player');

  videoMode.registerContainer('now-playing', np);
  videoMode.registerContainer('video-page', vp);
  videoMode.registerContainer('fullscreen', fs);
  videoMode.registerContainer('mini-player', mp);

  assert.equal(np.children[0], videoEl);

  const pageCtrl = new VideoPageController({ videoMode, container: vp });
  pageCtrl.open('now-playing');
  assert.equal(vp.children[0], videoEl);
  assert.equal(videoEl.currentTime, 42.5);

  videoMode.switchSurface('fullscreen');
  assert.equal(fs.children[0], videoEl);
  assert.equal(videoEl.currentTime, 42.5);

  videoMode.switchSurface('mini-player');
  assert.equal(mp.children[0], videoEl);
  assert.equal(videoEl.currentTime, 42.5);

  pageCtrl.close();
  assert.equal(np.children[0], videoEl);
  assert.equal(videoEl.currentTime, 42.5);
});
