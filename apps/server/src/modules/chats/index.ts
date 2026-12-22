import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
  LedgerTurnCompletedEntry,
  QueuedAgentInput,
  RuntimePromptImage,
  SessionState,
  TurnExecutionResult,
  UserQuestionAnswers
} from '@sidera/agent';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import type { RoleMetadataStore } from '../../shared/profile-meta-ports.js';
import type { RuntimeConfigStore } from '../../shared/profile-meta-ports.js';
import {
  createInMemoryChatMetadataStore,
  normalizeChatMetadataEntry,
  sessionExtensionMetadataFromChatMetadata
} from '../../shared/l2-session-facade.js';
import { createUiEventBus, isUiClientRequest, wrapUiData, type UiEventBus } from '../../shared/ui-events.js';
import { createTarGzipStream } from '../../shared/tar-stream.js';
import type { OpenLocalAppPort } from '../../shared/system-ports.js';
import {
  createLedgerRecordProjector,
  type UiChatRecord,
  type UiChatRecordKind,
  type UiInputKind,
  type UiInputRecord,
  type UiInputStatus
} from './ledger-record-projector.js';
import {
  captureGitBaseline,
  diffTurnChanges,
  getGitWorkspaceSummary,
  imageMimeTypeForPath,
  listWorkspaceTreeEntries,
  mimeTypeForPath,
  resolveWorkspaceRelativePath,
  type GitWorkspaceSummary,
  type TurnChangesSummary
} from './ui-workspace.js';
import type {
  AutonomyMode,
  ChatMetadata,
  ChatMetadataStore,
  ChatPermissionMode,
  ShellRecord
} from '../../shared/session-meta-ports.js';
import type {
  ChatCoordinationPort,
  ChatCreateBridgeInput,
  ChatSendResult,
  ChatTranscriptSnapshot,
  ChatTranscriptTurn,
  ExternalChatTurnHandle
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
  readonly chatMetadataStore?: ChatMetadataStore;
  readonly runtimeStatus?: ChatRuntimeStatusRegistry;
  readonly roleMetadataStore?: RoleMetadataStore;
  readonly runtimeConfigStore?: RuntimeConfigStore;
  readonly uiEvents?: UiEventBus;
  readonly openLocalAppPort?: OpenLocalAppPort;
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

interface ActiveUiExecution {
  readonly inputId: string;
  readonly executionId: string;
  readonly isDrainedL2Turn?: boolean;
  beforeGit: GitWorkspaceSummary | null;
  assistantText: string;
  settled: boolean;
  readonly toolStarted: Set<string>;
  gitFinalizePromise: Promise<void> | null;
}

export function createChatsModule(options: ChatsModuleOptions): ChatsModule {
  const { workspace, defaultWorkspaceCwd, allowedRoots } = options;
  const dataDir = path.resolve(options.dataDir);
  const metadataStore =
    options.chatMetadataStore ?? createInMemoryChatMetadataStore();
  const runtimeStatus =
    options.runtimeStatus ?? createChatRuntimeStatusRegistry();
  const roleMetadataStore = options.roleMetadataStore;
  const runtimeConfigStore = options.runtimeConfigStore;
  const uiEvents = options.uiEvents ?? createUiEventBus();
  const recordStore = createLedgerRecordProjector({ workspace, sessionMeta: metadataStore });
  const flushSessionMeta = async (): Promise<void> => {
    try {
      await metadataStore.flush?.();
    } catch {
      // Session metadata flush is best effort; L2 remains authoritative.
    }
  };
  const buildSessionCreationExtension = (
    fields: Partial<ChatMetadata>
  ): Record<string, unknown> => {
    const now = new Date().toISOString();
    const normalized = normalizeChatMetadataEntry(
      'sess-creation',
      {
        ...fields,
        createdAt: fields.createdAt ?? now,
        updatedAt: fields.updatedAt ?? now
      },
      now
    );
    return sessionExtensionMetadataFromChatMetadata(normalized);
  };
  const activeExecutions = new Map<string, ActiveUiExecution>();
  const trackedL2Queues = new Map<
    string,
    Array<{ readonly queueId: string; readonly text: string; readonly enqueuedAt: string }>
  >();
  const withdrawingL2QueueIds = new Map<string, Set<string>>();
  const pendingGitFinalizers = new Map<string, Set<Promise<void>>>();
  const outerSendDepth = new Map<string, number>();
  const uiManagedQueuedInputs = new Set<string>();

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

  const resolveRoleDefaults = (
    profileId: string | undefined
  ): {
    readonly runtimeId: string | undefined;
    readonly model: string | undefined;
    readonly effort: string | undefined;
  } => {
    if (!profileId) return { runtimeId: undefined, model: undefined, effort: undefined };
    const profile = workspace.profiles.getProfile(profileId);
    const roleMeta = roleMetadataStore?.get(profileId);
    const cfg = roleMeta?.runtimeConfigId
      ? runtimeConfigStore?.get(roleMeta.runtimeConfigId) ?? null
      : null;
    return {
      runtimeId: cfg?.runtimeId ?? profile?.preferredRuntimeId,
      model:
        roleMeta?.model?.modelId ??
        cfg?.model?.modelId ??
        profile?.preferredModel,
      effort:
        roleMeta?.thinking?.variant ??
        cfg?.thinking?.variant
    };
  };

  const buildUiChat = (
    state: SessionState,
    metadata: ChatMetadata,
    running: boolean
  ): Record<string, unknown> => {
    const baseProfileId =
      metadata.baseProfileId ??
      (state.profileId && !isShadowProfileId(state.profileId) ? state.profileId : 'assistant');
    const directory = metadata.unbound ? null : (metadata.workspaceCwd ?? state.cwd ?? null);
    const status = metadata.archived ? 'archived' : 'active';
    const runState = running ? 'running' : metadata.queuePaused ? 'paused' : 'idle';
    const settings: Record<string, unknown> = {};
    if (metadata.modelOverride) settings.model = { ...metadata.modelOverride };
    if (metadata.thinkingOverride) settings.thinking = { ...metadata.thinkingOverride };
    if (metadata.permissionMode) {
      settings.permissionMode =
        metadata.permissionMode === 'read-only' ? 'plan' : metadata.permissionMode;
    }
    return {
      chatId: state.sessionId,
      id: state.sessionId,
      sessionId: state.sessionId,
      title: metadata.title || '新对话',
      roleId: baseProfileId,
      profileId: baseProfileId,
      baseProfileId,
      runtimeId: state.runtimeId,
      directory,
      cwd: directory,
      status,
      archived: metadata.archived,
      runState,
      running,
      queuePaused: metadata.queuePaused,
      revision: metadata.revision,
      pinned: metadata.pinned,
      pinnedAt: metadata.pinnedAt,
      topic: metadata.topic,
      subtopic: metadata.subtopic,
      subtopicId: metadata.subtopicId,
      branch: metadata.branch,
      repoRoot: metadata.repoRoot,
      worktreePath: metadata.worktreePath,
      isWorktree: metadata.isWorktree,
      parentChatId: metadata.parentChatId,
      todoSummary: metadata.todoSummary,
      settings,
      model: state.model ?? null,
      effort: state.effort ?? null,
      turnCount: state.turnCount,
      unbound: metadata.unbound,
      permissionMode: metadata.permissionMode,
      createdAt: metadata.createdAt || state.createdAt,
      updatedAt: metadata.updatedAt || state.updatedAt
    };
  };

  const assertExpectedRevision = (
    metadata: ChatMetadata,
    rawExpected: unknown,
    label = 'chat'
  ): void => {
    if (rawExpected === undefined || rawExpected === null) return;
    if (
      typeof rawExpected !== 'number' ||
      !Number.isInteger(rawExpected) ||
      rawExpected < 1
    ) {
      throw badRequest('expectedRevision must be a positive integer');
    }
    if (rawExpected !== metadata.revision) {
      throw conflict(
        `${label} revision conflict: expected ${rawExpected}, current ${metadata.revision}`,
        'revision_conflict'
      );
    }
  };

  const publishUi = (type: Parameters<UiEventBus['publish']>[0], payload: Record<string, unknown>): void => {
    try {
      uiEvents.publish(type, payload);
    } catch {
      // UI event publishing is best effort.
    }
  };

  const appendUiRecord = (
    chatId: string,
    kind: UiChatRecordKind,
    data: Record<string, unknown>,
    options: { readonly executionId?: string; readonly createdAt?: string } = {}
  ): UiChatRecord => recordStore.appendRecord(chatId, kind, data, options);

  const extractTodoItemsFromInput = (input: unknown): ChatMetadata['todoSummary'] | null => {
    let value = input;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length === 0) return null;
      try {
        value = JSON.parse(trimmed) as unknown;
      } catch {
        return null;
      }
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const candidate =
      record.todos ??
      record.steps ??
      record.plan ??
      record.items ??
      (typeof record.input === 'object' && record.input !== null
        ? ((record.input as Record<string, unknown>).todos ??
          (record.input as Record<string, unknown>).steps ??
          (record.input as Record<string, unknown>).plan ??
          (record.input as Record<string, unknown>).items)
        : undefined);
    if (!Array.isArray(candidate)) return null;
    const items = candidate
      .map((entry) => {
        if (typeof entry === 'string') {
          return { content: entry, status: 'pending' };
        }
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
        const item = entry as Record<string, unknown>;
        const content =
          typeof item.content === 'string'
            ? item.content
            : typeof item.title === 'string'
              ? item.title
              : typeof item.text === 'string'
                ? item.text
                : typeof item.step === 'string'
                  ? item.step
                  : typeof item.description === 'string'
                    ? item.description
                    : '';
        const rawStatus = typeof item.status === 'string' ? item.status.toLowerCase() : 'pending';
        const status =
          rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'complete'
            ? 'completed'
            : rawStatus === 'in_progress' || rawStatus === 'running' || rawStatus === 'active'
              ? 'in_progress'
              : rawStatus === 'cancelled' || rawStatus === 'failed'
                ? rawStatus
                : 'pending';
        return { content, status };
      })
      .filter((entry): entry is { readonly content: string; readonly status: string } => entry !== null && entry.content.length > 0);
    if (items.length === 0) return null;
    const completed = items.filter((item) => item.status === 'completed').length;
    const active = items.find((item) => item.status !== 'completed');
    return {
      total: items.length,
      completed,
      ...(active?.content ? { activeText: active.content } : {}),
      items
    };
  };

  const maybeUpdateTodoSummary = (chatId: string, toolName: string, input: unknown): void => {
    if (
      !/todo_?write|update_(plan|steps)|todo/i.test(toolName) &&
      !extractTodoItemsFromInput(input)
    ) {
      return;
    }
    const summary = extractTodoItemsFromInput(input);
    if (!summary) return;
    metadataStore.upsert(chatId, { todoSummary: summary });
    publishUi('chats.changed', { chatId });
  };

  const parseExitCodeFromToolOutput = (output: unknown): number | undefined => {
    if (typeof output !== 'string') return undefined;
    try {
      const parsed = JSON.parse(output) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const value = record.exitCode ?? record.exit_code;
        if (typeof value === 'number' && Number.isFinite(value)) return value;
      }
    } catch {
      // Non-JSON tool output.
    }
    return undefined;
  };

  const mapSessionEventToUi = (chatId: string, event: AgentSessionEvent): void => {
    const active = activeExecutions.get(chatId);
    if (!active) return;
    const execOptions = { executionId: active.executionId };
    const rawEvent = event as unknown as Record<string, unknown>;
    const kind = typeof rawEvent.kind === 'string' ? rawEvent.kind : '';
    if (kind === 'text_delta') {
      const delta = typeof rawEvent.text === 'string' ? rawEvent.text : '';
      if (delta.length > 0) {
        active.assistantText += delta;
        appendUiRecord(chatId, 'reply.delta', { delta }, execOptions);
      }
      return;
    }
    if (kind === 'reasoning_delta' || kind === 'thinking_delta') {
      const delta = typeof rawEvent.text === 'string' ? rawEvent.text : '';
      if (delta.length > 0) appendUiRecord(chatId, 'reasoning.delta', { delta }, execOptions);
      return;
    }
    if (kind === 'tool_call') {
      const callId = typeof rawEvent.callId === 'string' ? rawEvent.callId : '';
      const toolName =
        typeof rawEvent.toolName === 'string'
          ? rawEvent.toolName
          : typeof rawEvent.name === 'string'
            ? rawEvent.name
            : '';
      if (!callId && !toolName) return;
      const status = typeof rawEvent.status === 'string' ? rawEvent.status : 'started';
      const input = rawEvent.input;
      const fileChanges = Array.isArray(rawEvent.fileChanges) ? rawEvent.fileChanges : undefined;
      if (status === 'started') {
        if (callId) active.toolStarted.add(callId);
        appendUiRecord(
          chatId,
          'tool.start',
          {
            toolCallId: callId,
            name: toolName,
            ...(input !== undefined ? { input } : {}),
            ...(fileChanges ? { fileChanges } : {})
          },
          execOptions
        );
        maybeUpdateTodoSummary(chatId, toolName, input);
        return;
      }
      if (!active.toolStarted.has(callId)) {
        active.toolStarted.add(callId);
        appendUiRecord(
          chatId,
          'tool.start',
          {
            toolCallId: callId,
            name: toolName,
            ...(input !== undefined ? { input } : {}),
            ...(fileChanges ? { fileChanges } : {})
          },
          execOptions
        );
      }
      const output = rawEvent.outputText ?? rawEvent.output ?? '';
      const exitCode = parseExitCodeFromToolOutput(output);
      appendUiRecord(
        chatId,
        'tool.result',
        {
          toolCallId: callId,
          name: toolName,
          output,
          ok: status !== 'failed',
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(fileChanges ? { fileChanges } : {})
        },
        execOptions
      );
      maybeUpdateTodoSummary(chatId, toolName, input);
      return;
    }
    if (kind === 'tool_update' || kind === 'tool_update_delta') {
      const callId = typeof rawEvent.callId === 'string' ? rawEvent.callId : typeof rawEvent.toolCallId === 'string' ? rawEvent.toolCallId : '';
      appendUiRecord(
        chatId,
        'tool.update',
        {
          toolCallId: callId,
          name: typeof rawEvent.toolName === 'string' ? rawEvent.toolName : typeof rawEvent.name === 'string' ? rawEvent.name : '',
          ...(rawEvent.inputDelta !== undefined ? { inputDelta: rawEvent.inputDelta } : {}),
          ...(rawEvent.outputDelta !== undefined ? { outputDelta: rawEvent.outputDelta } : {}),
          ...(rawEvent.input !== undefined ? { input: rawEvent.input } : {}),
          ...(rawEvent.output !== undefined ? { output: rawEvent.output } : {})
        },
        execOptions
      );
      return;
    }
    if (kind === 'usage') {
      const contextUsage = rawEvent.contextUsage;
      if (typeof contextUsage === 'object' && contextUsage !== null && !Array.isArray(contextUsage)) {
        const usage = contextUsage as Record<string, unknown>;
        const tokens = typeof usage.tokens === 'number' ? usage.tokens : undefined;
        const contextWindow =
          typeof usage.contextWindow === 'number' ? usage.contextWindow : undefined;
        if (tokens !== undefined || contextWindow !== undefined) {
          appendUiRecord(
            chatId,
            'status',
            {
              ...(tokens !== undefined ? { contextTokens: tokens } : {}),
              ...(contextWindow !== undefined ? { contextWindow } : {})
            },
            execOptions
          );
        }
      }
    }
  };

  const writeTurnSnapshot = (
    chatId: string,
    executionId: string,
    changes: TurnChangesSummary | null
  ): void => {
    try {
      const dir = path.join(dataDir, 'l4', 'turn-snapshots', chatId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeSnapshotFile(path.join(dir, `${executionId}.json`), {
        executionId,
        files: changes?.files ?? [],
        ...(changes ? { turnChangesSummary: changes } : {}),
        createdAt: new Date().toISOString()
      });
    } catch {
      // Turn snapshots are best-effort.
    }
  };

  const writeSnapshotFile = (filePath: string, value: unknown): void => {
    const temp = `${filePath}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, filePath);
  };

  const ensureUiRecords = async (session: AgentSession): Promise<ChatMetadata> => {
    const metadata = ensureMetadataForState(session.state);
    await recordStore.ensureHydrated(session.id);
    return metadata;
  };

  const nextQueuedUiInput = (chatId: string): UiInputRecord | null => {
    const queued = recordStore
      .listInputs(chatId, 0, 1000)
      .filter((input) => input.status === 'queued' && uiManagedQueuedInputs.has(input.inputId));
    return queued[0] ?? null;
  };

  const waitPendingGitFinalizers = async (chatId: string): Promise<void> => {
    const pending = [...(pendingGitFinalizers.get(chatId) ?? [])];
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  };

  const settleActiveUiExecutionSync = (params: {
    readonly session: AgentSession;
    readonly active: ActiveUiExecution;
    readonly outcome: 'succeeded' | 'failed' | 'interrupted';
    readonly finalText: string;
    readonly ledgerTurnId?: string;
    readonly reasonCode?: string;
    readonly errorMessage?: string;
  }): void => {
    const { session, active, outcome, finalText, ledgerTurnId, reasonCode, errorMessage } =
      params;
    const chatId = session.id;
    if (active.settled) return;
    active.settled = true;
    if (activeExecutions.get(chatId) === active) {
      activeExecutions.delete(chatId);
    }
    if (typeof ledgerTurnId === 'string' && ledgerTurnId.trim().length > 0) {
      recordStore.markLedgerTurnProjected(chatId, ledgerTurnId);
      recordStore.markLedgerTurnProjected(chatId, active.inputId);
    } else if (active.inputId.trim().length > 0) {
      recordStore.markLedgerTurnProjected(chatId, active.inputId);
    }
    writeTurnSnapshot(chatId, active.executionId, null);
    const terminalRec = appendUiRecord(
      chatId,
      'terminal',
      {
        outcome,
        text: finalText,
        ...(reasonCode ? { reasonCode } : {})
      },
      { executionId: active.executionId }
    );
    appendUiRecord(
      chatId,
      'input.finished',
      {
        inputId: active.inputId,
        executionId: active.executionId,
        state: outcome,
        ...(reasonCode ? { reasonCode } : {})
      },
      { executionId: active.executionId }
    );
    recordStore.updateInput(chatId, active.inputId, {
      status: outcome,
      ...(reasonCode ? { reasonCode } : {}),
      ...(errorMessage ? { errorMessage } : {})
    });
    const metadata = ensureMetadataForState(session.state);
    const workspaceCwd = metadata.unbound
      ? null
      : (metadata.workspaceCwd ?? session.state.cwd);
    const finalize = async (): Promise<void> => {
      try {
        if (workspaceCwd && active.beforeGit) {
          let changes: TurnChangesSummary | null = null;
          try {
            const afterGit = await getGitWorkspaceSummary(workspaceCwd);
            changes = diffTurnChanges(active.beforeGit, afterGit);
          } catch {
            changes = null;
          }
          writeTurnSnapshot(chatId, active.executionId, changes);
          if (changes && changes.fileCount > 0) {
            recordStore.patchRecordData(chatId, terminalRec.sequence, {
              turnChangesSummary: changes
            });
          }
        }
      } finally {
        try {
          const latest = await workspace.sessionStore.loadSessionState(chatId);
          if (latest) {
            metadataStore.upsert(chatId, {
              updatedAt: latest.updatedAt,
              lastReadAt: null,
              unreadCompletedAt: new Date().toISOString()
            });
          }
        } catch {
          // Index persistence is best-effort after turn settlement.
        }
        await flushSessionMeta();
        publishUi('chats.changed', { chatId });
        publishUi('chat.unread', { chatId });
      }
    };
    const finalizer = finalize().catch(() => undefined);
    active.gitFinalizePromise = finalizer;
    let pending = pendingGitFinalizers.get(chatId);
    if (!pending) {
      pending = new Set();
      pendingGitFinalizers.set(chatId, pending);
    }
    pending.add(finalizer);
    void finalizer.then(() => {
      const current = pendingGitFinalizers.get(chatId);
      if (!current) return;
      current.delete(finalizer);
      if (current.size === 0) pendingGitFinalizers.delete(chatId);
    });
  };

  const finishUiExecution = async (params: {
    readonly session: AgentSession;
    readonly hub: ChatEventHub;
    readonly active: ActiveUiExecution;
    readonly outcome: 'succeeded' | 'failed' | 'interrupted';
    readonly finalText: string;
    readonly reasonCode?: string;
    readonly errorMessage?: string;
    readonly ledgerTurnId?: string;
  }): Promise<void> => {
    settleActiveUiExecutionSync(params);
    await waitPendingGitFinalizers(params.session.id);
    await flushSessionMeta();
  };

  const maybeStartNextQueuedUiInput = (session: AgentSession): void => {
    const chatId = session.id;
    const latestMetadata = metadataStore.get(chatId);
    if (!latestMetadata || latestMetadata.queuePaused || isRunning(chatId)) return;
    const next = nextQueuedUiInput(chatId);
    if (!next) return;
    uiManagedQueuedInputs.delete(next.inputId);
    void startUiInputRecord(session, next);
  };

  const startCompactUiInput = async (
    session: AgentSession,
    inputRecord: UiInputRecord
  ): Promise<void> => {
    const chatId = session.id;
    const executionId = `exec_${randomUUID()}`;
    const hub = ensureHub(chatId);
    runtimeStatus.markRunning(chatId, true);
    const active: ActiveUiExecution = {
      inputId: inputRecord.inputId,
      executionId,
      beforeGit: null,
      assistantText: '',
      settled: false,
      toolStarted: new Set<string>(),
      gitFinalizePromise: null
    };
    activeExecutions.set(chatId, active);
    recordStore.updateInput(chatId, inputRecord.inputId, {
      status: 'running',
      executionId
    });
    appendUiRecord(
      chatId,
      'input.accepted',
      { inputId: inputRecord.inputId, executionId },
      { executionId }
    );
    hub.append({
      kind: 'chat_status',
      sessionId: chatId,
      running: true,
      status: 'running',
      timestamp: new Date().toISOString()
    });
    let outcome: 'succeeded' | 'failed' = 'succeeded';
    let reasonCode: string | undefined;
    let errorMessage: string | undefined;
    try {
      const customPrompt =
        inputRecord.text.trim().length > 0 && inputRecord.text.trim() !== '/compact'
          ? inputRecord.text.trim()
          : undefined;
      const result = await session.compact(
        customPrompt !== undefined ? { customPrompt } : undefined
      );
      if (!result.accepted) {
        outcome = 'failed';
        reasonCode = result.reason ?? 'compact_rejected';
        errorMessage = result.reason;
      }
    } catch (error) {
      outcome = 'failed';
      reasonCode = 'compact_failed';
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    await finishUiExecution({
      session,
      hub,
      active,
      outcome,
      finalText: outcome === 'succeeded' ? '上下文已压缩' : (errorMessage ?? '压缩失败'),
      ...(reasonCode ? { reasonCode } : {}),
      ...(errorMessage ? { errorMessage } : {})
    });
    runtimeStatus.markRunning(chatId, false);
    hub.append({
      kind: outcome === 'succeeded' ? 'turn_settled' : 'turn_failed',
      sessionId: chatId,
      ...(outcome === 'succeeded' ? { result: { outcome: 'completed' } } : { error: errorMessage }),
      timestamp: new Date().toISOString()
    });
    hub.append({
      kind: 'chat_status',
      sessionId: chatId,
      running: false,
      status: 'idle',
      timestamp: new Date().toISOString()
    });
    maybeStartNextQueuedUiInput(session);
  };

  const startUiInputRecord = async (
    session: AgentSession,
    inputRecord: UiInputRecord,
    preparedOverride?: {
      readonly text: string;
      readonly attachments?: readonly AgentAttachment[];
      readonly images?: readonly RuntimePromptImage[];
    }
  ): Promise<void> => {
    if (inputRecord.kind === 'compact') {
      await startCompactUiInput(session, inputRecord);
      return;
    }
    const hub = ensureHub(session.id);
    const sendInput = {
      text: preparedOverride?.text ?? inputRecord.text,
      ...(preparedOverride?.attachments !== undefined
        ? { attachments: preparedOverride.attachments }
        : {})
    };
    launchBackgroundSend(session, hub, sendInput, {
      inputId: inputRecord.inputId,
      rawText: inputRecord.text,
      ...(preparedOverride?.images !== undefined ? { images: preparedOverride.images } : {})
    });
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

  const resolveProjectRefsForInput = (
    session: AgentSession,
    metadata: ChatMetadata,
    rawRefs: unknown
  ): {
    readonly attachments: AgentAttachment[];
    readonly promptLines: string[];
  } => {
    if (rawRefs === undefined) return { attachments: [], promptLines: [] };
    if (!Array.isArray(rawRefs)) {
      throw badRequest('projectRefs must be an array', 'project_ref_invalid');
    }
    const workspaceCwd = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd);
    if (!workspaceCwd) {
      throw badRequest('projectRefs require a bound workspace directory', 'project_ref_invalid');
    }
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(workspaceCwd);
    } catch {
      throw badRequest('Bound workspace directory does not exist', 'project_ref_invalid');
    }
    const attachments: AgentAttachment[] = [];
    const promptLines: string[] = [];
    for (const [index, rawRef] of rawRefs.entries()) {
      if (typeof rawRef !== 'object' || rawRef === null || Array.isArray(rawRef)) {
        throw badRequest(`projectRefs[${index}] must be an object`, 'project_ref_invalid');
      }
      const ref = rawRef as Record<string, unknown>;
      if (typeof ref.relativePath !== 'string' || ref.relativePath.trim().length === 0) {
        throw badRequest(`projectRefs[${index}].relativePath is required`, 'project_ref_invalid');
      }
      let lineStart: number | undefined;
      let lineEnd: number | undefined;
      for (const key of ['lineStart', 'lineEnd'] as const) {
        const value = ref[key];
        if (value === undefined || value === null) continue;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
          throw badRequest(`projectRefs[${index}].${key} must be a positive integer`, 'project_ref_invalid');
        }
        if (key === 'lineStart') lineStart = value;
        else lineEnd = value;
      }
      if (lineEnd !== undefined && lineStart !== undefined && lineEnd < lineStart) {
        throw badRequest('projectRefs lineEnd must be >= lineStart', 'project_ref_invalid');
      }
      if (lineEnd !== undefined && lineStart === undefined) lineStart = lineEnd;
      let resolved: { readonly absolute: string; readonly relative: string };
      try {
        resolved = resolveWorkspaceRelativePath(realRoot, ref.relativePath.trim());
      } catch {
        throw badRequest(`Invalid project reference: ${ref.relativePath}`, 'project_ref_invalid');
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved.absolute);
      } catch {
        throw badRequest(`Project reference not found: ${ref.relativePath}`, 'project_ref_invalid');
      }
      if (!stat.isFile()) {
        throw badRequest(`Project reference is not a file: ${ref.relativePath}`, 'project_ref_invalid');
      }
      const rangeLabel =
        lineStart !== undefined
          ? lineEnd !== undefined && lineEnd !== lineStart
            ? `${lineStart}-${lineEnd}`
            : String(lineStart)
          : undefined;
      let isSmallText = false;
      if (stat.size <= 2 * 1024 * 1024) {
        try {
          const buffer = fs.readFileSync(resolved.absolute);
          if (!buffer.includes(0)) isSmallText = true;
        } catch {
          isSmallText = false;
        }
      }
      if (isSmallText) {
        attachments.push({
          path: resolved.relative,
          mediaType: 'text/plain',
          kind: 'text',
          ...(rangeLabel !== undefined ? { lines: rangeLabel } : {})
        });
      } else {
        promptLines.push(
          `[项目引用: ${resolved.relative}${rangeLabel ? `#L${rangeLabel}` : ''}]`
        );
      }
    }
    return { attachments, promptLines };
  };

  const resolveStagedAttachmentsForInput = async (
    session: AgentSession,
    rawAttachmentIds: unknown
  ): Promise<AgentAttachment[]> => {
    if (rawAttachmentIds === undefined) return [];
    if (!Array.isArray(rawAttachmentIds)) {
      throw badRequest('attachmentIds must be an array', 'attachment_invalid');
    }
    if (rawAttachmentIds.length === 0) return [];
    if (rawAttachmentIds.length > 8) {
      throw badRequest('Too many image attachments', 'attachment_too_many');
    }
    const dir = path.join(dataDir, 'chat-uploads', session.id, 'attachments');
    const attachments: AgentAttachment[] = [];
    for (const rawId of rawAttachmentIds) {
      if (typeof rawId !== 'string' || rawId.trim().length === 0) {
        throw badRequest('attachmentIds must contain non-empty strings', 'attachment_invalid');
      }
      const attachmentId = rawId.trim().replace(/[^A-Za-z0-9._-]/g, '');
      if (attachmentId.length === 0) {
        throw badRequest('attachmentId is invalid', 'attachment_invalid');
      }
      let candidate: string | null = null;
      const directPng = path.join(dir, `${attachmentId}.png`);
      if (fs.existsSync(directPng)) candidate = directPng;
      else {
        try {
          const entries = fs.readdirSync(dir);
          const match = entries.find(
            (name) => name.startsWith(`${attachmentId}.`) && !name.endsWith('.json')
          );
          if (match) candidate = path.join(dir, match);
        } catch {
          candidate = null;
        }
      }
      if (!candidate) {
        throw badRequest(`Attachment not found: ${attachmentId}`, 'attachment_not_found');
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(candidate);
      } catch {
        throw badRequest(`Attachment not found: ${attachmentId}`, 'attachment_not_found');
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw badRequest(`Attachment is not a regular file: ${attachmentId}`, 'attachment_invalid');
      }
      if (stat.size > 8 * 1024 * 1024) {
        throw badRequest('Image attachment exceeds 8 MiB', 'attachment_image_too_large');
      }
      const mediaType = imageMimeTypeForPath(candidate) ?? 'image/png';
      const nativeVision = await supportsNativeVision(
        session.state.runtimeId,
        session.state.model ?? null
      );
      if (!nativeVision) {
        throw badRequest(
          'The current runtime or model does not support image attachments',
          'attachment_image_unsupported'
        );
      }
      attachments.push({ path: candidate, mediaType, kind: 'image' });
    }
    return attachments;
  };

  const writeUploadStreamToFile = async (
    source: Readable | Buffer | string,
    destinationPath: string,
    maxBytes: number
  ): Promise<{ readonly bytes: number; readonly sha256: string }> => {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
    const hash = createHash('sha256');
    if (Buffer.isBuffer(source) || typeof source === 'string') {
      const buffer = Buffer.isBuffer(source) ? source : Buffer.from(source);
      if (buffer.length > maxBytes) {
        throw badRequest('Upload exceeds maximum size', 'upload_too_large');
      }
      hash.update(buffer);
      fs.writeFileSync(destinationPath, buffer, { mode: 0o600 });
      return { bytes: buffer.length, sha256: hash.digest('hex') };
    }
    const partPath = `${destinationPath}.${randomUUID()}.part`;
    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > maxBytes) {
          callback(badRequest('Upload exceeds maximum size', 'upload_too_large'));
          return;
        }
        hash.update(buffer);
        callback(null, buffer);
      }
    });
    try {
      await pipeline(source, limiter, fs.createWriteStream(partPath, { mode: 0o600 }));
      if (fs.existsSync(destinationPath)) fs.rmSync(destinationPath, { force: true });
      fs.renameSync(partPath, destinationPath);
      return { bytes, sha256: hash.digest('hex') };
    } catch (error) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      throw error;
    }
  };

  const decodeHeaderFilename = (raw: string | undefined): string | null => {
    if (typeof raw !== 'string' || raw.trim().length === 0) return null;
    let decoded = raw.trim();
    try {
      if (/%[0-9a-f]{2}/i.test(decoded)) decoded = decodeURIComponent(decoded);
    } catch {
      // Keep raw filename when percent decoding fails.
    }
    const base = path.basename(decoded.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (base.length === 0 || base === '.' || base === '..') return null;
    return base.length > 180 ? base.slice(0, 180) : base;
  };

  const uniqueUploadDestination = (dir: string, fileName: string, overwrite: boolean): string => {
    const direct = path.join(dir, fileName);
    if (overwrite || !fs.existsSync(direct)) return direct;
    const parsed = path.parse(fileName);
    for (let index = 1; index < 1000; index += 1) {
      const candidate = path.join(dir, `${parsed.name}-${index}${parsed.ext}`);
      if (!fs.existsSync(candidate)) return candidate;
    }
    return path.join(dir, `${parsed.name}-${randomUUID().slice(0, 6)}${parsed.ext}`);
  };

  const contentDisposition = (fileName: string, inline: boolean): string => {
    const ascii = fileName.replace(/[^A-Za-z0-9._-]+/g, '_') || 'download';
    return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
  };

  const parseNonNegativeQueryNumber = (value: unknown, label: string, fallback: number): number => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'number') {
      if (Number.isFinite(value) && value >= 0) return Math.floor(value);
      throw badRequest(`${label} must be a non-negative number`);
    }
    if (typeof value !== 'string') throw badRequest(`${label} must be a non-negative number`);
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw badRequest(`${label} must be a non-negative number`);
    }
    return Math.floor(parsed);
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

  const withdrawL2QueuedInput = async (
    session: AgentSession,
    queueId: string
  ): Promise<{ readonly withdrawn: boolean }> => {
    let set = withdrawingL2QueueIds.get(session.id);
    if (!set) {
      set = new Set();
      withdrawingL2QueueIds.set(session.id, set);
    }
    set.add(queueId);
    try {
      return await session.withdraw(queueId);
    } finally {
      set.delete(queueId);
      if (set.size === 0) withdrawingL2QueueIds.delete(session.id);
    }
  };

  const handleQueueUpdated = (
    session: AgentSession,
    queuedInputs: readonly QueuedAgentInput[]
  ): void => {
    const chatId = session.id;
    const prev = trackedL2Queues.get(chatId) ?? [];
    const curr = queuedInputs.map((item) => ({
      queueId: item.queueId,
      text: item.text,
      enqueuedAt: item.enqueuedAt
    }));
    trackedL2Queues.set(chatId, curr);
    const prevIds = new Set(prev.map((item) => item.queueId));
    const currIds = new Set(curr.map((item) => item.queueId));

    for (const item of curr) {
      if (prevIds.has(item.queueId)) continue;
      if (recordStore.getInput(chatId, item.queueId)) continue;
      const created = recordStore.createInput(chatId, {
        inputId: item.queueId,
        kind: 'message',
        text: item.text,
        status: 'queued',
        createdAt: item.enqueuedAt
      });
      appendUiRecord(chatId, 'input.submitted', {
        inputId: item.queueId,
        kind: 'message',
        text: item.text,
        queueOrder: created.queueOrder
      });
    }

    const withdrawing = withdrawingL2QueueIds.get(chatId);
    for (const item of prev) {
      if (currIds.has(item.queueId)) continue;
      if (withdrawing?.has(item.queueId)) {
        recordStore.updateInput(chatId, item.queueId, { status: 'withdrawn' });
        continue;
      }
      let queuedInput = recordStore.getInput(chatId, item.queueId);
      if (!queuedInput) {
        queuedInput = recordStore.createInput(chatId, {
          inputId: item.queueId,
          kind: 'message',
          text: item.text,
          status: 'queued',
          createdAt: item.enqueuedAt
        });
        appendUiRecord(chatId, 'input.submitted', {
          inputId: item.queueId,
          kind: 'message',
          text: item.text,
          queueOrder: queuedInput.queueOrder
        });
      }
      const existingActive = activeExecutions.get(chatId);
      if (existingActive && !existingActive.settled) {
        settleActiveUiExecutionSync({
          session,
          active: existingActive,
          outcome: 'failed',
          finalText: existingActive.assistantText,
          reasonCode: 'turn_superseded'
        });
      }
      const executionId = `exec_${randomUUID()}`;
      recordStore.updateInput(chatId, item.queueId, {
        status: 'running',
        executionId
      });
      appendUiRecord(
        chatId,
        'input.accepted',
        { inputId: item.queueId, executionId },
        { executionId }
      );
      const drainedActive: ActiveUiExecution = {
        inputId: item.queueId,
        executionId,
        isDrainedL2Turn: true,
        beforeGit: null,
        assistantText: '',
        settled: false,
        toolStarted: new Set<string>(),
        gitFinalizePromise: null
      };
      activeExecutions.set(chatId, drainedActive);
      runtimeStatus.markRunning(chatId, true);
      const metadata = ensureMetadataForState(session.state);
      const workspaceCwd = metadata.unbound
        ? null
        : (metadata.workspaceCwd ?? session.state.cwd);
      const skipTurnGitSnapshot =
        metadata.roleKind === 'worker' ||
        metadata.roleKind === 'reviewer' ||
        metadata.roleKind === 'verifier';
      if (workspaceCwd && !skipTurnGitSnapshot) {
        void captureGitBaseline(workspaceCwd)
          .then((baseline) => {
            if (!drainedActive.settled) {
              drainedActive.beforeGit = baseline;
            }
          })
          .catch(() => undefined);
      }
    }
  };

  const handleLedgerAppendedTurn = (
    session: AgentSession,
    entry: LedgerTurnCompletedEntry
  ): void => {
    const chatId = session.id;
    const active = activeExecutions.get(chatId);
    if (active && !active.settled) {
      const outcome: 'succeeded' | 'failed' | 'interrupted' =
        entry.outcome === 'failed'
          ? 'failed'
          : entry.outcome === 'aborted'
            ? 'interrupted'
            : 'succeeded';
      const reasonCode =
        outcome === 'failed'
          ? 'turn_failed'
          : outcome === 'interrupted'
            ? 'interrupted'
            : undefined;
      const errorMessage = entry.errorMessage;
      const finalText = entry.assistantText || active.assistantText;
      settleActiveUiExecutionSync({
        session,
        active,
        outcome,
        finalText,
        ledgerTurnId: entry.turnId,
        ...(reasonCode ? { reasonCode } : {}),
        ...(errorMessage ? { errorMessage } : {})
      });
      if (
        active.isDrainedL2Turn === true &&
        (trackedL2Queues.get(chatId)?.length ?? 0) === 0 &&
        (outerSendDepth.get(chatId) ?? 0) === 0
      ) {
        void (async () => {
          try {
            await waitPendingGitFinalizers(chatId);
            await flushSessionMeta();
          } catch {
            // Best-effort finalization for drained turns.
          }
          if (!activeExecutions.has(chatId)) {
            runtimeStatus.markRunning(chatId, false);
          }
          const hub = ensureHub(chatId);
          hub.append({
            kind: 'turn_settled',
            sessionId: chatId,
            timestamp: new Date().toISOString()
          });
          hub.append({
            kind: 'chat_status',
            sessionId: chatId,
            running: false,
            status: 'idle',
            timestamp: new Date().toISOString()
          });
          maybeStartNextQueuedUiInput(session);
        })();
      }
      return;
    }
    recordStore.ingestLedgerEntry(chatId, entry, metadataStore.get(chatId));
  };

  const attachSession = (session: AgentSession): AgentSession => {
    const existing = sessions.get(session.id);
    if (existing) return existing;
    const metadata = ensureMetadataForState(session.state);
    sessions.set(session.id, session);
    trackedL2Queues.set(
      session.id,
      session.state.queuedInputs.map((item) => ({
        queueId: item.queueId,
        text: item.text,
        enqueuedAt: item.enqueuedAt
      }))
    );
    if (
      !metadata.unbound &&
      session.state.cwd &&
      !allowedRoots.isAllowedRoot(session.state.cwd)
    ) {
      allowedRoots.registerRoot(session.state.cwd);
    }
    const hub = ensureHub(session.id);
    const unsubscribe = session.events((event: AgentSessionEvent) => {
      try {
        mapSessionEventToUi(session.id, event);
      } catch {
        // UI record projection is best effort; hub events remain authoritative.
      }
      if (
        event.kind === 'session_updated' ||
        event.kind === 'turn_ended' ||
        event.kind === 'ledger_appended' ||
        event.kind === 'queue_updated'
      ) {
        metadataStore.syncFromSessionState?.(session.state);
      }
      if (event.kind === 'ledger_appended' && event.entry.kind === 'turn_completed') {
        try {
          handleLedgerAppendedTurn(session, event.entry);
        } catch {
          // Live ledger projection is best effort; cold-start hydration remains authoritative.
        }
      } else if (event.kind === 'queue_updated') {
        try {
          handleQueueUpdated(session, event.queuedInputs);
        } catch {
          // Queue projection is best effort; L2 queue state remains authoritative.
        }
      }
      if (event.kind === 'user_question') {
        hub.append({
          kind: 'ask_user_requested',
          requestId: event.requestId,
          sessionId: session.id,
          questions: event.questions
        });
        publishUi('chats.changed', { chatId: session.id });
      } else if (event.kind === 'user_question_resolved') {
        hub.append({
          kind: 'ask_user_resolved',
          requestId: event.requestId,
          sessionId: session.id
        });
        publishUi('chats.changed', { chatId: session.id });
      }
      if (event.kind !== 'session_updated') {
        hub.append({ ...(event as unknown as Record<string, unknown>), sessionId: session.id });
      }
    });
    unsubscribers.set(session.id, unsubscribe);
    return session;
  };

  const ensureSession = async (sessionId: string): Promise<AgentSession> => {
    const existing = sessions.get(sessionId);
    if (existing) {
      await recordStore.ensureHydrated(sessionId);
      return existing;
    }
    const state = await workspace.sessionStore.loadSessionState(sessionId);
    if (!state) throw notFound(`Chat session not found: ${sessionId}`, 'chat_not_found');
    await recordStore.ensureHydrated(sessionId);
    const session = await workspace.openSession({ sessionId });
    return attachSession(session);
  };

  const syncChatSnapshot = async (
    sessionId: string,
    fallbackState?: SessionState
  ): Promise<{ readonly state: SessionState; readonly metadata: ChatMetadata }> => {
    await flushSessionMeta();
    const active = sessions.get(sessionId);
    const state =
      active?.state ??
      (await workspace.sessionStore.loadSessionState(sessionId)) ??
      fallbackState ??
      null;
    if (!state) throw notFound(`Chat session not found: ${sessionId}`, 'chat_not_found');
    metadataStore.syncFromSessionState?.(state);
    const metadata = metadataStore.get(sessionId) ?? ensureMetadataForState(state);
    return { state, metadata };
  };

  const pendingQuestionsFor = (
    session: AgentSession
  ): Array<{
    readonly requestId: string;
    readonly sessionId: string;
    readonly questions: readonly unknown[];
    readonly createdAt: string;
  }> => {
    if (typeof session.listPendingQuestions !== 'function') return [];
    return session.listPendingQuestions().map((entry) => ({
      requestId: entry.requestId,
      sessionId: entry.sessionId,
      questions: entry.questions,
      createdAt: entry.createdAt
    }));
  };

  const replaceSessionWithState = async (
    session: AgentSession,
    patch: Partial<SessionState>
  ): Promise<AgentSession> => {
    const sessionId = session.id;
    trackedL2Queues.delete(sessionId);
    withdrawingL2QueueIds.delete(sessionId);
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
    sendOptions: {
      readonly inputId: string;
      readonly images?: readonly RuntimePromptImage[];
      readonly rawText?: string;
      readonly onSettled?: (res: {
        readonly outcome: 'completed' | 'aborted' | 'failed';
        readonly assistantText: string;
        readonly errorMessage?: string;
      }) => void;
    }
  ): void => {
    const sessionId = session.id;
    const notifySettled = (res: {
      readonly outcome: 'completed' | 'aborted' | 'failed';
      readonly assistantText: string;
      readonly errorMessage?: string;
    }): void => {
      try {
        sendOptions.onSettled?.(res);
      } catch {
        // Settlement observers must never break turn cleanup.
      }
    };
    let inputRecord = recordStore.getInput(sessionId, sendOptions.inputId);
    if (!inputRecord) {
      const rawText = sendOptions.rawText ?? sendInput.text;
      inputRecord = recordStore.createInput(sessionId, {
        inputId: sendOptions.inputId,
        kind: 'message',
        text: rawText,
        status: 'queued'
      });
      appendUiRecord(sessionId, 'input.submitted', {
        inputId: inputRecord.inputId,
        kind: 'message',
        text: rawText,
        queueOrder: inputRecord.queueOrder
      });
    }
    const executionId = `exec_${randomUUID()}`;
    recordStore.updateInput(sessionId, inputRecord.inputId, {
      status: 'running',
      executionId
    });
    appendUiRecord(
      sessionId,
      'input.accepted',
      { inputId: inputRecord.inputId, executionId },
      { executionId }
    );
    const metadata = ensureMetadataForState(session.state);
    const workspaceCwd = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd);
    const skipTurnGitSnapshot =
      metadata.roleKind === 'worker' ||
      metadata.roleKind === 'reviewer' ||
      metadata.roleKind === 'verifier';
    const active: ActiveUiExecution = {
      inputId: inputRecord.inputId,
      executionId,
      beforeGit: null,
      assistantText: '',
      settled: false,
      toolStarted: new Set<string>(),
      gitFinalizePromise: null
    };
    activeExecutions.set(sessionId, active);
    runtimeStatus.markRunning(sessionId, true);
    hub.append({
      kind: 'chat_status',
      sessionId,
      running: true,
      status: 'running',
      timestamp: new Date().toISOString()
    });
    outerSendDepth.set(sessionId, (outerSendDepth.get(sessionId) ?? 0) + 1);
    void (async () => {
      let settled: TurnExecutionResult | null = null;
      let failure: unknown = null;
      try {
        if (workspaceCwd && !skipTurnGitSnapshot) {
          active.beforeGit = await captureGitBaseline(workspaceCwd);
        }
        settled = await session.send(sendInput, {
          inputId: sendOptions.inputId,
          ...(sendOptions.images !== undefined ? { images: sendOptions.images } : {})
        });
      } catch (err) {
        failure = err;
      } finally {
        const depth = (outerSendDepth.get(sessionId) ?? 1) - 1;
        if (depth <= 0) outerSendDepth.delete(sessionId);
        else outerSendDepth.set(sessionId, depth);
      }
      const failureRecord =
        typeof failure === 'object' && failure !== null
          ? (failure as { readonly code?: unknown; readonly message?: unknown })
          : null;
      if (failureRecord?.code === 'turn_active') {
        active.settled = true;
        recordStore.updateInput(sessionId, inputRecord!.inputId, {
          status: 'failed',
          reasonCode: 'turn_active',
          errorMessage:
            typeof failureRecord.message === 'string'
              ? failureRecord.message
              : String(failure)
        });
        activeExecutions.delete(sessionId);
        const failureMessage =
          typeof failureRecord.message === 'string' ? failureRecord.message : String(failure);
        hub.append({
          kind: 'turn_failed',
          sessionId,
          error: failure instanceof Error ? failure.message : String(failure),
          timestamp: new Date().toISOString()
        });
        if (sendOptions.onSettled) runtimeStatus.markRunning(sessionId, false);
        notifySettled({
          outcome: 'failed',
          assistantText: active.assistantText,
          errorMessage: failureMessage
        });
        return;
      }
      const outcome: 'succeeded' | 'failed' | 'interrupted' =
        failure !== null
          ? 'failed'
          : settled?.outcome === 'completed'
            ? 'succeeded'
            : settled?.outcome === 'aborted'
              ? 'interrupted'
              : 'failed';
      const reasonCode =
        failure !== null
          ? (failureRecord?.code !== undefined ? String(failureRecord.code) : 'turn_failed')
          : outcome === 'failed'
            ? (settled?.failureClass ?? 'turn_failed')
            : outcome === 'interrupted'
              ? 'interrupted'
              : undefined;
      const errorMessage =
        failure !== null
          ? failure instanceof Error
            ? failure.message
            : String(failure)
          : settled?.errorMessage;
      const finalText = settled?.assistantText ?? active.assistantText;
      const trackedOutcome: 'completed' | 'aborted' | 'failed' =
        outcome === 'succeeded' ? 'completed' : outcome === 'interrupted' ? 'aborted' : 'failed';

      const stillActive = activeExecutions.get(sessionId);
      if (stillActive && !stillActive.settled) {
        if (stillActive !== active) {
          settleActiveUiExecutionSync({
            session,
            active: stillActive,
            outcome: 'failed',
            finalText: stillActive.assistantText,
            reasonCode: 'drained_turn_failed',
            ...(failure !== null
              ? { errorMessage: failure instanceof Error ? failure.message : String(failure) }
              : {})
          });
        }
      }
      if (!active.settled) {
        settleActiveUiExecutionSync({
          session,
          active,
          outcome,
          finalText,
          ...(settled?.turnId ? { ledgerTurnId: settled.turnId } : {}),
          ...(reasonCode ? { reasonCode } : {}),
          ...(errorMessage ? { errorMessage } : {})
        });
      }

      await waitPendingGitFinalizers(sessionId);
      await flushSessionMeta();
      if (!activeExecutions.has(sessionId)) {
        runtimeStatus.markRunning(sessionId, false);
      }
      try {
        notifySettled({
          outcome: trackedOutcome,
          assistantText: finalText,
          ...(errorMessage !== undefined ? { errorMessage } : {})
        });
      } catch {
        // Settlement observers must never break turn cleanup.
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
      if (!runtimeStatus.isRunning(sessionId)) {
        hub.append({
          kind: 'chat_status',
          sessionId,
          running: false,
          status: 'idle',
          timestamp: new Date().toISOString()
        });
      }
      maybeStartNextQueuedUiInput(session);
    })();
  };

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
      launchBackgroundSend(session, hub, { text }, { inputId, rawText: text });
      return { mode: 'started', sessionId: chatId, inputId };
    }
    if (deliveryMode === 'steer') {
      const outcome = await session.steer(text);
      return { mode: 'steered', sessionId: chatId, outcome };
    }
    const queued = await session.enqueue({ text });
    return { mode: 'queued', sessionId: chatId, queued };
  };

  const runTrackedTurn: NonNullable<ChatCoordinationPort['runTrackedTurn']> = async (
    chatId,
    text
  ) => {
    runtimeStatus.markRunning(chatId, true);
    try {
      const session = await ensureSession(chatId);
      metadataStore.upsert(chatId, { updatedAt: new Date().toISOString() });
      const hub = ensureHub(chatId);
      const inputId = randomUUID();
      return await new Promise((resolve) => {
        launchBackgroundSend(
          session,
          hub,
          { text },
          {
            inputId,
            rawText: text,
            onSettled: (res) => resolve(res)
          }
        );
      });
    } catch (error) {
      runtimeStatus.markRunning(chatId, false);
      throw error;
    }
  };

  const beginExternalTurn: NonNullable<ChatCoordinationPort['beginExternalTurn']> = async (
    chatId: string,
    promptText: string,
    turnOptions?: { readonly skipIfBusy?: boolean }
  ): Promise<ExternalChatTurnHandle | null> => {
    const session = await ensureSession(chatId);
    if (turnOptions?.skipIfBusy === true && (isRunning(chatId) || session.isBusy)) {
      return null;
    }
    const inputId = randomUUID();
    const executionId = `exec_${randomUUID()}`;
    const inputRecord = recordStore.createInput(chatId, {
      inputId,
      kind: 'message',
      text: promptText,
      status: 'queued'
    });
    appendUiRecord(chatId, 'input.submitted', {
      inputId,
      kind: 'message',
      text: promptText,
      queueOrder: inputRecord.queueOrder
    });
    recordStore.updateInput(chatId, inputId, { status: 'running', executionId });
    appendUiRecord(chatId, 'input.accepted', { inputId, executionId }, { executionId });
    const metadata = ensureMetadataForState(session.state);
    const workspaceCwd = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd);
    const skipTurnGitSnapshot =
      metadata.roleKind === 'worker' ||
      metadata.roleKind === 'reviewer' ||
      metadata.roleKind === 'verifier';
    const active: ActiveUiExecution = {
      inputId,
      executionId,
      beforeGit: null,
      assistantText: '',
      settled: false,
      toolStarted: new Set<string>(),
      gitFinalizePromise: null
    };
    activeExecutions.set(chatId, active);
    outerSendDepth.set(chatId, (outerSendDepth.get(chatId) ?? 0) + 1);
    runtimeStatus.markRunning(chatId, true);
    const hub = ensureHub(chatId);
    const startedAt = new Date().toISOString();
    hub.append({
      kind: 'chat_status',
      sessionId: chatId,
      running: true,
      status: 'running',
      timestamp: startedAt
    });
    metadataStore.upsert(chatId, { updatedAt: startedAt });
    if (workspaceCwd && !skipTurnGitSnapshot) {
      try {
        active.beforeGit = await captureGitBaseline(workspaceCwd);
      } catch {
        active.beforeGit = null;
      }
    }

    let settledOnce = false;
    const settle = async (
      outcome: 'succeeded' | 'interrupted' | 'failed',
      result: {
        readonly assistantText?: string;
        readonly errorMessage?: string;
      }
    ): Promise<void> => {
      if (settledOnce) return;
      settledOnce = true;
      const depth = (outerSendDepth.get(chatId) ?? 1) - 1;
      if (depth <= 0) outerSendDepth.delete(chatId);
      else outerSendDepth.set(chatId, depth);
      const finalText = result.assistantText ?? active.assistantText;
      const reasonCode =
        outcome === 'failed'
          ? 'turn_failed'
          : outcome === 'interrupted'
            ? 'interrupted'
            : undefined;
      settleActiveUiExecutionSync({
        session,
        active,
        outcome,
        finalText,
        ...(reasonCode ? { reasonCode } : {}),
        ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {})
      });
      await waitPendingGitFinalizers(chatId);
      await flushSessionMeta();
      if ((outerSendDepth.get(chatId) ?? 0) === 0 && !activeExecutions.has(chatId)) {
        runtimeStatus.markRunning(chatId, false);
      }
      const settledAt = new Date().toISOString();
      if (outcome === 'failed') {
        hub.append({
          kind: 'turn_failed',
          sessionId: chatId,
          error: result.errorMessage ?? 'Turn failed',
          timestamp: settledAt
        });
      } else {
        hub.append({
          kind: 'turn_settled',
          sessionId: chatId,
          result: {
            outcome: outcome === 'succeeded' ? 'completed' : 'aborted',
            assistantText: finalText,
            ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {})
          },
          timestamp: settledAt
        });
      }
      if (!runtimeStatus.isRunning(chatId)) {
        hub.append({
          kind: 'chat_status',
          sessionId: chatId,
          running: false,
          status: 'idle',
          timestamp: new Date().toISOString()
        });
      }
      maybeStartNextQueuedUiInput(session);
    };

    return {
      complete: async (result) => {
        if (result.outcome === 'queued') {
          if (settledOnce) return;
          settledOnce = true;
          const depth = (outerSendDepth.get(chatId) ?? 1) - 1;
          if (depth <= 0) outerSendDepth.delete(chatId);
          else outerSendDepth.set(chatId, depth);
          if (activeExecutions.get(chatId) === active && !active.settled) {
            active.settled = true;
            activeExecutions.delete(chatId);
            recordStore.updateInput(chatId, inputId, { status: 'withdrawn' });
          }
          return;
        }
        const rawOutcome = result.outcome ?? 'completed';
        const outcome =
          rawOutcome === 'failed'
            ? 'failed'
            : rawOutcome === 'aborted'
              ? 'interrupted'
              : 'succeeded';
        await settle(outcome, {
          ...(result.assistantText !== undefined ? { assistantText: result.assistantText } : {}),
          ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {})
        });
      },
      fail: async (error) => {
        await settle('failed', {
          errorMessage: error instanceof Error ? error.message : String(error)
        });
      }
    };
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
      const synced = await syncChatSnapshot(chatId);
      return buildSummary(synced.state, synced.metadata, isRunning(chatId)) as unknown as Record<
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
    async createChat(input: ChatCreateBridgeInput): Promise<{ readonly chatId: string; readonly sessionId: string }> {
      const profile = input.profileId ? workspace.profiles.getProfile(input.profileId) : null;
      if (input.profileId && !profile) {
        throw notFound(`Profile not found: ${input.profileId}`, 'profile_not_found');
      }
      const defaults = resolveRoleDefaults(profile?.id);
      const runtimeId = input.runtimeId ?? defaults.runtimeId ?? 'claude';
      const model = input.model ?? defaults.model;
      const effort = input.effort ?? defaults.effort;
      const unbound =
        input.unbound === true ||
        input.cwd === undefined ||
        input.cwd === null ||
        input.cwd.trim().length === 0;
      const sessionId = `sess-${randomUUID()}`;
      let cwd: string;
      if (unbound) {
        cwd = path.join(dataDir, 'l4', 'unbound', sessionId);
        fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      } else {
        cwd = path.resolve(input.cwd!);
      }
      const title = input.title ?? (profile?.name ? `${profile.name} · 对话` : '新对话');
      const creationFields: Partial<ChatMetadata> = {
        title,
        unbound,
        workspaceCwd: unbound ? null : cwd,
        parentChatId: input.parentChatId ?? null,
        spaceId: input.spaceId ?? null,
        demandId: input.demandId ?? null,
        subtopic: input.subtopic ?? null,
        branch: input.branch ?? null,
        worktreePath: input.worktreePath ?? null,
        repoRoot: input.repoRoot ?? null,
        isWorktree: input.isWorktree === true,
        roleKind: input.roleKind ?? null,
        baseProfileId: profile?.id ?? 'assistant'
      };
      const session = await workspace.createSession({
        sessionId,
        cwd,
        ...(profile ? { profileId: profile.id } : {}),
        runtimeId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(title ? { title } : {}),
        metadata: buildSessionCreationExtension(creationFields)
      });
      attachSession(session);
      if (!unbound) {
        try {
          allowedRoots.registerRoot(cwd);
        } catch {
          // Ignore registration errors.
        }
      }
      metadataStore.upsert(sessionId, {
        ...creationFields,
        createdAt: session.state.createdAt,
        updatedAt: session.state.updatedAt
      });
      await syncChatSnapshot(sessionId, session.state);
      return { chatId: sessionId, sessionId };
    },
    readTranscript,
    sendMessage,
    runTrackedTurn,
    beginExternalTurn,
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
    await flushSessionMeta();
    await workspace.deleteSession(id);
    removeShadowProfile(id);
    metadataStore.remove(id);
    activeExecutions.delete(id);
    trackedL2Queues.delete(id);
    withdrawingL2QueueIds.delete(id);
    pendingGitFinalizers.delete(id);
    outerSendDepth.delete(id);
    recordStore.deleteChat(id);
    try {
      fs.rmSync(path.join(dataDir, 'l4', 'turn-snapshots', id), {
        recursive: true,
        force: true
      });
    } catch {
      // Best-effort snapshot cleanup.
    }
    const clearedParentIds = metadataStore.clearParentReferences(id);
    await flushSessionMeta();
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
      app.get('/api/chats', async (request) => {
        const ui = isUiClientRequest(request);
        await flushSessionMeta();
        const states = await workspace.listSessions();
        const chats: ChatSummary[] = [];
        const uiChats: Array<Record<string, unknown>> = [];
        for (const state of states) {
          metadataStore.syncFromSessionState?.(state);
          const metadata = ensureMetadataForState(state);
          const isPeerLineage =
            metadata.parentChatId !== null || metadata.demandId !== null;
          if (state.sessionId.startsWith('l2-') && !isPeerLineage) continue;
          if (!metadata.unbound) {
            allowedRoots.registerRoot(metadata.workspaceCwd ?? state.cwd);
          }
          const running = isRunning(state.sessionId);
          chats.push(buildSummary(state, metadata, running));
          if (ui) uiChats.push(buildUiChat(state, metadata, running));
        }
        const sortRows = (rows: Array<Record<string, any>>): void => {
          rows.sort((a, b) => {
            const aPinned = a.pinned === true;
            const bPinned = b.pinned === true;
            if (aPinned !== bPinned) return aPinned ? -1 : 1;
            const timeDiff = Date.parse(String(b.updatedAt ?? '')) - Date.parse(String(a.updatedAt ?? ''));
            if (timeDiff !== 0) return timeDiff;
            return String(a.sessionId ?? a.chatId ?? '').localeCompare(String(b.sessionId ?? b.chatId ?? ''));
          });
        };
        if (ui) {
          sortRows(uiChats);
          return wrapUiData(uiChats);
        }
        sortRows(chats as unknown as Array<Record<string, any>>);
        return { chats };
      });

      app.post('/api/chats', async (request) => {
        const uiRequest = isUiClientRequest(request);
        const body = asRecord(request.body);
        if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== 'string') {
          throw badRequest('cwd must be a string or null');
        }
        if (body.directory !== undefined && body.directory !== null && typeof body.directory !== 'string') {
          throw badRequest('directory must be a string or null');
        }
        if (body.roleId !== undefined && typeof body.roleId !== 'string') {
          throw badRequest('roleId must be a string');
        }
        if (body.topic !== undefined && body.topic !== null && typeof body.topic !== 'string') {
          throw badRequest('topic must be a string or null');
        }
        if (body.subtopic !== undefined && body.subtopic !== null && typeof body.subtopic !== 'string') {
          throw badRequest('subtopic must be a string or null');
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
        const rawPermissionMode =
          body.permissionMode === 'plan' ? 'read-only' : body.permissionMode;
        if (rawPermissionMode !== undefined) {
          parsePermissionMode(rawPermissionMode);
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

        const requestedProfileId =
          typeof body.profileId === 'string' && body.profileId.trim().length > 0
            ? body.profileId.trim()
            : typeof body.roleId === 'string' && body.roleId.trim().length > 0
              ? body.roleId.trim()
              : undefined;
        const profileId = requestedProfileId;
        const profile = profileId ? workspace.profiles.getProfile(profileId) : null;
        if (profileId && !profile) {
          throw notFound(`Profile not found: ${profileId}`, 'profile_not_found');
        }
        const baseProfileId = profile?.id ?? 'assistant';
        const permissionMode =
          rawPermissionMode === undefined ? null : parsePermissionMode(rawPermissionMode);
        const roleDefaults = resolveRoleDefaults(profile?.id ?? baseProfileId);
        const runtimeId =
          typeof body.runtimeId === 'string' && body.runtimeId.trim().length > 0
            ? body.runtimeId.trim()
            : (roleDefaults.runtimeId ?? profile?.preferredRuntimeId ?? 'claude');
        let model =
          typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim()
            : undefined;
        if (!model) {
          if (runtimeId === 'antigravity') {
            model = 'gemini-4-neon';
          } else if (roleDefaults.model ?? profile?.preferredModel) {
            model = roleDefaults.model ?? profile?.preferredModel;
          }
        }
        const effort =
          typeof body.effort === 'string' && body.effort.trim().length > 0
            ? body.effort.trim()
            : roleDefaults.effort;

        const rawDirectory =
          typeof body.directory === 'string' && body.directory.trim().length > 0
            ? body.directory.trim()
            : typeof body.cwd === 'string' && body.cwd.trim().length > 0
              ? body.cwd.trim()
              : undefined;
        const explicitUnbound = body.unbound;
        const unbound =
          explicitUnbound === true ||
          body.cwd === null ||
          body.directory === null ||
          (uiRequest && explicitUnbound === undefined && rawDirectory === undefined);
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
          cwd = path.resolve(rawDirectory ?? defaultWorkspaceCwd);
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
        const autonomyMode =
          body.autonomyMode !== undefined && body.autonomyMode !== null
            ? parseAutonomyMode(body.autonomyMode)
            : null;
        const creationFields: Partial<ChatMetadata> = {
          title,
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
          topic:
            typeof body.topic === 'string' && body.topic.trim().length > 0
              ? body.topic.trim()
              : null,
          autonomyMode
        };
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
            ...(title.length > 0 ? { title } : {}),
            ...(permissionMode !== null ? { permissionMode } : {}),
            metadata: buildSessionCreationExtension(creationFields),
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
        metadataStore.upsert(sessionId, {
          ...creationFields,
          createdAt: state.createdAt,
          updatedAt: state.updatedAt
        });
        await recordStore.ensureHydrated(sessionId);
        await flushSessionMeta();
        const synced = await syncChatSnapshot(sessionId, state);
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
              rawText: initialText,
              ...(prepared.images !== undefined ? { images: prepared.images } : {})
            }
          );
        }
        if (uiRequest) {
          return wrapUiData(buildUiChat(synced.state, synced.metadata, isRunning(session.id)));
        }
        return {
          chat: buildSummary(synced.state, synced.metadata, isRunning(session.id)),
          state: publicSessionState(synced.state, synced.metadata),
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
        const synced = await syncChatSnapshot(id, session.state);
        const state = synced.state;
        const metadata = synced.metadata;
        if (isUiClientRequest(request)) {
          return wrapUiData(buildUiChat(state, metadata, isRunning(id)));
        }
        const ledger = await session.readLedger();
        const pending = pendingQuestionsFor(session);
        return {
          chat: buildSummary(state, metadata, isRunning(id)),
          state: publicSessionState(state, metadata),
          running: isRunning(id),
          ledger,
          latestEventSeq: ensureHub(id).nextSeq - 1,
          pendingAskUser: pending[0] ?? null,
          pendingAskUsers: pending,
          pendingQuestions: pending,
          queuedInputs: state.queuedInputs,
          chatMetadata: metadata,
          forkContext: metadata.forkContext ?? null
        };
      });

      app.patch('/api/chats/:id', async (request) => {
        const ui = isUiClientRequest(request);
        const id = requireParam(request.params, 'id');
        let session = await ensureSession(id);
        const body = optionalRecord(request.body);
        if (body.title !== undefined && typeof body.title !== 'string') {
          throw badRequest('title must be a string');
        }
        if (body.topic !== undefined && body.topic !== null && typeof body.topic !== 'string') {
          throw badRequest('topic must be a string or null');
        }
        if (body.subtopic !== undefined && body.subtopic !== null && typeof body.subtopic !== 'string') {
          throw badRequest('subtopic must be a string or null');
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
        if (body.roleId !== undefined && typeof body.roleId !== 'string') {
          throw badRequest('roleId must be a string');
        }
        const hasPermissionPatch = Object.hasOwn(body, 'permissionMode');
        if (hasPermissionPatch) {
          parsePermissionMode(body.permissionMode === 'plan' ? 'read-only' : body.permissionMode);
        }
        const existingMetadata = ensureMetadataForState(session.state);
        assertExpectedRevision(existingMetadata, body.expectedRevision);
        const currentBaseProfileId = resolveBaseProfileId(existingMetadata, session.state);
        let targetBaseProfileId = currentBaseProfileId;
        let baseProfileChanged = false;
        const requestedProfileIdRaw =
          typeof body.profileId === 'string' && body.profileId.trim().length > 0
            ? body.profileId.trim()
            : typeof body.roleId === 'string' && body.roleId.trim().length > 0
              ? body.roleId.trim()
              : undefined;
        if (requestedProfileIdRaw !== undefined) {
          const nextProfileId = requestedProfileIdRaw;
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
          targetPermissionMode = parsePermissionMode(
            body.permissionMode === 'plan' ? 'read-only' : body.permissionMode
          );
          permissionChanged = targetPermissionMode !== existingMetadata.permissionMode;
        }
        const hasExplicitProfilePatch = requestedProfileIdRaw !== undefined;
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
          session = await replaceSessionWithState(session, {
            profileId: desiredSessionProfileId,
            permissionMode: targetPermissionMode
          });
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
        const patch: Partial<ChatMetadata> = {
          updatedAt: now,
          revision: existingMetadata.revision + 1
        };
        if (typeof body.title === 'string') patch.title = body.title.trim();
        if (body.topic !== undefined) {
          patch.topic =
            typeof body.topic === 'string' && body.topic.trim().length > 0
              ? body.topic.trim()
              : null;
        }
        if (body.subtopic !== undefined) {
          patch.subtopic =
            typeof body.subtopic === 'string' && body.subtopic.trim().length > 0
              ? body.subtopic.trim()
              : null;
        }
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
        metadataStore.upsert(id, patch);
        const synced = await syncChatSnapshot(id, session.state);
        const summary = buildSummary(synced.state, synced.metadata, isRunning(id));
        ensureHub(id).append({
          kind: 'chat_updated',
          sessionId: id,
          chat: summary,
          timestamp: now
        });
        publishUi('chat.metadata_updated', { chatId: id });
        publishUi('chats.changed', { chatId: id });
        if (ui) return wrapUiData(buildUiChat(synced.state, synced.metadata, isRunning(id)));
        return {
          chat: summary,
          state: publicSessionState(synced.state, synced.metadata)
        };
      });

      app.delete('/api/chats/:id', async (request) => {
        const ui = isUiClientRequest(request);
        const id = requireParam(request.params, 'id');
        const query = optionalRecord(request.query, 'Query parameters');
        const body = optionalRecord(request.body);
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const hasExpected = Object.hasOwn(body, 'expectedRevision') || query.expectedRevision !== undefined;
        if (hasExpected) {
          assertExpectedRevision(metadata, body.expectedRevision ?? query.expectedRevision);
        }
        const force =
          query.force === '1' ||
          query.force === 'true' ||
          body.force === true ||
          (ui && hasExpected);
        const result = await deleteChat(id, { force });
        publishUi('chats.changed', { chatId: id });
        return ui ? wrapUiData(result) : result;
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
        const title =
          typeof body.title === 'string' && body.title.trim().length > 0
            ? body.title.trim()
            : `${sourceMeta.title || '对话'} · 分叉`;
        const forkFields: Partial<ChatMetadata> = {
          title,
          unbound,
          workspaceCwd: unbound ? null : cwd,
          parentChatId: id,
          baseProfileId: sourceBaseProfileId,
          permissionMode: sourcePermissionMode,
          autonomyMode: sourceMeta.autonomyMode,
          forkContext
        };
        let newSession: AgentSession;
        try {
          newSession = await workspace.createSession({
            sessionId: newSessionId,
            cwd,
            runtimeId: source.state.runtimeId,
            profileId: forkProfileId,
            ...(source.state.model ? { model: source.state.model } : {}),
            ...(source.state.effort ? { effort: source.state.effort } : {}),
            ...(title ? { title } : {}),
            ...(sourcePermissionMode !== null ? { permissionMode: sourcePermissionMode } : {}),
            metadata: buildSessionCreationExtension(forkFields)
          });
        } catch (error) {
          if (sourcePermissionMode !== null) removeShadowProfile(newSessionId);
          throw error;
        }
        attachSession(newSession);
        const state = newSession.state;
        metadataStore.upsert(newSessionId, {
          ...forkFields,
          createdAt: state.createdAt,
          updatedAt: state.updatedAt
        });
        const synced = await syncChatSnapshot(newSessionId, state);
        return {
          chat: buildSummary(synced.state, synced.metadata, false),
          state: publicSessionState(synced.state, synced.metadata),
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
        await ensureUiRecords(session);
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
        metadataStore.upsert(id, { updatedAt: completedAt });
        appendUiRecord(id, 'chat.shell_command', { ...record }, { createdAt: completedAt });
        const synced = await syncChatSnapshot(id, session.state);
        ensureHub(id).append({
          kind: 'shell_command_completed',
          sessionId: id,
          command: record.command,
          record,
          shellRecord: record,
          timestamp: completedAt
        });
        const summary = buildSummary(synced.state, synced.metadata, isRunning(id));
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
        await flushSessionMeta();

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
              rawText: body.text,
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
        const result = await session.askSideQuestion(body.question, {
          ...(model !== undefined ? { model } : {}),
          timeoutMs
        });
        return isUiClientRequest(request) ? wrapUiData(result) : result;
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
        const withdrawResult = await withdrawL2QueuedInput(session, queueId);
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
        const withdrawResult = await withdrawL2QueuedInput(session, queueId);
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
        const result = await withdrawL2QueuedInput(session, queueId);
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
        metadataStore.upsert(id, {
          updatedAt: session.state.updatedAt,
          lastRuntimeSwitchNotice: {
            fromRuntimeId,
            toRuntimeId: runtimeId,
            handoffStrategy,
            message: handoffNotice.message,
            at: session.state.updatedAt
          }
        });
        const synced = await syncChatSnapshot(id, session.state);
        return {
          state: publicSessionState(synced.state, synced.metadata),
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
        const ui = isUiClientRequest(request);
        if (ui) await ensureUiRecords(session);
        const inputId = randomUUID();
        const executionId = `exec_${randomUUID()}`;
        if (ui) {
          recordStore.createInput(id, {
            inputId,
            kind: 'compact',
            text:
              typeof body.customPrompt === 'string' && body.customPrompt.trim().length > 0
                ? body.customPrompt.trim()
                : '/compact',
            status: 'running',
            executionId
          });
          appendUiRecord(id, 'input.submitted', {
            inputId,
            kind: 'compact',
            text: '/compact',
            queueOrder: recordStore.getInput(id, inputId)?.queueOrder ?? 1
          });
          appendUiRecord(
            id,
            'input.accepted',
            { inputId, executionId },
            { executionId }
          );
        }
        const result = await session.compact({
          ...(typeof body.customPrompt === 'string' ? { customPrompt: body.customPrompt } : {})
        });
        metadataStore.upsert(id, { updatedAt: session.state.updatedAt });
        await flushSessionMeta();
        if (ui) {
          const outcome: UiInputStatus = result.accepted ? 'succeeded' : 'failed';
          appendUiRecord(
            id,
            'terminal',
            {
              outcome: outcome === 'succeeded' ? 'succeeded' : 'failed',
              text: result.accepted ? '上下文已压缩' : (result.reason ?? '压缩失败'),
              ...(result.accepted ? {} : { reasonCode: result.reason ?? 'compact_rejected' })
            },
            { executionId }
          );
          appendUiRecord(
            id,
            'input.finished',
            { inputId, executionId, state: outcome === 'succeeded' ? 'succeeded' : 'failed' },
            { executionId }
          );
          recordStore.updateInput(id, inputId, { status: outcome });
          publishUi('chats.changed', { chatId: id });
          return wrapUiData(result);
        }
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

      app.get('/api/chats/:id/questions', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const pending = pendingQuestionsFor(session);
        const payload = {
          sessionId: id,
          pendingQuestions: pending,
          questions: pending,
          pendingAskUser: pending[0] ?? null,
          pendingAskUsers: pending
        };
        return isUiClientRequest(request) ? wrapUiData(payload) : payload;
      });

      const answerAskUser = async (
        id: string,
        requestId: string,
        rawBody: unknown
      ): Promise<Record<string, unknown>> => {
        const session = await ensureSession(id);
        const body = asRecord(rawBody);
        if (typeof body.answers !== 'object' || body.answers === null || Array.isArray(body.answers)) {
          throw badRequest('answers must be an object');
        }
        const answers = body.answers as UserQuestionAnswers;
        const resolved = await session.replyUserQuestion(requestId, answers);
        if (!resolved) {
          const pending =
            typeof session.listPendingQuestions === 'function'
              ? session.listPendingQuestions()
              : [];
          if (pending.some((entry) => entry.requestId === requestId)) {
            throw conflict(
              `Pending ask_user request ${requestId} for session ${id} cannot be completed`,
              'ask_user_conflict'
            );
          }
          throw notFound(
            `No pending ask_user request ${requestId} for session ${id}`,
            'ask_user_not_found'
          );
        }
        return { ok: true, sessionId: id, requestId };
      };

      app.post('/api/chats/:id/ask-user/:requestId', async (request) =>
        answerAskUser(
          requireParam(request.params, 'id'),
          requireParam(request.params, 'requestId'),
          request.body
        )
      );

      app.post('/api/chats/:id/questions/:requestId', async (request) =>
        answerAskUser(
          requireParam(request.params, 'id'),
          requireParam(request.params, 'requestId'),
          request.body
        )
      );

      app.post('/api/chats/:id/archive', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = optionalRecord(request.body);
        const existing = ensureMetadataForState(session.state);
        assertExpectedRevision(existing, body.expectedRevision);
        const now = new Date().toISOString();
        metadataStore.upsert(id, {
          archived: true,
          revision: existing.revision + 1,
          updatedAt: now
        });
        const synced = await syncChatSnapshot(id, session.state);
        const summary = buildSummary(synced.state, synced.metadata, isRunning(id));
        ensureHub(id).append({ kind: 'chat_updated', sessionId: id, chat: summary, timestamp: now });
        publishUi('chats.changed', { chatId: id });
        return wrapUiData(buildUiChat(synced.state, synced.metadata, isRunning(id)));
      });

      app.post('/api/chats/:id/unarchive', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = optionalRecord(request.body);
        const existing = ensureMetadataForState(session.state);
        assertExpectedRevision(existing, body.expectedRevision);
        const now = new Date().toISOString();
        metadataStore.upsert(id, {
          archived: false,
          revision: existing.revision + 1,
          updatedAt: now
        });
        const synced = await syncChatSnapshot(id, session.state);
        const summary = buildSummary(synced.state, synced.metadata, isRunning(id));
        ensureHub(id).append({ kind: 'chat_updated', sessionId: id, chat: summary, timestamp: now });
        publishUi('chats.changed', { chatId: id });
        return wrapUiData(buildUiChat(synced.state, synced.metadata, isRunning(id)));
      });

      app.post('/api/chats/:id/pin', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = optionalRecord(request.body);
        if (typeof body.pinned !== 'boolean') {
          throw badRequest('pinned must be a boolean');
        }
        const existing = ensureMetadataForState(session.state);
        assertExpectedRevision(existing, body.expectedRevision);
        const now = new Date().toISOString();
        metadataStore.upsert(id, {
          pinned: body.pinned,
          pinnedAt: body.pinned ? now : null,
          revision: existing.revision + 1,
          updatedAt: now
        });
        const synced = await syncChatSnapshot(id, session.state);
        const summary = buildSummary(synced.state, synced.metadata, isRunning(id));
        ensureHub(id).append({ kind: 'chat_updated', sessionId: id, chat: summary, timestamp: now });
        publishUi('chat.metadata_updated', { chatId: id });
        publishUi('chats.changed', { chatId: id });
        return wrapUiData(buildUiChat(synced.state, synced.metadata, isRunning(id)));
      });

      app.post('/api/chats/:id/summarize-title', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = await ensureUiRecords(session);
        const ledger = await session.readLedger();
        const turns = ledger.filter((entry) => entry.kind === 'turn_completed');
        const lastTurn = turns.at(-1);
        let source = '';
        if (lastTurn && lastTurn.kind === 'turn_completed') {
          source = `${lastTurn.userText}\n${lastTurn.assistantText}`;
        }
        if (source.trim().length === 0) {
          const inputs = recordStore.listInputs(id, 0, 1000).filter((entry) => entry.kind === 'message');
          source = inputs.at(-1)?.text ?? '';
        }
        if (source.trim().length === 0) {
          const records = recordStore.listRecords(id, 0, 1000).records;
          source =
            records
              .filter((record) => record.kind === 'reply.delta' || record.kind === 'terminal')
              .map((record) => String(record.data.delta ?? record.data.text ?? ''))
              .join(' ') ?? '';
        }
        const cleaned = source
          .replace(/```[\s\S]*?```/g, ' ')
          .replace(/<sidera_[^>]*>[\s\S]*?<\/sidera_[^>]*>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/`[^`]*`/g, ' ')
          .replace(/(?:[A-Za-z]:)?(?:\/[\w.@+-]+){2,}/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const nextTitle = cleaned.length > 0 ? cleaned.slice(0, 36) : '新对话';
        const changed = nextTitle !== metadata.title;
        let finalMetadata = metadata;
        if (changed) {
          const now = new Date().toISOString();
          finalMetadata = metadataStore.upsert(id, {
            title: nextTitle,
            revision: metadata.revision + 1,
            updatedAt: now
          });
          publishUi('chat.metadata_updated', { chatId: id });
          publishUi('chats.changed', { chatId: id });
        }
        if (changed) await flushSessionMeta();
        return wrapUiData({ title: finalMetadata.title, changed });
      });

      app.post('/api/chats/:id/role', async (request) => {
        const id = requireParam(request.params, 'id');
        let session = await ensureSession(id);
        const body = optionalRecord(request.body);
        if (typeof body.roleId !== 'string' || body.roleId.trim().length === 0) {
          throw badRequest('roleId must be a non-empty string');
        }
        const roleId = body.roleId.trim();
        const profile = workspace.profiles.getProfile(roleId);
        if (!profile) throw notFound(`Profile not found: ${roleId}`, 'profile_not_found');
        if (isRunning(id)) throw conflict('Cannot switch role while a turn is running', 'chat_busy');
        const existing = ensureMetadataForState(session.state);
        assertExpectedRevision(existing, body.expectedRevision);
        const defaults = resolveRoleDefaults(roleId);
        const targetRuntimeId = defaults.runtimeId ?? profile.preferredRuntimeId ?? session.state.runtimeId;
        const targetModel = defaults.model ?? profile.preferredModel;
        const targetEffort = defaults.effort;
        const permissionMode = existing.permissionMode;
        if (permissionMode !== null) {
          ensureShadowProfile(id, roleId, permissionMode);
        } else {
          removeShadowProfile(id);
        }
        const desiredProfileId = permissionMode !== null ? shadowProfileId(id) : roleId;
        await session.setProfile(desiredProfileId);
        if (targetRuntimeId && targetRuntimeId !== session.state.runtimeId) {
          await session.switchRuntime(targetRuntimeId, {
            ...(targetModel ? { model: targetModel } : {}),
            ...(targetEffort ? { effort: targetEffort } : {})
          });
        } else if (
          (targetModel ?? null) !== (session.state.model ?? null) ||
          (targetEffort ?? null) !== (session.state.effort ?? null)
        ) {
          session = await replaceSessionWithState(session, {
            model: targetModel ?? null,
            effort: targetEffort ?? null
          });
        }
        const now = new Date().toISOString();
        metadataStore.upsert(id, {
          baseProfileId: roleId,
          modelOverride: null,
          thinkingOverride: null,
          revision: existing.revision + 1,
          updatedAt: now
        });
        const synced = await syncChatSnapshot(id, session.state);
        const summary = buildSummary(synced.state, synced.metadata, false);
        ensureHub(id).append({ kind: 'chat_updated', sessionId: id, chat: summary, timestamp: now });
        publishUi('chats.changed', { chatId: id });
        publishUi('chat.metadata_updated', { chatId: id });
        return wrapUiData(buildUiChat(synced.state, synced.metadata, false));
      });

      app.put('/api/chats/:id/settings', async (request) => {
        const id = requireParam(request.params, 'id');
        let session = await ensureSession(id);
        const body = optionalRecord(request.body);
        const existing = ensureMetadataForState(session.state);
        assertExpectedRevision(existing, body.expectedRevision);
        let nextModelOverride = existing.modelOverride;
        if (Object.hasOwn(body, 'model')) {
          if (body.model === null) nextModelOverride = null;
          else if (typeof body.model === 'string' && body.model.trim().length > 0) {
            nextModelOverride = { modelId: body.model.trim() };
          } else if (typeof body.model === 'object' && body.model !== null && !Array.isArray(body.model)) {
            const record = body.model as Record<string, unknown>;
            if (typeof record.modelId !== 'string' || record.modelId.trim().length === 0) {
              throw badRequest('model.modelId must be a non-empty string');
            }
            nextModelOverride = {
              ...(typeof record.providerId === 'string' && record.providerId.trim().length > 0
                ? { providerId: record.providerId.trim() }
                : {}),
              modelId: record.modelId.trim()
            };
          } else {
            throw badRequest('model must be an object, string, or null');
          }
        }
        let nextThinkingOverride = existing.thinkingOverride;
        if (Object.hasOwn(body, 'thinking')) {
          if (body.thinking === null) nextThinkingOverride = null;
          else if (typeof body.thinking === 'string' && body.thinking.trim().length > 0) {
            nextThinkingOverride = { variant: body.thinking.trim() };
          } else if (typeof body.thinking === 'object' && body.thinking !== null && !Array.isArray(body.thinking)) {
            const record = body.thinking as Record<string, unknown>;
            nextThinkingOverride = {
              ...(typeof record.variant === 'string' && record.variant.trim().length > 0
                ? { variant: record.variant.trim() }
                : {})
            };
          } else {
            throw badRequest('thinking must be an object, string, or null');
          }
        }
        const hasPermissionPatch = Object.hasOwn(body, 'permissionMode');
        let nextPermissionMode = existing.permissionMode;
        if (hasPermissionPatch) {
          const raw = body.permissionMode === 'plan' ? 'read-only' : body.permissionMode;
          nextPermissionMode = parsePermissionMode(raw);
        }
        const currentPermissionMode =
          session.state.permissionMode ?? existing.permissionMode ?? null;
        if (
          hasPermissionPatch &&
          nextPermissionMode !== currentPermissionMode &&
          isRunning(id)
        ) {
          throw conflict(
            'Cannot change the chat permissions while a turn is running',
            'chat_busy'
          );
        }
        const baseProfileId = resolveBaseProfileId(existing, session.state);
        if (!isRunning(id)) {
          const roleDefaults = resolveRoleDefaults(baseProfileId);
          const desiredModel = nextModelOverride?.modelId ?? roleDefaults.model ?? null;
          const desiredEffort = nextThinkingOverride?.variant ?? roleDefaults.effort ?? null;
          if (nextPermissionMode !== null) {
            ensureShadowProfile(id, baseProfileId, nextPermissionMode);
          }
          const desiredProfileId =
            nextPermissionMode !== null ? shadowProfileId(id) : baseProfileId;
          const needsReplace =
            (session.state.model ?? null) !== desiredModel ||
            (session.state.effort ?? null) !== desiredEffort ||
            (session.state.profileId ?? null) !== desiredProfileId ||
            (session.state.permissionMode ?? null) !== nextPermissionMode;
          if (needsReplace) {
            session = await replaceSessionWithState(session, {
              model: desiredModel,
              effort: desiredEffort,
              profileId: desiredProfileId,
              permissionMode: nextPermissionMode
            });
          }
          if (nextPermissionMode === null) removeShadowProfile(id);
        } else if (nextPermissionMode !== null) {
          ensureShadowProfile(id, baseProfileId, nextPermissionMode);
        }
        const now = new Date().toISOString();
        metadataStore.upsert(id, {
          modelOverride: nextModelOverride,
          thinkingOverride: nextThinkingOverride,
          ...(hasPermissionPatch ? { permissionMode: nextPermissionMode } : {}),
          revision: existing.revision + 1,
          updatedAt: now
        });
        const synced = await syncChatSnapshot(id, session.state);
        const summary = buildSummary(synced.state, synced.metadata, isRunning(id));
        ensureHub(id).append({ kind: 'chat_updated', sessionId: id, chat: summary, timestamp: now });
        publishUi('chat.metadata_updated', { chatId: id });
        publishUi('chats.changed', { chatId: id });
        return wrapUiData(buildUiChat(synced.state, synced.metadata, isRunning(id)));
      });

      app.post('/api/chats/:id/directory', async (request) => {
        const id = requireParam(request.params, 'id');
        let session = await ensureSession(id);
        await recordStore.ensureHydrated(id);
        if (isRunning(id)) throw conflict('Cannot change directory while a turn is running', 'chat_busy');
        const body = optionalRecord(request.body);
        if (body.directory !== null && typeof body.directory !== 'string') {
          throw badRequest('directory must be a string or null');
        }
        const existing = ensureMetadataForState(session.state);
        assertExpectedRevision(existing, body.expectedRevision);
        const rawDir =
          typeof body.directory === 'string' && body.directory.trim().length > 0
            ? body.directory.trim()
            : null;
        const fromDirectory = existing.unbound
          ? null
          : (existing.workspaceCwd ?? session.state.cwd ?? null);
        let nextCwd: string;
        let nextUnbound: boolean;
        let nextWorkspaceCwd: string | null;
        if (rawDir === null) {
          nextUnbound = true;
          nextWorkspaceCwd = null;
          const unboundDir = path.join(dataDir, 'l4', 'unbound', id);
          fs.mkdirSync(unboundDir, { recursive: true, mode: 0o700 });
          try {
            fs.chmodSync(unboundDir, 0o700);
          } catch {
            // Best-effort mode enforcement.
          }
          nextCwd = unboundDir;
        } else {
          const resolved = path.resolve(rawDir);
          let stat: fs.Stats;
          try {
            stat = fs.statSync(resolved);
          } catch {
            throw notFound(`Directory does not exist: ${resolved}`, 'directory_not_found');
          }
          if (!stat.isDirectory()) throw badRequest('directory must be a directory', 'not_a_directory');
          const realDir = fs.realpathSync(resolved);
          if (request.accessContext?.authMode === 'local_loopback') {
            try {
              allowedRoots.registerRoot(realDir);
            } catch {
              // Ignore registration errors.
            }
          } else if (!allowedRoots.isAllowedRoot(realDir)) {
            throw forbidden(
              'Remote callers may only switch to registered workspace roots',
              'local_owner_required'
            );
          }
          nextUnbound = false;
          nextWorkspaceCwd = realDir;
          nextCwd = realDir;
        }
        session = await replaceSessionWithState(session, { cwd: nextCwd });
        const now = new Date().toISOString();
        metadataStore.upsert(id, {
          unbound: nextUnbound,
          workspaceCwd: nextWorkspaceCwd,
          revision: existing.revision + 1,
          updatedAt: now
        });
        appendUiRecord(id, 'directory.changed', {
          fromDirectory,
          toDirectory: nextWorkspaceCwd
        });
        const synced = await syncChatSnapshot(id, session.state);
        publishUi('chats.changed', { chatId: id });
        return wrapUiData(buildUiChat(synced.state, synced.metadata, false));
      });

      app.post('/api/chats/topics/rename', async (request) => {
        const body = asRecord(request.body);
        if (body.scope !== 'topic' && body.scope !== 'subtopic') {
          throw badRequest('scope must be topic or subtopic');
        }
        if (body.toValue !== null && typeof body.toValue !== 'string') {
          throw badRequest('toValue must be a string or null');
        }
        if (body.fromValue !== undefined && body.fromValue !== null && typeof body.fromValue !== 'string') {
          throw badRequest('fromValue must be a string or null');
        }
        if (
          body.chatIds !== undefined &&
          (!Array.isArray(body.chatIds) || body.chatIds.some((id) => typeof id !== 'string'))
        ) {
          throw badRequest('chatIds must be an array of strings');
        }
        if (
          body.projectDirectory !== undefined &&
          body.projectDirectory !== null &&
          typeof body.projectDirectory !== 'string'
        ) {
          throw badRequest('projectDirectory must be a string or null');
        }
        const scope = body.scope;
        const toValue =
          typeof body.toValue === 'string' && body.toValue.trim().length > 0
            ? body.toValue.trim()
            : null;
        const chatIds = Array.isArray(body.chatIds)
          ? new Set((body.chatIds as string[]).map((entry) => entry.trim()).filter(Boolean))
          : null;
        const includeArchived = body.includeArchived === true;
        const hasFrom = Object.hasOwn(body, 'fromValue');
        const fromValue =
          typeof body.fromValue === 'string' && body.fromValue.trim().length > 0
            ? body.fromValue.trim()
            : null;
        const projectDirectory =
          typeof body.projectDirectory === 'string' && body.projectDirectory.trim().length > 0
            ? path.resolve(body.projectDirectory.trim())
            : body.projectDirectory === null
              ? null
              : undefined;
        let updatedCount = 0;
        const now = new Date().toISOString();
        for (const entry of metadataStore.list()) {
          if (chatIds !== null && !chatIds.has(entry.sessionId)) continue;
          if (!includeArchived && entry.archived) continue;
          if (projectDirectory !== undefined) {
            if (projectDirectory === null) {
              if (!entry.unbound) continue;
            } else {
              if (entry.unbound || !entry.workspaceCwd) continue;
              let cwdNorm = path.resolve(entry.workspaceCwd);
              try {
                cwdNorm = fs.realpathSync(cwdNorm);
              } catch {
                // Keep resolved path.
              }
              if (cwdNorm !== projectDirectory) continue;
            }
          }
          const currentValue = entry[scope] ?? null;
          if (hasFrom && currentValue !== fromValue) continue;
          if (currentValue === toValue) continue;
          metadataStore.upsert(entry.sessionId, {
            [scope]: toValue,
            revision: entry.revision + 1,
            updatedAt: now
          } as Partial<ChatMetadata>);
          updatedCount += 1;
          publishUi('chats.changed', { chatId: entry.sessionId });
        }
        await flushSessionMeta();
        return wrapUiData({ updatedCount });
      });

      app.get('/api/chats/:id/inputs', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        const query = optionalRecord(request.query, 'Query parameters');
        const afterOrder = parseNonNegativeQueryNumber(query.afterOrder, 'afterOrder', 0);
        const limit = Math.min(1000, Math.max(1, parseNonNegativeQueryNumber(query.limit, 'limit', 200)));
        const rows = recordStore.listInputs(id, afterOrder, limit);
        return wrapUiData(rows);
      });

      app.post('/api/chats/:id/inputs', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = await ensureUiRecords(session);
        const body = asRecord(request.body);
        if (body.inputId !== undefined && (typeof body.inputId !== 'string' || body.inputId.trim().length === 0)) {
          throw badRequest('inputId must be a non-empty string');
        }
        const inputId =
          typeof body.inputId === 'string' && body.inputId.trim().length > 0
            ? body.inputId.trim()
            : randomUUID();
        const existingInput = recordStore.getInput(id, inputId);
        if (existingInput) return wrapUiData(existingInput);
        if (body.kind !== undefined && body.kind !== 'message' && body.kind !== 'compact') {
          throw badRequest('kind must be message or compact');
        }
        if (body.text !== undefined && typeof body.text !== 'string') {
          throw badRequest('text must be a string');
        }
        const rawText = typeof body.text === 'string' ? body.text : '';
        const requestedKind: UiInputKind = body.kind === 'compact' ? 'compact' : 'message';
        const isCompact = requestedKind === 'compact' || rawText.trim() === '/compact';
        if (
          !isCompact &&
          rawText.trim().length === 0 &&
          (!Array.isArray(body.attachmentIds) || body.attachmentIds.length === 0) &&
          (!Array.isArray(body.projectRefs) || body.projectRefs.length === 0)
        ) {
          throw badRequest('text must be a non-empty string');
        }
        const refResult = resolveProjectRefsForInput(session, metadata, body.projectRefs);
        const stagedAttachments = await resolveStagedAttachmentsForInput(session, body.attachmentIds);
        const combinedAttachments = [...refResult.attachments, ...stagedAttachments];
        const preparedText = [rawText, ...refResult.promptLines]
          .filter((line) => line.trim().length > 0)
          .join('\n');
        const inputKind: UiInputKind = isCompact ? 'compact' : 'message';
        const inputText = isCompact && rawText.trim().length === 0 ? '/compact' : rawText;
        const record = recordStore.createInput(id, {
          inputId,
          kind: inputKind,
          text: inputText,
          status: 'queued'
        });
        appendUiRecord(id, 'input.submitted', {
          inputId,
          kind: inputKind,
          text: inputText,
          queueOrder: record.queueOrder
        });
        if (!isRunning(id) && !metadata.queuePaused) {
          await startUiInputRecord(session, record, {
            text: isCompact ? inputText : preparedText,
            ...(combinedAttachments.length > 0 ? { attachments: combinedAttachments } : {})
          });
        } else {
          uiManagedQueuedInputs.add(inputId);
        }
        const latest = recordStore.getInput(id, inputId) ?? record;
        return wrapUiData(latest);
      });

      app.patch('/api/chats/:id/inputs/:inputId', async (request) => {
        const id = requireParam(request.params, 'id');
        const inputId = requireParam(request.params, 'inputId');
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        const body = optionalRecord(request.body);
        if (typeof body.text !== 'string' || body.text.trim().length === 0) {
          throw badRequest('text must be a non-empty string');
        }
        const existing = recordStore.getInput(id, inputId);
        if (!existing) throw notFound(`Input not found: ${inputId}`, 'input_not_found');
        if (existing.status !== 'queued') {
          throw conflict('Only queued inputs can be edited', 'input_not_queued');
        }
        if (body.expectedRevision !== undefined) assertExpectedRevision(
          { ...ensureMetadataForState((await ensureSession(id)).state), revision: existing.revision },
          body.expectedRevision,
          'input'
        );
        const updated = recordStore.updateInput(id, inputId, { text: body.text });
        return wrapUiData(updated ?? existing);
      });

      app.post('/api/chats/:id/inputs/:inputId/withdraw', async (request) => {
        const id = requireParam(request.params, 'id');
        const inputId = requireParam(request.params, 'inputId');
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        const existing = recordStore.getInput(id, inputId);
        if (!existing) throw notFound(`Input not found: ${inputId}`, 'input_not_found');
        if (existing.status !== 'queued') {
          throw conflict('Only queued inputs can be withdrawn', 'input_not_queued');
        }
        uiManagedQueuedInputs.delete(inputId);
        const updated = recordStore.updateInput(id, inputId, { status: 'withdrawn' });
        return wrapUiData(updated ?? existing);
      });

      app.post('/api/chats/:id/inputs/:inputId/interrupt-and-send', async (request) => {
        const id = requireParam(request.params, 'id');
        const inputId = requireParam(request.params, 'inputId');
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        const existing = recordStore.getInput(id, inputId);
        if (!existing) throw notFound(`Input not found: ${inputId}`, 'input_not_found');
        if (existing.status !== 'queued') {
          throw conflict('Only queued inputs can be sent immediately', 'input_not_queued');
        }
        uiManagedQueuedInputs.delete(inputId);
        if (isRunning(id)) {
          const metadata = ensureMetadataForState(session.state);
          if (!metadata.queuePaused) {
            metadataStore.upsert(id, { queuePaused: true });
          }
          await session.interrupt();
          await waitForRuntimeIdle(id, 5000);
          await new Promise((resolve) => setTimeout(resolve, 10));
          const latestMeta = metadataStore.get(id);
          if (latestMeta?.queuePaused) {
            metadataStore.upsert(id, { queuePaused: false });
          }
          await flushSessionMeta();
        }
        await startUiInputRecord(session, existing);
        const latest = recordStore.getInput(id, inputId) ?? existing;
        return wrapUiData(latest);
      });

      app.post('/api/chats/:id/stop', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        await session.interrupt();
        const metadata = ensureMetadataForState(session.state);
        const queued = recordStore
          .listInputs(id, 0, 1000)
          .filter((input) => input.status === 'queued');
        const queuePaused = queued.length > 0 ? true : metadata.queuePaused;
        const now = new Date().toISOString();
        const next = metadataStore.upsert(id, {
          queuePaused,
          revision: metadata.revision + 1,
          updatedAt: now
        });
        await flushSessionMeta();
        if (queuePaused) appendUiRecord(id, 'queue.paused', { queuedCount: queued.length });
        publishUi('chats.changed', { chatId: id });
        return wrapUiData({ stopped: true, queuePaused: next.queuePaused });
      });

      app.post('/api/chats/:id/resume', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        const metadata = ensureMetadataForState(session.state);
        const now = new Date().toISOString();
        const next = metadataStore.upsert(id, {
          queuePaused: false,
          revision: metadata.revision + 1,
          updatedAt: now
        });
        await flushSessionMeta();
        appendUiRecord(id, 'queue.resumed', {});
        publishUi('chats.changed', { chatId: id });
        if (!isRunning(id)) {
          const queued = recordStore.listInputs(id, 0, 1000).filter((input) => input.status === 'queued');
          const nextInput =
            queued.find((input) => uiManagedQueuedInputs.has(input.inputId)) ?? queued[0];
          if (nextInput) {
            uiManagedQueuedInputs.delete(nextInput.inputId);
            await startUiInputRecord(session, nextInput);
          }
        }
        return wrapUiData({ resumed: true, queuePaused: next.queuePaused });
      });

      app.post('/api/chats/:id/shell-commands', async (request) => {
        const id = requireParam(request.params, 'id');
        if (request.accessContext?.authMode !== 'local_loopback') {
          throw forbidden('Shell execution requires local loopback access', 'local_owner_required');
        }
        if (request.headers['x-sidera-cli-token'] !== undefined) {
          throw forbidden(
            'Agent CLI requests are not allowed to execute shell commands',
            'local_owner_required'
          );
        }
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        const body = optionalRecord(request.body);
        const rawCommand = body.command ?? body.cmd;
        if (typeof rawCommand !== 'string' || rawCommand.trim().length === 0) {
          throw badRequest('command must be a non-empty string');
        }
        if (rawCommand.includes('\0')) throw badRequest('command must not contain NUL bytes');
        let timeoutMs = 15_000;
        if (body.timeoutMs !== undefined) {
          if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) {
            throw badRequest('timeoutMs must be a positive number');
          }
          timeoutMs = Math.min(Math.max(Math.round(body.timeoutMs), 50), 30_000);
        }
        const metadata = ensureMetadataForState(session.state);
        const workspaceCwd = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd);
        if (!workspaceCwd) {
          throw conflict('Chat has no bound workspace directory for shell commands', 'chat_directory_missing');
        }
        try {
          if (!fs.statSync(workspaceCwd).isDirectory()) throw new Error('not dir');
        } catch {
          throw conflict('Chat workspace directory no longer exists', 'chat_directory_missing');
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
        metadataStore.upsert(id, { updatedAt: completedAt });
        await flushSessionMeta();
        appendUiRecord(id, 'chat.shell_command', { ...record }, { createdAt: completedAt });
        publishUi('chats.changed', { chatId: id });
        return wrapUiData(record);
      });

      app.get('/api/chats/:id/records', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        await ensureUiRecords(session);
        const query = optionalRecord(request.query, 'Query parameters');
        const after = parseNonNegativeQueryNumber(query.after, 'after', 0);
        const limit = Math.min(1000, Math.max(1, parseNonNegativeQueryNumber(query.limit, 'limit', 200)));
        const page = recordStore.listRecords(id, after, limit);
        return wrapUiData(page);
      });

      app.get('/api/chats/:id/executions/:execId/turn-snapshot', async (request) => {
        const id = requireParam(request.params, 'id');
        const execId = requireParam(request.params, 'execId');
        await ensureSession(id);
        const safeExec = execId.replace(/[^A-Za-z0-9._-]/g, '');
        const filePath = path.join(dataDir, 'l4', 'turn-snapshots', id, `${safeExec}.json`);
        let files: unknown[] = [];
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
          if (Array.isArray(parsed.files)) files = parsed.files;
          else if (
            parsed.turnChangesSummary &&
            typeof parsed.turnChangesSummary === 'object' &&
            Array.isArray((parsed.turnChangesSummary as Record<string, unknown>).files)
          ) {
            files = (parsed.turnChangesSummary as Record<string, unknown>).files as unknown[];
          }
        } catch {
          files = [];
        }
        return wrapUiData({ executionId: execId, files });
      });

      app.get('/api/chats/:id/workspace', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const directory = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd ?? null);
        let git: GitWorkspaceSummary | null = null;
        if (directory) {
          try {
            git = await getGitWorkspaceSummary(directory);
          } catch {
            git = null;
          }
        }
        return wrapUiData({ chatId: id, workspaceDirectory: directory, git });
      });

      app.get('/api/chats/:id/workspace/tree', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const directory = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd ?? null);
        if (!directory) throw badRequest('Chat has no bound workspace directory', 'workspace_unavailable');
        let realRoot: string;
        try {
          realRoot = fs.realpathSync(directory);
        } catch {
          throw notFound('Workspace directory does not exist', 'directory_not_found');
        }
        const query = optionalRecord(request.query, 'Query parameters');
        const rawPath = typeof query.path === 'string' ? query.path : '';
        const resolved = resolveWorkspaceRelativePath(realRoot, rawPath, {
          allowEmpty: true,
          allowRoot: true
        });
        const entries = listWorkspaceTreeEntries(realRoot, resolved.relative);
        return wrapUiData({ entries });
      });

      app.get('/api/chats/:id/workspace/file-preview', async (request, reply) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const directory = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd ?? null);
        if (!directory) throw badRequest('Chat has no bound workspace directory', 'workspace_unavailable');
        let realRoot: string;
        try {
          realRoot = fs.realpathSync(directory);
        } catch {
          throw notFound('Workspace directory does not exist', 'directory_not_found');
        }
        const query = optionalRecord(request.query, 'Query parameters');
        if (typeof query.path !== 'string' || query.path.trim().length === 0) {
          throw badRequest('path query parameter is required');
        }
        const resolved = resolveWorkspaceRelativePath(realRoot, query.path);
        const stat = fs.statSync(resolved.absolute);
        if (!stat.isFile()) throw badRequest('path must point to a file', 'not_a_file');
        const imageMime = imageMimeTypeForPath(resolved.absolute);
        if (imageMime && !isUiClientRequest(request)) {
          reply.type(imageMime);
          return reply.send(fs.readFileSync(resolved.absolute));
        }
        const maxBytes = 512 * 1024;
        const truncated = stat.size > maxBytes;
        const buffer = fs.readFileSync(resolved.absolute).subarray(0, maxBytes);
        return wrapUiData({
          path: resolved.relative,
          content: buffer.toString('utf8'),
          sizeBytes: stat.size,
          truncated
        });
      });

      app.post('/api/chats/:id/workspace/open-local', async (request) => {
        const id = requireParam(request.params, 'id');
        if (request.accessContext?.authMode !== 'local_loopback') {
          throw forbidden(
            'Opening a local application requires local loopback access',
            'local_owner_required'
          );
        }
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const directory = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd ?? null);
        if (!directory) throw badRequest('Chat has no bound workspace directory', 'workspace_unavailable');
        const body = optionalRecord(request.body);
        const appId =
          typeof body.appId === 'string'
            ? body.appId.trim()
            : typeof body.app === 'string'
              ? body.app.trim()
              : '';
        if (appId.length === 0) throw badRequest('appId must be a non-empty string');
        let relativePath: string | undefined;
        if (body.relativePath !== undefined && body.relativePath !== null) {
          if (typeof body.relativePath !== 'string') throw badRequest('relativePath must be a string');
          const realRoot = fs.realpathSync(directory);
          const resolved = resolveWorkspaceRelativePath(realRoot, body.relativePath);
          relativePath = resolved.relative;
        }
        let line: number | undefined;
        if (body.line !== undefined && body.line !== null) {
          if (typeof body.line !== 'number' || !Number.isInteger(body.line) || body.line < 1) {
            throw badRequest('line must be a positive integer');
          }
          line = body.line;
        }
        if (!options.openLocalAppPort) {
          throw conflict('Local application launcher is unavailable', 'local_app_unavailable');
        }
        await options.openLocalAppPort.open({
          appId,
          directory: fs.realpathSync(directory),
          ...(relativePath !== undefined ? { relativePath } : {}),
          ...(line !== undefined ? { line } : {})
        });
        return wrapUiData({ opened: true });
      });

      app.post('/api/chats/:id/attachments', async (request) => {
        const id = requireParam(request.params, 'id');
        await ensureSession(id);
        const body = request.body;
        let buffer: Buffer;
        if (Buffer.isBuffer(body)) buffer = body;
        else if (typeof body === 'string') buffer = Buffer.from(body);
        else throw badRequest('Binary attachment body is required', 'binary_body_required');
        if (buffer.length === 0) throw badRequest('Attachment body is empty');
        if (buffer.length > 8 * 1024 * 1024) {
          throw badRequest('Image attachment exceeds 8 MiB', 'attachment_image_too_large');
        }
        const headerName = request.headers['x-filename'];
        const rawName = Array.isArray(headerName) ? headerName[0] : headerName;
        const query = optionalRecord(request.query, 'Query parameters');
        const filename =
          decodeHeaderFilename(rawName) ??
          (typeof query.filename === 'string' ? decodeHeaderFilename(query.filename) : null) ??
          'attachment.png';
        const rawContentType = request.headers['content-type'];
        const contentTypeHeader = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
        let contentType =
          typeof contentTypeHeader === 'string' && contentTypeHeader.split(';')[0]?.trim()
            ? contentTypeHeader.split(';')[0]!.trim().toLowerCase()
            : 'image/png';
        if (contentType === 'application/octet-stream') {
          contentType = imageMimeTypeForPath(filename) ?? 'image/png';
        }
        const ext =
          contentType === 'image/jpeg'
            ? 'jpg'
            : contentType === 'image/webp'
              ? 'webp'
              : contentType === 'image/gif'
                ? 'gif'
                : contentType === 'image/png'
                  ? 'png'
                  : (path.extname(filename).replace(/^\./, '') || 'png');
        const attachmentId = `att_${randomUUID()}`;
        const dir = path.join(dataDir, 'chat-uploads', id, 'attachments');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, `${attachmentId}.${ext}`), buffer, { mode: 0o600 });
        return wrapUiData({
          attachmentId,
          filename,
          sizeBytes: buffer.length,
          contentType
        });
      });

      app.post(
        '/api/chats/:id/workspace-uploads',
        { bodyLimit: 512 * 1024 * 1024 },
        async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const query = optionalRecord(request.query, 'Query parameters');
        const headerName = request.headers['x-filename'];
        const rawName = Array.isArray(headerName) ? headerName[0] : headerName;
        const filename =
          decodeHeaderFilename(rawName) ??
          (typeof query.filename === 'string' ? decodeHeaderFilename(query.filename) : null) ??
          'upload.bin';
        const overwrite = query.overwrite === '1' || query.overwrite === 'true' || query.overwrite === true;
        const date = new Date().toISOString().slice(0, 10);
        const body = request.body;
        let savedPath: string;
        let relativePath: string | null;
        let inWorkspace: boolean;
        if (!metadata.unbound) {
          const directory = metadata.workspaceCwd ?? session.state.cwd;
          let realRoot: string;
          try {
            realRoot = fs.realpathSync(directory);
          } catch {
            throw notFound('Workspace directory does not exist', 'directory_not_found');
          }
          let targetDir: string;
          const targetSubdirRaw = query.targetSubdir;
          if (typeof targetSubdirRaw === 'string' && targetSubdirRaw.trim().length > 0) {
            const rawSub = targetSubdirRaw.trim();
            if (rawSub.includes('\0') || path.isAbsolute(rawSub)) {
              throw badRequest('targetSubdir must be a safe relative path', 'invalid_path');
            }
            const normalized = rawSub.replace(/\\/g, '/').replace(/^\.\/+/, '');
            if (normalized.split('/').some((segment) => segment === '..')) {
              throw badRequest('targetSubdir escapes workspace', 'invalid_path');
            }
            targetDir = path.resolve(realRoot, normalized);
            if (targetDir !== realRoot && !targetDir.startsWith(`${realRoot}${path.sep}`)) {
              throw badRequest('targetSubdir escapes workspace', 'invalid_path');
            }
          } else {
            targetDir = path.join(realRoot, '.sidera-uploads', date);
          }
          fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
          const destination = uniqueUploadDestination(targetDir, filename, overwrite);
          const uploaded = await writeUploadStreamToFile(
            body as Readable | Buffer | string,
            destination,
            512 * 1024 * 1024
          );
          savedPath = destination;
          relativePath = path.relative(realRoot, destination).split(path.sep).join('/');
          inWorkspace = true;
          const finalName = path.basename(destination);
          const mimeType = mimeTypeForPath(destination).split(';')[0]!.trim();
          const kind = mimeType.startsWith('image/')
            ? 'image'
            : mimeType.startsWith('text/') || mimeType === 'application/json'
              ? 'text'
              : 'document';
          return wrapUiData({
            uploadId: `up_${randomUUID()}`,
            chatId: id,
            filename: finalName,
            savedPath,
            relativePath,
            inWorkspace,
            sizeBytes: uploaded.bytes,
            sha256: uploaded.sha256,
            mimeType,
            kind,
            downloadPath: `chats/${id}/workspace-download?path=${encodeURIComponent(relativePath)}`
          });
        }
        const targetDir = path.join(dataDir, 'chat-uploads', id, date);
        fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        const destination = uniqueUploadDestination(targetDir, filename, overwrite);
        const uploaded = await writeUploadStreamToFile(
          body as Readable | Buffer | string,
          destination,
          512 * 1024 * 1024
        );
        savedPath = destination;
        relativePath = null;
        inWorkspace = false;
        const finalName = path.basename(destination);
        const mimeType = mimeTypeForPath(destination).split(';')[0]!.trim();
        const kind = mimeType.startsWith('image/')
          ? 'image'
          : mimeType.startsWith('text/') || mimeType === 'application/json'
            ? 'text'
            : 'document';
        return wrapUiData({
          uploadId: `up_${randomUUID()}`,
          chatId: id,
          filename: finalName,
          savedPath,
          relativePath,
          inWorkspace,
          sizeBytes: uploaded.bytes,
          sha256: uploaded.sha256,
          mimeType,
          kind
        });
        }
      );

      app.get('/api/chats/:id/workspace-download', async (request, reply) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const metadata = ensureMetadataForState(session.state);
        const directory = metadata.unbound ? null : (metadata.workspaceCwd ?? session.state.cwd ?? null);
        if (!directory) throw badRequest('Chat has no bound workspace directory', 'workspace_unavailable');
        let realRoot: string;
        try {
          realRoot = fs.realpathSync(directory);
        } catch {
          throw notFound('Workspace directory does not exist', 'directory_not_found');
        }
        const query = optionalRecord(request.query, 'Query parameters');
        if (typeof query.path !== 'string' || query.path.trim().length === 0) {
          throw badRequest('path query parameter is required');
        }
        const rawPath = query.path.trim();
        if (rawPath.includes('\0') || path.isAbsolute(rawPath)) {
          throw forbidden('Path escapes workspace', 'path_outside_root');
        }
        const candidate = path.resolve(realRoot, rawPath);
        if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
          throw forbidden('Path escapes workspace', 'path_outside_root');
        }
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(candidate);
        } catch {
          throw notFound('Workspace path not found', 'path_not_found');
        }
        if (lstat.isSymbolicLink()) {
          throw forbidden('Symlinks cannot be downloaded', 'symlink_forbidden');
        }
        const resolved = resolveWorkspaceRelativePath(realRoot, rawPath);
        const stat = fs.statSync(resolved.absolute);
        const inline = query.inline === '1' || query.inline === 'true';
        if (stat.isFile()) {
          const fileName = path.basename(resolved.absolute);
          reply
            .code(200)
            .header('content-type', mimeTypeForPath(resolved.absolute))
            .header('content-length', String(stat.size))
            .header('content-disposition', contentDisposition(fileName, inline));
          return reply.send(fs.createReadStream(resolved.absolute));
        }
        if (stat.isDirectory()) {
          const folderName = path.basename(resolved.absolute);
          reply
            .code(200)
            .header('content-type', 'application/gzip')
            .header('content-disposition', contentDisposition(`${folderName}.tar.gz`, false));
          return reply.send(createTarGzipStream(resolved.absolute, folderName));
        }
        throw badRequest('Unsupported workspace path type', 'invalid_source');
      });

      app.get('/api/chats/:id/events', async (request, reply) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const query = optionalRecord(request.query, 'Query parameters');
        if (Object.hasOwn(query, 'after')) {
          await ensureUiRecords(session);
          let cursor = parseNonNegativeQueryNumber(query.after, 'after', 0);
          const rawLastEventId = request.headers['last-event-id'];
          const lastEventIdRaw = Array.isArray(rawLastEventId)
            ? rawLastEventId[0]
            : rawLastEventId;
          if (typeof lastEventIdRaw === 'string' && /^\d+$/.test(lastEventIdRaw.trim())) {
            cursor = Math.max(cursor, Number(lastEventIdRaw.trim()));
          }
          const stream = openSseStream(reply);
          activeStreams.add(stream);
          const pending: UiChatRecord[] = [];
          let replaying = true;
          const unsubscribe = recordStore.subscribeRecords(id, (record) => {
            if (stream.closed) return;
            if (replaying) {
              pending.push(record);
              return;
            }
            if (record.sequence <= cursor) return;
            cursor = record.sequence;
            stream.send(record, { id: record.sequence });
          });
          const cleanup = (): void => {
            unsubscribe();
            activeStreams.delete(stream);
          };
          let pageCursor = cursor;
          for (;;) {
            const page = recordStore.listRecords(id, pageCursor, 1000);
            for (const record of page.records) {
              if (record.sequence > cursor && !stream.closed) {
                cursor = record.sequence;
                stream.send(record, { id: record.sequence });
              }
              if (record.sequence > pageCursor) pageCursor = record.sequence;
            }
            if (!page.hasMore || stream.closed || page.records.length === 0) break;
          }
          replaying = false;
          for (const record of pending) {
            if (record.sequence > cursor && !stream.closed) {
              cursor = record.sequence;
              stream.send(record, { id: record.sequence });
            }
          }
          if (stream.closed) {
            cleanup();
            return;
          }
          reply.raw.once('close', cleanup);
          if (stream.closed) cleanup();
          return;
        }
        const hub = ensureHub(id);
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
