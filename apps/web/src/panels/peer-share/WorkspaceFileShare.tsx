import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Download, Folder, Send, Upload } from 'lucide-react';
import { Modal, Pick, apiUrl, base, id, notice, useApp } from '../../shared/core';
import {
  formatBytes,
  platformLabel,
  type FederationController,
  type FederationMachine
} from '../../shared/federation-context';
import {
  applyServerJobToTask,
  beginTransfer,
  cancelTransfer,
  channelFromRoute,
  confirmRelayTransfer,
  currentApiPrefix,
  ensureScopeBaselineBeforeSend,
  failTransfer,
  finishTransfer,
  getTransferTask,
  isLegacyRouteMissingError,
  isTransferCancelledError,
  markSendDispatched,
  requestRelayConfirm,
  scopedApi,
  sendPeerTransfer,
  setTransferCancel,
  updateTransfer,
  uploadChatFile,
  type PeerPlacement
} from '../../shared/upload-client';

/* -------------------------------------------------------------------------- */
/* Download helpers                                                            */
/* -------------------------------------------------------------------------- */

export interface WorkspaceDownloadOptions {
  readonly chatId: string;
  readonly filePath: string;
  readonly isFolder?: boolean;
  readonly inline?: boolean;
}

export function workspaceDownloadUrl(options: WorkspaceDownloadOptions): string {
  const basePath = apiUrl('chats/' + options.chatId + '/workspace-download');
  const params = ['path=' + encodeURIComponent(options.filePath)];
  if (options.isFolder) params.push('archive=tar.gz');
  else if (options.inline) params.push('inline=1');
  return basePath + '?' + params.join('&');
}

