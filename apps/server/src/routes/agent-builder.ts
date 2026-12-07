import { lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';

import type { FastifyInstance } from 'fastify';

import { CatalogModuleError, type CatalogModule } from '@workbench/catalog';
import {
  RuntimeModuleError,
  type ExecutionEvent,
  type ExecutionSnapshot,
  type ExecutionState,
  type ModelSelection,
  type NativeSessionRef,
  type RuntimeAuthSource,
  type RuntimeModule,
  type ThinkingSelection
} from '@workbench/runtime';

import {
  buildAgentBuilderSystemPrompt,
  encodeBuilderInput,
  filterBuilderDraftSkills,
  parseBuilderDraft,
  stripBuilderDraft,
  type AgentBuilderAvailableSkill,
  type AgentBuilderDraftPayload,
  type AgentBuilderTargetRuntime
} from '../builder-protocol.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_USER_REQUEST_CHARS = 16_000;
const MAX_DRAFT_NAME_CHARS = 200;
const MAX_DRAFT_DESCRIPTION_CHARS = 4_000;
const MAX_DRAFT_INSTRUCTIONS_CHARS = 100_000;
const MAX_DRAFT_SKILL_IDS = 100;
const MAX_DRAFT_SKILL_ID_CHARS = 128;
const MAX_TARGET_RUNTIME_LABEL_CHARS = 128;
const MAX_TARGET_RUNTIME_MODEL_CHARS = 256;
const MAX_COMPLETED_BUILDER_SESSIONS = 64;
const EVENT_PAGE_LIMIT = 200;

interface BuilderTurnRecord {
  readonly executionId: string;
  readonly sessionId: string;
  readonly operationId: string;
  readonly runtimeId: string;
  readonly validSkillIds: ReadonlySet<string>;
  readonly initialReceipt: BuilderStartReceiptData;
  readonly initialNativeSessionRef?: NativeSessionRef;
}

interface BuilderSessionRecord {
  readonly sessionId: string;
  readonly workspaceDir: string;
  activeExecutionId?: string;
  readonly executionIds: string[];
  lastNativeSessionRef?: NativeSessionRef;
}

export interface RegisterAgentBuilderRoutesOptions {
  readonly dataDir: string;
}

interface BuilderStartReceiptData {
  readonly executionId: string;
  readonly sessionId: string;
  readonly state: ExecutionState;
}

type InFlightStartOutcome =
  | { readonly kind: 'accepted'; readonly data: BuilderStartReceiptData }
  | { readonly kind: 'busy' };

interface InFlightStartEntry {
  readonly sessionId: string;
  readonly promise: Promise<InFlightStartOutcome>;
}

function isTerminalExecutionState(state: ExecutionState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'interrupted';
}

function invalidRequest(message: string, reasonCode = 'invalid_request'): RuntimeModuleError {
  return new RuntimeModuleError('runtime_unavailable', message, reasonCode);
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw invalidRequest('Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw invalidRequest(`${label} contains unknown field '${key}'.`);
    }
  }
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
    throw invalidRequest(`'${field}' must be a valid UUID.`);
  }
  return value.trim();
}

function optionalUuid(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requireUuid(value, field);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidRequest(`'${field}' must be a non-empty string.`);
  }
  return value;
}

const START_ALLOWED_KEYS = new Set([
  'sessionId',
  'operationId',
  'runtimeId',
  'model',
  'thinking',
  'authSource',
  'credentialId',
  'userRequest',
  'currentDraft',
  'targetRuntime',
  'nativeSessionRef'
]);

const MODEL_ALLOWED_KEYS = new Set(['providerId', 'modelId', 'variant']);
const THINKING_ALLOWED_KEYS = new Set(['effort', 'variant']);
const DRAFT_ALLOWED_KEYS = new Set(['name', 'description', 'instructions', 'skillIds']);
const TARGET_RUNTIME_ALLOWED_KEYS = new Set(['kind', 'displayName', 'modelId', 'supportsSkills']);
const SESSION_REF_ALLOWED_KEYS = new Set(['runtimeId', 'sessionId']);

