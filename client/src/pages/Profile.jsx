import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import * as api from '../api';
import { getPushState, subscribeToPush, unsubscribeFromPush } from '../push';
import AlbumCard, { AlbumCover } from '../components/AlbumCard';
import AlbumDetail from '../components/AlbumDetail';
import UserAvatar from '../components/UserAvatar';
import { formatStars, formatAvgStars } from '../components/StarRating';
import {
  IconLogout,
  IconEdit,
  IconPalette,
  IconRadio,
  IconRefresh,
  IconDisc,
  IconStar,
  IconCheck,
  IconSpinner,
  IconArrowLeft,
  IconArrowRight,
  IconSearch,
  IconClose,
  IconMusic,
  IconHeart,
  IconBell,
} from '../components/Icons';

const PAGE_SIZE = 24;
const MAX_FAVORITE_ALBUMS = 10;

function useCountUp(target, durationMs = 450) {
  const [val, setVal] = useState(0);
  useEffect(() => {
    const end = Number(target) || 0;
    if (end <= 0) {
      setVal(0);
      return;
    }
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (reduced) {
      setVal(end);
      return;
    }
    let rafId;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      setVal(Math.round(end * eased));
      if (t < 1) rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [target, durationMs]);
  return val;
}

function compressAvatarFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxSide = 256;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);

        const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        resolve(dataUrl);
      };
      img.onerror = () => reject(new Error('No se pudo procesar la imagen seleccionada'));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error('No se pudo leer el archivo'));
    reader.readAsDataURL(file);
  });
}

