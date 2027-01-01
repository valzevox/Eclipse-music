// test/lastfm-core.test.js
// JavaScript (node:test) / test/lastfm-core.test.js / Node.js / Eclipse PC
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const lastfmCore = require('../src/shared/lastfm-core');

test('md5 matches Node crypto MD5 across ASCII and UTF-8 vectors', () => {
  const vectors = [
    '',
    'a',
    'abc',
    'message digest',
    'abcdefghijklmnopqrstuvwxyz',
    'The quick brown fox jumps over the lazy dog',
    'Héllo 世界 🎧',
    'a'.repeat(1000)
  ];
  for (const v of vectors) {
    const expected = crypto.createHash('md5').update(v, 'utf8').digest('hex');
    assert.equal(lastfmCore.md5(v), expected, `MD5 mismatch for length ${v.length}`);
  }
});

test('buildApiSig sorts UTF-8 keys, omits format/callback/api_sig, and matches crypto MD5', () => {
  const params = {
    track: 'Café',
    artist: 'BJÖRK',
    method: 'track.scrobble',
    api_key: '1234567890abcdef',
    sk: 'session-key-value',
    format: 'json',
    callback: 'cb',
    api_sig: 'ignored',
    ignoredNull: null,
    ignoredUndef: undefined
  };
  const secret = 'shh-secret-value';
  const pureSig = lastfmCore.buildApiSig(params, secret);
  const cryptoSig = lastfmCore.buildApiSig(params, secret, (s) =>
    crypto.createHash('md5').update(s, 'utf8').digest('hex')
  );
  assert.equal(pureSig, cryptoSig);

  const manual =
    'api_key1234567890abcdef' +
    'artistBJÖRK' +
    'methodtrack.scrobble' +
    'sksession-key-value' +
    'trackCafé' +
    secret;
  assert.equal(pureSig, crypto.createHash('md5').update(manual, 'utf8').digest('hex'));
});

test('scrobbleTargetSeconds enforces MIN_LENGTH=30, min(dur/2, 240), and unknown=240', () => {
  assert.equal(lastfmCore.MIN_LENGTH, 30);
  assert.equal(lastfmCore.MAX_WAIT, 240);
  assert.equal(lastfmCore.NOW_PLAYING_AFTER, 1);
  assert.equal(lastfmCore.scrobbleTargetSeconds(29.9), null);
  assert.equal(lastfmCore.scrobbleTargetSeconds(10), null);
  assert.equal(lastfmCore.scrobbleTargetSeconds(30), 15);
  assert.equal(lastfmCore.scrobbleTargetSeconds(180), 90);
  assert.equal(lastfmCore.scrobbleTargetSeconds(480), 240);
  assert.equal(lastfmCore.scrobbleTargetSeconds(900), 240);
  assert.equal(lastfmCore.scrobbleTargetSeconds(0), 240);
  assert.equal(lastfmCore.scrobbleTargetSeconds(NaN), 240);
  assert.equal(lastfmCore.scrobbleTargetSeconds(-5), 240);
});

test('createScrobbleTracker guards stalled streams with min(wallDt, movedDt) and prevents duplicates', () => {
  const tracker = lastfmCore.createScrobbleTracker();
  const track = { id: 'vid1', title: 'Track One (Official Video)', artist: 'Artist One - Topic' };
  tracker.start(track, 1000, 0, 1700000000);

  // Stalled stream: wall advances 10s in 1s increments, media stays at 0s.
  for (let i = 1; i <= 10; i += 1) {
    const res = tracker.update({
      track,
      paused: false,
      seeking: false,
      wallMs: 1000 + i * 1000,
      mediaSec: 0,
      durationSec: 40,
      nowSec: 1700000000 + i
    });
    assert.equal(res.sendNowPlaying, false);
    assert.equal(res.sendScrobble, false);
    assert.equal(res.playedSec, 0);
  }

  // Real playback advances both wall and media; 20s needed for 40s track.
  let npCount = 0;
  let scrobbleCount = 0;
  let wall = 11000;
  let media = 0;
  for (let i = 1; i <= 25; i += 1) {
    wall += 1000;
    media += 1;
    const res = tracker.update({
      track,
      paused: false,
      seeking: false,
      wallMs: wall,
      mediaSec: media,
      durationSec: 40,
      nowSec: 1700000010 + i
    });
    if (res.sendNowPlaying) npCount += 1;
    if (res.sendScrobble) scrobbleCount += 1;
  }
  assert.equal(npCount, 1);
  assert.equal(scrobbleCount, 1);

  // Wall advances faster than media (slow playback): uses min(wallDt, movedDt).
  const t2 = lastfmCore.createScrobbleTracker();
  t2.start(track, 0, 0, 1700001000);
  const r2 = t2.update({ track, paused: false, seeking: false, wallMs: 2000, mediaSec: 0.5, durationSec: 60, nowSec: 1700001002 });
  assert.equal(r2.playedSec, 0.5);
  assert.equal(r2.sendNowPlaying, false);
});

