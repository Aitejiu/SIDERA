# 聊天管理模块

更新：2026-11-13（W05 工程）。公共包 `@workbench/chat`。

## 所有权

聊天、有序输入队列、暂停/继续、聊天级 model/thinking 覆盖、用户可见记录，以及输入与 Runtime operation/execution/native ref 的关联。聊天只是 catalog/runtime 的公开消费者；同一聊天最多一个当前输入/执行，不同聊天的容量由 Runtime 决定。

## 公开入口

- `createChatModule(options)`：无 database/service 时明确 `not_implemented`；注入 `database + catalog + runtime + defaultWorkspaceDirectory` 时启用持久 service。无数据库打开、Native 启动或秘密读取副作用。
- `ChatService`：create/read/list/rename/archive；submit/inputs/readInput/editPending/withdraw/retry；stop/resumeQueue/settings；records/reconcile/subscribeRecords/close。
- `chatMigrations`：chat 自有 chats/inputs/records/controls 表和游标/唯一索引。
- `ChatDatabase`/SQL 只在 chat 内；server 只注入连接、迁移账本和公开服务。

## 持久队列

- `chat_chats` 保存角色、可选目录、状态、queuePaused、设置、revision、当前输入/执行/native ref、Runtime 记录游标和停点。
- `chat_inputs` 保存稳定 inputId、kind/text、queueOrder、status、revision、operation/execution、原 retry 关联和 disabled submit 的 request hash。
- `chat_records` 按 chat 递增 cursor 保存控制事实和 Runtime 公开事件投影；`(executionId, runtimeSequence)` 唯一。
- `chat_controls` 保存 stop operation 的幂等 receipt。

同一聊天事务内只 claim 一个队首；解析 Catalog 当前 role revision 与 chat overrides 后才调用 Runtime。accepted/unknown 不复用旧 operation；只有明确 busy（零 Native 受理）保留原输入并在后续容量 tick 用新 operation。accepted 后由唯一可关闭 module 观察循环按 Runtime.events 分页增量读取并更新记录；不运行第二个 Native kernel。`queuePaused` 只阻止下一输入派发，当前执行的恢复、记录尾部补页和 stop 收尾继续调度；`runtime_cursor < lastEventSequence` 时保留 current claim。stop 控制保存原 target input/execution，held start 迟到 execution 后接续原目标；target 在 Catalog/Runtime 调用前被拒绝、原 start/getOperation 确定 busy（零 Native 受理）或 rejected 时，在对应 admission 转移事务中按无执行停止语义收敛为 `target_not_started`，不冒称 Native ACK；busy 保留真实 operation、回 pending 并清除上一 admission 的 resume 许可；start/getOperation 结果在同一事务首次写前核对 chat/current input/input ownership/captured operation，旧 facade 回执不能修改新一代 claim 或 control。Runtime interrupt 返回 stopped 时控制仍等 records 尾部 gate，并只为匹配的原目标恢复一次有界观察（含已静止的 unknown），观察完成后才 stopped；终态重放只返回原 receipt。startup 对带 executionId 的 unknown 关联做每实例一次的有界核对。`ChatService.close()` 先停止 timer/新派发、取消 records observers、释放 stop/reconcile 等 Chat 自有 HTTP 等待，但不阻塞在可能依赖 Runtime.close 的外部调用上；tracked task 都观察 rejection，并在任何后续 DB 访问前检查 closed。server 再按既有顺序关闭 Runtime 和 DB。

## 依赖

- 允许依赖：`@workbench/catalog`、`@workbench/runtime` 的公开入口和 Node 标准库。
- 禁止依赖：server/web；不直接导入 SQLite 驱动、Runtime/Catalog store、原生协议或秘密后端。
- 基础无 Web 宿主可只装配 Catalog/Runtime，不创建 chat。
