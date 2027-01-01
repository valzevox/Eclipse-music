// src/main/db/library-database.js
// JavaScript (CommonJS) / src/main/db/library-database.js / Node.js (node:sqlite) / Eclipse PC
'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { DEFAULT_ID, assertValidId } = require('../../shared/profiles-core');

const SCHEMA_VERSION = '2';

class LibraryDatabase {
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }
    this.db = new DatabaseSync(this.dbPath);
    this._initPragmas();
    this._initSchema();
    this._migrateToV2IfNeeded();
    this._prepareStatements();
  }

  _initPragmas() {
    try {
      this.db.exec('PRAGMA foreign_keys = ON;');
      if (this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
      }
    } catch (e) {
      console.warn('[LibraryDatabase] Pragma init warning:', e.message);
    }
  }

  _normalizeProfileId(profileId) {
    if (profileId === undefined || profileId === null || profileId === '') {
      return DEFAULT_ID;
    }
    return assertValidId(String(profileId));
  }

  _getTableColumns(tableName) {
    const allowed = new Set(['albums', 'playlists', 'playlist_songs', 'favorites', 'playback_history']);
    if (!allowed.has(tableName)) return [];
    const rows = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    return rows.map((r) => r.name);
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS songs (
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

      CREATE TABLE IF NOT EXISTS albums (
        id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        entity_type TEXT NOT NULL DEFAULT 'Album',
        profile_id TEXT NOT NULL DEFAULT 'default',
        title TEXT NOT NULL,
        artist TEXT,
        cover TEXT,
        year TEXT,
        platform TEXT DEFAULT 'ytmusic',
        track_count INTEGER DEFAULT 0,
        duration INTEGER DEFAULT 0,
        fetch_meta TEXT,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (id, account_id, entity_type, profile_id)
      );

      CREATE TABLE IF NOT EXISTS playlists (
        id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        profile_id TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        cover TEXT,
        yt_id TEXT,
        is_favorite_collection INTEGER DEFAULT 0,
        added_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (id, profile_id)
      );

      CREATE TABLE IF NOT EXISTS playlist_songs (
        playlist_id TEXT NOT NULL,
        profile_id TEXT NOT NULL DEFAULT 'default',
        song_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (playlist_id, profile_id, position),
        FOREIGN KEY (playlist_id, profile_id) REFERENCES playlists(id, profile_id) ON DELETE CASCADE,
        FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS favorites (
        account_id TEXT NOT NULL DEFAULT 'default',
        song_id TEXT NOT NULL,
        profile_id TEXT NOT NULL DEFAULT 'default',
        position INTEGER NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, song_id, profile_id),
        FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS playback_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id TEXT NOT NULL DEFAULT 'default',
        song_id TEXT NOT NULL,
        played_at INTEGER NOT NULL,
        context_source TEXT,
        FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS library_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  _ensureV2Indexes() {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_albums_account ON albums(account_id);
      CREATE INDEX IF NOT EXISTS idx_albums_profile_account ON albums(profile_id, account_id);
      CREATE INDEX IF NOT EXISTS idx_playlists_account ON playlists(account_id);
      CREATE INDEX IF NOT EXISTS idx_playlists_profile_account ON playlists(profile_id, account_id);
      CREATE INDEX IF NOT EXISTS idx_playlist_songs_lookup ON playlist_songs(playlist_id, profile_id, song_id);
      CREATE INDEX IF NOT EXISTS idx_favorites_account ON favorites(account_id, position);
      CREATE INDEX IF NOT EXISTS idx_favorites_profile_account ON favorites(profile_id, account_id, position);
      CREATE INDEX IF NOT EXISTS idx_history_played ON playback_history(played_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_history_profile_played ON playback_history(profile_id, played_at DESC, id DESC);
    `);
  }

  _migrateToV2IfNeeded() {
    const versionRow = this.db.prepare('SELECT value FROM library_metadata WHERE key = ?').get('schema_version');
    const needsAlbums = !this._getTableColumns('albums').includes('profile_id');
    const needsPlaylists = !this._getTableColumns('playlists').includes('profile_id');
    const needsPlaylistSongs = !this._getTableColumns('playlist_songs').includes('profile_id');
    const needsFavorites = !this._getTableColumns('favorites').includes('profile_id');
    const needsHistory = !this._getTableColumns('playback_history').includes('profile_id');
    const needsVersionBump = !versionRow || versionRow.value !== SCHEMA_VERSION;

    if (!needsAlbums && !needsPlaylists && !needsPlaylistSongs && !needsFavorites && !needsHistory) {
      this._ensureV2Indexes();
      if (needsVersionBump) {
        this.db.prepare(`
          INSERT INTO library_metadata (key, value, updated_at)
          VALUES ('schema_version', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(SCHEMA_VERSION, Date.now());
      }
      return;
    }

    // Foreign keys must be disabled outside the transaction before swapping referenced tables.
    this.db.exec('PRAGMA foreign_keys = OFF;');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (needsAlbums) {
        this.db.exec(`
          CREATE TABLE albums_v2 (
            id TEXT NOT NULL,
            account_id TEXT NOT NULL DEFAULT 'default',
            entity_type TEXT NOT NULL DEFAULT 'Album',
            profile_id TEXT NOT NULL DEFAULT 'default',
            title TEXT NOT NULL,
            artist TEXT,
            cover TEXT,
            year TEXT,
            platform TEXT DEFAULT 'ytmusic',
            track_count INTEGER DEFAULT 0,
            duration INTEGER DEFAULT 0,
            fetch_meta TEXT,
            added_at INTEGER NOT NULL,
            PRIMARY KEY (id, account_id, entity_type, profile_id)
          );
          INSERT OR REPLACE INTO albums_v2 (
            id, account_id, entity_type, profile_id, title, artist, cover, year, platform, track_count, duration, fetch_meta, added_at
          )
          SELECT
            id, account_id, entity_type, 'default', title, artist, cover, year, platform, track_count, duration, fetch_meta, added_at
          FROM albums;
          DROP TABLE albums;
          ALTER TABLE albums_v2 RENAME TO albums;
        `);
      }

      if (needsPlaylists) {
        this.db.exec(`
          CREATE TABLE playlists_v2 (
            id TEXT NOT NULL,
            account_id TEXT NOT NULL DEFAULT 'default',
            profile_id TEXT NOT NULL DEFAULT 'default',
            name TEXT NOT NULL,
            cover TEXT,
            yt_id TEXT,
            is_favorite_collection INTEGER DEFAULT 0,
            added_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (id, profile_id)
          );
          INSERT OR REPLACE INTO playlists_v2 (
            id, account_id, profile_id, name, cover, yt_id, is_favorite_collection, added_at, updated_at
          )
          SELECT
            id, account_id, 'default', name, cover, yt_id, is_favorite_collection, added_at, updated_at
          FROM playlists;
          DROP TABLE playlists;
          ALTER TABLE playlists_v2 RENAME TO playlists;
        `);
      }

      if (needsPlaylistSongs) {
        this.db.exec(`
          CREATE TABLE playlist_songs_v2 (
            playlist_id TEXT NOT NULL,
            profile_id TEXT NOT NULL DEFAULT 'default',
            song_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            added_at INTEGER NOT NULL,
            PRIMARY KEY (playlist_id, profile_id, position),
            FOREIGN KEY (playlist_id, profile_id) REFERENCES playlists(id, profile_id) ON DELETE CASCADE,
            FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
          );
          INSERT OR REPLACE INTO playlist_songs_v2 (
            playlist_id, profile_id, song_id, position, added_at
          )
          SELECT
            playlist_id, 'default', song_id, position, added_at
          FROM playlist_songs;
          DROP TABLE playlist_songs;
          ALTER TABLE playlist_songs_v2 RENAME TO playlist_songs;
        `);
      }

      if (needsFavorites) {
        this.db.exec(`
          CREATE TABLE favorites_v2 (
            account_id TEXT NOT NULL DEFAULT 'default',
            song_id TEXT NOT NULL,
            profile_id TEXT NOT NULL DEFAULT 'default',
            position INTEGER NOT NULL,
            added_at INTEGER NOT NULL,
            PRIMARY KEY (account_id, song_id, profile_id),
            FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
          );
          INSERT OR REPLACE INTO favorites_v2 (
            account_id, song_id, profile_id, position, added_at
          )
          SELECT
            account_id, song_id, 'default', position, added_at
          FROM favorites;
          DROP TABLE favorites;
          ALTER TABLE favorites_v2 RENAME TO favorites;
        `);
      }

      if (needsHistory) {
        this.db.exec(`
          CREATE TABLE playback_history_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            profile_id TEXT NOT NULL DEFAULT 'default',
            song_id TEXT NOT NULL,
            played_at INTEGER NOT NULL,
            context_source TEXT,
            FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
          );
          INSERT INTO playback_history_v2 (
            id, profile_id, song_id, played_at, context_source
          )
          SELECT
            id, 'default', song_id, played_at, context_source
          FROM playback_history;
          DROP TABLE playback_history;
          ALTER TABLE playback_history_v2 RENAME TO playback_history;
        `);
      }

      this._ensureV2Indexes();

      this.db.prepare(`
        INSERT INTO library_metadata (key, value, updated_at)
        VALUES ('schema_version', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(SCHEMA_VERSION, Date.now());

      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  _prepareStatements() {
    this.stmtUpsertSong = this.db.prepare(`
      INSERT INTO songs (id, title, artist, duration, cover, platform, album_id, album_title, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        artist = excluded.artist,
        duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE songs.duration END,
        cover = CASE WHEN excluded.cover IS NOT NULL AND excluded.cover != '' THEN excluded.cover ELSE songs.cover END,
        platform = excluded.platform,
        album_id = CASE WHEN excluded.album_id IS NOT NULL THEN excluded.album_id ELSE songs.album_id END,
        album_title = CASE WHEN excluded.album_title IS NOT NULL THEN excluded.album_title ELSE songs.album_title END,
        raw_json = excluded.raw_json,
        updated_at = excluded.updated_at
    `);

    this.stmtUpsertAlbum = this.db.prepare(`
      INSERT INTO albums (id, account_id, entity_type, profile_id, title, artist, cover, year, platform, track_count, duration, fetch_meta, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id, account_id, entity_type, profile_id) DO UPDATE SET
        title = excluded.title,
        artist = excluded.artist,
        cover = excluded.cover,
        year = excluded.year,
        platform = excluded.platform,
        track_count = excluded.track_count,
        duration = excluded.duration,
        fetch_meta = excluded.fetch_meta,
        added_at = excluded.added_at
    `);

    this.stmtDeleteAlbum = this.db.prepare(`
      DELETE FROM albums WHERE id = ? AND account_id = ? AND entity_type = ? AND profile_id = ?
    `);

    this.stmtGetAlbums = this.db.prepare(`
      SELECT * FROM albums WHERE account_id = ? AND profile_id = ? ORDER BY added_at DESC
    `);

    this.stmtGetAllAlbums = this.db.prepare(`
      SELECT * FROM albums WHERE profile_id = ? ORDER BY added_at DESC
    `);

    this.stmtGetAccountAlbumKeys = this.db.prepare(`
      SELECT id, entity_type FROM albums WHERE account_id = ? AND profile_id = ?
    `);

    this.stmtGetMetadata = this.db.prepare(`
      SELECT value FROM library_metadata WHERE key = ?
    `);

    this.stmtUpsertMetadata = this.db.prepare(`
      INSERT INTO library_metadata (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);

    this.stmtUpsertPlaylist = this.db.prepare(`
      INSERT INTO playlists (id, account_id, profile_id, name, cover, yt_id, is_favorite_collection, added_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id, profile_id) DO UPDATE SET
        name = excluded.name,
        cover = excluded.cover,
        yt_id = excluded.yt_id,
        is_favorite_collection = excluded.is_favorite_collection,
        updated_at = excluded.updated_at
    `);

    this.stmtDeletePlaylist = this.db.prepare(`
      DELETE FROM playlists WHERE id = ? AND profile_id = ?
    `);

    this.stmtGetPlaylists = this.db.prepare(`
      SELECT * FROM playlists WHERE account_id = ? AND profile_id = ? ORDER BY updated_at DESC
    `);

    this.stmtGetAllPlaylists = this.db.prepare(`
      SELECT * FROM playlists WHERE profile_id = ? ORDER BY updated_at DESC
    `);

    this.stmtClearPlaylistSongs = this.db.prepare(`
      DELETE FROM playlist_songs WHERE playlist_id = ? AND profile_id = ?
    `);

    this.stmtInsertPlaylistSong = this.db.prepare(`
      INSERT INTO playlist_songs (playlist_id, profile_id, song_id, position, added_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(playlist_id, profile_id, position) DO UPDATE SET
        song_id = excluded.song_id,
        added_at = excluded.added_at
    `);

    this.stmtGetPlaylistTracks = this.db.prepare(`
      SELECT s.id, s.title, s.artist, s.duration, s.cover, s.platform, s.album_id, s.album_title, s.raw_json, ps.added_at, ps.position
      FROM playlist_songs ps
      JOIN songs s ON ps.song_id = s.id
      WHERE ps.playlist_id = ? AND ps.profile_id = ?
      ORDER BY ps.position ASC
    `);

    this.stmtUpsertFavorite = this.db.prepare(`
      INSERT INTO favorites (account_id, song_id, profile_id, position, added_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(account_id, song_id, profile_id) DO UPDATE SET
        position = excluded.position,
        added_at = excluded.added_at
    `);

    this.stmtDeleteFavorite = this.db.prepare(`
      DELETE FROM favorites WHERE account_id = ? AND song_id = ? AND profile_id = ?
    `);

    this.stmtGetFavorites = this.db.prepare(`
      SELECT s.id, s.title, s.artist, s.duration, s.cover, s.platform, s.album_id, s.album_title, s.raw_json, f.added_at, f.position
      FROM favorites f
      JOIN songs s ON f.song_id = s.id
      WHERE f.account_id = ? AND f.profile_id = ?
      ORDER BY f.position ASC
    `);

    this.stmtInsertHistory = this.db.prepare(`
      INSERT INTO playback_history (profile_id, song_id, played_at, context_source)
      VALUES (?, ?, ?, ?)
    `);

    this.stmtGetHistory = this.db.prepare(`
      SELECT s.id, s.title, s.artist, s.duration, s.cover, s.platform, s.album_id, s.album_title, s.raw_json, h.played_at, h.context_source
      FROM playback_history h
      JOIN songs s ON h.song_id = s.id
      WHERE h.profile_id = ?
      ORDER BY h.played_at DESC, h.id DESC
      LIMIT ?
    `);
  }

  _sanitizeTrack(track) {
    if (!track || typeof track !== 'object') return null;
    const id = String(track.id || track.videoId || '').trim();
    if (!id) return null;

    const title = String(track.title || 'Unknown Title').trim();
    const artist = String(track.artist || track.author || '').trim();
    const duration = typeof track.duration === 'number' ? track.duration : parseInt(track.duration || 0, 10) || 0;
    const cover = String(track.thumbnail || track.cover || '').trim();
    const platform = String(track.platform || 'ytmusic').trim();
    const album_id = track.album_id || track.albumId || null;
    const album_title = track.album_title || track.albumTitle || track.album || null;

    let raw_json = null;
    try {
      raw_json = JSON.stringify(track);
    } catch (_) {}

    return {
      id,
      title,
      artist,
      duration,
      cover,
      platform,
      album_id: album_id ? String(album_id) : null,
      album_title: album_title ? String(album_title) : null,
      raw_json,
      updated_at: Date.now()
    };
  }

  upsertSong(track) {
    const s = this._sanitizeTrack(track);
    if (!s) return false;
    this.stmtUpsertSong.run(
      s.id,
      s.title,
      s.artist,
      s.duration,
      s.cover,
      s.platform,
      s.album_id,
      s.album_title,
      s.raw_json,
      s.updated_at
    );
    return true;
  }

  // --- ALBUMS ---
  getSavedAlbums(accountId = null, profileId = DEFAULT_ID) {
    const pid = this._normalizeProfileId(profileId);
    const rows = accountId ? this.stmtGetAlbums.all(String(accountId), pid) : this.stmtGetAllAlbums.all(pid);
    return rows.map((r) => {
      let meta = null;
      if (r.fetch_meta) {
        try { meta = JSON.parse(r.fetch_meta); } catch (_) {}
      }
      return {
        id: r.id,
        accountId: r.account_id,
        profileId: r.profile_id,
        entityType: r.entity_type,
        title: r.title,
        artist: r.artist || '',
        cover: r.cover || '',
        year: r.year || '',
        platform: r.platform || 'ytmusic',
        trackCount: r.track_count || 0,
        duration: r.duration || 0,
        fetchMeta: meta,
        addedAt: r.added_at
      };
    });
  }

  setSavedAlbums(albums, accountId = 'default', profileId = DEFAULT_ID) {
    if (!Array.isArray(albums)) return false;
    const pid = this._normalizeProfileId(profileId);
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const a of albums) {
        if (!a || !a.id) continue;
        const id = String(a.id);
        const accId = String(a.accountId || accountId || 'default');
        const entityType = String(a.entityType || 'Album');
        const title = String(a.title || 'Untitled');
        const artist = String(a.artist || '');
        const cover = String(a.cover || a.thumbnail || '');
        const year = String(a.year || '');
        const platform = String(a.platform || 'ytmusic');
        const trackCount = typeof a.trackCount === 'number' ? a.trackCount : (Array.isArray(a.tracks) ? a.tracks.length : 0);
        const duration = typeof a.duration === 'number' ? a.duration : 0;
        const fetchMeta = a.fetchMeta ? JSON.stringify(a.fetchMeta) : (a.fetch_meta ? JSON.stringify(a.fetch_meta) : null);
        const addedAt = typeof a.addedAt === 'number' ? a.addedAt : (typeof a.added_at === 'number' ? a.added_at : now);

        this.stmtUpsertAlbum.run(
          id,
          accId,
          entityType,
          pid,
          title,
          artist,
          cover,
          year,
          platform,
          trackCount,
          duration,
          fetchMeta,
          addedAt
        );
      }
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  deleteAlbum(id, accountId = 'default', entityType = 'Album', profileId = DEFAULT_ID) {
    const pid = this._normalizeProfileId(profileId);
    this.stmtDeleteAlbum.run(String(id), String(accountId), String(entityType), pid);
    return true;
  }

  replaceSavedAlbums(accountId = 'default', albums = [], profileId = DEFAULT_ID) {
    if (!Array.isArray(albums)) return false;
    const pid = this._normalizeProfileId(profileId);
    const now = Date.now();
    const targetAccountId = String(accountId || 'default');
    const keepKeys = new Set();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const a of albums) {
        if (!a || !a.id) continue;
        const id = String(a.id);
        const accId = String(a.accountId || targetAccountId);
        const entityType = String(a.entityType || 'Album');
        if (accId === targetAccountId) {
          keepKeys.add(`${id}::${entityType}`);
        }
        const title = String(a.title || 'Untitled');
        const artist = String(a.artist || '');
        const cover = String(a.cover || a.thumbnail || '');
        const year = String(a.year || '');
        const platform = String(a.platform || 'ytmusic');
        const trackCount = typeof a.trackCount === 'number' ? a.trackCount : (Array.isArray(a.tracks) ? a.tracks.length : 0);
        const duration = typeof a.duration === 'number' ? a.duration : 0;
        const fetchMeta = a.fetchMeta ? JSON.stringify(a.fetchMeta) : (a.fetch_meta ? JSON.stringify(a.fetch_meta) : null);
        const addedAt = typeof a.addedAt === 'number' ? a.addedAt : (typeof a.added_at === 'number' ? a.added_at : now);

        this.stmtUpsertAlbum.run(
          id,
          accId,
          entityType,
          pid,
          title,
          artist,
          cover,
          year,
          platform,
          trackCount,
          duration,
          fetchMeta,
          addedAt
        );
      }
      const existingRows = this.stmtGetAccountAlbumKeys.all(targetAccountId, pid);
      for (const row of existingRows) {
        if (!keepKeys.has(`${row.id}::${row.entity_type}`)) {
          this.stmtDeleteAlbum.run(row.id, targetAccountId, row.entity_type, pid);
        }
      }
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  replaceAllSavedAlbums(albums = [], profileId = DEFAULT_ID) {
    if (!Array.isArray(albums)) return false;
    const pid = this._normalizeProfileId(profileId);
    const now = Date.now();
    const keepKeys = new Set();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const a of albums) {
        if (!a || !a.id) continue;
        const id = String(a.id);
        const accId = String(a.accountId || 'default');
        const entityType = String(a.entityType || 'Album');
        keepKeys.add(`${id}::${accId}::${entityType}`);
        const title = String(a.title || 'Untitled');
        const artist = String(a.artist || '');
        const cover = String(a.cover || a.thumbnail || '');
        const year = String(a.year || '');
        const platform = String(a.platform || 'ytmusic');
        const trackCount = typeof a.trackCount === 'number' ? a.trackCount : (Array.isArray(a.tracks) ? a.tracks.length : 0);
        const duration = typeof a.duration === 'number' ? a.duration : 0;
        const fetchMeta = a.fetchMeta ? JSON.stringify(a.fetchMeta) : (a.fetch_meta ? JSON.stringify(a.fetch_meta) : null);
        const addedAt = typeof a.addedAt === 'number' ? a.addedAt : (typeof a.added_at === 'number' ? a.added_at : now);

        this.stmtUpsertAlbum.run(
          id,
          accId,
          entityType,
          pid,
          title,
          artist,
          cover,
          year,
          platform,
          trackCount,
          duration,
          fetchMeta,
          addedAt
        );
      }
      const existingRows = this.db.prepare('SELECT id, account_id, entity_type FROM albums WHERE profile_id = ?').all(pid);
      for (const row of existingRows) {
        if (!keepKeys.has(`${row.id}::${row.account_id}::${row.entity_type}`)) {
          this.stmtDeleteAlbum.run(row.id, row.account_id, row.entity_type, pid);
        }
      }
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // --- PLAYLISTS ---
  getPlaylists(accountId = null, profileId = DEFAULT_ID) {
    const pid = this._normalizeProfileId(profileId);
    const rows = accountId ? this.stmtGetPlaylists.all(String(accountId), pid) : this.stmtGetAllPlaylists.all(pid);
    return rows.map((pl) => {
      const trackRows = this.stmtGetPlaylistTracks.all(pl.id, pid);
      const tracks = trackRows.map((tr) => {
        let parsed = null;
        if (tr.raw_json) {
          try { parsed = JSON.parse(tr.raw_json); } catch (_) {}
        }
        return {
          id: tr.id,
          title: tr.title,
          artist: tr.artist || '',
          duration: tr.duration || 0,
          thumbnail: tr.cover || '',
          platform: tr.platform || 'ytmusic',
          addedAt: tr.added_at,
          ...(parsed || {})
        };
      });

      return {
        id: pl.id,
        accountId: pl.account_id,
        profileId: pl.profile_id,
        name: pl.name,
        cover: pl.cover || '',
        ytId: pl.yt_id || null,
        isFavoriteCollection: !!pl.is_favorite_collection,
        addedAt: pl.added_at,
        updatedAt: pl.updated_at,
        tracks
      };
    });
  }

  setPlaylists(playlists, accountId = 'default', profileId = DEFAULT_ID) {
    if (!Array.isArray(playlists)) return false;
    const pid = this._normalizeProfileId(profileId);
    const now = Date.now();
    const targetAccountId = String(accountId || 'default');
    const keepIds = new Set();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const pl of playlists) {
        if (!pl || !pl.id) continue;
        const id = String(pl.id);
        keepIds.add(id);
        const accId = String(pl.accountId || accountId || 'default');
        const name = String(pl.name || 'Untitled Playlist');
        const cover = String(pl.cover || pl.thumbnail || '');
        const ytId = pl.ytId ? String(pl.ytId) : (pl.yt_id ? String(pl.yt_id) : null);
        const isFav = pl.isFavoriteCollection ? 1 : 0;
        const addedAt = typeof pl.addedAt === 'number' ? pl.addedAt : now;
        const updatedAt = typeof pl.updatedAt === 'number' ? pl.updatedAt : now;

        this.stmtUpsertPlaylist.run(id, accId, pid, name, cover, ytId, isFav, addedAt, updatedAt);

        if (Array.isArray(pl.tracks)) {
          this.stmtClearPlaylistSongs.run(id, pid);
          let pos = 0;
          for (const track of pl.tracks) {
            const s = this._sanitizeTrack(track);
            if (!s) continue;
            this.stmtUpsertSong.run(
              s.id,
              s.title,
              s.artist,
              s.duration,
              s.cover,
              s.platform,
              s.album_id,
              s.album_title,
              s.raw_json,
              s.updated_at
            );
            const trackAddedAt = typeof track.addedAt === 'number' ? track.addedAt : now;
            this.stmtInsertPlaylistSong.run(id, pid, s.id, pos++, trackAddedAt);
          }
        }
      }
      const existingRows = this.db.prepare('SELECT id FROM playlists WHERE account_id = ? AND profile_id = ?').all(targetAccountId, pid);
      for (const row of existingRows) {
        if (!keepIds.has(row.id)) {
          this.stmtClearPlaylistSongs.run(row.id, pid);
          this.stmtDeletePlaylist.run(row.id, pid);
        }
      }
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  deletePlaylist(id, profileId = DEFAULT_ID) {
    const pid = this._normalizeProfileId(profileId);
    this.stmtClearPlaylistSongs.run(String(id), pid);
    this.stmtDeletePlaylist.run(String(id), pid);
    return true;
  }

  replacePlaylists(accountId = 'default', playlists = [], profileId = DEFAULT_ID) {
    return this.setPlaylists(playlists, accountId, profileId);
  }

  replaceAllPlaylists(playlists = [], profileId = DEFAULT_ID) {
    if (!Array.isArray(playlists)) return false;
    const pid = this._normalizeProfileId(profileId);
    const now = Date.now();
    const keepIds = new Set();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const pl of playlists) {
        if (!pl || !pl.id) continue;
        const id = String(pl.id);
        keepIds.add(id);
        const accId = String(pl.accountId || 'default');
        const name = String(pl.name || 'Untitled Playlist');
        const cover = String(pl.cover || pl.thumbnail || '');
        const ytId = pl.ytId ? String(pl.ytId) : (pl.yt_id ? String(pl.yt_id) : null);
        const isFav = pl.isFavoriteCollection ? 1 : 0;
        const addedAt = typeof pl.addedAt === 'number' ? pl.addedAt : now;
        const updatedAt = typeof pl.updatedAt === 'number' ? pl.updatedAt : now;

        this.stmtUpsertPlaylist.run(id, accId, pid, name, cover, ytId, isFav, addedAt, updatedAt);

        if (Array.isArray(pl.tracks)) {
          this.stmtClearPlaylistSongs.run(id, pid);
          let pos = 0;
          for (const track of pl.tracks) {
            const s = this._sanitizeTrack(track);
            if (!s) continue;
            this.stmtUpsertSong.run(
              s.id,
              s.title,
              s.artist,
              s.duration,
              s.cover,
              s.platform,
              s.album_id,
              s.album_title,
              s.raw_json,
              s.updated_at
            );
            const trackAddedAt = typeof track.addedAt === 'number' ? track.addedAt : now;
            this.stmtInsertPlaylistSong.run(id, pid, s.id, pos++, trackAddedAt);
          }
        }
      }
      const existingRows = this.db.prepare('SELECT id FROM playlists WHERE profile_id = ?').all(pid);
      for (const row of existingRows) {
        if (!keepIds.has(row.id)) {
          this.stmtClearPlaylistSongs.run(row.id, pid);
          this.stmtDeletePlaylist.run(row.id, pid);
        }
      }
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // --- FAVORITES ---
  getFavorites(accountId = 'default', profileId = DEFAULT_ID) {
    const pid = this._normalizeProfileId(profileId);
    const rows = this.stmtGetFavorites.all(String(accountId || 'default'), pid);
    return rows.map((r) => {
      let parsed = null;
      if (r.raw_json) {
        try { parsed = JSON.parse(r.raw_json); } catch (_) {}
      }
      return {
        id: r.id,
        title: r.title,
        artist: r.artist || '',
        duration: r.duration || 0,
        thumbnail: r.cover || '',
        platform: r.platform || 'ytmusic',
        addedAt: r.added_at,
        ...(parsed || {})
      };
    });
  }

  setFavorites(tracks, accountId = 'default', profileId = DEFAULT_ID) {
    if (!Array.isArray(tracks)) return false;
    const pid = this._normalizeProfileId(profileId);
    const now = Date.now();
    const accId = String(accountId || 'default');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM favorites WHERE account_id = ? AND profile_id = ?').run(accId, pid);
      let pos = 0;
      for (const track of tracks) {
        const s = this._sanitizeTrack(track);
        if (!s) continue;
        this.stmtUpsertSong.run(
          s.id,
          s.title,
          s.artist,
          s.duration,
          s.cover,
          s.platform,
          s.album_id,
          s.album_title,
          s.raw_json,
          s.updated_at
        );
        const trackAddedAt = typeof track.addedAt === 'number' ? track.addedAt : now;
        this.stmtUpsertFavorite.run(accId, s.id, pid, pos++, trackAddedAt);
      }
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  addFavorite(track, accountId = 'default', profileId = DEFAULT_ID) {
    const s = this._sanitizeTrack(track);
    if (!s) return false;
    const pid = this._normalizeProfileId(profileId);
    const accId = String(accountId || 'default');
    const now = Date.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtUpsertSong.run(
        s.id,
        s.title,
        s.artist,
        s.duration,
        s.cover,
        s.platform,
        s.album_id,
        s.album_title,
        s.raw_json,
        s.updated_at
      );
      const countRow = this.db.prepare('SELECT COUNT(*) as count FROM favorites WHERE account_id = ? AND profile_id = ?').get(accId, pid);
      const pos = (countRow && countRow.count) ? countRow.count : 0;
      this.stmtUpsertFavorite.run(accId, s.id, pid, pos, now);
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  removeFavorite(trackId, accountId = 'default', profileId = DEFAULT_ID) {
    const id = String(trackId || '').trim();
    if (!id) return false;
    const pid = this._normalizeProfileId(profileId);
    const accId = String(accountId || 'default');
    this.stmtDeleteFavorite.run(accId, id, pid);
    return true;
  }

  // --- HISTORY ---
  getHistory(limit = 100, profileId = DEFAULT_ID) {
    const pid = this._normalizeProfileId(profileId);
    const rows = this.stmtGetHistory.all(pid, Math.max(1, parseInt(limit, 10) || 50));
    return rows.map((r) => {
      let parsed = null;
      if (r.raw_json) {
        try { parsed = JSON.parse(r.raw_json); } catch (_) {}
      }
      return {
        id: r.id,
        title: r.title,
        artist: r.artist || '',
        duration: r.duration || 0,
        thumbnail: r.cover || '',
        platform: r.platform || 'ytmusic',
        playedAt: r.played_at,
        contextSource: r.context_source || null,
        ...(parsed || {})
      };
    });
  }

  recordHistory(track, source = null, profileId = DEFAULT_ID) {
    const s = this._sanitizeTrack(track);
    if (!s) return false;
    const pid = this._normalizeProfileId(profileId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtUpsertSong.run(
        s.id,
        s.title,
        s.artist,
        s.duration,
        s.cover,
        s.platform,
        s.album_id,
        s.album_title,
        s.raw_json,
        s.updated_at
      );
      this.stmtInsertHistory.run(pid, s.id, Date.now(), source ? String(source) : null);
      this.db.exec('COMMIT');
      return true;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // --- METADATA & MIGRATION MARKER ---
  _scopedMetadataKey(key, profileId = null) {
    const k = String(key);
    if (profileId === null || profileId === undefined || profileId === '' || profileId === DEFAULT_ID) {
      return k;
    }
    const pid = assertValidId(String(profileId));
    return `p:${pid}:${k}`;
  }

  getMetadata(key, profileId = null) {
    const row = this.stmtGetMetadata.get(this._scopedMetadataKey(key, profileId));
    return row ? row.value : null;
  }

  setMetadata(key, value, profileId = null) {
    this.stmtUpsertMetadata.run(this._scopedMetadataKey(key, profileId), String(value), Date.now());
    return true;
  }

  hasLegacyMigration(accountId = 'default', profileId = DEFAULT_ID) {
    const accId = String(accountId || 'default');
    const pid = this._normalizeProfileId(profileId);
    return this.getMetadata(`legacy_migrated:${accId}`, pid) === '1';
  }

  markLegacyMigrated(accountId = 'default', profileId = DEFAULT_ID) {
    const accId = String(accountId || 'default');
    const pid = this._normalizeProfileId(profileId);
    return this.setMetadata(`legacy_migrated:${accId}`, '1', pid);
  }

  // --- PROFILE DELETION ---
  // Strictly validates profileId, refuses deleting 'default', and deletes ONLY rows belonging to that profile.
  // Never removes shared songs catalog entries or any other profile's records.
  deleteProfileData(profileId) {
    if (typeof profileId !== 'string' || !profileId.trim()) {
      const err = new Error('Profile ID is required');
      err.code = 'INVALID_PROFILE_ID';
      throw err;
    }
    const pid = assertValidId(profileId.trim());
    if (pid === DEFAULT_ID) {
      const err = new Error('Cannot delete the default profile');
      err.code = 'PROTECTED_PROFILE';
      throw err;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const albumsRes = this.db.prepare('DELETE FROM albums WHERE profile_id = ?').run(pid);
      const playlistSongsRes = this.db.prepare('DELETE FROM playlist_songs WHERE profile_id = ?').run(pid);
      const playlistsRes = this.db.prepare('DELETE FROM playlists WHERE profile_id = ?').run(pid);
      const favoritesRes = this.db.prepare('DELETE FROM favorites WHERE profile_id = ?').run(pid);
      const historyRes = this.db.prepare('DELETE FROM playback_history WHERE profile_id = ?').run(pid);
      const metaRes = this.db.prepare('DELETE FROM library_metadata WHERE key LIKE ?').run(`p:${pid}:%`);
      this.db.exec('COMMIT');
      return {
        success: true,
        profileId: pid,
        deleted: {
          albums: Number(albumsRes.changes || 0),
          playlistSongs: Number(playlistSongsRes.changes || 0),
          playlists: Number(playlistsRes.changes || 0),
          favorites: Number(favoritesRes.changes || 0),
          history: Number(historyRes.changes || 0),
          metadata: Number(metaRes.changes || 0)
        }
      };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // --- COMPREHENSIVE LOAD ALL ---
  loadAllLibrary(accountId = 'default', profileId = DEFAULT_ID) {
    const pid = this._normalizeProfileId(profileId);
    return {
      albums: this.getSavedAlbums(null, pid),
      playlists: this.getPlaylists(null, pid),
      favorites: this.getFavorites(accountId, pid),
      history: this.getHistory(100, pid),
      migrated: this.hasLegacyMigration(accountId, pid)
    };
  }

  // --- MIGRATION FROM LEGACY PAYLOAD ---
  migrateFromLegacy(payload, accountId = 'default', profileId = DEFAULT_ID) {
    if (!payload || typeof payload !== 'object') return { success: false, error: 'Invalid payload' };
    const pid = this._normalizeProfileId(profileId);
    let importedAlbums = 0;
    let importedPlaylists = 0;
    let importedFavorites = 0;
    let importedHistory = 0;

    if (Array.isArray(payload.albums) && payload.albums.length > 0) {
      this.setSavedAlbums(payload.albums, accountId, pid);
      importedAlbums = payload.albums.length;
    }
    if (Array.isArray(payload.playlists) && payload.playlists.length > 0) {
      this.setPlaylists(payload.playlists, accountId, pid);
      importedPlaylists = payload.playlists.length;
    }
    if (Array.isArray(payload.favorites) && payload.favorites.length > 0) {
      this.setFavorites(payload.favorites, accountId, pid);
      importedFavorites = payload.favorites.length;
    }
    if (Array.isArray(payload.history) && payload.history.length > 0) {
      for (const t of payload.history) {
        if (t && t.id) {
          this.recordHistory(t, 'legacy_import', pid);
          importedHistory++;
        }
      }
    }

    this.markLegacyMigrated(accountId, pid);

    return {
      success: true,
      profileId: pid,
      importedAlbums,
      importedPlaylists,
      importedFavorites,
      importedHistory
    };
  }

  close() {
    try {
      this.db.close();
    } catch (_) {}
  }
}

module.exports = { LibraryDatabase, SCHEMA_VERSION };
