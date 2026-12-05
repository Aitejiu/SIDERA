import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

export interface PaneResizeHandleProps {
  readonly orientation?: 'vertical' | 'horizontal';
  readonly invertDelta?: boolean;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly defaultValue: number;
  readonly step?: number;
  readonly label: string;
  readonly controlsId?: string;
  readonly className?: string;
  readonly onChange: (next: number) => void;
  readonly onReset?: () => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function PaneResizeHandle({
  orientation = 'vertical',
  invertDelta = false,
  value,
  min,
  max,
  defaultValue,
  step = 16,
  label,
  controlsId,
  className = '',
  onChange,
  onReset
}: PaneResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const dragStateRef = useRef<{
    readonly pointerId: number;
    readonly startAxis: number;
    readonly startValue: number;
  } | null>(null);

  const commitValue = useCallback(
    (nextRaw: number) => {
      const clamped = clamp(nextRaw, min, max);
      const rounded = step < 1 ? Math.round(clamped * 100) / 100 : Math.round(clamped);
      onChange(rounded);
    },
    [max, min, onChange, step]
  );

  useEffect(() => {
    if (!dragging) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = orientation === 'vertical' ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [dragging, orientation]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startAxis = orientation === 'vertical' ? event.clientX : event.clientY;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startAxis,
      startValue: value
    };
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // jsdom or synthetic pointer events may not support pointer capture.
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const axis = orientation === 'vertical' ? event.clientX : event.clientY;
    const delta = (axis - state.startAxis) * (invertDelta ? -1 : 1);
    commitValue(state.startValue + delta);
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic capture release failures.
    }
  };

  const handleDoubleClick = () => {
    if (onReset) {
      onReset();
    } else {
      commitValue(defaultValue);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const directionSign = invertDelta ? -1 : 1;
    if (orientation === 'vertical') {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        commitValue(value - step * directionSign);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        commitValue(value + step * directionSign);
      } else if (event.key === 'Home') {
        event.preventDefault();
        commitValue(min);
      } else if (event.key === 'End') {
        event.preventDefault();
        commitValue(max);
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      commitValue(value - step * directionSign);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      commitValue(value + step * directionSign);
    } else if (event.key === 'Home') {
      event.preventDefault();
      commitValue(min);
    } else if (event.key === 'End') {
      event.preventDefault();
      commitValue(max);
    }
  };

  const displayNow = step < 1 ? Math.round(value * 100) : Math.round(value);
  const displayMin = step < 1 ? Math.round(min * 100) : Math.round(min);
  const displayMax = step < 1 ? Math.round(max * 100) : Math.round(max);

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={label}
      aria-controls={controlsId}
      aria-valuemin={displayMin}
      aria-valuemax={displayMax}
      aria-valuenow={displayNow}
      title={`${label}（拖拽或方向键调整，双击重置）`}
      className={`pane-resize-handle pane-resize-handle--${orientation}${dragging ? ' is-dragging' : ''}${className ? ` ${className}` : ''}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
    />
  );
}
