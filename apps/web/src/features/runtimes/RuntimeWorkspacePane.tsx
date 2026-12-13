import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  X
} from 'lucide-react';

import type {
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  RuntimeUpdateExecutionResult,
  RuntimeUpdateInfo
} from '../chat/types.js';
import { chatApi, publishRuntimeNativeStatus } from '../../shared/api/client.js';
import { missingLabel, modelLabel } from '../config/format.js';
import { ErrorNotice, StatusBadge, type StatusTone } from '../config/layout.js';
import { RuntimeBrandIcon } from './RuntimeBrandIcon.js';
import { ActorAvatar } from '../roles/ActorAvatar.js';
import {
  classifyInstallationOrigin,
  formatRuntimeVersion,
  formatTimestampSafe,
  isExternalCredentialRuntime,
  runtimeDisplayName
} from './runtimeCatalog.js';
import { RuntimeUsageDashboard } from './RuntimeUsageDashboard.js';
import {
  dismissRuntimeUpdateError,
  dismissRuntimeUpdateReceipt,
  getRuntimeHubSnapshot,
  runSingleRuntimeUpdate,
  subscribeRuntimeHub
} from './runtimeHubStore.js';

type RuntimeWorkspaceTab = 'usage' | 'models' | 'diagnostics';

interface RuntimeWorkspacePaneProps {
  readonly runtime: RuntimeInstallation;
  readonly cachedStatus?: RuntimeNativeStatus;
  readonly sameKindRuntimes?: readonly RuntimeInstallation[];
  readonly preferredRuntimeId?: string;
  readonly settingPreferred?: boolean;
  readonly updateInfo?: RuntimeUpdateInfo | null;
  readonly updateInfosById?: Readonly<Record<string, RuntimeUpdateInfo>>;
  readonly initialUpdateResult?: RuntimeUpdateExecutionResult | null;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials?: readonly CredentialSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly headingLevel?: 'h1' | 'h2';
  readonly onSelectRuntime?: (runtimeId: string) => void;
  readonly onSetPreferredRuntime?: (kind: string, runtimeId: string) => Promise<void> | void;
  readonly onOpenRuntimeDetail?: (runtimeId: string) => void;
  readonly onOpenRole?: (roleId: string) => void;
  readonly onCreateAgentForRuntime?: (
    runtimeId: string,
    model?: { readonly providerId: string; readonly modelId: string }
  ) => void;
  readonly onOpenRuntimeConfig?: (runtimeConfigId: string) => void;
  readonly onOpenRuntimeConfigs?: () => void;
  readonly onRefreshDetail?: () => void;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly onUpdateCompleted?: (result: RuntimeUpdateExecutionResult) => void;
  readonly refreshing?: boolean;
}

function formatBareVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

export function deriveRuntimeUpdateInfoFromResult(
  result: RuntimeUpdateExecutionResult,
  previous?: RuntimeUpdateInfo | null
): RuntimeUpdateInfo {
  const canOneClickUpdate =
    result.strategy !== 'desktop_app' &&
    result.strategy !== 'manual' &&
    result.status !== 'check_failed' &&
    result.status !== 'managed_externally' &&
    result.status !== 'unsupported';
  return {
    runtimeId: result.updatedRuntimeId,
    kind: result.installation.kind,
    installedVersion: formatBareVersion(result.currentVersion),
    latestVersion: result.latestVersion,
    status: result.status,
    updateAvailable: result.status === 'update_available',
    canOneClickUpdate,
    strategy: result.strategy,
    strategyLabel: result.strategyLabel,
    packageName: previous?.packageName ?? null,
    displayCommand: result.displayCommand !== '' ? result.displayCommand : (previous?.displayCommand ?? null),
    reason: previous?.status === result.status ? (previous.reason ?? null) : null,
    checkedAt: new Date().toISOString()
  };
}

function capabilityTone(status: string): StatusTone {
  if (status === 'supported') return 'complete';
  if (status === 'unsupported') return 'blocked';
  return 'attention';
}

function capabilityStatusText(status: string): string {
  if (status === 'supported') return '支持';
  if (status === 'unsupported') return '不支持';
  return '未核验';
}

function capabilityLabel(key: string): string {
  const labels: Record<string, string> = {
    version: '版本探测',
    metadata: '元数据',
    session: 'Session',
    move: '目录切换',
    execution: '执行',
    approvals: '审批',
    permissionModes: '执行权限模式',
    manualCompaction: '上下文手动压缩',
    model_metadata: '模型元数据',
    managed_permissions: '受管权限',
    skills: 'Skills',
    mcp: 'MCP',
    memory: '记忆',
    attachments: '附件',
    resources: '技能与 MCP 资源',
    interactiveTerminal: '交互式终端'
  };
  return labels[key] ?? key;
}

function capabilityReason(reason: string): string {
  const labels: Record<string, string> = {
    'version-probed': '版本已探测',
    w04a: '已接入',
    'w04b-pending': '待完成核验',
    native_metadata: '原生公开元数据',
    'oar-native-metadata': '原生公开元数据',
    'oar-session': '原生会话管理',
    'oar-execution': '原生事件流执行',
    oar_cross_cwd_resume: '支持跨目录原生会话续接',
    oar_resume_cwd_unsupported: '仅支持原目录会话续接',
    oar_noninteractive_permissions: '非交互无人值守权限策略',
    'oar-permission-modes': '支持多档执行权限策略',
    oar_permission_modes: '支持多档执行权限策略',
    'oar-permission-modes-unsupported': '不支持多档权限切换',
    compaction_unsupported: '暂未提供结构化上下文压缩回执',
    'oar-compaction': '支持手动上下文压缩',
    'oar-manual-compaction': '支持手动上下文压缩',
    compaction_supported: '支持手动上下文压缩',
    codex_interactive_herdr_core: '已接入 Herdr Core 交互终端',
    'oar-approvals-unsupported': '非交互无人值守权限策略',
    oar_mcp_transports: '支持托管 MCP 与按需技能挂载',
    oar_mcp_transports_unsupported: '不支持托管 MCP 传输协议',
    interactive_terminal_supported: '已接入隔离交互终端',
    interactive_terminal_backend_unavailable: '本机缺少可用隔离终端后端',
    protocol_adapter_no_pty: '协议型后端不支持交互终端',
    native_permission: '原生权限接口',
    not_probed: '尚未探测',
    not_wired: '尚未接入',
    pending: '待核对',
    pi_sdk_dependency_missing: '缺少 Pi SDK 运行依赖',
    runtime_unavailable: '当前运行环境不可用'
  };
  if (reason.endsWith('_version_unsupported')) return '当前安装版本低于最低要求';
  return labels[reason] ?? (reason === '' ? '未提供原因' : reason);
}

