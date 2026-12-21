const test = require('node:test');
const assert = require('node:assert/strict');

const peqCore = require('../src/shared/peq-core');
const perTrack = require('../src/shared/per-track-audio-config');
const { POPULAR_HEADPHONES, AutoEqManager } = require('../src/renderer/audio/auto-eq');

test('APO round-trip preserves Preamp, PK/LSC/HSC/HP/LP, ON/OFF, Fc, Gain, Q, and Channel L/R', () => {
  const apoInput = [
    '# Sample Equalizer APO config',
    'Preamp: -4.5 dB',
    'Channel: L',
    'Filter 1: ON PK Fc 100 Hz Gain 3.5 dB Q 1.41',
    'Filter 2: OFF LSC Fc 80 Hz Gain -2.0 dB Q 0.707',
    'Channel: R',
    'Filter 3: ON HSC Fc 8000 Hz Gain 2.5 dB Q 0.8',
    'Filter 4: ON HP Fc 30 Hz Q 0.707',
    'Filter 5: ON LP Fc 18000 Hz Q 0.707',
    'Channel: LR',
    'Filter 6: ON PK Fc 1000 Hz Gain -1.5 dB BW Oct 1.0'
  ].join('\n');

  const parsed = peqCore.parseApoText(apoInput);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.preamp, -4.5);
  assert.equal(parsed.bands.length, 6);

  assert.equal(parsed.bands[0].channel, 'L');
  assert.equal(parsed.bands[0].type, 'PK');
  assert.equal(parsed.bands[0].enabled, true);
  assert.equal(parsed.bands[1].enabled, false);
  assert.equal(parsed.bands[1].type, 'LSC');
  assert.equal(parsed.bands[2].channel, 'R');
  assert.equal(parsed.bands[2].type, 'HSC');
  assert.equal(parsed.bands[3].type, 'HP');
  assert.equal(parsed.bands[4].type, 'LP');
  assert.equal(parsed.bands[5].channel, 'LR');
  // BW Oct 1.0 -> Q = sqrt(2) / (2 - 1) = 1.414
  assert.ok(Math.abs(parsed.bands[5].q - 1.414) < 0.01);

  const exported = peqCore.exportApoText({ preamp: parsed.preamp, bands: parsed.bands });
  const reparsed = peqCore.parseApoText(exported);
  assert.equal(reparsed.errors.length, 0);
  assert.equal(reparsed.preamp, parsed.preamp);
  assert.equal(reparsed.bands.length, parsed.bands.length);
  for (let i = 0; i < parsed.bands.length; i++) {
    assert.equal(reparsed.bands[i].type, parsed.bands[i].type);
    assert.equal(reparsed.bands[i].frequency, parsed.bands[i].frequency);
    assert.equal(reparsed.bands[i].gain, parsed.bands[i].gain);
    assert.equal(reparsed.bands[i].channel, parsed.bands[i].channel);
    assert.equal(reparsed.bands[i].enabled, parsed.bands[i].enabled);
  }
});

test('APO parser reports invalid lines without crashing', () => {
  const badApo = [
    'Preamp: notanumber dB',
    'Channel: CENTER',
    'Filter 1: ON UNKNOWN Fc 100 Hz Gain 2 dB Q 1',
    'Filter 2: ON PK Fc 99999 Hz Gain 2 dB Q 1',
    'Filter 3: ON PK Fc 1000 Hz Gain 50 dB Q 1',
    'Filter 4: ON PK Fc 1000 Hz Gain 2 dB Q 100',
    'SomeRandomGarbageLine',
    'Filter 5: ON PK Fc 500 Hz Gain 1.5 dB Q 1.2'
  ].join('\n');

  const parsed = peqCore.parseApoText(badApo);
  assert.equal(parsed.errors.length, 7);
  assert.equal(parsed.bands.length, 1);
  assert.equal(parsed.bands[0].frequency, 500);
  assert.deepEqual(parsed.errors.map((e) => e.line), [1, 2, 3, 4, 5, 6, 7]);
});

test('Auto-preamp computes negative headroom for positive boosts', () => {
  const bands = [
    peqCore.normalizeBand({ type: 'PK', frequency: 1000, gain: 6, q: 1.41, enabled: true }, 0)
  ];
  const autoPreamp = peqCore.computeAutoPreamp(bands);
  assert.ok(autoPreamp <= -5.5 && autoPreamp >= -6.5);

  const flat = peqCore.computeAutoPreamp([
    peqCore.normalizeBand({ type: 'PK', frequency: 1000, gain: -4, q: 1.41, enabled: true }, 0)
  ]);
  assert.equal(flat, 0);
});

