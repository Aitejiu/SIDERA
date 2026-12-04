// Strict ESM/TypeScript consumer of the packed package root. It imports no
// workspace sibling, source tree path or private subpath.
import {
  NATIVE_HISTORICAL_USAGE_KINDS,
  NativeHistoricalUsageCache,
  RUNTIME_SCHEMA_VERSION,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  resolvePreferredRuntimeInstallation,
  runtimeMigrations,
  validateMcpDefinition,
  validateSkillPackage,
  type RuntimeDatabase,
  type RuntimeExecutionRequest,
  type RuntimeKindUsageSummaryRequest,
  type RuntimeModule,
  type RuntimeNativeHistoricalUsageOptions,
  type RuntimeSyncOptions,
  type RuntimeSyncResult,
  type RuntimeUsageSummary,
  type RuntimeUsageSummaryRequest
} from '@workbench/runtime';

const module: RuntimeModule = createRuntimeModule();
const version: 'workbench.v1' = WORKBENCH_CONTRACT_VERSION;
const schemaVersion: number = RUNTIME_SCHEMA_VERSION;
const migrations: number = runtimeMigrations.length;
const database: RuntimeDatabase | undefined = undefined;
const requestShape: Partial<RuntimeExecutionRequest> = {
  operationId: '00000000-0000-4000-8000-000000000000',
  runtimeId: '00000000-0000-4000-8000-000000000001',
  workspaceDirectory: '/tmp/fixture',
  input: { text: 'type-only shape' },
  settings: {
    roleRevision: 1,
    instructions: [],
    skills: [],
    mcp: []
  }
};
const usageRequestShape: RuntimeUsageSummaryRequest = {
  runtimeId: '00000000-0000-4000-8000-000000000001',
  days: 30
};
const kindUsageRequestShape: RuntimeKindUsageSummaryRequest = {
  kind: 'opencode',
  days: 7
};
const nativeUsageOptionsShape: RuntimeNativeHistoricalUsageOptions = {
  enabled: false
};
const syncOptionsShape: RuntimeSyncOptions = { concurrency: 4 };
const usageSummaryShape: RuntimeUsageSummary | undefined = undefined;
const summarizeUsageFn: (
  request: RuntimeUsageSummaryRequest
) => Promise<RuntimeUsageSummary> = module.executions.summarizeUsage.bind(module.executions);
const summarizeKindUsageFn: (
  request: RuntimeKindUsageSummaryRequest
) => Promise<RuntimeUsageSummary> = module.executions.summarizeKindUsage.bind(module.executions);
const syncDiscoveredFn: (
  options?: RuntimeSyncOptions
) => Promise<RuntimeSyncResult> = module.installations.syncDiscovered.bind(module.installations);
const getPreferencesFn: () => Promise<Readonly<Record<string, string>>> =
  module.installations.getPreferences.bind(module.installations);
const setPreferredFn: (kind: string, runtimeId: string) => Promise<void> =
  module.installations.setPreferred.bind(module.installations);
const resolvedPreferred = resolvePreferredRuntimeInstallation('codex', []);
const usageCache = new NativeHistoricalUsageCache();
const usageCacheStats = usageCache.getStats();
const sqliteScansStartedCount: number = usageCacheStats.sqliteScansStarted;
const sqliteScansCompletedCount: number = usageCacheStats.sqliteScansCompleted;
const supportedNativeKindsCount: number = NATIVE_HISTORICAL_USAGE_KINDS.length;
usageCache.close();
const validatedSkill = validateSkillPackage({
  format: 'workbench-skill-v1',
  files: [
    {
      path: 'SKILL.md',
      encoding: 'utf8',
      content: '---\nname: pack-check\ndescription: Packed skill validation check.\n---\n# Pack Check\n'
    }
  ]
});
const validatedMcp = validateMcpDefinition({
  format: 'workbench-mcp-v1',
  transport: 'http',
  url: 'https://mcp.example.invalid/pack-check',
  enabled: true
});

void database;
void requestShape;
void usageRequestShape;
void kindUsageRequestShape;
void nativeUsageOptionsShape;
void syncOptionsShape;
void usageSummaryShape;
void summarizeUsageFn;
void summarizeKindUsageFn;
void syncDiscoveredFn;
void getPreferencesFn;
void setPreferredFn;
void resolvedPreferred;
void sqliteScansStartedCount;
void sqliteScansCompletedCount;
console.log(JSON.stringify({
  version,
  schemaVersion,
  migrations,
  runtimes: module.registry.list().length,
  supportedNativeKindsCount,
  availability: module.availability,
  skillHash: validatedSkill.manifest.packageHash,
  mcpDigest: validatedMcp.digest,
  entry: import.meta.resolve('@workbench/runtime')
}));
await module.close();
