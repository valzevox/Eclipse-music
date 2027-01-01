// test/sync-core.test.js
// JavaScript / sync-core.test.js / Node test runner / Unit tests for persistent peer sync core
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const core = require('../src/shared/sync-core');

function deterministicRng(seedStart) {
  let seed = seedStart >>> 0;
  return (len) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      out[i] = (seed >>> 24) & 0xff;
    }
    return out;
  };
}

function makeFixturePair() {
  const rngA = deterministicRng(101);
  const rngB = deterministicRng(202);
  const nowMs = 1_750_000_000_000;
  const group = core.createGroup({ rng: rngA, nowMs });
  const deviceA = core.generateDeviceId({ rng: rngA });
  const deviceB = core.generateDeviceId({ rng: rngB });
  const peerA = `eclipse-${deviceA}`;
  const peerB = `eclipse-${deviceB}`;
  const nonce = core.generateNonce({ rng: rngB });
  return { rngA, rngB, nowMs, group, deviceA, deviceB, peerA, peerB, nonce };
}

test('constants match protocol policy', () => {
  assert.equal(core.SCHEMA_VERSION, 1);
  assert.equal(core.LINK_CODE_LEN, 8);
  assert.equal(core.LINK_CODE_TTL_MS, 5 * 60 * 1000);
  assert.equal(core.KEEP_TOMBSTONES_MS, 120 * 24 * 60 * 60 * 1000);
  assert.equal(core.CONTINUE_WITHIN_MS, 12 * 3600 * 1000);
  assert.equal(core.DISMISS_FOR_MS, 30 * 60 * 1000);
  assert.equal(core.CODE_CHARS.length, 32);
  for (const ambiguous of ['0', 'O', '1', 'I']) {
    assert.equal(core.CODE_CHARS.includes(ambiguous), false, `CODE_CHARS must omit ${ambiguous}`);
  }
});

