import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Download, Folder, Send, Upload } from 'lucide-react';
import { Modal, Pick, apiUrl, base, id, notice, useApp } from '../core';
import {
  platformLabel,
  type FederationController,
  type FederationMachine
} from '../federation/FederationContext';
import {
  applyServerJobToTask,
  beginTransfer,
  channelFromRoute,
  failTransfer,
  finishTransfer,
  requestRelayConfirm,
  sendPeerTransfer,
  updateTransfer,
  uploadChatFile,
  type PeerPlacement
} from './uploadClient';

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
  const hasOtherOnline = (fed?.machines ?? []).some((machine) => !machine.isSelf && machine.online);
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
          channel: 'direct'
        });
        try {
          await uploadChatFile({
            chatId,
            file,
            targetSubdir: subdir,
            taskId,
            legacyFallback: false
          });
          finishTransfer(taskId);
          uploadedAny = true;
        } catch (uploadErr: any) {
          if (uploadErr?.code === 'aborted') {
            /* cancellation is already reflected in the transfer dock */
          } else {
            failTransfer(taskId, uploadErr?.message || '上传失败');
            setError(uploadErr?.message || '上传失败');
          }
        }
      }
    } finally {
      setBusy(false);
      if (uploadedAny) {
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
    () => (fed?.machines ?? []).filter((machine) => !machine.isSelf && machine.online),
    [fed?.machines]
  );
  const targetKey = onlineTargets.map((machine) => machine.machineId).join('|');
  const [targetId, setTargetId] = useState(() => onlineTargets[0]?.machineId || '');
  const [placement, setPlacement] = useState<PeerPlacement>('workspace_relative');
  const [targetDirectory, setTargetDirectory] = useState(directory || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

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

  async function attempt(
    allowRelay: boolean,
    useLegacy: boolean,
    taskId: string,
    machine: FederationMachine
  ): Promise<void> {
    const machineLabel = machine.label;
    const currentPlacement = placement;
    const currentDirectory = targetDirectory.trim();
    const currentSourcePath = sourcePath;
    try {
      if (!useLegacy) {
        try {
          const result = await sendPeerTransfer({
            ...(sourceChatId ? { sourceChatId } : {}),
            sourcePath: currentSourcePath,
            targetMachineId: machine.machineId,
            placement: currentPlacement,
            ...(currentPlacement === 'workspace_relative'
              ? { targetDirectory: currentDirectory, targetRelativePath: currentSourcePath }
              : {}),
            confirmRelay: allowRelay
          });
          const job = result.job;
          if (job && typeof job === 'object') {
            const jobId =
              typeof job.jobId === 'string'
                ? job.jobId
                : typeof job.id === 'string'
                  ? job.id
                  : undefined;
            const status = applyServerJobToTask(taskId, job);
            if (status === undefined || status === 'active') {
              updateTransfer(taskId, {
                status: 'active',
                ...(jobId ? { serverJobId: jobId } : {})
              });
            }
            notice(`已开始发送到「${machineLabel}」`);
          } else {
            finishTransfer(taskId);
            notice(`已发送 ${base(currentSourcePath)} 到「${machineLabel}」`);
          }
          setBusy(false);
          close();
          return;
        } catch (sendErr: any) {
          if (sendErr?.status === 409 && sendErr?.code === 'relay_confirmation_required') {
            if (!allowRelay) {
              requestRelayConfirm(
                taskId,
                {
                  sizeBytes: sendErr.sizeBytes,
                  softSingleLimitBytes: sendErr.softSingleLimitBytes,
                  message: sendErr.message
                },
                () => {
                  void attempt(true, false, taskId, machine);
                }
              );
              setBusy(false);
              close();
              return;
            }
            throw sendErr;
          }
          if (sendErr?.status === 404) {
            await legacyAttempt(allowRelay, taskId, machine);
            return;
          }
          throw sendErr;
        }
      }
      await legacyAttempt(allowRelay, taskId, machine);
    } catch (err: any) {
      failTransfer(taskId, err?.message || '发送失败');
      setError(err?.message || '发送失败');
      setBusy(false);
    }
  }

  async function legacyAttempt(
    allowRelay: boolean,
    taskId: string,
    machine: FederationMachine
  ): Promise<void> {
    const machineLabel = machine.label;
    if (!fed?.sendWorkspaceFile) {
      throw Object.assign(new Error('当前服务端不支持跨机发送'), {
        status: 404,
        code: 'send_unsupported'
      });
    }
    const fromMachineId =
      fed.selfMachine?.machineId || fed.machines.find((item) => item.isSelf)?.machineId || '';
    const outcome = await fed.sendWorkspaceFile({
      fromMachineId,
      toMachineId: machine.machineId,
      ...(sourceChatId ? { sourceChatId } : {}),
      sourcePath,
      confirmRelay: allowRelay
    });
    if (outcome.kind === 'confirm_relay') {
      if (allowRelay) {
        throw Object.assign(new Error(outcome.detail.message || '中转发送被拒绝'), {
          status: 409,
          code: 'relay_confirmation_required'
        });
      }
      requestRelayConfirm(
        taskId,
        {
          sizeBytes: outcome.detail.sizeBytes,
          softSingleLimitBytes: outcome.detail.softSingleLimitBytes,
          hardMonthlyLimitBytes: outcome.detail.hardMonthlyLimitBytes,
          relayTotalBytes: outcome.detail.relayTotalBytes,
          message: outcome.detail.message
        },
        () => {
          void attempt(true, true, taskId, machine);
        }
      );
      setBusy(false);
      close();
      return;
    }
    const channel = channelFromRoute(outcome.transfer.routeUsed);
    finishTransfer(taskId, { ...(channel ? { channel } : {}) });
    notice(`已发送 ${base(sourcePath)} 到「${machineLabel}」`);
    setBusy(false);
    close();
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
    const taskId = 'send:' + targetMachine.machineId + ':' + id();
    beginTransfer({
      id: taskId,
      kind: 'send',
      name: base(sourcePath),
      targetLabel: targetMachine.label,
      targetMachineId: targetMachine.machineId,
      channel: 'auto'
    });
    setBusy(true);
    setError('');
    await attempt(false, false, taskId, targetMachine);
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
          <button type="button" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || !targetMachine}
            onClick={() => void startSend()}
          >
            {busy ? '发送中…' : '发送'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
