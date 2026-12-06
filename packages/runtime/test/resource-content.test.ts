import { describe, expect, it } from 'vitest';

import {
  MCP_DEFINITION_FORMAT,
  SKILL_PACKAGE_FORMAT,
  rewriteSkillFrontmatterName,
  validateMcpDefinition,
  validateSkillPackage
} from '../src/resource-content.js';

const SKILL = '---\nname: review-skill\ndescription: Review a synthetic release.\n---\n\nRead references/checklist.md when needed.\n';

function skill(files = []) {
  return {
    format: SKILL_PACKAGE_FORMAT,
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: SKILL }, ...files]
  };
}

describe('Skill package ABI', () => {
  it('preserves text and binary files with one canonical manifest hash', () => {
    const input = skill([
      { path: 'references/checklist.md', encoding: 'utf8', content: 'Check tests.\n' },
      { path: 'scripts/box.bin', encoding: 'base64', content: Buffer.from([0, 1, 2, 255]).toString('base64') }
    ]);
    const first = validateSkillPackage(input);
    const second = validateSkillPackage({
      ...input,
      files: [...input.files].reverse()
    });
    expect(first.manifest).toEqual(second.manifest);
    expect(first.manifest.root).toBe('SKILL.md');
    expect(first.manifest.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/checklist.md',
      'scripts/box.bin'
    ]);
    expect(Array.from(first.files.find((file) => file.path === 'scripts/box.bin')?.bytes ?? [])).toEqual([
      0, 1, 2, 255
    ]);
    expect(first.manifest.packageHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('rejects missing root, invalid frontmatter, unsafe paths and aliases', () => {
    expect(() => validateSkillPackage({ format: SKILL_PACKAGE_FORMAT, files: [] })).toThrow();
    expect(() =>
      validateSkillPackage({
        format: SKILL_PACKAGE_FORMAT,
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: 'no frontmatter' }]
      })
    ).toThrow();
    expect(() =>
      validateSkillPackage({
        format: SKILL_PACKAGE_FORMAT,
        files: [{ path: '../SKILL.md', encoding: 'utf8', content: SKILL }]
      })
    ).toThrow();
    expect(() =>
      validateSkillPackage(
        skill([{ path: 'references/checklist.md', encoding: 'utf8', content: 'x' }])
      )
    ).not.toThrow();
    expect(() =>
      validateSkillPackage(
        skill([{ path: 'References/a.md', encoding: 'utf8', content: 'x' }])
      )
    ).not.toThrow();
    expect(() =>
      validateSkillPackage(
        skill([
          { path: 'Refs/a.md', encoding: 'utf8', content: 'x' },
          { path: 'refs/b.md', encoding: 'utf8', content: 'x' }
        ])
      )
    ).toThrow();
    expect(() =>
      validateSkillPackage({
        format: SKILL_PACKAGE_FORMAT,
        files: [
          {
            path: 'SKILL.md',
            encoding: 'utf8',
            content: '---\nname: review-skill\ndescription: &d test\nother: *d\n---\n'
          }
        ]
      })
    ).toThrow();
    expect(() =>
      validateSkillPackage({
        format: SKILL_PACKAGE_FORMAT,
        files: [
          {
            path: 'SKILL.md',
            encoding: 'utf8',
            content: '---\nname: review-skill\nname: duplicate\ndescription: test\n---\n'
          }
        ]
      })
    ).toThrow();
  });

  it('rejects invalid base64 and reserved content formats', () => {
    expect(() =>
      validateSkillPackage(
        skill([{ path: 'scripts/a.bin', encoding: 'base64', content: '***=' }])
      )
    ).toThrow();
    expect(() =>
      validateSkillPackage({
        format: 'native-skill-v1',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: SKILL }]
      })
    ).toThrow();
  });
});

