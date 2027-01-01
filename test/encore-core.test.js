// JavaScript / encore-core.test.js / Node test runner / Unit tests for Encore core tracker
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../src/shared/encore-core');

function localDate(y, m, d, h = 12, min = 0) {
  return new Date(y, m - 1, d, h, min, 0, 0);
}

test('trackKey canonicalizes YouTube/YTM IDs, URLs, local paths, and fallback', () => {
  const id = 'dQw4w9WgXcQ';
  assert.equal(core.trackKey({ id, platform: 'youtube', title: 'A', artist: 'B' }), `youtube:${id}`);
  assert.equal(core.trackKey({ id, platform: 'ytmusic', title: 'A', artist: 'B' }), `youtube:${id}`);
  assert.equal(core.trackKey({ videoId: id, platform: 'ytm_library', title: 'A' }), `youtube:${id}`);
  assert.equal(
    core.trackKey({ url: `https://www.youtube.com/watch?v=${id}&list=PL123`, platform: 'youtube' }),
    `youtube:${id}`
  );
  assert.equal(
    core.trackKey({ url: `https://youtu.be/${id}?si=xyz`, platform: 'ytm_search' }),
    `youtube:${id}`
  );
  assert.equal(
    core.trackKey({ filePath: 'C:\\Music\\track.flac', platform: 'local', title: 'Local Song' }),
    'local:C:\\Music\\track.flac'
  );
  assert.equal(
    core.trackKey({ platform: 'custom', url: 'https://example.com/song.mp3?token=secret123&sig=abc' }),
    'custom:https://example.com/song.mp3'
  );
  assert.equal(
    core.trackKey({ platform: 'custom', title: '  My Song ', artist: ' My Artist ' }),
    'custom:my song|my artist'
  );
  assert.equal(core.trackKey(null), '');
  assert.equal(core.trackKey({}), '');
});

test('trackMeta strips sensitive URL query parameters and stores no credentials', () => {
  const meta = core.trackMeta({
    id: 'abc12345678',
    platform: 'ytmusic',
    title: 'Night Drive',
    artist: 'Eclipse Band',
    thumbnail: 'https://example.com/art.jpg',
    url: 'https://example.com/audio?token=supersecret&sapisid=xyz',
    duration: 184.4,
    cookie: 'SAPISID=leak'
  });
  assert.equal(meta.p, 'youtube');
  assert.equal(meta.d, 184);
  assert.equal(meta.u, 'https://example.com/audio');
  assert.ok(!JSON.stringify(meta).includes('supersecret'));
  assert.ok(!JSON.stringify(meta).includes('SAPISID'));
});

test('neededSeconds handles short, standard, and unknown/invalid durations', () => {
  assert.equal(core.neededSeconds(10), 5);
  assert.equal(core.neededSeconds(20), 10);
  assert.equal(core.neededSeconds(60), 30);
  assert.equal(core.neededSeconds(240), 30);
  assert.equal(core.neededSeconds(0), 30);
  assert.equal(core.neededSeconds(-12), 30);
  assert.equal(core.neededSeconds(NaN), 30);
  assert.equal(core.neededSeconds(Infinity), 30);
  assert.equal(core.neededSeconds(undefined), 30);
});

