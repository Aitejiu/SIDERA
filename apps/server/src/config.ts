import { realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4519;

function stripBrackets(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

function isIpv4Loopback(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

/**
 * Strict local host check for configuration and request headers. A DNS name
 * such as 127.attacker.example is not loopback; wildcard binds are excluded.
 */
export function isLoopbackHost(value: string): boolean {
  const host = stripBrackets(value.trim().toLowerCase());
  return host === 'localhost' || host === '::1' || isIpv4Loopback(host);
}

/**
 * Allowed bind hosts when remote access is explicitly enabled: loopback hosts,
 * wildcards ('0.0.0.0', '::'), and valid IPv4/IPv6 literals (no DNS names).
 */
export function isAllowedRemoteBindHost(value: string): boolean {
  const host = stripBrackets(value.trim().toLowerCase());
  return isLoopbackHost(host) || isIP(host) !== 0;
}

export function normalizePeerAddress(value: string | undefined): string {
  const address = value?.trim().toLowerCase() ?? '';
  if (address.startsWith('::ffff:')) return address.slice('::ffff:'.length);
  return stripBrackets(address);
}

export function isLoopbackPeer(value: string | undefined): boolean {
  const address = normalizePeerAddress(value);
  return address === '::1' || isIpv4Loopback(address);
}

export interface LocalRequestBoundaryError {
  readonly code: 'forbidden_peer' | 'forbidden_host' | 'forbidden_origin';
  readonly message: string;
}

/** Shared local-request boundary used by writes and the root-suggestion GET. */
export function localRequestBoundaryError(input: {
  readonly hostname: string;
  readonly origin: string | undefined;
  readonly remoteAddress: string | undefined;
}): LocalRequestBoundaryError | null {
  if (!isLoopbackPeer(input.remoteAddress)) {
    return {
      code: 'forbidden_peer',
      message: 'Requests are limited to a loopback socket peer.'
    };
  }
  if (!isLoopbackHost(input.hostname)) {
    return {
      code: 'forbidden_host',
      message: 'Requests are limited to a loopback Host header.'
    };
  }
  if (input.origin !== undefined) {
    try {
      if (!isLoopbackHost(new URL(input.origin).hostname)) {
        return { code: 'forbidden_origin', message: 'Cross-site requests are rejected.' };
      }
    } catch {
      return {
        code: 'forbidden_origin',
        message: 'The Origin header is not a valid local origin.'
      };
    }
  }
  return null;
}

export class SideraConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SideraConfigError';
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
  const override = env.SIDERA_DATA_DIR?.trim();
  if (override) return path.resolve(override);

  const platform = options.platform ?? process.platform;
  const home = options.homeDirectory ?? os.homedir();

  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'SIDERA');
  }

  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) return path.join(xdgDataHome, 'sidera');
  return path.join(home, '.local', 'share', 'sidera');
}

export interface ServerConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly webDistDir: string;
  /** Explicit host-approved roots whose project text may be referenced. */
  readonly projectRoots: readonly string[];
  /** Opt-in disclosure of configured roots in the composer; default off. */
  readonly showProjectRootsInComposer: boolean;
  /** Optional explicit path to the isolated Herdr Core CLI (`hc`). */
  readonly herdrCorePath?: string;
  /** Whether remote device-pairing access and non-loopback binds were explicitly enabled. */
  readonly remoteAccessEnabled: boolean;
  /** Optional federation Hub URL to automatically connect this node's uplink to. */
  readonly hubUrl?: string;
  /** Optional one-time federation enrollment token paired with hubUrl. */
  readonly hubEnrollToken?: string;
}

function projectRoot(value: string): string {
  if (!path.isAbsolute(value)) {
    throw new SideraConfigError(
      `SIDERA_PROJECT_ROOT must be an absolute directory, received '${value}'.`
    );
  }
  try {
    const resolved = realpathSync(value);
    if (!statSync(resolved).isDirectory()) {
      throw new SideraConfigError(
        `SIDERA_PROJECT_ROOT must be a directory, received '${value}'.`
      );
    }
    return resolved;
  } catch (error) {
    if (error instanceof SideraConfigError) throw error;
    throw new SideraConfigError(
      `SIDERA_PROJECT_ROOT must be an existing directory, received '${value}'.`
    );
  }
}

