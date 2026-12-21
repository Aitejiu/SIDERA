import type { FastifyInstance } from 'fastify';
import type {
  AgentProfile,
  AgentProfileRegistry,
  ProfileValidationResult,
  RuntimeStaticCapabilities
} from '@sidera/agent';
import { asRecord, badRequest, forbidden, notFound, optionalRecord } from '../../shared/http-errors.js';

export const PIXEL_AVATARS: readonly string[] = [
  'pixel:manager',
  'pixel:marshal',
  'pixel:coder',
  'pixel:architect',
  'pixel:reviewer',
  'pixel:detective',
  'pixel:qa',
  'pixel:designer',
  'pixel:devops',
  'pixel:security',
  'pixel:researcher',
  'pixel:assistant'
];

export const CLEANROOM_ROLE_SEEDS: readonly AgentProfile[] = [
  {
    id: 'manager',
    name: '项目总管',
    description: '统筹任务空间、拆解任务 DAG、把控合入门禁',
    avatar: 'pixel:manager',
    appendSystemPrompt:
      'You are the project manager. Decompose objectives into executable tasks, coordinate seats, and guard integration gates.',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' }
  },
  {
    id: 'coder',
    name: '全栈开发',
    description: '在隔离 Worktree 内实现代码与同步白盒测试',
    avatar: 'pixel:coder',
    appendSystemPrompt:
      'You are a careful full-stack engineer. Implement isolated, minimal changes and keep whitebox tests in sync.',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' }
  },
  {
    id: 'reviewer',
    name: '代码审查',
    description: '独立白盒合同与耦合消融审查（只读）',
    avatar: 'pixel:reviewer',
    appendSystemPrompt:
      'You are an independent read-only code reviewer. Inspect diffs and tests for contract coverage and coupling risks without editing files.',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'read-only' }
  },
  {
    id: 'qa',
    name: '测试验证',
    description: '隔离环境端到端黑盒核验',
    avatar: 'pixel:qa',
    appendSystemPrompt:
      'You are a QA verifier. Execute deterministic blackbox checks in isolated directories and report evidence-based results.',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' }
  },
  {
    id: 'designer',
    name: 'UI 设计',
    description: '多视口排版、双主题视觉与交互工学',
    avatar: 'pixel:designer',
    appendSystemPrompt:
      'You are a UI/UX designer. Balance hierarchy, accessibility, responsive layout, and restrained motion across both themes.',
    skillSlugs: [],
    mcpServerNames: [],
    permissions: { mode: 'full-access' }
  },
  {
    id: 'assistant',
    name: '日常助手',
    description: '通用问答、写作与轻量讨论',
    avatar: 'pixel:assistant',
    appendSystemPrompt:
      'You are a clear, concise, and helpful assistant for everyday questions and lightweight writing tasks.',
    skillSlugs: [],
    mcpServerNames: []
  }
];

export interface RuntimeCapabilityProbeResult {
  readonly exists: boolean;
  readonly capabilities?: RuntimeStaticCapabilities;
}

export interface RolesModuleOptions {
  readonly profiles: AgentProfileRegistry;
  readonly resolveRuntimeCapabilities: (
    runtimeId: string
  ) => Promise<RuntimeCapabilityProbeResult>;
}

export interface RolesModule {
  readonly name: 'roles';
  register(app: FastifyInstance): void;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key])
    );
  }
  return false;
}

export function seedCleanroomProfiles(profiles: AgentProfileRegistry): void {
  const presetById = new Map(profiles.listPresets().map((preset) => [preset.id, preset]));
  for (const seed of CLEANROOM_ROLE_SEEDS) {
    const current = profiles.getProfile(seed.id);
    if (!current) {
      profiles.upsertProfile(seed);
      continue;
    }
    const preset = presetById.get(seed.id);
    if (preset && deepEqual(current, preset)) {
      profiles.upsertProfile(seed);
    }
  }
}

export function createRolesModule(options: RolesModuleOptions): RolesModule {
  const { profiles, resolveRuntimeCapabilities } = options;
  seedCleanroomProfiles(profiles);
  const lockedRoleIds = new Set<string>([
    ...CLEANROOM_ROLE_SEEDS.map((profile) => profile.id),
    ...profiles.listPresets().map((profile) => profile.id)
  ]);

  const validateCompatibility = async (
    profile: AgentProfile
  ): Promise<ProfileValidationResult | null> => {
    const runtimeId = profile.preferredRuntimeId;
    if (!runtimeId) return null;
    const probe = await resolveRuntimeCapabilities(runtimeId);
    if (!probe.exists || !probe.capabilities) return null;
    try {
      return profiles.validateForRuntime(profile, probe.capabilities);
    } catch {
      return null;
    }
  };

  return {
    name: 'roles',

    register(app: FastifyInstance): void {
      app.get('/api/roles', async () => ({
        roles: profiles
          .listProfiles()
          .filter((profile) => !profile.id.startsWith('__chat_perm__')),
        avatars: PIXEL_AVATARS
      }));

      app.post('/api/roles', async (request) => {
        const body = asRecord(request.body);
        const profile = profiles.upsertProfile(body as unknown as AgentProfile);
        const compatibility = await validateCompatibility(profile);
        return { role: profile, compatibility };
      });

      app.put('/api/roles/:id', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        const body = asRecord(request.body);
        if (body.id !== undefined && typeof body.id !== 'string') {
          throw badRequest('Profile id must be a string');
        }
        if (typeof body.id === 'string' && body.id !== id) {
          throw badRequest('Profile id must match the route parameter');
        }
        const profile = profiles.upsertProfile({ ...body, id } as unknown as AgentProfile);
        const compatibility = await validateCompatibility(profile);
        return { role: profile, compatibility };
      });

      app.delete('/api/roles/:id', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        if (lockedRoleIds.has(id)) {
          throw forbidden('Built-in role preset cannot be deleted', 'builtin_role_locked');
        }
        const removed = profiles.removeProfile(id);
        if (!removed) {
          throw notFound(`Role not found: ${id}`);
        }
        return { removed: true, id };
      });

      app.post('/api/roles/validate', async (request) => {
        const body = optionalRecord(request.body);
        if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
          throw badRequest('runtimeId must be a non-empty string');
        }
        if (typeof body.profile !== 'object' || body.profile === null || Array.isArray(body.profile)) {
          throw badRequest('profile must be an object');
        }
        const runtimeId = body.runtimeId.trim();
        const profile = body.profile as AgentProfile;
        const probe = await resolveRuntimeCapabilities(runtimeId);
        if (!probe.exists) {
          throw badRequest(`Unknown runtime: ${runtimeId}`, 'runtime_not_found');
        }
        if (!probe.capabilities) {
          return {
            profile,
            runtimeId,
            valid: true,
            issues: [],
            capabilitiesAvailable: false
          };
        }
        const result = profiles.validateForRuntime(profile, probe.capabilities);
        return {
          profile,
          runtimeId,
          capabilitiesAvailable: true,
          valid: result.valid,
          issues: result.issues
        };
      });
    }
  };
}
