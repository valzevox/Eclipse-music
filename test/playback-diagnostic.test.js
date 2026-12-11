const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPlaybackDiagnostic } = require('../src/shared/playback-diagnostic');

test('P0-E: buildPlaybackDiagnostic uses explicit allowlist and strips all sensitive URLs/headers/tokens', () => {
  const diag = buildPlaybackDiagnostic({
    track: { id: 'dQw4w9WgXcQ', platform: 'ytmusic' },
    resolvedId: 'dQw4w9WgXcQ',
    resolvedTitle: 'Never Gonna Give You Up',
    resolvedArtist: 'Rick Astley',
    resolvedDuration: 213,
    matchScore: 98,
    matchReason: 'MATCHED',
    resolverPath: 'innertube_ios',
    timeoutSec: 20,
    // Sensitive fields that MUST NOT appear in output
    streamUrl: 'https://rr1---sn-abc.googlevideo.com/videoplayback?signature=SECRET_SIG',
    proxyUrl: 'http://127.0.0.1:38472/proxy?token=SECRET_TOKEN',
    Authorization: 'SAPISIDHASH 12345_abcdef',
    Cookie: 'SAPISID=SECRET_COOKIE'
  });

  assert.equal(diag.originalId, 'dQw4w9WgXcQ');
  assert.equal(diag.idType, 'real_yt');
  assert.equal(diag.timeoutSec, 20);

  const json = JSON.stringify(diag);
  assert.equal(/googlevideo\.com|Authorization|Cookie|SAPISIDHASH|signature/i.test(json), false);
});
