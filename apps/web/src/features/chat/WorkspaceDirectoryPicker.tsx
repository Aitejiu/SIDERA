import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  X
} from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import type { WorkspaceDirectoriesBrowseResult } from './types.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';

export function directoryLeafName(dirPath: string | undefined): string {
  if (!dirPath) return '选择工作区';
  const trimmed = dirPath.replace(/[\\/]+$/, '');
  if (trimmed === '') return '/';
  const sepIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return sepIndex >= 0 ? trimmed.slice(sepIndex + 1) : trimmed;
}

export interface WorkspaceDirectoryPickerProps {
  readonly value?: string;
  readonly allowClear?: boolean;
  readonly disabled?: boolean;
  readonly blockedReason?: string | null;
  readonly busy?: boolean;
  readonly onSelect: (directory: string) => Promise<boolean | void> | boolean | void;
  readonly onClear?: () => void;
  readonly buttonClassName?: string;
  /** Text shown when no directory is bound; defaults to "选择工作区". */
  readonly emptyLabel?: string;
}

export function WorkspaceDirectoryPicker({
  value,
  allowClear = false,
  disabled = false,
  blockedReason = null,
  busy = false,
  onSelect,
  onClear,
  buttonClassName,
  emptyLabel
}: WorkspaceDirectoryPickerProps) {
  const [open, setOpen] = useState(false);
  const [browseState, setBrowseState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [browseResult, setBrowseResult] = useState<WorkspaceDirectoriesBrowseResult | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [manualInput, setManualInput] = useState('');
  const [submitError, setSubmitError] = useState<string | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const popoverStyle = useContainedPopoverStyle(triggerRef, open, 360, 'start');

  const loadDirectory = useCallback((targetPath?: string) => {
    const seq = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBrowseState('loading');
    setBrowseError(null);
    chatApi
      .browseWorkspaceDirectories(targetPath, controller.signal)
      .then((result) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setBrowseResult(result);
        setBrowseState('ready');
      })
      .catch((error: unknown) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setBrowseError(error instanceof Error ? error.message : String(error));
        setBrowseState('error');
      });
  }, []);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setSubmitError(null);
    setManualInput(valueRef.current ?? '');
    loadDirectory(valueRef.current || undefined);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadDirectory, open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      const hadFocus = Boolean(popoverRef.current?.contains(document.activeElement));
      setOpen(false);
      if (hadFocus) {
        triggerRef.current?.focus();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const activeDialog = activeEl?.closest?.('[role="dialog"]');
      if (activeDialog && activeDialog !== popoverRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const commitPath = async (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed.startsWith('/')) {
      setSubmitError('请输入以 / 开头的本机绝对路径。');
      return;
    }
    setSubmitError(null);
    const result = await onSelect(trimmed);
    if (result !== false) {
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const leaf = value ? directoryLeafName(value) : (emptyLabel ?? directoryLeafName(undefined));
  const triggerDisabled = disabled || busy || blockedReason !== null;

  return (
    <div className="composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`composer-pill composer-dir-pill${open ? ' is-open' : ''}${value ? ' has-value' : ''}${buttonClassName ? ` ${buttonClassName}` : ''}`}
        aria-label="选择工作区目录"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={triggerDisabled}
        title={blockedReason ?? value ?? '选择或切换工作区目录'}
        onClick={() => setOpen((current) => !current)}
      >
        {value ? (
          <FolderOpen size={13} aria-hidden="true" />
        ) : (
          <Folder size={13} aria-hidden="true" />
        )}
        <span className="composer-pill__text">{leaf}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open ? (
        <div
          ref={popoverRef}
          className="composer-popover composer-dir-popover"
          role="dialog"
          aria-label="工作区目录选择"
          style={popoverStyle}
        >
          <div className="composer-popover__head">
            <strong>选择工作区目录</strong>
            <button
              type="button"
              className="composer-popover__close"
              aria-label="关闭目录选择"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>

          {browseResult?.authorized === true && browseResult.roots.length > 0 ? (
            <div className="composer-dir-popover__roots" role="group" aria-label="授权根目录">
              {browseResult.roots.map((root) => (
                <button
                  key={root.path}
                  type="button"
                  className={`composer-dir-popover__root${
                    browseResult.currentPath === root.path ? ' is-active' : ''
                  }`}
                  title={root.path}
                  onClick={() => loadDirectory(root.path)}
                >
                  {root.name}
                </button>
              ))}
            </div>
          ) : null}

          {browseState === 'loading' ? (
            <p className="composer-popover__status" role="status">
              正在读取目录结构…
            </p>
          ) : browseState === 'error' ? (
            <p className="composer-popover__status" role="status">
              {browseError ?? '无法浏览工作区目录，可在下方输入绝对路径。'}
            </p>
          ) : browseResult && !browseResult.authorized ? (
            <p className="composer-popover__status" role="status">
              当前服务未授权可视化目录浏览（需配置 SIDERA_PROJECT_ROOT 或默认工作区）；请在下方输入本机绝对路径。
            </p>
          ) : browseResult ? (
            <div className="composer-dir-popover__browser">
              <div className="composer-dir-popover__current">
                <code title={browseResult.currentPath ?? undefined}>
                  {browseResult.currentPath ?? '尚未选定目录'}
                </code>
                <div className="composer-dir-popover__current-actions">
                  <button
                    type="button"
                    className="quiet-button composer-dir-popover__up"
                    disabled={browseResult.parentPath === null}
                    onClick={() => {
                      if (browseResult.parentPath !== null) {
                        loadDirectory(browseResult.parentPath);
                      }
                    }}
                  >
                    <ArrowUp size={12} aria-hidden="true" />
                    <span>上级目录</span>
                  </button>
                  {browseResult.currentPath !== null ? (
                    <button
                      type="button"
                      className="primary-button composer-dir-popover__confirm"
                      disabled={busy}
                      onClick={() => void commitPath(browseResult.currentPath!)}
                    >
                      <Check size={12} aria-hidden="true" />
                      <span>选定此目录</span>
                    </button>
                  ) : null}
                </div>
              </div>

              {browseResult.directories.length === 0 ? (
                <p className="composer-popover__empty">当前目录下没有更多子文件夹。</p>
              ) : (
                <ul className="composer-dir-popover__list" aria-label="子目录列表">
                  {browseResult.directories.map((dir) => {
                    const isCurrent = value === dir.path;
                    return (
                      <li key={dir.path} className="composer-dir-popover__item">
                        <button
                          type="button"
                          className={`composer-dir-popover__folder${isCurrent ? ' is-current' : ''}`}
                          title={`进入 ${dir.path}`}
                          onClick={() => loadDirectory(dir.path)}
                        >
                          <Folder size={13} aria-hidden="true" />
                          <span>{dir.name}</span>
                        </button>
                        <button
                          type="button"
                          className="composer-dir-popover__choose"
                          aria-label={`选择 ${dir.name}`}
                          disabled={busy}
                          onClick={() => void commitPath(dir.path)}
                        >
                          选择
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          <div className="composer-dir-popover__manual">
            <input
              type="text"
              className="composer-dir-popover__input"
              aria-label="输入工作区绝对路径"
              placeholder="/绝对路径/项目目录"
              value={manualInput}
              spellCheck={false}
              disabled={busy}
              onChange={(event) => {
                setManualInput(event.target.value);
                setSubmitError(null);
              }}
              onKeyDown={(event) => {
                if (isComposingKey(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void commitPath(manualInput);
                }
              }}
            />
            <button
              type="button"
              className="quiet-button"
              disabled={busy || manualInput.trim() === ''}
              onClick={() => void commitPath(manualInput)}
            >
              确定
            </button>
          </div>

          {allowClear && value ? (
            <div className="composer-dir-popover__clear-row">
              <button
                type="button"
                className="quiet-button"
                disabled={busy}
                onClick={() => {
                  onClear?.();
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                暂不指定目录
              </button>
            </div>
          ) : null}

          {submitError ? (
            <p className="composer-popover__error" role="alert">
              {submitError}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
