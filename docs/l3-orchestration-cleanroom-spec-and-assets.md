# Stage 3 / L3 `@sidera/orchestration` 净室实现规格、成熟项目机制提炼与独立 GUI 验收规范

- **包名**：`@sidera/orchestration`（`packages/orchestration`）
- **核心设计信条**：**L3 只提供 2 个以上 Agent 协同干活通用的 5 个正交底层零件，绝不在内核写死任何单一业务工作流。** 无论是 Orca 式父子拆任务、Raft 式多人圆桌群聊，还是开发 × 独立只读审查闭环，都是调用方对这 5 个零件的自由组合；未来拓展任何新协作玩法，L1、L2、L3 核心代码均无需修改。
- **严格依赖与下层冻结边界**：
  - 允许的同仓依赖：**仅 `@sidera/agent`**（且全包 `src/**` 仅限 `packages/orchestration/src/adapters/l2-actor.ts` **单文件**导入）；
  - **下层双包零改动红线**：整个 Stage 3 开发期间，`packages/runtime`（相对 `5d559193dc4f8ebe5fadde42cb494f36d727b06e`）与 `packages/agent`（相对 `4bfd0cf182e75bd9ceae3ea7f274d061b92d8f3e`）**均必须保持严格 `0 diff`**（由 `scripts/check-boundaries.mjs` 与 `scripts/verify-packed-orchestration.mjs` 自动硬拦截）；
  - **禁止依赖**：`@sidera/runtime`（不越级跨层直连 L1）、`@botiverse/oar`、`better-sqlite3` / `node:sqlite` / ORM、Fastify/Express/Hono Web 框架、React/DOM 前端库。

---

## 1. 从 6 个成熟职业项目源码提炼并落地的底层机制

| 编号 | 来源项目与机制 | 提炼进 L3 原语的核心规则 | 落入 L3 的目标原语 |
| :--- | :--- | :--- | :--- |
| **M1** | **Strands + OpenRig**：稳定席位（Seat）与单调权限收窄 | 席位（`SeatDefinition`）是逻辑角色与通信地址（可换底层 L2 会话或 CLI）；当席位 A 委派/唤醒席位 B 时，有效权限取 `narrowPermissions(A.permissionCeiling, B.permissions)`（`read-only` 永远覆盖 `full-access`/`inherit`，`disallowedTools` 取并集，`writablePaths` 取交集），杜绝借派生子任务越权。 | `src/primitives/seats/` |
| **M2** | **Munder Difflin (`hive.ts`) + Orca (`bot-request-store.ts`)**：言语行为类型化信箱与截止时间结算 | 1. 每封点对点信件带 `MessageAct`：需回复类（`request \| query \| propose`）与终态通知类（`inform \| agree \| refuse \| done \| note`）；<br>2. `sendKey` 幂等去重（同一轮未结清前重复发送同一 `sendKey` 直接去重）+ `maxAutonomousHops`（默认 `8` 跳）防两台 Agent 无限乒乓死循环（人类/外部注入消息重置 `hops = 0`）；<br>3. 截止时间结算 `settleInbox(seatId, { beforeTimestamp?, onlyMessageIds? })`：只归档本轮已交付信件，交错到达的新消息保留未读，且若席位关闭/释放时有未回复的 `request/query`，自动产出 `unanswered[]` 通知发件人。 | `src/primitives/bus/` |
| **M3** | **Multica (`Squad Leader`) + Raft + Orca (`bot_groups`)**：公共讨论频道三阀门防惊群 | 公共频道（`Channel`）按递增 `sequence` 记录多方发言，内置 3 种可配置发言阀门防止全员同时抢答烧穿额度：<br>• `mention_only`：仅唤醒被显式 `@seatId` 点名的席位；<br>• `moderator`：未显式点名的发言**仅唤醒单一 `moderatorSeatId`（主持人/组长）**做评估或点名路由；<br>• `round_robin`：按给定顺序每次只唤醒下 1 个席位，达 `maxRounds` 自动停下。 | `src/primitives/bus/` |
| **M4** | **Orca (`Task` vs `Dispatch`) + Raft (`revision` CAS + `in_review`) + T3 Code (`leaseEpoch`)** | 1. `Task`（需求与 `deps` 前置依赖 DAG，含环检测）与 `DispatchLease`（单次认领尝试，带递增 `leaseEpoch`）分离；<br>2. 所有任务状态与共享 `Blackboard` 更新支持 `expectedRevision` 乐观锁 CAS；<br>3. 区分 Worker 自报待审（`in_review`）与验收完成（`completed`）；<br>4. 同一 `retryOf` 重试链连续 3 次失败自动触发 `circuit_broken` 熔断；<br>5. 放弃旧尝试（`fenceDispatch`）立即令旧 `leaseEpoch` 失效，迟到写入返回 `lease_fenced` 拒绝，绝不覆盖新结果，且诚实区分 `exited` 与 `fenced_unverified`。 | `src/primitives/tasks/` |
| **M5** | **Multica + Munder Difflin**：排他写锁与 Fail-Closed Git Worktree 隔离 | 1. 同一物理目录同时最多允许 **1 个 `full-access` 写租约**（允许多个 `read-only` 席位并存观察）；<br>2. 当请求 `isolation: 'worktree'` 时，自动通过 `git worktree add` 创建隔离工作树并提供 `inspectWorkspaceDiff`（`+additions / -deletions` 与变更文件清单）；若目标非 Git 仓库或创建失败，**必须显式抛 `OrchestrationWorktreeError` 拒绝（Fail-Closed）**，严禁静默退回主目录混写。 | `src/primitives/worktrees/` |
| **M6** | **Orca + T3 Code**：零轮询事件合并唤醒与一等公民 `DecisionGate` | 1. 空闲席位**零后台轮询**；来信、频道点名、任务派发或卡点解除时触发响应式唤醒，同一席位空闲期的多条突发待办自动合并为单次唤醒输入，遵守 `seat.onHold` 与 `seat.maxConcurrent`；<br>2. `DecisionGate`（`approval \| clarification \| review \| escalation`）挂起关联任务（`blocked`），解决后自动解除阻塞并按事件唤醒等待席位。 | `src/primitives/wake-and-gates/` |

