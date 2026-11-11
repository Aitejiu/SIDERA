import path from 'node:path';

import type { RequestPolicy } from './client.js';
import type { NativeModelInfo, NativeModelRef, NativeSessionInfo } from './protocol.js';

export const W02_PROBE_OWNER = 'workbench-w02-f1';
export const W02_PROBE_MODEL: NativeModelRef = Object.freeze({
  providerID: 'opencode-go',
  id: 'deepseek-v4.1-flash',
  variant: 'max'
});

export class ProbePolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProbePolicyError';
    this.code = code;
  }
}

const GET_PATHS = [
  /^\/api\/info$/,
  /^\/api\/location$/,
  /^\/api\/model$/,
  /^\/api\/agent$/,
  /^\/api\/skill$/,
  /^\/api\/mcp$/,
  /^\/api\/config$/,
  /^\/api\/session\/[^/]+$/,
  /^\/api\/session\/[^/]+\/message$/
];

const POST_PATHS = [
  /^\/api\/session$/,
  /^\/api\/session\/[^/]+\/move$/,
  /^\/api\/session\/[^/]+\/model$/,
  /^\/api\/session\/[^/]+\/agent$/,
  /^\/api\/session\/[^/]+\/interrupt$/
];

const METADATA_PATHS = new Set([
  '/api/info',
  '/api/location',
  '/api/model',
  '/api/agent',
  '/api/skill',
  '/api/mcp',
  '/api/config'
]);

function assertMetadataQuery(url: URL): void {
  for (const key of url.searchParams.keys()) {
    if (key !== 'location[directory]') {
      throw new ProbePolicyError(
        'probe_query_not_allowed',
        `Probe query parameter '${key}' is not allowed.`
      );
    }
  }
}

function assertMessageQuery(url: URL): void {
  for (const key of url.searchParams.keys()) {
    if (key !== 'order') {
      throw new ProbePolicyError(
        'probe_query_not_allowed',
        `Probe query parameter '${key}' is not allowed.`
      );
    }
  }
}

/**
 * Hard allowlist for W02-F1 metadata/safe-empty probes. It rejects prompt,
 * command, synthetic, shell, approval, inbox/resume, fork, compaction and event
 * subscriptions before any fetch occurs.
 */
export function createProbeRequestPolicy(baseUrl: string | URL): RequestPolicy {
  const base = new URL(baseUrl);
  return {
    assertRequest(method: string, url: URL): void {
      if (url.origin !== base.origin) {
        throw new ProbePolicyError('probe_origin_not_allowed', 'Probe requests must stay on the configured server origin.');
      }
      const verb = method.toUpperCase();
      const pathname = url.pathname;

      if (verb === 'GET') {
        if (!GET_PATHS.some((pattern) => pattern.test(pathname))) {
          throw new ProbePolicyError('probe_operation_not_allowed', `GET ${pathname} is not allowed in the probe.`);
        }
        if (METADATA_PATHS.has(pathname)) assertMetadataQuery(url);
        if (/\/message$/.test(pathname)) assertMessageQuery(url);
        if (/^\/api\/session\/[^/]+$/.test(pathname) && url.search !== '') {
          throw new ProbePolicyError('probe_query_not_allowed', 'Session reads do not accept probe query parameters.');
        }
        return;
      }

      if (verb === 'POST') {
        if (!POST_PATHS.some((pattern) => pattern.test(pathname))) {
          throw new ProbePolicyError('probe_operation_not_allowed', `POST ${pathname} is not allowed in the probe.`);
        }
        if (url.search !== '') {
          throw new ProbePolicyError('probe_query_not_allowed', 'Probe writes do not accept query parameters.');
        }
        return;
      }

      throw new ProbePolicyError(
        'probe_operation_not_allowed',
        `${verb} is not allowed in the probe; only GET metadata and the named POST operations are allowed.`
      );
    }
  };
}

export interface ProbeOwnershipManifest {
  readonly probeRunId: string;
  readonly owner: string;
  readonly titlePrefix: string;
  readonly allowedDirectories: readonly string[];
  readonly allowedAgents: readonly string[];
  readonly sessions: string[];
  readonly sessionRecords: ProbeSessionRecord[];
}

export interface ProbeSessionRecord {
  readonly sessionId: string;
  readonly title: string;
  status: 'verified' | 'unverified';
  failure?: string;
}

export interface CreateProbeManifestInput {
  readonly probeRunId: string;
  readonly titlePrefix?: string;
  readonly allowedDirectories: readonly string[];
  readonly allowedAgents?: readonly string[];
}

export function createProbeOwnershipManifest(input: CreateProbeManifestInput): ProbeOwnershipManifest {
  if (input.probeRunId.trim() === '') {
    throw new ProbePolicyError('probe_run_id_required', 'A probeRunId is required.');
  }
  const allowedDirectories = input.allowedDirectories.map((directory) => {
    if (!path.isAbsolute(directory)) {
      throw new ProbePolicyError('probe_directory_not_absolute', `Probe directory '${directory}' must be absolute.`);
    }
    return path.resolve(directory);
  });
  return {
    probeRunId: input.probeRunId,
    owner: W02_PROBE_OWNER,
    titlePrefix: input.titlePrefix ?? `w02-f1-${input.probeRunId}`,
    allowedDirectories,
    allowedAgents: input.allowedAgents ?? ['probe-alpha'],
    sessions: [],
    sessionRecords: []
  };
}

