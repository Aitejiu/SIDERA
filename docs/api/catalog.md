# Catalog and credentials

The `@workbench/catalog` module owns roles, runtime configurations, resource references, revisions, credential metadata, and effective execution settings. It does not start an agent or own chat and task state.

## Composition

Import the public entry point and call `createCatalogModule`. A host supplies a SQLite-compatible `CatalogDatabase`, applies `catalogMigrations`, and injects a `SecretStore`, `SecretAuthorizer`, and `runtimeDescriptions` provider. The product server provides this composition for local browser use.

Importing the module does not open a database, read a credential, discover an installation, or spawn a native process. A factory without persistence returns an explicit unavailable service. A host can also inject an implementation of the public `CatalogService` directly.

The default credential-read policy denies access. An independent host must inject its own authorization policy; a caller-provided `actor` string is not an authorization grant. The local product explicitly installs its single-owner policy. Shared storage assumes one owning writer process; this is not a distributed credential coordination service.

## Records and revisions

Role, runtime-configuration, resource, and credential identities are UUID strings. They do not encode a native Session, chat, Task, or WorkerItem. Roles are reusable configuration and have no permanent main/planner/worker type.

`getRole`, `getRuntimeConfig`, and `getResource` accept an optional revision. Configuration updates require `expectedRevision`; stale updates fail with `revision_conflict` rather than overwriting another edit. Historical saved configuration revisions remain readable. Archive hides a record from the default list and preserves its history.

For supported optional fields, an omitted field preserves its saved value and explicit `null` clears it:

| Record | Clearable fields |
| --- | --- |
| Role | `runtimeConfigId`, `model`, `thinking` |
| Runtime configuration | `runtimeId`, `model`, `thinking`, `nativeDefaults` |

Use `[]` to clear a resource or credential-reference list. A role's `model` and `thinking` fields represent its own saved overrides. Inherited values appear in the resolved execution assignment, so reading and saving a role does not accidentally pin an inherited model.

## Resolving one execution

`resolveExecution({ roleRef, control?, overrides? })` resolves settings without reading a secret or invoking a model. The precedence is explicit control, chat model/thinking overrides, saved role, runtime configuration, then explicitly recorded native defaults.

The result includes `role`, optional `runtimeConfig`, opaque configuration `scopeId`, `settings`, `configHash`, `fieldSources`, `runnable`, and `missing`. The `role` field is a revision reference, not a second editable role record. `scopeId` is a configuration boundary, not a chat or project directory.

The caller stores this assignment for the execution it starts. Editing a role afterward does not alter that saved assignment. Normal chat resolves again when the next queued input actually starts; another host can request an explicit role revision.

Readiness checks available metadata. Pending, failed, revoked, missing, or unsupported bound credential references prevent readiness. Missing or unavailable runtime-registration evidence is reported explicitly. `runnable` does not mean that a Keychain read, native preparation, or provider authentication has been verified.

## Credential references

`createCredential`, `setCredentialSecret`, and `revokeCredential` manage stable references. Ordinary reads return alias, source, status, version, timestamps, and an optional non-secret failure code. New API keys use the product's own macOS Keychain namespace; SQLite, ordinary HTTP responses, and exports contain references rather than the key.

Creation persists a discoverable pending reference before touching Keychain. Rotation and revocation also persist pending state first. Operations on the same reference and reads serialize through the shared database handle. Completion appends active/revoked state; failure remains discoverable and blocks use. Versions are monotonic metadata revisions and may increase by two during one user action. Use the returned version for subsequent mutations.

An uncertain write is not a reason to submit another replacement automatically. Read the original reference and reconcile its state. A pending reference surviving a process failure does not establish that the secret was written or removed.

`CatalogModule.secrets` is a controlled host port, not an HTTP endpoint. Authorization runs before metadata and vault access. Native-account sources must be explicitly implemented and selected; unsupported sources return an error and do not fall back to environment variables or another account.

## Local HTTP mapping

The product maps the public catalog service to same-origin routes:

| Resource | Routes |
| --- | --- |
| Roles | `GET/POST /api/roles`; `GET/PATCH /api/roles/:id`; `POST /api/roles/:id/archive`; `POST /api/roles/:id/resolve` |
| Runtime configurations | `GET/POST /api/runtime-configs`; `GET/PATCH /api/runtime-configs/:id`; `POST /api/runtime-configs/:id/archive` |
| Resources | `GET/POST /api/resources`; `GET/PATCH /api/resources/:id`; `POST /api/resources/:id/archive` |
| Credential metadata | `GET/POST /api/credentials`; `GET /api/credentials/:id`; `PUT /api/credentials/:id/secret`; `POST /api/credentials/:id/revoke` |

Reads of versioned configuration accept `?revision=N`. Lists can explicitly include archived or revoked records. PATCH and archive requests carry `expectedRevision`; secret replacement and revocation carry `expectedVersion`. Unknown request fields are rejected.

The initial product is loopback-only. Mutations require an actual loopback socket peer, a valid loopback Host, a permitted local Origin if present, and JSON content. Forwarded headers do not establish ownership. This does not provide remote pairing or multi-user access control.

## Composition with another product

A host such as SIDERA can map its Profile/Resource references to these explicit role/resource references and consume the runtime's separate execution API. The catalog does not need that host's task database or browser session. Keep one configuration source of truth; do not maintain writable mirrored Profile tables. Legacy Run, single-round workbench execution, and native Session are separate identities and require an explicit host mapping.
