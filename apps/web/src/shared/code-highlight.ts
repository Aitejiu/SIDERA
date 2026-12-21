export type CodeLanguage =
  | 'ts'
  | 'tsx'
  | 'js'
  | 'jsx'
  | 'json'
  | 'python'
  | 'shell'
  | 'css'
  | 'html'
  | 'markdown'
  | 'text';

const MAX_CACHE_ENTRIES = 500;
const cache = new Map<string, string>();

const KEYWORDS: Readonly<Record<CodeLanguage, readonly string[]>> = {
  ts: [
    'import', 'export', 'from', 'type', 'interface', 'class', 'extends', 'implements',
    'const', 'let', 'var', 'function', 'async', 'await', 'return', 'if', 'else', 'switch',
    'case', 'default', 'for', 'while', 'of', 'in', 'new', 'throw', 'try', 'catch', 'finally',
    'true', 'false', 'null', 'undefined', 'as', 'readonly', 'public', 'private', 'protected',
    'static', 'enum', 'namespace', 'declare', 'satisfies', 'keyof', 'typeof', 'instanceof',
    'this', 'super', 'void', 'never', 'unknown', 'any', 'string', 'number', 'boolean'
  ],
  tsx: [
    'import', 'export', 'from', 'type', 'interface', 'class', 'extends', 'const', 'let', 'var',
    'function', 'async', 'await', 'return', 'if', 'else', 'switch', 'case', 'default', 'for',
    'while', 'of', 'in', 'new', 'throw', 'try', 'catch', 'finally', 'true', 'false', 'null',
    'undefined', 'as', 'readonly', 'public', 'private', 'protected', 'static', 'this', 'super',
    'void', 'never', 'unknown', 'any', 'string', 'number', 'boolean'
  ],
  js: [
    'import', 'export', 'from', 'class', 'extends', 'const', 'let', 'var', 'function', 'async',
    'await', 'return', 'if', 'else', 'switch', 'case', 'default', 'for', 'while', 'of', 'in',
    'new', 'throw', 'try', 'catch', 'finally', 'true', 'false', 'null', 'undefined', 'this',
    'super', 'typeof', 'instanceof', 'delete', 'yield', 'static', 'get', 'set'
  ],
  jsx: [
    'import', 'export', 'from', 'class', 'extends', 'const', 'let', 'var', 'function', 'async',
    'await', 'return', 'if', 'else', 'for', 'while', 'of', 'in', 'new', 'throw', 'try', 'catch',
    'finally', 'true', 'false', 'null', 'undefined', 'this', 'super', 'default'
  ],
  json: ['true', 'false', 'null'],
  python: [
    'def', 'class', 'import', 'from', 'as', 'return', 'if', 'elif', 'else', 'for', 'while',
    'in', 'not', 'and', 'or', 'None', 'True', 'False', 'try', 'except', 'finally', 'with',
    'lambda', 'yield', 'async', 'await', 'pass', 'break', 'continue', 'raise', 'is', 'global',
    'nonlocal'
  ],
  shell: [
    'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'done', 'case', 'esac', 'in',
    'function', 'export', 'local', 'readonly', 'return', 'exit', 'true', 'false'
  ],
  css: [],
  html: [],
  markdown: [],
  text: []
};

