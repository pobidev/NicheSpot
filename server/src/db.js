import Database from 'better-sqlite3';
import { mkdirSync, existsSync } from 'fs';
import { dirname } from 'path';

const dbPath = process.env.DB_PATH || './data/nichospot.db';
const dir = dirname(dbPath);
if (!existsSync(dir)) {
  mkdirSync(dir, { recursive: true });
}

const db = new Database(dbPath);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

export const MAX_FAVORITE_ALBUMS = 10;
export const MAX_FAVORITE_TRACKS = 10;

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    lastfm_username TEXT,
    lastfm_last_sync_uts INTEGER DEFAULT 0,
    lastfm_synced_user TEXT,
    avatar_url TEXT,
    favorite_albums TEXT DEFAULT '[]',
    privacy_settings TEXT DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS friendships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    friend_id INTEGER NOT NULL REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted')),
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, friend_id)
  );

  CREATE TABLE IF NOT EXISTS albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'musicbrainz',
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    year TEXT,
    cover_url TEXT,
    popularity INTEGER DEFAULT NULL,
    popularity_v INTEGER DEFAULT 0,
    cached_at TEXT DEFAULT (datetime('now')),
    UNIQUE(external_id, source)
  );

  CREATE TABLE IF NOT EXISTS user_albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    album_id INTEGER NOT NULL REFERENCES albums(id),
    status TEXT NOT NULL DEFAULT 'to_listen' CHECK(status IN ('to_listen','listened')),
    rating INTEGER CHECK(rating IS NULL OR (rating BETWEEN 1 AND 10)),
    note TEXT,
    recommended_by_user_id INTEGER REFERENCES users(id),
    pending_recommendation INTEGER NOT NULL DEFAULT 0 CHECK(pending_recommendation IN (0, 1)),
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, album_id)
  );

  CREATE TABLE IF NOT EXISTS user_album_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_album_id INTEGER NOT NULL REFERENCES user_albums(id) ON DELETE CASCADE,
    track_title TEXT NOT NULL,
    track_number INTEGER,
    listened INTEGER NOT NULL DEFAULT 1 CHECK(listened IN (0, 1)),
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(user_album_id, track_title)
  );

  CREATE TABLE IF NOT EXISTS favorite_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 10),
    track_title TEXT NOT NULL,
    artist_name TEXT NOT NULL,
    album_title TEXT,
    cover_url TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, position)
  );

  CREATE INDEX IF NOT EXISTS idx_favorite_tracks_user
  ON favorite_tracks(user_id, position);

  CREATE TABLE IF NOT EXISTS recommendation_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recommender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    listener_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    rating INTEGER,
    note TEXT,
    seen INTEGER NOT NULL DEFAULT 0 CHECK(seen IN (0, 1)),
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS user_lastfm_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    artist_norm TEXT NOT NULL,
    album_norm TEXT NOT NULL,
    track_norm TEXT NOT NULL,
    track_title TEXT NOT NULL,
    play_count INTEGER NOT NULL DEFAULT 1,
    last_played_uts INTEGER DEFAULT 0,
    UNIQUE(user_id, artist_norm, album_norm, track_norm)
  );

  CREATE INDEX IF NOT EXISTS idx_user_lastfm_tracks_lookup
  ON user_lastfm_tracks(user_id, artist_norm, album_norm);

  CREATE TABLE IF NOT EXISTS album_tracklists_cache (
    artist_norm TEXT NOT NULL,
    album_norm TEXT NOT NULL,
    tracks_json TEXT NOT NULL,
    cover_url TEXT,
    year TEXT,
    record_type TEXT,
    deezer_album_id TEXT,
    itunes_collection_id TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (artist_norm, album_norm)
  );

  CREATE TABLE IF NOT EXISTS track_album_cache (
    artist_norm TEXT NOT NULL,
    track_norm TEXT NOT NULL,
    album_title TEXT,
    artist_name TEXT,
    cover_url TEXT,
    year TEXT,
    deezer_album_id TEXT,
    itunes_collection_id TEXT,
    record_type TEXT,
    track_count INTEGER,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (artist_norm, track_norm)
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT UNIQUE NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions(user_id);
`);

// Retire legacy partially_listened status: keep reviewed albums as listened, delete unreviewed partials
try {
  db.transaction(() => {
    db.prepare(
      `UPDATE user_albums
       SET status = 'listened', updated_at = datetime('now')
       WHERE status = 'partially_listened'
         AND (rating IS NOT NULL OR (note IS NOT NULL AND TRIM(note) != ''))`
    ).run();
    db.prepare("DELETE FROM user_albums WHERE status = 'partially_listened'").run();
    db.prepare('DELETE FROM user_album_tracks').run();
  })();
} catch (migErr) {
  console.warn('Partial-status cleanup notice:', migErr.message);
}

// Additive column migrations for existing databases
const columnMigrations = [
  "ALTER TABLE users ADD COLUMN favorite_albums TEXT DEFAULT '[]'",
  'ALTER TABLE users ADD COLUMN lastfm_last_sync_uts INTEGER DEFAULT 0',
  'ALTER TABLE users ADD COLUMN lastfm_synced_user TEXT',
  'ALTER TABLE users ADD COLUMN avatar_url TEXT',
  'ALTER TABLE user_albums ADD COLUMN pending_recommendation INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE users ADD COLUMN scrobble_token TEXT',
  'ALTER TABLE users ADD COLUMN last_scrobble_at TEXT',
  'ALTER TABLE users ADD COLUMN last_scrobble_track TEXT',
  "ALTER TABLE user_lastfm_tracks ADD COLUMN source TEXT DEFAULT 'lastfm'",
  'ALTER TABLE album_tracklists_cache ADD COLUMN cover_url TEXT',
  'ALTER TABLE album_tracklists_cache ADD COLUMN year TEXT',
  'ALTER TABLE album_tracklists_cache ADD COLUMN record_type TEXT',
  'ALTER TABLE album_tracklists_cache ADD COLUMN deezer_album_id TEXT',
  'ALTER TABLE album_tracklists_cache ADD COLUMN itunes_collection_id TEXT',
  'ALTER TABLE track_album_cache ADD COLUMN deezer_album_id TEXT',
  'ALTER TABLE track_album_cache ADD COLUMN itunes_collection_id TEXT',
  'ALTER TABLE track_album_cache ADD COLUMN record_type TEXT',
  'ALTER TABLE track_album_cache ADD COLUMN track_count INTEGER',
  'ALTER TABLE albums ADD COLUMN popularity INTEGER DEFAULT NULL',
  'ALTER TABLE albums ADD COLUMN popularity_v INTEGER DEFAULT 0',
  "ALTER TABLE users ADD COLUMN privacy_settings TEXT DEFAULT '{}'",
];

for (const sql of columnMigrations) {
  try {
    db.exec(sql);
  } catch {
    // Column already exists
  }
}

try {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_scrobble_token
    ON users(scrobble_token)
    WHERE scrobble_token IS NOT NULL;
  `);
} catch {
  // Index already exists
}

