# 配置目录模块

更新：2026-12-04（RUX-1：凭据可选 `providerId` 元数据与迁移 `0004`）。公共包 `@workbench/catalog`。

## 所有权

运行配置、角色及其修订、资源绑定、凭据元数据，以及一次执行的有效设置解析。角色是可共享更新的配置：每轮真正开始时读取当前修订；已启动执行保留其设置快照。凭据正文归宿主系统凭据后端，Catalog 只保存引用、来源和状态。

## 公开入口

`packages/catalog/src/index.ts` 导出：

- `createCatalogModule(options)`：无 database/service 时明确 `not_implemented`；有显式 database 时创建 SQLite 服务。公共导入不打开数据库、不读 Keychain、不调用模型。
- `CatalogService`：
  - 角色：`listRoles`、`getRole`（当前/指定 revision）、`createRole`、`updateRole`（`expectedRevision`）、`archiveRole`。
  - 运行配置：`listRuntimeConfigs`、`getRuntimeConfig`、`createRuntimeConfig`、`updateRuntimeConfig`、`archiveRuntimeConfig`。
  - 资源：`listResources`、`getResource`、`createResource`、`updateResource`、`archiveResource`；`saveResourcePackage` 追加完整 Skill 包或严格 MCP 定义，`readResourcePackage` 读取精确修订的授权正文。普通摘要只带 ownership、manifest 或 MCP transport/enabled/digest 摘要。
  - 解析：`resolveExecution` 输出 `roleRef`、`runtimeConfig` 修订、解析快照的 `runtimeId`、`scopeId`（v1 为 roleId）、可序列化 settings、`configHash`、`fieldSources`、`runnable`、`missing`。默认按请求的历史 revision 解析；仅 `requireCurrentRoleRevision: true` opt-in 时，从当前 head 读取并要求 revision 仍在 head、未归档，再用同一次同步读取解析当前有效配置/安装；revision 已换为 `revision_conflict`，归档为 `role_archived`，未找到仍为 `role_not_found`。
  - 凭据元数据：`listCredentials`、`getCredential`、`createCredential`、`setCredentialSecret`、`revokeCredential`；`usage` 固定为 `model-provider` 或 `mcp`，可选 `providerId`（1–120 字符，匹配 `/^[a-z0-9][a-z0-9._-]*$/`，仅允许用于 `model-provider`，`mcp` 凭据拒绝非空 `providerId`），轮换、失败轮换与撤销均不可变保留 `usage` 与 `providerId`。
- `CatalogModule.secrets: SecretReader`：先授权、再读元数据与 Keychain；`read` 返回字符串，`readWithVersion` 返回受控内部 `{credentialId, version, value}`，不开放 HTTP。未显式注入 authorizer 时默认 `DenyAll`；只有产品 composition 显式注入 `LocalOwnerSecretAuthorizer`。MCP purpose 还会核对捕获 roleRevision、精确 resourceRef、启用状态和定义中的 credentialId，拒绝先于 vault。
- `catalogMigrations`：catalog 自有表的迁移语句；SQL 只在 catalog 内。
- `CatalogModuleOptions.localCredentialSource`：宿主显式选择的本地来源 `macos_keychain` 或 `linux_secret_service`；省略保持旧 `macos_keychain` 默认。基础工厂不探测 OS/秘密。
- `CatalogModuleOptions.resourceRoot` / `resourceAuthorizer`：宿主注入 catalog-owned 包目录与资源授权；省略 root 时元数据仍可用，正文操作明确 `resource_store_unavailable`。默认资源授权 deny。

角色 `RoleSummary.model/thinking` 是角色修订自身保存的 override；继承后的有效值只在 `resolveExecution` 中给出。`updateRole`/`updateRuntimeConfig` 对可继承字段支持显式 `null` 清除，省略表示保留；资源列表清空仍用 `[]`。凭据 version 是单调元数据修订，写入可能经过 pending/active 两步而 +2。

稳定产品 ID 使用 UUID；原生 ID 不进入 catalog。历史修订只追加，不覆盖；归档只改 head 状态，旧修订仍可读。

## 存储

`catalog` 模块自己的表（通过 server 注入的现有 SQLite 连接；schema version 4）：

- `catalog_roles` / `catalog_role_revisions`
- `catalog_runtime_configs` / `catalog_runtime_config_revisions`
- `catalog_resources` / `catalog_resource_revisions`：head ownership；revision body kind/JSON/digest、commitId、totalBytes/fileCount。
- `catalog_credentials` / `catalog_credential_revisions`：immutable `usage` 与可选 `provider_id`。

migration `0002-resource-packages-and-credential-usage`、`0003-runtime-config-auth-source` 与 `0004-credential-provider-id` 只追加列；旧资源默认 shared 且无可信 body，旧凭据默认 `model-provider` 且 `providerId: undefined`。旧 path/hash 元数据仍可查看，但不会生成有效执行 pin。

server 只应用迁移和注入连接，不直接查询这些表。草稿允许缺少名称、指令、运行配置或模型，`missing` 明确列出；资源/运行配置引用在保存时校验存在性，避免悬挂引用。保存不探测安装、不读秘密、不启动模型。

