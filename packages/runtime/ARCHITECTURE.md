# Runtime 接入模块

更新：2026-11-25（S1 包外 Mac 验证；W08 A1/A2 工程验收仍有效）。公共包 `@workbench/runtime`。

## 所有权

安装发现、能力描述、原生适配、执行/Session/进程生命周期和公开运行事件。Runtime 接收已解析设置、用户输入、工作目录、原生续接引用和注入的凭据/资源端口；它不导入 catalog/chat 的内部对象或存储，也不拥有聊天队列。

## 公开入口

`packages/runtime/src/index.ts` 导出 `workbench.v1` 可序列化合同与工厂：

- `createRuntimeModule(options)`：不打开数据库、不读凭据、不探测原生安装、不启动进程。
- `RuntimeRegistry.list()` / `describe(runtimeId)`：静态注册的 Runtime 描述和能力。
- `RuntimeExecutionGateway`：`start`、`getOperation`、`observe`、`events`、`interrupt`、`replyApproval`、`reconcile`、可选 `reconcileExisting`、`moveSession`、`verifySessionMove`。聊天与无聊天宿主共用这一个入口；`reconcileExisting` 是启动核对用的严格无启动路径，只使用当前 manager 中已核实存在且身份匹配的 owned 原进程，不创建 facade/进程/Session、不读凭据、不 prompt/stop/wake；无端口/身份不可证/持续读取失败保留原持久身份和 claim 并记 unknown，关闭或执行身份换代后的迟到响应不写入。显式 `reconcile` 与 HTTP 路由保持原语义。`moveSession` 保留 legacy 两参数入口；`moveSessionForAttempt` 把 Chat operationId 作为非授权 attempt 身份与独立 reservation 一起保存，Runtime 按真实 POST 前后阶段返回 confirmed/refused/unresolved。成功 completion 与目录、reservation 清理同事务写一条 latest move receipt；新 reservation 原子 supersede 旧 receipt。`verifySessionMove` 先授权，再只接受原 attempt 的精确 pending reservation 或精确 completion receipt，返回窄 move 事实；目录相等/同 from-target/旧无绑定行/迟到 attempt 都不能确认，不发送 mutation、不返回通用 Session DTO。
- `RuntimeNativeSessionService`：`prepare`、`createSession`、`getSession`、`reconcileSession`、`moveSession`、`verifyMove`、`dispose`。
- `RuntimeModule.close()`：释放本模块 owned 的 native 进程；并发/重复调用共享同一结果，未配置 Native 时是无副作用 no-op。
- `RuntimeModule.models.inspect(request)`：W07 A1 的显式 metadata inspection。它在同一 owned process manager/lease 上观察指定 Runtime 的 provider/chat model/variant snapshot，可选选定模型三态；不创建 Session、preparation 或 prompt。无 credential 时零 SecretReader；有 credential 时先授权 `model.inspect`，再以 `credential-check` 读取该 ref，秘密只进入 child env。
- `ResolvedExecutionSettings`、`RuntimeExecutionRequest`、`ExecutionStartReceipt`、`ExecutionSnapshot`、`ExecutionEvent`、`StopReceipt` 等。
- `resource-content` 公开纯 ABI：`validateSkillPackage`、`validateMcpDefinition`、Skill manifest/read 类型与 MCP definition/read 类型；Catalog 复用同一实现，不安装第二个 frontmatter 解析器。
- `RuntimeResourceReader`、`RuntimeResourceReadContext`、`RuntimeResourceSelection`：宿主注入的版本化正文读取端口。`nativeSessions.prepare` 在非空资源绑定时，以已授权的精确 pins 读取正文；空资源不依赖 reader。

W01 默认 gateway 明确返回 `runtime_unavailable` / `not_implemented`，不显示成功假数据；真实 OpenCode 适配在 W04 接入。`runtimeMigrations` 拥有安装、进程、preparation、Session、pending move（含内部 reservationId）、operation、execution、execution event 与 approval 表；server 只应用迁移并注入 SQLite 连接，不直接查询这些表。

## 依赖与副作用

- 允许依赖：Node 标准库、下层原生适配器、精确 `yaml: 2.9.1`（仅共享 Skill frontmatter 解析）。
- 禁止依赖：catalog、chat、server、web。
- 公共导入不得读取秘密、启动原生进程或访问数据库。headless 宿主测试覆盖导入和组合。

## W08 A1/A2 共享资源 ABI 与原生交付

