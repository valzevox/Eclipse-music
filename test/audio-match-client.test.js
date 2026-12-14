// JavaScript / audio-match-client.test.js / Node test runner / Audio Match Client unit tests
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AUDIO_MATCH_TTL_MS,
  readAudioMatchCache,
  writeAudioMatchCache,
  invalidateAudioMatchCache,
  getEffectiveTrackTarget
} = require('../src/shared/audio-match-client.js');

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  };
}

test('getEffectiveTrackTarget uses _audio when match is present', () => {
  const track = {
    id: 'mv-123',
    url: 'https://example.com/mv-123',
    duration: 240,
    _audio: {
      id: 'audio-456',
      url: 'https://example.com/audio-456',
      duration: 210
    }
  };
  assert.deepEqual(getEffectiveTrackTarget(track), {
    id: 'audio-456',
    url: 'https://example.com/audio-456',
    duration: 210,
    isMatchedAudio: true
  });
});

test('getEffectiveTrackTarget uses original track when match is null', () => {
  const track = {
    id: 'mv-123',
    url: 'https://example.com/mv-123',
    duration: 240,
    _audio: null
  };
  assert.deepEqual(getEffectiveTrackTarget(track), {
    id: 'mv-123',
    url: 'https://example.com/mv-123',
    duration: 240,
    isMatchedAudio: false
  });
});

test('invalidateAudioMatchCache writes null match and readAudioMatchCache returns { hit: true, match: null }', () => {
  const storage = createMemoryStorage();
  const now = 1000000;
  writeAudioMatchCache(storage, 'mv-123', { id: 'audio-456' }, now);
  invalidateAudioMatchCache(storage, 'mv-123', now + 1000);
  const res = readAudioMatchCache(storage, 'mv-123', now + 2000);
  assert.deepEqual(res, { hit: true, match: null });
});

test('readAudioMatchCache returns { hit: false } when entry is older than 7 days', () => {
  const storage = createMemoryStorage();
  const now = 1000000;
  writeAudioMatchCache(storage, 'mv-123', { id: 'audio-456' }, now);
  const expired = readAudioMatchCache(storage, 'mv-123', now + AUDIO_MATCH_TTL_MS + 1);
  assert.deepEqual(expired, { hit: false });
});
