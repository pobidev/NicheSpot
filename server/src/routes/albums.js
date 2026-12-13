import { Router } from 'express';
import db, {
  removeAlbumFromFavorites,
  createRecommendationNotification,
  getUserPrivacySettings,
  parsePrivacySettings,
} from '../db.js';
import { authenticateToken } from '../middleware/auth.js';
import { normalizeMusicText, normalizeTrackTitle } from './profile.js';
import { sendPushToUser, getUserDisplayName } from '../push.js';
import {
  createAlbumCollector,
  normalizeSearchText,
  canonicalAlbumTitle,
  rankSearchResults,
  fetchWithTimeout,
  findDeezerArtist,
  fetchDeezerArtistAlbums,
  computeCompositePopularity,
  fetchLastfmAlbumListeners,
} from '../search.js';
import {
  getPersonalizedRecommendations,
  invalidateDiscoverCache,
} from '../recommendations.js';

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

// Caches en memoria con TTL
const tracklistMemoryCache = new Map();
const fullSearchListCache = new Map();
const artistIdMemoryCache = new Map();
const TRACKLIST_CACHE_TTL = 60 * 60 * 1000; // 1 hora
const SEARCH_CACHE_TTL = 15 * 60 * 1000; // 15 min

function setBoundedCache(map, key, value, maxSize = 200) {
  map.set(key, value);
  if (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function escapeLucene(str) {
  return str.replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1');
}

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

const activePopularityBackfills = new Set();
const backfillArtistCache = new Map(); // normArtist -> { artist, albums }

async function getDeezerArtistAndDiscog(artistName) {
  const norm = normalizeSearchText(artistName);
  if (!norm) return null;
  if (backfillArtistCache.has(norm)) return backfillArtistCache.get(norm);

  const dzArtist = await findDeezerArtist(artistName);
  if (!dzArtist?.id) {
    setBoundedCache(backfillArtistCache, norm, null, 300);
    return null;
  }
  const albums = await fetchDeezerArtistAlbums(dzArtist.id, dzArtist.name, 80, 0);
  const entry = {
    artist: dzArtist,
    artistFans: Number(dzArtist.nb_fan || 0),
    albums,
  };
  setBoundedCache(backfillArtistCache, norm, entry, 300);
  return entry;
}

async function lookupCompositeAlbumPopularity(artist, title, externalId) {
  try {
    let deezerAlbumFans = 0;
    let deezerArtistFans = 0;

    // 1. Last.fm listeners in parallel (when LASTFM_API_KEY is configured)
    const lfmPromise = fetchLastfmAlbumListeners(artist, title);

    // 2. Deezer exact ID lookup if available
    if (externalId && String(externalId).startsWith('deezer-')) {
      const dzId = String(externalId).replace(/^deezer-/, '');
      const res = await fetchWithTimeout(
        `https://api.deezer.com/album/${encodeURIComponent(dzId)}`,
        {},
        3000
      );
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && typeof data.fans === 'number') deezerAlbumFans = data.fans;
        if (data?.artist?.id) {
          const artEntry = await getDeezerArtistAndDiscog(data.artist.name || artist);
          if (artEntry) deezerArtistFans = artEntry.artistFans;
        }
      }
    }

    // 3. Cached artist discography lookup (handles $, ', accents & shares calls per artist)
    if (deezerAlbumFans === 0 || deezerArtistFans === 0) {
      const artEntry = await getDeezerArtistAndDiscog(artist);
      if (artEntry) {
        deezerArtistFans = Math.max(deezerArtistFans, artEntry.artistFans);
        const targetTitle = canonicalAlbumTitle(title);
        const match =
          artEntry.albums.find((a) => canonicalAlbumTitle(a.title) === targetTitle) ||
          artEntry.albums.find((a) => {
            const c = canonicalAlbumTitle(a.title);
            return c && targetTitle && (c.includes(targetTitle) || targetTitle.includes(c));
          });
        if (match) {
          deezerAlbumFans = Math.max(deezerAlbumFans, Number(match.deezer_fans ?? match.popularity ?? 0));
        }
      }
    }

    // 4. Fallback unfielded Deezer search ONLY if still 0 — with strict artist+title verification
    if (deezerAlbumFans === 0) {
      const cleanQ = `${normalizeSearchText(artist)} ${canonicalAlbumTitle(title)}`.trim();
      if (cleanQ) {
        const res = await fetchWithTimeout(
          `https://api.deezer.com/search/album?q=${encodeURIComponent(cleanQ)}&limit=6`,
          {},
          3000
        );
        if (res.ok) {
          const data = await res.json().catch(() => null);
          const normArtist = normalizeSearchText(artist);
          const targetTitle = canonicalAlbumTitle(title);
          const match = (data?.data || []).find((item) => {
            const aNorm = normalizeSearchText(item?.artist?.name);
            const tNorm = canonicalAlbumTitle(item?.title);
            const aOk = aNorm === normArtist || aNorm.includes(normArtist) || normArtist.includes(aNorm);
            const tOk = tNorm === targetTitle || (tNorm && targetTitle && (tNorm.includes(targetTitle) || targetTitle.includes(tNorm)));
            return aOk && tOk;
          });
          if (match?.id) {
            const detRes = await fetchWithTimeout(
              `https://api.deezer.com/album/${encodeURIComponent(match.id)}`,
              {},
              3000
            );
            if (detRes.ok) {
              const det = await detRes.json().catch(() => null);
              if (typeof det?.fans === 'number') deezerAlbumFans = det.fans;
            }
          }
        }
      }
    }

    const lastfmListeners = await lfmPromise;
    return computeCompositePopularity({ lastfmListeners, deezerAlbumFans, deezerArtistFans });
  } catch {
    return null;
  }
}

