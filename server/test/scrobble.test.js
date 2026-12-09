import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nichospot-scrobble-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { default: db } = await import('../src/db.js');
const { createScrobbleRouter } = await import('../src/routes/scrobble.js');

test.after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createUser(username, token) {
  return Number(
    db
      .prepare('INSERT INTO users (username, display_name, password_hash, scrobble_token) VALUES (?, ?, ?, ?)')
      .run(username, username, 'hash', token).lastInsertRowid
  );
}

function createMockFetch() {
  return async (url) => {
    const u = String(url);
    if (u.includes('api.deezer.com/search/album')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              {
                id: 901,
                title: 'In Rainbows',
                artist: { id: 10, name: 'Radiohead' },
                cover_xl: 'https://e-cdns-images.dzcdn.net/inrainbows.jpg',
                nb_tracks: 10,
                record_type: 'album',
              },
            ],
          };
        },
      };
    }
    if (u.includes('api.deezer.com/album/901/tracks')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              { title: '15 Step' },
              { title: 'Bodysnatchers' },
              { title: 'Nude' },
              { title: 'Weird Fishes/Arpeggi' },
              { title: 'All I Need' },
              { title: 'Faust Arp' },
              { title: 'Reckoner' },
              { title: 'House of Cards' },
              { title: 'Jigsaw Falling into Place' },
              { title: 'Videotape' },
            ],
          };
        },
      };
    }
    if (u.includes('api.deezer.com/album/901')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 901,
            title: 'In Rainbows',
            release_date: '2007-10-10',
            cover_xl: 'https://e-cdns-images.dzcdn.net/inrainbows.jpg',
            nb_tracks: 10,
            record_type: 'album',
            tracks: {
              data: [
                { title: '15 Step' },
                { title: 'Bodysnatchers' },
                { title: 'Nude' },
                { title: 'Weird Fishes/Arpeggi' },
                { title: 'All I Need' },
                { title: 'Faust Arp' },
                { title: 'Reckoner' },
                { title: 'House of Cards' },
                { title: 'Jigsaw Falling into Place' },
                { title: 'Videotape' },
              ],
            },
          };
        },
      };
    }
    if (u.includes('api.deezer.com/search/track')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              {
                title: '15 Step',
                artist: { name: 'Radiohead' },
                album: {
                  id: 901,
                  title: 'In Rainbows',
                  cover_xl: 'https://e-cdns-images.dzcdn.net/inrainbows.jpg',
                },
              },
            ],
          };
        },
      };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };
}

test('full Pano / Web Scrobbler ListenBrainz flow: auth variants, playing_now, import batch, and read endpoints', async () => {
  const token = 'pano-full-flow-token-999';
  const userId = createUser('scrobble_tester', token);
  const app = express();
  app.use('/api/scrobble', express.json({ limit: '2mb' }));
  app.use('/api/scrobble', createScrobbleRouter({ database: db, fetchImpl: createMockFetch() }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/scrobble`;

  try {
    // 1. Auth via Token header, Bearer header, and ?token= query param
    const rToken = await fetch(`${baseUrl}/1/validate-token`, {
      headers: { Authorization: `Token ${token}` },
    });
    assert.equal(rToken.status, 200);
    assert.equal((await rToken.json()).user_name, 'scrobble_tester');

    const rBearer = await fetch(`${baseUrl}/1/validate-token`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rBearer.status, 200);

    const rQuery = await fetch(`${baseUrl}/1/validate-token?token=${encodeURIComponent(token)}`);
    assert.equal(rQuery.status, 200);

    const rMissing = await fetch(`${baseUrl}/1/validate-token`);
    assert.equal(rMissing.status, 401);

    // 2. playing_now updates live state queried by Pano Scrobbler
    const npSubmit = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listen_type: 'playing_now',
        payload: [
          {
            track_metadata: {
              artist_name: 'Radiohead',
              release_name: 'In Rainbows',
              track_name: 'Reckoner',
            },
          },
        ],
      }),
    });
    assert.equal(npSubmit.status, 200);

    const npRead = await fetch(`${baseUrl}/1/user/scrobble_tester/playing-now`, {
      headers: { Authorization: `Token ${token}` },
    });
    assert.equal(npRead.status, 200);
    const npJson = await npRead.json();
    assert.equal(npJson.payload.playing_now, true);
    assert.equal(npJson.payload.listens[0].track_metadata.track_name, 'Reckoner');

    // 3. duration in seconds (<30s) is skipped
    const skipRes = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listen_type: 'single',
        payload: [
          {
            listened_at: 1700001000,
            track_metadata: {
              artist_name: 'Radiohead',
              release_name: 'In Rainbows',
              track_name: '15 Step',
              additional_info: { duration: 12 },
            },
          },
        ],
      }),
    });
    assert.equal((await skipRes.json()).accepted, 0);

    // 4. Single scrobble without release_name resolves parent album via Deezer
    const singleNoAlb = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listen_type: 'single',
        payload: [
          {
            listened_at: 1700001100,
            track_metadata: {
              artist_name: 'Radiohead',
              track_name: '15 Step',
              additional_info: { duration_ms: 237000 },
            },
          },
        ],
      }),
    });
    assert.equal((await singleNoAlb.json()).accepted, 1);

    // 5. Offline batch flush (listen_type: 'import') promotes album to listened (>=30% = 3+ tracks)
    const batchRes = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listen_type: 'import',
        payload: [
          {
            listened_at: 1700001200,
            track_metadata: { artist_name: 'Radiohead', release_name: 'In Rainbows', track_name: 'Bodysnatchers' },
          },
          {
            listened_at: 1700001300,
            track_metadata: { artist_name: 'Radiohead', release_name: 'In Rainbows', track_name: 'Nude' },
          },
          {
            listened_at: 1700001400,
            track_metadata: { artist_name: 'Radiohead', release_name: 'In Rainbows', track_name: 'Reckoner' },
          },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    assert.equal((await batchRes.json()).accepted, 3);

    const ua = db
      .prepare("SELECT status FROM user_albums WHERE user_id = ? AND status = 'listened'")
      .all(userId);
    assert.equal(ua.length, 1);

    // 6. Read endpoints (/listens and /listen-count) return accurate scrobbled tracks
    const countRes = await fetch(`${baseUrl}/1/user/scrobble_tester/listen-count`);
    assert.equal(countRes.status, 200);
    assert.equal((await countRes.json()).payload.count, 4);

    const listensRes = await fetch(`${baseUrl}/1/user/scrobble_tester/listens?count=2`);
    assert.equal(listensRes.status, 200);
    const listensJson = await listensRes.json();
    assert.equal(listensJson.payload.count, 2);
    assert.equal(listensJson.payload.listens[0].track_metadata.track_name, 'Reckoner');

    // 7. User's last_scrobble_track updated cleanly
    const uRow = db.prepare('SELECT last_scrobble_track, last_scrobble_at FROM users WHERE id = ?').get(userId);
    assert.equal(uRow.last_scrobble_track, 'Radiohead — Reckoner');
    assert.ok(uRow.last_scrobble_at);
  } finally {
    server.close();
  }
});
