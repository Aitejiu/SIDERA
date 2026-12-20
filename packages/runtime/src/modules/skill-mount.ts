import fs from 'node:fs';
import path from 'node:path';
import {
  RuntimeMountError,
  RuntimeUnsupportedOptionError,
  type MountCanvas,
  type MountContext,
  type MountModule,
  type SkillMountEntry
} from '../contracts/index.js';

function validateSlug(slug: string): void {
  if (
    typeof slug !== 'string' ||
    slug.length === 0 ||
    slug === '.' ||
    slug.includes('\0') ||
    slug.includes('/') ||
    slug.includes('\\') ||
    slug.includes('..')
  ) {
    throw new RuntimeMountError(`Invalid skill slug: "${String(slug)}"`);
  }
}

function validateEntry(entry: SkillMountEntry, seenSlugs: Set<string>): void {
  validateSlug(entry.slug);
  if (seenSlugs.has(entry.slug)) {
    throw new RuntimeMountError(`Duplicate skill slug: "${entry.slug}"`);
  }
  seenSlugs.add(entry.slug);

  if (!entry.sourceDir || entry.sourceDir.includes('\0') || !path.isAbsolute(entry.sourceDir)) {
    throw new RuntimeMountError(`Skill "${entry.slug}" sourceDir must be an absolute path`);
  }

  const skillMdPath = path.join(entry.sourceDir, 'SKILL.md');
  let skillMdStat: fs.Stats;
  try {
    skillMdStat = fs.statSync(skillMdPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new RuntimeMountError(
        `Skill "${entry.slug}" sourceDir does not contain SKILL.md: "${entry.sourceDir}"`,
        { cause: err }
      );
    }
    throw err;
  }
  if (!skillMdStat.isFile()) {
    throw new RuntimeMountError(`Skill "${entry.slug}" SKILL.md is not a regular file`);
  }
}

function pruneStaleSkillSymlinks(targetDir: string, selectedSlugs: ReadonlySet<string>): void {
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(targetDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw err;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new RuntimeMountError(`Skill target path is not a real directory: "${targetDir}"`);
  }

  for (const name of fs.readdirSync(targetDir)) {
    if (selectedSlugs.has(name)) continue;
    const entryPath = path.join(targetDir, name);
    const entryStat = fs.lstatSync(entryPath);
    // Only unlink isolated profile symlinks; never follow or delete real files/directories.
    if (entryStat.isSymbolicLink()) {
      fs.unlinkSync(entryPath);
    }
  }
}

export const skillMountModule: MountModule = {
  name: 'skill-mount',
  order: 30,
  apply(ctx: MountContext, builder: MountCanvas): void {
    const skillInput = ctx.options.skills;
    if (!skillInput) return;

    const dialect = ctx.harness.skills;
    if (!dialect) {
      if (skillInput.entries.length > 0) {
        throw new RuntimeUnsupportedOptionError('skills', ctx.options.runtimeId);
      }
      return;
    }

    const seenSlugs = new Set<string>();
    for (const entry of skillInput.entries) {
      validateEntry(entry, seenSlugs);
    }
    const selectedSlugs = [...seenSlugs];

    const targetDir = builder.resolveProfilePath(dialect.targetRelDir);
    pruneStaleSkillSymlinks(targetDir, seenSlugs);

    for (const entry of skillInput.entries) {
      builder.ensureSymlink(
        path.resolve(entry.sourceDir),
        path.posix.join(dialect.targetRelDir, entry.slug)
      );
    }

    if (skillInput.isolateAmbientSkills !== false && dialect.isolateAmbient) {
      dialect.isolateAmbient(
        {
          selectedSlugs,
          hostHome: ctx.hostHome,
          profileDir: ctx.profileDir,
          isResume: ctx.isResume,
          isFork: ctx.isFork
        },
        builder
      );
    }
  }
};
