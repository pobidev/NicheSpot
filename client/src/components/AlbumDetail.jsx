import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { AlbumCover } from './AlbumCard';
import { StarRatingInput, StarRatingDisplay } from './StarRating';
import {
  IconClose,
  IconMusic,
  IconStar,
  IconList,
  IconCheck,
  IconSend,
  IconSpinner,
  IconEdit,
  IconHeart,
} from './Icons';

export default function AlbumDetail({
  album,
  onClose,
  friends = [],
  onAction,
  onDelete,
  userAlbum,
  recommenderName = null,
  friendContext = null,
  initialMode = null,
}) {
  const effectiveUserAlbum = userAlbum || (!friendContext && album?.status ? album : null);
  const isPendingRec = Boolean(effectiveUserAlbum?.pending_recommendation === 1);
  const currentStatus = isPendingRec ? null : effectiveUserAlbum?.status || null;
  const resolvedRecommender =
    recommenderName ||
    effectiveUserAlbum?.recommended_by ||
    effectiveUserAlbum?.recommended_by_name ||
    effectiveUserAlbum?.recommended_by_username ||
    null;

  const [mode, setMode] = useState(initialMode); // null | 'listened' | 'to_listen_note' | 'recommend'
  const [rating, setRating] = useState(effectiveUserAlbum?.rating ?? null);
  const [note, setNote] = useState(effectiveUserAlbum?.note || '');
  const [selectedFriend, setSelectedFriend] = useState('');
  const [actionError, setActionError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const canRecommend = currentStatus === 'listened' && Array.isArray(friends) && friends.length > 0;

  useEffect(() => {
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = originalOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  const handleBackdrop = (e) => {
    if (e.target === e.currentTarget) onClose();
  };

  const handleSaveListened = async () => {
    setActionError('');
    setSubmitting(true);
    try {
      await onAction({
        status: 'listened',
        rating: rating === '' ? null : rating,
        note: note.trim(),
      });
      onClose();
    } catch (err) {
      setActionError(err.message || 'Error al guardar');
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickAcceptRecommendation = async () => {
    setActionError('');
    setSubmitting(true);
    try {
      await onAction({
        status: 'listened',
        rating: null,
        note: '',
      });
      onClose();
    } catch (err) {
      setActionError(err.message || 'Error al guardar');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToListen = async (keepNote = false) => {
    setActionError('');
    setSubmitting(true);
    try {
      await onAction({
        status: 'to_listen',
        rating: null,
        note: keepNote ? note.trim() : '',
      });
      onClose();
    } catch (err) {
      setActionError(err.message || 'Error al guardar');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecommend = async () => {
    if (!selectedFriend) {
      setActionError('Selecciona un amigo');
      return;
    }
    setActionError('');
    setSubmitting(true);
    try {
      await onAction({ type: 'recommend', friend_id: Number(selectedFriend) });
      onClose();
    } catch (err) {
      setActionError(err.message || 'Error al recomendar');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!onDelete) return;
    setActionError('');
    setSubmitting(true);
    try {
      await onDelete(effectiveUserAlbum);
      onClose();
    } catch (err) {
      setActionError(err.message || 'Error al eliminar');
    } finally {
      setSubmitting(false);
    }
  };

  const renderRatingAndNoteFields = () => (
    <>
      <StarRatingInput value={rating} onChange={setRating} />

      <div>
        <label className="text-xs font-medium text-muted block mb-1.5">
          Nota o comentario (opcional)
        </label>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="¿Qué te ha parecido este álbum?"
          rows={2}
          className="w-full bg-inputbg border border-borderc rounded-xl p-2.5 text-xs text-main placeholder-muted focus:outline-none focus:border-primary resize-none"
        />
      </div>
    </>
  );

  const modalContent = (
    <div
      onClick={handleBackdrop}
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-backdrop-in"
    >
      <div className="relative bg-card border border-borderc rounded-2xl w-full max-w-md max-h-[88dvh] overflow-y-auto shadow-2xl animate-modal-in">
        {/* Cabecera inmersiva estilo Apple Music con backdrop difuminado */}
        <div className="relative overflow-hidden px-5 pt-6 pb-4">
          {album.cover_url && (
            <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
              <img
                src={album.cover_url}
                alt=""
                className="w-full h-full object-cover scale-125 blur-2xl opacity-30 saturate-150"
              />
              <div
                className="absolute inset-0"
                style={{
                  background:
                    'linear-gradient(to bottom, rgb(var(--bg-card-rgb) / 0.25) 0%, rgb(var(--bg-card-rgb) / 0.85) 75%, rgb(var(--bg-card-rgb) / 1) 100%)',
                }}
              />
            </div>
          )}

          {/* Botón cerrar */}
          <button
            type="button"
            onClick={onClose}
            className="absolute top-3.5 right-3.5 z-10 w-8 h-8 rounded-full bg-card/80 backdrop-blur-md hover:bg-cardhover border border-borderc/60 text-muted hover:text-main flex items-center justify-center transition-colors"
            aria-label="Cerrar"
          >
            <IconClose className="w-4 h-4" />
          </button>

          {/* Portada y metadatos */}
          <div className="relative z-10 flex flex-col items-center text-center pt-1">
            <AlbumCover
              src={album.cover_url}
              alt={album.title}
              className="w-36 h-36 rounded-2xl shadow-2xl mb-3.5 border border-white/15 ring-1 ring-black/20"
              iconSize="w-9 h-9"
            />
            <h2 className="text-base font-bold text-main leading-snug px-4">{album.title}</h2>
            <p className="text-xs text-muted mt-0.5">
              {album.artist}
              {album.year ? ` · ${album.year}` : ''}
            </p>
            {album.matched_track && (
              <div className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-primarysubtle border border-primary/30 text-primarytext text-[11px] font-medium">
                <IconMusic className="w-3 h-3" />
                <span>Canción: {album.matched_track}</span>
              </div>
            )}
          </div>
        </div>

        <div className="px-5 pb-5 space-y-4">

        {/* Contexto si estamos viendo el álbum desde el perfil de un amigo */}
        {friendContext && (
          <div className="p-3 rounded-xl bg-inputbg/80 border border-borderc space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-muted">
                En la biblioteca de <strong className="text-main">{friendContext.name}</strong>:
              </span>
              <span className="font-semibold text-primary">
                {friendContext.status === 'listened' ? 'Escuchado' : 'Por escuchar'}
              </span>
            </div>
            {friendContext.rating != null && (
              <div className="flex items-center gap-1.5 text-muted">
                <span>Nota:</span>
                <StarRatingDisplay rating={friendContext.rating} size="xs" showValue />
              </div>
            )}
            {friendContext.note && (
              <p className="text-main/90 italic">"{friendContext.note}"</p>
            )}
          </div>
        )}

        {/* Banner de quién recomendó este álbum */}
        {resolvedRecommender && (
          <div className="p-3 rounded-xl bg-primarysubtle border border-primary/40 space-y-1 text-xs">
            <div className="flex items-center gap-1.5 font-bold text-primary">
              <IconHeart className="w-3.5 h-3.5 fill-current" />
              <span>Recomendado por {resolvedRecommender}</span>
            </div>
            {!isPendingRec && currentStatus === 'to_listen' && (
              <p className="text-[11px] text-muted">
                Cuando lo marques como Escuchado se le avisará automáticamente en Amigos.
              </p>
            )}
            {isPendingRec && effectiveUserAlbum?.note && (
              <p className="text-main/90 italic">"{effectiveUserAlbum.note}"</p>
            )}
          </div>
        )}

        {/* Caja de estado actual (solo cuando ya está en tu biblioteca y NO es recomendación pendiente) */}
        {currentStatus && (
          <div className="p-3 rounded-xl bg-inputbg/70 border border-borderc flex items-center justify-between gap-2 text-xs">
            <span className="text-muted font-medium">Estado actual:</span>
            {currentStatus === 'listened' && (
              <span className="inline-flex items-center gap-1.5 font-bold text-primary">
                <IconCheck className="w-3.5 h-3.5" />
                <span>Escuchado</span>
                {effectiveUserAlbum?.rating != null && (
                  <span className="px-1.5 py-0.5 rounded bg-primarysubtle text-primarytext text-[11px] inline-flex items-center">
                    <StarRatingDisplay rating={effectiveUserAlbum.rating} size="xs" showValue />
                  </span>
                )}
              </span>
            )}
            {currentStatus === 'to_listen' && (
              <span className="inline-flex items-center gap-1.5 font-bold text-primary">
                <IconList className="w-3.5 h-3.5" />
                <span>Por escuchar</span>
              </span>
            )}
          </div>
        )}

        {actionError && (
          <div className="p-2.5 rounded-xl bg-red-500/15 border border-red-500/30 text-red-400 text-xs text-center font-medium">
            {actionError}
          </div>
        )}

        {/* 1. ÁLBUM YA EN "ESCUCHADOS" */}
        {currentStatus === 'listened' && mode !== 'recommend' && (
          <div className="space-y-3">
            {renderRatingAndNoteFields()}

            <button
              type="button"
              disabled={submitting}
              onClick={handleSaveListened}
              className="w-full py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              {submitting ? <IconSpinner className="w-4 h-4" /> : <IconCheck className="w-4 h-4" />}
              <span>Guardar cambios</span>
            </button>

            {canRecommend && (
              <button
                type="button"
                onClick={() => {
                  setMode('recommend');
                  setActionError('');
                }}
                className="w-full py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-main text-xs font-semibold transition-colors flex items-center justify-center gap-1.5"
              >
                <IconSend className="w-3.5 h-3.5 text-primary" />
                <span>Recomendar a un amigo</span>
              </button>
            )}

            {onDelete && (
              <button
                type="button"
                disabled={submitting}
                onClick={handleDelete}
                className="w-full py-2.5 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                <IconClose className="w-3.5 h-3.5" />
                <span>Eliminar de mi biblioteca</span>
              </button>
            )}
          </div>
        )}

        {/* 2. ÁLBUM EN "POR ESCUCHAR" */}
        {currentStatus === 'to_listen' && mode === null && (
          <div className="space-y-2.5">
            {effectiveUserAlbum?.note && (
              <div className="p-2.5 rounded-xl bg-inputbg/50 border border-borderc text-xs text-muted">
                Nota guardada: <span className="text-main">{effectiveUserAlbum.note}</span>
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                setMode('listened');
                setActionError('');
              }}
              className="w-full py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold transition-colors flex items-center justify-center gap-1.5 shadow-xs"
            >
              <IconCheck className="w-4 h-4" />
              <span>Escuchado</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMode('to_listen_note');
                setActionError('');
              }}
              className="w-full py-2 rounded-xl bg-inputbg/50 hover:bg-cardhover border border-borderc text-muted hover:text-main text-xs font-medium transition-colors flex items-center justify-center gap-1.5"
            >
              <IconEdit className="w-3.5 h-3.5" />
              <span>Editar nota en Por escuchar</span>
            </button>

            {onDelete && (
              <button
                type="button"
                disabled={submitting}
                onClick={handleDelete}
                className="w-full py-2.5 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                <IconClose className="w-3.5 h-3.5" />
                <span>Eliminar de Por escuchar</span>
              </button>
            )}
          </div>
        )}

        {/* Sub-modo: Editar nota manteniendo el álbum en "Por escuchar" */}
        {currentStatus === 'to_listen' && mode === 'to_listen_note' && (
          <div className="space-y-3">
            <div>
              <label className="text-xs font-medium text-muted block mb-1.5">
                Nota o recordatorio en Por escuchar
              </label>
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Ej. Recomendado por..., escuchar con calma..."
                rows={3}
                className="w-full bg-inputbg border border-borderc rounded-xl p-2.5 text-xs text-main placeholder-muted focus:outline-none focus:border-primary resize-none"
              />
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setMode(null)}
                className="flex-1 py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
              >
                Volver
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleToListen(true)}
                className="flex-1 py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                {submitting ? <IconSpinner className="w-4 h-4" /> : <IconCheck className="w-4 h-4" />}
                <span>Guardar nota</span>
              </button>
            </div>
          </div>
        )}

        {/* 4. RECOMENDACIÓN PENDIENTE RECIBIDA */}
        {isPendingRec && mode === null && (
          <div className="space-y-2.5">
            <button
              type="button"
              disabled={submitting}
              onClick={handleQuickAcceptRecommendation}
              className="w-full py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              {submitting ? <IconSpinner className="w-4 h-4" /> : <IconCheck className="w-4 h-4" />}
              <span>¡Ya lo he escuchado!</span>
            </button>

            <button
              type="button"
              disabled={submitting}
              onClick={() => handleToListen(false)}
              className="w-full py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-main text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              <IconList className="w-3.5 h-3.5 text-primary" />
              <span>Añadir a Por escuchar</span>
            </button>

            {onDelete && (
              <button
                type="button"
                disabled={submitting}
                onClick={handleDelete}
                className="w-full py-2.5 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                <IconClose className="w-3.5 h-3.5" />
                <span>Descartar recomendación</span>
              </button>
            )}
          </div>
        )}

        {/* 5. ÁLBUM NUEVO */}
        {!currentStatus && !isPendingRec && mode === null && (
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => {
                setMode('listened');
                setActionError('');
              }}
              className="w-full py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold transition-colors flex items-center justify-center gap-1.5"
            >
              <IconCheck className="w-4 h-4" />
              <span>Escuchado</span>
            </button>

            <button
              type="button"
              disabled={submitting}
              onClick={() => handleToListen(false)}
              className="w-full py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-main text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              <IconList className="w-3.5 h-3.5 text-primary" />
              <span>Añadir a Por escuchar</span>
            </button>
          </div>
        )}

        {/* SUB-MODO: Formulario "Escuchado" */}
        {currentStatus !== 'listened' && mode === 'listened' && (
            <div className="space-y-3 pt-1 border-t border-borderc">
              <p className="text-xs font-bold text-main">
                Marcar álbum completo como Escuchado
              </p>
              {renderRatingAndNoteFields()}

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setMode(null)}
                  className="flex-1 py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
                >
                  Volver
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleSaveListened}
                  className="flex-1 py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {submitting ? (
                    <IconSpinner className="w-4 h-4" />
                  ) : (
                    <IconCheck className="w-4 h-4" />
                  )}
                  <span>Guardar en Escuchados</span>
                </button>
              </div>
            </div>
          )}

        {/* SUB-MODO: Recomendar a un amigo (solo si status === 'listened') */}
        {mode === 'recommend' && canRecommend && (
          <div className="space-y-3 pt-1 border-t border-borderc">
            <div>
              <label className="text-xs font-medium text-muted block mb-1.5">
                Elige a un amigo para recomendarle este álbum
              </label>
              <select
                value={selectedFriend}
                onChange={(e) => setSelectedFriend(e.target.value)}
                className="w-full bg-inputbg border border-borderc rounded-xl p-2.5 text-xs text-main focus:outline-none focus:border-primary"
              >
                <option value="">Selecciona un amigo...</option>
                {friends.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.display_name} (@{f.username})
                  </option>
                ))}
              </select>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setMode(null)}
                className="flex-1 py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
              >
                Volver
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={handleRecommend}
                className="flex-1 py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                {submitting ? (
                  <IconSpinner className="w-4 h-4" />
                ) : (
                  <IconSend className="w-3.5 h-3.5" />
                )}
                <span>Enviar recomendación</span>
              </button>
            </div>
          </div>
        )}
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}