# Stage 4.2（`L4-V2`）全量工作台升级规范：项目总管协同、全 Tab 精巧交互、内嵌 PTY 终端与多机联邦快传

- **基线提交**：`cleanroom/v2 @ 090dae347ae86aceed1dd9216f72ce944408e4fd`（`157/157` 测试通过）
- **下三层硬冻结（`0 diff` 死门禁，由 `scripts/check-boundaries.mjs` 强制拦截）**：
  - `L1 @sidera/runtime` (`packages/runtime`) 锁定于 `5d559193dc4f8ebe5fadde42cb494f36d727b06e`
  - `L2 @sidera/agent` (`packages/agent`) 锁定于 `4bfd0cf182e75bd9ceae3ea7f274d061b92d8f3e`
  - `L3 @sidera/orchestration` (`packages/orchestration`) 锁定于 `91c36a8aec72f79e9b2074f3291952f0c4869dd8`
- **净室与高内聚低耦合红线**：
  - 严禁读取或拷贝主仓 `/Users/aitejiu/sidera/{packages,apps,ui-redesign}` 任何旧源码文件；
  - `apps/server/src/modules/<mod>` 兄弟模块间严禁互相 `import`；跨模块窄桥接统一在唯一装配根 `apps/server/src/composition.ts` 完成；
  - `modules/{remote-access,workspace-drawer,workspace-terminal,federation,peer-transfer,shares}/**` 属于纯 L4 外围深模块，强制 **`0` `@sidera/{runtime,agent,orchestration}` 导入**；
  - `apps/web/src/panels/<panel>` 兄弟面板间严禁互相 `import`，跨面板共享原语统一沉淀在 `apps/web/src/shared/**`，且大面板必须按单一职责拆分为清晰子文件；
  - 全站前端 **`0` 原生 `<select>`**、**`0` `window.alert/confirm/prompt`**、**`0` 外部 CDN/字体请求**、双主题 WCAG AA 对比度 `>= 4.5:1`、桌面（`1440×900`）与移动（`390×844`）`0px` 横向溢出。

---

## 1. 总体路线图（4 个正交有界批次）

| 批次 | 核心交付目标 | 主要影响路径 |
| :--- | :--- | :--- |
| **`L4-V2-A`** | **「你 ↔ 项目总管」多 Agent 协同扶正 + `Parallel Demand Space V2` + `sidera` 编排 CLI + 同分支多轮 Worktree 复用与一键捞回 + 2s 唤醒合并 & 打字信箱保护 + 对话分享与本机目录/应用发现后端** | `apps/server/src/{composition.ts,app.ts,cli-bin.ts,shared/*,modules/{chats,task-space,workspace-drawer,shares}/**}`、`apps/web/src/panels/task-space/**` |
| **`L4-V2-B`** | **「对话 Tab」主力级全量小设计回归 + 全局右键菜单 / 访达选目录 / `⌘K` 拼音速跳 + `Ctrl+\`` 内嵌工作区 PTY 交互终端（旁支功能 ①）** | `apps/server/src/modules/workspace-terminal/**`、`apps/web/src/{shared/**,shell/**,panels/chats/**}` |
| **`L4-V2-C`** | **四大工作室进阶小设计全量补齐（`智能体` 6 大协作职能模板与临时角色折叠 / `技能库` 4 渠道更新中心与一步挂载 / `连接` MCP 模板与记忆可视化 / `运行时` Magpie 用量费用趋势看板与持久批量更新）** | `apps/server/src/modules/{roles,skills,connections,runtimes}/**`、`apps/web/src/panels/{roles,skills,connections,runtimes}/**` |
| **`L4-V2-D`** | **多机联邦统一全景工作台（O(1) 动态机器视图 & 指纹安全资产分发）+ 原位单遍流式跨机快传与手机/桌面全格式大文件直传（旁支功能 ②：`federation + peer-transfer`）** | `apps/server/src/modules/{federation,peer-transfer}/**`、`apps/web/src/shared/{federation,peer-share}/**` 及各面板薄插槽 |

---

## 2. Batch `L4-V2-A` 详细架构与契约（「你 ↔ 项目总管」& `Parallel Demand Space V2`）

