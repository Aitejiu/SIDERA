import { createHash, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  type WriteStream,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import type { CatalogModule, ResourceRef, ResourceSummary, RoleSummary } from '@sidera/catalog';
import type { ChatModule } from '@sidera/chat';
import {
  validateSkillPackage,
  type ExecutionPermissionMode,
  type RuntimeModule
} from '@sidera/runtime';

import type { DispatchCoordinator } from '../cli/dispatch-coordinator.js';
import type { UiEventBus } from '../cli/ui-events.js';
import type { MemoryConnectionService } from '../memory/connections.js';
import type { RemoteAccessManager } from '../remote-access/index.js';
import {
  advanceMountedRoles,
  normalizeSkillSlug,
  resourceManageContext
} from '../skill-updater.js';
import type { TaskSpaceCoordinator } from '../task-space/index.js';
import {
  WorkspaceInspectorError,
  inspectChatWorkspace,
  resolveChatAuthorizedTarget,
  verifyResolvedChatTargetIdentity,
  type PinnedAuthorizedRoot
} from '../workspace-inspector.js';
import type { WorkspaceRootRegistry } from '../workspace-root-registry.js';
import {
  FEDERATION_HOP_TOKEN_HEADER,
  FEDERATION_PROTOCOL_VERSION,
  FEDERATION_UPGRADE_PROTOCOL,
  FederationFrameDecoder,
  MAX_SNAPSHOT_BYTES,
  computeRoleDefinitionFingerprint,
  normalizeRoleNameForAsset,
  normalizeSkillSlugForAsset,
  writeFederationFrame,
  type AssetApplyOutcome,
  type AssetApplyRequest,
  type DistributableAssetExport,
  type DistributableBoundSkill,
  type FederatedAuthMode,
  type FederationFrame,
  type FederationMachineSnapshot,
  type FederationPanorama,
  type PortableCatalogBundle,
  type PortableRoleBundle,
  type PortableSkillPackageBundle
} from './protocol.js';
import {
  PeerTransportSelector,
  collectLocalPeerEndpoints,
  importP2PPublicKey,
  type DirectTransferRoute,
  type PeerEndpointCandidate
} from './transport.js';

export const UPLINK_CONFIG_FILENAME = 'federation-uplink.json';
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000] as const;
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
const SNAPSHOT_THROTTLE_MS = 3_000;
const TUNNEL_HANDSHAKE_TIMEOUT_MS = 15_000;

const SENSITIVE_HOME_RELATIVE_PATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.aliyun',
  '.config/gcloud',
  '.netrc',
  '.npmrc',
  '.pypirc',
  'Library/Keychains',
  'Library/Application Support/SIDERA'
] as const;

export interface PersistedUplinkConfig {
  readonly hubUrl: string;
  readonly machineToken: string;
  readonly hubMachineId: string;
  readonly hubMachineLabel: string;
  readonly enabled: boolean;
  readonly enrolledAt: string;
}

export interface UplinkPublicStatus {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly hubUrl: string | null;
  readonly hubMachineId: string | null;
  readonly hubMachineLabel: string | null;
  readonly lastConnectedAt: string | null;
  readonly lastError: string | null;
}

export interface FederationLocalDeps {
  readonly app: FastifyInstance;
  readonly dataDir: string;
  readonly chat: ChatModule;
  readonly catalog: CatalogModule;
  readonly runtime: RuntimeModule;
  readonly uiEvents: UiEventBus;
  readonly workspaceRoots: WorkspaceRootRegistry;
  readonly taskSpaceCoordinator?: TaskSpaceCoordinator;
  readonly dispatchCoordinator?: DispatchCoordinator;
  readonly memoryConnections?: MemoryConnectionService;
  readonly remoteAccess: RemoteAccessManager;
  readonly federatedInternalSecret: string;
  readonly transportSelector: PeerTransportSelector;
  readonly endpointProvider?: (listenPort: number) => readonly PeerEndpointCandidate[];
  readonly now?: () => Date;
}

export type SourceFilePrepared =
  | {
      readonly ok: true;
      readonly resolvedPath: string;
      readonly fileName: string;
      readonly sizeBytes: number;
      readonly sha256: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
    };

export type ReceiveInboxOutcome =
  | {
      readonly ok: true;
      readonly savedPath: string;
      readonly sizeBytes: number;
      readonly sha256: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: number;
      readonly error: string;
      readonly message: string;
    };

function noFollowReadFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0) |
    fsConstants.O_NOFOLLOW
  );
}

function noFollowDirFlags(): number {
  return (
    fsConstants.O_RDONLY |
    fsConstants.O_DIRECTORY |
    fsConstants.O_NOFOLLOW
  );
}

function isWithinPinnedRoot(rootCanonical: string, candidate: string): boolean {
  const normalizedRoot = rootCanonical.endsWith(path.sep) ? rootCanonical : `${rootCanonical}${path.sep}`;
  return candidate === rootCanonical || candidate.startsWith(normalizedRoot);
}

function realpathIfExists(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

function collectCandidatePaths(rawOrResolved: string): string[] {
  const out = new Set<string>();
  const resolved = path.resolve(rawOrResolved);
  out.add(resolved);
  const realLeaf = realpathIfExists(resolved);
  if (realLeaf !== undefined) {
    out.add(realLeaf);
  } else {
    const parentReal = realpathIfExists(path.dirname(resolved));
    if (parentReal !== undefined) {
      out.add(path.join(parentReal, path.basename(resolved)));
    }
  }
  return [...out];
}

function hasForbiddenDotGitSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((seg) => seg === '.git');
}

function assertSafeTransferSourcePath(deps: FederationLocalDeps, rawOrResolvedPath: string): void {
  if (hasForbiddenDotGitSegment(rawOrResolvedPath)) {
    throw new WorkspaceInspectorError(
      403,
      'project_not_authorized',
      'Source path inside .git directory is not permitted.'
    );
  }

  const candidatePaths = path.isAbsolute(rawOrResolvedPath)
    ? collectCandidatePaths(rawOrResolvedPath)
    : [];
  if (candidatePaths.length === 0) return;

  for (const candidate of candidatePaths) {
    if (hasForbiddenDotGitSegment(candidate)) {
      throw new WorkspaceInspectorError(
        403,
        'project_not_authorized',
        'Source path inside .git directory is not permitted.'
      );
    }
  }

  const forbiddenRoots = new Set<string>(collectCandidatePaths(deps.dataDir));
  const homeRoots = collectCandidatePaths(os.homedir());
  for (const homeRoot of homeRoots) {
    for (const rel of SENSITIVE_HOME_RELATIVE_PATHS) {
      forbiddenRoots.add(path.resolve(homeRoot, rel));
    }
  }

  for (const candidate of candidatePaths) {
    for (const forbidden of forbiddenRoots) {
      if (isWithinPinnedRoot(forbidden, candidate)) {
        throw new WorkspaceInspectorError(
          403,
          'project_not_authorized',
          'Source path inside sensitive directory or server dataDir is not permitted.'
        );
      }
    }
  }
}

function mapSourceFsError(error: unknown): {
  readonly ok: false;
  readonly statusCode: number;
  readonly error: string;
  readonly message: string;
} {
  if (error instanceof WorkspaceInspectorError) {
    return {
      ok: false,
      statusCode: error.status,
      error: error.code,
      message: error.message
    };
  }
  const code = (error as { code?: string }).code;
  if (code === 'chat_not_found') {
    return {
      ok: false,
      statusCode: 404,
      error: 'chat_not_found',
      message: error instanceof Error ? error.message : 'Chat not found.'
    };
  }
  if (code === 'ENOENT') {
    return {
      ok: false,
      statusCode: 404,
      error: 'workspace_path_not_found',
      message: 'Source file does not exist.'
    };
  }
  if (code === 'ELOOP') {
    return {
      ok: false,
      statusCode: 403,
      error: 'workspace_symlink_refused',
      message: 'Symbolic links are not permitted.'
    };
  }
  return {
    ok: false,
    statusCode: 403,
    error: 'source_file_unavailable',
    message: error instanceof Error ? error.message : 'Failed to access source file.'
  };
}

function validateAndOpenNonSymlinkInsidePinnedRoots(
  rawPath: string,
  pinnedRoots: readonly PinnedAuthorizedRoot[]
): { readonly resolvedPath: string; readonly fd: number; readonly sizeBytes: number } {
  if (
    rawPath === '' ||
    !path.isAbsolute(rawPath) ||
    rawPath.includes('\0') ||
    rawPath.includes('\\')
  ) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_path_invalid',
      'sourcePath must be an absolute POSIX path without traversal segments.'
    );
  }
  const rawSegments = rawPath.split('/');
  if (rawSegments.some((segment) => segment === '.' || segment === '..')) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_path_invalid',
      'sourcePath must not contain "." or ".." segments.'
    );
  }
  const normalizedPath = path.posix.normalize(rawPath);
  let matchingRoot: PinnedAuthorizedRoot | undefined;
  let matchedPrefix = '';
  for (const root of pinnedRoots) {
    const prefixes =
      root.resolvedPath === undefined
        ? [root.canonicalPath]
        : [root.canonicalPath, root.resolvedPath];
    for (const prefix of prefixes) {
      if (isWithinPinnedRoot(prefix, normalizedPath) && prefix.length > matchedPrefix.length) {
        matchingRoot = root;
        matchedPrefix = prefix;
      }
    }
  }

  if (matchingRoot === undefined) {
    throw new WorkspaceInspectorError(
      403,
      'project_not_authorized',
      'sourcePath is outside authorized workspace roots.'
    );
  }

  // Re-verify pinned root identity.
  const rootStat = lstatSync(matchingRoot.canonicalPath);
  if (
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory() ||
    rootStat.dev !== matchingRoot.dev ||
    rootStat.ino !== matchingRoot.ino
  ) {
    throw new WorkspaceInspectorError(
      403,
      'workspace_symlink_refused',
      'Authorized workspace root identity is invalid.'
    );
  }

  const relative = path.posix.relative(matchedPrefix, normalizedPath);
  if (relative === '' || relative.startsWith('..')) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_path_invalid',
      'sourcePath must reference a file inside an authorized workspace root.'
    );
  }

  const segments = relative.split('/').filter((s) => s !== '');
  let cursor = matchingRoot.canonicalPath;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    cursor = path.join(cursor, seg);
    const isLast = i === segments.length - 1;
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        throw new WorkspaceInspectorError(
          404,
          'workspace_path_not_found',
          'Source file does not exist.'
        );
      }
      throw new WorkspaceInspectorError(403, 'workspace_symlink_refused', 'Cannot stat source path.');
    }
    if (st.isSymbolicLink()) {
      throw new WorkspaceInspectorError(
        403,
        'workspace_symlink_refused',
        'Symbolic links are not permitted in transfer source paths.'
      );
    }
    if (isLast) {
      if (!st.isFile()) {
        throw new WorkspaceInspectorError(
          400,
          'workspace_path_invalid',
          'sourcePath must reference a regular file.'
        );
      }
      const fd = openSync(cursor, noFollowReadFlags());
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile() || fdStat.dev !== st.dev || fdStat.ino !== st.ino) {
        closeSync(fd);
        throw new WorkspaceInspectorError(403, 'workspace_symlink_refused', 'Source file changed.');
      }
      const canonicalLeaf = realpathSync(cursor);
      if (!isWithinPinnedRoot(matchingRoot.canonicalPath, canonicalLeaf)) {
        closeSync(fd);
        throw new WorkspaceInspectorError(403, 'project_not_authorized', 'Source path escaped root.');
      }
      return { resolvedPath: canonicalLeaf, fd, sizeBytes: fdStat.size };
    }
    if (!st.isDirectory()) {
      throw new WorkspaceInspectorError(400, 'workspace_path_invalid', 'Invalid source directory.');
    }
    const dirFd = openSync(cursor, noFollowDirFlags());
    closeSync(dirFd);
  }

  throw new WorkspaceInspectorError(400, 'workspace_path_invalid', 'Invalid sourcePath.');
}

