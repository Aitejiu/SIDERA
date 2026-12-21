import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  OrchestrationValidationError,
  type ChannelDefinition,
  type ChannelMessage,
  type MailMessage,
  type OrchestrationEvent,
  type OrchestrationRunState,
  type OrchestrationStorePort,
  type ReadEventsOptions
} from '../contracts/index.js';

export interface FsOrchestrationStoreOptions {
  readonly dataDir: string;
}

export interface FsOrchestrationStore extends OrchestrationStorePort {
  readonly dataDir: string;
  readonly runsDir: string;
  runDirectory(runId: string): string;
}

function safeSegment(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    value.includes('/') ||
    value.includes('\\') ||
    value === '.' ||
    value === '..'
  ) {
    throw new OrchestrationValidationError(
      `${label} must be a safe non-empty path segment: ${JSON.stringify(value)}`
    );
  }
  return value;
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
      // Ignore best-effort temp cleanup.
    }
    throw err;
  }
}

function readTextIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function parseJsonLines<T>(text: string, label: string): T[] {
  const values: T[] = [];
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      values.push(JSON.parse(line) as T);
    } catch (err) {
      throw new OrchestrationValidationError(`Corrupt JSONL in ${label}`, { cause: err });
    }
  }
  return values;
}

export function createFsOrchestrationStore(
  options: FsOrchestrationStoreOptions | string
): FsOrchestrationStore {
  const dataDir = path.resolve(typeof options === 'string' ? options : options.dataDir);
  if (!dataDir || dataDir.includes('\0')) {
    throw new OrchestrationValidationError('Store dataDir must be a non-empty path');
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const runsDir = path.join(dataDir, 'runs');

  const runDirectory = (runId: string): string => {
    const safeRunId = safeSegment(runId, 'runId');
    return path.join(runsDir, safeRunId);
  };

  const ensureRunLayout = (runDir: string): void => {
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(runDir, 'mailboxes'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(runDir, 'channels'), { recursive: true, mode: 0o700 });
    const eventsPath = path.join(runDir, 'events.jsonl');
    if (!fs.existsSync(eventsPath)) {
      atomicWrite0600(eventsPath, '');
    } else {
      fs.chmodSync(eventsPath, 0o600);
    }
    const receiptsPath = path.join(runDir, 'receipts.json');
    if (!fs.existsSync(receiptsPath)) {
      atomicWrite0600(receiptsPath, '{}\n');
    } else {
      fs.chmodSync(receiptsPath, 0o600);
    }
  };

  const readReceipts = (runDir: string): Record<string, unknown> => {
    const text = readTextIfExists(path.join(runDir, 'receipts.json'));
    if (text === null || text.trim().length === 0) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to validation error below.
    }
    throw new OrchestrationValidationError('receipts.json is corrupt');
  };

  return {
    dataDir,
    runsDir,

    runDirectory,

    async saveRunState(runId: string, state: OrchestrationRunState): Promise<void> {
      const runDir = runDirectory(runId);
      ensureRunLayout(runDir);
      atomicWrite0600(path.join(runDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
    },

    async loadRunState(runId: string): Promise<OrchestrationRunState | null> {
      const runDir = runDirectory(runId);
      const text = readTextIfExists(path.join(runDir, 'state.json'));
      if (text === null) return null;
      try {
        return JSON.parse(text) as OrchestrationRunState;
      } catch (err) {
        throw new OrchestrationValidationError(`state.json is corrupt for run ${runId}`, {
          cause: err
        });
      }
    },

    async listRuns(): Promise<readonly OrchestrationRunState[]> {
      if (!fs.existsSync(runsDir)) return [];
      const states: OrchestrationRunState[] = [];
      for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const stateText = readTextIfExists(path.join(runsDir, entry.name, 'state.json'));
        if (stateText === null) continue;
        try {
          states.push(JSON.parse(stateText) as OrchestrationRunState);
        } catch {
          // Ignore corrupt orphan directories when listing runs.
        }
      }
      states.sort((a, b) => a.runId.localeCompare(b.runId));
      return states;
    },

    async deleteRun(runId: string): Promise<void> {
      const runDir = runDirectory(runId);
      fs.rmSync(runDir, { recursive: true, force: true });
    },

    async appendEvent(runId: string, event: OrchestrationEvent): Promise<void> {
      const runDir = runDirectory(runId);
      ensureRunLayout(runDir);
      const eventsPath = path.join(runDir, 'events.jsonl');
      fs.appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      });
      fs.chmodSync(eventsPath, 0o600);
    },

    async readEvents(
      runId: string,
      readOptions?: ReadEventsOptions
    ): Promise<readonly OrchestrationEvent[]> {
      const runDir = runDirectory(runId);
      const text = readTextIfExists(path.join(runDir, 'events.jsonl'));
      if (text === null) return [];
      const events = parseJsonLines<OrchestrationEvent>(text, 'events.jsonl');
      const afterSeq = readOptions?.afterSeq;
      return events
        .filter((event) => afterSeq === undefined || event.seq > afterSeq)
        .sort((a, b) => a.seq - b.seq);
    },

    async readReceipt(runId: string, commandId: string): Promise<unknown | null> {
      const runDir = runDirectory(runId);
      const receipts = readReceipts(runDir);
      return Object.hasOwn(receipts, commandId) ? receipts[commandId] : null;
    },

    async saveReceipt(runId: string, commandId: string, receipt: unknown): Promise<void> {
      const runDir = runDirectory(runId);
      ensureRunLayout(runDir);
      const receipts = readReceipts(runDir);
      receipts[commandId] = receipt;
      atomicWrite0600(path.join(runDir, 'receipts.json'), `${JSON.stringify(receipts, null, 2)}\n`);
    },

    async saveMailbox(
      runId: string,
      seatId: string,
      messages: readonly MailMessage[]
    ): Promise<void> {
      const runDir = runDirectory(runId);
      ensureRunLayout(runDir);
      const safeSeatId = safeSegment(seatId, 'seatId');
      atomicWrite0600(
        path.join(runDir, 'mailboxes', `${safeSeatId}.json`),
        `${JSON.stringify(messages, null, 2)}\n`
      );
    },

    async loadMailbox(runId: string, seatId: string): Promise<readonly MailMessage[]> {
      const runDir = runDirectory(runId);
      const safeSeatId = safeSegment(seatId, 'seatId');
      const text = readTextIfExists(path.join(runDir, 'mailboxes', `${safeSeatId}.json`));
      if (text === null || text.trim().length === 0) return [];
      try {
        const parsed: unknown = JSON.parse(text);
        if (!Array.isArray(parsed)) {
          throw new OrchestrationValidationError(`Mailbox is corrupt for seat ${seatId}`);
        }
        return parsed as MailMessage[];
      } catch (err) {
        if (err instanceof OrchestrationValidationError) throw err;
        throw new OrchestrationValidationError(`Mailbox is corrupt for seat ${seatId}`, {
          cause: err
        });
      }
    },

    async listMailboxSeatIds(runId: string): Promise<readonly string[]> {
      const runDir = runDirectory(runId);
      const mailboxesDir = path.join(runDir, 'mailboxes');
      if (!fs.existsSync(mailboxesDir)) return [];
      return fs
        .readdirSync(mailboxesDir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length))
        .sort();
    },

    async saveChannel(
      runId: string,
      channelId: string,
      _definition: ChannelDefinition | null,
      messages: readonly ChannelMessage[]
    ): Promise<void> {
      const runDir = runDirectory(runId);
      ensureRunLayout(runDir);
      const safeChannelId = safeSegment(channelId, 'channelId');
      const content = messages.map((message) => JSON.stringify(message)).join('\n');
      atomicWrite0600(
        path.join(runDir, 'channels', `${safeChannelId}.jsonl`),
        content.length > 0 ? `${content}\n` : ''
      );
    },

    async loadChannel(runId: string, channelId: string): Promise<readonly ChannelMessage[]> {
      const runDir = runDirectory(runId);
      const safeChannelId = safeSegment(channelId, 'channelId');
      const text = readTextIfExists(path.join(runDir, 'channels', `${safeChannelId}.jsonl`));
      if (text === null) return [];
      return parseJsonLines<ChannelMessage>(text, `channel ${channelId}`);
    }
  };
}
