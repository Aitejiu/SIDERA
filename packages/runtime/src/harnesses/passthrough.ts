import type { HarnessDialect, RuntimeId } from '../contracts/index.js';

export interface PassthroughHarnessSpec {
  readonly id: RuntimeId;
  readonly binaryNames: readonly string[];
  readonly binaryOverrideEnv?: string;
  readonly minVersion?: string;
  readonly profileEnv: Readonly<Record<string, string | null>>;
  readonly supportsSystemPromptReplace?: boolean;
  readonly supportsAppendSystemPrompt?: boolean;
  readonly reSupplyAppendOnResume?: boolean;
  readonly supportsDisallowedTools?: boolean;
}

export function createPassthroughHarness(spec: PassthroughHarnessSpec): HarnessDialect {
  return {
    id: spec.id,
    binaryNames: spec.binaryNames,
    ...(spec.binaryOverrideEnv ? { binaryOverrideEnv: spec.binaryOverrideEnv } : {}),
    ...(spec.minVersion ? { minVersion: spec.minVersion } : {}),
    supportsCrossCwdResume: false,
    supportsHistoryInjection: false,
    profileEnv: spec.profileEnv,
    instructions: {
      supportsSystemPromptReplace: spec.supportsSystemPromptReplace ?? true,
      supportsAppendSystemPrompt: spec.supportsAppendSystemPrompt ?? true,
      reSupplyAppendOnResume: spec.reSupplyAppendOnResume ?? true
    },
    permissions: {
      supportsNativeReadOnly: false,
      supportsSandboxReadOnlyFallback: true,
      supportsDisallowedTools: spec.supportsDisallowedTools ?? true
    }
  };
}
