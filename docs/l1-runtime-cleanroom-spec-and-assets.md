# Stage 1 / L1 `@sidera/runtime` 净室技术规格与可复用客观资产包

- **包名**：`@sidera/runtime`（位于 `packages/runtime`）
- **定位**：纯工程化的**物理运行时挂载与跨 CLI 会话执行层**（0 数据库、0 策略大脑、0 资产管理、0 OAR 类型泄漏）。
- **两批交付划分**：
  - **Batch L1-A（内核 + 双驱动接缝 + 鉴权/环境挂载 + 6 厂商方言骨架 + 契约单测与本机被动探测）**
  - **Batch L1-B（技能软链隔离挂载 + 零凭据 MCP 转发桥挂载 + 指令/记忆/压缩挂载 + 只读沙箱权限挂载 + 离线 `.tgz` 打包门禁 + 独立 `l2-pre` 真机实验）**

---

## 1. 公开契约规范（`packages/runtime/src/contracts/`）

> **边界红线**：`src/contracts/` 下只允许纯 TypeScript 类型与轻量错误类，**严禁 `import` 任何第三方库（尤其是 `@botiverse/oar`）或 `src/{drivers,modules,harnesses}` 实现文件**。

### 1.1 基础标识与发现契约

```ts
/** 开放运行时标识：内置支持 6 家主力方言及 OAR 其余 8+ CLI，并允许外部注册新 CLI（如未来 'meta'）。 */
export type RuntimeId =
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'opencode'
  | 'pi'
  | 'dsh'
  | (string & {});

export type RuntimePlatform = 'darwin' | 'linux' | 'win32';
export type McpTransportKind = 'stdio' | 'http';

export interface RuntimeBrandInfo {
  readonly name: string;
  readonly icon: string;
  readonly icons?: {
    readonly light: string;
    readonly dark: string;
  };
}

export interface RuntimeStaticCapabilities {
  readonly steer?: boolean;
  readonly images?: boolean;
  readonly manualCompaction?: boolean;
  readonly stopTask?: boolean;
  readonly fileChanges?: boolean;
  readonly nativeSessionFile?: boolean;
  readonly historyInjection: boolean;
  readonly mcpTransports: readonly McpTransportKind[];
  readonly supportsMcpCredentials: boolean;
  readonly supportsSystemPromptReplace: boolean;
  readonly supportsAppendSystemPrompt: boolean;
  readonly supportsNativeReadOnly: boolean;
  readonly supportsSandboxReadOnlyFallback: boolean;
}

export interface RuntimeDescriptor {
  readonly id: RuntimeId;
  readonly brand: RuntimeBrandInfo;
  readonly binaryNames: readonly string[];
  readonly binaryOverrideEnv?: string;
  readonly minVersion?: string;
  readonly suggestedMinVersion?: string;
  readonly verifiedPlatforms?: readonly RuntimePlatform[];
  readonly supportsCrossCwdResume: boolean;
  readonly supportsHistoryInjection: boolean;
}

export interface RuntimeProbeResult {
  readonly runtimeId: RuntimeId;
  readonly installed: boolean;
  readonly binaryPath?: string;
  readonly version?: string;
  readonly meetsMinVersion: boolean;
  readonly upgradeAdvice?: {
    readonly installedVersion: string;
    readonly suggestedMinVersion: string;
    readonly reason: string;
  } | null;
  readonly capabilities?: RuntimeStaticCapabilities;
}

export interface RuntimeAuthStatus {
  readonly runtimeId: RuntimeId;
  readonly authenticated: boolean;
  readonly method?: string;
  readonly accountLabel?: string;
  readonly detail?: string;
}

export interface RuntimeModelEntry {
  readonly id: string;
  readonly label: string;
  readonly effortLevels?: readonly string[];
  readonly defaultEffort?: string;
  readonly serviceTiers?: readonly string[];
  readonly supportsImages?: boolean;
  readonly contextWindow?: number;
}

export interface RuntimeQuotaWindow {
  readonly label: string;
  readonly remainingPercent?: number;
  readonly usedPercent?: number;
  readonly resetsAt?: string;
}

export interface RuntimeAccountUsage {
  readonly runtimeId: RuntimeId;
  readonly planName?: string;
  readonly windows: readonly RuntimeQuotaWindow[];
  readonly rawSummary?: Readonly<Record<string, unknown>>;
}

export interface RuntimeUpdateInfo {
  readonly runtimeId: RuntimeId;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
}
```

### 1.2 会话打开与六维物理挂载输入（`SessionMountOptions`）

