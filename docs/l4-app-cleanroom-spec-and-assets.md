# Stage 4 / L4 `@sidera/server` & `@sidera/web` 净室架构规范与可复用资产包

- **适用范围**：Stage 4（`L4` 顶层应用与工作台层：`apps/server` + `apps/web`）
- **下层三重冻结红线（`0 diff` 硬门禁，由 `scripts/check-boundaries.mjs` 强制校验）**：
  - `L1 @sidera/runtime` (`packages/runtime`) 锁定于 `5d559193dc4f8ebe5fadde42cb494f36d727b06e`
  - `L2 @sidera/agent` (`packages/agent`) 锁定于 `4bfd0cf182e75bd9ceae3ea7f274d061b92d8f3e`
  - `L3 @sidera/orchestration` (`packages/orchestration`) 锁定于 `91c36a8aec72f79e9b2074f3291952f0c4869dd8`
- **净室铁律**：严禁读取、搜索或复制主工作树 `/Users/aitejiu/sidera/{packages,apps,ui-redesign}` 下的任何旧源码文件。所有经主控审定可复用的视觉设计令牌、12 枚像素角色头像、图标、二维码纯算法规范与远程配对安全模型均已完整提炼至本文档与 `docs/assets/l4-ui/`。

---

## 1. 核心架构决策：唯一装配根 + 按业务域直连归属层（Domain-Scoped Layer Access）

### 1.1 为什么采用「按业务域直连」而非「全封闭透传」？
- **`L1`、`L2`、`L3` 是三个严格单向依赖的无头 SDK 包**：`L2` 通过窄端口 `RuntimePort` 消费 `L1`；`L3` 通过窄端口 `ActorPort` 消费 `L2` 且严禁跨层碰 `L1`。
- **`L4`（`apps/server`）是整个产品的唯一装配根（Composition Root）与多域工作台宿主**：
  - 在 `apps/server/src/composition.ts` 中创建**唯一共享**的 `hostEnv` 与 `L1 RuntimeEngine`，注入 `createSideraRuntimeAdapter(runtimeEngine)` 构造 `L2 AgentWorkspace`（默认挂载 `createCompactionPlugin()`、`createAskUserPlugin()`、`createAttachmentsPlugin()`，且内置 `handoff: true`），再通过 `createL2ActorHost({ workspace })` 注入构造 `L3 OrchestrationHub`。
  - 各业务域模块**仅直连自身业务所属的那一层**，既杜绝 `L2` 沦为运行时运维的浅透传二传手（Pass-Through Anti-Pattern），又通过 `scripts/check-boundaries.mjs` 防止任何对话或任务模块绕过 `L2` 调 `L1.openSession`：

| L4 模块路径 | 唯一允许导入的下层包 | `check-boundaries.mjs` 强制禁令 |
| :--- | :--- | :--- |
| `apps/server/src/composition.ts` | `@sidera/runtime`、`@sidera/agent`、`@sidera/orchestration` | 仅做依赖实例化与窄桥接装配，不写 HTTP 路由 |
| `apps/server/src/modules/runtimes/**` | **仅 `@sidera/runtime` (`L1`)** | **严禁调用 `.openSession(`**；严禁导入 `@sidera/agent` 或 `@sidera/orchestration` |
| `apps/server/src/modules/{chats,roles,skills,connections}/**` | **仅 `@sidera/agent` (`L2`)** | 严禁导入 `@sidera/runtime` 或 `@sidera/orchestration` |
| `apps/server/src/modules/task-space/**` | **`@sidera/orchestration` (`L3`) + `@sidera/agent` (`L2`)** | 严禁导入 `@sidera/runtime` |
| `apps/server/src/modules/{remote-access,workspace-drawer}/**` | **0 下层 `@sidera/*` 依赖**（纯 L4 外围宿主能力） | 严禁导入 `@sidera/runtime`、`@sidera/agent`、`@sidera/orchestration` |
| `apps/server/src/modules/<modA>/**` | 仅自身目录与 `src/shared/**` | **兄弟模块间严禁互相 `import`** |
| `apps/web/src/**` | 仅前端纯类型 DTO 与 `src/shared/**` | **严禁导入任何 `@sidera/{runtime,agent,orchestration}`**；**`src/panels/<panelA>` 与 `<panelB>` 兄弟面板间严禁互相 `import`** |

