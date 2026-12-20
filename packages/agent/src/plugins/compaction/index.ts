import type { AgentPlugin } from '../../contracts/index.js';

export interface CompactionPluginOptions {
  readonly thresholdPercent?: number;
  readonly customPrompt?: string;
  readonly forwardNativeMountConfig?: boolean;
}

function clampThreshold(value: number): number {
  return Math.min(99, Math.max(10, Math.round(value)));
}

export function createCompactionPlugin(options: CompactionPluginOptions = {}): AgentPlugin {
  const resolveThreshold = (profileThreshold: number | undefined): number =>
    clampThreshold(profileThreshold ?? options.thresholdPercent ?? 75);
  const resolvePrompt = (profilePrompt: string | undefined): string | undefined =>
    profilePrompt ?? options.customPrompt;

  return {
    id: 'compaction',

    onBeforeMount(ctx) {
      if (!options.forwardNativeMountConfig) return;
      const threshold = resolveThreshold(ctx.profile.compaction?.autoCompactPercent);
      const prompt = resolvePrompt(ctx.profile.compaction?.customPrompt);
      ctx.setCompaction({
        ...(ctx.profile.compaction?.autoCompactTokenLimit !== undefined
          ? { autoCompactTokenLimit: ctx.profile.compaction.autoCompactTokenLimit }
          : {}),
        autoCompactPercent: threshold,
        ...(prompt !== undefined ? { customPrompt: prompt } : {})
      });
    },

    async onAfterTurn(ctx) {
      if (ctx.turn.outcome !== 'completed') return;
      if (ctx.state.queuedInputs.length > 0) return;
      if (typeof ctx.runtimeSession.compact !== 'function') return;
      const usage = ctx.turn.contextUsage;
      if (!usage || usage.contextWindow <= 0) return;
      const threshold = resolveThreshold(ctx.profile.compaction?.autoCompactPercent);
      const usedPercent = (usage.tokens / usage.contextWindow) * 100;
      if (usedPercent < threshold) return;
      const latestCheckpoint = [...ctx.ledger]
        .reverse()
        .find((entry) => entry.kind === 'compaction_checkpoint');
      if (
        latestCheckpoint &&
        latestCheckpoint.kind === 'compaction_checkpoint' &&
        latestCheckpoint.coveredThroughTurn >= ctx.turn.turnNumber
      ) {
        return;
      }
      const customPrompt = resolvePrompt(ctx.profile.compaction?.customPrompt);
      await ctx.compact({
        ...(customPrompt ? { customPrompt } : {})
      });
    }
  };
}
