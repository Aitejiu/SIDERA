import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { FastifyServerOptions } from 'fastify';
import type {
  OarRuntimeAdapter,
  RuntimeDiscoveryService,
  RuntimeNativeHistoricalUsageOptions
} from '@workbench/runtime';

import {
  createWorkbenchApp,
  SERVICE_NAME,
  SERVICE_VERSION,
  startRuntimeAutoSync,
  type WorkbenchApp
} from './app.js';
import { ForegroundTerminalLoginHost, type LoginHostLauncher } from './login-host.js';
import { resolveServerConfig } from './config.js';

export interface LaunchWorkbenchOptions {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly webDistDir?: string;
  readonly projectRoots?: readonly string[];
  readonly showProjectRootsInComposer?: boolean;
  readonly logger?: FastifyServerOptions['logger'];
  readonly loginHost?: LoginHostLauncher;
  /** Defaults to true in launchWorkbench (started non-blocking once listening). */
  readonly autoSyncRuntimesOnStart?: boolean;
  /** Defaults to enabled with os.homedir() / process.env in launchWorkbench. */
  readonly runtimeNativeHistoricalUsage?: RuntimeNativeHistoricalUsageOptions;
  readonly runtimeDiscovery?: RuntimeDiscoveryService;
  readonly runtimeOarAdapter?: OarRuntimeAdapter;
  readonly runtimeProbeVersion?: (executablePath: string, kind?: string) => Promise<string>;
}

/**
 * Create and bind the product server. If binding fails, the already acquired
 * database and service lock are released before the listen error is rethrown.
 */
export async function launchWorkbench(options: LaunchWorkbenchOptions): Promise<WorkbenchApp> {
  const workbench = await createWorkbenchApp({
    dataDir: options.dataDir,
    ...(options.webDistDir === undefined ? {} : { webDistDir: options.webDistDir }),
    ...(options.projectRoots === undefined ? {} : { projectRoots: options.projectRoots }),
    ...(options.showProjectRootsInComposer === undefined
      ? {}
      : { showProjectRootsInComposer: options.showProjectRootsInComposer }),
    ...(options.loginHost === undefined ? {} : { runtimeLoginHost: options.loginHost }),
    ...(options.runtimeDiscovery === undefined
      ? {}
      : { runtimeDiscovery: options.runtimeDiscovery }),
    ...(options.runtimeOarAdapter === undefined
      ? {}
      : { runtimeOarAdapter: options.runtimeOarAdapter }),
    ...(options.runtimeProbeVersion === undefined
      ? {}
      : { runtimeProbeVersion: options.runtimeProbeVersion }),
    autoSyncRuntimesOnStart: false,
    runtimeNativeHistoricalUsage: options.runtimeNativeHistoricalUsage ?? {
      enabled: true,
      homeDir: os.homedir(),
      env: process.env
    },
    logger: options.logger ?? false
  });

  try {
    await workbench.app.listen({ host: options.host, port: options.port });
    if (options.autoSyncRuntimesOnStart ?? true) {
      void startRuntimeAutoSync(workbench.modules.runtime, workbench.app.log);
    }
    return workbench;
  } catch (error) {
    try {
      await workbench.close();
    } catch (cleanupError) {
      if (typeof error === 'object' && error !== null) {
        (error as { cleanupError?: unknown }).cleanupError = cleanupError;
      }
    }
    throw error;
  }
}

async function runCli(): Promise<void> {
  const config = resolveServerConfig();
  const loginHost = new ForegroundTerminalLoginHost();
  const workbench = await launchWorkbench({
    dataDir: config.dataDir,
    host: config.host,
    port: config.port,
    webDistDir: config.webDistDir,
    projectRoots: config.projectRoots,
    showProjectRootsInComposer: config.showProjectRootsInComposer,
    loginHost,
    logger: { level: process.env.WORKBENCH_LOG_LEVEL ?? 'info' }
  });

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      workbench.app.log.info({ signal }, 'shutting down');
      await workbench.close();
    } catch (error) {
      workbench.app.log.error(
        { signal, error: error instanceof Error ? error.message : String(error) },
        'shutdown failed'
      );
      process.exitCode = 1;
    }
    process.exit(process.exitCode ?? 0);
  };

  process.on('SIGINT', () => {
    if (loginHost.takeSigintWhileActive()) {
      workbench.app.log.info('native login cancelled from foreground terminal; host continues');
      return;
    }
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  workbench.app.log.info(
    {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      dataDir: config.dataDir,
      url: `http://${config.host}:${config.port}`
    },
    'agent workbench listening'
  );
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (entry === import.meta.url) {
  runCli().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