```ts
export type AuthMountInput =
  | { readonly mode: 'native' }
  | {
      readonly mode: 'env';
      /** 仅针对本次会话进程注入的密钥环境变量，绝不落盘进配置文件，且自动注册进脱敏器。 */
      readonly credentials: Readonly<Record<string, string>>;
    };

export interface CompactionMountConfig {
  /** 原厂自动压缩触发 Token 上限（如 Codex `model_auto_compact_token_limit`）。 */
  readonly autoCompactTokenLimit?: number;
  /** 原厂自动压缩触发百分比 1..99（如 Claude `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`）。 */
  readonly autoCompactPercent?: number;
  /** 原厂自动/手动压缩保留提示词（如 Codex `compact_prompt`、OpenCode `agents.compaction.prompt`）。 */
  readonly customPrompt?: string;
}

export interface InstructionMountInput {
  /** 完整替换原厂系统提示词（遇不支持替换的 CLI 如 antigravity 抛出明确 RuntimeUnsupportedOptionError）。 */
  readonly systemPrompt?: string;
  /** 追加系统提示词（最常用最小创口通道；按方言自动处理 resume 是否重传）。 */
  readonly appendSystemPrompt?: string;
  /** 关闭原厂后台自动记忆防与上层记忆插件冲突。 */
  readonly nativeAutoMemory?: 'inherit' | 'off';
  /** 原厂压缩配置透传。 */
  readonly compaction?: CompactionMountConfig;
}

export interface SkillMountEntry {
  /** 挂载后的唯一目录名（需校验安全 slug：不含 `/`、`..`、NUL）。 */
  readonly slug: string;
  /** 宿主机上包含 `SKILL.md` 的真实物理目录绝对路径（只建软链，绝不复制文件）。 */
  readonly sourceDir: string;
}

export interface SkillMountInput {
  readonly entries: readonly SkillMountEntry[];
  /**
   * 默认 true：开启后不仅将 `entries` 软链入隔离配置仓的原生 skills 目录，
   * 还按各 CLI 原生机制屏蔽 `$HOME/.agents/skills` 等全局野生技能，确保 0 串味。
   */
  readonly isolateAmbientSkills?: boolean;
}

export type RuntimeMcpServerConfig =
  | {
      readonly name: string;
      readonly transport: 'stdio';
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly transport: 'http';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface McpMountInput {
  readonly servers: readonly RuntimeMcpServerConfig[];
}

export type PermissionMode = 'full-access' | 'read-only' | 'inherit';

export interface PermissionMountInput {
  /**
   * - 'full-access'（默认）：嵌入式无人值守模式（跳过交互审批弹窗）
   * - 'read-only'：优先启用原厂原生只读/plan 开关；若目标 CLI 无原生只读开关（或 ACP 强制覆盖），自动启用 OS 级只读目录沙箱拦截工作区写入！
   * - 'inherit'：保留用户原厂权限配置
   */
  readonly mode?: PermissionMode;
  readonly disallowedTools?: readonly string[];
  /** 在 `read-only` 沙箱降级模式下额外允许写入的白名单路径（默认仅允许写 `profileRoot` 与系统临时目录，锁死 `cwd` 只读）。 */
  readonly writablePaths?: readonly string[];
}

export interface SessionMountOptions {
  readonly runtimeId: RuntimeId;
  readonly cwd: string;
  /**
   * 调用方显式传入的持久隔离配置仓根目录（如 `<agentDataDir>/profiles/<profileId>`）。
   * L1 在该目录下维护该会话/角色的持久原厂登录软链与原生会话记录（`sessions/`、`projects/`、`opencode.db`），
   * 确保 OAuth 自动刷新不断流且 `resume` 100% 命中原厂文件，同时与宿主机全局野生配置物理隔离。
   */
  readonly profileRoot: string;
  readonly additionalDirectories?: readonly string[];
  readonly model?: string;
  readonly effort?: string;
  readonly effortFallback?: 'lower';
  readonly serviceTier?: string;
  readonly resume?: string;
  readonly fork?: { readonly through?: string };
  readonly name?: string;
  readonly auth?: AuthMountInput;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly instructions?: InstructionMountInput;
  readonly skills?: SkillMountInput;
  readonly mcp?: McpMountInput;
  readonly permissions?: PermissionMountInput;
  readonly userQuestions?: 'host';
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly retainedBytes?: number;
  readonly endTurnProcessesOnAbort?: boolean;
}
```

### 1.3 会话句柄（`RuntimeSession` —— 存在即能力）与事件流

