import fs from 'node:fs';
import path from 'node:path';

export interface AllowedWorkspaceRootsPort {
  registerRoot(rootPath: string): string;
  listRoots(): readonly string[];
  isAllowedRoot(rootAbs: string): boolean;
  isPathAllowed(pathAbs: string): boolean;
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

export function createAllowedWorkspaceRoots(): AllowedWorkspaceRootsPort {
  const roots = new Set<string>();
  const realRoots = new Set<string>();

  const realOrResolved = (value: string): string => {
    try {
      return fs.realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };

  return {
    registerRoot(rootPath: string): string {
      if (
        typeof rootPath !== 'string' ||
        rootPath.trim().length === 0 ||
        rootPath.includes('\0')
      ) {
        return '';
      }
      const resolved = path.resolve(rootPath);
      roots.add(resolved);
      realRoots.add(realOrResolved(resolved));
      return resolved;
    },

    listRoots(): readonly string[] {
      return [...roots].sort((a, b) => a.localeCompare(b));
    },

    isAllowedRoot(rootAbs: string): boolean {
      if (
        typeof rootAbs !== 'string' ||
        rootAbs.trim().length === 0 ||
        rootAbs.includes('\0')
      ) {
        return false;
      }
      const resolved = path.resolve(rootAbs);
      for (const root of roots) {
        if (isInside(resolved, root)) return true;
      }
      return false;
    },

    isPathAllowed(pathAbs: string): boolean {
      if (
        typeof pathAbs !== 'string' ||
        pathAbs.trim().length === 0 ||
        pathAbs.includes('\0')
      ) {
        return false;
      }
      const resolved = path.resolve(pathAbs);
      const real = realOrResolved(pathAbs);
      for (const root of roots) {
        if (isInside(resolved, root) || isInside(real, root)) return true;
      }
      for (const root of realRoots) {
        if (isInside(resolved, root) || isInside(real, root)) return true;
      }
      return false;
    }
  };
}