---

## 2. 核心契约与真接缝架构（`packages/orchestration/src/`）

### 2.1 向下真接缝：`ActorPort` 与 `OrchestrationStorePort`
1. **`ActorPort`**（在 `src/contracts/actor-port.ts` 定义，**零 `@sidera/agent` 类型泄漏**）：
   - `runTurn(request: ActorTurnRequest): Promise<ActorTurnResult>`：在指定席位对应的持久/临时会话上执行一轮唤醒（传入 `runId`、`seatId`、`sessionKey`、`cwd`、`runtimeId`、`profileId?`、`model?`、`effort?`、`prompt`、`appendSystemPrompt?`、`mcpServers?`、`effectivePermissions?`、`signal?`），流式回调 `onEvent?(ActorStreamEvent)`；
   - `interrupt(sessionKey: string): Promise<{ accepted: boolean; reason?: string }>`；
   - `disposeSession(sessionKey: string): Promise<void>`；
   - `dispose(): Promise<void>`。
2. **两个标准 `ActorPort` 实现**：
   - `src/adapters/l2-actor.ts`（`createL2ActorHost`）：**全包唯一 `import '@sidera/agent'` 的文件**。内部创建或包装 L2 `AgentWorkspace`，利用 L2 公开的 `AgentPlugin.onBeforeMount(ctx)` 按 `ctx.sessionId` 动态挂载该席位本轮专属的 `sidera_orchestration` 本地 HTTP MCP 服务配置、协同上下文提示词与收窄后的 `permissions`（对 `antigravity` 自动走 L1 Unix Socket 零凭据桥，对 `codex`/`opencode`/`pi`/`claude` 走 Streamable HTTP，L1/L2 零改动！）；同时保留跨轮复用同一 L2 会话（甚至允许席位中途切换 CLI！）。
   - `src/adapters/fake-actor.ts`（`createFakeActorHost`）：纯内存确定性脚本/回调多 Actor 假宿主，支持在回调中真实调用 `mcpServers` 发起 JSON-RPC 请求、支持并发 barrier 控制与异常注入，毫秒级验证并发竞态与熔断。
3. **`OrchestrationStorePort`**（默认 `src/adapters/fs-orchestration-store.ts`）：
   - 纯本地 `0600` 原子文件落盘（零 SQLite）：
     ```text
     <dataDir>/runs/<runId>/
     ├── state.json                  # Run 元信息、Seats、Tasks、Dispatches、Gates、WorkspaceLeases、Blackboard
     ├── events.jsonl                # 单调递增 seq 的权威协同事件流
     ├── receipts.json               # commandId 幂等回执表
     ├── mailboxes/<seatId>.json     # 各席位 active inbox + settled/archived 信件
     └── channels/<channelId>.jsonl  # 公共讨论频道有序发言流
     ```

