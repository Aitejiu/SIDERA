# 聊天管理模块

更新：2026-11-28（W13-C2 explicit context restart）。公共包 `@sidera/chat`。

## 所有权

聊天、有序输入队列、暂停/继续、聊天级 model/thinking 覆盖、用户可见记录，以及输入与 Runtime operation/execution/native ref 的关联。聊天只是 catalog/runtime 的公开消费者；同一聊天最多一个当前输入/执行，不同聊天的容量由 Runtime 决定。

## 公开入口

- `createChatModule(options)`：无 database/service 时明确 `not_implemented`；注入 `database + catalog + runtime + defaultWorkspaceDirectory` 时启用持久 service。无数据库打开、Native 启动或秘密读取副作用。
- `ChatService`：create/read/list/rename/archive/switchRole/setDirectory/restartContext；submit/inputs/readInput/projectContext/directorySuggestions/editPending/withdraw/retry；stop/resumeQueue/settings；records/reconcile/subscribeRecords/close。注入 `projectRoots` 才额外授权宿主项目根；`directorySuggestions` 仅在 host opt-in 后返回已配置根，不枚举子目录/文件；默认聊天工作区在启动前创建并按构造时真实目录授权。授权根只在构造时固定，后续请求只验证仍与授权一致，不把替换后的链接目标当作新授权。
- `chatMigrations`：chat 自有 chats/inputs/records/controls 表和游标/唯一索引。
- `ChatDatabase`/SQL 只在 chat 内；server 只注入连接、迁移账本和公开服务。

## 持久队列

- `chat_chats` 保存角色、可选目录、状态、queuePaused、设置、revision、当前输入/执行/native ref、Runtime 记录游标和停点。
- `chat_inputs` 保存稳定 inputId、kind/text、queueOrder、status、revision、operation/execution、原 retry 关联、disabled submit 的 request hash，以及可空的 `priority_operation_id` 有效选择标记；该标记不改变 queueOrder/列表顺序，只在同一目录段内供 claim 使用。迁移 `0008` 另加三个可空列 `responsible_role_id`/`responsible_role_revision`/`responsible_runtime_id`：claim 并解析到确定 assignment 后、首次外部 Runtime 派发前按原 input/operation 条件写入；只在三列完整时投影 `ChatInputView.responsibleRole`，旧行不回填、不从当前角色推断。纯 busy（零 Native 受理）原子回队列时清空候选，unknown/可能已受理的操作保留原归属。
- `chat_input_project_refs` 按输入序保存相对路径、可选 1 起始含端行号、解析根、实际选段文本/UTF-8 字节/SHA-256 与观察时间；普通 DTO 只暴露路径、行段、字节和摘要，不返回根路径或整份文件。文本附件使用同一有界读取逻辑核对实际字节，不先整文件读取再相信长度。
- `chat_attachments` 由 Chat 在 `attachmentsDirectory` 的产品自有目录中保存普通文件与 `clientUploadId`/显示名/类型/字节/摘要；`chat_input_attachments` 按输入序保存不可变内容和提交时正文快照。上传独占 temp、流计数/摘要后 publish，同 ID 同字节幂等、不同字节冲突；每文件 100 MiB、每输入 10 项，列表/历史只回元数据，不回主机路径或正文。
- `chat_records` 按 chat 递增 cursor 保存控制事实和 Runtime 公开事件投影；`(executionId, runtimeSequence)` 唯一。
- `chat_controls` 保存 stop、role switch、approval、context restart 等 Chat 自有操作的幂等 receipt；`context_restart` 另绑定失败 input/execution 并保存旧 native ref、边界 sequence 与拒绝原因。
- `chat_directory_commands` 为每个 `/cd` 控制保存 Chat 自有的事实：原 input/operation、请求路径、执行时的 from、唯一解析目标、关联 runtime/native Session、moving/succeeded/rejected/unknown 及原因。目标只在该控制成为队首时按当时聊天目录或默认目录解析一次；无 Session 时直接原子更新目录，不调用 Runtime；有 Session 时复用 Runtime attributed owned/idle move（Chat operationId 只作 attempt 身份，不是授权），消费 Runtime 的 confirmed/refused/unresolved 阶段结果；成功回执带同一 Session 身份和回读确认目标，Chat 不再发第二次通用 Session 读。unknown 只用 move-scoped `verifySessionMove` 核对原 attempt/from/target/reservation，目录相等或旧无绑定行不能确认。无 Session 的绝对授权目标不因旧 cwd 被改名/删除而拒绝；相对路径仍需可解析源。明确失败保留旧目录并暂停；unknown 只允许经 Runtime 只读 Session 回读核对，绝不盲目重发 move 或替换 Session。关闭/重开时仍可凭这条记录恢复并保持队列暂停，直到显式 resume。
- `interruptAndSend` 只提升同 chat 已 durably admitted、仍 pending 的 message；路径 inputId 的正文/refs/attachments/queueOrder 不重建或重读。请求还带 `expectedCurrentInputId`，admission 事务核对当前 input；已换轮返回 `interrupt_target_changed`，零 stop/marker/pause/Runtime。一个事务写入普通 stop control（request hash 区分本操作/目标）和 `chat_inputs.priority_operation_id`，然后复用原 target 的 interrupt、records 尾部与 reconcile。自然完成、unknown/timeout/failed interrupt、generic target_not_started 不会释放；只有原 execution 的真实 interrupted terminal、该 active `/cd` 自己 confirmed commit，或 held start 的 proven busy（零 Native 受理）可释放本操作拥有的暂停。优先只影响同一目录段内 claim，不得越过较早 unresolved `/cd`；claim 不消费 marker，只有 Runtime 受理后原子写回 `consumed`；zero-acceptance busy 保留同段优先权并用原 input 重试。A 的 interrupt uncertain 保留惰性 marker/暂停，不盲发；P 自身 start unknown 保留原 admission/operation 身份并暂停恢复。显式 resume、后续独立 stop、撤回或 P start 确定性失败会写回 `cancelled`。目录编辑/撤回/回读恢复写入的独立暂停清掉旧 stop owner，旧 priority release 不能解除。旧 control 重放只返回原 receipt，不能重新 arm 或解除后续暂停。
- `/cd` 语法只接受独立单行 `/cd` 加一个路径（单个未引号 token 或一整段匹配引号）；不调用 shell、不做变量/通配/替换展开。路径必须落在既有授权根内。普通 message 中出现的 `/cd` 仍是普通正文。编辑/撤回 pending 目录命令会使后续输入保持暂停；重放同 inputId 不重新解析相对路径。

