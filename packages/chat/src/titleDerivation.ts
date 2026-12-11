const DEFAULT_TITLES: ReadonlySet<string> = new Set([
  '',
  '未命名聊天',
  '未命名任务',
  '新对话',
  'Untitled chat'
]);

const LEADING_SKILL = /^\s*\[Skill:\s*[^\]]+\]\s*/i;
const LEADING_MENTION = /^@[^\s]+\s*/;
const UNCONDITIONAL_SPOKEN_PREFIX =
  /^(?:(?:你好|您好|嗨|hi|hello)[，,！!\s]*)?(?:我想要做一个|我想做一个|我想开发一个|我想写一个|帮我做一个|帮我写一个|帮我建一个|帮我实现一个|帮我开发一个|请帮我(?:在当前)?|麻烦帮我(?:在当前)?|请在当前)(?:[\s，,：:]+)?/i;
const GREETING_PREFIX = /^(?:你好|您好|嗨)[，,！!\s]+/;
const BARE_HELP_PREFIX = /^帮我(?:[\s，,：:]+)?/;

const GENERIC_SUBJECT_WORDS: ReadonlySet<string> = new Set([
  'agent', 'api', 'app', 'async', 'await', 'bash', 'branch', 'build', 'chat',
  'checkpoint', 'cli', 'client', 'code', 'commit', 'config', 'const', 'css',
  'data', 'default', 'diff', 'doc', 'docs', 'dom', 'env', 'error', 'esm',
  'export', 'false', 'feat', 'feature', 'file', 'files', 'fix', 'from',
  'function', 'git', 'github', 'go', 'golang', 'hello', 'help', 'html', 'http',
  'https', 'import', 'index', 'info', 'init', 'input', 'item', 'items', 'java',
  'javascript', 'js', 'json', 'jsx', 'let', 'list', 'local', 'log', 'logs',
  'main', 'make', 'markdown', 'md', 'mcp', 'mjs', 'mock', 'mode', 'model',
  'models', 'module', 'name', 'new', 'node', 'nodejs', 'npm', 'null', 'open',
  'output', 'page', 'patch', 'path', 'plan', 'pnpm', 'port', 'project',
  'prompt', 'prompts', 'python', 'react', 'read', 'readme', 'record', 'records',
  'repo', 'report', 'resume', 'return', 'role', 'roles', 'route', 'run',
  'runtime', 'rust', 'script', 'sdk', 'search', 'server', 'session', 'shell',
  'skill', 'skills', 'sql', 'sqlite', 'src', 'sse', 'state', 'status', 'step',
  'steps', 'store', 'string', 'style', 'summary', 'sync', 'system', 'task',
  'tasks', 'test', 'tests', 'text', 'this', 'thread', 'time', 'title', 'todo',
  'todos', 'toml', 'tool', 'tools', 'trace', 'true', 'ts', 'tsx', 'type',
  'types', 'typescript', 'ui', 'undefined', 'update', 'url', 'user', 'utf8',
  'ux', 'var', 'view', 'vite', 'warn', 'warning', 'web', 'with', 'work',
  'workbench', 'worker', 'workspace', 'worktree', 'write', 'yaml', 'yml', 'zsh'
]);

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

