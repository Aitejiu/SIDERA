import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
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
  readonly creators?: Readonly<Record<string, string>>;
}

/**
 * Product-owned dynamic workspace authorization. Static roots are pinned once at
 * startup so replacing an authorized directory later invalidates it; user-selected
 * roots are persisted only when the host opts in and never override a strict
 * SIDERA_PROJECT_ROOT sandbox. Managed worktree roots are persisted separately in
 * `managed-worktree-roots.json` (0o600) only when `strictProjectRoots` is false.
 */
export class WorkspaceRootRegistry {
  readonly #dataDir: string;
  readonly #persist: boolean;
  readonly #strict: boolean;
  readonly #rootsFile: string;
  readonly #managedRootsFile: string;
  readonly #staticPinned: readonly PinnedAuthorizedRoot[];
  readonly #defaultPinned: PinnedAuthorizedRoot | undefined;
  #dynamicPinned: readonly PinnedAuthorizedRoot[];
  #managedPinned: readonly PinnedAuthorizedRoot[];
  readonly #managedCreators = new Map<string, string>();

  constructor(options: WorkspaceRootRegistryOptions) {
    this.#dataDir = options.dataDir;
    this.#persist = options.persistUserWorkspaceRoots === true;
    this.#strict = options.strictProjectRoots === true;
    this.#rootsFile = path.join(options.dataDir, 'user-workspace-roots.json');
    this.#managedRootsFile = path.join(options.dataDir, 'managed-worktree-roots.json');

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
      this.#persist && !this.#strict ? this.#readRootsFromFile(this.#rootsFile, seen).roots : [];

    if (!this.#strict) {
      const managedSeen = new Set<string>(seen);
      for (const dyn of this.#dynamicPinned) managedSeen.add(dyn.canonicalPath);
      const managed = this.#readRootsFromFile(this.#managedRootsFile, managedSeen);
      this.#managedPinned = managed.roots;
      for (const [rootPath, creator] of Object.entries(managed.creators)) {
        this.#managedCreators.set(rootPath, creator);
      }
    } else {
      this.#managedPinned = [];
    }
  }

  #readRootsFromFile(
    filePath: string,
    seen: Set<string>
  ): {
    readonly roots: readonly PinnedAuthorizedRoot[];
    readonly creators: Readonly<Record<string, string>>;
  } {
    if (!existsSync(filePath)) return { roots: [], creators: {} };
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return { roots: [], creators: {} };
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      const rawRoots = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' && parsed !== null && 'roots' in parsed
          ? (parsed as PersistedRootsFile).roots
          : [];
      if (!Array.isArray(rawRoots)) return { roots: [], creators: {} };
      const rawCreators =
        typeof parsed === 'object' &&
        parsed !== null &&
        'creators' in parsed &&
        typeof (parsed as PersistedRootsFile).creators === 'object' &&
        (parsed as PersistedRootsFile).creators !== null
          ? (parsed as PersistedRootsFile).creators!
          : {};
      const pinnedRoots: PinnedAuthorizedRoot[] = [];
      const creators: Record<string, string> = {};
      for (const raw of rawRoots) {
        if (typeof raw !== 'string') continue;
        const pinned = pinSafeWorkspaceRoot(raw);
        if (pinned === undefined || seen.has(pinned.canonicalPath)) continue;
        seen.add(pinned.canonicalPath);
        pinnedRoots.push(pinned);
        const creator = rawCreators[pinned.canonicalPath] ?? rawCreators[raw];
        if (typeof creator === 'string' && creator.trim() !== '') {
          creators[pinned.canonicalPath] = creator.trim();
        }
      }
      return { roots: pinnedRoots, creators };
    } catch {
      return { roots: [], creators: {} };
    }
  }

  #writeRootsFileAtomic(filePath: string, payloadObj: PersistedRootsFile): void {
    mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(payloadObj, null, 2);
    try {
      const fd = openSync(temporary, 'w', 0o600);
      try {
        writeFileSync(fd, payload, 'utf8');
      } finally {
        closeSync(fd);
      }
      if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
        throw new Error('Refusing to overwrite symlink roots file.');
      }
      renameSync(temporary, filePath);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  #writePersistedRoots(): void {
    if (!this.#persist) return;
    this.#writeRootsFileAtomic(this.#rootsFile, {
      roots: this.#dynamicPinned.map((root) => root.canonicalPath)
    });
  }

  #writeManagedRoots(): void {
    if (this.#strict) return;
    const creators: Record<string, string> = {};
    for (const root of this.#managedPinned) {
      const creator = this.#managedCreators.get(root.canonicalPath);
      if (creator !== undefined) {
        creators[root.canonicalPath] = creator;
      }
    }
    this.#writeRootsFileAtomic(this.#managedRootsFile, {
      roots: this.#managedPinned.map((root) => root.canonicalPath),
      ...(Object.keys(creators).length === 0 ? {} : { creators })
    });
  }

  get isStrictProjectRoots(): boolean {
    return this.#strict;
  }

  getStaticPinnedRoots(): readonly PinnedAuthorizedRoot[] {
    return this.#staticPinned;
  }

  getStaticProjectRoots(): readonly string[] {
    return this.#staticPinned.map((root) => root.canonicalPath);
  }

  listAdditionalProjectRoots(): readonly string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const root of [...this.#dynamicPinned, ...this.#managedPinned]) {
      if (!seen.has(root.canonicalPath)) {
        seen.add(root.canonicalPath);
        out.push(root.canonicalPath);
      }
    }
    return out;
  }

  getAuthorizedRoots(): WorkspaceAuthorizedRoots {
    const explicitRoots = [...this.#staticPinned, ...this.#dynamicPinned];
    const pinnedRoots = [...explicitRoots];
    for (const extra of [
      ...(this.#defaultPinned === undefined ? [] : [this.#defaultPinned]),
      ...this.#managedPinned
    ]) {
      if (!pinnedRoots.some((root) => root.canonicalPath === extra.canonicalPath)) {
        pinnedRoots.push(extra);
      }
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

  authorizeManagedWorktree(rawPath: string, createdByChatId?: string): PinnedAuthorizedRoot | undefined {
    const pinned = pinSafeWorkspaceRoot(rawPath);
    if (pinned === undefined) return undefined;
    const canonical = pinned.canonicalPath;
    const insideStatic = this.#staticPinned.some((root) =>
      isWithinDirectory(root.canonicalPath, canonical)
    );
    if (this.#strict) {
      return insideStatic ? pinned : undefined;
    }
    if (createdByChatId !== undefined && createdByChatId.trim() !== '') {
      this.#managedCreators.set(canonical, createdByChatId.trim());
    }
    const existing = this.#managedPinned.find((root) => root.canonicalPath === canonical);
    if (existing !== undefined) {
      if (createdByChatId !== undefined) this.#writeManagedRoots();
      return existing;
    }
    this.#managedPinned = [...this.#managedPinned, pinned];
    this.#writeManagedRoots();
    return pinned;
  }

  revokeManagedWorktree(rawPath: string): boolean {
    const resolved = path.resolve(rawPath);
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      // Directory may already be removed by `git worktree remove`.
    }
    const hadPinned = this.#managedPinned.some(
      (root) => root.canonicalPath === canonical || root.resolvedPath === resolved || root.canonicalPath === resolved
    );
    const hadCreator = this.#managedCreators.delete(canonical) || this.#managedCreators.delete(resolved);
    if (!hadPinned && !hadCreator) return false;
    this.#managedPinned = this.#managedPinned.filter(
      (root) => root.canonicalPath !== canonical && root.resolvedPath !== resolved && root.canonicalPath !== resolved
    );
    this.#writeManagedRoots();
    return true;
  }

  isManagedWorktree(rawPath: string): boolean {
    const resolved = path.resolve(rawPath);
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      // ignore missing path
    }
    return this.#managedPinned.some(
      (root) => root.canonicalPath === canonical || root.canonicalPath === resolved || root.resolvedPath === resolved
    );
  }

  getManagedWorktreeCreator(rawPath: string): string | undefined {
    const resolved = path.resolve(rawPath);
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      // ignore
    }
    return this.#managedCreators.get(canonical) ?? this.#managedCreators.get(resolved);
  }
}
