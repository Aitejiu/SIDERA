import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { CatalogModule } from '@sidera/catalog';
import type { ChatModule } from '@sidera/chat';

import type { AuthenticatedCliCaller, CliAuthManager } from '../cli/auth.js';
import {
  TaskSpaceError,
  type CreateConversationShareInput,
  type CreateTaskInput,
  type HandoffTaskInput,
  type TaskExecutionBridge,
  type TaskResolvedRole,
  type TaskSpaceCaller,
  type TaskSpaceCoordinator,
  type UpdateTaskInput
} from '../task-space/index.js';
import type {
  CreateDemandInput,
  DemandGateInput,
  ProjectAgentPool,
  ProjectMemoNoteInput,
  ProjectMilestoneInput,
  ProjectOverviewPatch,
  ProjectWorkstreamInput,
  ProposedRoleSpec,
  ProposedRoleSpecInput,
  UpdateDemandInput,
  UpdateProjectBoardWithOverviewInput,
  WorkstreamGateInput
} from '../task-space/types.js';
import { assertLoopbackRequest } from './ui-events.js';

export interface RegisterTaskSpaceRoutesOptions {
  readonly coordinator: TaskSpaceCoordinator;
  readonly auth: CliAuthManager;
  readonly chat: ChatModule;
  readonly catalog: CatalogModule;
  readonly bridge: TaskExecutionBridge;
}

function setNoStore(reply: FastifyReply): void {
  reply.header('cache-control', 'no-store');
  reply.header('pragma', 'no-cache');
}

function asObject(body: unknown, label = 'Request body'): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new TaskSpaceError(400, 'invalid_request', `${label} must be a JSON object.`);
  }
  return body as Record<string, unknown>;
}

function assertAllowedKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
  label = 'Request'
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) {
      throw new TaskSpaceError(400, 'invalid_request', `${label} contains unknown field '${key}'.`);
    }
  }
}

function optionalString(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a string.`);
  }
  return raw;
}

function optionalNullableString(raw: unknown, field: string): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a string or null.`);
  }
  return raw;
}

function optionalBoolean(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a boolean.`);
  }
  return raw;
}

function optionalInteger(raw: unknown, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be an integer.`);
  }
  return raw;
}

function optionalNumber(raw: unknown, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a finite number.`);
  }
  return raw;
}

function optionalStringArray(raw: unknown, field: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be an array of strings.`);
  }
  return raw as string[];
}

