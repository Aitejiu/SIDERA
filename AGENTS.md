# SIDERA Cleanroom 开发规则（`cleanroom/v2`）

本工作树（`/Users/aitejiu/.herdr/worktrees/sidera/cleanroom-v2`，分支 `cleanroom/v2`）为 **SIDERA 四层正交重构的净室（Cleanroom）开发环境**。

开始任何任务前，先读 [ARCHITECTURE.md](ARCHITECTURE.md) 与当前阶段的规格说明（如 [docs/l1-runtime-cleanroom-spec-and-assets.md](docs/l1-runtime-cleanroom-spec-and-assets.md)）。

## 1. 净室物理隔离红线（绝对遵守）

1. **严禁读取旧业务源码**：任何执行者（`Executor`）、验证者（`Verifier`）或审查者（`CodeReviewer` / `QaReviewer` / `UxReviewer`）**严禁读取、搜索、复制或 `import` `/Users/aitejiu/sidera/packages/*`、`/Users/aitejiu/sidera/apps/*` 或 `/Users/aitejiu/sidera/ui-redesign/*` 中的旧源码与旧测试**。所有经核验可复用的环境事实、CLI 契约与清洗表均已写入本工作树 `docs/` 下。
2. **严禁触碰线上运行环境**：本机 `http://127.0.0.1:4519` 正在运行用户日常使用的主力服务（终端 `t3q`），任何开发或测试严禁连接、重启、停止该端口或读写其数据目录；所有测试与真机实验一律使用 `/tmp/` 下的独立临时目录与随机空闲端口，并在实验结束后完整清理进程与临时目录。
3. **保护本机真实全局配置**：任何测试或真机实验严禁修改或删除用户真实的 `~/.claude`、`~/.codex`、`~/.gemini`、`~/.config/opencode`、`~/.local/share/opencode`、`~/.pi`、`~/.dsh`、`~/.agents` 内容；L1 隔离配置仓一律建立在测试指定的独立 `profileRoot` 目录下（仅允许向用户真实凭据文件创建**只读消费用的软链接**，清理隔离仓时只 `unlink` 软链接本身，绝不跟随软链接删除目标文件！）。

## 2. 六角色分工与当前绑定模型

权威治理文档与实时注册表位于 `/Users/aitejiu/sidera/docs/private/development/roles-and-verification-governance.md` 与 `/Users/aitejiu/sidera/docs/private/development/herdr-team.json`：

- **`Main`（`Manager`，终端 `t3d`）**：`Antigravity CLI`（会话 `4cfdcf58-35a3-4abb-925f-1925aee066e3`）。负责架构、规格、有界工单派发、审查结论研判与阶段终验；不写产品源码或测试，派发后保持空闲等待 `hc send t3d` 事件唤醒。
- **`Executor`（`Executor`）**：`Antigravity CLI` **`gemini-helium-xhigh`**（`agy --model gemini-helium-xhigh --dangerously-skip-permissions`）。按 `Main` 有界工单编写干净实现与完整白盒单测/集成测试，模块间持续复用同一原生会话；完成后通过 `hc send t3d` 汇报 `Main`。
- **`Verifier`（`Verifier`）**：`Antigravity CLI` **`gemini-helium-xhigh`**（`agy --model gemini-helium-xhigh --dangerously-skip-permissions`）。严禁修改产品源码，仅在隔离沙盒目录执行黑盒测试计划与独立消费端（如 `l2-pre`）真机实验并产出实测证据。
- **`CodeReviewer` / `QaReviewer` / `UxReviewer`**：`Antigravity CLI` **`gemini-4-carbon-medium`**（`agy --model gemini-4-carbon-medium --dangerously-skip-permissions`）。只读独立审查，每轮使用全新独立会话，先读 [REVIEW.md](REVIEW.md)，完成后通过 `hc send t3d` 直接回调 `Main`。

所有角色均在可见 Herdr（`herdr-app` / `hc`）终端中运行，任一角色均不得在会话内派生额外子 Agent（不调用 `invoke_subagent` / `swarm`），先零工具 `READY` 并通过 `verify-role-binding.mjs` 校验后再发送 `GO`。

## 3. 代码质量与门禁纪律

1. **高内聚深模块与真接缝隔离**：遵守 [ARCHITECTURE.md](ARCHITECTURE.md) 第 1.3 节与第 3 节；只在外部第三方库/OS 边界设零逻辑 `Port + 单文件 Adapter`，拒绝无意义抽象套娃与过度防御（参见 [REVIEW.md](REVIEW.md) HERO 准则）。
2. **提交前必过门禁**：
   - `npm run build`（含 `tsc -b` 严格编译）零错误；
   - `npm run check:boundaries` 架构与单接缝静态边界检查 100% 通过；
   - `npm test` 全部单元/契约测试 100% 通过；
   - 阶段收口时 `npm run verify:pack` 离线 `.tgz` 外部独立消费者打包安装与运行验证 PASS；
   - `git status --short` 100% 干净（无未跟踪临时文件或构建脏产物残留）。
