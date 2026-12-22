import './peer-share.css';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type FormEvent } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  KeyRound,
  Laptop,
  Link2,
  Pencil,
  Plus,
  Server,
  ShieldCheck,
  Upload
} from 'lucide-react';
import { Modal, Pop, api, copyText, notice, useApp } from '../core';
import {
  endpointChannelBadges,
  formatBytes,
  platformLabel,
  type FederationController,
  type FederationMachine
} from '../federation/FederationContext';
import {
  acceptJoinCode,
  applyServerJobToTask,
  beginTransfer,
  canDisconnectCurrentLink,
  channelFromRoute,
  currentApiPrefix,
  disconnectCurrentLink,
  failTransfer,
  finishTransfer,
  getTransferTask,
  isLegacyStreamUploadUnsupportedError,
  isTransferCancelledError,
  mintJoinCode,
  requestRelayConfirm,
  requestSshJoin,
  uploadToMachineStream,
  type JoinCodeInfo
} from './uploadClient';

function machineStatusInfo(machine: FederationMachine): {
  readonly text: string;
  readonly tone: 'ok' | 'warn' | 'muted';
} {
  if (machine.online) return { text: '在线', tone: 'ok' };
  if (machine.hasSnapshot) return { text: '离线 · 快照可读', tone: 'warn' };
  return { text: '离线', tone: 'muted' };
}

function machineChannelSummary(machine: FederationMachine): string[] {
  const badges = endpointChannelBadges(machine.endpoints);
  if (badges.length > 0) return badges;
  if (!machine.isSelf && machine.online) return ['直连'];
  return [];
}

