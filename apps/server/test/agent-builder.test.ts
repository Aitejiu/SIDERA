import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import {
  WORKBENCH_CONTRACT_VERSION,
  type ExecutionEvent,
  type ExecutionEventPage,
  type ExecutionRecoveryReceipt,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type ExecutionState,
  type NativeSessionRef,
  type RuntimeExecutionGateway,
  type RuntimeExecutionRequest,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import {
  buildAgentBuilderSystemPrompt,
  encodeBuilderInput,
  escapeJsonStringControlCharacters,
  parseBuilderDraft,
  stripBuilderDraft
} from '../src/builder-protocol.js';
import { createWorkbenchModules } from '../src/composition.js';

const RUNTIME_ID = '11111111-1111-4111-8111-111111111111';
const UNREGISTERED_RUNTIME_ID = '99999999-9999-4999-8999-999999999999';
const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];

function temporaryDirectory(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-agent-builder-'));
  temporaryDirectories.push(dir);
  return dir;
}

class ScriptedBuilderGateway implements RuntimeExecutionGateway {
  readonly requests: RuntimeExecutionRequest[] = [];
  readonly interrupts: Array<{ readonly executionId: string; readonly operationId: string }> = [];
  readonly snapshots = new Map<string, ExecutionSnapshot>();
  readonly eventMap = new Map<string, ExecutionEvent[]>();
  nextExecutionId = '22222222-2222-4222-8222-222222222222';
  nextNativeSessionRef: NativeSessionRef = { runtimeId: RUNTIME_ID, sessionId: 'ses_builder_1' };

  setExecutionState(
    executionId: string,
    state: ExecutionState,
    events: ExecutionEvent[] = [],
    reasonCode?: string
  ): void {
    this.eventMap.set(executionId, events);
    this.snapshots.set(executionId, {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId: RUNTIME_ID,
      state,
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      nativeSessionRef: this.nextNativeSessionRef,
      lastEventSequence: events.length,
      ...(reasonCode === undefined ? {} : { reasonCode })
    });
  }

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    if (this.onStartGate !== undefined) {
      await this.onStartGate(request);
    }
    this.requests.push(request);
    const executionId = this.nextExecutionId;
    if (!this.snapshots.has(executionId)) {
      this.setExecutionState(executionId, 'running', []);
    }
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: request.nativeSessionRef ?? this.nextNativeSessionRef
    };
  }
  onStartGate?: (request: RuntimeExecutionRequest) => Promise<void>;

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status: 'unknown'
    };
  }

  async observe(executionId: Uuid): Promise<ExecutionSnapshot> {
    return (
      this.snapshots.get(executionId) ?? {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId,
        runtimeId: RUNTIME_ID,
        state: 'unknown',
        requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
        lastEventSequence: 0
      }
    );
  }

  async events(executionId: Uuid, afterSequence: number, limit = 50): Promise<ExecutionEventPage> {
    const all = this.eventMap.get(executionId) ?? [];
    const filtered = all.filter((event) => event.sequence > afterSequence);
    const slice = filtered.slice(0, limit);
    const last = slice.at(-1)?.sequence ?? afterSequence;
    return {
      events: slice,
      nextSequence: last,
      hasMore: slice.length < filtered.length
    };
  }

  async interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    this.interrupts.push({ executionId, operationId });
    const existing = this.snapshots.get(executionId);
    if (existing !== undefined) {
      this.snapshots.set(executionId, { ...existing, state: 'interrupted', reasonCode: 'interrupted' });
    }
    return { operationId, status: 'accepted' };
  }

  async replyApproval(): Promise<void> {
    return;
  }

  async reconcile(executionId: Uuid): Promise<ExecutionSnapshot> {
    return this.observe(executionId);
  }

  async recoverExecution(): Promise<ExecutionRecoveryReceipt> {
    throw new Error('not needed');
  }

  async moveSession(ref: NativeSessionRef): Promise<NativeSessionRef> {
    return ref;
  }

  async summarizeUsage(): Promise<never> {
    throw new Error('not needed');
  }

  async summarizeKindUsage(): Promise<never> {
    throw new Error('not needed');
  }
}

