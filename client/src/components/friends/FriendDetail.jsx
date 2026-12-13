import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { createPortal } from 'react-dom';
import * as api from '../../api';
import AlbumCard, { AlbumCover } from '../AlbumCard';
import AlbumDetail from '../AlbumDetail';
import UserAvatar from '../UserAvatar';
import { formatStars, formatAvgStars } from '../StarRating';
import {
  IconArrowLeft,
  IconArrowRight,
  IconSend,
  IconCheck,
  IconClose,
  IconStar,
  IconDisc,
  IconHeart,
  IconSpinner,
  IconSearch,
  IconMusic,
} from '../Icons';

const PAGE_SIZE = 24;
const MAX_FAVORITE_ALBUMS = 10;
const MAX_FAVORITE_TRACKS = 10;

export default function FriendDetail({ friendId }) {
  const navigate = useNavigate();
  const cachedFriends = api.peekCache('/api/friends');
  const cachedAlbums = api.peekCache(`/api/albums/user-albums/user/${friendId}`);
  const cachedFavs = api.peekCache(`/api/friends/${friendId}/favorites`);
  const cachedFavTracks = api.peekCache(`/api/friends/${friendId}/favorite-tracks`);

  const [friend, setFriend] = useState(() =>
    Array.isArray(cachedFriends)
      ? cachedFriends.find((fr) => String(fr.id) === String(friendId)) || null
      : null
  );
  const [favoriteAlbums, setFavoriteAlbums] = useState(() =>
    Array.isArray(cachedFavs) ? cachedFavs.slice(0, MAX_FAVORITE_ALBUMS) : []
  );
  const [favoriteTracks, setFavoriteTracks] = useState(() =>
    Array.isArray(cachedFavTracks) ? cachedFavTracks.slice(0, MAX_FAVORITE_TRACKS) : []
  );
  const [tab, setTab] = useState('listened');
  const [sortBy, setSortBy] = useState('popularity_desc');
  const [ratingFilter, setRatingFilter] = useState(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [page, setPage] = useState(1);
  const [albums, setAlbums] = useState(() => (Array.isArray(cachedAlbums) ? cachedAlbums : []));
  const [loading, setLoading] = useState(() => cachedAlbums === undefined);
  const [showRecommend, setShowRecommend] = useState(false);
  const [recommendTab, setRecommendTab] = useState('mine'); // 'mine' | 'search'
  const [myListened, setMyListened] = useState(() => {
    const c = api.peekCache('/api/albums/user-albums');
    return Array.isArray(c) ? c.filter((a) => a.status === 'listened') : [];
  });
  const [myFavIds, setMyFavIds] = useState(() => new Set());
  const [myFilter, setMyFilter] = useState('');
  const [mySort, setMySort] = useState('rating_desc'); // 'rating_desc' | 'favorites' | 'popularity_desc' | 'recent'
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [recommendMsg, setRecommendMsg] = useState(null);
  const [recommendedIds, setRecommendedIds] = useState(() => new Set());
  const [selectedAlbum, setSelectedAlbum] = useState(null);
  const [selectedIsFavorite, setSelectedIsFavorite] = useState(false);
  const [friendsList, setFriendsList] = useState(() => (Array.isArray(cachedFriends) ? cachedFriends : []));

  useEffect(() => {
    if (api.peekCache(`/api/albums/user-albums/user/${friendId}`) === undefined) {
      setLoading(true);
    }
    Promise.all([
      api.getFriends().catch(() => []),
      api.getFriendAlbums(friendId).catch(() => []),
      api.getFriendFavorites(friendId).catch(() => []),
      api.getFriendFavoriteTracks(friendId).catch(() => []),
      api.getUserAlbums('listened').catch(() => []),
      api.getProfile().catch(() => null),
    ]).then(([friends, friendAlbums, favs, favTracks, ownListened, ownProfile]) => {
      setFriendsList(friends);
      setFriend(
        friends.find((fr) => String(fr.id) === String(friendId)) || {
          id: friendId,
          display_name: 'Amigo',
        }
      );
      setAlbums(friendAlbums || []);
      setFavoriteAlbums(Array.isArray(favs) ? favs.slice(0, MAX_FAVORITE_ALBUMS) : []);
      setFavoriteTracks(Array.isArray(favTracks) ? favTracks.slice(0, MAX_FAVORITE_TRACKS) : []);
      setMyListened(Array.isArray(ownListened) ? ownListened : []);
      if (Array.isArray(ownProfile?.favorite_albums)) {
        setMyFavIds(new Set(ownProfile.favorite_albums.map((f) => Number(f.id || f))));
      }
      setLoading(false);
    });
  }, [friendId]);

  useEffect(() => {
    if (!showRecommend) return;
    document.body.style.overflow = 'hidden';
    const onKey = (e) => e.key === 'Escape' && setShowRecommend(false);
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', onKey);
    };
  }, [showRecommend]);

  const friendPrivacy = friend?.privacy_settings || {
    show_favorites: true,
    show_stats: true,
    show_histogram: true,
    show_ratings: true,
    show_to_listen: true,
  };

  const stats = useMemo(() => {
    let listened = 0;
    let to_listen = 0;
    let ratingSum = 0;
    let ratedCount = 0;
    const artists = new Set();
    const histogram = Array(10).fill(0);

    for (const a of albums) {
      if (a.status === 'listened') listened++;
      else if (a.status === 'to_listen') to_listen++;

      if (a.status === 'listened' && a.artist) {
        artists.add(a.artist.trim().toLowerCase());
      }
      if (a.rating != null && Number(a.rating) >= 1 && Number(a.rating) <= 10) {
        const r = Number(a.rating);
        ratingSum += r;
        ratedCount++;
        if (a.status === 'listened') histogram[r - 1] += 1;
      }
    }

    return {
      listened,
      to_listen,
      ratedCount,
      avgRating: formatAvgStars(ratingSum, ratedCount),
      uniqueArtists: artists.size,
      histogram,
      maxHistogram: Math.max(1, ...histogram),
    };
  }, [albums]);

  const friendListenedKeys = useMemo(() => {
    const set = new Set();
    for (const a of albums) {
      if (a.status === 'listened') {
        set.add(`${String(a.artist || '').trim().toLowerCase()}:::${String(a.title || '').trim().toLowerCase()}`);
      }
    }
    return set;
  }, [albums]);

  const heroCovers = useMemo(() => {
    const src = favoriteAlbums.length > 0 ? favoriteAlbums : albums.filter((a) => a.status === 'listened');
    return src.map((a) => a.cover_url).filter(Boolean).slice(0, 4);
  }, [favoriteAlbums, albums]);

  const filtered = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return albums
      .filter((a) => a.status === tab)
      .filter((a) => {
        if (tab === 'listened' && ratingFilter != null && Number(a.rating) !== Number(ratingFilter)) {
          return false;
        }
        if (!q) return true;
        return (
          a.title?.toLowerCase().includes(q) ||
          a.artist?.toLowerCase().includes(q) ||
          a.note?.toLowerCase().includes(q) ||
          a.recommended_by?.toLowerCase().includes(q) ||
          a.tracks?.some((t) => t.listened && t.track_title?.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        if (sortBy === 'popularity_desc') {
          const pA = a.popularity != null ? Number(a.popularity) : -1;
          const pB = b.popularity != null ? Number(b.popularity) : -1;
          if (pB !== pA) return pB - pA;
        }
        if (sortBy === 'artist_asc')
          return (a.artist || '').localeCompare(b.artist || '', undefined, { sensitivity: 'base' });
        if (sortBy === 'title_asc')
          return (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' });
        if (sortBy === 'rating_desc') {
          const diff = (b.rating ?? -1) - (a.rating ?? -1);
          if (diff !== 0) return diff;
        }
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      });
  }, [albums, tab, filterQuery, sortBy, ratingFilter]);

  const myFilteredListened = useMemo(() => {
    const q = myFilter.trim().toLowerCase();
    let list = q
      ? myListened.filter(
          (a) => a.title?.toLowerCase().includes(q) || a.artist?.toLowerCase().includes(q)
        )
      : [...myListened];

    if (mySort === 'favorites') {
      list = list.filter((a) => myFavIds.has(Number(a.album_id || a.id)));
    }

    list.sort((a, b) => {
      if (mySort === 'rating_desc') {
        const diff = (b.rating ?? -1) - (a.rating ?? -1);
        if (diff !== 0) return diff;
      }
      if (mySort === 'popularity_desc') {
        const diff = (b.popularity ?? -1) - (a.popularity ?? -1);
        if (diff !== 0) return diff;
      }
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });

    return list.slice(0, 80);
  }, [myListened, myFilter, mySort, myFavIds]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const paginatedAlbums = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const handleSearch = async () => {
    if (!searchQ.trim()) return;
    setSearching(true);
    setRecommendMsg(null);
    try {
      const data = await api.searchAlbums(searchQ.trim());
      setSearchResults(Array.isArray(data) ? data : data?.results || []);
    } catch {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const handleRecommend = async (album) => {
    setRecommendMsg(null);
    try {
      let targetAlbumId = album.album_id;
      if (!targetAlbumId) {
        const cached = await api.addAlbum({
          external_id: album.external_id || album.id?.toString(),
          source: album.source || 'musicbrainz',
          title: album.title,
          artist: album.artist,
          year: album.year,
          cover_url: album.cover_url,
          popularity: album.popularity ?? null,
        });
        targetAlbumId = cached.id;
      }
      await api.recommendAlbum({ album_id: targetAlbumId, friend_id: friendId });
      const recKey = `${String(album.artist || '').trim().toLowerCase()}:::${String(album.title || '').trim().toLowerCase()}`;
      setRecommendedIds((prev) => new Set(prev).add(recKey));
      setRecommendMsg({ type: 'ok', text: `"${album.title}" recomendado a ${friend?.display_name}` });
    } catch (err) {
      setRecommendMsg({ type: 'err', text: err.message || 'Error al recomendar álbum' });
    }
  };

  const affinity = Number(friend?.affinity_score || 0);
  const commonCount = Number(friend?.common_albums_count || 0);

  return (
    <div className="p-4 space-y-4 animate-tab-enter">
      <button
        onClick={() => navigate('/friends')}
        className="text-primarytext hover:underline text-xs font-semibold flex items-center gap-1.5"
      >
        <IconArrowLeft className="w-3.5 h-3.5" />
        <span>Volver a amigos</span>
      </button>

      {/* Hero del amigo con backdrop difuminado, afinidad % y estadísticas */}
      <div className="relative overflow-hidden rounded-3xl bg-card border border-borderc/80 p-4 space-y-3.5 shadow-md">
        {heroCovers.length > 0 && (
          <div
            className="pointer-events-none absolute inset-0 grid grid-cols-2 opacity-25 scale-125 blur-2xl saturate-150"
            aria-hidden="true"
          >
            {heroCovers.map((url, idx) => (
              <img key={idx} src={url} alt="" className="w-full h-full object-cover" />
            ))}
          </div>
        )}
        <div
          className="pointer-events-none absolute inset-0"
          aria-hidden="true"
          style={{
            background:
              'linear-gradient(160deg, rgb(var(--bg-card-rgb) / 0.55) 0%, rgb(var(--bg-card-rgb) / 0.88) 55%, rgb(var(--bg-card-rgb) / 0.98) 100%)',
          }}
        />

        <div className="relative z-10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-0.5 rounded-full bg-gradient-to-tr from-primary via-primarylight to-primary/40 shadow-md flex-shrink-0">
              <div className="rounded-full bg-card p-0.5">
                <UserAvatar
                  src={friend?.avatar_url}
                  name={friend?.display_name}
                  username={friend?.username}
                  className="w-12 h-12 text-base"
                />
              </div>
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-extrabold text-main truncate tracking-tight">
                {friend?.display_name}
              </h2>
              {friend?.username && (
                <p className="text-xs text-muted truncate">
                  @{friend.username}
                  {commonCount > 0 && (
                    <span className="text-primarytext font-medium">
                      {' · '}
                      {commonCount} en común
                    </span>
                  )}
                </p>
              )}
            </div>
          </div>
          <button
            onClick={() => {
              setRecommendTab('mine');
              setShowRecommend(true);
              setRecommendMsg(null);
            }}
            className="px-3.5 py-2 rounded-xl bg-primary hover:bg-primaryhover text-onprimary text-xs font-semibold flex items-center gap-1.5 shadow-xs active:scale-[0.98] flex-shrink-0"
          >
            <IconSend className="w-3.5 h-3.5" />
            <span>Recomendar</span>
          </button>
        </div>

        {/* Barra de afinidad */}
        {friend?.affinity_score != null && (
          <div className="relative z-10 space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted font-medium">Afinidad musical</span>
              <span className="font-bold text-primarytext tabular-nums">{affinity}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-inputbg/80 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-primary to-primarylight animate-bar-grow-x"
                style={{ width: `${Math.max(affinity > 0 ? 6 : 0, affinity)}%` }}
              />
            </div>
          </div>
        )}

        {/* Estadísticas rápidas del amigo (respetando privacidad) */}
        {friendPrivacy.show_stats !== false && (
          <div className="relative z-10 grid grid-cols-3 gap-2 text-center">
            <div className="bg-inputbg/65 backdrop-blur-md border border-borderc/70 rounded-2xl py-2 px-1">
              <p className="text-base font-extrabold text-primarytext tabular-nums">{stats.listened}</p>
              <p className="text-[10px] text-muted">Escuchados</p>
            </div>
            <div className="bg-inputbg/65 backdrop-blur-md border border-borderc/70 rounded-2xl py-2 px-1">
              <p className="text-base font-extrabold text-main tabular-nums">{stats.uniqueArtists}</p>
              <p className="text-[10px] text-muted">Artistas</p>
            </div>
            <div className="bg-inputbg/65 backdrop-blur-md border border-borderc/70 rounded-2xl py-2 px-1">
              <p className="text-base font-extrabold text-main flex items-center justify-center gap-0.5 tabular-nums">
                <span>{friendPrivacy.show_ratings === false ? '—' : stats.avgRating}</span>
                {friendPrivacy.show_ratings !== false && stats.avgRating !== '—' && (
                  <IconStar className="w-3 h-3 text-primary fill-current" />
                )}
              </p>
              <p className="text-[10px] text-muted">Media ★</p>
            </div>
          </div>
        )}
      </div>

      {/* Histograma de estrellas del amigo (clicable para filtrar) */}
      {friendPrivacy.show_histogram !== false &&
        friendPrivacy.show_ratings !== false &&
        stats.ratedCount > 0 && (
          <section className="bg-card border border-borderc rounded-2xl p-4 space-y-2 shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-main uppercase tracking-wider flex items-center gap-1.5">
                <IconStar className="w-3.5 h-3.5 text-primary fill-current" />
                <span>Sus estrellas</span>
              </h3>
              {ratingFilter != null ? (
                <button
                  type="button"
                  onClick={() => {
                    setRatingFilter(null);
                    setPage(1);
                  }}
                  className="text-[11px] font-semibold text-primarytext hover:underline flex items-center gap-1"
                >
                  <span>Filtro: {formatStars(ratingFilter)}★</span>
                  <IconClose className="w-3 h-3" />
                </button>
              ) : (
                <span className="text-[11px] text-muted">Pulsa una barra para filtrar</span>
              )}
            </div>
            <div className="flex items-end gap-1.5 h-14 pt-1 px-1">
              {stats.histogram.map((count, idx) => {
                const ratingVal = idx + 1;
                const pct = count > 0 ? Math.max(14, Math.round((count / stats.maxHistogram) * 100)) : 6;
                const active = ratingFilter === ratingVal;
                return (
                  <button
                    key={ratingVal}
                    type="button"
                    disabled={count === 0}
                    onClick={() => {
                      setTab('listened');
                      setRatingFilter((prev) => (prev === ratingVal ? null : ratingVal));
                      setPage(1);
                    }}
                    title={`${formatStars(ratingVal)}★ — ${count} ${count === 1 ? 'álbum' : 'álbumes'}`}
                    className="flex-1 h-full flex flex-col items-center justify-end group disabled:cursor-default"
                  >
                    <div
                      className={`w-full rounded-t-md transition-all duration-300 ${
                        active
                          ? 'bg-primary ring-2 ring-primarylight/70'
                          : count > 0
                          ? 'bg-primary/55 group-hover:bg-primary'
                          : 'bg-borderc/40'
                      }`}
                      style={{ height: `${pct}%` }}
                    />
                  </button>
                );
              })}
            </div>
            <div className="flex items-center justify-between text-[10px] text-muted px-0.5 tabular-nums">
              <span>0.5★</span>
              <span>2.5★</span>
              <span>5★</span>
            </div>
          </section>
        )}

      {/* Álbumes Favoritos del amigo (hasta 10) */}
      {favoriteAlbums.length > 0 && (
        <section className="bg-card border border-borderc rounded-2xl p-3.5 space-y-2.5 shadow-xs">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-main uppercase tracking-wider flex items-center gap-1.5">
              <IconStar className="w-3.5 h-3.5 text-primary fill-current" />
              <span>Álbumes Favoritos</span>
            </h3>
            <span className="text-[11px] text-muted">
              {favoriteAlbums.length}/{MAX_FAVORITE_ALBUMS}
            </span>
          </div>
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
            {favoriteAlbums.map((fav, idx) => {
              const matchedFriendAlbum = albums.find(
                (a) => a.album_id === fav.id || a.id === fav.id
              );
              return (
                <button
                  key={fav.id || idx}
                  type="button"
                  onClick={() => {
                    setSelectedAlbum(matchedFriendAlbum || fav);
                    setSelectedIsFavorite(!matchedFriendAlbum);
                  }}
                  className="group text-left bg-inputbg hover:bg-cardhover border border-borderc hover:border-primary rounded-xl p-1.5 transition-all active:scale-[0.98]"
                >
                  <div className="relative mb-1.5">
                    <AlbumCover
                      src={fav.cover_url}
                      alt={fav.title}
                      className="w-full aspect-square rounded-lg"
                      iconSize="w-5 h-5"
                    />
                    <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded-md bg-black/75 text-white text-[10px] font-bold">
                      #{idx + 1}
                    </span>
                  </div>
                  <p className="text-[11px] font-semibold text-main truncate group-hover:text-primary transition-colors">
                    {fav.title}
                  </p>
                  <p className="text-[10px] text-muted truncate">{fav.artist}</p>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Top 10 Canciones Favoritas del amigo */}
      {favoriteTracks.length > 0 && (
        <section className="bg-card border border-borderc rounded-2xl p-3.5 space-y-2.5 shadow-xs">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-main uppercase tracking-wider flex items-center gap-1.5">
              <IconMusic className="w-3.5 h-3.5 text-primary" />
              <span>Top 10 Canciones Favoritas</span>
            </h3>
            <span className="text-[11px] text-muted">
              {favoriteTracks.length}/{MAX_FAVORITE_TRACKS}
            </span>
          </div>
          <div className="space-y-1.5">
            {favoriteTracks.map((trk, idx) => (
              <div
                key={trk.id || `${trk.track_title}-${idx}`}
                className="flex items-center gap-2.5 px-3 py-2 rounded-xl bg-inputbg/70 border border-borderc"
              >
                <span className="w-5 h-5 rounded-md bg-primarysubtle text-primary text-[11px] font-extrabold flex items-center justify-center flex-shrink-0">
                  {idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-main truncate">{trk.track_title}</p>
                  <p className="text-[11px] text-muted truncate">
                    {trk.artist_name}
                    {trk.album_title ? ` · ${trk.album_title}` : ''}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {friendPrivacy.show_to_listen !== false && (
        <div className="p-1 bg-inputbg rounded-xl border border-borderc grid grid-cols-2 gap-1">
          {[
            { id: 'listened', label: `Escuchados (${stats.listened})` },
            { id: 'to_listen', label: `Por escuchar (${stats.to_listen})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                if (t.id !== 'listened') setRatingFilter(null);
                setPage(1);
              }}
              className={`flex-1 py-2 px-2 rounded-lg text-[11px] font-semibold transition-all ${
                tab === t.id ? 'bg-primary text-onprimary shadow-xs font-bold' : 'text-muted hover:text-main'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      <div className="flex gap-2">
        <div className="relative flex-1">
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => {
              setFilterQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Buscar álbum, artista o canción..."
            className="w-full bg-inputbg border border-borderc rounded-xl py-2 pl-8 pr-7 text-xs text-main placeholder-muted focus:outline-none focus:border-primary"
          />
          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted pointer-events-none">
            <IconSearch className="w-3.5 h-3.5" />
          </span>
          {filterQuery && (
            <button
              type="button"
              onClick={() => {
                setFilterQuery('');
                setPage(1);
              }}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-main"
            >
              <IconClose className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <select
          value={sortBy}
          onChange={(e) => {
            setSortBy(e.target.value);
            setPage(1);
          }}
          className="bg-inputbg border border-borderc rounded-xl px-2.5 py-2 text-xs text-main focus:outline-none focus:border-primary"
        >
          <option value="popularity_desc">Popularidad</option>
          <option value="recent">Más recientes</option>
          {friendPrivacy.show_ratings !== false && (
            <option value="rating_desc">Mayor nota</option>
          )}
          <option value="artist_asc">Artista (A-Z)</option>
          <option value="title_asc">Álbum (A-Z)</option>
        </select>
      </div>

      {loading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="rounded-xl overflow-hidden border border-borderc/60 bg-card">
              <div className="aspect-square skeleton-shimmer" />
              <div className="p-2.5 space-y-1.5">
                <div className="h-3 w-4/5 rounded skeleton-shimmer" />
                <div className="h-2.5 w-1/2 rounded skeleton-shimmer" />
              </div>
            </div>
          ))}
        </div>
      ) : paginatedAlbums.length > 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {paginatedAlbums.map((a, idx) => (
            <div
              key={a.user_album_id || a.id}
              style={{ '--stagger-i': Math.min(idx, 10) }}
              className="animate-stagger-item"
            >
              <AlbumCard
                album={a}
                showRating={a.status !== 'to_listen' && friendPrivacy.show_ratings !== false}
                onClick={() => {
                  setSelectedAlbum(a);
                  setSelectedIsFavorite(false);
                }}
              />
            </div>
          ))}
        </div>
      ) : (
        <div className="text-center py-12 bg-card border border-borderc rounded-2xl p-6 flex flex-col items-center">
          <IconDisc className="w-7 h-7 text-muted mb-2" />
          <p className="text-sm font-semibold text-main">
            {filterQuery ? 'Ningún álbum coincide con tu búsqueda' : 'Sin álbumes en esta lista'}
          </p>
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs pt-1">
          <button
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
            className="px-3 py-1.5 rounded-xl bg-card border border-borderc disabled:opacity-30 text-main font-semibold flex items-center gap-1"
          >
            <IconArrowLeft className="w-3.5 h-3.5" />
            <span>Anterior</span>
          </button>
          <span className="text-muted">
            Página {page} de {totalPages}
          </span>
          <button
            disabled={page >= totalPages}
            onClick={() => setPage((p) => p + 1)}
            className="px-3 py-1.5 rounded-xl bg-card border border-borderc disabled:opacity-30 text-main font-semibold flex items-center gap-1"
          >
            <span>Siguiente</span>
            <IconArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {showRecommend &&
        createPortal(
          <div
            className="fixed inset-0 z-[100] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 animate-backdrop-in"
            onClick={(e) => e.target === e.currentTarget && setShowRecommend(false)}
          >
            <div
              className="w-full max-w-md max-h-[85dvh] overflow-y-auto rounded-2xl bg-card border border-borderc p-5 shadow-2xl space-y-4 animate-modal-in"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex justify-between items-center">
                <h3 className="text-sm font-bold text-main">Recomendar a {friend?.display_name}</h3>
                <button
                  onClick={() => setShowRecommend(false)}
                  className="text-muted hover:text-main p-1"
                >
                  <IconClose className="w-4 h-4" />
                </button>
              </div>

              {recommendMsg && (
                <div
                  className={`p-2.5 rounded-xl border text-xs text-center font-medium ${
                    recommendMsg.type === 'ok'
                      ? 'bg-primarysubtle border-primary text-primarytext'
                      : 'bg-red-500/15 border-red-500/30 text-red-400'
                  }`}
                >
                  {recommendMsg.text}
                </div>
              )}

              {/* Selector dual: Mis escuchados (por defecto) o Buscar otro álbum */}
              <div className="p-1 bg-inputbg rounded-xl border border-borderc grid grid-cols-2 gap-1">
                <button
                  type="button"
                  onClick={() => setRecommendTab('mine')}
                  className={`py-1.5 px-2 rounded-lg text-xs font-semibold transition-all ${
                    recommendTab === 'mine'
                      ? 'bg-primary text-onprimary shadow-xs font-bold'
                      : 'text-muted hover:text-main'
                  }`}
                >
                  Mis escuchados ({myListened.length})
                </button>
                <button
                  type="button"
                  onClick={() => setRecommendTab('search')}
                  className={`py-1.5 px-2 rounded-lg text-xs font-semibold transition-all ${
                    recommendTab === 'search'
                      ? 'bg-primary text-onprimary shadow-xs font-bold'
                      : 'text-muted hover:text-main'
                  }`}
                >
                  Buscar otro
                </button>
              </div>

              {recommendTab === 'mine' ? (
                <div className="space-y-2.5">
                  <div className="relative">
                    <input
                      value={myFilter}
                      onChange={(e) => setMyFilter(e.target.value)}
                      placeholder="Filtrar entre tus álbumes escuchados..."
                      className="w-full bg-inputbg border border-borderc rounded-xl py-2 pl-8 pr-7 text-xs text-main placeholder-muted focus:outline-none focus:border-primary"
                    />
                    <IconSearch className="w-3.5 h-3.5 text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    {myFilter && (
                      <button
                        type="button"
                        onClick={() => setMyFilter('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-main"
                      >
                        <IconClose className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                    {[
                      { id: 'rating_desc', label: 'Mayor nota' },
                      { id: 'favorites', label: 'Favoritos' },
                      { id: 'popularity_desc', label: 'Populares' },
                      { id: 'recent', label: 'Recientes' },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setMySort(opt.id)}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-semibold flex-shrink-0 border transition-colors ${
                          mySort === opt.id
                            ? 'bg-primarysubtle border-primary text-primarytext'
                            : 'bg-inputbg border-borderc text-muted hover:text-main'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <div className="space-y-2 max-h-[45dvh] overflow-y-auto pr-0.5">
                    {myFilteredListened.length > 0 ? (
                      myFilteredListened.map((album) => {
                        const k = `${String(album.artist || '').trim().toLowerCase()}:::${String(album.title || '').trim().toLowerCase()}`;
                        const alreadyListened = friendListenedKeys.has(k);
                        const justSent = recommendedIds.has(k);
                        return (
                          <div
                            key={album.user_album_id || album.album_id}
                            className="flex items-center gap-2.5 p-2 rounded-xl bg-inputbg/80 border border-borderc/80 hover:border-primary/40 transition-colors"
                          >
                            <AlbumCover
                              src={album.cover_url}
                              alt={album.title}
                              className="w-11 h-11 rounded-lg flex-shrink-0"
                              iconSize="w-4 h-4"
                            />
                            <div className="flex-1 min-w-0">
                              <p className="text-xs font-semibold text-main truncate">{album.title}</p>
                              <p className="text-[11px] text-muted truncate flex items-center gap-1.5">
                                <span className="truncate">{album.artist}</span>
                                {album.rating != null && (
                                  <span className="text-primarytext font-bold flex-shrink-0 tabular-nums">
                                    · {formatStars(album.rating)}★
                                  </span>
                                )}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleRecommend(album)}
                              disabled={alreadyListened || justSent}
                              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1 flex-shrink-0 transition-colors ${
                                alreadyListened || justSent
                                  ? 'bg-card text-muted border border-borderc cursor-not-allowed'
                                  : 'bg-primary hover:bg-primaryhover text-onprimary active:scale-95'
                              }`}
                            >
                              {justSent ? (
                                <>
                                  <IconCheck className="w-3 h-3 text-primarytext" />
                                  <span>Enviado</span>
                                </>
                              ) : alreadyListened ? (
                                <span>Escuchado</span>
                              ) : (
                                <>
                                  <IconSend className="w-3 h-3" />
                                  <span>Enviar</span>
                                </>
                              )}
                            </button>
                          </div>
                        );
                      })
                    ) : (
                      <p className="text-center text-xs text-muted py-6">
                        No hay álbumes escuchados que coincidan.
                      </p>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex gap-2">
                    <input
                      value={searchQ}
                      onChange={(e) => setSearchQ(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                      placeholder="Álbum, canción o artista..."
                      className="flex-1 bg-inputbg border border-borderc rounded-xl p-2.5 text-main placeholder-muted text-xs focus:outline-none focus:border-primary"
                    />
                    <button
                      onClick={handleSearch}
                      className="px-3.5 py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-onprimary text-xs font-semibold"
                    >
                      Buscar
                    </button>
                  </div>

                  {searching && (
                    <div className="flex justify-center py-4">
                      <IconSpinner className="w-5 h-5 text-primary" />
                    </div>
                  )}

                  <div className="space-y-2 max-h-[45dvh] overflow-y-auto">
                    {searchResults.map((album, i) => {
                      const k = `${String(album.artist || '').trim().toLowerCase()}:::${String(album.title || '').trim().toLowerCase()}`;
                      const alreadyListened = friendListenedKeys.has(k);
                      const justSent = recommendedIds.has(k);
                      return (
                        <div
                          key={album.external_id || i}
                          className="flex items-center gap-2.5 p-2 rounded-xl bg-inputbg border border-borderc"
                        >
                          <AlbumCover
                            src={album.cover_url}
                            alt={album.title}
                            className="w-11 h-11 rounded-lg flex-shrink-0"
                            iconSize="w-4 h-4"
                          />
                          <div className="flex-1 min-w-0">
                            <p className="text-xs font-semibold text-main truncate">{album.title}</p>
                            <p className="text-[11px] text-muted truncate">{album.artist}</p>
                          </div>
                          <button
                            onClick={() => handleRecommend(album)}
                            disabled={alreadyListened || justSent}
                            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1 flex-shrink-0 ${
                              alreadyListened || justSent
                                ? 'bg-card text-muted border border-borderc cursor-not-allowed'
                                : 'bg-primary hover:bg-primaryhover text-onprimary'
                            }`}
                          >
                            {justSent ? (
                              <>
                                <IconCheck className="w-3 h-3 text-primarytext" />
                                <span>Enviado</span>
                              </>
                            ) : (
                              <>
                                <IconSend className="w-3 h-3" />
                                <span>{alreadyListened ? 'Escuchado' : 'Enviar'}</span>
                              </>
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>,
          document.body
        )}

      {selectedAlbum && (
        <AlbumDetail
          album={selectedAlbum}
          onClose={() => setSelectedAlbum(null)}
          friends={friendsList}
          friendContext={
            selectedIsFavorite
              ? null
              : {
                  name: friend?.display_name || 'tu amigo',
                  status: selectedAlbum.status,
                  rating: friendPrivacy.show_ratings === false ? null : selectedAlbum.rating,
                  note: friendPrivacy.show_ratings === false ? null : selectedAlbum.note,
                }
          }
          onAction={async (action) => {
            const cached = await api.addAlbum({
              external_id: selectedAlbum.external_id || selectedAlbum.id?.toString(),
              source: selectedAlbum.source || 'musicbrainz',
              title: selectedAlbum.title,
              artist: selectedAlbum.artist,
              year: selectedAlbum.year,
              cover_url: selectedAlbum.cover_url,
              popularity: selectedAlbum.popularity ?? null,
            });
            if (action.type === 'recommend') {
              await api.recommendAlbum({ album_id: cached.id, friend_id: action.friend_id });
            } else {
              await api.addUserAlbum({
                album_id: cached.id,
                status: action.status,
                rating: action.rating,
                note: action.note,
                tracks: action.tracks,
              });
            }
          }}
        />
      )}
    </div>
  );
}
