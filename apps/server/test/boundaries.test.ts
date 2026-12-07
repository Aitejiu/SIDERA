import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const scriptPath = fileURLToPath(new URL('../../../scripts/check-boundaries.mjs', import.meta.url));
const temporaryDirectories: string[] = [];

interface FixtureOptions {
  readonly runtimeIndex?: string;
  readonly runtimeModule?: string;
  readonly runtimeHelpers?: string;
  readonly catalogIndex?: string;
  readonly webIndex?: string;
  readonly runtimeDependencies?: Record<string, string>;
}

function writeFixtureFile(root: string, relativePath: string, content: string): void {
  const filePath = path.join(root, relativePath);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function createFixture(options: FixtureOptions = {}): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-boundary-'));
  temporaryDirectories.push(root);

  writeFixtureFile(
    root,
    'package.json',
    JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*', 'apps/*'] })
  );

  const modules = [
    ['packages/runtime', '@sidera/runtime'],
    ['packages/catalog', '@sidera/catalog'],
    ['packages/chat', '@sidera/chat'],
    ['apps/server', '@sidera/server'],
    ['apps/web', '@sidera/web']
  ] as const;

  for (const [directory, name] of modules) {
    writeFixtureFile(
      root,
      `${directory}/package.json`,
      JSON.stringify({
        name,
        private: true,
        ...(directory === 'packages/runtime' && options.runtimeDependencies
          ? { dependencies: options.runtimeDependencies }
          : {})
      })
    );
    writeFixtureFile(root, `${directory}/ARCHITECTURE.md`, `# ${name}\n`);
  }

  writeFixtureFile(
    root,
    'packages/runtime/src/index.ts',
    options.runtimeIndex ?? "export * from './module.js';\n"
  );
  writeFixtureFile(
    root,
    'packages/runtime/src/module.ts',
    options.runtimeModule ?? 'export const runtimeValue = 1;\n'
  );
  if (options.runtimeHelpers !== undefined) {
    writeFixtureFile(root, 'packages/runtime/src/helpers/index.ts', options.runtimeHelpers);
  }
  writeFixtureFile(
    root,
    'packages/catalog/src/index.ts',
    options.catalogIndex ?? 'export const catalogValue = 1;\n'
  );
  writeFixtureFile(root, 'packages/chat/src/index.ts', 'export const chatValue = 1;\n');
  writeFixtureFile(root, 'apps/server/src/index.ts', 'export const serverValue = 1;\n');
  writeFixtureFile(root, 'apps/web/src/index.ts', options.webIndex ?? 'export const webValue = 1;\n');

  return root;
}

function runBoundaryCheck(root: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [scriptPath, root], {
    encoding: 'utf8',
    cwd: root
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('boundary checker', () => {
  it('accepts a minimal valid fixture and follows .js specifiers to .ts implementations', () => {
    const result = runBoundaryCheck(createFixture());
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toContain('Boundary check passed');
  });

  it('resolves a directory entry only through its index file', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "export * from './helpers';\n",
        runtimeHelpers: 'export const helperValue = 1;\n'
      })
    );
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toContain('Boundary check passed');
  });

  it('rejects a forbidden import inside a directory entry implementation', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "export * from './helpers';\n",
        runtimeHelpers: "import 'fastify';\nexport const helperValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('public runtime entry graph may not import');
  });

  it('rejects a forbidden import inside a public graph implementation', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeModule: "import 'fastify';\nexport const runtimeValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('public runtime entry graph may not import');
  });

  it('rejects a cross-module dependency that the rules forbid', () => {
    const result = runBoundaryCheck(
      createFixture({
        catalogIndex: "import '@sidera/chat';\nexport const catalogValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("module 'catalog' may not depend on 'chat'");
  });

  it('rejects an absolute sibling-repository import', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "import '/Users/aitejiu/sidera/packages/agents/x';\nexport const runtimeValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('imports an absolute path');
  });

  it('rejects an unresolved relative import in a public graph', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "export * from './missing.js';\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot resolve './missing.js'");
  });

  it('rejects the retired package scope in source', () => {
    const retiredImport = `import '@${'workbench'}/runtime';\nexport const catalogValue = 1;\n`;
    const result = runBoundaryCheck(
      createFixture({
        catalogIndex: retiredImport
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('imports the retired package scope');
  });

  it('rejects deep package imports and cross-repository file dependencies', () => {
    const deepImport = runBoundaryCheck(
      createFixture({
        catalogIndex: "import '@sidera/runtime/internal';\nexport const catalogValue = 1;\n"
      })
    );
    expect(deepImport.status).toBe(1);
    expect(deepImport.stderr).toContain('deep-imports');

    const fileDependency = runBoundaryCheck(
      createFixture({
        runtimeDependencies: { 'sidera-agents': 'file:../sidera/packages/agents' }
      })
    );
    expect(fileDependency.status).toBe(1);
    expect(fileDependency.stderr).toContain('cross-repository');
  });

  it('rejects @botiverse/oar imports from apps/web while allowing runtime public graph checks', () => {
    const webOarRoot = runBoundaryCheck(
      createFixture({
        webIndex: "import { runtimeBrands } from '@botiverse/oar/brands';\nexport const webValue = runtimeBrands;\n"
      })
    );
    expect(webOarRoot.status).toBe(1);
    expect(webOarRoot.stderr).toContain("may not reference backend/vendor '@botiverse/oar'");

    const repoCheck = runBoundaryCheck(repoRoot);
    expect(repoCheck.status, String(repoCheck.stderr)).toBe(0);
    expect(repoCheck.stdout).toContain('Boundary check passed');
  });
});

const REQUIRED_EXPORT_IGNORE_ENTRIES = [
  'docs/private',
  'AGENTS.md',
  'REVIEW.md',
  '.gitattributes'
] as const;

function collectExportedPublicMarkdownFiles(root: string): string[] {
  const candidates = [path.join(root, 'README.md'), path.join(root, 'ARCHITECTURE.md')];

  const apiDir = path.join(root, 'docs', 'api');
  if (existsSync(apiDir)) {
    for (const entry of readdirSync(apiDir).sort()) {
      if (entry.endsWith('.md')) candidates.push(path.join(apiDir, entry));
    }
  }

  for (const parent of ['apps', 'packages'] as const) {
    const parentDir = path.join(root, parent);
    if (!existsSync(parentDir)) continue;
    for (const child of readdirSync(parentDir).sort()) {
      for (const name of ['ARCHITECTURE.md', 'README.md'] as const) {
        const candidate = path.join(parentDir, child, name);
        if (existsSync(candidate)) candidates.push(candidate);
      }
    }
  }

  return candidates.filter((filePath) => existsSync(filePath));
}

function parseGitattributesExportIgnores(root: string): string[] | undefined {
  const gitattributesPath = path.join(root, '.gitattributes');
  if (!existsSync(gitattributesPath)) return undefined;
  const entries: string[] = [];
  for (const rawLine of readFileSync(gitattributesPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const tokens = line.split(/\s+/);
    if (tokens.slice(1).includes('export-ignore')) {
      const normalized = tokens[0]!.replace(/^\/+/, '').replace(/\/+$/, '');
      if (normalized) entries.push(normalized);
    }
  }
  return entries;
}

function isExportIgnoredTarget(
  root: string,
  targetPath: string,
  ignoredEntries: readonly string[]
): boolean {
  const rel = path.relative(root, targetPath).replaceAll('\\', '/');
  return ignoredEntries.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
}

function stripFencedCodeBlocks(markdown: string): string {
  const out: string[] = [];
  let fenceChar: '`' | '~' | undefined;
  let fenceLen = 0;

  for (const line of markdown.split(/\r?\n/)) {
    if (fenceChar === undefined) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        fenceChar = open[1]![0] as '`' | '~';
        fenceLen = open[1]!.length;
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function computeUnescapedMask(text: string): Uint8Array {
  const n = text.length;
  const unescaped = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (text[i] === '\\' && i + 1 < n) {
      unescaped[i] = 1;
      i += 1;
    } else {
      unescaped[i] = 1;
    }
  }
  return unescaped;
}

function stripInlineCodeSpans(text: string): string {
  const n = text.length;
  const unescaped = computeUnescapedMask(text);
  const runs: Array<{
    readonly start: number;
    readonly len: number;
    readonly escaped: boolean;
    readonly paragraphId: number;
  }> = [];
  const runsByLen = new Map<number, number[]>();

  let paragraphId = 0;
  let i = 0;
  while (i < n) {
    if (text[i] === '\n') {
      let j = i + 1;
      while (j < n && (text[j] === ' ' || text[j] === '\t')) j += 1;
      if (j < n && text[j] === '\n') paragraphId += 1;
      i += 1;
      continue;
    }
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    const start = i;
    while (i < n && text[i] === '`') i += 1;
    const len = i - start;
    const idx = runs.length;
    runs.push({ start, len, escaped: unescaped[start] === 0, paragraphId });
    let bucket = runsByLen.get(len);
    if (!bucket) {
      bucket = [];
      runsByLen.set(len, bucket);
    }
    bucket.push(idx);
  }

  if (runs.length === 0) return text;

  const chars = text.split('');
  const cursors = new Map<number, number>();
  let consumedUntil = 0;

  for (let r = 0; r < runs.length; r += 1) {
    const opener = runs[r]!;
    if (opener.start < consumedUntil || opener.escaped) continue;
    const bucket = runsByLen.get(opener.len)!;
    let cursor = cursors.get(opener.len) ?? 0;
    while (cursor < bucket.length && bucket[cursor]! <= r) cursor += 1;
    cursors.set(opener.len, cursor);
    if (cursor >= bucket.length) continue;

    const closer = runs[bucket[cursor]!]!;
    if (closer.paragraphId !== opener.paragraphId) continue;

    const spanEnd = closer.start + closer.len;
    for (let k = opener.start; k < spanEnd; k += 1) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
    consumedUntil = spanEnd;
    cursors.set(opener.len, cursor + 1);
  }

  return chars.join('');
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

interface MarkdownScanIndex {
  readonly unescaped: Uint8Array;
  readonly nextNonHorizWs: Int32Array;
  readonly nextNonInlineWs: Int32Array;
  readonly labelEnd: Int32Array;
  readonly angleDestEnd: Int32Array;
  readonly bareDestEnd: Int32Array;
  readonly titleEnd: Int32Array;
}

function isBareDestDelimiter(text: string, index: number): boolean {
  const ch = text[index]!;
  const code = ch.charCodeAt(0);
  return ch === ' ' || ch === '\t' || ch === '\n' || code < 0x20 || code === 0x7f;
}

function buildMarkdownScanIndex(text: string): MarkdownScanIndex {
  const n = text.length;
  const unescaped = computeUnescapedMask(text);

  const nextNonHorizWs = new Int32Array(n + 1);
  nextNonHorizWs[n] = n;
  for (let i = n - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    nextNonHorizWs[i] = ch === ' ' || ch === '\t' ? nextNonHorizWs[i + 1]! : i;
  }

  const isBlankNewline = (i: number): boolean => {
    if (text[i] !== '\n') return false;
    const after = nextNonHorizWs[i + 1]!;
    return after < n && text[after] === '\n';
  };

  const nextNonInlineWs = new Int32Array(n + 1);
  nextNonInlineWs[n] = n;
  for (let i = n - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t') {
      nextNonInlineWs[i] = nextNonInlineWs[i + 1]!;
    } else if (ch === '\n') {
      const after = nextNonHorizWs[i + 1]!;
      nextNonInlineWs[i] = after < n && text[after] === '\n' ? i : nextNonInlineWs[after]!;
    } else {
      nextNonInlineWs[i] = i;
    }
  }

  const labelEnd = new Int32Array(n).fill(-1);
  const angleDestEnd = new Int32Array(n).fill(-1);
  const titleEnd = new Int32Array(n).fill(-1);
  let nextCloseBracket = -1;
  let nextGt = -1;
  let nextDoubleQuote = -1;
  let nextSingleQuote = -1;
  let nextCloseParen = -1;

  for (let i = n - 1; i >= 0; i -= 1) {
    const ch = text[i]!;
    if (ch === '[') labelEnd[i] = nextCloseBracket;
    if (ch === '<') angleDestEnd[i] = nextGt;
    if (ch === '"') titleEnd[i] = nextDoubleQuote;
    else if (ch === "'") titleEnd[i] = nextSingleQuote;
    else if (ch === '(') titleEnd[i] = nextCloseParen;

    if (ch === '\n') {
      nextGt = -1;
      if (isBlankNewline(i)) {
        nextCloseBracket = -1;
        nextDoubleQuote = -1;
        nextSingleQuote = -1;
        nextCloseParen = -1;
      }
    } else if (unescaped[i] === 1) {
      if (ch === ']') nextCloseBracket = i;
      else if (ch === '[') nextCloseBracket = -1;
      else if (ch === '>') nextGt = i + 1;
      else if (ch === '<') nextGt = -1;
      else if (ch === '"') nextDoubleQuote = i + 1;
      else if (ch === "'") nextSingleQuote = i + 1;
      else if (ch === ')') nextCloseParen = i + 1;
      else if (ch === '(') nextCloseParen = -1;
    }
  }

  const bareDestEnd = new Int32Array(n).fill(-1);
  const closeStack: number[] = [];
  let pos = 0;
  while (pos < n) {
    if (isBareDestDelimiter(text, pos)) {
      pos += 1;
      continue;
    }
    const runStart = pos;
    while (pos < n && !isBareDestDelimiter(text, pos)) pos += 1;
    const runEnd = pos;
    closeStack.length = 0;

    for (let k = runEnd - 1; k >= runStart; k -= 1) {
      if (unescaped[k] === 1) {
        const ch = text[k]!;
        if (ch === ')') {
          closeStack.push(k);
        } else if (ch === '(') {
          if (closeStack.length > 0 && closeStack[closeStack.length - 1]! >= 0) {
            closeStack.pop();
          } else {
            closeStack.push(-1);
          }
        }
      }
      if (closeStack.length === 0) {
        bareDestEnd[k] = runEnd;
      } else {
        const top = closeStack[closeStack.length - 1]!;
        bareDestEnd[k] = top < 0 || top === k ? -1 : top;
      }
    }
  }

  return {
    unescaped,
    nextNonHorizWs,
    nextNonInlineWs,
    labelEnd,
    angleDestEnd,
    bareDestEnd,
    titleEnd
  };
}

function isAtxHeading(text: string, start: number, lineEnd: number): boolean {
  let count = 0;
  while (start + count < lineEnd && text[start + count] === '#' && count <= 6) count += 1;
  if (count < 1 || count > 6) return false;
  const after = start + count;
  return after === lineEnd || text[after] === ' ' || text[after] === '\t';
}

function isThematicBreak(text: string, start: number, lineEnd: number): boolean {
  if (start >= lineEnd) return false;
  const marker = text[start]!;
  if (marker !== '-' && marker !== '*' && marker !== '_') return false;
  let count = 0;
  for (let i = start; i < lineEnd; i += 1) {
    const ch = text[i]!;
    if (ch === marker) count += 1;
    else if (ch !== ' ' && ch !== '\t') return false;
  }
  return count >= 3;
}

function stripLeadingListMarker(text: string, start: number, lineEnd: number): number {
  if (start >= lineEnd) return -1;
  const ch = text[start]!;
  if (ch === '-' || ch === '*' || ch === '+') {
    const next = start + 1;
    if (next === lineEnd || text[next] === ' ' || text[next] === '\t') {
      return next < lineEnd ? next + 1 : next;
    }
    return -1;
  }
  let digits = 0;
  while (start + digits < lineEnd && digits < 9) {
    const code = text.charCodeAt(start + digits);
    if (code < 0x30 || code > 0x39) break;
    digits += 1;
  }
  if (digits > 0 && start + digits < lineEnd) {
    const delim = text[start + digits]!;
    if (delim === '.' || delim === ')') {
      const next = start + digits + 1;
      if (next === lineEnd || text[next] === ' ' || text[next] === '\t') {
        return next < lineEnd ? next + 1 : next;
      }
    }
  }
  return -1;
}

function lookupDestination(
  text: string,
  idx: MarkdownScanIndex,
  start: number
): { target: string; end: number } | undefined {
  if (start >= text.length) return undefined;
  if (text[start] === '<') {
    const end = idx.angleDestEnd[start]!;
    if (end < 0) return undefined;
    return { target: text.slice(start + 1, end - 1), end };
  }
  const end = idx.bareDestEnd[start]!;
  if (end < 0) return undefined;
  return { target: text.slice(start, end), end };
}

function extractReferenceDefinitions(text: string): {
  proseWithoutDefs: string;
  refDefs: Map<string, string>;
} {
  const n = text.length;
  const idx = buildMarkdownScanIndex(text);
  const refDefs = new Map<string, string>();
  const outParts: string[] = [];
  let lineStart = 0;
  let inParagraph = false;
  let prevBlockquoteDepth = 0;

  while (lineStart < n) {
    const rawLineEnd = text.indexOf('\n', lineStart);
    const lineEnd = rawLineEnd >= 0 ? rawLineEnd : n;
    const nextLineStart = rawLineEnd >= 0 ? rawLineEnd + 1 : n;

    let p = lineStart;
    let blockquoteDepth = 0;
    while (p < lineEnd) {
      const spacesEnd = Math.min(p + 3, lineEnd);
      let s = p;
      while (s < spacesEnd && text[s] === ' ') s += 1;
      if (s < lineEnd && text[s] === '>') {
        blockquoteDepth += 1;
        p = s + 1;
        if (p < lineEnd && (text[p] === ' ' || text[p] === '\t')) p += 1;
      } else {
        break;
      }
    }
    if (blockquoteDepth !== prevBlockquoteDepth) {
      inParagraph = false;
      prevBlockquoteDepth = blockquoteDepth;
    }

    const firstNonWs = idx.nextNonHorizWs[p]!;
    if (firstNonWs >= lineEnd) {
      inParagraph = false;
      outParts.push(text.slice(lineStart, nextLineStart));
      lineStart = nextLineStart;
      continue;
    }

    let contentStart = p;
    let indent = 0;
    while (contentStart < lineEnd && indent < 4 && text[contentStart] === ' ') {
      contentStart += 1;
      indent += 1;
    }

    if (indent < 4) {
      if (isThematicBreak(text, contentStart, lineEnd) || isAtxHeading(text, contentStart, lineEnd)) {
        inParagraph = false;
        outParts.push(text.slice(lineStart, nextLineStart));
        lineStart = nextLineStart;
        continue;
      }
      const afterList = stripLeadingListMarker(text, contentStart, lineEnd);
      if (afterList >= 0) {
        inParagraph = false;
        contentStart = afterList;
        let listIndent = 0;
        while (contentStart < lineEnd && listIndent < 4 && text[contentStart] === ' ') {
          contentStart += 1;
          listIndent += 1;
        }
        indent = listIndent;
        if (idx.nextNonHorizWs[contentStart]! >= lineEnd) {
          outParts.push(text.slice(lineStart, nextLineStart));
          lineStart = nextLineStart;
          continue;
        }
      }
    }

    let defEnd = -1;
    let parsedLabel = '';
    let parsedTarget = '';

    // CommonMark §4.7 (Example 213): link reference definitions cannot interrupt an open paragraph.
    if (!inParagraph && indent < 4 && text[contentStart] === '[') {
      const closeBracket = idx.labelEnd[contentStart]!;
      if (closeBracket > contentStart && text[closeBracket + 1] === ':') {
        const normalized = normalizeRefLabel(text.slice(contentStart + 1, closeBracket));
        if (normalized.length > 0) {
          let cursor = idx.nextNonHorizWs[closeBracket + 2]!;
          if (cursor < n && text[cursor] === '\n') {
            cursor = idx.nextNonHorizWs[cursor + 1]!;
          }
          const destRes = lookupDestination(text, idx, cursor);
          if (destRes !== undefined && destRes.target.trim().length > 0) {
            const wsAfterDest = idx.nextNonHorizWs[destRes.end]!;
            if (wsAfterDest === n || text[wsAfterDest] === '\n') {
              defEnd = wsAfterDest;
              parsedLabel = normalized;
              parsedTarget = destRes.target.trim();
              if (wsAfterDest < n && text[wsAfterDest] === '\n') {
                const titleStart = idx.nextNonHorizWs[wsAfterDest + 1]!;
                const tEnd = titleStart < n ? idx.titleEnd[titleStart]! : -1;
                if (tEnd >= 0) {
                  const afterTitle = idx.nextNonHorizWs[tEnd]!;
                  if (afterTitle === n || text[afterTitle] === '\n') {
                    defEnd = afterTitle;
                  }
                }
              }
            } else if (wsAfterDest > destRes.end) {
              const tEnd = idx.titleEnd[wsAfterDest]!;
              if (tEnd >= 0) {
                const afterTitle = idx.nextNonHorizWs[tEnd]!;
                if (afterTitle === n || text[afterTitle] === '\n') {
                  defEnd = afterTitle;
                  parsedLabel = normalized;
                  parsedTarget = destRes.target.trim();
                }
              }
            }
          }
        }
      }
    }

    if (defEnd >= 0) {
      if (!refDefs.has(parsedLabel)) refDefs.set(parsedLabel, parsedTarget);
      const advanceTo = defEnd < n && text[defEnd] === '\n' ? defEnd + 1 : defEnd;
      outParts.push(text.slice(lineStart, advanceTo).replace(/[^\n]/g, ' '));
      lineStart = advanceTo;
    } else {
      if (indent < 4) inParagraph = true;
      outParts.push(text.slice(lineStart, nextLineStart));
      lineStart = nextLineStart;
    }
  }

  return { proseWithoutDefs: outParts.join(''), refDefs };
}

function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  for (const line of stripFencedCodeBlocks(markdown).split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const slug = match[1]!
      .toLowerCase()
      .replace(/[`*_~]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-');
    if (slug) slugs.add(slug);
  }
  return slugs;
}

type ExtractedMarkdownLink =
  | { readonly kind: 'target'; readonly rawTarget: string }
  | { readonly kind: 'undefined_ref'; readonly label: string };

interface BracketOpener {
  readonly index: number;
  readonly isImage: boolean;
  containsLink: boolean;
  hasInnerBracket: boolean;
}

function extractMarkdownLinks(markdown: string): ExtractedMarkdownLink[] {
  const withoutFences = stripFencedCodeBlocks(markdown);
  const { proseWithoutDefs, refDefs } = extractReferenceDefinitions(withoutFences);
  const prose = stripInlineCodeSpans(proseWithoutDefs);
  const n = prose.length;
  const idx = buildMarkdownScanIndex(prose);
  const results: ExtractedMarkdownLink[] = [];
  const checkedDefLabels = new Set<string>();
  const stack: BracketOpener[] = [];
  const unmarkedNonImageOpeners: BracketOpener[] = [];

  const markOuterContainsLink = (isImage: boolean): void => {
    if (isImage) return;
    while (unmarkedNonImageOpeners.length > 0) {
      unmarkedNonImageOpeners.pop()!.containsLink = true;
    }
  };

  for (let i = 0; i < n; i += 1) {
    const ch = prose[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      const after = idx.nextNonHorizWs[i + 1]!;
      if (after < n && prose[after] === '\n') {
        stack.length = 0;
        unmarkedNonImageOpeners.length = 0;
      }
      continue;
    }
    if (ch === '!' && prose[i + 1] === '[') {
      if (stack.length > 0) stack[stack.length - 1]!.hasInnerBracket = true;
      stack.push({ index: i + 1, isImage: true, containsLink: false, hasInnerBracket: false });
      i += 1;
      continue;
    }
    if (ch === '[') {
      if (stack.length > 0) stack[stack.length - 1]!.hasInnerBracket = true;
      const opener: BracketOpener = {
        index: i,
        isImage: false,
        containsLink: false,
        hasInnerBracket: false
      };
      stack.push(opener);
      unmarkedNonImageOpeners.push(opener);
      continue;
    }
    if (ch !== ']') continue;

    const opener = stack.pop();
    if (!opener) continue;
    if (
      !opener.isImage &&
      unmarkedNonImageOpeners.length > 0 &&
      unmarkedNonImageOpeners[unmarkedNonImageOpeners.length - 1] === opener
    ) {
      unmarkedNonImageOpeners.pop();
    }
    if (!opener.isImage && opener.containsLink) continue;

    // 1. Inline link/image: [text](destination "optional title") — O(1) precomputed lookahead
    if (prose[i + 1] === '(') {
      let p = idx.nextNonInlineWs[i + 2]!;
      let target = '';
      let validInline = false;

      if (p < n && prose[p] === ')') {
        validInline = true;
      } else {
        const destRes = lookupDestination(prose, idx, p);
        if (destRes !== undefined) {
          target = destRes.target.trim();
          const afterDest = idx.nextNonInlineWs[destRes.end]!;
          if (afterDest < n && prose[afterDest] === ')') {
            p = afterDest;
            validInline = true;
          } else if (afterDest > destRes.end && afterDest < n) {
            const tEnd = idx.titleEnd[afterDest]!;
            if (tEnd >= 0) {
              const afterTitle = idx.nextNonInlineWs[tEnd]!;
              if (afterTitle < n && prose[afterTitle] === ')') {
                p = afterTitle;
                validInline = true;
              }
            }
          }
        }
      }

      if (validInline) {
        if (target) results.push({ kind: 'target', rawTarget: target });
        markOuterContainsLink(opener.isImage);
        i = p;
        continue;
      }
    }

    // 2. Full [text][ref] or collapsed [text][] reference link (CommonMark §6.5 / Example 571)
    if (prose[i + 1] === '[') {
      const refEnd = idx.labelEnd[i + 1]!;
      const isValidFollowingLabel =
        refEnd >= 0 && (refEnd === i + 2 || idx.nextNonInlineWs[i + 2]! < refEnd);
      if (isValidFollowingLabel) {
        const isCollapsed = refEnd === i + 2;
        if (!isCollapsed || !opener.hasInnerBracket) {
          const rawLabel = isCollapsed
            ? prose.slice(opener.index + 1, i)
            : prose.slice(i + 2, refEnd);
          const normalized = normalizeRefLabel(rawLabel);
          if (normalized.length > 0) {
            const resolved = refDefs.get(normalized);
            if (resolved !== undefined) {
              checkedDefLabels.add(normalized);
              results.push({ kind: 'target', rawTarget: resolved });
              markOuterContainsLink(opener.isImage);
              i = refEnd;
              continue;
            }
            if (prose[refEnd + 1] !== '(') {
              results.push({ kind: 'undefined_ref', label: rawLabel });
              i = refEnd;
              continue;
            }
          }
        }
        // Followed by [] or a valid [label]: never fall back to shortcut reference link.
        continue;
      }
    }

    // 3. Shortcut reference link [label] — O(1) inner-bracket guard; pairwise disjoint slices
    if (refDefs.size > 0 && !opener.hasInnerBracket) {
      const normalized = normalizeRefLabel(prose.slice(opener.index + 1, i));
      const resolved = refDefs.get(normalized);
      if (resolved !== undefined) {
        checkedDefLabels.add(normalized);
        results.push({ kind: 'target', rawTarget: resolved });
        markOuterContainsLink(opener.isImage);
      }
    }
  }

  for (const [label, target] of refDefs) {
    if (!checkedDefLabels.has(label)) {
      results.push({ kind: 'target', rawTarget: target });
    }
  }

  return results;
}

function auditPublicMarkdownHygiene(root: string): string[] {
  const files = collectExportedPublicMarkdownFiles(root);
  const ignoredEntries = parseGitattributesExportIgnores(root) ?? [...REQUIRED_EXPORT_IGNORE_ENTRIES];
  const personalPathPattern = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
  const privateRefPattern = /docs\/private/i;
  const violations: string[] = [];

  for (const filePath of files) {
    const rel = path.relative(root, filePath).replaceAll('\\', '/');
    const content = readFileSync(filePath, 'utf8');

    if (privateRefPattern.test(content)) {
      violations.push(`${rel} references docs/private`);
    }
    if (personalPathPattern.test(content)) {
      violations.push(`${rel} contains a developer personal path`);
    }

    for (const item of extractMarkdownLinks(content)) {
      if (item.kind === 'undefined_ref') {
        violations.push(`${rel} has undefined reference link '[${item.label}]'`);
        continue;
      }
      const rawTarget = item.rawTarget;
      if (
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:')
      ) {
        continue;
      }
      const hashIndex = rawTarget.indexOf('#');
      const filePart = hashIndex >= 0 ? rawTarget.slice(0, hashIndex) : rawTarget;
      const anchorPart = hashIndex >= 0 ? rawTarget.slice(hashIndex + 1) : '';
      const targetPath =
        filePart === '' ? filePath : path.resolve(path.dirname(filePath), filePart);
      const relTarget = path.relative(root, targetPath).replaceAll('\\', '/');

      if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
        violations.push(`${rel} links outside archive root via '${rawTarget}'`);
        continue;
      }
      if (isExportIgnoredTarget(root, targetPath, ignoredEntries)) {
        violations.push(`${rel} links to export-ignored path '${relTarget}' via '${rawTarget}'`);
        continue;
      }
      if (!existsSync(targetPath)) {
        violations.push(`${rel} has broken relative link '${rawTarget}'`);
        continue;
      }
      if (anchorPart) {
        const targetSlugs = headingSlugs(readFileSync(targetPath, 'utf8'));
        if (!targetSlugs.has(anchorPart.toLowerCase())) {
          violations.push(`${rel} has broken anchor '#${anchorPart}' in '${rawTarget}'`);
        }
      }
    }
  }

  return violations;
}

describe('public documentation hygiene', () => {
  it('keeps exported public Markdown free of private references, personal paths, and broken or non-exported links', () => {
    const files = collectExportedPublicMarkdownFiles(repoRoot);
    expect(files.map((f) => path.relative(repoRoot, f))).toEqual(
      expect.arrayContaining([
        'README.md',
        'ARCHITECTURE.md',
        'docs/api/README.md',
        'docs/api/runtime.md',
        'docs/api/catalog.md',
        'docs/api/chat.md',
        'docs/api/memory-connections.md'
      ])
    );

    const parsedIgnores = parseGitattributesExportIgnores(repoRoot);
    if (parsedIgnores !== undefined) {
      expect(parsedIgnores).toEqual(expect.arrayContaining([...REQUIRED_EXPORT_IGNORE_ENTRIES]));
    } else {
      for (const excluded of REQUIRED_EXPORT_IGNORE_ENTRIES) {
        expect(
          existsSync(path.join(repoRoot, excluded)),
          `exported archive must omit '${excluded}'`
        ).toBe(false);
      }
    }

    expect(auditPublicMarkdownHygiene(repoRoot)).toEqual([]);
  });

  it('rejects export-ignored inline links, broken reference anchors and undefined refs while allowing valid public links', () => {
    const cleanRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-clean-'));
    temporaryDirectories.push(cleanRoot);
    writeFixtureFile(
      cleanRoot,
      '.gitattributes',
      'docs/private export-ignore\nAGENTS.md export-ignore\nREVIEW.md export-ignore\n.gitattributes export-ignore\n'
    );
    writeFixtureFile(cleanRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(cleanRoot, 'docs/api/guide.md', '# Guide\n\n## Valid Section\n');
    writeFixtureFile(
      cleanRoot,
      'README.md',
      [
        '# Clean Docs',
        'See [Guide](docs/api/guide.md#valid-section "Guide"), [Guide Ref][guide], [Guide][], and [guide].',
        'Code span `[ignored](REVIEW.md)` and fenced blocks are skipped:',
        '```md',
        '[ignored](REVIEW.md)',
        '```',
        '~~~md',
        '[ignored][no-such-ref]',
        '~~~',
        '',
        '[guide]: <docs/api/guide.md#valid-section> "Guide"'
      ].join('\n')
    );
    expect(auditPublicMarkdownHygiene(cleanRoot)).toEqual([]);

    const badRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-bad-'));
    temporaryDirectories.push(badRoot);
    writeFixtureFile(
      badRoot,
      '.gitattributes',
      'docs/private export-ignore\nAGENTS.md export-ignore\nREVIEW.md export-ignore\n.gitattributes export-ignore\n'
    );
    writeFixtureFile(badRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(badRoot, 'docs/api/guide.md', '# Guide\n\n## Valid Section\n');
    writeFixtureFile(
      badRoot,
      'README.md',
      [
        '# Broken Docs',
        'Inline non-exported: [Review](REVIEW.md)',
        'Bad reference anchor: [see][bad-ref]',
        'Undefined reference: [missing][no-such-ref]',
        '',
        '[bad-ref]: docs/api/guide.md#missing-anchor'
      ].join('\n')
    );

    const violations = auditPublicMarkdownHygiene(badRoot);
    expect(violations).toEqual(
      expect.arrayContaining([
        "README.md links to export-ignored path 'REVIEW.md' via 'REVIEW.md'",
        "README.md has broken anchor '#missing-anchor' in 'docs/api/guide.md#missing-anchor'",
        "README.md has undefined reference link '[no-such-ref]'"
      ])
    );
    expect(violations).toHaveLength(3);
  });

  it('handles nested brackets in inline links and multiline CommonMark reference definitions', () => {
    const baseAttrs =
      'docs/private export-ignore\nAGENTS.md export-ignore\nREVIEW.md export-ignore\n.gitattributes export-ignore\n';

    // Case 1 (positive): multiline reference definition + reference link usage
    const multilineValidRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-multiline-ok-'));
    temporaryDirectories.push(multilineValidRoot);
    writeFixtureFile(multilineValidRoot, '.gitattributes', baseAttrs);
    writeFixtureFile(multilineValidRoot, 'docs/api/README.md', '# API\n');
    writeFixtureFile(
      multilineValidRoot,
      'README.md',
      ['[guide]:', '  docs/api/README.md', '', 'See [API guide][guide].'].join('\n')
    );
    expect(auditPublicMarkdownHygiene(multilineValidRoot)).toEqual([]);

    // Case 2 (negative): paired brackets inside inline link text pointing to export-ignored file
    const pairedBracketRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-paired-'));
    temporaryDirectories.push(pairedBracketRoot);
    writeFixtureFile(pairedBracketRoot, '.gitattributes', baseAttrs);
    writeFixtureFile(pairedBracketRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(pairedBracketRoot, 'README.md', '[See [review]](REVIEW.md)\n');
    expect(auditPublicMarkdownHygiene(pairedBracketRoot)).toEqual([
      "README.md links to export-ignored path 'REVIEW.md' via 'REVIEW.md'"
    ]);

    // Case 3 (negative): nested inline link pointing to export-ignored file (outer link must not swallow inner)
    const nestedInlineRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-nested-'));
    temporaryDirectories.push(nestedInlineRoot);
    writeFixtureFile(nestedInlineRoot, '.gitattributes', baseAttrs);
    writeFixtureFile(nestedInlineRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(nestedInlineRoot, 'README.md', '[Outer [inner](REVIEW.md)](README.md)\n');
    expect(auditPublicMarkdownHygiene(nestedInlineRoot)).toEqual([
      "README.md links to export-ignored path 'REVIEW.md' via 'REVIEW.md'"
    ]);

    // Case 4 (negative): multiline reference definition pointing to export-ignored file
    const multilineBadRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-multiline-bad-'));
    temporaryDirectories.push(multilineBadRoot);
    writeFixtureFile(multilineBadRoot, '.gitattributes', baseAttrs);
    writeFixtureFile(multilineBadRoot, 'docs/private/progress.md', '# Private Progress\n');
    writeFixtureFile(
      multilineBadRoot,
      'README.md',
      ['[secret]:', '  docs/private/progress.md', '', '[Read][secret]'].join('\n')
    );
    expect(auditPublicMarkdownHygiene(multilineBadRoot)).toEqual(
      expect.arrayContaining([
        "README.md links to export-ignored path 'docs/private/progress.md' via 'docs/private/progress.md'"
      ])
    );
  });

  it('does not let a paragraph-continuation reference definition swallow an inline link (F06-a)', () => {
    const baseAttrs =
      'docs/private export-ignore\nAGENTS.md export-ignore\nREVIEW.md export-ignore\n.gitattributes export-ignore\n';
    const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-f06a-'));
    temporaryDirectories.push(root);
    writeFixtureFile(root, '.gitattributes', baseAttrs);
    writeFixtureFile(root, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(
      root,
      'README.md',
      ['[guide]: README.md', '', 'Intro', '[guide]:', '  [Review](REVIEW.md)'].join('\n')
    );

    expect(auditPublicMarkdownHygiene(root)).toEqual([
      "README.md links to export-ignored path 'REVIEW.md' via 'REVIEW.md'"
    ]);
  });

  it('does not fall back to shortcut reference when followed by a valid link label (F06-b)', () => {
    const baseAttrs =
      'docs/private export-ignore\nAGENTS.md export-ignore\nREVIEW.md export-ignore\n.gitattributes export-ignore\n';

    // F06-b: [plain] is followed by valid label [Guide], so [plain] cannot become a shortcut link
    // and therefore cannot suppress the outer (REVIEW.md) link.
    const f06bRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-f06b-'));
    temporaryDirectories.push(f06bRoot);
    writeFixtureFile(f06bRoot, '.gitattributes', baseAttrs);
    writeFixtureFile(f06bRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(
      f06bRoot,
      'README.md',
      ['[Outer [plain][Guide](bad title)](REVIEW.md)', '', '[plain]: README.md'].join('\n')
    );
    expect(auditPublicMarkdownHygiene(f06bRoot)).toEqual([
      "README.md links to export-ignored path 'REVIEW.md' via 'REVIEW.md'"
    ]);

    // Contrast: when the inner inline link IS valid, CommonMark suppresses the outer link
    const suppressedOuterRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-f06b-inner-'));
    temporaryDirectories.push(suppressedOuterRoot);
    writeFixtureFile(suppressedOuterRoot, '.gitattributes', baseAttrs);
    writeFixtureFile(suppressedOuterRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(
      suppressedOuterRoot,
      'README.md',
      '[Outer [inner](README.md)](REVIEW.md)\n'
    );
    expect(auditPublicMarkdownHygiene(suppressedOuterRoot)).toEqual([]);
  });

  it('scans pathological repeated inline/title/bracket/definition inputs in strict linear time (F06-c)', () => {
    const measureMs = (markdown: string): { elapsedMs: number; links: ExtractedMarkdownLink[] } => {
      const start = performance.now();
      const links = extractMarkdownLinks(markdown);
      return { elapsedMs: performance.now() - start, links };
    };

    const smallParens = measureMs('[a]('.repeat(5_000));
    const largeParens = measureMs('[a]('.repeat(25_000));
    expect(smallParens.links).toEqual([]);
    expect(largeParens.links).toEqual([]);
    expect(largeParens.elapsedMs).toBeLessThan(250);
    expect(largeParens.elapsedMs).toBeLessThan(Math.max(smallParens.elapsedMs * 12, 80));

    const unclosedTitles = measureMs('[a](u "'.repeat(15_000));
    expect(unclosedTitles.links).toEqual([]);
    expect(unclosedTitles.elapsedMs).toBeLessThan(250);

    const deepBrackets = measureMs('[['.repeat(15_000) + ']]'.repeat(15_000));
    expect(deepBrackets.links).toEqual([]);
    expect(deepBrackets.elapsedMs).toBeLessThan(250);

    const badDefs = measureMs('[a]: ('.repeat(20_000));
    expect(badDefs.links).toEqual([]);
    expect(badDefs.elapsedMs).toBeLessThan(250);
  });
});