test('SHA-256 and pure-JS HMAC-SHA-256 match Node crypto and RFC vectors', () => {
  assert.equal(
    core.sha256('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
  // RFC 4231 Test Case 2 (HMAC-SHA-256("Jefe", "what do ya want for nothing?"))
  const key = Buffer.from('Jefe', 'utf8');
  const msg = 'what do ya want for nothing?';
  const expectedRfc = '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843';
  assert.equal(core.hmacSha256Hex(key, msg), expectedRfc);
  assert.equal(core.hmacSha256Hex(key, msg, { forcePureJs: true }), expectedRfc);

  const f = makeFixturePair();
  const nodeProof = core.computeProof({
    groupId: f.group.id,
    groupSecret: f.group.secret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: f.nonce,
    timestampMs: f.nowMs
  });
  const pureProof = core.computeProof({
    groupId: f.group.id,
    groupSecret: f.group.secret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: f.nonce,
    timestampMs: f.nowMs
  }, { forcePureJs: true });
  assert.equal(nodeProof, pureProof);
  assert.equal(nodeProof.length, 64);

  // Also ensure direct crypto cross-check with raw 32-byte key decoding.
  const canonical = [
    'eclipse-sync-proof-v1',
    f.group.id,
    f.deviceA,
    f.peerA,
    f.nonce.toLowerCase(),
    String(Math.floor(f.nowMs))
  ].map((p) => `${p.length}:${p}`).join(';');
  const manual = crypto.createHmac('sha256', Buffer.from(f.group.secret, 'hex')).update(canonical, 'utf8').digest('hex');
  assert.equal(nodeProof, manual);
});

test('link code generation, normalization, and expiration rules', () => {
  const rng = deterministicRng(42);
  const nowMs = 1_750_000_000_000;
  for (let i = 0; i < 200; i++) {
    const code = core.generateLinkCode({ rng });
    assert.equal(code.length, 8);
    assert.equal(core.isValidLinkCode(code), true);
    assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  }
  assert.equal(core.isValidLinkCode('ab cd-ef23'), true);
  assert.equal(core.normalizeLinkCode('ab cd-ef23'), 'ABCDEF23');
  assert.equal(core.isValidLinkCode('ABC0EF23'), false);
  assert.equal(core.isValidLinkCode('ABCOEF23'), false);
  assert.equal(core.isValidLinkCode('ABC1EF23'), false);
  assert.equal(core.isValidLinkCode('ABCIEF23'), false);
  assert.equal(core.isValidLinkCode('SHORT'), false);

  const rec = core.createLinkCodeRecord({ rng, nowMs });
  assert.equal(core.isLinkCodeExpired(rec, nowMs), false);
  assert.equal(core.isLinkCodeExpired(rec, nowMs + core.LINK_CODE_TTL_MS - 1), false);
  assert.equal(core.isLinkCodeExpired(rec, nowMs + core.LINK_CODE_TTL_MS), true);
  assert.equal(core.isLinkCodeExpired(nowMs, nowMs + core.LINK_CODE_TTL_MS + 100), true);
  assert.equal(core.isLinkCodeExpired(nowMs + core.MAX_PROOF_SKEW_MS + 1000, nowMs), true);
  assert.equal(core.isLinkCodeExpired(NaN, nowMs), true);
  assert.equal(core.isLinkCodeExpired(0, nowMs), true);
  assert.equal(core.isLinkCodeExpired(null, nowMs), true);

  assert.throws(() => core.generateLinkCode({ rng: () => new Uint8Array(4) }), TypeError);
});

test('pair two devices and enforce proof, groupId, paired set, skew, replay, and constant-time compare', () => {
  const f = makeFixturePair();
  const replayCache = new core.NonceReplayCache({ maxSize: 2, ttlMs: 10_000 });
  const paired = new Set([f.deviceA, f.deviceB]);

  const proof = core.computeProof({
    groupId: f.group.id,
    groupSecret: f.group.secret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: f.nonce,
    timestampMs: f.nowMs
  });

  // Track constant-time comparator invocation.
  let equalCalledWith = null;
  const ok = core.verifyProof({
    groupId: f.group.id,
    groupSecret: f.group.secret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: f.nonce,
    timestampMs: f.nowMs,
    proof,
    expectedGroupId: f.group.id,
    pairedDeviceIds: paired,
    nowMs: f.nowMs + 5000,
    replayCache
  }, {
    constantTimeEqualHex(a, b) {
      equalCalledWith = [a, b];
      return core.constantTimeEqualHex(a, b);
    }
  });
  assert.deepEqual(ok, { ok: true, reason: null });
  assert.equal(equalCalledWith[0], proof);
  assert.equal(equalCalledWith[1], proof);

  // Replayed nonce must fail.
  const replay = core.verifyProof({
    groupId: f.group.id,
    groupSecret: f.group.secret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: f.nonce,
    timestampMs: f.nowMs,
    proof,
    expectedGroupId: f.group.id,
    pairedDeviceIds: paired,
    nowMs: f.nowMs + 6000,
    replayCache
  });
  assert.deepEqual(replay, { ok: false, reason: 'replayed_nonce' });

  // Wrong group secret must fail AND must not poison replay cache for a fresh nonce.
  const freshNonce = core.generateNonce({ rng: f.rngA });
  const wrongSecret = core.generateGroupSecret({ rng: f.rngB });
  const badSecretProof = core.computeProof({
    groupId: f.group.id,
    groupSecret: wrongSecret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: freshNonce,
    timestampMs: f.nowMs
  });
  assert.deepEqual(
    core.verifyProof({
      groupId: f.group.id,
      groupSecret: f.group.secret,
      deviceId: f.deviceA,
      peerId: f.peerA,
      nonce: freshNonce,
      timestampMs: f.nowMs,
      proof: badSecretProof,
      expectedGroupId: f.group.id,
      pairedDeviceIds: paired,
      nowMs: f.nowMs,
      replayCache
    }),
    { ok: false, reason: 'proof_mismatch' }
  );
  assert.equal(replayCache.has(f.group.id, freshNonce, f.nowMs), false);

  // Same fresh nonce with valid proof succeeds after failed forgery.
  const validFreshProof = core.computeProof({
    groupId: f.group.id,
    groupSecret: f.group.secret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: freshNonce,
    timestampMs: f.nowMs
  });
  assert.equal(core.verifyProof({
    groupId: f.group.id,
    groupSecret: f.group.secret,
    deviceId: f.deviceA,
    peerId: f.peerA,
    nonce: freshNonce,
    timestampMs: f.nowMs,
    proof: validFreshProof,
    expectedGroupId: f.group.id,
    pairedDeviceIds: paired,
    nowMs: f.nowMs,
    replayCache
  }).ok, true);

  // Wrong groupId rejected.
  const otherGroup = core.createGroup({ rng: f.rngB, nowMs: f.nowMs });
  assert.deepEqual(
    core.verifyProof({
      groupId: otherGroup.id,
      groupSecret: f.group.secret,
      deviceId: f.deviceA,
      peerId: f.peerA,
      nonce: core.generateNonce({ rng: f.rngA }),
      timestampMs: f.nowMs,
      proof: validFreshProof,
      expectedGroupId: f.group.id,
      pairedDeviceIds: paired,
      nowMs: f.nowMs
    }),
    { ok: false, reason: 'group_mismatch' }
  );

  // Unpaired device rejected.
  const strangerDevice = core.generateDeviceId({ rng: deterministicRng(999) });
  assert.deepEqual(
    core.verifyProof({
      groupId: f.group.id,
      groupSecret: f.group.secret,
      deviceId: strangerDevice,
      peerId: `eclipse-${strangerDevice}`,
      nonce: core.generateNonce({ rng: f.rngA }),
      timestampMs: f.nowMs,
      proof: validFreshProof,
      expectedGroupId: f.group.id,
      pairedDeviceIds: paired,
      nowMs: f.nowMs
    }),
    { ok: false, reason: 'unpaired_device' }
  );

  // Excessive clock skew rejected (both past and future).
  assert.deepEqual(
    core.verifyProof({
      groupId: f.group.id,
      groupSecret: f.group.secret,
      deviceId: f.deviceA,
      peerId: f.peerA,
      nonce: core.generateNonce({ rng: f.rngA }),
      timestampMs: f.nowMs - core.MAX_PROOF_SKEW_MS - 1,
      proof: validFreshProof,
      nowMs: f.nowMs
    }),
    { ok: false, reason: 'timestamp_skew' }
  );
  assert.deepEqual(
    core.verifyProof({
      groupId: f.group.id,
      groupSecret: f.group.secret,
      deviceId: f.deviceA,
      peerId: f.peerA,
      nonce: core.generateNonce({ rng: f.rngA }),
      timestampMs: f.nowMs + core.MAX_PROOF_SKEW_MS + 1,
      proof: validFreshProof,
      nowMs: f.nowMs
    }),
    { ok: false, reason: 'timestamp_skew' }
  );

  // Bounded NonceReplayCache evicts oldest entry when full.
  const n3 = core.generateNonce({ rng: deterministicRng(303) });
  assert.equal(replayCache.checkAndRecord(f.group.id, n3, f.nowMs + 100), true);
  assert.equal(replayCache.size, 2);
  assert.equal(replayCache.has(f.group.id, f.nonce, f.nowMs + 100), false);

  // Constant-time compare handles equal, unequal, malformed, and mismatched-length inputs.
  assert.equal(core.constantTimeEqualHex(proof, proof), true);
  assert.equal(core.constantTimeEqualHex(proof, proof.replace(/.$/, (c) => (c === '0' ? '1' : '0'))), false);
  assert.equal(core.constantTimeEqualHex(proof, proof.slice(0, 62)), false);
  assert.equal(core.constantTimeEqualHex('zzzz', 'zzzz'), false);
  assert.equal(core.constantTimeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(core.constantTimeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])), false);
});

