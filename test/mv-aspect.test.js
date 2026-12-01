const test = require('node:test');
const assert = require('node:assert/strict');
const { MvAspectController, analyzeFrameData, MAX_CROP_SCALE } = require('../src/renderer/mv/mv-aspect');

function makeFrameBytes(width, height, topBarRows, bottomBarRows, centerLuma = 120) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const isBar = y < topBarRows || y >= height - bottomBarRows;
    const val = isBar ? 4 : centerLuma;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = val;
      data[i + 1] = val;
      data[i + 2] = val;
      data[i + 3] = 255;
    }
  }
  return data;
}

test('P2-B: Original and Zoom to Fill apply objectFit and persist mode', () => {
  let persisted = null;
  const ctrl = new MvAspectController({
    initialMode: 'original',
    onPersist: (m) => { persisted = m; }
  });
  const video = { style: {} };
  ctrl.attachVideo(video);
  assert.equal(video.style.objectFit, 'contain');
  assert.equal(video.style.transform, 'scale(1)');

  ctrl.setMode('fill');
  assert.equal(persisted, 'fill');
  assert.equal(video.style.objectFit, 'cover');
  assert.equal(video.style.transform, 'scale(1)');

  ctrl.dispose();
});

test('P2-B: analyzeFrameData detects 21:9 black bars, caps at MAX_CROP_SCALE, and guards dark scenes', () => {
  const letterboxed = makeFrameBytes(96, 54, 7, 7, 140);
  const res = analyzeFrameData(letterboxed, 96, 54);
  assert.equal(res.valid, true);
  assert.ok(res.scale > 1.2 && res.scale <= MAX_CROP_SCALE);

  const extremeBars = makeFrameBytes(96, 54, 13, 13, 140);
  const capped = analyzeFrameData(extremeBars, 96, 54);
  assert.equal(capped.valid, true);
  assert.equal(capped.scale, MAX_CROP_SCALE);

  const darkScene = makeFrameBytes(96, 54, 10, 10, 8);
  const darkRes = analyzeFrameData(darkScene, 96, 54);
  assert.equal(darkRes.valid, false);
  assert.equal(darkRes.reason, 'dark_scene');
});

test('P2-B: Auto Crop requires multi-frame confirmation and survives progressive upgrade swap', () => {
  const frameData = makeFrameBytes(96, 54, 7, 7, 150);
  const mockCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => {},
      getImageData: () => ({ data: frameData })
    })
  };
  const ctrl = new MvAspectController({
    initialMode: 'auto',
    createCanvas: () => mockCanvas
  });

  const videoA = { style: {}, paused: false, ended: false, readyState: 4, videoWidth: 1920, videoHeight: 1080 };
  ctrl.attachVideo(videoA);
  ctrl._stopSampler(); // drive deterministically in unit test

  // First sample: pending confirmation, still scale(1)
  ctrl.sampleFrame();
  assert.equal(ctrl.getCurrentScale(), 1);

  // Second sample: confirmed -> applies crop
  ctrl.sampleFrame();
  assert.ok(ctrl.getCurrentScale() > 1.2);
  assert.equal(videoA.style.objectFit, 'contain');
  assert.ok(videoA.style.transform.startsWith('scale(1.'));

  // Progressive upgrade / quality switch / recovery swaps to videoB: mode persists, resets scale cleanly
  const videoB = { style: {}, paused: false, ended: false, readyState: 4, videoWidth: 1920, videoHeight: 1080 };
  ctrl.attachVideo(videoB);
  ctrl._stopSampler();
  assert.equal(ctrl.getMode(), 'auto');
  assert.equal(ctrl.getCurrentScale(), 1);
  assert.equal(videoB.style.transform, 'scale(1)');

  ctrl.dispose();
});

test('P2-B: SecurityError on canvas read falls back to Original without throwing', () => {
  const mockCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => {
        const err = new Error('Tainted canvases may not be exported');
        err.name = 'SecurityError';
        throw err;
      },
      getImageData: () => ({ data: new Uint8ClampedArray(0) })
    })
  };
  const ctrl = new MvAspectController({
    initialMode: 'auto',
    createCanvas: () => mockCanvas
  });
  const video = { style: {}, paused: false, ended: false, readyState: 4, videoWidth: 1920, videoHeight: 1080 };
  ctrl.attachVideo(video);
  ctrl._stopSampler();

  const ok = ctrl.sampleFrame();
  assert.equal(ok, false);
  assert.equal(ctrl.getCurrentScale(), 1);
  assert.equal(video.style.objectFit, 'contain');
  assert.equal(video.style.transform, 'scale(1)');

  ctrl.dispose();
});


test('P2-B: Transient non-SecurityError canvas failure skips sample without disabling Auto Crop and recovers on subsequent frames', () => {
  const frameData = makeFrameBytes(96, 54, 7, 7, 150);
  let callCount = 0;
  const mockCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => {
        callCount++;
        if (callCount === 2) {
          const err = new Error('Frame buffer temporarily unavailable');
          err.name = 'InvalidStateError';
          throw err;
        }
      },
      getImageData: () => ({ data: frameData })
    })
  };
  const ctrl = new MvAspectController({
    initialMode: 'auto',
    createCanvas: () => mockCanvas
  });
  const video = { style: {}, paused: false, ended: false, readyState: 4, videoWidth: 1920, videoHeight: 1080 };
  ctrl.attachVideo(video);
  ctrl._stopSampler();

  // Sample 1 succeeds -> pending confirmation
  assert.equal(ctrl.sampleFrame(), true);
  assert.equal(ctrl.getCurrentScale(), 1);

  // Sample 2 throws non-SecurityError -> returns false, does NOT taint or reset pending
  assert.equal(ctrl.sampleFrame(), false);
  assert.equal(ctrl._tainted, false);
  assert.equal(ctrl.getMode(), 'auto');

  // Sample 3 succeeds -> confirms pending crop!
  assert.equal(ctrl.sampleFrame(), true);
  assert.ok(ctrl.getCurrentScale() > 1.2);
  assert.ok(video.style.transform.startsWith('scale(1.'));

  ctrl.dispose();
});