- `SkillPin`/`McpPin` 新增 `resourceId`、`revision`、`digest`；MCP pin 另带非秘密 `credentialIds`/`enabled`。旧 `path`/`packageHash`/`configurationHash` 只作兼容，不作为新可信身份。
- Skill ABI 固定 `workbench-skill-v1`、根 `SKILL.md`、128 files/256KiB/2MiB/路径与 frontmatter 限额；支持 utf8 与严格 base64 辅助资产，manifest 按规范路径排序并由实际 bytes 计算 sha256/packageHash。
- MCP ABI 固定 `workbench-mcp-v1` 严格 stdio/http union；literal/secret refs 显式，拒绝未知字段和 Runtime source/模型环境名（`WORKBENCH_MCP_SECRET_*`、`WORKBENCH_MCP_SLOT_*`、`WORKBENCH_OPENCODE_MODEL_KEY`）。stdio `command[0]` 可为 PATH 名或显式路径（`shell=false`）；target 可显式声明自己的 PATH/HOME/XDG/NODE_OPTIONS/LD_PRELOAD 等 literal/secret，只进入 descriptor→target env，不继承未声明父变量。stdio literal 原样传递（含 `{env:...}`）；只有 HTTP URL/header 等由 Native 解释的 literal 继续拒绝插值。digest 由服务器对定义计算。
- `RuntimeResourceReader` 接收 runtimeId/scopeId/roleRevision 与精确 pins；Catalog composition 注入闭包 adapter，Runtime 不 import Catalog 表或文件布局。
- A2 的 prepare 在资源 pin 非空时先一次 authorize（captured roleRevision/refs），再经 reader 精确读取并按同一 ABI 重算 digest；模型/MCP secret 只为实际启用且选中的项读取，actual version 进入 snapshot。非空 snapshot 还含 workspaceDirectory、delivery ABI、refs/digests；空资源保持旧 identity，无 reader 也可 prepare。
- owned delivery 目录写完整 Skill 副本（仅改交付 `SKILL.md` 的 name）和 MCP descriptor/config；Skill/MCP alias 由 scope/resource/revision 稳定派生，policy 为 deny* + 精确 owned allow。disabled MCP 保留 `disabled:true`、零 secret、零 allow。
- stdio MCP 由生产 `mcp-stdio-launcher`（仅 Node builtins、编译到相邻 JS）执行透明 stdio、尾帧排空和实际 close 驱动的 EOF/signal/stdout-error 有界收尾；target env 只由六项 base + 显式 literal + 自身 secret 构造。launch record 按 owner Native PID/start generation 分文件，旧清理不能消费后继记录。`process.ts` 的 wrapper env 固定 `OPENCODE_CONFIG_PROJECT_DISABLE=1` 并空覆盖 NODE_OPTIONS/LD_PRELOAD/LD_LIBRARY_PATH；descriptor 由 Runtime 传入实际编码字节数和 digest，launcher 同 fd 有界读取并核对，不设第二套猜测上限。描述文件校验失败与目标启动失败分别报告，均不记录 argv/env 原文。
- 进程 manager 复用同一 lease/close 责任，处理子进程前核对记录的 owner PID、start generation 及 cmdlineHash。`Z`/`X` 或 `/proc` 不可读且 signal 0 明确返回 `ESRCH` 可独立证明退出；仍存活时，发信号和跨等待复核使用完整身份，`EPERM` 或无法确认身份保留 `resource_release_unknown`，不误记为关闭。Native 退出不等于 target 退出。Skill 交付树提交为目录 0500/文件 0400；同 snapshot 已相同的 live config 直接复用，不同内容拒绝。
- `RuntimePreparation.resources` 与 `nativeSessions.getPreparationResources` 只结合持久非秘密 snapshot 和当前 managed process 的 Native metadata；不 reader/vault/spawn/reconnect。每个资源用 `observed` 区分实际 inventory 与 config 事实；deny* 省略的 disabled 只能是 `not_reported`/`observed:false`，不伪称 Native disabled/connected。GET await 后重核 managed/closing；有效 config 精确核对 MCP transport/command/descriptor digest/cwd/URL/header key，拒绝 foreign inventory。migration `0009` 只加 nullable `resource_snapshot_json`；旧 preparation 为空/不可用，不伪造 connected。

## Darwin 进程身份观察与构建

- 官方 `build:backend`（含 `dev` 初始构建）与 Runtime workspace `build` 在 Darwin 上用本机 Command Line Tools 把 `native/macos-process-observer.c` 编译为与 dist 模块同目录的固定只读 helper `dist/macos-process-observer`；Linux 构建跳过并不保留 Darwin 产物。运行时不调用 clang/SDK，helper 从模块路径定位，不使用 cwd、PATH、descriptor 或环境重定向；失败构建会移除旧产物。
- `process-observer.ts` 是 manager/launcher 共用的内部观察入口：Linux 读取 `/proc`；Darwin 调用 helper，使用 `PROC_PIDTBSDINFO` 的微秒启动字段和 `KERN_PROCARGS2` 的 argv SHA-256。helper 只观察自有 PID，不发送信号，不读取/输出环境或原始 argv；权限、短读、畸形、超时和跨采样不一致均为 `unknown`。
- 同代 argv 变化、活进程身份不完整或 helper 不可用不能作为释放或发信号依据；不同启动代次只说明旧进程退出。Mac 启用 stdio MCP 前校验 helper；launcher 在 spawn 前取得 owner/wrapper 身份，spawn 后活 target 身份不明时走既有有界关闭路径，不进入正常 stdio 服务。Linux 的既有 `/proc`、持久记录和 descriptor 语义不变。

## S1 包外 Mac 验证

`scripts/verify-packed-runtime.mjs` 从固定源码构建、`npm pack --offline --ignore-scripts`，在仓库外临时消费者离线安装 tarball，只经根入口导入，检查 ESM、严格 NodeNext TypeScript、宿主自供 SQLite + `runtimeMigrations`，再运行合成协议。验证器只接受新证据路径并在构建前原子创建/认领；已存在路径（含并发第二个验证器）直接失败，不写 `verification.json` 或覆盖 tarball。消费者子进程使用受控环境：临时 HOME/TMPDIR、空 npm user/global 配置、全新离线 npm cache、清空 `NODE_OPTIONS`/`NODE_PATH`，并按真实路径断言消费者在源码树外；测试工具从仓库已安装 `node_modules` 打成锁定本地 tarball（`yaml@2.9.1`、`typescript@5.9.3`、`@types/node@24.19.2`、`undici-types@7.24.6`），不经 registry、个人 npm 配置或 workspace symlink。安装后的运行依赖只有锁定 `yaml@2.9.1`。

