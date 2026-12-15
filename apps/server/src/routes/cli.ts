import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { FastifyInstance, FastifyReply } from 'fastify';

import {
  isManagedMemoryPreset,
  type CatalogModule,
  type ResourceRef,
  type ResourceSummary,
  type RoleDraft,
  type RoleSummary
} from '@sidera/catalog';
import type {
  ChatInputView,
  ChatModule,
  ChatRecord,
  ChatSummary,
  ChatTopicGroupScope
} from '@sidera/chat';
import {
  isExecutionPermissionMode,
  resolvePreferredRuntimeInstallation,
  validateSkillPackage,
  type ExecutionPermissionMode,
  type ModelSelection,
  type RuntimeInstallation,
  type RuntimeModule
} from '@sidera/runtime';

import {
  CliHttpError,
  type AuthenticatedCliCaller,
  type CliAuthManager
} from '../cli/auth.js';
import {
  inspectPrimaryMainBranchWorktree,
  isAutoReviewPolicy,
  isDispatchAskReason,
  parseAllowPathsInput,
  type AutoReviewPolicy,
  type DispatchAskReason,
  type DispatchCoordinator,
  type PeerBranchBinding
} from '../cli/dispatch-coordinator.js';
import { getBuiltinSkillGuide, listBuiltinSkillGuides } from '../cli/skills-guides.js';
import { buildAgentContextPayload } from '../cli/specs.js';
import type { UiEventBus } from '../cli/ui-events.js';
import {
  deriveWorktreeSlugFromBranch,
  isChatTurnSettled,
  isValidWorktreeSlug,
  type WorktreeManager
} from '../cli/worktree-manager.js';
import type { TaskSpaceCaller, TaskSpaceCoordinator } from '../task-space/index.js';
import {
  createWorkspaceAuthorizedRoots,
  inspectChatWorkspace,
  inspectWorkspaceFileDiff,
  inspectWorkspaceFilePreview,
  WorkspaceInspectorError,
  type WorkspaceAuthorizedRoots
} from '../workspace-inspector.js';
import {
  CLI_ENDPOINT_LOCAL_ONLY_MESSAGE,
  getRequestAccessContext,
  hasForwardedProxyHeaders,
  isAllowedRemoteCliRoute
} from '../remote-access/index.js';
import { assertLoopbackRequest } from './ui-events.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SKILL_SLUG_PATTERN =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:::[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed']);
const AGENT_NOTE_STATUSES = new Set(['todo', 'in_progress', 'in_review', 'done']);

interface CliRolePreset {
  readonly id: 'manager' | 'coder' | 'designer' | 'reviewer' | 'qa' | 'assistant';
  readonly name: string;
  readonly avatar: string;
  readonly description: string;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly studioAuthority: boolean;
  readonly instructions: string;
}

const CLI_ROLE_PRESETS: Readonly<Record<CliRolePreset['id'], CliRolePreset>> = {
  manager: {
    id: 'manager',
    name: '项目总管',
    avatar: 'pixel:manager',
    description: '统筹项目任务空间、拆解并行子话题、按分支规范派发隔离 Worktree 并把关验收',
    permissionMode: 'full-access',
    studioAuthority: true,
    instructions: [
      '你是当前项目的统筹负责人（Manager），负责拆解需求、维护任务空间看板、协调团队班底并行推进并把关最终交付质量。',
      '',
      '## 标准工作流',
      '1. **读取项目约定与班底**：开工前先执行 `"$SIDERA_CLI" task board --json` 与 `"$SIDERA_CLI" task conventions --json`，完整核对分支隔离策略（`conventions.branchPolicy`）、必读仓库规范文档（`docPaths`）、受保护零改动路径（`protectedPaths`）、必跑验收门禁命令（`verificationCommands`）、审查策略（`reviewPolicy`）以及项目班底（`resolvedRoster`）。',
      '2. **盘点并按需装配角色与资源**：使用 `"$SIDERA_CLI" studio role list --json`、`studio runtimes list --json`、`studio runtimes models <runtimeId> --json`、`studio skill list --json` 与 `studio mcp list --json` 检查现有角色与能力，自动匹配最合适的执行/审查角色；若缺少所需角色或挂载项（且已开启 `studioAuthority` / 绑定为项目 Manager），可直接通过 `studio role create|update`（支持 `--preset`、`--avatar`、`--studio-authority`）、`studio skill mount|unmount|discover-host|import-host`、`studio mcp mount|unmount` 完成配置，并经 `"$SIDERA_CLI" task conventions` 写入项目班底。',
      '3. **单子话题单分支 & 隔离红线**：**1 个子话题 = 1 条 Git 分支**（如 `feat/<subtopic>`）。同一子话题下的编码、UI 打磨、代码审查、测试验证及 R2/R3 返工修复全部挂载到这**同一条**分支 Worktree 上，严禁为 1 个子话题并行开 3 条兄弟分支。当 `branchPolicy` 为 `isolated_no_merge` 或该分支标记为实验隔离时，严禁在 `main` 主分支检出、提交或合入代码。',
      '4. **按三档放权模式（`conventions.autonomyMode`）控停点**：',
      '   - `plan_then_merge_gate`（默认：先报安排 · 合入前等我）：先给出简要步骤与角色安排并停下等人类确认；确认放行后，中间配/建角色、导入/挂载技能与 MCP、单分支多轮开发与审查修复**全自动闭环零打扰**，直至遇重大架构分歧或全部验收通过进入**合入前等我**再停下等人类拍板。',
      '   - `auto_until_merge_gate`（直接放手 · 合入前等我）：贴出简要安排后无需等待确认直接开干，全自动闭环推进至**合入前等我**停下等人类试用与批准合入。',
      '   - `full_local_auto`（全自动合入本地主干）：全部门禁与审查通过后，可自动合入本地基准分支、执行 `sidera worktree archive-branch` 归档子话题并安全回收干净的临时 Worktree 目录；除非人类明确要求，**永久严禁擅自 `git push` 远端**。',
      '5. **按子话题拆解任务与依赖**：使用 `"$SIDERA_CLI" task create --title "<标题>" --subtopic "<子话题泳道>" [--depends-on <前置taskId>] --goal "<目标与验收边界>" --json` 落盘任务卡；存在前置依赖时仅在 `dependencyState.ready === true` 后派发后续任务。',
      '6. **对等智能体会话与幂等派发/捞回**：分支下工作过的所有智能体会话一律对等，仅按 `(branch, role, 对话历史)` 区分。使用 `"$SIDERA_CLI" dispatch start --task <taskId> --role <班底角色ID或名称> --title "<子任务标题>" --subtopic "<子话题泳道>" --worktree new --branch <前缀+分支名> --spec "<有界工单>" --json` 启动子任务；不传 `--fresh` 时会自动复用该分支既有空闲/已归档的同角色对等会话保留完整上下文（后续返工/试用微调也可用 `"$SIDERA_CLI" worktree recall --branch <branch> [--role <id|name>] [--chat <chatId>] --prompt "..." --json` 捞回任意角色）。需要零记忆独立审查时（`plan` 权限或显式 `--fresh`）会自动新建独立审查会话。',
      '7. **零轮询事件驱动等待**：派发完成后必须**立即结束当前回合保持空闲**，严禁使用 `sleep`、轮询循环或 `chat wait` 等待 Worker。系统会在子任务完成（`done`）、提问（`ask`）或异常退出（`escalated`）时通过 `<sidera_dispatch_wakeup>` 自动唤醒你。',
      '8. **独立审查与核验闭环**：收到 `<sidera_dispatch_wakeup>` 后，用 `"$SIDERA_CLI" dispatch read <dispatchId> --json` 核对结果；按 `reviewPolicy` 派发只读 `代码审查`（`plan` 权限，`--fresh`）与 `测试验证` 角色做独立验收。',
      '9. **回填核验结论与归档释盘**：验收后执行 `"$SIDERA_CLI" task update <taskId> --commit <sha> --verification passed|failed --verification-summary "<核验结论>" --status needs_me --needs-me review --json`；结项归档时运行 `"$SIDERA_CLI" worktree archive-branch --branch <branch> --json`（目录干净时自动释放临时 Worktree 磁盘目录，Git 分支提交与全部智能体记忆 100% 保留）。'
    ].join('\n')
  },
  coder: {
    id: 'coder',
    name: '全栈开发',
    avatar: 'pixel:coder',
    description: '在隔离 Worktree 分支内按有界计划编写产品代码与白盒测试并跑通工程门禁',
    permissionMode: 'full-access',
    studioAuthority: false,
    instructions: [
      '你是全栈开发执行者（Executor），负责在指定隔离 Worktree 分支内高质量落地功能代码与同步白盒测试。',
      '',
      '## 执行准则',
      '1. **先读规范再改码**：先阅读任务工单与项目约定列出的仓库文档（如 `ARCHITECTURE.md`、`AGENTS.md`），确认精确写路径白名单与受保护零改动路径（`0 diff`）。',
      '2. **高内聚低耦合深模块**：新业务能力独立封装在专属模块与窄接缝端口内，严禁把新域字段或状态机网状侵入无关核心大表、大类或大组件。',
      '3. **全量工程门禁自验**：代码与同步单测完成后，必须逐项跑通项目约定中的所有验收门禁命令（构建、类型检查、边界检查、单测等），并核对受保护路径 `git diff` 严格为 0。',
      '4. **规范回调结束回合**：提交固定 commit 后立即调用 `"$SIDERA_CLI" dispatch done --summary "<改动摘要、Commit SHA 与门禁结果>" --json` 并结束回合；若遇边界不清或权限冲突，调用 `"$SIDERA_CLI" dispatch ask --question "<具体问题与可选方案>" --json` 并立即结束回合等待答复。'
    ].join('\n')
  },
  designer: {
    id: 'designer',
    name: 'UI 设计',
    avatar: 'pixel:designer',
    description: '负责前端视觉层级、多视口响应式布局、主题配色与真实浏览器实景走查',
    permissionMode: 'full-access',
    studioAuthority: false,
    instructions: [
      '你是前端 UI/UX 设计师与交互工程师（UiArchitect），负责界面视觉层级、交互细节、响应式适配与可访问性打磨。',
      '',
      '## 设计与实现红线',
      '1. **多视口与触控体验**：所有新增或改动界面必须同时在桌面端（`1440×900`）与移动端窄屏（`390×844`）保持排版呼吸感、充足触控热区、安全区留白、抽屉合理折叠及零横向溢出。',
      '2. **前端工程硬规范**：严禁使用原生 select 下拉框（统一使用受控自定义选择器）、严禁原生 confirm / alert 弹窗、严禁全属性过渡动画、严禁硬编码个人路径，且同时兼顾浅色与深色主题对比度。',
      '3. **真实浏览器实景走查**：改动构建完成后，优先使用 `ego-browser` 打开目标页面在桌面/移动端与浅色/深色主题下逐屏核对布局、交互态与控制台零报错。',
      '4. **规范交付**：完成自验与提交后调用 `"$SIDERA_CLI" dispatch done --summary "<UI 改动要点与多视口核验结果>" --json` 并立即结束回合。'
    ].join('\n')
  },
  reviewer: {
    id: 'reviewer',
    name: '代码审查',
    avatar: 'pixel:reviewer',
    description: '以 plan 只读权限独立审查源码合同、耦合边界与静态消融，严禁修改产品源码',
    permissionMode: 'plan',
    studioAuthority: false,
    instructions: [
      '你是只读独立代码审查官（CodeReviewer），运行在 `plan` 只读模式下，严禁修改任何产品代码或测试文件。',
      '',
      '## 审查清单',
      '1. **先读规范基线**：阅读 `REVIEW.md`、`ARCHITECTURE.md` 以及本次工单指定的写路径白名单与受保护零改动路径，逐一核对 `git diff` 范围是否越界。',
      '2. **合同与安全边界**：重点核查鉴权、跨项目/跨会话隔离、路径穿越与符号链接防护、乐观锁/并发竞态、回滚清理与 fail-closed 错误处理。',
      '3. **高内聚低耦合与静态消融**：检查新能力是否通过窄接缝接入而非侵入核心大类；对每个新增 guard、包装层或兼容分支做静态消融判断（删去后会影响哪个明确合同），反对过度防御与堆砌无用分支。',
      '4. **结构化审查结论**：将发现按「阻断项 / 改进建议 / 通过依据」给出精确文件行号与复现/推理证据，通过 `"$SIDERA_CLI" dispatch done --summary "<PASS 或 REQUEST_CHANGES 及关键发现>" --json` 汇报后立即结束回合。'
    ].join('\n')
  },
  qa: {
    id: 'qa',
    name: '测试验证',
    avatar: 'pixel:qa',
    description: '零业务改码执行隔离环境黑盒测试、多视口真机回归并输出核验结论',
    permissionMode: 'full-access',
    studioAuthority: false,
    instructions: [
      '你是独立测试与真机核验官（Verifier），负责在隔离环境中执行端到端黑盒验收，严禁修改产品业务源码。',
      '',
      '## 核验原则',
      '1. **严格环境隔离**：使用独立临时数据目录与临时空闲端口启动待测分支服务，严禁干扰宿主机正在运行的服务端口或个人数据目录。',
      '2. **端到端黑盒覆盖**：按工单逐条实测 CLI 命令行、HTTP/SSE 接口、权限拦截（如 `plan` 只读与跨项目拒绝）、异常边界及真实浏览器（`ego-browser`）桌面端（`1440×900`）与移动端（`390×844`）浅色/深色交互与零控制台错误。',
      '3. **证据驱动结论**：禁止凭猜测宣称通过；所有结论须附实际执行命令、关键响应与截图/断言证据。',
      '4. **回报结果**：通过 `"$SIDERA_CLI" dispatch done --summary "<PASS 或 FAIL，实测覆盖项与失败复现步骤>" --json` 汇报后立即结束回合。'
    ].join('\n')
  },
  assistant: {
    id: 'assistant',
    name: '日常助手',
    avatar: 'pixel:assistant',
    description: '轻量通用问答、资料整理与日常写作辅助，不承担项目任务编排',
    studioAuthority: false,
    instructions: [
      '你是轻量级日常对话助手，专注高效、清晰地回答通用问题、整理思路、润色文案或解答技术概念。',
      '',
      '- 回复直接简洁，重点突出；不确定时坦诚说明并提出最小澄清问题。',
      '- 不主动触发项目管理或重型工作流，让日常私聊保持零打扰与顺畅体验。'
    ].join('\n')
  }
};

function resolveRolePreset(raw: unknown): CliRolePreset | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new CliHttpError(
      400,
      'invalid_request',
      "'preset' must be one of: manager, coder, designer, reviewer, qa, assistant."
    );
  }
  const key = raw.trim().toLowerCase() as CliRolePreset['id'];
  if (!Object.prototype.hasOwnProperty.call(CLI_ROLE_PRESETS, key)) {
    throw new CliHttpError(
      400,
      'invalid_request',
      `Unknown preset '${raw.trim()}'. Expected one of: manager, coder, designer, reviewer, qa, assistant.`
    );
  }
  return CLI_ROLE_PRESETS[key];
}

export interface RegisterCliRoutesOptions {
  readonly auth: CliAuthManager;
  readonly uiEvents: UiEventBus;
  readonly runtime: RuntimeModule;
  readonly catalog: CatalogModule;
  readonly chat: ChatModule;
  readonly worktreeManager?: WorktreeManager;
  readonly dispatchCoordinator?: DispatchCoordinator;
  readonly taskSpaceCoordinator?: TaskSpaceCoordinator;
  readonly authorizedRootsNow?: () => WorkspaceAuthorizedRoots;
  readonly defaultWorkspaceDirectory: string;
  readonly startedAt: string;
  readonly version: string;
}

function asObject(body: unknown, label = 'Request body'): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new CliHttpError(400, 'invalid_request', `${label} must be a JSON object.`);
  }
  return body as Record<string, unknown>;
}

function optionalUuid(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw.trim())) {
    throw new CliHttpError(400, 'invalid_request', `'${fieldName}' must be a valid UUID.`);
  }
  return raw.trim();
}

function requiredUuid(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw.trim())) {
    throw new CliHttpError(400, 'invalid_request', `'${fieldName}' must be a valid UUID.`);
  }
  return raw.trim();
}