function parseModel(value: unknown): ModelSelection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidRequest("'model' must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  assertAllowedKeys(obj, MODEL_ALLOWED_KEYS, "'model'");
  const providerId = requireNonEmptyString(obj.providerId, 'model.providerId').trim();
  const modelId = requireNonEmptyString(obj.modelId, 'model.modelId').trim();
  let variant: string | undefined;
  if (obj.variant !== undefined) {
    variant = requireNonEmptyString(obj.variant, 'model.variant').trim();
  }
  return {
    providerId,
    modelId,
    ...(variant === undefined ? {} : { variant })
  };
}

function parseThinking(value: unknown): ThinkingSelection | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidRequest("'thinking' must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  assertAllowedKeys(obj, THINKING_ALLOWED_KEYS, "'thinking'");
  const effort =
    obj.effort === undefined ? undefined : requireNonEmptyString(obj.effort, 'thinking.effort').trim();
  const variant =
    obj.variant === undefined
      ? undefined
      : requireNonEmptyString(obj.variant, 'thinking.variant').trim();
  if (effort === undefined && variant === undefined) {
    return undefined;
  }
  return {
    ...(effort === undefined ? {} : { effort }),
    ...(variant === undefined ? {} : { variant })
  };
}

function parseAuthSource(value: unknown): RuntimeAuthSource {
  if (value === 'native_current' || value === 'workbench_credential') {
    return value;
  }
  throw invalidRequest("'authSource' must be 'native_current' or 'workbench_credential'.");
}

function parseCurrentDraft(value: unknown): AgentBuilderDraftPayload | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidRequest("'currentDraft' must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  assertAllowedKeys(obj, DRAFT_ALLOWED_KEYS, "'currentDraft'");
  if (obj.name !== undefined) {
    if (typeof obj.name !== 'string') {
      throw invalidRequest("'currentDraft.name' must be a string.");
    }
    if (obj.name.length > MAX_DRAFT_NAME_CHARS) {
      throw invalidRequest(`'currentDraft.name' must not exceed ${MAX_DRAFT_NAME_CHARS} characters.`);
    }
  }
  if (obj.description !== undefined) {
    if (typeof obj.description !== 'string') {
      throw invalidRequest("'currentDraft.description' must be a string.");
    }
    if (obj.description.length > MAX_DRAFT_DESCRIPTION_CHARS) {
      throw invalidRequest(
        `'currentDraft.description' must not exceed ${MAX_DRAFT_DESCRIPTION_CHARS} characters.`
      );
    }
  }
  if (obj.instructions !== undefined) {
    if (typeof obj.instructions !== 'string') {
      throw invalidRequest("'currentDraft.instructions' must be a string.");
    }
    if (obj.instructions.length > MAX_DRAFT_INSTRUCTIONS_CHARS) {
      throw invalidRequest(
        `'currentDraft.instructions' must not exceed ${MAX_DRAFT_INSTRUCTIONS_CHARS} characters.`
      );
    }
  }
  let skillIds: string[] | undefined;
  if (obj.skillIds !== undefined) {
    if (!Array.isArray(obj.skillIds)) {
      throw invalidRequest("'currentDraft.skillIds' must be an array of strings.");
    }
    if (obj.skillIds.length > MAX_DRAFT_SKILL_IDS) {
      throw invalidRequest(`'currentDraft.skillIds' must not exceed ${MAX_DRAFT_SKILL_IDS} entries.`);
    }
    skillIds = [];
    for (const entry of obj.skillIds) {
      if (typeof entry !== 'string') {
        throw invalidRequest("'currentDraft.skillIds' items must be non-empty strings.");
      }
      if (entry.length > MAX_DRAFT_SKILL_ID_CHARS) {
        throw invalidRequest(
          `'currentDraft.skillIds' items must not exceed ${MAX_DRAFT_SKILL_ID_CHARS} characters.`
        );
      }
      const trimmed = entry.trim();
      if (trimmed === '') {
        throw invalidRequest("'currentDraft.skillIds' items must be non-empty strings.");
      }
      skillIds.push(trimmed);
    }
  }
  return {
    ...(obj.name === undefined ? {} : { name: obj.name }),
    ...(obj.description === undefined ? {} : { description: obj.description }),
    ...(obj.instructions === undefined ? {} : { instructions: obj.instructions }),
    ...(skillIds === undefined ? {} : { skillIds })
  };
}