export function detectLanguage(filePath?: string): CodeLanguage {
  const lower = (filePath ?? '').toLowerCase();
  if (/\.(?:tsx|ts)$/.test(lower)) return lower.endsWith('.tsx') ? 'tsx' : 'ts';
  if (/\.(?:jsx|js|mjs|cjs)$/.test(lower)) return lower.endsWith('.jsx') ? 'jsx' : 'js';
  if (/\.json$/.test(lower)) return 'json';
  if (/\.(?:py|pyw)$/.test(lower)) return 'python';
  if (/\.(?:sh|bash|zsh|fish)$/.test(lower)) return 'shell';
  if (/\.(?:css|scss|less)$/.test(lower)) return 'css';
  if (/\.(?:html|htm|xml|svg)$/.test(lower)) return 'html';
  if (/\.(?:md|markdown|mdx)$/.test(lower)) return 'markdown';
  return 'text';
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeLanguage(language: string | undefined, filePath?: string): CodeLanguage {
  if (language && language in KEYWORDS) return language as CodeLanguage;
  if (language) {
    const lower = language.toLowerCase();
    if (lower === 'typescript') return 'ts';
    if (lower === 'javascript') return 'js';
    if (lower === 'tsx' || lower === 'jsx' || lower === 'json' || lower === 'python' || lower === 'shell' || lower === 'css' || lower === 'html' || lower === 'markdown') {
      return lower;
    }
  }
  return detectLanguage(filePath);
}

interface TokenPattern {
  readonly kind: string;
  readonly source: string;
}

function patternsFor(language: CodeLanguage): TokenPattern[] {
  const keywords = KEYWORDS[language];
  const stringPattern = `"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\``;
  if (language === 'html') {
    return [
      { kind: 'comment', source: `<!--[\\s\\S]*?-->` },
      { kind: 'keyword', source: `</?[A-Za-z][A-Za-z0-9:-]*|/?>` },
      { kind: 'string', source: `"[^"]*"|'[^']*'` }
    ];
  }
  if (language === 'css') {
    return [
      { kind: 'comment', source: `\\/\\*[\\s\\S]*?\\*\\/` },
      { kind: 'keyword', source: `@[a-z-]+|[.#][A-Za-z_-][A-Za-z0-9_-]*` },
      { kind: 'string', source: stringPattern },
      { kind: 'number', source: `\\b\\d+(?:\\.\\d+)?(?:px|rem|em|%|s|ms|vh|vw)?\\b` }
    ];
  }
  if (language === 'markdown') {
    return [
      { kind: 'keyword', source: `^#{1,6}\\s.*$` },
      { kind: 'comment', source: `^>\\s.*$` },
      { kind: 'string', source: '`[^`\\n]+`|\\*\\*[^*\\n]+\\*\\*' }
    ];
  }
  if (language === 'text') {
    return [];
  }
  const commentSource =
    language === 'python' || language === 'shell'
      ? `#[^\\n]*`
      : `\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*`;
  const patterns: TokenPattern[] = [
    { kind: 'comment', source: commentSource },
    { kind: 'string', source: stringPattern },
    { kind: 'number', source: `\\b(?:0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b` }
  ];
  if (keywords.length > 0) {
    patterns.push({
      kind: 'keyword',
      source: `\\b(?:${keywords.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`
    });
  }
  if (language !== 'json') {
    patterns.push({ kind: 'type', source: `\\b[A-Z][A-Za-z0-9_]*\\b` });
  }
  return patterns;
}

const compiledPatterns = new Map<CodeLanguage, RegExp>();

function compiledFor(language: CodeLanguage): RegExp | null {
  const existing = compiledPatterns.get(language);
  if (existing) {
    existing.lastIndex = 0;
    return existing;
  }
  const patterns = patternsFor(language);
  if (patterns.length === 0) return null;
  const source = patterns
    .map((pattern, index) => `(?<k${index}>${pattern.source})`)
    .join('|');
  const regex = new RegExp(source, 'gm');
  compiledPatterns.set(language, regex);
  return regex;
}

function computeHighlight(code: string, language: CodeLanguage): string {
  if (code.length === 0) return '';
  const regex = compiledFor(language);
  if (!regex) return escapeHtml(code);
  const patterns = patternsFor(language);
  regex.lastIndex = 0;
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    if (match.index > lastIndex) {
      result += escapeHtml(code.slice(lastIndex, match.index));
    }
    const groups = match.groups ?? {};
    let kind = 'text';
    for (let index = 0; index < patterns.length; index += 1) {
      if (groups[`k${index}`] !== undefined) {
        kind = patterns[index]!.kind;
        break;
      }
    }
    const token = match[0];
    const extraClass =
      kind === 'string' && /^["'`]/.test(token)
        ? ''
        : kind === 'keyword' && /^</.test(token)
          ? ' hl-tag'
          : '';
    result += `<span class="hl-${kind}${extraClass}">${escapeHtml(token)}</span>`;
    lastIndex = match.index + token.length;
    if (token.length === 0) regex.lastIndex += 1;
  }
  if (lastIndex < code.length) result += escapeHtml(code.slice(lastIndex));
  return result;
}

export function highlightCode(
  code: string,
  language?: string,
  options?: { readonly filePath?: string }
): string {
  const normalized = normalizeLanguage(language, options?.filePath);
  const key = `${normalized}\u0000${code}`;
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const highlighted = computeHighlight(code, normalized);
  cache.set(key, highlighted);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  return highlighted;
}

export function highlightCacheSize(): number {
  return cache.size;
}

export function isHighlightCached(code: string, language?: string, filePath?: string): boolean {
  const normalized = normalizeLanguage(language, filePath);
  return cache.has(`${normalized}\u0000${code}`);
}

export function clearHighlightCache(): void {
  cache.clear();
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}
