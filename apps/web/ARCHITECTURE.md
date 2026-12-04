# 产品界面 apps/web

更新：2026-12-04（OAR-4 Warm Editorial Studio 界面与跨屏幕一致壳体布局规范落地）。Vite + React。

## 所有权

页面、交互、导航、客户端草稿和同源 API 消费。W06 提供本机桌面聊天外壳：宽侧栏、聊天列表、neutral/欢迎态、对象标签、真实聊天历史、SSE 续订、pending 编辑/撤回、stop/resume、设置覆盖、审批/失败/UNKNOWN 核对、rename/archive。W07 B 增加角色目录/详情（概览/工作/能力/设置）、Runtime 目录/详情、运行配置列表/详情与连接管理；W08 B1 增加 Skills 目录/详情、完整文件包树、UTF-8 编辑、手工 `SKILL.md` 草稿与本机目录导入；W08 B2 在角色能力页增加 Skill/MCP 精确修订绑定、MCP stdio/http 定义与 literal/MCP 凭据引用、既有 preparation 只读状态，以及凭据 usage 显示/创建与模型候选过滤。W11 B1 在既有聊天 composer 支持显式 standalone `/cd <path>` 作为有序 `directory_command`，使用现有 draft/pending/inputId 身份和权威 Chat 目录回读显示 queued/applied/rejected/unresolved；不解析、不枚举、不猜测路径。对象标签扩展为 chat/role/runtime/runtime-config/skill 的 `kind+id` 身份。W12-M1 增加 Chat-scoped 执行记录、真实工具详情和已报告用量/模型；完整 Native Trace、每轮文件差异/共享 Git 差异、真实 MCP 连接/OAuth/工具清单仍未实现；Native 账号导入在 2.2.7 当前合同下不支持，只保留手工凭据录入。

## 边界

- 只通过同源 HTTP/SSE `/api/...` 消费后端能力；不导入 `@workbench/*` 后端包、SQLite、Fastify、OpenCode SDK 或任何厂商协议。
- API 客户端只处理公开 DTO、取消/错误/游标；不复制后端执行状态机、claim、Session 或队列事实。
- 不显示虚构 Agent、聊天、在线状态或成功状态；服务不可用时展示可操作的错误。`/cd` 只在独立单行命令意图下作为 `directory_command` 显式提交；普通正文/代码中的 `/cd` 仍是消息，bare/malformed command 保留草稿并提示，不解析、不展开、不执行路径，也不提供目录浏览或猜测补全。目录是否改变只以 Chat 权威 readback 为准。
- 开发模式 Vite 监听 `127.0.0.1:5173`，代理目标读取与 server 相同的 `WORKBENCH_PORT`/`WORKBENCH_HOST`，默认 `127.0.0.1:4519`；非法端口在启动时明确报错。W06 实际联调使用 `WORKBENCH_HOST=127.0.0.1 WORKBENCH_PORT=36557`，不是默认端口，也不启动第二个后端。
- W07 B工程初期使用provider-free具名HTTP fixture；当时旧宿主没有A1路由。Main随后受控接续同一组事实数据库，完成真实页面读取、一次显式A1元数据匹配和具名配置/角色保存重开后归档；这不证明真实Provider认证或推理。模型元数据检查只在用户显式点击时 POST；目录读取、保存、切换配置和打开聊天都不调用模型。

## 当前文件

