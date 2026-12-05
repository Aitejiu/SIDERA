import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Monitor, Moon, RotateCcw, Sun, X } from 'lucide-react';

import {
  RIGHT_PANEL_WIDTH_MAX,
  RIGHT_PANEL_WIDTH_MIN,
  type WorkbenchChatWidth,
  type WorkbenchFrameStyle,
  type WorkbenchLayoutPrefs,
  type WorkbenchRightPanelLayout,
  type WorkbenchSidebarGrouping,
  type WorkbenchTheme
} from './workbenchLayoutPrefs.js';

export interface WorkbenchAppearancePopoverProps {
  readonly open: boolean;
  readonly prefs: WorkbenchLayoutPrefs;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly onUpdate: (patch: Partial<WorkbenchLayoutPrefs>) => void;
  readonly onReset: () => void;
  readonly onClose: () => void;
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
}

const POPOVER_WIDTH = 316;
const POPOVER_MARGIN = 12;

function findFallbackAppearanceTrigger(): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>('[data-appearance-trigger="true"]');
  for (const candidate of candidates) {
    if (candidate.closest('[inert]')) continue;
    const style = window.getComputedStyle(candidate);
    if (style.display !== 'none' && style.visibility !== 'hidden') {
      return candidate;
    }
  }
  return null;
}

function restoreTriggerFocus(anchor: HTMLElement | null): void {
  if (anchor && anchor.isConnected && !anchor.closest('[inert]')) {
    anchor.focus();
    return;
  }
  findFallbackAppearanceTrigger()?.focus();
}

function isFocusableInteractiveTarget(target: Node): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [role="button"], [role="tab"], [tabindex]:not([tabindex="-1"])'
    ) !== null
  );
}