function parseTargetRuntime(value: unknown): AgentBuilderTargetRuntime | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidRequest("'targetRuntime' must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  assertAllowedKeys(obj, TARGET_RUNTIME_ALLOWED_KEYS, "'targetRuntime'");
  const kind = requireNonEmptyString(obj.kind, 'targetRuntime.kind').trim();
  if (kind.length > MAX_TARGET_RUNTIME_LABEL_CHARS) {
    throw invalidRequest(
      `'targetRuntime.kind' must not exceed ${MAX_TARGET_RUNTIME_LABEL_CHARS} characters.`
    );
  }
  const displayName = requireNonEmptyString(obj.displayName, 'targetRuntime.displayName').trim();
  if (displayName.length > MAX_TARGET_RUNTIME_LABEL_CHARS) {
    throw invalidRequest(
      `'targetRuntime.displayName' must not exceed ${MAX_TARGET_RUNTIME_LABEL_CHARS} characters.`
    );
  }
  let modelId: string | undefined;
  if (obj.modelId !== undefined) {
    modelId = requireNonEmptyString(obj.modelId, 'targetRuntime.modelId').trim();
    if (modelId.length > MAX_TARGET_RUNTIME_MODEL_CHARS) {
      throw invalidRequest(
        `'targetRuntime.modelId' must not exceed ${MAX_TARGET_RUNTIME_MODEL_CHARS} characters.`
      );
    }
  }
  if (typeof obj.supportsSkills !== 'boolean') {
    throw invalidRequest("'targetRuntime.supportsSkills' must be a boolean.");
  }
  return {
    kind,
    displayName,
    ...(modelId === undefined ? {} : { modelId }),
    supportsSkills: obj.supportsSkills
  };
}

function parseNativeSessionRef(value: unknown, expectedRuntimeId: string): NativeSessionRef | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidRequest("'nativeSessionRef' must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  assertAllowedKeys(obj, SESSION_REF_ALLOWED_KEYS, "'nativeSessionRef'");
  const refRuntimeId = requireUuid(obj.runtimeId, 'nativeSessionRef.runtimeId');
  if (refRuntimeId !== expectedRuntimeId) {
    throw invalidRequest("'nativeSessionRef.runtimeId' must match 'runtimeId'.", 'session_route_mismatch');
  }
  const refSessionId = requireNonEmptyString(obj.sessionId, 'nativeSessionRef.sessionId').trim();
  return { runtimeId: refRuntimeId, sessionId: refSessionId };
}

async function ensureSafeNonSymlinkDirectory(dirPath: string): Promise<void> {
  let existing: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existing = await lstat(dirPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
  }
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Isolated builder workspace path '${dirPath}' is unsafe.`,
        'workspace_unavailable'
      );
    }
    return;
  }
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const created = await lstat(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Isolated builder workspace path '${dirPath}' is unsafe.`,
      'workspace_unavailable'
    );
  }
}

async function prepareIsolatedBuilderWorkspace(
  dataDir: string,
  sessionId: string,
  requireEmpty: boolean
): Promise<string> {
  const builderRoot = path.join(path.resolve(dataDir), 'agent-builder');
  await ensureSafeNonSymlinkDirectory(builderRoot);
  const workspaceDir = path.join(builderRoot, sessionId);
  await ensureSafeNonSymlinkDirectory(workspaceDir);
  if (requireEmpty) {
    const entries = await readdir(workspaceDir);
    if (entries.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Agent builder workspace must remain empty and isolated.',
        'workspace_unavailable'
      );
    }
  }
  return workspaceDir;
}

