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
  assertSessionReadback,
  createProbeRequestPolicy,
  evaluateModelReadiness,
  type ModelReadiness,
  type ProbeOwnershipManifest,
  type ProbeSessionRecord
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

  async listModels(directory: string): Promise<readonly NativeModelInfo[]> {
    return this.#client.listModels(assertAllowedDirectory(this.#manifest, directory));
  }

  async modelReadiness(directory: string): Promise<ModelReadiness> {
    const allowed = assertAllowedDirectory(this.#manifest, directory);
    try {
      return evaluateModelReadiness(await this.#client.listModels(allowed));
    } catch {
      return { ready: false, reason: 'model-catalog-unreadable', variants: [] };
    }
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
    const readiness = await this.modelReadiness(directory);
    if (!readiness.ready) {
      throw new ProbePolicyError(
        'probe_model_not_ready',
        `The explicit Go route is not ready at '${directory}' (${readiness.reason ?? 'unknown'}); refusing to create a session.`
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

    // Preserve the native id even when read-back fails, so ownership cleanup is
    // not lost. Only a fully verified session enters the actionable set.
    const record: ProbeSessionRecord = {
      sessionId: created.id,
      title,
      status: 'unverified'
    };
    this.#manifest.sessionRecords.push(record);

    let readBack: NativeSessionInfo;
    try {
      readBack = await this.#client.getSession(created.id);
    } catch (error) {
      record.failure = `read-back unavailable: ${error instanceof Error ? error.message : String(error)}`;
      throw new ProbePolicyError(
        'probe_readback_unavailable',
        `Created session '${created.id}' but GET read-back failed; the unverified id is retained for cleanup.`
      );
    }

    try {
      assertSessionReadback(this.#manifest, readBack, {
        sessionId: created.id,
        title,
        directory
      });
    } catch (error) {
      record.failure = error instanceof Error ? error.message : String(error);
      throw error;
    }

    record.status = 'verified';
    record.failure = undefined;
    this.#manifest.sessions.push(created.id);
    return readBack;
  }

  async getOwnedSession(sessionId: string): Promise<NativeSessionInfo> {
    assertOwnedSession(this.#manifest, sessionId);
    const record = this.#manifest.sessionRecords.find((item) => item.sessionId === sessionId);
    if (!record || record.status !== 'verified') {
      throw new ProbePolicyError(
        'probe_session_unverified',
        `Session '${sessionId}' is not a fully verified member of this probe run.`
      );
    }
    const session = await this.#client.getSession(sessionId);
    assertSessionReadback(this.#manifest, session, {
      sessionId,
      title: record.title
    });
    return session;
  }

  async listOwnedMessages(sessionId: string): Promise<readonly NativeSessionMessage[]> {
    assertOwnedSession(this.#manifest, sessionId);
    return this.#client.listMessages(sessionId, 'asc');
  }

  async #assertEmptyIdleOwnedSession(sessionId: string): Promise<NativeSessionInfo> {
    const session = await this.getOwnedSession(sessionId);
    assertIdleSession(session);
    const messages = await this.listOwnedMessages(sessionId);
    if (messages.length !== 0) {
      throw new ProbePolicyError(
        'probe_session_not_empty',
        `Session '${sessionId}' contains messages; only a safe-empty session may be mutated by this probe.`
      );
    }
    return session;
  }

  async moveOwnedEmptySession(sessionId: string, directory: string): Promise<void> {
    const target = assertAllowedDirectory(this.#manifest, directory);
    await this.#assertEmptyIdleOwnedSession(sessionId);
    await this.#client.moveSession(sessionId, target);
  }

  async switchOwnedModel(sessionId: string): Promise<NativeSessionInfo> {
    const current = await this.#assertEmptyIdleOwnedSession(sessionId);
    const readiness = await this.modelReadiness(current.location.directory);
    if (!readiness.ready) {
      throw new ProbePolicyError(
        'probe_model_not_ready',
        `The explicit Go route is not ready at '${current.location.directory}' (${readiness.reason ?? 'unknown'}); refusing model switch.`
      );
    }
    await this.#client.switchModel(sessionId, this.#model);
    return this.getOwnedSession(sessionId);
  }

  async switchOwnedAgent(sessionId: string, agent: string): Promise<NativeSessionInfo> {
    if (!this.#manifest.allowedAgents.includes(agent)) {
      throw new ProbePolicyError(
        'probe_agent_not_allowed',
        `Agent '${agent}' is not in this probe run's allowed list.`
      );
    }
    await this.#assertEmptyIdleOwnedSession(sessionId);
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
    await this.#assertEmptyIdleOwnedSession(sessionId);
    return this.#client.interrupt(sessionId);
  }
}