`test/packed-runtime/` 是包外测试工具而非产品入口：`fixture-opencode.mjs` 是真实子进程 HTTP/SSE 对端，`fixture-codex.mjs` 是 stdio JSON-RPC app-server 对端，`fixture-mcp.mjs` 是受控 MCP target，`fixture-host.mjs` 用公开 `createRuntimeModule`/`RuntimeDatabase`/`RuntimeExecutionGateway` 组织执行。正常路径对 OpenCode/Codex 各做一次正式 `start`、事件/状态、重复 operation 同身份（关闭后原生 prompt/turn 计数仍为 1）和 `close`；断言精确回复、唯一 `outcome=succeeded` terminal、连续事件序列、精确原生 Session 身份，并检查自有 child PID 退出、无关 sentinel 存活。MCP 使用包内 `mcp-stdio-launcher.js`，核对包内 observer 的 owner/wrapper/target identity、日志/PID 对应、stdio 透传、尾帧和 target exit；另有 launcher 在 target summary 前退出、注入 `close()` 拒绝和 `close()` 超时三个有界失败收尾证明；MCP 判定输出前等待 `close` 事件而不是仅 `exit`。发现路径覆盖四类、三份真正不同 Codex、链接别名折叠、应用包精确路径/来源、零版本探针/登录 shell/执行，并保留稀疏 complete、shell 失败 partial 和空扫描 error 的状态/可信候选。拒绝授权核对预期 `RuntimeModuleError` 身份，证明零 spawn 标记/协议请求/prompt/secret 读取；Codex 不支持资源路径分别证明零 spawn/turn/read/secret。

该验证是合成 Native/Provider 对端，不是真实账号、真实模型或人工体验；只覆盖 Darwin arm64。Linux/第二 Mac 架构/远程和发布签名仍须另验。生产 `src`、`native`、原 build 脚本和根依赖不在 S1 修复清单内。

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

### W04A 安装、准备与 owned Session

- `RuntimeInstallationRegistry` 显式登记绝对可执行路径并只调用 `--version`；不扫盘、不复制 binary、不隐式拉起 server。`kind` 为通用字符串，当前仅 `opencode`，其他 kind 在 probe/进程前拒绝。`RuntimeRegistry` 会列出静态 adapter 与已登记安装。显式重复登记会重新探测同一路径；同路径升级更新原 runtimeId/version，失败则保留旧登记。
- `RuntimeModule.nativeStatus` / `OpenCodeNativeStatusService` 是选定安装的有界账号元数据端口：只按已登记 executable 运行 `opencode models --standalone` 与 `opencode auth list --standalone`，返回 store 状态、模型引用、最多连接数和固定 login 文案，不返回凭据值/完整 DTO，不执行登录、prompt 或 provider。`nativeDataDirectory` 表示 OpenCode 消费的 XDG_DATA_HOME 根（HOME-only 为 `$HOME/.local/share`），数据库为 `<root>/opencode/opencode.db`；任何非空 `OPENCODE_DB` 覆盖（绝对/相对/`:memory:`）在本构建明确拒绝为 `native_db_override_unsupported`，status 与 preparation 同判且均不启动 Native 子进程，preparation 在读取角色资源/MCP 秘密前即拒绝；不切换账本、不读个人库。宿主注入的 `nativeDataDirectory` 即 XDG_DATA_HOME 根，优先于环境中的 `XDG_DATA_HOME`/HOME 并按原值使用，不解释或覆盖 `OPENCODE_DB`；缺失/不可读/不支持时不得静默创建或切换数据库。多条连接表示存在本机凭据并由 Native 解析当前账号，不按第一条猜测。
- `RuntimeModule.discovery` / `LocalRuntimeDiscovery` 是只读的 `GET /api/runtime-discovery` 来源：检查绝对 PATH、固定已知位置和 macOS app Codex 候选，按 kind+realpath 去重，跳过真实项目内/非普通/当前用户不可执行（X_OK）文件；HOME/文件系统根不当作项目，默认启动目录需显式边界或 .git/package.json 标记；只为缺失名称做一次有界、缓存的登录 Shell 固定名单补全。发现不执行任何找到的 binary，候选 version 为 null，不创建登记/配置/角色/Session/进程，不读凭据、不发模型请求；只把唯一规范路径匹配的登记投影为 `linkedRuntimeId`，不合并 legacy 登记。`GET /api/runtimes` 仍是 registered-only。
- Native module 不绑定固定安装；`RuntimePreparationRequest.runtimeId` 显式选择，内部按 runtimeId 懒建/复用 process manager/facade；同一 module 可分别使用多个安装。Catalog `resolveExecution` 返回 runtimeConfig 快照中的 runtimeId。
- `RuntimeAuthorizer` 接收 runtimeId、workspaceDirectory、preparationId/nativeSessionId；UUID 和真实可访问 workspace 在 secret/路径/spawn 前校验。未注入 authorizer/secret reader 时 native 操作不可用。
- `runtimeMigrations` 拥有安装、进程、preparation、Session 与 operation 表；server 只应用迁移并注入 SQLite，不直接查表。
- Runtime 的正式输入支持 host-delivered PNG `images`（最多 8 MiB/输入，校验 PNG 签名与总数）；Pi 只在选定 provider/model 的 native catalog 明确报告 `image` 输入时发 prompt，纯图文本可为空，其他 Runtime/格式不推断支持。