### 1.2 零原生 C++ 编译存储（0 `better-sqlite3`）
- 全栈保持 100% 纯 TypeScript / Node 原生运行，不引入 `better-sqlite3`。
- `L2` 与 `L3` 已各自管理 `${dataDir}/agent/` 与 `${dataDir}/orchestration/` 下的 `0700` 目录与 `0600` 原子文件；
- `L4` 自有配置与索引统一存放在 `${dataDir}/l4/`（目录 `0700`、文件 `0600`、`tmp + rename` 原子写入）：
  - `runtime-settings.json`：用户登记的各 CLI 自定义二进制路径覆盖表 `binaryPaths: Record<string, string>`；
  - `chat-index.json`：单聊展示扩展元数据（自定义标题 `title`、`archived`、`pinned`、`lastRuntimeSwitchNotice`）；
  - `task-spaces.json`：按项目工作目录（`projectPath`）组织的任务空间索引与绑定的 L3 `runId` / 标题 / 归档状态；
  - `remote-access.json`：远程访问开关、机器标签、一次性配对码哈希记录与已授权远端设备会话哈希记录。

---

## 2. 分批实施规划（`L4-A` 后端宿主 -> `L4-B` 模块化前端工作台）

### Batch `L4-A`：`apps/server`（`@sidera/server`）—— 装配根与 8 大按域隔离后端模块
- **依赖选型**：`fastify@5.12.8`、`@fastify/static@8.3.0`（均已在本机缓存中验证兼容 Node 24 ESM），外加 workspace 依赖 `@sidera/runtime`、`@sidera/agent`、`@sidera/orchestration`。
- **精确目录结构**：
  ```text
  apps/server/
  ├── package.json
  ├── tsconfig.json
  ├── src/
  │   ├── index.ts                          # 导出 createSideraServer, SideraServerOptions, SideraServerInstance
  │   ├── main.ts                           # CLI 启动入口（支持 --host / --port / --data-dir / --web-dist）
  │   ├── composition.ts                    # 唯一装配根（L1 -> L2 -> L3 + L4 Store + AskUser 挂钩桥）
  │   ├── app.ts                            # Fastify 实例、RemoteAccess onRequest 鉴权守卫、SPA 静态回退与全局错误规范化
  │   ├── shared/
  │   │   ├── atomic-json.ts                # 0700/0600 原子 JSON 读写工具
  │   │   ├── http-errors.ts                # 统一 JSON 错误映射（400/401/403/404/409/429/500）
  │   │   └── sse.ts                        # 标准 SSE 帧写入、心跳保活与断连清理工具
  │   └── modules/                          # 【8 个兄弟隔离业务模块 —— 严禁互相 import】
  │       ├── runtimes/                     # 直连 L1：CLI 列表/探测/自定义二进制路径/登录态/模型/配额/手动检查 OAR+CLI 更新
  │       ├── roles/                        # 直连 L2 profiles：12 角色预设种子、CRUD、L1 能力兼容性校验
  │       ├── skills/                       # 直连 L2 skills：统一技能库 CRUD、SKILL.md 读取/编辑、本机技能扫描与一键导入
  │       ├── connections/                  # 直连 L2 mcps + secretStore：MCP CRUD、探针握手测试、本机 MCP 发现导入、只写密钥管理
  │       ├── chats/                        # 直连 L2 sessions：会话 CRUD、流式发送/排队/撤回/插话/中断/压缩、跨 CLI 无损切换、ask_user 回答、账本检索与 SSE 事件流
  │       ├── task-space/                   # 直连 L3 OrchestrationHub (+ L2 profiles 只读校验)：项目任务空间 CRUD、席位池配置、需求/任务 DAG、Worktree 隔离派发、一键派发只读审查、Worktree Diff 查看、DecisionGate 拍板与 SSE 事件流（不含圆桌频道 UI 路由）
  │       ├── workspace-drawer/             # 纯 L4：绑定工作目录安全文件树浏览、文本/图片安全预览（防软链越界）、Git 分支/变更列表/单文件 Diff
  │       └── remote-access/                # 纯 L4：手机扫码/6 位短码配对、本机 Loopback 业主门禁、HttpOnly 会话 Cookie 鉴权、局域网/Tailscale 地址发现、设备吊销
  └── test/                                 # 覆盖全部 8 个模块、按域边界、跨 CLI 切换、TaskSpace 协同与远程扫码安全门禁的白盒/集成测试
  ```