带项目引用或附件的输入先校验有序选择/附件 id 与重复，再在固定授权根和聊天目录的交集内解析；每输入最多 20 项、每源文件 2 MiB、选段合计 256 KiB，最终 prompt 不超过 Runtime 的 100000 UTF-16 单元。Mac 用同一 fd 的 O_NONBLOCK/O_NOFOLLOW_ANY 打开后 fstat 常规文件并读取，不跟随链接、不读目录/设备/管道/二进制；越界、无授权或超限整笔拒绝，不截断。派发只使用已保存的项目/文本附件快照；文本附件不回读文件，PNG 在受理前通过注入的现有 Runtime native capability 端口确认所选 runtime/model 明确支持 image（未知/不支持在首笔 durable input 前拒绝并保留草稿），派发前再用同 fd 正规文件校验 size/SHA/PNG 签名并受每输入 8 MiB 限制；缺失/损坏或后来模型变化在接触 Runtime 前拒绝。重放即使文件已改/删除或目录已换也返回原收据，不同选择为冲突。读文件 await 后先检查模块仍 open，再复核归档和同 id 竞态；关闭/归档窗口不得新增输入或修改 pending。

同一聊天事务内只 claim 一个队首；解析 Catalog 当前 role revision 与 chat overrides 后才调用 Runtime。accepted/unknown 不复用旧 operation；只有明确 busy（零 Native 受理）保留原输入并在后续容量 tick 用新 operation。accepted 后由唯一可关闭 module 观察循环按 Runtime.events 分页增量读取并更新记录；不运行第二个 Native kernel。`queuePaused` 只阻止下一输入派发，当前执行的恢复、记录尾部补页和 stop 收尾继续调度；`runtime_cursor < lastEventSequence` 时保留 current claim。stop 控制保存原 target input/execution，held start 迟到 execution 后接续原目标；target 在 Catalog/Runtime 调用前被拒绝、原 start/getOperation 确定 busy（零 Native 受理）或 rejected 时，在对应 admission 转移事务中按无执行停止语义收敛为 `target_not_started`，不冒称 Native ACK；busy 保留真实 operation、回 pending 并清除上一 admission 的 resume 许可；start/getOperation 结果在同一事务首次写前核对 chat/current input/input ownership/captured operation，旧 facade 回执不能修改新一代 claim 或 control。Runtime interrupt 返回 stopped 时控制仍等 records 尾部 gate，并只为匹配的原目标恢复一次有界观察（含已静止的 unknown），观察完成后才 stopped；终态重放只返回原 receipt。startup 对带 executionId 的 unknown 关联做每实例一次的有界核对。启动重建时只捕获构造时已持久存在的 current `chatId/inputId/executionId` 三元组；若 Runtime 提供可选 `reconcileExisting` 且原状态是 running/waiting，首次观察在发请求前消费该三元组并调用一次，之后恢复现有 events/observe；旧注入 Gateway 无该能力时保持原 observe，不退回复用普通 reconcile。终态仍等事件尾部补齐 `lastEventSequence` 才释放，unknown 或核对异常保留原 input/operation/execution/native ref 并暂停，且该启动 unknown 会固定到显式 reconcile，同一个旧 running/waiting 快照或后续队列动作不能覆盖它；pin 仍允许同一精确 stop 目标排空终态尾部，显式 reconcile 完成等待后才解除 pin；不创建新 operation/input/Session，不自动 wake。`ChatService.close()` 先停止 timer/新派发、取消 records observers、释放 stop/reconcile 等 Chat 自有 HTTP 等待，但不阻塞在可能依赖 Runtime.close 的外部调用上；tracked task 都观察 rejection，并在任何后续 DB 访问前检查 closed。server 再按既有顺序关闭 Runtime 和 DB。

