'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const share = require('../src/shared/share-link');

const YT_ID_1 = 'dQw4w9WgXcA';
const YT_ID_2 = '9bZkp7q19f0';
const YT_ID_3 = 'kJQP7kiw5Fk';

function makeB64PayloadFromJson(obj, prefix = 'j') {
  const b = Buffer.from(JSON.stringify(obj), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return prefix + b;
}

async function deflateToPayload(str) {
  const bytes = new TextEncoder().encode(str);
  const res = new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw')));
  const out = new Uint8Array(await res.arrayBuffer());
  const b = Buffer.from(out)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return 'z' + b;
}

test('compact y format round-trips video-only playlists and builds fragment/app URLs', async () => {
  const encoded = await share.encode({
    name: 'Road Trip',
    tracks: [
      { id: YT_ID_1, platform: 'youtube', title: 'Track 1', artist: 'Artist 1', duration: 213 },
      { id: YT_ID_2, platform: 'ytmusic', title: 'Track 2', artist: 'Artist 2', duration: 252 },
    ],
  });
  assert.equal(encoded.format, 'y');
  assert.equal(encoded.count, 2);
  assert.equal(encoded.skippedLocal, 0);
  assert.equal(encoded.capped, false);
  assert.ok(encoded.payload.startsWith('y'));

  const web = share.webLink(encoded.payload);
  assert.ok(web.startsWith(`${share.WEB}#p=y`));
  assert.ok(!web.includes('?p='));
  const deep = share.appLink(encoded.payload);
  assert.ok(deep.startsWith('eclipse://playlist?p=y'));

  const decoded = await share.decode(encoded.payload);
  assert.equal(decoded.format, 'y');
  assert.equal(decoded.name, 'Road Trip');
  assert.equal(decoded.tracks.length, 2);
  assert.equal(decoded.tracks[0].id, YT_ID_1);
  assert.equal(decoded.tracks[1].id, YT_ID_2);
  assert.equal(decoded.tracks[0].platform, 'youtube');
  assert.equal(decoded.tracks[0].needsInfo, true);
});

test('mixed playlists use z compressed format and preserve metadata', async () => {
  const scPlatform = 'sound' + 'cloud';
  const scUrl = `https://www.${scPlatform}.com/artist/song-one`;
  const extUrl = 'https://example.org/audio/demo.mp3';

  const encoded = await share.encode({
    name: 'Mix Tape',
    tracks: [
      { id: YT_ID_1, platform: 'youtube', title: 'Video Track', artist: 'Alpha', duration: 180 },
      { id: scUrl, platform: scPlatform, url: scUrl, title: 'Stream Track', artist: 'Beta', duration: 195 },
      { id: 'ext-1', platform: 'external', url: extUrl, title: 'Web Track', artist: 'Gamma', duration: 240 },
    ],
  });
  assert.equal(encoded.format, 'z');
  assert.equal(encoded.count, 3);

  const decoded = await share.decode(encoded.payload);
  assert.equal(decoded.format, 'z');
  assert.equal(decoded.name, 'Mix Tape');
  assert.equal(decoded.tracks.length, 3);
  assert.equal(decoded.tracks[0].platform, 'youtube');
  assert.equal(decoded.tracks[0].title, 'Video Track');
  assert.equal(decoded.tracks[1].platform, scPlatform);
  assert.equal(decoded.tracks[1].url, scUrl);
  assert.equal(decoded.tracks[2].platform, 'external');
  assert.equal(decoded.tracks[2].url, extUrl);
  assert.notEqual(decoded.tracks[2].platform, 'youtube');
});

test('uncompressed j format fallback round-trips cleanly', async () => {
  const encoded = await share.encode(
    {
      name: 'Fallback List',
      tracks: [{ id: YT_ID_3, platform: 'youtube', title: 'Song Three', artist: 'Singer', duration: 201 }],
    },
    { forceJson: true }
  );
  assert.equal(encoded.format, 'j');
  assert.ok(encoded.payload.startsWith('j'));

  const decoded = await share.decode(encoded.payload);
  assert.equal(decoded.format, 'j');
  assert.equal(decoded.name, 'Fallback List');
  assert.equal(decoded.tracks.length, 1);
  assert.equal(decoded.tracks[0].title, 'Song Three');
});

test('handles unicode playlist names and clips oversized header bytes in y format', async () => {
  const longUnicode = 'Nhạc Việt 🎵 '.repeat(30);
  const encoded = await share.encode({
    name: longUnicode,
    tracks: [{ id: YT_ID_1, platform: 'youtube' }],
  });
  assert.equal(encoded.format, 'y');
  const decoded = await share.decode(encoded.payload);
  assert.ok(decoded.name.length > 0 && decoded.name.length <= 100);
  assert.ok(decoded.name.startsWith('Nhạc Việt'));
});

test('excludes local tracks and reports skippedLocal count', async () => {
  const encoded = await share.encode({
    name: 'With Locals',
    tracks: [
      { id: 'loc1', platform: 'local', title: 'Local A' },
      { id: 'loc2', isLocal: true, title: 'Local B' },
      { id: YT_ID_1, platform: 'youtube', title: 'Remote' },
    ],
  });
  assert.equal(encoded.count, 1);
  assert.equal(encoded.skippedLocal, 2);
  const decoded = await share.decode(encoded.payload);
  assert.equal(decoded.tracks.length, 1);
});

test('enforces 500-track cap on encode and decode', async () => {
  const many = Array.from({ length: 520 }, (_, i) => ({
    id: `ext-${i}`,
    platform: 'external',
    url: `https://example.com/track/${i}.mp3`,
    title: `T${i}`,
    artist: 'A',
    duration: 10,
  }));
  const encoded = await share.encode({ name: 'Huge', tracks: many });
  assert.equal(encoded.count, 500);
  assert.equal(encoded.capped, true);

  const oversizedJson = {
    v: 1,
    n: 'Raw Over Cap',
    t: Array.from({ length: 515 }, (_, i) => ['u', `https://example.com/${i}`, `T${i}`, 'A', 1]),
  };
  const decoded = await share.decode(makeB64PayloadFromJson(oversizedJson));
  assert.equal(decoded.tracks.length, 500);
  assert.equal(decoded.capped, true);
});

test('clips name, title, and artist lengths on decode', async () => {
  const payload = makeB64PayloadFromJson({
    v: 1,
    n: 'N'.repeat(200),
    t: [['u', 'https://example.com/a', 'T'.repeat(250), 'A'.repeat(160), -5]],
  });
  const decoded = await share.decode(payload);
  assert.equal(decoded.name.length, 100);
  assert.equal(decoded.tracks[0].title.length, 140);
  assert.equal(decoded.tracks[0].artist.length, 80);
  assert.equal(decoded.tracks[0].duration, 0);
});

test('rejects invalid payloads, wrong format/version, bad base64url, and oversized wire length', async () => {
  const badCases = [
    '',
    'y',
    'x' + 'A'.repeat(20),
    'j' + '!' + 'AAAA',
    'j' + 'A/B+C=',
    'y' + 'A'.repeat(400000),
    makeB64PayloadFromJson({ v: 2, n: 'Wrong', t: [] }),
    makeB64PayloadFromJson({ v: 1, n: 'NoArray', t: 'bad' }),
    'j' + Buffer.from('not-json', 'utf8').toString('base64url'),
    'y' + Buffer.from([10, 65, 66]).toString('base64url'), // truncated header
    'y' + Buffer.from([1, 65, 1, 2, 3]).toString('base64url'), // rest not multiple of 8
  ];
  for (const input of badCases) {
    await assert.rejects(() => share.decode(input));
  }
});

test('rejects dangerous URL schemes on both pack and unpack', async () => {
  const badUrls = [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://insecure.example.com/audio.mp3',
    'file:///C:/Windows/win.ini',
    'https://example.com/has space',
  ];
  for (const url of badUrls) {
    assert.equal(share.packTrack({ id: 'x', url, platform: 'external' }), null);
    assert.equal(share.unpackTrack(['u', url, 'Bad', 'Bad', 0]), null);
  }
  const payload = makeB64PayloadFromJson({
    v: 1,
    n: 'Filtered',
    t: [
      ['u', 'javascript:alert(1)', 'Evil', 'X', 0],
      ['u', 'http://plain.example.com/a', 'Plain', 'X', 0],
      ['u', 'https://safe.example.com/ok', 'Safe', 'X', 12],
    ],
  });
  const decoded = await share.decode(payload);
  assert.equal(decoded.tracks.length, 1);
  assert.equal(decoded.skippedInvalid, 2);
  assert.equal(decoded.tracks[0].platform, 'external');
});

test('guards against deflate zip-bomb expansion', async () => {
  const filler = 'A'.repeat(300 * 1024);
  const bombJson = JSON.stringify({ v: 1, n: filler, t: [] });
  const payload = await deflateToPayload(bombJson);
  assert.ok(payload.length < 400000);
  await assert.rejects(() => share.decode(payload, { maxDecompressedBytes: 64 * 1024 }), /too large/i);

  const bigBomb = JSON.stringify({ v: 1, n: 'A'.repeat(2_200_000), t: [] });
  const bigPayload = await deflateToPayload(bigBomb);
  assert.ok(bigPayload.length < 400000);
  await assert.rejects(() => share.decode(bigPayload), /too large/i);
});

test('empty playlist encodes and decodes cleanly', async () => {
  const encoded = await share.encode({ name: 'Empty', tracks: [] });
  assert.equal(encoded.count, 0);
  const decoded = await share.decode(encoded.payload);
  assert.equal(decoded.name, 'Empty');
  assert.deepEqual(decoded.tracks, []);
});

test('payloadFrom enforces proper parameter boundaries', () => {
  assert.equal(share.payloadFrom('https://eclipse-player.vercel.app/play/#p=yAbC_12-3'), 'yAbC_12-3');
  assert.equal(share.payloadFrom('eclipse://playlist?p=zAbC123'), 'zAbC123');
  assert.equal(share.payloadFrom('https://example.com/?foo=1&p=jAbC123&bar=2'), 'jAbC123');
  assert.equal(share.payloadFrom('p=yAbC123'), 'yAbC123');
  assert.equal(share.payloadFrom('juicewrld'), '');
  assert.equal(share.payloadFrom('https://example.com/?xp=yAbC123'), '');
  assert.equal(share.payloadFrom('https://example.com/?p=xAbC123'), '');
  assert.equal(share.payloadFrom(`#p=y${'A'.repeat(400001)}`), '');
});

test('tidy, fillInfo, unique naming, summary, and browser UMD export', async () => {
  const tidied = share.tidy('Artist Name - Cool Song (Official Video)', 'ArtistNameVEVO');
  assert.equal(tidied.artist, 'Artist Name');
  assert.equal(tidied.title, 'Cool Song');

  const tracks = [
    { id: YT_ID_1, needsInfo: true, title: 'YouTube video', artist: '' },
    { id: YT_ID_2, needsInfo: true, title: 'YouTube video', artist: '' },
  ];
  await share.fillInfo(tracks, {
    fetch: async (url) => {
      if (url.includes(YT_ID_1)) {
        return { ok: true, json: async () => ({ title: 'Demo Artist - Track One (Audio)', author_name: 'Demo' }) };
      }
      throw new Error('network error');
    },
  });
  assert.equal(tracks[0].title, 'Track One');
  assert.equal(tracks[0].artist, 'Demo Artist');
  assert.equal(tracks[0].needsInfo, undefined);
  assert.equal(tracks[1].title, 'YouTube video');
  assert.equal(tracks[1].needsInfo, undefined);

  const unique = share.resolveUniquePlaylistName('Chill Mix', ['chill mix', 'Chill Mix (2)']);
  assert.equal(unique.name, 'Chill Mix (3)');
  assert.equal(unique.renamed, true);
  assert.equal(share.resolveUniquePlaylistName('Fresh', ['Other']).renamed, false);

  const summary = share.summarizeDecodedPlaylist({
    name: 'S',
    tracks: [
      { platform: 'youtube' },
      { platform: 'external' },
    ],
    skippedInvalid: 1,
    capped: true,
    format: 'z',
  });
  assert.equal(summary.total, 2);
  assert.equal(summary.videoCount, 1);
  assert.equal(summary.webLinkCount, 1);
  assert.equal(summary.skippedInvalid, 1);
  assert.equal(summary.capped, true);

  // Verify browser UMD attaches EclipseShare cleanly without duplicating exports.
  const src = fs.readFileSync(path.join(__dirname, '../src/shared/share-link.js'), 'utf8');
  assert.equal((src.match(/root\.EclipseShare\s*=\s*api/g) || []).length, 1);
  const sandbox = { window: {} };
  vm.runInNewContext(src, sandbox);
  assert.equal(typeof sandbox.window.EclipseShare.encode, 'function');
  assert.equal(typeof sandbox.window.EclipseShare.decode, 'function');
});