```ts
export interface SessionInputImage {
  readonly path: string;
  readonly mediaType?: string;
}

export interface SessionInputOptions {
  readonly inputId?: string;
  readonly images?: readonly SessionInputImage[];
}

export interface SessionDeliverOptions extends SessionInputOptions {
  readonly when?: 'now' | 'next_turn' | 'interrupt';
}

export interface SessionControlOutcome {
  readonly accepted: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface SessionDeliverOutcome extends SessionControlOutcome {
  readonly landed: 'prompted' | 'steered' | 'queued' | 'rejected';
}

export interface CompactionCheckpoint {
  /** 原厂吐出的明文压缩摘要（如 Claude synthetic Summary 帧、OpenCode/Pi/DSH 明文摘要）；加密或不可读时为 null。 */
  readonly summaryText: string | null;
  readonly visibility: 'plaintext' | 'encrypted_or_opaque';
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly nativeAnchor?: string;
}

export interface SessionCompactionOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly checkpoint?: CompactionCheckpoint;
}

export interface HistoryInjectionItem {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface HistoryInjectionResult {
  readonly supported: boolean;
  readonly injectedCount: number;
  readonly threadId?: string;
  readonly nativeSessionFile?: string | null;
  readonly reason?: string;
}

export interface RuntimeTokenTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

export interface RuntimeUsageSummary {
  readonly total: RuntimeTokenTotals | null;
  readonly byAgent?: readonly {
    readonly agentPath: readonly string[];
    readonly tokens: RuntimeTokenTotals;
  }[];
  readonly unattributed?: RuntimeTokenTotals;
}

export type RuntimeSessionEvent =
  | { readonly seq: number; readonly kind: 'status'; readonly status: 'idle' | 'running'; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'turn_started'; readonly turnId?: string; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'text_delta'; readonly text: string; readonly messageId?: string; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'reasoning_delta'; readonly text: string; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'tool_call'; readonly callId: string; readonly toolName: string; readonly input?: unknown; readonly status: 'started' | 'completed' | 'failed'; readonly outputText?: string; readonly fileChanges?: readonly { readonly path: string; readonly kind: 'add' | 'modify' | 'delete' }[]; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'task_lifecycle'; readonly taskId: string; readonly taskType?: string; readonly status: 'started' | 'completed' | 'failed' | 'stopped'; readonly summary?: string; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'user_question'; readonly requestId: string; readonly questions: unknown; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'compaction'; readonly phase: 'started' | 'ended'; readonly checkpoint?: CompactionCheckpoint; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'usage'; readonly usage: RuntimeUsageSummary; readonly contextUsage?: { readonly tokens: number; readonly contextWindow: number } | null; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'turn_ended'; readonly outcome: 'completed' | 'aborted' | 'failed'; readonly forkAnchor?: string; readonly errorMessage?: string; readonly failureClass?: string; readonly agentPath: readonly string[] }
  | { readonly seq: number; readonly kind: 'warning'; readonly code: string; readonly message: string; readonly agentPath: readonly string[] };

export interface QueryFold<T> {
  readonly value: T;
  readonly seq: number;
}

export interface RuntimeSession {
  readonly id: string;
  readonly runtimeId: RuntimeId;
  readonly profileDir: string;
  readonly effectivePermissions: {
    readonly requestedMode: PermissionMode;
    readonly mechanism: 'native' | 'os-sandbox' | 'bypass' | 'inherit';
  };
  readonly capabilities: {
    readonly durableQueue: boolean;
    readonly attribution: 'none' | 'opaque' | 'attributed' | 'nested';
    readonly images: boolean;
    readonly nativeMemory?: 'on' | 'off';
  };

  prompt(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome>;
  queue(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome>;
  deliver(text: string, options?: SessionDeliverOptions): Promise<SessionDeliverOutcome>;
  abort(): Promise<SessionControlOutcome>;
  dispose(): Promise<void>;

  // Presence-as-Capability optional methods (defined on object ONLY when supported!)
  readonly steer?: (text: string, options?: SessionInputOptions) => Promise<SessionControlOutcome>;
  readonly withdraw?: (inputId: string) => Promise<SessionControlOutcome>;
  readonly stopTask?: (taskId: string) => Promise<SessionControlOutcome>;
  readonly compact?: (options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<SessionCompactionOutcome>;
  readonly injectHistory?: (items: readonly HistoryInjectionItem[]) => Promise<HistoryInjectionResult>;
  readonly answerQuestion?: (requestId: string, answers: Readonly<Record<string, string | readonly string[]>>) => Promise<void>;
  readonly nativeSessionFile?: () => Promise<string | null>;
  readonly resources?: () => Promise<{ readonly rss: number; readonly processes: number; readonly scope?: 'shared_process' } | null>;

  events(
    observer: (event: RuntimeSessionEvent) => void,
    options?: { readonly afterSeq?: number; readonly coalesceText?: boolean | { readonly maxHoldMs: number } }
  ): () => void;

  status(): QueryFold<'idle' | 'running'>;
  model(): QueryFold<string | null>;
  effort(): QueryFold<string | null>;
  usage(): QueryFold<RuntimeUsageSummary>;
  contextUsage(): QueryFold<{ readonly tokens: number; readonly contextWindow: number } | null>;
}

export interface RuntimeEngine {
  listDescriptors(): readonly RuntimeDescriptor[];
  getDescriptor(runtimeId: RuntimeId): RuntimeDescriptor | undefined;
  probe(runtimeId: RuntimeId): Promise<RuntimeProbeResult>;
  probeAll(): Promise<readonly RuntimeProbeResult[]>;
  authStatus(runtimeId: RuntimeId): Promise<RuntimeAuthStatus>;
  listModels(runtimeId: RuntimeId): Promise<readonly RuntimeModelEntry[]>;
  accountUsage(runtimeId: RuntimeId): Promise<RuntimeAccountUsage | null>;
  checkUpdate(runtimeId: RuntimeId): Promise<RuntimeUpdateInfo | null>;
  openSession(options: SessionMountOptions): Promise<RuntimeSession>;
  registerHarness(harness: HarnessDialect): void;
  registerModule(module: MountModule): void;
}
```

---

## 2. 核心正交机制设计（`MountBuilder` + `MountModule` + `HarnessDialect`）

