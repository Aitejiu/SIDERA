import { useEffect, useRef, useState } from 'react';
import { MessageSquareQuote } from 'lucide-react';

export interface AssistantSelectionToolbarProps {
  readonly containerRef: React.RefObject<HTMLElement | null>;
  readonly onQuote: (text: string) => void;
}

interface ToolbarPosition {
  readonly top: number;
  readonly left: number;
}

export function AssistantSelectionToolbar({
  containerRef,
  onQuote
}: AssistantSelectionToolbarProps) {
  const [text, setText] = useState('');
  const [position, setPosition] = useState<ToolbarPosition | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const update = () => {
      const selection = window.getSelection();
      if (selection === null || selection.isCollapsed) {
        setText('');
        setPosition(null);
        return;
      }
      const trimmed = selection.toString().trim();
      if (trimmed === '' || selection.rangeCount === 0) {
        setText('');
        setPosition(null);
        return;
      }
      const anchor = selection.anchorNode;
      const focus = selection.focusNode;
      const assistant = container.querySelector('.turn--assistant .chat-markdown');
      const inside = (node: Node | null): boolean =>
        node !== null &&
        assistant !== null &&
        assistant.contains(node instanceof Element ? node : node.parentElement);
      if (!inside(anchor) || !inside(focus)) {
        setText('');
        setPosition(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const rect =
        typeof range.getBoundingClientRect === 'function'
          ? range.getBoundingClientRect()
          : assistant?.getBoundingClientRect() ?? {
              top: 0,
              bottom: 0,
              left: 0,
              width: 0
            };
      const viewportWidth = window.innerWidth || 0;
      const above = rect.top > 48;
      setText(trimmed);
      setPosition({
        top: above ? rect.top - 38 : rect.bottom + 8,
        left: Math.min(Math.max(8, rect.left + rect.width / 2 - 56), viewportWidth - 120)
      });
    };
    const onMouseUp = () => update();
    const onKeyUp = () => update();
    const onSelectionChange = () => {
      const selection = window.getSelection();
      if (selection === null || selection.isCollapsed) {
        setText('');
        setPosition(null);
      }
    };
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [containerRef]);

  if (text === '' || position === null) return null;

  return (
    <button
      ref={buttonRef}
      type="button"
      className="assistant-selection-toolbar"
      aria-label="引用选中内容追问"
      style={{ position: 'fixed', top: position.top, left: position.left, zIndex: 60 }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        onQuote(text);
        window.getSelection()?.removeAllRanges();
        setText('');
        setPosition(null);
      }}
    >
      <MessageSquareQuote size={13} aria-hidden="true" />❝ 引用追问
    </button>
  );
}
