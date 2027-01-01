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

test('buildPlatformOrder: dedupes platforms and puts currentPlatform first', () => {
  assert.deepEqual(
    trackSourceUI.buildPlatformOrder({ platform: 'soundcloud' }),
    ['soundcloud', 'ytmusic', 'youtube']
  );
  assert.deepEqual(
    trackSourceUI.buildPlatformOrder({ platform: 'ytmusic' }),
    ['ytmusic', 'soundcloud', 'youtube']
  );
  assert.deepEqual(
    trackSourceUI.buildPlatformOrder({ platform: 'local' }, { platforms: ['youtube', 'ytmusic', 'youtube'] }),
    ['youtube', 'ytmusic']
  );
});

test('searchAcrossPlatforms: falls back across platforms, stops early on high confidence, and supports AbortController', async () => {
  const queriedPlatforms = [];
  const fallbackFetch = async (url) => {
    const plat = new URL(url).searchParams.get('platform');
    queriedPlatforms.push(plat);
    if (plat === 'ytmusic') {
      return { ok: true, json: async () => ({ success: true, tracks: [] }) };
    }
    if (plat === 'soundcloud') {
      return {
        ok: true,
        json: async () => ({
          success: true,
          tracks: [{ id: 'sc_1', title: 'Midnight City', artist: 'M83', duration: 243, platform: 'soundcloud' }]
        })
      };
    }
    return {
      ok: true,
      json: async () => ({
        success: true,
        tracks: [{ id: 'yt_1', title: 'Midnight City', artist: 'M83', duration: 243, platform: 'youtube' }]
      })
    };
  };

  const res = await trackSourceUI.searchAcrossPlatforms(
    { title: 'Midnight City', artist: 'M83', duration: 243, platform: 'ytmusic' },
    { apiBase: 'http://127.0.0.1:3000', fetchFn: fallbackFetch }
  );
  assert.equal(res.best?.id, 'sc_1');
  assert.equal(res.platform, 'soundcloud');
  assert.deepEqual(queriedPlatforms, ['ytmusic', 'soundcloud']);

  const ac = new AbortController();
  ac.abort();
  const abortedRes = await trackSourceUI.searchAcrossPlatforms(
    { title: 'Midnight City', artist: 'M83', platform: 'ytmusic' },
    { apiBase: 'http://127.0.0.1:3000', signal: ac.signal, fetchFn: fallbackFetch }
  );
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.best, null);
});

