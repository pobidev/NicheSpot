import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSearchText,
  canonicalAlbumTitle,
  createAlbumCollector,
  rankSearchResults,
} from '../src/search.js';

test('normalizes accents and edition suffixes for deduplication', () => {
  assert.equal(normalizeSearchText('Rosalía'), 'rosalia');
  assert.equal(canonicalAlbumTitle('OK Computer (Deluxe Edition)'), 'ok computer');
  assert.equal(canonicalAlbumTitle('OK Computer [Remastered 2017]'), 'ok computer');
});

test('collector merges iTunes HD cover with MusicBrainz original year and cleaner title', () => {
  const collector = createAlbumCollector();
  collector.add({
    external_id: 'mb-1',
    source: 'musicbrainz',
    title: 'OK Computer',
    artist: 'Radiohead',
    year: '1997',
    cover_url: 'https://coverartarchive.org/release-group/mb-1/front-250',
  });
  collector.add({
    external_id: 'itunes-1',
    source: 'itunes',
    title: 'OK Computer (Deluxe Edition)',
    artist: 'Radiohead',
    year: '2017',
    cover_url: 'https://is1-ssl.mzstatic.com/image/thumb/600x600bb.jpg',
  });

  const results = collector.values();
  assert.equal(results.length, 1);
  assert.equal(results[0].title, 'OK Computer');
  assert.equal(results[0].year, '1997');
  assert.ok(results[0].cover_url.includes('mzstatic.com'));
});

test('ranks exact album matches above tributes and partial matches', () => {
  const ranked = rankSearchResults(
    [
      {
        title: 'Piano Tribute to Dark Side of the Moon',
        artist: 'Tribute Band',
        cover_url: 'https://is1-ssl.mzstatic.com/a.jpg',
      },
      {
        title: 'The Dark Side of the Moon',
        artist: 'Pink Floyd',
        cover_url: 'https://is1-ssl.mzstatic.com/b.jpg',
      },
      {
        title: 'Dark Side',
        artist: 'Other Artist',
        cover_url: null,
      },
    ],
    'The Dark Side of the Moon',
    'album'
  );

  assert.equal(ranked[0].artist, 'Pink Floyd');
  assert.equal(ranked[ranked.length - 1].artist, 'Tribute Band');
});

test('ranks popular studio albums above box sets and EPs in artist search', () => {
  const ranked = rankSearchResults(
    [
      {
        title: 'Radiohead Box',
        artist: 'Radiohead',
        record_type: 'compile',
        popularity: 500,
        cover_url: 'https://e-cdns-images.dzcdn.net/box.jpg',
      },
      {
        title: 'Com Lag (2plus2isfive) EP',
        artist: 'Radiohead',
        record_type: 'ep',
        popularity: 8000,
        cover_url: 'https://e-cdns-images.dzcdn.net/ep.jpg',
      },
      {
        title: 'OK Computer',
        artist: 'Radiohead',
        record_type: 'album',
        popularity: 850000,
        cover_url: 'https://e-cdns-images.dzcdn.net/ok.jpg',
      },
      {
        title: 'In Rainbows',
        artist: 'Radiohead',
        record_type: 'album',
        popularity: 620000,
        cover_url: 'https://e-cdns-images.dzcdn.net/ir.jpg',
      },
    ],
    'radiohead',
    'artist'
  );

  assert.equal(ranked[0].title, 'OK Computer');
  assert.equal(ranked[1].title, 'In Rainbows');
  assert.equal(ranked[ranked.length - 1].title, 'Radiohead Box');
});
