import * as React from 'react';
import { Eye, FilePlus2, Pencil } from 'lucide-react';
import { MarkdownView, Tabs } from '../../shared/ui';
import { ROLE_PROTOCOL_TEMPLATE } from './roleTemplates';

export interface RolePromptCardProps {
  readonly appendSystemPrompt: string;
  readonly systemPrompt: string;
  readonly onAppendChange: (value: string) => void;
  readonly onSystemChange: (value: string) => void;
}

export function RolePromptCard(props: RolePromptCardProps): React.ReactElement {
  const [mode, setMode] = React.useState<'edit' | 'preview'>('edit');

  const insertTemplate = (): void => {
    const existing = props.appendSystemPrompt.trimEnd();
    const next = existing.length > 0 ? `${existing}\n\n${ROLE_PROTOCOL_TEMPLATE}` : ROLE_PROTOCOL_TEMPLATE;
    props.onAppendChange(next);
    setMode('edit');
  };

  return (
    <div className="card role-prompt-card">
      <div className="row between wrap">
        <div className="card-title">系统提示词</div>
        <div className="row wrap">
          <button type="button" className="btn subtle sm" onClick={insertTemplate}>
            <FilePlus2 size={13} aria-hidden="true" />
            插入角色模板
          </button>
          <Tabs
            ariaLabel="角色指令编辑模式"
            active={mode}
            onChange={(next) => setMode(next as 'edit' | 'preview')}
            tabs={[
              { id: 'edit', label: '编辑', icon: <Pencil size={12} aria-hidden="true" /> },
              { id: 'preview', label: 'Markdown 预览', icon: <Eye size={12} aria-hidden="true" /> }
            ]}
          />
        </div>
      </div>
      <div className="form-grid single">
        <div className="field">
          <label htmlFor="role-append-prompt">追加系统提示词 appendSystemPrompt</label>
          {mode === 'edit' ? (
            <textarea
              id="role-append-prompt"
              className="textarea role-prompt-textarea"
              value={props.appendSystemPrompt}
              placeholder="在 CLI 原生系统提示词后追加角色约定… 可点击「插入角色模板」快速填充协同协议。"
              onChange={(event) => props.onAppendChange(event.target.value)}
            />
          ) : (
            <div className="card soft role-prompt-preview" data-testid="role-prompt-preview">
              {props.appendSystemPrompt.trim().length > 0 ? (
                <MarkdownView content={props.appendSystemPrompt} />
              ) : (
                <span className="small muted">暂无追加指令，切换到「编辑」开始编写。</span>
              )}
            </div>
          )}
        </div>
        <div className="field">
          <label htmlFor="role-system-prompt">完整替换系统提示词 systemPrompt</label>
          <textarea
            id="role-system-prompt"
            className="textarea"
            value={props.systemPrompt}
            placeholder="可选：完全替换底层 CLI 系统提示词（若运行时不支持，预检会提示）"
            onChange={(event) => props.onSystemChange(event.target.value)}
          />
        </div>
      </div>
    </div>
  );
}