async function computeFileDigestFromFd(fd: number): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream('', { fd, autoClose: false, start: 0, highWaterMark: 64 * 1024 });
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function prepareAuthorizedSourceFile(
  deps: FederationLocalDeps,
  input: { readonly sourceChatId?: string; readonly sourcePath: string }
): Promise<SourceFilePrepared> {
  let fd: number | undefined;
  try {
    assertSafeTransferSourcePath(deps, input.sourcePath);
    let resolvedPath: string;
    let sizeBytes: number;
    if (input.sourceChatId !== undefined) {
      const target = await resolveChatAuthorizedTarget(
        deps.chat.service,
        input.sourceChatId,
        input.sourcePath,
        deps.workspaceRoots.getAuthorizedRoots(),
        { requireFile: true }
      );
      verifyResolvedChatTargetIdentity(target);
      if (target.isDirectory) {
        return {
          ok: false,
          statusCode: 400,
          error: 'workspace_path_invalid',
          message: 'sourcePath must reference a regular file.'
        };
      }
      assertSafeTransferSourcePath(deps, target.targetPath);
      fd = openSync(target.targetPath, noFollowReadFlags());
      const st = fstatSync(fd);
      if (!st.isFile()) {
        return {
          ok: false,
          statusCode: 400,
          error: 'workspace_path_invalid',
          message: 'sourcePath must reference a regular file.'
        };
      }
      resolvedPath = target.targetPath;
      sizeBytes = st.size;
    } else {
      const opened = validateAndOpenNonSymlinkInsidePinnedRoots(
        input.sourcePath,
        deps.workspaceRoots.getAuthorizedRoots().pinnedRoots
      );
      fd = opened.fd;
      resolvedPath = opened.resolvedPath;
      sizeBytes = opened.sizeBytes;
      assertSafeTransferSourcePath(deps, resolvedPath);
    }
    const sha256 = await computeFileDigestFromFd(fd);
    return {
      ok: true,
      resolvedPath,
      fileName: path.basename(resolvedPath),
      sizeBytes,
      sha256
    };
  } catch (error) {
    return mapSourceFsError(error);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

export async function openAuthorizedSourceStream(
  deps: FederationLocalDeps,
  input: { readonly sourceChatId?: string; readonly sourcePath: string }
): Promise<
  | { readonly ok: true; readonly stream: Readable; readonly sizeBytes: number; readonly sha256: string; readonly fileName: string }
  | { readonly ok: false; readonly statusCode: number; readonly error: string; readonly message: string }
> {
  const prepared = await prepareAuthorizedSourceFile(deps, input);
  if (!prepared.ok) return prepared;
  let fd: number | undefined;
  try {
    assertSafeTransferSourcePath(deps, prepared.resolvedPath);
    fd = openSync(prepared.resolvedPath, noFollowReadFlags());
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      fd = undefined;
      return {
        ok: false,
        statusCode: 400,
        error: 'workspace_path_invalid',
        message: 'sourcePath must reference a regular file.'
      };
    }
    const ownedFd = fd;
    fd = undefined;
    const stream = createReadStream('', { fd: ownedFd, autoClose: true, highWaterMark: 64 * 1024 });
    return {
      ok: true,
      stream,
      sizeBytes: prepared.sizeBytes,
      sha256: prepared.sha256,
      fileName: prepared.fileName
    };
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
    return mapSourceFsError(error);
  }
}

export function writeStreamChunk(ws: WriteStream, buf: Buffer): Promise<void> {
  if (ws.write(buf)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      ws.off('drain', onDrain);
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error('Destination stream closed before drain.'));
    };
    ws.once('drain', onDrain);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
}

export function finishWriteStream(ws: WriteStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      ws.off('finish', onFinish);
      ws.off('error', onError);
    };
    const onFinish = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    ws.once('finish', onFinish);
    ws.once('error', onError);
    ws.end();
  });
}

export function sanitizeInboxSegment(raw: string, fallback: string): string {
  const normalized = raw.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\.\.+/g, '_')
    .replace(/[/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 120);
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned;
}

export function isTraversalFilename(raw: string): boolean {
  if (raw === '' || raw.includes('\0') || raw.includes('/') || raw.includes('\\')) {
    return true;
  }
  return raw === '.' || raw === '..' || raw.includes('..');
}

