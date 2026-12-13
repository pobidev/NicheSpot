import db, { cleanupUserSingles } from './db.js';
import { canonicalAlbumTitle, normalizeSearchText } from './search.js';
import {
  TRACK_ALBUM_CACHE_TTL_MS,
  TRACK_ALBUM_NEGATIVE_CACHE_TTL_MS,
  COMPLETE_LISTEN_RATIO,
  MIN_EP_LISTENED_TRACKS,
  MIN_LISTENED_DISTINCT_TRACKS,
  SYNC_CONCURRENCY,
  isSuspectedSingleTitle,
  isSingleOrNoiseRelease,
  mapWithConcurrency,
  normalizeMusicText,
  normalizeTrackTitle,
  canonicalAlbumKey,
} from './sync/normalization.js';
import { getSyncJob, startSyncJob, updateJobEta } from './sync/jobTracker.js';
import {
  fetchLastfmWithRetry,
  createArtistTrackIndex,
  prefetchDeezerArtistAlbums,
  resolveBatchWithListenBrainz,
  resolveTrackToAlbum,
  getAlbumMetadataAndTracklist,
} from './sync/providers.js';

export {
  isSuspectedSingleTitle,
  isSingleOrNoiseRelease,
  normalizeMusicText,
  normalizeTrackTitle,
  canonicalAlbumKey,
  getSyncJob,
  startSyncJob,
  fetchLastfmWithRetry,
  resolveTrackToAlbum,
  getAlbumMetadataAndTracklist,
};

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

    if (
      (matchedCount >= MIN_EP_LISTENED_TRACKS && matchedCount / officialTracks.length >= COMPLETE_LISTEN_RATIO) ||
      matchedCount >= MIN_LISTENED_DISTINCT_TRACKS ||
      scrobbledSet.size >= MIN_LISTENED_DISTINCT_TRACKS
    ) {
      return { status: 'listened', matchedCount };
    }
    return { status: null, matchedCount };
  }

  if (scrobbledSet.size >= MIN_LISTENED_DISTINCT_TRACKS) {
    return { status: 'listened', matchedCount };
  }
  if (scrobbledSet.size > 0) {
    return { status: null, matchedCount };
  }
  return {
    status: Number(playcount || 0) >= MIN_LISTENED_DISTINCT_TRACKS ? 'listened' : null,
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
  listenbrainzToken = process.env.LISTENBRAINZ_TOKEN,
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
          mKey,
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
    const skipItunesFallback = missingAlbumGroups.size > 50;

    if (job) {
      job.phase = 'resolving';
      job.phase_started_at = Date.now();
      job.eta_seconds = null;
      job.resolved_total = missingAlbumGroups.size;
      job.resolved_checked = 0;
      job.message = `Identificando álbumes (${missingAlbumGroups.size} canciones)...`;
    }

    const pushResolved = (item, found) => {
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
    };

    // Pass 1A: Zero-HTTP local cache + artistTrackIndex pre-pass
    const cacheStmt = database.prepare(
      `SELECT album_title, artist_name, cover_url, year, deezer_album_id, itunes_collection_id, record_type, track_count, updated_at
       FROM track_album_cache
       WHERE artist_norm = ? AND track_norm = ?`
    );
    const remainingAfterCache = [];

    for (const item of missingAlbumGroups.values()) {
      const trackNorm = normalizeTrackTitle(item.trackTitle);
      const cached = cacheStmt.get(item.artistNorm, trackNorm);
      if (cached) {
        const cacheAge = Date.now() - (Date.parse(`${cached.updated_at}Z`) || 0);
        if (!cached.album_title) {
          if (cacheAge < TRACK_ALBUM_NEGATIVE_CACHE_TTL_MS && (!item.excludeAlbumKeys || item.excludeAlbumKeys.size === 0)) {
            unresolvedMissingCount += 1;
            skippedSingles += 1;
            if (job) job.resolved_checked += 1;
            continue;
          }
        } else if (cacheAge < TRACK_ALBUM_CACHE_TTL_MS) {
          const cachedKey = canonicalAlbumKey(cached.artist_name || item.artist, cached.album_title);
          const isExcluded = Boolean(item.excludeAlbumKeys && cachedKey && item.excludeAlbumKeys.has(cachedKey));
          const isInvalid = isSingleOrNoiseRelease({
            title: cached.album_title,
            recordType: cached.record_type,
            trackCount: cached.track_count,
          });
          if (!isExcluded && !isInvalid) {
            pushResolved(item, {
              albumTitle: cached.album_title,
              artistName: cached.artist_name || item.artist,
              coverUrl: cached.cover_url || null,
              year: cached.year || null,
              deezerAlbumId: cached.deezer_album_id || null,
              itunesCollectionId: cached.itunes_collection_id || null,
              recordType: cached.record_type || null,
              trackCount: cached.track_count || null,
            });
            if (job) job.resolved_checked += 1;
            continue;
          }
        }
      }

      const indexed = artistTrackIndex.findTrack(item.artist, trackNorm, item.excludeAlbumKeys);
      if (indexed) {
        pushResolved(item, {
          ...indexed,
          artistName: indexed.artistName === item.artistNorm ? item.artist : indexed.artistName,
        });
        if (job) job.resolved_checked += 1;
        continue;
      }

      remainingAfterCache.push(item);
    }

    if (job && job.resolved_checked > 0) {
      job.message =
        remainingAfterCache.length > 0
          ? `${job.resolved_checked} en caché, consultando ${remainingAfterCache.length} restantes...`
          : `${job.resolved_checked} canciones resueltas desde caché...`;
      // Reset phase_started_at after instant cache hits so ETA reflects actual network speed
      job.phase_started_at = Date.now();
    }

    // Pass 1B: Optional ListenBrainz batch turbo (50 tracks/request)
    let remainingForDeezer = remainingAfterCache;
    if (listenbrainzToken && remainingAfterCache.length > 0) {
      const lbResolved = await resolveBatchWithListenBrainz(remainingAfterCache, {
        token: listenbrainzToken,
        fetchImpl,
        database,
        job,
      });
      if (lbResolved.size > 0) {
        remainingForDeezer = [];
        for (const item of remainingAfterCache) {
          const hit = lbResolved.get(item.mKey);
          if (hit) {
            pushResolved(item, hit);
          } else {
            remainingForDeezer.push(item);
          }
        }
      }
    }

    // Pass 1C: Artist-grouped concurrent Deezer + adaptive discography prefetch + Last.fm lane
    if (remainingForDeezer.length > 0) {
      const byArtistBuckets = new Map();
      for (const item of remainingForDeezer) {
        if (!byArtistBuckets.has(item.artistNorm)) byArtistBuckets.set(item.artistNorm, []);
        byArtistBuckets.get(item.artistNorm).push(item);
      }

      const networkStartDone = job ? job.resolved_checked : 0;
      const networkPhaseStart = Date.now();

      await mapWithConcurrency(byArtistBuckets.values(), SYNC_CONCURRENCY, async (artistItems) => {
        if (artistItems.length >= 4) {
          await prefetchDeezerArtistAlbums(artistItems[0].artist, artistItems.length, {
            fetchImpl,
            database,
            artistTrackIndex,
          });
        }

        for (const item of artistItems) {
          const found = await resolveTrackToAlbum(item.artist, item.trackTitle, {
            fetchImpl,
            database,
            artistTrackIndex,
            excludeAlbumKeys: item.excludeAlbumKeys,
            apiKey,
            skipItunesFallback,
          });
          if (job) {
            job.resolved_checked += 1;
            const netDone = job.resolved_checked - networkStartDone;
            const netTotal = job.resolved_total - networkStartDone;
            if (job.resolved_checked % 5 === 0 || job.resolved_checked === job.resolved_total) {
              const elapsedSec = (Date.now() - networkPhaseStart) / 1000;
              if (netDone >= 5 && elapsedSec >= 1 && netTotal > netDone) {
                job.eta_seconds = Math.max(1, Math.round((netTotal - netDone) / (netDone / elapsedSec)));
              } else if (job.resolved_checked >= job.resolved_total) {
                job.eta_seconds = 0;
              }
              job.message = `Identificando álbumes (${job.resolved_checked}/${job.resolved_total})...`;
            }
          }

          if (found?.albumTitle) {
            pushResolved(item, found);
          } else {
            unresolvedMissingCount += 1;
            skippedSingles += 1;
          }
        }
      });
    }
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
    job.phase_started_at = Date.now();
    job.eta_seconds = null;
    job.tracklists_total = collectedAlbums.size;
    job.tracklists_checked = 0;
  }

  const albumDecisions = new Map();
  const rejectedSingleKeys = new Set();
  const remapQueue = [];

  await mapWithConcurrency(Array.from(collectedAlbums.entries()), SYNC_CONCURRENCY, async ([cKey, item]) => {
    if (job) {
      job.tracklists_checked += 1;
      if (job.tracklists_checked % 5 === 0 || job.tracklists_checked === job.tracklists_total) {
        updateJobEta(job, job.tracklists_checked, job.tracklists_total);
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
  let listenedFound = 0;
  let skippedIncomplete = 0;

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

  database.transaction(() => {
    for (const [cKey, item] of collectedAlbums.entries()) {
      const decision = albumDecisions.get(cKey) || {
        status: null,
        officialTracks: null,
        scrobbledSet: new Set(),
        matchedCount: 0,
      };

      const existing = existingByCanonical.get(cKey);

      if (decision.status !== 'listened') {
        if (existing && ((!existing.cover_url && item.coverUrl) || (!existing.year && item.year))) {
          fillAlbumMeta.run(item.coverUrl || null, item.year || null, existing.album_id);
        }
        skippedIncomplete += 1;
        continue;
      }

      listenedFound += 1;

      if (existing) {
        if ((!existing.cover_url && item.coverUrl) || (!existing.year && item.year)) {
          fillAlbumMeta.run(item.coverUrl || null, item.year || null, existing.album_id);
        }

        if (existing.pending_recommendation === 1 || existing.status !== 'listened') {
          updateUserAlbumStatus.run('listened', existing.id);
          updated += 1;
          existing.status = 'listened';
          existing.pending_recommendation = 0;
        }
      } else {
        insertAlbum.run(item.externalId, item.source, item.title, item.artist, item.year, item.coverUrl);
        const dbAlbum = getAlbumByExt.get(item.externalId, item.source);
        if (!dbAlbum) continue;

        if ((!dbAlbum.cover_url && item.coverUrl) || (!dbAlbum.year && item.year)) {
          fillAlbumMeta.run(item.coverUrl || null, item.year || null, dbAlbum.id);
        }

        const info = insertUserAlbum.run(userId, dbAlbum.id, 'listened');
        imported += 1;

        existingByCanonical.set(cKey, {
          id: info.lastInsertRowid,
          album_id: dbAlbum.id,
          status: 'listened',
          rating: null,
          note: null,
          pending_recommendation: 0,
          title: item.title,
          artist: item.artist,
          cover_url: item.coverUrl,
          year: item.year,
        });
      }
    }
  })();

  const removedLegacySingles =
    source !== 'scrobble' ? cleanupUserSingles(userId, database)?.removed || 0 : 0;

  const summary = {
    total_found: listenedFound,
    imported,
    updated,
    skipped_incomplete: skippedIncomplete,
    resolved_albums: resolvedMissingCount,
    unresolved_tracks: unresolvedMissingCount,
    skipped_singles: skippedSingles + removedLegacySingles,
  };

  if (job) {
    job.status = 'completed';
    job.phase = 'done';
    job.eta_seconds = 0;
    job.imported = imported;
    job.updated = updated;
    job.skipped_incomplete = skippedIncomplete;
    job.skipped_singles = skippedSingles;
    job.total_found = listenedFound;
    job.finished_at = Date.now();
    const extras = [];
    if (updated > 0) extras.push(`${updated} actualizados`);
    if (skippedSingles > 0) extras.push(`${skippedSingles} singles omitidos`);
    job.message = `Completado: ${listenedFound} álbumes escuchados (${imported} nuevos${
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
