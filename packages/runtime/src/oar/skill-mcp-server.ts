import path from 'node:path';

import type { HostTool, ServedMcpTools } from '@botiverse/oar';
import { isMap, isScalar, parseDocument } from 'yaml';

import type { ValidatedSkillPackageFile } from '../resource-content.js';

export const WORKBENCH_SKILLS_MCP_SERVER_NAME = 'workbench-skills';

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

/**
 * Combines explicit role instructions with a compact catalog index of mounted
 * skills (`name` + `description` only). Full `SKILL.md` contents and bundled
 * files are fetched on demand through the local `workbench-skills` MCP tools.
 */
export function buildRoleSkillSystemPrompt(
  instructions: readonly string[],
  skills: readonly PreparedRoleSkill[]
): string | undefined {
  const sections: string[] = [];
  const instructionText = instructions
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n\n');
  if (instructionText !== '') {
    sections.push(instructionText);
  }
  if (skills.length > 0) {
    const catalogLines = skills.map((skill) =>
      skill.description !== ''
        ? `- ${skill.name}: ${skill.description}`
        : `- ${skill.name}`
    );
    sections.push(
      [
        'Mounted role skills (on-demand via MCP server `workbench-skills`):',
        ...catalogLines,
        'When a task needs a mounted skill specification or bundled asset, call `read_role_skill` with `{ "skillName": "<name>" }` to read its `SKILL.md` and file list, or `read_role_skill_file` with `{ "skillName": "<name>", "relativePath": "<path>" }` to read a listed file.'
      ].join('\n')
    );
  }
  return sections.length === 0 ? undefined : sections.join('\n\n');
}

function safeRelativeSkillPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw === '' || raw.includes('\u0000') || raw.includes('\\')) return undefined;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return undefined;
  const segments = raw.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined;
  }
  const normalized = path.posix.normalize(raw);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return undefined;
  }
  return normalized;
}

/**
 * Serves read-only role skill tools over loopback HTTP MCP (`127.0.0.1` +
 * random Bearer token) backed strictly by the validated in-memory skill
 * snapshot. Never accesses arbitrary host files.
 */
export async function startRoleSkillMcpServer(
  skills: readonly PreparedRoleSkill[]
): Promise<ServedMcpTools> {
  const byName = new Map<string, PreparedRoleSkill>();
  for (const skill of skills) {
    byName.set(skill.name, skill);
  }

  const tools: HostTool[] = [
    {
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
    },
    {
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
    }
  ];

  // Lazy-import `@botiverse/oar` only when skills are actually mounted so
  // root `@workbench/runtime` import stays zero-I/O and low-memory.
  const { serveMcpTools } = await import('@botiverse/oar');
  return serveMcpTools({
    name: WORKBENCH_SKILLS_MCP_SERVER_NAME,
    instructions:
      'Read-only access to the pinned skill packages mounted for the active Agent Workbench role.',
    tools
  });
}
