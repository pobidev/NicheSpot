import { randomBytes } from 'crypto';
import { Router } from 'express';
import db, {
  MAX_FAVORITE_ALBUMS,
  MAX_FAVORITE_TRACKS,
  resolveFavoriteAlbums,
  resolveFavoriteTracks,
  parsePrivacySettings,
  cleanupUserSingles,
} from '../db.js';
import { authenticateToken } from '../middleware/auth.js';
import {
  normalizeMusicText,
  normalizeTrackTitle,
  getSyncJob,
  startSyncJob,
  ingestListeningHistory,
  runLastfmBackgroundSync,
} from '../historySync.js';

export { normalizeMusicText, normalizeTrackTitle };

const router = Router();
router.use(authenticateToken);

const ALLOWED_IMPORT_SOURCES = new Set(['spotify', 'ytmusic', 'apple_music', 'csv', 'import']);
const MAX_IMPORT_TRACKS = 50000;

function sanitizeAvatarUrl(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  if (trimmed.length > 90000) {
    return { error: 'La imagen es demasiado grande. Elige una más ligera.' };
  }

  const isHttp = /^https?:\/\/.+/i.test(trimmed);
  const isDataImage = /^data:image\/(jpeg|jpg|png|webp|gif);base64,[a-z0-9+/=]+$/i.test(trimmed);

  if (!isHttp && !isDataImage) {
    return { error: 'Formato de imagen no válido. Usa una foto o URL http/https.' };
  }

  return trimmed;
}

function sanitizeOptionalCoverUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 90000) return null;
  if (
    /^https?:\/\/.+/i.test(trimmed) ||
    /^data:image\/(jpeg|jpg|png|webp|gif);base64,[a-z0-9+/=]+$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return null;
}

function generateScrobbleToken() {
  return randomBytes(16).toString('hex');
}

router.get('/', (req, res) => {
  try {
    const userId = req.user.id;

    const user = db
      .prepare(
        `SELECT id, username, display_name, lastfm_username, avatar_url, privacy_settings, created_at,
                last_scrobble_at, last_scrobble_track,
                CASE WHEN scrobble_token IS NOT NULL THEN 1 ELSE 0 END AS has_scrobble_token
         FROM users WHERE id = ?`
      )
      .get(userId);

    if (!user) return res.status(404).json({ error: 'User not found' });

    const counts = db
      .prepare(
        `SELECT
          SUM(CASE WHEN status = 'listened' THEN 1 ELSE 0 END) AS listened_count,
          SUM(CASE WHEN status = 'to_listen' THEN 1 ELSE 0 END) AS to_listen_count
        FROM user_albums
        WHERE user_id = ? AND COALESCE(pending_recommendation, 0) = 0`
      )
      .get(userId);

    const friendsCount = db
      .prepare(
        "SELECT COUNT(*) as count FROM friendships WHERE (user_id = ? OR friend_id = ?) AND status = 'accepted'"
      )
      .get(userId, userId).count;

    res.json({
      ...user,
      privacy_settings: parsePrivacySettings(user.privacy_settings),
      has_scrobble_token: Boolean(user.has_scrobble_token),
      favorite_albums: resolveFavoriteAlbums(userId),
      favorite_tracks: resolveFavoriteTracks(userId),
      listened_count: counts?.listened_count || 0,
      to_listen_count: counts?.to_listen_count || 0,
      friends_count: friendsCount,
    });
  } catch {
    res.status(500).json({ error: 'Failed to get profile' });
  }
});

