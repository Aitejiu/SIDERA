import * as React from 'react';
import { Cable, Save, ShieldCheck, Trash2 } from 'lucide-react';
import type {
  AgentProfile,
  AuthMode,
  McpProbeResult,
  McpQuickTemplate
} from '../../shared/types';
import { EmptyState, Spinner } from '../../shared/ui';
import { McpEditorCard } from './McpEditorCard';
import { McpTemplatesBar } from './McpTemplatesBar';
import type { McpDraft } from './mcpTemplates';

export interface McpDetailProps {
  readonly draft: McpDraft;
  readonly isNew: boolean;
  readonly selectedName: string | null;
  readonly authMode: AuthMode;
  readonly templates: readonly McpQuickTemplate[];
  readonly secretKeys: readonly string[];
  readonly profiles: readonly AgentProfile[];
  readonly selectedProfileIds: readonly string[];
  readonly saving: boolean;
  readonly probeBusy: boolean;
  readonly probe: McpProbeResult | null;
  readonly onDraftChange: (draft: McpDraft) => void;
  readonly onToggleProfile: (profileId: string) => void;
  readonly onPickTemplate: (template: McpQuickTemplate) => void;
  readonly onDelete: () => void;
  readonly onProbe: () => void;
  readonly onSave: () => void;
  readonly onMobileBack: () => void;
}

export function McpDetail(props: McpDetailProps): React.ReactElement {
  const hasTarget = props.isNew || props.selectedName !== null;
  const inlineProbeBlocked = (props.isNew || !props.selectedName) && props.authMode !== 'local_loopback';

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
              <h2>
                {props.isNew || !props.selectedName
                  ? props.isNew
                    ? '新增 MCP 服务'
                    : '选择或新增 MCP 服务'
                  : props.draft.name}
              </h2>
              {!props.isNew && props.selectedName ? (
                <span className="chip">{props.draft.transport}</span>
              ) : null}
            </div>
            <div className="detail-subtitle">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>敏感字段只保存 secretKey 引用，服务端绝不回传密钥明文</span>
            </div>
          </div>
          <div className="detail-actions">
            {props.isNew || !props.selectedName ? null : (
              <button type="button" className="btn danger" onClick={props.onDelete}>
                <Trash2 size={14} aria-hidden="true" />
                删除
              </button>
            )}
            <button
              type="button"
              className="btn ghost"
              onClick={props.onProbe}
              disabled={props.probeBusy || inlineProbeBlocked}
              title={
                inlineProbeBlocked
                  ? '远端设备仅可探测已登记的 MCP 服务名称'
                  : undefined
              }
            >
              <Cable size={14} aria-hidden="true" />
              {props.probeBusy ? '测试中…' : '测试连通性与工具列表'}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={props.onSave}
              disabled={props.saving}
            >
              <Save size={14} aria-hidden="true" />
              {props.saving ? '保存中…' : '保存 MCP'}
            </button>
          </div>
        </div>
      </div>
      <div className="detail-body">
        {!hasTarget ? (
          <EmptyState
            title="未选择 MCP 服务"
            hint="从左侧选择已登记服务，或点击「新增 MCP」/「扫描本机已有 MCP」。"
          />
        ) : (
          <>
            {props.isNew ? (
              <McpTemplatesBar templates={props.templates} onPick={props.onPickTemplate} />
            ) : null}
            <McpEditorCard
              draft={props.draft}
              isNew={props.isNew}
              authMode={props.authMode}
              secretKeys={props.secretKeys}
              profiles={props.profiles}
              selectedProfileIds={props.selectedProfileIds}
              onDraftChange={props.onDraftChange}
              onToggleProfile={props.onToggleProfile}
            />
            {props.probeBusy ? <Spinner label="正在探测 MCP 服务…" /> : null}
            {props.probe ? (
              <div className="card" data-testid="mcp-probe-result">
                <div className="row between wrap">
                  <div className="card-title">
                    <Cable size={15} aria-hidden="true" />
                    探针结果
                  </div>
                  <div className="row wrap">
                    <span className={`chip ${props.probe.ok ? 'ok' : 'bad'}`}>
                      {props.probe.ok ? '握手成功' : '握手失败'}
                    </span>
                    <span className="chip">{props.probe.transport}</span>
                    <span className="chip">{props.probe.durationMs} ms</span>
                  </div>
                </div>
                {props.probe.serverInfo ? (
                  <div className="small muted">
                    服务：{props.probe.serverInfo.name ?? '未知'}{' '}
                    {props.probe.serverInfo.version
                      ? `v${props.probe.serverInfo.version}`
                      : ''}
                    {props.probe.protocolVersion
                      ? ` · 协议 ${props.probe.protocolVersion}`
                      : ''}
                  </div>
                ) : null}
                {props.probe.error ? <div className="error-text">{props.probe.error}</div> : null}
                {props.probe.tools.length > 0 ? (
                  <div className="tool-list">
                    {props.probe.tools.map((tool) => (
                      <div className="tool-item" key={tool.name}>
                        <strong className="mono">{tool.name}</strong>
                        {tool.description ? (
                          <div className="small muted">{tool.description}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="small muted">未返回工具列表。</div>
                )}
              </div>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}
