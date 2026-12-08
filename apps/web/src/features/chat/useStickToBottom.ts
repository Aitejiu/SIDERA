import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const readingPositions = new Map<string, { top: number; stick: boolean }>();
const BOTTOM_TOLERANCE = 24;
const RELEASE_DISTANCE = 48;

export interface StickToBottomOptions {
  readonly chatId: string;
  readonly contentVersion: string | number;
  readonly onJumpChange?: (show: boolean) => void;
}

export interface StickToBottomResult {
  readonly scrollRef: React.RefObject<HTMLDivElement | null>;
  readonly isStuck: boolean;
  readonly showJump: boolean;
  readonly jump: () => void;
  readonly handleScroll: () => void;
}

export function useStickToBottom({
  chatId,
  contentVersion,
  onJumpChange
}: StickToBottomOptions): StickToBottomResult {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const restoredRef = useRef(false);
  const pendingRestoreRef = useRef<{ top: number; stick: boolean } | null>(null);
  const [showJump, setShowJump] = useState(false);
  const onJumpChangeRef = useRef(onJumpChange);
  onJumpChangeRef.current = onJumpChange;

  const setJump = useCallback((visible: boolean) => {
    setShowJump(visible);
    onJumpChangeRef.current?.(visible);
  }, []);

  const update = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const nextStuck = distance <= BOTTOM_TOLERANCE;
    if (nextStuck !== stickRef.current) stickRef.current = nextStuck;
    if (distance < BOTTOM_TOLERANCE) stickRef.current = true;
    else if (distance > RELEASE_DISTANCE) stickRef.current = false;
    readingPositions.set(chatId, { top: element.scrollTop, stick: stickRef.current });
    setJump(element.scrollHeight > element.clientHeight + 1 && !stickRef.current);
  }, [chatId, setJump]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const saved = readingPositions.get(chatId);
    if (saved !== undefined) {
      pendingRestoreRef.current = saved;
      element.scrollTop = saved.top;
      stickRef.current = saved.stick;
      restoredRef.current = false;
    } else {
      pendingRestoreRef.current = null;
      element.scrollTop = element.scrollHeight;
      stickRef.current = true;
      restoredRef.current = true;
    }
    update();
    return () => {
      if (element.scrollHeight <= element.clientHeight + 1) return;
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      readingPositions.set(chatId, { top: element.scrollTop, stick: distance <= BOTTOM_TOLERANCE });
    };
  }, [chatId, update]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const pending = pendingRestoreRef.current;
    if (!restoredRef.current && pending !== null) {
      element.scrollTop = pending.top;
      stickRef.current = pending.stick;
      restoredRef.current = true;
      pendingRestoreRef.current = null;
    }
    if (stickRef.current) element.scrollTop = element.scrollHeight;
    update();
  }, [contentVersion, update]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const release = () => {
      stickRef.current = false;
      setJump(element.scrollHeight > element.clientHeight + 1);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) release();
    };
    let touchY: number | null = null;
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const next = event.touches[0]?.clientY ?? null;
      if (touchY !== null && next !== null && next > touchY + 2) release();
      touchY = next;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          'input, textarea, select, [contenteditable="true"], [role="textbox"]'
        ) !== null
      ) {
        return;
      }
      if (event.key === 'PageUp' || event.key === 'Home' || event.key === 'ArrowUp') {
        release();
      }
    };
    element.addEventListener('wheel', onWheel, { passive: true });
    element.addEventListener('touchstart', onTouchStart, { passive: true });
    element.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [setJump]);

  const jump = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    element.scrollTo?.({ top: element.scrollHeight, behavior: 'smooth' });
    element.scrollTop = element.scrollHeight;
    stickRef.current = true;
    restoredRef.current = true;
    setJump(false);
  }, [setJump]);

  return {
    scrollRef,
    isStuck: !showJump,
    showJump,
    jump,
    handleScroll: update
  };
}
