import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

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

/**
 * Resolve the exact installed engine without importing or starting it. The
 * package is a server production dependency; no npx/global/cache path is used.
 */
export function resolveMemoryEngine(): MemoryEngine {
  try {
    const require = createRequire(import.meta.url);
    const packageFile = require.resolve(`${MEMORY_PACKAGE_NAME}/package.json`);
    const packageRoot = path.dirname(packageFile);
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
