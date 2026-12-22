import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

export type FederationEndpointKind = 'lan' | 'overlay_ip' | 'public' | 'loopback';

export interface FederationEndpoint {
  readonly kind: FederationEndpointKind;
  readonly url: string;
  readonly label?: string;
}

export interface FederationMachineIdentity {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string;
  readonly hostname: string;
  readonly platform: string;
  readonly endpoints: readonly FederationEndpoint[];
}

export interface FederationMachineSummary extends FederationMachineIdentity {
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly isSnapshot: boolean;
  readonly latencyMs: number | null;
  readonly lastSeenAt: string | null;
  readonly connectionKind: 'self' | 'direct' | 'tunnel' | 'snapshot' | 'offline';
}

export interface FederationChatSummary {
  readonly id: string;
  readonly sessionId: string;
  readonly title: string;
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly workspaceCwd: string | null;
  readonly profileId?: string;
  readonly baseProfileId?: string | null;
  readonly permissionMode?: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly turnCount: number;
  readonly running: boolean;
  readonly status: 'idle' | 'running';
  readonly parentChatId: string | null;
  readonly spaceId: string | null;
  readonly demandId: string | null;
  readonly subtopicId: string | null;
  readonly subtopic: string | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly repoRoot: string | null;
  readonly isWorktree: boolean;
  readonly roleKind: string | null;
  readonly unbound: boolean;
}

export interface FederationRuntimeInfo {
  readonly id: string;
  readonly label?: string;
  readonly installed: boolean;
  readonly version?: string;
  readonly healthy?: boolean;
  readonly issueReason?: string | null;
}

export interface FederationRoleAsset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly avatar?: string;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly skillSlugs: readonly string[];
  readonly mcpServerNames: readonly string[];
  readonly permissions?: Readonly<Record<string, unknown>>;
  readonly preferredRuntimeId?: string;
  readonly preferredModel?: string;
  readonly compaction?: Readonly<Record<string, unknown>>;
  readonly nativeAutoMemory?: string;
  readonly pluginIds?: readonly string[];
}

export interface FederationSkillAsset {
  readonly slug: string;
  readonly name?: string;
  readonly description?: string;
  readonly content: string;
  readonly extraFiles?: Readonly<Record<string, string>>;
}

export interface FederationCatalogAsset {
  readonly kind: 'role' | 'skill';
  readonly id: string;
  readonly hash: string;
  readonly archived?: boolean;
  readonly role?: FederationRoleAsset;
  readonly skill?: FederationSkillAsset;
}

export interface FederationCatalogSnapshot {
  readonly roles: readonly FederationCatalogAsset[];
  readonly skills: readonly FederationCatalogAsset[];
}

export interface FederationMachineSnapshot {
  readonly chats: readonly FederationChatSummary[];
  readonly runtimes: readonly FederationRuntimeInfo[];
  readonly catalog: FederationCatalogSnapshot;
}

export interface FederationCatalogMatrixInstance {
  readonly present: boolean;
  readonly hash: string | null;
  readonly state: 'present' | 'missing' | 'diverged';
  readonly archived?: boolean;
}

export interface FederationCatalogMatrixEntry {
  readonly kind: 'role' | 'skill';
  readonly id: string;
  readonly slug: string;
  readonly name?: string;
  readonly description?: string;
  readonly avatar?: string;
  readonly hash?: string;
  readonly hashes: Readonly<Record<string, string | null>>;
  readonly states: Readonly<Record<string, 'present' | 'missing' | 'diverged'>>;
  readonly machines: Readonly<Record<string, 'present' | 'missing' | 'diverged'>>;
  readonly instances: Readonly<Record<string, FederationCatalogMatrixInstance>>;
}

export interface FederationCatalogMatrix {
  readonly roles: readonly FederationCatalogMatrixEntry[];
  readonly skills: readonly FederationCatalogMatrixEntry[];
}

export interface FederationMachineStatus {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly isSnapshot: boolean;
  readonly hostname: string;
  readonly platform: string;
  readonly endpoints: readonly FederationEndpoint[];
  readonly latencyMs: number | null;
  readonly lastSeenAt: string | null;
  readonly connectionKind: 'self' | 'direct' | 'tunnel' | 'snapshot' | 'offline';
}

export interface FederationStatusResponse {
  readonly selfMachineId: string;
  readonly selfLabel: string;
  readonly isFederated: boolean;
  readonly machines: readonly FederationMachineStatus[];
}

export interface FederationPanoramaMachine {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string;
  readonly isSelf: boolean;
  readonly online: boolean;
  readonly isSnapshot: boolean;
  readonly hostname: string;
  readonly platform: string;
  readonly endpoints: readonly FederationEndpoint[];
  readonly latencyMs: number | null;
  readonly lastSeenAt: string | null;
  readonly chatsCount: number;
  readonly chatCount: number;
  readonly activeRunningCount: number;
  readonly runningCount: number;
  readonly runtimes: readonly string[];
  readonly runtimeDetails: readonly FederationRuntimeInfo[];
  readonly connectionKind: 'self' | 'direct' | 'tunnel' | 'snapshot' | 'offline';
}

