import { Router } from 'express';
import db, {
  removeAlbumFromFavorites,
  createRecommendationNotification,
  getUserPrivacySettings,
  parsePrivacySettings,
} from '../db.js';
import { authenticateToken } from '../middleware/auth.js';
import { normalizeTrackTitle } from '../sync/normalization.js';
import { sendPushToUser, getUserDisplayName } from '../push.js';
import {
  getPersonalizedRecommendations,
  invalidateDiscoverCache,
} from '../recommendations.js';
import {
  fullSearchListCache,
  SEARCH_CACHE_TTL,
  setBoundedCache,
  schedulePopularityBackfill,
  fetchAlbumTracklistFromProviders,
  getUserScrobbledTracksForAlbum,
  fetchFullArtistResults,
  fetchFullAlbumResults,
  fetchFullSongResults,
} from '../services/musicProviders.js';

function sendRecommendationFeedbackPush({ recommenderId, listenerId, albumId, rating }) {
  const album = db.prepare('SELECT title, artist FROM albums WHERE id = ?').get(albumId);
  if (!album) return;
  const listenerName = getUserDisplayName(listenerId);
  const ratingText = rating != null ? ` y le dio ${Number(rating) / 2}★` : '';
  void sendPushToUser(recommenderId, {
    title: 'Recomendación escuchada',
    body: `${listenerName} escuchó «${album.title}» de ${album.artist}${ratingText}`,
    url: '/friends',
    tag: `rec-feedback-${albumId}`,
  });
}

const router = Router();
router.use(authenticateToken);

const VALID_STATUSES = ['to_listen', 'listened'];
const VALID_SEARCH_TYPES = ['artist', 'album', 'song'];


function normalizeRating(rawRating) {
  if (rawRating === undefined || rawRating === null || rawRating === '') return null;
  const num = Number(rawRating);
  if (!Number.isInteger(num) || num < 1 || num > 10) return NaN;
  return num;
}

function getOrderByClause(sort) {
  switch (sort) {
    case 'artist_asc':
      return 'a.artist COLLATE NOCASE ASC, a.title COLLATE NOCASE ASC';
    case 'artist_desc':
      return 'a.artist COLLATE NOCASE DESC, a.title COLLATE NOCASE ASC';
    case 'title_asc':
      return 'a.title COLLATE NOCASE ASC, a.artist COLLATE NOCASE ASC';
    case 'title_desc':
      return 'a.title COLLATE NOCASE DESC, a.artist COLLATE NOCASE ASC';
    case 'rating_desc':
      return 'COALESCE(ua.rating, -1) DESC, ua.updated_at DESC';
    case 'popularity':
    case 'popularity_desc':
      return 'COALESCE(a.popularity, -1) DESC, ua.updated_at DESC';
    case 'recent':
    default:
      return 'ua.updated_at DESC';
  }
}

function queryUserAlbums(targetUserId, { status, sort, q }) {
  let query = `
    SELECT ua.id as user_album_id, ua.*,
           a.external_id, a.source, a.title, a.artist, a.year, a.cover_url, a.popularity,
           rec.display_name as recommended_by_name,
           rec.username as recommended_by_username,
           rec.display_name as recommended_by
    FROM user_albums ua
    JOIN albums a ON a.id = ua.album_id
    LEFT JOIN users rec ON rec.id = ua.recommended_by_user_id
    WHERE ua.user_id = ?
      AND COALESCE(ua.pending_recommendation, 0) = 0
  `;
  const params = [targetUserId];

  if (status) {
    query += ' AND ua.status = ?';
    params.push(status);
  }

  if (q && q.trim()) {
    const term = `%${q.trim()}%`;
    query += ` AND (
      a.title LIKE ? OR
      a.artist LIKE ? OR
      COALESCE(ua.note, '') LIKE ? OR
      COALESCE(rec.display_name, '') LIKE ?
    )`;
    params.push(term, term, term, term);
  }

  query += ` ORDER BY ${getOrderByClause(sort)}`;
  return db.prepare(query).all(...params);
}

// Endpoints

