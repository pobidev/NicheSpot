import { useState, useEffect } from 'react';
import { IconMusic, IconDisc, IconList, IconStar, IconCheck } from './Icons';
import { formatStars } from './StarRating';

export function AlbumCover({
  src,
  alt = '',
  className = 'w-12 h-12 rounded-lg',
  imgClassName = '',
  iconSize = 'w-5 h-5',
  showTitleFallback = false,
}) {
  const [status, setStatus] = useState(src ? 'loading' : 'error');

  useEffect(() => {
    setStatus(src ? 'loading' : 'error');
  }, [src]);

  return (
    <div className={`relative overflow-hidden bg-inputbg select-none ${className}`}>
      {/* Skeleton animado mientras descarga la portada */}
      {status === 'loading' && (
        <div className="absolute inset-0 cover-shimmer bg-inputbg flex items-center justify-center">
          <IconDisc className={`${iconSize} text-muted/40 animate-spin motion-reduce:animate-none`} style={{ animationDuration: '4s' }} />
        </div>
      )}

      {/* Fallback estilizado tipo vinilo si no existe portada o falla */}
      {status === 'error' ? (
        <div className="w-full h-full bg-gradient-to-br from-primarysubtle via-inputbg to-card border border-borderc/40 flex flex-col items-center justify-center p-2 text-center">
          <div className="w-9 h-9 rounded-full bg-card/80 border border-primary/25 flex items-center justify-center text-primarytext shadow-sm">
            <IconDisc className={iconSize} />
          </div>
          {showTitleFallback && alt && (
            <span className="mt-1.5 text-[10px] font-semibold text-muted line-clamp-2 leading-tight px-1">
              {alt}
            </span>
          )}
        </div>
      ) : (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('error')}
          className={`w-full h-full object-cover transition-all duration-300 ${
            status === 'loaded' ? 'opacity-100 scale-100' : 'opacity-0 scale-[1.03]'
          } ${imgClassName}`}
        />
      )}
    </div>
  );
}

export default function AlbumCard({
  album,
  onClick,
  compact,
  rightContent = null,
  quickActions = null,
  showRating = true,
  className = '',
  style,
}) {
  if (compact) {
    return (
      <div
        onClick={onClick}
        style={style}
        className={`group flex items-center gap-3 p-2.5 rounded-xl bg-card hover:bg-cardhover border border-borderc/60 hover:border-primary/50 cursor-pointer active:scale-[0.98] transition-all duration-200 ease-out shadow-sm hover:shadow-md ${className}`}
      >
        <AlbumCover
          src={album.cover_url}
          alt={album.title}
          className="w-12 h-12 rounded-lg flex-shrink-0"
          imgClassName="group-hover:scale-105"
          iconSize="w-5 h-5"
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-main truncate leading-tight group-hover:text-primarytext transition-colors">
            {album.title}
          </p>
          <p className="text-xs text-muted truncate mt-0.5">
            {album.artist}{album.year ? ` · ${album.year}` : ''}
          </p>
          {album.matched_track && (
            <p className="text-[11px] text-primarytext truncate mt-1 flex items-center gap-1 font-medium">
              <IconMusic className="w-3 h-3 flex-shrink-0" />
              <span>{album.matched_track}</span>
            </p>
          )}
        </div>
        {rightContent}
      </div>
    );
  }

  return (
    <div
      onClick={onClick}
      style={style}
      className={`bg-card border border-borderc/60 rounded-xl overflow-hidden shadow-sm hover:shadow-md hover:-translate-y-0.5 hover:border-primary/50 active:scale-[0.97] active:translate-y-0 cursor-pointer transition-all duration-200 ease-out flex flex-col group ${className}`}
    >
      <div className="relative aspect-square w-full bg-inputbg overflow-hidden">
        <AlbumCover
          src={album.cover_url}
          alt={album.title}
          className="w-full h-full"
          imgClassName="group-hover:scale-105"
          iconSize="w-7 h-7"
          showTitleFallback
        />
        {showRating && album.rating != null && (
          <div className="absolute top-1.5 left-1.5 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-black/75 backdrop-blur-md text-white text-[10px] font-bold shadow-sm border border-white/10">
            <IconStar className="w-2.5 h-2.5 text-primarylight fill-current" />
            <span className="tabular-nums">{formatStars(album.rating)}</span>
          </div>
        )}
        {quickActions && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute bottom-1.5 right-1.5 flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity duration-150 z-10"
          >
            {quickActions.onToListen && quickActions.status !== 'to_listen' && quickActions.status !== 'listened' && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  quickActions.onToListen(album);
                }}
                title="Añadir a Por escuchar"
                aria-label="Añadir a Por escuchar"
                className="w-7 h-7 rounded-lg bg-black/80 hover:bg-primary text-white backdrop-blur-md border border-white/15 flex items-center justify-center transition-colors shadow-md active:scale-90"
              >
                <IconList className="w-3.5 h-3.5" />
              </button>
            )}
            {quickActions.onRate && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  quickActions.onRate(album);
                }}
                title={quickActions.status === 'listened' ? 'Editar puntuación' : 'Marcar escuchado y puntuar'}
                aria-label="Puntuar álbum"
                className="w-7 h-7 rounded-lg bg-black/80 hover:bg-primary text-white backdrop-blur-md border border-white/15 flex items-center justify-center transition-colors shadow-md active:scale-90"
              >
                {quickActions.status === 'listened' ? (
                  <IconCheck className="w-3.5 h-3.5 text-primarylight" />
                ) : (
                  <IconStar className="w-3.5 h-3.5 text-primarylight" />
                )}
              </button>
            )}
          </div>
        )}
        {album.matched_track && (
          <div className="absolute bottom-1.5 inset-x-1.5 bg-black/85 backdrop-blur-sm text-white text-[10px] px-1.5 py-0.5 rounded truncate flex items-center gap-1">
            <IconMusic className="w-2.5 h-2.5 flex-shrink-0 text-primarylight" />
            <span className="truncate">{album.matched_track}</span>
          </div>
        )}
      </div>
      <div className="p-3 flex-1 flex flex-col justify-between">
        <p className="font-semibold text-xs text-main line-clamp-1 leading-snug group-hover:text-primarytext transition-colors">
          {album.title}
        </p>
        <p className="text-[11px] text-muted truncate mt-0.5">
          {album.artist}{album.year ? ` · ${album.year}` : ''}
        </p>
      </div>
    </div>
  );
}