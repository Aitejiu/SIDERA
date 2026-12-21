import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  AgentAttachment,
  AgentProfile,
  AgentSession,
  AgentSessionEvent,
  AgentWorkspace,
  RuntimePromptImage,
  SessionState,
  TurnExecutionResult
} from '@sidera/agent';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import type { AskUserAnswers, AskUserBroker } from '../../shared/ask-user-broker.js';
import {
  createChatMetadataStore,
  type AutonomyMode,
  type ChatMetadata,
  type ChatMetadataStore,
  type ChatPermissionMode,
  type ShellRecord
} from '../../shared/chat-metadata-store.js';
import type {
  ChatCoordinationPort,
  ChatSendResult,
  ChatTranscriptSnapshot,
  ChatTranscriptTurn
} from '../../shared/chat-bridge.js';
import {
  createChatRuntimeStatusRegistry,
  type ChatRuntimeStatusRegistry
} from '../../shared/chat-runtime-status.js';
import {
  asRecord,
  badRequest,
  conflict,
  forbidden,
  isHttpError,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import { openSseStream, type SseStream } from '../../shared/sse.js';
import { truncateUtf8Bytes } from '../../shared/utf8.js';

export interface ChatsModuleOptions {
  readonly workspace: AgentWorkspace;
  readonly dataDir: string;
  readonly defaultWorkspaceCwd: string;
  readonly allowedRoots: AllowedWorkspaceRootsPort;
  readonly askUserBroker: AskUserBroker;
  readonly chatMetadataStore?: ChatMetadataStore;
  readonly runtimeStatus?: ChatRuntimeStatusRegistry;
}

export interface ChatsModule {
  readonly name: 'chats';
  readonly coordination: ChatCoordinationPort;
  register(app: FastifyInstance): void;
  dispose(): void;
}

export interface ChatSummary {
  readonly id: string;
  readonly sessionId: string;
  readonly title: string;
  readonly pinned: boolean;
  readonly pinnedAt: string | null;
  readonly archived: boolean;
  readonly unbound: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly workspaceCwd: string | null;
  readonly profileId?: string;
  readonly baseProfileId: string | null;
  readonly permissionMode: ChatPermissionMode | null;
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
  readonly autonomyMode: AutonomyMode | null;
  readonly lastReadAt: string | null;
  readonly unreadCompletedAt: string | null;
  readonly lastRuntimeSwitchNotice: ChatMetadata['lastRuntimeSwitchNotice'];
  readonly shellRecords: readonly ShellRecord[];
  readonly stagedShares: ChatMetadata['stagedShares'];
  readonly deliveredShares: ChatMetadata['deliveredShares'];
  readonly forkContext: string | null;
}

interface ChatSseEvent {
  readonly seq: number;
  readonly kind: string;
  readonly [key: string]: unknown;
}

interface ChatEventHub {
  readonly events: ChatSseEvent[];
  nextSeq: number;
  readonly clients: Set<SseStream>;
  append(payload: Record<string, unknown>): ChatSseEvent;
  closeAll(): void;
}

const AUTONOMY_MODES: readonly AutonomyMode[] = [
  'plan_then_merge_gate',
  'auto_until_merge_gate',
  'full_local_auto'
];

const SHADOW_PROFILE_PREFIX = '__chat_perm__';
const MAX_SHELL_OUTPUT_BYTES = 64 * 1024;
const MAX_SHELL_COLLECT_BYTES = 2 * 1024 * 1024;

function isShadowProfileId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(SHADOW_PROFILE_PREFIX);
}

function shadowProfileId(sessionId: string): string {
  return `${SHADOW_PROFILE_PREFIX}${sessionId}`;
}

function parsePermissionMode(value: unknown): ChatPermissionMode | null {
  if (value === null) return null;
  if (value === 'full-access' || value === 'read-only' || value === 'inherit') {
    return value;
  }
  throw badRequest('permissionMode must be full-access, read-only, inherit, or null');
}

function metadataBaseNeedsWrite(
  existing: ChatMetadata,
  targetBaseProfileId: string,
  body: Record<string, unknown>,
  hasPermissionPatch: boolean
): boolean {
  if (existing.baseProfileId === targetBaseProfileId) return false;
  return (
    existing.baseProfileId === null ||
    body.profileId !== undefined ||
    hasPermissionPatch
  );
}

function publicSessionState(state: SessionState, metadata: ChatMetadata): SessionState {
  if (!state.profileId || !isShadowProfileId(state.profileId)) return state;
  if (metadata.baseProfileId) {
    return { ...state, profileId: metadata.baseProfileId };
  }
  const { profileId: _hiddenProfileId, ...rest } = state;
  return rest;
}

function requireParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badRequest(`${key} is required`);
  }
  return value.trim();
}

function deriveChatTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return 'New chat';
  return collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
}

function parseAfterSeq(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw badRequest('afterSeq must be a non-negative number');
  }
  return parsed;
}

function parseAutonomyMode(value: unknown): AutonomyMode {
  if (typeof value !== 'string' || !(AUTONOMY_MODES as readonly string[]).includes(value)) {
    throw badRequest(
      'autonomyMode must be plan_then_merge_gate, auto_until_merge_gate, or full_local_auto'
    );
  }
  return value as AutonomyMode;
}

function parseAttachments(value: unknown): AgentAttachment[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw badRequest('attachments must be an array');
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw badRequest(`attachments[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.path !== 'string' || record.path.trim().length === 0) {
      throw badRequest(`attachments[${index}].path must be a non-empty string`);
    }
    const attachment: {
      path: string;
      mediaType?: string;
      kind?: 'image' | 'text' | 'file';
      lines?: string;
    } = { path: record.path };
    if (record.mediaType !== undefined) {
      if (typeof record.mediaType !== 'string') {
        throw badRequest(`attachments[${index}].mediaType must be a string`);
      }
      attachment.mediaType = record.mediaType;
    }
    if (record.kind !== undefined) {
      if (record.kind !== 'image' && record.kind !== 'text' && record.kind !== 'file') {
        throw badRequest(`attachments[${index}].kind is invalid`);
      }
      attachment.kind = record.kind;
    }
    if (record.lines !== undefined) {
      if (typeof record.lines !== 'string') {
        throw badRequest(`attachments[${index}].lines must be a string`);
      }
      attachment.lines = record.lines;
    }
    return attachment;
  });
}

function parseImages(value: unknown): RuntimePromptImage[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw badRequest('images must be an array');
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw badRequest(`images[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.path !== 'string' || record.path.trim().length === 0) {
      throw badRequest(`images[${index}].path must be a non-empty string`);
    }
    const image: { path: string; mediaType?: string } = { path: record.path };
    if (record.mediaType !== undefined) {
      if (typeof record.mediaType !== 'string') {
        throw badRequest(`images[${index}].mediaType must be a string`);
      }
      image.mediaType = record.mediaType;
    }
    return image;
  });
}

