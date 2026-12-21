import fs from 'node:fs';
import path from 'node:path';
import {
  BRANCH_POLICIES,
  type BranchPolicy,
  type ProjectConventions,
  type StoredTaskSpace
} from './types.js';

export const DETECTED_DOCUMENT_NAMES = [
  'ARCHITECTURE.md',
  'AGENTS.md',
  'REVIEW.md',
  'README.md',
  'CLAUDE.md'
] as const;

export function readGitHeadBranchSync(projectPath: string): string | null {
  const dotGit = path.join(projectPath, '.git');
  let gitDir: string | null = null;
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) gitDir = dotGit;
    else if (stat.isFile()) {
      const raw = fs.readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/m.exec(raw);
      if (match?.[1]) gitDir = path.resolve(projectPath, match[1].trim());
    }
  } catch {
    return null;
  }
  if (!gitDir) return null;
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (refMatch?.[1]) return refMatch[1].trim();
  } catch {
    return null;
  }
  return null;
}

export function detectProjectDocuments(projectPath: string): string[] {
  const found: string[] = [];
  for (const name of DETECTED_DOCUMENT_NAMES) {
    try {
      const stat = fs.statSync(path.join(projectPath, name));
      if (stat.isFile()) found.push(name);
    } catch {
      // Missing document is normal.
    }
  }
  return found;
}

export function createDefaultConventions(projectPath: string): ProjectConventions {
  const now = new Date().toISOString();
  const baseBranch = readGitHeadBranchSync(projectPath) ?? 'main';
  const documents = detectProjectDocuments(projectPath);
  return {
    branchPolicy: 'verify_then_merge',
    baseBranch,
    branchPrefix: 'feat/',
    protectedPaths: [],
    verificationCommands: [],
    reviewPolicy: 'readonly_review',
    documents,
    detectedDocuments: [...documents],
    updatedAt: now
  };
}

export function normalizeConventions(
  raw: Partial<ProjectConventions> | undefined,
  projectPath: string
): ProjectConventions {
  const fallback = createDefaultConventions(projectPath);
  const detected = detectProjectDocuments(projectPath);
  const branchPolicy: BranchPolicy =
    raw?.branchPolicy !== undefined &&
    (BRANCH_POLICIES as readonly string[]).includes(raw.branchPolicy)
      ? (raw.branchPolicy as BranchPolicy)
      : fallback.branchPolicy;
  return {
    branchPolicy,
    baseBranch:
      typeof raw?.baseBranch === 'string' && raw.baseBranch.trim().length > 0
        ? raw.baseBranch.trim()
        : fallback.baseBranch,
    branchPrefix:
      typeof raw?.branchPrefix === 'string' && raw.branchPrefix.trim().length > 0
        ? raw.branchPrefix.trim()
        : fallback.branchPrefix,
    protectedPaths: Array.isArray(raw?.protectedPaths)
      ? raw.protectedPaths.filter((entry): entry is string => typeof entry === 'string')
      : [],
    verificationCommands: Array.isArray(raw?.verificationCommands)
      ? raw.verificationCommands.filter((entry): entry is string => typeof entry === 'string')
      : [],
    reviewPolicy:
      typeof raw?.reviewPolicy === 'string' && raw.reviewPolicy.trim().length > 0
        ? raw.reviewPolicy.trim()
        : fallback.reviewPolicy,
    documents: detected,
    detectedDocuments: detected,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : fallback.updatedAt
  };
}

export function refreshDetectedDocuments(space: StoredTaskSpace): boolean {
  const detected = detectProjectDocuments(space.projectPath);
  const changed =
    detected.length !== space.conventions.documents.length ||
    detected.some((name, index) => space.conventions.documents[index] !== name);
  if (!changed) return false;
  space.conventions = {
    ...space.conventions,
    documents: detected,
    detectedDocuments: detected
  };
  return true;
}

export function applyConventionsPatch(
  current: ProjectConventions,
  patch: Record<string, unknown>
): ProjectConventions {
  const next: ProjectConventions = {
    ...current,
    protectedPaths: [...current.protectedPaths],
    verificationCommands: [...current.verificationCommands],
    documents: [...current.documents],
    detectedDocuments: [...current.detectedDocuments]
  };
  if (patch.branchPolicy !== undefined) {
    if (
      typeof patch.branchPolicy !== 'string' ||
      !(BRANCH_POLICIES as readonly string[]).includes(patch.branchPolicy)
    ) {
      throw new Error(
        'branchPolicy must be isolated_no_merge, verify_then_merge, or direct_branch'
      );
    }
    next.branchPolicy = patch.branchPolicy as BranchPolicy;
  }
  if (patch.baseBranch !== undefined) {
    if (typeof patch.baseBranch !== 'string' || patch.baseBranch.trim().length === 0) {
      throw new Error('baseBranch must be a non-empty string');
    }
    next.baseBranch = patch.baseBranch.trim();
  }
  if (patch.branchPrefix !== undefined) {
    if (typeof patch.branchPrefix !== 'string' || patch.branchPrefix.trim().length === 0) {
      throw new Error('branchPrefix must be a non-empty string');
    }
    next.branchPrefix = patch.branchPrefix.trim();
  }
  if (patch.protectedPaths !== undefined) {
    if (
      !Array.isArray(patch.protectedPaths) ||
      patch.protectedPaths.some((entry) => typeof entry !== 'string')
    ) {
      throw new Error('protectedPaths must be an array of strings');
    }
    next.protectedPaths = (patch.protectedPaths as string[])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (patch.verificationCommands !== undefined) {
    const commands = Array.isArray(patch.verificationCommands)
      ? patch.verificationCommands
      : typeof patch.verificationCommands === 'string'
        ? patch.verificationCommands.split(/\r?\n/)
        : null;
    if (commands === null || commands.some((entry) => typeof entry !== 'string')) {
      throw new Error('verificationCommands must be an array of strings');
    }
    next.verificationCommands = (commands as string[])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (patch.reviewPolicy !== undefined) {
    if (typeof patch.reviewPolicy !== 'string' || patch.reviewPolicy.trim().length === 0) {
      throw new Error('reviewPolicy must be a non-empty string');
    }
    next.reviewPolicy = patch.reviewPolicy.trim();
  }
  next.updatedAt = new Date().toISOString();
  return next;
}