describe('MCP definition ABI', () => {
  it('accepts strict stdio and http unions and derives credentials', () => {
    const stdio = validateMcpDefinition({
      format: MCP_DEFINITION_FORMAT,
      transport: 'stdio',
      enabled: true,
      command: ['/usr/bin/node', 'server.mjs'],
      cwd: '/tmp',
      environment: {
        PLAIN: { kind: 'literal', value: 'value' },
        TOKEN: { kind: 'secret', credentialId: '11111111-1111-4111-8111-111111111111' }
      }
    });
    expect(stdio.definition.transport).toBe('stdio');
    expect(stdio.credentialIds).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(stdio.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const http = validateMcpDefinition({
      format: MCP_DEFINITION_FORMAT,
      transport: 'http',
      enabled: false,
      url: 'http://127.0.0.1:9999/mcp',
      headers: {
        Authorization: {
          kind: 'secret',
          credentialId: '22222222-2222-4222-8222-222222222222'
        }
      }
    });
    expect(http.definition.transport).toBe('http');
    expect(http.credentialIds).toEqual(['22222222-2222-4222-8222-222222222222']);
  });

  it('preserves JSON header/env keys such as __proto__ as own data', () => {
    const credentialId = '33333333-3333-4333-8333-333333333333';
    const input = JSON.parse(
      `{"format":"workbench-mcp-v1","transport":"http","enabled":true,"url":"http://127.0.0.1:1/mcp",` +
      `"headers":{"__proto__":{"kind":"secret","credentialId":"${credentialId}"}}}` 
    );
    const value = validateMcpDefinition(input);
    expect(Object.prototype.hasOwnProperty.call(value.definition.headers, '__proto__')).toBe(true);
    expect(value.credentialIds).toEqual([credentialId]);
    const env = JSON.parse(
      `{"format":"workbench-mcp-v1","transport":"stdio","enabled":true,"command":["node"],` +
      `"environment":{"__proto__":{"kind":"literal","value":"kept"}}}` 
    );
    const envValue = validateMcpDefinition(env);
    expect(Object.prototype.hasOwnProperty.call(envValue.definition.environment, '__proto__')).toBe(true);
  });

  it('allows target PATH/XDG/NODE_OPTIONS and PATH-resolved command names', () => {
    const value = validateMcpDefinition({
      format: MCP_DEFINITION_FORMAT,
      transport: 'stdio',
      enabled: true,
      command: ['node', '--version'],
      environment: {
        PATH: { kind: 'literal', value: '/usr/bin:/bin' },
        XDG_CONFIG_HOME: { kind: 'literal', value: '/tmp/owned-target-config' },
        NODE_OPTIONS: { kind: 'literal', value: '--no-warnings' },
        LD_PRELOAD: { kind: 'literal', value: '' }
      }
    });
    expect(value.definition.command[0]).toBe('node');
    expect(value.definition.environment?.XDG_CONFIG_HOME).toEqual({
      kind: 'literal',
      value: '/tmp/owned-target-config'
    });
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'stdio',
        enabled: true,
        command: ['node'],
        environment: {
          WORKBENCH_OPENCODE_MODEL_KEY: { kind: 'literal', value: 'borrowed' }
        }
      })
    ).toThrow();
  });

  it('passes stdio target literals through without Native interpolation', () => {
    const value = validateMcpDefinition({
      format: MCP_DEFINITION_FORMAT,
      transport: 'stdio',
      enabled: true,
      command: ['node'],
      environment: { MCP_LITERAL: { kind: 'literal', value: '{env:SHOULD_NOT_EXPAND}' } }
    });
    expect(value.definition.environment?.MCP_LITERAL).toEqual({
      kind: 'literal',
      value: '{env:SHOULD_NOT_EXPAND}'
    });
  });

  it('rejects unknown fields, injection literals, unsafe env/url and invalid credentials', () => {
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'stdio',
        enabled: true,
        command: ['/usr/bin/node'],
        timeout: 1
      })
    ).toThrow();
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'stdio',
        enabled: true,
        command: ['/usr/bin/node'],
        environment: { WORKBENCH_MCP_SECRET_X: { kind: 'literal', value: 'borrowed' } }
      })
    ).toThrow();
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'http',
        enabled: true,
        url: 'http://user:pass@127.0.0.1/mcp'
      })
    ).toThrow();
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1/{env:PARENT}'
      })
    ).toThrow();
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1/mcp',
        headers: { Authorization: { kind: 'literal', value: '{env:PARENT}' } }
      })
    ).toThrow();
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'stdio',
        enabled: true,
        command: ['node', 1] as never
      })
    ).toThrow();
    expect(() =>
      validateMcpDefinition({
        format: MCP_DEFINITION_FORMAT,
        transport: 'stdio',
        enabled: true,
        command: ['/usr/bin/node'],
        environment: { TOKEN: { kind: 'secret', credentialId: 'not-a-uuid' } }
      })
    ).toThrow();
  });
});

