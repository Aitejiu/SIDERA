/**
 * Pure, dependency-free tool classification and turn activity summary selector.
 * Shared across CWUX turn timeline and future TWUX project worktree status cards.
 */
import type { ChatTodoItem } from './types.js';
import { extractTodoSummaryFromToolEvent, isTodoToolName } from './todoSummary.js';
import type { TracePreview, TraceTool, TraceToolStatus } from './trace.js';

export type ToolActivityCategory =
  | 'read'
  | 'edit'
  | 'search'
  | 'command'
  | 'todo'
  | 'skill'
  | 'mcp'
  | 'web'
  | 'subagent'
  | 'other';



export interface SemanticToolStep {
  readonly key: string;
  readonly tool: TraceTool;
  readonly category: ToolActivityCategory;
  readonly categoryLabel: string;
  readonly headline: string;
  readonly detailTarget: string | null;
  readonly rawName: string;
  readonly status: TraceToolStatus;
  readonly todoItems?: readonly ChatTodoItem[];
}

export interface TurnActivitySummary {
  readonly hasActivity: boolean;
  readonly hasReasoning: boolean;
  readonly steps: readonly SemanticToolStep[];
  readonly countsByCategory: Readonly<Record<ToolActivityCategory, number>>;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly inProgressCount: number;
  readonly activeHeadline: string | null;
  readonly settledSummaryLabel: string;
}

const CATEGORY_ORDER: readonly ToolActivityCategory[] = [
  'read',
  'edit',
  'search',
  'command',
  'todo',
  'skill',
  'mcp',
  'web',
  'subagent',
  'other'
];

const CATEGORY_LABELS: Readonly<Record<ToolActivityCategory, string>> = {
  read: '读取',
  edit: '编辑',
  search: '搜索',
  command: '命令',
  todo: '待办',
  skill: '技能',
  mcp: 'MCP',
  web: '网页',
  subagent: '子任务',
  other: '工具'
};

const READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item']);
const EDIT_TOOLS = new Set([
  'edit',
  'edit_file',
  'write',
  'write_file',
  'create_file',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'apply_patch',
  'apply_diff',
  'str_replace_editor',
  'patch',
  'filechange',
  'file_edit'
]);
const SEARCH_TOOLS = new Set([
  'grep',
  'search',
  'glob',
  'find_by_name',
  'grep_search',
  'codebase_search',
  'ls',
  'list_dir',
  'find'
]);
const COMMAND_TOOLS = new Set([
  'bash',
  'run_command',
  'shell',
  'exec_command',
  'execute_command',
  'execute_shell',
  'run_shell_command',
  'commandexecution',
  'terminal'
]);
const WEB_TOOLS = new Set([
  'web_search',
  'search_web',
  'websearch',
  'web_fetch',
  'webfetch',
  'read_url_content',
  'fetch_url'
]);
const SUBAGENT_TOOLS = new Set([
  'task',
  'invoke_subagent',
  'spawn_agent',
  'collabtoolcall',
  'subagent',
  'delegate'
]);

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function firstStringField(
  obj: Readonly<Record<string, unknown>>,
  keys: readonly string[]
): string | null {
  for (const key of keys) {
    const val = nonEmptyString(obj[key]);
    if (val !== null) return val;
  }
  return null;
}

