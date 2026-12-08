import db from './db.js';
import { canonicalAlbumTitle, normalizeSearchText } from './search.js';

const activeSyncJobs = new Map();
const TRACKLIST_DB_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 días
const TRACK_ALBUM_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días
const NOISY_ALBUM_RE = /\b(karaoke|tribute|lullaby|ringtone|8-bit|greatest hits|best of|compilation|anthology|box set)\b/i;

let lastLastfmCallAt = 0;
let lastCatalogCallAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeMusicText(str) {
  return String(str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeTrackTitle(str) {
  const base = normalizeMusicText(str);
  const stripped = base
    .replace(
      /\s*[-–—]\s*(remaster(ed)?|deluxe|bonus track|live|mono|stereo|radio edit|single version|explicit|clean).*$/i,
      ''
    )
    .replace(
      /\s*\((remaster(ed)?|deluxe|bonus track|live|mono|stereo|radio edit|single version|explicit|clean|feat\.?[^)]*|ft\.?[^)]*)\)\s*/gi,
      ' '
    )
    .replace(
      /\s*\[(remaster(ed)?|deluxe|bonus track|live|mono|stereo|radio edit|single version|explicit|clean|feat\.?[^\]]*|ft\.?[^\]]*)\]\s*/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length >= 2 ? stripped : base;
}

export function canonicalAlbumKey(artist, title) {
  const artistKey = normalizeSearchText(artist);
  const titleKey = canonicalAlbumTitle(title);
  if (!artistKey || !titleKey) return '';
  return `${artistKey}:::${titleKey}`;
}

export function getSyncJob(userId) {
  return activeSyncJobs.get(userId) || null;
}

export function startSyncJob(userId, source, message) {
  const existing = activeSyncJobs.get(userId);
  if (existing && existing.status === 'running') {
    return { alreadyRunning: true, job: existing };
  }

  const job = {
    status: 'running',
    source,
    phase: 'preparing',
    message: message || 'Iniciando sincronización...',
    albums_page: 0,
    albums_total_pages: 0,
    tracks_page: 0,
    tracks_total_pages: 0,
    tracks_fetched: 0,
    resolved_checked: 0,
    resolved_total: 0,
    tracklists_checked: 0,
    tracklists_total: 0,
    imported: 0,
    updated: 0,
    partially_listened: 0,
    total_found: 0,
    started_at: Date.now(),
    finished_at: null,
    error: null,
  };

  activeSyncJobs.set(userId, job);
  return { alreadyRunning: false, job };
}

async function fetchJsonWithTimeout(url, fetchImpl = fetch, timeoutMs = 10000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    clearTimeout(timeoutId);
    return null;
  }
}

async function fetchCatalogRateLimited(url, fetchImpl = fetch) {
  if (fetchImpl === fetch) {
    const wait = 140 - (Date.now() - lastCatalogCallAt);
    if (wait > 0) await sleep(wait);
    lastCatalogCallAt = Date.now();
  }
  return fetchJsonWithTimeout(url, fetchImpl, 9000);
}

export async function fetchLastfmWithRetry(url, retries = 3, fetchImpl = fetch) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (fetchImpl === fetch) {
      const wait = 240 - (Date.now() - lastLastfmCallAt);
      if (wait > 0) await sleep(wait);
      lastLastfmCallAt = Date.now();
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (res.status === 429) {
        await sleep(3000 * (attempt + 1));
        continue;
      }

      if (!res.ok) {
        if (res.status >= 500 && attempt < retries) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        return null;
      }

      const data = await res.json().catch(() => null);
      if (data?.error === 29) {
        await sleep(3500 * (attempt + 1));
        continue;
      }

      return data;
    } catch {
      clearTimeout(timeoutId);
      if (attempt < retries) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
  return null;
}

