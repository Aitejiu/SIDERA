# SIDERA V2 架构、开发工作流与现行/归档规范总导航

> **用途**：本文件是 SIDERA 新仓（V2 四层正交架构）的**文档总入口**。任何人在新仓开发、规划或审查前，打开本文件即可在 30 秒内确认：**① 四层架构边界与目录路由在哪、② 哪些老仓打磨好的产品/UI/旁支规范现行有效且归哪一层支撑、③ 哪些老 V1 文档已被新 L1–L3 取代归档、④ 六角色按认知梯度如何分工推进**。

---

## 1. 公开核心架构与四层规格（Git 跟踪）

| 文档 | 覆盖范围 |
| :--- | :--- |
| [../AGENTS.md](../AGENTS.md) | **全局开发总则**：四层封版红线、高阶主控定契约图纸 vs 轻量执行做机械编码的脑手分离原则、老仓 L4 完整复用与下层上报规则、特性分支/Herdr Space 工作流、六角色绑定与四道提交门禁 |
| [../ARCHITECTURE.md](../ARCHITECTURE.md) | **四层正交架构总纲**：双向解耦试金石（向上可抛、向下可换）、真接缝隔离、L1–L4 职责边界与负面清单 |
| [../REVIEW.md](../REVIEW.md) | **白盒代码审查规范**：合同核对、Rule 7 耦合扩散度、静态/定向 Guard 消融、HERO 反过度防御 |
| [layers-capability-and-structure.md](layers-capability-and-structure.md) | **全栈能力清单、标准包目录与 30 秒变更路由速查表**（改任何功能前先查此表锁定唯一目标层与目录） |
| [l1-runtime-cleanroom-spec-and-assets.md](l1-runtime-cleanroom-spec-and-assets.md) | **L1 `@sidera/runtime`**（`packages/runtime`）：多厂商 CLI 物理挂载与持续会话流抹平层规格 |
| [l2-agent-cleanroom-spec-and-assets.md](l2-agent-cleanroom-spec-and-assets.md) | **L2 `@sidera/agent`**（`packages/agent`）：单智能体共享装备仓、权威公共账本、跨 CLI 差集接力与三阶段插件规格 |
| [l3-orchestration-cleanroom-spec-and-assets.md](l3-orchestration-cleanroom-spec-and-assets.md) | **L3 `@sidera/orchestration`**（`packages/orchestration`）：多智能体协同五大正交底层原语规格 |
| [l4-app-cleanroom-spec-and-assets.md](l4-app-cleanroom-spec-and-assets.md) & [l4-v2-full-workbench-spec.md](l4-v2-full-workbench-spec.md) | **L4 `@sidera/server` & `@sidera/web`**（`apps/server`、`apps/web`）：唯一装配根、按域隔离模块与模块化工作台外壳规格 |

---

## 2. 本地详细产品/UX/旁支规范与历史归档状态总表（`docs/private/`）

本地 `docs/private/`（Git 忽略，所有 Git Worktree 通过软链共享同一目录，详表见 `docs/private/README.md`）已按 **「现行有效 vs 历史淘汰归档」** 完成分类重整：

### 2.1 现行全局工作流、角色治理与视觉系统真源（**ACTIVE**）
- **六角色治理与门禁**：`docs/private/development/roles-and-verification-governance.md`、`herdr-team.json`、`verify-role-binding.mjs`、`iteration-rules.md`
- **黑盒能力一次测通锁存表**：`docs/private/testing/capability-verification-matrix.md`
- **全站唯一视觉系统真源**：`docs/private/specs/00-workflow-and-design/DESIGN-V2.md`（三级冷中性灰阶、字号底线 `>=12px`、反套娃卡片 `boxedGroups=0`、对比度 `>=4.5:1`）
- **产品北极星与双轨流程**：`docs/private/specs/00-workflow-and-design/2026-12-05-product-ux-north-star-and-workflow.md`
- **拟人实操验收剧本**：`docs/private/specs/00-workflow-and-design/2026-12-09-human-daily-use-simulation-playbook.md` & `2026-12-09-devnote-three-act-dogfood-playbook.md`

### 2.2 现行有效 L4 工作台 UI/UX 与纯 L4 旁支能力规范（**ACTIVE —— 保留 100% 老仓打磨体验，底层换接 V2 L1–L3**）

> **核心准则**：以下 `docs/private/specs/01-active-l4-workbench/` 中的 **全部前端 UI/UX 交互、接口字段与纯 L4 旁支能力均现行有效**；其中曾引用的老仓旧 `@sidera/{runtime,catalog,chat}` / 全局 SQLite 内核已由 V2 `L1–L3` 取代，具体换底图纸统一遵循 `2026-12-22-l4-legacy-transplant-and-seam-blueprint.md`。