### Batch `L4-B`：`apps/web`（`@sidera/web`）—— 双主题工作台外壳与 7 大兄弟隔离面板
- **依赖选型**：`react@19.3.1`、`react-dom@19.3.1`、`lucide-react@1.74.0`、`react-markdown@10.1.0`、`remark-gfm@4.0.1`；构建与单测开发依赖 `vite@7.3.8`、`@vitejs/plugin-react@5.2.0`、`@testing-library/react`、`jsdom`。
- **静态资源落地**：构建前将 `docs/assets/l4-ui/{avatars,icons,manifest.webmanifest}` 放入 `apps/web/public/`，由 `apps/server` 在生产模式下同源托管。
- **精确目录结构**：
  ```text
  apps/web/
  ├── index.html
  ├── package.json
  ├── tsconfig.json
  ├── vite.config.ts
  ├── public/
  │   ├── manifest.webmanifest
  │   ├── avatars/                          # 12 枚魔导像素角色头像 PNG
  │   └── icons/                            # sidera-icon.svg, icon-192.png, icon-512.png
  ├── src/
  │   ├── main.tsx
  │   ├── styles/                           # 全局双主题设计令牌与响应式样式（严格满足 WCAG AA 对比度与内缩 2px focus-visible）
  │   ├── shared/                           # 纯前端公共组件与工具：api/SSE 客户端、Modal/ConfirmHost/Pick（严禁原生 select/confirm/alert）、Avatar、BrandBadge、Tabs、SearchBox、Notice、qr.ts（零依赖二维码 SVG 编码器）
  │   ├── shell/                            # WorkbenchShell（左侧导航轨 Switcher、二级列表栏 Shelf、Cmd/Ctrl+K 命令面板、外观/阅读宽度弹出框、远端未配对拦截门禁）
  │   └── panels/                           # 【7 个兄弟隔离功能面板 —— 严禁互相 import，0 Node SDK 导入！】
  │       ├── chats/                        # 单聊流式消息流、中途切 CLI 选择器与无损交接胶囊、排队气泡与撤回、ask_user 交互卡片、@file 补全与右侧文件树/Git Diff 抽屉
  │       ├── task-space/                   # 项目任务空间看板（待推进/进行中/待审查/需我拍板/已完成）、席位池与角色映射、新建/派发任务（共享或 Git Worktree 隔离）、一键派发只读审查、Worktree Diff 抽屉与 DecisionGate 拍板卡片（不含圆桌频道插槽）
  │       ├── roles/                        # 智能体角色管理（12 像素头像选择器、系统提示词、挂载技能/MCP 多选开关、权限模式、默认 CLI/模型与兼容性诊断）
  │       ├── runtimes/                     # 本机 CLI 运行时总览与详情（安装状态、能力矩阵、自定义二进制路径、登录态/模型列表/订阅配额、顶栏显式「检查 OAR 驱动与 CLI 更新」按钮）
  │       ├── connections/                  # 连接与凭据（MCP 服务登记、stdio/HTTP 参数与 Secret 引用绑定、本机 MCP 一键扫描导入、实时握手与工具列表探针、只写密钥保险箱）
  │       ├── skills/                       # 技能库（单源 SKILL.md 列表、在线新建/编辑/删除、本机野生技能一键扫描与勾选导入）
  │       └── remote-access/                # 侧栏底部「手机远程连接」按钮与弹窗（开关远程访问、局域网/Tailscale 可选地址、零网络纯本地 SVG 二维码 + 6 位短码 + 倒计时、已连接设备列表与一键吊销）+ 手机端扫码认领页
  └── test/                                 # 组件与多面板交互单测（含无原生 select/alert、跨 CLI 切换不刷屏、扫码配对门禁等）
  ```

---

## 3. L4-A 服务端核心接口契约（`apps/server`）

所有 JSON 接口统一返回 `cache-control: no-store`（静态资源除外）；错误响应统一为 `{ error: string, message: string }` 并带语义化 HTTP 状态码（`400` 参数校验失败、`401` 远端未配对、`403` 越权或仅限本机业主操作、`404` 资源不存在、`409` 租约/状态冲突、`429` 配对码防爆破限流）。

### 3.1 `composition.ts` 关键装配细节
1. **共享环境变量与自定义二进制路径联动**：
   - `composition.ts` 维护一份受控的 `runtimeHostEnv: NodeJS.ProcessEnv = { ...process.env, ...options.hostEnv }`；
   - 启动时从 `${dataDir}/l4/runtime-settings.json` 读取持久化的 `binaryPaths: Record<RuntimeId, string>`：
     - 若对应 CLI 的 `descriptor`（或内置方言）声明了 `binaryOverrideEnv`（如 `OAR_<CLI>_BIN` 等），同步写入 `runtimeHostEnv[binaryOverrideEnv] = customPath`；
     - 同时在 `${dataDir}/l4/bin-shims/`（`0700`）下为每个自定义 `runtimeId -> executablePath` 维护指向目标可执行文件的同名符号链接（例如 `codex -> /custom/path/codex`），并将 `${dataDir}/l4/bin-shims` 置于 `runtimeHostEnv.PATH` 最前端！这样无论底层驱动查环境变量还是扫 `PATH`，`L1`、`L2`、`L3` 全链路零改动立即生效。
