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
        YTM_SONGS_PARAMS: 'SONGS',
        YTM_VIDEOS_PARAMS: 'VIDEOS',
        AUDIO_MATCH_EXCLUDE_RE: /\b(live|cover|acoustic|remix|karaoke|instrumental|sped\s*up|slowed|nightcore|lofi|8d|trực\s*tiếp)\b/i,
        audioMatchCache: new Map(),
        AUDIO_MATCH_CACHE_MAX: 500,
        AUDIO_MATCH_TTL_HIT_MS: 7 * 24 * 60 * 60 * 1000,
        AUDIO_MATCH_TTL_MISS_MS: 24 * 60 * 60 * 1000,
        parseForLyrics: lyricsMatch.parseForLyrics,
        lmNorm: lyricsMatch.norm,
        isStrictLyricMatch: (reqTitle, reqArtist, candTitle, candArtist) => {
            const tOk = lyricsMatch.norm(candTitle).includes(lyricsMatch.norm(reqTitle).split(' ')[0]);
            const aOk = !reqArtist || lyricsMatch.norm(candArtist).includes(lyricsMatch.norm(reqArtist).split(' ')[0]);
            return tOk && aOk;
        },
        ytmSearchRequest: async () => ({}),
        parseYtmSongs: (raw) => raw.songs || [],
        ...overrides
    };

    const code = extractFn(SERVER_SRC, 'handleAudioMatch');
    vm.createContext(ctx);
    vm.runInContext(code, ctx);

    async function callAudioMatch(title, artist, duration = 0, id = '') {
        let body = '';
        const res = {
            writableEnded: false,
            writeHead() {},
            end(chunk) { body = chunk; }
        };
        await ctx.handleAudioMatch({}, res, title, artist, duration, id);
        return JSON.parse(body);
    }

    return { ctx, callAudioMatch };
}

test('a: MV 350s matches audio 252s', async () => {
    const { callAudioMatch } = makeHarness({
        ytmSearchRequest: async (_q, params) => params === 'SONGS'
            ? { songs: [{ id: 'aud1', title: 'Song A', artist: 'Artist A', duration: 252 }] }
            : { songs: [] }
    });
    const out = await callAudioMatch('Song A', 'Artist A', 350, 'mv1');
    assert.equal(out.match.id, 'aud1');
    assert.equal(out.match.duration, 252);
});

test('b: Live title excluded without search', async () => {
    let searched = false;
    const { callAudioMatch } = makeHarness({
        ytmSearchRequest: async () => { searched = true; return { songs: [] }; }
    });
    const out = await callAudioMatch('Song B (Live)', 'Artist B', 300, 'mv2');
    assert.equal(out.match, null);
    assert.equal(out.reason, 'excluded:live');
    assert.equal(searched, false);
});

test('c: wrong artist -> null', async () => {
    const { callAudioMatch } = makeHarness({
        ytmSearchRequest: async () => ({
            songs: [{ id: 'aud3', title: 'Song C', artist: 'Someone Else', duration: 240 }]
        })
    });
    const out = await callAudioMatch('Song C', 'Artist C', 245, 'mv3');
    assert.equal(out.match, null);
    assert.equal(out.reason, 'not-found');
});

test('d: candidate 20s longer -> null', async () => {
    const { callAudioMatch } = makeHarness({
        ytmSearchRequest: async () => ({
            songs: [{ id: 'aud4', title: 'Song D', artist: 'Artist D', duration: 260 }]
        })
    });
    const out = await callAudioMatch('Song D', 'Artist D', 240, 'mv4');
    assert.equal(out.match, null);
});

test('e: remix skipped', async () => {
    const { callAudioMatch } = makeHarness({
        ytmSearchRequest: async () => ({
            songs: [
                { id: 'rem1', title: 'Song E (Remix)', artist: 'Artist E', duration: 240 },
                { id: 'aud5', title: 'Song E', artist: 'Artist E', duration: 238 }
            ]
        })
    });
    const out = await callAudioMatch('Song E', 'Artist E', 240, 'mv5');
    assert.equal(out.match.id, 'aud5');
});

test('f: second call cached', async () => {
    let calls = 0;
    const { callAudioMatch } = makeHarness({
        ytmSearchRequest: async (_q, params) => {
            calls++;
            return params === 'SONGS'
                ? { songs: [{ id: 'aud6', title: 'Song F', artist: 'Artist F', duration: 210 }] }
                : { songs: [] };
        }
    });
    const out1 = await callAudioMatch('Song F', 'Artist F', 215, 'mv6');
    const out2 = await callAudioMatch('Song F', 'Artist F', 215, 'mv6');
    assert.equal(out1.match.id, 'aud6');
    assert.equal(out2.match.id, 'aud6');
    assert.equal(calls, 1);
});
