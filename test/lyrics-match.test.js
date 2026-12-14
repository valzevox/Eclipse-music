'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseForLyrics, pickBest } = require('../src/server/lyrics-match');

test('parseForLyrics handles Vietnamese, CJK, and K-pop MV titles', () => {
    const r1 = parseForLyrics('SƠN TÙNG M-TP | CHÚNG TA CỦA TƯƠNG LAI | OFFICIAL MUSIC VIDEO', 'Sơn Tùng M-TP Official');
    assert.match(r1.titles[0], /CHÚNG TA CỦA TƯƠNG LAI/i);
    assert.match(r1.artists[0], /SƠN TÙNG M-TP/i);

    const r2 = parseForLyrics('Jack - J97 | Thiên Lý Ơi | Official MV', 'J97');
    assert.ok(r2.titles.length > 0 && r2.artists.length > 0);

    const r3 = parseForLyrics('周杰倫 Jay Chou【告白氣球】Official MV', '杰威爾音樂 JVR Music');
    assert.match(r3.titles[0], /告白氣球/);
    assert.ok(r3.artists.length > 0);

    const r4 = parseForLyrics('《光年之外》邓紫棋', 'GEM鄧紫棋');
    assert.match(r4.titles[0], /光年之外/);
    assert.match(r4.artists[0], /邓紫棋|鄧紫棋/);

    const r5 = parseForLyrics('BLACKPINK - ‘Shut Down’ M/V', 'BLACKPINK');
    assert.match(r5.titles[0], /Shut Down/i);
    assert.match(r5.artists[0], /BLACKPINK/i);
});

test('pickBest rejects remix, wrong artist, and duration > ±18s', () => {
    const want = { titles: ['Shut Down'], artists: ['BLACKPINK'], rawTitle: 'Shut Down' };
    const candidates = [
        { trackName: 'Shut Down', artistName: 'Other Artist', duration: 185, syncedLyrics: '[00:10.00] hi' },
        { trackName: 'Shut Down', artistName: 'BLACKPINK', duration: 200, syncedLyrics: '[00:10.00] hi' },
    ];
    assert.equal(pickBest(candidates, want, 175), null);

    const good = { trackName: 'Shut Down', artistName: 'BLACKPINK', duration: 176, syncedLyrics: '[00:10.00] Blackpink in your area' };
    const picked = pickBest([...candidates, good], want, 175);
    assert.equal(picked, good);
});