| L4 业务域 | 现行有效规格书（位于 `docs/private/specs/01-active-l4-workbench/`） | V2 底层归属与接缝关系 |
| :--- | :--- | :--- |
| **L4 全局换底与底座补齐总蓝图** | `2026-12-22-l4-legacy-transplant-and-seam-blueprint.md` | 统领 L1/L2/L3 底座 10 项原子接口补齐、L4 三域老仓代码平移与影子表清理、全站逐级返回 UX 落地 |
| **运行时中心、Magpie 费用看板与批量更新** | `2026-12-14-runtime-hub-v2-magpie-analytics-and-batch-updates-spec.md`（参照 `references/magpie-study.md`） | CLI 探测/认证/模型/配额直连 **`L1`**（禁 `openSession`）；历史日志/`node:sqlite` 只读采集、`CostSplit` 计费、`<15ms` 快照缓存与多包管理器更新器属 **纯 `L4` 旁支**；内部会话用量读 **`L2`** 账本 |
| **多机统一全景工作台与跨机资产分发** | `2026-12-16-dual-plane-multimachine-federation-blueprint.md`、`2026-12-16-wave-h-multi-machine-unified-workbench-spec.md` | **纯 `L4` 外围模块**（双向 `sidera-federation/1` 隧道、`panorama_sync`、单跳 `/api/m/:machineId/*` 代理、条件分发，通过 `composition.ts` 窄只读摘要 Port 汇总本机状态） |
| **对等互联与单遍流式快传** | `2026-12-16-wave-i-peer-ux-contextual-transfer-and-mobile-upload-spec.md` | **纯 `L4` 外围模块**（6 位加入码、P2P 直连竞速、单遍流式传输、手机大文件上传） |
| **手机扫码远程配对与移动端适配** | `2026-12-16-wave-f-mobile-pwa-and-remote-pairing-spec.md` | **纯 `L4` 外围模块**（扫码/短码配对、HttpOnly 鉴权、设备吊销、macOS `caffeinate` 防休眠） |
| **项目主页、并行需求空间 V2 与技能更新中心** | `2026-12-15-long-term-project-home-autonomy-and-skill-hub-spec.md`、`2026-12-16-parallel-demand-space-v2-spec.md`、`2026-12-15-collab-v2-task-space-conventions-and-squad-spec.md` | 席位权限收窄、信箱、任务 DAG 租约锁、Fail-Closed Git Worktree、事件唤醒与卡点直连 **`L3`**；角色目录读 **`L2`**；远端 Git/归档技能更新器属 **`L4`** |
| **智能体工作室、AI 辅助创建、技能/MCP 导入与记忆** | `2026-12-06-subproject-1-multica-agent-studio-and-runtime-handoff-spec.md`、`2026-12-07-non-chat-studio-and-human-sim-loop-spec.md` | 角色配置单、单源技能仓、MCP 注册/探针、宿主机技能/MCP 扫描与加密凭据库直连 **`L2`** |
| **三栏对话工作台与工作区文件/Git 抽屉** | `2026-12-05-wbx-precision-three-column-studio-spec.md`、`2026-12-07-multica-ui-alignment-and-terminal-removal-spec.md`、`2026-12-10-ux-handy-1-2-3-human-ergonomics-spec.md`、`2026-12-12-workspace-file-header-and-branch-lanes-spec.md` | 会话流、权威公共账本、跨 CLI 差集接力与三阶段插件直连 **`L2`**；132KB 安全文件树/Git Diff 检视器、本地应用打开与系统目录选择器属 **纯 `L4`** |
| **工作区 PTY 交互终端抽屉** | `2026-12-13-workspace-terminal-drawer-spec.md` | **纯 `L4` 外围模块** |
| **跨对话分享快照与全局右键菜单** | `2026-12-14-share-block-and-context-menus-spec.md` | 读 **`L2`** 会话账本生成 `<sidera-shared-context>` 只读信封，分享授权记录存 **`L4`** |

### 2.3 已淘汰归档的老 V1 文档（**ARCHIVED —— 不再作为现行架构依据**）
- 位于 `docs/private/archive/v1-superseded-specs/`（共 16 份早期单体原型、旧含 SQLite 的 `@sidera/runtime`、旧 `@sidera/chat` 过渡方案及早期协同总线初稿）：其底层机制已分别被净室封版的 **`L1` / `L2` / `L3`** 正式取代，UI 有效部分已全部沉淀入上表 `01-active-l4-workbench/`，仅留作历史备查。
- 位于 `docs/private/archive/v1-api-docs/`（老仓 `docs/api/*.md` 备份）：仅作 L4 前后端既有 HTTP 字段兼容核对参考。

---

## 3. 脑手分离工作流速览（为什么规划/文档由 `Main` 做，机械施工由 `Executor` 做）

1. **高阶决策与图纸层（`Main` + `UiArchitect`）**：
   - `Main` 包揽全部规范文档维护、老仓代码去留甄别、跨层 TypeScript 接口定义与逐文件迁移接线图纸，并在每个阶段开工前与用户完成确认硬停点；
   - `UiArchitect`（`Codex 6.3 Astra High`）包揽新交互结构与跨页 UX（如全站逐级返回导航、Magpie 模型悬停联动柱状图）的精确组件/几何/状态机图纸。
2. **机械编码与靶场采证层（`Executor` + `Verifier`）**：
   - 在独立特性分支 Worktree 与可见 Herdr Space 中，严格按锁死图纸与 `Write Allowlist` 实施编码、白盒单测与隔离黑盒脚本执行；遇图纸外缺口立即停下通过 `hc send t3d` 回报 `Main`，零猜测、零越界。
3. **独立三轨把关层（`CodeReviewer` + `QaReviewer` + 按需 `UxReviewer`）**：
   - `CodeReviewer`（`Antigravity Carbon Medium`）审白盒合同、Rule 7 耦合度与静态消融；
   - `QaReviewer`（`Codex 6.3 Astra Medium`）派 `Verifier` 跑增量功能黑盒并审定证据锁存 `LOCKED_PASS`；
   - `UxReviewer`（`Codex 6.3 Astra Medium`）对有 UI 改动的分支做双视口双主题实景验收；
   - 三轨全绿且四道门禁通过后由 `Main` 合入 `main` 并即刻回收该特性分支的 Herdr Space 与 Worktree。