router.get('/tracklist', async (req, res) => {
  try {
    const { artist, title, external_id, source, sync_lastfm } = req.query;
    if (!artist || !title) {
      return res.status(400).json({ error: 'artist and title are required' });
    }

    const baseTracks = await fetchAlbumTracklistFromProviders({ artist, title, external_id, source });

    let scrobbledSet = new Set();
    if (sync_lastfm === '1' || sync_lastfm === 'true') {
      const user = db.prepare('SELECT lastfm_username FROM users WHERE id = ?').get(req.user.id);
      scrobbledSet = await getUserScrobbledTracksForAlbum(
        req.user.id,
        user?.lastfm_username?.trim() || null,
        artist,
        title
      );
    }

    const tracks = baseTracks.map((t) => ({
      track_number: t.track_number,
      track_title: t.track_title,
      listened: scrobbledSet.has(normalizeTrackTitle(t.track_title)),
    }));

    res.json({
      tracks,
      lastfm_synced: scrobbledSet.size > 0,
      scrobbled_count: scrobbledSet.size,
    });
  } catch (err) {
    console.error('Tracklist endpoint error:', err);
    res.status(500).json({ error: 'Failed to fetch album tracklist' });
  }
});

router.get('/search', async (req, res) => {
  try {
    const { q, type = 'artist', page = '1', limit = '18' } = req.query;
    if (!q || !q.trim()) return res.status(400).json({ error: 'Query parameter q is required' });

    const cleanQ = q.trim();
    const searchType = VALID_SEARCH_TYPES.includes(type) ? type : 'album';
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(30, Math.max(6, parseInt(limit, 10) || 18));

    const listCacheKey = `${searchType}:::${cleanQ.toLowerCase()}`;
    const cached = fullSearchListCache.get(listCacheKey);
    let fullList;

    if (cached && Date.now() - cached.timestamp < SEARCH_CACHE_TTL) {
      fullList = cached.results;
    } else {
      if (searchType === 'artist') fullList = await fetchFullArtistResults(cleanQ);
      else if (searchType === 'song') fullList = await fetchFullSongResults(cleanQ);
      else fullList = await fetchFullAlbumResults(cleanQ);

      if (fullList.length > 0) {
        const insertStmt = db.prepare(
          'INSERT OR IGNORE INTO albums (external_id, source, title, artist, year, cover_url) VALUES (?, ?, ?, ?, ?, ?)'
        );
        db.transaction(() => {
          for (const alb of fullList) {
            insertStmt.run(
              alb.external_id,
              alb.source || 'musicbrainz',
              alb.title,
              alb.artist,
              alb.year || null,
              alb.cover_url || null
            );
          }
        })();

        setBoundedCache(fullSearchListCache, listCacheKey, { timestamp: Date.now(), results: fullList }, 150);
      }
    }

    const total = fullList.length;
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const safePage = Math.min(pageNum, totalPages);
    const offset = (safePage - 1) * limitNum;

    res.json({
      results: fullList.slice(offset, offset + limitNum),
      type: searchType,
      page: safePage,
      limit: limitNum,
      total,
      total_pages: totalPages,
    });
  } catch (err) {
    console.error('Search endpoint error:', err);
    res.status(502).json({ error: err.message || 'Failed to search albums' });
  }
});

router.get('/discover', async (req, res) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const data = await getPersonalizedRecommendations(req.user.id, { refresh });
    res.json(data);
  } catch (err) {
    console.error('Discover endpoint error:', err);
    res.status(500).json({ error: 'Failed to build recommendations' });
  }
});

