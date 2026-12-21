import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import type { OrchestrationEvent } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  createTempGitRepo,
  makeTempDir,
  waitForCondition
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function startServer(options: { readonly fakeRuntime?: ReturnType<typeof createFakeRuntime> } = {}) {
  const dataDir = makeTempDir('sdr-l4-res-data-');
  const defaultWorkspaceCwd = makeTempDir('sdr-l4-res-cwd-');
  const fakeRuntime = options.fakeRuntime ?? createFakeRuntime();
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort: fakeRuntime
    // Intentionally do NOT inject actorHost: exercise the real createL2ActorHost wiring.
  });
  servers.push(server);
  return { server, dataDir, defaultWorkspaceCwd, fakeRuntime };
}

describe('L4-RES-01 / L4-RES-02 full-stack TaskSpace with real L2ActorHost', () => {
  it('executes a seat turn with sidera_orchestration MCP mounted and hides internal l2-* actor sessions from GET /api/chats', async () => {
    const { repoDir } = createTempGitRepo('sdr-l4-res-task-repo-');
    const { server, defaultWorkspaceCwd, fakeRuntime } = await startServer({
      fakeRuntime: createFakeRuntime({
        turns: [{ replyText: 'seat turn completed through L2ActorHost' }]
      })
    });

    const userChat = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd: defaultWorkspaceCwd, title: '用户对话' }
    });
    expect(userChat.statusCode).toBe(200);
    const userChatId = userChat.json().chat.id as string;

    const spaceRes = await server.app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: '自举任务空间',
        projectPath: repoDir,
        objective: 'Verify real L2ActorHost seat mounting',
        initialSeats: [{ seatId: 'coder-1', profileId: 'coder', runtimeId: 'codex' }]
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().space.spaceId as string;
    const runId = spaceRes.json().space.runId as string;

    const run = await server.composition.hub.openRun(runId, { defaultCwd: repoDir });
    const events: OrchestrationEvent[] = [];
    const unsubscribe = run.events((event) => events.push(event));
    try {
      const taskRes = await server.app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/tasks`,
        payload: {
          title: '验证真实 L2ActorHost 挂载',
          spec: '派发到隔离 Worktree 并由真实 L2ActorHost 执行单轮'
        }
      });
      expect(taskRes.statusCode).toBe(200);
      const taskId = taskRes.json().task.taskId as string;

      const dispatchRes = await server.app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/tasks/${taskId}/dispatch`,
        payload: { seatId: 'coder-1', isolation: 'worktree' }
      });
      expect(dispatchRes.statusCode).toBe(202);

      await waitForCondition(
        () => events.some((event) => event.kind === 'seat_turn_completed' || event.kind === 'seat_turn_failed'),
        8000
      );
      await waitForCondition(async () => {
        const sessions = await server.composition.workspace.listSessions();
        return sessions.some(
          (state) => state.sessionId.startsWith('l2-') && state.turnCount >= 1
        );
      });

      const failedEvents = events.filter((event) => event.kind === 'seat_turn_failed');
      expect(failedEvents).toEqual([]);
      const completedEvent = events.find((event) => event.kind === 'seat_turn_completed');
      expect(completedEvent).toBeTruthy();
      expect(JSON.stringify(events)).not.toContain('sidera-l3-actor-mount');

      const openedSessions = fakeRuntime.getOpenedSessions();
      expect(openedSessions.length).toBeGreaterThanOrEqual(1);
      const seatSession = openedSessions.find((record) =>
        record.options.mcp?.servers?.some((mcpServer) => mcpServer.name === 'sidera_orchestration')
      );
      expect(seatSession).toBeTruthy();
      expect(seatSession!.options.mcp?.servers?.some((entry) => entry.name === 'sidera_ask_user')).toBe(
        true
      );
      expect(seatSession!.options.profileRoot).toContain('l2-');
      expect(fakeRuntime.getPrompts().length).toBeGreaterThanOrEqual(1);

      const workspaceSessions = await server.composition.workspace.listSessions();
      const internalSessions = workspaceSessions.filter((state) =>
        state.sessionId.startsWith('l2-')
      );
      expect(internalSessions.length).toBeGreaterThanOrEqual(1);
      expect(internalSessions[0]!.turnCount).toBeGreaterThanOrEqual(1);

      const chatsRes = await server.app.inject({ method: 'GET', url: '/api/chats' });
      expect(chatsRes.statusCode).toBe(200);
      const chatIds = (chatsRes.json().chats as Array<{ readonly id: string }>).map(
        (chat) => chat.id
      );
      expect(chatIds).toContain(userChatId);
      expect(chatIds.some((id) => id.startsWith('l2-'))).toBe(false);
      expect(chatIds).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  }, 12000);

  it('seeds cleanroom role permissions with full-access defaults, read-only reviewer, and undefined assistant permissions', async () => {
    const { server } = await startServer();
    const rolesRes = await server.app.inject({ method: 'GET', url: '/api/roles' });
    expect(rolesRes.statusCode).toBe(200);
    const roles = rolesRes.json().roles as Array<Record<string, any>>;
    const byId = new Map(roles.map((role) => [role.id, role]));
    for (const id of ['manager', 'coder', 'qa', 'designer']) {
      expect(byId.get(id)?.permissions?.mode).toBe('full-access');
    }
    expect(byId.get('reviewer')?.permissions?.mode).toBe('read-only');
    expect(byId.get('assistant')?.permissions).toBeUndefined();
    expect('permissions' in (byId.get('assistant') ?? {})).toBe(false);
  });
});
