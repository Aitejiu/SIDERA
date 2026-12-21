# Stage 2 / L2 `@sidera/agent` 净室实现规格、复用资产与独立 GUI 验收规范

- **包名**：`@sidera/agent`（`packages/agent`）
- **依赖边界**：
  - 允许的同仓依赖：**仅 `@sidera/runtime`**（且全包仅限 `packages/agent/src/adapters/sidera-runtime.ts` 单文件导入；**开发期间 `packages/runtime` 严禁任何修改，保持 `0 diff`**）；
  - 允许的成熟第三方依赖：`@modelcontextprotocol/sdk`（用于内置本地 MCP 服务 `ledger-mcp` / `ask-user-mcp` 与 `mcp-probe`）、`yaml`（用于 `SKILL.md` frontmatter 安全解析校验）；
  - **禁止依赖**：`@botiverse/oar`、`better-sqlite3` / `node:sqlite` / 任何 ORM、Fastify/Express HTTP Web 框架、React/DOM 前端库。

---

## 1. 从旧仓精筛提炼的可复用资产清单（去除了所有历史包袱）

> 下面是从旧项目沉淀中甄选出的 **6 项高价值纯数据/纯算法资产**（已剥离旧 SQLite 表与巨型耦合类，直接按净室模块吸纳）：

| 编号 | 资产名称 | 提炼并保留的核心机制 | 明确舍弃的旧包袱 | 落入 L2 的目标位置 |
| :--- | :--- | :--- | :--- | :--- |
| **A1** | **T3-Code 锚点式跨 CLI 选轮预算算法与保缓存信封** | 1. 固定预算计算 `computeHandoffByteBudget`（预留当前输入、图片与模型工作区，默认交接上限 `32 KiB`）；<br>2. 整轮锚点选取 `selectHandoffTurns`：优先保住**最近 1 轮 + 第 1 轮开篇目标 + 从新到旧完整轮次**（绝不半轮截断）；<br>3. **绝不改写 `systemPrompt`**（保护原厂 KV Prompt Cache），不支持 `injectHistory` 的 CLI 仅在切换后第 1 轮用户消息幕后前置 `<sidera_conversation_handoff>` 引用块。 | 舍弃旧 SQLite `chat_inputs / chat_records` 双表拼装；改由 L2 `ledger.jsonl` 直接存干净结构化回合，并**升级新增 `nativeCursors` 回切差集（Delta）补喂**。 | `src/handoff/handoff-planner.ts` |
| **A2** | **双协议 MCP 真实握手探针 (`probeMcpServer`)** | 支持 `stdio`（兼容 `Content-Length` 与 NDJSON 双帧格式、独立进程组超时强杀防僵尸进程、2 MiB stdout / 4 KiB stderr 封顶）与 Streamable `http`（`initialize` -> `mcp-session-id` -> `notifications/initialized` -> 分页 `tools/list` -> `DELETE` 会话清理、`redirect: 'error'`）+ 全链路密钥脱敏 `[REDACTED]`。 | 舍弃旧 `@sidera/catalog` 数据库耦合。 | `src/assets/mcp-probe.ts` |
| **A3** | **`SKILL.md` 与 MCP 定义校验字典 + 按需宿主机发现表** | 1. `SKILL.md` YAML frontmatter 安全限制（`maxFrontmatterBytes: 16 KiB`、禁 YAML alias 炸弹、校验 `name`/`description`、支持 `stitch::*` 等命名规范化为安全目录 slug、跳过 `.git`/`node_modules`/`__pycache__`/`.venv`/`.DS_Store`）；<br>2. 按需调用的宿主机默认候选路径字典：`defaultHostSkillDirectories`（`~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.gemini/antigravity-cli/skills`、`~/.gemini/config/skills`、`~/.config/opencode/skills`）与 `defaultHostMcpSources`（Claude Desktop、`~/.claude.json`、`~/.cursor/mcp.json`、`~/.codex/config.toml`、`~/.gemini/settings.json`、`~/.config/opencode/opencode.jsonc`），自动识别敏感参数名脱敏提示。 | **彻底舍弃**旧版把每个技能打包成 JSON/Base64 塞进 SQLite 再给每个角色拷贝一份缓存的做法；**全员共享 `skills/<slug>/` 单份物理目录**，交由 L1 软链挂载。 | `src/assets/skill-registry.ts`<br>`src/assets/mcp-registry.ts` |
| **A4** | **防软链逃逸项目文件引用 (`@file#L10-L20`) 与附件分流** | POSIX 相对路径规范化校验、macOS `O_NOFOLLOW_ANY` / Linux `O_NOFOLLOW` + `O_NONBLOCK` 防软链/FIFO 阻塞读取、UTF-8 校验、精确行号切片与 SHA-256 快照标记 `[project-ref path="..." lines="..." sha256="..." snapshot="submit-time"]`；视觉图片（PNG/JPEG/WebP/GIF）走原生 `images`，文本/Markdown 附件走幕后引用块，账本保留干净原文。 | 舍弃旧 `ChatAttachmentRow` 数据库耦合，收敛为独立可插拔的 `attachments` 插件。 | `src/plugins/attachments/index.ts` |
| **A5** | **轻量凭据存储契约 (`SecretStorePort`)** | 统一 `{ kind: 'literal', value } \| { kind: 'secret', secretKey }` 引用模型，错误信息最长前缀密钥脱敏。 | 首版默认采用零原生编译依赖的 `EnvAndEncryptedFileSecretStore`（`process.env` + `0600` `AES-256-GCM` 本地文件），将 `@napi-rs/keyring` 留作可选外部 Adapter，确保 `@sidera/agent` 纯 JS/TS 跨平台秒装。 | `src/adapters/secret-store.ts` |
| **A6** | **纯净单智能体预设模板与像素头像资产** | 提炼纯净版单智能体角色预设（`assistant` 日常助手、`architect` 架构设计、`coder` 全栈开发、`reviewer` 只读代码审查 `read-only`、`qa` 验证测试）供开箱即用；复用 `ui-redesign/public/avatars/*.png` 像素头像用于独立验证 GUI 展示。 | **剔除**旧预设提示词里硬编码的 `"$SIDERA_CLI" task board / dispatch start` 等 L3/L4 多智能体命令（多智能体编排指令留到 L3 按需动态注入）。 | `src/assets/profile-registry.ts` |

