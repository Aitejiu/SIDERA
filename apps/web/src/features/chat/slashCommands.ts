/**
 * Pure slash command & mounted skill matching helpers for ChatComposer.
 * Preserves W11 /cd directory suggestions (`directorySuggestionPrefix(value) !== null`),
 * unknown /command opt-in, and IME safety.
 */
import { isMap, isScalar, parseDocument } from 'yaml';

import { directorySuggestionPrefix } from './directorySuggestions.js';

export interface MountedSkillOption {
  readonly resourceId: string;
  readonly name: string;
  readonly description: string;
  readonly displayName?: string;
}

function normalizeFrontmatterLines(markdown: string): string | undefined {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return undefined;
  const endIndex = normalized.indexOf('\n---', 4);
  if (endIndex < 0) return undefined;
  return normalized.slice(4, endIndex);
}

/**
 * Extracts `name` and `description` from a validated `SKILL.md` YAML
 * frontmatter block identically to `packages/runtime/src/oar/skill-mcp-server.ts`.
 */
export function extractSkillFrontmatterMetadata(
  skillMdContent: string,
  fallbackName: string
): { readonly name: string; readonly description: string } {
  const raw = normalizeFrontmatterLines(skillMdContent);
  if (raw === undefined) {
    return { name: fallbackName, description: '' };
  }
  try {
    const doc = parseDocument(raw, { strict: false });
    if (isMap(doc.contents)) {
      let name = fallbackName;
      let description = '';
      for (const pair of doc.contents.items) {
        if (!isScalar(pair.key) || !isScalar(pair.value)) continue;
        const key = String(pair.key.value);
        const value = pair.value.value;
        if (key === 'name' && typeof value === 'string' && value.trim() !== '') {
          name = value.trim();
        } else if (key === 'description' && typeof value === 'string') {
          description = value.trim();
        }
      }
      return { name, description };
    }
  } catch {
    // Fall back to the validated pin name if frontmatter parsing yields no map.
  }
  return { name: fallbackName, description: '' };
}

export type SlashCommandItem =
  | {
      readonly key: string;
      readonly group: 'command';
      readonly commandId: 'help' | 'status' | 'cd' | 'model' | 'new' | 'permission' | 'compact';
      readonly label: string;
      readonly description: string;
      readonly filterText: string;
      readonly disabled?: boolean;
      readonly disabledReason?: string;
    }
  | {
      readonly key: string;
      readonly group: 'skill';
      readonly skillName: string;
      readonly label: string;
      readonly description: string;
      readonly filterText: string;
    };

/**
 * Extract the slash-menu filter token when the draft is a single-line leading `/query`
 * (before space arguments) and NOT handled by `/cd` directory root suggestions.
 */
export function extractSlashMenuQuery(value: string): string | null {
  if (directorySuggestionPrefix(value) !== null) return null;
  const match = /^\s*\/([^\s\r\n\0]*)$/.exec(value);
  return match ? (match[1] ?? '') : null;
}