test('tracker accumulates real listening, ignores pause, seeks, and >=3s jumps, and counts play once per session', () => {
  const now = localDate(2026, 12, 31, 21, 15);
  const dirtyReasons = [];
  let playCallbacks = 0;
  const tracker = core.createTracker({
    now: () => now,
    onDirty: (_db, reason) => dirtyReasons.push(reason),
    onPlayCounted: () => { playCallbacks += 1; }
  });

  const track = { id: 'AAAAAAAAAAA', platform: 'youtube', title: 'Pulse', artist: 'Nova', duration: 180 };
  tracker.startTrack(track, 0, now);

  // Advance 10s in 1s steps -> not counted yet, not flushed yet
  for (let t = 1; t <= 10; t++) {
    const r = tracker.onTimeUpdate({ currentTime: t, paused: false, durationSec: 180, now });
    assert.equal(r.counted, false);
    assert.equal(r.flushed, false);
    assert.equal(r.delta, 1);
  }
  assert.equal(tracker.getCurrent().secs, 10);

  // Paused tick ignored, last advances safely
  const pausedRes = tracker.onTimeUpdate({ currentTime: 12, paused: true, durationSec: 180, now });
  assert.equal(pausedRes.delta, 0);
  assert.equal(tracker.getCurrent().secs, 10);
  assert.equal(tracker.getCurrent().last, 12);

  // Exact 3.0s jump ignored
  const jump3 = tracker.onTimeUpdate({ currentTime: 15, paused: false, durationSec: 180, now });
  assert.equal(jump3.delta, 0);
  assert.equal(tracker.getCurrent().secs, 10);
  assert.equal(tracker.getCurrent().last, 15);

  // Large forward seek (50s) ignored via onSeeked and via raw delta >= 3
  tracker.onSeeked(50);
  assert.equal(tracker.getCurrent().last, 50);
  const afterSeek = tracker.onTimeUpdate({ currentTime: 51, paused: false, durationSec: 180, now });
  assert.equal(afterSeek.delta, 1);
  assert.equal(tracker.getCurrent().secs, 11);

  // Backward seek ignored
  const backRes = tracker.onTimeUpdate({ currentTime: 20, paused: false, durationSec: 180, now });
  assert.equal(backRes.delta, 0);
  assert.equal(tracker.getCurrent().secs, 11);
  assert.equal(tracker.getCurrent().last, 20);

  // Reach periodic flush at 15s (need 4 more seconds)
  for (let t = 21; t <= 23; t++) {
    assert.equal(tracker.onTimeUpdate({ currentTime: t, paused: false, durationSec: 180, now }).flushed, false);
  }
  const flushTick = tracker.onTimeUpdate({ currentTime: 24, paused: false, durationSec: 180, now });
  assert.equal(flushTick.flushed, true);
  assert.equal(tracker.getCurrent().pending, 0);
  assert.ok(dirtyReasons.includes('flush'));

  // Reach 30s play threshold (15 more seconds: 25..39)
  let countEvents = 0;
  for (let t = 25; t <= 50; t++) {
    const res = tracker.onTimeUpdate({ currentTime: t, paused: false, durationSec: 180, now });
    if (res.counted) countEvents += 1;
  }
  assert.equal(countEvents, 1);
  assert.equal(playCallbacks, 1);
  assert.equal(tracker.getCurrent().counted, true);

  tracker.flush(now);
  const summary = core.summarizeForPeriod(tracker.getDb(), 30, now);
  assert.equal(summary.totalPlays, 1);
  assert.equal(summary.totalSecs, 41);
  assert.equal(summary.hourly[21], 1);
});

test('short track uses 50% duration threshold and unknown duration uses 30s threshold', () => {
  const now = localDate(2026, 12, 31, 10, 0);
  const tracker = core.createTracker({ now: () => now });

  // 10s track => 5s threshold
  tracker.startTrack({ id: 'SHORT111111', platform: 'youtube', title: 'Sting', artist: 'Mini', duration: 10 }, 0, now);
  for (let t = 1; t <= 4; t++) {
    assert.equal(tracker.onTimeUpdate({ currentTime: t, paused: false, durationSec: 10, now }).counted, false);
  }
  assert.equal(tracker.onTimeUpdate({ currentTime: 5, paused: false, durationSec: 10, now }).counted, true);

  // Track switch flushes previous pending 5s and resets session
  tracker.startTrack({ id: 'UNKNOWN1111', platform: 'youtube', title: 'Mystery', artist: 'Anon', duration: 0 }, 0, now);
  for (let t = 1; t <= 29; t++) {
    assert.equal(tracker.onTimeUpdate({ currentTime: t, paused: false, durationSec: 0, now }).counted, false);
  }
  assert.equal(tracker.onTimeUpdate({ currentTime: 30, paused: false, durationSec: 0, now }).counted, true);
  tracker.flush(now);

  const summary = core.summarizeForPeriod(tracker.getDb(), 30, now);
  assert.equal(summary.totalPlays, 2);
  assert.equal(summary.totalSecs, 35);
  assert.equal(summary.uniqueTracks, 2);
});

