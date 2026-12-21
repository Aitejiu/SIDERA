import * as React from 'react';

export interface ContextMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: React.ReactNode;
  readonly shortcut?: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
  readonly onSelect?: () => void;
}

export interface OpenContextMenuOptions {
  readonly x: number;
  readonly y: number;
  readonly items: readonly ContextMenuItem[];
  readonly ariaLabel?: string;
}

interface ContextMenuState extends OpenContextMenuOptions {
  readonly id: number;
}

type ContextMenuListener = (state: ContextMenuState | null) => void;

const listeners = new Set<ContextMenuListener>();
let activeMenu: ContextMenuState | null = null;
let nextMenuId = 0;

export function openContextMenu(options: OpenContextMenuOptions): void {
  if (options.items.length === 0) return;
  const state: ContextMenuState = { ...options, id: (nextMenuId += 1) };
  activeMenu = state;
  for (const listener of [...listeners]) listener(state);
}

export function closeContextMenu(): void {
  if (activeMenu === null) return;
  activeMenu = null;
  for (const listener of [...listeners]) listener(null);
}

export function ContextMenuHost(): React.ReactElement | null {
  const [state, setState] = React.useState<ContextMenuState | null>(activeMenu);
  const [activeIndex, setActiveIndex] = React.useState(0);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const previousFocusRef = React.useRef<Element | null>(null);

  React.useEffect(() => {
    const listener: ContextMenuListener = (next) => {
      if (next) previousFocusRef.current = document.activeElement;
      setState(next);
      if (next) {
        const firstEnabled = next.items.findIndex((item) => !item.disabled);
        setActiveIndex(Math.max(0, firstEnabled));
      }
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const close = React.useCallback((restoreFocus: boolean) => {
    const target = previousFocusRef.current;
    previousFocusRef.current = null;
    closeContextMenu();
    if (restoreFocus && target instanceof HTMLElement) {
      try {
        target.focus();
      } catch {
        // Ignore focus restoration errors in detached trees.
      }
    }
  }, []);

  React.useEffect(() => {
    if (!state) return;
    const menu = menuRef.current;
    if (menu) {
      try {
        menu.focus();
      } catch {
        // Best-effort focus.
      }
    }
    const onPointerDown = (event: MouseEvent | TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        close(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const enabled = state.items
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => !item.disabled);
        if (enabled.length === 0) return;
        const current = enabled.findIndex(({ index }) => index === activeIndex);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const next =
          current < 0
            ? delta > 0
              ? 0
              : enabled.length - 1
            : (current + delta + enabled.length) % enabled.length;
        setActiveIndex(enabled[next]!.index);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const item = state.items[activeIndex];
        if (item && !item.disabled) {
          close(true);
          item.onSelect?.();
        }
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [state, activeIndex, close]);

  if (!state) return null;
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 768;
  const estimatedWidth = 248;
  const estimatedHeight = Math.min(
    viewportHeight - 16,
    state.items.length * 34 + state.items.filter((item) => item.separatorBefore).length * 9 + 16
  );
  const left = Math.max(8, Math.min(state.x, viewportWidth - estimatedWidth - 8));
  const top = Math.max(8, Math.min(state.y, viewportHeight - estimatedHeight - 8));

  const selectItem = (item: ContextMenuItem): void => {
    if (item.disabled) return;
    close(true);
    item.onSelect?.();
  };

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      aria-label={state.ariaLabel ?? '上下文菜单'}
      tabIndex={-1}
      data-testid="context-menu"
      style={{ left, top, width: estimatedWidth }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {state.items.map((item, index) => (
        <React.Fragment key={item.id}>
          {item.separatorBefore ? <div className="context-menu-separator" role="separator" /> : null}
          <button
            type="button"
            role="menuitem"
            className={`context-menu-item ${index === activeIndex ? 'active' : ''} ${
              item.danger ? 'danger' : ''
            }`}
            aria-disabled={item.disabled ? true : undefined}
            disabled={item.disabled}
            onMouseEnter={() => {
              if (!item.disabled) setActiveIndex(index);
            }}
            onClick={() => selectItem(item)}
          >
            <span className="context-menu-icon" aria-hidden="true">
              {item.icon}
            </span>
            <span className="context-menu-label">{item.label}</span>
            {item.shortcut ? <span className="context-menu-shortcut">{item.shortcut}</span> : null}
          </button>
        </React.Fragment>
      ))}
    </div>
  );
}

export interface ContextMenuTargetHandlers {
  readonly onContextMenu: (event: React.MouseEvent<HTMLElement>) => void;
  readonly onTouchStart: (event: React.TouchEvent<HTMLElement>) => void;
  readonly onTouchEnd: (event: React.TouchEvent<HTMLElement>) => void;
  readonly onTouchMove: (event: React.TouchEvent<HTMLElement>) => void;
  readonly onTouchCancel: (event: React.TouchEvent<HTMLElement>) => void;
  readonly onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

/**
 * Binds pointer, touch (500ms long press) and keyboard ContextMenu/Shift+F10 menu triggers.
 */
export function useContextMenuTarget(
  items: readonly ContextMenuItem[],
  ariaLabel?: string
): ContextMenuTargetHandlers {
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressPointRef = React.useRef<{ x: number; y: number } | null>(null);
  const manualOpenRef = React.useRef(false);

  const clearLongPress = React.useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    longPressPointRef.current = null;
  }, []);

  React.useEffect(() => clearLongPress, [clearLongPress]);

  const openAt = React.useCallback(
    (x: number, y: number) => {
      openContextMenu({
        x,
        y,
        items,
        ...(ariaLabel ? { ariaLabel } : {})
      });
    },
    [items, ariaLabel]
  );

  return {
    onContextMenu(event) {
      event.preventDefault();
      event.stopPropagation();
      openAt(event.clientX, event.clientY);
    },
    onTouchStart(event) {
      const touch = event.touches[0];
      if (!touch) return;
      clearLongPress();
      manualOpenRef.current = false;
      longPressPointRef.current = { x: touch.clientX, y: touch.clientY };
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!longPressPointRef.current) return;
        manualOpenRef.current = true;
        openAt(longPressPointRef.current.x, longPressPointRef.current.y);
      }, 500);
    },
    onTouchEnd() {
      clearLongPress();
    },
    onTouchMove(event) {
      const touch = event.touches[0];
      const origin = longPressPointRef.current;
      if (!touch || !origin) return;
      if (Math.abs(touch.clientX - origin.x) > 10 || Math.abs(touch.clientY - origin.y) > 10) {
        clearLongPress();
      }
    },
    onTouchCancel() {
      clearLongPress();
    },
    onKeyDown(event) {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        openAt(rect.left + Math.min(rect.width / 2, 120), rect.top + Math.min(rect.height, 36));
      }
    }
  };
}
