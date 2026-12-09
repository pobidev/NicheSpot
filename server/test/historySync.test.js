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

  // First import (Spotify): 1 of 2 tracks of In Rainbows -> partially_listened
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
  assert.equal(first.imported, 1);
  assert.equal(first.partially_listened, 1);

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

  // Second platform (YT Music, missing album) plays remaining tracks to reach >=80% (4 of 5) -> promotes to listened without duplicating
  await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    tracks: [
      { artist: 'Radiohead', album: '', track: 'Nude', count: 2, last_played_uts: 1700000200 },
      { artist: 'Radiohead', album: 'In Rainbows', track: 'Bodysnatchers', count: 1, last_played_uts: 1700000210 },
      { artist: 'Radiohead', album: 'In Rainbows', track: 'Weird Fishes/Arpeggi', count: 1, last_played_uts: 1700000220 },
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
  // 2) "Save Your Tears" (same artist, missing album) -> hits artistTrackIndex in 0 HTTP calls!
  // 3) "One-Off Banger" (standalone single) -> discarded!
  const summary = await ingestListeningHistory({
    userId,
    source: 'ytmusic',
    mode: 'snapshot',
    tracks: [
      { artist: 'The Weeknd', album: '', track: 'Blinding Lights', count: 3, last_played_uts: 1700001000 },
      { artist: 'The Weeknd', album: '', track: 'Save Your Tears', count: 2, last_played_uts: 1700001100 },
      { artist: 'Indie Solo', album: '', track: 'One-Off Banger', count: 1, last_played_uts: 1700001200 },
    ],
    fetchImpl: deezerMockFetch,
    database: db,
  });

  assert.equal(summary.imported, 1);
  assert.equal(summary.partially_listened, 1);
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
  assert.equal(rows[0].status, 'partially_listened');

  // "Save Your Tears" must have resolved via artistTrackIndex without triggering another track search
  assert.ok(fetchCalls <= 6, `Expected <= 6 HTTP calls thanks to artistTrackIndex, got ${fetchCalls}`);
});

test('marks unknown-tracklist album with <4 distinct tracks as partially_listened', async () => {
  const userId = createUser('carlos');
  const emptyFetch = async () => ({ ok: true, json: async () => ({ results: [], data: [] }) });

  await ingestListeningHistory({
    userId,
    source: 'spotify',
    mode: 'snapshot',
    tracks: [
      { artist: 'Obscure Band', album: 'Rare LP', track: 'Track One', count: 2, last_played_uts: 1700002000 },
    ],
    fetchImpl: emptyFetch,
    database: db,
  });

  const rows = db.prepare('SELECT status FROM user_albums WHERE user_id = ?').all(userId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'partially_listened');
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
      { artist: 'Tame Impala', album: '', track: 'The Less I Know The Better', count: 3, last_played_uts: 1700003100 },
    ],
    fetchImpl: mockFetch,
    database: db,
  });

  assert.equal(lbCalls, 1);
  assert.equal(trackSearchCalls, 0);
  assert.equal(summary.imported, 1);
  assert.equal(summary.partially_listened, 1);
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
  assert.equal(summary.partially_listened, 0);
});
