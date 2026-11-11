import {
  OpenCodeHttpClient,
  type FetchLike
} from './client.js';
import {
  ProbePolicyError,
  assertAllowedDirectory,
  assertExplicitProbeModel,
  assertIdleSession,
  assertOwnedSession,
  assertSessionMetadata,
  createProbeRequestPolicy,
  evaluateModelReadiness,
  type ModelReadiness,
  type ProbeOwnershipManifest
} from './probe-policy.js';
import type {
  NativeAgentInfo,
  NativeConfigEntry,
  NativeMcpServer,
  NativeModelInfo,
  NativeModelRef,
  NativeSessionInfo,
  NativeSessionMessage,
  NativeSkillInfo
} from './protocol.js';

export interface SafeProbeClientOptions {
  readonly baseUrl: string;
  readonly password: string;
  readonly manifest: ProbeOwnershipManifest;
  readonly model?: NativeModelRef;
  readonly fetchImpl?: FetchLike;
}

export interface CreateOwnedSessionInput {
  readonly directory: string;
  readonly title?: string;
}

function sameModel(actual: NativeModelRef | undefined, expected: NativeModelRef): boolean {
  return (
    actual?.providerID === expected.providerID &&
    actual.id === expected.id &&
    actual.variant === expected.variant
  );
}

/**
 * W02-F1 probe façade. It exposes only metadata reads and named safe-empty
 * session operations. There is deliberately no generic request method and no
 * prompt/command/synthetic/shell/approval/inbox capability.
 */
export class SafeProbeClient {
  readonly #client: OpenCodeHttpClient;
  readonly #manifest: ProbeOwnershipManifest;
  readonly #model: NativeModelRef;

  constructor(options: SafeProbeClientOptions) {
    this.#manifest = options.manifest;
    this.#model = assertExplicitProbeModel(options.model);
    this.#client = new OpenCodeHttpClient({
      baseUrl: options.baseUrl,
      password: options.password,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      requestPolicy: createProbeRequestPolicy(options.baseUrl)
    });
  }

  get manifest(): ProbeOwnershipManifest {
    return this.#manifest;
  }

  async info(): Promise<{ version: string; pid: number }> {
    return this.#client.info();
  }

  async listModels(): Promise<readonly NativeModelInfo[]> {
    return this.#client.listModels();
  }

  async modelReadiness(): Promise<ModelReadiness> {
    return evaluateModelReadiness(await this.#client.listModels());
  }

  async listAgents(directory: string): Promise<readonly NativeAgentInfo[]> {
    return this.#client.listAgents(assertAllowedDirectory(this.#manifest, directory));
  }

  async listSkills(directory: string): Promise<readonly NativeSkillInfo[]> {
    return this.#client.listSkills(assertAllowedDirectory(this.#manifest, directory));
  }

  async listMcp(directory: string): Promise<readonly NativeMcpServer[]> {
    return this.#client.listMcp(assertAllowedDirectory(this.#manifest, directory));
  }

  async listConfig(directory: string): Promise<readonly NativeConfigEntry[]> {
    return this.#client.listConfig(assertAllowedDirectory(this.#manifest, directory));
  }

  async createOwnedSession(input: CreateOwnedSessionInput): Promise<NativeSessionInfo> {
    const directory = assertAllowedDirectory(this.#manifest, input.directory);
    const readiness = await this.modelReadiness();
    if (!readiness.ready) {
      throw new ProbePolicyError(
        'probe_model_not_ready',
        `The explicit Go route is not ready (${readiness.reason ?? 'unknown'}); refusing to create a session.`
      );
    }
    const title = input.title ?? `${this.#manifest.titlePrefix}-${Date.now()}`;
    if (!title.startsWith(this.#manifest.titlePrefix)) {
      throw new ProbePolicyError(
        'probe_title_not_owned',
        `Probe session title must start with '${this.#manifest.titlePrefix}'.`
      );
    }
    const created = await this.#client.createSession({
      title,
      directory,
      model: this.#model,
      metadata: {
        probeRunId: this.#manifest.probeRunId,
        owner: this.#manifest.owner,
        purpose: 'safe-empty-session'
      }
    });
    if (!sameModel(created.model, this.#model)) {
      throw new ProbePolicyError(
        'probe_model_mismatch',
        `Created session '${created.id}' did not read back the requested Go model reference.`
      );
    }
    assertSessionMetadata(this.#manifest, created);
    this.#manifest.sessions.push(created.id);
    return created;
  }

  async getOwnedSession(sessionId: string): Promise<NativeSessionInfo> {
    assertOwnedSession(this.#manifest, sessionId);
    const session = await this.#client.getSession(sessionId);
    assertSessionMetadata(this.#manifest, session);
    return session;
  }

  async listOwnedMessages(sessionId: string): Promise<readonly NativeSessionMessage[]> {
    assertOwnedSession(this.#manifest, sessionId);
    return this.#client.listMessages(sessionId, 'asc');
  }

  async moveOwnedEmptySession(sessionId: string, directory: string): Promise<void> {
    const target = assertAllowedDirectory(this.#manifest, directory);
    const session = await this.getOwnedSession(sessionId);
    assertIdleSession(session);
    const messages = await this.listOwnedMessages(sessionId);
    if (messages.length !== 0) {
      throw new ProbePolicyError(
        'probe_session_not_empty',
        `Session '${sessionId}' contains messages; only a safe-empty session may be moved by this probe.`
      );
    }
    await this.#client.moveSession(sessionId, target);
  }

  async switchOwnedModel(sessionId: string): Promise<NativeSessionInfo> {
    const current = await this.getOwnedSession(sessionId);
    assertIdleSession(current);
    const readiness = await this.modelReadiness();
    if (!readiness.ready) {
      throw new ProbePolicyError(
        'probe_model_not_ready',
        `The explicit Go route is not ready (${readiness.reason ?? 'unknown'}); refusing model switch.`
      );
    }
    await this.#client.switchModel(sessionId, this.#model);
    const session = await this.getOwnedSession(sessionId);
    if (!sameModel(session.model, this.#model)) {
      throw new ProbePolicyError(
        'probe_model_mismatch',
        `Session '${sessionId}' did not read back the requested Go model reference.`
      );
    }
    return session;
  }

  async switchOwnedAgent(sessionId: string, agent: string): Promise<NativeSessionInfo> {
    if (!this.#manifest.allowedAgents.includes(agent)) {
      throw new ProbePolicyError(
        'probe_agent_not_allowed',
        `Agent '${agent}' is not in this probe run's allowed list.`
      );
    }
    const current = await this.getOwnedSession(sessionId);
    assertIdleSession(current);
    await this.#client.switchAgent(sessionId, agent);
    const session = await this.getOwnedSession(sessionId);
    if (session.agent !== agent) {
      throw new ProbePolicyError(
        'probe_agent_mismatch',
        `Session '${sessionId}' did not read back the requested agent.`
      );
    }
    return session;
  }

  async interruptOwnedIdleSession(sessionId: string): Promise<{ interrupted: boolean }> {
    const session = await this.getOwnedSession(sessionId);
    assertIdleSession(session);
    return this.#client.interrupt(sessionId);
  }
}
