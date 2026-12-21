'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SKIP_SILENCE_STATES,
  computeRmsDb,
  SkipSilenceDetector
} = require('../src/renderer/audio/skip-silence');
const AutoMixDJ = require('../src/renderer/automix/automix-dj');

function createBufferedAudio(readyState = 4, ranges = [[0, 120]]) {
  return {
    readyState,
    buffered: {
      length: ranges.length,
      start: (i) => ranges[i][0],
      end: (i) => ranges[i][1]
    }
  };
}

test('computeRmsDb returns -120 for silence and expected dBFS for signal', () => {
  assert.equal(computeRmsDb(new Float32Array([0, 0, 0, 0])), -120);
  const halfScale = new Float32Array([0.5, -0.5, 0.5, -0.5]);
  const db = computeRmsDb(halfScale);
  assert.ok(Math.abs(db - (-6.0206)) < 0.05);
});

test('hysteresis: enters SILENCE_PENDING below -50dB, stays pending between -50dB and -44dB, exits above -44dB', () => {
  const detector = new SkipSilenceDetector({
    enabled: true,
    enterThresholdDb: -50,
    exitThresholdDb: -44,
    minDurationMs: 500,
    postPaddingMs: 100,
    cooldownMs: 1000
  });
  const audio = createBufferedAudio(4, [[0, 100]]);

  // Frame 1: -55dB -> SILENCE_PENDING
  let res = detector.evaluateFrame({ rmsDb: -55, nowMs: 1000, currentTimeSec: 10, nextNonSilentSec: 12, context: { audio } });
  assert.equal(res.state, SKIP_SILENCE_STATES.SILENCE_PENDING);
  assert.equal(res.action, 'none');

  // Frame 2: -47dB (inside hysteresis band) -> stays SILENCE_PENDING
  res = detector.evaluateFrame({ rmsDb: -47, nowMs: 1200, currentTimeSec: 10.2, nextNonSilentSec: 12, context: { audio } });
  assert.equal(res.state, SKIP_SILENCE_STATES.SILENCE_PENDING);
  assert.equal(res.reason, 'min_duration_pending');

  // Frame 3: -42dB (above exitThresholdDb) -> exits to IDLE
  res = detector.evaluateFrame({ rmsDb: -42, nowMs: 1300, currentTimeSec: 10.3, nextNonSilentSec: 12, context: { audio } });
  assert.equal(res.state, SKIP_SILENCE_STATES.IDLE);
  assert.equal(res.reason, 'hysteresis_exit');
});

test('seeks after minDurationMs with postPaddingMs and enters COOLDOWN', () => {
  const detector = new SkipSilenceDetector({
    enabled: true,
    enterThresholdDb: -50,
    exitThresholdDb: -44,
    minDurationMs: 500,
    postPaddingMs: 100,
    cooldownMs: 1200
  });
  const audio = createBufferedAudio(4, [[0, 100]]);

  detector.evaluateFrame({ rmsDb: -55, nowMs: 1000, currentTimeSec: 10, nextNonSilentSec: 15, context: { audio } });
  const res = detector.evaluateFrame({ rmsDb: -55, nowMs: 1550, currentTimeSec: 10.55, nextNonSilentSec: 15, context: { audio } });
  assert.equal(res.action, 'seek');
  assert.equal(res.seekToSec, 14.9);
  assert.equal(res.state, SKIP_SILENCE_STATES.COOLDOWN);

  // During cooldown, does not trigger
  const cool = detector.evaluateFrame({ rmsDb: -60, nowMs: 2000, currentTimeSec: 14.9, nextNonSilentSec: 18, context: { audio } });
  assert.equal(cool.action, 'none');
  assert.equal(cool.reason, 'cooldown');
});

test('quiet music protection blocks skip when ReplayGain or dynamic range indicates quiet material', () => {
  const detector = new SkipSilenceDetector({ enabled: true, minDurationMs: 500 });
  const audio = createBufferedAudio(4, [[0, 100]]);

  detector.evaluateFrame({ rmsDb: -54, nowMs: 1000, currentTimeSec: 5, nextNonSilentSec: 8, context: { audio, replayGainDb: 6.5 } });
  const blockedRg = detector.evaluateFrame({ rmsDb: -54, nowMs: 1600, currentTimeSec: 5.6, nextNonSilentSec: 8, context: { audio, replayGainDb: 6.5 } });
  assert.equal(blockedRg.action, 'blocked');
  assert.equal(blockedRg.reason, 'quiet_music_protection');

  detector.reset();
  detector.evaluateFrame({ rmsDb: -54, nowMs: 2000, currentTimeSec: 5, nextNonSilentSec: 8, context: { audio, dynamicRangeDb: 16 } });
  const blockedDr = detector.evaluateFrame({ rmsDb: -54, nowMs: 2600, currentTimeSec: 5.6, nextNonSilentSec: 8, context: { audio, dynamicRangeDb: 16 } });
  assert.equal(blockedDr.action, 'blocked');
  assert.equal(blockedDr.reason, 'quiet_music_protection');
});

