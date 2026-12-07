# Catalog and credentials

The `@workbench/catalog` module owns roles, runtime configurations, resource references, revisions, credential metadata, and effective execution settings. It does not start an agent or own chat and task state.

## Composition

Import the public entry point and call `createCatalogModule`. A host supplies a SQLite-compatible `CatalogDatabase`, applies `catalogMigrations`, and injects a `SecretStore`, `SecretAuthorizer`, and `runtimeDescriptions` provider. It may also set `localCredentialSource` to `macos_keychain` or `linux_secret_service`; omitting it preserves the legacy `macos_keychain` default. The product server selects a production default by platform and keeps the legacy default when a `SecretStore` is explicitly injected.

Importing the module does not open a database, read a credential, discover an installation, or spawn a native process. A factory without persistence returns an explicit unavailable service. A host can also inject an implementation of the public `CatalogService` directly.

The default credential-read policy denies access. An independent host must inject its own authorization policy; a caller-provided `actor` string is not an authorization grant. The local product explicitly installs its single-owner policy. Shared storage assumes one owning writer process; this is not a distributed credential coordination service.

## Records and revisions

Role, runtime-configuration, resource, and credential identities are UUID strings. They do not encode a native Session, chat, Task, or WorkerItem. Roles are reusable configuration and have no permanent main/planner/worker type.

`getRole`, `getRuntimeConfig`, and `getResource` accept an optional revision. Configuration updates require `expectedRevision`; stale updates fail with `revision_conflict` rather than overwriting another edit. Historical saved configuration revisions remain readable. Archive hides a record from the default list and preserves its history.

For supported optional fields, an omitted field preserves its saved value and explicit `null` clears it:

| Record | Clearable fields |
| --- | --- |
| Role | `runtimeConfigId`, `model`, `thinking`, `avatar` |
| Runtime configuration | `runtimeId`, `model`, `thinking`, `authSource`, `nativeDefaults` |

`Role.avatar` is an optional short visual identifier (Emoji, palette token or label): trimmed 1-64 characters and at most 128 UTF-8 bytes, with no control characters, HTML angle brackets, quotes, backslash, or `javascript:`/`data:`/`vbscript:`/`http:`/`https:`/`file:` prefixes. `PATCH /api/roles/:id` preserves it when omitted and clears it with `null`; historical revisions keep their value.

Use `[]` to clear a resource or credential-reference list. Runtime configurations may set `authSource: 'native_current'` to use the selected runtime's own current account without manufacturing a credential row; this is mutually exclusive with model `credentialIds`. For Codex, `thinking.variant` is the selected model's native reasoning-effort token (for example `high`), not an OpenCode model variant; the catalog stores it unchanged and the Codex adapter maps it to `thread.*.config.model_reasoning_effort` and `turn/start.effort`. For Claude Code, the same field is passed to the selected CLI's `--effort`; it must be one of the model's advertised supported levels. For Pi, it is passed to `--thinking` and must be one of the selected model's native `get_available_thinking_levels` values. Omitting `authSource` preserves legacy credential-reference semantics, including an incomplete old configuration. A role's `model` and `thinking` fields represent its own saved overrides. Inherited values appear in the resolved execution assignment, so reading and saving a role does not accidentally pin an inherited model.

## Resolving one execution

`resolveExecution({ roleRef, control?, overrides?, requireCurrentRoleRevision? })` resolves settings without reading a secret or invoking a model. The precedence is explicit control, chat model/thinking overrides, saved role, runtime configuration, then explicitly recorded native defaults. By default it resolves the requested historical revision even if the role head has moved or is archived. `requireCurrentRoleRevision: true` is the opt-in current-head admission check: the requested revision must still equal the current head, an archived current role is rejected as `role_archived`, a changed revision is `revision_conflict`, and the effective settings/installation/runnable/missing are read from that same current-head resolve. The field is internal caller opt-in; other resolve callers keep the historical pinned behavior.

The result includes `role`, optional `runtimeConfig`, opaque configuration `scopeId`, `settings`, `configHash`, `fieldSources`, `runnable`, and `missing`. The `role` field is a revision reference, not a second editable role record. `scopeId` is a configuration boundary, not a chat or project directory.

The caller stores this assignment for the execution it starts. Editing a role afterward does not alter that saved assignment. Normal chat resolves again when the next queued input actually starts; another host can request an explicit role revision.

Readiness checks available metadata. A bound resource that is archived is reported as `resource:<id>:archived` and does not produce a new execution pin. Pending, failed, revoked, missing, or unsupported bound credential references prevent readiness for legacy credential configurations; native-current configurations do not read or require a Workbench model credential. An active reference whose source does not match the host-selected local source is reported as `source-mismatch` and is not executable. Missing or unavailable runtime-registration evidence is reported explicitly. `runnable` does not mean that a system credential read, native preparation, or provider authentication has been verified.

## Credential references