### 2.1 核心人机协同模型（取代人肉派单台）
1. **人类日常主入口 = 直接与项目的 `项目总管（Manager）` 对话会话交流**，或在 `任务空间` 点击 `[+ 新需求]` 选择三去向之一：
   - `manager`（**立项并交给 Manager 推进**）：创建 `Demand` 并自动投递结构化立项指令给该项目的 `Manager` 会话；
   - `memo`（**记入待整理备忘**）：零 Token 存入 `memo` 池，随时可点 `[立项交给 Manager]`；
   - `subtask`（**加为在途需求子任务**）：挂入指定活跃 `Demand` 并通知 `Manager`。
2. **`Manager` 自主驱动多角色闭环（零轮询事件唤醒）**：
   - `Manager` 是一个带有 `studioAuthority: true` 标记的真实 L2 `AgentSession`，通过注入到 `${dataDir}/l4/bin-shims/sidera`（位于 `runtimeHostEnv.PATH` 最前端）的 **`sidera` 双模编排 CLI** 读取项目规约与智能体池、立项/更新需求、按 **`1 子话题 = 1 分支（feat/<subtopic>）`** 确保隔离 Git Worktree、并派发池内角色（如 `coder` 全栈开发、`reviewer` 只读代码审查、`qa` 测试验证）。
   - `Manager` 派发后**立即结束当前回合进入 `idle`**。
   - 被派发的同侪会话（Worker / Reviewer / Verifier）同样是**真实的一等 L2 `AgentSession`**（绑定 `parentChatId = managerChatId`、`demandId`、`subtopicId`、`branch`、`worktreePath`），既可在左侧会话栏的项目分支树中实时点开旁观/干预/跨 CLI 切换，又在结束回合、失败或执行 `sidera dispatch ask` 时触发回执。
3. **2 秒静默合并窗口（`<sidera_dispatch_wakeup>`）+ 人类打字防打断保护（Presence Hold）**：
   - 多个并行子任务在 `wakeupQuietWindowMs`（默认 `2000ms`，支持 `SideraServerOptions` 注入如 `40ms` 供单测）内相继完成时，合并为**单条**结构化唤醒消息 `<sidera_dispatch_wakeup>...</sidera_dispatch_wakeup>`（内含 JSON 元数据与可读回执摘要：子任务 ID、分支、角色、状态、摘要/提问、Commit/Diff 统计）。
   - **打字保护（Presence Hold）**：当人类正在 `Manager` 对话输入框打字（前端发送 `POST /api/task-spaces/presence` `{ chatId, active: true, reason: 'typing' }`，服务端维护 15s TTL）或 `Manager` 当前回合正忙时，唤醒回执**暂存进 `Manager` 后台信箱（Inbox）而不立即注入触发新回合**；前端可查询 `GET /api/task-spaces/inbox?chatId=...` 展示「后台信箱有 N 条子任务回执待处理 · 对话保护中 `[立即让总管处理]`」，人类停止打字（`active: false` / TTL 到期）或点击 `POST /api/task-spaces/inbox/flush` 时立即合并投递唤醒 `Manager`。
4. **三档放权模式（`AutonomyMode`，`Manager` 对话与任务空间顶栏双向同步）**：
   - `plan_then_merge_gate`（**先报安排 · 合入前等我**，默认）：需求立项进入 `awaiting_plan` 门禁，人类批准方案（及可选的常驻角色提案 `proposedRoles`）后进入自动开发/审查/验证闭环，全部完成后进入 `awaiting_merge` 等人类审阅 Diff 拍板合入；
   - `auto_until_merge_gate`（**直接放手 · 合入前等我**）：跳过 `awaiting_plan`，直接推进子话题开发+审查+验证闭环，仅合入前停在 `awaiting_merge`；
   - `full_local_auto`（**全自动合入本地主干**）：子话题验证通过且 `branchPolicy !== 'isolated_no_merge'` 时，自动合入本地 `baseBranch` 并回收临时 Worktree 目录（**严禁执行 `git push`**）。
