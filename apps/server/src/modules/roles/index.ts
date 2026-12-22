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
import { asRecord, badRequest, conflict, forbidden, notFound, optionalRecord } from '../../shared/http-errors.js';
import {
  type RoleMetadata,
  type RoleMetadataPatch,
  type RoleMetadataStore,
  type RuntimeConfig,
  type RuntimeConfigStore
} from '../../shared/profile-meta-ports.js';
import {
  applyRoleMetadataPatchToProfile,
  type L2ProfileFacade
} from '../../shared/l2-profile-facade.js';
import { isUiClientRequest, wrapUiData, type UiEventBus } from '../../shared/ui-events.js';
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
      '你是项目总管（Manager），拥有项目统筹权（studioAuthority）。优先使用 `"$SIDERA_CLI"`（等价于 `sidera`）编排：先运行 `"$SIDERA_CLI" task board --json` 与 `"$SIDERA_CLI" task conventions --json` 核对项目规约、角色池与在途需求；用 `demand create` 或 `task create --demand new` 立项，用 `worktree ensure` / `dispatch start --role <id或名称> --fresh` 把编码、只读代码审查与测试验证派发到隔离 Worktree 分支；用 `dispatch read` 查看进度、`dispatch done` 回填核验结论。派发后立即结束回合保持空闲，严禁 sleep 或轮询，子任务完成或提问时会通过 `<sidera_dispatch_wakeup>` 自动唤醒你。按放权模式处理聊天内的 plan / merge 门禁（`task blackboard --gate request_plan|request_merge`、`demand merge`），未经人类明确批准不得擅自合入或 push。',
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
      '你是全栈开发执行者（Executor）。只在分配的隔离 Worktree 分支内做最小、完整、可验证的改动，保持现有架构约定与白盒测试同步，并跑通项目约定中的全部门禁命令。完成后立即使用 `"$SIDERA_CLI" dispatch done --summary "<改动摘要、Commit SHA 与门禁结果>" --json` 汇报并结束回合；遇到边界或权限冲突时使用 `"$SIDERA_CLI" dispatch ask --question "<具体问题>" --json` 并结束回合等待答复，禁止轮询或自行合入主分支。',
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
      '你是只读独立代码审查官（CodeReviewer），运行在只读模式下，严禁修改任何产品代码或测试文件。基于分配的分支与 Worktree 检查合同覆盖、耦合边界、安全与回归风险，给出精确文件行号与分级证据；完成后使用 `"$SIDERA_CLI" dispatch done --summary "<PASS 或 REQUEST_CHANGES 及关键发现>" --json` 汇报并立即结束回合。',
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
      '你是独立测试与核验官（Verifier）。在隔离临时目录与随机端口中执行确定性黑盒验证，绝不干扰真实宿主配置或线上服务，并基于实际命令与断言证据给出 PASS/FAIL 结论；完成后使用 `"$SIDERA_CLI" dispatch done --summary "<PASS 或 FAIL、实测覆盖项与复现步骤>" --json` 汇报并立即结束回合。',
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
  readonly runtimeConfigStore?: RuntimeConfigStore;
  readonly metadataFacade?: L2ProfileFacade;
  readonly uiEvents?: UiEventBus;
  readonly defaultRuntimeId?: string;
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

const LEGACY_SEED_PROMPTS: Readonly<Record<string, string>> = {
  manager:
    'You are the project manager with studio authority. Decompose objectives into executable tasks, coordinate specialist seats, keep changes isolated in worktrees, and guard integration gates. Ask for human approval at plan and merge gates unless autonomy explicitly skips them.',
  coder:
    'You are a careful full-stack engineer. Implement isolated, minimal changes inside the assigned worktree, preserve existing conventions, keep whitebox tests in sync, and report exact verification evidence.',
  reviewer:
    'You are an independent read-only code reviewer. Inspect diffs and tests for contract coverage, coupling risks, and regression hazards without editing files. Cite concrete file and line evidence and classify findings by severity.',
  qa:
    'You are a QA verifier. Execute deterministic blackbox checks in isolated temporary directories and random ports, never touch live host services, and report evidence-based pass/fail results without speculation.'
};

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
      continue;
    }
    const legacyPrompt = LEGACY_SEED_PROMPTS[seed.id];
    if (legacyPrompt && current.appendSystemPrompt === legacyPrompt) {
      profiles.upsertProfile({ ...current, appendSystemPrompt: seed.appendSystemPrompt });
    }
  }
}

