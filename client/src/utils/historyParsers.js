export const MIN_PLAY_MS = 30000;

const YT_WATCH_PREFIX_RE =
  /^(?:Watched|Has visto|Viste|Mirado|Regardé|Vous avez regardé|Angesehen|Assistiu a|Visualizzato|Obejrzano)\s+/i;
const YT_ARTIST_SUFFIX_RE = /\s*[-–—]\s*(?:Topic|Tema)\s*$/i;
const YT_CHANNEL_SUFFIX_RE = /(?:\s*[-–—]?\s*Official(?:\s+(?:Channel|Music|Artist))?|VEVO)\s*$/i;
const YT_REMOVED_RE = /^(?:https?:\/\/|a video that has been removed|un vídeo que se ha eliminado)/i;
const YT_VIDEO_TAG_RE =
  /\s*[\(\[]\s*(?:official\s+(?:music\s+)?(?:video|audio|lyric(?:s)?\s+video|visualizer)|lyric(?:s)?\s+video|lyrics|letra|visualizer|audio|video\s+oficial|audio\s+oficial|hd|4k|mv|m\/v)\s*[\)\]]\s*/gi;
const YT_PIPE_TAG_RE =
  /\s*\|\s*(?:official\s+(?:music\s+)?(?:video|audio|lyric(?:s)?\s+video|visualizer)|lyric(?:s)?\s+video|lyrics|letra|visualizer|audio|video\s+oficial|audio\s+oficial|hd|4k|mv|m\/v).*$/i;