export default function Profile() {
  const navigate = useNavigate();
  const { user, logout, updateUser } = useAuth();
  const { theme, setTheme, themes } = useTheme();

  const cachedProfile = api.peekCache('/api/profile');
  const cachedAlbums = api.peekCache('/api/albums/user-albums');
  const cachedFriends = api.peekCache('/api/friends');
  const hasCachedProfileData = cachedProfile !== undefined && cachedAlbums !== undefined;

  const [profile, setProfile] = useState(() => cachedProfile || null);
  const [tab, setTab] = useState('listened'); // 'listened' | 'to_listen'
  const [sortBy, setSortBy] = useState('popularity_desc');
  const [ratingFilter, setRatingFilter] = useState(null); // null | 1..10
  const [filterQuery, setFilterQuery] = useState('');
  const [page, setPage] = useState(1);
  const [albums, setAlbums] = useState(() => (Array.isArray(cachedAlbums) ? cachedAlbums : []));
  const [friends, setFriends] = useState(() => (Array.isArray(cachedFriends) ? cachedFriends : []));
  const [loading, setLoading] = useState(() => !hasCachedProfileData);

  // Edición de nombre visible
  const [editing, setEditing] = useState(false);
  const [displayNameInput, setDisplayNameInput] = useState(() => cachedProfile?.display_name || '');
  const [savingName, setSavingName] = useState(false);

  // Edición de foto de perfil
  const [avatarModalOpen, setAvatarModalOpen] = useState(false);
  const [avatarDraft, setAvatarDraft] = useState('');
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  const avatarFileInputRef = useRef(null);

  // Sincronización
  const [syncing, setSyncing] = useState(false);
  const [syncJob, setSyncJob] = useState(null);
  const [syncMessage, setSyncMessage] = useState(null);

  // Top 10 álbumes favoritos
  const [favoriteIds, setFavoriteIds] = useState(() =>
    Array.isArray(cachedProfile?.favorite_albums)
      ? cachedProfile.favorite_albums
          .map((item) => Number(item.id || item.album_id))
          .filter(Boolean)
          .slice(0, MAX_FAVORITE_ALBUMS)
      : []
  );
  const [favModalOpen, setFavModalOpen] = useState(false);
  const [favSearchQuery, setFavSearchQuery] = useState('');
  const [draftFavIds, setDraftFavIds] = useState([]);
  const [savingFavorites, setSavingFavorites] = useState(false);

  // Modales
  const [themeModalOpen, setThemeModalOpen] = useState(false);
  const [privacyModalOpen, setPrivacyModalOpen] = useState(false);
  const [privacyDraft, setPrivacyDraft] = useState(() => ({
    show_favorites: cachedProfile?.privacy_settings?.show_favorites ?? true,
    show_stats: cachedProfile?.privacy_settings?.show_stats ?? true,
    show_histogram: cachedProfile?.privacy_settings?.show_histogram ?? true,
    show_ratings: cachedProfile?.privacy_settings?.show_ratings ?? true,
    show_to_listen: cachedProfile?.privacy_settings?.show_to_listen ?? true,
    show_recent_activity: cachedProfile?.privacy_settings?.show_recent_activity ?? true,
  }));
  const [savingPrivacy, setSavingPrivacy] = useState(false);
  const [selectedAlbum, setSelectedAlbum] = useState(null);

  // Notificaciones Push
  const [pushState, setPushState] = useState('loading'); // 'loading' | 'unsupported' | 'denied' | 'subscribed' | 'unsubscribed'
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState(null);

  useEffect(() => {
    let active = true;
    getPushState().then((state) => {
      if (active) setPushState(state);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleTogglePush = async () => {
    setPushBusy(true);
    setPushMessage(null);
    try {
      if (pushState === 'subscribed') {
        await unsubscribeFromPush();
        setPushState('unsubscribed');
        setPushMessage({ type: 'success', text: 'Notificaciones desactivadas en este dispositivo.' });
      } else {
        await subscribeToPush();
        setPushState('subscribed');
        setPushMessage({ type: 'success', text: 'Notificaciones activadas en este dispositivo.' });
      }
    } catch (err) {
      const next = await getPushState();
      setPushState(next);
      setPushMessage({ type: 'error', text: err.message || 'No se pudieron configurar las notificaciones.' });
    } finally {
      setPushBusy(false);
    }
  };

  const handleTestPush = async () => {
    setPushBusy(true);
    setPushMessage(null);
    try {
      const res = await api.sendTestPush();
      if (res.sent > 0) {
        setPushMessage({ type: 'success', text: 'Notificación de prueba enviada.' });
      } else if (res.errors?.length > 0) {
        const first = res.errors[0];
        const code = first.statusCode ? ` (${first.statusCode})` : '';
        setPushMessage({
          type: 'error',
          text: `El servicio Push rechazó el envío${code}: ${first.message}`,
        });
      } else {
        setPushMessage({ type: 'error', text: 'No hay dispositivos activos registrados.' });
      }
    } catch (err) {
      setPushMessage({ type: 'error', text: err.message || 'Error al enviar la prueba.' });
    } finally {
      setPushBusy(false);
    }
  };

  const loadData = useCallback((silent = false) => {
    if (!silent) setLoading(true);
    Promise.all([
      api.getProfile().catch(() => null),
      api.getUserAlbums().catch(() => []),
      api.getFriends().catch(() => []),
    ]).then(([p, a, f]) => {
      setProfile(p);
      setAlbums(a || []);
      setFriends(f || []);
      if (p) {
        setDisplayNameInput(p.display_name || '');
        const initialFavIds = Array.isArray(p.favorite_albums)
          ? p.favorite_albums
              .map((item) => Number(item.id || item.album_id))
              .filter(Boolean)
              .slice(0, MAX_FAVORITE_ALBUMS)
          : [];
        setFavoriteIds(initialFavIds);
      }
      if (!silent) setLoading(false);
    });
  }, []);

  useEffect(() => {
    loadData(hasCachedProfileData);
  }, [loadData, hasCachedProfileData]);

  // Consultar estado de sincronización en segundo plano si está activo
  useEffect(() => {
    let timer = null;
    const pollSyncStatus = async () => {
      try {
        const job = await api.getSyncStatus();
        if (!job || job.status === 'idle') return;

        setSyncJob(job);
        if (job.status === 'running') {
          setSyncing(true);
          timer = setTimeout(pollSyncStatus, 1800);
        } else if (job.status === 'completed') {
          setSyncing(false);
          setSyncMessage({
            type: 'success',
            text: job.message || 'Sincronización con Last.fm completada',
          });
          loadData(true);
        } else if (job.status === 'error') {
          setSyncing(false);
          setSyncMessage({
            type: 'error',
            text: job.error || 'Error al sincronizar con Last.fm',
          });
        }
      } catch {
        // Ignorar errores puntuales de polling
      }
    };

    pollSyncStatus();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [loadData]);

  // Cerrar modales con Escape
  useEffect(() => {
    if (!themeModalOpen && !favModalOpen && !avatarModalOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setThemeModalOpen(false);
        setFavModalOpen(false);
        setAvatarModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [themeModalOpen, favModalOpen, avatarModalOpen]);

  const listened = useMemo(() => albums.filter((a) => a.status === 'listened'), [albums]);
  const toListen = useMemo(() => albums.filter((a) => a.status === 'to_listen'), [albums]);

  // Estadísticas: Colección total, Artistas únicos, Nota media (★), Histograma, Top Artistas y Décadas
  const stats = useMemo(() => {
    let ratingSum = 0;
    let ratedCount = 0;
    const artistSet = new Set();
    const histogram = Array(10).fill(0); // index 0 = 0.5★ (1), index 9 = 5★ (10)
    const artistCounts = new Map();
    const decadeCounts = new Map();

    for (const a of albums) {
      const hasRating = a.rating != null && Number(a.rating) >= 1 && Number(a.rating) <= 10;
      if (hasRating) {
        const r = Number(a.rating);
        ratingSum += r;
        ratedCount += 1;
        if (a.status === 'listened') {
          histogram[r - 1] += 1;
        }
      }
      if (a.artist) {
        const norm = a.artist.trim().toLowerCase();
        artistSet.add(norm);
        if (a.status === 'listened' && norm !== 'various artists') {
          const prev = artistCounts.get(norm) || { name: a.artist.trim(), count: 0 };
          prev.count += 1;
          artistCounts.set(norm, prev);
        }
      }
      if (a.status === 'listened' && a.year) {
        const yr = parseInt(String(a.year).slice(0, 4), 10);
        if (yr >= 1950 && yr <= 2030) {
          const dec = Math.floor(yr / 10) * 10;
          decadeCounts.set(dec, (decadeCounts.get(dec) || 0) + 1);
        }
      }
    }

    const topArtists = Array.from(artistCounts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    const decades = Array.from(decadeCounts.entries())
      .map(([decade, count]) => ({ decade, label: `${decade}s`, count }))
      .sort((a, b) => a.decade - b.decade)
      .slice(-6);

    return {
      totalCollection: albums.length,
      uniqueArtists: artistSet.size,
      ratedCount,
      avgRating: formatAvgStars(ratingSum, ratedCount),
      histogram,
      maxHistogram: Math.max(1, ...histogram),
      topArtists,
      maxArtistCount: Math.max(1, ...(topArtists.map((a) => a.count))),
      decades,
      maxDecadeCount: Math.max(1, ...(decades.map((d) => d.count))),
    };
  }, [albums]);

  const animatedCollection = useCountUp(stats.totalCollection);
  const animatedArtists = useCountUp(stats.uniqueArtists);

  // Resolver Top 10 álbumes favoritos
  const favoriteAlbums = useMemo(() => {
    const byAlbumId = new Map();
    for (const a of listened) {
      const realId = Number(a.album_id || a.id);
      if (realId) byAlbumId.set(realId, a);
    }
    return favoriteIds
      .map((id) => byAlbumId.get(Number(id)))
      .filter(Boolean)
      .slice(0, MAX_FAVORITE_ALBUMS);
  }, [favoriteIds, listened]);

  const filteredFavoriteCandidates = useMemo(() => {
    const q = favSearchQuery.trim().toLowerCase();
    if (!q) return listened;
    return listened.filter(
      (a) => a.title?.toLowerCase().includes(q) || a.artist?.toLowerCase().includes(q)
    );
  }, [listened, favSearchQuery]);

  const displayed = useMemo(() => {
    const base = tab === 'listened' ? listened : toListen;

    const q = filterQuery.trim().toLowerCase();
    const filtered = base.filter((a) => {
      if (tab === 'listened' && ratingFilter != null && Number(a.rating) !== Number(ratingFilter)) {
        return false;
      }
      if (!q) return true;
      const inTitle = a.title?.toLowerCase().includes(q);
      const inArtist = a.artist?.toLowerCase().includes(q);
      const inNote = a.note?.toLowerCase().includes(q);
      const inRecommender = a.recommended_by?.toLowerCase().includes(q);
      const inTracks =
        Array.isArray(a.tracks) &&
        a.tracks.some((t) => t.track_title?.toLowerCase().includes(q));
      return inTitle || inArtist || inNote || inRecommender || inTracks;
    });

    filtered.sort((a, b) => {
      if (sortBy === 'popularity_desc') {
        const pA = a.popularity != null ? Number(a.popularity) : -1;
        const pB = b.popularity != null ? Number(b.popularity) : -1;
        if (pB !== pA) return pB - pA;
      }
      if (sortBy === 'artist_asc') {
        const cmp = (a.artist || '').localeCompare(b.artist || '', undefined, {
          sensitivity: 'base',
        });
        return cmp !== 0
          ? cmp
          : (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' });
      }
      if (sortBy === 'title_asc') {
        return (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' });
      }
      if (sortBy === 'rating_desc') {
        const rA = a.rating ?? -1;
        const rB = b.rating ?? -1;
        if (rB !== rA) return rB - rA;
      }
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });

    return filtered;
  }, [tab, listened, toListen, filterQuery, sortBy, ratingFilter]);

  const totalPages = Math.ceil(displayed.length / PAGE_SIZE) || 1;
  const paginatedAlbums = displayed.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const handleTabChange = (newTab) => {
    setTab(newTab);
    if (newTab !== 'listened') setRatingFilter(null);
    setPage(1);
  };

  const openPrivacyModal = () => {
    const p = profile?.privacy_settings || {};
    setPrivacyDraft({
      show_favorites: p.show_favorites ?? true,
      show_stats: p.show_stats ?? true,
      show_histogram: p.show_histogram ?? true,
      show_ratings: p.show_ratings ?? true,
      show_to_listen: p.show_to_listen ?? true,
      show_recent_activity: p.show_recent_activity ?? true,
    });
    setPrivacyModalOpen(true);
  };

  const handleSavePrivacy = async () => {
    setSavingPrivacy(true);
    try {
      const updated = await api.updateProfile({ privacy_settings: privacyDraft });
      setProfile((prev) => ({
        ...prev,
        privacy_settings: updated.privacy_settings || privacyDraft,
      }));
      setPrivacyModalOpen(false);
    } catch {
      // ignore error
    } finally {
      setSavingPrivacy(false);
    }
  };

  // Handlers de Avatar
  const openAvatarModal = () => {
    setAvatarDraft(profile?.avatar_url || user?.avatar_url || '');
    setAvatarError('');
    setAvatarModalOpen(true);
  };

  const handleAvatarFileSelected = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAvatarError('');
    try {
      const compressedDataUrl = await compressAvatarFile(file);
      setAvatarDraft(compressedDataUrl);
    } catch (err) {
      setAvatarError(err.message || 'No se pudo cargar la imagen');
    }
  };

  const handleSaveAvatar = async (customUrl = avatarDraft) => {
    setSavingAvatar(true);
    setAvatarError('');
    try {
      const trimmed = customUrl ? customUrl.trim() : null;
      const updated = await api.updateProfile({
        display_name: profile?.display_name || user?.display_name,
        lastfm_username: profile?.lastfm_username || '',
        avatar_url: trimmed,
      });
      setProfile((prev) => ({ ...prev, ...updated }));
      updateUser({ ...user, avatar_url: updated?.avatar_url ?? trimmed });
      setAvatarModalOpen(false);
    } catch (err) {
      setAvatarError(err.message || 'Error al guardar la foto de perfil');
    } finally {
      setSavingAvatar(false);
    }
  };

  // Handlers de Favoritos (Álbumes hasta 10)
  const openFavoritesModal = () => {
    setDraftFavIds(
      favoriteAlbums.map((a) => Number(a.album_id || a.id)).slice(0, MAX_FAVORITE_ALBUMS)
    );
    setFavSearchQuery('');
    setFavModalOpen(true);
  };

  const toggleDraftFavorite = (albumId) => {
    const numId = Number(albumId);
    setDraftFavIds((prev) => {
      if (prev.includes(numId)) return prev.filter((id) => id !== numId);
      if (prev.length >= MAX_FAVORITE_ALBUMS) return prev;
      return [...prev, numId];
    });
  };

  const handleSaveFavorites = async () => {
    setSavingFavorites(true);
    try {
      const res = await api.updateFavorites(draftFavIds);
      const savedList = Array.isArray(res?.favorite_albums) ? res.favorite_albums : [];
      const nextIds =
        savedList.length > 0 || draftFavIds.length === 0
          ? savedList
              .map((a) => Number(a.id || a.album_id))
              .filter(Boolean)
              .slice(0, MAX_FAVORITE_ALBUMS)
          : draftFavIds.slice(0, MAX_FAVORITE_ALBUMS);

      setFavoriteIds(nextIds);
      setProfile((prev) => (prev ? { ...prev, favorite_albums: savedList } : prev));
      setFavModalOpen(false);
    } catch (err) {
      console.error('Error guardando favoritos:', err);
    } finally {
      setSavingFavorites(false);
    }
  };

  const handleSaveDisplayName = async () => {
    const cleanName = displayNameInput.trim();
    if (!cleanName) return;
    setSavingName(true);
    try {
      const updated = await api.updateProfile({
        display_name: cleanName,
        lastfm_username: profile?.lastfm_username || '',
      });
      setProfile((prev) => ({ ...prev, ...updated }));
      updateUser({ ...user, display_name: cleanName });
      setEditing(false);
    } catch (err) {
      console.error(err);
    } finally {
      setSavingName(false);
    }
  };

  const handleSync = async () => {
    if (!profile?.lastfm_username) {
      navigate('/profile/sync');
      return;
    }

    setSyncing(true);
    setSyncMessage(null);
    try {
      const res = await api.syncLastfm();
      if (res?.started && res?.job) {
        setSyncJob(res.job);
        const poll = async () => {
          try {
            const job = await api.getSyncStatus();
            setSyncJob(job);
            if (job.status === 'running') {
              setTimeout(poll, 1800);
            } else if (job.status === 'completed') {
              setSyncing(false);
              setSyncMessage({
                type: 'success',
                text: job.message || 'Sincronización completada',
              });
              loadData(true);
            } else if (job.status === 'error') {
              setSyncing(false);
              setSyncMessage({
                type: 'error',
                text: job.error || 'Error al sincronizar',
              });
            }
          } catch {
            setSyncing(false);
          }
        };
        setTimeout(poll, 1500);
      } else {
        setSyncing(false);
      }
    } catch (err) {
      setSyncing(false);
      setSyncMessage({
        type: 'error',
        text: err.message || 'Error al sincronizar',
      });
    }
  };

  const handleAlbumAction = async (action) => {
    if (!selectedAlbum) return;

    if (action.type === 'recommend') {
      const targetAlbumId = selectedAlbum.album_id || selectedAlbum.id;
      await api.recommendAlbum({
        album_id: targetAlbumId,
        friend_id: action.friend_id,
      });
      return;
    }

    const uaId =
      selectedAlbum.user_album_id || (selectedAlbum.user_id ? selectedAlbum.id : null);
    if (uaId) {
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
      });
      await api.addUserAlbum({
        album_id: cached.id,
        status: action.status,
        rating: action.rating,
        note: action.note,
        tracks: action.tracks,
      });
    }
    window.dispatchEvent(new Event('recommendations-updated'));
    loadData(true);
  };

  const handleDeleteUserAlbum = async (targetUserAlbum) => {
    const uaId = targetUserAlbum?.user_album_id || targetUserAlbum?.id;
    if (!uaId) return;
    await api.deleteUserAlbum(uaId);
    loadData(true);
  };

  const activeThemeObj = themes.find((t) => t.id === theme) || themes[0];
  const darkThemes = themes.filter((t) => t.group === 'dark');
  const lightThemes = themes.filter((t) => t.group === 'light');
  const currentAvatar = profile?.avatar_url || user?.avatar_url || null;

  const heroCovers = useMemo(() => {
    const source = favoriteAlbums.length > 0 ? favoriteAlbums : listened;
    return source
      .map((a) => a.cover_url)
      .filter(Boolean)
      .slice(0, 4);
  }, [favoriteAlbums, listened]);

  if (loading) {
    return (
      <div className="p-4 space-y-4">
        <div className="rounded-3xl border border-borderc p-4 space-y-4 bg-card">
          <div className="flex items-center gap-3">
            <div className="w-14 h-14 rounded-full skeleton-shimmer" />
            <div className="space-y-2 flex-1">
              <div className="h-4 w-36 rounded-lg skeleton-shimmer" />
              <div className="h-3 w-24 rounded-lg skeleton-shimmer" />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2.5">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-16 rounded-2xl skeleton-shimmer" />
            ))}
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="rounded-xl overflow-hidden border border-borderc/60 bg-card">
              <div className="aspect-square skeleton-shimmer" />
              <div className="p-3 space-y-1.5">
                <div className="h-3 w-4/5 rounded skeleton-shimmer" />
                <div className="h-2.5 w-1/2 rounded skeleton-shimmer" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4 animate-tab-enter">
      {/* 1. Cabecera Hero animada con backdrop difuminado de favoritos + KPIs */}
      <div className="relative overflow-hidden rounded-3xl bg-card border border-borderc/80 p-4 space-y-4 shadow-md">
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

        <div className="relative z-10 flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={openAvatarModal}
              className="relative group flex-shrink-0 rounded-full focus:outline-none p-0.5 bg-gradient-to-tr from-primary via-primarylight to-primary/40 shadow-md"
              title="Cambiar foto de perfil"
            >
              <div className="rounded-full bg-card p-0.5">
                <UserAvatar
                  src={currentAvatar}
                  name={profile?.display_name || user?.display_name}
                  username={profile?.username || user?.username}
                  className="w-12 h-12 text-base"
                />
              </div>
              <span className="absolute -bottom-0.5 -right-0.5 w-5 h-5 rounded-full bg-primary text-white border-2 border-card flex items-center justify-center shadow-xs group-hover:scale-110 transition-transform">
                <IconEdit className="w-2.5 h-2.5" />
              </span>
            </button>

            <div className="min-w-0">
              <h2 className="text-base font-extrabold text-main truncate tracking-tight">
                {profile?.display_name || user?.display_name}
              </h2>
              <p className="text-xs text-muted truncate">
                @{profile?.username || user?.username}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              onClick={() => setThemeModalOpen(true)}
              className="px-2.5 py-2 rounded-xl bg-card/80 backdrop-blur-md hover:bg-cardhover border border-borderc text-main text-xs font-semibold transition-colors flex items-center gap-1.5 active:scale-95 shadow-xs"
              title="Cambiar tema de color"
            >
              <span
                className="w-2.5 h-2.5 rounded-full flex-shrink-0 border border-white/25"
                style={{ backgroundColor: activeThemeObj?.color }}
              />
              <IconPalette className="w-3.5 h-3.5 text-primary" />
              <span>Tema</span>
            </button>

            <button
              type="button"
              onClick={logout}
              className="px-2.5 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-xs font-semibold transition-colors flex items-center gap-1.5 active:scale-95"
            >
              <IconLogout className="w-3.5 h-3.5" />
              <span>Salir</span>
            </button>
          </div>
        </div>

        {/* 2. Resumen animado de 3 KPIs: Colección, Artistas y Nota media en estrellas */}
        <div className="relative z-10 grid grid-cols-3 gap-2.5">
          <div className="bg-inputbg/65 backdrop-blur-md border border-borderc/70 rounded-2xl p-3 text-center shadow-xs hover:border-primary/40 transition-colors">
            <p className="text-xl font-extrabold text-primarytext leading-tight tabular-nums">
              {animatedCollection}
            </p>
            <p className="text-[11px] font-medium text-muted mt-0.5">Colección</p>
          </div>

          <div className="bg-inputbg/65 backdrop-blur-md border border-borderc/70 rounded-2xl p-3 text-center shadow-xs hover:border-primary/40 transition-colors">
            <p className="text-xl font-extrabold text-main leading-tight tabular-nums">
              {animatedArtists}
            </p>
            <p className="text-[11px] font-medium text-muted mt-0.5">Artistas</p>
          </div>

          <div className="bg-inputbg/65 backdrop-blur-md border border-borderc/70 rounded-2xl p-3 text-center shadow-xs hover:border-primary/40 transition-colors">
            <p className="text-xl font-extrabold text-main leading-tight flex items-center justify-center gap-1 tabular-nums">
              <span>{stats.avgRating}</span>
              {stats.avgRating !== '—' && (
                <IconStar className="w-3.5 h-3.5 text-primary fill-current" />
              )}
            </p>
            <p className="text-[11px] font-medium text-muted mt-0.5">Media ★</p>
          </div>
        </div>
      </div>

      {/* 3. Editar nombre visible */}
      {editing ? (
        <div className="bg-card border border-borderc rounded-2xl p-3.5 space-y-2.5 shadow-xs">
          <label className="text-[11px] font-semibold text-muted uppercase tracking-wider block">
            Nombre visible
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={displayNameInput}
              onChange={(e) => setDisplayNameInput(e.target.value)}
              placeholder="Tu nombre visible"
              className="flex-1 bg-inputbg border border-borderc rounded-xl px-3 py-2 text-xs text-main focus:outline-none focus:border-primary"
            />
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setDisplayNameInput(profile?.display_name || '');
              }}
              className="px-3 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={savingName || !displayNameInput.trim()}
              onClick={handleSaveDisplayName}
              className="px-3.5 py-2 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold disabled:opacity-50"
            >
              {savingName ? '...' : 'Guardar'}
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="py-2.5 rounded-xl bg-card hover:bg-cardhover border border-borderc text-xs text-main font-semibold transition-colors flex items-center justify-center gap-1.5 shadow-xs active:scale-[0.99]"
          >
            <IconEdit className="w-3.5 h-3.5 text-primary" />
            <span>Editar nombre</span>
          </button>

          <button
            type="button"
            onClick={openPrivacyModal}
            className="py-2.5 rounded-xl bg-card hover:bg-cardhover border border-borderc text-xs text-main font-semibold transition-colors flex items-center justify-center gap-1.5 shadow-xs active:scale-[0.99]"
          >
            <IconCheck className="w-3.5 h-3.5 text-primary" />
            <span>Privacidad</span>
          </button>
        </div>
      )}

      {/* 4. Álbumes Favoritos (hasta 10) */}
      <div className="bg-card border border-borderc rounded-2xl p-4 space-y-3 shadow-xs">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-bold text-main uppercase tracking-wider flex items-center gap-1.5">
            <IconStar className="w-3.5 h-3.5 text-primarytext fill-current" />
            <span>Álbumes Favoritos</span>
            <span className="text-[11px] font-medium text-muted normal-case">
              {favoriteAlbums.length}/{MAX_FAVORITE_ALBUMS}
            </span>
          </h3>
          <button
            type="button"
            onClick={openFavoritesModal}
            className="px-3 py-1.5 rounded-xl bg-primarysubtle border border-primary/50 text-primarytext text-xs font-semibold hover:bg-primary hover:text-onprimary transition-colors"
          >
            Elegir
          </button>
        </div>

        {favoriteAlbums.length > 0 ? (
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
            {favoriteAlbums.map((fav, idx) => (
              <button
                key={fav.album_id || fav.id || idx}
                type="button"
                onClick={() => setSelectedAlbum(fav)}
                className="group text-left bg-inputbg hover:bg-cardhover border border-borderc hover:border-primary rounded-xl p-1.5 transition-all active:scale-[0.98]"
                title={`${fav.title} — ${fav.artist}`}
              >
                <div className="relative mb-1.5">
                  <AlbumCover
                    src={fav.cover_url}
                    alt={fav.title}
                    className="w-full aspect-square rounded-lg"
                    imgClassName="group-hover:scale-105"
                    iconSize="w-5 h-5"
                  />
                  <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded-md bg-black/80 text-white text-[10px] font-bold">
                    #{idx + 1}
                  </span>
                </div>
                <p className="text-[11px] font-semibold text-main truncate group-hover:text-primary transition-colors">
                  {fav.title}
                </p>
                <p className="text-[10px] text-muted truncate">{fav.artist}</p>
              </button>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted bg-inputbg/60 border border-borderc/60 rounded-xl p-3 text-center">
            Sin álbumes favoritos
          </p>
        )}
      </div>

      {/* 4b. Perfil Musical: Histograma de estrellas (Letterboxd) + Top Artistas y Décadas (Stats.fm) */}
      {(stats.ratedCount > 0 || stats.topArtists.length > 0) && (
        <div className="bg-card border border-borderc rounded-2xl p-4 space-y-4 shadow-xs">
          {stats.ratedCount > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-main uppercase tracking-wider flex items-center gap-1.5">
                  <IconStar className="w-3.5 h-3.5 text-primary fill-current" />
                  <span>Distribución de estrellas</span>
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
                  <span className="text-[11px] text-muted">
                    Pulsa una barra para filtrar
                  </span>
                )}
              </div>

              <div className="flex items-end gap-1.5 h-16 pt-2 px-1">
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
                      className="flex-1 h-full flex flex-col items-center justify-end gap-1 group disabled:cursor-default"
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
            </div>
          )}

          {(stats.topArtists.length > 0 || stats.decades.length > 0) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-borderc/60">
              {stats.topArtists.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-bold text-muted uppercase tracking-wider">
                    Top Artistas
                  </p>
                  <div className="space-y-1.5">
                    {stats.topArtists.map((art, i) => {
                      const pct = Math.max(15, Math.round((art.count / stats.maxArtistCount) * 100));
                      return (
                        <button
                          key={art.name}
                          type="button"
                          onClick={() => {
                            setTab('listened');
                            setFilterQuery(art.name);
                            setPage(1);
                          }}
                          className="w-full text-left group space-y-0.5"
                        >
                          <div className="flex items-center justify-between text-[11px] gap-2">
                            <span className="font-medium text-main group-hover:text-primarytext truncate transition-colors">
                              {i + 1}. {art.name}
                            </span>
                            <span className="text-muted tabular-nums flex-shrink-0">
                              {art.count}
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-inputbg overflow-hidden">
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-primary to-primarylight animate-bar-grow-x"
                              style={{ width: `${pct}%`, animationDelay: `${i * 50}ms` }}
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {stats.decades.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-bold text-muted uppercase tracking-wider">
                    Por Década
                  </p>
                  <div className="space-y-1.5">
                    {stats.decades.map((dec, i) => {
                      const pct = Math.max(12, Math.round((dec.count / stats.maxDecadeCount) * 100));
                      return (
                        <div key={dec.decade} className="space-y-0.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-medium text-main tabular-nums">{dec.label}</span>
                            <span className="text-muted tabular-nums">{dec.count}</span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-inputbg overflow-hidden">
                            <div
                              className="h-full rounded-full bg-primary/75 animate-bar-grow-x"
                              style={{ width: `${pct}%`, animationDelay: `${i * 50}ms` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 5. Sincronizar historial (Spotify, YT Music, Apple Music, Last.fm) */}
      <div className="bg-card border border-borderc rounded-2xl p-4 space-y-2.5 shadow-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-primarysubtle text-primary flex items-center justify-center flex-shrink-0">
              <IconRadio className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-xs font-bold text-main">Sincronizar historial</h3>
              <p className="text-[11px] text-muted truncate">
                {profile?.lastfm_username
                  ? `Last.fm @${profile.lastfm_username}`
                  : profile?.last_scrobble_track
                    ? profile.last_scrobble_track
                    : 'Spotify · YT Music · Apple Music · Last.fm'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-shrink-0">
            {profile?.lastfm_username && (
              <button
                type="button"
                onClick={handleSync}
                disabled={syncing}
                title="Sincronizar Last.fm"
                className="p-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-main transition-colors disabled:opacity-50 active:scale-95"
              >
                {syncing ? (
                  <IconSpinner className="w-3.5 h-3.5 text-primary" />
                ) : (
                  <IconRefresh className="w-3.5 h-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate('/profile/sync')}
              className="px-3 py-1.5 rounded-xl bg-primary hover:bg-primaryhover text-onprimary text-xs font-semibold transition-colors flex items-center gap-1.5 active:scale-95 shadow-xs"
            >
              <span>Abrir</span>
              <IconArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {syncing && syncJob && (() => {
          const syncPct =
            syncJob.phase === 'resolving' && syncJob.resolved_total > 0
              ? Math.min(100, Math.round((syncJob.resolved_checked / syncJob.resolved_total) * 100))
              : syncJob.tracklists_total > 0
                ? Math.min(100, Math.round((syncJob.tracklists_checked / syncJob.tracklists_total) * 100))
                : 0;
          const etaSec = Number(syncJob.eta_seconds || 0);
          const etaLabel =
            etaSec > 0
              ? etaSec < 60
                ? `~${etaSec}s`
                : `~${Math.floor(etaSec / 60)}m${etaSec % 60 > 0 ? ` ${etaSec % 60}s` : ''}`
              : null;
          return (
            <div className="p-2.5 rounded-xl bg-inputbg/70 border border-borderc space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <IconSpinner className="w-3.5 h-3.5 text-primary flex-shrink-0" />
                  <p className="text-[11px] text-main font-medium truncate">
                    {syncJob.message || 'Sincronizando historial...'}
                  </p>
                </div>
                {etaLabel && (
                  <span className="text-[10px] font-semibold text-muted flex-shrink-0">{etaLabel}</span>
                )}
              </div>
              <div className="h-1.5 w-full rounded-full bg-card overflow-hidden">
                {syncPct > 0 ? (
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-300"
                    style={{ width: `${syncPct}%` }}
                  />
                ) : (
                  <div className="h-full w-1/3 rounded-full bg-primary/70 animate-pulse" />
                )}
              </div>
            </div>
          );
        })()}

        {syncMessage && (
          <p
            className={`text-xs ${
              syncMessage.type === 'success' ? 'text-primarytext font-medium' : 'text-statuserror'
            }`}
          >
            {syncMessage.text}
          </p>
        )}
      </div>

      {/* 7b. Notificaciones Push (PWA) */}
      <div className="bg-card border border-borderc rounded-2xl p-4 space-y-2.5 shadow-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-primarysubtle text-primary flex items-center justify-center flex-shrink-0">
              <IconBell className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-xs font-bold text-main">Notificaciones Push</h3>
              <p className="text-[11px] text-muted truncate">
                {pushState === 'subscribed'
                  ? 'Activas en este dispositivo'
                  : pushState === 'denied'
                    ? 'Bloqueadas en el navegador'
                    : pushState === 'unsupported'
                      ? 'No soportadas en este navegador'
                      : 'Recomendaciones y solicitudes de amistad'}
              </p>
            </div>
          </div>

          {pushState !== 'unsupported' && pushState !== 'loading' && (
            <div className="flex items-center gap-1.5 flex-shrink-0">
              {pushState === 'subscribed' && (
                <button
                  type="button"
                  onClick={handleTestPush}
                  disabled={pushBusy}
                  className="px-2.5 py-1.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs font-semibold text-main transition-colors disabled:opacity-50"
                >
                  Probar
                </button>
              )}
              <button
                type="button"
                onClick={handleTogglePush}
                disabled={pushBusy || pushState === 'denied'}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors flex items-center gap-1.5 active:scale-95 disabled:opacity-50 ${
                  pushState === 'subscribed'
                    ? 'bg-inputbg hover:bg-cardhover border border-borderc text-main'
                    : 'bg-primary hover:bg-primaryhover text-white shadow-xs'
                }`}
              >
                {pushBusy && <IconSpinner className="w-3.5 h-3.5" />}
                <span>{pushState === 'subscribed' ? 'Desactivar' : 'Activar'}</span>
              </button>
            </div>
          )}
        </div>

        {pushMessage && (
          <p
            className={`text-xs ${
              pushMessage.type === 'success' ? 'text-primary font-medium' : 'text-red-400'
            }`}
          >
            {pushMessage.text}
          </p>
        )}
      </div>

      {/* 8. Pestañas de tu biblioteca: Escuchados, Parciales y Por escuchar */}
      <div className="p-1 bg-inputbg rounded-xl border border-borderc grid grid-cols-2 gap-1">
        <button
          type="button"
          onClick={() => handleTabChange('listened')}
          className={`py-2 px-2 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1.5 active:scale-[0.98] ${
            tab === 'listened'
              ? 'bg-primary text-white shadow-xs font-bold'
              : 'text-muted hover:text-main'
          }`}
        >
          <IconCheck className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="truncate">Escuchados ({listened.length})</span>
        </button>

        <button
          type="button"
          onClick={() => handleTabChange('to_listen')}
          className={`py-2 px-2 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1.5 active:scale-[0.98] ${
            tab === 'to_listen'
              ? 'bg-primary text-white shadow-xs font-bold'
              : 'text-muted hover:text-main'
          }`}
        >
          <IconDisc className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="truncate">Por escuchar ({toListen.length})</span>
        </button>
      </div>

      {/* Buscador interno + selector de orden */}
      <div className="flex gap-2">
        <div className="relative flex-1">
          <input
            type="text"
            value={filterQuery}
            onChange={(e) => {
              setFilterQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Filtrar álbum, artista o canción..."
            className="w-full bg-inputbg border border-borderc rounded-xl py-2 pl-8 pr-7 text-xs text-main placeholder-muted focus:outline-none focus:border-primary"
          />
          <IconSearch className="w-3.5 h-3.5 text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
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
          <option value="recent">Recientes</option>
          <option value="rating_desc">Mayor nota</option>
          <option value="artist_asc">Artista (A-Z)</option>
          <option value="title_asc">Álbum (A-Z)</option>
        </select>
      </div>

      {ratingFilter != null && tab === 'listened' && (
        <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-primarysubtle border border-primary/30 text-xs">
          <span className="text-primarytext font-semibold">
            Mostrando álbumes con {formatStars(ratingFilter)}★ ({displayed.length})
          </span>
          <button
            type="button"
            onClick={() => {
              setRatingFilter(null);
              setPage(1);
            }}
            className="text-primarytext hover:underline font-bold"
          >
            Quitar filtro
          </button>
        </div>
      )}

      {/* Cuadrícula paginada de álbumes */}
      {paginatedAlbums.length > 0 ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {paginatedAlbums.map((album, idx) => (
              <div
                key={album.user_album_id || album.id}
                className="relative animate-stagger-item"
                style={{ '--stagger-i': Math.min(idx, 12) }}
              >
                <AlbumCard
                  album={album}
                  onClick={() => setSelectedAlbum(album)}
                />
                {album.recommended_by && (
                  <span className="absolute top-1.5 right-1.5 max-w-[65%] px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur-md text-primarylight text-[10px] font-bold truncate inline-flex items-center gap-1 pointer-events-none border border-white/10">
                    <IconHeart className="w-2.5 h-2.5 fill-current flex-shrink-0" />
                    <span className="truncate">{album.recommended_by}</span>
                  </span>
                )}
              </div>
            ))}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between text-xs pt-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
                className="px-3.5 py-1.5 rounded-xl bg-card border border-borderc disabled:opacity-30 text-main font-semibold shadow-xs flex items-center gap-1 active:scale-95 transition-transform"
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
                onClick={() => setPage((p) => p + 1)}
                className="px-3.5 py-1.5 rounded-xl bg-card border border-borderc disabled:opacity-30 text-main font-semibold shadow-xs flex items-center gap-1 active:scale-95 transition-transform"
              >
                <span>Siguiente</span>
                <IconArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="text-center py-12 bg-card border border-borderc rounded-2xl p-6 flex flex-col items-center">
          <div className="w-12 h-12 rounded-2xl bg-inputbg border border-borderc flex items-center justify-center text-muted mb-3">
            <IconDisc className="w-6 h-6" />
          </div>
          <p className="text-sm font-semibold text-main">
            {filterQuery.trim()
              ? 'No hay coincidencias con tu filtro'
              : tab === 'listened'
              ? 'Aún no tienes álbumes escuchados'
              : 'Tu lista "Por escuchar" está vacía'}
          </p>
        </div>
      )}

      {/* MODAL: Foto de perfil */}
      {avatarModalOpen &&
        createPortal(
          <div
            onClick={(e) => e.target === e.currentTarget && setAvatarModalOpen(false)}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          >
            <div className="relative bg-card border border-borderc rounded-2xl w-full max-w-sm p-5 space-y-4 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-main">Foto de perfil</h3>
                <button
                  type="button"
                  onClick={() => setAvatarModalOpen(false)}
                  className="w-7 h-7 rounded-full bg-inputbg hover:bg-cardhover text-muted hover:text-main flex items-center justify-center"
                >
                  <IconClose className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-col items-center gap-3">
                <UserAvatar
                  src={avatarDraft || null}
                  name={profile?.display_name || user?.display_name}
                  username={profile?.username || user?.username}
                  className="w-20 h-20 text-2xl"
                />

                <input
                  ref={avatarFileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleAvatarFileSelected}
                  className="hidden"
                />

                <button
                  type="button"
                  onClick={() => avatarFileInputRef.current?.click()}
                  className="px-4 py-2 rounded-xl bg-primarysubtle border border-primary/50 text-primary text-xs font-semibold hover:bg-primary hover:text-white transition-colors"
                >
                  Subir imagen desde el dispositivo
                </button>
              </div>

              <div>
                <label className="text-[11px] text-muted block mb-1">
                  O pega la URL de una imagen
                </label>
                <input
                  type="url"
                  value={avatarDraft.startsWith('data:') ? '' : avatarDraft}
                  onChange={(e) => setAvatarDraft(e.target.value)}
                  placeholder="https://ejemplo.com/mi-avatar.jpg"
                  className="w-full bg-inputbg border border-borderc rounded-xl px-3 py-2 text-xs text-main placeholder-muted focus:outline-none focus:border-primary"
                />
              </div>

              {avatarError && (
                <div className="p-2 rounded-xl bg-red-500/15 border border-red-500/30 text-red-400 text-xs text-center">
                  {avatarError}
                </div>
              )}

              <div className="flex gap-2 pt-1">
                {currentAvatar && (
                  <button
                    type="button"
                    disabled={savingAvatar}
                    onClick={() => handleSaveAvatar(null)}
                    className="px-3 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-xs font-semibold"
                  >
                    Quitar
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setAvatarModalOpen(false)}
                  className="flex-1 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={savingAvatar}
                  onClick={() => handleSaveAvatar(avatarDraft)}
                  className="flex-1 py-2 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold flex items-center justify-center gap-1 disabled:opacity-50"
                >
                  {savingAvatar ? <IconSpinner className="w-3.5 h-3.5" /> : null}
                  <span>Guardar</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL: Seleccionar hasta 10 álbumes favoritos */}
      {favModalOpen &&
        createPortal(
          <div
            onClick={(e) => e.target === e.currentTarget && setFavModalOpen(false)}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          >
            <div className="relative bg-card border border-borderc rounded-2xl w-full max-w-md max-h-[85dvh] flex flex-col p-5 space-y-3 shadow-2xl">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-main">Álbumes Favoritos</h3>
                  <p className="text-[11px] text-muted">
                    Selecciona hasta {MAX_FAVORITE_ALBUMS} álbumes escuchados (
                    {draftFavIds.length}/{MAX_FAVORITE_ALBUMS})
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setFavModalOpen(false)}
                  className="w-7 h-7 rounded-full bg-inputbg hover:bg-cardhover text-muted hover:text-main flex items-center justify-center"
                >
                  <IconClose className="w-4 h-4" />
                </button>
              </div>

              <div className="relative">
                <input
                  type="text"
                  value={favSearchQuery}
                  onChange={(e) => setFavSearchQuery(e.target.value)}
                  placeholder="Buscar entre tus escuchados..."
                  className="w-full bg-inputbg border border-borderc rounded-xl py-2 pl-8 pr-3 text-xs text-main placeholder-muted focus:outline-none focus:border-primary"
                />
                <IconSearch className="w-3.5 h-3.5 text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>

              <div className="flex-1 overflow-y-auto space-y-1.5 pr-1">
                {filteredFavoriteCandidates.length > 0 ? (
                  filteredFavoriteCandidates.map((alb) => {
                    const realAlbumId = Number(alb.album_id || alb.id);
                    const selectedIdx = draftFavIds.indexOf(realAlbumId);
                    const isSelected = selectedIdx !== -1;
                    const atLimit = !isSelected && draftFavIds.length >= MAX_FAVORITE_ALBUMS;

                    return (
                      <button
                        key={alb.user_album_id || realAlbumId}
                        type="button"
                        disabled={atLimit}
                        onClick={() => toggleDraftFavorite(realAlbumId)}
                        className={`w-full flex items-center gap-2.5 p-2 rounded-xl border text-left transition-colors ${
                          isSelected
                            ? 'bg-primarysubtle border-primary text-main'
                            : atLimit
                            ? 'bg-inputbg/40 border-borderc/50 opacity-50 cursor-not-allowed'
                            : 'bg-inputbg/70 border-borderc hover:border-primary/50 text-main'
                        }`}
                      >
                        <AlbumCover
                          src={alb.cover_url}
                          alt={alb.title}
                          className="w-10 h-10 rounded-lg flex-shrink-0"
                          iconSize="w-4 h-4"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold truncate">{alb.title}</p>
                          <p className="text-[11px] text-muted truncate">{alb.artist}</p>
                        </div>
                        {isSelected ? (
                          <span className="w-6 h-6 rounded-full bg-primary text-white text-[11px] font-extrabold flex items-center justify-center flex-shrink-0">
                            {selectedIdx + 1}
                          </span>
                        ) : (
                          <span className="w-5 h-5 rounded-full border border-borderc flex-shrink-0" />
                        )}
                      </button>
                    );
                  })
                ) : (
                  <p className="text-center text-xs text-muted py-6">
                    No tienes álbumes escuchados que coincidan.
                  </p>
                )}
              </div>

              <div className="flex gap-2 pt-2 border-t border-borderc">
                <button
                  type="button"
                  onClick={() => setDraftFavIds([])}
                  className="px-3 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
                >
                  Limpiar
                </button>
                <button
                  type="button"
                  onClick={() => setFavModalOpen(false)}
                  className="flex-1 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={savingFavorites}
                  onClick={handleSaveFavorites}
                  className="flex-1 py-2 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold flex items-center justify-center gap-1 disabled:opacity-50"
                >
                  {savingFavorites ? <IconSpinner className="w-3.5 h-3.5" /> : null}
                  <span>Guardar ({draftFavIds.length})</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL: Selector de temas */}
      {themeModalOpen &&
        createPortal(
          <div
            onClick={(e) => e.target === e.currentTarget && setThemeModalOpen(false)}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          >
            <div className="relative bg-card border border-borderc rounded-2xl w-full max-w-md max-h-[85dvh] overflow-y-auto p-5 space-y-4 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-main">Elige un tema</h3>
                <button
                  type="button"
                  onClick={() => setThemeModalOpen(false)}
                  className="w-7 h-7 rounded-full bg-inputbg hover:bg-cardhover text-muted hover:text-main flex items-center justify-center"
                >
                  <IconClose className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2">
                <p className="text-[10px] font-bold text-muted uppercase tracking-wider">
                  Temas oscuros ({darkThemes.length})
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {darkThemes.map((t) => {
                    const active = theme === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setTheme(t.id)}
                        className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all ${
                          active
                            ? 'bg-primarysubtle border-primary text-main font-bold'
                            : 'bg-inputbg/70 border-borderc hover:border-primary/50 text-main'
                        }`}
                      >
                        <span
                          className="w-5 h-5 rounded-full flex-shrink-0 border border-white/25 flex items-center justify-center"
                          style={{ backgroundColor: t.bg }}
                        >
                          <span
                            className="w-2.5 h-2.5 rounded-full"
                            style={{ backgroundColor: t.color }}
                          />
                        </span>
                        <span className="text-xs truncate flex-1">{t.name}</span>
                        {active && <IconCheck className="w-3.5 h-3.5 text-primarytext flex-shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-[10px] font-bold text-muted uppercase tracking-wider">
                  Temas claros ({lightThemes.length})
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {lightThemes.map((t) => {
                    const active = theme === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setTheme(t.id)}
                        className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all ${
                          active
                            ? 'bg-primarysubtle border-primary text-main font-bold'
                            : 'bg-inputbg/70 border-borderc hover:border-primary/50 text-main'
                        }`}
                      >
                        <span
                          className="w-5 h-5 rounded-full flex-shrink-0 border border-black/20 flex items-center justify-center"
                          style={{ backgroundColor: t.bg }}
                        >
                          <span
                            className="w-2.5 h-2.5 rounded-full"
                            style={{ backgroundColor: t.color }}
                          />
                        </span>
                        <span className="text-xs truncate flex-1">{t.name}</span>
                        {active && <IconCheck className="w-3.5 h-3.5 text-primarytext flex-shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL: Privacidad del perfil */}
      {privacyModalOpen &&
        createPortal(
          <div
            onClick={(e) => e.target === e.currentTarget && setPrivacyModalOpen(false)}
            className="fixed inset-0 z-[100] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-backdrop-in"
          >
            <div className="bg-card border border-borderc rounded-2xl w-full max-w-md max-h-[85dvh] overflow-y-auto p-5 space-y-4 shadow-2xl animate-modal-in">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-main">Privacidad del perfil</h3>
                  <p className="text-[11px] text-muted">
                    Elige qué secciones pueden ver tus amigos
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPrivacyModalOpen(false)}
                  className="w-8 h-8 rounded-full bg-inputbg hover:bg-cardhover text-muted hover:text-main flex items-center justify-center"
                >
                  <IconClose className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2">
                {[
                  {
                    key: 'show_favorites',
                    title: 'Álbumes y canciones favoritas',
                    desc: 'Muestra tu Top 10 de favoritos en tu perfil',
                  },
                  {
                    key: 'show_stats',
                    title: 'Estadísticas generales',
                    desc: 'Número de álbumes escuchados, artistas y media',
                  },
                  {
                    key: 'show_histogram',
                    title: 'Histograma de estrellas',
                    desc: 'Distribución visual de tus puntuaciones',
                  },
                  {
                    key: 'show_ratings',
                    title: 'Notas y comentarios',
                    desc: 'Oculta tus estrellas y reseñas en álbumes y actividad',
                  },
                  {
                    key: 'show_to_listen',
                    title: 'Lista "Por escuchar"',
                    desc: 'Permite a tus amigos ver tus discos pendientes',
                  },
                  {
                    key: 'show_recent_activity',
                    title: 'Aparecer en Actividad reciente',
                    desc: 'Comparte tus nuevas escuchas en el feed de amigos',
                  },
                ].map((opt) => {
                  const enabled = Boolean(privacyDraft[opt.key]);
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() =>
                        setPrivacyDraft((prev) => ({ ...prev, [opt.key]: !prev[opt.key] }))
                      }
                      className="w-full flex items-center justify-between gap-3 p-3 rounded-xl bg-inputbg/70 hover:bg-cardhover border border-borderc/80 text-left transition-colors"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-main">{opt.title}</p>
                        <p className="text-[11px] text-muted leading-snug mt-0.5">{opt.desc}</p>
                      </div>
                      <span
                        className={`relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors ${
                          enabled ? 'bg-primary' : 'bg-borderc'
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                            enabled ? 'translate-x-4' : 'translate-x-1'
                          }`}
                        />
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPrivacyModalOpen(false)}
                  className="flex-1 py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={savingPrivacy}
                  onClick={handleSavePrivacy}
                  className="flex-1 py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-onprimary text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {savingPrivacy ? <IconSpinner className="w-3.5 h-3.5" /> : null}
                  <span>Guardar cambios</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL: Detalle / Edición de álbum */}
      {selectedAlbum && (
        <AlbumDetail
          album={selectedAlbum}
          onClose={() => setSelectedAlbum(null)}
          friends={friends}
          userAlbum={selectedAlbum}
          recommenderName={selectedAlbum.recommended_by}
          onAction={handleAlbumAction}
          onDelete={() => handleDeleteUserAlbum(selectedAlbum)}
        />
      )}
    </div>
  );
}