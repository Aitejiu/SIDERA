export interface AgentBuilderDraftPayload {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly skillIds?: readonly string[];
}

export interface AgentBuilderAvailableSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export interface ParsedBuilderDraftResult {
  readonly draft?: AgentBuilderDraftPayload;
  readonly parseFailed: boolean;
}

const OPEN_TAG = '<agent_draft>';
const CLOSE_TAG = '</agent_draft>';
const DRAFT_PREFIX_CANDIDATE = '<agent_draft>';

function sanitizeInlineLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim();
}

export function buildAgentBuilderSystemPrompt(
  availableSkills: readonly AgentBuilderAvailableSkill[]
): string {
  const lines: string[] = [
    '你是 Agent Workbench 的「AI 智能体构建助手」（Agent Builder）。',
    '',
    '## 运行环境与严格只读边界',
    '- 你正运行在一个空白、隔离的规划工作目录中，仅用于通过自然对话帮用户设计或完善一个自定义智能体的配置草稿。',
    '- **严禁探索、读取、修改任何本地代码仓库或用户项目文件**；**严禁执行任何写入、安装、网络修改或高风险命令**。请直接根据用户的文字需求与现有草稿状态作答。',
    '',
    '## 对话风格与产出节奏',
    '- 使用简洁自然的中文（如用户使用英文则用英文）与用户沟通。',
    '- 如果需求明显缺少核心目标或适用范围，可先简要追问 1–2 个关键问题；只要用户描述了足够清晰的职责、场景、工作流或修改要求，请立即给出设计方案，并在回复**最末尾**附带 `<agent_draft>` JSON 块，方便表单实时填充。',
    '- 回复正文与 `<agent_draft>` 分离：正文中简明解释设计要点或变更说明；`<agent_draft>` 仅放在整条回复的最末尾，不要包含多个 `<agent_draft>` 块。',
    '',
    '## 表单字段约束',
    '- `name`：简洁清晰的智能体名称（建议不超过 40 个字符）。',
    '- `description`：简短一句话职责说明（150 字以内）。',
    '- `instructions`：高质量、可执行的 Markdown 系统指令（说明定位、工作步骤、输出标准与边界；简练聚焦，不要堆砌空话）。',
    '- `skillIds`：字符串数组，**只能**从下面列出的可用共享 Skills ID 中挑选与当前智能体职责高度匹配的项目；若无匹配或列表为空，设为 `[]`。'
  ];

  if (availableSkills.length === 0) {
    lines.push('', '## 当前可用的共享 Skills', '（当前工作区暂无可用共享 Skill；`skillIds` 请返回 `[]`。）');
  } else {
    lines.push('', '## 当前可用的共享 Skills（仅可使用以下 ID）');
    for (const skill of availableSkills) {
      const desc = sanitizeInlineLine(skill.description);
      lines.push(
        `- ID: \`${sanitizeInlineLine(skill.id)}\` | 名称: ${sanitizeInlineLine(skill.name)}${
          desc === '' ? '' : ` | 说明: ${desc}`
        }`
      );
    }
  }

  lines.push(
    '',
    '## `<agent_draft>` 输出格式（必须为合法 JSON 对象，放在回复末尾）',
    '<agent_draft>',
    '{',
    '  "name": "示例智能体",',
    '  "description": "一句话职责概括",',
    '  "instructions": "## 角色定位\\n...\\n\\n## 工作规范\\n- ...",',
    '  "skillIds": []',
    '}',
    '</agent_draft>'
  );

  return lines.join('\n');
}

export function encodeBuilderInput(
  userRequest: string,
  currentDraft?: AgentBuilderDraftPayload
): string {
  if (currentDraft === undefined) {
    return `[User Message]\n${userRequest}`;
  }
  const summary: Record<string, unknown> = {};
  if (typeof currentDraft.name === 'string' && currentDraft.name.trim() !== '') {
    summary.name = currentDraft.name.trim();
  }
  if (typeof currentDraft.description === 'string' && currentDraft.description.trim() !== '') {
    summary.description = currentDraft.description.trim();
  }
  if (typeof currentDraft.instructions === 'string' && currentDraft.instructions.trim() !== '') {
    summary.instructions = currentDraft.instructions;
  }
  if (Array.isArray(currentDraft.skillIds) && currentDraft.skillIds.length > 0) {
    summary.skillIds = currentDraft.skillIds;
  }
  if (Object.keys(summary).length === 0) {
    return `[User Message]\n${userRequest}`;
  }
  return `[Current Form State]\n${JSON.stringify(summary, null, 2)}\n\n[User Message]\n${userRequest}`;
}