function extractJsonStringField(raw: string, key: string): string | null {
  const keyPattern = new RegExp(`"${key}"\\s*:\\s*"`, 'i');
  const match = keyPattern.exec(raw);
  if (match === null) return null;
  let value = '';
  let escaped = false;
  for (let index = match.index + match[0].length; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (escaped) {
      if (char === 'n') value += '\n';
      else if (char === 'r') value += '\r';
      else if (char === 't') value += '\t';
      else if (char === 'u') {
        const hex = raw.slice(index + 1, index + 5);
        if (/^[0-9a-f]{4}$/i.test(hex)) {
          value += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
        } else {
          value += char;
        }
      } else {
        value += char;
      }
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') return value;
    value += char;
  }
  return value === '' ? null : value;
}

function parseInputFields(preview: TracePreview): Readonly<Record<string, string>> {
  const raw = preview.text;
  if (raw === null || raw.trim() === '') return {};

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Readonly<Record<string, unknown>>;
      const out: Record<string, string> = {};
      const path = firstStringField(rec, [
        'file_path',
        'filePath',
        'filepath',
        'path',
        'Path',
        'relativePath',
        'relative_path',
        'target_file',
        'TargetFile',
        'file',
        'filename',
        'directory',
        'DirectoryPath',
        'SearchDirectory'
      ]);
      const command = firstStringField(rec, ['command', 'CommandLine', 'cmd']);
      const query = firstStringField(rec, ['pattern', 'query', 'Query', 'regex', 'glob']);
      const url = firstStringField(rec, ['url', 'Url']);
      const skill = firstStringField(rec, ['skill', 'skillName', 'name']);
      const server = firstStringField(rec, ['server', 'serverName', 'mcpServer']);
      const toolName = firstStringField(rec, ['tool', 'toolName', 'tool_name']);
      const code = firstStringField(rec, ['code', 'script', 'js', 'source']);
      if (path !== null) out.path = path;
      if (command !== null) out.command = command;
      if (query !== null) out.query = query;
      if (url !== null) out.url = url;
      if (skill !== null) out.skill = skill;
      if (server !== null) out.server = server;
      if (toolName !== null) out.toolName = toolName;
      if (code !== null) out.code = code;
      return out;
    }
  } catch {
    // Input preview may be truncated JSON (`…[truncated]`); fall back cleanly below.
  }

  const out: Record<string, string> = {};
  const fallbackKeys: readonly (readonly [string, string])[] = [
    ['file_path', 'path'],
    ['filePath', 'path'],
    ['filepath', 'path'],
    ['path', 'path'],
    ['Path', 'path'],
    ['relativePath', 'path'],
    ['relative_path', 'path'],
    ['TargetFile', 'path'],
    ['filename', 'path'],
    ['command', 'command'],
    ['CommandLine', 'command'],
    ['cmd', 'command'],
    ['pattern', 'query'],
    ['query', 'query'],
    ['Query', 'query'],
    ['url', 'url'],
    ['skill', 'skill'],
    ['name', 'skill'],
    ['server', 'server'],
    ['serverName', 'server'],
    ['mcpServer', 'server'],
    ['toolName', 'toolName'],
    ['tool_name', 'toolName']
  ];
  for (const [jsonKey, targetKey] of fallbackKeys) {
    if (out[targetKey] !== undefined) continue;
    const match = new RegExp(`"${jsonKey}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`).exec(raw);
    if (match?.[1]) {
      const cleaned = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
      if (cleaned.length > 0) out[targetKey] = cleaned;
    }
  }
  for (const codeKey of ['code', 'script', 'js', 'source']) {
    const extracted = extractJsonStringField(raw, codeKey);
    if (extracted !== null && extracted.trim() !== '') {
      out.code = extracted;
      break;
    }
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    out.rawText = trimmed;
  }
  return out;
}

function basenameOf(rawPath: string): string {
  const parts = rawPath.split(/[/\\]+/).filter(Boolean);
  return parts.at(-1) ?? rawPath;
}