function stripInlineMarkdown(raw: string): string {
  const unlinked = raw.replace(/\[([^\]\r\n]+)\]\([^)\r\n]*\)/g, '$1');
  const stripWrappers = (input: string): string =>
    input.replace(
      /`([^`\r\n]+)`|\*\*([^*\r\n]+(?:\*[^*\r\n]+)*)\*\*|(?<![A-Za-z0-9_])__(?!_)([^_\r\n]+(?:_[^_\r\n]+)*)__(?![A-Za-z0-9_])|~~([^~\r\n]+)~~/g,
      (
        _match,
        code: string | undefined,
        boldStar: string | undefined,
        boldUnder: string | undefined,
        strike: string | undefined
      ) => {
        if (code !== undefined) return code;
        return stripWrappers(boldStar ?? boldUnder ?? strike ?? '');
      }
    );
  return stripWrappers(unlinked);
}

function stripSpokenPrefixes(value: string): string {
  let text = trimPunctuation(value);
  const unconditional = trimPunctuation(text.replace(UNCONDITIONAL_SPOKEN_PREFIX, ''));
  if (unconditional !== text && Array.from(unconditional).length >= 6) {
    text = unconditional;
  } else {
    const withoutGreeting = trimPunctuation(text.replace(GREETING_PREFIX, ''));
    if (withoutGreeting !== text && Array.from(withoutGreeting).length >= 6) {
      text = withoutGreeting;
    }
  }
  if (Array.from(text).length > 36) {
    const withoutHelp = trimPunctuation(text.replace(BARE_HELP_PREFIX, ''));
    if (withoutHelp !== text && Array.from(withoutHelp).length >= 6) {
      text = withoutHelp;
    }
  }
  return text;
}

function extractBacktickedSubjects(rawBody: string): readonly string[] {
  const results: string[] = [];
  const head = Array.from(rawBody).slice(0, 140).join('');
  for (const match of head.matchAll(/`([A-Za-z0-9][A-Za-z0-9._/-]{1,32})`/g)) {
    const token = match[1]?.trim();
    if (token !== undefined && token !== '') results.push(token);
  }
  return results;
}

function extractCoreSubject(
  cleaned: string,
  backticked: readonly string[],
  max: number
): string | null {
  const windowText = Array.from(cleaned).slice(0, 120).join('');
  const headSlice = Array.from(cleaned).slice(0, max - 1).join('');
  const candidates: string[] = [];

  for (const match of windowText.matchAll(
    /\b(?:feat|fix|chore|refactor|docs|test|perf|ci|build|release|hotfix)\/[A-Za-z0-9._-]+/g
  )) {
    candidates.push(match[0]);
  }
  for (const token of backticked) {
    candidates.push(token);
  }
  for (const match of windowText.matchAll(
    /\b[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8}\b/g
  )) {
    candidates.push(match[0]);
  }
  for (const match of windowText.matchAll(/\b[A-Za-z][A-Za-z0-9_-]{3,28}\b/g)) {
    const word = match[0];
    if (GENERIC_SUBJECT_WORDS.has(word.toLowerCase())) continue;
    if (/^[a-z0-9_-]+$/.test(word) || /[A-Z][a-z]/.test(word)) {
      candidates.push(word);
    }
  }

  for (const candidate of candidates) {
    const chars = Array.from(candidate);
    if (chars.length < 3 || chars.length > Math.floor(max * 0.65)) continue;
    if (headSlice.includes(candidate)) return null;
    if (max - chars.length - 3 >= 6) return candidate;
  }
  return null;
}

function truncatePlain(value: string, max: number): string {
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

function truncateTitle(value: string, backticked: readonly string[] = [], max = 36): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  const subject = extractCoreSubject(value, backticked, max);
  if (subject !== null) {
    const prefixBudget = max - Array.from(subject).length - 3;
    if (prefixBudget >= 6) {
      return `${subject} · ${truncatePlain(value, prefixBudget)}`;
    }
  }
  return truncatePlain(value, max);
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
  const rawBody = bodyLines.join(' ').replace(/\s+/g, ' ').trim();
  const normalizedBody = rawBody.replace(/^\/(?:\s+)+/, '');
  const backticked = extractBacktickedSubjects(normalizedBody);
  const body = stripSpokenPrefixes(stripInlineMarkdown(normalizedBody));
  if (body !== '') return truncateTitle(body, backticked, 36);
  // A referenced or attached file is the user's real subject when only a
  // leading quote block remains; the quoted text is the last fallback.
  const ref = projectRefs[0]?.relativePath;
  if (ref !== undefined && ref.trim() !== '') return truncateTitle(basename(ref), [], 36);
  const attachment = attachments[0]?.filename;
  if (attachment !== undefined && attachment.trim() !== '') {
    return truncateTitle(attachment.trim(), [], 36);
  }
  const quoted = trimPunctuation(
    stripInlineMarkdown(quoteLines.join(' ').replace(/\s+/g, ' ').trim())
  );
  if (quoted !== '') return truncateTitle(quoted, [], 36);
  return '';
}

export function isDefaultChatTitle(title: string, roleName?: string): boolean {
  const normalized = title.trim();
  if (DEFAULT_TITLES.has(normalized)) return true;
  return roleName !== undefined && roleName.trim() !== '' && normalized === roleName.trim();
}
