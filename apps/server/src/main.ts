#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isServerModeInvocation, parseCliArgs } from './cli/parser.js';
import { runSideraCli, SIDERA_CLI_VERSION } from './cli/runner.js';
import { renderHelpText } from './cli/specs.js';

import type { FastifyServerOptions } from 'fastify';
import type {
  OarRuntimeAdapter,
  RuntimeDiscoveryService,
  RuntimeNativeHistoricalUsageOptions
} from '@sidera/runtime';

import {
  createSideraApp,
  SERVICE_NAME,
  SERVICE_VERSION,
  startSideraStartupSync,
  type SideraApp
} from './app.js';
import { ForegroundTerminalLoginHost, type LoginHostLauncher } from './login-host.js';
import {
  isAllowedRemoteBindHost,
  isLoopbackHost,
  resolveServerConfig,
  type ResolveServerConfigOverrides
} from './config.js';
import type { SystemPathPicker } from './system-path-picker.js';

export interface LaunchSideraOptions {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly webDistDir?: string;
  readonly projectRoots?: readonly string[];
  readonly defaultHomeProjectRoot?: boolean;
  readonly persistUserWorkspaceRoots?: boolean;
  readonly strictProjectRoots?: boolean;
  readonly systemPathPicker?: SystemPathPicker;
  readonly showProjectRootsInComposer?: boolean;
  readonly remoteAccessEnabled?: boolean;
  readonly hubUrl?: string;
  readonly hubEnrollToken?: string;
  readonly logger?: FastifyServerOptions['logger'];
  readonly loginHost?: LoginHostLauncher;
  /** Defaults to true in launchSidera (started non-blocking once listening). */
  readonly autoSyncRuntimesOnStart?: boolean;
  /** Defaults to enabled with os.homedir() / process.env in launchSidera. */
  readonly runtimeNativeHistoricalUsage?: RuntimeNativeHistoricalUsageOptions;
  readonly runtimeDiscovery?: RuntimeDiscoveryService;
  readonly runtimeOarAdapter?: OarRuntimeAdapter;
  readonly runtimeProbeVersion?: (executablePath: string, kind?: string) => Promise<string>;
}

/**
 * Create and bind the product server. If binding fails, the already acquired
 * database and service lock are released before the listen error is rethrown.
 */
