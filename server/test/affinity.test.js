import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nichospot-affinity-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { default: db } = await import('../src/db.js');
const { computeMusicalAffinity } = await import('../src/routes/friends.js');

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
