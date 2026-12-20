# SIDERA 四层（L1–L4）能力边界、包目录结构与变更路由手册

> **用途**：本文档是后续功能迭代、架构扩展与代码审查（CR）的**第一速查地图**。任何需求进来，先查本文档第 3 节「变更路由速查表」，30 秒内锁定**只改哪一层、哪一个子目录**，确保修改波及面永远收敛在单点模块内。

---

## 1. 全局单仓多包依赖拓扑（`pi-mono` 模型）

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ L4: apps/server & apps/web  (SIDERA 模块化工作台宿主 + 非智能体周边工具)   │
│     ├── panels/{chat,studio,task-space,terminal,peer-share,federation}  │
│     └── sidecars/{pty-terminal,peer-transfer,remote-access,analytics}   │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ 公开 API                         │ 公开 API
                    ▼                                 ▼
┌─────────────────────────────────────┐   ┌───────────────────────────────┐
│ L3: packages/orchestration          │   │                               │
│     (@sidera/orchestration)         │   │                               │
│     4 大协同积木 + 薄协作配方         ├──►│ L2: packages/agent            │
│     (内核仅调 ActorPort，仅 adapters │   │     (@sidera/agent)           │
│      单文件桥接 L2 Agent)            │   │     单智能体完整 Harness:      │
└─────────────────────────────────────┘   │     共享装备仓 + 权威公共账本    │
                                          │     + 跨 CLI 差集接力 + 插件槽  │
                                          └───────────────┬───────────────┘
                                                          │ 仅 adapters/sidera-runtime.ts
                                                          ▼
                                          ┌───────────────────────────────┐
                                          │ L1: packages/runtime          │
                                          │     (@sidera/runtime)         │
                                          │     多厂商 CLI 物理挂载与执行   │
                                          │     (仅 drivers/oar 接 OAR)   │
                                          └───────────────────────────────┘
