import * as React from 'react';
import { FolderOpen, Users } from 'lucide-react';
import { apiRequest, errorMessage } from '../../shared/api';
import { WorkspaceDirectoryPicker } from '../../shared/directory-picker';
import type {
  AgentProfile,
  AuthMode,
  PickPathResponse
} from '../../shared/types';
import {
  Modal,
  Pick,
  notice,
  type PickOption
} from '../../shared/ui';
import { KeyValueEditor } from './KeyValueEditor';
import {
  applyWorkdirToArgs,
  type McpDraft
} from './mcpTemplates';

export interface McpEditorCardProps {
  readonly draft: McpDraft;
  readonly isNew: boolean;
  readonly authMode: AuthMode;
  readonly secretKeys: readonly string[];
  readonly profiles: readonly AgentProfile[];
  readonly selectedProfileIds: readonly string[];
  readonly onDraftChange: (draft: McpDraft) => void;
  readonly onToggleProfile: (profileId: string) => void;
}

const TRANSPORT_OPTIONS: readonly PickOption<'stdio' | 'http'>[] = [
  { value: 'stdio', label: 'stdio（本机子进程）' },
  { value: 'http', label: 'http（Streamable HTTP）' }
];

export function McpEditorCard(props: McpEditorCardProps): React.ReactElement {
  const { draft } = props;
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [picking, setPicking] = React.useState(false);

  const patch = (next: Partial<McpDraft>): void => {
    props.onDraftChange({ ...draft, ...next });
  };

  const applyWorkdir = (pathValue: string): void => {
    props.onDraftChange({
      ...draft,
      workdir: pathValue,
      argsText: applyWorkdirToArgs(draft.argsText, pathValue)
    });
  };

  const pickFromFinder = async (): Promise<void> => {
    setPicking(true);
    try {
      const response = await apiRequest<PickPathResponse>('POST', '/api/system/pick-path', {
        mode: 'directory',
        title: '选择 MCP 工作目录'
      });
      if (!response.cancelled && typeof response.path === 'string' && response.path.length > 0) {
        applyWorkdir(response.path);
        notice(`已选择 MCP 工作目录：${response.path}`, 'ok');
      }
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setPicking(false);
    }
  };

  return (
    <>
      <div className="card">
        <div className="form-grid">
          <div className="field">
            <label htmlFor="mcp-name">名称</label>
            <input
              id="mcp-name"
              className="input mono"
              value={draft.name}
              disabled={!props.isNew}
              placeholder="例如 local-http-mcp"
              onChange={(event) => patch({ name: event.target.value })}
            />
          </div>
          <div className="field">
            <label>传输方式 transport</label>
            <Pick
              ariaLabel="MCP 传输方式"
              value={draft.transport}
              options={TRANSPORT_OPTIONS}
              disabled={!props.isNew}
              onChange={(value) => patch({ transport: value })}
            />
          </div>
          <div className="field span-2">
            <label htmlFor="mcp-description">描述</label>
            <input
              id="mcp-description"
              className="input"
              value={draft.description}
              placeholder="可选说明"
              onChange={(event) => patch({ description: event.target.value })}
            />
          </div>
          {draft.transport === 'stdio' ? (
            <>
              <div className="field">
                <label htmlFor="mcp-command">可执行命令 command</label>
                <input
                  id="mcp-command"
                  className="input mono"
                  value={draft.command}
                  placeholder="/usr/local/bin/my-mcp"
                  onChange={(event) => patch({ command: event.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="mcp-args">参数 args（每行一个）</label>
                <textarea
                  id="mcp-args"
                  className="textarea mono"
                  value={draft.argsText}
                  placeholder="--stdio&#10;--verbose"
                  onChange={(event) => patch({ argsText: event.target.value })}
                />
              </div>
              <div className="field span-2">
                <label htmlFor="mcp-workdir">工作目录 / 路径 cwd</label>
                <div className="row wrap">
                  <input
                    id="mcp-workdir"
                    className="input mono grow"
                    value={draft.workdir}
                    placeholder="模板中的 /path/to/workspace 会自动替换为该目录"
                    onChange={(event) => applyWorkdir(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn subtle sm"
                    onClick={() => setPickerOpen(true)}
                  >
                    <FolderOpen size={13} aria-hidden="true" />
                    选择目录与路径
                  </button>
                  {props.authMode === 'local_loopback' ? (
                    <button
                      type="button"
                      className="btn ghost sm"
                      disabled={picking}
                      onClick={() => void pickFromFinder()}
                    >
                      {picking ? '正在打开访达…' : '从访达选择'}
                    </button>
                  ) : null}
                </div>
                <span className="field-hint">
                  使用工作区目录选择器或原生访达选择 MCP 工作目录，并同步替换参数中的路径占位符。
                </span>
              </div>
            </>
          ) : (
            <div className="field span-2">
              <label htmlFor="mcp-url">服务 URL</label>
              <input
                id="mcp-url"
                className="input mono"
                value={draft.url}
                placeholder="http://127.0.0.1:8080/mcp"
                onChange={(event) => patch({ url: event.target.value })}
              />
            </div>
          )}
        </div>
      </div>

      <div className="card">
        {draft.transport === 'stdio' ? (
          <KeyValueEditor
            title="环境变量 env"
            keyLabel="环境变量"
            rows={draft.envRows}
            secretKeys={props.secretKeys}
            onChange={(rows) => patch({ envRows: rows })}
          />
        ) : (
          <KeyValueEditor
            title="HTTP Headers"
            keyLabel="Header"
            rows={draft.headerRows}
            secretKeys={props.secretKeys}
            onChange={(rows) => patch({ headerRows: rows })}
          />
        )}
      </div>

      <div className="card mcp-assign-card">
        <div className="card-title">
          <Users size={14} aria-hidden="true" />
          添加即挂载给智能体
        </div>
        {props.profiles.length === 0 ? (
          <span className="small muted">暂无角色可选，保存后仍可在「智能体」面板挂载。</span>
        ) : (
          <div className="checkbox-list">
            {props.profiles.map((profile) => (
              <label className="checkbox-row" key={profile.id}>
                <input
                  type="checkbox"
                  checked={props.selectedProfileIds.includes(profile.id)}
                  onChange={() => props.onToggleProfile(profile.id)}
                />
                <span>
                  {profile.name}（{profile.id}）
                </span>
              </label>
            ))}
          </div>
        )}
        <span className="field-hint">
          保存 MCP 服务时会同步把该服务名写入所选角色的 mcpServerNames。
        </span>
      </div>

      <Modal
        open={pickerOpen}
        title="选择 MCP 工作目录与路径"
        onClose={() => setPickerOpen(false)}
        width={640}
        footer={
          <button type="button" className="btn ghost" onClick={() => setPickerOpen(false)}>
            完成
          </button>
        }
      >
        <WorkspaceDirectoryPicker
          authMode={props.authMode}
          value={draft.workdir}
          onChange={(pathValue) => {
            applyWorkdir(pathValue);
            setPickerOpen(false);
          }}
          ariaLabel="MCP 工作目录选择器"
        />
      </Modal>
    </>
  );
}
