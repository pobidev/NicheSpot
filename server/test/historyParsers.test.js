import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHistoryFiles, filterParsedTracks } from '../../client/src/utils/historyParsers.js';

test('parses Spotify Extended JSON, filters <30s skips and podcasts, aggregates across files', () => {
  const file1 = JSON.stringify([
    {
      ts: '2025-01-10T10:00:00Z',
      ms_played: 210000,
      master_metadata_track_name: 'One More Time',
      master_metadata_album_artist_name: 'Daft Punk',
      master_metadata_album_album_name: 'Discovery',
    },
    {
      ts: '2025-01-10T10:05:00Z',
      ms_played: 12000, // skip < 30s
      master_metadata_track_name: 'Aerodynamic',
      master_metadata_album_artist_name: 'Daft Punk',
      master_metadata_album_album_name: 'Discovery',
    },
    {
      ts: '2025-01-10T11:00:00Z',
      ms_played: 600000,
      episode_name: 'Tech Podcast Ep 1',
      master_metadata_track_name: null,
    },
  ]);

  const file2 = JSON.stringify([
    {
      ts: '2025-02-15T15:30:00Z',
      ms_played: 205000,
      master_metadata_track_name: 'One More Time',
      master_metadata_album_artist_name: 'Daft Punk',
      master_metadata_album_album_name: 'Discovery',
    },
  ]);

  const res = parseHistoryFiles([
    { name: 'Streaming_History_Audio_2025_0.json', text: file1 },
    { name: 'Streaming_History_Audio_2025_1.json', text: file2 },
  ]);

  assert.equal(res.source, 'spotify');
  assert.equal(res.stats.skippedShortPlays, 1);
  assert.equal(res.stats.uniqueTracks, 1);
  assert.equal(res.stats.uniqueAlbums, 1);
  assert.equal(res.tracks[0].count, 2);
  assert.equal(res.tracks[0].album, 'Discovery');
});

test('parses Spotify Account Data JSON (12 months, no album) with 30s filter', () => {
  const json = JSON.stringify([
    { endTime: '2025-05-01 18:20', artistName: 'Radiohead', trackName: 'Nude', msPlayed: 255000 },
    { endTime: '2025-05-01 18:25', artistName: 'Radiohead', trackName: 'Weird Fishes', msPlayed: 5000 },
  ]);

  const res = parseHistoryFiles([{ name: 'StreamingHistory_music_0.json', text: json }]);
  assert.equal(res.source, 'spotify');
  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].artist, 'Radiohead');
  assert.equal(res.tracks[0].album, '');
  assert.equal(res.stats.skippedShortPlays, 1);
  assert.equal(res.stats.tracksMissingAlbum, 1);
});

test('parses YouTube Music Google Takeout in EN and ES, strips - Topic and ignores regular videos', () => {
  const takeout = JSON.stringify([
    {
      header: 'YouTube Music',
      title: 'Watched Instant Crush',
      titleUrl: 'https://www.youtube.com/watch?v=abc',
      subtitles: [{ name: 'Daft Punk - Topic' }],
      time: '2026-01-10T12:00:00Z',
      products: ['YouTube Music'],
    },
    {
      header: 'YouTube Music',
      title: 'Has visto Giorgio by Moroder',
      titleUrl: 'https://www.youtube.com/watch?v=def',
      subtitles: [{ name: 'Daft Punk - Tema' }],
      time: '2026-01-11T12:00:00Z',
      products: ['YouTube Music'],
    },
    {
      header: 'YouTube',
      title: 'Watched Random Cooking Vlog',
      titleUrl: 'https://www.youtube.com/watch?v=xyz',
      subtitles: [{ name: 'Chef Channel' }],
      time: '2026-01-11T13:00:00Z',
      products: ['YouTube'],
    },
    {
      header: 'YouTube Music',
      title: 'Watched a video that has been removed',
      titleUrl: 'https://www.youtube.com/watch?v=gone',
      time: '2026-01-11T14:00:00Z',
      products: ['YouTube Music'],
    },
  ]);

  const res = parseHistoryFiles([{ name: 'watch-history.json', text: takeout }]);
  assert.equal(res.source, 'ytmusic');
  assert.equal(res.tracks.length, 2);
  assert.equal(res.tracks[0].artist, 'Daft Punk');
  assert.equal(res.tracks[0].track, 'Instant Crush');
  assert.equal(res.tracks[1].track, 'Giorgio by Moroder');
});

