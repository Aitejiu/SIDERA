import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  ExternalLink,
  MessageSquareQuote,
  Minus,
  Plus,
  Terminal,
  X
} from 'lucide-react';

import { ApiError, chatApi } from '../../shared/api/client.js';
import { isComposingKey } from '../../shared/ui/imeGuard.js';
import {
  hasOpenOverlay,
  isTopOverlay,
  pushOverlay,
  removeOverlay
} from '../../shared/ui/overlayStack.js';
import { useContainedPopoverStyle } from '../chat/useContainedPopoverStyle.js';
import type { LocalAppDescriptor } from '../chat/types.js';
import { TerminalViewport } from './TerminalViewport.js';
import {
  WORKSPACE_TERMINAL_DEFAULT_HEIGHT,
  WORKSPACE_TERMINAL_MAX_TABS,
  WORKSPACE_TERMINAL_MIN_HEIGHT,
  clampTerminalDrawerHeight,
  closeWorkspaceTerminalTab,
  collapseWorkspaceTerminalDrawer,
  createWorkspaceTerminal,
  loadExternalTerminalApps,
  refreshChatTerminals,
  resolveTerminalDrawerMaxHeight,
  selectWorkspaceTerminalTab,
  setPreferredExternalTerminalId,
  setWorkspaceTerminalDrawerHeight,
  toggleWorkspaceTerminalDrawer,
  useChatTerminalState,
  useExternalTerminalApps,
  usePreferredExternalTerminalId,
  useWorkspaceTerminalHeight
} from './store.js';
import './workspace-terminal.css';

function directoryBaseName(directory: string): string {
  const parts = directory.split(/[/\\]+/).filter(Boolean);
  return parts.at(-1) ?? directory;
}

function formatTerminalQuote(
  directory: string,
  gitBranch: string | undefined,
  selection: string
): string {
  const base = directoryBaseName(directory);
  const label = gitBranch ? `${base} · ${gitBranch}` : base;
  return `[终端 · ${label}]\n${selection.trim()}`;
}

function resolvePreferredTerminalApp(
  apps: readonly LocalAppDescriptor[],
  preferredId: string | null
): LocalAppDescriptor | null {
  if (apps.length === 0) return null;
  if (preferredId !== null) {
    const matched = apps.find((item) => item.id === preferredId && item.available);
    if (matched) return matched;
  }
  return apps[0] ?? null;
}

function describeOpenExternalError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

interface ExternalTerminalLauncherProps {
  readonly chatId: string;
  readonly onError: (message: string | null) => void;
}

