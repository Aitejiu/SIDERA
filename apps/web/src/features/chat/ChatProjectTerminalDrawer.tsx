import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Plus, RefreshCw, TerminalSquare, X } from 'lucide-react';

import type { RuntimeInstallation } from './types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import { runtimeDisplayName } from '../runtimes/runtimeCatalog.js';
import { TerminalDetailPage } from '../terminals/TerminalDetailPage.js';
import {
  formatTerminalTitle,
  isAmbiguousCreateError
} from '../terminals/TerminalsListPage.js';
import type { InteractiveTerminalSnapshot } from '../terminals/types.js';
import { createOperationId } from '../terminals/viewerId.js';

interface PendingDrawerTerminalCreate {
  readonly operationId: string;
  readonly runtimeId: string;
  readonly directory: string;
  readonly errorMessage: string;
  readonly baselineTerminalIds: readonly string[];
}

const pendingDrawerCreates = new Map<string, PendingDrawerTerminalCreate>();

export function clearPendingDrawerTerminalCreates(): void {
  pendingDrawerCreates.clear();
}

function pendingCreateKey(chatId: string | undefined, chatDirectory: string | undefined): string {
  return chatId ? `chat:${chatId}:${chatDirectory ?? ''}` : `dir:${chatDirectory ?? ''}`;
}

