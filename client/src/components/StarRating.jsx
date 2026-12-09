import { useState, useId } from 'react';

const STAR_PATH =
  'M12 2.25l2.92 5.92 6.53.95-4.73 4.61 1.12 6.51L12 17.16l-5.84 3.08 1.12-6.51-4.73-4.61 6.53-.95L12 2.25z';

/**
 * Converts internal 1..10 integer rating to 0.5..5.0 star scale.
 */
export function ratingToStars(rating) {
  if (rating == null || rating === '') return null;
  const n = Number(rating);
  if (!Number.isFinite(n) || n < 1 || n > 10) return null;
  return n / 2;
}

/**
 * Formats internal 1..10 rating as clean star string ("4.5", "5", "0.5").
 */
export function formatStars(rating) {
  const stars = ratingToStars(rating);
  if (stars == null) return '—';
  return Number.isInteger(stars) ? String(stars) : stars.toFixed(1);
}

/**
 * Computes average star rating ("4.3" or "—") from an array of items with 1..10 ratings.
 */
export function formatAvgStars(ratingSum, ratedCount) {
  if (!ratedCount || ratedCount <= 0) return '—';
  return (ratingSum / ratedCount / 2).toFixed(2).replace(/\.?0+$/, '');
}

function StarGlyph({ fill = 'empty', sizeClass = 'w-4 h-4', pop = false }) {
  const clipId = useId();
  return (
    <svg
      viewBox="0 0 24 24"
      className={`${sizeClass} flex-shrink-0 transition-transform duration-150 ${pop ? 'animate-star-pop' : ''}`}
      aria-hidden="true"
    >
      {/* Base empty star */}
      <path
        d={STAR_PATH}
        className="fill-borderc/45 stroke-borderc/70"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      {fill === 'full' && (
        <path
          d={STAR_PATH}
          className="fill-primary stroke-primary"
          strokeWidth="1.25"
          strokeLinejoin="round"
        />
      )}
      {fill === 'half' && (
        <>
          <defs>
            <clipPath id={clipId}>
              <rect x="0" y="0" width="12" height="24" />
            </clipPath>
          </defs>
          <path
            d={STAR_PATH}
            clipPath={`url(#${clipId})`}
            className="fill-primary stroke-primary"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  );
}

/**
 * Compact read-only star display (Letterboxd-style half stars).
 */
export function StarRatingDisplay({
  rating,
  size = 'sm',
  showValue = false,
  className = '',
}) {
  const stars = ratingToStars(rating);
  if (stars == null) return null;

  const sizeClass =
    size === 'xs' ? 'w-3 h-3' : size === 'md' ? 'w-5 h-5' : 'w-3.5 h-3.5';

  return (
    <span
      className={`inline-flex items-center gap-0.5 ${className}`}
      title={`${formatStars(rating)} de 5 estrellas`}
      aria-label={`${formatStars(rating)} de 5 estrellas`}
    >
      {[1, 2, 3, 4, 5].map((idx) => {
        const fill =
          stars >= idx ? 'full' : stars >= idx - 0.5 ? 'half' : 'empty';
        return <StarGlyph key={idx} fill={fill} sizeClass={sizeClass} />;
      })}
      {showValue && (
        <span className="ml-1 text-[11px] font-bold text-primarytext tabular-nums">
          {formatStars(rating)}
        </span>
      )}
    </span>
  );
}

/**
 * Interactive 0.5..5★ Letterboxd-style selector backed by 1..10 integer ratings.
 */
export function StarRatingInput({ value, onChange }) {
  const [hoverVal, setHoverVal] = useState(null);
  const [poppedStar, setPoppedStar] = useState(null);

  const numericValue = value != null && value !== '' ? Number(value) : null;
  const activeVal = hoverVal != null ? hoverVal : numericValue;
  const displayStars = activeVal != null ? activeVal / 2 : 0;

  const handleSelect = (val, starIdx) => {
    const next = numericValue === val ? null : val;
    onChange(next);
    setPoppedStar(starIdx);
    setTimeout(() => setPoppedStar((prev) => (prev === starIdx ? null : prev)), 260);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      onChange(Math.min(10, (numericValue || 0) + 1));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (!numericValue || numericValue <= 1) onChange(null);
      else onChange(numericValue - 1);
    } else if (e.key === 'Backspace' || e.key === 'Delete' || e.key === '0') {
      e.preventDefault();
      onChange(null);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted">
          Puntuación (0.5 a 5★)
        </span>
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold text-primarytext tabular-nums min-w-[3.25rem] text-right">
            {activeVal != null ? `${formatStars(activeVal)} ★` : 'Sin nota'}
          </span>
          {numericValue != null && (
            <button
              type="button"
              onClick={() => onChange(null)}
              className="text-[11px] font-medium text-muted hover:text-main transition-colors px-1.5 py-0.5 rounded-md bg-inputbg border border-borderc/60"
            >
              Quitar
            </button>
          )}
        </div>
      </div>

      <div
        role="slider"
        tabIndex={0}
        aria-label="Puntuación en estrellas"
        aria-valuemin={0}
        aria-valuemax={5}
        aria-valuenow={numericValue ? numericValue / 2 : 0}
        onKeyDown={handleKeyDown}
        onMouseLeave={() => setHoverVal(null)}
        className="flex items-center justify-between gap-1 px-3 py-2.5 rounded-xl bg-inputbg/80 border border-borderc/70 focus:outline-none focus:ring-2 focus:ring-primary/50"
      >
        <div className="flex items-center gap-1.5 sm:gap-2">
          {[1, 2, 3, 4, 5].map((starIdx) => {
            const leftVal = starIdx * 2 - 1; // 0.5, 1.5, ...
            const rightVal = starIdx * 2; // 1.0, 2.0, ...
            const fill =
              displayStars >= starIdx
                ? 'full'
                : displayStars >= starIdx - 0.5
                ? 'half'
                : 'empty';

            return (
              <div
                key={starIdx}
                className="relative w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center group"
              >
                <StarGlyph
                  fill={fill}
                  sizeClass="w-8 h-8 sm:w-9 sm:h-9 group-hover:scale-110"
                  pop={poppedStar === starIdx}
                />
                {/* Left half (0.5) */}
                <button
                  type="button"
                  aria-label={`${leftVal / 2} estrellas`}
                  onMouseEnter={() => setHoverVal(leftVal)}
                  onFocus={() => setHoverVal(leftVal)}
                  onBlur={() => setHoverVal(null)}
                  onClick={() => handleSelect(leftVal, starIdx)}
                  className="absolute inset-y-0 left-0 w-1/2 cursor-pointer focus:outline-none"
                />
                {/* Right half (1.0) */}
                <button
                  type="button"
                  aria-label={`${rightVal / 2} estrellas`}
                  onMouseEnter={() => setHoverVal(rightVal)}
                  onFocus={() => setHoverVal(rightVal)}
                  onBlur={() => setHoverVal(null)}
                  onClick={() => handleSelect(rightVal, starIdx)}
                  className="absolute inset-y-0 right-0 w-1/2 cursor-pointer focus:outline-none"
                />
              </div>
            );
          })}
        </div>

        <span className="text-[11px] text-muted hidden sm:inline">
          {activeVal == null
            ? 'Pulsa media o entera'
            : activeVal >= 9
            ? 'Obra maestra'
            : activeVal >= 7
            ? 'Muy bueno'
            : activeVal >= 5
            ? 'Entretenido'
            : 'Flojo'}
        </span>
      </div>
    </div>
  );
}

export default StarRatingDisplay;
