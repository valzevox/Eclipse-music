// test/profiles-core.test.js
// JavaScript (node:test) / test/profiles-core.test.js / Node.js / Eclipse PC
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/shared/profiles-core');

describe('profiles-core — ID validation & schema', () => {
  it('accepts default and valid lowercase alphanumeric IDs (4-16 chars)', () => {
    assert.equal(P.validId('default'), true);
    assert.equal(P.validId('abcd'), true);
    assert.equal(P.validId('user1234'), true);
    assert.equal(P.validId('a1b2c3d4e5f6g7h8'), true);
  });

  it('rejects empty, traversal, uppercase, special-char, too-short, too-long, and prototype IDs', () => {
    const bad = [
      '', '   ', 'abc', 'a1b2c3d4e5f6g7h89', '../x', '..\\x', 'a/b', 'a\\b',
      'User1', 'foo-bar', 'foo_bar', 'foo bar', '__proto__', 'constructor', 'prototype',
      null, undefined, 12345, {}
    ];
    for (const id of bad) {
      assert.equal(P.validId(id), false, `Expected invalid ID: ${String(id)}`);
      assert.throws(() => P.assertValidId(id), /Invalid profile ID/);
    }
  });

  it('preserves default unprefixed keys and recovers orphaned profile namespaces', () => {
    const diskMap = {
      devsize_playlists: '[{"id":"p1"}]',
      devsize_favorites: '[{"id":"f1"}]',
      'eclipse_p:work1234:devsize_playlists': '[{"id":"pw"}]',
      'eclipse_p:../evil:devsize_playlists': 'bad',
      'eclipse_p:alt9:eclipse_ui_lang': 'vi'
    };
    const profiles = P.list(diskMap);
    assert.deepEqual(profiles.map((p) => p.id), ['default', 'alt9', 'work1234']);
    assert.equal(P.getActiveId(diskMap), 'default');
    assert.equal(P.toRawKey('devsize_playlists', 'default'), 'devsize_playlists');
    assert.equal(P.toRawKey('devsize_playlists', 'work1234'), 'eclipse_p:work1234:devsize_playlists');
  });

  it('creates, updates metadata with bounds/sanitization, and persists', () => {
    const diskMap = { devsize_playlists: 'legacy' };
    const created = P.create(diskMap, {
      name: '  Studio Listening Session Extra Long Name  ',
      emoji: '🎹🎶🔥🎧🎵✨🌟💫⭐🎯',
      color: '#06B6D4',
      ytAccountId: 'UC_TEST_1'
    }, { id: 'studio01' });

    assert.equal(created.profile.id, 'studio01');
    assert.equal(created.profile.name.length, 24);
    assert.equal(created.profile.color, '#06b6d4');
    assert.equal(created.profile.ytAccountId, 'UC_TEST_1');

    const updated = P.update(diskMap, 'studio01', {
      name: 'Night',
      color: 'not-a-color',
      ytAccountId: ''
    });
    assert.equal(updated.profile.name, 'Night');
    assert.equal(updated.profile.color, '#8b5cf6');
    assert.equal(Object.prototype.hasOwnProperty.call(updated.profile, 'ytAccountId'), false);
    assert.equal(diskMap.devsize_playlists, 'legacy');
  });
});