- `src/App.tsx`：路由 `/chats`、`/chats/:chatId`、`/roles`、`/roles/:id`、`/runtimes`、`/runtimes/:id`、`/runtime-configs`、`/runtime-configs/:id`、`/skills`、`/skills/:id`、`/connections`；全局公开 metadata 刷新、对象 tabs 和页面状态。
- `src/app/workspaceTabsState.ts`：W06 chat-only 纯状态，保留已接受语义；`src/app/workspaceObjectTabs.ts`：W07 泛化 `kind+id` open/activate/close/rename/hydrate，兼容旧 `workbench.chat-tabs.v1` sessionStorage，关闭当前优先右邻，再左邻，最后对应 neutral 目录。
- `src/app/objectDrafts.ts`：仅内存、非秘密的对象草稿；不写 session/localStorage；关闭 dirty tab 时由 App 提供保留/放弃/取消。
- `src/features/chat/directorySuggestions.ts`：只处理显式授权的根列表；`/cd` 菜单只在裸命令或绝对前缀下打开，本地过滤、正确引用绝对字面量，不猜测相对 base、不枚举目录。选择只写草稿，不发送/不改 cwd。
- `src/features/chat/{draft,pendingSubmissions}.ts`：聊天草稿按 `chatId` 写入本标签页 `sessionStorage`，每次编辑递增 revision；`parseDirectoryCommandInput` 只镜像后端 `/cd` token 边界用于 Web 分类，绝不解析/执行路径；草稿同时保存有序 `projectRefs`（相对路径与可选行段），文字或选段变化都属于同一版草稿，发送只消费完全相同的 revision。未提交输入身份单独保存 `{inputId, snapshot, phase, draftRevision}`。整页刷新把遗留 `submitting` 收敛为 `unknown`，只能按原 inputId 核对；存储拒绝/配额失败时保留可见文本、临时待定身份不落盘且发送不得 POST，恢复后由用户显式再发。每次本页真实文字/引用编辑都生成持久化私有 `editId`；发送先持久化当前草稿并把同一 `editId` 复制到 pending。匹配成功回执只清除同 `editId` 的草稿；两份都无标识的旧记录才保留文字+revision 相等路径，新编辑不会因读取中断或编号重置落回旧相等。发送前必须先持久化当前草稿的精确文字/revision/引用，并重读本 Chat 的原身份；读取被拒绝、草稿写失败或身份写失败都保留可见文字、显示未保存提示且停止 POST。草稿读取失败不会被缓存成永久空稿，恢复访问后重新读取存储版本；模块区分已确认存在/缺失/不可读和本页真实编辑，结算只在草稿状态可确定时写入。结算只在当前草稿（清空或真实后编辑）写成功且原身份删除成功后才算持久完成；任一失败保留原 ID 并提示恢复存储后核对。只有确认 key 真正缺失、没有本页真实编辑且只剩原提交快照时，失败/未受理路径才恢复该快照（含引用）；成功已受理且缺 key 时保持空稿，不重新展示已发送正文。真实后续空稿优先；pending 存在时的本页编辑修订不低于原提交修订，避免缺 key 后同文重置号被误判为同一代。重挂载按实际 edited/persisted 状态恢复“未保存”提示，读取暂不可用不冒充未保存编辑。所有迟到核对先确认当前 pending 仍属同一 chatId/inputId，再允许任何草稿写入。核对 GET 只接受同 chatId/inputId、合同内 status；status=unknown 继续保留原身份，只有原端点结构化 `404 input_not_found` 才作未受理结算，通用 404/缺状态/错误类型均不解锁。选段正文只在服务端受理快照中，浏览器草稿不保存文件字节/凭据/日志，也不是服务器已受理草稿。Composer 支持文件选择、粘贴和拖入，附件选择与文字/项目引用共享 D1 `editId`；未上传原字节放 IndexedDB，草稿只存轻量选择与状态，刷新后不自动换 uploadId。PNG 仅在所选 Pi 模型报告 image 输入时可用；Composer 的「项目引用」只接受相对路径和可选起止行并显示“提交时选段”，不提供绝对路径、目录浏览或假附件入口；未授权时显示如何由启动方设置 `WORKBENCH_PROJECT_ROOT`。
- `src/features/roles/`：角色目录、概览/工作/能力/设置；工作只读公开 chat/inputs/execution，能力编辑 instructions 与资源绑定。`src/features/roles/resources/` 按精确 `resourceId+revision` 读取已绑定摘要，只对共享/当前角色专属且未归档/未缺包的资源新增或显式升级；PATCH 只发送 `resources`，保留其它 refs。MCP 编辑器仅在明确打开时读取定义，保存 `workbench-mcp-v1`（stdio 独立命令参数、可选 cwd/environment；http url/headers；enabled），秘密只以 `usage=mcp` 的凭据引用；定义保存不自动改绑定、不启动/连接/测试。既有 preparation 区块只读取用户明确提供的已有 ID，校验 scope、区分当前/历史修订和 observed/verified/not_reported 等真实状态，不推断工具清单。
- `src/features/skills/`：Skills 目录、详情概览/文件树、手工 `SKILL.md` 草稿、本机目录导入和完整快照保存；创建后固定同一资源 ID，第二步失败保留 known ref 与内存草稿。包读取强制原 revision，写只通过现有资源/包 HTTP；打开、读取、保存不调用 Native，zip/URL/远程仓库和任意主机路径不提供假入口。
- `src/features/runtimes/`：Runtime 目录/详情、运行配置列表/详情；登记是显式 POST 版本探测，详情读取不探测/不启动；模型检查卡只显式点击后 POST A1 inspection。
- `src/features/connections/`：凭据 alias/source/usage/status/version 与运行配置引用；新建时显式选择 `model-provider`/`mcp`（默认模型提供方），轮换/撤销不改用途；Secret 仅在当前提交生命周期存在并在成功/失败/关闭后清空。
- `src/features/config/`：共享格式、SettingsCard/Row 版式、显式 ModelInspectionCard。
- `src/app/ObjectTabs.tsx`、`Sidebar.tsx`：通用对象 tabs 与 W07 导航。
- `src/features/chat/ChatWorkspace.tsx`、`ChatList.tsx`、`ChatComposer.tsx`、`ChatSettingsDialog.tsx`：目录根建议只来自显式 opt-in 的 Chat GET；菜单/键盘/IME/焦点在 composer，选根只改草稿；聊天主列、列表、输入、覆盖设置和操作；项目上下文授权在权威 Chat 目录变化时重取，不按输入路径推断。
- `src/features/chat/useChatData.ts`：公开 HTTP 历史分页、SSE 去重/断线补缺、记录与输入刷新；`directory.changed`/`directory.reconciled`（含首屏/刷新分页发现）也旋发现有权威 GET；Chat 读取先比较 revision/updatedAt，同版本再按请求顺序拒绝较早结果；不创建执行。
- `src/features/chat/localCommandIntent.ts`：每 chat 每标签页一条最小本机命令身份，POST 前持久化；重载只读核对，不自动重发或换 ID。
- `src/features/chat/chatRecords.ts`：记录到用户/助手时间线的纯投影；首次核对回复从 `status.gap=stream_gap` 的 `finalText` 展示一次，正常轮从 `reply.delta` 拼接且 reasoning 分离；`local_command` 行按 sequence 投影为独立紧凑条目，不从输入或助手轮伪造。
- `src/features/chat/ChatMarkdown.tsx`、`ChatTable.tsx`、`ChatCopyButton.tsx`：从 SIDERA 固定来源迁入的 Markdown/表格/复制组件（保留原组件行为与对应回归测试，零跨仓运行时依赖）。
- `src/styles/`：浅色 Multica 固定基线的本地 token、外壳、消息与迁移组件样式；`skills.css` 只作用 Skills 目录/文件树/编辑器（目录 48 头、36 表头、48 行、文件树 208、工具栏 40），`role-resources.css` 只作用角色资源/MCP/快照区块；Inter 字体在 `public/fonts/inter/`。
- `apps/server/src/app.ts`：仅对 GET chats、roles、runtimes、runtime-configs、skills 及其单 id 深链和 `/connections` 做已批准 SPA fallback；`/api`、缺失资源、未批准路径和非 GET 仍 JSON/404。测试在 `apps/server/test/web-static.test.ts`。