---

## 2. L2 核心契约设计（`packages/agent/src/contracts/`）

### 2.1 向下真接缝端口：`RuntimePort` 与 `SessionStorePort`
- **`RuntimePort`**：镜像 L1 所需的最小物理能力（`listDescriptors`、`probe`、`probeAll`、`authStatus`、`listModels`、`accountUsage`、`checkUpdate`、`openSession`），所有类型由 L2 `contracts/` 自有定义（与 L1 结构同构但零强绑），由 `src/adapters/sidera-runtime.ts` 单文件无损桥接 `@sidera/runtime`，并提供 `src/adapters/fake-runtime.ts` 供纯内存单测。
- **`SessionStorePort`**：
  - `saveSessionState(sessionId, state)` / `loadSessionState(sessionId)` / `listSessions()` / `deleteSession(sessionId)`
  - `appendLedgerEntry(sessionId, entry)` / `readLedgerEntries(sessionId, filter?)` / `searchLedger(sessionId, query)`
  - `writeBlob(sessionId, blobId, content)` / `readBlob(sessionId, blobId)`
  - 默认实现 `FsSessionStore` 目录结构：
    ```text
    <workspaceDataDir>/
    ├── skills/<slug>/SKILL.md            # 全局单份物理技能仓（零重复拷贝）
    ├── mcps.json                         # MCP 注册表（密钥仅存 secretKey 引用）
    ├── profiles.json                     # 角色配置单注册表
    └── sessions/<sessionId>/
        ├── state.json                    # 当前绑定 runtimeId/model/profileId、nativeCursors、输入队列
        ├── ledger.jsonl                  # 权威公共账本（append-only，单行 JSON）
        ├── blobs/<callId>.txt            # >4KB 工具大输出独立归档
        └── runtime-profiles/             # 传给 L1 openSession 的 profileRoot
    ```

