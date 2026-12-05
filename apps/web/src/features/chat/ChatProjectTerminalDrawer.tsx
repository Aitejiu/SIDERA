import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Plus, RefreshCw, TerminalSquare, X } from 'lucide-react';

import type { RuntimeInstallation } from './types.js';
import { chatApi } from '../../shared/api/client.js';
import { ErrorNotice, LoadingState, StatusBadge } from '../config/layout.js';
import {
  classifyInstallationOrigin,
  formatRuntimeVersion,
  groupRuntimesByKind,
  runtimeDisplayName
} from '../runtimes/runtimeCatalog.js';
import { TerminalDetailPage } from '../terminals/TerminalDetailPage.js';
import {
  formatTerminalTitle,
  isAmbiguousCreateError
} from '../terminals/TerminalsListPage.js';
import type { InteractiveTerminalSnapshot } from '../terminals/types.js';
import { createOperationId } from '../terminals/viewerId.js';

export type DrawerTerminalCreateRecord =
  | {
      readonly phase: 'in_flight';
      readonly operationId: string;
      readonly runtimeId: string;
      readonly directory: string;
    }
  | {
      readonly phase: 'unresolved';
      readonly operationId: string;
      readonly runtimeId: string;
      readonly directory: string;
      readonly errorMessage: string;
    };

type DrawerCreateEvent =
  | { readonly type: 'record_changed'; readonly key: string }
  | {
      readonly type: 'resolved';
      readonly key: string;
      readonly terminal: InteractiveTerminalSnapshot;
    }
  | {
      readonly type: 'deterministic_error';
      readonly key: string;
      readonly message: string;
    };

const drawerCreateRecords = new Map<string, DrawerTerminalCreateRecord>();
const drawerCreateListeners = new Set<(event: DrawerCreateEvent) => void>();

function notifyDrawerCreateListeners(event: DrawerCreateEvent): void {
  for (const listener of drawerCreateListeners) {
    listener(event);
  }
}

export function clearPendingDrawerTerminalCreates(): void {
  const keys = [...drawerCreateRecords.keys()];
  drawerCreateRecords.clear();
  for (const key of keys) {
    notifyDrawerCreateListeners({ type: 'record_changed', key });
  }
}

function executeDrawerCreate(
  key: string,
  params: {
    readonly operationId: string;
    readonly runtimeId: string;
    readonly directory: string;
  }
): Promise<void> {
  const existing = drawerCreateRecords.get(key);
  if (existing?.phase === 'in_flight') {
    return Promise.resolve();
  }
  drawerCreateRecords.set(key, {
    phase: 'in_flight',
    operationId: params.operationId,
    runtimeId: params.runtimeId,
    directory: params.directory
  });
  notifyDrawerCreateListeners({ type: 'record_changed', key });

  const onRejected = (err: unknown): void => {
    const current = drawerCreateRecords.get(key);
    if (!current || current.operationId !== params.operationId) return;
    const message = err instanceof Error ? err.message : String(err);
    if (isAmbiguousCreateError(err)) {
      drawerCreateRecords.set(key, {
        phase: 'unresolved',
        operationId: params.operationId,
        runtimeId: params.runtimeId,
        directory: params.directory,
        errorMessage: message
      });
      notifyDrawerCreateListeners({ type: 'record_changed', key });
    } else {
      drawerCreateRecords.delete(key);
      notifyDrawerCreateListeners({
        type: 'deterministic_error',
        key,
        message
      });
    }
  };

  return Promise.resolve()
    .then(() =>
      chatApi.createInteractiveTerminal({
        runtimeId: params.runtimeId,
        directory: params.directory,
        operationId: params.operationId
      })
    )
    .then((created) => {
      const current = drawerCreateRecords.get(key);
      if (!current || current.operationId !== params.operationId) return;
      drawerCreateRecords.delete(key);
      notifyDrawerCreateListeners({
        type: 'resolved',
        key,
        terminal: created
      });
    }, onRejected);
}

function pendingCreateKey(chatId: string | undefined, chatDirectory: string | undefined): string {
  return chatId ? `chat:${chatId}:${chatDirectory ?? ''}` : `dir:${chatDirectory ?? ''}`;
}

