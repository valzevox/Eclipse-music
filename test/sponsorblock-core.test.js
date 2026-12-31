// test/sponsorblock-core.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const sbCore = require('../src/shared/sponsorblock-core');

const VID_A = 'dQw4w9WgXcQ';
const VID_B = 'M7lc1UVf-VE';

test('isValidYouTubeVideoId validates exact 11-char IDs', () => {
  assert.strictEqual(sbCore.isValidYouTubeVideoId(VID_A), true);
  assert.strictEqual(sbCore.isValidYouTubeVideoId(VID_B), true);
  assert.strictEqual(sbCore.isValidYouTubeVideoId('abc_123-XYZ'), true);

  assert.strictEqual(sbCore.isValidYouTubeVideoId(''), false);
  assert.strictEqual(sbCore.isValidYouTubeVideoId('short'), false);
  assert.strictEqual(sbCore.isValidYouTubeVideoId('too_long_1234'), false);
  assert.strictEqual(sbCore.isValidYouTubeVideoId('bad!char123'), false);
  assert.strictEqual(sbCore.isValidYouTubeVideoId(` ${VID_A}`), false);
  assert.strictEqual(sbCore.isValidYouTubeVideoId(null), false);
  assert.strictEqual(sbCore.isValidYouTubeVideoId(12345678901), false);
});

test('isEligibleTrack rejects local, non-YouTube, and invalid tracks', () => {
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, platform: 'ytmusic' }), true);
  assert.strictEqual(sbCore.isEligibleTrack({ videoId: VID_B, platform: 'youtube' }), true);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, platform: 'ytm_library' }), true);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A }), true);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, url: `https://music.youtube.com/watch?v=${VID_A}` }), true);

  assert.strictEqual(sbCore.isEligibleTrack(null), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, platform: 'local' }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, isLocal: true }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, path: 'C:/music/song.mp3' }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, filePath: '/tmp/song.flac' }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, platform: 'podcast' }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, platform: 'radio' }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, url: 'file:///C:/song.mp3' }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: VID_A, url: 'https://example.org/stream.mp3' }), false);
  assert.strictEqual(sbCore.isEligibleTrack({ id: 'local-123', platform: 'ytmusic' }), false);
});

test('isEnabledFromSetting preserves PC default-on compatibility', () => {
  assert.strictEqual(sbCore.isEnabledFromSetting(null), true);
  assert.strictEqual(sbCore.isEnabledFromSetting(undefined), true);
  assert.strictEqual(sbCore.isEnabledFromSetting('1'), true);
  assert.strictEqual(sbCore.isEnabledFromSetting('0'), false);
});

test('parseEnabledCategories handles defaults, subsets, empty array, and invalid values', () => {
  const all = sbCore.parseEnabledCategories(null);
  assert.strictEqual(all.size, sbCore.VALID_CATEGORIES.length);

  const corrupt = sbCore.parseEnabledCategories('{bad json');
  assert.strictEqual(corrupt.size, sbCore.VALID_CATEGORIES.length);

  const subset = sbCore.parseEnabledCategories(JSON.stringify(['sponsor', 'outro', 'unknown_cat']));
  assert.deepStrictEqual(Array.from(subset).sort(), ['outro', 'sponsor']);

  const none = sbCore.parseEnabledCategories('[]');
  assert.strictEqual(none.size, 0);
});

test('parseSegments validates fields, preserves UUID, falls back deterministically, and dedupes', () => {
  const raw = [
    { category: 'sponsor', segment: [10, 25], UUID: 'uuid-1' },
    { category: 'sponsor', segment: [10, 25], UUID: 'uuid-1' }, // duplicate UUID
    { category: 'intro', segment: [0, 8] }, // missing UUID -> deterministic fallback
    { category: 'outro', start: 180, end: 200, UUID: 'uuid-outro' }, // already-normalized shape
    { category: 'invalid_cat', segment: [5, 10], UUID: 'bad-cat' },
    { category: 'sponsor', segment: [-1, 5], UUID: 'neg-start' },
    { category: 'sponsor', segment: [10, 10], UUID: 'zero-len' },
    { category: 'sponsor', segment: [15, 10], UUID: 'rev-range' },
    { category: 'sponsor', segment: [NaN, 10], UUID: 'nan-start' },
    { category: 'sponsor', segment: ['5', 10], UUID: 'str-start' },
    { category: 'sponsor', segment: [5], UUID: 'short-tuple' },
    null
  ];

  const parsedA = sbCore.parseSegments(raw, VID_A);
  const parsedB = sbCore.parseSegments(raw, VID_A);

  assert.strictEqual(parsedA.length, 3);
  assert.deepStrictEqual(parsedA.map((s) => s.category), ['intro', 'sponsor', 'outro']);
  assert.strictEqual(parsedA[0].UUID, 'sb_intro_0.000_8.000');
  assert.strictEqual(parsedA[0].UUID, parsedB[0].UUID);
  assert.strictEqual(parsedA[1].UUID, 'uuid-1');
  assert.strictEqual(parsedA[2].UUID, 'uuid-outro');
});