test('resetTrackAudioSource: clears manual source, resolves cross-platform, and resumes current track safely', async () => {
  const listeners = new Map();
  const fakeAudio = {
    duration: 240,
    currentTime: 55,
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => listeners.get(ev)?.delete(fn),
    emit: (ev) => {
      for (const fn of [...(listeners.get(ev) || [])]) fn();
    }
  };

  const track = {
    id: 'manual_1',
    _originalId: 'orig_1',
    _originalPlatform: 'ytmusic',
    _originalUrl: 'https://www.youtube.com/watch?v=orig_1',
    selection: 'manual',
    sourceId: 'manual_1',
    title: 'Midnight City',
    artist: 'M83',
    platform: 'youtube'
  };
  const queue = [track];
  const context = { type: 'playlist', id: 'pl_1' };
  const playCalls = [];

  global.window = {
    state: { currentTrack: track, queue, queueIndex: 0, currentTrackContext: context },
    el: { nativeAudio: fakeAudio },
    playTrack: async (t, q, idx, ctx) => {
      playCalls.push({ t, q, idx, ctx });
      fakeAudio.emit('loadedmetadata');
    }
  };

  const mockFetch = async (url) => {
    if (url.includes('/api/track-source/reset')) {
      return { ok: true, json: async () => ({ success: true }) };
    }
    if (url.includes('/api/search')) {
      const plat = new URL(url).searchParams.get('platform');
      if (plat === 'ytmusic') {
        return {
          ok: true,
          json: async () => ({
            success: true,
            tracks: [{ id: 'auto_ytm_1', title: 'Midnight City', artist: 'M83', platform: 'ytmusic' }]
          })
        };
      }
      return { ok: true, json: async () => ({ success: true, tracks: [] }) };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    const res = await trackSourceUI.resetTrackAudioSource(track, {
      apiBase: 'http://127.0.0.1:3000',
      fetchFn: mockFetch
    });
    assert.equal(res.success, true);
    assert.equal(track.id, 'auto_ytm_1');
    assert.equal(track.selection, undefined);
    assert.equal(track._originalId, undefined);
    assert.equal(playCalls.length, 1);
    assert.equal(playCalls[0].q, queue);
    assert.equal(playCalls[0].idx, 0);
    assert.equal(fakeAudio.currentTime, 55);
  } finally {
    delete global.window;
  }
});

test('bulkResearchPlaylistTracks: safe offline cache cleanup respects ownership, shared refs, local tracks, and non-blocking failures', async () => {
  const deletedIds = [];
  const cleanupErrors = [];

  const mockFetch = async (url) => {
    if (url.includes('/api/search')) {
      const q = new URL(url).searchParams.get('q') || '';
      if (q.includes('Unchanged')) {
        return { ok: true, json: async () => ({ success: true, tracks: [{ id: 'same_1', title: 'Unchanged', artist: 'Artist', platform: 'ytmusic' }] }) };
      }
      if (q.includes('Shared')) {
        return { ok: true, json: async () => ({ success: true, tracks: [{ id: 'new_shared', title: 'Shared', artist: 'Artist', platform: 'ytmusic' }] }) };
      }
      if (q.includes('FailDelete')) {
        return { ok: true, json: async () => ({ success: true, tracks: [{ id: 'new_faildel', title: 'FailDelete', artist: 'Artist', platform: 'ytmusic' }] }) };
      }
      return { ok: true, json: async () => ({ success: true, tracks: [{ id: 'new_owned', title: 'Owned', artist: 'Artist', platform: 'ytmusic' }] }) };
    }
    if (url.includes('/api/track-source')) {
      return { ok: true, json: async () => ({ success: true }) };
    }
    if (url.includes('/api/offline-delete')) {
      const id = new URL(url).searchParams.get('id');
      deletedIds.push(id);
      if (id === 'old_faildel') {
        return { ok: false, status: 500 };
      }
      return { ok: true, json: async () => ({ success: true }) };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const tracks = [
    { id: 'local_1', title: 'Local', artist: 'Artist', isLocal: true, path: 'C:/a.mp3' },
    { id: 'same_1', title: 'Unchanged', artist: 'Artist' },
    { id: 'shared_1', title: 'Shared', artist: 'Artist' },
    { id: 'old_owned', title: 'Owned', artist: 'Artist' },
    { id: 'old_faildel', title: 'FailDelete', artist: 'Artist' }
  ];

  const res = await trackSourceUI.bulkResearchPlaylistTracks(tracks, {
    apiBase: 'http://127.0.0.1:3000',
    fetchFn: mockFetch,
    allPlaylists: [{ id: 'other_pl', tracks: [{ id: 'shared_1', title: 'Shared', artist: 'Artist' }] }],
    onCacheCleanupError: (id, err) => cleanupErrors.push({ id, msg: err.message })
  });

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(res.updated, 4);
  assert.equal(res.skipped, 1);
  assert.equal(tracks[4].id, 'new_faildel');
  assert.ok(deletedIds.includes('old_owned'));
  assert.ok(deletedIds.includes('old_faildel'));
  assert.ok(!deletedIds.includes('same_1'));
  assert.ok(!deletedIds.includes('shared_1'));
  assert.ok(!deletedIds.includes('local_1'));
  assert.equal(cleanupErrors.length, 1);
  assert.equal(cleanupErrors[0].id, 'old_faildel');
  assert.ok(trackSourceUI.getPendingCacheCleanups().includes('old_faildel'));
});

test('library.js context menu: shows Reset audio source only for resettable tracks, guards double-click, and shares reset service', async () => {
  function makeEl(tag) {
    const listeners = new Map();
    const children = [];
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      dataset: {},
      children,
      disabled: false,
      _innerHTML: '',
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        contains: (c) => classes.has(c),
        toggle: (c, force) => (force ? classes.add(c) : classes.delete(c))
      },
      appendChild: (child) => { children.push(child); return child; },
      querySelector: () => null,
      querySelectorAll: () => [],
      contains: (target) => children.includes(target),
      matches: () => false,
      getBoundingClientRect: () => ({ width: 200, height: 300, left: 0, top: 0 }),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click: () => {
        for (const fn of listeners.get('click') || []) {
          fn({ stopPropagation: () => {} });
        }
      }
    };
    Object.defineProperty(el, 'className', {
      get: () => Array.from(classes).join(' '),
      set: (v) => {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
      }
    });
    Object.defineProperty(el, 'innerHTML', {
      get: () => el._innerHTML,
      set: (v) => {
        el._innerHTML = v;
        if (v === '') children.length = 0;
      }
    });
    return el;
  }

  const body = makeEl('body');
  const resetCalls = [];
  let resolveReset;

  global.localStorage = { getItem: () => '0', setItem: () => {} };
  global.performance = { now: () => 1000 };
  global.requestAnimationFrame = (fn) => fn();
  global.state = { favorites: [], queue: [], queueIndex: 0, currentView: 'discover', serverPort: 3000 };
  global.el = {};
  global.isTrackBlocked = () => false;
  global.isArtistBlocked = () => false;
  global.showToast = () => {};
  global.document = {
    body,
    createElement: (tag) => makeEl(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  global.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    EclipseTrackSourceUI: {
      openChangeAudioSourceModal: () => {},
      resetTrackAudioSource: (t) => {
        resetCalls.push(t);
        return new Promise((r) => { resolveReset = r; });
      }
    }
  };

  try {
    delete require.cache[require.resolve('../src/renderer/modules/library')];
    require('../src/renderer/modules/library');

    const autoTrack = { id: 'auto_1', title: 'Auto', artist: 'Artist', platform: 'ytmusic' };
    global.window.openTrackContextMenu({ preventDefault: () => {}, stopPropagation: () => {}, clientX: 10, clientY: 10 }, autoTrack);
    const ctxMenu = body.children.find((c) => c.classList.contains('eclipse-ctx-menu'));
    assert.ok(ctxMenu);
    assert.equal(ctxMenu.children.some((b) => b.dataset?.ctxId === 'reset-source'), false);

    ctxMenu.classList.remove('open');
    const manualTrack = { id: 'man_1', title: 'Manual', artist: 'Artist', platform: 'youtube', selection: 'manual' };
    global.window.openTrackContextMenu({ preventDefault: () => {}, stopPropagation: () => {}, clientX: 10, clientY: 10 }, manualTrack);
    const resetBtn = ctxMenu.children.find((b) => b.dataset?.ctxId === 'reset-source');
    assert.ok(resetBtn);

    resetBtn.click();
    resetBtn.click();
    assert.equal(resetCalls.length, 1);
    assert.equal(resetBtn.disabled, true);

    resolveReset({ success: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resetBtn.disabled, false);
  } finally {
    delete global.window;
    delete global.document;
    delete global.localStorage;
    delete global.performance;
    delete global.requestAnimationFrame;
    delete global.state;
    delete global.el;
    delete global.isTrackBlocked;
    delete global.isArtistBlocked;
    delete global.showToast;
  }
});