export function triggerBrowserDownload(href: string, filename?: string): void {
  if (typeof document === 'undefined') return;
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.rel = 'noopener';
  if (filename) anchor.download = filename;
  anchor.style.position = 'fixed';
  anchor.style.left = '-9999px';
  anchor.style.opacity = '0';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

export function downloadWorkspaceEntry(
  options: WorkspaceDownloadOptions & { readonly filename?: string }
): string {
  const href = workspaceDownloadUrl(options);
  const filename =
    options.filename ||
    (options.isFolder ? `${base(options.filePath)}.tar.gz` : base(options.filePath));
  triggerBrowserDownload(href, filename);
  return href;
}

/* -------------------------------------------------------------------------- */
/* Machine scope helpers (exclude the actual source machine, keep host self)   */
/* -------------------------------------------------------------------------- */

export function activeSourceMachineId(fed: FederationController | undefined): string {
  if (!fed) return '';
  return (
    fed.activeMachineId ||
    (fed.isRemoteMachine ? fed.activeMachine?.machineId : undefined) ||
    fed.selfMachine?.machineId ||
    fed.machines.find((machine) => machine.isSelf)?.machineId ||
    ''
  );
}

export function onlineShareTargets(
  fed: FederationController | undefined
): readonly FederationMachine[] {
  const sourceId = activeSourceMachineId(fed);
  const selfId =
    fed?.selfMachine?.machineId ||
    fed?.machines.find((machine) => machine.isSelf)?.machineId ||
    '';
  return (fed?.machines ?? []).filter(
    (machine) =>
      machine.machineId !== sourceId &&
      (machine.online || machine.isSelf || machine.machineId === selfId)
  );
}

export function hasOnlineShareTargets(fed: FederationController | undefined): boolean {
  return onlineShareTargets(fed).length > 0;
}

/* -------------------------------------------------------------------------- */
/* Drawer preview bar actions                                                  */
/* -------------------------------------------------------------------------- */

export function WorkspacePreviewActions({
  chatId,
  filePath,
  onShare,
  isFolder = false
}: {
  readonly chatId?: string;
  readonly filePath?: string;
  readonly onShare: () => void;
  readonly isFolder?: boolean;
}) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const hasOtherOnline = hasOnlineShareTargets(fed);
  if (!chatId || !filePath) return null;
  return (
    <span className="peerPreviewActions line">
      <button
        type="button"
        className="peerCompactBtn"
        aria-label="下载到当前设备"
        title="下载到当前设备"
        onClick={() => downloadWorkspaceEntry({ chatId, filePath, isFolder })}
      >
        <Download aria-hidden="true" />
      </button>
      {hasOtherOnline && (
        <button
          type="button"
          className="peerCompactBtn"
          aria-label="发送到其他机器"
          title="发送到其他机器"
          onClick={onShare}
        >
          <Send aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

/* -------------------------------------------------------------------------- */
/* Workspace directory upload control (mobile-friendly file picker)            */
/* -------------------------------------------------------------------------- */

export function WorkspaceDirectoryUpload({
  chatId,
  targetSubdir,
  onUploaded
}: {
  readonly chatId?: string;
  readonly targetSubdir?: string;
  readonly onUploaded?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const subdir = targetSubdir || '';

  async function handleFiles(files: readonly File[]): Promise<void> {
    if (!chatId || busy || files.length === 0) return;
    const batchPrefix = currentApiPrefix();
    setBusy(true);
    setError('');
    let uploadedAny = false;
    try {
      for (const file of files) {
        const taskId = 'ws-upload:' + chatId + ':' + id();
        beginTransfer({
          id: taskId,
          kind: 'upload',
          name: file.name,
          targetLabel: subdir ? `工作区 ${subdir}` : '工作区根目录',
          total: file.size,
          channel: 'direct',
          scopePrefix: batchPrefix
        });
        try {
          await uploadChatFile({
            chatId,
            file,
            targetSubdir: subdir,
            basePrefix: batchPrefix,
            taskId,
            legacyFallback: false
          });
          finishTransfer(taskId);
          uploadedAny = true;
        } catch (uploadErr: any) {
          if (isTransferCancelledError(uploadErr)) {
            /* cancellation is already reflected in the transfer dock */
          } else {
            failTransfer(taskId, uploadErr?.message || '上传失败');
            setError(uploadErr?.message || '上传失败');
          }
        }
      }
    } finally {
      setBusy(false);
      if (uploadedAny && currentApiPrefix() === batchPrefix) {
        onUploaded?.();
        notice('文件已上传到工作区');
      }
    }
  }

  return (
    <span className="peerDirUpload">
      <input
        ref={inputRef}
        className="peerFileInput"
        type="file"
        multiple
        aria-label="选择要上传到工作区的文件"
        onChange={(event) => {
          const input = event.currentTarget;
          const files = Array.from(input.files || []);
          input.value = '';
          void handleFiles(files);
        }}
      />
      <button
        type="button"
        className="border peerUploadBtn"
        disabled={busy}
        aria-label="上传文件"
        title={subdir ? `上传文件到 ${subdir}` : '上传文件到工作区根目录'}
        onClick={() => inputRef.current?.click()}
      >
        <Upload aria-hidden="true" />
        <span>{busy ? '上传中…' : '上传文件'}</span>
      </button>
      {error && (
        <small className="peerError" role="alert">
          {error}
        </small>
      )}
    </span>
  );
}

/* -------------------------------------------------------------------------- */
/* Compact "send to another machine" modal                                     */
/* -------------------------------------------------------------------------- */

export interface WorkspaceShareModalProps {
  readonly sourcePath: string;
  readonly isFolder?: boolean;
  readonly sourceChatId?: string;
  readonly directory?: string;
  readonly close: () => void;
}

interface ShareRequest {
  readonly sourceChatId?: string;
  readonly sourcePath: string;
  readonly targetMachineId: string;
  readonly targetLabel: string;
  readonly sourceName: string;
  readonly placement: PeerPlacement;
  readonly targetDirectory?: string;
  readonly targetRelativePath?: string;
  readonly isFolder: boolean;
}

interface RelayDetail {
  readonly sizeBytes?: number;
  readonly softSingleLimitBytes?: number;
  readonly message?: string;
}

function sourceNameForPath(sourcePath: string): string {
  const clean = sourcePath.replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || clean || 'file';
}

function isRelayConfirmError(err: any): boolean {
  return Boolean(err && err.status === 409 && err.code === 'relay_confirmation_required');
}

function relayDetailOf(err: any): RelayDetail {
  const detail = err?.detail || {};
  return {
    ...(typeof err?.sizeBytes === 'number'
      ? { sizeBytes: err.sizeBytes }
      : typeof detail.sizeBytes === 'number'
        ? { sizeBytes: detail.sizeBytes }
        : {}),
    ...(typeof err?.softSingleLimitBytes === 'number'
      ? { softSingleLimitBytes: err.softSingleLimitBytes }
      : typeof detail.softSingleLimitBytes === 'number'
        ? { softSingleLimitBytes: detail.softSingleLimitBytes }
        : {}),
    message: typeof err?.message === 'string' ? err.message : undefined
  };
}

export function WorkspaceShareModal({
  sourcePath,
  isFolder = false,
  sourceChatId,
  directory,
  close
}: WorkspaceShareModalProps) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const onlineTargets = useMemo(
    () => onlineShareTargets(fed),
    [
      fed?.machines,
      fed?.activeMachineId,
      fed?.isRemoteMachine,
      fed?.activeMachine?.machineId,
      fed?.selfMachine?.machineId
    ]
  );
  const targetKey = onlineTargets.map((machine) => machine.machineId).join('|');
  const [targetId, setTargetId] = useState(() => onlineTargets[0]?.machineId || '');
  const [placement, setPlacement] = useState<PeerPlacement>('workspace_relative');
  const [targetDirectory, setTargetDirectory] = useState(directory || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [relayConfirm, setRelayConfirm] = useState<{
    readonly taskId: string;
    readonly detail: RelayDetail;
  } | null>(null);

  const aliveRef = useRef(true);
  const handedOffRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const lastTaskIdRef = useRef<string>('');

  function clearHandoffTimer(): void {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearHandoffTimer();
    };
  }, []);

  useEffect(() => {
    // Warm the pre-send baseline snapshot for this scope while the modal is open.
    void ensureScopeBaselineBeforeSend(currentApiPrefix());
  }, []);

  useEffect(() => {
    if (!onlineTargets.some((machine) => machine.machineId === targetId)) {
      setTargetId(onlineTargets[0]?.machineId || '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  const targetMachine = onlineTargets.find((machine) => machine.machineId === targetId);
  const pickOptions = onlineTargets.map((machine) => ({
    id: machine.machineId,
    label: machine.label,
    hint: `${platformLabel(machine.platform)} · 在线`
  }));

  function canUseLegacyFallback(req: ShareRequest, basePrefix: string): boolean {
    return (
      req.placement === 'inbox' &&
      !req.isFolder &&
      basePrefix === '/api/' &&
      !fed?.isRemoteMachine &&
      !fed?.activeMachineId
    );
  }

  function legacyUpgradeMessage(req: ShareRequest): Error {
    if (req.isFolder) {
      return new Error(
        '当前目标机器服务尚未升级对等文件传输接口，暂不支持跨机发送文件夹；请先升级目标机器服务端。'
      );
    }
    if (req.placement === 'workspace_relative') {
      return new Error(
        '当前目标机器服务尚未升级对等文件传输接口，无法同步到对方同名项目路径；请先升级目标机器服务端。'
      );
    }
    return new Error(
      '当前目标机器服务尚未升级对等文件传输接口，且当前来源为远端机器，无法回退旧版接口；请先升级目标机器服务端。'
    );
  }

  function beginHandoffTimer(): void {
    clearHandoffTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (aliveRef.current && !handedOffRef.current) {
        handedOffRef.current = true;
        setBusy(false);
        close();
      }
    }, 250);
  }

  async function launchAttempt(
    allowRelay: boolean,
    useLegacy: boolean,
    taskId: string,
    req: ShareRequest,
    basePrefix: string
  ): Promise<void> {
    const existing = getTransferTask(taskId);
    if (!existing || existing.status === 'cancelled') return;
    await ensureScopeBaselineBeforeSend(basePrefix, taskId);
    const afterBaseline = getTransferTask(taskId);
    if (
      !afterBaseline ||
      afterBaseline.status === 'done' ||
      afterBaseline.status === 'error' ||
      afterBaseline.status === 'cancelled' ||
      afterBaseline.cancelRequested
    ) {
      if (aliveRef.current && !handedOffRef.current) {
        setBusy(false);
        close();
      }
      return;
    }
    const controller = new AbortController();
    setTransferCancel(taskId, () => {
      try {
        controller.abort();
      } catch {
        /* ignore abort failures */
      }
    });
    const modalOpen = aliveRef.current && !handedOffRef.current;
    updateTransfer(taskId, {
      status: 'active',
      ...(useLegacy ? { streamingStarted: false } : {}),
      message: undefined
    });
    if (!useLegacy) markSendDispatched(taskId);
    if (modalOpen) beginHandoffTimer();
    await attempt(allowRelay, useLegacy, taskId, req, basePrefix, controller);
  }

  async function attempt(
    allowRelay: boolean,
    useLegacy: boolean,
    taskId: string,
    req: ShareRequest,
    basePrefix: string,
    controller: AbortController
  ): Promise<void> {
    try {
      if (!useLegacy) {
        try {
          const result = await sendPeerTransfer(
            {
              ...(req.sourceChatId ? { sourceChatId: req.sourceChatId } : {}),
              sourcePath: req.sourcePath,
              targetMachineId: req.targetMachineId,
              placement: req.placement,
              ...(req.placement === 'workspace_relative'
                ? {
                    targetDirectory: req.targetDirectory,
                    targetRelativePath: req.targetRelativePath
                  }
                : {}),
              confirmRelay: allowRelay
            },
            { basePrefix, signal: controller.signal }
          );
          clearHandoffTimer();
          const currentAfterAwait = getTransferTask(taskId);
          if (
            !currentAfterAwait ||
            currentAfterAwait.status === 'done' ||
            currentAfterAwait.status === 'error' ||
            currentAfterAwait.status === 'cancelled'
          ) {
            // Task may already be terminal from an earlier SSE event; still finish the modal.
            if (aliveRef.current && !handedOffRef.current) {
              setBusy(false);
              close();
            }
            return;
          }
          const job = result.job;
          if (currentAfterAwait.cancelRequested) {
            if (job && typeof job === 'object') {
              applyServerJobToTask(taskId, job);
              const afterCancelBind = getTransferTask(taskId);
              if (afterCancelBind?.status === 'done') {
                notice(`已发送 ${req.sourceName} 到「${req.targetLabel}」`);
              }
            }
            if (aliveRef.current && !handedOffRef.current) {
              setBusy(false);
              close();
            }
            return;
          }
          if (controller.signal.aborted) return;
          if (job && typeof job === 'object') {
            applyServerJobToTask(taskId, job);
            const after = getTransferTask(taskId);
            if (after && after.status === 'active') {
              updateTransfer(taskId, { streamingStarted: true, cancel: undefined });
              notice(`已开始发送到「${req.targetLabel}」`);
            } else if (after && after.status === 'done') {
              notice(`已发送 ${req.sourceName} 到「${req.targetLabel}」`);
            }
          } else {
            finishTransfer(taskId);
            notice(`已发送 ${req.sourceName} 到「${req.targetLabel}」`);
          }
          if (aliveRef.current && !handedOffRef.current) {
            setBusy(false);
            close();
          }
          return;
        } catch (sendErr: any) {
          if (
            isTransferCancelledError(sendErr) ||
            controller.signal.aborted ||
            getTransferTask(taskId)?.status === 'cancelled'
          ) {
            if (sendErr?.code === 'transfer_cancelled') {
              const cancelledJob = sendErr?.detail?.job;
              if (cancelledJob && typeof cancelledJob === 'object') {
                applyServerJobToTask(taskId, cancelledJob);
              } else if (getTransferTask(taskId)?.status !== 'cancelled') {
                updateTransfer(taskId, {
                  status: 'cancelled',
                  cancel: undefined,
                  onConfirmRelay: undefined,
                  relayConfirm: undefined,
                  bytesPerSecond: 0,
                  error: undefined,
                  message: undefined
                });
              }
            }
            clearHandoffTimer();
            if (aliveRef.current && !handedOffRef.current) {
              setBusy(false);
              close();
            }
            return;
          }
          if (isRelayConfirmError(sendErr)) {
            if (!allowRelay) {
              updateTransfer(taskId, { streamingStarted: false });
              const detail = relayDetailOf(sendErr);
              requestRelayConfirm(taskId, detail, () => {
                void launchAttempt(true, false, taskId, req, basePrefix);
              });
              clearHandoffTimer();
              if (aliveRef.current && !handedOffRef.current) {
                setBusy(false);
                setRelayConfirm({ taskId, detail });
              }
              return;
            }
            throw sendErr;
          }
          if (isLegacyRouteMissingError(sendErr?.status, sendErr?.code)) {
            if (!canUseLegacyFallback(req, basePrefix)) {
              throw legacyUpgradeMessage(req);
            }
            clearHandoffTimer();
            await legacyAttempt(allowRelay, taskId, req, basePrefix, controller);
            return;
          }
          throw sendErr;
        }
      }
      clearHandoffTimer();
      await legacyAttempt(allowRelay, taskId, req, basePrefix, controller);
    } catch (err: any) {
      clearHandoffTimer();
      if (
        isTransferCancelledError(err) ||
        controller.signal.aborted ||
        getTransferTask(taskId)?.status === 'cancelled'
      ) {
        if (err?.code === 'transfer_cancelled' && getTransferTask(taskId)?.status !== 'cancelled') {
          const cancelledJob = err?.detail?.job;
          if (cancelledJob && typeof cancelledJob === 'object') {
            applyServerJobToTask(taskId, cancelledJob);
          } else {
            updateTransfer(taskId, {
              status: 'cancelled',
              cancel: undefined,
              onConfirmRelay: undefined,
              relayConfirm: undefined,
              bytesPerSecond: 0,
              error: undefined,
              message: undefined
            });
          }
        }
        if (aliveRef.current && !handedOffRef.current) {
          setBusy(false);
          close();
        }
        return;
      }
      if (getTransferTask(taskId)?.cancelRequested) {
        if (aliveRef.current && !handedOffRef.current) {
          setBusy(false);
          close();
        }
        return;
      }
      const message = err?.message || '发送失败';
      failTransfer(taskId, message);
      if (aliveRef.current && !handedOffRef.current) {
        setError(message);
        setBusy(false);
      } else {
        notice(message);
      }
    }
  }

  async function legacyAttempt(
    allowRelay: boolean,
    taskId: string,
    req: ShareRequest,
    basePrefix: string,
    controller: AbortController
  ): Promise<void> {
    updateTransfer(taskId, { streamingStarted: false });
    const fromMachineId =
      fed?.selfMachine?.machineId ||
      fed?.machines.find((machine) => machine.isSelf)?.machineId ||
      '';
    const legacyPayload = {
      fromMachineId,
      toMachineId: req.targetMachineId,
      ...(req.sourceChatId ? { sourceChatId: req.sourceChatId } : {}),
      sourcePath: req.sourcePath,
      confirmRelay: allowRelay
    };
    let outcome: any = null;
    if (fed?.sendWorkspaceFile) {
      try {
        outcome = await fed.sendWorkspaceFile(legacyPayload);
      } catch (legacyErr: any) {
        if (isRelayConfirmError(legacyErr)) {
          outcome = { kind: 'confirm_relay', detail: relayDetailOf(legacyErr) };
        } else {
          throw legacyErr;
        }
      }
    }
    if (
      !outcome ||
      typeof outcome !== 'object' ||
      (outcome.kind !== 'sent' && outcome.kind !== 'confirm_relay')
    ) {
      try {
        const data = await scopedApi(
          basePrefix,
          'federation/transfers',
          legacyPayload,
          'POST',
          { signal: controller.signal }
        );
        outcome = { kind: 'sent', transfer: data?.transfer ?? data };
      } catch (legacyErr: any) {
        if (isRelayConfirmError(legacyErr)) {
          outcome = { kind: 'confirm_relay', detail: relayDetailOf(legacyErr) };
        } else {
          throw legacyErr;
        }
      }
    }
    if (outcome.kind === 'confirm_relay') {
      if (allowRelay) {
        throw Object.assign(new Error(outcome.detail?.message || '中转发送被拒绝'), {
          status: 409,
          code: 'relay_confirmation_required'
        });
      }
      const detail: RelayDetail = {
        sizeBytes: outcome.detail?.sizeBytes,
        softSingleLimitBytes: outcome.detail?.softSingleLimitBytes,
        message: outcome.detail?.message
      };
      updateTransfer(taskId, { streamingStarted: false });
      requestRelayConfirm(taskId, detail, () => {
        void launchAttempt(true, true, taskId, req, basePrefix);
      });
      clearHandoffTimer();
      if (aliveRef.current && !handedOffRef.current) {
        setBusy(false);
        setRelayConfirm({ taskId, detail });
      }
      return;
    }
    if (controller.signal.aborted || getTransferTask(taskId)?.status === 'cancelled') {
      return;
    }
    clearHandoffTimer();
    const transfer = outcome.transfer || {};
    const channel = channelFromRoute(transfer.routeUsed);
    finishTransfer(taskId, { ...(channel ? { channel } : {}) });
    notice(`已发送 ${req.sourceName} 到「${req.targetLabel}」`);
    if (aliveRef.current && !handedOffRef.current) {
      setBusy(false);
      close();
    }
  }

  async function startSend(event?: FormEvent): Promise<void> {
    if (event) event.preventDefault();
    if (busy) return;
    if (!targetMachine) {
      setError('请选择一台在线机器');
      return;
    }
    if (placement === 'workspace_relative' && !targetDirectory.trim()) {
      setError('请填写对方机器上的工作区路径');
      return;
    }
    const basePrefix = currentApiPrefix();
    const sourceName = sourceNameForPath(sourcePath);
    const req: ShareRequest = {
      ...(sourceChatId ? { sourceChatId } : {}),
      sourcePath,
      targetMachineId: targetMachine.machineId,
      targetLabel: targetMachine.label,
      sourceName,
      placement,
      ...(placement === 'workspace_relative'
        ? { targetDirectory: targetDirectory.trim(), targetRelativePath: sourcePath }
        : {}),
      isFolder
    };
    const taskId = 'send:' + targetMachine.machineId + ':' + id();
    lastTaskIdRef.current = taskId;
    handedOffRef.current = false;
    beginTransfer({
      id: taskId,
      kind: 'send',
      name: sourceName,
      sourceName,
      direction: 'send',
      sourceChatId: req.sourceChatId ?? null,
      sourcePath: req.sourcePath,
      targetLabel: targetMachine.label,
      targetMachineId: targetMachine.machineId,
      scopePrefix: basePrefix,
      startedAtMs: Date.now(),
      streamingStarted: false,
      channel: 'auto'
    });
    setBusy(true);
    setError('');
    setRelayConfirm(null);
    await launchAttempt(false, false, taskId, req, basePrefix);
  }

  function handleFooterCancel(): void {
    const pendingInline = relayConfirm;
    if (pendingInline) {
      cancelTransfer(pendingInline.taskId);
      setRelayConfirm(null);
      setBusy(false);
      close();
      return;
    }
    const taskId = lastTaskIdRef.current;
    if (busy && taskId) {
      const task = getTransferTask(taskId);
      if (task && task.status !== 'done' && task.status !== 'error' && task.status !== 'cancelled') {
        cancelTransfer(taskId);
      }
      setBusy(false);
    }
    close();
  }

  const targetDirHint = targetDirectory.trim()
    ? `${targetDirectory.trim().replace(/\/+$/, '')}/${sourcePath}`
    : sourcePath;

  return (
    <Modal title="发送到其他机器" close={close}>
      <div className="peerShareModal">
        {error && (
          <div className="peerError" role="alert">
            {error}
          </div>
        )}
        {relayConfirm && (
          <div className="peerRelayConfirm" role="alertdialog" aria-label="中转确认">
            <span>超过直传/免确认阈值，确认走中转继续发送</span>
            {(typeof relayConfirm.detail.sizeBytes === 'number' ||
              typeof relayConfirm.detail.softSingleLimitBytes === 'number') && (
              <small>
                {typeof relayConfirm.detail.sizeBytes === 'number'
                  ? `文件 ${formatBytes(relayConfirm.detail.sizeBytes)}`
                  : ''}
                {typeof relayConfirm.detail.sizeBytes === 'number' &&
                typeof relayConfirm.detail.softSingleLimitBytes === 'number'
                  ? ' · '
                  : ''}
                {typeof relayConfirm.detail.softSingleLimitBytes === 'number'
                  ? `免确认阈值 ${formatBytes(relayConfirm.detail.softSingleLimitBytes)}`
                  : ''}
              </small>
            )}
            <div className="line wrap">
              <button
                type="button"
                className="primary peerConfirmRelayBtn"
                onClick={() => {
                  const pending = relayConfirm;
                  setRelayConfirm(null);
                  setBusy(true);
                  confirmRelayTransfer(pending.taskId);
                }}
              >
                确认走中转继续发送
              </button>
              <button
                type="button"
                onClick={() => {
                  const pending = relayConfirm;
                  setRelayConfirm(null);
                  cancelTransfer(pending.taskId);
                  setBusy(false);
                  close();
                }}
              >
                取消
              </button>
            </div>
          </div>
        )}
        <div className="peerShareSource">
          {isFolder ? <Folder aria-hidden="true" /> : <Send aria-hidden="true" />}
          <span className="peerBadge muted">{isFolder ? '文件夹' : '文件'}</span>
          <code className="cut grow">{sourcePath}</code>
        </div>

        {onlineTargets.length === 0 ? (
          <p className="peerHint">当前没有其他在线机器。请先添加并确认机器在线。</p>
        ) : (
          <div className="peerAddBlock">
            <label>
              目标机器
              <Pick
                label="目标机器"
                options={pickOptions}
                value={targetId}
                on={(value: string) => setTargetId(value)}
              />
            </label>
          </div>
        )}

        <div className="peerPlacementChoices" role="radiogroup" aria-label="落点方式">
          <button
            type="button"
            role="radio"
            aria-checked={placement === 'workspace_relative'}
            onClick={() => setPlacement('workspace_relative')}
          >
            <b>同步到对方同名项目路径</b>
            <small>发送到对方相同项目的相对路径</small>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={placement === 'inbox'}
            onClick={() => setPlacement('inbox')}
          >
            <b>放入对方收件箱</b>
            <small>对方在收件箱中查看和取用</small>
          </button>
        </div>

        {placement === 'workspace_relative' && (
          <div className="peerAddBlock">
            <label>
              对方机器上的项目路径
              <input
                aria-label="对方机器上的工作区路径"
                value={targetDirectory}
                onChange={(event) => setTargetDirectory(event.target.value)}
                placeholder="例如 /path/to/project"
              />
            </label>
            <small className="peerShareTargetHint">将写入：{targetDirHint}</small>
          </div>
        )}

        <div className="modalFoot">
          <button type="button" onClick={handleFooterCancel}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !targetMachine || Boolean(relayConfirm)}
            onClick={() => void startSend()}
          >
            {busy ? '发送中…' : '发送'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
