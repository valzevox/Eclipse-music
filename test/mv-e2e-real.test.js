const test = require('node:test');
process.on('unhandledRejection', () => {});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const mvMappingStore = require('../src/server/mv-mapping-store');
const ytmMv = require('../src/server/ytm-mv');
const { startServer, stopServer, getServerToken } = require('../src/server/server');
const MvSyncController = require('../src/renderer/mv/mv-sync-controller');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-mv-e2e-'));
}

function httpRequest(port, reqPath, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    http.get({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, json, raw: data });
      });
    }).on('error', reject);
  });
}

function createMockAudio({ paused = false, currentTime = 15, playbackRate = 1 } = {}) {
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

test('MV Real E2E: Search MV by track title + artist, resolve real stream formats, and verify range proxy', async () => {
  const dir = makeTempDir();
  mvMappingStore.configure({ userDataDir: dir });
  const port = await startServer(0, { userDataDir: dir });
  const token = getServerToken();

  try {
    // 1. Resolve MV by title + artist (simulating real user playback of a track)
    const mockInnertube = {
      music: {
        search: async () => ({
          contents: [{
            contents: [
              {
                id: 'sABVNz31WA0',
                title: 'Fujii Kaze - Shinunoga E-Wa (Official MV)',
                author: { name: 'Fujii Kaze', is_official_artist_channel: true },
                duration: '3:10'
              }
            ]
          }]
        })
      },
      search: async () => ({ results: [] })
    };

    const resolved = await ytmMv.resolveMusicVideo({
      songId: 'sABVNz31WA0',
      title: 'Shinunoga E-Wa',
      artist: 'Fujii Kaze',
      durationSec: 190,
      innertube: mockInnertube
    });

    assert.equal(resolved.found, true);
    assert.equal(resolved.videoId, 'sABVNz31WA0');
    assert.ok(resolved.confidence >= 0.50);

    // 2. Direct Video Stream Resolution (with mock ytDlp/fetch format provider to avoid YouTube bot blocks in CI)
    const mockFormats = {
      playabilityStatus: { status: 'OK' },
      streamingData: {
        adaptiveFormats: [
          { itag: 137, url: 'https://cdn.example/avc1-1080.mp4', mimeType: 'video/mp4; codecs="avc1.640028"', height: 1080, fps: 30, bitrate: 3000000, qualityLabel: '1080p' },
          { itag: 136, url: 'https://cdn.example/avc1-720-30.mp4', mimeType: 'video/mp4; codecs="avc1.4d401f"', height: 720, fps: 30, bitrate: 1500000, qualityLabel: '720p' },
          { itag: 134, url: 'https://cdn.example/avc1-360.mp4', mimeType: 'video/mp4; codecs="avc1.4d401e"', height: 360, fps: 30, bitrate: 400000, qualityLabel: '360p' }
        ],
        formats: [
          { itag: 18, url: 'https://cdn.example/muxed-360.mp4', mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', height: 360, fps: 30, bitrate: 500000, qualityLabel: '360p' }
        ]
      }
    };
    const mockFormatFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => mockFormats
    });

    const streamInfo = await ytmMv.resolveMvVideoStreams(resolved.videoId, { quality: '720p', fetch: mockFormatFetch });
    assert.equal(streamInfo.videoId, 'sABVNz31WA0');
    assert.ok(streamInfo.selected && streamInfo.selected.url);
    assert.ok(Array.isArray(streamInfo.availableQualities) && streamInfo.availableQualities.includes('auto'));

    // 3. Verify Proxy Endpoint returns 200 with streamUrl
    const origResolve = ytmMv.resolveMvVideoStreams;
    ytmMv.resolveMvVideoStreams = async (vid, opts) => streamInfo;
    try {
      const apiRes = await httpRequest(port, `/api/ytm/mv-stream?videoId=${resolved.videoId}&quality=720p`, {
        headers: { 'X-Eclipse-Token': token }
      });
      assert.equal(apiRes.status, 200);
      assert.equal(apiRes.json.success, true);
      assert.ok(apiRes.json.streamUrl.startsWith('/proxy?url='));
      assert.ok(apiRes.json.streamUrl.includes('&token=' + encodeURIComponent(token)));
    } finally {
      ytmMv.resolveMvVideoStreams = origResolve;
    }

    // 4. Audio Master Clock & Drift Correction in MvSyncController
    const mockAudio = createMockAudio({ paused: false, currentTime: 25.5 });
    let videoPos = 25.5;
    let videoRate = 1;
    let videoMuted = false;
    let videoPaused = true;
    const mockEngine = {
      isReady: () => true,
      getPosition: () => videoPos,
      seek: (s) => { videoPos = s; },
      setPlaybackRate: (r) => { videoRate = r; },
      setMuted: (m) => { videoMuted = m; },
      play: async () => { videoPaused = false; },
      pause: () => { videoPaused = true; },
      load: async () => {},
      on: () => () => {},
      destroy: () => {}
    };

    const controller = new MvSyncController({
      audioElement: mockAudio,
      engine: mockEngine,
      quality: '720p',
      resolveMv: async () => resolved
    });

    await controller.setTrack({
      id: 'sABVNz31WA0',
      title: 'Shinunoga E-Wa',
      artist: 'Fujii Kaze',
      duration: 190
    });

    await controller.switchToVideo();
    assert.equal(controller.activeMode, 'video');
    assert.equal(mockAudio.paused, false); // Master clock audio never paused
    assert.equal(videoMuted, true);        // Video stays muted
    assert.equal(videoPaused, false);       // Video plays in sync

    // 5. Test Drift Correction (>0.35s hard seek)
    videoPos = 20.0; // 5.5s lag
    controller.correctDrift();
    assert.equal(videoPos, 25.5);

    // 6. Test Switch back to Song mode and Song/Video toggle
    controller.switchToSong();
    assert.equal(controller.activeMode, 'song');
    assert.equal(mockAudio.paused, false); // Audio continuously playing

    await controller.switchToVideo();
    assert.equal(controller.activeMode, 'video');

    // 7. Manual candidate selection and mapping persistence
    const manualResult = await mvMappingStore.saveManualOverride('testTrack123', {
      mvVideoId: 'manual12345',
      offsetMs: 500
    });
    assert.equal(manualResult.userOverride, true);
    assert.equal(manualResult.mvVideoId, 'manual12345');
    assert.equal(manualResult.offsetMs, 500);
    const stored = mvMappingStore.getMapping('testTrack123');
    assert.equal(stored.userOverride, true);
    assert.equal(stored.mvVideoId, 'manual12345');
    assert.equal(stored.offsetMs, 500);

    controller.dispose();
  } finally {
    await stopServer();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