test('duplicate/concurrent handshake tie-breaker is strictly asymmetric', () => {
  const f = makeFixturePair();
  const ab = core.shouldInitiateConnection(f.deviceA, f.deviceB);
  const ba = core.shouldInitiateConnection(f.deviceB, f.deviceA);
  assert.notEqual(ab, ba);
  assert.equal(core.shouldInitiateConnection(f.deviceA, f.deviceA), false);
  assert.equal(core.shouldInitiateConnection('bad', f.deviceB), false);
  assert.equal(core.shouldInitiateConnection(f.deviceA, null), false);
});

test('canonicalStringify and fingerprints ignore object key order', () => {
  const a = { z: 1, a: { c: 3, b: 2 }, arr: [{ y: 1, x: 2 }] };
  const b = { arr: [{ x: 2, y: 1 }], a: { b: 2, c: 3 }, z: 1 };
  assert.equal(core.canonicalStringify(a), core.canonicalStringify(b));
  assert.equal(core.fingerprint(a), core.fingerprint(b));
  assert.notEqual(core.fingerprint({ a: 1 }), core.fingerprint({ a: 2 }));
});

test('simultaneous edits, tie-breaks, base=1 lists, base=0 joiner settings, and idempotency', () => {
  const keyOf = (it) => it.id;

  // Simultaneous edit at same timestamp: larger fingerprint wins on BOTH sides.
  const edit1 = { id: 'pl1', name: 'Alpha', tracks: [] };
  const edit2 = { id: 'pl1', name: 'Beta', tracks: [] };
  const fp1 = core.fingerprint(edit1);
  const fp2 = core.fingerprint(edit2);
  const expectedWinner = fp1 > fp2 ? edit1 : edit2;

  const sideA = { items: [edit1], meta: { pl1: [5000, fp1] } };
  const sideB = { items: [edit2], meta: { pl1: [5000, fp2] } };
  const mergedAB = core.mergeList(sideA, sideB, keyOf);
  const mergedBA = core.mergeList(sideB, sideA, keyOf);
  assert.deepEqual(mergedAB.items[0], expectedWinner);
  assert.deepEqual(mergedBA.items[0], expectedWinner);

  // Repeated identical merge is strictly idempotent.
  const again = core.mergeList({ items: mergedAB.items, meta: mergedAB.meta }, sideB, keyOf);
  assert.equal(again.changed, false);
  assert.deepEqual(again.items, mergedAB.items);

  // Out-of-order / stale update is ignored.
  const stale = { items: [{ id: 'pl1', name: 'Old', tracks: [] }], meta: { pl1: [1000, core.fingerprint({ id: 'pl1', name: 'Old', tracks: [] })] } };
  const afterStale = core.mergeList({ items: mergedAB.items, meta: mergedAB.meta }, stale, keyOf);
  assert.equal(afterStale.changed, false);
  assert.deepEqual(afterStale.items[0], expectedWinner);

  // First-look list defaults to base = 1 so pre-link data never clobbers newer remote edit.
  const preLinkLocalItems = [{ id: 't1', title: 'Local Old' }];
  const preLinkLocalMeta = core.stampList(null, preLinkLocalItems, keyOf, 9000);
  assert.equal(preLinkLocalMeta.t1[0], 1);
  const remoteNewItems = [{ id: 't1', title: 'Remote New' }];
  const remoteNewMeta = core.stampList({ t1: [1, core.fingerprint(preLinkLocalItems[0])] }, remoteNewItems, keyOf, 2000);
  const firstMerge = core.mergeList(
    { items: preLinkLocalItems, meta: preLinkLocalMeta },
    { items: remoteNewItems, meta: remoteNewMeta },
    keyOf
  );
  assert.equal(firstMerge.items[0].title, 'Remote New');

  // Joiner settings use base = 0 so host settings (base = 1 or newer) always win on first link.
  const joinerVals = { eclipse_theme_mode: 'light', eclipse_mesh_cfg: { speed: 1, mode: 'calm' } };
  const joinerMeta = core.stampMap(null, joinerVals, 9000, 0);
  assert.equal(joinerMeta.eclipse_theme_mode[0], 0);
  const hostVals = { eclipse_theme_mode: 'dark', eclipse_mesh_cfg: { mode: 'calm', speed: 1 } };
  const hostMeta = core.stampMap(null, hostVals, 5000, 1);
  const sMerge = core.mergeMap({ values: joinerVals, meta: joinerMeta }, { values: hostVals, meta: hostMeta }, { onlySyncable: true });
  assert.equal(sMerge.values.eclipse_theme_mode, 'dark');
  assert.deepEqual(sMerge.changedKeys, ['eclipse_theme_mode']);
  // Object with reordered identical keys produces zero false change.
  const sMerge2 = core.mergeMap({ values: sMerge.values, meta: sMerge.meta }, { values: hostVals, meta: hostMeta }, { onlySyncable: true });
  assert.equal(sMerge2.changed, false);
  assert.deepEqual(sMerge2.changedKeys, []);
});