async function readAllExecutionEvents(
  runtime: RuntimeModule,
  executionId: string
): Promise<readonly ExecutionEvent[]> {
  const all: ExecutionEvent[] = [];
  let afterSequence = 0;
  for (;;) {
    const page = await runtime.executions.events(executionId, afterSequence, EVENT_PAGE_LIMIT);
    for (const event of page.events) {
      all.push(event);
    }
    if (!page.hasMore || page.nextSequence <= afterSequence) {
      break;
    }
    afterSequence = page.nextSequence;
  }
  return all;
}

function projectRawReplyFromEvents(
  events: readonly ExecutionEvent[],
  state: ExecutionState
): { readonly rawReply: string; readonly errorMessage?: string } {
  const replySegments: string[] = [];
  const replyById = new Map<string, string>();
  let finalGapStatus: Record<string, unknown> | undefined;
  let settledText = '';
  let errorMessage: string | undefined;

  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.kind === 'reply.delta') {
      const delta = typeof data.delta === 'string' ? data.delta : '';
      if (delta === '') continue;
      const msgId = typeof data.assistantMessageId === 'string' ? data.assistantMessageId : '';
      const key = msgId !== '' ? msgId : '__reply__';
      if (!replyById.has(key)) {
        replySegments.push(key);
        replyById.set(key, delta);
      } else {
        replyById.set(key, `${replyById.get(key) ?? ''}${delta}`);
      }
      continue;
    }
    if (
      event.kind === 'status' &&
      (data.gap === 'stream_gap' || typeof data.finalText === 'string')
    ) {
      finalGapStatus = data;
      continue;
    }
    if (event.kind === 'terminal') {
      if (typeof data.text === 'string' && data.text !== '') {
        settledText = data.text;
      }
      if (typeof data.message === 'string' && data.message.trim() !== '') {
        errorMessage = data.message.trim();
      }
    }
  }

  if (
    finalGapStatus !== undefined &&
    finalGapStatus.gap === 'stream_gap' &&
    typeof finalGapStatus.finalText === 'string' &&
    finalGapStatus.finalText !== ''
  ) {
    const finalText = finalGapStatus.finalText;
    const finalMsgId =
      typeof finalGapStatus.assistantMessageId === 'string'
        ? finalGapStatus.assistantMessageId
        : '';
    if (finalMsgId !== '') {
      if (!replyById.has(finalMsgId)) {
        if (replySegments.length === 1 && replySegments[0] === '__reply__') {
          replyById.set('__reply__', finalText);
        } else {
          replySegments.push(finalMsgId);
          replyById.set(finalMsgId, finalText);
        }
      } else {
        replyById.set(finalMsgId, finalText);
      }
    } else if (replySegments.length > 1) {
      replyById.set(replySegments[replySegments.length - 1]!, finalText);
    } else {
      const key = replySegments[0] ?? '__reply_gap__';
      if (replySegments.length === 0) replySegments.push(key);
      replyById.set(key, finalText);
    }
  }

  let rawReply = replySegments.map((key) => replyById.get(key) ?? '').join('');
  if (rawReply === '' && state === 'succeeded' && settledText !== '') {
    rawReply = settledText;
  }

  return {
    rawReply,
    ...(errorMessage === undefined ? {} : { errorMessage })
  };
}

function fallbackErrorMessage(snapshot: ExecutionSnapshot): string | undefined {
  if (snapshot.state === 'failed') {
    return snapshot.reasonCode
      ? `AI 生成失败（${snapshot.reasonCode}）`
      : 'AI 生成失败';
  }
  if (snapshot.state === 'unknown') {
    return snapshot.reasonCode
      ? `AI 生成状态未知（${snapshot.reasonCode}）`
      : 'AI 生成状态未知';
  }
  return undefined;
}