test('parses Apple Music Play History Daily Tracks CSV with Track Description and Date Played', () => {
  const csv = [
    'Track Description,Play Duration Milliseconds,Play Count,Date Played',
    'Frank Ocean - Nights,307000,3,20260215',
    'Frank Ocean - Solo,10000,1,20260215',
  ].join('\n');

  const res = parseHistoryFiles([{ name: 'Apple Music - Play History Daily Tracks.csv', text: csv }]);
  assert.equal(res.source, 'apple_music');
  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].artist, 'Frank Ocean');
  assert.equal(res.tracks[0].track, 'Nights');
  assert.equal(res.tracks[0].count, 3);
  assert.equal(res.stats.skippedShortPlays, 1);
});

test('parses Apple Music Play Activity CSV with quoted commas and 30s filter', () => {
  const csv = [
    'Artist Name,Song Name,Container Name,Play Duration Milliseconds,Event End Timestamp',
    '"Tyler, The Creator",EARFQUAKE,IGOR,190000,2026-02-01T20:00:00Z',
    '"Tyler, The Creator",IGOR\'S THEME,IGOR,8000,2026-02-01T20:01:00Z',
  ].join('\n');

  const res = parseHistoryFiles([{ name: 'Apple Music Play Activity.csv', text: csv }]);
  assert.equal(res.source, 'apple_music');
  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].artist, 'Tyler, The Creator');
  assert.equal(res.tracks[0].album, 'IGOR');
  assert.equal(res.stats.skippedShortPlays, 1);
});

test('cleans YouTube Music video tags, skips non-music videos, and filters parsed tracks by plays/period', () => {
  const takeout = JSON.stringify([
    {
      header: 'YouTube Music',
      title: 'Watched Instant Crush (Official Video)',
      titleUrl: 'https://www.youtube.com/watch?v=1',
      subtitles: [{ name: 'Daft Punk - Topic' }],
      time: '2026-02-10T12:00:00Z',
      products: ['YouTube Music'],
    },
    {
      header: 'YouTube Music',
      title: 'Watched Instant Crush [Lyrics]',
      titleUrl: 'https://www.youtube.com/watch?v=2',
      subtitles: [{ name: 'Daft Punk - Topic' }],
      time: '2026-02-11T12:00:00Z',
      products: ['YouTube Music'],
    },
    {
      header: 'YouTube Music',
      title: 'Watched Old Song',
      titleUrl: 'https://www.youtube.com/watch?v=3',
      subtitles: [{ name: 'Daft Punk - Topic' }],
      time: '2020-01-01T12:00:00Z',
      products: ['YouTube Music'],
    },
    {
      header: 'YouTube Music',
      title: 'Watched Random Artist Full Album 1 Hour #shorts',
      titleUrl: 'https://www.youtube.com/watch?v=4',
      subtitles: [{ name: 'Spam - Topic' }],
      time: '2026-02-12T12:00:00Z',
      products: ['YouTube Music'],
    },
  ]);

  const parsed = parseHistoryFiles([{ name: 'watch-history.json', text: takeout }]);
  assert.equal(parsed.tracks.length, 2);
  assert.equal(parsed.tracks[0].track, 'Instant Crush');
  assert.equal(parsed.tracks[0].count, 2);

  const onlyRepeated = filterParsedTracks(parsed.tracks, { minPlays: 2 });
  assert.equal(onlyRepeated.tracks.length, 1);
  assert.equal(onlyRepeated.tracks[0].track, 'Instant Crush');

  const since2025 = filterParsedTracks(parsed.tracks, {
    minPlays: 1,
    sinceUts: Math.floor(Date.parse('2025-01-01T00:00:00Z') / 1000),
  });
  assert.equal(since2025.tracks.length, 1);
  assert.equal(since2025.tracks[0].track, 'Instant Crush');
});

test('splits Artist - Track on non-Topic YouTube Music channels and strips VEVO/Official and pipe tags', () => {
  const takeout = JSON.stringify([
    {
      header: 'YouTube Music',
      title: 'Watched Radiohead - Nude | Official Music Video',
      titleUrl: 'https://www.youtube.com/watch?v=10',
      subtitles: [{ name: 'SomeUploader' }],
      time: '2026-03-01T12:00:00Z',
      products: ['YouTube Music'],
    },
    {
      header: 'YouTube Music',
      title: 'Watched Get Lucky (Official Audio)',
      titleUrl: 'https://www.youtube.com/watch?v=11',
      subtitles: [{ name: 'DaftPunkVEVO' }],
      time: '2026-03-01T12:05:00Z',
      products: ['YouTube Music'],
    },
  ]);

  const parsed = parseHistoryFiles([{ name: 'watch-history.json', text: takeout }]);
  assert.equal(parsed.tracks.length, 2);
  assert.equal(parsed.tracks[0].artist, 'Radiohead');
  assert.equal(parsed.tracks[0].track, 'Nude');
  assert.equal(parsed.tracks[1].artist, 'DaftPunk');
  assert.equal(parsed.tracks[1].track, 'Get Lucky');
});
