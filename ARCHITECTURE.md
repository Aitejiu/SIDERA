# SIDERA 净室（Cleanroom）四层正交架构总纲

- **状态**：唯一权威架构规范（Cleanroom Greenfield V2，`pi-mono` 同款单仓独立子包架构）
- **核心目标**：以严格单向依赖与双向可替换（向上可抛、向下可换）的四层架构，在单一仓库内维护可各自独立 `npm pack` 拆包使用、亦可无缝组装为全功能研发工作台的下一代 AI Agent 平台。
- **全层能力与目录速查手册**：任何新功能开发、Bug 修复或插件扩展前，**必读 [docs/layers-capability-and-structure.md](docs/layers-capability-and-structure.md)**，按路由表精准锁定唯一改动层与目录。

---

## 1. 全栈通用开发铁律

> **⚠️ 原则适用域声明**：全栈只有 **L1 (`@sidera/runtime`)** 是多厂商 CLI 抹平层，而 **L2 / L3 / L4** 均是构建在统一契约之上的**能力层与应用层**。本节为四层通用底线；凡涉及「多 CLI 横纵正交分解（能力轴 × 厂商方言轴）」「借力原厂最小创口」等抹平层专属法则，**仅限 L1 内部使用（见第 3 节）**，绝不套用到 L2~L4。

### 1.1 L1–L3 净室封版底座与 L4 老仓成熟资产受控换底准则
1. **下层无头包净室封版（`L1–L3`）**：`packages/runtime`（L1）、`packages/agent`（L2）、`packages/orchestration`（L3）为彻底剔除历史单库包袱的净室无头 SDK，验收后通过 `scripts/check-boundaries.mjs` 封版锁定。
2. **上层工作台受控复用与换底（`L4`）**：`apps/server` 与 `apps/web` 完整继承归档分支 `archive/legacy-v1-2026-12-21`（标签 `v0.1-legacy-final`）中经过多轮打磨验证的 **UI/UX 设计与纯 L4 旁支模块**（如运行时 Magpie 用量费用分析与只读采集、宿主多包管理器更新器、运行时状态缓存、技能更新中心、双平面多机联邦与全景分发、单遍流式快传、手机扫码远程配对、安全工作区文件/Git 检视器、PTY 交互终端、AI 辅助创建智能体与标题总结）。
3. **主控定图纸、剥离重叠与清理影子存储**：由主控架构师（`Main`）事先明确老仓各文件的保留范围、必须剥离的旧 `@sidera/{runtime,catalog,chat}` / 全局 SQLite 重叠逻辑、待清理的 L4 双写影子存储，以及换接 `L1–L3` 公开接口的精确映射图纸；执行者（`Executor`）严格按图纸做确定性迁移接线，凡遇下层接口缺失一律上报 `Main` 单独立项扩充下层并重锁，严禁在 L4 硬凑退化桩。

### 1.2 层间双向解耦试金石（向上可抛、向下可换）
每一层（$L_k$）的设计与验收必须同时通过两道硬测试：
- **向上可抛（Upward Independence）**：删掉 $L_k$ 之上的所有层（$L_{k+1..4}$），$L_k$ 必须能通过 `npm pack` 打成独立 `.tgz` 在仓外作为功能完整、逻辑自洽的无头 SDK / 工具包闭环运行；
- **向下可换（Downward Substitutability）**：将 $L_k$ 底下的具体实现整层换掉（如换掉底层驱动、换掉存储引擎），$L_k$ 自身的业务代码**零行修改**（仅更换 `adapters/` 下单文件适配器）即可继续工作。

### 1.3 下层封版保护与跨层变更申请铁律（CR 硬门禁）
1. **单仓独立子包拓扑**：本仓采用 `pi-mono` 式结构，各层位于独立 workspace（`packages/runtime`、`packages/agent`、`packages/orchestration`、`apps/*`），跨包仅允许通过公开包根名（如 `import ... from '@sidera/runtime'`）单向调用，严禁跨包相对路径或 `/src/` 深层私有导入。
2. **下层零改动红线**：在开发上层（如 L2 `@sidera/agent`）期间，所有已验收封版的下层包（如 `packages/runtime`）默认处于**只读冻结态（`0 diff`）**。
3. **跨层变更必须先申请后动刀**：CR 审查时若发现上层工单未经事先批准擅自修改了下层包代码，**一律无条件打回**。执行者若确认为下层缺失必要的物理原子能力或存在底层缺陷，必须先停下向 `Main` 提交书面变更申请（说明为何不能在本层解决、为何符合下层职责边界），经审定单独立项更新下层并回归通过后，上层方可消费新能力。

### 1.4 真接缝隔离第三方库 & 重度借力开源、克制 YAGNI
1. **只在「真接缝（Real Seam）」设适配器，拒绝无脑套娃**：
   - 凡背后对接**外部第三方开源库、下层跨包 SDK、操作系统底层命令、多并存存储后端**之处，采用**零逻辑纯 TypeScript `interface`/函数类型（Port）+ 单文件可替换 `Adapter`**，确保换库或换方案**只改 1 个实现文件**；
   - 凡不依赖外部库的纯内部逻辑，直接写成**窄接口、深实现的单文件模块**，拒绝无意义的 `IService + ServiceImpl` 双文件二传手套娃。