## 依赖

- 允许依赖：`@sidera/catalog`、`@sidera/runtime` 的公开入口和 Node 标准库。
- 禁止依赖：server/web；不直接导入 SQLite 驱动、Runtime/Catalog store、原生协议或秘密后端。
- 基础无 Web 宿主可只装配 Catalog/Runtime，不创建 chat。

## AGT-M1 cross-Runtime handoff, self-heal and idle role switching

`chat_chats.native_session_ref_json` is only a same-Runtime resume cache; `chat_inputs` + `chat_records` remain the transcript authority. Migration `0009-chat-runtime-handoff-ledger` adds nullable `pending_handoff_json` with `{handoffId, reason: runtime_switched|role_switched|session_lost, coveredThroughInputId?, fromRuntimeId?, originalReasonCode?, createdAt}`.

- `ChatStore.armRuntimeHandoff` atomically clears the native reference, writes the ledger, optionally removes chat `model`/`thinking` overrides (preserving `permissionMode`), and bumps revision once. `markStartAccepted` accepts a matching `consumeHandoffId` and `replaceNativeSessionRef`: the new native reference and ledger consumption commit together, but only when the accepted receipt carries a new reference. A rejected start keeps the ledger and leaves the native reference NULL; an unknown start never keeps a doubtful pointer. `finalizeTerminal` also closes a deferred handoff: only `succeeded` plus a real native reference writes the reference and clears the ledger; `failed`/`interrupted` or a missing reference keep `native_session_ref_json = NULL` and the ledger pending. The single `chat.runtime_handoff` is emitted when the ledger is actually consumed, with the real target Runtime id.
- Handoff snapshots are bounded to the Runtime gateway contract before dispatch (latest 500 turns keep their original `turnNumber`, text fields are capped). Budgeting charges text-attachment bytes once, using the attachment-free prompt as `currentInputBytes` plus the exact attachment bytes.
- Dispatch resolves the current role/settings first. When the cached native reference belongs to another Runtime, or a pending ledger already exists, Chat starts without the old reference, same workspace. Stale chat model/thinking overrides that make the target unresolvable are cleared and Catalog is resolved again. The first turn prefixes only its user text with a budgeted `<sidera_conversation_handoff>` block; `settings.instructions` is untouched so the system prompt stays byte-stable for later native resume. Completed turns are extracted from persisted inputs plus `reply.delta`/terminal projections (tool stdout is not replayed); selection anchors the first opening turn and the newest turn, then fills older-to-newer as budget allows. Current input and text attachments are never truncated. Accepted handoff appends one structured `chat.runtime_handoff` record with from/to Runtime, reason, selected and omitted turn counts. Later turns on the new reference are plain native resumes with zero reinjection.
- For a same-Runtime resume rejected with `session_not_found`, `session_directory_mismatch`, `session_resume_not_found`, `session_unavailable`, `oar_session_unavailable`, `oar_resume_cwd_unsupported` or `exact_native_session_missing`, and when at least one completed message input exists, dispatch clears the dead reference, arms `session_lost` with `originalReasonCode`, derives a deterministic child operation id from the original operation, rebinds the same input admission and retries once without the native pointer using the same budgeted history. An accepted retry records the new native reference and `chat.runtime_handoff` (with the triggering `inputId`); a rejected/unknown retry leaves the ledger pending for the next explicit attempt.
- `switchRole` no longer requires a matching source Runtime or an unsent first turn. It still requires an active, non-paused idle chat with matching revision, no current/non-terminal input, and no open stop/approval/priority/directory/compaction work; the target must be unarchived and runnable. When a native reference or dispatch evidence exists, the same transaction clears the stale native reference, drops chat model/thinking overrides and arms a `role_switched` handoff; otherwise it only changes the role. Replay/idempotency, receipt shape and the `role_switch` control remain unchanged.
- `restartContext` keeps its explicit boundary and safety checks, but a role whose current assignment now resolves to a different Runtime is accepted: evidence for the failed input still requires the original failed Runtime, while the receipt/boundary record the current `assignment.runtimeId`.

