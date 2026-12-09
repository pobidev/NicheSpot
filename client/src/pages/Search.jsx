import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import * as api from '../api';
import AlbumCard, { AlbumCover } from '../components/AlbumCard';
import AlbumDetail from '../components/AlbumDetail';
import UserAvatar from '../components/UserAvatar';
import { formatStars } from '../components/StarRating';
import {
  IconSearch,
  IconMusic,
  IconClose,
  IconDisc,
  IconCheck,
  IconArrowLeft,
  IconArrowRight,
  IconRefresh,
  IconSpinner,
} from '../components/Icons';

const SEARCH_LIMIT = 18;
const SKELETON_CARDS = Array.from({ length: 6 }, (_, i) => i);
const SKELETON_FEED = Array.from({ length: 4 }, (_, i) => i);

const SEARCH_TABS = [
  { id: 'artist', label: 'Por Artista', placeholder: 'Buscar artista...' },
  { id: 'album', label: 'Por Álbum', placeholder: 'Buscar álbum...' },
  { id: 'song', label: 'Por Canción', placeholder: 'Buscar canción...' },
];

function normalizeKey(artist, title) {
  return `${String(artist || '').trim().toLowerCase()}:::${String(title || '').trim().toLowerCase()}`;
}

const DISCOVER_CATEGORIES = [
  { id: 'all', label: 'Todos' },
  { id: 'similar', label: 'Similares' },
  { id: 'same_artist', label: 'Tus artistas' },
  { id: 'friend', label: 'Amigos' },
  { id: 'hidden_gem', label: 'Joyas ocultas' },
];

const DISMISSED_STORAGE_KEY = 'nichospot_dismissed_discover';