### 2.1 `MountBuilder`（`src/core/mount-builder.ts`）
负责为一次 `openSession` 在 `path.join(options.profileRoot, options.runtimeId)` 下合成隔离持久配置仓，绝不允许不同 `modules/*` 互相覆盖彼此写入的同一份 `config.toml` / `settings.json` / `OPENCODE_CONFIG_CONTENT` 或 `env`：
- **安全软链接管理**：`ensureSymlink(targetAbsPath, linkRelPath)`
  - 只创建指向真实凭据/技能源目录的符号链接；
  - 若同一 `linkRelPath` 已存在旧符号链接，先 `fs.unlinkSync(linkAbsPath)` 再重建符号链接（**严禁对符号链接调用 `fs.rmSync(..., { recursive: true })` 跟随删除源目录**！对管理的 `skills/` 目录刷新时，必须用 `fs.lstatSync` 检查条目，`isSymbolicLink()` 用 `unlinkSync` 移除旧软链，绝不触碰 `sourceDir` 内部任何文件）。
- **结构化配置原子合并**：
  - `seedSanitizedConfig(spec)`：从宿主机用户 `$HOME` 读取原厂基础配置（经 `src/core/codecs.ts` 解析 JSON / JSONC / TOML），按方言的 `omitKeys` / `pickKeys` / `omitNestedKeys` 剔除全局野生 `mcpServers`、`plugins`、`skills` 等污染键，写入隔离仓内存画布；
  - `mergeJson(relPath, patch)` / `mergeToml(relPath, patch)` / `mergeEnvJson(envKey, patch)`：深度合并多个模块对同一配置文件或 JSON 环境变量（如 `OPENCODE_CONFIG_CONTENT`）的增量修改，最后在 `commit()` 阶段一次性原子落盘（临时文件 `.tmp` + `rename`，权限 `0600`）；
  - `setEnv(key, valueOrNull)` / `prependPath(dir)` / `addLaunchArgs(...args)` / `addMcpServer(server)` / `addSecretForRedaction(secretValue)` / `addDisposer(fn)`：汇总生成传给底层 `RuntimeDriverPort.openSession` 的最终归一化载荷，并在 `session.dispose()`（或 `openSession` 中途失败回滚）时逆序执行全部 `disposers`！

### 2.2 单文件编解码接缝（`src/core/codecs.ts`）
- 全仓唯一允许 `import 'smol-toml'`（以及 `yaml` 如需）的文件；
- 提供 `parseToml` / `stringifyToml`、`parseJsonc`（剥离 `//`、`/* */` 注释与尾随逗号后 `JSON.parse`，注意不要误伤字符串字面量内的 `http://`！）与 `stringifyJson`。

### 2.3 双底层驱动接缝（`src/drivers/`）
1. **`driver-port.ts`**：定义内部 `RuntimeDriverPort` 接口（完全不含 OAR 专有类型）。
2. **`scripted/`（`createScriptedDriver`）**：零外部进程、零网络、100% 确定性的内存脚本驱动。支持预置按 `runtimeId` 的 `probe` / `models` / `authStatus` / `accountUsage` / 多轮 `turns`（含 `text_delta`、`tool_call`、`compaction` 帧、`user_question`、`injectHistory` 记录回读），同时完整走通 `MountBuilder` 和 6 个 `modules/*` 的真实磁盘配置仓合成与清场，供全套白盒测试与外部消费者离线打包测试使用。
3. **`oar/`（`createOarDriver` —— 全包唯一允许 `import '@botiverse/oar'` 之处）**：
   - 封装 `@botiverse/oar` 的 `defaultRuntimes`、`runtimeBrands`、`installedSessionCapabilities`、`suggestedVersions`、`checkSuggestedVersion`；
   - 将 `Session` 的 `events()`、`rawEvents()`（用于捕获 Claude `system/compact_boundary` 紧随其后的 `isSynthetic: true` 明文 `Summary:...` 压缩帧！）、`status()`、`model()`、`effort()`、`usage()`、`contextUsage()`、`compact()`、`steer()`、`withdraw()`、`stopTask()`、`resources()`、`nativeSessionFile()`、`answerQuestion()` 投影为公开 `RuntimeSession` 契约，并经过 `redaction.ts` 脱敏；
   - **薄协议补丁 —— Codex 原生历史写入 `injectHistory`**：
     - 对支持 `codex app-server` JSON-RPC 的会话（或创建新 Codex 会话后、发首轮 prompt 前），支持通过短生命周期 `codex app-server` 子进程（继承同一隔离 `CODEX_HOME` 环境）发送 JSON-RPC：
       1. `initialize` handshake
       2. 若尚无 `threadId` 则 `thread/start`（或对已有 `session.id` 执行 `thread/resume`）
       3. `thread/inject_items`：`{ threadId, items: items.map(it => ({ type: 'message', role: it.role, content: [{ type: it.role === 'user' ? 'input_text' : 'output_text', text: it.text }] })) }`
       4. 若本机 `codex` 版本不支持 `thread/inject_items`（返回 JSON-RPC error `-32601 Method not found`），优雅关闭子进程并返回 `{ supported: false, injectedCount: 0, reason: 'method_not_found' }`，绝不崩溃或损坏会话文件。

---

## 3. 从主仓提炼的四类干净客观数据资产（直接照此实现，严禁去读旧源码）

### 资产表 A：宿主机环境净化、Node PATH 注入、本地代理旁路与秘密脱敏规则（放入 `src/core/`）