export function registerAgentBuilderRoutes(
  app: FastifyInstance,
  runtime: RuntimeModule,
  catalog: CatalogModule,
  options: RegisterAgentBuilderRoutesOptions
): void {
  const sessions = new Map<string, BuilderSessionRecord>();
  const completedSessionOrder: string[] = [];
  const turnsByExecutionId = new Map<string, BuilderTurnRecord>();
  const turnsByOperationId = new Map<string, BuilderTurnRecord>();
  const startingBySessionId = new Map<string, string>();
  const inFlightByOperationId = new Map<string, InFlightStartEntry>();

  function touchCompletedSession(sessionId: string): void {
    const existingIdx = completedSessionOrder.indexOf(sessionId);
    if (existingIdx !== -1) {
      completedSessionOrder.splice(existingIdx, 1);
    }
    completedSessionOrder.push(sessionId);

    while (completedSessionOrder.length > MAX_COMPLETED_BUILDER_SESSIONS) {
      const oldestId = completedSessionOrder[0]!;
      const oldest = sessions.get(oldestId);
      if (oldest?.activeExecutionId !== undefined) {
        completedSessionOrder.shift();
        continue;
      }
      completedSessionOrder.shift();
      if (oldest !== undefined) {
        for (const execId of oldest.executionIds) {
          const turn = turnsByExecutionId.get(execId);
          if (turn !== undefined) {
            turnsByOperationId.delete(turn.operationId);
            turnsByExecutionId.delete(execId);
          }
        }
        sessions.delete(oldestId);
      }
    }
  }

  app.post('/api/agent-builder/turns', async (request, reply) => {
    const body = bodyObject(request.body);
    assertAllowedKeys(body, START_ALLOWED_KEYS, 'Request');

    const sessionId = requireUuid(body.sessionId, 'sessionId');
    const operationId = requireUuid(body.operationId, 'operationId');
    const runtimeId = requireUuid(body.runtimeId, 'runtimeId');
    const model = parseModel(body.model);
    const thinking = parseThinking(body.thinking);
    const authSource = parseAuthSource(body.authSource);
    const credentialId = optionalUuid(body.credentialId, 'credentialId');
    const userRequest = requireNonEmptyString(body.userRequest, 'userRequest');
    if (userRequest.length > MAX_USER_REQUEST_CHARS) {
      throw invalidRequest(
        `'userRequest' must not exceed ${MAX_USER_REQUEST_CHARS} characters.`
      );
    }
    const currentDraft = parseCurrentDraft(body.currentDraft);
    const targetRuntime = parseTargetRuntime(body.targetRuntime);
    const nativeSessionRef = parseNativeSessionRef(body.nativeSessionRef, runtimeId);

    if (authSource === 'workbench_credential') {
      if (credentialId === undefined) {
        throw invalidRequest("'credentialId' is required when authSource is 'workbench_credential'.");
      }
    } else if (credentialId !== undefined) {
      throw invalidRequest("'credentialId' must not be set when authSource is 'native_current'.");
    }

    // Check completed operations by operationId before reserving concurrency locks
    const existingByOp = turnsByOperationId.get(operationId);
    if (existingByOp !== undefined) {
      if (existingByOp.sessionId !== sessionId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Operation id is already bound to another builder session.',
          'operation_conflict'
        );
      }
      reply.code(202);
      return {
        data: existingByOp.initialReceipt
      };
    }

    // Coalesce overlapping in-flight requests carrying the exact same operationId BEFORE first await
    const inFlightOp = inFlightByOperationId.get(operationId);
    if (inFlightOp !== undefined) {
      if (inFlightOp.sessionId !== sessionId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Operation id is already bound to another builder session.',
          'operation_conflict'
        );
      }
      const outcome = await inFlightOp.promise;
      if (outcome.kind === 'busy') {
        reply.code(409);
        return {
          error: 'builder_turn_busy',
          message: '上一条 AI 构建请求仍在生成中，请等待完成或先停止生成。'
        };
      }
      reply.code(202);
      return { data: outcome.data };
    }

    // Synchronously reserve session admission lock BEFORE first await to block overlapping starts
    const startingOpId = startingBySessionId.get(sessionId);
    if (startingOpId !== undefined) {
      reply.code(409);
      return {
        error: 'builder_turn_busy',
        message: '上一条 AI 构建请求仍在生成中，请等待完成或先停止生成。'
      };
    }

    startingBySessionId.set(sessionId, operationId);
    const startTaskPromise = (async (): Promise<InFlightStartOutcome> => {
      if (authSource === 'workbench_credential' && credentialId !== undefined) {
        const credential = await catalog.service.getCredential(credentialId);
        if (credential.status !== 'active') {
          throw new CatalogModuleError(
            'credential_source_unavailable',
            `Credential '${credentialId}' is not active.`
          );
        }
        if (credential.usage !== 'model-provider') {
          throw new CatalogModuleError(
            'credential_usage_mismatch',
            `Credential '${credentialId}' cannot be used for model provider calls.`
          );
        }
      }

      // Verify runtime installation exists and explicitly supports read-only/plan builder execution
      const installation = await runtime.installations.describe(runtimeId);
      if (installation.capabilities.execution?.constraints?.builderReadOnly !== true) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${installation.kind}' does not support read-only builder execution.`,
          'builder_readonly_unsupported'
        );
      }

      // Prevent concurrent in-flight turn on the same builder sessionId
      const existingSession = sessions.get(sessionId);
      if (existingSession?.activeExecutionId !== undefined) {
        const prior = await runtime.executions.observe(existingSession.activeExecutionId);
        if (!isTerminalExecutionState(prior.state)) {
          return { kind: 'busy' };
        }
        existingSession.activeExecutionId = undefined;
        touchCompletedSession(sessionId);
      }

      const workspaceDir = await prepareIsolatedBuilderWorkspace(
        options.dataDir,
        sessionId,
        existingSession === undefined
      );

      const supportsSkills = targetRuntime?.supportsSkills ?? true;
      const allResources = supportsSkills
        ? await catalog.service.listResources({ includeArchived: false })
        : [];
      const availableSkills: AgentBuilderAvailableSkill[] = supportsSkills
        ? allResources
            .filter((item) => !item.archived && item.ownership?.kind === 'shared' && item.kind === 'skill')
            .map((item) => ({
              id: item.resourceId,
              name: item.name,
              description: item.description
            }))
        : [];
      const validSkillIds = new Set(availableSkills.map((s) => s.id));

      const systemPrompt = buildAgentBuilderSystemPrompt(availableSkills, targetRuntime);
      const inputText = encodeBuilderInput(userRequest, currentDraft, {
        ...(targetRuntime === undefined ? {} : { targetRuntime })
      });

      const receipt = await runtime.executions.start({
        operationId,
        runtimeId,
        workspaceDirectory: workspaceDir,
        input: { text: inputText },
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          authSource,
          scopeId: sessionId,
          model,
          ...(thinking === undefined ? {} : { thinking }),
          instructions: [systemPrompt],
          skills: [],
          mcp: [],
          ...(credentialId === undefined ? {} : { credentialIds: [credentialId] })
        },
        ...(nativeSessionRef === undefined ? {} : { nativeSessionRef })
      });

      if (receipt.status === 'busy') {
        return { kind: 'busy' };
      }
      if (receipt.status !== 'accepted' || receipt.executionId === undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `AI builder execution could not start (${receipt.reasonCode ?? receipt.status}).`,
          receipt.reasonCode ?? 'start_rejected'
        );
      }

      const executionId = receipt.executionId;
      const initialReceipt: BuilderStartReceiptData = {
        executionId,
        sessionId,
        state: 'preparing'
      };
      const record: BuilderTurnRecord = {
        executionId,
        sessionId,
        operationId,
        runtimeId,
        validSkillIds,
        initialReceipt,
        ...(receipt.nativeSessionRef === undefined
          ? {}
          : { initialNativeSessionRef: receipt.nativeSessionRef })
      };
      turnsByExecutionId.set(executionId, record);
      turnsByOperationId.set(operationId, record);

      const sessionRecord: BuilderSessionRecord = existingSession ?? {
        sessionId,
        workspaceDir,
        executionIds: []
      };
      sessionRecord.activeExecutionId = executionId;
      sessionRecord.executionIds.push(executionId);
      if (receipt.nativeSessionRef !== undefined) {
        sessionRecord.lastNativeSessionRef = receipt.nativeSessionRef;
      }
      sessions.set(sessionId, sessionRecord);

      return {
        kind: 'accepted',
        data: initialReceipt
      };
    })();
    const trackedStartPromise = startTaskPromise.finally(() => {
      if (startingBySessionId.get(sessionId) === operationId) {
        startingBySessionId.delete(sessionId);
      }
      const currentEntry = inFlightByOperationId.get(operationId);
      if (currentEntry?.promise === trackedStartPromise) {
        inFlightByOperationId.delete(operationId);
      }
    });
    inFlightByOperationId.set(operationId, { sessionId, promise: trackedStartPromise });

    const outcome = await trackedStartPromise;
    if (outcome.kind === 'busy') {
      reply.code(409);
      return {
        error: 'builder_turn_busy',
        message: '上一条 AI 构建请求仍在生成中，请等待完成或先停止生成。'
      };
    }

    reply.code(202);
    return { data: outcome.data };
  });

  app.get('/api/agent-builder/turns/:executionId', async (request, reply) => {
    const executionId = requireUuid(
      (request.params as { executionId?: string }).executionId,
      'executionId'
    );
    const turn = turnsByExecutionId.get(executionId);
    if (turn === undefined) {
      reply.code(404);
      return {
        error: 'builder_turn_not_found',
        message: `Agent builder turn '${executionId}' was not found.`
      };
    }

    const [snapshot, events] = await Promise.all([
      runtime.executions.observe(executionId),
      readAllExecutionEvents(runtime, executionId)
    ]);

    const session = sessions.get(turn.sessionId);
    const nativeSessionRef =
      snapshot.nativeSessionRef ?? turn.initialNativeSessionRef ?? session?.lastNativeSessionRef;

    if (session !== undefined) {
      if (nativeSessionRef !== undefined && nativeSessionRef.runtimeId === turn.runtimeId) {
        session.lastNativeSessionRef = nativeSessionRef;
      }
      if (isTerminalExecutionState(snapshot.state)) {
        if (session.activeExecutionId === executionId) {
          session.activeExecutionId = undefined;
        }
        touchCompletedSession(turn.sessionId);
      }
    }

    const { rawReply, errorMessage: eventErrorMessage } = projectRawReplyFromEvents(
      events,
      snapshot.state
    );
    const terminalState = isTerminalExecutionState(snapshot.state);
    const replyText = stripBuilderDraft(rawReply, terminalState);
    const draftStreaming = !terminalState && rawReply.includes('<agent_draft>');

    let draft: AgentBuilderDraftPayload | undefined;
    let draftParseFailed = false;
    if (snapshot.state === 'succeeded') {
      const parsed = parseBuilderDraft(rawReply);
      draftParseFailed = parsed.parseFailed;
      if (parsed.draft !== undefined) {
        draft = filterBuilderDraftSkills(parsed.draft, turn.validSkillIds);
      }
    }

    const errorMessage =
      eventErrorMessage ?? fallbackErrorMessage(snapshot);

    return {
      data: {
        executionId,
        sessionId: turn.sessionId,
        state: snapshot.state,
        replyText,
        draftStreaming,
        draft: draft ?? null,
        draftParseFailed,
        ...(nativeSessionRef === undefined ? {} : { nativeSessionRef }),
        ...(errorMessage === undefined ? {} : { errorMessage })
      }
    };
  });

  app.post('/api/agent-builder/turns/:executionId/interrupt', async (request, reply) => {
    const executionId = requireUuid(
      (request.params as { executionId?: string }).executionId,
      'executionId'
    );
    const turn = turnsByExecutionId.get(executionId);
    if (turn === undefined) {
      reply.code(404);
      return {
        error: 'builder_turn_not_found',
        message: `Agent builder turn '${executionId}' was not found.`
      };
    }

    const body = bodyObject(request.body);
    assertAllowedKeys(body, new Set(['operationId']), 'Request');
    const operationId = requireUuid(body.operationId, 'operationId');

    const receipt = await runtime.executions.interrupt(executionId, operationId);
    const session = sessions.get(turn.sessionId);
    if (session?.activeExecutionId === executionId) {
      const after = await runtime.executions.observe(executionId);
      if (isTerminalExecutionState(after.state)) {
        session.activeExecutionId = undefined;
        touchCompletedSession(turn.sessionId);
      }
    }
    return { data: receipt };
  });
}
