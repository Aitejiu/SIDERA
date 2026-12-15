import type { HostTool, ServedMcpTools } from '@botiverse/oar';
import { isMap, isScalar, parseDocument } from 'yaml';

import type { RuntimeHandoffTurn } from '../contracts.js';
import { RuntimeModuleError } from '../errors.js';
import type { ValidatedSkillPackageFile } from '../resource-content.js';

export const SIDERA_SKILLS_MCP_SERVER_NAME = 'sidera-skills';
export const MAX_INLINE_SKILL_PROMPT_CHARS = 24_000;

export interface PreparedRoleSkill {
  readonly resourceId: string;
  readonly revision: number;
  readonly name: string;
  readonly description: string;
  readonly sourceDigest: string;
  readonly files: ReadonlyMap<string, ValidatedSkillPackageFile>;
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
 * frontmatter block without loading the body into the first-screen prompt.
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

const HOST_SKILL_ROOTS_NOTE =
  '`~/.agents/skills`, `~/.codex/skills`, `~/.claude/skills`, or `~/.gemini/`';

export const NO_MOUNTED_SKILLS_SYSTEM_BOUNDARY = `Skill isolation policy: No skills are mounted for this agent. You MUST NOT load, read, or invoke host-global SKILL.md files from ${HOST_SKILL_ROOTS_NOTE}.`;

function mountedSkillsAllowlistBoundary(skills: readonly PreparedRoleSkill[]): string {
  const names = skills.map((skill) => `\`${skill.name}\``).join(', ');
  return `Skill isolation policy: The complete allowlist of skills authorized for this agent is: ${names}. You MUST NOT load, read, or invoke any other skills or host-global SKILL.md files from ${HOST_SKILL_ROOTS_NOTE}.`;
}

/**
 * Combines explicit role instructions with a compact catalog index of mounted
 * skills (`name` + `description` only) and an explicit skill-isolation boundary.
 * Full `SKILL.md` contents and bundled files are fetched on demand through the
 * local `sidera-skills` MCP tools.
 */
export function buildRoleSkillSystemPrompt(
  instructions: readonly string[],
  skills: readonly PreparedRoleSkill[]
): string | undefined {
  const sections: string[] = [];
  const instructionText = instructionTextOf(instructions);
  if (instructionText !== '') {
    sections.push(instructionText);
  }
  if (skills.length === 0) {
    sections.push(NO_MOUNTED_SKILLS_SYSTEM_BOUNDARY);
  } else {
    const catalogLines = skills.map((skill) =>
      skill.description !== ''
        ? `- ${skill.name}: ${skill.description}`
        : `- ${skill.name}`
    );
    sections.push(
      [
        'Mounted role skills (on-demand via MCP server `sidera-skills`):',
        ...catalogLines,
        mountedSkillsAllowlistBoundary(skills),
        'When a task needs a mounted skill specification or bundled asset, call `read_role_skill` with `{ "skillName": "<name>" }` to read its `SKILL.md` and file list, or `read_role_skill_file` with `{ "skillName": "<name>", "relativePath": "<path>" }` to read a listed file.'
      ].join('\n')
    );
  }
  return sections.join('\n\n');
}

function instructionTextOf(instructions: readonly string[]): string {
  return instructions
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n\n');
}

function inlineSkillBlock(skill: PreparedRoleSkill): string {
  const root = skill.files.get('SKILL.md');
  const files = [...skill.files.values()]
    .filter((file) => file.encoding === 'utf8' && file.path !== 'SKILL.md')
    .sort((left, right) => left.path.localeCompare(right.path, 'en'));
  const parts = [
    `<sidera_mounted_skill name="${skill.name}">`,
    root?.content ?? '',
    ...files.map((file) =>
      [`<skill_file path="${file.path}">`, file.content, '</skill_file>'].join('\n')
    ),
    '</sidera_mounted_skill>'
  ];
  return parts.filter((part) => part !== '').join('\n');
}

export function canInlineRoleSkills(
  skills: readonly PreparedRoleSkill[],
  maxChars = MAX_INLINE_SKILL_PROMPT_CHARS
): boolean {
  if (skills.length === 0) return true;
  let total = 0;
  for (const skill of skills) {
    for (const file of skill.files.values()) {
      if (file.encoding !== 'utf8') return false;
    }
    total += inlineSkillBlock(skill).length;
    if (total > maxChars) return false;
  }
  return total <= maxChars;
}

export function buildInlineRoleSkillSystemPrompt(
  instructions: readonly string[],
  skills: readonly PreparedRoleSkill[],
  maxChars = MAX_INLINE_SKILL_PROMPT_CHARS
): string | undefined {
  if (!canInlineRoleSkills(skills, maxChars)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Mounted role skills contain binary files or exceed the inline system-prompt budget.',
      'skills_unsupported'
    );
  }
  const boundary =
    skills.length === 0 ? NO_MOUNTED_SKILLS_SYSTEM_BOUNDARY : mountedSkillsAllowlistBoundary(skills);
  const sections = [
    instructionTextOf(instructions),
    boundary,
    ...skills.map(inlineSkillBlock)
  ].filter((section) => section !== '');
  return sections.join('\n\n');
}

function safeRelativeSkillPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw === '' || raw.includes('\u0000') || raw.includes('\\')) return undefined;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return undefined;
  const segments = raw.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined;
  }
  return raw;
}

/**
 * Serves read-only role skill tools and, when requested, a read-only earlier
 * conversation-turn tool over loopback HTTP MCP (`127.0.0.1` + random Bearer
 * token) backed strictly by the validated in-memory snapshots. Never accesses
 * arbitrary host files.
 */
export async function startRoleSkillMcpServer(
  skills: readonly PreparedRoleSkill[],
  options: { readonly handoffHistory?: readonly RuntimeHandoffTurn[] } = {}
): Promise<ServedMcpTools> {
  const byName = new Map<string, PreparedRoleSkill>();
  for (const skill of skills) {
    byName.set(skill.name, skill);
  }

  const tools: HostTool[] = [];

  if (skills.length > 0) {
    tools.push({
      name: 'read_role_skill',
      description:
        'Read the pinned SKILL.md specification and bundled file manifest of a skill mounted on this role.',
      inputSchema: {
        type: 'object',
        properties: {
          skillName: {
            type: 'string',
            description: 'Exact name of a skill mounted on this role.'
          }
        },
        required: ['skillName'],
        additionalProperties: false
      },
      annotations: {
        title: 'Read mounted role skill',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      handler(input) {
        const skillName = typeof input.skillName === 'string' ? input.skillName.trim() : '';
        const skill = byName.get(skillName);
        if (skill === undefined) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Skill '${skillName}' is not mounted for this role.`
              }
            ]
          };
        }
        const rootFile = skill.files.get('SKILL.md');
        if (rootFile === undefined) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Mounted skill '${skillName}' has no SKILL.md entry.`
              }
            ]
          };
        }
        const fileList = [...skill.files.keys()].sort((a, b) => a.localeCompare(b, 'en'));
        return [
          `# Skill: ${skill.name} (revision ${skill.revision})`,
          '',
          '## Mounted Files',
          ...fileList.map((file) => `- ${file}`),
          '',
          '## SKILL.md',
          rootFile.content
        ].join('\n');
      }
    });

    tools.push({
      name: 'read_role_skill_file',
      description:
        'Read a specific bundled file from a mounted role skill package by exact manifest relative path.',
      inputSchema: {
        type: 'object',
        properties: {
          skillName: {
            type: 'string',
            description: 'Exact name of a skill mounted on this role.'
          },
          relativePath: {
            type: 'string',
            description: 'Exact relative path listed in the mounted skill manifest.'
          }
        },
        required: ['skillName', 'relativePath'],
        additionalProperties: false
      },
      annotations: {
        title: 'Read mounted role skill file',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      handler(input) {
        const skillName = typeof input.skillName === 'string' ? input.skillName.trim() : '';
        const skill = byName.get(skillName);
        if (skill === undefined) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Skill '${skillName}' is not mounted for this role.`
              }
            ]
          };
        }
        const relativePath = safeRelativeSkillPath(input.relativePath);
        if (relativePath === undefined) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'Invalid relativePath: path traversal and absolute paths are forbidden.'
              }
            ]
          };
        }
        const file = skill.files.get(relativePath);
        if (file === undefined) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `File '${relativePath}' is not present in mounted skill '${skillName}'.`
              }
            ]
          };
        }
        if (file.encoding === 'base64') {
          if (file.mediaType.startsWith('image/')) {
            return {
              content: [
                {
                  type: 'image',
                  data: file.content,
                  mimeType: file.mediaType
                }
              ]
            };
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  path: file.path,
                  mediaType: file.mediaType,
                  encoding: 'base64',
                  size: file.size,
                  data: file.content
                })
              }
            ]
          };
        }
        return file.content;
      }
    });
  }

  const handoffHistory = options.handoffHistory;
  if (handoffHistory !== undefined && handoffHistory.length > 0) {
    const orderedHistory = [...handoffHistory].sort((left, right) => left.turnNumber - right.turnNumber);
    tools.push({
      name: 'read_earlier_chat_turns',
      description:
        'Read earlier completed turns of this same conversation that were omitted from the initial handoff for brevity. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          beforeTurn: {
            type: 'integer',
            minimum: 1,
            description:
              'Only return turns with a turn number lower than this value. Omit for the most recent earlier turns.'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 25,
            description: 'Maximum turns to return; defaults to 10 and is capped at 25.'
          }
        },
        additionalProperties: false
      },
      annotations: {
        title: 'Read earlier chat turns',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      handler(input) {
        const rawBeforeTurn = input.beforeTurn;
        if (
          rawBeforeTurn !== undefined &&
          (typeof rawBeforeTurn !== 'number' ||
            !Number.isInteger(rawBeforeTurn) ||
            rawBeforeTurn < 1)
        ) {
          return {
            isError: true,
            content: [{ type: 'text', text: "'beforeTurn' must be a positive integer." }]
          };
        }
        const rawLimit = input.limit;
        if (
          rawLimit !== undefined &&
          (typeof rawLimit !== 'number' ||
            !Number.isInteger(rawLimit) ||
            rawLimit < 1 ||
            rawLimit > 25)
        ) {
          return {
            isError: true,
            content: [{ type: 'text', text: "'limit' must be an integer between 1 and 25." }]
          };
        }
        const beforeTurn = rawBeforeTurn as number | undefined;
        const limit = (rawLimit as number | undefined) ?? 10;
        const available = orderedHistory.filter(
          (turn) => beforeTurn === undefined || turn.turnNumber < beforeTurn
        );
        const page = available.slice(Math.max(0, available.length - limit));
        if (page.length === 0) {
          return 'No earlier completed turns match this request.';
        }
        const hasMore = available.length > page.length;
        const oldestTurnNumber = page[0]!.turnNumber;
        const newestTurnNumber = page[page.length - 1]!.turnNumber;
        const blocks = page.map((turn) => {
          const lines = [
            `[Historical turn ${turn.turnNumber}]`,
            `User: ${turn.userText}`,
            `Assistant: ${turn.assistantText}`
          ];
          if (turn.fileChangesSummary !== undefined && turn.fileChangesSummary !== '') {
            lines.push(turn.fileChangesSummary);
          }
          return lines.join('\n');
        });
        return [
          `Earlier turns ${oldestTurnNumber}-${newestTurnNumber} of this conversation:`,
          ...blocks,
          `hasMore: ${hasMore}`,
          `oldestTurnNumber: ${oldestTurnNumber}`,
          ...(hasMore ? [`nextBeforeTurn: ${oldestTurnNumber}`] : [])
        ].join('\n\n');
      }
    });
  }

  // Lazy-import `@botiverse/oar` only when local MCP tools are actually mounted
  // so root `@sidera/runtime` import stays zero-I/O and low-memory.
  const { serveMcpTools } = await import('@botiverse/oar');
  return serveMcpTools({
    name: SIDERA_SKILLS_MCP_SERVER_NAME,
    instructions:
      skills.length > 0
        ? 'Read-only access to the pinned skill packages mounted for the active SIDERA role and to earlier turns of this conversation.'
        : 'Read-only access to earlier turns of this conversation.',
    tools
  });
}