## 有效配置

优先级：本轮 `control` → 聊天 `overrides`（仅模型/思考）→ 角色 → 运行配置 → 运行配置的显式 `nativeDefaults`。`fieldSources` 分别记录 `control`、`chat-override`、`role`、`runtime-config`、`native-default` 或 `unresolved`。模型/思考都只是数据选择；未解析时 `runnable=false`，不以隐式 fallback 冒充可用。

Readiness 只读元数据：绑定的 credential 缺失、pending/failed/revoked、`native_account` 或 source 与本宿主选择不一致时列入 missing（`source-unavailable`/`source-mismatch`）；runtime description provider 未注入/抛错标 `runtime-unverified`，没有实际描述标 `runtime-not-registered`。已归档资源在新解析中列入 `resource:<id>:archived`，不生成有效 pin；历史包与既有运行副本保持可读。不读 Keychain、不探测安装、不触发模型。角色保存字段与 `resolveExecution` 有效值分开；显式 `null` 清除 override，省略保留。

`scopeId` 使用 roleId 作为不透明配置作用域；不引入 chatId、Task、WorkerItem 依赖。`configHash` 覆盖角色/运行配置 revision、settings 与字段来源，供回溯。

## 资源

资源身份/修订仍复用 UUID + append-only revision；`ownership` 在创建时固定为 shared 或 role，metadata PATCH 不能改变。角色绑定仍只写 `RoleDraft.resources: ResourceRef[]`，显式修订；保存新包不会自动升级角色。

Skill body 为 `workbench-skill-v1`：最多 128 files、单文件 256KiB、总 2MiB；路径/大小/UTF-8/base64/frontmatter 由 Runtime 公开纯 ABI helper 校验。包写在 `resourceRoot` 的独占 staging，完整文件加 manifest 后 rename 到唯一 commit 目录，再由一个同步 SQLite 事务追加 revision/head；冲突/失败只清理本次独占 staging/final。读取先核对持久化 manifest 的 ABI/预算/摘要，再以 owned `resourceRoot` 为锚检查 `commits`、commit、`manifest.json`、`files` 及每层相对路径均为真实目录/文件且无符号链接；磁盘 manifest 必须在读取预算内并与持久化 JSON 完全一致。每项 byte/hash 与整体 packageHash 校验失败时整体 `resource_package_damaged`，不读取 commit 外正文，不返回部分内容。

MCP body 为 `workbench-mcp-v1`：严格 stdio（bounded command 数组、`shell=false`、cwd、literal/secret env）或 http（URL、headers）定义，`enabled` 显式；不接受 timeout/OAuth/pool/codemode 或未知字段。`command[0]` 可为 PATH 名或显式路径；target 可显式声明自己的 PATH/HOME/XDG/NODE_OPTIONS/LD_PRELOAD 等，但只写入 descriptor→target env，不继承未声明父变量，也不能借用 Runtime 内部 source/模型命名空间。stdio literal 原样传递（含 `{env:...}`），HTTP 解释的 URL/header literal 仍拒绝插值。服务器计算 digest；普通 DTO 不返回 command/env/headers。旧 `configuration` 路径/hash/transport 仅为兼容查看，不能冒充可信 body。

`readResourcePackage` 的 manage 上下文可读 shared 或匹配 owner 的 role 资源；execute 上下文必须带 runtimeId、scopeId、captured roleRevision 与精确 ResourceRef，并核对历史角色修订确实绑定该 ref。管理/执行正文读取都先过 `ResourceAuthorizer`，默认 deny。metadata/list/resolve 不读包文件、不读 vault。

## 凭据

- 来源为 `macos_keychain`、`linux_secret_service` 或尚未接入的 `native_account`；usage 为 `model-provider` 或 `mcp`，创建后不可变。模型执行/credential-check 只读 `model-provider`，MCP purpose 只读 `mcp`。macOS 使用 `@napi-rs/keyring` 的 macOS Keychain；Linux 使用同一 owned service/account 命名，但每次操作显式 pin `{linux:{store:'secret-service'}}`，绝不 auto/keyutils，也不把内存 keyutils 当持久化。
- 两个本地适配器在首次真实 `put/replace/read/delete` 前核对宿主平台；在错误平台构造/导入无副作用，但真实操作明确拒绝 `credential_store_platform_mismatch`。原生模块只在首次操作时动态加载；导入 catalog、保存角色或读普通 DTO 不接触系统凭据后端。
- `SecretStore`：`putNew`、`replaceOwned`、`read`、`deleteOwned`；`SecretReader.read(context, ref)` 先经过 `SecretAuthorizer`，拒绝时零后端读取。未注入 authorizer 时默认拒绝。
- create 省略 source 时使用宿主 `localCredentialSource`；显式不同 source 或 `native_account` 在元数据/秘密操作前拒绝，不自动迁移旧 Mac 数据。readiness、read、rotate、revoke 都核对保存的真实 source；错 source 不可执行、零后端访问且保留旧引用/version。
- 普通存储只保存 alias/usage/source/status/version/replacesId/failureCode，不保存明文。轮换/撤销按 credentialId 在共享 database handle 内串行：先追加 pending 元数据，再调用 vault，成功追加 active/revoked；失败保留 failed/pending 和 failureCode，不静默删除引用。version 可一次操作 +2。
- 已知失败映射为 `credential_store_locked`、`credential_store_unavailable`、`credential_unresolved`、`credential_already_exists`、`credential_write_unknown`；Linux 使用 `secret_service_locked`/`secret_service_unavailable`/`secret_service_write_unknown` 等 reason。不做环境变量/其他账号/其他后端 fallback。`native_account` 当前明确 `credential_source_unavailable`，W04 后再接原生账号端口。
- 阶段 A 只证明来源/固定后端/准确失败；宿主安装/解锁、真实写后读、跨进程/重启持久化仍属阶段 B 未验。

