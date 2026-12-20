import { describe, expect, it } from 'vitest';
import { RuntimeConfigError } from '../src/contracts/index.js';
import {
  parseConfigObject,
  parseJsonc,
  parseToml,
  stringifyJson,
  stringifyToml
} from '../src/core/codecs.js';

describe('codecs', () => {
  it('round-trips TOML config objects cleanly', () => {
    const input = {
      model: 'gpt-5',
      features: {
        plugins: true,
        reasoning: true
      },
      mcp_servers: {
        local: { command: 'npx', args: ['-y', 'demo'] }
      }
    };
    const serialized = stringifyToml(input);
    expect(parseToml(serialized)).toEqual(input);
  });

  it('rejects malformed TOML with RuntimeConfigError', () => {
    expect(() => parseToml('[broken\nkey = ')).toThrow(RuntimeConfigError);
  });

  it('parses JSONC with line comments, block comments, and trailing commas without corrupting URLs or string literals', () => {
    const raw = `{
      // single-line comment
      "proxy": "http://127.0.0.1:7897/api/*not-a-comment*/",
      "note": "keep // slashes, trailing ,}",
      "escaped": "quote \\" // still inside string",
      /* block comment
         spanning multiple lines */
      "items": [
        "one",
        "two",
      ],
      "nested": {
        "enabled": true,
      },
    }`;

    expect(parseJsonc(raw)).toEqual({
      proxy: 'http://127.0.0.1:7897/api/*not-a-comment*/',
      note: 'keep // slashes, trailing ,}',
      escaped: 'quote " // still inside string',
      items: ['one', 'two'],
      nested: { enabled: true }
    });
  });

  it('rejects unterminated JSONC block comments and non-object roots', () => {
    expect(() => parseJsonc('{ "a": 1 /* unterminated')).toThrow(RuntimeConfigError);
    expect(() => parseConfigObject('[1, 2, 3]', 'json')).toThrow(RuntimeConfigError);
    expect(stringifyJson({ ok: true })).toBe('{\n  "ok": true\n}\n');
  });
});
