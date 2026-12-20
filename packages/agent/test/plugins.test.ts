import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentValidationError,
  createAgentWorkspace,
  createAskUserPlugin,
  createAttachmentsPlugin,
  createBasicMemoryPlugin,
  createCompactionPlugin,
  createFakeRuntime,
  type AgentPlugin,
  type AskUserRequest,
  type RuntimePort,
  type RuntimeStaticCapabilities
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeCapabilities(images: boolean): RuntimeStaticCapabilities {
  return {
    steer: true,
    images,
    manualCompaction: true,
    stopTask: false,
    fileChanges: true,
    nativeSessionFile: true,
    historyInjection: false,
    mcpTransports: ['stdio', 'http'],
    supportsMcpCredentials: true,
    supportsSystemPromptReplace: true,
    supportsAppendSystemPrompt: true,
    supportsNativeReadOnly: false,
    supportsSandboxReadOnlyFallback: true
  };
}

async function mcpCall(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  });
  const json = (await response.json()) as Record<string, any>;
  return {
    status: response.status,
    text: json?.result?.content?.[0]?.text ?? '',
    isError: json?.result?.isError === true
  };
}

function parseHttpServerConfig(server: {
  readonly transport: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}): { readonly url: string; readonly token: string } {
  expect(server.transport).toBe('http');
  expect(server.url).toBeTruthy();
  const auth = server.headers?.Authorization;
  expect(auth).toMatch(/^Bearer [0-9a-f]+$/);
  return { url: server.url!, token: auth!.slice('Bearer '.length) };
}

async function fetchFails(url: string): Promise<boolean> {
  try {
    await fetch(url, { method: 'POST', body: '{}' });
    return false;
  } catch {
    return true;
  }
}

