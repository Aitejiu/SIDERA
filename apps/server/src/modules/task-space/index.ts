import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AgentProfileRegistry } from '@sidera/agent';
import {
  buildCleanGitEnv,
  type AuthorityPolicy,
  type OrchestrationEvent,
  type OrchestrationHub,
  type OrchestrationRun,
  type PermissionPolicy,
  type RegisterSeatInput,
  type SeatDefinition,
  type UpdateSeatPatch,
  type UpdateTaskPatch
} from '@sidera/orchestration';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import {
  asRecord,
  badRequest,
  conflict,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import { openSseStream, type SseStream } from '../../shared/sse.js';

export interface TaskSpaceModuleOptions {
  readonly hub: OrchestrationHub;
  readonly profiles: AgentProfileRegistry;
  readonly dataDir: string;
  readonly worktreesRoot: string;
  readonly allowedRoots: AllowedWorkspaceRootsPort;
}

export interface TaskSpaceModule {
  readonly name: 'task-space';
  register(app: FastifyInstance): void;
  dispose(): void;
}

interface StoredTaskSpace {
  readonly spaceId: string;
  title: string;
  readonly projectPath: string;
  readonly runId: string;
  archived: boolean;
  readonly createdAt: string;
  updatedAt: string;
}

interface TaskSpaceIndexFile {
  readonly version: 1;
  readonly spaces: Record<string, StoredTaskSpace>;
}

interface SeatCreateInput {
  readonly seatId?: string;
  readonly name?: string;
  readonly roleTitle?: string;
  readonly profileId?: string;
  readonly runtimeId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly maxConcurrent?: number;
  readonly onHold?: boolean;
  readonly permissions?: PermissionPolicy;
  readonly authority?: AuthorityPolicy;
}

const MAX_PATCH_BYTES = 256 * 1024;
const SAFE_GIT_CONFIG_ARGS = [
  '-c',
  'protocol.allow=never',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gc.auto=0'
] as const;

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 5000
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...SAFE_GIT_CONFIG_ARGS, '-C', cwd, ...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: buildCleanGitEnv()
      },
      (error, stdout, stderr) => {
        if (error) {
          const rawCode = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          resolve({
            code: typeof rawCode === 'number' ? rawCode : 1,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : ''
          });
        } else {
          resolve({
            code: 0,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : ''
          });
        }
      }
    );
  });
}

function capText(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false };
  return { text: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

async function buildWorktreePatch(
  cwd: string,
  maxBytes: number
): Promise<{ readonly patch: string; readonly truncated: boolean }> {
  try {
    if (!fs.existsSync(cwd)) return { patch: '', truncated: false };
  } catch {
    return { patch: '', truncated: false };
  }
  const diffResult = await runGit(cwd, ['diff', '--no-ext-diff', 'HEAD']);
  let combined = diffResult.code === 0 ? diffResult.stdout : '';
  let truncated = false;
  const untrackedResult = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (untrackedResult.code === 0 && untrackedResult.stdout.length > 0) {
    const untracked = untrackedResult.stdout.split('\0').filter((entry) => entry.length > 0);
    for (const relativePath of untracked) {
      const fullPath = path.join(cwd, relativePath);
      let buffer: Buffer;
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        if (stat.size > maxBytes) {
          buffer = Buffer.alloc(0);
          truncated = true;
        } else {
          buffer = fs.readFileSync(fullPath);
        }
      } catch {
        continue;
      }
      if (buffer.includes(0)) {
        combined += `diff --git a/${relativePath} b/${relativePath}\nBinary file not shown\n`;
        continue;
      }
      const text = buffer.toString('utf8');
      const lines = text.split(/\r?\n/);
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
      const header = `diff --git a/${relativePath} b/${relativePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relativePath}\n@@ -0,0 +1,${lines.length} @@\n`;
      combined += `${header}${lines.map((line) => `+${line}`).join('\n')}${lines.length > 0 ? '\n' : ''}`;
    }
  }
  const capped = capText(combined, maxBytes);
  return { patch: capped.text, truncated: truncated || capped.truncated };
}

function requireParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badRequest(`${key} is required`);
  }
  return value.trim();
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

