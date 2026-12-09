import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nichospot-history-test-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

const { default: db } = await import('../src/db.js');
const { ingestListeningHistory, ingestSingleScrobble } = await import('../src/historySync.js');
const { createScrobbleRouter } = await import('../src/routes/scrobble.js');

test.after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createUser(username, token = null) {
  const info = db
    .prepare('INSERT INTO users (username, display_name, password_hash, scrobble_token) VALUES (?, ?, ?, ?)')
    .run(username, username, 'hash', token);
  return Number(info.lastInsertRowid);
}

function createMockFetch() {
  return async (url) => {
    const u = String(url);
    // Album search on iTunes
    if (u.includes('itunes.apple.com/search') && u.includes('entity=album')) {
      if (u.toLowerCase().includes('discovery')) {
        return {
          ok: true,
          json: async () => ({
            results: [
              {
                collectionId: 9001,
                artistName: 'Daft Punk',
                collectionName: 'Discovery',
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
                releaseDate: '2001-03-12T08:00:00Z',
              },
            ],
          }),
        };
      }
      if (u.toLowerCase().includes('in%20rainbows') || u.toLowerCase().includes('in+rainbows')) {
        return {
          ok: true,
          json: async () => ({
            results: [
              {
                collectionId: 9002,
                artistName: 'Radiohead',
                collectionName: 'In Rainbows',
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/rainbows/100x100bb.jpg',
                releaseDate: '2007-10-10T08:00:00Z',
              },
            ],
          }),
        };
      }
    }

    // Album lookup tracks on iTunes
    if (u.includes('itunes.apple.com/lookup') && u.includes('id=9001')) {
      return {
        ok: true,
        json: async () => ({
          results: [
            { wrapperType: 'collection', collectionId: 9001, trackCount: 4 },
            { wrapperType: 'track', trackName: 'One More Time', trackNumber: 1 },
            { wrapperType: 'track', trackName: 'Aerodynamic', trackNumber: 2 },
            { wrapperType: 'track', trackName: 'Digital Love', trackNumber: 3 },
            { wrapperType: 'track', trackName: 'Harder, Better, Faster, Stronger', trackNumber: 4 },
          ],
        }),
      };
    }

    if (u.includes('itunes.apple.com/lookup') && u.includes('id=9002')) {
      return {
        ok: true,
        json: async () => ({
          results: [
            { wrapperType: 'collection', collectionId: 9002, trackCount: 5 },
            { wrapperType: 'track', trackName: '15 Step', trackNumber: 1 },
            { wrapperType: 'track', trackName: 'Bodysnatchers', trackNumber: 2 },
            { wrapperType: 'track', trackName: 'Nude', trackNumber: 3 },
            { wrapperType: 'track', trackName: 'Weird Fishes/Arpeggi', trackNumber: 4 },
            { wrapperType: 'track', trackName: 'All I Need', trackNumber: 5 },
          ],
        }),
      };
    }

    // Song search on iTunes (missing album resolution)
    if (u.includes('itunes.apple.com/search') && u.includes('entity=song')) {
      if (u.toLowerCase().includes('nude')) {
        return {
          ok: true,
          json: async () => ({
            results: [
              {
                collectionId: 9002,
                artistName: 'Radiohead',
                trackName: 'Nude',
                collectionName: 'In Rainbows',
                trackCount: 5,
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/rainbows/100x100bb.jpg',
                releaseDate: '2007-10-10T08:00:00Z',
              },
            ],
          }),
        };
      }
    }

    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };
}

test('deduplicates editions canonically, preserves manual rating/note and favorite album_id', async () => {
  const userId = createUser('pablo');
  const mockFetch = createMockFetch();

  // Existing manually-added album without cover, with manual rating + note + favorite
  const albInfo = db
    .prepare("INSERT INTO albums (external_id, source, title, artist) VALUES ('mb-1', 'musicbrainz', 'Discovery', 'Daft Punk')")
    .run();
  const originalAlbumId = Number(albInfo.lastInsertRowid);

  db.prepare(
    "INSERT INTO user_albums (user_id, album_id, status, rating, note) VALUES (?, ?, 'listened', 9, 'Clásico')"
  ).run(userId, originalAlbumId);
  db.prepare('UPDATE users SET favorite_albums = ? WHERE id = ?').run(JSON.stringify([originalAlbumId]), userId);

  // Import from Spotify with edition suffix "(Remastered)" and only 1 of 2 tracks
  await ingestListeningHistory({
    userId,
    source: 'spotify',
    mode: 'snapshot',
    tracks: [
      {
        artist: 'Daft Punk',
        album: 'Discovery (Remastered)',
        track: 'One More Time',
        count: 5,
        last_played_uts: 1700000000,
      },
    ],
    fetchImpl: mockFetch,
    database: db,
  });

  // Must NOT create a duplicate user_album or downgrade manual listened album
  const userAlbums = db.prepare('SELECT * FROM user_albums WHERE user_id = ?').all(userId);
  assert.equal(userAlbums.length, 1);
  assert.equal(userAlbums[0].album_id, originalAlbumId);
  assert.equal(userAlbums[0].status, 'listened');
  assert.equal(userAlbums[0].rating, 9);
  assert.equal(userAlbums[0].note, 'Clásico');

  // Cover should have been backfilled from iTunes metadata
  const alb = db.prepare('SELECT cover_url, year FROM albums WHERE id = ?').get(originalAlbumId);
  assert.ok(alb.cover_url.includes('600x600bb'));
  assert.equal(alb.year, '2001');
});