function authStatusLabel(status: string | undefined): {
  readonly label: string;
  readonly tone: StatusTone;
} {
  switch (status) {
    case 'present':
      return { label: '本机账号可用', tone: 'complete' };
    case 'absent':
      return { label: '尚未登录', tone: 'attention' };
    case 'ambiguous':
      return { label: '存在多个账号来源', tone: 'attention' };
    case 'invalid':
      return { label: '账号状态失效', tone: 'blocked' };
    case 'unsupported':
      return { label: '外部凭据管理', tone: 'neutral' };
    default:
      return { label: '状态未确认', tone: 'neutral' };
  }
}

function quotaTone(percent: number): string {
  if (percent >= 90) return ' runtime-quota-bar__fill--danger';
  if (percent >= 75) return ' runtime-quota-bar__fill--warn';
  return '';
}

export function RuntimeWorkspacePane({
  runtime,
  cachedStatus,
  sameKindRuntimes = [],
  preferredRuntimeId,
  settingPreferred = false,
  updateInfo = null,
  updateInfosById,
  initialUpdateResult = null,
  configs,
  credentials = [],
  roles = [],
  headingLevel = 'h2',
  onSelectRuntime,
  onSetPreferredRuntime,
  onOpenRuntimeDetail,
  onOpenRole,
  onCreateAgentForRuntime,
  onOpenRuntimeConfig,
  onRefreshDetail,
  onRuntimeStatusUpdated,
  onUpdateCompleted,
  refreshing = false
}: RuntimeWorkspacePaneProps) {
  const hub = useSyncExternalStore(subscribeRuntimeHub, getRuntimeHubSnapshot);
  const [authStatus, setAuthStatus] = useState<RuntimeNativeStatus | null>(cachedStatus ?? null);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [showLoginCommand, setShowLoginCommand] = useState(false);
  const [localPreferBusy, setLocalPreferBusy] = useState(false);
  const [preferError, setPreferError] = useState<string | null>(null);
  const [pathCopied, setPathCopied] = useState(false);
  const [activeTab, setActiveTab] = useState<RuntimeWorkspaceTab>('usage');
  const [modelQuery, setModelQuery] = useState('');
  const [localUpdateResult, setLocalUpdateResult] = useState<RuntimeUpdateExecutionResult | null>(
    initialUpdateResult
  );
  const [updateLogsOpen, setUpdateLogsOpen] = useState(false);
  const [updateCommandCopied, setUpdateCommandCopied] = useState(false);
  const authRequestSeq = useRef(0);
  const loginActionSeq = useRef(0);
  const loginNoticeSeq = useRef(0);
  const preferSeq = useRef(0);
  const localUpdateResultRef = useRef(localUpdateResult);
  localUpdateResultRef.current = localUpdateResult;
  const activeRuntimeIdRef = useRef(runtime.runtimeId);
  const cachedStatusRef = useRef(cachedStatus);
  cachedStatusRef.current = cachedStatus;
  const mountedRef = useRef(true);
  activeRuntimeIdRef.current = runtime.runtimeId;
  const preferBusy = settingPreferred || localPreferBusy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      authRequestSeq.current += 1;
      loginActionSeq.current += 1;
      loginNoticeSeq.current += 1;
      preferSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    authRequestSeq.current += 1;
    loginActionSeq.current += 1;
    loginNoticeSeq.current += 1;
    preferSeq.current += 1;
    setAuthStatus(cachedStatusRef.current ?? null);
    setAuthLoading(false);
    setAuthError(null);
    setLoginBusy(false);
    setLoginNotice(null);
    setShowLoginCommand(false);
    setPreferError(null);
    setPathCopied(false);
    setActiveTab('usage');
    setModelQuery('');
    const keepsResult =
      localUpdateResultRef.current !== null &&
      (localUpdateResultRef.current.updatedRuntimeId === runtime.runtimeId ||
        localUpdateResultRef.current.runtimeId === runtime.runtimeId);
    if (!keepsResult) {
      setLocalUpdateResult(null);
      setUpdateLogsOpen(false);
    }
    setUpdateCommandCopied(false);
  }, [runtime.runtimeId]);

  const checkAuthAndQuota = async () => {
    const targetRuntimeId = runtime.runtimeId;
    const seq = ++authRequestSeq.current;
    loginNoticeSeq.current += 1;
    setAuthLoading(true);
    setAuthError(null);
    setLoginNotice(null);
    setShowLoginCommand(false);
    try {
      const next = await chatApi.nativeStatus(targetRuntimeId, undefined, { refresh: true });
      if (
        !mountedRef.current ||
        activeRuntimeIdRef.current !== targetRuntimeId ||
        seq !== authRequestSeq.current
      ) {
        return;
      }
      setAuthStatus(next);
      if (onRuntimeStatusUpdated !== undefined) {
        onRuntimeStatusUpdated(next);
      } else {
        publishRuntimeNativeStatus(next);
      }
    } catch (checkError) {
      if (
        !mountedRef.current ||
        activeRuntimeIdRef.current !== targetRuntimeId ||
        seq !== authRequestSeq.current
      ) {
        return;
      }
      setAuthStatus(null);
      setAuthError(checkError instanceof Error ? checkError.message : String(checkError));
    } finally {
      if (
        mountedRef.current &&
        activeRuntimeIdRef.current === targetRuntimeId &&
        seq === authRequestSeq.current
      ) {
        setAuthLoading(false);
      }
    }
  };

  const launchNativeLogin = async () => {
    if (loginBusy) return;
    const targetRuntimeId = runtime.runtimeId;
    const actionSeq = ++loginActionSeq.current;
    loginNoticeSeq.current += 1;
    setLoginBusy(true);
    setLoginNotice(null);
    try {
      const result = await chatApi.openRuntimeLogin(
        targetRuntimeId,
        authStatus?.auth?.providerId
      );
      if (
        !mountedRef.current ||
        activeRuntimeIdRef.current !== targetRuntimeId ||
        actionSeq !== loginActionSeq.current
      ) {
        return;
      }
      loginNoticeSeq.current += 1;
      if (result.status === 'opened') {
        setLoginNotice('已在终端打开官方登录流程；完成登录后请再次点击「检查账号与配额」。');
      } else if (result.status === 'busy') {
        setLoginNotice('已有登录窗口正在运行，请完成或关闭后重试。');
      } else if (result.status === 'not_needed') {
        setLoginNotice('当前账号状态已无需重新登录。');
      } else if (result.display) {
        setLoginNotice('当前环境无法自动拉起终端，请点击「复制命令」或展开下方完整登录命令在终端执行。');
      } else {
        setLoginNotice('该运行时未提供交互式官方登录动作，请按下方说明配置凭据。');
      }
    } catch (loginError) {
      if (
        !mountedRef.current ||
        activeRuntimeIdRef.current !== targetRuntimeId ||
        actionSeq !== loginActionSeq.current
      ) {
        return;
      }
      loginNoticeSeq.current += 1;
      setLoginNotice(loginError instanceof Error ? loginError.message : String(loginError));
    } finally {
      if (
        mountedRef.current &&
        activeRuntimeIdRef.current === targetRuntimeId &&
        actionSeq === loginActionSeq.current
      ) {
        setLoginBusy(false);
      }
    }
  };

  const copyCommand = async (command: string) => {
    const targetRuntimeId = runtime.runtimeId;
    const noticeSeq = ++loginNoticeSeq.current;
    try {
      await navigator.clipboard.writeText(command);
      if (
        !mountedRef.current ||
        activeRuntimeIdRef.current !== targetRuntimeId ||
        noticeSeq !== loginNoticeSeq.current
      ) {
        return;
      }
      setLoginNotice('登录命令已复制；在终端执行完成后点击「检查账号与配额」。');
    } catch {
      if (
        !mountedRef.current ||
        activeRuntimeIdRef.current !== targetRuntimeId ||
        noticeSeq !== loginNoticeSeq.current
      ) {
        return;
      }
      setLoginNotice('复制失败，请手动选中命令复制。');
    }
  };

  const copyExecutablePath = async () => {
    try {
      await navigator.clipboard.writeText(runtime.executablePath);
      if (mountedRef.current && activeRuntimeIdRef.current === runtime.runtimeId) {
        setPathCopied(true);
      }
    } catch {
      if (mountedRef.current && activeRuntimeIdRef.current === runtime.runtimeId) {
        setPathCopied(false);
      }
    }
  };

  const effectiveUpdateInfo = updateInfo ?? hub.updatesById[runtime.runtimeId] ?? null;
  const activeJob = useMemo(() => {
    const direct = hub.jobsByRuntimeId[runtime.runtimeId];
    if (direct !== undefined) return direct;
    for (const job of Object.values(hub.jobsByRuntimeId)) {
      if (job.updatedRuntimeId === runtime.runtimeId) return job;
    }
    return null;
  }, [hub.jobsByRuntimeId, runtime.runtimeId]);

  const isRunningCurrent =
    hub.inFlightSingleIds.has(runtime.runtimeId) || activeJob?.status === 'running';
  const isQueuedCurrent = !isRunningCurrent && activeJob?.status === 'queued';
  const isBusyCurrent = isRunningCurrent || isQueuedCurrent;

  const storeResult = hub.resultsByRuntimeId[runtime.runtimeId] ?? null;
  const displayedUpdateReceipt = useMemo(() => {
    const base = localUpdateResult ?? storeResult;
    if (base !== null) {
      return {
        updated: base.updated,
        previousVersion: base.previousVersion,
        currentVersion: base.currentVersion,
        preferenceMigrated: base.preferenceMigrated,
        migratedRuntimeConfigIds: base.migratedRuntimeConfigIds,
        outputSummary: base.outputSummary
      };
    }
    if (activeJob?.status === 'succeeded' && activeJob.currentVersion !== null) {
      return {
        updated: activeJob.updated,
        previousVersion: activeJob.previousVersion,
        currentVersion: activeJob.currentVersion,
        preferenceMigrated: activeJob.preferenceMigrated,
        migratedRuntimeConfigIds: activeJob.migratedRuntimeConfigIds,
        outputSummary: activeJob.outputSummary
      };
    }
    return null;
  }, [activeJob, localUpdateResult, storeResult]);

  const displayedUpdateError = useMemo(() => {
    const storedErr = hub.errorsByRuntimeId[runtime.runtimeId];
    if (storedErr !== undefined) return storedErr;
    if (activeJob?.status === 'failed' && activeJob.errorMessage !== null) {
      return {
        message: activeJob.errorMessage,
        displayCommand: activeJob.displayCommand ?? effectiveUpdateInfo?.displayCommand ?? null
      };
    }
    return null;
  }, [activeJob, effectiveUpdateInfo?.displayCommand, hub.errorsByRuntimeId, runtime.runtimeId]);

  const handleApplyUpdate = async () => {
    if (isBusyCurrent || !effectiveUpdateInfo?.canOneClickUpdate) return;
    setUpdateCommandCopied(false);
    dismissRuntimeUpdateError(runtime.runtimeId);
    const result = await runSingleRuntimeUpdate(runtime, effectiveUpdateInfo, {
      ...(onUpdateCompleted === undefined ? {} : { onCompleted: onUpdateCompleted })
    });
    if (
      result !== null &&
      mountedRef.current &&
      (activeRuntimeIdRef.current === runtime.runtimeId ||
        activeRuntimeIdRef.current === result.updatedRuntimeId)
    ) {
      setLocalUpdateResult(result);
      setUpdateLogsOpen(false);
    }
  };

  const copyUpdateCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      if (mountedRef.current) {
        setUpdateCommandCopied(true);
      }
    } catch {
      if (mountedRef.current) {
        setUpdateCommandCopied(false);
      }
    }
  };

  const handleSetPreferred = async () => {
    if (!onSetPreferredRuntime || preferBusy) return;
    const targetRuntimeId = runtime.runtimeId;
    const seq = ++preferSeq.current;
    setLocalPreferBusy(true);
    setPreferError(null);
    try {
      await onSetPreferredRuntime(runtime.kind, targetRuntimeId);
    } catch (err) {
      if (
        mountedRef.current &&
        activeRuntimeIdRef.current === targetRuntimeId &&
        seq === preferSeq.current
      ) {
        setPreferError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setLocalPreferBusy(false);
      }
    }
  };

  const linkedConfigs = useMemo(
    () => configs.filter((config) => config.runtimeId === runtime.runtimeId),
    [configs, runtime.runtimeId]
  );

  const linkedAgents = useMemo(() => {
    const configById = new Map(
      configs.map((config) => [config.runtimeConfigId, config] as const)
    );
    const runtimeById = new Map(
      [runtime, ...sameKindRuntimes].map((item) => [item.runtimeId, item] as const)
    );
    return roles
      .filter((role) => !role.archived)
      .map((role) => {
        const config = role.runtimeConfigId === undefined
          ? undefined
          : configById.get(role.runtimeConfigId);
        const boundRuntime = config?.runtimeId === undefined
          ? undefined
          : runtimeById.get(config.runtimeId);
        return { role, config, boundRuntime };
      })
      .filter(
        (entry) =>
          entry.boundRuntime !== undefined && entry.boundRuntime.kind === runtime.kind
      );
  }, [configs, roles, runtime, sameKindRuntimes]);

  const filteredModels = useMemo(() => {
    const models = authStatus?.models ?? [];
    const query = modelQuery.trim().toLowerCase();
    if (query === '') return models;
    return models.filter((model) =>
      `${model.providerId} ${model.modelId} ${model.displayName ?? ''}`
        .toLowerCase()
        .includes(query)
    );
  }, [authStatus?.models, modelQuery]);

  const capabilityEntries = useMemo(
    () =>
      Object.entries(runtime.capabilities).sort(([left], [right]) =>
        left.localeCompare(right)
      ),
    [runtime.capabilities]
  );

  const displayName = runtimeDisplayName(runtime.kind, runtime.brand);
  const versionText = formatRuntimeVersion(runtime.version);
  const titleText = `${displayName} · ${versionText}`;
  const origin = classifyInstallationOrigin(runtime.executablePath);
  const resolvedPreferredId =
    preferredRuntimeId ?? sameKindRuntimes[0]?.runtimeId ?? runtime.runtimeId;
  const isPreferred = runtime.runtimeId === resolvedPreferredId;
  const externalCredRuntime = isExternalCredentialRuntime(runtime.kind);
  const Heading = headingLevel;
  const modelCount = authStatus?.models.length ?? 0;
  const accountLabel = authStatusLabel(authStatus?.auth?.status);
  const quota = authStatus?.accountUsage;
  const accountUsageAvailable =
    quota !== undefined && quota.status === 'available';
  const hasModelQuery = modelQuery.trim() !== '';

  const showOneClickUpdate =
    effectiveUpdateInfo?.status === 'update_available' &&
    effectiveUpdateInfo.canOneClickUpdate &&
    effectiveUpdateInfo.latestVersion !== null;
  const showSelfManagedCheck =
    effectiveUpdateInfo?.status === 'self_managed' &&
    effectiveUpdateInfo.canOneClickUpdate;

  const tabs: readonly {
    readonly key: RuntimeWorkspaceTab;
    readonly label: string;
    readonly count?: number;
  }[] = [
    { key: 'usage', label: '用量概览' },
    { key: 'models', label: '账号与模型', ...(modelCount > 0 ? { count: modelCount } : {}) },
    { key: 'diagnostics', label: '诊断与能力', ...(capabilityEntries.length > 0 ? { count: capabilityEntries.length } : {}) }
  ];

  return (
    <div className="runtimes-stage__inner runtime-workspace">
      <section className="editorial-sheet" aria-label="运行时概览">
        <div className="editorial-sheet__section runtime-hero-sheet__section">
          <div className="runtime-hero">
            <div className="runtime-hero__identity">
              <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={30} />
              <div className="runtime-hero__text">
                <div className="runtime-hero__titleline">
                  <Heading id={headingLevel === 'h1' ? 'runtime-title' : undefined}>
                    {titleText}
                  </Heading>
                  <span className="runtime-hero__origin">{origin.label}</span>
                  {isPreferred ? <span className="runtime-hero__origin">首选版本</span> : null}
                  {effectiveUpdateInfo?.status === 'update_available' &&
                  effectiveUpdateInfo.latestVersion ? (
                    <span className="runtime-version-badge runtime-version-badge--available tabular-nums">
                      新版本 v{formatBareVersion(effectiveUpdateInfo.latestVersion)}
                    </span>
                  ) : effectiveUpdateInfo?.status === 'up_to_date' ? (
                    <span className="runtime-version-badge runtime-version-badge--current">
                      已是最新
                    </span>
                  ) : effectiveUpdateInfo?.status === 'managed_externally' ? (
                    <span
                      className="runtime-version-badge runtime-version-badge--managed"
                      title={effectiveUpdateInfo.reason ?? undefined}
                    >
                      {effectiveUpdateInfo.strategy === 'desktop_app'
                        ? '随宿主应用更新'
                        : '已安装更高版本'}
                    </span>
                  ) : null}
                  {runtime.suggestedMinVersion ? (
                    <span className="config-badge tabular-nums">
                      建议 ≥ {runtime.suggestedMinVersion}
                    </span>
                  ) : null}
                  {authStatus !== null ? (
                    <StatusBadge tone={accountLabel.tone}>{accountLabel.label}</StatusBadge>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="runtime-hero__actions">
              {showOneClickUpdate ? (
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => void handleApplyUpdate()}
                  disabled={isBusyCurrent}
                >
                  {isRunningCurrent ? (
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                  ) : isQueuedCurrent ? (
                    <Clock size={14} aria-hidden="true" />
                  ) : (
                    <ArrowUpCircle size={14} aria-hidden="true" />
                  )}
                  {isQueuedCurrent
                    ? '排队中…'
                    : isRunningCurrent
                      ? '正在更新…'
                      : `一键更新至 v${formatBareVersion(effectiveUpdateInfo!.latestVersion!)}`}
                </button>
              ) : showSelfManagedCheck ? (
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => void handleApplyUpdate()}
                  disabled={isBusyCurrent}
                  title={effectiveUpdateInfo?.reason ?? '运行官方自更新命令'}
                >
                  {isRunningCurrent ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : isQueuedCurrent ? (
                    <Clock size={13} aria-hidden="true" />
                  ) : (
                    <ArrowUpCircle size={13} aria-hidden="true" />
                  )}
                  {isQueuedCurrent ? '排队中…' : isRunningCurrent ? '正在更新…' : '自检更新'}
                </button>
              ) : isBusyCurrent ? (
                <button type="button" className="primary-button" disabled>
                  {isRunningCurrent ? (
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                  ) : (
                    <Clock size={14} aria-hidden="true" />
                  )}
                  {isQueuedCurrent ? '排队中…' : '正在更新…'}
                </button>
              ) : null}
              {sameKindRuntimes.length > 1 && !isPreferred && onSetPreferredRuntime ? (
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => void handleSetPreferred()}
                  disabled={preferBusy}
                >
                  <Star size={13} aria-hidden="true" />
                  {preferBusy ? '设置中…' : '设为首选版本'}
                </button>
              ) : null}
              <button
                type="button"
                className={showOneClickUpdate ? 'quiet-button' : 'primary-button'}
                onClick={() => void checkAuthAndQuota()}
                disabled={authLoading}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                {authLoading ? '检查中…' : '检查账号与配额'}
              </button>
              {onRefreshDetail ? (
                <button
                  type="button"
                  className="quiet-button"
                  onClick={onRefreshDetail}
                  disabled={refreshing}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  刷新详情
                </button>
              ) : null}
            </div>
          </div>

          {preferError ? (
            <div style={{ marginTop: 12 }}>
              <ErrorNotice message={`设置首选版本失败：${preferError}`} />
            </div>
          ) : null}

          {sameKindRuntimes.length > 1 && onSelectRuntime ? (
            <div className="runtime-multi-switcher" role="group" aria-label="同品牌已安装版本切换">
              <span className="runtime-multi-switcher__label">
                本机检测到 {sameKindRuntimes.length} 个 {displayName} 版本：
              </span>
              {sameKindRuntimes.map((candidate) => {
                const candidateOrigin = classifyInstallationOrigin(candidate.executablePath);
                const candidatePreferred = candidate.runtimeId === resolvedPreferredId;
                const candidateUpdate =
                  candidate.runtimeId === runtime.runtimeId
                    ? effectiveUpdateInfo
                    : (updateInfosById?.[candidate.runtimeId] ??
                      hub.updatesById[candidate.runtimeId]);
                const candidateJob = hub.jobsByRuntimeId[candidate.runtimeId];
                const hasCandidateUpdate =
                  candidateUpdate?.updateAvailable === true &&
                  candidateUpdate.latestVersion !== null;
                const pillText = `${formatRuntimeVersion(candidate.version)} · ${candidateOrigin.label}${
                  candidatePreferred ? ' · 首选' : ''
                }`;
                return (
                  <button
                    key={candidate.runtimeId}
                    type="button"
                    className={`runtime-multi-pill${
                      candidate.runtimeId === runtime.runtimeId ? ' is-active' : ''
                    }`}
                    aria-pressed={candidate.runtimeId === runtime.runtimeId}
                    onClick={() => onSelectRuntime(candidate.runtimeId)}
                    title={`${displayName} · ${pillText}${
                      hasCandidateUpdate
                        ? ` · 可更新至 v${formatBareVersion(candidateUpdate!.latestVersion!)}`
                        : ''
                    }`}
                  >
                    <span>{pillText}</span>
                    {candidateJob?.status === 'running' ? (
                      <span className="runtime-multi-pill__update">更新中</span>
                    ) : candidateJob?.status === 'queued' ? (
                      <span className="runtime-multi-pill__update">排队中</span>
                    ) : hasCandidateUpdate ? (
                      <span className="runtime-multi-pill__update tabular-nums">
                        ↑ v{formatBareVersion(candidateUpdate!.latestVersion!)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          {isBusyCurrent ? (
            <div className="runtime-update-notice runtime-update-notice--info" role="status">
              <div className="runtime-update-notice__row">
                <span className="runtime-update-notice__message">
                  {isRunningCurrent ? (
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                  ) : (
                    <Clock size={14} aria-hidden="true" />
                  )}
                  <span>
                    {isQueuedCurrent
                      ? `排队中：等待同源包管理器（${activeJob?.strategyLabel ?? '更新队列'}）前序任务完成后自动升级。`
                      : `正在后台更新 ${displayName}${
                          activeJob?.targetVersion
                            ? ` 至 v${formatBareVersion(activeJob.targetVersion)}`
                            : ''
                        }… 切换页面不会中断升级进度。`}
                  </span>
                </span>
              </div>
            </div>
          ) : null}

          {displayedUpdateReceipt && !isBusyCurrent ? (
            <div className="runtime-update-notice runtime-update-notice--success" role="status">
              <div className="runtime-update-notice__row">
                <span className="runtime-update-notice__message">
                  <Check size={14} aria-hidden="true" />
                  <span>
                    {displayedUpdateReceipt.updated
                      ? `已从 ${formatRuntimeVersion(displayedUpdateReceipt.previousVersion)} 更新至 ${formatRuntimeVersion(displayedUpdateReceipt.currentVersion)}`
                      : `已完成检查，当前版本为 ${formatRuntimeVersion(displayedUpdateReceipt.currentVersion)}`}
                    {displayedUpdateReceipt.preferenceMigrated ||
                    displayedUpdateReceipt.migratedRuntimeConfigIds.length > 0
                      ? ' · 已自动同步首选与关联智能体配置'
                      : ''}
                  </span>
                </span>
                <span className="runtime-update-notice__actions">
                  <button
                    type="button"
                    className="quiet-button"
                    aria-expanded={updateLogsOpen}
                    onClick={() => setUpdateLogsOpen((open) => !open)}
                  >
                    {updateLogsOpen ? (
                      <ChevronUp size={13} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={13} aria-hidden="true" />
                    )}
                    {updateLogsOpen ? '收起更新日志' : '查看更新日志'}
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="关闭更新回执"
                    onClick={() => {
                      setLocalUpdateResult(null);
                      setUpdateLogsOpen(false);
                      dismissRuntimeUpdateReceipt(runtime.runtimeId);
                    }}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </span>
              </div>
              {updateLogsOpen ? (
                <pre className="runtime-update-log__pre">
                  <code>{displayedUpdateReceipt.outputSummary || '（无输出摘要）'}</code>
                </pre>
              ) : null}
            </div>
          ) : null}

          {displayedUpdateError && !isBusyCurrent ? (
            <div className="runtime-update-notice runtime-update-notice--error" role="alert">
              <div className="runtime-update-notice__row">
                <span className="runtime-update-notice__message">
                  <AlertCircle size={14} aria-hidden="true" />
                  <span>{displayedUpdateError.message}</span>
                </span>
                <span className="runtime-update-notice__actions">
                  {displayedUpdateError.displayCommand ? (
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => void copyUpdateCommand(displayedUpdateError.displayCommand!)}
                    >
                      <Copy size={12} aria-hidden="true" />
                      {updateCommandCopied ? '已复制命令' : '复制终端命令'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="quiet-button"
                    disabled={isBusyCurrent}
                    onClick={() => void handleApplyUpdate()}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    重试更新
                  </button>
                </span>
              </div>
            </div>
          ) : null}

          {authError ? (
            <div style={{ marginTop: 12 }}>
              <ErrorNotice
                message={`账号与配额检查失败：${authError}`}
                onRetry={() => void checkAuthAndQuota()}
                retryLabel="重试检查"
              />
            </div>
          ) : null}
        </div>
      </section>

      <div className="runtime-detail-layout">
        <div className="runtime-detail-main">
          <div className="runtime-tabs" role="tablist" aria-label="运行时详情视图">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                id={`runtime-tab-${tab.key}`}
                aria-selected={activeTab === tab.key}
                aria-controls={`runtime-panel-${tab.key}`}
                className={`runtime-tab${activeTab === tab.key ? ' is-active' : ''}`}
                onClick={() => setActiveTab(tab.key)}
              >
                <span>{tab.label}</span>
                {tab.count !== undefined ? (
                  <span className="runtime-tab__count tabular-nums">{tab.count}</span>
                ) : null}
              </button>
            ))}
          </div>

          {activeTab === 'usage' ? (
            <div
              className="runtime-tab-panel"
              role="tabpanel"
              id="runtime-panel-usage"
              aria-labelledby="runtime-tab-usage"
            >
              {quota !== undefined ? (
                <section className="editorial-sheet runtime-quota-overview" aria-label="账号配额概览">
                  <div className="editorial-sheet__section">
                    <div className="editorial-sheet__header runtime-quota-overview__header">
                      <div>
                        <h2>账号配额概览</h2>
                        <p>
                          {quota.plan ? `当前套餐：${quota.plan}。` : ''}
                          实时进度来自本机 CLI 官方账号接口；不会推测未返回的窗口。
                        </p>
                      </div>
                      <StatusBadge tone={accountUsageAvailable ? 'complete' : 'neutral'}>
                        {accountUsageAvailable ? '实时配额' : '配额不可用'}
                      </StatusBadge>
                    </div>
                    {accountUsageAvailable ? (
                      <>
                        {quota.windows.length > 0 ? (
                          <div className="runtime-quota-grid">
                            {quota.windows.map((win, index) => {
                              const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
                              const resetsText = formatTimestampSafe(win.resetsAt);
                              return (
                                <div
                                  className="runtime-quota-item"
                                  key={win.id ?? `${win.label}-${index}`}
                                >
                                  <div className="runtime-quota-item__head">
                                    <strong>{win.label}</strong>
                                    <span>已用 {pct}%</span>
                                  </div>
                                  <div className="runtime-quota-bar" aria-hidden="true">
                                    <div
                                      className={`runtime-quota-bar__fill${quotaTone(pct)}`}
                                      style={{ width: `${pct}%` }}
                                    />
                                  </div>
                                  {resetsText ? (
                                    <span className="runtime-quota-item__meta">
                                      重置于 {resetsText}
                                    </span>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="config-muted-block" role="status">
                            账号接口暂未返回可展示的配额窗口。
                          </p>
                        )}
                        {quota.credits?.available ? (
                          <p className="config-muted-block">
                            额度余额：
                            {quota.credits.unlimited
                              ? '无上限'
                              : quota.credits.balance ?? '可用'}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <p className="config-muted-block" role="status">
                        {quota.status === 'reauth_required'
                          ? '需要重新登录本机 CLI 后再查询。'
                          : quota.status === 'unsupported'
                            ? '该运行时不提供官方配额查询接口。'
                            : '暂未能读取官方配额窗口。'}
                      </p>
                    )}
                  </div>
                </section>
              ) : authStatus !== undefined && !authLoading && !authError ? (
                <section
                  className="editorial-sheet runtime-quota-overview"
                  aria-label="账号配额概览"
                >
                  <div className="editorial-sheet__section">
                    <p className="config-muted-block" role="status">
                      配额信息：该运行时暂不提供官方订阅配额窗口查询。
                    </p>
                  </div>
                </section>
              ) : null}
              <RuntimeUsageDashboard
                kind={runtime.kind}
                preferredRuntimeId={resolvedPreferredId}
                {...(onOpenRole === undefined ? {} : { onOpenRole })}
              />
            </div>
          ) : null}

          {activeTab === 'models' ? (
            <div
              className="runtime-tab-panel"
              role="tabpanel"
              id="runtime-panel-models"
              aria-labelledby="runtime-tab-models"
            >
              <section className="editorial-sheet" aria-label="本机账号与登录">
                <div className="editorial-sheet__section">
                  <div className="editorial-sheet__header">
                    <div>
                      <h2>本机账号与登录</h2>
                      <p>展示本机 CLI 官方账号状态与登录入口；凭据只在本机处理。</p>
                    </div>
                    {authStatus !== null ? (
                      <StatusBadge tone={accountLabel.tone}>{accountLabel.label}</StatusBadge>
                    ) : null}
                  </div>

                  {authStatus === null ? (
                    <div className="runtime-account-guide">
                      <p className="config-muted-block">
                        尚未检查账号与模型目录。点击下方按钮读取本机 CLI 的真实登录状态、套餐与可用模型。
                      </p>
                      <button
                        type="button"
                        className="quiet-button"
                        onClick={() => void checkAuthAndQuota()}
                        disabled={authLoading}
                      >
                        <ShieldCheck size={13} aria-hidden="true" />
                        {authLoading ? '检查中…' : '检查账号与模型目录'}
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="runtime-auth-summary">
                        <div className="runtime-auth-summary__facts">
                          {authStatus.auth?.providerId ? (
                            <span className="config-mono">
                              Provider: {authStatus.auth.providerId}
                            </span>
                          ) : null}
                          {authStatus.accountUsage?.plan ? (
                            <span>套餐：{authStatus.accountUsage.plan}</span>
                          ) : null}
                          {authStatus.accountUsage?.rateLimited ? (
                            <StatusBadge tone="blocked">当前已触发限流</StatusBadge>
                          ) : null}
                          <span>
                            检测于{' '}
                            {formatTimestampSafe(authStatus.checkedAt) ?? authStatus.checkedAt}
                          </span>
                        </div>
                        {authStatus.loginAction?.available ? (
                          <button
                            type="button"
                            className="quiet-button"
                            onClick={() => void launchNativeLogin()}
                            disabled={loginBusy}
                          >
                            <KeyRound size={13} aria-hidden="true" />
                            {loginBusy
                              ? '正在打开…'
                              : authStatus.loginAction.label ?? '打开官方登录'}
                          </button>
                        ) : null}
                      </div>

                      {externalCredRuntime && !authStatus.loginAction?.available ? (
                        <p className="config-muted-block" role="status">
                          {displayName} 通过外部环境变量提供凭据
                          {authStatus.auth?.requiredEnvKey
                            ? `（需要环境变量 ${authStatus.auth.requiredEnvKey}）`
                            : ''}
                          ，无需交互式登录向导。
                        </p>
                      ) : null}

                      {authStatus.login?.display ? (
                        <div className="runtime-login-command">
                          <div>
                            <span>
                              可在终端运行 {displayName} 官方登录命令，或点击右侧直接复制完整命令。
                            </span>
                            {authStatus.login.hint ? (
                              <div className="runtime-login-command__hint">
                                {authStatus.login.hint}
                              </div>
                            ) : null}
                            <div className="runtime-login-command__toggle">
                              <button
                                type="button"
                                className="config-link"
                                aria-expanded={showLoginCommand}
                                onClick={() => setShowLoginCommand((open) => !open)}
                              >
                                {showLoginCommand ? '收起完整登录命令' : '查看完整登录命令'}
                              </button>
                              {showLoginCommand ? (
                                <div className="runtime-login-command__code">
                                  <code>{authStatus.login.display}</code>
                                </div>
                              ) : null}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="quiet-button"
                            onClick={() => void copyCommand(authStatus.login!.display)}
                          >
                            <Copy size={12} aria-hidden="true" />
                            复制命令
                          </button>
                        </div>
                      ) : null}

                      {loginNotice ? (
                        <p className="config-muted-block" role="status">
                          {loginNotice}
                        </p>
                      ) : null}
                    </>
                  )}
                </div>
              </section>

              <section className="editorial-sheet runtime-models-sheet" aria-label="可用模型列表">
                <div className="editorial-sheet__section">
                  <div className="editorial-sheet__header">
                    <div>
                      <h2>可用模型列表</h2>
                      <p>来自当前 CLI 的官方模型目录；默认标记、推理档位与图像输入均按上报事实展示。</p>
                    </div>
                    <span className="config-section__hint tabular-nums">
                      {hasModelQuery
                        ? `匹配 ${filteredModels.length} / ${modelCount} 个模型`
                        : `共 ${modelCount} 个模型`}
                    </span>
                  </div>
                  {authStatus === null ? (
                    <p className="config-muted-block" role="status">
                      检查账号与模型目录后，这里会列出本机 CLI 上报的全部可用模型。
                    </p>
                  ) : (
                    <>
                      {modelCount > 5 ? (
                        <label className="config-search runtime-model-search">
                          <Search size={13} aria-hidden="true" />
                          <input
                            type="search"
                            aria-label="搜索模型"
                            placeholder="搜索模型或供应商…"
                            value={modelQuery}
                            onChange={(event) => setModelQuery(event.target.value)}
                          />
                        </label>
                      ) : null}
                      {filteredModels.length === 0 ? (
                        <p className="config-muted-block" role="status">
                          {modelCount === 0
                            ? '当前运行环境还没有报告可用模型。'
                            : '没有模型匹配当前搜索。'}
                        </p>
                      ) : (
                        <ul className="runtime-model-list">
                          {filteredModels.map((model) => (
                            <li key={`${model.providerId}:${model.modelId}`}>
                              <span className="runtime-model-list__main">
                                <span className="runtime-model-list__identity">
                                  <strong>{model.displayName ?? model.modelId}</strong>
                                  <span className="config-mono">
                                    {model.providerId} / {model.modelId}
                                  </span>
                                </span>
                                <span className="runtime-model-list__badges">
                                  {model.isDefault ? (
                                    <StatusBadge tone="complete">默认</StatusBadge>
                                  ) : null}
                                  {model.efforts?.length ? (
                                    <span className="runtime-model-efforts">
                                      推理 {model.efforts.join(' · ')}
                                    </span>
                                  ) : null}
                                  {model.input?.includes('image') ? (
                                    <StatusBadge tone="neutral">图像输入</StatusBadge>
                                  ) : null}
                                </span>
                              </span>
                              {onCreateAgentForRuntime ? (
                                <button
                                  type="button"
                                  className="quiet-button runtime-model-list__create"
                                  aria-label={`使用模型 ${
                                    model.displayName ?? model.modelId
                                  } 新建智能体`}
                                  onClick={() =>
                                    onCreateAgentForRuntime(runtime.runtimeId, {
                                      providerId: model.providerId,
                                      modelId: model.modelId
                                    })
                                  }
                                >
                                  新建智能体
                                </button>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                </div>
              </section>
            </div>
          ) : null}

          {activeTab === 'diagnostics' ? (
            <div
              className="runtime-tab-panel"
              role="tabpanel"
              id="runtime-panel-diagnostics"
              aria-labelledby="runtime-tab-diagnostics"
            >
              <section className="editorial-sheet" aria-label="安装位置与来源">
                <div className="editorial-sheet__section">
                  <div className="editorial-sheet__header">
                    <div>
                      <h2>安装位置与来源</h2>
                      <p>当前选中安装实例的完整本机路径与登记事实。</p>
                    </div>
                    <span className="config-section__hint tabular-nums">
                      登记于 {formatTimestampSafe(runtime.registeredAt) ?? runtime.registeredAt}
                    </span>
                  </div>
                  <div className="runtime-login-command">
                    <div>
                      <code>{runtime.executablePath}</code>
                      <div className="runtime-login-command__hint">
                        来源：{origin.label} · 类型：{runtime.kind}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => void copyExecutablePath()}
                    >
                      <Copy size={12} aria-hidden="true" />
                      {pathCopied ? '已复制路径' : '复制路径'}
                    </button>
                  </div>
                </div>
              </section>

              <section className="editorial-sheet" aria-label="公开能力矩阵">
                <div className="editorial-sheet__section">
                  <div className="editorial-sheet__header">
                    <div>
                      <h2>公开能力矩阵</h2>
                      <p>来自登记时的实际探测；未提供的能力不会推测为支持。</p>
                    </div>
                  </div>
                  {capabilityEntries.length === 0 ? (
                    <p className="config-muted-block" role="status">
                      没有可核验的能力记录。
                    </p>
                  ) : (
                    <ul className="capability-list">
                      {capabilityEntries.map(([key, capability]) => (
                        <li key={key}>
                          <div className="capability-list__identity">
                            <strong>{capabilityLabel(key)}</strong>
                            <span>{capabilityReason(capability.reasonCode)}</span>
                          </div>
                          <StatusBadge tone={capabilityTone(capability.status)}>
                            {capabilityStatusText(capability.status)}
                          </StatusBadge>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>

              {onOpenRuntimeConfig !== undefined ? (
                <section className="editorial-sheet" aria-label="关联环境记录">
                  <div className="editorial-sheet__section">
                    <div className="editorial-sheet__header">
                      <div>
                        <h2>关联环境记录</h2>
                        <p>按公开 runtimeId 关联；切换品牌首选版本不会静默修改已有智能体绑定。</p>
                      </div>
                    </div>
                    {linkedConfigs.length === 0 ? (
                      <p className="config-muted-block" role="status">
                        当前还没有环境记录引用该安装实例。
                      </p>
                    ) : (
                      <ul className="simple-link-list">
                        {linkedConfigs.map((config) => (
                          <li key={config.runtimeConfigId}>
                            {onOpenRuntimeConfig ? (
                              <button
                                type="button"
                                className="config-link"
                                onClick={() => onOpenRuntimeConfig(config.runtimeConfigId)}
                              >
                                {config.name || config.runtimeConfigId}
                              </button>
                            ) : (
                              <span>{config.name || config.runtimeConfigId}</span>
                            )}
                            <span>
                              {config.runnable
                                ? '配置完整'
                                : `待补：${config.missing.map(missingLabel).join('、')}`}
                            </span>
                            <span className="tabular-nums">修订 {config.revision}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </section>
              ) : null}
            </div>
          ) : null}
        </div>

        <aside className="runtime-serving-card" aria-label="使用此运行环境的智能体">
          <div className="runtime-serving-card__header">
            <strong>已绑定智能体</strong>
            <span className="runtime-serving-card__count tabular-nums">
              {linkedAgents.length}
            </span>
          </div>
          {linkedAgents.length === 0 ? (
            <p className="config-muted-block" role="status">
              还没有智能体绑定到 {displayName}。
            </p>
          ) : (
            <ul className="runtime-serving-list">
              {linkedAgents.map(({ role, config }) => (
                <li key={role.roleId}>
                  <button
                    type="button"
                    className="runtime-serving-row"
                    disabled={onOpenRole === undefined}
                    onClick={() => onOpenRole?.(role.roleId)}
                    title={`${role.name || '未命名智能体'} · ${modelLabel(
                      role.model ?? config?.model ?? config?.nativeDefaults?.model
                    )}`}
                  >
                    <ActorAvatar
                      name={role.name}
                      {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
                      size={28}
                    />
                    <span className="runtime-serving-row__body">
                      <strong>{role.name || '未命名智能体'}</strong>
                      <span>
                        {modelLabel(
                          role.model ?? config?.model ?? config?.nativeDefaults?.model
                        )}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {onCreateAgentForRuntime ? (
            <button
              type="button"
              className="primary-button runtime-serving-card__create"
              onClick={() => onCreateAgentForRuntime(runtime.runtimeId)}
            >
              <Plus size={13} aria-hidden="true" />
              用此 CLI 新建智能体
            </button>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