function parseSeatCreateInput(raw: Record<string, unknown>, context: string): SeatCreateInput {
  const stringField = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw badRequest(`${context}.${key} must be a string`);
    return value;
  };
  const input: {
    seatId?: string;
    name?: string;
    roleTitle?: string;
    profileId?: string;
    runtimeId?: string;
    model?: string;
    effort?: string;
    maxConcurrent?: number;
    onHold?: boolean;
    permissions?: PermissionPolicy;
    authority?: AuthorityPolicy;
  } = {};
  const seatId = stringField('seatId');
  if (seatId !== undefined) input.seatId = seatId;
  const name = stringField('name');
  if (name !== undefined) input.name = name;
  const roleTitle = stringField('roleTitle');
  if (roleTitle !== undefined) input.roleTitle = roleTitle;
  const profileId = stringField('profileId');
  if (profileId !== undefined) input.profileId = profileId;
  const runtimeId = stringField('runtimeId');
  if (runtimeId !== undefined) input.runtimeId = runtimeId;
  const model = stringField('model');
  if (model !== undefined) input.model = model;
  const effort = stringField('effort');
  if (effort !== undefined) input.effort = effort;
  if (raw.maxConcurrent !== undefined) {
    if (
      typeof raw.maxConcurrent !== 'number' ||
      !Number.isInteger(raw.maxConcurrent) ||
      raw.maxConcurrent < 1
    ) {
      throw badRequest(`${context}.maxConcurrent must be a positive integer`);
    }
    input.maxConcurrent = raw.maxConcurrent;
  }
  if (raw.onHold !== undefined) {
    if (typeof raw.onHold !== 'boolean') throw badRequest(`${context}.onHold must be a boolean`);
    input.onHold = raw.onHold;
  }
  if (raw.permissions !== undefined) {
    if (typeof raw.permissions !== 'object' || raw.permissions === null || Array.isArray(raw.permissions)) {
      throw badRequest(`${context}.permissions must be an object`);
    }
    input.permissions = raw.permissions as PermissionPolicy;
  }
  if (raw.authority !== undefined) {
    if (typeof raw.authority !== 'object' || raw.authority === null || Array.isArray(raw.authority)) {
      throw badRequest(`${context}.authority must be an object`);
    }
    input.authority = raw.authority as AuthorityPolicy;
  }
  return input;
}

