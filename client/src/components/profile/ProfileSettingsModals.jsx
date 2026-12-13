import { createPortal } from 'react-dom';
import { AlbumCover } from '../AlbumCard';
import UserAvatar from '../UserAvatar';
import { IconCheck, IconClose, IconSearch, IconSpinner } from '../Icons';

const PRIVACY_OPTIONS = [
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
];

export function AvatarModal({
  open,
  onClose,
  avatarDraft,
  setAvatarDraft,
  avatarError,
  currentAvatar,
  savingAvatar,
  avatarFileInputRef,
  onFileSelected,
  onSave,
  displayName,
  username,
}) {
  if (!open) return null;

  return createPortal(
    <div
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
    >
      <div className="relative bg-card border border-borderc rounded-2xl w-full max-w-sm p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-main">Foto de perfil</h3>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-full bg-inputbg hover:bg-cardhover text-muted hover:text-main flex items-center justify-center"
          >
            <IconClose className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-col items-center gap-3">
          <UserAvatar
            src={avatarDraft || null}
            name={displayName}
            username={username}
            className="w-20 h-20 text-2xl"
          />

          <input
            ref={avatarFileInputRef}
            type="file"
            accept="image/*"
            onChange={onFileSelected}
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
              onClick={() => onSave(null)}
              className="px-3 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-xs font-semibold"
            >
              Quitar
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={savingAvatar}
            onClick={() => onSave(avatarDraft)}
            className="flex-1 py-2 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold flex items-center justify-center gap-1 disabled:opacity-50"
          >
            {savingAvatar ? <IconSpinner className="w-3.5 h-3.5" /> : null}
            <span>Guardar</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function FavoritesModal({
  open,
  onClose,
  maxFavorites,
  draftFavIds,
  setDraftFavIds,
  favSearchQuery,
  setFavSearchQuery,
  filteredFavoriteCandidates,
  toggleDraftFavorite,
  savingFavorites,
  onSave,
}) {
  if (!open) return null;

  return createPortal(
    <div
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
    >
      <div className="relative bg-card border border-borderc rounded-2xl w-full max-w-md max-h-[85dvh] flex flex-col p-5 space-y-3 shadow-2xl">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-main">Álbumes Favoritos</h3>
            <p className="text-[11px] text-muted">
              Selecciona hasta {maxFavorites} álbumes escuchados ({draftFavIds.length}/{maxFavorites})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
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
              const atLimit = !isSelected && draftFavIds.length >= maxFavorites;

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
            onClick={onClose}
            className="flex-1 py-2 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={savingFavorites}
            onClick={onSave}
            className="flex-1 py-2 rounded-xl bg-primary hover:bg-primaryhover text-white text-xs font-bold flex items-center justify-center gap-1 disabled:opacity-50"
          >
            {savingFavorites ? <IconSpinner className="w-3.5 h-3.5" /> : null}
            <span>Guardar ({draftFavIds.length})</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function ThemeModal({ open, onClose, theme, setTheme, darkThemes, lightThemes }) {
  if (!open) return null;

  return createPortal(
    <div
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
    >
      <div className="relative bg-card border border-borderc rounded-2xl w-full max-w-md max-h-[85dvh] overflow-y-auto p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-main">Elige un tema</h3>
          <button
            type="button"
            onClick={onClose}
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
                    <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: t.color }} />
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
                    <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: t.color }} />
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
  );
}

export function PrivacyModal({
  open,
  onClose,
  privacyDraft,
  setPrivacyDraft,
  savingPrivacy,
  onSave,
}) {
  if (!open) return null;

  return createPortal(
    <div
      onClick={(e) => e.target === e.currentTarget && onClose()}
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
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-inputbg hover:bg-cardhover text-muted hover:text-main flex items-center justify-center"
          >
            <IconClose className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-2">
          {PRIVACY_OPTIONS.map((opt) => {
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
            onClick={onClose}
            className="flex-1 py-2.5 rounded-xl bg-inputbg hover:bg-cardhover border border-borderc text-xs text-muted font-semibold"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={savingPrivacy}
            onClick={onSave}
            className="flex-1 py-2.5 rounded-xl bg-primary hover:bg-primaryhover text-onprimary text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
          >
            {savingPrivacy ? <IconSpinner className="w-3.5 h-3.5" /> : null}
            <span>Guardar cambios</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