function artistRoughMatch(a, b) {
  const na = normalizeSearchText(a);
  const nb = normalizeSearchText(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

function albumRoughMatch(a, b) {
  const ca = canonicalAlbumTitle(a);
  const cb = canonicalAlbumTitle(b);
  if (!ca || !cb) return false;
  return ca === cb || ca.includes(cb) || cb.includes(ca);
}

export async function resolveTrackToAlbum(
  artist,
  trackTitle,
  { fetchImpl = fetch, database = db } = {}
) {
  const artistNorm = normalizeMusicText(artist);
  const trackNorm = normalizeTrackTitle(trackTitle);
  if (!artistNorm || !trackNorm) return null;

  const cached = database
    .prepare(
      'SELECT album_title, artist_name, cover_url, year, updated_at FROM track_album_cache WHERE artist_norm = ? AND track_norm = ?'
    )
    .get(artistNorm, trackNorm);

  if (cached) {
    const updatedMs = Date.parse(`${cached.updated_at}Z`) || 0;
    if (Date.now() - updatedMs < TRACK_ALBUM_CACHE_TTL_MS) {
      return cached.album_title
        ? {
            albumTitle: cached.album_title,
            artistName: cached.artist_name || artist,
            coverUrl: cached.cover_url || null,
            year: cached.year || null,
          }
        : null;
    }
  }

  let resolved = null;

  // 1. iTunes Song Search
  const itunesData = await fetchCatalogRateLimited(
    `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${trackTitle}`)}&entity=song&limit=6`,
    fetchImpl
  );
  const itunesResults = Array.isArray(itunesData?.results) ? itunesData.results : [];
  if (itunesResults.length > 0) {
    const ranked = itunesResults
      .filter((r) => r.collectionName && r.artistName && r.trackName)
      .map((r) => {
        let score = 0;
        if (artistRoughMatch(r.artistName, artist)) score += 4;
        if (normalizeTrackTitle(r.trackName) === trackNorm) score += 4;
        else if (normalizeSearchText(r.trackName).includes(normalizeSearchText(trackNorm))) score += 2;
        if (NOISY_ALBUM_RE.test(r.collectionName)) score -= 3;
        if (/\s*-\s*single$/i.test(r.collectionName)) score -= 1;
        return { item: r, score };
      })
      .filter((x) => x.score >= 4)
      .sort((a, b) => b.score - a.score);

    if (ranked.length > 0) {
      const best = ranked[0].item;
      resolved = {
        albumTitle: best.collectionName.trim(),
        artistName: best.artistName.trim(),
        coverUrl: best.artworkUrl100?.replace('100x100bb', '600x600bb') || null,
        year: best.releaseDate?.substring(0, 4) || null,
      };
    }
  }

  // 2. Deezer Track Search fallback
  if (!resolved) {
    const dzData = await fetchCatalogRateLimited(
      `https://api.deezer.com/search/track?q=${encodeURIComponent(`${artist} ${trackTitle}`)}&limit=6`,
      fetchImpl
    );
    const dzResults = Array.isArray(dzData?.data) ? dzData.data : [];
    const bestDz = dzResults.find(
      (r) =>
        r?.album?.title &&
        r?.artist?.name &&
        artistRoughMatch(r.artist.name, artist) &&
        (normalizeTrackTitle(r.title) === trackNorm ||
          normalizeSearchText(r.title).includes(normalizeSearchText(trackNorm)))
    );
    if (bestDz) {
      resolved = {
        albumTitle: bestDz.album.title.trim(),
        artistName: bestDz.artist.name.trim(),
        coverUrl: bestDz.album.cover_xl || bestDz.album.cover_big || null,
        year: null,
      };
    }
  }

  database
    .prepare(
      `INSERT INTO track_album_cache (artist_norm, track_norm, album_title, artist_name, cover_url, year, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(artist_norm, track_norm) DO UPDATE SET
         album_title = excluded.album_title,
         artist_name = excluded.artist_name,
         cover_url = excluded.cover_url,
         year = excluded.year,
         updated_at = datetime('now')`
    )
    .run(
      artistNorm,
      trackNorm,
      resolved?.albumTitle || null,
      resolved?.artistName || null,
      resolved?.coverUrl || null,
      resolved?.year || null
    );

  return resolved;
}

