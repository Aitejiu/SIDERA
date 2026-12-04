/**
 * Pure slash command & mounted skill matching helpers for ChatComposer.
 * Preserves W11 /cd directory suggestions (`directorySuggestionPrefix(value) !== null`),
 * unknown /command opt-in, and IME safety.
 */
import { directorySuggestionPrefix } from './directorySuggestions.js';

export interface MountedSkillOption {
  readonly resourceId: string;
  readonly name: string;
  readonly description: string;
}

export type SlashCommandItem =
  | {
      readonly key: string;
      readonly group: 'command';
      readonly commandId: 'help' | 'status' | 'cd' | 'model' | 'new';
      readonly label: string;
      readonly description: string;
      readonly filterText: string;
    }
  | {
      readonly key: string;
      readonly group: 'skill';
      readonly skillName: string;
      readonly label: string;
      readonly description: string;
      readonly insertText: string;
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
    const label = `/skill:${skill.name}`;
    items.push({
      key: `skill:${skill.resourceId}`,
      group: 'skill',
      skillName: skill.name,
      label,
      description: skill.description || '调用当前智能体已挂载技能',
      insertText: `请使用已挂载技能「${skill.name}」处理：`,
      filterText: `skill:${skill.name} ${skill.description}`.toLowerCase()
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

export function appendWorkspacePathToDraft(draft: string, relativePath: string): string {
  const token = `\`${relativePath}\``;
  if (draft.length === 0) return token;
  if (/\s$/.test(draft)) return `${draft}${token}`;
  return `${draft} ${token}`;
}
