'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SERVER_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8');
const lyricsMatch = require('../src/server/lyrics-match');

function extractFn(src, name) {
    const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
    const m = re.exec(src);
    if (!m) throw new Error(`Function ${name} not found`);
    let i = src.indexOf('{', m.index);
    let depth = 0;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(m.index, i + 1);
        }
    }
    throw new Error(`Unclosed function ${name}`);
}

function makeHarness(overrides = {}) {
    const files = new Map(Object.entries(overrides.files || {}));
    const unlinked = [];
    const written = [];

    const mockFs = {
        existsSync: (p) => files.has(p),
        promises: {
            readFile: async (p) => {
                if (!files.has(p)) throw new Error('ENOENT');
                return files.get(p);
            },
            writeFile: async (p, data) => {
                files.set(p, String(data));
                written.push({ path: p, data: String(data) });
            },
            unlink: async (p) => {
                files.delete(p);
                unlinked.push(p);
            }
        }
    };

    const ctx = {
        console,
        Map,
        Set,
        Promise,
        Math,
        Date,
        JSON,
        RegExp,
        String,
        Number,
        Array,
        Object,
        Error,
        setTimeout,
        clearTimeout,
        fs: mockFs,
        lyricsCache: new Map(),
        parseForLyrics: lyricsMatch.parseForLyrics,
        pickBest: lyricsMatch.pickBest,
        lmNorm: lyricsMatch.norm,
        isLyricsExplicit: () => false,
        isForeignScriptMismatch: () => false,
        getCustomLyricsPath: (t, a) => `/custom/${a}-${t}.lrc`,
        legacyCustomLyricsPath: (t, a) => `/custom-legacy/${a}-${t}.lrc`,
        getFetchedLyricsPath: (t, a, s) => `/fetched/${s}/${a}-${t}.lrc`,
        legacyFetchedLyricsPath: (t, a) => `/fetched-legacy/${a}-${t}.lrc`,
        fetchYoutubeLyrics: async () => null,
        fetchZingMp3Lyrics: async () => null,
        fetchNhaccuatuiLyrics: async () => null,
        fetchSyncLrc: async () => null,
        fetchLyricsDirect: async () => null,
        fetchMusixmatchLyrics: async () => null,
        fetchKugouLyrics: async () => null,
        fetchNeteaseLyrics: async () => null,
        fetchGeniusLyrics: async () => '',
        fetchLyricsOnDemand: async () => '',
        ...overrides.globals
    };

    const code = [
        extractFn(SERVER_SRC, 'sanitizeForLyrics'),
        extractFn(SERVER_SRC, 'lyricsFitTrack'),
        extractFn(SERVER_SRC, 'stripLrcTimes'),
        extractFn(SERVER_SRC, 'lyricsQueryPairs'),
        extractFn(SERVER_SRC, 'tryPairs'),
        extractFn(SERVER_SRC, 'handleLyrics')
    ].join('\n\n');

    vm.createContext(ctx);
    vm.runInContext(code, ctx);

    async function callHandleLyrics(title, artist, opts = {}) {
        let body = '';
        const res = {
            writableEnded: false,
            writeHead() {},
            end(chunk) { body = chunk; }
        };
        await ctx.handleLyrics(
            {},
            res,
            title,
            artist,
            opts.allowOnline !== undefined ? opts.allowOnline : true,
            opts.source || 'auto',
            opts.duration !== undefined ? opts.duration : 0,
            opts.videoId || null
        );
        return JSON.parse(body);
    }

    return { ctx, callHandleLyrics, files, unlinked, written };
}

test('LY-2b, LY-2d, LY-2f: lyricsFitTrack rule table', () => {
    const { ctx } = makeHarness();
    assert.equal(ctx.lyricsFitTrack('[04:21.50] end', 164, 0), false);
    assert.equal(ctx.lyricsFitTrack('[03:16.80] end', 207, 208), true);
    assert.equal(ctx.lyricsFitTrack('plain text no timestamps', 200, 0), true);
    assert.equal(ctx.lyricsFitTrack('[03:26.00] over', 200, 0), false);
    assert.equal(ctx.lyricsFitTrack('[03:20.00] ok', 200, 209), false);
    assert.equal(ctx.lyricsFitTrack('[02:00.00] short', 200, 0), false);
});

test('LY-2a: trackDur 350, lrclib synced last line 248.8, srcDur 252 -> downgraded plain', async () => {
    const { callHandleLyrics } = makeHarness({
        globals: {
            fetchLyricsDirect: async () => ({
                syncedLyrics: '[00:10.00] line 1\n[04:08.80] last line',
                duration: 252
            })
        }
    });
    const out = await callHandleLyrics('Song A', 'Artist A', { duration: 350 });
    assert.equal(out.fit, 'downgraded');
    assert.equal(out.lyrics, 'line 1\nlast line');
});