async function createBuilderTestApp(gateway: ScriptedBuilderGateway, dataDir = temporaryDirectory()) {
  const shimDir = temporaryDirectory();
  const fakeCodex = path.join(shimDir, 'codex');
  const fakeOpenCode = path.join(shimDir, 'opencode');
  writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(fakeOpenCode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const workbench = await createWorkbenchApp({
    dataDir,
    runtimeExecutionGateway: gateway,
    runtimeProbeVersion: async (_exec, kind) => (kind === 'codex' ? 'v0.174.0' : 'v2.3.2'),
    catalogSecretStore: {
      putNew: async () => undefined,
      replaceOwned: async () => undefined,
      read: async () => 'synthetic-secret',
      deleteOwned: async () => undefined
    }
  });
  openApps.push(workbench);
  const codexInstalled = await workbench.modules.runtime.installations.register({
    executablePath: fakeCodex,
    kind: 'codex'
  });
  const opencodeInstalled = await workbench.modules.runtime.installations.register({
    executablePath: fakeOpenCode,
    kind: 'opencode'
  });
  return {
    workbench,
    dataDir,
    runtimeId: codexInstalled.runtimeId,
    opencodeRuntimeId: opencodeInstalled.runtimeId
  };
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
      origin: 'http://127.0.0.1:4519',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) await app.close();
  }
  while (temporaryDirectories.length > 0) {
    const dir = temporaryDirectories.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('builder-protocol pure helpers', () => {
  it('parses valid drafts, fixes multiline string control characters, recovers unclosed tail tags, and strips partial/complete tags', () => {
    const multilineRaw =
      '为你整理了一个代码审查助手草案。\n\n<agent_draft>\n{\n  "name": "PR 审查官",\n  "description": "严格审核架构与测试",\n  "instructions": "## 职责\n- 第一行\n- 第二行",\n  "skillIds": ["s-1", "s-1"]\n}\n</agent_draft>';

    expect(escapeJsonStringControlCharacters('{"a":"line1\nline2"}')).toBe('{"a":"line1\\nline2"}');
    expect(stripBuilderDraft(multilineRaw, true)).toBe('为你整理了一个代码审查助手草案。');
    expect(parseBuilderDraft(multilineRaw)).toEqual({
      parseFailed: false,
      draft: {
        name: 'PR 审查官',
        description: '严格审核架构与测试',
        instructions: '## 职责\n- 第一行\n- 第二行',
        skillIds: ['s-1']
      }
    });

    const unclosedAtTail =
      '这是草案说明\n<agent_draft>\n{"name":"尾部未闭合","description":"可用","instructions":"规则"}';
    expect(parseBuilderDraft(unclosedAtTail)).toEqual({
      parseFailed: false,
      draft: {
        name: '尾部未闭合',
        description: '可用',
        instructions: '规则'
      }
    });

    expect(stripBuilderDraft('正在思考中<agent_dr', false)).toBe('正在思考中');
    expect(parseBuilderDraft('说明文字\n<agent_draft>{broken json}</agent_draft>')).toEqual({
      parseFailed: true
    });

    const prompt = buildAgentBuilderSystemPrompt([
      { id: 'skill-1', name: 'Release Audit', description: 'Check release gates' }
    ]);
    expect(prompt).toContain('skill-1');
    expect(prompt).toContain('Release Audit');
    expect(prompt).toContain('严禁探索、读取、修改任何本地代码仓库或用户项目文件');

    const encodedCleared = encodeBuilderInput(
      '请清空技能并重写',
      { name: '', description: '', instructions: '', skillIds: [] },
      {
        availableSkills: [{ id: 'skill-1', name: 'Release Audit', description: 'Check release gates' }],
        targetRuntime: {
          kind: 'codex',
          displayName: 'Codex',
          modelId: 'gpt-6.2-sol',
          supportsSkills: true
        }
      }
    );
    expect(encodedCleared).toContain('[Current Form State]');
    const jsonBlock = JSON.parse(
      encodedCleared.replace(/^\[Current Form State\]\n/, '').split('\n\n[User Message]\n')[0]!
    );
    expect(jsonBlock).toEqual({
      user_request: '请清空技能并重写',
      current_draft: {
        name: '',
        description: '',
        instructions: '',
        skill_ids: []
      },
      selected_runtime: {
        kind: 'codex',
        displayName: 'Codex',
        modelId: 'gpt-6.2-sol',
        supportsSkills: true
      },
      available_skills: [{ id: 'skill-1', name: 'Release Audit', description: 'Check release gates' }]
    });
  });
});

describe('RUX-5 isolated /api/agent-builder/turns API', () => {
  it('runs turns in isolated empty dataDir/agent-builder/<sessionId> without touching chats/roles tables, filters skills, and cleans up on app.close()', async () => {
    const gateway = new ScriptedBuilderGateway();
    const { workbench, dataDir, runtimeId } = await createBuilderTestApp(gateway);
    gateway.nextNativeSessionRef = { runtimeId, sessionId: 'ses_builder_1' };

    // Seed 1 active shared skill, 1 archived shared skill, 1 role-owned skill, and 1 MCP resource
    const sharedSkill = await workbench.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'Release Checklist',
      description: 'Verify build artifacts',
      ownership: { kind: 'shared' }
    });
    const archivedShared = await workbench.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'Legacy Archived Skill',
      description: 'Archived',
      ownership: { kind: 'shared' }
    });
    await workbench.modules.catalog.service.archiveResource(
      archivedShared.resourceId,
      archivedShared.revision
    );
    const otherRole = await workbench.modules.catalog.service.createRole({ name: 'Private Role' });
    const rolePrivateSkill = await workbench.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'Private Skill',
      ownership: { kind: 'role', roleId: otherRole.roleId }
    });

    const rolesBefore = (await injectJson(workbench, 'GET', '/api/roles')).json().data.length as number;
    const chatsBefore = (await injectJson(workbench, 'GET', '/api/chats')).json().data.length as number;

    const sessionId = randomUUID();
    const operationId = randomUUID();
    const startRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId,
      operationId,
      runtimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      thinking: { effort: 'high' },
      authSource: 'native_current',
      userRequest: '帮我做一个版本发布审核专家',
      currentDraft: { name: '发布助手' }
    });
    expect(startRes.statusCode).toBe(202);
    expect(startRes.json().data).toEqual({
      executionId: '22222222-2222-4222-8222-222222222222',
      sessionId,
      state: 'preparing'
    });

    // Verify workspace isolation: strictly empty directory under dataDir/agent-builder/<sessionId>
    expect(gateway.requests).toHaveLength(1);
    const execReq = gateway.requests[0]!;
    const expectedWorkspace = path.join(path.resolve(dataDir), 'agent-builder', sessionId);
    expect(execReq.workspaceDirectory).toBe(expectedWorkspace);
    expect(existsSync(expectedWorkspace)).toBe(true);
    expect(lstatSync(expectedWorkspace).isSymbolicLink()).toBe(false);
    expect(readdirSync(expectedWorkspace)).toEqual([]);
    expect(execReq.settings.skills).toEqual([]);
    expect(execReq.settings.mcp).toEqual([]);
    expect(execReq.settings.permissionProfile).toBe('builder_readonly');
    expect(execReq.settings.instructions[0]).toContain(sharedSkill.resourceId);
    expect(execReq.settings.instructions[0]).not.toContain(archivedShared.resourceId);
    expect(execReq.settings.instructions[0]).not.toContain(rolePrivateSkill.resourceId);
    expect(execReq.input.text).toContain('[Current Form State]');
    expect(execReq.input.text).toContain('版本发布审核专家');

    // Idempotent replay with same operationId + sessionId returns 202 without starting second run
    const replayRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId,
      operationId,
      runtimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current',
      userRequest: '帮我做一个版本发布审核专家'
    });
    expect(replayRes.statusCode).toBe(202);
    expect(gateway.requests).toHaveLength(1);

    // Concurrent turn on same sessionId returns 409 builder_turn_busy while active
    const busyRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId,
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current',
      userRequest: '再改一版'
    });
    expect(busyRes.statusCode).toBe(409);
    expect(busyRes.json().error).toBe('builder_turn_busy');

    // Mid-stream GET returns stripped replyText and NO draft yet
    gateway.setExecutionState('22222222-2222-4222-8222-222222222222', 'running', [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: '22222222-2222-4222-8222-222222222222',
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-12-04T00:00:01.000Z',
        data: { delta: '已为你设计完成。\n\n<agent_draft>\n{"name":"发布审核专家",' }
      }
    ]);
    const streamingGet = await injectJson(
      workbench,
      'GET',
      '/api/agent-builder/turns/22222222-2222-4222-8222-222222222222'
    );
    expect(streamingGet.statusCode).toBe(200);
    expect(streamingGet.json().data.replyText).toBe('已为你设计完成。');
    expect('draft' in streamingGet.json().data).toBe(true);
    expect(streamingGet.json().data.draft).toBeNull();

    // Terminal succeeded parses draft and filters out archived/private/hallucinated skillIds
    gateway.setExecutionState('22222222-2222-4222-8222-222222222222', 'succeeded', [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: '22222222-2222-4222-8222-222222222222',
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-12-04T00:00:01.000Z',
        data: {
          delta:
            '已为你生成发布审核专家。\n\n<agent_draft>\n' +
            JSON.stringify({
              name: '发布审核专家',
              description: '把关版本发布质量门禁',
              instructions: '## 检查项\n1. 构建产物\n2. 回归测试',
              skillIds: [
                sharedSkill.resourceId,
                archivedShared.resourceId,
                rolePrivateSkill.resourceId,
                randomUUID()
              ]
            }) +
            '\n</agent_draft>'
        }
      }
    ]);
    const doneGet = await injectJson(
      workbench,
      'GET',
      '/api/agent-builder/turns/22222222-2222-4222-8222-222222222222'
    );
    expect(doneGet.statusCode).toBe(200);
    expect(doneGet.json().data).toMatchObject({
      executionId: '22222222-2222-4222-8222-222222222222',
      sessionId,
      state: 'succeeded',
      replyText: '已为你生成发布审核专家。',
      draftParseFailed: false,
      nativeSessionRef: { runtimeId, sessionId: 'ses_builder_1' },
      draft: {
        name: '发布审核专家',
        description: '把关版本发布质量门禁',
        instructions: '## 检查项\n1. 构建产物\n2. 回归测试',
        skillIds: [sharedSkill.resourceId]
      }
    });

    // Zero rows leaked into roles or chats tables
    expect((await injectJson(workbench, 'GET', '/api/roles')).json().data.length).toBe(rolesBefore);
    expect((await injectJson(workbench, 'GET', '/api/chats')).json().data.length).toBe(chatsBefore);

    // Unknown executionId or normal executionId cannot be queried through agent-builder route
    const foreignGet = await injectJson(
      workbench,
      'GET',
      `/api/agent-builder/turns/${randomUUID()}`
    );
    expect(foreignGet.statusCode).toBe(404);
    expect(foreignGet.json().error).toBe('builder_turn_not_found');

    // app.close() cleans dataDir/agent-builder directories
    await workbench.close();
    openApps.pop();
    expect(existsSync(path.join(path.resolve(dataDir), 'agent-builder'))).toBe(false);
  });

  it('supports stream_gap reconciliation, corrupt draft reporting, interrupt, symlink blocking, and credential validation', async () => {
    const gateway = new ScriptedBuilderGateway();
    const { workbench, dataDir, runtimeId } = await createBuilderTestApp(gateway);
    gateway.nextNativeSessionRef = { runtimeId, sessionId: 'ses_builder_1' };

    // Symlink in agent-builder directory must be rejected
    const targetOutside = temporaryDirectory();
    writeFileSync(path.join(targetOutside, 'secret.txt'), 'nope');
    const badSession = randomUUID();
    mkdirSync(path.join(dataDir, 'agent-builder'), { recursive: true });
    symlinkSync(targetOutside, path.join(dataDir, 'agent-builder', badSession));
    const symlinkRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: badSession,
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current',
      userRequest: '设计一个助手'
    });
    expect(symlinkRes.statusCode).toBe(400);
    rmSync(path.join(dataDir, 'agent-builder', badSession), { force: true });

    // Invalid credential / usage mismatch rejected
    const mcpCred = await workbench.modules.catalog.service.createCredential({
      alias: 'MCP Token',
      source: 'macos_keychain',
      secret: 'synthetic-mcp-secret',
      usage: 'mcp'
    });
    const wrongCredRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: randomUUID(),
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'workbench_credential',
      credentialId: mcpCred.credentialId,
      userRequest: '设计一个助手'
    });
    expect(wrongCredRes.statusCode).toBe(403);
    expect(wrongCredRes.json().error).toBe('credential_usage_mismatch');

    // Unregistered runtime rejected
    const badRuntimeRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: randomUUID(),
      operationId: randomUUID(),
      runtimeId: UNREGISTERED_RUNTIME_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current',
      userRequest: '设计一个助手'
    });
    expect(badRuntimeRes.statusCode).toBeGreaterThanOrEqual(400);

    // stream_gap finalText + corrupt <agent_draft> -> draftParseFailed: true while keeping visible text
    const gapSession = randomUUID();
    gateway.nextExecutionId = '33333333-3333-4333-8333-333333333333';
    const gapStart = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: gapSession,
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current',
      userRequest: '设计一个安全审查员'
    });
    expect(gapStart.statusCode).toBe(202);
    gateway.setExecutionState('33333333-3333-4333-8333-333333333333', 'succeeded', [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: '33333333-3333-4333-8333-333333333333',
        sequence: 1,
        kind: 'status',
        occurredAt: '2026-12-04T00:00:02.000Z',
        data: {
          gap: 'stream_gap',
          finalText: '先看自然语言说明。\n<agent_draft>{broken json</agent_draft>'
        }
      }
    ]);
    const gapGet = await injectJson(
      workbench,
      'GET',
      '/api/agent-builder/turns/33333333-3333-4333-8333-333333333333'
    );
    expect(gapGet.statusCode).toBe(200);
    expect(gapGet.json().data).toMatchObject({
      state: 'succeeded',
      replyText: '先看自然语言说明。',
      draft: null,
      draftParseFailed: true
    });
    expect('draft' in gapGet.json().data).toBe(true);

    // Interrupt active turn cleanly
    const intSession = randomUUID();
    gateway.nextExecutionId = '44444444-4444-4444-8444-444444444444';
    await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: intSession,
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current',
      userRequest: '中断测试'
    });
    const interruptOp = randomUUID();
    const intRes = await injectJson(
      workbench,
      'POST',
      '/api/agent-builder/turns/44444444-4444-4444-8444-444444444444/interrupt',
      { operationId: interruptOp }
    );
    expect(intRes.statusCode).toBe(200);
    expect(gateway.interrupts).toContainEqual({
      executionId: '44444444-4444-4444-8444-444444444444',
      operationId: interruptOp
    });
  });

  it('RUX5-R1-01/02/05/07: enforces builderReadOnly 409, true concurrent admission locks, targetRuntime supportsSkills filtering, and draft length validation', async () => {
    const gateway = new ScriptedBuilderGateway();
    const { workbench, runtimeId, opencodeRuntimeId } = await createBuilderTestApp(gateway);
    gateway.nextNativeSessionRef = { runtimeId, sessionId: 'ses_builder_ro' };

    const sharedSkill = await workbench.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'Audit Skill',
      description: 'Checks audits',
      ownership: { kind: 'shared' }
    });

    // RUX5-R1-01: opencode carrier does not support builder_readonly -> 409 builder_readonly_unsupported before start
    const unsupportedCarrierRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: randomUUID(),
      operationId: randomUUID(),
      runtimeId: opencodeRuntimeId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      authSource: 'native_current',
      userRequest: '设计一个助手'
    });
    expect(unsupportedCarrierRes.statusCode).toBe(409);
    expect(unsupportedCarrierRes.json().error).toBe('builder_readonly_unsupported');
    expect(gateway.requests).toHaveLength(0);

    // RUX5-R1-07: draft limit validation
    for (const invalidDraft of [
      { name: 'a'.repeat(201) },
      { description: 'b'.repeat(4001) },
      { instructions: 'c'.repeat(100_001) },
      { skillIds: Array.from({ length: 101 }, () => 'id') },
      { skillIds: ['   '] },
      { skillIds: ['x'.repeat(129)] }
    ]) {
      const badDraftRes = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
        sessionId: randomUUID(),
        operationId: randomUUID(),
        runtimeId,
        model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
        authSource: 'native_current',
        userRequest: '校验草稿上限',
        currentDraft: invalidDraft
      });
      expect(badDraftRes.statusCode).toBe(400);
      expect(badDraftRes.json().error).toBe('invalid_request');
    }

    // RUX5-R1-02 Case A: true overlapping concurrent POSTs on same sessionId + distinct operationId
    let releaseStartA!: () => void;
    let enterStartA!: () => void;
    const enteredA = new Promise<void>((resolve) => {
      enterStartA = resolve;
    });
    const gateA = new Promise<void>((resolve) => {
      releaseStartA = resolve;
    });
    gateway.onStartGate = async () => {
      enterStartA();
      await gateA;
    };
    const concurrentSessionA = randomUUID();
    gateway.nextExecutionId = '55555555-5555-4555-8555-555555555555';

    const reqA1Promise = injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: concurrentSessionA,
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
      authSource: 'native_current',
      userRequest: '首轮并发 A1'
    });
    await enteredA;
    const reqA2Promise = injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: concurrentSessionA,
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
      authSource: 'native_current',
      userRequest: '首轮并发 A2'
    });
    releaseStartA();
    const [resA1, resA2] = await Promise.all([reqA1Promise, reqA2Promise]);
    expect(resA1.statusCode).toBe(202);
    expect(resA2.statusCode).toBe(409);
    expect(resA2.json().error).toBe('builder_turn_busy');
    expect(gateway.requests).toHaveLength(1);

    // RUX5-R1-02 Case B: true overlapping concurrent POSTs on same sessionId + identical operationId -> coalesce to identical 202
    let releaseStartB!: () => void;
    let enterStartB!: () => void;
    const enteredB = new Promise<void>((resolve) => {
      enterStartB = resolve;
    });
    const gateB = new Promise<void>((resolve) => {
      releaseStartB = resolve;
    });
    gateway.onStartGate = async () => {
      enterStartB();
      await gateB;
    };
    const concurrentSessionB = randomUUID();
    const sharedOpB = randomUUID();
    gateway.nextExecutionId = '66666666-6666-4666-8666-666666666666';

    const reqB1Promise = injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: concurrentSessionB,
      operationId: sharedOpB,
      runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
      authSource: 'native_current',
      userRequest: '幂等重叠 B1'
    });
    await enteredB;
    const reqB2Promise = injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: concurrentSessionB,
      operationId: sharedOpB,
      runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
      authSource: 'native_current',
      userRequest: '幂等重叠 B2'
    });
    releaseStartB();
    const [resB1, resB2] = await Promise.all([reqB1Promise, reqB2Promise]);
    expect(resB1.statusCode).toBe(202);
    expect(resB2.statusCode).toBe(202);
    expect(resB1.json().data.executionId).toBe('66666666-6666-4666-8666-666666666666');
    expect(resB2.json().data.executionId).toBe('66666666-6666-4666-8666-666666666666');
    expect(gateway.requests).toHaveLength(2);
    gateway.onStartGate = undefined;

    // RUX5-R1-05: targetRuntime.supportsSkills === false omits availableSkills and strips skillIds to []
    const noSkillSession = randomUUID();
    gateway.nextExecutionId = '77777777-7777-4777-8777-777777777777';
    const noSkillStart = await injectJson(workbench, 'POST', '/api/agent-builder/turns', {
      sessionId: noSkillSession,
      operationId: randomUUID(),
      runtimeId,
      model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
      authSource: 'native_current',
      userRequest: '创建 Antigravity 助手',
      targetRuntime: {
        kind: 'antigravity',
        displayName: 'Antigravity',
        modelId: 'gemini-4-neon',
        supportsSkills: false
      }
    });
    expect(noSkillStart.statusCode).toBe(202);
    const req3 = gateway.requests[2]!;
    expect(req3.settings.instructions[0]).not.toContain(sharedSkill.resourceId);
    expect(req3.input.text).toContain('"supportsSkills": false');
    expect(req3.input.text).toContain('"available_skills": []');

    gateway.setExecutionState('77777777-7777-4777-8777-777777777777', 'succeeded', [
      {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        executionId: '77777777-7777-4777-8777-777777777777',
        sequence: 1,
        kind: 'reply.delta',
        occurredAt: '2026-12-04T00:00:03.000Z',
        data: {
          delta:
            '已完成草案。\n<agent_draft>' +
            JSON.stringify({
              name: 'AGY 助手',
              description: '测试',
              instructions: '直接回复',
              skillIds: [sharedSkill.resourceId]
            }) +
            '</agent_draft>'
        }
      }
    ]);
    const noSkillGet = await injectJson(
      workbench,
      'GET',
      '/api/agent-builder/turns/77777777-7777-4777-8777-777777777777'
    );
    expect(noSkillGet.statusCode).toBe(200);
    expect(noSkillGet.json().data.draft.skillIds).toEqual([]);

    // /api/runtimes/:runtimeId/executions validates settings.permissionProfile strictly
    const badProfileExec = await injectJson(
      workbench,
      'POST',
      `/api/runtimes/${runtimeId}/executions`,
      {
        operationId: randomUUID(),
        workspaceDirectory: temporaryDirectory(),
        input: { text: 'test' },
        settings: {
          roleRevision: 1,
          permissionProfile: 'escalated',
          instructions: [],
          skills: [],
          mcp: []
        }
      }
    );
    expect(badProfileExec.statusCode).toBe(400);
    expect(badProfileExec.json().error).toBe('invalid_request');
  });
});