function schedulePopularityBackfill(userId) {
  const uid = Number(userId);
  if (!uid || activePopularityBackfills.has(uid)) return;

  const missing = db
    .prepare(
      `SELECT DISTINCT a.id, a.artist, a.title, a.external_id
       FROM user_albums ua
       JOIN albums a ON a.id = ua.album_id
       WHERE ua.user_id = ?
         AND COALESCE(a.popularity_v, 0) < 2
       ORDER BY CASE WHEN ua.status = 'listened' THEN 0 ELSE 1 END, ua.updated_at DESC`
    )
    .all(uid);

  if (missing.length === 0) return;

  activePopularityBackfills.add(uid);
  setImmediate(async () => {
    try {
      const updateStmt = db.prepare(
        'UPDATE albums SET popularity = ?, popularity_v = 2 WHERE id = ?'
      );
      for (const alb of missing) {
        const pop = await lookupCompositeAlbumPopularity(alb.artist, alb.title, alb.external_id);
        if (pop !== null) {
          updateStmt.run(Math.max(0, Math.round(pop)), alb.id);
        }
        await new Promise((r) => setTimeout(r, 90));
      }
    } catch {
      // Non-critical background enrichment
    } finally {
      activePopularityBackfills.delete(uid);
    }
  });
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

// Serialized rate limiter for MusicBrainz (~1 req/s)
let musicBrainzQueue = Promise.resolve();
let lastMusicBrainzCall = 0;

async function fetchMusicBrainzRateLimited(url) {
  const slot = musicBrainzQueue.then(async () => {
    const wait = 1100 - (Date.now() - lastMusicBrainzCall);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastMusicBrainzCall = Date.now();
  });
  musicBrainzQueue = slot.catch(() => {});
  await slot;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8500);

  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          process.env.MUSICBRAINZ_USER_AGENT || 'NicheSpot/2.0 (+https://github.com/pobidev/NicheSpot)',
        Accept: 'application/json',
      },
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchAlbumTracklistFromProviders({ artist, title, external_id, source }) {
  const cacheKey = `${(artist || '').toLowerCase()}:::${(title || '').toLowerCase()}:::${external_id || ''}`;
  const cached = tracklistMemoryCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < TRACKLIST_CACHE_TTL) {
    return cached.tracks;
  }

  let tracks = [];
  const apiKey = process.env.LASTFM_API_KEY;

  // 1. Last.fm album.getInfo
  if (apiKey && artist && title) {
    try {
      const lfmUrl = `https://ws.audioscrobbler.com/2.0/?method=album.getinfo&api_key=${encodeURIComponent(apiKey)}&artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(title)}&format=json`;
      const lfmRes = await fetch(lfmUrl);
      if (lfmRes.ok) {
        const lfmData = await lfmRes.json().catch(() => null);
        let rawTracks = lfmData?.album?.tracks?.track;
        if (rawTracks) {
          if (!Array.isArray(rawTracks)) rawTracks = [rawTracks];
          tracks = rawTracks
            .map((t, idx) => ({
              track_number: Number(t?.['@attr']?.rank) || idx + 1,
              track_title: (typeof t === 'string' ? t : t?.name || '').trim(),
            }))
            .filter((t) => t.track_title);
        }
      }
    } catch {
      // Fallback a MusicBrainz / iTunes
    }
  }

  // 2. MusicBrainz
  if (
    tracks.length === 0 &&
    source === 'musicbrainz' &&
    external_id &&
    !String(external_id).startsWith('lastfm-') &&
    !String(external_id).startsWith('itunes-')
  ) {
    try {
      const rgRes = await fetchMusicBrainzRateLimited(
        `https://musicbrainz.org/ws/2/release-group/${encodeURIComponent(external_id)}?inc=releases&fmt=json`
      );
      if (rgRes.ok) {
        const rgData = await rgRes.json().catch(() => null);
        const firstReleaseId = rgData?.releases?.[0]?.id;
        if (firstReleaseId) {
          const relRes = await fetchMusicBrainzRateLimited(
            `https://musicbrainz.org/ws/2/release/${encodeURIComponent(firstReleaseId)}?inc=recordings&fmt=json`
          );
          if (relRes.ok) {
            const relData = await relRes.json().catch(() => null);
            tracks = (relData?.media?.[0]?.tracks || [])
              .map((t, idx) => ({
                track_number: Number(t.position) || idx + 1,
                track_title: (t.title || t.recording?.title || '').trim(),
              }))
              .filter((t) => t.track_title);
          }
        }
      }
    } catch {
      // Fallback a iTunes
    }
  }

  // 3. iTunes Lookup / Search
  if (tracks.length === 0 && artist && title) {
    try {
      let collectionId = String(external_id || '').startsWith('itunes-')
        ? String(external_id).replace('itunes-', '')
        : null;

      if (!collectionId) {
        const searchRes = await fetch(
          `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${title}`)}&entity=album&limit=3`
        );
        if (searchRes.ok) {
          const searchData = await searchRes.json().catch(() => null);
          const match =
            (searchData?.results || []).find(
              (r) =>
                r.collectionName?.toLowerCase().includes(title.toLowerCase()) ||
                title.toLowerCase().includes(r.collectionName?.toLowerCase())
            ) || searchData?.results?.[0];
          collectionId = match?.collectionId;
        }
      }

      if (collectionId) {
        const lookupRes = await fetch(
          `https://itunes.apple.com/lookup?id=${encodeURIComponent(collectionId)}&entity=song`
        );
        if (lookupRes.ok) {
          const lookupData = await lookupRes.json().catch(() => null);
          tracks = (lookupData?.results || [])
            .filter((item) => item.wrapperType === 'track' && item.trackName)
            .map((item, idx) => ({
              track_number: Number(item.trackNumber) || idx + 1,
              track_title: item.trackName.trim(),
            }));
        }
      }
    } catch {
      // No crítico
    }
  }

  if (tracks.length > 0) {
    setBoundedCache(tracklistMemoryCache, cacheKey, { timestamp: Date.now(), tracks }, 250);
  }
  return tracks;
}

