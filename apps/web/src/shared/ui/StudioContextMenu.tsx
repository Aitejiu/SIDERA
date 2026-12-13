import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent
} from 'react';
import { createPortal } from 'react-dom';

import { isTopOverlay, pushOverlay, removeOverlay } from './overlayStack.js';

export interface StudioContextMenuItem {
  readonly key: string;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly note?: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly dividerBefore?: boolean;
  readonly onSelect: () => void;
}

export interface StudioContextMenuAnchor {
  readonly x: number;
  readonly y: number;
  readonly returnFocusEl?: HTMLElement | null;
}

export interface StudioContextMenuProps {
  readonly open: boolean;
  readonly anchor: StudioContextMenuAnchor | null;
  readonly ariaLabel: string;
  readonly items: readonly StudioContextMenuItem[];
  readonly onClose: () => void;
  readonly minWidth?: number;
}

const VIEWPORT_MARGIN = 8;
const VERTICAL_VIEWPORT_PADDING = 24;
const MAX_MENU_HEIGHT = 520;
const DEFAULT_MENU_WIDTH = 224;
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

function firstEnabledIndex(items: readonly StudioContextMenuItem[]): number {
  return items.findIndex((item) => item.disabled !== true);
}

/**
 * Computes a clamped viewport anchor from a keyboard trigger (`Shift+F10` or
 * `ContextMenu` key) on a focused element.
 */
export function openContextMenuFromKeyboard(
  event: ReactKeyboardEvent<HTMLElement>,
  onOpen: (anchor: StudioContextMenuAnchor) => void
): boolean {
  const isContextKey =
    event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
  if (!isContextKey) return false;
  event.preventDefault();
  event.stopPropagation();
  const target = event.currentTarget;
  const rect = target.getBoundingClientRect();
  onOpen({
    x: Math.round(rect.left + Math.min(rect.width * 0.5, 48)),
    y: Math.round(rect.bottom + 2),
    returnFocusEl: target
  });
  return true;
}

/**
 * Helper building unified desktop right-click + touch 500ms long-press +
 * keyboard Shift+F10/ContextMenu event handlers for any menu surface.
 */
export function useContextMenuTrigger<T>(
  onOpen: (payload: T, anchor: StudioContextMenuAnchor) => void
) {
  const timerRef = useRef<number | null>(null);
  const startPointRef = useRef<{ readonly x: number; readonly y: number } | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPointRef.current = null;
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  return useCallback(
    (payload: T, options?: { readonly allowInteractiveChild?: boolean }) => ({
      onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
        if (options?.allowInteractiveChild !== true) {
          const target = event.target as HTMLElement | null;
          if (target?.closest('input, textarea, [contenteditable="true"]')) return;
        }
        event.preventDefault();
        event.stopPropagation();
        const focusEl =
          (event.target as HTMLElement | null)?.closest<HTMLElement>(
            'button, [tabindex], tr, article, li'
          ) ?? event.currentTarget;
        onOpen(payload, {
          x: event.clientX,
          y: event.clientY,
          returnFocusEl: focusEl
        });
      },
      onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
        if (event.target !== event.currentTarget) {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        }
        openContextMenuFromKeyboard(event, (anchor) => onOpen(payload, anchor));
      },
      onTouchStart: (event: ReactTouchEvent<HTMLElement>) => {
        if (event.touches.length !== 1) {
          clearTimer();
          return;
        }
        const touch = event.touches[0]!;
        const x = touch.clientX;
        const y = touch.clientY;
        const returnFocusEl = event.currentTarget;
        clearTimer();
        startPointRef.current = { x, y };
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          startPointRef.current = null;
          onOpen(payload, { x, y, returnFocusEl });
        }, LONG_PRESS_MS);
      },
      onTouchMove: (event: ReactTouchEvent<HTMLElement>) => {
        if (timerRef.current === null || startPointRef.current === null) return;
        const touch = event.touches[0];
        if (touch === undefined) {
          clearTimer();
          return;
        }
        const dx = touch.clientX - startPointRef.current.x;
        const dy = touch.clientY - startPointRef.current.y;
        if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_TOLERANCE_PX) {
          clearTimer();
        }
      },
      onTouchEnd: clearTimer,
      onTouchCancel: clearTimer
    }),
    [clearTimer, onOpen]
  );
}

