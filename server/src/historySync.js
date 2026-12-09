import db from './db.js';
import { canonicalAlbumTitle, normalizeSearchText } from './search.js';

const activeSyncJobs = new Map();
const TRACKLIST_DB_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 días
const TRACK_ALBUM_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días
const MIN_VALID_ALBUM_TRACKS = 4;
const COMPLETE_LISTEN_RATIO = 0.8;
const SYNC_CONCURRENCY = 6;

const SINGLE_TITLE_RE = /\s*[-–—]\s*single$|\((?:single|single version)\)\s*$/i;
const COMPILATION_OR_NOISE_RE =
  /\b(karaoke|tribute|lullaby|ringtone|8-bit|greatest hits|best of|compilation|anthology|box\s*set|the collection|complete collection|essentials|ultimate collection|hits collection|now that'?s what i call)\b/i;

let lastLastfmCallAt = 0;
let deezerNextSlotAt = 0;
let itunesNextSlotAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isSuspectedSingleTitle(title) {
  const clean = String(title || '').trim();
  if (!clean) return false;
  return SINGLE_TITLE_RE.test(clean) || COMPILATION_OR_NOISE_RE.test(clean);
}

export function isSingleOrNoiseRelease({ title = '', recordType = null, trackCount = null } = {}) {
  const clean = String(title || '').trim();
  if (clean && COMPILATION_OR_NOISE_RE.test(clean)) return true;
  if (clean && SINGLE_TITLE_RE.test(clean)) return true;

  const rt = String(recordType || '').toLowerCase().trim();
  if (rt === 'single' || rt === 'compile' || rt === 'compilation') return true;

  const count = trackCount == null ? null : Number(trackCount);
  if (count != null && Number.isFinite(count) && count > 0 && count < MIN_VALID_ALBUM_TRACKS) {
    return true;
  }

  return false;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.from(items);
  if (list.length === 0) return [];
  const results = new Array(list.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, list.length));

  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  });

  await Promise.all(runners);
  return results;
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

async function reserveSlot(kind, minIntervalMs) {
  const now = Date.now();
  if (kind === 'deezer') {
    const scheduled = Math.max(now, deezerNextSlotAt);
    deezerNextSlotAt = scheduled + minIntervalMs;
    if (scheduled > now) await sleep(scheduled - now);
  } else {
    const scheduled = Math.max(now, itunesNextSlotAt);
    itunesNextSlotAt = scheduled + minIntervalMs;
    if (scheduled > now) await sleep(scheduled - now);
  }
}