export function WorkbenchAppearancePopover({
  open,
  prefs,
  anchorRef,
  onUpdate,
  onReset,
  onClose
}: WorkbenchAppearancePopoverProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const anchorElementRef = useRef(anchorRef);
  anchorElementRef.current = anchorRef;
  const mountedRef = useRef(true);
  const [coords, setCoords] = useState<PopoverCoords>({ top: 52, left: 16 });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const rawAnchor = anchorRef.current;
    const anchor =
      rawAnchor && rawAnchor.isConnected ? rawAnchor : findFallbackAppearanceTrigger();
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setCoords({ top: 52, left: 16 });
      return;
    }
    const maxLeft = Math.max(POPOVER_MARGIN, window.innerWidth - POPOVER_WIDTH - POPOVER_MARGIN);
    const anchorNearBottom = rect.bottom + 360 > window.innerHeight;
    const left =
      anchorNearBottom && rect.right + POPOVER_WIDTH + POPOVER_MARGIN <= window.innerWidth
        ? Math.min(maxLeft, Math.max(POPOVER_MARGIN, rect.right + 8))
        : Math.min(maxLeft, Math.max(POPOVER_MARGIN, rect.left));
    const maxTop = Math.max(POPOVER_MARGIN, window.innerHeight - 380);
    const top = anchorNearBottom
      ? Math.max(POPOVER_MARGIN, window.innerHeight - 380)
      : Math.min(maxTop, rect.bottom + 6);
    setCoords({ top, left });
  }, [anchorRef, open, prefs.globalSidebarCollapsed, prefs.leftSidebarOpen]);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    const firstControl = panel.querySelector<HTMLElement>(
      'button:not([disabled]), input:not([disabled])'
    );
    (firstControl ?? panel).focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const closeAndMaybeRestoreFocus = (shouldRestoreFocus: boolean) => {
      onCloseRef.current();
      if (!shouldRestoreFocus) return;
      const anchor = anchorElementRef.current.current;
      restoreTriggerFocus(anchor);
      // Do not cancel this fallback when `open` flips to false: real browsers fire mousedown
      // blur immediately after React processes pointerdown.
      window.requestAnimationFrame(() => {
        if (!mountedRef.current) return;
        const active = document.activeElement;
        if (!active || active === document.body || active === document.documentElement) {
          restoreTriggerFocus(anchorElementRef.current.current);
        }
      });
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeAndMaybeRestoreFocus(true);
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (anchorElementRef.current.current?.contains(target)) return;
      closeAndMaybeRestoreFocus(!isFocusableInteractiveTarget(target));
    };

    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [open]);

  if (!open) return null;

  const themeOptions: ReadonlyArray<{ readonly value: WorkbenchTheme; readonly label: string; readonly icon: typeof Sun }> = [
    { value: 'light', label: '浅色', icon: Sun },
    { value: 'dark', label: '深色', icon: Moon },
    { value: 'system', label: '系统', icon: Monitor }
  ];

  const frameOptions: ReadonlyArray<{ readonly value: WorkbenchFrameStyle; readonly label: string }> = [
    { value: 'flush', label: '紧凑边线' },
    { value: 'islands', label: '悬浮分栏' }
  ];

  const chatWidthOptions: ReadonlyArray<{ readonly value: WorkbenchChatWidth; readonly label: string }> = [
    { value: 'standard', label: '标准' },
    { value: 'wide', label: '宽幅' },
    { value: 'full', label: '全宽' }
  ];

  const groupingOptions: ReadonlyArray<{ readonly value: WorkbenchSidebarGrouping; readonly label: string }> = [
    { value: 'by-project', label: '按项目' },
    { value: 'by-agent', label: '按智能体' },
    { value: 'recent', label: '按最近' }
  ];

  const rightLayoutOptions: ReadonlyArray<{ readonly value: WorkbenchRightPanelLayout; readonly label: string }> = [
    { value: 'tabs', label: '单栏页签' },
    { value: 'split-terminal', label: '上下分屏终端' }
  ];

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="appearance-popover"
      style={{ top: coords.top, left: coords.left }}
    >
      <header className="appearance-popover__header">
        <div>
          <h2 id={titleId}>外观与布局</h2>
          <p>Precision Zinc 工作台壳层设置</p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭外观与布局"
          onClick={() => {
            onCloseRef.current();
            restoreTriggerFocus(anchorElementRef.current.current);
          }}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </header>

      <div className="appearance-popover__groups">
        <div className="appearance-popover__row">
          <span className="appearance-popover__label">主题</span>
          <div className="segmented appearance-popover__segmented" role="group" aria-label="主题">
            {themeOptions.map((option) => {
              const Icon = option.icon;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={prefs.theme === option.value}
                  onClick={() => onUpdate({ theme: option.value })}
                >
                  <Icon size={12} aria-hidden="true" />
                  <span>{option.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="appearance-popover__row">
          <span className="appearance-popover__label">分栏样式</span>
          <div className="segmented appearance-popover__segmented" role="group" aria-label="分栏样式">
            {frameOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={prefs.frameStyle === option.value}
                onClick={() => onUpdate({ frameStyle: option.value })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="appearance-popover__row">
          <span className="appearance-popover__label">对话宽度</span>
          <div className="segmented appearance-popover__segmented" role="group" aria-label="对话宽度">
            {chatWidthOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={prefs.chatWidth === option.value}
                onClick={() => onUpdate({ chatWidth: option.value })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="appearance-popover__row">
          <span className="appearance-popover__label">左栏视图</span>
          <div className="segmented appearance-popover__segmented" role="group" aria-label="左栏视图">
            {groupingOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={prefs.sidebarGrouping === option.value}
                onClick={() => onUpdate({ sidebarGrouping: option.value })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="appearance-popover__row">
          <span className="appearance-popover__label">右侧布局</span>
          <div className="segmented appearance-popover__segmented" role="group" aria-label="右侧布局">
            {rightLayoutOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={prefs.rightPanelLayout === option.value}
                onClick={() => onUpdate({ rightPanelLayout: option.value })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="appearance-popover__row">
          <label className="appearance-popover__label" htmlFor="wbx-right-width-range">
            <span>右栏宽度</span>
            <span className="tabular-nums">{prefs.rightPanelWidth}px</span>
          </label>
          <input
            id="wbx-right-width-range"
            className="appearance-popover__range"
            type="range"
            min={RIGHT_PANEL_WIDTH_MIN}
            max={RIGHT_PANEL_WIDTH_MAX}
            step={4}
            value={prefs.rightPanelWidth}
            aria-label="右栏宽度"
            onChange={(event) => onUpdate({ rightPanelWidth: Number(event.target.value) })}
          />
        </div>
      </div>

      <footer className="appearance-popover__footer">
        <span className="appearance-popover__meta tabular-nums">
          左栏 {prefs.leftSidebarWidth}px · ⌘B 折叠
        </span>
        <button
          type="button"
          className="quiet-button appearance-popover__reset"
          onClick={onReset}
        >
          <RotateCcw size={12} aria-hidden="true" />
          <span>恢复默认设置</span>
        </button>
      </footer>
    </div>,
    document.body
  );
}