2. **智能体角色预设种子（首次启动初始化）**：
   - 若 `workspace.profiles.listProfiles()` 仅含 L2 默认极简预设，首次启动自动补齐本文档第 4.2 节的核心角色预设（`manager` 项目总管、`coder` 全栈开发、`reviewer` 代码审查［`permissions.mode: 'read-only'`］、`qa` 测试验证、`designer` UI 设计、`assistant` 日常助手，均带 `pixel:<key>` 头像；已存在用户修改过的同 ID 角色则绝不覆盖）。
3. **`AskUser` 实时交互挂钩（窄端口注入 `chats` 模块）**：
   - `composition.ts` 创建 `PendingAskUserBroker`，在实例化 `createAgentWorkspace` 时挂载 `createAskUserPlugin({ onQuestion: (req) => askBroker.waitForAnswer(req) })`（或按会话上下文关联）；当 Agent 调用 `ask_user` MCP 工具时，`chats` 模块立即向该会话 SSE 流推送 `{ kind: 'ask_user_requested', requestId, sessionId, questions }`，前端提交 `POST /api/chats/:sessionId/ask-user/:requestId` 后解除挂起将用户答案返回给 Agent 当前回合！

### 3.2 各域 HTTP / SSE 路由清单

#### A. 运行时运维模块（`modules/runtimes`，直连 `L1`，禁 `.openSession(`）
- `GET /api/runtimes`：返回所有 `listDescriptors()` + 最近一次探测结果（或按需首次 `probeAll()`）+ 当前生效的自定义二进制路径覆盖。
- `POST /api/runtimes/probe`：触发 `probeAll()`（或指定 `{ runtimeId }` 触发 `probe(runtimeId)`）并返回最新安装路径、版本与能力矩阵。
- `PUT /api/runtimes/:runtimeId/binary-path`（**仅限 `local_loopback` 本机业主**）：校验可执行文件存在且可执行（传 `null` 或空串则清除自定义覆盖），更新 `runtime-settings.json` 与 `bin-shims/` 并重新 `probe(runtimeId)`。
- `GET /api/runtimes/:runtimeId/auth`：调 `runtimeEngine.authStatus(runtimeId)`。
- `GET /api/runtimes/:runtimeId/models`：调 `runtimeEngine.listModels(runtimeId)`。
- `GET /api/runtimes/:runtimeId/usage`：调 `runtimeEngine.accountUsage(runtimeId)`。
- `POST /api/runtimes/check-updates`（**按需手动按钮触发，绝不后台静默自升级**）：
  1. 通过可注入的 `OarVersionCheckerPort` 读取当前已安装的 `@botiverse/oar` 版本（从 `node_modules/@botiverse/oar/package.json` 纯 JSON 文件读取，**绝不 `import '@botiverse/oar'`**）并查询 npm registry `https://registry.npmjs.org/@botiverse/oar/latest`（默认 4s 超时，断网时优雅降级返回 `{ installedVersion, latestVersion: null, updateAvailable: false, checkError }`）；
  2. 对所有已安装的 CLI 并行调用 `runtimeEngine.checkUpdate(runtimeId)`；
  3. 汇总返回 `{ checkedAt, oarDriver: { packageName: '@botiverse/oar', installedVersion, latestVersion, updateAvailable, error? }, runtimes: Record<RuntimeId, RuntimeUpdateInfo | null> }`。

#### B. 智能体角色模块（`modules/roles`，直连 `L2`）
- `GET /api/roles`：返回 `workspace.profiles.listProfiles()` 及 12 枚可用像素头像清单。
- `POST /api/roles` / `PUT /api/roles/:id`：创建或更新 `AgentProfile`；若指定了 `preferredRuntimeId`，同步返回 `workspace.profiles.validateForRuntime(profile, descriptor)` 的兼容性诊断结果 `compatibility`。
- `DELETE /api/roles/:id`：删除非内置锁定的角色配置。
- `POST /api/roles/validate`：传入草稿 `AgentProfile` 与 `runtimeId`，返回静态能力兼容性校验详情（例如某 CLI 不支持某项配置时提前提示）。

