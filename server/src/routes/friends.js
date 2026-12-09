import { Router } from 'express';
import db, {
  resolveFavoriteAlbums,
  resolveFavoriteTracks,
  parsePrivacySettings,
  getUserPrivacySettings,
} from '../db.js';
import { authenticateToken } from '../middleware/auth.js';
import { sendPushToUser, getUserDisplayName } from '../push.js';
import { normalizeSearchText, canonicalAlbumTitle } from '../search.js';

export function computeMusicalAffinity(myAlbums = [], friendAlbums = []) {
  if (!Array.isArray(myAlbums) || !Array.isArray(friendAlbums)) {
    return { affinity_score: 0, common_albums_count: 0 };
  }
  if (myAlbums.length === 0 || friendAlbums.length === 0) {
    return { affinity_score: 0, common_albums_count: 0 };
  }

  const keyFor = (a) => `${normalizeSearchText(a.artist)}:::${canonicalAlbumTitle(a.title)}`;
  const myMap = new Map();
  const myArtists = new Set();
  for (const a of myAlbums) {
    const k = keyFor(a);
    if (k !== ':::') myMap.set(k, a.rating != null ? Number(a.rating) : null);
    const art = normalizeSearchText(a.artist);
    if (art && art !== 'various artists') myArtists.add(art);
  }

  const friendKeys = new Set();
  const friendArtists = new Set();
  let commonAlbums = 0;
  let ratingSimSum = 0;
  let ratedCommon = 0;

  for (const a of friendAlbums) {
    const k = keyFor(a);
    if (k !== ':::' && !friendKeys.has(k)) {
      friendKeys.add(k);
      if (myMap.has(k)) {
        commonAlbums += 1;
        const myR = myMap.get(k);
        const frR = a.rating != null ? Number(a.rating) : null;
        if (myR != null && frR != null) {
          ratingSimSum += Math.max(0, 1 - Math.abs(myR - frR) / 9);
          ratedCommon += 1;
        }
      }
    }
    const art = normalizeSearchText(a.artist);
    if (art && art !== 'various artists') friendArtists.add(art);
  }

  let commonArtists = 0;
  for (const art of friendArtists) {
    if (myArtists.has(art)) commonArtists += 1;
  }

  const minAlbumPool = Math.max(1, Math.min(myMap.size, friendKeys.size));
  const minArtistPool = Math.max(1, Math.min(myArtists.size, friendArtists.size));

  // Overlap coefficient (Szymkiewicz–Simpson) handles asymmetric library sizes gracefully
  const albumOverlap = Math.min(1, commonAlbums / minAlbumPool);
  const artistOverlap = Math.min(1, commonArtists / minArtistPool);

  let rawScore;
  if (ratedCommon > 0) {
    const ratingSim = ratingSimSum / ratedCommon;
    rawScore = albumOverlap * 0.45 + artistOverlap * 0.35 + ratingSim * 0.2;
  } else {
    rawScore = albumOverlap * 0.55 + artistOverlap * 0.45;
  }

  return {
    affinity_score: Math.max(0, Math.min(100, Math.round(rawScore * 100))),
    common_albums_count: commonAlbums,
  };
}

const router = Router();
router.use(authenticateToken);

function canViewFriendData(currentUserId, targetUserId) {
  if (Number(currentUserId) === Number(targetUserId)) return true;
  const friendship = db
    .prepare(
      `SELECT id FROM friendships
       WHERE ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))
         AND status = 'accepted'`
    )
    .get(currentUserId, targetUserId, targetUserId, currentUserId);
  return Boolean(friendship);
}