Pi 是第四种可按安装选择的 executable adapter（与 OpenCode/Codex/Claude 并列）：`PiNativeStatusService` 解析选定 `PI_CODING_AGENT_DIR`（绝对、`~/`、`$HOME/`、`${HOME}/`；普通相对路径明确 `pi_agent_dir_relative`，绝不回落到默认或另一档），用 `auth check --provider ... --json --no-refresh` 与 RPC `get_available_models`/`set_model`/`get_available_thinking_levels` 读取 typed 账号、完整模型身份和逐模型 effort；不发用户消息、不调用模型、不加载 extensions/MCP/skills/context。无 provider/catalog 时 `login.display` 只含可执行命令，`/login` 放独立 `hint`。`PiNativeService` 用 `pi --mode rpc`、`--system-prompt`、禁用 tools/extensions/MCP/skills/context/trust 执行；每 Chat 私有 `--session-dir`，首轮 `--session-id`，后续必须用保存的精确 `--session` 文件并在任何 prompt 前核对 `get_state.sessionId/sessionFile`；1.5.2 对缺失文件会静默分配新 id，故缺失 transcript 报 `session_reconcile_not_found`、零 prompt/零替换。success 需要 `message_end` stopReason + `agent_settled` + owned exit；abort ACK 或 `agent_end` 单独不算停止。resources/move/permissions/approvals/Workbench-key 不实现。
- Claude Code 是第三种可执行 adapter：`ClaudeNativeStatusService` 用选定 `CLAUDE_CONFIG_DIR` 的 `auth status --json` 和仅控制请求的 stream-json `list_models` 读取 typed 账号/模型/effort，不发用户消息、不调用模型、不读凭据文件；`default` 折叠到实际 resolved model，无静态伪造目录。若 profile 缺失但宿主提供 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`，检测使用临时 owned scratch 后删除，不创建缺失的真实 profile；显式 preparation 才可在 env auth 存在时初始化该选定 profile；无 env auth 的缺失 profile 保持 missing+官方 `claude auth login`，unreadable 独立。`ClaudeNativeService` 以 `-p` stream-json、`--safe-mode`、空 tools、strict MCP、禁用 slash、plan 权限执行，`--append-system-prompt` 携带角色指令，`--session-id` 创建、`--resume` 复用同一 session；`control_request/interrupt` 的 correlated success + 原生 `error_during_execution/aborted_streaming`/exit 后才报告 interrupted，缺失 session 不替换。resources/move/permissions/approvals/Workbench-key 不实现。
- Codex 是第二种可执行 adapter：官方 Node-based launcher 在桌面最小 PATH 下由 runtime-local helper 仅把 Workbench 宿主 Node 目录加到 registration/status/app-server/fallback 的 PATH 前部，保持选定 executable/runtimeId/version，不跑 login shell、不复制终端环境、不改全局配置；原 app-bundle/standalone/OpenCode 路径不变。`CodexNativeStatusService` 在选定安装上以 owned stdio 启动 `codex app-server`，`initialize` 后只用 `account/read {refreshToken:false}` 读取 typed 账号状态，并以 live `model/list` 或该安装的 `debug models --bundled` 提供按模型 effort 目录；不读 `auth.json`/keychain，不把 exit 1 当未登录；custom provider 按官方非秘密 `settings.auth` 区分 `none`、`environmentVariable`（只检查声明的 envKey 是否存在，不回显值；宿主进程环境或显式注入中只按该名称复用这一项，不转发完整环境/不读 shell 文件）与未知，缺变量时明确 `native_provider_env_missing`/`codex_provider_env_unavailable`，不误导为 OpenAI 登录；`modelProvider/list` 读取失败时保持 `provider requirement unknown`，不因默认 openai + account null 推断必须登录 OpenAI。`CodexNativeService` 在保存角色时不创建 thread；Chat 首次执行时 `thread/start`，后续 turn 用 `thread/resume` 恢复同一 opaque thread，`turn/start` 携带 model/effort/role instructions，`turn/interrupt` 复用 execution interrupt。每次 turn 使用独立 owned app-server，EOF/exit/timeout 收敛挂起请求并只回收该 child；resources/move/permissions 未实现时在副作用前明确拒绝。默认 `sandbox: read-only`、`approvalPolicy: never`，不默认开放 approval/tool 权限。`CODEX_HOME` 是选定安装的 native store，可由 host 显式注入；本地 provider fixture 只通过测试注入的最小环境，不读取个人 auth。
- `RuntimeNativeSessionService.prepare` 的 `authSource: 'native_current'` 分支不调用 model SecretReader，使用 native canonical provider 和 `agents[agentId].model`（session 请求 DTO 仍为 `{providerID,id}`），只读取独立 MCP secrets；legacy `credentialIds` 分支保留 alias + SecretReader。native 分支仍要求精确资源/model authorize、精确 MCP refs、数据根上的既有 DB；缺失时返回 `native_account_unavailable`，不创建新 DB。`RuntimePreparation`/Session/ExecutionSnapshot 持久化并投影 authSource；native 角色生成直接 MCP 工具时需要显式 `execute: deny`。
- `RuntimeNativeSessionService.prepare` 使用 catalog 注入的 versioned SecretReader（runtime 不 import catalog），生成 alias/provider/env/policy/agent 配置；scope config 与安装级 native data 分离。公开 `RuntimePreparation` 只含 preparationId/runtimeId/scope/model/agent/workspace/status，不含 port、config/data 路径或原生 client。默认 authorizer 未注入时无 native preparation。
- 进程生命周期由单个 child 句柄持有：spawn 后立即观察 `error`/`exit`；启动用流式 UTF-8 decoder 收原始字节、按完整行解析后才清 ANSI（支持分块、CRLF、跨 chunk 转义/多字节），只接受与本次请求一致的 port，并用 `/api/info` 核对真实 pid 与规范化版本。早退不会等满 timeout；ready 后意外退出会移出复用池并记录失败事实。任何 spawn 后失败都尝试终止并等待本次 child 的真实 exit；`closeProcess` 与 `dispose` 先给 SIGTERM，有限宽限后才 SIGKILL，未收到 exit 不标 closed。
- `RuntimeNativeSessionService` 的 prepare/create/get/reconcile/move 在 facade 自身登记在途调用；`dispose` 先关闭新准入并与 process manager 并行收敛，等全部已受理调用（含挂起 SecretReader/HTTP 与本地 DB 记录）结束后才 resolve，调用错误仍回原 caller。公共 `RuntimeModule.close()` 保持同一 Promise。
- 进程池按 runtime/scope/snapshot 复用，并以内部 lease 计数区分共享使用者。一次 metadata 失败只释放本次获取；只有无其他 preparation/执行持有者时才回收本次失败创建的进程。显式 module/app dispose 仍关闭全部 owned 进程，不因历史 Session 引用阻止退出。W04B 在同一机制上按 execution 持有/释放。
- `createSession/getSession/reconcileSession/moveSession` 使用显式 owned id 与统一读回校验：id/title/agent/alias/model/variant/owner/scope/snapshot/preparationId 及当前期望目录。create 先持久记录原 id；POST/GET 异常保留 `unverified`，错误携带 `RuntimeModuleError.nativeSessionRef`（runtimeId + native id），`getSession`/`reconcileSession` 可直接沿该引用只读核对原 id，不另建 Session。`verifyMove` 只在 move-capable adapter 的既有 managed context 上、经 `session.get` 授权后核对原 move reservation/target；unsupported adapter 在 Native I/O 前返回 rejected，不进入通用线程读。move 在首个异步 precheck 前用条件 INSERT/UPDATE 原子预留 `runtime_session_moves`（原目录、目标、状态/时间及内部不可复用 `reservationId`），已有 pending 不可覆盖；未确认时同目标调用与 get/reconcile 只 GET 原 id，其他目标拒绝且不再次 POST。complete/reject/abandon/POST 准入都按同一 reservationId 做条件转换；旧响应不能完成、删除或回写较新预留，目录更新与清 pending 在同一同步事务内。completeMove 允许 expectedDirectory 为该预留真实 from（正常源目录）或 target（旧实现已写目标目录、pending 未清的兼容态）；第三个目录、错 target、旧身份均 false，DELETE 绑定预留真实 from/target。只有完整身份与目标 location 都确认后才更新 Session 目录并清 pending；4xx 明确拒绝记录 rejected 并保留旧目录。迁移 0003 为旧 pending 回填身份，不丢弃原目标/UNKNOWN。
- metadata 预检使用同 location 的 `/api/model`、`/api/model/default`、`/api/agent`、`/api/config`、`/api/integration/{alias}`：拒绝其他 enabled 模型、默认模型/owned primary agent/辅助 title/summary/compaction 显式路由错配、有效 config 的 root model/default_agent/provider canonical+env+model/policy 错配，以及 integration env 绑定缺失或 `needs_auth`。冷 location 在期限内轮询命名目标；公开错误不含原始 Native 响应、stderr 或秘密。

- 真实 2.2.7 fake-key metadata check 已通过，并在 close 后核对 pid 已退出；真实 API Key、prompt/事件/执行仍属 W04B。

### W07 A1 模型元数据 inspection

- `RuntimeModelInspectionRequest` 的 `runtimeId`、绝对 `workspaceDirectory`、`scopeId` 显式；`providerId`/`modelId`/`variant` 是真实依赖，`credentialId` 必须与 `providerId` 同时出现。没有 provider 时返回隔离上下文的 provider/model snapshot，不读凭据。
- `RuntimeModule.models.inspect` 返回非秘密 `RuntimeModelInspection`：`status` 只表示 metadata snapshot `observed/unconfirmed/unsupported`，不是执行或认证成功；provider/model 只投影公开标识、名称、activation、variants、enabled、nativeStatus；请求 model 时给 `matched/mismatch/unverified` selection。生成 inspection alias 不投影为可保存 canonical。
- 授权动作 `model.inspect` 先于 secret read/spawn；`RuntimeSecretReadContext.purpose` 新增 `credential-check`，装配映射到 Catalog 同名 purpose。进程使用 isolated inspection config/XDG、现有 lease/close 责任，不新增 migration/检查结果表；`module.close()` 等待已受理检查并关闭 owned child。inspection identity 含 credentialId+version；同一 ref/version 可共享，不同 ref 即使 version 相同也不得共享 child/env。选中模型在既有 metadata timeout/poll 内重读冷空缺项；到期 unverified，canonical 缺失 unverified、冲突 mismatch，不用请求值补 Native 事实。

### W04B 持久执行入口

- `RuntimeExecutionService` 把 `RuntimeExecutionGateway` 接到同一 owned process/client：start 先授权并本地原子 claim operation/execution，再 await prepare、创建/续接 Session、持久 baseline/native intent；随后等待解析到 `server.connected`、投递 `msg_`+ascending 的队列输入，只有 Native Inbox 精确回显原 input/Session 后才持久 accepted。SQLite 事务不跨 await；runtime 不排队。
- `start` 以 operationId + 规范化请求 hash 幂等。同 payload 只返回原 receipt，不重新 prepare、不重发 prompt；不同 payload 为 `operation_conflict`。同 Session 的活动执行唯一索引和安装级容量在 claim 事务内检查，busy 明确表示没有 native 受理。busy 重试只由同一事务在核对当前 operation receipt/request hash、execution binding、capacity/claim 后重开并写入本次 provisional；旧 busy 观察遇到已提交 rejected/winner 只读当前回执，不重开/派发。新 Session 先持久 descending id 再 POST；续接完整核对 owned runtime/scope/directory/owner，空闲时切 agent/model、PATCH metadata、读回后才更新本地绑定。
- 续接 owned Session 的 **pre-prompt 首读**若在受管原上下文和目录下返回原 `session.get` 404 结构（`_tag: SessionNotFoundError`、精确 `sessionID`、字符串 `message`），实际应答进程 `/api/info` 版本为 2.2.7，旧/新 preparation 的持久 Native data store 与 auth source 相同，captured Session 的 preparation/snapshot/auth binding 未变，且 native input 为空、尚未 prompt/inbox/rebind、close/stop 未发生，则新 execution 在条件事务中记 `failed`/`session_resume_not_found`，只释放它自己的 claim，并原子写 operation receipt；旧 Session 行/引用、旧 execution/事件保留。调用方在 helper 最后一次 await 后再同步复核 closing/中断/original process，事务内继续核对持久归属。busy 重试只能替换本次自己的 `unknown/operation_retry_pending` provisional receipt；任何已提交 winner 只读返回。通用 404、错 ID、非 JSON/不可信响应、其他状态/超时/进程消失、rebind 后 404、storage-root/auth-source 变化、binding 变化仍保持 unknown/原 claim；同 operation 重放只读 receipt，不再次访问 Native。无 Runtime reset/new-context API。
- 事件由 SSE 持久化：HTTP headers 不等于 ready，必须解析到 `server.connected`；native event id 与 durable aggregate/seq 去重，started durable 成为当前轮边界，terminal 必须同 aggregate 且 seq 严格更大，旧/同毫秒/其他 Session/缺身份事件不结束新轮；baseline durable aggregate/seq 在派发前建立。`session.text`、tool、execution、permission、idle 映射到公开 kind；tool/approval/error 经深度/节点/8KiB 有界投影与敏感键值脱敏，真实 tool id/status/安全文本保留，raw native 响应和秘密不进入事件。terminal 由条件更新首个写入者获胜；`unknown` 不是成功。
- reconcile 按原 input 精确 GET，再 cursor 分页收集本轮 assistant/helper；逐条核验 owned alias/model/variant。每条都验证，任一条偏差为 `route_mismatch`；`time.completed`+`finish=tool-calls` 或 Native busy 不结束，只有真实 terminal 或已验证 idle outcome 才终态。输入缺失且空闲才判 `native_input_not_observed`，从不重发 prompt。
- interrupt 先持久 intent；prompt/Inbox 在途时保持 requested，Inbox 返回后才调用 native interrupt，避免 stop/accept 竞态。`replyApproval` 用 operationId 幂等，先确认 request 属于本 Session，再持久回复身份并调用 native；unknown 重试只读原 pending 列表，不换账号或新建 session。
- `requestedModel` 来自请求快照；`reportedModel` 只在真实消息的 alias/model/variant 与 owned preparation 匹配后回填 canonical 值，否则保持缺失。首条匹配后仍继续核验后续 assistant/helper；偏差直接 `route_mismatch`，不复制请求值。
- `moveSession` 是 gateway 的 owned/idle 入口，仍复用 0003 reservation 的条件转换；活动执行占用 Session 时拒绝。
- `getPermissions/updatePermissions` 只操作 owned Session；有序规则/null 与 [] 区分，revision 是内容指纹。新 null 在 Native 前拒绝（permission_clear_unsupported），[] 清除并读回。update 先校验/授权/持久 intent/取得共享 claim，再核对 idle/Inbox/approval/expectedRevision，dispatch fencing 后只 PATCH permissions 并读回；2xx 不等于 applied，unknown 保留 claim 且不重复 PATCH，终态 receipt 不可回退。
- `reconcileExisting` 只复用现有 `openExistingExecutionPort` 的公开严格内核路径（当前 OpenCode），不退回 `openExecutionPort`、新 facade、新进程、`recoverExecution` 或任何 wake/prompt；显式原 `reconcile` 不变。终态及非 running/waiting 状态只读返回；待核对 running/waiting 无已证明端口/身份或读取失败时保持原 execution/native/claim 身份并记录 unknown；关闭或执行身份换代后的迟到结果不写。只共享既有 reconcile 的原 Session/消息读取和终态判定，不新增状态机。
- `recoverExecution` 是独立显式控制：严格核对原 input/最新 user/空 Inbox/approval/owned route，取得原 execution 占用后订阅 parsed connected、固定 durable baseline；原 actor 可用则 interrupt，否则最多一次同原 ID/文本/queue/resume=true Native wake，真实 started 后立即 user interrupt，等真实 terminal+idle。同 op 只查询、丢 ACK 不再 wake，unknown 保留原 claim。恢复从订阅/控制前使用同一 `recoveryTimeoutMs` controller 截止；deadline/close abort SSE 与 prompt signal，挂起 ACK 不伪造、不重发。pump 创建即接管 EOF/error，主流程只解引用捕获的 terminal candidate/epoch，每次 await 后核对 candidate，停止并 await 订阅后再分类；正常/超时/关闭/流结束/异常统一清理 timer、listener、pump，unknown 保留 claim。`RuntimeModule.close()` 先终止内存 stream、把活动 execution 记为 `unknown/runtime_closed`，再释放进程；不伪造 terminal。
- 迁移 0004 增加 executions、execution events、approvals、活动 Session 唯一索引和安装活动索引；0005 增加 claim_active、当前轮 durable baseline aggregate 与 execution/move 共用的 Session claim；0006 增加 owned Session 权限操作 intent/receipt，并将 permission update 纳入同一 Session claim；0007 增加 permission dispatch phase/sender/target 与显式 execution recovery，并恢复单一 unresolved unknown/runtime_closed 的保守占用；0008 增加本轮 started durable aggregate/seq，terminal 必须晚于本轮 started。server 只做薄 HTTP 映射（`/api/runtimes/:runtimeId/executions`、`/api/operations/:id`、`/api/executions/:id[/events|/interrupt|/reconcile|/approvals/:requestId/reply]`、Session move）。
- S2-B2-R 的旧 Session 切换 fence 只在 Runtime 内部验证：`RuntimeNativeService.beginSessionSwitch/releaseSessionSwitch` 用同一 `runtime_session_claims` 命名空间新增 `switch` kind，每次占用生成独立 fence ID，短事务核对 owned runtime/scope/ready、精确 OpenCode 2.2.7 登记、无 active/unresolved execution、无其他 claim、无 pending move 后先占用；随后只读现有 live owned 精确 2.2.7 进程：`session.active`、`experimental/job?sessionID&descendants=true`（shell/subagent/image，含未消费结果）、Inbox、pending permission、pending form、最新 compaction/shell 消息、assistant retry，最后读 `session.get` 的 `busy/idle/outcome` 和 staged revert；两轮读取要求 busy/idle/outcome 不变，再复核安装/版本、claim、进程代际/关闭、Session 行与目录。忙、无活进程、超时、协议/版本/form/revert 缺事实一律拒绝；失败只释放精确 fence ID，迟到完成不能释放同一 operationId 的新一代。已用 Session 的 stop 在 rebind 预读/已派发写及回写收尾前保留执行 claim，阻止 stop 后迟到 rebind；新 Session 的 pre-dispatch stop 仍直接 stopped。硬退出保留 DB claim，重开不把旧 idle/PID 当空闲。该能力未加入 `workbench.v1`/HTTP/Chat，宿主接线需要独立授权，Chat 仍保持 S2-B1 拒绝。
- W04B 已接受持久执行及 owned Session 控制范围。真实 Go/DeepSeek/max 的续聊、配置更新、工具、停止/审批和双 snapshot 有分段旅程证据；最终恢复修复增量使用 provider-free fake，未重跑真实在途旅程。UI/人工体验、跨进程及主机/daemon 重启恢复等边界仍未验，不能由工程或分段事实推断全部通过。


### W02-F1 安全探针边界

- `probe-policy.ts` 提供方法/路径 allowlist：仅 GET 元数据与 POST create/move/model/agent/interrupt；prompt、command、synthetic、shell、审批、inbox/resume、fork、compact、revert、event 等在 fetch 前拒绝。探针没有任意 URL/原生操作入口。
- 新 Session 必须在 create 时携带显式 `opencode-go/deepseek-v4.1-flash#max`，且 POST 后必须 GET 复核 id/title/location/owner metadata/model；失败保留已获得的 native id 和 unverified 记录，不进入可操作集合。每次 owned read 都复核 id、精确 title、allowed location、metadata 和 Go/max。
- move/model/agent/idle interrupt 四种 mutation 共用同一 guard：owned、idle、messages 为空，缺一即拒绝；不通过放宽 empty 定义复用旧历史。
- 模型 readiness 必须有 `status=active`、`enabled=true`、max variant 且 `reasoningEffort=max`；缺字段/格式错误为 unconfirmed，不用默认模型替代。`/api/model` 按目标 `location[directory]` 查询；create 用目标目录，switch 用当前读回目录。
- 所有受 policy 保护的 fetch 使用 `redirect: error`；重定向不能绕过 allowlist。
- `readScopeInventory` 等待指定的 agent/Skill/MCP 标识，而非任意非空全局列表；超时返回 missing/unconfirmed，不把启动未就绪分类成隔离失败或成功。
- F1 仅做元数据检查；真实 Skill/MCP、活动中断、审批和跨 Git 根迁移留 W04/W08/W11。


