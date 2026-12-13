import db from '../db.js';
import { canonicalAlbumTitle, normalizeSearchText } from '../search.js';
import {
  TRACKLIST_DB_TTL_MS,
  TRACKLIST_NEGATIVE_TTL_MS,
  TRACK_ALBUM_CACHE_TTL_MS,
  TRACK_ALBUM_NEGATIVE_CACHE_TTL_MS,
  MIN_VALID_ALBUM_TRACKS,
  LISTENBRAINZ_BATCH_SIZE,
  LISTENBRAINZ_MAX_QUERY_CHARS,
  sleep,
  isSuspectedSingleTitle,
  isSingleOrNoiseRelease,
  normalizeMusicText,
  normalizeTrackTitle,
  canonicalAlbumKey,
  artistRoughMatch,
  albumRoughMatch,
} from './normalization.js';

let lastfmNextSlotAt = 0;
let deezerNextSlotAt = 0;
let itunesNextSlotAt = 0;
let itunesBlockedUntil = 0;

async function reserveSlot(kind, minIntervalMs) {
  const now = Date.now();
  if (kind === 'deezer') {
    const scheduled = Math.max(now, deezerNextSlotAt);
    deezerNextSlotAt = scheduled + minIntervalMs;
    if (scheduled > now) await sleep(scheduled - now);
  } else if (kind === 'lastfm') {
    const scheduled = Math.max(now, lastfmNextSlotAt);
    lastfmNextSlotAt = scheduled + minIntervalMs;
    if (scheduled > now) await sleep(scheduled - now);
  } else {
    const scheduled = Math.max(now, itunesNextSlotAt);
    itunesNextSlotAt = scheduled + minIntervalMs;
    if (scheduled > now) await sleep(scheduled - now);
  }
}

function pushBackSlot(kind, backoffMs) {
  const until = Date.now() + backoffMs;
  if (kind === 'deezer') {
    if (until > deezerNextSlotAt) deezerNextSlotAt = until;
  } else if (kind === 'lastfm') {
    if (until > lastfmNextSlotAt) lastfmNextSlotAt = until;
  } else if (until > itunesNextSlotAt) {
    itunesNextSlotAt = until;
  }
}

async function fetchDeezerJson(url, fetchImpl = fetch, retries = 3, errorTracker = null) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (fetchImpl === fetch) {
      await reserveSlot('deezer', 140);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (res.status === 429) {
        const waitMs = 2000 * (attempt + 1);
        if (fetchImpl === fetch) {
          pushBackSlot('deezer', waitMs);
          await sleep(waitMs);
        }
        if (attempt === retries && errorTracker) errorTracker.transient = true;
        continue;
      }
      if (!res.ok) {
        if (res.status >= 500) {
          if (attempt < retries && fetchImpl === fetch) {
            await sleep(1000 * (attempt + 1));
            continue;
          }
          if (errorTracker) errorTracker.transient = true;
        }
        return null;
      }

      const data = await res.json().catch(() => null);
      // Deezer quota limit exceeded error code 4
      if (data?.error?.code === 4) {
        const waitMs = 2000 * (attempt + 1);
        if (attempt < retries) {
          if (fetchImpl === fetch) {
            pushBackSlot('deezer', waitMs);
            await sleep(waitMs);
          }
          continue;
        }
        if (errorTracker) errorTracker.transient = true;
        return null;
      }
      if (data?.error) return null;
      return data;
    } catch {
      clearTimeout(timeoutId);
      if (attempt < retries && fetchImpl === fetch) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      if (errorTracker) errorTracker.transient = true;
      return null;
    }
  }
  return null;
}

async function fetchItunesJson(url, fetchImpl = fetch, errorTracker = null) {
  if (fetchImpl === fetch) {
    if (Date.now() < itunesBlockedUntil) {
      if (errorTracker) errorTracker.transient = true;
      return null;
    }
    await reserveSlot('itunes', 3000);
    if (Date.now() < itunesBlockedUntil) {
      if (errorTracker) errorTracker.transient = true;
      return null;
    }
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (res.status === 429 || res.status === 403) {
      // Circuit-breaker: stop hitting iTunes for 60s instead of stalling the whole import
      if (fetchImpl === fetch) {
        itunesBlockedUntil = Date.now() + 60_000;
      }
      if (errorTracker) errorTracker.transient = true;
      return null;
    }
    if (!res.ok) {
      if (res.status >= 500 && errorTracker) errorTracker.transient = true;
      return null;
    }
    return await res.json().catch(() => null);
  } catch {
    clearTimeout(timeoutId);
    if (errorTracker) errorTracker.transient = true;
    return null;
  }
}

