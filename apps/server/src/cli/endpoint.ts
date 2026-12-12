import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isLoopbackHost } from '../config.js';

export interface RuntimeEndpointMetadata {
  readonly service: string;
  readonly version: string;
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly baseUrl: string;
  readonly dataDir: string;
  readonly startedAt: string;
  readonly localCliToken: string;
  readonly workspaceRoot?: string;
  readonly cliBinDir: string;
  readonly serverEntrypoint: string;
}

export interface RuntimeEndpointWriteOptions {
  readonly service?: string;
  readonly version?: string;
  readonly dataDir: string;
  readonly pid: number;
  readonly host?: string;
  readonly port?: number;
  readonly baseUrl: string;
  readonly localCliToken: string;
  readonly startedAt: string;
  readonly workspaceRoot?: string;
  readonly serverEntrypoint?: string;
}

export function runtimeEndpointPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'runtime-endpoint.json');
}

export function cliBinDirPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'cli-bin');
}

export function cliWrapperPath(dataDir: string): string {
  return path.join(cliBinDirPath(dataDir), 'sidera');
}

export function isLoopbackHttpUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.port === '') return false;
  return isLoopbackHost(parsed.hostname);
}

export function quotePosixShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveServerEntrypoint(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(selfDir) === 'cli') {
    const parent = path.dirname(selfDir);
    if (path.basename(parent) === 'dist') {
      return path.join(parent, 'main.js');
    }
    const distCandidate = path.resolve(parent, '../dist/main.js');
    if (existsSync(distCandidate)) {
      return distCandidate;
    }
    const tsCandidate = path.join(parent, 'main.ts');
    if (existsSync(tsCandidate)) {
      return tsCandidate;
    }
  }
  return path.resolve(selfDir, '../main.js');
}

export function assertNoSymlinkAtPath(targetPath: string, label: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label}: ${targetPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
}

export function ensureSecureDirectory(dirPath: string, mode: number, label: string): string {
  const resolved = path.resolve(dirPath);
  assertNoSymlinkAtPath(resolved, label);
  mkdirSync(resolved, { recursive: true, mode });
  const st = lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Expected regular non-symlink directory for ${label}: ${resolved}`);
  }
  try {
    chmodSync(resolved, mode);
  } catch {
    // Ignore permission normalization failure if filesystem disallows chmod.
  }
  return resolved;
}

function writeAtomicSecureFile(
  filePath: string,
  content: string,
  mode: number,
  label: string
): void {
  assertNoSymlinkAtPath(filePath, label);
  const dir = path.dirname(filePath);
  const tmpName = `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    chmodSync(tmpPath, mode);
    assertNoSymlinkAtPath(filePath, label);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, mode);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

export function writeRuntimeEndpointArtifacts(options: RuntimeEndpointWriteOptions): {
  readonly endpointPath: string;
  readonly cliBinDir: string;
  readonly cliWrapperPath: string;
  readonly metadata: RuntimeEndpointMetadata;
} {
  if (!isLoopbackHttpUrl(options.baseUrl)) {
    throw new Error(`Refusing non-loopback runtime baseUrl: ${options.baseUrl}`);
  }
  const dataDir = ensureSecureDirectory(options.dataDir, 0o700, 'dataDir');
  const cliBinDir = ensureSecureDirectory(cliBinDirPath(dataDir), 0o700, 'cli-bin');
  const wrapperPath = cliWrapperPath(dataDir);
  const endpointPath = runtimeEndpointPath(dataDir);
  const serverEntrypoint = options.serverEntrypoint ?? resolveServerEntrypoint();
  const parsedUrl = new URL(options.baseUrl);
  const rawHostname = parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
    ? parsedUrl.hostname.slice(1, -1)
    : parsedUrl.hostname;
  const host = options.host ?? rawHostname;
  const port = options.port ?? Number(parsedUrl.port);

  const wrapperScript = [
    '#!/bin/sh',
    `exec ${quotePosixShell(process.execPath)} ${quotePosixShell(serverEntrypoint)} "$@"`,
    ''
  ].join('\n');
  writeAtomicSecureFile(wrapperPath, wrapperScript, 0o755, 'cli-bin/sidera');

  const metadata: RuntimeEndpointMetadata = {
    service: options.service ?? 'sidera',
    version: options.version ?? '0.1.0',
    pid: options.pid,
    host,
    port,
    url: options.baseUrl,
    baseUrl: options.baseUrl,
    dataDir,
    startedAt: options.startedAt,
    localCliToken: options.localCliToken,
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    cliBinDir,
    serverEntrypoint
  };
  writeAtomicSecureFile(
    endpointPath,
    `${JSON.stringify(metadata, null, 2)}\n`,
    0o600,
    'runtime-endpoint.json'
  );

  return { endpointPath, cliBinDir, cliWrapperPath: wrapperPath, metadata };
}

