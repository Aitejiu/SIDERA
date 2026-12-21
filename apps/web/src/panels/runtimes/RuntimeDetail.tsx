import * as React from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  Cpu,
  KeyRound,
  RefreshCw,
  Save,
  ShieldCheck,
  Terminal,
  Trash2
} from 'lucide-react';
import { formatTime } from '../../shared/format';
import type {
  AuthMode,
  RuntimeAccountUsage,
  RuntimeAuthStatus,
  RuntimeModelEntry,
  RuntimeOverviewEntry
} from '../../shared/types';
import {
  EmptyState,
  RuntimeBadge,
  SearchBox,
  Spinner,
  Tabs
} from '../../shared/ui';
import {
  CAPABILITY_ROWS,
  capabilityValue,
  isCapabilityOn,
  renderCapabilityValue,
  runtimeBrandLabel
} from './runtimeHelpers';

export interface RuntimeDetailProps {
  readonly runtime: RuntimeOverviewEntry;
  readonly authMode: AuthMode;
  readonly auth: RuntimeAuthStatus | null;
  readonly models: readonly RuntimeModelEntry[];
  readonly usage: RuntimeAccountUsage | null;
  readonly detailLoading: boolean;
  readonly activeTab: string;
  readonly binaryInput: string;
  readonly binaryBusy: boolean;
  readonly checkBusy: boolean;
  readonly updateSection?: React.ReactNode;
  readonly onTabChange: (tab: string) => void;
  readonly onBinaryInputChange: (value: string) => void;
  readonly onSaveBinary: (value: string | null) => void;
  readonly onBackOverview: () => void;
  readonly onCheckUpdates: () => void;
  readonly onUseModel: (runtimeId: string, modelId: string) => void;
  readonly onMobileBack: () => void;
}

