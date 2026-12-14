const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesRule, evaluateSmartPlaylist } = require('../src/shared/smart-playlist-core.js');

const DAY_MS = 86400000;
const NOW = 1700000000000;

const tracks = [
  { id: '1', artist: 'Daft Punk', playCount: 10, lastPlayedAt: NOW - 5 * DAY_MS, liked: true },
  { id: '2', artist: 'Justice', playCount: 2, lastPlayedAt: NOW - 100 * DAY_MS, liked: true },
  { id: '3', artist: 'daft punk', playCount: 5, lastPlayedAt: NOW - 30 * DAY_MS, liked: false },
];

test('matchesRule supports playCount operators', () => {
  assert.equal(matchesRule(tracks[0], { field: 'playCount', op: '>', value: 5 }, NOW), true);
  assert.equal(matchesRule(tracks[2], { field: 'playCount', op: '>=', value: 5 }, NOW), true);
  assert.equal(matchesRule(tracks[1], { field: 'playCount', op: '<', value: 5 }, NOW), true);
  assert.equal(matchesRule(tracks[2], { field: 'playCount', op: '==', value: 5 }, NOW), true);
});

test('matchesRule supports withinDays boundary and notWithinDays', () => {
  assert.equal(matchesRule(tracks[2], { field: 'lastPlayedAt', op: 'withinDays', value: 30 }, NOW), true);
  assert.equal(matchesRule(tracks[2], { field: 'lastPlayedAt', op: 'withinDays', value: 29 }, NOW), false);
  assert.equal(matchesRule(tracks[1], { field: 'lastPlayedAt', op: 'notWithinDays', value: 90 }, NOW), true);
  assert.equal(matchesRule(tracks[0], { field: 'lastPlayedAt', op: 'notWithinDays', value: 90 }, NOW), false);
});

test('matchesRule supports case-insensitive artist and liked', () => {
  assert.equal(matchesRule(tracks[0], { field: 'artist', op: 'includes', value: 'daft' }, NOW), true);
  assert.equal(matchesRule(tracks[2], { field: 'artist', op: 'equals', value: 'DAFT PUNK' }, NOW), true);
  assert.equal(matchesRule(tracks[0], { field: 'liked', op: 'equals', value: true }, NOW), true);
  assert.equal(matchesRule(tracks[2], { field: 'liked', op: 'equals', value: true }, NOW), false);
});

test('evaluateSmartPlaylist applies AND across rules and returns [] for empty rules', () => {
  assert.deepEqual(evaluateSmartPlaylist(tracks, [], NOW), []);
  const res = evaluateSmartPlaylist(tracks, [
    { field: 'playCount', op: '>=', value: 5 },
    { field: 'liked', op: 'equals', value: true },
  ], NOW);
  assert.deepEqual(res.map((t) => t.id), ['1']);
});
