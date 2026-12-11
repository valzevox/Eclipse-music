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

test('P0-B2/B3: selectPlaybackCandidate enforces score, duration, version-tag, and margin gates', () => {
  const { selectPlaybackCandidate, validateResolvedTrackIdentity } = require('../src/shared/track-identity');

  assert.equal(selectPlaybackCandidate([], { title: 'Supercar' }).reason, 'NO_MATCH');

  const mismatched = selectPlaybackCandidate(
    [{ id: 'wrong1', title: 'Cơn Mưa Ngang Qua', duration: 240, score: 40 }],
    { title: 'Supercar', artist: 'Sơn Tùng M-TP', duration: 200 }
  );
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.reason, 'LOW_CONFIDENCE');

  const karaokeTrap = selectPlaybackCandidate(
    [{ id: 'kar1', title: 'Supercar (Karaoke Version)', duration: 200, score: 80 }],
    { title: 'Supercar', duration: 200 }
  );
  assert.equal(karaokeTrap.ok, false);
  assert.equal(karaokeTrap.reason, 'LOW_CONFIDENCE');

  const good = selectPlaybackCandidate(
    [
      { id: 'ok1', title: 'Supercar - Sơn Tùng M-TP', duration: 201, score: 92 },
      { id: 'ok2', title: 'Supercar Live', duration: 200, score: 50 }
    ],
    { title: 'Supercar', duration: 200 }
  );
  assert.equal(good.ok, true);
  assert.equal(good.candidate.id, 'ok1');

  assert.equal(
    validateResolvedTrackIdentity({ title: 'Supercar' }, { resolvedTitle: 'Cơn Mưa Ngang Qua' }).reason,
    'TRACK_IDENTITY_MISMATCH'
  );
  assert.equal(
    validateResolvedTrackIdentity({ title: 'Supercar' }, { resolvedTitle: 'Supercar (Official Audio)' }).ok,
    true
  );
});

test('P0-B2: server.js wires selectPlaybackCandidate only in handleStreamInfo and leaves matchAndResolveTrack untouched', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');

  assert.match(serverSrc, /const\s*\{\s*selectPlaybackCandidate\s*\}\s*=\s*require\(['"]\.\.\/shared\/track-identity['"]\)/);

  const streamInfoStart = serverSrc.indexOf('async function handleStreamInfo(');
  const streamInfoEnd = serverSrc.indexOf('\nfunction ', streamInfoStart + 1);
  const streamInfoBody = serverSrc.slice(streamInfoStart, streamInfoEnd > streamInfoStart ? streamInfoEnd : undefined);
  assert.ok(streamInfoBody.includes('selectPlaybackCandidate('), 'handleStreamInfo must call selectPlaybackCandidate');

  const matchStart = serverSrc.indexOf('async function matchAndResolveTrack(');
  const matchEnd = serverSrc.indexOf('\nasync function ', matchStart + 1);
  const matchBody = serverSrc.slice(matchStart, matchEnd > matchStart ? matchEnd : undefined);
  assert.ok(!matchBody.includes('selectPlaybackCandidate'), 'matchAndResolveTrack must remain untouched');
});