test('tombstone deletion propagates without resurrection and prunes after 120 days', () => {
  const keyOf = (it) => it.id;
  const t0 = 1_750_000_000_000;
  const items = [{ id: 'fav1', title: 'Song One' }, { id: 'fav2', title: 'Song Two' }];
  const m0 = core.stampList(null, items, keyOf, t0, 1);
  // Device A deletes fav1 at t0 + 1000.
  const mDel = core.stampList(m0, [{ id: 'fav2', title: 'Song Two' }], keyOf, t0 + 1000);
  assert.equal(core.isGone(mDel.fav1), true);

  // Device B still has fav1 from base=1; merge removes fav1.
  const mergedB = core.mergeList(
    { items, meta: m0 },
    { items: [{ id: 'fav2', title: 'Song Two' }], meta: mDel },
    keyOf
  );
  assert.deepEqual(mergedB.items.map((x) => x.id), ['fav2']);
  assert.equal(core.isGone(mergedB.meta.fav1), true);

  // Stale re-announcement of fav1 at t0 + 500 cannot resurrect deleted item.
  const staleAdd = { items: [{ id: 'fav1', title: 'Song One' }], meta: { fav1: [t0 + 500, core.fingerprint(items[0])] } };
  const noResurrect = core.mergeList({ items: mergedB.items, meta: mergedB.meta }, staleAdd, keyOf);
  assert.deepEqual(noResurrect.items.map((x) => x.id), ['fav2']);

  // Newer explicit re-add at t0 + 2000 DOES restore fav1.
  const mReadd = core.stampList(mDel, items, keyOf, t0 + 2000);
  const restored = core.mergeList({ items: mergedB.items, meta: mergedB.meta }, { items, meta: mReadd }, keyOf);
  assert.equal(restored.items.some((x) => x.id === 'fav1'), true);
  assert.equal(core.isGone(restored.meta.fav1), false);

  // Prune drops tombstones >= 120 days old while keeping live entries and fresh tombstones.
  const pruned = core.pruneMeta(
    {
      live: [t0 - core.KEEP_TOMBSTONES_MS - 1000, 'abcd1234'],
      oldGone: [t0 - core.KEEP_TOMBSTONES_MS, '', 1],
      freshGone: [t0 - core.KEEP_TOMBSTONES_MS + 1, '', 1]
    },
    t0
  );
  assert.ok(pruned.live);
  assert.equal(pruned.oldGone, undefined);
  assert.ok(pruned.freshGone);
});

test('mergeById skips self, takes newer entry, and tie-breaks deterministically', () => {
  const local = { self: { t: 10, name: 'Me' }, d1: { t: 100, name: 'A' } };
  const remote = { self: { t: 999, name: 'RemoteSelf' }, d1: { t: 100, name: 'B' }, d2: { t: 50, name: 'New' } };
  const res = core.mergeById(local, remote, 'self');
  assert.equal(res.value.self.name, 'Me');
  assert.equal(res.value.d2.name, 'New');
  const rev = core.mergeById(remote, local, 'self');
  assert.deepEqual(res.value.d1, rev.value.d1);
});