## 验证边界

Web 单测按文件使用 jsdom，不把既有 node tests 改到 DOM 环境。W06 的桌面聊天工程、固定参考覆盖面和一次真实 Web 提交至终态的消费链已接受；W07 B 增加对象 tabs、角色/运行配置 null/省略、409/迟到 ACK、dirty close、工作空阶段、指令保存、凭据 secret 清空/unknown、显式模型检查和 SPA 边界用例，同时保留 W06 回归。

W07 B 的工程证据是 provider-free fixture 和只读 Vite，不是旧 host 36557/A1 的真实联调，也不证明真实凭据、Native 账号导入或 Provider 推理。Main已完成同库宿主接续、1440/1280页面与最终局部补证；普通三轮及一次定向确认历史保留，Main最终CSS/精确行为核对后接受工程及可核验范围。W08 B1 用临时真实模块数据库和合成资源验证 Skills 目录/创建/目录导入/详情文件树/显式保存与 1440/1280 截图；W08 B2 用具名合成 HTTP fixture 验证角色精确修订/升级/409/非本区保留、MCP stdio/http 定义与 MCP 凭据用途、已有 preparation 的跨角色/历史/未报告状态及 1440/1280 截图；没有 W08 Skills/MCP 专属原图，独立错误态/真实 Native 连接/OAuth/工具清单仍为 U，不输出全量视觉分。完整48项视觉评分仍因固定参考欠缺而INCOMPLETE；缺少固定参考的状态、真实 IME、长时/异常网络流、完整恢复和 A2 选中账号导入仍未验。

## W09 B managed memory Web

`/connections` keeps the existing credentials subview as its default and adds a `记忆连接` tab using the existing page shell and API envelope. The tab lists/creates/archives managed memory connections through `GET/POST /api/memory-connections` and the original `exact ResourceRef` role PATCH; it never reads or writes generic managed MCP package bodies, command, env, credentials, or host paths. The list shows the fixed engine/version, relative product-data location, ownership, real status (`可用`/`待补`/`数据不可用`/`已归档`), bounded missing facts, and known role bindings when roles are loaded. Create submits only name/description/ownership; archive submits the original `expectedRevision` and states that data is retained.

The role capability `记忆` view reuses `RoleResourcesPanel`'s existing exact-version draft, three-way merge, busy/failure and role PATCH path. It recognizes managed candidates only by `kind:'mcp'` plus server `configuration.workbenchPreset === 'memory-connection-v1'`, excludes them from the generic MCP candidate/editor surface, and only offers connections whose actual memory status is `ready`, unarchived and ownership-authorized. Existing bound invalid/archived/unknown refs remain visible and removable; legacy `kind:'memory'` and ordinary MCP behavior are unchanged. A role-page link returns to `/connections?view=memory` with history preserved.

W09 B is provider-free UI engineering: no engine/Native/Provider/Session/prompt, real user data, Key/vault, backend/API/schema/dependency change, or new visual theme. The fixed reference remains the W07/W08 captures and Multica guide; no W09-specific original visual is claimed.

## W11 C2 explicit interrupt-and-send

The chat composer and pending queue rows expose a distinct `中断并发送` gesture. It is never bound to Enter or a plain send. The gesture captures the promoted message identity (`inputId`), the observed active turn (`expectedCurrentInputId`), the chat and one fresh control operation before any submit/control request. The composer path uses the existing D1 submit path with the exact draft text/refs/attachments; it sends the control only after the same inputId is durably admitted. The row path only promotes an already pending message and never resubmits its content. The two writes are not presented as atomic.

