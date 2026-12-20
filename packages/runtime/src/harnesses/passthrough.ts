import type { HarnessDialect, RuntimeId } from '../contracts/index.js';

export interface PassthroughHarnessSpec {
  readonly id: RuntimeId;
  readonly binaryNames: readonly string[];
  readonly binaryOverrideEnv?: string;
  readonly minVersion?: string;
  readonly profileEnv: Readonly<Record<string, string | null>>;
}

export function createPassthroughHarness(spec: PassthroughHarnessSpec): HarnessDialect {
  return {
    id: spec.id,
    binaryNames: spec.binaryNames,
    ...(spec.binaryOverrideEnv ? { binaryOverrideEnv: spec.binaryOverrideEnv } : {}),
    ...(spec.minVersion ? { minVersion: spec.minVersion } : {}),
    supportsCrossCwdResume: false,
    supportsHistoryInjection: false,
    profileEnv: spec.profileEnv
  };
}