## W11 D1 Chat-scoped approval replies

`ChatService.replyApproval` is a thin ownership/guard and reservation layer over
the existing Runtime `execution.approval` path; it never dispatches, changes
policy or synthesizes a native request. It requires an active chat whose
`currentInputId` and `currentExecutionId` exactly match the request, and whose
latest persisted Runtime approval event for that execution/request is pending.
A mismatch/absence creates no intent row and makes no Runtime or native call.

A fresh operation reserves one immutable `chat_controls` row of kind `approval`
with the original chat/input/execution/request/operation/decision and a
conservative unknown receipt before the external call. Only the admitted winner
calls Runtime once; exact replay is read-only, and a competing operation or a
different decision is a conflict even if Chat records lag. Known Runtime
refusals are stored as definitive sanitized errors; unknown, unavailable or
closed outcomes stay unknown and are never auto-retried. `accepted` is not a
native reply or approval. Existing Chat records/SSE and execution readback stay
authoritative; no synthetic replied event or background recovery loop is added.
The generic headless Runtime approval route remains unchanged.

## W11 E1 Chat-local commands

`ChatService.runLocalCommand(chatId, {commandId,text})` is an immediate
Chat-owned control, not an ordered input. It recognizes only exact
`/help`/`/status` after trimming leading/trailing ASCII spaces/tabs. CR/LF/NUL
or arguments on a recognized token are `local_command_invalid`; other text is
`local_command_unknown`; neither claims an operation. `/cd` parsing, messages,
attachments and the queue are unchanged.

One synchronous Chat transaction reads the Chat row first (so a missing Chat is
404 even with an occupied commandId), then the existing operation binding, then
the current input and exact pending count. Exact raw-text replay returns the
original committed `local_command` record as `duplicate` even after archive; a
different raw text, another Chat or a stop/priority/approval binding is
`operation_conflict`. A fresh active request appends one sequenced
`chat_records` row (kind `local_command`, data schema
`sidera.chat-local-command.v1`, command and result) and inserts one immutable
`chat_controls` receipt under the same commandId. It changes no Chat revision,
settings, input, queue order, pause/stop owner, current input/execution,
directory or Runtime cursor and calls no Catalog/Runtime/Native. `/status`
exposes only the authorized Chat directory, queue-paused flag, exact pending
count, current input kind/status and associated recorded execution state,
native-session-reference presence and override-presence booleans; it never
reconciles, observes, dispatches or exposes ids. The record publisher/SSE runs
only after a fresh commit; replay and rollback publish nothing. No migration or
second state source is added.