router.put('/', (req, res) => {
  try {
    const userId = req.user.id;
    const { display_name, lastfm_username, avatar_url, privacy_settings } = req.body;

    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!current) return res.status(404).json({ error: 'User not found' });

    const cleanAvatar = sanitizeAvatarUrl(avatar_url);
    if (cleanAvatar && typeof cleanAvatar === 'object' && cleanAvatar.error) {
      return res.status(400).json({ error: cleanAvatar.error });
    }

    const nextPrivacy =
      privacy_settings !== undefined
        ? JSON.stringify(
            parsePrivacySettings({
              ...parsePrivacySettings(current.privacy_settings),
              ...(privacy_settings && typeof privacy_settings === 'object' ? privacy_settings : {}),
            })
          )
        : current.privacy_settings || '{}';

    db.prepare(
      'UPDATE users SET display_name = ?, lastfm_username = ?, avatar_url = ?, privacy_settings = ? WHERE id = ?'
    ).run(
      display_name !== undefined ? display_name : current.display_name,
      lastfm_username !== undefined ? lastfm_username : current.lastfm_username,
      cleanAvatar !== undefined ? cleanAvatar : current.avatar_url,
      nextPrivacy,
      userId
    );

    const updated = db
      .prepare(
        `SELECT id, username, display_name, lastfm_username, avatar_url, privacy_settings, created_at,
                last_scrobble_at, last_scrobble_track,
                CASE WHEN scrobble_token IS NOT NULL THEN 1 ELSE 0 END AS has_scrobble_token
         FROM users WHERE id = ?`
      )
      .get(userId);

    res.json({
      ...updated,
      privacy_settings: parsePrivacySettings(updated.privacy_settings),
      has_scrobble_token: Boolean(updated.has_scrobble_token),
      favorite_albums: resolveFavoriteAlbums(userId),
      favorite_tracks: resolveFavoriteTracks(userId),
    });
  } catch {
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

router.put('/favorites', (req, res) => {
  try {
    const userId = req.user.id;
    const { album_ids } = req.body;

    if (!Array.isArray(album_ids)) {
      return res.status(400).json({ error: 'album_ids must be an array' });
    }

    const uniqueIds = [...new Set(album_ids.map(Number).filter(Boolean))].slice(0, MAX_FAVORITE_ALBUMS);

    if (uniqueIds.length > 0) {
      const placeholders = uniqueIds.map(() => '?').join(',');
      const validRows = db
        .prepare(
          `SELECT album_id
           FROM user_albums
           WHERE user_id = ?
             AND status = 'listened'
             AND COALESCE(pending_recommendation, 0) = 0
             AND album_id IN (${placeholders})`
        )
        .all(userId, ...uniqueIds);

      const validSet = new Set(validRows.map((r) => Number(r.album_id)));
      const filtered = uniqueIds.filter((id) => validSet.has(id));

      db.prepare('UPDATE users SET favorite_albums = ? WHERE id = ?').run(
        JSON.stringify(filtered),
        userId
      );
    } else {
      db.prepare("UPDATE users SET favorite_albums = '[]' WHERE id = ?").run(userId);
    }

    res.json({ favorite_albums: resolveFavoriteAlbums(userId) });
  } catch (err) {
    console.error('Error updating favorites:', err);
    res.status(500).json({ error: 'Failed to update favorites' });
  }
});

router.get('/favorite-tracks', (req, res) => {
  try {
    res.json({ favorite_tracks: resolveFavoriteTracks(req.user.id) });
  } catch (err) {
    console.error('Error fetching favorite tracks:', err);
    res.status(500).json({ error: 'Failed to get favorite tracks' });
  }
});

router.put('/favorite-tracks', (req, res) => {
  try {
    const userId = req.user.id;
    const rawTracks = req.body?.tracks;

    if (!Array.isArray(rawTracks)) {
      return res.status(400).json({ error: 'tracks must be an array' });
    }

    const cleaned = [];
    const seen = new Set();

    for (const item of rawTracks) {
      const title = String(item?.track_title ?? item?.title ?? '').trim();
      const artist = String(item?.artist_name ?? item?.artist ?? '').trim();
      if (!title || !artist) continue;

      const dedupKey = `${normalizeTrackTitle(title)}:::${normalizeMusicText(artist)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const albumTitle = String(item?.album_title ?? item?.album ?? '').trim() || null;
      const coverUrl = sanitizeOptionalCoverUrl(item?.cover_url);

      cleaned.push({
        track_title: title,
        artist_name: artist,
        album_title: albumTitle,
        cover_url: coverUrl,
      });

      if (cleaned.length >= MAX_FAVORITE_TRACKS) break;
    }

    const deleteAll = db.prepare('DELETE FROM favorite_tracks WHERE user_id = ?');
    const insertTrack = db.prepare(
      `INSERT INTO favorite_tracks (user_id, position, track_title, artist_name, album_title, cover_url)
       VALUES (?, ?, ?, ?, ?, ?)`
    );

    db.transaction(() => {
      deleteAll.run(userId);
      cleaned.forEach((track, idx) => {
        insertTrack.run(
          userId,
          idx + 1,
          track.track_title,
          track.artist_name,
          track.album_title,
          track.cover_url
        );
      });
    })();

    res.json({ favorite_tracks: resolveFavoriteTracks(userId) });
  } catch (err) {
    console.error('Error updating favorite tracks:', err);
    res.status(500).json({ error: 'Failed to update favorite tracks' });
  }
});

router.get('/sync-status', (req, res) => {
  const job = getSyncJob(req.user.id);
  const hasListenbrainzTurbo = Boolean(process.env.LISTENBRAINZ_TOKEN);
  res.json(
    job
      ? { ...job, has_listenbrainz_turbo: hasListenbrainzTurbo }
      : { status: 'idle', has_listenbrainz_turbo: hasListenbrainzTurbo }
  );
});

router.post('/cleanup-singles', (req, res) => {
  try {
    const result = cleanupUserSingles(req.user.id);
    res.json({ success: true, removed: result.removed || 0 });
  } catch {
    res.status(500).json({ error: 'Failed to clean up singles' });
  }
});

router.get('/sync-lastfm/status', (req, res) => {
  const job = getSyncJob(req.user.id);
  res.json(job || { status: 'idle' });
});

router.post('/sync-lastfm', (req, res) => {
  try {
    const userId = req.user.id;
    const user = db.prepare('SELECT lastfm_username FROM users WHERE id = ?').get(userId);

    if (!user?.lastfm_username) {
      return res.status(400).json({ error: 'Last.fm username not set. Update your profile first.' });
    }

    const apiKey = process.env.LASTFM_API_KEY;
    if (!apiKey) {
      return res.status(400).json({ error: 'LASTFM_API_KEY not configured on the server' });
    }

    const { alreadyRunning, job } = startSyncJob(
      userId,
      'lastfm',
      'Iniciando sincronización con Last.fm...'
    );
    if (alreadyRunning) {
      return res.status(202).json({ started: true, already_running: true, job });
    }

    setImmediate(() => {
      runLastfmBackgroundSync(userId, user.lastfm_username.trim(), apiKey);
    });

    res.status(202).json({ started: true, job });
  } catch (err) {
    console.error('Last.fm sync trigger error:', err);
    res.status(500).json({ error: 'Failed to start Last.fm sync' });
  }
});

router.post('/import-history', (req, res) => {
  try {
    const userId = req.user.id;
    const rawSource = String(req.body?.source || 'import').toLowerCase().trim();
    const source = ALLOWED_IMPORT_SOURCES.has(rawSource) ? rawSource : 'import';
    const tracks = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
    const albums = Array.isArray(req.body?.albums) ? req.body.albums : [];

    if (tracks.length === 0 && albums.length === 0) {
      return res.status(400).json({ error: 'No se encontraron canciones ni álbumes válidos en el archivo.' });
    }

    if (tracks.length > MAX_IMPORT_TRACKS) {
      return res.status(400).json({ error: `Límite máximo de ${MAX_IMPORT_TRACKS} canciones por importación.` });
    }

    const { alreadyRunning, job } = startSyncJob(userId, source, 'Iniciando importación...');
    if (alreadyRunning) {
      return res.status(202).json({ started: true, already_running: true, job });
    }

    setImmediate(async () => {
      try {
        await ingestListeningHistory({
          userId,
          source,
          mode: 'snapshot',
          tracks,
          albums,
          job,
        });
      } catch (err) {
        console.error('Background history import error:', err);
        job.status = 'error';
        job.finished_at = Date.now();
        job.error = err.message || 'Error al importar historial';
        job.message = job.error;
      }
    });

    res.status(202).json({ started: true, job });
  } catch (err) {
    console.error('Import history trigger error:', err);
    res.status(500).json({ error: 'Failed to start history import' });
  }
});

router.get('/scrobble-token', (req, res) => {
  try {
    const userId = req.user.id;
    const row = db
      .prepare('SELECT scrobble_token, last_scrobble_at, last_scrobble_track FROM users WHERE id = ?')
      .get(userId);
    if (!row) return res.status(404).json({ error: 'User not found' });

    let token = row.scrobble_token;
    if (!token) {
      token = generateScrobbleToken();
      db.prepare('UPDATE users SET scrobble_token = ? WHERE id = ?').run(token, userId);
    }

    res.json({
      token,
      last_scrobble_at: row.last_scrobble_at || null,
      last_scrobble_track: row.last_scrobble_track || null,
    });
  } catch (err) {
    console.error('Scrobble token error:', err);
    res.status(500).json({ error: 'Failed to get scrobble token' });
  }
});

router.post('/scrobble-token/regenerate', (req, res) => {
  try {
    const userId = req.user.id;
    const token = generateScrobbleToken();
    db.prepare('UPDATE users SET scrobble_token = ? WHERE id = ?').run(token, userId);
    res.json({ token });
  } catch (err) {
    console.error('Regenerate scrobble token error:', err);
    res.status(500).json({ error: 'Failed to regenerate scrobble token' });
  }
});

export default router;