export function readRuntimeEndpoint(dataDir: string): RuntimeEndpointMetadata | undefined {
  const resolvedDataDir = path.resolve(dataDir);
  const endpointPath = runtimeEndpointPath(resolvedDataDir);
  try {
    const dirStat = lstatSync(resolvedDataDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
    const fileStat = lstatSync(endpointPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return undefined;
    if (process.platform !== 'win32' && (fileStat.mode & 0o077) !== 0) {
      return undefined;
    }
    const raw = readFileSync(endpointPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const rawUrl =
      typeof record.url === 'string'
        ? record.url
        : typeof record.baseUrl === 'string'
          ? record.baseUrl
          : undefined;
    if (
      typeof record.pid !== 'number' ||
      !Number.isInteger(record.pid) ||
      record.pid <= 0 ||
      rawUrl === undefined ||
      !isLoopbackHttpUrl(rawUrl) ||
      typeof record.localCliToken !== 'string' ||
      record.localCliToken.trim() === '' ||
      typeof record.startedAt !== 'string' ||
      typeof record.cliBinDir !== 'string' ||
      typeof record.serverEntrypoint !== 'string'
    ) {
      return undefined;
    }
    const parsedUrl = new URL(rawUrl);
    const derivedHost = parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
      ? parsedUrl.hostname.slice(1, -1)
      : parsedUrl.hostname;
    const host = typeof record.host === 'string' && record.host !== '' ? record.host : derivedHost;
    const port =
      typeof record.port === 'number' && Number.isInteger(record.port) && record.port > 0
        ? record.port
        : Number(parsedUrl.port);
    return {
      service: typeof record.service === 'string' && record.service !== '' ? record.service : 'sidera',
      version: typeof record.version === 'string' && record.version !== '' ? record.version : '0.1.0',
      pid: record.pid,
      host,
      port,
      url: rawUrl,
      baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl : rawUrl,
      dataDir: typeof record.dataDir === 'string' && record.dataDir !== '' ? record.dataDir : resolvedDataDir,
      startedAt: record.startedAt,
      localCliToken: record.localCliToken,
      ...(typeof record.workspaceRoot === 'string'
        ? { workspaceRoot: record.workspaceRoot }
        : {}),
      cliBinDir: record.cliBinDir,
      serverEntrypoint: record.serverEntrypoint
    };
  } catch {
    return undefined;
  }
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function safeRemoveRuntimeEndpoint(
  dataDir: string,
  expected: { readonly pid: number; readonly localCliToken: string }
): boolean {
  const endpointPath = runtimeEndpointPath(dataDir);
  try {
    const fileStat = lstatSync(endpointPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
    const raw = readFileSync(endpointPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    if (record.pid !== expected.pid || typeof record.localCliToken !== 'string') {
      return false;
    }
    if (!timingSafeStringEqual(record.localCliToken, expected.localCliToken)) {
      return false;
    }
    unlinkSync(endpointPath);
    return true;
  } catch {
    return false;
  }
}
