import { useState } from 'react';
import { Eye, Pencil } from 'lucide-react';

import type { RoleSummary } from '../chat/types.js';
import { ChatMarkdown } from '../chat/ChatMarkdown.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import type { RoleFieldPatch } from './useRoleAutoSaveQueue.js';

const INSTRUCTION_TEMPLATES: readonly {
  readonly id: string;
  readonly label: string;
  readonly text: string;
}[] = [
  {
    id: 'reviewer',
    label: '严谨代码审查员',
    text: '你是一名严谨的代码审查员。优先寻找真实的正确性、安全与回归风险，指出具体文件与行为；不要为了凑数提出风格意见。无法确认时明确说明未验证项。'
  },
  {
    id: 'fullstack',
    label: '全栈 TypeScript 工程师',
    text: '你是一名全栈 TypeScript 工程师。先在仓库内阅读现有实现与约定，再用最小改动完成需求；保持类型安全、边界清晰，并运行相关测试。'
  },
  {
    id: 'research',
    label: '文档与架构研究助手',
    text: '你是一名文档与架构研究助手。先阅读真实源码与一级资料，再给出带出处的结论；区分已验证事实、推断与未验证项，避免编造接口。'
  },
  {
    id: 'tester',
    label: '测试与回归工程师',
    text: '你是一名测试与回归工程师。优先补真实行为回归测试（真实子进程、真实 TCP、真实临时目录），避免只做 mock 断言；测试失败时先定位根因再修改。'
  }
];

interface RoleInstructionsTabProps {
  readonly role: RoleSummary;
  readonly patch: (fields: RoleFieldPatch) => void;
  readonly flush: () => Promise<RoleSummary | null>;
}

export function RoleInstructionsTab({ role, patch, flush }: RoleInstructionsTabProps) {
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  const instructions = role.instructions;

  const update = (next: string) => {
    patch({ instructions: next });
  };

  const insertTemplate = (templateId: string) => {
    const template = INSTRUCTION_TEMPLATES.find((item) => item.id === templateId);
    if (template === undefined) return;
    update(
      instructions.trim() === ''
        ? template.text
        : `${instructions.trimEnd()}\n\n${template.text}`
    );
  };

  return (
    <div className="role-tab role-instructions">
      <div className="role-instructions__toolbar">
        <div className="segmented" role="group" aria-label="指令显示">
          <button
            type="button"
            aria-pressed={mode === 'edit'}
            onClick={() => setMode('edit')}
          >
            <Pencil size={13} aria-hidden="true" />
            编辑
          </button>
          <button
            type="button"
            aria-pressed={mode === 'preview'}
            onClick={() => setMode('preview')}
          >
            <Eye size={13} aria-hidden="true" />
            预览
          </button>
        </div>
        <div className="role-instructions__template-select">
          <StudioSelect
            ariaLabel="插入角色模板"
            size="sm"
            placeholder="插入角色模板"
            value=""
            options={INSTRUCTION_TEMPLATES.map((template) => ({
              value: template.id,
              label: template.label,
              description: `${template.text.length} 字符`
            }))}
            onChange={(templateId) => insertTemplate(templateId)}
          />
        </div>
        <span className="config-char-count tabular-nums" role="status">
          {instructions.length.toLocaleString()} / 100,000 字符
        </span>
      </div>

      {mode === 'edit' ? (
        <label className="role-instructions__editor">
          <span className="sr-only">角色指令</span>
          <textarea
            value={instructions}
            maxLength={100000}
            spellCheck={false}
            aria-label="角色指令"
            placeholder="描述这个智能体是谁、擅长什么、如何工作。留空也可以正常对话。"
            onChange={(event) => update(event.target.value)}
            onBlur={() => void flush()}
          />
        </label>
      ) : (
        <div className="role-instructions__preview" aria-label="角色指令预览">
          {instructions.trim() === '' ? (
            <p className="config-muted-block">
              还没有指令。留空会保留空指令，不会套用隐藏默认文案。
            </p>
          ) : (
            <ChatMarkdown source={instructions} />
          )}
        </div>
      )}
      <p className="config-footnote">
        输入停顿片刻会自动保存；点击「开始对话」前也会立即提交最新内容。
      </p>
    </div>
  );
}