describe('L2-B dsh-style plugins and active plugin disposal', () => {
  it('compactionPlugin auto-compacts at >= threshold when queue is empty and skips when queued or below threshold', async () => {
    const dataDir = makeTempDir('sdr-l2b-compact-');
    const cwd = makeTempDir('sdr-l2b-compact-cwd-');
    const fake = createFakeRuntime({
      turns: [
        {
          matchText: 'low usage',
          replyText: 'low reply',
          contextUsage: { tokens: 50, contextWindow: 100 }
        },
        {
          matchText: 'high usage',
          replyText: 'high reply',
          contextUsage: { tokens: 80, contextWindow: 100 }
        },
        {
          matchText: 'busy usage',
          replyText: 'busy reply',
          barrierId: 'gate-compact',
          contextUsage: { tokens: 80, contextWindow: 100 }
        },
        {
          matchText: 'queued follow',
          replyText: 'queued reply',
          contextUsage: { tokens: 10, contextWindow: 100 }
        }
      ]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [createCompactionPlugin()]
    });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });

    await session.send('low usage');
    expect(
      (await session.readLedger()).filter((entry) => entry.kind === 'compaction_checkpoint')
    ).toHaveLength(0);

    await session.send('high usage');
    let checkpoints = (await session.readLedger()).filter(
      (entry) => entry.kind === 'compaction_checkpoint'
    );
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      kind: 'compaction_checkpoint',
      coveredThroughTurn: 2,
      visibility: 'plaintext'
    });

    const busyPromise = session.send('busy usage');
    await fake.waitForBarrier('gate-compact');
    await session.enqueue('queued follow');
    fake.releaseBarrier('gate-compact');
    await busyPromise;
    checkpoints = (await session.readLedger()).filter(
      (entry) => entry.kind === 'compaction_checkpoint'
    );
    expect(checkpoints).toHaveLength(1);
    expect(session.state.turnCount).toBe(4);

    await session.dispose();
    await workspace.dispose();
  });

  it('askUserPlugin starts a real authenticated HTTP MCP server, answers handler callbacks, and closes ports on switch/dispose', async () => {
    const dataDir = makeTempDir('sdr-l2b-ask-');
    const cwd = makeTempDir('sdr-l2b-ask-cwd-');
    const requests: Array<{ readonly requestId: string; readonly sessionId: string }> = [];
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'first', replyText: 'first reply' },
        { matchText: 'second', replyText: 'second reply' }
      ]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [
        createAskUserPlugin({
          serverName: 'sidera_ask_user',
          timeoutMs: 5_000,
          handler: (request) => {
            requests.push({ requestId: request.requestId, sessionId: request.sessionId });
            return { answers: { q1: 'Option A' } };
          }
        })
      ]
    });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await session.send('first');
    const claudeOpen = fake.getLastOpenedSession('claude')!;
    expect(claudeOpen.options.instructions?.appendSystemPrompt).toContain('ask_user');
    const askConfig = claudeOpen.options.mcp?.servers.find(
      (server) => server.name === 'sidera_ask_user'
    );
    expect(askConfig).toBeDefined();
    const oldServer = parseHttpServerConfig(askConfig!);

    const call = await mcpCall(oldServer.url, oldServer.token, 'ask_user', {
      questions: [{ id: 'q1', question: 'Choose?', options: ['Option A', 'Option B'] }]
    });
    expect(call.status).toBe(200);
    expect(call.isError).toBe(false);
    expect(call.text).toContain('Option A');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.sessionId).toBe(session.id);

    await session.switchRuntime('codex');
    expect(await fetchFails(oldServer.url)).toBe(true);

    await session.send('second');
    const codexOpen = fake.getLastOpenedSession('codex')!;
    const newAskConfig = codexOpen.options.mcp?.servers.find(
      (server) => server.name === 'sidera_ask_user'
    );
    const newServer = parseHttpServerConfig(newAskConfig!);
    expect(newServer.url).not.toBe(oldServer.url);
    expect((await mcpCall(newServer.url, newServer.token, 'ask_user', {
      questions: [{ id: 'q1', question: 'Again?' }]
    })).status).toBe(200);

    await session.dispose();
    await workspace.dispose();
    expect(await fetchFails(newServer.url)).toBe(true);
  });

  it('isolates shared askUserPlugin and basicMemoryPlugin MCP servers across concurrent sessions', async () => {
    const dataDir = makeTempDir('sdr-l2b-shared-');
    const cwd = makeTempDir('sdr-l2b-shared-cwd-');
    const memoryFilePath = path.join(dataDir, 'memory.json');
    const requests: AskUserRequest[] = [];
    const fake = createFakeRuntime({
      turns: [
        { matchText: 's1 hello', replyText: 's1 reply' },
        { matchText: 's2 hello', replyText: 's2 reply' }
      ]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [
        createAskUserPlugin({
          serverName: 'sidera_ask_user',
          timeoutMs: 5_000,
          handler: (request) => {
            requests.push(request);
            return { answers: { q1: `answer-${request.sessionId}` } };
          }
        }),
        createBasicMemoryPlugin({ memoryFilePath, serverName: 'sidera_memory' })
      ]
    });
    const s1 = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const s2 = await workspace.openSession({ cwd, runtimeId: 'codex' });
    await s1.send('s1 hello');
    await s2.send('s2 hello');
    const open1 = fake.getLastOpenedSession('claude')!;
    const open2 = fake.getLastOpenedSession('codex')!;
    const ask1Config = open1.options.mcp?.servers.find((server) => server.name === 'sidera_ask_user');
    const ask2Config = open2.options.mcp?.servers.find((server) => server.name === 'sidera_ask_user');
    const mem1Config = open1.options.mcp?.servers.find((server) => server.name === 'sidera_memory');
    const mem2Config = open2.options.mcp?.servers.find((server) => server.name === 'sidera_memory');
    const ask1 = parseHttpServerConfig(ask1Config!);
    const ask2 = parseHttpServerConfig(ask2Config!);
    const mem1 = parseHttpServerConfig(mem1Config!);
    const mem2 = parseHttpServerConfig(mem2Config!);
    expect(ask1.url).not.toBe(ask2.url);
    expect(mem1.url).not.toBe(mem2.url);

    const [askCall1, askCall2] = await Promise.all([
      mcpCall(ask1.url, ask1.token, 'ask_user', {
        questions: [{ id: 'q1', question: 'Question for s1?' }]
      }),
      mcpCall(ask2.url, ask2.token, 'ask_user', {
        questions: [{ id: 'q1', question: 'Question for s2?' }]
      })
    ]);
    expect(askCall1.status).toBe(200);
    expect(askCall2.status).toBe(200);
    expect(askCall1.text).toContain(`answer-${s1.id}`);
    expect(askCall2.text).toContain(`answer-${s2.id}`);
    expect(requests.map((request) => request.sessionId).sort()).toEqual([s1.id, s2.id].sort());

    const save = await mcpCall(mem1.url, mem1.token, 'memory_save', {
      topic: 'shared',
      fact: 'SHARED-CANARY-7'
    });
    expect(save.isError).toBe(false);
    const [search1, search2] = await Promise.all([
      mcpCall(mem1.url, mem1.token, 'memory_search', { query: 'SHARED-CANARY' }),
      mcpCall(mem2.url, mem2.token, 'memory_search', { query: 'SHARED-CANARY' })
    ]);
    expect(search1.text).toContain('SHARED-CANARY-7');
    expect(search2.text).toContain('SHARED-CANARY-7');

    await s2.dispose();
    expect(await fetchFails(ask2.url)).toBe(true);
    expect(await fetchFails(mem2.url)).toBe(true);
    const s1AskAfter = await mcpCall(ask1.url, ask1.token, 'ask_user', {
      questions: [{ id: 'q1', question: 'Still alive?' }]
    });
    expect(s1AskAfter.status).toBe(200);
    expect(s1AskAfter.text).toContain(`answer-${s1.id}`);
    const s1MemAfter = await mcpCall(mem1.url, mem1.token, 'memory_search', {
      query: 'SHARED-CANARY'
    });
    expect(s1MemAfter.text).toContain('SHARED-CANARY-7');

    await s1.dispose();
    expect(await fetchFails(ask1.url)).toBe(true);
    expect(await fetchFails(mem1.url)).toBe(true);
    await workspace.dispose();
  });

  it('attachmentsPlugin attaches images natively or falls back to text, snapshots project files with SHA-256, and rejects symlink escapes', async () => {
    const dataDir = makeTempDir('sdr-l2b-attach-');
    const cwd = makeTempDir('sdr-l2b-attach-cwd-');
    const outsideDir = makeTempDir('sdr-l2b-attach-out-');
    const notesPath = path.join(cwd, 'notes.txt');
    writeFile(notesPath, 'line1\nline2\nline3\nline4\n');
    const imagePath = path.join(cwd, 'image.png');
    writeFile(
      imagePath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    );
    const outsideFile = path.join(outsideDir, 'secret.txt');
    writeFile(outsideFile, 'outside secret');
    fs.symlinkSync(outsideFile, path.join(cwd, 'escape.txt'));

    const observed: Array<{
      readonly images: readonly { readonly path: string; readonly mediaType?: string }[];
      readonly outgoingText: string;
    }> = [];
    const observer: AgentPlugin = {
      id: 'observer',
      onBeforePrompt(ctx) {
        observed.push({ images: ctx.images, outgoingText: ctx.outgoingText });
      }
    };
    const fake = createFakeRuntime({
      capabilities: {
        claude: makeCapabilities(true),
        codex: makeCapabilities(false)
      },
      turns: [
        { matchText: 'look', replyText: 'seen' },
        { matchText: 'look', replyText: 'seen fallback' },
        { matchText: 'read file', replyText: 'read' },
        { matchText: 'escape', replyText: 'never' }
      ]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [createAttachmentsPlugin(), observer]
    });

    const claude = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await claude.send('look', { attachments: [{ path: 'image.png', kind: 'image' }] });
    expect(observed.at(-1)?.outgoingText).toBe('look');
    expect(observed.at(-1)?.images).toEqual([
      { path: path.resolve(fs.realpathSync(cwd), 'image.png'), mediaType: 'image/png' }
    ]);

    const codex = await workspace.openSession({ cwd, runtimeId: 'codex' });
    await codex.send('look', { attachments: [{ path: 'image.png', kind: 'image' }] });
    expect(observed.at(-1)?.images).toEqual([]);
    expect(observed.at(-1)?.outgoingText).toContain('[attached-image path=');
    expect(observed.at(-1)?.outgoingText).toContain(
      'target runtime does not support native vision input'
    );

    await claude.send('read file', {
      attachments: [{ path: 'notes.txt', kind: 'text', lines: '2-3' }]
    });
    const slice = 'line2\nline3';
    const sha = createHash('sha256').update(slice, 'utf8').digest('hex');
    expect(observed.at(-1)?.outgoingText).toContain(
      `[project-ref path="notes.txt" lines="2-3" sha256="${sha}" snapshot="submit-time"]\n${slice}\n[/project-ref]`
    );
    const claudeTurns = (await claude.readLedger()).filter(
      (entry) => entry.kind === 'turn_completed'
    );
    expect(claudeTurns.at(-1)?.userText).toBe('read file');

    const countBeforeEscape = claudeTurns.length;
    await expect(
      claude.send('escape', { attachments: [{ path: 'escape.txt', kind: 'text' }] })
    ).rejects.toThrow(AgentValidationError);
    expect(
      (await claude.readLedger()).filter((entry) => entry.kind === 'turn_completed')
    ).toHaveLength(countBeforeEscape);

    await claude.dispose();
    await codex.dispose();
    await workspace.dispose();

    const inlineObserved: string[] = [];
    const fake2 = createFakeRuntime({
      capabilities: { claude: makeCapabilities(true) },
      turns: [{ matchText: 'inline', replyText: 'inline ok' }]
    });
    const inlineWorkspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-l2b-attach-inline-'),
      runtime: fake2,
      handoff: false,
      plugins: [
        createAttachmentsPlugin({ parseInlineRefs: true }),
        {
          id: 'inline-observer',
          onBeforePrompt(ctx) {
            inlineObserved.push(ctx.outgoingText);
          }
        }
      ]
    });
    const inlineSession = await inlineWorkspace.openSession({ cwd, runtimeId: 'claude' });
    await inlineSession.send('inline @notes.txt#L2-L3');
    expect(inlineObserved.at(-1)).toContain(
      `[project-ref path="notes.txt" lines="2-3" sha256="${sha}" snapshot="submit-time"]\n${slice}\n[/project-ref]`
    );
    expect(
      (await inlineSession.readLedger())
        .filter((entry) => entry.kind === 'turn_completed')
        .at(-1)?.userText
    ).toBe('inline @notes.txt#L2-L3');
    await inlineSession.dispose();
    await inlineWorkspace.dispose();
  });

  it('attachmentsPlugin honors live session images=false when static capability images is undefined', async () => {
    const dataDir = makeTempDir('sdr-l2b-attach-live-');
    const cwd = makeTempDir('sdr-l2b-attach-live-cwd-');
    const imagePath = path.join(cwd, 'photo.png');
    writeFile(
      imagePath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    );
    const staticWithoutImages = { ...makeCapabilities(true), images: undefined };
    const base = createFakeRuntime({
      capabilities: { antigravity: staticWithoutImages },
      turns: [{ matchText: 'inspect', replyText: 'inspected' }]
    });
    const liveFalseRuntime: RuntimePort = {
      ...base,
      async openSession(options) {
        const session = await base.openSession(options);
        return {
          ...session,
          capabilities: {
            durableQueue: session.capabilities?.durableQueue ?? true,
            attribution: session.capabilities?.attribution ?? 'attributed',
            images: false,
            ...(session.capabilities?.nativeMemory !== undefined
              ? { nativeMemory: session.capabilities.nativeMemory }
              : {})
          }
        };
      }
    };
    const observed: Array<{
      readonly images: readonly { readonly path: string; readonly mediaType?: string }[];
      readonly outgoingText: string;
    }> = [];
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: liveFalseRuntime,
      handoff: false,
      plugins: [
        createAttachmentsPlugin(),
        {
          id: 'live-image-observer',
          onBeforePrompt(ctx) {
            observed.push({ images: ctx.images, outgoingText: ctx.outgoingText });
          }
        }
      ]
    });
    const session = await workspace.openSession({ cwd, runtimeId: 'antigravity' });
    const turn = await session.send('inspect', {
      attachments: [{ path: 'photo.png', kind: 'image' }]
    });
    expect(turn.outcome).toBe('completed');
    expect(observed.at(-1)?.images).toEqual([]);
    expect(observed.at(-1)?.outgoingText).toContain('[attached-image path=');
    expect(observed.at(-1)?.outgoingText).toContain('mediaType="image/png"');
    expect(observed.at(-1)?.outgoingText).toContain(
      'target runtime does not support native vision input'
    );
    await session.dispose();
    await workspace.dispose();
  });

  it('basicMemoryPlugin disables native auto-memory, persists 0600 memory file, and recalls facts across sessions', async () => {
    const dataDir = makeTempDir('sdr-l2b-memory-');
    const cwd = makeTempDir('sdr-l2b-memory-cwd-');
    const memoryFilePath = path.join(dataDir, 'memory.json');
    const fake = createFakeRuntime({ turns: [{ matchText: 'hello', replyText: 'hi' }] });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [createBasicMemoryPlugin({ memoryFilePath, serverName: 'sidera_memory' })]
    });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await session.send('hello');
    const claudeOpen = fake.getLastOpenedSession('claude')!;
    expect(claudeOpen.options.instructions?.nativeAutoMemory).toBe('off');
    expect(claudeOpen.options.instructions?.appendSystemPrompt).toContain('memory_search');
    const memoryConfig = claudeOpen.options.mcp?.servers.find(
      (server) => server.name === 'sidera_memory'
    );
    const server = parseHttpServerConfig(memoryConfig!);
    const save = await mcpCall(server.url, server.token, 'memory_save', {
      topic: 'project',
      fact: 'CANARY-MEMORY-42'
    });
    expect(save.isError).toBe(false);
    expect(save.text).toContain('Saved memory');
    expect(fs.statSync(memoryFilePath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(memoryFilePath, 'utf8')).toContain('CANARY-MEMORY-42');
    const search = await mcpCall(server.url, server.token, 'memory_search', {
      query: 'CANARY'
    });
    expect(search.text).toContain('CANARY-MEMORY-42');

    await session.dispose();
    await workspace.dispose();
    expect(await fetchFails(server.url)).toBe(true);

    const fake2 = createFakeRuntime({ turns: [{ matchText: 'hi', replyText: 'ok' }] });
    const workspace2 = createAgentWorkspace({
      dataDir: makeTempDir('sdr-l2b-memory2-'),
      runtime: fake2,
      handoff: false,
      plugins: [createBasicMemoryPlugin({ memoryFilePath, serverName: 'sidera_memory' })]
    });
    const session2 = await workspace2.openSession({ cwd, runtimeId: 'claude' });
    await session2.send('hi');
    const open2 = fake2.getLastOpenedSession('claude')!;
    const memoryConfig2 = open2.options.mcp?.servers.find(
      (entry) => entry.name === 'sidera_memory'
    );
    const server2 = parseHttpServerConfig(memoryConfig2!);
    const search2 = await mcpCall(server2.url, server2.token, 'memory_search', {
      query: 'CANARY'
    });
    expect(search2.text).toContain('CANARY-MEMORY-42');
    await session2.dispose();
    await workspace2.dispose();
  });

  it('disposes active plugins on switchRuntime, session dispose, and failed openSession after onBeforeMount', async () => {
    let mounted = 0;
    let disposed = 0;
    const plugin: AgentPlugin = {
      id: 'lifecycle-probe',
      onBeforeMount() {
        mounted += 1;
      },
      onDispose() {
        disposed += 1;
      }
    };
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'one', replyText: 'r1' },
        { matchText: 'two', replyText: 'r2' }
      ]
    });
    const workspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-l2b-life-'),
      runtime: fake,
      handoff: false,
      plugins: [plugin]
    });
    const session = await workspace.openSession({
      cwd: makeTempDir('sdr-l2b-life-cwd-'),
      runtimeId: 'claude'
    });
    await session.send('one');
    expect(mounted).toBe(1);
    expect(disposed).toBe(0);
    await session.switchRuntime('codex');
    expect(disposed).toBe(1);
    await session.send('two');
    expect(mounted).toBe(2);
    await session.dispose();
    expect(disposed).toBe(2);
    await workspace.dispose();

    let failedMounted = 0;
    let failedDisposed = 0;
    const failingPlugin: AgentPlugin = {
      id: 'failing-open-probe',
      onBeforeMount() {
        failedMounted += 1;
      },
      onDispose() {
        failedDisposed += 1;
      }
    };
    const baseFake = createFakeRuntime();
    const failingRuntime: RuntimePort = {
      ...baseFake,
      async openSession() {
        throw new Error('simulated open failure');
      }
    };
    const failingWorkspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-l2b-fail-'),
      runtime: failingRuntime,
      handoff: false,
      plugins: [failingPlugin]
    });
    const failingSession = await failingWorkspace.openSession({
      cwd: makeTempDir('sdr-l2b-fail-cwd-'),
      runtimeId: 'claude'
    });
    await expect(failingSession.send('boom')).rejects.toThrow('simulated open failure');
    expect(failedMounted).toBe(1);
    expect(failedDisposed).toBe(1);
    await failingSession.dispose();
    await failingWorkspace.dispose();
  });
});