5. **同分支多轮返工零折腾 + 完结回收磁盘 + 一键捞回任意角色原会话**：
   - **同分支复用**：同一子话题（`subtopicId` -> 分支 `feat/<slug>`）在 `R1 开发 -> 只读审查打回 -> R2/R3 修复 -> 测试验证` 全生命周期共享**同一个隔离 Git Worktree 目录**（由 L4 子话题写互斥锁保证同一时刻最多 1 个写角色运行，只读审查员强制 `permissions: { mode: 'read-only' }` 在同一 Worktree 内直接读取 `merge-base` 已提交 + 未提交改动；同一角色二次派发直接复用该角色在此分支上的原 L2 `chatId` 连续上下文，零 `-r2` 分支碎片、零手工 `cherry-pick`）。
   - **干净归档与一键捞回（Recall）**：需求合入或归档时，自动执行 `git worktree remove --force` 清理临时 Worktree 磁盘目录，但**完整保留本地 Git 分支与所有参与角色的 L2 会话账本**，并自动归档该需求专属的临时补位角色（`ephemeralProfileIds`）。当用户在需求详情点击某子话题的 **`[捞回返工]`**（`POST /api/task-spaces/:spaceId/subtopics/:subtopicId/recall` `{ profileId, prompt? }`）时，自动按原分支重新挂载 Worktree 目录、恢复需求/子话题活跃态，并返回/唤醒该角色的**原 L2 `chatId`**！

### 2.2 Batch `L4-V2-A` 后端接口与模块边界明细

1. **共享 L4 元数据存储（`apps/server/src/shared/`，供 `composition.ts` 注入各模块，严禁兄弟模块互引）**：
   - `chat-metadata-store.ts`（`${dataDir}/l4/chat-index.json`）：
     - 存储并索引每个 `sessionId` 的扩展字段：`title`, `pinned`, `pinnedAt`, `archived`, `unbound`（无目录日常对话）, `workspaceCwd`（绑定工作区路径；无绑定时为 `null`）, `parentChatId`, `spaceId`, `demandId`, `subtopicId`, `subtopic`, `branch`, `worktreePath`, `repoRoot`, `isWorktree`, `roleKind`, `autonomyMode`, `lastReadAt`, `unreadCompletedAt`, `lastRuntimeSwitchNotice`, `shellRecords`。
     - `hideFromDefaultFlatList` 逻辑修正：**真实派发的同侪子会话（有 `parentChatId` 或 `demandId`）必须对 `GET /api/chats` 可见并携带血缘与分支字段**，以便左侧会话栏渲染项目分支树与父子层级；仅隐藏无血缘标签的纯内部合成 `l2-*` 孤儿探针会话。
   - `role-metadata-store.ts`（`${dataDir}/l4/role-tags.json`）：
     - 存储 L4 角色扩展属性：`studioAuthority: boolean`（首次启动为内置 `manager` 角色默认置 `true`）与 `ephemeral?: { demandId: string; demandTitle: string; spaceId: string; archived: boolean; createdAt: string }`。

2. **升级 `modules/chats`**：
   - `POST /api/chats`：支持 `cwd: string | null`（传 `null` 或 `unbound: true` 创建无工作目录日常对话，底层使用受控隔离空目录 `${dataDir}/l4/unbound/<id>` 避免误扫宿主项目仓，对外 `ChatSummary.cwd` 返回 `null`）、`parentChatId?: string`、`autonomyMode?: AutonomyMode`。
   - `PATCH /api/chats/:id`：**运行中零冲突更新** `title`、`pinned`（自动维护 `pinnedAt`）、`archived`、`markRead: boolean`、`autonomyMode` 或空闲态 `profileId`，即使当前会话 `running === true` 修改标题/置顶/已读也绝不报 `409`，并推送 `chat_updated` SSE。
   - `DELETE /api/chats/:id`：**两段式归档防误删门禁**——未归档会话默认拒绝删除并返回 `409 { error: 'chat_not_archived' }`（活跃运行中返 `409 { error: 'chat_busy' }`）；删除已归档会话时自动将其子会话的 `parentChatId` 置空。
   - `POST /api/chats/:id/fork`：从当前对话（可选 `upToTurn?: number`、`prompt?: string`）分叉创建同角色/同目录新会话（自动记录 `parentChatId: id` 并注入精简分叉前情信封或草稿种子）。
   - `POST /api/chats/:id/shell`（**仅限 `local_loopback` 人类调用**，拒绝携带 `x-sidera-cli-token` 的 Agent 请求）：在已绑定 `cwd` 下以干净环境变量运行单条命令（默认超时 `15s`、上限 `30s`，UTF-8 安全截断 `64 KiB`），落盘 `shellRecord` 并通过会话 SSE 推送 `shell_command_completed`，零模型 Token 消耗。

