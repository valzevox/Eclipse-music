const test = require('node:test');
const assert = require('node:assert/strict');
const { fuzzySearchTracks } = require('../src/shared/fuzzy-search');

test('P1-4: fuzzySearchTracks matches exact, diacritic-insensitive, typo, and lyrics queries', () => {
  const tracks = [
    { title: 'Bohemian Rhapsody', artist: 'Queen', album: 'A Night at the Opera', lyrics: 'Is this the real life' },
    { title: 'Nơi Này Có Anh', artist: 'Sơn Tùng M-TP', album: 'm-tp M-TP' },
    { title: 'Blinding Lights', artist: 'The Weeknd', album: 'After Hours' }
  ];

  // Typo tolerance
  const typoRes = fuzzySearchTracks(tracks, 'Bohemain Rapsody');
  assert.equal(typoRes.length, 1);
  assert.equal(typoRes[0].title, 'Bohemian Rhapsody');

  // Diacritic-insensitive
  const vnRes = fuzzySearchTracks(tracks, 'Noi Nay Co Anh');
  assert.equal(vnRes.length, 1);
  assert.equal(vnRes[0].artist, 'Sơn Tùng M-TP');

  // Lyrics match
  const lyrRes = fuzzySearchTracks(tracks, 'real life');
  assert.equal(lyrRes.length, 1);
  assert.equal(lyrRes[0].title, 'Bohemian Rhapsody');
});

test('P1-4: Vietnamese đ/Đ normalizes to d and empty/absent lyrics are handled safely', () => {
  const tracks = [
    { title: 'Đi Về Nhà', artist: 'Đen Vâu', album: 'Single' },
    { title: 'No Lyrics Track', artist: 'Someone', album: 'Album' }
  ];

  const vnRes = fuzzySearchTracks(tracks, 'Di Ve Nha');
  assert.equal(vnRes.length, 1);
  assert.equal(vnRes[0].artist, 'Đen Vâu');

  const artistRes = fuzzySearchTracks(tracks, 'Den Vau');
  assert.equal(artistRes.length, 1);

  assert.equal(fuzzySearchTracks(tracks, '').length, 2);
});
