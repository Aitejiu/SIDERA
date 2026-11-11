import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4519;

export class WorkbenchConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkbenchConfigError';
  }
}

export interface ResolveDataDirOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
}

/**
 * Resolve the product-owned data directory. An explicit environment override is
 * used verbatim; defaults stay inside the user's application data location.
 */
export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveDataDirOptions = {}
): string {
  const override = env.WORKBENCH_DATA_DIR?.trim();
  if (override) return path.resolve(override);

  const platform = options.platform ?? process.platform;
  const home = options.homeDirectory ?? os.homedir();

  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Agent Workbench');
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) return path.join(xdgDataHome, 'agent-workbench');
  return path.join(home, '.local', 'share', 'agent-workbench');
}

export interface ServerConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly webDistDir: string;
}

export function resolveWebDistDir(): string {
  return fileURLToPath(new URL('../../web/dist', import.meta.url));
}

export function resolveServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveDataDirOptions = {}
): ServerConfig {
  const host = env.WORKBENCH_HOST?.trim() || DEFAULT_HOST;
  const rawPort = env.WORKBENCH_PORT?.trim();
  const port = rawPort === undefined || rawPort === '' ? DEFAULT_PORT : Number(rawPort);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new WorkbenchConfigError(
      `WORKBENCH_PORT must be an integer between 1 and 65535, received '${rawPort}'.`
    );
  }

  const webDistDir = env.WORKBENCH_WEB_DIST?.trim()
    ? path.resolve(env.WORKBENCH_WEB_DIST)
    : resolveWebDistDir();

  return {
    dataDir: resolveDataDir(env, options),
    host,
    port,
    webDistDir
  };
}
