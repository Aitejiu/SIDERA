// Strict ESM/TypeScript consumer of the packed package root. It imports no
// workspace sibling, source tree path or private subpath.
import {
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeExecutionRequest,
  type RuntimeModule
} from '@workbench/runtime';

const module: RuntimeModule = createRuntimeModule();
const version: 'workbench.v1' = WORKBENCH_CONTRACT_VERSION;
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

void database;
void requestShape;
console.log(JSON.stringify({
  version,
  migrations,
  runtimes: module.registry.list().length,
  availability: module.availability,
  entry: import.meta.resolve('@workbench/runtime')
}));
await module.close();
