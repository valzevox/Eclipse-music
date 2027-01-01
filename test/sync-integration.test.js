// test/sync-integration.test.js
// JavaScript (node:test) / test/sync-integration.test.js / Node.js / Eclipse PC
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const syncCore = require('../src/shared/sync-core');
const { createSyncCoordinator } = require('../src/renderer/features/sync');
const { SyncVaultService } = require('../src/main/sync-vault');
const { getProfileVaultPaths } = require('../src/main/profile-paths');

function makeMockSafeStorage() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(str) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(String(str), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decryptString(buf) {
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const enc = buf.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    }
  };
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    raw: map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    keys: () => Array.from(map.keys())
  };
}

function createFakeNetworkBus() {
  const peers = new Map();
  const pcs = new Map();
  let seq = 0;

  class FakeWebSocket {
    constructor() {
      this.readyState = 0;
      this.peerIds = new Set();
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        if (this.onopen) this.onopen();
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'register') {
        this.peerIds.add(msg.peerId);
        peers.set(msg.peerId, this);
        if (msg.groupTag) {
          this.groupTag = msg.groupTag;
          const list = [];
          for (const [id, ws] of peers.entries()) {
            if (ws.groupTag === msg.groupTag && ws.readyState === 1) list.push({ peerId: id });
          }
          for (const p of list) {
            const target = peers.get(p.peerId);
            queueMicrotask(() => {
              if (target && target.readyState === 1 && target.onmessage) {
                target.onmessage({ data: JSON.stringify({ type: 'peers', peers: list }) });
              }
            });
          }
        }
      } else if (msg.type === 'signal') {
        const target = peers.get(msg.to);
        if (target && target.readyState === 1 && target.onmessage) {
          queueMicrotask(() => {
            if (target.readyState === 1 && target.onmessage) {
              target.onmessage({ data: JSON.stringify(msg) });
            }
          });
        }
      }
    }
    close() {
      this.readyState = 3;
      for (const id of this.peerIds) {
        if (peers.get(id) === this) peers.delete(id);
      }
      if (this.onclose) this.onclose();
    }
  }

  class FakeDataChannel {
    constructor(label) {
      this.label = label;
      this.readyState = 'connecting';
      this.peer = null;
    }
    send(data) {
      if (this.readyState !== 'open') throw new Error('DC closed');
      const remote = this.peer;
      queueMicrotask(() => {
        if (remote && remote.readyState === 'open' && remote.onmessage) {
          remote.onmessage({ data });
        }
      });
    }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      const remote = this.peer;
      if (this.onclose) queueMicrotask(() => this.onclose());
      if (remote && remote.readyState !== 'closed') {
        remote.readyState = 'closed';
        if (remote.onclose) queueMicrotask(() => remote.onclose());
      }
    }
  }

  class FakeRTCPeerConnection {
    constructor() {
      this.id = `ipc-${++seq}`;
      this.connectionState = 'new';
      pcs.set(this.id, this);
    }
    createDataChannel(label) {
      this._dc = new FakeDataChannel(label);
      return this._dc;
    }
    async createOffer() { return { type: 'offer', sdp: `offer:${this.id}` }; }
    async createAnswer() { return { type: 'answer', sdp: `answer:${this.id}` }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription(d) {
      this.remoteDescription = d;
      if (d && typeof d.sdp === 'string') {
        const [, rid] = d.sdp.split(':');
        const remote = pcs.get(rid);
        if (remote && d.type === 'answer') {
          const chA = this._dc;
          const chB = new FakeDataChannel(chA.label);
          chA.peer = chB;
          chB.peer = chA;
          remote._dc = chB;
          queueMicrotask(() => {
            if (remote.ondatachannel) remote.ondatachannel({ channel: chB });
            chA.readyState = 'open';
            chB.readyState = 'open';
            if (chA.onopen) chA.onopen();
            if (chB.onopen) chB.onopen();
          });
        }
      }
    }
    async addIceCandidate() {}
    close() {
      this.connectionState = 'closed';
      if (this._dc) this._dc.close();
      pcs.delete(this.id);
    }
  }

  return { FakeWebSocket, FakeRTCPeerConnection, peers };
}