async function getUserScrobbledTracksForAlbum(userId, lastfmUsername, artist, albumTitle) {
  const listenedSet = new Set();
  if (!artist || !albumTitle) return listenedSet;

  const normArtist = normalizeMusicText(artist);
  const normAlbum = normalizeMusicText(albumTitle);

  // 1. Consultar primero todo el archivo histórico sincronizado en SQLite
  try {
    const storedRows = db
      .prepare(
        'SELECT track_norm, track_title FROM user_lastfm_tracks WHERE user_id = ? AND artist_norm = ? AND album_norm = ?'
      )
      .all(userId, normArtist, normAlbum);

    for (const r of storedRows) {
      if (r.track_norm) listenedSet.add(r.track_norm);
      if (r.track_title) listenedSet.add(normalizeTrackTitle(r.track_title));
    }
  } catch {
    // Continuar con consulta en vivo
  }

  // 2. Complementar con las 100 escuchas más recientes en vivo (por si aún no pulsó Sincronizar)
  const apiKey = process.env.LASTFM_API_KEY;
  if (!apiKey || !lastfmUsername) return listenedSet;

  try {
    const url = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(
      lastfmUsername
    )}&api_key=${encodeURIComponent(apiKey)}&format=json&limit=100&page=1`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      let raw = data?.recenttracks?.track || [];
      if (!Array.isArray(raw)) raw = [raw];

      for (const t of raw) {
        const tArtist = normalizeMusicText(
          typeof t.artist === 'object' ? t.artist?.['#text'] || t.artist?.name : t.artist || ''
        );
        const tAlbum = normalizeMusicText(t.album?.['#text'] || '');
        if (tArtist === normArtist && tAlbum === normAlbum && t.name) {
          listenedSet.add(normalizeTrackTitle(t.name));
        }
      }
    }
  } catch {
    // Ignorar fallos de red con Last.fm
  }

  return listenedSet;
}

function mapItunesItem(item, matchedTrack = null, popularityRank = null) {
  const title = item.collectionName || '';
  const isEp = /\s*-\s*EP$/i.test(title) || (item.trackCount != null && item.trackCount <= 6);
  return {
    external_id: `itunes-${item.collectionId}`,
    source: 'itunes',
    title,
    artist: item.artistName,
    year: item.releaseDate?.substring(0, 4) || null,
    cover_url: item.artworkUrl100?.replace('100x100bb', '600x600bb') || null,
    record_type: isEp ? 'ep' : 'album',
    track_count: item.trackCount ?? null,
    popularity_rank: popularityRank,
    ...(matchedTrack ? { matched_track: matchedTrack } : {}),
  };
}

async function resolveMusicBrainzArtist(cleanQ) {
  const key = normalizeSearchText(cleanQ);
  const cached = artistIdMemoryCache.get(key);
  if (cached && Date.now() - cached.timestamp < SEARCH_CACHE_TTL) {
    return cached.artist;
  }

  const escaped = escapeLucene(cleanQ);
  const url = `https://musicbrainz.org/ws/2/artist?query=artist:"${encodeURIComponent(escaped)}"%20OR%20artist:${encodeURIComponent(escaped)}&fmt=json&limit=8`;
  const res = await fetchMusicBrainzRateLimited(url);
  if (!res.ok) throw new Error(`MusicBrainz artist status ${res.status}`);

  const data = await res.json().catch(() => null);
  const artists = data?.artists || [];
  if (artists.length === 0) return null;

  const chosen =
    artists.find((a) => normalizeSearchText(a.name) === key) ||
    artists.find((a) => normalizeSearchText(a.name).startsWith(key)) ||
    artists[0];
  const resolved = { id: chosen.id, name: chosen.name };

  setBoundedCache(artistIdMemoryCache, key, { timestamp: Date.now(), artist: resolved }, 200);
  return resolved;
}

