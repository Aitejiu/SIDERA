import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MemoryConnectionError } from './errors.js';

export const MEMORY_PACKAGE_NAME = '@modelcontextprotocol/server-memory';
export const MEMORY_PACKAGE_VERSION = '2.1.1';
export const MEMORY_ENTRY_SHA256 =
  '2171a2d42e51944c3bdd2cb9fa076150eb1264a9e7d3e910f9b16319e606ad0c';

export interface MemoryEngine {
  readonly name: 'server-memory';
  readonly version: typeof MEMORY_PACKAGE_VERSION;
  readonly transport: 'stdio';
  readonly nodePath: string;
  readonly entryPath: string;
  readonly entrySha256: string;
}

function unavailable(): MemoryConnectionError {
  return new MemoryConnectionError(
    'memory_engine_unavailable',
    'The pinned memory engine is not installed or does not match its verified entry.'
  );
}

function realRootOrNull(target: string): string | null {
  try { return realpathSync(target); }
  catch { return null; }
}

export interface MemoryEngineResolveOptions {
  /** Test seam: resolve the package.json without importing the package. */
  readonly resolvePackage?: () => string;
  readonly serverRoot?: string;
  readonly workspaceRoot?: string;
}

/**
 * Resolve the exact installed engine without importing or starting it. The
 * package must live under the Workbench workspace root or this server's own
 * node_modules; a bare global/NODE_PATH hit is not a product installation.
 */
export function resolveMemoryEngine(options: MemoryEngineResolveOptions = {}): MemoryEngine {
  try {
    const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
    const serverRoot = path.resolve(options.serverRoot ?? path.resolve(moduleDirectory, '..', '..'));
    const workspaceRoot = path.resolve(options.workspaceRoot ?? path.resolve(serverRoot, '..', '..'));
    const resolvePackage = options.resolvePackage
      ?? (() => createRequire(import.meta.url).resolve(`${MEMORY_PACKAGE_NAME}/package.json`));
    const packageFile = realpathSync(resolvePackage());
    const packageRoot = realpathSync(path.dirname(packageFile));
    const workspaceReal = realRootOrNull(workspaceRoot);
    const serverReal = realRootOrNull(serverRoot);
    const workspaceInstall = workspaceReal === null
      ? null
      : path.join(workspaceReal, 'node_modules', MEMORY_PACKAGE_NAME);
    const serverInstall = serverReal === null
      ? null
      : path.join(serverReal, 'node_modules', MEMORY_PACKAGE_NAME);
    if (packageRoot !== workspaceInstall && packageRoot !== serverInstall) throw unavailable();
    const manifest = JSON.parse(readFileSync(packageFile, 'utf8')) as {
      version?: unknown;
      bin?: Record<string, unknown>;
      engines?: { node?: unknown };
    };
    if (
      manifest.version !== MEMORY_PACKAGE_VERSION ||
      manifest.bin?.['mcp-server-memory'] !== 'dist/index.js' ||
      typeof manifest.engines?.node !== 'string' ||
      manifest.engines.node.trim() === ''
    ) {
      throw unavailable();
    }
    const nodePath = realpathSync(process.execPath);
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    if (!Number.isInteger(nodeMajor) || nodeMajor < 24) throw unavailable();
    const entryPath = realpathSync(path.join(packageRoot, 'dist', 'index.js'));
    if (!entryPath.startsWith(`${packageRoot}${path.sep}`)) throw unavailable();
    const info = statSync(entryPath);
    if (!info.isFile()) throw unavailable();
    const entrySha256 = createHash('sha256').update(readFileSync(entryPath)).digest('hex');
    if (entrySha256 !== MEMORY_ENTRY_SHA256) throw unavailable();
    return {
      name: 'server-memory',
      version: MEMORY_PACKAGE_VERSION,
      transport: 'stdio',
      nodePath,
      entryPath,
      entrySha256
    };
  } catch (error) {
    if (error instanceof MemoryConnectionError) throw error;
    throw unavailable();
  }
}
