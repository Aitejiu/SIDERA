import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { serveMcpTools } from '@botiverse/oar';
import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/index.js';

const openApps: WorkbenchApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix = 'workbench-agt-m2-api-'): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function writeSkill(
  root: string,
  name: string,
  frontmatterName: string,
  description: string,
  extraFiles: Record<string, string> = {}
): string {
  const directory = path.join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'SKILL.md'),
    [
      '---',
      `name: ${frontmatterName}`,
      `description: "${description}"`,
      '---',
      '',
      '# skill body'
    ].join('\n')
  );
  for (const [relative, content] of Object.entries(extraFiles)) {
    const filePath = path.join(directory, relative);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }
  return directory;
}

function injectJson(
  workbench: WorkbenchApp,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown
) {
  return workbench.app.inject({
    method,
    url,
    headers: {
      host: '127.0.0.1:4519',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

async function app(
  hostSkillDirectories?: readonly string[],
  secret = 'synthetic-secret'
): Promise<WorkbenchApp> {
  const workbench = await createWorkbenchApp({
    dataDir: temporaryDirectory('workbench-agt-m2-data-'),
    ...(hostSkillDirectories === undefined ? {} : { hostSkillDirectories }),
    catalogSecretStore: {
      putNew: async () => undefined,
      replaceOwned: async () => undefined,
      read: async () => secret,
      deleteOwned: async () => undefined
    }
  });
  openApps.push(workbench);
  return workbench;
}

async function waitFor<T>(read: () => T | Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

afterEach(async () => {
  while (openApps.length > 0) await openApps.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('AGT-M2 host skill discovery and import', () => {
  it('discovers, dedupes, imports, role-binds and updates host skills without modifying them', async () => {
    const rootOne = temporaryDirectory('workbench-agt-m2-host-one-');
    const rootTwo = temporaryDirectory('workbench-agt-m2-host-two-');
    const skillDir = writeSkill(rootOne, 'skill-a', 'skill-a', 'Short skill', {
      'notes.txt': 'notes'
    });
    const stitchDir = writeSkill(
      rootOne,
      'stitch-dir',
      'stitch::code-to-design',
      'A long description '.repeat(100)
    );
    const badDir = writeSkill(rootOne, 'bad-symlink', 'bad-symlink', 'bad');
    symlinkSync('/etc/passwd', path.join(badDir, '.escape'));
    const skillLink = path.join(rootTwo, 'skill-a');
    symlinkSync(skillDir, skillLink);
    const workbench = await app([rootOne, rootTwo]);
    const role = await workbench.modules.catalog.service.createRole({ name: 'Importer' });

    const discovered = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    expect(discovered.statusCode).toBe(200);
    const list = discovered.json().data as Array<Record<string, unknown>>;
    const skillA = list.find((item) => item.name === 'skill-a');
    expect(skillA).toMatchObject({
      importable: true,
      skillSlug: 'skill-a',
      status: 'new'
    });
    expect(skillA!.sources).toEqual(['source-1', 'source-2']);
    expect(JSON.stringify(list)).not.toContain(rootOne);
    expect(JSON.stringify(list)).not.toContain(rootTwo);
    const stitch = list.find((item) => item.name === 'stitch::code-to-design');
    expect(stitch).toMatchObject({
      importable: true,
      skillSlug: 'stitch-code-to-design'
    });
    expect(String(stitch!.description).length).toBeGreaterThan(1024);
    const bad = list.find((item) => item.name === 'bad-symlink');
    expect(bad).toMatchObject({
      importable: false,
      skipReason: 'symlink_inside_skill_not_allowed'
    });

    const hostBefore = {
      skill: readFileSync(path.join(skillDir, 'SKILL.md')),
      stitch: readFileSync(path.join(stitchDir, 'SKILL.md'))
    };
    const imported = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [skillA!.key, stitch!.key],
      roleId: role.roleId
    });
    expect(imported.statusCode).toBe(200);
    const importedData = imported.json().data as {
      imported: Array<{ resourceId: string; revision: number; name: string }>;
      role: { roleId: string; revision: number; resources: Array<{ resourceId: string }> };
    };
    expect(importedData.imported).toHaveLength(2);
    expect(importedData.role.resources.map((ref) => ref.resourceId)).toEqual(
      expect.arrayContaining(importedData.imported.map((resource) => resource.resourceId))
    );
    expect(readFileSync(path.join(skillDir, 'SKILL.md'))).toEqual(hostBefore.skill);
    expect(readFileSync(path.join(stitchDir, 'SKILL.md'))).toEqual(hostBefore.stitch);

    const second = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    const secondList = second.json().data as Array<Record<string, unknown>>;
    expect(secondList.find((item) => item.name === 'skill-a')).toMatchObject({
      status: 'already_up_to_date',
      existingResourceId: importedData.imported[0]!.resourceId
    });
    const idempotent = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [skillA!.key]
    });
    expect(idempotent.statusCode).toBe(200);
    expect(idempotent.json().data.imported[0].revision).toBe(importedData.imported[0]!.revision);

    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8') + '\nchanged\n'
    );
    const changed = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    expect(
      (changed.json().data as Array<Record<string, unknown>>).find(
        (item) => item.name === 'skill-a'
      )
    ).toMatchObject({ status: 'update_available' });
    const updated = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [skillA!.key]
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data.imported[0].revision).toBe(
      importedData.imported[0]!.revision + 1
    );
  });

  it('imports nested reference SKILL.md and object command arrays without touching hosts', async () => {
    const root = temporaryDirectory('workbench-agt-qa-r3-skills-');
    const oilDir = path.join(root, 'oil-ui');
    mkdirSync(path.join(oilDir, 'skills', 'oil-motion-effect'), { recursive: true });
    writeFileSync(
      path.join(oilDir, 'SKILL.md'),
      '---\nname: oil-ui\ndescription: Oil UI.\n---\n\nBody.\n'
    );
    writeFileSync(
      path.join(oilDir, 'skills', 'oil-motion-effect', 'SKILL.md'),
      '---\nname: oil-motion-effect\ndescription: Nested reference.\n---\n\nNested.\n'
    );
    const vcDir = path.join(root, 'vc');
    mkdirSync(vcDir, { recursive: true });
    writeFileSync(
      path.join(vcDir, 'SKILL.md'),
      [
        '---',
        'name: VC CLI Assistant',
        'description: VC interview assistant.',
        'commands:',
        '  - name: vc',
        '    description: VC 面试间助手',
        '---',
        '',
        'Body.'
      ].join('\n')
    );
    const before = {
      oil: readFileSync(path.join(oilDir, 'SKILL.md')),
      nested: readFileSync(path.join(oilDir, 'skills', 'oil-motion-effect', 'SKILL.md')),
      vc: readFileSync(path.join(vcDir, 'SKILL.md'))
    };
    const workbench = await app([root]);
    const discovered = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    const list = discovered.json().data as Array<Record<string, unknown>>;
    expect(list.find((item) => item.name === 'oil-ui')).toMatchObject({
      importable: true,
      status: 'new'
    });
    expect(list.find((item) => item.name === 'VC CLI Assistant')).toMatchObject({
      importable: true,
      skillSlug: 'vc-cli-assistant',
      status: 'new'
    });
    const imported = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [
        list.find((item) => item.name === 'oil-ui')!.key,
        list.find((item) => item.name === 'VC CLI Assistant')!.key
      ]
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json().data.imported).toHaveLength(2);
    expect(readFileSync(path.join(oilDir, 'SKILL.md'))).toEqual(before.oil);
    expect(
      readFileSync(path.join(oilDir, 'skills', 'oil-motion-effect', 'SKILL.md'))
    ).toEqual(before.nested);
    expect(readFileSync(path.join(vcDir, 'SKILL.md'))).toEqual(before.vc);
  });

  it('accepts real-world array allowed-tools, nested metadata and large skill packages', async () => {
    const root = temporaryDirectory('workbench-agt-qa-skills-');
    const richDir = path.join(root, 'rich-skill');
    mkdirSync(richDir, { recursive: true });
    writeFileSync(
      path.join(richDir, 'SKILL.md'),
      [
        '---',
        'name: stitch::rich-skill',
        'description: A host skill with standard frontmatter.',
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
      ].join('\n')
    );
    const largeDir = path.join(root, 'large-skill');
    mkdirSync(path.join(largeDir, 'references'), { recursive: true });
    writeFileSync(
      path.join(largeDir, 'SKILL.md'),
      '---\nname: large-skill\ndescription: Large host skill.\n---\n\nBody.\n'
    );
    writeFileSync(path.join(largeDir, 'references', 'big.txt'), 'a'.repeat(351 * 1024));
    writeFileSync(
      path.join(largeDir, 'references', 'chunk-1.txt'),
      'b'.repeat(Math.floor(1.6 * 1024 * 1024))
    );
    writeFileSync(
      path.join(largeDir, 'references', 'chunk-2.txt'),
      'c'.repeat(Math.floor(1.6 * 1024 * 1024))
    );
    const workbench = await app([root]);
    const discovered = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    expect(discovered.statusCode).toBe(200);
    const list = discovered.json().data as Array<Record<string, unknown>>;
    expect(list.find((item) => item.name === 'stitch::rich-skill')).toMatchObject({
      importable: true,
      skillSlug: 'stitch-rich-skill',
      status: 'new'
    });
    expect(list.find((item) => item.name === 'large-skill')).toMatchObject({
      importable: true,
      status: 'new'
    });
    const richKey = list.find((item) => item.name === 'stitch::rich-skill')!.key;
    const largeKey = list.find((item) => item.name === 'large-skill')!.key;
    const imported = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [richKey, largeKey]
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json().data.imported).toHaveLength(2);
    expect(readFileSync(path.join(richDir, 'SKILL.md'), 'utf8')).toContain(
      'name: stitch::rich-skill'
    );
  });
});

