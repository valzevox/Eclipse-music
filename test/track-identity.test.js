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

test('P0-B4: wrong candidate Cơn Mưa Ngang Qua for Supercar - Sơn Tùng M-TP is rejected', () => {
  const { selectPlaybackCandidate } = require('../src/shared/track-identity');
  const wrongCandidate = {
    id: 'wrong123456',
    title: 'Cơn Mưa Ngang Qua',
    artist: 'Sơn Tùng M-TP',
    duration: 240,
    score: 35
  };
  const gate = selectPlaybackCandidate([wrongCandidate], {
    title: 'Supercar',
    duration: 210
  });
  assert.equal(gate.ok, false);
  assert.equal(gate.candidate, null);
});

test('P0-B4/B6: server.js routes ytsearch1/scsearch1 through runYtDlp + selectPlaybackCandidate and emits match metadata', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');
  const start = serverSrc.indexOf('async function handleStreamInfo(');
  const end = serverSrc.indexOf('\nfunction upgradeArtworkUrl(', start);
  const body = serverSrc.slice(start, end);
  assert.equal((body.match(/executeYtDlp\(/g) || []).length, 1, 'handleStreamInfo must not call executeYtDlp directly outside runYtDlp');
  assert.ok(body.includes('resolveValidatedYtDlpSearch'), 'Priority 4 must validate yt-dlp search candidates');
  assert.ok(body.includes('data.resolvedTitle = matchMeta.resolvedTitle'), 'sendStreamResponse must include resolvedTitle');
  assert.ok(body.includes('data.matchScore = matchMeta.matchScore'), 'sendStreamResponse must include matchScore');
  assert.ok(body.includes("code: (!isRealYtId && !isSc) ? 'LOW_CONFIDENCE' : 'NO_MATCH'"), 'must return structured LOW_CONFIDENCE/NO_MATCH');
});

test('P0-B5: track-source-store revalidates auto mappings, quarantines mismatches, and preserves manual & blocked', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const store = require('../src/server/track-source-store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-b5-'));
  store.configure({ userDataDir: tmpDir });

  await store.saveTrackSource('Sơn Tùng M-TP', 'Supercar', {
    provider: 'youtube',
    sourceId: 'badAutoId01',
    sourceMeta: { title: 'Cơn Mưa Ngang Qua', artist: 'Sơn Tùng M-TP' },
    selection: 'auto'
  });
  await store.blockTrackSource('Sơn Tùng M-TP', 'Supercar', 'blockedId99');

  const savedAuto = store.getSavedTrackSource('Sơn Tùng M-TP', 'Supercar');
  const autoCheck = store.validateAutoSource(savedAuto.selectedSource, {
    title: 'Supercar',
    artist: 'Sơn Tùng M-TP',
    provider: 'youtube'
  });
  assert.equal(autoCheck.valid, false);
  assert.equal(autoCheck.reason, 'title_mismatch');

  const cleared = await store.clearSelectedSource('Sơn Tùng M-TP', 'Supercar');
  assert.equal(cleared.selectedSource, null);
  assert.deepEqual(cleared.blockedSourceIds, ['blockedId99']);

  await store.saveTrackSource('Sơn Tùng M-TP', 'Supercar', {
    provider: 'youtube',
    sourceId: 'manualId001',
    sourceMeta: { title: 'Custom Upload', artist: 'Someone' },
    selection: 'manual'
  });
  const savedManual = store.getSavedTrackSource('Sơn Tùng M-TP', 'Supercar');
  const manualCheck = store.validateAutoSource(savedManual.selectedSource, {
    title: 'Supercar',
    artist: 'Sơn Tùng M-TP',
    provider: 'youtube'
  });
  assert.equal(manualCheck.valid, true);
  assert.equal(manualCheck.selection, 'manual');
});