`src/features/chat/priorityControl.ts` persists one minimal per-chat intent in tab-scoped storage before any mutation. It is read on render only; mount, reload, SSE and storage recovery never POST. A reload turns an in-flight submit/control phase into an explicit check/continue state. A successful input readback may advance a failed `submitting` phase, but the pending check identity is kept until that handoff write succeeds. The control POST is not sent unless its `control_pending` phase is durable, so a reload cannot misreport an unsent control. A lost or malformed response keeps the original operation and offers an exact same-ID continuation; only a known Chat refusal clears it, while a definitive conflict/current-target change is shown separately and never rebound to the successor. A selected priority marker blocks a fresh gesture before submit on both surfaces but not exact continuation. Double gestures, switched chats, missing/unwritable storage and mismatched receipts cannot allocate a replacement operation or clear later edits. Cancellation records are read in both `inputId` and `inputIds` shapes. Chat/input/queue readbacks remain authoritative: the UI may show queued, waiting for a preceding `/cd`, selected/consumed/cancelled priority, paused or unknown facts, but an accepted stop is not treated as a terminal interruption, receipt notices retire when readback advances, and rows are never optimistically reordered. Action triggers hand focus to Stop or the recovery action, and textless rows derive names from attachments/refs. Stop remains available when an attachment upload blocks sending. No backend, schema, Runtime, native steer or general control framework is added.

## W11 E2 local `/help` and `/status`

The existing composer classifies only standalone, single-line `/help` or `/status` (case-sensitive after ASCII space/tab edge trim) as a local command. It submits only the public `POST /api/chats/:chatId/local-commands` with the original `{commandId,text}` and never uses `/inputs`, start, stop, shell, Runtime or a model fallback. `/cd` keeps its current grammar/authority; `/cdx`, `/usr/bin`, prose, inline code and multiline text stay ordinary messages. A single-line command-like first token is not sent automatically: the composer disables the normal Send action and offers one deliberate `作为普通消息发送` action, which reuses the existing send flow with the current text/refs/selection. Edits and chat switches discard that action. Recognized local commands with refs or attachments are visibly blocked without dropping the selection or issuing a request; Stop, IME, Enter/Shift+Enter and focus ownership are unchanged, and local commands are allowed while the queue is running or paused.

`localCommandIntent.ts` persists one minimal per-chat, tab-scoped `{chatId,commandId,text,command,draftEditId,phase}` before the POST. A storage write failure blocks the request. Reload turns `submitting` into `unknown`; mount, reload, chat/tab changes, record-stream arrival and double activation never POST. A valid 200 `{data: receipt}` must match the exact chat, commandId, command, record schema/kind/result/sequence and nested identities. Accepted/duplicate records may settle only that command and clear only the exact submitted draft generation; newer text/refs/attachments remain. Definite structured E1 refusals clear the intent without clearing the draft; transport/lost/malformed outcomes stay pinned. Read-only records reconciliation may settle on exactly one matching authoritative record; otherwise an explicit `再次提交原命令` reuses the same commandId and raw text. Archived chats can only reconcile, not start a fresh local command.

`chatRecords.ts` projects valid `local_command` rows into compact Workbench entries in stable sequence order, deduplicated across POST/SSE/refresh/reload. They are not assistant turns, queued inputs or runtime output. `/help` shows only returned command data; `/status` shows the persisted observed directory, queue pause, pending count, current input/execution labels, native-session presence and override-presence flags. Raw IDs, routes, hypothetical settings, native actions and Runtime refreshes are not added.

R1 hardening: a single-line NUL-bearing command-like draft is kept behind the explicit ordinary action, not sent through `/inputs` or offered priority. The HTTP local-command decoder requires exactly one `data` key (no `error`/extra keys), and the v1 `/help` result must be the exact three fixed entries before it can settle. Local rows are filtered to the current chat and placed against authoritative `input.submitted` anchors without sorting turns; missing anchors use a trailing fallback. Local-only SSE/refresh rows do not re-read `GET /api/executions`; real execution-record changes still do. Same-ID resend requires the exact recorded miss, rechecks read-only, and refuses while another submission owns the write; the ordinary opt-in and local actions bind the persisted draft edit generation. After the initiating control settles, focus returns to the composer only if that control still owns focus; manually focused Stop/another chat is left alone. `/status` is labelled as a recorded-time snapshot and says `未暂停` when only the boolean is known. The intent store has only `submitting|unknown`; the definite-refusal lookup is one set.

## W11 D2 Chat-scoped approval reply

The existing inline approval card now consumes only the D1 Chat-scoped route
`POST /api/chats/:chatId/approvals/:requestId/reply`. It never falls back to the
generic execution reply route. Actions are shown only when the latest persisted
approval record for the exact active Chat input/execution/native request is
strictly `pending`; archived, terminal, moved, malformed, replied, missing and
different-execution evidence is not actionable. The card preserves public action,
resources and text when present and removes `始终允许` entirely.

`approvalReplyIntent.ts` persists one minimal per-chat tuple per execution/native
request in tab-scoped storage before the POST: original chat/input/execution/
request/operation/decision and a phase. No message, resource content or secret is
stored. A storage write failure refuses dispatch. Rapid or competing decisions
reuse the original intent and cannot allocate a second operation. On reload,
`submitting` becomes `unknown`; accepted/unknown remain non-actionable and offer
only read-only Chat/records/execution reads. A matching authoritative Runtime
approval record with `replied`/`rejected` is the only automatic clearance. A
malformed/mismatched/void/transport-failed response stays unknown; a matching
record is not proof that the stored decision was applied, and the other decision
is never selected automatically.