1. **宿主机 Node 与基础系统 `PATH` 保底**：
   - 始终将 `path.dirname(process.execPath)` 置于子进程 `PATH` 最前，并确保 `/usr/bin` 与 `/bin` 存在于 `PATH` 中（防止 GUI 启动或沙箱子进程找不到 `node` / `sh`）。
2. **父终端污染环境变量默认剥离表（`DEFAULT_STRIPPED_HOST_ENV_KEYS` & 前缀）**：
   - 精确剥离（设为 `null`）：`['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'TMUX', 'TMUX_PANE', 'ZELLIJ', 'ZELLIJ_SESSION_NAME', 'HC_TERMINAL_ID', 'HERDR_ENV', 'ELECTRON_RUN_AS_NODE']`
   - 前缀剥离：`['npm_config_', 'npm_lifecycle_', 'VSCODE_']`
   - *注意*：此常量表放在 `src/core/host-env.ts`（不要写在 `src/modules/env-mount.ts` 字面量里，保持 `src/modules/*` 零厂商标识）。
3. **本地 HTTP/SOCKS 代理转发与回环地址强制免代理（`NO_PROXY` 保活）**：
   - 当宿主机存在 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`http_proxy`、`https_proxy`、`all_proxy` 中任一非空变量（如本机 Clash `http://127.0.0.1:7897`）时，原样保留代理变量，**同时强制合并补齐 `NO_PROXY` 与 `no_proxy` 使其包含 `localhost,127.0.0.1,::1`**，防止 CLI 本地 ACP / App-Server / HTTP MCP 回环通信误走代理超时断流！
4. **秘密脱敏规则（`src/core/redaction.ts`）**：
   - 对所有会话中显式传入的 `auth.mode === 'env'` 凭据值（长度 `>= 8`）做精确子串替换为 `[REDACTED]`；
   - 正则脱敏常见密钥形态：
     - `sk-[A-Za-z0-9_-]{16,}`、`sk-ant-[A-Za-z0-9_-]{16,}`
     - `Bearer\s+[A-Za-z0-9._~+/=-]{16,}`
     - `(https?:\/\/[^/\s:@]+:)([^@\s/]+)(@)` $\rightarrow$ `$1[REDACTED]$3`
     - `-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`

### 资产表 B：6 家主力 CLI 原厂隔离配置仓、鉴权软链与野生配置清洗精确对照表（放入 `src/harnesses/<cli>/`）

| CLI (`id`) | 二进制与覆盖变量 | 最低版本 | 跨目录 `resume` | 隔离仓环境变量映射（相对于 `profileDir`） | 原厂登录态软链清单（`$HOME/<src>` $\rightarrow$ `profileDir/<dst>`，**必须软链防 OAuth 刷新掉线**） | 基础配置清洗规则（剔除野生 MCP/插件/技能） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`claude`** | `claude`<br>`OAR_CLAUDE_BIN` | — | `true` | `CLAUDE_CONFIG_DIR: '.'` | • `.claude/.credentials.json` $\rightarrow$ `.credentials.json`（可选存在；macOS Keychain 自动共享）<br>• 持久保留 `profileDir/projects/` 会话目录 | • `.claude/settings.json` $\rightarrow$ `settings.json`（JSON）：剔除键 `['mcpServers', 'enabledPlugins', 'extraKnownMarketplaces', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'enableAllProjectMcpServers']`<br>• `.claude.json` $\rightarrow$ `.claude.json`（JSON）：仅提取保留键 `['oauthAccount', 'hasCompletedOnboarding', 'userID', 'numStartups', 'installMethod']` |
| **`codex`** | `codex`<br>`OAR_CODEX_BIN` | — | `true` | `CODEX_HOME: '.'` | • `.codex/auth.json` $\rightarrow$ `auth.json`（**严禁静态复制**！）<br>• 持久保留 `profileDir/sessions/` 会话目录 | • `.codex/config.toml` $\rightarrow$ `config.toml`（TOML）：剔除顶层键 `['mcp_servers', 'plugins', 'skills']` 及嵌套键 `features.plugins`、`features.skills` |
| **`antigravity`** | `agy`<br>`OAR_ANTIGRAVITY_BIN` | `1.5.0`（本机 `1.6.1`） | `false` | `HOME: 'home'`<br>`GEMINI_HOME: 'home/.gemini'`<br>*(用持久 `home/` 视图同时保住 `agy models/auth/usage`、隔离会话库与 `$HOME/.agents/skills` 物理隔离！)* | • `.gemini/antigravity-cli/antigravity-oauth-token` $\rightarrow$ `home/.gemini/antigravity-cli/antigravity-oauth-token`<br>• `.gemini/oauth_creds.json` $\rightarrow$ `home/.gemini/oauth_creds.json`<br>• `.gemini/google_accounts.json` $\rightarrow$ `home/.gemini/google_accounts.json`<br>• `.gemini/installation_id` $\rightarrow$ `home/.gemini/installation_id`<br>• `.gitconfig` $\rightarrow$ `home/.gitconfig`（均 `optional: true`）<br>• **持久保留独立目录 `home/.gemini/antigravity-cli/conversations/`（严禁软链回宿主机 `~/.gemini/antigravity-cli/conversations` 以免污染真实会话库！）** | • `.gemini/settings.json` $\rightarrow$ `home/.gemini/settings.json`（JSON，若存在）：剔除 `['mcpServers', 'skills', 'extensions']`<br>• `home/.agents/skills/` 与 `home/.gemini/config/skills/` 默认保持空白，仅软链本次显式勾选的技能！ |
| **`opencode`** | `opencode`<br>`OAR_OPENCODE_BIN` | `1.18.30` | `false` | `XDG_CONFIG_HOME: 'xdg-config'`<br>`XDG_DATA_HOME: 'xdg-data'`<br>`OPENCODE_CONFIG: null`<br>`OPENCODE_CONFIG_DIR: null` | • `.local/share/opencode/auth.json` $\rightarrow$ `xdg-data/opencode/auth.json`<br>• 持久保留 `xdg-data/opencode/` 下会话库 | • `.config/opencode/opencode.json`（或 `.jsonc`）$\rightarrow$ `xdg-config/opencode/opencode.json`（JSONC）：剔除键 `['mcp', 'mcpServers', 'plugin', 'plugins', 'skills', 'instructions']` |
| **`pi`** | `pi`<br>`OAR_PI_BIN` | `1.4.0` | `false` | `PI_CODING_AGENT_DIR: '.'`<br>`OAR_PI_AGENT_DIR: '.'` | • `.pi/agent/auth.json` $\rightarrow$ `auth.json`<br>• `.pi/agent/models.json` $\rightarrow$ `models.json` | • `.pi/agent/settings.json` $\rightarrow$ `settings.json`（JSON）：剔除键 `['skills', 'packages', 'extensions', 'mcpServers', 'mcp']` |
| **`dsh`** | `dsh`<br>`OAR_DSH_BIN` | `0.2.1-rc.5` | `false` | `DSH_HOME: '.'` | • `.dsh/.credentials.yaml` $\rightarrow$ `.credentials.yaml`<br>• `.dsh/.env` $\rightarrow$ `.env`<br>• `.dsh/auth.json` $\rightarrow$ `auth.json`<br>• `.dsh/providers.json` $\rightarrow$ `providers.json`（均 `optional: true`） | • `.dsh/config.json` $\rightarrow$ `config.json`（JSON）：剔除键 `['mcpServers', 'skills', 'plugins']` |