function truncateText(text: string, maxChars = 48): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function compactCommandHeadline(command: string): string {
  const firstLine = command.split(/\r?\n/, 1)[0]?.trim() ?? command;
  const shellUnwrapped = /^\/(?:bin|usr\/bin)\/(?:z|ba)?sh\s+-(?:l?c)\s+(['"])(.+)\1$/.exec(firstLine);
  return truncateText((shellUnwrapped?.[2] ?? firstLine).trim(), 48);
}

function compactUrlTarget(urlOrQuery: string): string {
  try {
    const parsed = new URL(urlOrQuery);
    return parsed.hostname || truncateText(urlOrQuery, 40);
  } catch {
    return truncateText(urlOrQuery, 40);
  }
}

function stripNamespacePrefix(rawName: string): string {
  const colonIdx = rawName.lastIndexOf(':');
  const dotIdx = rawName.lastIndexOf('.');
  const cut = Math.max(colonIdx, dotIdx);
  return cut >= 0 && cut < rawName.length - 1 ? rawName.slice(cut + 1) : rawName;
}

const INTERNAL_SKILL_TOOL_NAMES = new Set([
  'read_role_skill',
  'read_role_skill_file',
  'list_role_skills',
  'load_skill',
  'skill'
]);

function formatSkillStepSummary(candidate: string | null | undefined): {
  readonly headline: string;
  readonly detailTarget: string | null;
} {
  const trimmed = candidate?.trim() ?? '';
  if (trimmed === '' || INTERNAL_SKILL_TOOL_NAMES.has(trimmed.toLowerCase())) {
    return { headline: '加载已挂载技能', detailTarget: null };
  }
  return {
    headline: `调用技能 ${truncateText(trimmed, 36)}`,
    detailTarget: trimmed
  };
}

interface CodeModeSummary {
  readonly category: ToolActivityCategory;
  readonly headline: string;
  readonly detailTarget: string | null;
}

export function extractCodeModeSummary(code: string): CodeModeSummary | null {
  const calls: Array<readonly [string, string]> = [];
  const seen = new Set<string>();
  const callPattern = /\btools\s*(?:\[\s*["']([^"']+)["']\s*\]|\.\s*([A-Za-z0-9_-]+))\s*(?:\[\s*["']([^"']+)["']\s*\]|\.\s*([A-Za-z0-9_-]+))\s*\(/g;
  for (const match of code.matchAll(callPattern)) {
    const namespace = match[1] ?? match[2] ?? '';
    const fnName = match[3] ?? match[4] ?? '';
    if (namespace === '' || fnName === '') continue;
    const key = `${namespace}\0${fnName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    calls.push([namespace, fnName]);
  }
  if (calls.length > 0) {
    const isSkillCall =
      calls.some(([namespace, fnName]) => {
        const ns = namespace.toLowerCase();
        return (
          ns === 'sidera-skills' ||
          ns === 'sidera_skills' ||
          fnName === 'read_role_skill' ||
          fnName === 'read_role_skill_file' ||
          fnName === 'list_role_skills'
        );
      });
    if (isSkillCall) {
      const listCall = calls.find(([, fnName]) => fnName === 'list_role_skills');
      if (listCall !== undefined) {
        return { category: 'skill', headline: '查看已挂载技能', detailTarget: null };
      }
      const nameMatch = /(?:name|skill|skillName)\s*:\s*["']([^"']+)["']/.exec(code);
      const summary = formatSkillStepSummary(nameMatch?.[1]);
      return {
        category: 'skill',
        headline: summary.headline,
        detailTarget: summary.detailTarget
      };
    }
    const first = `${calls[0]![0]}/${calls[0]![1]}`;
    if (calls.length > 1) {
      return {
        category: 'mcp',
        headline: `调用 MCP ${truncateText(first, 32)} 等 ${calls.length} 项`,
        detailTarget: calls.map(([namespace, fnName]) => `${namespace}/${fnName}`).join(', ')
      };
    }
    return {
      category: 'mcp',
      headline: `调用 MCP ${truncateText(first, 40)}`,
      detailTarget: first
    };
  }
  const searchMatch = /\bsearch\s*\(\s*(?:["']([^"']*)["']|\{[\s\S]*?(?:query|pattern)\s*:\s*["']([^"']*)["'])?/.exec(
    code
  );
  if (searchMatch !== null) {
    const query = (searchMatch[1] ?? searchMatch[2] ?? '').trim();
    return query === ''
      ? { category: 'search', headline: '检索可用工具', detailTarget: null }
      : {
          category: 'search',
          headline: `检索工具 ${truncateText(query, 36)}`,
          detailTarget: query
        };
  }
  return null;
}

function splitMcpToolName(raw: string): { readonly server: string; readonly tool: string } | null {
  if (raw.startsWith('mcp_')) {
    const rest = raw.slice('mcp_'.length);
    const hashed = /^(.+?)_([0-9a-f]{8})_(.+)$/i.exec(rest);
    if (hashed !== null) return { server: hashed[1]!, tool: hashed[3]! };
    const simple = /^([^_]+)_(.+)$/.exec(rest);
    if (simple !== null) return { server: simple[1]!, tool: simple[2]! };
  }
  const hyphenated = /^([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)_(.+)$/.exec(raw);
  if (hyphenated !== null) return { server: hyphenated[1]!, tool: hyphenated[2]! };
  return null;
}

export function classifySingleTool(tool: TraceTool): SemanticToolStep {
  const rawName = tool.name.trim() || 'tool';
  const lower = rawName.toLowerCase();
  const shortLower = stripNamespacePrefix(rawName).toLowerCase();
  const fields = parseInputFields(tool.input);

  let category: ToolActivityCategory;
  let headline: string;
  let detailTarget: string | null = null;

  const server = (tool.server ?? fields.server ?? '').trim();
  const declaredTool = fields.toolName ?? null;
  const mcpParts = splitMcpToolName(rawName);
  const generic = lower === 'execute' || lower === 'other' || lower === 'tool' || lower === 'fetch';
  const codeText = fields.code ?? (fields.rawText !== undefined ? fields.rawText : null);
  if (isTodoToolName(rawName)) {
    const todoSummary = extractTodoSummaryFromToolEvent(
      { name: rawName, input: tool.input.text ?? '' },
      ''
    );
    const todoItems = todoSummary?.items;
    return {
      key: tool.key,
      tool,
      category: 'todo',
      categoryLabel: CATEGORY_LABELS.todo,
      headline:
        todoSummary === undefined
          ? '更新待办清单'
          : `更新待办清单 (${todoSummary.completed}/${todoSummary.total})`,
      detailTarget: null,
      rawName,
      status: tool.status,
      ...(todoItems === undefined ? {} : { todoItems })
    };
  }
  if (generic && codeText !== null) {
    const summary = extractCodeModeSummary(codeText);
    if (summary !== null) {
      return {
        key: tool.key,
        tool,
        category: summary.category,
        categoryLabel: CATEGORY_LABELS[summary.category],
        headline: summary.headline,
        detailTarget: summary.detailTarget,
        rawName,
        status: tool.status
      };
    }
  }

  if (server !== '') {
    const normalizedServer = server.toLowerCase();
    if (
      normalizedServer === 'sidera-skills' ||
      normalizedServer === 'sidera_skills' ||
      shortLower === 'read_role_skill' ||
      shortLower === 'read_role_skill_file' ||
      shortLower === 'list_role_skills'
    ) {
      category = 'skill';
      if (shortLower === 'list_role_skills' || declaredTool === 'list_role_skills') {
        headline = '查看已挂载技能';
        detailTarget = null;
      } else {
        const skillSummary = formatSkillStepSummary(
          fields.skill ?? declaredTool ?? stripNamespacePrefix(rawName)
        );
        headline = skillSummary.headline;
        detailTarget = skillSummary.detailTarget;
      }
    } else {
      category = 'mcp';
      const shortTool = declaredTool ?? stripNamespacePrefix(rawName);
      const display = `${server}/${shortTool}`;
      headline = `调用 MCP ${truncateText(display, 40)}`;
      detailTarget = display;
    }
  } else if (mcpParts !== null) {
    const normalizedMcpServer = mcpParts.server.toLowerCase();
    const normalizedMcpTool = mcpParts.tool.toLowerCase();
    if (
      normalizedMcpServer === 'sidera-skills' ||
      normalizedMcpServer === 'sidera_skills' ||
      normalizedMcpTool === 'read_role_skill' ||
      normalizedMcpTool === 'read_role_skill_file' ||
      normalizedMcpTool === 'list_role_skills'
    ) {
      category = 'skill';
      if (normalizedMcpTool === 'list_role_skills') {
        headline = '查看已挂载技能';
        detailTarget = null;
      } else {
        const skillSummary = formatSkillStepSummary(
          fields.skill ?? declaredTool ?? mcpParts.tool
        );
        headline = skillSummary.headline;
        detailTarget = skillSummary.detailTarget;
      }
    } else {
      category = 'mcp';
      const display = `${mcpParts.server}/${mcpParts.tool}`;
      headline = `调用 MCP ${truncateText(display, 40)}`;
      detailTarget = display;
    }
  } else if (generic && declaredTool !== null) {
    if (declaredTool === 'list_role_skills') {
      category = 'skill';
      headline = '查看已挂载技能';
      detailTarget = null;
    } else if (
      declaredTool === 'read_role_skill' ||
      declaredTool === 'read_role_skill_file'
    ) {
      category = 'skill';
      const skillSummary = formatSkillStepSummary(fields.skill ?? declaredTool);
      headline = skillSummary.headline;
      detailTarget = skillSummary.detailTarget;
    } else {
      category = 'mcp';
      headline = `调用 MCP ${truncateText(declaredTool, 40)}`;
      detailTarget = declaredTool;
    }
  } else if (generic && fields.command !== undefined) {
    category = 'command';
    const cmd = compactCommandHeadline(fields.command);
    headline = `运行 ${cmd}`;
    detailTarget = fields.command;
  } else if (
    lower.startsWith('sidera_skills__') ||
    shortLower === 'skill' ||
    shortLower === 'load_skill' ||
    shortLower === 'read_role_skill' ||
    shortLower === 'read_role_skill_file' ||
    shortLower === 'list_role_skills'
  ) {
    category = 'skill';
    if (shortLower === 'list_role_skills') {
      headline = '查看已挂载技能';
      detailTarget = null;
    } else {
      const candidate = lower.startsWith('sidera_skills__')
        ? (fields.skill ?? rawName.slice('sidera_skills__'.length))
        : (fields.skill ?? rawName);
      const skillSummary = formatSkillStepSummary(candidate);
      headline = skillSummary.headline;
      detailTarget = skillSummary.detailTarget;
    }
  } else if (lower.startsWith('mcp__') || shortLower === 'mcptoolcall') {
    const mcpSegments = lower.startsWith('mcp__')
      ? rawName.slice('mcp__'.length).split('__').filter(Boolean)
      : [];
    const mcpServer = mcpSegments[0]?.toLowerCase() ?? '';
    if (mcpServer === 'sidera-skills' || mcpServer === 'sidera_skills') {
      category = 'skill';
      const mcpTool = mcpSegments.slice(1).join('_');
      if (mcpTool.toLowerCase() === 'list_role_skills') {
        headline = '查看已挂载技能';
        detailTarget = null;
      } else {
        const skillSummary = formatSkillStepSummary(fields.skill ?? mcpTool);
        headline = skillSummary.headline;
        detailTarget = skillSummary.detailTarget;
      }
    } else {
      category = 'mcp';
      const display =
        mcpSegments.length >= 2
          ? `${mcpSegments[0]}/${mcpSegments.slice(1).join('_')}`
          : lower.startsWith('mcp__')
            ? rawName.slice('mcp__'.length)
            : (fields.skill ?? fields.path ?? fields.command ?? (fields.rawText ? truncateText(fields.rawText, 40) : 'MCP 工具'));
      headline = `调用 MCP ${truncateText(display, 40)}`;
      detailTarget = display;
    }
  } else if (WEB_TOOLS.has(shortLower)) {
    category = 'web';
    const rawTarget = fields.query ?? fields.url ?? (fields.rawText && !fields.rawText.includes('\n') ? fields.rawText : undefined);
    const summaryTarget =
      rawTarget !== undefined ? (fields.url !== undefined ? compactUrlTarget(rawTarget) : truncateText(rawTarget, 40)) : null;
    headline = summaryTarget ? `检索网页 ${summaryTarget}` : '检索网页';
    detailTarget = fields.url ?? fields.query ?? fields.rawText ?? null;
  } else if (READ_TOOLS.has(shortLower)) {
    category = 'read';
    detailTarget = fields.path ?? (fields.rawText && !fields.rawText.includes('\n') ? fields.rawText : null);
    headline = detailTarget ? `读取 ${truncateText(basenameOf(detailTarget), 40)}` : '读取文件';
  } else if (EDIT_TOOLS.has(shortLower)) {
    category = 'edit';
    detailTarget = fields.path ?? (fields.rawText && !fields.rawText.includes('\n') ? fields.rawText : null);
    const outputText = tool.output.text ?? '';
    const isCreate =
      shortLower === 'create_file' ||
      ((shortLower === 'write' || shortLower === 'write_file' || shortLower === 'write_to_file') &&
        !(/\bnot created\b/i.test(outputText)) &&
        (/\b(?:created(?:\s+file)?|new file)\b|已新建|创建新?文件|新建文件/i.test(outputText)));
    headline = isCreate
      ? detailTarget
        ? `新建 ${truncateText(basenameOf(detailTarget), 40)}`
        : '新建文件'
      : detailTarget
        ? `编辑 ${truncateText(basenameOf(detailTarget), 40)}`
        : '编辑文件';
  } else if (SEARCH_TOOLS.has(shortLower)) {
    category = 'search';
    const target = fields.query ?? fields.path ?? (fields.rawText && !fields.rawText.includes('\n') ? fields.rawText : null);
    detailTarget = target;
    headline = target ? `搜索 ${truncateText(target, 40)}` : '检索工作区';
  } else if (COMMAND_TOOLS.has(shortLower)) {
    category = 'command';
    const rawCmd = fields.command ?? fields.rawText ?? null;
    const cmd = rawCmd ? compactCommandHeadline(rawCmd) : null;
    detailTarget = rawCmd;
    headline = cmd ? `运行 ${cmd}` : '运行命令';
  } else if (SUBAGENT_TOOLS.has(shortLower)) {
    category = 'subagent';
    detailTarget = fields.skill ?? fields.query ?? fields.rawText ?? null;
    headline = '委派子任务';
  } else {
    category = 'other';
    detailTarget = fields.path ?? fields.command ?? fields.query ?? null;
    headline = `调用 ${truncateText(rawName, 40)}`;
  }

  return {
    key: tool.key,
    tool,
    category,
    categoryLabel: CATEGORY_LABELS[category],
    headline,
    detailTarget,
    rawName,
    status: tool.status
  };
}

export function summarizeTurnActivity(input: {
  readonly tools: readonly TraceTool[];
  readonly reasoning: string;
  readonly isRunning: boolean;
  readonly hasReplyText?: boolean;
}): TurnActivitySummary {
  const hasReasoning = input.reasoning.trim().length > 0;
  const steps = input.tools.map(classifySingleTool);

  const countsByCategory: Record<ToolActivityCategory, number> = {
    read: 0,
    edit: 0,
    search: 0,
    command: 0,
    todo: 0,
    skill: 0,
    mcp: 0,
    web: 0,
    subagent: 0,
    other: 0
  };
  let completedCount = 0;
  let failedCount = 0;
  let unknownCount = 0;
  let inProgressCount = 0;

  for (const step of steps) {
    countsByCategory[step.category] += 1;
    if (step.status === 'completed') {
      completedCount += 1;
    } else if (step.status === 'failed') {
      failedCount += 1;
    } else if (step.status === 'unknown') {
      unknownCount += 1;
    } else {
      inProgressCount += 1;
    }
  }

  const hasActivity = hasReasoning || steps.length > 0;

  let activeHeadline: string | null = null;
  if (input.isRunning) {
    let activeStep: SemanticToolStep | undefined;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const candidate = steps[i];
      if (candidate && (candidate.status === 'in_progress' || candidate.status === 'pending')) {
        activeStep = candidate;
        break;
      }
    }
    if (activeStep !== undefined) {
      activeHeadline = `正在${activeStep.headline}…`;
    } else if (hasReasoning && !input.hasReplyText) {
      activeHeadline = '正在思考…';
    } else {
      activeHeadline = '正在生成回复…';
    }
  }

  const parts: string[] = [];
  if (steps.length > 0) {
    const breakdown = CATEGORY_ORDER.filter((cat) => countsByCategory[cat] > 0).map(
      (cat) => `${CATEGORY_LABELS[cat]} ${countsByCategory[cat]}`
    );
    parts.push(
      `${hasReasoning ? '思考并执行了' : '执行了'} ${steps.length} 个步骤（${breakdown.join(' · ')}）`
    );
  } else if (hasReasoning) {
    parts.push('已思考');
  }

  return {
    hasActivity,
    hasReasoning,
    steps,
    countsByCategory,
    completedCount,
    failedCount,
    unknownCount,
    inProgressCount,
    activeHeadline,
    settledSummaryLabel: parts.join(' · ')
  };
}
