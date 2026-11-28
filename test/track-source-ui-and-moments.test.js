const test = require('node:test');
const assert = require('node:assert/strict');

const trackSourceUI = require('../src/renderer/audio/track-source-ui');
const topMoments = require('../src/renderer/audio/top-moments');

test('normalizeSearchResults: supports production tracks, legacy results, array, and empty', () => {
  assert.deepEqual(
    trackSourceUI.normalizeSearchResults({ success: true, tracks: [{ id: 't1' }] }),
    [{ id: 't1' }]
  );
  assert.deepEqual(
    trackSourceUI.normalizeSearchResults({ results: [{ id: 'r1' }] }),
    [{ id: 'r1' }]
  );
  assert.deepEqual(
    trackSourceUI.normalizeSearchResults([{ id: 'a1' }]),
    [{ id: 'a1' }]
  );
  assert.deepEqual(
    trackSourceUI.normalizeSearchResults({ success: true, tracks: [] }),
    []
  );
  assert.deepEqual(trackSourceUI.normalizeSearchResults(null), []);
});

test('bulkResearchPlaylistTracks: handles production { success: true, tracks }, skips local, bounds concurrency, preserves currentTrackId', async () => {
  let active = 0;
  let maxActive = 0;
  const savedCalls = [];

  const mockFetch = async (url, opts = {}) => {
    if (url.includes('/api/search')) {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      const q = new URL(url).searchParams.get('q') || '';
      return {
        ok: true,
        json: async () => ({
          success: true,
          tracks: [
            { id: 'newId123456', title: q.replace(/^Artist\s+/i, ''), artist: 'Artist', platform: 'ytmusic', url: 'https://www.youtube.com/watch?v=newId123456' }
          ]
        })
      };
    }
    if (url.includes('/api/track-source')) {
      savedCalls.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ success: true }) };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const tracks = [
    { id: 'local_1', title: 'Local Song', artist: 'Local', isLocal: true, path: 'C:/music/a.mp3' },
    { id: 'cur_1', title: 'Current Song', artist: 'Artist' },
    { id: 'old_2', title: 'Song 2', artist: 'Artist' },
    { id: 'old_3', title: 'Song 3', artist: 'Artist' },
    { id: 'old_4', title: 'Song 4', artist: 'Artist' },
    { id: 'old_5', title: 'Song 5', artist: 'Artist' }
  ];

  const res = await trackSourceUI.bulkResearchPlaylistTracks(tracks, {
    concurrency: 3,
    platform: 'ytmusic',
    apiBase: 'http://127.0.0.1:3000',
    token: 'tok',
    currentTrackId: 'cur_1',
    fetchFn: mockFetch
  });

  assert.equal(res.skipped, 1);
  assert.equal(res.total, 5);
  assert.equal(res.updated, 5);
  assert.equal(res.failed, 0);
  assert.ok(maxActive <= 3);
  assert.equal(tracks[0].id, 'local_1');
  assert.equal(tracks[1].id, 'cur_1');
  assert.equal(tracks[2].id, 'newId123456');
  assert.equal(savedCalls.length, 5);
});

test('bulkResearchPlaylistTracks: supports legacy { results } and empty tracks: []', async () => {
  const legacyFetch = async (url) => {
    if (url.includes('/api/search')) {
      return {
        ok: true,
        json: async () => ({
          results: [{ id: 'leg1', title: 'Legacy Song', artist: 'Artist', platform: 'ytmusic' }]
        })
      };
    }
    return { ok: true, json: async () => ({ success: true }) };
  };

  const legacyTracks = [{ id: 'old_leg', title: 'Legacy Song', artist: 'Artist' }];
  const legacyRes = await trackSourceUI.bulkResearchPlaylistTracks(legacyTracks, {
    apiBase: 'http://127.0.0.1:3000',
    fetchFn: legacyFetch
  });
  assert.equal(legacyRes.updated, 1);
  assert.equal(legacyTracks[0].id, 'leg1');

  const emptyFetch = async () => ({
    ok: true,
    json: async () => ({ success: true, tracks: [] })
  });
  const emptyTracks = [{ id: 'old_emp', title: 'Missing Song', artist: 'Artist' }];
  const emptyRes = await trackSourceUI.bulkResearchPlaylistTracks(emptyTracks, {
    apiBase: 'http://127.0.0.1:3000',
    fetchFn: emptyFetch
  });
  assert.equal(emptyRes.updated, 0);
  assert.equal(emptyRes.failed, 1);
  assert.equal(emptyTracks[0].id, 'old_emp');
});

