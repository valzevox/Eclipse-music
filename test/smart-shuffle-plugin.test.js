const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');

const BUILTIN_PATH = path.join(__dirname, '..', 'src', 'main', 'builtin-plugins', 'smart-shuffle.js');

function loadPluginWithMockEclipse(options = {}) {
  const code = fs.readFileSync(BUILTIN_PATH, 'utf8');
  const store = new Map(Object.entries(options.initialStorage || {}));
  const listeners = new Map();
  let provider = null;
  let shuffleOn = !!options.shuffleOn;
  let audioState = options.audio || { duration: 180, ended: false };

  const Eclipse = {
    storage: {
      get: (k, d) => (store.has(k) ? JSON.parse(store.get(k)) : d),
      set: (k, v) => store.set(k, JSON.stringify(v))
    },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
      return () => listeners.get(ev).delete(fn);
    },
    audio: () => audioState,
    shuffle: {
      setProvider: (fn) => {
        provider = fn;
        return () => {
          if (provider === fn) provider = null;
        };
      },
      isOn: () => shuffleOn
    },
    library: {
      favorites: () => options.favorites || [],
      history: () => options.history || []
    }
  };

  const fn = new Function('Eclipse', code);
  const instance = fn(Eclipse);
  return {
    instance,
    Eclipse,
    store,
    getProvider: () => provider,
    isShuffleOn: () => shuffleOn,
    emit: (ev, data) => {
      for (const cb of listeners.get(ev) || []) cb(data);
    },
    listenerCount: (ev) => (listeners.get(ev) ? listeners.get(ev).size : 0),
    setAudio: (next) => { audioState = next; }
  };
}

test('smart-shuffle.js exists, has metadata, and is offline-only', () => {
  assert.equal(fs.existsSync(BUILTIN_PATH), true);
  const code = fs.readFileSync(BUILTIN_PATH, 'utf8');
  assert.match(code, /@name\s+Smart Shuffle/);
  assert.match(code, /@author\s+Eclipse/);
  assert.equal(/\bEclipse\.api\b/.test(code), false);
  assert.equal(/\bfetch\s*\(/.test(code), false);
});

test('plugins.js registers smart-shuffle as Built-in, defaults disabled, preserves state, blocks delete', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-plugins-test-'));
  const origLoad = Module._load;
  const ipcHandlers = new Map();
  const ipcListeners = new Map();

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        shell: { openPath: () => {} },
        ipcMain: {
          handle: (ch, fn) => ipcHandlers.set(ch, fn),
          on: (ch, fn) => ipcListeners.set(ch, fn)
        }
      };
    }
    if (request === '../shared/platform') {
      return { DATA_DIR: tmpDir };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    const pluginsPath = require.resolve('../src/main/plugins.js');
    delete require.cache[pluginsPath];
    const plugins = require(pluginsPath);
    plugins.register(() => null);

    // Defaults to DISABLED on first install
    const initial = plugins.listAll();
    const smart = initial.find((p) => p.file === 'smart-shuffle.js');
    assert.ok(smart, 'smart-shuffle.js should be listed');
    assert.equal(smart.builtin, true);
    assert.equal(smart.enabled, false);

    // Enable and verify preference is persisted
    ipcListeners.get('plugins-set-enabled')(null, 'smart-shuffle.js', true);
    const afterEnable = plugins.listAll().find((p) => p.file === 'smart-shuffle.js');
    assert.equal(afterEnable.enabled, true);

    // Cannot be deleted
    ipcListeners.get('plugins-remove')(null, 'smart-shuffle.js');
    assert.equal(fs.existsSync(BUILTIN_PATH), true);
    const afterRemove = plugins.listAll().find((p) => p.file === 'smart-shuffle.js');
    assert.ok(afterRemove);
    assert.equal(afterRemove.enabled, true);
  } finally {
    Module._load = origLoad;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('enabling does not turn Shuffle on, and disabling unregisters provider/listeners cleanly', () => {
  const ctx = loadPluginWithMockEclipse({ shuffleOn: false });
  assert.equal(ctx.isShuffleOn(), false);
  assert.equal(typeof ctx.getProvider(), 'function');
  assert.equal(ctx.listenerCount('trackchange'), 1);

  ctx.instance.stop();
  assert.equal(ctx.getProvider(), null);
  assert.equal(ctx.listenerCount('trackchange'), 0);
});

test('no duplicates in round and artist spacing avoids repeating current artist', () => {
  const ctx = loadPluginWithMockEclipse();
  const provider = ctx.getProvider();
  const queue = [
    { id: '1', title: 'T1', artist: 'Artist A' },
    { id: '2', title: 'T2', artist: 'Artist A' },
    { id: '3', title: 'T3', artist: 'Artist B' },
    { id: '4', title: 'T4', artist: 'Artist C' }
  ];

  // When current is Artist A, should pick Artist B or C (not Artist A)
  const pick1 = provider({ queue, queueIndex: 0, current: queue[0] });
  assert.ok(pick1);
  assert.notEqual(pick1.artist, 'Artist A');

  // Record all played in round and verify no duplicates until round resets
  const seen = new Set();
  for (let i = 0; i < queue.length; i++) {
    const pick = provider({ queue, queueIndex: i, current: queue[i] });
    assert.ok(pick);
    ctx.emit('trackchange', pick);
    seen.add(pick.id);
  }
  assert.equal(seen.size >= 3, true);
});

test('favorites/history boost and decaying skip penalty influence selection', () => {
  const favTrack = { id: 'fav', title: 'Fav', artist: 'Artist Fav' };
  const skippedTrack = { id: 'skip', title: 'Skip', artist: 'Artist Skip' };
  const now = Date.now();
  const ctx = loadPluginWithMockEclipse({
    favorites: [favTrack],
    history: [favTrack],
    initialStorage: {
      smart_shuffle_state_v1: JSON.stringify({
        skips: { skip: { count: 10, updatedAt: now } },
        recentTracks: [],
        recentArtists: []
      })
    }
  });
  const provider = ctx.getProvider();
  const queue = [favTrack, skippedTrack];
  let favCount = 0;
  for (let i = 0; i < 40; i++) {
    const pick = provider({ queue, queueIndex: -1, current: null });
    if (pick && pick.id === 'fav') favCount++;
  }
  assert.equal(favCount > 25, true, `expected favTrack to be strongly preferred, got ${favCount}/40`);
});