interface ChatProjectTerminalDrawerProps {
  readonly chatId?: string;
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
  chatId,
  chatDirectory,
  runtimes,
  onClose,
  onOpenTerminalFull,
  onOpenRuntimes
}: ChatProjectTerminalDrawerProps) {
  const pendingKey = pendingCreateKey(chatId, chatDirectory);
  const [terminals, setTerminals] = useState<readonly InteractiveTerminalSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAllDirs, setShowAllDirs] = useState(false);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [pendingCreate, setPendingCreate] = useState<PendingDrawerTerminalCreate | null>(
    () => pendingDrawerCreates.get(pendingKey) ?? null
  );
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string>(
    () => pendingDrawerCreates.get(pendingKey)?.runtimeId ?? ''
  );
  const requestSeq = useRef(0);
  const mountedRef = useRef(true);
  const pendingKeyRef = useRef(pendingKey);
  pendingKeyRef.current = pendingKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const saved = pendingDrawerCreates.get(pendingKey) ?? null;
    setPendingCreate(saved);
    setCreateError(null);
    if (saved !== null) {
      setSelectedRuntimeId(saved.runtimeId);
    }
  }, [pendingKey]);

  const supportedRuntimes = useMemo(
    () => runtimes.filter(isInteractiveSupported),
    [runtimes]
  );
  const unsupportedRuntimes = useMemo(
    () => runtimes.filter((runtime) => !isInteractiveSupported(runtime)),
    [runtimes]
  );

  useEffect(() => {
    if (pendingCreate !== null) {
      setSelectedRuntimeId(pendingCreate.runtimeId);
      return;
    }
    setSelectedRuntimeId((current) => {
      if (current !== '' && supportedRuntimes.some((item) => item.runtimeId === current)) {
        return current;
      }
      return supportedRuntimes[0]?.runtimeId ?? '';
    });
  }, [pendingCreate, supportedRuntimes]);

  const loadTerminals = useCallback((signal?: AbortSignal, reconcilePending = false) => {
    const seq = ++requestSeq.current;
    const keyAtStart = pendingKeyRef.current;
    setLoading(true);
    setError(null);
    return chatApi
      .listInteractiveTerminals(signal)
      .then((next) => {
        if (!mountedRef.current || seq !== requestSeq.current || signal?.aborted) return;
        setTerminals(next);
        setError(null);
        if (reconcilePending) {
          const pending = pendingDrawerCreates.get(keyAtStart);
          if (pending !== undefined) {
            const baseline = new Set(pending.baselineTerminalIds);
            const matched = next.find(
              (terminal) =>
                !baseline.has(terminal.terminalId) &&
                terminal.runtimeId === pending.runtimeId &&
                terminal.workspaceDirectory === pending.directory &&
                terminal.state === 'live'
            );
            if (matched !== undefined) {
              pendingDrawerCreates.delete(keyAtStart);
              setPendingCreate(null);
              setCreateError(null);
              setActiveTerminalId(matched.terminalId);
            }
          }
        }
      })
      .catch((loadError: unknown) => {
        if (!mountedRef.current || seq !== requestSeq.current || signal?.aborted) return;
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      })
      .finally(() => {
        if (mountedRef.current && seq === requestSeq.current && !signal?.aborted) {
          setLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadTerminals(controller.signal, false);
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
    pendingCreate === null &&
    Boolean(chatDirectory) &&
    selectedRuntimeId !== '' &&
    supportedRuntimes.some((item) => item.runtimeId === selectedRuntimeId);

  const submitCreate = async (params: {
    readonly operationId: string;
    readonly runtimeId: string;
    readonly directory: string;
    readonly baselineTerminalIds: readonly string[];
  }) => {
    const keyAtSubmit = pendingKeyRef.current;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await chatApi.createInteractiveTerminal({
        runtimeId: params.runtimeId,
        directory: params.directory,
        operationId: params.operationId
      });
      pendingDrawerCreates.delete(keyAtSubmit);
      if (!mountedRef.current || pendingKeyRef.current !== keyAtSubmit) return;
      setPendingCreate(null);
      setTerminals((current) => [
        created,
        ...current.filter((item) => item.terminalId !== created.terminalId)
      ]);
      setActiveTerminalId(created.terminalId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isAmbiguousCreateError(err)) {
        const unresolved: PendingDrawerTerminalCreate = {
          operationId: params.operationId,
          runtimeId: params.runtimeId,
          directory: params.directory,
          errorMessage: message,
          baselineTerminalIds: params.baselineTerminalIds
        };
        pendingDrawerCreates.set(keyAtSubmit, unresolved);
        if (mountedRef.current && pendingKeyRef.current === keyAtSubmit) {
          setPendingCreate(unresolved);
        }
      } else {
        pendingDrawerCreates.delete(keyAtSubmit);
        if (mountedRef.current && pendingKeyRef.current === keyAtSubmit) {
          setPendingCreate(null);
          setCreateError(message);
        }
      }
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  const handleCreate = async () => {
    if (!canCreateHere || !chatDirectory) return;
    await submitCreate({
      operationId: createOperationId(),
      runtimeId: selectedRuntimeId,
      directory: chatDirectory,
      baselineTerminalIds: terminals.map((item) => item.terminalId)
    });
  };

  const handleRetryPending = async () => {
    if (creating || pendingCreate === null) return;
    await submitCreate(pendingCreate);
  };

  const handleAbandonPending = () => {
    if (creating) return;
    pendingDrawerCreates.delete(pendingKey);
    setPendingCreate(null);
    setCreateError(null);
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
                onClick={() => void loadTerminals(undefined, pendingCreate !== null)}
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
                  disabled={creating || pendingCreate !== null}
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
                  pendingCreate !== null
                    ? '已有未决终端创建正在核对中，请先用原操作重试或显式放弃'
                    : !chatDirectory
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
        {pendingCreate !== null ? (
          <div className="config-notice config-notice--attention" role="alert" style={{ marginTop: 0 }}>
            <span>
              终端创建结果未决（{pendingCreate.errorMessage}）。已锁定原请求参数与操作身份，避免重复启动新终端；请核对列表或使用原操作重试。
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void loadTerminals(undefined, true)}
              disabled={loading || creating}
            >
              刷新列表核对
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void handleRetryPending()}
              disabled={creating}
            >
              {creating ? '重试中…' : '用原操作重试'}
            </button>
            <button
              type="button"
              className="quiet-button"
              onClick={handleAbandonPending}
              disabled={creating}
            >
              放弃未决创建
            </button>
          </div>
        ) : null}
        {createError ? <ErrorNotice message={createError} /> : null}
        {error ? (
          <ErrorNotice message={error} onRetry={() => void loadTerminals(undefined, pendingCreate !== null)} />
        ) : activeTerminalId !== null ? (
          <div className="chat-terminal-drawer__embedded">
            <TerminalDetailPage
              terminalId={activeTerminalId}
              onBack={() => {
                setActiveTerminalId(null);
                void loadTerminals(undefined, false);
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