## CHAT-POLISH-1 direct directory switch, auto title and todo summary

`ChatService.setDirectory(chatId, {operationId, directory})` is an explicit UI
directory switch that never inserts a `/cd` input. The target must be an absolute, normalized, existing real directory inside the
live authorized roots; relative paths, surrounding whitespace/NUL/CR/LF are
`invalid_directory` (400), and out-of-root targets are
`project_not_authorized` (403). The chat must be active and fully idle: no
current input/execution/state, any non-terminal input status, pending priority,
compaction, unresolved stop/approval control, unresolved directory command, or
unbound `context_restart` boundary. A per-chat in-flight lock mutually excludes
submit/compact/role-switch/restart/archive/delete/dispatch and turns a
`session_busy`/`session_move_in_progress` move refusal into a fail-closed 409
while preserving the native reference. The operation id is idempotent through a `set_directory`
control with a directory request hash; a different chat/payload is a conflict.

Three branches commit synchronously: an unchanged canonical directory writes
only the receipt (`changed: false`, no revision/record); a chat without a native
session updates `chat_chats.directory`, bumps revision once and appends one
`directory.changed` record (`source: 'ui_direct'`, `handoffArmed: false`); a chat
with a native session first asks Runtime `moveSessionForAttempt`. A confirmed
move stores the returned native reference; a refused move preserves the chat
settings (including model/thinking/permissionMode), clears the native pointer,
arms the existing AGT-M1 ledger with reason `directory_switched` and appends
`directory.changed` with `handoffArmed: true`. The next message starts a new
native session in the new directory with the normal budgeted
`<sidera_conversation_handoff>` history. Unresolved moves fail closed without
pausing the queue. Hand-written `/cd` `directory_command` behavior is unchanged.

`deriveAutoChatTitle` is a pure title helper: it strips leading `[Skill: ...]`,
quote lines and `@path` prefixes, trims punctuation and truncates at 36
characters, falling back to the first project ref or attachment filename. On
the first message input of a chat whose title is empty/default or exactly the
current role name, `submit` atomically updates the stored title and appends
`chat.renamed` with `autoDerived: true`. Explicit user titles are never
overwritten.

Migration `0011-chat-todo-summary` adds nullable `chat_chats.todo_summary_json`.
`todoSummary.ts` provides a stateful `TodoToolTracker` that correlates OAR's
two-phase `tool.start` (`name`/empty input) and `tool.update`
(`input`/`inputDelta`) events by `toolCallId`, including rename frames. The
service seeds the tracker from persisted same-execution tool records after a
restart and clears it on terminal. It normalizes `todowrite`/`todo_write`
(`todos[]`), `update_plan` (`plan[]`) and `update_steps` (`steps[]`) payloads to
bounded `pending | in_progress | completed` items (24 items, 160 chars), and extracts a
GFM task-list fallback from terminal assistant text only while no tool summary
exists. Event projection persists the latest summary; `ChatSummary.todoSummary`
projects it only when `total > 0`, omitting the field for old rows.

## UX-HANDY-3 workspace shell commands and search

`ChatService.runShellCommand(chatId, {commandId,command,timeoutMs?})` is a
Chat-owned, model-free terminal record. It requires an explicitly bound
`chat.directory`; the directory must still resolve inside the authorized
project roots. A missing binding is `workspace_directory_required` (409), an
unavailable path is `workspace_unavailable` (409), and an out-of-root path is
`workspace_unauthorized` (403). Commands are trimmed to 1..8192 characters and
reject NUL bytes; `timeoutMs` is clamped to 500..120000 with a 30000 default.

The service checks the commandId binding before spawning, runs the command with
`spawn(shell, ['-c', command], {cwd, detached: true, stdio: ['ignore','pipe','pipe']})`,
keeps at most 65536 UTF-8 bytes per stream, and terminates the process group on
timeout or module close (SIGTERM, then SIGKILL after 250 ms). After the child
exits it rechecks the module, then one synchronous transaction verifies the
commandId, Chat state and idempotency, appends one `chat.shell_command` record
(data schema `sidera.chat-shell-command.v1`) and one `shell_command` control.
Exact replay returns the stored receipt as `duplicate` without spawning again;
another Chat, kind or payload is `operation_conflict`. Shell records never touch
`chat_inputs`, revision, queue pause, native session reference or model usage.

