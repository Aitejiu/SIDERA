import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

const STAGE_BOUNDARY_SELECTOR = '.chat-workspace-stage, .chat-panel, .new-chat__card';
const COMPOSER_BOUNDARY_SELECTOR = '.composer, .new-chat__options';
const SAFE_STAGE_INSET_PX = 8;
const POPOVER_VERTICAL_MARGIN_PX = 16;

/**
 * Measures the surrounding composer and chat stage bounds when an upward
 * composer popover opens, clamping width and horizontal offset so ancestors
 * with `overflow: hidden` never clip the popover on narrow viewports or panes.
 */
export function useContainedPopoverStyle(
  triggerRef: RefObject<HTMLElement | null>,
  open: boolean,
  preferredWidth: number,
  align: 'start' | 'end' = 'start'
): CSSProperties | undefined {
  const [style, setStyle] = useState<CSSProperties | undefined>(undefined);

  useLayoutEffect(() => {
    if (!open) {
      setStyle(undefined);
      return;
    }

    const measure = () => {
      const trigger = triggerRef.current;
      if (trigger === null) return;
      const anchor = trigger.closest('.composer-picker-anchor') ?? trigger;
      const anchorRect = anchor.getBoundingClientRect();
      const stageEl = trigger.closest(STAGE_BOUNDARY_SELECTOR);
      const composerEl = trigger.closest(COMPOSER_BOUNDARY_SELECTOR);
      const stageRect = stageEl?.getBoundingClientRect();
      const composerRect = composerEl?.getBoundingClientRect();

      const viewportWidth = window.innerWidth || 0;
      const viewportHeight = window.innerHeight || 0;
      if (viewportWidth <= 0 || anchorRect.width <= 0) {
        setStyle(undefined);
        return;
      }

      const candidatesLeft = [SAFE_STAGE_INSET_PX];
      const candidatesRight = [viewportWidth - SAFE_STAGE_INSET_PX];
      if (stageRect && stageRect.width > 0) {
        const inset = stageRect.width > SAFE_STAGE_INSET_PX * 4 ? SAFE_STAGE_INSET_PX : 4;
        candidatesLeft.push(stageRect.left + inset);
        candidatesRight.push(stageRect.right - inset);
      }
      if (composerRect && composerRect.width > 0) {
        candidatesLeft.push(composerRect.left);
        candidatesRight.push(composerRect.right);
      }

      const boundLeft = Math.max(...candidatesLeft);
      const boundRight = Math.min(...candidatesRight);
      const availableWidth = boundRight - boundLeft;
      if (availableWidth <= 0) {
        setStyle(undefined);
        return;
      }

      const width = Math.max(180, Math.min(preferredWidth, availableWidth));
      const finalWidth = Math.min(width, availableWidth);
      const idealLeft =
        align === 'end' ? anchorRect.right - finalWidth : anchorRect.left;
      const clampedLeft = Math.max(
        boundLeft,
        Math.min(idealLeft, boundRight - finalWidth)
      );
      const offsetLeft = Math.round(clampedLeft - anchorRect.left);

      const topFloor =
        stageRect && stageRect.height > 0
          ? Math.max(SAFE_STAGE_INSET_PX, stageRect.top + SAFE_STAGE_INSET_PX)
          : SAFE_STAGE_INSET_PX;
      const availableHeight =
        anchorRect.top > topFloor + 80
          ? Math.round(anchorRect.top - topFloor - 8)
          : viewportHeight > 120
            ? viewportHeight - POPOVER_VERTICAL_MARGIN_PX * 2
            : 440;

      setStyle({
        left: `${offsetLeft}px`,
        right: 'auto',
        width: `${Math.round(finalWidth)}px`,
        maxWidth: `${Math.round(finalWidth)}px`,
        maxHeight: `${Math.max(180, Math.min(460, availableHeight))}px`
      });
    };

    measure();
    window.addEventListener('resize', measure);
    const observed =
      triggerRef.current?.closest(STAGE_BOUNDARY_SELECTOR) ??
      triggerRef.current?.closest(COMPOSER_BOUNDARY_SELECTOR);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function' && observed) {
      observer = new ResizeObserver(measure);
      observer.observe(observed);
    }
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [align, open, preferredWidth, triggerRef]);

  return style;
}
