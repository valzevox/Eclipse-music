const test = require('node:test');
const assert = require('node:assert/strict');
const { buildListenPayload } = require('../src/shared/listenbrainz-core.js');

test('buildListenPayload builds playing_now without listened_at', () => {
  const payload = buildListenPayload('playing_now', { title: '  Song A ', artist: ' Artist B ' }, 1700000000);
  assert.deepEqual(payload, {
    listen_type: 'playing_now',
    payload: [{
      track_metadata: {
        artist_name: 'Artist B',
        track_name: 'Song A',
      },
    }],
  });
});

test('buildListenPayload builds single with listened_at', () => {
  const payload = buildListenPayload('single', { title: 'Song A', artist: 'Artist B' }, 1700000123);
  assert.deepEqual(payload, {
    listen_type: 'single',
    payload: [{
      listened_at: 1700000123,
      track_metadata: {
        artist_name: 'Artist B',
        track_name: 'Song A',
      },
    }],
  });
});

test('buildListenPayload returns null when artist or title is missing', () => {
  assert.equal(buildListenPayload('single', { title: 'Song A', artist: '   ' }, 1700000000), null);
  assert.equal(buildListenPayload('single', { title: '', artist: 'Artist B' }, 1700000000), null);
  assert.equal(buildListenPayload('single', null, 1700000000), null);
});