function ensureSafeDirectory(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory inbox path: ${dirPath}`);
  }
}

function buildSuffixedFileName(fileName: string, index: number): string {
  if (index === 0) return fileName;
  const parsed = path.posix.parse(fileName);
  const suffix = `-${index}`;
  const stem = parsed.name.slice(0, Math.max(1, 120 - parsed.ext.length - suffix.length));
  return `${stem}${suffix}${parsed.ext}`;
}

export async function receiveInboxFileStream(
  deps: FederationLocalDeps,
  input: {
    readonly fromLabel: string;
    readonly fileName: string;
    readonly expectedSizeBytes?: number;
    readonly expectedSha256?: string;
    readonly stream: AsyncIterable<Uint8Array>;
    readonly maxBytes?: number;
  }
): Promise<ReceiveInboxOutcome> {
  const now = deps.now?.() ?? new Date();
  const dateFolder = now.toISOString().slice(0, 10);
  const safeFromLabel = sanitizeInboxSegment(input.fromLabel, 'peer');
  const safeFileName = sanitizeInboxSegment(input.fileName, 'file.bin');

  const inboxRoot = path.join(path.resolve(deps.dataDir), 'inbox');
  const stagingRoot = path.join(inboxRoot, '.staging');
  const senderDir = path.join(inboxRoot, safeFromLabel);
  const dayDir = path.join(senderDir, dateFolder);

  try {
    ensureSafeDirectory(inboxRoot);
    ensureSafeDirectory(stagingRoot);
    ensureSafeDirectory(senderDir);
    ensureSafeDirectory(dayDir);
  } catch (error) {
    return {
      ok: false,
      statusCode: 500,
      error: 'inbox_directory_unsafe',
      message: error instanceof Error ? error.message : 'Inbox directory is unsafe.'
    };
  }

  const tempPath = path.join(stagingRoot, `${randomUUID()}.tmp`);
  let tempFd: number | undefined;
  let ws: WriteStream | undefined;
  let streamFinished = false;
  let totalBytes = 0;
  const hash = createHash('sha256');

  try {
    tempFd = openSync(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    ws = createWriteStream('', { fd: tempFd, autoClose: true });
    tempFd = undefined;

    for await (const rawChunk of input.stream) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalBytes += buf.byteLength;
      if (input.maxBytes !== undefined && totalBytes > input.maxBytes) {
        return {
          ok: false,
          statusCode: 413,
          error: 'payload_too_large',
          message: 'Transferred file exceeded maximum allowed size.'
        };
      }
      if (input.expectedSizeBytes !== undefined && totalBytes > input.expectedSizeBytes) {
        return {
          ok: false,
          statusCode: 400,
          error: 'p2p_payload_mismatch',
          message: 'Transferred byte count exceeded ticket sizeBytes.'
        };
      }
      hash.update(buf);
      await writeStreamChunk(ws, buf);
    }

    await finishWriteStream(ws);
    streamFinished = true;

    const actualSha = hash.digest('hex');
    if (input.expectedSizeBytes !== undefined && totalBytes !== input.expectedSizeBytes) {
      return {
        ok: false,
        statusCode: 400,
        error: 'p2p_payload_mismatch',
        message: `Expected ${input.expectedSizeBytes} bytes but received ${totalBytes}.`
      };
    }
    if (input.expectedSha256 !== undefined && actualSha !== input.expectedSha256.toLowerCase()) {
      return {
        ok: false,
        statusCode: 400,
        error: 'p2p_payload_mismatch',
        message: 'Transferred file SHA-256 checksum mismatch.'
      };
    }

    // Atomically claim non-colliding file path inside dayDir.
    let finalPath: string | undefined;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      const candidateName = buildSuffixedFileName(safeFileName, attempt);
      const candidatePath = path.join(dayDir, candidateName);
      try {
        linkSync(tempPath, candidatePath);
        chmodSync(candidatePath, 0o600);
        finalPath = candidatePath;
        break;
      } catch (error) {
        if ((error as { code?: string }).code === 'EEXIST') {
          continue;
        }
        throw error;
      }
    }
    if (finalPath === undefined) {
      return {
        ok: false,
        statusCode: 500,
        error: 'inbox_name_exhausted',
        message: 'Could not allocate unique destination filename.'
      };
    }
    const resolvedFinal = realpathSync(finalPath);
    const resolvedDayDir = realpathSync(dayDir);
    if (!isWithinPinnedRoot(resolvedDayDir, resolvedFinal)) {
      try {
        unlinkSync(finalPath);
      } catch {
        // Ignore cleanup failure.
      }
      return {
        ok: false,
        statusCode: 403,
        error: 'inbox_path_escaped',
        message: 'Destination path escaped inbox directory.'
      };
    }

    return {
      ok: true,
      savedPath: resolvedFinal,
      sizeBytes: totalBytes,
      sha256: actualSha
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 500,
      error: 'p2p_receive_failed',
      message: error instanceof Error ? error.message : 'Failed to store transferred file.'
    };
  } finally {
    if (ws !== undefined && !streamFinished && !ws.destroyed) {
      ws.destroy();
    }
    if (tempFd !== undefined) {
      try {
        closeSync(tempFd);
      } catch {
        // Ignore close failure.
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Ignore staging cleanup failure.
    }
  }
}

export async function exportPortableCatalogBundle(
  deps: FederationLocalDeps,
  input: { readonly skillIds: readonly string[]; readonly roleIds: readonly string[] }
): Promise<
  | { readonly ok: true; readonly bundle: PortableCatalogBundle }
  | { readonly ok: false; readonly statusCode: number; readonly error: string; readonly message: string }
> {
  try {
    const allResources = await deps.catalog.service.listResources({ includeArchived: false });
    const resourceById = new Map(allResources.map((r) => [r.resourceId, r]));
    const skills: PortableSkillPackageBundle[] = [];
    const seenSkillIds = new Set<string>();

    for (const skillId of input.skillIds) {
      if (seenSkillIds.has(skillId)) continue;
      seenSkillIds.add(skillId);
      const resource = await deps.catalog.service.getResource({ resourceId: skillId });
      if (resource.archived || resource.kind !== 'skill') {
        return {
          ok: false,
          statusCode: 400,
          error: 'invalid_skill_resource',
          message: `Resource '${skillId}' is not an active skill.`
        };
      }
      const pkg = await deps.catalog.service.readResourcePackage(
        { resourceId: resource.resourceId, revision: resource.revision },
        resourceManageContext(resource)
      );
      if (!('manifest' in pkg) || pkg.manifest.format !== 'sidera-skill-v1') {
        return {
          ok: false,
          statusCode: 400,
          error: 'unsupported_skill_format',
          message: `Skill '${resource.name}' is not in sidera-skill-v1 format.`
        };
      }
      const rawSlug =
        typeof resource.configuration.skillSlug === 'string' &&
        resource.configuration.skillSlug.trim() !== ''
          ? resource.configuration.skillSlug
          : normalizeSkillSlug(resource.name) || resource.name;
      skills.push({
        sourceResourceId: resource.resourceId,
        name: resource.name,
        skillSlug: rawSlug,
        description: resource.description,
        packageHash: pkg.manifest.packageHash,
        packageInput: {
          format: 'sidera-skill-v1',
          files: pkg.files.map((file) => ({
            path: file.path,
            encoding: file.encoding,
            content: file.content
          }))
        }
      });
    }

    const roles: PortableRoleBundle[] = [];
    const seenRoleIds = new Set<string>();
    for (const roleId of input.roleIds) {
      if (seenRoleIds.has(roleId)) continue;
      seenRoleIds.add(roleId);
      const role = await deps.catalog.service.getRole({ roleId });
      if (role.archived) {
        return {
          ok: false,
          statusCode: 400,
          error: 'role_archived',
          message: `Role '${role.name}' is archived.`
        };
      }
      const boundSkillSlugs: string[] = [];
      for (const ref of role.resources) {
        const res = resourceById.get(ref.resourceId);
        if (res === undefined || res.kind !== 'skill' || res.archived) continue;
        const slug =
          typeof res.configuration.skillSlug === 'string' &&
          res.configuration.skillSlug.trim() !== ''
            ? res.configuration.skillSlug
            : normalizeSkillSlug(res.name) || res.name;
        if (!boundSkillSlugs.includes(slug)) boundSkillSlugs.push(slug);
      }
      roles.push({
        sourceRoleId: role.roleId,
        name: role.name,
        description: role.description,
        instructions: role.instructions,
        ...(role.avatar === undefined ? {} : { avatar: role.avatar }),
        ...(role.permissionMode === undefined ? {} : { permissionMode: role.permissionMode }),
        boundSkillSlugs
      });
    }

    return { ok: true, bundle: { skills, roles } };
  } catch (error) {
    const code = (error as { code?: string }).code;
    const statusCode =
      code === 'resource_not_found' || code === 'role_not_found' ? 404 : 400;
    return {
      ok: false,
      statusCode,
      error: code ?? 'catalog_export_failed',
      message: error instanceof Error ? error.message : 'Failed to export catalog items.'
    };
  }
}

function findMatchingSkillResource(
  resources: readonly ResourceSummary[],
  skillSlug: string,
  name: string
): ResourceSummary | undefined {
  const normalizedNameSlug = normalizeSkillSlug(name);
  return resources
    .filter((r) => !r.archived && r.kind === 'skill')
    .find(
      (r) =>
        r.configuration.skillSlug === skillSlug ||
        r.name === name ||
        (normalizedNameSlug !== '' && normalizeSkillSlug(r.name) === normalizedNameSlug)
    );
}

async function resolveTargetDefaultRuntimeConfigId(
  deps: FederationLocalDeps
): Promise<string | undefined> {
  const configs = await deps.catalog.service.listRuntimeConfigs({ includeArchived: false });
  const runnableConfig = configs.find((c) => c.runnable);
  if (runnableConfig !== undefined) return runnableConfig.runtimeConfigId;
  if (configs.length > 0 && configs[0]!.runtimeId !== undefined) {
    return configs[0]!.runtimeConfigId;
  }

  if (deps.runtime.availability.installations !== 'available') {
    return undefined;
  }
  const [installations, preferences] = await Promise.all([
    deps.runtime.installations.list(),
    deps.runtime.installations.getPreferences()
  ]);
  if (installations.length === 0) return undefined;

  const preferredId = Object.values(preferences).find((id) =>
    installations.some((inst) => inst.runtimeId === id)
  );
  const selected =
    (preferredId !== undefined
      ? installations.find((inst) => inst.runtimeId === preferredId)
      : undefined) ?? installations[0]!;

  const created = await deps.catalog.service.createRuntimeConfig({
    name: `Default (${selected.kind})`,
    description: 'Auto-provisioned default runtime configuration for synced federated roles.',
    runtimeId: selected.runtimeId
  });
  return created.runtimeConfigId;
}

export async function importPortableCatalogBundle(
  deps: FederationLocalDeps,
  bundle: PortableCatalogBundle
): Promise<
  | {
      readonly ok: true;
      readonly syncedSkills: number;
      readonly syncedRoles: number;
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly statusCode: number; readonly error: string; readonly message: string }
> {
  try {
    let existingResources = await deps.catalog.service.listResources({ includeArchived: false });
    const advancedRevisions = new Map<string, number>();
    const warnings: string[] = [];
    let syncedSkills = 0;

    for (const skill of bundle.skills) {
      validateSkillPackage(skill.packageInput);
      const matched = findMatchingSkillResource(
        existingResources,
        skill.skillSlug,
        skill.name
      );
      if (matched !== undefined) {
        const currentHash =
          matched.package !== undefined && 'packageHash' in matched.package
            ? matched.package.packageHash
            : undefined;
        let current = matched;
        const needsConfigUpdate =
          current.description !== skill.description ||
          current.configuration.skillSlug !== skill.skillSlug;
        if (needsConfigUpdate) {
          current = await deps.catalog.service.updateResource(
            current.resourceId,
            current.revision,
            {
              ...(current.description === skill.description
                ? {}
                : { description: skill.description }),
              configuration: {
                ...current.configuration,
                skillSlug: skill.skillSlug,
                importedFromFederation: true
              }
            }
          );
        }
        if (currentHash !== skill.packageHash) {
          const saved = await deps.catalog.service.saveResourcePackage(
            current.resourceId,
            current.revision,
            resourceManageContext(current),
            skill.packageInput
          );
          advancedRevisions.set(saved.resourceId, saved.revision);
        }
        syncedSkills += 1;
      } else {
        const created = await deps.catalog.service.createResource({
          kind: 'skill',
          name: skill.name,
          description: skill.description,
          ownership: { kind: 'shared' },
          configuration: {
            skillSlug: skill.skillSlug,
            importedFromFederation: true
          }
        });
        await deps.catalog.service.saveResourcePackage(
          created.resourceId,
          created.revision,
          resourceManageContext(created),
          skill.packageInput
        );
        syncedSkills += 1;
      }
    }

    if (advancedRevisions.size > 0) {
      await advanceMountedRoles(deps.catalog, advancedRevisions);
    }

    existingResources = await deps.catalog.service.listResources({ includeArchived: false });
    const existingRoles = await deps.catalog.service.listRoles({ includeArchived: false });
    let defaultRuntimeConfigId: string | undefined;
    let resolvedRuntimeChecked = false;
    let syncedRoles = 0;

    for (const roleSpec of bundle.roles) {
      const resolvedSkillRefs: ResourceRef[] = [];
      for (const slug of roleSpec.boundSkillSlugs) {
        const res = findMatchingSkillResource(existingResources, slug, slug);
        if (res !== undefined) {
          resolvedSkillRefs.push({ resourceId: res.resourceId, revision: res.revision });
        } else {
          warnings.push(`Role '${roleSpec.name}' referenced skill '${slug}' which is not present on target machine.`);
        }
      }

      const existingRole: RoleSummary | undefined = existingRoles.find(
        (r) => r.name.trim() === roleSpec.name.trim()
      );
      if (existingRole !== undefined) {
        const mergedRefs = new Map<string, ResourceRef>();
        for (const ref of existingRole.resources) {
          const res = existingResources.find((r) => r.resourceId === ref.resourceId);
          if (res !== undefined && res.kind !== 'skill') {
            mergedRefs.set(ref.resourceId, ref);
          }
        }
        for (const ref of resolvedSkillRefs) {
          mergedRefs.set(ref.resourceId, ref);
        }
        await deps.catalog.service.updateRole(existingRole.roleId, existingRole.revision, {
          description: roleSpec.description,
          instructions: roleSpec.instructions,
          avatar: roleSpec.avatar ?? null,
          ...(roleSpec.permissionMode === undefined
            ? {}
            : { permissionMode: roleSpec.permissionMode as ExecutionPermissionMode }),
          resources: [...mergedRefs.values()]
        });
        syncedRoles += 1;
      } else {
        if (!resolvedRuntimeChecked) {
          defaultRuntimeConfigId = await resolveTargetDefaultRuntimeConfigId(deps);
          resolvedRuntimeChecked = true;
        }
        if (defaultRuntimeConfigId === undefined) {
          warnings.push(
            `Target machine has no installed runtime; role '${roleSpec.name}' synced without a bound RuntimeConfig.`
          );
        }
        await deps.catalog.service.createRole({
          name: roleSpec.name,
          description: roleSpec.description,
          instructions: roleSpec.instructions,
          ...(defaultRuntimeConfigId === undefined
            ? {}
            : { runtimeConfigId: defaultRuntimeConfigId }),
          ...(roleSpec.avatar === undefined ? {} : { avatar: roleSpec.avatar }),
          ...(roleSpec.permissionMode === undefined
            ? {}
            : { permissionMode: roleSpec.permissionMode as ExecutionPermissionMode }),
          resources: resolvedSkillRefs
        });
        syncedRoles += 1;
      }
    }

    if (syncedSkills > 0) {
      deps.uiEvents.publish({ type: 'catalog.changed', resource: 'resources' });
    }
    if (syncedRoles > 0) {
      deps.uiEvents.publish({ type: 'catalog.changed', resource: 'roles' });
    }

    return { ok: true, syncedSkills, syncedRoles, warnings };
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      error: (error as { code?: string }).code ?? 'catalog_import_failed',
      message: error instanceof Error ? error.message : 'Failed to import catalog items.'
    };
  }
}

export type AssetOperationFailure = {
  readonly ok: false;
  readonly statusCode: number;
  readonly error: string;
  readonly message: string;
};

function isSkillResourceSummary(resource: ResourceSummary): boolean {
  return resource.kind === 'skill';
}

const federationHopTokens = new WeakMap<object, string>();

export function ensureFederationHopToken(deps: object): string {
  const existing = federationHopTokens.get(deps);
  if (existing !== undefined) return existing;
  const token = randomBytes(32).toString('base64url');
  federationHopTokens.set(deps, token);
  return token;
}



function skillSlugForResource(resource: ResourceSummary): string {
  const configured = resource.configuration.skillSlug;
  if (typeof configured === 'string' && configured.trim() !== '') {
    return configured.trim();
  }
  return normalizeSkillSlug(resource.name) || resource.name;
}

function packageHashForResource(resource: ResourceSummary): string | null {
  if (resource.package !== undefined && 'packageHash' in resource.package) {
    return typeof resource.package.packageHash === 'string' ? resource.package.packageHash : null;
  }
  return null;
}

function findDistributableSkillResource(
  resources: readonly ResourceSummary[],
  slugRaw: string
): ResourceSummary | undefined {
  const slugKey = normalizeSkillSlugForAsset(slugRaw) || slugRaw.toLowerCase();
  return resources
    .filter((resource) => isSkillResourceSummary(resource) && !resource.archived)
    .find((resource) => {
      const rawSlug = skillSlugForResource(resource);
      const resourceSlugKey = normalizeSkillSlugForAsset(rawSlug) || rawSlug.toLowerCase();
      return resourceSlugKey === slugKey;
    });
}

function boundSkillSlugsForRole(
  role: RoleSummary,
  allResources: readonly ResourceSummary[]
): readonly string[] {
  const resourceById = new Map(allResources.map((resource) => [resource.resourceId, resource]));
  const slugs: string[] = [];
  for (const ref of role.resources) {
    const resource = resourceById.get(ref.resourceId);
    if (resource === undefined || resource.archived || !isSkillResourceSummary(resource)) continue;
    const slug = skillSlugForResource(resource);
    if (!slugs.includes(slug)) slugs.push(slug);
  }
  return slugs;
}

function roleFingerprintFromSummary(
  role: RoleSummary,
  allResources: readonly ResourceSummary[]
): string {
  return computeRoleDefinitionFingerprint({
    name: role.name,
    description: role.description,
    instructions: role.instructions,
    ...(role.avatar === undefined ? {} : { avatar: role.avatar }),
    ...(role.permissionMode === undefined ? {} : { permissionMode: role.permissionMode }),
    boundSkillSlugs: boundSkillSlugsForRole(role, allResources)
  });
}

export async function exportDistributableAsset(
  deps: FederationLocalDeps,
  kind: 'role' | 'skill',
  sourceId: string
): Promise<{ readonly ok: true; readonly asset: DistributableAssetExport } | AssetOperationFailure> {
  try {
    if (kind === 'role') {
      let role: RoleSummary;
      try {
        role = await deps.catalog.service.getRole({ roleId: sourceId });
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'role_not_found') {
          return {
            ok: false,
            statusCode: 404,
            error: 'asset_not_found',
            message: `Role '${sourceId}' was not found.`
          };
        }
        throw error;
      }
      if (role.archived) {
        return {
          ok: false,
          statusCode: 404,
          error: 'asset_not_found',
          message: `Role '${role.name}' is archived.`
        };
      }

      const resources = await deps.catalog.service.listResources({ includeArchived: false });
      const bySlug = new Map<string, { readonly slug: string; readonly resource: ResourceSummary }>();
      for (const ref of role.resources) {
        const resource = resources.find((item) => item.resourceId === ref.resourceId);
        if (resource === undefined || resource.archived || !isSkillResourceSummary(resource)) {
          continue;
        }
        const slug = skillSlugForResource(resource);
        const key = normalizeSkillSlugForAsset(slug) || slug;
        if (!bySlug.has(key)) bySlug.set(key, { slug, resource });
      }

      const boundSkills: DistributableBoundSkill[] = [];
      for (const { slug, resource } of bySlug.values()) {
        const declaredHash = packageHashForResource(resource);
        let bundle: PortableSkillPackageBundle | undefined;
        if (declaredHash !== null && resource.package?.format === 'sidera-skill-v1') {
          try {
            const pkg = await deps.catalog.service.readResourcePackage(
              { resourceId: resource.resourceId, revision: resource.revision },
              resourceManageContext(resource)
            );
            if ('manifest' in pkg && pkg.manifest.format === 'sidera-skill-v1') {
              bundle = {
                sourceResourceId: resource.resourceId,
                name: resource.name,
                skillSlug: slug,
                description: resource.description,
                packageHash: pkg.manifest.packageHash,
                packageInput: {
                  format: 'sidera-skill-v1',
                  files: pkg.files.map((file) => ({
                    path: file.path,
                    encoding: file.encoding,
                    content: file.content
                  }))
                }
              };
            }
          } catch {
            bundle = undefined;
          }
        }
        boundSkills.push({
          skillSlug: slug,
          name: resource.name,
          description: resource.description,
          packageHash: bundle?.packageHash ?? declaredHash,
          distributable: bundle !== undefined,
          ...(bundle === undefined ? {} : { package: bundle })
        });
      }

      const roleBundle: PortableRoleBundle = {
        sourceRoleId: role.roleId,
        name: role.name,
        description: role.description,
        instructions: role.instructions,
        ...(role.avatar === undefined ? {} : { avatar: role.avatar }),
        ...(role.permissionMode === undefined ? {} : { permissionMode: role.permissionMode }),
        boundSkillSlugs: boundSkills.map((item) => item.skillSlug)
      };
      const fingerprint = roleFingerprintFromSummary(role, resources);
      return {
        ok: true,
        asset: {
          kind: 'role',
          sourceId: role.roleId,
          fingerprint,
          role: roleBundle,
          boundSkills
        }
      };
    }

    let resource: ResourceSummary;
    try {
      resource = await deps.catalog.service.getResource({ resourceId: sourceId });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'resource_not_found') {
        return {
          ok: false,
          statusCode: 404,
          error: 'asset_not_found',
          message: `Resource '${sourceId}' was not found.`
        };
      }
      throw error;
    }
    if (resource.archived || resource.kind !== 'skill') {
      return {
        ok: false,
        statusCode: 404,
        error: 'asset_not_found',
        message: `Skill '${sourceId}' was not found.`
      };
    }
    if (
      resource.package === undefined ||
      resource.package.format !== 'sidera-skill-v1' ||
      !('packageHash' in resource.package)
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: 'skill_not_distributable',
        message: `Skill '${resource.name}' has no portable sidera-skill-v1 package.`
      };
    }

    let pkg;
    try {
      pkg = await deps.catalog.service.readResourcePackage(
        { resourceId: resource.resourceId, revision: resource.revision },
        resourceManageContext(resource)
      );
    } catch {
      return {
        ok: false,
        statusCode: 409,
        error: 'skill_not_distributable',
        message: `Skill '${resource.name}' package body is unavailable.`
      };
    }
    if (!('manifest' in pkg) || pkg.manifest.format !== 'sidera-skill-v1') {
      return {
        ok: false,
        statusCode: 409,
        error: 'skill_not_distributable',
        message: `Skill '${resource.name}' is not in sidera-skill-v1 format.`
      };
    }

    const slug = skillSlugForResource(resource);
    const skillBundle: PortableSkillPackageBundle = {
      sourceResourceId: resource.resourceId,
      name: resource.name,
      skillSlug: slug,
      description: resource.description,
      packageHash: pkg.manifest.packageHash,
      packageInput: {
        format: 'sidera-skill-v1',
        files: pkg.files.map((file) => ({
          path: file.path,
          encoding: file.encoding,
          content: file.content
        }))
      }
    };
    return {
      ok: true,
      asset: {
        kind: 'skill',
        sourceId: resource.resourceId,
        fingerprint: pkg.manifest.packageHash,
        skill: skillBundle,
        boundSkills: []
      }
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      error: (error as { code?: string }).code ?? 'asset_export_failed',
      message: error instanceof Error ? error.message : 'Failed to export asset.'
    };
  }
}

export async function applyDistributedAsset(
  deps: FederationLocalDeps,
  request: AssetApplyRequest
): Promise<{ readonly ok: true; readonly result: AssetApplyOutcome } | AssetOperationFailure> {
  try {
    if (request.kind === 'skill') {
      const skill = request.skill;
      if (skill === undefined) {
        return { ok: false, statusCode: 400, error: 'invalid_request', message: 'Missing skill payload.' };
      }
      validateSkillPackage(skill.packageInput);
      let allResources = await deps.catalog.service.listResources({ includeArchived: false });
      const existing = findDistributableSkillResource(allResources, skill.skillSlug);
      if (existing !== undefined) {
        const currentHash = packageHashForResource(existing);
        if (currentHash === skill.packageHash) {
          return {
            ok: true,
            result: {
              status: 'already_identical',
              targetObjectId: existing.resourceId,
              warnings: []
            }
          };
        }
        if (request.mode === 'create_only') {
          return {
            ok: true,
            result: {
              status: 'conflict_exists',
              targetObjectId: null,
              existingObjectId: existing.resourceId,
              existingFingerprint: currentHash ?? '',
              warnings: [],
              message: `Skill '${skill.name}' already exists with a different package on target.`
            }
          };
        }
        let current = existing;
        const needsConfigUpdate =
          current.description !== skill.description ||
          current.configuration.skillSlug !== skill.skillSlug;
        if (needsConfigUpdate) {
          current = await deps.catalog.service.updateResource(
            current.resourceId,
            current.revision,
            {
              ...(current.description === skill.description ? {} : { description: skill.description }),
              configuration: {
                ...current.configuration,
                skillSlug: skill.skillSlug,
                importedFromFederation: true
              }
            }
          );
        }
        const saved = await deps.catalog.service.saveResourcePackage(
          current.resourceId,
          current.revision,
          resourceManageContext(current),
          skill.packageInput
        );
        await advanceMountedRoles(deps.catalog, new Map([[saved.resourceId, saved.revision]]));
        deps.uiEvents.publish({ type: 'catalog.changed', resource: 'resources' });
        return {
          ok: true,
          result: { status: 'updated', targetObjectId: current.resourceId, warnings: [] }
        };
      }

      const created = await deps.catalog.service.createResource({
        kind: 'skill',
        name: skill.name,
        description: skill.description,
        ownership: { kind: 'shared' },
        configuration: {
          skillSlug: skill.skillSlug,
          importedFromFederation: true
        }
      });
      await deps.catalog.service.saveResourcePackage(
        created.resourceId,
        created.revision,
        resourceManageContext(created),
        skill.packageInput
      );
      deps.uiEvents.publish({ type: 'catalog.changed', resource: 'resources' });
      return {
        ok: true,
        result: { status: 'installed', targetObjectId: created.resourceId, warnings: [] }
      };
    }

    const roleSpec = request.role;
    if (roleSpec === undefined) {
      return { ok: false, statusCode: 400, error: 'invalid_request', message: 'Missing role payload.' };
    }
    let allResources = await deps.catalog.service.listResources({ includeArchived: false });
    const allRoles = await deps.catalog.service.listRoles({ includeArchived: false });
    const normalizedName = normalizeRoleNameForAsset(roleSpec.name);
    const existingRole = allRoles.find(
      (role) => normalizeRoleNameForAsset(role.name) === normalizedName
    );
    if (existingRole !== undefined) {
      const existingFingerprint = roleFingerprintFromSummary(existingRole, allResources);
      if (existingFingerprint === request.sourceFingerprint) {
        return {
          ok: true,
          result: {
            status: 'already_identical',
            targetObjectId: existingRole.roleId,
            warnings: []
          }
        };
      }
      if (request.mode === 'create_only') {
        return {
          ok: true,
          result: {
            status: 'conflict_exists',
            targetObjectId: null,
            existingObjectId: existingRole.roleId,
            existingFingerprint,
            warnings: [],
            message: `Role '${roleSpec.name}' already exists with a different definition on target.`
          }
        };
      }
    }

    const warnings: string[] = [];
    let skillsChanged = false;
    if (request.includeBoundSkills) {
      for (const bound of request.boundSkills) {
        const existingSkill = findDistributableSkillResource(allResources, bound.skillSlug);
        if (existingSkill !== undefined) {
          const currentHash = packageHashForResource(existingSkill);
          if (bound.distributable && bound.package !== undefined) {
            if (currentHash !== bound.package.packageHash) {
              warnings.push(
                `Bound skill '${bound.skillSlug}' already exists with a different version on target; existing version was kept.`
              );
            }
          } else {
            warnings.push(
              `Bound skill '${bound.skillSlug}' is not distributable; existing target skill was kept.`
            );
          }
          continue;
        }
        if (!bound.distributable || bound.package === undefined) {
          warnings.push(
            `Bound skill '${bound.skillSlug}' is not distributable and was not installed on target.`
          );
          continue;
        }
        validateSkillPackage(bound.package.packageInput);
        const createdSkill = await deps.catalog.service.createResource({
          kind: 'skill',
          name: bound.package.name,
          description: bound.package.description,
          ownership: { kind: 'shared' },
          configuration: {
            skillSlug: bound.skillSlug,
            importedFromFederation: true
          }
        });
        await deps.catalog.service.saveResourcePackage(
          createdSkill.resourceId,
          createdSkill.revision,
          resourceManageContext(createdSkill),
          bound.package.packageInput
        );
        skillsChanged = true;
      }
      if (skillsChanged) {
        allResources = await deps.catalog.service.listResources({ includeArchived: false });
      }
    }

    const resolvedRefs: ResourceRef[] = [];
    for (const slug of roleSpec.boundSkillSlugs) {
      const resource = findDistributableSkillResource(allResources, slug);
      if (resource !== undefined) {
        resolvedRefs.push({ resourceId: resource.resourceId, revision: resource.revision });
      } else {
        warnings.push(
          `Role '${roleSpec.name}' references bound skill '${slug}' which is not present on target machine.`
        );
      }
    }

    let targetRole: RoleSummary;
    let outcomeStatus: 'installed' | 'updated';
    if (existingRole !== undefined) {
      const mergedRefs = new Map<string, ResourceRef>();
      for (const ref of existingRole.resources) {
        const resource = allResources.find((item) => item.resourceId === ref.resourceId);
        if (resource !== undefined && !isSkillResourceSummary(resource)) {
          mergedRefs.set(ref.resourceId, ref);
        }
      }
      for (const ref of resolvedRefs) {
        mergedRefs.set(ref.resourceId, ref);
      }
      targetRole = await deps.catalog.service.updateRole(
        existingRole.roleId,
        existingRole.revision,
        {
          description: roleSpec.description,
          instructions: roleSpec.instructions,
          avatar: roleSpec.avatar ?? null,
          permissionMode: (roleSpec.permissionMode ?? null) as ExecutionPermissionMode | null,
          resources: [...mergedRefs.values()]
        }
      );
      outcomeStatus = 'updated';
    } else {
      const defaultRuntimeConfigId = await resolveTargetDefaultRuntimeConfigId(deps);
      if (defaultRuntimeConfigId === undefined) {
        warnings.push(
          `Target machine has no installed runtime; role '${roleSpec.name}' installed without a bound RuntimeConfig.`
        );
      }
      targetRole = await deps.catalog.service.createRole({
        name: roleSpec.name,
        description: roleSpec.description,
        instructions: roleSpec.instructions,
        ...(defaultRuntimeConfigId === undefined
          ? {}
          : { runtimeConfigId: defaultRuntimeConfigId }),
        ...(roleSpec.avatar === undefined ? {} : { avatar: roleSpec.avatar }),
        ...(roleSpec.permissionMode === undefined
          ? {}
          : { permissionMode: roleSpec.permissionMode as ExecutionPermissionMode }),
        resources: resolvedRefs
      });
      outcomeStatus = 'installed';
    }

    if (skillsChanged) {
      deps.uiEvents.publish({ type: 'catalog.changed', resource: 'resources' });
    }
    deps.uiEvents.publish({
      type: 'catalog.changed',
      resource: 'roles',
      resourceId: targetRole.roleId
    });
    return {
      ok: true,
      result: { status: outcomeStatus, targetObjectId: targetRole.roleId, warnings }
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      error: (error as { code?: string }).code ?? 'asset_apply_failed',
      message: error instanceof Error ? error.message : 'Failed to apply asset.'
    };
  }
}

export async function collectMachineSnapshot(
  deps: FederationLocalDeps
): Promise<FederationMachineSnapshot> {
  const syncedAt = (deps.now?.() ?? new Date()).toISOString();
  const [chats, roles, configs, resources] = await Promise.all([
    deps.chat.service.list({ includeArchived: true }),
    deps.catalog.service.listRoles({ includeArchived: true }),
    deps.catalog.service.listRuntimeConfigs({ includeArchived: true }),
    deps.catalog.service.listResources({ includeArchived: true })
  ]);

  const [installations, preferences] =
    deps.runtime.availability.installations === 'available'
      ? await Promise.all([
          deps.runtime.installations.list(),
          deps.runtime.installations.getPreferences()
        ])
      : [[], {}];

  const memoryConnections =
    deps.memoryConnections !== undefined
      ? await deps.memoryConnections.list({ includeArchived: true }).catch(() => [])
      : [];

  const sortedChats = [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const recordsByChatId: Record<string, unknown[]> = {};
  const workspacesByChatId: Record<string, unknown> = {};
  const activeChats = sortedChats.filter((c) => c.status !== 'archived').slice(0, 30);

  for (const c of activeChats) {
    try {
      const collected: unknown[] = [];
      let cursor = 0;
      for (;;) {
        const page = await deps.chat.service.records(c.chatId, cursor, 500);
        collected.push(...page.records);
        cursor = page.nextSequence;
        if (!page.hasMore || collected.length >= 2_000) break;
      }
      recordsByChatId[c.chatId] = collected.slice(-40);
    } catch {
      recordsByChatId[c.chatId] = [];
    }
  }

  for (const c of activeChats.slice(0, 8)) {
    try {
      workspacesByChatId[c.chatId] = await inspectChatWorkspace(
        deps.chat.service,
        c.chatId,
        deps.workspaceRoots.getAuthorizedRoots()
      );
    } catch {
      // Optional best-effort workspace summary.
    }
  }

  let taskSpaceSummaries: readonly unknown[] = [];
  const taskSpaceBoards: Record<string, unknown> = {};
  if (deps.taskSpaceCoordinator !== undefined) {
    try {
      const caller = { mode: 'local_owner' as const, actorLabel: 'human', orchestrationDepth: 0 };
      const summaries = await deps.taskSpaceCoordinator.listProjectSummaries(caller);
      taskSpaceSummaries = summaries;
      for (const s of summaries.slice(0, 12)) {
        try {
          taskSpaceBoards[s.projectKey] = await deps.taskSpaceCoordinator.getProjectBoard(
            s.projectKey,
            caller
          );
        } catch {
          // Ignore single board failure.
        }
      }
    } catch {
      // Ignore task space failure.
    }
  }

  const peerBindings: Record<string, unknown> = {};
  if (deps.dispatchCoordinator !== undefined) {
    try {
      const dispatches = deps.dispatchCoordinator.listDispatches({});
      const chatById = new Map(chats.map((c) => [c.chatId, c]));
      const seenWorkers = new Set<string>();
      for (const d of dispatches) {
        if (seenWorkers.has(d.workerChatId)) continue;
        seenWorkers.add(d.workerChatId);
        const visibleChat = chatById.get(d.workerChatId);
        if (visibleChat === undefined || d.repoRoot === null || d.branch === null) continue;
        peerBindings[d.workerChatId] = {
          repoRoot: d.repoRoot,
          branch: d.branch,
          subtopic: visibleChat.subtopic ?? null,
          isWorktree: true
        };
      }
    } catch {
      // Ignore dispatch bindings failure.
    }
  }

  // Strip resource package large payloads if present and sanitize snapshot size <= 1 MiB.
  const leanResources = resources.map((r) => ({
    ...r,
    ...(r.package !== undefined ? { package: r.package } : {})
  }));

  let snapshot: FederationMachineSnapshot = {
    version: 1,
    syncedAt,
    chats: sortedChats,
    recordsByChatId,
    roles,
    configs,
    runtimes: { data: installations, preferences },
    resources: leanResources,
    memoryConnections,
    taskSpaceSummaries,
    taskSpaceBoards,
    peerBindings,
    workspacesByChatId
  };

  // Enforce strict 1 MiB cap by pruning oldest chat records first.
  const chatIdsOldestFirst = activeChats.map((c) => c.chatId).reverse();
  let serializedBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  if (serializedBytes > MAX_SNAPSHOT_BYTES) {
    const trimmedRecords = { ...recordsByChatId };
    for (const cid of chatIdsOldestFirst) {
      if (serializedBytes <= MAX_SNAPSHOT_BYTES) break;
      const existing = trimmedRecords[cid];
      if (existing !== undefined && existing.length > 10) {
        trimmedRecords[cid] = existing.slice(-10);
        snapshot = { ...snapshot, recordsByChatId: trimmedRecords };
        serializedBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
      }
    }
    for (const cid of chatIdsOldestFirst) {
      if (serializedBytes <= MAX_SNAPSHOT_BYTES) break;
      delete trimmedRecords[cid];
      snapshot = { ...snapshot, recordsByChatId: trimmedRecords };
      serializedBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    }
    if (serializedBytes > MAX_SNAPSHOT_BYTES) {
      snapshot = { ...snapshot, workspacesByChatId: {}, taskSpaceBoards: {} };
    }
  }

  return snapshot;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

function sanitizeForwardResponseHeaders(
  headers: Record<string, unknown>
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-length') continue;
    if (typeof v === 'string') {
      out[lower] = v;
    } else if (Array.isArray(v)) {
      out[lower] = v.map((entry) => String(entry));
    } else if (v !== undefined) {
      out[lower] = String(v);
    }
  }
  return out;
}

function buildLocalInjectHeaders(
  incomingHeaders: Readonly<Record<string, string | string[]>>,
  authMode: FederatedAuthMode,
  federatedInternalSecret: string,
  hopToken?: string
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(incomingHeaders)) {
    const lower = k.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'host' ||
      lower === 'origin' ||
      lower === 'cookie' ||
      lower === 'content-length' ||
      lower.startsWith('x-forwarded-') ||
      lower === 'x-real-ip' ||
      lower === 'forwarded' ||
      lower === 'cf-connecting-ip' ||
      lower.startsWith('x-sidera-federated-')
    ) {
      continue;
    }
    out[lower] = v;
  }
  out.host = '127.0.0.1';
  if (authMode === 'paired_device') {
    out['x-sidera-federated-internal'] = federatedInternalSecret;
    out['x-sidera-federated-auth-mode'] = 'paired_device';
  }
  if (hopToken !== undefined) {
    out[FEDERATION_HOP_TOKEN_HEADER] = hopToken;
  }
  return out;
}

export async function injectLocalForward(
  deps: FederationLocalDeps,
  input: {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string | string[]>>;
    readonly authMode: FederatedAuthMode;
    readonly payload?: Buffer | PassThrough;
    readonly markFederatedHop?: boolean;
  }
): Promise<{
  readonly statusCode: number;
  readonly headers: Record<string, string | string[]>;
  readonly isSse: boolean;
  readonly stream: Readable;
  readonly abort: () => void;
}> {
  const injectHeaders = buildLocalInjectHeaders(
    input.headers,
    input.authMode,
    deps.federatedInternalSecret,
    input.markFederatedHop === true ? ensureFederationHopToken(deps) : undefined
  );
  const res = await deps.app.inject({
    method: input.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS',
    url: input.path,
    headers: injectHeaders,
    remoteAddress: '127.0.0.1',
    payloadAsStream: true,
    ...(input.payload !== undefined ? { payload: input.payload } : {})
  });
  const headers = sanitizeForwardResponseHeaders(res.headers as Record<string, unknown>);
  const isSse = String(headers['content-type'] ?? '').toLowerCase().includes('text/event-stream');
  const stream = res.stream();
  const abort = (): void => {
    const rawReq = (
      res.raw as { readonly res?: { readonly req?: { emit?: (event: string) => void } } }
    ).res?.req;
    rawReq?.emit?.('aborted');
    rawReq?.emit?.('close');
    if (!stream.destroyed) {
      stream.destroy();
    }
  };
  return {
    statusCode: res.statusCode,
    headers,
    isSse,
    stream,
    abort
  };
}

export function normalizeHubUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid Hub URL: '${raw}'.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Hub URL must use http or https protocol.`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(`Hub URL must not contain credentials.`);
  }
  const normalized = url.toString();
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