export interface FederationPanoramaResponse {
  readonly generatedAt: string;
  readonly selfMachineId: string;
  readonly isFederated: boolean;
  readonly machines: readonly FederationPanoramaMachine[];
  readonly chatsByMachine: Readonly<Record<string, readonly FederationChatSummary[]>>;
  readonly catalogMatrix: FederationCatalogMatrix;
}

export interface FederationCatalogDistributeRequest {
  readonly kind: 'role' | 'skill';
  readonly ids: readonly string[];
  readonly targetMachineIds: readonly string[];
  readonly mode: 'create_only' | 'overwrite_confirmed';
}

export interface FederationDistributeItemResult {
  readonly kind: 'role' | 'skill';
  readonly id: string;
  readonly status:
    | 'created'
    | 'updated'
    | 'already_synced'
    | 'conflict'
    | 'unreachable'
    | 'missing_source'
    | 'forbidden';
  readonly hash?: string;
  readonly targetHash?: string | null;
  readonly message?: string;
  readonly dependency?: boolean;
}

export interface FederationDistributeTargetResult {
  readonly machineId: string;
  readonly machineLabel: string;
  readonly ok: boolean;
  readonly items: readonly FederationDistributeItemResult[];
}

export interface FederationDistributeResponse {
  readonly mode: 'create_only' | 'overwrite_confirmed';
  readonly kind: 'role' | 'skill';
  readonly results: readonly FederationDistributeTargetResult[];
}

export interface FederationPeerAccess {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string;
  readonly online: boolean;
  readonly endpoints: readonly FederationEndpoint[];
  readonly peerToken: string | null;
}

export interface FederationRegisterPeerInput {
  readonly machineId: string;
  readonly label: string;
  readonly alias?: string;
  readonly hostname?: string;
  readonly platform?: string;
  readonly endpoints: readonly FederationEndpoint[];
  readonly peerToken: string;
  readonly source?: string;
  readonly initiateTunnel?: boolean;
  readonly summary?: FederationMachineSnapshot;
}

export interface FederationProxyRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  readonly body?: Buffer | string | Readable | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly transport?: 'auto' | 'direct' | 'tunnel';
}

export interface FederationProxyResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Readable;
}

export interface FederationBridgePort {
  getSelfMachineId(): string;
  getSelfIdentity(): FederationMachineIdentity;
  registerPeer(input: FederationRegisterPeerInput): Promise<FederationMachineIdentity>;
  listPeers(): readonly FederationPeerAccess[];
  getPeer(machineId: string): FederationPeerAccess | null;
  authenticatePeerToken(token: string | undefined): string | null;
  requestPeer(machineId: string, request: FederationProxyRequest): Promise<FederationProxyResponse>;
  getTrafficPolicy?(): {
    readonly softSingleLimitBytes: number;
    readonly hardMonthlyLimitBytes: number;
  };
}

export interface FederationCatalogPort {
  buildLocalSnapshot(): Promise<FederationMachineSnapshot>;
  getAsset(kind: 'role' | 'skill', id: string): Promise<FederationCatalogAsset | null>;
  importAsset(
    asset: FederationCatalogAsset,
    mode: 'create' | 'overwrite'
  ): Promise<'created' | 'updated'>;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry));
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

export function computeRoleAssetHash(role: FederationRoleAsset): string {
  return sha256Hex(JSON.stringify(canonicalize(role)));
}

