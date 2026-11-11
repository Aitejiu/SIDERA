import type { SafeProbeClient } from './safe-client.js';
import type {
  NativeAgentInfo,
  NativeConfigEntry,
  NativeMcpServer,
  NativeSessionInfo,
  NativeSkillInfo
} from './protocol.js';

export type ProbeCheckStatus = 'pass' | 'fail' | 'unconfirmed';
export type ProbeMode = 'metadata-only' | 'safe-empty-session';

export interface ProbeCheck {
  readonly id: string;
  readonly status: ProbeCheckStatus;
  readonly detail: string;
  readonly evidence?: Readonly<Record<string, unknown>>;
}

export interface ProbeReport {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly mode: ProbeMode;
  readonly runtimeVersion: string;
  readonly checks: readonly ProbeCheck[];
  readonly facts: Readonly<Record<string, unknown>>;
  readonly limitations: readonly string[];
}

export interface OpenCodeProbeOptions {
  readonly client: SafeProbeClient;
  readonly alphaDirectory: string;
  readonly betaDirectory: string;
  readonly mode?: ProbeMode;
  readonly agentId?: string;
  readonly alphaSkillName?: string;
  readonly betaSkillName?: string;
  readonly alphaMcpName?: string;
  readonly betaMcpName?: string;
}

export interface ScopeInventory {
  readonly directory: string;
  readonly agents: readonly NativeAgentInfo[];
  readonly skills: readonly NativeSkillInfo[];
  readonly mcp: readonly NativeMcpServer[];
  readonly config: readonly NativeConfigEntry[];
  readonly missing: {
    readonly agents: readonly string[];
    readonly skills: readonly string[];
    readonly mcp: readonly string[];
  };
  readonly ready: boolean;
}

export interface ReadScopeOptions {
  readonly waitMs?: number;
  readonly expected?: {
    readonly agents?: readonly string[];
    readonly skills?: readonly string[];
    readonly mcp?: readonly string[];
  };
}

const DEFAULT_ALPHA_SKILL = 'unique-alpha-skill';
const DEFAULT_BETA_SKILL = 'unique-beta-skill';
const DEFAULT_ALPHA_MCP = 'unique-alpha-mcp';
const DEFAULT_BETA_MCP = 'unique-beta-mcp';

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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