// Clean any potential duplicate entries across sources for the same user and album title + artist
try {
  db.exec(`
    DELETE FROM user_albums WHERE id IN (
      SELECT ua1.id
      FROM user_albums ua1
      JOIN albums a1 ON a1.id = ua1.album_id
      JOIN user_albums ua2 ON ua2.user_id = ua1.user_id AND ua2.id > ua1.id
      JOIN albums a2 ON a2.id = ua2.album_id
      WHERE LOWER(TRIM(a1.title)) = LOWER(TRIM(a2.title))
        AND LOWER(TRIM(a1.artist)) = LOWER(TRIM(a2.artist))
    );
  `);
} catch (cleanupErr) {
  console.warn('Initial cleanup notice:', cleanupErr.message);
}

export const DEFAULT_PRIVACY_SETTINGS = {
  show_favorites: true,
  show_stats: true,
  show_histogram: true,
  show_ratings: true,
  show_to_listen: true,
  show_recent_activity: true,
};

export function parsePrivacySettings(raw) {
  let parsed = {};
  if (raw && typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) || {};
    } catch {
      parsed = {};
    }
  } else if (raw && typeof raw === 'object') {
    parsed = raw;
  }
  const out = { ...DEFAULT_PRIVACY_SETTINGS };
  for (const key of Object.keys(DEFAULT_PRIVACY_SETTINGS)) {
    if (typeof parsed[key] === 'boolean') {
      out[key] = parsed[key];
    }
  }
  return out;
}

export function getUserPrivacySettings(userId) {
  const row = db.prepare('SELECT privacy_settings FROM users WHERE id = ?').get(userId);
  return parsePrivacySettings(row?.privacy_settings);
}

const SINGLE_CLEANUP_RE = /\s*[-–—]\s*single$|\((?:single|single version)\)\s*$/i;
const HISTORY_SOURCES = new Set(['lastfm', 'ytmusic', 'spotify', 'applemusic', 'scrobble']);