#### C. 技能库模块（`modules/skills`，直连 `L2`）
- `GET /api/skills`：列出 `workspace.skills.listSkills()`。
- `GET /api/skills/:slug`：读取该技能元数据与物理目录下的 `SKILL.md` 正文。
- `POST /api/skills` / `PUT /api/skills/:slug`：调用 `workspace.skills.upsertSkill({ slug, files: { 'SKILL.md': content, ... } })`（复用 L2 YAML frontmatter 校验，单份物理存储零角色冗余拷贝）。
- `DELETE /api/skills/:slug`：移除技能。
- `GET /api/skills-host/discover`：调用 `workspace.skills.discoverHostSkills()` 按需扫描宿主机野生技能目录。
- `POST /api/skills-host/import`（**仅限 `local_loopback`**）：按 `{ sourceDirs: string[] }` 批量调用 `workspace.skills.importHostSkill(dir)` 导入至统一技能仓。

#### D. 连接与凭据模块（`modules/connections`，直连 `L2`）
- `GET /api/connections/mcps`：列出 `workspace.mcps.listServers()`（其中的 `secret` 类型仅返回 `{ kind: 'secret', secretKey }` 引用名，**绝不回传任何密钥明文**）。
- `POST /api/connections/mcps` / `PUT /api/connections/mcps/:name` / `DELETE /api/connections/mcps/:name`：增删改 MCP 服务定义。
- `POST /api/connections/mcps/probe`：调用 `workspace.mcps.probeServer(nameOrDraft, { secretStore: workspace.secretStore, timeoutMs })` 执行真实 stdio / Streamable HTTP 握手并返回工具列表与耗时。
- `GET /api/connections/mcps-host/discover`：调用 `workspace.mcps.discoverHostMcpServers()` 发现本机外部工具已配好的 MCP（敏感字段自动列出 `sensitiveKeys` 供绑定保险箱）。
- `GET /api/connections/secrets`：列出已存入 `secretStore` 的 key 名称索引（仅 key 名与更新时间，**0 明文读取接口**）。
- `PUT /api/connections/secrets/:key` / `DELETE /api/connections/secrets/:key`（**仅限 `local_loopback`**）：只写保存或删除 `AES-256-GCM` `0600` 密钥。

#### E. 单聊与跨 CLI 接力模块（`modules/chats`，直连 `L2`）
- `GET /api/chats`：合并 `workspace.listSessions()` 与 `chat-index.json`（标题、置顶、归档、当前状态 `idle | running`、当前 `runtimeId`、`profileId`、`model`、`turnCount`）。
- `POST /api/chats`：新建会话（`{ cwd, profileId, runtimeId?, model?, effort?, title? }`）；若 `cwd` 未传则默认服务器 `defaultWorkspaceCwd`。
- `GET /api/chats/:id`：返回会话状态、完整 `readLedger()` 公共账本条目、当前排队队列 `queuedInputs` 与挂起中的 `pendingAskUser`（如有）。
- `PATCH /api/chats/:id`：更新标题、`archived`、`pinned` 或切换 `profileId`（`session.setProfile(profileId)`）。
- `DELETE /api/chats/:id`：销毁会话并清理账本。
- `POST /api/chats/:id/messages`：
  - 若当前会话 `idle`：异步启动 `session.send({ text, attachments }, { images })`，立即返回 `202 { mode: 'started', inputId }`，全过程增量事件通过 `GET /api/chats/:id/events` SSE 实时推送；
  - 若当前会话 `running` 且 `deliveryMode === 'steer'`：调用 `session.steer(text)`；
  - 若当前会话 `running`（默认排队）：调用 `session.enqueue({ text, attachments })`，返回 `202 { mode: 'queued', queued: QueuedAgentInput }`！
- `DELETE /api/chats/:id/queue/:queueId`：撤回排队中的消息 `session.withdraw(queueId)`。
- `POST /api/chats/:id/interrupt`：中断当前运行回合 `session.interrupt()`。
- `POST /api/chats/:id/switch-runtime`：调用 `session.switchRuntime(newRuntimeId, { model, effort })`。
  - **关键产品体验保障**：切换后 `sessionId`、`turnCount` 与前端历史消息列表 **100% 保持原位连续，绝不刷屏或重置轮次号**；同时查询新 `runtimeId` 的 `supportsHistoryInjection` 能力，在响应中返回 `{ state, handoffStrategy: 'native_inject_or_delta' | 'budgeted_envelope' }`，供前端显示非打扰的轻量浮动提示（如支持原生注入/回切差集，或将通过预算账本信封 + 只读查账 MCP 接力）。
