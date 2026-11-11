# Runtime 接入模块

更新：2026-11-11（W01）。公共包 `@workbench/runtime`。

## 所有权

安装发现、能力描述、原生适配、执行/Session/进程生命周期和公开运行事件。Runtime 接收已解析设置、用户输入、工作目录、原生续接引用和注入的凭据/资源端口；它不导入 catalog/chat 的内部对象或存储，也不拥有聊天队列。

## 公开入口

`packages/runtime/src/index.ts` 导出 `workbench.v1` 可序列化合同与工厂：

- `createRuntimeModule(options)`：不打开数据库、不读凭据、不探测原生安装、不启动进程。
- `RuntimeRegistry.list()` / `describe(runtimeId)`：静态注册的 Runtime 描述和能力。
- `RuntimeExecutionGateway`：`start`、`observe`、`events`、`interrupt`、`replyApproval`、`reconcile`、`moveSession`。聊天与无聊天宿主共用这一个入口。
- `ResolvedExecutionSettings`、`RuntimeExecutionRequest`、`ExecutionStartReceipt`、`ExecutionSnapshot`、`ExecutionEvent`、`StopReceipt` 等。

W01 默认 gateway 明确返回 `runtime_unavailable` / `not_implemented`，不显示成功假数据；真实 OpenCode 适配在 W04 接入。模块迁移为空数组，表归本模块所有。

## 依赖与副作用

- 允许依赖：无（只使用 Node 标准库和下层的原生适配器）。
- 禁止依赖：catalog、chat、server、web。
- 公共导入不得读取秘密、启动原生进程或访问数据库。headless 宿主测试覆盖导入和组合。

## 与 SIDERA 合同的语义映射

| SIDERA（Python 公开合同） | 工作台 | 说明 |
| --- | --- | --- |
| `RunStart(operation_id, profile_ref, grant_id, instructions, text, workspace, ...)` | `RuntimeExecutionRequest(operationId, runtimeId, input.text, workspaceDirectory, settings)` | 工作台角色/资源解析由 catalog 完成后传入；不导入 Task/Planner 类型 |
| `StartReceipt.status` accepted/busy/rejected/unknown | `ExecutionStartReceipt.status` 同名 | 收到 HTTP 受理不等于执行成功；`accepted` 必须带 executionId |
| `RunSnapshot(run_id, state, last_event_sequence, ...)` | `ExecutionSnapshot(executionId, state, lastEventSequence, ...)` | execution 是单轮，旧 Run 可含多轮；宿主适配层保存映射 |
| `RunEvent(run_id, sequence, kind, data)` / `EventPage` | `ExecutionEvent(executionId, sequence, kind, data)` / `ExecutionEventPage` | 顺序、真实原生关联、缺失/截断显式；不把不同事件压成同名不同义 |
| `RunInterrupt` / `InterruptReceipt` / `RunStop` / `StopReceipt` | `interrupt(executionId, operationId)` / `StopReceipt` | 原生确认后才报告 stopped |
| `RunRecover` / `RecoveryReceipt` | `reconcile(executionId)` | 不明结果保持待核对，不自动重发 |
| `HarnessAdapter` | `RuntimeAdapter` + gateway（W04 扩展） | 适配器内封装厂商协议；上层不出现厂商分支 |
| `ProfileRef` / `ResourceRef` | catalog 的 `RoleRef` / `ResourceRef`（含 revision） | 稳定 UUID；原生 Session 引用不透明 |

字段命名按新产品规范，不宣称与 SIDERA v1 已 wire 兼容；转换由未来宿主适配层显式完成。

## 原生适配

W02 的 OpenCode 协议探针位于 `src/adapters/opencode`。探针代码和证据不放公共入口的默认导入路径，避免导入模块即探测安装。

### W02-F1 安全探针边界

- `probe-policy.ts` 提供方法/路径 allowlist：仅 GET 元数据与 POST create/move/model/agent/interrupt；prompt、command、synthetic、shell、审批、inbox/resume、fork、compact、revert、event 等在 fetch 前拒绝。探针没有任意 URL/原生操作入口。
- 新 Session 必须在 create 时携带显式 `opencode-go/deepseek-v4.1-flash#max`，读回核对；模型目录未 ready 时只做 metadata-only，不用免费默认模型替代。
- `probe-safe-client.ts` 只暴露 named safe-empty 操作，校验 owned manifest（probeRunId/metadata/title/allowed dirs）、idle 和 empty；旧 W02 Session 只读。
- 初始 location 的 Skill/MCP 列表可能短暂为空；`readScopeInventory` 重试，空列表标 unconfirmed，不能算隔离通过。
- F1 仅做元数据检查；真实 Skill/MCP、活动中断、审批和跨 Git 根迁移留 W04/W08/W11。

