import type { SkillSourceChannel, SkillUpdateItem, SkillUpdateJob } from '../../shared/types';

export const NEW_SKILL_TEMPLATE = `---
name: new-skill
description: 描述这个技能的用途与触发条件
---

# New Skill

在此编写技能说明与操作步骤。
`;

export const SKILL_SOURCE_CHANNELS: readonly SkillSourceChannel[] = [
  'github',
  'well_known',
  'host_directory',
  'local_created'
];

export interface SkillFormFields {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

export function sourceLabel(source?: string): string {
  if (source === 'managed') return '统一技能仓';
  if (source === 'external') return '外部登记';
  if (source === 'host') return '宿主机';
  return '本地';
}

export function channelLabel(channel: SkillSourceChannel | string | undefined): string {
  switch (channel) {
    case 'github':
      return 'GitHub';
    case 'well_known':
      return 'Well-Known';
    case 'host_directory':
      return '本机目录';
    case 'local_created':
      return '工作台创建';
    default:
      return channel ?? '未知来源';
  }
}

export function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function frontmatterMatch(
  markdown: string
): { readonly full: string; readonly inner: string; readonly body: string } | null {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized);
  if (!match) return null;
  return {
    full: match[0],
    inner: match[1] ?? '',
    body: normalized.slice(match[0].length)
  };
}

export function parseSkillFrontmatter(markdown: string): {
  readonly name: string;
  readonly description: string;
  readonly body: string;
} {
  const matched = frontmatterMatch(markdown);
  if (!matched) {
    return { name: '', description: '', body: markdown };
  }
  let name = '';
  let description = '';
  for (const line of matched.inner.split(/\r?\n/)) {
    const nameMatch = /^\s*name\s*:\s*(.*)$/.exec(line);
    if (nameMatch) name = unquoteScalar(nameMatch[1] ?? '');
    const descMatch = /^\s*description\s*:\s*(.*)$/.exec(line);
    if (descMatch) description = unquoteScalar(descMatch[1] ?? '');
  }
  return { name, description, body: matched.body.replace(/^\r?\n/, '') };
}

export function syncSkillFrontmatter(markdown: string, fields: SkillFormFields): string {
  const matched = frontmatterMatch(markdown);
  const nameLine = `name: ${JSON.stringify(fields.name)}`;
  const descLine = `description: ${JSON.stringify(fields.description)}`;
  if (!matched) {
    return `---\n${nameLine}\n${descLine}\n---\n\n${fields.body || markdown}`;
  }
  let hasName = false;
  let hasDescription = false;
  const lines = matched.inner.split(/\r?\n/).map((line) => {
    if (/^\s*name\s*:/.test(line)) {
      hasName = true;
      return nameLine;
    }
    if (/^\s*description\s*:/.test(line)) {
      hasDescription = true;
      return descLine;
    }
    return line;
  });
  if (!hasName) lines.unshift(nameLine);
  if (!hasDescription) lines.unshift(descLine);
  return `---\n${lines.join('\n')}\n---\n\n${fields.body.replace(/^\r?\n/, '')}`;
}

export function formatUsdValue(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(6)}`;
  return `$${value.toFixed(4)}`;
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function jobStatusLabel(job: SkillUpdateJob): string {
  switch (job.status) {
    case 'queued':
      return '排队中 (queued)';
    case 'running':
      return '更新中 (running)';
    case 'succeeded':
      return '成功 (succeeded)';
    case 'failed':
      return '失败 (failed)';
  }
}

export function updateVersionText(item: SkillUpdateItem): string {
  return `${item.installedVersion} → ${item.latestVersion}`;
}