3. **升级 `modules/workspace-drawer`（纯 L4，0 下层依赖）**：
   - `GET /api/workspace-directories?path=...`：返回 `{ homeDirectory, currentPath, parentPath, directories: [{ name, path, gitBranch, isGitRepo }] }`（支持 `~/` 展开，过滤隐藏系统垃圾目录，不越权读取文件内容）。
   - `POST /api/system/pick-path`（**仅限 `local_loopback`**）：调用可注入 `SystemPathPickerPort`（macOS 默认 `osascript` 原生访达选目录/文件，取消时返回 `{ cancelled: true, path: null }`，选定后自动 `allowedRoots.registerRoot`）。
   - `GET /api/local-apps` & `POST /api/workspace/open-local`（**仅限 `local_loopback`**）：被动探测本机已安装的编辑器/系统应用（`finder`, `cursor`, `vscode`, `zed`）与外部终端（`ghostty`, `iterm2`, `warp`, `wezterm`, `kitty`, `alacritty`, `apple-terminal`），支持以 `shell: false` 在指定目录或 `file:line` 唤起。
   - `GET /api/workspace/file-index?root=...`：返回授权工作区内相对文件路径索引（跳过 `.git`、`node_modules`、`dist`、`.next` 等重目录，上限 `5000` 条），供 `@` 文件模糊选择与裸文件名芯片解析使用。

4. **新增 `modules/shares`（纯 L4，0 下层依赖，通过窄端口读写会话与需求简报）**：
   - `POST /api/shares/preview`（`{ chatId, generateSummary?: boolean }`）→ 返回脱敏轮次列表与可选精简总结草稿。
   - `POST /api/shares`：支持 `mode: 'selected_turns' | 'summary_and_index'`，投递目标 `targetKind: 'chat' | 'demand_brief'`，投递方式 `deliveryMode: 'stage_draft' | 'send_now'`，生成标准 `<sidera_conversation_share id="shr_..." ...>` 信封。
   - `GET /api/shares/:shareId`、`GET /api/shares/:shareId/search?q=...`、`POST /api/shares/:shareId/revoke`（撤销后检索与详情返回 `410 share_revoked`）。