export function createTaskSpaceModule(options: TaskSpaceModuleOptions): TaskSpaceModule {
  const { hub, profiles, allowedRoots } = options;
  const dataDir = path.resolve(options.dataDir);
  const worktreesRoot = path.resolve(options.worktreesRoot);
  const indexPath = path.join(dataDir, 'l4', 'task-spaces.json');

  const loaded = readJsonFile<Partial<TaskSpaceIndexFile> | null>(indexPath, null);
  const spaces: Record<string, StoredTaskSpace> = {};
  if (loaded?.spaces && typeof loaded.spaces === 'object') {
    for (const [spaceId, raw] of Object.entries(loaded.spaces)) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const record = raw as unknown as Record<string, unknown>;
      if (
        typeof record.projectPath !== 'string' ||
        typeof record.runId !== 'string' ||
        typeof record.title !== 'string'
      ) {
        continue;
      }
      const now = new Date().toISOString();
      spaces[spaceId] = {
        spaceId,
        title: record.title,
        projectPath: record.projectPath,
        runId: record.runId,
        archived: record.archived === true,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : now,
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : now
      };
    }
  }

  const saveIndex = (): void => {
    writeJsonAtomic0600(indexPath, { version: 1, spaces });
  };

  allowedRoots.registerRoot(worktreesRoot);
  for (const space of Object.values(spaces)) {
    allowedRoots.registerRoot(space.projectPath);
  }

  const runs = new Map<string, OrchestrationRun>();
  const spaceStreams = new Map<string, Set<SseStream>>();
  let disposed = false;

  const trackStream = (spaceId: string, stream: SseStream): (() => void) => {
    let set = spaceStreams.get(spaceId);
    if (!set) {
      set = new Set<SseStream>();
      spaceStreams.set(spaceId, set);
    }
    const currentSet = set;
    currentSet.add(stream);
    return () => {
      currentSet.delete(stream);
      if (currentSet.size === 0) spaceStreams.delete(spaceId);
    };
  };

  const closeSpaceStreams = (spaceId: string): void => {
    const set = spaceStreams.get(spaceId);
    if (!set) return;
    for (const stream of [...set]) stream.close();
    spaceStreams.delete(spaceId);
  };

  const getSpaceOrThrow = (spaceId: string): StoredTaskSpace => {
    const space = spaces[spaceId];
    if (!space) throw notFound(`Task space not found: ${spaceId}`, 'space_not_found');
    return space;
  };

  const ensureRun = async (space: StoredTaskSpace): Promise<OrchestrationRun> => {
    if (disposed) throw conflict('Task space module is disposed', 'disposed');
    const existing = runs.get(space.spaceId);
    if (existing) return existing;
    const run = await hub.openRun(space.runId, {
      defaultCwd: space.projectPath,
      autoStart: true,
      recover: true
    });
    runs.set(space.spaceId, run);
    return run;
  };

  const registerSeatFromInput = async (
    run: OrchestrationRun,
    input: SeatCreateInput
  ): Promise<SeatDefinition> => {
    const profileId =
      typeof input.profileId === 'string' && input.profileId.trim().length > 0
        ? input.profileId.trim()
        : undefined;
    const profile = profileId ? profiles.getProfile(profileId) : null;
    if (profileId && !profile) {
      throw badRequest(`Unknown profile: ${profileId}`, 'profile_not_found');
    }
    const seatId = input.seatId?.trim() || profileId || `seat-${randomUUID()}`;
    const runtimeId = input.runtimeId?.trim() || profile?.preferredRuntimeId || 'claude';
    let model = input.model?.trim() || undefined;
    if (!model) {
      if (runtimeId === 'antigravity') model = 'gemini-4-neon';
      else if (profile?.preferredModel) model = profile.preferredModel;
    }
    let permissions: PermissionPolicy | undefined = input.permissions ?? profile?.permissions;
    if (profileId === 'reviewer' || profile?.permissions?.mode === 'read-only') {
      permissions = { ...(permissions ?? {}), mode: 'read-only' };
    }
    const roleTitle = input.roleTitle?.trim() || profile?.name;
    const name = input.name?.trim() || profile?.name || seatId;
    const authority: AuthorityPolicy | undefined =
      input.authority ?? (profileId === 'reviewer' ? { canReviewTasks: true } : undefined);
    const seatInput: RegisterSeatInput = {
      seatId,
      name,
      ...(roleTitle !== undefined ? { roleTitle } : {}),
      runtimeId,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(input.effort !== undefined && input.effort.trim().length > 0
        ? { effort: input.effort.trim() }
        : {}),
      ...(input.maxConcurrent !== undefined ? { maxConcurrent: input.maxConcurrent } : {}),
      ...(input.onHold !== undefined ? { onHold: input.onHold } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
      ...(authority !== undefined ? { authority } : {})
    };
    return run.seats.registerSeat(seatInput);
  };

  const buildSnapshot = async (space: StoredTaskSpace, run: OrchestrationRun) => {
    const runState = await run.getState();
    const [rawSeats, rawTasks, convergence, dispatches, worktreeLeases, gates, blackboard] =
      await Promise.all([
        run.seats.listSeats(),
        run.tasks.listTasks(),
        run.tasks.evaluateConvergence(),
        run.tasks.listDispatches(),
        run.worktrees.listWorkspaceLeases(),
        run.gates.listGates(),
        run.tasks.listBlackboard()
      ]);
    const seats = rawSeats.map((seat) => {
      const profile = seat.profileId ? profiles.getProfile(seat.profileId) : null;
      return {
        ...seat,
        ...(profile?.avatar !== undefined ? { avatar: profile.avatar } : {}),
        ...(profile
          ? {
              profile: {
                id: profile.id,
                name: profile.name,
                avatar: profile.avatar ?? null,
                permissions: profile.permissions ?? null
              }
            }
          : {})
      };
    });
    const tasks = rawTasks.map((task) => {
      const latestDispatch = task.latestDispatchId
        ? (runState.dispatches[task.latestDispatchId] ?? null)
        : null;
      const lease = latestDispatch?.worktreeLeaseId
        ? (runState.workspaceLeases[latestDispatch.worktreeLeaseId] ?? null)
        : null;
      return {
        ...task,
        latestDispatch,
        ...(lease ? { worktreeLease: lease, worktreeCwd: lease.cwd } : {})
      };
    });
    return {
      space,
      spaceId: space.spaceId,
      runId: run.runId,
      runState,
      isRunning: run.isRunning(),
      seats,
      tasks,
      convergence,
      dispatches,
      worktreeLeases,
      gates,
      blackboard
    };
  };

  return {
    name: 'task-space',

    register(app: FastifyInstance): void {
      app.get('/api/task-spaces', async () => {
        const list: Array<Record<string, unknown>> = [];
        for (const space of Object.values(spaces)) {
          const cached = runs.get(space.spaceId);
          const state = cached ? cached.state : await hub.store.loadRunState(space.runId);
          const tasks = state ? Object.values(state.tasks) : [];
          const gates = state ? Object.values(state.gates) : [];
          const counts = {
            totalTasks: tasks.length,
            inProgress: tasks.filter((task) => task.status === 'in_progress').length,
            inReview: tasks.filter((task) => task.status === 'in_review').length,
            openGates: gates.filter((gate) => gate.status === 'pending').length,
            completed: tasks.filter((task) => task.status === 'completed').length
          };
          list.push({
            ...space,
            ...counts,
            counts,
            running: cached?.isRunning() ?? false
          });
        }
        list.sort(
          (a, b) => Date.parse(String(b.updatedAt)) - Date.parse(String(a.updatedAt))
        );
        return { spaces: list };
      });

      app.post('/api/task-spaces', async (request, reply) => {
        const body = asRecord(request.body);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        if (typeof body.projectPath !== 'string' || body.projectPath.trim().length === 0) {
          throw badRequest('projectPath must be a non-empty string');
        }
        if (body.objective !== undefined && typeof body.objective !== 'string') {
          throw badRequest('objective must be a string');
        }
        const projectPath = path.resolve(body.projectPath.trim());
        let stat: fs.Stats;
        try {
          stat = fs.statSync(projectPath);
        } catch {
          throw badRequest(`projectPath does not exist: ${projectPath}`, 'invalid_project_path');
        }
        if (!stat.isDirectory()) {
          throw badRequest('projectPath must be a directory', 'invalid_project_path');
        }
        const initialSeatsRaw = body.initialSeats;
        if (initialSeatsRaw !== undefined && !Array.isArray(initialSeatsRaw)) {
          throw badRequest('initialSeats must be an array');
        }
        const initialSeats: SeatCreateInput[] = [];
        if (Array.isArray(initialSeatsRaw)) {
          initialSeatsRaw.forEach((entry, index) => {
            initialSeats.push(parseSeatCreateInput(asRecord(entry, `initialSeats[${index}]`), `initialSeats[${index}]`));
          });
        }

        const objective =
          typeof body.objective === 'string' && body.objective.trim().length > 0
            ? body.objective.trim()
            : body.title.trim();
        const run = await hub.createRun({
          objective,
          defaultCwd: projectPath,
          autoStart: true
        });
        try {
          for (const seatInput of initialSeats) {
            await registerSeatFromInput(run, seatInput);
          }
        } catch (err) {
          try {
            await hub.deleteRun(run.runId);
          } catch {
            // Best-effort rollback of the failed task space creation.
          }
          throw err;
        }
        const now = new Date().toISOString();
        const spaceId = `space-${randomUUID()}`;
        const space: StoredTaskSpace = {
          spaceId,
          title: body.title.trim(),
          projectPath,
          runId: run.runId,
          archived: false,
          createdAt: now,
          updatedAt: now
        };
        allowedRoots.registerRoot(projectPath);
        spaces[spaceId] = space;
        saveIndex();
        runs.set(spaceId, run);
        const snapshot = await buildSnapshot(space, run);
        return reply.code(201).send(snapshot);
      });

      app.get('/api/task-spaces/:spaceId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        return buildSnapshot(space, run);
      });

      app.patch('/api/task-spaces/:spaceId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const body = optionalRecord(request.body);
        if (body.title !== undefined) {
          if (typeof body.title !== 'string' || body.title.trim().length === 0) {
            throw badRequest('title must be a non-empty string');
          }
          space.title = body.title.trim();
        }
        if (body.archived !== undefined) {
          if (typeof body.archived !== 'boolean') throw badRequest('archived must be a boolean');
          space.archived = body.archived;
        }
        if (body.start !== undefined && typeof body.start !== 'boolean') {
          throw badRequest('start must be a boolean');
        }
        if (body.stop !== undefined && typeof body.stop !== 'boolean') {
          throw badRequest('stop must be a boolean');
        }
        if (body.action !== undefined && body.action !== 'start' && body.action !== 'stop') {
          throw badRequest('action must be start or stop');
        }
        const wantsStart = body.start === true || body.action === 'start';
        const wantsStop = body.stop === true || body.action === 'stop';
        if (wantsStart && wantsStop) {
          throw badRequest('Cannot start and stop a task space in the same request');
        }
        space.updatedAt = new Date().toISOString();
        saveIndex();
        const run = await ensureRun(space);
        if (wantsStart && !run.isRunning()) {
          await run.start({ defaultCwd: space.projectPath });
        }
        if (wantsStop && run.isRunning()) {
          await run.stop();
        }
        return buildSnapshot(space, run);
      });

      app.delete('/api/task-spaces/:spaceId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        closeSpaceStreams(spaceId);
        runs.delete(spaceId);
        await hub.deleteRun(space.runId);
        delete spaces[spaceId];
        saveIndex();
        return { deleted: true, spaceId };
      });

      app.post('/api/task-spaces/:spaceId/seats', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const input = parseSeatCreateInput(asRecord(request.body), 'seat');
        const seat = await registerSeatFromInput(run, input);
        return { seat, seatId: seat.seatId };
      });

      app.patch('/api/task-spaces/:spaceId/seats/:seatId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const seatId = requireParam(request.params, 'seatId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = optionalRecord(request.body);
        const patch: Record<string, unknown> = {};
        if (body.name !== undefined) {
          if (typeof body.name !== 'string' || body.name.trim().length === 0) {
            throw badRequest('name must be a non-empty string');
          }
          patch.name = body.name.trim();
        }
        if (body.roleTitle !== undefined) {
          if (typeof body.roleTitle !== 'string') throw badRequest('roleTitle must be a string');
          patch.roleTitle = body.roleTitle;
        }
        if (body.runtimeId !== undefined) {
          if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
            throw badRequest('runtimeId must be a non-empty string');
          }
          patch.runtimeId = body.runtimeId.trim();
        }
        if (body.model !== undefined) {
          if (typeof body.model !== 'string') throw badRequest('model must be a string');
          patch.model = body.model.trim();
        }
        if (body.effort !== undefined) {
          if (typeof body.effort !== 'string') throw badRequest('effort must be a string');
          patch.effort = body.effort.trim();
        }
        if (body.maxConcurrent !== undefined) {
          if (
            typeof body.maxConcurrent !== 'number' ||
            !Number.isInteger(body.maxConcurrent) ||
            body.maxConcurrent < 1
          ) {
            throw badRequest('maxConcurrent must be a positive integer');
          }
          patch.maxConcurrent = body.maxConcurrent;
        }
        if (body.permissions !== undefined) {
          if (typeof body.permissions !== 'object' || body.permissions === null || Array.isArray(body.permissions)) {
            throw badRequest('permissions must be an object');
          }
          patch.permissions = body.permissions;
        }
        if (body.authority !== undefined) {
          if (typeof body.authority !== 'object' || body.authority === null || Array.isArray(body.authority)) {
            throw badRequest('authority must be an object');
          }
          patch.authority = body.authority;
        }
        if (body.onHold !== undefined && typeof body.onHold !== 'boolean') {
          throw badRequest('onHold must be a boolean');
        }
        if (Object.keys(patch).length > 0) {
          await run.seats.updateSeat(seatId, patch as UpdateSeatPatch);
        }
        if (typeof body.onHold === 'boolean') {
          await run.seats.setHold(seatId, body.onHold);
        }
        const seat = await run.seats.getSeat(seatId);
        if (!seat) throw notFound(`Seat not found: ${seatId}`);
        return { seat, seatId };
      });

      app.post('/api/task-spaces/:spaceId/tasks', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        if (typeof body.spec !== 'string' || body.spec.trim().length === 0) {
          throw badRequest('spec must be a non-empty string');
        }
        if (body.deps !== undefined) {
          if (!Array.isArray(body.deps) || body.deps.some((dep) => typeof dep !== 'string')) {
            throw badRequest('deps must be an array of task id strings');
          }
        }
        if (body.assigneeSeatId !== undefined && typeof body.assigneeSeatId !== 'string') {
          throw badRequest('assigneeSeatId must be a string');
        }
        if (body.requiresReview !== undefined && typeof body.requiresReview !== 'boolean') {
          throw badRequest('requiresReview must be a boolean');
        }
        const task = await run.tasks.createTask({
          title: body.title.trim(),
          spec: body.spec,
          ...(Array.isArray(body.deps) ? { deps: body.deps as string[] } : {}),
          ...(typeof body.assigneeSeatId === 'string' && body.assigneeSeatId.trim().length > 0
            ? { assigneeSeatId: body.assigneeSeatId.trim() }
            : {}),
          ...(typeof body.requiresReview === 'boolean'
            ? { requiresReview: body.requiresReview }
            : {})
        });
        return { task, taskId: task.taskId };
      });

      app.patch('/api/task-spaces/:spaceId/tasks/:taskId', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        let task;
        if (body.action !== undefined) {
          if (typeof body.action !== 'string') throw badRequest('action must be a string');
          if (body.reviewerSeatId !== undefined && typeof body.reviewerSeatId !== 'string') {
            throw badRequest('reviewerSeatId must be a string');
          }
          if (body.summary !== undefined && typeof body.summary !== 'string') {
            throw badRequest('summary must be a string');
          }
          const reviewInput = {
            ...(typeof body.reviewerSeatId === 'string' && body.reviewerSeatId.trim().length > 0
              ? { reviewerSeatId: body.reviewerSeatId.trim() }
              : {}),
            ...(typeof body.summary === 'string' ? { summary: body.summary } : {})
          };
          switch (body.action) {
            case 'reopen':
              task = await run.tasks.reopenTask(taskId);
              break;
            case 'accept_review':
              task = await run.tasks.acceptTaskReview(taskId, reviewInput);
              break;
            case 'reject_review':
              task = await run.tasks.rejectTaskReview(taskId, reviewInput);
              break;
            case 'cancel':
              task = await run.tasks.updateTask(taskId, { status: 'cancelled' });
              break;
            default:
              throw badRequest('action must be reopen, accept_review, reject_review, or cancel');
          }
        } else {
          const patch: Record<string, unknown> = {};
          if (body.title !== undefined) patch.title = body.title;
          if (body.spec !== undefined) patch.spec = body.spec;
          if (body.deps !== undefined) patch.deps = body.deps;
          if (body.assigneeSeatId !== undefined) patch.assigneeSeatId = body.assigneeSeatId;
          if (body.requiresReview !== undefined) patch.requiresReview = body.requiresReview;
          if (body.status !== undefined) patch.status = body.status;
          if (body.blockedByGateId !== undefined) patch.blockedByGateId = body.blockedByGateId;
          if (body.expectedRevision !== undefined) {
            if (typeof body.expectedRevision !== 'number') {
              throw badRequest('expectedRevision must be a number');
            }
          }
          task = await run.tasks.updateTask(taskId, patch as UpdateTaskPatch, {
            ...(typeof body.expectedRevision === 'number'
              ? { expectedRevision: body.expectedRevision }
              : {})
          });
        }
        return { task, taskId: task.taskId };
      });

      app.post('/api/task-spaces/:spaceId/tasks/:taskId/dispatch', async (request, reply) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.seatId !== 'string' || body.seatId.trim().length === 0) {
          throw badRequest('seatId must be a non-empty string');
        }
        if (
          body.isolation !== undefined &&
          body.isolation !== 'worktree' &&
          body.isolation !== 'shared'
        ) {
          throw badRequest('isolation must be worktree or shared');
        }
        if (body.branchName !== undefined && typeof body.branchName !== 'string') {
          throw badRequest('branchName must be a string');
        }
        const isolation = body.isolation === 'shared' ? 'shared' : 'worktree';
        const existingTask = await run.tasks.getTask(taskId);
        if (!existingTask) throw notFound(`Task not found: ${taskId}`, 'task_not_found');
        const dispatch = await run.assignAndWakeTask({
          taskId,
          seatId: body.seatId.trim(),
          baseDir: space.projectPath,
          isolation,
          ...(typeof body.branchName === 'string' && body.branchName.trim().length > 0
            ? { branchName: body.branchName.trim() }
            : {})
        });
        const task = await run.tasks.getTask(taskId);
        return reply.code(202).send({ dispatch, task });
      });

      app.post('/api/task-spaces/:spaceId/tasks/:taskId/dispatch-review', async (request, reply) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.reviewerSeatId !== 'string' || body.reviewerSeatId.trim().length === 0) {
          throw badRequest('reviewerSeatId must be a non-empty string');
        }
        if (body.instructions !== undefined && typeof body.instructions !== 'string') {
          throw badRequest('instructions must be a string');
        }
        const reviewerSeatId = body.reviewerSeatId.trim();
        const task = await run.tasks.getTask(taskId);
        if (!task) throw notFound(`Task not found: ${taskId}`, 'task_not_found');
        const reviewerSeat = await run.seats.getSeat(reviewerSeatId);
        if (!reviewerSeat) throw notFound(`Reviewer seat not found: ${reviewerSeatId}`, 'seat_not_found');
        const instructions =
          typeof body.instructions === 'string' && body.instructions.trim().length > 0
            ? body.instructions.trim()
            : `Review task "${task.title}" (${taskId}) in its isolated worktree and submit your verdict via orch_task_review.`;

        // Pause the reviewer seat briefly so the request mail and task_review wake
        // are both persisted before the reactive scheduler can start a turn.
        const wasOnHold = reviewerSeat.onHold;
        if (!wasOnHold) {
          await run.seats.setHold(reviewerSeatId, true);
        }
        let mail;
        try {
          const mailResult = await run.bus.sendMail({
            fromSeatId: 'human',
            toSeatId: reviewerSeatId,
            act: 'request',
            subject: `[task:${taskId}] Review request`,
            body: instructions,
            isHumanOrigin: true
          });
          mail = mailResult.message;
          await run.gates.enqueueWake({
            seatId: reviewerSeatId,
            reason: 'task_review',
            sourceId: taskId,
            priority: 1
          });
        } finally {
          if (!wasOnHold) {
            await run.seats.setHold(reviewerSeatId, false);
          }
        }
        if (!run.isRunning() && !wasOnHold) {
          void run
            .wakeSeat(reviewerSeatId, { parentPermissions: { mode: 'read-only' } })
            .catch(() => {});
        }
        return reply.code(202).send({
          dispatched: true,
          taskId,
          reviewerSeatId,
          mail
        });
      });

      app.get('/api/task-spaces/:spaceId/tasks/:taskId/diff', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const taskId = requireParam(request.params, 'taskId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const task = await run.tasks.getTask(taskId);
        if (!task) throw notFound(`Task not found: ${taskId}`, 'task_not_found');
        const latestDispatch = task.latestDispatchId
          ? await run.tasks.getDispatch(task.latestDispatchId)
          : null;
        const leaseId = latestDispatch?.worktreeLeaseId;
        if (!leaseId) {
          throw conflict('Task has no worktree lease to inspect', 'no_worktree_lease');
        }
        const lease = await run.worktrees.getWorkspaceLease(leaseId);
        const diffStat = await run.worktrees.inspectWorkspaceDiff(leaseId);
        const patchResult = lease?.cwd
          ? await buildWorktreePatch(lease.cwd, MAX_PATCH_BYTES)
          : { patch: '', truncated: false };
        return {
          diffStat,
          patch: patchResult.patch,
          patchTruncated: patchResult.truncated,
          leaseId,
          cwd: lease?.cwd ?? null
        };
      });

      app.post('/api/task-spaces/:spaceId/gates', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (typeof body.kind !== 'string' || typeof body.question !== 'string') {
          throw badRequest('kind and question are required strings');
        }
        if (body.options !== undefined) {
          if (!Array.isArray(body.options) || body.options.some((entry) => typeof entry !== 'string')) {
            throw badRequest('options must be an array of strings');
          }
        }
        if (body.requestedBySeatId !== undefined && typeof body.requestedBySeatId !== 'string') {
          throw badRequest('requestedBySeatId must be a string');
        }
        if (body.taskId !== undefined && typeof body.taskId !== 'string') {
          throw badRequest('taskId must be a string');
        }
        const gate = await run.gates.openGate({
          kind: body.kind as never,
          question: body.question,
          ...(Array.isArray(body.options) ? { options: body.options as string[] } : {}),
          ...(typeof body.requestedBySeatId === 'string' && body.requestedBySeatId.trim().length > 0
            ? { requestedBySeatId: body.requestedBySeatId.trim() }
            : {}),
          ...(typeof body.taskId === 'string' && body.taskId.trim().length > 0
            ? { taskId: body.taskId.trim() }
            : {})
        });
        return { gate, gateId: gate.gateId };
      });

      app.post('/api/task-spaces/:spaceId/gates/:gateId/resolve', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const gateId = requireParam(request.params, 'gateId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (body.status !== 'approved' && body.status !== 'rejected') {
          throw badRequest('status must be approved or rejected');
        }
        if (body.resolution !== undefined && typeof body.resolution !== 'string') {
          throw badRequest('resolution must be a string');
        }
        if (body.chosenOption !== undefined && typeof body.chosenOption !== 'string') {
          throw badRequest('chosenOption must be a string');
        }
        if (body.resolvedBy !== undefined && typeof body.resolvedBy !== 'string') {
          throw badRequest('resolvedBy must be a string');
        }
        const resolution =
          typeof body.resolution === 'string' && body.resolution.trim().length > 0
            ? body.resolution.trim()
            : body.status;
        const gate = await run.gates.resolveGate({
          gateId,
          resolution,
          ...(typeof body.chosenOption === 'string' && body.chosenOption.trim().length > 0
            ? { chosenOption: body.chosenOption.trim() }
            : {}),
          resolvedBy:
            typeof body.resolvedBy === 'string' && body.resolvedBy.trim().length > 0
              ? body.resolvedBy.trim()
              : 'human'
        });
        return { gate, gateId: gate.gateId };
      });

      app.put('/api/task-spaces/:spaceId/blackboard/:key', async (request) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const key = requireParam(request.params, 'key');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const body = asRecord(request.body);
        if (!Object.hasOwn(body, 'value')) {
          throw badRequest('value is required');
        }
        if (body.authorSeatId !== undefined && typeof body.authorSeatId !== 'string') {
          throw badRequest('authorSeatId must be a string');
        }
        if (body.expectedRevision !== undefined && typeof body.expectedRevision !== 'number') {
          throw badRequest('expectedRevision must be a number');
        }
        const entry = await run.tasks.putBlackboard({
          key,
          value: body.value,
          authorSeatId:
            typeof body.authorSeatId === 'string' && body.authorSeatId.trim().length > 0
              ? body.authorSeatId.trim()
              : 'human',
          ...(typeof body.expectedRevision === 'number'
            ? { expectedRevision: body.expectedRevision }
            : {})
        });
        return { entry, key };
      });

      app.get('/api/task-spaces/:spaceId/events', async (request, reply) => {
        const spaceId = requireParam(request.params, 'spaceId');
        const space = getSpaceOrThrow(spaceId);
        const run = await ensureRun(space);
        const query = optionalRecord(request.query, 'Query parameters');
        const afterSeq = parseAfterSeq(query.afterSeq);
        const stream = openSseStream(reply);
        const removeStream = trackStream(spaceId, stream);
        let unsubscribe: (() => void) | null = null;
        let cleaned = false;
        const cleanup = (): void => {
          if (cleaned) return;
          cleaned = true;
          try {
            unsubscribe?.();
          } catch {
            // Best-effort unsubscribe.
          }
          removeStream();
        };
        unsubscribe = run.events(
          (event: OrchestrationEvent) => {
            if (!stream.closed) stream.send(event);
          },
          afterSeq !== undefined ? { afterSeq } : undefined
        );
        if (stream.closed) {
          cleanup();
          return;
        }
        reply.raw.once('close', cleanup);
      });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const spaceId of [...spaceStreams.keys()]) {
        closeSpaceStreams(spaceId);
      }
      spaceStreams.clear();
      runs.clear();
    }
  };
}