### W12 native turn snapshot

`RuntimeExecutionGateway.executionTurnSnapshot?` is the only new read-only capability. It is optional so existing injected gateways remain valid. It authorizes `execution.turn-snapshot` and uses only persisted execution/runtime/scope/preparation/nativeSession/nativeInput facts; Chat is not imported. It returns `pending` for running/waiting, `unavailable` for non-terminal/unknown, missing identity/preparation/session, changed directory, pending move/claim, no original managed process, failed identity/idle checks, or closed runtime; `unsupported` for a non-2.x, version-drifted, or missing internal adapter. It never reconciles, prompts, spawns, or falls back to another preparation.

The internal optional port `info`/`turnSnapshot` is implemented only by the existing owned OpenCode context. A successful read checks the actual `/api/info` version/PID, owned Session identity/location, exact original user message/id, and `idle >= input.createdAt`; it then sends one `GET /api/session/{id}/diff?from=<nativeInputId>` with no `to`/location and never `/api/vcs/diff`. The response is bounded to 512 KiB before JSON parse, strictly projected to `FileDiff.Info`, capped at 64 files/32 KiB per patch/256 KiB total, redacted before truncation, and returned only as the public `ExecutionTurnSnapshot`; file count/patch truncation is explicit (`more`/`truncated`/`patchStatus`). Empty patch, sensitive paths, binary/untracked or invalid data are omitted/unknown, never fabricated. A late close, directory/move/claim change, process generation change, or info identity change discards the result.