test('bulkResearchPlaylistTracks: aborts cleanly via AbortController signal', async () => {
  const ac = new AbortController();
  const slowFetch = async (url, opts = {}) => {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 50);
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          clearTimeout(t);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }
    });
    return { ok: true, json: async () => ({ success: true, tracks: [] }) };
  };

  const tracks = [
    { id: 'a1', title: 'Song A', artist: 'Artist' },
    { id: 'a2', title: 'Song B', artist: 'Artist' }
  ];
  setTimeout(() => ac.abort(), 10);
  const res = await trackSourceUI.bulkResearchPlaylistTracks(tracks, {
    apiBase: 'http://127.0.0.1:3000',
    signal: ac.signal,
    fetchFn: slowFetch
  });
  assert.equal(res.aborted, true);
  assert.equal(res.updated, 0);
});

test('pickBestCandidate: scores title/artist/duration/version tags and rejects low-confidence matches', () => {
  const target = { title: 'Midnight City', artist: 'M83', duration: 243 };
  const candidates = [
    { id: 'bad1', title: 'Midnight City (Karaoke Version)', artist: 'Karaoke Stars', duration: 240 },
    { id: 'bad2', title: 'Midnight City (Live)', artist: 'M83', duration: 310 },
    { id: 'good1', title: 'Midnight City', artist: 'M83', duration: 244 }
  ];
  const best = trackSourceUI.pickBestCandidate(candidates, target);
  assert.equal(best?.id, 'good1');

  const unrelated = [
    { id: 'u1', title: 'Completely Different Track', artist: 'Unknown', duration: 120 }
  ];
  assert.equal(trackSourceUI.pickBestCandidate(unrelated, target), null);
});

test('restartTrackWithResume: preserves queue/index/context, seeks on loadedmetadata, and skips non-current tracks', async () => {
  const listeners = new Map();
  const fakeAudio = {
    duration: 200,
    currentTime: 0,
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => {
      listeners.get(ev)?.delete(fn);
    },
    emit: (ev) => {
      for (const fn of [...(listeners.get(ev) || [])]) fn();
    }
  };

  const playCalls = [];
  const currentTrack = { id: 'trk_1', title: 'Song', artist: 'Artist' };
  const queue = [currentTrack, { id: 'trk_2', title: 'Next', artist: 'Artist' }];
  const context = { type: 'playlist', id: 'pl_1' };

  global.window = {
    state: {
      currentTrack,
      queue,
      queueIndex: 0,
      currentTrackContext: context
    },
    el: { nativeAudio: fakeAudio },
    playTrack: async (t, q, idx, ctx) => {
      playCalls.push({ t, q, idx, ctx });
      fakeAudio.emit('loadedmetadata');
    }
  };

  try {
    const restarted = await trackSourceUI.restartTrackWithResume(currentTrack, 42.5);
    assert.equal(restarted, true);
    assert.equal(playCalls.length, 1);
    assert.equal(playCalls[0].q, queue);
    assert.equal(playCalls[0].idx, 0);
    assert.equal(playCalls[0].ctx, context);
    assert.equal(fakeAudio.currentTime, 42.5);

    const nonCurrent = { id: 'trk_other', title: 'Other', artist: 'Someone' };
    const skipped = await trackSourceUI.restartTrackWithResume(nonCurrent, 10);
    assert.equal(skipped, false);
    assert.equal(playCalls.length, 1);
  } finally {
    delete global.window;
  }
});

test('TopMoments: add, sort, persist, and remove markers per track', () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v)
  };

  const track = { id: 'trk_1', title: 'Test', artist: 'Artist' };
  const m2 = topMoments.addMoment(track, { timeSec: 95.4, label: 'Drop' }, storage);
  const m1 = topMoments.addMoment(track, { timeSec: 32.1, label: 'Chorus' }, storage);

  const list = topMoments.getMoments(track, storage);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, m1.id);
  assert.equal(list[1].id, m2.id);

  assert.equal(topMoments.removeMoment(track, m1.id, storage), true);
  assert.equal(topMoments.getMoments(track, storage).length, 1);
});