- `POST /api/chats/:id/compact`：手动触发 `session.compact({ customPrompt })` 并落盘明文 `CompactionCheckpoint`。
- `GET /api/chats/:id/ledger/search?q=...` & `GET /api/chats/:id/blobs/:blobId`：全文搜索账本与查看超长工具输出原文。
- `POST /api/chats/:id/ask-user/:requestId`：提交结构化问题答案 `{ answers }` 唤醒挂起回合。
- `GET /api/chats/:id/events`（SSE 流）：实时推送该会话的所有 `AgentSessionEvent` + `ask_user_requested` / `ask_user_resolved` + `turn_error` 事件（支持 `?afterSeq=` 断线续订）。

#### F. 任务空间协同模块（`modules/task-space`，直连 `L3` + `L2` 角色目录，**不含圆桌频道路由**）
- `GET /api/task-spaces` / `POST /api/task-spaces`：按项目工作目录 `projectPath` 列出或创建任务空间（底层对应 `orchestrationHub.createRun({ objective, defaultCwd: projectPath })` 并登记到 `task-spaces.json`）。
- `GET /api/task-spaces/:spaceId`：返回任务空间完整看板快照：
  - `runState`（目标、运行态）、`seats`（席位池及关联的 L2 `profileId`/`avatar`/`runtimeId`/`onHold`）、`tasks`（含 DAG 前置就绪态 `ready`、乐观锁 `revision`、当前租约、最新提交分支/Worktree/Diff 摘要）、`dispatches`、`worktreeLeases`、`gates`（待人工拍板的 `DecisionGate` 列表）、`blackboard`（需求方案共享键值黑板）。
- `POST /api/task-spaces/:spaceId/seats` / `PATCH /api/task-spaces/:spaceId/seats/:seatId`：从 L2 角色配置添加/调整项目协同席位（如 `项目总管`、`全栈开发`、`代码审查`［强制 `permissions.mode: 'read-only'`］、`测试验证`），支持 `onHold` 暂停/恢复唤醒。
- `POST /api/task-spaces/:spaceId/tasks` / `PATCH /api/task-spaces/:spaceId/tasks/:taskId`：创建任务卡片（支持 `dependsOn` 前置任务依赖、验收说明 `description`）或更新状态/重开任务。
- `POST /api/task-spaces/:spaceId/tasks/:taskId/dispatch`：调用 `run.assignAndWakeTask({ taskId, seatId, baseDir: projectPath, isolation: 'worktree' | 'shared', branchName })` 异步派发席位执行（当要求 `'worktree'` 时由 L3 自动创建隔离 Git Worktree 并锁定排他写租约，建不出则 Fail-Closed 报错）。
- `POST /api/task-spaces/:spaceId/tasks/:taskId/dispatch-review`：便捷动作——在已完成编码（`in_review` 且保留了 `worktree`）的任务上，向指定的只读审查席位（`read-only`）发送审查唤醒请求（由 L3 自动将该审查席位 `cwd` 指向任务的隔离 Worktree 目录做零污染独立审查）。
- `GET /api/task-spaces/:spaceId/tasks/:taskId/diff`：读取该任务关联 Git Worktree 的变更统计与 Unified Diff（供人类在拍板合入前审阅代码）。
- `POST /api/task-spaces/:spaceId/gates` / `POST /api/task-spaces/:spaceId/gates/:gateId/resolve`：打开或拍板解决人工决策门禁 `DecisionGate`（`approved` / `rejected` + `resolutionNote`），驱动 L3 事件唤醒下游席位。
- `PUT /api/task-spaces/:spaceId/blackboard/:key`：读写项目/需求共享方案黑板。
- `GET /api/task-spaces/:spaceId/events`（SSE 流）：实时推送 L3 `OrchestrationEvent`（支持 `?afterSeq=`）。

#### G. 工作区文件与 Git 抽屉模块（`modules/workspace-drawer`，纯 `L4` 0 下层依赖）
- **安全边界**：仅允许访问已存在于当前活跃会话 `cwd` 或已登记 `task-space` `projectPath`（及受管 `worktreesRoot` 下子目录）内的路径！每次读取前使用 `fs.realpathSync` 校验解析后的真实路径严格位于授权根目录之内（防 `..` 路径穿越与符号链接逃逸）；自动跳过 `.git`、`node_modules`、`dist` 等重目录展开，单文件预览限制 `<= 256 KB` UTF-8 文本（二进制文件返回明确元数据提示）。
- `GET /api/workspace/tree?root=...&path=...`：列出单层目录条目（名称、相对路径、文件/目录、`ignoredOrHeavy`）。
- `GET /api/workspace/file?root=...&path=...`：安全读取文本文件内容与行数。
- `GET /api/workspace/git-status?root=...`：无污染 Git 调用（加 `-c core.fsmonitor=false -c gc.auto=0` 与干净环境变量）读取当前分支名、脏文件列表（`M/A/D/?`）与变更统计。
- `GET /api/workspace/git-diff?root=...&path=...`：读取工作区或指定单文件的 Unified Diff（含未追踪文本文件行预览）。

