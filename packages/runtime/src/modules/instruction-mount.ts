import {
  RuntimeUnsupportedOptionError,
  type MountCanvas,
  type MountContext,
  type MountModule,
  type ResolvedInstructions
} from '../contracts/index.js';

export const instructionMountModule: MountModule = {
  name: 'instruction-mount',
  order: 50,
  apply(ctx: MountContext, builder: MountCanvas): void {
    const instructions = ctx.options.instructions;
    if (!instructions) return;
    const dialect = ctx.harness.instructions;

    if (instructions.systemPrompt !== undefined && dialect?.supportsSystemPromptReplace === false) {
      throw new RuntimeUnsupportedOptionError(
        'systemPrompt',
        ctx.options.runtimeId,
        `Runtime "${ctx.options.runtimeId}" does not support replacing systemPrompt`
      );
    }
    if (
      instructions.appendSystemPrompt !== undefined &&
      dialect?.supportsAppendSystemPrompt === false
    ) {
      throw new RuntimeUnsupportedOptionError(
        'appendSystemPrompt',
        ctx.options.runtimeId,
        `Runtime "${ctx.options.runtimeId}" does not support appendSystemPrompt`
      );
    }

    const resolved: {
      -readonly [K in keyof ResolvedInstructions]: ResolvedInstructions[K];
    } = {};
    if (instructions.systemPrompt !== undefined) {
      resolved.systemPrompt = instructions.systemPrompt;
    }
    if (instructions.appendSystemPrompt !== undefined) {
      const isResumeOrFork = ctx.isResume || ctx.isFork;
      if (!isResumeOrFork || dialect?.reSupplyAppendOnResume !== false) {
        resolved.appendSystemPrompt = instructions.appendSystemPrompt;
      }
    }
    builder.setResolvedInstructions(resolved);

    if (instructions.nativeAutoMemory === 'off') {
      dialect?.applyAutoMemoryOff?.(builder);
    }
    if (instructions.compaction) {
      dialect?.applyCompaction?.(instructions.compaction, builder);
    }
  }
};
