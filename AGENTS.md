# SIDERA 开发规则（V2 四层正交架构主线）

本仓库为 **SIDERA** 正式主仓（远端 `git@github.com:Aitejiu/SIDERA.git`；历史 V1 架构已完整归档于分支 `archive/legacy-v1-2026-12-21` 与标签 `v0.1-legacy-final`）。

开始任何任务前，**必须**先读 [ARCHITECTURE.md](ARCHITECTURE.md)、[docs/README.md](docs/README.md)、[docs/layers-capability-and-structure.md](docs/layers-capability-and-structure.md) 以及本地私有总目录 [docs/private/README.md](docs/private/README.md) 中对应的现行规格书。`/Users/aitejiu/new_repo/*` 参照仓保持只读。

---

## 1. 四层正交包边界与下层封版铁律（`pi-mono` 同款单仓独立子包）

1. **四层单向依赖（严禁跨包相对路径或 `/src/` 深层私有导入）**：
   - **L1 `@sidera/runtime`**（`packages/runtime`）：多厂商 CLI 物理挂载与会话流抹平层（0 数据库、0 策略大脑、0 用量报表）；
   - **L2 `@sidera/agent`**（`packages/agent`）：无头单智能体 Harness、共享装备与角色注册表、权威公共账本、跨 CLI 差集接力、三阶段平权插件槽；
   - **L3 `@sidera/orchestration`**（`packages/orchestration`）：多智能体协同五大正交底层原语（席位与权限收窄、消息与频道总线、任务 DAG 与租约锁、排他写锁与 Fail-Closed Git Worktree、事件合并唤醒与 `DecisionGate`）；
   - **L4 `@sidera/server` & `@sidera/web`**（`apps/server`、`apps/web`）：唯一装配根（`composition.ts`）、按业务归属域直连的服务端隔离模块、兄弟隔离前端工作台面板，以及纯 L4 外围工具（多机联邦全景、对等单遍流式快传、手机扫码远程配对、安全工作区文件/Git 抽屉、PTY 交互终端、运行时 Magpie 用量费用看板与宿主多包管理器更新器）。
2. **下层封版 `0 diff` 硬门禁**：开发上层功能时，已封版锁定的下层包默认只读冻结（由 `scripts/check-boundaries.mjs` 机械校验）。未经 `Main` 事先审定并单独立项扩充重锁前，任何工单擅改下层代码一律在 CR 直接打回。
3. **保护本机真实宿主环境与线上服务**：任何测试或实验严禁向 `~/.claude`、`~/.codex`、`~/.gemini`、`~/.config/opencode`、`~/.local/share/opencode`、`~/.pi`、`~/.dsh`、`~/.agents` 写入文件；严禁在测试中触碰本机线上 `:4519` 服务、数据目录（默认 `~/.sidera-v2`）或远端 VPS，一律使用 `/tmp` 隔离临时目录与随机空闲端口。

---

## 2. 认知梯度分工原则（高阶主控定契约与图纸 × 轻量执行做确定性机械施工）

按模型能力梯度严格执行**「脑手分离」**，绝不把架构取舍、文档规范、老代码去留判断或接口设计甩给轻量执行模型自行发挥：

1. **规划、文档、契约设计与决策 100% 由高阶主控（`Main` + `UiArchitect`）亲自完成**：
   - **`Main`** 亲自撰写和维护核心架构与规范文档（`AGENTS.md`、`ARCHITECTURE.md`、`docs/**`、`docs/private/**` 规格书），亲自核查老仓源码与成熟参照仓，亲自把**精确到 TypeScript 类型签名、源/目标文件路径、剥离与保留清单、L1–L3 调用映射表及写路径白名单**的施工图纸写死，再下发执行；
   - **`UiArchitect`** 负责跨页或新交互骨架的 `ego-browser` 实景走查、DOM 几何计算、状态机与 CSS 设计令牌级交互图纸定稿，经 `Main` 审定后作为前端机械施工准绳。
2. **老仓 L4 成熟资产完整复用 × 剥离重叠换接 L1–L3**：
   - L4 开发必须以 `archive/legacy-v1-2026-12-21` 已打磨成熟的 `ui-redesign/src` 与 `apps/server/src` 纯 L4 旁支能力为基准，按 `Main` 制定的逐文件迁移图纸原样复用成熟逻辑，剥离与 L1–L3 重叠的旧内核/全局 SQLite 表及双写影子存储，统一换接 L1–L3 公开接口，严禁凭空重写简陋退化桩。
3. **高内聚低耦合 · 独立深模块与窄接缝（Rule 7）**：
   - 严禁跨模块网状侵入；独立业务域封装在自有模块目录内，仅在 `composition.ts` 通过窄 Port/Adapter 与 1~3 处薄 UI 插槽接入；每份施工单必须显式锁定 `Write Allowlist` 与 `0 diff` 受保护路径。
4. **执行层零猜测与下层缺口强制上报**：
   - `Executor` 严格按已锁死的施工图纸完成确定性代码实现、接线与同步白盒测试；凡遇到图纸未覆盖的老仓边缘分支、规格冲突或 `L1–L3` 缺少必要底层接口，**严禁自行拍板变通、严禁在 L4 硬凑猜测/降级补丁、严禁私改下层**，必须立即停下通过 `hc send t3d` 上报 `Main` 裁决（涉及产品范围或体验取舍时由 `Main` 与用户讨论拍板）。