test('AutoMix guard blocks skip while crossfading', () => {
  const detector = new SkipSilenceDetector({ enabled: true, minDurationMs: 500 });
  const automix = new AutoMixDJ({ enabled: true });
  automix.isCrossfading = true;
  const audio = createBufferedAudio(4, [[0, 100]]);

  detector.evaluateFrame({ rmsDb: -60, nowMs: 1000, currentTimeSec: 10, nextNonSilentSec: 12, context: { audio, automix } });
  const res = detector.evaluateFrame({ rmsDb: -60, nowMs: 1600, currentTimeSec: 10.6, nextNonSilentSec: 12, context: { audio, automix } });
  assert.equal(res.action, 'blocked');
  assert.equal(res.reason, 'automix_crossfading');
});

test('scrubber, preload, and synced lyrics guards block skip; allowLyricsResync emits event', () => {
  const detector = new SkipSilenceDetector({ enabled: true, minDurationMs: 500 });
  const audio = createBufferedAudio(4, [[0, 100]]);

  // Scrubber guard
  detector.evaluateFrame({ rmsDb: -60, nowMs: 1000, currentTimeSec: 10, nextNonSilentSec: 12, context: { audio, isDraggingScrubber: true } });
  let res = detector.evaluateFrame({ rmsDb: -60, nowMs: 1600, currentTimeSec: 10.6, nextNonSilentSec: 12, context: { audio, isDraggingScrubber: true } });
  assert.equal(res.action, 'blocked');
  assert.equal(res.reason, 'scrubber_dragging');

  // Preload guard (readyState < 3)
  detector.reset();
  const unreadyAudio = createBufferedAudio(2, [[0, 100]]);
  detector.evaluateFrame({ rmsDb: -60, nowMs: 2000, currentTimeSec: 10, nextNonSilentSec: 12, context: { audio: unreadyAudio } });
  res = detector.evaluateFrame({ rmsDb: -60, nowMs: 2600, currentTimeSec: 10.6, nextNonSilentSec: 12, context: { audio: unreadyAudio } });
  assert.equal(res.action, 'blocked');
  assert.equal(res.reason, 'audio_not_ready');

  // Synced lyrics guard
  detector.reset();
  detector.evaluateFrame({ rmsDb: -60, nowMs: 3000, currentTimeSec: 10, nextNonSilentSec: 12, context: { audio, hasSyncedLyrics: true } });
  res = detector.evaluateFrame({ rmsDb: -60, nowMs: 3600, currentTimeSec: 10.6, nextNonSilentSec: 12, context: { audio, hasSyncedLyrics: true } });
  assert.equal(res.action, 'blocked');
  assert.equal(res.reason, 'synced_lyrics_active');

  // With allowLyricsResync: emits lyrics:resync and seeks
  const resyncDetector = new SkipSilenceDetector({ enabled: true, minDurationMs: 500, allowLyricsResync: true });
  const events = [];
  resyncDetector.on('lyrics:resync', (d) => events.push(d));
  resyncDetector.evaluateFrame({ rmsDb: -60, nowMs: 4000, currentTimeSec: 10, nextNonSilentSec: 12, context: { audio, hasSyncedLyrics: true } });
  res = resyncDetector.evaluateFrame({ rmsDb: -60, nowMs: 4600, currentTimeSec: 10.6, nextNonSilentSec: 12, context: { audio, hasSyncedLyrics: true } });
  assert.equal(res.action, 'seek');
  assert.equal(events.length, 1);
  assert.equal(events[0].toSec, 11.9);
});

test('AutoMixDJ.fadePlayPause delegates to WS1 Fade Coordinator and planGaplessHandoff resets skip silence', async () => {
  const dj = new AutoMixDJ({ enabled: true, keepAlbumContinuous: true });
  const detector = new SkipSilenceDetector({ enabled: true });
  detector.evaluateFrame({ rmsDb: -60, nowMs: 1000, currentTimeSec: 10, nextNonSilentSec: 12, context: { audio: createBufferedAudio() } });
  assert.equal(detector.state, SKIP_SILENCE_STATES.SILENCE_PENDING);

  const handoff = dj.planGaplessHandoff({
    currentTrack: { albumId: 'alb-1', artist: 'Artist' },
    nextTrack: { albumId: 'alb-1', artist: 'Artist' },
    currentTimeSec: 199.0,
    durationSec: 200.0,
    skipSilenceController: detector
  });
  assert.equal(handoff.gapless, true);
  assert.equal(handoff.suppressSkipSilence, true);
  assert.equal(detector.state, SKIP_SILENCE_STATES.IDLE);

  const calls = [];
  const mockAudioEngine = {
    fadePlayPause(targetPlaying, durationMs) {
      calls.push({ targetPlaying, durationMs });
      return Promise.resolve(true);
    }
  };
  const faded = await dj.fadePlayPause(mockAudioEngine, false, 120);
  assert.equal(faded, true);
  assert.deepEqual(calls, [{ targetPlaying: false, durationMs: 120 }]);
});
