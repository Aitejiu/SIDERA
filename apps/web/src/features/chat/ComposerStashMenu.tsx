import { useEffect, useRef, useState } from 'react';
import { ArchiveRestore, Box, Trash2 } from 'lucide-react';

import type { ChatStashEntry } from './stashStorage.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';

function entrySummary(entry: ChatStashEntry): string {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  if (text !== '') return text.slice(0, 28);
  if (entry.pastedBlocks.length > 0) return `粘贴文本 ${entry.pastedBlocks.length} 块`;
  if (entry.projectRefs.length > 0) return `项目引用 ${entry.projectRefs.length} 条`;
  return '空草稿';
}

function formatStashTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export interface ComposerStashMenuProps {
  readonly entries: readonly ChatStashEntry[];
  readonly disabled?: boolean;
  readonly onRestore: (entry: ChatStashEntry) => void;
  readonly onDelete: (entry: ChatStashEntry) => void;
  readonly onReturnFocus?: () => void;
}

export function ComposerStashMenu({
  entries,
  disabled = false,
  onRestore,
  onDelete,
  onReturnFocus
}: ComposerStashMenuProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef<symbol>(Symbol('composer-stash-menu'));
  const onReturnFocusRef = useRef(onReturnFocus);
  onReturnFocusRef.current = onReturnFocus;
  const popoverStyle = useContainedPopoverStyle(triggerRef, open, 336, 'start', 'up');

  useEffect(() => {
    if (open && entries.length === 0) setOpen(false);
  }, [entries.length, open]);

  useEffect(() => {
    if (!open) return;
    pushOverlay(tokenRef.current);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      (onReturnFocusRef.current ?? (() => triggerRef.current?.focus()))();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(tokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  if (entries.length === 0) return null;

  return (
    <div className="composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`composer-pill composer-stash-pill${open ? ' is-open' : ''}`}
        aria-label="打开草稿暂存箱"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <Box size={13} aria-hidden="true" />
        <span className="composer-pill__text">暂存箱 ({entries.length})</span>
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="composer-popover composer-stash-menu"
          role="dialog"
          aria-label="草稿暂存箱"
          style={popoverStyle}
        >
          <div className="composer-popover__head">
            <strong>草稿暂存箱</strong>
            <span className="composer-popover__sub">最多保留 20 条 · 本机保存</span>
          </div>
          <ul className="composer-stash-menu__list">
            {entries.map((entry) => {
              const summary = entrySummary(entry);
              return (
                <li className="composer-stash-menu__row" key={entry.id}>
                  <span className="composer-stash-menu__body">
                    <span className="composer-stash-menu__summary" title={entry.text}>
                      {summary}
                    </span>
                    <span className="composer-stash-menu__meta">
                      {formatStashTime(entry.createdAt)}
                      {entry.projectRefs.length > 0
                        ? ` · 引用 ${entry.projectRefs.length}`
                        : ''}
                      {entry.pastedBlocks.length > 0
                        ? ` · 大文本 ${entry.pastedBlocks.length}`
                        : ''}
                      {entry.activeSkill ? ` · /${entry.activeSkill}` : ''}
                    </span>
                  </span>
                  <span className="composer-stash-menu__actions">
                    <button
                      type="button"
                      className="quiet-button"
                      aria-label={`恢复暂存草稿：${summary}`}
                      disabled={disabled}
                      onClick={() => {
                        onRestore(entry);
                        setOpen(false);
                        window.requestAnimationFrame(() =>
                          (onReturnFocus ?? (() => triggerRef.current?.focus()))()
                        );
                      }}
                    >
                      <ArchiveRestore size={12} aria-hidden="true" />
                      恢复
                    </button>
                    <button
                      type="button"
                      className="icon-button composer-stash-menu__delete"
                      aria-label={`删除暂存草稿：${summary}`}
                      title="删除暂存草稿"
                      disabled={disabled}
                      onClick={() => onDelete(entry)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