> **补充扩展**：除上述 6 家内置深度方言外，`OAR` 默认注册表中的其余 8 家 CLI（`kimi` [`KIMI_CODE_HOME`]、`grok` [`GROK_HOME`]、`qwen` [`QWEN_HOME`]、`factory` [`FACTORY_HOME_OVERRIDE`]、`qoder` [`QODER_HOME`, `>=1.1.78`]、`codebuddy` [`CODEBUDDY_CONFIG_DIR`]、`devin` [`XDG_DATA_HOME`]、`bottega` [`BOTTEGA_HOME`, `>=0.3.0`]）可通过轻量通用 `passthrough` 方言自动出现在 `listDescriptors()` / `probeAll()` 中，确保 14 家 CLI 发现零遗漏。

### 资产表 C：各 CLI 技能原生软链与野生全局技能屏蔽方言细节（用于 Batch L1-B `skill-mount`）

1. **`antigravity`**：
   - 因隔离仓已提供专属 `HOME = profileDir/home`，宿主机 `$HOME/.agents/skills` 与 `$HOME/.gemini/config/skills` 的 75+ 野生技能天然不可见；
   - 仅将 `skills.entries` 软链至 `home/.gemini/config/skills/<slug>`，天然 100% 原生按需读取且零全局串味、零 `>24KB` 报错！
2. **`codex`**：
   - 将 `skills.entries` 软链至 `profileDir/skills/<slug>`；
   - 若 `isolateAmbientSkills !== false`：扫描宿主机真实 `$HOME/.agents/skills/*`（及 `$HOME/.codex/skills/*`）下未在 `selectedSlugs` 中的技能 `SKILL.md` 路径，通过 `MountBuilder.mergeToml('config.toml', ...)` 写入 `skills.config = [{ path: '<absSkillMdOrDir>', enabled: false }, ...]`，显式屏蔽宿主机 `$HOME/.agents/skills`。
3. **`claude`**：
   - 将 `skills.entries` 软链至 `profileDir/skills/<slug>`；
   - 若 `isolateAmbientSkills !== false`：扫描宿主机 `$HOME/.agents/skills/*` 与 `$HOME/.claude/skills/*` 中未选中的野生技能名，在 `profileDir/settings.json` 中合并 `permissions.deny: ["Skill(<unselectedName>)", "Skill(<unselectedName> *)"]`（并对支持 `userConfiguration` 排除项做协同配置），同时不触碰项目 `cwd` 工作树。
4. **`opencode`**：
   - 将 `skills.entries` 软链至 `profileDir/xdg-config/opencode/skills/<slug>`；
   - 若 `isolateAmbientSkills !== false`：通过 `MountBuilder.mergeEnvJson('OPENCODE_CONFIG_CONTENT', ...)` 写入 `permission: { skill: { '*': 'deny', ...Object.fromEntries(selectedSlugs.map(s => [s, 'allow'])) } }`，彻底阻断 `$HOME/.agents/skills` 与 `$HOME/.claude/skills` 泄漏！