test('createScrobbleTracker ignores paused time and forward/backward seeks', () => {
  const tracker = lastfmCore.createScrobbleTracker();
  const track = { id: 'vid2', title: 'Song', artist: 'Band' };
  tracker.start(track, 0, 0, 1700000000);

  // Play 2s.
  tracker.update({ track, paused: false, seeking: false, wallMs: 1000, mediaSec: 1, durationSec: 60 });
  const beforePause = tracker.update({ track, paused: false, seeking: false, wallMs: 2000, mediaSec: 2, durationSec: 60 });
  assert.equal(beforePause.playedSec, 2);

  // Pause for 60s.
  tracker.pause();
  tracker.update({ track, paused: true, seeking: false, wallMs: 62000, mediaSec: 2, durationSec: 60 });
  const afterResume = tracker.update({ track, paused: false, seeking: false, wallMs: 63000, mediaSec: 2, durationSec: 60 });
  assert.equal(afterResume.playedSec, 2);

  // Forward seek from 2s to 45s must not add 43s.
  tracker.seek(64000, 45);
  const afterSeek = tracker.update({ track, paused: false, seeking: false, wallMs: 65000, mediaSec: 46, durationSec: 60 });
  assert.equal(afterSeek.playedSec, 3);
  assert.equal(afterSeek.sendScrobble, false);

  // Unannounced jump > MAX_TICK_GAP also ignored.
  const jump = tracker.update({ track, paused: false, seeking: false, wallMs: 66000, mediaSec: 55, durationSec: 60 });
  assert.equal(jump.playedSec, 3);
  assert.equal(jump.sendScrobble, false);
});

test('createScrobbleTracker supports repeat-one restart for second scrobble', () => {
  const tracker = lastfmCore.createScrobbleTracker();
  const track = { id: 'repeat1', title: 'Loop Me', artist: 'Artist' };
  tracker.start(track, 0, 0, 1700000000);

  let scrobbles = 0;
  let wall = 0;
  let media = 0;
  for (let i = 0; i < 20; i += 1) {
    wall += 1000;
    media += 1;
    const r = tracker.update({ track, paused: false, seeking: false, wallMs: wall, mediaSec: media, durationSec: 36, nowSec: 1700000000 + i });
    if (r.sendScrobble) scrobbles += 1;
  }
  assert.equal(scrobbles, 1);

  // Loop back to 0.5s on repeat-one.
  wall += 1000;
  media = 0.5;
  const restart = tracker.update({ track, paused: false, seeking: false, wallMs: wall, mediaSec: media, durationSec: 36, nowSec: 1700000040 });
  assert.equal(restart.restarted, true);
  assert.equal(restart.passCount, 2);

  for (let i = 0; i < 20; i += 1) {
    wall += 1000;
    media += 1;
    const r = tracker.update({ track, paused: false, seeking: false, wallMs: wall, mediaSec: media, durationSec: 36, nowSec: 1700000041 + i });
    if (r.sendScrobble) scrobbles += 1;
  }
  assert.equal(scrobbles, 2);
});

test('classifyLastFmResponse handles ignoredMessage, code 9 reauth, and retryable codes -1/11/16/29', () => {
  const ignored = lastfmCore.classifyLastFmResponse({
    scrobbles: {
      '@attr': { accepted: 0, ignored: 1 },
      scrobble: { ignoredMessage: { code: '3', '#text': 'Timestamp was too old' } }
    }
  });
  assert.equal(ignored.ok, false);
  assert.equal(ignored.status, 'ignored');
  assert.equal(ignored.ignored, true);
  assert.equal(ignored.ignoredCode, 3);

  const reauth = lastfmCore.classifyLastFmResponse({ error: 9, message: 'Invalid session key' });
  assert.equal(reauth.ok, false);
  assert.equal(reauth.status, 'reauth');
  assert.equal(reauth.reauthRequired, true);
  assert.equal(reauth.retryable, false);

  for (const code of [-1, 11, 16, 29]) {
    const r = lastfmCore.classifyLastFmResponse({ error: code, message: 'Temporary error' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'retryable');
    assert.equal(r.retryable, true);
    assert.equal(r.errorCode, code);
  }

  const ok = lastfmCore.classifyLastFmResponse({
    scrobbles: {
      '@attr': { accepted: 1, ignored: 0 },
      scrobble: { ignoredMessage: { code: '0', '#text': '' } }
    }
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'ok');
});

test('clampScrobbleTimestamp enforces 14-day floor and small future skew cap', () => {
  const now = 1750000000;
  const fourteenDays = 14 * 24 * 3600;
  assert.equal(lastfmCore.clampScrobbleTimestamp(now - fourteenDays - 5000, now), now - fourteenDays);
  assert.equal(lastfmCore.clampScrobbleTimestamp(now + 99999, now), now + lastfmCore.FUTURE_SKEW_SEC);
  assert.equal(lastfmCore.clampScrobbleTimestamp(now - 3600, now), now - 3600);
  assert.equal(lastfmCore.clampScrobbleTimestamp(undefined, now), now);
});

test('isValidAuthUrl permits only HTTPS last.fm auth URLs', () => {
  assert.equal(lastfmCore.isValidAuthUrl('https://www.last.fm/api/auth/?api_key=abc&token=def'), true);
  assert.equal(lastfmCore.isValidAuthUrl('https://last.fm/api/auth/?api_key=abc&token=def'), true);
  assert.equal(lastfmCore.isValidAuthUrl('http://www.last.fm/api/auth/?api_key=abc&token=def'), false);
  assert.equal(lastfmCore.isValidAuthUrl('https://evil.example/api/auth/?api_key=abc&token=def'), false);
  assert.equal(lastfmCore.isValidAuthUrl('https://user:pass@www.last.fm/api/auth/?api_key=abc'), false);
  assert.equal(lastfmCore.isValidAuthUrl('javascript:alert(1)'), false);
});

test('cleanMeta and trackKey strip release noise and topic suffixes', () => {
  const meta = lastfmCore.cleanMeta({
    title: 'Artist X - Great Song (Official Music Video) [HD]',
    artist: 'Unknown Artist',
    album: ' Album One '
  });
  assert.deepEqual(meta, { artist: 'Artist X', title: 'Great Song', album: 'Album One' });
  assert.equal(
    lastfmCore.trackKey({ id: 'abc', title: 'Song', artist: 'Singer' }),
    'abc::song::singer'
  );
  assert.equal(lastfmCore.trackKey(null), '');
});
