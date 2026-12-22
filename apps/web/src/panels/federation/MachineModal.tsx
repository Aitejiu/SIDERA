import { useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  ArrowRightLeft,
  Check,
  CloudOff,
  FolderInput,
  Gauge,
  KeyRound,
  Laptop,
  Link2,
  RefreshCw,
  Send,
  Server,
  ShieldAlert,
  Trash2,
  Unlink,
  Upload
} from 'lucide-react';
import { Alert, Clip, Empty, Field, Icon, Modal, Pick, Pop, Tabs, notice, useApp } from '../../shared/core';
import {
  abbreviateMachineLabel,
  endpointChannelBadges,
  formatBytes,
  formatRelativeTime,
  formatSnapshotTime,
  platformLabel,
  routeDisplay,
  type FederationController,
  type FederationEnrollment,
  type FederationMachine,
  type RelayConfirmationDetail,
  type TransferOutcome
} from '../../shared/federation-context';
import { MachineShortBadge } from '../../shared/panorama-widgets';

function machineStatusInfo(machine: FederationMachine): { readonly text: string; readonly tone: 'ok' | 'warn' | 'muted' } {
  if (machine.online) return { text: '在线', tone: 'ok' };
  if (machine.hasSnapshot) return { text: '离线 · 快照可读', tone: 'warn' };
  return { text: '离线', tone: 'muted' };
}

function machineChannelSummary(machine: FederationMachine): string[] {
  const badges = endpointChannelBadges(machine.endpoints);
  if (badges.length > 0) return badges;
  if (!machine.isSelf && machine.online) return ['枢纽直连'];
  return [];
}