The card's accepted copy means "submitted, waiting for result", not allowed or
resumed. Focus remains on the local status when the clicked action disappears and
the exact interaction still owns focus; a late response cannot steal focus moved
to Stop or another chat. No new GET approval contract, queue control, backend,
Runtime or Web-wide draft framework was added.

## S2-B1 first-turn role switch

The chat header menu adds `更换智能体` only while the authoritative Chat is active and no pending switch exists. It reads Catalog `RoleSummary` and `RuntimeConfigSummary`; a target is selectable only when it is not the current role, unarchived, runnable, and resolves to the same explicit `runtimeId` as the current role. Same runtime kind, config name or missing `runtimeId` is not enough. The picker names the current role and says only the real effect: clears this Chat's model/thinking overrides and keeps directory, records and draft. Archived, paused, busy, already-used/no-silent-proof, missing-runtime and no-candidate states are shown as reasons; final eligibility remains the backend's.

`roleSwitchIntent.ts` persists one minimal per-chat tab intent (`operationId`, expected revision, original role, target role, phase) before the one `POST /api/chats/:chatId/role`; a storage failure sends nothing. A reload normalizes `submitting` to `unknown`; mount, SSE, refresh and focus changes never POST. While a switch is submitting/unknown/awaiting readback, new input dispatch and settings saves are paused, while draft editing, Stop/read-only checks, navigation and other chats remain available.

A 200 `{data: receipt}` is validated against the persisted intent; it is not treated as the current role. The UI requires a same-Chat authoritative GET at or beyond the receipt revision: equal revision must name the target, later revision is displayed as the actual current state, lower revision stays pending. An unknown/mismatched receipt is reconciled only by the exact `chat.role_switched` record (operation, Chat, from/to, fromRevision/revision) plus authoritative Chat; a target roleId match alone does not settle. Definite contract refusals preserve the draft and selection; network/malformed outcomes keep the original tuple and offer explicit read-only check or same-ID replay, never an automatic resend or a new ID. `chat.role_switched` SSE/refresh triggers a Chat GET and never writes `roleId` directly from the event. Timeline assistant attribution uses only public `responsibleRole`; missing old attribution stays neutral and is never replaced with the current role.

B1 Web engineering only: no Native/Provider/Session, no used-chat or cross-install switch, no new backend/schema/coordination layer, and no B2/used-session recovery.


## W12-M1 execution trace and observed usage

Each assistant turn with an execution exposes a keyboard-reachable `执行记录` button. Opening it uses only Chat records already loaded for that chat/execution and the already-associated `ExecutionSnapshot`; it performs no HTTP, Runtime observe/reconcile, persistence or arbitrary execution lookup. The panel says it is not a complete native Trace and uses only existing gap/unknown facts.

`trace.ts` is the single read-only Web projection. It adapts the fixed SIDERA `5d9e7619` identity/order/terminal/legacy rules without sibling imports or Task/Worker/NativeRunEvent types. Tool calls merge only by a non-empty real `toolCallId` (and uniquely compatible `assistantMessageId`); missing/conflicting identities remain separate legacy/ambiguous rows. Records are ordered by persistent Chat `sequence`; `runtimeSequence` is used only for runtime-event deduplication, and legacy rows without it remain visible. No duration is derived from Chat append time. Consecutive same-tool grouping and native duration remain deferred.

Tool input/content/error render only values already projected by Runtime and only from their contract event kinds (`input` from tool start/update, `content/error` from tool result): available, visible text/JSON truncation, `[OMITTED]`, `[REDACTED]` and missing are distinct; copy copies only the current bounded preview. Fragment summaries obey the same field whitelist. Unknown record data and native raw payloads are never printed. Reply/reasoning are compact public rows; approval remains the existing whitelist/card; terminal, gap and unknown are explicit.

Observed usage comes from the last same-execution usage-bearing status/usage record (flat `tokens.cacheRead/cacheWrite`, reconcile gap/live source distinguished); missing fields stay missing, explicit zero stays zero, and no currency is assumed when absent. An already-loaded terminal ExecutionSnapshot marks an unfinished tool as unknown without adding a read. Requested/reported model come from the associated ExecutionSnapshot; missing reported is `未核验`, never backfilled. No live usage, file-change/ownership or Git-diff UI is added.

Long traces render in bounded batches with `显示更多`; the default chat renders only the button. An execution with no loaded records still gets the empty entry, but model reads remain limited to turns with loaded trace records. This is a Web-only projection of existing public facts; no API, Server/Chat/Runtime, schema, dependency or native change was made.

## W12 native turn snapshot

Inside an open `执行记录` panel, `TurnSnapshotPanel` adds an explicit `本轮快照差异` action. Rendering or opening the existing Trace performs no snapshot request; only that action calls `GET /api/chats/:chatId/executions/:executionId/turn-snapshot`. The panel aborts on close/owner change, ignores late results from a previous Chat/execution, and never steals focus on async completion. It labels the result as a native turn snapshot (possible steer/shared-project concurrency, not Agent-exclusive and not shared Git), shows safe relative files/counts/patch status, and renders empty/omitted/more/truncated/pending/unavailable/unsupported states honestly. Copy uses only the displayed bounded patch; no HTML, path picker, patch apply/revert, Web Git, or raw Native data. No same-state Multica visual reference exists; visual remains U.

## W13-C3 explicit context restart