export async function getAlbumMetadataAndTracklist(
  artist,
  albumTitle,
  { apiKey = process.env.LASTFM_API_KEY, fetchImpl = fetch, database = db } = {}
) {
  const artistNorm = normalizeMusicText(artist);
  const albumNorm = normalizeMusicText(albumTitle);
  if (!artistNorm || !albumNorm) return { tracks: null, coverUrl: null, year: null };

  const cachedRow = database
    .prepare(
      'SELECT tracks_json, cover_url, year, updated_at FROM album_tracklists_cache WHERE artist_norm = ? AND album_norm = ?'
    )
    .get(artistNorm, albumNorm);

  if (cachedRow) {
    const updatedMs = Date.parse(`${cachedRow.updated_at}Z`) || 0;
    if (Date.now() - updatedMs < TRACKLIST_DB_TTL_MS) {
      try {
        const parsed = JSON.parse(cachedRow.tracks_json);
        return {
          tracks: Array.isArray(parsed) && parsed.length > 0 ? parsed : null,
          coverUrl: cachedRow.cover_url || null,
          year: cachedRow.year || null,
        };
      } catch {
        // Re-fetch if corrupted
      }
    }
  }

  let names = [];
  let coverUrl = null;
  let year = null;

  // 1. iTunes Album Search + Lookup (gratis, devuelve tracklist + portada HD + año)
  const searchData = await fetchCatalogRateLimited(
    `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${albumTitle}`)}&entity=album&limit=5`,
    fetchImpl
  );
  const itunesAlbums = Array.isArray(searchData?.results) ? searchData.results : [];
  const bestItunes = itunesAlbums.find(
    (r) =>
      r.collectionId &&
      artistRoughMatch(r.artistName, artist) &&
      albumRoughMatch(r.collectionName, albumTitle)
  );

  if (bestItunes) {
    coverUrl = bestItunes.artworkUrl100?.replace('100x100bb', '600x600bb') || null;
    year = bestItunes.releaseDate?.substring(0, 4) || null;
    const lookupData = await fetchCatalogRateLimited(
      `https://itunes.apple.com/lookup?id=${encodeURIComponent(bestItunes.collectionId)}&entity=song`,
      fetchImpl
    );
    const trackRows = (lookupData?.results || []).filter(
      (item) => item.wrapperType === 'track' && item.trackName
    );
    names = trackRows.map((item) => item.trackName.trim()).filter(Boolean);
  }

  // 2. Deezer fallback
  if (names.length === 0) {
    const dzSearch = await fetchCatalogRateLimited(
      `https://api.deezer.com/search/album?q=${encodeURIComponent(`${artist} ${albumTitle}`)}&limit=5`,
      fetchImpl
    );
    const bestDz = (dzSearch?.data || []).find(
      (r) => r?.id && artistRoughMatch(r.artist?.name, artist) && albumRoughMatch(r.title, albumTitle)
    );
    if (bestDz) {
      if (!coverUrl) coverUrl = bestDz.cover_xl || bestDz.cover_big || null;
      const dzTracks = await fetchCatalogRateLimited(
        `https://api.deezer.com/album/${encodeURIComponent(bestDz.id)}/tracks?limit=100`,
        fetchImpl
      );
      names = (dzTracks?.data || []).map((t) => (t?.title || '').trim()).filter(Boolean);
    }
  }

  // 3. Last.fm fallback (si existe API key)
  if (names.length === 0 && apiKey) {
    const lfmUrl = `https://ws.audioscrobbler.com/2.0/?method=album.getinfo&api_key=${encodeURIComponent(
      apiKey
    )}&artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(albumTitle)}&format=json`;
    const data = await fetchLastfmWithRetry(lfmUrl, 2, fetchImpl);
    if (data && !data.error) {
      if (!coverUrl) {
        const img = data.album?.image?.find?.((i) => i.size === 'extralarge' || i.size === 'large')?.['#text'];
        if (img) coverUrl = img;
      }
      let rawTracks = data.album?.tracks?.track;
      if (rawTracks) {
        if (!Array.isArray(rawTracks)) rawTracks = [rawTracks];
        names = rawTracks
          .map((t) => (typeof t === 'string' ? t : t?.name))
          .map((n) => (n || '').trim())
          .filter(Boolean);
      }
    }
  }

  database
    .prepare(
      `INSERT INTO album_tracklists_cache (artist_norm, album_norm, tracks_json, cover_url, year, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(artist_norm, album_norm) DO UPDATE SET
         tracks_json = excluded.tracks_json,
         cover_url = COALESCE(excluded.cover_url, album_tracklists_cache.cover_url),
         year = COALESCE(excluded.year, album_tracklists_cache.year),
         updated_at = datetime('now')`
    )
    .run(artistNorm, albumNorm, JSON.stringify(names), coverUrl, year);

  return {
    tracks: names.length > 0 ? names : null,
    coverUrl,
    year,
  };
}

function chooseCleanerTitle(currentTitle, candidateTitle) {
  if (!currentTitle) return candidateTitle;
  if (!candidateTitle) return currentTitle;
  return candidateTitle.length < currentTitle.length ? candidateTitle : currentTitle;
}