export function assertAllowedDirectory(manifest: ProbeOwnershipManifest, directory: string): string {
  const resolved = path.resolve(directory);
  if (!manifest.allowedDirectories.includes(resolved)) {
    throw new ProbePolicyError(
      'probe_directory_not_owned',
      `Directory '${directory}' is not in this probe run's allowed list.`
    );
  }
  return resolved;
}

export function assertOwnedSession(manifest: ProbeOwnershipManifest, sessionId: string): void {
  if (!manifest.sessions.includes(sessionId)) {
    throw new ProbePolicyError(
      'probe_session_not_owned',
      `Session '${sessionId}' was not created by this probe run; historical sessions are read-only.`
    );
  }
}

export function assertSessionMetadata(manifest: ProbeOwnershipManifest, session: NativeSessionInfo): void {
  if (
    session.metadata?.probeRunId !== manifest.probeRunId ||
    session.metadata?.owner !== manifest.owner
  ) {
    throw new ProbePolicyError(
      'probe_metadata_mismatch',
      `Session '${session.id}' does not carry this probe run's ownership metadata.`
    );
  }
}

export function isExactProbeModel(model: NativeModelRef | undefined): boolean {
  return (
    model?.providerID === W02_PROBE_MODEL.providerID &&
    model.id === W02_PROBE_MODEL.id &&
    model.variant === W02_PROBE_MODEL.variant
  );
}

export function assertSessionReadback(
  manifest: ProbeOwnershipManifest,
  session: NativeSessionInfo,
  expected: {
    readonly sessionId: string;
    readonly title: string;
    readonly directory?: string;
  }
): void {
  if (session.id !== expected.sessionId) {
    throw new ProbePolicyError(
      'probe_session_id_mismatch',
      `Requested session '${expected.sessionId}' but native read-back returned '${session.id}'.`
    );
  }
  if (session.title !== expected.title) {
    throw new ProbePolicyError(
      'probe_title_mismatch',
      `Session '${session.id}' did not read back the probe-owned title '${expected.title}'.`
    );
  }
  if (!manifest.allowedDirectories.includes(path.resolve(session.location.directory))) {
    throw new ProbePolicyError(
      'probe_location_not_allowed',
      `Session '${session.id}' is outside this probe run's allowed directories.`
    );
  }
  if (expected.directory !== undefined && session.location.directory !== expected.directory) {
    throw new ProbePolicyError(
      'probe_location_mismatch',
      `Session '${session.id}' did not read back the requested directory '${expected.directory}'.`
    );
  }
  assertSessionMetadata(manifest, session);
  if (!isExactProbeModel(session.model)) {
    throw new ProbePolicyError(
      'probe_model_mismatch',
      `Session '${session.id}' did not read back the explicit Go/max model.`
    );
  }
}

export function assertIdleSession(session: NativeSessionInfo): void {
  const busy = session.time.busy;
  const idle = session.time.idle;
  if (busy !== undefined && (idle === undefined || idle < busy)) {
    throw new ProbePolicyError(
      'probe_session_not_idle',
      `Session '${session.id}' appears busy; refusing the probe operation.`
    );
  }
}

export function assertExplicitProbeModel(model: NativeModelRef | undefined): NativeModelRef {
  if (
    model === undefined ||
    model.providerID !== W02_PROBE_MODEL.providerID ||
    model.id !== W02_PROBE_MODEL.id ||
    model.variant !== W02_PROBE_MODEL.variant
  ) {
    throw new ProbePolicyError(
      'probe_model_required',
      'The probe requires the explicit opencode-go/deepseek-v4.1-flash#max reference; implicit default models are refused.'
    );
  }
  return W02_PROBE_MODEL;
}

export interface ModelReadiness {
  readonly ready: boolean;
  readonly reason?: string;
  readonly variants: readonly string[];
}

export function evaluateModelReadiness(models: readonly NativeModelInfo[]): ModelReadiness {
  const model = models.find(
    (candidate) =>
      candidate.providerID === W02_PROBE_MODEL.providerID && candidate.id === W02_PROBE_MODEL.id
  );
  if (!model) {
    return { ready: false, reason: 'go-route-not-listed', variants: [] };
  }
  const variants = model.variants.map((variant) => variant.id);
  if (model.status !== 'active' || model.enabled !== true) {
    return { ready: false, reason: 'go-route-not-enabled', variants };
  }
  if (!variants.includes(W02_PROBE_MODEL.variant ?? '')) {
    return { ready: false, reason: 'go-max-variant-missing', variants };
  }
  const maxVariant = model.variants.find((variant) => variant.id === W02_PROBE_MODEL.variant);
  if (maxVariant?.settings?.reasoningEffort !== 'max') {
    return { ready: false, reason: 'go-max-reasoning-mismatch', variants };
  }
  return { ready: true, variants };
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}