The paused-chat notice exposes one `重新开始上下文…` action only when the latest ordinary input by `queueOrder` is the exact G1 `rejected/session_resume_not_found`, its original operation and responsible role/runtime match the current Chat, an explicit `Chat.directory` and native reference are present, no current/non-terminal input or known priority control exists, and no matching `chat.context_boundary` already proves that failure was restarted. Missing `directory` keeps the previous send/resume behavior but never opens the dialog or POSTs; no default path is guessed. Unknown stop/approval visibility is left to the backend `409 control_pending`; no stop/approval state is inferred from history.

Confirmation re-reads Chat, all inputs and records and binds one full `{operationId,expectedRevision,expectedNativeSessionRef,expectedDirectory,unavailableInputId}` tuple before the single `POST /api/chats/:chatId/context-restart`. `contextRestartIntent.ts` persists that tuple per Chat in tab-scoped storage before the POST; storage failure sends nothing, double activation cannot allocate a second operation, and reload turns `submitting` into `unknown`. Only the exact public 200 `{data: receipt}` is accepted, and the receipt must match the persisted operation/Chat/revision/native reference/directory/failure identity and known execution; a bare/other-2xx/malformed/transport response stays unknown. Mount, reload, SSE and read-only checks never POST; explicit replay reuses the same operation and full request.

`chatRecords.ts` projects valid `chat.context_boundary` rows once per restart operation, keeps the old native reference only for internal matching, and never renders native IDs. Conflicting rows for one operation are excluded rather than letting a sequence-filtered row become proof; a valid boundary already observed is not replaced by a later malformed page for the same sequence. Settlement binds the unique boundary to the authoritative failed input's operation/execution and to the original native reference, plus the receipt when present; equal revision must show the paused/no-reference result, while a higher revision can settle the proven historical boundary without downgrading newer state. A boundary event refreshes inputs as well as Chat because C2 can fill the failed input's execution identity in the same commit. Otherwise the original intent remains pending. The boundary is placed against `input.submitted` anchors, preserves old turns/attachments, and does not synthesize success from malformed records.

While a restart is submitting/unknown/awaiting readback, new ordinary/directory dispatch, retry, priority interrupt-and-send and resume are gated for that Chat only; drafts, navigation, local commands, read-only checks, Stop, approval and withdrawal remain available. The same local-work gate is applied before showing and confirming a new restart, so a pending submission in this tab cannot race a second write before the server observes it. An exact restart candidate with no continuable input disables an empty `继续队列`; after a proven boundary, empty or directory-first resume is disabled while an ordinary pending message can still be explicitly resumed, and the paused status states the visible reason. A definitive refusal clears only that operation; unknown results keep it and offer only read-only check or same-ID replay. Normal send/stop/resume/approval/priority/`/cd` and first-turn role-switch behavior are unchanged.

## OAR-4 全站 Warm Editorial Studio 界面与 14 类运行时工作台

- **五栏精简导航与深链全兼容（`Sidebar.tsx`、`App.tsx`）**：一级侧栏收口为 `对话`（`/chats`）、`智能体`（`/roles`）、`运行时`（`/runtimes`，在 `/runtime-configs*` 下同步高亮）、`连接与凭据`（`/connections`，保留 `/connections?view=memory` 回跳）、`技能库`（`/skills`），采用诚实静态标识 `本地工作台`（不伪造实时在线绿点）；同时在 `App.tsx` 与 `workspaceObjectTabs.ts` 完整保留 `/terminals`、`/terminals/:id`、`/runtime-configs`、`/runtime-configs/:id` 的深链路由、ObjectTab 与既有状态机行为。
- **Warm Editorial Studio 令牌（`src/styles/tokens.css`、`src/styles/editorial-studio.css`）**：暖砂纸侧栏（`#f5f2eb`）、暖石灰岩主画布（`#fcf9f3`）、暖象牙单页表面（`#ffffff`）、赤陶主色（`#9a401b`）、鼠尾草绿（`#2d6444`）、赭石黄（`#c26d33`），纯本地字体（零外部字体/CDN 请求）与 `tabular-nums` 等宽数字对齐，无左侧粗竖条、无渐变字与卡片多层嵌套边框。
- **14 类 OAR 运行时工作台与真实用量看板（`src/features/runtimes/`）**：
  - `runtimeCatalog.ts` 与 `RuntimeBrandIcon.tsx` 覆盖全部 14 类 OAR 运行时（`opencode`、`codex`、`claude`、`pi`、`antigravity`、`kimi`、`grok`、`qwen`、`dsh`、`factory`、`qoder`、`codebuddy`、`devin`、`bottega`），将服务端返回的品牌 SVG 严格验证并编码为沙箱化 `data:image/svg+xml;utf8,...` `<img alt="" />`（零 `dangerouslySetInnerHTML`）；
  - `/runtimes` 提供本机分组分栏工作台，同品牌多安装按品牌入口呈现并保留各自独立安装身份；初始加载不自动探测账号，仅显式点击「检查账号与配额」时调用 `GET /api/runtimes/:id/auth-status` 展示登录态、`accountUsage` 订阅配额窗口与 `POST /login`（对 `dsh` / `bottega` 等外部环境变量凭据诚实展示无需登录向导说明）；
  - `RuntimeUsageDashboard.tsx` 消费 `GET /api/runtimes/:runtimeId/usage?days=7|30|90`（带 `AbortController` 与请求序号防竞态），支持 `7天/30天/90天` 与 `按日/按周` 切换、真实总 Token/输入输出/缓存命中率（`null -> — / 未报告`）/执行次数与成功率 KPI（严禁虚构美元费用）、堆叠柱状趋势图（零用量时显示安静空态）、`按智能体/按模型` 构成切换及可折叠 `linkedRoles` 列表点击直达 `/roles/:roleId`。
