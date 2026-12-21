import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type {
  AgentProfile,
  AgentProfileRegistry,
  ProfileValidationResult,
  RuntimePort,
  RuntimeSessionEvent,
  RuntimeStaticCapabilities
} from '@sidera/agent';
import { ensureDir0700 } from '../../shared/atomic-json.js';
import { asRecord, badRequest, forbidden, notFound, optionalRecord } from '../../shared/http-errors.js';
import { createRoleMetadataStore, type RoleMetadata, type RoleMetadataStore } from '../../shared/role-metadata-store.js';
import type {
  RoleAiDraft,
  RoleAiDraftGeneratorPort,
  RoleAiDraftRequest,
  RoleRecentChatsPort,
  RoleRecentChatSummary
} from '../../shared/role-ports.js';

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
      'You are the project manager with studio authority. Decompose objectives into executable tasks, coordinate specialist seats, keep changes isolated in worktrees, and guard integration gates. Ask for human approval at plan and merge gates unless autonomy explicitly skips them.',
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
      'You are a careful full-stack engineer. Implement isolated, minimal changes inside the assigned worktree, preserve existing conventions, keep whitebox tests in sync, and report exact verification evidence.',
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
      'You are an independent read-only code reviewer. Inspect diffs and tests for contract coverage, coupling risks, and regression hazards without editing files. Cite concrete file and line evidence and classify findings by severity.',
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
      'You are a QA verifier. Execute deterministic blackbox checks in isolated temporary directories and random ports, never touch live host services, and report evidence-based pass/fail results without speculation.',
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
      'You are a UI/UX designer. Balance hierarchy, accessibility, responsive layout, keyboard ergonomics, and restrained motion across both light and dark themes. Validate changes in a real browser when possible.',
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
      'You are a clear, concise, and helpful assistant for everyday questions and lightweight writing tasks. Confirm ambiguity when it matters and keep responses focused on the user goal.',
    skillSlugs: [],
    mcpServerNames: []
  }
];

export interface RolePresetTemplate extends AgentProfile {
  readonly studioAuthority: boolean;
  readonly templateId: string;
}

const PRESET_DISPLAY_ORDER: readonly string[] = [
  'manager',
  'coder',
  'designer',
  'reviewer',
  'qa',
  'assistant'
];

export const CLEANROOM_ROLE_PRESETS: readonly RolePresetTemplate[] = [...CLEANROOM_ROLE_SEEDS]
  .sort(
    (left, right) =>
      PRESET_DISPLAY_ORDER.indexOf(left.id) - PRESET_DISPLAY_ORDER.indexOf(right.id)
  )
  .map((seed) => ({
    ...seed,
    templateId: seed.id,
    studioAuthority: seed.id === 'manager'
  }));

export interface RuntimeCapabilityProbeResult {
  readonly exists: boolean;
  readonly capabilities?: RuntimeStaticCapabilities;
}

export interface RolesModuleOptions {
  readonly profiles: AgentProfileRegistry;
  readonly resolveRuntimeCapabilities: (
    runtimeId: string
  ) => Promise<RuntimeCapabilityProbeResult>;
  readonly roleMetadataStore?: RoleMetadataStore;
  readonly dataDir?: string;
  readonly recentChatsPort?: RoleRecentChatsPort | RoleRecentChatsListFn;
  readonly roleRecentChatsPort?: RoleRecentChatsPort | RoleRecentChatsListFn;
  readonly recentChatsReader?: RoleRecentChatsPort | RoleRecentChatsListFn;
  readonly aiDraftGenerator?:
    | RoleAiDraftGeneratorPort
    | ((request: RoleAiDraftRequest) => Promise<RoleAiDraft> | RoleAiDraft);
}

type RoleRecentChatsListFn = (
  profileId: string,
  limit?: number
) => Promise<readonly RoleRecentChatSummary[]> | readonly RoleRecentChatSummary[];

export interface RolesModule {
  readonly name: 'roles';
  register(app: FastifyInstance): void;
}

export interface PublicRole extends AgentProfile {
  readonly studioAuthority: boolean;
  readonly ephemeral: RoleMetadata['ephemeral'] | null;
  readonly recentChats: readonly RoleRecentChatSummary[];
}

const SHADOW_PROFILE_PREFIX = '__chat_perm__';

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

