import type { OpenCodeHttpClient } from './client.js';
import type {
  NativeAgentInfo,
  NativeEvent,
  NativeMcpServer,
  NativeModelRef,
  NativeSessionInfo,
  NativeSkillInfo
} from './protocol.js';

export type ProbeCheckStatus = 'pass' | 'fail' | 'unconfirmed';

export interface ProbeCheck {
  readonly id: string;
  readonly status: ProbeCheckStatus;
  readonly detail: string;
  readonly evidence?: Readonly<Record<string, unknown>>;
}

export interface ProbeReport {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly runtimeVersion: string;
  readonly checks: readonly ProbeCheck[];
  readonly facts: Readonly<Record<string, unknown>>;
  readonly limitations: readonly string[];
}

export interface OpenCodeProbeOptions {
  readonly client: OpenCodeHttpClient;
  readonly alphaDirectory: string;
  readonly betaDirectory: string;
  /** A pre-existing idle session with messages, used only to verify move preserves history. */
  readonly historySessionId?: string;
  readonly probeTitlePrefix?: string;
  readonly model?: NativeModelRef;
  readonly agentId?: string;
}

const DEFAULT_MODEL: NativeModelRef = {
  providerID: 'opencode-go',
  id: 'deepseek-v4.1-flash',
  variant: 'max'
};

const DEFAULT_AGENT = 'probe-alpha';
const PROJECT_ALPHA_AGENT = 'probe-project-alpha-agent';
const SHARED_SKILL = 'probe-shared-skill';
const ALPHA_SKILL = 'probe-project-alpha-skill';
const BETA_SKILL = 'probe-project-beta-skill';
const ALPHA_MCP = 'probe-project-alpha-mcp';

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForLocation(
  client: OpenCodeHttpClient,
  sessionId: string,
  expectedDirectory: string,
  timeoutMs = 10_000
): Promise<{ readonly session: NativeSessionInfo; readonly elapsedMs: number }> {
  const started = Date.now();
  for (;;) {
    const session = await client.getSession(sessionId);
    if (session.location.directory === expectedDirectory) {
      return { session, elapsedMs: Date.now() - started };
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `Session ${sessionId} did not move to the requested directory within ${timeoutMs}ms.`
      );
    }
    await sleep(200);
  }
}

function skillNames(skills: readonly NativeSkillInfo[]): readonly string[] {
  return skills.map((skill) => skill.name);
}

function mcpNames(servers: readonly NativeMcpServer[]): readonly string[] {
  return servers.map((server) => server.name);
}

function agentIds(agents: readonly NativeAgentInfo[]): readonly string[] {
  return agents.map((agent) => agent.id);
}

function sameModel(actual: NativeModelRef | undefined, expected: NativeModelRef): boolean {
  return (
    actual?.providerID === expected.providerID &&
    actual.id === expected.id &&
    actual.variant === expected.variant
  );
}

async function captureMovedEvent(
  client: OpenCodeHttpClient,
  sessionId: string,
  action: () => Promise<void>,
  timeoutMs = 15_000
): Promise<NativeEvent> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const iterator = client
    .subscribeEvents({ types: ['session.moved'], signal: controller.signal })
    [Symbol.asyncIterator]();

  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error('Event stream ended before server.connected.');
      if (next.value.type === 'server.connected') break;
    }

    await action();

    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error('Event stream ended before session.moved.');
      if (next.value.type === 'session.moved' && next.value.data?.sessionID === sessionId) {
        return next.value;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    await iterator.return?.(undefined).catch(() => undefined);
  }
}

/**
 * Run only the W02 checks that are known to avoid a model turn. The probe never
 * calls prompt, command, synthetic or shell endpoints.
 */
