import { parse as parseTomlRaw, stringify as stringifyTomlRaw } from 'smol-toml';
import { RuntimeConfigError, type ConfigFormat } from '../contracts/index.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside of JSON double-quoted string literals.
 */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
  // Pass 1: strip comments while preserving string literals and newlines
  let withoutComments = '';
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        const sc = input[j]!;
        if (sc === '\\') {
          j += 2;
          continue;
        }
        if (sc === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      withoutComments += input.slice(i, j);
      i = j;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && input[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < len) {
        if (input[i] === '*' && input[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (input[i] === '\n') {
          withoutComments += '\n';
        }
        i += 1;
      }
      if (!closed) {
        throw new RuntimeConfigError('Unterminated block comment in JSONC input');
      }
      continue;
    }

    withoutComments += ch;
    i += 1;
  }

  // Pass 2: remove trailing commas before `}` or `]` outside string literals
  let out = '';
  let k = 0;
  const outLen = withoutComments.length;

  while (k < outLen) {
    const ch = withoutComments[k]!;

    if (ch === '"') {
      let j = k + 1;
      while (j < outLen) {
        const sc = withoutComments[j]!;
        if (sc === '\\') {
          j += 2;
          continue;
        }
        if (sc === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += withoutComments.slice(k, j);
      k = j;
      continue;
    }

    if (ch === ',') {
      let look = k + 1;
      while (look < outLen && /\s/.test(withoutComments[look]!)) {
        look += 1;
      }
      if (withoutComments[look] === '}' || withoutComments[look] === ']') {
        k += 1;
        continue;
      }
    }

    out += ch;
    k += 1;
  }

  return out;
}

export function parseJsonc(input: string): unknown {
  const cleaned = stripJsonCommentsAndTrailingCommas(input);
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    throw new RuntimeConfigError(`Failed to parse JSONC: ${(err as Error).message}`, { cause: err });
  }
}

export function stringifyJson(data: unknown, indent = 2): string {
  return `${JSON.stringify(data, null, indent)}\n`;
}

export function parseToml(input: string): Record<string, unknown> {
  try {
    const parsed = parseTomlRaw(input);
    if (!isPlainRecord(parsed)) {
      throw new RuntimeConfigError('Parsed TOML root is not a table object');
    }
    return parsed;
  } catch (err) {
    if (err instanceof RuntimeConfigError) throw err;
    throw new RuntimeConfigError(`Failed to parse TOML: ${(err as Error).message}`, { cause: err });
  }
}

export function stringifyToml(data: Record<string, unknown>): string {
  try {
    const rendered = stringifyTomlRaw(data);
    return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
  } catch (err) {
    throw new RuntimeConfigError(`Failed to stringify TOML: ${(err as Error).message}`, { cause: err });
  }
}

export function parseConfigObject(input: string, format: ConfigFormat): Record<string, unknown> {
  if (format === 'toml') {
    return parseToml(input);
  }
  const parsed = format === 'jsonc' ? parseJsonc(input) : (() => {
    try {
      return JSON.parse(input);
    } catch (err) {
      throw new RuntimeConfigError(`Failed to parse JSON: ${(err as Error).message}`, { cause: err });
    }
  })();

  if (!isPlainRecord(parsed)) {
    throw new RuntimeConfigError(`Expected ${format.toUpperCase()} config root to be an object`);
  }
  return parsed;
}

export function stringifyConfigObject(data: Record<string, unknown>, format: ConfigFormat): string {
  if (format === 'toml') {
    return stringifyToml(data);
  }
  return stringifyJson(data);
}
