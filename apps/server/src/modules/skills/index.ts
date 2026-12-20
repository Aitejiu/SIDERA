import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SkillEntryRecord, SkillRegistry } from '@sidera/agent';
import {
  asRecord,
  badRequest,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';

export interface SkillsModuleOptions {
  readonly skills: SkillRegistry;
}

export interface SkillsModule {
  readonly name: 'skills';
  register(app: FastifyInstance): void;
}

function queryValues(value: unknown): readonly string[] {
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  if (Array.isArray(value)) {
    const result: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        result.push(
          ...item
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
        );
      }
    }
    return result;
  }
  return [];
}

function readSkillMarkdown(skill: SkillEntryRecord): string {
  try {
    return fs.readFileSync(path.join(skill.sourceDir, 'SKILL.md'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

function normalizeExtraFiles(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = asRecord(value, 'extraFiles');
  const result: Record<string, string> = {};
  for (const [filePath, content] of Object.entries(record)) {
    if (typeof content !== 'string') {
      throw badRequest(`extraFiles["${filePath}"] must be a string`);
    }
    result[filePath] = content;
  }
  return result;
}

export function createSkillsModule(options: SkillsModuleOptions): SkillsModule {
  const { skills } = options;

  return {
    name: 'skills',

    register(app: FastifyInstance): void {
      app.get('/api/skills', async () => ({ skills: skills.listSkills() }));

      app.get('/api/skills/:slug', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        const slug = typeof params.slug === 'string' ? params.slug.trim() : '';
        if (slug.length === 0) throw badRequest('slug is required');
        const skill = skills.getSkill(slug);
        if (!skill) throw notFound(`Skill not found: ${slug}`);
        return { skill, content: readSkillMarkdown(skill) };
      });

      app.post('/api/skills', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.content !== 'string') {
          throw badRequest('content must be a string containing SKILL.md markdown');
        }
        if (body.slug !== undefined && typeof body.slug !== 'string') {
          throw badRequest('slug must be a string');
        }
        const extraFiles = normalizeExtraFiles(body.extraFiles);
        const files: Record<string, string> = {
          'SKILL.md': body.content,
          ...(extraFiles ?? {})
        };
        const skill = skills.upsertSkill({
          ...(typeof body.slug === 'string' && body.slug.trim().length > 0
            ? { slug: body.slug.trim() }
            : {}),
          files
        });
        return { skill };
      });

      app.put('/api/skills/:slug', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        const slug = typeof params.slug === 'string' ? params.slug.trim() : '';
        if (slug.length === 0) throw badRequest('slug is required');
        const body = asRecord(request.body);
        if (typeof body.content !== 'string') {
          throw badRequest('content must be a string containing SKILL.md markdown');
        }
        const extraFiles = normalizeExtraFiles(body.extraFiles);
        const files: Record<string, string> = {
          'SKILL.md': body.content,
          ...(extraFiles ?? {})
        };
        const skill = skills.upsertSkill({ slug, files });
        return { skill };
      });

      app.delete('/api/skills/:slug', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        const slug = typeof params.slug === 'string' ? params.slug.trim() : '';
        if (slug.length === 0) throw badRequest('slug is required');
        const removed = skills.removeSkill(slug);
        return { removed, slug };
      });

      app.get('/api/skills-host/discover', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const directories = queryValues(query.directories);
        const homeDir =
          typeof query.homeDir === 'string' && query.homeDir.trim().length > 0
            ? query.homeDir.trim()
            : undefined;
        const discovered =
          directories.length > 0
            ? skills.discoverHostSkills({ directories })
            : homeDir !== undefined
              ? skills.discoverHostSkills({ homeDir })
              : skills.discoverHostSkills();
        return { skills: discovered };
      });

      app.post('/api/skills-host/import', async (request) => {
        const body = asRecord(request.body);
        if (!Array.isArray(body.sourceDirs) || body.sourceDirs.length === 0) {
          throw badRequest('sourceDirs must be a non-empty array of directory paths');
        }
        const sourceDirs: string[] = [];
        for (const entry of body.sourceDirs) {
          if (typeof entry !== 'string' || entry.trim().length === 0) {
            throw badRequest('sourceDirs entries must be non-empty strings');
          }
          sourceDirs.push(entry);
        }
        const imported = sourceDirs.map((sourceDir) => skills.importHostSkill(sourceDir));
        return { imported };
      });
    }
  };
}
