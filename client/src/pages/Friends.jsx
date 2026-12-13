import { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import * as api from '../api';
import { AlbumCover } from '../components/AlbumCard';
import AlbumDetail from '../components/AlbumDetail';
import FriendDetail from '../components/friends/FriendDetail';
import UserAvatar from '../components/UserAvatar';
import { formatStars } from '../components/StarRating';
import {
  IconArrowRight,
  IconCheck,
  IconClose,
  IconStar,
  IconUsers,
  IconPlus,
  IconSpinner,
  IconSearch,
} from '../components/Icons';

export default function Friends() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();

  const cachedFriends = api.peekCache('/api/friends');
  const cachedPending = api.peekCache('/api/friends/pending');
  const cachedRecs = api.peekCache('/api/friends/recommendations');
  const cachedNotifs = api.peekCache('/api/friends/recommendation-notifications');
  const cachedUsers = api.peekCache('/api/friends/search');
  const cachedFeed = api.peekCache('/api/albums/feed');
  const hasCachedData = cachedFriends !== undefined && cachedUsers !== undefined;

  const [friends, setFriends] = useState(() => (Array.isArray(cachedFriends) ? cachedFriends : []));
  const [pending, setPending] = useState(() => (Array.isArray(cachedPending) ? cachedPending : []));
  const [recommendations, setRecommendations] = useState(() => (Array.isArray(cachedRecs) ? cachedRecs : []));
  const [recNotifications, setRecNotifications] = useState(() => (Array.isArray(cachedNotifs) ? cachedNotifs : []));
  const [feed, setFeed] = useState(() => (Array.isArray(cachedFeed) ? cachedFeed : []));
  const [allUsers, setAllUsers] = useState(() =>
    Array.isArray(cachedUsers) ? cachedUsers : cachedUsers?.users || []
  );
  const [showAllUsers, setShowAllUsers] = useState(false);
  const [userFilter, setUserFilter] = useState('');
  const [sendingTo, setSendingTo] = useState(null);
  const [sentIds, setSentIds] = useState(() => new Set());
  const [feedbackMsg, setFeedbackMsg] = useState(null);
  const [loading, setLoading] = useState(() => !hasCachedData);
  const [selectedAlbum, setSelectedAlbum] = useState(null);
  const [selectedFeedItem, setSelectedFeedItem] = useState(null);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    const [f, p, r, rn, u, fd] = await Promise.all([
      api.getFriends().catch(() => []),
      api.getPending().catch(() => []),
      api.getRecommendations().catch(() => []),
      api.getRecommendationNotifications().catch(() => []),
      api.searchUsers('').catch(() => []),
      api.getFeed().catch(() => []),
    ]);

    setFriends(f || []);
    setPending(p || []);
    setFeed(Array.isArray(fd) ? fd : []);
    setRecommendations(r || []);
    setRecNotifications(rn || []);
    setAllUsers(Array.isArray(u) ? u : u?.users || []);
    setLoading(false);
    window.dispatchEvent(new Event('recommendations-updated'));
  }, []);

  useEffect(() => {
    if (!id) loadData(hasCachedData);
  }, [id, loadData, hasCachedData]);

  const handleAddUser = async (targetUser) => {
    setSendingTo(targetUser.id);
    setFeedbackMsg(null);
    try {
      await api.sendFriendRequest({
        friend_id: targetUser.id,
        user_id: targetUser.id,
        username: targetUser.username,
      });
      setSentIds((prev) => new Set(prev).add(String(targetUser.id)));
      setFeedbackMsg({
        type: 'success',
        text: `Solicitud enviada a ${targetUser.display_name || targetUser.username}`,
      });
    } catch (err) {
      setFeedbackMsg({ type: 'error', text: err.message });
    } finally {
      setSendingTo(null);
    }
  };

  const handleAccept = async (reqId) => {
    await api.acceptFriend(reqId).catch(console.error);
    loadData(true);
  };

  const handleReject = async (reqId) => {
    await api.removeFriend(reqId).catch(console.error);
    loadData(true);
  };

  const handleDismissRecommendation = async (rec, e) => {
    e?.stopPropagation();
    setRecommendations((prev) =>
      prev.filter((r) => r.user_album_id !== rec.user_album_id && r.album_id !== rec.album_id)
    );
    await api.dismissRecommendation(rec.album_id || rec.user_album_id).catch(console.error);
    window.dispatchEvent(new Event('recommendations-updated'));
  };

  const handleDismissNotification = async (notifId) => {
    setRecNotifications((prev) => prev.filter((n) => n.id !== notifId));
    await api.dismissRecommendationNotification(notifId).catch(console.error);
    window.dispatchEvent(new Event('recommendations-updated'));
  };

  const handleRecommendationAction = async (action) => {
    if (!selectedAlbum) return;
    const target = selectedAlbum;
    const cached = await api.addAlbum({
      external_id: target.external_id || target.id?.toString(),
      source: target.source || 'musicbrainz',
      title: target.title,
      artist: target.artist,
      year: target.year,
      cover_url: target.cover_url,
    });

    if (action.type === 'recommend') {
      await api.recommendAlbum({ album_id: cached.id, friend_id: action.friend_id });
      return;
    }

    setRecommendations((prev) =>
      prev.filter((r) => r.user_album_id !== target.user_album_id && r.album_id !== target.album_id)
    );
    setSelectedAlbum(null);

    await api.addUserAlbum({
      album_id: cached.id,
      status: action.status,
      rating: action.rating,
      note: action.note,
      tracks: action.tracks,
    });
    window.dispatchEvent(new Event('recommendations-updated'));
    loadData(true);
  };

  const friendIdsSet = useMemo(() => new Set(friends.map((f) => String(f.id))), [friends]);

  const incomingByUserId = useMemo(() => {
    const map = new Map();
    pending.forEach((req) => {
      const uid = req.user_id || req.requester_id || req.sender_id || req.id;
      if (uid != null) map.set(String(uid), req);
    });
    return map;
  }, [pending]);

  const directoryUsers = useMemo(() => {
    const q = userFilter.trim().toLowerCase();
    return allUsers
      .filter((u) => String(u.id) !== String(user?.id) && u.username !== user?.username)
      .filter(
        (u) =>
          !q || u.display_name?.toLowerCase().includes(q) || u.username?.toLowerCase().includes(q)
      )
      .sort((a, b) =>
        (a.display_name || a.username || '').localeCompare(
          b.display_name || b.username || '',
          undefined,
          { sensitivity: 'base' }
        )
      );
  }, [allUsers, user, userFilter]);

  if (id) return <FriendDetail friendId={id} />;
  if (loading)
    return (
      <div className="p-4 space-y-4">
        <div className="h-4 w-32 rounded skeleton-shimmer" />
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className="bg-card border border-borderc rounded-xl p-3.5 flex items-center gap-3"
          >
            <div className="w-10 h-10 rounded-full skeleton-shimmer flex-shrink-0" />
            <div className="flex-1 space-y-2">
              <div className="h-3.5 w-1/3 rounded skeleton-shimmer" />
              <div className="h-2.5 w-1/2 rounded skeleton-shimmer" />
              <div className="h-1.5 w-full rounded-full skeleton-shimmer" />
            </div>
          </div>
        ))}
      </div>
    );

  return (
    <div className="p-4 space-y-6 animate-tab-enter">
      {recNotifications.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-main uppercase tracking-wider">
              Han escuchado tus recomendaciones
            </h3>
            <span className="text-xs bg-primarysubtle text-primary font-bold px-2 py-0.5 rounded-full">
              {recNotifications.length}
            </span>
          </div>
          {recNotifications.map((notif) => (
            <div
              key={notif.id}
              className="bg-card border border-primary/50 rounded-xl p-3 flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <img
                  src={notif.cover_url || '/default-cover.svg'}
                  onError={(e) => {
                    e.target.src = '/default-cover.svg';
                  }}
                  alt=""
                  className="w-11 h-11 rounded-lg object-cover flex-shrink-0 bg-inputbg"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-main truncate">
                    <span className="text-primary">
                      {notif.listener_display_name || notif.listener_username}
                    </span>{' '}
                    ha escuchado <strong>{notif.title}</strong>
                  </p>
                  <p className="text-[11px] text-muted truncate">
                    {notif.artist}
                    {notif.rating != null ? ` · ${formatStars(notif.rating)}★` : ''}
                  </p>
                  {notif.note && (
                    <p className="text-[11px] text-main/80 italic truncate mt-0.5">
                      "{notif.note}"
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleDismissNotification(notif.id)}
                className="px-2.5 py-1.5 rounded-lg bg-inputbg hover:bg-cardhover border border-borderc text-xs font-semibold text-muted hover:text-main flex-shrink-0"
              >
                Listo
              </button>
            </div>
          ))}
        </section>
      )}

      {pending.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold text-main uppercase tracking-wider">
              Solicitudes pendientes
            </h3>
            <span className="text-xs bg-primarysubtle text-primary font-bold px-2 py-0.5 rounded-full">
              {pending.length}
            </span>
          </div>
          {pending.map((req) => (
            <div
              key={req.id}
              className="bg-card border border-borderc rounded-xl p-3 flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <UserAvatar
                  src={req.avatar_url}
                  name={req.display_name}
                  username={req.username}
                  className="w-10 h-10 text-xs"
                />
                <div className="min-w-0">
                  <p className="font-semibold text-xs text-main truncate">{req.display_name}</p>
                  <p className="text-[11px] text-muted truncate">@{req.username}</p>
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => handleAccept(req.id)}
                  className="px-3 py-1.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-semibold flex items-center gap-1"
                >
                  <IconCheck className="w-3.5 h-3.5" />
                  <span>Aceptar</span>
                </button>
                <button
                  onClick={() => handleReject(req.id)}
                  className="px-3 py-1.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-muted hover:text-main text-xs font-semibold"
                >
                  Rechazar
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {recommendations.length > 0 && (
        <section className="space-y-2.5">
          <h3 className="text-xs font-bold text-main uppercase tracking-wider">
            Recomendaciones recibidas ({recommendations.length})
          </h3>
          {recommendations.map((rec) => (
            <div
              key={rec.user_album_id || rec.album_id}
              onClick={() => setSelectedAlbum(rec)}
              className="bg-card hover:bg-cardhover border border-primary rounded-xl p-3 flex items-center gap-3 cursor-pointer"
            >
              <img
                src={rec.cover_url || '/default-cover.svg'}
                onError={(e) => {
                  e.target.src = '/default-cover.svg';
                }}
                alt=""
                className="w-12 h-12 rounded-lg object-cover flex-shrink-0 bg-inputbg"
              />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-main truncate">{rec.title}</p>
                <p className="text-xs text-muted truncate">{rec.artist}</p>
                <div className="text-xs text-primary font-medium mt-1 flex items-center gap-1.5">
                  {rec.recommender_avatar_url ? (
                    <UserAvatar
                      src={rec.recommender_avatar_url}
                      name={rec.recommended_by || rec.recommender_display_name}
                      className="w-4 h-4 text-[9px]"
                    />
                  ) : (
                    <IconHeart className="w-3 h-3 fill-current flex-shrink-0" />
                  )}
                  <span className="truncate">
                    Recomendado por {rec.recommended_by || rec.recommender_display_name || 'un amigo'}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-1.5 flex-shrink-0">
                <button
                  type="button"
                  onClick={(e) => handleDismissRecommendation(rec, e)}
                  className="p-1.5 text-muted hover:text-red-400 rounded-lg"
                  title="Descartar"
                >
                  <IconClose className="w-3.5 h-3.5" />
                </button>
                <span className="text-xs text-primary font-semibold flex items-center gap-0.5">
                  <span>Elegir</span>
                  <IconArrowRight className="w-3 h-3" />
                </span>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="space-y-2.5">
        <h3 className="text-xs font-bold text-main uppercase tracking-wider">
          Mis amigos ({friends.length})
        </h3>
        {friends.length > 0 ? (
          friends.map((friend, idx) => {
            const affinity = Number(friend.affinity_score || 0);
            const commonCount = Number(friend.common_albums_count || 0);
            const affinityLabel =
              affinity >= 75
                ? 'Alma gemela'
                : affinity >= 50
                ? 'Muy alta'
                : affinity >= 25
                ? 'Alta'
                : affinity > 0
                ? 'En común'
                : 'Por descubrir';

            return (
              <div
                key={friend.id}
                onClick={() => navigate(`/friends/${friend.id}`)}
                style={{ '--stagger-i': Math.min(idx, 10) }}
                className="animate-stagger-item bg-card hover:bg-cardhover border border-borderc hover:border-primary/50 rounded-2xl p-3.5 space-y-2.5 cursor-pointer transition-all duration-200 shadow-sm hover:shadow-md active:scale-[0.99]"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <UserAvatar
                      src={friend.avatar_url}
                      name={friend.display_name}
                      username={friend.username}
                      className="w-10 h-10 text-xs"
                    />
                    <div className="min-w-0">
                      <p className="font-semibold text-xs text-main truncate">
                        {friend.display_name}
                      </p>
                      <p className="text-[11px] text-muted truncate">
                        @{friend.username}
                        {commonCount > 0 && (
                          <span className="text-primarytext font-medium">
                            {' · '}
                            {commonCount} {commonCount === 1 ? 'álbum en común' : 'álbumes en común'}
                          </span>
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 text-primarytext text-xs font-semibold flex-shrink-0">
                    <span>Ver lista</span>
                    <IconArrowRight className="w-3.5 h-3.5" />
                  </div>
                </div>

                {/* Barra de afinidad musical estilo Last.fm / Spotify Blend */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted font-medium">
                      Afinidad musical · <strong className="text-main">{affinityLabel}</strong>
                    </span>
                    <span className="font-bold text-primarytext tabular-nums">{affinity}%</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-inputbg overflow-hidden">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-primary to-primarylight animate-bar-grow-x"
                      style={{ width: `${Math.max(affinity > 0 ? 6 : 0, affinity)}%` }}
                    />
                  </div>
                </div>
              </div>
            );
          })
        ) : (
          <div className="text-center py-6 bg-card border border-borderc rounded-2xl px-4 flex flex-col items-center">
            <IconUsers className="w-6 h-6 text-muted mb-1.5" />
            <p className="text-xs font-semibold text-main">Aún no tienes amigos</p>
          </div>
        )}
      </section>

      {/* Actividad reciente de amigos (movida desde Buscar) */}
      <section className="space-y-2.5">
        <h3 className="text-xs font-bold text-main uppercase tracking-wider">
          Actividad reciente de amigos
        </h3>
        {feed.length > 0 ? (
          <div className="space-y-2">
            {feed.map((item, i) => (
              <div
                key={item.user_album_id || i}
                onClick={() => setSelectedFeedItem(item)}
                style={{ '--stagger-i': Math.min(i, 10) }}
                className="group animate-stagger-item bg-card hover:bg-cardhover border border-borderc hover:border-primary/60 rounded-xl p-3 flex items-center gap-3 cursor-pointer transition-all duration-200 shadow-sm hover:shadow-md active:scale-[0.99]"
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
                          <span className="text-primarytext font-bold tabular-nums">
                            ({formatStars(item.rating)}★)
                          </span>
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
          <div className="text-center py-8 bg-card border border-borderc rounded-2xl px-4 flex flex-col items-center">
            <IconDisc className="w-6 h-6 text-muted mb-1.5" />
            <p className="text-xs font-semibold text-main">Sin actividad reciente</p>
          </div>
        )}
      </section>

      {/* Todos los usuarios (plegable y cerrado por defecto) */}
      <section className="bg-card border border-borderc rounded-2xl overflow-hidden shadow-xs">
        <button
          type="button"
          onClick={() => setShowAllUsers((prev) => !prev)}
          className="w-full px-4 py-3 flex items-center justify-between gap-2 hover:bg-cardhover transition-colors text-left"
        >
          <div className="flex items-center gap-2">
            <IconUsers className="w-4 h-4 text-primary" />
            <h3 className="text-xs font-bold text-main uppercase tracking-wider">
              Todos los usuarios
            </h3>
            <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-inputbg border border-borderc text-muted tabular-nums">
              {directoryUsers.length}
            </span>
          </div>
          <span className="text-xs font-semibold text-primarytext">
            {showAllUsers ? 'Ocultar' : 'Explorar'}
          </span>
        </button>

        {showAllUsers && (
          <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 border-t border-borderc/60 animate-fade-up">
            {feedbackMsg && (
              <div
                className={`text-xs p-2.5 rounded-xl border ${
                  feedbackMsg.type === 'success'
                    ? 'bg-primarysubtle border-primary text-primarytext'
                    : 'bg-red-500/15 border-red-500/30 text-red-400'
                }`}
              >
                {feedbackMsg.text}
              </div>
            )}

            {allUsers.length > 5 && (
              <div className="relative pt-1">
                <input
                  type="text"
                  value={userFilter}
                  onChange={(e) => setUserFilter(e.target.value)}
                  placeholder="Filtrar usuarios..."
                  className="w-full bg-inputbg border border-borderc rounded-xl py-2 pl-8 pr-7 text-xs text-main placeholder-muted focus:outline-none focus:border-primary"
                />
                <span className="absolute left-2.5 top-[calc(50%+2px)] -translate-y-1/2 text-muted">
                  <IconSearch className="w-3.5 h-3.5" />
                </span>
              </div>
            )}

            {directoryUsers.length > 0 ? (
              directoryUsers.map((u) => {
                const uid = String(u.id);
                const isFriend = friendIdsSet.has(uid) || u.friendship_status === 'accepted';
                const incoming = incomingByUserId.get(uid);
                const isSent =
                  sentIds.has(uid) ||
                  u.friendship_status === 'pending' ||
                  u.friendship_status === 'sent';

                return (
                  <div
                    key={u.id}
                    className="bg-inputbg/60 border border-borderc/80 rounded-xl p-2.5 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <UserAvatar
                        src={u.avatar_url}
                        name={u.display_name}
                        username={u.username}
                        className="w-9 h-9 text-xs"
                        bgClassName="bg-card text-main border border-borderc"
                      />
                      <div className="min-w-0">
                        <p className="font-semibold text-xs text-main truncate">
                          {u.display_name || u.username}
                        </p>
                        <p className="text-[11px] text-muted truncate">@{u.username}</p>
                      </div>
                    </div>

                    {isFriend ? (
                      <button
                        type="button"
                        onClick={() => navigate(`/friends/${u.id}`)}
                        className="px-3 py-1.5 rounded-xl bg-primarysubtle border border-primary text-primarytext text-xs font-semibold flex items-center gap-1"
                      >
                        <IconCheck className="w-3.5 h-3.5" />
                        <span>Amigo</span>
                      </button>
                    ) : incoming ? (
                      <button
                        type="button"
                        onClick={() => handleAccept(incoming.id)}
                        className="px-3 py-1.5 rounded-xl bg-primary text-onprimary text-xs font-semibold flex items-center gap-1"
                      >
                        <IconCheck className="w-3.5 h-3.5" />
                        <span>Aceptar</span>
                      </button>
                    ) : isSent ? (
                      <span className="px-3 py-1.5 rounded-xl bg-card border border-borderc text-muted text-xs font-semibold inline-flex items-center gap-1">
                        <IconCheck className="w-3.5 h-3.5 text-primary" />
                        <span>Enviada</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleAddUser(u)}
                        disabled={sendingTo === u.id}
                        className="px-3 py-1.5 rounded-xl bg-primary hover:bg-primaryhover disabled:opacity-50 text-onprimary text-xs font-semibold flex items-center gap-1"
                      >
                        {sendingTo === u.id ? (
                          <IconSpinner className="w-3.5 h-3.5" />
                        ) : (
                          <IconPlus className="w-3.5 h-3.5" />
                        )}
                        <span>Añadir</span>
                      </button>
                    )}
                  </div>
                );
              })
            ) : (
              <p className="text-center text-xs text-muted py-5">
                No hay otros usuarios disponibles.
              </p>
            )}
          </div>
        )}
      </section>

      {selectedAlbum && (
        <AlbumDetail
          album={selectedAlbum}
          onClose={() => setSelectedAlbum(null)}
          friends={friends}
          recommenderName={
            selectedAlbum.recommended_by ||
            selectedAlbum.recommender_display_name ||
            'un amigo'
          }
          onDismissRecommendation={() => handleDismissRecommendation(selectedAlbum)}
          onAction={handleRecommendationAction}
        />
      )}

      {selectedFeedItem && (
        <AlbumDetail
          album={selectedFeedItem}
          onClose={() => setSelectedFeedItem(null)}
          friends={friends}
          friendContext={{
            name: selectedFeedItem.display_name || selectedFeedItem.username,
            status: selectedFeedItem.status,
            rating: selectedFeedItem.rating,
            note: selectedFeedItem.note,
          }}
          onAction={async (action) => {
            const cached = await api.addAlbum({
              external_id: selectedFeedItem.external_id || selectedFeedItem.album_id?.toString(),
              source: selectedFeedItem.source || 'musicbrainz',
              title: selectedFeedItem.title,
              artist: selectedFeedItem.artist,
              year: selectedFeedItem.year,
              cover_url: selectedFeedItem.cover_url,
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
