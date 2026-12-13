import { canonicalAlbumTitle, normalizeSearchText } from '../search.js';

export const TRACKLIST_DB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TRACKLIST_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;
export const TRACK_ALBUM_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const TRACK_ALBUM_NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_VALID_ALBUM_TRACKS = 4;
export const COMPLETE_LISTEN_RATIO = 0.3;
export const MIN_EP_LISTENED_TRACKS = 2;
export const MIN_LISTENED_DISTINCT_TRACKS = 3;
export const SYNC_CONCURRENCY = 3;
export const LISTENBRAINZ_BATCH_SIZE = 50;
export const LISTENBRAINZ_MAX_QUERY_CHARS = 220;

const SINGLE_TITLE_RE = /\s*[-–—]\s*single$|\((?:single|single version)\)\s*$/i;
const COMPILATION_OR_NOISE_RE =
  /\b(karaoke|tribute|lullaby|ringtone|8-bit|greatest hits|best of|compilation|anthology|box\s*set|the collection|complete collection|essentials|ultimate collection|hits collection|now that'?s what i call)\b/i;

export function sleep(ms) {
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

export async function mapWithConcurrency(items, concurrency, worker) {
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

export function artistRoughMatch(a, b) {
  const na = normalizeSearchText(a);
  const nb = normalizeSearchText(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

export function albumRoughMatch(a, b) {
  const ca = canonicalAlbumTitle(a);
  const cb = canonicalAlbumTitle(b);
  if (!ca || !cb) return false;
  return ca === cb || ca.includes(cb) || cb.includes(ca);
}