export function buildSlashCommandItems(options: {
  readonly hasSettings: boolean;
  readonly hasNewChat: boolean;
  readonly hasPermission?: boolean;
  readonly permissionDisabledReason?: string | null;
  readonly hasCompact?: boolean;
  readonly compactDisabledReason?: string | null;
  readonly mountedSkills: readonly MountedSkillOption[];
}): readonly SlashCommandItem[] {
  const items: SlashCommandItem[] = [
    {
      key: 'cmd:help',
      group: 'command',
      commandId: 'help',
      label: '/help',
      description: '查看当前聊天支持的命令说明',
      filterText: 'help'
    },
    {
      key: 'cmd:status',
      group: 'command',
      commandId: 'status',
      label: '/status',
      description: '记录并查看当前目录、队列与会话状态快照',
      filterText: 'status'
    },
    {
      key: 'cmd:cd',
      group: 'command',
      commandId: 'cd',
      label: '/cd <路径>',
      description: '有序切换当前对话关联的工作区目录',
      filterText: 'cd'
    }
  ];

  if (options.hasSettings) {
    items.push({
      key: 'cmd:model',
      group: 'command',
      commandId: 'model',
      label: '/model',
      description: '打开本轮模型与思考强度覆盖设置',
      filterText: 'model'
    });
  }

  if (options.hasPermission) {
    const permissionReason = options.permissionDisabledReason ?? null;
    items.push({
      key: 'cmd:permission',
      group: 'command',
      commandId: 'permission',
      label: '/permission',
      description: '切换当前对话安全权限模式（或 /permission auto）',
      filterText: 'permission mode',
      ...(permissionReason !== null
        ? { disabled: true, disabledReason: permissionReason }
        : {})
    });
  }

  if (options.hasCompact) {
    const compactReason = options.compactDisabledReason ?? null;
    items.push({
      key: 'cmd:compact',
      group: 'command',
      commandId: 'compact',
      label: '/compact',
      description: '压缩当前对话上下文，释放上下文窗口',
      filterText: 'compact',
      ...(compactReason !== null
        ? { disabled: true, disabledReason: compactReason }
        : {})
    });
  }

  if (options.hasNewChat) {
    items.push({
      key: 'cmd:new',
      group: 'command',
      commandId: 'new',
      label: '/new',
      description: '使用当前智能体新建一段对话',
      filterText: 'new'
    });
  }

  for (const skill of options.mountedSkills) {
    const label = `/${skill.name}`;
    const displaySuffix =
      skill.displayName !== undefined && skill.displayName !== skill.name
        ? `显示名：${skill.displayName}`
        : '';
    const description = skill.description
      ? displaySuffix
        ? `${skill.description}（${displaySuffix}）`
        : skill.description
      : displaySuffix || '调用当前智能体已挂载技能';
    items.push({
      key: `skill:${skill.resourceId}`,
      group: 'skill',
      skillName: skill.name,
      label,
      description,
      filterText: `${skill.name} skill:${skill.name} ${skill.displayName ?? ''} ${skill.description}`.toLowerCase()
    });
  }

  return items;
}

export function filterSlashCommands(
  items: readonly SlashCommandItem[],
  query: string | null
): readonly SlashCommandItem[] {
  if (query === null) return [];
  const normalized = query.trim().toLowerCase();
  if (normalized === '') return items;
  return items.filter((item) => item.filterText.includes(normalized));
}

/**
 * Matches a user-typed leading `/<skillName>` or `/skill:<skillName>` invocation
 * (with optional task prompt body) against the currently mounted skills.
 */
export function parseMountedSkillInvocation(
  value: string,
  mountedSkills: readonly MountedSkillOption[]
): { readonly skillName: string; readonly promptBody: string } | null {
  if (mountedSkills.length === 0 || value.includes('\0')) return null;
  const match = /^[ \t]*\/(?:skill:)?([^\s\r\n\0]+)(?:[ \t]+([\s\S]*)|([\r\n][\s\S]*))?$/.exec(
    value
  );
  if (!match) return null;
  const candidateName = match[1] ?? '';
  if (candidateName === '' || !mountedSkills.some((skill) => skill.name === candidateName)) {
    return null;
  }
  const bodyRaw = match[2] ?? match[3] ?? '';
  return {
    skillName: candidateName,
    promptBody: bodyRaw.trim()
  };
}

/**
 * Formats a mounted skill invocation as a structured non-slash message so it never
 * collides with client `/command` guards or Runtime built-in slash commands.
 */
export function formatSkillInvocationMessage(skillName: string, body: string): string {
  const trimmedBody = body.trim();
  if (trimmedBody === '') return `[Skill: ${skillName}]`;
  if (trimmedBody.startsWith('>')) return `[Skill: ${skillName}]\n${trimmedBody}`;
  return `[Skill: ${skillName}] ${trimmedBody}`;
}

export function parseFormattedSkillMessage(text: string): {
  readonly skillName: string;
  readonly body: string;
} | null {
  const match = /^\[Skill:\s*([^\]]+)\]\s*([\s\S]*)$/.exec(text);
  if (!match) return null;
  const skillName = (match[1] ?? '').trim();
  if (skillName === '') return null;
  return {
    skillName,
    body: (match[2] ?? '').trim()
  };
}

export function appendWorkspacePathToDraft(draft: string, relativePath: string): string {
  const token = `\`${relativePath}\``;
  if (draft.length === 0) return token;
  if (/\s$/.test(draft)) return `${draft}${token}`;
  return `${draft} ${token}`;
}
