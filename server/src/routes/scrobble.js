import { Router } from 'express';
import db, { parsePrivacySettings } from '../db.js';
import { ingestListeningHistory, ingestSingleScrobble } from '../historySync.js';
import { invalidateDiscoverCache } from '../recommendations.js';

const MIN_DURATION_MS = 30000;
const NOW_PLAYING_TTL_MS = 10 * 60 * 1000;

function extractToken(req) {
  const auth = String(req.headers.authorization || '').trim();
  const match = auth.match(/^(?:Token|Bearer)\s+(.+)$/i);
  if (match) return match[1].trim();
  if (typeof req.query?.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return '';
}

export function createScrobbleRouter({ database = db, fetchImpl = fetch } = {}) {
  const router = Router();
  const nowPlayingByUser = new Map(); // userId -> { item, ts }

  function findUserByToken(req) {
    const token = extractToken(req);
    if (!token) return null;
    return database
      .prepare('SELECT id, username, privacy_settings FROM users WHERE scrobble_token = ?')
      .get(token);
  }

  function resolveReadableUser(req) {
    const byToken = findUserByToken(req);
    if (byToken) return { user: byToken, authorized: true };
    const uname = String(req.params?.username || '').trim();
    if (!uname) return { user: null, authorized: false };
    const byName = database
      .prepare('SELECT id, username, privacy_settings FROM users WHERE LOWER(username) = LOWER(?)')
      .get(uname);
    if (!byName) return { user: null, authorized: false };
    const privacy = parsePrivacySettings(byName.privacy_settings);
    return { user: byName, authorized: Boolean(privacy.show_recent_activity) };
  }

  router.get('/1/validate-token', (req, res) => {
    const user = findUserByToken(req);
    if (!user) {
      return res.status(401).json({
        code: 401,
        message: 'Invalid token.',
        valid: false,
      });
    }
    return res.json({
      code: 200,
      message: 'Token valid.',
      valid: true,
      user_name: user.username,
    });
  });

  router.post('/1/submit-listens', async (req, res) => {
    const user = findUserByToken(req);
    if (!user) {
      return res.status(401).json({ code: 401, error: 'Invalid scrobble token' });
    }

    const { listen_type: listenType, payload } = req.body || {};
    if (listenType === 'playing_now') {
      const firstMeta = Array.isArray(payload) ? payload[0]?.track_metadata : null;
      if (firstMeta?.artist_name && firstMeta?.track_name) {
        nowPlayingByUser.set(Number(user.id), {
          ts: Date.now(),
          item: {
            playing_now: true,
            track_metadata: {
              artist_name: String(firstMeta.artist_name),
              track_name: String(firstMeta.track_name),
              ...(firstMeta.release_name ? { release_name: String(firstMeta.release_name) } : {}),
            },
          },
        });
      }
      return res.json({ status: 'ok' });
    }

    if (!Array.isArray(payload) || payload.length === 0) {
      return res.status(400).json({ code: 400, error: 'payload must be a non-empty array' });
    }

    const parsedTracks = [];
    for (const item of payload.slice(0, 500)) {
      const meta = item?.track_metadata || {};
      const info = meta?.additional_info || {};

      const durationMs = Number(info.duration_ms ?? (info.duration ? Number(info.duration) * 1000 : 0));
      if (durationMs > 0 && durationMs < MIN_DURATION_MS) continue;

      const artist = String(meta.artist_name || '').trim();
      const track = String(meta.track_name || '').trim();
      const album = String(meta.release_name || '').trim();
      if (!artist || !track) continue;

      const uts = Math.floor(Number(item.listened_at) || Date.now() / 1000);
      parsedTracks.push({ artist, album, track, count: 1, last_played_uts: uts });
    }

    if (parsedTracks.length === 0) {
      return res.json({ status: 'ok', accepted: 0 });
    }

    try {
      let summary = null;
      if (parsedTracks.length === 1) {
        const one = parsedTracks[0];
        summary = await ingestSingleScrobble({
          userId: user.id,
          artist: one.artist,
          album: one.album,
          track: one.track,
          uts: one.last_played_uts,
          fetchImpl,
          database,
        });
      } else {
        summary = await ingestListeningHistory({
          userId: user.id,
          source: 'scrobble',
          mode: 'incremental',
          tracks: parsedTracks,
          fetchImpl,
          database,
        });
        const latest = parsedTracks[parsedTracks.length - 1];
        database
          .prepare("UPDATE users SET last_scrobble_at = datetime('now'), last_scrobble_track = ? WHERE id = ?")
          .run(`${latest.artist} — ${latest.track}`, user.id);
      }

      if (summary && Number(summary.imported || 0) > 0) {
        invalidateDiscoverCache(user.id);
      }

      return res.json({ status: 'ok', accepted: parsedTracks.length });
    } catch (err) {
      console.error('Scrobble submit error:', err);
      return res.status(500).json({ code: 500, error: 'Failed to save scrobble' });
    }
  });

  // ListenBrainz-compatible read endpoints queried by Pano Scrobbler / Web Scrobbler
  router.get('/1/user/:username/listens', (req, res) => {
    const { user, authorized } = resolveReadableUser(req);
    if (!user) return res.status(404).json({ code: 404, error: 'User not found' });
    if (!authorized) return res.status(403).json({ code: 403, error: 'Listening activity is private' });

    const count = Math.min(100, Math.max(1, parseInt(req.query.count, 10) || 25));
    const maxTs = parseInt(req.query.max_ts, 10);
    const minTs = parseInt(req.query.min_ts, 10);

    let sql = `
      SELECT artist_norm, album_norm, track_title, last_played_uts
      FROM user_lastfm_tracks
      WHERE user_id = ? AND last_played_uts > 0
    `;
    const params = [user.id];
    if (Number.isFinite(maxTs) && maxTs > 0) {
      sql += ' AND last_played_uts < ?';
      params.push(maxTs);
    }
    if (Number.isFinite(minTs) && minTs > 0) {
      sql += ' AND last_played_uts > ?';
      params.push(minTs);
    }
    sql += ' ORDER BY last_played_uts DESC LIMIT ?';
    params.push(count);

    const rows = database.prepare(sql).all(...params);
    const listens = rows.map((r) => ({
      listened_at: Number(r.last_played_uts),
      user_name: user.username,
      track_metadata: {
        artist_name: r.artist_norm,
        track_name: r.track_title,
        ...(r.album_norm ? { release_name: r.album_norm } : {}),
      },
    }));

    return res.json({
      payload: {
        count: listens.length,
        latest_listen_ts: listens[0]?.listened_at || 0,
        oldest_listen_ts: listens[listens.length - 1]?.listened_at || 0,
        user_id: user.username,
        listens,
      },
    });
  });

  router.get('/1/user/:username/listen-count', (req, res) => {
    const { user, authorized } = resolveReadableUser(req);
    if (!user) return res.status(404).json({ code: 404, error: 'User not found' });
    if (!authorized) return res.status(403).json({ code: 403, error: 'Listening activity is private' });

    const row = database
      .prepare('SELECT COALESCE(SUM(play_count), 0) as total FROM user_lastfm_tracks WHERE user_id = ?')
      .get(user.id);

    return res.json({
      payload: {
        count: Number(row?.total || 0),
      },
    });
  });

  router.get('/1/user/:username/playing-now', (req, res) => {
    const { user, authorized } = resolveReadableUser(req);
    if (!user) return res.status(404).json({ code: 404, error: 'User not found' });
    if (!authorized) return res.status(403).json({ code: 403, error: 'Listening activity is private' });

    const entry = nowPlayingByUser.get(Number(user.id));
    const isFresh = entry && Date.now() - entry.ts < NOW_PLAYING_TTL_MS;
    const listens = isFresh ? [entry.item] : [];

    return res.json({
      payload: {
        count: listens.length,
        playing_now: isFresh,
        user_id: user.username,
        listens,
      },
    });
  });

  return router;
}

export default createScrobbleRouter();
