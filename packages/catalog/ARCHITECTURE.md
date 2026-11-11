# 配置目录模块

更新：2026-11-11（W01）。公共包 `@workbench/catalog`。

## 所有权

运行配置、角色及其修订、资源与绑定、凭据引用，以及一次执行的有效设置解析。角色是可共享更新的配置：每轮真正开始时读取当前修订；已启动执行保留其设置快照。

## 公开入口

`packages/catalog/src/index.ts` 导出：

- `createCatalogModule(options)`：不打开数据库、不读秘密、不启动模型。
- `CatalogService`：`listRoles`、`getRole`、`saveRole`、`listRuntimeDescriptions`、`resolveExecution`。
- `RoleRef`（roleId + revision）、`ResourceRef`、`CredentialRef`、`ResolvedExecutionAssignment`、`RoleSummary`、`RoleDraft`。
- `catalogMigrations`：本模块表的迁移账本；W01 为空。

W01 默认 service 明确返回 `catalog_unavailable` / `not_implemented`，不返回虚构角色。持久化、修订和凭据端口在 W03 实现。

## 依赖与副作用

- 允许依赖：`@workbench/runtime` 的公开能力描述和可序列化设置类型。
- 禁止依赖：chat、server、web；不导入 Runtime 的内部对象或存储。
- 公共导入不得读 Keychain/环境秘密、打开数据库或调用模型。未来凭据读取只经注入端口，并在读取前核对授权。

## 解析语义

`resolveExecution` 的优先级固定为：本轮已确认控制参数 → 聊天显式覆盖（仅模型/思考）→ 当前角色默认 → 绑定运行配置 → 明确显示的原生默认。返回实际设置、来源字段和配置摘要；运行中的执行不被后续编辑改写。

## 与 SIDERA 合同的语义映射

| SIDERA | 工作台 | 说明 |
| --- | --- | --- |
| `ProfileRef(workspace_id, profile_id, revision)` | `RoleRef(roleId, revision)` | 稳定 UUID + 内部修订；工作台用户无需版本 pin |
| `ResourceRef(workspace_id, resource_id, revision)` | `ResourceRef(resourceId, revision)` | 宿主 workspace_id 是授权范围，不是项目 cwd |
| `CredentialRef` / `SecretBinding` | `CredentialRef` + 注入读取端口（W03） | 秘密不进普通 DTO、日志或 URL |
| `EffectiveConfig(profile_ref, config_hash, inherited/applied fields, ...)` | `ResolvedExecutionAssignment(configHash, fieldSources, settings)` | 保留实际字段来源；不复制到 SIDERA 产品表形成第二真源 |
| `AgentCatalog` | `CatalogService` | 查询/保存能力按新规范命名，未来由宿主适配层映射 |

W03 实现持久化后再补具体 storage schema 与凭据端口说明。