export async function fetchLastfmWithRetry(url, retries = 3, fetchImpl = fetch, errorTracker = null) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (fetchImpl === fetch) {
      await reserveSlot('lastfm', 250);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    try {
      const res = await fetchImpl(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (res.status === 429) {
        const waitMs = 3000 * (attempt + 1);
        if (fetchImpl === fetch) {
          pushBackSlot('lastfm', waitMs);
          await sleep(waitMs);
        }
        if (attempt === retries && errorTracker) errorTracker.transient = true;
        continue;
      }

      if (!res.ok) {
        if (res.status >= 500 && attempt < retries) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        if (res.status >= 500 && errorTracker) errorTracker.transient = true;
        return null;
      }

      const data = await res.json().catch(() => null);
      if (data?.error === 29) {
        const waitMs = 3500 * (attempt + 1);
        if (fetchImpl === fetch) {
          pushBackSlot('lastfm', waitMs);
          await sleep(waitMs);
        }
        if (attempt === retries && errorTracker) errorTracker.transient = true;
        continue;
      }

      return data;
    } catch {
      clearTimeout(timeoutId);
      if (attempt < retries) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (errorTracker) errorTracker.transient = true;
      return null;
    }
  }
  return null;
}

export function createArtistTrackIndex(database = db, artistNorms = []) {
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
    fromNormCache = false,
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

    const existing = byArtist.get(artistNorm).get(cKey);
    if (existing && !existing.fromNormCache && fromNormCache) return;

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
      fromNormCache,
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
              fromNormCache: true,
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
        } else if (curIsAlbum === bestIsAlbum) {
          if (entry.albumTitle.length < best.albumTitle.length) {
            best = entry;
          } else if (entry.albumTitle.length === best.albumTitle.length && entry.trackCount < best.trackCount) {
            best = entry;
          }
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
  { fetchImpl = fetch, database = db, artistTrackIndex = null, errorTracker = null } = {}
) {
  const idKey = String(albumId || '').trim();
  if (!idKey) return null;

  if (artistTrackIndex?.deezerAlbumCache?.has(idKey)) {
    return artistTrackIndex.deezerAlbumCache.get(idKey);
  }

  const data = await fetchDeezerJson(
    `https://api.deezer.com/album/${encodeURIComponent(idKey)}`,
    fetchImpl,
    3,
    errorTracker
  );
  if (!data || !data.title) {
    if (artistTrackIndex?.deezerAlbumCache && !errorTracker?.transient) {
      artistTrackIndex.deezerAlbumCache.set(idKey, null);
    }
    return null;
  }

  let tracks = (data.tracks?.data || [])
    .map((t) => String(t?.title || '').trim())
    .filter(Boolean);
  const declaredTrackCount = Number(data.nb_tracks || 0);
  if (declaredTrackCount > tracks.length) {
    const fullTracksData = await fetchDeezerJson(
      `https://api.deezer.com/album/${encodeURIComponent(idKey)}/tracks?limit=500`,
      fetchImpl,
      3,
      errorTracker
    );
    const fullTracks = (fullTracksData?.data || [])
      .map((t) => String(t?.title || '').trim())
      .filter(Boolean);
    if (fullTracks.length > tracks.length) {
      tracks = fullTracks;
    }
  }
  const trackCount = tracks.length || declaredTrackCount || null;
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

export async function prefetchDeezerArtistAlbums(
  artist,
  neededTrackCount,
  { fetchImpl = fetch, database = db, artistTrackIndex = null } = {}
) {
  if (!artistTrackIndex || neededTrackCount < 4) return;
  const searchData = await fetchDeezerJson(
    `https://api.deezer.com/search/artist?q=${encodeURIComponent(artist)}&limit=5`,
    fetchImpl
  );
  const artists = Array.isArray(searchData?.data) ? searchData.data : [];
  const bestArtist = artists.find((a) => a?.id && artistRoughMatch(a.name, artist));
  if (!bestArtist) return;

  const albumsData = await fetchDeezerJson(
    `https://api.deezer.com/artist/${encodeURIComponent(bestArtist.id)}/albums?limit=50`,
    fetchImpl
  );
  const rawAlbums = Array.isArray(albumsData?.data) ? albumsData.data : [];
  const seenCanon = new Set();
  const validAlbums = [];
  for (const a of rawAlbums) {
    if (!a?.id || !a?.title) continue;
    const rt = String(a.record_type || '').toLowerCase();
    if (rt !== 'album' && rt !== 'ep') continue;
    if (isSuspectedSingleTitle(a.title)) continue;
    const cKey = canonicalAlbumKey(bestArtist.name || artist, a.title);
    if (!cKey || seenCanon.has(cKey)) continue;
    seenCanon.add(cKey);
    validAlbums.push(a);
  }

  // Only prefetch if studio discography has fewer albums than tracks we need to resolve
  if (validAlbums.length === 0 || validAlbums.length > Math.min(neededTrackCount, 15)) {
    return;
  }

  for (const alb of validAlbums) {
    await fetchDeezerAlbumDetail(alb.id, { fetchImpl, database, artistTrackIndex });
  }
}

export async function resolveBatchWithListenBrainz(
  items,
  { token, fetchImpl = fetch, database = db, job = null } = {}
) {
  const resolvedMap = new Map();
  if (!token || !Array.isArray(items) || items.length === 0) return resolvedMap;

  const saveCacheStmt = database.prepare(
    `INSERT INTO track_album_cache (
       artist_norm, track_norm, album_title, artist_name, cover_url, year,
       deezer_album_id, itunes_collection_id, record_type, track_count, updated_at
     )
     VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, datetime('now'))
     ON CONFLICT(artist_norm, track_norm) DO UPDATE SET
       album_title = excluded.album_title,
       artist_name = excluded.artist_name,
       updated_at = datetime('now')`
  );

  const eligibleItems = items.filter(
    (it) => it.artist && it.trackTitle && it.artist.length + it.trackTitle.length <= LISTENBRAINZ_MAX_QUERY_CHARS
  );

  for (let offset = 0; offset < eligibleItems.length; offset += LISTENBRAINZ_BATCH_SIZE) {
    const chunk = eligibleItems.slice(offset, offset + LISTENBRAINZ_BATCH_SIZE);
    const body = JSON.stringify({
      recordings: chunk.map((it) => ({
        artist_name: it.artist,
        recording_name: it.trackTitle,
      })),
    });

    let res = null;
    for (let rlAttempt = 0; rlAttempt <= 3; rlAttempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);
      try {
        res = await fetchImpl('https://api.listenbrainz.org/1/metadata/lookup/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Token ${token}`,
          },
          body,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
      } catch {
        clearTimeout(timeoutId);
        res = null;
        break;
      }

      if (res.status === 429) {
        const resetIn = Number(res.headers?.get?.('x-ratelimit-reset-in') || 5);
        if (fetchImpl === fetch) {
          await sleep(Math.min(10000, Math.max(1000, resetIn * 1000)));
        }
        continue;
      }
      break;
    }

    if (!res) break;
    if (res.status === 401 || res.status === 403) {
      // Invalid token: stop ListenBrainz and fall back cleanly to Deezer
      break;
    }
    if (res.status === 400 || res.status === 429) {
      // Skip only this batch and keep processing remaining chunks
      continue;
    }
    if (!res.ok) break;

    const data = await res.json().catch(() => null);
    const matches = Array.isArray(data)
      ? data
      : Array.isArray(data?.recordings)
        ? data.recordings
        : [];

    const toCache = [];
    for (let i = 0; i < chunk.length; i++) {
      const item = chunk[i];
      const match = matches[i];
      const releaseName = String(match?.release_name || '').trim();
      const artistName = String(match?.artist_credit_name || item.artist).trim();

      if (!releaseName || isSuspectedSingleTitle(releaseName)) continue;

      const cKey = canonicalAlbumKey(artistName, releaseName);
      if (item.excludeAlbumKeys && cKey && item.excludeAlbumKeys.has(cKey)) continue;

      const resolved = {
        albumTitle: releaseName,
        artistName,
        coverUrl: null,
        year: null,
        deezerAlbumId: null,
        itunesCollectionId: null,
        recordType: null,
        trackCount: null,
      };
      resolvedMap.set(item.mKey, resolved);
      toCache.push({
        artistNorm: item.artistNorm,
        trackNorm: normalizeTrackTitle(item.trackTitle),
        albumTitle: releaseName,
        artistName,
      });
    }

    if (toCache.length > 0) {
      database.transaction(() => {
        for (const row of toCache) {
          saveCacheStmt.run(row.artistNorm, row.trackNorm, row.albumTitle, row.artistName);
        }
      })();
    }

    if (job) {
      job.resolved_checked += toCache.length;
      updateJobEta(job, job.resolved_checked, job.resolved_total);
      job.message = `Identificando álbumes (${job.resolved_checked}/${job.resolved_total})...`;
    }

    const remaining = Number(res.headers?.get?.('x-ratelimit-remaining'));
    if (fetchImpl === fetch && Number.isFinite(remaining) && remaining <= 2) {
      const resetIn = Number(res.headers?.get?.('x-ratelimit-reset-in') || 2);
      await sleep(Math.min(6000, Math.max(500, resetIn * 1000)));
    }
  }

  return resolvedMap;
}

