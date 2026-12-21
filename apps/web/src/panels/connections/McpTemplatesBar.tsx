import * as React from 'react';
import { Sparkles } from 'lucide-react';
import type { McpQuickTemplate } from '../../shared/types';

export interface McpTemplatesBarProps {
  readonly templates: readonly McpQuickTemplate[];
  readonly onPick: (template: McpQuickTemplate) => void;
}

export function McpTemplatesBar(props: McpTemplatesBarProps): React.ReactElement {
  return (
    <div className="card mcp-templates-bar" data-testid="mcp-templates-bar">
      <div className="card-title">
        <Sparkles size={14} aria-hidden="true" />
        MCP 快捷模板（4 大常用服务一键预填）
      </div>
      <div className="row wrap" role="group" aria-label="MCP 快捷模板">
        {props.templates.map((template) => (
          <button
            key={template.id}
            type="button"
            className="btn ghost sm mcp-template-capsule"
            title={template.description}
            aria-label={template.title ?? template.label ?? template.name}
            onClick={() => props.onPick(template)}
          >
            {template.title ?? template.label ?? template.name}
            <span className="chip">{template.transport}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