test('onEnded flushes remaining seconds, stray post-end ticks ignored, and repeat-one counts second play', () => {
  const now = localDate(2026, 12, 31, 14, 0);
  const tracker = core.createTracker({ now: () => now });
  const track = { id: 'REPEAT11111', platform: 'youtube', title: 'Loop Song', artist: 'Echo', duration: 16 };

  tracker.startTrack(track, 0, now);
  for (let t = 1; t <= 12; t++) {
    tracker.onTimeUpdate({ currentTime: t, paused: false, durationSec: 16, now });
  }
  assert.equal(tracker.getCurrent().counted, true);
  assert.equal(tracker.getCurrent().pending, 12);

  // Calling onPlayAfterEnded before ended must NOT reset active session
  assert.equal(tracker.onPlayAfterEnded(track, 0, now), false);
  assert.equal(tracker.getCurrent().secs, 12);

  // onEnded flushes remaining 12s and sets ended=true
  assert.equal(tracker.onEnded(now), true);
  assert.equal(tracker.getCurrent().ended, true);
  assert.equal(tracker.getCurrent().pending, 0);

  // Stray timeupdate after ended is ignored
  const stray = tracker.onTimeUpdate({ currentTime: 13, paused: false, durationSec: 16, now });
  assert.equal(stray.delta, 0);

  // Repeat-one replay restarts cleanly and counts second play
  assert.equal(tracker.onPlayAfterEnded(track, 0, now), true);
  assert.equal(tracker.getCurrent().ended, false);
  assert.equal(tracker.getCurrent().counted, false);
  for (let t = 1; t <= 8; t++) {
    tracker.onTimeUpdate({ currentTime: t, paused: false, durationSec: 16, now });
  }
  assert.equal(tracker.getCurrent().counted, true);
  tracker.flush(now);

  const summary = core.summarizeForPeriod(tracker.getDb(), 7, now);
  assert.equal(summary.totalPlays, 2);
  assert.equal(summary.totalSecs, 20);
});

test('compact(400) and compact(90) fold old days, preserve old.secs, drop zero-play entries, and prune orphan tracks', () => {
  const now = localDate(2026, 12, 31, 12, 0);
  const db = core.createEmptyDb();

  const kOldPlayed = core.rememberTrack(db, { id: 'OLDPLAYED11', title: 'Classic 1995', artist: 'A' });
  const kOldSkip = core.rememberTrack(db, { id: 'OLDSKIP1111', title: 'Skipped', artist: 'B' });
  const kMid = core.rememberTrack(db, { id: 'MIDTRACK111', title: 'Mid', artist: 'C' });
  const kRecent = core.rememberTrack(db, { id: 'RECENT11111', title: 'Now', artist: 'D' });
  db.tracks['youtube:ORPHAN11111'] = { t: 'Orphan', a: 'Ghost', th: '', id: 'ORPHAN11111', p: 'youtube', u: '', d: 100 };

  const d450 = localDate(2025, 10, 7, 9, 0);  // >400 days old
  const d120 = localDate(2026, 9, 2, 18, 0);  // >90 days old, <400 days old
  const d5 = localDate(2026, 12, 26, 22, 0);  // recent

  core.addEntry(db, kOldPlayed, 3, 240, d450);
  core.addEntry(db, kOldSkip, 0, 25, d450); // zero plays, >20s
  core.addEntry(db, kMid, 2, 120, d120);
  core.addEntry(db, kRecent, 1, 60, d5);

  const changed400 = core.compact(db, 400, now);
  assert.equal(changed400, true);
  assert.equal(db.days[core.dayKey(d450)], undefined);
  assert.ok(db.days[core.dayKey(d120)]);
  assert.ok(db.days[core.dayKey(d5)]);
  assert.deepEqual(db.old.k[kOldPlayed], [3, 240]);
  assert.equal(db.old.k[kOldSkip], undefined, 'zero-play entry dropped from old.k');
  assert.equal(db.old.secs, 25, 'zero-play seconds preserved in old.secs');
  assert.equal(db.old.h[9], 3);
  assert.equal(db.old.days, 1);
  assert.equal(db.tracks[kOldSkip], undefined, 'zero-play folded track pruned');
  assert.equal(db.tracks['youtube:ORPHAN11111'], undefined, 'orphan track pruned');
  assert.ok(db.tracks[kOldPlayed]);

  // All-time summary includes folded db.old; 30d summary excludes it
  const sumAll = core.summarizeForPeriod(db, Infinity, now);
  assert.equal(sumAll.totalPlays, 6);
  assert.equal(sumAll.totalSecs, 445);
  assert.equal(sumAll.activeDays, 3);
  assert.equal(sumAll.hourly[9], 3);
  const sum30 = core.summarizeForPeriod(db, 30, now);
  assert.equal(sum30.totalPlays, 1);
  assert.equal(sum30.totalSecs, 60);

  // Quota compaction at 90 days folds d120 into old as well
  const changed90 = core.compact(db, 90, now);
  assert.equal(changed90, true);
  assert.equal(db.days[core.dayKey(d120)], undefined);
  assert.deepEqual(db.old.k[kMid], [2, 120]);
  assert.equal(db.old.h[18], 2);
  assert.equal(db.old.days, 2);
  assert.ok(db.days[core.dayKey(d5)]);
});