### 2.2 权威公共账本条目（`LedgerEntry`）与多引擎游标（`NativeCursor`）
1. **`LedgerEntry` 类型联合**：
   - `turn_completed`：`{ seq, turnNumber, turnId, runtimeId, model, userText, attachments?, assistantText, toolSummaries: [{ callId, toolName, status, preview, blobId? }], fileChanges?, usage?, timestamp }`
   - `compaction_checkpoint`：`{ seq, coveredThroughTurn, runtimeId, visibility: 'plaintext' | 'encrypted_or_opaque', summaryText: string | null, preTokens?, postTokens?, timestamp }`
   - `runtime_switched`：`{ seq, fromRuntimeId, toRuntimeId, atTurnNumber, reason?, timestamp }`
2. **`NativeCursor`（按 `runtimeId` 索引）**：
   - `{ runtimeId, nativeSessionId, cwd, syncedThroughTurn, lastActiveAt }`
   - 每当某引擎 `R` 完成第 `N` 轮原生对话，更新 `nativeCursors[R].syncedThroughTurn = N`。

### 2.3 跨 CLI 交接规划矩阵（`handoff-planner.ts`）

| 当前账本最高轮次 `T` | 目标 CLI `R` 的 `nativeCursors[R]` | 交接策略（`HandoffPlan`） |
| :--- | :--- | :--- |
| `T === 0`（全新会话首轮） | 无 | **冷启动**：`openSession`（不传 `resume`），原样发送第 1 轮消息。 |
| `T > 0` | 存在，且 `syncedThroughTurn === T` & `cwd` 兼容 | **同 CLI 原生无损续聊**：`openSession({ resume: nativeSessionId })`，零交接信封、零额外 Token。 |
| `T > 0` | **不存在**（首次切入新 CLI `R`） | **新 CLI 交接**：<br>1. 组装预算内上下文包（若有覆盖前序轮次的明文 `CompactionCheckpoint`，取「Turn #1 + 最新明文摘要 + 摘要之后的最近完整轮次」；若无或前序为加密压缩，则从本地明文账本按 `selectHandoffTurns` 取「Turn #1 + 最新至最旧完整轮次」）；<br>2. 自动挂载 `ledger-mcp`（提供 `ledger_read`、`ledger_search`、`ledger_read_blob`）；<br>3. 若 `R` 支持 `injectHistory`（如 `codex`），调 `injectHistory` 直接写进原生 `.jsonl` 后干净发本轮消息；否则仅在本轮幕后包一层 `<sidera_conversation_handoff>` 发送（`ledger.jsonl` 仍只记用户干净原文）。 |
| `T > 0` | 存在，且 `syncedThroughTurn === K < T`（曾用过 `R`，切去别家聊了 `#K+1..#T` 后**切回 `R`**） | **老 CLI 增量差集接力（Delta Resume）**：<br>1. `openSession({ resume: nativeSessionId })` 原地唤醒停在第 `K` 轮的原生会话；<br>2. **仅提取 `#K+1 .. #T` 这 `T - K` 轮差集**，在本轮幕后以 `<sidera_conversation_delta from_turn="K+1" to_turn="T">` 补喂给 `R`（同时挂载 `ledger-mcp` 备查），第 `T+1` 轮完成后游标直接推进至 `syncedThroughTurn = T + 1`！ |

### 2.4 `dsh` 式三阶段平权插件契约（`AgentPlugin`）