export async function resolveTrackToAlbum(
  artist,
  trackTitle,
  {
    fetchImpl = fetch,
    database = db,
    artistTrackIndex = null,
    excludeAlbumKeys = null,
    apiKey = process.env.LASTFM_API_KEY,
    skipItunesFallback = false,
  } = {}
) {
  const artistNorm = normalizeMusicText(artist);
  const trackNorm = normalizeTrackTitle(trackTitle);
  if (!artistNorm || !trackNorm) return null;

  // 0. SQLite track_album_cache lookup (preserves exact casing and previously resolved studio album)
  const cached = database
    .prepare(
      `SELECT album_title, artist_name, cover_url, year, deezer_album_id, itunes_collection_id, record_type, track_count, updated_at
       FROM track_album_cache
       WHERE artist_norm = ? AND track_norm = ?`
    )
    .get(artistNorm, trackNorm);

  if (cached) {
    const updatedMs = Date.parse(`${cached.updated_at}Z`) || 0;
    const cacheAge = Date.now() - updatedMs;
    if (!cached.album_title) {
      if (cacheAge < TRACK_ALBUM_NEGATIVE_CACHE_TTL_MS && (!excludeAlbumKeys || excludeAlbumKeys.size === 0)) {
        return null;
      }
    } else if (cacheAge < TRACK_ALBUM_CACHE_TTL_MS) {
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

  // 1. Zero-HTTP local lookup from artist's already-known valid albums
  if (artistTrackIndex) {
    const indexed = artistTrackIndex.findTrack(artist, trackNorm, excludeAlbumKeys);
    if (indexed) {
      const hit = {
        ...indexed,
        artistName: indexed.artistName === artistNorm ? artist : indexed.artistName,
      };
      database
        .prepare(
          `INSERT OR IGNORE INTO track_album_cache (
             artist_norm, track_norm, album_title, artist_name, cover_url, year,
             deezer_album_id, itunes_collection_id, record_type, track_count, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
        )
        .run(
          artistNorm,
          trackNorm,
          hit.albumTitle,
          hit.artistName,
          hit.coverUrl || null,
          hit.year || null,
          hit.deezerAlbumId || null,
          hit.itunesCollectionId || null,
          hit.recordType || null,
          hit.trackCount ?? null
        );
      return hit;
    }
  }

  let resolved = null;
  let sawDeezerTrackMatch = false;
  const apiState = { transient: false };

  // 2. Deezer Track Search (primary: fast, high quota, verifiable album record_type + tracklist)
  const dzData = await fetchDeezerJson(
    `https://api.deezer.com/search/track?q=${encodeURIComponent(`${artist} ${trackTitle}`)}&limit=15`,
    fetchImpl,
    3,
    apiState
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

      sawDeezerTrackMatch = true;
      if (isSuspectedSingleTitle(r.album.title)) continue;

      const cKey = canonicalAlbumKey(r.artist.name, r.album.title);
      if (excludeAlbumKeys && cKey && excludeAlbumKeys.has(cKey)) continue;

      const albumId = r.album.id ? String(r.album.id) : `title:${cKey}`;
      if (seenAlbumIds.has(albumId)) continue;
      seenAlbumIds.add(albumId);

      const isEponymous = normalizeTrackTitle(r.album.title) === trackNorm;
      let score = exactTrack ? 6 : 3;
      if (!isEponymous) score += 3;
      candidates.push({ item: r, score, isEponymous });
    }

    candidates.sort((a, b) => b.score - a.score);

    // Inspect up to top 2 distinct albums (skip 2nd if 1st was a single and 2nd is also eponymous)
    for (let i = 0; i < Math.min(2, candidates.length); i++) {
      const cand = candidates[i];
      if (i > 0 && cand.isEponymous) break;

      const r = cand.item;
      if (r.album.id) {
        const detail = await fetchDeezerAlbumDetail(r.album.id, {
          fetchImpl,
          database,
          artistTrackIndex,
          errorTracker: apiState,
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

  // 3. Last.fm track.getInfo fallback (separate rate-limit lane, only if Deezer didn't match at all)
  if (!resolved && !sawDeezerTrackMatch && apiKey) {
    const lfmUrl = `https://ws.audioscrobbler.com/2.0/?method=track.getinfo&api_key=${encodeURIComponent(
      apiKey
    )}&artist=${encodeURIComponent(artist)}&track=${encodeURIComponent(trackTitle)}&format=json`;
    const lfmData = await fetchLastfmWithRetry(lfmUrl, 1, fetchImpl, apiState);
    const albTitle = String(lfmData?.track?.album?.title || '').trim();
    const albArtist = String(lfmData?.track?.album?.artist || lfmData?.track?.artist?.name || artist).trim();
    if (albTitle && !isSuspectedSingleTitle(albTitle)) {
      const cKey = canonicalAlbumKey(albArtist, albTitle);
      if (!excludeAlbumKeys || !cKey || !excludeAlbumKeys.has(cKey)) {
        const img = lfmData?.track?.album?.image?.find?.(
          (i) => i.size === 'extralarge' || i.size === 'large'
        )?.['#text'];
        resolved = {
          albumTitle: albTitle,
          artistName: albArtist,
          coverUrl: img || null,
          year: null,
          deezerAlbumId: null,
          itunesCollectionId: null,
          recordType: null,
          trackCount: null,
        };
      }
    }
  }

  // 4. iTunes Song Search fallback (skipped in bulk imports or if Deezer already confirmed single)
  if (!resolved && !sawDeezerTrackMatch && !skipItunesFallback) {
    const itunesData = await fetchItunesJson(
      `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${trackTitle}`)}&entity=song&limit=15`,
      fetchImpl,
      apiState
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

  // Only cache negative (null) result if no API suffered transient/rate-limit errors
  const shouldCacheNegative = !resolved && !apiState.transient && (!excludeAlbumKeys || excludeAlbumKeys.size === 0);
  if (resolved || shouldCacheNegative) {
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
    const cacheAge = Date.now() - updatedMs;
    try {
      const parsed = JSON.parse(cachedRow.tracks_json);
      const tracks = Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
      const isTruncatedDeezer = Boolean(tracks && tracks.length === 25 && cachedRow.deezer_album_id);
      const ttl = tracks ? TRACKLIST_DB_TTL_MS : TRACKLIST_NEGATIVE_TTL_MS;
      if (!isTruncatedDeezer && cacheAge < ttl) {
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
      }
    } catch {
      // Re-fetch if corrupted
    }
  }

  let names = [];
  let coverUrl = null;
  let year = null;
  let recordType = null;
  let resolvedDzId = deezerAlbumId ? String(deezerAlbumId) : cachedRow?.deezer_album_id ? String(cachedRow.deezer_album_id) : null;
  let resolvedItunesId = itunesCollectionId ? String(itunesCollectionId) : null;
  const apiState = { transient: false };

  // 0. Direct ID lookup if Phase 1 already resolved the album ID
  if (resolvedDzId) {
    const detail = await fetchDeezerAlbumDetail(resolvedDzId, {
      fetchImpl,
      database,
      artistTrackIndex,
      errorTracker: apiState,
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
      fetchImpl,
      apiState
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
      fetchImpl,
      3,
      apiState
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
        errorTracker: apiState,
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
      fetchImpl,
      apiState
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
        fetchImpl,
        apiState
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
    const data = await fetchLastfmWithRetry(lfmUrl, 2, fetchImpl, apiState);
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

  if (names.length > 0 || !apiState.transient) {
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
  }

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