---

## 3. 特性分支 / Herdr Space 隔离工作流与六角色模型绑定

权威治理台账位于 [docs/private/development/roles-and-verification-governance.md](docs/private/development/roles-and-verification-governance.md) 与 [docs/private/development/herdr-team.json](docs/private/development/herdr-team.json)。

### 3.1 分支与工作空间生命周期
1. **开工前硬停点**：每个阶段或并行分支组开工前，由 `Main` 呈交问题拆解与正交分支计划，**经用户确认后**方可建分支派单。
2. **专用特性分支 + 独立 Worktree + 独立 Herdr Space**：每次开发从最新 `main` 切专用分支与独立 Git Worktree（`/Users/aitejiu/.herdr/worktrees/sidera/<slug>`，软链共享 `docs/private`）及同名可见 Herdr Space（`Mac | sidera (<slug>)`）；写路径 0 交集的正交分支可并行推进；分支验收合入 `main` 后即刻关闭回收对应 Space 与 Worktree。
3. **派发前硬校验**：派发任何角色前必须先完成**零工具 `READY` 握手**并运行 `node docs/private/development/verify-role-binding.mjs` 通过校验，否则严禁发送 `GO`。

### 3.2 六角色职责与当前绑定模型

| 角色名（Herdr Tab） | 当前绑定 CLI 与模型 | 核心职责与边界 |
| :--- | :--- | :--- |
| **`Main`**（`Manager`，`t3d`） | `Antigravity CLI`（会话 `4cfdcf58-35a3-4abb-925f-1925aee066e3`） | 架构决策、规范与文档编写、老仓去留筛选、精确接口/施工图纸制定、下层扩充审批、审查研判与终验合入；不写业务代码，派发后保持空闲由 `hc send t3d` 事件唤醒 |
| **`UiArchitect`**（`UiArchitect`） | `Codex CLI` `gpt-6.3-astra`（`high`） | 跨页或新 UI/UX 交互骨架先行实景走查、几何计算与精确组件/状态机图纸定稿（只读仓库源码 `0 diff`） |
| **`Executor`**（`Executor`） | `OpenCode CLI` `opencode-go/deepseek-v4.1-flash#max` | 按 `Main`/`UiArchitect` 写死的施工图纸与 `Write Allowlist` 机械落地实现代码与同步白盒单测；同分支多轮修复复用同一原生会话，遇缺口即刻上报 `Main` |
| **`Verifier`**（`Verifier`） | `OpenCode CLI` `opencode-go/deepseek-v4.1-flash#max` | 承接 `QaReviewer` 黑盒验证计划，仅在 `/tmp` 隔离目录 + 随机端口 + `ego-browser` 独立 TaskSpace 运行实测脚本采证，**严禁修改业务源码** |
| **`CodeReviewer`**（`CodeReviewer`） | `Antigravity CLI` `gemini-4-carbon-medium` | 每轮全新独立会话，先读 [REVIEW.md](REVIEW.md)，纯只读执行白盒合同、Rule 7 耦合扩散度、静态/定向 Guard 消融与 HERO 反过度防御审查 |
| **`QaReviewer`**（`QaReviewer`） | `Codex CLI` `gpt-6.3-astra`（`medium`） | 每轮全新独立会话，只读制定本分支增量功能黑盒计划直发 `Verifier` 实测并独立审定证据/截图，通过项锁存入 `docs/private/testing/capability-verification-matrix.md` |
| **`UxReviewer`**（`UxReviewer`） | `Codex CLI` `gpt-6.3-astra`（`medium`） | 按需局部触发（`apps/web` `0 diff` 免除）；每轮全新独立会话，仅对本分支改动页面在 `ego-browser`（`1440×900` & `390×844` × Light/Dark）按 `DESIGN-V2.md` 与双大厂规范实景审查 |

- **修复轮次（R2/R3，最多 3 轮）**：严格执行定点增量复核（用 SHA-256 锁存上一轮已通过证据，仅复测上一轮 `REPAIR` 阻断项与改动直接影响面）。

---

## 4. 提交前必跑四道门禁

1. `npm run build`（`tsc -b` + `@sidera/web` 生产构建零错误）
2. `node scripts/check-boundaries.mjs`（四层依赖、单接缝、兄弟隔离与下层封版 `0 diff` 100% 通过）
3. `npm test`（全仓单元与集成测试 100% 通过）
4. `node scripts/verify-packed-runtime.mjs && node scripts/verify-packed-agent.mjs && node scripts/verify-packed-orchestration.mjs`（L1/L2/L3 独立 `.tgz` 仓外消费者拆包实测 PASS，且 `git status --short` 100% 干净）

---

## 5. 文档与私有资料结构

- 公开架构、各层规格与老文档现行/归档总导航见 [docs/README.md](docs/README.md)。
- `docs/private/` 保存本地详细产品/UI 规格书（`specs/00-workflow-and-design/`、`specs/01-active-l4-workbench/`）、历史淘汰归档（`archive/`）、参照研究（`references/`）、角色治理（`development/`）与实测证据（`evidence/`、`testing/`），已在 `.gitignore` 忽略，保持本地不推送远端。