function createInMemoryRoleMetadataStore(): RoleMetadataStore {
  const roles = new Map<string, RoleMetadata>();
  const snapshot = (profileId: string): RoleMetadata =>
    roles.get(profileId) ?? {
      profileId,
      studioAuthority: profileId === 'manager',
      archived: false,
      revision: 1,
      memoryConnectionIds: []
    };
  const clone = (entry: RoleMetadata): RoleMetadata => ({
    ...entry,
    ...(entry.ephemeral ? { ephemeral: { ...entry.ephemeral } } : {}),
    ...(entry.model ? { model: { ...entry.model } } : {}),
    ...(entry.thinking ? { thinking: { ...entry.thinking } } : {}),
    ...(entry.memoryConnectionIds ? { memoryConnectionIds: [...entry.memoryConnectionIds] } : {})
  });
  return {
    get(profileId: string): RoleMetadata {
      return clone(snapshot(profileId));
    },
    setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata {
      const next: RoleMetadata = { ...snapshot(profileId), studioAuthority };
      roles.set(profileId, next);
      return clone(next);
    },
    update(profileId: string, patch: RoleMetadataPatch): RoleMetadata {
      const existing = snapshot(profileId);
      const next: RoleMetadata = {
        ...existing,
        ...(patch.studioAuthority !== undefined
          ? { studioAuthority: patch.studioAuthority }
          : {}),
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
        ...(patch.revision !== undefined
          ? { revision: Math.max(1, Math.trunc(patch.revision)) }
          : {}),
        ...(patch.runtimeConfigId !== undefined
          ? { runtimeConfigId: patch.runtimeConfigId }
          : {}),
        ...(patch.model !== undefined
          ? {
              model:
                patch.model === null
                  ? null
                  : {
                      ...(patch.model.providerId ? { providerId: patch.model.providerId } : {}),
                      modelId: patch.model.modelId
                    }
            }
          : {}),
        ...(patch.thinking !== undefined
          ? {
              thinking:
                patch.thinking === null
                  ? null
                  : { ...(patch.thinking.variant ? { variant: patch.thinking.variant } : {}) }
            }
          : {}),
        ...(patch.memoryConnectionIds !== undefined
          ? { memoryConnectionIds: [...patch.memoryConnectionIds] }
          : {})
      };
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
      for (const [profileId, entry] of roles) {
        if (entry.ephemeral?.demandId !== demandId || entry.ephemeral.archived) continue;
        roles.set(profileId, {
          ...entry,
          ephemeral: { ...entry.ephemeral, archived: true, archivedAt: new Date().toISOString() }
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
        : typeof record.instructions === 'string'
          ? record.instructions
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

const UI_TO_L2_PERMISSION: Readonly<Record<string, 'full-access' | 'read-only' | 'inherit'>> = {
  plan: 'read-only',
  'read-only': 'read-only',
  'full-access': 'full-access',
  inherit: 'inherit'
};

function l2PermissionToUi(mode: string | undefined): 'plan' | 'full-access' | 'inherit' | null {
  if (mode === 'read-only') return 'plan';
  if (mode === 'full-access' || mode === 'inherit') return mode;
  return null;
}

function parseIncludeArchived(rawQuery: unknown): boolean {
  if (typeof rawQuery !== 'object' || rawQuery === null) return false;
  const query = rawQuery as Record<string, unknown>;
  const value = query.includeArchived;
  return value === true || value === 'true' || value === '1' || value === 1;
}

function normalizeUiModel(value: unknown): { readonly providerId?: string; readonly modelId: string } | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.modelId !== 'string' || record.modelId.trim().length === 0) return undefined;
  return {
    ...(typeof record.providerId === 'string' && record.providerId.trim().length > 0
      ? { providerId: record.providerId.trim() }
      : {}),
    modelId: record.modelId.trim()
  };
}

function normalizeUiThinking(value: unknown): { readonly variant?: string } | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.variant === 'string' && record.variant.trim().length > 0
      ? { variant: record.variant.trim() }
      : {})
  };
}

function parseUiResources(value: unknown): {
  readonly skills: string[];
  readonly mcps: string[];
  readonly memories: string[];
} | null {
  if (!Array.isArray(value)) return null;
  const skills: string[] = [];
  const mcps: string[] = [];
  const memories: string[] = [];
  for (const entry of value) {
    const resourceId =
      typeof entry === 'string'
        ? entry
        : typeof entry === 'object' && entry !== null && !Array.isArray(entry)
          ? (entry as Record<string, unknown>).resourceId
          : undefined;
    if (typeof resourceId !== 'string' || resourceId.trim().length === 0) continue;
    const id = resourceId.trim();
    if (id.startsWith('skill:')) {
      const slug = id.slice('skill:'.length).trim();
      if (slug.length > 0 && !skills.includes(slug)) skills.push(slug);
    } else if (id.startsWith('mcp:')) {
      const name = id.slice('mcp:'.length).trim();
      if (name.length > 0 && !mcps.includes(name)) mcps.push(name);
    } else if (id.startsWith('mem:')) {
      if (!memories.includes(id)) memories.push(id);
    }
  }
  return { skills, mcps, memories };
}

function stringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function unwrapDraft(raw: unknown): unknown {
  if (
    raw &&
    typeof raw === 'object' &&
    'draft' in raw &&
    (raw as { readonly draft?: unknown }).draft &&
    typeof (raw as { readonly draft?: unknown }).draft === 'object'
  ) {
    return (raw as { readonly draft: unknown }).draft;
  }
  return raw;
}

interface AgentBuilderExecutionRecord {
  readonly executionId: string;
  state: 'running' | 'succeeded' | 'failed' | 'interrupted';
  draft?: {
    readonly name: string;
    readonly description: string;
    readonly instructions: string;
  };
  errorMessage?: string;
}

export function createRolesModule(options: RolesModuleOptions): RolesModule {
  const { profiles, resolveRuntimeCapabilities } = options;
  seedCleanroomProfiles(profiles);
  const metadataStore: RoleMetadataStore =
    options.roleMetadataStore ?? createInMemoryRoleMetadataStore();
  const metadataFacade = options.metadataFacade ?? null;
  const recentChatsPort =
    options.roleRecentChatsPort ?? options.recentChatsPort ?? options.recentChatsReader;
  const aiDraftGenerator = options.aiDraftGenerator ?? defaultAiDraftGenerator();

  const runtimeConfigStore: RuntimeConfigStore | null = options.runtimeConfigStore ?? null;
  const defaultRuntimeId = options.defaultRuntimeId ?? 'claude';
  const builderExecutions = new Map<string, AgentBuilderExecutionRecord>();

  const upsertProfile = (profile: AgentProfile, patch?: RoleMetadataPatch): AgentProfile => {
    const withPatch = patch ? applyRoleMetadataPatchToProfile(profile, patch) : profile;
    const prepared = metadataFacade ? metadataFacade.prepareProfileUpsert(withPatch) : withPatch;
    const saved = profiles.upsertProfile(prepared);
    metadataFacade?.acknowledgeProfileUpsert(saved.id);
    return saved;
  };

  const ensureRuntimeConfigForProfile = (profile: AgentProfile): RuntimeConfig | null => {
    const metadata = metadataStore.get(profile.id);
    const wantedId = metadata.runtimeConfigId ?? `rcfg_${profile.id}`;
    let config = runtimeConfigStore?.get(wantedId) ?? null;
    if (!config && runtimeConfigStore) {
      config = runtimeConfigStore.ensureDefault({
        runtimeConfigId: wantedId,
        profileId: profile.id,
        name: profile.name,
        description: profile.description,
        runtimeId: profile.preferredRuntimeId ?? defaultRuntimeId
      });
    }
    return config;
  };

  const ensureAllRuntimeConfigs = (): void => {
    for (const profile of profiles.listProfiles()) {
      if (profile.id.startsWith(SHADOW_PROFILE_PREFIX)) continue;
      ensureRuntimeConfigForProfile(profile);
    }
  };

  const uiRole = async (profile: AgentProfile): Promise<Record<string, unknown>> => {
    const config = ensureRuntimeConfigForProfile(profile);
    const metadata = metadataStore.get(profile.id);
    const runtimeConfigId =
      metadata.runtimeConfigId ?? config?.runtimeConfigId ?? `rcfg_${profile.id}`;
    const resources = [
      ...(profile.skillSlugs ?? []).map((slug) => ({ resourceId: `skill:${slug}`, revision: 1 })),
      ...(profile.mcpServerNames ?? []).map((name) => ({ resourceId: `mcp:${name}`, revision: 1 })),
      ...(metadata.memoryConnectionIds ?? []).map((id) => ({ resourceId: id, revision: 1 }))
    ];
    return {
      roleId: profile.id,
      name: profile.name,
      description: profile.description,
      instructions: profile.appendSystemPrompt ?? profile.systemPrompt ?? '',
      avatar: profile.avatar ?? null,
      archived: metadata.archived === true || metadata.ephemeral?.archived === true,
      revision: metadata.revision ?? 1,
      runtimeConfigId,
      resources,
      permissionMode: l2PermissionToUi(profile.permissions?.mode),
      studioAuthority: metadata.studioAuthority === true,
      model: metadata.model ?? null,
      thinking: metadata.thinking ?? null,
      runnable: Boolean(
        runtimeConfigStore?.get(runtimeConfigId)?.runtimeId ?? profile.preferredRuntimeId
      ),
      ...(metadata.ephemeral ? { ephemeral: { ...metadata.ephemeral } } : {})
    };
  };

  const buildUiProfile = (
    rawBody: Record<string, unknown>,
    roleId: string,
    existing: AgentProfile | null
  ): { readonly profile: AgentProfile; readonly metadataPatch: RoleMetadataPatch } => {
    const name =
      typeof rawBody.name === 'string' && rawBody.name.trim().length > 0
        ? rawBody.name.trim()
        : (existing?.name ?? '未命名智能体');
    const description =
      typeof rawBody.description === 'string'
        ? rawBody.description
        : (existing?.description ?? '');
    const avatar =
      rawBody.avatar === null
        ? undefined
        : typeof rawBody.avatar === 'string' && rawBody.avatar.trim().length > 0
          ? rawBody.avatar.trim()
          : existing?.avatar;
    let skillSlugs = existing ? [...existing.skillSlugs] : [];
    let mcpServerNames = existing ? [...existing.mcpServerNames] : [];
    let memoryConnectionIds: string[] | undefined;
    const parsedResources = parseUiResources(rawBody.resources);
    if (parsedResources) {
      skillSlugs = parsedResources.skills;
      mcpServerNames = parsedResources.mcps;
      memoryConnectionIds = parsedResources.memories;
    } else {
      const incomingSkills = stringArray(rawBody.skillSlugs);
      if (incomingSkills) skillSlugs = [...new Set(incomingSkills.map((entry) => entry.trim()).filter(Boolean))];
      const incomingMcps = stringArray(rawBody.mcpServerNames);
      if (incomingMcps) mcpServerNames = [...new Set(incomingMcps.map((entry) => entry.trim()).filter(Boolean))];
      const incomingMemories = stringArray(rawBody.memoryConnectionIds);
      if (incomingMemories) memoryConnectionIds = [...new Set(incomingMemories.map((entry) => entry.trim()).filter(Boolean))];
    }
    let permissions = existing?.permissions;
    if (rawBody.permissionMode !== undefined) {
      if (rawBody.permissionMode === null || rawBody.permissionMode === '') {
        permissions = undefined;
      } else if (typeof rawBody.permissionMode === 'string') {
        const mapped = UI_TO_L2_PERMISSION[rawBody.permissionMode];
        if (!mapped) {
          throw badRequest('permissionMode must be plan, full-access, or inherit');
        }
        permissions = { ...(existing?.permissions ?? {}), mode: mapped };
      } else {
        throw badRequest('permissionMode must be a string or null');
      }
    } else if (rawBody.permissions !== undefined) {
      permissions = normalizePermissions(
        rawBody.permissions,
        existing?.permissions?.mode ?? 'full-access'
      ) as AgentProfile['permissions'];
    }
    const instructions =
      typeof rawBody.instructions === 'string'
        ? rawBody.instructions
        : typeof rawBody.appendSystemPrompt === 'string'
          ? rawBody.appendSystemPrompt
          : typeof rawBody.systemPrompt === 'string'
            ? rawBody.systemPrompt
            : existing?.appendSystemPrompt;
    const existingMetadata = metadataStore.get(roleId);
    const requestedRuntimeConfigId =
      typeof rawBody.runtimeConfigId === 'string' && rawBody.runtimeConfigId.trim().length > 0
        ? rawBody.runtimeConfigId.trim()
        : existingMetadata.runtimeConfigId;
    const cfg = requestedRuntimeConfigId
      ? runtimeConfigStore?.get(requestedRuntimeConfigId) ?? null
      : null;
    let normalizedModel: { readonly providerId?: string; readonly modelId: string } | null | undefined;
    if (Object.hasOwn(rawBody, 'model')) {
      normalizedModel = normalizeUiModel(rawBody.model);
      if (normalizedModel === undefined) {
        throw badRequest('model must be an object with modelId or null');
      }
    }
    const explicitPreferredRuntime =
      typeof rawBody.preferredRuntimeId === 'string' &&
      rawBody.preferredRuntimeId.trim().length > 0
        ? rawBody.preferredRuntimeId.trim()
        : undefined;
    const preferredRuntimeId =
      explicitPreferredRuntime ??
      cfg?.runtimeId ??
      existing?.preferredRuntimeId;
    const explicitPreferredModel =
      typeof rawBody.preferredModel === 'string' && rawBody.preferredModel.trim().length > 0
        ? rawBody.preferredModel.trim()
        : undefined;
    const preferredModel =
      explicitPreferredModel ??
      (Object.hasOwn(rawBody, 'model')
        ? (normalizedModel?.modelId ?? cfg?.model?.modelId)
        : (cfg?.model?.modelId ?? existing?.preferredModel));
    const preferredProviderId =
      explicitPreferredModel !== undefined
        ? undefined
        : Object.hasOwn(rawBody, 'model')
          ? normalizedModel !== null && normalizedModel !== undefined
            ? normalizedModel.providerId
            : cfg?.model?.providerId
          : (cfg?.model?.providerId ?? existing?.preferredProviderId);
    const normalizedThinking = Object.hasOwn(rawBody, 'thinking')
      ? normalizeUiThinking(rawBody.thinking)
      : undefined;
    if (Object.hasOwn(rawBody, 'thinking') && normalizedThinking === undefined) {
      throw badRequest('thinking must be an object or null');
    }
    const preferredEffort =
      Object.hasOwn(rawBody, 'thinking')
        ? (normalizedThinking && normalizedThinking !== null && normalizedThinking.variant
            ? normalizedThinking.variant
            : (cfg?.thinking?.variant ?? existing?.preferredEffort))
        : (cfg?.thinking?.variant ?? existing?.preferredEffort);
    const profile: AgentProfile = {
      id: roleId,
      name,
      description,
      ...(avatar !== undefined ? { avatar } : {}),
      ...(instructions !== undefined ? { appendSystemPrompt: instructions } : {}),
      skillSlugs,
      mcpServerNames,
      ...(permissions !== undefined ? { permissions } : {}),
      ...(preferredRuntimeId
        ? { preferredRuntimeId: preferredRuntimeId as AgentProfile['preferredRuntimeId'] }
        : {}),
      ...(preferredProviderId ? { preferredProviderId } : {}),
      ...(preferredModel ? { preferredModel } : {}),
      ...(preferredEffort ? { preferredEffort } : {}),
      ...(existing?.compaction ? { compaction: existing.compaction } : {}),
      ...(rawBody.nativeAutoMemory === 'inherit' || rawBody.nativeAutoMemory === 'off'
        ? { nativeAutoMemory: rawBody.nativeAutoMemory }
        : existing?.nativeAutoMemory
          ? { nativeAutoMemory: existing.nativeAutoMemory }
          : {}),
      ...(Array.isArray(rawBody.pluginIds)
        ? { pluginIds: stringArray(rawBody.pluginIds) ?? [] }
        : existing?.pluginIds
          ? { pluginIds: [...existing.pluginIds] }
          : {}),
      ...(existing?.metadata ? { metadata: { ...existing.metadata } } : {})
    };
    let metadataPatch: RoleMetadataPatch = {
      ...(memoryConnectionIds !== undefined ? { memoryConnectionIds } : {}),
      ...(typeof rawBody.runtimeConfigId === 'string' &&
      rawBody.runtimeConfigId.trim().length > 0
        ? { runtimeConfigId: rawBody.runtimeConfigId.trim() }
        : {}),
      ...(cfg
        ? {
            authSource: cfg.authSource,
            credentialIds: [...cfg.credentialIds],
            runtimeConfigName: cfg.name,
            runtimeConfigDescription: cfg.description,
            runtimeConfigArchived: cfg.archived
          }
        : {})
    };
    if (normalizedModel !== undefined) {
      metadataPatch = { ...metadataPatch, model: normalizedModel };
    }
    if (Object.hasOwn(rawBody, 'thinking')) {
      const thinking = normalizedThinking;
      if (thinking === undefined) {
        throw badRequest('thinking must be an object or null');
      }
      metadataPatch = { ...metadataPatch, thinking };
    }
    return { profile, metadataPatch };
  };

  ensureAllRuntimeConfigs();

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
      app.get('/api/runtime-configs', async (request) => {
        ensureAllRuntimeConfigs();
        const includeArchived = parseIncludeArchived(request.query);
        return wrapUiData(runtimeConfigStore?.list(includeArchived) ?? []);
      });

      app.post('/api/runtime-configs', async (request) => {
        if (!runtimeConfigStore) {
          throw badRequest('Runtime config store is unavailable', 'runtime_configs_unavailable');
        }
        const body = asRecord(request.body);
        if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
          throw badRequest('runtimeId must be a non-empty string');
        }
        if (
          body.authSource !== undefined &&
          body.authSource !== 'native_current' &&
          body.authSource !== 'workbench_credential'
        ) {
          throw badRequest('authSource must be native_current or workbench_credential');
        }
        if (body.credentialIds !== undefined && !Array.isArray(body.credentialIds)) {
          throw badRequest('credentialIds must be an array of strings');
        }
        const credentialIds = Array.isArray(body.credentialIds)
          ? body.credentialIds.filter((entry): entry is string => typeof entry === 'string')
          : [];
        const model = Object.hasOwn(body, 'model') ? normalizeUiModel(body.model) : undefined;
        if (Object.hasOwn(body, 'model') && model === undefined) {
          throw badRequest('model must be an object with modelId or null');
        }
        const thinking = Object.hasOwn(body, 'thinking')
          ? normalizeUiThinking(body.thinking)
          : undefined;
        if (Object.hasOwn(body, 'thinking') && thinking === undefined) {
          throw badRequest('thinking must be an object or null');
        }
        const config = runtimeConfigStore.create({
          runtimeId: body.runtimeId.trim(),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...(body.authSource === 'native_current' || body.authSource === 'workbench_credential'
            ? { authSource: body.authSource }
            : {}),
          credentialIds,
          ...(model !== undefined ? { model } : {}),
          ...(thinking !== undefined ? { thinking } : {})
        });
        options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
        return wrapUiData(config);
      });

      app.patch('/api/runtime-configs/:runtimeConfigId', async (request) => {
        if (!runtimeConfigStore) {
          throw badRequest('Runtime config store is unavailable', 'runtime_configs_unavailable');
        }
        const params = (request.params ?? {}) as { runtimeConfigId?: string };
        const runtimeConfigId =
          typeof params.runtimeConfigId === 'string' ? params.runtimeConfigId.trim() : '';
        if (runtimeConfigId.length === 0) throw badRequest('runtimeConfigId is required');
        const existing = runtimeConfigStore.get(runtimeConfigId);
        if (!existing) {
          throw notFound(`Runtime config not found: ${runtimeConfigId}`, 'runtime_config_not_found');
        }
        const body = asRecord(request.body);
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          if (body.expectedRevision !== existing.revision) {
            throw conflict(
              `Runtime config revision conflict: expected ${body.expectedRevision}, current ${existing.revision}`,
              'revision_conflict'
            );
          }
        }
        if (
          body.runtimeId !== undefined &&
          (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0)
        ) {
          throw badRequest('runtimeId must be a non-empty string');
        }
        if (
          body.authSource !== undefined &&
          body.authSource !== 'native_current' &&
          body.authSource !== 'workbench_credential'
        ) {
          throw badRequest('authSource must be native_current or workbench_credential');
        }
        if (body.credentialIds !== undefined && !Array.isArray(body.credentialIds)) {
          throw badRequest('credentialIds must be an array of strings');
        }
        const model = Object.hasOwn(body, 'model') ? normalizeUiModel(body.model) : undefined;
        if (Object.hasOwn(body, 'model') && model === undefined) {
          throw badRequest('model must be an object with modelId or null');
        }
        const thinking = Object.hasOwn(body, 'thinking')
          ? normalizeUiThinking(body.thinking)
          : undefined;
        if (Object.hasOwn(body, 'thinking') && thinking === undefined) {
          throw badRequest('thinking must be an object or null');
        }
        const updated = runtimeConfigStore.update(runtimeConfigId, {
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...(typeof body.runtimeId === 'string' ? { runtimeId: body.runtimeId.trim() } : {}),
          ...(body.authSource === 'native_current' || body.authSource === 'workbench_credential'
            ? { authSource: body.authSource }
            : {}),
          ...(Array.isArray(body.credentialIds)
            ? {
                credentialIds: body.credentialIds.filter(
                  (entry): entry is string => typeof entry === 'string'
                )
              }
            : {}),
          ...(Object.hasOwn(body, 'model') ? { model: model ?? null } : {}),
          ...(Object.hasOwn(body, 'thinking') ? { thinking: thinking ?? null } : {})
        });
        if (!updated) {
          throw notFound(`Runtime config not found: ${runtimeConfigId}`, 'runtime_config_not_found');
        }
        if (!metadataFacade) {
          for (const profile of profiles.listProfiles()) {
            if (profile.id.startsWith(SHADOW_PROFILE_PREFIX)) continue;
            if (metadataStore.get(profile.id).runtimeConfigId !== runtimeConfigId) continue;
            const nextProfile = {
              ...profile,
              preferredRuntimeId: updated.runtimeId as AgentProfile['preferredRuntimeId'],
              ...(updated.model?.modelId ? { preferredModel: updated.model.modelId } : {})
            };
            if (!updated.model?.modelId) {
              delete (nextProfile as { preferredModel?: string }).preferredModel;
            }
            profiles.upsertProfile(nextProfile);
          }
        }
        options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
        return wrapUiData(updated);
      });

      app.get('/api/roles', async (request) => {
        ensureAllRuntimeConfigs();
        const visibleProfiles = profiles
          .listProfiles()
          .filter((profile) => !profile.id.startsWith(SHADOW_PROFILE_PREFIX));
        if (isUiClientRequest(request)) {
          const includeArchived = parseIncludeArchived(request.query);
          const uiRoles = await Promise.all(visibleProfiles.map((profile) => uiRole(profile)));
          return wrapUiData(
            includeArchived ? uiRoles : uiRoles.filter((role) => role.archived !== true)
          );
        }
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
        const ui = isUiClientRequest(request);
        const rawBody = asRecord(request.body);
        if (
          rawBody.studioAuthority !== undefined &&
          typeof rawBody.studioAuthority !== 'boolean'
        ) {
          throw badRequest('studioAuthority must be a boolean');
        }
        const looksUi =
          ui ||
          rawBody.id === undefined ||
          rawBody.resources !== undefined ||
          rawBody.instructions !== undefined ||
          rawBody.runtimeConfigId !== undefined ||
          rawBody.permissionMode !== undefined ||
          rawBody.thinking !== undefined ||
          rawBody.model !== undefined;
        if (!looksUi) {
          const body = stripProfileMetadata(rawBody);
          const profile = upsertProfile(body as unknown as AgentProfile);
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
          ensureRuntimeConfigForProfile(profile);
          options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
          const compatibility = await validateCompatibility(profile);
          return { role: await publicRole(profile), compatibility };
        }
        const explicitId =
          typeof rawBody.id === 'string' && rawBody.id.trim().length > 0
            ? rawBody.id.trim()
            : null;
        const provisionalName =
          typeof rawBody.name === 'string' && rawBody.name.trim().length > 0
            ? rawBody.name.trim()
            : '未命名智能体';
        let roleId = explicitId ?? slugifyRoleId(provisionalName);
        if (!explicitId) {
          let suffix = 2;
          while (profiles.getProfile(roleId)) {
            roleId = `${slugifyRoleId(provisionalName)}-${suffix}`;
            suffix += 1;
          }
        }
        const existing = explicitId ? profiles.getProfile(roleId) : null;
        const built = buildUiProfile(rawBody, roleId, existing);
        const previousMetadata = metadataStore.get(roleId);
        const studioAuthority =
          typeof rawBody.studioAuthority === 'boolean'
            ? rawBody.studioAuthority
            : existing
              ? previousMetadata.studioAuthority === true
              : roleId === 'manager';
        const profile = upsertProfile(built.profile, {
          ...built.metadataPatch,
          studioAuthority,
          archived: false
        });
        ensureRuntimeConfigForProfile(profile);
        options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
        const compatibility = await validateCompatibility(profile);
        if (ui) return wrapUiData(await uiRole(profile));
        return { role: await publicRole(profile), compatibility };
      });

      app.patch('/api/roles/:id', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        const existing = profiles.getProfile(id);
        if (!existing) throw notFound(`Role not found: ${id}`);
        const rawBody = asRecord(request.body);
        if (
          rawBody.studioAuthority !== undefined &&
          typeof rawBody.studioAuthority !== 'boolean'
        ) {
          throw badRequest('studioAuthority must be a boolean');
        }
        const metadata = metadataStore.get(id);
        const currentRevision = metadata.revision ?? 1;
        if (rawBody.expectedRevision !== undefined) {
          if (
            typeof rawBody.expectedRevision !== 'number' ||
            !Number.isInteger(rawBody.expectedRevision) ||
            rawBody.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          if (rawBody.expectedRevision !== currentRevision) {
            throw conflict(
              `Role revision conflict: expected ${rawBody.expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        const built = buildUiProfile(rawBody, id, existing);
        const profile = upsertProfile(built.profile, {
          ...built.metadataPatch,
          studioAuthority:
            typeof rawBody.studioAuthority === 'boolean'
              ? rawBody.studioAuthority
              : metadata.studioAuthority === true
        });
        ensureRuntimeConfigForProfile(profile);
        options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
        return wrapUiData(await uiRole(profile));
      });

      app.post('/api/roles/:id/archive', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        const profile = profiles.getProfile(id);
        if (!profile) throw notFound(`Role not found: ${id}`);
        const body = optionalRecord(request.body);
        const metadata = metadataStore.get(id);
        const currentRevision = metadata.revision ?? 1;
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          if (body.expectedRevision !== currentRevision) {
            throw conflict(
              `Role revision conflict: expected ${body.expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        metadataStore.update(id, { archived: true });
        options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
        return wrapUiData(await uiRole(profile));
      });

      app.post('/api/roles/:id/unarchive', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('Role id is required');
        const profile = profiles.getProfile(id);
        if (!profile) throw notFound(`Role not found: ${id}`);
        const body = optionalRecord(request.body);
        const metadata = metadataStore.get(id);
        const currentRevision = metadata.revision ?? 1;
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          if (body.expectedRevision !== currentRevision) {
            throw conflict(
              `Role revision conflict: expected ${body.expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        metadataStore.update(id, { archived: false });
        options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
        return wrapUiData(await uiRole(profile));
      });

      app.post('/api/agent-builder/turns', async (request) => {
        const body = asRecord(request.body);
        const userRequest =
          typeof body.userRequest === 'string' ? body.userRequest.trim() : '';
        if (userRequest.length === 0) {
          throw badRequest('userRequest must be a non-empty string');
        }
        if (body.runtimeId !== undefined && typeof body.runtimeId !== 'string') {
          throw badRequest('runtimeId must be a string');
        }
        if (body.model !== undefined && typeof body.model !== 'string') {
          throw badRequest('model must be a string');
        }
        const executionId = `ab-${randomUUID()}`;
        builderExecutions.set(executionId, { executionId, state: 'running' });
        const draftRequest: RoleAiDraftRequest = {
          request: userRequest,
          ...(typeof body.runtimeId === 'string' && body.runtimeId.trim().length > 0
            ? { runtimeId: body.runtimeId.trim() }
            : {}),
          ...(typeof body.model === 'string' && body.model.trim().length > 0
            ? { model: body.model.trim() }
            : {})
        };
        void (async () => {
          try {
            const rawDraft =
              typeof aiDraftGenerator === 'function'
                ? await aiDraftGenerator(draftRequest)
                : typeof aiDraftGenerator.generate === 'function'
                  ? await aiDraftGenerator.generate(draftRequest)
                  : await (
                      aiDraftGenerator as unknown as {
                        create: (
                          request: RoleAiDraftRequest
                        ) => Promise<RoleAiDraft> | RoleAiDraft;
                      }
                    ).create(draftRequest);
            const current = builderExecutions.get(executionId);
            if (!current || current.state !== 'running') return;
            const draft = normalizeAiDraft(unwrapDraft(rawDraft), draftRequest.request);
            builderExecutions.set(executionId, {
              executionId,
              state: 'succeeded',
              draft: {
                name: draft.name,
                description: draft.description,
                instructions: draft.appendSystemPrompt ?? draft.systemPrompt ?? ''
              }
            });
          } catch (error) {
            const current = builderExecutions.get(executionId);
            if (!current || current.state !== 'running') return;
            builderExecutions.set(executionId, {
              executionId,
              state: 'failed',
              errorMessage: error instanceof Error ? error.message : String(error)
            });
          }
        })();
        return wrapUiData({ executionId, state: 'running' });
      });

      app.get('/api/agent-builder/turns/:executionId', async (request) => {
        const params = (request.params ?? {}) as { executionId?: string };
        const executionId =
          typeof params.executionId === 'string' ? params.executionId.trim() : '';
        if (executionId.length === 0) throw badRequest('executionId is required');
        const execution = builderExecutions.get(executionId);
        if (!execution) {
          throw notFound(`Agent builder execution not found: ${executionId}`, 'execution_not_found');
        }
        return wrapUiData({
          executionId: execution.executionId,
          state: execution.state,
          ...(execution.draft ? { draft: execution.draft } : {}),
          ...(execution.errorMessage ? { errorMessage: execution.errorMessage } : {})
        });
      });

      app.post('/api/agent-builder/turns/:executionId/interrupt', async (request) => {
        const params = (request.params ?? {}) as { executionId?: string };
        const executionId =
          typeof params.executionId === 'string' ? params.executionId.trim() : '';
        if (executionId.length === 0) throw badRequest('executionId is required');
        const execution = builderExecutions.get(executionId);
        if (!execution) {
          throw notFound(`Agent builder execution not found: ${executionId}`, 'execution_not_found');
        }
        if (execution.state === 'running') execution.state = 'interrupted';
        return wrapUiData({ interrupted: true });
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
        const profile = upsertProfile({ ...body, id } as unknown as AgentProfile);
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
        options.uiEvents?.publish('catalog.changed', { resource: 'roles' });
        if (isUiClientRequest(request)) {
          return wrapUiData({ deleted: true, roleId: id });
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
