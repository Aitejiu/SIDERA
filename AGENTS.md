# SIDERA 开发规则（V2 四层正交架构主线）

本仓库为 **SIDERA** 正式主仓（远端 `git@github.com:Aitejiu/SIDERA.git`；历史 V1 架构已完整归档于分支 `archive/legacy-v1-2026-12-21` 与标签 `v0.1-legacy-final`）。

开始任何开发或审查任务前，**必须**先读 [ARCHITECTURE.md](ARCHITECTURE.md)、[docs/layers-capability-and-structure.md](docs/layers-capability-and-structure.md) 与受影响层的规格说明。`/Users/aitejiu/new_repo/*` 参照仓保持只读。

## 1. 四层正交包边界与下层封版铁律（`pi-mono` 同款单仓独立子包）

1. **四层单向依赖（严禁跨包相对路径或 `/src/` 深层私有导入）**：
   - **L1 `@sidera/runtime`**（`packages/runtime`）：多厂商 CLI 物理挂载与会话流抹平层（0 数据库、0 策略大脑）；
   - **L2 `@sidera/agent`**（`packages/agent`）：无头单智能体 Harness、权威公共账本、跨 CLI 热切、三阶段插件槽；
   - **L3 `@sidera/orchestration`**（`packages/orchestration`）：多智能体协同五大正交底层原语（席位、消息总线、任务租约、Git Worktree、事件唤醒与门禁）；
   - **L4 `@sidera/server` & `@sidera/web`**（`apps/server`、`apps/web`）：唯一装配根、按域直连服务端模块、兄弟隔离前端工作台面板与外围工具（远程配对、工作区抽屉、交互终端、对等联邦与单遍流式快传）。
2. **下层封版 `0 diff` 硬门禁**：开发上层功能时，已封版锁定的下层包默认只读冻结（由 `scripts/check-boundaries.mjs` 机械校验）。未经事先向 `Main` 提交跨层变更申请并单独立项重锁前，擅改下层代码一律在 CR 直接打回。
3. **保护本机真实宿主环境与线上服务**：任何测试或实验严禁向 `~/.claude`、`~/.codex`、`~/.gemini`、`~/.config/opencode`、`~/.local/share/opencode`、`~/.pi`、`~/.dsh`、`~/.agents` 写入文件；严禁在单测中触碰线上 `:4519` 服务或其数据目录（默认 `~/.sidera-v2`），一律使用隔离临时目录与随机端口。

## 2. 六角色分工与当前绑定模型

权威治理真相源位于本地私有目录 [docs/private/development/roles-and-verification-governance.md](docs/private/development/roles-and-verification-governance.md) 与 [docs/private/development/herdr-team.json](docs/private/development/herdr-team.json)。派发任何角色前必须先运行 `node docs/private/development/verify-role-binding.mjs` 通过校验后再发送 `GO`：

- **`Main`（`Manager`，终端 `t3d`）**：`Antigravity CLI`（会话 `4cfdcf58-35a3-4abb-925f-1925aee066e3`）。负责需求、架构、有界工单规划、审查研判与终验；不写产品实现代码或单测，派发后保持空闲由 `hc send t3d` 事件唤醒。
- **`Executor`（`Executor`）**：`OpenCode CLI` `opencode-go/deepseek-v4.1-flash#max`（`env OPENCODE_CONFIG_CONTENT='{"model":"opencode-go/deepseek-v4.1-flash"}' opencode --auto`）。按有界工单实现代码与白盒测试，模块间复用同一原生会话，完成后通过 `hc send t3d` 通知 `Main`。
- **`Verifier`（`Verifier`）**：`OpenCode CLI` `opencode-go/deepseek-v4.1-flash#max`。仅在隔离临时环境执行黑盒/拟人实测并产出报告，严禁修改产品业务源码。
- **`CodeReviewer` / `QaReviewer` / `UxReviewer`**：`Antigravity CLI` `gemini-4-carbon-medium`（`agy --model gemini-4-carbon-medium --dangerously-skip-permissions`）。只读独立审查，每轮使用全新会话，先读 [REVIEW.md](REVIEW.md)，完成后通过 `hc send t3d` 回调 `Main`。
- **`UiArchitect`（`UiArchitect`）**：`Codex CLI` `gpt-6.3-astra`（`high`）。前端 UI/UX 探索与视觉精修。

## 3. 提交前必跑四道门禁

1. `npm run build`（`tsc -b` + `@sidera/web` 生产构建零错误）
2. `node scripts/check-boundaries.mjs`（四层依赖、单接缝、兄弟隔离与下层封版 `0 diff` 100% 通过）
3. `npm test`（全仓单元与集成测试 100% 通过）
4. `node scripts/verify-packed-runtime.mjs && node scripts/verify-packed-agent.mjs && node scripts/verify-packed-orchestration.mjs`（L1/L2/L3 独立 `.tgz` 仓外消费者拆包实测 PASS，且 `git status --short` 100% 干净）

## 4. 私有资料

`docs/private/` 保存本地设计、工单、角色治理、运行/审查证据与进度（已在 `.gitignore` 忽略，保持本地不推送远端）。