test('PC key mapping and credential/device-setting exclusions', () => {
  assert.equal(core.resolveCanonicalListName('eclipse_favorite_artists'), 'artists');
  assert.equal(core.resolveCanonicalListName('eclipse_followed_artists'), 'artists');
  assert.equal(core.resolveStorageKey('eclipse_followed_artists'), 'eclipse_favorite_artists');
  assert.equal(core.resolveStorageKey('devsize_saved_albums'), 'eclipse_saved_albums');
  assert.equal(core.resolveStorageKey('playlists'), 'devsize_playlists');
  assert.equal(core.resolveStorageKey('favorites'), 'devsize_favorites');
  assert.equal(core.resolveStorageKey('history'), 'devsize_history');

  // Allowlist and exclusion list must be strictly disjoint.
  for (const key of core.SYNC_SETTINGS_ALLOWLIST) {
    assert.equal(core.isExcludedSyncKey(key), false, `Allowlisted key matched exclusion: ${key}`);
    assert.equal(core.isSyncableSettingKey(key), true);
  }

  const mustExclude = [
    'eclipse_lastfm_sk',
    'eclipse_listenbrainz_token',
    'eclipse_lastfm_apikey',
    'eclipse_lastfm_apisecret',
    'eclipse_secret_master',
    'eclipse_sync_group',
    'eclipse_sync_server',
    'eclipse_ytm_account',
    'eclipse_oauth_session',
    'eclipse_perf_mode',
    'eclipse_tray_on_close',
    'eclipse_global_media_keys',
    'eclipse_audio_output_device',
    'eclipse_download_dir',
    'eclipse_proxy_active_id',
    'eclipse_proxy_enabled',
    'eclipse_proxy_list',
    'eclipse_local_files',
    'eclipse_local_tracks',
    'devsize_local_files',
    'eclipse_profiles',
    'eclipse_profile_active',
    'custom_user_token',
    'provider_sk',
    'my_api_password',
    '__proto__',
    'constructor'
  ];
  for (const key of mustExclude) {
    assert.equal(core.isExcludedSyncKey(key), true, `Must exclude ${key}`);
    assert.equal(core.isSyncableSettingKey(key), false, `Must not sync ${key}`);
  }

  const filtered = core.filterSyncSettings({
    eclipse_theme_mode: 'dark',
    eclipse_bg_url: 'javascript:alert(1)',
    eclipse_lastfm_sk: 'super-secret',
    eclipse_perf_mode: 'true',
    eclipse_sync_group: '{"secret":"abc"}',
    eclipse_icon_pack: 'solar'
  });
  assert.deepEqual(filtered, {
    eclipse_theme_mode: 'dark',
    eclipse_icon_pack: 'solar'
  });
});

test('validateMessage enforces schema, size caps, unsafe URLs, allowlist, and paired peer checks', () => {
  const f = makeFixturePair();
  const paired = new Set([f.deviceA]);

  const validDelta = {
    v: 1,
    type: 'delta',
    groupId: f.group.id,
    deviceId: f.deviceA,
    peerId: f.peerA,
    ts: f.nowMs,
    lists: {
      playlists: {
        items: [{
          id: 'pl1',
          name: 'Focus',
          tracks: [{
            id: 'dQw4w9WgXcQ',
            videoId: 'dQw4w9WgXcQ',
            title: 'Song',
            url: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
            thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
          }]
        }],
        meta: { pl1: [f.nowMs, 'abcd1234'] }
      }
    },
    settings: {
      values: { eclipse_theme_mode: 'dark', eclipse_bg_url: 'https://example.com/bg.png' },
      meta: { eclipse_theme_mode: [f.nowMs, '11112222'], eclipse_bg_url: [f.nowMs, '33334444'] }
    }
  };
  assert.equal(core.validateMessage(validDelta, { expectedGroupId: f.group.id, pairedDeviceIds: paired }).ok, true);

  // Bare 11-char YT ID allowed in track url.
  const ytRefDelta = JSON.parse(JSON.stringify(validDelta));
  ytRefDelta.lists.playlists.items[0].tracks[0].url = 'dQw4w9WgXcQ';
  assert.equal(core.validateMessage(ytRefDelta, { expectedGroupId: f.group.id, pairedDeviceIds: paired }).ok, true);

  // Reject wrong version & unknown type.
  assert.equal(core.validateMessage({ ...validDelta, v: 2 }).reason, 'bad_version');
  assert.equal(core.validateMessage({ ...validDelta, v: undefined }).reason, 'bad_version');
  assert.equal(core.validateMessage({ ...validDelta, type: 'exec' }).reason, 'unknown_type');

  // Reject oversized serialized message.
  assert.equal(core.validateMessage(validDelta, { maxBytes: 80 }).reason, 'message_too_large');
  assert.equal(core.validateMessage('{"x":"' + 'a'.repeat(200) + '"}', { maxBytes: 100 }).reason, 'message_too_large');

  // Reject oversized playlist count and track count.
  const manyPlaylists = Array.from({ length: core.MAX_PLAYLISTS + 1 }, (_, i) => ({ id: `p${i}`, tracks: [] }));
  assert.equal(core.validateMessage({ ...validDelta, lists: { playlists: { items: manyPlaylists } } }).reason, 'too_many_playlists');

  const manyTracks = Array.from({ length: core.MAX_TRACKS_PER_PLAYLIST + 1 }, (_, i) => ({ id: `t${i}` }));
  assert.equal(core.validateMessage({ ...validDelta, lists: { playlists: { items: [{ id: 'p1', tracks: manyTracks }] } } }).reason, 'too_many_tracks');

  // Reject unsafe URLs across schemes.
  for (const badUrl of ['javascript:alert(1)', 'data:text/html,hi', 'file:///C:/Windows/win.ini', 'http://example.com/a.mp3']) {
    const bad = JSON.parse(JSON.stringify(validDelta));
    bad.lists.playlists.items[0].tracks[0].url = badUrl;
    assert.equal(core.validateMessage(bad).reason, 'unsafe_url', `Should reject ${badUrl}`);

    const badThumb = JSON.parse(JSON.stringify(validDelta));
    badThumb.lists.playlists.items[0].tracks[0].thumbnail = badUrl;
    assert.equal(core.validateMessage(badThumb).reason, 'unsafe_url', `Should reject thumb ${badUrl}`);
  }

  // Reject excluded setting keys inside delta.
  assert.equal(core.validateMessage({
    ...validDelta,
    settings: { values: { eclipse_lastfm_sk: 'leak' } }
  }).reason, 'excluded_setting_key');
  assert.equal(core.validateMessage({
    ...validDelta,
    settings: { values: { eclipse_perf_mode: true } }
  }).reason, 'excluded_setting_key');

  // Reject invalid device/group IDs and unpaired peer on non-handshake message.
  assert.equal(core.validateMessage({ ...validDelta, groupId: 'bad!' }).reason, 'invalid_group_id');
  assert.equal(core.validateMessage({ ...validDelta, deviceId: 'bad!' }).reason, 'invalid_device_id');
  assert.equal(
    core.validateMessage(validDelta, { expectedGroupId: f.group.id, pairedDeviceIds: new Set([f.deviceB]) }).reason,
    'unpaired_peer'
  );
  // Handshake hello allowed from unpaired device inside expected group.
  assert.equal(
    core.validateMessage(
      { v: 1, type: 'hello', groupId: f.group.id, deviceId: f.deviceB, nonce: f.nonce, ts: f.nowMs },
      { expectedGroupId: f.group.id, pairedDeviceIds: paired }
    ).ok,
    true
  );

  // Reject invalid URL in np.
  assert.equal(core.validateMessage({
    v: 1,
    type: 'np',
    groupId: f.group.id,
    deviceId: f.deviceA,
    ts: f.nowMs,
    np: { t: f.nowMs, track: { title: 'X', thumbnail: 'data:image/svg+xml,<svg/>' } }
  }).reason, 'unsafe_url');
});

