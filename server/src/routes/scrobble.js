import { Router } from 'express';
import db from '../db.js';
import { ingestListeningHistory, ingestSingleScrobble } from '../historySync.js';

const MIN_DURATION_MS = 30000;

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

  function findUserByToken(req) {
    const token = extractToken(req);
    if (!token) return null;
    return database
      .prepare('SELECT id, username FROM users WHERE scrobble_token = ?')
      .get(token);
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
      if (parsedTracks.length === 1) {
        const one = parsedTracks[0];
        await ingestSingleScrobble({
          userId: user.id,
          artist: one.artist,
          album: one.album,
          track: one.track,
          uts: one.last_played_uts,
          fetchImpl,
          database,
        });
      } else {
        await ingestListeningHistory({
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

      return res.json({ status: 'ok', accepted: parsedTracks.length });
    } catch (err) {
      console.error('Scrobble submit error:', err);
      return res.status(500).json({ code: 500, error: 'Failed to save scrobble' });
    }
  });

  return router;
}

export default createScrobbleRouter();
