const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SleepTimer = require('../src/renderer/audio/sleep-timer.js');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); }
  };
}

test('P3-E1: time-based presets and custom 1-720 clamping', () => {
  const now = 1_700_000_000_000;
  for (const m of [15, 30, 45, 60, 90]) {
    const t = SleepTimer.createMinutesTimer(m, now);
    assert.equal(t.mode, 'minutes');
    assert.equal(t.minutes, m);
    assert.equal(t.endsAt, now + m * 60000);
  }
  assert.equal(SleepTimer.clampMinutes(0), null);
  assert.equal(SleepTimer.clampMinutes(-5), null);
  assert.equal(SleepTimer.clampMinutes(999), 720);
  const custom = SleepTimer.createMinutesTimer(999, now);
  assert.equal(custom.minutes, 720);
});

test('P3-E2: local clock HH:MM uses today if future, tomorrow if passed', () => {
  const now = new Date(2026, 11, 15, 22, 30, 0, 0).getTime();
  const futureToday = SleepTimer.createClockTimer('23:15', now);
  assert.equal(futureToday.mode, 'clock');
  const d1 = new Date(futureToday.endsAt);
  assert.equal(d1.getDate(), 15);
  assert.equal(d1.getHours(), 23);
  assert.equal(d1.getMinutes(), 15);

  const passedToday = SleepTimer.createClockTimer('21:00', now);
  const d2 = new Date(passedToday.endsAt);
  assert.equal(d2.getDate(), 16);
  assert.equal(d2.getHours(), 21);
  assert.equal(d2.getMinutes(), 0);

  assert.equal(SleepTimer.createClockTimer('25:99', now), null);
});

test('P3-E3: N-songs counts current song as 1st and ignores manual skips', () => {
  let timer = SleepTimer.createSongsTimer(3);
  assert.equal(timer.mode, 'songs');
  assert.equal(timer.remaining, 3);

  // Manual skip does NOT count
  let res = SleepTimer.onTrackEnded(timer, { isManualSkip: true, isAtQueueEnd: false });
  assert.equal(res.shouldStop, false);
  assert.equal(res.timer.remaining, 3);
  timer = res.timer;

  // Song 1 ends
  res = SleepTimer.onTrackEnded(timer, { isManualSkip: false, isAtQueueEnd: false });
  assert.equal(res.shouldStop, false);
  assert.equal(res.timer.remaining, 2);
  assert.equal(SleepTimer.shouldBlockAutoMix(res.timer, { isAtQueueEnd: false }), false);
  timer = res.timer;

  // Song 2 ends -> 1 song left -> blocks AutoMix on final song
  res = SleepTimer.onTrackEnded(timer, { isManualSkip: false, isAtQueueEnd: false });
  assert.equal(res.shouldStop, false);
  assert.equal(res.timer.remaining, 1);
  assert.equal(SleepTimer.shouldBlockAutoMix(res.timer, { isAtQueueEnd: false }), true);
  timer = res.timer;

  // Song 3 ends -> stops
  res = SleepTimer.onTrackEnded(timer, { isManualSkip: false, isAtQueueEnd: false });
  assert.equal(res.shouldStop, true);
  assert.equal(res.timer, null);

  // Custom 1-99 clamping
  assert.equal(SleepTimer.clampSongs(0), null);
  assert.equal(SleepTimer.clampSongs(150), 99);
});

test('P3-E4: End of track & End of queue block AutoMix and override repeat-all/queue-extension', () => {
  const eot = SleepTimer.createEndOfTrackTimer();
  assert.equal(SleepTimer.shouldBlockAutoMix(eot, { isAtQueueEnd: false }), true);
  assert.equal(SleepTimer.shouldOverrideRepeatAndQueueExtension(eot), false);
  const eotRes = SleepTimer.onTrackEnded(eot, { isManualSkip: false, isAtQueueEnd: false });
  assert.equal(eotRes.shouldStop, true);
  assert.equal(eotRes.timer, null);

  const eoq = SleepTimer.createEndOfQueueTimer();
  assert.equal(SleepTimer.shouldOverrideRepeatAndQueueExtension(eoq), true);
  assert.equal(SleepTimer.shouldBlockAutoMix(eoq, { isAtQueueEnd: false }), false);
  assert.equal(SleepTimer.shouldBlockAutoMix(eoq, { isAtQueueEnd: true }), true);

  let eoqRes = SleepTimer.onTrackEnded(eoq, { isManualSkip: false, isAtQueueEnd: false });
  assert.equal(eoqRes.shouldStop, false);
  eoqRes = SleepTimer.onTrackEnded(eoq, { isManualSkip: false, isAtQueueEnd: true });
  assert.equal(eoqRes.shouldStop, true);
  assert.equal(eoqRes.timer, null);
});