test('Encore stats merge is idempotent, commutative, non-destructive, and strips sensitive query params', () => {
  const hA = new Array(24).fill(0);
  hA[9] = 120;
  const hB = new Array(24).fill(0);
  hB[9] = 90;
  hB[21] = 240.5;

  const dbA = {
    v: 1,
    tracks: {
      'youtube:dQw4w9WgXcQ': {
        t: 'Track A',
        a: 'Artist',
        th: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        id: 'dQw4w9WgXcQ',
        p: 'youtube',
        u: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&token=secret123',
        d: 213,
        secret: 'never-keep'
      }
    },
    days: {
      '2027-01-01': { k: { 'youtube:dQw4w9WgXcQ': [3, 400.5] }, h: hA }
    }
  };
  const dbB = {
    v: 1,
    tracks: {
      'youtube:dQw4w9WgXcQ': {
        t: 'Track A',
        a: 'Artist',
        th: 'javascript:alert(1)',
        id: 'dQw4w9WgXcQ',
        p: 'youtube',
        u: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
        d: 213
      },
      'youtube:abcDEF12345': {
        t: 'Track B',
        a: 'Artist B',
        th: '',
        id: 'abcDEF12345',
        p: 'youtube',
        u: '',
        d: 180
      }
    },
    days: {
      '2027-01-01': { k: { 'youtube:dQw4w9WgXcQ': [2, 500], 'youtube:abcDEF12345': [1, 180] }, h: hB }
    },
    imported: true
  };

  const ab = core.mergeEncoreStats(dbA, dbB);
  const ba = core.mergeEncoreStats(dbB, dbA);
  assert.deepEqual(ab.db, ba.db);
  assert.equal(ab.changed, true);
  assert.deepEqual(ab.db.days['2027-01-01'].k['youtube:dQw4w9WgXcQ'], [3, 500]);
  assert.deepEqual(ab.db.days['2027-01-01'].k['youtube:abcDEF12345'], [1, 180]);
  assert.equal(ab.db.days['2027-01-01'].h[9], 120);
  assert.equal(ab.db.days['2027-01-01'].h[21], 240.5);
  assert.equal(ab.db.imported, true);
  assert.equal(ab.db.tracks['youtube:dQw4w9WgXcQ'].secret, undefined);
  assert.equal(ab.db.tracks['youtube:dQw4w9WgXcQ'].u.includes('secret123'), false);

  // Merging again does not double counts or report change.
  const again = core.mergeEncoreStats(ab.db, dbB);
  assert.equal(again.changed, false);
  assert.deepEqual(again.db, ab.db);
});

