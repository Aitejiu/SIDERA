import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';

export interface DaemonInfo {
  readonly version: 1;
  readonly baseUrl: string;
  readonly cliToken: string;
  readonly dataDir: string;
  readonly updatedAt: string;
}

export function daemonInfoPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'l4', 'daemon.json');
}

export function cliShimPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'l4', 'bin-shims', 'sidera');
}

export function writeDaemonInfo(
  dataDir: string,
  info: { readonly baseUrl: string; readonly cliToken: string }
): DaemonInfo {
  const resolved = path.resolve(dataDir);
  const payload: DaemonInfo = {
    version: 1,
    baseUrl: info.baseUrl,
    cliToken: info.cliToken,
    dataDir: resolved,
    updatedAt: new Date().toISOString()
  };
  writeJsonAtomic0600(daemonInfoPath(resolved), payload);
  return payload;
}

export function readDaemonInfo(dataDir: string): DaemonInfo | null {
  const raw = readJsonFile<Partial<DaemonInfo> | null>(daemonInfoPath(dataDir), null);
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.baseUrl !== 'string' || typeof raw.cliToken !== 'string') return null;
  return {
    version: 1,
    baseUrl: raw.baseUrl,
    cliToken: raw.cliToken,
    dataDir: typeof raw.dataDir === 'string' ? raw.dataDir : path.resolve(dataDir),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString()
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Generates the executable `sidera` CLI shim inside `${dataDir}/l4/bin-shims`.
 * The shim invokes the built `dist/cli-bin.js` when available, otherwise falls
 * back to running the TypeScript source through the workspace `tsx` loader.
 */
export function installCliShim(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  const shim = cliShimPath(resolved);
  const shimsDir = path.dirname(shim);
  fs.mkdirSync(shimsDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(shimsDir, 0o700);
  } catch {
    // Best-effort mode enforcement.
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const serverRoot = path.resolve(moduleDir, '..', '..');
  const distCli = path.join(serverRoot, 'dist', 'cli-bin.js');
  const srcCli = path.join(serverRoot, 'src', 'cli-bin.ts');
  const repoRoot = path.resolve(serverRoot, '..', '..');
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  let execLine: string;
  if (fs.existsSync(distCli)) {
    execLine = `exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(distCli)} "$@"`;
  } else if (fs.existsSync(tsxCli) && fs.existsSync(srcCli)) {
    execLine = `exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(tsxCli)} ${shellSingleQuote(srcCli)} "$@"`;
  } else {
    execLine = `exec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(distCli)} "$@"`;
  }
  const content = `#!/bin/sh\nset -eu\n${execLine}\n`;
  fs.writeFileSync(shim, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(shim, 0o755);
  return shim;
}
