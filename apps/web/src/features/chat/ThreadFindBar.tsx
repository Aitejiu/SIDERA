import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';

import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { hasOpenOverlay } from '../../shared/ui/overlayStack.js';

export const ThreadFindContext = createContext('');

export function useThreadFindQuery(): string {
  return useContext(ThreadFindContext);
}

export function highlightFindString(
  text: string,
  query: string,
  keyPrefix = 'find'
): ReactNode {
  const trimmed = query.trim();
  if (trimmed === '') return text;
  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  const nodes: ReactNode[] = [];
  let index = 0;
  let matchIndex = 0;
  while (index < text.length) {
    const found = lowerText.indexOf(lowerQuery, index);
    if (found < 0) {
      nodes.push(text.slice(index));
      break;
    }
    if (found > index) nodes.push(text.slice(index, found));
    nodes.push(
      <mark
        className="chat-find-mark"
        data-find-match="true"
        key={`${keyPrefix}-${matchIndex}`}
      >
        {text.slice(found, found + trimmed.length)}
      </mark>
    );
    matchIndex += 1;
    index = found + trimmed.length;
  }
  return nodes.length === 0 ? text : nodes;
}

export function highlightFindChildren(
  children: ReactNode,
  query: string,
  keyPrefix = 'find'
): ReactNode {
  if (query.trim() === '') return children;
  let counter = 0;
  const visit = (node: ReactNode): ReactNode => {
    if (typeof node === 'string') {
      const key = `${keyPrefix}-${counter}`;
      counter += 1;
      return highlightFindString(node, query, key);
    }
    if (Array.isArray(node)) return node.map((child) => visit(child));
    if (isValidElement<{ children?: ReactNode }>(node)) {
      if (node.type === 'code' || node.type === 'pre') return node;
      const props = node.props;
      if (props.children === undefined) return node;
      return cloneElement(node, {
        children: Children.map(props.children, (child) => visit(child))
      });
    }
    return node;
  };
  return visit(children);
}

function HighlightedText({ text }: { readonly text: string }) {
  const query = useThreadFindQuery();
  return <>{highlightFindString(text, query)}</>;
}

export { HighlightedText };

export interface ThreadFindBarProps {
  readonly open: boolean;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly onClose: () => void;
  readonly contentVersion: string | number;
  readonly getContainer: () => HTMLElement | null;
  readonly returnFocusRef: React.RefObject<HTMLTextAreaElement | null>;
}

export function ThreadFindBar({
  open,
  query,
  onQueryChange,
  onClose,
  contentVersion,
  getContainer,
  returnFocusRef
}: ThreadFindBarProps) {
  const [current, setCurrent] = useState(0);
  const [total, setTotal] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const container = getContainer();
    if (container === null) return;
    const frame = window.requestAnimationFrame(() => {
      const marks = [...container.querySelectorAll<HTMLElement>('mark.chat-find-mark')];
      for (const mark of marks) mark.classList.remove('is-current');
      setTotal(marks.length);
      if (marks.length === 0) {
        setCurrent(0);
        return;
      }
      const next = Math.min(current, marks.length - 1);
      setCurrent(next);
      const target = marks[next];
      target?.classList.add('is-current');
      target?.scrollIntoView?.({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [contentVersion, current, getContainer, open, query]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (hasOpenOverlay()) return;
      event.preventDefault();
      onClose();
      window.requestAnimationFrame(() => returnFocusRef.current?.focus());
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose, open, returnFocusRef]);

  const move = (delta: number) => {
    if (total === 0) return;
    setCurrent((value) => (value + delta + total) % total);
  };

  if (!open) return null;

  return (
    <div className="thread-find-bar" role="search" aria-label="会话内查找">
      <Search size={13} aria-hidden="true" />
      <input
        ref={inputRef}
        type="search"
        aria-label="在当前对话中查找"
        placeholder="在对话中查找…"
        value={query}
        spellCheck={false}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (isComposingKey(event)) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            move(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className="thread-find-bar__count" role="status">
        {total === 0 ? '0 处' : `第 ${current + 1} / 共 ${total} 处`}
      </span>
      <button
        type="button"
        className="thread-find-bar__icon"
        aria-label="上一处匹配"
        disabled={total === 0}
        onClick={() => move(-1)}
      >
        <ChevronUp size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="thread-find-bar__icon"
        aria-label="下一处匹配"
        disabled={total === 0}
        onClick={() => move(1)}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="thread-find-bar__icon"
        aria-label="关闭会话内查找"
        onClick={() => {
          onClose();
          window.requestAnimationFrame(() => returnFocusRef.current?.focus());
        }}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
