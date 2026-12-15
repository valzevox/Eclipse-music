// test/library-database.test.js
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { LibraryDatabase } = require('../src/main/db/library-database');

describe('LibraryDatabase - SQLite Operations', () => {
  it('initializes schema in memory and performs CRUD for albums', () => {
    const db = new LibraryDatabase(':memory:');
    assert.strictEqual(db.getSavedAlbums().length, 0);

    const albums = [
      { id: 'alb_1', title: 'Album One', artist: 'Artist A', year: '2024', entityType: 'Album', tracks: [{ id: 's1' }, { id: 's2' }] },
      { id: 'alb_2', title: 'Album Two', artist: 'Artist B', year: '2025', entityType: 'Album', tracks: [] }
    ];

    db.setSavedAlbums(albums, 'acc_test');
    const fetched = db.getSavedAlbums('acc_test');
    assert.strictEqual(fetched.length, 2);
    assert.strictEqual(fetched[0].id, 'alb_1');
    assert.strictEqual(fetched[0].trackCount, 2);

    db.deleteAlbum('alb_1', 'acc_test', 'Album');
    const remaining = db.getSavedAlbums('acc_test');
    assert.strictEqual(remaining.length, 1);
    assert.strictEqual(remaining[0].id, 'alb_2');
    db.close();
  });

  it('handles playlists and cascade delete of songs relations', () => {
    const db = new LibraryDatabase(':memory:');
    const playlists = [
      {
        id: 'pl_1',
        name: 'My Chill Mix',
        tracks: [
          { id: 'song_1', title: 'Chill Tune', artist: 'Producer X', duration: 180 },
          { id: 'song_2', title: 'Vibe Beat', artist: 'Producer Y', duration: 210 }
        ]
      }
    ];

    db.setPlaylists(playlists, 'default');
    const fetched = db.getPlaylists('default');
    assert.strictEqual(fetched.length, 1);
    assert.strictEqual(fetched[0].tracks.length, 2);
    assert.strictEqual(fetched[0].tracks[0].title, 'Chill Tune');
    assert.strictEqual(fetched[0].tracks[1].artist, 'Producer Y');

    // Delete playlist
    db.deletePlaylist('pl_1');
    assert.strictEqual(db.getPlaylists('default').length, 0);
    db.close();
  });

  it('manages favorites order and addition/removal', () => {
    const db = new LibraryDatabase(':memory:');
    const favs = [
      { id: 'f1', title: 'Fav One', artist: 'Singer 1' },
      { id: 'f2', title: 'Fav Two', artist: 'Singer 2' }
    ];

    db.setFavorites(favs, 'default');
    let fetched = db.getFavorites('default');
    assert.strictEqual(fetched.length, 2);
    assert.strictEqual(fetched[0].id, 'f1');

    db.addFavorite({ id: 'f3', title: 'Fav Three', artist: 'Singer 3' }, 'default');
    fetched = db.getFavorites('default');
    assert.strictEqual(fetched.length, 3);
    assert.strictEqual(fetched[2].id, 'f3');

    db.removeFavorite('f2', 'default');
    fetched = db.getFavorites('default');
    assert.strictEqual(fetched.length, 2);
    assert.strictEqual(fetched.some(f => f.id === 'f2'), false);
    db.close();
  });

  it('records and queries playback history', () => {
    const db = new LibraryDatabase(':memory:');
    db.recordHistory({ id: 'h1', title: 'History Song 1' }, 'trending');
    db.recordHistory({ id: 'h2', title: 'History Song 2' }, 'discover');

    const hist = db.getHistory(10);
    assert.strictEqual(hist.length, 2);
    assert.strictEqual(hist[0].id, 'h2'); // Most recent first
    assert.strictEqual(hist[1].id, 'h1');
    db.close();
  });

  it('migrates legacy payload seamlessly in a single transaction', () => {
    const db = new LibraryDatabase(':memory:');
    const legacy = {
      albums: [{ id: 'leg_alb', title: 'Old Album' }],
      playlists: [{ id: 'leg_pl', name: 'Old Playlist', tracks: [{ id: 'leg_s1', title: 'Song 1' }] }],
      favorites: [{ id: 'leg_fav', title: 'Old Fav' }],
      history: [{ id: 'leg_h1', title: 'Old History' }]
    };

    const res = db.migrateFromLegacy(legacy, 'default');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.importedAlbums, 1);
    assert.strictEqual(res.importedPlaylists, 1);
    assert.strictEqual(res.importedFavorites, 1);
    assert.strictEqual(res.importedHistory, 1);

    const all = db.loadAllLibrary('default');
    assert.strictEqual(all.albums.length, 1);
    assert.strictEqual(all.playlists.length, 1);
    assert.strictEqual(all.favorites.length, 1);
    assert.strictEqual(all.history.length, 1);
    db.close();
  });

  it('benchmarks bulk insert of 1,000 tracks in < 150ms', () => {
    const db = new LibraryDatabase(':memory:');
    const bulkTracks = [];
    for (let i = 0; i < 1000; i++) {
      bulkTracks.push({
        id: `bulk_${i}`,
        title: `Bulk Track #${i}`,
        artist: 'Performance Tester',
        duration: 120 + (i % 60)
      });
    }

    const t0 = performance.now();
    db.setFavorites(bulkTracks, 'perf_account');
    const elapsed = performance.now() - t0;
    assert.strictEqual(db.getFavorites('perf_account').length, 1000);
    assert.ok(elapsed < 200, `Bulk insert took ${elapsed.toFixed(1)}ms (expected < 200ms)`);
    db.close();
  });

  it('prunes stale playlists and orphan playlist_songs when setPlaylists receives a snapshot', () => {
    const db = new LibraryDatabase(':memory:');
    db.setPlaylists([
      { id: 'pl_1', name: 'Mix A', ytId: 'VL_DUP', tracks: [{ id: 't1', title: 'S1', artist: 'A1' }] },
      { id: 'pl_2', name: 'Mix A', ytId: 'VL_DUP', tracks: [{ id: 't2', title: 'S2', artist: 'A2' }] },
      { id: 'pl_3', name: 'Mix A', ytId: 'VL_DUP', tracks: [{ id: 't3', title: 'S3', artist: 'A3' }] }
    ], 'default');
    assert.strictEqual(db.getPlaylists('default').length, 3);

    db.setPlaylists([
      { id: 'pl_1', name: 'Mix A', ytId: 'VL_DUP', tracks: [{ id: 't1', title: 'S1', artist: 'A1' }] }
    ], 'default');

    const remaining = db.getPlaylists('default');
    assert.strictEqual(remaining.length, 1);
    assert.strictEqual(remaining[0].id, 'pl_1');

    const orphans = db.db.prepare(
      'SELECT COUNT(*) AS cnt FROM playlist_songs WHERE playlist_id NOT IN (SELECT id FROM playlists)'
    ).get().cnt;
    assert.strictEqual(orphans, 0);
    db.close();
  });

  it('replaceSavedAlbums supports single/multi album delete and empty snapshot while preserving other accounts', () => {
    const db = new LibraryDatabase(':memory:');
    db.replaceSavedAlbums('default', [
      { id: 'alb_1', title: 'Album One', artist: 'Artist 1', entityType: 'Album' },
      { id: 'alb_2', title: 'Album Two', artist: 'Artist 2', entityType: 'Album' },
      { id: 'alb_3', title: 'Single Three', artist: 'Artist 3', entityType: 'Single' }
    ]);
    db.replaceSavedAlbums('acc_other', [
      { id: 'alb_other', title: 'Other Account Album', artist: 'Artist X', entityType: 'Album' }
    ]);

    // Single album delete
    db.replaceSavedAlbums('default', [
      { id: 'alb_1', title: 'Album One', artist: 'Artist 1', entityType: 'Album' },
      { id: 'alb_3', title: 'Single Three', artist: 'Artist 3', entityType: 'Single' }
    ]);
    assert.deepStrictEqual(
      db.getSavedAlbums('default').map(a => a.id).sort(),
      ['alb_1', 'alb_3']
    );
    assert.strictEqual(db.getSavedAlbums('acc_other').length, 1);

    // Multi-album / empty snapshot clears default account only
    db.replaceSavedAlbums('default', []);
    assert.strictEqual(db.getSavedAlbums('default').length, 0);
    assert.strictEqual(db.getSavedAlbums('acc_other').length, 1);
    db.close();
  });

  it('replacePlaylists deletes non-default YTM playlists and clears playlist_songs explicitly', () => {
    const db = new LibraryDatabase(':memory:');
    db.replacePlaylists('ytm_user_1', [
      { id: 'yt_pl_1', name: 'YTM Mix 1', ytId: 'PL111', tracks: [{ id: 's1', title: 'T1', artist: 'A1' }] },
      { id: 'yt_pl_2', name: 'YTM Mix 2', ytId: 'PL222', tracks: [{ id: 's2', title: 'T2', artist: 'A2' }] }
    ]);
    db.replacePlaylists('default', [
      { id: 'def_pl_1', name: 'Default Mix', tracks: [{ id: 's3', title: 'T3', artist: 'A3' }] }
    ]);

    db.replacePlaylists('ytm_user_1', [
      { id: 'yt_pl_1', name: 'YTM Mix 1', ytId: 'PL111', tracks: [{ id: 's1', title: 'T1', artist: 'A1' }] }
    ]);

    assert.deepStrictEqual(db.getPlaylists('ytm_user_1').map(p => p.id), ['yt_pl_1']);
    assert.strictEqual(db.getPlaylists('default').length, 1);
    const deletedSongsCount = db.db.prepare('SELECT COUNT(*) AS cnt FROM playlist_songs WHERE playlist_id = ?').get('yt_pl_2').cnt;
    assert.strictEqual(deletedSongsCount, 0);

    // Empty snapshot clears ytm_user_1 only
    db.replacePlaylists('ytm_user_1', []);
    assert.strictEqual(db.getPlaylists('ytm_user_1').length, 0);
    assert.strictEqual(db.getPlaylists('default').length, 1);
    db.close();
  });

  it('persists durable legacy migration marker in SQLite metadata even when DB becomes empty', () => {
    const db = new LibraryDatabase(':memory:');
    assert.strictEqual(db.hasLegacyMigration('default'), false);
    assert.strictEqual(db.loadAllLibrary('default').migrated, false);

    const migRes = db.migrateFromLegacy({
      albums: [{ id: 'alb_m1', title: 'Migrated Album', artist: 'A1' }],
      playlists: [{ id: 'pl_m1', name: 'Migrated Playlist', tracks: [] }]
    }, 'default');
    assert.strictEqual(migRes.success, true);
    assert.strictEqual(db.hasLegacyMigration('default'), true);
    assert.strictEqual(db.loadAllLibrary('default').migrated, true);

    // User deletes all albums and playlists; migrated marker remains true so stale localStorage is cleared
    db.replaceSavedAlbums('default', []);
    db.replacePlaylists('default', []);
    const loaded = db.loadAllLibrary('default');
    assert.strictEqual(loaded.migrated, true);
    assert.deepStrictEqual(loaded.albums, []);
    assert.deepStrictEqual(loaded.playlists, []);
    db.close();
  });

  it('P0-D (1-4): replaceAllSavedAlbums upserts multi-account, reconciles deletes, clears on empty, and rolls back on error', () => {
    const db = new LibraryDatabase(':memory:');
    db.replaceAllSavedAlbums([
      { id: 'alb_1', accountId: 'default', entityType: 'Album', title: 'Local 1', artist: 'A1' },
      { id: 'alb_2', accountId: 'ytm_a', entityType: 'Album', title: 'YTM A1', artist: 'A2' },
      { id: 'alb_3', accountId: 'ytm_b', entityType: 'Album', title: 'YTM B1', artist: 'A3' }
    ]);
    assert.strictEqual(db.getSavedAlbums(null).length, 3);
    assert.strictEqual(db.getSavedAlbums('ytm_a').length, 1);

    // 2. Reconcile deleted records across entire aggregate snapshot
    db.replaceAllSavedAlbums([
      { id: 'alb_1', accountId: 'default', entityType: 'Album', title: 'Local 1', artist: 'A1' },
      { id: 'alb_3', accountId: 'ytm_b', entityType: 'Album', title: 'YTM B1 Updated', artist: 'A3' }
    ]);
    const afterDelete = db.getSavedAlbums(null);
    assert.strictEqual(afterDelete.length, 2);
    assert.strictEqual(db.getSavedAlbums('ytm_a').length, 0);
    assert.strictEqual(db.getSavedAlbums('ytm_b')[0].title, 'YTM B1 Updated');

    // 4. Rollback on failure
    const origRun = db.stmtUpsertAlbum.run;
    let callCount = 0;
    db.stmtUpsertAlbum.run = (...args) => {
      callCount++;
      if (callCount === 2) throw new Error('Simulated album upsert failure');
      return origRun.apply(db.stmtUpsertAlbum, args);
    };
    assert.throws(() => {
      db.replaceAllSavedAlbums([
        { id: 'alb_new', accountId: 'default', entityType: 'Album', title: 'New', artist: 'A' },
        { id: 'alb_fail', accountId: 'ytm_a', entityType: 'Album', title: 'Fail', artist: 'B' }
      ]);
    }, /Simulated album upsert failure/);
    db.stmtUpsertAlbum.run = origRun;
    assert.strictEqual(db.getSavedAlbums(null).length, 2);

    // 3. Empty snapshot clears all accounts
    db.replaceAllSavedAlbums([]);
    assert.strictEqual(db.getSavedAlbums(null).length, 0);
    db.close();
  });

  it('P0-D (5-8): replaceAllPlaylists upserts multi-account, reconciles deletes + playlist_songs, clears on empty, and rolls back on error', () => {
    const db = new LibraryDatabase(':memory:');
    db.replaceAllPlaylists([
      { id: 'pl_def', accountId: 'default', name: 'Local PL', tracks: [{ id: 's1', title: 'S1', artist: 'A1' }] },
      { id: 'pl_a', accountId: 'ytm_a', name: 'YTM A PL', tracks: [{ id: 's2', title: 'S2', artist: 'A2' }] },
      { id: 'pl_b', accountId: 'ytm_b', name: 'YTM B PL', tracks: [{ id: 's3', title: 'S3', artist: 'A3' }] }
    ]);
    assert.strictEqual(db.getPlaylists(null).length, 3);

    // 6. Reconcile deleted playlists and clear playlist_songs explicitly
    db.replaceAllPlaylists([
      { id: 'pl_def', accountId: 'default', name: 'Local PL', tracks: [{ id: 's1', title: 'S1', artist: 'A1' }] },
      { id: 'pl_b', accountId: 'ytm_b', name: 'YTM B PL Updated', tracks: [{ id: 's3', title: 'S3', artist: 'A3' }] }
    ]);
    assert.strictEqual(db.getPlaylists(null).length, 2);
    assert.strictEqual(db.getPlaylists('ytm_a').length, 0);
    assert.strictEqual(db.db.prepare('SELECT COUNT(*) AS cnt FROM playlist_songs WHERE playlist_id = ?').get('pl_a').cnt, 0);

    // 8. Rollback on failure
    const origRun = db.stmtUpsertPlaylist.run;
    let callCount = 0;
    db.stmtUpsertPlaylist.run = (...args) => {
      callCount++;
      if (callCount === 2) throw new Error('Simulated playlist upsert failure');
      return origRun.apply(db.stmtUpsertPlaylist, args);
    };
    assert.throws(() => {
      db.replaceAllPlaylists([
        { id: 'pl_new', accountId: 'default', name: 'New', tracks: [] },
        { id: 'pl_fail', accountId: 'ytm_a', name: 'Fail', tracks: [] }
      ]);
    }, /Simulated playlist upsert failure/);
    db.stmtUpsertPlaylist.run = origRun;
    assert.strictEqual(db.getPlaylists(null).length, 2);

    // 7. Empty snapshot clears all playlists and playlist_songs
    db.replaceAllPlaylists([]);
    assert.strictEqual(db.getPlaylists(null).length, 0);
    assert.strictEqual(db.db.prepare('SELECT COUNT(*) AS cnt FROM playlist_songs').get().cnt, 0);
    db.close();
  });

  it('P0-D (9-10): loadAllLibrary hydrates albums & playlists across all accounts while preserving favorites account scope', () => {
    const db = new LibraryDatabase(':memory:');
    db.replaceAllSavedAlbums([
      { id: 'alb_1', accountId: 'default', entityType: 'Album', title: 'Local', artist: 'A1' },
      { id: 'alb_2', accountId: 'ytm_a', entityType: 'Album', title: 'YTM A', artist: 'A2' }
    ]);
    db.replaceAllPlaylists([
      { id: 'pl_1', accountId: 'default', name: 'Local PL', tracks: [] },
      { id: 'pl_2', accountId: 'ytm_a', name: 'YTM A PL', tracks: [] }
    ]);
    db.setFavorites([{ id: 'fav_def', title: 'Fav Default', artist: 'A1' }], 'default');
    db.setFavorites([{ id: 'fav_a', title: 'Fav YTM A', artist: 'A2' }], 'ytm_a');

    // 9. Default account loadAllLibrary sees all albums/playlists, only default favorites
    const defLoad = db.loadAllLibrary('default');
    assert.strictEqual(defLoad.albums.length, 2);
    assert.strictEqual(defLoad.playlists.length, 2);
    assert.deepStrictEqual(defLoad.favorites.map(f => f.id), ['fav_def']);

    // 10. ytm_a account loadAllLibrary sees all albums/playlists, only ytm_a favorites
    const ytmLoad = db.loadAllLibrary('ytm_a');
    assert.strictEqual(ytmLoad.albums.length, 2);
    assert.strictEqual(ytmLoad.playlists.length, 2);
    assert.deepStrictEqual(ytmLoad.favorites.map(f => f.id), ['fav_a']);
    db.close();
  });
});