describe('AGT-QA host skill compatibility', () => {
  it('accepts string-array allowed-tools, nested metadata and namespaced names', () => {
    const content = [
      '---',
      'name: stitch::code-to-design',
      'description: Convert a real codebase to a design.',
      'allowed-tools:',
      '  - Read',
      '  - Write',
      'metadata:',
      '  requires:',
      '    bins:',
      '      - lark-cli',
      '  limits:',
      '    files: 88',
      '    enabled: true',
      '---',
      '',
      'Body.'
    ].join('\n');
    const validated = validateSkillPackage({
      format: SKILL_PACKAGE_FORMAT,
      files: [{ path: 'SKILL.md', encoding: 'utf8', content }]
    });
    expect(validated.manifest.files).toHaveLength(1);
  });

  it('accepts a 3.5 MiB package with a 351 KiB file under the raised limits', () => {
    const big = 'a'.repeat(351 * 1024);
    const chunk = 'b'.repeat(1024 * 1024);
    const validated = validateSkillPackage(
      skill([
        { path: 'references/big.txt', encoding: 'utf8', content: big },
        { path: 'references/chunk-1.txt', encoding: 'utf8', content: chunk },
        { path: 'references/chunk-2.txt', encoding: 'utf8', content: chunk },
        { path: 'references/chunk-3.txt', encoding: 'utf8', content: chunk }
      ])
    );
    expect(validated.manifest.totalBytes).toBeGreaterThan(3 * 1024 * 1024);
    expect(validated.manifest.files).toHaveLength(5);
  });

  it('allows nested reference SKILL.md while still requiring the root SKILL.md', () => {
    expect(() =>
      validateSkillPackage(
        skill([
          {
            path: 'skills/oil-motion-effect/SKILL.md',
            encoding: 'utf8',
            content: '---\nname: oil-motion-effect\ndescription: Nested reference.\n---\n'
          }
        ])
      )
    ).not.toThrow();
    expect(() =>
      validateSkillPackage({
        format: SKILL_PACKAGE_FORMAT,
        files: [{ path: 'skill.md', encoding: 'utf8', content: SKILL }]
      })
    ).toThrow();
    expect(() =>
      validateSkillPackage({
        format: SKILL_PACKAGE_FORMAT,
        files: [
          {
            path: 'skills/sub/SKILL.md',
            encoding: 'utf8',
            content: '---\nname: sub\ndescription: Child only.\n---\n'
          }
        ]
      })
    ).toThrow();
  });

  it('accepts object entries in commands and rewrites a human name into valid YAML', () => {
    const content = [
      '---',
      'name: VC CLI Assistant',
      'description: VC interview assistant.',
      'commands:',
      '  - name: vc',
      '    description: VC 面试间助手',
      '---',
      '',
      'Body.'
    ].join('\n');
    const rewritten = rewriteSkillFrontmatterName(content, 'vc-cli-assistant');
    expect(rewritten).toContain('name: vc-cli-assistant');
    expect(rewritten).toContain('VC 面试间助手');
    const validated = validateSkillPackage({
      format: SKILL_PACKAGE_FORMAT,
      files: [{ path: 'SKILL.md', encoding: 'utf8', content: rewritten }]
    });
    expect(validated.manifest.files).toHaveLength(1);
  });

  it('still rejects files above 2 MiB and totals above 8 MiB', () => {    expect(() =>
      validateSkillPackage(
        skill([
          {
            path: 'references/too-big.bin',
            encoding: 'utf8',
            content: 'x'.repeat(2 * 1024 * 1024 + 1)
          }
        ])
      )
    ).toThrow();
    expect(() =>
      validateSkillPackage(
        skill([
          { path: 'references/a.txt', encoding: 'utf8', content: 'x'.repeat(2 * 1024 * 1024) },
          { path: 'references/b.txt', encoding: 'utf8', content: 'x'.repeat(2 * 1024 * 1024) },
          { path: 'references/c.txt', encoding: 'utf8', content: 'x'.repeat(2 * 1024 * 1024) },
          { path: 'references/d.txt', encoding: 'utf8', content: 'x'.repeat(2 * 1024 * 1024) },
          { path: 'references/e.txt', encoding: 'utf8', content: 'x'.repeat(1024 * 1024) }
        ])
      )
    ).toThrow();
  });
});