export function MachineRailButton() {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  if (!fed?.supported) return null;

  const showDot = fed.machines.length >= 2 || fed.isRemoteMachine;
  const dotTone = fed.isOfflineSnapshot || (fed.activeMachine && !fed.activeMachine.online) ? 'warn' : 'ok';
  const label = fed.isRemoteMachine && fed.activeMachine
    ? `多机互联 · 当前：${fed.activeMachine.label}${fed.isOfflineSnapshot ? '（离线快照）' : ''}`
    : '多机互联与切机';

  return (
    <Pop
      width={324}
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
            {fed.machines.map((m) => {
              const selected = (!fed.activeMachineId && m.isSelf) || fed.activeMachineId === m.machineId;
              const status = machineStatusInfo(m);
              const channels = machineChannelSummary(m);
              return (
                <button
                  key={m.machineId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="fedPopItem"
                  onClick={() => {
                    close();
                    app?.mob?.(false);
                    fed.selectMachine(m.isSelf ? null : m.machineId);
                  }}
                >
                  <Laptop aria-hidden="true" />
                  <span className="grow fedPopMeta">
                    <span className="line wrap fedPopTitle">
                      <b className="cut">{m.label}</b>
                      {m.isSelf && <span className="fedBadge muted">本机</span>}
                      <span className="fedBadge muted">{platformLabel(m.platform)}</span>
                    </span>
                    <span className="line wrap fedPopSub">
                      <span className={`fedBadge ${status.tone}`}>{status.text}</span>
                      {channels.map((ch) => (
                        <span key={ch} className="fedBadge accent">
                          {ch}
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
            <ArrowRightLeft aria-hidden="true" />
            <span>管理多机、传文件与同步配置…</span>
          </button>
        </div>
      )}
    </Pop>
  );
}

export function OfflineSnapshotBanner() {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;

  const [expanded, setExpanded] = useState(false);
  const [kindIdx, setKindIdx] = useState(0);
  const [chatId, setChatId] = useState('');
  const [text, setText] = useState('');
  const [projectKey, setProjectKey] = useState('');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const machine = fed?.activeMachine ?? null;
  const machineId = machine?.machineId ?? '';

  const chatOptions = useMemo(
    () =>
      (app?.chats ?? [])
        .filter((c: any) => c.status !== 'archived')
        .map((c: any) => ({
          id: c.chatId,
          label: c.title || c.chatId,
          hint: c.directory || undefined
        })),
    [app?.chats]
  );

  const projectOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<{ id: string; label: string }> = [];
    const pushDir = (dir?: string) => {
      const clean = typeof dir === 'string' ? dir.trim() : '';
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      opts.push({ id: clean, label: clean });
    };
    pushDir(app?.project);
    pushDir(app?.current?.directory);
    for (const s of app?.summaries ?? []) pushDir(s?.projectKey);
    for (const c of app?.chats ?? []) pushDir(c?.directory);
    return opts;
  }, [app?.project, app?.current?.directory, app?.summaries, app?.chats]);

  useEffect(() => {
    setExpanded(false);
    setError('');
    setChatId('');
    setText('');
    setProjectKey('');
    setTitle('');
    setSummary('');
  }, [machineId]);

  useEffect(() => {
    const preferredChat = app?.current?.chatId || chatOptions[0]?.id || '';
    if ((!chatId || (chatOptions.length > 0 && !chatOptions.some((o: any) => o.id === chatId))) && preferredChat) {
      setChatId(preferredChat);
    }
  }, [app?.current?.chatId, chatOptions, chatId]);

  useEffect(() => {
    const preferredProject = app?.project || app?.current?.directory || projectOptions[0]?.id || '';
    if ((!projectKey || (projectOptions.length > 0 && !projectOptions.some((o) => o.id === projectKey))) && preferredProject) {
      setProjectKey(preferredProject);
    }
  }, [app?.project, app?.current?.directory, projectOptions, projectKey]);

  if (!fed?.supported || !fed.isRemoteMachine || !fed.isOfflineSnapshot || !machine) {
    return null;
  }

  const queuedCount = Math.max(
    machine.queuedOutboxCount ?? 0,
    fed.outbox.filter((item) => item.status === 'queued').length
  );

  const toggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    setError('');
    if (next) {
      void fed.loadOutbox(machine.machineId).catch(() => undefined);
    }
  };

  const submitOutbox = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError('');
    setSubmitting(true);
    try {
      if (kindIdx === 0) {
        await fed.queueOutbox({
          machineId: machine.machineId,
          kind: 'chat_message',
          chatId: chatId.trim(),
          text: text.trim()
        });
        setText('');
      } else {
        await fed.queueOutbox({
          machineId: machine.machineId,
          kind: 'demand_create',
          projectKey: projectKey.trim(),
          title: title.trim(),
          summary: summary.trim() || undefined
        });
        setTitle('');
        setSummary('');
      }
    } catch (err: any) {
      setError(err?.message || '提交离线待办失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="fedOfflineBanner" role="region" aria-label="离线快照只读提示">
      <div className="fedOfflineTop line wrap">
        <CloudOff className="fedOfflineIcon" aria-hidden="true" />
        <div className="fedOfflineCopy grow">
          <span>
            <strong>「{machine.label}」当前离线</strong> · 正在浏览 {formatSnapshotTime(fed.snapshotAt)} 同步的只读看板与对话快照
          </span>
          {queuedCount > 0 && <span className="fedBadge warn fedTabular">排队待办 {queuedCount} 项</span>}
        </div>
        <div className="fedOfflineActions line wrap">
          <button
            type="button"
            className="fedBannerBtn"
            aria-expanded={expanded}
            onClick={toggleExpand}
          >
            <Send aria-hidden="true" />
            <span>预留待办指令（上线自动执行）</span>
          </button>
          <button type="button" className="fedBannerBtn" onClick={() => fed.selectMachine(null)}>
            切回本机
          </button>
        </div>
      </div>

      {expanded && (
        <form className="fedOutboxPanel" onSubmit={(e) => void submitOutbox(e)}>
          <div className="line wrap">
            <Tabs
              items={['预留对话消息', '预留新需求']}
              value={kindIdx}
              on={(idx: number) => {
                setKindIdx(idx);
                setError('');
              }}
            />
          </div>

          <Alert>{error}</Alert>

          {kindIdx === 0 ? (
            <div className="fedOutboxFields">
              {chatOptions.length > 0 ? (
                <label>
                  目标对话
                  <Pick label="目标对话" options={chatOptions} value={chatId} on={setChatId} />
                </label>
              ) : (
                <Field label="目标对话 ID" value={chatId} on={setChatId} placeholder="chat_..." />
              )}
              <Field
                label="待执行消息内容"
                multi
                rows={2}
                value={text}
                on={setText}
                placeholder="输入机器上线后要自动发送给智能体的指令…"
              />
              <div className="line wrap">
                <button
                  type="submit"
                  className="primary fedActionBtn"
                  disabled={submitting || !chatId.trim() || !text.trim()}
                >
                  <Send aria-hidden="true" />
                  {submitting ? '正在提交…' : '加入离线待办队列'}
                </button>
              </div>
            </div>
          ) : (
            <div className="fedOutboxFields">
              {projectOptions.length > 0 ? (
                <label>
                  目标项目
                  <Pick label="目标项目" options={projectOptions} value={projectKey} on={setProjectKey} />
                </label>
              ) : (
                <Field label="目标项目路径" value={projectKey} on={setProjectKey} placeholder="/srv/project" />
              )}
              <Field label="需求标题" value={title} on={setTitle} placeholder="例如：补充多机同步单测" />
              <Field
                label="需求说明（可选）"
                multi
                rows={2}
                value={summary}
                on={setSummary}
                placeholder="补充预期行为与验收范围…"
              />
              <div className="line wrap">
                <button
                  type="submit"
                  className="primary fedActionBtn"
                  disabled={submitting || !projectKey.trim() || !title.trim()}
                >
                  <Send aria-hidden="true" />
                  {submitting ? '正在提交…' : '预留需求到待办队列'}
                </button>
              </div>
            </div>
          )}

          {fed.outbox.length > 0 && (
            <ul className="fedOutboxList" aria-label="已预留离线待办">
              {fed.outbox.map((item) => (
                <li key={item.itemId} className="fedOutboxItem line wrap">
                  <span className="fedBadge muted">{item.kind === 'chat_message' ? '对话指令' : '新需求'}</span>
                  <span className="grow cut">
                    {item.payload?.text || item.payload?.title || item.itemId}
                  </span>
                  <span
                    className={`fedBadge ${
                      item.status === 'delivered' ? 'ok' : item.status === 'failed' ? 'bad' : 'warn'
                    }`}
                  >
                    {item.status === 'delivered' ? '已投递' : item.status === 'failed' ? '投递失败' : '排队中'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </form>
      )}
    </section>
  );
}

type PendingRelayPayload =
  | { readonly mode: 'upload'; readonly toMachineId: string; readonly file: File }
  | {
      readonly mode: 'workspace';
      readonly fromMachineId: string;
      readonly toMachineId: string;
      readonly sourceChatId?: string;
      readonly sourcePath: string;
    };

type PendingRelayConfirm = PendingRelayPayload & { readonly detail: RelayConfirmationDetail };

export function MachineFederationModal({
  close: closeProp,
  initialTab = 0
}: {
  readonly close?: () => void;
  readonly initialTab?: number;
} = {}) {
  const app = useApp();
  const fed: FederationController | undefined = app?.federation;
  const close = closeProp ?? app?.close ?? (() => undefined);

  const [tab, setTab] = useState(initialTab);
  const [error, setError] = useState('');

  // Tab 0 state: machines, enrollment, uplink
  const [confirmRemoveId, setConfirmRemoveId] = useState('');
  const [removingId, setRemovingId] = useState('');
  const [labelHint, setLabelHint] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [enrollment, setEnrollment] = useState<FederationEnrollment | null>(null);
  const [hubUrl, setHubUrl] = useState(() => fed?.status?.uplink?.hubUrl || '');
  const [enrollToken, setEnrollToken] = useState('');
  const [machineLabel, setMachineLabel] = useState(() => fed?.selfMachine?.label || '');
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [editingDisplayId, setEditingDisplayId] = useState('');
  const [displayLabel, setDisplayLabel] = useState('');
  const [displayAlias, setDisplayAlias] = useState('');
  const [savingDisplay, setSavingDisplay] = useState(false);
  const [localOnlyIds, setLocalOnlyIds] = useState<Record<string, boolean>>({});

  // Tab 1 state: transfers
  const [transferMode, setTransferMode] = useState(0);
  const [uploadTargetId, setUploadTargetId] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [wsFromId, setWsFromId] = useState('');
  const [wsToId, setWsToId] = useState('');
  const [wsPath, setWsPath] = useState('');
  const [wsChatId, setWsChatId] = useState('');
  const [transferring, setTransferring] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingRelayConfirm | null>(null);

  // Tab 2 state: catalog sync
  const [syncFromId, setSyncFromId] = useState('');
  const [syncToId, setSyncToId] = useState('');
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [selectedRoles, setSelectedRoles] = useState<string[]>([]);
  const [catalogSkills, setCatalogSkills] = useState<any[]>([]);
  const [catalogRoles, setCatalogRoles] = useState<any[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncSummary, setSyncSummary] = useState('');
  const initializedSyncFromRef = useRef<string | null>(null);

  // Tab 3 state: traffic limits
  const [softMb, setSoftMb] = useState('20');
  const [hardGb, setHardGb] = useState('18');
  const [savingLimits, setSavingLimits] = useState(false);

  const machines = fed?.machines ?? [];
  const selfId = fed?.selfMachine?.machineId || machines.find((m) => m.isSelf)?.machineId || '';
  const loadedScopeId = fed?.activeMachineId || selfId;

  useEffect(() => {
    if (!machines.length) return;
    const otherOnline = machines.find((m) => !m.isSelf && m.online)?.machineId;
    const anyOther = machines.find((m) => !m.isSelf)?.machineId;
    const defaultFrom = fed?.activeMachineId || selfId || machines[0].machineId;
    const otherDistinct = machines.find((m) => m.machineId !== defaultFrom)?.machineId;
    const defaultTo =
      (otherOnline && otherOnline !== defaultFrom ? otherOnline : otherDistinct) || defaultFrom;

    if (!uploadTargetId || !machines.some((m) => m.machineId === uploadTargetId)) {
      setUploadTargetId(defaultTo);
    }
    if (!wsFromId || !machines.some((m) => m.machineId === wsFromId)) {
      setWsFromId(defaultFrom);
    }
    if (!wsToId || !machines.some((m) => m.machineId === wsToId)) {
      setWsToId(defaultTo);
    }
    if (!syncFromId || !machines.some((m) => m.machineId === syncFromId)) {
      setSyncFromId(defaultFrom);
    }
    if (!syncToId || !machines.some((m) => m.machineId === syncToId)) {
      setSyncToId(defaultTo);
    }
  }, [machines, selfId, fed?.activeMachineId, uploadTargetId, wsFromId, wsToId, syncFromId, syncToId]);

  useEffect(() => {
    const traffic = fed?.status?.traffic;
    if (!traffic) return;
    setSoftMb(String(Math.max(1, Math.round(traffic.softSingleLimitBytes / (1024 * 1024)))));
    setHardGb(String(Number((traffic.hardMonthlyLimitBytes / (1024 * 1024 * 1024)).toFixed(2))));
  }, [fed?.status?.traffic?.softSingleLimitBytes, fed?.status?.traffic?.hardMonthlyLimitBytes]);

  useEffect(() => {
    if (tab === 1 && fed?.supported) {
      void fed.loadTransfers().catch(() => undefined);
    }
  }, [tab, fed?.supported, fed?.loadTransfers]);

  useEffect(() => {
    let live = true;
    const applyCatalog = (nextSkills: any[], nextRoles: any[], resetSelection: boolean) => {
      setCatalogSkills(nextSkills);
      setCatalogRoles(nextRoles);
      const validSkillIds = new Set(nextSkills.map((s: any) => s.resourceId));
      const validRoleIds = new Set(nextRoles.map((r: any) => r.roleId));
      if (resetSelection) {
        setSelectedSkills(nextSkills.map((s: any) => s.resourceId));
        setSelectedRoles(nextRoles.map((r: any) => r.roleId));
      } else {
        setSelectedSkills((prev) => prev.filter((id) => validSkillIds.has(id)));
        setSelectedRoles((prev) => prev.filter((id) => validRoleIds.has(id)));
      }
    };
    const loadCatalog = async () => {
      if (!syncFromId) return;
      const isNewSource = initializedSyncFromRef.current !== syncFromId;
      if (syncFromId === loadedScopeId) {
        const localSkills = (app?.res ?? []).filter((x: any) => x.kind === 'skill' && !x.archived);
        const localRoles = (app?.roles ?? []).filter((x: any) => !x.archived);
        initializedSyncFromRef.current = syncFromId;
        applyCatalog(localSkills, localRoles, isNewSource);
        return;
      }
      const prefix = syncFromId === selfId ? '/api/' : `/api/m/${encodeURIComponent(syncFromId)}/`;
      try {
        const [skillsRes, rolesRes] = await Promise.all([
          fetch(prefix + 'skills?includeArchived=true', {
            credentials: 'same-origin',
            headers: { 'X-Sidera-Client': 'ui' }
          }),
          fetch(prefix + 'roles?includeArchived=true', { credentials: 'same-origin' })
        ]);
        if (!skillsRes.ok || !rolesRes.ok) {
          throw new Error('无法读取源机器的技能与智能体目录');
        }
        const [skillsJson, rolesJson] = await Promise.all([skillsRes.json(), rolesRes.json()]);
        if (!live) return;
        const nextSkills = (Array.isArray(skillsJson?.data) ? skillsJson.data : []).filter(
          (x: any) => x.kind === 'skill' && !x.archived
        );
        const nextRoles = (Array.isArray(rolesJson?.data) ? rolesJson.data : []).filter((x: any) => !x.archived);
        initializedSyncFromRef.current = syncFromId;
        applyCatalog(nextSkills, nextRoles, isNewSource);
      } catch (err: any) {
        if (!live) return;
        initializedSyncFromRef.current = null;
        setCatalogSkills([]);
        setCatalogRoles([]);
        setSelectedSkills([]);
        setSelectedRoles([]);
        setError(err?.message || '无法读取源机器的技能与智能体目录');
      }
    };
    if (tab === 2 && fed?.supported) {
      void loadCatalog();
    }
    return () => {
      live = false;
    };
  }, [tab, fed?.supported, syncFromId, loadedScopeId, selfId, app?.res, app?.roles]);

  const machineOptions = useMemo(
    () =>
      machines.map((m) => ({
        id: m.machineId,
        label: `${m.label}${m.isSelf ? '（本机）' : ''}`,
        hint: `${platformLabel(m.platform)} · ${m.online ? '在线' : '离线'}`
      })),
    [machines]
  );

  const hubOrigin = typeof location !== 'undefined' ? location.origin : 'http://127.0.0.1:4519';

  const handleGenerateEnrollment = async () => {
    if (!fed || enrolling) return;
    setEnrolling(true);
    setError('');
    try {
      const created = await fed.createEnrollment({
        labelHint: labelHint.trim() || undefined,
        ttlSeconds: 600
      });
      setEnrollment(created);
      notice('已生成 10 分钟一次性机器接入码');
    } catch (err: any) {
      setError(err?.message || '生成机器接入码失败');
    } finally {
      setEnrolling(false);
    }
  };

  const handleConnectUplink = async (e: FormEvent) => {
    e.preventDefault();
    if (!fed || connecting) return;
    setConnecting(true);
    setError('');
    try {
      await fed.connectUplink({
        hubUrl: hubUrl.trim(),
        enrollmentToken: enrollToken.trim(),
        machineLabel: machineLabel.trim() || undefined
      });
      setEnrollToken('');
    } catch (err: any) {
      setError(err?.message || '连接多机枢纽失败');
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnectUplink = async () => {
    if (!fed || disconnecting) return;
    setDisconnecting(true);
    setError('');
    try {
      await fed.disconnectUplink();
    } catch (err: any) {
      setError(err?.message || '断开枢纽连接失败');
    } finally {
      setDisconnecting(false);
    }
  };

  const startEditDisplay = (machine: FederationMachine) => {
    const info = fed?.displayMap?.get(machine.machineId);
    setEditingDisplayId(machine.machineId);
    setDisplayLabel(info?.fullLabel || machine.label || info?.rawLabel || '');
    setDisplayAlias(info?.alias ?? machine.alias ?? '');
    setError('');
  };

  const saveDisplay = async (machine: FederationMachine) => {
    if (!fed || savingDisplay) return;
    const label = displayLabel.trim();
    const alias = displayAlias.trim();
    if (!label) {
      setError('显示名称不能为空');
      return;
    }
    setSavingDisplay(true);
    setError('');
    try {
      const outcome = await fed.updateMachineDisplay(machine.machineId, {
        label,
        alias: alias ? alias : null
      });
      setLocalOnlyIds((prev) => {
        const next = { ...prev };
        if (outcome.persisted === 'local_browser') next[machine.machineId] = true;
        else delete next[machine.machineId];
        return next;
      });
      setEditingDisplayId('');
    } catch (err: any) {
      setError(err?.message || '保存机器显示名称失败');
    } finally {
      setSavingDisplay(false);
    }
  };

  const clearLocalDisplay = async (machine: FederationMachine) => {
    if (!fed) return;
    setError('');
    try {
      await fed.clearMachineDisplayPref(machine.machineId);
      setLocalOnlyIds((prev) => {
        const next = { ...prev };
        delete next[machine.machineId];
        return next;
      });
      setEditingDisplayId('');
    } catch (err: any) {
      setError(err?.message || '清除本地显示覆盖失败');
    }
  };

  const resetServerDisplay = async (machine: FederationMachine) => {
    if (!fed) return;
    setError('');
    try {
      await fed.resetMachineDisplayName(machine.machineId);
      setLocalOnlyIds((prev) => {
        const next = { ...prev };
        delete next[machine.machineId];
        return next;
      });
      setEditingDisplayId('');
    } catch (err: any) {
      setError(err?.message || '恢复默认显示名称失败');
    }
  };

  const handleRemoveMachine = async (targetId: string) => {
    if (!fed || removingId) return;
    setRemovingId(targetId);
    setError('');
    try {
      await fed.removeMachine(targetId);
      setConfirmRemoveId('');
    } catch (err: any) {
      setError(err?.message || '移除机器失败');
    } finally {
      setRemovingId('');
    }
  };

  const handleTransferOutcome = (outcome: TransferOutcome, pending: PendingRelayPayload) => {
    if (outcome.kind === 'confirm_relay') {
      setPendingConfirm({ ...pending, detail: outcome.detail });
      return;
    }
    setPendingConfirm(null);
    const route = routeDisplay(outcome.transfer.routeUsed);
    notice(`传输完成：${outcome.transfer.fileName}（${route.label}）`);
    if (pending.mode === 'upload') {
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } else setWsPath('');
  };

  const submitUpload = async (confirmRelay = false) => {
    if (!fed || !selectedFile || !uploadTargetId || transferring) return;
    setTransferring(true);
    setError('');
    try {
      const outcome = await fed.uploadFileToMachine({
        toMachineId: uploadTargetId,
        file: selectedFile,
        confirmRelay
      });
      handleTransferOutcome(outcome, { mode: 'upload', toMachineId: uploadTargetId, file: selectedFile });
    } catch (err: any) {
      setError(err?.message || '文件上传传输失败');
    } finally {
      setTransferring(false);
    }
  };

  const submitWorkspaceTransfer = async (confirmRelay = false) => {
    if (!fed || !wsFromId || !wsToId || !wsPath.trim() || transferring) return;
    setTransferring(true);
    setError('');
    try {
      const payload = {
        fromMachineId: wsFromId,
        toMachineId: wsToId,
        sourceChatId: wsChatId.trim() || undefined,
        sourcePath: wsPath.trim(),
        confirmRelay
      };
      const outcome = await fed.sendWorkspaceFile(payload);
      handleTransferOutcome(outcome, { mode: 'workspace', ...payload });
    } catch (err: any) {
      setError(err?.message || '跨机传输工作区文件失败');
    } finally {
      setTransferring(false);
    }
  };

  const confirmPendingRelay = async () => {
    if (!fed || !pendingConfirm || transferring) return;
    setTransferring(true);
    setError('');
    try {
      if (pendingConfirm.mode === 'upload') {
        const outcome = await fed.uploadFileToMachine({
          toMachineId: pendingConfirm.toMachineId,
          file: pendingConfirm.file,
          confirmRelay: true
        });
        handleTransferOutcome(outcome, {
          mode: 'upload',
          toMachineId: pendingConfirm.toMachineId,
          file: pendingConfirm.file
        });
      } else {
        const outcome = await fed.sendWorkspaceFile({
          fromMachineId: pendingConfirm.fromMachineId,
          toMachineId: pendingConfirm.toMachineId,
          sourceChatId: pendingConfirm.sourceChatId,
          sourcePath: pendingConfirm.sourcePath,
          confirmRelay: true
        });
        handleTransferOutcome(outcome, {
          mode: 'workspace',
          fromMachineId: pendingConfirm.fromMachineId,
          toMachineId: pendingConfirm.toMachineId,
          sourceChatId: pendingConfirm.sourceChatId,
          sourcePath: pendingConfirm.sourcePath
        });
      }
    } catch (err: any) {
      setError(err?.message || '确认中转发送失败');
    } finally {
      setTransferring(false);
    }
  };

  const onDropFile = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      setSelectedFile(file);
      setPendingConfirm(null);
    }
  };

  const handleCatalogSync = async () => {
    if (!fed || !syncFromId || !syncToId || syncing) return;
    setSyncing(true);
    setError('');
    setSyncSummary('');
    try {
      const res = await fed.syncCatalog({
        fromMachineId: syncFromId,
        toMachineId: syncToId,
        skillIds: selectedSkills,
        roleIds: selectedRoles
      });
      setSyncSummary(`同步成功：已推送 ${res.syncedSkills} 个技能、${res.syncedRoles} 个智能体角色`);
    } catch (err: any) {
      setError(err?.message || 'Catalog 跨机同步失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleSaveTrafficLimits = async (e: FormEvent) => {
    e.preventDefault();
    if (!fed || savingLimits) return;
    const softNum = Number(softMb);
    const hardNum = Number(hardGb);
    if (!Number.isFinite(softNum) || softNum <= 0 || !Number.isFinite(hardNum) || hardNum <= 0) {
      setError('请输入大于 0 的有效流量阈值');
      return;
    }
    setSavingLimits(true);
    setError('');
    try {
      await fed.updateTrafficLimits({
        softSingleLimitBytes: Math.round(softNum * 1024 * 1024),
        hardMonthlyLimitBytes: Math.round(hardNum * 1024 * 1024 * 1024)
      });
    } catch (err: any) {
      setError(err?.message || '保存流量保护线失败');
    } finally {
      setSavingLimits(false);
    }
  };

  const traffic = fed?.status?.traffic;
  const ratio = traffic && traffic.hardMonthlyLimitBytes > 0
    ? Math.min(1, traffic.relayTotalBytes / traffic.hardMonthlyLimitBytes)
    : 0;
  const ratioPct = Math.round(ratio * 100);
  const meterTone = ratio >= 0.95 ? 'bad' : ratio >= 0.75 ? 'warn' : 'ok';

  return (
    <Modal
      title="多机互联与跨机传输"
      sub="统一管理多台机器、P2P 零流量传文件、智能体同步与 20GB 枢纽流量护栏"
      close={close}
      wide
    >
      <div className="fedModal form">
        {!fed?.supported ? (
          <section className="fedCard">
            <p>
              当前连接的后端尚未启用多机联邦接口（<code>/api/federation/status</code> 返回 404），工作台正以单机模式正常运行。
            </p>
            <small>升级并启动支持多机联邦的服务端后，即可接入其他工作节点与多机枢纽。</small>
          </section>
        ) : (
          <>
            <Tabs
              bar
              items={['机器列表与接入', '跨机传文件', '同步智能体与技能', '枢纽流量与保护']}
              value={tab}
              on={(idx: number) => {
                setTab(idx);
                setError('');
              }}
            />

            <Alert>{error}</Alert>

            {tab === 0 && (
              <div className="fedTabBody">
                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <Server aria-hidden="true" />
                    <b className="grow">已注册机器（{machines.length}）</b>
                    <Icon i={RefreshCw} label="刷新机器状态" doIt={() => void fed.reloadStatus()} />
                  </div>

                  {machines.length === 0 ? (
                    <Empty>暂未检测到机器记录</Empty>
                  ) : (
                    <ul className="fedMachineList">
                      {machines.map((m) => {
                        const status = machineStatusInfo(m);
                        const channels = machineChannelSummary(m);
                        const isSelected = (!fed.activeMachineId && m.isSelf) || fed.activeMachineId === m.machineId;
                        const info = fed.displayMap?.get(m.machineId);
                        const showLabel = info?.fullLabel || m.label;
                        const localOnly = Boolean(info?.isLocalOverride || localOnlyIds[m.machineId]);
                        const serverCustom = Boolean(info && m.hostname && (info.rawLabel !== m.hostname || info.alias));
                        const aliasValue = displayAlias.trim();
                        const previewLabel =
                          abbreviateMachineLabel(aliasValue || displayLabel.trim(), 8, Boolean(aliasValue)) || '—';
                        const editing = editingDisplayId === m.machineId;
                        return (
                          <li key={m.machineId} className={`fedMachineRow ${isSelected ? 'active' : ''}${editing ? ' editing' : ''}`}>
                            <div className="fedMachineMain grow">
                              {editing ? (
                                <div className="fedDisplayEditBox" role="group" aria-label={`编辑机器显示名称：${showLabel}`}>
                                  <div className="line wrap">
                                    <b className="grow">编辑显示名称</b>
                                    <span className="fedMachineShortBadge" title="窄标签预览">
                                      <span className="fedShortText">{previewLabel}</span>
                                    </span>
                                  </div>
                                  <Field
                                    label="显示名称"
                                    value={displayLabel}
                                    on={setDisplayLabel}
                                    placeholder="例如：研发工作站"
                                  />
                                  <Field
                                    label="短别名（可选）"
                                    value={displayAlias}
                                    on={setDisplayAlias}
                                    placeholder="留空则自动裁剪显示名称"
                                  />
                                  <small className="fedDisplayHint">仅修改工作台显示名称与短别名，不改系统主机名、SSH 地址，也不会重连。</small>
                                  <div className="line wrap fedDisplayEditActions">
                                    <button
                                      type="button"
                                      className="primary fedActionBtn"
                                      disabled={savingDisplay || !displayLabel.trim()}
                                      onClick={() => void saveDisplay(m)}
                                    >
                                      {savingDisplay ? '保存中…' : '保存显示名称'}
                                    </button>
                                    <button type="button" className="border" onClick={() => setEditingDisplayId('')}>
                                      取消
                                    </button>
                                    {localOnly && (
                                      <button type="button" className="border" onClick={() => void clearLocalDisplay(m)}>
                                        清除本地覆盖
                                      </button>
                                    )}
                                    {serverCustom && (
                                      <button type="button" className="border" onClick={() => void resetServerDisplay(m)}>
                                        恢复默认名称
                                      </button>
                                    )}
                                  </div>
                                  {localOnly && <small className="fedLocalOnlyHint">仅当前浏览器生效（后端未启用全局显示名称）</small>}
                                </div>
                              ) : (
                                <div className="line wrap">
                                  <b>{showLabel}</b>
                                  {info && <MachineShortBadge info={info} />}
                                  {m.isSelf && <span className="fedBadge muted">本机</span>}
                                  <span className="fedBadge muted">{platformLabel(m.platform)}</span>
                                  <span className={`fedBadge ${status.tone}`}>{status.text}</span>
                                  {isSelected && <span className="fedBadge accent">当前查看</span>}
                                  {localOnly && <span className="fedBadge warn">仅当前浏览器</span>}
                                </div>
                              )}
                              <small className="fedMachineMeta">
                                {m.hostname} · 最近活跃 {formatRelativeTime(m.lastSeenAt)}
                                {m.hasSnapshot ? ` · 快照 ${formatSnapshotTime(m.snapshotUpdatedAt)}` : ''}
                                {m.queuedOutboxCount ? ` · 待办 ${m.queuedOutboxCount} 项` : ''}
                              </small>
                              {channels.length > 0 && (
                                <div className="line wrap fedChannelRow">
                                  {channels.map((ch) => (
                                    <span key={ch} className="fedBadge ok">
                                      {ch}
                                    </span>
                                  ))}
                                </div>
                              )}
                              {confirmRemoveId === m.machineId && (
                                <div className="fedConfirmInline line wrap" role="region" aria-label={`确认移除 ${m.label}`}>
                                  <span className="grow">确认从枢纽移除「{m.label}」并断开其反向隧道？</span>
                                  <button
                                    type="button"
                                    className="fedDangerBtn"
                                    disabled={removingId === m.machineId}
                                    onClick={() => void handleRemoveMachine(m.machineId)}
                                  >
                                    {removingId === m.machineId ? '移除中…' : '确认移除'}
                                  </button>
                                  <button type="button" className="border" onClick={() => setConfirmRemoveId('')}>
                                    取消
                                  </button>
                                </div>
                              )}
                            </div>
                            <div className="fedMachineActions line wrap">
                              {!editing && (
                                <button
                                  type="button"
                                  className="border fedMachineEditBtn"
                                  onClick={() => startEditDisplay(m)}
                                >
                                  编辑名称
                                </button>
                              )}
                              <button
                                type="button"
                                className={isSelected ? 'border' : 'primary'}
                                disabled={isSelected && m.isSelf}
                                onClick={() => {
                                  if (isSelected && !m.isSelf) fed.selectMachine(null);
                                  else fed.selectMachine(m.isSelf ? null : m.machineId);
                                }}
                              >
                                {isSelected ? (m.isSelf ? '当前本机' : '切回本机') : '切换到此机器'}
                              </button>
                              {!m.isSelf && (
                                <button
                                  type="button"
                                  className="fedDangerBtn"
                                  onClick={() => setConfirmRemoveId(confirmRemoveId === m.machineId ? '' : m.machineId)}
                                >
                                  <Trash2 aria-hidden="true" />
                                  移除机器
                                </button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <KeyRound aria-hidden="true" />
                    <b className="grow">作为中心枢纽 · 生成新机器接入码</b>
                  </div>
                  <div className="fedFormGrid">
                    <Field
                      label="新机器备注名（可选）"
                      value={labelHint}
                      on={setLabelHint}
                      placeholder="例如：研发工作站"
                    />
                    <div className="line wrap">
                      <button
                        type="button"
                        className="primary fedActionBtn"
                        disabled={enrolling}
                        onClick={() => void handleGenerateEnrollment()}
                      >
                        <KeyRound aria-hidden="true" />
                        {enrolling ? '生成中…' : '生成新机器接入码'}
                      </button>
                    </div>
                  </div>
                  {enrollment && (
                    <div className="fedEnrollBox">
                      <div className="line wrap">
                        <small>一次性接入 Token（{enrollment.ttlSeconds} 秒内有效）</small>
                        <code className="grow">{enrollment.enrollmentToken}</code>
                        <Clip text={enrollment.enrollmentToken} />
                      </div>
                      <div className="line wrap">
                        <small>命令行一键挂载</small>
                        <code className="grow fedCmdCode">
                          {`sidera serve --hub-url ${hubOrigin} --enroll-token ${enrollment.enrollmentToken}`}
                        </code>
                        <Clip text={`sidera serve --hub-url ${hubOrigin} --enroll-token ${enrollment.enrollmentToken}`} />
                      </div>
                    </div>
                  )}
                </section>

                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <Link2 aria-hidden="true" />
                    <b className="grow">作为工作节点 · 接入中心枢纽</b>
                    {fed.status?.uplink?.configured && (
                      <span className={`fedBadge ${fed.status.uplink.connected ? 'ok' : 'warn'}`}>
                        {fed.status.uplink.connected ? '反向隧道在线' : '重连中'}
                      </span>
                    )}
                  </div>

                  {fed.status?.uplink?.configured && (
                    <div className="fedUplinkBox line wrap">
                      <div className="grow">
                        <b>
                          已挂载至 {fed.status.uplink.hubMachineLabel || fed.status.uplink.hubUrl}
                        </b>
                        <small>
                          {fed.status.uplink.hubUrl}
                          {fed.status.uplink.lastConnectedAt
                            ? ` · 最近连接 ${formatRelativeTime(fed.status.uplink.lastConnectedAt)}`
                            : ''}
                          {fed.status.uplink.lastError ? ` · 错误：${fed.status.uplink.lastError}` : ''}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="fedDangerBtn"
                        disabled={disconnecting}
                        onClick={() => void handleDisconnectUplink()}
                      >
                        <Unlink aria-hidden="true" />
                        {disconnecting ? '断开中…' : '断开枢纽'}
                      </button>
                    </div>
                  )}

                  <form className="fedFormGrid" onSubmit={(e) => void handleConnectUplink(e)}>
                    <Field
                      label="枢纽服务地址"
                      value={hubUrl}
                      on={setHubUrl}
                      placeholder="http://121.196.238.72:4519"
                    />
                    <Field
                      label="一次性接入 Token"
                      value={enrollToken}
                      on={setEnrollToken}
                      placeholder="enr_..."
                    />
                    <Field
                      label="本机显示名称（可选）"
                      value={machineLabel}
                      on={setMachineLabel}
                      placeholder="例如：研发工作站"
                    />
                    <div className="line wrap">
                      <button
                        type="submit"
                        className="primary fedActionBtn"
                        disabled={connecting || !hubUrl.trim() || !enrollToken.trim()}
                      >
                        <Link2 aria-hidden="true" />
                        {connecting ? '正在挂载…' : '连接并挂载到枢纽'}
                      </button>
                    </div>
                  </form>
                </section>
              </div>
            )}

            {tab === 1 && (
              <div className="fedTabBody">
                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <Upload aria-hidden="true" />
                    <b className="grow">智能双通道跨机传文件（P2P 优先 · 0 服务器流量）</b>
                  </div>

                  <Tabs
                    items={['从本设备上传文件', '机器间工作区直传']}
                    value={transferMode}
                    on={(idx: number) => {
                      setTransferMode(idx);
                      setPendingConfirm(null);
                      setError('');
                    }}
                  />

                  {transferMode === 0 ? (
                    <div className="fedFormGrid">
                      <label>
                        目标在线机器
                        <Pick label="目标在线机器" options={machineOptions} value={uploadTargetId} on={setUploadTargetId} />
                      </label>

                      <div
                        className={`fedDropzone ${dragActive ? 'drag' : ''}`}
                        onDragOver={(e) => {
                          e.preventDefault();
                          setDragActive(true);
                        }}
                        onDragLeave={() => setDragActive(false)}
                        onDrop={onDropFile}
                      >
                        <input
                          ref={fileInputRef}
                          type="file"
                          aria-label="选择要上传的文件"
                          className="fedFileInput"
                          onChange={(e) => {
                            const f = e.target.files?.[0] ?? null;
                            setSelectedFile(f);
                            setPendingConfirm(null);
                          }}
                        />
                        <FolderInput aria-hidden="true" />
                        {selectedFile ? (
                          <div className="fedDropInfo">
                            <b>{selectedFile.name}</b>
                            <small className="fedTabular">{formatBytes(selectedFile.size)}</small>
                          </div>
                        ) : (
                          <div className="fedDropInfo">
                            <b>拖拽文件到此处，或点击下方选择文件</b>
                            <small>若未建立 P2P 直连且超过单次提醒阈值，将先弹出公网流量确认提示</small>
                          </div>
                        )}
                        <button
                          type="button"
                          className="border"
                          onClick={() => fileInputRef.current?.click()}
                        >
                          选择本地文件
                        </button>
                      </div>

                      <div className="line wrap">
                        <button
                          type="button"
                          className="primary fedActionBtn"
                          disabled={transferring || !selectedFile || !uploadTargetId}
                          onClick={() => void submitUpload(false)}
                        >
                          <Upload aria-hidden="true" />
                          {transferring ? '正在发送…' : '发送到目标机器'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="fedFormGrid">
                      <div className="twocol">
                        <label>
                          源机器
                          <Pick label="源机器" options={machineOptions} value={wsFromId} on={setWsFromId} />
                        </label>
                        <label>
                          目标机器
                          <Pick label="目标机器" options={machineOptions} value={wsToId} on={setWsToId} />
                        </label>
                      </div>
                      <Field
                        label="工作区文件路径"
                        value={wsPath}
                        on={setWsPath}
                        placeholder="例如：dist/artifacts.tar.gz 或 README.md"
                      />
                      <Field
                        label="来源对话 ID（可选）"
                        value={wsChatId}
                        on={setWsChatId}
                        placeholder="若填相对路径可指定来源对话 ID"
                      />
                      <div className="line wrap">
                        <button
                          type="button"
                          className="primary fedActionBtn"
                          disabled={transferring || !wsFromId || !wsToId || !wsPath.trim()}
                          onClick={() => void submitWorkspaceTransfer(false)}
                        >
                          <ArrowRightLeft aria-hidden="true" />
                          {transferring ? '正在传输…' : '发起跨机直传'}
                        </button>
                      </div>
                    </div>
                  )}

                  {pendingConfirm && (
                    <div className="fedRelayConfirm" role="alertdialog" aria-label="枢纽中转流量确认">
                      <div className="line wrap">
                        <ShieldAlert aria-hidden="true" />
                        <b className="grow">未检测到 Tailscale / 局域网 P2P 直连，需要确认枢纽中转</b>
                      </div>
                      <p className="fedTabular">
                        经枢纽服务器中转将消耗约{' '}
                        <strong>{formatBytes(pendingConfirm.detail.sizeBytes)}</strong> 公网流量
                        {pendingConfirm.detail.hardMonthlyLimitBytes
                          ? `（本月已用 ${formatBytes(
                              pendingConfirm.detail.relayTotalBytes ?? traffic?.relayTotalBytes ?? 0
                            )} / ${formatBytes(pendingConfirm.detail.hardMonthlyLimitBytes)}）`
                          : ''}
                        。建议开启 Tailscale 走 0 流量直传，或确认继续走中转。
                      </p>
                      <div className="line wrap">
                        <button
                          type="button"
                          className="primary fedActionBtn"
                          disabled={transferring}
                          onClick={() => void confirmPendingRelay()}
                        >
                          确认走枢纽中转发送
                        </button>
                        <button type="button" className="border" onClick={() => setPendingConfirm(null)}>
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <ArrowRightLeft aria-hidden="true" />
                    <b className="grow">最近传输记录（{fed.transfers.length}）</b>
                    <Icon i={RefreshCw} label="刷新传输记录" doIt={() => void fed.loadTransfers()} />
                  </div>
                  {fed.transfers.length === 0 ? (
                    <Empty>暂无跨机文件传输记录</Empty>
                  ) : (
                    <ul className="fedTransferList">
                      {fed.transfers.map((item) => {
                        const route = routeDisplay(item.routeUsed);
                        return (
                          <li key={item.transferId} className="fedTransferRow">
                            <div className="line wrap">
                              <b className="grow cut">{item.fileName}</b>
                              <small className="fedTabular">{formatBytes(item.sizeBytes)}</small>
                              <span className={`fedBadge ${route.isP2P ? 'ok' : 'warn'}`}>{route.label}</span>
                            </div>
                            <small>
                              {item.fromMachineLabel} → {item.toMachineLabel} · {formatRelativeTime(item.createdAt)}
                            </small>
                            {item.savedPath && (
                              <div className="line wrap fedSavedPath">
                                <code className="grow cut">{item.savedPath}</code>
                                <Clip text={item.savedPath} />
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              </div>
            )}

            {tab === 2 && (
              <div className="fedTabBody">
                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <ArrowRightLeft aria-hidden="true" />
                    <b className="grow">Catalog 跨机同步（技能包与可移植智能体）</b>
                  </div>
                  <div className="twocol">
                    <label>
                      源机器
                      <Pick label="同步源机器" options={machineOptions} value={syncFromId} on={setSyncFromId} />
                    </label>
                    <label>
                      目标机器
                      <Pick label="同步目标机器" options={machineOptions} value={syncToId} on={setSyncToId} />
                    </label>
                  </div>
                  <small>仅同步可移植技能包与角色提示词/技能绑定，不复制宿主机私有绝对路径与凭据密钥。</small>

                  <div className="fedSyncSection">
                    <div className="line wrap">
                      <b className="grow">技能包（{selectedSkills.length} / {catalogSkills.length}）</b>
                      <button
                        type="button"
                        className="border"
                        onClick={() =>
                          setSelectedSkills(
                            selectedSkills.length === catalogSkills.length
                              ? []
                              : catalogSkills.map((s: any) => s.resourceId)
                          )
                        }
                      >
                        {selectedSkills.length === catalogSkills.length ? '清空技能' : '全选技能'}
                      </button>
                    </div>
                    {catalogSkills.length === 0 ? (
                      <small>源机器暂无可同步技能</small>
                    ) : (
                      <div className="choiceList">
                        {catalogSkills.map((s: any) => {
                          const checked = selectedSkills.includes(s.resourceId);
                          return (
                            <label key={s.resourceId} className="choiceRow">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setSelectedSkills(
                                    e.target.checked
                                      ? [...selectedSkills, s.resourceId]
                                      : selectedSkills.filter((id) => id !== s.resourceId)
                                  )
                                }
                              />
                              <span className="grow">
                                <b>{s.name}</b>
                                {s.description && <small className="cut">{s.description}</small>}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="fedSyncSection">
                    <div className="line wrap">
                      <b className="grow">智能体角色（{selectedRoles.length} / {catalogRoles.length}）</b>
                      <button
                        type="button"
                        className="border"
                        onClick={() =>
                          setSelectedRoles(
                            selectedRoles.length === catalogRoles.length
                              ? []
                              : catalogRoles.map((r: any) => r.roleId)
                          )
                        }
                      >
                        {selectedRoles.length === catalogRoles.length ? '清空角色' : '全选角色'}
                      </button>
                    </div>
                    {catalogRoles.length === 0 ? (
                      <small>源机器暂无可同步智能体</small>
                    ) : (
                      <div className="choiceList">
                        {catalogRoles.map((r: any) => {
                          const checked = selectedRoles.includes(r.roleId);
                          return (
                            <label key={r.roleId} className="choiceRow">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setSelectedRoles(
                                    e.target.checked
                                      ? [...selectedRoles, r.roleId]
                                      : selectedRoles.filter((id) => id !== r.roleId)
                                  )
                                }
                              />
                              <span className="grow">
                                <b>{r.name}</b>
                                {r.description && <small className="cut">{r.description}</small>}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {syncSummary && (
                    <div className="fedHint ok" role="status">
                      {syncSummary}
                    </div>
                  )}

                  <div className="line wrap">
                    <button
                      type="button"
                      className="primary fedActionBtn"
                      disabled={
                        syncing ||
                        !syncFromId ||
                        !syncToId ||
                        syncFromId === syncToId ||
                        (selectedSkills.length === 0 && selectedRoles.length === 0)
                      }
                      onClick={() => void handleCatalogSync()}
                    >
                      <ArrowRightLeft aria-hidden="true" />
                      {syncing ? '正在同步…' : '同步所选配置到目标机器'}
                    </button>
                  </div>
                </section>
              </div>
            )}

            {tab === 3 && traffic && (
              <div className="fedTabBody">
                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <Gauge aria-hidden="true" />
                    <b className="grow">本月枢纽流量与 20GB 保护线（{traffic.monthKey}）</b>
                    <span className={`fedBadge ${meterTone} fedTabular`}>{ratioPct}%</span>
                  </div>

                  <div className="fedMeterWrap">
                    <div
                      className="fedMeterTrack"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={traffic.hardMonthlyLimitBytes}
                      aria-valuenow={traffic.relayTotalBytes}
                      aria-label="本月枢纽公网中转流量配额"
                    >
                      <div className={`fedMeterFill ${meterTone}`} style={{ width: `${ratioPct}%` }} />
                    </div>
                    <div className="line wrap fedTabular">
                      <small className="grow">
                        已用枢纽中转：{formatBytes(traffic.relayTotalBytes)} / 熔断线 {formatBytes(traffic.hardMonthlyLimitBytes)}
                      </small>
                      <small>月度公网中转总额度参考：20.00 GB</small>
                    </div>
                  </div>

                  <div className="fedTrafficGrid">
                    <div className="fedStatCard">
                      <small>日常控制面（API / SSE）</small>
                      <strong className="fedTabular">{formatBytes(traffic.relayApiBytes)}</strong>
                    </div>
                    <div className="fedStatCard">
                      <small>枢纽文件中转消耗</small>
                      <strong className="fedTabular">{formatBytes(traffic.relayTransferBytes)}</strong>
                    </div>
                    <div className="fedStatCard ok">
                      <small>P2P 已为你节省直传流量</small>
                      <strong className="fedTabular">{formatBytes(traffic.p2pTransferBytes)}</strong>
                    </div>
                  </div>
                </section>

                <section className="fedCard">
                  <div className="line wrap fedCardHead">
                    <ShieldAlert aria-hidden="true" />
                    <b className="grow">流量护栏阈值设置</b>
                  </div>
                  <form className="fedFormGrid" onSubmit={(e) => void handleSaveTrafficLimits(e)}>
                    <div className="twocol">
                      <Field
                        label="单次中转提醒阈值（MB）"
                        type="number"
                        min={1}
                        step={1}
                        value={softMb}
                        on={setSoftMb}
                      />
                      <Field
                        label="月度熔断保护线（GB）"
                        type="number"
                        min={1}
                        step={0.5}
                        value={hardGb}
                        on={setHardGb}
                      />
                    </div>
                    <small>
                      超过单次提醒阈值且未通 P2P 时将弹窗二次确认；达到月度保护线将自动拒绝大文件中转以防超额欠费。
                    </small>
                    <div className="line wrap">
                      <button type="submit" className="primary fedActionBtn" disabled={savingLimits}>
                        {savingLimits ? '保存中…' : '保存流量保护设置'}
                      </button>
                    </div>
                  </form>
                </section>
              </div>
            )}
          </>
        )}
      </div>

      <div className="modalFoot">
        <button type="button" onClick={close}>
          关闭
        </button>
      </div>
    </Modal>
  );
}