describe('profiles-core — diskMap isolation, frozen activeId, device allowlist & rollback', () => {
  it('isolates profile-owned keys (incl. eclipse_sync_* & eclipse_listens_v1) while sharing device keys', () => {
    const diskMap = {
      eclipse_perf_mode: '1',
      eclipse_global_media_keys: 'true',
      eclipse_audio_analysis_abc123: '{"bpm":128}',
      eclipse_secret_key: 'sealed',
      eclipse_i18n_cache_en: '{}',
      eclipse_discord_custom: '1',
      devsize_playlists: '["def-pl"]',
      eclipse_listens_v1: '[1,2,3]',
      eclipse_sync_group: 'group-default',
      eclipse_deleted_album_keys: '["alb1"]'
    };
    P.create(diskMap, { name: 'Guest' }, { id: 'guest01' });

    const defView = P.createStorageView(diskMap, 'default');
    const guestView = P.createStorageView(diskMap, 'guest01');

    // Device keys are shared.
    assert.equal(guestView.getItem('eclipse_perf_mode'), '1');
    assert.equal(guestView.getItem('eclipse_audio_analysis_abc123'), '{"bpm":128}');
    assert.equal(guestView.getItem('eclipse_secret_key'), 'sealed');
    assert.equal(guestView.getItem('eclipse_i18n_cache_en'), '{}');
    assert.equal(guestView.getItem('eclipse_discord_custom'), '1');

    guestView.setItem('eclipse_perf_mode', '0');
    assert.equal(defView.getItem('eclipse_perf_mode'), '0');

    // Profile-owned keys do not leak.
    assert.equal(guestView.getItem('devsize_playlists'), null);
    assert.equal(guestView.getItem('eclipse_listens_v1'), null);
    assert.equal(guestView.getItem('eclipse_sync_group'), null);
    assert.equal(guestView.getItem('eclipse_deleted_album_keys'), null);

    guestView.setItem('devsize_playlists', '["guest-pl"]');
    guestView.setItem('eclipse_sync_group', 'group-guest');
    guestView.setItem('eclipse_listens_v1', '[99]');

    assert.equal(defView.getItem('devsize_playlists'), '["def-pl"]');
    assert.equal(defView.getItem('eclipse_sync_group'), 'group-default');
    assert.equal(defView.getItem('eclipse_listens_v1'), '[1,2,3]');

    // clear() removes ONLY guest01's namespaced keys.
    guestView.clear();
    assert.equal(guestView.getItem('devsize_playlists'), null);
    assert.equal(guestView.getItem('eclipse_sync_group'), null);
    assert.equal(defView.getItem('devsize_playlists'), '["def-pl"]');
    assert.equal(defView.getItem('eclipse_perf_mode'), '0');
  });

  it('freezes outgoing profileId so unload writes never leak into the next profile', () => {
    const diskMap = {};
    P.create(diskMap, { name: 'Second' }, { id: 'second1' });
    P.setActive(diskMap, 'default');

    const outgoingView = P.createStorageView(diskMap, 'default');
    // Simulate main switching active profile mid-teardown before beforeunload fires.
    P.setActive(diskMap, 'second1');

    outgoingView.setItem('eclipse_queue_state', '{"track":"outgoing"}');
    assert.equal(diskMap.eclipse_queue_state, '{"track":"outgoing"}');
    assert.equal(diskMap['eclipse_p:second1:eclipse_queue_state'], undefined);
    assert.equal(outgoingView.getActiveId(), 'default');
  });

  it('rolls back mutations when underlying write throws or returns false', () => {
    const diskMap = { devsize_playlists: '["safe"]', eclipse_perf_mode: '1' };
    P.create(diskMap, { name: 'Two' }, { id: 'prof02' });

    const failingView = P.createStorageView(diskMap, 'default', {
      onWrite: () => { throw new Error('ENOSPC: disk full'); }
    });
    assert.throws(() => failingView.setItem('devsize_playlists', '["corrupt"]'), /ENOSPC/);
    assert.equal(diskMap.devsize_playlists, '["safe"]');

    assert.throws(() => failingView.removeItem('devsize_playlists'), /ENOSPC/);
    assert.equal(diskMap.devsize_playlists, '["safe"]');

    assert.throws(() => failingView.clear(), /ENOSPC/);
    assert.equal(diskMap.devsize_playlists, '["safe"]');

    assert.throws(() => P.create(diskMap, { name: 'Fail' }, {
      id: 'fail03',
      saveFn: () => false
    }), /Storage write failed/);
    assert.equal(P.list(diskMap).some((p) => p.id === 'fail03'), false);

    diskMap['eclipse_p:prof02:devsize_favorites'] = '["f2"]';
    assert.throws(() => P.remove(diskMap, 'prof02', 'default', {
      saveFn: () => { throw new Error('QuotaExceededError'); }
    }), /QuotaExceededError/);
    assert.equal(diskMap['eclipse_p:prof02:devsize_favorites'], '["f2"]');
    assert.equal(P.list(diskMap).some((p) => p.id === 'prof02'), true);
  });

  it('refuses deleting default, active, or last profile; deletes only inactive target keys', () => {
    const diskMap = {};
    assert.throws(() => P.remove(diskMap, 'default', 'default'), /Cannot delete the default profile/);

    P.create(diskMap, { name: 'P2' }, { id: 'prof02' });
    P.create(diskMap, { name: 'P3' }, { id: 'prof03' });
    diskMap.devsize_playlists = '["def"]';
    diskMap['eclipse_p:prof02:devsize_playlists'] = '["p2"]';
    diskMap['eclipse_p:prof02:eclipse_ui_lang'] = 'ja';
    diskMap['eclipse_p:prof03:devsize_playlists'] = '["p3"]';
    P.setActive(diskMap, 'prof02');

    assert.throws(() => P.remove(diskMap, 'prof02', 'prof02'), /Cannot delete the active profile/);
    assert.throws(() => P.remove(diskMap, 'default', 'prof02'), /Cannot delete the default profile/);

    P.setActive(diskMap, 'default');
    const res = P.remove(diskMap, 'prof02', 'default');
    assert.equal(res.removedId, 'prof02');
    assert.equal(res.removedKeys, 2);
    assert.equal(diskMap['eclipse_p:prof02:devsize_playlists'], undefined);
    assert.equal(diskMap['eclipse_p:prof02:eclipse_ui_lang'], undefined);
    assert.equal(diskMap.devsize_playlists, '["def"]');
    assert.equal(diskMap['eclipse_p:prof03:devsize_playlists'], '["p3"]');
  });
});

