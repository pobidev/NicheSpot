import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nichospot-affinity-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const {
  default: db,
  cleanupUserSingles,
  parsePrivacySettings,
  DEFAULT_PRIVACY_SETTINGS,
} = await import('../src/db.js');
const { computeMusicalAffinity } = await import('../src/routes/friends.js');
const { computeCompositePopularity } = await import('../src/search.js');

test.after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('computeMusicalAffinity returns 0 for empty libraries', () => {
  assert.deepEqual(computeMusicalAffinity([], []), { affinity_score: 0, common_albums_count: 0 });
  assert.deepEqual(
    computeMusicalAffinity([{ artist: 'Radiohead', title: 'OK Computer', rating: 10 }], []),
    { affinity_score: 0, common_albums_count: 0 }
  );
});

test('computeMusicalAffinity scores shared albums, artists, and close ratings highly', () => {
  const mine = [
    { artist: 'Radiohead', title: 'OK Computer (Remastered)', rating: 10 },
    { artist: 'Daft Punk', title: 'Discovery', rating: 9 },
    { artist: 'Portishead', title: 'Dummy', rating: 8 },
  ];
  const friendHigh = [
    { artist: 'Radiohead', title: 'OK Computer', rating: 10 },
    { artist: 'Daft Punk', title: 'Discovery', rating: 9 },
  ];
  const friendLow = [
    { artist: 'Metallica', title: 'Master of Puppets', rating: 9 },
    { artist: 'Slayer', title: 'Reign in Blood', rating: 8 },
  ];

  const high = computeMusicalAffinity(mine, friendHigh);
  const low = computeMusicalAffinity(mine, friendLow);

  assert.equal(high.common_albums_count, 2);
  assert.ok(high.affinity_score >= 95);
  assert.equal(low.common_albums_count, 0);
  assert.equal(low.affinity_score, 0);
});

test('albums table supports popularity column and descending popularity sort', () => {
  db.prepare(
    'INSERT INTO albums (external_id, source, title, artist, popularity) VALUES (?, ?, ?, ?, ?)'
  ).run('dz-1', 'deezer', 'Low Pop', 'Artist A', 1200);
  db.prepare(
    'INSERT INTO albums (external_id, source, title, artist, popularity) VALUES (?, ?, ?, ?, ?)'
  ).run('dz-2', 'deezer', 'High Pop', 'Artist B', 480000);
  db.prepare(
    'INSERT INTO albums (external_id, source, title, artist, popularity) VALUES (?, ?, ?, ?, ?)'
  ).run('dz-3', 'deezer', 'Unknown Pop', 'Artist C', null);

  const rows = db
    .prepare('SELECT title, popularity FROM albums ORDER BY COALESCE(popularity, -1) DESC')
    .all();

  assert.equal(rows[0].title, 'High Pop');
  assert.equal(rows[1].title, 'Low Pop');
  assert.equal(rows[2].title, 'Unknown Pop');
});

test('computeCompositePopularity ranks major artists above obscure releases even with low album fans', () => {
  const asapRocky = computeCompositePopularity({
    lastfmListeners: 120000,
    deezerAlbumFans: 500,
    deezerArtistFans: 4500000,
  });
  const asapNoLastfm = computeCompositePopularity({
    lastfmListeners: 0,
    deezerAlbumFans: 0,
    deezerArtistFans: 4500000,
  });
  const obscure = computeCompositePopularity({
    lastfmListeners: 120,
    deezerAlbumFans: 5,
    deezerArtistFans: 80,
  });
  const daftPunk = computeCompositePopularity({
    lastfmListeners: 1800000,
    deezerAlbumFans: 890000,
    deezerArtistFans: 10000000,
  });

  assert.ok(daftPunk > asapRocky);
  assert.ok(asapRocky > obscure * 100);
  assert.ok(asapNoLastfm > obscure * 100);
});

test('cleanupUserSingles removes unrated history singles while preserving real albums, ratings, and favorites', () => {
  const uid = Number(
    db
      .prepare('INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, ?)')
      .run('singles_user', 'Singles User', 'hash').lastInsertRowid
  );

  const realAlb = Number(
    db
      .prepare("INSERT INTO albums (external_id, source, title, artist) VALUES ('lfm-ep', 'lastfm', 'First Works', '54 Ultra')")
      .run().lastInsertRowid
  );
  const singleCacheAlb = Number(
    db
      .prepare("INSERT INTO albums (external_id, source, title, artist) VALUES ('lfm-s1', 'lastfm', 'Heaven Knows', '54 Ultra')")
      .run().lastInsertRowid
  );
  const trackOfRealAlb = Number(
    db
      .prepare("INSERT INTO albums (external_id, source, title, artist) VALUES ('lfm-s2', 'lastfm', 'Ay Ay Ay', 'Ca7riel & Paco Amoroso')")
      .run().lastInsertRowid
  );
  const ratedSingleAlb = Number(
    db
      .prepare("INSERT INTO albums (external_id, source, title, artist) VALUES ('lfm-s3', 'lastfm', 'Talk 2 Me', '54 Ultra')")
      .run().lastInsertRowid
  );

  db.prepare(
    `INSERT OR REPLACE INTO album_tracklists_cache (artist_norm, album_norm, tracks_json, record_type)
     VALUES ('54 ultra', 'first works', '["Does He Know It","Halo","Talk 2 Me","Upside Down","Where Are You","No Tengo Valor"]', 'ep')`
  ).run();
  db.prepare(
    `INSERT OR REPLACE INTO album_tracklists_cache (artist_norm, album_norm, tracks_json, record_type)
     VALUES ('54 ultra', 'heaven knows', '["Heaven Knows"]', 'single')`
  ).run();
  db.prepare(
    `INSERT OR REPLACE INTO track_album_cache (artist_norm, track_norm, album_title, artist_name, record_type, track_count)
     VALUES ('ca7riel & paco amoroso, anderson .paak', 'ay ay ay', 'FREE SPIRITS', 'Ca7riel & Paco Amoroso', 'album', 12)`
  ).run();

  db.prepare("INSERT INTO user_albums (user_id, album_id, status) VALUES (?, ?, 'listened')").run(uid, realAlb);
  db.prepare("INSERT INTO user_albums (user_id, album_id, status) VALUES (?, ?, 'listened')").run(uid, singleCacheAlb);
  db.prepare("INSERT INTO user_albums (user_id, album_id, status) VALUES (?, ?, 'listened')").run(uid, trackOfRealAlb);
  db.prepare("INSERT INTO user_albums (user_id, album_id, status, rating) VALUES (?, ?, 'listened', 9)").run(uid, ratedSingleAlb);

  const res = cleanupUserSingles(uid);
  assert.equal(res.removed, 2);

  const remaining = db
    .prepare('SELECT a.title FROM user_albums ua JOIN albums a ON a.id = ua.album_id WHERE ua.user_id = ?')
    .all(uid)
    .map((r) => r.title);
  assert.deepEqual(remaining.sort(), ['First Works', 'Talk 2 Me']);
});

test('parsePrivacySettings merges boolean overrides and ignores unknown keys', () => {
  assert.deepEqual(parsePrivacySettings(null), DEFAULT_PRIVACY_SETTINGS);
  const parsed = parsePrivacySettings(
    JSON.stringify({ show_ratings: false, show_recent_activity: false, bogus: 'evil' })
  );
  assert.equal(parsed.show_ratings, false);
  assert.equal(parsed.show_recent_activity, false);
  assert.equal(parsed.show_favorites, true);
  assert.equal('bogus' in parsed, false);
});