- **智能体工作台与快照安全（`src/features/roles/`）**：`RoleDetailPage` 收敛为 `近期活动` / `运行与模型` / `系统指令` / `能力挂载` 四组标签（在 `近期活动` 顶部提供 `活动概览` / `工作队列与审批` 切换直达 `RoleWork`，完整保留 `?view=overview|work|settings|instructions|capabilities` 深链），在 `RoleSettings`、`RoleOverview` 与 `NewAgentDialog` 中支持全部 14 类运行时、按 OAR 权威 `credentials.env` 映射开放匹配的工作台模型 Key 以及基于真实 `capabilities` 的动态能力摘要行；`PreparationStatusCard.tsx` 适配可选 `observedAt?` 与 `inspectedAt?`，当 `observedAt === undefined` 时展示 `未观察（检查于 …）`，杜绝 `Invalid Date`。
- **对话顶栏 `>_ 项目终端` 抽屉与动态图片门禁（`ChatWorkspace.tsx`、`ChatProjectTerminalDrawer.tsx`、`ChatComposer.tsx`）**：`>_ 项目终端` 抽屉默认收起（首次打开对话零额外终端请求）；展开后按需读取 `/api/interactive-terminals`，仅对支持 `interactiveTerminal` 的已登记 Codex 安装开放当前目录新建终端，支持抽屉内嵌入单写者围栏 `TerminalDetailPage` 或跳转 `/terminals/:terminalId`，关闭抽屉或切换对话只卸载视图与断开 SSE，绝不调用 `POST /close`。`ChatComposer` 与 `ChatWorkspace` 改为基于当前角色运行时 `capabilities.execution.constraints.images` 与模型模态动态提示 PNG 图片能力，100% 保留 `W06`–`W14-T2` 既有状态机。

## 跨屏幕尺寸一致壳体与内容区布局规范

- **统一壳体与舞台令牌（`src/styles/tokens.css`、`app.css`、`config.css`、`editorial-studio.css`）**：
  - 全站定义并消费 5 个共享布局令牌：`--sidebar-width: clamp(216px, 16vw, 252px)`、`--rail-width: clamp(244px, 19vw, 280px)`、`--stage-pad-x: clamp(18px, 2.2vw, 32px)`、`--stage-pad-y: clamp(16px, 1.8vw, 22px)`、`--stage-max-width: 1280px`。
  - 所有页面共享一致的一级侧栏宽度 `--sidebar-width` 与顶边基线 `--stage-pad-y`；含二级列表的双栏页（`/chats`、`/runtimes`）共享同一二级栏宽度 `--rail-width`。
  - 所有主舞台内容区（含聊天消息区与输入框、运行时工作台、目录与设置页）采用左锚定布局（`margin-inline: 0`，左内距统一 `--stage-pad-x`，可读宽度受控于 `--stage-max-width` 而不使用居中漂移），在 `1280×800`、`1440×900`、`1920×1080` 三档桌面视口下保持无横向溢出与一致视觉节奏。

## W14-T2 owned interactive terminal Web views

`/terminals` and `/terminals/:terminalId` expose the owned interactive Codex terminal directory and detail views without importing `@workbench/runtime` or adding dependencies. `Sidebar` adds `交互终端` under `AI 团队`, `workspaceObjectTabs` extends `ObjectKind` with `'terminal'` (retaining `workbench.workspace-tabs.v2` and legacy v1 compatibility), and `apps/server/src/app.ts` adds `/terminals`, `/terminals/`, and `/terminals/:id` (with optional trailing slash) to `isWebPagePath`. Closing a terminal ObjectTab, switching routes, or closing a browser tab only unmounts the view and closes its SSE stream; it never calls `POST /close`.

Each mounted detail view generates an in-memory UUID `viewerId` (never written to `sessionStorage` or `localStorage`) so duplicated tabs and reloads always enter read-only with distinct identities. `useInteractiveTerminal` validates UUID route IDs upfront (immediately showing a terminal invalid-link error with zero `EventSource` reconnects), connects `EventSource` to `/api/interactive-terminals/:terminalId/events?viewerId=...`, enforces monotonic per-connection sequence, same-generation lifecycle ordering (`live < finished < closed`), request-start HTTP leaseVersion baselines so delayed HTTP `control: null` responses cannot overwrite newer SSE leases, refreshes passive `GET /screen` through a single-flight 50ms micro-batched `AbortController` fetcher that applies responses only when `screen.generation === currentGeneration`, preserves the last same-generation screen on `finished`/`closed`, shows a non-blocking reconnect status on transient disconnect, stops reconnecting on `closed` or permanent `400`/`403`/`404`, and sends a best-effort `keepalive` `/control/release` on `pagehide` only when this view holds control.

