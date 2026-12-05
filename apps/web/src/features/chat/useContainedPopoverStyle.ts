import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

const STAGE_BOUNDARY_SELECTOR =
  '.chat-workspace-stage, .chat-panel, .new-chat__card, .chat-workspace-drawer, .messages, .workspace-drawer__body, .trajectory-inspector';
const COMPOSER_BOUNDARY_SELECTOR = '.composer, .new-chat__options';
const SAFE_STAGE_INSET_PX = 8;
const POPOVER_VERTICAL_MARGIN_PX = 16;

/**
 * Measures the surrounding composer, drawer, or chat stage bounds when an anchored
 * popover opens, clamping width, height, and horizontal offset so ancestors with
 * `overflow: hidden` never clip the popover on narrow viewports or panes.
 */
export function useContainedPopoverStyle(
  triggerRef: RefObject<HTMLElement | null>,
  open: boolean,
  preferredWidth: number,
  align: 'start' | 'end' = 'start',
  placement: 'up' | 'auto' = 'up',
  positioning: 'absolute' | 'fixed' = 'absolute'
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
      const anchor = trigger.closest('.composer-picker-anchor, .open-in-app') ?? trigger;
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
      const bottomCeil =
        stageRect && stageRect.height > 0
          ? Math.min(
              viewportHeight - SAFE_STAGE_INSET_PX,
              stageRect.bottom - SAFE_STAGE_INSET_PX
            )
          : viewportHeight - SAFE_STAGE_INSET_PX;

      const spaceAbove =
        anchorRect.top > topFloor + 40
          ? Math.round(anchorRect.top - topFloor - 8)
          : viewportHeight > 120
            ? viewportHeight - POPOVER_VERTICAL_MARGIN_PX * 2
            : 440;
      const spaceBelow =
        bottomCeil > anchorRect.bottom + 40
          ? Math.round(bottomCeil - anchorRect.bottom - 8)
          : 0;

      const openDown =
        placement === 'auto' && (spaceBelow >= 220 || spaceBelow > spaceAbove);
      const availableHeight = openDown ? spaceBelow : spaceAbove;

      const anchorStyle: CSSProperties =
        positioning === 'fixed'
          ? {
              position: 'fixed',
              left: `${Math.round(clampedLeft)}px`,
              right: 'auto',
              ...(openDown
                ? { top: `${Math.round(anchorRect.bottom + 6)}px`, bottom: 'auto' }
                : {
                    bottom: `${Math.round(viewportHeight - anchorRect.top + 6)}px`,
                    top: 'auto'
                  })
            }
          : {
              left: `${offsetLeft}px`,
              right: 'auto',
              ...(openDown
                ? { top: 'calc(100% + 6px)', bottom: 'auto' }
                : { bottom: 'calc(100% + 6px)', top: 'auto' })
            };

      setStyle({
        ...anchorStyle,
        width: `${Math.round(finalWidth)}px`,
        maxWidth: `${Math.round(finalWidth)}px`,
        maxHeight: `${Math.max(0, Math.min(460, availableHeight))}px`
      });
    };

    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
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
      window.removeEventListener('scroll', measure, true);
      observer?.disconnect();
    };
  }, [align, open, placement, positioning, preferredWidth, triggerRef]);

  return style;
}
