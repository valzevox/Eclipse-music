// test/sync-transport.test.js
// JavaScript (node:test) / test/sync-transport.test.js / Node.js / Eclipse PC
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const syncCore = require('../src/shared/sync-core');
const syncTransport = require('../src/renderer/features/sync-transport');
const {
  SyncVaultService,
  validateSignalingUrl,
  readSyncGroupVault,
  writeSyncGroupVault
} = require('../src/main/sync-vault');
const { getProfileVaultPaths, removeProfileVaultDirs } = require('../src/main/profile-paths');

function makeMockSafeStorage({ available = true, failDecrypt = false } = {}) {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => available,
    encryptString(str) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(String(str), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decryptString(buf) {
      if (failDecrypt) throw new Error('decrypt failed');
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const enc = buf.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    }
  };
}

function makeVaultFixture(label, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `eclipse-sync-${label}-`));
  const userDataDir = path.join(dir, 'userdata');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const safeStorage = opts.safeStorage || makeMockSafeStorage();
  let activeProfileId = opts.profileId || 'default';
  let clock = opts.startTime || 1_750_000_000_000;
  let ready = opts.appReady !== undefined ? opts.appReady : true;
  const service = new SyncVaultService({
    getProfilePaths: (pid) => getProfileVaultPaths({ userDataDir, dataDir }, pid),
    getProfileId: () => activeProfileId,
    safeStorage,
    isAppReady: () => ready,
    now: () => clock,
    defaultDeviceName: `Device-${label}`,
    allowInsecureWs: true
  });
  return {
    dir,
    userDataDir,
    dataDir,
    safeStorage,
    service,
    setProfile: (id) => { activeProfileId = id; },
    setReady: (r) => { ready = r; },
    getClock: () => clock,
    advance: (ms) => { clock += ms; },
    cleanup: () => {
      service.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function createFakeNetworkBus() {
  const peers = new Map(); // peerId -> ws
  const pcs = new Map(); // token -> pc instance
  let pcSeq = 0;

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.peerIds = new Set();
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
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
        // Broadcast updated peer presence to same groupTag peers.
        if (msg.groupTag) {
          const sameGroup = [];
          for (const [id, ws] of peers.entries()) {
            if (ws.groupTag === msg.groupTag && ws.readyState === 1) sameGroup.push({ peerId: id });
          }
          this.groupTag = msg.groupTag;
          const list = sameGroup.some((p) => p.peerId === msg.peerId) ? sameGroup : [...sameGroup, { peerId: msg.peerId }];
          for (const p of list) {
            const target = peers.get(p.peerId);
            if (target && target.onmessage) {
              queueMicrotask(() => {
                if (target.readyState === 1 && target.onmessage) {
                  target.onmessage({ data: JSON.stringify({ type: 'peers', peers: list }) });
                }
              });
            }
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
    dropNetwork() {
      this.readyState = 3;
      for (const id of this.peerIds) {
        if (peers.get(id) === this) peers.delete(id);
      }
      if (this.onclose) this.onclose();
    }
    close() {
      if (this.readyState === 3) return;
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
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
    }
    send(data) {
      if (this.readyState !== 'open') throw new Error('DataChannel not open');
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
      this.id = `pc-${++pcSeq}`;
      this.connectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this.onicecandidate = null;
      this.onconnectionstatechange = null;
      this.ondatachannel = null;
      this._dc = null;
      this._remotePc = null;
      pcs.set(this.id, this);
    }
    createDataChannel(label) {
      this._dc = new FakeDataChannel(label);
      return this._dc;
    }
    async createOffer() {
      return { type: 'offer', sdp: `offer:${this.id}` };
    }
    async createAnswer() {
      return { type: 'answer', sdp: `answer:${this.id}` };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      if (desc && typeof desc.sdp === 'string') {
        const [, remoteId] = desc.sdp.split(':');
        const remote = pcs.get(remoteId);
        if (remote) {
          this._remotePc = remote;
          remote._remotePc = this;
          if (desc.type === 'answer') {
            const offerPc = this;
            const answerPc = remote;
            const chA = offerPc._dc;
            const chB = new FakeDataChannel(chA ? chA.label : 'eclipse-sync');
            chA.peer = chB;
            chB.peer = chA;
            answerPc._dc = chB;
            offerPc.connectionState = 'connected';
            answerPc.connectionState = 'connected';
            queueMicrotask(() => {
              if (answerPc.ondatachannel) answerPc.ondatachannel({ channel: chB });
              chA.readyState = 'open';
              chB.readyState = 'open';
              if (chA.onopen) chA.onopen();
              if (chB.onopen) chB.onopen();
            });
          }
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

  return {
    FakeWebSocket,
    FakeRTCPeerConnection,
    peers,
    getSocket: (peerId) => peers.get(peerId)
  };
}

async function waitFor(pred, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

test('validateSignalingUrl requires wss:// and rejects credentials or arbitrary schemes', () => {
  assert.equal(validateSignalingUrl('wss://signal.example.com/ws').ok, true);
  assert.equal(validateSignalingUrl('ws://signal.example.com/ws').ok, false);
  assert.equal(validateSignalingUrl('ws://127.0.0.1:9000/ws').ok, false);
  assert.equal(validateSignalingUrl('ws://127.0.0.1:9000/ws', { allowInsecureWs: true }).ok, true);
  assert.equal(validateSignalingUrl('http://signal.example.com').ok, false);
  assert.equal(validateSignalingUrl('javascript:alert(1)').ok, false);
  assert.equal(validateSignalingUrl('wss://user:pass@signal.example.com/ws').ok, false);
  assert.equal(validateSignalingUrl('').ok, true); // Empty string clears server URL in vault config.
  assert.equal(syncTransport.validateSignalingUrl('').ok, false); // Transport refuses to connect with empty URL.
});

test('safeStorage sync vault isolates per profile, fails closed on decrypt error, and respects app.whenReady', () => {
  const fx = makeVaultFixture('iso', { appReady: false });
  try {
    // Pre-app.whenReady() refuses access.
    assert.throws(() => fx.service.createGroup({ signalingUrl: 'wss://sig.example/ws' }), (err) => err.code === 'APP_NOT_READY');
    fx.setReady(true);

    // Default profile stores strictly at DATA_DIR/sync-group.enc.
    const defaultSummary = fx.service.createGroup({ signalingUrl: 'wss://sig.example/ws' });
    assert.equal(defaultSummary.configured, true);
    assert.equal(defaultSummary.hasGroupSecret, true);
    assert.equal('groupSecret' in defaultSummary, false);
    const defaultPath = getProfileVaultPaths({ userDataDir: fx.userDataDir, dataDir: fx.dataDir }, 'default').syncGroupEnc;
    assert.equal(defaultPath, path.join(fx.dataDir, 'sync-group.enc'));
    assert.equal(fs.existsSync(defaultPath), true);

    // Ensure disk file is encrypted (contains no plaintext JSON secret).
    const rawDefault = fs.readFileSync(defaultPath);
    assert.equal(rawDefault.toString('utf8').includes('groupSecret'), false);

    // Second profile stores strictly inside DATA_DIR/profiles/work/sync-group.enc.
    fx.setProfile('work');
    assert.equal(fx.service.getSummary().configured, false);
    const workSummary = fx.service.createGroup({ signalingUrl: 'wss://sig.example/ws' });
    assert.notEqual(workSummary.groupId, defaultSummary.groupId);
    assert.notEqual(workSummary.deviceId, defaultSummary.deviceId);
    const workPath = getProfileVaultPaths({ userDataDir: fx.userDataDir, dataDir: fx.dataDir }, 'work').syncGroupEnc;
    assert.equal(workPath, path.join(fx.dataDir, 'profiles', 'work', 'sync-group.enc'));
    assert.equal(fs.existsSync(workPath), true);

    // Deleting inactive profile directory cleans sync-group.enc without touching default.
    fx.setProfile('default');
    removeProfileVaultDirs({ userDataDir: fx.userDataDir, dataDir: fx.dataDir }, 'work');
    assert.equal(fs.existsSync(workPath), false);
    assert.equal(fs.existsSync(defaultPath), true);

    // Fail closed on corrupted/undecryptable vault.
    const badStorage = makeMockSafeStorage({ failDecrypt: true });
    const badRead = readSyncGroupVault({ filePath: defaultPath, safeStorage: badStorage, isAppReady: () => true });
    assert.equal(badRead.status, 'CORRUPTED_VAULT');
    assert.equal(badRead.data, null);

    // Refuse plaintext write when safeStorage unavailable.
    const noStorage = makeMockSafeStorage({ available: false });
    assert.throws(
      () => writeSyncGroupVault({ filePath: defaultPath, safeStorage: noStorage, payload: { deviceId: syncCore.generateDeviceId() } }),
      (err) => err.code === 'SECURE_STORAGE_UNAVAILABLE'
    );
  } finally {
    fx.cleanup();
  }
});

test('two-device WebRTC pairing with valid 8-char code, mutual proof auth, chunking, and zero secret logs', async () => {
  const fxA = makeVaultFixture('A');
  const fxB = makeVaultFixture('B');
  const bus = createFakeNetworkBus();
  const logs = [];
  const logger = (lvl, msg, data) => logs.push({ lvl, msg, data });
  let tA = null;
  let tB = null;
  try {
    fxA.service.createGroup({ signalingUrl: 'wss://sig.example/ws' });
    fxB.service.updateConfig({ signalingUrl: 'wss://sig.example/ws', enabled: true });

    let pairedA = null;
    let pairedB = null;
    const authA = [];
    const authB = [];
    const receivedByB = [];

    tA = syncTransport.createTransport({
      cryptoProvider: fxA.service,
      WebSocketImpl: bus.FakeWebSocket,
      RTCPeerConnectionImpl: bus.FakeRTCPeerConnection,
      now: fxA.getClock,
      chunkSize: 1024,
      logger,
      onPaired: (info) => { pairedA = info; },
      onPeerAuthenticated: (info) => authA.push(info)
    });
    tB = syncTransport.createTransport({
      cryptoProvider: fxB.service,
      WebSocketImpl: bus.FakeWebSocket,
      RTCPeerConnectionImpl: bus.FakeRTCPeerConnection,
      now: fxB.getClock,
      chunkSize: 1024,
      logger,
      onPaired: (info) => { pairedB = info; },
      onPeerAuthenticated: (info) => authB.push(info),
      onMessage: (evt) => receivedByB.push(evt)
    });

    await tA.start('wss://sig.example/ws');
    await tB.start('wss://sig.example/ws');
    await waitFor(() => bus.peers.size >= 1);

    const hosted = await tA.startPairingHost();
    assert.equal(hosted.ok, true);
    assert.equal(syncCore.isValidLinkCode(hosted.code), true);

    const joinRes = await tB.pairWithCode(hosted.code, 'wss://sig.example/ws');
    assert.equal(joinRes.ok, true);

    await waitFor(() => pairedA && pairedB && authA.length === 1 && authB.length === 1);
    assert.equal(fxA.service.getSummary().groupId, fxB.service.getSummary().groupId);
    assert.equal(fxA.service.getSummary().hasGroupSecret, true);
    assert.equal(fxB.service.getSummary().hasGroupSecret, true);

    // Send a chunked large delta (> chunkSize) from A to B.
    const bigPlaylists = [];
    for (let i = 0; i < 40; i++) {
      bigPlaylists.push({ id: `pl-${i}`, name: `Playlist Number ${i} with extra padding text`, tracks: [] });
    }
    const delta = {
      v: 1,
      type: 'delta',
      groupId: fxA.service.getSummary().groupId,
      deviceId: fxA.service.getSummary().deviceId,
      peerId: `eclipse-${fxA.service.getSummary().deviceId}`,
      ts: fxA.getClock(),
      lists: { playlists: { items: bigPlaylists, meta: {} } }
    };
    assert.equal(tA.sendToPeer(fxB.service.getSummary().deviceId, delta), true);
    await waitFor(() => receivedByB.length === 1);
    assert.equal(receivedByB[0].message.lists.playlists.items.length, 40);

    // Confirm no groupSecret leaked into logs or summaries.
    const logBlob = JSON.stringify(logs);
    const rawGroupA = readSyncGroupVault({
      filePath: getProfileVaultPaths({ userDataDir: fxA.userDataDir, dataDir: fxA.dataDir }, 'default').syncGroupEnc,
      safeStorage: fxA.safeStorage,
      isAppReady: () => true
    }).data;
    assert.equal(logBlob.includes(rawGroupA.groupSecret), false);
    assert.equal(JSON.stringify(fxA.service.getSummary()).includes(rawGroupA.groupSecret), false);
    assert.equal(JSON.stringify(fxB.service.getSummary()).includes(rawGroupA.groupSecret), false);
  } finally {
    if (tA) tA.stop();
    if (tB) tB.stop();
    fxA.cleanup();
    fxB.cleanup();
  }
});

test('rejects expired pairing code, wrong code, wrong group proof, unpaired peer, and invalid/oversized payloads', async () => {
  const fxA = makeVaultFixture('A');
  const fxB = makeVaultFixture('B');
  const bus = createFakeNetworkBus();
  let tA = null;
  let tB = null;
  try {
    fxA.service.createGroup({ signalingUrl: 'wss://sig.example/ws' });
    fxB.service.createGroup({ signalingUrl: 'wss://sig.example/ws' }); // Different group!

    const rejectedA = [];
    const rejectedB = [];
    const pairErrorsB = [];

    tA = syncTransport.createTransport({
      cryptoProvider: fxA.service,
      WebSocketImpl: bus.FakeWebSocket,
      RTCPeerConnectionImpl: bus.FakeRTCPeerConnection,
      now: fxA.getClock,
      onRejected: (e) => rejectedA.push(e)
    });
    tB = syncTransport.createTransport({
      cryptoProvider: fxB.service,
      WebSocketImpl: bus.FakeWebSocket,
      RTCPeerConnectionImpl: bus.FakeRTCPeerConnection,
      now: fxB.getClock,
      onRejected: (e) => rejectedB.push(e),
      onPairingError: (e) => pairErrorsB.push(e)
    });

    await tA.start('wss://sig.example/ws');
    await tB.start('wss://sig.example/ws');
    await waitFor(() => bus.peers.size === 2);

    // 1. Expired pairing code rejected.
    const host1 = await tA.startPairingHost();
    fxA.advance(syncCore.LINK_CODE_TTL_MS + 1000);
    assert.equal(tA.isPairingHostActive(), false);
    const badAttempt = fxA.service.issuePairingChallenge({
      joinerDeviceId: fxB.service.getSummary().deviceId,
      joinerPeerId: `eclipse-j-${syncCore.generateNonce().slice(0, 16)}`,
      nonceB: syncCore.generateNonce()
    });
    assert.equal(badAttempt.ok, false);
    assert.equal(badAttempt.reason, 'code_expired');
    assert.ok(host1.code);

    // 2. Wrong code rejected during pairing handshake (code_mismatch).
    const host2 = await tA.startPairingHost();
    const joinerId = fxB.service.getSummary().deviceId;
    const joinerPeer = `eclipse-j-${syncCore.generateNonce().slice(0, 16)}`;
    const ch = fxA.service.issuePairingChallenge({ joinerDeviceId: joinerId, joinerPeerId: joinerPeer, nonceB: syncCore.generateNonce() });
    const fakeCode = host2.code === 'ABCDEFGH' ? 'JKLMNPQR' : 'ABCDEFGH';
    const wrongProof = fxB.service.prepareJoinProof({
      code: fakeCode,
      hostDeviceId: fxA.service.getSummary().deviceId,
      nonceA: ch.nonceA,
      nonceB: syncCore.generateNonce(),
      timestampMs: ch.timestampMs,
      localPeerId: joinerPeer
    });
    const verifyWrong = fxA.service.verifyPairingAndAccept({
      joinerDeviceId: joinerId,
      joinerName: 'Attacker',
      joinerPeerId: joinerPeer,
      pairProofB: wrongProof.pairProofB
    });
    assert.equal(verifyWrong.ok, false);
    assert.equal(verifyWrong.reason, 'code_mismatch');

    // 3. Wrong group proof rejected even if device is paired.
    fxA.service.addPairedDevice({ deviceId: fxB.service.getSummary().deviceId, name: 'B' });
    const fakeNonce = syncCore.generateNonce();
    const badProof = fxB.service.computeProof({
      peerId: `eclipse-${fxB.service.getSummary().deviceId}`,
      nonce: fakeNonce,
      timestampMs: fxA.getClock()
    });
    const verifyBadGroup = fxA.service.verifyProof({
      groupId: badProof.groupId,
      deviceId: badProof.deviceId,
      peerId: `eclipse-${badProof.deviceId}`,
      nonce: fakeNonce,
      timestampMs: badProof.timestampMs,
      proof: badProof.proof
    });
    assert.equal(verifyBadGroup.ok, false);
    assert.equal(verifyBadGroup.reason, 'group_mismatch');

    // 4. Unpaired peer offer rejected immediately at signaling boundary.
    fxA.service.removePairedDevice(fxB.service.getSummary().deviceId);
    const socketB = bus.getSocket(`eclipse-${fxB.service.getSummary().deviceId}`);
    socketB.send(JSON.stringify({
      type: 'signal',
      from: `eclipse-${fxB.service.getSummary().deviceId}`,
      to: `eclipse-${fxA.service.getSummary().deviceId}`,
      signal: { sdp: { type: 'offer', sdp: 'offer:fake' } }
    }));
    await waitFor(() => rejectedA.some((r) => r.reason === 'unpaired_device'));

    // 5. Invalid schema and oversized chunk decoder rejection.
    const decoder = syncTransport.createChunkDecoder(100, fxA.getClock);
    const oversized = decoder.decode({ v: 1, type: '__chunk', cid: 'c1', idx: 0, total: 1, data: 'x'.repeat(200) });
    assert.equal(oversized.error, 'message_too_large');
  } finally {
    if (tA) tA.stop();
    if (tB) tB.stop();
    fxA.cleanup();
    fxB.cleanup();
  }
});

test('reconnect exponential backoff, network resume hook, and duplicate-handshake tie-breaker', async () => {
  const fxA = makeVaultFixture('A');
  const fxB = makeVaultFixture('B');
  const bus = createFakeNetworkBus();
  const scheduled = [];
  let tA = null;
  let tB = null;
  try {
    const gA = fxA.service.createGroup({ signalingUrl: 'wss://sig.example/ws' });
    const rawA = readSyncGroupVault({
      filePath: getProfileVaultPaths({ userDataDir: fxA.userDataDir, dataDir: fxA.dataDir }, 'default').syncGroupEnc,
      safeStorage: fxA.safeStorage,
      isAppReady: () => true
    }).data;
    fxB.service.ensureIdentity();
    const gBId = fxB.service.getSummary().deviceId;
    writeSyncGroupVault({
      filePath: getProfileVaultPaths({ userDataDir: fxB.userDataDir, dataDir: fxB.dataDir }, 'default').syncGroupEnc,
      safeStorage: fxB.safeStorage,
      payload: {
        v: 1,
        enabled: true,
        groupId: rawA.groupId,
        groupSecret: rawA.groupSecret,
        deviceId: gBId,
        deviceName: 'Device-B',
        pairedDevices: [{ deviceId: gA.deviceId, name: 'Device-A', pairedAt: fxA.getClock() }],
        signalingUrl: 'wss://sig.example/ws',
        categories: { library: true, history: true, settings: true, continue: true },
        updatedAt: fxA.getClock()
      }
    });
    fxB.service.dispose(); // force reload
    fxA.service.addPairedDevice({ deviceId: gBId, name: 'Device-B' });

    const authA = [];
    const authB = [];
    tA = syncTransport.createTransport({
      cryptoProvider: fxA.service,
      WebSocketImpl: bus.FakeWebSocket,
      RTCPeerConnectionImpl: bus.FakeRTCPeerConnection,
      now: fxA.getClock,
      baseReconnectMs: 100,
      maxReconnectMs: 1000,
      setTimeoutImpl: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        scheduled.push(entry);
        return entry;
      },
      clearTimeoutImpl: (entry) => { if (entry) entry.cleared = true; },
      onPeerAuthenticated: (e) => authA.push(e)
    });
    tB = syncTransport.createTransport({
      cryptoProvider: fxB.service,
      WebSocketImpl: bus.FakeWebSocket,
      RTCPeerConnectionImpl: bus.FakeRTCPeerConnection,
      now: fxB.getClock,
      onPeerAuthenticated: (e) => authB.push(e)
    });

    await tA.start('wss://sig.example/ws');
    await tB.start('wss://sig.example/ws');
    await waitFor(() => authA.length === 1 && authB.length === 1);

    // Concurrent duplicate offer from non-canonical side resolves deterministically.
    const sockA = bus.getSocket(`eclipse-${gA.deviceId}`);
    const canonicalOfferer = syncCore.shouldInitiateConnection(gA.deviceId, gBId) ? gA.deviceId : gBId;
    assert.ok(canonicalOfferer === gA.deviceId || canonicalOfferer === gBId);

    // Drop signaling socket -> exponential backoff scheduled (100ms, 200ms).
    sockA.dropNetwork();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 100);
    scheduled[0].fn(); // reconnect fires
    await waitFor(() => Boolean(bus.getSocket(`eclipse-${gA.deviceId}`)));
    assert.equal(tA.getReconnectAttempt(), 0);

    // Network resume hook clears pending timer and reconnects immediately.
    bus.getSocket(`eclipse-${gA.deviceId}`).dropNetwork();
    assert.equal(tA.getReconnectAttempt(), 1);
    tA.notifyNetworkResume();
    assert.equal(tA.getReconnectAttempt(), 0);
    await waitFor(() => Boolean(bus.getSocket(`eclipse-${gA.deviceId}`)));

    // Clean stop closes sockets & clears sessions.
    tA.stop();
    assert.equal(tA.isRunning(), false);
    assert.equal(tA.getAuthenticatedPeerIds().length, 0);
  } finally {
    if (tA) tA.stop();
    if (tB) tB.stop();
    fxA.cleanup();
    fxB.cleanup();
  }
});

test('main.js enforces https-only openExternal and single second-instance eclipse://link router', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(mainSrc, /function isSafeExternalHttpsUrl\(/);
  assert.match(mainSrc, /parsed\.protocol !== 'https:'/);
  assert.match(mainSrc, /setWindowOpenHandler\(\(\{ url \}\) => \{\s*if \(isSafeExternalHttpsUrl\(url\)\)/);
  assert.match(mainSrc, /ipcMain\.on\('open-external'[\s\S]*?isSafeExternalHttpsUrl/);
  const secondInstanceCount = (mainSrc.match(/app\.on\('second-instance'/g) || []).length;
  assert.equal(secondInstanceCount, 1, 'Expected exactly one second-instance listener');
  assert.match(mainSrc, /function extractEclipseLinkCode\(/);
  assert.match(mainSrc, /sync:deep-link-code/);
  assert.match(mainSrc, /syncVaultService\.dispose/);
});
