import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  pinDirectoryIdentitySync,
  type PinnedAuthorizedRoot,
  type WorkspaceAuthorizedRoots
} from './workspace-inspector.js';

export interface WorkspaceRootRegistryOptions {
  readonly dataDir: string;
  readonly projectRoots?: readonly string[];
  readonly defaultWorkspaceDirectory?: string;
  readonly defaultHomeProjectRoot?: boolean;
  readonly persistUserWorkspaceRoots?: boolean;
  readonly strictProjectRoots?: boolean;
  /** Test seam; defaults to os.homedir(). */
  readonly homeDirectory?: string;
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

/** Reject filesystem root and symlink entries before pinning an authorized root. */
function pinSafeWorkspaceRoot(rawPath: string): PinnedAuthorizedRoot | undefined {
  const trimmed = rawPath.trim();
  if (trimmed === '') return undefined;
  const resolved = path.resolve(trimmed);
  if (resolved === path.parse(resolved).root) return undefined;
  try {
    if (lstatSync(resolved).isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  const pinned = pinDirectoryIdentitySync(resolved);
  if (
    pinned === undefined ||
    pinned.canonicalPath === path.parse(pinned.canonicalPath).root
  ) {
    return undefined;
  }
  return pinned;
}

interface PersistedRootsFile {
  readonly roots: readonly string[];
}

/**
 * Product-owned dynamic workspace authorization. Static roots are pinned once at
 * startup so replacing an authorized directory later invalidates it; user-selected
 * roots are persisted only when the host opts in and never override a strict
 * SIDERA_PROJECT_ROOT sandbox.
 */
export class WorkspaceRootRegistry {
  readonly #dataDir: string;
  readonly #persist: boolean;
  readonly #strict: boolean;
  readonly #rootsFile: string;
  readonly #staticPinned: readonly PinnedAuthorizedRoot[];
  readonly #defaultPinned: PinnedAuthorizedRoot | undefined;
  #dynamicPinned: readonly PinnedAuthorizedRoot[];

  constructor(options: WorkspaceRootRegistryOptions) {
    this.#dataDir = options.dataDir;
    this.#persist = options.persistUserWorkspaceRoots === true;
    this.#strict = options.strictProjectRoots === true;
    this.#rootsFile = path.join(options.dataDir, 'user-workspace-roots.json');

    const staticPinned: PinnedAuthorizedRoot[] = [];
    const seen = new Set<string>();
    for (const root of options.projectRoots ?? []) {
      const pinned = pinSafeWorkspaceRoot(root);
      if (pinned !== undefined && !seen.has(pinned.canonicalPath)) {
        seen.add(pinned.canonicalPath);
        staticPinned.push(pinned);
      }
    }
    if (options.defaultHomeProjectRoot === true) {
      const pinned = pinSafeWorkspaceRoot(options.homeDirectory ?? os.homedir());
      if (pinned !== undefined && !seen.has(pinned.canonicalPath)) {
        seen.add(pinned.canonicalPath);
        staticPinned.push(pinned);
      }
    }
    this.#staticPinned = staticPinned;
    this.#defaultPinned =
      options.defaultWorkspaceDirectory === undefined
        ? undefined
        : pinSafeWorkspaceRoot(options.defaultWorkspaceDirectory);
    this.#dynamicPinned =
      this.#persist && !this.#strict ? this.#readPersistedRoots(seen) : [];
  }

  #readPersistedRoots(seen: Set<string>): readonly PinnedAuthorizedRoot[] {
    if (!existsSync(this.#rootsFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.#rootsFile, 'utf8')) as unknown;
      const rawRoots =
        Array.isArray(parsed)
          ? parsed
          : typeof parsed === 'object' && parsed !== null && 'roots' in parsed
            ? (parsed as PersistedRootsFile).roots
            : [];
      if (!Array.isArray(rawRoots)) return [];
      const pinnedRoots: PinnedAuthorizedRoot[] = [];
      for (const raw of rawRoots) {
        if (typeof raw !== 'string') continue;
        const pinned = pinSafeWorkspaceRoot(raw);
        if (pinned === undefined || seen.has(pinned.canonicalPath)) continue;
        seen.add(pinned.canonicalPath);
        pinnedRoots.push(pinned);
      }
      return pinnedRoots;
    } catch {
      return [];
    }
  }

  #writePersistedRoots(): void {
    if (!this.#persist) return;
    mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${this.#rootsFile}.${process.pid}.tmp`;
    const payload = JSON.stringify(
      { roots: this.#dynamicPinned.map((root) => root.canonicalPath) },
      null,
      2
    );
    try {
      const fd = openSync(temporary, 'w', 0o600);
      try {
        writeFileSync(fd, payload, 'utf8');
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.#rootsFile);
    } catch {
      // Persistence is best-effort; the in-memory authorization remains valid.
    }
  }

  getStaticProjectRoots(): readonly string[] {
    return this.#staticPinned.map((root) => root.canonicalPath);
  }

  listAdditionalProjectRoots(): readonly string[] {
    return this.#dynamicPinned.map((root) => root.canonicalPath);
  }

  getAuthorizedRoots(): WorkspaceAuthorizedRoots {
    const explicitRoots = [...this.#staticPinned, ...this.#dynamicPinned];
    const pinnedRoots = [...explicitRoots];
    if (
      this.#defaultPinned !== undefined &&
      !pinnedRoots.some(
        (root) => root.canonicalPath === this.#defaultPinned!.canonicalPath
      )
    ) {
      pinnedRoots.push(this.#defaultPinned);
    }
    return {
      hasExplicitProjectRoots: explicitRoots.length > 0,
      explicitRoots,
      pinnedRoots
    };
  }

  /**
   * Authorize a directory picked by the user through the native picker.
   * Strict hosts only confirm membership in their existing static sandbox.
   */
  authorizePickedDirectory(rawPath: string): boolean {
    const pinned = pinSafeWorkspaceRoot(rawPath);
    if (pinned === undefined) return false;
    const canonical = pinned.canonicalPath;
    const alreadyStatic = this.#staticPinned.some((root) =>
      isWithinDirectory(root.canonicalPath, canonical)
    );
    if (this.#strict) return alreadyStatic;
    if (
      alreadyStatic ||
      this.#dynamicPinned.some((root) => root.canonicalPath === canonical)
    ) {
      return true;
    }
    this.#dynamicPinned = [...this.#dynamicPinned, pinned];
    this.#writePersistedRoots();
    return true;
  }
}