function optionalProposedRoles(
  raw: unknown,
  field = 'proposedRoles'
): readonly ProposedRoleSpecInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be an array.`);
  }
  return raw.map((entry, idx) => {
    const prefix = `${field}[${idx}]`;
    const obj = asObject(entry, prefix);
    assertAllowedKeys(
      obj,
      [
        'draftId',
        'name',
        'preset',
        'runtimeKind',
        'model',
        'thinking',
        'permissionMode',
        'avatar',
        'description',
        'instructions'
      ],
      prefix
    );
    const name = optionalString(obj.name, `${prefix}.name`);
    if (name === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', `'${prefix}.name' is required.`);
    }
    const draftId = optionalString(obj.draftId, `${prefix}.draftId`);
    const preset = optionalString(obj.preset, `${prefix}.preset`);
    const runtimeKind = optionalString(obj.runtimeKind, `${prefix}.runtimeKind`);
    const model = optionalString(obj.model, `${prefix}.model`);
    const thinking = optionalString(obj.thinking, `${prefix}.thinking`);
    const permissionMode = optionalString(obj.permissionMode, `${prefix}.permissionMode`);
    const avatar = optionalString(obj.avatar, `${prefix}.avatar`);
    const description = optionalString(obj.description, `${prefix}.description`);
    const instructions = optionalString(obj.instructions, `${prefix}.instructions`);
    return {
      name,
      ...(draftId === undefined ? {} : { draftId }),
      ...(preset === undefined ? {} : { preset: preset as never }),
      ...(runtimeKind === undefined ? {} : { runtimeKind }),
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(avatar === undefined ? {} : { avatar }),
      ...(description === undefined ? {} : { description }),
      ...(instructions === undefined ? {} : { instructions })
    };
  });
}

function optionalOperationId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new TaskSpaceError(400, 'invalid_request', "'operationId' must be a non-empty string.");
  }
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 128 || /[\0\r\n]/.test(trimmed)) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      "'operationId' must be a clean string (1..128 chars)."
    );
  }
  return trimmed;
}

function parseQueryInt(raw: unknown, field: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw.trim())) {
    throw new TaskSpaceError(400, 'invalid_request', `Query parameter '${field}' must be an integer.`);
  }
  return Number(raw.trim());
}

function extractRequestToken(request: FastifyRequest): string | undefined {
  const cliHeader = request.headers['x-sidera-cli-token'];
  if (cliHeader !== undefined) {
    return Array.isArray(cliHeader) ? cliHeader[0] ?? '' : cliHeader;
  }
  const authHeader = request.headers.authorization;
  if (authHeader !== undefined) {
    const raw = Array.isArray(authHeader) ? authHeader[0] ?? '' : authHeader;
    const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
    return match ? match[1]!.trim() : '';
  }
  return undefined;
}

function assertNotPlanMode(caller: TaskSpaceCaller): void {
  if (caller.mode === 'agent_session' && caller.permissionMode === 'plan') {
    throw new TaskSpaceError(
      403,
      'plan_mode_readonly',
      'Task space write operations are forbidden while chat permissionMode is "plan".'
    );
  }
}

export function registerTaskSpaceRoutes(
  app: FastifyInstance,
  options: RegisterTaskSpaceRoutesOptions
): void {
  const { coordinator, auth, chat, catalog, bridge } = options;

  const resolveRequestContext = async (
    request: FastifyRequest
  ): Promise<{
    readonly authCaller: AuthenticatedCliCaller;
    readonly caller: TaskSpaceCaller;
  }> => {
    assertLoopbackRequest(request);
    const token = extractRequestToken(request);

    if (token === undefined) {
      return {
        authCaller: { mode: 'local_owner', orchestrationDepth: 0 },
        caller: { mode: 'local_owner', actorLabel: 'human', orchestrationDepth: 0 }
      };
    }

    const authCaller = auth.authenticateHeaderToken(token);
    if (authCaller.mode === 'local_owner') {
      return {
        authCaller,
        caller: { mode: 'local_owner', actorLabel: 'human', orchestrationDepth: 0 }
      };
    }

    // Verify caller chat is still active and read live permissionMode without throwing
    // cli_plan_mode_readonly yet so TaskSpaceCoordinator returns the canonical `plan_mode_readonly`.
    const permissionMode = await auth.assertCallerActiveAndPlanGate(authCaller, true);
    const orchestrationDepth = Math.max(
      authCaller.orchestrationDepth,
      auth.getChatOrchestrationDepth(authCaller.chatId)
    );

    const summary = await chat.service.read(authCaller.chatId);
    let actorLabel = authCaller.roleId ?? authCaller.chatId;
    try {
      const role = await catalog.service.getRole({ roleId: summary.roleId });
      actorLabel = role.name;
    } catch {
      // Keep roleId/chatId fallback label if role lookup is unavailable.
    }

    let callerProjectKey: string | null = null;
    if (summary.directory !== undefined) {
      try {
        const identity = await bridge.resolveProjectIdentity(summary.directory);
        callerProjectKey = identity.projectKey;
      } catch {
        callerProjectKey = null;
      }
    }

    return {
      authCaller,
      caller: {
        mode: 'agent_session',
        chatId: authCaller.chatId,
        roleId: summary.roleId,
        actorLabel,
        ...(permissionMode === undefined ? {} : { permissionMode }),
        orchestrationDepth,
        projectKey: callerProjectKey,
        workspaceDirectory: summary.directory ?? null
      }
    };
  };

  app.get('/api/task-space/summaries', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const summaries = await coordinator.listProjectSummaries(caller);
    return { ok: true, data: summaries };
  });

  app.get('/api/task-space/board', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const query = asObject(request.query ?? {}, 'Query');
    assertAllowedKeys(query, ['project'], 'Query');
    const project = optionalString(query.project, 'project');
    const board = await coordinator.getProjectBoard(project, caller);
    return { ok: true, data: board };
  });

  app.patch('/api/task-space/board', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'project',
      'displayName',
      'managerRoleId',
      'managerChatId',
      'blackboardMarkdown',
      'appendBlackboardMarkdown',
      'conventions',
      'roster',
      'projectOverview',
      'agentPool',
      'expectedRevision'
    ]);

    const project = optionalString(body.project, 'project');
    const displayName = optionalString(body.displayName, 'displayName');
    const managerRoleId = optionalNullableString(body.managerRoleId, 'managerRoleId');
    const managerChatId = optionalNullableString(body.managerChatId, 'managerChatId');
    const blackboardMarkdown = optionalString(body.blackboardMarkdown, 'blackboardMarkdown');
    const appendBlackboardMarkdown = optionalString(
      body.appendBlackboardMarkdown,
      'appendBlackboardMarkdown'
    );
    const expectedRevision = optionalInteger(body.expectedRevision, 'expectedRevision');

    let conventions: UpdateProjectBoardWithOverviewInput['conventions'];
    if (body.conventions !== undefined) {
      const convObj = asObject(body.conventions, 'conventions');
      assertAllowedKeys(
        convObj,
        [
          'branchPolicy',
          'baseBranch',
          'branchPrefix',
          'docPaths',
          'protectedPaths',
          'verificationCommands',
          'reviewPolicy',
          'autonomyMode'
        ],
        'conventions'
      );
      const branchPolicy = optionalString(convObj.branchPolicy, 'conventions.branchPolicy');
      const baseBranch = optionalString(convObj.baseBranch, 'conventions.baseBranch');
      const branchPrefix = optionalString(convObj.branchPrefix, 'conventions.branchPrefix');
      const docPaths = optionalStringArray(convObj.docPaths, 'conventions.docPaths');
      const protectedPaths = optionalStringArray(
        convObj.protectedPaths,
        'conventions.protectedPaths'
      );
      const verificationCommands = optionalStringArray(
        convObj.verificationCommands,
        'conventions.verificationCommands'
      );
      const reviewPolicy = optionalString(convObj.reviewPolicy, 'conventions.reviewPolicy');
      const autonomyMode = optionalString(convObj.autonomyMode, 'conventions.autonomyMode');
      conventions = {
        ...(branchPolicy === undefined ? {} : { branchPolicy: branchPolicy as never }),
        ...(baseBranch === undefined ? {} : { baseBranch }),
        ...(branchPrefix === undefined ? {} : { branchPrefix }),
        ...(docPaths === undefined ? {} : { docPaths }),
        ...(protectedPaths === undefined ? {} : { protectedPaths }),
        ...(verificationCommands === undefined ? {} : { verificationCommands }),
        ...(reviewPolicy === undefined ? {} : { reviewPolicy: reviewPolicy as never }),
        ...(autonomyMode === undefined ? {} : { autonomyMode: autonomyMode as never })
      };
    }

    let roster: UpdateProjectBoardWithOverviewInput['roster'];
    if (body.roster !== undefined) {
      const rosterObj = asObject(body.roster, 'roster');
      assertAllowedKeys(
        rosterObj,
        ['executorRoleId', 'designerRoleId', 'reviewerRoleId', 'verifierRoleId'],
        'roster'
      );
      const executorRoleId = optionalNullableString(
        rosterObj.executorRoleId,
        'roster.executorRoleId'
      );
      const designerRoleId = optionalNullableString(
        rosterObj.designerRoleId,
        'roster.designerRoleId'
      );
      const reviewerRoleId = optionalNullableString(
        rosterObj.reviewerRoleId,
        'roster.reviewerRoleId'
      );
      const verifierRoleId = optionalNullableString(
        rosterObj.verifierRoleId,
        'roster.verifierRoleId'
      );
      roster = {
        ...(executorRoleId === undefined ? {} : { executorRoleId }),
        ...(designerRoleId === undefined ? {} : { designerRoleId }),
        ...(reviewerRoleId === undefined ? {} : { reviewerRoleId }),
        ...(verifierRoleId === undefined ? {} : { verifierRoleId })
      };
    }

    let projectOverview: ProjectOverviewPatch | undefined;
    if (body.projectOverview !== undefined) {
      const ovObj = asObject(body.projectOverview, 'projectOverview');
      assertAllowedKeys(ovObj, ['summary', 'milestones', 'notes', 'workstreams'], 'projectOverview');
      const summary = optionalString(ovObj.summary, 'projectOverview.summary');

      let milestones: ProjectMilestoneInput[] | undefined;
      if (ovObj.milestones !== undefined) {
        if (!Array.isArray(ovObj.milestones)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'projectOverview.milestones' must be an array."
          );
        }
        milestones = ovObj.milestones.map((rawItem, idx) => {
          const item = asObject(rawItem, `projectOverview.milestones[${idx}]`);
          assertAllowedKeys(
            item,
            ['id', 'title', 'status', 'branch', 'commitSha', 'summary', 'updatedAt'],
            `projectOverview.milestones[${idx}]`
          );
          const id = optionalString(item.id, `projectOverview.milestones[${idx}].id`);
          const title = optionalString(item.title, `projectOverview.milestones[${idx}].title`);
          const status = optionalString(item.status, `projectOverview.milestones[${idx}].status`);
          if (title === undefined) {
            throw new TaskSpaceError(
              400,
              'invalid_request',
              `'projectOverview.milestones[${idx}].title' is required.`
            );
          }
          if (status === undefined) {
            throw new TaskSpaceError(
              400,
              'invalid_request',
              `'projectOverview.milestones[${idx}].status' is required.`
            );
          }
          const branch = optionalNullableString(
            item.branch,
            `projectOverview.milestones[${idx}].branch`
          );
          const commitSha = optionalNullableString(
            item.commitSha,
            `projectOverview.milestones[${idx}].commitSha`
          );
          const itemSummary = optionalNullableString(
            item.summary,
            `projectOverview.milestones[${idx}].summary`
          );
          const updatedAt = optionalString(
            item.updatedAt,
            `projectOverview.milestones[${idx}].updatedAt`
          );
          return {
            ...(id === undefined ? {} : { id }),
            title,
            status: status as never,
            ...(branch === undefined ? {} : { branch }),
            ...(commitSha === undefined ? {} : { commitSha }),
            ...(itemSummary === undefined ? {} : { summary: itemSummary }),
            ...(updatedAt === undefined ? {} : { updatedAt })
          };
        });
      }

      let notes: ProjectMemoNoteInput[] | undefined;
      if (ovObj.notes !== undefined) {
        if (!Array.isArray(ovObj.notes)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'projectOverview.notes' must be an array."
          );
        }
        notes = ovObj.notes.map((rawItem, idx) => {
          const item = asObject(rawItem, `projectOverview.notes[${idx}]`);
          assertAllowedKeys(
            item,
            ['id', 'text', 'resolved', 'createdAt'],
            `projectOverview.notes[${idx}]`
          );
          const id = optionalString(item.id, `projectOverview.notes[${idx}].id`);
          const text = optionalString(item.text, `projectOverview.notes[${idx}].text`);
          if (text === undefined) {
            throw new TaskSpaceError(
              400,
              'invalid_request',
              `'projectOverview.notes[${idx}].text' is required.`
            );
          }
          const resolved = optionalBoolean(item.resolved, `projectOverview.notes[${idx}].resolved`);
          const createdAt = optionalString(
            item.createdAt,
            `projectOverview.notes[${idx}].createdAt`
          );
          return {
            ...(id === undefined ? {} : { id }),
            text,
            ...(resolved === undefined ? {} : { resolved }),
            ...(createdAt === undefined ? {} : { createdAt })
          };
        });
      }

      let workstreams: ProjectWorkstreamInput[] | undefined;
      if (ovObj.workstreams !== undefined) {
        if (!Array.isArray(ovObj.workstreams)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'projectOverview.workstreams' must be an array."
          );
        }
        workstreams = ovObj.workstreams.map((rawItem, idx) => {
          const prefix = `projectOverview.workstreams[${idx}]`;
          const item = asObject(rawItem, prefix);
          assertAllowedKeys(
            item,
            [
              'key',
              'branch',
              'subtopic',
              'title',
              'gateState',
              'isolatedExperiment',
              'planSummary',
              'mergeSummary',
              'updatedAt',
              'archivedAt'
            ],
            prefix
          );
          const key = optionalString(item.key, `${prefix}.key`);
          const branch = optionalNullableString(item.branch, `${prefix}.branch`);
          const subtopic = optionalNullableString(item.subtopic, `${prefix}.subtopic`);
          const title = optionalString(item.title, `${prefix}.title`);
          const gateState = optionalString(item.gateState, `${prefix}.gateState`);
          const isolatedExperiment = optionalBoolean(
            item.isolatedExperiment,
            `${prefix}.isolatedExperiment`
          );
          const planSummary = optionalString(item.planSummary, `${prefix}.planSummary`);
          const mergeSummary = optionalString(item.mergeSummary, `${prefix}.mergeSummary`);
          const updatedAt = optionalString(item.updatedAt, `${prefix}.updatedAt`);
          const archivedAt = optionalNullableString(item.archivedAt, `${prefix}.archivedAt`);
          return {
            ...(key === undefined ? {} : { key }),
            ...(branch === undefined ? {} : { branch }),
            ...(subtopic === undefined ? {} : { subtopic }),
            ...(title === undefined ? {} : { title }),
            ...(gateState === undefined ? {} : { gateState: gateState as never }),
            ...(isolatedExperiment === undefined ? {} : { isolatedExperiment }),
            ...(planSummary === undefined ? {} : { planSummary }),
            ...(mergeSummary === undefined ? {} : { mergeSummary }),
            ...(updatedAt === undefined ? {} : { updatedAt }),
            ...(archivedAt === undefined ? {} : { archivedAt })
          };
        });
      }

      projectOverview = {
        ...(summary === undefined ? {} : { summary }),
        ...(milestones === undefined ? {} : { milestones }),
        ...(notes === undefined ? {} : { notes }),
        ...(workstreams === undefined ? {} : { workstreams })
      };
    }

    let agentPool: Partial<ProjectAgentPool> | undefined;
    if (body.agentPool !== undefined) {
      const poolObj = asObject(body.agentPool, 'agentPool');
      assertAllowedKeys(
        poolObj,
        ['mode', 'allowedRoleIds', 'recruitingPolicy', 'defaultReviewerRoleId', 'defaultVerifierRoleId'],
        'agentPool'
      );
      const mode = optionalString(poolObj.mode, 'agentPool.mode');
      const allowedRoleIds = optionalStringArray(poolObj.allowedRoleIds, 'agentPool.allowedRoleIds');
      const recruitingPolicy = optionalString(
        poolObj.recruitingPolicy,
        'agentPool.recruitingPolicy'
      );
      const defaultReviewerRoleId = optionalNullableString(
        poolObj.defaultReviewerRoleId,
        'agentPool.defaultReviewerRoleId'
      );
      const defaultVerifierRoleId = optionalNullableString(
        poolObj.defaultVerifierRoleId,
        'agentPool.defaultVerifierRoleId'
      );
      agentPool = {
        ...(mode === undefined ? {} : { mode: mode as never }),
        ...(allowedRoleIds === undefined ? {} : { allowedRoleIds }),
        ...(recruitingPolicy === undefined ? {} : { recruitingPolicy: recruitingPolicy as never }),
        ...(defaultReviewerRoleId === undefined ? {} : { defaultReviewerRoleId }),
        ...(defaultVerifierRoleId === undefined ? {} : { defaultVerifierRoleId })
      };
    }

    const input: UpdateProjectBoardWithOverviewInput = {
      ...(project === undefined ? {} : { project }),
      ...(displayName === undefined ? {} : { displayName }),
      ...(managerRoleId === undefined ? {} : { managerRoleId }),
      ...(managerChatId === undefined ? {} : { managerChatId }),
      ...(blackboardMarkdown === undefined ? {} : { blackboardMarkdown }),
      ...(appendBlackboardMarkdown === undefined ? {} : { appendBlackboardMarkdown }),
      ...(conventions === undefined ? {} : { conventions }),
      ...(roster === undefined ? {} : { roster }),
      ...(projectOverview === undefined ? {} : { projectOverview }),
      ...(agentPool === undefined ? {} : { agentPool }),
      ...(expectedRevision === undefined ? {} : { expectedRevision })
    };
    const updated = await coordinator.updateProjectBoard(input, caller);
    return { ok: true, data: updated };
  });

  app.post('/api/task-space/workstreams/gate', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    assertNotPlanMode(caller);
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'project',
      'branch',
      'subtopic',
      'title',
      'action',
      'summary',
      'isolatedExperiment',
      'expectedRevision'
    ]);
    const action = optionalString(body.action, 'action');
    if (action === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', "'action' is required.");
    }
    const project = optionalString(body.project, 'project');
    const branch = optionalNullableString(body.branch, 'branch');
    const subtopic = optionalNullableString(body.subtopic, 'subtopic');
    const title = optionalString(body.title, 'title');
    const summary = optionalString(body.summary, 'summary');
    const isolatedExperiment = optionalBoolean(body.isolatedExperiment, 'isolatedExperiment');
    const expectedRevision = optionalInteger(body.expectedRevision, 'expectedRevision');

    const input: WorkstreamGateInput = {
      action: action as never,
      ...(project === undefined ? {} : { project }),
      ...(branch === undefined ? {} : { branch }),
      ...(subtopic === undefined ? {} : { subtopic }),
      ...(title === undefined ? {} : { title }),
      ...(summary === undefined ? {} : { summary }),
      ...(isolatedExperiment === undefined ? {} : { isolatedExperiment }),
      ...(expectedRevision === undefined ? {} : { expectedRevision })
    };
    const result = await coordinator.applyWorkstreamGate(input, caller);
    return { ok: true, data: result };
  });

  app.get('/api/task-space/tasks', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const query = asObject(request.query ?? {}, 'Query');
    assertAllowedKeys(query, ['project', 'status', 'demandId', 'includeArchived'], 'Query');
    const project = optionalString(query.project, 'project');
    const status = optionalString(query.status, 'status');
    const demandId = optionalString(query.demandId, 'demandId');
    if (
      query.includeArchived !== undefined &&
      query.includeArchived !== 'true' &&
      query.includeArchived !== 'false'
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Query parameter 'includeArchived' must be 'true' or 'false'."
      );
    }
    const includeArchived = query.includeArchived === 'true';
    const result = await coordinator.listTasks(
      project,
      {
        ...(status === undefined ? {} : { status: status as never }),
        ...(demandId === undefined ? {} : { demandId }),
        includeArchived
      },
      caller
    );
    return { ok: true, data: result };
  });

  app.post('/api/task-space/tasks', async (request, reply) => {
    setNoStore(reply);
    const { authCaller, caller } = await resolveRequestContext(request);
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'project',
      'demandId',
      'title',
      'category',
      'status',
      'needsMeReason',
      'goalSummary',
      'progressSummary',
      'ownerRoleId',
      'activeChatId',
      'activeDispatchId',
      'worktreePath',
      'branch',
      'subtopic',
      'dependsOnTaskIds',
      'commitSha',
      'verificationStatus',
      'verificationSummary',
      'dispatchToManager',
      'assignRoleId',
      'note',
      'operationId'
    ]);

    assertNotPlanMode(caller);

    const operationId = optionalOperationId(body.operationId);
    const cached = auth.lookupIdempotency(authCaller, 'task_space:create_task', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const title = optionalString(body.title, 'title');
    if (title === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', "'title' is required.");
    }
    const project = optionalString(body.project, 'project');
    const demandId = optionalNullableString(body.demandId, 'demandId');
    const category = optionalString(body.category, 'category');
    const status = optionalString(body.status, 'status');
    const needsMeReason = optionalNullableString(body.needsMeReason, 'needsMeReason');
    const goalSummary = optionalString(body.goalSummary, 'goalSummary');
    const progressSummary = optionalString(body.progressSummary, 'progressSummary');
    const ownerRoleId = optionalNullableString(body.ownerRoleId, 'ownerRoleId');
    const activeChatId = optionalNullableString(body.activeChatId, 'activeChatId');
    const activeDispatchId = optionalNullableString(body.activeDispatchId, 'activeDispatchId');
    const worktreePath = optionalNullableString(body.worktreePath, 'worktreePath');
    const branch = optionalNullableString(body.branch, 'branch');
    const subtopic = optionalNullableString(body.subtopic, 'subtopic');
    const dependsOnTaskIds = optionalStringArray(body.dependsOnTaskIds, 'dependsOnTaskIds');
    const commitSha = optionalNullableString(body.commitSha, 'commitSha');
    const verificationStatus = optionalString(body.verificationStatus, 'verificationStatus');
    const verificationSummary = optionalString(body.verificationSummary, 'verificationSummary');
    const dispatchToManager = optionalBoolean(body.dispatchToManager, 'dispatchToManager');
    const assignRoleId = optionalString(body.assignRoleId, 'assignRoleId');
    const note = optionalString(body.note, 'note');

    const input: CreateTaskInput = {
      title,
      ...(project === undefined ? {} : { project }),
      ...(demandId === undefined ? {} : { demandId }),
      ...(category === undefined ? {} : { category: category as never }),
      ...(status === undefined ? {} : { status: status as never }),
      ...(needsMeReason === undefined ? {} : { needsMeReason: needsMeReason as never }),
      ...(goalSummary === undefined ? {} : { goalSummary }),
      ...(progressSummary === undefined ? {} : { progressSummary }),
      ...(ownerRoleId === undefined ? {} : { ownerRoleId }),
      ...(activeChatId === undefined ? {} : { activeChatId }),
      ...(activeDispatchId === undefined ? {} : { activeDispatchId }),
      ...(worktreePath === undefined ? {} : { worktreePath }),
      ...(branch === undefined ? {} : { branch }),
      ...(subtopic === undefined ? {} : { subtopic }),
      ...(dependsOnTaskIds === undefined ? {} : { dependsOnTaskIds }),
      ...(commitSha === undefined ? {} : { commitSha }),
      ...(verificationStatus === undefined
        ? {}
        : { verificationStatus: verificationStatus as never }),
      ...(verificationSummary === undefined ? {} : { verificationSummary }),
      ...(dispatchToManager === undefined ? {} : { dispatchToManager }),
      ...(assignRoleId === undefined ? {} : { assignRoleId }),
      ...(note === undefined ? {} : { note }),
      ...(operationId === undefined ? {} : { operationId })
    };

    const created = await coordinator.createTask(input, caller);
    const responseBody = { ok: true, data: created };
    auth.saveIdempotency(authCaller, 'task_space:create_task', operationId, body, 201, responseBody);
    reply.code(201);
    return responseBody;
  });

  app.get('/api/task-space/tasks/:taskId', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const params = request.params as { readonly taskId: string };
    const detail = await coordinator.getTaskDetail(params.taskId, caller);
    return { ok: true, data: detail };
  });

  app.patch('/api/task-space/tasks/:taskId', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const params = request.params as { readonly taskId: string };
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'demandId',
      'title',
      'category',
      'status',
      'needsMeReason',
      'goalSummary',
      'progressSummary',
      'ownerRoleId',
      'activeChatId',
      'activeDispatchId',
      'worktreePath',
      'branch',
      'subtopic',
      'dependsOnTaskIds',
      'commitSha',
      'verificationStatus',
      'verificationSummary',
      'sortOrder',
      'archived',
      'expectedRevision'
    ]);

    const demandId = optionalNullableString(body.demandId, 'demandId');
    const title = optionalString(body.title, 'title');
    const category = optionalString(body.category, 'category');
    const status = optionalString(body.status, 'status');
    const needsMeReason = optionalNullableString(body.needsMeReason, 'needsMeReason');
    const goalSummary = optionalString(body.goalSummary, 'goalSummary');
    const progressSummary = optionalString(body.progressSummary, 'progressSummary');
    const ownerRoleId = optionalNullableString(body.ownerRoleId, 'ownerRoleId');
    const activeChatId = optionalNullableString(body.activeChatId, 'activeChatId');
    const activeDispatchId = optionalNullableString(body.activeDispatchId, 'activeDispatchId');
    const worktreePath = optionalNullableString(body.worktreePath, 'worktreePath');
    const branch = optionalNullableString(body.branch, 'branch');
    const subtopic = optionalNullableString(body.subtopic, 'subtopic');
    const dependsOnTaskIds = optionalStringArray(body.dependsOnTaskIds, 'dependsOnTaskIds');
    const commitSha = optionalNullableString(body.commitSha, 'commitSha');
    const verificationStatus = optionalString(body.verificationStatus, 'verificationStatus');
    const verificationSummary = optionalString(body.verificationSummary, 'verificationSummary');
    const sortOrder = optionalNumber(body.sortOrder, 'sortOrder');
    const archived = optionalBoolean(body.archived, 'archived');
    const expectedRevision = optionalInteger(body.expectedRevision, 'expectedRevision');

    const input: UpdateTaskInput = {
      ...(demandId === undefined ? {} : { demandId }),
      ...(title === undefined ? {} : { title }),
      ...(category === undefined ? {} : { category: category as never }),
      ...(status === undefined ? {} : { status: status as never }),
      ...(needsMeReason === undefined ? {} : { needsMeReason: needsMeReason as never }),
      ...(goalSummary === undefined ? {} : { goalSummary }),
      ...(progressSummary === undefined ? {} : { progressSummary }),
      ...(ownerRoleId === undefined ? {} : { ownerRoleId }),
      ...(activeChatId === undefined ? {} : { activeChatId }),
      ...(activeDispatchId === undefined ? {} : { activeDispatchId }),
      ...(worktreePath === undefined ? {} : { worktreePath }),
      ...(branch === undefined ? {} : { branch }),
      ...(subtopic === undefined ? {} : { subtopic }),
      ...(dependsOnTaskIds === undefined ? {} : { dependsOnTaskIds }),
      ...(commitSha === undefined ? {} : { commitSha }),
      ...(verificationStatus === undefined
        ? {}
        : { verificationStatus: verificationStatus as never }),
      ...(verificationSummary === undefined ? {} : { verificationSummary }),
      ...(sortOrder === undefined ? {} : { sortOrder }),
      ...(archived === undefined ? {} : { archived }),
      ...(expectedRevision === undefined ? {} : { expectedRevision })
    };

    const updated = await coordinator.updateTask(params.taskId, input, caller);
    return { ok: true, data: updated };
  });

  app.post('/api/task-space/tasks/:taskId/handoff', async (request, reply) => {
    setNoStore(reply);
    const { authCaller, caller } = await resolveRequestContext(request);
    const params = request.params as { readonly taskId: string };
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'kind',
      'toRoleId',
      'toChatId',
      'fromChatId',
      'worktreePath',
      'branch',
      'createWorktree',
      'baseBranch',
      'subtopic',
      'note',
      'shareSourceChat',
      'shareId',
      'dispatchId',
      'questionId',
      'verdict',
      'nextStatus',
      'needsMeReason',
      'expectedRevision',
      'operationId'
    ]);

    assertNotPlanMode(caller);

    const operationId = optionalOperationId(body.operationId);
    const routeKey = `task_space:handoff:${params.taskId}`;
    const cached = auth.lookupIdempotency(authCaller, routeKey, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const kind = optionalString(body.kind, 'kind');
    if (kind === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', "'kind' is required.");
    }
    const toRoleId = optionalNullableString(body.toRoleId, 'toRoleId');
    const toChatId = optionalNullableString(body.toChatId, 'toChatId');
    const fromChatId = optionalNullableString(body.fromChatId, 'fromChatId');
    const worktreePath = optionalNullableString(body.worktreePath, 'worktreePath');
    const branch = optionalNullableString(body.branch, 'branch');
    const createWorktree = optionalBoolean(body.createWorktree, 'createWorktree');
    const baseBranch = optionalNullableString(body.baseBranch, 'baseBranch');
    const subtopic = optionalNullableString(body.subtopic, 'subtopic');
    const note = optionalString(body.note, 'note');
    const shareSourceChat = optionalBoolean(body.shareSourceChat, 'shareSourceChat');
    const shareId = optionalNullableString(body.shareId, 'shareId');
    const dispatchId = optionalNullableString(body.dispatchId, 'dispatchId');
    const questionId = optionalNullableString(body.questionId, 'questionId');
    const verdict = optionalString(body.verdict, 'verdict');
    const nextStatus = optionalString(body.nextStatus, 'nextStatus');
    const needsMeReason = optionalNullableString(body.needsMeReason, 'needsMeReason');
    const expectedRevision = optionalInteger(body.expectedRevision, 'expectedRevision');

    const input: HandoffTaskInput = {
      kind: kind as never,
      ...(toRoleId === undefined ? {} : { toRoleId }),
      ...(toChatId === undefined ? {} : { toChatId }),
      ...(fromChatId === undefined ? {} : { fromChatId }),
      ...(worktreePath === undefined ? {} : { worktreePath }),
      ...(branch === undefined ? {} : { branch }),
      ...(createWorktree === undefined ? {} : { createWorktree }),
      ...(baseBranch === undefined ? {} : { baseBranch }),
      ...(subtopic === undefined ? {} : { subtopic }),
      ...(note === undefined ? {} : { note }),
      ...(shareSourceChat === undefined ? {} : { shareSourceChat }),
      ...(shareId === undefined ? {} : { shareId }),
      ...(dispatchId === undefined ? {} : { dispatchId }),
      ...(questionId === undefined ? {} : { questionId }),
      ...(verdict === undefined ? {} : { verdict: verdict as never }),
      ...(nextStatus === undefined ? {} : { nextStatus: nextStatus as never }),
      ...(needsMeReason === undefined ? {} : { needsMeReason: needsMeReason as never }),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(operationId === undefined ? {} : { operationId })
    };

    const result = await coordinator.handoffTask(params.taskId, input, caller);
    const responseBody = { ok: true, data: result };
    auth.saveIdempotency(authCaller, routeKey, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.post('/api/task-space/shares/preview', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const body = asObject(request.body);
    assertAllowedKeys(body, ['chatId', 'generateSummary']);
    const chatId = optionalString(body.chatId, 'chatId');
    if (chatId === undefined || chatId.trim() === '') {
      throw new TaskSpaceError(400, 'invalid_request', "'chatId' is required.");
    }
    const generateSummary = optionalBoolean(body.generateSummary, 'generateSummary');
    const preview = await coordinator.previewConversationShare(
      chatId.trim(),
      { ...(generateSummary === undefined ? {} : { generateSummary }) },
      caller
    );
    return { ok: true, data: preview };
  });

  app.post('/api/task-space/shares', async (request, reply) => {
    setNoStore(reply);
    const { authCaller, caller } = await resolveRequestContext(request);
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'sourceChatId',
      'mode',
      'targetKind',
      'project',
      'taskId',
      'targetChatId',
      'createTargetChat',
      'createTask',
      'title',
      'summaryMarkdown',
      'selectedTurnIndices',
      'searchable',
      'deliveryMode',
      'note',
      'operationId'
    ]);

    assertNotPlanMode(caller);

    const operationId = optionalOperationId(body.operationId);
    const cached = auth.lookupIdempotency(authCaller, 'task_space:create_share', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const sourceChatId = optionalString(body.sourceChatId, 'sourceChatId')?.trim();
    const mode = optionalString(body.mode, 'mode');
    const targetKind = optionalString(body.targetKind, 'targetKind');
    if (!sourceChatId) {
      throw new TaskSpaceError(400, 'invalid_request', "'sourceChatId' is required.");
    }
    if (!mode) {
      throw new TaskSpaceError(400, 'invalid_request', "'mode' is required.");
    }
    if (!targetKind) {
      throw new TaskSpaceError(400, 'invalid_request', "'targetKind' is required.");
    }

    let selectedTurnIndices: number[] | undefined;
    if (body.selectedTurnIndices !== undefined) {
      if (
        !Array.isArray(body.selectedTurnIndices) ||
        body.selectedTurnIndices.some((item) => typeof item !== 'number' || !Number.isInteger(item))
      ) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          "'selectedTurnIndices' must be an array of integers."
        );
      }
      selectedTurnIndices = body.selectedTurnIndices as number[];
    }

    let createTargetChat: CreateConversationShareInput['createTargetChat'];
    if (body.createTargetChat !== undefined) {
      const obj = asObject(body.createTargetChat, 'createTargetChat');
      assertAllowedKeys(obj, ['roleId', 'directory', 'title'], 'createTargetChat');
      const roleId = optionalString(obj.roleId, 'createTargetChat.roleId');
      if (!roleId) {
        throw new TaskSpaceError(400, 'invalid_request', "'createTargetChat.roleId' is required.");
      }
      const directory = optionalString(obj.directory, 'createTargetChat.directory');
      const title = optionalString(obj.title, 'createTargetChat.title');
      createTargetChat = {
        roleId,
        ...(directory === undefined ? {} : { directory }),
        ...(title === undefined ? {} : { title })
      };
    }

    let createTask: CreateConversationShareInput['createTask'];
    if (body.createTask !== undefined) {
      const obj = asObject(body.createTask, 'createTask');
      assertAllowedKeys(obj, ['title', 'category', 'goalSummary'], 'createTask');
      const title = optionalString(obj.title, 'createTask.title');
      if (!title) {
        throw new TaskSpaceError(400, 'invalid_request', "'createTask.title' is required.");
      }
      const category = optionalString(obj.category, 'createTask.category');
      const goalSummary = optionalString(obj.goalSummary, 'createTask.goalSummary');
      createTask = {
        title,
        ...(category === undefined ? {} : { category: category as never }),
        ...(goalSummary === undefined ? {} : { goalSummary })
      };
    }

    const project = optionalString(body.project, 'project');
    const taskId = optionalString(body.taskId, 'taskId');
    const targetChatId = optionalString(body.targetChatId, 'targetChatId');
    const title = optionalString(body.title, 'title');
    const summaryMarkdown = optionalString(body.summaryMarkdown, 'summaryMarkdown');
    const searchable = optionalBoolean(body.searchable, 'searchable');
    const deliveryMode = optionalString(body.deliveryMode, 'deliveryMode');
    const note = optionalString(body.note, 'note');

    const input: CreateConversationShareInput = {
      sourceChatId,
      mode: mode as never,
      targetKind: targetKind as never,
      ...(project === undefined ? {} : { project }),
      ...(taskId === undefined ? {} : { taskId }),
      ...(targetChatId === undefined ? {} : { targetChatId }),
      ...(createTargetChat === undefined ? {} : { createTargetChat }),
      ...(createTask === undefined ? {} : { createTask }),
      ...(title === undefined ? {} : { title }),
      ...(summaryMarkdown === undefined ? {} : { summaryMarkdown }),
      ...(selectedTurnIndices === undefined ? {} : { selectedTurnIndices }),
      ...(searchable === undefined ? {} : { searchable }),
      ...(deliveryMode === undefined ? {} : { deliveryMode: deliveryMode as never }),
      ...(note === undefined ? {} : { note }),
      ...(operationId === undefined ? {} : { operationId })
    };

    const created = await coordinator.createConversationShare(input, caller);
    const responseBody = { ok: true, data: created };
    auth.saveIdempotency(authCaller, 'task_space:create_share', operationId, body, 201, responseBody);
    reply.code(201);
    return responseBody;
  });

  app.get('/api/task-space/shares/:shareId', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const query = asObject(request.query ?? {}, 'Query');
    assertAllowedKeys(query, [], 'Query');
    const params = request.params as { readonly shareId: string };
    const share = await coordinator.getConversationShare(params.shareId, caller);
    return { ok: true, data: share };
  });

  app.post('/api/task-space/shares/:shareId/revoke', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    if (request.body !== undefined) {
      const body = asObject(request.body);
      assertAllowedKeys(body, []);
    }
    const params = request.params as { readonly shareId: string };
    const revoked = await coordinator.revokeConversationShare(params.shareId, caller);
    return { ok: true, data: revoked };
  });

  app.get('/api/task-space/shares/:shareId/search', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const params = request.params as { readonly shareId: string };
    const query = asObject(request.query ?? {}, 'Query');
    assertAllowedKeys(query, ['q', 'limit'], 'Query');
    const q = optionalString(query.q, 'q');
    if (q === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', "Query parameter 'q' is required.");
    }
    const limit = parseQueryInt(query.limit, 'limit');
    const result = await coordinator.searchSharedConversation(params.shareId, q, limit, caller);
    return { ok: true, data: result };
  });

  app.post('/api/task-space/demands', async (request, reply) => {
    setNoStore(reply);
    const { authCaller, caller } = await resolveRequestContext(request);
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'project',
      'title',
      'status',
      'briefMarkdown',
      'nextStepText',
      'nextStepOwner',
      'leadRoleId',
      'branches',
      'allowPaths',
      'isolatedExperiment',
      'autonomyModeOverride',
      'proposedRoles',
      'dispatchToManager',
      'operationId'
    ]);
    assertNotPlanMode(caller);

    const operationId = optionalOperationId(body.operationId);
    const cached = auth.lookupIdempotency(authCaller, 'task_space:create_demand', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const title = optionalString(body.title, 'title');
    if (title === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', "'title' is required.");
    }
    const project = optionalString(body.project, 'project');
    const status = optionalString(body.status, 'status');
    const briefMarkdown = optionalString(body.briefMarkdown, 'briefMarkdown');
    const nextStepText = optionalString(body.nextStepText, 'nextStepText');
    const nextStepOwner = optionalString(body.nextStepOwner, 'nextStepOwner');
    const leadRoleId = optionalNullableString(body.leadRoleId, 'leadRoleId');
    const branches = optionalStringArray(body.branches, 'branches');
    const allowPaths = optionalStringArray(body.allowPaths, 'allowPaths');
    const isolatedExperiment = optionalBoolean(body.isolatedExperiment, 'isolatedExperiment');
    const autonomyModeOverride = optionalNullableString(
      body.autonomyModeOverride,
      'autonomyModeOverride'
    );
    const proposedRoles = optionalProposedRoles(body.proposedRoles);
    const dispatchToManager = optionalBoolean(body.dispatchToManager, 'dispatchToManager');

    const input: CreateDemandInput = {
      title,
      ...(project === undefined ? {} : { project }),
      ...(status === undefined ? {} : { status: status as never }),
      ...(briefMarkdown === undefined ? {} : { briefMarkdown }),
      ...(nextStepText === undefined ? {} : { nextStepText }),
      ...(nextStepOwner === undefined ? {} : { nextStepOwner: nextStepOwner as never }),
      ...(leadRoleId === undefined ? {} : { leadRoleId }),
      ...(branches === undefined ? {} : { branches }),
      ...(allowPaths === undefined ? {} : { allowPaths }),
      ...(isolatedExperiment === undefined ? {} : { isolatedExperiment }),
      ...(autonomyModeOverride === undefined
        ? {}
        : { autonomyModeOverride: autonomyModeOverride as never }),
      ...(proposedRoles === undefined ? {} : { proposedRoles }),
      ...(dispatchToManager === undefined ? {} : { dispatchToManager }),
      ...(operationId === undefined ? {} : { operationId })
    };

    const created = await coordinator.createDemand(input, caller);
    const responseBody = { ok: true, data: created };
    auth.saveIdempotency(authCaller, 'task_space:create_demand', operationId, body, 201, responseBody);
    reply.code(201);
    return responseBody;
  });

  app.get('/api/task-space/demands/:demandId', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const query = asObject(request.query ?? {}, 'Query');
    assertAllowedKeys(query, [], 'Query');
    const params = request.params as { readonly demandId: string };
    const detail = await coordinator.getDemandDetail(params.demandId, caller);
    return { ok: true, data: detail };
  });

  app.patch('/api/task-space/demands/:demandId', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    assertNotPlanMode(caller);
    const params = request.params as { readonly demandId: string };
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'title',
      'status',
      'briefMarkdown',
      'appendBriefMarkdown',
      'planSummary',
      'mergeSummary',
      'nextStepText',
      'nextStepOwner',
      'leadRoleId',
      'branches',
      'allowPaths',
      'isolatedExperiment',
      'autonomyModeOverride',
      'proposedRoles',
      'mergeCommitSha',
      'expectedRevision'
    ]);

    const title = optionalString(body.title, 'title');
    const status = optionalString(body.status, 'status');
    const briefMarkdown = optionalString(body.briefMarkdown, 'briefMarkdown');
    const appendBriefMarkdown = optionalString(body.appendBriefMarkdown, 'appendBriefMarkdown');
    const planSummary = optionalString(body.planSummary, 'planSummary');
    const mergeSummary = optionalString(body.mergeSummary, 'mergeSummary');
    const nextStepText = optionalString(body.nextStepText, 'nextStepText');
    const nextStepOwner = optionalString(body.nextStepOwner, 'nextStepOwner');
    const leadRoleId = optionalNullableString(body.leadRoleId, 'leadRoleId');
    const branches = optionalStringArray(body.branches, 'branches');
    const allowPaths = optionalStringArray(body.allowPaths, 'allowPaths');
    const isolatedExperiment = optionalBoolean(body.isolatedExperiment, 'isolatedExperiment');
    const autonomyModeOverride = optionalNullableString(
      body.autonomyModeOverride,
      'autonomyModeOverride'
    );
    const proposedRoles = optionalProposedRoles(body.proposedRoles);
    const mergeCommitSha = optionalNullableString(body.mergeCommitSha, 'mergeCommitSha');
    const expectedRevision = optionalInteger(body.expectedRevision, 'expectedRevision');

    const input: UpdateDemandInput = {
      ...(title === undefined ? {} : { title }),
      ...(status === undefined ? {} : { status: status as never }),
      ...(briefMarkdown === undefined ? {} : { briefMarkdown }),
      ...(appendBriefMarkdown === undefined ? {} : { appendBriefMarkdown }),
      ...(planSummary === undefined ? {} : { planSummary }),
      ...(mergeSummary === undefined ? {} : { mergeSummary }),
      ...(nextStepText === undefined ? {} : { nextStepText }),
      ...(nextStepOwner === undefined ? {} : { nextStepOwner: nextStepOwner as never }),
      ...(leadRoleId === undefined ? {} : { leadRoleId }),
      ...(branches === undefined ? {} : { branches }),
      ...(allowPaths === undefined ? {} : { allowPaths }),
      ...(isolatedExperiment === undefined ? {} : { isolatedExperiment }),
      ...(autonomyModeOverride === undefined
        ? {}
        : { autonomyModeOverride: autonomyModeOverride as never }),
      ...(proposedRoles === undefined ? {} : { proposedRoles }),
      ...(mergeCommitSha === undefined ? {} : { mergeCommitSha }),
      ...(expectedRevision === undefined ? {} : { expectedRevision })
    };

    const updated = await coordinator.updateDemand(params.demandId, input, caller);
    return { ok: true, data: updated };
  });

  app.post('/api/task-space/demands/:demandId/gate', async (request, reply) => {
    setNoStore(reply);
    const { authCaller, caller } = await resolveRequestContext(request);
    assertNotPlanMode(caller);
    const params = request.params as { readonly demandId: string };
    const body = asObject(request.body);
    assertAllowedKeys(body, [
      'action',
      'summary',
      'note',
      'planSummary',
      'mergeSummary',
      'mergeCommitSha',
      'nextStepText',
      'proposedRoles',
      'approvedRoleDraftIds',
      'isolatedExperiment',
      'expectedRevision',
      'operationId'
    ]);

    const operationId = optionalOperationId(body.operationId);
    const routeKey = `task_space:demand_gate:${params.demandId}`;
    const cached = auth.lookupIdempotency(authCaller, routeKey, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const action = optionalString(body.action, 'action');
    if (action === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', "'action' is required.");
    }
    const summary = optionalString(body.summary, 'summary');
    const note = optionalString(body.note, 'note');
    const planSummary = optionalString(body.planSummary, 'planSummary');
    const mergeSummary = optionalString(body.mergeSummary, 'mergeSummary');
    const mergeCommitSha = optionalNullableString(body.mergeCommitSha, 'mergeCommitSha');
    const nextStepText = optionalString(body.nextStepText, 'nextStepText');
    const proposedRoles = optionalProposedRoles(body.proposedRoles);
    const approvedRoleDraftIds = optionalStringArray(
      body.approvedRoleDraftIds,
      'approvedRoleDraftIds'
    );
    const isolatedExperiment = optionalBoolean(body.isolatedExperiment, 'isolatedExperiment');
    const expectedRevision = optionalInteger(body.expectedRevision, 'expectedRevision');

    const input: DemandGateInput = {
      action: action as never,
      ...(summary === undefined ? {} : { summary }),
      ...(note === undefined ? {} : { note }),
      ...(planSummary === undefined ? {} : { planSummary }),
      ...(mergeSummary === undefined ? {} : { mergeSummary }),
      ...(mergeCommitSha === undefined ? {} : { mergeCommitSha }),
      ...(nextStepText === undefined ? {} : { nextStepText }),
      ...(proposedRoles === undefined ? {} : { proposedRoles }),
      ...(approvedRoleDraftIds === undefined ? {} : { approvedRoleDraftIds }),
      ...(isolatedExperiment === undefined ? {} : { isolatedExperiment }),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(operationId === undefined ? {} : { operationId })
    };

    const createProposedRole = async (spec: ProposedRoleSpec): Promise<TaskResolvedRole> => {
      if (spec.runtimeKind !== undefined && spec.runtimeKind.trim() !== '') {
        const res = await app.inject({
          method: 'POST',
          url: '/api/cli/studio/roles',
          remoteAddress: '127.0.0.1',
          headers: {
            host: '127.0.0.1',
            'content-type': 'application/json',
            'x-sidera-cli-token': auth.localCliToken
          },
          payload: JSON.stringify({
            name: spec.name,
            runtime: spec.runtimeKind.trim(),
            ...(spec.preset === undefined ? {} : { preset: spec.preset }),
            ...(spec.model === undefined ? {} : { model: spec.model }),
            ...(spec.thinking === undefined ? {} : { thinking: spec.thinking }),
            ...(spec.permissionMode === undefined ? {} : { permissionMode: spec.permissionMode }),
            ...(spec.avatar === undefined ? {} : { avatar: spec.avatar }),
            ...(spec.description === undefined ? {} : { description: spec.description }),
            ...(spec.instructions === undefined ? {} : { instructions: spec.instructions })
          })
        });
        let parsed: Record<string, unknown> = {};
        try {
          parsed = res.json() as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const data = (parsed.data ?? parsed) as Record<string, unknown>;
          return {
            roleId: String(data.roleId),
            name: String(data.name),
            archived: data.archived === true,
            permissionMode: typeof data.permissionMode === 'string' ? data.permissionMode : null,
            avatar: typeof data.avatar === 'string' ? data.avatar : null,
            studioAuthority: data.studioAuthority === true
          };
        }
        const errObj =
          typeof parsed.error === 'object' && parsed.error !== null
            ? (parsed.error as Record<string, unknown>)
            : undefined;
        const errCode = typeof errObj?.code === 'string' ? errObj.code : undefined;
        if (errCode !== undefined) {
          throw new TaskSpaceError(
            res.statusCode,
            errCode,
            typeof errObj?.message === 'string'
              ? errObj.message
              : `Failed to create proposed role '${spec.name}'.`
          );
        }
      }
      if (bridge.createProposedRole === undefined) {
        throw new TaskSpaceError(
          501,
          'not_supported',
          'Bridge does not support creating approved permanent roles.'
        );
      }
      return bridge.createProposedRole(spec);
    };

    const result = await coordinator.applyDemandGate(params.demandId, input, caller, {
      createProposedRole
    });
    const responseBody = { ok: true, data: result };
    auth.saveIdempotency(authCaller, routeKey, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.get('/api/task-space/ephemeral-roles', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const query = asObject(request.query ?? {}, 'Query');
    assertAllowedKeys(query, [], 'Query');
    const result = await coordinator.listGlobalEphemeralRoles(caller);
    return { ok: true, data: result };
  });

  app.post('/api/task-space/agent-pool/promote-role', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    assertNotPlanMode(caller);
    const body = asObject(request.body);
    assertAllowedKeys(body, ['roleId', 'project']);
    const roleId = optionalString(body.roleId, 'roleId');
    if (roleId === undefined || roleId.trim() === '') {
      throw new TaskSpaceError(400, 'invalid_request', "'roleId' is required.");
    }
    const project = optionalString(body.project, 'project');
    const result = await coordinator.promoteEphemeralRole(
      { roleId, ...(project === undefined ? {} : { project }) },
      caller
    );
    return { ok: true, data: result };
  });

  app.get('/api/task-space/shares/:shareId/turns', async (request, reply) => {
    setNoStore(reply);
    const { caller } = await resolveRequestContext(request);
    const params = request.params as { readonly shareId: string };
    const query = asObject(request.query ?? {}, 'Query');
    assertAllowedKeys(query, ['turn', 'window'], 'Query');
    const turn = parseQueryInt(query.turn, 'turn');
    if (turn === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', "Query parameter 'turn' is required.");
    }
    const window = parseQueryInt(query.window, 'window');
    const result = await coordinator.readSharedConversationTurns(
      params.shareId,
      turn,
      window,
      caller
    );
    return { ok: true, data: result };
  });
}