`ChatService.search({query,limit?})` is a read-only `LIKE` search over message
inputs and reply/shell records in Chat-owned tables. It returns deduplicated
`{chatId,snippet}` hits ordered by the chat's latest activity, strips
`[Skill: ...]` prefixes, ignores empty queries and clamps `limit` to 1..50
(default 25). It performs no Runtime or filesystem access.

## S2-B1 role switch (superseded by AGT-M1)

The original S2-B1 switch was first-turn-only, required the same Runtime on the source and target roles, and rejected any persisted native reference or possible earlier dispatch. AGT-M1 replaces those three limits with the idle cross-Runtime switch described above. Replay/idempotency, `expectedRevision`, same-role, archived, queue-paused, non-terminal-input/control and target-runnable guards remain; the commit still clears stale model/thinking overrides and the native reference and inserts one `kind=role_switch` control plus one `chat.role_switched` record in a single transaction.

Cross-facade admission: `submit` captures the chat's role id and the durable `role_switch` control count after its first read, rechecks both after file/image awaits, and passes the same guard into the input insert transaction. A late submit after A→B (or A→B→A) is rejected as `role_switched`; rename, settings and other queue-unrelated updates do not affect the guard. The target role revision observed at switch is recorded in the receipt but never pinned: the next explicit message resolves the target role's current revision and Runtime, using the AGT-M1 handoff when either changed. A `role_switch` receipt no longer gates dispatch on a pinned installation.

## W13-C2 explicit context restart

`ChatService.restartContext(chatId, {operationId, expectedRevision, expectedNativeSessionRef, expectedDirectory, unavailableInputId})` owns one explicit boundary after Runtime's accepted G1 fact `rejected/session_resume_not_found`. It requires an active, queue-paused Chat with the exact revision, native reference and effective directory, no current input/execution/state, no non-terminal input, and no open stop/approval/priority/directory control. The latest input by `queueOrder` must be an ordinary message persisted as that exact rejection with its original operation/execution and matching responsible role/runtime attribution. The service reads public Runtime `getOperation` and requires the same rejected operation/execution/reference; it reads public Catalog before that wait for early validation, then makes the final admission read with Catalog's `requireCurrentRoleRevision: true` opt-in immediately before the commit. That opt-in requires the exact requested revision to still be the current head, rejects an archived current role and a changed revision, and resolves the current effective settings/installation from the same synchronous Catalog read; a stale historical resolve cannot admit the boundary. The caller rechecks module-open after the final Catalog promise and immediately before the synchronous transaction. If the stored rejection lacks G1's executionId, the confirmed executionId is filled only on that exact input/operation row inside the commit; no other rejection or history is backfilled.

The commit is one synchronous Chat transaction that re-reads the operation binding, Chat revision/reference/directory/role, latest input revision/operation/execution and all open work. Completed plain stop controls clear the chat's stop owner while keeping the receipt, including idle, pre-start and terminal-event settlement; only accepted/unknown stop controls and unknown approval replies block, and priority owners stay with their release/cancel path. It clears `native_session_ref_json`, keeps `queue_paused`, increments revision once, appends one `chat.context_boundary` record and inserts one `kind=context_restart` control targeting the failed input/execution; the control and record retain the old native reference and failure identity. Old inputs, records, attachments, settings, directory, role and queue order remain. It performs no Runtime mutation, claim write, Native read or dispatch, and publishes the record only after commit. A closed module, CAS race or failed write rolls back the whole boundary.

