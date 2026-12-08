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
  readonly contentRef: React.RefObject<HTMLDivElement | null>;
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
  const contentRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const restoredRef = useRef(false);
  const pendingRestoreRef = useRef<{ top: number; stick: boolean } | null>(null);
  const lastScrollTopRef = useRef(0);
  const [isStuck, setIsStuck] = useState(true);
  const [showJump, setShowJump] = useState(false);
  const onJumpChangeRef = useRef(onJumpChange);
  onJumpChangeRef.current = onJumpChange;

  const setJump = useCallback((visible: boolean) => {
    setShowJump(visible);
    onJumpChangeRef.current?.(visible);
  }, []);

  const scrollToBottom = useCallback((element: HTMLDivElement) => {
    element.scrollTop = element.scrollHeight;
    lastScrollTopRef.current = element.scrollTop;
  }, []);

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const scrolledDown = element.scrollTop > lastScrollTopRef.current;
    lastScrollTopRef.current = element.scrollTop;
    if (stickRef.current) {
      if (distance > RELEASE_DISTANCE) {
        stickRef.current = false;
        setIsStuck(false);
      }
    } else if (scrolledDown && distance <= BOTTOM_TOLERANCE) {
      stickRef.current = true;
      setIsStuck(true);
    }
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
      setIsStuck(saved.stick);
      restoredRef.current = false;
      lastScrollTopRef.current = element.scrollTop;
    } else {
      pendingRestoreRef.current = null;
      scrollToBottom(element);
      stickRef.current = true;
      setIsStuck(true);
      restoredRef.current = true;
    }
    setJump(false);
    return () => {
      if (element.scrollHeight <= element.clientHeight + 1) return;
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      readingPositions.set(chatId, {
        top: element.scrollTop,
        stick: distance <= BOTTOM_TOLERANCE && stickRef.current
      });
    };
  }, [chatId, scrollToBottom, setJump]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const pending = pendingRestoreRef.current;
    if (!restoredRef.current && pending !== null) {
      element.scrollTop = pending.top;
      stickRef.current = pending.stick;
      setIsStuck(pending.stick);
      restoredRef.current = true;
      pendingRestoreRef.current = null;
      lastScrollTopRef.current = element.scrollTop;
    }
    if (stickRef.current) scrollToBottom(element);
    setJump(element.scrollHeight > element.clientHeight + 1 && !stickRef.current);
  }, [contentVersion, scrollToBottom, setJump]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const release = () => {
      stickRef.current = false;
      setIsStuck(false);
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

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null || typeof ResizeObserver !== 'function') return;
    const maintain = () => {
      if (stickRef.current) scrollToBottom(element);
    };
    const observer = new ResizeObserver(maintain);
    observer.observe(element);
    const content = contentRef.current ?? element.firstElementChild;
    if (content instanceof Element) observer.observe(content);
    return () => observer.disconnect();
  }, [scrollToBottom]);

  const jump = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    scrollToBottom(element);
    stickRef.current = true;
    setIsStuck(true);
    restoredRef.current = true;
    setJump(false);
  }, [scrollToBottom, setJump]);

  return {
    scrollRef,
    contentRef,
    isStuck,
    showJump,
    jump,
    handleScroll
  };
}