function ExternalTerminalLauncher({ chatId, onError }: ExternalTerminalLauncherProps) {
  const apps = useExternalTerminalApps();
  const preferredId = usePreferredExternalTerminalId();
  const preferred = resolvePreferredTerminalApp(apps, preferredId);

  const [menuOpen, setMenuOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const primaryRef = useRef<HTMLButtonElement | null>(null);
  const caretRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const overlayTokenRef = useRef<symbol>(Symbol('wt-external-terminal-menu'));
  const popoverStyle = useContainedPopoverStyle(caretRef, menuOpen, 210, 'end', 'auto', 'fixed');

  useEffect(() => {
    void loadExternalTerminalApps();
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    pushOverlay(overlayTokenRef.current);
    const focusFrame = window.requestAnimationFrame(() => {
      menuRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not([disabled])')
        ?.focus();
    });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (menuRef.current?.contains(target) || caretRef.current?.contains(target)) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!isTopOverlay(overlayTokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      caretRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      removeOverlay(overlayTokenRef.current);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  const launchTerminal = useCallback(
    async (app: LocalAppDescriptor) => {
      if (opening) return;
      setOpening(true);
      setMenuOpen(false);
      onError(null);
      try {
        await chatApi.openLocalWorkspaceTarget(chatId, { appId: app.id });
      } catch (error: unknown) {
        onError(`外部终端打开失败：${describeOpenExternalError(error)}`);
      } finally {
        setOpening(false);
      }
    },
    [chatId, onError, opening]
  );

  if (preferred === null) return null;

  return (
    <span className="wt-ext-launcher">
      <button
        ref={primaryRef}
        type="button"
        className="wt-ext-launcher__primary"
        aria-label={`在 ${preferred.name} 打开`}
        title={`在 ${preferred.name} 中打开当前工作区目录`}
        disabled={opening}
        onClick={() => void launchTerminal(preferred)}
      >
        <ExternalLink size={12} aria-hidden="true" />
        <span className="wt-ext-launcher__label">在 {preferred.name} 打开</span>
      </button>
      <button
        ref={caretRef}
        type="button"
        className={`wt-ext-launcher__caret${menuOpen ? ' is-open' : ''}`}
        aria-label="选择外部终端"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="切换外部原生终端"
        disabled={opening}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <ChevronDown size={11} aria-hidden="true" />
      </button>

      {menuOpen && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              className="wt-ext-menu"
              role="menu"
              aria-label="外部终端列表"
              style={{ ...popoverStyle, zIndex: 160 }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  if (!isTopOverlay(overlayTokenRef.current)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setMenuOpen(false);
                  caretRef.current?.focus();
                  return;
                }
                const options = [
                  ...(menuRef.current?.querySelectorAll<HTMLButtonElement>(
                    '[role="menuitemradio"]:not([disabled])'
                  ) ?? [])
                ];
                if (options.length === 0) return;
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab'].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                const active = document.activeElement as HTMLButtonElement | null;
                const index = active === null ? -1 : options.indexOf(active);
                const nextIndex =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? options.length - 1
                      : event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)
                        ? (index - 1 + options.length) % options.length
                        : (index + 1) % options.length;
                options[nextIndex]?.focus();
              }}
            >
              {apps.map((app) => {
                const selected = app.id === preferred.id;
                return (
                  <button
                    key={app.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`wt-ext-menu__item${selected ? ' is-selected' : ''}`}
                    onClick={() => {
                      setPreferredExternalTerminalId(app.id);
                      void launchTerminal(app);
                    }}
                  >
                    <span className="wt-ext-menu__item-main">
                      <Terminal size={12} aria-hidden="true" />
                      <span>{app.name}</span>
                    </span>
                    {selected ? <Check size={12} aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>,
            document.body
          )
        : null}
    </span>
  );
}

export interface WorkspaceTerminalTriggerProps {
  readonly chatId: string;
  readonly chatDirectory: string | undefined;
}

export function WorkspaceTerminalTrigger({
  chatId,
  chatDirectory
}: WorkspaceTerminalTriggerProps) {
  const hasDirectory = chatDirectory !== undefined && chatDirectory.trim() !== '';
  const state = useChatTerminalState(chatId);
  const hasRunning = state.sessions.some((item) => item.status === 'running');

  useEffect(() => {
    if (!hasDirectory) return;
    void refreshChatTerminals(chatId, { silent: true });
  }, [chatId, hasDirectory]);

  useEffect(() => {
    if (!hasDirectory) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingKey(event)) return;
      if (hasOpenOverlay()) return;
      if (
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === '`' || event.code === 'Backquote')
      ) {
        event.preventDefault();
        void toggleWorkspaceTerminalDrawer(chatId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chatId, hasDirectory]);

  if (!hasDirectory) return null;

  return (
    <button
      type="button"
      className={`wt-trigger${state.open ? ' is-open' : ''}`}
      aria-label="工作区终端"
      aria-expanded={state.open}
      title={
        hasRunning
          ? '打开或收起工作区终端（后台运行中 · Ctrl+`）'
          : '打开或收起工作区终端 (Ctrl+`)'
      }
      onClick={() => void toggleWorkspaceTerminalDrawer(chatId)}
    >
      <Terminal size={14} aria-hidden="true" />
      <span className="wt-trigger__label">终端</span>
      {hasRunning ? (
        <span className="wt-trigger__live-dot" aria-label="后台有运行中的终端" />
      ) : null}
    </button>
  );
}

export interface WorkspaceTerminalDrawerSlotProps {
  readonly chatId: string;
  readonly chatDirectory: string | undefined;
  readonly gitBranch?: string;
  readonly onQuoteText: (text: string) => void;
}

export function WorkspaceTerminalDrawerSlot({
  chatId,
  chatDirectory,
  gitBranch,
  onQuoteText
}: WorkspaceTerminalDrawerSlotProps) {
  const hasDirectory = chatDirectory !== undefined && chatDirectory.trim() !== '';
  const state = useChatTerminalState(chatId);
  const drawerHeight = useWorkspaceTerminalHeight();

  const [selectedText, setSelectedText] = useState('');
  const [clearSelectionSignal, setClearSelectionSignal] = useState(0);
  const [localError, setLocalError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const dragOriginRef = useRef<{ readonly startY: number; readonly startHeight: number } | null>(
    null
  );

  useEffect(() => {
    setSelectedText('');
    setLocalError(null);
  }, [chatId, state.activeTerminalId]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragOriginRef.current = { startY: event.clientY, startHeight: drawerHeight };
    setDragging(true);

    const onPointerMove = (moveEvent: PointerEvent) => {
      const origin = dragOriginRef.current;
      if (origin === null) return;
      const delta = origin.startY - moveEvent.clientY;
      setWorkspaceTerminalDrawerHeight(origin.startHeight + delta);
    };
    const onPointerUp = () => {
      dragOriginRef.current = null;
      setDragging(false);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 24;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setWorkspaceTerminalDrawerHeight(drawerHeight + step);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setWorkspaceTerminalDrawerHeight(drawerHeight - step);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setWorkspaceTerminalDrawerHeight(WORKSPACE_TERMINAL_MIN_HEIGHT);
    } else if (event.key === 'End') {
      event.preventDefault();
      setWorkspaceTerminalDrawerHeight(resolveTerminalDrawerMaxHeight());
    } else if (event.key === '0') {
      event.preventDefault();
      setWorkspaceTerminalDrawerHeight(WORKSPACE_TERMINAL_DEFAULT_HEIGHT);
    }
  };

  if (!hasDirectory || !state.open) return null;

  const activeSession =
    state.sessions.find((item) => item.terminalId === state.activeTerminalId) ??
    state.sessions[0] ??
    null;
  const runningCount = state.sessions.filter((item) => item.status === 'running').length;
  const displayError = localError ?? state.error;
  const clampedHeight = clampTerminalDrawerHeight(drawerHeight);
  const maxHeight = resolveTerminalDrawerMaxHeight();
  const hasSelection = selectedText.trim() !== '';

  return (
    <section
      className={`wt-drawer${dragging ? ' is-dragging' : ''}`}
      aria-label="工作区终端抽屉"
      style={{ height: `${clampedHeight}px` }}
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整工作区终端高度"
        aria-valuenow={clampedHeight}
        aria-valuemin={WORKSPACE_TERMINAL_MIN_HEIGHT}
        aria-valuemax={maxHeight}
        tabIndex={0}
        className="wt-drawer__resize-handle"
        onPointerDown={handlePointerDown}
        onKeyDown={handleResizeKeyDown}
        onDoubleClick={() => setWorkspaceTerminalDrawerHeight(WORKSPACE_TERMINAL_DEFAULT_HEIGHT)}
      >
        <span className="wt-drawer__resize-pill" aria-hidden="true" />
      </div>

      <div className="wt-drawer__header">
        <div className="wt-drawer__tabs-group">
          <div className="wt-drawer__tabs" role="tablist" aria-label="终端会话标签">
            {state.sessions.map((session) => {
              const selected = activeSession?.terminalId === session.terminalId;
              return (
                <div
                  key={session.terminalId}
                  className={`wt-tab${selected ? ' is-active' : ''}${
                    session.status === 'exited' ? ' is-exited' : ''
                  }`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="wt-tab__select"
                    onClick={() => selectWorkspaceTerminalTab(chatId, session.terminalId)}
                  >
                    <span
                      className={`wt-tab__dot${
                        session.status === 'running' ? ' is-running' : ' is-exited'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="wt-tab__title">{session.title}</span>
                    {session.status === 'exited' ? (
                      <span className="wt-tab__exited-tag">已退出</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="wt-tab__close"
                    aria-label={`关闭 ${session.title}`}
                    title={`终止并关闭 ${session.title}`}
                    onClick={() => void closeWorkspaceTerminalTab(chatId, session.terminalId)}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className="wt-drawer__icon-btn"
            aria-label="新建终端"
            title={
              runningCount >= WORKSPACE_TERMINAL_MAX_TABS
                ? `单对话最多同时运行 ${WORKSPACE_TERMINAL_MAX_TABS} 个终端`
                : '新建终端标签页'
            }
            disabled={state.creating || runningCount >= WORKSPACE_TERMINAL_MAX_TABS}
            onClick={() => void createWorkspaceTerminal(chatId)}
          >
            <Plus size={13} aria-hidden="true" />
          </button>
        </div>

        <div className="wt-drawer__actions">
          <ExternalTerminalLauncher chatId={chatId} onError={setLocalError} />
          <button
            type="button"
            className="wt-drawer__collapse-btn"
            aria-label="收起终端抽屉"
            title="收起终端面板（后台进程继续保活 · Ctrl+`）"
            onClick={() => collapseWorkspaceTerminalDrawer(chatId)}
          >
            <Minus size={13} aria-hidden="true" />
            <span>收起</span>
          </button>
        </div>
      </div>

      {displayError !== null ? (
        <div className="wt-drawer__notice wt-drawer__notice--error" role="alert">
          <span>{displayError}</span>
          <button
            type="button"
            className="wt-drawer__notice-btn"
            onClick={() => {
              setLocalError(null);
              if (state.sessions.length === 0) {
                void createWorkspaceTerminal(chatId);
              }
            }}
          >
            {state.sessions.length === 0 ? '重试' : '知道了'}
          </button>
        </div>
      ) : null}

      {activeSession?.status === 'exited' ? (
        <div className="wt-drawer__notice wt-drawer__notice--exited" role="status">
          <span>
            进程已结束
            {activeSession.exitCode !== null
              ? `（退出码 ${activeSession.exitCode}）`
              : activeSession.signal !== null
                ? `（信号 ${activeSession.signal}）`
                : ''}
            ，仍可框选上方输出引用到对话。
          </span>
          <button
            type="button"
            className="wt-drawer__notice-btn"
            disabled={state.creating || runningCount >= WORKSPACE_TERMINAL_MAX_TABS}
            onClick={() => void createWorkspaceTerminal(chatId)}
          >
            新建终端
          </button>
        </div>
      ) : null}

      <div className="wt-drawer__body">
        {activeSession !== null ? (
          <TerminalViewport
            key={activeSession.terminalId}
            chatId={chatId}
            terminalId={activeSession.terminalId}
            initialCols={activeSession.cols}
            initialRows={activeSession.rows}
            status={activeSession.status}
            clearSelectionSignal={clearSelectionSignal}
            onSelectionChange={setSelectedText}
            onError={setLocalError}
          />
        ) : (
          <div className="wt-drawer__empty">
            {state.loading || state.creating ? (
              <span>正在启动工作区终端…</span>
            ) : (
              <>
                <span>当前对话尚未打开终端</span>
                <button
                  type="button"
                  className="wt-drawer__create-btn"
                  onClick={() => void createWorkspaceTerminal(chatId)}
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>新建终端</span>
                </button>
              </>
            )}
          </div>
        )}

        {hasSelection ? (
          <button
            type="button"
            className="wt-quote-pill"
            aria-label="引用到对话"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const formatted = formatTerminalQuote(chatDirectory, gitBranch, selectedText);
              onQuoteText(formatted);
              setSelectedText('');
              setClearSelectionSignal((n) => n + 1);
            }}
          >
            <MessageSquareQuote size={13} aria-hidden="true" />
            <span>引用到对话</span>
          </button>
        ) : null}
      </div>
    </section>
  );
}
