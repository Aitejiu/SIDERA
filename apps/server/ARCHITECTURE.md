# 产品入口 apps/server

更新：2026-12-04（RUX-3：启动自动同步完成后对已登记支持原生历史用量的 5 品牌顺序后台预热 90 天用量缓存并纳入 `app.close()` 排空；保留 RUX-1 品牌默认偏好与品牌级用量路由）。公共包 `@sidera/server`。

## 所有权

启动装配、本机数据目录、SQLite 连接与迁移账本、单服务写入锁、HTTP/SSE 入口和构建后 Web 的同源静态服务。路由只映射模块公开入口，不在 handler 中实现第二套业务流程。

## 装配

`createSideraModules()` 创建 runtime/catalog/chat 三个公开模块（支持可选透传 `runtimeDiscovery`、`runtimeNativeHistoricalUsage`、`runtimeEnvironmentOverrides` 与 `runtimeOarAdapter`，便于测试与嵌入式宿主注入受控环境或 OAR 适配桩；`runtimeNativeHistoricalUsage` 在 `createSideraModules` 与 `createSideraApp` 中默认 `{ enabled: false }` 以保持纯 `dataDir` 隔离，而在生产/开发 CLI 入口 `launchSidera` 中默认启用只读本机历史聚合 `{ enabled: true, homeDir: os.homedir(), env: process.env }`）。Catalog 生产默认注入 `LocalOwnerResourceAuthorizer`，并把 `dataDir/catalog-resources` 作为 catalog-owned resourceRoot；未注入 root 的 headless 宿主仍可读元数据，正文操作明确 `resource_store_unavailable`。Catalog 生产默认按宿主平台选择本地凭据来源与适配器：Linux 使用显式 `linux_secret_service`/Secret Service，macOS 使用 `macos_keychain`；显式注入 `catalogSecretStore` 时保持旧 `macos_keychain` 默认，可用 `catalogLocalCredentialSource` 明确覆盖。基础 catalog 工厂本身不探测 OS 或打开后端。`createSideraApp({ dataDir, webDistDir, autoSyncRuntimesOnStart? })`（`autoSyncRuntimesOnStart` 默认 `false`，在 `launchSidera` 绑定监听成功后默认 `true` 后台非阻塞触发 `syncDiscovered()`，并在同步完成后且服务未关闭时按低优先级顺序为已登记的支持原生历史用量品牌（`opencode`、`codex`、`claude`、`pi`、`antigravity`）预热一次 90 天缓存，全程受同一 `closing` 门禁与启动后台任务引用管控并在 `onClose` 与 `modules.runtime.close()` 安全排空，绝不在关库后写入）：

1. 在独立 `sidera.service-lock.sqlite3` 上持有 SQLite EXCLUSIVE 事务作为单服务写入锁；忙即拒绝，进程退出由 SQLite/OS 释放，不做 PID 租约或陈旧文件抢占。
2. 打开 `sidera.sqlite3`，先读取 `PRAGMA user_version` 做版本预检；较新版本直接拒绝，不改 journal 模式、schema、版本或数据。
3. 兼容库启用 WAL、外键和 `busy_timeout`。
4. 按模块注册顺序在事务中应用各自迁移，失败回滚并保留原库。
5. 注册 `GET /api/health` 和静态 Web；默认只监听 `127.0.0.1`。

关闭时缓存同一个清理 Promise：先关闭 Chat 的本模块接入/观察并释放其自有 HTTP 等待（不阻塞在可能依赖 Runtime 收尾的调用上），再停止 Fastify 接入并等待现有 handler，随后调用本次 `RuntimeModule.close()` 释放 owned native 进程，最后关闭 DB、释放锁。任一步失败仍继续后续清理并保留首个错误；并发和重复调用等待同一结果。启动 bind 或装配失败同样按该顺序关闭本次资源；`createSideraApp` 对显式注入的 modules 承担同一生命周期责任。