test('re-importing snapshot is idempotent and cross-platform completion promotes partial to listened', async () => {
  const userId = createUser('ana');
  const mockFetch = createMockFetch();

  // First import (Spotify): 1 of 5 tracks of In Rainbows -> skipped from user_albums, saved in track history
  const first = await ingestListeningHistory({
    userId,
    source: 'spotify',
    mode: 'snapshot',
    tracks: [
      { artist: 'Radiohead', album: 'In Rainbows (Deluxe)', track: '15 Step', count: 3, last_played_uts: 1700000100 },
    ],
    fetchImpl: mockFetch,
    database: db,
  });
  assert.equal(first.imported, 0);
  assert.equal(first.skipped_incomplete, 1);

  // Re-import exact same snapshot -> 0 new albums, play_count stays 3 (not 6)
  const repeat = await ingestListeningHistory({
    userId,
    source: 'spotify',
    mode: 'snapshot',
    tracks: [
      { artist: 'Radiohead', album: 'In Rainbows (Deluxe)', track: '15 Step', count: 3, last_played_uts: 1700000100 },
    ],
    fetchImpl: mockFetch,
    database: db,
  });
  assert.equal(repeat.imported, 0);
  const trackRow = db
    .prepare("SELECT play_count FROM user_lastfm_tracks WHERE user_id = ? AND track_norm = '15 step'")
    .get(userId);
  assert.equal(trackRow.play_count, 3);

  // Second platform (YT Music, missing album) adds 2 more tracks to reach 3/5 (>50%) -> imported as listened without duplicating
  await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    tracks: [
      { artist: 'Radiohead', album: '', track: 'Nude', count: 2, last_played_uts: 1700000200 },
      { artist: 'Radiohead', album: 'In Rainbows', track: 'Bodysnatchers', count: 1, last_played_uts: 1700000210 },
    ],
    fetchImpl: mockFetch,
    database: db,
  });

  const userAlbums = db.prepare('SELECT * FROM user_albums WHERE user_id = ?').all(userId);
  assert.equal(userAlbums.length, 1);
  assert.equal(userAlbums[0].status, 'listened');
});