2. **优先调成熟开源库 + 克制 YAGNI**：有成熟开源库解决的问题绝不重复造轮子；不为尚未发生的假设性需求提前加重负担。

---

## 2. 四层全局职责边界与负面清单

| 层级与包名 | 核心定位（一句话边界） | 向下唯一依赖端口（Port） | 严禁越界塞入本层的负面清单（防腐红线） |
| :--- | :--- | :--- | :--- |
| **L1 `@sidera/runtime`**<br>`packages/runtime` | **“给我现成物理原料，我按目标 CLI 的原生规矩无冲突挂上去，并驱动进程跑通单轮/多轮对话流。”** | `RuntimeDriverPort`（封入 `@botiverse/oar`）、`SandboxPort`、`McpBridgePort` | ❌ **0 数据库**（不引 SQLite/ORM）<br>❌ **0 策略大脑**（不监控水位自动触发压缩、不自动重开会话）<br>❌ **0 资产管理**（不扫本机野生技能导入、不管技能库、不做外部 MCP 探针测试、不存多账号凭据库）<br>❌ **0 上层业务概念**（无跨 CLI 公共账本、无起标题、无 PTY 终端、无用量报表） |
| **L2 `@sidera/agent`**<br>`packages/agent` | **“管理单智能体的共享装备库与三阶段策略插件，维护权威单会话公共账本，实现跨 CLI 丝滑无损切换。”** | `RuntimePort`（仅 `adapters/sidera-runtime.ts` 接 L1）<br>`SessionStorePort`（默认纯本地 `.jsonl`/JSON，0 SQLite）<br>`SecretStorePort` | ❌ **不直接 `import @botiverse/oar`** 或感知各 CLI 私有配置文件路径<br>❌ **0 数据库强依赖**（默认纯文件系统 `.jsonl` + `blobs/`）<br>❌ **不含多 Agent 派单、群聊房间或 Git Worktree 调度**（归 L3）<br>❌ **不含 HTTP 服务路由或前端界面逻辑**（归 L4） |
| **L3 `@sidera/orchestration`**<br>`packages/orchestration` | **“只提供 2 个以上 Agent 协同干活通用的 5 块正交底层零件（席位权限、消息与频道、任务与租约锁、Git Worktree 隔离、事件唤醒与人工卡点），零绑定固定业务流。”** | `ActorPort`（唤醒/执行单轮/中断；全包仅 `adapters/l2-actor.ts` 单文件桥接 L2 `@sidera/agent`）<br>`OrchestrationStorePort`（默认纯文件 JSON + `events.jsonl`） | ❌ **绝不在 L3 内核写死固定协作业务流**（父子拆任务、多人圆桌讨论、开发×独立审查互审均是上层或调用方对 5 个零件的自由拼装）<br>❌ **不直接 `import '@sidera/runtime'` 或 `@botiverse/oar`**<br>❌ **不关心单个 Agent 内部如何挂技能、压缩或跨 CLI 切换**（归 L2）<br>❌ **0 数据库 / 0 Web HTTP 框架 / 0 UI 依赖** |
| **L4 `SIDERA` (Host & UI)**<br>`apps/server` & `apps/web` | **“作为唯一装配根（Composition Root）与分栏工作台，将 L1/L2/L3 按业务归属域精准组装，并承载非智能体周边工具。”** | `composition.ts` 统一装配共享 `L1 -> L2 -> L3`；`modules/runtimes` 直连 `L1` 运维面（禁 `openSession`）；`chats/roles/skills/connections` 直连 `L2`；`task-space` 直连 `L3`；`remote-access/workspace-drawer` 0 下层依赖 | ❌ **各服务端模块（`modules/*`）与前端面板（`panels/*`）之间严禁兄弟网状 `import`**<br>❌ **严禁绕过 `L2` 直接调 `L1.openSession` 跑对话**<br>❌ **附属工具（手机扫码配对、工作区文件/Git 抽屉等）严禁反向污染 L1~L3** |

---

## 3. 各层详细规范索引

1. **全栈四层能力清单、完整包目录结构与「改功能 / 加能力」精准路由手册**：[docs/layers-capability-and-structure.md](docs/layers-capability-and-structure.md)
2. **Stage 1 / L1 `@sidera/runtime` 详细规格与资产表（已验收封版）**：[docs/l1-runtime-cleanroom-spec-and-assets.md](docs/l1-runtime-cleanroom-spec-and-assets.md)
3. **Stage 2 / L2 `@sidera/agent` 详细规格、复用资产与独立验证 GUI 方案（已验收封版）**：[docs/l2-agent-cleanroom-spec-and-assets.md](docs/l2-agent-cleanroom-spec-and-assets.md)
4. **Stage 3 / L3 `@sidera/orchestration` 五大通用正交原语规格与独立 GUI 验收方案（已验收封版）**：[docs/l3-orchestration-cleanroom-spec-and-assets.md](docs/l3-orchestration-cleanroom-spec-and-assets.md)
5. **Stage 4 / L4 `@sidera/server` & `@sidera/web` 按域装配根、模块化面板与手机远程配对规格**：[docs/l4-app-cleanroom-spec-and-assets.md](docs/l4-app-cleanroom-spec-and-assets.md)