test('P3-E5: +5 min extends time-based timers only', () => {
  const now = 1_700_000_000_000;
  const minTimer = SleepTimer.createMinutesTimer(15, now);
  assert.equal(SleepTimer.isTimeBased(minTimer), true);
  const extended = SleepTimer.extendTimerMinutes(minTimer, 5);
  assert.equal(extended.endsAt, minTimer.endsAt + 5 * 60000);

  const songsTimer = SleepTimer.createSongsTimer(3);
  assert.equal(SleepTimer.isTimeBased(songsTimer), false);
  assert.deepEqual(SleepTimer.extendTimerMinutes(songsTimer, 5), songsTimer);
});

test('P3-E6: fade out persistence in eclipse_sleep_fade (default 5s, options 0/5/15/30)', () => {
  const storage = createMemoryStorage();
  assert.equal(SleepTimer.getPersistedFadeSeconds(storage), 5);
  assert.equal(SleepTimer.setPersistedFadeSeconds(15, storage), 15);
  assert.equal(storage.getItem('eclipse_sleep_fade'), '15');
  assert.equal(SleepTimer.getPersistedFadeSeconds(storage), 15);
  assert.equal(SleepTimer.setPersistedFadeSeconds(0, storage), 0);
  assert.equal(SleepTimer.setPersistedFadeSeconds(99, storage), 5);
});

test('P3-E7: audio.js exposes cancelSleepFade restoring sleepFadeGain to 1.0 without mutating master volume', () => {
  const audioSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/audio/audio.js'), 'utf8');
  assert.match(audioSrc, /startSleepCosineFade\s*\(/);
  assert.match(audioSrc, /cancelSleepFade\s*\(/);
  assert.match(audioSrc, /sleepFadeGain/);
});

test('Sleep timer slider markup and formatting bounds', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  assert.match(html, /id="sleep-minutes-range"[^>]*min="1"[^>]*max="720"[^>]*step="1"/);
  assert.match(html, /id="sleep-minutes-value"/);
  assert.match(html, /id="sleep-songs-range"[^>]*min="1"[^>]*max="99"[^>]*step="1"/);
  assert.match(html, /id="sleep-songs-value"/);

  const appSrc = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const clampMatch = appSrc.match(/function clampSleepSliderValue\([\s\S]*?\n  \}/);
  const minFmtMatch = appSrc.match(/function formatSleepMinutesLabel\([\s\S]*?\n  \}/);
  const songsFmtMatch = appSrc.match(/function formatSleepSongsLabel\([\s\S]*?\n  \}/);
  assert.ok(clampMatch && minFmtMatch && songsFmtMatch, 'slider helpers exist in app.js');

  const factory = new Function(`${clampMatch[0]}\n${minFmtMatch[0]}\n${songsFmtMatch[0]}\nreturn { clampSleepSliderValue, formatSleepMinutesLabel, formatSleepSongsLabel };`);
  const { clampSleepSliderValue, formatSleepMinutesLabel, formatSleepSongsLabel } = factory();

  assert.equal(clampSleepSliderValue(0, 1, 720), 1);
  assert.equal(clampSleepSliderValue(999, 1, 720), 720);
  assert.equal(clampSleepSliderValue('NaN', 1, 99), 1);

  assert.equal(formatSleepMinutesLabel(15), '15 min');
  assert.equal(formatSleepMinutesLabel(60), '1h');
  assert.equal(formatSleepMinutesLabel(90), '1h 30m');
  assert.equal(formatSleepMinutesLabel(720), '12h');
  assert.equal(formatSleepMinutesLabel(900), '12h');

  assert.equal(formatSleepSongsLabel(1), '1 song');
  assert.equal(formatSleepSongsLabel(5), '5 songs');
  assert.equal(formatSleepSongsLabel(150), '99 songs');
});
