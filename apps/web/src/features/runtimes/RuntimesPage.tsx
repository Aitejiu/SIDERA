import { useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, Search } from 'lucide-react';

import type {
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { EmptyState, ErrorNotice, LoadingState } from '../config/layout.js';
import { RuntimeBrandIcon } from './RuntimeBrandIcon.js';
import { RuntimeInstallGuide } from './RuntimeInstallGuide.js';
import {
  DEFAULT_RUNTIME_KIND,
  RUNTIME_KINDS,
  classifyInstallationOrigin,
  formatRuntimeVersion,
  formatTimestampSafe,
  groupRuntimesByKind,
  runtimeDisplayName
} from './runtimeCatalog.js';
import { RuntimeWorkspacePane } from './RuntimeWorkspacePane.js';
import { expandHomeInput } from '../chat/recentWorkspaces.js';

interface RuntimesPageProps {
  readonly runtimes: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly settingPreferredKinds?: ReadonlySet<string>;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials?: readonly CredentialSummary[];
  readonly roles?: readonly RoleSummary[];
  readonly runtimeStatuses?: Readonly<Record<string, RuntimeNativeStatus>>;
  readonly onRuntimeStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly onCreateAgentForRuntime?: (
    runtimeId: string,
    model?: { readonly providerId: string; readonly modelId: string }
  ) => void;
  readonly loading: boolean;
  readonly error: string | null;
  readonly syncing?: boolean;
  readonly syncError?: string | null;
  readonly lastSyncedAt?: string | null;
  readonly onRetry: () => void;
  readonly onSyncRuntimes?: () => Promise<void> | void;
  readonly onSetPreferredRuntime?: (kind: string, runtimeId: string) => Promise<void> | void;
  readonly onOpenRuntime: (runtimeId: string) => void;
  readonly onOpenRole?: (roleId: string) => void;
  readonly onOpenRuntimeConfig?: (runtimeConfigId: string) => void;
  readonly onOpenRuntimeConfigs?: () => void;
  readonly onChanged: () => void;
}

export function runtimeTitle(runtime: RuntimeInstallation): string {
  return `${runtimeDisplayName(runtime.kind, runtime.brand)} · ${formatRuntimeVersion(runtime.version)}`;
}

export function RuntimesPage({
  runtimes,
  runtimePreferences = {},
  settingPreferredKinds,
  configs,
  credentials = [],
  roles = [],
  runtimeStatuses = {},
  onRuntimeStatusUpdated,
  onCreateAgentForRuntime,
  loading,
  error,
  syncing = false,
  syncError = null,
  lastSyncedAt = null,
  onRetry,
  onSyncRuntimes,
  onSetPreferredRuntime,
  onOpenRuntime,
  onOpenRole,
  onOpenRuntimeConfig,
  onChanged
}: RuntimesPageProps) {
  const [query, setQuery] = useState('');
  const [selectedKind, setSelectedKind] = useState<string | null>(null);
  const [selectedRuntimeByKind, setSelectedRuntimeByKind] = useState<
    Readonly<Record<string, string>>
  >({});
  const [registerOpen, setRegisterOpen] = useState(false);
  const [registerPath, setRegisterPath] = useState('');
  const [registerKind, setRegisterKind] = useState(DEFAULT_RUNTIME_KIND);

  const brandGroups = useMemo(
    () => groupRuntimesByKind(runtimes, runtimePreferences),
    [runtimePreferences, runtimes]
  );

  const brandAgentCounts = useMemo(() => {
    const configById = new Map(configs.map((config) => [config.runtimeConfigId, config]));
    const kindByRuntimeId = new Map(
      runtimes.map((runtime) => [runtime.runtimeId, runtime.kind] as const)
    );
    const counts = new Map<string, number>();
    for (const role of roles) {
      if (role.archived) continue;
      const config = role.runtimeConfigId === undefined
        ? undefined
        : configById.get(role.runtimeConfigId);
      const kind = config?.runtimeId === undefined
        ? undefined
        : kindByRuntimeId.get(config.runtimeId);
      if (kind === undefined) continue;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    return counts;
  }, [configs, roles, runtimes]);

  const runtimeReady = (runtimeId: string): {
    readonly tone: string;
    readonly label: string;
  } => {
    const status = runtimeStatuses[runtimeId]?.auth?.status;
    if (status === 'present') return { tone: 'is-ready', label: '已就绪' };
    if (status === 'absent' || status === 'invalid') {
      return { tone: 'is-attention', label: '待登录' };
    }
    return { tone: '', label: '未核验' };
  };

  useEffect(() => {
    if (brandGroups.length === 0) {
      setSelectedKind(null);
      return;
    }
    setSelectedKind((current) =>
      current !== null && brandGroups.some((group) => group.kind === current)
        ? current
        : brandGroups[0]!.kind
    );
  }, [brandGroups]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    if (normalizedQuery === '') return brandGroups;
    return brandGroups.filter((group) => {
      if (
        group.displayName.toLowerCase().includes(normalizedQuery) ||
        group.kind.toLowerCase().includes(normalizedQuery)
      ) {
        return true;
      }
      return group.installations.some((inst) => {
        const origin = classifyInstallationOrigin(inst.executablePath).label.toLowerCase();
        return (
          inst.version.toLowerCase().includes(normalizedQuery) ||
          origin.includes(normalizedQuery)
        );
      });
    });
  }, [brandGroups, normalizedQuery]);

  const selectedGroup =
    brandGroups.find((group) => group.kind === selectedKind) ?? brandGroups[0] ?? null;

  const selectedRuntime = useMemo(() => {
    if (selectedGroup === null) return null;
    const pinnedViewId = selectedRuntimeByKind[selectedGroup.kind];
    if (pinnedViewId !== undefined) {
      const found = selectedGroup.installations.find((item) => item.runtimeId === pinnedViewId);
      if (found) return found;
    }
    return selectedGroup.preferred;
  }, [selectedGroup, selectedRuntimeByKind]);

  const openRegister = (initialPath = '', initialKind = DEFAULT_RUNTIME_KIND) => {
    setRegisterPath(initialPath);
    setRegisterKind(initialKind);
    setRegisterOpen(true);
  };

  const handleSelectRuntimeInBrand = (runtimeId: string) => {
    const match = runtimes.find((item) => item.runtimeId === runtimeId);
    if (!match) return;
    setSelectedKind(match.kind);
    setSelectedRuntimeByKind((prev) => ({ ...prev, [match.kind]: match.runtimeId }));
  };

  return (
    <div className="runtimes-studio" aria-label="运行时工作台">
      <aside className="runtimes-rail" aria-label="本机运行时品牌列表">
        <div className="runtimes-rail__header">
          <h1 className="runtimes-rail__title" tabIndex={-1}>
            运行时
          </h1>
          <div className="runtimes-rail__actions">
            {onSyncRuntimes ? (
              <button
                type="button"
                className="icon-button"
                onClick={() => void onSyncRuntimes()}
                disabled={syncing}
                aria-label="同步本机运行时"
                title="扫描并同步本机已安装的 CLI"
              >
                <RefreshCw
                  size={14}
                  className={syncing ? 'spin' : undefined}
                  aria-hidden="true"
                />
              </button>
            ) : null}
            <button
              type="button"
              className="quiet-button"
              onClick={() => openRegister('', DEFAULT_RUNTIME_KIND)}
              style={{ minHeight: 28, padding: '0 8px', fontSize: 12 }}
            >
              <Plus size={13} aria-hidden="true" />
              登记
            </button>
          </div>
        </div>

        <label className="runtimes-rail__search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索运行时"
            placeholder="筛选本机已安装的 CLI…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <div className="runtimes-rail__list">
          <div className="runtimes-rail__group-label">
            <span>本机 CLI 品牌</span>
            <span className="tabular-nums">{filteredGroups.length}</span>
          </div>

          {(loading || syncing) && brandGroups.length === 0 ? (
            <p className="config-loading" style={{ padding: '8px 6px' }} role="status">
              {syncing ? '正在同步本机 CLI…' : '正在读取运行时…'}
            </p>
          ) : filteredGroups.length === 0 ? (
            <p className="config-muted-block" style={{ margin: '4px 6px' }}>
              {brandGroups.length === 0 ? '尚未检测到已安装 CLI' : '无匹配 CLI 品牌'}
            </p>
          ) : (
            <ul className="runtimes-rail__items" aria-label="已安装运行时品牌">
              {filteredGroups.map((group) => {
                const isSelected = selectedGroup?.kind === group.kind;
                const preferredOrigin = classifyInstallationOrigin(
                  group.preferred.executablePath
                ).label;
                const subtitle = `${formatRuntimeVersion(group.preferred.version)} · ${preferredOrigin}`;
                const multiCount = group.installations.length;
                const agentCount = brandAgentCounts.get(group.kind) ?? 0;
                const ready = runtimeReady(group.preferred.runtimeId);
                return (
                  <li key={group.kind}>
                    <button
                      type="button"
                      className={`runtimes-rail__item${isSelected ? ' is-selected' : ''}`}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => setSelectedKind(group.kind)}
                      title={`${group.displayName} · ${subtitle} · ${ready.label}${
                        agentCount > 0 ? ` · ${agentCount} 个智能体` : ''
                      }`}
                    >
                      <RuntimeBrandIcon kind={group.kind} brand={group.brand} size={16} />
                      <span className="runtimes-rail__item-body">
                        <span className="runtimes-rail__item-name">
                          {group.displayName}
                          <span
                            className={`runtime-choice__dot ${ready.tone}`.trim()}
                            title={ready.label}
                            aria-label={ready.label}
                          />
                        </span>
                        <span className="runtimes-rail__item-sub">{subtitle}</span>
                      </span>
                      <span className="runtimes-rail__item-badges">
                        {agentCount > 0 ? (
                          <span className="runtimes-rail__agents tabular-nums">
                            {agentCount} 个智能体
                          </span>
                        ) : null}
                        {multiCount > 1 ? (
                          <span className="runtimes-rail__count-badge tabular-nums">
                            {multiCount} 个版本
                          </span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      <section className="runtimes-stage" aria-label="运行时详情与用量">
        {error ? (
          <div className="runtimes-stage__inner" style={{ marginBottom: 14 }}>
            <ErrorNotice message={error} onRetry={onRetry} />
          </div>
        ) : null}

        {syncError ? (
          <div className="runtimes-stage__inner" style={{ marginBottom: 14 }}>
            <ErrorNotice
              message={`同步本机运行时失败：${syncError}`}
              {...(onSyncRuntimes ? { onRetry: () => void onSyncRuntimes(), retryLabel: '重新同步' } : {})}
            />
          </div>
        ) : null}

        {(loading || syncing) && brandGroups.length === 0 ? (
          <div className="runtimes-stage__inner">
            <LoadingState
              label={syncing ? '正在同步本机已安装的 CLI 运行时…' : '正在读取运行时…'}
            />
          </div>
        ) : selectedGroup !== null && selectedRuntime !== null ? (
          <RuntimeWorkspacePane
            key={selectedGroup.kind}
            runtime={selectedRuntime}
            cachedStatus={runtimeStatuses[selectedRuntime.runtimeId]}
            sameKindRuntimes={selectedGroup.installations}
            preferredRuntimeId={selectedGroup.preferred.runtimeId}
            settingPreferred={settingPreferredKinds?.has(selectedGroup.kind) ?? false}
            configs={configs}
            credentials={credentials}
            roles={roles}
            headingLevel="h2"
            onSelectRuntime={handleSelectRuntimeInBrand}
            {...(onSetPreferredRuntime === undefined ? {} : { onSetPreferredRuntime })}
            onOpenRuntimeDetail={onOpenRuntime}
            {...(onOpenRole === undefined ? {} : { onOpenRole })}
            {...(onOpenRuntimeConfig === undefined ? {} : { onOpenRuntimeConfig })}
            {...(onCreateAgentForRuntime === undefined ? {} : { onCreateAgentForRuntime })}
            {...(onRuntimeStatusUpdated === undefined ? {} : { onRuntimeStatusUpdated })}
          />
        ) : (
          <div className="runtimes-stage__inner">
            <section className="editorial-sheet" aria-label="未检测到本机运行时">
              <div className="editorial-sheet__section">
                <EmptyState
                  title="暂未检测到本机 CLI 运行时"
                  description={
                    lastSyncedAt
                      ? `上次同步于 ${formatTimestampSafe(lastSyncedAt) ?? lastSyncedAt}。安装任一受支持的 CLI 后点击同步，或手动指定可执行文件绝对路径。`
                      : '当前工作台未发现已安装的 CLI；你可以重新同步本机环境，或手动登记自定义路径。'
                  }
                  action={
                    <div className="config-page__actions">
                      {onSyncRuntimes ? (
                        <button
                          type="button"
                          className="primary-button"
                          onClick={() => void onSyncRuntimes()}
                          disabled={syncing}
                        >
                          <RefreshCw
                            size={13}
                            className={syncing ? 'spin' : undefined}
                            aria-hidden="true"
                          />
                          同步本机 CLI
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="quiet-button"
                        onClick={() => openRegister('', DEFAULT_RUNTIME_KIND)}
                      >
                        <Plus size={13} aria-hidden="true" />
                        手动登记路径
                      </button>
                    </div>
                  }
                />
                <RuntimeInstallGuide />
              </div>
            </section>
          </div>
        )}
      </section>

      {registerOpen ? (
        <RegisterRuntimeDialog
          initialExecutablePath={registerPath}
          initialKind={registerKind}
          onClose={() => setRegisterOpen(false)}
          onRegistered={(runtime) => {
            setRegisterOpen(false);
            setSelectedKind(runtime.kind);
            setSelectedRuntimeByKind((prev) => ({
              ...prev,
              [runtime.kind]: runtime.runtimeId
            }));
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

function RegisterRuntimeDialog({
  initialExecutablePath,
  initialKind,
  onClose,
  onRegistered
}: {
  readonly initialExecutablePath: string;
  readonly initialKind: string;
  readonly onClose: () => void;
  readonly onRegistered: (runtime: RuntimeInstallation) => void;
}) {
  const [executablePath, setExecutablePath] = useState(initialExecutablePath);
  const [kind, setKind] = useState(initialKind || DEFAULT_RUNTIME_KIND);
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const expandExecutablePath = async (rawPath: string): Promise<string> => {
    const trimmed = rawPath.trim();
    if (!trimmed.startsWith('~')) return trimmed;
    const browse = await chatApi.browseWorkspaceDirectories();
    const homeDirectory = browse.homeDirectory ?? null;
    if (homeDirectory === null) {
      throw new Error(
        '当前未开放主目录快捷展开，请点击「浏览选择…」或输入以 / 开头的绝对路径。'
      );
    }
    return expandHomeInput(trimmed, homeDirectory);
  };

  const browseExecutable = async () => {
    if (browsing || busy) return;
    setBrowsing(true);
    setError(null);
    try {
      const candidate = executablePath.trim();
      const result = await chatApi.pickSystemPath({
        mode: 'file',
        prompt: '选择本机 CLI 可执行文件',
        ...(candidate.startsWith('/') ? { defaultPath: candidate } : {}),
        authorizeWorkspace: false
      });
      if (!result.cancelled && result.path !== null) {
        setExecutablePath(result.path);
      }
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : String(pickError));
    } finally {
      setBrowsing(false);
    }
  };

  const submit = async () => {
    if (busy) return;
    if (executablePath.trim() === '') {
      setError('请填写本机可执行文件的绝对路径。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const resolvedPath = await expandExecutablePath(executablePath.trim());
      const runtime = await chatApi.registerRuntime(resolvedPath, kind);
      onRegistered(runtime);
    } catch (registerError) {
      setError(registerError instanceof Error ? registerError.message : String(registerError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="登记本机运行时"
      description="仅在你确认提交时运行版本探测并写入安装记录；同类不同路径将作为独立版本保留。"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => void submit()}
            disabled={busy}
          >
            {busy ? '正在探测版本…' : '登记并探测版本'}
          </button>
        </>
      }
    >
      <div className="config-form">
        {error ? <ErrorNotice message={error} /> : null}
        <div className="field">
          <span>运行时类型</span>
          <StudioSelect
            ariaLabel="运行时类型"
            value={kind}
            disabled={busy}
            searchable
            options={RUNTIME_KINDS.map((entry) => ({
              value: entry.kind,
              label: entry.displayName,
              description: entry.primaryCommand
            }))}
            onChange={(nextKind) => setKind(nextKind)}
          />
        </div>
        <label className="field">
          <span>可执行文件绝对路径</span>
          <div className="path-field-row">
            <input
              value={executablePath}
              onChange={(event) => setExecutablePath(event.target.value)}
              placeholder="/usr/local/bin/opencode 或 ~/bin/opencode"
              spellCheck={false}
              disabled={busy}
              autoFocus
            />
            <button
              type="button"
              className="quiet-button"
              disabled={busy || browsing}
              onClick={() => void browseExecutable()}
            >
              {browsing ? '正在打开…' : '浏览选择…'}
            </button>
          </div>
        </label>
      </div>
    </Dialog>
  );
}