### W14-T1 自有交互终端（隔离 Herdr Core + 交互式 Codex）

- `RuntimeModule.interactiveTerminals` 是独立的 owned 交互终端服务，不侵入协议执行链或 Chat 队列。仅当已注册 `codex` 安装且隔离 `herdr-core`（须为可执行普通文件）后端可用时声明 `capabilities.interactiveTerminal = { status: 'supported', reasonCode: 'codex_interactive_herdr_core' }`；`opencode`/`claude`/`pi` 固定报告 `unsupported`（`protocol_adapter_no_pty`），即使本机缺少 `hc` 创建仍明确返回 `409 protocol_adapter_no_pty`（未注册 `runtimeId` 返回 `404 runtime_not_registered`），绝不伪造 PTY。
- `IsolatedHerdrCoreTransport` 显式剥离父进程继承的 `HC_TERMINAL_SOCKET`/`HC_TERMINAL_ID`/`HERDR_ENV`/`HC_SOCKET`/`HC_SESSION`，将 Unix socket 放入受控短路径目录（`/tmp/wb-hc-<shortId>/core.sock`，权限 `0700`，避开 macOS `sun_path` 104 字节上限），将 `XDG_{CONFIG,DATA,STATE,CACHE}_HOME` 隔离到 `<dataRoot>/herdr-core/<shortId>/`，并在 `herdr-core/config.toml` 写入 `notes = false`。通过 `hc server start --json` + `hello`/`server.status` 校验隔离 Core 的 `(coreId, pid)` 并追踪 `holders` PID；启动交互式 Codex 固定使用结构化 `argv: [codexPath, '--no-daemon']`、`keep: false`、`no_parent: true`、`no_notify: true` 与 `workbench.*` 标签。三条流式握手（`attachObserve`/`subscribeEvents`/`resize`）均带 `settled` 守卫与握手超时并在 pre-ready EOF/超时时立即拒绝；行分隔 JSON 流先缓存原始 `Buffer` 字节按 `0x0a` 切分后再 UTF-8 解码，跨 chunk 多字节字符零乱码。
- 全入口身份核验与被动观察硬约束：所有原生读屏、附着、订阅、`kill`/`rm` 前先核对当前已运行 Core 的 `coreId` 与 `terminal.get(address)` 完整四元组 `(coreId, address, pid, createdMs)`（历史行绝不盲目拉起新 Core，失配仅将旧 `live` 行收敛为 `finished` 并零次触碰被复用地址）。`readScreen` 固定传 `lines: 0`（绝不传 `lines > 0` 触发全屏 TUI 滚屏按键）；`subscribe` 固定传 `terminal.attach({ observe: true, resize_notifications: true })` + `events.subscribe`，保证同世代首帧 `snapshot` 与后续事件严格单调递增，并在上游活流异常断开时立即清 `state.upstream` 并关闭订阅者连接。
- 迁移 `0012-runtime-interactive-terminals`（`RUNTIME_SCHEMA_VERSION = 12`，位于 `src/storage/interactive-terminal-store.ts`）持久化自有交互终端身份 `(terminalId, generation, coreId, address, pid, createdMs)`、签发过的 `lease_id` 历史与全局 `operationId` 预留/收据表（含 `status: 'pending' | 'completed' | 'ambiguous'` 与可空 `receipt_json`）。终端创建与初始观察默认 `control = null`；单写者接管（`acquireControl`）互斥不静默抢占，持锁视图最后一个同 `viewerId` SSE 连接断开超过宽限（默认 `5_000 ms`）时自动释放 `control` 而保持后台 Codex 进程 `live`，且仅当该 `viewerId` 确实恢复活跃 SSE 时才取消宽限计时器。`create`/`recreate` 与 `#fencedWrite`（按序 ① `generation`+`live` → ② 活跃 lease → ③ 全局 `operationId` 原子预留/重放/冲突/`operation_in_progress`/`terminal_operation_ambiguous` → ④ 实时全身份核对）在任何原生副作用前原子占位；`recreate` 基于稳定请求入参而非可变当前尺寸算摘要，并诚实确认旧受管进程退出后再启动新一代（销毁失败或退出未证实绝不静默跳过，直接报 `503 herdr_core_unavailable`）。`RuntimeModule.close()` 排空在途操作、诚实回收所有自有 live 终端并调用隔离 Core `server.stop`，经既有 `observeProcess`/`classifyOwnedObservation` 验证隔离 Core/holder/Codex 子进程彻底退出（绝不对 `unknown` 身份发信号；若退出未证实则保留跟踪与 `socketDir` 并抛出 `herdr_core_unavailable`），全数证实退出后再删除短路径 socket 目录，绝不触碰宿主默认 `HC_TERMINAL_SOCKET`。