interface UploadedFileInput {
  readonly relativePath?: string;
  readonly absolutePath: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

function parseUploadedFiles(value: unknown): UploadedFileInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw badRequest('uploadedFiles must be an array');
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw badRequest(`uploadedFiles[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.absolutePath !== 'string' || record.absolutePath.trim().length === 0) {
      throw badRequest(`uploadedFiles[${index}].absolutePath must be a non-empty string`);
    }
    if (typeof record.fileName !== 'string' || record.fileName.trim().length === 0) {
      throw badRequest(`uploadedFiles[${index}].fileName must be a non-empty string`);
    }
    if (typeof record.mimeType !== 'string' || record.mimeType.trim().length === 0) {
      throw badRequest(`uploadedFiles[${index}].mimeType must be a non-empty string`);
    }
    if (
      typeof record.sizeBytes !== 'number' ||
      !Number.isFinite(record.sizeBytes) ||
      record.sizeBytes < 0
    ) {
      throw badRequest(`uploadedFiles[${index}].sizeBytes must be a non-negative number`);
    }
    if (
      record.relativePath !== undefined &&
      record.relativePath !== null &&
      typeof record.relativePath !== 'string'
    ) {
      throw badRequest(`uploadedFiles[${index}].relativePath must be a string`);
    }
    return {
      ...(typeof record.relativePath === 'string' && record.relativePath.trim().length > 0
        ? { relativePath: record.relativePath.trim() }
        : {}),
      absolutePath: record.absolutePath.trim(),
      fileName: record.fileName.trim(),
      mimeType: record.mimeType.trim(),
      sizeBytes: record.sizeBytes
    };
  });
}

const IMAGE_FILE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.svg',
  '.avif',
  '.ico'
]);

function isUploadedImage(file: UploadedFileInput): boolean {
  if (file.mimeType.toLowerCase().startsWith('image/')) return true;
  const dot = file.fileName.lastIndexOf('.');
  const ext = dot === -1 ? '' : file.fileName.slice(dot).toLowerCase();
  return IMAGE_FILE_EXTENSIONS.has(ext);
}

function buildShellEnv(): NodeJS.ProcessEnv {
  return {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    HOME: process.env.HOME ?? os.homedir(),
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
    ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    LANG: process.env.LANG ?? 'C.UTF-8',
    LC_ALL: process.env.LC_ALL ?? 'C.UTF-8',
    TERM: 'dumb'
  };
}

interface ShellCommandOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly error?: string;
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<ShellCommandOutcome> {
  return new Promise((resolve) => {
    const startedAtMs = Date.now();
    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflowed = false;
    let timedOut = false;
    let settled = false;
    let spawnError: string | undefined;

    const detached = process.platform !== 'win32';
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      env: buildShellEnv(),
      shell: false,
      detached,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const terminate = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (detached && typeof pid === 'number' && pid > 0) {
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          // Fall back to direct child termination when the process group is gone.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Process already gone.
      }
    };

    const appendChunk = (chunks: Buffer[], chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      const current = stream === 'stdout' ? stdoutBytes : stderrBytes;
      if (current >= MAX_SHELL_COLLECT_BYTES) {
        overflowed = true;
        return;
      }
      const remaining = MAX_SHELL_COLLECT_BYTES - current;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      if (slice.length < chunk.length) overflowed = true;
      chunks.push(slice);
      if (stream === 'stdout') stdoutBytes += slice.length;
      else stderrBytes += slice.length;
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(stdoutChunks, chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(stderrChunks, chunk, 'stderr'));

    const timer = setTimeout(() => {
      timedOut = true;
      terminate('SIGTERM');
      const killTimer = setTimeout(() => {
        terminate('SIGKILL');
      }, 400);
      killTimer.unref?.();
    }, timeoutMs);

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
      const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
      const cappedStdout = truncateUtf8Bytes(rawStdout, MAX_SHELL_OUTPUT_BYTES);
      const cappedStderr = truncateUtf8Bytes(rawStderr, MAX_SHELL_OUTPUT_BYTES);
      stdoutChunks = [];
      stderrChunks = [];
      resolve({
        exitCode,
        stdout: cappedStdout.text,
        stderr: cappedStderr.text,
        truncated:
          overflowed ||
          cappedStdout.truncated ||
          cappedStderr.truncated ||
          stdoutBytes > MAX_SHELL_OUTPUT_BYTES ||
          stderrBytes > MAX_SHELL_OUTPUT_BYTES,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        ...(spawnError !== undefined ? { error: spawnError } : {})
      });
    };

    child.on('error', (err) => {
      spawnError = err.message;
      finish(null);
    });
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : null);
    });
  });
}

export function createChatsModule(options: ChatsModuleOptions): ChatsModule {
  const { workspace, defaultWorkspaceCwd, allowedRoots, askUserBroker } = options;
  const dataDir = path.resolve(options.dataDir);
  const metadataStore =
    options.chatMetadataStore ?? createChatMetadataStore(dataDir);
  const runtimeStatus =
    options.runtimeStatus ?? createChatRuntimeStatusRegistry();

  const sessions = new Map<string, AgentSession>();
  const unsubscribers = new Map<string, () => void>();
  const hubs = new Map<string, ChatEventHub>();
  const activeStreams = new Set<SseStream>();
  let disposed = false;

  const isRunning = (sessionId: string): boolean => runtimeStatus.isRunning(sessionId);

  const realDataDir = (() => {
    try {
      return fs.realpathSync(dataDir);
    } catch {
      return path.resolve(dataDir);
    }
  })();
  const protectedUploadRoots = [
    path.resolve(dataDir, 'l4'),
    path.resolve(dataDir, 'agent'),
    path.resolve(realDataDir, 'l4'),
    path.resolve(realDataDir, 'agent')
  ];
  const pathInsideDir = (child: string, parent: string): boolean =>
    child === parent || child.startsWith(`${parent}${path.sep}`);
  const isProtectedUploadPath = (targetPath: string): boolean => {
    const resolved = path.resolve(targetPath);
    return protectedUploadRoots.some((root) => pathInsideDir(resolved, root));
  };
  const assertSafeUploadedFilePath = (session: AgentSession, absolutePath: string): string => {
    const reject = () =>
      forbidden('Uploaded file path is outside allowed upload roots', 'upload_path_forbidden');
    if (
      typeof absolutePath !== 'string' ||
      absolutePath.trim().length === 0 ||
      absolutePath.includes('\0')
    ) {
      throw reject();
    }
    let real: string;
    try {
      const stat = fs.lstatSync(absolutePath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw reject();
      real = fs.realpathSync(absolutePath);
    } catch (error) {
      if (isHttpError(error)) throw error;
      throw reject();
    }
    if (isProtectedUploadPath(absolutePath) || isProtectedUploadPath(real)) {
      throw reject();
    }
    const chatUploadsDir = path.join(realDataDir, 'chat-uploads', session.id);
    let permitted = pathInsideDir(real, chatUploadsDir);
    if (!permitted) {
      const metadata = metadataStore.get(session.id);
      const unbound = metadata?.unbound === true;
      if (!unbound) {
        try {
          const realCwd = fs.realpathSync(path.resolve(session.state.cwd));
          const workspaceUploadsDir = path.join(realCwd, '.sidera-uploads');
          if (pathInsideDir(real, workspaceUploadsDir)) permitted = true;
        } catch {
          // Missing workspace cwd cannot authorize upload paths.
        }
      }
    }
    if (!permitted) {
      try {
        permitted =
          typeof allowedRoots.isPathAllowed === 'function'
            ? allowedRoots.isPathAllowed(real)
            : allowedRoots.isAllowedRoot(real);
      } catch {
        permitted = false;
      }
    }
    if (!permitted) throw reject();
    return real;
  };

  const supportsNativeVision = async (
    runtimeId: string,
    model: string | null
  ): Promise<boolean> => {
    let runtimeImages = true;
    try {
      const probe = await workspace.runtime.probe(runtimeId);
      if (probe?.capabilities && typeof probe.capabilities.images === 'boolean') {
        runtimeImages = probe.capabilities.images;
      }
    } catch {
      // Runtime probe failure keeps the conservative runtime default.
    }
    if (!runtimeImages) return false;
    if (!model || model.trim().length === 0) return true;
    try {
      const models = await workspace.runtime.listModels(runtimeId);
      const match = models.find((entry) => entry.id === model);
      if (match && typeof match.supportsImages === 'boolean') {
        return match.supportsImages;
      }
    } catch {
      // Model lookup failure falls back to the runtime capability flag.
    }
    return true;
  };

  const prepareUploadedInput = async (params: {
    readonly session: AgentSession;
    readonly text: string;
    readonly uploadedFiles?: readonly UploadedFileInput[];
    readonly attachments?: readonly AgentAttachment[];
    readonly images?: readonly RuntimePromptImage[];
  }): Promise<{
    readonly text: string;
    readonly attachments?: readonly AgentAttachment[];
    readonly images?: readonly RuntimePromptImage[];
  }> => {
    const uploaded = params.uploadedFiles ?? [];
    const legacyAttachments = params.attachments ?? [];
    if (uploaded.length === 0 && legacyAttachments.length === 0) {
      return {
        text: params.text,
        ...(params.images !== undefined ? { images: params.images } : {})
      };
    }
    const legacyIsImage = (attachment: AgentAttachment): boolean => {
      if (attachment.kind === 'image') return true;
      if (attachment.kind === 'text') return false;
      const dot = attachment.path.lastIndexOf('.');
      const ext = dot === -1 ? '' : attachment.path.slice(dot).toLowerCase();
      return IMAGE_FILE_EXTENSIONS.has(ext);
    };
    const hasImage =
      uploaded.some((file) => isUploadedImage(file)) ||
      legacyAttachments.some((attachment) => legacyIsImage(attachment));
    const nativeVision = hasImage
      ? await supportsNativeVision(params.session.state.runtimeId, params.session.state.model ?? null)
      : false;
    const computedAttachments: AgentAttachment[] = [];
    const promptLines: string[] = [];
    for (const file of uploaded) {
      const safeAbsolutePath = assertSafeUploadedFilePath(params.session, file.absolutePath);
      const image = isUploadedImage(file);
      const pathRef = file.relativePath && file.relativePath.length > 0 ? file.relativePath : file.absolutePath;
      if (image && nativeVision && file.sizeBytes <= 8 * 1024 * 1024) {
        computedAttachments.push({
          path: safeAbsolutePath,
          mediaType: file.mimeType,
          kind: 'image'
        });
        promptLines.push(
          `[已上传图片: ${file.fileName} -> ${pathRef} (${file.sizeBytes} bytes)]`
        );
      } else {
        promptLines.push(
          `[已上传文件: ${file.fileName} -> ${pathRef} (${file.sizeBytes} bytes)]`
        );
      }
    }
    for (const attachment of legacyAttachments) {
      if (attachment.lines !== undefined || attachment.kind === 'text') {
        computedAttachments.push(attachment);
        continue;
      }
      const image = legacyIsImage(attachment);
      const absolutePath = path.isAbsolute(attachment.path)
        ? attachment.path
        : path.resolve(params.session.state.cwd, attachment.path);
      let sizeBytes = 0;
      try {
        const stat = fs.statSync(absolutePath);
        if (stat.isFile()) sizeBytes = stat.size;
      } catch {
        sizeBytes = 0;
      }
      const fileName = path.basename(attachment.path) || attachment.path;
      if (image && nativeVision && sizeBytes > 0 && sizeBytes <= 8 * 1024 * 1024) {
        const safeAbsolutePath = assertSafeUploadedFilePath(params.session, absolutePath);
        computedAttachments.push({
          ...attachment,
          path: safeAbsolutePath,
          kind: 'image'
        });
        promptLines.push(
          `[已上传图片: ${fileName} -> ${attachment.path} (${sizeBytes} bytes)]`
        );
      } else {
        promptLines.push(
          `[已上传文件: ${fileName} -> ${attachment.path} (${sizeBytes} bytes)]`
        );
      }
    }
    const baseText = params.text.trim();
    const combinedText = [baseText, ...promptLines].filter((line) => line.length > 0).join('\n');
    return {
      text: combinedText,
      ...(computedAttachments.length > 0 ? { attachments: computedAttachments } : {}),
      ...(params.images !== undefined ? { images: params.images } : {})
    };
  };

  const ensureHub = (sessionId: string): ChatEventHub => {
    const existing = hubs.get(sessionId);
    if (existing) return existing;
    const events: ChatSseEvent[] = [];
    const clients = new Set<SseStream>();
    const hub: ChatEventHub = {
      events,
      nextSeq: 1,
      clients,
      append(payload: Record<string, unknown>): ChatSseEvent {
        const event = { ...payload, seq: hub.nextSeq } as ChatSseEvent;
        hub.nextSeq += 1;
        events.push(event);
        if (events.length > 2000) events.splice(0, events.length - 2000);
        for (const client of [...clients]) {
          if (client.closed) {
            clients.delete(client);
            continue;
          }
          client.send(event);
        }
        return event;
      },
      closeAll(): void {
        for (const client of [...clients]) {
          client.close();
        }
        clients.clear();
      }
    };
    hubs.set(sessionId, hub);
    return hub;
  };

  const ensureMetadataForState = (state: SessionState): ChatMetadata => {
    const existing = metadataStore.get(state.sessionId);
    if (existing) {
      const needsWorkspace = !existing.unbound && existing.workspaceCwd === null;
      const needsBaseProfile = existing.baseProfileId === null;
      if (needsWorkspace || needsBaseProfile) {
        const inferredBaseProfileId =
          existing.baseProfileId ??
          (state.profileId && !isShadowProfileId(state.profileId)
            ? state.profileId
            : 'assistant');
        return metadataStore.upsert(state.sessionId, {
          ...(needsWorkspace ? { workspaceCwd: state.cwd } : {}),
          ...(needsBaseProfile ? { baseProfileId: inferredBaseProfileId } : {})
        });
      }
      return existing;
    }
    return metadataStore.ensureDefault(state.sessionId, {
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      workspaceCwd: state.cwd,
      baseProfileId:
        state.profileId && !isShadowProfileId(state.profileId)
          ? state.profileId
          : 'assistant'
    });
  };

  const buildSummary = (
    state: SessionState,
    metadata: ChatMetadata,
    running: boolean
  ): ChatSummary => {
    const displayProfileId =
      metadata.baseProfileId ??
      (state.profileId && !isShadowProfileId(state.profileId)
        ? state.profileId
        : undefined);
    return {
    id: state.sessionId,
    sessionId: state.sessionId,
    title: metadata.title,
    pinned: metadata.pinned,
    pinnedAt: metadata.pinnedAt,
    archived: metadata.archived,
    unbound: metadata.unbound,
    createdAt: metadata.createdAt || state.createdAt,
    updatedAt: metadata.updatedAt || state.updatedAt,
    runtimeId: state.runtimeId,
    cwd: metadata.unbound ? null : (metadata.workspaceCwd ?? state.cwd),
    workspaceCwd: metadata.unbound ? null : (metadata.workspaceCwd ?? state.cwd),
    ...(displayProfileId !== undefined ? { profileId: displayProfileId } : {}),
    baseProfileId: metadata.baseProfileId,
    permissionMode: metadata.permissionMode,
    model: state.model ?? null,
    effort: state.effort ?? null,
    turnCount: state.turnCount,
    running,
    status: running ? 'running' : 'idle',
    parentChatId: metadata.parentChatId,
    spaceId: metadata.spaceId,
    demandId: metadata.demandId,
    subtopicId: metadata.subtopicId,
    subtopic: metadata.subtopic,
    branch: metadata.branch,
    worktreePath: metadata.worktreePath,
    repoRoot: metadata.repoRoot,
    isWorktree: metadata.isWorktree,
    roleKind: metadata.roleKind,
    autonomyMode: metadata.autonomyMode,
    lastReadAt: metadata.lastReadAt,
    unreadCompletedAt: metadata.unreadCompletedAt,
    lastRuntimeSwitchNotice: metadata.lastRuntimeSwitchNotice,
    shellRecords: metadata.shellRecords,
    stagedShares: metadata.stagedShares,
    deliveredShares: metadata.deliveredShares,
    forkContext: metadata.forkContext ?? null
  };
  };

  const resolveBaseProfileId = (
    metadata: ChatMetadata,
    state: SessionState
  ): string =>
    metadata.baseProfileId ??
    (state.profileId && !isShadowProfileId(state.profileId)
      ? state.profileId
      : 'assistant');

  const ensureShadowProfile = (
    sessionId: string,
    baseProfileId: string,
    permissionMode: ChatPermissionMode
  ): AgentProfile => {
    const base = workspace.profiles.getProfile(baseProfileId);
    if (!base) {
      throw notFound(`Profile not found: ${baseProfileId}`, 'profile_not_found');
    }
    return workspace.profiles.upsertProfile({
      ...base,
      id: shadowProfileId(sessionId),
      name: base.name || baseProfileId,
      description: base.description || `Session permissions for ${baseProfileId}`,
      skillSlugs: [...base.skillSlugs],
      mcpServerNames: [...base.mcpServerNames],
      permissions: {
        ...(base.permissions ?? {}),
        mode: permissionMode
      }
    });
  };

  const removeShadowProfile = (sessionId: string): void => {
    try {
      workspace.profiles.removeProfile(shadowProfileId(sessionId));
    } catch {
      // Shadow profile cleanup is best-effort.
    }
  };

  const attachSession = (session: AgentSession): AgentSession => {
    const existing = sessions.get(session.id);
    if (existing) return existing;
    const metadata = ensureMetadataForState(session.state);
    sessions.set(session.id, session);
    if (
      !metadata.unbound &&
      session.state.cwd &&
      !allowedRoots.isAllowedRoot(session.state.cwd)
    ) {
      allowedRoots.registerRoot(session.state.cwd);
    }
    const hub = ensureHub(session.id);
    const unsubscribe = session.events((event: AgentSessionEvent) => {
      hub.append({ ...(event as unknown as Record<string, unknown>), sessionId: session.id });
    });
    unsubscribers.set(session.id, unsubscribe);
    return session;
  };

  const ensureSession = async (sessionId: string): Promise<AgentSession> => {
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    const state = await workspace.sessionStore.loadSessionState(sessionId);
    if (!state) throw notFound(`Chat session not found: ${sessionId}`, 'chat_not_found');
    const session = await workspace.openSession({ sessionId });
    return attachSession(session);
  };

  const replaceSessionWithState = async (
    session: AgentSession,
    patch: Partial<SessionState>
  ): Promise<AgentSession> => {
    const sessionId = session.id;
    const nextState: SessionState = {
      ...session.state,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    const unsubscribe = unsubscribers.get(sessionId);
    unsubscribe?.();
    unsubscribers.delete(sessionId);
    sessions.delete(sessionId);
    await session.dispose();
    await workspace.sessionStore.saveSessionState(sessionId, nextState);
    const reopened = await workspace.openSession({ sessionId });
    return attachSession(reopened);
  };

  const launchBackgroundSend = (
    session: AgentSession,
    hub: ChatEventHub,
    sendInput: { readonly text: string; readonly attachments?: readonly AgentAttachment[] },
    sendOptions: { readonly inputId: string; readonly images?: readonly RuntimePromptImage[] }
  ): void => {
    const sessionId = session.id;
    runtimeStatus.markRunning(sessionId, true);
    hub.append({
      kind: 'chat_status',
      sessionId,
      running: true,
      status: 'running',
      timestamp: new Date().toISOString()
    });
    void (async () => {
      let settled: TurnExecutionResult | null = null;
      let failure: unknown = null;
      try {
        settled = await session.send(sendInput, sendOptions);
      } catch (err) {
        failure = err;
      }
      const failureRecord =
        typeof failure === 'object' && failure !== null
          ? (failure as { readonly code?: unknown })
          : null;
      if (failureRecord?.code === 'turn_active') {
        hub.append({
          kind: 'turn_failed',
          sessionId,
          error: failure instanceof Error ? failure.message : String(failure),
          timestamp: new Date().toISOString()
        });
        return;
      }
      runtimeStatus.markRunning(sessionId, false);
      try {
        const latest = await workspace.sessionStore.loadSessionState(sessionId);
        if (latest) {
          metadataStore.upsert(sessionId, {
            updatedAt: latest.updatedAt,
            lastReadAt: null,
            unreadCompletedAt: new Date().toISOString()
          });
        }
      } catch {
        // Index persistence is best-effort after turn settlement.
      }
      if (failure !== null) {
        hub.append({
          kind: 'turn_failed',
          sessionId,
          error: failure instanceof Error ? failure.message : String(failure),
          timestamp: new Date().toISOString()
        });
      } else if (settled) {
        hub.append({
          kind: 'turn_settled',
          sessionId,
          result: settled,
          timestamp: new Date().toISOString()
        });
      }
      hub.append({
        kind: 'chat_status',
        sessionId,
        running: false,
        status: 'idle',
        timestamp: new Date().toISOString()
      });
    })();
  };

  const unsubscribeAskRequest = askUserBroker.onRequest((request) => {
    const hub = ensureHub(request.sessionId);
    hub.append({
      kind: 'ask_user_requested',
      requestId: request.requestId,
      sessionId: request.sessionId,
      questions: request.questions
    });
  });
  const unsubscribeAskResolved = askUserBroker.onResolved((event) => {
    const hub = ensureHub(event.sessionId);
    hub.append({
      kind: 'ask_user_resolved',
      requestId: event.requestId,
      sessionId: event.sessionId
    });
  });

  const sendMessage: ChatCoordinationPort['sendMessage'] = async (
    chatId,
    text,
    sendOpts = {}
  ): Promise<ChatSendResult> => {
    const session = await ensureSession(chatId);
    const deliveryMode = sendOpts.deliveryMode ?? 'send';
    if (isRunning(chatId) && deliveryMode === 'queue') {
      const queued = await session.enqueue({ text });
      return { mode: 'queued', sessionId: chatId, queued };
    }
    if (isRunning(chatId) && deliveryMode === 'steer') {
      const outcome = await session.steer(text);
      return { mode: 'steered', sessionId: chatId, outcome };
    }
    const metadata = ensureMetadataForState(session.state);
    if (!metadata.title || metadata.title.trim().length === 0) {
      metadataStore.upsert(chatId, { title: deriveChatTitle(text) });
    }
    metadataStore.upsert(chatId, { updatedAt: new Date().toISOString() });
    const hub = ensureHub(chatId);
    if (!isRunning(chatId)) {
      const inputId = randomUUID();
      launchBackgroundSend(session, hub, { text }, { inputId });
      return { mode: 'started', sessionId: chatId, inputId };
    }
    if (deliveryMode === 'steer') {
      const outcome = await session.steer(text);
      return { mode: 'steered', sessionId: chatId, outcome };
    }
    const queued = await session.enqueue({ text });
    return { mode: 'queued', sessionId: chatId, queued };
  };

  const waitForRuntimeIdle = async (
    sessionId: string,
    timeoutMs: number
  ): Promise<void> => {
    const startedAt = Date.now();
    while (runtimeStatus.isRunning(sessionId) && Date.now() - startedAt < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const readTranscript = async (chatId: string): Promise<ChatTranscriptSnapshot | null> => {
    try {
      const session = await ensureSession(chatId);
      const metadata = ensureMetadataForState(session.state);
      const ledger = await session.readLedger();
      const turns: ChatTranscriptTurn[] = [];
      for (const entry of ledger) {
        if (entry.kind !== 'turn_completed') continue;
        turns.push({
          turnNumber: entry.turnNumber,
          turnId: entry.turnId,
          runtimeId: entry.runtimeId,
          model: entry.model,
          userText: entry.userText,
          assistantText: entry.assistantText,
          toolSummaries: entry.toolSummaries,
          timestamp: entry.timestamp
        });
      }
      const displayProfileId =
        metadata.baseProfileId ??
        (session.state.profileId && !isShadowProfileId(session.state.profileId)
          ? session.state.profileId
          : undefined);
      return {
        chatId,
        sessionId: chatId,
        title: metadata.title || deriveChatTitle(turns[0]?.userText ?? ''),
        cwd: metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd),
        unbound: metadata.unbound,
        runtimeId: session.state.runtimeId,
        ...(displayProfileId !== undefined ? { profileId: displayProfileId } : {}),
        metadata,
        turns
      };
    } catch (err) {
      if (isHttpError(err) && err.statusCode === 404) return null;
      throw err;
    }
  };

  const summaryForChat = async (chatId: string): Promise<Record<string, unknown> | null> => {
    try {
      const session = await ensureSession(chatId);
      const metadata = ensureMetadataForState(session.state);
      return buildSummary(session.state, metadata, isRunning(chatId)) as unknown as Record<
        string,
        unknown
      >;
    } catch (err) {
      if (isHttpError(err) && err.statusCode === 404) return null;
      throw err;
    }
  };

  const coordination: ChatCoordinationPort = {
    metadataStore,
    publishEvent(sessionId: string, payload: Record<string, unknown>): void {
      ensureHub(sessionId).append(payload);
    },
    async ensureAttached(chatId: string): Promise<void> {
      await ensureSession(chatId);
    },
    readTranscript,
    sendMessage,
    getSummary: summaryForChat
  };

  const deleteChat = async (
    id: string,
    optionsForDelete: { readonly force: boolean }
  ): Promise<Record<string, unknown>> => {
    const session = await ensureSession(id);
    if (isRunning(id)) {
      throw conflict('Chat is currently running and cannot be deleted', 'chat_busy');
    }
    const metadata = ensureMetadataForState(session.state);
    if (!metadata.archived && !optionsForDelete.force) {
      throw conflict(
        'Archive the chat before deleting it, or pass force=1',
        'chat_not_archived'
      );
    }
    const metadataSnapshot = metadata;
    const unsubscribe = unsubscribers.get(id);
    unsubscribe?.();
    unsubscribers.delete(id);
    sessions.delete(id);
    runtimeStatus.markRunning(id, false);
    const hub = hubs.get(id);
    if (hub) hub.closeAll();
    hubs.delete(id);
    await workspace.deleteSession(id);
    removeShadowProfile(id);
    metadataStore.remove(id);
    const clearedParentIds = metadataStore.clearParentReferences(id);
    if (metadataSnapshot.unbound) {
      const unboundDir = path.join(dataDir, 'l4', 'unbound', id);
      try {
        fs.rmSync(unboundDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of isolated unbound directory.
      }
    }
    for (const childId of clearedParentIds) {
      const childHub = hubs.get(childId);
      childHub?.append({
        kind: 'chat_updated',
        sessionId: childId,
        parentChatId: null,
        timestamp: new Date().toISOString()
      });
    }
    return { deleted: true, sessionId: id, clearedParentIds };
  };

  return {
    name: 'chats',
    coordination,

    register(app: FastifyInstance): void {
      app.get('/api/chats', async () => {
        const states = await workspace.listSessions();
        const chats: ChatSummary[] = [];
        for (const state of states) {
          const metadata = ensureMetadataForState(state);
          const isPeerLineage =
            metadata.parentChatId !== null || metadata.demandId !== null;
          if (state.sessionId.startsWith('l2-') && !isPeerLineage) continue;
          if (!metadata.unbound) {
            allowedRoots.registerRoot(metadata.workspaceCwd ?? state.cwd);
          }
          chats.push(buildSummary(state, metadata, isRunning(state.sessionId)));
        }
        chats.sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
          if (timeDiff !== 0) return timeDiff;
          return a.sessionId.localeCompare(b.sessionId);
        });
        return { chats };
      });

      app.post('/api/chats', async (request) => {
        const body = asRecord(request.body);
        if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== 'string') {
          throw badRequest('cwd must be a string or null');
        }
        if (body.unbound !== undefined && typeof body.unbound !== 'boolean') {
          throw badRequest('unbound must be a boolean');
        }
        if (body.profileId !== undefined && typeof body.profileId !== 'string') {
          throw badRequest('profileId must be a string');
        }
        if (body.runtimeId !== undefined && typeof body.runtimeId !== 'string') {
          throw badRequest('runtimeId must be a string');
        }
        if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
          throw badRequest('model must be a string');
        }
        if (body.effort !== undefined && body.effort !== null && typeof body.effort !== 'string') {
          throw badRequest('effort must be a string');
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          throw badRequest('title must be a string');
        }
        if (body.name !== undefined && typeof body.name !== 'string') {
          throw badRequest('name must be a string');
        }
        if (body.parentChatId !== undefined && body.parentChatId !== null && typeof body.parentChatId !== 'string') {
          throw badRequest('parentChatId must be a string or null');
        }
        if (body.autonomyMode !== undefined && body.autonomyMode !== null) {
          parseAutonomyMode(body.autonomyMode);
        }
        if (body.permissionMode !== undefined) {
          parsePermissionMode(body.permissionMode);
        }
        const optionalStringFields = [
          'spaceId',
          'demandId',
          'subtopicId',
          'subtopic',
          'branch',
          'worktreePath',
          'repoRoot',
          'roleKind'
        ] as const;
        for (const field of optionalStringFields) {
          if (
            body[field] !== undefined &&
            body[field] !== null &&
            typeof body[field] !== 'string'
          ) {
            throw badRequest(`${field} must be a string or null`);
          }
        }
        if (body.isWorktree !== undefined && typeof body.isWorktree !== 'boolean') {
          throw badRequest('isWorktree must be a boolean');
        }
        if (body.text !== undefined && typeof body.text !== 'string') {
          throw badRequest('text must be a string');
        }
        const uploadedFiles = parseUploadedFiles(body.uploadedFiles);
        const attachments = parseAttachments(body.attachments);
        const images = parseImages(body.images);
        const hasInitialFiles =
          (uploadedFiles !== undefined && uploadedFiles.length > 0) ||
          (attachments !== undefined && attachments.length > 0) ||
          (images !== undefined && images.length > 0);
        const shouldLaunchInitial =
          body.text !== undefined ||
          uploadedFiles !== undefined ||
          attachments !== undefined ||
          images !== undefined;
        if (
          shouldLaunchInitial &&
          (typeof body.text !== 'string' || body.text.trim().length === 0) &&
          !hasInitialFiles
        ) {
          throw badRequest('text must be a non-empty string');
        }

        const profileId =
          typeof body.profileId === 'string' && body.profileId.trim().length > 0
            ? body.profileId.trim()
            : undefined;
        const profile = profileId ? workspace.profiles.getProfile(profileId) : null;
        if (profileId && !profile) {
          throw notFound(`Profile not found: ${profileId}`, 'profile_not_found');
        }
        const baseProfileId = profile?.id ?? 'assistant';
        const permissionMode =
          body.permissionMode === undefined ? null : parsePermissionMode(body.permissionMode);
        const runtimeId =
          typeof body.runtimeId === 'string' && body.runtimeId.trim().length > 0
            ? body.runtimeId.trim()
            : (profile?.preferredRuntimeId ?? 'claude');
        let model =
          typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim()
            : undefined;
        if (!model) {
          if (runtimeId === 'antigravity') {
            model = 'gemini-4-neon';
          } else if (profile?.preferredModel) {
            model = profile.preferredModel;
          }
        }
        const effort =
          typeof body.effort === 'string' && body.effort.trim().length > 0
            ? body.effort.trim()
            : undefined;

        const unbound = body.unbound === true || body.cwd === null;
        const sessionId = `sess-${randomUUID()}`;
        let cwd: string;
        if (unbound) {
          const unboundDir = path.join(dataDir, 'l4', 'unbound', sessionId);
          fs.mkdirSync(unboundDir, { recursive: true, mode: 0o700 });
          try {
            fs.chmodSync(unboundDir, 0o700);
          } catch {
            // Best-effort mode enforcement.
          }
          cwd = unboundDir;
        } else {
          cwd = path.resolve(
            typeof body.cwd === 'string' && body.cwd.trim().length > 0
              ? body.cwd.trim()
              : defaultWorkspaceCwd
          );
          if (
            request.accessContext?.authMode !== 'local_loopback' &&
            !allowedRoots.isAllowedRoot(cwd)
          ) {
            throw forbidden(
              'Remote callers may only open chats inside registered workspace roots',
              'local_owner_required'
            );
          }
          if (
            typeof body.parentChatId === 'string' &&
            body.parentChatId.trim().length > 0
          ) {
            try {
              allowedRoots.registerRoot(cwd);
            } catch {
              // Ignore registration errors; session attach will retry.
            }
          }
        }

        if (permissionMode !== null) {
          ensureShadowProfile(sessionId, baseProfileId, permissionMode);
        }
        const sessionProfileId =
          permissionMode !== null ? shadowProfileId(sessionId) : profileId;
        let session: AgentSession;
        try {
          session = await workspace.createSession({
            sessionId,
            cwd,
            ...(sessionProfileId !== undefined ? { profileId: sessionProfileId } : {}),
            runtimeId,
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(typeof body.name === 'string' && body.name.trim().length > 0
              ? { name: body.name.trim() }
              : {})
          });
        } catch (error) {
          if (permissionMode !== null) removeShadowProfile(sessionId);
          throw error;
        }
        attachSession(session);
        const state = session.state;
        const initialText = typeof body.text === 'string' ? body.text : '';
        const titleRaw = typeof body.title === 'string' ? body.title.trim() : '';
        const title =
          titleRaw.length > 0
            ? titleRaw
            : shouldLaunchInitial
              ? deriveChatTitle(
                  initialText.trim().length > 0
                    ? initialText
                    : uploadedFiles?.[0]?.fileName ?? '附件'
                )
              : '';
        const metadata = metadataStore.upsert(sessionId, {
          ...(title.length > 0 ? { title } : {}),
          createdAt: state.createdAt,
          updatedAt: state.updatedAt,
          unbound,
          workspaceCwd: unbound ? null : cwd,
          parentChatId:
            typeof body.parentChatId === 'string' && body.parentChatId.trim().length > 0
              ? body.parentChatId.trim()
              : null,
          spaceId:
            typeof body.spaceId === 'string' && body.spaceId.trim().length > 0
              ? body.spaceId.trim()
              : null,
          demandId:
            typeof body.demandId === 'string' && body.demandId.trim().length > 0
              ? body.demandId.trim()
              : null,
          subtopicId:
            typeof body.subtopicId === 'string' && body.subtopicId.trim().length > 0
              ? body.subtopicId.trim()
              : null,
          subtopic:
            typeof body.subtopic === 'string' && body.subtopic.trim().length > 0
              ? body.subtopic.trim()
              : null,
          branch:
            typeof body.branch === 'string' && body.branch.trim().length > 0
              ? body.branch.trim()
              : null,
          worktreePath:
            typeof body.worktreePath === 'string' && body.worktreePath.trim().length > 0
              ? body.worktreePath.trim()
              : null,
          repoRoot:
            typeof body.repoRoot === 'string' && body.repoRoot.trim().length > 0
              ? body.repoRoot.trim()
              : null,
          isWorktree: body.isWorktree === true,
          roleKind:
            typeof body.roleKind === 'string' && body.roleKind.trim().length > 0
              ? body.roleKind.trim()
              : null,
          baseProfileId,
          permissionMode,
          autonomyMode:
            body.autonomyMode !== undefined && body.autonomyMode !== null
              ? parseAutonomyMode(body.autonomyMode)
              : null
        });
        let initialInputId: string | undefined;
        if (shouldLaunchInitial) {
          const prepared = await prepareUploadedInput({
            session,
            text: initialText,
            ...(uploadedFiles !== undefined ? { uploadedFiles } : {}),
            ...(attachments !== undefined ? { attachments } : {}),
            ...(images !== undefined ? { images } : {})
          });
          initialInputId = randomUUID();
          launchBackgroundSend(
            session,
            ensureHub(session.id),
            {
              text: prepared.text,
              ...(prepared.attachments !== undefined
                ? { attachments: prepared.attachments }
                : {})
            },
            {
              inputId: initialInputId,
              ...(prepared.images !== undefined ? { images: prepared.images } : {})
            }
          );
        }
        return {
          chat: buildSummary(state, metadata, isRunning(session.id)),
          state: publicSessionState(state, metadata),
          id: session.id,
          sessionId: session.id,
          ...(initialInputId !== undefined
            ? { mode: 'started', inputId: initialInputId }
            : {})
        };
      });

      app.get('/api/chats/:id', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const ledger = await session.readLedger();
        const pending = askUserBroker.getPending(id);
        return {
          chat: buildSummary(session.state, metadata, isRunning(id)),
          state: publicSessionState(session.state, metadata),
          running: isRunning(id),
          ledger,
          latestEventSeq: ensureHub(id).nextSeq - 1,
          pendingAskUser: pending[0] ?? null,
          pendingAskUsers: pending,
          queuedInputs: session.state.queuedInputs,
          chatMetadata: metadata,
          forkContext: metadata.forkContext ?? null
        };
      });

      app.patch('/api/chats/:id', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = optionalRecord(request.body);
        if (body.title !== undefined && typeof body.title !== 'string') {
          throw badRequest('title must be a string');
        }
        if (body.pinned !== undefined && typeof body.pinned !== 'boolean') {
          throw badRequest('pinned must be a boolean');
        }
        if (body.archived !== undefined && typeof body.archived !== 'boolean') {
          throw badRequest('archived must be a boolean');
        }
        if (body.markRead !== undefined && typeof body.markRead !== 'boolean') {
          throw badRequest('markRead must be a boolean');
        }
        if (body.autonomyMode !== undefined) {
          parseAutonomyMode(body.autonomyMode);
        }
        if (body.profileId !== undefined && typeof body.profileId !== 'string') {
          throw badRequest('profileId must be a string');
        }
        const hasPermissionPatch = Object.hasOwn(body, 'permissionMode');
        if (hasPermissionPatch) {
          parsePermissionMode(body.permissionMode);
        }
        const existingMetadata = ensureMetadataForState(session.state);
        const currentBaseProfileId = resolveBaseProfileId(existingMetadata, session.state);
        let targetBaseProfileId = currentBaseProfileId;
        let baseProfileChanged = false;
        if (typeof body.profileId === 'string' && body.profileId.trim().length > 0) {
          const nextProfileId = body.profileId.trim();
          if (isShadowProfileId(nextProfileId)) {
            throw badRequest('profileId cannot reference an internal shadow role');
          }
          const nextProfile = workspace.profiles.getProfile(nextProfileId);
          if (!nextProfile) {
            throw notFound(`Profile not found: ${nextProfileId}`, 'profile_not_found');
          }
          targetBaseProfileId = nextProfile.id;
          baseProfileChanged = targetBaseProfileId !== currentBaseProfileId;
        }
        let targetPermissionMode = existingMetadata.permissionMode;
        let permissionChanged = false;
        if (hasPermissionPatch) {
          targetPermissionMode = parsePermissionMode(body.permissionMode);
          permissionChanged = targetPermissionMode !== existingMetadata.permissionMode;
        }
        const hasExplicitProfilePatch =
          typeof body.profileId === 'string' && body.profileId.trim().length > 0;
        const desiredSessionProfileId =
          targetPermissionMode !== null
            ? shadowProfileId(id)
            : targetBaseProfileId;
        const needsSessionProfileSync =
          baseProfileChanged ||
          permissionChanged ||
          ((hasExplicitProfilePatch || hasPermissionPatch) &&
            session.state.profileId !== desiredSessionProfileId);
        if (needsSessionProfileSync) {
          if (isRunning(id)) {
            throw conflict(
              'Cannot change the chat profile or permissions while a turn is running',
              'chat_busy'
            );
          }
          if (targetPermissionMode !== null) {
            ensureShadowProfile(id, targetBaseProfileId, targetPermissionMode);
          }
          await session.setProfile(desiredSessionProfileId);
          if (targetPermissionMode === null) {
            removeShadowProfile(id);
          }
        } else if (
          targetPermissionMode !== null &&
          (permissionChanged ||
            baseProfileChanged ||
            workspace.profiles.getProfile(shadowProfileId(id)) === null)
        ) {
          ensureShadowProfile(id, targetBaseProfileId, targetPermissionMode);
        }
        const now = new Date().toISOString();
        const patch: Partial<ChatMetadata> = { updatedAt: now };
        if (typeof body.title === 'string') patch.title = body.title.trim();
        if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
        if (typeof body.archived === 'boolean') patch.archived = body.archived;
        if (body.autonomyMode !== undefined) patch.autonomyMode = parseAutonomyMode(body.autonomyMode);
        if (
          metadataBaseNeedsWrite(
            existingMetadata,
            targetBaseProfileId,
            body,
            hasPermissionPatch
          )
        ) {
          patch.baseProfileId = targetBaseProfileId;
        }
        if (hasPermissionPatch) patch.permissionMode = targetPermissionMode;
        if (body.markRead === true) {
          patch.lastReadAt = now;
          patch.unreadCompletedAt = null;
        } else if (body.markRead === false) {
          patch.lastReadAt = null;
          patch.unreadCompletedAt = now;
        }
        const metadata = metadataStore.upsert(id, patch);
        const summary = buildSummary(session.state, metadata, isRunning(id));
        ensureHub(id).append({
          kind: 'chat_updated',
          sessionId: id,
          chat: summary,
          timestamp: now
        });
        return {
          chat: summary,
          state: publicSessionState(session.state, metadata)
        };
      });

      app.delete('/api/chats/:id', async (request) => {
        const id = requireParam(request.params, 'id');
        const query = optionalRecord(request.query, 'Query parameters');
        const force = query.force === '1' || query.force === 'true';
        return deleteChat(id, { force });
      });

      app.post('/api/chats/:id/delete-archived', async (request) => {
        const id = requireParam(request.params, 'id');
        return deleteChat(id, { force: false });
      });

      app.post('/api/chats/:id/fork', async (request) => {
        const id = requireParam(request.params, 'id');
        const source = await ensureSession(id);
        const body = optionalRecord(request.body);
        if (
          body.upToTurn !== undefined &&
          (typeof body.upToTurn !== 'number' ||
            !Number.isInteger(body.upToTurn) ||
            body.upToTurn < 0)
        ) {
          throw badRequest('upToTurn must be a non-negative integer');
        }
        if (body.prompt !== undefined && typeof body.prompt !== 'string') {
          throw badRequest('prompt must be a string');
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          throw badRequest('title must be a string');
        }
        const sourceMeta = ensureMetadataForState(source.state);
        const sourceLedger = await source.readLedger();
        const upToTurn = typeof body.upToTurn === 'number' ? body.upToTurn : undefined;
        const completedTurns = sourceLedger.filter(
          (entry) =>
            entry.kind === 'turn_completed' &&
            (upToTurn === undefined || entry.turnNumber <= upToTurn)
        );
        const contextLines: string[] = [];
        if (completedTurns.length > 0) {
          contextLines.push(
            `Source conversation "${sourceMeta.title || id}" (${completedTurns.length} turns):`
          );
          for (const entry of completedTurns.slice(-6)) {
            if (entry.kind !== 'turn_completed') continue;
            const userSummary = entry.userText.replace(/\s+/g, ' ').trim().slice(0, 240);
            const assistantSummary = entry.assistantText.replace(/\s+/g, ' ').trim().slice(0, 320);
            contextLines.push(
              `- Turn ${entry.turnNumber} user: ${userSummary}\n  assistant: ${assistantSummary}`
            );
          }
        } else {
          contextLines.push(`Forked from conversation "${sourceMeta.title || id}" with no completed turns yet.`);
        }
        const draftSeed = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (draftSeed.length > 0) {
          contextLines.push(`Draft seed: ${draftSeed}`);
        }
        const forkContext = contextLines.join('\n');

        const unbound = sourceMeta.unbound;
        const newSessionId = `sess-${randomUUID()}`;
        const sourceBaseProfileId = resolveBaseProfileId(sourceMeta, source.state);
        const sourcePermissionMode = sourceMeta.permissionMode;
        let cwd: string;
        if (unbound) {
          const unboundDir = path.join(dataDir, 'l4', 'unbound', newSessionId);
          fs.mkdirSync(unboundDir, { recursive: true, mode: 0o700 });
          cwd = unboundDir;
        } else {
          cwd = sourceMeta.workspaceCwd ?? source.state.cwd;
        }
        if (sourcePermissionMode !== null) {
          ensureShadowProfile(newSessionId, sourceBaseProfileId, sourcePermissionMode);
        }
        const forkProfileId =
          sourcePermissionMode !== null
            ? shadowProfileId(newSessionId)
            : sourceBaseProfileId;
        let newSession: AgentSession;
        try {
          newSession = await workspace.createSession({
            sessionId: newSessionId,
            cwd,
            runtimeId: source.state.runtimeId,
            profileId: forkProfileId,
            ...(source.state.model ? { model: source.state.model } : {}),
            ...(source.state.effort ? { effort: source.state.effort } : {})
          });
        } catch (error) {
          if (sourcePermissionMode !== null) removeShadowProfile(newSessionId);
          throw error;
        }
        attachSession(newSession);
        const state = newSession.state;
        const title =
          typeof body.title === 'string' && body.title.trim().length > 0
            ? body.title.trim()
            : `${sourceMeta.title || '对话'} · 分叉`;
        const metadata = metadataStore.upsert(newSessionId, {
          title,
          createdAt: state.createdAt,
          updatedAt: state.updatedAt,
          unbound,
          workspaceCwd: unbound ? null : cwd,
          parentChatId: id,
          baseProfileId: sourceBaseProfileId,
          permissionMode: sourcePermissionMode,
          autonomyMode: sourceMeta.autonomyMode,
          forkContext
        });
        return {
          chat: buildSummary(state, metadata, false),
          state: publicSessionState(state, metadata),
          id: newSessionId,
          sessionId: newSessionId,
          parentChatId: id,
          forkContext,
          draftSeed: draftSeed.length > 0 ? draftSeed : null,
          upToTurn: upToTurn ?? null
        };
      });

      app.post('/api/chats/:id/shell', async (request) => {
        const id = requireParam(request.params, 'id');
        if (request.accessContext?.authMode !== 'local_loopback') {
          throw forbidden(
            'Shell execution requires local loopback access',
            'local_owner_required'
          );
        }
        if (request.headers['x-sidera-cli-token'] !== undefined) {
          throw forbidden(
            'Agent CLI requests are not allowed to execute rule-shell commands',
            'local_owner_required'
          );
        }
        const session = await ensureSession(id);
        const body = optionalRecord(request.body);
        const rawCommand = body.command ?? body.cmd;
        if (typeof rawCommand !== 'string' || rawCommand.trim().length === 0) {
          throw badRequest('command must be a non-empty string');
        }
        if (rawCommand.includes('\0')) {
          throw badRequest('command must not contain NUL bytes');
        }
        let timeoutMs = 15_000;
        if (body.timeoutMs !== undefined) {
          if (
            typeof body.timeoutMs !== 'number' ||
            !Number.isFinite(body.timeoutMs) ||
            body.timeoutMs <= 0
          ) {
            throw badRequest('timeoutMs must be a positive number');
          }
          timeoutMs = Math.min(Math.max(Math.round(body.timeoutMs), 50), 30_000);
        }
        const metadata = ensureMetadataForState(session.state);
        const workspaceCwd = metadata.unbound
          ? null
          : (metadata.workspaceCwd ?? session.state.cwd);
        if (!workspaceCwd) {
          throw conflict(
            'Chat has no bound workspace directory for shell commands',
            'chat_directory_missing'
          );
        }
        let isDir = false;
        try {
          isDir = fs.statSync(workspaceCwd).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) {
          throw conflict(
            'Chat workspace directory no longer exists',
            'chat_directory_missing'
          );
        }
        const startedAt = new Date().toISOString();
        const outcome = await runShellCommand(rawCommand, workspaceCwd, timeoutMs);
        const completedAt = new Date().toISOString();
        const record: ShellRecord = {
          id: `shl-${randomUUID()}`,
          command: rawCommand,
          cwd: workspaceCwd,
          exitCode: outcome.exitCode,
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          truncated: outcome.truncated,
          timedOut: outcome.timedOut,
          startedAt,
          completedAt,
          durationMs: outcome.durationMs
        };
        metadataStore.appendShellRecord(id, record);
        const updatedMeta = metadataStore.upsert(id, { updatedAt: completedAt });
        ensureHub(id).append({
          kind: 'shell_command_completed',
          sessionId: id,
          command: record.command,
          record,
          shellRecord: record,
          timestamp: completedAt
        });
        const summary = buildSummary(session.state, updatedMeta, isRunning(id));
        return {
          ok: record.exitCode === 0 && !record.timedOut,
          record,
          shellRecord: record,
          chat: summary,
          ...record
        };
      });

      app.post('/api/chats/:id/messages', async (request, reply) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = asRecord(request.body);
        const uploadedFiles = parseUploadedFiles(body.uploadedFiles);
        const attachments = parseAttachments(body.attachments);
        const images = parseImages(body.images);
        const hasFiles =
          (uploadedFiles !== undefined && uploadedFiles.length > 0) ||
          (attachments !== undefined && attachments.length > 0);
        if (body.text === undefined && hasFiles) {
          body.text = '';
        }
        if (typeof body.text !== 'string') {
          throw badRequest('text must be a string');
        }
        if (body.text.trim().length === 0 && !hasFiles) {
          throw badRequest('text must be a non-empty string');
        }
        const deliveryMode =
          body.deliveryMode === undefined ? 'send' : body.deliveryMode;
        if (deliveryMode !== 'send' && deliveryMode !== 'queue' && deliveryMode !== 'steer') {
          throw badRequest('deliveryMode must be send, queue, or steer');
        }
        const prepared = await prepareUploadedInput({
          session,
          text: body.text,
          ...(uploadedFiles !== undefined ? { uploadedFiles } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          ...(images !== undefined ? { images } : {})
        });

        if (!isRunning(id) && deliveryMode === 'steer') {
          const outcome = await session.steer(prepared.text, {
            ...(prepared.images !== undefined ? { images: prepared.images } : {})
          });
          return reply.code(200).send({ mode: 'steered', outcome });
        }

        const now = new Date().toISOString();
        const existingMeta = ensureMetadataForState(session.state);
        if (!existingMeta.title || existingMeta.title.trim().length === 0) {
          metadataStore.upsert(id, {
            title: deriveChatTitle(
              body.text.trim().length > 0
                ? body.text
                : uploadedFiles?.[0]?.fileName ?? '附件'
            )
          });
        }
        metadataStore.upsert(id, { updatedAt: now });

        const hub = ensureHub(id);
        if (!isRunning(id)) {
          const inputId = randomUUID();
          launchBackgroundSend(
            session,
            hub,
            {
              text: prepared.text,
              ...(prepared.attachments !== undefined
                ? { attachments: prepared.attachments }
                : {})
            },
            {
              inputId,
              ...(prepared.images !== undefined ? { images: prepared.images } : {})
            }
          );
          return reply.code(202).send({ mode: 'started', sessionId: id, inputId });
        }
        if (deliveryMode === 'steer') {
          const outcome = await session.steer(prepared.text, {
            ...(prepared.images !== undefined ? { images: prepared.images } : {})
          });
          return reply.code(200).send({ mode: 'steered', outcome });
        }
        const queued = await session.enqueue(
          {
            text: prepared.text,
            ...(prepared.attachments !== undefined
              ? { attachments: prepared.attachments }
              : {})
          },
          { ...(prepared.images !== undefined ? { images: prepared.images } : {}) }
        );
        return reply.code(202).send({ mode: 'queued', queued });
      });

      app.post('/api/chats/:id/side-question', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = asRecord(request.body);
        if (typeof body.question !== 'string' || body.question.trim().length === 0) {
          throw badRequest('question must be a non-empty string');
        }
        if (body.question.includes('\0')) {
          throw badRequest('question must not contain NUL bytes');
        }
        let timeoutMs = 60_000;
        if (body.timeoutMs !== undefined) {
          if (
            typeof body.timeoutMs !== 'number' ||
            !Number.isFinite(body.timeoutMs) ||
            body.timeoutMs <= 0
          ) {
            throw badRequest('timeoutMs must be a positive number');
          }
          timeoutMs = Math.round(body.timeoutMs);
        }
        if (body.model !== undefined && typeof body.model !== 'string') {
          throw badRequest('model must be a string');
        }
        const model =
          typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim()
            : undefined;
        return session.askSideQuestion(body.question, {
          ...(model !== undefined ? { model } : {}),
          timeoutMs
        });
      });

      app.patch('/api/chats/:id/queue/:queueId', async (request) => {
        const id = requireParam(request.params, 'id');
        const queueId = requireParam(request.params, 'queueId');
        const session = await ensureSession(id);
        const body = asRecord(request.body);
        if (typeof body.text !== 'string' || body.text.trim().length === 0) {
          throw badRequest('text must be a non-empty string');
        }
        const existing = session.state.queuedInputs.find(
          (item) => item.queueId === queueId
        );
        if (!existing) {
          throw notFound(
            `Queued message not found: ${queueId}`,
            'queue_item_not_found'
          );
        }
        const withdrawResult = await session.withdraw(queueId);
        if (!withdrawResult.withdrawn) {
          throw notFound(
            `Queued message not found: ${queueId}`,
            'queue_item_not_found'
          );
        }
        const queued = await session.enqueue(
          {
            text: body.text,
            ...(existing.attachments ? { attachments: existing.attachments } : {})
          },
          existing.images ? { images: existing.images } : undefined
        );
        return {
          updated: true,
          queueId,
          newQueueId: queued.queueId,
          queued,
          queuedInputs: session.state.queuedInputs
        };
      });

      app.post('/api/chats/:id/queue/:queueId/steer', async (request) => {
        const id = requireParam(request.params, 'id');
        const queueId = requireParam(request.params, 'queueId');
        const session = await ensureSession(id);
        const existing = session.state.queuedInputs.find(
          (item) => item.queueId === queueId
        );
        if (!existing) {
          throw notFound(
            `Queued message not found: ${queueId}`,
            'queue_item_not_found'
          );
        }
        const withdrawResult = await session.withdraw(queueId);
        if (!withdrawResult.withdrawn) {
          throw notFound(
            `Queued message not found: ${queueId}`,
            'queue_item_not_found'
          );
        }
        const outcome = await session.steer(
          existing.text,
          existing.images ? { images: existing.images } : undefined
        );
        if (outcome.accepted) {
          return {
            mode: 'steered',
            steered: true,
            fallback: false,
            queueId,
            outcome,
            queuedInputs: session.state.queuedInputs
          };
        }
        const hub = ensureHub(id);
        if (outcome.code === 'unsupported') {
          const interruptOutcome = await session.interrupt();
          await waitForRuntimeIdle(id, 4000);
          await new Promise((resolve) => setTimeout(resolve, 25));
          const inputId = randomUUID();
          launchBackgroundSend(
            session,
            hub,
            {
              text: existing.text,
              ...(existing.attachments ? { attachments: existing.attachments } : {})
            },
            {
              inputId,
              ...(existing.images ? { images: existing.images } : {})
            }
          );
          return {
            mode: 'interrupted_resend',
            steered: false,
            fallback: true,
            fallbackReason: 'interrupt_send',
            queueId,
            interruptOutcome,
            outcome,
            inputId,
            queuedInputs: session.state.queuedInputs
          };
        }
        if (outcome.code === 'no_active_turn') {
          const inputId = randomUUID();
          launchBackgroundSend(
            session,
            hub,
            {
              text: existing.text,
              ...(existing.attachments ? { attachments: existing.attachments } : {})
            },
            {
              inputId,
              ...(existing.images ? { images: existing.images } : {})
            }
          );
          return {
            mode: 'started',
            steered: false,
            fallback: false,
            queueId,
            outcome,
            inputId,
            queuedInputs: session.state.queuedInputs
          };
        }
        await session.enqueue(
          {
            text: existing.text,
            ...(existing.attachments ? { attachments: existing.attachments } : {})
          },
          existing.images ? { images: existing.images } : undefined
        );
        throw conflict(
          outcome.reason ?? 'Unable to steer queued message',
          outcome.code ?? 'steer_failed'
        );
      });

      app.delete('/api/chats/:id/queue/:queueId', async (request) => {
        const id = requireParam(request.params, 'id');
        const queueId = requireParam(request.params, 'queueId');
        const session = await ensureSession(id);
        const result = await session.withdraw(queueId);
        return { withdrawn: result.withdrawn, queueId, sessionId: id };
      });

      app.post('/api/chats/:id/interrupt', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        return session.interrupt();
      });

      app.post('/api/chats/:id/switch-runtime', async (request) => {
        const id = requireParam(request.params, 'id');
        let session = await ensureSession(id);
        const body = asRecord(request.body);
        if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
          throw badRequest('runtimeId must be a non-empty string');
        }
        if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
          throw badRequest('model must be a string');
        }
        if (body.effort !== undefined && body.effort !== null && typeof body.effort !== 'string') {
          throw badRequest('effort must be a string');
        }
        if (body.resetDefaults !== undefined && typeof body.resetDefaults !== 'boolean') {
          throw badRequest('resetDefaults must be a boolean');
        }
        const runtimeId = body.runtimeId.trim();
        const descriptor = workspace.runtime.getDescriptor(runtimeId);
        if (!descriptor) {
          throw notFound(`Runtime not found: ${runtimeId}`, 'runtime_not_found');
        }
        const explicitModel =
          typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim()
            : undefined;
        const explicitEffort =
          typeof body.effort === 'string' && body.effort.trim().length > 0
            ? body.effort.trim()
            : undefined;
        const resetDefaults =
          body.resetDefaults === true ||
          body.model === null ||
          body.effort === null ||
          (explicitModel === undefined && explicitEffort === undefined);
        const metadataBefore = ensureMetadataForState(session.state);
        const baseProfileId = resolveBaseProfileId(metadataBefore, session.state);
        const baseProfile = workspace.profiles.getProfile(baseProfileId);
        let model: string | undefined;
        let effort: string | undefined;
        if (resetDefaults) {
          model =
            baseProfile?.preferredModel ??
            (runtimeId === 'antigravity' ? 'gemini-4-neon' : undefined);
          effort = undefined;
        } else {
          model = explicitModel;
          effort = explicitEffort;
          if (!model && runtimeId === 'antigravity') {
            model = 'gemini-4-neon';
          }
        }
        const fromRuntimeId = session.state.runtimeId;
        if (resetDefaults && fromRuntimeId === runtimeId) {
          const desiredModel = model ?? null;
          const desiredEffort = null;
          if (
            (session.state.model ?? null) !== desiredModel ||
            (session.state.effort ?? null) !== desiredEffort
          ) {
            session = await replaceSessionWithState(session, {
              model: desiredModel,
              effort: desiredEffort
            });
          }
        } else if (resetDefaults) {
          await session.switchRuntime(runtimeId, {
            ...(model !== undefined ? { model } : {})
          });
        } else {
          await session.switchRuntime(runtimeId, {
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {})
          });
        }
        let supportsHistoryInjection = descriptor.supportsHistoryInjection;
        try {
          const probe = await workspace.runtime.probe(runtimeId);
          if (typeof probe.capabilities?.historyInjection === 'boolean') {
            supportsHistoryInjection = probe.capabilities.historyInjection;
          }
        } catch {
          // Fall back to descriptor capability.
        }
        const handoffStrategy: 'native_inject_or_delta' | 'budgeted_envelope' =
          supportsHistoryInjection ? 'native_inject_or_delta' : 'budgeted_envelope';
        const handoffNotice = {
          fromRuntimeId,
          toRuntimeId: runtimeId,
          handoffStrategy,
          strategy: handoffStrategy,
          message: supportsHistoryInjection
            ? `Switched to ${runtimeId}; native history injection/delta resume is available.`
            : `Switched to ${runtimeId}; continuity uses the budgeted ledger handoff envelope.`
        };
        const metadataAfter = metadataStore.upsert(id, {
          updatedAt: session.state.updatedAt,
          lastRuntimeSwitchNotice: {
            fromRuntimeId,
            toRuntimeId: runtimeId,
            handoffStrategy,
            message: handoffNotice.message,
            at: session.state.updatedAt
          }
        });
        return {
          state: publicSessionState(session.state, metadataAfter),
          handoffStrategy,
          handoffNotice
        };
      });

      app.post('/api/chats/:id/compact', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = optionalRecord(request.body);
        if (body.customPrompt !== undefined && typeof body.customPrompt !== 'string') {
          throw badRequest('customPrompt must be a string');
        }
        const result = await session.compact({
          ...(typeof body.customPrompt === 'string' ? { customPrompt: body.customPrompt } : {})
        });
        metadataStore.upsert(id, { updatedAt: session.state.updatedAt });
        return result;
      });

      app.get('/api/chats/:id/ledger/search', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const query = optionalRecord(request.query, 'Query parameters');
        const q = typeof query.q === 'string' ? query.q : '';
        const hits = q.trim().length > 0 ? await session.searchLedger(q) : [];
        return { query: q, hits };
      });

      app.get('/api/chats/:id/blobs/:blobId', async (request) => {
        const id = requireParam(request.params, 'id');
        const blobId = requireParam(request.params, 'blobId');
        const session = await ensureSession(id);
        const content = await session.readBlob(blobId);
        if (content === null) {
          throw notFound(`Blob not found: ${blobId}`, 'blob_not_found');
        }
        return { blobId, content };
      });

      app.post('/api/chats/:id/ask-user/:requestId', async (request) => {
        const id = requireParam(request.params, 'id');
        const requestId = requireParam(request.params, 'requestId');
        await ensureSession(id);
        const body = asRecord(request.body);
        if (typeof body.answers !== 'object' || body.answers === null || Array.isArray(body.answers)) {
          throw badRequest('answers must be an object');
        }
        const answers = body.answers as AskUserAnswers;
        const resolved = askUserBroker.resolve(id, requestId, answers);
        if (!resolved) {
          throw notFound(
            `No pending ask_user request ${requestId} for session ${id}`,
            'ask_user_not_found'
          );
        }
        return { ok: true, sessionId: id, requestId };
      });

      app.get('/api/chats/:id/events', async (request, reply) => {
        const id = requireParam(request.params, 'id');
        await ensureSession(id);
        const hub = ensureHub(id);
        const query = optionalRecord(request.query, 'Query parameters');
        const afterSeq = parseAfterSeq(query.afterSeq);
        const stream = openSseStream(reply);
        activeStreams.add(stream);
        const minimumSeq = afterSeq ?? 0;
        for (const event of [...hub.events]) {
          if (event.seq > minimumSeq && !stream.closed) stream.send(event);
        }
        if (stream.closed) {
          activeStreams.delete(stream);
          return;
        }
        hub.clients.add(stream);
        const cleanup = (): void => {
          hub.clients.delete(stream);
          activeStreams.delete(stream);
        };
        reply.raw.once('close', cleanup);
        if (stream.closed) cleanup();
      });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeAskRequest();
      unsubscribeAskResolved();
      for (const unsubscribe of unsubscribers.values()) {
        try {
          unsubscribe();
        } catch {
          // Best-effort unsubscribe.
        }
      }
      unsubscribers.clear();
      for (const stream of [...activeStreams]) stream.close();
      activeStreams.clear();
      for (const hub of hubs.values()) hub.closeAll();
      hubs.clear();
      for (const id of [...runtimeStatus.listRunning()]) {
        runtimeStatus.markRunning(id, false);
      }
      sessions.clear();
    }
  };
}