### 2.2 席位鉴权本地协同 MCP（`src/core/coordination-mcp-server.ts`）
当 `OrchestrationRun` 唤醒某席位执行回合时，自动为其签发绑定 `{ runId, seatId, dispatchId?, leaseEpoch? }` 的独立 Bearer Token（绝不轻信工具参数自报的 `fromSeatId`！），暴露给真实 CLI 调用的工具集（按该席位 `AuthorityPolicy` 校验权限）：
- `orch_send_mail`（点对点发信：`toSeatId`, `act`, `subject`, `body`, `inReplyTo?`, `sendKey?`）
- `orch_read_inbox`（读取当前收件箱未读/历史信件）
- `orch_post_channel` / `orch_read_channel`（在已加入的公共频道发言 / 按 `afterSequence` 增量读取频道记录）
- `orch_task_list` / `orch_task_create` / `orch_task_claim` / `orch_task_report`（查看任务图、建子任务、领任务、汇报 `in_review | completed | failed`）
- `orch_blackboard_read` / `orch_blackboard_write`（读写共享键值黑板）
- `orch_open_gate`（发起需要人类或协调者拍板的 `DecisionGate`）

---

## 3. 分批实施计划与浏览器多智能体真机 GUI 验收

1. **Batch `L3-A`（契约 + 适配器 + 5 大正交隔离原语 + 独立打包门禁）**：
   - 落地 `packages/orchestration/{package.json,tsconfig.json}`（及根 `tsconfig.json` 1 行 `references`）、`src/contracts/**`、`src/adapters/{fs-orchestration-store,fake-actor,l2-actor}.ts`、`src/primitives/{seats,bus,tasks,worktrees,wake-and-gates}/**` 及 `src/core/hub.ts` 基础组装入口；
   - 重点单测覆盖：权限单调收窄、`sendKey` 去重、`maxAutonomousHops` 防乒乓熔断、`settleInbox` 截止时间交错防吞信与 `unanswered[]` 退信、公共频道 3 种发言阀门防惊群、任务 DAG 环检测与 `revision` CAS、旧 `leaseEpoch` 围栏拒绝、3 次重试 `circuit_broken`、同目录双写拒绝与 Git Worktree Fail-Closed + Diff 统计、`DecisionGate` 阻塞与唤醒队列合并；
   - 通过 `npm run build`、`npm run check:boundaries`（含 L1+L2 双包 `0 diff` 与 5 原语兄弟零互引）、`npm test`、`npm run verify:pack:orchestration`。
2. **Batch `L3-B`（响应式唤醒微内核 + 按席位鉴权 `coordination-mcp-server` + 端到端闭环与重启恢复）**：
   - 完善 `src/core/{coordination-mcp-server,hub}.ts` 的响应式事件唤醒循环（`start` / `deliverExternalMail` / `postExternalChannel` / `dispatchTask` / `resolveGate` / `waitForIdle` / 跨进程重启状态恢复），真实驱动多席位通过 `sidera_orchestration` HTTP MCP 自主收发信、频道讨论、更新任务租约与触发 `DecisionGate`；
   - 全部 6 道门禁全绿（L1 + L2 双包严格 `0 diff`）。
3. **Stage 3 终验：仓外独立浏览器多智能体协同验证台（`l3-verify-gui`，放在 `packages/orchestration` 包外）**：
   - 仅消费打包后的 `sidera-runtime-0.2.0.tgz` + `sidera-agent-0.2.0.tgz` + `sidera-orchestration-0.2.0.tgz`，在 `ego-browser` 真实浏览器中用**纯前端组合调用 L3 5 个通用原语**实机验证两套截然不同的多智能体玩法（证明 L3 零死绑业务流且扩展自如）：
     - **玩法 A（异构 CLI 圆桌频道讨论）**：仅用 `Seats + Channel (moderator / round_robin) + Wake`，让 `antigravity`、`codex`、`opencode` 在同一公共频道有序接力讨论并把共识写入共享 `Blackboard`（零惊群、零死循环）；
     - **玩法 B（并行 Git Worktree 开发 + 异构 CLI 只读审查 + 人工 Gate 拍板）**：用 `Seats + Tasks + Worktree + Mailbox + DecisionGate`，让 `codex` 在独立 Git Worktree 写代码提审（`in_review` + 展示真实 Git Diff `+additions/-deletions`），自动唤醒只读 `Reviewer`（`pi` / `antigravity`）审查并开启 `DecisionGate`，在网页上点击拍板通过后任务闭环 `completed`！
