# Runtime execution API

The `@workbench/runtime` module owns native installation registration, preparation, owned Sessions, single-turn executions, persisted execution events, approvals, and interrupt/reconcile. It does not own chat, roles, credential metadata, or web state. A headless host can start and operate an execution without importing Chat or Web.

## Composition

Call `createRuntimeModule` with a SQLite-compatible `RuntimeDatabase`, a `dataRoot`, a versioned `RuntimeSecretReader`, and a `RuntimeAuthorizer`. Apply `runtimeMigrations` (schema version 4) through the host's migration runner. Importing the module does not open a database, read a secret, probe an installation, spawn a process, or call a provider.

When persistence, `dataRoot`, a secret reader, and an authorizer are present, the module exposes a real `RuntimeExecutionGateway`. Without them, execution methods return `runtime_unavailable` / `not_implemented` instead of fabricated success. An injected gateway replaces the built-in one; the module does not wrap or reinterpret it.

All native operations are authorized by the injected `RuntimeAuthorizer`. The built-in `DenyAllRuntimeAuthorizer` denies every action. `LocalOwnerRuntimeAuthorizer` permits only `actor: 'local-owner'`. Authorization runs before secret reads, Session/process access, and approval mutation. The product server installs the local-owner policy for the loopback-only, single-owner application.

## Gateway operations

| Method | Meaning |
| --- | --- |
| `start(request)` | Atomically claim one operation and run one input turn on a new or owned Session. |
| `getOperation(operationId)` | Read the persisted original start receipt. Never dispatches. |
| `observe(executionId)` | Read the persisted snapshot. Never dispatches. |
| `events(executionId, afterSequence, limit?)` | Read gap-free persisted events after a sequence. |
| `interrupt(executionId, operationId)` | Persist a stop intent and ask the owned native Session to interrupt. |
| `replyApproval(executionId, reply)` | Reply to one pending native permission request idempotently. |
| `reconcile(executionId)` | Re-read the owned native Session/messages to resolve an unknown outcome. Never re-prompts. |
| `moveSession(reference, directory)` | Move an owned, idle native Session to a real accessible directory. |

`RuntimeExecutionRequest` carries a caller-stable `operationId`, `runtimeId`, absolute `workspaceDirectory`, `input.text`, resolved settings (including `scopeId` and an explicit model), and an optional owned `nativeSessionRef`. Settings are a snapshot; later role edits do not change a running execution.

### Admission and idempotency

`start` first authorizes `execution.start`, validates the UUIDs, workspace, text, scope, and explicit model, and computes a canonical request hash. One SQLite transaction then checks the operation and active capacity and inserts the operation plus execution rows. The transaction does not span an `await`.

- Same `operationId` and same request hash: the original receipt is returned. Native preparation is not repeated and the prompt is not re-sent, even if the credential or role later changed.
- Same `operationId` and a different request: `rejected` with `operation_conflict`; nothing is overwritten.
- Active execution already owns the same native Session: `busy` with `session_busy`; no native input is accepted.
- Installation-wide concurrency is full: `busy` with `runtime_capacity`. The default ceiling is 4 and is configurable through `maxActiveExecutions`.
- Runtime never keeps a queue. A busy caller decides whether/when to retry.

`ExecutionStartReceipt.status` is `accepted`, `busy`, `rejected`, or `unknown`. `accepted` includes an `executionId`; a Session may also be present. `unknown` is used when a native operation may have happened but its outcome is not yet verified; it always carries the owned `nativeSessionRef` when one exists. Receipts are persisted before the prompt is dispatched.

### Session identity and rebinding

A new Session is recorded locally with a descending native-compatible id before the native create request, then read back for id, title, agent, route, location, owner, scope, snapshot, and preparation identity. A lost create response never causes a second Session: the original id stays `unverified` for explicit reconciliation.

Resuming an owned Session verifies the stored runtime/scope, the requested absolute directory, and the native owner/scope/location. A session that is still busy is rejected with `session_busy`. When the resolved route or role snapshot changed at a verified idle boundary, the runtime switches the native model and agent, patches owned metadata, reads the identity back, and only then updates the local binding. It never changes only the local row while leaving native metadata inconsistent.

Only one active execution may own a Session. `moveSession` also requires the Session to be idle; it authorizes `execution.move` with the recorded and target directories and then delegates to the existing reservation-based move transition.

### Events and terminal state

Events are persisted per execution with positive, gap-free sequence numbers. A native event id is unique per execution, and a durable aggregate/sequence pair is also unique; duplicate or replayed frames are ignored. Events older than the dispatch baseline are ignored so a delayed terminal from a previous turn cannot complete the new one. The baseline is the last owned message and the wall clock recorded before dispatch.

