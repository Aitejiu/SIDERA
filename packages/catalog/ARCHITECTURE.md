# 配置目录模块

更新：2026-11-11（W01 + W03）。公共包 `@workbench/catalog`。

## 所有权

运行配置、角色及其修订、资源绑定、凭据元数据，以及一次执行的有效设置解析。角色是可共享更新的配置：每轮真正开始时读取当前修订；已启动执行保留其设置快照。凭据正文归宿主系统凭据后端，Catalog 只保存引用、来源和状态。

## 公开入口

`packages/catalog/src/index.ts` 导出：

- `createCatalogModule(options)`：无 database/service 时明确 `not_implemented`；有显式 database 时创建 SQLite 服务。公共导入不打开数据库、不读 Keychain、不调用模型。
- `CatalogService`：
  - 角色：`listRoles`、`getRole`（当前/指定 revision）、`createRole`、`updateRole`（`expectedRevision`）、`archiveRole`。
  - 运行配置：`listRuntimeConfigs`、`getRuntimeConfig`、`createRuntimeConfig`、`updateRuntimeConfig`、`archiveRuntimeConfig`。
  - 资源：`listResources`、`getResource`、`createResource`、`updateResource`、`archiveResource`。
  - 解析：`resolveExecution` 输出 `roleRef`、`runtimeConfig` 修订、解析快照的 `runtimeId`、`scopeId`（v1 为 roleId）、可序列化 settings、`configHash`、`fieldSources`、`runnable`、`missing`。
  - 凭据元数据：`listCredentials`、`getCredential`、`createCredential`、`setCredentialSecret`、`revokeCredential`。
- `CatalogModule.secrets: SecretReader`：先授权、再读元数据与 Keychain；`read` 返回字符串，`readWithVersion` 返回受控内部 `{credentialId, version, value}`，不开放 HTTP。未显式注入 authorizer 时默认 `DenyAll`；只有产品 composition 显式注入 `LocalOwnerSecretAuthorizer`。
- `catalogMigrations`：catalog 自有表的迁移语句；SQL 只在 catalog 内。
- `CatalogModuleOptions.localCredentialSource`：宿主显式选择的本地来源 `macos_keychain` 或 `linux_secret_service`；省略保持旧 `macos_keychain` 默认。基础工厂不探测 OS/秘密。

角色 `RoleSummary.model/thinking` 是角色修订自身保存的 override；继承后的有效值只在 `resolveExecution` 中给出。`updateRole`/`updateRuntimeConfig` 对可继承字段支持显式 `null` 清除，省略表示保留；资源列表清空仍用 `[]`。凭据 version 是单调元数据修订，写入可能经过 pending/active 两步而 +2。

稳定产品 ID 使用 UUID；原生 ID 不进入 catalog。历史修订只追加，不覆盖；归档只改 head 状态，旧修订仍可读。

## 存储

`catalog` 模块自己的表（通过 server 注入的现有 SQLite 连接）：

- `catalog_roles` / `catalog_role_revisions`
- `catalog_runtime_configs` / `catalog_runtime_config_revisions`
- `catalog_resources` / `catalog_resource_revisions`
- `catalog_credentials` / `catalog_credential_revisions`

server 只应用迁移和注入连接，不直接查询这些表。草稿允许缺少名称、指令、运行配置或模型，`missing` 明确列出；资源/运行配置引用在保存时校验存在性，避免悬挂引用。保存不探测安装、不读秘密、不启动模型。

## 有效配置

优先级：本轮 `control` → 聊天 `overrides`（仅模型/思考）→ 角色 → 运行配置 → 运行配置的显式 `nativeDefaults`。`fieldSources` 分别记录 `control`、`chat-override`、`role`、`runtime-config`、`native-default` 或 `unresolved`。模型/思考都只是数据选择；未解析时 `runnable=false`，不以隐式 fallback 冒充可用。

Readiness 只读元数据：绑定的 credential 缺失、pending/failed/revoked、`native_account` 或 source 与本宿主选择不一致时列入 missing（`source-unavailable`/`source-mismatch`）；runtime description provider 未注入/抛错标 `runtime-unverified`，没有实际描述标 `runtime-not-registered`。不读 Keychain、不探测安装、不触发模型。角色保存字段与 `resolveExecution` 有效值分开；显式 `null` 清除 override，省略保留。

`scopeId` 使用 roleId 作为不透明配置作用域；不引入 chatId、Task、WorkerItem 依赖。`configHash` 覆盖角色/运行配置 revision、settings 与字段来源，供回溯。

## 资源

资源保存 kind/name/description/configuration 元数据和显式 revision。W03 只把 skill（path/packageHash）与 mcp（transport/configurationHash）映射为运行 pins；完整 Skill 文件、MCP 启动和记忆引擎在 W08。资源不内联全部文本，不默认启用共享 MCP。

## 凭据

- 来源为 `macos_keychain`、`linux_secret_service` 或尚未接入的 `native_account`。macOS 使用 `@napi-rs/keyring` 的 macOS Keychain；Linux 使用同一 owned service/account 命名，但每次操作显式 pin `{linux:{store:'secret-service'}}`，绝不 auto/keyutils，也不把内存 keyutils 当持久化。
- 两个本地适配器在首次真实 `put/replace/read/delete` 前核对宿主平台；在错误平台构造/导入无副作用，但真实操作明确拒绝 `credential_store_platform_mismatch`。原生模块只在首次操作时动态加载；导入 catalog、保存角色或读普通 DTO 不接触系统凭据后端。
- `SecretStore`：`putNew`、`replaceOwned`、`read`、`deleteOwned`；`SecretReader.read(context, ref)` 先经过 `SecretAuthorizer`，拒绝时零后端读取。未注入 authorizer 时默认拒绝。
- create 省略 source 时使用宿主 `localCredentialSource`；显式不同 source 或 `native_account` 在元数据/秘密操作前拒绝，不自动迁移旧 Mac 数据。readiness、read、rotate、revoke 都核对保存的真实 source；错 source 不可执行、零后端访问且保留旧引用/version。
- 普通存储只保存 alias/source/status/version/replacesId/failureCode，不保存明文。轮换/撤销按 credentialId 在共享 database handle 内串行：先追加 pending 元数据，再调用 vault，成功追加 active/revoked；失败保留 failed/pending 和 failureCode，不静默删除引用。version 可一次操作 +2。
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
