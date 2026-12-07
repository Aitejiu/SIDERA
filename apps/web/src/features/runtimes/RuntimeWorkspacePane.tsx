import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Star
} from 'lucide-react';

import type {
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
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

interface RuntimeWorkspacePaneProps {
  readonly runtime: RuntimeInstallation;
  readonly cachedStatus?: RuntimeNativeStatus;
  readonly sameKindRuntimes?: readonly RuntimeInstallation[];
  readonly preferredRuntimeId?: string;
  readonly settingPreferred?: boolean;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials?: readonly CredentialSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly headingLevel?: 'h1' | 'h2';
  readonly onSelectRuntime?: (runtimeId: string) => void;
  readonly onSetPreferredRuntime?: (kind: string, runtimeId: string) => Promise<void> | void;
  readonly onOpenRuntimeDetail?: (runtimeId: string) => void;
  readonly onOpenRole?: (roleId: string) => void;
  readonly onCreateAgentForRuntime?: (runtimeId: string) => void;
  readonly onOpenRuntimeConfig?: (runtimeConfigId: string) => void;
  readonly onOpenRuntimeConfigs?: () => void;
  readonly onRefreshDetail?: () => void;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly refreshing?: boolean;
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
    model_metadata: '模型元数据',
    managed_permissions: '受管权限',
    skills: 'Skills',
    mcp: 'MCP',
    memory: '记忆',
    attachments: '附件',
    resources: '技能与 MCP 资源',
    interactiveTerminal: '受管交互终端'
  };
  return labels[key] ?? '能力项';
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
    oar_mcp_transports: '支持托管 MCP 与按需技能挂载',
    oar_mcp_transports_unsupported: '不支持托管 MCP 传输协议',
    interactive_terminal_supported: '已接入隔离交互终端',
    interactive_terminal_backend_unavailable: '本机缺少可用隔离终端后端',
    protocol_adapter_no_pty: '协议型后端不支持交互终端',
    native_permission: '原生权限接口',
    not_probed: '尚未探测',
    not_wired: '尚未接入',
    pending: '待核对'
  };
  if (reason.endsWith('_version_unsupported')) return '当前安装版本低于最低要求';
  return labels[reason] ?? '原因未确认';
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