export async function launchSidera(options: LaunchSideraOptions): Promise<SideraApp> {
  const workbench = await createSideraApp({
    dataDir: options.dataDir,
    ...(options.webDistDir === undefined ? {} : { webDistDir: options.webDistDir }),
    ...(options.projectRoots === undefined ? {} : { projectRoots: options.projectRoots }),
    ...(options.defaultHomeProjectRoot === undefined
      ? {}
      : { defaultHomeProjectRoot: options.defaultHomeProjectRoot }),
    ...(options.persistUserWorkspaceRoots === undefined
      ? {}
      : { persistUserWorkspaceRoots: options.persistUserWorkspaceRoots }),
    ...(options.strictProjectRoots === undefined
      ? {}
      : { strictProjectRoots: options.strictProjectRoots }),
    ...(options.systemPathPicker === undefined
      ? {}
      : { systemPathPicker: options.systemPathPicker }),
    ...(options.showProjectRootsInComposer === undefined
      ? {}
      : { showProjectRootsInComposer: options.showProjectRootsInComposer }),
    ...(options.remoteAccessEnabled === undefined
      ? {}
      : { remoteAccessEnabled: options.remoteAccessEnabled }),
    ...(options.hubUrl === undefined ? {} : { hubUrl: options.hubUrl }),
    ...(options.hubEnrollToken === undefined ? {} : { hubEnrollToken: options.hubEnrollToken }),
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
      startSideraStartupSync(workbench);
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

async function runCli(overrides: ResolveServerConfigOverrides = {}): Promise<void> {
  const config = resolveServerConfig(process.env, {}, overrides);
  const loginHost = new ForegroundTerminalLoginHost();
  const explicitProjectRoot = process.env.SIDERA_PROJECT_ROOT?.trim() !== undefined &&
    process.env.SIDERA_PROJECT_ROOT?.trim() !== '';
  const workbench = await launchSidera({
    dataDir: config.dataDir,
    host: config.host,
    port: config.port,
    webDistDir: config.webDistDir,
    projectRoots: config.projectRoots,
    defaultHomeProjectRoot: !explicitProjectRoot,
    persistUserWorkspaceRoots: !explicitProjectRoot,
    strictProjectRoots: explicitProjectRoot,
    showProjectRootsInComposer: config.showProjectRootsInComposer,
    remoteAccessEnabled: config.remoteAccessEnabled,
    ...(config.hubUrl === undefined ? {} : { hubUrl: config.hubUrl }),
    ...(config.hubEnrollToken === undefined ? {} : { hubEnrollToken: config.hubEnrollToken }),
    loginHost,
    logger: { level: process.env.SIDERA_LOG_LEVEL ?? 'info' }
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

  const boundAddresses = workbench.app.addresses().filter(
    (entry): entry is Exclude<typeof entry, string> => typeof entry !== 'string'
  );
  const preferredAddress =
    boundAddresses.find((a) => a.family === 'IPv4' || a.address === '127.0.0.1') ?? boundAddresses[0];
  const boundHost =
    preferredAddress === undefined
      ? config.host
      : preferredAddress.family === 'IPv6' && !preferredAddress.address.startsWith('[')
        ? `[${preferredAddress.address}]`
        : preferredAddress.address;
  const boundPort = preferredAddress?.port ?? config.port;

  workbench.app.log.info(
    {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      dataDir: config.dataDir,
      url: `http://${boundHost}:${boundPort}`
    },
    'sidera listening'
  );
}

function runServeCli(argv: readonly string[]): void {
  const parsed = parseCliArgs(argv);
  if (parsed.kind === 'error') {
    if (parsed.json) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            error: {
              code: parsed.code,
              message: parsed.message,
              ...(parsed.command === undefined ? {} : { command: parsed.command }),
              validFlags: parsed.validFlags,
              usage: parsed.usage
            }
          },
          null,
          2
        )
      );
    } else {
      console.error(`Error (${parsed.code}): ${parsed.message}\nUsage: ${parsed.usage}`);
    }
    process.exitCode = 2;
    return;
  }
  if (parsed.kind === 'version') {
    if (parsed.global.json) {
      console.log(JSON.stringify({ ok: true, data: { version: SIDERA_CLI_VERSION } }, null, 2));
    } else {
      console.log(`sidera ${SIDERA_CLI_VERSION}`);
    }
    return;
  }
  if (parsed.kind === 'help') {
    const text = renderHelpText(parsed.topic ?? 'serve');
    if (parsed.global.json) {
      console.log(JSON.stringify({ ok: true, data: { help: text, topic: parsed.topic ?? 'serve' } }, null, 2));
    } else {
      console.log(text);
    }
    return;
  }

  let port: number | undefined;
  const rawPort = parsed.flags['--port'];
  if (typeof rawPort === 'string') {
    const n = Number(rawPort);
    if (!Number.isInteger(n) || n < 0 || n > 65_535) {
      console.error(`Error (cli_usage_error): '--port' must be an integer between 0 and 65535.`);
      process.exitCode = 2;
      return;
    }
    port = n;
  }

  const remoteFlag = parsed.flags['--remote'] === true;
  const allowRemoteHost = remoteFlag || process.env.SIDERA_REMOTE_ACCESS === '1';

  let host: string | undefined;
  const rawHost = parsed.flags['--host'];
  if (typeof rawHost === 'string') {
    const normalizedHost = rawHost.trim();
    if (!isLoopbackHost(normalizedHost)) {
      if (!allowRemoteHost || !isAllowedRemoteBindHost(normalizedHost)) {
        console.error(
          allowRemoteHost
            ? `Error (cli_usage_error): '--host' must be a loopback host, wildcard ('0.0.0.0' or '::'), or valid IPv4/IPv6 literal.`
            : `Error (cli_usage_error): '--host' must be a loopback address.`
        );
        process.exitCode = 2;
        return;
      }
    }
    host = normalizedHost;
  }

  const rawHubUrl = parsed.flags['--hub-url'];
  let hubUrl: string | undefined;
  if (typeof rawHubUrl === 'string') {
    const trimmedHubUrl = rawHubUrl.trim();
    if (trimmedHubUrl === '') {
      console.error(`Error (cli_usage_error): '--hub-url' must not be empty.`);
      process.exitCode = 2;
      return;
    }
    hubUrl = trimmedHubUrl;
  }

  const rawEnrollToken = parsed.flags['--enroll-token'];
  let hubEnrollToken: string | undefined;
  if (typeof rawEnrollToken === 'string') {
    const trimmedToken = rawEnrollToken.trim();
    if (trimmedToken === '') {
      console.error(`Error (cli_usage_error): '--enroll-token' must not be empty.`);
      process.exitCode = 2;
      return;
    }
    hubEnrollToken = trimmedToken;
  }

  runCli({
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(remoteFlag ? { allowRemoteHost: true } : {}),
    ...(parsed.global.dataDir === undefined ? {} : { dataDir: parsed.global.dataDir }),
    ...(hubUrl === undefined ? {} : { hubUrl }),
    ...(hubEnrollToken === undefined ? {} : { hubEnrollToken })
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

function resolvedEntryUrl(rawArg: string | undefined): string {
  if (!rawArg) return '';
  try {
    return pathToFileURL(realpathSync(path.resolve(rawArg))).href;
  } catch {
    return pathToFileURL(path.resolve(rawArg)).href;
  }
}

const entry = resolvedEntryUrl(process.argv[1]);
const selfUrl = resolvedEntryUrl(new URL(import.meta.url).pathname);
if (entry === selfUrl || entry === import.meta.url) {
  const argv = process.argv.slice(2);
  if (!isServerModeInvocation(argv)) {
    runSideraCli(argv)
      .then((code) => {
        process.exitCode = code;
      })
      .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      });
  } else if (argv.length > 0 && argv[0] === 'serve') {
    runServeCli(argv);
  } else {
    runCli().catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  }
}
