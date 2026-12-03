// Strict ESM/TypeScript consumer of the packed package root. It imports no
// workspace sibling, source tree path or private subpath.
import {
  RUNTIME_SCHEMA_VERSION,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  runtimeMigrations,
  validateMcpDefinition,
  validateSkillPackage,
  type RuntimeDatabase,
  type RuntimeExecutionRequest,
  type RuntimeModule,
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
const usageSummaryShape: RuntimeUsageSummary | undefined = undefined;
const summarizeUsageFn: (
  request: RuntimeUsageSummaryRequest
) => Promise<RuntimeUsageSummary> = module.executions.summarizeUsage.bind(module.executions);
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
void usageSummaryShape;
void summarizeUsageFn;
console.log(JSON.stringify({
  version,
  schemaVersion,
  migrations,
  runtimes: module.registry.list().length,
  availability: module.availability,
  skillHash: validatedSkill.manifest.packageHash,
  mcpDigest: validatedMcp.digest,
  entry: import.meta.resolve('@workbench/runtime')
}));
await module.close();
