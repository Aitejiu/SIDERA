import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Cpu, RefreshCw, ServerCog, Terminal } from 'lucide-react';

import type {
  CredentialSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { missingLabel } from '../config/format.js';
import { ModelInspectionCard } from '../config/ModelInspectionCard.js';
import { ErrorNotice, LoadingState, SettingsCard, SettingsRow, StatusBadge, type StatusTone } from '../config/layout.js';
import { capabilityCounts, runtimeTitle } from './RuntimesPage.js';

interface RuntimeDetailPageProps {
  readonly runtimeId: string;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly credentials: readonly CredentialSummary[];
  readonly onBack: () => void;
  readonly onOpenRuntimeConfig: (runtimeConfigId: string) => void;
  readonly onObjectTitle: (title: string) => void;
}

function tone(status: string): StatusTone {
  if (status === 'supported') return 'complete';
  if (status === 'unsupported') return 'blocked';
  return 'attention';
}

function statusText(status: string): string {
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
    attachments: '附件'
  };
  return labels[key] ?? '能力项';
}

function capabilityReason(reason: string): string {
  const labels: Record<string, string> = {
    'version-probed': '版本已探测',
    w04a: '已接入',
    'w04b-pending': '待完成核验',
    native_metadata: '原生公开元数据',
    native_permission: '原生权限接口',
    not_probed: '尚未探测',
    not_wired: '尚未接入',
    pending: '待核对'
  };
  return labels[reason] ?? '原因未确认';
}

export function RuntimeDetailPage({
  runtimeId,
  configs,
  credentials,
  onBack,
  onOpenRuntimeConfig,
  onObjectTitle
}: RuntimeDetailPageProps) {
  const [runtime, setRuntime] = useState<RuntimeInstallation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scopeId] = useState(() => crypto.randomUUID());
  const request = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const next = await chatApi.getRuntime(runtimeId);
      if (requestId !== request.current || next.runtimeId !== runtimeId) return;
      setRuntime(next);
      onObjectTitle(runtimeTitle(next));
    } catch (loadError) {
      if (requestId !== request.current) return;
      setRuntime(null);
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      if (requestId === request.current) setLoading(false);
    }
  }, [onObjectTitle, runtimeId]);

  useEffect(() => {
    setRuntime(null);
    setError(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [load]);

  const linked = useMemo(
    () => configs.filter((config) => config.runtimeId === runtimeId),
    [configs, runtimeId]
  );

  if (loading) {
    return (
      <section className="config-page">
        <LoadingState label="正在读取运行时…" />
      </section>
    );
  }
  if (error || runtime === null) {
    return (
      <section className="config-page">
        <button type="button" className="config-back" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          返回运行时目录
        </button>
        <ErrorNotice message={error ?? '找不到这个运行时。'} onRetry={() => void load()} retryLabel="重新读取" />
      </section>
    );
  }

  const counts = capabilityCounts(runtime);
  const capabilityEntries = Object.entries(runtime.capabilities).sort(([left], [right]) =>
    left.localeCompare(right)
  );

  return (
    <section className="config-page runtime-detail" aria-labelledby="runtime-title">
      <div className="config-breadcrumb">
        <button type="button" className="config-link" onClick={onBack}>运行时</button>
        <span aria-hidden="true">/</span>
        <span>{runtimeTitle(runtime)}</span>
      </div>

      <header className="config-detail-header">
        <span className="config-detail-avatar config-detail-avatar--square" aria-hidden="true">
          <Terminal size={22} />
        </span>
        <div className="config-detail-identity">
          <div className="config-detail-titleline">
            <h1 id="runtime-title">{runtimeTitle(runtime)}</h1>
            <StatusBadge tone={counts.unsupported > 0 ? 'attention' : counts.unconfirmed > 0 ? 'attention' : 'complete'}>
              {runtime.kind}
            </StatusBadge>
          </div>
          <p className="config-mono">{runtime.executablePath}</p>
          <div className="config-detail-meta">
            <span><ServerCog size={13} aria-hidden="true" />版本 {runtime.version || '未确认'}</span>
            <span>登记 {new Date(runtime.registeredAt).toLocaleString()}</span>
          </div>
        </div>
        <div className="config-detail-actions">
          <button type="button" className="quiet-button" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新详情
          </button>
        </div>
      </header>

      <div className="runtime-detail__grid">
        <div className="runtime-detail__main">
          <SettingsCard title="公开 Capabilities" description="来自登记时的实际探测；未提供的能力不会推测为支持。">
            {capabilityEntries.length === 0 ? (
              <p className="config-muted-block" role="status">没有可核验的能力记录。</p>
            ) : (
              <ul className="capability-list">
                {capabilityEntries.map(([key, capability]) => (
                  <li key={key}>
                    <div className="capability-list__identity">
                      <strong>{capabilityLabel(key)}</strong>
                      <span>{capabilityReason(capability.reasonCode)}</span>
                    </div>
                    <StatusBadge tone={tone(capability.status)}>{statusText(capability.status)}</StatusBadge>
                  </li>
                ))}
              </ul>
            )}
          </SettingsCard>

          <SettingsCard title="关联运行配置" description="按公开 list 的 runtimeId 关联；不会自动选择其他 Runtime。"
            actions={<span className="config-section__hint">{linked.length} 个</span>}>
            {linked.length === 0 ? (
              <p className="config-muted-block" role="status">还没有运行配置引用这个 Runtime。</p>
            ) : (
              <ul className="simple-link-list">
                {linked.map((config) => (
                  <li key={config.runtimeConfigId}>
                    <button type="button" className="config-link" onClick={() => onOpenRuntimeConfig(config.runtimeConfigId)}>
                      {config.name || config.runtimeConfigId}
                    </button>
                    <span>{config.runnable ? '配置完整' : `待补：${config.missing.map(missingLabel).join('、')}`}</span>
                    <span>修订 {config.revision}</span>
                  </li>
                ))}
              </ul>
            )}
          </SettingsCard>

          <ModelInspectionCard
            runtimeId={runtime.runtimeId}
            scopeId={scopeId}
            credentials={credentials}
          />
          <p className="config-footnote">
            临时检查 scope 为本次页面创建；它不是角色或 Chat，不会写入公开成功对象。检查只在显式点击后执行。
          </p>
        </div>

        <aside className="runtime-detail__aside" aria-label="运行时事实">
          <h2 className="config-section__title">事实边界</h2>
          <dl className="config-facts">
            <div><dt>登记方式</dt><dd>显式 POST 版本探测</dd></div>
            <div><dt>读取/刷新</dt><dd>仅 GET，不探测、不启动</dd></div>
            <div><dt>容量</dt><dd>未提供</dd></div>
            <div><dt>实际负载</dt><dd>未提供</dd></div>
            <div><dt>费用</dt><dd>未提供</dd></div>
            <div><dt>健康/在线</dt><dd>未验证</dd></div>
            <div><dt>支持能力</dt><dd>{counts.supported} 项</dd></div>
            <div><dt>未核验</dt><dd>{counts.unconfirmed} 项</dd></div>
            <div><dt>不支持</dt><dd>{counts.unsupported} 项</dd></div>
          </dl>
          <SettingsRow label="路径来源">
            <span className="config-mono config-readonly">{runtime.executablePath}</span>
          </SettingsRow>
          <p className="config-footnote">
            <Cpu size={13} aria-hidden="true" />
            capabilities 不等于真实认证、推理或模型可用；模型检查结果见上方显式卡片。
          </p>
        </aside>
      </div>
    </section>
  );
}
