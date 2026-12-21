import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wrapCommandWithSandboxLinux, cleanupBwrapMountPoints } from '@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js';
import { wrapCommandWithSandboxMacOS } from '@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js';
import type { FsWriteRestrictionConfig } from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-schemas.js';

export interface SandboxWrapRequest {
  /** Shell command to run inside the OS sandbox. */
  readonly command: string;
  readonly cwd: string;
  readonly profileDir: string;
  readonly additionalDirectories?: readonly string[];
  readonly writablePaths?: readonly string[];
}

export interface SandboxPort {
  wrapCommand(request: SandboxWrapRequest): Promise<string>;
  cleanup(): void;
}

function addUnique(target: string[], seen: Set<string>, value: string): void {
  if (!value || seen.has(value)) return;
  seen.add(value);
  target.push(value);
}

/**
 * Returns the path spelling itself plus the spelling after resolving symlinks
 * in its deepest existing ancestor (so `/tmp/x` also covers `/private/tmp/x`).
 */
function pathSpellings(inputPath: string): string[] {
  const absolute = path.resolve(inputPath);
  const spellings = [absolute];
  let current = absolute;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      const resolved = tail.length > 0 ? path.join(real, ...tail.slice().reverse()) : real;
      spellings.push(resolved);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') break;
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return spellings;
}

function isSameOrWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function buildWriteConfig(request: SandboxWrapRequest): FsWriteRestrictionConfig {
  const writablePaths = (request.writablePaths ?? []).map((entry) =>
    path.resolve(request.cwd, entry)
  );
  const denyRoots = [
    request.cwd,
    ...(request.additionalDirectories ?? []).map((entry) => path.resolve(request.cwd, entry))
  ];
  const denySpellingsByRoot = denyRoots.map((root) => pathSpellings(root));
  const hasWritableChild = denyRoots.map((root) =>
    writablePaths.some((writable) => writable !== root && isSameOrWithin(writable, root))
  );
  const flaggedDenySpellings = denySpellingsByRoot.flatMap((spellings, index) =>
    hasWritableChild[index] ? spellings : []
  );

  const allowRoots = [
    request.profileDir,
    path.dirname(request.profileDir),
    '/tmp',
    '/private/tmp',
    os.tmpdir(),
    '/dev/null',
    '/dev/tty',
    '/dev/ptmx',
    ...writablePaths
  ];

  const allowOnly: string[] = [];
  const allowSeen = new Set<string>();
  for (const root of allowRoots) {
    for (const spelling of pathSpellings(root)) {
      // When an explicit writable path lives inside a denied workspace, the
      // allow-only default must enforce that workspace boundary instead of a
      // broad ancestor allow root or a deny that would shadow the writable child.
      if (
        flaggedDenySpellings.some((denySpelling) => isSameOrWithin(denySpelling, spelling))
      ) {
        continue;
      }
      addUnique(allowOnly, allowSeen, spelling);
    }
  }

  const explicitWritableSpellings = writablePaths.flatMap((entry) => pathSpellings(entry));
  const denyWithinAllow: string[] = [];
  const denySeen = new Set<string>();
  denyRoots.forEach((_root, index) => {
    if (hasWritableChild[index]) {
      return;
    }
    for (const spelling of denySpellingsByRoot[index] ?? []) {
      if (explicitWritableSpellings.some((writable) => isSameOrWithin(spelling, writable))) {
        continue;
      }
      addUnique(denyWithinAllow, denySeen, spelling);
    }
  });

  return {
    allowOnly,
    denyWithinAllow,
    literalDenyWithinAllow: [...denyWithinAllow]
  };
}

function createDefaultSandboxPort(): SandboxPort {
  return {
    async wrapCommand(request: SandboxWrapRequest): Promise<string> {
      const writeConfig = buildWriteConfig(request);
      if (process.platform === 'darwin') {
        return wrapCommandWithSandboxMacOS({
          command: request.command,
          needsNetworkRestriction: false,
          allowAllUnixSockets: true,
          allowLocalBinding: true,
          allowPty: true,
          readConfig: undefined,
          writeConfig
        });
      }
      if (process.platform === 'linux') {
        return wrapCommandWithSandboxLinux({
          command: request.command,
          needsNetworkRestriction: false,
          allowAllUnixSockets: true,
          readConfig: undefined,
          writeConfig
        });
      }
      throw new Error(`OS read-only sandbox is not supported on platform "${process.platform}"`);
    },

    cleanup(): void {
      if (process.platform === 'linux') {
        cleanupBwrapMountPoints();
      }
    }
  };
}

export function createOsSandboxAdapter(): SandboxPort {
  return createDefaultSandboxPort();
}

export const osSandboxAdapter: SandboxPort = createDefaultSandboxPort();