/**
 * Unified desktop-class context menu integrated with SIDERA's `overlayStack`.
 * Supports 4-edge viewport clamping, full arrow/Home/End/Enter/Space/Escape
 * keyboard navigation, focus restoration, and portal rendering above overflow
 * containers.
 */
export function StudioContextMenu({
  open,
  anchor,
  ariaLabel,
  items,
  onClose,
  minWidth = DEFAULT_MENU_WIDTH
}: StudioContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tokenRef = useRef<symbol>(Symbol('studio-context-menu'));
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;

  const [activeIndex, setActiveIndex] = useState<number>(() => firstEnabledIndex(items));
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  const [coords, setCoords] = useState<{ readonly left: number; readonly top: number }>({
    left: VIEWPORT_MARGIN,
    top: VIEWPORT_MARGIN
  });

  const isVisible = open && anchor !== null && items.length > 0;

  const closeMenu = useCallback((restoreFocus: boolean) => {
    const target = anchorRef.current?.returnFocusEl ?? null;
    onCloseRef.current();
    if (restoreFocus && target !== null && target.isConnected) {
      target.focus({ preventScroll: true });
      window.requestAnimationFrame(() => {
        if (target.isConnected && document.activeElement !== target) {
          target.focus({ preventScroll: true });
        }
      });
    }
  }, []);

  // Reset active index when menu opens or anchor changes
  useEffect(() => {
    if (!isVisible) return;
    setActiveIndex(firstEnabledIndex(items));
  }, [anchor?.x, anchor?.y, isVisible, items.length]);

  // Measure actual rendered menu dimensions and clamp within all 4 viewport edges
  useLayoutEffect(() => {
    if (!isVisible || anchor === null) return;
    const viewportW = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const viewportH = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const maxAllowedHeight = Math.min(MAX_MENU_HEIGHT, Math.max(120, viewportH - VERTICAL_VIEWPORT_PADDING));
    const measured = menuRef.current?.getBoundingClientRect();
    const width = measured && measured.width > 0 ? measured.width : minWidth;
    const dividerCount = items.reduce(
      (count, item, idx) => (item.dividerBefore === true && idx > 0 ? count + 1 : count),
      0
    );
    const estimatedHeight = Math.min(maxAllowedHeight, 12 + items.length * 30 + dividerCount * 9);
    const height =
      measured && measured.height > 0 ? Math.min(measured.height, maxAllowedHeight) : estimatedHeight;

    let left = anchor.x;
    let top = anchor.y;
    if (left + width + VIEWPORT_MARGIN > viewportW) {
      left = Math.max(VIEWPORT_MARGIN, viewportW - width - VIEWPORT_MARGIN);
    }
    if (left < VIEWPORT_MARGIN) {
      left = VIEWPORT_MARGIN;
    }
    if (top + height + VIEWPORT_MARGIN > viewportH) {
      const above = anchor.y - height;
      top =
        above >= VIEWPORT_MARGIN
          ? above
          : Math.max(VIEWPORT_MARGIN, viewportH - height - VIEWPORT_MARGIN);
    }
    if (top < VIEWPORT_MARGIN) {
      top = VIEWPORT_MARGIN;
    }
    setCoords({ left: Math.round(left), top: Math.round(top) });
  }, [anchor, isVisible, items, minWidth]);

  // Focus active item on open so screen readers and keyboard users land inside the menu
  useEffect(() => {
    if (!isVisible) return;
    const frame = window.requestAnimationFrame(() => {
      const idx = activeIndexRef.current;
      if (idx >= 0) {
        const el = itemRefs.current[idx];
        el?.focus({ preventScroll: true });
        el?.scrollIntoView?.({ block: 'nearest' });
      } else {
        menuRef.current?.focus({ preventScroll: true });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [anchor?.x, anchor?.y, isVisible]);

  // Register on overlayStack + document keyboard/pointer/scroll dismissal
  useEffect(() => {
    if (!isVisible) return;
    const token = tokenRef.current;
    pushOverlay(token);

    const enabledIndexes = () =>
      itemsRef.current.flatMap((item, index) => (item.disabled === true ? [] : [index]));

    const focusItem = (index: number) => {
      const el = itemRefs.current[index];
      el?.focus({ preventScroll: true });
      el?.scrollIntoView?.({ block: 'nearest' });
    };

    const move = (direction: 1 | -1) => {
      const indexes = enabledIndexes();
      if (indexes.length === 0) return;
      const current = activeIndexRef.current;
      const pos = indexes.indexOf(current);
      const nextIndex =
        pos < 0
          ? indexes[direction === 1 ? 0 : indexes.length - 1]!
          : indexes[(pos + direction + indexes.length) % indexes.length]!;
      setActiveIndex(nextIndex);
      focusItem(nextIndex);
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target !== null && menuRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isTopOverlay(token)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      }
      if (event.key === 'Tab') {
        closeMenu(false);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        move(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        move(-1);
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        const indexes = enabledIndexes();
        if (indexes.length > 0) {
          setActiveIndex(indexes[0]!);
          focusItem(indexes[0]!);
        }
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        const indexes = enabledIndexes();
        if (indexes.length > 0) {
          const last = indexes[indexes.length - 1]!;
          setActiveIndex(last);
          focusItem(last);
        }
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        const current = itemsRef.current[activeIndexRef.current];
        if (current === undefined || current.disabled === true) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        current.onSelect();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleScroll);

    return () => {
      removeOverlay(token);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleScroll);
    };
  }, [closeMenu, isVisible]);

  if (!isVisible) return null;

  const menu = (
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={ariaLabel}
      data-studio-context-menu="true"
      className="workbench-context-menu studio-context-menu"
      style={{
        left: coords.left,
        top: coords.top,
        minWidth,
        maxHeight: `min(calc(100vh - ${VERTICAL_VIEWPORT_PADDING}px), ${MAX_MENU_HEIGHT}px)`,
        background: 'var(--surface-raised)',
        borderColor: 'var(--control-border)',
        boxShadow: 'var(--shadow-menu)'
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item, index) => (
        <div key={item.key}>
          {item.dividerBefore === true && index > 0 ? (
            <div
              role="separator"
              className="studio-context-menu__sep"
              style={{ height: 1, margin: '4px 6px', background: 'var(--line)' }}
            />
          ) : null}
          <button
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
            type="button"
            role="menuitem"
            tabIndex={index === activeIndex ? 0 : -1}
            className={`workbench-context-menu__item studio-context-menu__item${
              index === activeIndex ? ' is-active' : ''
            }${item.disabled === true ? ' is-disabled' : ''}${
              item.danger === true ? ' row-menu__item--danger' : ''
            }`}
            aria-disabled={item.disabled === true || undefined}
            onPointerMove={() => {
              if (item.disabled !== true) setActiveIndex(index);
            }}
            onClick={(event) => {
              event.stopPropagation();
              if (item.disabled === true) return;
              onClose();
              item.onSelect();
            }}
          >
            {item.icon !== undefined ? (
              <span
                className="studio-context-menu__icon"
                aria-hidden="true"
                style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}
              >
                {item.icon}
              </span>
            ) : null}
            <span
              className="studio-context-menu__label"
              style={{
                flex: '1 1 auto',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              {item.label}
            </span>
            {item.note !== undefined ? (
              <span className="workbench-context-menu__note">{item.note}</span>
            ) : null}
          </button>
        </div>
      ))}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(menu, document.body) : menu;
}