export function RuntimeDetail(props: RuntimeDetailProps): React.ReactElement {
  const { runtime } = props;
  const [modelQuery, setModelQuery] = React.useState('');
  const binaryEditable = props.authMode === 'local_loopback';
  const filteredModels = React.useMemo(() => {
    const keyword = modelQuery.trim().toLowerCase();
    if (!keyword) return props.models;
    return props.models.filter(
      (model) =>
        model.id.toLowerCase().includes(keyword) ||
        model.label.toLowerCase().includes(keyword)
    );
  }, [props.models, modelQuery]);
  const caps = runtime.probe?.capabilities;

  return (
    <>
      <div className="detail-head">
        <div className="detail-title-row">
          <div className="detail-title-block">
            <div className="row wrap">
              <button
                type="button"
                className="btn ghost sm mobile-back"
                onClick={props.onMobileBack}
              >
                ‹ 返回
              </button>
              <button
                type="button"
                className="btn ghost sm"
                onClick={props.onBackOverview}
              >
                ‹ 总览
              </button>
              <h2>{runtimeBrandLabel(runtime)}</h2>
              <RuntimeBadge runtimeId={runtime.id} />
            </div>
            <div className="detail-subtitle">
              <Terminal size={14} aria-hidden="true" />
              <span className="mono">
                {runtime.descriptor.binaryNames?.join(', ') || runtime.id}
              </span>
              {runtime.descriptor.binaryOverrideEnv ? (
                <span className="chip">{runtime.descriptor.binaryOverrideEnv}</span>
              ) : null}
              {runtime.probe?.installed ? (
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
              onClick={props.onCheckUpdates}
              disabled={props.checkBusy}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {props.checkBusy ? '检查中…' : '检查 OAR 驱动与 CLI 更新'}
            </button>
          </div>
        </div>
      </div>
      <div className="detail-body">
        {props.checkBusy ? <Spinner label="正在手动检查 OAR 与 CLI 更新…" /> : null}
        {props.updateSection}

        {props.auth?.trainingOptIn === true ? (
          <div
            className="compat-banner warn training-optin-warning"
            data-testid="training-optin-warning"
            role="alert"
          >
            <AlertTriangle size={15} aria-hidden="true" />
            <div>
              <strong>当前账号/配置开启了厂商模型训练数据共享，请注意代码隐私</strong>
              <div className="small muted">
                OAR 0.155.4 已透传 trainingOptIn 标记，建议在厂商侧或本机配置中关闭训练共享。
              </div>
            </div>
          </div>
        ) : null}

        <div className="card">
          <div className="card-title">
            <ShieldCheck size={15} aria-hidden="true" />
            安装与自定义二进制路径
          </div>
          <div className="update-grid">
            <div className="model-card">
              <span className="small muted">探测路径</span>
              <span className="mono">{runtime.probe?.binaryPath ?? '未探测到'}</span>
            </div>
            <div className="model-card">
              <span className="small muted">版本</span>
              <span className="mono">{runtime.probe?.version ?? '未知'}</span>
              {runtime.probe?.upgradeAdvice ? (
                <span className="small error-text">
                  {runtime.probe.upgradeAdvice.reason}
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
                value={props.binaryInput}
                disabled={!binaryEditable || props.binaryBusy}
                placeholder={
                  binaryEditable
                    ? '留空使用自动探测，例如 /usr/local/bin/codex'
                    : '仅本机回环业主可修改自定义二进制路径'
                }
                onChange={(event) => props.onBinaryInputChange(event.target.value)}
              />
              <button
                type="button"
                className="btn primary"
                disabled={!binaryEditable || props.binaryBusy}
                onClick={() => props.onSaveBinary(props.binaryInput.trim() || null)}
              >
                <Save size={14} aria-hidden="true" />
                保存路径
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={!binaryEditable || props.binaryBusy || !runtime.binaryPath}
                onClick={() => props.onSaveBinary(null)}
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
          active={props.activeTab}
          onChange={props.onTabChange}
          tabs={[
            { id: 'capabilities', label: '能力矩阵', icon: <Cpu size={14} aria-hidden="true" /> },
            {
              id: 'auth',
              label: '登录态与可用模型',
              icon: <KeyRound size={14} aria-hidden="true" />
            },
            {
              id: 'usage',
              label: '账号配额窗口',
              icon: <Activity size={14} aria-hidden="true" />
            }
          ]}
        />

        {props.activeTab === 'capabilities' ? (
          <div className="card">
            <div className="card-title">RuntimeStaticCapabilities 能力矩阵</div>
            {caps ? (
              <div className="capability-grid">
                {CAPABILITY_ROWS.map((row) => {
                  const value = capabilityValue(caps, row.key);
                  const on = isCapabilityOn(value);
                  return (
                    <div key={row.key} className={`capability-item ${on ? 'on' : 'off'}`}>
                      <strong>{row.label}</strong>
                      <span className="small">{renderCapabilityValue(value)}</span>
                    </div>
                  );
                })}
                <div
                  className={`capability-item ${
                    (caps.mcpTransports?.length ?? 0) > 0 ? 'on' : 'off'
                  }`}
                >
                  <strong>MCP 传输方式</strong>
                  <span className="small">{renderCapabilityValue(caps.mcpTransports)}</span>
                </div>
              </div>
            ) : (
              <EmptyState title="暂无能力矩阵" hint="请先重新探测该本机 CLI。" />
            )}
            <div className="small muted">
              支持跨目录 resume：{runtime.descriptor.supportsCrossCwdResume ? '是' : '否'} ·
              支持历史注入：{runtime.descriptor.supportsHistoryInjection ? '是' : '否'}
            </div>
          </div>
        ) : null}

        {props.activeTab === 'auth' ? (
          <div className="col">
            {props.detailLoading ? <Spinner label="读取登录态与模型列表…" /> : null}
            <div className="card">
              <div className="card-title">
                <KeyRound size={15} aria-hidden="true" />
                登录态
              </div>
              {props.auth ? (
                <div className="row wrap">
                  <span className={`chip ${props.auth.authenticated ? 'ok' : 'warn'}`}>
                    {props.auth.authenticated ? '已登录' : '未登录'}
                  </span>
                  {props.auth.method ? <span className="chip">{props.auth.method}</span> : null}
                  {props.auth.accountLabel ? (
                    <span className="small">{props.auth.accountLabel}</span>
                  ) : null}
                  {props.auth.detail ? (
                    <span className="small muted">{props.auth.detail}</span>
                  ) : null}
                </div>
              ) : (
                <span className="small muted">
                  {props.detailLoading ? '加载中…' : '暂无登录态信息'}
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
                  title={props.detailLoading ? '加载中…' : '暂无可用模型'}
                  hint="该运行时未返回模型列表；antigravity 会提供 gemini-4-neon 回退建议。"
                />
              ) : (
                <div className="model-grid">
                  {filteredModels.map((model) => (
                    <div className="model-card" key={model.id} data-model={model.id}>
                      <div className="row between wrap">
                        <strong>{model.label}</strong>
                        <button
                          type="button"
                          className="btn subtle sm"
                          onClick={() => props.onUseModel(runtime.id, model.id)}
                        >
                          <Bot size={12} aria-hidden="true" />
                          用此模型创建智能体
                        </button>
                      </div>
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
                      {model.effortLevels && model.effortLevels.length > 0 ? (
                        <span className="small muted">
                          effortLevels：{model.effortLevels.join(' / ')}
                        </span>
                      ) : null}
                      {model.effortDetails && model.effortDetails.length > 0 ? (
                        <div className="model-effort-details">
                          <span className="small muted">effortDetails：</span>
                          {model.effortDetails.map((detail) => (
                            <span className="small muted" key={detail.id}>
                              {detail.id}
                              {detail.displayName ? ` (${detail.displayName})` : ''}
                              {detail.description ? ` · ${detail.description}` : ''}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}

        {props.activeTab === 'usage' ? (
          <div className="col">
            {props.detailLoading ? <Spinner label="读取账号配额窗口…" /> : null}
            {!props.usage ? (
              <EmptyState
                title={props.detailLoading ? '加载中…' : '暂无订阅配额窗口'}
                hint="该运行时未返回账号配额信息，或尚未登录。"
              />
            ) : (
              <>
                <div className="row wrap">
                  <span className="chip accent">{props.usage.planName ?? '订阅配额'}</span>
                  <span className="small muted">运行时：{props.usage.runtimeId}</span>
                </div>
                {props.usage.windows.length === 0 ? (
                  <EmptyState title="没有配额窗口数据" />
                ) : (
                  <div className="col">
                    {props.usage.windows.map((window, index) => {
                      const remaining =
                        window.remainingPercent ??
                        (window.usedPercent !== undefined ? Math.max(0, 100 - window.usedPercent) : 0);
                      const fill = Math.max(0, Math.min(100, remaining));
                      return (
                        <div className="quota-window" key={`${window.label}-${index}`}>
                          <div className="row between wrap">
                            <strong>{window.label}</strong>
                            <span className="small muted">
                              剩余{' '}
                              {window.remainingPercent !== undefined
                                ? `${window.remainingPercent}%`
                                : '—'}
                              {window.resetsAt ? ` · 重置 ${formatTime(window.resetsAt)}` : ''}
                            </span>
                          </div>
                          <div
                            className="progress-bar"
                            aria-label={`${window.label} 剩余配额`}
                          >
                            <div
                              className="progress-fill"
                              style={{ width: `${fill}%` }}
                            />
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
  );
}