async function waitForLocation(
  client: SafeProbeClient,
  sessionId: string,
  expectedDirectory: string,
  timeoutMs = 10_000
): Promise<{ readonly session: NativeSessionInfo; readonly elapsedMs: number }> {
  const started = Date.now();
  for (;;) {
    const session = await client.getOwnedSession(sessionId);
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

/**
 * Read-only native metadata for one allowed project directory. Uses only
 * GET /api/agent, /api/skill, /api/mcp and /api/config.
 */
export async function readScopeInventory(
  client: SafeProbeClient,
  directory: string,
  options: ReadScopeOptions = {}
): Promise<ScopeInventory> {
  const expected = options.expected ?? {};
  const expectedAgents = expected.agents ?? [];
  const expectedSkills = expected.skills ?? [];
  const expectedMcp = expected.mcp ?? [];
  const hasExpectations =
    expectedAgents.length > 0 || expectedSkills.length > 0 || expectedMcp.length > 0;
  const deadline = Date.now() + (options.waitMs ?? 5_000);

  let last: ScopeInventory = {
    directory,
    agents: [],
    skills: [],
    mcp: [],
    config: [],
    missing: { agents: expectedAgents, skills: expectedSkills, mcp: expectedMcp },
    ready: false
  };

  for (;;) {
    const [agents, skills, mcp, config] = await Promise.all([
      client.listAgents(directory),
      client.listSkills(directory),
      client.listMcp(directory),
      client.listConfig(directory)
    ]);
    const agentNames = agents.map((agent) => agent.id);
    const skillNames = skills.map((skill) => skill.name);
    const mcpNames = mcp.map((server) => server.name);
    const missing = {
      agents: expectedAgents.filter((name) => !agentNames.includes(name)),
      skills: expectedSkills.filter((name) => !skillNames.includes(name)),
      mcp: expectedMcp.filter((name) => !mcpNames.includes(name))
    };
    const ready =
      hasExpectations &&
      missing.agents.length === 0 &&
      missing.skills.length === 0 &&
      missing.mcp.length === 0;
    last = { directory, agents, skills, mcp, config, missing, ready };

    // Wait for the named fixture, not merely any nonempty global inventory.
    if (!hasExpectations || ready) return last;
    if (Date.now() >= deadline) return last;
    await sleep(250);
  }
}

function scopeChecks(
  alpha: ScopeInventory,
  beta: ScopeInventory,
  names: {
    readonly alphaSkill: string;
    readonly betaSkill: string;
    readonly alphaMcp: string;
    readonly betaMcp: string;
  }
): { readonly checks: readonly ProbeCheck[]; readonly facts: Readonly<Record<string, unknown>> } {
  const alphaSkills = skillNames(alpha.skills);
  const betaSkills = skillNames(beta.skills);
  const alphaMcp = mcpNames(alpha.mcp);
  const betaMcp = mcpNames(beta.mcp);
  const alphaAgents = agentIds(alpha.agents);
  const betaAgents = agentIds(beta.agents);

  const alphaOnlySkills = alphaSkills.filter((name) => !betaSkills.includes(name));
  const betaOnlySkills = betaSkills.filter((name) => !alphaSkills.includes(name));
  const alphaOnlyMcp = alphaMcp.filter((name) => !betaMcp.includes(name));
  const betaOnlyMcp = betaMcp.filter((name) => !alphaMcp.includes(name));

  const alphaMissing = alpha.missing;
  const betaMissing = beta.missing;
  const crossSkill = alphaSkills.includes(names.betaSkill) || betaSkills.includes(names.alphaSkill);
  const crossMcp = alphaMcp.includes(names.betaMcp) || betaMcp.includes(names.alphaMcp);
  const skillReady = alpha.ready && beta.ready;
  const mcpReady = alpha.ready && beta.ready;
  const checks: ProbeCheck[] = [
    {
      id: 'scope.skills',
      status: crossSkill
        ? 'fail'
        : skillReady
          ? 'pass'
          : 'unconfirmed',
      detail: crossSkill
        ? 'A configured Skill appeared in the other scope.'
        : skillReady
          ? 'Alpha/Beta configured Skills are present only in their own scope.'
          : `Named Skill fixtures are not ready; missing ${JSON.stringify({
              alpha: alphaMissing.skills,
              beta: betaMissing.skills
            })}.`,
      evidence: {
        alphaReady: alpha.ready,
        betaReady: beta.ready,
        alphaMissingSkills: alphaMissing.skills,
        betaMissingSkills: betaMissing.skills,
        alphaProbeSkills: alphaSkills.filter((name) => name.startsWith('unique-')),
        betaProbeSkills: betaSkills.filter((name) => name.startsWith('unique-')),
        alphaOnlySkills: alphaOnlySkills.slice(0, 20),
        betaOnlySkills: betaOnlySkills.slice(0, 20)
      }
    },
    {
      id: 'scope.mcp',
      status: crossMcp ? 'fail' : mcpReady ? 'pass' : 'unconfirmed',
      detail: crossMcp
        ? 'A configured MCP server appeared in the other scope.'
        : mcpReady
          ? 'Alpha/Beta configured MCP servers are present only in their own scope.'
          : `Named MCP fixtures are not ready; missing ${JSON.stringify({
              alpha: alphaMissing.mcp,
              beta: betaMissing.mcp
            })}.`,
      evidence: {
        alphaReady: alpha.ready,
        betaReady: beta.ready,
        alphaMissingMcp: alphaMissing.mcp,
        betaMissingMcp: betaMissing.mcp,
        alphaMcp,
        betaMcp,
        alphaOnlyMcp,
        betaOnlyMcp
      }
    },
    {
      id: 'scope.agents',
      status:
        alphaAgents.length > 0 && betaAgents.length > 0
          ? 'pass'
          : 'unconfirmed',
      detail: 'Agent metadata is readable for both scopes.',
      evidence: { alphaAgents, betaAgents }
    },
    {
      id: 'scope.config',
      status:
        alpha.config.length > 0 && beta.config.length > 0
          ? 'pass'
          : 'unconfirmed',
      detail: 'Configuration source lists are readable; project/global sources remain visible.',
      evidence: {
        alphaSources: alpha.config.map((entry) => ({ type: entry.type, path: entry.path })),
        betaSources: beta.config.map((entry) => ({ type: entry.type, path: entry.path }))
      }
    }
  ];

  return {
    checks,
    facts: {
      alphaSkillCount: alphaSkills.length,
      betaSkillCount: betaSkills.length,
      alphaMcp,
      betaMcp,
      alphaOnlySkills,
      betaOnlySkills,
      alphaOnlyMcp,
      betaOnlyMcp,
      alphaReady: alpha.ready,
      betaReady: beta.ready,
      alphaMissing,
      betaMissing,
      commonSkills: alphaSkills.filter((name) => betaSkills.includes(name)).slice(0, 30),
      commonMcp: alphaMcp.filter((name) => betaMcp.includes(name))
    }
  };
}

/**
 * W02-F1 probe. Metadata-only mode performs no session mutation. Safe mode
 * creates a new owned empty session with the explicit Go model and only uses
 * get/move/model/agent/idle-interrupt. It never calls prompt, command,
 * synthetic, shell, approval, inbox/resume or event endpoints.
 */
export async function runOpenCodeProbe(options: OpenCodeProbeOptions): Promise<ProbeReport> {
  const startedAt = new Date().toISOString();
  const mode = options.mode ?? 'metadata-only';
  const checks: ProbeCheck[] = [];
  const facts: Record<string, unknown> = {
    probeRunId: options.client.manifest.probeRunId,
    mode,
    allowedDirectories: options.client.manifest.allowedDirectories
  };
  const names = {
    alphaSkill: options.alphaSkillName ?? DEFAULT_ALPHA_SKILL,
    betaSkill: options.betaSkillName ?? DEFAULT_BETA_SKILL,
    alphaMcp: options.alphaMcpName ?? DEFAULT_ALPHA_MCP,
    betaMcp: options.betaMcpName ?? DEFAULT_BETA_MCP
  };

  const info = await options.client.info();
  facts.runtimeVersion = info.version;
  checks.push({
    id: 'server.info',
    status: info.version.startsWith('2.') ? 'pass' : 'unconfirmed',
    detail: `OpenCode ${info.version} responded to GET /api/info.`,
    evidence: { version: info.version }
  });

  const readiness = await options.client.modelReadiness(options.alphaDirectory);
  facts.modelReadiness = readiness;
  checks.push({
    id: 'model.catalog',
    status: readiness.ready ? 'pass' : 'unconfirmed',
    detail: readiness.ready
      ? 'Explicit opencode-go/deepseek-v4.1-flash#max is active/enabled at the target location.'
      : `Explicit Go route is not ready at the target location (${readiness.reason ?? 'unknown'}); no default/free model will be substituted.`,
    evidence: {
      directory: options.alphaDirectory,
      ready: readiness.ready,
      reason: readiness.reason,
      variants: readiness.variants
    }
  });

  const [alphaScope, betaScope] = await Promise.all([
    readScopeInventory(options.client, options.alphaDirectory, {
      expected: { skills: [names.alphaSkill], mcp: [names.alphaMcp] }
    }),
    readScopeInventory(options.client, options.betaDirectory, {
      expected: { skills: [names.betaSkill], mcp: [names.betaMcp] }
    })
  ]);
  const scope = scopeChecks(alphaScope, betaScope, names);
  checks.push(...scope.checks);
  facts.scope = scope.facts;

  if (mode === 'safe-empty-session') {
    if (!readiness.ready) {
      checks.push({
        id: 'safe-empty-session',
        status: 'unconfirmed',
        detail: 'Safe-empty-session mode requires the explicit Go route; no session was created.',
        evidence: { reason: readiness.reason }
      });
    } else {
      try {
        const created = await options.client.createOwnedSession({
          directory: options.alphaDirectory
        });
        facts.sessionId = created.id;
        checks.push({
          id: 'safe.session.create',
          status: 'pass',
          detail: 'Created a new owned empty session with the explicit Go model reference.',
          evidence: { sessionID: created.id, title: created.title, model: created.model }
        });

        await options.client.moveOwnedEmptySession(created.id, options.betaDirectory);
        const moved = await waitForLocation(options.client, created.id, options.betaDirectory);
        checks.push({
          id: 'safe.session.move',
          status:
            moved.session.id === created.id &&
            moved.session.location.directory === options.betaDirectory
              ? 'pass'
              : 'fail',
          detail: '204 move accepted; the same owned empty session read back at the target directory.',
          evidence: { sessionID: moved.session.id, elapsedMs: moved.elapsedMs }
        });

        const withModel = await options.client.switchOwnedModel(created.id);
        checks.push({
          id: 'safe.session.model',
          status: 'pass',
          detail: 'Read back the explicit Go provider/model/variant after switchModel.',
          evidence: { model: withModel.model }
        });

        const agentId = options.agentId ?? options.client.manifest.allowedAgents[0];
        if (!agentId) throw new Error('No allowed probe agent is configured.');
        const withAgent = await options.client.switchOwnedAgent(created.id, agentId);
        checks.push({
          id: 'safe.session.agent',
          status: 'pass',
          detail: 'Read back the allowed probe agent after switchAgent.',
          evidence: { agent: withAgent.agent }
        });

        const interrupt = await options.client.interruptOwnedIdleSession(created.id);
        checks.push({
          id: 'safe.session.interrupt-idle',
          status: interrupt.interrupted === false ? 'pass' : 'unconfirmed',
          detail: 'Interrupt on the checked-idle owned session did not report an active execution.',
          evidence: { interrupted: interrupt.interrupted }
        });
      } catch (error) {
        checks.push({
          id: 'safe-empty-session',
          status: 'fail',
          detail: `Safe-empty-session stopped without retry: ${
            error instanceof Error ? error.message : String(error)
          }`
        });
      }
    }
  } else {
    checks.push({
      id: 'safe-empty-session',
      status: 'unconfirmed',
      detail: 'Metadata-only mode did not create, move, switch or interrupt any session.',
      evidence: { mode }
    });
  }

  const limitations = [
    'Active-turn interrupt, approvals and real model responses were not exercised.',
    'Model/Skill/MCP adherence and real tool invocation remain W04/W08.',
    'Native event history replay was not tested in F1; live SSE is not treated as replay.',
    'Cross-project move between distinct Git roots remains unverified; Alpha/Beta are subdirectories of the same repository.',
    'Historical W02 sessions are read-only and were not moved or queried for this run.'
  ];

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    mode,
    runtimeVersion: info.version,
    checks,
    facts,
    limitations
  };
}
