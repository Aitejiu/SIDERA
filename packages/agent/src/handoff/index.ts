import type {
  AgentPlugin,
  BeforeMountPluginContext,
  BeforePromptPluginContext,
  PromptEnvelope
} from '../contracts/index.js';
import type { LocalHttpMcpServer } from '../mcp/local-http-mcp-server.js';
import {
  buildDeltaPromptEnvelope,
  buildHandoffInjectionItems,
  buildHandoffPromptEnvelope,
  computeHandoffByteBudget,
  DEFAULT_HANDOFF_MAX_BYTES,
  planConversationHandoff,
  renderHandoffTurn,
  renderHandoffTurns,
  selectHandoffTurns,
  type ConversationHandoffInput,
  type HandoffBudgetInput,
  type HandoffPlan,
  type HandoffTurnSelection,
  type HandoffTurnSource
} from './handoff-planner.js';
import {
  startLedgerMcpServer,
  type StartLedgerMcpServerOptions
} from './ledger-mcp-server.js';

export interface CreateHandoffPluginOptions {
  readonly serverName?: string;
}

export function createHandoffPlugin(options: CreateHandoffPluginOptions = {}): AgentPlugin {
  const serverName = options.serverName ?? 'sidera_ledger';
  let server: LocalHttpMcpServer | null = null;
  let handledRuntimeSessionId: string | null = null;

  const closeServer = async (): Promise<void> => {
    const current = server;
    server = null;
    if (current) {
      await current.close();
    }
  };

  return {
    id: 'sidera-handoff',

    async onBeforeMount(ctx: BeforeMountPluginContext): Promise<void> {
      handledRuntimeSessionId = null;
      await closeServer();
      const entries = await ctx.sessionStore.readLedgerEntries(ctx.sessionId);
      const hasHistory =
        ctx.state.turnCount > 0 || entries.some((entry) => entry.kind === 'turn_completed');
      if (!hasHistory) return;
      server = await startLedgerMcpServer({
        sessionId: ctx.sessionId,
        sessionStore: ctx.sessionStore,
        serverName
      });
      ctx.addMcpServer(server.toMcpServerConfig());
    },

    async onBeforePrompt(
      ctx: BeforePromptPluginContext
    ): Promise<PromptEnvelope | void> {
      if (handledRuntimeSessionId === ctx.runtimeSession.id) {
        return;
      }
      const plan = planConversationHandoff({
        state: ctx.state,
        runtimeId: ctx.runtimeId,
        ledger: ctx.ledger
      });

      if (plan.mode === 'none' || plan.mode === 'native_resume') {
        handledRuntimeSessionId = ctx.runtimeSession.id;
        return;
      }

      if (plan.mode === 'new_runtime') {
        const injectFn = ctx.runtimeSession.injectHistory;
        const capabilitiesAllowInject = ctx.runtimeCapabilities?.historyInjection !== false;
        if (typeof injectFn === 'function' && capabilitiesAllowInject) {
          const items = buildHandoffInjectionItems(plan);
          const result = await injectFn.call(ctx.runtimeSession, items);
          if (result.supported) {
            handledRuntimeSessionId = ctx.runtimeSession.id;
            ctx.emitHandoffApplied?.({
              mode: 'native_inject',
              ...(plan.fromRuntimeId !== undefined
                ? { fromRuntimeId: plan.fromRuntimeId }
                : {}),
              toRuntimeId: ctx.runtimeId,
              selectedTurnCount: plan.selectedTurns.length,
              omittedTurnCount: plan.omittedTurnCount
            });
            return;
          }
        }
        const envelope = buildHandoffPromptEnvelope(plan);
        handledRuntimeSessionId = ctx.runtimeSession.id;
        ctx.emitHandoffApplied?.({
          mode: 'prompt_envelope',
          ...(plan.fromRuntimeId !== undefined ? { fromRuntimeId: plan.fromRuntimeId } : {}),
          toRuntimeId: ctx.runtimeId,
          selectedTurnCount: plan.selectedTurns.length,
          omittedTurnCount: plan.omittedTurnCount
        });
        return {
          text: `${envelope}\n\n${ctx.outgoingText}`,
          ...(ctx.images.length > 0 ? { images: ctx.images } : {})
        };
      }

      const envelope = buildDeltaPromptEnvelope(plan, ctx.state.turnCount);
      handledRuntimeSessionId = ctx.runtimeSession.id;
      ctx.emitHandoffApplied?.({
        mode: 'delta_resume',
        ...(plan.fromRuntimeId !== undefined ? { fromRuntimeId: plan.fromRuntimeId } : {}),
        toRuntimeId: ctx.runtimeId,
        selectedTurnCount: plan.selectedTurns.length,
        omittedTurnCount: plan.omittedTurnCount,
        syncedThroughTurn: plan.syncedThroughTurn
      });
      return {
        text: `${envelope}\n\n${ctx.outgoingText}`,
        ...(ctx.images.length > 0 ? { images: ctx.images } : {})
      };
    },

    async onDispose(): Promise<void> {
      handledRuntimeSessionId = null;
      await closeServer();
    }
  };
}

export {
  buildDeltaPromptEnvelope,
  buildHandoffInjectionItems,
  buildHandoffPromptEnvelope,
  computeHandoffByteBudget,
  DEFAULT_HANDOFF_MAX_BYTES,
  planConversationHandoff,
  renderHandoffTurn,
  renderHandoffTurns,
  selectHandoffTurns,
  startLedgerMcpServer,
  type ConversationHandoffInput,
  type HandoffBudgetInput,
  type HandoffPlan,
  type HandoffTurnSelection,
  type HandoffTurnSource,
  type StartLedgerMcpServerOptions
};