export async function ingestListeningHistory({
  userId,
  source = 'import',
  mode = 'snapshot',
  tracks = [],
  albums = [],
  includeAllLifetimeAlbums = false,
  job = null,
  apiKey = process.env.LASTFM_API_KEY,
  fetchImpl = fetch,
  database = db,
}) {
  const collectedAlbums = new Map();
  const addAlbumEntry = ({
    title,
    artist,
    externalId = null,
    coverUrl = null,
    year = null,
    playcount = 1,
    albumSource = source,
  }) => {
    const cleanTitle = String(title || '').trim();
    const cleanArtist = String(artist || '').trim();
    if (!cleanTitle || !cleanArtist || cleanTitle === '(null)' || cleanArtist === '(null)') return;

    const cKey = canonicalAlbumKey(cleanArtist, cleanTitle);
    if (!cKey) return;

    const artistNorm = normalizeMusicText(cleanArtist);
    const albumNorm = normalizeMusicText(cleanTitle);

    if (!collectedAlbums.has(cKey)) {
      collectedAlbums.set(cKey, {
        canonicalKey: cKey,
        title: cleanTitle,
        artist: cleanArtist,
        artistNorm,
        albumNorm,
        externalId: externalId || `${albumSource}-${cKey}`,
        source: albumSource,
        coverUrl: coverUrl || null,
        year: year || null,
        playcount: Number(playcount) || 1,
      });
    } else {
      const existing = collectedAlbums.get(cKey);
      existing.title = chooseCleanerTitle(existing.title, cleanTitle);
      if (!existing.coverUrl && coverUrl) existing.coverUrl = coverUrl;
      if (!existing.year && year) existing.year = year;
      if (Number(playcount) > existing.playcount) existing.playcount = Number(playcount);
    }
  };

  for (const alb of albums) {
    addAlbumEntry(alb);
  }

  // FASE 1: Resolver álbumes faltantes (ej. YouTube Music Takeout o Spotify Account Data)
  const resolvedTracks = [];
  const missingAlbumGroups = new Map();

  for (const t of tracks) {
    const artist = String(t?.artist || '').trim();
    const trackTitle = String(t?.track || t?.title || '').trim();
    const album = String(t?.album || '').trim();
    if (!artist || !trackTitle) continue;

    const count = Math.max(1, Number(t?.count || t?.play_count || 1));
    const lastPlayedUts = Math.max(0, Math.floor(Number(t?.last_played_uts || t?.uts || 0)));

    if (album) {
      resolvedTracks.push({
        artist,
        album,
        trackTitle,
        count,
        lastPlayedUts,
        coverUrl: t?.coverUrl || null,
        year: t?.year || null,
      });
    } else {
      const mKey = `${normalizeMusicText(artist)}:::${normalizeTrackTitle(trackTitle)}`;
      if (!missingAlbumGroups.has(mKey)) {
        missingAlbumGroups.set(mKey, { artist, trackTitle, count, lastPlayedUts });
      } else {
        const entry = missingAlbumGroups.get(mKey);
        entry.count += count;
        if (lastPlayedUts > entry.lastPlayedUts) entry.lastPlayedUts = lastPlayedUts;
      }
    }
  }

  let resolvedMissingCount = 0;
  let unresolvedMissingCount = 0;

  if (missingAlbumGroups.size > 0) {
    if (job) {
      job.phase = 'resolving';
      job.resolved_total = missingAlbumGroups.size;
      job.resolved_checked = 0;
      job.message = `Identificando álbumes (${missingAlbumGroups.size} canciones)...`;
    }

    for (const item of missingAlbumGroups.values()) {
      const found = await resolveTrackToAlbum(item.artist, item.trackTitle, { fetchImpl, database });
      if (job) {
        job.resolved_checked += 1;
        if (job.resolved_checked % 10 === 0 || job.resolved_checked === job.resolved_total) {
          job.message = `Identificando álbumes (${job.resolved_checked}/${job.resolved_total})...`;
        }
      }

      if (found?.albumTitle) {
        resolvedMissingCount += 1;
        resolvedTracks.push({
          artist: found.artistName || item.artist,
          album: found.albumTitle,
          trackTitle: item.trackTitle,
          count: item.count,
          lastPlayedUts: item.lastPlayedUts,
          coverUrl: found.coverUrl || null,
          year: found.year || null,
        });
      } else {
        unresolvedMissingCount += 1;
      }
    }
  }

  // Agregar pistas entrantes antes de guardar en SQLite
  const trackBatches = new Map();
  for (const t of resolvedTracks) {
    const artistNorm = normalizeMusicText(t.artist);
    const albumNorm = normalizeMusicText(t.album);
    const trackNorm = normalizeTrackTitle(t.trackTitle);
    if (!artistNorm || !albumNorm || !trackNorm) continue;

    addAlbumEntry({
      title: t.album,
      artist: t.artist,
      coverUrl: t.coverUrl,
      year: t.year,
      playcount: t.count,
    });

    const tKey = `${artistNorm}:::${albumNorm}:::${trackNorm}`;
    if (!trackBatches.has(tKey)) {
      trackBatches.set(tKey, {
        artistNorm,
        albumNorm,
        trackNorm,
        trackTitle: t.trackTitle,
        count: t.count,
        lastUts: t.lastPlayedUts,
      });
    } else {
      const existing = trackBatches.get(tKey);
      existing.count += t.count;
      if (t.lastPlayedUts > existing.lastUts) existing.lastUts = t.lastPlayedUts;
    }
  }

  // Persistir pistas con regla idempotente (snapshot vs incremental)
  if (trackBatches.size > 0) {
    const upsertSql =
      mode === 'incremental'
        ? `INSERT INTO user_lastfm_tracks (user_id, artist_norm, album_norm, track_norm, track_title, play_count, last_played_uts, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, artist_norm, album_norm, track_norm) DO UPDATE SET
             play_count = CASE
               WHEN excluded.last_played_uts > user_lastfm_tracks.last_played_uts THEN user_lastfm_tracks.play_count + excluded.play_count
               ELSE user_lastfm_tracks.play_count
             END,
             last_played_uts = MAX(user_lastfm_tracks.last_played_uts, excluded.last_played_uts)`
        : `INSERT INTO user_lastfm_tracks (user_id, artist_norm, album_norm, track_norm, track_title, play_count, last_played_uts, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, artist_norm, album_norm, track_norm) DO UPDATE SET
             play_count = MAX(user_lastfm_tracks.play_count, excluded.play_count),
             last_played_uts = MAX(user_lastfm_tracks.last_played_uts, excluded.last_played_uts)`;

    const upsertTrack = database.prepare(upsertSql);
    database.transaction(() => {
      for (const item of trackBatches.values()) {
        upsertTrack.run(
          userId,
          item.artistNorm,
          item.albumNorm,
          item.trackNorm,
          item.trackTitle,
          item.count,
          item.lastUts,
          source
        );
      }
    })();
  }

  // Cargar historial completo de pistas del usuario agrupado por clave canónica
  const allSavedTracks = database
    .prepare('SELECT artist_norm, album_norm, track_norm, track_title FROM user_lastfm_tracks WHERE user_id = ?')
    .all(userId);

  const lifetimeTracksByCanonical = new Map();
  for (const row of allSavedTracks) {
    const cKey = canonicalAlbumKey(row.artist_norm, row.album_norm);
    if (!cKey) continue;
    if (!lifetimeTracksByCanonical.has(cKey)) lifetimeTracksByCanonical.set(cKey, new Set());
    lifetimeTracksByCanonical.get(cKey).add(row.track_norm);
    if (includeAllLifetimeAlbums) {
      addAlbumEntry({ title: row.album_norm, artist: row.artist_norm, playcount: 1 });
    }
  }

  // FASE 2: Tracklists oficiales, portadas y clasificación Escuchado vs Parcial
  if (job) {
    job.phase = 'analyzing';
    job.tracklists_total = collectedAlbums.size;
    job.tracklists_checked = 0;
  }

  const albumDecisions = new Map();

  for (const [cKey, item] of collectedAlbums.entries()) {
    if (job) {
      job.tracklists_checked += 1;
      if (job.tracklists_checked % 10 === 0 || job.tracklists_checked === job.tracklists_total) {
        job.message = `Verificando álbumes (${job.tracklists_checked}/${job.tracklists_total})...`;
      }
    }

    const scrobbledSet = lifetimeTracksByCanonical.get(cKey) || new Set();
    let officialTracks = null;

    if (scrobbledSet.size > 0 || !item.coverUrl) {
      const meta = await getAlbumMetadataAndTracklist(item.artist, item.title, {
        apiKey,
        fetchImpl,
        database,
      });
      officialTracks = meta.tracks;
      if (!item.coverUrl && meta.coverUrl) item.coverUrl = meta.coverUrl;
      if (!item.year && meta.year) item.year = meta.year;
    }

    let status = 'listened';
    let matchedCount = 0;

    if (officialTracks && officialTracks.length > 0 && scrobbledSet.size > 0) {
      for (const tName of officialTracks) {
        if (scrobbledSet.has(normalizeTrackTitle(tName))) {
          matchedCount += 1;
        }
      }

      if (matchedCount >= officialTracks.length) {
        status = 'listened';
      } else if (matchedCount > 0) {
        status = 'partially_listened';
      } else {
        status = 'listened';
      }
    }

    albumDecisions.set(cKey, {
      status,
      officialTracks,
      scrobbledSet,
      matchedCount,
    });
  }

  // FASE 3: Fusión transaccional anti-solapamiento
  if (job) {
    job.phase = 'saving';
    job.message = 'Guardando cambios sin duplicados...';
  }

  let imported = 0;
  let updated = 0;
  let partialCount = 0;

  const existingUserAlbumRows = database
    .prepare(
      `SELECT ua.id, ua.album_id, ua.status, ua.rating, ua.note, ua.pending_recommendation,
              a.title, a.artist, a.cover_url, a.year
       FROM user_albums ua
       JOIN albums a ON a.id = ua.album_id
       WHERE ua.user_id = ?`
    )
    .all(userId);

  const existingByCanonical = new Map();
  for (const row of existingUserAlbumRows) {
    const cKey = canonicalAlbumKey(row.artist, row.title);
    if (cKey && !existingByCanonical.has(cKey)) {
      existingByCanonical.set(cKey, row);
    }
  }

  const insertAlbum = database.prepare(
    'INSERT OR IGNORE INTO albums (external_id, source, title, artist, year, cover_url) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const getAlbumByExt = database.prepare('SELECT id, cover_url, year FROM albums WHERE external_id = ? AND source = ?');
  const fillAlbumMeta = database.prepare(
    'UPDATE albums SET cover_url = COALESCE(cover_url, ?), year = COALESCE(year, ?) WHERE id = ?'
  );

  const insertUserAlbum = database.prepare(
    'INSERT INTO user_albums (user_id, album_id, status, pending_recommendation) VALUES (?, ?, ?, 0)'
  );
  const updateUserAlbumStatus = database.prepare(
    "UPDATE user_albums SET status = ?, pending_recommendation = 0, updated_at = datetime('now') WHERE id = ?"
  );
  const getExistingTracks = database.prepare(
    'SELECT track_title, listened FROM user_album_tracks WHERE user_album_id = ?'
  );
  const deleteTracks = database.prepare('DELETE FROM user_album_tracks WHERE user_album_id = ?');
  const insertTrack = database.prepare(
    'INSERT OR REPLACE INTO user_album_tracks (user_album_id, track_title, track_number, listened) VALUES (?, ?, ?, ?)'
  );

  database.transaction(() => {
    for (const [cKey, item] of collectedAlbums.entries()) {
      const decision = albumDecisions.get(cKey) || {
        status: 'listened',
        officialTracks: null,
        scrobbledSet: new Set(),
        matchedCount: 0,
      };

      const existing = existingByCanonical.get(cKey);
      let userAlbumId;
      let finalStatus = decision.status;

      if (existing) {
        userAlbumId = existing.id;
        if ((!existing.cover_url && item.coverUrl) || (!existing.year && item.year)) {
          fillAlbumMeta.run(item.coverUrl || null, item.year || null, existing.album_id);
        }

        const hasManualFeedback = existing.rating != null || Boolean(existing.note);

        if (existing.pending_recommendation === 1) {
          updateUserAlbumStatus.run(decision.status, existing.id);
          updated += 1;
        } else if (existing.status === 'to_listen') {
          updateUserAlbumStatus.run(decision.status, existing.id);
          updated += 1;
        } else if (existing.status === 'partially_listened' && decision.status === 'listened') {
          updateUserAlbumStatus.run('listened', existing.id);
          updated += 1;
        } else if (
          source === 'lastfm' &&
          existing.status === 'listened' &&
          decision.status === 'partially_listened' &&
          !hasManualFeedback
        ) {
          updateUserAlbumStatus.run('partially_listened', existing.id);
          updated += 1;
        } else {
          finalStatus = existing.status;
        }

        existing.status = finalStatus;
        existing.pending_recommendation = 0;
      } else {
        insertAlbum.run(item.externalId, item.source, item.title, item.artist, item.year, item.coverUrl);
        const dbAlbum = getAlbumByExt.get(item.externalId, item.source);
        if (!dbAlbum) continue;

        if ((!dbAlbum.cover_url && item.coverUrl) || (!dbAlbum.year && item.year)) {
          fillAlbumMeta.run(item.coverUrl || null, item.year || null, dbAlbum.id);
        }

        const info = insertUserAlbum.run(userId, dbAlbum.id, decision.status);
        userAlbumId = info.lastInsertRowid;
        imported += 1;

        existingByCanonical.set(cKey, {
          id: userAlbumId,
          album_id: dbAlbum.id,
          status: decision.status,
          rating: null,
          note: null,
          pending_recommendation: 0,
          title: item.title,
          artist: item.artist,
          cover_url: item.coverUrl,
          year: item.year,
        });
      }

      if (finalStatus === 'partially_listened') {
        partialCount += 1;
      }

      if (decision.officialTracks && decision.officialTracks.length > 0 && decision.matchedCount > 0) {
        const prevRows = getExistingTracks.all(userAlbumId);
        const prevCheckedSet = new Set(
          prevRows.filter((r) => r.listened === 1).map((r) => normalizeTrackTitle(r.track_title))
        );

        deleteTracks.run(userAlbumId);
        decision.officialTracks.forEach((trackName, idx) => {
          const norm = normalizeTrackTitle(trackName);
          const isListened =
            finalStatus === 'listened' ||
            decision.scrobbledSet.has(norm) ||
            prevCheckedSet.has(norm)
              ? 1
              : 0;
          insertTrack.run(userAlbumId, trackName, idx + 1, isListened);
        });
      }
    }
  })();

  const summary = {
    total_found: collectedAlbums.size,
    imported,
    updated,
    partially_listened: partialCount,
    resolved_albums: resolvedMissingCount,
    unresolved_tracks: unresolvedMissingCount,
  };

  if (job) {
    job.status = 'completed';
    job.phase = 'done';
    job.imported = imported;
    job.updated = updated;
    job.partially_listened = partialCount;
    job.total_found = collectedAlbums.size;
    job.finished_at = Date.now();
    job.message = `Completado: ${collectedAlbums.size} álbumes (${imported} nuevos${
      partialCount > 0 ? `, ${partialCount} parciales` : ''
    })`;
  }

  return summary;
}

export async function ingestSingleScrobble({
  userId,
  artist,
  album = '',
  track,
  uts = Math.floor(Date.now() / 1000),
  fetchImpl = fetch,
  database = db,
}) {
  const cleanArtist = String(artist || '').trim();
  const cleanTrack = String(track || '').trim();
  if (!cleanArtist || !cleanTrack) return { ok: false, skipped: true };

  const result = await ingestListeningHistory({
    userId,
    source: 'scrobble',
    mode: 'incremental',
    tracks: [
      {
        artist: cleanArtist,
        album: String(album || '').trim(),
        track: cleanTrack,
        count: 1,
        last_played_uts: Math.max(1, Math.floor(Number(uts) || Date.now() / 1000)),
      },
    ],
    fetchImpl,
    database,
  });

  database
    .prepare("UPDATE users SET last_scrobble_at = datetime('now'), last_scrobble_track = ? WHERE id = ?")
    .run(`${cleanArtist} — ${cleanTrack}`, userId);

  return { ok: true, ...result };
}

export async function runLastfmBackgroundSync(
  userId,
  lastfmUser,
  apiKey,
  { fetchImpl = fetch, database = db } = {}
) {
  const job = activeSyncJobs.get(userId);
  if (!job) return;

  try {
    const userRow = database
      .prepare('SELECT lastfm_last_sync_uts, lastfm_synced_user FROM users WHERE id = ?')
      .get(userId);

    const normalizedUser = lastfmUser.toLowerCase().trim();
    const isSameLastfmAccount =
      (userRow?.lastfm_synced_user || '').toLowerCase().trim() === normalizedUser;

    const lastSyncUts = isSameLastfmAccount ? Number(userRow?.lastfm_last_sync_uts || 0) : 0;

    if (!isSameLastfmAccount) {
      database.prepare("DELETE FROM user_lastfm_tracks WHERE user_id = ? AND source = 'lastfm'").run(userId);
      database
        .prepare('UPDATE users SET lastfm_last_sync_uts = 0, lastfm_synced_user = ? WHERE id = ?')
        .run(normalizedUser, userId);
    }

    // FASE 1: Obtener catálogo de álbumes de Last.fm
    job.phase = 'albums';
    job.message = 'Obteniendo álbumes de Last.fm...';

    const albums = [];
    let albumPage = 1;
    let albumTotalPages = 1;
    const maxAlbumPages = 40;

    while (albumPage <= albumTotalPages && albumPage <= maxAlbumPages) {
      const topUrl = `https://ws.audioscrobbler.com/2.0/?method=user.gettopalbums&user=${encodeURIComponent(
        lastfmUser
      )}&api_key=${encodeURIComponent(apiKey)}&format=json&limit=500&page=${albumPage}`;

      const data = await fetchLastfmWithRetry(topUrl, 3, fetchImpl);
      if (!data || data.error) {
        if (albumPage === 1) {
          throw new Error(data?.message || 'No se pudo leer el perfil de Last.fm');
        }
        break;
      }

      const attr = data?.topalbums?.['@attr'];
      if (attr?.totalPages) {
        albumTotalPages = parseInt(attr.totalPages, 10) || 1;
      }

      job.albums_page = albumPage;
      job.albums_total_pages = albumTotalPages;
      job.message = `Leyendo álbumes (${albumPage}/${albumTotalPages})...`;

      let rawAlbums = data?.topalbums?.album || [];
      if (!Array.isArray(rawAlbums)) rawAlbums = [rawAlbums];
      if (rawAlbums.length === 0) break;

      let hasValidPlaycount = false;
      for (const alb of rawAlbums) {
        const playcount = parseInt(alb.playcount || '0', 10);
        if (playcount >= 1 || !alb.playcount) {
          hasValidPlaycount = true;
          const artistName = typeof alb.artist === 'object' ? alb.artist?.name : alb.artist;
          const cover = alb.image?.find?.((i) => i.size === 'extralarge' || i.size === 'large')?.['#text'];
          albums.push({
            title: alb.name,
            artist: artistName,
            externalId:
              alb.mbid && alb.mbid.length > 10
                ? alb.mbid
                : `lastfm-${String(artistName || '').trim()}-${String(alb.name || '').trim()}`,
            coverUrl: cover || null,
            playcount: playcount || 1,
            albumSource: 'lastfm',
          });
        }
      }

      if (!hasValidPlaycount) break;
      albumPage++;
    }

    // FASE 2: Obtener historial de pistas
    job.phase = 'tracks';
    job.message = lastSyncUts > 0 ? 'Buscando nuevas escuchas...' : 'Leyendo historial de canciones...';

    const syncUpperUts = Math.floor(Date.now() / 1000);
    const fromParam = lastSyncUts > 0 ? `&from=${lastSyncUts + 1}` : '';
    const toParam = `&to=${syncUpperUts}`;

    let trackPage = 1;
    let trackTotalPages = 1;
    const maxTrackPages = 500;
    let maxUtsSeen = lastSyncUts;
    const tracks = [];

    while (trackPage <= trackTotalPages && trackPage <= maxTrackPages) {
      const recentUrl = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(
        lastfmUser
      )}&api_key=${encodeURIComponent(apiKey)}&format=json&limit=200&page=${trackPage}${fromParam}${toParam}`;

      const recentData = await fetchLastfmWithRetry(recentUrl, 3, fetchImpl);
      if (!recentData || recentData.error) break;

      const rAttr = recentData?.recenttracks?.['@attr'];
      if (rAttr?.totalPages) {
        trackTotalPages = Math.min(maxTrackPages, parseInt(rAttr.totalPages, 10) || 1);
      }

      job.tracks_page = trackPage;
      job.tracks_total_pages = trackTotalPages;
      job.message = `Leyendo escuchas (${trackPage}/${trackTotalPages})...`;

      let rawTracks = recentData?.recenttracks?.track || [];
      if (!Array.isArray(rawTracks)) rawTracks = [rawTracks];
      if (rawTracks.length === 0) break;

      for (const t of rawTracks) {
        if (t?.['@attr']?.nowplaying === 'true') continue;
        const uts = parseInt(t?.date?.uts || '0', 10);
        if (uts > maxUtsSeen) maxUtsSeen = uts;

        const albumName = (t.album?.['#text'] || '').trim();
        const artistName = (
          typeof t.artist === 'object' ? t.artist?.['#text'] || t.artist?.name : t.artist || ''
        ).trim();
        const trackTitle = (t.name || '').trim();
        const cover = t.image?.find?.((i) => i.size === 'large' || i.size === 'extralarge')?.['#text'];

        if (!artistName || !albumName || !trackTitle) continue;
        job.tracks_fetched += 1;
        tracks.push({
          artist: artistName,
          album: albumName,
          track: trackTitle,
          count: 1,
          last_played_uts: uts,
          coverUrl: cover || null,
        });
      }

      trackPage++;
    }

    database
      .prepare('UPDATE users SET lastfm_last_sync_uts = ?, lastfm_synced_user = ? WHERE id = ?')
      .run(maxUtsSeen, normalizedUser, userId);

    await ingestListeningHistory({
      userId,
      source: 'lastfm',
      mode: 'incremental',
      tracks,
      albums,
      includeAllLifetimeAlbums: true,
      job,
      apiKey,
      fetchImpl,
      database,
    });
  } catch (err) {
    console.error('Background Last.fm sync error:', err);
    job.status = 'error';
    job.finished_at = Date.now();
    job.error = err.message || 'Error al sincronizar con Last.fm';
    job.message = job.error;
  }
}