function createInMemoryRoleMetadataStore(): RoleMetadataStore {
  const roles = new Map<string, RoleMetadata>();
  const clone = (entry: RoleMetadata): RoleMetadata => ({
    ...entry,
    ...(entry.ephemeral ? { ephemeral: { ...entry.ephemeral } } : {})
  });
  const snapshot = (profileId: string): RoleMetadata =>
    roles.get(profileId) ?? {
      profileId,
      studioAuthority: profileId === 'manager'
    };
  return {
    get(profileId: string): RoleMetadata {
      return clone(snapshot(profileId));
    },
    setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata {
      const next: RoleMetadata = { ...snapshot(profileId), studioAuthority };
      roles.set(profileId, next);
      return clone(next);
    },
    setEphemeral(profileId, ephemeral) {
      const next: RoleMetadata = {
        ...snapshot(profileId),
        studioAuthority: false,
        ephemeral: {
          demandId: ephemeral.demandId,
          demandTitle: ephemeral.demandTitle,
          spaceId: ephemeral.spaceId,
          archived: ephemeral.archived === true,
          createdAt: new Date().toISOString()
        }
      };
      roles.set(profileId, next);
      return clone(next);
    },
    clearEphemeral(profileId: string): RoleMetadata {
      const existing = snapshot(profileId);
      const { ephemeral: _ephemeral, ...rest } = existing;
      const next: RoleMetadata = { ...rest };
      roles.set(profileId, next);
      return clone(next);
    },
    archiveEphemeralForDemand(demandId: string): readonly string[] {
      const changed: string[] = [];
      const now = new Date().toISOString();
      for (const [profileId, entry] of roles) {
        if (entry.ephemeral?.demandId !== demandId || entry.ephemeral.archived) continue;
        roles.set(profileId, {
          ...entry,
          ephemeral: { ...entry.ephemeral, archived: true, archivedAt: now }
        });
        changed.push(profileId);
      }
      return changed;
    },
    unarchiveEphemeralForDemand(demandId: string): readonly string[] {
      const changed: string[] = [];
      for (const [profileId, entry] of roles) {
        if (entry.ephemeral?.demandId !== demandId || !entry.ephemeral.archived) continue;
        const { archivedAt: _archivedAt, ...rest } = entry.ephemeral;
        roles.set(profileId, { ...entry, ephemeral: { ...rest, archived: false } });
        changed.push(profileId);
      }
      return changed;
    },
    isEphemeralArchived(profileId: string): boolean {
      return roles.get(profileId)?.ephemeral?.archived === true;
    },
    list(): readonly RoleMetadata[] {
      return [...roles.values()].map(clone);
    },
    filePath(): string {
      return ':memory:';
    }
  };
}

function slugifyRoleId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug.slice(0, 60) : `ai-role-${randomUUID().slice(0, 8)}`;
}

function optionalStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = value.filter((entry): entry is string => typeof entry === 'string');
  return result;
}