5. **升级 `modules/task-space` + `src/cli-bin.ts`（`sidera` 编排 CLI）**：
   - **兼容保留** L4 v1 全部既有 `/api/task-spaces/*` 路由（确保既有单测 100% 不破），同时扩展完整 **`Parallel Demand Space V2`** 数据模型与端点：
     - `PATCH /api/task-spaces/:spaceId/conventions`（更新 `branchPolicy`、`baseBranch`、`branchPrefix`、`protectedPaths`、`verificationCommands`、`reviewPolicy`；首次读取自动探测仓库内 `ARCHITECTURE.md` / `AGENTS.md` / `REVIEW.md` / `README.md`）。
     - `PATCH /api/task-spaces/:spaceId/autonomy`（更新 `autonomyMode`，同步至绑定的 `managerChatId`）。
     - `PATCH /api/task-spaces/:spaceId/agent-pool` & `POST /api/task-spaces/:spaceId/open-manager` & `POST /api/task-spaces/:spaceId/proposed-roles/:proposalId/resolve`（策略 A 受控智能体池、一键打开/初始化总管会话、常驻角色提案一键批准入池）。
     - `POST /api/task-spaces/:spaceId/demands`（三去向创建 `manager | memo | subtask`）、`PATCH /api/task-spaces/:spaceId/demands/:demandId`（编辑 `title`、`goal`、`briefMarkdown`、`status`、`Promote memo -> manager`）、`POST /api/task-spaces/:spaceId/demands/:demandId/resolve-gate`（拍板 `awaiting_plan` / `awaiting_merge`，合入时按策略执行本地分支合并并清理临时 Worktree 目录，绝不 `git push`）。
     - `POST /api/task-spaces/:spaceId/subtopics`（确保 `1 子话题 = 1 分支` Worktree）、`POST /api/task-spaces/:spaceId/subtopics/:subtopicId/dispatch`（同分支派发或续跑某角色 L2 同侪会话，审查角色强制 `read-only`）、`GET /api/task-spaces/:spaceId/subtopics/:subtopicId/diff`（`merge-base` 已提交 + 未提交改动）、`POST /api/task-spaces/:spaceId/subtopics/:subtopicId/recall`（捞回已归档/已回收分支的指定角色原会话并重挂 Worktree）。
     - `POST /api/task-spaces/presence`、`GET /api/task-spaces/inbox`、`POST /api/task-spaces/inbox/flush`（打字防打断与 2s 静默合并 `<sidera_dispatch_wakeup>`）。
     - **受控内部 CLI 路由 `/api/cli/*` + 可执行 `${dataDir}/l4/bin-shims/sidera`（`apps/server/src/cli-bin.ts`）**：
       - 启动服务或创建装配根时自动在 `${dataDir}/l4/bin-shims/sidera` 生成可执行包装脚本，并在 `${dataDir}/l4/daemon.json`（及会话运行环境 `SIDERA_API_URL` / `SIDERA_DATA_DIR`）写入当前服务监听地址与本地 CLI 鉴权密钥（仅 `0600` 本地可读，绝不暴露给远端设备）。
       - 支持调用方身份自动识别：`--as-chat <chatId>` > `SIDERA_CHAT_ID` > `process.cwd()` 匹配活跃子话题 `worktreePath` 或唯一总管 `projectPath`。
       - 权限护栏：仅顶层 `studioAuthority === true` 的总管会话允许创建常驻角色或发起跨角色派发；子任务会话禁止递归再派发子任务（防无限分裂）；携带 `--ephemeral-demand <demandId>` 创建的需求临时角色自动登记到 `demand.ephemeralProfileIds` 并在需求完结时自动归档。

### 2.3 Batch `L4-V2-A` 前端重构（`apps/web/src/panels/task-space/**` 模块化）
将 `apps/web/src/panels/task-space/` 拆分为职责单一的子组件（严禁跨兄弟面板 import）：
1. `DemandSpaceHeader.tsx`：项目切换、识别到的架构/规则文档胶囊、`[打开 Manager 对话]`（带运行呼吸灯与未读提示）、三档 `AutonomyMode` 选择器、`[项目资料与红线]`、`[智能体池与总管]`、右上角 **`[+ 新需求]`**。
2. `HeroDecisionBand.tsx`：**`需要我决定 (N)`** 聚焦拍板带（`N === 0` 时完全隐藏）：
   - `awaiting_plan`：展示总管提交的实施安排 + `proposedRoles` 常驻角色扩容提案勾选批准 + `[批准并推进]` / `[退回调整]`；
   - `awaiting_merge`：内联展开该子话题分支相对 `baseBranch` 的文件变更统计与 Diff 预览 + `[批准合入本地主干]` / `[仅归档分支不合入]` / `[退回返工]`；
   - `worker_ask`：展示子任务提问选项胶囊与回复框 + `[回复并继续]` / `[前往该角色对话接管]`。