test('seedFromHistory runs once, gives 1 play / 0s per item, and never mutates input history', () => {
  const db = core.createEmptyDb();
  const history = [
    { id: 'HIST1111111', platform: 'youtube', title: 'Old Hit', artist: 'Retro', playedAt: localDate(2026, 12, 20, 8, 0).getTime() },
    { id: 'HIST2222222', platform: 'ytmusic', title: 'New Wave', artist: 'Synth', playedAt: localDate(2026, 12, 21, 9, 0).toISOString() },
    { id: 'NO_DATE1111', platform: 'youtube', title: 'Missing Date', artist: 'Nobody' }
  ];
  const snapshot = JSON.stringify(history);

  const first = core.seedFromHistory(db, history);
  assert.equal(first, 2);
  assert.equal(db.imported, true);
  assert.equal(JSON.stringify(history), snapshot, 'history array untouched');

  const second = core.seedFromHistory(db, history);
  assert.equal(second, 0, 'never seeds twice');

  const summary = core.summarizeForPeriod(db, 30, localDate(2026, 12, 31, 12, 0));
  assert.equal(summary.totalPlays, 2);
  assert.equal(summary.totalSecs, 0);
  assert.equal(summary.totalMinutes, 0);
  assert.equal(summary.hourly[8], 1);
  assert.equal(summary.hourly[9], 1);
});

test('summarizeForPeriod computes previous-period deltas, streak, artists, and decades', () => {
  const now = localDate(2026, 12, 31, 12, 0);
  const db = core.createEmptyDb();
  const k1 = core.rememberTrack(db, { id: 'DECADE80S11', title: 'Neon 1984', artist: 'Pulse' });
  const k2 = core.rememberTrack(db, { id: 'DECADE20S11', title: 'Glass Horizon', artist: 'Pulse' });
  const k3 = core.rememberTrack(db, { id: 'PREV1111111', title: 'Last Week', artist: 'Echo' });

  core.addEntry(db, k1, 2, 300, localDate(2026, 12, 29, 22, 0));
  core.addEntry(db, k2, 1, 180, localDate(2026, 12, 30, 22, 0));
  core.addEntry(db, k3, 1, 120, localDate(2026, 12, 20, 15, 0)); // previous 7d window

  const sum7 = core.summarizeForPeriod(db, 7, now);
  assert.equal(sum7.totalPlays, 3);
  assert.equal(sum7.totalSecs, 480);
  assert.equal(sum7.totalMinutes, 8);
  assert.equal(sum7.streak, 2);
  assert.equal(sum7.activeDays, 2);
  assert.equal(sum7.topArtists.length, 1);
  assert.equal(sum7.topArtists[0].artist, 'Pulse');
  assert.equal(sum7.topArtists[0].plays, 3);
  assert.equal(sum7.decades[0].decade, '1980s');
  assert.equal(sum7.previous.totalPlays, 1);
  assert.equal(sum7.previous.totalMinutes, 2);
});
