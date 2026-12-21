import * as React from 'react';
import { AlertTriangle, Cpu, RefreshCw } from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  AuthMode,
  RuntimeAccountUsage,
  RuntimeAuthStatus,
  RuntimeCheckUpdatesResponse,
  RuntimeModelEntry,
  RuntimeOverviewEntry,
  RuntimeProbeResponse,
  RuntimeUpdateJob,
  RuntimeUpdateJobsResponse,
  RuntimesListResponse
} from '../../shared/types';
import { EmptyState, RuntimeBadge, Spinner, notice } from '../../shared/ui';
import { MachineScopeSwitch } from '../../shared/federation/MachineScopeSwitch';
import { useFederation } from '../../shared/federation/FederationContext';
import { RuntimeDetail } from './RuntimeDetail';
import { RuntimeUpdateCard, RuntimeUpdateJobsCard } from './RuntimeUpdateCard';
import { RuntimesShelf } from './RuntimesShelf';
import { UsageTrendView } from './UsageTrendView';
import { CAPABILITY_ROWS, capabilityValue, isCapabilityOn, runtimeBrandLabel } from './runtimeHelpers';
export interface RuntimesPanelProps {
  readonly authMode: AuthMode;
}

function mergeJobs(
  previous: readonly RuntimeUpdateJob[],
  incoming: readonly RuntimeUpdateJob[]
): readonly RuntimeUpdateJob[] {
  const map = new Map<string, RuntimeUpdateJob>();
  for (const job of previous) map.set(job.id, job);
  for (const job of incoming) map.set(job.id, job);
  return [...map.values()]
    .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt))
    .slice(0, 30);
}
export function RuntimesPanel(props: RuntimesPanelProps): React.ReactElement {
  const federation = useFederation();
  const [scopeMachineId, setScopeMachineId] = React.useState<string | null>(null);
  const activeScopeGeneration = React.useRef(0);
  const selfMachineId = federation.status?.selfMachineId ?? null;
  const remoteMachineId =
    scopeMachineId && selfMachineId && scopeMachineId !== selfMachineId
      ? scopeMachineId
      : null;
  const scopePath = React.useCallback(
    (path: string): string =>
      remoteMachineId ? `/api/m/${encodeURIComponent(remoteMachineId)}${path}` : path,
    [remoteMachineId]
  );
  const [runtimes, setRuntimes] = React.useState<RuntimeOverviewEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [selectedId, setSelectedId] = React.useState('overview');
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
  const [jobs, setJobs] = React.useState<readonly RuntimeUpdateJob[]>([]);
  const [upgradeBusy, setUpgradeBusy] = React.useState(false);

  const loadRuntimes = React.useCallback(async (): Promise<void> => {
    const generation = activeScopeGeneration.current;
    setLoading(true);
    try {
      const response = await apiFetch<RuntimesListResponse>(scopePath('/api/runtimes'));
      if (generation !== activeScopeGeneration.current) return;
      setRuntimes(Array.isArray(response?.runtimes) ? response.runtimes : []);
    } catch (error) {
      if (generation === activeScopeGeneration.current) notice(errorMessage(error), 'bad');
    } finally {
      if (generation === activeScopeGeneration.current) setLoading(false);
    }
  }, [scopePath]);

  const loadJobs = React.useCallback(async (): Promise<void> => {
    const generation = activeScopeGeneration.current;
    try {
      const response = await apiFetch<RuntimeUpdateJobsResponse>(
        scopePath('/api/runtimes/update-jobs')
      );
      if (generation !== activeScopeGeneration.current) return;
      if (Array.isArray(response?.jobs)) {
        setJobs((previous) => mergeJobs(previous, response.jobs));
      }
    } catch {
      // Background receipt refresh is best-effort.
    }
  }, [scopePath]);

  React.useEffect(() => {
    setRuntimes([]);
    setSelectedId('overview');
    setDetailLoading(false);
    setAuth(null);
    setModels([]);
    setUsage(null);
    void loadRuntimes();
    void loadJobs();
  }, [loadRuntimes, loadJobs, remoteMachineId]);

  const activeJobSignature = jobs
    .filter((job) => job.status === 'queued' || job.status === 'running')
    .map((job) => `${job.id}:${job.status}`)
    .join('|');
  React.useEffect(() => {
    if (activeJobSignature.length === 0) return;
    const timer = setTimeout(() => {
      void loadJobs();
    }, 550);
    return () => clearTimeout(timer);
  }, [activeJobSignature, loadJobs]);

  const selectedRuntime =
    selectedId === 'overview'
      ? null
      : (runtimes.find((entry) => entry.id === selectedId) ?? null);

  React.useEffect(() => {
    if (selectedId === 'overview') return;
    if (!selectedRuntime) {
      setSelectedId('overview');
      return;
    }
    setBinaryInput(selectedRuntime.binaryPath ?? '');
    setActiveTab('capabilities');
    let cancelled = false;
    setDetailLoading(true);
    void (async () => {
      const [authRes, modelsRes, usageRes] = await Promise.allSettled([
        apiFetch<RuntimeAuthStatus>(
          scopePath(`/api/runtimes/${encodeURIComponent(selectedId)}/auth`)
        ),
        apiFetch<{ readonly models: RuntimeModelEntry[] }>(
          scopePath(`/api/runtimes/${encodeURIComponent(selectedId)}/models`)
        ),
        apiFetch<RuntimeAccountUsage | null>(
          scopePath(`/api/runtimes/${encodeURIComponent(selectedId)}/usage`)
        )
      ]);
      if (cancelled) return;
      setAuth(
        authRes.status === 'fulfilled' && authRes.value && 'authenticated' in authRes.value
          ? authRes.value
          : null
      );
      setModels(
        modelsRes.status === 'fulfilled' && Array.isArray(modelsRes.value?.models)
          ? [...modelsRes.value.models]
          : []
      );
      setUsage(
        usageRes.status === 'fulfilled' && usageRes.value && 'windows' in usageRes.value
          ? usageRes.value
          : null
      );
      setDetailLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, selectedRuntime?.binaryPath, scopePath]);

  const probeAll = async (): Promise<void> => {
    setProbeBusy(true);
    try {
      const response = await apiRequest<RuntimeProbeResponse>('POST', scopePath('/api/runtimes/probe'), {});
      if (Array.isArray(response?.runtimes)) setRuntimes(response.runtimes);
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
        scopePath('/api/runtimes/check-updates')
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
        scopePath(`/api/runtimes/${encodeURIComponent(selectedRuntime.id)}/binary-path`),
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

  const upgradeRuntimes = async (runtimeIds: readonly string[]): Promise<void> => {
    if (runtimeIds.length === 0) return;
    setUpgradeBusy(true);
    try {
      const response = await apiRequest<RuntimeUpdateJobsResponse>(
        'POST',
        scopePath('/api/runtimes/update-jobs'),
        { runtimeIds: [...runtimeIds] }
      );
      if (Array.isArray(response?.jobs) && response.jobs.length > 0) {
        setJobs((previous) => mergeJobs(previous, response.jobs));
      }
      notice(
        `已提交 ${runtimeIds.length} 个 CLI 的后台升级任务，切换页签仍会持续保留回执`,
        'ok'
      );
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setUpgradeBusy(false);
    }
  };

  const createRoleWithModel = (runtimeId: string, modelId: string): void => {
    try {
      window.dispatchEvent(
        new CustomEvent('sidera:create-role-with-model', {
          detail: { runtimeId, model: modelId }
        })
      );
    } catch {
      // Best-effort cross-panel event.
    }
  };

  const updateSection = (
    <>
      <RuntimeUpdateCard
        updateResult={updateResult}
        updateError={updateError}
        jobsBusy={upgradeBusy}
        onUpgrade={(runtimeIds) => void upgradeRuntimes(runtimeIds)}
      />
      <RuntimeUpdateJobsCard jobs={jobs} />
    </>
  );

  return (
    <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
      <RuntimesShelf
        machineScope={
          <MachineScopeSwitch
            value={scopeMachineId}
            onChange={(next) => {
              activeScopeGeneration.current += 1;
              setScopeMachineId(next);
            }}
          />
        }
        runtimes={runtimes}
        loading={loading}
        selectedId={selectedId}
        probeBusy={probeBusy}
        updateResult={updateResult}
        onSelect={(runtimeId) => {
          setSelectedId(runtimeId);
          setMobileDetailOpen(true);
        }}
        onProbeAll={() => void probeAll()}
      />

      <section className="panel-detail">
        {selectedRuntime ? (
          <RuntimeDetail
            runtime={selectedRuntime}
            authMode={props.authMode}
            auth={auth}
            models={models}
            usage={usage}
            detailLoading={detailLoading}
            activeTab={activeTab}
            binaryInput={binaryInput}
            binaryBusy={binaryBusy}
            checkBusy={checkBusy}
            updateSection={updateSection}
            onTabChange={setActiveTab}
            onBinaryInputChange={setBinaryInput}
            onSaveBinary={(value) => void saveBinaryPath(value)}
            onBackOverview={() => {
              setSelectedId('overview');
              setMobileDetailOpen(true);
            }}
            onCheckUpdates={() => void checkUpdates()}
            onUseModel={createRoleWithModel}
            onMobileBack={() => setMobileDetailOpen(false)}
          />
        ) : (
          <>
            <div className="detail-head">
              <div className="detail-title-row">
                <div className="detail-title-block">
                  <div className="row wrap">
                    <h2>全部运行时总览</h2>
                    <span className="chip">
                      {runtimes.filter((runtime) => runtime.probe?.installed).length} /{' '}
                      {runtimes.length} 已安装
                    </span>
                  </div>
                  <div className="detail-subtitle">
                    <Cpu size={14} aria-hidden="true" />
                    <span>
                      Magpie 对齐的用量与等价费用趋势看板 · OAR 0.155.4 持久批量升级与驱动版本检查
                    </span>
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
              {updateSection}
              <UsageTrendView key={remoteMachineId ?? "self"} kind="all" machineId={remoteMachineId} />
              {loading ? (
                <Spinner label="读取运行时列表…" />
              ) : runtimes.length === 0 ? (
                <EmptyState
                  title="未发现运行时"
                  hint="点击「重新探测本机 CLI」扫描本机安装的 CLI。"
                />
              ) : (
                <div className="runtime-overview-grid">
                  {runtimes.map((runtime) => {
                    const installed = runtime.probe?.installed === true;
                    const caps = runtime.probe?.capabilities;
                    const supportedCount = caps
                      ? CAPABILITY_ROWS.filter((row) =>
                          isCapabilityOn(capabilityValue(caps, row.key))
                        ).length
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
                        <strong>{runtimeBrandLabel(runtime)}</strong>
                        <span className="small muted mono">
                          {runtime.probe?.version
                            ? `版本 ${runtime.probe.version}`
                            : '版本未知'}
                          {runtime.descriptor.minVersion
                            ? ` · 最低 ${runtime.descriptor.minVersion}`
                            : ''}
                        </span>
                        <span className="small muted mono truncate">
                          {runtime.binaryPath
                            ? `自定义：${runtime.binaryPath}`
                            : (runtime.probe?.binaryPath ?? '未探测到可执行文件')}
                        </span>
                        <div className="row wrap">
                          {caps ? <span className="chip">{supportedCount} 项能力</span> : null}
                          {runtime.binaryPath ? (
                            <span className="chip accent">已覆盖二进制</span>
                          ) : null}
                          {runtime.probe?.capabilities?.upgrade ? (
                            <span className="chip">支持后台升级</span>
                          ) : null}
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