const YT_TITLE_SPLIT_RE = /^(.+?)\s+[-–—]\s+(.+)$/;
const YT_NON_MUSIC_RE =
  /(?:#shorts|\b(?:full\s+album|1\s+hour|10\s+hours|podcast|interview|entrevista|reaction|reacci[oó]n|unboxing|behind\s+the\s+scenes|making\s+of)\b)/i;

function cleanYouTubeTrackTitle(raw) {
  const cleaned = String(raw || '')
    .replace(YT_VIDEO_TAG_RE, ' ')
    .replace(YT_PIPE_TAG_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || String(raw || '').trim();
}

function normKey(str) {
  return String(str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTimestampToUts(raw) {
  if (raw == null || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) {
    // YYYYMMDD (Apple Daily Tracks)
    const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T00:00:00Z`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  }
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function createAggregator() {
  const tracksMap = new Map();
  const albumsSet = new Set();
  let totalPlays = 0;
  let skippedShortPlays = 0;
  let tracksMissingAlbum = 0;

  return {
    skipShort() {
      skippedShortPlays += 1;
    },
    add({ artist, album = '', track, count = 1, uts = 0 }) {
      const cleanArtist = String(artist || '').trim();
      const cleanTrack = String(track || '').trim();
      const cleanAlbum = String(album || '').trim();
      if (!cleanArtist || !cleanTrack) return;

      const safeCount = Math.max(1, Math.floor(Number(count) || 1));
      const safeUts = Math.max(0, Math.floor(Number(uts) || 0));
      totalPlays += safeCount;

      const key = `${normKey(cleanArtist)}:::${normKey(cleanAlbum)}:::${normKey(cleanTrack)}`;
      if (!tracksMap.has(key)) {
        tracksMap.set(key, {
          artist: cleanArtist,
          album: cleanAlbum,
          track: cleanTrack,
          count: safeCount,
          last_played_uts: safeUts,
        });
        if (cleanAlbum) {
          albumsSet.add(`${normKey(cleanArtist)}:::${normKey(cleanAlbum)}`);
        } else {
          tracksMissingAlbum += 1;
        }
      } else {
        const entry = tracksMap.get(key);
        entry.count += safeCount;
        if (safeUts > entry.last_played_uts) entry.last_played_uts = safeUts;
      }
    },
    result(source, formatLabel) {
      return {
        source,
        formatLabel,
        tracks: Array.from(tracksMap.values()),
        stats: {
          totalPlays,
          skippedShortPlays,
          uniqueTracks: tracksMap.size,
          uniqueAlbums: albumsSet.size,
          tracksMissingAlbum,
        },
      };
    },
  };
}

function parseSpotifyExtendedArray(items, agg) {
  for (const row of items) {
    if (!row || typeof row !== 'object') continue;
    if (row.episode_name || row.audiobook_title) continue;

    const msPlayed = Number(row.ms_played ?? 0);
    if (msPlayed < MIN_PLAY_MS) {
      agg.skipShort();
      continue;
    }

    const track = row.master_metadata_track_name;
    const artist = row.master_metadata_album_artist_name;
    const album = row.master_metadata_album_album_name || '';
    if (!artist || !track) continue;

    agg.add({
      artist,
      album,
      track,
      count: 1,
      uts: parseTimestampToUts(row.ts),
    });
  }
}

function parseSpotifyAccountArray(items, agg) {
  for (const row of items) {
    if (!row || typeof row !== 'object') continue;

    const msPlayed = Number(row.msPlayed ?? 0);
    if (msPlayed < MIN_PLAY_MS) {
      agg.skipShort();
      continue;
    }

    const artist = row.artistName;
    const track = row.trackName;
    if (!artist || !track) continue;

    agg.add({
      artist,
      album: '',
      track,
      count: 1,
      uts: parseTimestampToUts(row.endTime),
    });
  }
}

function parseYouTubeMusicArray(items, agg) {
  for (const row of items) {
    if (!row || typeof row !== 'object') continue;
    if (!row.titleUrl || !row.title) continue;

    const products = Array.isArray(row.products) ? row.products : [];
    const rawSubtitle = row.subtitles?.[0]?.name || '';
    const isYtMusic =
      row.header === 'YouTube Music' ||
      products.includes('YouTube Music') ||
      YT_ARTIST_SUFFIX_RE.test(rawSubtitle);

    if (!isYtMusic) continue;

    const cleanTitle = String(row.title).replace(YT_WATCH_PREFIX_RE, '').trim();
    if (!cleanTitle || YT_REMOVED_RE.test(cleanTitle) || YT_NON_MUSIC_RE.test(cleanTitle)) continue;

    const isTopicChannel = YT_ARTIST_SUFFIX_RE.test(rawSubtitle);
    let artist = rawSubtitle
      .replace(YT_ARTIST_SUFFIX_RE, '')
      .replace(YT_CHANNEL_SUFFIX_RE, '')
      .trim();
    let track = cleanTitle;

    if (!isTopicChannel) {
      const titleMatch = cleanTitle.match(YT_TITLE_SPLIT_RE);
      if (titleMatch && titleMatch[1].trim() && titleMatch[2].trim()) {
        artist = titleMatch[1].trim();
        track = titleMatch[2].trim();
      }
    }

    track = cleanYouTubeTrackTitle(track);
    if (!artist || !track) continue;

    agg.add({
      artist,
      album: '',
      track,
      count: 1,
      uts: parseTimestampToUts(row.time),
    });
  }
}

function parseCsvRows(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== '')) rows.push(row);
  }
  return rows;
}

function splitArtistTrack(description) {
  const raw = String(description || '').trim();
  const sepIdx = raw.indexOf(' - ');
  if (sepIdx > 0) {
    return {
      artist: raw.slice(0, sepIdx).trim(),
      track: raw.slice(sepIdx + 3).trim(),
    };
  }
  return { artist: '', track: raw };
}

function parseCsvInto(text, agg) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) return null;

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const idxOf = (...candidates) => {
    for (const c of candidates) {
      const i = headers.indexOf(c);
      if (i !== -1) return i;
    }
    return -1;
  };

  const isAppleActivity =
    headers.includes('song name') ||
    headers.includes('play duration milliseconds') ||
    headers.includes('track description');

  const artistIdx = idxOf('artist name', 'artist', 'artista', 'album artist');
  const trackIdx = idxOf('song name', 'track', 'song', 'title', 'cancion', 'canción', 'track name');
  const descIdx = idxOf('track description');
  const albumIdx = idxOf('album name', 'container name', 'album', 'álbum');
  const durationIdx = idxOf('play duration milliseconds', 'ms_played', 'msplayed', 'duration_ms');
  const countIdx = idxOf('play count', 'plays', 'count');
  const dateIdx = idxOf('event end timestamp', 'date played', 'played_at', 'date', 'timestamp', 'end time');

  if (trackIdx === -1 && descIdx === -1) return null;

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (durationIdx !== -1) {
      const ms = Number(r[durationIdx] || 0);
      if (ms > 0 && ms < MIN_PLAY_MS) {
        agg.skipShort();
        continue;
      }
      if (r[durationIdx] === '0') {
        agg.skipShort();
        continue;
      }
    }

    let artist = artistIdx !== -1 ? (r[artistIdx] || '').trim() : '';
    let track = trackIdx !== -1 ? (r[trackIdx] || '').trim() : '';

    if ((!artist || !track) && descIdx !== -1 && r[descIdx]) {
      const split = splitArtistTrack(r[descIdx]);
      if (!artist) artist = split.artist;
      if (!track) track = split.track;
    } else if (!artist && track.includes(' - ')) {
      const split = splitArtistTrack(track);
      artist = split.artist;
      track = split.track;
    }

    const album = albumIdx !== -1 ? (r[albumIdx] || '').trim() : '';
    const count = countIdx !== -1 ? Math.max(1, Number(r[countIdx] || 1)) : 1;
    const uts = dateIdx !== -1 ? parseTimestampToUts(r[dateIdx]) : 0;

    if (!artist || !track) continue;

    agg.add({ artist, album, track, count, uts });
  }

  return isAppleActivity
    ? { source: 'apple_music', formatLabel: 'Apple Music (CSV)' }
    : { source: 'csv', formatLabel: 'CSV' };
}

export function parseHistoryFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('Selecciona al menos un archivo.');
  }

  const agg = createAggregator();
  let detectedSource = null;
  let detectedLabel = null;

  for (const file of files) {
    const name = String(file?.name || '').toLowerCase();
    const text = String(file?.text || '');
    const trimmed = text.trimStart();

    if (!trimmed) continue;

    if (name.endsWith('.json') || trimmed.startsWith('[') || trimmed.startsWith('{')) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error(`El archivo "${file.name}" no es un JSON válido.`);
      }

      const arr = Array.isArray(parsed) ? parsed : null;
      if (!arr || arr.length === 0) continue;

      const sample = arr.find((x) => x && typeof x === 'object');
      if (!sample) continue;

      if ('master_metadata_track_name' in sample || 'ms_played' in sample) {
        parseSpotifyExtendedArray(arr, agg);
        detectedSource = 'spotify';
        detectedLabel = 'Spotify (Historial ampliado)';
      } else if ('artistName' in sample && 'trackName' in sample) {
        parseSpotifyAccountArray(arr, agg);
        detectedSource = 'spotify';
        detectedLabel = 'Spotify (Último año)';
      } else if ('titleUrl' in sample || 'header' in sample || 'products' in sample) {
        parseYouTubeMusicArray(arr, agg);
        detectedSource = 'ytmusic';
        detectedLabel = 'YouTube Music (Takeout)';
      } else {
        throw new Error(`Formato JSON no reconocido en "${file.name}".`);
      }
      continue;
    }

    if (name.endsWith('.csv') || trimmed.includes(',')) {
      const csvInfo = parseCsvInto(text, agg);
      if (!csvInfo) {
        throw new Error(`No se reconocieron columnas válidas en "${file.name}".`);
      }
      detectedSource = detectedSource || csvInfo.source;
      detectedLabel = detectedLabel || csvInfo.formatLabel;
      continue;
    }

    throw new Error(`Formato no soportado: "${file.name}". Usa JSON o CSV.`);
  }

  const out = agg.result(detectedSource || 'import', detectedLabel || 'Archivo');
  if (out.tracks.length === 0) {
    throw new Error('No se encontraron canciones reproducidas (≥ 30s) en el archivo.');
  }
  return out;
}

export function filterParsedTracks(tracks, { minPlays = 1, sinceUts = 0 } = {}) {
  const list = Array.isArray(tracks) ? tracks : [];
  const safeMinPlays = Math.max(1, Math.floor(Number(minPlays) || 1));
  const safeSinceUts = Math.max(0, Math.floor(Number(sinceUts) || 0));

  const filtered = [];
  const albumsSet = new Set();
  let totalPlays = 0;
  let tracksMissingAlbum = 0;

  for (const t of list) {
    if (!t) continue;
    if (Number(t.count || 1) < safeMinPlays) continue;
    if (safeSinceUts > 0 && Number(t.last_played_uts || 0) > 0 && Number(t.last_played_uts) < safeSinceUts) {
      continue;
    }
    filtered.push(t);
    totalPlays += Number(t.count || 1);
    if (t.album) {
      albumsSet.add(`${normKey(t.artist)}:::${normKey(t.album)}`);
    } else {
      tracksMissingAlbum += 1;
    }
  }

  return {
    tracks: filtered,
    stats: {
      uniqueTracks: filtered.length,
      uniqueAlbums: albumsSet.size,
      tracksMissingAlbum,
      totalPlays,
    },
  };
}