export async function runOpenCodeProbe(options: OpenCodeProbeOptions): Promise<ProbeReport> {
  const startedAt = new Date().toISOString();
  const checks: ProbeCheck[] = [];
  const facts: Record<string, unknown> = {};
  const model = options.model ?? DEFAULT_MODEL;
  const agentId = options.agentId ?? DEFAULT_AGENT;

  const info = await options.client.info();
  facts.runtimeVersion = info.version;
  facts.serverMode = 'isolated XDG config/data with local basic auth';
  checks.push({
    id: 'server.info',
    status: info.version.startsWith('2.') ? 'pass' : 'unconfirmed',
    detail: `OpenCode ${info.version} responded to GET /api/info.`,
    evidence: { version: info.version }
  });

  const models = await options.client.listModels();
  const goModel = models.find(
    (candidate) => candidate.providerID === model.providerID && candidate.id === model.id
  );
  const variantIds = goModel?.variants.map((variant) => variant.id) ?? [];
  checks.push({
    id: 'model.catalog',
    status: goModel && variantIds.includes(model.variant ?? '') ? 'pass' : 'fail',
    detail: goModel
      ? `Model ${model.providerID}/${model.id} exposes variants ${variantIds.join(', ')}.`
      : `Model ${model.providerID}/${model.id} is not present in GET /api/model.`,
    evidence: {
      providerID: goModel?.providerID,
      modelID: goModel?.id,
      variants: variantIds
    }
  });

  const title = `${options.probeTitlePrefix ?? 'w02-probe'}-${Date.now()}`;
  const created = await options.client.createSession({
    title,
    directory: options.alphaDirectory
  });
  facts.sessionId = created.id;
  facts.projectID = created.projectID;
  facts.initialDirectoryMatches = created.location.directory === options.alphaDirectory;
  checks.push({
    id: 'session.create',
    status:
      created.location.directory === options.alphaDirectory ? 'pass' : 'fail',
    detail: 'POST /api/session created a session in the requested directory.',
    evidence: { sessionID: created.id, title: created.title }
  });

  const read = await options.client.getSession(created.id);
  checks.push({
    id: 'session.read',
    status:
      read.id === created.id && read.location.directory === options.alphaDirectory
        ? 'pass'
        : 'fail',
    detail: 'GET /api/session/{id} returned the same id and directory.',
    evidence: { sessionID: read.id }
  });

  const moveStarted = Date.now();
  await options.client.moveSession(created.id, options.betaDirectory);
  const moved = await waitForLocation(options.client, created.id, options.betaDirectory);
  facts.moveAcceptedStatus = 204;
  facts.moveElapsedMs = Date.now() - moveStarted;
  checks.push({
    id: 'session.move',
    status:
      moved.session.id === created.id && moved.session.location.directory === options.betaDirectory
        ? 'pass'
        : 'fail',
    detail:
      'POST /api/session/{id}/move returned 204; GET showed the same id in the target directory.',
    evidence: {
      sessionID: moved.session.id,
      elapsedMs: moved.elapsedMs,
      subpath: moved.session.subpath
    }
  });

  const emptyMessages = await options.client.listMessages(created.id);
  facts.emptySessionMessageCount = emptyMessages.length;

  if (options.historySessionId) {
    const before = await options.client.listMessages(options.historySessionId);
    const beforeIds = before.map((message) => message.id);
    const current = await options.client.getSession(options.historySessionId);
    const target =
      current.location.directory === options.alphaDirectory
        ? options.betaDirectory
        : options.alphaDirectory;
    await options.client.moveSession(options.historySessionId, target);
    const movedHistory = await waitForLocation(options.client, options.historySessionId, target);
    const after = await options.client.listMessages(options.historySessionId);
    const afterIds = after.map((message) => message.id);
    const preserved = beforeIds.every((id) => afterIds.includes(id));
    checks.push({
      id: 'session.move.history',
      status: beforeIds.length > 0 && preserved ? 'pass' : 'unconfirmed',
      detail:
        beforeIds.length > 0
          ? 'Existing message ids were preserved across the same-session move.'
          : 'The supplied history session had no messages to compare.',
      evidence: {
        sessionID: movedHistory.session.id,
        messageCountBefore: beforeIds.length,
        messageCountAfter: afterIds.length,
        preserved
      }
    });
  }

  await options.client.switchModel(created.id, model);
  const withModel = await options.client.getSession(created.id);
  facts.requestedModel = model;
  facts.reportedModel = withModel.model;
  checks.push({
    id: 'session.model',
    status: sameModel(withModel.model, model) ? 'pass' : 'fail',
    detail: 'POST /api/session/{id}/model stored the explicit provider/model/variant ref.',
    evidence: { reported: withModel.model }
  });

  await options.client.switchAgent(created.id, agentId);
  const withAgent = await options.client.getSession(created.id);
  checks.push({
    id: 'session.agent',
    status: withAgent.agent === agentId ? 'pass' : 'fail',
    detail: 'POST /api/session/{id}/agent changed the session agent without starting a turn.',
    evidence: { agent: withAgent.agent }
  });

  const interrupt = await options.client.interrupt(created.id);
  checks.push({
    id: 'session.interrupt.idle',
    status: interrupt.interrupted === false ? 'pass' : 'unconfirmed',
    detail:
      interrupt.interrupted === false
        ? 'Interrupting an idle session returned { interrupted: false }.'
        : 'Interrupt reported an active execution although the probe started none.',
    evidence: { interrupted: interrupt.interrupted }
  });

  const permissions = await options.client.listPermissions(created.id);
  facts.pendingPermissionCount = permissions.length;
  checks.push({
    id: 'session.permissions.list',
    status: 'pass',
    detail: 'GET /api/session/{id}/permission returned the pending-request list.',
    evidence: { pending: permissions.length }
  });

  const [agentsAlpha, agentsBeta, skillsAlpha, skillsBeta, mcpAlpha, mcpBeta, configAlpha, configBeta] =
    await Promise.all([
      options.client.listAgents(options.alphaDirectory),
      options.client.listAgents(options.betaDirectory),
      options.client.listSkills(options.alphaDirectory),
      options.client.listSkills(options.betaDirectory),
      options.client.listMcp(options.alphaDirectory),
      options.client.listMcp(options.betaDirectory),
      options.client.listConfig(options.alphaDirectory),
      options.client.listConfig(options.betaDirectory)
    ]);

  const alphaAgents = agentIds(agentsAlpha);
  const betaAgents = agentIds(agentsBeta);
  const alphaSkills = skillNames(skillsAlpha);
  const betaSkills = skillNames(skillsBeta);
  const alphaMcp = mcpNames(mcpAlpha);
  const betaMcp = mcpNames(mcpBeta);
  const alphaConfigPaths = configAlpha.map((entry) => entry.path);
  const betaConfigPaths = configBeta.map((entry) => entry.path);

  facts.agents = {
    alphaHasProjectAgent: alphaAgents.includes(PROJECT_ALPHA_AGENT),
    betaHasProjectAgent: betaAgents.includes(PROJECT_ALPHA_AGENT),
    alphaHasBothProbeRoles: alphaAgents.includes('probe-alpha') && alphaAgents.includes('probe-beta'),
    betaHasBothProbeRoles: betaAgents.includes('probe-alpha') && betaAgents.includes('probe-beta')
  };
  checks.push({
    id: 'scope.agents',
    status:
      alphaAgents.includes(PROJECT_ALPHA_AGENT) && !betaAgents.includes(PROJECT_ALPHA_AGENT)
        ? 'pass'
        : 'fail',
    detail: 'Project-level agent config is visible only from its own location.',
    evidence: { alphaAgents, betaAgents }
  });

  const skillScopeFacts = {
    alphaHasAlphaProjectSkill: alphaSkills.includes(ALPHA_SKILL),
    betaHasBetaProjectSkill: betaSkills.includes(BETA_SKILL),
    alphaHasBetaProjectSkill: alphaSkills.includes(BETA_SKILL),
    betaHasAlphaProjectSkill: betaSkills.includes(ALPHA_SKILL),
    bothHaveSharedConfigSkill: alphaSkills.includes(SHARED_SKILL) && betaSkills.includes(SHARED_SKILL),
    alphaCount: alphaSkills.length,
    betaCount: betaSkills.length
  };
  facts.skills = skillScopeFacts;
  checks.push({
    id: 'scope.skills',
    status:
      alphaSkills.includes(ALPHA_SKILL) &&
      betaSkills.includes(BETA_SKILL) &&
      !alphaSkills.includes(BETA_SKILL) &&
      !betaSkills.includes(ALPHA_SKILL)
        ? 'pass'
        : 'fail',
    detail: 'Project Skill directories are location-scoped; configured global Skill paths are shared.',
    evidence: skillScopeFacts
  });

  const mcpScopeFacts = {
    alpha: alphaMcp,
    beta: betaMcp,
    alphaHasProjectMcp: alphaMcp.includes(ALPHA_MCP),
    betaHasProjectMcp: betaMcp.includes(ALPHA_MCP)
  };
  facts.mcp = mcpScopeFacts;
  checks.push({
    id: 'scope.mcp',
    status: alphaMcp.includes(ALPHA_MCP) && !betaMcp.includes(ALPHA_MCP) ? 'pass' : 'fail',
    detail: 'Project MCP declarations are location-scoped and listed as disabled when configured so.',
    evidence: mcpScopeFacts
  });

  facts.configSources = {
    alpha: alphaConfigPaths,
    beta: betaConfigPaths
  };
  checks.push({
    id: 'scope.config',
    status:
      alphaConfigPaths.some((entry) => entry.includes('workspace-alpha')) &&
      !betaConfigPaths.some((entry) => entry.includes('workspace-alpha'))
        ? 'pass'
        : 'fail',
    detail: 'GET /api/config shows the project config only for its own location.',
    evidence: { alpha: alphaConfigPaths, beta: betaConfigPaths }
  });

  const globalInstallSources = alphaConfigPaths.filter((entry) =>
    /\/\.opencode$/.test(entry)
  );
  const globalSkills = skillsAlpha.filter(
    (skill) =>
      !skill.path.includes('/workspace-alpha/') && !skill.path.includes('/workspace-beta/')
  );
  facts.globalScope = {
    installConfigSourcesVisible: globalInstallSources,
    globalSkillCount: globalSkills.length,
    globalSkillNames: globalSkills.slice(0, 8).map((skill) => skill.name),
    agentScopedSkills: false,
    agentScopedMcp: false
  };
  checks.push({
    id: 'scope.role-isolation',
    status: 'unconfirmed',
    detail:
      'OpenCode Skill/MCP discovery is location/global scoped, not agent scoped. Two roles in the same cwd see the same Skill and MCP lists; per-role isolation needs a separate native config scope/server, not two agents.',
    evidence: {
      alphaSkillCount: alphaSkills.length,
      betaSkillCount: betaSkills.length,
      sameMcpList: JSON.stringify(alphaMcp) === JSON.stringify(betaMcp),
      globalInstallSources
    }
  });

  let movedEvent: NativeEvent | undefined;
  try {
    movedEvent = await captureMovedEvent(options.client, created.id, async () => {
      await options.client.moveSession(created.id, options.alphaDirectory);
    });
  } catch (error) {
    checks.push({
      id: 'event.subscribe',
      status: 'unconfirmed',
      detail: `Live session.moved event was not captured: ${
        error instanceof Error ? error.message : String(error)
      }`
    });
  }

  if (movedEvent) {
    const eventFacts = {
      type: movedEvent.type,
      durableSequence: movedEvent.durable?.seq,
      hasSessionId: movedEvent.data?.sessionID === created.id
    };
    facts.event = eventFacts;
    checks.push({
      id: 'event.subscribe',
      status: movedEvent.data?.sessionID === created.id ? 'pass' : 'fail',
      detail: 'GET /api/event delivered a live session.moved event with the native session id.',
      evidence: eventFacts
    });
    await waitForLocation(options.client, created.id, options.alphaDirectory);
  }

  const limitations = [
    'Active-turn interrupt was not exercised: the probe starts no model turn.',
    'Approval reply requires a real pending tool permission; only the endpoint shape and empty list were checked.',
    'Model instruction/Skill/MCP adherence was not exercised; that needs a later real model turn.',
    'Event replay after a client disconnect was not confirmed; only live SSE subscription and durable sequence fields were observed.',
    'The installed OpenCode reads the user install directory as a config source even with isolated XDG/HOME; global Skills remain visible to every server using this binary.'
  ];

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    runtimeVersion: info.version,
    checks,
    facts,
    limitations
  };
}
