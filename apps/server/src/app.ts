import { existsSync } from 'node:fs';
import path from 'node:path';

import fastifyStatic from '@fastify/static';
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions
} from 'fastify';

import { WORKBENCH_CONTRACT_VERSION } from '@workbench/runtime';

import { createWorkbenchModules, type WorkbenchModules } from './composition.js';
import { acquireServiceLock, type ServiceLock } from './storage/lock.js';
import { openDatabase, type DatabaseHandle } from './storage/database.js';

export const SERVICE_NAME = 'agent-workbench';
export const SERVICE_VERSION = '0.1.0';

export interface CreateWorkbenchAppOptions {
  readonly dataDir: string;
  readonly webDistDir?: string;
  readonly logger?: FastifyServerOptions['logger'];
  readonly modules?: WorkbenchModules;
}

export interface HealthModuleState {
  readonly id: string;
  readonly status: 'available' | 'not_implemented';
  readonly detail: string;
}

export interface WorkbenchApp {
  readonly app: FastifyInstance;
  readonly modules: WorkbenchModules;
  readonly database: DatabaseHandle;
  readonly startedAt: string;
  close(): Promise<void>;
}

function moduleStates(modules: WorkbenchModules): readonly HealthModuleState[] {
  return [
    {
      id: 'runtime',
      status: modules.runtime.availability.execution,
      detail: `${modules.runtime.registry.list().length} runtime(s) registered; execution ${modules.runtime.availability.execution}`
    },
    {
      id: 'catalog',
      status: modules.catalog.availability,
      detail: 'Role and runtime-config persistence'
    },
    {
      id: 'chat',
      status: modules.chat.availability,
      detail: 'Chat, queue and input persistence'
    }
  ];
}

function databaseHealthy(database: DatabaseHandle): boolean {
  try {
    database.db.prepare('SELECT 1 AS ok').get();
    return true;
  } catch {
    return false;
  }
}

async function closeResources(
  app: FastifyInstance | undefined,
  database: DatabaseHandle | undefined,
  lock: ServiceLock
): Promise<void> {
  let primaryError: unknown;

  if (app) {
    try {
      await app.close();
    } catch (error) {
      primaryError = error;
    }
  }

  if (database) {
    try {
      database.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  try {
    lock.release();
  } catch (error) {
    primaryError ??= error;
  }

  if (primaryError !== undefined) throw primaryError;
}

/**
 * Build the local product server. The caller supplies the data directory; no
 * global CLI configuration is read or written.
 */
export async function createWorkbenchApp(
  options: CreateWorkbenchAppOptions
): Promise<WorkbenchApp> {
  const modules = options.modules ?? createWorkbenchModules();
  const lock: ServiceLock = acquireServiceLock(options.dataDir);
  let database: DatabaseHandle | undefined;
  let app: FastifyInstance | undefined;

  try {
    database = openDatabase({
      dataDir: options.dataDir,
      migrations: [
        { module: 'runtime', migrations: modules.runtime.migrations },
        { module: 'catalog', migrations: modules.catalog.migrations },
        { module: 'chat', migrations: modules.chat.migrations }
      ]
    });
    const openedDatabase = database;

    app = Fastify({ logger: options.logger ?? false });
    const startedAt = new Date().toISOString();
    const healthModules = moduleStates(modules);

    app.get('/api/health', async (_request, reply) => {
      const ok = databaseHealthy(openedDatabase);
      if (!ok) reply.code(503);
      return {
        status: ok ? 'ok' : 'degraded',
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        startedAt,
        database: {
          ok,
          schemaVersion: openedDatabase.schemaVersion
        },
        modules: healthModules
      };
    });

    const webDistDir = options.webDistDir;
    if (webDistDir && existsSync(path.join(webDistDir, 'index.html'))) {
      await app.register(fastifyStatic, {
        root: webDistDir,
        prefix: '/'
      });
    } else {
      app.get('/', async () => ({
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        message: 'Web assets are not built. Run "npm run build" or use the Vite dev server.'
      }));
    }

    app.setNotFoundHandler(async (request, reply) => {
      if (request.url.startsWith('/api/')) {
        reply.code(404);
        return { error: 'not_found', message: `No route for ${request.method} ${request.url}` };
      }
      reply.code(404);
      return { error: 'not_found' };
    });

    await app.ready();
    let closePromise: Promise<void> | undefined;
    const handle: WorkbenchApp = {
      app,
      modules,
      database: openedDatabase,
      startedAt,
      close(): Promise<void> {
        closePromise ??= closeResources(app, openedDatabase, lock);
        return closePromise;
      }
    };
    return handle;
  } catch (error) {
    try {
      await closeResources(app, database, lock);
    } catch (cleanupError) {
      if (typeof error === 'object' && error !== null) {
        (error as { cleanupError?: unknown }).cleanupError = cleanupError;
      }
    }
    throw error;
  }
}