export function resolveWebDistDir(): string {
  const redesign = fileURLToPath(new URL('../../../ui-redesign/dist', import.meta.url));
  if (statSync(path.join(redesign, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
    return redesign;
  }
  return fileURLToPath(new URL('../../web/dist', import.meta.url));
}

export interface ResolveServerConfigOverrides {
  readonly host?: string;
  readonly port?: number;
  readonly dataDir?: string;
  readonly allowRemoteHost?: boolean;
  readonly hubUrl?: string;
  readonly hubEnrollToken?: string;
}

function validateHubUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SideraConfigError(`SIDERA_HUB_URL must be a valid HTTP/HTTPS URL, received '${raw}'.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SideraConfigError(`SIDERA_HUB_URL must use http or https, received '${raw}'.`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SideraConfigError('SIDERA_HUB_URL must not contain embedded credentials.');
  }
  const normalized = parsed.toString();
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

export function resolveServerConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveDataDirOptions = {},
  overrides: ResolveServerConfigOverrides = {}
): ServerConfig {
  const remoteAccessEnabled =
    overrides.allowRemoteHost === true || env.SIDERA_REMOTE_ACCESS === '1';
  const rawHost = overrides.host?.trim() || env.SIDERA_HOST?.trim() || DEFAULT_HOST;
  const host = stripBrackets(rawHost);
  if (!remoteAccessEnabled && !isLoopbackHost(host)) {
    throw new SideraConfigError(
      "SIDERA_HOST must be 'localhost', a 127/8 loopback IPv4 address, or '::1'; wildcard, DNS and non-loopback addresses are not supported."
    );
  }
  if (remoteAccessEnabled && !isAllowedRemoteBindHost(host)) {
    throw new SideraConfigError(
      "SIDERA_HOST must be a loopback host, wildcard ('0.0.0.0' or '::'), or a valid IPv4/IPv6 literal when remote access is enabled; DNS hostnames are not supported."
    );
  }
  const rawPort = env.SIDERA_PORT?.trim();
  const port =
    overrides.port !== undefined
      ? overrides.port
      : rawPort === undefined || rawPort === ''
        ? DEFAULT_PORT
        : Number(rawPort);

  const minPort = overrides.port !== undefined ? 0 : 1;
  if (!Number.isInteger(port) || port < minPort || port > 65_535) {
    throw new SideraConfigError(
      `SIDERA_PORT must be an integer between ${minPort} and 65535, received '${overrides.port ?? rawPort}'.`
    );
  }

  const webDistDir = env.SIDERA_WEB_DIST?.trim()
    ? path.resolve(env.SIDERA_WEB_DIST)
    : resolveWebDistDir();
  const rawProjectRoot = env.SIDERA_PROJECT_ROOT?.trim();
  const showProjectRootsInComposer =
    env.SIDERA_SHOW_PROJECT_ROOTS_IN_COMPOSER === '1';
  const rawHerdrCorePath = env.SIDERA_HERDR_CORE_PATH?.trim();
  if (rawHerdrCorePath && !path.isAbsolute(rawHerdrCorePath)) {
    throw new SideraConfigError(
      `SIDERA_HERDR_CORE_PATH must be an absolute path, received '${rawHerdrCorePath}'.`
    );
  }

  const dataDir =
    overrides.dataDir !== undefined && overrides.dataDir.trim() !== ''
      ? path.resolve(overrides.dataDir.trim())
      : resolveDataDir(env, options);

  const rawHubUrl = overrides.hubUrl?.trim() || env.SIDERA_HUB_URL?.trim();
  const hubUrl = rawHubUrl ? validateHubUrl(rawHubUrl) : undefined;
  const rawHubEnrollToken =
    overrides.hubEnrollToken?.trim() || env.SIDERA_HUB_ENROLL_TOKEN?.trim();
  const hubEnrollToken = rawHubEnrollToken ? rawHubEnrollToken : undefined;

  return {
    dataDir,
    host,
    port,
    webDistDir,
    projectRoots: rawProjectRoot ? [projectRoot(rawProjectRoot)] : [],
    showProjectRootsInComposer,
    remoteAccessEnabled,
    ...(rawHerdrCorePath ? { herdrCorePath: path.resolve(rawHerdrCorePath) } : {}),
    ...(hubUrl === undefined ? {} : { hubUrl }),
    ...(hubEnrollToken === undefined ? {} : { hubEnrollToken })
  };
}