export function RuntimeWorkspacePane({
  runtime,
  cachedStatus,
  sameKindRuntimes = [],
  preferredRuntimeId,
  settingPreferred = false,
  configs,
  credentials = [],
  roles,
  headingLevel = 'h2',
  onSelectRuntime,
  onSetPreferredRuntime,
  onOpenRuntimeDetail,
  onOpenRole,
  onCreateAgentForRuntime,
  onOpenRuntimeConfig,
  onRefreshDetail,
  onRuntimeStatusUpdated,
  refreshing = false
}: RuntimeWorkspacePaneProps) {
  const [authStatus, setAuthStatus] = useState<RuntimeNativeStatus | null>(cachedStatus ?? null);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [showLoginCommand, setShowLoginCommand] = useState(false);
  const [localPreferBusy, setLocalPreferBusy] = useState(false);
  const [preferError, setPreferError] = useState<string | null>(null);
  const [pathCopied, setPathCopied] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const authRequestSeq = useRef(0);
  const loginActionSeq = useRef(0);
  const loginNoticeSeq = useRef(0);
  const preferSeq = useRef(0);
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
    setModelQuery('');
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
    return (roles ?? [])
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

  return (
    <div className="runtimes-stage__inner">
      {/* Layer 1: Clean Hero & Explicit Account/Quota Check */}
      <section className="editorial-sheet" aria-label="运行时概览">
        <div className="editorial-sheet__section">
          <div className="runtime-hero">
            <div className="runtime-hero__identity">
              <RuntimeBrandIcon kind={runtime.kind} brand={runtime.brand} size={28} />
              <div className="runtime-hero__text">
                <div className="runtime-hero__titleline">
                  <Heading id={headingLevel === 'h1' ? 'runtime-title' : undefined}>
                    {titleText}
                  </Heading>
                  <span className="runtime-hero__origin">{origin.label}</span>
                  {isPreferred ? (
                    <span className="runtime-hero__origin">首选版本</span>
                  ) : null}
                  {runtime.suggestedMinVersion ? (
                    <span className="config-badge tabular-nums">
                      建议 ≥ {runtime.suggestedMinVersion}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="runtime-hero__actions">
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
                className="primary-button"
                onClick={() => void checkAuthAndQuota()}
                disabled={authLoading}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                {authLoading ? '检查中…' : '检查账号与配额'}
              </button>
              {onOpenRuntimeDetail ? (
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => onOpenRuntimeDetail(runtime.runtimeId)}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  独立视图
                </button>
              ) : null}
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
                    title={`${displayName} · ${pillText}`}
                  >
                    {pillText}
                  </button>
                );
              })}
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

          {authStatus !== null ? (
            <div className="runtime-auth-panel" aria-label="本机账号与订阅配额">
              <div className="runtime-auth-summary">
                <div className="runtime-auth-summary__facts">
                  <StatusBadge tone={authStatusLabel(authStatus.auth?.status).tone}>
                    {authStatusLabel(authStatus.auth?.status).label}
                  </StatusBadge>
                  {authStatus.auth?.providerId ? (
                    <span className="config-mono">Provider: {authStatus.auth.providerId}</span>
                  ) : null}
                  {authStatus.accountUsage?.plan ? (
                    <span>套餐：{authStatus.accountUsage.plan}</span>
                  ) : null}
                  {authStatus.accountUsage?.rateLimited ? (
                    <StatusBadge tone="blocked">当前已触发限流</StatusBadge>
                  ) : null}
                  <span>
                    检测于 {formatTimestampSafe(authStatus.checkedAt) ?? authStatus.checkedAt}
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
                    {loginBusy ? '正在打开…' : authStatus.loginAction.label ?? '打开官方登录'}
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

              {authStatus.accountUsage ? (
                authStatus.accountUsage.status === 'available' ? (
                  <>
                    {authStatus.accountUsage.windows.length > 0 ? (
                      <div className="runtime-quota-grid">
                        {authStatus.accountUsage.windows.map((win, index) => {
                          const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
                          const fillTone =
                            pct >= 90
                              ? ' runtime-quota-bar__fill--danger'
                              : pct >= 75
                                ? ' runtime-quota-bar__fill--warn'
                                : '';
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
                                  className={`runtime-quota-bar__fill${fillTone}`}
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
                    ) : null}
                    {authStatus.accountUsage.credits?.available ? (
                      <p className="config-muted-block">
                        额度余额：
                        {authStatus.accountUsage.credits.unlimited
                          ? '无上限'
                          : authStatus.accountUsage.credits.balance ?? '可用'}
                      </p>
                    ) : null}
                  </>
                ) : (
                  <p className="config-muted-block" role="status">
                    订阅配额窗口：
                    {authStatus.accountUsage.status === 'reauth_required'
                      ? '需要重新登录本机 CLI 后再查询。'
                      : authStatus.accountUsage.status === 'unsupported'
                        ? '该运行时不提供官方配额查询接口。'
                        : '暂未能读取官方配额窗口。'}
                  </p>
                )
              ) : null}

              {authStatus.login?.display ? (
                <div className="runtime-login-command">
                  <div>
                    <span>
                      可在终端运行 {displayName} 官方登录命令，或点击右侧直接复制完整命令。
                    </span>
                    {authStatus.login.hint ? (
                      <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                        {authStatus.login.hint}
                      </div>
                    ) : null}
                    <div style={{ marginTop: 6 }}>
                      <button
                        type="button"
                        className="config-link"
                        aria-expanded={showLoginCommand}
                        onClick={() => setShowLoginCommand((open) => !open)}
                      >
                        {showLoginCommand ? '收起完整登录命令' : '查看完整登录命令'}
                      </button>
                      {showLoginCommand ? (
                        <div style={{ marginTop: 6 }}>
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
            </div>
          ) : null}
        </div>
      </section>

      {roles !== undefined ? (
        <section className="editorial-sheet runtime-agents-sheet" aria-label="使用此运行环境的智能体">
        <div className="editorial-sheet__section">
          <div className="editorial-sheet__header">
            <div>
              <h2>使用此运行环境的智能体</h2>
              <p>汇总当前使用该 CLI 运行环境的智能体；检查账号或调整默认版本不会隐式改动已有智能体设置。</p>
            </div>
            {onCreateAgentForRuntime ? (
              <button
                type="button"
                className="primary-button"
                onClick={() => onCreateAgentForRuntime(runtime.runtimeId)}
              >
                <Plus size={13} aria-hidden="true" />
                用此 CLI 新建智能体
              </button>
            ) : null}
          </div>
          {linkedAgents.length === 0 ? (
            <p className="config-muted-block" role="status">
              还没有智能体绑定到 {displayName}。
            </p>
          ) : (
            <ul className="runtime-agent-list">
              {linkedAgents.map(({ role, config }) => (
                <li key={role.roleId}>
                  <button
                    type="button"
                    className="runtime-agent-card"
                    disabled={onOpenRole === undefined}
                    onClick={() => onOpenRole?.(role.roleId)}
                  >
                    <ActorAvatar
                      name={role.name}
                      {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
                      size={28}
                    />
                    <span className="runtime-agent-card__body">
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
        </div>
      </section>
      ) : null}

      {authStatus !== null && authStatus.models.length > 0 ? (
        <section className="editorial-sheet runtime-models-sheet" aria-label="本机模型目录">
          <div className="editorial-sheet__section">
            <div className="editorial-sheet__header">
              <div>
                <h2>本机模型目录</h2>
                <p>来自当前 CLI 的官方模型列表；默认标记、推理档位与图像输入均按上报事实展示。</p>
              </div>
              <span className="config-section__hint tabular-nums">
                {authStatus.models.length} 个模型
              </span>
            </div>
            {authStatus.models.length > 6 ? (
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
                没有模型匹配当前搜索。
              </p>
            ) : (
              <ul className="runtime-model-list">
                {filteredModels.map((model) => (
                  <li key={`${model.providerId}:${model.modelId}`}>
                    <span className="runtime-model-list__identity">
                      <strong>{model.displayName ?? model.modelId}</strong>
                      <span className="config-mono">
                        {model.providerId} / {model.modelId}
                      </span>
                    </span>
                    <span className="runtime-model-list__badges">
                      {model.isDefault ? <StatusBadge tone="complete">默认</StatusBadge> : null}
                      {model.efforts?.length ? (
                        <span className="runtime-model-efforts">
                          推理 {model.efforts.join(' · ')}
                        </span>
                      ) : null}
                      {model.input?.includes('image') ? (
                        <StatusBadge tone="neutral">图像输入</StatusBadge>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      ) : null}

      {/* Layer 2: Brand-Level Real Usage Dashboard */}
      <RuntimeUsageDashboard
        kind={runtime.kind}
        preferredRuntimeId={resolvedPreferredId}
        {...(onOpenRole === undefined ? {} : { onOpenRole })}
      />

      {/* Layer 3: Collapsed Diagnostics & Installation Capabilities (Default Collapsed) */}
      <section className="editorial-sheet" aria-label="诊断与安装能力">
        <div className="editorial-sheet__section">
          <button
            type="button"
            className="runtime-collapse-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <span>
              {detailsOpen ? (
                <ChevronDown size={15} aria-hidden="true" />
              ) : (
                <ChevronRight size={15} aria-hidden="true" />
              )}
              诊断与安装能力
              <small>{capabilityEntries.length} 项能力</small>
            </span>
            <small>{detailsOpen ? '收起' : '展开'}</small>
          </button>
        </div>

        {detailsOpen ? (
          <>
            <div className="editorial-sheet__section">
              <div className="editorial-sheet__header">
                <div>
                  <h2>安装位置与来源</h2>
                  <p>当前选中安装实例的完整本机路径，仅在展开诊断面板时显示。</p>
                </div>
                <span className="config-section__hint tabular-nums">
                  登记于 {formatTimestampSafe(runtime.registeredAt) ?? runtime.registeredAt}
                </span>
              </div>
              <div className="runtime-login-command">
                <div>
                  <code>{runtime.executablePath}</code>
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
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

            <div className="editorial-sheet__section">
              <div className="editorial-sheet__header">
                <div>
                  <h2>公开 Capabilities</h2>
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

            {onOpenRuntimeConfig !== undefined ? (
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
            ) : null}
          </>
        ) : null}
      </section>
    </div>
  );
}