router.get('/', (req, res) => {
  try {
    const userId = req.user.id;
    const friends = db.prepare(`
      SELECT f.id,
        CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END as friend_user_id,
        u.username, u.display_name, u.avatar_url, u.privacy_settings
      FROM friendships f
      JOIN users u ON u.id = CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
      WHERE (f.user_id = ? OR f.friend_id = ?) AND f.status = 'accepted'
    `).all(userId, userId, userId, userId);

    const friendIds = friends.map((f) => Number(f.friend_user_id));
    const albumsByUser = new Map();

    if (friendIds.length > 0) {
      const allIds = [Number(userId), ...friendIds];
      const placeholders = allIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT ua.user_id, ua.rating, a.artist, a.title
           FROM user_albums ua
           JOIN albums a ON a.id = ua.album_id
           WHERE ua.user_id IN (${placeholders})
             AND ua.status = 'listened'
             AND COALESCE(ua.pending_recommendation, 0) = 0`
        )
        .all(...allIds);

      for (const r of rows) {
        const uid = Number(r.user_id);
        if (!albumsByUser.has(uid)) albumsByUser.set(uid, []);
        albumsByUser.get(uid).push(r);
      }
    }

    const myAlbums = albumsByUser.get(Number(userId)) || [];

    res.json(friends.map((f) => {
      const friendAlbums = albumsByUser.get(Number(f.friend_user_id)) || [];
      const { affinity_score, common_albums_count } = computeMusicalAffinity(myAlbums, friendAlbums);
      const privacy = parsePrivacySettings(f.privacy_settings);
      return {
        id: f.friend_user_id,
        friendship_id: f.id,
        username: f.username,
        display_name: f.display_name,
        avatar_url: f.avatar_url || null,
        privacy_settings: privacy,
        affinity_score,
        common_albums_count,
        friend_listened_count: friendAlbums.length,
        user: {
          id: f.friend_user_id,
          username: f.username,
          display_name: f.display_name,
          avatar_url: f.avatar_url || null,
        },
      };
    }));
  } catch {
    res.status(500).json({ error: 'Failed to get friends' });
  }
});

router.get('/pending', (req, res) => {
  try {
    const userId = req.user.id;
    const pending = db.prepare(`
      SELECT f.id, f.created_at, u.id as user_id, u.username, u.display_name, u.avatar_url
      FROM friendships f
      JOIN users u ON u.id = f.user_id
      WHERE f.friend_id = ? AND f.status = 'pending'
    `).all(userId);

    res.json(pending.map((p) => ({
      id: p.id,
      created_at: p.created_at,
      user_id: p.user_id,
      username: p.username,
      display_name: p.display_name,
      avatar_url: p.avatar_url || null,
      user: {
        id: p.user_id,
        username: p.username,
        display_name: p.display_name,
        avatar_url: p.avatar_url || null,
      },
    })));
  } catch {
    res.status(500).json({ error: 'Failed to get pending requests' });
  }
});

router.get('/recommendations', (req, res) => {
  try {
    const userId = req.user.id;
    const recs = db.prepare(`
      SELECT ua.id as user_album_id, ua.status, ua.updated_at,
             a.id as album_id, a.external_id, a.source, a.title, a.artist, a.year, a.cover_url,
             u.id as recommender_id, u.username as recommender_username, u.display_name as recommender_display_name,
             u.avatar_url as recommender_avatar_url,
             u.display_name as recommended_by
      FROM user_albums ua
      JOIN albums a ON a.id = ua.album_id
      JOIN users u ON u.id = ua.recommended_by_user_id
      WHERE ua.user_id = ?
        AND ua.recommended_by_user_id IS NOT NULL
        AND COALESCE(ua.pending_recommendation, 0) = 1
      ORDER BY ua.updated_at DESC
    `).all(userId);

    res.json(recs);
  } catch {
    res.status(500).json({ error: 'Failed to get recommendations' });
  }
});

router.delete('/recommendations/:albumId', (req, res) => {
  try {
    const userId = req.user.id;
    const { albumId } = req.params;

    const del = db.prepare(`
      DELETE FROM user_albums
      WHERE user_id = ?
        AND (album_id = ? OR id = ?)
        AND COALESCE(pending_recommendation, 0) = 1
    `).run(userId, albumId, albumId);

    if (del.changes === 0) {
      db.prepare(`
        UPDATE user_albums SET recommended_by_user_id = NULL, pending_recommendation = 0
        WHERE user_id = ? AND (album_id = ? OR id = ?)
      `).run(userId, albumId, albumId);
    }

    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Failed to dismiss recommendation' });
  }
});

router.get('/recommendation-notifications', (req, res) => {
  try {
    const userId = req.user.id;
    const rows = db.prepare(`
      SELECT rn.id, rn.rating, rn.note, rn.created_at,
             a.id as album_id, a.external_id, a.source, a.title, a.artist, a.year, a.cover_url,
             u.id as listener_id, u.username as listener_username,
             u.display_name as listener_display_name, u.avatar_url as listener_avatar_url
      FROM recommendation_notifications rn
      JOIN albums a ON a.id = rn.album_id
      JOIN users u ON u.id = rn.listener_id
      WHERE rn.recommender_id = ? AND COALESCE(rn.seen, 0) = 0
      ORDER BY rn.created_at DESC
    `).all(userId);

    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to get recommendation notifications' });
  }
});

router.delete('/recommendation-notifications/:id', (req, res) => {
  try {
    const userId = req.user.id;
    db.prepare(
      'UPDATE recommendation_notifications SET seen = 1 WHERE id = ? AND recommender_id = ?'
    ).run(req.params.id, userId);
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Failed to dismiss notification' });
  }
});

router.get('/:id/favorites', (req, res) => {
  try {
    const currentUserId = Number(req.user.id);
    const targetUserId = parseInt(req.params.id, 10);

    if (!canViewFriendData(currentUserId, targetUserId)) {
      return res.status(403).json({ error: 'You must be friends to view their favorites' });
    }

    if (currentUserId !== targetUserId && !getUserPrivacySettings(targetUserId).show_favorites) {
      return res.json([]);
    }

    res.json(resolveFavoriteAlbums(targetUserId));
  } catch {
    res.status(500).json({ error: 'Failed to get friend favorites' });
  }
});

router.get('/:id/favorite-tracks', (req, res) => {
  try {
    const currentUserId = Number(req.user.id);
    const targetUserId = parseInt(req.params.id, 10);

    if (!canViewFriendData(currentUserId, targetUserId)) {
      return res.status(403).json({ error: 'You must be friends to view their favorite tracks' });
    }

    if (currentUserId !== targetUserId && !getUserPrivacySettings(targetUserId).show_favorites) {
      return res.json([]);
    }

    res.json(resolveFavoriteTracks(targetUserId));
  } catch {
    res.status(500).json({ error: 'Failed to get friend favorite tracks' });
  }
});

router.post('/request', (req, res) => {
  try {
    const userId = req.user.id;
    let { friend_id, user_id, username } = req.body || {};
    friend_id = friend_id || user_id;

    if (username && !friend_id) {
      const user = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(username.trim());
      if (!user) return res.status(404).json({ error: 'User not found' });
      friend_id = user.id;
    }

    if (!friend_id) return res.status(400).json({ error: 'friend_id or username is required' });
    if (Number(friend_id) === Number(userId)) {
      return res.status(400).json({ error: 'Cannot send friend request to yourself' });
    }

    const existing = db.prepare(`
      SELECT id, user_id, status FROM friendships
      WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)
    `).get(userId, friend_id, friend_id, userId);

    if (existing) {
      if (existing.status === 'pending' && Number(existing.user_id) === Number(friend_id)) {
        db.prepare("UPDATE friendships SET status = 'accepted' WHERE id = ?").run(existing.id);
        const accepted = db.prepare('SELECT * FROM friendships WHERE id = ?').get(existing.id);
        const accepterName = getUserDisplayName(userId);
        void sendPushToUser(friend_id, {
          title: 'Solicitud aceptada',
          body: `${accepterName} aceptó tu solicitud de amistad`,
          url: '/friends',
          tag: `friend-acc-${userId}`,
        });
        return res.json(accepted);
      }
      return res.status(409).json({ error: 'Friendship already exists' });
    }

    const result = db.prepare(
      'INSERT INTO friendships (user_id, friend_id) VALUES (?, ?)'
    ).run(userId, friend_id);

    const friendship = db.prepare('SELECT * FROM friendships WHERE id = ?').get(result.lastInsertRowid);
    const senderName = getUserDisplayName(userId);
    void sendPushToUser(friend_id, {
      title: 'Nueva solicitud de amistad',
      body: `${senderName} te ha enviado una solicitud de amistad`,
      url: '/friends',
      tag: `friend-req-${userId}`,
    });
    res.status(201).json(friendship);
  } catch {
    res.status(500).json({ error: 'Failed to send friend request' });
  }
});

router.put('/:id/accept', (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;

    const result = db.prepare(
      "UPDATE friendships SET status = 'accepted' WHERE id = ? AND friend_id = ?"
    ).run(id, userId);

    if (result.changes === 0) return res.status(404).json({ error: 'Friend request not found' });

    const friendship = db.prepare('SELECT * FROM friendships WHERE id = ?').get(id);
    if (friendship?.user_id) {
      const accepterName = getUserDisplayName(userId);
      void sendPushToUser(friendship.user_id, {
        title: 'Solicitud aceptada',
        body: `${accepterName} aceptó tu solicitud de amistad`,
        url: '/friends',
        tag: `friend-acc-${userId}`,
      });
    }
    res.json(friendship);
  } catch {
    res.status(500).json({ error: 'Failed to accept friend request' });
  }
});

router.delete('/:id', (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;

    const result = db.prepare(
      'DELETE FROM friendships WHERE id = ? AND (user_id = ? OR friend_id = ?)'
    ).run(id, userId, userId);

    if (result.changes === 0) return res.status(404).json({ error: 'Friendship not found' });

    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Failed to delete friendship' });
  }
});

router.get('/search', (req, res) => {
  try {
    const { q } = req.query;
    const userId = req.user.id;

    let query = `
      SELECT u.id, u.username, u.display_name, u.avatar_url,
             f.id as friendship_id,
             f.status as friendship_status,
             f.user_id as requester_id
      FROM users u
      LEFT JOIN friendships f ON (
        (f.user_id = ? AND f.friend_id = u.id) OR
        (f.friend_id = ? AND f.user_id = u.id)
      )
      WHERE u.id != ?
    `;
    const params = [userId, userId, userId];

    if (q && q.trim()) {
      query += ` AND (u.username LIKE ? OR u.display_name LIKE ?)`;
      params.push(`%${q.trim()}%`, `%${q.trim()}%`);
    }

    query += ` ORDER BY u.display_name COLLATE NOCASE ASC LIMIT 100`;

    const users = db.prepare(query).all(...params);

    res.json(users.map((u) => ({
      id: u.id,
      username: u.username,
      display_name: u.display_name,
      avatar_url: u.avatar_url || null,
      friendship_id: u.friendship_id,
      friendship_status: u.friendship_status || 'none',
      is_requester: u.requester_id === userId,
    })));
  } catch {
    res.status(500).json({ error: 'Failed to search users' });
  }
});

export default router;