/**
 * Escapes raw ASCII control characters inside JSON string literals when models
 * emit unescaped newlines/tabs inside multiline fields such as `instructions`.
 */
export function escapeJsonStringControlCharacters(input: string): string {
  let result = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (!inString) {
      if (ch === '"') inString = true;
      result += ch;
      continue;
    }
    if (escaped) {
      escaped = false;
      result += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      result += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      result += ch;
      continue;
    }
    if (ch === '\n') {
      result += '\\n';
    } else if (ch === '\r') {
      result += '\\r';
    } else if (ch === '\t') {
      result += '\\t';
    } else if (ch.charCodeAt(0) < 0x20) {
      result += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    } else {
      result += ch;
    }
  }
  return result;
}

function unwrapJsonFence(candidate: string): string {
  let text = candidate.trim();
  if (!text.startsWith('```')) return text;
  const firstNewline = text.indexOf('\n');
  if (firstNewline === -1) return text;
  text = text.slice(firstNewline + 1);
  if (text.endsWith('```')) {
    text = text.slice(0, -3);
  }
  return text.trim();
}

function parseDraftJson(jsonText: string): unknown {
  try {
    return JSON.parse(jsonText);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return JSON.parse(escapeJsonStringControlCharacters(jsonText));
    }
    throw error;
  }
}

export function parseBuilderDraft(rawText: string): ParsedBuilderDraftResult {
  const startIdx = rawText.lastIndexOf(OPEN_TAG);
  if (startIdx === -1) {
    return { parseFailed: false };
  }

  const afterOpen = rawText.slice(startIdx + OPEN_TAG.length);
  const endIdx = afterOpen.indexOf(CLOSE_TAG);
  let inner: string;
  if (endIdx !== -1) {
    inner = afterOpen.slice(0, endIdx).trim();
  } else {
    const trimmed = unwrapJsonFence(afterOpen);
    if (!trimmed.endsWith('}')) {
      return { parseFailed: true };
    }
    inner = trimmed;
  }

  if (inner === '') {
    return { parseFailed: true };
  }

  const jsonStr = unwrapJsonFence(inner);
  let parsed: unknown;
  try {
    parsed = parseDraftJson(jsonStr);
  } catch {
    return { parseFailed: true };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { parseFailed: true };
  }

  const raw = parsed as Record<string, unknown>;
  const skillIds: string[] = [];
  if (Array.isArray(raw.skillIds)) {
    const seen = new Set<string>();
    for (const item of raw.skillIds) {
      if (typeof item === 'string' && item.trim() !== '') {
        const clean = item.trim();
        if (!seen.has(clean)) {
          seen.add(clean);
          skillIds.push(clean);
        }
      }
    }
  }

  const draft: AgentBuilderDraftPayload = {
    ...(typeof raw.name === 'string' ? { name: raw.name.trim() } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description.trim() } : {}),
    ...(typeof raw.instructions === 'string' ? { instructions: raw.instructions.trim() } : {}),
    ...(raw.skillIds !== undefined ? { skillIds } : {})
  };
  return { draft, parseFailed: false };
}

export function filterBuilderDraftSkills(
  draft: AgentBuilderDraftPayload,
  validSkillIds: ReadonlySet<string>
): AgentBuilderDraftPayload {
  if (draft.skillIds === undefined) return draft;
  return {
    ...draft,
    skillIds: draft.skillIds.filter((id) => validSkillIds.has(id))
  };
}

export function stripBuilderDraft(rawText: string, finalized = false): string {
  let result = rawText;
  // Remove all closed <agent_draft>...</agent_draft> blocks.
  for (;;) {
    const openIdx = result.indexOf(OPEN_TAG);
    if (openIdx === -1) break;
    const closeIdx = result.indexOf(CLOSE_TAG, openIdx + OPEN_TAG.length);
    if (closeIdx === -1) {
      // Unclosed tag at tail — hide from visible reply stream/final text.
      result = result.slice(0, openIdx);
      break;
    }
    result = `${result.slice(0, openIdx)}${result.slice(closeIdx + CLOSE_TAG.length)}`;
  }

  // While streaming, hide partial opening prefix like "<agent_dra" at the very end.
  if (!finalized) {
    const maxLen = Math.min(DRAFT_PREFIX_CANDIDATE.length - 1, result.length);
    for (let len = maxLen; len >= 1; len -= 1) {
      if (result.endsWith(DRAFT_PREFIX_CANDIDATE.slice(0, len))) {
        result = result.slice(0, result.length - len);
        break;
      }
    }
  }

  return result.replace(/\n{3,}/g, '\n\n').trim();
}