`createCredential`, `setCredentialSecret`, and `revokeCredential` manage stable references. Ordinary reads return alias, source, status, version, timestamps, and an optional non-secret failure code. New API keys use the product's own credential service/account namespace. macOS uses Keychain; Linux uses a Secret Service backend pinned explicitly in the adapter. SQLite, ordinary HTTP responses, and exports contain references rather than the key.

Creation persists a discoverable pending reference before touching the system backend. Rotation and revocation also persist pending state first. Operations on the same reference and reads serialize through the shared database handle. Completion appends active/revoked state; failure remains discoverable and blocks use. Versions are monotonic metadata revisions and may increase by two during one user action. Use the returned version for subsequent mutations.

An uncertain write is not a reason to submit another replacement automatically. Read the original reference and reconcile its state. A pending reference surviving a process failure does not establish that the secret was written or removed.

Credential source is part of the saved reference. Creation with an omitted source uses the host-selected local source; an explicit source that differs from it is rejected before any metadata or vault mutation. Reads, rotations, and revocations of an active reference with a mismatched source fail without touching the backend and preserve the old reference, version, and source. Old macOS references on Linux are therefore not silently migrated or read through a same-UUID Linux entry.

The Linux adapter never auto-falls back to keyutils or another backend: it pins Secret Service per operation. A missing or locked host service is an explicit failure. Stage A verifies source selection, platform guards, authorization ordering, and exact negative behavior; host installation/unlock, real write-then-read, cross-process restart persistence, and real provider credentials remain environment-dependent and are not claimed here.

`CatalogModule.secrets` is a controlled host port, not an HTTP endpoint. Authorization runs before metadata and vault access. Native-account sources must be explicitly implemented and selected; unsupported sources return an error and do not fall back to environment variables or another account.

## Resource packages (W08 A1)

Resources keep the existing UUID and explicit append-only revision. `ResourceDraft.ownership` fixes `{kind:'shared'}` or `{kind:'role',roleId}` at creation; it cannot be changed by metadata PATCH. Role bindings remain explicit `RoleDraft.resources: ResourceRef[]`; `saveResourcePackage` itself does not rewrite other roles. The product's host-import route (`syncMountedRoles`, default `true`) and the Skills editor explicitly advance non-archived mounted roles to the newly saved revision.

`saveResourcePackage(resourceId, expectedRevision, context, data)` appends one resource revision. `data` is either a `workbench-skill-v1` file snapshot with `files:[{path,encoding:'utf8'|'base64',content}]` or a strict `workbench-mcp-v1` stdio/http definition. The server validates paths, limits, frontmatter and MCP fields, computes the manifest/digest, writes an immutable commit directory under the catalog-owned `resourceRoot`, then commits the revision in one synchronous SQLite transaction. A stale revision or write failure does not replace the old package. A stdio MCP definition may use a PATH-resolved or explicit `command[0]`, `shell=false`, and explicit target configuration names (`PATH`, `HOME`, `XDG_*`, `NODE_OPTIONS`, `LD_PRELOAD`, or an MCP-purpose secret); these values build only the target environment and cannot borrow Runtime source/model names. Stdio literals such as `{env:...}` are delivered unchanged; HTTP URL/header literals interpreted by Native still reject interpolation.

`readResourcePackage(ref, context)` returns the exact revision's full authorized Skill manifest/files or MCP definition. Management context is `{actor:'local-owner', action:'manage', roleId?}`; execution context also carries `runtimeId`, `scopeId`, `roleRevision` and exact `resourceRef`. Role-owned access requires the owner role; execution access requires the captured historical role revision to bind the exact ref. Both pass the injected `ResourceAuthorizer` before any package bytes; the default is deny. Skill reads verify the persisted manifest and budget first, then require the commit, manifest, `files` directory and every relative component to be real files/directories without symlinks under the owned root; any mismatch returns `resource_package_damaged` without reading outside the commit. Archiving a resource does not delete its package or block authorized historical reads; only new execution resolution omits the archived pin.

Ordinary `listResources`/`getResource`/`resolveExecution` only expose ownership, readiness and a Skill manifest summary or MCP transport/enabled/digest/credentialIds. They do not return Skill content, MCP command/environment/headers or host package paths. Legacy `configuration.path/packageHash/configurationHash` remains readable for compatibility but is not a trusted body and does not make a Skill/MCP runnable.

`createCredential` accepts optional `usage: 'model-provider'|'mcp'` (default `model-provider`) and optional `providerId` (lowercase identifier `1..120` chars matching `/^[a-z0-9][a-z0-9._-]*$/`, stored in migration `0004`, `CATALOG_SCHEMA_VERSION = 4`; `undefined` and `null` are treated as omitted). `providerId` is accepted only for `model-provider` credentials (rejected with `invalid_request` / `invalid_provider_id` on empty/blank/invalid string format or non-empty value when `usage === 'mcp'`), remains `undefined` on legacy pre-0004 rows, and is preserved immutably across rotation, failed rotation, and revocation. Usage is immutable across rotation/revocation. Model execution/credential-check reads require `model-provider`; MCP-purpose reads require `mcp` and, before the vault, verify the captured role revision, exact resource ref, enabled definition and the credential reference inside that definition. `purpose: 'mcp-probe'` is a separate controlled read: for a saved MCP revision it requires the credential to appear in that revision's validated package even when the definition is disabled or not bound to a role; for an unsaved draft it allows any active `usage: 'mcp'` credential. It never relaxes execution-time MCP checks.

