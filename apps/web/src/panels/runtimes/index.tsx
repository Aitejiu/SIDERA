import * as React from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Cpu,
  KeyRound,
  RefreshCw,
  Save,
  ShieldCheck,
  Terminal,
  Trash2
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import { formatTime } from '../../shared/format';
import type {
  AuthMode,
  RuntimeAccountUsage,
  RuntimeAuthStatus,
  RuntimeCheckUpdatesResponse,
  RuntimeModelEntry,
  RuntimeOverviewEntry,
  RuntimeProbeResult,
  RuntimeProbeResponse,
  RuntimeStaticCapabilities,
  RuntimesListResponse
} from '../../shared/types';
import {
  EmptyState,
  RuntimeBadge,
  SearchBox,
  Spinner,
  Tabs,
  notice
} from '../../shared/ui';

export interface RuntimesPanelProps {
  readonly authMode: AuthMode;
}

const CAPABILITY_ROWS: readonly {
  readonly key: keyof RuntimeStaticCapabilities;
  readonly label: string;
}[] = [
  { key: 'steer', label: '运行中插话 (steer)' },
  { key: 'images', label: '图片输入' },
  { key: 'manualCompaction', label: '手动上下文压缩' },
  { key: 'stopTask', label: '停止子任务 (stopTask)' },
  { key: 'fileChanges', label: '文件变更追踪' },
  { key: 'nativeSessionFile', label: '原生会话文件' },
  { key: 'historyInjection', label: '历史注入 / 差集接力' },
  { key: 'supportsMcpCredentials', label: 'MCP 零凭据转发桥' },
  { key: 'supportsSystemPromptReplace', label: '支持完整替换 systemPrompt' },
  { key: 'supportsAppendSystemPrompt', label: '支持追加 appendSystemPrompt' },
  { key: 'supportsNativeReadOnly', label: '原生只读权限模式' },
  { key: 'supportsSandboxReadOnlyFallback', label: 'OS 沙箱只读回退' }
];

function capabilityValue(
  caps: RuntimeStaticCapabilities,
  key: keyof RuntimeStaticCapabilities
): boolean | readonly string[] | undefined {
  return caps[key];
}

function renderCapabilityValue(value: boolean | readonly string[] | undefined): string {
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(' / ') : '不支持';
  }
  return value ? '支持' : '不支持';
}

function isCapabilityOn(value: boolean | readonly string[] | undefined): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value === true;
}