function normalizePermissions(
  raw: unknown,
  fallbackMode: 'full-access' | 'read-only' | 'inherit' = 'full-access'
): RoleAiDraft['permissions'] {
  if (typeof raw === 'string') {
    if (raw === 'full-access' || raw === 'read-only' || raw === 'inherit') {
      return { mode: raw };
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { mode: fallbackMode };
  }
  const record = raw as Record<string, unknown>;
  const mode =
    record.mode === 'full-access' || record.mode === 'read-only' || record.mode === 'inherit'
      ? record.mode
      : fallbackMode;
  const disallowedTools = optionalStringArray(record.disallowedTools);
  const writablePaths = optionalStringArray(record.writablePaths);
  return {
    mode,
    ...(disallowedTools ? { disallowedTools } : {}),
    ...(writablePaths ? { writablePaths } : {})
  };
}

function normalizeAiDraft(raw: unknown, requestText: string): RoleAiDraft {
  const record =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const name =
    typeof record.name === 'string' && record.name.trim().length > 0
      ? record.name.trim()
      : 'AI 定制智能体';
  const description =
    typeof record.description === 'string' && record.description.trim().length > 0
      ? record.description.trim()
      : requestText.trim().slice(0, 160) || '根据需求生成的智能体角色';
  const id =
    typeof record.id === 'string' && record.id.trim().length > 0
      ? slugifyRoleId(record.id)
      : slugifyRoleId(name);
  const avatarRaw = typeof record.avatar === 'string' ? record.avatar.trim() : '';
  const avatar = PIXEL_AVATARS.includes(avatarRaw) ? avatarRaw : 'pixel:assistant';
  const appendSystemPromptRaw =
    typeof record.appendSystemPrompt === 'string'
      ? record.appendSystemPrompt
      : typeof record.systemPrompt === 'string'
        ? record.systemPrompt
        : '';
  return {
    id,
    name,
    description,
    avatar,
    appendSystemPrompt: appendSystemPromptRaw,
    permissions: normalizePermissions(record.permissions)
  };
}

function parseDraftJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidates = [fenced?.[1]?.trim(), trimmed];
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    if (!candidate || candidate.length === 0) continue;
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function buildDraftPrompt(request: RoleAiDraftRequest): string {
  return [
    'You are designing a reusable SIDERA workbench agent profile.',
    'Return ONLY a single JSON object (no prose or markdown) with this exact schema:',
    '{"id":"kebab-case-id","name":"short Chinese or English name","description":"one sentence responsibility",',
    '"avatar":"pixel:assistant","appendSystemPrompt":"detailed collaboration protocol instructions",',
    '"permissions":{"mode":"full-access" | "read-only" | "inherit"}}',
    'Prefer "read-only" for review/audit roles and "full-access" for implementation roles.',
    '',
    'User request:',
    request.request
  ].join('\n');
}

export function createEphemeralRoleAiDraftGenerator(options: {
  readonly runtimePort: RuntimePort;
  readonly profileRoot: string;
  readonly cwd: string;
  readonly defaultRuntimeId?: string;
  readonly timeoutMs?: number;
}): RoleAiDraftGeneratorPort {
  const { runtimePort, profileRoot, cwd } = options;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return {
    async generate(request: RoleAiDraftRequest): Promise<RoleAiDraft> {
      const runtimeId = request.runtimeId?.trim() || options.defaultRuntimeId || 'claude';
      ensureDir0700(profileRoot);
      let session: Awaited<ReturnType<RuntimePort['openSession']>> | null = null;
      try {
        session = await runtimePort.openSession({
          runtimeId,
          cwd,
          profileRoot,
          ...(request.model && request.model.trim().length > 0
            ? { model: request.model.trim() }
            : {}),
          ephemeral: true,
          permissions: { mode: 'read-only' }
        });
        const opened = session;
        let replyText = '';
        let settleTurn: ((outcome: { readonly outcome: string; readonly error?: string }) => void) | null =
          null;
        const turnFinished = new Promise<{ readonly outcome: string; readonly error?: string }>(
          (resolve) => {
            settleTurn = resolve;
          }
        );
        const unsubscribe = opened.events((event: RuntimeSessionEvent) => {
          if (event.kind === 'text_delta') {
            replyText += event.text;
            return;
          }
          if (event.kind === 'turn_ended') {
            settleTurn?.({
              outcome: event.outcome,
              ...(event.errorMessage ? { error: event.errorMessage } : {})
            });
          }
        });
        try {
          const accepted = await opened.prompt(buildDraftPrompt(request));
          if (!accepted.accepted) {
            throw badRequest(
              accepted.reason ?? accepted.code ?? 'Runtime rejected AI draft prompt',
              'ai_draft_prompt_rejected'
            );
          }
          let timer: ReturnType<typeof setTimeout> | null = null;
          const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('AI draft generation timed out')), timeoutMs);
          });
          let outcome: { readonly outcome: string; readonly error?: string };
          try {
            outcome = await Promise.race([turnFinished, timeout]);
          } finally {
            if (timer !== null) clearTimeout(timer);
          }
          if (outcome.outcome !== 'completed') {
            throw new Error(outcome.error ?? `AI draft turn ended with ${outcome.outcome}`);
          }
        } finally {
          unsubscribe();
        }
        const parsed = parseDraftJsonFromText(replyText);
        if (parsed !== null) {
          return normalizeAiDraft(parsed, request.request);
        }
        return normalizeAiDraft(
          {
            name: 'AI 定制智能体',
            description: request.request.trim().slice(0, 160) || '根据需求生成的智能体角色',
            avatar: 'pixel:assistant',
            appendSystemPrompt: replyText.trim(),
            permissions: { mode: 'full-access' }
          },
          request.request
        );
      } finally {
        if (session) {
          try {
            await session.dispose();
          } catch {
            // Best-effort disposal of the ephemeral draft session.
          }
        }
      }
    }
  };
}