#### H. 手机扫码远程访问模块（`modules/remote-access`，纯 `L4` 0 下层依赖）
- **核心安全边界（继承自成熟远程配对模型）**：
  1. **严防代理头伪造本机身份**：分类请求来源时，仅当底层 TCP `socket.remoteAddress` 为本机回环（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`）**且请求不含任何反向代理转发头**（`forwarded`、`x-forwarded-for`、`x-forwarded-host`、`x-forwarded-proto`、`x-real-ip`、`cf-connecting-ip`、`true-client-ip`）时，才判定为 `authMode: 'local_loopback'`（本机业主免配对直通）；任何带转发头或来自局域网/Tailscale IP 的请求一律走远端设备鉴权！
  2. **全局 `onRequest` 访问守卫**：
     - 对远端请求，除静态外壳资源（`/`、`/index.html`、`/assets/*`、`/avatars/*`、`/icons/*`、`/manifest.webmanifest`）以及配对状态/认领接口（`GET /api/remote/status`、`POST /api/remote/pairings/claim`）外，其余所有 `/api/*` 请求必须同时满足：`remoteEnabled === true` **且** 携带有效 `HttpOnly; SameSite=Lax; Path=/` 会话 Cookie `sidera_remote_session`（HTTPS 下自动加 `Secure`）；否则返回 `401/403`。
     - 高危宿主机管理动作（开关远程访问、生成配对码、修改 CLI 二进制路径、写入 Secret、导入宿主机野生技能）**仅允许 `local_loopback` 调用**，已配对手机端也仅拥有对话与任务空间操作权限而不能反改宿主机可执行路径。
  3. **一次性配对码与防爆破**：
     - `POST /api/remote/pairings`（仅 `local_loopback`）：生成高熵 `pairingToken`（用于扫码 URL `http://<lanOrTailscaleHost>:<port>/?pair=<pairingToken>`）+ 易输入的 6 位大写字母数字短码 `code`（剔除易混淆字符 `0/O/1/I`），默认有效期 `300s`（`60s..900s`），落盘**仅存 `SHA-256` 哈希**；
     - `POST /api/remote/pairings/claim`：支持 `{ token }`（扫码直领）或 `{ code, deviceLabel? }`（手动输 6 位短码）；使用 `crypto.timingSafeEqual` 比对哈希；按客户端 IP 限流（60s 窗口最多 8 次尝试，单配对码累计输错 5 次立即作废销毁，返回 `429`）；认领成功后签发 `30` 天有效期高熵 `sessionToken`（服务端仅存 `SHA-256` 哈希 + 设备 UA 摘要 + `lastSeenAt`）并通过 `Set-Cookie: sidera_remote_session=...` 种入浏览器。
  4. **本机可达地址自动探测**：
     - `GET /api/remote/status`：通过 `os.networkInterfaces()` 自动枚举宿主机局域网 IPv4（如 `192.168.x.x` / `10.x.x.x` / `172.16-31.x.x`）与 Tailscale 网段（`100.64.0.0/10` CGNAT / `utun*`），标注 `kind: 'lan' | 'tailscale'`，供桌面端弹窗一键切换生成对应二维码。
  5. **设备管理与登出**：
     - `PATCH /api/remote/settings`（仅 `local_loopback`）：开关 `remoteEnabled`、修改 `machineLabel`；
     - `DELETE /api/remote/devices/:deviceId`（`local_loopback` 可吊销任意设备）与 `POST /api/remote/logout`（远端设备主动退出清除 Cookie）。

---

## 4. 可复用视觉、算法与角色预设资产清单（供 `L4-A` / `L4-B` 直接采用）

### 4.1 双主题视觉设计令牌（WCAG AA 对比度已核验）
```css
:root {
  color-scheme: light;
  --paper: #fdfcfb;
  --panel: #ffffff;
  --nav: #f2f2f3;
  --soft: #f5f5f6;
  --hover: #eaeaec;
  --text: #242427;
  --sub: #5c5c66;       /* 确保对 --paper / --nav 对比度 >= 5.8:1 (WCAG AA) */
  --edge: #e5e4e4;
  --ink: #26262a;
  --accent: #465bb3;
  --wash: #e9edfa;
  --ok: #287549;
  --bad: #be4049;
  --warn: #9a5b13;
  --lift: 0 12px 45px #25232817, 0 2px 8px #2523280d;
}
.dark {
  color-scheme: dark;
  --paper: #16171b;
  --panel: #1e2025;
  --nav: #121316;
  --soft: #212328;
  --hover: #2c2e35;
  --text: #eeeef0;
  --sub: #aaaab4;       /* 确保对 --paper / --nav 对比度 >= 7.0:1 (WCAG AA) */
  --edge: #303137;
  --ink: #efeff2;
  --accent: #a7b7ff;
  --wash: #2b324a;
  --ok: #83d6a1;
  --bad: #fe999c;
  --warn: #f4c174;
  --lift: 0 10px 38px #00000055;
}
/* 统一内缩键盘焦环，防止 overflow 容器裁切任一边 */
:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
```

### 4.2 12 枚像素角色头像与默认种子角色映射
已存放于 `docs/assets/l4-ui/avatars/<key>.png`（`L4-B` 复制到 `apps/web/public/avatars/<key>.png`），角色 `avatar` 字段存 `'pixel:<key>'`：
1. `pixel:manager` — **项目总管**（统筹任务空间、拆解任务 DAG、把控合入门禁）
2. `pixel:marshal` — **调度指挥**（多线推进与节奏协调）
3. `pixel:coder` — **全栈开发**（在隔离 Worktree 内实现代码与同步白盒测试）
4. `pixel:architect` — **系统架构**（模块边界与技术方案设计）
5. `pixel:reviewer` — **代码审查**（默认 `permissions.mode: 'read-only'`，独立白盒合同与耦合消融审查）
6. `pixel:detective` — **Bug 排查**（根因诊断与最小修复）
7. `pixel:qa` — **测试验证**（隔离环境端到端黑盒核验）
8. `pixel:designer` — **UI 设计**（多视口排版、双主题视觉与交互工学）
9. `pixel:devops` — **终端运维**（构建、脚本与运行环境诊断）
10. `pixel:security` — **安全审计**（鉴权、路径边界与密钥脱敏检查）
11. `pixel:researcher` — **技术调研**（一手文档与开源方案对标）
12. `pixel:assistant` — **日常助手**（通用问答、写作与轻量讨论）

### 4.3 真实机测已验证的 CLI 运行时注意事项（供 `L4` 默认值与 UI 提示使用）
1. **`antigravity` (`agy`)**：
   - 在隔离 `HOME` 下启动会话时必须显式传入具体模型名（例如 `'gemini-4-neon'`，若传 `null`/空模型其底层构造器会报 `plan model not specified`）；当用户选择 `antigravity` 且未手动指定模型时，`L4` 可从 `listModels('antigravity')` 首项或默认 `'gemini-4-neon'` 自动填充建议模型；
   - `antigravity` 自身守护进程需要写自身状态库，不适合在 macOS `sandbox-exec`（`permissions.mode: 'read-only'`）下充当只读席位；只读代码审查席位推荐优先引导绑定原生支持 `read-only` 的 `codex` 或兼容 OS 沙箱只读的 `pi` / `claude`。
2. **前端工程交互硬红线**：
   - **严禁使用原生 `<select>` 下拉框**（统一使用受控 `Pick` 浮层选择器，支持键盘上下键/Escape 关闭）；
   - **严禁使用原生 `window.confirm` / `window.alert` / `window.prompt`**（统一使用 `ConfirmHost` 模态确认框与非阻塞 `Notice` 吐司）；
   - **严禁 `transition: all`**（仅对 `background-color`、`color`、`border-color`、`opacity`、`transform` 做精确短过渡）；
   - **双视口零横向溢出**：桌面端（`1440×900` / `1280×840`）采用「左窄轨 `Switcher (58px)` + 二级列表栏 `Shelf (260px)` + 主画布 + 可折叠右侧文件/Diff 抽屉」；移动端窄屏（`390×844` / `<= 820px`）自动切换为底部导航栏或单列推页（列表页 <-> 详情页带返回按钮），`document.documentElement.scrollWidth <= window.innerWidth`。

### 4.4 零依赖纯本地二维码 SVG 编码器（`apps/web/src/shared/qr.ts`）
- 手机扫码弹窗必须**零外部 CDN 请求、零第三方重依赖**在浏览器本地直接生成标准 ISO/IEC 18004 Byte-mode（Version 1–10，纠错等级 L，支持最长 271 字节 UTF-8 配对链接，8 种掩码惩罚择优）`<svg shape-rendering="crispEdges">`，确保在断网局域网或纯内网环境下 100% 瞬时可扫。