The next Session is created only by a later explicit ordinary message plus explicit `resumeQueue`; the boundary action neither starts nor replays old content. While the boundary is unbound, `resumeQueue` refuses an empty queue or a directory command ahead of the message as `context_restart_awaiting_input`. Withdrawing the input that owns the unbound resume (the earliest non-terminal prompt with no current turn) pauses the queue again, so a later input cannot inherit the lost resume; withdrawing a later queued message while an earlier turn still owns the chat does not pause, and automatic busy retry of the same message remains allowed. The ordinary dispatch path then rechecks the boundary role and directory and rejects a changed one while staying paused; a changed Runtime is allowed and a receipt recorded before this rule still replays. Once a new native reference is accepted, the guard no longer applies. Exact replay returns the stored receipt as `duplicate` without Catalog/Runtime; a reused operation id with another Chat/kind/payload is `operation_conflict`, and another Chat's receipt is not exposed.

## W12 Chat-scoped turn snapshot

`ChatService.turnSnapshot(chatId, executionId)` is a read-only ownership gate. It validates both UUIDs, requires the Chat, and reads at most two `chat_inputs` rows by `execution_id`; zero or a different Chat is `execution_not_found` (404), more than one is `execution_ownership_ambiguous` (409), and all rejections make zero Runtime calls. Historical inputs remain usable after terminal clears `current_execution_id`. On one exact owner it calls the optional Runtime `executionTurnSnapshot`; a missing method returns a fixed `unsupported` result. It never touches records/SSE/queue/revision/archive/role state, never writes, and never exposes a generic execution read.

## DSX-1 permission overrides and manual compaction

`ChatSettingsOverrides`, `ChatSettingsUpdate`, and `ChatCreateRequest` accept optional `permissionMode` (with `null` clearing back to role default in `updateSettings`), forwarded into `Catalog.resolveExecution` overrides so effective dispatch order is `chat.settings.permissionMode ?? roleSettings.permissionMode ?? 'full-access'`. `ChatService.compact(chatId, { operationId })` requires an active idle chat with a bound `nativeSessionRef`, serializes via `chat_controls` (`operationId` idempotent replay for `completed`/`unconfirmed`/`rejected` and `operation_conflict` guard, startup crash recovery settling stale `'preparing'` locks to `'unknown'`), enforces mutual exclusion across new `submit` / `retry` input admission (returning `chat_busy` / HTTP `409 compaction_in_progress` while preserving persisted `inputId` idempotent replay), `archive`, `restartContext`, `switchRole`, `claimHead`, and `beginDirectoryCommand`, re-verifies active chat + `nativeSessionRef` ownership before appending `chat.compacted`, and maps `compaction_unsupported` to `runtime_incompatible` (409).

## CHAT-M1 triage, lineage and permanent deletion

Migration `0010-chat-triage-and-lineage` adds nullable `chat_chats.parent_chat_id` and `chat_chats.pinned_at` plus `idx_chat_chats_parent`. `ChatCreateRequest.parentChatId` is validated inside the same synchronous insert transaction; an unknown parent is `chat_not_found`/`parent_chat_not_found` (404) and `chat.created` carries the parent id. `ChatSummary` projects `parentChatId`/`pinnedAt` only when present, so existing serialization is unchanged for old rows.

`rename` accepts an optional `expectedRevision`. With it the original CAS behavior is unchanged. Without it, an active chat is renamed in one atomic update without comparing a revision that a running turn may advance, so a streaming parent or Worktree subtask can be renamed at any time; archived chats remain `409 chat_archived`.

`setPinned(chatId, {pinned})` is an active-chat triage action that never touches `queuePaused` or execution state. The first pin and the unpin each bump revision once and append `chat.pinned`/`chat.unpinned`; repeating the same state returns the original `pinnedAt` with no revision bump or duplicate record. `unarchive` restores an archived chat to active and clears the archive-time pause only when there is no pending/preparing input and no unbound accepted `context_restart` control; otherwise the safety pause stays. `deleteArchived` is the only permanent delete path: it requires `status = 'archived'` (`chat_not_archived` otherwise), refuses in-flight uploads/preparation, a current input/execution or active compaction as `chat_busy`, detaches child chats to top-level, removes all chat-owned input refs/attachments/controls/records/inputs and the chat row in FK order, then best-effort removes the chat's attachment directory and record listeners.

## UX-HANDY-1 dynamic project roots