```ts
export interface AgentPlugin {
  readonly id: string;
  /** 阶段 1：底层 CLI 会话打开/重开前 —— 贡献静态 appendSystemPrompt、内置本地 MCP、技能、关闭原厂 autoMemory 或设置原厂压缩参数 */
  onBeforeMount?(ctx: BeforeMountPluginContext): void | Promise<void>;
  /** 阶段 2：单轮用户消息发往底层 CLI 前 —— 仅做幕后发送文本/图片转换，不污染账本中的干净 userText */
  onBeforePrompt?(ctx: BeforePromptPluginContext): PromptEnvelope | void | Promise<PromptEnvelope | void>;
  /** 阶段 3：单轮结束落账后 —— 读取 usage/contextUsage/checkpoint，执行水位自动压缩或异步记忆抽取 */
  onAfterTurn?(ctx: AfterTurnPluginContext): void | Promise<void>;
  /** 会话关闭清理（如关闭插件启动的本地临时 MCP Server） */
  onDispose?(): void | Promise<void>;
}
```

---

## 3. 分批开发计划与简单 GUI 真机验收方案

为保证实现质量与单批可审性，Stage 2 拆为 **2 个核心代码批次 + 1 个仓外轻量验证 GUI 实机验收**：

1. **Batch `L2-A`（装备库 + 权威公共账本 + 会话微内核 + `FakeRuntime` 全套单测）**：
   - 落地 `contracts/`、`adapters/{sidera-runtime,fake-runtime,fs-session-store,secret-store}.ts`、`assets/{skill-registry,mcp-registry,mcp-probe,profile-registry}.ts`、`ledger/`、`core/{workspace,agent-session,input-queue}.ts`；
   - 保证 `packages/runtime` **`0 diff`**，通过构建、边界门禁、纯内存 `FakeRuntime` 单元套件与 `@sidera/agent` 独立 `npm pack` 验证。
2. **Batch `L2-B`（跨 CLI 差集交接引擎 + 内置查账 MCP + 四大平权插件）**：
   - 落地 `handoff/{handoff-planner,ledger-mcp-server}.ts` 与 `plugins/{compaction,ask-user,attachments,memory-basic}/`；
   - 完整闭环 `A -> B`（含 `codex` 原生 `injectHistory` 与其他 CLI 首轮幕后交接信封 + `ledger_read` 翻查早期隐藏细节）、`A -> B -> A` 老会话 `resume` 差集补喂、`75%` 水位自动 `compact` 明文检查点落盘、`ask_user` 结构化提问回调、`@file#L1-L20` 安全快照引用。
3. **Stage 2 终验：轻量级独立验证 GUI 页面（`l2-verify-gui`，放在 `packages/agent` 包外！）**：
   - 为严格守住 `@sidera/agent` 自身 100% 纯无头（0 HTTP / 0 前端依赖），验证 GUI 作为独立消费脚本/单页应用放在证据验证目录（仅 `import` 打包后的 `@sidera/agent` + `@sidera/runtime`），起一个本地临时端口并在真实浏览器（`ego-browser` + 可供用户直接打开试用）验证 5 项端到端可视化体验：
     1. **运行时与装备配置栏**：展示本机已装 CLI 探测/登录/额度状态，勾选共享单份技能、测试 MCP 探针连通性、切换角色预设与只读/全权模式；
     2. **单智能体实时流式对话 + 排队/插话 + `ask_user` 选择题卡片交互**；
     3. **对话中途一键热切 CLI（如 `Antigravity -> Codex -> Pi/OpenCode -> 切回 Antigravity`）**：界面对话流连续不刷新、轮次号连续递增，新 CLI 通过交接包与 `ledger_read` MCP 准确答出早期轮次细节，切回原 CLI 走 `Delta Resume` 只补差集；
     4. **账本与游标透视抽屉**：在页面侧栏实时可视化展示 `ledger.jsonl` 干净记录、`blobs/` 归档、`nativeCursors` 各 CLI 同步轮次号以及手动/自动触发 `compact` 后的 `CompactionCheckpoint` 摘要卡片！
