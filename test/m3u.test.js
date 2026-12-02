const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { parseM3U, serializeM3U } = require('../src/shared/m3u');

test('P1-2: parseM3U parses #EXTM3U, #PLAYLIST, #EXTINF, relative paths, and URLs', () => {
  const m3u = [
    '#EXTM3U',
    '#PLAYLIST:Night Drive',
    '#EXTINF:213,Rick Astley - Never Gonna Give You Up',
    'tracks/never.flac',
    '#EXTINF:180,Solo Title',
    'https://example.com/stream.mp3',
    'plain_file.mp3'
  ].join('\n');

  const parsed = parseM3U(m3u, path.join('D:', 'Music'));
  assert.equal(parsed.playlistName, 'Night Drive');
  assert.equal(parsed.tracks.length, 3);
  assert.deepEqual(parsed.tracks[0], {
    title: 'Never Gonna Give You Up',
    artist: 'Rick Astley',
    duration: 213,
    path: path.resolve(path.join('D:', 'Music'), 'tracks/never.flac')
  });
  assert.equal(parsed.tracks[1].title, 'Solo Title');
  assert.equal(parsed.tracks[1].path, 'https://example.com/stream.mp3');
  assert.equal(parsed.tracks[2].title, 'plain_file');
  assert.equal(parsed.tracks[2].artist, 'Unknown Artist');
});

test('P1-2: serializeM3U round-trips through parseM3U cleanly', () => {
  const input = [
    { title: 'Song A', artist: 'Artist A', duration: 195, path: 'C:\\Music\\a.mp3' },
    { title: 'Song B', artist: 'Unknown Artist', duration: 0, path: 'https://cdn.example.com/b.m4a' }
  ];
  const text = serializeM3U(input, 'My List');
  const reparsed = parseM3U(text);
  assert.equal(reparsed.playlistName, 'My List');
  assert.equal(reparsed.tracks.length, 2);
  assert.equal(reparsed.tracks[0].title, 'Song A');
  assert.equal(reparsed.tracks[0].artist, 'Artist A');
  assert.equal(reparsed.tracks[0].duration, 195);
  assert.equal(reparsed.tracks[1].title, 'Song B');
});

test('P1-2: parseM3U normalizes file:// URIs, UTF-8 BOM, CRLF, and ignores invalid empty playlists', () => {
  const bomCrlf = '\uFEFF#EXTM3U\r\n#EXTINF:120,Artist - FileUri\r\nfile:///C:/Music/song%20one.mp3\r\n';
  const parsed = parseM3U(bomCrlf);
  assert.equal(parsed.tracks.length, 1);
  assert.ok(parsed.tracks[0].path.includes('song one.mp3'));
  assert.equal(parsed.tracks[0].path.startsWith('file://'), false);

  const empty = parseM3U('#EXTM3U\r\n# Only comments\r\n');
  assert.equal(empty.tracks.length, 0);
});