test('continue-listening freshness and dismiss rules', () => {
  const nowMs = 1_750_000_000_000;
  const stale = { t: nowMs - core.CONTINUE_WITHIN_MS - 1000, track: { title: 'Old' }, pos: 10 };
  const fresh = { t: nowMs - 60_000, track: { title: 'Fresh', thumbnail: 'https://example.com/t.jpg' }, pos: 42 };
  const newer = { t: nowMs - 5_000, track: { title: 'Newer', thumbnail: 'javascript:alert(1)' }, pos: 99 };

  assert.deepEqual(core.mergeContinueListening(null, stale, nowMs, 0), { value: null, dismissed: false, changed: false });
  const pickFresh = core.mergeContinueListening(null, fresh, nowMs, 0);
  assert.equal(pickFresh.changed, true);
  assert.equal(pickFresh.dismissed, false);
  assert.equal(pickFresh.value.track.title, 'Fresh');

  // Dismiss active suppresses older/equal remote entry.
  const dismissedAt = nowMs - 60_000;
  assert.deepEqual(core.mergeContinueListening(null, fresh, nowMs, dismissedAt), { value: null, dismissed: true, changed: false });

  // Newer entry after dismiss breaks through and unsafe thumbnail is stripped.
  const afterDismiss = core.mergeContinueListening(fresh, newer, nowMs, dismissedAt);
  assert.equal(afterDismiss.dismissed, false);
  assert.equal(afterDismiss.value.track.title, 'Newer');
  assert.equal(afterDismiss.value.track.thumbnail, undefined);

  // After DISMISS_FOR_MS elapses, fresh entry shows again.
  const expiredDismiss = nowMs - core.DISMISS_FOR_MS - 1000;
  const shownAgain = core.mergeContinueListening(null, fresh, nowMs, expiredDismiss);
  assert.equal(shownAgain.dismissed, false);
  assert.equal(shownAgain.value.track.title, 'Fresh');
});

test('profile isolation creates distinct groups and rejects cross-group messages', () => {
  const rng = deterministicRng(777);
  const nowMs = 1_750_000_000_000;
  const p1 = core.createSyncState('profile_main', { rng, nowMs });
  const p2 = core.createSyncState('profile_work', { rng, nowMs });

  assert.notEqual(p1.deviceId, p2.deviceId);
  assert.notEqual(p1.group.id, p2.group.id);
  assert.notEqual(p1.group.secret, p2.group.secret);
  assert.throws(() => core.createSyncState('../bad'), TypeError);
  assert.throws(() => core.createSyncState('__proto__'), TypeError);
  assert.throws(() => core.createSyncState(''), TypeError);

  p1.peers[p2.deviceId] = { t: nowMs, name: 'OtherProfile' };
  const crossMsg = {
    v: 1,
    type: 'delta',
    groupId: p2.group.id,
    deviceId: p2.deviceId,
    ts: nowMs,
    settings: { values: { eclipse_theme_mode: 'dark' } }
  };
  assert.equal(core.canAcceptMessageForState(p1, crossMsg).reason, 'group_mismatch');

  const sameGroupPeer = core.generateDeviceId({ rng });
  p1.peers[sameGroupPeer] = { t: nowMs, name: 'Paired' };
  const validMsg = { ...crossMsg, groupId: p1.group.id, deviceId: sameGroupPeer };
  assert.equal(core.canAcceptMessageForState(p1, validMsg).ok, true);
});

test('redactForLog recursively scrubs all secret fields without mutating input', () => {
  const input = {
    groupId: 'abcdef0123456789',
    secret: 's1',
    groupSecret: 's2',
    proof: 'p1',
    nonce: 'n1',
    token: 't1',
    apiKey: 'k1',
    apiSecret: 'as1',
    password: 'pw1',
    sk: 'sk1',
    accountId: 'acc1',
    linkCode: 'ABCDEFGH',
    nested: {
      group_secret: 'ns',
      lastfm_sk: 'lsk',
      items: [{ access_token: 'at', label: 'visible' }]
    }
  };
  input.selfRef = input;
  const out = core.redactForLog(input);
  assert.equal(input.secret, 's1');
  assert.equal(out.groupId, 'abcdef0123456789');
  for (const key of ['secret', 'groupSecret', 'proof', 'nonce', 'token', 'apiKey', 'apiSecret', 'password', 'sk', 'accountId', 'linkCode']) {
    assert.equal(out[key], '[REDACTED]', `Expected ${key} redacted`);
  }
  assert.equal(out.nested.group_secret, '[REDACTED]');
  assert.equal(out.nested.lastfm_sk, '[REDACTED]');
  assert.equal(out.nested.items[0].access_token, '[REDACTED]');
  assert.equal(out.nested.items[0].label, 'visible');
  assert.equal(out.selfRef, '[Circular]');
});