`ChatModuleOptions` / `ChatServiceImplOptions` expose the headless callback `additionalProjectRoots?: () => readonly string[]`. `ChatServiceImpl.#projectRootsNow()` merges the constructor roots, this live callback and the default workspace root, then keeps only canonical existing directories. The callback is re-read for every authorization decision so a host-owned native picker can authorize a directory without restarting the service; it introduces no dependency on the server, Web or a picker implementation. The existing fixed `projectRoots` behavior and the default-workspace-only fallback are unchanged.

## CLI-M1 caller injection hook and chat-scoped todo/note/UI operations

`ChatModuleOptions` / `ChatServiceImplOptions` expose an optional `callerEnvironmentProvider?: ChatCallerEnvironmentProvider`. When supplied, `#dispatchChat` and `#trySessionLostHandoff` request per-turn `sessionEnvironment` / `prependPath` injections (forwarded to `RuntimeExecutionGateway.start`, never persisted in SQLite), `#completeAcceptedStart` / `#recoverStarting` / `#poll` notify `bindNativeSession` whenever a `nativeSessionRef` is bound, and `archive` / `deleteArchived` / `restartContext` call `revokeChat` to invalidate shared caller leases.

`ChatService` adds three active-chat methods (preserving all existing archive/validation guards and publishing live `ChatRecord` updates via SSE):
- `updateTodos(chatId, { items })`: validates up to 24 `{ content, status, activeForm? }` items, atomically updates `chat_chats.todo_summary_json` (clearing to `NULL` when `items` is empty), and appends `chat.todo_updated` (`extractTodoSummaryFromRecords` also resets/overrides on `chat.todo_updated`).
- `appendAgentNote(chatId, { text, status? })`: appends `chat.agent_note` for concise agent status/progress notes.
- `appendUiCommand(chatId, { action, path?, layout?, executionId? })`: appends `ui.command` (`open_file` | `open_diff` | `focus_chat`) consumed live by mounted Web chat workspaces.

## CLI-TOPIC-M4 three-tier topics and Codex-style auto-summary titling

Migration `0012-chat-topics-and-title-source` adds nullable `chat_chats.topic`, nullable `chat_chats.subtopic`, and `chat_chats.title_source TEXT NOT NULL DEFAULT 'default'` (`default | auto_initial | auto_summary | explicit`). `topic` and `subtopic` are pure organizational display metadata; renaming a `subtopic` never touches physical Git branches or worktree paths.

- **Single and group metadata updates**: `ChatCreateRequest` accepts optional `topic`, `subtopic`, and `titleSource`. `ChatService.updateMetadata(chatId, { expectedRevision?, title?, topic?, subtopic? })` atomically updates any combination of title/topic/subtopic on active chats (`null` or empty string clears `topic`/`subtopic` back to default, while setting `title` locks `title_source = 'explicit'`), appending `chat.renamed` and/or `chat.metadata_updated`. `ChatService.renameTopicGroup({ scope, chatIds?, directory?, directories?, fromValue?, toValue, includeArchived? })` atomically updates matching chats in a single transaction and publishes `chat.metadata_updated` records.
- **Explicit lock and multi-turn auto-summary**: Chats created with a non-default explicit title or renamed via `rename()` / `updateMetadata({ title })` are locked with `title_source = 'explicit'` and are never overwritten by automatic naming. Default chats derive an immediate zero-latency `auto_initial` placeholder on the first message. When an optional `ChatTitleSummarizer` is injected (via `ChatModuleOptions.titleSummarizer` or `ChatService.setTitleSummarizer`), finishing turn 1 or turn 2 (`status = 'succeeded'`, max 2 automatic triggers per chat) non-blockingly schedules background summarization over bounded `<= 4000`-char stripped user/assistant turns (`buildTitleSummaryContext`), cleans the result via `sanitizeSummarizedTitle` (stripping quotes, labels, trailing punctuation, and redundant project/topic prefixes), and commits via SQLite CAS (`WHERE chat_id = ? AND status = 'active' AND title_source != 'explicit'`) with `chat.renamed` (`autoDerived: true, summaryGenerated: true`). `ChatService.summarizeTitle(chatId)` provides explicit on-demand re-summarization with deterministic `deriveMultiTurnFallbackTitle` fallback. `ChatService.close()` aborts all in-flight summary controllers and drains pending summary promises before returning.