function machineCardChannels(machine: FederationMachine): string[] {
  if (machine.isSelf) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (label: string) => {
    if (label && !seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  };
  for (const endpoint of machine.endpoints ?? []) {
    if (endpoint.kind === 'overlay_ip') push('Tailscale');
    else if (endpoint.kind === 'lan') push('局域网');
    else if (endpoint.kind === 'webrtc_ice') push('WebRTC');
  }
  if (out.length === 0 && machine.online) push('直连');
  return out;
}

function peerLabelStorageKey(machineId: string): string {
  return 'astra:peer-machine-label:' + machineId;
}

function hasFilePayload(event: ReactDragEvent<HTMLElement>): boolean {
  const dataTransfer = event.dataTransfer;
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types || []);
  if (types.includes('Files')) return true;
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

export function PeerRailButton() {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const closePop = () => setOpen(false);
    window.addEventListener('peer-share:modal-open', closePop);
    return () => window.removeEventListener('peer-share:modal-open', closePop);
  }, []);

  if (!fed?.supported) return null;

  const showDot = fed.machines.length >= 2 || fed.isRemoteMachine;
  const dotTone = fed.isOfflineSnapshot || (fed.activeMachine && !fed.activeMachine.online) ? 'warn' : 'ok';
  const label =
    fed.isRemoteMachine && fed.activeMachine
      ? `机器管理 · 当前：${fed.activeMachine.label}${fed.isOfflineSnapshot ? '（离线快照）' : ''}`
      : '机器管理';

  return (
    <Pop
      width={324}
      open={open}
      on={(next: boolean) => {
        if (next) fed.openModal(0);
        setOpen(next);
      }}
      button={
        <button type="button" className="fedRailBtn" aria-label={label} title={label}>
          <Server aria-hidden="true" />
          {showDot && <span className={`fedRailDot ${dotTone}`} aria-hidden="true" />}
        </button>
      }
    >
      {(close: () => void) => (
        <div className="fedPop">
          <div className="fedPopHead line">
            <strong className="grow">切换工作台机器</strong>
            <small className="fedTabular">{fed.machines.length} 台</small>
          </div>
          <div className="fedPopList" role="listbox" aria-label="已接入机器">
            {fed.machines.map((machine) => {
              const selected =
                (!fed.activeMachineId && machine.isSelf) || fed.activeMachineId === machine.machineId;
              const status = machineStatusInfo(machine);
              const channels = machineChannelSummary(machine);
              return (
                <button
                  key={machine.machineId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="fedPopItem"
                  onClick={() => {
                    close();
                    app?.mob?.(false);
                    fed.selectMachine(machine.isSelf ? null : machine.machineId);
                  }}
                >
                  <Laptop aria-hidden="true" />
                  <span className="grow fedPopMeta">
                    <span className="line wrap fedPopTitle">
                      <b className="cut">{machine.label}</b>
                      {machine.isSelf && <span className="fedBadge muted">本机</span>}
                      <span className="fedBadge muted">{platformLabel(machine.platform)}</span>
                    </span>
                    <span className="line wrap fedPopSub">
                      <span className={`fedBadge ${status.tone}`}>{status.text}</span>
                      {channels.map((channel) => (
                        <span key={channel} className="fedBadge accent">
                          {channel}
                        </span>
                      ))}
                    </span>
                  </span>
                  {selected && <Check aria-hidden="true" />}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="fedPopManage"
            onClick={() => {
              close();
              app?.mob?.(false);
              fed.openModal(0);
            }}
          >
            <Server aria-hidden="true" />
            <span>管理机器、发送文件与互联口令…</span>
          </button>
        </div>
      )}
    </Pop>
  );
}

export function PeerMachineModal({
  close: closeProp,
  initialTab = 0
}: {
  readonly close?: () => void;
  readonly initialTab?: number;
} = {}) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const close = closeProp ?? app?.close ?? (() => undefined);
  void initialTab;

  useLayoutEffect(() => {
    window.dispatchEvent(new CustomEvent('peer-share:modal-open'));
  }, []);

  const machines = useMemo(() => fed?.machines ?? [], [fed?.machines]);
  const selfId = fed?.selfMachine?.machineId || machines.find((m) => m.isSelf)?.machineId || '';

  const [error, setError] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<'code' | 'ssh'>('code');
  const [renameId, setRenameId] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const [labelOverrides, setLabelOverrides] = useState<Record<string, string>>({});
  const [savingRename, setSavingRename] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState('');
  const [removingId, setRemovingId] = useState('');
  const [minting, setMinting] = useState(false);
  const [joinInfo, setJoinInfo] = useState<JoinCodeInfo | null>(null);
  const [labelHint, setLabelHint] = useState('');
  const [pastedCode, setPastedCode] = useState('');
  const [accepting, setAccepting] = useState(false);
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('4519');
  const [sshLabel, setSshLabel] = useState('');
  const [sshBusy, setSshBusy] = useState(false);
  const [trafficOpen, setTrafficOpen] = useState(false);
  const [softMb, setSoftMb] = useState('');
  const [hardGb, setHardGb] = useState('');
  const [savingLimits, setSavingLimits] = useState(false);
  const [dropTargetId, setDropTargetId] = useState('');
  const fileInputs = useRef<Record<string, HTMLInputElement | null>>({});

  const machineKey = machines.map((m) => `${m.machineId}:${m.label}`).join('|');
  useEffect(() => {
    const stored: Record<string, string> = {};
    for (const machine of machines) {
      try {
        const value = localStorage.getItem(peerLabelStorageKey(machine.machineId));
        if (value) stored[machine.machineId] = value;
      } catch {
        /* ignore localStorage availability */
      }
    }
    if (Object.keys(stored).length > 0) {
      setLabelOverrides((previous) => ({ ...stored, ...previous }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineKey]);

  const traffic = fed?.status?.traffic;
  useEffect(() => {
    if (!traffic) return;
    setSoftMb(String(Math.max(1, Math.round(traffic.softSingleLimitBytes / (1024 * 1024)))));
    setHardGb(String(Number((traffic.hardMonthlyLimitBytes / (1024 * 1024 * 1024)).toFixed(2))));
  }, [traffic?.softSingleLimitBytes, traffic?.hardMonthlyLimitBytes]);

  const authMode = app?.remoteAccess?.status?.authMode ?? app?.remote?.authMode;
  const isLocalSelfScope = !fed?.isRemoteMachine && !fed?.activeMachineId;
  const showSsh = authMode !== 'paired_device' && isLocalSelfScope;
  const mode: 'code' | 'ssh' = showSsh ? addMode : 'code';

  const displayLabel = (machine: FederationMachine): string =>
    labelOverrides[machine.machineId] || machine.label;

  async function startRename(machine: FederationMachine): Promise<void> {
    setRenameId(machine.machineId);
    setRenameValue(displayLabel(machine));
    setError('');
  }

  async function saveRename(machine: FederationMachine): Promise<void> {
    const nextLabel = renameValue.trim();
    if (!nextLabel) {
      setError('机器名称不能为空');
      return;
    }
    if (savingRename) return;
    setSavingRename(true);
    setError('');
    let localFallback = false;
    try {
      try {
        await api(
          'federation/machines/' + encodeURIComponent(machine.machineId),
          { label: nextLabel },
          'PATCH'
        );
      } catch (patchErr: any) {
        if (patchErr?.status !== 404) throw patchErr;
        localFallback = true;
      }
      setLabelOverrides((previous) => ({ ...previous, [machine.machineId]: nextLabel }));
      if (localFallback) {
        try {
          localStorage.setItem(peerLabelStorageKey(machine.machineId), nextLabel);
        } catch {
          /* ignore localStorage availability */
        }
      } else {
        try {
          localStorage.removeItem(peerLabelStorageKey(machine.machineId));
        } catch {
          /* ignore localStorage availability */
        }
      }
      try {
        await fed?.reloadStatus?.();
      } catch {
        /* keep immediate display */
      }
      setRenameId('');
      notice('已更新机器名称');
    } catch (renameErr: any) {
      setError(renameErr?.message || '修改机器名称失败');
    } finally {
      setSavingRename(false);
    }
  }

  async function removeMachine(machine: FederationMachine): Promise<void> {
    if (!fed || removingId) return;
    setRemovingId(machine.machineId);
    setError('');
    try {
      await fed.removeMachine(machine.machineId);
      setConfirmRemoveId('');
    } catch (removeErr: any) {
      setError(removeErr?.message || '移除机器失败');
    } finally {
      setRemovingId('');
    }
  }

  async function disconnectSelf(): Promise<void> {
    if (removingId) return;
    setRemovingId(selfId);
    setError('');
    try {
      await disconnectCurrentLink();
      try {
        await fed?.reloadStatus?.();
      } catch {
        /* ignore */
      }
      setConfirmRemoveId('');
      notice('已断开当前互联');
    } catch (disconnectErr: any) {
      setError(disconnectErr?.message || '断开互联失败');
    } finally {
      setRemovingId('');
    }
  }

  async function handleMintCode(): Promise<void> {
    if (minting) return;
    setMinting(true);
    setError('');
    try {
      const info = await mintJoinCode(labelHint.trim() || undefined, {
        selfLabel: fed?.selfMachine?.label || labelHint.trim() || undefined,
        fallbackUrls: (fed?.selfMachine?.endpoints ?? []).map((endpoint) => endpoint.url)
      });
      setJoinInfo(info);
      notice('已生成互联口令');
    } catch (mintErr: any) {
      setError(mintErr?.message || '生成互联口令失败');
    } finally {
      setMinting(false);
    }
  }

  async function handleCopyCode(): Promise<void> {
    if (!joinInfo) return;
    try {
      await copyText(joinInfo.joinCode);
      notice('已复制互联口令');
    } catch (copyErr: any) {
      setError(copyErr?.message || '复制失败，请长按手动复制');
    }
  }

  async function handleAcceptCode(event?: FormEvent): Promise<void> {
    if (event) event.preventDefault();
    const code = pastedCode.trim();
    if (!code) {
      setError('请先粘贴对方发来的互联口令');
      return;
    }
    if (accepting) return;
    setAccepting(true);
    setError('');
    try {
      const result = await acceptJoinCode(code, { machineLabel: fed?.selfMachine?.label });
      setPastedCode('');
      try {
        await fed?.reloadStatus?.();
      } catch {
        /* ignore */
      }
      notice(result.peerLabel ? `已连接「${result.peerLabel}」` : '已连接对方机器');
    } catch (acceptErr: any) {
      setError(acceptErr?.message || '连接机器失败');
    } finally {
      setAccepting(false);
    }
  }

  async function handleSshJoin(event?: FormEvent): Promise<void> {
    if (event) event.preventDefault();
    if (sshBusy) return;
    setSshBusy(true);
    setError('');
    try {
      const result = await requestSshJoin({
        sshHost,
        remotePort: sshPort,
        labelHint: sshLabel.trim() || undefined
      });
      try {
        await fed?.reloadStatus?.();
      } catch {
        /* ignore */
      }
      setSshHost('');
      notice(result.peerLabel ? `已与「${result.peerLabel}」建立互信` : '已添加这台机器');
    } catch (sshErr: any) {
      setError(sshErr?.message || 'SSH 添加机器失败');
    } finally {
      setSshBusy(false);
    }
  }

  async function handleSaveTraffic(event?: FormEvent): Promise<void> {
    if (event) event.preventDefault();
    if (savingLimits) return;
    const softNum = Number(softMb);
    const hardNum = Number(hardGb);
    if (!Number.isFinite(softNum) || softNum <= 0 || !Number.isFinite(hardNum) || hardNum <= 0) {
      setError('请输入大于 0 的有效流量阈值');
      return;
    }
    setSavingLimits(true);
    setError('');
    try {
      await api(
        'federation/traffic-limits',
        {
          softSingleLimitBytes: Math.round(softNum * 1024 * 1024),
          hardMonthlyLimitBytes: Math.round(hardNum * 1024 * 1024 * 1024)
        },
        'PATCH'
      );
      try {
        await fed?.reloadStatus?.();
      } catch {
        /* ignore */
      }
      notice('已更新中转流量保护');
    } catch (limitErr: any) {
      setError(limitErr?.message || '保存流量保护失败');
    } finally {
      setSavingLimits(false);
    }
  }

  async function airdropFiles(machine: FederationMachine, files: readonly File[]): Promise<void> {
    if (!machine.online) {
      setError('这台机器当前离线，无法直接发送');
      return;
    }
    const label = displayLabel(machine);
    const batchPrefix = currentApiPrefix();
    for (const file of files) {
      const taskId = 'airdrop:' + machine.machineId + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);
      beginTransfer({
        id: taskId,
        kind: 'airdrop',
        direction: 'upload_to_machine',
        name: file.name,
        sourceName: file.name,
        targetLabel: label,
        targetMachineId: machine.machineId,
        scopePrefix: batchPrefix,
        total: file.size,
        channel: 'auto'
      });
      const legacyAttempt = async (allowRelay: boolean): Promise<void> => {
        if (!fed?.uploadFileToMachine) {
          throw Object.assign(new Error('当前服务端不支持发送文件'), { status: 404, code: 'send_unsupported' });
        }
        const outcome = await fed.uploadFileToMachine({
          toMachineId: machine.machineId,
          file,
          confirmRelay: allowRelay
        });
        if (getTransferTask(taskId)?.status === 'cancelled') return;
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
              sizeBytes: outcome.detail.sizeBytes ?? file.size,
              softSingleLimitBytes: outcome.detail.softSingleLimitBytes,
              hardMonthlyLimitBytes: outcome.detail.hardMonthlyLimitBytes,
              relayTotalBytes: outcome.detail.relayTotalBytes,
              message: outcome.detail.message
            },
            () => {
              void attempt(true, true);
            }
          );
          return;
        }
        const channel = channelFromRoute(outcome.transfer.routeUsed);
        finishTransfer(taskId, { ...(channel ? { channel } : {}) });
        notice(`已发送 ${file.name} 到「${label}」`);
        try {
          await fed.reloadStatus?.();
        } catch {
          /* ignore */
        }
      };
      const attempt = async (allowRelay: boolean, useLegacy: boolean): Promise<void> => {
        try {
          if (getTransferTask(taskId)?.status === 'cancelled') return;
          if (!useLegacy) {
            try {
              const data = await uploadToMachineStream({
                targetMachineId: machine.machineId,
                file,
                confirmRelay: allowRelay,
                basePrefix: batchPrefix,
                taskId
              });
              if (
                isTransferCancelledError(data) ||
                getTransferTask(taskId)?.status === 'cancelled'
              ) {
                return;
              }
              const job = data?.job ?? data;
              if (job && typeof job === 'object') {
                applyServerJobToTask(taskId, job);
              } else {
                finishTransfer(taskId);
              }
              const afterJob = getTransferTask(taskId);
              if (
                !afterJob ||
                afterJob.status === 'error' ||
                afterJob.status === 'cancelled'
              ) {
                return;
              }
              notice(
                afterJob.status === 'active'
                  ? `已开始发送 ${file.name} 到「${label}」`
                  : `已发送 ${file.name} 到「${label}」`
              );
              try {
                await fed?.reloadStatus?.();
              } catch {
                /* ignore */
              }
              return;
            } catch (uploadErr: any) {
              if (
                isTransferCancelledError(uploadErr) ||
                getTransferTask(taskId)?.status === 'cancelled'
              ) {
                return;
              }
              if (uploadErr?.status === 409 && uploadErr?.code === 'relay_confirmation_required') {
                if (!allowRelay) {
                  requestRelayConfirm(
                    taskId,
                    {
                      sizeBytes: uploadErr.sizeBytes ?? file.size,
                      softSingleLimitBytes: uploadErr.softSingleLimitBytes,
                      message: uploadErr.message
                    },
                    () => {
                      void attempt(true, false);
                    }
                  );
                  return;
                }
                throw uploadErr;
              }
              if (isLegacyStreamUploadUnsupportedError(uploadErr)) {
                await legacyAttempt(allowRelay);
                return;
              }
              throw uploadErr;
            }
          }
          await legacyAttempt(allowRelay);
        } catch (err: any) {
          if (
            isTransferCancelledError(err) ||
            getTransferTask(taskId)?.status === 'cancelled'
          ) {
            return;
          }
          failTransfer(taskId, err?.message || '发送文件失败');
          setError(err?.message || '发送文件失败');
        }
      };
      await attempt(false, false);
    }
  }

  if (!fed?.supported) {
    return (
      <Modal title="机器管理" close={close} wide>
        <div className="peerModal">
          <p>当前服务端尚未启用多机互联接口，工作台正以单机模式正常运行。</p>
          <small>升级并启动支持机器互联的服务端后，即可在这里添加其他机器。</small>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="机器管理" close={close} wide>
      <div className="peerModal">
        <div className="peerModalHead line wrap">
          <p className="peerModalHint grow">
            把常用电脑和手机放在一起：互传文件、同步项目、随时切换。
          </p>
          <button
            type="button"
            className="primary peerAddToggle"
            aria-expanded={addOpen}
            aria-label="添加机器"
            onClick={() => {
              setAddOpen((value) => !value);
              setError('');
            }}
          >
            <Plus aria-hidden="true" />
            {addOpen ? '收起添加' : '添加机器'}
          </button>
        </div>

        {error && (
          <div className="peerError" role="alert">
            {error}
          </div>
        )}

        <ul className="peerMachineList" aria-label="已连接机器">
          {machines.map((machine) => {
            const isSelf = machine.isSelf || machine.machineId === selfId;
            const isActiveScope =
              (!fed?.activeMachineId && isSelf) || fed?.activeMachineId === machine.machineId;
            const label = displayLabel(machine);
            const status = machineStatusInfo(machine);
            const channels = machineCardChannels(machine);
            const isEditing = renameId === machine.machineId;
            const onlineRemote = !isSelf && machine.online;
            const dropActive = dropTargetId === machine.machineId;
            const showScopeSwitch =
              !isActiveScope && (isSelf || machine.online || machine.hasSnapshot);
            const scopeSwitchLabel = isSelf
              ? '切回本机'
              : machine.online
                ? '切换至此机器'
                : '查看离线快照';
            return (
              <li
                key={machine.machineId}
                className={`peerMachineCard${dropActive ? ' peerDropTarget' : ''}`}
                data-machine-id={machine.machineId}
                onDragOver={
                  onlineRemote
                    ? (event) => {
                        if (!hasFilePayload(event)) return;
                        event.preventDefault();
                        if (dropTargetId !== machine.machineId) setDropTargetId(machine.machineId);
                      }
                    : undefined
                }
                onDragLeave={
                  onlineRemote
                    ? (event) => {
                        const next = event.relatedTarget as Node | null;
                        if (next && event.currentTarget.contains(next)) return;
                        setDropTargetId((current) => (current === machine.machineId ? '' : current));
                      }
                    : undefined
                }
                onDrop={
                  onlineRemote
                    ? (event) => {
                        event.preventDefault();
                        setDropTargetId('');
                        const files = Array.from(event.dataTransfer?.files || []);
                        if (files.length > 0) void airdropFiles(machine, files);
                      }
                    : undefined
                }
              >
                <div className="peerMachineMain grow">
                  <div className="line wrap peerMachineTitle">
                    {isEditing ? (
                      <>
                        <input
                          className="peerRenameInput"
                          aria-label={`机器名称 ${label}`}
                          value={renameValue}
                          onChange={(event) => setRenameValue(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              void saveRename(machine);
                            }
                            if (event.key === 'Escape') setRenameId('');
                          }}
                        />
                        <button
                          type="button"
                          className="peerSmallBtn"
                          disabled={savingRename}
                          onClick={() => void saveRename(machine)}
                        >
                          保存
                        </button>
                        <button type="button" className="peerSmallBtn" onClick={() => setRenameId('')}>
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <Laptop aria-hidden="true" />
                        <b className="cut peerMachineName">{label}</b>
                        {isSelf && <span className="peerBadge muted">本机</span>}
                        <span className="peerBadge muted">{platformLabel(machine.platform)}</span>
                        <span className={`peerBadge ${status.tone}`}>{status.text}</span>
                        {isActiveScope && <span className="peerBadge ok">当前工作台</span>}
                        <button
                          type="button"
                          className="peerSmallBtn peerRenameBtn"
                          aria-label={`重命名 ${label}`}
                          onClick={() => void startRename(machine)}
                        >
                          <Pencil aria-hidden="true" />
                          重命名
                        </button>
                      </>
                    )}
                  </div>
                  <div className="line wrap peerMachineMeta">
                    {channels.map((channel) => (
                      <span key={channel} className="peerBadge accent">
                        {channel}
                      </span>
                    ))}
                    {onlineRemote && (
                      <small className="peerDropHint">拖放文件到此处即可发送</small>
                    )}
                  </div>
                </div>

                {onlineRemote && (
                  <div className="line wrap peerMachineActions">
                    <button
                      type="button"
                      className="primary peerSendFileBtn"
                      onClick={() => fileInputs.current[machine.machineId]?.click()}
                    >
                      <Upload aria-hidden="true" />
                      发送文件
                    </button>
                    <input
                      ref={(el) => {
                        fileInputs.current[machine.machineId] = el;
                      }}
                      className="peerFileInput"
                      type="file"
                      multiple
                      aria-label={`空投文件到 ${label}`}
                      onChange={(event) => {
                        const input = event.currentTarget;
                        const files = Array.from(input.files || []);
                        input.value = '';
                        if (files.length > 0) void airdropFiles(machine, files);
                      }}
                    />
                    {confirmRemoveId === machine.machineId ? (
                      <div
                        className="peerInlineConfirm line wrap"
                        role="region"
                        aria-label={`确认移除 ${label}`}
                      >
                        <span className="grow">确认移除「{label}」？</span>
                        <button
                          type="button"
                          className="peerConfirmDanger"
                          disabled={removingId === machine.machineId}
                          onClick={() => void removeMachine(machine)}
                        >
                          确认移除
                        </button>
                        <button type="button" onClick={() => setConfirmRemoveId('')}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="peerDangerBtn"
                        onClick={() => {
                          setConfirmRemoveId(machine.machineId);
                          setError('');
                        }}
                      >
                        移除
                      </button>
                    )}
                  </div>
                )}

                {!onlineRemote && !isSelf && (
                  <div className="line wrap peerMachineActions">
                    {confirmRemoveId === machine.machineId ? (
                      <div
                        className="peerInlineConfirm line wrap"
                        role="region"
                        aria-label={`确认移除 ${label}`}
                      >
                        <span className="grow">确认移除「{label}」？</span>
                        <button
                          type="button"
                          className="peerConfirmDanger"
                          disabled={removingId === machine.machineId}
                          onClick={() => void removeMachine(machine)}
                        >
                          确认移除
                        </button>
                        <button type="button" onClick={() => setConfirmRemoveId('')}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="peerDangerBtn"
                        onClick={() => {
                          setConfirmRemoveId(machine.machineId);
                          setError('');
                        }}
                      >
                        移除
                      </button>
                    )}
                  </div>
                )}

                {showScopeSwitch && (
                  <div className="line wrap peerMachineActions peerScopeActions">
                    <button
                      type="button"
                      className="primary peerScopeSwitchBtn"
                      onClick={() => {
                        fed?.selectMachine(isSelf ? null : machine.machineId);
                        close();
                      }}
                    >
                      {scopeSwitchLabel}
                    </button>
                  </div>
                )}

                {isSelf && canDisconnectCurrentLink(fed?.status) && (
                  <div className="line wrap peerMachineActions">
                    {confirmRemoveId === machine.machineId ? (
                      <div
                        className="peerInlineConfirm line wrap"
                        role="region"
                        aria-label="确认断开互联"
                      >
                        <span className="grow">确认断开当前互联？</span>
                        <button
                          type="button"
                          className="peerConfirmDanger"
                          disabled={removingId === selfId}
                          onClick={() => void disconnectSelf()}
                        >
                          确认断开
                        </button>
                        <button type="button" onClick={() => setConfirmRemoveId('')}>
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="peerDangerGhost"
                        onClick={() => {
                          setConfirmRemoveId(machine.machineId);
                          setError('');
                        }}
                      >
                        断开互联
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {machines.length === 0 && <small>还没有添加机器，点击“添加机器”开始。</small>}

        {addOpen && (
          <section className="peerAddPanel" role="region" aria-label="添加机器">
            <div className="line wrap peerAddTabs">
              <button
                type="button"
                aria-pressed={mode === 'code'}
                onClick={() => {
                  setAddMode('code');
                  setError('');
                }}
              >
                <Link2 aria-hidden="true" />
                单行互联口令
              </button>
              {showSsh && (
                <button
                  type="button"
                  aria-pressed={mode === 'ssh'}
                  onClick={() => {
                    setAddMode('ssh');
                    setError('');
                  }}
                >
                  <KeyRound aria-hidden="true" />
                  SSH 主机直连
                </button>
              )}
            </div>

            {mode === 'code' ? (
              <div className="peerAddBody">
                <div className="peerAddBlock">
                  <div className="line wrap peerBlockHead">
                    <b className="grow">在这台机器上：生成本机互联口令</b>
                    <button
                      type="button"
                      className="primary"
                      disabled={minting}
                      onClick={() => void handleMintCode()}
                    >
                      {minting ? '生成中…' : '生成本机互联口令'}
                    </button>
                  </div>
                  <input
                    aria-label="本机备注名（可选）"
                    placeholder="本机备注名（可选）"
                    value={labelHint}
                    onChange={(event) => setLabelHint(event.target.value)}
                  />
                  {joinInfo && (
                    <div className="peerJoinResult" role="region" aria-label="本机互联口令">
                      <div className="line wrap">
                        <code className="peerJoinCode grow">{joinInfo.joinCode}</code>
                        <button
                          type="button"
                          className="peerCopyBtn"
                          onClick={() => void handleCopyCode()}
                        >
                          <Copy aria-hidden="true" />
                          复制口令
                        </button>
                      </div>
                      <small>
                        发给对方机器粘贴即可连接 · 10 分钟内有效
                        {joinInfo.urls.length > 0 ? ` · 可达地址：${joinInfo.urls.join(' / ')}` : ''}
                      </small>
                    </div>
                  )}
                </div>
                <div className="peerAddBlock">
                  <b>粘贴对方的互联口令连接</b>
                  <form className="peerCodeForm" onSubmit={(event) => void handleAcceptCode(event)}>
                    <input
                      aria-label="粘贴互联口令"
                      placeholder="粘贴 sidera-join:// 开头的单行口令"
                      value={pastedCode}
                      onChange={(event) => setPastedCode(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button type="submit" className="primary" disabled={accepting}>
                      {accepting ? '连接中…' : '连接机器'}
                    </button>
                  </form>
                </div>
              </div>
            ) : (
              <form className="peerAddBody" onSubmit={(event) => void handleSshJoin(event)}>
                <p className="peerHint">
                  填写已配置免密 SSH 的机器名或 user@host，自动完成双向互信。
                </p>
                <label>
                  SSH 主机名
                  <input
                    aria-label="SSH 主机名"
                    placeholder="例如 desktop、laptop 或 user@host"
                    value={sshHost}
                    onChange={(event) => setSshHost(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <div className="peerFormRow">
                  <label>
                    端口
                    <input
                      aria-label="SSH 端口"
                      inputMode="numeric"
                      value={sshPort}
                      onChange={(event) => setSshPort(event.target.value)}
                    />
                  </label>
                  <label>
                    备注名（可选）
                    <input
                      aria-label="SSH 备注名（可选）"
                      value={sshLabel}
                      onChange={(event) => setSshLabel(event.target.value)}
                    />
                  </label>
                </div>
                <button type="submit" className="primary" disabled={sshBusy}>
                  {sshBusy ? '接入中…' : '一键互信接入'}
                </button>
              </form>
            )}
          </section>
        )}

        <section className="peerTraffic">
          <button
            type="button"
            className="peerTrafficToggle"
            aria-expanded={trafficOpen}
            onClick={() => setTrafficOpen((value) => !value)}
          >
            <ShieldCheck aria-hidden="true" />
            <span className="grow">中转流量保护</span>
            <ChevronDown aria-hidden="true" className={trafficOpen ? 'rot' : ''} />
          </button>
          <div className="peerTrafficLine">
            <small>
              已用 {formatBytes(traffic?.relayTotalBytes ?? 0)} /{' '}
              {formatBytes(traffic?.hardMonthlyLimitBytes ?? 20 * 1024 * 1024 * 1024)}
              （Tailscale 与局域网直连计 0 流量）
            </small>
          </div>
          {trafficOpen && (
            <form className="peerTrafficForm" onSubmit={(event) => void handleSaveTraffic(event)}>
              <div className="peerFormRow">
                <label>
                  单次提醒阈值（MB）
                  <input
                    aria-label="单次提醒阈值（MB）"
                    inputMode="decimal"
                    value={softMb}
                    onChange={(event) => setSoftMb(event.target.value)}
                  />
                </label>
                <label>
                  月度上限（GB）
                  <input
                    aria-label="月度上限（GB）"
                    inputMode="decimal"
                    value={hardGb}
                    onChange={(event) => setHardGb(event.target.value)}
                  />
                </label>
              </div>
              <button type="submit" className="primary" disabled={savingLimits}>
                {savingLimits ? '保存中…' : '保存流量保护'}
              </button>
            </form>
          )}
        </section>
      </div>
    </Modal>
  );
}
