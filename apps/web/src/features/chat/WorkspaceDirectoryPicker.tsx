import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUp,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  Search,
  X
} from 'lucide-react';

import { ApiError, chatApi } from '../../shared/api/client.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import { middleEllipsis } from '../../shared/ui/middleEllipsis.js';
import {
  isTopOverlay,
  pushOverlay,
  removeOverlay
} from '../../shared/ui/overlayStack.js';
import type {
  WorkspaceDirectoriesBrowseResult,
  WorkspaceQuickLocation
} from './types.js';
import {
  expandHomeInput,
  readRecentWorkspaces,
  recordRecentWorkspace
} from './recentWorkspaces.js';

export function directoryLeafName(dirPath: string | undefined): string {
  if (!dirPath) return '选择工作区';
  const trimmed = dirPath.replace(/[\\/]+$/, '');
  if (trimmed === '') return '/';
  const sepIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return sepIndex >= 0 ? trimmed.slice(sepIndex + 1) : trimmed;
}

function recentDirectoryLabel(
  dirPath: string,
  leafCounts: ReadonlyMap<string, number>
): string {
  const leaf = directoryLeafName(dirPath);
  if ((leafCounts.get(leaf) ?? 0) < 2) return leaf;
  const parts = dirPath.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts.at(-2)}/${parts.at(-1)}`;
  }
  return leaf;
}

export function isMacPlatform(
  userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
  platform = typeof navigator === 'undefined' ? '' : navigator.platform
): boolean {
  return /Mac|iPhone|iPad|iPod/i.test(platform) || /Mac OS X/i.test(userAgent);
}

export interface WorkspaceSuggestedRoot {
  readonly label: string;
  readonly path: string;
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
  readonly triggerAriaLabel?: string;
  readonly dialogAriaLabel?: string;
  readonly inputAriaLabel?: string;
  readonly submitLabel?: string;
  readonly recentDirectories?: readonly string[];
  readonly suggestedRoots?: readonly WorkspaceSuggestedRoot[];
  readonly onOpen?: () => void;
  readonly onTriggerContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  readonly footerSlot?: ReactNode;
}

const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [tabindex]:not([tabindex="-1"]), [role="button"], [role="tab"], [role="menuitem"], [role="combobox"]';

function usePortalPickerStyle(
  triggerRef: RefObject<HTMLElement | null>,
  open: boolean,
  preferredWidth = 380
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
      const rect = trigger.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 0;
      const viewportHeight = window.innerHeight || 0;
      if (viewportWidth <= 0) return;
      const margin = 12;
      const width = Math.max(240, Math.min(preferredWidth, viewportWidth - margin * 2));
      const idealLeft = rect.left;
      const left = Math.max(margin, Math.min(idealLeft, viewportWidth - width - margin));
      const spaceBelow = viewportHeight - rect.bottom - margin;
      const spaceAbove = rect.top - margin;
      const openDown = spaceBelow >= 420 || spaceBelow >= spaceAbove;
      const top = openDown ? rect.bottom + 6 : undefined;
      const bottom = openDown ? undefined : viewportHeight - rect.top + 6;
      const maxHeight = Math.max(
        180,
        Math.min(460, (openDown ? spaceBelow : spaceAbove) - 8)
      );
      setStyle({
        position: 'fixed',
        left: `${Math.round(left)}px`,
        top: top === undefined ? 'auto' : `${Math.round(top)}px`,
        bottom: bottom === undefined ? 'auto' : `${Math.round(bottom)}px`,
        width: `${Math.round(width)}px`,
        maxWidth: `${Math.round(width)}px`,
        maxHeight: `${Math.round(maxHeight)}px`,
        zIndex: 80
      });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    const trigger = triggerRef.current;
    const layoutTarget =
      trigger?.closest('.chat-draft-hero, .chat-workspace-stage, main') ??
      trigger?.parentElement ??
      null;
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure());
    if (observer !== null && trigger !== null) {
      observer.observe(trigger);
      if (layoutTarget !== null && layoutTarget !== trigger) observer.observe(layoutTarget);
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, preferredWidth, triggerRef]);

  return style;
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
  emptyLabel,
  triggerAriaLabel = '选择工作区目录',
  dialogAriaLabel = '选择工作区目录',
  inputAriaLabel = '自定义工作区绝对路径',
  submitLabel = '确定',
  recentDirectories,
  suggestedRoots = [],
  onOpen,
  onTriggerContextMenu,
  footerSlot
}: WorkspaceDirectoryPickerProps) {
  const [open, setOpen] = useState(false);
  const [browseState, setBrowseState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [browseResult, setBrowseResult] = useState<WorkspaceDirectoriesBrowseResult | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [manualInput, setManualInput] = useState('');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const restoreTriggerFocusRef = useRef(false);
  const [filter, setFilter] = useState('');

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const overlayTokenRef = useRef<symbol>(Symbol('workspace-directory-picker'));
  const valueRef = useRef(value);
  valueRef.current = value;
  const popoverStyle = usePortalPickerStyle(triggerRef, open);

  const loadDirectory = useCallback(function loadDirectoryRequest(
    targetPath?: string,
    allowDefaultFallback = true
  ) {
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
        if (
          allowDefaultFallback &&
          targetPath === undefined &&
          result.authorized === true &&
          result.currentPath === null
        ) {
          const defaultDir = result.homeDirectory ?? result.roots[0]?.path;
          if (defaultDir !== undefined && defaultDir !== '') {
            loadDirectoryRequest(defaultDir, false);
            return;
          }
        }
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
    setPickerError(null);
    setFilter('');
    setManualInput('');
    onOpen?.();
    loadDirectory(valueRef.current || undefined);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadDirectory, onOpen, open]);

  useEffect(() => {
    if (!open) return;
    pushOverlay(overlayTokenRef.current);
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      const hadFocus = Boolean(popoverRef.current?.contains(document.activeElement));
      const clickedInteractive =
        target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null;
      setOpen(false);
      if (hadFocus && !clickedInteractive) {
        triggerRef.current?.focus();
        window.requestAnimationFrame?.(() => {
          const active = document.activeElement as HTMLElement | null;
          const needsRestore =
            active === null ||
            active === document.body ||
            active === document.documentElement ||
            (active instanceof HTMLElement && active.tabIndex === -1);
          if (triggerRef.current?.isConnected && needsRestore) {
            triggerRef.current.focus();
          }
        });
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return;
      if (!isTopOverlay(overlayTokenRef.current)) return;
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
      removeOverlay(overlayTokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const nativePickerLabel = isMacPlatform() ? '打开访达选择…' : '系统窗口选择…';

  const commitPath = async (rawPath: string) => {
    const expanded = expandHomeInput(rawPath, browseResult?.homeDirectory);
    if (expanded.startsWith('~')) {
      setSubmitError(
        `当前未开放主目录快捷展开，请点击上方「${nativePickerLabel}」或输入以 / 开头的绝对路径。`
      );
      return;
    }
    if (!expanded.startsWith('/')) {
      setSubmitError('请输入以 / 开头的本机绝对路径。');
      return;
    }
    setSubmitError(null);
    try {
      const result = await onSelect(expanded);
      if (result !== false) {
        recordRecentWorkspace(expanded);
        restoreTriggerFocusRef.current = true;
        setOpen(false);
        triggerRef.current?.focus();
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    }
  };

  const pickNativePath = async () => {
    if (pickerBusy || busy) return;
    setPickerBusy(true);
    setPickerError(null);
    try {
      const rawDefault = value?.trim() || browseResult?.currentPath || '';
      const expandedDefault = expandHomeInput(rawDefault, browseResult?.homeDirectory);
      const result = await chatApi.pickSystemPath({
        mode: 'directory',
        prompt: '选择项目文件夹',
        ...(expandedDefault.startsWith('/') ? { defaultPath: expandedDefault } : {}),
        authorizeWorkspace: true
      });
      if (result.cancelled || result.path === null) return;
      await commitPath(result.path);
    } catch (error) {
      if (error instanceof ApiError && error.reasonCode === 'native_picker_unavailable') {
        setPickerError(error.message);
      } else {
        setPickerError(
          error instanceof Error
            ? error.message
            : '无法打开系统文件选择器，请在下方输入路径。'
        );
      }
    } finally {
      setPickerBusy(false);
    }
  };

  const leaf = value
    ? middleEllipsis(directoryLeafName(value), 18)
    : (emptyLabel ?? directoryLeafName(undefined));
  const triggerDisabled = disabled || busy || blockedReason !== null;
  useEffect(() => {
    if (open || busy || !restoreTriggerFocusRef.current) return;
    restoreTriggerFocusRef.current = false;
    triggerRef.current?.focus();
  }, [busy, open]);

  const recent = (recentDirectories ?? readRecentWorkspaces()).filter(
    (item) => !suggestedRoots.some((root) => root.path === item)
  );
  const recentLeafCounts = new Map<string, number>();
  for (const directory of recent) {
    const recentLeaf = directoryLeafName(directory);
    recentLeafCounts.set(recentLeaf, (recentLeafCounts.get(recentLeaf) ?? 0) + 1);
  }
  const quickLocations: readonly WorkspaceQuickLocation[] =
    browseResult?.quickLocations ?? [];
  const shownRootPaths = new Set<string>([
    ...quickLocations.map((location) => location.path),
    ...recent,
    ...suggestedRoots.map((root) => root.path)
  ]);
  const extraRoots = (browseResult?.roots ?? []).filter(
    (root) => !shownRootPaths.has(root.path)
  );
  const visibleDirectories = browseResult?.directories.filter((dir) =>
    filter.trim() === ''
      ? true
      : dir.name.toLowerCase().includes(filter.trim().toLowerCase())
  ) ?? [];

  return (
    <div className="composer-picker-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`composer-pill composer-dir-pill${open ? ' is-open' : ''}${value ? ' has-value' : ''}${buttonClassName ? ` ${buttonClassName}` : ''}`}
        aria-label={triggerAriaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={triggerDisabled}
        title={blockedReason ?? value ?? '选择或切换工作区目录'}
        onClick={() => setOpen((current) => !current)}
        onContextMenu={onTriggerContextMenu}
      >
        {value ? (
          <FolderOpen size={13} aria-hidden="true" />
        ) : (
          <Folder size={13} aria-hidden="true" />
        )}
        <span className="composer-pill__text">{leaf}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open
        ? createPortal(
            <div
              ref={popoverRef}
              className="composer-popover composer-dir-popover composer-dir-popover--portal"
              role="dialog"
              aria-label={dialogAriaLabel}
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

              {blockedReason !== null ? (
                <p className="composer-popover__status" role="status">
                  {blockedReason}
                </p>
              ) : null}

              <button
                type="button"
                className="primary-button composer-dir-popover__native"
                disabled={pickerBusy || busy}
                onClick={() => void pickNativePath()}
              >
                <FolderOpen size={13} aria-hidden="true" />
                {nativePickerLabel}
              </button>
              {pickerError !== null ? (
                <p className="composer-popover__error" role="alert">
                  {pickerError}
                </p>
              ) : null}

              <div className="composer-dir-popover__scroll">
                {suggestedRoots.length > 0 ? (
                  <div className="composer-dir-popover__section" role="group" aria-label="推荐工作区">
                    <span className="composer-dir-popover__section-label">推荐工作区</span>
                    <div className="composer-dir-popover__roots">
                      {suggestedRoots.map((root) => (
                        <button
                          key={root.path}
                          type="button"
                          className={`composer-dir-popover__root${
                            value === root.path ? ' is-active' : ''
                          }`}
                          title={root.path}
                          disabled={busy}
                          onClick={() => void commitPath(root.path)}
                        >
                          {root.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {recent.length > 0 ? (
                  <div className="composer-dir-popover__section" role="group" aria-label="最近使用">
                    <span className="composer-dir-popover__section-label">最近使用</span>
                    <div className="composer-dir-popover__roots">
                      {recent.map((directory) => (
                        <button
                          key={directory}
                          type="button"
                          className={`composer-dir-popover__root${
                            value === directory ? ' is-active' : ''
                          }`}
                          title={directory}
                          disabled={busy}
                          onClick={() => void commitPath(directory)}
                        >
                          {recentDirectoryLabel(directory, recentLeafCounts)}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {quickLocations.length > 0 ? (
                  <div className="composer-dir-popover__section" role="group" aria-label="快捷位置">
                    <span className="composer-dir-popover__section-label">快捷位置</span>
                    <div className="composer-dir-popover__roots">
                      {quickLocations.map((location) => (
                        <button
                          key={location.path}
                          type="button"
                          className={`composer-dir-popover__root${
                            browseResult?.currentPath === location.path ? ' is-active' : ''
                          }`}
                          title={location.path}
                          disabled={busy}
                          onClick={() => loadDirectory(location.path)}
                        >
                          {location.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {browseResult?.authorized === true && extraRoots.length > 0 ? (
                  <div className="composer-dir-popover__roots" role="group" aria-label="授权根目录">
                    {extraRoots.map((root) => (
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

                    <label className="composer-dir-popover__search">
                      <Search size={12} aria-hidden="true" />
                      <input
                        type="search"
                        aria-label="筛选当前目录"
                        placeholder="筛选当前目录…"
                        value={filter}
                        onChange={(event) => setFilter(event.target.value)}
                      />
                    </label>

                    {visibleDirectories.length === 0 ? (
                      <p className="composer-popover__empty">
                        {filter.trim() === ''
                          ? '当前目录下没有更多子文件夹。'
                          : '没有匹配的子文件夹。'}
                      </p>
                    ) : (
                      <ul className="composer-dir-popover__list" aria-label="子目录列表">
                        {visibleDirectories.map((dir) => {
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
              </div>

              <div className="composer-dir-popover__manual">
                <input
                  type="text"
                  className="composer-dir-popover__input"
                  aria-label={inputAriaLabel}
                  placeholder="/绝对路径 或 ~/项目目录"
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
                  {submitLabel}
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
              {footerSlot}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}