router.get('/feed', (req, res) => {
  try {
    const userId = req.user.id;
    const feed = db
      .prepare(
        `
      SELECT ua.id as user_album_id, ua.status, ua.rating, ua.note, ua.updated_at,
             a.id as album_id, a.external_id, a.source, a.title, a.artist, a.year, a.cover_url,
             u.id as user_id, u.username, u.display_name, u.avatar_url, u.privacy_settings
      FROM user_albums ua
      JOIN albums a ON a.id = ua.album_id
      JOIN users u ON u.id = ua.user_id
      WHERE COALESCE(ua.pending_recommendation, 0) = 0
        AND ua.user_id IN (
          SELECT CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
          FROM friendships f
          WHERE (f.user_id = ? OR f.friend_id = ?) AND f.status = 'accepted'
        )
      ORDER BY ua.updated_at DESC
      LIMIT 40
    `
      )
      .all(userId, userId, userId);

    const visibleFeed = [];
    for (const row of feed) {
      const priv = parsePrivacySettings(row.privacy_settings);
      if (!priv.show_recent_activity) continue;
      if (row.status === 'to_listen' && !priv.show_to_listen) continue;
      const { privacy_settings: _ignored, ...cleanRow } = row;
      if (!priv.show_ratings) {
        cleanRow.rating = null;
        cleanRow.note = null;
      }
      visibleFeed.push(cleanRow);
      if (visibleFeed.length >= 20) break;
    }

    res.json(visibleFeed);
  } catch (err) {
    console.error('Error getting feed:', err);
    res.status(500).json({ error: 'Failed to get feed' });
  }
});

