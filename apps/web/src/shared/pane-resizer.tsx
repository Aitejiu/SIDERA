import * as React from 'react';

export function clampPaneSize(value: number, min: number, max: number): number {
  const upper = Math.max(min, max);
  return Math.min(upper, Math.max(min, Math.round(Number.isFinite(value) ? value : min)));
}

export function readStoredPaneSize(
  storageKey: string,
  fallback: number,
  min: number,
  max: number
): number {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clampPaneSize(parsed, min, max);
    }
  } catch {
    // Storage can be unavailable in hardened or embedded browsers.
  }
  return clampPaneSize(fallback, min, max);
}

export function storePaneSize(storageKey: string, value: number): void {
  try {
    window.localStorage.setItem(storageKey, String(Math.round(value)));
  } catch {
    // Best-effort persistence.
  }
}

export function usePersistedPaneSize(
  storageKey: string,
  fallback: number,
  min: number,
  max: number
): readonly [number, (next: number) => void] {
  const [size, setSizeState] = React.useState<number>(() =>
    readStoredPaneSize(storageKey, fallback, min, max)
  );
  const setSize = React.useCallback(
    (next: number) => {
      const clamped = clampPaneSize(next, min, max);
      setSizeState(clamped);
      storePaneSize(storageKey, clamped);
    },
    [storageKey, min, max]
  );
  React.useEffect(() => {
    setSizeState((previous) => {
      const clamped = clampPaneSize(previous, min, max);
      return clamped === previous ? previous : clamped;
    });
  }, [min, max]);
  return [size, setSize] as const;
}

export interface PaneResizerProps {
  readonly orientation: 'vertical' | 'horizontal';
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly onChange: (next: number) => void;
  readonly defaultValue?: number;
  readonly invert?: boolean;
  readonly storageKey?: string;
  readonly ariaLabel: string;
  readonly className?: string;
  readonly step?: number;
}

export function PaneResizer(props: PaneResizerProps): React.ReactElement {
  const [dragging, setDragging] = React.useState(false);
  const step = props.step ?? 16;
  const max = Math.max(props.min, props.max);
  const dragStartRef = React.useRef<{
    readonly x: number;
    readonly y: number;
    readonly value: number;
  } | null>(null);

  React.useEffect(() => {
    if (!dragging) return;
    const onMouseMove = (event: MouseEvent) => {
      const delta = props.orientation === 'vertical' ? event.clientX : event.clientY;
      const start = dragStartRef.current;
      if (!start) return;
      const rawDelta = delta - (props.orientation === 'vertical' ? start.x : start.y);
      const signed = props.invert === true ? -rawDelta : rawDelta;
      const next = clampPaneSize(start.value + signed, props.min, max);
      props.onChange(next);
      if (props.storageKey) storePaneSize(props.storageKey, next);
    };
    const onMouseUp = () => {
      setDragging(false);
    };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    return () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };
  }, [dragging, props.orientation, props.invert, props.min, max, props.onChange, props.storageKey]);

  const adjust = (delta: number): void => {
    const signed = props.invert === true ? -delta : delta;
    const next = clampPaneSize(props.value + signed, props.min, max);
    props.onChange(next);
    if (props.storageKey) storePaneSize(props.storageKey, next);
  };

  return (
    <div
      className={`pane-resizer pane-resizer-${props.orientation} ${dragging ? 'dragging' : ''} ${
        props.className ?? ''
      }`}
      role="separator"
      tabIndex={0}
      aria-orientation={props.orientation}
      aria-label={props.ariaLabel}
      aria-valuenow={Math.round(props.value)}
      aria-valuemin={props.min}
      aria-valuemax={Math.round(max)}
      data-testid={`pane-resizer-${props.orientation}`}
      onMouseDown={(event) => {
        event.preventDefault();
        dragStartRef.current = {
          x: event.clientX,
          y: event.clientY,
          value: props.value
        };
        setDragging(true);
      }}
      onDoubleClick={() => {
        if (props.defaultValue !== undefined) {
          const reset = clampPaneSize(props.defaultValue, props.min, max);
          props.onChange(reset);
          if (props.storageKey) storePaneSize(props.storageKey, reset);
        }
      }}
      onKeyDown={(event) => {
        const decrementKey = props.orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp';
        const incrementKey = props.orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown';
        if (event.key === decrementKey) {
          event.preventDefault();
          adjust(-(event.shiftKey ? step * 2 : step));
        } else if (event.key === incrementKey) {
          event.preventDefault();
          adjust(event.shiftKey ? step * 2 : step);
        } else if (event.key === 'Home') {
          event.preventDefault();
          props.onChange(props.min);
          if (props.storageKey) storePaneSize(props.storageKey, props.min);
        } else if (event.key === 'End') {
          event.preventDefault();
          props.onChange(max);
          if (props.storageKey) storePaneSize(props.storageKey, max);
        }
      }}
    />
  );
}
