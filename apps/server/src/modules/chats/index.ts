import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  AgentAttachment,
  AgentSession,
  AgentSessionEvent,
  AgentWorkspace,
  RuntimePromptImage,
  SessionState,
  TurnExecutionResult
} from '@sidera/agent';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import type { AskUserAnswers, AskUserBroker } from '../../shared/ask-user-broker.js';
import {
  asRecord,
  badRequest,
  forbidden,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import { openSseStream, type SseStream } from '../../shared/sse.js';

export interface ChatsModuleOptions {
  readonly workspace: AgentWorkspace;
  readonly dataDir: string;
  readonly defaultWorkspaceCwd: string;
  readonly allowedRoots: AllowedWorkspaceRootsPort;
  readonly askUserBroker: AskUserBroker;
}

export interface ChatsModule {
  readonly name: 'chats';
  register(app: FastifyInstance): void;
  dispose(): void;
}

export interface ChatSummary {
  readonly id: string;
  readonly sessionId: string;
  readonly title: string;
  readonly pinned: boolean;
  readonly archived: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly runtimeId: string;
  readonly cwd: string;
  readonly profileId?: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly turnCount: number;
  readonly running: boolean;
  readonly status: 'idle' | 'running';
}

interface RuntimeSwitchNotice {
  readonly fromRuntimeId: string;
  readonly toRuntimeId: string;
  readonly handoffStrategy: 'native_inject_or_delta' | 'budgeted_envelope';
  readonly message: string;
  readonly at: string;
}

interface ChatIndexEntry {
  title: string;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  lastRuntimeSwitchNotice?: RuntimeSwitchNotice;
}

interface ChatIndexFile {
  version: 1;
  chats: Record<string, ChatIndexEntry>;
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

function normalizeIndexEntry(raw: unknown, fallbackTime: string): ChatIndexEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const noticeRaw = record.lastRuntimeSwitchNotice;
  let notice: RuntimeSwitchNotice | undefined;
  if (typeof noticeRaw === 'object' && noticeRaw !== null && !Array.isArray(noticeRaw)) {
    const noticeRecord = noticeRaw as Record<string, unknown>;
    if (
      typeof noticeRecord.fromRuntimeId === 'string' &&
      typeof noticeRecord.toRuntimeId === 'string' &&
      (noticeRecord.handoffStrategy === 'native_inject_or_delta' ||
        noticeRecord.handoffStrategy === 'budgeted_envelope') &&
      typeof noticeRecord.message === 'string' &&
      typeof noticeRecord.at === 'string'
    ) {
      notice = {
        fromRuntimeId: noticeRecord.fromRuntimeId,
        toRuntimeId: noticeRecord.toRuntimeId,
        handoffStrategy: noticeRecord.handoffStrategy,
        message: noticeRecord.message,
        at: noticeRecord.at
      };
    }
  }
  return {
    title: typeof record.title === 'string' ? record.title : '',
    pinned: record.pinned === true,
    archived: record.archived === true,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : fallbackTime,
    ...(notice ? { lastRuntimeSwitchNotice: notice } : {})
  };
}

export function createChatsModule(options: ChatsModuleOptions): ChatsModule {
  const { workspace, defaultWorkspaceCwd, allowedRoots, askUserBroker } = options;
  const indexPath = path.join(path.resolve(options.dataDir), 'l4', 'chat-index.json');

  const loadedIndex = readJsonFile<Partial<ChatIndexFile> | null>(indexPath, null);
  const index: Record<string, ChatIndexEntry> = {};
  if (loadedIndex?.chats && typeof loadedIndex.chats === 'object') {
    for (const [sessionId, rawEntry] of Object.entries(loadedIndex.chats)) {
      const normalized = normalizeIndexEntry(rawEntry, new Date().toISOString());
      if (normalized) index[sessionId] = normalized;
    }
  }

  const saveIndex = (): void => {
    writeJsonAtomic0600(indexPath, { version: 1, chats: index });
  };

  const sessions = new Map<string, AgentSession>();
  const unsubscribers = new Map<string, () => void>();
  const hubs = new Map<string, ChatEventHub>();
  const runningSessions = new Set<string>();
  const activeStreams = new Set<SseStream>();
  let disposed = false;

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

  const ensureIndexEntry = (state: SessionState): ChatIndexEntry => {
    const existing = index[state.sessionId];
    if (existing) return existing;
    const created: ChatIndexEntry = {
      title: '',
      pinned: false,
      archived: false,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt
    };
    index[state.sessionId] = created;
    return created;
  };

  const buildSummary = (
    state: SessionState,
    entry: ChatIndexEntry,
    running: boolean
  ): ChatSummary => ({
    id: state.sessionId,
    sessionId: state.sessionId,
    title: entry.title,
    pinned: entry.pinned,
    archived: entry.archived,
    createdAt: entry.createdAt || state.createdAt,
    updatedAt: entry.updatedAt || state.updatedAt,
    runtimeId: state.runtimeId,
    cwd: state.cwd,
    ...(state.profileId !== undefined ? { profileId: state.profileId } : {}),
    model: state.model ?? null,
    effort: state.effort ?? null,
    turnCount: state.turnCount,
    running,
    status: running ? 'running' : 'idle'
  });

  const attachSession = (session: AgentSession): AgentSession => {
    const existing = sessions.get(session.id);
    if (existing) return existing;
    sessions.set(session.id, session);
    if (session.state.cwd) allowedRoots.registerRoot(session.state.cwd);
    const hub = ensureHub(session.id);
    const unsubscribe = session.events((event: AgentSessionEvent) => {
      hub.append(event as unknown as Record<string, unknown>);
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

  const launchBackgroundSend = (
    session: AgentSession,
    hub: ChatEventHub,
    sendInput: { readonly text: string; readonly attachments?: readonly AgentAttachment[] },
    sendOptions: { readonly inputId: string; readonly images?: readonly RuntimePromptImage[] }
  ): void => {
    const sessionId = session.id;
    runningSessions.add(sessionId);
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
      runningSessions.delete(sessionId);
      try {
        const latest = await workspace.sessionStore.loadSessionState(sessionId);
        if (latest) {
          const entry = ensureIndexEntry(latest);
          entry.updatedAt = latest.updatedAt;
          saveIndex();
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

  return {
    name: 'chats',

    register(app: FastifyInstance): void {
      app.get('/api/chats', async () => {
        const states = await workspace.listSessions();
        let indexChanged = false;
        const chats: ChatSummary[] = [];
        for (const state of states) {
          if (state.sessionId.startsWith('l2-') && !index[state.sessionId]) continue;
          allowedRoots.registerRoot(state.cwd);
          if (!index[state.sessionId]) {
            ensureIndexEntry(state);
            indexChanged = true;
          }
          const entry = index[state.sessionId]!;
          chats.push(buildSummary(state, entry, runningSessions.has(state.sessionId)));
        }
        if (indexChanged) saveIndex();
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
        if (body.cwd !== undefined && typeof body.cwd !== 'string') {
          throw badRequest('cwd must be a string');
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
        const profileId =
          typeof body.profileId === 'string' && body.profileId.trim().length > 0
            ? body.profileId.trim()
            : undefined;
        const profile = profileId ? workspace.profiles.getProfile(profileId) : null;
        if (profileId && !profile) {
          throw notFound(`Profile not found: ${profileId}`, 'profile_not_found');
        }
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
        const cwd = path.resolve(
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
        const session = await workspace.createSession({
          cwd,
          ...(profileId !== undefined ? { profileId } : {}),
          runtimeId,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(typeof body.name === 'string' && body.name.trim().length > 0
            ? { name: body.name.trim() }
            : {})
        });
        attachSession(session);
        const state = session.state;
        const entry = ensureIndexEntry(state);
        if (typeof body.title === 'string') entry.title = body.title.trim();
        entry.createdAt = state.createdAt;
        entry.updatedAt = state.updatedAt;
        saveIndex();
        return {
          chat: buildSummary(state, entry, runningSessions.has(session.id)),
          state,
          id: session.id,
          sessionId: session.id
        };
      });

      app.get('/api/chats/:id', async (request) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const entry = ensureIndexEntry(session.state);
        const ledger = await session.readLedger();
        const pending = askUserBroker.getPending(id);
        return {
          chat: buildSummary(session.state, entry, runningSessions.has(id)),
          state: session.state,
          running: runningSessions.has(id),
          ledger,
          latestEventSeq: ensureHub(id).nextSeq - 1,
          pendingAskUser: pending[0] ?? null,
          pendingAskUsers: pending,
          queuedInputs: session.state.queuedInputs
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
        if (body.profileId !== undefined && typeof body.profileId !== 'string') {
          throw badRequest('profileId must be a string');
        }
        if (typeof body.profileId === 'string' && body.profileId.trim().length > 0) {
          const nextProfileId = body.profileId.trim();
          if (session.state.profileId !== nextProfileId) {
            await session.setProfile(nextProfileId);
          }
        }
        const entry = ensureIndexEntry(session.state);
        if (typeof body.title === 'string') entry.title = body.title.trim();
        if (typeof body.pinned === 'boolean') entry.pinned = body.pinned;
        if (typeof body.archived === 'boolean') entry.archived = body.archived;
        entry.updatedAt = session.state.updatedAt;
        saveIndex();
        return {
          chat: buildSummary(session.state, entry, runningSessions.has(id)),
          state: session.state
        };
      });

      app.delete('/api/chats/:id', async (request) => {
        const id = requireParam(request.params, 'id');
        await ensureSession(id);
        const unsubscribe = unsubscribers.get(id);
        unsubscribe?.();
        unsubscribers.delete(id);
        sessions.delete(id);
        runningSessions.delete(id);
        const hub = hubs.get(id);
        if (hub) hub.closeAll();
        hubs.delete(id);
        await workspace.deleteSession(id);
        delete index[id];
        saveIndex();
        return { deleted: true, sessionId: id };
      });

      app.post('/api/chats/:id/messages', async (request, reply) => {
        const id = requireParam(request.params, 'id');
        const session = await ensureSession(id);
        const body = asRecord(request.body);
        if (typeof body.text !== 'string' || body.text.trim().length === 0) {
          throw badRequest('text must be a non-empty string');
        }
        const deliveryMode =
          body.deliveryMode === undefined ? 'send' : body.deliveryMode;
        if (deliveryMode !== 'send' && deliveryMode !== 'queue' && deliveryMode !== 'steer') {
          throw badRequest('deliveryMode must be send, queue, or steer');
        }
        const attachments = parseAttachments(body.attachments);
        const images = parseImages(body.images);

        if (!runningSessions.has(id) && deliveryMode === 'steer') {
          const outcome = await session.steer(body.text, {
            ...(images !== undefined ? { images } : {})
          });
          return reply.code(200).send({ mode: 'steered', outcome });
        }

        const now = new Date().toISOString();
        const entry = ensureIndexEntry(session.state);
        if (!entry.title || entry.title.trim().length === 0) {
          entry.title = deriveChatTitle(body.text);
        }
        entry.updatedAt = now;
        saveIndex();

        const hub = ensureHub(id);
        if (!runningSessions.has(id)) {
          const inputId = randomUUID();
          launchBackgroundSend(
            session,
            hub,
            { text: body.text, ...(attachments !== undefined ? { attachments } : {}) },
            { inputId, ...(images !== undefined ? { images } : {}) }
          );
          return reply.code(202).send({ mode: 'started', sessionId: id, inputId });
        }
        if (deliveryMode === 'steer') {
          const outcome = await session.steer(body.text, {
            ...(images !== undefined ? { images } : {})
          });
          return reply.code(200).send({ mode: 'steered', outcome });
        }
        const queued = await session.enqueue(
          { text: body.text, ...(attachments !== undefined ? { attachments } : {}) },
          { ...(images !== undefined ? { images } : {}) }
        );
        return reply.code(202).send({ mode: 'queued', queued });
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
        const session = await ensureSession(id);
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
        const runtimeId = body.runtimeId.trim();
        const descriptor = workspace.runtime.getDescriptor(runtimeId);
        if (!descriptor) {
          throw notFound(`Runtime not found: ${runtimeId}`, 'runtime_not_found');
        }
        let model =
          typeof body.model === 'string' && body.model.trim().length > 0
            ? body.model.trim()
            : undefined;
        if (!model && runtimeId === 'antigravity') {
          model = 'gemini-4-neon';
        }
        const effort =
          typeof body.effort === 'string' && body.effort.trim().length > 0
            ? body.effort.trim()
            : undefined;
        const fromRuntimeId = session.state.runtimeId;
        await session.switchRuntime(runtimeId, {
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {})
        });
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
        const entry = ensureIndexEntry(session.state);
        entry.updatedAt = session.state.updatedAt;
        entry.lastRuntimeSwitchNotice = {
          fromRuntimeId,
          toRuntimeId: runtimeId,
          handoffStrategy,
          message: handoffNotice.message,
          at: session.state.updatedAt
        };
        saveIndex();
        return {
          state: session.state,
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
        const entry = ensureIndexEntry(session.state);
        entry.updatedAt = session.state.updatedAt;
        saveIndex();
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
      runningSessions.clear();
      sessions.clear();
    }
  };
}