test('scrobble ListenBrainz-compatible endpoints validate token, filter <30s, and avoid duplicate counts', async () => {
  const token = 'test-pano-token-123';
  const userId = createUser('luis', token);
  const mockFetch = createMockFetch();

  const app = express();
  app.use(express.json());
  app.use('/api/scrobble', createScrobbleRouter({ database: db, fetchImpl: mockFetch }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/scrobble`;

  try {
    // 1. Validate invalid token
    const badRes = await fetch(`${baseUrl}/1/validate-token`, {
      headers: { Authorization: 'Token wrong' },
    });
    assert.equal(badRes.status, 401);

    // 2. Validate valid token
    const okRes = await fetch(`${baseUrl}/1/validate-token`, {
      headers: { Authorization: `Token ${token}` },
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.valid, true);
    assert.equal(okJson.user_name, 'luis');

    // 3. playing_now is accepted as no-op
    const npRes = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listen_type: 'playing_now',
        payload: [{ track_metadata: { artist_name: 'Daft Punk', track_name: 'One More Time' } }],
      }),
    });
    assert.equal(npRes.status, 200);

    // 4. Short track (<30s) is skipped
    const shortRes = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listen_type: 'single',
        payload: [
          {
            listened_at: 1700000500,
            track_metadata: {
              artist_name: 'Daft Punk',
              release_name: 'Discovery',
              track_name: 'Aerodynamic',
              additional_info: { duration_ms: 15000 },
            },
          },
        ],
      }),
    });
    const shortJson = await shortRes.json();
    assert.equal(shortJson.accepted, 0);

    // 5. Real scrobble saved & duplicate retry with same timestamp doesn't double count
    const payload = {
      listen_type: 'single',
      payload: [
        {
          listened_at: 1700000600,
          track_metadata: {
            artist_name: 'Daft Punk',
            release_name: 'Discovery',
            track_name: 'One More Time',
            additional_info: { duration_ms: 210000 },
          },
        },
      ],
    };

    const s1 = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(s1.status, 200);

    const s2 = await fetch(`${baseUrl}/1/submit-listens`, {
      method: 'POST',
      headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(s2.status, 200);

    const userRow = db.prepare('SELECT last_scrobble_track FROM users WHERE id = ?').get(userId);
    assert.equal(userRow.last_scrobble_track, 'Daft Punk — One More Time');

    const trackRow = db
      .prepare("SELECT play_count FROM user_lastfm_tracks WHERE user_id = ? AND track_norm = 'one more time'")
      .get(userId);
    assert.equal(trackRow.play_count, 1);

    // Ensure ingestSingleScrobble helper works directly too (completes 4/4 tracks -> listened)
    await ingestSingleScrobble({
      userId,
      artist: 'Daft Punk',
      album: 'Discovery',
      track: 'Aerodynamic',
      uts: 1700000700,
      fetchImpl: mockFetch,
      database: db,
    });
    await ingestSingleScrobble({
      userId,
      artist: 'Daft Punk',
      album: 'Discovery',
      track: 'Digital Love',
      uts: 1700000800,
      fetchImpl: mockFetch,
      database: db,
    });
    const direct = await ingestSingleScrobble({
      userId,
      artist: 'Daft Punk',
      album: 'Discovery',
      track: 'Harder, Better, Faster, Stronger',
      uts: 1700000900,
      fetchImpl: mockFetch,
      database: db,
    });
    assert.equal(direct.ok, true);
    const ua = db.prepare('SELECT status FROM user_albums WHERE user_id = ?').all(userId);
    assert.equal(ua.length, 1);
    assert.equal(ua[0].status, 'listened');
  } finally {
    server.close();
  }
});

test('filters standalone singles, remaps single releases to parent album as partial, and reuses artist tracklist cache', async () => {
  const userId = createUser('marta');
  let fetchCalls = 0;

  const deezerMockFetch = async (url) => {
    fetchCalls += 1;
    const u = String(url);

    // Deezer track search for "Blinding Lights" -> returns both Single (id 101) and Full Album "After Hours" (id 202)
    if (u.includes('api.deezer.com/search/track') && u.toLowerCase().includes('blinding')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            {
              title: 'Blinding Lights',
              artist: { name: 'The Weeknd' },
              album: { id: 101, title: 'Blinding Lights', cover_xl: 'https://dzcdn.net/single.jpg' },
            },
            {
              title: 'Blinding Lights',
              artist: { name: 'The Weeknd' },
              album: { id: 202, title: 'After Hours', cover_xl: 'https://dzcdn.net/afterhours.jpg' },
            },
          ],
        }),
      };
    }

    // Deezer track search for standalone single "One-Off Banger" -> only 1-track single exists
    if (u.includes('api.deezer.com/search/track') && u.toLowerCase().includes('one-off')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            {
              title: 'One-Off Banger',
              artist: { name: 'Indie Solo' },
              album: { id: 303, title: 'One-Off Banger', cover_xl: 'https://dzcdn.net/oneoff.jpg' },
            },
          ],
        }),
      };
    }

    // Deezer album detail endpoints
    if (u.endsWith('/album/101')) {
      return {
        ok: true,
        json: async () => ({
          id: 101,
          title: 'Blinding Lights',
          record_type: 'single',
          nb_tracks: 1,
          release_date: '2019-11-29',
          cover_xl: 'https://dzcdn.net/single.jpg',
          artist: { name: 'The Weeknd' },
          tracks: { data: [{ title: 'Blinding Lights' }] },
        }),
      };
    }

    if (u.endsWith('/album/202')) {
      return {
        ok: true,
        json: async () => ({
          id: 202,
          title: 'After Hours',
          record_type: 'album',
          nb_tracks: 5,
          release_date: '2020-03-20',
          cover_xl: 'https://dzcdn.net/afterhours.jpg',
          artist: { name: 'The Weeknd' },
          tracks: {
            data: [
              { title: 'Alone Again' },
              { title: 'Too Late' },
              { title: 'Blinding Lights' },
              { title: 'In Your Eyes' },
              { title: 'Save Your Tears' },
            ],
          },
        }),
      };
    }

    if (u.endsWith('/album/303')) {
      return {
        ok: true,
        json: async () => ({
          id: 303,
          title: 'One-Off Banger',
          record_type: 'single',
          nb_tracks: 1,
          release_date: '2024-01-01',
          cover_xl: 'https://dzcdn.net/oneoff.jpg',
          artist: { name: 'Indie Solo' },
          tracks: { data: [{ title: 'One-Off Banger' }] },
        }),
      };
    }

    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };

  // Import from YT Music:
  // 1) "Blinding Lights" (missing album) -> resolves to "After Hours" (skips single 101)
  // 2) "Save Your Tears" + "In Your Eyes" (same artist, missing album) -> hit artistTrackIndex in 0 HTTP calls -> 3/5 (>50%) = listened!
  // 3) "One-Off Banger" (standalone single) -> discarded!
  const summary = await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    tracks: [
      { artist: 'The Weeknd', album: '', track: 'Blinding Lights', count: 3, last_played_uts: 1700001000 },
      { artist: 'The Weeknd', album: '', track: 'Save Your Tears', count: 2, last_played_uts: 1700001100 },
      { artist: 'The Weeknd', album: '', track: 'In Your Eyes', count: 1, last_played_uts: 1700001150 },
      { artist: 'Indie Solo', album: '', track: 'One-Off Banger', count: 1, last_played_uts: 1700001200 },
    ],
    fetchImpl: deezerMockFetch,
    database: db,
  });

  assert.equal(summary.imported, 1);
  assert.equal(summary.skipped_incomplete, 0);
  assert.ok(summary.skipped_singles >= 1);

  const rows = db
    .prepare(
      `SELECT a.title, a.artist, ua.status
       FROM user_albums ua
       JOIN albums a ON a.id = ua.album_id
       WHERE ua.user_id = ?`
    )
    .all(userId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'After Hours');
  assert.equal(rows[0].status, 'listened');

  // "Save Your Tears" and "In Your Eyes" must have resolved via artistTrackIndex without extra track searches
  assert.ok(fetchCalls <= 6, `Expected <= 6 HTTP calls thanks to artistTrackIndex, got ${fetchCalls}`);
});

test('omits unknown-tracklist album with <4 distinct tracks from user_albums while preserving track history', async () => {
  const userId = createUser('carlos');
  const emptyFetch = async () => ({ ok: true, json: async () => ({ results: [], data: [] }) });

  const summary = await ingestListeningHistory({
    userId,
    source: 'spotify',
    mode: 'snapshot',
    tracks: [
      { artist: 'Obscure Band', album: 'Rare LP', track: 'Track One', count: 2, last_played_uts: 1700002000 },
    ],
    fetchImpl: emptyFetch,
    database: db,
  });

  assert.equal(summary.imported, 0);
  assert.equal(summary.skipped_incomplete, 1);
  const rows = db.prepare('SELECT status FROM user_albums WHERE user_id = ?').all(userId);
  assert.equal(rows.length, 0);
});

test('uses ListenBrainz batch lookup to resolve multiple tracks in a single HTTP POST', async () => {
  const userId = createUser('elena');
  let lbCalls = 0;
  let trackSearchCalls = 0;

  const mockFetch = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('api.listenbrainz.org/1/metadata/lookup')) {
      lbCalls += 1;
      assert.equal(options.method, 'POST');
      assert.equal(options.headers?.Authorization, 'Token lb-secret-token');
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'x-ratelimit-remaining': '25' }),
        json: async () => [
          { artist_credit_name: 'Tame Impala', recording_name: 'Let It Happen', release_name: 'Currents' },
          { artist_credit_name: 'Tame Impala', recording_name: 'Nangs', release_name: 'Currents' },
          { artist_credit_name: 'Tame Impala', recording_name: 'The Less I Know The Better', release_name: 'Currents' },
        ],
      };
    }

    if (u.includes('api.deezer.com/search/track')) {
      trackSearchCalls += 1;
      return { ok: true, json: async () => ({ data: [] }) };
    }

    if (u.includes('api.deezer.com/search/album') && u.toLowerCase().includes('currents')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ id: 505, title: 'Currents', record_type: 'album', artist: { name: 'Tame Impala' } }],
        }),
      };
    }

    if (u.endsWith('/album/505')) {
      return {
        ok: true,
        json: async () => ({
          id: 505,
          title: 'Currents',
          record_type: 'album',
          nb_tracks: 4,
          release_date: '2015-07-17',
          artist: { name: 'Tame Impala' },
          tracks: {
            data: [
              { title: 'Let It Happen' },
              { title: 'Nangs' },
              { title: 'The Moment' },
              { title: 'The Less I Know The Better' },
            ],
          },
        }),
      };
    }

    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };

  const summary = await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    listenbrainzToken: 'lb-secret-token',
    tracks: [
      { artist: 'Tame Impala', album: '', track: 'Let It Happen', count: 2, last_played_uts: 1700003000 },
      { artist: 'Tame Impala', album: '', track: 'Nangs', count: 1, last_played_uts: 1700003050 },
      { artist: 'Tame Impala', album: '', track: 'The Less I Know The Better', count: 3, last_played_uts: 1700003100 },
    ],
    fetchImpl: mockFetch,
    database: db,
  });

  assert.equal(lbCalls, 1);
  assert.equal(trackSearchCalls, 0);
  assert.equal(summary.imported, 1);
  assert.equal(summary.skipped_incomplete, 0);
});

test('prefetches Deezer artist discography when artist has >=4 tracks and fewer albums', async () => {
  const userId = createUser('david');
  let trackSearchCalls = 0;
  let itunesCalls = 0;

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('itunes.apple.com')) {
      itunesCalls += 1;
      return { ok: true, json: async () => ({ results: [] }) };
    }
    if (u.includes('api.deezer.com/search/track')) {
      trackSearchCalls += 1;
      return { ok: true, json: async () => ({ data: [] }) };
    }
    if (u.includes('api.deezer.com/search/artist') && u.toLowerCase().includes('justice')) {
      return {
        ok: true,
        json: async () => ({ data: [{ id: 777, name: 'Justice' }] }),
      };
    }
    if (u.includes('api.deezer.com/artist/777/albums')) {
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: 888, title: 'Cross', record_type: 'album' },
            { id: 889, title: 'D.A.N.C.E.', record_type: 'single' },
          ],
        }),
      };
    }
    if (u.endsWith('/album/888')) {
      return {
        ok: true,
        json: async () => ({
          id: 888,
          title: 'Cross',
          record_type: 'album',
          nb_tracks: 4,
          release_date: '2007-06-11',
          artist: { name: 'Justice' },
          tracks: {
            data: [
              { title: 'Genesis' },
              { title: 'Let There Be Light' },
              { title: 'D.A.N.C.E.' },
              { title: 'Newjack' },
            ],
          },
        }),
      };
    }
    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };

  const summary = await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    listenbrainzToken: '',
    tracks: [
      { artist: 'Justice', album: '', track: 'Genesis', count: 1, last_played_uts: 1700004000 },
      { artist: 'Justice', album: '', track: 'Let There Be Light', count: 1, last_played_uts: 1700004010 },
      { artist: 'Justice', album: '', track: 'D.A.N.C.E.', count: 1, last_played_uts: 1700004020 },
      { artist: 'Justice', album: '', track: 'Newjack', count: 1, last_played_uts: 1700004030 },
    ],
    fetchImpl: mockFetch,
    database: db,
  });

  assert.equal(trackSearchCalls, 0);
  assert.equal(itunesCalls, 0);
  assert.equal(summary.imported, 1);
  assert.equal(summary.skipped_incomplete, 0);
});

test('large import (>=150 tracks) promotes to listened, counts imported, skips unverified singles, and preserves casing on warm cache', async () => {
  const user1 = createUser('prog_user_1');
  const user2 = createUser('prog_user_2');

  // Build 155 unique missing-album tracks:
  // - 5 tracks of "Alpha Band" -> standard 5-track album "Alpha LP" (should become listened)
  // - 1 track of "Solo One" -> ListenBrainz returns unverified single "Only Single" (rejected in Phase 2, must NOT stay in user_albums)
  // - 149 filler tracks across 30 albums (each 5 tracks -> 4-5 tracks per album, verified via Deezer)
  const tracks = [];
  for (let i = 1; i <= 5; i++) {
    tracks.push({ artist: 'Alpha Band', album: '', track: `Alpha Track ${i}`, count: 1, last_played_uts: 1700100000 + i });
  }
  tracks.push({ artist: 'Solo One', album: '', track: 'Only Single', count: 1, last_played_uts: 1700100100 });
  for (let a = 1; a <= 30; a++) {
    const tCount = a === 30 ? 4 : 5;
    for (let t = 1; t <= tCount; t++) {
      tracks.push({
        artist: `Band ${a}`,
        album: '',
        track: `B${a} Track ${t}`,
        count: 1,
        last_played_uts: 1700101000 + a * 10 + t,
      });
    }
  }
  assert.equal(tracks.length, 155);

  const mockFetch = async (url, options = {}) => {
    const u = String(url);

    // ListenBrainz batch returns only the unverified single "Only Single" -> tests progressive guard + Phase 2 cleanup
    if (u.includes('api.listenbrainz.org/1/metadata/lookup')) {
      const payload = JSON.parse(options.body || '{}');
      const recs = payload.recordings || [];
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'x-ratelimit-remaining': '30' }),
        json: async () =>
          recs.map((r) =>
            r.artist_name === 'Solo One'
              ? { artist_credit_name: 'Solo One', recording_name: 'Only Single', release_name: 'Only Single' }
              : {}
          ),
      };
    }

    // Deezer artist search + discography prefetch
    if (u.includes('api.deezer.com/search/artist')) {
      const q = decodeURIComponent(u.split('q=')[1].split('&')[0]);
      if (q === 'Alpha Band') {
        return { ok: true, json: async () => ({ data: [{ id: 1000, name: 'Alpha Band' }] }) };
      }
      const m = q.match(/^Band (\d+)$/);
      if (m) {
        return { ok: true, json: async () => ({ data: [{ id: 1000 + Number(m[1]), name: q }] }) };
      }
      return { ok: true, json: async () => ({ data: [] }) };
    }

    if (u.includes('api.deezer.com/artist/') && u.includes('/albums')) {
      const artistId = Number(u.match(/artist\/(\d+)\/albums/)[1]);
      if (artistId === 1000) {
        return { ok: true, json: async () => ({ data: [{ id: 2000, title: 'Alpha LP', record_type: 'album' }] }) };
      }
      const bandNum = artistId - 1000;
      return {
        ok: true,
        json: async () => ({ data: [{ id: 2000 + bandNum, title: `Album ${bandNum}`, record_type: 'album' }] }),
      };
    }

    if (u.includes('api.deezer.com/search/album') && u.toLowerCase().includes('only')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ id: 3001, title: 'Only Single', record_type: 'single', artist: { name: 'Solo One' } }],
        }),
      };
    }

    const albumMatch = u.match(/\/album\/(\d+)$/);
    if (albumMatch) {
      const albId = Number(albumMatch[1]);
      if (albId === 2000) {
        return {
          ok: true,
          json: async () => ({
            id: 2000,
            title: 'Alpha LP',
            record_type: 'album',
            nb_tracks: 5,
            release_date: '2021-01-01',
            cover_xl: 'https://dzcdn.net/alpha.jpg',
            artist: { name: 'Alpha Band' },
            tracks: { data: [1, 2, 3, 4, 5].map((i) => ({ title: `Alpha Track ${i}` })) },
          }),
        };
      }
      if (albId === 3001) {
        return {
          ok: true,
          json: async () => ({
            id: 3001,
            title: 'Only Single',
            record_type: 'single',
            nb_tracks: 1,
            release_date: '2022-01-01',
            artist: { name: 'Solo One' },
            tracks: { data: [{ title: 'Only Single' }] },
          }),
        };
      }
      const bandNum = albId - 2000;
      return {
        ok: true,
        json: async () => ({
          id: albId,
          title: `Album ${bandNum}`,
          record_type: 'album',
          nb_tracks: 5,
          release_date: '2021-01-01',
          cover_xl: `https://dzcdn.net/alb-${bandNum}.jpg`,
          artist: { name: `Band ${bandNum}` },
          tracks: { data: [1, 2, 3, 4, 5].map((i) => ({ title: `B${bandNum} Track ${i}` })) },
        }),
      };
    }

    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };

  // Run 1: Cold cache + progressive flush (>=150 tracks)
  const run1 = await ingestListeningHistory({
    userId: user1,
    source: 'ytmusic',
    mode: 'snapshot',
    listenbrainzToken: 'lb-test-token',
    tracks,
    fetchImpl: mockFetch,
    database: db,
  });

  assert.equal(run1.imported, 31);
  assert.equal(run1.skipped_incomplete, 0);

  const user1Albums = db
    .prepare(
      `SELECT a.title, a.artist, ua.status
       FROM user_albums ua JOIN albums a ON a.id = ua.album_id
       WHERE ua.user_id = ?`
    )
    .all(user1);
  assert.equal(user1Albums.length, 31);
  assert.ok(user1Albums.every((r) => r.status === 'listened'));
  assert.ok(!user1Albums.some((r) => r.title === 'Only Single'), 'Rejected single must not remain in user_albums');
  const alpha1 = user1Albums.find((r) => r.artist === 'Alpha Band');
  assert.equal(alpha1.title, 'Alpha LP');

  // Seed a competing 20-track deluxe edition in album_tracklists_cache before Run 2
  // to ensure warm-cache re-import prefers track_album_cache (proper casing + standard 5-track album).
  const deluxeTracks = Array.from({ length: 20 }, (_, i) => (i < 5 ? `Alpha Track ${i + 1}` : `Bonus ${i + 1}`));
  db.prepare(
    `INSERT OR REPLACE INTO album_tracklists_cache (
       artist_norm, album_norm, tracks_json, cover_url, year, record_type, deezer_album_id, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
  ).run(
    'alpha band',
    'alpha lp (deluxe anniversary edition)',
    JSON.stringify(deluxeTracks),
    'https://dzcdn.net/deluxe.jpg',
    '2020',
    'album',
    '999999'
  );

  // Run 2: Warm cache on fresh user2 (Pass 1A resolves from track_album_cache + album_tracklists_cache)
  const run2 = await ingestListeningHistory({
    userId: user2,
    source: 'ytmusic',
    mode: 'snapshot',
    listenbrainzToken: '',
    tracks,
    fetchImpl: mockFetch,
    database: db,
  });

  assert.equal(run2.imported, 31);
  assert.equal(run2.skipped_incomplete, 0);

  const user2Albums = db
    .prepare(
      `SELECT a.title, a.artist, ua.status
       FROM user_albums ua JOIN albums a ON a.id = ua.album_id
       WHERE ua.user_id = ?`
    )
    .all(user2);
  assert.equal(user2Albums.length, 31);
  assert.ok(user2Albums.every((r) => r.status === 'listened'));
  const alpha2 = user2Albums.find((r) => r.artist === 'Alpha Band');
  assert.equal(alpha2.title, 'Alpha LP');
});

test('fetches full Deezer tracklist when album has >25 tracks so large OSTs promote to listened', async () => {
  const userId = createUser('ost_user');
  let fullTracksRequested = false;

  const all30 = Array.from({ length: 30 }, (_, i) => `OST Track ${i + 1}`);
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('api.deezer.com/search/album')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ id: 4040, title: 'Big OST', record_type: 'album', artist: { name: 'Composer' } }],
        }),
      };
    }
    if (u.endsWith('/album/4040')) {
      return {
        ok: true,
        json: async () => ({
          id: 4040,
          title: 'Big OST',
          record_type: 'album',
          nb_tracks: 30,
          release_date: '2023-05-01',
          artist: { name: 'Composer' },
          tracks: { data: all30.slice(0, 25).map((title) => ({ title })) },
        }),
      };
    }
    if (u.includes('/album/4040/tracks')) {
      fullTracksRequested = true;
      return {
        ok: true,
        json: async () => ({
          data: all30.map((title) => ({ title })),
        }),
      };
    }
    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };

  // Listen to 25 of 30 tracks (tracks 6..30): with 25-track truncation only 20/25 would match (or fewer);
  // with full 30-track fetch, 25/30 = 83.3% >= 80% -> listened!
  const listenedTracks = all30.slice(5).map((track, idx) => ({
    artist: 'Composer',
    album: 'Big OST',
    track,
    count: 1,
    last_played_uts: 1700200000 + idx,
  }));

  const summary = await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    tracks: listenedTracks,
    fetchImpl: mockFetch,
    database: db,
  });

  assert.equal(fullTracksRequested, true);
  assert.equal(summary.imported, 1);
  assert.equal(summary.skipped_incomplete, 0);
  const row = db.prepare('SELECT status FROM user_albums WHERE user_id = ?').get(userId);
  assert.equal(row.status, 'listened');
});

test('does not poison track_album_cache with NULL on Deezer quota error (code 4) and refreshes 25-track cached Deezer rows', async () => {
  const userId = createUser('quota_user');

  // Seed a truncated 25-track Deezer row in album_tracklists_cache
  const truncated25 = Array.from({ length: 25 }, (_, i) => `OST2 Track ${i + 1}`);
  const full30 = Array.from({ length: 30 }, (_, i) => `OST2 Track ${i + 1}`);
  db.prepare(
    `INSERT OR REPLACE INTO album_tracklists_cache (
       artist_norm, album_norm, tracks_json, cover_url, year, record_type, deezer_album_id, updated_at
     ) VALUES (?, ?, ?, NULL, '2024', 'album', '5050', datetime('now'))`
  ).run('composer two', 'big ost 2', JSON.stringify(truncated25));

  let refreshedFullTracks = false;
  const mockFetch = async (url) => {
    const u = String(url);
    // Simulate Deezer quota exceeded (code 4) for track search -> must NOT cache NULL
    if (u.includes('api.deezer.com/search/track') && u.toLowerCase().includes('rate%20limited')) {
      return { ok: true, json: async () => ({ error: { code: 4, message: 'Quota limit exceeded' } }) };
    }
    if (u.endsWith('/album/5050')) {
      return {
        ok: true,
        json: async () => ({
          id: 5050,
          title: 'Big OST 2',
          record_type: 'album',
          nb_tracks: 30,
          release_date: '2024-01-01',
          artist: { name: 'Composer Two' },
          tracks: { data: truncated25.map((title) => ({ title })) },
        }),
      };
    }
    if (u.includes('/album/5050/tracks')) {
      refreshedFullTracks = true;
      return { ok: true, json: async () => ({ data: full30.map((title) => ({ title })) }) };
    }
    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };

  await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    tracks: [
      { artist: 'Rate Limited Artist', album: '', track: 'Rate Limited Song', count: 1, last_played_uts: 1700300001 },
      ...full30.slice(5).map((track, idx) => ({
        artist: 'Composer Two',
        album: 'Big OST 2',
        track,
        count: 1,
        last_played_uts: 1700300100 + idx,
      })),
    ],
    fetchImpl: mockFetch,
    database: db,
  });

  // Rate-limited track must NOT be cached as NULL in track_album_cache
  const poisoned = db
    .prepare("SELECT * FROM track_album_cache WHERE artist_norm = 'rate limited artist'")
    .get();
  assert.equal(poisoned, undefined);

  // Truncated 25-track Deezer cache must have refreshed to 30 tracks and promoted album to listened
  assert.equal(refreshedFullTracks, true);
  const ua = db.prepare('SELECT status FROM user_albums WHERE user_id = ?').get(userId);
  assert.equal(ua.status, 'listened');
});

test('marks album listened at >=30% (>=2 distinct tracks) or >=3 distinct tracks, but ignores 1 repeated track', async () => {
  const userId = createUser('threshold_user');
  const lpTracks = Array.from({ length: 12 }, (_, i) => `LP Track ${i + 1}`);
  const epTracks = ['EP 1', 'EP 2', 'EP 3', 'EP 4', 'EP 5'];

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('api.deezer.com/search/album')) {
      if (u.toLowerCase().includes('twelve')) {
        return { ok: true, json: async () => ({ data: [{ id: 6001, title: 'Twelve LP', record_type: 'album', artist: { name: 'Thresh Band' } }] }) };
      }
      if (u.toLowerCase().includes('five')) {
        return { ok: true, json: async () => ({ data: [{ id: 6002, title: 'Five EP', record_type: 'ep', artist: { name: 'Thresh Band' } }] }) };
      }
      if (u.toLowerCase().includes('one%20hit') || u.toLowerCase().includes('one+hit')) {
        return { ok: true, json: async () => ({ data: [{ id: 6003, title: 'One Hit LP', record_type: 'album', artist: { name: 'Thresh Band' } }] }) };
      }
    }
    if (u.endsWith('/album/6001')) {
      return { ok: true, json: async () => ({ id: 6001, title: 'Twelve LP', record_type: 'album', nb_tracks: 12, artist: { name: 'Thresh Band' }, tracks: { data: lpTracks.map((title) => ({ title })) } }) };
    }
    if (u.endsWith('/album/6002')) {
      return { ok: true, json: async () => ({ id: 6002, title: 'Five EP', record_type: 'ep', nb_tracks: 5, artist: { name: 'Thresh Band' }, tracks: { data: epTracks.map((title) => ({ title })) } }) };
    }
    if (u.endsWith('/album/6003')) {
      return { ok: true, json: async () => ({ id: 6003, title: 'One Hit LP', record_type: 'album', nb_tracks: 10, artist: { name: 'Thresh Band' }, tracks: { data: Array.from({ length: 10 }, (_, i) => ({ title: `Hit ${i + 1}` })) } }) };
    }
    return { ok: true, json: async () => ({ results: [], data: [] }) };
  };

  const summary = await ingestListeningHistory({
    userId,
    source: 'spotify',
    mode: 'snapshot',
    tracks: [
      // 3 of 12 (25% but >=3 distinct) -> listened
      { artist: 'Thresh Band', album: 'Twelve LP', track: 'LP Track 1', count: 1, last_played_uts: 1700400001 },
      { artist: 'Thresh Band', album: 'Twelve LP', track: 'LP Track 2', count: 1, last_played_uts: 1700400002 },
      { artist: 'Thresh Band', album: 'Twelve LP', track: 'LP Track 3', count: 1, last_played_uts: 1700400003 },
      // 2 of 5 (40% >= 30% and >=2 distinct) -> listened
      { artist: 'Thresh Band', album: 'Five EP', track: 'EP 1', count: 1, last_played_uts: 1700400004 },
      { artist: 'Thresh Band', album: 'Five EP', track: 'EP 2', count: 1, last_played_uts: 1700400005 },
      // 1 of 10 repeated 15 times -> skipped (only 1 distinct track)
      { artist: 'Thresh Band', album: 'One Hit LP', track: 'Hit 1', count: 15, last_played_uts: 1700400006 },
    ],
    fetchImpl: mockFetch,
    database: db,
  });

  assert.equal(summary.imported, 2);
  assert.equal(summary.skipped_incomplete, 1);
  const titles = db
    .prepare('SELECT a.title FROM user_albums ua JOIN albums a ON a.id = ua.album_id WHERE ua.user_id = ? ORDER BY a.title')
    .all(userId)
    .map((r) => r.title);
  assert.deepEqual(titles, ['Five EP', 'Twelve LP']);
});