export function readPersistedUplinkConfig(dataDir: string): PersistedUplinkConfig | null {
  const filePath = path.join(path.resolve(dataDir), UPLINK_CONFIG_FILENAME);
  if (!existsSync(filePath)) return null;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedUplinkConfig>;
    if (
      typeof parsed.hubUrl !== 'string' ||
      typeof parsed.machineToken !== 'string' ||
      typeof parsed.hubMachineId !== 'string' ||
      typeof parsed.hubMachineLabel !== 'string' ||
      typeof parsed.enabled !== 'boolean' ||
      typeof parsed.enrolledAt !== 'string'
    ) {
      return null;
    }
    return parsed as PersistedUplinkConfig;
  } catch {
    return null;
  }
}

export function writePersistedUplinkConfig(dataDir: string, config: PersistedUplinkConfig): void {
  const dir = path.resolve(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(dir, UPLINK_CONFIG_FILENAME);
  if (existsSync(targetPath) && lstatSync(targetPath).isSymbolicLink()) {
    throw new Error('Refusing to overwrite symlink federation-uplink.json.');
  }
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600
  );
  try {
    writeFileSync(fd, JSON.stringify(config, null, 2), 'utf8');
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, targetPath);
  chmodSync(targetPath, 0o600);
}

export function removePersistedUplinkConfig(dataDir: string): void {
  const filePath = path.join(path.resolve(dataDir), UPLINK_CONFIG_FILENAME);
  try {
    if (existsSync(filePath) && !lstatSync(filePath).isSymbolicLink()) {
      unlinkSync(filePath);
    }
  } catch {
    // Ignore removal errors.
  }
}