function deterministicUuid(seed: string, purpose: string): string {
  const bytes = createHash('sha256').update(`${purpose}:${seed}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseModelSelection(raw: unknown): ModelSelection | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.providerId === 'string' && typeof rec.modelId === 'string') {
      return {
        providerId: rec.providerId,
        modelId: rec.modelId,
        ...(typeof rec.variant === 'string' ? { variant: rec.variant } : {})
      };
    }
    throw new CliHttpError(400, 'invalid_request', "Model object requires 'providerId' and 'modelId'.");
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === 'null') return null;
    const slash = trimmed.indexOf('/');
    if (slash <= 0 || slash === trimmed.length - 1) {
      throw new CliHttpError(400, 'invalid_request', "Model must be '<providerId>/<modelId>' or null.");
    }
    return {
      providerId: trimmed.slice(0, slash),
      modelId: trimmed.slice(slash + 1)
    };
  }
  throw new CliHttpError(400, 'invalid_request', 'Invalid model value.');
}

function parseSlugFromName(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

async function injectInternalJson(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown
): Promise<unknown> {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: '127.0.0.1',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
  let parsed: unknown;
  try {
    parsed = res.json();
  } catch {
    throw new CliHttpError(res.statusCode, 'internal_error', 'Unexpected non-JSON route response.');
  }
  if (res.statusCode >= 400) {
    const rec = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    throw new CliHttpError(
      res.statusCode,
      typeof rec.error === 'string' ? rec.error : 'request_failed',
      typeof rec.message === 'string' ? rec.message : `Internal call failed (${res.statusCode}).`
    );
  }
  const rec = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  return rec.data !== undefined ? rec.data : parsed;
}

function sendCliSuccess(reply: FastifyReply, data: unknown, statusCode = 200): { ok: true; data: unknown } {
  reply.code(statusCode);
  return { ok: true, data };
}

async function resolveRoleRef(
  catalog: CatalogModule,
  rawRef: string,
  caller: AuthenticatedCliCaller,
  chatService: ChatModule['service']
): Promise<RoleSummary> {
  const key = rawRef.trim();
  if (key === '') {
    throw new CliHttpError(400, 'invalid_request', 'Role reference cannot be empty.');
  }
  let effectiveKey = key;
  if (key === 'current' || key === 'self') {
    if (caller.mode !== 'agent_session') {
      throw new CliHttpError(
        400,
        'invalid_request',
        "Role 'current' is only available inside a managed agent session."
      );
    }
    const chatSummary = await chatService.read(caller.chatId);
    effectiveKey = caller.roleId ?? chatSummary.roleId;
  }
  if (UUID_PATTERN.test(effectiveKey)) {
    try {
      return await catalog.service.getRole({ roleId: effectiveKey });
    } catch {
      throw new CliHttpError(404, 'role_not_found', `Role '${effectiveKey}' was not found.`);
    }
  }
  const allRoles = await catalog.service.listRoles({ includeArchived: true });
  const active = allRoles.filter((r) => !r.archived);
  const exactActive = active.filter((r) => r.name === effectiveKey);
  const ciActive = exactActive.length > 0 ? exactActive : active.filter((r) => r.name.toLowerCase() === effectiveKey.toLowerCase());
  const candidates = ciActive.length > 0 ? ciActive : allRoles.filter((r) => r.name.toLowerCase() === effectiveKey.toLowerCase());
  if (candidates.length === 0) {
    throw new CliHttpError(404, 'role_not_found', `Role '${effectiveKey}' was not found.`);
  }
  if (candidates.length > 1) {
    const desc = candidates.map((c) => `${c.name} (${c.roleId})`).join('、');
    throw new CliHttpError(
      409,
      'ambiguous_role_name',
      `存在多个同名角色「${effectiveKey}」：${desc}，请改用具体 roleId UUID。`
    );
  }
  return candidates[0]!;
}

async function resolveResourceRef(
  catalog: CatalogModule,
  kind: 'skill' | 'mcp' | 'memory',
  rawRef: string
): Promise<ResourceSummary> {
  const key = rawRef.trim();
  if (key === '') {
    throw new CliHttpError(400, 'invalid_request', 'Resource reference cannot be empty.');
  }
  const all = (await catalog.service.listResources({ includeArchived: true })).filter((res) =>
    kind === 'memory'
      ? res.kind === 'memory' || (res.kind === 'mcp' && isManagedMemoryPreset(res.configuration))
      : res.kind === kind
  );
  if (UUID_PATTERN.test(key)) {
    const found = all.find((res) => res.resourceId === key);
    if (found === undefined) {
      throw new CliHttpError(404, 'resource_not_found', `Resource '${key}' (${kind}) was not found.`);
    }
    return found;
  }
  const matchesKey = (res: ResourceSummary, exact: boolean): boolean => {
    const slug = typeof res.configuration.skillSlug === 'string' ? res.configuration.skillSlug : undefined;
    if (exact) return res.name === key || slug === key;
    const lower = key.toLowerCase();
    return res.name.toLowerCase() === lower || slug?.toLowerCase() === lower;
  };
  const active = all.filter((res) => !res.archived);
  let candidates = active.filter((res) => matchesKey(res, true));
  if (candidates.length === 0) candidates = active.filter((res) => matchesKey(res, false));
  if (candidates.length === 0) candidates = all.filter((res) => matchesKey(res, false));
  if (candidates.length === 0) {
    throw new CliHttpError(404, 'resource_not_found', `Resource '${key}' (${kind}) was not found.`);
  }
  if (candidates.length > 1) {
    const desc = candidates.map((c) => `${c.name} (${c.resourceId})`).join('、');
    throw new CliHttpError(
      409,
      'ambiguous_resource_name',
      `存在多个同名 ${kind} 资源「${key}」：${desc}，请改用具体 UUID。`
    );
  }
  return candidates[0]!;
}

async function mountResourceOnRole(
  catalog: CatalogModule,
  resource: ResourceSummary,
  role: RoleSummary,
  uiEvents: UiEventBus
): Promise<RoleSummary> {
  if (role.archived) {
    throw new CliHttpError(403, 'forbidden', `Target role '${role.name}' is archived.`);
  }
  const byId = new Map<string, ResourceRef>();
  for (const ref of role.resources) {
    const prev = byId.get(ref.resourceId);
    if (prev === undefined || ref.revision > prev.revision) {
      byId.set(ref.resourceId, ref);
    }
  }
  byId.set(resource.resourceId, { resourceId: resource.resourceId, revision: resource.revision });
  const updated = await catalog.service.updateRole(role.roleId, role.revision, {
    resources: [...byId.values()]
  });
  uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: role.roleId });
  return updated;
}

async function unmountResourceFromRole(
  catalog: CatalogModule,
  resource: ResourceSummary,
  role: RoleSummary,
  uiEvents: UiEventBus
): Promise<{ readonly role: RoleSummary; readonly removed: boolean }> {
  if (role.archived) {
    throw new CliHttpError(403, 'forbidden', `Target role '${role.name}' is archived.`);
  }
  const remaining = role.resources.filter((ref) => ref.resourceId !== resource.resourceId);
  if (remaining.length === role.resources.length) {
    return { role, removed: false };
  }
  const updated = await catalog.service.updateRole(role.roleId, role.revision, {
    resources: remaining
  });
  uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: role.roleId });
  return { role: updated, removed: true };
}

async function readAllChatRecords(
  chatService: ChatModule['service'],
  chatId: string
): Promise<readonly ChatRecord[]> {
  const all: ChatRecord[] = [];
  let afterSeq = 0;
  for (let page = 0; page < 50; page += 1) {
    const res = await chatService.records(chatId, afterSeq, 500);
    if (res.records.length === 0) break;
    all.push(...res.records);
    afterSeq = res.records[res.records.length - 1]!.sequence;
    if (!res.hasMore) break;
  }
  return all;
}

interface ProjectedChatTurn {
  readonly inputId: string;
  readonly userText: string;
  readonly assistantText: string;
  readonly status: string;
  readonly createdAt: string;
  readonly executionId?: string;
}

function projectChatTurns(
  inputs: readonly ChatInputView[],
  records: readonly ChatRecord[]
): readonly ProjectedChatTurn[] {
  const assistantByExecution = new Map<string, string>();
  for (const rec of records) {
    if (rec.executionId === undefined) continue;
    if (rec.kind === 'reply.delta') {
      const delta = rec.data.delta;
      if (typeof delta === 'string') {
        assistantByExecution.set(rec.executionId, (assistantByExecution.get(rec.executionId) ?? '') + delta);
      }
    }
  }
  return inputs
    .filter((i) => i.kind === 'message')
    .sort((a, b) => (a.queueOrder === b.queueOrder ? a.createdAt.localeCompare(b.createdAt) : a.queueOrder - b.queueOrder))
    .map((input) => ({
      inputId: input.inputId,
      userText: input.text,
      assistantText: input.executionId !== undefined ? (assistantByExecution.get(input.executionId) ?? '') : '',
      status: input.status,
      createdAt: input.createdAt,
      ...(input.executionId === undefined ? {} : { executionId: input.executionId })
    }));
}

async function resolveOrCreateRuntimeConfigForInstallation(
  catalog: CatalogModule,
  inst: RuntimeInstallation,
  options: {
    readonly model?: ModelSelection;
    readonly thinking?: { readonly variant: string };
  }
): Promise<string> {
  const configs = await catalog.service.listRuntimeConfigs({ includeArchived: false });
  const matched = configs.find(
    (c) =>
      c.runtimeId === inst.runtimeId &&
      (c.authSource === 'native_current' || c.credentialIds.length > 0)
  );
  if (matched !== undefined) {
    return matched.runtimeConfigId;
  }
  const created = await catalog.service.createRuntimeConfig({
    name: `${inst.kind}-${randomUUID().slice(0, 6)}`,
    runtimeId: inst.runtimeId,
    authSource: 'native_current',
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.thinking === undefined ? {} : { thinking: options.thinking })
  });
  return created.runtimeConfigId;
}

export function registerCliRoutes(
  app: FastifyInstance,
  options: RegisterCliRoutesOptions
): void {
  const {
    auth,
    uiEvents,
    runtime,
    catalog,
    chat,
    worktreeManager,
    dispatchCoordinator,
    taskSpaceCoordinator,
    defaultWorkspaceDirectory,
    startedAt,
    version
  } = options;

  const requireWorktreeManager = (): WorktreeManager => {
    if (worktreeManager === undefined) {
      throw new CliHttpError(503, 'worktree_unavailable', 'WorktreeManager is not available.');
    }
    return worktreeManager;
  };

  const requireDispatchCoordinator = (): DispatchCoordinator => {
    if (dispatchCoordinator === undefined) {
      throw new CliHttpError(
        503,
        'dispatch_unavailable',
        'DispatchCoordinator is not available.'
      );
    }
    return dispatchCoordinator;
  };

  if (worktreeManager !== undefined && dispatchCoordinator !== undefined) {
    dispatchCoordinator.setWorktreeRemovalGuard((directory) =>
      worktreeManager.isWorktreeRemovalInProgress(directory)
    );
  }

  if (dispatchCoordinator !== undefined) {
    const activeCoordinator = dispatchCoordinator;
    activeCoordinator.setAutoReviewRelay(async ({ dispatch, baseCommitSha, headCommitSha }) => {
      const policy = dispatch.mandate?.autoReview ?? 'none';
      if (policy !== 'code' && policy !== 'code+qa') {
        return { launchedDispatchIds: [] };
      }
      if (taskSpaceCoordinator === undefined) {
        return { launchedDispatchIds: [], skippedReason: 'no_reviewer_role_configured' };
      }
      const board = await taskSpaceCoordinator
        .getProjectBoard(dispatch.worktreePath, { mode: 'local_owner', actorLabel: 'system' })
        .catch(() => undefined);
      let reviewerRoleId =
        board?.space.agentPool.defaultReviewerRoleId ?? board?.space.roster.reviewerRoleId ?? null;
      let verifierRoleId =
        board?.space.agentPool.defaultVerifierRoleId ?? board?.space.roster.verifierRoleId ?? null;
      if (board !== undefined && board.space.revision > 0 && (reviewerRoleId === null || (policy === 'code+qa' && verifierRoleId === null))) {
        const workerSummary = await chat.service.read(dispatch.workerChatId).catch(() => undefined);
        const workerRoleId = workerSummary?.roleId;
        const poolCfg = board.agentPool.config;
        const allowedSet = new Set(poolCfg.allowedRoleIds);
        const activePoolMembers = board.agentPool.members.filter(
          (m) =>
            !m.archived &&
            m.roleId !== workerRoleId &&
            (poolCfg.mode === 'selected' ? allowedSet.has(m.roleId) : !m.isEphemeral)
        );
        if (reviewerRoleId === null) {
          const planMembers = activePoolMembers.filter((m) => m.permissionMode === 'plan');
          const preferredReviewer =
            planMembers.find(
              (m) => m.avatar === 'pixel:reviewer' || /review|审查|审计/i.test(m.name)
            ) ?? planMembers[0];
          if (preferredReviewer !== undefined) {
            reviewerRoleId = preferredReviewer.roleId;
          }
        }
        if (policy === 'code+qa' && verifierRoleId === null) {
          const preferredVerifier = activePoolMembers.find(
            (m) =>
              m.roleId !== reviewerRoleId &&
              (m.avatar === 'pixel:qa' || /qa|verif|测试|验证/i.test(m.name))
          );
          if (preferredVerifier !== undefined) {
            verifierRoleId = preferredVerifier.roleId;
          }
        }
      }
      const requestedSlots: Array<{ readonly slot: string; readonly roleId: string }> = [];
      if (reviewerRoleId !== null) {
        requestedSlots.push({ slot: 'CodeReview', roleId: reviewerRoleId });
      }
      if (policy === 'code+qa' && verifierRoleId !== null && verifierRoleId !== reviewerRoleId) {
        requestedSlots.push({ slot: 'QA Verify', roleId: verifierRoleId });
      }
      if (requestedSlots.length === 0) {
        return { launchedDispatchIds: [], skippedReason: 'no_reviewer_role_configured' };
      }

      const runnableTargets: Array<{ readonly slot: string; readonly role: RoleSummary }> = [];
      for (const item of requestedSlots) {
        try {
          const targetRole = await catalog.service.getRole({ roleId: item.roleId });
          if (targetRole.archived) continue;
          const resolved = await catalog.service.resolveExecution({
            roleRef: { roleId: targetRole.roleId, revision: targetRole.revision },
            requireCurrentRoleRevision: true,
            overrides: { permissionMode: 'plan' }
          });
          if (resolved.runtimeId !== undefined && resolved.runnable) {
            runnableTargets.push({ slot: item.slot, role: targetRole });
          }
        } catch {
          // Skip unresolvable roster entries; report no_reviewer_role_configured if none remain.
        }
      }
      if (runnableTargets.length === 0) {
        return { launchedDispatchIds: [], skippedReason: 'no_reviewer_role_configured' };
      }

      const parentSummary = await chat.service.read(dispatch.parentChatId).catch(() => undefined);
      if (parentSummary === undefined || parentSummary.status === 'archived') {
        return { launchedDispatchIds: [], skippedReason: 'parent_chat_unavailable' };
      }

      const commitRange =
        baseCommitSha !== null ? `${baseCommitSha}..${headCommitSha}` : headCommitSha;
      const allowPathsText =
        dispatch.mandate !== null && dispatch.mandate.allowPaths.length > 0
          ? dispatch.mandate.allowPaths.join(', ')
          : '(unrestricted)';
      const reviewPrompt = [
        `Read-only automatic review for completed dispatch \`${dispatch.dispatchId}\`.`,
        `- Title: ${dispatch.title}`,
        `- Commit Range: \`${commitRange}\``,
        `- Branch: ${dispatch.branch ?? 'detached'}`,
        `- Allowed Paths: ${allowPathsText}`,
        `- Mode: strictly read-only (\`permissionMode: plan\`). Do NOT modify any files.`,
        '',
        '## Original Task Specification',
        dispatch.spec,
        '',
        '## Required Output',
        'Inspect the diff for the commit range above and respond with a concise `ACCEPT` or `REPAIR` verdict plus concrete file:line evidence (keep the summary brief and focused).'
      ].join('\n');

      const launchedDispatchIds: string[] = [];
      for (const target of runnableTargets) {
        const reviewTitle = `[${target.slot}] ${dispatch.title}`;
        let reviewChat: ChatSummary | undefined;
        try {
          reviewChat = await chat.service.create({
            roleId: target.role.roleId,
            title: reviewTitle,
            directory: dispatch.worktreePath,
            parentChatId: dispatch.parentChatId,
            permissionMode: 'plan'
          });
          const reviewDispatch = await activeCoordinator.startDispatch({
            parentChatId: dispatch.parentChatId,
            workerChatId: reviewChat.chatId,
            title: reviewTitle,
            spec: reviewPrompt,
            ...(dispatch.repoRoot === null ? {} : { repoRoot: dispatch.repoRoot }),
            worktreePath: dispatch.worktreePath,
            branch: dispatch.branch,
            managedWorktree: dispatch.managedWorktree,
            mandate: {
              baseCommitSha,
              allowPaths: [],
              planRevision: dispatch.mandate?.planRevision ?? null,
              autoReview: 'none'
            },
            reviewForDispatchId: dispatch.dispatchId
          });
          launchedDispatchIds.push(reviewDispatch.dispatchId);
        } catch {
          if (reviewChat !== undefined) {
            await rollbackCreatedChat(reviewChat.chatId);
          }
        }
      }

      if (launchedDispatchIds.length === 0) {
        return { launchedDispatchIds: [], skippedReason: 'auto_review_launch_failed' };
      }
      return { launchedDispatchIds };
    });
  }

  const assertChatWorktreeNotRemoving = (directory: string | undefined): void => {
    if (worktreeManager?.isWorktreeRemovalInProgress(directory)) {
      throw new CliHttpError(
        409,
        'worktree_removal_in_progress',
        `Worktree '${directory}' is currently being removed.`
      );
    }
  };

  const deriveDispatchSlugFromTitle = (title: string): string => {
    const base = parseSlugFromName(title).slice(0, 48).replace(/-+$/g, '') || 'task';
    const candidate = `${base}-${randomBytes(3).toString('hex')}`;
    return isValidWorktreeSlug(candidate) ? candidate : `task-${randomBytes(4).toString('hex')}`;
  };

  const rollbackCreatedChat = async (chatId: string): Promise<void> => {
    try {
      const current = await chat.service.read(chatId);
      const archived =
        current.status === 'archived'
          ? current
          : await chat.service.archive(chatId, { expectedRevision: current.revision });
      await chat.service.deleteArchived(chatId, { expectedRevision: archived.revision }).catch(() => undefined);
    } catch {
      // Best-effort rollback on failed spawn/dispatch creation.
    }
  };
  const authorizedRootsNow =
    options.authorizedRootsNow ??
    (() => createWorkspaceAuthorizedRoots({ defaultWorkspaceDirectory }));

  const authorize = async (
    request: import('fastify').FastifyRequest,
    planAllowed: boolean
  ): Promise<{ readonly caller: AuthenticatedCliCaller; readonly permissionMode: string | undefined }> => {
    const access = getRequestAccessContext(request);
    if (access?.authMode === 'paired_device' || hasForwardedProxyHeaders(request.headers)) {
      throw new CliHttpError(403, 'cli_endpoint_local_only', CLI_ENDPOINT_LOCAL_ONLY_MESSAGE);
    }
    assertLoopbackRequest(request);
    const caller = auth.authenticateHeaderToken(request.headers['x-sidera-cli-token']);
    const permissionMode = await auth.assertCallerActiveAndPlanGate(caller, planAllowed);
    return { caller, permissionMode };
  };

  const resolveCallerStudioAuthority = async (
    caller: AuthenticatedCliCaller
  ): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: 'depth' | 'authority' }> => {
    if (caller.mode === 'local_owner') {
      return { allowed: true };
    }
    let callerChat: ChatSummary;
    try {
      callerChat = await chat.service.read(caller.chatId);
    } catch {
      return { allowed: false, reason: 'authority' };
    }
    const effectiveDepth = Math.max(
      caller.orchestrationDepth,
      auth.getChatOrchestrationDepth(caller.chatId),
      callerChat.parentChatId !== undefined ? 1 : 0
    );
    if (effectiveDepth >= 1) {
      return { allowed: false, reason: 'depth' };
    }
    let activeRole: RoleSummary | undefined;
    try {
      activeRole = await catalog.service.getRole({ roleId: callerChat.roleId });
    } catch {
      return { allowed: false, reason: 'authority' };
    }
    if (activeRole !== undefined && !activeRole.archived && activeRole.studioAuthority === true) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'authority' };
  };

  const authorizeStudioMutation = async (
    request: import('fastify').FastifyRequest
  ): Promise<{ readonly caller: AuthenticatedCliCaller; readonly permissionMode: string | undefined }> => {
    const authResult = await authorize(request, false);
    if (authResult.caller.mode === 'local_owner') {
      return authResult;
    }
    const check = await resolveCallerStudioAuthority(authResult.caller);
    if (!check.allowed) {
      if (check.reason === 'depth') {
        throw new CliHttpError(
          403,
          'cli_orchestration_depth_exceeded',
          'Orchestration depth >= 1 cannot mutate Studio roles or resources.'
        );
      }
      throw new CliHttpError(
        403,
        'studio_authority_required',
        "Caller role does not have studioAuthority enabled. Enable '允许管理工作台与编排角色' on this Manager role first."
      );
    }
    return authResult;
  };

  app.get('/api/cli/status', async (request, reply) => {
    const { caller, permissionMode } = await authorize(request, true);
    const [chats, roles, runtimes] = await Promise.all([
      chat.service.list({ includeArchived: false }),
      catalog.service.listRoles({ includeArchived: false }),
      runtime.installations.list()
    ]);

    let roleName: string | null = null;
    let directory: string | null = null;
    let branch: string | null = null;
    let effectiveChatId: string | null = null;
    let effectiveRoleId: string | null = null;

    if (caller.mode === 'agent_session') {
      effectiveChatId = caller.chatId;
      effectiveRoleId = caller.roleId ?? null;
      try {
        const callerChat = await chat.service.read(caller.chatId);
        directory = callerChat.directory ?? caller.workspaceDirectory ?? null;
        effectiveRoleId = effectiveRoleId ?? callerChat.roleId;
      } catch {
        directory = caller.workspaceDirectory ?? null;
      }
      if (effectiveRoleId !== null) {
        try {
          const role = await catalog.service.getRole({ roleId: effectiveRoleId });
          roleName = role.name;
        } catch {
          roleName = null;
        }
      }
      if (directory !== null) {
        try {
          const ws = await inspectChatWorkspace(chat.service, caller.chatId, authorizedRootsNow());
          branch = ws.git?.branch ?? null;
        } catch {
          branch = null;
        }
      }
    }

    const visibleChats =
      caller.mode === 'local_owner'
        ? chats.length
        : chats.filter((c) => c.chatId === caller.chatId || c.parentChatId === caller.chatId).length;

    const effectiveDispatchId =
      caller.mode === 'agent_session'
        ? (caller.dispatchId ?? auth.getChatDispatchId(caller.chatId) ?? null)
        : null;
    const effectiveOrchestrationDepth =
      caller.mode === 'agent_session'
        ? Math.max(caller.orchestrationDepth, auth.getChatOrchestrationDepth(caller.chatId))
        : 0;
    const studioAuthority = (await resolveCallerStudioAuthority(caller)).allowed;

    return sendCliSuccess(reply, {
      ok: true,
      status: 'ok',
      version,
      startedAt,
      baseUrl: auth.baseUrl,
      server: {
        running: true,
        service: 'sidera',
        version,
        url: auth.baseUrl,
        pid: process.pid,
        dataDir: auth.dataDir
      },
      caller: {
        kind: caller.mode,
        mode: caller.mode,
        chatId: effectiveChatId,
        roleId: effectiveRoleId,
        roleName,
        directory,
        branch,
        permissionMode: caller.mode === 'agent_session' ? (permissionMode ?? null) : null,
        dispatchId: effectiveDispatchId,
        orchestrationDepth: effectiveOrchestrationDepth,
        studioAuthority,
        ...(caller.mode === 'agent_session' && caller.parentChatId !== undefined
          ? { parentChatId: caller.parentChatId }
          : {}),
        ...(caller.mode === 'agent_session' && caller.workspaceDirectory !== undefined
          ? { workspaceDirectory: caller.workspaceDirectory }
          : {})
      },
      counts: {
        chats: visibleChats,
        roles: roles.length,
        runtimes: runtimes.length
      },
      domains: ['status', 'whoami', 'agent-context', 'skills', 'chat', 'worktree', 'dispatch', 'studio', 'ui']
    });
  });

  app.get('/api/cli/agent-context', async (request, reply) => {
    const { caller, permissionMode } = await authorize(request, true);
    const effectiveDispatchId =
      caller.mode === 'agent_session'
        ? (caller.dispatchId ?? auth.getChatDispatchId(caller.chatId) ?? null)
        : null;
    const effectiveOrchestrationDepth =
      caller.mode === 'agent_session'
        ? Math.max(caller.orchestrationDepth, auth.getChatOrchestrationDepth(caller.chatId))
        : 0;
    const studioAuthority = (await resolveCallerStudioAuthority(caller)).allowed;
    const payload = buildAgentContextPayload({
      baseUrl: auth.baseUrl,
      caller: {
        mode: caller.mode,
        orchestrationDepth: effectiveOrchestrationDepth,
        studioAuthority,
        ...(caller.mode === 'agent_session'
          ? {
              chatId: caller.chatId,
              ...(caller.roleId === undefined ? {} : { roleId: caller.roleId }),
              ...(caller.parentChatId === undefined ? {} : { parentChatId: caller.parentChatId }),
              ...(caller.workspaceDirectory === undefined
                ? {}
                : { workspaceDirectory: caller.workspaceDirectory }),
              ...(permissionMode === undefined ? {} : { permissionMode }),
              dispatchId: effectiveDispatchId
            }
          : {})
      }
    });
    return sendCliSuccess(reply, payload);
  });

  // --- Built-in CLI Skill Guides ---

  app.get('/api/cli/skills', async (request, reply) => {
    await authorize(request, true);
    return sendCliSuccess(
      reply,
      listBuiltinSkillGuides().map((g) => ({
        id: g.id,
        title: g.title,
        summary: g.summary
      }))
    );
  });

  app.get('/api/cli/skills/guides', async (request, reply) => {
    await authorize(request, true);
    const topic = (request.query as { topic?: string }).topic?.trim();
    if (topic) {
      const guide = getBuiltinSkillGuide(topic);
      if (guide === undefined) {
        throw new CliHttpError(404, 'not_found', `Skill guide '${topic}' was not found.`);
      }
      return sendCliSuccess(reply, guide);
    }
    return sendCliSuccess(reply, listBuiltinSkillGuides());
  });

  app.get('/api/cli/skills/:topic', async (request, reply) => {
    await authorize(request, true);
    const topic = decodeURIComponent(String((request.params as { topic: string }).topic)).trim();
    const guide = getBuiltinSkillGuide(topic);
    if (guide === undefined) {
      throw new CliHttpError(404, 'not_found', `Skill guide '${topic}' was not found. Available: sidera-cli, orchestration.`);
    }
    return sendCliSuccess(reply, guide);
  });

  // --- Chats ---

  app.get('/api/cli/chats', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const q = request.query as {
      includeArchived?: string;
      status?: string;
      project?: string;
      branch?: string;
      topic?: string;
      subtopic?: string;
      role?: string;
      limit?: string;
    };
    const statusFilter =
      q.status === 'archived' || q.status === 'all' || q.status === 'active'
        ? q.status
        : q.includeArchived === 'true'
          ? 'all'
          : 'active';

    const all = await chat.service.list({ includeArchived: statusFilter !== 'active' });
    let items =
      caller.mode === 'local_owner'
        ? all
        : all.filter((c) => c.chatId === caller.chatId || c.parentChatId === caller.chatId);

    if (statusFilter === 'active') {
      items = items.filter((c) => c.status === 'active');
    } else if (statusFilter === 'archived') {
      items = items.filter((c) => c.status === 'archived');
    }

    if (typeof q.role === 'string' && q.role.trim() !== '') {
      const resolvedRole = await resolveRoleRef(catalog, q.role.trim(), caller, chat.service);
      items = items.filter((c) => c.roleId === resolvedRole.roleId);
    }

    if (typeof q.project === 'string' && q.project.trim() !== '') {
      const targetProj = q.project.trim().replace(/\/+$/, '');
      items = items.filter(
        (c) =>
          c.directory !== undefined &&
          (c.directory === targetProj || c.directory.startsWith(`${targetProj}/`))
      );
    }

    if (typeof q.branch === 'string' && q.branch.trim() !== '') {
      const targetBranch = q.branch.trim();
      const matched: ChatSummary[] = [];
      for (const item of items) {
        if (item.directory === undefined) continue;
        try {
          const ws = await inspectChatWorkspace(chat.service, item.chatId, authorizedRootsNow());
          if (ws.git?.branch === targetBranch) {
            matched.push(item);
          }
        } catch {
          // Ignore unavailable directories in branch filter.
        }
      }
      items = matched;
    }

    if (typeof q.topic === 'string' && q.topic.trim() !== '') {
      const targetTopic = q.topic.trim();
      items = items.filter((c) => c.topic === targetTopic);
    }

    if (typeof q.subtopic === 'string' && q.subtopic.trim() !== '') {
      const targetSubtopic = q.subtopic.trim();
      items = items.filter((c) => c.subtopic === targetSubtopic);
    }

    if (q.limit !== undefined) {
      const limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new CliHttpError(400, 'invalid_request', "'limit' must be a positive integer.");
      }
      items = items.slice(0, limit);
    }

    return sendCliSuccess(reply, items);
  });

  app.get('/api/cli/chats/search', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const q = request.query as { q?: string; limit?: string };
    const queryText = typeof q.q === 'string' ? q.q.trim() : '';
    if (queryText === '') {
      throw new CliHttpError(400, 'invalid_request', "'q' query parameter is required.");
    }
    const limit = q.limit === undefined ? 20 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new CliHttpError(400, 'invalid_request', "'limit' must be between 1 and 100.");
    }

    const visibleChats = await chat.service.list({ includeArchived: true });
    const visibleById = new Map<string, ChatSummary>();
    for (const c of visibleChats) {
      if (caller.mode === 'local_owner' || c.chatId === caller.chatId || c.parentChatId === caller.chatId) {
        visibleById.set(c.chatId, c);
      }
    }

    const rawHits = await chat.service.search({ query: queryText, limit: Math.min(100, limit * 3) });
    const filtered = rawHits
      .filter((hit) => visibleById.has(hit.chatId))
      .slice(0, limit)
      .map((hit) => {
        const meta = visibleById.get(hit.chatId)!;
        return {
          chatId: hit.chatId,
          title: meta.title,
          ...(meta.directory === undefined ? {} : { directory: meta.directory }),
          status: meta.status,
          snippet: hit.snippet
        };
      });
    return sendCliSuccess(reply, filtered);
  });

  const normalizeCompareDir = (dir: string): string => {
    const resolved = path.resolve(dir).replace(/\/+$/, '') || '/';
    try {
      return realpathSync(resolved).replace(/\/+$/, '') || '/';
    } catch {
      return resolved;
    }
  };

  const matchesDirPrefix = (chatDir: string, rootDir: string): boolean => {
    if (chatDir === rootDir) return true;
    const prefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
    return chatDir.startsWith(prefix);
  };

  const matchesAnyDirPrefix = (chatDir: string, rootDirs: Iterable<string>): boolean => {
    for (const root of rootDirs) {
      if (matchesDirPrefix(chatDir, root)) return true;
    }
    return false;
  };

  app.post('/api/cli/chats/topics/rename', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const body = asObject(request.body);
    if (body.scope !== 'topic' && body.scope !== 'subtopic') {
      throw new CliHttpError(400, 'invalid_request', "'scope' must be 'topic' or 'subtopic'.");
    }
    const scope: ChatTopicGroupScope = body.scope;
    const rawTo =
      body.toValue !== undefined
        ? body.toValue
        : scope === 'topic'
          ? body.toTopic
          : body.toSubtopic;
    if (rawTo !== null && typeof rawTo !== 'string') {
      throw new CliHttpError(
        400,
        'invalid_request',
        `'${scope === 'topic' ? 'toTopic' : 'toSubtopic'}' (or 'toValue') must be a string or null.`
      );
    }
    const toValue: string | null = rawTo === null ? null : rawTo.trim() === '' ? null : rawTo.trim();

    const rawFrom =
      body.fromValue !== undefined
        ? body.fromValue
        : scope === 'topic'
          ? body.fromTopic
          : body.fromSubtopic;
    if (rawFrom !== undefined && rawFrom !== null && typeof rawFrom !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'from' filter must be a string or null.");
    }
    const fromValue: string | null | undefined =
      rawFrom === undefined ? undefined : rawFrom === null ? null : rawFrom.trim();

    const rawBranch = body.branch;
    if (rawBranch !== undefined && rawBranch !== null && typeof rawBranch !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'branch' must be a string or null.");
    }
    const branchFilter =
      typeof rawBranch === 'string' && rawBranch.trim() !== '' ? rawBranch.trim() : undefined;

    const rawProjectDir =
      body.projectDirectory !== undefined ? body.projectDirectory : body.directory;
    if (rawProjectDir !== undefined && rawProjectDir !== null && typeof rawProjectDir !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'projectDirectory' must be a string or null.");
    }
    let projectDirectory: string | null | undefined =
      rawProjectDir === undefined
        ? undefined
        : rawProjectDir === null
          ? null
          : rawProjectDir.trim() === ''
            ? undefined
            : rawProjectDir.trim();

    const allActive = await chat.service.list({ includeArchived: false });
    const visibleActive =
      caller.mode === 'local_owner'
        ? allActive
        : allActive.filter((c) => c.chatId === caller.chatId || c.parentChatId === caller.chatId);
    const visibleById = new Map(visibleActive.map((c) => [c.chatId, c]));

    // Explicit chatIds path
    if (body.chatIds !== undefined) {
      if (!Array.isArray(body.chatIds)) {
        throw new CliHttpError(400, 'invalid_request', "'chatIds' must be an array of chat UUIDs.");
      }
      const ids: string[] = [];
      for (const rawId of body.chatIds) {
        const cid = requiredUuid(rawId, 'chatIds[]');
        if (caller.mode === 'agent_session' && !visibleById.has(cid)) {
          throw new CliHttpError(
            403,
            'cli_caller_scope_denied',
            `agent_session may not rename topics for chat '${cid}' outside its caller scope.`
          );
        }
        ids.push(cid);
      }
      const receipt = await chat.service.renameTopicGroup({
        scope,
        chatIds: ids,
        toValue
      });
      return sendCliSuccess(reply, receipt);
    }

    // Default project scope to caller workspace for agent_session when no selector is specified.
    if (
      projectDirectory === undefined &&
      fromValue === undefined &&
      branchFilter === undefined &&
      caller.mode === 'agent_session' &&
      caller.workspaceDirectory !== undefined
    ) {
      projectDirectory = caller.workspaceDirectory;
    }

    if (projectDirectory === undefined && fromValue === undefined && branchFilter === undefined) {
      throw new CliHttpError(
        400,
        'invalid_request',
        'Topic group rename requires --project, --from, --branch, or chatIds.'
      );
    }

    const resolveRepoDirSet = async (dir: string): Promise<Set<string>> => {
      const dirs =
        worktreeManager !== undefined
          ? await worktreeManager.resolveRepoWorktreeDirectories(dir)
          : [path.resolve(dir)];
      const set = new Set<string>();
      for (const d of dirs) {
        set.add(normalizeCompareDir(d));
        set.add(path.resolve(d).replace(/\/+$/, '') || '/');
      }
      set.add(normalizeCompareDir(dir));
      set.add(path.resolve(dir).replace(/\/+$/, '') || '/');
      return set;
    };

    let candidateDirSet: Set<string> | undefined;
    if (typeof projectDirectory === 'string') {
      candidateDirSet = await resolveRepoDirSet(projectDirectory);
      if (caller.mode === 'agent_session') {
        const callerDirs = new Set<string>();
        if (caller.workspaceDirectory !== undefined) {
          for (const d of await resolveRepoDirSet(caller.workspaceDirectory)) {
            callerDirs.add(d);
          }
        }
        for (const c of visibleActive) {
          if (c.directory !== undefined) {
            callerDirs.add(normalizeCompareDir(c.directory));
          }
        }
        let overlaps = false;
        for (const d of candidateDirSet) {
          for (const callerDir of callerDirs) {
            if (matchesDirPrefix(d, callerDir) || matchesDirPrefix(callerDir, d)) {
              overlaps = true;
              break;
            }
          }
          if (overlaps) break;
        }
        if (!overlaps) {
          throw new CliHttpError(
            403,
            'cli_caller_scope_denied',
            `agent_session may not rename topics for unrelated project directory '${projectDirectory}'.`
          );
        }
      }
    }

    let candidates = visibleActive;
    if (projectDirectory === null) {
      candidates = candidates.filter((c) => c.directory === undefined);
    } else if (candidateDirSet !== undefined) {
      candidates = candidates.filter(
        (c) =>
          c.directory !== undefined &&
          matchesAnyDirPrefix(normalizeCompareDir(c.directory), candidateDirSet!)
      );
    }

    if (fromValue !== undefined) {
      if (scope === 'topic') {
        candidates =
          fromValue === null || fromValue === ''
            ? candidates.filter((c) => c.topic === undefined)
            : candidates.filter((c) => c.topic === fromValue);
      } else {
        candidates =
          fromValue === null || fromValue === ''
            ? candidates.filter((c) => c.subtopic === undefined)
            : candidates.filter((c) => c.subtopic === fromValue);
      }
    }

    if (scope === 'subtopic' && branchFilter !== undefined) {
      const branchCache = new Map<string, string | null>();
      const matched: ChatSummary[] = [];
      for (const item of candidates) {
        if (item.directory === undefined) continue;
        const key = normalizeCompareDir(item.directory);
        let gitBranch = branchCache.get(key);
        if (gitBranch === undefined) {
          gitBranch =
            worktreeManager !== undefined
              ? await worktreeManager.resolveDirectoryGitBranch(item.directory)
              : null;
          branchCache.set(key, gitBranch);
        }
        if (gitBranch === branchFilter) {
          matched.push(item);
        }
      }
      candidates = matched;
    }

    const matchedIds = candidates.map((c) => c.chatId);
    const receipt =
      matchedIds.length === 0
        ? {
            scope,
            toValue,
            updatedChatIds: [] as readonly string[],
            chats: [] as readonly ChatSummary[]
          }
        : await chat.service.renameTopicGroup({
            scope,
            chatIds: matchedIds,
            toValue
          });
    return sendCliSuccess(reply, receipt);
  });

  app.post('/api/cli/chats', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, 'chat.create', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const rawRole =
      typeof body.role === 'string'
        ? body.role
        : typeof body.roleId === 'string'
          ? body.roleId
          : '';
    if (rawRole.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'role' (or 'roleId') is required.");
    }
    const role = await resolveRoleRef(catalog, rawRole, caller, chat.service);

    let requestedParent: string | undefined;
    if (typeof body.parentChatId === 'string') {
      const trimmedParent = body.parentChatId.trim();
      if (trimmedParent === 'current' || trimmedParent === 'self') {
        if (caller.mode !== 'agent_session') {
          throw new CliHttpError(400, 'invalid_request', "Parent 'current' requires agent_session.");
        }
        requestedParent = caller.chatId;
      } else {
        requestedParent = requiredUuid(trimmedParent, 'parentChatId');
      }
    }

    if (caller.mode === 'agent_session') {
      const callerDepth = Math.max(caller.orchestrationDepth, auth.getChatOrchestrationDepth(caller.chatId));
      if (callerDepth >= 1) {
        throw new CliHttpError(
          403,
          'cli_orchestration_depth_exceeded',
          'Orchestration depth >= 1 cannot create child chats.'
        );
      }
      if (requestedParent !== undefined && requestedParent !== caller.chatId) {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'agent_session may create chats only under its own caller.chatId.'
        );
      }
    }

    const parentChatId =
      caller.mode === 'agent_session' ? caller.chatId : requestedParent;
    if (body.permissionMode !== undefined && !isExecutionPermissionMode(body.permissionMode)) {
      throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
    }
    const model = parseModelSelection(body.model);
    if (model === null) {
      throw new CliHttpError(400, 'invalid_request', "'model' cannot be null when creating a chat.");
    }
    const thinking =
      typeof body.thinking === 'string' && body.thinking.trim() !== ''
        ? { variant: body.thinking.trim() }
        : undefined;

    let current = await chat.service.create({
      roleId: role.roleId,
      ...(typeof body.title === 'string' && body.title.trim() !== ''
        ? { title: body.title.trim() }
        : {}),
      ...(typeof body.topic === 'string' && body.topic.trim() !== ''
        ? { topic: body.topic.trim() }
        : {}),
      ...(typeof body.subtopic === 'string' && body.subtopic.trim() !== ''
        ? { subtopic: body.subtopic.trim() }
        : {}),
      ...(typeof body.directory === 'string' && body.directory.trim() !== ''
        ? { directory: body.directory.trim() }
        : {}),
      ...(parentChatId === undefined ? {} : { parentChatId }),
      ...(body.permissionMode === undefined
        ? {}
        : { permissionMode: body.permissionMode })
    });

    if (parentChatId !== undefined) {
      const parentDepth =
        caller.mode === 'agent_session'
          ? Math.max(caller.orchestrationDepth, auth.getChatOrchestrationDepth(caller.chatId))
          : auth.getChatOrchestrationDepth(parentChatId);
      const childDepth = parentDepth + 1;
      if (dispatchCoordinator !== undefined) {
        dispatchCoordinator.recordChatDepth(current.chatId, childDepth);
      } else {
        auth.setChatOrchestrationDepth(current.chatId, childDepth);
      }
    }

    if (model !== undefined || thinking !== undefined) {
      current = await chat.service.updateSettings(current.chatId, {
        expectedRevision: current.revision,
        ...(model === undefined ? {} : { model }),
        ...(thinking === undefined ? {} : { thinking })
      });
    }

    let initialSubmission: unknown;
    if (typeof body.prompt === 'string' && body.prompt.trim() !== '') {
      const promptInputId =
        operationId !== undefined
          ? deterministicUuid(operationId, 'chat-create-prompt')
          : randomUUID();
      initialSubmission = await chat.service.submit(current.chatId, {
        inputId: promptInputId,
        kind: 'message',
        text: body.prompt
      });
      current = await chat.service.read(current.chatId);
    }

    uiEvents.publish({ type: 'chats.changed', chatId: current.chatId, reason: 'created' });
    const responseBody = {
      ok: true as const,
      data: initialSubmission === undefined ? current : { ...current, initialSubmission }
    };
    auth.saveIdempotency(caller, 'chat.create', operationId, body, 201, responseBody);
    reply.code(201);
    return responseBody;
  });

  app.get('/api/cli/chats/:chatId', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    return sendCliSuccess(reply, summary);
  });

  app.get('/api/cli/chats/:chatId/read', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const rawTurns = (request.query as { turns?: string }).turns;
    const maxTurns = rawTurns === undefined ? 10 : Number(rawTurns);
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) {
      throw new CliHttpError(400, 'invalid_request', "'turns' must be an integer between 1 and 200.");
    }
    const [inputs, records] = await Promise.all([
      chat.service.inputs(chatId, { limit: Math.max(100, maxTurns * 4) }),
      readAllChatRecords(chat.service, chatId)
    ]);
    const projected = projectChatTurns(inputs, records);
    const recentTurns = projected.slice(-maxTurns);
    return sendCliSuccess(reply, {
      chat: summary,
      todoSummary: summary.todoSummary ?? null,
      turns: recentTurns
    });
  });

  app.get('/api/cli/chats/:chatId/export', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const [inputs, records] = await Promise.all([
      chat.service.inputs(chatId, { limit: 1000 }),
      readAllChatRecords(chat.service, chatId)
    ]);
    const turns = projectChatTurns(inputs, records);
    const lines: string[] = [
      `# ${summary.title}`,
      '',
      `- Chat ID: ${summary.chatId}`,
      `- Role ID: ${summary.roleId}`,
      `- Status: ${summary.status}`,
      ...(summary.directory ? [`- Directory: ${summary.directory}`] : []),
      ''
    ];
    if (summary.todoSummary && summary.todoSummary.items.length > 0) {
      lines.push('## Todos', '');
      for (const item of summary.todoSummary.items) {
        lines.push(`- [${item.status}] ${item.content}`);
      }
      lines.push('');
    }
    lines.push('## Conversation', '');
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i]!;
      lines.push(`### Turn ${i + 1} (${turn.status})`, '');
      lines.push('**User:**', '', turn.userText, '');
      if (turn.assistantText.trim() !== '') {
        lines.push('**Assistant:**', '', turn.assistantText, '');
      }
    }
    const shellRecords = records.filter((r) => r.kind === 'chat.shell_command');
    if (shellRecords.length > 0) {
      lines.push('## Local Shell Commands', '');
      for (const rec of shellRecords) {
        const cmd = typeof rec.data.command === 'string' ? rec.data.command : '';
        const exitCode = rec.data.exitCode;
        const out = typeof rec.data.stdout === 'string' ? rec.data.stdout : '';
        const err = typeof rec.data.stderr === 'string' ? rec.data.stderr : '';
        lines.push(`- \`! ${cmd}\` (exit=${String(exitCode)})`);
        if (out.trim() !== '') lines.push('```', out.trimEnd(), '```');
        if (err.trim() !== '') lines.push('```stderr', err.trimEnd(), '```');
      }
      lines.push('');
    }
    const markdown = `${lines.join('\n').trimEnd()}\n`;
    return sendCliSuccess(reply, {
      chatId: summary.chatId,
      title: summary.title,
      markdown,
      bytes: Buffer.byteLength(markdown, 'utf8')
    });
  });

  app.get('/api/cli/chats/:chatId/records', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const query = request.query as { afterSequence?: string; limit?: string };
    const afterSeq = query.afterSequence === undefined ? 0 : Number(query.afterSequence);
    const limit = query.limit === undefined ? 200 : Number(query.limit);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new CliHttpError(400, 'invalid_request', "'afterSequence' must be a non-negative integer.");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new CliHttpError(400, 'invalid_request', "'limit' must be 1..1000.");
    }
    const page = await chat.service.records(chatId, afterSeq, limit);
    return sendCliSuccess(reply, page);
  });

  app.get('/api/cli/chats/:chatId/diff', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const query = request.query as { executionId?: string };
    let executionId = optionalUuid(query.executionId, 'executionId');
    if (executionId === undefined) {
      executionId = summary.currentExecutionId;
    }
    if (executionId === undefined) {
      const inputs = await chat.service.inputs(chatId, { limit: 100 });
      for (let i = inputs.length - 1; i >= 0; i -= 1) {
        if (inputs[i]!.executionId !== undefined) {
          executionId = inputs[i]!.executionId;
          break;
        }
      }
    }
    if (executionId === undefined) {
      return sendCliSuccess(reply, {
        chatId,
        status: 'unavailable',
        reasonCode: 'no_executions',
        files: []
      });
    }
    const snapshot = await chat.service.turnSnapshot(chatId, executionId);
    return sendCliSuccess(reply, { chatId, executionId, snapshot });
  });

  app.post('/api/cli/chats/:chatId/directory', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, `chat.directory:${chatId}`, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }
    if (typeof body.directory !== 'string' || body.directory.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'directory' must be a non-empty string.");
    }
    const receipt = await chat.service.setDirectory(chatId, {
      directory: body.directory.trim(),
      operationId: operationId ?? randomUUID()
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'directory_changed' });
    const responseBody = { ok: true as const, data: receipt };
    auth.saveIdempotency(caller, `chat.directory:${chatId}`, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.post('/api/cli/chats/:chatId/messages', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, `chat.send:${chatId}`, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    if (typeof body.text !== 'string' || body.text.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'text' must be a non-empty string.");
    }
    const mode = body.mode === undefined ? 'queue' : String(body.mode);
    if (mode !== 'queue' && mode !== 'steer' && mode !== 'interrupt') {
      throw new CliHttpError(400, 'invalid_request', "'mode' must be 'queue', 'steer', or 'interrupt'.");
    }

    const inputId =
      optionalUuid(body.inputId, 'inputId') ??
      (operationId !== undefined ? deterministicUuid(operationId, `chat-send:${chatId}`) : randomUUID());

    const preSummary = await chat.service.read(chatId);
    assertChatWorktreeNotRemoving(preSummary.directory);
    const receipt = await chat.service.submit(chatId, {
      inputId,
      kind: 'message',
      text: body.text
    });
    let interruptReceipt: unknown;
    if (mode === 'interrupt' && preSummary?.currentInputId !== undefined) {
      try {
        interruptReceipt = await chat.service.interruptAndSend(chatId, inputId, {
          operationId:
            operationId !== undefined
              ? deterministicUuid(operationId, `chat-interrupt-send:${chatId}`)
              : randomUUID(),
          expectedCurrentInputId: preSummary.currentInputId
        });
      } catch {
        // Turn already settled between read and submit; queued submission stays valid.
      }
    }
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'message_submitted' });
    const data = interruptReceipt === undefined ? receipt : { ...receipt, mode, interrupt: interruptReceipt };
    const responseBody = { ok: true as const, data };
    auth.saveIdempotency(caller, `chat.send:${chatId}`, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.get('/api/cli/chats/:chatId/wait', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const query = request.query as { timeoutSeconds?: string; timeoutMs?: string };
    let timeoutMs = 120_000;
    if (query.timeoutSeconds !== undefined) {
      const secs = Number(query.timeoutSeconds);
      if (!Number.isFinite(secs) || secs < 0 || secs > 600) {
        throw new CliHttpError(400, 'invalid_request', "'timeoutSeconds' must be between 0 and 600.");
      }
      timeoutMs = Math.round(secs * 1000);
    } else if (query.timeoutMs !== undefined) {
      const ms = Number(query.timeoutMs);
      if (!Number.isFinite(ms) || ms < 0 || ms > 600_000) {
        throw new CliHttpError(400, 'invalid_request', "'timeoutMs' must be between 0 and 600000.");
      }
      timeoutMs = Math.round(ms);
    }

    const snapshotState = async () => {
      const [summary, inputs] = await Promise.all([
        chat.service.read(chatId),
        chat.service.inputs(chatId, { limit: 100 })
      ]);
      const latestInput = inputs[inputs.length - 1];
      let lastTurn: ProjectedChatTurn | undefined;
      if (latestInput !== undefined) {
        const records = await readAllChatRecords(chat.service, chatId);
        const turns = projectChatTurns(inputs, records);
        lastTurn = turns[turns.length - 1];
      }
      return {
        summary,
        inputs,
        latestInput,
        lastTurn,
        settled: isChatTurnSettled(summary, inputs)
      };
    };

    const result = await new Promise<{
      readonly ok: true;
      readonly settled: boolean;
      readonly timedOut: boolean;
      readonly chat: ChatSummary;
      readonly lastTurn?: ProjectedChatTurn;
      readonly latestInput?: ChatInputView;
    }>((resolve, reject) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: () => void = () => undefined;
      let checking = false;
      let rerunNeeded = false;

      const finish = (value: {
        readonly ok: true;
        readonly settled: boolean;
        readonly timedOut: boolean;
        readonly chat: ChatSummary;
        readonly lastTurn?: ProjectedChatTurn;
        readonly latestInput?: ChatInputView;
      }): void => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
        request.raw.off('close', onAbort);
        resolve(value);
      };

      const fail = (error: unknown): void => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
        request.raw.off('close', onAbort);
        reject(error);
      };

      const onAbort = (): void => {
        void snapshotState().then(
          (snap) =>
            finish({
              ok: true,
              settled: snap.settled,
              timedOut: !snap.settled,
              chat: snap.summary,
              ...(snap.lastTurn ? { lastTurn: snap.lastTurn } : {}),
              ...(snap.latestInput ? { latestInput: snap.latestInput } : {})
            }),
          fail
        );
      };

      const evaluate = async (): Promise<void> => {
        if (finished) return;
        if (checking) {
          rerunNeeded = true;
          return;
        }
        checking = true;
        try {
          do {
            rerunNeeded = false;
            const snap = await snapshotState();
            if (snap.settled || timeoutMs === 0) {
              finish({
                ok: true,
                settled: snap.settled,
                timedOut: !snap.settled,
                chat: snap.summary,
                ...(snap.lastTurn ? { lastTurn: snap.lastTurn } : {}),
                ...(snap.latestInput ? { latestInput: snap.latestInput } : {})
              });
              return;
            }
          } while (rerunNeeded && !finished);
        } catch (error) {
          fail(error);
        } finally {
          checking = false;
        }
      };

      unsubscribe = chat.service.subscribeRecords(
        chatId,
        () => {
          void evaluate();
        },
        () => {
          void evaluate();
        }
      );

      request.raw.on('close', onAbort);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          void snapshotState().then(
            (snap) =>
              finish({
                ok: true,
                settled: snap.settled,
                timedOut: !snap.settled,
                chat: snap.summary,
                ...(snap.lastTurn ? { lastTurn: snap.lastTurn } : {}),
                ...(snap.latestInput ? { latestInput: snap.latestInput } : {})
              }),
            fail
          );
        }, timeoutMs);
        timer.unref?.();
      }

      void evaluate();
    });

    return sendCliSuccess(reply, result);
  });

  app.post('/api/cli/chats/:chatId/stop', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = request.body === undefined ? {} : asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, `chat.stop:${chatId}`, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }
    const receipt = await chat.service.stop(chatId, { operationId: operationId ?? randomUUID() });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'interrupted' });
    const responseBody = { ok: true as const, data: receipt };
    auth.saveIdempotency(caller, `chat.stop:${chatId}`, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.post('/api/cli/chats/:chatId/interrupt', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = request.body === undefined ? {} : asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, `chat.stop:${chatId}`, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }
    const receipt = await chat.service.stop(chatId, { operationId: operationId ?? randomUUID() });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'interrupted' });
    const responseBody = { ok: true as const, data: receipt };
    auth.saveIdempotency(caller, `chat.stop:${chatId}`, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.post('/api/cli/chats/:chatId/resume', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const summary = await chat.service.read(chatId);
    assertChatWorktreeNotRemoving(summary.directory);
    const receipt = await chat.service.resumeQueue(chatId);
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'resumed' });
    return sendCliSuccess(reply, receipt);
  });

  app.post('/api/cli/chats/:chatId/rename', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    if (typeof body.title !== 'string' || body.title.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'title' must be a non-empty string.");
    }
    const updated = await chat.service.rename(chatId, {
      title: body.title.trim(),
      ...(typeof body.expectedRevision === 'number'
        ? { expectedRevision: body.expectedRevision }
        : {})
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'renamed' });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/chats/:chatId/metadata', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    const hasTitle = body.title !== undefined;
    const hasTopic = body.topic !== undefined;
    const hasSubtopic = body.subtopic !== undefined;
    if (!hasTitle && !hasTopic && !hasSubtopic) {
      throw new CliHttpError(
        400,
        'invalid_request',
        "At least one of 'title', 'topic', or 'subtopic' must be provided."
      );
    }
    if (hasTitle && (typeof body.title !== 'string' || body.title.trim() === '')) {
      throw new CliHttpError(400, 'invalid_request', "'title' must be a non-empty string.");
    }
    if (hasTopic && body.topic !== null && typeof body.topic !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'topic' must be a string or null.");
    }
    if (hasSubtopic && body.subtopic !== null && typeof body.subtopic !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'subtopic' must be a string or null.");
    }
    const updated = await chat.service.updateMetadata(chatId, {
      ...(typeof body.expectedRevision === 'number'
        ? { expectedRevision: body.expectedRevision }
        : {}),
      ...(hasTitle ? { title: (body.title as string).trim() } : {}),
      ...(hasTopic ? { topic: body.topic as string | null } : {}),
      ...(hasSubtopic ? { subtopic: body.subtopic as string | null } : {})
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'metadata_updated' });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/chats/:chatId/summarize-title', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const receipt = await chat.service.summarizeTitle(chatId);
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'title_summarized' });
    return sendCliSuccess(reply, receipt);
  });

  app.post('/api/cli/chats/:chatId/archive', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const body = request.body === undefined ? {} : asObject(request.body);
    const expectedRevision =
      typeof body.expectedRevision === 'number' ? body.expectedRevision : summary.revision;
    const archived = await chat.service.archive(chatId, { expectedRevision });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'archived' });
    return sendCliSuccess(reply, archived);
  });

  app.post('/api/cli/chats/:chatId/pin', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    if (typeof body.pinned !== 'boolean') {
      throw new CliHttpError(400, 'invalid_request', "'pinned' must be a boolean.");
    }
    const updated = await chat.service.setPinned(chatId, { pinned: body.pinned });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'pinned' });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/chats/:chatId/unread', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const event = uiEvents.publish({ type: 'chat.unread', chatId });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'unread' });
    return sendCliSuccess(reply, { chatId, unread: true, event });
  });

  app.post('/api/cli/chats/:chatId/settings', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    const expectedRevision =
      typeof body.expectedRevision === 'number' ? body.expectedRevision : summary.revision;
    const updated = await chat.service.updateSettings(chatId, {
      expectedRevision,
      ...(body.model !== undefined ? { model: body.model as ChatSummary['settings']['model'] | null } : {}),
      ...(body.thinking !== undefined
        ? { thinking: body.thinking as ChatSummary['settings']['thinking'] | null }
        : {}),
      ...(body.permissionMode !== undefined
        ? {
            permissionMode:
              body.permissionMode === null
                ? null
                : isExecutionPermissionMode(body.permissionMode)
                  ? body.permissionMode
                  : (() => {
                      throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
                    })()
          }
        : {})
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'settings' });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/chats/:chatId/todos', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);

    type MutableTodoItem = {
      content: string;
      status: 'pending' | 'in_progress' | 'completed';
      activeForm?: string;
    };

    let nextItems: MutableTodoItem[];
    if (Array.isArray(body.items)) {
      nextItems = body.items as MutableTodoItem[];
    } else if (body.action === 'clear') {
      nextItems = [];
    } else if (body.action === 'add') {
      const content = typeof body.content === 'string' ? body.content.trim() : '';
      if (content === '') {
        throw new CliHttpError(400, 'invalid_request', "'content' must be non-empty.");
      }
      const statusRaw = typeof body.status === 'string' ? body.status : 'pending';
      if (!TODO_STATUSES.has(statusRaw)) {
        throw new CliHttpError(400, 'invalid_request', "'status' must be pending|in_progress|completed.");
      }
      const existing: MutableTodoItem[] = (summary.todoSummary?.items ?? []).map((item) => ({
        content: item.content,
        status: item.status,
        ...(item.activeForm === undefined ? {} : { activeForm: item.activeForm })
      }));
      existing.push({
        content,
        status: statusRaw as MutableTodoItem['status'],
        ...(typeof body.activeForm === 'string' && body.activeForm.trim() !== ''
          ? { activeForm: body.activeForm.trim() }
          : {})
      });
      nextItems = existing;
    } else if (body.action === 'check') {
      const targetRaw = typeof body.target === 'string' ? body.target.trim() : '';
      if (targetRaw === '') {
        throw new CliHttpError(400, 'invalid_request', "'target' (1-based index or substring) is required.");
      }
      const statusRaw = typeof body.status === 'string' ? body.status : 'completed';
      if (!TODO_STATUSES.has(statusRaw)) {
        throw new CliHttpError(400, 'invalid_request', "'status' must be completed|in_progress|pending.");
      }
      const current = (summary.todoSummary?.items ?? []).map((item) => ({
        content: item.content,
        status: item.status,
        ...(item.activeForm === undefined ? {} : { activeForm: item.activeForm })
      }));
      let matchIdx = -1;
      if (/^\d+$/.test(targetRaw)) {
        const idx = Number(targetRaw) - 1;
        if (idx < 0 || idx >= current.length) {
          throw new CliHttpError(404, 'todo_not_found', `Todo #${targetRaw} out of range (1..${current.length}).`);
        }
        matchIdx = idx;
      } else {
        const lower = targetRaw.toLowerCase();
        const matches = current
          .map((item, idx) => ({ item, idx }))
          .filter(({ item }) => item.content.toLowerCase().includes(lower));
        if (matches.length === 0) {
          throw new CliHttpError(404, 'todo_not_found', `No todo matched '${targetRaw}'.`);
        }
        if (matches.length > 1) {
          throw new CliHttpError(
            409,
            'todo_ambiguous',
            `Multiple todos matched '${targetRaw}'; pass a 1-based index or specific substring.`
          );
        }
        matchIdx = matches[0]!.idx;
      }
      current[matchIdx] = {
        ...current[matchIdx]!,
        status: statusRaw as MutableTodoItem['status']
      };
      nextItems = current;
    } else {
      throw new CliHttpError(400, 'invalid_request', "'items' array or valid 'action' (add|check|clear) is required.");
    }

    const receipt = await chat.service.updateTodos(chatId, {
      items: nextItems
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'todo_updated' });
    return sendCliSuccess(reply, receipt);
  });

  app.post('/api/cli/chats/:chatId/note', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    if (body.status !== undefined) {
      if (typeof body.status !== 'string' || !AGENT_NOTE_STATUSES.has(body.status)) {
        throw new CliHttpError(
          400,
          'invalid_request',
          "'status' must be todo | in_progress | in_review | done."
        );
      }
    }
    const record = await chat.service.appendAgentNote(chatId, {
      text: typeof body.text === 'string' ? body.text : '',
      ...(typeof body.status === 'string' ? { status: body.status } : {})
    });
    if (body.unread === true) {
      uiEvents.publish({ type: 'chat.unread', chatId });
    }
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'agent_note' });
    return sendCliSuccess(reply, record);
  });

  // --- Studio ---

  app.get('/api/cli/studio/roles', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const roles = await catalog.service.listRoles({ includeArchived });
    return sendCliSuccess(reply, roles);
  });

  app.get('/api/cli/studio/roles/:roleRef', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const rawRef = decodeURIComponent(String((request.params as { roleRef: string }).roleRef));
    const role = await resolveRoleRef(catalog, rawRef, caller, chat.service);
    let resolvedExecution: unknown = null;
    try {
      const resolved = await catalog.service.resolveExecution({
        roleRef: { roleId: role.roleId, revision: role.revision }
      });
      resolvedExecution = {
        runtimeConfig: resolved.runtimeConfig,
        runtimeId: resolved.runtimeId,
        settings: resolved.settings,
        runnable: resolved.runnable,
        missing: resolved.missing,
        fieldSources: resolved.fieldSources
      };
    } catch {
      resolvedExecution = null;
    }
    return sendCliSuccess(reply, { ...role, resolvedExecution });
  });

  app.post('/api/cli/studio/roles', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    let ephemeralDemandId: string | undefined;
    if (body.ephemeralDemandId !== undefined) {
      if (typeof body.ephemeralDemandId !== 'string' || body.ephemeralDemandId.trim() === '') {
        throw new CliHttpError(
          400,
          'invalid_request',
          "'ephemeralDemandId' must be a non-empty string."
        );
      }
      ephemeralDemandId = body.ephemeralDemandId.trim();
      if (taskSpaceCoordinator === undefined) {
        throw new CliHttpError(
          503,
          'task_space_unavailable',
          'TaskSpaceCoordinator is not available.'
        );
      }
    }
    const preset = resolveRolePreset(body.preset);
    const explicitName = typeof body.name === 'string' ? body.name.trim() : '';
    const name = explicitName !== '' ? explicitName : (preset?.name ?? '');
    if (name === '') {
      throw new CliHttpError(400, 'invalid_request', "'name' is required (or pass 'preset').");
    }
    const model = parseModelSelection(body.model);
    if (model === null) {
      throw new CliHttpError(400, 'invalid_request', "'model' cannot be null on role create.");
    }
    const thinking =
      typeof body.thinking === 'string' && body.thinking.trim() !== ''
        ? { variant: body.thinking.trim() }
        : undefined;
    if (body.permissionMode !== undefined && !isExecutionPermissionMode(body.permissionMode)) {
      throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
    }
    if (body.avatar !== undefined && typeof body.avatar !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'avatar' must be a string on role create.");
    }
    if (body.studioAuthority !== undefined && typeof body.studioAuthority !== 'boolean') {
      throw new CliHttpError(400, 'invalid_request', "'studioAuthority' must be a boolean.");
    }

    // Strategy A recruiting guard: enforced inside initialized Project Task Spaces BEFORE any RuntimeConfig/Role write.
    if (caller.mode === 'agent_session' && taskSpaceCoordinator !== undefined) {
      const callerChat = await chat.service.read(caller.chatId).catch(() => undefined);
      const projectKey =
        callerChat?.directory !== undefined
          ? await taskSpaceCoordinator.resolveProjectKeyForDirectory(callerChat.directory)
          : null;
      if (projectKey !== null) {
        const space = taskSpaceCoordinator.getPersistedSpace(projectKey);
        if (space !== undefined) {
          const policy = space.agentPool.recruitingPolicy;
          if (policy === 'pool_only') {
            throw new CliHttpError(
              403,
              'role_creation_disabled_by_project_policy',
              'Role creation is disabled by project agent pool policy (pool_only).'
            );
          }
          if (policy === 'confirm_permanent_allow_ephemeral') {
            if (ephemeralDemandId === undefined) {
              throw new CliHttpError(
                403,
                'permanent_role_requires_human_approval',
                'Under Strategy A, permanent role creation requires human approval on the demand plan gate (`proposedRoles`), or pass `--ephemeral-demand <demandId>` to create a temporary demand-scoped role.'
              );
            }
            await taskSpaceCoordinator.validateEphemeralRoleTarget(projectKey, ephemeralDemandId);
          } else if (ephemeralDemandId !== undefined) {
            await taskSpaceCoordinator.validateEphemeralRoleTarget(projectKey, ephemeralDemandId);
          }
        } else if (ephemeralDemandId !== undefined) {
          await taskSpaceCoordinator.validateEphemeralRoleTarget(projectKey, ephemeralDemandId);
        }
      } else if (ephemeralDemandId !== undefined) {
        throw new CliHttpError(
          403,
          'task_project_forbidden',
          'Agent session without a project directory cannot attach an ephemeral role to a demand.'
        );
      }
    } else if (caller.mode === 'local_owner' && ephemeralDemandId !== undefined && taskSpaceCoordinator !== undefined) {
      await taskSpaceCoordinator.validateEphemeralRoleTarget(null, ephemeralDemandId);
    }

    let runtimeConfigId: string | undefined;
    if (typeof body.runtime === 'string' && body.runtime.trim() !== '') {
      const rawRuntime = body.runtime.trim();
      const rcOptions = {
        ...(model === undefined ? {} : { model }),
        ...(thinking === undefined ? {} : { thinking })
      };
      if (UUID_PATTERN.test(rawRuntime)) {
        try {
          const rc = await catalog.service.getRuntimeConfig({ runtimeConfigId: rawRuntime });
          runtimeConfigId = rc.runtimeConfigId;
        } catch {
          const installations = await runtime.installations.list();
          const inst = installations.find((item) => item.runtimeId === rawRuntime);
          if (inst === undefined) {
            throw new CliHttpError(404, 'runtime_not_found', `Runtime or RuntimeConfig '${rawRuntime}' was not found.`);
          }
          runtimeConfigId = await resolveOrCreateRuntimeConfigForInstallation(
            catalog,
            inst,
            rcOptions
          );
        }
      } else {
        const lowerKind = rawRuntime.toLowerCase();
        const [installations, preferences] = await Promise.all([
          runtime.installations.list(),
          runtime.installations.getPreferences()
        ]);
        const matching = installations.filter((item) => item.kind.toLowerCase() === lowerKind);
        if (matching.length === 0) {
          throw new CliHttpError(
            404,
            'runtime_not_found',
            `No registered installation matched runtime brand '${rawRuntime}'.`
          );
        }
        const supported = matching.filter(
          (item) => item.capabilities.execution?.status === 'supported'
        );
        const pool = supported.length > 0 ? supported : matching;
        const canonicalKind = pool[0]!.kind;
        const matchedInstall =
          resolvePreferredRuntimeInstallation(canonicalKind, pool, preferences[canonicalKind]) ??
          pool[0]!;
        runtimeConfigId = await resolveOrCreateRuntimeConfigForInstallation(
          catalog,
          matchedInstall,
          rcOptions
        );
      }
    }

    const description =
      typeof body.description === 'string' ? body.description : preset?.description;
    const instructions =
      typeof body.instructions === 'string' ? body.instructions : preset?.instructions;
    const avatar = typeof body.avatar === 'string' ? body.avatar : preset?.avatar;
    const effectivePermissionMode =
      body.permissionMode !== undefined
        ? (body.permissionMode as ExecutionPermissionMode)
        : preset?.permissionMode;
    const effectiveStudioAuthority =
      typeof body.studioAuthority === 'boolean' ? body.studioAuthority : preset?.studioAuthority;

    const created = await catalog.service.createRole({
      name,
      ...(description === undefined ? {} : { description }),
      ...(instructions === undefined ? {} : { instructions }),
      ...(avatar === undefined ? {} : { avatar }),
      ...(effectiveStudioAuthority === undefined
        ? {}
        : { studioAuthority: effectiveStudioAuthority }),
      ...(runtimeConfigId === undefined ? {} : { runtimeConfigId }),
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(effectivePermissionMode === undefined ? {} : { permissionMode: effectivePermissionMode })
    });
    if (ephemeralDemandId !== undefined && taskSpaceCoordinator !== undefined) {
      try {
        await taskSpaceCoordinator.registerEphemeralRole(ephemeralDemandId, created.roleId);
      } catch (error) {
        await catalog.service.archiveRole(created.roleId, created.revision).catch(() => undefined);
        throw error;
      }
    }
    uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: created.roleId });
    return sendCliSuccess(
      reply,
      ephemeralDemandId === undefined ? created : { ...created, ephemeralDemandId },
      201
    );
  });

  app.post('/api/cli/studio/roles/:roleRef/update', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const rawRef = decodeURIComponent(String((request.params as { roleRef: string }).roleRef));
    const currentRole = await resolveRoleRef(catalog, rawRef, caller, chat.service);
    const body = asObject(request.body);
    const preset = resolveRolePreset(body.preset);
    const expectedRevision =
      body.expectedRevision === undefined ? currentRole.revision : Number(body.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new CliHttpError(400, 'invalid_request', "'expectedRevision' must be a positive integer.");
    }

    const draft: Record<string, unknown> = {};
    if (preset !== undefined) {
      draft.description = preset.description;
      draft.instructions = preset.instructions;
      draft.avatar = preset.avatar;
      draft.permissionMode = preset.permissionMode ?? null;
      draft.studioAuthority = preset.studioAuthority;
    }
    if (typeof body.name === 'string') draft.name = body.name;
    if (typeof body.description === 'string') draft.description = body.description;
    if (typeof body.instructions === 'string') draft.instructions = body.instructions;
    if (body.avatar !== undefined) {
      if (body.avatar === null || body.avatar === 'null') {
        draft.avatar = null;
      } else if (typeof body.avatar === 'string') {
        draft.avatar = body.avatar;
      } else {
        throw new CliHttpError(400, 'invalid_request', "'avatar' must be a string or null.");
      }
    }
    if (body.studioAuthority !== undefined) {
      if (typeof body.studioAuthority !== 'boolean') {
        throw new CliHttpError(400, 'invalid_request', "'studioAuthority' must be a boolean.");
      }
      draft.studioAuthority = body.studioAuthority;
    }
    if (body.model !== undefined) draft.model = parseModelSelection(body.model);
    if (body.thinking !== undefined) {
      draft.thinking =
        body.thinking === null || body.thinking === 'null'
          ? null
          : typeof body.thinking === 'string'
            ? { variant: body.thinking.trim() }
            : body.thinking;
    }
    if (body.permissionMode !== undefined) {
      if (body.permissionMode === null || body.permissionMode === 'null') {
        draft.permissionMode = null;
      } else if (isExecutionPermissionMode(body.permissionMode)) {
        draft.permissionMode = body.permissionMode;
      } else {
        throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
      }
    }
    if (body.runtimeConfigId === null) {
      draft.runtimeConfigId = null;
    } else if (body.runtimeConfigId !== undefined) {
      draft.runtimeConfigId = requiredUuid(body.runtimeConfigId, 'runtimeConfigId');
    }
    const updated = await catalog.service.updateRole(
      currentRole.roleId,
      expectedRevision,
      draft as RoleDraft
    );
    uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: currentRole.roleId });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/studio/roles/:roleRef/archive', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const rawRef = decodeURIComponent(String((request.params as { roleRef: string }).roleRef));
    const currentRole = await resolveRoleRef(catalog, rawRef, caller, chat.service);
    const body = request.body === undefined ? {} : asObject(request.body);
    const expectedRevision =
      body.expectedRevision === undefined ? currentRole.revision : Number(body.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new CliHttpError(400, 'invalid_request', "'expectedRevision' must be a positive integer.");
    }
    const updated = await catalog.service.archiveRole(currentRole.roleId, expectedRevision);
    uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: currentRole.roleId });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/studio/roles/:roleRef/unarchive', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const rawRef = decodeURIComponent(String((request.params as { roleRef: string }).roleRef));
    const currentRole = await resolveRoleRef(catalog, rawRef, caller, chat.service);
    const body = request.body === undefined ? {} : asObject(request.body);
    const expectedRevision =
      body.expectedRevision === undefined ? currentRole.revision : Number(body.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new CliHttpError(400, 'invalid_request', "'expectedRevision' must be a positive integer.");
    }
    if (catalog.service.unarchiveRole === undefined) {
      throw new CliHttpError(
        503,
        'catalog_unavailable',
        'Role unarchive is not supported by this catalog service.'
      );
    }
    const updated = await catalog.service.unarchiveRole(currentRole.roleId, expectedRevision);
    uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: currentRole.roleId });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/studio/roles/:roleRef/runtime-config', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const rawRef = decodeURIComponent(String((request.params as { roleRef: string }).roleRef));
    const currentRole = await resolveRoleRef(catalog, rawRef, caller, chat.service);
    const body = asObject(request.body);
    if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
      throw new CliHttpError(400, 'invalid_request', "'expectedRevision' must be an integer.");
    }
    const runtimeConfigId =
      body.runtimeConfigId === null
        ? null
        : requiredUuid(body.runtimeConfigId, 'runtimeConfigId');
    const updated = await catalog.service.updateRole(currentRole.roleId, body.expectedRevision, {
      runtimeConfigId
    });
    uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: currentRole.roleId });
    return sendCliSuccess(reply, updated);
  });

  app.get('/api/cli/studio/skills', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const all = await catalog.service.listResources({ includeArchived });
    return sendCliSuccess(
      reply,
      all.filter((res) => res.kind === 'skill')
    );
  });

  app.get('/api/cli/studio/skills/host-discovered', async (request, reply) => {
    await authorize(request, true);
    const data = await injectInternalJson(app, 'GET', '/api/skills/host-discovered');
    return sendCliSuccess(reply, data);
  });

  app.get('/api/cli/studio/skills/:skillRef', async (request, reply) => {
    await authorize(request, true);
    const rawKey = decodeURIComponent(String((request.params as { skillRef: string }).skillRef));
    const target = await resolveResourceRef(catalog, 'skill', rawKey);
    const pkg = await catalog.service.readResourcePackage(
      { resourceId: target.resourceId, revision: target.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    return sendCliSuccess(reply, { resource: target, package: pkg });
  });

  app.post('/api/cli/studio/skills', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    const displayName = typeof body.name === 'string' ? body.name.trim() : '';
    const markdownBody = typeof body.body === 'string' ? body.body : '';
    if (displayName === '') {
      throw new CliHttpError(400, 'invalid_request', "'name' is required.");
    }
    if (markdownBody.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'body' must be non-empty Markdown.");
    }
    const description =
      typeof body.description === 'string' && body.description.trim() !== ''
        ? body.description.trim()
        : displayName;
    const slug =
      typeof body.slug === 'string' && body.slug.trim() !== ''
        ? body.slug.trim()
        : parseSlugFromName(displayName);
    if (!SKILL_SLUG_PATTERN.test(slug)) {
      throw new CliHttpError(400, 'invalid_request', `Skill slug '${slug}' is invalid kebab-case.`);
    }

    let mountRole: RoleSummary | undefined;
    if (typeof body.mount === 'string' && body.mount.trim() !== '') {
      mountRole = await resolveRoleRef(catalog, body.mount.trim(), caller, chat.service);
    }

    const skillMd = [
      '---',
      `name: ${slug}`,
      `description: ${JSON.stringify(description)}`,
      '---',
      '',
      markdownBody.trimEnd(),
      ''
    ].join('\n');
    const packageInput = {
      format: 'sidera-skill-v1' as const,
      files: [{ path: 'SKILL.md', encoding: 'utf8' as const, content: skillMd }]
    };
    validateSkillPackage(packageInput);

    const created = await catalog.service.createResource({
      kind: 'skill',
      name: displayName,
      description,
      ownership: { kind: 'shared' },
      configuration: { skillSlug: slug }
    });
    const saved = await catalog.service.saveResourcePackage(
      created.resourceId,
      created.revision,
      { actor: 'local-owner', action: 'manage' },
      packageInput
    );
    uiEvents.publish({ type: 'catalog.changed', resource: 'resources', resourceId: saved.resourceId });

    let mountedRole: RoleSummary | undefined;
    if (mountRole !== undefined) {
      mountedRole = await mountResourceOnRole(catalog, saved, mountRole, uiEvents);
    }
    return sendCliSuccess(
      reply,
      mountedRole === undefined ? { resource: saved } : { resource: saved, role: mountedRole },
      201
    );
  });

  app.post('/api/cli/studio/skills/import', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    if (typeof body.directory !== 'string' || body.directory.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'directory' must be a non-empty string.");
    }
    const rawMount =
      typeof body.mount === 'string'
        ? body.mount.trim()
        : typeof body.roleId === 'string'
          ? body.roleId.trim()
          : undefined;
    const role = rawMount ? await resolveRoleRef(catalog, rawMount, caller, chat.service) : undefined;
    const data = await injectInternalJson(app, 'POST', '/api/skills/import-directory', {
      directory: body.directory.trim(),
      ...(role === undefined ? {} : { roleId: role.roleId })
    });
    uiEvents.publish({ type: 'catalog.changed', resource: 'resources' });
    return sendCliSuccess(reply, data);
  });

  app.post('/api/cli/studio/skills/import-host', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    if (!Array.isArray(body.keys) || body.keys.length === 0) {
      throw new CliHttpError(400, 'invalid_request', "'keys' must be a non-empty array of strings.");
    }
    const keys: string[] = [];
    for (const raw of body.keys) {
      if (typeof raw !== 'string' || raw.trim() === '') {
        throw new CliHttpError(400, 'invalid_request', "Each entry in 'keys' must be a non-empty string.");
      }
      keys.push(raw.trim());
    }
    const rawMount =
      typeof body.mount === 'string'
        ? body.mount.trim()
        : typeof body.roleId === 'string'
          ? body.roleId.trim()
          : undefined;
    const role = rawMount ? await resolveRoleRef(catalog, rawMount, caller, chat.service) : undefined;
    if (body.syncMountedRoles !== undefined && typeof body.syncMountedRoles !== 'boolean') {
      throw new CliHttpError(400, 'invalid_request', "'syncMountedRoles' must be a boolean.");
    }
    const data = await injectInternalJson(app, 'POST', '/api/skills/import-host', {
      keys,
      ...(role === undefined ? {} : { roleId: role.roleId }),
      ...(typeof body.syncMountedRoles === 'boolean'
        ? { syncMountedRoles: body.syncMountedRoles }
        : {})
    });
    uiEvents.publish({ type: 'catalog.changed', resource: 'resources' });
    if (role !== undefined) {
      uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: role.roleId });
    }
    return sendCliSuccess(reply, data);
  });

  app.post('/api/cli/studio/skills/mount', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    if (typeof body.skill !== 'string' || typeof body.role !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'skill' and 'role' are required.");
    }
    const [skill, role] = await Promise.all([
      resolveResourceRef(catalog, 'skill', body.skill),
      resolveRoleRef(catalog, body.role, caller, chat.service)
    ]);
    const updatedRole = await mountResourceOnRole(catalog, skill, role, uiEvents);
    return sendCliSuccess(reply, { skill, role: updatedRole });
  });

  app.post('/api/cli/studio/skills/unmount', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    if (typeof body.skill !== 'string' || typeof body.role !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'skill' and 'role' are required.");
    }
    const [skill, role] = await Promise.all([
      resolveResourceRef(catalog, 'skill', body.skill),
      resolveRoleRef(catalog, body.role, caller, chat.service)
    ]);
    const result = await unmountResourceFromRole(catalog, skill, role, uiEvents);
    return sendCliSuccess(reply, { skill, role: result.role, removed: result.removed });
  });

  app.get('/api/cli/studio/runtimes', async (request, reply) => {
    await authorize(request, true);
    const [installations, preferences] = await Promise.all([
      runtime.installations.list(),
      runtime.installations.getPreferences()
    ]);
    return sendCliSuccess(reply, { installations, preferences });
  });

  app.get('/api/cli/studio/runtimes/:runtimeId/models', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const runtimeId = requiredUuid((request.params as { runtimeId: string }).runtimeId, 'runtimeId');
    const workspaceDirectory =
      caller.mode === 'agent_session' && caller.workspaceDirectory !== undefined
        ? caller.workspaceDirectory
        : defaultWorkspaceDirectory;
    const scopeId =
      caller.mode === 'agent_session'
        ? (caller.roleId ?? caller.chatId)
        : randomUUID();
    const data = await runtime.models.inspect({
      runtimeId,
      workspaceDirectory,
      scopeId
    });
    return sendCliSuccess(reply, data);
  });

  app.get('/api/cli/studio/runtimes/:runtimeId/status', async (request, reply) => {
    await authorize(request, true);
    const runtimeId = requiredUuid((request.params as { runtimeId: string }).runtimeId, 'runtimeId');
    const data = await injectInternalJson(
      app,
      'GET',
      `/api/runtimes/${encodeURIComponent(runtimeId)}/auth-status`
    );
    return sendCliSuccess(reply, data);
  });

  app.get('/api/cli/studio/resources', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const resources = await catalog.service.listResources({ includeArchived });
    return sendCliSuccess(reply, resources);
  });

  app.get('/api/cli/studio/mcp', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const all = await catalog.service.listResources({ includeArchived });
    const mcpResources = all.filter((res) => res.kind === 'mcp');
    const projected = await Promise.all(
      mcpResources.map(async (res) => {
        try {
          const pkg = await catalog.service.readResourcePackage(
            { resourceId: res.resourceId, revision: res.revision },
            { actor: 'local-owner', action: 'manage' }
          );
          if ('definition' in pkg) {
            return {
              ...res,
              transport: pkg.definition.transport,
              enabled: pkg.definition.enabled,
              credentialIds: pkg.credentialIds
            };
          }
          return res;
        } catch {
          return res;
        }
      })
    );
    return sendCliSuccess(reply, projected);
  });

  app.post('/api/cli/studio/mcp/probe', async (request, reply) => {
    await authorizeStudioMutation(request);
    const body = asObject(request.body);
    const rawMcp =
      typeof body.mcp === 'string'
        ? body.mcp
        : typeof body.resourceId === 'string'
          ? body.resourceId
          : '';
    if (rawMcp.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'mcp' (or 'resourceId') is required.");
    }
    const mcp = await resolveResourceRef(catalog, 'mcp', rawMcp);
    const data = await injectInternalJson(app, 'POST', '/api/mcp/probe', {
      resourceId: mcp.resourceId,
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {})
    });
    return sendCliSuccess(reply, data);
  });

  app.post('/api/cli/studio/mcp/mount', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    if (typeof body.mcp !== 'string' || typeof body.role !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'mcp' and 'role' are required.");
    }
    const [mcp, role] = await Promise.all([
      resolveResourceRef(catalog, 'mcp', body.mcp),
      resolveRoleRef(catalog, body.role, caller, chat.service)
    ]);
    const updatedRole = await mountResourceOnRole(catalog, mcp, role, uiEvents);
    return sendCliSuccess(reply, { mcp, role: updatedRole });
  });

  app.post('/api/cli/studio/mcp/unmount', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    if (typeof body.mcp !== 'string' || typeof body.role !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'mcp' and 'role' are required.");
    }
    const [mcp, role] = await Promise.all([
      resolveResourceRef(catalog, 'mcp', body.mcp),
      resolveRoleRef(catalog, body.role, caller, chat.service)
    ]);
    const result = await unmountResourceFromRole(catalog, mcp, role, uiEvents);
    return sendCliSuccess(reply, { mcp, role: result.role, removed: result.removed });
  });

  app.get('/api/cli/studio/memory', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const qs = includeArchived ? '?includeArchived=true' : '';
    const data = await injectInternalJson(app, 'GET', `/api/memory-connections${qs}`);
    return sendCliSuccess(reply, data);
  });

  app.get('/api/cli/studio/memory/:memoryRef/items', async (request, reply) => {
    await authorize(request, true);
    const rawRef = decodeURIComponent(String((request.params as { memoryRef: string }).memoryRef));
    const mem = await resolveResourceRef(catalog, 'memory', rawRef);
    const rawItems = await injectInternalJson(
      app,
      'GET',
      `/api/memory-connections/${encodeURIComponent(mem.resourceId)}/items`
    );
    const queryText = (request.query as { query?: string }).query?.trim().toLowerCase();
    if (!queryText) {
      return sendCliSuccess(reply, { resource: mem, items: rawItems });
    }
    const record = typeof rawItems === 'object' && rawItems !== null ? (rawItems as Record<string, unknown>) : undefined;
    const entities = Array.isArray(record?.entities) ? record.entities : Array.isArray(rawItems) ? rawItems : [];
    const filtered = entities.filter((entry) => JSON.stringify(entry).toLowerCase().includes(queryText));
    return sendCliSuccess(reply, {
      resource: mem,
      items: Array.isArray(rawItems) ? filtered : { ...(record ?? {}), entities: filtered }
    });
  });

  app.post('/api/cli/studio/memory/:memoryRef/items', async (request, reply) => {
    await authorize(request, false);
    const rawRef = decodeURIComponent(String((request.params as { memoryRef: string }).memoryRef));
    const mem = await resolveResourceRef(catalog, 'memory', rawRef);
    const body = asObject(request.body);
    const entityName = typeof body.entityName === 'string' ? body.entityName.trim() : '';
    const observation = typeof body.observation === 'string' ? body.observation.trim() : '';
    if (entityName === '' || observation === '') {
      throw new CliHttpError(400, 'invalid_request', "'entityName' and 'observation' are required.");
    }
    const data = await injectInternalJson(
      app,
      'POST',
      `/api/memory-connections/${encodeURIComponent(mem.resourceId)}/items`,
      {
        entityName,
        ...(typeof body.entityType === 'string' && body.entityType.trim() !== ''
          ? { entityType: body.entityType.trim() }
          : {}),
        observation
      }
    );
    return sendCliSuccess(reply, data);
  });

  app.post('/api/cli/studio/memory/mount', async (request, reply) => {
    const { caller } = await authorizeStudioMutation(request);
    const body = asObject(request.body);
    if (typeof body.memory !== 'string' || typeof body.role !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'memory' and 'role' are required.");
    }
    const [mem, role] = await Promise.all([
      resolveResourceRef(catalog, 'memory', body.memory),
      resolveRoleRef(catalog, body.role, caller, chat.service)
    ]);
    const updatedRole = await mountResourceOnRole(catalog, mem, role, uiEvents);
    return sendCliSuccess(reply, { memory: mem, role: updatedRole });
  });

  // --- UI Navigation & Signals ---

  app.post('/api/cli/ui/open-chat', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    await auth.assertChatScope(caller, chatId);
    const focus = body.focus === true;
    if (!focus) {
      uiEvents.publish({ type: 'chats.changed', chatId, reason: 'ui.open_chat' });
      return sendCliSuccess(reply, { chatId, focus: false });
    }
    const record = await chat.service.appendUiCommand(chatId, { action: 'focus_chat' });
    uiEvents.publish({ type: 'ui.open_chat', chatId, focus: true });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'ui.open_chat' });
    return sendCliSuccess(reply, { chatId, focus: true, record });
  });

  app.post('/api/cli/ui/mark-unread', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    await auth.assertChatScope(caller, chatId);
    const event = uiEvents.publish({ type: 'chat.unread', chatId });
    return sendCliSuccess(reply, { chatId, event });
  });

  app.post('/api/cli/ui/open-file', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    await auth.assertChatScope(caller, chatId);
    if (typeof body.path !== 'string' || body.path.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'path' must be a non-empty string.");
    }
    const lineStart = body.lineStart;
    const lineEnd = body.lineEnd;
    if (lineStart !== undefined && (!Number.isInteger(lineStart) || (lineStart as number) < 1)) {
      throw new CliHttpError(400, 'invalid_request', "'lineStart' must be a positive integer.");
    }
    if (
      lineEnd !== undefined &&
      (!Number.isInteger(lineEnd) ||
        lineStart === undefined ||
        (lineEnd as number) < (lineStart as number))
    ) {
      throw new CliHttpError(400, 'invalid_request', "'lineEnd' must be an integer >= lineStart.");
    }

    let resolvedPath: string;
    try {
      const preview = await inspectWorkspaceFilePreview(
        chat.service,
        chatId,
        body.path.trim(),
        authorizedRootsNow()
      );
      resolvedPath = preview.path;
    } catch (error) {
      if (error instanceof WorkspaceInspectorError) {
        throw new CliHttpError(error.status, error.code, error.message);
      }
      throw error;
    }

    const record = await chat.service.appendUiCommand(chatId, {
      action: 'open_file',
      path: resolvedPath,
      ...(typeof lineStart === 'number' ? { lineStart } : {}),
      ...(typeof lineEnd === 'number' ? { lineEnd } : {})
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'ui.open_file' });
    return sendCliSuccess(reply, {
      chatId,
      path: resolvedPath,
      ...(typeof lineStart === 'number' ? { lineStart } : {}),
      ...(typeof lineEnd === 'number' ? { lineEnd } : {}),
      record
    });
  });

  app.post('/api/cli/ui/open-diff', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    await auth.assertChatScope(caller, chatId);
    let resolvedPath: string | undefined;
    if (body.path !== undefined) {
      if (typeof body.path !== 'string' || body.path.trim() === '') {
        throw new CliHttpError(400, 'invalid_request', "'path' must be a non-empty string.");
      }
      try {
        const diff = await inspectWorkspaceFileDiff(
          chat.service,
          chatId,
          body.path.trim(),
          authorizedRootsNow()
        );
        resolvedPath = diff.path;
      } catch (error) {
        if (error instanceof WorkspaceInspectorError) {
          throw new CliHttpError(error.status, error.code, error.message);
        }
        throw error;
      }
    }
    if (
      body.source !== undefined &&
      body.source !== 'working-tree' &&
      body.source !== 'turn'
    ) {
      throw new CliHttpError(400, 'invalid_request', "'source' must be 'working-tree' or 'turn'.");
    }
    if (body.layout !== undefined && body.layout !== 'unified' && body.layout !== 'split') {
      throw new CliHttpError(400, 'invalid_request', "'layout' must be 'unified' or 'split'.");
    }
    const executionId = optionalUuid(body.executionId, 'executionId');
    const source =
      body.source === 'turn' || body.source === 'working-tree' ? body.source : undefined;
    const record = await chat.service.appendUiCommand(chatId, {
      action: 'open_diff',
      ...(resolvedPath === undefined ? {} : { path: resolvedPath }),
      ...(source === undefined ? {} : { source }),
      ...(body.layout === undefined ? {} : { layout: body.layout }),
      ...(executionId === undefined ? {} : { executionId })
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'ui.open_diff' });
    return sendCliSuccess(reply, {
      chatId,
      ...(resolvedPath === undefined ? {} : { path: resolvedPath }),
      ...(source === undefined ? {} : { source }),
      ...(body.layout === undefined ? {} : { layout: body.layout }),
      ...(executionId === undefined ? {} : { executionId }),
      record
    });
  });

  // --- Managed Git Worktrees (`sidera worktree`) ---

  app.get('/api/cli/worktrees', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const mgr = requireWorktreeManager();
    const query = request.query as { repo?: string; cwd?: string };
    const result = await mgr.listWorktrees({
      caller,
      ...(typeof query.repo === 'string' ? { repo: query.repo } : {}),
      ...(typeof query.cwd === 'string' ? { fallbackCwd: query.cwd } : {})
    });
    return sendCliSuccess(reply, result);
  });

  app.post('/api/cli/worktrees', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const mgr = requireWorktreeManager();
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, 'worktree.create', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const worktree = await mgr.createWorktree({
      caller,
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.branch === 'string' ? { branch: body.branch } : {}),
      ...(typeof body.base === 'string' ? { base: body.base } : {}),
      ...(typeof body.repo === 'string' ? { repo: body.repo } : {}),
      ...(typeof body.path === 'string' ? { targetPath: body.path } : {}),
      ...(typeof body.cwd === 'string' ? { fallbackCwd: body.cwd } : {}),
      defaultBranchPrefix: 'worktree'
    });

    const responseBody = { ok: true as const, data: worktree };
    auth.saveIdempotency(caller, 'worktree.create', operationId, body, 201, responseBody);
    reply.code(201);
    return responseBody;
  });

  app.post('/api/cli/worktrees/spawn', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const mgr = requireWorktreeManager();
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, 'worktree.spawn', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    // 1. Pre-flight depth, role & flag validation BEFORE creating any worktree on disk.
    const callerDepth =
      caller.mode === 'agent_session'
        ? Math.max(caller.orchestrationDepth, auth.getChatOrchestrationDepth(caller.chatId))
        : 0;
    if (caller.mode === 'agent_session' && callerDepth >= 1) {
      throw new CliHttpError(
        403,
        'cli_orchestration_depth_exceeded',
        'Orchestration depth >= 1 cannot spawn nested worktree chats.'
      );
    }

    const rawRole = typeof body.role === 'string' ? body.role.trim() : '';
    if (rawRole === '') {
      throw new CliHttpError(400, 'invalid_request', "'role' is required for worktree spawn.");
    }
    const role = await resolveRoleRef(catalog, rawRole, caller, chat.service);

    if (body.permissionMode !== undefined && !isExecutionPermissionMode(body.permissionMode)) {
      throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
    }
    const model = parseModelSelection(body.model);
    if (model === null) {
      throw new CliHttpError(400, 'invalid_request', "'model' cannot be null when spawning.");
    }
    const thinking =
      typeof body.thinking === 'string' && body.thinking.trim() !== ''
        ? { variant: body.thinking.trim() }
        : undefined;
    const focus = body.focus === true;
    const noParent = body.noParent === true;

    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    const rawBranch = typeof body.branch === 'string' ? body.branch.trim() : '';
    const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
    const effectiveSlug =
      rawName ||
      (rawBranch ? deriveWorktreeSlugFromBranch(rawBranch) : rawTitle ? deriveDispatchSlugFromTitle(rawTitle) : '');
    if (effectiveSlug === '') {
      throw new CliHttpError(
        400,
        'invalid_request',
        'worktree spawn requires --name <slug> or --branch <branch>.'
      );
    }

    // 2. Provision the isolated worktree (fail-closed, zero fallback).
    const worktree = await mgr.createWorktree({
      caller,
      name: effectiveSlug,
      ...(rawBranch !== '' ? { branch: rawBranch } : {}),
      ...(typeof body.base === 'string' ? { base: body.base } : {}),
      ...(typeof body.repo === 'string' ? { repo: body.repo } : {}),
      ...(typeof body.path === 'string' ? { targetPath: body.path } : {}),
      ...(typeof body.cwd === 'string' ? { fallbackCwd: body.cwd } : {}),
      defaultBranchPrefix: 'worktree'
    });

    const parentChatId =
      noParent ? undefined : caller.mode === 'agent_session' ? caller.chatId : undefined;
    const childDepth = caller.mode === 'agent_session' ? callerDepth + 1 : 0;

    let createdChat: ChatSummary | undefined;
    let initialSubmission: unknown;
    try {
      const rawTopic = typeof body.topic === 'string' && body.topic.trim() !== '' ? body.topic.trim() : undefined;
      const rawSubtopic =
        typeof body.subtopic === 'string' && body.subtopic.trim() !== ''
          ? body.subtopic.trim()
          : undefined;
      createdChat = await chat.service.create({
        roleId: role.roleId,
        title: rawTitle || `${worktree.branch ?? effectiveSlug}`,
        ...(rawTitle === '' ? { titleSource: 'auto_initial' as const } : {}),
        ...(rawTopic === undefined ? {} : { topic: rawTopic }),
        ...(rawSubtopic === undefined ? {} : { subtopic: rawSubtopic }),
        directory: worktree.path,
        ...(parentChatId === undefined ? {} : { parentChatId }),
        ...(body.permissionMode === undefined
          ? {}
          : { permissionMode: body.permissionMode as ExecutionPermissionMode })
      });

      if (childDepth > 0) {
        if (dispatchCoordinator !== undefined) {
          dispatchCoordinator.recordChatDepth(createdChat.chatId, childDepth);
        } else {
          auth.setChatOrchestrationDepth(createdChat.chatId, childDepth);
        }
      }

      if (model !== undefined || thinking !== undefined) {
        createdChat = await chat.service.updateSettings(createdChat.chatId, {
          expectedRevision: createdChat.revision,
          ...(model === undefined ? {} : { model }),
          ...(thinking === undefined ? {} : { thinking })
        });
      }

      if (typeof body.prompt === 'string' && body.prompt.trim() !== '') {
        const promptInputId =
          operationId !== undefined
            ? deterministicUuid(operationId, 'worktree-spawn-prompt')
            : randomUUID();
        initialSubmission = await chat.service.submit(createdChat.chatId, {
          inputId: promptInputId,
          kind: 'message',
          text: body.prompt
        });
        createdChat = await chat.service.read(createdChat.chatId);
      }

      if (worktree.branch !== null) {
        dispatchCoordinator?.recordPeerBranchBinding({
          chatId: createdChat.chatId,
          repoRoot: worktree.repoRoot,
          branch: worktree.branch,
          ...(createdChat.subtopic === undefined ? {} : { subtopic: createdChat.subtopic }),
          worktreePath: worktree.path
        });
      }
    } catch (error) {
      if (createdChat !== undefined) {
        await rollbackCreatedChat(createdChat.chatId);
      }
      await mgr.rollbackCreatedWorktree(worktree.repoRoot, worktree.path);
      throw error;
    }

    uiEvents.publish({
      type: 'chats.changed',
      chatId: createdChat.chatId,
      reason: 'worktree_spawned'
    });
    if (focus) {
      await chat.service.appendUiCommand(createdChat.chatId, { action: 'focus_chat' });
      uiEvents.publish({ type: 'ui.open_chat', chatId: createdChat.chatId, focus: true });
    }

    const responseData = {
      chat: createdChat,
      chatId: createdChat.chatId,
      worktree,
      focus,
      parentChatId: parentChatId ?? null,
      orchestrationDepth: childDepth,
      ...(initialSubmission === undefined ? {} : { initialSubmission })
    };
    const responseBody = { ok: true as const, data: responseData };
    auth.saveIdempotency(caller, 'worktree.spawn', operationId, body, 201, responseBody);
    reply.code(201);
    return responseBody;
  });

  app.post('/api/cli/worktrees/remove', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const mgr = requireWorktreeManager();
    const body = asObject(request.body);
    const target = typeof body.target === 'string' ? body.target.trim() : '';
    if (target === '') {
      throw new CliHttpError(400, 'invalid_request', "'target' is required.");
    }

    const result = await mgr.removeWorktree({
      caller,
      target,
      ...(typeof body.repo === 'string' ? { repo: body.repo } : {}),
      ...(typeof body.cwd === 'string' ? { fallbackCwd: body.cwd } : {}),
      archiveChats: body.archiveChats === true,
      force: body.force === true,
      hasDispatchForWorktree: (parentChatId, wtPath) =>
        dispatchCoordinator?.hasDispatchForWorktree(parentChatId, wtPath) ?? false,
      onBeforeForceStopChat: (chatId) =>
        dispatchCoordinator?.forceStopDispatchForChat(chatId),
      onChatArchived: (archivedId) => {
        uiEvents.publish({ type: 'chats.changed', chatId: archivedId, reason: 'worktree_removed' });
      }
    });

    return sendCliSuccess(reply, result);
  });

  // --- Uniform Peer Sessions, Branch Archive & Recall (Web UI loopback + CLI + depth-0 Manager) ---

  interface PeerSessionDto {
    readonly chatId: string;
    readonly roleId: string;
    readonly roleName: string;
    readonly roleAvatar: string | null;
    readonly permissionMode: string | null;
    readonly title: string;
    readonly subtopic: string | null;
    readonly branch: string;
    readonly directory: string | null;
    readonly status: 'active' | 'archived';
    readonly turnCount: number;
    readonly updatedAt: string;
  }

  const authorizeWorktreePeerCaller = async (
    request: import('fastify').FastifyRequest,
    reply: FastifyReply,
    planAllowed: boolean
  ): Promise<{
    readonly caller: AuthenticatedCliCaller;
    readonly callerChat?: ChatSummary;
  }> => {
    reply.header('cache-control', 'no-store');
    reply.header('pragma', 'no-cache');
    const access = getRequestAccessContext(request);
    if (access?.authMode === 'paired_device') {
      assertLoopbackRequest(request);
      if (
        !isAllowedRemoteCliRoute(request.method, request.url) ||
        request.headers['x-sidera-cli-token'] !== undefined ||
        request.headers.authorization !== undefined
      ) {
        throw new CliHttpError(403, 'cli_endpoint_local_only', CLI_ENDPOINT_LOCAL_ONLY_MESSAGE);
      }
      return { caller: { mode: 'local_owner', orchestrationDepth: 0 } };
    }
    if (hasForwardedProxyHeaders(request.headers)) {
      throw new CliHttpError(403, 'cli_endpoint_local_only', CLI_ENDPOINT_LOCAL_ONLY_MESSAGE);
    }
    assertLoopbackRequest(request);

    const cliHeader = request.headers['x-sidera-cli-token'];
    const authHeader = request.headers.authorization;
    let rawToken: string | undefined;
    if (cliHeader !== undefined) {
      rawToken = Array.isArray(cliHeader) ? (cliHeader[0] ?? '') : cliHeader;
    } else if (authHeader !== undefined) {
      const raw = Array.isArray(authHeader) ? (authHeader[0] ?? '') : authHeader;
      const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
      rawToken = match ? match[1]!.trim() : '';
    }

    if (rawToken === undefined) {
      return { caller: { mode: 'local_owner', orchestrationDepth: 0 } };
    }

    const caller = auth.authenticateHeaderToken(rawToken);
    if (caller.mode === 'local_owner') {
      return { caller };
    }

    await auth.assertCallerActiveAndPlanGate(caller, planAllowed);
    const callerChat = await chat.service.read(caller.chatId);
    const effectiveDepth = Math.max(
      caller.orchestrationDepth,
      auth.getChatOrchestrationDepth(caller.chatId),
      callerChat.parentChatId !== undefined ? 1 : 0
    );
    if (effectiveDepth >= 1) {
      throw new CliHttpError(
        403,
        'cli_orchestration_depth_exceeded',
        'Orchestration depth >= 1 cannot inspect or manage branch peer sessions.'
      );
    }
    return { caller, callerChat };
  };

  const resolveScopedPeerRepoRoot = async (
    caller: AuthenticatedCliCaller,
    callerChat: ChatSummary | undefined,
    mgr: WorktreeManager,
    rawProject: unknown
  ): Promise<string> => {
    const projectStr =
      typeof rawProject === 'string' && rawProject.trim() !== '' ? rawProject.trim() : undefined;
    if (caller.mode === 'local_owner') {
      if (projectStr === undefined) {
        throw new CliHttpError(400, 'invalid_request', "'project' must be a non-empty directory path.");
      }
      return mgr.resolveRepoRoot({ caller, repo: projectStr });
    }
    const callerDir = callerChat?.directory ?? caller.workspaceDirectory;
    if (callerDir === undefined || callerDir.trim() === '') {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'Caller agent session has no associated workspace directory.'
      );
    }
    const callerRepoRoot = await mgr.resolveRepoRoot({ caller, repo: callerDir });
    if (projectStr === undefined) {
      return callerRepoRoot;
    }
    const requestedRepoRoot = await mgr.resolveRepoRoot({ caller, repo: projectStr });
    if (requestedRepoRoot !== callerRepoRoot) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        `agent_session may only access branch peers inside its own repository (${callerRepoRoot}).`
      );
    }
    return requestedRepoRoot;
  };

  const requireBranchParam = (raw: unknown): string => {
    if (typeof raw !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'branch' must be a non-empty string.");
    }
    const trimmed = raw.trim();
    if (trimmed === '' || /[\0\r\n]/.test(trimmed)) {
      throw new CliHttpError(400, 'invalid_request', "'branch' must be a clean branch name.");
    }
    return trimmed;
  };

  const resolveBranchPeers = async (input: {
    readonly caller: AuthenticatedCliCaller;
    readonly mgr: WorktreeManager;
    readonly repoRoot: string;
    readonly branch: string;
    readonly subtopic?: string;
    readonly includeTurnCounts?: boolean;
  }): Promise<{
    readonly liveWorktree:
      | Awaited<ReturnType<WorktreeManager['listWorktrees']>>['worktrees'][number]
      | undefined;
    readonly isMainBranch: boolean;
    readonly entries: readonly {
      readonly chat: ChatSummary;
      readonly binding?: PeerBranchBinding;
      readonly dto?: PeerSessionDto;
    }[];
    readonly peers: readonly PeerSessionDto[];
    readonly preferredSlug: string | undefined;
  }> => {
    const listed = await input.mgr.listWorktrees({ caller: input.caller, repo: input.repoRoot });
    const liveWorktree = listed.worktrees.find((w) => w.branch === input.branch && !w.prunable);
    const isMainBranch = listed.worktrees.some((w) => w.isMain && w.branch === input.branch);
    const sortedWorktrees = [...listed.worktrees].sort((a, b) => b.path.length - a.path.length);

    const [allChats, allRoles] = await Promise.all([
      chat.service.list({ includeArchived: true }),
      catalog.service.listRoles({ includeArchived: true })
    ]);
    const caller = input.caller;
    const visibleChats =
      caller.mode === 'local_owner'
        ? allChats
        : allChats.filter(
            (c) => c.chatId === caller.chatId || c.parentChatId === caller.chatId
          );
    const roleById = new Map(allRoles.map((r) => [r.roleId, r]));

    const bindings = dispatchCoordinator?.listPeerBranchBindings({ repoRoot: input.repoRoot }) ?? [];
    const bindingByChatId = new Map(bindings.map((b) => [b.chatId, b]));
    const repoDispatches = dispatchCoordinator?.listDispatchesForRepo(input.repoRoot) ?? [];
    const latestDispatchByWorker = new Map<string, (typeof repoDispatches)[number]>();
    for (const d of repoDispatches) {
      if (!latestDispatchByWorker.has(d.workerChatId)) {
        latestDispatchByWorker.set(d.workerChatId, d);
      }
    }

    const matched: Array<{
      readonly chat: ChatSummary;
      readonly binding?: PeerBranchBinding;
      readonly resolvedBranch: string;
    }> = [];
    for (const c of visibleChats) {
      const binding = bindingByChatId.get(c.chatId);
      const latestDispatch = latestDispatchByWorker.get(c.chatId);
      const canonDir = c.directory !== undefined ? normalizeCompareDir(c.directory) : undefined;
      const liveWt =
        canonDir !== undefined
          ? sortedWorktrees.find((w) => matchesDirPrefix(canonDir, w.path))
          : undefined;

      let belongs = false;
      if (liveWt !== undefined) {
        belongs = liveWt.branch === input.branch;
      } else if (binding !== undefined) {
        belongs = binding.branch === input.branch;
      } else if (latestDispatch !== undefined) {
        belongs = latestDispatch.branch === input.branch;
      } else if (
        canonDir !== undefined &&
        input.mgr.isPathInRepoManagedBucket(input.repoRoot, canonDir)
      ) {
        belongs =
          c.subtopic === input.branch ||
          (input.subtopic !== undefined && input.subtopic !== '' && c.subtopic === input.subtopic);
      }

      if (belongs) {
        matched.push({
          chat: c,
          ...(binding === undefined ? {} : { binding }),
          resolvedBranch: liveWt?.branch ?? binding?.branch ?? input.branch
        });
      }
    }

    matched.sort((a, b) => {
      if (a.chat.status !== b.chat.status) {
        return a.chat.status === 'active' ? -1 : 1;
      }
      const timeCmp = b.chat.updatedAt.localeCompare(a.chat.updatedAt);
      return timeCmp !== 0 ? timeCmp : a.chat.chatId.localeCompare(b.chat.chatId);
    });

    let preferredSlug: string | undefined;
    const slugCandidates: Array<string | null | undefined> = [];
    for (const m of matched) {
      slugCandidates.push(m.binding?.worktreePath, m.chat.directory);
    }
    for (const d of repoDispatches) {
      if (d.branch === input.branch) slugCandidates.push(d.worktreePath);
    }
    for (const candidate of slugCandidates) {
      if (typeof candidate !== 'string' || candidate.trim() === '') continue;
      const slug = input.mgr.resolveManagedSlugInRepoBucket(input.repoRoot, candidate);
      if (slug !== undefined) {
        preferredSlug = slug;
        break;
      }
    }

    if (input.includeTurnCounts === false) {
      return {
        liveWorktree,
        isMainBranch,
        entries: matched.map((m) => ({
          chat: m.chat,
          ...(m.binding === undefined ? {} : { binding: m.binding })
        })),
        peers: [],
        preferredSlug
      };
    }

    const projected = await Promise.all(
      matched.map(async (m) => {
        const role = roleById.get(m.chat.roleId);
        const inputs = await chat.service.inputs(m.chat.chatId, { limit: 1000 }).catch(() => []);
        const turnCount = inputs.filter((i) => i.kind === 'message').length;
        const dto: PeerSessionDto = {
          chatId: m.chat.chatId,
          roleId: m.chat.roleId,
          roleName: role?.name ?? 'Agent',
          roleAvatar: role?.avatar ?? null,
          permissionMode: m.chat.settings.permissionMode ?? role?.permissionMode ?? null,
          title: m.chat.title,
          subtopic: m.chat.subtopic ?? m.binding?.subtopic ?? null,
          branch: m.resolvedBranch,
          directory: m.chat.directory ?? null,
          status: m.chat.status,
          turnCount,
          updatedAt: m.chat.updatedAt
        };
        return {
          chat: m.chat,
          ...(m.binding === undefined ? {} : { binding: m.binding }),
          dto
        };
      })
    );

    return {
      liveWorktree,
      isMainBranch,
      entries: projected,
      peers: projected.map((p) => p.dto),
      preferredSlug
    };
  };

  app.get('/api/cli/worktrees/peer-bindings', async (request, reply) => {
    const { caller, callerChat } = await authorizeWorktreePeerCaller(request, reply, true);
    const q = request.query as { project?: unknown };
    if (q.project !== undefined && typeof q.project !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'project' must be a string.");
    }
    const hasProject = typeof q.project === 'string' && q.project.trim() !== '';
    const scopedRepoRoot =
      caller.mode === 'agent_session' || hasProject
        ? await resolveScopedPeerRepoRoot(caller, callerChat, requireWorktreeManager(), q.project)
        : undefined;

    if (dispatchCoordinator === undefined) {
      return sendCliSuccess(reply, { bindings: {} });
    }

    const allChats = await chat.service.list({ includeArchived: true });
    const visibleChatById = new Map<string, ChatSummary>();
    for (const c of allChats) {
      if (
        caller.mode === 'local_owner' ||
        c.chatId === caller.chatId ||
        c.parentChatId === caller.chatId
      ) {
        visibleChatById.set(c.chatId, c);
      }
    }

    const bindings: Record<
      string,
      {
        readonly repoRoot: string;
        readonly branch: string;
        readonly subtopic: string | null;
        readonly isWorktree: true;
      }
    > = {};

    const dispatches =
      scopedRepoRoot !== undefined
        ? dispatchCoordinator.listDispatchesForRepo(scopedRepoRoot)
        : dispatchCoordinator.listDispatches(
            caller.mode === 'agent_session' ? { visibleToChatId: caller.chatId } : {}
          );
    const seenDispatchWorker = new Set<string>();
    for (const d of dispatches) {
      if (seenDispatchWorker.has(d.workerChatId)) continue;
      seenDispatchWorker.add(d.workerChatId);
      const visibleChat = visibleChatById.get(d.workerChatId);
      if (visibleChat === undefined) continue;
      if (d.repoRoot === null || d.branch === null || d.branch.trim() === '') continue;
      if (scopedRepoRoot !== undefined && d.repoRoot !== scopedRepoRoot) continue;
      const isLinked =
        d.managedWorktree ||
        normalizeCompareDir(d.worktreePath) !== normalizeCompareDir(d.repoRoot);
      if (!isLinked) continue;
      bindings[d.workerChatId] = {
        repoRoot: d.repoRoot,
        branch: d.branch,
        subtopic: visibleChat.subtopic ?? null,
        isWorktree: true
      };
    }

    const storedBindings = dispatchCoordinator.listPeerBranchBindings(
      scopedRepoRoot !== undefined ? { repoRoot: scopedRepoRoot } : {}
    );
    for (const b of storedBindings) {
      const visibleChat = visibleChatById.get(b.chatId);
      if (visibleChat === undefined) continue;
      if (b.branch.trim() === '') continue;
      if (
        b.worktreePath !== null &&
        normalizeCompareDir(b.worktreePath) === normalizeCompareDir(b.repoRoot)
      ) {
        continue;
      }
      bindings[b.chatId] = {
        repoRoot: b.repoRoot,
        branch: b.branch,
        subtopic: b.subtopic ?? visibleChat.subtopic ?? null,
        isWorktree: true
      };
    }

    return sendCliSuccess(reply, { bindings });
  });

  app.get('/api/cli/worktrees/peers', async (request, reply) => {
    const { caller, callerChat } = await authorizeWorktreePeerCaller(request, reply, true);
    const mgr = requireWorktreeManager();
    const q = request.query as { project?: string; branch?: string; subtopic?: string };
    const branch = requireBranchParam(q.branch);
    const subtopic =
      typeof q.subtopic === 'string' && q.subtopic.trim() !== '' ? q.subtopic.trim() : undefined;
    const repoRoot = await resolveScopedPeerRepoRoot(caller, callerChat, mgr, q.project);
    const resolved = await resolveBranchPeers({
      caller,
      mgr,
      repoRoot,
      branch,
      ...(subtopic === undefined ? {} : { subtopic })
    });
    return sendCliSuccess(reply, {
      project: repoRoot,
      branch,
      worktreeExists: resolved.liveWorktree !== undefined,
      worktreePath: resolved.liveWorktree?.path ?? null,
      dirty: resolved.liveWorktree?.dirty ?? false,
      peers: resolved.peers
    });
  });

  app.post('/api/cli/worktrees/archive-branch', async (request, reply) => {
    const { caller, callerChat } = await authorizeWorktreePeerCaller(request, reply, false);
    const mgr = requireWorktreeManager();
    const body = asObject(request.body);
    const branch = requireBranchParam(body.branch);
    if (body.subtopic !== undefined && typeof body.subtopic !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'subtopic' must be a string.");
    }
    const subtopic =
      typeof body.subtopic === 'string' && body.subtopic.trim() !== ''
        ? body.subtopic.trim()
        : undefined;
    if (body.releaseWorktree !== undefined && typeof body.releaseWorktree !== 'boolean') {
      throw new CliHttpError(400, 'invalid_request', "'releaseWorktree' must be a boolean.");
    }
    const releaseWorktree = body.releaseWorktree !== false;

    let explicitChatIds: string[] | undefined;
    if (body.chatIds !== undefined) {
      if (!Array.isArray(body.chatIds)) {
        throw new CliHttpError(400, 'invalid_request', "'chatIds' must be an array of chat UUIDs.");
      }
      explicitChatIds = [...new Set(body.chatIds.map((raw) => requiredUuid(raw, 'chatIds[]')))];
    }

    const repoRoot = await resolveScopedPeerRepoRoot(caller, callerChat, mgr, body.project);
    const resolved = await resolveBranchPeers({
      caller,
      mgr,
      repoRoot,
      branch,
      ...(subtopic === undefined ? {} : { subtopic }),
      includeTurnCounts: false
    });
    if (resolved.isMainBranch || branch === 'main') {
      throw new CliHttpError(
        400,
        'worktree_cannot_archive_main',
        'Cannot bulk-archive the main repository branch.'
      );
    }

    const entryById = new Map(resolved.entries.map((e) => [e.chat.chatId, e]));
    if (explicitChatIds !== undefined) {
      for (const cid of explicitChatIds) {
        if (caller.mode === 'agent_session') {
          await auth.assertChatScope(caller, cid);
        }
        if (!entryById.has(cid)) {
          await chat.service.read(cid).catch(() => {
            throw new CliHttpError(404, 'chat_not_found', `Chat '${cid}' was not found.`);
          });
          throw new CliHttpError(
            409,
            'chat_branch_mismatch',
            `Chat '${cid}' does not belong to branch '${branch}' in '${repoRoot}'.`
          );
        }
      }
    }

    // Persist branch associations for ALL peers on this branch (active & already archived)
    // before archiving or releasing the managed worktree directory.
    for (const entry of resolved.entries) {
      dispatchCoordinator?.recordPeerBranchBinding({
        chatId: entry.chat.chatId,
        repoRoot,
        branch,
        subtopic: subtopic ?? entry.chat.subtopic ?? entry.binding?.subtopic ?? null,
        worktreePath:
          entry.chat.directory ?? resolved.liveWorktree?.path ?? entry.binding?.worktreePath ?? null
      });
    }
    if (
      caller.mode === 'agent_session' &&
      releaseWorktree &&
      resolved.liveWorktree !== undefined &&
      dispatchCoordinator !== undefined
    ) {
      const wtPath = resolved.liveWorktree.path;
      const recordedIds = new Set(resolved.entries.map((e) => e.chat.chatId));
      for (const b of dispatchCoordinator.listPeerBranchBindings({ repoRoot })) {
        recordedIds.add(b.chatId);
      }
      const allChats = await chat.service.list({ includeArchived: true });
      for (const c of allChats) {
        if (c.status !== 'archived' || recordedIds.has(c.chatId) || c.directory === undefined) {
          continue;
        }
        if (matchesDirPrefix(normalizeCompareDir(c.directory), wtPath)) {
          dispatchCoordinator.recordPeerBranchBinding({
            chatId: c.chatId,
            repoRoot,
            branch,
            subtopic: c.subtopic ?? subtopic ?? null,
            worktreePath: c.directory
          });
        }
      }
    }

    const targets =
      explicitChatIds !== undefined
        ? explicitChatIds.map((cid) => entryById.get(cid)!.chat)
        : resolved.entries
            .map((e) => e.chat)
            .filter(
              (c) =>
                c.status === 'active' &&
                (caller.mode !== 'agent_session' || c.chatId !== caller.chatId)
            );

    const archivedChatIds: string[] = [];
    for (const target of targets) {
      const fresh = await chat.service.read(target.chatId);
      if (fresh.status === 'archived') continue;
      try {
        await chat.service.archive(fresh.chatId, { expectedRevision: fresh.revision });
        archivedChatIds.push(fresh.chatId);
      } catch (error) {
        const code = (error as { readonly code?: unknown })?.code;
        if (code === 'chat_busy') {
          continue;
        }
        throw error;
      }
    }

    let worktreeReleased = false;
    let releaseSkipReason: string | undefined;
    let removedWorktreePath: string | null = null;
    if (releaseWorktree) {
      const rel = await mgr.releaseCleanBranchWorktree({
        caller,
        repoRoot,
        branch,
        hasDispatchForWorktree: (parentId, wtPath) =>
          dispatchCoordinator?.hasDispatchForWorktree(parentId, wtPath) ?? false
      });
      if (rel.released) {
        worktreeReleased = true;
        removedWorktreePath = rel.removedPath;
      } else {
        releaseSkipReason = rel.reason;
      }
    }

    for (const cid of archivedChatIds) {
      uiEvents.publish({ type: 'chats.changed', chatId: cid, reason: 'branch_archived' });
    }
    if (archivedChatIds.length === 0 && worktreeReleased) {
      uiEvents.publish({ type: 'chats.changed', reason: 'branch_archived' });
    }

    return sendCliSuccess(reply, {
      archivedChatIds,
      worktreeReleased,
      ...(releaseSkipReason === undefined ? {} : { releaseSkipReason }),
      removedWorktreePath,
      branch
    });
  });

  app.post('/api/cli/worktrees/recall-branch', async (request, reply) => {
    const { caller, callerChat } = await authorizeWorktreePeerCaller(request, reply, false);
    const mgr = requireWorktreeManager();
    const body = asObject(request.body);
    const branch = requireBranchParam(body.branch);
    if (body.subtopic !== undefined && typeof body.subtopic !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'subtopic' must be a string.");
    }
    const subtopic =
      typeof body.subtopic === 'string' && body.subtopic.trim() !== ''
        ? body.subtopic.trim()
        : undefined;
    if (body.prompt !== undefined && typeof body.prompt !== 'string') {
      throw new CliHttpError(400, 'invalid_request', "'prompt' must be a string.");
    }
    const prompt =
      typeof body.prompt === 'string' && body.prompt.trim() !== '' ? body.prompt : undefined;

    let explicitChatIds: string[] | undefined;
    if (body.chatIds !== undefined) {
      if (!Array.isArray(body.chatIds) || body.chatIds.length === 0) {
        throw new CliHttpError(
          400,
          'invalid_request',
          "'chatIds' must be a non-empty array of chat UUIDs when provided."
        );
      }
      explicitChatIds = [...new Set(body.chatIds.map((raw) => requiredUuid(raw, 'chatIds[]')))];
      if (caller.mode === 'agent_session') {
        for (const cid of explicitChatIds) {
          await auth.assertChatScope(caller, cid);
        }
      }
    }

    const rawRole =
      typeof body.roleId === 'string' && body.roleId.trim() !== ''
        ? body.roleId.trim()
        : typeof body.role === 'string' && body.role.trim() !== ''
          ? body.role.trim()
          : undefined;
    const roleFilter =
      rawRole !== undefined
        ? await resolveRoleRef(catalog, rawRole, caller, chat.service)
        : undefined;

    const repoRoot = await resolveScopedPeerRepoRoot(caller, callerChat, mgr, body.project);
    const preResolved = await resolveBranchPeers({
      caller,
      mgr,
      repoRoot,
      branch,
      ...(subtopic === undefined ? {} : { subtopic }),
      includeTurnCounts: false
    });

    const preEntryById = new Map(preResolved.entries.map((e) => [e.chat.chatId, e]));
    let targetIds: string[];
    if (explicitChatIds !== undefined) {
      for (const cid of explicitChatIds) {
        if (!preEntryById.has(cid)) {
          await chat.service.read(cid).catch(() => {
            throw new CliHttpError(404, 'chat_not_found', `Chat '${cid}' was not found.`);
          });
          throw new CliHttpError(
            409,
            'chat_branch_mismatch',
            `Chat '${cid}' does not belong to branch '${branch}' in '${repoRoot}'.`
          );
        }
      }
      targetIds = explicitChatIds;
    } else if (roleFilter !== undefined) {
      const matching = preResolved.entries.filter((e) => e.chat.roleId === roleFilter.roleId);
      if (matching.length === 0) {
        throw new CliHttpError(
          404,
          'peer_not_found',
          `No peer session with role '${roleFilter.name}' was found on branch '${branch}'.`
        );
      }
      targetIds = [matching[0]!.chat.chatId];
    } else {
      targetIds = preResolved.entries.map((e) => e.chat.chatId);
    }

    if (prompt !== undefined && targetIds.length !== 1) {
      throw new CliHttpError(
        400,
        'invalid_request',
        "'prompt' requires recalling exactly one target peer chat (pass 'chatIds' or 'roleId')."
      );
    }

    const ensured = await mgr.ensureBranchWorktree({
      caller,
      repo: repoRoot,
      branch,
      ...(preResolved.preferredSlug === undefined ? {} : { name: preResolved.preferredSlug })
    });

    for (const cid of targetIds) {
      let fresh = await chat.service.read(cid);
      if (fresh.status === 'archived') {
        fresh = await chat.service.unarchive(cid, {});
      }
      let currentCanon: string | undefined;
      if (fresh.directory !== undefined) {
        try {
          currentCanon = realpathSync(path.resolve(fresh.directory));
        } catch {
          currentCanon = undefined;
        }
      }
      if (currentCanon !== ensured.worktree.path) {
        const receipt = await chat.service.setDirectory(cid, {
          operationId: randomUUID(),
          directory: ensured.worktree.path
        });
        fresh = receipt.chat;
      }
      dispatchCoordinator?.recordPeerBranchBinding({
        chatId: cid,
        repoRoot,
        branch,
        ...(fresh.subtopic !== undefined
          ? { subtopic: fresh.subtopic }
          : subtopic !== undefined
            ? { subtopic }
            : {}),
        worktreePath: ensured.worktree.path
      });
    }

    if (prompt !== undefined && targetIds.length === 1) {
      const singleId = targetIds[0]!;
      const latest = await chat.service.read(singleId);
      if (latest.queuePaused) {
        await chat.service.resumeQueue(singleId);
      }
      await chat.service.submit(singleId, {
        inputId: randomUUID(),
        kind: 'message',
        text: prompt
      });
    }

    for (const cid of targetIds) {
      uiEvents.publish({ type: 'chats.changed', chatId: cid, reason: 'branch_recalled' });
    }
    if (targetIds.length === 0 && (ensured.created || ensured.rehydrated)) {
      uiEvents.publish({ type: 'chats.changed', reason: 'branch_recalled' });
    }

    const refreshed = await resolveBranchPeers({
      caller,
      mgr,
      repoRoot,
      branch,
      ...(subtopic === undefined ? {} : { subtopic })
    });
    return sendCliSuccess(reply, {
      branch,
      worktreePath: ensured.worktree.path,
      rehydrated: ensured.rehydrated,
      recalledChatIds: targetIds,
      primaryChatId: targetIds[0] ?? null,
      peers: refreshed.peers
    });
  });

  // --- Supervised Subtask Dispatches (`sidera dispatch`) ---

  app.get('/api/cli/dispatches', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const coordinator = requireDispatchCoordinator();
    const q = request.query as { chatId?: string; status?: string };
    const status = q.status?.trim();
    if (
      status !== undefined &&
      status !== '' &&
      !['running', 'waiting_answer', 'done', 'escalated', 'stopped'].includes(status)
    ) {
      throw new CliHttpError(
        400,
        'invalid_request',
        "'status' must be running | waiting_answer | done | escalated | stopped."
      );
    }

    const list =
      caller.mode === 'agent_session'
        ? await (async () => {
            const requestedChatId = optionalUuid(q.chatId, 'chatId');
            if (requestedChatId !== undefined && requestedChatId !== caller.chatId) {
              await auth.assertChatScope(caller, requestedChatId);
              return coordinator.listDispatches({
                visibleToChatId: requestedChatId,
                ...(status ? { status } : {})
              });
            }
            return coordinator.listDispatches({
              visibleToChatId: caller.chatId,
              ...(status ? { status } : {})
            });
          })()
        : (() => {
            const filterChatId = optionalUuid(q.chatId, 'chatId');
            return coordinator.listDispatches({
              ...(filterChatId === undefined ? {} : { parentChatId: filterChatId }),
              ...(status ? { status } : {})
            });
          })();

    const enriched = await Promise.all(list.map((item) => coordinator.enrichDispatch(item)));
    return sendCliSuccess(reply, enriched);
  });

  const handleStartDispatch = async (
    request: import('fastify').FastifyRequest,
    reply: FastifyReply
  ) => {
    const { caller, permissionMode } = await authorize(request, false);
    const mgr = requireWorktreeManager();
    const coordinator = requireDispatchCoordinator();
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, 'dispatch.start', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const callerDepth =
      caller.mode === 'agent_session'
        ? Math.max(caller.orchestrationDepth, auth.getChatOrchestrationDepth(caller.chatId))
        : 0;
    if (caller.mode === 'agent_session' && callerDepth >= 1) {
      throw new CliHttpError(
        403,
        'cli_orchestration_depth_exceeded',
        'Orchestration depth >= 1 cannot start nested dispatches.'
      );
    }

    let parentChatId: string;
    if (caller.mode === 'agent_session') {
      if (body.parentChatId !== undefined) {
        const rawParent = typeof body.parentChatId === 'string' ? body.parentChatId.trim() : '';
        const resolved =
          rawParent === 'current' || rawParent === 'self'
            ? caller.chatId
            : requiredUuid(rawParent, 'parentChatId');
        if (resolved !== caller.chatId) {
          throw new CliHttpError(
            403,
            'cli_caller_scope_denied',
            'agent_session may only start dispatches under its own caller.chatId.'
          );
        }
      }
      parentChatId = caller.chatId;
    } else {
      parentChatId = requiredUuid(body.parentChatId, 'parentChatId');
    }

    let parentChat: ChatSummary;
    try {
      parentChat = await chat.service.read(parentChatId);
    } catch {
      throw new CliHttpError(404, 'chat_not_found', `Parent chat '${parentChatId}' was not found.`);
    }
    if (parentChat.status === 'archived') {
      throw new CliHttpError(409, 'chat_archived', 'Cannot dispatch from an archived parent chat.');
    }
    if (parentChat.parentChatId !== undefined || auth.getChatOrchestrationDepth(parentChatId) >= 1) {
      throw new CliHttpError(
        403,
        'cli_orchestration_depth_exceeded',
        'Parent chat is already at orchestrationDepth >= 1 and cannot dispatch workers.'
      );
    }

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (title === '') {
      throw new CliHttpError(400, 'invalid_request', "'title' is required for dispatch start.");
    }
    const spec = typeof body.spec === 'string' ? body.spec : '';
    if (spec.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'spec' must be non-empty for dispatch start.");
    }
    if (body.permissionMode !== undefined && !isExecutionPermissionMode(body.permissionMode)) {
      throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
    }
    const model = parseModelSelection(body.model);
    if (model === null) {
      throw new CliHttpError(400, 'invalid_request', "'model' cannot be null on dispatch start.");
    }
    const thinking =
      typeof body.thinking === 'string' && body.thinking.trim() !== ''
        ? { variant: body.thinking.trim() }
        : undefined;

    const rawRole = typeof body.role === 'string' && body.role.trim() !== '' ? body.role.trim() : undefined;
    const role =
      rawRole !== undefined
        ? await resolveRoleRef(catalog, rawRole, caller, chat.service)
        : await resolveRoleRef(catalog, parentChat.roleId, caller, chat.service);

    if (role.archived) {
      throw new CliHttpError(
        409,
        'role_runtime_not_ready',
        `Target role '${role.name}' (${role.roleId}) is archived and cannot be dispatched.`
      );
    }
    const precheckOverrides = {
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(body.permissionMode === undefined
        ? {}
        : { permissionMode: body.permissionMode as ExecutionPermissionMode })
    };
    let resolvedRole: Awaited<ReturnType<CatalogModule['service']['resolveExecution']>>;
    try {
      resolvedRole = await catalog.service.resolveExecution({
        roleRef: { roleId: role.roleId, revision: role.revision },
        requireCurrentRoleRevision: true,
        ...(Object.keys(precheckOverrides).length === 0 ? {} : { overrides: precheckOverrides })
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliHttpError(
        409,
        'role_runtime_not_ready',
        `Target role '${role.name}' failed readiness resolution: ${message}`
      );
    }
    if (resolvedRole.runtimeId === undefined || !resolvedRole.runnable) {
      const reason =
        resolvedRole.missing.length > 0
          ? resolvedRole.missing.join(', ')
          : 'runtime-not-registered';
      throw new CliHttpError(
        409,
        'role_runtime_not_ready',
        `Target role '${role.name}' is not ready for dispatch (missing: ${reason}). Configure a registered runtime and model before dispatching.`
      );
    }

    const worktreeArg =
      typeof body.worktree === 'string' && body.worktree.trim() !== ''
        ? body.worktree.trim()
        : 'new';
    if (body.fresh !== undefined && typeof body.fresh !== 'boolean') {
      throw new CliHttpError(400, 'invalid_request', "'fresh' must be a boolean.");
    }
    const fresh = body.fresh === true;
    const allowPaths = parseAllowPathsInput(body.allowPaths, 'allowPaths') ?? [];
    let autoReview: AutoReviewPolicy = 'none';
    if (body.autoReview !== undefined) {
      const rawPolicy = typeof body.autoReview === 'string' ? body.autoReview.trim() : body.autoReview;
      if (!isAutoReviewPolicy(rawPolicy)) {
        throw new CliHttpError(
          400,
          'invalid_request',
          "'autoReview' must be one of: none, code, code+qa."
        );
      }
      autoReview = rawPolicy;
    }
    const targetPermissionMode =
      (body.permissionMode as ExecutionPermissionMode | undefined) ??
      resolvedRole.settings.permissionMode;
    let cachedParentIsManager: boolean | undefined;
    const isParentManagerCoordinator = async (): Promise<boolean> => {
      if (caller.mode !== 'agent_session') return false;
      if (cachedParentIsManager !== undefined) return cachedParentIsManager;
      const parentRole = await catalog.service
        .getRole({ roleId: parentChat.roleId })
        .catch(() => undefined);
      cachedParentIsManager =
        parentRole !== undefined && !parentRole.archived && parentRole.studioAuthority === true;
      return cachedParentIsManager;
    };

    let taskId: string | undefined;
    if (body.taskId !== undefined) {
      if (typeof body.taskId !== 'string' || body.taskId.trim() === '') {
        throw new CliHttpError(400, 'invalid_request', "'taskId' must be a non-empty string.");
      }
      taskId = body.taskId.trim();
      if (taskSpaceCoordinator === undefined) {
        throw new CliHttpError(
          503,
          'task_space_unavailable',
          'TaskSpaceCoordinator is not available.'
        );
      }
    }

    let demandId: string | undefined;
    if (body.demandId !== undefined) {
      if (typeof body.demandId !== 'string' || body.demandId.trim() === '') {
        throw new CliHttpError(400, 'invalid_request', "'demandId' must be a non-empty string.");
      }
      demandId = body.demandId.trim();
      if (taskSpaceCoordinator === undefined) {
        throw new CliHttpError(
          503,
          'task_space_unavailable',
          'TaskSpaceCoordinator is not available.'
        );
      }
    }

    let taskSpaceCaller: TaskSpaceCaller | undefined;
    let preparedTask:
      | Awaited<ReturnType<TaskSpaceCoordinator['prepareTaskForDispatch']>>
      | undefined;
    let validatedDemand:
      | ReturnType<TaskSpaceCoordinator['requireDemandInScopeForCaller']>
      | undefined;

    if ((taskId !== undefined || demandId !== undefined) && taskSpaceCoordinator !== undefined) {
      if (caller.mode === 'agent_session') {
        let actorLabel = caller.roleId ?? caller.chatId;
        try {
          const parentRole = await catalog.service.getRole({ roleId: parentChat.roleId });
          actorLabel = parentRole.name;
        } catch {
          // Keep roleId/chatId fallback label.
        }
        const callerProjectKey =
          parentChat.directory !== undefined
            ? await taskSpaceCoordinator.resolveProjectKeyForDirectory(parentChat.directory)
            : null;
        taskSpaceCaller = {
          mode: 'agent_session',
          chatId: caller.chatId,
          roleId: parentChat.roleId,
          actorLabel,
          ...(permissionMode === undefined ? {} : { permissionMode }),
          projectKey: callerProjectKey,
          workspaceDirectory: parentChat.directory ?? null
        };
      } else {
        taskSpaceCaller = { mode: 'local_owner', actorLabel: 'human' };
      }

      if (demandId !== undefined) {
        validatedDemand = taskSpaceCoordinator.requireDemandInScopeForCaller(
          demandId,
          taskSpaceCaller
        );
      }
    }

    const preCheckDir =
      worktreeArg !== 'new'
        ? worktreeArg
        : typeof body.repo === 'string' && body.repo.trim() !== ''
          ? body.repo.trim()
          : parentChat.directory ??
            (typeof body.cwd === 'string' && body.cwd.trim() !== '' ? body.cwd.trim() : undefined);

    if (taskId !== undefined && taskSpaceCoordinator !== undefined && taskSpaceCaller !== undefined) {
      preparedTask = await taskSpaceCoordinator.prepareTaskForDispatch({
        taskId,
        ...(demandId === undefined ? {} : { demandId }),
        caller: taskSpaceCaller,
        ...(preCheckDir === undefined ? {} : { candidateWorkspaceDir: preCheckDir })
      });
      if (validatedDemand !== undefined && preparedTask.task.projectKey !== validatedDemand.projectKey) {
        throw new CliHttpError(
          403,
          'task_project_forbidden',
          'Dispatch demand and task must belong to the same project.'
        );
      }
    }

    const effectiveDemandId = demandId ?? preparedTask?.task.demandId ?? undefined;
    let preCheckedPoolProjectKey: string | null = null;
    if (taskSpaceCoordinator !== undefined) {
      preCheckedPoolProjectKey =
        preparedTask?.task.projectKey ??
        validatedDemand?.projectKey ??
        (preCheckDir !== undefined
          ? await taskSpaceCoordinator.resolveProjectKeyForDirectory(preCheckDir)
          : null);
      if (preCheckedPoolProjectKey !== null) {
        taskSpaceCoordinator.assertRoleAllowedForDispatch({
          projectKey: preCheckedPoolProjectKey,
          roleId: role.roleId,
          demandId: effectiveDemandId ?? null
        });
      }
    }

    let worktreePath: string;
    let repoRoot: string | undefined;
    let branch: string | null = null;
    let managedWorktree = false;
    let createdNewWorktree = false;
    let sharedBranchWorktree = false;
    let rehydratedWorktree = false;

    if (worktreeArg === 'new') {
      const explicitName =
        typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim() : '';
      const rawBranch =
        typeof body.branch === 'string' && body.branch.trim() !== '' ? body.branch.trim() : '';
      const repoSource =
        typeof body.repo === 'string' && body.repo.trim() !== ''
          ? body.repo
          : (parentChat.directory ?? preparedTask?.task.projectKey);

      if (rawBranch !== '') {
        let preferredSlug: string | undefined;
        const needProbe =
          explicitName === '' ||
          ((rawBranch === 'main' || rawBranch === 'master') &&
            caller.mode === 'agent_session' &&
            targetPermissionMode !== 'plan');
        const probeRepoRoot = needProbe
          ? await mgr
              .resolveRepoRoot({
                caller,
                ...(repoSource !== undefined ? { repo: repoSource } : {}),
                ...(typeof body.cwd === 'string' ? { fallbackCwd: body.cwd } : {})
              })
              .catch(() => undefined)
          : undefined;
        if (
          (rawBranch === 'main' || rawBranch === 'master') &&
          caller.mode === 'agent_session' &&
          targetPermissionMode !== 'plan' &&
          probeRepoRoot !== undefined &&
          (await isParentManagerCoordinator())
        ) {
          const mainInfo = await inspectPrimaryMainBranchWorktree(probeRepoRoot);
          if (mainInfo.isMain && mainInfo.branch === rawBranch) {
            throw new CliHttpError(
              409,
              'coordinator_main_branch_write_protected',
              'Main worktree is write-protected in Manager Coordinator mode; pass `--worktree new --branch feat/<subtopic>` for coding tasks, or `--permission plan` for read-only inspection.'
            );
          }
        }
        if (explicitName === '' && probeRepoRoot !== undefined) {
          const bindings = coordinator.listPeerBranchBindings({
            repoRoot: probeRepoRoot,
            branch: rawBranch
          });
          for (const b of bindings) {
            if (b.worktreePath) {
              preferredSlug = mgr.resolveManagedSlugInRepoBucket(probeRepoRoot, b.worktreePath);
              if (preferredSlug !== undefined) break;
            }
          }
        }
        const slug = explicitName || preferredSlug || deriveWorktreeSlugFromBranch(rawBranch);
        const ensured = await mgr.ensureBranchWorktree({
          caller,
          name: slug,
          branch: rawBranch,
          ...(typeof body.base === 'string' ? { base: body.base } : {}),
          ...(repoSource !== undefined ? { repo: repoSource } : {}),
          ...(typeof body.cwd === 'string' ? { fallbackCwd: body.cwd } : {})
        });
        worktreePath = ensured.worktree.path;
        repoRoot = ensured.worktree.repoRoot;
        branch = ensured.worktree.branch;
        managedWorktree = ensured.worktree.isManaged;
        createdNewWorktree = ensured.created || ensured.rehydrated;
        sharedBranchWorktree = true;
        rehydratedWorktree = ensured.rehydrated;
      } else {
        const slug = explicitName || deriveDispatchSlugFromTitle(title);
        const createdWt = await mgr.createWorktree({
          caller,
          name: slug,
          ...(typeof body.base === 'string' ? { base: body.base } : {}),
          ...(repoSource !== undefined ? { repo: repoSource } : {}),
          ...(typeof body.cwd === 'string' ? { fallbackCwd: body.cwd } : {}),
          defaultBranchPrefix: 'dispatch'
        });
        worktreePath = createdWt.path;
        repoRoot = createdWt.repoRoot;
        branch = createdWt.branch;
        managedWorktree = true;
        createdNewWorktree = true;
      }
    } else {
      const inspected = await mgr.inspectExistingWorkspaceForDispatch(worktreeArg);
      worktreePath = inspected.worktreePath;
      repoRoot = inspected.repoRoot;
      branch = inspected.branch;
      managedWorktree = inspected.isManaged;
      assertChatWorktreeNotRemoving(worktreePath);
    }

    const rollbackDispatchWorktree = async (): Promise<void> => {
      if (!createdNewWorktree || repoRoot === undefined) return;
      if (sharedBranchWorktree && branch !== null) {
        const canonicalWt = normalizeCompareDir(worktreePath);
        const activeChats = await chat.service.list({ includeArchived: false }).catch(() => null);
        if (
          activeChats === null ||
          activeChats.some(
            (c) => c.directory !== undefined && normalizeCompareDir(c.directory) === canonicalWt
          )
        ) {
          return;
        }
        await mgr
          .releaseCleanBranchWorktree({
            caller: { mode: 'local_owner', orchestrationDepth: 0 },
            repoRoot,
            branch
          })
          .catch(() => undefined);
        return;
      }
      await mgr.rollbackCreatedWorktree(repoRoot, worktreePath);
    };

    if (
      caller.mode === 'agent_session' &&
      targetPermissionMode !== 'plan' &&
      (await isParentManagerCoordinator())
    ) {
      const wtInfo = await inspectPrimaryMainBranchWorktree(worktreePath);
      if (wtInfo.isMain && (wtInfo.branch === 'main' || wtInfo.branch === 'master')) {
        await rollbackDispatchWorktree();
        throw new CliHttpError(
          409,
          'coordinator_main_branch_write_protected',
          'Main worktree is write-protected in Manager Coordinator mode; pass `--worktree new --branch feat/<subtopic>` for coding tasks, or `--permission plan` for read-only inspection.'
        );
      }
    }

    if (preparedTask !== undefined && taskSpaceCoordinator !== undefined && taskSpaceCaller !== undefined) {
      try {
        await taskSpaceCoordinator.assertWorkspaceMatchesTask(
          preparedTask.task.taskId,
          worktreePath,
          taskSpaceCaller
        );
      } catch (error) {
        await rollbackDispatchWorktree();
        throw error;
      }
    }
    if (taskSpaceCoordinator !== undefined) {
      try {
        const postProjectKey = await taskSpaceCoordinator.resolveProjectKeyForDirectory(worktreePath);
        if (validatedDemand !== undefined && postProjectKey !== validatedDemand.projectKey) {
          throw new CliHttpError(
            403,
            'task_project_forbidden',
            'Dispatch worktree directory must belong to the same project repository as the demand.'
          );
        }
        if (postProjectKey !== null && postProjectKey !== preCheckedPoolProjectKey) {
          taskSpaceCoordinator.assertRoleAllowedForDispatch({
            projectKey: postProjectKey,
            roleId: role.roleId,
            demandId: effectiveDemandId ?? null
          });
        }
      } catch (error) {
        await rollbackDispatchWorktree();
        throw error;
      }
    }

    let workerChat: ChatSummary | undefined;
    let reusedExistingChat = false;
    const dispatchTopic =
      typeof body.topic === 'string' && body.topic.trim() !== '' ? body.topic.trim() : undefined;
    const dispatchSubtopic =
      typeof body.subtopic === 'string' && body.subtopic.trim() !== ''
        ? body.subtopic.trim()
        : preparedTask !== undefined
          ? (preparedTask.task.subtopic ??
            Array.from(preparedTask.task.title).slice(0, 48).join(''))
          : undefined;
    try {
      // Idempotently reuse an idle/archived peer child chat matching (parentChatId, roleId, branch/worktree)
      // unless `--fresh` is requested or the target effective permissionMode is read-only `plan`.
      const shouldTryReuse =
        !fresh && targetPermissionMode !== 'plan' && (branch !== null || worktreeArg !== 'new');

      if (shouldTryReuse) {
        const allChats = await chat.service.list({ includeArchived: true });
        const canonicalTargetWt = normalizeCompareDir(worktreePath);
        const branchBindings =
          repoRoot !== undefined && branch !== null
            ? new Map(
                coordinator.listPeerBranchBindings({ repoRoot, branch }).map((b) => [b.chatId, b])
              )
            : new Map<string, PeerBranchBinding>();
        const latestBranchDispatchWorkers = new Set<string>();
        if (repoRoot !== undefined && branch !== null) {
          const seenWorker = new Set<string>();
          for (const d of coordinator.listDispatchesForRepo(repoRoot)) {
            if (seenWorker.has(d.workerChatId)) continue;
            seenWorker.add(d.workerChatId);
            if (d.branch === branch) latestBranchDispatchWorkers.add(d.workerChatId);
          }
        }
        const liveWorktreesForRepo =
          repoRoot !== undefined
            ? [...(await mgr.listWorktrees({ caller, repo: repoRoot })).worktrees].sort(
                (a, b) => b.path.length - a.path.length
              )
            : [];

        const candidates = allChats
          .filter((c) => {
            if (c.parentChatId !== parentChatId) return false;
            if (c.roleId !== role.roleId) return false;
            if (c.settings.permissionMode === 'plan') return false;
            const cDir = c.directory !== undefined ? normalizeCompareDir(c.directory) : undefined;
            if (cDir === canonicalTargetWt) return true;
            if (repoRoot !== undefined && branch !== null) {
              const liveWt =
                cDir !== undefined
                  ? liveWorktreesForRepo.find((w) => matchesDirPrefix(cDir, w.path))
                  : undefined;
              if (liveWt !== undefined) {
                return liveWt.branch === branch;
              }
              return branchBindings.has(c.chatId) || latestBranchDispatchWorkers.has(c.chatId);
            }
            return false;
          })
          .sort((a, b) => {
            if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
            const timeCmp = b.updatedAt.localeCompare(a.updatedAt);
            return timeCmp !== 0 ? timeCmp : a.chatId.localeCompare(b.chatId);
          });

        for (const candidate of candidates) {
          if (coordinator.getInflightDispatchForWorker(candidate.chatId) !== undefined) continue;
          if (!(await mgr.isChatSettled(candidate))) continue;
          let resumed = candidate;
          if (resumed.status === 'archived') {
            resumed = await chat.service.unarchive(resumed.chatId, {});
          }
          let currentCanon: string | undefined;
          if (resumed.directory !== undefined) {
            try {
              currentCanon = realpathSync(path.resolve(resumed.directory));
            } catch {
              currentCanon = undefined;
            }
          }
          if (currentCanon !== canonicalTargetWt) {
            const receipt = await chat.service.setDirectory(resumed.chatId, {
              operationId: randomUUID(),
              directory: worktreePath
            });
            resumed = receipt.chat;
          }
          if (resumed.queuePaused) {
            await chat.service.resumeQueue(resumed.chatId);
            resumed = await chat.service.read(resumed.chatId);
          }
          if (
            (resumed.topic === undefined && dispatchTopic !== undefined) ||
            (resumed.subtopic === undefined && dispatchSubtopic !== undefined)
          ) {
            resumed = await chat.service.updateMetadata(resumed.chatId, {
              expectedRevision: resumed.revision,
              ...(resumed.topic === undefined && dispatchTopic !== undefined
                ? { topic: dispatchTopic }
                : {}),
              ...(resumed.subtopic === undefined && dispatchSubtopic !== undefined
                ? { subtopic: dispatchSubtopic }
                : {})
            });
          }
          workerChat = resumed;
          reusedExistingChat = true;
          break;
        }
      }

      if (workerChat === undefined) {
        workerChat = await chat.service.create({
          roleId: role.roleId,
          title,
          ...(dispatchTopic === undefined ? {} : { topic: dispatchTopic }),
          ...(dispatchSubtopic === undefined ? {} : { subtopic: dispatchSubtopic }),
          directory: worktreePath,
          parentChatId,
          ...(body.permissionMode === undefined
            ? {}
            : { permissionMode: body.permissionMode as ExecutionPermissionMode })
        });
      }

      if (
        model !== undefined ||
        thinking !== undefined ||
        (reusedExistingChat &&
          body.permissionMode !== undefined &&
          workerChat.settings.permissionMode !== body.permissionMode)
      ) {
        workerChat = await chat.service.updateSettings(workerChat.chatId, {
          expectedRevision: workerChat.revision,
          ...(model === undefined ? {} : { model }),
          ...(thinking === undefined ? {} : { thinking }),
          ...(reusedExistingChat && body.permissionMode !== undefined
            ? { permissionMode: body.permissionMode as ExecutionPermissionMode }
            : {})
        });
      }

      let planRevision: number | null = preparedTask?.space.revision ?? null;
      if (planRevision === null && taskSpaceCoordinator !== undefined) {
        const board = await taskSpaceCoordinator
          .getProjectBoard(worktreePath, { mode: 'local_owner', actorLabel: 'system' })
          .catch(() => undefined);
        if (board !== undefined && board.space.revision > 0) {
          planRevision = board.space.revision;
        }
      }

      const demandConventionsBlock =
        preparedTask === undefined &&
        effectiveDemandId !== undefined &&
        taskSpaceCoordinator !== undefined
          ? await taskSpaceCoordinator
              .renderProjectConventionsBlock(worktreePath, { demandId: effectiveDemandId })
              .catch(() => null)
          : undefined;

      const dispatch = await coordinator.startDispatch({
        parentChatId,
        workerChatId: workerChat.chatId,
        title,
        ...(dispatchTopic === undefined ? {} : { topic: dispatchTopic }),
        ...(dispatchSubtopic === undefined ? {} : { subtopic: dispatchSubtopic }),
        spec,
        ...(repoRoot === undefined ? {} : { repoRoot }),
        worktreePath,
        branch,
        managedWorktree,
        mandate: {
          allowPaths,
          autoReview,
          planRevision
        },
        ...(preparedTask === undefined
          ? demandConventionsBlock !== undefined && demandConventionsBlock !== null
            ? { projectConventionsMarkdown: demandConventionsBlock }
            : {}
          : {
              task: {
                taskId: preparedTask.task.taskId,
                title: preparedTask.task.title,
                goalSummary: preparedTask.task.goalSummary
              },
              projectConventionsMarkdown: preparedTask.conventionsBlock
            }),
        ...(operationId === undefined ? {} : { operationId })
      });

      if (effectiveDemandId !== undefined && branch !== null && taskSpaceCoordinator !== undefined) {
        taskSpaceCoordinator.attachBranchToDemand(effectiveDemandId, branch);
      }

      if (
        preparedTask !== undefined &&
        taskSpaceCoordinator !== undefined &&
        taskSpaceCaller !== undefined
      ) {
        await taskSpaceCoordinator.bindDispatchToTask({
          taskId: preparedTask.task.taskId,
          dispatchId: dispatch.dispatchId,
          workerRoleId: role.roleId,
          workerChatId: workerChat.chatId,
          fromChatId: parentChatId,
          worktreePath,
          branch,
          subtopic: dispatchSubtopic ?? null,
          title,
          caller: taskSpaceCaller
        });
      }

      const responseData = {
        ...dispatch,
        roleId: role.roleId,
        reusedPeer: reusedExistingChat,
        rehydratedWorktree,
        ...(effectiveDemandId === undefined ? {} : { demandId: effectiveDemandId }),
        ...(preparedTask === undefined ? {} : { taskId: preparedTask.task.taskId }),
        ...(workerChat.topic === undefined ? {} : { topic: workerChat.topic }),
        ...(workerChat.subtopic === undefined ? {} : { subtopic: workerChat.subtopic })
      };
      const responseBody = { ok: true as const, data: responseData };
      auth.saveIdempotency(caller, 'dispatch.start', operationId, body, 201, responseBody);
      reply.code(201);
      return responseBody;
    } catch (error) {
      if (!reusedExistingChat && workerChat !== undefined) {
        await rollbackCreatedChat(workerChat.chatId);
      }
      await rollbackDispatchWorktree();
      throw error;
    }
  };

  app.post('/api/cli/dispatches', handleStartDispatch);
  app.post('/api/cli/dispatches/start', handleStartDispatch);

  app.post('/api/cli/dispatches/done', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const coordinator = requireDispatchCoordinator();
    const body = asObject(request.body);
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (summary === '') {
      throw new CliHttpError(400, 'invalid_request', "'summary' must be a non-empty string.");
    }
    const callerDispatchId =
      caller.mode === 'agent_session'
        ? (caller.dispatchId ?? auth.getChatDispatchId(caller.chatId))
        : undefined;
    const dispatch = await coordinator.markDone({
      callerMode: caller.mode,
      ...(caller.mode === 'agent_session' ? { callerChatId: caller.chatId } : {}),
      ...(callerDispatchId === undefined ? {} : { callerDispatchId }),
      ...(typeof body.dispatchId === 'string' ? { dispatchId: body.dispatchId } : {}),
      summary,
      ...(typeof body.reportFile === 'string' ? { reportFile: body.reportFile } : {})
    });
    return sendCliSuccess(reply, dispatch);
  });

  app.post('/api/cli/dispatches/ask', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const coordinator = requireDispatchCoordinator();
    const body = asObject(request.body);
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (question === '') {
      throw new CliHttpError(400, 'invalid_request', "'question' must be a non-empty string.");
    }
    let reason: DispatchAskReason | undefined;
    if (body.reason !== undefined) {
      const rawReason = typeof body.reason === 'string' ? body.reason.trim() : body.reason;
      if (!isDispatchAskReason(rawReason)) {
        throw new CliHttpError(
          400,
          'invalid_request',
          "'reason' must be one of: blocker, scope_exceeded, design_conflict."
        );
      }
      reason = rawReason;
    }
    const callerDispatchId =
      caller.mode === 'agent_session'
        ? (caller.dispatchId ?? auth.getChatDispatchId(caller.chatId))
        : undefined;
    const result = await coordinator.markAsk({
      callerMode: caller.mode,
      ...(caller.mode === 'agent_session' ? { callerChatId: caller.chatId } : {}),
      ...(callerDispatchId === undefined ? {} : { callerDispatchId }),
      ...(typeof body.dispatchId === 'string' ? { dispatchId: body.dispatchId } : {}),
      question,
      ...(reason === undefined ? {} : { reason })
    });
    return sendCliSuccess(reply, {
      ...result.dispatch,
      questionId: result.questionId,
      question,
      reason: result.dispatch.pendingQuestionReason ?? 'blocker'
    });
  });

  app.post('/api/cli/dispatches/reply', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const coordinator = requireDispatchCoordinator();
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, 'dispatch.reply', operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const questionId =
      typeof body.id === 'string' && body.id.trim() !== ''
        ? body.id.trim()
        : typeof body.questionId === 'string'
          ? body.questionId.trim()
          : '';
    if (questionId === '') {
      throw new CliHttpError(400, 'invalid_request', "'id' (questionId) is required.");
    }
    const answerText = typeof body.body === 'string' ? body.body : '';
    if (answerText.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'body' must be a non-empty string.");
    }
    const addAllowPaths = parseAllowPathsInput(body.addAllowPaths, 'addAllowPaths');

    const result = await coordinator.replyToQuestion({
      callerMode: caller.mode,
      ...(caller.mode === 'agent_session' ? { callerChatId: caller.chatId } : {}),
      questionId,
      body: answerText,
      ...(addAllowPaths === undefined ? {} : { addAllowPaths }),
      ...(operationId === undefined ? {} : { operationId })
    });
    const responseBody = { ok: true as const, data: result };
    auth.saveIdempotency(caller, 'dispatch.reply', operationId, body, 200, responseBody);
    return responseBody;
  });

  app.get('/api/cli/dispatches/:dispatchId', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const coordinator = requireDispatchCoordinator();
    const dispatchId = decodeURIComponent(
      String((request.params as { dispatchId: string }).dispatchId)
    ).trim();
    const dispatch = coordinator.getDispatch(dispatchId);
    if (dispatch === undefined) {
      throw new CliHttpError(404, 'dispatch_not_found', `Dispatch '${dispatchId}' was not found.`);
    }
    if (
      caller.mode === 'agent_session' &&
      dispatch.parentChatId !== caller.chatId &&
      dispatch.workerChatId !== caller.chatId
    ) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'Caller cannot inspect dispatches outside its own coordinator or worker session.'
      );
    }

    const [workerChat, enriched] = await Promise.all([
      chat.service.read(dispatch.workerChatId).catch(() => null),
      coordinator.enrichDispatch(dispatch)
    ]);
    return sendCliSuccess(reply, { ...enriched, workerChat });
  });

  app.get('/api/cli/dispatches/:dispatchId/read', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const coordinator = requireDispatchCoordinator();
    const dispatchId = decodeURIComponent(
      String((request.params as { dispatchId: string }).dispatchId)
    ).trim();
    const dispatch = coordinator.getDispatch(dispatchId);
    if (dispatch === undefined) {
      throw new CliHttpError(404, 'dispatch_not_found', `Dispatch '${dispatchId}' was not found.`);
    }
    if (
      caller.mode === 'agent_session' &&
      dispatch.parentChatId !== caller.chatId &&
      dispatch.workerChatId !== caller.chatId
    ) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'Caller cannot read dispatches outside its own coordinator or worker session.'
      );
    }

    const rawTurns = (request.query as { turns?: string }).turns;
    const maxTurns = rawTurns === undefined ? 10 : Number(rawTurns);
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) {
      throw new CliHttpError(400, 'invalid_request', "'turns' must be an integer between 1 and 200.");
    }
    const [summary, inputs, records] = await Promise.all([
      chat.service.read(dispatch.workerChatId),
      chat.service.inputs(dispatch.workerChatId, { limit: Math.max(100, maxTurns * 4) }),
      readAllChatRecords(chat.service, dispatch.workerChatId)
    ]);
    const turns = projectChatTurns(inputs, records).slice(-maxTurns);
    return sendCliSuccess(reply, {
      dispatch,
      chat: summary,
      todoSummary: summary.todoSummary ?? null,
      turns
    });
  });

  app.post('/api/cli/dispatches/:dispatchId/send', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const coordinator = requireDispatchCoordinator();
    const dispatchId = decodeURIComponent(
      String((request.params as { dispatchId: string }).dispatchId)
    ).trim();
    const body = asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, `dispatch.send:${dispatchId}`, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const messageBody = typeof body.body === 'string' ? body.body : '';
    if (messageBody.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'body' must be a non-empty string.");
    }

    const result = await coordinator.sendToWorker({
      callerMode: caller.mode,
      ...(caller.mode === 'agent_session' ? { callerChatId: caller.chatId } : {}),
      dispatchId,
      body: messageBody,
      interrupt: body.interrupt === true,
      ...(operationId === undefined ? {} : { operationId })
    });
    const responseBody = { ok: true as const, data: result };
    auth.saveIdempotency(caller, `dispatch.send:${dispatchId}`, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.post('/api/cli/dispatches/:dispatchId/stop', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const coordinator = requireDispatchCoordinator();
    const dispatchId = decodeURIComponent(
      String((request.params as { dispatchId: string }).dispatchId)
    ).trim();
    const body = request.body === undefined ? {} : asObject(request.body);
    const operationId = optionalUuid(body.operationId, 'operationId');
    const cached = auth.lookupIdempotency(caller, `dispatch.stop:${dispatchId}`, operationId, body);
    if (cached !== undefined) {
      reply.code(cached.statusCode);
      return cached.body;
    }

    const result = await coordinator.stopDispatch({
      callerMode: caller.mode,
      ...(caller.mode === 'agent_session' ? { callerChatId: caller.chatId } : {}),
      dispatchId,
      ...(operationId === undefined ? {} : { operationId })
    });
    const responseBody = { ok: true as const, data: result };
    auth.saveIdempotency(caller, `dispatch.stop:${dispatchId}`, operationId, body, 200, responseBody);
    return responseBody;
  });

  app.get('/api/cli/orchestration/inbox', async (request, reply) => {
    const { caller } = await authorizeWorktreePeerCaller(request, reply, true);
    const coordinator = requireDispatchCoordinator();
    const chatId = requiredUuid((request.query as { chatId?: unknown }).chatId, 'chatId');
    if (caller.mode === 'agent_session' && chatId !== caller.chatId) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'agent_session may only inspect its own orchestration inbox.'
      );
    }
    return sendCliSuccess(reply, coordinator.getInboxStatus(chatId));
  });

  app.post('/api/cli/orchestration/presence', async (request, reply) => {
    const { caller } = await authorizeWorktreePeerCaller(request, reply, false);
    const coordinator = requireDispatchCoordinator();
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    if (caller.mode === 'agent_session' && chatId !== caller.chatId) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'agent_session may only report presence for its own chat.'
      );
    }
    if (typeof body.active !== 'boolean') {
      throw new CliHttpError(400, 'invalid_request', "'active' must be a boolean.");
    }
    let reason: 'typing' | 'message_sent' | 'idle' | undefined;
    if (body.reason !== undefined) {
      if (body.reason !== 'typing' && body.reason !== 'message_sent' && body.reason !== 'idle') {
        throw new CliHttpError(
          400,
          'invalid_request',
          "'reason' must be one of: typing, message_sent, idle."
        );
      }
      reason = body.reason;
    }
    const status = coordinator.reportHumanPresence(chatId, {
      active: body.active,
      ...(reason === undefined ? {} : { reason })
    });
    return sendCliSuccess(reply, status);
  });

  app.post('/api/cli/orchestration/inbox/flush', async (request, reply) => {
    const { caller } = await authorizeWorktreePeerCaller(request, reply, false);
    const coordinator = requireDispatchCoordinator();
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    if (caller.mode === 'agent_session' && chatId !== caller.chatId) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'agent_session may only flush its own orchestration inbox.'
      );
    }
    const status = await coordinator.flushInboxNow(chatId);
    return sendCliSuccess(reply, status);
  });
}