test('parseSegments filters hash-prefix bucket array strictly by exact videoID', () => {
  const buckets = [
    {
      videoID: VID_B,
      segments: [{ category: 'sponsor', segment: [5, 20], UUID: 'wrong-vid-uuid' }]
    },
    {
      videoID: VID_A,
      segments: [
        { category: 'intro', segment: [0, 12], UUID: 'right-intro' },
        { category: 'music_offtopic', segment: [120, 140], UUID: 'right-offtopic' }
      ]
    }
  ];

  const filtered = sbCore.parseSegments(buckets, VID_A);
  assert.strictEqual(filtered.length, 2);
  assert.deepStrictEqual(filtered.map((s) => s.UUID), ['right-intro', 'right-offtopic']);

  assert.deepStrictEqual(sbCore.parseSegments(buckets, 'zzzzzzzzzzz'), []);
  assert.deepStrictEqual(sbCore.parseSegments(buckets, ''), []);
});

test('findSegmentToSkip enforces category filter, boundaries, 0.5s guard, and UUID dedup', () => {
  const segments = [
    { category: 'intro', start: 0, end: 10, UUID: 'u-intro' },
    { category: 'sponsor', start: 30, end: 40, UUID: 'u-sponsor' },
    { category: 'selfpromo', start: 30, end: 40, UUID: 'u-same-end' }, // shares end with u-sponsor
    { category: 'outro', start: 100, end: 120, UUID: 'u-outro' }
  ];
  const enabled = new Set(['intro', 'sponsor', 'selfpromo']);
  const skipped = new Set();

  // Intro triggers at start
  let hit = sbCore.findSegmentToSkip({ currentTime: 0.2, segments, enabledCategories: enabled, skippedUuids: skipped });
  assert.ok(hit);
  assert.strictEqual(hit.uuid, 'u-intro');
  assert.strictEqual(hit.seekTo, 10);

  // 0.5s end-guard: exact 0.5s remaining must NOT trigger
  assert.strictEqual(
    sbCore.findSegmentToSkip({ currentTime: 9.5, segments, enabledCategories: enabled, skippedUuids: skipped }),
    null
  );
  // 0.51s remaining MUST trigger
  hit = sbCore.findSegmentToSkip({ currentTime: 9.49, segments, enabledCategories: enabled, skippedUuids: skipped });
  assert.ok(hit);
  assert.strictEqual(hit.uuid, 'u-intro');

  // Lead-in boundary (start - 0.25)
  assert.strictEqual(
    sbCore.findSegmentToSkip({ currentTime: 29.74, segments, enabledCategories: enabled, skippedUuids: skipped }),
    null
  );
  hit = sbCore.findSegmentToSkip({ currentTime: 29.75, segments, enabledCategories: enabled, skippedUuids: skipped });
  assert.ok(hit);
  assert.strictEqual(hit.uuid, 'u-sponsor');

  // Once u-sponsor is skipped, u-same-end (same end time, distinct UUID!) still triggers
  skipped.add('u-sponsor');
  hit = sbCore.findSegmentToSkip({ currentTime: 30.1, segments, enabledCategories: enabled, skippedUuids: skipped });
  assert.ok(hit);
  assert.strictEqual(hit.uuid, 'u-same-end');

  // Once u-same-end is also skipped, neither triggers again
  skipped.add('u-same-end');
  assert.strictEqual(
    sbCore.findSegmentToSkip({ currentTime: 30.1, segments, enabledCategories: enabled, skippedUuids: skipped }),
    null
  );

  // Disabled category ('outro') is never skipped
  assert.strictEqual(
    sbCore.findSegmentToSkip({ currentTime: 105, segments, enabledCategories: enabled, skippedUuids: skipped }),
    null
  );
});

test('findSegmentToSkip handles raw duplicate UUID entries safely', () => {
  const dupSegments = [
    { category: 'sponsor', start: 10, end: 25, UUID: 'dup-uuid' },
    { category: 'sponsor', start: 10, end: 25, UUID: 'dup-uuid' }
  ];
  const skipped = new Set();

  const first = sbCore.findSegmentToSkip({ currentTime: 12, segments: dupSegments, skippedUuids: skipped });
  assert.ok(first);
  assert.strictEqual(first.uuid, 'dup-uuid');
  skipped.add(first.uuid);

  const second = sbCore.findSegmentToSkip({ currentTime: 12, segments: dupSegments, skippedUuids: skipped });
  assert.strictEqual(second, null);
});

test('manual seek preserves skipped UUIDs while track switch and repeat-one reset them', () => {
  const segments = [{ category: 'sponsor', start: 20, end: 40, UUID: 'u-1' }];
  const skipped = new Set(['u-1']);

  // Manual seek back into segment does NOT re-arm skip (no infinite seek loop)
  sbCore.handleManualSeek(skipped);
  assert.strictEqual(skipped.has('u-1'), true);
  assert.strictEqual(
    sbCore.findSegmentToSkip({ currentTime: 25, segments, skippedUuids: skipped }),
    null
  );

  // Repeat-one restart clears Set so segment skips on next pass
  sbCore.resetSkippedForRepeatOne(skipped);
  assert.strictEqual(skipped.size, 0);
  const afterRepeat = sbCore.findSegmentToSkip({ currentTime: 25, segments, skippedUuids: skipped });
  assert.ok(afterRepeat);
  assert.strictEqual(afterRepeat.uuid, 'u-1');

  // Track switch clears Set
  skipped.add('u-1');
  sbCore.resetSkippedForTrackChange(skipped);
  assert.strictEqual(skipped.size, 0);
});
