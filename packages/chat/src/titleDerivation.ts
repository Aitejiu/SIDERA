const DEFAULT_TITLES: ReadonlySet<string> = new Set([
  '',
  '未命名聊天',
  '未命名任务',
  '新对话',
  'Untitled chat'
]);

const LEADING_SKILL = /^\s*\[Skill:\s*[^\]]+\]\s*/i;
const LEADING_MENTION = /^@[^\s]+\s*/;

function basename(value: string): string {
  const parts = value.split(/[/\\]+/).filter(Boolean);
  return parts.at(-1) ?? value;
}

function trimPunctuation(value: string): string {
  return value
    .replace(/^[\s"'“”‘’、，。！？!?；;：:.,\-—]+/, '')
    .replace(/[\s"'“”‘’、，。！？!?；;：:.,\-—]+$/, '')
    .trim();
}

function truncateTitle(value: string, max = 36): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const head = chars.slice(0, max - 1).join('');
  const boundary = Math.max(
    head.lastIndexOf(' '),
    head.lastIndexOf('，'),
    head.lastIndexOf('。'),
    head.lastIndexOf('、'),
    head.lastIndexOf('；'),
    head.lastIndexOf('：')
  );
  const sliced = boundary >= Math.floor(max / 2) ? head.slice(0, boundary) : head;
  return `${trimPunctuation(sliced)}…`;
}

/**
 * Derives a persisted task title from the first real message. It intentionally
 * never treats pure refs/attachments as text; those fall back to the first
 * referenced or attached filename.
 */
export function deriveAutoChatTitle(
  rawText: string,
  projectRefs: readonly { readonly relativePath: string }[] = [],
  attachments: readonly { readonly filename: string }[] = []
): string {
  const bodyLines: string[] = [];
  const quoteLines: string[] = [];
  let started = false;
  for (const rawLine of rawText.split(/\r?\n/)) {
    let line = rawLine.replace(LEADING_SKILL, '');
    if (!started) {
      if (line.trim() === '') continue;
      if (/^\s*>/.test(line)) {
        quoteLines.push(line.replace(/^\s*>\s?/, ''));
        continue;
      }
      if (/^\s*@\S+\s*$/.test(line)) continue;
      started = true;
      line = line.replace(LEADING_MENTION, '');
    }
    bodyLines.push(line);
  }
  const body = trimPunctuation(bodyLines.join(' ').replace(/\s+/g, ' ').trim());
  if (body !== '') return truncateTitle(body);
  // A referenced or attached file is the user's real subject when only a
  // leading quote block remains; the quoted text is the last fallback.
  const ref = projectRefs[0]?.relativePath;
  if (ref !== undefined && ref.trim() !== '') return truncateTitle(basename(ref));
  const attachment = attachments[0]?.filename;
  if (attachment !== undefined && attachment.trim() !== '') {
    return truncateTitle(attachment.trim());
  }
  const quoted = trimPunctuation(quoteLines.join(' ').replace(/\s+/g, ' ').trim());
  if (quoted !== '') return truncateTitle(quoted);
  return '';
}

export function isDefaultChatTitle(title: string, roleName?: string): boolean {
  const normalized = title.trim();
  if (DEFAULT_TITLES.has(normalized)) return true;
  return roleName !== undefined && roleName.trim() !== '' && normalized === roleName.trim();
}