```

### 三条铁律
1. **严格单向依赖**：`L1 <- L2 <- L3 <- L4`，下层包对上层包 **100% 零感知**，且每一层都能单独 `npm pack` 拿到外部项目独立运行。
2. **跨包真接缝单点桥接**：L2 全包只允许 `packages/agent/src/adapters/sidera-runtime.ts` 这 **1 个文件** `import '@sidera/runtime'`；L3 全包只允许 `packages/orchestration/src/adapters/l2-actor.ts` 这 **1 个文件** `import '@sidera/agent'`。
3. **下层冻结与申请制**：开发上层工单时，下层目录必须保持 **`0 diff`**；确需扩充下层能力，必须先提变更申请单独立项升版下层，严禁顺手夹带修改。

---

## 2. L1–L4 逐层能力清单与标准包结构

---

### 2.1 L1：`@sidera/runtime`（`packages/runtime`）—— 已验收封版

- **核心能力清单**：
  1. **被动发现与状态读取**：探测本机 14+ 种 CLI 安装路径与版本建议、检查登录态（`authStatus`）、拉取实时模型列表（`listModels`）、读取订阅剩余配额窗口（`accountUsage`）、检查 CLI 版本更新（`checkUpdate`）。
  2. **6 项正交物理挂载**：隔离配置仓构建（`env-mount`）、登录态软链与 `os-sandbox` 原子 `0600` 凭据副本（`auth-mount`）、单源技能目录软链与宿主机 75+ 野生技能原生屏蔽（`skill-mount`）、含 `0600` Unix Socket 零凭据转发桥的 MCP 挂载（`mcp-mount`）、系统/追加指令与原厂 `autoMemory`/压缩参数透传（`instruction-mount`）、原生只读或 macOS `sandbox-exec` / Linux `bwrap` 内核级只读回退（`permission-mount`）。
  3. **持续流式会话句柄**：`prompt`、`queue/withdraw`、`steer?`、`interrupt`、`compact?`（含明文/不透明压缩摘要帧捕获）、`fork?`、`stopTask?`、`injectHistory?`（如 Codex 原生 `.jsonl` 注入）、Token/上下文窗口/进程内存折叠。
- **不做什么**：0 数据库、0 跨 CLI 公共账本、0 自动水位监控策略、0 技能/MCP 资产存储库。
- **标准包目录结构**：
  ```text
  packages/runtime/
  ├── package.json
  ├── src/
  │   ├── index.ts                          # 唯一公开入口
  │   ├── contracts/                        # 纯 TS 接口与错误类型（0 OAR 泄漏）
  │   ├── core/                             # 微内核：engine, mount-builder, codecs, session-handle, skill-scan, redaction
  │   ├── drivers/
  │   │   ├── driver-port.ts                # 内部驱动端口
  │   │   ├── oar/                          # 【唯一 @botiverse/oar 接缝】+ codex-inject-history
  │   │   └── scripted/                     # 零 Token 确定性脚本回放驱动
  │   ├── modules/                          # 【横轴：6 个零厂商名挂载器】
  │   │   ├── env-mount.ts
  │   │   ├── auth-mount.ts
  │   │   ├── skill-mount.ts
  │   │   ├── instruction-mount.ts
  │   │   ├── mcp-mount/                    # 含 0600 Unix Socket 零凭据转发桥
  │   │   └── permission-mount/             # 含 @anthropic-ai/sandbox-runtime 单点适配器
  │   └── harnesses/                        # 【纵轴：各厂商 CLI 方言声明包】
  │       ├── claude/
  │       ├── codex/
  │       ├── antigravity/
  │       ├── opencode/
  │       ├── pi/
  │       ├── dsh/
  │       └── passthrough.ts
  └── test/
  ```

---

### 2.2 L2：`@sidera/agent`（`packages/agent`）—— Stage 2 目标

- **核心能力清单**：
  1. **共享装备与角色配置（只配一次，全 CLI 通用）**：
     - `SkillRegistry`：管理 Sidera 统一单份物理技能目录（校验 `SKILL.md` YAML frontmatter、规范化 slug、零角色重复拷贝）+ 按需调用的宿主机技能扫描辅助函数 `discoverHostSkills()`；
     - `McpRegistry`：管理 MCP 定义与密钥占位引用、提供 `probeMcpServer()`（stdio + Streamable HTTP 真实握手与工具预览）+ 按需调用的宿主机 MCP 发现辅助函数 `discoverHostMcpServers()`；
     - `AgentProfileRegistry`：声明式角色配置单（含内置单智能体角色模板与对照 L1 `RuntimeStaticCapabilities` 的预检校验 `validateProfileForRuntime`）；
     - `SecretStorePort`：默认 `EnvAndFileSecretStore`（环境变量 + 本地 `0600` `AES-256-GCM` 加密保险箱，0 C++ 原生编译依赖），可插拔替换 OS Keychain。
  2. **单智能体会话微内核与权威公共账本**：
     - 默认纯文件系统存储（每会话独立目录：`state.json` + `ledger.jsonl` + `blobs/<callId>.txt` + `profiles/`），0 SQLite 依赖；通过 `SessionStorePort` 支持上层替换或旁路索引；
     - 完整支持单会话 `send`（空闲直发）、`enqueue / withdraw`（运行中排队与撤回）、`steer`（运行中插话）、`interrupt`、`switchRuntime(newRuntimeId, options)`、`compact()` 与持久重启恢复；
     - `nativeCursors` 多引擎游标表：精确记录该会话在每个已用过的 CLI 上的 `{ nativeSessionId, syncedThroughTurn, cwd }`。
  3. **跨 CLI 丝滑无损交接引擎（`A -> B -> A`）**：
     - **同 CLI 续聊（`A -> A`）**：直通 L1 `resume`，零额外 Token 开销；
     - **切入新 CLI（`A [#1..80] -> B [#81]`）**：按黄金字节/Token 预算抽取「首轮核心目标 + 最新明文压缩摘要检查点 + 最近完整对话原文」，自动挂载内置只读本地 MCP 服务（`ledger_read` / `ledger_search` / `ledger_read_blob`）；若 `B` 支持 `injectHistory`（如 `codex`）则原生写入 `.jsonl`，否则仅在切换后首轮幕后封装 `<sidera_conversation_handoff>`（**`ledger.jsonl` 与 UI 消息流只存干净用户原话，绝不刷屏或重置轮次号**）；
     - **切回曾用 CLI（`A [#1..80] -> B [#81..90] -> A [#91]`）**：`resume` 停在第 80 轮的 `A` 原生会话，**只补喂 `#81..#90` 差集（Delta）**！
  4. **`dsh` 式三阶段平权插件系统（`AgentPlugin`）**：
     - 暴露黑盒 CLI 真实可落地的 3 个生命周期钩子：`onBeforeMount`（开局装备/追加静态提示词/内置 MCP 注入）、`onBeforePrompt`（单轮幕后输入信封转换）、`onAfterTurn`（回合后水位检查/自动压缩/异步记忆沉淀）；
     - 首版内置插件：`compactionPlugin`（按角色水位如 `75%` 空闲自动触发 `compact` 并落盘明文 `CompactionCheckpoint`）、`askUserPlugin`（跨全 CLI 统一结构化单选/多选提问本地 MCP）、`attachmentsPlugin`（`@file#L10-L20` 防软链逃逸快照与非图片文本附件规范化）、`memoryPluginExample`（关原厂 `autoMemory` + 挂载 `memory_search/memory_save` MCP 的标准扩展样板）。
- **不做什么**：不知多 Agent 协作/群聊/父子派单、不管 Git Worktree 锁、不开业务 Web HTTP API、不含 React/TUI 界面。
- **标准包目录结构**：
  ```text
  packages/agent/
  ├── package.json
  ├── src/
  │   ├── index.ts                          # 唯一公开入口（导出 contracts + createAgentWorkspace + 内置插件）
  │   ├── contracts/                        # 纯 TS 接口：RuntimePort, SessionStorePort, SecretStorePort, AgentPlugin 等
  │   ├── adapters/                         # 【向下真接缝适配层】
  │   │   ├── sidera-runtime.ts             #   【全包唯一允许 import '@sidera/runtime' 处】
  │   │   ├── fake-runtime.ts               #   零 L1 依赖纯内存确定性假驱动（供 L2/L3 极速单测）
  │   │   ├── fs-session-store.ts           #   默认纯文件会话存储（state.json + ledger.jsonl + blobs/）
  │   │   └── secret-store.ts               #   Env + 0600 AES-256-GCM 文件凭据库
  │   ├── core/                             # 会话微内核：workspace.ts, agent-session.ts, input-queue.ts
  │   ├── ledger/                           # 权威公共账本读写、blobs 归档与全文/分段检索器
  │   ├── assets/                           # 装备资产管理
  │   │   ├── skill-registry.ts             #   单份物理技能仓 + frontmatter 校验 + 按需 discoverHostSkills
  │   │   ├── mcp-registry.ts               #   MCP 定义校验 + 按需 discoverHostMcpServers
  │   │   ├── mcp-probe.ts                  #   stdio / Streamable HTTP 真实连通性与工具列表探针
  │   │   └── profile-registry.ts           #   角色配置单 + 内置单 Agent 预设 + L1 能力兼容性预检
  │   ├── handoff/                          # 跨 CLI 交接引擎
  │   │   ├── handoff-planner.ts            #   同引擎 resume / 新引擎全量预算选轮 / 回切引擎 Delta 规划器
  │   │   └── ledger-mcp-server.ts          #   内置本地只读查账 MCP（ledger_read / ledger_search / ledger_read_blob）
  │   └── plugins/                          # 【dsh 式平权插件目录 —— 插件间严禁互相 import！】
  │       ├── compaction/                   #   水位自动压缩 + CompactionCheckpoint 落盘插件
  │       ├── ask-user/                     #   全 CLI 统一结构化提问本地 MCP 插件
  │       ├── attachments/                  #   安全项目文件引用 (@file#L1-L20) 与非视觉附件转译插件
  │       └── memory-basic/                 #   轻量文件记忆样板插件（演示关 autoMemory + memory MCP + 回合后沉淀）
  └── test/
  ```

---

### 2.3 L3：`@sidera/orchestration`（`packages/orchestration`）—— Stage 3 目标

- **核心定位**：**只提供多 Agent 协同的 5 个正交通用底层零件，零绑定固定业务工作流**（无论是 Orca 父子拆任务、Raft 多人圆桌群聊，还是开发 × 独立只读审查闭环，均由调用方自由选用这 5 个零件组合完成，后续新增任何协作玩法无需改动 L3 核心代码）。
- **核心能力清单（5 大彼此隔离的正交原语）**：
  1. **席位与权限上限 (`primitives/seats/`)**：逻辑席位注册（角色身份、目标 Runtime/Profile/Model、并发上限、挂起开关 `onHold`）+ **委派权限单调收窄**（`narrowPermissions`：只读席位派生或触发的任何子动作仍强制只读，绝不越权）。
  2. **消息与频道总线 (`primitives/bus/`)**：点对点类型化信箱（`MessageAct`: `request | query | propose | inform | agree | refuse | done | note`、`sendKey` 同轮幂等去重、`maxAutonomousHops` 防无限乒乓死循环、截止时间戳 `settleInbox` 防收尾交错吞信并自动退回 `unanswered[]`）+ 公共讨论频道（内置 `mention_only` 点名、`moderator` 主持人路由、`round_robin` 轮流发言 3 种防全员抢话爆炸阀门）。
  3. **任务图与归属租约锁 (`primitives/tasks/`)**：任务 DAG 就绪推导与环检测、乐观锁版本号（`revision` CAS）、单次执行租约（`DispatchLease` + `leaseEpoch` 过期围栏）、区分自报待审（`in_review`）与验收完成（`completed`）、同链路连续 3 次失败自动熔断（`circuit_broken`）以及共享键值黑板（`Blackboard`）。
  4. **工作目录隔离 (`primitives/worktrees/`)**：同目录排他写锁（允许多只读共享、拒绝双写冲突）+ Git Worktree 自动分配/Diff 统计/清理（要求 `worktree` 隔离但建不出时**显式报错拒绝 Fail-Closed**，绝不静默混写主目录）。
  5. **事件唤醒与人工卡点 (`primitives/wake-and-gates/`)**：空闲零轮询、突发来信合并单轮唤醒调度器 + 一等公民人工/协调者卡点（`DecisionGate`：挂起关联任务防下游抢跑，拍板解决后按事件精准唤醒）。
- **不做什么**：不写死任何单一团队套路、不直接引 `@sidera/runtime` 或 OAR、不管单 Agent 内部技能/压缩/跨 CLI 历史（归 L2）、0 数据库 / 0 Web HTTP 框架 / 0 UI。
- **标准包目录结构**：
  ```text
  packages/orchestration/
  ├── package.json
  ├── src/
  │   ├── index.ts                          # 唯一公开入口（导出 contracts + createOrchestrationHub + 5 大原语）
  │   ├── contracts/                        # 纯 TS 接口：ActorPort, OrchestrationStorePort, Seat, Mail, Channel, Task, Gate 等
  │   ├── adapters/
  │   │   ├── l2-actor.ts                   # 【全包唯一允许 import '@sidera/agent' 处】
  │   │   ├── fake-actor.ts                 # 零 L2 依赖纯内存确定性多 Actor 假宿主（毫秒级并发单测）
  │   │   └── fs-orchestration-store.ts     # 默认纯文件原子存储（state.json + events.jsonl + mailboxes/ + channels/）
  │   ├── primitives/                       # 【5 大正交通用零件 —— 兄弟原语目录间严禁互相 import！】
  │   │   ├── seats/                        #   1. 席位登记与权限单调收窄
  │   │   ├── bus/                          #   2. 点对点信箱 (settleInbox/hops) 与防惊群公共频道
  │   │   ├── tasks/                        #   3. 乐观锁任务 DAG、leaseEpoch 归属锁、3 次熔断与共享黑板
  │   │   ├── worktrees/                    #   4. 排他写目录租约、Fail-Closed Git Worktree 与回合 Diff 统计
  │   │   └── wake-and-gates/               #   5. 零轮询事件合并唤醒队列与人工/协调者 DecisionGate
  │   └── core/                             # 薄协调微内核
  │       ├── hub.ts                        #   组装 5 大原语与事件驱动唤醒闭环
  │       └── coordination-mcp-server.ts    #   按席位/租约独立 Bearer 鉴权的本地协同 MCP 工具集
  └── test/
  ```

---

### 2.4 L4：`SIDERA`（`apps/server` & `apps/web`）—— Stage 4 目标

- **核心架构模式（装配根 + 按业务域直连归属层，杜绝中间层浅透传）**：
  - `L1`、`L2`、`L3` 是三个严格单向依赖的无头 SDK 包（`L3` 严禁跨层碰 `L1`）；
  - `L4`（`apps/server/src/composition.ts`）作为**唯一应用装配根（Composition Root）**，实例化共享的 `L1 RuntimeEngine`，依次注入 `createSideraRuntimeAdapter(runtimeEngine)`（`L2 AgentWorkspace`）与 `createL2ActorHost({ workspace })`（`L3 OrchestrationHub`），再让 `L4` 内部每个隔离业务模块**只连接自己所属业务域的那一层**（由 `scripts/check-boundaries.mjs` 强制死卡口）：
    1. `modules/runtimes/**` -> **直连 `L1 (@sidera/runtime)`**（CLI 探测、自定义二进制路径、**手动检查 OAR 驱动与各家 CLI 版本更新按钮**、登录态/模型/配额诊断、静态能力矩阵；**静态门禁严禁调用 `.openSession(`**）；
    2. `modules/{chats,roles,skills,connections}/**` -> **仅连 `L2 (@sidera/agent)`**（严禁 import `L1` 或 `L3`，100% 强制走 L2 权威账本、跨 CLI 差集接力与密钥脱敏）；
    3. `modules/task-space/**` -> **连 `L3 (@sidera/orchestration)`**（+ `L2` 只读角色目录；严禁 import `L1`）；
    4. `modules/{remote-access,workspace-drawer}/**` -> **纯 `L4` 外围宿主模块（0 下层 `@sidera/*` 依赖）**。
- **核心能力清单**：
  1. **模块化工作台外壳 (`apps/web/src/shell/` & `apps/web/src/shared/`)**：双主题（浅色/深色/跟随系统）设计令牌、阅读宽度切换、`Cmd/Ctrl+K` 命令面板、12 枚像素角色头像与响应式导航（桌面 `1440×900` + 移动窄屏 `390×844`）。
  2. **7 个兄弟隔离功能面板 (`apps/web/src/panels/*`)**：
     - `chats`：单聊流式工作台、中途无刷新切换 CLI（跨 CLI 接力徽标）、运行中排队/撤回/中断/手动压缩、`ask_user` 交互卡片、`@file` 引用与工作区文件树/Git Diff 抽屉；
     - `task-space`：需求与任务 DAG 看板（**不含圆桌频道插槽**）、并发席位派发、Git Worktree 隔离变更预览、一键只读代码审查派发与人工 `DecisionGate` 决策卡片；
     - `roles`：智能体角色编辑器（12 枚像素头像、系统提示词、挂载技能/MCP、权限模式与 L1 兼容性预检）；
     - `runtimes`：本机 CLI 运行时总览、自定义二进制路径配置、登录态/模型/配额查看、**手动检查 `@botiverse/oar` 驱动与各家 CLI 更新按钮**；
     - `connections`：MCP 服务登记、本机野生 MCP 一键扫描导入、实时握手与工具列表探针、只写脱敏 Secret 保险箱；
     - `skills`：统一单源 `SKILL.md` 技能库管理、在线预览/创建、本机野生技能一键扫描导入；
     - `remote-access`：手机扫码与 6 位短码远程配对弹窗、局域网/Tailscale 地址识别、已授权设备吊销与远端设备登录门禁页。
     **任意两个 `panels/*` 之间及任意两个 `apps/server/src/modules/*` 之间严禁互相 `import`**。
- **标准包目录结构**：
  ```text
  apps/
  ├── server/src/
  │   ├── index.ts                          # 公开导出 createSideraServer
  │   ├── main.ts                           # CLI 启动入口
  │   ├── composition.ts                    # 【唯一装配根：共享 L1 -> L2 -> L3 + L4 存储注入】
  │   ├── app.ts                            # Fastify 实例、远程访问鉴权守卫与静态 SPA 托管
  │   └── modules/                          # 【按域隔离业务模块 —— 兄弟模块间严禁互相 import！】
  │       ├── runtimes/                     #   直连 L1（禁 openSession）：CLI 探测/自定义路径/OAR+CLI 更新检查
  │       ├── roles/                        #   直连 L2 profiles + 兼容性校验
  │       ├── skills/                       #   直连 L2 skills + 本机技能扫描导入
  │       ├── connections/                  #   直连 L2 mcps + secretStore + MCP 探针
  │       ├── chats/                        #   直连 L2 sessions + SSE 流 + 跨 CLI 接力 + ask_user
  │       ├── task-space/                   #   直连 L3 OrchestrationHub + Worktree Diff + DecisionGate
  │       ├── workspace-drawer/             #   纯 L4：安全文件树、代码预览与 Git 状态/Diff
  │       └── remote-access/                #   纯 L4：手机扫码/短码配对、HttpOnly 会话鉴权与设备管理
  └── web/src/
      ├── main.tsx                          # 应用入口
      ├── shared/                           # 纯前端基础设施（HTTP/SSE 客户端、通用弹窗/选择器/头像/QR 编码器）
      ├── shell/                            # 侧栏导航、二级列表框、主题/宽度切换、命令面板与面板路由装配
      └── panels/                           # 【兄弟隔离 UI 面板 —— 严禁互相 import，0 Node SDK 导入！】
          ├── chats/
          ├── task-space/
          ├── roles/
          ├── runtimes/
          ├── connections/
          ├── skills/
          └── remote-access/
  ```

---

## 3. 后续迭代「改功能 / 加能力」精准路由速查表

> **使用准则**：每次迭代前先在本表找到对应场景——**只允许修改「唯一目标位置」列出的目录**，其余各层必须保持 **`0 diff`**！

| 我想做什么改动 / 新增什么能力？ | 唯一所属层 | 唯一目标位置（精确到目录/文件） | 必须保持 `0 diff` 的无关层 |
| :--- | :---: | :--- | :--- |
| **1. 新增一家底层 CLI 支持**（例如以后接入 Meta 家的 CLI） | **L1** | `packages/runtime/src/harnesses/<new-cli>/`（+ `harnesses/index.ts` 注册 1 行） | `L1 modules/*`、`L2`、`L3`、`L4` |
| **2. 某家 CLI 升级改了它的配置文件键名或启动参数** | **L1** | `packages/runtime/src/harnesses/<cli>/index.ts` **单文件** | 其余所有 CLI 方言、`L2`、`L3`、`L4` |
| **3. `@botiverse/oar` 发新版有变动，或想换掉 OAR 换成自研/别的底层进程库** | **L1** | `packages/runtime/src/drivers/oar/`（或新建 `drivers/<new>/`） | `L1 contracts/modules/harnesses`、`L2`、`L3`、`L4` |
| **4. 更换 TOML 解析库或更换 OS 只读沙箱底层库** | **L1** | `packages/runtime/src/core/codecs.ts` 或 `modules/permission-mount/os-sandbox-adapter.ts` **单文件** | 其余全部文件 |
| **5. 新增或更换一套「记忆系统」**（如换成向量库记忆、Mem0、知识图谱记忆） | **L2** | 新建 `packages/agent/src/plugins/memory-<name>/` **单插件目录** | `L1`、`L2 core/ledger/handoff`、其他插件、`L3`、`L4` |
| **6. 调整自动压缩水位逻辑，或换成自定义 LLM 摘要压缩引擎** | **L2** | `packages/agent/src/plugins/compaction/` **单插件目录** | `L1`、`L2 core/assets`、`L3`、`L4` |
| **7. 优化跨 CLI 切换（如 Agy 切 Codex）时的历史选轮预算算法或交接信封措辞** | **L2** | `packages/agent/src/handoff/` | `L1`、`L2 plugins/assets`、`L3`、`L4` |
| **8. 给所有 CLI 增加一种新的通用内置增强能力**（如统一待办检查器、统一浏览器截图工具） | **L2** | 新建 `packages/agent/src/plugins/<new-plugin>/`（通过 `onBeforeMount` 注入本地 MCP + 提示词） | `L1`、`L2 core/`、`L3`、`L4` |
| **9. 修改 `SKILL.md` 校验规则，或增加新的本机技能/MCP 导入来源路径** | **L2** | `packages/agent/src/assets/skill-registry.ts` 或 `mcp-registry.ts` | `L1`、`L2 core/handoff/plugins`、`L3`、`L4` |
| **10. 把会话账本默认存储从本地 `.jsonl` 换成远端对象存储或 SQLite** | **L2 / L4** | 新增 1 个实现 `SessionStorePort` 的 Adapter 文件并在装配处注入 | `L1`、`L2 core/handoff/plugins`、`L3` |
| **11. 组合一种新的多智能体协作玩法**（如父子拆任务、多人圆桌群聊、开发×审查双人闭环） | **L4（或外部消费方）** | 直接在应用侧/脚本中按需组合调用 `@sidera/orchestration` 的 5 大公开原语 API | `L1`、`L2`、`L3` 全部核心代码 |
| **12. 调整多 Agent 群聊的防死循环跳数上限或 `@mention`/主持人发言阀门** | **L3** | `packages/orchestration/src/primitives/bus/` | `L1`、`L2`、`L3` 其余 4 个原语目录 |
| **13. 调整多 Agent 并行改代码时的 Git Worktree 分配或排他写目录锁机制** | **L3** | `packages/orchestration/src/primitives/worktrees/` | `L1`、`L2`、`L3` 其余 4 个原语目录 |
| **14. 在界面上新增一个功能面板**（如“Prompt 实验室”面板或“检查 OAR/CLI 版本更新”设置卡片） | **L4** | `apps/web/src/panels/<new-panel>/`（+ `shell` 注册 1 行插槽） | `L1`、`L2`、`L3`、其余所有兄弟 UI 面板 |
| **15. 修改工作区文件/Git 抽屉、手机扫码远程配对或后续新增外围工具** | **L4** | `apps/server/src/modules/<module>/` + `apps/web/src/panels/<panel>/` | `L1`、`L2`、`L3` 及 `chats/task-space` 面板 |
