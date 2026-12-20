import type {
  LedgerCompactionCheckpointEntry,
  LedgerEntry,
  LedgerTurnCompletedEntry,
  SessionStorePort
} from '../contracts/index.js';
import { getLedgerEntryTurnNumber } from '../ledger/index.js';
import {
  startLocalHttpMcpServer,
  type LocalHttpMcpServer
} from '../mcp/local-http-mcp-server.js';

export interface StartLedgerMcpServerOptions {
  readonly sessionId: string;
  readonly sessionStore: SessionStorePort;
  readonly serverName?: string;
}

function numberArg(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatTurnEntry(entry: LedgerTurnCompletedEntry): string {
  const lines = [
    `[Turn ${entry.turnNumber}] runtime=${entry.runtimeId} model=${entry.model ?? 'default'} turnId=${entry.turnId}`,
    `User: ${entry.userText}`,
    `Assistant: ${entry.assistantText}`
  ];
  if (entry.toolSummaries.length > 0) {
    lines.push(
      `Tool summaries: ${entry.toolSummaries
        .map(
          (tool) =>
            `${tool.toolName}(${tool.callId})=${tool.status}${tool.blobId ? `[blob:${tool.blobId}]` : ''}: ${tool.preview}`
        )
        .join(' | ')}`
    );
  }
  if (entry.fileChanges && entry.fileChanges.length > 0) {
    lines.push(
      `Changed files: ${entry.fileChanges.map((change) => `${change.path} (${change.kind})`).join(', ')}`
    );
  }
  return lines.join('\n');
}

function formatCheckpoint(entry: LedgerCompactionCheckpointEntry): string {
  return `[Compaction Checkpoint] coveredThroughTurn=${entry.coveredThroughTurn} runtime=${entry.runtimeId} visibility=${entry.visibility} summary=${entry.summaryText ?? ''}`;
}

export async function startLedgerMcpServer(
  options: StartLedgerMcpServerOptions
): Promise<LocalHttpMcpServer> {
  const { sessionId, sessionStore } = options;
  const serverName = options.serverName ?? 'sidera_ledger';
  return startLocalHttpMcpServer({
    name: serverName,
    version: '0.2.0',
    tools: [
      {
        name: 'ledger_read',
        description: 'Read authoritative conversation ledger turns and compaction checkpoints.',
        inputSchema: {
          type: 'object',
          properties: {
            fromTurn: { type: 'number' },
            toTurn: { type: 'number' },
            limit: { type: 'number' }
          }
        }
      },
      {
        name: 'ledger_search',
        description: 'Search the conversation ledger for matching turns and snippets.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'number' }
          },
          required: ['query']
        }
      },
      {
        name: 'ledger_read_blob',
        description: 'Read a sliced archived tool-output blob from the conversation ledger.',
        inputSchema: {
          type: 'object',
          properties: {
            blobId: { type: 'string' },
            offsetChars: { type: 'number' },
            maxChars: { type: 'number' }
          },
          required: ['blobId']
        }
      }
    ],
    async callTool(name, args) {
      if (name === 'ledger_read') {
        const fromTurn = numberArg(args.fromTurn);
        const toTurn = numberArg(args.toTurn);
        const limit = clamp(numberArg(args.limit) ?? 10, 1, 30);
        const entries = await sessionStore.readLedgerEntries(sessionId);
        const inRange = (entry: LedgerEntry): boolean => {
          const turnNumber = getLedgerEntryTurnNumber(entry);
          if (fromTurn !== undefined && turnNumber < fromTurn) return false;
          if (toTurn !== undefined && turnNumber > toTurn) return false;
          return true;
        };
        const turns = entries
          .filter(
            (entry): entry is LedgerTurnCompletedEntry =>
              entry.kind === 'turn_completed' && inRange(entry)
          )
          .sort((a, b) => a.turnNumber - b.turnNumber)
          .slice(0, limit);
        const checkpoints = entries
          .filter(
            (entry): entry is LedgerCompactionCheckpointEntry =>
              entry.kind === 'compaction_checkpoint' && inRange(entry)
          )
          .sort((a, b) => a.coveredThroughTurn - b.coveredThroughTurn || a.seq - b.seq);
        const sections: string[] = [];
        sections.push(
          turns.length > 0 ? turns.map(formatTurnEntry).join('\n\n') : 'Turns: (none)'
        );
        if (checkpoints.length > 0) {
          sections.push(checkpoints.map(formatCheckpoint).join('\n'));
        }
        return { text: sections.join('\n\n') };
      }

      if (name === 'ledger_search') {
        if (typeof args.query !== 'string' || args.query.trim().length === 0) {
          return { text: 'ledger_search requires a non-empty string "query"', isError: true };
        }
        const limit = clamp(numberArg(args.limit) ?? 10, 1, 50);
        const hits = (await sessionStore.searchLedger(sessionId, args.query)).slice(0, limit);
        if (hits.length === 0) {
          return { text: `No ledger matches for ${JSON.stringify(args.query)}` };
        }
        return {
          text: hits
            .map(
              (hit) =>
                `[Turn ${hit.turnNumber ?? '?'}] seq=${hit.entry.seq} kind=${hit.entry.kind} snippet=${hit.snippet}`
            )
            .join('\n')
        };
      }

      if (name === 'ledger_read_blob') {
        if (typeof args.blobId !== 'string' || args.blobId.trim().length === 0) {
          return { text: 'ledger_read_blob requires a non-empty string "blobId"', isError: true };
        }
        const offsetChars = Math.max(0, numberArg(args.offsetChars) ?? 0);
        const maxChars = clamp(numberArg(args.maxChars) ?? 8000, 1, 32_000);
        const content = await sessionStore.readBlob(sessionId, args.blobId);
        if (content === null) {
          return { text: `Blob not found: ${args.blobId}`, isError: true };
        }
        const slice = content.slice(offsetChars, offsetChars + maxChars);
        return {
          text: `blobId=${args.blobId}\ntotalLength=${content.length}\noffsetChars=${offsetChars}\nmaxChars=${maxChars}\n---\n${slice}`
        };
      }

      return { text: `Unknown ledger tool: ${name}`, isError: true };
    }
  });
}
