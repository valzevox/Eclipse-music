// test/profiles-isolation.test.js
// JavaScript (node:test) / test/profiles-isolation.test.js / Node.js / Eclipse PC
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { LibraryDatabase } = require('../src/main/db/library-database');
const {
  resolveContainedProfileDir,
  getProfileVaultPaths,
  removeProfileVaultDirs
} = require('../src/main/profile-paths');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('SQLite v2 migration & profile_id isolation', () => {
  it('migrates an existing v1 database idempotently preserving all rows under default', () => {
    const dir = makeTempDir('eclipse-prof-db-');
    const dbPath = path.join(dir, 'eclipse-library.db');
    try {
      // Seed a genuine v1 schema (no profile_id columns).
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE songs (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT,
          duration INTEGER DEFAULT 0,
          cover TEXT,
          platform TEXT DEFAULT 'ytmusic',
          album_id TEXT,
          album_title TEXT,
          raw_json TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE albums (
          id TEXT NOT NULL,
          account_id TEXT NOT NULL DEFAULT 'default',
          entity_type TEXT NOT NULL DEFAULT 'Album',
          title TEXT NOT NULL,
          artist TEXT,
          cover TEXT,
          year TEXT,
          platform TEXT DEFAULT 'ytmusic',
          track_count INTEGER DEFAULT 0,
          duration INTEGER DEFAULT 0,
          fetch_meta TEXT,
          added_at INTEGER NOT NULL,
          PRIMARY KEY (id, account_id, entity_type)
        );
        CREATE TABLE playlists (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL DEFAULT 'default',
          name TEXT NOT NULL,
          cover TEXT,
          yt_id TEXT,
          is_favorite_collection INTEGER DEFAULT 0,
          added_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE playlist_songs (
          playlist_id TEXT NOT NULL,
          song_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          added_at INTEGER NOT NULL,
          PRIMARY KEY (playlist_id, position),
          FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
          FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
        );
        CREATE TABLE favorites (
          account_id TEXT NOT NULL DEFAULT 'default',
          song_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          added_at INTEGER NOT NULL,
          PRIMARY KEY (account_id, song_id),
          FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
        );
        CREATE TABLE playback_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          song_id TEXT NOT NULL,
          played_at INTEGER NOT NULL,
          context_source TEXT,
          FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
        );
        CREATE TABLE library_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO songs VALUES ('s1', 'Legacy Song', 'Artist A', 200, '', 'ytmusic', NULL, NULL, NULL, 100);
        INSERT INTO albums VALUES ('a1', 'default', 'Album', 'Legacy Album', 'Artist A', '', '2024', 'ytmusic', 1, 200, NULL, 100);
        INSERT INTO playlists VALUES ('pl1', 'default', 'Legacy Playlist', '', NULL, 0, 100, 100);
        INSERT INTO playlist_songs VALUES ('pl1', 's1', 0, 100);
        INSERT INTO favorites VALUES ('default', 's1', 0, 100);
        INSERT INTO playback_history (song_id, played_at, context_source) VALUES ('s1', 100, 'discover');
        INSERT INTO library_metadata VALUES ('legacy_migrated:default', '1', 100);
      `);
      raw.close();

      // First open runs v1 -> v2 migration.
      const db1 = new LibraryDatabase(dbPath);
      assert.equal(db1.getMetadata('schema_version'), '2');
      assert.equal(db1.hasLegacyMigration('default', 'default'), true);
      const loaded1 = db1.loadAllLibrary('default', 'default');
      assert.equal(loaded1.albums.length, 1);
      assert.equal(loaded1.playlists.length, 1);
      assert.equal(loaded1.playlists[0].tracks.length, 1);
      assert.equal(loaded1.favorites.length, 1);
      assert.equal(loaded1.history.length, 1);
      assert.equal(db1.db.prepare('PRAGMA foreign_key_check').all().length, 0);
      db1.close();

      // Reopen is idempotent.
      const db2 = new LibraryDatabase(dbPath);
      assert.equal(db2.getMetadata('schema_version'), '2');
      assert.equal(db2.getPlaylists(null, 'default').length, 1);
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates identical IDs across profiles and deleteProfileData preserves default and shared songs', () => {
    const db = new LibraryDatabase(':memory:');
    try {
      // Seed default profile.
      db.replaceAllSavedAlbums([{ id: 'shared_alb', accountId: 'default', entityType: 'Album', title: 'Default Album' }], 'default');
      db.replaceAllPlaylists([{
        id: 'shared_pl',
        accountId: 'default',
        name: 'Default Playlist',
        tracks: [{ id: 'song_shared', title: 'Shared Song', artist: 'A1' }]
      }], 'default');
      db.setFavorites([{ id: 'song_shared', title: 'Shared Song', artist: 'A1' }], 'default', 'default');
      db.recordHistory({ id: 'song_shared', title: 'Shared Song' }, 'home', 'default');
      db.markLegacyMigrated('default', 'default');

      // Seed second profile using colliding IDs.
      db.replaceAllSavedAlbums([{ id: 'shared_alb', accountId: 'default', entityType: 'Album', title: 'Work Album' }], 'work01');
      db.replaceAllPlaylists([{
        id: 'shared_pl',
        accountId: 'default',
        name: 'Work Playlist',
        tracks: [{ id: 'song_work', title: 'Work Song', artist: 'W1' }]
      }], 'work01');
      db.setFavorites([{ id: 'song_work', title: 'Work Song', artist: 'W1' }], 'default', 'work01');
      db.recordHistory({ id: 'song_work', title: 'Work Song' }, 'search', 'work01');
      db.markLegacyMigrated('default', 'work01');

      // Mutations on work01 never touch default.
      assert.equal(db.getSavedAlbums(null, 'default')[0].title, 'Default Album');
      assert.equal(db.getSavedAlbums(null, 'work01')[0].title, 'Work Album');
      assert.equal(db.getPlaylists(null, 'default')[0].name, 'Default Playlist');
      assert.equal(db.getPlaylists(null, 'work01')[0].name, 'Work Playlist');
      assert.deepEqual(db.getFavorites('default', 'default').map((f) => f.id), ['song_shared']);
      assert.deepEqual(db.getFavorites('default', 'work01').map((f) => f.id), ['song_work']);
      assert.deepEqual(db.getHistory(10, 'default').map((h) => h.id), ['song_shared']);
      assert.deepEqual(db.getHistory(10, 'work01').map((h) => h.id), ['song_work']);

      // Replace empty & deletePlaylist on work01 leave default intact.
      db.deletePlaylist('shared_pl', 'work01');
      assert.equal(db.getPlaylists(null, 'work01').length, 0);
      assert.equal(db.getPlaylists(null, 'default').length, 1);

      db.replaceAllSavedAlbums([], 'work01');
      assert.equal(db.getSavedAlbums(null, 'work01').length, 0);
      assert.equal(db.getSavedAlbums(null, 'default').length, 1);

      // Re-add album for deleteProfileData test.
      db.replaceAllSavedAlbums([{ id: 'w_alb2', accountId: 'default', entityType: 'Album', title: 'W2' }], 'work01');

      assert.throws(() => db.deleteProfileData(''), /Profile ID is required/);
      assert.throws(() => db.deleteProfileData('../evil'), /Invalid profile ID/);
      assert.throws(() => db.deleteProfileData('default'), /Cannot delete the default profile/);
      assert.equal(db.getSavedAlbums(null, 'default').length, 1);

      const del = db.deleteProfileData('work01');
      assert.equal(del.success, true);
      assert.equal(del.deleted.albums, 1);
      assert.equal(del.deleted.favorites, 1);
      assert.equal(del.deleted.history, 1);
      assert.equal(del.deleted.metadata, 1);

      // Default profile & shared songs catalog remain intact.
      assert.equal(db.getSavedAlbums(null, 'default').length, 1);
      assert.equal(db.getPlaylists(null, 'default').length, 1);
      assert.equal(db.getFavorites('default', 'default').length, 1);
      assert.equal(db.getHistory(10, 'default').length, 1);
      assert.equal(db.hasLegacyMigration('default', 'default'), true);
      assert.equal(db.hasLegacyMigration('default', 'work01'), false);
      assert.equal(db.db.prepare('SELECT COUNT(*) AS cnt FROM songs').get().cnt, 2);
    } finally {
      db.close();
    }
  });
});

describe('Main-process vault path isolation', () => {
  it('routes default to legacy unprefixed vault files and non-default strictly inside profiles/<id>/', () => {
    const dir = makeTempDir('eclipse-prof-vault-');
    const dataDir = path.join(dir, 'data');
    const userDataDir = path.join(dir, 'userData');
    try {
      const def = getProfileVaultPaths({ dataDir, userDataDir }, 'default');
      assert.equal(def.ytmAccountsEnc, path.join(dataDir, 'ytm-accounts.enc'));
      assert.equal(def.ytmMasterKey, path.join(dataDir, '.ytm-master-key.bin'));
      assert.equal(def.ytmTvOAuthEnc, path.join(dataDir, 'ytm-tv-oauth.enc'));
      assert.equal(def.googleOAuthEnc, path.join(dataDir, 'google-oauth.enc'));
      assert.equal(def.ytLogoutFlag, path.join(dataDir, '.yt-logged-out'));
      assert.equal(def.ytProfileCache, path.join(dataDir, 'yt_profile.json'));
      assert.equal(def.externalVaultJson, path.join(userDataDir, 'external-session.vault.json'));
      assert.equal(def.storagePartition, 'persist:eclipse-google');

      const alt = getProfileVaultPaths({ dataDir, userDataDir }, 'alt123');
      assert.equal(alt.ytmAccountsEnc, path.join(dataDir, 'profiles', 'alt123', 'ytm-accounts.enc'));
      assert.equal(alt.ytmTvOAuthEnc, path.join(dataDir, 'profiles', 'alt123', 'ytm-tv-oauth.enc'));
      assert.equal(alt.googleOAuthEnc, path.join(dataDir, 'profiles', 'alt123', 'google-oauth.enc'));
      assert.equal(alt.externalVaultJson, path.join(userDataDir, 'profiles', 'alt123', 'external-session.vault.json'));
      assert.equal(alt.storagePartition, 'persist:eclipse-google-alt123');

      assert.throws(() => resolveContainedProfileDir(dataDir, '../escape'), /Invalid profile ID/);
      assert.throws(() => getProfileVaultPaths({ dataDir, userDataDir }, 'a/b/c'), /Invalid profile ID/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses deleting default and removes only the targeted inactive profile subdir', () => {
    const dir = makeTempDir('eclipse-prof-rm-');
    const dataDir = path.join(dir, 'data');
    const userDataDir = path.join(dir, 'userData');
    try {
      const defFile = path.join(dataDir, 'ytm-accounts.enc');
      const alt1Dir = path.join(dataDir, 'profiles', 'alt111');
      const alt2Dir = path.join(dataDir, 'profiles', 'alt222');
      const alt1UserDir = path.join(userDataDir, 'profiles', 'alt111');
      fs.mkdirSync(alt1Dir, { recursive: true });
      fs.mkdirSync(alt2Dir, { recursive: true });
      fs.mkdirSync(alt1UserDir, { recursive: true });
      fs.writeFileSync(defFile, 'default-secret');
      fs.writeFileSync(path.join(alt1Dir, 'ytm-accounts.enc'), 'alt1-secret');
      fs.writeFileSync(path.join(alt2Dir, 'ytm-accounts.enc'), 'alt2-secret');
      fs.writeFileSync(path.join(alt1UserDir, 'external-session.vault.json'), '{}');

      assert.throws(() => removeProfileVaultDirs({ dataDir, userDataDir }, 'default'), /default profile/);
      assert.throws(() => removeProfileVaultDirs({ dataDir, userDataDir }, '../alt111'), /Invalid profile ID/);

      const res = removeProfileVaultDirs({ dataDir, userDataDir }, 'alt111');
      assert.equal(res.removed.length, 2);
      assert.equal(fs.existsSync(alt1Dir), false);
      assert.equal(fs.existsSync(alt1UserDir), false);
      assert.equal(fs.existsSync(defFile), true);
      assert.equal(fs.existsSync(path.join(alt2Dir, 'ytm-accounts.enc')), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects symlink/junction escapes for both profiles root and profile subdir', () => {
    const dir = makeTempDir('eclipse-prof-link-');
    const dataDir = path.join(dir, 'data');
    const userDataDir = path.join(dir, 'userData');
    const outsideDir = path.join(dir, 'outside');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const sentinel = path.join(outsideDir, 'keep.txt');
      fs.writeFileSync(sentinel, 'do-not-delete');

      // Case 1: profile subdir is a junction/symlink escaping profiles/
      const profilesRoot = path.join(dataDir, 'profiles');
      fs.mkdirSync(profilesRoot, { recursive: true });
      const escProfile = path.join(profilesRoot, 'esc01');
      fs.symlinkSync(outsideDir, escProfile, linkType);
      assert.throws(() => resolveContainedProfileDir(dataDir, 'esc01'), /symlink/i);
      assert.throws(() => removeProfileVaultDirs({ dataDir, userDataDir }, 'esc01'), /symlink/i);
      assert.equal(fs.existsSync(sentinel), true);

      // Case 2: profiles/ root itself is a junction/symlink escaping baseDir
      const escRoot = path.join(userDataDir, 'profiles');
      fs.symlinkSync(outsideDir, escRoot, linkType);
      assert.throws(() => resolveContainedProfileDir(userDataDir, 'alt01'), /symlink/i);
      assert.throws(() => removeProfileVaultDirs({ userDataDir }, 'alt01'), /symlink/i);
      assert.equal(fs.existsSync(sentinel), true);
    } finally {
      try { fs.unlinkSync(path.join(dataDir, 'profiles', 'esc01')); } catch (_) {}
      try { fs.unlinkSync(path.join(userDataDir, 'profiles')); } catch (_) {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Server profile switch & renderer static wiring', () => {
  it('switches server active profile cleanly, clears caches, and rejects invalid IDs', async () => {
    const server = require('../src/server/server');
    const prev = server.getActiveProfileId();
    try {
      server.streamUrlCache.set('k1', { url: 'http://example.invalid', ts: Date.now() });
      server.scStreamMetaByUrl.set('https://example.invalid/s', { id: 'sc1' });
      await assert.rejects(() => server.setActiveProfile('../bad', { init: false }), /Invalid profile ID/);
      const sw = await server.setActiveProfile('prof99', { init: false });
      assert.equal(sw.profileId, 'prof99');
      assert.equal(server.getActiveProfileId(), 'prof99');
      assert.equal(server.streamUrlCache.size, 0);
      assert.equal(server.scStreamMetaByUrl.size, 0);
    } finally {
      await server.setActiveProfile(prev, { init: false });
    }
  });

  it('wires profiles-core before app.js, modals before app.js, NEW badge, and keeps storage-shim dormant', () => {
    const root = path.resolve(__dirname, '..');
    const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
    const coreIdx = html.indexOf('<script src="../shared/profiles-core.js"></script>');
    const appIdx = html.indexOf('<script src="app.js"></script>');
    const uiIdx = html.indexOf('<script src="features/profiles.js"></script>');
    const editModalIdx = html.indexOf('id="profile-editor-modal"');
    const delModalIdx = html.indexOf('id="profile-delete-modal"');

    assert.ok(coreIdx > 0 && coreIdx < appIdx, 'profiles-core.js must load before app.js');
    assert.ok(uiIdx > appIdx, 'features/profiles.js must load after app.js');
    assert.ok(editModalIdx > 0 && editModalIdx < appIdx, 'profile-editor-modal must appear before app.js');
    assert.ok(delModalIdx > 0 && delModalIdx < appIdx, 'profile-delete-modal must appear before app.js');
    assert.ok(html.includes('id="card-profiles"') && html.includes('eclipse-new-badge'), 'Profiles card must include NEW badge');
    assert.ok(!html.includes('initStorageShim'), 'storage-shim.js must remain dormant');
  });
});
