import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent
} from 'react';
import {
  ArrowLeft,
  CornerDownLeft,
  Hand,
  KeyRound,
  Lock,
  OctagonX,
  RefreshCw,
  RotateCcw,
  Trash2
} from 'lucide-react';

import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import {
  ErrorNotice,
  LoadingState,
  StatusBadge,
  type StatusTone
} from '../config/layout.js';
import { isComposingKey } from './imeGuard.js';
import {
  createPtyResizeCoalescer,
  PTY_RESIZE_SETTLE_MS,
  type PtyResizeCoalescer
} from './ptyResizeCoalescer.js';
import { QUICK_TERMINAL_KEYS, textToKeyTokens } from './terminalKeyTokens.js';
import { createTerminalWriteQueue } from './terminalWriteQueue.js';
import { formatTerminalTitle } from './TerminalsListPage.js';
import type { InteractiveTerminalSnapshot } from './types.js';
import { useInteractiveTerminal } from './useInteractiveTerminal.js';
import { createOperationId, createViewerId } from './viewerId.js';

const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

type AmbiguousOperation =
  | {
      readonly kind: 'input';
      readonly label: string;
      readonly operationId: string;
      readonly generation: number;
      readonly leaseId: string;
      readonly viewerId: string;
      readonly text: string;
      readonly clearsDraft: true;
    }
  | {
      readonly kind: 'keys';
      readonly label: string;
      readonly operationId: string;
      readonly generation: number;
      readonly leaseId: string;
      readonly viewerId: string;
      readonly keys: readonly string[];
      readonly clearsDraft: boolean;
    }
  | {
      readonly kind: 'interrupt';
      readonly label: string;
      readonly operationId: string;
      readonly generation: number;
      readonly leaseId: string;
      readonly viewerId: string;
    }
  | {
      readonly kind: 'resize';
      readonly label: string;
      readonly operationId: string;
      readonly generation: number;
      readonly leaseId: string;
      readonly viewerId: string;
      readonly cols: number;
      readonly rows: number;
    }
  | {
      readonly kind: 'recreate';
      readonly label: string;
      readonly operationId: string;
      readonly expectedGeneration: number;
      readonly cols?: number;
      readonly rows?: number;
    };

function isConflictRefreshError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return (
    error.status === 403 ||
    (error.status === 409 &&
      (error.reasonCode === 'terminal_lease_expired' ||
        error.reasonCode === 'terminal_control_held' ||
        error.reasonCode === 'terminal_generation_mismatch' ||
        error.reasonCode === 'terminal_not_live' ||
        error.reasonCode === 'operation_conflict'))
  );
}

function isAmbiguousError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return (
    error.status === 503 ||
    error.reasonCode === 'terminal_operation_ambiguous' ||
    error.reasonCode === 'operation_in_progress' ||
    error.reasonCode === 'herdr_core_unavailable' ||
    error.reasonCode === 'interactive_terminal_unavailable'
  );
}

function translateTerminalError(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return '网络连接中断或响应未返回，操作结果未决；可点击「按原操作重试」复用原 operationId 核对。';
  }
  switch (error.reasonCode) {
    case 'terminal_control_required':
      return '当前视图未持有控制权，已拦截本次写入并同步最新控制状态；输入框内容已保留。';
    case 'terminal_control_held':
      return '另一视图正在控制该终端，需等待对方释放控制；不会静默抢占。';
    case 'terminal_lease_expired':
      return '本视图的控制租约已失效，已保留输入框内容并同步最新控制状态。';
    case 'terminal_generation_mismatch':
      return '终端已重建至新世代，旧世代操作已被拦截；已保留输入框内容并同步最新状态。';
    case 'terminal_not_live':
      return '终端已不在运行态，无法继续写入；已同步最新状态。';
    case 'operation_conflict':
      return '操作标识与先前请求冲突，未重复执行；已同步最新状态。';
    case 'operation_in_progress':
      return '同一操作仍在执行中，可点击「按原操作重试」复用原 operationId 核对结果。';
    case 'terminal_operation_ambiguous':
    case 'herdr_core_unavailable':
    case 'interactive_terminal_unavailable':
      return `${error.message} 操作结果未决，可点击「按原操作重试」复用原 operationId。`;
    default:
      return error.message;
  }
}

