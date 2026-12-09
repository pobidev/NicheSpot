import db from './db.js';
import {
  normalizeSearchText,
  canonicalAlbumTitle,
  isReliableCover,
  fetchWithTimeout,
  findDeezerArtist,
  fetchDeezerArtistAlbums,
} from './search.js';

const DISCOVER_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours
const discoverCache = new Map();

const EXCLUDED_REC_TITLE_RE =
  /\b(karaoke|tribute|ringtone|lullaby|greatest hits|best of|box\s*set|box$|anthology|complete collection|rarities|b-sides|demos?|live at|live in|live from|unplugged|remix(?:es)?|instrumental(?:s)?|soundtrack)\b/i;

function albumKey(artist, title) {
  return `${normalizeSearchText(artist)}:::${canonicalAlbumTitle(title)}`;
}

export function invalidateDiscoverCache(userId) {
  if (userId != null) discoverCache.delete(Number(userId));
}

export function buildUserTasteProfile(userId) {
  const allRows = db
    .prepare(
      `SELECT ua.album_id, ua.status, ua.rating, a.title, a.artist, a.year
       FROM user_albums ua
       JOIN albums a ON a.id = ua.album_id
       WHERE ua.user_id = ?`
    )
    .all(userId);

  const favRow = db.prepare('SELECT favorite_albums FROM users WHERE id = ?').get(userId);
  let favIds = new Set();
  try {
    const parsed = JSON.parse(favRow?.favorite_albums || '[]');
    if (Array.isArray(parsed)) favIds = new Set(parsed.map(Number));
  } catch {
    favIds = new Set();
  }

  const ownedAlbumIds = new Set();
  const ownedKeys = new Set();
  const artistScores = new Map();
  let basedOnCount = 0;

  for (const row of allRows) {
    ownedAlbumIds.add(Number(row.album_id));
    ownedKeys.add(albumKey(row.artist, row.title));

    if (row.status !== 'listened') continue;
    basedOnCount += 1;

    const normArtist = normalizeSearchText(row.artist);
    if (!normArtist || normArtist === 'various artists') continue;

    let weight = 1.0;
    if (row.rating != null) {
      const r = Number(row.rating);
      if (r >= 9) weight += 2.5;
      else if (r >= 7) weight += 1.5;
      else if (r <= 4) weight -= 1.0;
    }
    if (favIds.has(Number(row.album_id))) {
      weight += 3.0;
    }

    const prev = artistScores.get(normArtist) || { name: row.artist, score: 0, count: 0 };
    prev.score += weight;
    prev.count += 1;
    artistScores.set(normArtist, prev);
  }

  // Incorporate real listening history from user_lastfm_tracks (play count + recency)
  try {
    const historyRows = db
      .prepare(
        `SELECT artist_norm, SUM(play_count) as total_plays, COUNT(DISTINCT track_norm) as distinct_tracks, MAX(last_played_uts) as last_uts
         FROM user_lastfm_tracks
         WHERE user_id = ?
         GROUP BY artist_norm
         ORDER BY total_plays DESC
         LIMIT 40`
      )
      .all(userId);

    const nowUts = Math.floor(Date.now() / 1000);
    const ninetyDaysAgo = nowUts - 90 * 86400;

    for (const h of historyRows) {
      const normArtist = normalizeSearchText(h.artist_norm);
      if (!normArtist || normArtist === 'various artists') continue;
      const plays = Number(h.total_plays || 0);
      const tracks = Number(h.distinct_tracks || 0);
      if (plays < 2 && tracks < 2) continue;

      let histWeight = Math.min(3.5, Math.log10(plays + 1) * 1.4 + Math.min(1.0, tracks * 0.15));
      if (Number(h.last_uts || 0) >= ninetyDaysAgo) {
        histWeight += 0.8;
      }

      const prev = artistScores.get(normArtist);
      if (prev) {
        prev.score += histWeight;
      } else {
        // Capitalize fallback name for history-only artists
        const displayName = String(h.artist_norm || '')
          .split(/\s+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
          .join(' ');
        artistScores.set(normArtist, { name: displayName, score: histWeight, count: 0 });
      }
    }
  } catch {
    // user_lastfm_tracks optional in isolated tests
  }

  const seedArtists = Array.from(artistScores.values())
    .filter((a) => a.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  return { ownedAlbumIds, ownedKeys, seedArtists, basedOnCount };
}

export function collectFriendRecommendations(userId, profile) {
  const rows = db
    .prepare(
      `SELECT a.id as album_id, a.external_id, a.source, a.title, a.artist, a.year, a.cover_url,
              ua.rating, u.display_name, u.username
       FROM user_albums ua
       JOIN albums a ON a.id = ua.album_id
       JOIN users u ON u.id = ua.user_id
       WHERE ua.status = 'listened'
         AND ua.rating >= 8
         AND COALESCE(ua.pending_recommendation, 0) = 0
         AND ua.user_id IN (
           SELECT CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
           FROM friendships f
           WHERE (f.user_id = ? OR f.friend_id = ?) AND f.status = 'accepted'
         )
       ORDER BY ua.rating DESC, ua.updated_at DESC
       LIMIT 30`
    )
    .all(userId, userId, userId);

  const seedArtistNorms = new Set(profile.seedArtists.map((a) => normalizeSearchText(a.name)));
  const out = [];

  for (const row of rows) {
    if (profile.ownedAlbumIds.has(Number(row.album_id))) continue;
    if (profile.ownedKeys.has(albumKey(row.artist, row.title))) continue;

    const artistMatchBoost = seedArtistNorms.has(normalizeSearchText(row.artist)) ? 20 : 0;
    const friendName = row.display_name || row.username || 'un amigo';
    out.push({
      album_id: row.album_id,
      external_id: row.external_id,
      source: row.source || 'musicbrainz',
      title: row.title,
      artist: row.artist,
      year: row.year || null,
      cover_url: row.cover_url || null,
      popularity: 10000,
      record_type: 'album',
      signal_type: 'friend',
      category: 'friend',
      score: 65 + (Number(row.rating) - 7) * 8 + artistMatchBoost,
      reason: `${Number(row.rating) / 2}★ de ${friendName}`,
    });
  }
  return out;
}

function isQualityStudioAlbum(alb) {
  if (!alb?.title || !alb?.artist) return false;
  if (EXCLUDED_REC_TITLE_RE.test(alb.title)) return false;
  const rt = String(alb.record_type || '').toLowerCase();
  if (rt && rt !== 'album') return false;
  return true;
}

async function fetchDeezerRelatedArtists(artistId, limit = 8) {
  const res = await fetchWithTimeout(
    `https://api.deezer.com/artist/${encodeURIComponent(artistId)}/related?limit=${limit}`,
    {},
    4000
  );
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return (data?.data || [])
    .filter((a) => a?.id && a?.name)
    .sort((a, b) => Number(b.nb_fan || 0) - Number(a.nb_fan || 0));
}

async function collectFromDeezerGraph(seedArtists) {
  const targets = seedArtists.slice(0, 8);
  if (targets.length === 0) return [];

  // Resolve seed artists on Deezer in parallel
  const resolvedSeeds = (
    await Promise.allSettled(
      targets.map(async (seed) => {
        const dz = await findDeezerArtist(seed.name);
        return dz ? { seed, dz } : null;
      })
    )
  )
    .map((r) => (r.status === 'fulfilled' ? r.value : null))
    .filter(Boolean);

  if (resolvedSeeds.length === 0) return [];

  const candidates = [];
  const relatedArtistMap = new Map(); // normName -> { dzArtist, fromSeeds: [seedName], weight }

  // 1. Fetch seed artists' own top studio albums + their related artists in parallel
  await Promise.allSettled(
    resolvedSeeds.map(async ({ seed, dz }) => {
      const [ownAlbumsRes, relatedRes] = await Promise.allSettled([
        fetchDeezerArtistAlbums(dz.id, dz.name, 30),
        fetchDeezerRelatedArtists(dz.id, 10),
      ]);

      if (ownAlbumsRes.status === 'fulfilled') {
        const studioAlbums = ownAlbumsRes.value
          .filter(isQualityStudioAlbum)
          .sort((a, b) => Number(b.popularity || 0) - Number(a.popularity || 0))
          .slice(0, 5);

        for (const alb of studioAlbums) {
          candidates.push({
            ...alb,
            signal_type: 'same_artist',
            category: 'same_artist',
            score: 52 + Math.min(18, seed.score * 2),
            reason: `Más de ${dz.name}`,
          });
        }
      }

      if (relatedRes.status === 'fulfilled') {
        relatedRes.value.forEach((rel, idx) => {
          const norm = normalizeSearchText(rel.name);
          if (!norm) return;
          const prev = relatedArtistMap.get(norm) || {
            artist: rel,
            fromSeeds: [],
            affinity: 0,
          };
          if (!prev.fromSeeds.includes(dz.name)) {
            prev.fromSeeds.push(dz.name);
          }
          // Closer in related list + higher seed score + artist popularity = stronger correlation
          const rankWeight = Math.max(4, 16 - idx * 1.5);
          prev.affinity += rankWeight + Math.min(12, seed.score * 1.5);
          if (Number(rel.nb_fan || 0) > Number(prev.artist.nb_fan || 0)) {
            prev.artist = rel;
          }
          relatedArtistMap.set(norm, prev);
        });
      }
    })
  );

  // Exclude seed artists themselves from the related pool
  const seedNormSet = new Set(resolvedSeeds.map(({ dz }) => normalizeSearchText(dz.name)));
  const topRelated = Array.from(relatedArtistMap.entries())
    .filter(([norm]) => !seedNormSet.has(norm))
    .map(([, entry]) => ({
      ...entry,
      // Strong bonus when multiple seed artists point to the same related artist (consensus!)
      totalAffinity:
        entry.affinity +
        (entry.fromSeeds.length > 1 ? entry.fromSeeds.length * 22 : 0) +
        Math.min(20, Math.log10(Number(entry.artist.nb_fan || 0) + 1) * 3.5),
    }))
    .sort((a, b) => b.totalAffinity - a.totalAffinity)
    .slice(0, 14);

  // 2. Fetch top studio albums (by fans) for the top correlated artists
  await Promise.allSettled(
    topRelated.map(async (relEntry) => {
      const albums = await fetchDeezerArtistAlbums(relEntry.artist.id, relEntry.artist.name, 25);
      const bestStudio = albums
        .filter(isQualityStudioAlbum)
        .sort((a, b) => Number(b.popularity || 0) - Number(a.popularity || 0))
        .slice(0, 3);

      const artistFans = Number(relEntry.artist.nb_fan || 0);
      const reason =
        relEntry.fromSeeds.length > 1
          ? `Similar a ${relEntry.fromSeeds[0]} y ${relEntry.fromSeeds[1]}`
          : `Similar a ${relEntry.fromSeeds[0]}`;

      for (const alb of bestStudio) {
        const albFans = Number(alb.popularity || 0);
        const isHiddenGem = (artistFans > 0 && artistFans < 85000) || (albFans > 0 && albFans < 18000);
        candidates.push({
          ...alb,
          signal_type: 'related_artist',
          category: isHiddenGem ? 'hidden_gem' : 'similar',
          score: 56 + Math.min(45, relEntry.totalAffinity * 0.7),
          reason: isHiddenGem ? `Joya oculta · ${reason}` : reason,
        });
      }
    })
  );

  return candidates;
}

async function collectFromLastfmCatalog(seedArtists) {
  const apiKey = process.env.LASTFM_API_KEY?.trim();
  if (!apiKey || seedArtists.length === 0) return [];

  const candidates = [];
  const topSeeds = seedArtists.slice(0, 4);

  await Promise.allSettled(
    topSeeds.map(async (seed) => {
      const simRes = await fetchWithTimeout(
        `https://ws.audioscrobbler.com/2.0/?method=artist.getsimilar&artist=${encodeURIComponent(seed.name)}&limit=5&api_key=${encodeURIComponent(apiKey)}&format=json`,
        {},
        4000
      );
      if (!simRes.ok) return;
      const simData = await simRes.json().catch(() => null);
      const similarArtists = (simData?.similarartists?.artist || []).slice(0, 4);

      await Promise.allSettled(
        similarArtists.map(async (sim) => {
          const topRes = await fetchWithTimeout(
            `https://ws.audioscrobbler.com/2.0/?method=artist.gettopalbums&artist=${encodeURIComponent(sim.name)}&limit=4&api_key=${encodeURIComponent(apiKey)}&format=json`,
            {},
            4000
          );
          if (!topRes.ok) return;
          const topData = await topRes.json().catch(() => null);
          const albums = topData?.topalbums?.album || [];
          const matchBoost = Math.round((parseFloat(sim.match) || 0.5) * 20);

          for (const a of albums) {
            if (!a?.name || !a?.artist?.name) continue;
            if (EXCLUDED_REC_TITLE_RE.test(a.name)) continue;
            const imgs = Array.isArray(a.image) ? a.image : [];
            const cover =
              imgs.find((img) => img.size === 'extralarge')?.['#text'] ||
              imgs.find((img) => img.size === 'large')?.['#text'] ||
              null;
            candidates.push({
              external_id: a.mbid || `lastfm-${normalizeSearchText(a.artist.name)}-${normalizeSearchText(a.name)}`,
              source: a.mbid ? 'musicbrainz' : 'lastfm',
              title: a.name,
              artist: a.artist.name,
              year: null,
              cover_url: cover || null,
              popularity: Number(a.playcount || 0),
              record_type: 'album',
              signal_type: 'related_artist',
              category: 'similar',
              score: 58 + matchBoost,
              reason: `Similar a ${seed.name}`,
            });
          }
        })
      );
    })
  );

  return candidates;
}

export function rankAndDiversifyRecommendations(
  candidates,
  {
    ownedKeys = new Set(),
    ownedAlbumIds = new Set(),
    maxPerArtist = 2,
    maxSameArtistTotal = 3,
    limit = 12,
  } = {}
) {
  const merged = new Map();

  for (const cand of candidates) {
    if (!cand?.title || !cand?.artist) continue;
    if (cand.album_id != null && ownedAlbumIds.has(Number(cand.album_id))) continue;
    if (EXCLUDED_REC_TITLE_RE.test(cand.title)) continue;
    if (normalizeSearchText(cand.artist) === 'various artists') continue;

    const rt = String(cand.record_type || '').toLowerCase();
    if (rt && rt !== 'album') continue;

    const key = albumKey(cand.artist, cand.title);
    if (ownedKeys.has(key)) continue;

    const pop = Number(cand.popularity || 0);
    const popBoost = pop > 0 ? Math.min(75, Math.log10(pop + 1) * 14) : 0;
    const baseScore = Number(cand.score || 0) + popBoost;

    if (!merged.has(key)) {
      merged.set(key, {
        external_id: cand.external_id,
        source: cand.source || 'deezer',
        title: cand.title,
        artist: cand.artist,
        year: cand.year || null,
        cover_url: cand.cover_url || null,
        popularity: pop,
        signal_type: cand.signal_type || 'related_artist',
        category:
          cand.category ||
          (cand.signal_type === 'friend'
            ? 'friend'
            : cand.signal_type === 'same_artist'
            ? 'same_artist'
            : 'similar'),
        score: baseScore,
        reason: cand.reason || 'Recomendado para ti',
        ...(cand.album_id != null ? { album_id: cand.album_id } : {}),
      });
    } else {
      const existing = merged.get(key);
      // Multi-signal agreement boost (e.g., both Deezer related + Last.fm similar or friend)
      existing.score += Math.round(Number(cand.score || 0) * 0.4);
      existing.popularity = Math.max(existing.popularity, pop);
      if (!existing.cover_url && cand.cover_url) {
        existing.cover_url = cand.cover_url;
      } else if (!isReliableCover(existing.cover_url) && isReliableCover(cand.cover_url)) {
        existing.cover_url = cand.cover_url;
      }
      if (!existing.year && cand.year) existing.year = cand.year;
      if (cand.title.length < existing.title.length) existing.title = cand.title;
      // Prefer "Similar a ..." or friend reason over generic
      if (cand.signal_type === 'friend') {
        existing.reason = cand.reason;
        existing.signal_type = 'friend';
        existing.category = 'friend';
      }
    }
  }

  const sorted = Array.from(merged.values()).sort((a, b) => {
    const coverA = isReliableCover(a.cover_url) ? 8 : a.cover_url ? 2 : 0;
    const coverB = isReliableCover(b.cover_url) ? 8 : b.cover_url ? 2 : 0;
    return b.score + coverB - (a.score + coverA);
  });

  const artistCounts = new Map();
  let sameArtistCount = 0;
  const diversified = [];

  for (const item of sorted) {
    const aKey = normalizeSearchText(item.artist);
    const count = artistCounts.get(aKey) || 0;
    if (count >= maxPerArtist) continue;
    if (item.signal_type === 'same_artist' && sameArtistCount >= maxSameArtistTotal) continue;

    artistCounts.set(aKey, count + 1);
    if (item.signal_type === 'same_artist') sameArtistCount += 1;

    diversified.push({
      external_id: item.external_id,
      source: item.source,
      title: item.title,
      artist: item.artist,
      year: item.year,
      cover_url: item.cover_url,
      popularity: item.popularity,
      category: item.category,
      reason: item.reason,
      score: Math.round(item.score),
      ...(item.album_id != null ? { album_id: item.album_id } : {}),
    });
    if (diversified.length >= limit) break;
  }

  return diversified;
}

export async function getPersonalizedRecommendations(userId, { refresh = false } = {}) {
  const uid = Number(userId);
  const cached = discoverCache.get(uid);
  if (!refresh && cached && Date.now() - cached.ts < DISCOVER_CACHE_TTL) {
    return cached.data;
  }

  const profile = buildUserTasteProfile(uid);
  if (profile.basedOnCount === 0) {
    const friendOnly = rankAndDiversifyRecommendations(
      collectFriendRecommendations(uid, profile),
      { ownedKeys: profile.ownedKeys, ownedAlbumIds: profile.ownedAlbumIds, limit: 10 }
    );
    const emptyPayload = {
      results: friendOnly,
      based_on_count: 0,
      generated_at: new Date().toISOString(),
    };
    discoverCache.set(uid, { ts: Date.now(), data: emptyPayload });
    return emptyPayload;
  }

  const rotateBy = refresh && profile.seedArtists.length > 2
    ? 1 + (Math.floor(Date.now() / 1000) % Math.max(1, profile.seedArtists.length - 1))
    : 0;
  const seeds =
    rotateBy > 0
      ? [...profile.seedArtists.slice(rotateBy), ...profile.seedArtists.slice(0, rotateBy)]
      : profile.seedArtists;

  const friendCandidates = collectFriendRecommendations(uid, profile);
  const [deezerRes, lastfmRes] = await Promise.allSettled([
    collectFromDeezerGraph(seeds),
    collectFromLastfmCatalog(seeds),
  ]);

  const allCandidates = [
    ...friendCandidates,
    ...(deezerRes.status === 'fulfilled' ? deezerRes.value : []),
    ...(lastfmRes.status === 'fulfilled' ? lastfmRes.value : []),
  ];

  const results = rankAndDiversifyRecommendations(allCandidates, {
    ownedKeys: profile.ownedKeys,
    ownedAlbumIds: profile.ownedAlbumIds,
    maxPerArtist: 2,
    maxSameArtistTotal: 8,
    limit: 40,
  });

  const payload = {
    results,
    based_on_count: profile.basedOnCount,
    generated_at: new Date().toISOString(),
  };

  discoverCache.set(uid, { ts: Date.now(), data: payload });
  return payload;
}