function makeDevice(label, bus, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `eclipse-int-${label}-`));
  const userDataDir = path.join(dir, 'ud');
  const dataDir = path.join(dir, 'd');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const safeStorage = makeMockSafeStorage();
  const profileId = opts.profileId || 'default';
  let clock = opts.startTime || 1_750_000_000_000;
  const vault = new SyncVaultService({
    getProfilePaths: (pid) => getProfileVaultPaths({ userDataDir, dataDir }, pid),
    getProfileId: () => profileId,
    safeStorage,
    isAppReady: () => true,
    now: () => clock,
    defaultDeviceName: label,
    allowInsecureWs: true
  });
  const storage = makeMemoryStorage(opts.initialStorage || {});
  const persisted = { playlists: [], favorites: [], albums: [] };
  const logs = [];
  let encoreDb = opts.encoreDb || null;
  let encoreRefreshes = 0;

  const coord = createSyncCoordinator({
    cryptoProvider: vault,
    storageAdapter: storage,
    getProfileId: () => profileId,
    libraryPersistAdapter: {
      persistPlaylists: async (items) => { persisted.playlists.push({ profileId, items }); },
      persistFavorites: async (items) => { persisted.favorites.push({ profileId, items }); },
      persistAlbums: async (items) => { persisted.albums.push({ profileId, items }); }
    },
    getEncore: () => (encoreDb ? {
      own: () => encoreDb,
      refresh: (db) => { encoreDb = db; encoreRefreshes += 1; }
    } : null),
    WebSocketImpl: bus.FakeWebSocket,
    RTCPeerConnectionImpl: bus.FakeRTCPeerConnection,
    allowInsecureWs: true,
    now: () => clock,
    logger: (lvl, msg, data) => logs.push({ lvl, msg, data })
  });

  return {
    dir,
    vault,
    storage,
    persisted,
    logs,
    coord,
    advance: (ms) => { clock += ms; },
    getEncoreDb: () => encoreDb,
    getEncoreRefreshes: () => encoreRefreshes,
    cleanup: () => {
      coord.stop();
      vault.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function waitFor(pred, timeoutMs = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

test('full two-device sync: pair, playlists/favorites/albums/artists/settings/np, Encore soft-gate, tombstones, conflicts, and zero credential leak', async () => {
  const bus = createFakeNetworkBus();
  const baseTime = 1_750_000_000_000;
  const devA = makeDevice('Laptop', bus, {
    profileId: 'work',
    startTime: baseTime,
    initialStorage: {
      devsize_playlists: JSON.stringify([
        { id: 'pl-1', name: 'Focus', tracks: [{ id: 'dQw4w9WgXcQ', title: 'Track 1' }] },
        { id: 'pl-del', name: 'ToDelete', tracks: [] }
      ]),
      devsize_favorites: JSON.stringify([{ id: 'fav-1', title: 'Fav Song' }]),
      eclipse_saved_albums: JSON.stringify([{ id: 'alb-1', title: 'Album 1' }]),
      eclipse_favorite_artists: JSON.stringify([{ id: 'art-1', name: 'Artist 1' }]),
      eclipse_theme_mode: 'dark',
      eclipse_lastfm_sk: 'SECRET-LASTFM-KEY',
      eclipse_window_bounds: '{"w":1200,"h":800}',
      eclipse_audio_output_device: 'headphones-1'
    },
    encoreDb: {
      v: 1,
      tracks: { k1: { t: 'Song', a: 'Artist', th: 'https://example.com/a.jpg', id: 'dQw4w9WgXcQ', p: 'yt', u: 'https://example.com/watch?v=1&access_token=secret', d: 180 } },
      days: { '2026-01-01': { k: { k1: [3, 540] }, h: new Array(24).fill(0) } }
    }
  });
  const devB = makeDevice('Desktop', bus, {
    profileId: 'personal',
    startTime: baseTime,
    initialStorage: {
      devsize_playlists: JSON.stringify([
        { id: 'pl-b', name: 'Evening', tracks: [] }
      ])
    }
    // Intentionally NO Encore on devB first to verify soft-gate!
  });

  try {
    devA.vault.createGroup({ signalingUrl: 'wss://sig.example/ws', enabled: true });
    devB.vault.updateConfig({ signalingUrl: 'wss://sig.example/ws', enabled: true });

    await devA.coord.start();
    await devB.coord.start();
    await waitFor(() => bus.peers.size >= 1);

    // Pair with 8-char code.
    const hosted = await devA.coord.createPairingCode();
    assert.equal(hosted.ok, true);
    const joinRes = await devB.coord.joinWithCode(hosted.code, 'wss://sig.example/ws');
    assert.equal(joinRes.ok, true);

    await waitFor(() => devA.coord.getConnectedPeers().length === 1 && devB.coord.getConnectedPeers().length === 1);
    await waitFor(() => {
      const bPlaylists = JSON.parse(devB.storage.getItem('devsize_playlists') || '[]');
      return bPlaylists.some((p) => p.id === 'pl-1') && bPlaylists.some((p) => p.id === 'pl-del');
    });

    // Persistence adapter wrote with devB's active profileId ('personal').
    assert.ok(devB.persisted.playlists.length >= 1);
    assert.equal(devB.persisted.playlists[0].profileId, 'personal');
    assert.ok(devB.persisted.favorites.length >= 1);
    assert.ok(devB.persisted.albums.length >= 1);

    // Favorite artists & allowlisted settings synced; credentials & device keys did NOT sync!
    const bArtists = JSON.parse(devB.storage.getItem('eclipse_favorite_artists') || '[]');
    assert.equal(bArtists.some((a) => a.id === 'art-1'), true);
    assert.equal(devB.storage.getItem('eclipse_theme_mode'), 'dark');
    assert.equal(devB.storage.getItem('eclipse_lastfm_sk'), null);
    assert.equal(devB.storage.getItem('eclipse_window_bounds'), null);
    assert.equal(devB.storage.getItem('eclipse_audio_output_device'), null);

    // Soft-gate: devB has no EclipseEncore, so listens message does not crash or write eclipse_listens_v1.
    assert.equal(devB.storage.getItem('eclipse_listens_v1'), null);

    // Continue-listening handoff.
    devA.coord.publishContinueListening({ t: baseTime + 5000, track: { id: 'dQw4w9WgXcQ', title: 'Now Playing' } });
    await waitFor(() => devB.storage.getItem('eclipse_sync_np') !== null);
    const bNp = JSON.parse(devB.storage.getItem('eclipse_sync_np'));
    assert.equal(bNp.track.title, 'Now Playing');

    // Deletion tombstone propagation: A deletes 'pl-del' at t+10s -> B removes it!
    devA.advance(10_000);
    devB.advance(10_000);
    const remainingA = JSON.parse(devA.storage.getItem('devsize_playlists')).filter((p) => p.id !== 'pl-del');
    devA.storage.setItem('devsize_playlists', JSON.stringify(remainingA));
    await devA.coord.syncNow();
    await waitFor(() => {
      const bPls = JSON.parse(devB.storage.getItem('devsize_playlists') || '[]');
      return !bPls.some((p) => p.id === 'pl-del');
    });

    // Simultaneous edit conflict resolution: B updates pl-1 at t+20s (newer wins over A at t+15s).
    devA.advance(5_000);
    devB.advance(10_000);
    const editA = JSON.parse(devA.storage.getItem('devsize_playlists')).map((p) => (p.id === 'pl-1' ? { ...p, name: 'Focus A' } : p));
    const editB = JSON.parse(devB.storage.getItem('devsize_playlists')).map((p) => (p.id === 'pl-1' ? { ...p, name: 'Focus B Newer' } : p));
    devA.storage.setItem('devsize_playlists', JSON.stringify(editA));
    devB.storage.setItem('devsize_playlists', JSON.stringify(editB));
    await Promise.all([devA.coord.syncNow(), devB.coord.syncNow()]);
    await waitFor(() => {
      const aPls = JSON.parse(devA.storage.getItem('devsize_playlists') || '[]');
      return aPls.find((p) => p.id === 'pl-1')?.name === 'Focus B Newer';
    });

    // Repeated syncNow is idempotent (does not duplicate items or throw).
    const beforeCount = JSON.parse(devB.storage.getItem('devsize_playlists')).length;
    await devA.coord.syncNow();
    await devA.coord.syncNow();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(JSON.parse(devB.storage.getItem('devsize_playlists')).length, beforeCount);

    // Category toggle disables settings sync.
    await devA.coord.updateConfig({ categories: { settings: false } });
    devA.advance(10_000);
    devA.storage.setItem('eclipse_theme_mode', 'light');
    await devA.coord.syncNow();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(devB.storage.getItem('eclipse_theme_mode'), 'dark');
  } finally {
    devA.cleanup();
    devB.cleanup();
  }
});

test('Encore soft-gate merges element-wise max when EclipseEncore exists and strips query secrets', async () => {
  const bus = createFakeNetworkBus();
  const baseTime = 1_750_000_000_000;
  const devA = makeDevice('EA', bus, {
    startTime: baseTime,
    encoreDb: {
      v: 1,
      tracks: { k1: { t: 'Song', a: 'Artist', id: 'dQw4w9WgXcQ', p: 'yt', u: 'https://example.com/w?v=1&access_token=SECRET', d: 180 } },
      days: { '2026-02-01': { k: { k1: [5, 900] }, h: new Array(24).fill(0) } }
    }
  });
  const devB = makeDevice('EB', bus, {
    startTime: baseTime,
    encoreDb: {
      v: 1,
      tracks: { k1: { t: 'Song', a: 'Artist', id: 'dQw4w9WgXcQ', p: 'yt', u: 'https://example.com/w', d: 180 } },
      days: { '2026-02-01': { k: { k1: [2, 360] }, h: new Array(24).fill(0) } }
    }
  });
  try {
    devA.vault.createGroup({ signalingUrl: 'wss://sig.example/ws', enabled: true });
    devB.vault.updateConfig({ signalingUrl: 'wss://sig.example/ws', enabled: true });
    await devA.coord.start();
    await devB.coord.start();
    const hosted = await devA.coord.createPairingCode();
    await devB.coord.joinWithCode(hosted.code, 'wss://sig.example/ws');
    await waitFor(() => devB.getEncoreRefreshes() >= 1);
    const mergedB = devB.getEncoreDb();
    assert.deepEqual(mergedB.days['2026-02-01'].k.k1, [5, 900]);
    assert.equal(mergedB.tracks.k1.u.includes('access_token'), false);
  } finally {
    devA.cleanup();
    devB.cleanup();
  }
});

test('no Storage.prototype monkey-patch, shutdown/profile-switch teardown wired, UI card & XSS safety', () => {
  const syncSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'features', 'sync.js'), 'utf8');
  const transportSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'features', 'sync-transport.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  const profilesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'features', 'profiles.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  const settingsShellSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'settings-shell.js'), 'utf8');

  assert.equal(/Storage\.prototype/.test(syncSrc), false, 'sync.js must not monkey-patch Storage.prototype');
  assert.equal(/\.innerHTML\s*=/.test(syncSrc), false, 'sync.js must not assign innerHTML');
  assert.equal(/https?:\/\/[^"']*(peerjs|unpkg|jsdelivr|cdnjs)/i.test(indexHtml), false, 'No external CDN script tags for P2P sync');
  assert.equal(/https?:\/\/[^"']*(peerjs|unpkg|jsdelivr|cdnjs)/i.test(transportSrc), false, 'No CDN URLs in sync-transport.js');

  assert.match(appSrc, /window\.EclipseSync\?\.stop\?\.\(\)/, 'app.js handleAppTeardown must stop EclipseSync');
  assert.match(profilesSrc, /window\.EclipseSync\.stop\(\)/, 'profiles.js must stop EclipseSync before profile switch');

  assert.match(indexHtml, /id="card-p2p-sync"/);
  assert.match(indexHtml, /id="card-p2p-sync"[\s\S]*?eclipse-new-badge[^>]*>NEW</);
  assert.match(indexHtml, /Requires both devices online together[\s\S]*?no offline cloud relay or backup/i);
  assert.match(indexHtml, /<script src="\.\.\/shared\/sync-core\.js"><\/script>/);
  assert.match(indexHtml, /<script src="features\/sync-transport\.js"><\/script>/);
  assert.match(indexHtml, /<script src="features\/sync\.js"><\/script>/);
  assert.match(settingsShellSrc, /'card-p2p-sync':/);
  assert.match(stylesCss, /body:not\(\.perf\)\s+\.p2p-sync-status-pill/);
  assert.match(stylesCss, /body\.perf\s+\.p2p-sync-pair-box/);
});