## Local HTTP mapping

The product maps the public catalog service to same-origin routes:

| Resource | Routes |
| --- | --- |
| Roles | `GET/POST /api/roles`; `GET/PATCH /api/roles/:id`; `POST /api/roles/:id/archive`; `POST /api/roles/:id/resolve` |
| Runtime configurations | `GET/POST /api/runtime-configs`; `GET/PATCH /api/runtime-configs/:id`; `POST /api/runtime-configs/:id/archive` |
| Resources | `GET/POST /api/resources`; `GET/PATCH /api/resources/:id`; `POST /api/resources/:id/archive`; `PUT /api/resources/:id/package`; `GET /api/resources/:id/package?revision=N[&roleId=...]` |
| Credential metadata | `GET/POST /api/credentials`; `GET /api/credentials/:id`; `PUT /api/credentials/:id/secret`; `POST /api/credentials/:id/revoke` |
| Host Skill import | `GET /api/skills/host-discovered`; `POST /api/skills/import-host` with `{keys, roleId?, syncMountedRoles?}` |

`GET /api/skills/host-discovered` scans the host roots configured by the server (default `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills`) read-only. It resolves and deduplicates top-level directory symlinks, refuses any internal symlink or out-of-root path, normalizes invalid frontmatter names to kebab-case in memory only, and returns a server-issued `key`, display metadata, source labels, counts/hash and `new`/`already_up_to_date`/`update_available` status without exposing absolute host paths. `POST /api/skills/import-host` accepts only these server keys (1-500), never a client path; it creates or updates ordinary shared Skill resources idempotently and optionally merges the imported resource refs into `roleId` in one role revision. The response keeps `imported` and optional `role`, and adds `counts: {created, updated, upToDate}`. When an update produces a new revision, `syncMountedRoles` (default `true`) advances every other non-archived role that binds the old revision to the new one; pass `false` to keep other roles pinned. The explicit `roleId` is merged in its own revision and is not written twice.

The package PUT is the only route with a 4MiB body limit; ordinary routes keep the default limit. Reads of versioned configuration accept `?revision=N`. Lists can explicitly include archived or revoked records. PATCH and archive requests carry `expectedRevision`; secret replacement and revocation carry `expectedVersion`. Unknown request fields are rejected.

The initial product is loopback-only. Mutations require an actual loopback socket peer, a valid loopback Host, a permitted local Origin if present, and JSON content. Forwarded headers do not establish ownership. This does not provide remote pairing or multi-user access control.

## Composition with another product

A host such as SIDERA can map its Profile/Resource references to these explicit role/resource references and consume the runtime's separate execution API. The catalog does not need that host's task database or browser session. Keep one configuration source of truth; do not maintain writable mirrored Profile tables. Legacy Run, single-round workbench execution, and native Session are separate identities and require an explicit host mapping.

## Managed memory presets (W09 A1)

`CatalogModule.managedMemory` is a host-only, optional publication port; it is not part of the injectable `CatalogService` HTTP contract. When the host provides both a Catalog database and a package root, `managedMemory.create({name, description?, ownership?}, prepareDefinition)` validates the draft, allocates the resource UUID, runs the existing manage `ResourceAuthorizer`, then asks the host to prepare the private data path and return a `workbench-mcp-v1` definition. The returned MCP body is validated and the resource's first revision is committed in the same transaction. The callback is never called after a denied authorization, and a failed callback does not create a public resource or bindable success.

Managed rows have `kind: 'mcp'` and the fixed marker `configuration.workbenchPreset: 'memory-connection-v1'`. The marker is reserved for this host-only path: generic resource create/update cannot set or remove it, generic update and package PUT on a managed row are rejected, and generic manage package GET does not return its command/environment. Execute-context package reads remain available under the existing exact role/resource/authorization checks. `resolveExecution` emits an ordinary `McpPin`, so ordinary W08 Runtime delivery is reused; there is no memory-specific Runtime branch.

The legacy `kind: 'memory'` remains metadata-only: it has no supported package body and is omitted from effective Skill/MCP pins. It is not the managed memory connection type. Archive follows the existing resource rules and never deletes the host data directory.

## Role permission mode defaults

Migration `0005-role-permission-mode` (`CATALOG_SCHEMA_VERSION = 5`) adds nullable `permission_mode` on `catalog_role_revisions`. `RoleSummary` and `RoleDraft` expose optional `permissionMode?: ExecutionPermissionMode` (`null` in `RoleDraft` clears it back to omitted), and `resolveExecution` resolves effective `permissionMode` using `control.permissionMode ?? overrides.permissionMode ?? role.permissionMode` into `ResolvedExecutionSettings.permissionMode`.