数据目录默认 macOS `~/Library/Application Support/SIDERA`，可用 `SIDERA_DATA_DIR` 显式覆盖；不读取或改写 OpenCode 全局配置。端口默认 `4519`（`SIDERA_PORT`），Web 构建目录可用 `SIDERA_WEB_DIST` 覆盖。项目文本引用只由启动方通过绝对、存在的 `SIDERA_PROJECT_ROOT` 授予一个额外根；HTTP 请求不能扩大该范围，未设置时只有服务自建的聊天工作区可读。启动装配在创建 Chat 服务前创建 `dataDir/chat-workspace`；授权根在服务构造时固定，运行中链接替换只会导致拒绝，不会扩权。W06/W07/W08 B1/W14-T2 的最小静态SPA fallback：构建目录存在时，GET `/chats`、`/roles`、`/runtimes`、`/runtime-configs`、`/skills`、`/terminals`（含 `/terminals/` 与单 ID 详情可选单尾斜杠）和GET `/connections`返回现有`index.html`；`/api` 未命中仍 JSON 404，缺失静态资源仍 404，非 GET 不 fallback，其他路由不猜业务对象。Skills 页面只消费现有资源/包 HTTP，不新增服务端业务路由。

## 公开入口

- `createSideraApp`、`SideraApp`、`createSideraModules`。
- `resolveDataDir`、`resolveServerConfig`。
- `openDatabase`、`DatabaseVersionError`、`DatabaseMigrationError`、`acquireServiceLock`、`ServiceLockError`。

## 配置/角色/凭据 HTTP

Host 通过 `SIDERA_SHOW_PROJECT_ROOTS_IN_COMPOSER=1` 显式允许 composer 显示已配置项目根的绝对路径（默认关闭；只返回根，不枚举子目录/文件、不扩大移动或读授权）。`GET /api/chats/:chatId/directory-suggestions` 是其唯一只读暴露，响应 `cache-control: no-store`。
聊天输入可带有序 `projectRefs: [{relativePath,lineStart?,lineEnd?}]` 与 `attachmentIds`（1 起始、包含两端；附件按选择顺序），服务在受理时读取并通过 `GET /api/chats/:chatId/project-context` 暴露该聊天是否有读授权。`kind: 'directory_command'` 复用同一个 `POST /api/chats/:chatId/inputs` 有序入口；HTTP 层不解析路径、不移动目录，只映射 Chat 公开 service。`POST /api/chats/:chatId/local-commands` 是 `/help`/`/status` 的薄 Chat 本地控制路由，接受且仅接受 `{commandId,text}`，不解析/派发 Runtime；查询、记录和幂等属于 Chat service，错误沿用同一 400/404/409/503 映射。`POST /api/chats/:chatId/context-restart` 是显式上下文分界的薄映射，只接受 `{operationId,expectedRevision,expectedNativeSessionRef,expectedDirectory,unavailableInputId}`；准入、Runtime/Catalog 只读核对、原子分界、幂等和错误都留在 Chat service，HTTP 不写 ref、不派发、不访问 Native。附件走精确的 `POST /api/chats/:chatId/attachments` octet-stream 路由，使用独立 100 MiB parser 和流计数；Chat 的 PNG 受理前能力检查动态读取所选安装的 `capabilities.execution.status` 与 `capabilities.execution.constraints.images`（未声明 `images: true` 的运行时直接拒绝；`pi` 保持逐模型 `model.input` 检查，其余 `images: true` 运行时优先匹配 `nativeStatus.inspect` 返回的 `model.input` 并在模型目录未提供细粒度 `input` 时按运行时能力放行）；其他写路由仍只接受 JSON。POST/PATCH 的 `text` 必须是 JSON 字符串；显式 `''` 只与非空引用一起合法，缺失/null/number/object 在服务前拒绝。引用只在授权根与聊天目录的交集内解析，使用同 fd 的常规文件检查、O_NONBLOCK/O_NOFOLLOW_ANY 与字节预算；不接受绝对路径、目录、设备、管道、二进制或越界行号。

同源 `/api` 路由只映射 catalog 公开入口：

