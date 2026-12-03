import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Plus, RefreshCw, TerminalSquare, X } from 'lucide-react';

import type { RuntimeInstallation } from './types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import { TerminalDetailPage } from '../terminals/TerminalDetailPage.js';
import { formatTerminalTitle } from '../terminals/TerminalsListPage.js';
import type { InteractiveTerminalSnapshot } from '../terminals/types.js';
import { createOperationId } from '../terminals/viewerId.js';

interface ChatProjectTerminalDrawerProps {
  readonly chatDirectory: string | undefined;
  readonly runtimes: readonly RuntimeInstallation[];
  readonly onClose: () => void;
  readonly onOpenTerminalFull?: (terminal: InteractiveTerminalSnapshot) => void;
  readonly onOpenRuntimes?: () => void;
}

function isInteractiveSupported(runtime: RuntimeInstallation): boolean {
  return runtime.capabilities.interactiveTerminal?.status === 'supported';
}

function unsupportedReason(runtime: RuntimeInstallation): string {
  const cap = runtime.capabilities.interactiveTerminal;
  if (cap?.reasonCode === 'interactive_terminal_backend_unavailable') {
    return '缺少隔离终端核心（herdr-core）';
  }
  return '协议型后端不支持交互终端';
}

export function ChatProjectTerminalDrawer({
  chatDirectory,
  runtimes,
  onClose,
  onOpenTerminalFull,
  onOpenRuntimes
}: ChatProjectTerminalDrawerProps) {
  const [terminals, setTerminals] = useState<readonly InteractiveTerminalSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAllDirs, setShowAllDirs] = useState(false);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string>('');
  const requestSeq = useRef(0);
  const createOpIdRef = useRef<string | null>(null);

  const supportedRuntimes = useMemo(
    () => runtimes.filter(isInteractiveSupported),
    [runtimes]
  );
  const unsupportedRuntimes = useMemo(
    () => runtimes.filter((runtime) => !isInteractiveSupported(runtime)),
    [runtimes]
  );

  useEffect(() => {
    setSelectedRuntimeId((current) => {
      if (current !== '' && supportedRuntimes.some((item) => item.runtimeId === current)) {
        return current;
      }
      return supportedRuntimes[0]?.runtimeId ?? '';
    });
  }, [supportedRuntimes]);

  const loadTerminals = useCallback((signal?: AbortSignal) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    return chatApi
      .listInteractiveTerminals(signal)
      .then((next) => {
        if (seq !== requestSeq.current || signal?.aborted) return;
        setTerminals(next);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (seq !== requestSeq.current || signal?.aborted) return;
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      })
      .finally(() => {
        if (seq === requestSeq.current && !signal?.aborted) {
          setLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadTerminals(controller.signal);
    return () => {
      // Closing drawer or switching chat ONLY aborts read and unmounts view;
      // NEVER calls POST /close on any background interactive terminal!
      controller.abort();
    };
  }, [loadTerminals]);

  const matchingTerminals = useMemo(() => {
    if (!chatDirectory) return terminals;
    return terminals.filter((terminal) => terminal.workspaceDirectory === chatDirectory);
  }, [chatDirectory, terminals]);

  const visibleTerminals = showAllDirs || !chatDirectory ? terminals : matchingTerminals;
  const activeTerminal =
    activeTerminalId === null
      ? null
      : terminals.find((item) => item.terminalId === activeTerminalId) ?? null;

  const canCreateHere =
    !creating &&
    Boolean(chatDirectory) &&
    selectedRuntimeId !== '' &&
    supportedRuntimes.some((item) => item.runtimeId === selectedRuntimeId);

  const handleCreate = async () => {
    if (!canCreateHere || !chatDirectory) return;
    setCreating(true);
    setCreateError(null);
    const operationId = createOpIdRef.current ?? createOperationId();
    createOpIdRef.current = operationId;
    try {
      const created = await chatApi.createInteractiveTerminal({
        runtimeId: selectedRuntimeId,
        directory: chatDirectory,
        operationId
      });
      createOpIdRef.current = null;
      setTerminals((current) => [
        created,
        ...current.filter((item) => item.terminalId !== created.terminalId)
      ]);
      setActiveTerminalId(created.terminalId);
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        createOpIdRef.current = null;
      }
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <section
      className="chat-terminal-drawer"
      aria-label="项目终端抽屉"
    >
      <div className="chat-terminal-drawer__bar">
        <div className="chat-terminal-drawer__title">
          <TerminalSquare size={15} aria-hidden="true" />
          <strong>项目终端</strong>
          <span className="chat-terminal-drawer__dir" title={chatDirectory ?? '未关联项目目录'}>
            {chatDirectory ?? '未关联项目目录'}
          </span>
        </div>

        <div className="chat-terminal-drawer__controls">
          {activeTerminal !== null && onOpenTerminalFull ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() => onOpenTerminalFull(activeTerminal)}
            >
              <ExternalLink size={12} aria-hidden="true" />
              独立视图
            </button>
          ) : null}
          {activeTerminal === null ? (
            <>
              {chatDirectory && terminals.length > matchingTerminals.length ? (
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => setShowAllDirs((value) => !value)}
                >
                  {showAllDirs
                    ? `仅看当前目录 (${matchingTerminals.length})`
                    : `查看全部 (${terminals.length})`}
                </button>
              ) : null}
              <button
                type="button"
                className="quiet-button"
                onClick={() => void loadTerminals()}
                disabled={loading}
              >
                <RefreshCw size={12} className={loading ? 'spin' : undefined} aria-hidden="true" />
                刷新
              </button>
              {supportedRuntimes.length > 1 ? (
                <select
                  aria-label="选择支持交互终端的 Codex 运行时"
                  value={selectedRuntimeId}
                  onChange={(event) => setSelectedRuntimeId(event.target.value)}
                  disabled={creating}
                  style={{ minHeight: 28, fontSize: 12 }}
                >
                  {supportedRuntimes.map((runtime) => (
                    <option key={runtime.runtimeId} value={runtime.runtimeId}>
                      {runtimeDisplayName(runtime.kind, runtime.brand)} ·{' '}
                      {runtime.version || '未确认'}
                    </option>
                  ))}
                </select>
              ) : null}
              <button
                type="button"
                className="primary-button"
                onClick={() => void handleCreate()}
                disabled={!canCreateHere}
                title={
                  !chatDirectory
                    ? '当前对话未关联项目目录，请先用 /cd 设定目录'
                    : supportedRuntimes.length === 0
                      ? '当前没有支持交互终端的已登记 Codex 运行时'
                      : '在当前对话目录下新建受管 Codex 交互终端'
                }
                style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              >
                <Plus size={12} aria-hidden="true" />
                {creating ? '创建中…' : '新建 Codex 终端'}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="icon-button"
            aria-label="收起项目终端抽屉"
            title="收起项目终端（不会关闭后台进程）"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="chat-terminal-drawer__body">
        {createError ? <ErrorNotice message={createError} /> : null}
        {error ? (
          <ErrorNotice message={error} onRetry={() => void loadTerminals()} />
        ) : activeTerminalId !== null ? (
          <div className="chat-terminal-drawer__embedded">
            <TerminalDetailPage
              terminalId={activeTerminalId}
              onBack={() => {
                setActiveTerminalId(null);
                void loadTerminals();
              }}
            />
          </div>
        ) : loading && terminals.length === 0 ? (
          <LoadingState label="正在读取项目受管终端…" />
        ) : (
          <>
            {supportedRuntimes.length === 0 ? (
              <div className="config-notice" role="status" style={{ marginTop: 0 }}>
                <span>
                  {unsupportedRuntimes.length > 0
                    ? `当前已登记的运行时（${unsupportedRuntimes
                        .slice(0, 3)
                        .map(
                          (item) =>
                            `${runtimeDisplayName(item.kind, item.brand)}：${unsupportedReason(item)}`
                        )
                        .join('；')}）暂不支持交互终端；仅已登记且支持交互终端的 Codex CLI 可新建。`
                    : '尚未登记支持受管交互终端的 Codex CLI 运行时。'}
                </span>
                {onOpenRuntimes ? (
                  <button type="button" className="quiet-button" onClick={onOpenRuntimes}>
                    前往运行时
                  </button>
                ) : null}
              </div>
            ) : null}

            {visibleTerminals.length === 0 ? (
              <p className="config-muted-block" role="status">
                {chatDirectory
                  ? '当前项目目录下尚无受管交互终端。可点击右上角「新建 Codex 终端」，关闭抽屉不会终止后台进程。'
                  : '当前对话尚未关联项目目录；输入 /cd 设定目录后即可按目录管理受管交互终端。'}
              </p>
            ) : (
              <ul className="chat-terminal-drawer__list">
                {visibleTerminals.map((terminal) => (
                  <li className="chat-terminal-drawer__row" key={terminal.terminalId}>
                    <div className="chat-terminal-drawer__row-info">
                      <strong>{formatTerminalTitle(terminal)}</strong>
                      <span>
                        {terminal.workspaceDirectory} · PID {terminal.identity.pid} · 第{' '}
                        {terminal.generation} 代 · {terminal.cols}×{terminal.rows}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <StatusBadge
                        tone={
                          terminal.state === 'live'
                            ? 'complete'
                            : terminal.state === 'finished'
                              ? 'attention'
                              : 'neutral'
                        }
                      >
                        {terminal.state === 'live'
                          ? '运行中'
                          : terminal.state === 'finished'
                            ? '已结束'
                            : '已关闭'}
                      </StatusBadge>
                      <button
                        type="button"
                        className="quiet-button"
                        onClick={() => setActiveTerminalId(terminal.terminalId)}
                      >
                        抽屉内打开
                      </button>
                      {onOpenTerminalFull ? (
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => onOpenTerminalFull(terminal)}
                        >
                          <ExternalLink size={12} aria-hidden="true" />
                          完整视图
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
