import { describe, expect, it } from 'vitest';

import type { McpDefinition } from '../src/contracts.js';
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
      command: ['sidera-definitely-missing-command-xyz']
    };
    const result = await probeMcpServer({ definition, timeoutMs: 2_000 });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('找不到可执行命令');
  });
});
