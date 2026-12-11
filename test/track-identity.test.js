const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyTrackIdProvenance } = require('../src/shared/track-identity');

test('P0-B1a: classifyTrackIdProvenance classifies provenance-first with 11-char regex fallback', () => {
  assert.deepEqual(
    classifyTrackIdProvenance({ id: 'dQw4w9WgXcQ', platform: 'ytmusic' }),
    { idType: 'real_yt', source: 'ytmusic' }
  );
  assert.deepEqual(
    classifyTrackIdProvenance({ id: 'sp_12345', platform: 'ytmusic' }),
    { idType: 'pseudo', source: 'ytmusic' }
  );
  assert.deepEqual(
    classifyTrackIdProvenance({ id: 'dQw4w9WgXcQ' }),
    { idType: 'real_yt', source: 'regex_fallback' }
  );
  assert.deepEqual(
    classifyTrackIdProvenance({ id: 'local_1', path: 'D:\\Music\\a.mp3' }),
    { idType: 'local', source: 'local' }
  );
  assert.deepEqual(
    classifyTrackIdProvenance({ id: 'sc_1', url: 'https://soundcloud.com/a/b' }),
    { idType: 'real_sc', source: 'soundcloud' }
  );
});