test('PR #11 hardening: eclipse_track_art recursive URL check, raw.old validation, fragment strip, and nonce exact boundary', () => {
  const f = makeFixturePair();
  const paired = new Set([f.deviceA]);

  // 1. eclipse_track_art recursive URL validation in filterSyncSettings, mergeMap, and validateMessage.
  const badTrackArt = {
    track1: { cover: 'javascript:alert(1)', updatedAt: 100 }
  };
  const badNestedArt = {
    track1: { custom: 'data:text/html,<script>alert(1)</script>' }
  };
  const badDirectArt = {
    track1: 'http://insecure.example/a.png'
  };
  const goodTrackArt = {
    track1: { cover: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg', fit: 'cover', updatedAt: 100 }
  };

  assert.equal(core.filterSyncSettings({ eclipse_track_art: badTrackArt }).eclipse_track_art, undefined);
  assert.equal(core.filterSyncSettings({ eclipse_track_art: badNestedArt }).eclipse_track_art, undefined);
  assert.equal(core.filterSyncSettings({ eclipse_track_art: badDirectArt }).eclipse_track_art, undefined);
  assert.deepEqual(core.filterSyncSettings({ eclipse_track_art: goodTrackArt }).eclipse_track_art, goodTrackArt);

  const baseDelta = {
    v: 1,
    type: 'delta',
    groupId: f.group.id,
    deviceId: f.deviceA,
    peerId: f.peerA,
    ts: f.nowMs,
    settings: {
      values: { eclipse_track_art: badTrackArt },
      meta: { eclipse_track_art: [f.nowMs, '11112222'] }
    }
  };
  assert.equal(core.validateMessage(baseDelta, { expectedGroupId: f.group.id, pairedDeviceIds: paired }).reason, 'unsafe_url');
  assert.equal(core.validateMessage({ ...baseDelta, settings: { values: { eclipse_track_art: badNestedArt }, meta: baseDelta.settings.meta } }, { expectedGroupId: f.group.id, pairedDeviceIds: paired }).reason, 'unsafe_url');
  assert.equal(core.validateMessage({ ...baseDelta, settings: { values: { eclipse_track_art: goodTrackArt }, meta: baseDelta.settings.meta } }, { expectedGroupId: f.group.id, pairedDeviceIds: paired }).ok, true);

  const mergedArt = core.mergeMap(
    { values: {}, meta: {} },
    { values: { eclipse_track_art: badTrackArt }, meta: { eclipse_track_art: [f.nowMs, '11112222'] } },
    { onlySyncable: true }
  );
  assert.equal(mergedArt.values.eclipse_track_art, undefined);

  // 2. validateEncoreDb validates raw.old shape and rejects bad fields.
  assert.equal(core.validateEncoreDb({ v: 1, days: {}, old: 'bad' }).reason, 'encore_bad_old');
  assert.equal(core.validateEncoreDb({ v: 1, days: {}, old: { k: 'bad' } }).reason, 'encore_bad_old_k');
  assert.equal(core.validateEncoreDb(JSON.parse('{"v":1,"days":{},"old":{"k":{"__proto__":[1,2]}}}')).reason, 'encore_bad_track_key');
  assert.equal(core.validateEncoreDb({ v: 1, days: {}, old: { k: { t1: [-1, 10] } } }).reason, 'encore_bad_pair');
  assert.equal(core.validateEncoreDb({ v: 1, days: {}, old: { h: [1, 2] } }).reason, 'encore_bad_hours');
  assert.equal(core.validateEncoreDb({ v: 1, days: {}, old: { days: -5 } }).reason, 'encore_bad_old_days');
  assert.equal(core.validateEncoreDb({ v: 1, days: {}, old: { secs: Number.NaN } }).reason, 'encore_bad_old_secs');
  assert.equal(core.validateEncoreDb({ v: 1, days: {}, old: { k: { t1: [2, 120] }, h: new Array(24).fill(0), days: 3, secs: 120 } }).ok, true);

  // 3. stripSensitiveUrlQuery strips sensitive fragments as well as query params.
  assert.equal(core.stripSensitiveUrlQuery('https://example.com/track#access_token=abc123'), 'https://example.com/track');
  assert.equal(core.stripSensitiveUrlQuery('https://example.com/track?v=1#token=secret'), 'https://example.com/track?v=1');
  assert.equal(core.stripSensitiveUrlQuery('https://example.com/track?access_token=abc#section'), 'https://example.com/track');
  assert.equal(core.stripSensitiveUrlQuery('https://example.com/track?v=1#safe'), 'https://example.com/track?v=1#safe');

  // 4. NonceReplayCache expiry aligns inclusively with verifyProof's exact skew boundary.
  const exactCache = new core.NonceReplayCache({ maxSize: 10, ttlMs: core.MAX_PROOF_SKEW_MS });
  const t0 = f.nowMs;
  assert.equal(exactCache.checkAndRecord(f.group.id, f.nonce, t0), true);
  assert.equal(exactCache.has(f.group.id, f.nonce, t0 + core.MAX_PROOF_SKEW_MS), true);
  assert.equal(exactCache.checkAndRecord(f.group.id, f.nonce, t0 + core.MAX_PROOF_SKEW_MS), false);
  assert.equal(exactCache.has(f.group.id, f.nonce, t0 + core.MAX_PROOF_SKEW_MS + 1), false);
});