export function normalizeSkillMarkdown(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

export function computeSkillAssetHash(content: string): string {
  return sha256Hex(normalizeSkillMarkdown(content));
}

export function computeFederationAssetHash(
  kind: 'role' | 'skill',
  value: FederationRoleAsset | FederationSkillAsset
): string {
  if (kind === 'role') return computeRoleAssetHash(value as FederationRoleAsset);
  return computeSkillAssetHash((value as FederationSkillAsset).content);
}

export function normalizeFederationEndpoints(
  endpoints: readonly FederationEndpoint[] | undefined
): readonly FederationEndpoint[] {
  if (!Array.isArray(endpoints)) return [];
  const seen = new Set<string>();
  const result: FederationEndpoint[] = [];
  for (const raw of endpoints) {
    if (!raw || typeof raw !== 'object') continue;
    const urlRaw = typeof raw.url === 'string' ? raw.url.trim().replace(/\/+$/, '') : '';
    if (!urlRaw) continue;
    try {
      const parsed = new URL(urlRaw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    } catch {
      continue;
    }
    if (seen.has(urlRaw)) continue;
    seen.add(urlRaw);
    const kind: FederationEndpointKind =
      raw.kind === 'lan' ||
      raw.kind === 'overlay_ip' ||
      raw.kind === 'public' ||
      raw.kind === 'loopback'
        ? raw.kind
        : 'lan';
    result.push({
      kind,
      url: urlRaw,
      ...(typeof raw.label === 'string' && raw.label.trim().length > 0
        ? { label: raw.label.trim() }
        : {})
    });
  }
  return result;
}

function hasNonEmptyQueryParam(apiPath: string, keys: readonly string[]): boolean {
  const queryIndex = apiPath.indexOf('?');
  if (queryIndex === -1) return false;
  const params = new URLSearchParams(apiPath.slice(queryIndex + 1));
  for (const key of keys) {
    if (params.getAll(key).some((value) => value.trim().length > 0)) return true;
  }
  return false;
}

export function isBrowserSafeCliRoute(method: string, pathname: string): boolean {
  const upper = method.trim().toUpperCase();
  const path = pathname.split('?')[0] ?? pathname;
  if (upper === 'GET' && (path === '/api/cli/worktrees/peer-bindings' || path === '/api/cli/worktrees/peers')) {
    return true;
  }
  if (
    upper === 'POST' &&
    (path === '/api/cli/worktrees/archive-branch' ||
      path === '/api/cli/worktrees/recall-branch' ||
      path === '/api/cli/orchestration/presence' ||
      path === '/api/cli/orchestration/inbox/flush')
  ) {
    return true;
  }
  if (upper === 'GET' && path === '/api/cli/orchestration/inbox') return true;
  return false;
}

export function isFederationHostActionPath(apiPath: string, method?: string): boolean {
  const pathname = apiPath.split('?')[0] ?? apiPath;
  if (!pathname.startsWith('/api/') && pathname !== '/api') return true;
  const upper = (method ?? '').trim().toUpperCase();
  const matches = (...methods: readonly string[]): boolean =>
    upper.length === 0 || methods.includes(upper);
  if (/^\/api\/remote(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/cli(?:\/|$)/.test(pathname)) {
    return !isBrowserSafeCliRoute(upper, pathname);
  }
  if (/^\/api\/workspace-terminals(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/chats\/[^/]+\/(?:shell|shell-commands|terminals)(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/chats\/[^/]+\/workspace\/open-local(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/system\/pick-path(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/workspace\/open-local(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/federation\/machines(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/federation\/catalog\/distribute(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/peer-transfer\/join(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/runtimes\/?$/.test(pathname) && matches('POST')) return true;
  if (
    /^\/api\/runtimes\/[^/]+\/binary-path\/?$/.test(pathname) &&
    matches('PUT')
  ) {
    return true;
  }
  if (/^\/api\/runtimes\/[^/]+\/update\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/runtimes\/updates\/batch\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/skills\/import-host\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/skills\/import-directory\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/mcp\/import-host\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/mcp\/probe\/?$/.test(pathname) && matches('POST')) return true;
  if (
    /^\/api\/resources\/mcp(?::|%3A)/i.test(pathname) &&
    matches('PUT', 'POST', 'DELETE')
  ) {
    return true;
  }
  if (/^\/api\/credentials\/?$/.test(pathname) && matches('POST')) return true;
  if (/^\/api\/credentials\/[^/]+\/secret\/?$/.test(pathname) && matches('PUT')) {
    return true;
  }
  if (/^\/api\/credentials\/[^/]+\/revoke\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/runtimes\/update-jobs\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (
    /^\/api\/connections\/secrets\/[^/]+\/?$/.test(pathname) &&
    matches('PUT', 'DELETE')
  ) {
    return true;
  }
  if (
    /^\/api\/connections\/mcps(?:\/[^/]+)?\/?$/.test(pathname) &&
    matches('POST', 'PUT', 'DELETE')
  ) {
    return true;
  }
  if (pathname.startsWith('/api/connections/mcps/probe') && matches('POST')) {
    return true;
  }
  if (/^\/api\/skills-host\/import\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/skills\/[^/]+\/update\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (/^\/api\/skills\/updates\/batch\/?$/.test(pathname) && matches('POST')) {
    return true;
  }
  if (
    (/^\/api\/skills-host\/discover\/?$/.test(pathname) ||
      /^\/api\/connections\/mcps-host\/discover\/?$/.test(pathname)) &&
    hasNonEmptyQueryParam(apiPath, ['directories', 'sources', 'homeDir'])
  ) {
    return true;
  }
  return false;
}

export function isFederationProxyForbiddenPath(apiPath: string, method?: string): boolean {
  if (isFederationHostActionPath(apiPath, method)) return true;
  const pathname = apiPath.split('?')[0] ?? apiPath;
  if (/^\/api\/federation\/(?:peer|catalog\/distribute)(?:\/|$)/.test(pathname)) return true;
  if (/^\/api\/peer-transfer\/peer(?:\/|$)/.test(pathname)) return true;
  return false;
}