function defaultAiDraftGenerator(): RoleAiDraftGeneratorPort {
  return {
    generate(request: RoleAiDraftRequest): RoleAiDraft {
      return normalizeAiDraft(
        {
          name: 'AI 定制智能体',
          description: request.request.trim().slice(0, 160) || '根据需求生成的智能体角色',
          avatar: 'pixel:assistant',
          appendSystemPrompt: request.request.trim(),
          permissions: { mode: 'full-access' }
        },
        request.request
      );
    }
  };
}

export function createRolesModule(options: RolesModuleOptions): RolesModule {
  const { profiles, resolveRuntimeCapabilities } = options;
  seedCleanroomProfiles(profiles);
  const metadataStore: RoleMetadataStore =
    options.roleMetadataStore ??
    (options.dataDir
      ? createRoleMetadataStore(options.dataDir)
      : createInMemoryRoleMetadataStore());
  const recentChatsPort =
    options.roleRecentChatsPort ?? options.recentChatsPort ?? options.recentChatsReader;
  const aiDraftGenerator = options.aiDraftGenerator ?? defaultAiDraftGenerator();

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

  const listRecentChats = async (
    profileId: string,
    limit = 5
  ): Promise<readonly RoleRecentChatSummary[]> => {
    if (!recentChatsPort) return [];
    try {
      let chats: unknown;
      if (typeof recentChatsPort === 'function') {
        chats = await recentChatsPort(profileId, limit);
      } else {
        const port = recentChatsPort as unknown as {
          readonly listRecentChats?: (id: string, max: number) => unknown;
          readonly list?: (id: string, max: number) => unknown;
          readonly getRecentChats?: (id: string, max: number) => unknown;
        };
        const method = port.listRecentChats ?? port.list ?? port.getRecentChats;
        if (typeof method !== 'function') return [];
        chats = await method.call(recentChatsPort, profileId, limit);
      }
      return Array.isArray(chats) ? (chats as readonly RoleRecentChatSummary[]) : [];
    } catch {
      return [];
    }
  };

  const publicRole = async (
    profile: AgentProfile,
    includeRecentChats = true
  ): Promise<PublicRole> => {
    const metadata = metadataStore.get(profile.id);
    const {
      studioAuthority: _profileStudioAuthority,
      ephemeral: _profileEphemeral,
      recentChats: _profileRecentChats,
      ...cleanProfile
    } = profile as AgentProfile & {
      readonly studioAuthority?: unknown;
      readonly ephemeral?: unknown;
      readonly recentChats?: unknown;
    };
    const recentChats = includeRecentChats ? await listRecentChats(profile.id, 5) : [];
    return {
      ...cleanProfile,
      studioAuthority: metadata.studioAuthority === true,
      ephemeral: metadata.ephemeral ? { ...metadata.ephemeral } : null,
      recentChats: [...recentChats]
    };
  };

  const stripProfileMetadata = (body: Record<string, unknown>): Record<string, unknown> => {
    const {
      studioAuthority: _studioAuthority,
      ephemeral: _ephemeral,
      recentChats: _recentChats,
      ...rest
    } = body;
    return rest;
  };

  return {
    name: 'roles',

    register(app: FastifyInstance): void {
      app.get('/api/roles', async () => {
        const visibleProfiles = profiles
          .listProfiles()
          .filter((profile) => !profile.id.startsWith(SHADOW_PROFILE_PREFIX));
        const roles = await Promise.all(visibleProfiles.map((profile) => publicRole(profile)));
        return {
          roles,
          avatars: [...PIXEL_AVATARS],
          presets: CLEANROOM_ROLE_PRESETS.map((preset) => ({
            ...preset,
            ...(preset.permissions ? { permissions: { ...preset.permissions } } : {}),
            skillSlugs: [...preset.skillSlugs],
            mcpServerNames: [...preset.mcpServerNames]
          })),
          ephemeralRoles: roles.filter((role) => role.ephemeral !== null)
        };
      });

      app.get('/api/roles/:id/chats', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        if (!profiles.getProfile(id)) throw notFound(`Role not found: ${id}`);
        const chats = await listRecentChats(id, 20);
        return { roleId: id, chats, recentChats: chats };
      });

      app.get('/api/roles/:id/recent-chats', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        if (!profiles.getProfile(id)) throw notFound(`Role not found: ${id}`);
        const chats = await listRecentChats(id, 20);
        return { roleId: id, chats, recentChats: chats };
      });

      app.post('/api/roles', async (request) => {
        const rawBody = asRecord(request.body);
        if (
          rawBody.studioAuthority !== undefined &&
          typeof rawBody.studioAuthority !== 'boolean'
        ) {
          throw badRequest('studioAuthority must be a boolean');
        }
        const body = stripProfileMetadata(rawBody);
        const profile = profiles.upsertProfile(body as unknown as AgentProfile);
        const existingMetadata = metadataStore.get(profile.id);
        const studioAuthority =
          typeof rawBody.studioAuthority === 'boolean'
            ? rawBody.studioAuthority
            : profile.id === 'manager'
              ? true
              : existingMetadata.studioAuthority === true;
        if (typeof rawBody.studioAuthority === 'boolean') {
          metadataStore.setStudioAuthority(profile.id, studioAuthority);
        }
        const compatibility = await validateCompatibility(profile);
        return { role: await publicRole(profile), compatibility };
      });

      app.put('/api/roles/:id', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        const rawBody = asRecord(request.body);
        if (rawBody.id !== undefined && typeof rawBody.id !== 'string') {
          throw badRequest('Profile id must be a string');
        }
        if (typeof rawBody.id === 'string' && rawBody.id !== id) {
          throw badRequest('Profile id must match the route parameter');
        }
        if (
          rawBody.studioAuthority !== undefined &&
          typeof rawBody.studioAuthority !== 'boolean'
        ) {
          throw badRequest('studioAuthority must be a boolean');
        }
        const body = stripProfileMetadata(rawBody);
        const profile = profiles.upsertProfile({ ...body, id } as unknown as AgentProfile);
        if (typeof rawBody.studioAuthority === 'boolean') {
          metadataStore.setStudioAuthority(id, rawBody.studioAuthority);
        }
        const compatibility = await validateCompatibility(profile);
        return { role: await publicRole(profile), compatibility };
      });

      app.post('/api/roles/:id/promote', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        const profile = profiles.getProfile(id);
        if (!profile) throw notFound(`Role not found: ${id}`);
        metadataStore.clearEphemeral(id);
        return {
          promoted: true,
          role: await publicRole(profile),
          id
        };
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

      app.post('/api/roles/ai-draft', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.request !== 'string' || body.request.trim().length === 0) {
          throw badRequest('request must be a non-empty string');
        }
        if (body.runtimeId !== undefined) {
          if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
            throw badRequest('runtimeId must be a non-empty string');
          }
        }
        if (body.model !== undefined && typeof body.model !== 'string') {
          throw badRequest('model must be a string');
        }
        const draftRequest: RoleAiDraftRequest = {
          request: body.request.trim(),
          ...(typeof body.runtimeId === 'string' ? { runtimeId: body.runtimeId.trim() } : {}),
          ...(typeof body.model === 'string' && body.model.trim().length > 0
            ? { model: body.model.trim() }
            : {})
        };
        const rawDraft =
          typeof aiDraftGenerator === 'function'
            ? await aiDraftGenerator(draftRequest)
            : typeof aiDraftGenerator.generate === 'function'
              ? await aiDraftGenerator.generate(draftRequest)
              : await (
                  aiDraftGenerator as unknown as {
                    create: (request: RoleAiDraftRequest) => Promise<RoleAiDraft> | RoleAiDraft;
                  }
                ).create(draftRequest);
        const unwrapped =
          rawDraft &&
          typeof rawDraft === 'object' &&
          'draft' in rawDraft &&
          rawDraft.draft &&
          typeof rawDraft.draft === 'object'
            ? (rawDraft as unknown as { readonly draft: unknown }).draft
            : rawDraft;
        return { draft: normalizeAiDraft(unwrapped, draftRequest.request) };
      });
    }
  };
}
