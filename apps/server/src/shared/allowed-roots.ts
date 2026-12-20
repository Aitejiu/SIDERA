import path from 'node:path';

export interface AllowedWorkspaceRootsPort {
  registerRoot(rootPath: string): string;
  listRoots(): readonly string[];
  isAllowedRoot(rootAbs: string): boolean;
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

export function createAllowedWorkspaceRoots(): AllowedWorkspaceRootsPort {
  const roots = new Set<string>();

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
    }
  };
}