While read-only (`isController === false`), zero write or resize requests are sent and no resize observer or timer runs. Explicit single-writer takeover (`POST /control/acquire`) enables fenced serial writes (`terminalWriteQueue` + shared `shared/ui/imeGuard.ts` `isComposingKey` dual-signal IME guard used across `ChatComposer`, `ChatWorkspace` rename, and `TerminalDetailPage` + `textToKeyTokens` non-Enter key typing + quick control keys + interrupt + `createPtyResizeCoalescer` 150ms settle with origin===target zero-send and immediate cancel on lease loss/generation change/unmount). Local `(generation, leaseId, viewerId)` fencing is re-verified synchronously on queue dequeue and before any retry so lost-lease queued writes or retries emit zero POSTs. `403`/`409` conflicts preserve unsent draft text and re-fetch authoritative `GET`, while `5xx`/network/undecodable `2xx`/ambiguous failures retain the exact `operationId`, lock new submissions until explicit same-ID retry or abandon, and preserve post-submit draft edits when retry settles. Create dialogs allow only registered Codex installations with `capabilities.interactiveTerminal.status === 'supported'`, display protocol adapters disabled with explicit reasons, require an explicit directory, and lock pending ambiguous creation parameters until retry or explicit abandon. Acquire/Release moves focus smoothly without allowing remote SSE updates to steal focus.

## CWUX-2 对话步骤折叠流、斜杠命令面板与工作区文件/Git 抽屉

- **工具调用与中间步骤折叠流（`src/features/chat/activitySummary.ts`、`src/features/chat/TurnActivityTimeline.tsx`、`src/features/chat/ChatWorkspace.tsx`）**：
  - `activitySummary.ts` 为零外部依赖纯函数模块（不导入 `@botiverse/oar` 或任何 `@workbench/*` 后端包），直接消费 `trace.ts` 从持久 `ChatRecord` 归并出的 `TraceTool[]` 与 `reasoning`，将异构 Runtime 工具映射为 `read` / `edit` / `search` / `command` / `skill` / `mcp` / `web` / `subagent` / `other` 语义步骤，推导运行态 `activeHeadline` 与结束态 `settledSummaryLabel` 供对话时间线与后续项目工作区卡片复用；
  - `TurnActivityTimeline.tsx` 采用外层 `div` + 独立 `<button aria-expanded aria-controls>` + 独立详情区（禁止按钮嵌套按钮），渲染在助手回复正文上方：运行态展示紧凑实时活动横条，结束态默认折叠单行摘要，对 `failedCount > 0` / `unknownCount > 0` 显式外露警示徽标，展开后可阅读 `思考过程` 并逐行查看各工具的有界 `输入参数`/`输出结果`/`错误信息`（保留 `available/truncated/omitted/redacted/missing` 五态）与一键复制；同时完整保留助手底部既有 `执行记录` 面板与 `TurnSnapshotPanel`（`本轮快照差异`）。
- **`/` 斜杠命令与已挂载 Skill 浮层（`src/features/chat/slashCommands.ts`、`src/features/chat/ChatComposer.tsx`、`src/App.tsx`）**：
  - 仅在 `directorySuggestionPrefix(value) === null` 且单行输入匹配 `/^\s*\/([^\s\r\n\0]*)$/` 时激活 `<div role="listbox" aria-label="斜杠命令与技能">`，保留 `/cd` 既有的 `授权目录根` 列表；
  - 默认高亮索引 `activeSlashIndex = -1`，不改变直接输入 `/help` 回车或未知 `/foo` 走 `作为普通消息发送` 的 W11 契约，并严格通过 `isComposingKey` 与 `composingRef` 防护中文输入法组合；
  - 支持 `/help`、`/status`、`/cd <路径>`、`/model`、`/new`（透传当前角色以同智能体新建对话）与当前角色已绑定未归档且目标 Runtime 支持会话级投递的 `/skill:<name>`（选中插入自然语言前缀而非以 `/` 开头），并在输入框工具栏提供 `/ 命令` 快捷触发按钮。
- **顶栏 Git 分支/`worktree` 胶囊与工作区抽屉（`src/features/chat/ChatWorkspaceDrawer.tsx`、`src/shared/api/client.ts`、`src/styles/editorial-studio.css`）**：
  - 仅在 `data.chat.directory !== undefined` 且 `chatId` 为标准 UUID 时请求 `GET /api/chats/:chatId/workspace`（带 `AbortController` 与递增请求序号防跨会话与过时回包；失败落入抽屉本地 error 态，绝不污染主对话公告栏）；在进入会话、权威目录变化及执行轮 `running` 从 `true -> false` 结束时自动刷新，保留 `.chat-header__meta` 精确 `当前目录：...` 文本；
  - `GET /api/chats/:chatId/workspace/tree` 仅在右侧抽屉打开且位于 `文件树` 页签时按需请求，支持子目录按需展开、`Git 变更` 列表、`插入路径` 到草稿及仅当 `projectContextAuthorized === true` 下的 `@ 引用` 联动；宽屏（`>= 1120px`）采用双列并排，窄屏（`< 1120px`）采用右侧叠层滑出且保证多视口下零横向溢出（`scrollWidth <= clientWidth`）。
