import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { McpDefinition, RuntimeInstallation } from '../src/contracts.js';
import { upgradeTransitionalOarCapabilities } from '../src/installations.js';
import { probeMcpServer } from '../src/mcp-probe.js';

describe('DOGFOOD DF-08 MCP probe diagnostics', () => {
  it('formats a timeout with milliseconds and a Chinese diagnostic', async () => {
    const definition: McpDefinition = {
      format: 'sidera-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command: [process.execPath, '-e', 'setInterval(() => {}, 1000)']
    };
    const result = await probeMcpServer({ definition, timeoutMs: 300 });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('timeout');
    expect(result.error?.message).toContain('MCP 服务连接超时（500ms）');
    expect(result.error?.message).toContain('检查启动命令');
  });

  it('formats a missing executable command in Chinese', async () => {
    const definition: McpDefinition = {
      format: 'sidera-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command: ['sidera-definitely-missing-command-xyz', '-y', 'pkg']
    };
    const result = await probeMcpServer({ definition, timeoutMs: 2_000 });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('找不到可执行命令「sidera-definitely-missing-command-xyz」');
    expect(result.error?.message).not.toContain('-y');
    expect(result.error?.message).not.toContain('pkg');
  });
});


describe('DOGFOOD DF-01 persisted plan capability projection', () => {
  it('backfills plan mode for already-persisted opencode and pi installations', () => {
    const makeInstallation = (kind: 'opencode' | 'pi'): RuntimeInstallation => ({
      runtimeId: randomUUID(),
      kind,
      executablePath: `/opt/${kind}`,
      version: kind === 'opencode' ? '2.4.6' : '1.5.2',
      capabilities: {
        execution: { status: 'supported', reasonCode: 'test', constraints: {} },
        permissionModes: {
          status: 'supported',
          reasonCode: 'oar-permission-modes',
          constraints: { supportedModes: ['full-access'], defaultMode: 'full-access' }
        }
      },
      registeredAt: '2026-12-09T00:00:00.000Z'
    });

    for (const kind of ['opencode', 'pi'] as const) {
      const upgraded = upgradeTransitionalOarCapabilities(makeInstallation(kind));
      expect(
        upgraded.capabilities.permissionModes?.constraints?.supportedModes
      ).toContain('plan');
    }
  });
});