function lifecycleLabel(snapshot: InteractiveTerminalSnapshot): {
  readonly label: string;
  readonly tone: StatusTone;
} {
  if (snapshot.state === 'live') return { label: '运行中', tone: 'complete' };
  if (snapshot.state === 'finished') return { label: '已结束', tone: 'attention' };
  return { label: '已关闭', tone: 'neutral' };
}

function formatExitDetails(snapshot: InteractiveTerminalSnapshot): string | null {
  if (snapshot.state === 'live') return null;
  const parts: string[] = [];
  if (snapshot.exitCode !== null) parts.push(`退出码 ${snapshot.exitCode}`);
  if (snapshot.signal !== null) parts.push(`信号 ${snapshot.signal}`);
  if (snapshot.exitReason !== null && snapshot.exitReason !== '') {
    parts.push(`原因：${snapshot.exitReason}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '进程已退出';
}

export interface TerminalDetailPageProps {
  readonly terminalId: string;
  /** Optional override for deterministic dual-instance tests; real views always generate an in-memory UUID. */
  readonly viewerId?: string;
  readonly onBack: () => void;
  readonly onObjectTitle?: (title: string) => void;
}

export function TerminalDetailPage({
  terminalId,
  viewerId: injectedViewerId,
  onBack,
  onObjectTitle
}: TerminalDetailPageProps) {
  const [viewerId] = useState<string>(() => injectedViewerId ?? createViewerId());
  const [draftText, setDraftText] = useState('');
  const [colsDraft, setColsDraft] = useState('100');
  const [rowsDraft, setRowsDraft] = useState('30');
  const [controlBusy, setControlBusy] = useState(false);
  const [writeBusy, setWriteBusy] = useState(false);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [ambiguousOp, setAmbiguousOp] = useState<AmbiguousOperation | null>(null);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);

  const acquireBtnRef = useRef<HTMLButtonElement>(null);
  const releaseBtnRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusRef = useRef<'input' | 'acquire' | null>(null);

  const writeQueueRef = useRef(createTerminalWriteQueue());
  const resizeCoalescerRef = useRef<PtyResizeCoalescer | null>(null);
  const snapshotRef = useRef<InteractiveTerminalSnapshot | null>(null);
  const isControllerRef = useRef(false);
  const mountedRef = useRef(true);

  const handleLoseControl = useCallback(() => {
    resizeCoalescerRef.current?.cancel();
  }, []);

  const handleGenerationChanged = useCallback(() => {
    resizeCoalescerRef.current?.cancel();
    setAmbiguousOp(null);
  }, []);

  const handleAuthoritativeSize = useCallback((cols: number, rows: number) => {
    resizeCoalescerRef.current?.syncCommitted(cols, rows);
    setColsDraft(String(cols));
    setRowsDraft(String(rows));
  }, []);

  const {
    snapshot,
    screen,
    loading,
    notFound,
    loadError,
    streamState,
    isController,
    applyAuthoritativeSnapshot,
    refreshSnapshot,
    scheduleScreenRefresh
  } = useInteractiveTerminal({
    terminalId,
    viewerId,
    onLoseControl: handleLoseControl,
    onGenerationChanged: handleGenerationChanged,
    onAuthoritativeSize: handleAuthoritativeSize
  });

  snapshotRef.current = snapshot;
  isControllerRef.current = isController;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resizeCoalescerRef.current?.cancel();
      resizeCoalescerRef.current = null;
    };
  }, [terminalId]);

  useEffect(() => {
    if (snapshot !== null) {
      onObjectTitle?.(formatTerminalTitle(snapshot));
    }
  }, [onObjectTitle, snapshot]);

  // Smooth focus handoff only for explicit local Acquire / Release clicks;
  // remote SSE events from other tabs leave pendingFocusRef null and never steal focus.
  useLayoutEffect(() => {
    const target = pendingFocusRef.current;
    if (target === null || controlBusy) return;
    if (target === 'input' && isController) {
      pendingFocusRef.current = null;
      if (inputRef.current && !inputRef.current.disabled) {
        inputRef.current.focus();
      }
    } else if (target === 'acquire' && !isController) {
      pendingFocusRef.current = null;
      if (acquireBtnRef.current && !acquireBtnRef.current.disabled) {
        acquireBtnRef.current.focus();
      }
    }
  }, [controlBusy, isController]);

  const executeAmbiguousOrWrite = useCallback(
    async (op: AmbiguousOperation) => {
      if (op.kind === 'recreate') {
        setLifecycleBusy(true);
        setActionError(null);
        try {
          const recreated = await chatApi.recreateInteractiveTerminal(terminalId, {
            expectedGeneration: op.expectedGeneration,
            operationId: op.operationId,
            ...(op.cols === undefined ? {} : { cols: op.cols }),
            ...(op.rows === undefined ? {} : { rows: op.rows })
          });
          if (!mountedRef.current) return;
          setAmbiguousOp(null);
          applyAuthoritativeSnapshot(recreated);
        } catch (err) {
          if (!mountedRef.current) return;
          setActionError(translateTerminalError(err));
          if (isAmbiguousError(err)) {
            setAmbiguousOp(op);
          } else {
            setAmbiguousOp(null);
            if (isConflictRefreshError(err)) {
              void refreshSnapshot();
            }
          }
        } finally {
          if (mountedRef.current) setLifecycleBusy(false);
        }
        return;
      }

      setWriteBusy(true);
      setActionError(null);
      try {
        await writeQueueRef.current.enqueue(async () => {
          if (!mountedRef.current) return;
          if (op.kind === 'input') {
            await chatApi.sendInteractiveTerminalInput(terminalId, {
              generation: op.generation,
              leaseId: op.leaseId,
              viewerId: op.viewerId,
              operationId: op.operationId,
              text: op.text
            });
          } else if (op.kind === 'keys') {
            await chatApi.sendInteractiveTerminalKeys(terminalId, {
              generation: op.generation,
              leaseId: op.leaseId,
              viewerId: op.viewerId,
              operationId: op.operationId,
              keys: op.keys
            });
          } else if (op.kind === 'interrupt') {
            await chatApi.interruptInteractiveTerminal(terminalId, {
              generation: op.generation,
              leaseId: op.leaseId,
              viewerId: op.viewerId,
              operationId: op.operationId
            });
          } else {
            await chatApi.resizeInteractiveTerminal(terminalId, {
              generation: op.generation,
              leaseId: op.leaseId,
              viewerId: op.viewerId,
              operationId: op.operationId,
              cols: op.cols,
              rows: op.rows
            });
          }
        });
        if (!mountedRef.current) return;
        setAmbiguousOp(null);
        if ((op.kind === 'input' || op.kind === 'keys') && op.clearsDraft) {
          setDraftText('');
        }
        scheduleScreenRefresh();
      } catch (err) {
        if (!mountedRef.current) return;
        if (op.kind === 'resize' && snapshotRef.current !== null) {
          resizeCoalescerRef.current?.syncCommitted(
            snapshotRef.current.cols,
            snapshotRef.current.rows
          );
        }
        setActionError(translateTerminalError(err));
        if (isAmbiguousError(err)) {
          setAmbiguousOp(op);
        } else {
          setAmbiguousOp(null);
          if (isConflictRefreshError(err)) {
            void refreshSnapshot();
          }
        }
      } finally {
        if (mountedRef.current) setWriteBusy(false);
      }
    },
    [applyAuthoritativeSnapshot, refreshSnapshot, scheduleScreenRefresh, terminalId]
  );

  const sendCoalescedResize = useCallback(
    (cols: number, rows: number) => {
      const current = snapshotRef.current;
      if (
        !mountedRef.current ||
        !isControllerRef.current ||
        current === null ||
        current.state !== 'live' ||
        current.control === null ||
        current.control.viewerId !== viewerId
      ) {
        return;
      }
      void executeAmbiguousOrWrite({
        kind: 'resize',
        label: `调整尺寸至 ${cols}×${rows}`,
        operationId: createOperationId(),
        generation: current.generation,
        leaseId: current.control.leaseId,
        viewerId,
        cols,
        rows
      });
    },
    [executeAmbiguousOrWrite, viewerId]
  );

  // Initialize resize coalescer lazily only while this view holds control;
  // read-only views never attach or schedule any resize timer.
  const ensureResizeCoalescer = useCallback((): PtyResizeCoalescer => {
    if (resizeCoalescerRef.current === null) {
      const current = snapshotRef.current;
      resizeCoalescerRef.current = createPtyResizeCoalescer({
        initialSize: {
          cols: current?.cols ?? 100,
          rows: current?.rows ?? 30
        },
        settleMs: PTY_RESIZE_SETTLE_MS,
        onSend: sendCoalescedResize
      });
    }
    return resizeCoalescerRef.current;
  }, [sendCoalescedResize]);

  const focusStillUnclaimed = (trigger: HTMLElement | null): boolean => {
    const active = document.activeElement;
    return active === null || active === document.body || active === trigger;
  };

  const handleAcquireControl = async () => {
    if (!snapshot || snapshot.state !== 'live' || controlBusy) return;
    const triggerEl = acquireBtnRef.current;
    const canTransferFocus = focusStillUnclaimed(triggerEl);
    setControlBusy(true);
    setActionError(null);
    try {
      const updated = await chatApi.acquireInteractiveTerminalControl(terminalId, {
        viewerId,
        generation: snapshot.generation
      });
      if (!mountedRef.current) return;
      if (canTransferFocus && focusStillUnclaimed(triggerEl)) {
        pendingFocusRef.current = 'input';
      }
      setControlBusy(false);
      applyAuthoritativeSnapshot(updated);
    } catch (err) {
      if (!mountedRef.current) return;
      setControlBusy(false);
      setActionError(translateTerminalError(err));
      if (isConflictRefreshError(err)) {
        void refreshSnapshot();
      }
    }
  };

  const handleReleaseControl = async () => {
    if (
      !snapshot ||
      snapshot.state !== 'live' ||
      snapshot.control === null ||
      snapshot.control.viewerId !== viewerId ||
      controlBusy
    ) {
      return;
    }
    const triggerEl = releaseBtnRef.current;
    const canTransferFocus = focusStillUnclaimed(triggerEl);
    resizeCoalescerRef.current?.cancel();
    setControlBusy(true);
    setActionError(null);
    try {
      const updated = await chatApi.releaseInteractiveTerminalControl(terminalId, {
        viewerId,
        leaseId: snapshot.control.leaseId,
        generation: snapshot.generation
      });
      if (!mountedRef.current) return;
      if (canTransferFocus && focusStillUnclaimed(triggerEl)) {
        pendingFocusRef.current = 'acquire';
      }
      setAmbiguousOp(null);
      setControlBusy(false);
      applyAuthoritativeSnapshot(updated);
    } catch (err) {
      if (!mountedRef.current) return;
      setControlBusy(false);
      setActionError(translateTerminalError(err));
      if (isConflictRefreshError(err)) {
        void refreshSnapshot();
      }
    }
  };

  const activeFence = (): {
    readonly generation: number;
    readonly leaseId: string;
    readonly viewerId: string;
  } | null => {
    const current = snapshotRef.current;
    if (
      !isControllerRef.current ||
      current === null ||
      current.state !== 'live' ||
      current.control === null ||
      current.control.viewerId !== viewerId
    ) {
      return null;
    }
    return {
      generation: current.generation,
      leaseId: current.control.leaseId,
      viewerId
    };
  };

  const handleQuickKey = (token: string, label: string) => {
    const fence = activeFence();
    if (fence === null || writeBusy) return;
    void executeAmbiguousOrWrite({
      kind: 'keys',
      label: `发送按键 ${label}`,
      operationId: createOperationId(),
      ...fence,
      keys: [token],
      clearsDraft: false
    });
  };

  const handleSendKeyText = () => {
    const fence = activeFence();
    if (fence === null || writeBusy) return;
    const mapped = textToKeyTokens(draftText);
    if (!mapped.ok) {
      setActionError(mapped.message);
      return;
    }
    void executeAmbiguousOrWrite({
      kind: 'keys',
      label: '发送按键文本（不回车）',
      operationId: createOperationId(),
      ...fence,
      keys: mapped.keys,
      clearsDraft: true
    });
  };

  const handleSendInputLine = () => {
    const fence = activeFence();
    if (fence === null || writeBusy) return;
    if (draftText.length === 0) {
      setActionError('请输入要发送的整行文本。');
      return;
    }
    void executeAmbiguousOrWrite({
      kind: 'input',
      label: '发送并回车',
      operationId: createOperationId(),
      ...fence,
      text: draftText,
      clearsDraft: true
    });
  };

  const handleInterrupt = () => {
    const fence = activeFence();
    if (fence === null || writeBusy) return;
    void executeAmbiguousOrWrite({
      kind: 'interrupt',
      label: '中断 (Interrupt)',
      operationId: createOperationId(),
      ...fence
    });
  };

  const handleApplyResize = () => {
    if (!isController || writeBusy) return;
    const cols = Number.parseInt(colsDraft, 10);
    const rows = Number.parseInt(rowsDraft, 10);
    if (!Number.isInteger(cols) || cols < MIN_COLS || cols > MAX_COLS) {
      setActionError(`终端列数必须为 ${MIN_COLS}–${MAX_COLS} 之间的整数。`);
      return;
    }
    if (!Number.isInteger(rows) || rows < MIN_ROWS || rows > MAX_ROWS) {
      setActionError(`终端行数必须为 ${MIN_ROWS}–${MAX_ROWS} 之间的整数。`);
      return;
    }
    setActionError(null);
    const coalescer = ensureResizeCoalescer();
    coalescer.schedule(cols, rows);
  };

  const handleRecreate = () => {
    if (!snapshot || snapshot.state === 'closed' || lifecycleBusy) return;
    resizeCoalescerRef.current?.cancel();
    void executeAmbiguousOrWrite({
      kind: 'recreate',
      label: `重建终端（从第 ${snapshot.generation} 代升至第 ${snapshot.generation + 1} 代）`,
      operationId: createOperationId(),
      expectedGeneration: snapshot.generation
    });
  };

  const handleConfirmClose = async () => {
    if (!snapshot || snapshot.state === 'closed' || lifecycleBusy) return;
    resizeCoalescerRef.current?.cancel();
    setLifecycleBusy(true);
    setActionError(null);
    try {
      const closed = await chatApi.closeInteractiveTerminal(terminalId);
      if (!mountedRef.current) return;
      setCloseConfirmOpen(false);
      setAmbiguousOp(null);
      applyAuthoritativeSnapshot(closed);
    } catch (err) {
      if (!mountedRef.current) return;
      setCloseConfirmOpen(false);
      setActionError(translateTerminalError(err));
      if (isConflictRefreshError(err)) {
        void refreshSnapshot();
      }
    } finally {
      if (mountedRef.current) setLifecycleBusy(false);
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (isComposingKey(event)) return;
    event.preventDefault();
    if (isController && !writeBusy && draftText.length > 0) {
      handleSendInputLine();
    }
  };

  if (loading && snapshot === null && !notFound && loadError === null) {
    return (
      <section className="config-page terminal-detail-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回交互终端
        </button>
        <LoadingState label="正在连接交互终端只读实时流…" />
      </section>
    );
  }

  if (notFound || (loadError !== null && snapshot === null)) {
    return (
      <section className="config-page terminal-detail-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回交互终端
        </button>
        <ErrorNotice
          message={loadError ?? '无法读取交互终端状态。'}
          onRetry={notFound ? onBack : () => void refreshSnapshot()}
          retryLabel={notFound ? '返回列表' : '重试读取'}
        />
      </section>
    );
  }

  if (snapshot === null) return null;

  const lifecycle = lifecycleLabel(snapshot);
  const exitSummary = formatExitDetails(snapshot);
  const heldByOther =
    snapshot.state === 'live' &&
    snapshot.control !== null &&
    snapshot.control.viewerId !== viewerId;
  const availableToTakeover = snapshot.state === 'live' && snapshot.control === null;

  return (
    <section className="config-page terminal-detail-page" aria-label="交互终端详情">
      <div className="terminal-detail-top">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回交互终端
        </button>
        {streamState === 'reconnecting' ? (
          <span className="config-badge config-badge--attention" role="status">
            实时流重连中…
          </span>
        ) : null}
      </div>

      <header className="terminal-detail-header">
        <div className="terminal-detail-identity">
          <div className="terminal-detail-titleline">
            <h1>{formatTerminalTitle(snapshot)}</h1>
            <StatusBadge tone={lifecycle.tone}>{lifecycle.label}</StatusBadge>
            {snapshot.state === 'live' && snapshot.nativeStatus ? (
              <StatusBadge tone="neutral">{snapshot.nativeStatus}</StatusBadge>
            ) : null}
          </div>
          <div className="terminal-detail-meta">
            <span className="config-mono" title={snapshot.workspaceDirectory}>
              {snapshot.workspaceDirectory}
            </span>
            <span className="config-mono">运行时：{snapshot.runtimeKind}</span>
            <span className="config-mono">地址：{snapshot.identity.address}</span>
            <span className="config-mono">PID：{snapshot.identity.pid}</span>
            <span>第 {snapshot.generation} 代</span>
            <span className="config-mono">
              {snapshot.cols}×{snapshot.rows}
            </span>
            <span>轮次：{snapshot.turn}</span>
          </div>
          {exitSummary ? (
            <p className="terminal-exit-summary" role="status">
              终态信息：{exitSummary}
            </p>
          ) : null}
        </div>

        <div className="terminal-lifecycle-actions">
          <button
            type="button"
            className="quiet-button"
            disabled={snapshot.state === 'closed' || lifecycleBusy}
            onClick={handleRecreate}
          >
            <RotateCcw size={14} aria-hidden="true" />
            重建终端（新世代）
          </button>
          <button
            type="button"
            className="quiet-button terminal-danger-button"
            disabled={snapshot.state === 'closed' || lifecycleBusy}
            onClick={() => setCloseConfirmOpen(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
            关闭并销毁终端
          </button>
        </div>
      </header>

      <div className="terminal-control-bar" role="region" aria-label="控制权状态">
        <div className="terminal-control-bar__status">
          {isController ? (
            <>
              <StatusBadge tone="complete">本视图控制中（单写者）</StatusBadge>
              <span className="terminal-control-bar__hint">
                所有写入均携带当前世代与控制租约围栏。
              </span>
            </>
          ) : heldByOther ? (
            <>
              <StatusBadge tone="attention">只读观察（另一视图控制中）</StatusBadge>
              <span className="terminal-control-bar__hint">
                <Lock size={12} aria-hidden="true" />
                需等待当前控制视图释放控制，本视图不会静默抢占。
              </span>
            </>
          ) : availableToTakeover ? (
            <>
              <StatusBadge tone="neutral">只读观察（可接管）</StatusBadge>
              <span className="terminal-control-bar__hint">
                只读观察不发送任何输入或尺寸变更；点击「接管控制」启用单写者输入。
              </span>
            </>
          ) : (
            <>
              <StatusBadge tone="neutral">
                {snapshot.state === 'closed' ? '已关闭（只读留存）' : '已结束（只读留存）'}
              </StatusBadge>
              <span className="terminal-control-bar__hint">
                已保留同世代最后一次捕获屏幕内容；当前不可写入。
              </span>
            </>
          )}
        </div>

        <div className="terminal-control-bar__actions">
          {isController ? (
            <button
              ref={releaseBtnRef}
              type="button"
              className="quiet-button"
              disabled={controlBusy || lifecycleBusy}
              onClick={() => void handleReleaseControl()}
            >
              释放控制
            </button>
          ) : (
            <button
              ref={acquireBtnRef}
              type="button"
              className="primary-button"
              disabled={!availableToTakeover || controlBusy || lifecycleBusy}
              onClick={() => void handleAcquireControl()}
            >
              <Hand size={14} aria-hidden="true" />
              接管控制
            </button>
          )}
        </div>
      </div>

      {actionError ? (
        <div className="config-notice config-notice--error" role="alert">
          <span>{actionError}</span>
          {ambiguousOp ? (
            <div className="terminal-retry-actions">
              <button
                type="button"
                className="primary-button"
                disabled={writeBusy || lifecycleBusy}
                onClick={() => void executeAmbiguousOrWrite(ambiguousOp)}
              >
                <RefreshCw size={13} aria-hidden="true" />
                按原操作重试
              </button>
              <button
                type="button"
                className="quiet-button"
                disabled={writeBusy || lifecycleBusy}
                onClick={() => {
                  setAmbiguousOp(null);
                  setActionError(null);
                }}
              >
                清除提示
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="quiet-button"
              onClick={() => setActionError(null)}
            >
              清除提示
            </button>
          )}
        </div>
      ) : null}

      <div className="terminal-screen-card" role="region" aria-label="交互终端屏幕">
        <div className="terminal-screen-card__bar">
          <span className="config-mono">
            屏幕世代：第 {screen?.generation ?? snapshot.generation} 代 ·{' '}
            {screen?.cols ?? snapshot.cols}×{screen?.rows ?? snapshot.rows}
          </span>
          <span className="terminal-screen-card__note">
            关闭标签页或切换路由仅断开实时流，不会关闭后台 Codex 进程
          </span>
        </div>
        <pre
          className="terminal-screen"
          data-testid="terminal-screen"
          data-generation={String(screen?.generation ?? snapshot.generation)}
          data-cols={String(screen?.cols ?? snapshot.cols)}
          data-rows={String(screen?.rows ?? snapshot.rows)}
        >
          {screen && screen.text.length > 0
            ? screen.text
            : snapshot.state === 'live'
              ? '等待终端首屏渲染…'
              : '（无更多可见屏幕输出）'}
        </pre>
      </div>

      <div className="terminal-controls-panel" role="region" aria-label="受控终端操作">
        <div className="terminal-quick-keys">
          <span className="terminal-controls-label">快捷按键（/keys）</span>
          <div className="terminal-quick-keys__buttons">
            {QUICK_TERMINAL_KEYS.map((item) => (
              <button
                key={item.token}
                type="button"
                className="quiet-button terminal-key-button"
                aria-label={item.ariaLabel}
                disabled={!isController || writeBusy || lifecycleBusy}
                onClick={() => handleQuickKey(item.token, item.label)}
              >
                {item.label}
              </button>
            ))}
            <button
              type="button"
              className="quiet-button terminal-interrupt-button"
              disabled={!isController || writeBusy || lifecycleBusy}
              onClick={handleInterrupt}
            >
              <OctagonX size={13} aria-hidden="true" />
              中断 (Interrupt)
            </button>
          </div>
        </div>

        <div className="terminal-composer">
          <label className="sr-only" htmlFor={`terminal-input-${terminalId}-${viewerId}`}>
            终端输入
          </label>
          <textarea
            id={`terminal-input-${terminalId}-${viewerId}`}
            ref={inputRef}
            className="terminal-composer__input"
            aria-label="终端输入"
            rows={2}
            disabled={!isController || writeBusy || lifecycleBusy}
            placeholder={
              isController
                ? '输入内容：点「发送按键文本（不回车）」实时键入，或按 Enter / 点「发送并回车」提交整行…'
                : '当前为只读观察态，请先点击「接管控制」后再输入…'
            }
            value={draftText}
            onChange={(event) => setDraftText(event.target.value)}
            onKeyDown={handleInputKeyDown}
          />
          <div className="terminal-composer__actions">
            <button
              type="button"
              className="quiet-button"
              disabled={!isController || writeBusy || lifecycleBusy || draftText.length === 0}
              onClick={handleSendKeyText}
            >
              <KeyRound size={13} aria-hidden="true" />
              发送按键文本（不回车）
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={!isController || writeBusy || lifecycleBusy || draftText.length === 0}
              onClick={handleSendInputLine}
            >
              <CornerDownLeft size={13} aria-hidden="true" />
              发送并回车
            </button>
          </div>
        </div>

        <div className="terminal-resize-bar">
          <span className="terminal-controls-label">受控尺寸调整（/resize，150ms 归并）</span>
          <div className="terminal-resize-bar__controls">
            <label className="terminal-resize-input">
              <span>列</span>
              <input
                type="number"
                aria-label="终端列数"
                min={MIN_COLS}
                max={MAX_COLS}
                disabled={!isController || writeBusy || lifecycleBusy}
                value={colsDraft}
                onChange={(event) => setColsDraft(event.target.value)}
              />
            </label>
            <label className="terminal-resize-input">
              <span>行</span>
              <input
                type="number"
                aria-label="终端行数"
                min={MIN_ROWS}
                max={MAX_ROWS}
                disabled={!isController || writeBusy || lifecycleBusy}
                value={rowsDraft}
                onChange={(event) => setRowsDraft(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="quiet-button"
              disabled={!isController || writeBusy || lifecycleBusy}
              onClick={handleApplyResize}
            >
              应用尺寸
            </button>
          </div>
        </div>
      </div>

      {closeConfirmOpen ? (
        <Dialog
          title="关闭并销毁终端"
          description="此操作将终止后台交互式 Codex 进程并关闭该终端实例；如果仅想离开此页面，请直接关闭顶部标签或返回列表。"
          onClose={() => setCloseConfirmOpen(false)}
          busy={lifecycleBusy}
          footer={
            <>
              <button
                type="button"
                className="quiet-button"
                disabled={lifecycleBusy}
                onClick={() => setCloseConfirmOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button terminal-confirm-danger"
                disabled={lifecycleBusy}
                onClick={() => void handleConfirmClose()}
              >
                {lifecycleBusy ? '正在关闭…' : '确认关闭并销毁'}
              </button>
            </>
          }
        >
          <p>
            终端 <code className="config-mono">{snapshot.identity.address}</code>（PID{' '}
            <code className="config-mono">{snapshot.identity.pid}</code>，第{' '}
            {snapshot.generation} 代）将进入 <code className="config-mono">closed</code>{' '}
            终态，且无法再写入或重建。
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}