export interface UplinkHttpStreamHandlers {
  readonly onHead: (head: Extract<FederationFrame, { type: 'http_res_head' }>) => void;
  readonly onChunk: (chunk: Buffer) => void;
  readonly onEnd: (error?: string) => void;
}

export interface UplinkHttpStreamHandle {
  readonly streamId: string;
  writeChunk(chunk: Buffer): boolean;
  endRequest(error?: string): void;
  abort(): void;
}

export class FederationUplink {
  readonly #deps: FederationLocalDeps;
  readonly #onSignal?: (frame: Extract<FederationFrame, { type: 'signal' }>) => void;
  readonly #onPanoramaSync?: (panorama: FederationPanorama) => void;
  readonly #onIdentityUpdate?: (
    frame: Extract<FederationFrame, { type: 'identity_update' }>
  ) => void;
  readonly #getSelfAlias?: () => string | null;
  readonly #outgoingStreams = new Map<string, UplinkHttpStreamHandlers>();
  #config: PersistedUplinkConfig | null = null;
  #listenPort = 0;
  #socket: Socket | undefined;
  #pendingUpgradeReq: http.ClientRequest | undefined;
  #connected = false;
  #lastConnectedAt: string | null = null;
  #lastError: string | null = null;
  #p2pVerifyPublicKey: KeyObject | undefined;
  #closing = false;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempt = 0;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #pongTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
  #snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  #unsubscribeUiEvents: (() => void) | undefined;
  #connectWaiters: Array<{
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
  }> = [];
  readonly #incomingStreams = new Map<
    string,
    {
      readonly bodyStream?: PassThrough;
      readonly abort?: () => void;
    }
  >();

  constructor(
    deps: FederationLocalDeps,
    options: {
      readonly onSignal?: (frame: Extract<FederationFrame, { type: 'signal' }>) => void;
      readonly onPanoramaSync?: (panorama: FederationPanorama) => void;
      readonly onIdentityUpdate?: (
        frame: Extract<FederationFrame, { type: 'identity_update' }>
      ) => void;
      readonly getSelfAlias?: () => string | null;
    } = {}
  ) {
    this.#deps = deps;
    this.#onSignal = options.onSignal;
    this.#onPanoramaSync = options.onPanoramaSync;
    this.#onIdentityUpdate = options.onIdentityUpdate;
    this.#getSelfAlias = options.getSelfAlias;
    this.#config = readPersistedUplinkConfig(deps.dataDir);
  }

  updateHubIdentity(label: string | undefined): void {
    if (this.#config === null) return;
    const nextLabel =
      typeof label === 'string' && label.trim() !== '' ? label.trim() : this.#config.hubMachineLabel;
    if (nextLabel === this.#config.hubMachineLabel) return;
    this.#config = { ...this.#config, hubMachineLabel: nextLabel };
    try {
      writePersistedUplinkConfig(this.#deps.dataDir, this.#config);
    } catch {
      // Best-effort persistence; in-memory status still reflects the updated Hub label.
    }
  }

  notifyLocalStateMutated(): void {
    if (this.#closing) return;
    this.#scheduleSnapshotPush();
  }

  sendIdentityUpdate(patch: {
    readonly label?: string;
    readonly alias?: string | null;
  }): boolean {
    if (!this.#connected || this.#socket === undefined || this.#closing) return false;
    const settings = this.#deps.remoteAccess.getSettings();
    return writeFederationFrame(this.#socket, {
      type: 'identity_update',
      machineId: settings.machineId,
      ...(patch.label === undefined ? {} : { label: patch.label }),
      ...(patch.alias === undefined ? {} : { alias: patch.alias })
    });
  }

  requestHttp(
    input: {
      readonly method: string;
      readonly path: string;
      readonly headers: Readonly<Record<string, string | string[]>>;
      readonly authMode: FederatedAuthMode;
      readonly end: boolean;
      readonly payload?: Buffer;
      readonly targetMachineId?: string;
      readonly hopCount?: number;
    },
    handlers: UplinkHttpStreamHandlers
  ): UplinkHttpStreamHandle | null {
    if (!this.#connected || this.#socket === undefined || this.#closing) return null;
    const socket = this.#socket;
    if (socket.destroyed || !socket.writable) return null;
    const streamId = randomUUID();
    this.#outgoingStreams.set(streamId, handlers);
    const sent = writeFederationFrame(
      socket,
      {
        type: 'http_req',
        streamId,
        method: input.method,
        path: input.path,
        headers: input.headers,
        authMode: input.authMode,
        end: input.end,
        ...(input.targetMachineId === undefined ? {} : { targetMachineId: input.targetMachineId }),
        ...(input.hopCount === undefined ? {} : { hopCount: input.hopCount })
      },
      input.payload
    );
    if (!sent) {
      this.#outgoingStreams.delete(streamId);
      return null;
    }
    let closed = false;
    return {
      streamId,
      writeChunk: (chunk: Buffer): boolean => {
        if (closed || this.#socket !== socket || socket.destroyed) return false;
        return writeFederationFrame(
          socket,
          { type: 'http_req_chunk', streamId, payloadLength: chunk.byteLength },
          chunk
        );
      },
      endRequest: (error?: string): void => {
        if (closed || this.#socket !== socket || socket.destroyed) return;
        writeFederationFrame(socket, {
          type: 'http_req_end',
          streamId,
          ...(error === undefined ? {} : { error })
        });
      },
      abort: (): void => {
        if (closed) return;
        closed = true;
        this.#outgoingStreams.delete(streamId);
        if (this.#socket === socket && !socket.destroyed) {
          writeFederationFrame(socket, { type: 'http_abort', streamId });
        }
      }
    };
  }

  setListenPort(port: number): void {
    this.#listenPort = port;
    if (this.#connected && this.#socket !== undefined) {
      writeFederationFrame(this.#socket, {
        type: 'endpoints_update',
        endpoints: this.collectLocalEndpoints()
      });
    }
  }

  collectLocalEndpoints(): readonly PeerEndpointCandidate[] {
    if (this.#deps.endpointProvider !== undefined) {
      return this.#deps.endpointProvider(this.#listenPort);
    }
    return collectLocalPeerEndpoints(this.#listenPort);
  }

  getHubVerifyPublicKey(): KeyObject | undefined {
    return this.#p2pVerifyPublicKey;
  }

  getStatus(): UplinkPublicStatus {
    return {
      configured: this.#config !== null,
      enabled: this.#config?.enabled === true,
      connected: this.#connected,
      hubUrl: this.#config?.hubUrl ?? null,
      hubMachineId: this.#config?.hubMachineId ?? null,
      hubMachineLabel: this.#config?.hubMachineLabel ?? null,
      lastConnectedAt: this.#lastConnectedAt,
      lastError: this.#lastError
    };
  }

  startIfConfigured(): void {
    if (this.#closing) return;
    if (this.#config === null || !this.#config.enabled) return;
    this.#ensureUiEventsSubscription();
    this.#connectTunnel();
  }

  async enrollAndConnect(input: {
    readonly hubUrl: string;
    readonly enrollmentToken: string;
    readonly machineLabel?: string;
  }): Promise<void> {
    const normalizedHubUrl = normalizeHubUrl(input.hubUrl);
    const settings = this.#deps.remoteAccess.getSettings();
    const explicitLabel = input.machineLabel?.trim() ?? '';
    const defaultHostLabel = os.hostname();
    const localLabel = settings.machineLabel.trim();
    const hasCustomLocalLabel = localLabel !== '' && localLabel !== defaultHostLabel;
    const requestedClaimLabel = explicitLabel || (hasCustomLocalLabel ? localLabel : '');
    const claimUrl = new URL('/api/federation/enrollments/claim', normalizedHubUrl);

    const claimPayload = JSON.stringify({
      enrollmentToken: input.enrollmentToken.trim(),
      machineId: settings.machineId,
      ...(requestedClaimLabel === '' ? {} : { label: requestedClaimLabel }),
      hostname: defaultHostLabel,
      platform: process.platform,
      endpoints: this.collectLocalEndpoints()
    });

    const response = await this.#postJson(claimUrl, claimPayload);
    if (response.statusCode < 200 || response.statusCode >= 300 || response.body?.ok !== true) {
      const errObj = new Error(
        typeof response.body?.message === 'string'
          ? response.body.message
          : `Hub rejected enrollment claim (${response.statusCode}).`
      ) as Error & { statusCode?: number; code?: string };
      errObj.statusCode = response.statusCode || 502;
      errObj.code =
        typeof response.body?.error === 'string' ? response.body.error : 'enrollment_claim_failed';
      throw errObj;
    }

    const data = (response.body.data ?? {}) as Record<string, unknown>;
    if (
      typeof data.machineToken !== 'string' ||
      typeof data.hubMachineId !== 'string' ||
      typeof data.hubMachineLabel !== 'string'
    ) {
      throw new Error('Hub returned malformed enrollment claim response.');
    }

    const claimedLabel = typeof data.label === 'string' ? data.label.trim() : '';
    const persistedLabel =
      explicitLabel ||
      (localLabel === '' || localLabel === defaultHostLabel ? claimedLabel : '');
    if (persistedLabel !== '' && persistedLabel !== settings.machineLabel) {
      this.#deps.remoteAccess.updateSettings({ machineLabel: persistedLabel });
    }

    const nextConfig: PersistedUplinkConfig = {
      hubUrl: normalizedHubUrl,
      machineToken: data.machineToken,
      hubMachineId: data.hubMachineId,
      hubMachineLabel: data.hubMachineLabel,
      enabled: true,
      enrolledAt: (this.#deps.now?.() ?? new Date()).toISOString()
    };
    writePersistedUplinkConfig(this.#deps.dataDir, nextConfig);
    this.#config = nextConfig;
    this.#lastError = null;
    this.#reconnectAttempt = 0;

    this.#teardownConnection(false);
    this.#ensureUiEventsSubscription();

    const connectedPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#connectWaiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.#connectWaiters.splice(idx, 1);
        reject(new Error('Timed out waiting for federation tunnel handshake.'));
      }, 5_000);
      timer.unref?.();
      this.#connectWaiters.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    this.#connectTunnel();
    await connectedPromise;
    await this.pushSnapshotNow();
  }

  async autoEnrollIfNeeded(input: {
    readonly hubUrl: string;
    readonly enrollToken?: string;
  }): Promise<void> {
    if (this.#closing) return;
    const normalized = normalizeHubUrl(input.hubUrl);
    if (this.#config !== null && this.#config.hubUrl === normalized && this.#config.enabled) {
      this.startIfConfigured();
      return;
    }
    if (input.enrollToken !== undefined && input.enrollToken.trim() !== '') {
      try {
        await this.enrollAndConnect({
          hubUrl: normalized,
          enrollmentToken: input.enrollToken.trim()
        });
      } catch (error) {
        this.#lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  disconnect(): void {
    this.#config = null;
    removePersistedUplinkConfig(this.#deps.dataDir);
    this.#p2pVerifyPublicKey = undefined;
    this.#lastError = null;
    this.#teardownConnection(true);
    if (this.#unsubscribeUiEvents !== undefined) {
      this.#unsubscribeUiEvents();
      this.#unsubscribeUiEvents = undefined;
    }
  }

  close(): void {
    this.#closing = true;
    this.#teardownConnection(true);
    if (this.#unsubscribeUiEvents !== undefined) {
      this.#unsubscribeUiEvents();
      this.#unsubscribeUiEvents = undefined;
    }
  }

  async pushSnapshotNow(): Promise<void> {
    if (!this.#connected || this.#socket === undefined || this.#closing) return;
    try {
      const snapshot = await collectMachineSnapshot(this.#deps);
      if (this.#connected && this.#socket !== undefined && !this.#closing) {
        writeFederationFrame(this.#socket, { type: 'snapshot_push', snapshot });
      }
    } catch {
      // Best-effort snapshot collection.
    }
  }

  sendSignal(
    frame: Omit<Extract<FederationFrame, { type: 'signal' }>, 'type'>
  ): boolean {
    if (!this.#connected || this.#socket === undefined || this.#closing) return false;
    return writeFederationFrame(this.#socket, { type: 'signal', ...frame });
  }

  #ensureUiEventsSubscription(): void {
    if (this.#unsubscribeUiEvents !== undefined) return;
    this.#unsubscribeUiEvents = this.#deps.uiEvents.subscribe((event) => {
      if (
        event.type === 'chats.changed' ||
        event.type === 'catalog.changed' ||
        event.type === 'task_space.updated' ||
        event.type === 'runtimes.updates_changed'
      ) {
        this.#scheduleSnapshotPush();
      }
    });
  }

  #scheduleSnapshotPush(): void {
    if (!this.#connected || this.#closing) return;
    if (this.#snapshotTimer !== undefined) return;
    this.#snapshotTimer = setTimeout(() => {
      this.#snapshotTimer = undefined;
      void this.pushSnapshotNow();
    }, SNAPSHOT_THROTTLE_MS);
    this.#snapshotTimer.unref?.();
  }

  #teardownConnection(clearPendingTimers: boolean): void {
    if (clearPendingTimers && this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    if (this.#pongTimeoutTimer !== undefined) {
      clearTimeout(this.#pongTimeoutTimer);
      this.#pongTimeoutTimer = undefined;
    }
    if (this.#snapshotTimer !== undefined) {
      clearTimeout(this.#snapshotTimer);
      this.#snapshotTimer = undefined;
    }
    this.#connected = false;
    for (const [id, handlers] of this.#outgoingStreams) {
      this.#outgoingStreams.delete(id);
      handlers.onEnd('Federation uplink disconnected.');
    }
    for (const [id, entry] of this.#incomingStreams) {
      entry.bodyStream?.destroy();
      entry.abort?.();
      this.#incomingStreams.delete(id);
    }
    const pendingReq = this.#pendingUpgradeReq;
    this.#pendingUpgradeReq = undefined;
    if (pendingReq !== undefined && !pendingReq.destroyed) {
      pendingReq.destroy();
    }
    const sock = this.#socket;
    this.#socket = undefined;
    if (sock !== undefined && !sock.destroyed) {
      sock.destroy();
    }
    for (const waiter of this.#connectWaiters.splice(0)) {
      waiter.reject(new Error('Uplink connection closed.'));
    }
  }

  #scheduleReconnect(): void {
    if (this.#closing || this.#config === null || !this.#config.enabled) return;
    if (this.#reconnectTimer !== undefined) return;
    const idx = Math.min(this.#reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1);
    const delay = RECONNECT_BACKOFF_MS[idx]!;
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#connectTunnel();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #connectTunnel(): void {
    if (this.#closing || this.#config === null || !this.#config.enabled) return;
    if (this.#socket !== undefined || this.#pendingUpgradeReq !== undefined) return;

    const config = this.#config;
    let tunnelUrl: URL;
    try {
      tunnelUrl = new URL('/api/federation/tunnel', config.hubUrl);
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      return;
    }

    const transport = tunnelUrl.protocol === 'https:' ? https : http;
    const req = transport.request(tunnelUrl, {
      method: 'GET',
      headers: {
        connection: 'Upgrade',
        upgrade: FEDERATION_UPGRADE_PROTOCOL,
        authorization: `Bearer ${config.machineToken}`
      }
    });
    this.#pendingUpgradeReq = req;

    let handshakeTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      handshakeTimer = undefined;
      if (this.#pendingUpgradeReq === req) {
        this.#pendingUpgradeReq = undefined;
        this.#lastError = 'Federation tunnel handshake timed out.';
        if (!req.destroyed) {
          req.destroy(new Error('Federation tunnel handshake timed out.'));
        }
      }
    }, TUNNEL_HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref?.();

    const clearHandshake = (): void => {
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
      if (this.#pendingUpgradeReq === req) {
        this.#pendingUpgradeReq = undefined;
      }
    };

    req.once('upgrade', (res, socket, head) => {
      clearHandshake();
      if (this.#closing || this.#config !== config) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 101) {
        this.#lastError = `Unexpected upgrade status ${res.statusCode ?? 0}`;
        socket.destroy();
        this.#scheduleReconnect();
        return;
      }

      socket.setNoDelay(true);
      this.#socket = socket;

      const decoder = new FederationFrameDecoder(
        (frame, payload) => {
          void this.#handleFrame(socket, frame, payload).catch((error: unknown) => {
            this.#lastError = error instanceof Error ? error.message : String(error);
            if (this.#socket === socket && !socket.destroyed) {
              socket.destroy();
            }
          });
        },
        (err) => {
          this.#lastError = err.message;
          socket.destroy();
        }
      );

      socket.on('data', (chunk: Buffer) => decoder.push(chunk));
      const handleSocketDrop = (): void => {
        if (this.#socket === socket) {
          this.#teardownConnection(false);
          this.#scheduleReconnect();
        }
      };
      socket.once('end', handleSocketDrop);
      socket.once('close', handleSocketDrop);
      socket.once('error', (err) => {
        this.#lastError = err.message;
      });

      if (head.byteLength > 0) {
        decoder.push(head);
      }

      const settings = this.#deps.remoteAccess.getSettings();
      writeFederationFrame(socket, {
        type: 'hello',
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        machineId: settings.machineId,
        label: settings.machineLabel,
        hostname: os.hostname(),
        platform: process.platform,
        endpoints: this.collectLocalEndpoints(),
        alias: this.#getSelfAlias?.() ?? null
      });

      this.#startHeartbeat(socket);
    });

    req.once('response', (res) => {
      clearHandshake();
      res.resume();
      this.#lastError = `Tunnel upgrade rejected with HTTP ${res.statusCode ?? 0}`;
      if (res.statusCode === 401 || res.statusCode === 403) {
        for (const waiter of this.#connectWaiters.splice(0)) {
          waiter.reject(new Error(this.#lastError));
        }
        // Revoked or invalid machine token: stop retrying until re-enrolled.
        return;
      }
      this.#scheduleReconnect();
    });

    req.once('error', (err) => {
      clearHandshake();
      this.#lastError = err.message;
      if (!this.#closing && this.#socket === undefined) {
        this.#scheduleReconnect();
      }
    });

    req.end();
  }

  #startHeartbeat(socket: Socket): void {
    if (this.#heartbeatTimer !== undefined) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = setInterval(() => {
      if (this.#socket !== socket || socket.destroyed || this.#closing) return;
      writeFederationFrame(socket, { type: 'ping', ts: Date.now() });
      if (this.#pongTimeoutTimer !== undefined) clearTimeout(this.#pongTimeoutTimer);
      this.#pongTimeoutTimer = setTimeout(() => {
        if (this.#socket === socket && !socket.destroyed) {
          this.#lastError = 'Heartbeat pong timeout';
          socket.destroy();
        }
      }, HEARTBEAT_TIMEOUT_MS);
      this.#pongTimeoutTimer.unref?.();
    }, HEARTBEAT_INTERVAL_MS);
    this.#heartbeatTimer.unref?.();
  }

  async #handleFrame(socket: Socket, frame: FederationFrame, payload?: Buffer): Promise<void> {
    if (this.#socket !== socket || this.#closing) return;

    switch (frame.type) {
      case 'hello_ack': {
        this.#connected = true;
        this.#reconnectAttempt = 0;
        this.#lastError = null;
        this.#lastConnectedAt = (this.#deps.now?.() ?? new Date()).toISOString();
        if (
          this.#config !== null &&
          typeof frame.hubMachineLabel === 'string' &&
          frame.hubMachineLabel.trim() !== ''
        ) {
          if (frame.hubMachineLabel !== this.#config.hubMachineLabel) {
            this.updateHubIdentity(frame.hubMachineLabel);
          }
        }
        try {
          this.#p2pVerifyPublicKey = importP2PPublicKey(frame.p2pVerifyPublicKey);
        } catch {
          this.#p2pVerifyPublicKey = undefined;
        }
        for (const waiter of this.#connectWaiters.splice(0)) {
          waiter.resolve();
        }
        void this.pushSnapshotNow();
        break;
      }
      case 'panorama_sync': {
        if (
          typeof frame.panorama === 'object' &&
          frame.panorama !== null &&
          Array.isArray(frame.panorama.machines)
        ) {
          this.#onPanoramaSync?.(frame.panorama);
        }
        break;
      }
      case 'identity_update': {
        if (typeof frame.machineId === 'string') {
          this.#onIdentityUpdate?.(frame);
        }
        break;
      }
      case 'http_res_head': {
        this.#outgoingStreams.get(frame.streamId)?.onHead(frame);
        break;
      }
      case 'http_res_chunk': {
        if (payload !== undefined) {
          this.#outgoingStreams.get(frame.streamId)?.onChunk(payload);
        }
        break;
      }
      case 'http_res_end': {
        const handlers = this.#outgoingStreams.get(frame.streamId);
        if (handlers !== undefined) {
          this.#outgoingStreams.delete(frame.streamId);
          handlers.onEnd(frame.error);
        }
        break;
      }
      case 'asset_export': {
        if (
          typeof frame.rpcId !== 'string' ||
          (frame.kind !== 'role' && frame.kind !== 'skill') ||
          typeof frame.sourceId !== 'string'
        ) {
          writeFederationFrame(socket, {
            type: 'asset_export_res',
            rpcId: typeof frame.rpcId === 'string' ? frame.rpcId : '',
            ok: false,
            statusCode: 400,
            error: 'invalid_request',
            message: 'Malformed asset_export frame.'
          });
          break;
        }
        const exported = await exportDistributableAsset(this.#deps, frame.kind, frame.sourceId);
        if (exported.ok) {
          const sent = writeFederationFrame(socket, {
            type: 'asset_export_res',
            rpcId: frame.rpcId,
            ok: true,
            asset: exported.asset
          });
          if (!sent) {
            writeFederationFrame(socket, {
              type: 'asset_export_res',
              rpcId: frame.rpcId,
              ok: false,
              statusCode: 413,
              error: 'asset_too_large',
              message: 'Exported asset exceeds federation frame size limit.'
            });
          }
        } else {
          writeFederationFrame(socket, {
            type: 'asset_export_res',
            rpcId: frame.rpcId,
            ok: false,
            statusCode: exported.statusCode,
            error: exported.error,
            message: exported.message
          });
        }
        break;
      }
      case 'asset_apply': {
        if (typeof frame.rpcId !== 'string') break;
        const applied = await applyDistributedAsset(this.#deps, frame.request);
        if (applied.ok) {
          if (applied.result.status === 'installed' || applied.result.status === 'updated') {
            await this.pushSnapshotNow();
          } else if (applied.result.status === 'already_identical') {
            this.#scheduleSnapshotPush();
          }
          const sent = writeFederationFrame(socket, {
            type: 'asset_apply_res',
            rpcId: frame.rpcId,
            ok: true,
            result: applied.result
          });
          if (!sent) {
            writeFederationFrame(socket, {
              type: 'asset_apply_res',
              rpcId: frame.rpcId,
              ok: false,
              statusCode: 413,
              error: 'asset_too_large',
              message: 'Asset apply response exceeds federation frame size limit.'
            });
          }
        } else {
          writeFederationFrame(socket, {
            type: 'asset_apply_res',
            rpcId: frame.rpcId,
            ok: false,
            statusCode: applied.statusCode,
            error: applied.error,
            message: applied.message
          });
        }
        break;
      }
      case 'ping': {
        writeFederationFrame(socket, { type: 'pong', ts: frame.ts });
        break;
      }
      case 'pong': {
        if (this.#pongTimeoutTimer !== undefined) {
          clearTimeout(this.#pongTimeoutTimer);
          this.#pongTimeoutTimer = undefined;
        }
        break;
      }
      case 'http_req': {
        await this.#handleHttpReq(socket, frame, payload);
        break;
      }
      case 'http_req_chunk': {
        const entry = this.#incomingStreams.get(frame.streamId);
        if (entry?.bodyStream !== undefined && payload !== undefined) {
          entry.bodyStream.write(payload);
        }
        break;
      }
      case 'http_req_end': {
        const entry = this.#incomingStreams.get(frame.streamId);
        if (entry?.bodyStream !== undefined) {
          if (frame.error !== undefined) {
            entry.bodyStream.destroy(new Error(frame.error));
          } else {
            entry.bodyStream.end();
          }
        }
        break;
      }
      case 'http_abort': {
        const entry = this.#incomingStreams.get(frame.streamId);
        if (entry !== undefined) {
          this.#incomingStreams.delete(frame.streamId);
          entry.bodyStream?.destroy();
          entry.abort?.();
        }
        break;
      }
      case 'transfer_prepare': {
        const res = await prepareAuthorizedSourceFile(this.#deps, {
          ...(frame.sourceChatId === undefined ? {} : { sourceChatId: frame.sourceChatId }),
          sourcePath: frame.sourcePath
        });
        if (res.ok) {
          writeFederationFrame(socket, {
            type: 'transfer_prepare_res',
            rpcId: frame.rpcId,
            ok: true,
            fileName: res.fileName,
            sizeBytes: res.sizeBytes,
            sha256: res.sha256
          });
        } else {
          writeFederationFrame(socket, {
            type: 'transfer_prepare_res',
            rpcId: frame.rpcId,
            ok: false,
            statusCode: res.statusCode,
            error: res.error,
            message: res.message
          });
        }
        break;
      }
      case 'transfer_push': {
        await this.#handleTransferPush(socket, frame);
        break;
      }
      case 'transfer_relay_pull': {
        await this.#handleTransferRelayPull(socket, frame);
        break;
      }
      case 'catalog_export': {
        const exported = await exportPortableCatalogBundle(this.#deps, {
          skillIds: frame.skillIds,
          roleIds: frame.roleIds
        });
        if (exported.ok) {
          writeFederationFrame(socket, {
            type: 'catalog_export_res',
            rpcId: frame.rpcId,
            ok: true,
            bundle: exported.bundle
          });
        } else {
          writeFederationFrame(socket, {
            type: 'catalog_export_res',
            rpcId: frame.rpcId,
            ok: false,
            statusCode: exported.statusCode,
            error: exported.error,
            message: exported.message
          });
        }
        break;
      }
      case 'catalog_import': {
        const imported = await importPortableCatalogBundle(this.#deps, frame.bundle);
        if (imported.ok) {
          writeFederationFrame(socket, {
            type: 'catalog_import_res',
            rpcId: frame.rpcId,
            ok: true,
            syncedSkills: imported.syncedSkills,
            syncedRoles: imported.syncedRoles,
            warnings: imported.warnings
          });
        } else {
          writeFederationFrame(socket, {
            type: 'catalog_import_res',
            rpcId: frame.rpcId,
            ok: false,
            statusCode: imported.statusCode,
            error: imported.error,
            message: imported.message
          });
        }
        break;
      }
      case 'signal': {
        this.#onSignal?.(frame);
        break;
      }
      default:
        break;
    }
  }

  async #handleHttpReq(
    socket: Socket,
    frame: Extract<FederationFrame, { type: 'http_req' }>,
    payload?: Buffer
  ): Promise<void> {
    if (
      typeof frame.streamId !== 'string' ||
      typeof frame.method !== 'string' ||
      typeof frame.path !== 'string'
    ) {
      return;
    }
    const selfId = this.#deps.remoteAccess.getSettings().machineId;
    if (frame.hopCount !== undefined && frame.hopCount >= 1) {
      const pathname = frame.path.split('?', 1)[0] ?? '';
      if (
        typeof frame.streamId !== 'string' ||
        typeof frame.method !== 'string' ||
        typeof frame.path !== 'string' ||
        frame.hopCount > 1 ||
        frame.targetMachineId !== selfId ||
        pathname === '/api/m' ||
        pathname.startsWith('/api/m/')
      ) {
        const errPayload = Buffer.from(
          JSON.stringify({
            error: 'federation_hop_limit_exceeded',
            message: 'Federation single-hop limit exceeded; upstream re-forwarding is forbidden.'
          }),
          'utf8'
        );
        writeFederationFrame(socket, {
          type: 'http_res_head',
          streamId: frame.streamId,
          statusCode: 400,
          headers: { 'content-type': 'application/json' },
          isSse: false
        });
        writeFederationFrame(
          socket,
          {
            type: 'http_res_chunk',
            streamId: frame.streamId,
            payloadLength: errPayload.byteLength
          },
          errPayload
        );
        writeFederationFrame(socket, {
          type: 'http_res_end',
          streamId: frame.streamId
        });
        return;
      }
    }
    const bodyStream = frame.end ? undefined : new PassThrough();
    if (bodyStream !== undefined && payload !== undefined && payload.byteLength > 0) {
      bodyStream.write(payload);
    }

    let aborted = false;
    let streamAbort: (() => void) | undefined;
    this.#incomingStreams.set(frame.streamId, {
      ...(bodyStream === undefined ? {} : { bodyStream }),
      abort: () => {
        aborted = true;
        streamAbort?.();
      }
    });

    try {
      const forcedAuthMode: FederatedAuthMode =
        frame.hopCount !== undefined && frame.hopCount >= 1
          ? 'paired_device'
          : frame.authMode;
      const incomingHeaders =
        typeof frame.headers === 'object' && frame.headers !== null
          ? frame.headers
          : {};
      const forwarded = await injectLocalForward(this.#deps, {
        method: frame.method,
        path: frame.path,
        headers: incomingHeaders,
        authMode: forcedAuthMode,
        markFederatedHop: true,
        ...(bodyStream !== undefined ? { payload: bodyStream } : payload !== undefined ? { payload } : {})
      });
      if (aborted || this.#socket !== socket) {
        forwarded.abort();
        return;
      }
      streamAbort = forwarded.abort;
      this.#incomingStreams.set(frame.streamId, {
        ...(bodyStream === undefined ? {} : { bodyStream }),
        abort: () => {
          aborted = true;
          forwarded.abort();
        }
      });

      writeFederationFrame(socket, {
        type: 'http_res_head',
        streamId: frame.streamId,
        statusCode: forwarded.statusCode,
        headers: forwarded.headers,
        isSse: forwarded.isSse
      });

      forwarded.stream.on('data', (chunk: Buffer | string) => {
        if (aborted || this.#socket !== socket) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.byteLength === 0) return;
        writeFederationFrame(
          socket,
          {
            type: 'http_res_chunk',
            streamId: frame.streamId,
            payloadLength: buf.byteLength
          },
          buf
        );
      });

      forwarded.stream.once('end', () => {
        this.#incomingStreams.delete(frame.streamId);
        if (!aborted && this.#socket === socket) {
          writeFederationFrame(socket, {
            type: 'http_res_end',
            streamId: frame.streamId
          });
        }
      });

      forwarded.stream.once('error', (err) => {
        this.#incomingStreams.delete(frame.streamId);
        if (!aborted && this.#socket === socket) {
          writeFederationFrame(socket, {
            type: 'http_res_end',
            streamId: frame.streamId,
            error: err.message
          });
        }
      });
    } catch (error) {
      this.#incomingStreams.delete(frame.streamId);
      if (!aborted && this.#socket === socket) {
        writeFederationFrame(socket, {
          type: 'http_res_head',
          streamId: frame.streamId,
          statusCode: 500,
          headers: { 'content-type': 'application/json' },
          isSse: false
        });
        const errPayload = Buffer.from(
          JSON.stringify({
            error: 'local_forward_failed',
            message: error instanceof Error ? error.message : String(error)
          }),
          'utf8'
        );
        writeFederationFrame(
          socket,
          {
            type: 'http_res_chunk',
            streamId: frame.streamId,
            payloadLength: errPayload.byteLength
          },
          errPayload
        );
        writeFederationFrame(socket, {
          type: 'http_res_end',
          streamId: frame.streamId
        });
      }
    }
  }

  async #handleTransferPush(
    socket: Socket,
    frame: Extract<FederationFrame, { type: 'transfer_push' }>
  ): Promise<void> {
    const selected = await this.#deps.transportSelector.selectBestEndpoint(
      frame.candidates,
      frame.ticket
    );
    if (selected === null) {
      writeFederationFrame(socket, {
        type: 'transfer_push_res',
        rpcId: frame.rpcId,
        ok: false,
        statusCode: 502,
        error: 'p2p_unreachable',
        message: 'No P2P candidate endpoint responded within timeout.',
        p2pUnreachable: true
      });
      return;
    }

    const prepared = await prepareAuthorizedSourceFile(this.#deps, {
      ...(frame.sourceChatId === undefined ? {} : { sourceChatId: frame.sourceChatId }),
      sourcePath: frame.sourcePath
    });
    if (!prepared.ok) {
      writeFederationFrame(socket, {
        type: 'transfer_push_res',
        rpcId: frame.rpcId,
        ok: false,
        statusCode: prepared.statusCode,
        error: prepared.error,
        message: prepared.message
      });
      return;
    }

    const result = await selected.adapter.sendFile({
      candidate: selected.candidate,
      ticket: frame.ticket,
      fileName: prepared.fileName,
      sizeBytes: prepared.sizeBytes,
      sha256: prepared.sha256,
      fromLabel: this.#deps.remoteAccess.getSettings().machineLabel,
      openStream: () => {
        const fd = openSync(prepared.resolvedPath, noFollowReadFlags());
        return createReadStream('', { fd, autoClose: true, highWaterMark: 64 * 1024 });
      }
    });

    if (result.ok) {
      writeFederationFrame(socket, {
        type: 'transfer_push_res',
        rpcId: frame.rpcId,
        ok: true,
        routeUsed: result.routeUsed as DirectTransferRoute,
        savedPath: result.savedPath,
        sizeBytes: result.sizeBytes,
        sha256: result.sha256
      });
    } else {
      writeFederationFrame(socket, {
        type: 'transfer_push_res',
        rpcId: frame.rpcId,
        ok: false,
        statusCode: result.statusCode ?? 502,
        error: result.error ?? 'p2p_transfer_failed',
        message: result.message ?? 'P2P transfer failed.',
        p2pUnreachable: result.statusCode === undefined || result.statusCode >= 500
      });
    }
  }

  async #handleTransferRelayPull(
    socket: Socket,
    frame: Extract<FederationFrame, { type: 'transfer_relay_pull' }>
  ): Promise<void> {
    const opened = await openAuthorizedSourceStream(this.#deps, {
      ...(frame.sourceChatId === undefined ? {} : { sourceChatId: frame.sourceChatId }),
      sourcePath: frame.sourcePath
    });
    if (!opened.ok) {
      writeFederationFrame(socket, {
        type: 'http_res_end',
        streamId: frame.streamId,
        error: opened.message
      });
      return;
    }

    let aborted = false;
    this.#incomingStreams.set(frame.streamId, {
      abort: () => {
        aborted = true;
        opened.stream.destroy();
      }
    });

    opened.stream.on('data', (chunk: Buffer | string) => {
      if (aborted || this.#socket !== socket) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.byteLength === 0) return;
      writeFederationFrame(
        socket,
        {
          type: 'http_res_chunk',
          streamId: frame.streamId,
          payloadLength: buf.byteLength
        },
        buf
      );
    });
    opened.stream.once('end', () => {
      this.#incomingStreams.delete(frame.streamId);
      if (!aborted && this.#socket === socket) {
        writeFederationFrame(socket, {
          type: 'http_res_end',
          streamId: frame.streamId
        });
      }
    });
    opened.stream.once('error', (err) => {
      this.#incomingStreams.delete(frame.streamId);
      if (!aborted && this.#socket === socket) {
        writeFederationFrame(socket, {
          type: 'http_res_end',
          streamId: frame.streamId,
          error: err.message
        });
      }
    });
  }

  async #postJson(
    url: URL,
    bodyJson: string
  ): Promise<{ readonly statusCode: number; readonly body?: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const payloadBuf = Buffer.from(bodyJson, 'utf8');
      const req = transport.request(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(payloadBuf.byteLength)
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer | string) => {
            chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
          });
          res.once('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let body: Record<string, unknown> | undefined;
            try {
              body = JSON.parse(raw) as Record<string, unknown>;
            } catch {
              body = undefined;
            }
            resolve({ statusCode: res.statusCode ?? 0, body });
          });
          res.once('error', reject);
        }
      );
      req.setTimeout(10_000, () => {
        req.destroy(new Error('Request to Hub timed out.'));
      });
      req.once('error', reject);
      req.end(payloadBuf);
    });
  }
}