3. `DemandBoardView.tsx`：`进行中 | 待整理备忘 | 已完结历史` 分段页签 + `列表 | 看板` 视图切换；需求行/卡片展示状态胶囊、需求标题、去重后的参与智能体像素头像叠放、子话题分支数、以及直白的 **`下一步：谁 · 做什么`**；备忘项支持一键 `[立项交给 Manager]`。
4. `DemandWorkspaceDrawer.tsx`：点开任一需求进入需求工作台——展示/编辑需求专属 `briefMarkdown`、列出全部 **`🌿 feat/<subtopic>` 子话题分支卡**（展示该分支下所有同侪角色会话胶囊，点击即刻切往 `对话 Tab` 打开对应角色的真实会话；已完成子步骤 `✓` 单行紧凑折叠；已合入/已归档分支提供 **`[捞回返工 ▾]`** 选择原角色一键恢复 Worktree 与原会话；历史归档需求默认只读保护防误触）。
5. `ProjectConfigModals.tsx`：`[+ 新需求]` 三去向弹窗、`[项目资料与红线]` 弹窗、`[智能体池与总管]` 弹窗（含切换总管角色、允许参与角色范围、临时角色策略说明）。

---

## 3. 后续批次（`L4-V2-B`、`L4-V2-C`、`L4-V2-D`）架构锚点（供批次衔接严守）

### 3.1 Batch `L4-V2-B`：主力对话 Tab 全套小设计 + `Ctrl+\`` 内嵌工作区 PTY 终端
- **后端新增 `apps/server/src/modules/workspace-terminal/**`（0 下层依赖）**：
  - 使用 POSIX `python3 -u` 内置 `pty.openpty()` 四管道分离（`fd 0` stdin、`fd 1` stdout、`fd 2` stderr、`fd 3` JSON `resize` 控制触发 `TIOCSWINSZ + SIGWINCH`），零 C++ 编译依赖；
  - `TERMINAL_ENV_BLOCKLIST` 净化宿主多路复用与敏感环境变量，支持括号粘贴自愈、`4 MiB` 环形缓冲 + `afterSeq` 无损重放、进程组 `-shellPid` `SIGHUP -> SIGKILL` 干净回收；
  - **人类专属安全围栏**：仅限 `local_loopback` 且严禁携带任何 CLI/Agent 令牌（违者 `403 terminal_owner_only`）。
- **前端全局共享与 `panels/chats/**` 模块化全量升级**：
  - 全局 `ContextMenu`（桌面右键 + 触屏长按 + `Shift+F10`）、`WorkspaceDirectoryPicker`（`最近使用 | 浏览目录` + `~/` + 本机 `[从访达选择]`）、`pinyinMatch` 中文拼音/首字母匹配 + `⌘K` 全局深搜速跳、左右分栏拖拽调宽、零依赖代码增量高亮 + 轻量 `Mermaid` `[图表 | 源码]`；
  - 侧栏 `📌 置顶` + 同 `repoRoot` 项目聚合 + `🌿 feat/xxx` 父子分支树（`└─`）+ 悬停运行中变 `⏹ 停止` + 未读蓝点 + 两段式归档箱 + 运行中零冲突 IME 安全改名；
  - 冷启动零落库 `<ChatDraftHero />`；极简 44px 血缘顶栏（`[🔀 子任务 N]`、`[>_]` 终端钮、`[± 变更 +N -M]`，将记忆式 `[在 Cursor / Ghostty 打开 ▾]` 收进右抽屉/终端栏）；
  - 全能 `ChatComposer`（`/` 技能、`@` 文件+行号、`!<cmd>` 本地 Shell 直跑卡、本对话独立模型&思考强度覆盖［绝不默认 `'low'`］、三档 `AutonomyMode`、待发队列 `编辑 / ↱ 打断切入 Steer / 撤回`、草稿暂存箱 `Stash`、大段粘贴折叠芯片、`Plan -> 批准执行` 横幅、`TodoDock`、圆环上下文占用表、20s 卡顿恢复条、**总管打字信箱保护条**）；
  - 消息流 `<DispatchWakeupCard />`、微信/飞书式 `<ShareCard />` + 阅读检索抽屉、`WorkspaceFileIndex` 智能裸文件名芯片（零 404 直开右抽屉对应行）、内联折叠步骤 + 三泳道 `Trace` 时间轴检视器、划词 `❝ 引用追问`、长提问折叠与编辑重发、`Fork` 分叉、智能贴底 + 未读水线 + `⌘F` 页内查找 + 右侧回合刻度条；
  - 中栏底缘 `Ctrl+\`` 多标签交互终端抽屉（`@xterm/xterm` + `@xterm/addon-fit`，收起保活 vs `[×]` 杀进程，框选终端输出浮出 **`[引用到对话]`**，标题栏一键唤起本机外部终端）。