describe('AGT-M2 MCP JSON, probing and runtime brands HTTP APIs', () => {
  it('parses/formats MCP JSON and probes saved disabled resources and unsaved drafts', async () => {
    const served = await serveMcpTools({
      name: 'agt-m2-probe',
      tools: [
        {
          name: 'http_saved_tool',
          description: 'saved',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          handler() {
            return 'ok';
          }
        }
      ]
    });
    try {
      const auth = served.server.headers?.Authorization;
      if (auth === undefined) throw new Error('missing auth');
      const workbench = await app([], auth);
      const credential = await workbench.modules.catalog.service.createCredential({
        alias: 'probe',
        usage: 'mcp',
        source: 'macos_keychain',
        secret: auth
      });
      const resource = await workbench.modules.catalog.service.createResource({
        kind: 'mcp',
        name: 'saved probe'
      });
      const saved = await workbench.modules.catalog.service.saveResourcePackage(
        resource.resourceId,
        resource.revision,
        { actor: 'local-owner', action: 'manage' },
        {
          format: 'workbench-mcp-v1',
          transport: 'http',
          enabled: false,
          url: served.server.url,
          headers: {
            Authorization: { kind: 'secret', credentialId: credential.credentialId }
          }
        }
      );

      const parse = await injectJson(workbench, 'POST', '/api/mcp/parse-json', {
        json: JSON.stringify({
          mcpServers: {
            local: {
              command: ['node', 'server.mjs'],
              env: {
                TOKEN: { $secret: '33333333-3333-4333-8333-333333333333' }
              }
            }
          }
        })
      });
      expect(parse.statusCode).toBe(200);
      expect(parse.json().data.servers[0].definition.transport).toBe('stdio');
      expect(JSON.stringify(parse.json())).toContain('$secret');

      const format = await injectJson(workbench, 'POST', '/api/mcp/format-json', {
        servers: [
          {
            name: 'remote',
            definition: {
              format: 'workbench-mcp-v1',
              transport: 'http',
              enabled: true,
              url: 'https://example.test/mcp'
            }
          }
        ]
      });
      expect(format.statusCode).toBe(200);
      expect(format.json().data.json).toContain('"mcpServers"');

      const savedProbe = await injectJson(workbench, 'POST', '/api/mcp/probe', {
        resourceId: saved.resourceId
      });
      expect(savedProbe.statusCode).toBe(200);
      expect(savedProbe.json().data).toMatchObject({
        ok: true,
        transport: 'http'
      });
      expect(savedProbe.json().data.tools.map((tool: { name: string }) => tool.name)).toContain(
        'http_saved_tool'
      );
      expect(JSON.stringify(savedProbe.json())).not.toContain(auth);

      const draftProbe = await injectJson(workbench, 'POST', '/api/mcp/probe', {
        definition: {
          format: 'workbench-mcp-v1',
          transport: 'http',
          enabled: true,
          url: served.server.url,
          headers: { Authorization: { kind: 'literal', value: auth } }
        }
      });
      expect(draftProbe.statusCode).toBe(200);
      expect(draftProbe.json().data.ok).toBe(true);

      const brands = await injectJson(workbench, 'GET', '/api/runtime-brands');
      expect(brands.statusCode).toBe(200);
      expect(brands.json().data.opencode.light).toMatch(/^data:image\/svg\+xml,/);
      expect(brands.json().data.claude.dark).toMatch(/^data:image\/svg\+xml,/);
    } finally {
      await served.close();
    }
  });

  it('returns 400 for malformed MCP JSON and rejects ambiguous probe bodies', async () => {
    const workbench = await app([]);
    const malformed = await injectJson(workbench, 'POST', '/api/mcp/parse-json', {
      json: '{not-json'
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error).toBe('invalid_mcp_json');
    const ambiguous = await injectJson(workbench, 'POST', '/api/mcp/probe', {});
    expect(ambiguous.statusCode).toBe(400);
    const definition = {
      format: 'workbench-mcp-v1',
      transport: 'http',
      enabled: true,
      url: 'https://example.test/mcp'
    };
    const revisionOnDraft = await injectJson(workbench, 'POST', '/api/mcp/probe', {
      definition,
      revision: 1
    });
    expect(revisionOnDraft.statusCode).toBe(400);
    expect(revisionOnDraft.json().error).toBe('invalid_request');
    const removedField = await injectJson(workbench, 'POST', '/api/mcp/probe', {
      definition,
      credentialIds: ['66666666-6666-4666-8666-666666666666']
    });
    expect(removedField.statusCode).toBe(400);
    expect(removedField.json().error).toBe('invalid_request');
    for (const invalidDefinition of [
      {
        format: 'workbench-mcp-v1',
        transport: 'http',
        enabled: true,
        url: 'not-a-valid-url'
      },
      {}
    ]) {
      const invalidDraft = await injectJson(workbench, 'POST', '/api/mcp/probe', {
        definition: invalidDefinition
      });
      expect(invalidDraft.statusCode).toBe(400);
      expect(invalidDraft.json()).toMatchObject({
        error: 'invalid_request',
        reasonCode: 'invalid_mcp_definition'
      });
    }
  });

  it('validates the target role before creating any imported skill resources', async () => {
    const root = temporaryDirectory('workbench-agt-m2-orphan-');
    writeSkill(root, 'orphan-check', 'orphan-check', 'orphan');
    const workbench = await app([root]);
    const discovered = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    const key = (discovered.json().data as Array<{ key: string }>)[0]!.key;
    const response = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [key],
      roleId: randomUUID()
    });
    expect(response.statusCode).toBe(404);
    expect(await workbench.modules.catalog.service.listResources({ includeArchived: true })).toEqual(
      []
    );
  });

  it('aborts a slow probe over a real TCP connection and reaps the child promptly', async () => {
    const pidFile = path.join(temporaryDirectory('workbench-agt-m2-abort-'), 'pid');
    const workbench = await app([]);
    const address = await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const request = fetch(`${address}/api/mcp/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        definition: {
          format: 'workbench-mcp-v1',
          transport: 'stdio',
          enabled: true,
          command: [
            process.execPath,
            '-e',
            `require('node:fs').writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000);`
          ],
          environment: { PID_FILE: { kind: 'literal', value: pidFile } }
        },
        timeoutMs: 10_000
      }),
      signal: controller.signal
    }).catch(() => undefined);
    const pid = await waitFor(
      () => {
        if (!existsSync(pidFile)) return undefined;
        const value = Number(readFileSync(pidFile, 'utf8'));
        return Number.isInteger(value) && value > 0 ? value : undefined;
      },
      (value) => value !== undefined
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    controller.abort();
    await request;
    await waitFor(() => dead(pid), (value) => value === true);
    expect(dead(pid)).toBe(true);
  });
});