## 依赖与副作用

- 允许依赖：`@workbench/runtime` 的公开描述/设置类型、Node 标准库、`@napi-rs/keyring`（仅动态）。
- 禁止依赖：chat、server、web；不导入 Runtime 内部对象或存储。
- 公共入口图不打开数据库、不读秘密、不探测原生安装。

## 与 SIDERA 合同的语义映射

| SIDERA | 工作台 | 说明 |
| --- | --- | --- |
| `ProfileRef` / `ProfileRevision` | `RoleRef` + UUID + revision | 稳定 UUID；旧 workspace_id 是宿主授权范围，不是 cwd |
| `ResourceRef` | `ResourceRef(resourceId, revision)` | 绑定显式 revision；历史可读 |
| `AgentCatalog` / `AgentRuntimes` | `CatalogService` + `runtimeDescriptions` 注入 | 不复制配置成第二真源 |
| `EffectiveConfig` | `ResolvedExecutionAssignment` | 保留 configHash、字段来源和实际设置 |
| `CredentialRef` / `CredentialMetadata` | `CredentialRef` + `CredentialSummary` | 来源/状态/版本可见，秘密只经 SecretReader |
| `SecretReader` / `SecretStore` | 同名端口 | 授权在读取前；Keychain namespace + credential UUID |
| `RunStart` / `StartReceipt` | Runtime 模块，非 catalog | catalog 只解析设置，不启动执行 |

字段命名按工作台规范，不宣称与 SIDERA v1 wire 兼容；未来由宿主适配层映射。

## Managed memory preset (W09 A1)

`CatalogModule.managedMemory` is an optional host-only capability exposed only when a real Catalog database and `resourceRoot` package store are configured; it is not on the injectable HTTP `CatalogService` interface. `managedMemory.create(draft, prepareDefinition)` validates `name/description/ownership`, generates the resource UUID, and passes the existing manage `ResourceAuthorizer` before invoking the host callback that may create a private memory data path. The callback returns an ordinary `workbench-mcp-v1` definition; Catalog validates it, stores the MCP body, and publishes the first resource revision in the existing single SQLite transaction. A failure never publishes an empty resource or returns a bindable success.

Managed resources use `kind:'mcp'` and the fixed host marker `configuration.workbenchPreset: 'memory-connection-v1'`. Generic `createResource`/`updateResource` must not set or remove the marker; generic update and package PUT on a managed resource are rejected. Generic manage package GET does not return managed command/environment; execute-context reads remain available for W08 Runtime delivery under the existing exact execute authorization. The fixed `kind:'memory'` metadata kind remains non-publishable and non-resolving; it is not a second connection type. Archive uses the existing resource rules and never deletes engine data.

## Role permission mode (DSX-1)

Migration `0005-role-permission-mode` (`CATALOG_SCHEMA_VERSION = 5`) appends nullable `permission_mode` on `catalog_role_revisions`. `RoleSummary` and `RoleDraft` expose optional `permissionMode?: ExecutionPermissionMode` (passing `null` clears back to unset), and `resolveExecution` resolves effective `permissionMode` via `control.permissionMode ?? overrides.permissionMode ?? role.permissionMode`.

## Role avatar and controlled MCP probing (AGT-M2)

Migration `0006-role-avatar` raises `CATALOG_SCHEMA_VERSION` to 6 and appends a nullable `avatar` column on `catalog_role_revisions`. `RoleSummary.avatar` and `RoleDraft.avatar` represent a short Emoji/palette/label identifier: trimmed length 1-64, UTF-8 bytes <=128, no control characters, `<`/`>`/quotes/backslash, and no `javascript:`/`data:`/`vbscript:`/`http:`/`https:`/`file:` prefix. Omitted preserves the current revision value, `null` clears it, and an empty string is invalid. Historical revisions keep their avatar.

`CredentialReadContext.purpose` adds `'mcp-probe'`. For an already-saved MCP resource it reads `usage: 'mcp'` secrets only when the exact resource revision's validated package lists the credential, without requiring `enabled: true` or a role binding. An unsaved draft probe has no resource reference and accepts an active `usage: 'mcp'` credential. Execution-time `purpose: 'mcp'` keeps the strict captured-role/enabled/binding checks. Secrets are returned only to the host and never stored in DTOs or logs.