function readDismissedKeys() {
  try {
    const raw = sessionStorage.getItem(DISMISSED_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

export default function Search() {
  const [searchType, setSearchType] = useState('artist');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalResults, setTotalResults] = useState(0);
  const [results, setResults] = useState([]);
  const cachedFeed = api.peekCache('/api/albums/feed');
  const [feed, setFeed] = useState(() => (Array.isArray(cachedFeed) ? cachedFeed : []));
  const [feedLoading, setFeedLoading] = useState(() => cachedFeed === undefined);
  const cachedDiscover = api.peekCache('/api/albums/discover');
  const [discover, setDiscover] = useState(() =>
    Array.isArray(cachedDiscover?.results) ? cachedDiscover.results : []
  );
  const [discoverBasedOn, setDiscoverBasedOn] = useState(() => cachedDiscover?.based_on_count ?? null);
  const [discoverLoading, setDiscoverLoading] = useState(() => cachedDiscover === undefined);
  const [discoverRefreshing, setDiscoverRefreshing] = useState(false);
  const [discoverCategory, setDiscoverCategory] = useState('all');
  const [discoverVisibleCount, setDiscoverVisibleCount] = useState(12);
  const [dismissedKeys, setDismissedKeys] = useState(() => readDismissedKeys());
  const [userAlbums, setUserAlbums] = useState(() => {
    const cached = api.peekCache('/api/albums/user-albums');
    return Array.isArray(cached) ? cached : [];
  });
  const [selectedAlbum, setSelectedAlbum] = useState(null);
  const [selectedInitialMode, setSelectedInitialMode] = useState(null);
  const [friends, setFriends] = useState(() => {
    const cached = api.peekCache('/api/friends');
    return Array.isArray(cached) ? cached : [];
  });
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState(null);

  const hadCachedFeedRef = useRef(cachedFeed !== undefined);
  const requestSeqRef = useRef(0);
  const activeTabIndex = Math.max(0, SEARCH_TABS.findIndex((t) => t.id === searchType));
  const activeTabMeta = SEARCH_TABS[activeTabIndex];

  const refreshLibrary = useCallback(() => {
    api.getUserAlbums().then((data) => setUserAlbums(Array.isArray(data) ? data : [])).catch(() => {});
  }, []);

  useEffect(() => {
    refreshLibrary();
    api.getFriends().then(setFriends).catch(() => setFriends([]));
  }, [refreshLibrary]);

  useEffect(() => {
    if (query.trim()) return;
    let active = true;
    if (api.peekCache('/api/albums/feed') === undefined) {
      setFeedLoading(true);
    }
    api
      .getFeed()
      .then((data) => {
        if (active) setFeed(Array.isArray(data) ? data : []);
      })
      .catch(() => {
        if (active) setFeed([]);
      })
      .finally(() => {
        if (active) setFeedLoading(false);
      });

    return () => {
      active = false;
    };
  }, [query]);

  const loadDiscover = useCallback((refresh = false) => {
    if (refresh) {
      setDiscoverRefreshing(true);
    } else if (api.peekCache('/api/albums/discover') === undefined) {
      setDiscoverLoading(true);
    }

    api
      .getDiscoverAlbums({ refresh })
      .then((data) => {
        setDiscover(Array.isArray(data?.results) ? data.results : []);
        setDiscoverBasedOn(data?.based_on_count ?? 0);
        if (refresh) {
          setDiscoverVisibleCount(12);
        }
      })
      .catch(() => {
        if (!refresh) setDiscover([]);
      })
      .finally(() => {
        setDiscoverLoading(false);
        setDiscoverRefreshing(false);
      });
  }, []);

  useEffect(() => {
    if (query.trim()) return;
    loadDiscover(false);
  }, [query, loadDiscover]);

  // Mapa rápido para detectar si un álbum del buscador o feed ya está en la biblioteca del usuario
  const userAlbumLookup = useMemo(() => {
    const byAlbumId = new Map();
    const byExtId = new Map();
    const byArtistTitle = new Map();

    for (const ua of userAlbums) {
      if (ua.album_id != null) byAlbumId.set(Number(ua.album_id), ua);
      if (ua.external_id) byExtId.set(`${ua.source || 'musicbrainz'}:${ua.external_id}`, ua);
      const norm = normalizeKey(ua.artist, ua.title);
      if (norm !== ':::') byArtistTitle.set(norm, ua);
    }

    return { byAlbumId, byExtId, byArtistTitle };
  }, [userAlbums]);

  const findExistingUserAlbum = useCallback(
    (album) => {
      if (!album) return null;
      if (album.album_id != null && userAlbumLookup.byAlbumId.has(Number(album.album_id))) {
        return userAlbumLookup.byAlbumId.get(Number(album.album_id));
      }
      if (album.external_id) {
        const extKey = `${album.source || 'musicbrainz'}:${album.external_id}`;
        if (userAlbumLookup.byExtId.has(extKey)) {
          return userAlbumLookup.byExtId.get(extKey);
        }
      }
      const norm = normalizeKey(album.artist, album.title);
      return userAlbumLookup.byArtistTitle.get(norm) || null;
    },
    [userAlbumLookup]
  );

  const executeSearch = useCallback(async (q, type, targetPage) => {
    const clean = q.trim();
    const currentSeq = ++requestSeqRef.current;

    if (!clean) {
      setResults([]);
      setTotalPages(1);
      setTotalResults(0);
      setSearchError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setSearchError(null);

    try {
      const data = await api.searchAlbums(clean, {
        type,
        page: targetPage,
        limit: SEARCH_LIMIT,
      });

      if (currentSeq !== requestSeqRef.current) return;

      if (Array.isArray(data)) {
        setResults(data);
        setTotalPages(1);
        setTotalResults(data.length);
      } else {
        setResults(data?.results || []);
        setPage(data?.page || targetPage);
        setTotalPages(data?.total_pages || 1);
        setTotalResults(data?.total ?? (data?.results?.length || 0));
      }
    } catch (err) {
      if (currentSeq !== requestSeqRef.current) return;
      console.error('Error buscando música:', err);
      setSearchError('No se pudo completar la búsqueda. Inténtalo de nuevo.');
      setResults([]);
    } finally {
      if (currentSeq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (query.trim()) {
        executeSearch(query, searchType, 1);
      } else {
        requestSeqRef.current += 1;
        setResults([]);
        setTotalPages(1);
        setTotalResults(0);
        setSearchError(null);
      }
    }, 320);

    return () => clearTimeout(timer);
  }, [query, searchType, executeSearch]);

  const handleTypeChange = (newType) => {
    if (newType === searchType) return;
    setSearchType(newType);
    setPage(1);
    setSearchError(null);
  };

  const handlePageChange = (newPage) => {
    if (newPage < 1 || newPage > totalPages || newPage === page || !query.trim()) return;
    setPage(newPage);
    executeSearch(query, searchType, newPage);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleAlbumAction = async (action) => {
    if (!selectedAlbum) return;
    const existingUa = findExistingUserAlbum(selectedAlbum);

    if (action.type === 'recommend') {
      const targetAlbumId =
        existingUa?.album_id ||
        (
          await api.addAlbum({
            external_id: selectedAlbum.external_id || selectedAlbum.id?.toString(),
            source: selectedAlbum.source || 'musicbrainz',
            title: selectedAlbum.title,
            artist: selectedAlbum.artist,
            year: selectedAlbum.year,
            cover_url: selectedAlbum.cover_url,
            popularity: selectedAlbum.popularity ?? null,
          })
        ).id;

      await api.recommendAlbum({ album_id: targetAlbumId, friend_id: action.friend_id });
      return;
    }

    if (existingUa?.user_album_id || existingUa?.id) {
      const uaId = existingUa.user_album_id || existingUa.id;
      await api.updateUserAlbum(uaId, {
        status: action.status,
        rating: action.rating,
        note: action.note,
        tracks: action.tracks,
      });
    } else {
      const cached = await api.addAlbum({
        external_id: selectedAlbum.external_id || selectedAlbum.id?.toString(),
        source: selectedAlbum.source || 'musicbrainz',
        title: selectedAlbum.title,
        artist: selectedAlbum.artist,
        year: selectedAlbum.year,
        cover_url: selectedAlbum.cover_url,
        popularity: selectedAlbum.popularity ?? null,
      });

      await api.addUserAlbum({
        album_id: cached.id,
        status: action.status,
        rating: action.rating,
        note: action.note,
        tracks: action.tracks,
      });
    }

    refreshLibrary();
  };

  const handleDeleteUserAlbum = async (targetUserAlbum) => {
    const uaId = targetUserAlbum?.user_album_id || targetUserAlbum?.id;
    if (!uaId) return;
    await api.deleteUserAlbum(uaId);
    refreshLibrary();
  };

  const handleQuickToListen = async (album) => {
    try {
      const existingUa = findExistingUserAlbum(album);
      if (existingUa?.status) return;
      const cached = await api.addAlbum({
        external_id: album.external_id || album.id?.toString(),
        source: album.source || 'musicbrainz',
        title: album.title,
        artist: album.artist,
        year: album.year,
        cover_url: album.cover_url,
        popularity: album.popularity ?? null,
      });
      await api.addUserAlbum({
        album_id: cached.id,
        status: 'to_listen',
        rating: null,
        note: '',
      });
      refreshLibrary();
    } catch {
      // Fallback: open detail modal if quick action fails
      setSelectedInitialMode(null);
      setSelectedAlbum(album);
    }
  };

  const handleQuickRate = (album) => {
    setSelectedInitialMode('listened');
    setSelectedAlbum(album);
  };

  const handleDismissDiscover = (item) => {
    const k = normalizeKey(item.artist, item.title);
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      next.add(k);
      try {
        sessionStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(Array.from(next).slice(-100)));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  };

  const availableDiscover = useMemo(() => {
    return discover.filter((item) => !dismissedKeys.has(normalizeKey(item.artist, item.title)));
  }, [discover, dismissedKeys]);

  const discoverCategoryCounts = useMemo(() => {
    const counts = { all: availableDiscover.length, similar: 0, same_artist: 0, friend: 0, hidden_gem: 0 };
    for (const item of availableDiscover) {
      const cat = item.category || 'similar';
      if (counts[cat] !== undefined) counts[cat] += 1;
      else counts.similar += 1;
    }
    return counts;
  }, [availableDiscover]);

  const filteredDiscover = useMemo(() => {
    if (discoverCategory === 'all') return availableDiscover;
    return availableDiscover.filter((item) => (item.category || 'similar') === discoverCategory);
  }, [availableDiscover, discoverCategory]);

  const visibleDiscover = filteredDiscover.slice(0, discoverVisibleCount);

  const selectedUserAlbum = selectedAlbum ? findExistingUserAlbum(selectedAlbum) : null;

  return (
    <div className="p-4 space-y-4">
      {/* Selector de 3 modos con indicador deslizante */}
      <div className="relative p-1 bg-inputbg rounded-xl border border-borderc grid grid-cols-3">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-1 bottom-1 left-1 w-[calc((100%-0.5rem)/3)] rounded-lg bg-primary shadow-sm transition-transform duration-200 ease-out"
          style={{ transform: `translateX(${activeTabIndex * 100}%)` }}
        />
        {SEARCH_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => handleTypeChange(tab.id)}
            className={`relative z-10 py-2 px-2 rounded-lg text-xs transition-colors duration-200 flex items-center justify-center active:scale-[0.98] ${
              searchType === tab.id
                ? 'text-onprimary font-bold'
                : 'text-muted hover:text-main font-semibold'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Buscador */}
      <div className="relative">
        <input
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(1);
          }}
          placeholder={activeTabMeta.placeholder}
          className="w-full bg-inputbg border border-borderc rounded-xl py-2.5 pl-10 pr-9 text-xs text-main placeholder-muted focus:outline-none focus:border-primary transition-colors shadow-sm"
        />
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none">
          <IconSearch className="w-4 h-4" />
        </span>
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setPage(1);
              setResults([]);
            }}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted hover:text-main p-1 rounded-md"
            aria-label="Limpiar búsqueda"
          >
            <IconClose className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {loading && (
        <div className="space-y-3" role="status" aria-live="polite" aria-label="Buscando">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {SKELETON_CARDS.map((i) => (
              <div
                key={i}
                className="bg-card border border-borderc/60 rounded-xl overflow-hidden shadow-sm"
              >
                <div className="relative aspect-square w-full bg-inputbg overflow-hidden cover-shimmer" />
                <div className="p-3 space-y-2">
                  <div className="h-3 w-3/4 rounded bg-inputbg" />
                  <div className="h-2.5 w-1/2 rounded bg-inputbg" />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {searchError && !loading && (
        <div className="p-3 rounded-xl bg-statuserror/10 border border-statuserror/30 text-statuserror text-xs text-center font-medium animate-fade-up">
          {searchError}
        </div>
      )}

      {!loading && (
        <>
          {query.trim() ? (
            results.length > 0 ? (
              <div key={`${searchType}-${page}`} className="space-y-3 animate-fade-up">
                {/* Resumen + Paginación superior */}
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <p className="text-xs font-medium text-muted">
                    {totalResults > 0 ? (
                      <>
                        {totalResults} {totalResults === 1 ? 'resultado' : 'resultados'}
                        {totalPages > 1 && ` · Pág. ${page}/${totalPages}`}
                      </>
                    ) : (
                      `${results.length} resultados`
                    )}
                  </p>

                  {totalPages > 1 && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={page <= 1}
                        onClick={() => handlePageChange(page - 1)}
                        className="px-2.5 py-1 rounded-lg bg-card border border-borderc disabled:opacity-40 text-main text-xs font-semibold flex items-center gap-1 active:scale-95 transition-transform"
                      >
                        <IconArrowLeft className="w-3 h-3" />
                        <span>Ant.</span>
                      </button>
                      <button
                        type="button"
                        disabled={page >= totalPages}
                        onClick={() => handlePageChange(page + 1)}
                        className="px-2.5 py-1 rounded-lg bg-card border border-borderc disabled:opacity-40 text-main text-xs font-semibold flex items-center gap-1 active:scale-95 transition-transform"
                      >
                        <span>Sig.</span>
                        <IconArrowRight className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </div>

                {/* Cuadrícula */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {results.map((album, i) => {
                    const matchedUa = findExistingUserAlbum(album);
                    return (
                      <div
                        key={`${album.external_id || i}-${page}-${i}`}
                        className="relative animate-stagger-item"
                        style={{ '--stagger-i': Math.min(i, 10) }}
                      >
                        <AlbumCard
                          album={matchedUa ? { ...album, rating: matchedUa.rating } : album}
                          onClick={() => {
                            setSelectedInitialMode(null);
                            setSelectedAlbum(album);
                          }}
                          quickActions={{
                            status: matchedUa?.status,
                            onToListen: handleQuickToListen,
                            onRate: handleQuickRate,
                          }}
                        />
                        {matchedUa?.status && (
                          <span
                            className={`absolute top-2 right-2 px-1.5 py-0.5 rounded-md text-[10px] font-bold shadow-sm pointer-events-none ${
                              matchedUa.status === 'listened'
                                ? 'bg-primary text-onprimary'
                                : 'bg-slate-950/90 text-white'
                            }`}
                          >
                            {matchedUa.status === 'listened' ? 'Escuchado' : 'Pendiente'}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Paginación inferior */}
                {totalPages > 1 && (
                  <div className="flex items-center justify-between text-xs pt-2 px-0.5">
                    <button
                      type="button"
                      disabled={page <= 1}
                      onClick={() => handlePageChange(page - 1)}
                      className="px-3.5 py-1.5 rounded-xl bg-card border border-borderc disabled:opacity-40 text-main font-semibold shadow-sm flex items-center gap-1 active:scale-95 transition-transform"
                    >
                      <IconArrowLeft className="w-3.5 h-3.5" />
                      <span>Anterior</span>
                    </button>
                    <span className="text-muted">
                      Página <strong className="text-main">{page}</strong> de {totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={page >= totalPages}
                      onClick={() => handlePageChange(page + 1)}
                      className="px-3.5 py-1.5 rounded-xl bg-card border border-borderc disabled:opacity-40 text-main font-semibold shadow-sm flex items-center gap-1 active:scale-95 transition-transform"
                    >
                      <span>Siguiente</span>
                      <IconArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            ) : (
              !searchError && (
                <div className="text-center py-12 flex flex-col items-center justify-center animate-fade-up">
                  <div className="w-12 h-12 rounded-2xl bg-inputbg border border-borderc flex items-center justify-center text-muted mb-3">
                    <IconSearch className="w-6 h-6" />
                  </div>
                  <p className="text-sm font-semibold text-main">No se encontraron resultados</p>
                </div>
              )
            )
          ) : (
            <div className="space-y-5">
              {/* Recomendados para ti */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <div>
                    <h3 className="text-xs font-bold text-main uppercase tracking-wider">
                      Recomendados para ti
                    </h3>
                    {discoverBasedOn > 0 && (
                      <p className="text-[11px] text-muted">
                        Basado en {discoverBasedOn}{' '}
                        {discoverBasedOn === 1 ? 'álbum escuchado' : 'álbumes escuchados'}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => loadDiscover(true)}
                    disabled={discoverLoading || discoverRefreshing}
                    className="px-2.5 py-1 rounded-lg bg-card hover:bg-cardhover border border-borderc text-[11px] font-semibold text-main flex items-center gap-1 disabled:opacity-50 active:scale-95 transition-all"
                  >
                    {discoverRefreshing ? (
                      <IconSpinner className="w-3 h-3" />
                    ) : (
                      <IconRefresh className="w-3 h-3" />
                    )}
                    <span>Actualizar</span>
                  </button>
                </div>

                {discoverLoading ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {[0, 1, 2, 3, 4, 5].map((i) => (
                      <div
                        key={i}
                        className="bg-card border border-borderc/60 rounded-xl overflow-hidden shadow-sm"
                      >
                        <div className="aspect-square w-full skeleton-shimmer" />
                        <div className="p-2.5 space-y-1.5">
                          <div className="h-3 w-4/5 rounded skeleton-shimmer" />
                          <div className="h-2.5 w-1/2 rounded skeleton-shimmer" />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : availableDiscover.length > 0 ? (
                  <div className="space-y-3">
                    {/* Chips de categoría instantáneos sin recargar */}
                    <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar">
                      {DISCOVER_CATEGORIES.filter(
                        (c) => c.id === 'all' || discoverCategoryCounts[c.id] > 0
                      ).map((cat) => {
                        const active = discoverCategory === cat.id;
                        const count = discoverCategoryCounts[cat.id] || 0;
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => {
                              setDiscoverCategory(cat.id);
                              setDiscoverVisibleCount(12);
                            }}
                            className={`px-2.5 py-1 rounded-full text-[11px] font-semibold flex items-center gap-1 flex-shrink-0 border transition-all active:scale-95 ${
                              active
                                ? 'bg-primary text-onprimary border-primary shadow-xs'
                                : 'bg-card hover:bg-cardhover text-muted hover:text-main border-borderc'
                            }`}
                          >
                            <span>{cat.label}</span>
                            <span
                              className={`text-[10px] tabular-nums ${
                                active ? 'opacity-85' : 'text-muted/80'
                              }`}
                            >
                              {count}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {visibleDiscover.length > 0 ? (
                      <>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                          {visibleDiscover.map((item, i) => {
                            const matchedUa = findExistingUserAlbum(item);
                            return (
                              <div
                                key={`${item.external_id || item.title}-${i}`}
                                style={{ '--stagger-i': Math.min(i, 10) }}
                                className="relative animate-stagger-item group/rec flex flex-col"
                              >
                                <AlbumCard
                                  album={matchedUa ? { ...item, rating: matchedUa.rating } : item}
                                  onClick={() => {
                                    setSelectedInitialMode(null);
                                    setSelectedAlbum(item);
                                  }}
                                  quickActions={{
                                    status: matchedUa?.status,
                                    onToListen: handleQuickToListen,
                                    onRate: handleQuickRate,
                                  }}
                                />
                                {/* Botón descartar recomendación instantáneamente */}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDismissDiscover(item);
                                  }}
                                  title="Descartar recomendación"
                                  aria-label="Descartar recomendación"
                                  className="absolute top-1.5 right-1.5 z-10 w-6 h-6 rounded-full bg-black/70 hover:bg-black/90 text-white/80 hover:text-white backdrop-blur-md border border-white/15 flex items-center justify-center opacity-85 sm:opacity-0 sm:group-hover/rec:opacity-100 transition-opacity active:scale-90"
                                >
                                  <IconClose className="w-3 h-3" />
                                </button>
                                {item.reason && (
                                  <p className="mt-1 px-1.5 py-0.5 text-[10px] font-medium text-primarytext bg-primarysubtle/70 border border-primary/20 rounded-md truncate">
                                    {item.reason}
                                  </p>
                                )}
                              </div>
                            );
                          })}
                        </div>

                        {filteredDiscover.length > discoverVisibleCount && (
                          <button
                            type="button"
                            onClick={() => setDiscoverVisibleCount((c) => c + 12)}
                            className="w-full py-2 rounded-xl bg-card hover:bg-cardhover border border-borderc text-xs font-semibold text-main transition-colors active:scale-[0.99]"
                          >
                            Ver más ({filteredDiscover.length - discoverVisibleCount} más disponibles)
                          </button>
                        )}
                      </>
                    ) : (
                      <div className="p-3.5 rounded-xl bg-card border border-borderc text-xs text-muted text-center">
                        No quedan discos en esta categoría. Prueba otro filtro o pulsa Actualizar.
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="p-3.5 rounded-xl bg-card border border-borderc text-xs text-muted text-center">
                    Escucha y valora algunos álbumes para recibir recomendaciones personalizadas.
                  </div>
                )}
              </div>

              {/* Actividad reciente de amigos */}
              <div className="space-y-3">
                <h3 className="text-xs font-bold text-main uppercase tracking-wider px-0.5">
                  Actividad reciente de amigos
                </h3>
              {feedLoading ? (
                <div className="space-y-2" role="status" aria-label="Cargando actividad reciente">
                  {SKELETON_FEED.map((i) => (
                    <div
                      key={i}
                      className="bg-card border border-borderc/60 rounded-xl p-3 flex items-center gap-3 shadow-sm"
                    >
                      <div className="relative w-12 h-12 rounded-lg bg-inputbg flex-shrink-0 overflow-hidden cover-shimmer" />
                      <div className="flex-1 space-y-2">
                        <div className="h-3.5 w-2/3 rounded bg-inputbg" />
                        <div className="h-2.5 w-1/3 rounded bg-inputbg" />
                        <div className="h-2.5 w-1/2 rounded bg-inputbg" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : feed.length > 0 ? (
                <div className="space-y-2">
                  {feed.map((item, i) => (
                    <div
                      key={item.user_album_id || i}
                      onClick={() => setSelectedAlbum(item)}
                      style={hadCachedFeedRef.current ? undefined : { '--stagger-i': Math.min(i, 10) }}
                      className={`group ${hadCachedFeedRef.current ? '' : 'animate-stagger-item'} bg-card hover:bg-cardhover border border-borderc hover:border-primary/70 rounded-xl p-3 flex items-center gap-3 cursor-pointer transition-all duration-200 ease-out shadow-sm hover:shadow-md active:scale-[0.98]`}
                    >
                      <AlbumCover
                        src={item.cover_url}
                        alt={item.title}
                        className="w-12 h-12 rounded-lg flex-shrink-0"
                        imgClassName="group-hover:scale-105"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-main truncate leading-tight group-hover:text-primarytext transition-colors">
                          {item.title}
                        </p>
                        <p className="text-xs text-muted truncate mt-0.5">{item.artist}</p>
                        <div className="text-[11px] text-primarytext font-medium mt-1 flex items-center gap-1.5 min-w-0">
                          <UserAvatar
                            src={item.avatar_url}
                            name={item.display_name}
                            username={item.username}
                            className="w-4 h-4 text-[9px]"
                          />
                          <span className="truncate">{item.display_name}</span>
                          <span className="text-muted">·</span>
                          {item.status === 'listened' ? (
                            <span className="flex items-center gap-1 flex-shrink-0">
                              <IconCheck className="w-3 h-3 inline" />
                              <span>Escuchado</span>
                              {item.rating != null && (
                                <span className="text-primarytext font-bold">({formatStars(item.rating)}★)</span>
                              )}
                            </span>
                          ) : (
                            <span className="flex items-center gap-1 flex-shrink-0">
                              <IconDisc className="w-3 h-3 inline" />
                              <span>Por escuchar</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-center py-12 bg-card border border-borderc rounded-2xl p-6 flex flex-col items-center animate-fade-up">
                  <div className="w-12 h-12 rounded-2xl bg-inputbg border border-borderc flex items-center justify-center text-muted mb-3">
                    <IconDisc className="w-6 h-6" />
                  </div>
                  <p className="text-sm font-semibold text-main">Sin actividad reciente</p>
                </div>
              )}
              </div>
            </div>
          )}
        </>
      )}

      {selectedAlbum && (
        <AlbumDetail
          album={selectedAlbum}
          onClose={() => {
            setSelectedAlbum(null);
            setSelectedInitialMode(null);
          }}
          friends={friends}
          onAction={handleAlbumAction}
          onDelete={selectedUserAlbum ? handleDeleteUserAlbum : undefined}
          userAlbum={selectedUserAlbum}
          initialMode={selectedInitialMode}
        />
      )}
    </div>
  );
}
