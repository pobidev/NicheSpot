import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nichospot-rec-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { default: db } = await import('../src/db.js');
const {
  buildUserTasteProfile,
  collectFriendRecommendations,
  rankAndDiversifyRecommendations,
} = await import('../src/recommendations.js');

test.after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createUser(username, displayName) {
  return Number(
    db
      .prepare('INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, ?)')
      .run(username, displayName, 'hash').lastInsertRowid
  );
}

function createAlbum(externalId, title, artist, year = '2000') {
  return Number(
    db
      .prepare('INSERT INTO albums (external_id, source, title, artist, year) VALUES (?, ?, ?, ?, ?)')
      .run(externalId, 'musicbrainz', title, artist, year).lastInsertRowid
  );
}

test('builds taste profile prioritizing high-rated and favorite artists', () => {
  const userId = createUser('listener', 'Listener');
  const a1 = createAlbum('mb-1', 'In Rainbows', 'Radiohead', '2007');
  const a2 = createAlbum('mb-2', 'Bad Album', 'Meh Band', '2010');

  db.prepare("INSERT INTO user_albums (user_id, album_id, status, rating) VALUES (?, ?, 'listened', 10)").run(userId, a1);
  db.prepare("INSERT INTO user_albums (user_id, album_id, status, rating) VALUES (?, ?, 'listened', 3)").run(userId, a2);
  db.prepare('UPDATE users SET favorite_albums = ? WHERE id = ?').run(JSON.stringify([a1]), userId);

  const profile = buildUserTasteProfile(userId);
  assert.equal(profile.basedOnCount, 2);
  assert.equal(profile.seedArtists.length, 1);
  assert.equal(profile.seedArtists[0].name, 'Radiohead');
});

test('collects friend high-rated albums excluding owned ones', () => {
  const u1 = createUser('u1', 'User One');
  const u2 = createUser('u2', 'Friend Two');
  db.prepare("INSERT INTO friendships (user_id, friend_id, status) VALUES (?, ?, 'accepted')").run(u1, u2);

  const owned = createAlbum('mb-owned', 'Kid A', 'Radiohead', '2000');
  const recommended = createAlbum('mb-new', 'Loveless', 'My Bloody Valentine', '1991');

  db.prepare("INSERT INTO user_albums (user_id, album_id, status, rating) VALUES (?, ?, 'listened', 9)").run(u1, owned);
  db.prepare("INSERT INTO user_albums (user_id, album_id, status, rating) VALUES (?, ?, 'listened', 9)").run(u2, owned);
  db.prepare("INSERT INTO user_albums (user_id, album_id, status, rating) VALUES (?, ?, 'listened', 9)").run(u2, recommended);

  const profile = buildUserTasteProfile(u1);
  const friendRecs = collectFriendRecommendations(u1, profile);
  assert.equal(friendRecs.length, 1);
  assert.equal(friendRecs[0].title, 'Loveless');
  assert.match(friendRecs[0].reason, /Friend Two/);
});

test('ranks, deduplicates, boosts multi-signal agreement, and enforces maxPerArtist', () => {
  const ranked = rankAndDiversifyRecommendations(
    [
      { external_id: '1', title: 'Album A', artist: 'Artist X', score: 50, reason: 'Más de Artist X' },
      { external_id: '2', title: 'Album A (Deluxe Edition)', artist: 'Artist X', score: 45, cover_url: 'https://is1-ssl.mzstatic.com/a.jpg', reason: 'Género: rock' },
      { external_id: '3', title: 'Album B', artist: 'Artist X', score: 48, reason: 'Más de Artist X' },
      { external_id: '4', title: 'Album C', artist: 'Artist X', score: 47, reason: 'Más de Artist X' },
      { external_id: '5', title: 'Album D', artist: 'Artist Y', score: 40, reason: 'Similar a Artist X' },
    ],
    { maxPerArtist: 2, limit: 10 }
  );

  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].title, 'Album A');
  assert.ok(ranked[0].cover_url.includes('mzstatic.com'));
  const artistXCount = ranked.filter((r) => r.artist === 'Artist X').length;
  assert.equal(artistXCount, 2);
});

test('orders recommendations by popularity, filters EPs/compilations, and caps same-artist quota', () => {
  const ranked = rankAndDiversifyRecommendations(
    [
      { external_id: '1', title: 'Obscure Album', artist: 'Justice', popularity: 200, record_type: 'album', signal_type: 'related_artist', score: 60, reason: 'Similar a Daft Punk' },
      { external_id: '2', title: 'Cross', artist: 'Justice', popularity: 450000, record_type: 'album', signal_type: 'related_artist', score: 60, reason: 'Similar a Daft Punk' },
      { external_id: '3', title: 'Random EP', artist: 'Air', popularity: 90000, record_type: 'ep', signal_type: 'related_artist', score: 70, reason: 'Similar a Daft Punk' },
      { external_id: '4', title: 'Greatest Hits', artist: 'Phoenix', popularity: 300000, record_type: 'album', signal_type: 'related_artist', score: 70, reason: 'Similar a Daft Punk' },
      { external_id: '5', title: 'Homework', artist: 'Daft Punk', popularity: 500000, record_type: 'album', signal_type: 'same_artist', score: 55, reason: 'Más de Daft Punk' },
      { external_id: '6', title: 'Human After All', artist: 'Daft Punk', popularity: 400000, record_type: 'album', signal_type: 'same_artist', score: 55, reason: 'Más de Daft Punk' },
    ],
    { maxPerArtist: 2, maxSameArtistTotal: 1, limit: 10 }
  );

  assert.equal(ranked.some((r) => r.title === 'Random EP'), false);
  assert.equal(ranked.some((r) => r.title === 'Greatest Hits'), false);
  assert.equal(ranked[0].title, 'Cross');
  assert.equal(ranked.filter((r) => r.artist === 'Daft Punk').length, 1);
});

test('incorporates user_lastfm_tracks play history into taste profile seeds', () => {
  const userId = createUser('hist_user', 'History User');
  const a1 = createAlbum('mb-h1', 'Discovery', 'Daft Punk', '2001');
  db.prepare("INSERT INTO user_albums (user_id, album_id, status) VALUES (?, ?, 'listened')").run(userId, a1);

  const nowUts = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO user_lastfm_tracks (user_id, artist_norm, album_norm, track_norm, track_title, play_count, last_played_uts)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(userId, 'boards of canada', 'geogaddi', 'music is math', 'Music Is Math', 25, nowUts);

  const profile = buildUserTasteProfile(userId);
  const names = profile.seedArtists.map((s) => s.name.toLowerCase());
  assert.ok(names.includes('boards of canada'));
  assert.ok(names.includes('daft punk'));
});

test('preserves recommendation category and popularity for client-side filtering', () => {
  const ranked = rankAndDiversifyRecommendations(
    [
      { external_id: 'g1', title: 'Hidden Album', artist: 'Indie Gem', popularity: 9500, record_type: 'album', signal_type: 'related_artist', category: 'hidden_gem', score: 75, reason: 'Joya oculta · Similar a Air' },
      { external_id: 'f1', title: 'Friend Pick', artist: 'Friend Band', popularity: 10000, record_type: 'album', signal_type: 'friend', category: 'friend', score: 85, reason: '4.5★ de Ana' },
    ],
    { limit: 10 }
  );

  const gem = ranked.find((r) => r.title === 'Hidden Album');
  const friendPick = ranked.find((r) => r.title === 'Friend Pick');
  assert.equal(gem?.category, 'hidden_gem');
  assert.equal(gem?.popularity, 9500);
  assert.equal(friendPick?.category, 'friend');
});
