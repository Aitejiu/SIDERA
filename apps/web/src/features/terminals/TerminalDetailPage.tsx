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
import { isComposingKey } from '../../shared/ui/imeGuard.js';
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

type AmbiguousWriteOperation =
  | {
      readonly kind: 'input';
      readonly label: string;
      readonly operationId: string;
      readonly generation: number;
      readonly leaseId: string;
      readonly viewerId: string;
      readonly text: string;
      readonly clearsDraft: true;
      readonly submittedDraftRevision: number;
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
      readonly submittedDraftRevision?: number;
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
    };

type AmbiguousOperation =
  | AmbiguousWriteOperation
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
    error.status >= 500 ||
    error.reasonCode === 'interactive_terminal_response_invalid' ||
    error.reasonCode === 'terminal_operation_ambiguous' ||
    error.reasonCode === 'operation_in_progress' ||
    error.reasonCode === 'herdr_core_unavailable' ||
    error.reasonCode === 'interactive_terminal_unavailable'
  );
}

function translateTerminalError(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return '网络连接中断或响应未返回，操作结果未决；已锁定新提交，请点击「按原操作重试」复用原 operationId 核对，或点击「放弃未决操作」。';
  }
  if (error.reasonCode === 'interactive_terminal_response_invalid' || error.status >= 500) {
    return `${error.message} 操作结果未决，已锁定新提交；请点击「按原操作重试」复用原 operationId 核对，或点击「放弃未决操作」。`;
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
      return '同一操作仍在执行中，已锁定新提交；请点击「按原操作重试」复用原 operationId 核对结果。';
    case 'terminal_operation_ambiguous':
    case 'herdr_core_unavailable':
    case 'interactive_terminal_unavailable':
      return `${error.message} 操作结果未决，已锁定新提交；请点击「按原操作重试」复用原 operationId 核对，或点击「放弃未决操作」。`;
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
  const [draftSubmitting, setDraftSubmitting] = useState(false);
  const [retryingBusy, setRetryingBusy] = useState(false);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [ambiguousOp, setAmbiguousOp] = useState<AmbiguousOperation | null>(null);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);

  const acquireBtnRef = useRef<HTMLButtonElement>(null);
  const releaseBtnRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusRef = useRef<'input' | 'acquire' | null>(null);

  const draftRevisionRef = useRef(0);
  const ambiguousOpRef = useRef<AmbiguousOperation | null>(null);
  ambiguousOpRef.current = ambiguousOp;

  const writeQueueRef = useRef(createTerminalWriteQueue());
  const resizeCoalescerRef = useRef<PtyResizeCoalescer | null>(null);
  const mountedRef = useRef(true);

  const setAmbiguousState = useCallback((next: AmbiguousOperation | null) => {
    ambiguousOpRef.current = next;
    setAmbiguousOp(next);
    if (next !== null) {
      resizeCoalescerRef.current?.cancel();
    }
  }, []);

  const handleLoseControl = useCallback(() => {
    resizeCoalescerRef.current?.cancel();
  }, []);

  const handleGenerationChanged = useCallback(
    (nextGeneration: number) => {
      resizeCoalescerRef.current?.cancel();
      const pending = ambiguousOpRef.current;
      if (pending?.kind === 'recreate' && nextGeneration > pending.expectedGeneration) {
        setAmbiguousState(null);
        setActionError(null);
      }
    },
    [setAmbiguousState]
  );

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
    getAuthoritativeSnapshot,
    getObservedVersion,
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

  const canDispatchWriteFence = useCallback(
    (fence: {
      readonly generation: number;
      readonly leaseId: string;
      readonly viewerId: string;
    }): boolean => {
      const current = getAuthoritativeSnapshot();
      return (
        mountedRef.current &&
        current !== null &&
        current.state === 'live' &&
        current.generation === fence.generation &&
        current.control !== null &&
        current.control.leaseId === fence.leaseId &&
        current.control.viewerId === fence.viewerId &&
        current.control.viewerId === viewerId
      );
    },
    [getAuthoritativeSnapshot, viewerId]
  );

  const executeAmbiguousOrWrite = useCallback(
    async (
      op: AmbiguousOperation,
      execOptions: { readonly isRetry?: boolean; readonly isBackgroundResize?: boolean } = {}
    ) => {
      const { isRetry = false, isBackgroundResize = false } = execOptions;

      if (op.kind === 'recreate') {
        const current = getAuthoritativeSnapshot();
        if (current === null || current.state === 'closed') {
          setActionError('终端已关闭，无法继续执行重建操作。');
          return;
        }
        if (current.generation > op.expectedGeneration) {
          setAmbiguousState(null);
          setActionError(null);
          return;
        }
        if (current.generation !== op.expectedGeneration) {
          return;
        }
        if (!isRetry && ambiguousOpRef.current !== null) return;

        const start = getObservedVersion();
        setLifecycleBusy(true);
        if (isRetry) setRetryingBusy(true);
        setActionError(null);
        try {
          const recreated = await chatApi.recreateInteractiveTerminal(terminalId, {
            expectedGeneration: op.expectedGeneration,
            operationId: op.operationId,
            ...(op.cols === undefined ? {} : { cols: op.cols }),
            ...(op.rows === undefined ? {} : { rows: op.rows })
          });
          if (!mountedRef.current) return;
          setAmbiguousState(null);
          applyAuthoritativeSnapshot(recreated, {
            requestStartGeneration: start.generation,
            requestStartLeaseVersion: start.leaseVersion
          });
        } catch (err) {
          if (!mountedRef.current) return;
          const latest = getAuthoritativeSnapshot();
          if (latest !== null && latest.generation > op.expectedGeneration) {
            setAmbiguousState(null);
            setActionError(null);
            return;
          }
          if (latest !== null && latest.state === 'closed') {
            setAmbiguousState(null);
            setActionError('终端已关闭，无需重试重建操作。');
            return;
          }
          setActionError(translateTerminalError(err));
          if (isAmbiguousError(err)) {
            setAmbiguousState(op);
          } else {
            setAmbiguousState(null);
            if (isConflictRefreshError(err)) {
              void refreshSnapshot();
            }
          }
        } finally {
          if (mountedRef.current) {
            setLifecycleBusy(false);
            if (isRetry) setRetryingBusy(false);
          }
        }
        return;
      }

      // Synchronous pre-queue fence and pending-operation gate: zero POSTs when read-only.
      if (!isRetry && ambiguousOpRef.current !== null) return;
      if (!canDispatchWriteFence(op)) {
        const current = getAuthoritativeSnapshot();
        if (op.kind === 'resize' && current !== null) {
          resizeCoalescerRef.current?.syncCommitted(current.cols, current.rows);
        }
        if (!isBackgroundResize) {
          setActionError('原控制租约或世代已变更，只读态不重发写请求；请核对当前终端屏幕内容。');
        }
        return;
      }

      const locksDraftSubmit =
        (op.kind === 'input' || (op.kind === 'keys' && op.clearsDraft)) && !isRetry;
      if (locksDraftSubmit) setDraftSubmitting(true);
      if (isRetry) setRetryingBusy(true);
      setActionError(null);

      let dispatched = false;
      try {
        await writeQueueRef.current.enqueue(async () => {
          // Re-verify live local fence and pending ambiguous lock immediately before issuing the network POST.
          if (!canDispatchWriteFence(op) || (!isRetry && ambiguousOpRef.current !== null)) {
            dispatched = false;
            return;
          }
          dispatched = true;
          try {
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
          } catch (err) {
            if (mountedRef.current && isAmbiguousError(err)) {
              // Lock ambiguous state synchronously inside the queue before any
              // already-queued subsequent item can dequeue and issue a POST.
              setAmbiguousState(op);
            }
            throw err;
          }
        });

        if (!mountedRef.current) return;
        if (!dispatched) {
          const current = getAuthoritativeSnapshot();
          if (op.kind === 'resize' && current !== null) {
            resizeCoalescerRef.current?.syncCommitted(current.cols, current.rows);
          }
          if (!isBackgroundResize && ambiguousOpRef.current === null) {
            setActionError('原控制租约或世代已变更，只读态已拦截未发出的写请求；请核对当前终端屏幕内容。');
          }
          return;
        }

        setAmbiguousState(null);
        if (
          (op.kind === 'input' || op.kind === 'keys') &&
          op.clearsDraft &&
          op.submittedDraftRevision !== undefined &&
          draftRevisionRef.current === op.submittedDraftRevision
        ) {
          setDraftText('');
        }
        scheduleScreenRefresh();
      } catch (err) {
        if (!mountedRef.current) return;
        const current = getAuthoritativeSnapshot();
        if (op.kind === 'resize' && current !== null) {
          resizeCoalescerRef.current?.syncCommitted(current.cols, current.rows);
        }
        setActionError(translateTerminalError(err));
        if (isAmbiguousError(err)) {
          setAmbiguousState(op);
        } else {
          setAmbiguousState(null);
          if (isConflictRefreshError(err)) {
            void refreshSnapshot();
          }
        }
      } finally {
        if (mountedRef.current) {
          if (locksDraftSubmit) setDraftSubmitting(false);
          if (isRetry) setRetryingBusy(false);
        }
      }
    },
    [
      applyAuthoritativeSnapshot,
      canDispatchWriteFence,
      getAuthoritativeSnapshot,
      getObservedVersion,
      refreshSnapshot,
      scheduleScreenRefresh,
      setAmbiguousState,
      terminalId
    ]
  );

  const sendCoalescedResize = useCallback(
    (cols: number, rows: number) => {
      const current = getAuthoritativeSnapshot();
      if (
        ambiguousOpRef.current !== null ||
        !mountedRef.current ||
        current === null ||
        current.state !== 'live' ||
        current.control === null ||
        current.control.viewerId !== viewerId
      ) {
        if (current !== null) {
          resizeCoalescerRef.current?.syncCommitted(current.cols, current.rows);
        }
        return;
      }
      void executeAmbiguousOrWrite(
        {
          kind: 'resize',
          label: `调整尺寸至 ${cols}×${rows}`,
          operationId: createOperationId(),
          generation: current.generation,
          leaseId: current.control.leaseId,
          viewerId,
          cols,
          rows
        },
        { isBackgroundResize: true }
      );
    },
    [executeAmbiguousOrWrite, getAuthoritativeSnapshot, viewerId]
  );

  // Initialize resize coalescer lazily only while this view holds control;
  // read-only views never attach or schedule any resize timer.
  const ensureResizeCoalescer = useCallback((): PtyResizeCoalescer => {
    if (resizeCoalescerRef.current === null) {
      const current = getAuthoritativeSnapshot();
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
  }, [getAuthoritativeSnapshot, sendCoalescedResize]);

  const focusStillUnclaimed = (trigger: HTMLElement | null): boolean => {
    const active = document.activeElement;
    return active === null || active === document.body || active === trigger;
  };

  const handleAcquireControl = async () => {
    if (!snapshot || snapshot.state !== 'live' || controlBusy) return;
    const triggerEl = acquireBtnRef.current;
    const canTransferFocus = focusStillUnclaimed(triggerEl);
    const start = getObservedVersion();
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
      applyAuthoritativeSnapshot(updated, {
        requestStartGeneration: start.generation,
        requestStartLeaseVersion: start.leaseVersion
      });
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
    const releasedLeaseVersion = snapshot.control.leaseVersion;
    const start = getObservedVersion();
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
      setControlBusy(false);
      applyAuthoritativeSnapshot(updated, {
        requestStartGeneration: start.generation,
        requestStartLeaseVersion: start.leaseVersion,
        releasedLeaseVersion
      });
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
    if (
      snapshot === null ||
      snapshot.state !== 'live' ||
      snapshot.control === null ||
      snapshot.control.viewerId !== viewerId
    ) {
      return null;
    }
    const current = getAuthoritativeSnapshot();
    if (
      current === null ||
      current.state !== 'live' ||
      current.control === null ||
      current.control.viewerId !== viewerId ||
      current.generation !== snapshot.generation ||
      current.control.leaseId !== snapshot.control.leaseId
    ) {
      return null;
    }
    return {
      generation: snapshot.generation,
      leaseId: snapshot.control.leaseId,
      viewerId
    };
  };

  const handleQuickKey = (token: string, label: string) => {
    if (ambiguousOpRef.current !== null || lifecycleBusy) return;
    const fence = activeFence();
    if (fence === null) return;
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
    if (ambiguousOpRef.current !== null || draftSubmitting || lifecycleBusy) return;
    const fence = activeFence();
    if (fence === null) return;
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
      clearsDraft: true,
      submittedDraftRevision: draftRevisionRef.current
    });
  };

  const handleSendInputLine = () => {
    if (ambiguousOpRef.current !== null || draftSubmitting || lifecycleBusy) return;
    const fence = activeFence();
    if (fence === null) return;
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
      clearsDraft: true,
      submittedDraftRevision: draftRevisionRef.current
    });
  };

  const handleInterrupt = () => {
    if (ambiguousOpRef.current !== null || lifecycleBusy) return;
    const fence = activeFence();
    if (fence === null) return;
    void executeAmbiguousOrWrite({
      kind: 'interrupt',
      label: '中断 (Interrupt)',
      operationId: createOperationId(),
      ...fence
    });
  };

  const handleApplyResize = () => {
    if (activeFence() === null || ambiguousOpRef.current !== null || lifecycleBusy) return;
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
    if (
      !snapshot ||
      snapshot.state === 'closed' ||
      lifecycleBusy ||
      ambiguousOpRef.current !== null
    ) {
      return;
    }
    const renderedGeneration = snapshot.generation;
    const current = getAuthoritativeSnapshot();
    if (
      current === null ||
      current.state === 'closed' ||
      current.generation !== renderedGeneration
    ) {
      return;
    }
    resizeCoalescerRef.current?.cancel();
    void executeAmbiguousOrWrite({
      kind: 'recreate',
      label: `重建终端（从第 ${renderedGeneration} 代升至第 ${renderedGeneration + 1} 代）`,
      operationId: createOperationId(),
      expectedGeneration: renderedGeneration
    });
  };

  const handleConfirmClose = async () => {
    if (!snapshot || snapshot.state === 'closed' || lifecycleBusy) return;
    resizeCoalescerRef.current?.cancel();
    const start = getObservedVersion();
    setLifecycleBusy(true);
    setActionError(null);
    try {
      const closed = await chatApi.closeInteractiveTerminal(terminalId);
      if (!mountedRef.current) return;
      setCloseConfirmOpen(false);
      setAmbiguousState(null);
      applyAuthoritativeSnapshot(closed, {
        requestStartGeneration: start.generation,
        requestStartLeaseVersion: start.leaseVersion
      });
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
    if (
      ambiguousOpRef.current === null &&
      activeFence() !== null &&
      !draftSubmitting &&
      !lifecycleBusy &&
      draftText.length > 0
    ) {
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
  const hasPendingAmbiguous = ambiguousOp !== null;

  const canRetryAmbiguous =
    ambiguousOp !== null &&
    (ambiguousOp.kind === 'recreate'
      ? snapshot.state !== 'closed' && snapshot.generation === ambiguousOp.expectedGeneration
      : isController &&
        snapshot.state === 'live' &&
        snapshot.generation === ambiguousOp.generation &&
        snapshot.control?.leaseId === ambiguousOp.leaseId &&
        snapshot.control?.viewerId === ambiguousOp.viewerId);

  const ambiguousStaleHint =
    ambiguousOp !== null && !canRetryAmbiguous
      ? ambiguousOp.kind === 'recreate'
        ? '终端状态或世代已变更，无法再按原重建操作重试；请核对当前状态后放弃提示。'
        : '原控制租约或世代已变更，只读态不重发写请求；请核对当前终端屏幕内容。'
      : null;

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
            disabled={snapshot.state === 'closed' || lifecycleBusy || hasPendingAmbiguous}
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

      {actionError || ambiguousOp ? (
        <div className="config-notice config-notice--error" role="alert">
          <span>
            {ambiguousStaleHint ?? actionError ?? `操作「${ambiguousOp?.label ?? ''}」结果未决。`}
          </span>
          {ambiguousOp ? (
            <div className="terminal-retry-actions">
              <button
                type="button"
                className="primary-button"
                disabled={retryingBusy || lifecycleBusy || !canRetryAmbiguous}
                onClick={() => void executeAmbiguousOrWrite(ambiguousOp, { isRetry: true })}
              >
                <RefreshCw size={13} aria-hidden="true" />
                按原操作重试
              </button>
              <button
                type="button"
                className="quiet-button"
                disabled={retryingBusy || lifecycleBusy}
                onClick={() => {
                  setAmbiguousState(null);
                  setActionError(null);
                }}
              >
                放弃未决操作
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
                disabled={!isController || lifecycleBusy || hasPendingAmbiguous}
                onClick={() => handleQuickKey(item.token, item.label)}
              >
                {item.label}
              </button>
            ))}
            <button
              type="button"
              className="quiet-button terminal-interrupt-button"
              disabled={!isController || lifecycleBusy || hasPendingAmbiguous}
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
            disabled={!isController || draftSubmitting || lifecycleBusy}
            placeholder={
              isController
                ? hasPendingAmbiguous
                  ? '当前存在未决操作：可继续编辑后续草稿，但需先「按原操作重试」或「放弃未决操作」后才能发送新请求…'
                  : '输入内容：点「发送按键文本（不回车）」实时键入，或按 Enter / 点「发送并回车」提交整行…'
                : '当前为只读观察态，请先点击「接管控制」后再输入…'
            }
            value={draftText}
            onChange={(event) => {
              draftRevisionRef.current += 1;
              setDraftText(event.target.value);
            }}
            onKeyDown={handleInputKeyDown}
          />
          <div className="terminal-composer__actions">
            <button
              type="button"
              className="quiet-button"
              disabled={
                !isController ||
                draftSubmitting ||
                lifecycleBusy ||
                hasPendingAmbiguous ||
                draftText.length === 0
              }
              onClick={handleSendKeyText}
            >
              <KeyRound size={13} aria-hidden="true" />
              发送按键文本（不回车）
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={
                !isController ||
                draftSubmitting ||
                lifecycleBusy ||
                hasPendingAmbiguous ||
                draftText.length === 0
              }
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
                disabled={!isController || lifecycleBusy || hasPendingAmbiguous}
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
                disabled={!isController || lifecycleBusy || hasPendingAmbiguous}
                value={rowsDraft}
                onChange={(event) => setRowsDraft(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="quiet-button"
              disabled={!isController || lifecycleBusy || hasPendingAmbiguous}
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