async function fetchFullArtistResults(cleanQ) {
  const collector = createAlbumCollector();
  const normQ = normalizeSearchText(cleanQ);

  const deezerPromise = (async () => {
    const artist = await findDeezerArtist(cleanQ);
    if (!artist?.id) return;
    const albums = await fetchDeezerArtistAlbums(artist.id, artist.name, 50, Number(artist.nb_fan || 0));
    for (const alb of albums) {
      collector.add(alb);
    }
  })();

  const mbPromise = (async () => {
    const resolvedArtist = await resolveMusicBrainzArtist(cleanQ);
    if (!resolvedArtist?.id) return;
    const rgRes = await fetchMusicBrainzRateLimited(
      `https://musicbrainz.org/ws/2/release-group?artist=${encodeURIComponent(resolvedArtist.id)}&type=album|ep&fmt=json&limit=100&offset=0`
    );
    if (!rgRes.ok) throw new Error(`MusicBrainz browse status ${rgRes.status}`);

    const rgData = await rgRes.json().catch(() => null);
    for (const rg of rgData?.['release-groups'] || []) {
      const secondary = (rg['secondary-types'] || []).map((s) => s.toLowerCase());
      const primary = (rg['primary-type'] || '').toLowerCase();
      let recordType = primary === 'ep' ? 'ep' : 'album';
      if (secondary.includes('compilation') || secondary.includes('live') || secondary.includes('remix')) {
        recordType = 'compile';
      }
      collector.add({
        external_id: rg.id,
        source: 'musicbrainz',
        title: rg.title,
        artist: resolvedArtist.name,
        year: rg['first-release-date']?.substring(0, 4) || null,
        cover_url: `https://coverartarchive.org/release-group/${rg.id}/front-250`,
        record_type: recordType,
      });
    }
  })();

  const itunesPromise = (async () => {
    const artistRes = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(cleanQ)}&entity=musicArtist&limit=6`
    );
    if (!artistRes.ok) return;
    const artistData = await artistRes.json().catch(() => null);
    const match =
      (artistData?.results || []).find((a) => normalizeSearchText(a.artistName) === normQ) ||
      (artistData?.results || []).find((a) => normalizeSearchText(a.artistName).startsWith(normQ)) ||
      artistData?.results?.[0];

    if (match?.artistId) {
      const lookupRes = await fetchWithTimeout(
        `https://itunes.apple.com/lookup?id=${match.artistId}&entity=album&limit=100`
      );
      if (lookupRes.ok) {
        const lookupData = await lookupRes.json().catch(() => null);
        let idx = 0;
        for (const item of lookupData?.results || []) {
          if (item.wrapperType === 'collection' && item.collectionName) {
            collector.add(mapItunesItem(item, null, idx));
            idx += 1;
          }
        }
      }
    }
  })();

  const [dzRes, mbRes, itunesRes] = await Promise.allSettled([deezerPromise, mbPromise, itunesPromise]);
  if (dzRes.status === 'rejected') console.warn('Deezer artist search error:', dzRes.reason?.message);
  if (mbRes.status === 'rejected') console.warn('MusicBrainz artist search error:', mbRes.reason?.message);
  if (itunesRes.status === 'rejected') console.warn('iTunes artist search error:', itunesRes.reason?.message);

  if (
    collector.size() === 0 &&
    dzRes.status === 'rejected' &&
    mbRes.status === 'rejected' &&
    itunesRes.status === 'rejected'
  ) {
    throw new Error('No se pudo conectar con el servicio de música');
  }

  return rankSearchResults(collector.values(), cleanQ, 'artist');
}