Public kinds are `status`, `reply.delta`, `reasoning.delta`, `tool.start`, `tool.update`, `tool.result`, `approval`, `usage`, `terminal`, and `unknown`. Event `data` contains only the fields needed by the public mapping; raw native responses and secret material are not included. `nextSequence` is the last returned sequence; `hasMore` reports truncation. The page limit defaults to 100 and is capped at 500.

Terminal states are `succeeded`, `failed`, and `interrupted`. Only the first terminal writer wins. The terminal event records the outcome; `observe` returns the persisted state and reason code. `unknown` means the outcome is not verified and must be resolved with `reconcile`; it is not a success.

`reconcile` reads the owned Session and its message list:

- If the persisted native input id is present and an assistant message completed, the execution becomes `succeeded` or `failed` from the message finish/error.
- If the native Session reports an outcome and no message-level terminal is available, that verified outcome is used.
- If the input is absent while the Session is idle, the execution becomes `failed` with `native_input_not_observed`.
- If the Session is still busy or the input cannot yet be confirmed, the state stays `unknown`.
- Reconcile never sends another prompt.

### Interrupt

`interrupt` authorizes `execution.interrupt` against the stored execution/runtime/scope/Session. It persists one interrupt operation id and intent before any native call.

- Before any native input is accepted, the execution becomes `interrupted` and the run loop never prompts.
- While the prompt request is in flight, the intent stays `requested`; after the prompt resolves the runtime issues the native interrupt. This avoids claiming a stop that raced the native accept.
- A native acknowledgement returns `accepted`; the terminal event remains authoritative. A definite native rejection returns `unknown` unless the execution already became terminal.
- Repeating the same interrupt operation returns its persisted receipt; a different operation while one is pending returns `unknown` with `interrupt_pending`.

### Approvals

`replyApproval` requires `operationId`, `requestId`, `decision` (`once`, `always`, or `reject`), and an optional message. It authorizes `execution.approval`, verifies the request is pending on the owned Session, and persists the reply identity before calling native.

- The same operation id, request id, decision, and message is idempotent; a successful reply is not sent twice.
- A different decision/message for the already-replied request is rejected with `approval_reply_conflict`.
- A request that is not pending on this Session returns `approval_not_found`; it cannot be replayed against another execution.
- A lost native reply response leaves the row `unknown`. Retrying the same operation re-checks the native pending list; a request that is no longer pending is treated as resolved, and a still-pending request is retried.

Pending approvals are also persisted from `permission.asked` events and exposed as `approval` events. An execution waiting for permission is in `waiting` and still occupies its Session and capacity.

### Requested and reported model

`ExecutionSnapshot.requestedModel` is always the explicit resolved model sent for this execution. `reportedModel` is filled only after a real assistant/message observation. The runtime verifies that the native message reports the owned preparation alias and the requested model id/variant before translating it back to the canonical provider/model. If no such observation exists, `reportedModel` is omitted. It is never copied from the request as a pretend observation.

## Local HTTP mapping

The product maps the gateway to thin same-origin routes. The server validates request shape and forwards; it does not keep execution state or read native internals.

| Operation | Route |
| --- | --- |
| start | `POST /api/runtimes/:runtimeId/executions` |
| getOperation | `GET /api/operations/:operationId` |
| observe | `GET /api/executions/:executionId` |
| events | `GET /api/executions/:executionId/events?afterSequence=N&limit=N` |
| interrupt | `POST /api/executions/:executionId/interrupt` |
| approval reply | `POST /api/executions/:executionId/approvals/:requestId/reply` |
| reconcile | `POST /api/executions/:executionId/reconcile` |
| move | `POST /api/runtimes/:runtimeId/sessions/:sessionId/move` |

Start accepts `operationId`, `workspaceDirectory`, `input.text`, resolved `settings`, and optional `nativeSessionRef`. Interrupt and approval carry a caller-stable `operationId`. Reconciliation and move are POST bodies as well; a JSON content type is required by the product's local write guard even when the body is `{}`.

The product runtime is loopback-only. Writes require a loopback socket peer, a loopback Host, a same-origin loopback Origin when provided, and JSON content. This is not a multi-user authorization system.

## Persistence and closed behavior

Migration `0004` adds `runtime_executions`, `runtime_execution_events`, `runtime_execution_approvals`, an active-Session unique index, and an active-runtime index. `runtime_operations` remains the stable start-receipt identity. The server applies migrations and injects the database; it does not query these tables.

`RuntimeModule.close()` aborts in-memory stream loops, marks still-active executions `unknown` with `runtime_closed`, then releases owned native processes through the existing facade/process manager. It does not invent a terminal outcome; a later `reconcile` reads the native Session. Concurrent and repeated close calls share one result.

## Limits and non-goals

W04B does not deliver chat/web UI, real provider credentials, Skill/MCP delivery, artifact/resource transfer, multi-user authorization, or cross-machine coordination. A real provider/model prompt is exercised only after separate live authorization. This API distinguishes a valid local receipt from a verified native/model outcome; it does not claim the latter.
