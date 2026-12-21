import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OAR_PACKAGE_NAME = '@botiverse/oar' as const;
const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org/@botiverse/oar/latest';
const DEFAULT_TIMEOUT_MS = 4_000;

export interface OarVersionStatus {
  readonly packageName: typeof OAR_PACKAGE_NAME;
  readonly installedVersion: string | null;
  readonly latestVersion: string | null;
  readonly updateAvailable: boolean;
  readonly error?: string;
}

export interface OarVersionCheckerPort {
  check(): Promise<OarVersionStatus>;
}

export interface CreateOarVersionCheckerOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly installedPackageJsonPath?: string;
  readonly registryUrl?: string;
}

function parseSemver(version: string): readonly [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(
  left: readonly [number, number, number],
  right: readonly [number, number, number]
): number {
  for (let index = 0; index < 3; index += 1) {
    const diff = left[index]! - right[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

function findInstalledPackageJson(startDirs: readonly string[]): string | null {
  const visited = new Set<string>();
  const relative = path.join('node_modules', '@botiverse', 'oar', 'package.json');
  for (const start of startDirs) {
    let current = path.resolve(start);
    for (let depth = 0; depth < 14; depth += 1) {
      if (visited.has(current)) break;
      visited.add(current);
      const candidate = path.join(current, relative);
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

export function createOarVersionChecker(
  options: CreateOarVersionCheckerOptions = {}
): OarVersionCheckerPort {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const registryUrl = options.registryUrl ?? DEFAULT_REGISTRY_URL;

  return {
    async check(): Promise<OarVersionStatus> {
      let installedVersion: string | null = null;
      try {
        const packageJsonPath = options.installedPackageJsonPath
          ? path.resolve(options.installedPackageJsonPath)
          : findInstalledPackageJson([
              options.cwd ?? process.cwd(),
              path.dirname(fileURLToPath(import.meta.url))
            ]);
        if (packageJsonPath) {
          const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
            readonly version?: unknown;
          };
          if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
            installedVersion = parsed.version.trim();
          }
        }
      } catch {
        // Graceful degradation: installed version stays unknown.
      }

      let latestVersion: string | null = null;
      let error: string | undefined;
      try {
        const response = await fetch(registryUrl, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) {
          throw new Error(`Registry responded with HTTP ${response.status}`);
        }
        const payload = (await response.json()) as { readonly version?: unknown };
        if (typeof payload.version === 'string' && payload.version.trim().length > 0) {
          latestVersion = payload.version.trim();
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      const installedParsed = installedVersion ? parseSemver(installedVersion) : null;
      const latestParsed = latestVersion ? parseSemver(latestVersion) : null;
      const updateAvailable =
        installedParsed !== null && latestParsed !== null
          ? compareSemver(latestParsed, installedParsed) > 0
          : false;

      return {
        packageName: OAR_PACKAGE_NAME,
        installedVersion,
        latestVersion,
        updateAvailable,
        ...(error !== undefined ? { error } : {})
      };
    }
  };
}