async function fetchFullAlbumResults(cleanQ) {
  const collector = createAlbumCollector();

  const deezerPromise = (async () => {
    const res = await fetchWithTimeout(
      `https://api.deezer.com/search/album?q=${encodeURIComponent(cleanQ)}&limit=40`
    );
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    const rawItems = (data?.data || []).filter((item) => item?.title && item?.artist?.name);

    // Enrich top 8 Deezer album matches with real album fans in parallel (fast 1.8s cap)
    const fansById = new Map();
    await Promise.allSettled(
      rawItems.slice(0, 8).map(async (item) => {
        try {
          const detRes = await fetchWithTimeout(
            `https://api.deezer.com/album/${encodeURIComponent(item.id)}`,
            {},
            1800
          );
          if (!detRes.ok) return;
          const det = await detRes.json().catch(() => null);
          if (typeof det?.fans === 'number') {
            fansById.set(item.id, det.fans);
          }
        } catch {
          // Ignore individual timeout
        }
      })
    );

    rawItems.forEach((item, idx) => {
      const fans = fansById.get(item.id) || 0;
      collector.add({
        external_id: `deezer-${item.id}`,
        source: 'deezer',
        title: item.title,
        artist: item.artist.name,
        year: null,
        cover_url: item.cover_xl || item.cover_big || item.cover_medium || null,
        record_type: item.record_type || 'album',
        track_count: item.nb_tracks ?? null,
        popularity: fans,
        popularity_rank: idx,
      });
    });
  })();

  const mbPromise = (async () => {
    const escaped = escapeLucene(cleanQ);
    const rgRes = await fetchMusicBrainzRateLimited(
      `https://musicbrainz.org/ws/2/release-group?query=(releasegroup:"${encodeURIComponent(escaped)}"%20OR%20releasegroup:${encodeURIComponent(escaped)})%20AND%20(primarytype:album%20OR%20primarytype:ep)&fmt=json&limit=60&offset=0`
    );
    if (!rgRes.ok) throw new Error(`MusicBrainz album status ${rgRes.status}`);

    const rgData = await rgRes.json().catch(() => null);
    for (const rg of rgData?.['release-groups'] || []) {
      const secondary = (rg['secondary-types'] || []).map((s) => s.toLowerCase());
      const primary = (rg['primary-type'] || '').toLowerCase();
      let recordType = primary === 'ep' ? 'ep' : 'album';
      if (secondary.includes('compilation') || secondary.includes('live')) recordType = 'compile';
      collector.add({
        external_id: rg.id,
        source: 'musicbrainz',
        title: rg.title,
        artist: rg['artist-credit']?.[0]?.name || 'Unknown Artist',
        year: rg['first-release-date']?.substring(0, 4) || null,
        cover_url: `https://coverartarchive.org/release-group/${rg.id}/front-250`,
        record_type: recordType,
      });
    }
  })();

  const itunesPromise = (async () => {
    const itunesRes = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(cleanQ)}&entity=album&limit=50`
    );
    if (!itunesRes.ok) return;
    const itunesData = await itunesRes.json().catch(() => null);
    (itunesData?.results || []).forEach((item, idx) => {
      collector.add(mapItunesItem(item, null, idx));
    });
  })();

  const [dzRes, mbRes, itunesRes] = await Promise.allSettled([deezerPromise, mbPromise, itunesPromise]);
  if (dzRes.status === 'rejected') console.warn('Deezer album search error:', dzRes.reason?.message);
  if (mbRes.status === 'rejected') console.warn('MusicBrainz album search error:', mbRes.reason?.message);
  if (itunesRes.status === 'rejected') console.warn('iTunes album search error:', itunesRes.reason?.message);

  if (
    collector.size() === 0 &&
    dzRes.status === 'rejected' &&
    mbRes.status === 'rejected' &&
    itunesRes.status === 'rejected'
  ) {
    throw new Error('No se pudo conectar con el servicio de música');
  }

  return rankSearchResults(collector.values(), cleanQ, 'album');
}

async function fetchFullSongResults(cleanQ) {
  const collector = createAlbumCollector();

  const deezerPromise = (async () => {
    const res = await fetchWithTimeout(
      `https://api.deezer.com/search/track?q=${encodeURIComponent(cleanQ)}&limit=40`
    );
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    (data?.data || []).forEach((item, idx) => {
      if (!item?.album?.title || !item?.artist?.name) return;
      collector.add({
        external_id: `deezer-${item.album.id}`,
        source: 'deezer',
        title: item.album.title,
        artist: item.artist.name,
        year: null,
        cover_url: item.album.cover_xl || item.album.cover_big || item.album.cover_medium || null,
        matched_track: item.title,
        popularity: Number(item.rank || 0),
        popularity_rank: idx,
        record_type: 'album',
      });
    });
  })();

  const mbPromise = (async () => {
    const escaped = escapeLucene(cleanQ);
    const recRes = await fetchMusicBrainzRateLimited(
      `https://musicbrainz.org/ws/2/recording?query=recording:"${encodeURIComponent(escaped)}"%20OR%20recording:${encodeURIComponent(escaped)}&fmt=json&limit=60&offset=0`
    );
    if (!recRes.ok) throw new Error(`MusicBrainz recording status ${recRes.status}`);

    const recData = await recRes.json().catch(() => null);
    for (const rec of recData?.recordings || []) {
      const artistName = rec['artist-credit']?.[0]?.name || 'Unknown Artist';
      const releases = rec.releases || [];
      const preferredRel =
        releases.find((r) => r['release-group']?.['primary-type'] === 'Album') || releases[0];

      if (preferredRel) {
        const rgId = preferredRel['release-group']?.id || preferredRel.id;
        const albumTitle = preferredRel['release-group']?.title || preferredRel.title;
        if (albumTitle) {
          collector.add({
            external_id: rgId,
            source: 'musicbrainz',
            title: albumTitle,
            artist: artistName,
            year: preferredRel.date?.substring(0, 4) || null,
            cover_url: `https://coverartarchive.org/release-group/${rgId}/front-250`,
            matched_track: rec.title,
          });
        }
      }
    }
  })();

  const itunesPromise = (async () => {
    const songRes = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(cleanQ)}&entity=song&limit=50`
    );
    if (!songRes.ok) return;
    const songData = await songRes.json().catch(() => null);
    (songData?.results || []).forEach((item, idx) => {
      if (item.collectionName && item.artistName) {
        collector.add(mapItunesItem(item, item.trackName, idx));
      }
    });
  })();

  const [dzRes, mbRes, itunesRes] = await Promise.allSettled([deezerPromise, mbPromise, itunesPromise]);
  if (dzRes.status === 'rejected') console.warn('Deezer song search error:', dzRes.reason?.message);
  if (mbRes.status === 'rejected') console.warn('MusicBrainz song search error:', mbRes.reason?.message);
  if (itunesRes.status === 'rejected') console.warn('iTunes song search error:', itunesRes.reason?.message);

  if (
    collector.size() === 0 &&
    dzRes.status === 'rejected' &&
    mbRes.status === 'rejected' &&
    itunesRes.status === 'rejected'
  ) {
    throw new Error('No se pudo conectar con el servicio de música');
  }

  return rankSearchResults(collector.values(), cleanQ, 'song');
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