async function fetchDeezerJson(url, fetchImpl = fetch, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (fetchImpl === fetch) {
      await reserveSlot('deezer', 95);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (res.status === 429) {
        if (fetchImpl === fetch) await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!res.ok) return null;

      const data = await res.json().catch(() => null);
      // Deezer quota limit exceeded error code 4
      if (data?.error?.code === 4) {
        if (attempt < retries) {
          if (fetchImpl === fetch) await sleep(1600 * (attempt + 1));
          continue;
        }
        return null;
      }
      if (data?.error) return null;
      return data;
    } catch {
      clearTimeout(timeoutId);
      if (attempt < retries && fetchImpl === fetch) {
        await sleep(800 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
  return null;
}

async function fetchItunesJson(url, fetchImpl = fetch, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (fetchImpl === fetch) {
      await reserveSlot('itunes', 350);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (res.status === 429 || res.status === 403) {
        if (attempt < retries && fetchImpl === fetch) {
          await sleep(2500 * (attempt + 1));
          continue;
        }
        return null;
      }
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      clearTimeout(timeoutId);
      if (attempt < retries && fetchImpl === fetch) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
  return null;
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

function createArtistTrackIndex(database = db, artistNorms = []) {
  const byArtist = new Map();
  const deezerAlbumCache = new Map();

  const register = ({
    artistName,
    albumTitle,
    tracks,
    coverUrl = null,
    year = null,
    recordType = null,
    deezerAlbumId = null,
    itunesCollectionId = null,
  }) => {
    if (!artistName || !albumTitle || !Array.isArray(tracks) || tracks.length < MIN_VALID_ALBUM_TRACKS) {
      return;
    }
    if (isSingleOrNoiseRelease({ title: albumTitle, recordType, trackCount: tracks.length })) {
      return;
    }
    const artistNorm = normalizeMusicText(artistName);
    const cKey = canonicalAlbumKey(artistName, albumTitle);
    if (!artistNorm || !cKey) return;

    if (!byArtist.has(artistNorm)) byArtist.set(artistNorm, new Map());
    const trackSet = new Set(tracks.map((t) => normalizeTrackTitle(t)).filter(Boolean));
    if (trackSet.size === 0) return;

    byArtist.get(artistNorm).set(cKey, {
      canonicalKey: cKey,
      albumTitle,
      artistName,
      coverUrl,
      year,
      recordType,
      trackCount: tracks.length,
      deezerAlbumId,
      itunesCollectionId,
      trackSet,
    });
  };

  if (artistNorms.length > 0) {
    const uniqueArtists = [...new Set(artistNorms.filter(Boolean))];
    const selectByArtist = database.prepare(
      `SELECT artist_norm, album_norm, tracks_json, cover_url, year, record_type, deezer_album_id, itunes_collection_id, updated_at
       FROM album_tracklists_cache
       WHERE artist_norm = ?`
    );
    for (const artistNorm of uniqueArtists) {
      const rows = selectByArtist.all(artistNorm);
      for (const row of rows) {
        const updatedMs = Date.parse(`${row.updated_at}Z`) || 0;
        if (Date.now() - updatedMs >= TRACKLIST_DB_TTL_MS) continue;
        try {
          const parsed = JSON.parse(row.tracks_json);
          if (Array.isArray(parsed) && parsed.length >= MIN_VALID_ALBUM_TRACKS) {
            register({
              artistName: row.artist_norm,
              albumTitle: row.album_norm,
              tracks: parsed,
              coverUrl: row.cover_url || null,
              year: row.year || null,
              recordType: row.record_type || null,
              deezerAlbumId: row.deezer_album_id || null,
              itunesCollectionId: row.itunes_collection_id || null,
            });
          }
        } catch {
          // Ignore malformed cache row
        }
      }
    }
  }

  return {
    register,
    deezerAlbumCache,
    findTrack(artist, trackNorm, excludeAlbumKeys = null) {
      const artistNorm = normalizeMusicText(artist);
      const albumsMap = byArtist.get(artistNorm);
      if (!albumsMap || !trackNorm) return null;

      let best = null;
      for (const entry of albumsMap.values()) {
        if (excludeAlbumKeys && excludeAlbumKeys.has(entry.canonicalKey)) continue;
        if (!entry.trackSet.has(trackNorm)) continue;
        if (!best) {
          best = entry;
          continue;
        }
        const bestIsAlbum = String(best.recordType || '').toLowerCase() === 'album';
        const curIsAlbum = String(entry.recordType || '').toLowerCase() === 'album';
        if (curIsAlbum && !bestIsAlbum) {
          best = entry;
        } else if (curIsAlbum === bestIsAlbum && entry.trackCount > best.trackCount) {
          best = entry;
        }
      }
      if (!best) return null;
      return {
        albumTitle: best.albumTitle,
        artistName: best.artistName,
        coverUrl: best.coverUrl,
        year: best.year,
        recordType: best.recordType,
        trackCount: best.trackCount,
        deezerAlbumId: best.deezerAlbumId,
        itunesCollectionId: best.itunesCollectionId,
      };
    },
  };
}

function saveTracklistCache(
  database,
  { artistNorm, albumNorm, tracks, coverUrl, year, recordType, deezerAlbumId, itunesCollectionId }
) {
  database
    .prepare(
      `INSERT INTO album_tracklists_cache (
         artist_norm, album_norm, tracks_json, cover_url, year, record_type, deezer_album_id, itunes_collection_id, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(artist_norm, album_norm) DO UPDATE SET
         tracks_json = excluded.tracks_json,
         cover_url = COALESCE(excluded.cover_url, album_tracklists_cache.cover_url),
         year = COALESCE(excluded.year, album_tracklists_cache.year),
         record_type = COALESCE(excluded.record_type, album_tracklists_cache.record_type),
         deezer_album_id = COALESCE(excluded.deezer_album_id, album_tracklists_cache.deezer_album_id),
         itunes_collection_id = COALESCE(excluded.itunes_collection_id, album_tracklists_cache.itunes_collection_id),
         updated_at = datetime('now')`
    )
    .run(
      artistNorm,
      albumNorm,
      JSON.stringify(tracks || []),
      coverUrl || null,
      year || null,
      recordType || null,
      deezerAlbumId ? String(deezerAlbumId) : null,
      itunesCollectionId ? String(itunesCollectionId) : null
    );
}

async function fetchDeezerAlbumDetail(
  albumId,
  { fetchImpl = fetch, database = db, artistTrackIndex = null } = {}
) {
  const idKey = String(albumId || '').trim();
  if (!idKey) return null;

  if (artistTrackIndex?.deezerAlbumCache?.has(idKey)) {
    return artistTrackIndex.deezerAlbumCache.get(idKey);
  }

  const data = await fetchDeezerJson(
    `https://api.deezer.com/album/${encodeURIComponent(idKey)}`,
    fetchImpl
  );
  if (!data || !data.title) {
    if (artistTrackIndex?.deezerAlbumCache) artistTrackIndex.deezerAlbumCache.set(idKey, null);
    return null;
  }

  const tracks = (data.tracks?.data || [])
    .map((t) => String(t?.title || '').trim())
    .filter(Boolean);
  const trackCount = tracks.length || Number(data.nb_tracks || 0) || null;
  const detail = {
    deezerAlbumId: idKey,
    albumTitle: String(data.title).trim(),
    artistName: String(data.artist?.name || '').trim(),
    coverUrl: data.cover_xl || data.cover_big || data.cover_medium || null,
    year: data.release_date ? String(data.release_date).substring(0, 4) : null,
    recordType: data.record_type ? String(data.record_type).toLowerCase() : null,
    trackCount,
    tracks,
  };

  if (artistTrackIndex?.deezerAlbumCache) {
    artistTrackIndex.deezerAlbumCache.set(idKey, detail);
  }

  if (detail.artistName && detail.albumTitle) {
    saveTracklistCache(database, {
      artistNorm: normalizeMusicText(detail.artistName),
      albumNorm: normalizeMusicText(detail.albumTitle),
      tracks: detail.tracks,
      coverUrl: detail.coverUrl,
      year: detail.year,
      recordType: detail.recordType,
      deezerAlbumId: detail.deezerAlbumId,
      itunesCollectionId: null,
    });
    if (artistTrackIndex) {
      artistTrackIndex.register({
        artistName: detail.artistName,
        albumTitle: detail.albumTitle,
        tracks: detail.tracks,
        coverUrl: detail.coverUrl,
        year: detail.year,
        recordType: detail.recordType,
        deezerAlbumId: detail.deezerAlbumId,
      });
    }
  }

  return detail;
}

export async function resolveTrackToAlbum(
  artist,
  trackTitle,
  { fetchImpl = fetch, database = db, artistTrackIndex = null, excludeAlbumKeys = null } = {}
) {
  const artistNorm = normalizeMusicText(artist);
  const trackNorm = normalizeTrackTitle(trackTitle);
  if (!artistNorm || !trackNorm) return null;

  // 0. Zero-HTTP local lookup from artist's already-known valid albums
  if (artistTrackIndex) {
    const indexed = artistTrackIndex.findTrack(artist, trackNorm, excludeAlbumKeys);
    if (indexed) {
      return {
        ...indexed,
        artistName: indexed.artistName === artistNorm ? artist : indexed.artistName,
      };
    }
  }

  // 1. SQLite cache lookup
  const cached = database
    .prepare(
      `SELECT album_title, artist_name, cover_url, year, deezer_album_id, itunes_collection_id, record_type, track_count, updated_at
       FROM track_album_cache
       WHERE artist_norm = ? AND track_norm = ?`
    )
    .get(artistNorm, trackNorm);

  if (cached) {
    const updatedMs = Date.parse(`${cached.updated_at}Z`) || 0;
    if (Date.now() - updatedMs < TRACK_ALBUM_CACHE_TTL_MS) {
      if (!cached.album_title) {
        if (!excludeAlbumKeys || excludeAlbumKeys.size === 0) return null;
      } else {
        const cachedKey = canonicalAlbumKey(cached.artist_name || artist, cached.album_title);
        const isExcluded = Boolean(excludeAlbumKeys && cachedKey && excludeAlbumKeys.has(cachedKey));
        const isInvalid = isSingleOrNoiseRelease({
          title: cached.album_title,
          recordType: cached.record_type,
          trackCount: cached.track_count,
        });
        if (!isExcluded && !isInvalid) {
          return {
            albumTitle: cached.album_title,
            artistName: cached.artist_name || artist,
            coverUrl: cached.cover_url || null,
            year: cached.year || null,
            deezerAlbumId: cached.deezer_album_id || null,
            itunesCollectionId: cached.itunes_collection_id || null,
            recordType: cached.record_type || null,
            trackCount: cached.track_count || null,
          };
        }
      }
    }
  }

  let resolved = null;

  // 2. Deezer Track Search (primary: fast, high quota, verifiable album record_type + tracklist)
  const dzData = await fetchDeezerJson(
    `https://api.deezer.com/search/track?q=${encodeURIComponent(`${artist} ${trackTitle}`)}&limit=15`,
    fetchImpl
  );
  const dzResults = Array.isArray(dzData?.data) ? dzData.data : [];
  if (dzResults.length > 0) {
    const seenAlbumIds = new Set();
    const candidates = [];

    for (const r of dzResults) {
      if (!r?.album?.title || !r?.artist?.name) continue;
      if (!artistRoughMatch(r.artist.name, artist)) continue;

      const exactTrack = normalizeTrackTitle(r.title) === trackNorm;
      const roughTrack =
        exactTrack || normalizeSearchText(r.title).includes(normalizeSearchText(trackNorm));
      if (!roughTrack) continue;

      if (isSuspectedSingleTitle(r.album.title)) continue;

      const cKey = canonicalAlbumKey(r.artist.name, r.album.title);
      if (excludeAlbumKeys && cKey && excludeAlbumKeys.has(cKey)) continue;

      const albumId = r.album.id ? String(r.album.id) : `title:${cKey}`;
      if (seenAlbumIds.has(albumId)) continue;
      seenAlbumIds.add(albumId);

      let score = exactTrack ? 6 : 3;
      // Prefer album titles different from track title (singles are usually eponymous)
      if (normalizeTrackTitle(r.album.title) !== trackNorm) score += 3;
      candidates.push({ item: r, score });
    }

    candidates.sort((a, b) => b.score - a.score);

    // Inspect up to top 3 distinct albums to verify >=4 tracks and not a single
    for (const cand of candidates.slice(0, 3)) {
      const r = cand.item;
      if (r.album.id) {
        const detail = await fetchDeezerAlbumDetail(r.album.id, {
          fetchImpl,
          database,
          artistTrackIndex,
        });
        if (detail) {
          if (
            !isSingleOrNoiseRelease({
              title: detail.albumTitle,
              recordType: detail.recordType,
              trackCount: detail.trackCount,
            })
          ) {
            resolved = {
              albumTitle: detail.albumTitle,
              artistName: detail.artistName || r.artist.name.trim(),
              coverUrl: detail.coverUrl || r.album.cover_xl || r.album.cover_big || null,
              year: detail.year,
              deezerAlbumId: detail.deezerAlbumId,
              itunesCollectionId: null,
              recordType: detail.recordType,
              trackCount: detail.trackCount,
            };
            break;
          }
          continue;
        }
      }

      // Fallback if album detail fetch returned null but title wasn't a single
      resolved = {
        albumTitle: r.album.title.trim(),
        artistName: r.artist.name.trim(),
        coverUrl: r.album.cover_xl || r.album.cover_big || null,
        year: null,
        deezerAlbumId: r.album.id ? String(r.album.id) : null,
        itunesCollectionId: null,
        recordType: null,
        trackCount: null,
      };
      break;
    }
  }

  // 3. iTunes Song Search fallback (includes trackCount directly)
  if (!resolved) {
    const itunesData = await fetchItunesJson(
      `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${trackTitle}`)}&entity=song&limit=15`,
      fetchImpl
    );
    const itunesResults = Array.isArray(itunesData?.results) ? itunesData.results : [];
    if (itunesResults.length > 0) {
      const ranked = itunesResults
        .filter((r) => r.collectionName && r.artistName && r.trackName)
        .filter((r) => {
          const tc = r.trackCount != null ? Number(r.trackCount) : null;
          if (isSingleOrNoiseRelease({ title: r.collectionName, trackCount: tc })) return false;
          const cKey = canonicalAlbumKey(r.artistName, r.collectionName);
          if (excludeAlbumKeys && cKey && excludeAlbumKeys.has(cKey)) return false;
          return true;
        })
        .map((r) => {
          let score = 0;
          if (artistRoughMatch(r.artistName, artist)) score += 4;
          if (normalizeTrackTitle(r.trackName) === trackNorm) score += 4;
          else if (normalizeSearchText(r.trackName).includes(normalizeSearchText(trackNorm))) score += 2;
          const tc = Number(r.trackCount || 0);
          if (tc >= 7) score += 3;
          else if (tc >= MIN_VALID_ALBUM_TRACKS) score += 1;
          return { item: r, score };
        })
        .filter((x) => x.score >= 6)
        .sort((a, b) => b.score - a.score);

      if (ranked.length > 0) {
        const best = ranked[0].item;
        const tc = best.trackCount != null ? Number(best.trackCount) : null;
        resolved = {
          albumTitle: best.collectionName.trim(),
          artistName: best.artistName.trim(),
          coverUrl: best.artworkUrl100?.replace('100x100bb', '600x600bb') || null,
          year: best.releaseDate?.substring(0, 4) || null,
          deezerAlbumId: null,
          itunesCollectionId: best.collectionId ? String(best.collectionId) : null,
          recordType: tc != null ? (tc >= 7 ? 'album' : 'ep') : null,
          trackCount: tc,
        };
      }
    }
  }

  if (resolved || !excludeAlbumKeys || excludeAlbumKeys.size === 0) {
    database
      .prepare(
        `INSERT INTO track_album_cache (
           artist_norm, track_norm, album_title, artist_name, cover_url, year,
           deezer_album_id, itunes_collection_id, record_type, track_count, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(artist_norm, track_norm) DO UPDATE SET
           album_title = excluded.album_title,
           artist_name = excluded.artist_name,
           cover_url = excluded.cover_url,
           year = excluded.year,
           deezer_album_id = excluded.deezer_album_id,
           itunes_collection_id = excluded.itunes_collection_id,
           record_type = excluded.record_type,
           track_count = excluded.track_count,
           updated_at = datetime('now')`
      )
      .run(
        artistNorm,
        trackNorm,
        resolved?.albumTitle || null,
        resolved?.artistName || null,
        resolved?.coverUrl || null,
        resolved?.year || null,
        resolved?.deezerAlbumId || null,
        resolved?.itunesCollectionId || null,
        resolved?.recordType || null,
        resolved?.trackCount ?? null
      );
  }

  return resolved;
}

export async function getAlbumMetadataAndTracklist(
  artist,
  albumTitle,
  {
    apiKey = process.env.LASTFM_API_KEY,
    fetchImpl = fetch,
    database = db,
    deezerAlbumId = null,
    itunesCollectionId = null,
    artistTrackIndex = null,
  } = {}
) {
  const artistNorm = normalizeMusicText(artist);
  const albumNorm = normalizeMusicText(albumTitle);
  if (!artistNorm || !albumNorm) {
    return { tracks: null, coverUrl: null, year: null, recordType: null };
  }

  const cachedRow = database
    .prepare(
      `SELECT tracks_json, cover_url, year, record_type, deezer_album_id, itunes_collection_id, updated_at
       FROM album_tracklists_cache
       WHERE artist_norm = ? AND album_norm = ?`
    )
    .get(artistNorm, albumNorm);

  if (cachedRow) {
    const updatedMs = Date.parse(`${cachedRow.updated_at}Z`) || 0;
    if (Date.now() - updatedMs < TRACKLIST_DB_TTL_MS) {
      try {
        const parsed = JSON.parse(cachedRow.tracks_json);
        const tracks = Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
        if (tracks && artistTrackIndex) {
          artistTrackIndex.register({
            artistName: artist,
            albumTitle,
            tracks,
            coverUrl: cachedRow.cover_url || null,
            year: cachedRow.year || null,
            recordType: cachedRow.record_type || null,
            deezerAlbumId: cachedRow.deezer_album_id || null,
            itunesCollectionId: cachedRow.itunes_collection_id || null,
          });
        }
        return {
          tracks,
          coverUrl: cachedRow.cover_url || null,
          year: cachedRow.year || null,
          recordType: cachedRow.record_type || null,
          deezerAlbumId: cachedRow.deezer_album_id || null,
          itunesCollectionId: cachedRow.itunes_collection_id || null,
        };
      } catch {
        // Re-fetch if corrupted
      }
    }
  }

  let names = [];
  let coverUrl = null;
  let year = null;
  let recordType = null;
  let resolvedDzId = deezerAlbumId ? String(deezerAlbumId) : null;
  let resolvedItunesId = itunesCollectionId ? String(itunesCollectionId) : null;

  // 0. Direct ID lookup if Phase 1 already resolved the album ID
  if (resolvedDzId) {
    const detail = await fetchDeezerAlbumDetail(resolvedDzId, {
      fetchImpl,
      database,
      artistTrackIndex,
    });
    if (detail) {
      names = detail.tracks;
      coverUrl = detail.coverUrl;
      year = detail.year;
      recordType = detail.recordType;
    }
  } else if (resolvedItunesId) {
    const lookupData = await fetchItunesJson(
      `https://itunes.apple.com/lookup?id=${encodeURIComponent(resolvedItunesId)}&entity=song`,
      fetchImpl
    );
    const collectionRow = (lookupData?.results || []).find((item) => item.wrapperType === 'collection');
    if (collectionRow) {
      coverUrl = collectionRow.artworkUrl100?.replace('100x100bb', '600x600bb') || null;
      year = collectionRow.releaseDate?.substring(0, 4) || null;
    }
    const trackRows = (lookupData?.results || []).filter(
      (item) => item.wrapperType === 'track' && item.trackName
    );
    names = trackRows.map((item) => item.trackName.trim()).filter(Boolean);
    if (names.length > 0) {
      recordType = names.length >= 7 ? 'album' : names.length >= MIN_VALID_ALBUM_TRACKS ? 'ep' : 'single';
    }
  }

  // 1. Deezer Album Search + Detail (primary: fast + returns record_type + tracklist + year)
  if (names.length === 0) {
    const dzSearch = await fetchDeezerJson(
      `https://api.deezer.com/search/album?q=${encodeURIComponent(`${artist} ${albumTitle}`)}&limit=6`,
      fetchImpl
    );
    const dzMatches = (dzSearch?.data || []).filter(
      (r) => r?.id && artistRoughMatch(r.artist?.name, artist) && albumRoughMatch(r.title, albumTitle)
    );
    // Prefer album > ep > single
    dzMatches.sort((a, b) => {
      const rank = (rt) => (rt === 'album' ? 3 : rt === 'ep' ? 2 : rt === 'single' ? 0 : 1);
      return rank(b.record_type) - rank(a.record_type);
    });
    const bestDz = dzMatches[0];
    if (bestDz) {
      resolvedDzId = String(bestDz.id);
      const detail = await fetchDeezerAlbumDetail(resolvedDzId, {
        fetchImpl,
        database,
        artistTrackIndex,
      });
      if (detail) {
        names = detail.tracks;
        coverUrl = detail.coverUrl || bestDz.cover_xl || bestDz.cover_big || null;
        year = detail.year;
        recordType = detail.recordType || bestDz.record_type || null;
      } else {
        if (!coverUrl) coverUrl = bestDz.cover_xl || bestDz.cover_big || null;
        if (!recordType && bestDz.record_type) recordType = String(bestDz.record_type).toLowerCase();
      }
    }
  }

  // 2. iTunes Album Search + Lookup fallback
  if (names.length === 0) {
    const searchData = await fetchItunesJson(
      `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${albumTitle}`)}&entity=album&limit=6`,
      fetchImpl
    );
    const itunesAlbums = Array.isArray(searchData?.results) ? searchData.results : [];
    const matchingItunes = itunesAlbums
      .filter(
        (r) =>
          r.collectionId &&
          artistRoughMatch(r.artistName, artist) &&
          albumRoughMatch(r.collectionName, albumTitle)
      )
      .sort((a, b) => Number(b.trackCount || 0) - Number(a.trackCount || 0));

    const bestItunes = matchingItunes[0];
    if (bestItunes) {
      resolvedItunesId = String(bestItunes.collectionId);
      if (!coverUrl) coverUrl = bestItunes.artworkUrl100?.replace('100x100bb', '600x600bb') || null;
      if (!year) year = bestItunes.releaseDate?.substring(0, 4) || null;
      const lookupData = await fetchItunesJson(
        `https://itunes.apple.com/lookup?id=${encodeURIComponent(bestItunes.collectionId)}&entity=song`,
        fetchImpl
      );
      const trackRows = (lookupData?.results || []).filter(
        (item) => item.wrapperType === 'track' && item.trackName
      );
      names = trackRows.map((item) => item.trackName.trim()).filter(Boolean);
      if (names.length > 0 && !recordType) {
        recordType =
          names.length >= 7 ? 'album' : names.length >= MIN_VALID_ALBUM_TRACKS ? 'ep' : 'single';
      }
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

  saveTracklistCache(database, {
    artistNorm,
    albumNorm,
    tracks: names,
    coverUrl,
    year,
    recordType,
    deezerAlbumId: resolvedDzId,
    itunesCollectionId: resolvedItunesId,
  });

  if (names.length >= MIN_VALID_ALBUM_TRACKS && artistTrackIndex) {
    artistTrackIndex.register({
      artistName: artist,
      albumTitle,
      tracks: names,
      coverUrl,
      year,
      recordType,
      deezerAlbumId: resolvedDzId,
      itunesCollectionId: resolvedItunesId,
    });
  }

  return {
    tracks: names.length > 0 ? names : null,
    coverUrl,
    year,
    recordType,
    deezerAlbumId: resolvedDzId,
    itunesCollectionId: resolvedItunesId,
  };
}

function chooseCleanerTitle(currentTitle, candidateTitle) {
  if (!currentTitle) return candidateTitle;
  if (!candidateTitle) return currentTitle;
  return candidateTitle.length < currentTitle.length ? candidateTitle : currentTitle;
}

function classifyAlbumStatus(officialTracks, scrobbledSet, playcount = 1) {
  let matchedCount = 0;

  if (officialTracks && officialTracks.length > 0 && scrobbledSet.size > 0) {
    for (const tName of officialTracks) {
      if (scrobbledSet.has(normalizeTrackTitle(tName))) {
        matchedCount += 1;
      }
    }

    if (matchedCount / officialTracks.length >= COMPLETE_LISTEN_RATIO) {
      return { status: 'listened', matchedCount };
    }
    if (matchedCount > 0) {
      return { status: 'partially_listened', matchedCount };
    }
  }

  if (scrobbledSet.size >= MIN_VALID_ALBUM_TRACKS) {
    return { status: 'listened', matchedCount };
  }
  if (scrobbledSet.size > 0) {
    return { status: 'partially_listened', matchedCount };
  }
  return {
    status: Number(playcount || 0) >= MIN_VALID_ALBUM_TRACKS ? 'listened' : 'partially_listened',
    matchedCount,
  };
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
    deezerAlbumId = null,
    itunesCollectionId = null,
    recordType = null,
    trackCount = null,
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
        deezerAlbumId: deezerAlbumId ? String(deezerAlbumId) : null,
        itunesCollectionId: itunesCollectionId ? String(itunesCollectionId) : null,
        recordType: recordType || null,
        trackCount: trackCount != null ? Number(trackCount) : null,
      });
    } else {
      const existing = collectedAlbums.get(cKey);
      existing.title = chooseCleanerTitle(existing.title, cleanTitle);
      if (!existing.coverUrl && coverUrl) existing.coverUrl = coverUrl;
      if (!existing.year && year) existing.year = year;
      if (!existing.deezerAlbumId && deezerAlbumId) existing.deezerAlbumId = String(deezerAlbumId);
      if (!existing.itunesCollectionId && itunesCollectionId) {
        existing.itunesCollectionId = String(itunesCollectionId);
      }
      if (!existing.recordType && recordType) existing.recordType = recordType;
      if (!existing.trackCount && trackCount != null) existing.trackCount = Number(trackCount);
      if (Number(playcount) > existing.playcount) existing.playcount = Number(playcount);
    }
  };

  let skippedSingles = 0;

  for (const alb of albums) {
    if (isSuspectedSingleTitle(alb?.title)) {
      skippedSingles += 1;
      continue;
    }
    addAlbumEntry(alb);
  }

  // FASE 1: Resolver álbumes faltantes o singles etiquetados (YT Music, Spotify, Apple, Last.fm, Scrobble)
  const resolvedTracks = [];
  const missingAlbumGroups = new Map();

  for (const t of tracks) {
    const artist = String(t?.artist || '').trim();
    const trackTitle = String(t?.track || t?.title || '').trim();
    const album = String(t?.album || '').trim();
    if (!artist || !trackTitle) continue;

    const count = Math.max(1, Number(t?.count || t?.play_count || 1));
    const lastPlayedUts = Math.max(0, Math.floor(Number(t?.last_played_uts || t?.uts || 0)));

    const suspectedSingle = Boolean(album) && isSuspectedSingleTitle(album);
    if (album && !suspectedSingle) {
      resolvedTracks.push({
        artist,
        album,
        trackTitle,
        count,
        lastPlayedUts,
        coverUrl: t?.coverUrl || null,
        year: t?.year || null,
        deezerAlbumId: t?.deezerAlbumId || null,
        itunesCollectionId: t?.itunesCollectionId || null,
        recordType: t?.recordType || null,
        trackCount: t?.trackCount ?? null,
      });
    } else {
      const mKey = `${normalizeMusicText(artist)}:::${normalizeTrackTitle(trackTitle)}`;
      const excludeKey = suspectedSingle ? canonicalAlbumKey(artist, album) : '';
      if (!missingAlbumGroups.has(mKey)) {
        missingAlbumGroups.set(mKey, {
          artist,
          artistNorm: normalizeMusicText(artist),
          trackTitle,
          count,
          lastPlayedUts,
          excludeAlbumKeys: excludeKey ? new Set([excludeKey]) : null,
        });
      } else {
        const entry = missingAlbumGroups.get(mKey);
        entry.count += count;
        if (lastPlayedUts > entry.lastPlayedUts) entry.lastPlayedUts = lastPlayedUts;
        if (excludeKey) {
          if (!entry.excludeAlbumKeys) entry.excludeAlbumKeys = new Set();
          entry.excludeAlbumKeys.add(excludeKey);
        }
      }
    }
  }

  const allArtistNorms = [
    ...Array.from(missingAlbumGroups.values()).map((x) => x.artistNorm),
    ...resolvedTracks.map((x) => normalizeMusicText(x.artist)),
  ];
  const artistTrackIndex = createArtistTrackIndex(database, allArtistNorms);

  let resolvedMissingCount = 0;
  let unresolvedMissingCount = 0;

  if (missingAlbumGroups.size > 0) {
    if (job) {
      job.phase = 'resolving';
      job.resolved_total = missingAlbumGroups.size;
      job.resolved_checked = 0;
      job.message = `Identificando álbumes (${missingAlbumGroups.size} canciones)...`;
    }

    // Group unresolved tracks by artist so Track #1 populates artistTrackIndex
    // and Tracks #2..N of the same artist resolve in 0 HTTP calls, while running
    // multiple artists in parallel.
    const byArtistBuckets = new Map();
    for (const item of missingAlbumGroups.values()) {
      if (!byArtistBuckets.has(item.artistNorm)) byArtistBuckets.set(item.artistNorm, []);
      byArtistBuckets.get(item.artistNorm).push(item);
    }

    await mapWithConcurrency(byArtistBuckets.values(), SYNC_CONCURRENCY, async (artistItems) => {
      for (const item of artistItems) {
        const found = await resolveTrackToAlbum(item.artist, item.trackTitle, {
          fetchImpl,
          database,
          artistTrackIndex,
          excludeAlbumKeys: item.excludeAlbumKeys,
        });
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
            deezerAlbumId: found.deezerAlbumId || null,
            itunesCollectionId: found.itunesCollectionId || null,
            recordType: found.recordType || null,
            trackCount: found.trackCount ?? null,
          });
        } else {
          unresolvedMissingCount += 1;
          skippedSingles += 1;
        }
      }
    });
  }

  // Track raw listened titles per canonical album (for single-to-album remapping if needed)
  const listenedTracksByCanonical = new Map();
  const trackBatches = new Map();

  for (const t of resolvedTracks) {
    const artistNorm = normalizeMusicText(t.artist);
    const albumNorm = normalizeMusicText(t.album);
    const trackNorm = normalizeTrackTitle(t.trackTitle);
    if (!artistNorm || !albumNorm || !trackNorm) continue;

    const cKey = canonicalAlbumKey(t.artist, t.album);
    if (cKey) {
      if (!listenedTracksByCanonical.has(cKey)) listenedTracksByCanonical.set(cKey, []);
      listenedTracksByCanonical.get(cKey).push(t);
    }

    addAlbumEntry({
      title: t.album,
      artist: t.artist,
      coverUrl: t.coverUrl,
      year: t.year,
      playcount: t.count,
      deezerAlbumId: t.deezerAlbumId,
      itunesCollectionId: t.itunesCollectionId,
      recordType: t.recordType,
      trackCount: t.trackCount,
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

  // Persistir pistas con regla idempotente (snapshot vs incremental)
  if (trackBatches.size > 0) {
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
    if (includeAllLifetimeAlbums && !isSuspectedSingleTitle(row.album_norm)) {
      addAlbumEntry({ title: row.album_norm, artist: row.artist_norm, playcount: 1 });
    }
  }

  // FASE 2: Tracklists oficiales, portadas, filtrado de singles y clasificación Escuchado vs Parcial
  if (job) {
    job.phase = 'analyzing';
    job.tracklists_total = collectedAlbums.size;
    job.tracklists_checked = 0;
  }

  const albumDecisions = new Map();
  const rejectedSingleKeys = new Set();
  const remapQueue = [];

  await mapWithConcurrency(Array.from(collectedAlbums.entries()), SYNC_CONCURRENCY, async ([cKey, item]) => {
    if (job) {
      job.tracklists_checked += 1;
      if (job.tracklists_checked % 10 === 0 || job.tracklists_checked === job.tracklists_total) {
        job.message = `Verificando álbumes (${job.tracklists_checked}/${job.tracklists_total})...`;
      }
    }

    const scrobbledSet = lifetimeTracksByCanonical.get(cKey) || new Set();
    let officialTracks = null;
    let resolvedRecordType = item.recordType || null;

    if (scrobbledSet.size > 0 || !item.coverUrl || !item.trackCount) {
      const meta = await getAlbumMetadataAndTracklist(item.artist, item.title, {
        apiKey,
        fetchImpl,
        database,
        deezerAlbumId: item.deezerAlbumId,
        itunesCollectionId: item.itunesCollectionId,
        artistTrackIndex,
      });
      officialTracks = meta.tracks;
      if (!item.coverUrl && meta.coverUrl) item.coverUrl = meta.coverUrl;
      if (!item.year && meta.year) item.year = meta.year;
      if (meta.recordType) resolvedRecordType = meta.recordType;
    }

    const effectiveTrackCount = officialTracks?.length || item.trackCount || null;
    if (
      isSingleOrNoiseRelease({
        title: item.title,
        recordType: resolvedRecordType,
        trackCount: effectiveTrackCount,
      })
    ) {
      rejectedSingleKeys.add(cKey);
      const sourceTracks = listenedTracksByCanonical.get(cKey) || [];
      for (const st of sourceTracks) {
        remapQueue.push({
          artist: st.artist,
          trackTitle: st.trackTitle,
          count: st.count,
          lastPlayedUts: st.lastPlayedUts,
          originalCanonicalKey: cKey,
        });
      }
      if (sourceTracks.length === 0) {
        skippedSingles += 1;
      }
      return;
    }

    const { status, matchedCount } = classifyAlbumStatus(officialTracks, scrobbledSet, item.playcount);
    albumDecisions.set(cKey, {
      status,
      officialTracks,
      scrobbledSet,
      matchedCount,
    });
  });

  // Remap tracks from rejected singles to their parent studio album/EP (if one exists)
  if (remapQueue.length > 0) {
    const remappedParentKeys = new Set();
    const remappedTrackRows = [];

    await mapWithConcurrency(remapQueue, SYNC_CONCURRENCY, async (entry) => {
      const parent = await resolveTrackToAlbum(entry.artist, entry.trackTitle, {
        fetchImpl,
        database,
        artistTrackIndex,
        excludeAlbumKeys: new Set([entry.originalCanonicalKey]),
      });

      if (!parent?.albumTitle) {
        skippedSingles += 1;
        return;
      }

      const parentArtist = parent.artistName || entry.artist;
      const parentKey = canonicalAlbumKey(parentArtist, parent.albumTitle);
      if (!parentKey || rejectedSingleKeys.has(parentKey)) {
        skippedSingles += 1;
        return;
      }

      addAlbumEntry({
        title: parent.albumTitle,
        artist: parentArtist,
        coverUrl: parent.coverUrl,
        year: parent.year,
        playcount: entry.count,
        deezerAlbumId: parent.deezerAlbumId,
        itunesCollectionId: parent.itunesCollectionId,
        recordType: parent.recordType,
        trackCount: parent.trackCount,
      });

      const artistNorm = normalizeMusicText(parentArtist);
      const albumNorm = normalizeMusicText(parent.albumTitle);
      const trackNorm = normalizeTrackTitle(entry.trackTitle);
      if (artistNorm && albumNorm && trackNorm) {
        if (!lifetimeTracksByCanonical.has(parentKey)) {
          lifetimeTracksByCanonical.set(parentKey, new Set());
        }
        lifetimeTracksByCanonical.get(parentKey).add(trackNorm);
        remappedTrackRows.push({
          artistNorm,
          albumNorm,
          trackNorm,
          trackTitle: entry.trackTitle,
          count: entry.count,
          lastUts: entry.lastPlayedUts,
        });
      }

      remappedParentKeys.add(parentKey);
    });

    if (remappedTrackRows.length > 0) {
      database.transaction(() => {
        for (const item of remappedTrackRows) {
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

    // Re-evaluate any parent albums newly added or updated by remapped singles
    await mapWithConcurrency(Array.from(remappedParentKeys), SYNC_CONCURRENCY, async (parentKey) => {
      const item = collectedAlbums.get(parentKey);
      if (!item) return;

      const scrobbledSet = lifetimeTracksByCanonical.get(parentKey) || new Set();
      const meta = await getAlbumMetadataAndTracklist(item.artist, item.title, {
        apiKey,
        fetchImpl,
        database,
        deezerAlbumId: item.deezerAlbumId,
        itunesCollectionId: item.itunesCollectionId,
        artistTrackIndex,
      });
      if (!item.coverUrl && meta.coverUrl) item.coverUrl = meta.coverUrl;
      if (!item.year && meta.year) item.year = meta.year;

      const effectiveTrackCount = meta.tracks?.length || item.trackCount || null;
      if (
        isSingleOrNoiseRelease({
          title: item.title,
          recordType: meta.recordType || item.recordType,
          trackCount: effectiveTrackCount,
        })
      ) {
        rejectedSingleKeys.add(parentKey);
        skippedSingles += 1;
        return;
      }

      const { status, matchedCount } = classifyAlbumStatus(meta.tracks, scrobbledSet, item.playcount);
      albumDecisions.set(parentKey, {
        status,
        officialTracks: meta.tracks,
        scrobbledSet,
        matchedCount,
      });
    });
  }

  for (const key of rejectedSingleKeys) {
    collectedAlbums.delete(key);
    albumDecisions.delete(key);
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
    skipped_singles: skippedSingles,
  };

  if (job) {
    job.status = 'completed';
    job.phase = 'done';
    job.imported = imported;
    job.updated = updated;
    job.partially_listened = partialCount;
    job.skipped_singles = skippedSingles;
    job.total_found = collectedAlbums.size;
    job.finished_at = Date.now();
    const extras = [];
    if (partialCount > 0) extras.push(`${partialCount} parciales`);
    if (skippedSingles > 0) extras.push(`${skippedSingles} singles omitidos`);
    job.message = `Completado: ${collectedAlbums.size} álbumes (${imported} nuevos${
      extras.length > 0 ? `, ${extras.join(', ')}` : ''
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
