const EDITION_SUFFIX_RE =
  /\s*[\(\[]\s*(?:deluxe|super deluxe|expanded|remaster(?:ed)?|anniversary|special|bonus track|collector'?s?|explicit|clean|standard|platinum|gold|edition|version|reissue|mono|stereo)[^\)\]]*[\)\]]\s*/gi;

const NOISY_RELEASE_RE =
  /\b(karaoke|tribute to|made famous by|originally performed by|lullaby|ringtone|8-bit|piano tribute|string quartet tribute)\b/i;

const SECONDARY_RELEASE_RE =
  /\b(box\s*set|box$|anthology|greatest hits|best of|the collection|complete collection|rarities|b-sides|demos?|live at|live in|live from|unplugged|remix(?:es)?|instrumental(?:s)?|commentary)\b/i;

export function normalizeSearchText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function canonicalAlbumTitle(title) {
  const stripped = String(title || '')
    .replace(EDITION_SUFFIX_RE, ' ')
    .replace(/\s*-\s*(?:ep|single|remastered\s*\d*)$/i, '')
    .trim();
  return normalizeSearchText(stripped || title);
}

export function isReliableCover(url) {
  return (
    typeof url === 'string' &&
    (url.includes('mzstatic.com') || url.includes('dzcdn.net') || url.includes('deezer.com'))
  );
}

function pickEarlierYear(a, b) {
  const ya = /^\d{4}$/.test(String(a || '')) ? Number(a) : null;
  const yb = /^\d{4}$/.test(String(b || '')) ? Number(b) : null;
  if (ya && yb) return String(Math.min(ya, yb));
  return ya ? String(ya) : yb ? String(yb) : null;
}

function recordTypeRank(recordType) {
  switch (String(recordType || '').toLowerCase()) {
    case 'album':
      return 4;
    case 'ep':
      return 2;
    case 'compile':
    case 'compilation':
      return 1;
    case 'single':
      return 0;
    default:
      return 3;
  }
}

export function createAlbumCollector() {
  const map = new Map();
  return {
    add(album) {
      if (!album?.title || !album?.artist) return;
      const artistKey = normalizeSearchText(album.artist);
      const titleKey = canonicalAlbumTitle(album.title);
      if (!artistKey || !titleKey) return;

      const key = `${artistKey}:::${titleKey}`;
      if (!map.has(key)) {
        map.set(key, {
          ...album,
          popularity: Number(album.popularity || 0),
          popularity_rank: album.popularity_rank ?? null,
          record_type: album.record_type || null,
          track_count: album.track_count ?? null,
        });
        return;
      }

      const existing = map.get(key);
      if (!existing.cover_url && album.cover_url) {
        existing.cover_url = album.cover_url;
      } else if (!isReliableCover(existing.cover_url) && isReliableCover(album.cover_url)) {
        existing.cover_url = album.cover_url;
      }

      if (album.title.length < existing.title.length) {
        existing.title = album.title;
      }

      existing.year = pickEarlierYear(existing.year, album.year);
      existing.popularity = Math.max(Number(existing.popularity || 0), Number(album.popularity || 0));

      if (album.popularity_rank != null) {
        existing.popularity_rank =
          existing.popularity_rank == null
            ? album.popularity_rank
            : Math.min(existing.popularity_rank, album.popularity_rank);
      }

      if (album.record_type) {
        if (!existing.record_type || recordTypeRank(album.record_type) > recordTypeRank(existing.record_type)) {
          existing.record_type = album.record_type;
        }
      }

      if (album.track_count != null) {
        existing.track_count = Math.max(Number(existing.track_count || 0), Number(album.track_count));
      }

      if (!existing.matched_track && album.matched_track) {
        existing.matched_track = album.matched_track;
      }
    },
    size: () => map.size,
    values: () => Array.from(map.values()),
  };
}

function fieldMatchScore(fieldValue, normQuery, queryTokens) {
  const norm = normalizeSearchText(fieldValue);
  if (!norm || !normQuery) return 0;
  if (norm === normQuery) return 100;
  if (norm.startsWith(normQuery)) return 65;
  if (norm.includes(normQuery)) return 40;

  if (queryTokens.length > 0) {
    let matched = 0;
    for (const tok of queryTokens) {
      if (norm.includes(tok)) matched += 1;
    }
    return Math.round((matched / queryTokens.length) * 32);
  }
  return 0;
}

function popularityBonus(album) {
  let bonus = 0;
  const pop = Number(album.popularity || 0);
  if (pop > 0) {
    // 100 fans -> ~36, 10k fans -> ~72, 500k fans -> ~102
    bonus += Math.min(115, Math.log10(pop + 1) * 18);
  } else if (album.popularity_rank != null) {
    // Fallback rank bonus from Deezer/iTunes ordered search lists (0 = #1)
    bonus += Math.max(0, 38 - Number(album.popularity_rank) * 1.4);
  }
  return bonus;
}

function releaseTypeAdjustment(album, query) {
  let adj = 0;
  const rt = String(album.record_type || '').toLowerCase();
  const title = String(album.title || '');
  const queryWantsSecondary = SECONDARY_RELEASE_RE.test(query) || /\bep\b/i.test(query);

  if (rt === 'album') adj += 22;
  else if (rt === 'ep') adj -= queryWantsSecondary ? 0 : 28;
  else if (rt === 'compile' || rt === 'compilation') adj -= queryWantsSecondary ? 0 : 38;
  else if (rt === 'single') adj -= 45;

  if (album.track_count != null && album.track_count > 0 && album.track_count <= 5 && rt !== 'album') {
    adj -= 18;
  }

  if (!queryWantsSecondary && SECONDARY_RELEASE_RE.test(title)) {
    adj -= 36;
  }

  if (!queryWantsSecondary && /\bep\b$/i.test(title.trim())) {
    adj -= 24;
  }

  return adj;
}

export function scoreSearchResult(album, query, type = 'album') {
  const normQ = normalizeSearchText(query);
  const tokens = normQ.split(' ').filter((t) => t.length > 1);

  let score = 0;
  if (type === 'artist') {
    // Never boost title matching in artist mode (prevents "Radiohead Box" beating "OK Computer")
    score += fieldMatchScore(album.artist, normQ, tokens) * 1.5;
  } else if (type === 'song') {
    score += fieldMatchScore(album.matched_track || album.title, normQ, tokens) * 1.3;
    score += fieldMatchScore(album.artist, normQ, tokens) * 0.35;
  } else {
    score += fieldMatchScore(album.title, normQ, tokens) * 1.3;
    score += fieldMatchScore(album.artist, normQ, tokens) * 0.45;
  }

  score += popularityBonus(album);
  score += releaseTypeAdjustment(album, query);

  if (isReliableCover(album.cover_url)) score += 10;
  else if (album.cover_url) score += 3;

  const combined = `${album.title || ''} ${album.artist || ''}`;
  if (NOISY_RELEASE_RE.test(combined) && !NOISY_RELEASE_RE.test(query)) {
    score -= 80;
  }

  if (normalizeSearchText(album.artist) === 'various artists' && normQ !== 'various artists') {
    score -= 30;
  }

  return score;
}

export function rankSearchResults(albums, query, type = 'album') {
  return [...albums].sort((a, b) => {
    const diff = scoreSearchResult(b, query, type) - scoreSearchResult(a, query, type);
    if (diff !== 0) return diff;
    const popDiff = Number(b.popularity || 0) - Number(a.popularity || 0);
    if (popDiff !== 0) return popDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  return fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function findDeezerArtist(artistName) {
  const norm = normalizeSearchText(artistName);
  if (!norm) return null;
  const res = await fetchWithTimeout(
    `https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=8`,
    {},
    4000
  );
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const artists = data?.data || [];
  if (artists.length === 0) return null;

  const exactMatches = artists
    .filter((a) => normalizeSearchText(a.name) === norm)
    .sort((a, b) => Number(b.nb_fan || 0) - Number(a.nb_fan || 0));
  if (exactMatches.length > 0) return exactMatches[0];

  const prefixMatches = artists
    .filter((a) => normalizeSearchText(a.name).startsWith(norm))
    .sort((a, b) => Number(b.nb_fan || 0) - Number(a.nb_fan || 0));
  if (prefixMatches.length > 0) return prefixMatches[0];

  return artists.sort((a, b) => Number(b.nb_fan || 0) - Number(a.nb_fan || 0))[0];
}

export function computeCompositePopularity({
  lastfmListeners = 0,
  deezerAlbumFans = 0,
  deezerArtistFans = 0,
} = {}) {
  const lfm = Math.max(0, Number(lastfmListeners) || 0);
  const alb = Math.max(0, Number(deezerAlbumFans) || 0);
  const art = Math.max(0, Number(deezerArtistFans) || 0);
  const artistFloor = art > 0 ? Math.round(Math.min(180000, art * 0.035)) : 0;
  const primary = Math.max(lfm, alb) + Math.round(Math.min(lfm, alb) * 0.35);
  return Math.round(Math.max(primary, artistFloor) + Math.round(artistFloor * 0.15));
}

export async function fetchLastfmAlbumListeners(artist, title) {
  const apiKey = process.env.LASTFM_API_KEY?.trim();
  if (!apiKey || !artist || !title) return 0;
  try {
    const url = `https://ws.audioscrobbler.com/2.0/?method=album.getinfo&artist=${encodeURIComponent(
      artist
    )}&album=${encodeURIComponent(title)}&autocorrect=1&api_key=${encodeURIComponent(apiKey)}&format=json`;
    const res = await fetchWithTimeout(url, {}, 3000);
    if (!res.ok) return 0;
    const data = await res.json().catch(() => null);
    const listeners = Number(data?.album?.listeners || 0);
    return Number.isFinite(listeners) && listeners > 0 ? listeners : 0;
  } catch {
    return 0;
  }
}

export async function fetchDeezerArtistAlbums(artistId, artistName, limit = 50, artistFans = 0) {
  const res = await fetchWithTimeout(
    `https://api.deezer.com/artist/${encodeURIComponent(artistId)}/albums?limit=${limit}`,
    {},
    4500
  );
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return (data?.data || [])
    .filter((item) => item?.title)
    .map((item) => {
      const albFans = Number(item.fans || 0);
      const composite = artistFans > 0
        ? computeCompositePopularity({ deezerAlbumFans: albFans, deezerArtistFans: artistFans })
        : albFans;
      return {
        external_id: `deezer-${item.id}`,
        source: 'deezer',
        title: item.title,
        artist: artistName,
        year: item.release_date?.substring(0, 4) || null,
        cover_url: item.cover_xl || item.cover_big || item.cover_medium || null,
        popularity: composite,
        deezer_fans: albFans,
        record_type: item.record_type || null,
      };
    });
}