function normCleanupText(val) {
  return String(val || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Removes unrated, uncommented, non-favorite legacy single entries from user_albums.
 * Safe: preserves all rated, commented, favorited, to_listen, and manually added albums.
 */
export function cleanupUserSingles(targetUserId = null, database = db) {
  const favByUser = new Map();
  const userRows = targetUserId != null
    ? database.prepare('SELECT id, favorite_albums FROM users WHERE id = ?').all(targetUserId)
    : database.prepare('SELECT id, favorite_albums FROM users').all();

  for (const u of userRows) {
    let ids = [];
    try {
      ids = JSON.parse(u.favorite_albums || '[]');
    } catch {
      ids = [];
    }
    favByUser.set(Number(u.id), new Set(Array.isArray(ids) ? ids.map(Number) : []));
  }

  // Load album_tracklists_cache into fast lookup maps
  const cacheRows = database
    .prepare('SELECT artist_norm, album_norm, record_type, tracks_json FROM album_tracklists_cache')
    .all();
  const tracklistByKey = new Map(); // normArtist:::normAlbum -> { recordType, trackCount, tracks: Set }
  const artistRealAlbumTracks = new Map(); // normArtist -> Map(normTrack -> Set(normAlbum))

  for (const row of cacheRows) {
    const aNorm = normCleanupText(row.artist_norm);
    const alNorm = normCleanupText(row.album_norm);
    if (!aNorm || !alNorm) continue;
    let tracks = [];
    try {
      tracks = JSON.parse(row.tracks_json || '[]');
    } catch {
      tracks = [];
    }
    const trackCount = Array.isArray(tracks) ? tracks.length : 0;
    const rt = String(row.record_type || '').toLowerCase();
    const key = `${aNorm}:::${alNorm}`;
    tracklistByKey.set(key, { recordType: rt, trackCount });

    if (rt !== 'single' && trackCount >= 4) {
      if (!artistRealAlbumTracks.has(aNorm)) artistRealAlbumTracks.set(aNorm, new Map());
      const tMap = artistRealAlbumTracks.get(aNorm);
      for (const t of tracks) {
        const tn = normCleanupText(typeof t === 'string' ? t : t?.title || t?.name);
        if (!tn) continue;
        if (!tMap.has(tn)) tMap.set(tn, new Set());
        tMap.get(tn).add(alNorm);
      }
    }
  }

  // Load track_album_cache remappings (track -> parent >=4 track album)
  const trackCacheRows = database
    .prepare(
      `SELECT artist_norm, track_norm, album_title, record_type, track_count
       FROM track_album_cache
       WHERE album_title IS NOT NULL AND COALESCE(track_count, 0) >= 4`
    )
    .all();
  const trackToParent = new Map(); // primaryArtist:::trackNorm -> normParentAlbum
  for (const r of trackCacheRows) {
    const rawArtist = String(r.artist_norm || '');
    const primaryArtist = normCleanupText(rawArtist.split(/[,;&]|\bfeat\.?\b|\bft\.?\b/i)[0] || rawArtist);
    const fullArtist = normCleanupText(rawArtist);
    const tn = normCleanupText(r.track_norm);
    const parentNorm = normCleanupText(r.album_title);
    if (!tn || !parentNorm) continue;
    if (fullArtist) trackToParent.set(`${fullArtist}:::${tn}`, parentNorm);
    if (primaryArtist) trackToParent.set(`${primaryArtist}:::${tn}`, parentNorm);
  }

  const candidates = targetUserId != null
    ? database
        .prepare(
          `SELECT ua.id as ua_id, ua.user_id, ua.album_id, a.title, a.artist, a.source
           FROM user_albums ua
           JOIN albums a ON a.id = ua.album_id
           WHERE ua.user_id = ?
             AND ua.status = 'listened'
             AND ua.rating IS NULL
             AND (ua.note IS NULL OR TRIM(ua.note) = '')
             AND COALESCE(ua.pending_recommendation, 0) = 0`
        )
        .all(targetUserId)
    : database
        .prepare(
          `SELECT ua.id as ua_id, ua.user_id, ua.album_id, a.title, a.artist, a.source
           FROM user_albums ua
           JOIN albums a ON a.id = ua.album_id
           WHERE ua.status = 'listened'
             AND ua.rating IS NULL
             AND (ua.note IS NULL OR TRIM(ua.note) = '')
             AND COALESCE(ua.pending_recommendation, 0) = 0`
        )
        .all();

  const toDelete = [];
  for (const row of candidates) {
    const favs = favByUser.get(Number(row.user_id));
    if (favs && favs.has(Number(row.album_id))) continue;

    const isExplicitSingle = SINGLE_CLEANUP_RE.test(String(row.title || ''));
    const isHistorySource = HISTORY_SOURCES.has(String(row.source || '').toLowerCase());
    if (!isHistorySource && !isExplicitSingle) continue;

    const aNorm = normCleanupText(row.artist);
    const primaryArtist = normCleanupText(String(row.artist || '').split(/[,;&]|\bfeat\.?\b|\bft\.?\b/i)[0] || row.artist);
    const alNorm = normCleanupText(row.title);
    const key = `${aNorm}:::${alNorm}`;

    let isSingle = isExplicitSingle;

    if (!isSingle) {
      const cached = tracklistByKey.get(key);
      if (cached) {
        if (cached.recordType === 'single') isSingle = true;
        else if (cached.trackCount > 0 && cached.trackCount < 4) isSingle = true;
      }
    }

    if (!isSingle) {
      const parentA = trackToParent.get(`${aNorm}:::${alNorm}`) || trackToParent.get(`${primaryArtist}:::${alNorm}`);
      if (parentA && parentA !== alNorm) {
        isSingle = true;
      }
    }

    if (!isSingle) {
      const artistTracks = artistRealAlbumTracks.get(aNorm);
      if (artistTracks && artistTracks.has(alNorm)) {
        const parentAlbums = artistTracks.get(alNorm);
        // Title matches a track inside a real >=4-track album (and isn't that album's own title)
        const otherParent = Array.from(parentAlbums).some((p) => p !== alNorm);
        if (otherParent) isSingle = true;
      }
    }

    if (isSingle) {
      toDelete.push(row.ua_id);
    }
  }

  if (toDelete.length > 0) {
    const delStmt = database.prepare('DELETE FROM user_albums WHERE id = ?');
    database.transaction(() => {
      for (const id of toDelete) delStmt.run(id);
    })();
  }

  return { removed: toDelete.length };
}

// Run one-time safe cleanup of legacy unrated history singles on startup
try {
  cleanupUserSingles();
} catch (singleErr) {
  console.warn('Legacy single cleanup notice:', singleErr.message);
}

export function resolveFavoriteAlbums(userId) {
  const row = db.prepare('SELECT favorite_albums FROM users WHERE id = ?').get(userId);
  let ids = [];
  try {
    ids = JSON.parse(row?.favorite_albums || '[]');
  } catch {
    ids = [];
  }
  if (!Array.isArray(ids) || ids.length === 0) return [];

  const limitedIds = ids
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(0, MAX_FAVORITE_ALBUMS);

  if (limitedIds.length === 0) return [];

  const placeholders = limitedIds.map(() => '?').join(',');
  const albums = db
    .prepare(
      `SELECT a.*
       FROM albums a
       JOIN user_albums ua ON ua.album_id = a.id
       WHERE ua.user_id = ?
         AND ua.status = 'listened'
         AND COALESCE(ua.pending_recommendation, 0) = 0
         AND a.id IN (${placeholders})`
    )
    .all(userId, ...limitedIds);

  const byId = new Map(albums.map((a) => [Number(a.id), a]));
  return limitedIds.map((id) => byId.get(Number(id))).filter(Boolean);
}

export function removeAlbumFromFavorites(userId, albumId) {
  const row = db.prepare('SELECT favorite_albums FROM users WHERE id = ?').get(userId);
  if (!row?.favorite_albums) return;
  try {
    const parsed = JSON.parse(row.favorite_albums);
    if (!Array.isArray(parsed)) return;
    const filtered = parsed.filter((id) => Number(id) !== Number(albumId));
    if (filtered.length !== parsed.length) {
      db.prepare('UPDATE users SET favorite_albums = ? WHERE id = ?').run(
        JSON.stringify(filtered),
        userId
      );
    }
  } catch {
    // Ignore malformed JSON
  }
}

export function resolveFavoriteTracks(userId) {
  return db
    .prepare(
      `SELECT id, position, track_title, artist_name, album_title, cover_url, created_at
       FROM favorite_tracks
       WHERE user_id = ?
       ORDER BY position ASC
       LIMIT ?`
    )
    .all(userId, MAX_FAVORITE_TRACKS);
}

export function createRecommendationNotification({
  recommenderId,
  listenerId,
  albumId,
  rating = null,
  note = null,
}) {
  if (!recommenderId || !listenerId || !albumId) return false;
  if (Number(recommenderId) === Number(listenerId)) return false;

  const recentDuplicate = db
    .prepare(
      `SELECT id
       FROM recommendation_notifications
       WHERE recommender_id = ?
         AND listener_id = ?
         AND album_id = ?
         AND COALESCE(seen, 0) = 0
         AND datetime(created_at) >= datetime('now', '-2 hours')
       LIMIT 1`
    )
    .get(recommenderId, listenerId, albumId);

  if (recentDuplicate) return false;

  db.prepare(
    `INSERT INTO recommendation_notifications (recommender_id, listener_id, album_id, rating, note, seen)
     VALUES (?, ?, ?, ?, ?, 0)`
  ).run(
    recommenderId,
    listenerId,
    albumId,
    rating != null ? Number(rating) : null,
    note || null
  );
  return true;
}

db.resolveFavoriteAlbums = resolveFavoriteAlbums;
db.removeAlbumFromFavorites = removeAlbumFromFavorites;
db.resolveFavoriteTracks = resolveFavoriteTracks;
db.createRecommendationNotification = createRecommendationNotification;

export default db;