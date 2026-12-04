import type { AgentBuilderDraftPayload } from '../chat/types.js';

export interface BuilderMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly status?: 'streaming' | 'done' | 'error' | 'interrupted';
  readonly draftApplied?: boolean;
  readonly draftParseFailed?: boolean;
  readonly errorMessage?: string;
}

export interface AgentBuilderFormFields {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly skillIds: readonly string[];
}

export const BUILDER_INSPIRATION_PROMPTS: readonly {
  readonly label: string;
  readonly prompt: string;
}[] = [
  {
    label: '代码审查专家',
    prompt: '代码审查专家：严格排查回归风险、测试缺失与边界漏洞'
  },
  {
    label: 'Bug 诊断助手',
    prompt: 'Bug 诊断助手：先复现定位根因，再给出最小验证修复方案'
  },
  {
    label: '研发运维助手',
    prompt: '研发运维助手：汇总日志、状态与发布检查清单'
  }
];

export function createBuilderUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function buildCurrentDraftSnapshot(
  form: AgentBuilderFormFields
): AgentBuilderDraftPayload | undefined {
  const payload: Record<string, unknown> = {};
  if (form.name.trim() !== '') payload.name = form.name.trim();
  if (form.description.trim() !== '') payload.description = form.description.trim();
  if (form.instructions.trim() !== '') payload.instructions = form.instructions;
  if (form.skillIds.length > 0) payload.skillIds = [...form.skillIds];
  return Object.keys(payload).length === 0 ? undefined : (payload as AgentBuilderDraftPayload);
}

export function mergeBuilderDraft(
  current: AgentBuilderFormFields,
  incoming: AgentBuilderDraftPayload,
  validSkillIds: ReadonlySet<string>
): {
  readonly next: AgentBuilderFormFields;
  readonly changedFields: readonly string[];
} {
  const changedFields: string[] = [];
  let name = current.name;
  let description = current.description;
  let instructions = current.instructions;
  let skillIds = current.skillIds;

  if (typeof incoming.name === 'string' && incoming.name.trim() !== '' && incoming.name.trim() !== name) {
    name = incoming.name.trim();
    changedFields.push('名称');
  }
  if (typeof incoming.description === 'string' && incoming.description.trim() !== description) {
    description = incoming.description.trim();
    changedFields.push('简介');
  }
  if (typeof incoming.instructions === 'string' && incoming.instructions !== instructions) {
    instructions = incoming.instructions;
    changedFields.push('系统指令');
  }
  if (Array.isArray(incoming.skillIds)) {
    const filtered = incoming.skillIds.filter((id) => validSkillIds.has(id));
    const prevSet = new Set(skillIds);
    const same =
      filtered.length === skillIds.length && filtered.every((id) => prevSet.has(id));
    if (!same) {
      skillIds = filtered;
      changedFields.push('Skills');
    }
  }

  return {
    next: { name, description, instructions, skillIds },
    changedFields
  };
}