describe('profiles-core — secret-excluding allowlist backups & legacy .rfacc filtering', () => {
  it('exports v1 allowlist backup excluding secrets, sync keys, and device keys', () => {
    const diskMap = {
      eclipse_perf_mode: '1',
      devsize_playlists: '[{"id":"pl1"}]',
      eclipse_ui_lang: 'vi',
      eclipse_listens_v1: '[1,2]',
      eclipse_lastfm_sk: 'SECRET_SK',
      eclipse_lastfm_apikey: 'SECRET_KEY',
      eclipse_lastfm_apisecret: 'SECRET_APISECRET',
      eclipse_listenbrainz_token: 'SECRET_LB',
      eclipse_secret_master: 'SEALED',
      eclipse_sync_group: 'SYNC_GROUP',
      eclipse_sync_device: 'SYNC_DEVICE',
      custom_oauth_token: 'OAUTH_TOK',
      unknown_arbitrary_key: 'DROP_ME'
    };

    const backup = P.exportProfileBackup(diskMap, 'default', {
      librarySnapshot: { albums: [], playlists: [{ id: 'pl1' }], favorites: [], history: [] }
    });
    assert.equal(backup.v, 1);
    assert.equal(backup.format, 'eclipse-profile-backup');
    assert.equal(backup.data.devsize_playlists, '[{"id":"pl1"}]');
    assert.equal(backup.data.eclipse_ui_lang, 'vi');
    assert.equal(backup.data.eclipse_listens_v1, '[1,2]');
    for (const forbidden of [
      'eclipse_perf_mode',
      'eclipse_lastfm_sk',
      'eclipse_lastfm_apikey',
      'eclipse_lastfm_apisecret',
      'eclipse_listenbrainz_token',
      'eclipse_secret_master',
      'eclipse_sync_group',
      'eclipse_sync_device',
      'custom_oauth_token',
      'unknown_arbitrary_key'
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(backup.data, forbidden), false, `Secret/disallowed key leaked: ${forbidden}`);
    }
  });

  it('rejects invalid schema/version and oversized backups, and strips disallowed keys on import', () => {
    assert.equal(P.validateProfileBackup('not json').ok, false);
    assert.equal(P.validateProfileBackup({ v: 99, data: {} }).ok, false);
    assert.equal(P.validateProfileBackup({ v: 1, format: 'wrong', data: {} }).ok, false);
    assert.equal(P.validateProfileBackup({ v: 1, data: [] }).ok, false);

    const huge = JSON.stringify({ v: 1, data: { devsize_playlists: 'x'.repeat(P.BACKUP_MAX_BYTES + 10) } });
    assert.equal(P.validateProfileBackup(huge).code, 'BACKUP_TOO_LARGE');

    const diskMap = {};
    P.create(diskMap, { name: 'Target' }, { id: 'target1' });
    const res = P.importProfileBackup(diskMap, {
      format: 'eclipse-profile-backup',
      v: 1,
      data: {
        eclipse_ui_lang: 'en',
        eclipse_lastfm_sk: 'NO',
        eclipse_sync_group: 'NO',
        eclipse_perf_mode: 'NO',
        my_api_token: 'NO'
      }
    }, 'target1');
    assert.equal(res.ok, true);
    assert.equal(res.importedKeys, 1);
    assert.equal(res.strippedKeys.length, 4);
    assert.equal(diskMap['eclipse_p:target1:eclipse_ui_lang'], 'en');
    assert.equal(diskMap['eclipse_p:target1:eclipse_lastfm_sk'], undefined);
    assert.equal(diskMap['eclipse_p:target1:eclipse_sync_group'], undefined);
    assert.equal(diskMap.eclipse_perf_mode, undefined);
  });

  it('filters legacy .rfacc imports against secrets, device keys, and profile namespaces', () => {
    const { filtered, strippedKeys } = P.filterLegacyImportKeys({
      devsize_playlists: '["ok"]',
      eclipse_ui_lang: 'fr',
      eclipse_profiles: '[]',
      eclipse_profile_active: 'other1',
      'eclipse_p:other1:devsize_playlists': '["leak"]',
      eclipse_lastfm_sk: 'secret',
      eclipse_lastfm_apisecret: 'secret2',
      eclipse_listenbrainz_token: 'secret3',
      eclipse_sync_group: 'sync',
      eclipse_secret_x: 'sealed',
      eclipse_perf_mode: '1'
    });
    assert.deepEqual(filtered, {
      devsize_playlists: '["ok"]',
      eclipse_ui_lang: 'fr'
    });
    assert.equal(strippedKeys.length, 9);
  });
});

describe('profiles-core — PROFILE_ICONS, LEGACY_EMOJI_TO_ICON, and normalizeProfileIcon()', () => {
  it('maps legacy emojis and falls back to headphones', () => {
    const core = require('../src/shared/profiles-core.js');
    assert.equal(core.PROFILE_ICONS.length, 12);
    assert.equal(core.normalizeProfileIcon('🎧'), 'headphones');
    assert.equal(core.normalizeProfileIcon('🌌'), 'night-sky');
    assert.equal(core.normalizeProfileIcon('piano'), 'piano');
    assert.equal(core.normalizeProfileIcon('unknown-icon'), 'headphones');
    assert.equal(core.normalizeProfileIcon(null), 'headphones');
  });
});
