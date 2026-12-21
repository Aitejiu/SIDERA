import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentPlugin } from '../../contracts/index.js';
import {
  startLocalHttpMcpServer,
  type LocalHttpMcpServer
} from '../../mcp/local-http-mcp-server.js';

export interface BasicMemoryPluginOptions {
  readonly memoryFilePath: string;
  readonly serverName?: string;
}

interface MemoryRecord {
  readonly id: string;
  readonly topic: string;
  readonly fact: string;
  readonly updatedAt: string;
}

function atomicWrite0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function createBasicMemoryPlugin(options: BasicMemoryPluginOptions): AgentPlugin {
  const serverName = options.serverName ?? 'sidera_memory';
  const memoryFilePath = path.resolve(options.memoryFilePath);
  const servers = new Map<string, LocalHttpMcpServer>();

  const loadMemories = (): MemoryRecord[] => {
    let raw: string;
    try {
      raw = fs.readFileSync(memoryFilePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is MemoryRecord =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as MemoryRecord).id === 'string' &&
          typeof (entry as MemoryRecord).topic === 'string' &&
          typeof (entry as MemoryRecord).fact === 'string' &&
          typeof (entry as MemoryRecord).updatedAt === 'string'
      );
    } catch {
      return [];
    }
  };

  const saveMemories = (memories: readonly MemoryRecord[]): void => {
    atomicWrite0600(memoryFilePath, `${JSON.stringify(memories, null, 2)}\n`);
  };

  const closeSessionServer = async (sessionId: string): Promise<void> => {
    const current = servers.get(sessionId);
    servers.delete(sessionId);
    if (current) await current.close();
  };

  return {
    id: 'memory-basic',

    async onBeforeMount(ctx) {
      const sessionId = ctx.sessionId;
      await closeSessionServer(sessionId);
      ctx.setNativeAutoMemory('off');
      const server = await startLocalHttpMcpServer({
        name: serverName,
        version: '0.2.0',
        tools: [
          {
            name: 'memory_search',
            description: 'Search persisted durable memory facts.',
            inputSchema: {
              type: 'object',
              properties: { query: { type: 'string' } },
              required: ['query']
            }
          },
          {
            name: 'memory_save',
            description: 'Persist a durable memory fact.',
            inputSchema: {
              type: 'object',
              properties: {
                topic: { type: 'string' },
                fact: { type: 'string' }
              },
              required: ['topic', 'fact']
            }
          }
        ],
        async callTool(name, args) {
          if (name === 'memory_search') {
            const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
            const memories = loadMemories();
            const matches = memories.filter((memory) => {
              if (query.length === 0) return true;
              return (
                memory.topic.toLowerCase().includes(query) ||
                memory.fact.toLowerCase().includes(query)
              );
            });
            if (matches.length === 0) {
              return { text: `No memories found for ${JSON.stringify(query)}` };
            }
            return {
              text: matches
                .map((memory) => `[${memory.id}] ${memory.topic}: ${memory.fact} (${memory.updatedAt})`)
                .join('\n')
            };
          }
          if (name === 'memory_save') {
            const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
            const fact = typeof args.fact === 'string' ? args.fact.trim() : '';
            if (topic.length === 0 || fact.length === 0) {
              return { text: 'memory_save requires non-empty topic and fact', isError: true };
            }
            const memories = loadMemories();
            const record: MemoryRecord = {
              id: `mem-${randomUUID()}`,
              topic,
              fact,
              updatedAt: new Date().toISOString()
            };
            memories.push(record);
            saveMemories(memories);
            return { text: `Saved memory ${record.id}: ${topic} => ${fact}` };
          }
          return { text: `Unknown memory tool: ${name}`, isError: true };
        }
      });
      servers.set(sessionId, server);
      ctx.addMcpServer(server.toMcpServerConfig());
      ctx.appendSystemPrompt(
        'Use the sidera_memory MCP tools memory_search and memory_save to recall and persist durable facts across sessions.'
      );
    },

    async onDispose(ctx) {
      await closeSessionServer(ctx.sessionId);
    }
  };
}