- `/api/runtime-configs`、`/api/roles`、`/api/resources` 的列表、创建、读取、修改（`expectedRevision`）和归档。
- `/api/roles/:id/resolve` 返回有效设置、来源、scopeId、配置修订与 missing。
- `/api/credentials` 元数据列表/创建（含 immutable `usage: model-provider|mcp` 与可选 `providerId`）；`PUT /api/credentials/:id/secret` 轮换；`POST /api/credentials/:id/revoke`。Runtime secret-read 目的 `mcp` 先核对捕获 roleRevision、精确 resourceRef 和定义中的 credentialId，再读 vault。来源与宿主支持的本地来源不符时在元数据/后端操作前拒绝；响应和日志不含秘密原文。Linux 固定 Secret Service，不回退 keyutils/auto；真实宿主安装/解锁/持久读写在阶段 B 验证。
- `/api/runtime-discovery` 与 `/api/runtimes` 均投影本机 14 类 OAR CLI 的静态非秘密 `brand` 与 `suggestedMinVersion`（发现态保持零执行、`version: null`）；`GET /api/runtimes` 保持 `.data` 数组并额外返回 `preferences` 品牌默认版本映射；`POST /api/runtimes/sync` 映射 `installations.syncDiscovered()`（拒绝未知字段返回 400，返回 `{ installations, preferences, discoveryStatus, warnings, syncedAt }`）；`PUT /api/runtimes/preferences/:kind` 严格接受 `{ runtimeId }` 并持久化品牌默认安装；登记只探测安装与版本，不拉起会话；`/api/runtimes/:runtimeId/auth-status` 透传非秘密状态、Pi 权威模型 `input` 模态、`accountUsage` 配额窗口及可选 `loginAction`（外部凭据型运行时如 `dsh` 无原生登录动作）。
- `GET /api/runtimes/:runtimeId/usage?days=7|30|90` 与品牌级聚合路由 `GET /api/runtimes/kinds/:kind/usage?days=7|30|90` 均为只读用量汇总薄映射：严守“一个事实一个所有者”，`apps/server` 不查询 `runtime_*` SQLite 表，分别调用必选公开方法 `RuntimeExecutionGateway.summarizeUsage({ runtimeId, days })` 与 `summarizeKindUsage({ kind, days })`（默认 `days = 30`，非法 kind/天数或未知查询参数返回 HTTP 400，未注册安装返回 HTTP 404），并在 `CatalogModule` 可用时仅经公开 `catalog.service.listRoles({ includeArchived: true })` 与 `catalog.service.listRuntimeConfigs({ includeArchived: true })` 投影 `linkedRoles`（品牌级聚合同时附带绑定安装的 `runtimeId` 与 `runtimeVersion`）。
- Native preparation/Session 的 headless 入口在 runtime 包；执行、operation、events、停止/审批/核对/恢复、用量汇总及权限路由薄映射已实现，合同见 [Runtime API](../../docs/api/runtime.md)。
- `POST /api/runtimes/:runtimeId/model-inspection` 是 W07 A1 的显式 metadata 检查薄映射；body 只含 workspaceDirectory、scopeId、可选 provider/model/variant/credentialId，调用 Runtime `models.inspect`，不创建 Session/prompt，响应无 secret/原生原始字段。
- `GET /api/preparations/:preparationId/resources` 是 W08 A2 的只读薄映射；调用 Runtime `nativeSessions.getPreparationResources`，只读已存在 preparation 的非秘密 snapshot 与仍 managed 的 owned Native metadata，不 reader/vault/spawn/reconnect。
- 所有写请求要求真实的 loopback socket peer、精确 loopback Host；若带 Origin 必须是本机 loopback，且使用 `application/json`；跨站/非 JSON 写入在解析前拒绝。`X-Forwarded-For` 不参与判断；读取请求不受写入限制。
- `GET /api/chats/:chatId/executions/:executionId/turn-snapshot` is a sensitive read-only Chat-scoped route. It reuses the loopback peer/Host/Origin boundary, sends `cache-control: no-store`/`pragma: no-cache`, rejects query overrides and invalid UUIDs with 400, rejects non-ownership with 404 and duplicate ownership with 409 before any Runtime call, and disables implicit HEAD. It only maps `ChatService.turnSnapshot`; there is no generic execution diff route and no cwd/Native ID/to/version override.
- `GET /api/chats/:chatId/workspace` 与 `GET /api/chats/:chatId/workspace/tree?path=...` 为只读工作区与 Git/Worktree 检视路由（`apps/server/src/workspace-inspector.ts`、`apps/server/src/routes/chat-workspace.ts`）：复用 loopback socket peer / Host / Origin 边界、`cache-control: no-store`/`pragma: no-cache`、`exposeHeadRoute: false` 与严格 UUID / 查询参数校验（`/workspace` 拒绝一切查询参数；`/workspace/tree` 仅允许相对 POSIX 字符串 `path`）。**内容边界**：HTTP 响应绝不返回任何文件正文；`/workspace/tree` 与 `/workspace` 仅在 `projectContextAuthorized === true` 时在 worker 已绑定 `.` 内按逐段无符号链接 `O_DIRECTORY | O_NOFOLLOW` 固定父目录 `.` 后再仅对单段文件名以 `O_RDONLY | O_NONBLOCK | O_NOFOLLOW_ANY/O_NOFOLLOW` 进程内只读核验常规文件、`<= 256 KiB`（对齐 `@sidera/chat` `projectRefs` 单文件整选上限）、不含 `0x00` NUL 与严格 UTF-8 有效性以统一计算 `entries[].referenceable`（最多 500 项）与未删除 `changedFiles[].referenceable`（最多 200 项；默认本地未授权或符号链接/目录/删除/二进制/超限文件一律 `false`），`/workspace` 在已授权工作区内允许受控只读 `git status` 做进程内工作树与索引哈希比对（外部过滤器、FSMonitor、子模块与网络协议全禁）。目录经 `chat.service.read(chatId)` 权威读取，绝不接受路径覆盖；显式 `SIDERA_PROJECT_ROOT` 与服务器自有 `defaultWorkspaceDirectory` 在路由构造时固定 `(canonicalPath, dev, ino)` 并在每次检查与返回前复验（该构造期设备/节点身份锁定有意比 `@sidera/chat` W10 仅校验实时规范路径更严格）。所有目录校验、树步进、`readdirSync('.')`、`lstatSync(name)` 与 `git` 探测均在父进程创建 `0o700` 专属 `workerScratchDir` 并以 POSIX 独立进程组（`detached` + 超时 `kill(-child.pid, SIGKILL)` 等待 `'close'` 后 `finally` 清除目录，零孤儿残留）托管的短命受控 Node 子进程内执行：命中授权祖先 `(canonicalPath, dev, ino)` 时先以 `O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY/O_NOFOLLOW` + `process.chdir` 锁定授权祖先，再逐段无符号链接步进绑定目标工作区 cwd `.`（`AT_FDCWD`）；`SIDERA_PROJECT_ROOT` 下祖先步进失败或未授权时零 `git`/目录枚举并分别返回 `status: 'unauthorized'` / `403 project_not_authorized`，`GIT_WORK_TREE` 若越出唯一授权祖先或在 `git status` 前后工作树根 `(dev, ino)` / 授权祖先身份发生变更均安全降级为 `statusAvailable: false`；树步进将 `ELOOP` 及 Linux 上符号链接末尾段的 `ENOTDIR` 统一映射为 `400 workspace_symlink_refused`；未关联项目目录的聊天返回 `status: 'no_directory'`（不泄露 `<dataDir>/chat-workspace`）；文件系统根 `/`、缺失或非目录路径返回 `unavailable` / `409` 而不抛 500。目录树大小写无关及按单参数独立 `rev-parse`（POSIX 仅剥离单个末尾 `\n` 以无损保留含 `\n` 或末尾 `\r` 的自定义 `gitdir`/工作树名）拒绝并隐藏 `.git` 及任何 Git 内部目录，且在非 not-a-repo 探测或 `realpath` 异常时返回 `503 workspace_git_check_failed` fail-closed；标注大体量产物目录（`node_modules` 等），按文件夹优先与确定性大小写不敏感顺序最多返回 500 条元数据（`totalEntries` 与 `truncated` 取自过滤后的同一次枚举快照），对含 `\` 或路径超长的条目保留展示名但置 `expandable: false` 与 `referenceable: false`；Git 探测采用无 Shell 子进程、2.5s 超时、2 MiB 缓冲、剥离 `GIT_*`/`ASKPASS`/宿主 locale 并强制 `LC_ALL=C`/`LANG=C` 且设置 `GIT_NO_LAZY_FETCH=1`/`GIT_CONFIG_NOSYSTEM=1`/`GIT_CONFIG_GLOBAL=/dev/null`/`GIT_ATTR_NOSYSTEM=1` 的环境，全局前置 `--no-optional-locks -c protocol.allow=never -c core.sshCommand=false -c diff.external=`（移除 `--no-lazy-fetch` 与旧版会误作 hook 执行的全局 `core.fsmonitor=false`），执行 `git status` 前先核验 `git --version >= 2.36.0`（低于或不可解析即安全降级 `statusAvailable: false`），确认后再构建 `finally` 自清理的 `0o700` 受控只读 `safeGitDir`（仅含安全格式标量，拒绝未知 `extensions.*` 与任意 `remote`/`promisor`/`filter`/`fsmonitor`/`hooks`）、传 `-c core.fsmonitor=false` 与 `--ignore-submodules=all` 及校验后的 `GIT_INDEX_FILE`/`GIT_OBJECT_DIRECTORY`；输出严格保留原始 POSIX 路径字符、过滤越界重命名 `originalPath`，并在已确认仓库 `status` 超时/超限/失败时以完整 `symbolic-ref --quiet HEAD` 剥离 `refs/heads/` 配合严格 `rev-parse --verify` 区分分支与 `detached`，保留 `isGitRepo: true` 并置 `statusAvailable: false` 与 `statusReasonCode`。

- `SIDERA_HOST` 只接受 `localhost`、严格 127/8 IPv4 或 `::1`，拒绝 wildcard、DNS 和非 loopback 地址。Vite 开发代理仍按同一端口/主机约定工作。
- 请求体未知字段、非法 UUID/revision/reference 交由 catalog 校验，返回可操作的 400/404/409/503；archive 只接受 `expectedRevision`，其他字段 400 且不改变状态；不返回堆栈或秘密。

## 健康接口的真实语义

`GET /api/health` 只报告本服务与数据库存活、合同版本、schema 版本和各模块装配状态。未实现的模块标 `not_implemented`，不返回虚构角色/聊天/Runtime。数据库探测失败时 HTTP 503。

## 依赖

允许依赖 catalog/chat/runtime 的公开入口、Fastify、better-sqlite3 和 Node 标准库。Web 只消费 HTTP，server 不把存储或原生实现暴露给 Web 构建。

## Managed memory connections (W09 A1)

The product server owns mutable memory data under `dataDir/memory-connections/<resourceId>/memory.jsonl` (new directory `0700`, empty file `0600`), separate from `catalog-resources`, `runtime`, and the project workspace. `MemoryConnectionService` wraps `CatalogModule.managedMemory` and exposes `GET/POST /api/memory-connections`, `GET /api/memory-connections/:resourceId`, and `POST /api/memory-connections/:resourceId/archive`. POST accepts only `name`, optional `description`, and optional ownership; it never accepts a path or command. The service uses the fixed `@modelcontextprotocol/server-memory@2.1.1` entry as an absolute `[node, entry]` array with the only environment field `MEMORY_FILE_PATH` pointing at that connection's file. Connection creation/verification and service startup do not start the engine process; the loopback item read/write routes import the already verified fixed engine's `KnowledgeGraphManager` on demand to reuse its graph schema and lock protocol.

The production `RuntimeResourceReader` checks managed presets after the exact Catalog execute authorization and before Runtime reads MCP secrets or starts/reuses a Native process. It verifies the installed engine, the exact expected definition, and the owned connection directory (writable/traversable) plus regular data file read/write access; missing or unsafe state rejects the reader without creating a directory, empty graph, or alternate path. Archive does not inspect or delete data. The response summary exposes no command/environment/header/secret/absolute path. Ordinary MCP delivery remains unchanged; non-product headless hosts that replace the reader do not automatically gain this guard.

## Owned interactive terminal HTTP/SSE (W14-T1)

`apps/server/src/routes/interactive-terminals.ts` exposes thin loopback-only routes mapped directly to `RuntimeModule.interactiveTerminals`: `POST /api/interactive-terminals`, `GET /api/interactive-terminals`, `GET /api/interactive-terminals/:terminalId`, `GET /api/interactive-terminals/:terminalId/screen`, `GET /api/interactive-terminals/:terminalId/events?viewerId=...` (SSE), `POST .../control/{acquire,release}`, `POST .../{input,keys,interrupt,resize,recreate,close}`. All writes go through the shared local write guard (`application/json` + loopback peer/Host/Origin), and all sensitive reads/SSE enforce `localRequestBoundaryError` plus `cache-control: no-store`. Error mapping projects `operation_in_progress` and `terminal_operation_ambiguous` to HTTP `409`. `createSideraApp.close()` flips the route `closing` gate (rejecting new or mid-preflight `/events` requests with `503 interactive_terminal_unavailable` before `reply.hijack()`) and closes open interactive-terminal SSE observers alongside `chat.close()` before draining Fastify ingress, then `runtime.close()` drains in-flight operations and terminates all owned interactive Codex processes and the isolated Herdr Core instance cleanly. `SIDERA_HERDR_CORE_PATH` optionally overrides the absolute `hc` binary path.

## AGT-M2 host skills, MCP probe and runtime brands

`CreateSideraAppOptions.hostSkillDirectories` supplies read-only host skill roots (defaults: `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills`). `apps/server/src/routes/skills-import.ts` exposes `GET /api/skills/host-discovered` and `POST /api/skills/import-host`.

Discovery is read-only: top-level directory symlinks are resolved with `realpath` and deduplicated into merged source labels, while every internal entry is `lstat`-checked and any internal symlink or out-of-root path marks that skill non-importable with `symlink_inside_skill_not_allowed`. Host files are never written. The DTO exposes only a server-issued `key`, display name, kebab slug, description, source labels, counts/hash, importability and comparison status; no absolute host path. Import accepts only `keys` from a fresh discovery pass and never a client path. New/up-to-date/update outcomes are idempotent through ordinary Catalog revisions, and an optional `roleId` atomically merges the imported resource refs into that role.

`apps/server/src/routes/mcp-probe.ts` exposes `POST /api/mcp/parse-json`, `POST /api/mcp/format-json` and `POST /api/mcp/probe`. Probe accepts exactly one saved `resourceId` (+ optional revision) or unsaved `definition`; saved resources may be disabled or unbound but their secret reads still require the package's own declared credential ids (`purpose: 'mcp-probe'`), while draft credentials require active `usage: 'mcp'`. Request close aborts the live probe and secrets are never echoed. `GET /api/runtime-brands` returns the offline brand dictionary.

## Workspace browsing, local apps, open-local, file-preview & compact routes (DSX-1)

- `apps/server/src/routes/runtimes.ts`: maps `permission_mode_unsupported`, `builder_readonly_compaction_disallowed`, and `compaction_*` / `session_runtime_mismatch` to HTTP `409`.
- `apps/server/src/routes/chats.ts`: extends `POST /api/chats` & `PUT /api/chats/:chatId/settings` for `permissionMode` and exposes `POST /api/chats/:chatId/compact` (returning HTTP `409` with `data` when compaction outcome is `'unconfirmed'`).
- `apps/server/src/local-apps.ts`, `apps/server/src/workspace-inspector.ts`, and `apps/server/src/routes/chat-workspace.ts`: expose loopback-protected `GET /api/workspace-directories` (`mode: 'browse'` inside `PINNED_INSPECTOR_WORKER_JS` with explicit project-root pinning and per-segment `stepIntoDirectorySegmentNoFollow` / `directoryOpenFlags()`, `{authorized:false}` when unconfigured), `GET /api/local-apps` (passive filesystem probe, zero spawns), `POST /api/chats/:chatId/workspace/open-local` (loopback `request.ip` + worker `mode: 'resolve-target'` per-segment `O_NOFOLLOW` pinning + synchronous `verifyResolvedChatTargetIdentity` re-verifying every ancestor and leaf `dev:ino` and `realpath` immediately prior to `shell: false` argv launch — explicit platform boundary: external desktop editors and LaunchServices only accept pathname arguments rather than open file descriptors, so handoff safety relies on loopback restriction and immediate pre-launch `dev:ino` + `O_NOFOLLOW` binding), and `GET /api/chats/:chatId/workspace/file-preview` (worker-pinned parent traversal `stepIntoDirectorySegmentNoFollow` + single-segment `O_NOFOLLOW` open/read with CSP `sandbox`, `nosniff`, `no-store`, and UTF-8 text 256 KiB cap).

## CHAT-POLISH-1 direct directory route

`POST /api/chats/:chatId/directory` is a thin loopback write route accepting
exactly `{operationId, directory}`. It maps `ChatService.setDirectory` and
returns the receipt/chat; it never creates a `directory_command` input. The
route rejects unknown fields, maps `invalid_directory` to 400,
`project_not_authorized` to 403, and the standard chat busy/archived/conflict
classes to 409/404 without duplicating chat state. The existing
`POST /api/chats/:chatId/inputs` `/cd` contract is unchanged.

## CHAT-M1 triage and lineage HTTP

`POST /api/chats` accepts optional `parentChatId` (UUID); the Chat service validates the parent in the insert transaction and maps a missing parent to HTTP 404 `parent_chat_not_found`. `PATCH /api/chats/:chatId` accepts `{title}` for a conflict-free live rename or `{title, expectedRevision}` for the original CAS path. `POST /api/chats/:chatId/pin` accepts exactly `{pinned: boolean}`. `POST /api/chats/:chatId/unarchive` accepts an empty body or `{expectedRevision?}`. `DELETE /api/chats/:chatId` accepts an empty body or `{expectedRevision?}` and maps `chat_not_archived`/`chat_busy` to HTTP 409. All routes remain thin mappings to the public Chat service and keep the existing loopback write guard.

## DOGFOOD draft-page workspace tree

`GET /api/workspace-tree?directory=<absolute>&path=<relative>` reuses the same loopback guard, authorized-root ancestor pinning, symlink/`.git` refusal and `referenceable` rules as the chat-scoped tree endpoint, so `/chats/new` can request mention candidates before any Chat row exists. Unknown query keys, a missing/empty `directory`, and out-of-root directories are rejected without creating a Chat or touching the filesystem outside the pinned path.

## UX-HANDY-1 native picker and dynamic workspace roots

`system-path-picker.ts` owns the loopback-only native path picker. macOS calls `osascript` with `execFile`/`shell:false`, passing mode, prompt and an existing default directory as `on run argv` arguments; no user text is interpolated into AppleScript. Linux uses `zenity` or `kdialog` with `shell:false`, maps exit code `1` to cancellation and reports `501 native_picker_unavailable` without a graphical session. `POST /api/system/pick-path` accepts only `{mode,prompt?,defaultPath?,authorizeWorkspace?}`, enforces the local write guard and returns `{cancelled,path,authorized}`. Tests inject `CreateSideraAppOptions.systemPathPicker`; they never launch the real GUI picker.

`workspace-root-registry.ts` pins static `SIDERA_PROJECT_ROOT`/`projectRoots` identities once at startup, optionally adds `os.homedir()` as the CLI default, and persists native-picked roots in `<dataDir>/user-workspace-roots.json` (`0o600`) only when `persistUserWorkspaceRoots` is enabled. `createSideraApp` keeps `defaultHomeProjectRoot`/`persistUserWorkspaceRoots` off by default; `runCli` enables both only when `SIDERA_PROJECT_ROOT` is unset, and sets `strictProjectRoots` when it is set. The registry feeds `chat-workspace` routes and the Chat `additionalProjectRoots` callback from the same live list; replacing a pinned root later invalidates it instead of re-authorizing the replacement. `GET /api/workspace-directories` additionally exposes optional `homeDirectory` and up to six real, non-symlink `quickLocations` when they are inside an explicit authorized root.

## UX-HANDY-2 managed memory items and local skill directory import

`MemoryConnectionService.items/addItem/deleteItem` reuse the pinned engine's official `KnowledgeGraphManager` against the same `<dataDir>/memory-connections/<resourceId>/memory.jsonl` graph, including its `.lock`/`.lock.break` cross-process protocol and atomic rename behavior; no second lock or alternate schema is introduced. `GET/POST /api/memory-connections/:resourceId/items` and `POST .../items/delete` are loopback-only, `cache-control: no-store`, validate `entityName <= 200`, `entityType <= 100`, `observation <= 4000`, allow archived reads and return `409 memory_connection_archived` for archived mutations. `#dataStatus` must be `ok` before any graph read or write.

`POST /api/skills/import-directory` accepts only `{directory, roleId?}`, rejects unknown fields, relative paths, filesystem root, non-directories, and internal symlinks. It resolves the top-level directory with `realpathSync`, reuses `collectSkillFiles` / `SKILL_LIMITS` / frontmatter normalization / `validateSkillPackage`, and reuses the same Catalog create-or-update and optional role resource-ref update semantics as `import-host`. It never adds the directory to `WorkspaceRootRegistry`.