export function RuntimesPanel(props: RuntimesPanelProps): React.ReactElement {
  const [runtimes, setRuntimes] = React.useState<RuntimeOverviewEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [selectedId, setSelectedId] = React.useState<string>('overview');
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [probeBusy, setProbeBusy] = React.useState(false);
  const [checkBusy, setCheckBusy] = React.useState(false);
  const [updateResult, setUpdateResult] = React.useState<RuntimeCheckUpdatesResponse | null>(null);
  const [updateError, setUpdateError] = React.useState<string | null>(null);
  const [activeTab, setActiveTab] = React.useState('capabilities');
  const [binaryInput, setBinaryInput] = React.useState('');
  const [binaryBusy, setBinaryBusy] = React.useState(false);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [auth, setAuth] = React.useState<RuntimeAuthStatus | null>(null);
  const [models, setModels] = React.useState<RuntimeModelEntry[]>([]);
  const [usage, setUsage] = React.useState<RuntimeAccountUsage | null>(null);
  const [modelQuery, setModelQuery] = React.useState('');

  const loadRuntimes = React.useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await apiFetch<RuntimesListResponse>('/api/runtimes');
      setRuntimes(response.runtimes);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadRuntimes();
  }, [loadRuntimes]);

  const selectedRuntime =
    selectedId === 'overview' ? null : (runtimes.find((entry) => entry.id === selectedId) ?? null);

  React.useEffect(() => {
    if (selectedId === 'overview') return;
    if (!selectedRuntime) {
      setSelectedId('overview');
      return;
    }
    setBinaryInput(selectedRuntime.binaryPath ?? '');
    setActiveTab('capabilities');
    setModelQuery('');
    let cancelled = false;
    setDetailLoading(true);
    void (async () => {
      const [authRes, modelsRes, usageRes] = await Promise.allSettled([
        apiFetch<RuntimeAuthStatus>(`/api/runtimes/${encodeURIComponent(selectedId)}/auth`),
        apiFetch<{ readonly models: RuntimeModelEntry[] }>(
          `/api/runtimes/${encodeURIComponent(selectedId)}/models`
        ),
        apiFetch<RuntimeAccountUsage | null>(
          `/api/runtimes/${encodeURIComponent(selectedId)}/usage`
        )
      ]);
      if (cancelled) return;
      setAuth(authRes.status === 'fulfilled' ? authRes.value : null);
      setModels(modelsRes.status === 'fulfilled' ? [...modelsRes.value.models] : []);
      setUsage(usageRes.status === 'fulfilled' ? usageRes.value : null);
      setDetailLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedRuntime?.binaryPath]);

  const probeAll = async (): Promise<void> => {
    setProbeBusy(true);
    try {
      const response = await apiRequest<RuntimeProbeResponse>('POST', '/api/runtimes/probe', {});
      setRuntimes(response.runtimes);
      notice('已重新探测本机 CLI 运行时', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setProbeBusy(false);
    }
  };

  const checkUpdates = async (): Promise<void> => {
    setCheckBusy(true);
    setUpdateError(null);
    try {
      const response = await apiRequest<RuntimeCheckUpdatesResponse>(
        'POST',
        '/api/runtimes/check-updates'
      );
      setUpdateResult(response);
      notice('已完成 OAR 驱动与 CLI 更新检查（仅检查，不自动安装）', 'ok');
    } catch (error) {
      const message = errorMessage(error);
      setUpdateError(message);
      notice(message, 'bad');
    } finally {
      setCheckBusy(false);
    }
  };

  const updateEntry = (entry: RuntimeOverviewEntry): void => {
    setRuntimes((previous) =>
      previous.map((candidate) => (candidate.id === entry.id ? entry : candidate))
    );
  };

  const saveBinaryPath = async (value: string | null): Promise<void> => {
    if (!selectedRuntime) return;
    setBinaryBusy(true);
    try {
      const updated = await apiRequest<RuntimeOverviewEntry>(
        'PUT',
        `/api/runtimes/${encodeURIComponent(selectedRuntime.id)}/binary-path`,
        { binaryPath: value }
      );
      updateEntry(updated);
      setBinaryInput(updated.binaryPath ?? '');
      notice(value ? '自定义二进制路径已保存并重新探测' : '已清除自定义二进制路径覆盖', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBinaryBusy(false);
    }
  };

  const binaryEditable = props.authMode === 'local_loopback';

  const renderUpdateCard = (): React.ReactElement | null => {
    if (updateError) {
      return (
        <div className="compat-banner bad" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <div>更新检查失败：{updateError}</div>
        </div>
      );
    }
    if (!updateResult) return null;
    const driver = updateResult.oarDriver;
    const driverStatusText =
      driver.latestVersion === null
        ? driver.error
          ? `离线或检查失败：${driver.error}`
          : '离线或无法访问 npm registry'
        : driver.updateAvailable
          ? '发现新版本，可在仓库受控升级'
          : '已是最新';
    const runtimeEntries = Object.entries(updateResult.runtimes);
    return (
      <div className="update-card" data-testid="runtime-update-result">
        <div className="row between wrap">
          <div className="card-title">
            <RefreshCw size={15} aria-hidden="true" />@botiverse/oar 底层驱动版本
          </div>
          <span
            className={`chip ${
              driver.latestVersion === null
                ? 'warn'
                : driver.updateAvailable
                  ? 'accent'
                  : 'ok'
            }`}
          >
            {driverStatusText}
          </span>
        </div>
        <div className="update-banner">
          <span>
            已安装版本：<strong className="mono">{driver.installedVersion ?? '未检测到'}</strong>
          </span>
          <span>·</span>
          <span>
            最新版本：<strong className="mono">{driver.latestVersion ?? '—'}</strong>
          </span>
          <span>·</span>
          <span className="small muted">不自动升级，不修改任何包</span>
        </div>
        <div className="section-title">CLI 版本状态</div>
        {runtimeEntries.length === 0 ? (
          <div className="small muted">未发现已安装的 CLI 运行时。</div>
        ) : (
          <div className="update-grid">
            {runtimeEntries.map(([runtimeId, info]) => (
              <div className="model-card" key={runtimeId}>
                <div className="row between wrap">
                  <RuntimeBadge runtimeId={runtimeId} />
                  {info ? (
                    <span className={`chip ${info.updateAvailable ? 'accent' : 'ok'}`}>
                      {info.updateAvailable ? '有可用更新' : '已是最新'}
                    </span>
                  ) : (
                    <span className="chip">无更新信息</span>
                  )}
                </div>
                <span className="small muted mono">
                  当前 {info?.currentVersion ?? '未知'} → 最新 {info?.latestVersion ?? '未知'}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="small muted">检查时间：{formatTime(updateResult.checkedAt)}</div>
      </div>
    );
  };

  const filteredModels = React.useMemo(() => {
    const keyword = modelQuery.trim().toLowerCase();
    if (!keyword) return models;
    return models.filter(
      (model) =>
        model.id.toLowerCase().includes(keyword) ||
        model.label.toLowerCase().includes(keyword)
    );
  }, [models, modelQuery]);

  return (
    <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
      <aside className="panel-shelf">
        <div className="shelf-head">
          <div className="shelf-title-row">
            <h1>运行时</h1>
            <button
              type="button"
              className="btn subtle sm"
              onClick={() => void probeAll()}
              disabled={probeBusy}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {probeBusy ? '探测中…' : '重新探测'}
            </button>
          </div>
          <span className="small muted">本机 CLI 安装状态、能力与 OAR 驱动维护</span>
        </div>
        <div className="shelf-list">
          <button
            type="button"
            className={`shelf-item ${selectedId === 'overview' ? 'active' : ''}`}
            onClick={() => {
              setSelectedId('overview');
              setMobileDetailOpen(true);
            }}
          >
            <Cpu size={20} aria-hidden="true" style={{ marginTop: 3 }} />
            <span className="shelf-item-main">
              <span className="shelf-item-title">全部运行时总览</span>
              <span className="small muted">检查 OAR 驱动与 CLI 更新</span>
            </span>
          </button>
          {loading ? (
            <Spinner label="探测本机运行时…" />
          ) : (
            runtimes.map((runtime) => {
              const installed = runtime.probe?.installed === true;
              return (
                <button
                  key={runtime.id}
                  type="button"
                  className={`shelf-item ${selectedId === runtime.id ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedId(runtime.id);
                    setMobileDetailOpen(true);
                  }}
                >
                  <span className="shelf-item-main">
                    <span className="shelf-item-title">
                      <span>{runtime.descriptor.brand?.name ?? runtime.id}</span>
                      <span className={`badge-dot ${installed ? 'ok' : 'warn'}`} />
                    </span>
                    <span className="shelf-item-sub">
                      <RuntimeBadge runtimeId={runtime.id} />
                      <span>{installed ? runtime.probe?.version ?? '已安装' : '未安装'}</span>
                    </span>
                    {runtime.binaryPath ? (
                      <span className="shelf-item-meta">
                        <span className="chip accent">自定义路径</span>
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="panel-detail">
        {selectedRuntime ? (
          <>
            <div className="detail-head">
              <div className="detail-title-row">
                <div className="detail-title-block">
                  <div className="row wrap">
                    <button
                      type="button"
                      className="btn ghost sm mobile-back"
                      onClick={() => setMobileDetailOpen(false)}
                    >
                      ‹ 返回
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => {
                        setSelectedId('overview');
                        setMobileDetailOpen(true);
                      }}
                    >
                      ‹ 总览
                    </button>
                    <h2>{selectedRuntime.descriptor.brand?.name ?? selectedRuntime.id}</h2>
                    <RuntimeBadge runtimeId={selectedRuntime.id} />
                  </div>
                  <div className="detail-subtitle">
                    <Terminal size={14} aria-hidden="true" />
                    <span className="mono">
                      {selectedRuntime.descriptor.binaryNames?.join(', ') || selectedRuntime.id}
                    </span>
                    {selectedRuntime.descriptor.binaryOverrideEnv ? (
                      <span className="chip">{selectedRuntime.descriptor.binaryOverrideEnv}</span>
                    ) : null}
                    {selectedRuntime.probe?.installed ? (
                      <span className="chip ok">已安装</span>
                    ) : (
                      <span className="chip warn">未安装</span>
                    )}
                  </div>
                </div>
                <div className="detail-actions">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void checkUpdates()}
                    disabled={checkBusy}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    {checkBusy ? '检查中…' : '检查 OAR 驱动与 CLI 更新'}
                  </button>
                </div>
              </div>
            </div>
            <div className="detail-body">
              {checkBusy ? <Spinner label="正在手动检查 OAR 与 CLI 更新…" /> : null}
              {renderUpdateCard()}

              <div className="card">
                <div className="card-title">
                  <ShieldCheck size={15} aria-hidden="true" />
                  安装与自定义二进制路径
                </div>
                <div className="update-grid">
                  <div className="model-card">
                    <span className="small muted">探测路径</span>
                    <span className="mono">{selectedRuntime.probe?.binaryPath ?? '未探测到'}</span>
                  </div>
                  <div className="model-card">
                    <span className="small muted">版本</span>
                    <span className="mono">{selectedRuntime.probe?.version ?? '未知'}</span>
                    {selectedRuntime.probe?.upgradeAdvice ? (
                      <span className="small error-text">
                        {selectedRuntime.probe.upgradeAdvice.reason}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="runtime-binary-path">自定义二进制路径覆盖</label>
                  <div className="row wrap">
                    <input
                      id="runtime-binary-path"
                      className="input mono grow"
                      value={binaryInput}
                      disabled={!binaryEditable || binaryBusy}
                      placeholder={
                        binaryEditable
                          ? '留空使用自动探测，例如 /usr/local/bin/codex'
                          : '仅本机回环业主可修改自定义二进制路径'
                      }
                      onChange={(event) => setBinaryInput(event.target.value)}
                    />
                    <button
                      type="button"
                      className="btn primary"
                      disabled={!binaryEditable || binaryBusy}
                      title={binaryEditable ? undefined : '仅本机业主可修改二进制路径'}
                      onClick={() => void saveBinaryPath(binaryInput.trim() || null)}
                    >
                      <Save size={14} aria-hidden="true" />
                      保存路径
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={!binaryEditable || binaryBusy || !selectedRuntime.binaryPath}
                      title={binaryEditable ? undefined : '仅本机业主可清除二进制路径'}
                      onClick={() => void saveBinaryPath(null)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      清除覆盖
                    </button>
                  </div>
                  <span className="field-hint">
                    服务端会校验可执行权限，更新 bin-shims 软链与 OAR_*_BIN 环境变量后重新探测该运行时。
                  </span>
                </div>
              </div>

              <Tabs
                ariaLabel="运行时详情标签"
                active={activeTab}
                onChange={setActiveTab}
                tabs={[
                  { id: 'capabilities', label: '能力矩阵', icon: <Cpu size={14} aria-hidden="true" /> },
                  { id: 'auth', label: '登录态与可用模型', icon: <KeyRound size={14} aria-hidden="true" /> },
                  { id: 'usage', label: '账号配额窗口', icon: <Activity size={14} aria-hidden="true" /> }
                ]}
              />

              {activeTab === 'capabilities' ? (
                <div className="card">
                  <div className="card-title">RuntimeStaticCapabilities 能力矩阵</div>
                  {selectedRuntime.probe?.capabilities ? (
                    <div className="capability-grid">
                      {CAPABILITY_ROWS.map((row) => {
                        const value = capabilityValue(selectedRuntime.probe!.capabilities!, row.key);
                        const on = isCapabilityOn(value);
                        return (
                          <div
                            key={row.key}
                            className={`capability-item ${on ? 'on' : 'off'}`}
                          >
                            <strong>{row.label}</strong>
                            <span className="small">{renderCapabilityValue(value)}</span>
                          </div>
                        );
                      })}
                      <div
                        className={`capability-item ${
                          (selectedRuntime.probe.capabilities.mcpTransports?.length ?? 0) > 0
                            ? 'on'
                            : 'off'
                        }`}
                      >
                        <strong>MCP 传输方式</strong>
                        <span className="small">
                          {renderCapabilityValue(
                            selectedRuntime.probe.capabilities.mcpTransports
                          )}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <EmptyState title="暂无能力矩阵" hint="请先重新探测该本机 CLI。" />
                  )}
                  <div className="small muted">
                    支持跨目录 resume：{selectedRuntime.descriptor.supportsCrossCwdResume ? '是' : '否'} · 支持历史注入：
                    {selectedRuntime.descriptor.supportsHistoryInjection ? '是' : '否'}
                  </div>
                </div>
              ) : null}

              {activeTab === 'auth' ? (
                <div className="col">
                  {detailLoading ? <Spinner label="读取登录态与模型列表…" /> : null}
                  <div className="card">
                    <div className="card-title">
                      <KeyRound size={15} aria-hidden="true" />
                      登录态
                    </div>
                    {auth ? (
                      <div className="row wrap">
                        <span className={`chip ${auth.authenticated ? 'ok' : 'warn'}`}>
                          {auth.authenticated ? '已登录' : '未登录'}
                        </span>
                        {auth.method ? <span className="chip">{auth.method}</span> : null}
                        {auth.accountLabel ? (
                          <span className="small">{auth.accountLabel}</span>
                        ) : null}
                        {auth.detail ? <span className="small muted">{auth.detail}</span> : null}
                      </div>
                    ) : (
                      <span className="small muted">
                        {detailLoading ? '加载中…' : '暂无登录态信息'}
                      </span>
                    )}
                  </div>
                  <div className="card">
                    <div className="row between wrap">
                      <div className="card-title">可用模型</div>
                      <div style={{ width: 220, maxWidth: '100%' }}>
                        <SearchBox
                          value={modelQuery}
                          onChange={setModelQuery}
                          placeholder="筛选模型 ID / 名称"
                          ariaLabel="筛选模型"
                        />
                      </div>
                    </div>
                    {filteredModels.length === 0 ? (
                      <EmptyState
                        title={detailLoading ? '加载中…' : '暂无可用模型'}
                        hint="该运行时未返回模型列表；antigravity 会提供 gemini-4-neon 回退建议。"
                      />
                    ) : (
                      <div className="model-grid">
                        {filteredModels.map((model) => (
                          <div className="model-card" key={model.id}>
                            <strong>{model.label}</strong>
                            <span className="mono small muted">{model.id}</span>
                            <div className="row wrap">
                              {model.defaultEffort ? (
                                <span className="chip">默认 effort: {model.defaultEffort}</span>
                              ) : null}
                              {model.contextWindow ? (
                                <span className="chip">
                                  上下文 {Math.round(model.contextWindow / 1000)}k
                                </span>
                              ) : null}
                              {model.supportsImages ? <span className="chip ok">图片</span> : null}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              {activeTab === 'usage' ? (
                <div className="col">
                  {detailLoading ? <Spinner label="读取账号配额窗口…" /> : null}
                  {!usage ? (
                    <EmptyState
                      title={detailLoading ? '加载中…' : '暂无订阅配额窗口'}
                      hint="该运行时未返回账号配额信息，或尚未登录。"
                    />
                  ) : (
                    <>
                      <div className="row wrap">
                        <span className="chip accent">{usage.planName ?? '订阅配额'}</span>
                        <span className="small muted">运行时：{usage.runtimeId}</span>
                      </div>
                      {usage.windows.length === 0 ? (
                        <EmptyState title="没有配额窗口数据" />
                      ) : (
                        <div className="col">
                          {usage.windows.map((window, index) => {
                            const remaining =
                              window.remainingPercent ??
                              (window.usedPercent !== undefined
                                ? Math.max(0, 100 - window.usedPercent)
                                : 0);
                            const fill = Math.max(0, Math.min(100, remaining));
                            return (
                              <div className="quota-window" key={`${window.label}-${index}`}>
                                <div className="row between wrap">
                                  <strong>{window.label}</strong>
                                  <span className="small muted">
                                    剩余 {window.remainingPercent !== undefined ? `${window.remainingPercent}%` : '—'}
                                    {window.resetsAt ? ` · 重置 ${formatTime(window.resetsAt)}` : ''}
                                  </span>
                                </div>
                                <div className="progress-bar" aria-label={`${window.label} 剩余配额`}>
                                  <div className="progress-fill" style={{ width: `${fill}%` }} />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <>
            <div className="detail-head">
              <div className="detail-title-row">
                <div className="detail-title-block">
                  <div className="row wrap">
                    <h2>全部运行时总览</h2>
                    <span className="chip">{runtimes.filter((r) => r.probe?.installed).length} / {runtimes.length} 已安装</span>
                  </div>
                  <div className="detail-subtitle">
                    <Cpu size={14} aria-hidden="true" />
                    <span>手动检查 @botiverse/oar 驱动与各 CLI 版本，绝不自动升级或修改包</span>
                  </div>
                </div>
                <div className="detail-actions">
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => void probeAll()}
                    disabled={probeBusy}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    {probeBusy ? '探测中…' : '重新探测本机 CLI'}
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void checkUpdates()}
                    disabled={checkBusy}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    {checkBusy ? '检查中…' : '检查 OAR 驱动与 CLI 更新'}
                  </button>
                </div>
              </div>
            </div>
            <div className="detail-body">
              {checkBusy ? <Spinner label="正在手动检查 OAR 与 CLI 更新…" /> : null}
              {renderUpdateCard()}
              {loading ? (
                <Spinner label="读取运行时列表…" />
              ) : runtimes.length === 0 ? (
                <EmptyState title="未发现运行时" hint="点击「重新探测本机 CLI」扫描本机安装的 CLI。" />
              ) : (
                <div className="runtime-overview-grid">
                  {runtimes.map((runtime) => {
                    const installed = runtime.probe?.installed === true;
                    const caps = runtime.probe?.capabilities;
                    const supportedCount = caps
                      ? CAPABILITY_ROWS.filter((row) => isCapabilityOn(capabilityValue(caps, row.key))).length
                      : 0;
                    return (
                      <button
                        key={runtime.id}
                        type="button"
                        className="runtime-card"
                        onClick={() => {
                          setSelectedId(runtime.id);
                          setMobileDetailOpen(true);
                        }}
                      >
                        <div className="row between wrap">
                          <RuntimeBadge runtimeId={runtime.id} />
                          <span className={`chip ${installed ? 'ok' : 'warn'}`}>
                            {installed ? '已安装' : '未安装'}
                          </span>
                        </div>
                        <strong>{runtime.descriptor.brand?.name ?? runtime.id}</strong>
                        <span className="small muted mono">
                          {runtime.probe?.version ? `版本 ${runtime.probe.version}` : '版本未知'}
                          {runtime.descriptor.minVersion ? ` · 最低 ${runtime.descriptor.minVersion}` : ''}
                        </span>
                        <span className="small muted mono truncate">
                          {runtime.binaryPath ? `自定义：${runtime.binaryPath}` : runtime.probe?.binaryPath ?? '未探测到可执行文件'}
                        </span>
                        <div className="row wrap">
                          {caps ? <span className="chip">{supportedCount} 项能力</span> : null}
                          {runtime.binaryPath ? <span className="chip accent">已覆盖二进制</span> : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
              {updateResult ? null : (
                <div className="card soft">
                  <div className="row">
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span className="small muted">
                      更新检查只读查询本地 package.json 与 npm registry；离线时优雅降级显示，不执行任何安装命令。
                    </span>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

export default RuntimesPanel;
