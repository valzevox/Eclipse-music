const test = require('node:test');
const assert = require('node:assert/strict');
const { splitSeparators, isExcludedPath, filterTracks } = require('../src/shared/library-filter');

test('P1-3: splitSeparators splits multi-artist/genre without breaking AC/DC', () => {
  assert.deepEqual(splitSeparators('Artist1 & Artist2, Artist3; Artist4'), ['Artist1', 'Artist2', 'Artist3', 'Artist4']);
  assert.deepEqual(splitSeparators('Daft Punk feat. Pharrell'), ['Daft Punk', 'Pharrell']);
  assert.deepEqual(splitSeparators('AC/DC'), ['AC/DC']);
  assert.deepEqual(splitSeparators('Pop, pop, Rock'), ['Pop', 'Rock']);
  assert.deepEqual(splitSeparators(''), []);
});

test('P1-3: filterTracks applies excluded folders, minDuration, minFileSize, and canonical-path dedupe', () => {
  const tracks = [
    { title: 'Intro', artist: 'A', duration: 10, fileSize: 100000, path: 'D:\\Music\\Intro.mp3' },
    { title: 'Song One', artist: 'A', duration: 180, fileSize: 5000000, path: 'D:\\Music\\Song1.flac' },
    { title: 'Song One', artist: 'A', duration: 180, fileSize: 3000000, path: 'D:\\Music\\Live\\Song1.mp3' },
    { title: 'Song One', artist: 'A', duration: 180, fileSize: 5000000, path: 'd:/music/Song1.flac' },
    { title: 'Excluded', artist: 'B', duration: 200, fileSize: 4000000, path: 'D:\\Music\\Trash\\bad.mp3' }
  ];

  assert.equal(isExcludedPath('D:\\Music\\Trash\\bad.mp3', ['D:\\Music\\Trash']), true);
  const filtered = filterTracks(tracks, {
    minDurationSec: 30,
    minFileSizeBytes: 500000,
    excludePaths: ['D:\\Music\\Trash'],
    dedupe: true
  });
  // Live/alternate path is preserved; exact same canonical path is deduped
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].path, 'D:\\Music\\Song1.flac');
  assert.equal(filtered[1].path, 'D:\\Music\\Live\\Song1.mp3');
});
