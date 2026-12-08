export type CodeTokenKind =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'function'
  | 'type'
  | 'operator'
  | 'diff-add'
  | 'diff-del';

export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly text: string;
}

const MAX_CACHE = 500;
const MAX_TOKENIZE_LENGTH = 100_000;
const cache = new Map<string, readonly CodeToken[]>();

const KEYWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  typescript: new Set([
    'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const',
    'continue', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export',
    'extends', 'false', 'finally', 'for', 'from', 'function', 'get', 'if', 'implements',
    'import', 'in', 'infer', 'instanceof', 'interface', 'keyof', 'let', 'namespace',
    'new', 'null', 'of', 'private', 'protected', 'public', 'readonly', 'return',
    'satisfies', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
    'type', 'typeof', 'undefined', 'unique', 'unknown', 'var', 'void', 'while', 'with',
    'yield'
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
    'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
    'True', 'try', 'while', 'with', 'yield'
  ]),
  bash: new Set([
    'case', 'do', 'done', 'elif', 'else', 'esac', 'fi', 'for', 'function', 'if', 'in',
    'local', 'return', 'then', 'until', 'while', 'export', 'readonly', 'shift', 'source'
  ]),
  sql: new Set([
    'select', 'from', 'where', 'and', 'or', 'not', 'null', 'insert', 'into', 'values',
    'update', 'set', 'delete', 'create', 'table', 'alter', 'drop', 'join', 'left',
    'right', 'inner', 'outer', 'on', 'group', 'by', 'order', 'having', 'limit',
    'offset', 'as', 'case', 'when', 'then', 'else', 'end', 'union', 'all', 'distinct'
  ]),
  rust: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
    'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
    'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super',
    'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while'
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
    'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range',
    'return', 'select', 'struct', 'switch', 'type', 'var'
  ]),
  json: new Set(['true', 'false', 'null']),
  css: new Set(['important', 'media', 'supports', 'keyframes', 'import'])
};

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  ts: 'typescript', tsx: 'typescript', js: 'typescript', jsx: 'typescript',
  javascript: 'typescript', mjs: 'typescript', cjs: 'typescript',
  py: 'python', sh: 'bash', zsh: 'bash', shell: 'bash',
  rs: 'rust', yml: 'yaml', yaml: 'yaml', toml: 'toml',
  html: 'html', htm: 'html', patch: 'diff', diff: 'diff',
  sqlite: 'sql', 'c++': 'cpp', cxx: 'cpp', hpp: 'cpp'
};

export function normalizeLanguage(language: string): string {
  const normalized = language.trim().toLowerCase();
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

export function codeHighlightCacheSize(): number {
  return cache.size;
}

export function clearCodeHighlightCache(): void {
  cache.clear();
}

function isWordStart(char: string): boolean {
  return /[A-Za-z_$]/.test(char);
}

function isWordChar(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char);
}

function push(tokens: CodeToken[], kind: CodeTokenKind, text: string): void {
  if (text === '') return;
  const last = tokens[tokens.length - 1];
  if (last?.kind === kind) {
    tokens[tokens.length - 1] = { kind, text: last.text + text };
  } else {
    tokens.push({ kind, text });
  }
}

function scan(source: string, language: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const lang = normalizeLanguage(language);
  const keywords = KEYWORDS[lang] ?? KEYWORDS.typescript!;
  let index = 0;
  const lineStart = (position: number) => {
    const newline = source.lastIndexOf('\n', position - 1);
    return newline < 0 ? 0 : newline + 1;
  };

  if (lang === 'diff') {
    let start = 0;
    while (start < source.length) {
      const newline = source.indexOf('\n', start);
      const end = newline < 0 ? source.length : newline + 1;
      const line = source.slice(start, end);
      const kind =
        line.startsWith('+') && !line.startsWith('+++')
          ? 'diff-add'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'diff-del'
            : line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('index ')
              ? 'comment'
              : 'plain';
      push(tokens, kind, line);
      start = end;
    }
    return tokens;
  }

  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1] ?? '';

    if (char === '\n') {
      push(tokens, 'plain', char);
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < source.length && /\s/.test(source[end]!) && source[end] !== '\n') end += 1;
      push(tokens, 'plain', source.slice(index, end));
      index = end;
      continue;
    }

    const linePrefix = source.slice(lineStart(index), index);

    if (
      (lang === 'python' || lang === 'bash' || lang === 'yaml' || lang === 'toml') &&
      char === '#' && !linePrefix.trimStart().startsWith('#!')
    ) {
      const end = source.indexOf('\n', index);
      const stop = end < 0 ? source.length : end;
      push(tokens, 'comment', source.slice(index, stop));
      index = stop;
      continue;
    }
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      const stop = end < 0 ? source.length : end;
      push(tokens, 'comment', source.slice(index, stop));
      index = stop;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end < 0 ? source.length : end + 2;
      push(tokens, 'comment', source.slice(index, stop));
      index = stop;
      continue;
    }
    if (lang === 'html' && char === '<' && source.slice(index, index + 4) === '<!--') {
      const end = source.indexOf('-->', index + 4);
      const stop = end < 0 ? source.length : end + 3;
      push(tokens, 'comment', source.slice(index, stop));
      index = stop;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      let end = index + 1;
      while (end < source.length) {
        if (source[end] === '\\') {
          end += 2;
          continue;
        }
        if (source[end] === char) {
          end += 1;
          break;
        }
        if (source[end] === '\n' && char !== '`') break;
        end += 1;
      }
      push(tokens, 'string', source.slice(index, Math.min(end, source.length)));
      index = Math.min(end, source.length);
      continue;
    }
    if (/[0-9]/.test(char) && !isWordChar(source[index - 1] ?? '')) {
      let end = index + 1;
      while (end < source.length && /[0-9a-fA-FxX._]/.test(source[end]!)) end += 1;
      push(tokens, 'number', source.slice(index, end));
      index = end;
      continue;
    }
    if (isWordStart(char)) {
      let end = index + 1;
      while (end < source.length && isWordChar(source[end]!)) end += 1;
      const word = source.slice(index, end);
      let look = end;
      while (look < source.length && (source[look] === ' ' || source[look] === '\t')) look += 1;
      const isCall = source[look] === '(';
      if (keywords.has(word) || keywords.has(word.toLowerCase())) {
        push(tokens, 'keyword', word);
      } else if (isCall) {
        push(tokens, 'function', word);
      } else if (/^[A-Z]/.test(word)) {
        push(tokens, 'type', word);
      } else {
        push(tokens, 'plain', word);
      }
      index = end;
      continue;
    }
    if (/[{}[\]();,.?:+\-*/%&|^!<>=~@]/.test(char)) {
      push(tokens, 'operator', char);
      index += 1;
      continue;
    }
    push(tokens, 'plain', char);
    index += 1;
  }
  return tokens;
}

/** Tokenize while guaranteeing `tokens.map(t => t.text).join('') === source`. */
export function highlightCode(source: string, language = 'text'): readonly CodeToken[] {
  if (source.length > MAX_TOKENIZE_LENGTH) {
    return [{ kind: 'plain', text: source }];
  }
  const lang = normalizeLanguage(language);
  const key = `${lang}\0${source}`;
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const tokens = scan(source, lang);
  cache.set(key, tokens);
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return tokens;
}
