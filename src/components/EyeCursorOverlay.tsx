import type { EyeCursorState } from '@/hooks/useEyeTracking';

interface EyeCursorOverlayProps {
  active: boolean;
  cursor: EyeCursorState;
}

const RING_RADIUS = 20;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export default function EyeCursorOverlay({ active, cursor }: EyeCursorOverlayProps) {
  if (!active || !cursor.visible) return null;

  const dashOffset = RING_CIRCUMFERENCE * (1 - cursor.dwellProgress);
  const secondsLeft = Math.max(0.1, 1 - cursor.dwellProgress).toFixed(1);

  return (
    <div
      data-eye-ignore="true"
      className="pointer-events-none fixed inset-0 z-[9999] overflow-hidden"
      aria-hidden="true"
    >
      {/* Highlight box around hovered clickable element */}
      {cursor.targetRect && (
        <div
          className="fixed rounded-xl border-2 border-emerald-500/80 bg-emerald-400/10 transition-all duration-100"
          style={{
            left: cursor.targetRect.left - 4,
            top: cursor.targetRect.top - 4,
            width: cursor.targetRect.width + 8,
            height: cursor.targetRect.height + 8,
          }}
        />
      )}

      {/* Click confirmation ripple */}
      {cursor.clickRipple && (
        <div
          key={cursor.clickRipple.id}
          className="fixed -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full border-4 border-emerald-400 bg-emerald-400/30"
          style={{
            left: cursor.clickRipple.x,
            top: cursor.clickRipple.y,
            width: 54,
            height: 54,
          }}
        />
      )}

      {/* Main eye gaze cursor + 3-second circular dwell progress */}
      <div
        className="fixed -translate-x-1/2 -translate-y-1/2"
        style={{
          left: cursor.x,
          top: cursor.y,
        }}
      >
        <div className="relative flex h-12 w-12 items-center justify-center">
          <svg className="h-12 w-12 -rotate-90 drop-shadow-md" viewBox="0 0 48 48">
            <circle
              cx="24"
              cy="24"
              r={RING_RADIUS}
              fill="rgba(2, 132, 199, 0.14)"
              stroke="rgba(255, 255, 255, 0.75)"
              strokeWidth="3"
            />
            {cursor.dwellProgress > 0 && (
              <circle
                cx="24"
                cy="24"
                r={RING_RADIUS}
                fill="none"
                stroke="#10b981"
                strokeWidth="3.5"
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
              />
            )}
          </svg>

          {/* Center dot / countdown */}
          <span
            className={`absolute flex h-6 w-6 items-center justify-center rounded-full text-[9px] font-extrabold text-white shadow ${
              cursor.dwellProgress > 0
                ? 'bg-emerald-500'
                : cursor.calibrating
                  ? 'animate-pulse bg-amber-500'
                  : 'bg-primary-600'
            }`}
          >
            {cursor.dwellProgress > 0 ? secondsLeft : ''}
          </span>
        </div>

        {/* Floating label under eye cursor */}
        {(cursor.calibrating || cursor.targetLabel) && (
          <div className="mt-0.5 whitespace-nowrap rounded-full bg-slate-900/90 px-2.5 py-0.5 text-center text-[10px] font-semibold text-white shadow">
            {cursor.calibrating
              ? 'To‘g‘riga qarang (moslanmoqda)...'
              : cursor.dwellProgress > 0
                ? `${cursor.targetLabel} (${secondsLeft}s)`
                : cursor.targetLabel}
          </div>
        )}
      </div>
    </div>
  );
}
