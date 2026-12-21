import * as React from 'react';
import { Minus, Plus, SquareTerminal, X } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage, openSse } from '../../shared/api';
import { PaneResizer } from '../../shared/pane-resizer';
import type {
  AuthMode,
  LocalAppDescriptor,
  LocalAppsResponse,
  WorkspaceTerminalEvent,
  WorkspaceTerminalSummary
} from '../../shared/types';
import { notice } from '../../shared/ui';
import { ExternalOpenSplit } from './ExternalOpenSplit';
import { TerminalTabView, type TerminalTab } from './TerminalTabView';

export const TERMINAL_DRAWER_HEIGHT_KEY = 'sidera.terminal-drawer-height';
export const PREFERRED_TERMINAL_KEY = 'sidera.preferred-terminal';

export interface WorkspaceTerminalDrawerProps {
  readonly open: boolean;
  readonly chatId: string;
  readonly cwd: string | null;
  readonly authMode: AuthMode;
  readonly height: number;
  readonly onHeightChange: (next: number) => void;
  readonly onCollapse: () => void;
  readonly onRequestOpen: () => void;
  readonly onQuote: (text: string) => void;
  readonly onActiveChange?: (active: boolean) => void;
}

export function WorkspaceTerminalDrawer(
  props: WorkspaceTerminalDrawerProps
): React.ReactElement | null {
  const [tabs, setTabs] = React.useState<readonly TerminalTab[]>([]);
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [externalApps, setExternalApps] = React.useState<readonly LocalAppDescriptor[]>([]);
  const [externalMenuOpen, setExternalMenuOpen] = React.useState(false);
  const [preferredTerminalId, setPreferredTerminalId] = React.useState<string>(() => {
    try {
      return window.localStorage.getItem(PREFERRED_TERMINAL_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const sseHandlesRef = React.useRef(new Map<string, { close(): void }>());
  const initialLoadedRef = React.useRef(false);
  const maxHeight =
    typeof window !== 'undefined'
      ? Math.min(560, Math.max(180, Math.floor(window.innerHeight * 0.6)))
      : 560;
  const effectiveHeight = Math.min(Math.max(props.height, 180), maxHeight);

  React.useEffect(() => {
    props.onActiveChange?.(tabs.some((tab) => !tab.exited));
  }, [tabs, props.onActiveChange]);

  const closeAllSse = React.useCallback((): void => {
    for (const handle of sseHandlesRef.current.values()) {
      try {
        handle.close();
      } catch {
        // Ignore SSE close errors.
      }
    }
    sseHandlesRef.current.clear();
  }, []);

  React.useEffect(() => {
    initialLoadedRef.current = false;
    setTabs([]);
    setActiveId(null);
    closeAllSse();
    return () => {
      closeAllSse();
    };
  }, [props.chatId, closeAllSse]);

  const connectTerminalSse = React.useCallback((terminalId: string, afterSeq: number): void => {
    const existing = sseHandlesRef.current.get(terminalId);
    if (existing) {
      try {
        existing.close();
      } catch {
        // Ignore previous stream close errors.
      }
    }
    const handle = openSse<WorkspaceTerminalEvent>(
      `/api/workspace-terminals/${encodeURIComponent(terminalId)}/events?afterSeq=${afterSeq}`,
      (event) => {
        setTabs((previous) =>
          previous.map((tab) => {
            if (tab.terminalId !== terminalId) return tab;
            if (event.kind === 'snapshot') {
              const terminal = event.terminal;
              const nextSeq = event.latestSeq ?? event.seq ?? tab.seq;
              return {
                ...tab,
                ...(terminal ?? {}),
                output: event.data ?? event.snapshot ?? '',
                seq: nextSeq,
                exited: terminal?.exited ?? tab.exited,
                exitCode: terminal?.exitCode ?? tab.exitCode,
                status: terminal?.status ?? tab.status
              };
            }
            if (event.kind === 'resync') {
              return { ...tab, seq: event.seq ?? tab.seq };
            }
            if (event.kind === 'output') {
              return {
                ...tab,
                output: `${tab.output}${event.data ?? ''}`,
                seq: event.seq ?? tab.seq + 1
              };
            }
            if (event.kind === 'exit') {
              const terminal = event.terminal;
              return {
                ...tab,
                ...(terminal ?? {}),
                status: 'exited',
                exited: true,
                exitCode: event.exitCode ?? terminal?.exitCode ?? null,
                signal: event.signal ?? terminal?.signal ?? null
              };
            }
            return tab;
          })
        );
      }
    );
    sseHandlesRef.current.set(terminalId, handle);
  }, []);

  const createTerminal = React.useCallback(async (): Promise<void> => {
    if (creating) return;
    setCreating(true);
    try {
      const response = await apiRequest<{ readonly terminal: WorkspaceTerminalSummary }>(
        'POST',
        `/api/chats/${encodeURIComponent(props.chatId)}/terminals`,
        { cols: 120, rows: 30 }
      );
      if (!response.terminal?.terminalId) {
        throw new Error('终端创建响应无效');
      }
      const summary = response.terminal;
      const tab: TerminalTab = {
        ...summary,
        output: '',
        seq: summary.latestSeq ?? 0,
        exited: summary.exited === true || summary.status === 'exited',
        exitCode: summary.exitCode ?? null
      };
      setTabs((previous) => [...previous, tab]);
      setActiveId(tab.terminalId);
      connectTerminalSse(tab.terminalId, tab.seq);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setCreating(false);
    }
  }, [props.chatId, creating, connectTerminalSse]);

  React.useEffect(() => {
    if (!props.open || !props.cwd || props.authMode !== 'local_loopback') return;
    if (initialLoadedRef.current) return;
    initialLoadedRef.current = true;
    void (async () => {
      let restored = false;
      try {
        const response = await apiFetch<{
          readonly terminals?: readonly WorkspaceTerminalSummary[];
        }>(`/api/chats/${encodeURIComponent(props.chatId)}/terminals`);
        if (Array.isArray(response.terminals) && response.terminals.length > 0) {
          const restoredTabs: TerminalTab[] = response.terminals.map((summary) => ({
            ...summary,
            output: '',
            seq: summary.latestSeq ?? 0,
            exited: summary.exited === true || summary.status === 'exited',
            exitCode: summary.exitCode ?? null
          }));
          setTabs(restoredTabs);
          setActiveId(restoredTabs[0]!.terminalId);
          for (const tab of restoredTabs) {
            connectTerminalSse(tab.terminalId, tab.seq);
          }
          restored = true;
        }
      } catch {
        // Listing existing terminals is best-effort; create a fresh one below.
      }
      if (!restored) await createTerminal();
    })();
  }, [props.open, props.cwd, props.authMode, props.chatId, connectTerminalSse, createTerminal]);

  React.useEffect(() => {
    if (!props.open || props.authMode !== 'local_loopback') return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch<LocalAppsResponse>('/api/local-apps');
        if (cancelled) return;
        const apps = Array.isArray(response.apps) ? response.apps : [];
        setExternalApps(
          apps.filter((app) => app.installed && app.kind === 'terminal')
        );
      } catch {
        if (!cancelled) setExternalApps([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.open, props.authMode]);

  const sendInput = React.useCallback(
    (tab: TerminalTab, data: string): void => {
      if (tab.exited) {
        notice('终端已退出，请新建标签页', 'warn');
        return;
      }
      void apiRequest('POST', `/api/workspace-terminals/${encodeURIComponent(tab.terminalId)}/input`, {
        data,
        repairBracketedPaste: true
      }).catch((error) => {
        notice(errorMessage(error), 'bad');
      });
    },
    []
  );

  const resizeTerminal = React.useCallback((tab: TerminalTab, cols: number, rows: number): void => {
    if (cols < 20 || cols > 500 || rows < 5 || rows > 200) return;
    if (tab.exited || (cols === tab.cols && rows === tab.rows)) return;
    setTabs((previous) =>
      previous.map((entry) =>
        entry.terminalId === tab.terminalId ? { ...entry, cols, rows } : entry
      )
    );
    void apiRequest(
      'POST',
      `/api/workspace-terminals/${encodeURIComponent(tab.terminalId)}/resize`,
      { cols, rows }
    ).catch(() => {
      // Resize is best-effort; polling/next fit retries with live dimensions.
    });
  }, []);

  const closeTab = async (tab: TerminalTab): Promise<void> => {
    const handle = sseHandlesRef.current.get(tab.terminalId);
    try {
      handle?.close();
    } catch {
      // Ignore SSE close errors.
    }
    sseHandlesRef.current.delete(tab.terminalId);
    try {
      await apiRequest('DELETE', `/api/workspace-terminals/${encodeURIComponent(tab.terminalId)}`);
    } catch (error) {
      notice(errorMessage(error), 'warn');
    }
    setTabs((previous) => {
      const next = previous.filter((entry) => entry.terminalId !== tab.terminalId);
      if (activeId === tab.terminalId) {
        setActiveId(next[0]?.terminalId ?? null);
      }
      return next;
    });
  };

  if (props.authMode !== 'local_loopback' || !props.cwd) return null;
  if (!props.open && tabs.length === 0) return null;

  const activeTab = tabs.find((tab) => tab.terminalId === activeId) ?? tabs[0] ?? null;
  const preferredExternal =
    externalApps.find((app) => app.id === preferredTerminalId) ??
    externalApps[0] ??
    null;

  const openExternalTerminal = async (app: LocalAppDescriptor): Promise<void> => {
    if (!props.cwd) return;
    try {
      await apiRequest('POST', '/api/workspace/open-local', {
        appId: app.id,
        directory: props.cwd
      });
      setPreferredTerminalId(app.id);
      try {
        window.localStorage.setItem(PREFERRED_TERMINAL_KEY, app.id);
      } catch {
        // Best-effort preference persistence.
      }
      notice(`已在 ${app.name} 打开工作区`, 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  if (!props.open) {
    return (
      <section
        className="workspace-terminal-drawer collapsed"
        aria-label="工作区交互终端（已收起）"
      >
        <div className="terminal-drawer-head">
          <div className="row">
            <SquareTerminal size={14} aria-hidden="true" />
            <strong>工作区终端</strong>
            <span className="small muted">已收起 · 后台保活 {tabs.length} 个标签</span>
          </div>
          <div className="row wrap">
            {tabs.map((tab) => (
              <span className="chip" key={tab.terminalId}>
                {tab.title}
                {tab.exited ? ' · 已退出' : ''}
              </span>
            ))}
            <button
              type="button"
              className="btn subtle sm"
              aria-label="展开终端"
              onClick={props.onRequestOpen}
            >
              展开终端
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      className="workspace-terminal-drawer"
      aria-label="工作区交互终端"
      style={{ height: effectiveHeight }}
    >
      <PaneResizer
        orientation="horizontal"
        invert
        value={effectiveHeight}
        min={180}
        max={maxHeight}
        defaultValue={260}
        storageKey={TERMINAL_DRAWER_HEIGHT_KEY}
        ariaLabel="调整终端抽屉高度"
        onChange={props.onHeightChange}
        className="terminal-drawer-resizer"
      />
      <div className="terminal-drawer-head">
        <div className="terminal-tabs" role="tablist" aria-label="终端标签页">
          <SquareTerminal size={14} aria-hidden="true" />
          {tabs.map((tab) => (
            <div
              key={tab.terminalId}
              className={`terminal-tab ${activeId === tab.terminalId ? 'active' : ''}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeId === tab.terminalId}
                className="terminal-tab-main"
                onClick={() => setActiveId(tab.terminalId)}
              >
                {tab.title}
                {tab.exited ? <span className="chip">已退出</span> : null}
              </button>
              <button
                type="button"
                className="icon-btn terminal-tab-close"
                aria-label={`关闭终端 ${tab.title}`}
                title="关闭终端并终止进程组"
                onClick={() => void closeTab(tab)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="icon-btn"
            aria-label="新建终端"
            title="新建终端 (+)"
            disabled={creating}
            onClick={() => void createTerminal()}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </div>
        <div className="row wrap terminal-drawer-actions">
          <ExternalOpenSplit
            preferredApp={preferredExternal}
            apps={externalApps}
            menuOpen={externalMenuOpen}
            onMenuOpenChange={setExternalMenuOpen}
            onOpen={(app) => void openExternalTerminal(app)}
            prefix="↗ "
            menuAriaLabel="选择外部终端"
            menuLabel="外部终端应用"
          />
          <button
            type="button"
            className="btn ghost sm"
            aria-label="收起终端"
            onClick={props.onCollapse}
          >
            <Minus size={12} aria-hidden="true" />
            收起
          </button>
        </div>
      </div>
      <div className="terminal-drawer-body">
        {activeTab ? (
          <TerminalTabView
            key={activeTab.terminalId}
            tab={activeTab}
            onInput={(data) => sendInput(activeTab, data)}
            onResize={(cols, rows) => resizeTerminal(activeTab, cols, rows)}
            onQuote={props.onQuote}
          />
        ) : (
          <div className="terminal-empty">
            <span className="small muted">尚无终端标签页。</span>
            <button
              type="button"
              className="btn primary sm"
              disabled={creating}
              onClick={() => void createTerminal()}
            >
              <Plus size={12} aria-hidden="true" />
              新建终端
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
