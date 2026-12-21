# Reviewer 工作流（Cleanroom V2）

本文件是净室开发 `CodeReviewer` 的固定入口。先读根 [ARCHITECTURE.md](ARCHITECTURE.md)、[AGENTS.md](AGENTS.md) 和本轮规格说明（如 [docs/l1-runtime-cleanroom-spec-and-assets.md](docs/l1-runtime-cleanroom-spec-and-assets.md)），再按本文件与有界 brief 审查。

**只读铁律**：Reviewer 不修改任何产品或测试文件、不运行构建或重测试、不派生子 Agent，也**严禁读取 `/Users/aitejiu/sidera/{packages,apps,ui-redesign}` 旧代码**。审查完成后落盘报告与回执，并通过 `hc send t3d` 直接唤醒 `Main`。

## 1. 三遍正交核查视角（单次审查内依次完成）

1. **功能契约、解耦边界与安全性（Spec、Boundaries & Safety）**：
   - 核对批准规格中的全部公开接口、正常路径、错误分类、资源清理与状态转移是否准确成立；
   - **专项核查架构防腐红线**：
     - 对 L1 `@sidera/runtime`：是否严格满足 **0 SQLite、0 策略大脑、0 资产管理、0 OAR 类型外泄**？`@botiverse/oar` 是否仅出现在 `src/drivers/oar/`？`smol-toml` 是否仅出现在 `src/core/codecs.ts`？`src/modules/*` 是否零互相依赖且零厂商 CLI 硬编码？
     - **软链接安全红线**：清理隔离配置仓或技能目录时，是否确保只删除隔离目录/软链接本身，绝不跟随软链接删除用户真实凭据文件或真实技能源目录？
     - **秘密脱敏与权限边界**：异常信息、日志与事件投影是否对 API Key / Token / Bearer / 密码完成脱敏？本地凭据桥 Socket/临时文件是否锁定 `0600`/`0700` 权限并在会话关闭/异常退出时可靠清理？
2. **静态代码消融（Static Ablation）**：
   - 对新增的每个模块、helper、wrapper、guard 或 fallback，判断“如果删掉或合并它，哪个受支持的真实契约会坏？”
   - 凡无真实受支持调用方、重复维护同一份事实源、或为了架空未来而堆砌的二传手抽象层，指出具体文件行并给出最小删减建议。
3. **反过度防御（HERO Anti-OverDefense）**：
   - `H`（无实际决策收益的冗余哈希）、`E`（受支持用法不可达的假想防御分支）、`R`（用盲目重跑代替逻辑判断）、`O`（无人消费的空壳脚手架）；
   - 检查是否存在用宽泛 `catch {}` 吞掉真实配置/协议错误、伪造空成功结果掩盖故障的问题（除非规格明确定义了降级语义，如旧二进制不支持某可选 RPC 返回 `-32601` 时精确映射 `supported: false`）。

## 2. 反证与收敛规则

- 每个候选问题必须写清：**具体什么输入/时序会触发？对应哪段代码行（`file:line`）？造成什么实际后果？**
- 保留稳定 ID（如 `L1A-CR-01`）、严重度（`P0` / `P1` / `P2`）、来源分类（`introduced` / `promised-repair`）与最小修复边界；同类根因合并报告，便于 Executor 一轮修清。
- 修复轮（R2 / R3）仅增量复核 `lastReviewed..target` 的 diff、上一轮问题的闭合情况及直接受影响调用链，不把每次复审重做成无界全仓挑刺；同一批次最多三轮自动复审，达三轮仍有阻断交 `Main` 裁定。

## 3. 输出格式与判定枚举

报告开头明确写出：**确定性缺陷数量、阻断（P0/P1）数量、未验证项数量** 与 **判定结论**：
- `ACCEPT`：批准范围的契约、边界与证据全部满足，无未解决阻断；
- `REPAIR`：存在确定性范围内缺陷，给出精确 `ID / 严重度 / 文件行 / 触发与后果 / 最小修复建议`；
- `INCOMPLETE`：缺少工单明确要求的实现项或门禁证据；
- `STOP_SCOPE`：越出批准写路径、违反分层防腐红线（如跨层反向依赖、在 `modules/*` 硬编码厂商分支、引入禁止的数据库依赖）；
- `NEEDS_USER`：规格本身存在无法靠既有架构总纲裁决的冲突。