test('Legacy 3-band, 10-band, and all 42 AutoEQ profiles convert cleanly to PEQ', () => {
  const legacy3 = peqCore.fromLegacy3Band({ bass: 3, mid: -1, treble: 2 });
  assert.equal(legacy3.bands.length, 3);
  assert.equal(legacy3.bands[0].type, 'LSC');
  assert.equal(legacy3.bands[1].type, 'PK');
  assert.equal(legacy3.bands[2].type, 'HSC');

  const legacy10 = peqCore.fromLegacy10Band([1, 2, 3, 0, -1, -2, 0, 1, 2, 3], -2.5);
  assert.equal(legacy10.bands.length, 10);
  assert.equal(legacy10.preamp, -2.5);

  assert.equal(POPULAR_HEADPHONES.length, 42);
  const mgr = new AutoEqManager();
  for (const hp of POPULAR_HEADPHONES) {
    const peq = mgr.toPeqConfig(hp.id, 2.0);
    assert.ok(peq, `Expected PEQ config for ${hp.id}`);
    assert.equal(peq.bands.length, 10);
    assert.equal(peq.preamp, hp.preamp);
  }
});

test('Per-track config migration is idempotent', () => {
  const legacyV0 = {
    'youtube::abc12345678': { preamp: -2, speed: 1.1 },
    'local_track_1': { bassBoost: 3 }
  };
  const migrated1 = perTrack.migrateStore(legacyV0);
  const migrated2 = perTrack.migrateStore(migrated1);
  assert.equal(migrated1.version, 1);
  assert.deepEqual(migrated2, migrated1);
  assert.ok(migrated1.entries['youtube::abc12345678']);
  assert.ok(migrated1.entries['unknown::local_track_1']);
});

test('Per-track switching applies partial overrides with global fallback and disambiguates duplicate titles', () => {
  let store = perTrack.createEmptyStore();
  const globalConfig = {
    preamp: 0,
    speed: 1.0,
    pitch: 0,
    loudnessNormalization: true,
    activePresetId: 'flat'
  };

  // Same track title on two different providers/IDs
  store = perTrack.setTrackOverride(store, 'youtube', 'yt_id_001', { preamp: -3.5, activePresetId: 'rock' });
  store = perTrack.setTrackOverride(store, 'local', 'file_hash_001', { speed: 1.25 });

  const eff1 = perTrack.resolveEffectiveConfig(store, globalConfig, 'youtube', 'yt_id_001');
  assert.equal(eff1._hasTrackOverride, true);
  assert.equal(eff1.preamp, -3.5);
  assert.equal(eff1.activePresetId, 'rock');
  assert.equal(eff1.speed, 1.0); // fallback to global

  const eff2 = perTrack.resolveEffectiveConfig(store, globalConfig, 'local', 'file_hash_001');
  assert.equal(eff2._hasTrackOverride, true);
  assert.equal(eff2.speed, 1.25);
  assert.equal(eff2.preamp, 0); // fallback to global

  const eff3 = perTrack.resolveEffectiveConfig(store, globalConfig, 'youtube', 'yt_id_999');
  assert.equal(eff3._hasTrackOverride, false);
  assert.equal(eff3.preamp, 0);
  assert.equal(eff3.speed, 1.0);
});

test('Per-track config enforces LRU eviction at 500 entries', () => {
  let store = perTrack.createEmptyStore(500);
  for (let i = 0; i < 500; i++) {
    store = perTrack.setTrackOverride(store, 'youtube', `track_${i}`, { preamp: -1 });
  }
  assert.equal(store.order.length, 500);

  // Touch track_0 so it becomes most-recently-used; track_1 should be evicted next
  const touched = perTrack.getTrackOverride(store, 'youtube', 'track_0');
  assert.ok(touched);

  store = perTrack.setTrackOverride(store, 'youtube', 'track_500', { preamp: -2 });
  assert.equal(store.order.length, 500);
  assert.ok(store.entries['youtube::track_0'], 'Recently accessed track_0 should remain');
  assert.equal(store.entries['youtube::track_1'], undefined, 'Least-recently-used track_1 should be evicted');
  assert.ok(store.entries['youtube::track_500'], 'Newly added track_500 should exist');
});