5. **`pi` / `dsh`**：
   - 将 `skills.entries` 软链至 `profileDir/skills/<slug>`。

### 资产表 D：MCP 零凭据本地转发桥、指令/压缩透传与只读沙箱细节（用于 Batch L1-B）

1. **`mcp-mount/`（零凭据 `0600` 本地 Unix Socket stdio 转发桥）**：
   - 对 `mcpDialect.requiresCredentialFreeBridge === false` 的 CLI（Claude / Codex / OpenCode / Pi / DSH）：直接按标准 `stdio` 或 `http` 结构传给底层驱动，并将 `env` / `headers` 中的敏感值注册到会话脱敏器。
   - 对 `mcpDialect.requiresCredentialFreeBridge === true` 的 CLI（**`antigravity`**，其拒绝任何带非空 `env` 或 `headers` 的 `mcpServers`）：
     - 若某个 MCP 条目不带任何 `env` 且不带任何 `headers`，直接原样透传；
     - 若某个 MCP 条目携带非空 `env`（`stdio`）或非空 `headers`（`http`）：
       1. 在宿主机父进程内使用 `@modelcontextprotocol/sdk`（或双向换行分隔 JSON-RPC 流代理）连接真实上游 MCP Server（密钥 `env` / `headers` 仅留在父进程内存，绝不进 `agy` 的命令行或 `.db`）；
       2. 在 `/tmp/sdr-mcp-<12位随机hex>.sock`（注意 macOS Unix Domain Socket 路径上限 104 字节，必须用短路径！）创建 `0600` 权限本地 Socket Server；
       3. 向底层驱动交付一条**完全无 `env`、无 `headers` 的纯 `stdio` MCP 配置**：`{ name: server.name, transport: 'stdio', command: process.execPath, args: [relayEntryScriptPath, socketPath] }`；
       4. `session.dispose()` 时关闭 Socket Server、终止上游 MCP 连接并 `unlink` `.sock` 文件。
2. **`instruction-mount.ts`**：
   - `systemPrompt`：若方言 `supportsSystemPromptReplace === false`（如 `antigravity`），在 `openSession` 前立即抛出清晰 `RuntimeUnsupportedOptionError('systemPrompt', runtimeId)`；
   - `appendSystemPrompt`：在新建会话时传入；在 `resume`（或 `fork`）时，若方言 `reSupplyAppendOnResume === true`（`claude`、`codex`、`opencode`、`antigravity`、`pi`、`dsh`）按方言规则重传或省略（如 `grok` 续聊需省略）；
   - `nativeAutoMemory === 'off'`：设置底层 `nativeMemoryDefault: 'off'`（若该 CLI 支持）并调用方言钩子（如 Claude 注入 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`）；
   - `compaction`：调用方言钩子透传原生压缩参数（Codex: `launchArgs` 追加 `-c model_auto_compact_token_limit=<N>` 与 `-c compact_prompt=<JSON.stringify(p)>`；Claude: `env` 设 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=<pct>`；OpenCode: `OPENCODE_CONFIG_CONTENT` 合并 `{ agent: { compaction: { prompt: customPrompt } } }`）。
3. **`permission-mount/`（原生只读优先 + `@anthropic-ai/sandbox-runtime` OS 只读目录沙箱兜底）**：
   - 单文件沙箱适配器 `src/modules/permission-mount/os-sandbox-adapter.ts`（全仓唯一允许 `import '@anthropic-ai/sandbox-runtime'` 之处，暴露纯接口 `SandboxPort`）：
     - 当请求 `permissions.mode === 'read-only'` 时：
       - 若方言原生只读可用且在当前驱动协议下生效（如 `claude` 追加 `--permission-mode plan`；`codex` 设置 `OAR_CODEX_SANDBOX='read-only'` 或 `-c sandbox_mode="read-only"`），优先标记 `effectivePermissions: { requestedMode: 'read-only', mechanism: 'native' }`（或同时叠加 OS 只读沙箱提供内核级写拦截保证）；
       - 若目标 CLI 在自动化协议下无原生只读开关（如 `antigravity` ACP 默认带 `--dangerously-skip-permissions`、`opencode`、`pi`、`dsh`）：通过 `os-sandbox-adapter.ts` 生成包装脚本置于 `profileDir/.sidera-bin/<binary>`（权限 `0700`），利用 macOS `sandbox-exec` / `@anthropic-ai/sandbox-runtime` 限制子进程树：**禁止对 `cwd`（及 `additionalDirectories`）执行任何文件写入/删除/重命名**，仅放行对 `profileRoot`、系统临时目录（`/tmp`、`/private/tmp`、`os.tmpdir()`、`/dev/null`）及显式 `writablePaths` 的写入，并通过方言 `binaryOverrideEnv`（如 `OAR_ANTIGRAVITY_BIN`、`OAR_OPENCODE_BIN`）指向该沙箱包装脚本，标记 `effectivePermissions: { requestedMode: 'read-only', mechanism: 'os-sandbox' }`！

---

## 4. 两批有界实施与验收标准