router.post('/', (req, res) => {
  try {
    const { external_id, source, title, artist, year, cover_url, popularity } = req.body;
    if (!external_id || !title || !artist) {
      return res.status(400).json({ error: 'external_id, title, and artist are required' });
    }

    const finalSource = source || 'musicbrainz';
    const parsedPop =
      popularity != null && Number.isFinite(Number(popularity)) && Number(popularity) >= 0
        ? Math.round(Number(popularity))
        : null;

    const popV = parsedPop != null && parsedPop > 0 ? 2 : 0;

    db.prepare(
      'INSERT OR IGNORE INTO albums (external_id, source, title, artist, year, cover_url, popularity, popularity_v) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(external_id, finalSource, title, artist, year || null, cover_url || null, parsedPop, popV);

    if (parsedPop != null && parsedPop > 0) {
      db.prepare(
        'UPDATE albums SET popularity = CASE WHEN popularity IS NULL OR popularity < ? THEN ? ELSE popularity END, popularity_v = 2 WHERE external_id = ? AND source = ?'
      ).run(parsedPop, parsedPop, external_id, finalSource);
    }

    const album = db
      .prepare('SELECT * FROM albums WHERE external_id = ? AND source = ?')
      .get(external_id, finalSource);

    res.status(201).json(album);
  } catch {
    res.status(500).json({ error: 'Failed to add album' });
  }
});

router.post('/user-albums', (req, res) => {
  try {
    const { album_id, status, rating, note, tracks } = req.body;
    const userId = req.user.id;
    if (!album_id) return res.status(400).json({ error: 'album_id is required' });

    const finalStatus = status || 'to_listen';
    if (!VALID_STATUSES.includes(finalStatus)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const parsedRating = normalizeRating(rating);
    if (Number.isNaN(parsedRating)) {
      return res.status(400).json({ error: 'Rating must be an integer between 1 and 10 or null' });
    }

    const targetAlbum = db.prepare('SELECT id, title, artist, cover_url FROM albums WHERE id = ?').get(album_id);
    if (!targetAlbum) return res.status(404).json({ error: 'Album not found' });

    const existing = db
      .prepare(
        `
      SELECT ua.id, ua.album_id, ua.status, ua.rating, ua.note, ua.recommended_by_user_id, ua.pending_recommendation
      FROM user_albums ua
      JOIN albums a ON a.id = ua.album_id
      WHERE ua.user_id = ? AND (
        ua.album_id = ? OR (
          LOWER(TRIM(a.title)) = LOWER(TRIM(?)) AND
          LOWER(TRIM(a.artist)) = LOWER(TRIM(?))
        )
      )
      LIMIT 1
    `
      )
      .get(userId, album_id, targetAlbum.title, targetAlbum.artist);

    let userAlbumId;
    let effectiveAlbumId = album_id;
    let recommenderIdToNotify = null;

    if (existing) {
      // Conservar el album_id original para no romper referencias en favorite_albums
      effectiveAlbumId = existing.album_id;
      if (targetAlbum.cover_url) {
        db.prepare('UPDATE albums SET cover_url = COALESCE(cover_url, ?) WHERE id = ?').run(
          targetAlbum.cover_url,
          effectiveAlbumId
        );
      }

      const nextRating = rating !== undefined ? parsedRating : existing.rating;
      const nextNote = note !== undefined ? (note === '' ? null : note) : existing.note;
      const preservedRecommenderId = existing.recommended_by_user_id || null;

      if (finalStatus === 'listened' && existing.status !== 'listened' && preservedRecommenderId) {
        recommenderIdToNotify = preservedRecommenderId;
      }

      db.prepare(
        `
        UPDATE user_albums SET
          status = ?, rating = ?, note = ?,
          recommended_by_user_id = ?, pending_recommendation = 0, updated_at = datetime('now')
        WHERE id = ?
      `
      ).run(finalStatus, nextRating, nextNote, preservedRecommenderId, existing.id);
      userAlbumId = existing.id;
    } else {
      const cleanNote = note !== undefined && note !== '' ? note : null;
      const info = db
        .prepare(
          `
        INSERT INTO user_albums (user_id, album_id, status, rating, note, recommended_by_user_id, pending_recommendation)
        VALUES (?, ?, ?, ?, ?, NULL, 0)
      `
        )
        .run(userId, album_id, finalStatus, parsedRating, cleanNote);
      userAlbumId = info.lastInsertRowid;
    }

    if (recommenderIdToNotify) {
      const finalRow = db.prepare('SELECT rating, note FROM user_albums WHERE id = ?').get(userAlbumId);
      const created = createRecommendationNotification({
        recommenderId: recommenderIdToNotify,
        listenerId: userId,
        albumId: effectiveAlbumId,
        rating: finalRow?.rating ?? null,
        note: finalRow?.note ?? null,
      });
      if (created) {
        sendRecommendationFeedbackPush({
          recommenderId: recommenderIdToNotify,
          listenerId: userId,
          albumId: effectiveAlbumId,
          rating: finalRow?.rating ?? null,
        });
      }
    }

    if (finalStatus !== 'listened') {
      removeAlbumFromFavorites(userId, effectiveAlbumId);
    }

    const userAlbum = db.prepare('SELECT * FROM user_albums WHERE id = ?').get(userAlbumId);
    invalidateDiscoverCache(userId);
    res.status(201).json(userAlbum);
  } catch (err) {
    console.error('Error in POST /user-albums:', err);
    res.status(500).json({ error: 'Failed to add user album' });
  }
});

router.put('/user-albums/:id', (req, res) => {
  try {
    const { status, rating, note, tracks } = req.body;
    const userId = req.user.id;
    const { id } = req.params;

    const existing = db.prepare('SELECT * FROM user_albums WHERE id = ? AND user_id = ?').get(id, userId);
    if (!existing) return res.status(404).json({ error: 'User album not found' });

    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const parsedRating = rating !== undefined ? normalizeRating(rating) : existing.rating;
    if (Number.isNaN(parsedRating)) {
      return res.status(400).json({ error: 'Rating must be an integer between 1 and 10 or null' });
    }

    const cleanNote = note !== undefined ? (note === '' ? null : note) : existing.note;
    const nextStatus = status || existing.status;
    const preservedRecommenderId = existing.recommended_by_user_id || null;

    db.prepare(
      `
      UPDATE user_albums SET
        status = ?, rating = ?, note = ?,
        recommended_by_user_id = ?, pending_recommendation = 0, updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `
    ).run(nextStatus, parsedRating, cleanNote, preservedRecommenderId, id, userId);

    if (nextStatus === 'listened' && existing.status !== 'listened' && preservedRecommenderId) {
      const created = createRecommendationNotification({
        recommenderId: preservedRecommenderId,
        listenerId: userId,
        albumId: existing.album_id,
        rating: parsedRating,
        note: cleanNote,
      });
      if (created) {
        sendRecommendationFeedbackPush({
          recommenderId: preservedRecommenderId,
          listenerId: userId,
          albumId: existing.album_id,
          rating: parsedRating,
        });
      }
    }

    if (nextStatus !== 'listened') {
      removeAlbumFromFavorites(userId, existing.album_id);
    }

    const updated = db.prepare('SELECT * FROM user_albums WHERE id = ?').get(id);
    invalidateDiscoverCache(userId);
    res.json(updated);
  } catch {
    res.status(500).json({ error: 'Failed to update user album' });
  }
});

router.delete('/user-albums/:id', (req, res) => {
  try {
    const existing = db
      .prepare('SELECT id, album_id FROM user_albums WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user.id);

    if (!existing) return res.status(404).json({ error: 'User album not found' });

    db.prepare('DELETE FROM user_albums WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
    removeAlbumFromFavorites(req.user.id, existing.album_id);

    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Failed to delete user album' });
  }
});

router.get('/user-albums', (req, res) => {
  try {
    const rows = queryUserAlbums(req.user.id, req.query);
    schedulePopularityBackfill(req.user.id);
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to get user albums' });
  }
});

router.get('/user-albums/user/:userId', (req, res) => {
  try {
    const currentUserId = req.user.id;
    const targetUserId = parseInt(req.params.userId, 10);

    const friendship = db
      .prepare(
        `
      SELECT id FROM friendships
      WHERE ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))
        AND status = 'accepted'
    `
      )
      .get(currentUserId, targetUserId, targetUserId, currentUserId);

    if (!friendship) {
      return res.status(403).json({ error: 'You must be friends to view their albums' });
    }

    const priv = getUserPrivacySettings(targetUserId);
    let rows = queryUserAlbums(targetUserId, req.query);
    if (!priv.show_to_listen) {
      rows = rows.filter((r) => r.status !== 'to_listen');
    }
    if (!priv.show_ratings) {
      rows = rows.map((r) => ({ ...r, rating: null, note: null }));
    }
    schedulePopularityBackfill(targetUserId);
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to get user albums' });
  }
});

router.post('/recommend', (req, res) => {
  try {
    const { album_id, friend_id } = req.body;
    const userId = req.user.id;

    if (!album_id || !friend_id) {
      return res.status(400).json({ error: 'album_id y friend_id son requeridos' });
    }

    const friendship = db
      .prepare(
        `
      SELECT id FROM friendships
      WHERE ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))
        AND status = 'accepted'
    `
      )
      .get(userId, friend_id, friend_id, userId);

    if (!friendship) {
      return res.status(403).json({ error: 'Solo puedes recomendar álbumes a amigos' });
    }

    const album = db.prepare('SELECT id, title, artist FROM albums WHERE id = ?').get(album_id);
    if (!album) return res.status(404).json({ error: 'Álbum no encontrado' });

    const existingForFriend = db
      .prepare(
        `
      SELECT ua.id, ua.status
      FROM user_albums ua
      JOIN albums a ON a.id = ua.album_id
      WHERE ua.user_id = ?
        AND (
          ua.album_id = ?
          OR (
            LOWER(TRIM(a.title)) = LOWER(TRIM(?))
            AND LOWER(TRIM(a.artist)) = LOWER(TRIM(?))
          )
        )
    `
      )
      .get(friend_id, album_id, album.title, album.artist);

    if (existingForFriend?.status === 'listened') {
      return res.status(400).json({ error: 'Este usuario ya ha escuchado este álbum' });
    }

    if (existingForFriend) {
      db.prepare(
        `UPDATE user_albums
         SET recommended_by_user_id = ?, pending_recommendation = 1, updated_at = datetime('now')
         WHERE id = ?`
      ).run(userId, existingForFriend.id);
    } else {
      db.prepare(
        `INSERT INTO user_albums (user_id, album_id, status, recommended_by_user_id, pending_recommendation)
         VALUES (?, ?, 'to_listen', ?, 1)`
      ).run(friend_id, album_id, userId);
    }

    const senderName = getUserDisplayName(userId);
    void sendPushToUser(friend_id, {
      title: 'Nueva recomendación',
      body: `${senderName} te ha recomendado «${album.title}» de ${album.artist}`,
      url: '/friends',
      tag: `rec-received-${album.id}`,
    });

    res.json({ success: true, message: 'Álbum recomendado con éxito' });
  } catch (err) {
    console.error('Error in POST /recommend:', err);
    res.status(500).json({ error: 'Failed to recommend album' });
  }
});

export default router;