test('LY-2c: lrclib srcDur 262 rejected, Zing srcDur 241 last 228 -> Zing ok', async () => {
    const { callHandleLyrics } = makeHarness({
        globals: {
            fetchLyricsDirect: async () => ({
                syncedLyrics: '[04:20.00] wrong',
                duration: 262
            }),
            fetchZingMp3Lyrics: async () => ({
                syncedLyrics: '[03:48.00] right',
                duration: 241
            })
        }
    });
    const out = await callHandleLyrics('Song C', 'Artist C', { duration: 240 });
    assert.equal(out.provider, 'zingmp3');
    assert.equal(out.fit, 'ok');
    assert.match(out.lyrics, /right/);
});

test('LY-2e: trackDur 0 -> keeps synced, fit no-duration', async () => {
    const { callHandleLyrics } = makeHarness({
        globals: {
            fetchLyricsDirect: async () => ({
                syncedLyrics: '[01:00.00] hello',
                duration: 180
            })
        }
    });
    const out = await callHandleLyrics('Song E', 'Artist E', { duration: 0 });
    assert.equal(out.fit, 'no-duration');
    assert.match(out.lyrics, /\[01:00\.00\]/);
});

test('LY-3a: disk file without meta, last line 262.6, trackDur 240 -> deleted + online refetch', async () => {
    const diskPath = '/fetched/auto/Artist 3a-Song 3a.lrc';
    let refetched = false;
    const { callHandleLyrics, unlinked } = makeHarness({
        files: {
            [diskPath]: '[04:22.60] stale wrong lyrics'
        },
        globals: {
            fetchLyricsDirect: async () => {
                refetched = true;
                return { syncedLyrics: '[03:50.00] fresh lyrics', duration: 240 };
            }
        }
    });
    const out = await callHandleLyrics('Song 3a', 'Artist 3a', { duration: 240 });
    assert.equal(refetched, true);
    assert.ok(unlinked.includes(diskPath));
    assert.equal(out.fit, 'ok');
    assert.match(out.lyrics, /fresh lyrics/);
});

test('LY-3b & LY-3e: disk file kept when fitting or duration 0', async () => {
    const diskPath = '/fetched/auto/Artist 3b-Song 3b.lrc';
    const { callHandleLyrics } = makeHarness({
        files: {
            [diskPath]: '[03:16.80] good lyrics'
        }
    });
    const out1 = await callHandleLyrics('Song 3b', 'Artist 3b', { duration: 207 });
    assert.equal(out1.fit, 'ok');
    assert.match(out1.lyrics, /good lyrics/);

    const out2 = await callHandleLyrics('Song 3b', 'Artist 3b', { duration: 0 });
    assert.equal(out2.fit, 'ok');
});

test('LY-3c: custom lyrics mismatched -> not deleted, isCustom true', async () => {
    const customPath = '/custom/Artist 3c-Song 3c.lrc';
    const { callHandleLyrics, unlinked } = makeHarness({
        files: {
            [customPath]: '[09:00.00] custom lyrics'
        }
    });
    const out = await callHandleLyrics('Song 3c', 'Artist 3c', { duration: 120 });
    assert.equal(out.isCustom, true);
    assert.equal(unlinked.length, 0);
});

test('LY-3d: new synced save writes meta with v:3, provider, trackDur; second request hits memory', async () => {
    let calls = 0;
    const { callHandleLyrics, files } = makeHarness({
        globals: {
            fetchLyricsDirect: async () => {
                calls++;
                return { syncedLyrics: '[04:05.00] saved', duration: 252 };
            }
        }
    });
    const out1 = await callHandleLyrics('Song 3d', 'Artist 3d', { duration: 250 });
    assert.equal(out1.fit, 'ok');
    assert.equal(calls, 1);

    const metaRaw = files.get('/fetched/auto/Artist 3d-Song 3d.lrc.meta.json');
    assert.ok(metaRaw);
    const meta = JSON.parse(metaRaw);
    assert.equal(meta.v, 3);
    assert.equal(meta.provider, 'lrclib');
    assert.equal(meta.srcDur, 252);
    assert.equal(meta.trackDur, 250);

    const out2 = await callHandleLyrics('Song 3d', 'Artist 3d', { duration: 250 });
    assert.equal(out2.fit, 'ok');
    assert.equal(calls, 1);
});

test('S9 parallel race: word timings + nearer length win', async () => {
    const { callHandleLyrics } = makeHarness({
        globals: {
            fetchLyricsDirect: async () => ({
                syncedLyrics: '[03:10.00] plain synced',
                duration: 195
            }),
            fetchSyncLrc: async () => ({
                syncedLyrics: '[03:10.00] <03:10.00>word <03:10.50>timings',
                duration: 200
            })
        }
    });
    const out = await callHandleLyrics('Song S9', 'Artist S9', { duration: 200 });
    assert.equal(out.provider, 'synclrc');
    assert.match(out.lyrics, /word/);
});