### Batch L1-A 交付范围（本轮立即执行）
1. **完整公开契约与错误类型**：`src/contracts/*`、`src/index.ts`（导出 `createRuntime`、`createScriptedDriver`、`createOarDriver` 及全部公开类型）。
2. **微内核与工具**：
   - `src/core/codecs.ts`（`smol-toml` + JSONC 无损注释剥离解析）
   - `src/core/host-env.ts` & `src/core/redaction.ts`（Node PATH、污染变量黑名单、代理 + `NO_PROXY` 回环补齐、秘密脱敏）
   - `src/core/mount-builder.ts`（安全软链、配置清洗与深度合并、原子写盘、逆序 Disposer 清理）
   - `src/core/session-handle.ts` & `src/core/engine.ts`（Presence-as-Capability 会话包装、事件流与 `afterSeq` 游标回放、注册表与生命周期编排）
3. **双驱动接缝**：
   - `src/drivers/driver-port.ts`
   - `src/drivers/scripted/index.ts`（确定性离线回放驱动）
   - `src/drivers/oar/index.ts`（对接 `@botiverse/oar@0.143.0`，含发现/模型/登录/额度查询、会话流折叠、Claude 明文压缩帧捕获、Codex `thread/inject_items` 协议补丁）
4. **首批横向挂载模块 + 全部 6 家主力厂商方言（+ OAR 其余 CLI 通用发现描述）**：
   - `src/modules/auth-mount.ts`（原生软链登录态 vs 会话 `env` 密钥注入）
   - `src/modules/env-mount.ts`（环境净化、代理回环保活、会话自定义 `env`）
   - `src/harnesses/{claude,codex,antigravity,opencode,pi,dsh}/index.ts` 及 `src/harnesses/index.ts`
   - *(注：`skill-mount`、`mcp-mount`、`instruction-mount`、`permission-mount` 的深度能力在 Batch L1-B 完整实现；Batch L1-A 可先预留干净挂载点或基础透传，确保类型与架构一次到位、零返工。)*
5. **Batch L1-A 白盒测试与本机被动冒烟**：
   - `packages/runtime/test/` 下全面覆盖：`codecs`（TOML + 含 `http://` 字符串的 JSONC）、`redaction`、`host-env`（`NO_PROXY` 自动补齐 `localhost,127.0.0.1,::1`）、`mount-builder`（多模块合并同一 TOML/JSON 不互盖、清理软链绝不删源文件）、`auth-mount`（6 家 CLI 软链与配置清洗验证）、`engine + session-handle`（`scripted` 驱动下的多轮对话、`afterSeq` 游标重放、Presence-as-Capability 可选方法显隐、`dispose` 幂等清理）、Codex `injectHistory` JSON-RPC 协议桩测试（正常注入与 `-32601` 优雅降级）；
   - 本机零 Token 被动探测测试：用真实 `createRuntime()` 调 `probeAll()` 验证能准确识别本机已安装的 `claude`、`codex`、`antigravity` (`1.6.1`)、`opencode` 等 CLI 版本与静态能力矩阵；
   - 四道门禁全绿：`npm run build`、`npm run check:boundaries`、`npm test`、`npm run verify:pack`！

### Batch L1-B 交付范围（L1-A 验收通过后接续执行）
1. 完整落地其余 4 个核心横向挂载模块：
   - `src/modules/skill-mount.ts`（任意多技能软链挂载 + 各 CLI 全局 75+ 野生技能精准屏蔽）
   - `src/modules/mcp-mount/`（含 `0600` `/tmp/sdr-mcp-*.sock` 零凭据本地 stdio 转发桥，彻底打通 `antigravity` 带密钥 stdio/http MCP！）
   - `src/modules/instruction-mount.ts`（`systemPrompt` / `appendSystemPrompt` 续聊重传语义 + `nativeAutoMemory: 'off'` + 原厂压缩参数透传）
   - `src/modules/permission-mount/`（原生只读优先 + `os-sandbox-adapter.ts` 对接 `@anthropic-ai/sandbox-runtime` 内核级只读工作区保护）
2. 完整单测 + `npm run verify:pack` 离线 `.tgz` 外部消费者门禁；
3. **独立 `l2-pre` 微型消费端真机验证（由 `QaReviewer × Verifier` 在包外独立目录实测）**：
   - 在 `@sidera/runtime` 包外构建一个真实的微型 **`l2-pre` 命令行原型消费者**（仅依赖打包后的 `@sidera/runtime`），在本机真实驱动已安装的 CLI（如 `antigravity`、`codex`、`claude`、`opencode`）实测跑通：
     1) **30+ 技能原生软链按需挂载 & 本机 75+ 野生全局技能 0 混入**（项目工作树 `git status` 100% 干净，`agy` 不报 `>24KB` 错误）；
     2) **带密钥 MCP 通过 `0600` 零凭据桥在 `agy` 等 CLI 上真实调用成功，且会话 `.db` / `ps` 零密钥泄漏**；
     3) **`read-only` 模式在无原生只读开关的 CLI 上真实触发 OS 沙箱拦截写文件（`EPERM`），而会话自身正常回复**；
     4) **多轮 `resume` 原生续聊 + Codex `injectHistory` 原生 `.jsonl` 注入后续聊复述历史细节**！
