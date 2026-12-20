import fs from 'node:fs';
import path from 'node:path';

export interface HostSkillScanEntry {
  readonly dirName: string;
  readonly dirPath: string;
  readonly skillMdPath: string;
  readonly frontmatterName?: string;
}

function parseFrontmatterName(markdown: string): string | undefined {
  if (!markdown.startsWith('---')) return undefined;
  const fence = markdown.indexOf('\n---', 3);
  const block = fence === -1 ? markdown.slice(0, 4096) : markdown.slice(0, fence);
  const match = /^name:\s*(.+?)\s*$/m.exec(block);
  if (!match?.[1]) return undefined;
  let value = match[1].trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value.length > 0 ? value : undefined;
}

/**
 * Scans the immediate child directories of each given host skill root and
 * returns those that contain a `SKILL.md` file.
 */
export function scanHostSkillRoots(roots: readonly string[]): HostSkillScanEntry[] {
  const results: HostSkillScanEntry[] = [];

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw err;
    }

    const names = entries.map((entry) => entry.name).sort();
    for (const dirName of names) {
      const dirPath = path.join(root, dirName);
      let isDir = false;
      try {
        isDir = fs.statSync(dirPath).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;

      const skillMdPath = path.join(dirPath, 'SKILL.md');
      let markdown: string;
      try {
        if (!fs.statSync(skillMdPath).isFile()) continue;
        markdown = fs.readFileSync(skillMdPath, 'utf8');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        throw err;
      }

      const frontmatterName = parseFrontmatterName(markdown);
      results.push({
        dirName,
        dirPath,
        skillMdPath,
        ...(frontmatterName !== undefined ? { frontmatterName } : {})
      });
    }
  }

  return results;
}

export function isSelectedHostSkill(
  entry: HostSkillScanEntry,
  selectedSlugs: ReadonlySet<string>
): boolean {
  if (selectedSlugs.has(entry.dirName)) return true;
  return entry.frontmatterName !== undefined && selectedSlugs.has(entry.frontmatterName);
}