### 3.2 Batch `L4-V2-C`：四大工作室进阶小设计（`roles` / `skills` / `connections` / `runtimes`）
- `roles`：顶部 6 大协作职能一键预填模板、`快速创建 | AI 帮我创建`、指令 `编辑 | 预览`、页内原地导入本机技能、右侧关联最近对话/资源、安静折叠 `显示临时补位角色 (N)` + 一键 `[转为常驻]`；
- `skills`：新建/导入时一步勾选挂载多智能体、表单同步 `SKILL.md` frontmatter、扫描本机技能默认 `0` 勾选 + 访达选目录导入、**4 渠道技能更新中心**（`github / well_known / host_directory / local_created`，对比 `~/.agents/.skill-lock.json` 与哈希，一键单更/批量更新与跨切页后台任务回执）；
- `connections`：MCP 4 大快捷模板、一步挂载智能体、访达选 `cwd`、受管记忆库可视化浏览/搜索/增删抽屉；
- `runtimes`：左栏顶部 **`全部运行时汇总`** + **Magpie 对齐的用量与等价费用趋势看板 `UsageTrend`**（`7/30/90 天` × `全部 | 仅 SIDERA | 仅本机外部` 三口径闭合、缓存命中率与缓存节省金额、按模型堆叠柱状图、`模型 / 供应商 / 运行时 / 智能体` 明细排行，只读扫描 `< 15ms` 快照缓存，零写宿主目录）、同品牌冗余旧安装折叠、模型行一键 `[用此模型创建智能体]`、跨切页持久后台 CLI 批量更新任务 + OAR 驱动版本检查卡。

### 3.3 Batch `L4-V2-D`：多机联邦统一全景工作台 + 原位单遍流式快传与全格式大文件直传
- 后端纯 L4 模块 `modules/federation` + `modules/peer-transfer`（0 下层 SDK 导入，通过 `composition.ts` 窄端口读写本地目录摘要与会话上传落盘）：
  - 零黑话对等机器注册（`label` + `alias`）、`SSH 主机名一键互信`（严格拦截 `-` 开头防参数注入，可注入 `SshRunner`）+ `sidera-join://` 单行口令（`80ms` 并行端点竞速择优）；
  - 双向复用 `sidera-federation/1` 隧道 + `/api/m/:machineId/*` 单跳透明代理（`maxHops = 1` 防环，严格拦截跨机宿主机管理与人类终端）+ `GET /api/federation/panorama` 全网机器计数与角色/技能 SHA-256 指纹聚合 + `POST /api/federation/catalog/distribute`（`create_only` 防静默覆盖 vs `overwrite_confirmed` + 缺失绑定技能自动补齐）；
  - `application/x-sidera-stream` 零内存整包缓冲流式通道（上限 `10 GiB`）：对话与工作区全格式图片/PDF/文档/压缩包流式直传（有目录落 `.sidera-uploads/<date>/`，无目录个人助手落 `<dataDir>/chat-uploads/<chatId>/<date>/`）+ 文件/文件夹单遍流式 POSIX `.tar.gz` 下载 + 跨机 P2P 直连票据流式互传（无直连 `> 20 MiB` 触发中转确认护栏）+ 机器行拖放空投；
- 前端 O(1) 多机全景控件（单机 `isFederated === false` 时 100% 隐藏零打扰）：`<MachineRangeFilter />`、`/chats` 按机器智能折叠树与 `<TargetMachinePicker />`、`/roles` & `/skills` `64px` `K/D` 分布尾标与 `<AssetInstanceBar />` `[分发 ▾]`、`/runtimes` & `/connections` 纵向机器列表、`ComposerUploads` 全格式多选图片/大文件进度条（视觉模型自动附 PNG 视觉图，非视觉模型自动无感降级纯磁盘路径绝不拒发，支持空文本仅附件直发）、工作区文件右键「下载到当前设备 / 发送到其他机器… / 上传文件」与右下角非阻塞 `<TransferDock />`。