interface ChatProjectTerminalDrawerProps {
  readonly chatId?: string;
  readonly chatDirectory: string | undefined;
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly onClose: () => void;
  readonly onOpenTerminalFull?: (terminal: InteractiveTerminalSnapshot) => void;
  readonly onOpenRuntimes?: () => void;
  readonly onActiveTerminalsChange?: (hasActive: boolean) => void;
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
  runtimePreferences = {},
  onClose,
  onOpenTerminalFull,
  onOpenRuntimes,
  onActiveTerminalsChange
}: ChatProjectTerminalDrawerProps) {
  const pendingKey = pendingCreateKey(chatId, chatDirectory);
  const [terminals, setTerminals] = useState<readonly InteractiveTerminalSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAllDirs, setShowAllDirs] = useState(false);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createRecord, setCreateRecord] = useState<DrawerTerminalCreateRecord | null>(
    () => drawerCreateRecords.get(pendingKey) ?? null
  );
  const [selectedRuntimeId, setSelectedRuntimeId] = useState<string>(
    () => drawerCreateRecords.get(pendingKey)?.runtimeId ?? ''
  );
  const [showVersionSwitcher, setShowVersionSwitcher] = useState(false);
  const requestSeq = useRef(0);
  const mountedRef = useRef(true);
  const committedPendingKeyRef = useRef(pendingKey);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    const switchedKey = committedPendingKeyRef.current !== pendingKey;
    committedPendingKeyRef.current = pendingKey;
    const saved = drawerCreateRecords.get(pendingKey) ?? null;
    setCreateRecord(saved);
    setCreateError(null);
    if (switchedKey) {
      setActiveTerminalId(null);
    }
    if (saved !== null) {
      setSelectedRuntimeId(saved.runtimeId);
    }

    const listener = (event: DrawerCreateEvent) => {
      if (
        !mountedRef.current ||
        event.key !== pendingKey ||
        committedPendingKeyRef.current !== pendingKey
      ) {
        return;
      }
      if (event.type === 'record_changed') {
        const next = drawerCreateRecords.get(pendingKey) ?? null;
        setCreateRecord(next);
        if (next !== null) {
          setSelectedRuntimeId(next.runtimeId);
          setCreateError(null);
        }
      } else if (event.type === 'resolved') {
        requestSeq.current += 1;
        setLoading(false);
        setError(null);
        setCreateRecord(drawerCreateRecords.get(pendingKey) ?? null);
        setCreateError(null);
        setTerminals((current) => [
          event.terminal,
          ...current.filter((item) => item.terminalId !== event.terminal.terminalId)
        ]);
        setActiveTerminalId(event.terminal.terminalId);
      } else if (event.type === 'deterministic_error') {
        setCreateRecord(drawerCreateRecords.get(pendingKey) ?? null);
        setCreateError(event.message);
      }
    };

    drawerCreateListeners.add(listener);
    return () => {
      drawerCreateListeners.delete(listener);
    };
  }, [pendingKey]);

  const creating = createRecord?.phase === 'in_flight';
  const pendingCreate = createRecord?.phase === 'unresolved' ? createRecord : null;
  const createLocked = createRecord !== null;

  const brandGroups = useMemo(
    () => groupRuntimesByKind(runtimes, runtimePreferences),
    [runtimePreferences, runtimes]
  );
  const supportedBrandGroups = useMemo(
    () =>
      groupRuntimesByKind(
        runtimes.filter(isInteractiveSupported),
        runtimePreferences
      ),
    [runtimePreferences, runtimes]
  );
  const supportedRuntimes = useMemo(
    () => supportedBrandGroups.flatMap((group) => group.installations),
    [supportedBrandGroups]
  );
  const unsupportedRuntimes = useMemo(
    () =>
      brandGroups
        .filter((group) => !group.installations.some(isInteractiveSupported))
        .map((group) => group.preferred),
    [brandGroups]
  );
  const activeBrandGroup = useMemo(
    () =>
      supportedBrandGroups.find((group) =>
        group.installations.some((item) => item.runtimeId === selectedRuntimeId)
      ) ?? supportedBrandGroups[0] ?? null,
    [selectedRuntimeId, supportedBrandGroups]
  );
  const selectedRuntime =
    activeBrandGroup?.installations.find((item) => item.runtimeId === selectedRuntimeId) ??
    activeBrandGroup?.preferred ??
    null;

  useEffect(() => {
    if (createRecord !== null) {
      setSelectedRuntimeId(createRecord.runtimeId);
      setShowVersionSwitcher(false);
      return;
    }
    setSelectedRuntimeId((current) => {
      if (current !== '' && supportedRuntimes.some((item) => item.runtimeId === current)) {
        return current;
      }
      return supportedBrandGroups[0]?.preferred.runtimeId ?? '';
    });
  }, [createRecord, supportedBrandGroups, supportedRuntimes]);

  const loadTerminals = useCallback((signal?: AbortSignal) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    return chatApi
      .listInteractiveTerminals(signal)
      .then((next) => {
        if (!mountedRef.current || seq !== requestSeq.current || signal?.aborted) return;
        setTerminals(next);
        setError(null);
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

  useEffect(() => {
    if (loading || error !== null || onActiveTerminalsChange === undefined) return;
    const relevant = chatDirectory ? matchingTerminals : terminals;
    onActiveTerminalsChange(relevant.some((item) => item.state === 'live'));
  }, [chatDirectory, error, loading, matchingTerminals, onActiveTerminalsChange, terminals]);
  const activeTerminal =
    activeTerminalId === null
      ? null
      : terminals.find((item) => item.terminalId === activeTerminalId) ?? null;

  const canCreateHere =
    !createLocked &&
    Boolean(chatDirectory) &&
    selectedRuntimeId !== '' &&
    supportedRuntimes.some((item) => item.runtimeId === selectedRuntimeId);

  const handleCreate = async () => {
    if (!canCreateHere || !chatDirectory) return;
    setCreateError(null);
    await executeDrawerCreate(pendingKey, {
      operationId: createOperationId(),
      runtimeId: selectedRuntimeId,
      directory: chatDirectory
    });
  };

  const handleRetryPending = async () => {
    if (pendingCreate === null) return;
    setCreateError(null);
    await executeDrawerCreate(pendingKey, {
      operationId: pendingCreate.operationId,
      runtimeId: pendingCreate.runtimeId,
      directory: pendingCreate.directory
    });
  };

  const handleAbandonPending = () => {
    const current = drawerCreateRecords.get(pendingKey);
    if (!current || current.phase !== 'unresolved') return;
    drawerCreateRecords.delete(pendingKey);
    notifyDrawerCreateListeners({ type: 'record_changed', key: pendingKey });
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
                onClick={() => void loadTerminals()}
                disabled={loading}
              >
                <RefreshCw size={12} className={loading ? 'spin' : undefined} aria-hidden="true" />
                刷新
              </button>
              {supportedBrandGroups.length > 1 ? (
                <select
                  aria-label="选择支持交互终端的 CLI 品牌"
                  value={activeBrandGroup?.kind ?? ''}
                  onChange={(event) => {
                    const nextGroup = supportedBrandGroups.find(
                      (group) => group.kind === event.target.value
                    );
                    if (nextGroup) {
                      setSelectedRuntimeId(nextGroup.preferred.runtimeId);
                      setShowVersionSwitcher(false);
                    }
                  }}
                  disabled={createLocked}
                  style={{ minHeight: 28, fontSize: 12 }}
                >
                  {supportedBrandGroups.map((group) => (
                    <option key={group.kind} value={group.kind}>
                      {group.displayName} · {formatRuntimeVersion(group.preferred.version)} ·{' '}
                      {classifyInstallationOrigin(group.preferred.executablePath).label}
                    </option>
                  ))}
                </select>
              ) : selectedRuntime !== null ? (
                <span className="config-badge tabular-nums">
                  {runtimeDisplayName(selectedRuntime.kind, selectedRuntime.brand)} ·{' '}
                  {formatRuntimeVersion(selectedRuntime.version)} ·{' '}
                  {classifyInstallationOrigin(selectedRuntime.executablePath).label}
                </span>
              ) : null}
              {activeBrandGroup !== null && activeBrandGroup.installations.length > 1 ? (
                <>
                  <button
                    type="button"
                    className="quiet-button"
                    aria-expanded={showVersionSwitcher}
                    disabled={createLocked}
                    onClick={() => setShowVersionSwitcher((open) => !open)}
                    style={{ minHeight: 28, padding: '0 8px', fontSize: 12 }}
                  >
                    {showVersionSwitcher ? '收起版本' : '切换版本'}
                  </button>
                  {showVersionSwitcher ? (
                    <select
                      aria-label="选择该品牌交互终端版本"
                      value={selectedRuntimeId}
                      onChange={(event) => setSelectedRuntimeId(event.target.value)}
                      disabled={createLocked}
                      style={{ minHeight: 28, fontSize: 12 }}
                    >
                      {activeBrandGroup.installations.map((runtime) => (
                        <option key={runtime.runtimeId} value={runtime.runtimeId}>
                          {formatRuntimeVersion(runtime.version)} ·{' '}
                          {classifyInstallationOrigin(runtime.executablePath).label}
                          {runtime.runtimeId === activeBrandGroup.preferred.runtimeId
                            ? ' · 首选'
                            : ''}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </>
              ) : null}
              <button
                type="button"
                className="primary-button"
                onClick={() => void handleCreate()}
                disabled={!canCreateHere}
                title={
                  creating
                    ? '终端创建请求正在进行中，已锁定原操作身份'
                    : pendingCreate !== null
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
                {creating ? '正在启动…' : '新建 Codex 终端'}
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
        {creating ? (
          <div className="config-notice" role="status" style={{ marginTop: 0 }}>
            <span>
              正在启动受管交互终端（已锁定原操作身份，收起抽屉不会中断该请求）…
            </span>
          </div>
        ) : pendingCreate !== null ? (
          <div className="config-notice config-notice--attention" role="alert" style={{ marginTop: 0 }}>
            <span>
              终端创建结果未决（{pendingCreate.errorMessage}）。已锁定原请求参数与操作身份，避免重复启动新终端；请核对列表或使用原操作重试。
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void loadTerminals()}
              disabled={loading}
            >
              刷新列表核对
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => void handleRetryPending()}
            >
              用原操作重试
            </button>
            <button
              type="button"
              className="quiet-button"
              onClick={handleAbandonPending}
            >
              放弃未决创建
            </button>
          </div>
        ) : null}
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
