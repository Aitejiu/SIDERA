# Runtime execution API

The `@workbench/runtime` module owns native installation registration, preparation, owned Sessions, single-turn executions, persisted execution events, approvals, and interrupt/reconcile. It does not own chat, roles, credential metadata, or web state. A headless host can start and operate an execution without importing Chat or Web.

## Composition

Call `createRuntimeModule` with a SQLite-compatible `RuntimeDatabase`, a `dataRoot`, a versioned `RuntimeSecretReader`, and a `RuntimeAuthorizer`. Apply `runtimeMigrations` (schema version 11) through the host's migration runner. Importing the module does not open a database, read a secret, probe an installation, spawn a process, or call a provider.

When persistence, `dataRoot`, a secret reader, and an authorizer are present, the module exposes a real `RuntimeExecutionGateway`. Without them, execution methods return `runtime_unavailable` / `not_implemented` instead of fabricated success. An injected gateway replaces the built-in one; the module does not wrap or reinterpret it.

All native operations are authorized by the injected `RuntimeAuthorizer`. The built-in `DenyAllRuntimeAuthorizer` denies every action. `LocalOwnerRuntimeAuthorizer` permits only `actor: 'local-owner'`. Authorization runs before secret reads, Session/process access, and approval mutation. The product server installs the local-owner policy for the loopback-only, single-owner application.

## Local runtime discovery

`GET /api/runtime-discovery` is a read-only companion to `GET /api/runtimes`. It accepts no caller-supplied search path, executable, environment, or PATH. `GET /api/runtimes` remains the registered-only list and keeps its existing shape and ids.

```ts
interface RuntimeDiscoveryResult {
  observedAt: string;
  status: 'complete' | 'partial' | 'error';
  reasonCode?: string;
  candidates: Array<{
    kind: string;
    executablePath: string; // canonical absolute path; never a runtimeId
    observedPath: string;
    source: 'path' | 'known_location' | 'mac_app_bundle' | 'login_shell';
    version: string | null; // null unless separately verified
    adapter: { status: 'available' | 'not_implemented'; reasonCode: string };
    linkedRuntimeId?: string; // only when exactly one registration owns this canonical path
  }>;
}
```

- Discovery checks absolute `PATH` entries, bounded platform/user locations, and the known macOS app-bundled Codex paths. It skips empty/relative entries, realpath aliases into a real project, non-regular files, and files the current user cannot execute (`X_OK`). A launch directory is not automatically a project: an explicit project boundary or a bounded marker (`.git`/`package.json`) enables project exclusion, while HOME and the filesystem root never do.
- It never runs a found binary to paint the list, so candidate `version` is `null`. Registration is the explicit separate action that probes a version.
- On macOS, a name not found on the host PATH can still be resolved by the bounded login-shell lookup even when a known directory or app bundle already supplied another installation. Distinct canonical paths stay selectable. Discovery does not start a login; the shell lookup only resolves fixed command names. A failed lookup reports partial results (or an error when no candidates exist).
- Discovery does not run candidate binaries, register installations, read account values or start agent sessions. A shell resolver process is not a runtime session. A candidate is not a runtime id.
- `linkedRuntimeId` is set only when exactly one registered installation has the same kind and canonical executable path. Two distinct legacy registrations of the same path stay distinct and suppress the link; nothing is merged or repointed.
- `POST /api/runtimes` accepts an absolute executable path for `opencode`, `codex`, `claude` or `pi`. Registration probes that exact installation. A same-canonical-path, same-kind upgrade updates the version and capabilities on the existing id; a failed version probe leaves the prior record intact. A different canonical executable is a distinct installation, not a silent retarget of an existing role. Discoverable OpenCode 1.x does not support this adapter’s account or execution operations; an unsupported version is not a missing login.
- Discovery does not query login status. Installed/present, adapter availability, login, and execution capability remain independent facts.

## Native account metadata

`GET /api/runtimes/:runtimeId/auth-status?providerId=...` is a bounded, selected-install status read. `providerId` is optional; when present, the response includes an auth state. It accepts no executable, shell command, search path, environment, remote URL, credential id or account value. The Runtime selects the registered installation's kind and uses only that adapter's metadata calls.

For OpenCode, the Runtime checks only the registered installation, a bounded `opencode models --standalone` catalog, and `opencode auth list --standalone`; it never starts a login or model request. `OPENCODE_DB` is not supported and is refused as `native_db_override_unsupported` for both status and preparation. The execution path uses the XDG data-root semantics: with `XDG_DATA_HOME` set it is the root passed to OpenCode, and with HOME only it is `$HOME/.local/share`; the database is `<root>/opencode/opencode.db` on the verified 2.3.2 shape. A host-injected `nativeDataDirectory` is that XDG root and takes precedence over ambient `XDG_DATA_HOME`/HOME. It never falls back to another database.

For Claude Code, status uses the selected `CLAUDE_CONFIG_DIR` profile and the official `auth status --json`, then the installed CLI's control-only `list_models` stream-json request (`--safe-mode --strict-mcp-config --tools "" --disable-slash-commands`). It never sends a user message, invokes a model, loads project instructions/MCP, or reads a credential file. Visible models come only from that response; there is no invented static fallback. `default` is folded into the model it resolves to, materializing that resolved row only when no explicit row already names it. If the selected profile directory is missing and the host supplies native auth through `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`, detection uses a temporary owned scratch profile and deletes it; the missing real profile is reported as missing, not created, and no OpenAI/Claude login is implied. An explicit preparation may initialize only that intended profile when native env auth is present. A truly absent profile without native auth remains missing plus official `claude auth login` guidance; unreadable remains distinct. Claude execution uses `-p` stream-json with `--safe-mode`, no tools, strict MCP, slash commands disabled and plan permissions, applies role instructions through `--append-system-prompt`, creates the controlled session with `--session-id`, resumes it with `--resume`, and interrupts via the native `control_request`/`interrupt`; interruption is reported only after the correlated success response, the native `error_during_execution`/`aborted_streaming` result and the owned CLI process exit; without that completion the turn fails closed. A missing session is not replaced. Resources, moves, permissions, approvals and Workbench-key mode are unsupported.

For Pi, status resolves the selected `PI_CODING_AGENT_DIR` profile (absolute, `~/...`, `$HOME/...`, or `${HOME}/...`; an ordinary relative path is rejected with `pi_agent_dir_relative` and never falls back to another profile or the default) and uses `pi auth check --provider <selected> --json --no-refresh` plus the installed CLI's RPC metadata (`get_available_models`, `set_model`, `get_available_thinking_levels`). It sends no prompt, starts no tool or model request, loads no extension/MCP/skill/context, and returns only the allowlisted provider/model/display/effort fields. The complete native model identity list is preserved; the bounded per-item work is the effort observation, not dropping models. A home-prefixed selected profile is expanded under the injected/home directory; relative paths are not resolved. Without a provider/catalog, the returned login `display` is only the executable command and `/login` appears in a separate `hint`; a known provider gets its executable `auth login <provider>` command. A missing profile remains missing and is not created by inspection.

Pi execution uses `pi --mode rpc` with extensions, MCP, skills, prompt templates, themes, context files and tools disabled and project trust ignored; role instructions are passed through `--system-prompt`, never written into the project. A Chat owns one private `--session-dir`; the first turn uses `--session-id` and later turns use the exact saved `--session` file. Before any prompt, the adapter requires the recorded session id and file to match the native `get_state`; Pi 1.5.2 silently assigns a fresh id for a missing `--session` file, so a missing transcript is rejected as `session_reconcile_not_found` with no prompt or replacement. A prompt response or abort acknowledgement alone is not terminal: success requires the native `message_end` stop reason, `agent_settled` and the owned process exit; a running stop requires the explicit abort, native settled abort and exit, otherwise it fails closed. Resources, moves, permissions, approvals and Workbench-key mode are unsupported.

For Codex, the Runtime starts an owned `codex app-server` over stdio with a minimal environment and the selected `CODEX_HOME`, initializes it, and calls `account/read` with `refreshToken:false`. Official Node-based Codex launchers use `/usr/bin/env node`; when the desktop/service PATH omits the Node installation running Workbench, registration, catalog inspection and the app-server child prepend the trusted host Node directory (`dirname(process.execPath)`) to PATH. This is the same selected executable and does not run a login shell, switch installations, copy the terminal environment or change global configuration. Native app-bundle/standalone executables keep their identities and work unchanged. No `auth.json`, keychain, password or token is read or returned. The provider list's non-secret `settings` discriminate the auth requirement: an `openai` provider uses the typed account result (an absent account guides to the quoted `codex login` command); a custom gateway with `auth.mode: none` is present without an account; a custom gateway with `auth.mode: environmentVariable` reports `present` only when its declared `envKey` is available to the owned app-server and otherwise `absent` with `reasonCode: native_provider_env_missing` and `requiredEnvKey`, with no OpenAI-login guidance. Unknown provider settings remain `unknown`. If `modelProvider/list` itself cannot be read, the provider requirement is `unknown` even when `account/read` reports `account:null`/`requiresOpenaiAuth:true`; Workbench does not infer an OpenAI login for a possibly third-party selection. Proven OpenAI settings still use the typed account fact. A native turn is prepared only when that provider auth is usable; a missing environment variable is rejected as `codex_provider_env_unavailable` before thread creation or a provider request. For a declared `envKey`, the exact named value may be reused from the host process environment or explicitly injected by the host; the full environment and shell files are never forwarded or read. If the current host did not provide it, the message says so and does not claim the user's machine has no key. The catalog prefers the live `model/list` visible entries and falls back to the selected binary's `debug models --bundled`, with each model carrying `displayName`, `defaultEffort`, supported `efforts`, and `catalogSource: live|bundled`. Hidden entries are excluded. A bundled catalog is labelled as an offline snapshot and is not an entitlement claim.

The response carries `runtimeId`, executable path/version, `checkedAt`, `nativeStore` (`ready`/`missing`/`unreadable`/`unknown`), model refs, optional `auth` (`present`/`absent`/`ambiguous`/`invalid`/`unknown`/`unsupported`, with at most a connection count), and fixed `login` guidance for a missing/invalid account; `login.display` is always an executable command and any non-command `/login` guidance is a separate `login.hint`. A missing or unreadable native store is not the same as an absent login, and status never creates another store. `present` with a count greater than one means native OpenCode credentials exist; Workbench must not guess one entry or label it as missing.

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
| `reconcileExisting(executionId)?` | Optional strict startup check for `running`/`waiting`; other states are read-only. Use only an already-managed owned original-process port; never create a process/facade/Session, read credentials, prompt, stop or wake. Terminal is read-only; an unprovable/unknown running or waiting result keeps the original identity/claim and records unknown. Late responses after close or execution replacement are discarded. |
| `executionTurnSnapshot(executionId)?` | Optional read-only native turn snapshot. Old injected gateways may omit it; callers must return a safe unsupported result. |
| `recoverExecution(executionId, { operationId, intent: 'cancel' })` | Explicit, authorized recovery of one confirmed unresolved input; at most one same-ID Native wake, then a real interrupt/terminal. |
| `moveSession(reference, directory)` | Legacy move for an owned, idle native Session; returns identity plus readback-confirmed target. |
| `moveSessionForAttempt(reference, directory, attemptId)` | Attributed move; Runtime returns confirmed/refused/unresolved according to the actual pre/post-POST phase. Legacy two-argument callers keep working. |
| `verifySessionMove({reference,attemptId,fromDirectory,targetDirectory})` | Verify only the original attempt's exact pending reservation or stored completion receipt, after authorization; returns confirmed/refused/unresolved move facts, no Session DTO or mutation. |
| `getPermissions(reference)` | Read the owned Session's ordered Native permission policy and content revision. |
| `updatePermissions(reference, request)` | Persist intent, claim the Session, update only `permissions`, read back, and report applied/busy/rejected/unknown. |

`RuntimeExecutionRequest` carries a caller-stable `operationId`, `runtimeId`, absolute `workspaceDirectory`, `input.text`, resolved settings (including `scopeId` and an explicit model), and an optional owned `nativeSessionRef`. Settings are a snapshot; later role edits do not change a running execution.

### Admission and idempotency

`start` first authorizes `execution.start`, validates the UUIDs, workspace, text, scope, and explicit model, and computes a canonical request hash. One SQLite transaction then checks the operation and active capacity and inserts the operation plus execution rows. The transaction does not span an `await`.

The native input id is generated as `msg_` plus the ascending native-compatible form; owned Session ids keep the descending form. The prompt explicitly uses `delivery: 'queue'`.

- Same `operationId` and same request hash: the original receipt is returned. Native preparation is not repeated and the prompt is not re-sent, even if the credential or role later changed.
- Same `operationId` and a different request: `rejected` with `operation_conflict`; nothing is overwritten.
- Active execution already owns the same native Session: `busy` with `session_busy`; no native input is accepted.
- Installation-wide concurrency is full: `busy` with `runtime_capacity`. The default ceiling is 4 and is configurable through `maxActiveExecutions`.
- A busy retry is admitted only by one transaction that rechecks the current operation receipt/request hash, execution binding, capacity and Session claim, then reopens and writes this retry's provisional receipt together. A stale busy observation after a committed rejection/winner only returns the current receipt and never reopens/dispatches.
- Runtime never keeps a queue. A busy caller decides whether/when to retry.

`ExecutionStartReceipt.status` is `accepted`, `busy`, `rejected`, or `unknown`. A local claim and native input intent are persisted before dispatch, but `accepted` is written only after the Native Inbox response exactly echoes the original input and Session ids. A response with a different id is `unknown` / `prompt_identity_mismatch`; the original intent is never silently replaced. `start` waits for that Inbox acceptance point. `unknown` is used when a native operation may have happened but its outcome is not yet verified; it carries the owned `nativeSessionRef` when one exists.

A resume of an owned Session can also end in a narrow, proven missing result. Only an exact OpenCode `session.get` first-read 404 with the archived `_tag: "SessionNotFoundError"`, the requested `sessionID`, and a string `message`, from the same registered installation, scope, directory, persisted old Native data store and unchanged old Session binding, before any prompt/Inbox/rebind, is `rejected` with reason `session_resume_not_found`. The actual responding managed process, not a mutable registration label, must report version `2.2.7`; the caller rechecks close/stop and original process ownership synchronously after its last await and before the settlement transaction. The new execution becomes `failed`; only that new execution's claim is released. The old Session row, reference, prior executions and events remain untouched. The same operation's `getOperation`/replay reads the persisted rejection without another native read or dispatch. A busy retry may replace only its own exact `unknown/operation_retry_pending` provisional receipt. A committed winner is read-only. Generic 404s, wrong ids, non-JSON or otherwise untrusted bodies, other statuses/timeouts/process loss, post-rebind 404s, storage-root/auth-source changes and changed Session bindings remain `unknown`/original claim. This is not a Runtime reset/new-context API.

### Session identity and rebinding

A new Session is recorded locally with a descending native-compatible id before the native create request, then read back for id, title, agent, route, location, owner, scope, snapshot, and preparation identity. A lost create response never causes a second Session: the original id stays `unverified` for explicit reconciliation.

Resuming an owned Session verifies the stored runtime/scope, the requested absolute directory, and the native owner/scope/location. A session that is still busy is rejected with `session_busy`. When the resolved route or role snapshot changed at a verified idle boundary, the runtime switches the native model and agent, patches owned metadata, reads the identity back, and only then updates the local binding. It never changes only the local row while leaving native metadata inconsistent.

Only one active execution may own a Session. `moveSession` also requires the Session to be idle; it authorizes `execution.move` with the recorded and target directories and then delegates to the existing reservation-based move transition. `moveSessionForAttempt` stores the caller attempt identity (Chat operationId) alongside Runtime's independent reservation id. A newly admitted move atomically supersedes the prior completion receipt. A successful move writes one nullable completion receipt bound to that attempt, reservation, from/target and confirmed Session directory in the same transaction as directory update/reservation release. `verifySessionMove` is a narrow move-only projection used to reconcile an indeterminate attempt: it authorizes the exact owned read before disclosing any cached fact, requires the exact pending reservation attempt or the exact stored receipt, and otherwise remains unresolved. Directory equality, same from/target, a legacy unbound row or a stale/newer attempt never confirms. It never posts a new move, starts a supporting process, returns a general Session DTO, or creates/replaces a Session; unsupported backends are rejected in the dispatcher before Native I/O.

### Events and terminal state

Events are persisted per execution with positive, gap-free sequence numbers. A native event id is unique per execution, and a durable aggregate/sequence pair is also unique; duplicate or replayed frames are ignored. Events older than the dispatch baseline are ignored so a delayed terminal from a previous turn cannot complete the new one. The baseline is the last owned message and the wall clock recorded before dispatch.

Public kinds are `status`, `reply.delta`, `reasoning.delta`, `tool.start`, `tool.update`, `tool.result`, `approval`, `usage`, `terminal`, and `unknown`. Event `data` contains only the fields needed by the public mapping; raw native responses and secret material are not included. Tool/approval/error fields pass through the runtime projection: recursive sensitive keys and values are redacted, depth/node counts and text/JSON size are bounded, and truncation/omission is explicit. Real tool ids, names, status and safe text are retained; `tool.start`/`tool.update` carry the native call name when the installed stream provides it, never a guessed name. The projection semantics are reused from SIDERA's verified public tool-trace rules (recursive redaction, bounded preview, no raw provider payload), with no Python business class copied. `nextSequence` is the last returned sequence; `hasMore` reports truncation. The page limit defaults to 100 and is capped at 500.

Terminal states are `succeeded`, `failed`, and `interrupted`. Only the first terminal writer wins. A terminal event is accepted only after the same turn's durable `started` aggregate/sequence, not merely the dispatch baseline. Reconcile and recovery apply the same route result to every assistant in the original input window: mismatch follows the existing block contract, unverified leaves the execution `unknown` with its claim retained. Recovery epoch/idle events are scoped to the current Session and the most recent accepted started/terminal; shutdown interruption is not treated as a user cancellation. The terminal event records the outcome; `observe` returns the persisted state and reason code. `unknown` means the outcome is not verified and must be resolved with `reconcile`; it is not a success.

The service waits for a parsed `server.connected` event, not merely HTTP headers, before prompting. It persists a local connected boundary before dispatch. Native `execution.started` durable aggregate/sequence is persisted, and a terminal event must share that aggregate and carry a strictly greater sequence; old, same-millisecond, foreign-Session, or missing-identity terminal events cannot end the new turn. `running` is set only by the current turn's native `execution.started`; after Inbox acceptance but before started, the state is `waiting` with `native_inbox_accepted`.

`reconcileExisting` is an optional local-host capability, not an HTTP route. It authorizes the same `execution.reconcile` action but deliberately avoids the normal `reconcile` transport fallback: it can use only an already-managed, identity-matched owned original-process port. It never creates a facade, process, Session or preparation, reads a credential, prompts, stops or wakes. A terminal execution is returned read-only. A running/waiting execution with no proven port, identity, complete window or a read failure remains the original execution/session/input/claim and is recorded `unknown`; a late response after close or execution replacement is discarded. The normal explicit `reconcile` path and its HTTP behavior are unchanged.

`reconcile` reads the owned Session and its message list:

- The original input is checked by exact id, not by whether it appears on the first message page; message pages use the native cursor.
- Every real assistant/helper message after the input is checked against the owned provider alias, model id, and variant. Any mismatch fails the execution with `route_mismatch`; a missing model remains unverified and does not fill `reportedModel`.
- A completed provider response with `finish: 'tool-calls'` is not a turn terminal. While the Session is busy, or tools may still run, the execution stays active.
- `succeeded`/`failed`/`interrupted` from a verified idle/outcome fact, or a message-level completed non-tool-calls response with an idle Session, can close the execution. A tool-calls response does not become success merely because `time.completed` exists.
- If the input is absent while the Session is idle, the execution becomes `failed` with `native_input_not_observed`.
- If the Session is still busy or the input cannot yet be confirmed, the state stays active/`unknown`.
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

### Explicit execution recovery

`recoverExecution` is separate from `reconcile` and ordinary `start`. It is the only path allowed to issue a Native prompt for an already accepted input. It authorizes `execution.recover`, requires the execution to be unresolved with an owned input, and refuses a missing/404 input, a newer user input, a non-empty Inbox, a pending approval, a changed Session/route/directory, or a missing matching live context.

Before any side effect it persists one recovery operation and claims the original execution's Session and capacity. It subscribes to the production stream and waits for a parsed `server.connected`, fixes the durable baseline, then:

- If the original execution process is still the active actor, it sends one interrupt and waits for a real terminal/idle.
- Otherwise it calls the Native prompt endpoint once with the **original input id, original accepted text, `delivery: 'queue'` and `resume: true`**. This is a deliberate, logged recovery control, not a new input: Native admission must echo the same user id/Session and must not create another user message. The real additional HTTP POST is recorded as recovery evidence.
- On the first real new `session.execution.started`, it immediately requests a Native user interrupt (`resume: false`) and waits for the new terminal and idle. A shutdown interruption or a single `aborted` step is not treated as the end of the turn.

The same recovery operation is query-only on repeat; a different operation while one is unresolved is rejected. A lost wake response does not permit another wake. An unknown recovery keeps the original ownership/claim; only a real terminal writer can release it. A resolved receipt reports the actual `succeeded`/`failed`/`interrupted` snapshot, never a fabricated success.

### Owned-Session permission policy

`getPermissions` and `updatePermissions` operate only on a Session recorded as owned by this runtime. A policy has ordered `{ action, resource, effect }` rules where `effect` is `allow`, `deny`, or `ask`; `rules: null` means no Session-level override and is distinct from an explicit empty array. `revision` is an opaque SHA-256 content fingerprint of the Session identity plus the ordered rules. It is not a catalog revision and does not claim Native cross-writer CAS.

`updatePermissions` requires a caller-stable `operationId`, the `expectedRevision` that was read, and the complete ordered `rules`. `rules: []` is the supported way to clear Session-level rules on this Native version and only becomes `applied` after an actual `[]` readback. A new `rules: null` write is rejected with `permission_clear_unsupported` before any Native access; `null` remains the honest initial "no override" representation read from Native. Before any Native call it validates bounds (at most 64 rules, 16 KiB serialized, 128-byte action, 2048-byte resource, no control characters, no unknown fields), authorizes `session.permissions.update`, persists the operation intent, and claims the Session in the same transaction as start/move. The shared claim makes execution start, move, and another permission update mutually exclusive. The Native move path itself owns the reservation claim, so direct `moveSession` callers and gateway callers share the same exclusion; `completeMove` updates the directory and releases only that same reservation's `move` claim in one transaction. An unconfirmed reservation retains its claim until verified.

The runtime then reads the full owned identity and current policy, requires an idle Session with no pending Inbox or approval, recomputes the revision, and rejects a stale `expectedRevision` without patching. It sends only the `permissions` field, reads the Session back, and requires the exact identity and target revision before reporting `applied`. A 2xx alone is never `applied`. A lost response or readback mismatch remains `unknown` and keeps the claim; the same operation only replays the stored result and never PATCHes twice. A different payload on the same operation, or a concurrent Session claim, returns `rejected`/`busy` with no Native write. Dispatch is fenced by a persisted phase/sender/target record; an operation whose original sender may still be in flight is never released merely because its target policy is observed. `applied`, `rejected`, and `busy` receipts are terminal and cannot be overwritten by a late transport error. Native errors are exposed only as safe reason classes.

Changing the policy does not alter a running execution's request snapshot. Always reply to a real pending request with `replyApproval`; do not synthesize approvals or use allow-all rules.

### Requested and reported model

### Native turn snapshot

`executionTurnSnapshot` is optional on the gateway so existing injected gateways remain compatible. It authorizes the explicit `execution.turn-snapshot` action and uses only persisted execution/runtime/scope/preparation/nativeSession/nativeInput facts. `running`/`waiting` returns `pending`; `preparing`/`unknown`, missing native input/preparation/session, changed directory, pending move/claim, no original managed process, failed identity/idle checks, and closed runtime return fixed safe `unavailable` reasons. A non-2.2.7 or missing internal adapter returns `unsupported`. It never reconciles, prompts, spawns, or uses another preparation candidate.

A ready read verifies the actual `/api/info` version/PID and the owned Session id/owner/scope/location plus the exact original user message and `idle >= input.createdAt`, then sends exactly one `GET /api/session/{id}/diff?from=<nativeInputId>` with no `to` or location. The body is capped at 512 KiB before JSON parsing; the result is strictly projected to safe relative `FileDiff.Info` fields, redacted before truncation, capped at 64 files/32 KiB per patch/256 KiB total, and returned as `{executionId, source:'native-turn-snapshot', status:'ready', observedAt, files, more, truncated}`. Empty/sensitive/binary/untracked or invalid patches are omitted or unknown, never filled with zero or treated as no change. A late close, ownership/claim/move/directory/process-generation change discards the result. No Native ID, cwd, headers, env, credential or raw error is returned.

`ExecutionSnapshot.requestedModel` is the effective explicit model, including `thinking.variant ?? model.variant`. `reportedModel` is filled only after a real assistant/message observation. The runtime verifies every observed assistant/helper message against the owned preparation alias and the requested model id; a reported variant must also match when present. Claude/Pi may report a model without echoing an effort; that missing effort is not invented, while an explicitly different variant still fails. Any model mismatch fails with `route_mismatch`; a missing observation leaves `reportedModel` absent. It is never copied from the request as a pretend observation.

## Model metadata inspection

`RuntimeModule.models.inspect` is the explicit W07 A1 metadata query. It shares the Runtime's owned process manager, lease, authorizer and close responsibility, but never creates a Session, preparation, agent, prompt, Inbox entry or permission request.

```ts
models.inspect({
  runtimeId,
  workspaceDirectory,
  scopeId,
  providerId?, credentialId?, modelId?, variant?
}): Promise<RuntimeModelInspection>
```

- `workspaceDirectory` must be an absolute accessible directory; `scopeId` is an authorized settings scope, not a chat/Task.
- `credentialId` requires `providerId`; `modelId` requires `providerId`; `variant` requires `modelId`.
- Without provider/model, the isolated metadata context is observed without reading any credential. A selected credential is authorized first (`model.inspect`) and read only through the injected SecretReader with purpose `credential-check`; its value may enter the child environment only. The selected `credentialId` and version are part of the inspection process identity, so two refs with the same version cannot share a child/env; an identical ref/version may share the owned metadata lease.
- The result is `{contractVersion, runtimeId, checkedAt, status, providers, models, selection?}`. `status` is `observed`, `unconfirmed` or `unsupported` and does not claim provider authentication or inference success. Providers expose `providerId`, optional `canonicalProviderId`, `name`, `activation`; models expose `providerId`, `modelId`, `name`, `variants`, `enabled`, `nativeStatus`. Generated owned aliases are not projected as canonical choices.
- A requested model yields `selection.status` `matched`, `mismatch` or `unverified` with a safe reason. Matching requires an observed selected-provider identity and canonical evidence; a missing canonical is `unverified`, a conflicting canonical is `mismatch`, and the requested provider id is never used to fill absent Native evidence. Absent variant evidence is not falsely matched.
- A selected model is re-read within the existing metadata timeout/poll interval when the first snapshot is empty or incomplete. A cold empty snapshot may converge to matched; expiry is `unverified`/`unconfirmed`, not a fabricated `mismatch`. Anonymous directory reads return the observed snapshot and do not claim a complete model market.
- The implementation uses the existing RuntimeProcessManager/lease and isolated inspection config. It never uses `nativeSessions.prepare` as a substitute, never starts a Session, and never writes a Chat/Role/Runtime-config. `module.close()` waits for accepted inspections and releases owned children.

Product route: `POST /api/runtimes/:runtimeId/model-inspection` with the same non-secret context. No public secret read route exists.

## W08 A1/A2 shared resource ABI and native delivery

`@workbench/runtime` exports the pure `resource-content` ABI used by Catalog and future headless hosts:

- `validateSkillPackage(input)` accepts `workbench-skill-v1` snapshots, enforces the 128-file/256KiB/2MiB/path/frontmatter limits, supports utf8 and strict base64 auxiliary files, preserves bytes, and returns a deterministic manifest plus `packageHash`.
- `validateMcpDefinition(input)` accepts strict `workbench-mcp-v1` stdio or http definitions, literal/secret values, bounded command arrays (a PATH-resolved name or explicit path with `shell=false`), safe URLs/headers and target environment names other than the Runtime source/model namespaces (`WORKBENCH_MCP_SECRET_*`, `WORKBENCH_MCP_SLOT_*`, `WORKBENCH_OPENCODE_MODEL_KEY`); it rejects unknown fields, and returns a server-computed digest plus referenced credential IDs. Stdio environment literals pass through unchanged, including `{env:...}`; only HTTP URL/header literals that Native interprets reject interpolation. Declared target names are descriptor-to-target data and do not inherit undeclared parent variables.
- `SkillPin`/`McpPin` carry `resourceId`, `revision` and `digest`; MCP also carries non-secret `credentialIds`/`enabled`. Legacy `path`/`packageHash`/`configurationHash` fields are compatibility hints, not trusted identities.
- `RuntimeResourceReader` is the host-injected versioned reader contract. `prepare` requires it when any Skill/MCP pin is present, authorizes once with the captured roleRevision and exact refs, then reads exact refs before any secret read or process spawn. The Catalog composition adapter maps this to `readResourcePackage` with `action:'execute'`, the captured role revision and exact resource ref. Runtime does not read Catalog tables or paths.

### Resource preparation

`RuntimePreparationRequest.settings` may now carry Skill/MCP pins. The exact selection is validated (resourceId/revision/digest, scope/roleRevision, no legacy-only pins, no duplicates), read through the injected reader, revalidated with the same ABI, and compared with the pin digest. Skill assets are copied byte-for-byte except the delivered `SKILL.md` frontmatter `name` (stable `owned-skill-<hex>`), and the delivered Skill tree is committed read-only (`0400` files, `0500` directories; no exec). MCP stdio commands get an absolute Node + owned launcher + non-secret descriptor; HTTP uses the verified remote shape with `oauth:false`. Disabled MCPs are delivered `disabled:true`, never read a secret and never get an allow policy. Enabled MCP secrets are read with purpose `mcp`, captured roleRevision and exact resourceRef; the actual credential version is part of the snapshot and never enters a DTO, config file, descriptor, argv or database row.

The selected model credential remains exactly one; a non-empty resource snapshot includes `workspaceDirectory`, the resource delivery ABI version, refs/digests and actual model/MCP credential versions. Empty resource selections preserve the previous model-only identity and no reader is required. The Native process gets an owned config with `skills`/`mcp.servers` and exact `skill.use`/`mcp.use` allow entries after deny-all; the effective config graph and live metadata are checked, including the exact non-secret MCP transport/command/descriptor digest/cwd/URL/header-key mapping and rejection of a foreign MCP inventory server. `OPENCODE_CONFIG_PROJECT_DISABLE=1` is set internally on the owned process after the I0 synthetic probe; project/global CLI files cannot supply unselected resources. The wrapper environment keeps only the base allowlist plus controlled source slots; `NODE_OPTIONS`/`LD_PRELOAD`/`LD_LIBRARY_PATH` are empty by default, while explicit target values remain descriptor-to-target data.

For stdio MCP, the production `mcp-stdio-launcher` is a self-contained Node builtins entry compiled beside the Runtime. It preserves stdin/stdout, drains the target's tail frame before exit, keeps stderr discarded, and performs bounded EOF/signal/stdio-error SIGTERM→SIGKILL cleanup based on actual target close. Its launch record is bound to the owner Native PID/start identity and kept in a generation-specific file; a successor Native for the same snapshot cannot be consumed by an older cleanup. The Runtime writes the descriptor and passes its actual encoded byte size with the digest; the launcher opens the same file, bounded-reads exactly that size, and checks length and digest before spawn. No second guessed command/env byte ceiling is applied. A managed Native exit is not assumed to mean the MCP target exited: the process manager reads only launch-state records matching the owned Native PID/start generation, verifies target/wrapper PID/start identity before every control and while waiting, and closes remaining owned descendants; missing identity or an unconfirmed exit is `resource_release_unknown`, not a successful close. The same snapshot reuses an existing identical Native config rather than truncating/rewriting a live file; a differing file is a conflict.

`RuntimePreparation` may include a non-secret `resources` summary and `nativeSessions.getPreparationResources(preparationId)` returns the stored snapshot augmented with live metadata from the still-managed owned process. Each resource carries `observed` separately from `verified`: a policy-omitted disabled inventory entry is `not_reported`/`observed:false`, not a claim that Native returned `disabled` or `connected`. A Native exit during the GET metadata await re-checks the managed process before projection. It never reads a reader/vault, spawns, reconnects or returns cached connected status after the process is dead. The thin route is `GET /api/preparations/:preparationId/resources` with action `preparation.resources.get`; zero-resource/legacy preparations return an empty resource list, closed/dead preparations return `unavailable`, and live status is `ready`/`unverified`. MCP tools remain unsupported and are not inferred from MCP resources.

## Local HTTP mapping

The product maps the gateway to thin same-origin routes. The server validates request shape and forwards; it does not keep execution state or read native internals.

| Operation | Route |
| --- | --- |
| local discovery | `GET /api/runtime-discovery` |
| native account status | `GET /api/runtimes/:runtimeId/auth-status?providerId=...` |
| start | `POST /api/runtimes/:runtimeId/executions` |
| model metadata inspection | `POST /api/runtimes/:runtimeId/model-inspection` |
| preparation resources | `GET /api/preparations/:preparationId/resources` |
| permissions read | `GET /api/runtimes/:runtimeId/sessions/:sessionId/permissions` |
| permissions update | `PUT /api/runtimes/:runtimeId/sessions/:sessionId/permissions` |
| getOperation | `GET /api/operations/:operationId` |
| observe | `GET /api/executions/:executionId` |
| events | `GET /api/executions/:executionId/events?afterSequence=N&limit=N` |
| interrupt | `POST /api/executions/:executionId/interrupt` |
| approval reply | `POST /api/executions/:executionId/approvals/:requestId/reply` |
| reconcile | `POST /api/executions/:executionId/reconcile` |
| turn snapshot (Chat-scoped) | `GET /api/chats/:chatId/executions/:executionId/turn-snapshot` |
| move | `POST /api/runtimes/:runtimeId/sessions/:sessionId/move` |

For an existing Claude Chat, a follow-up uses the same opaque session id and the role's current model/effort; a stopped turn must complete through the native interrupt result, not a local boolean. Start accepts `operationId`, `workspaceDirectory`, `input.text`, resolved `settings` (including optional `authSource: 'native_current'`), and optional `nativeSessionRef`. For native-current OpenCode preparation, the Runtime authorizes the exact resources/model, skips the model SecretReader, uses the native canonical provider in `model` and `agents[agentId].model`, and still reads only the separately scoped MCP secrets. Legacy `credentialIds` preparation retains the provider alias + SecretReader path. For Codex native-current preparation, the Runtime authorizes the exact model/workspace, validates the selected installation's visible model and per-model effort, rejects unsupported skills/MCP/move/permissions, and owns one app-server thread per Chat. Each turn starts a fresh owned app-server, resumes that opaque thread, applies the role instructions/model/effort, streams assistant/reasoning deltas, and maps `turn/interrupt` to the existing execution interrupt. A missing thread is reported; it is never silently replaced with a new thread. Interrupt and approval carry a caller-stable `operationId`. Reconciliation and move are POST bodies as well; a JSON content type is required by the product's local write guard even when the body is `{}`.

Authorization for observing account metadata (`native.status`) is separate from authorization for planning the official login (`native.login`). Checking the installation never opens login. Only an explicit `POST /api/runtimes/:runtimeId/login` may ask the host for the interactive handoff. `opened` is not evidence of a signed-in account; poll only on an explicit user recheck.

A status response may include `loginAction` when the adapter has official login guidance and the account is absent/invalid, or when a supported adapter's selected native profile store is missing and has not been initialized. Unknown, unreadable or overridden stores do not launch. `loginAction.available` is true only when the server host can actually start the adapter's official interactive login in a dedicated foreground terminal. The standard source-install `runCli` explicitly installs that capability; a plain embedded `createWorkbenchApp` defaults to unavailable and never takes over the embedding host's TTY. Embedded hosts may supply an explicit launcher. The foreground terminal hosts one wizard at a time across installations/providers; a second request is `busy`. A terminal Ctrl-C while a wizard is active cancels that wizard and leaves the HTTP host serving; when idle it shuts the host down. Normal SIGTERM/close terminates and reaps the owned wizard. `POST /api/runtimes/:runtimeId/login` with an optional `{ providerId }` is the explicit user action. The server re-resolves the registered installation/profile/provider and builds the command itself; the browser never supplies an executable, arguments, environment, directory or shell text. The action returns `opened`, `busy`, `unavailable`, `not_needed` or `unsupported` and never promotes the account to present. For an eligible login action, a host policy that denies `native.login` is a 403 even when no foreground terminal is available; an authorized no-TTY host returns `unavailable` with the scoped copy command. Ineligible actions keep their `not_needed`/`unsupported` outcomes and do not spawn. `opened` means the process started in the foreground host terminal, not that authentication succeeded; the client must perform a separate status recheck. For an unavailable host, the response carries the same exact shell-quoted `display` (and any separate `hint`) for the user to copy and run in another terminal. The display binds the selected non-secret native profile scope (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR` or `XDG_DATA_HOME`) so a command run in another terminal does not silently log into the default account; credential values are never included. Already-present, unknown, denied and custom-provider-env-only states do not launch. Only one active action is allowed for a runtime/provider selection.

The product runtime is loopback-only. Writes require a loopback socket peer, a loopback Host, a same-origin loopback Origin when provided, and JSON content. This is not a multi-user authorization system.

## Persistence and closed behavior

Migration `0004` adds `runtime_executions`, `runtime_execution_events`, `runtime_execution_approvals`, an active-Session unique index, and an active-runtime index. Migration `0005` adds the persistent active-claim flag, current-turn durable baseline aggregate, and exclusive Session claims shared by execution and move admission. Migration `0006` adds permission-operation intents/receipts; permission updates use the same Session claim namespace with kind `permission`. Migration `0007` adds permission dispatch phases/sender/target evidence and execution-recovery operations, and conservatively restores ownership for a single unresolved `unknown/runtime_closed` execution per Session. Migration `0008` adds the current turn's durable `started` aggregate/sequence; a terminal must be strictly after that started boundary. Migration `0009` adds the nullable non-secret preparation resource snapshot; old rows remain empty. Migration `0010` adds nullable auth-source provenance. Migration `0011` adds a nullable move-attempt identity to the existing reservation and a nullable last-confirmed move receipt to the owning Session row; no backfill or inference is performed for old rows. `runtime_operations` remains the stable start-receipt identity. The server applies migrations and injects the database; it does not query these tables.

`RuntimeModule.close()` aborts in-memory stream loops, marks only this facade's still-active executions `unknown` with `runtime_closed`, retains their unresolved ownership/claims for reconcile or explicit recovery, then releases owned native processes through the existing facade/process manager. It does not invent a terminal outcome. A later read/reconcile/permissions call may select a live managed process whose runtime, scope, snapshot, agent, model and workspace exactly match the owned Session; it still verifies the original Session id and recorded identity and never spawns implicitly from the read path. If no matching live context exists, the call reports structured unavailable rather than inventing a Session or outcome. Concurrent and repeated close calls share one result.

## Limits and non-goals

W04B/A2 does not deliver chat/web UI, real provider credentials, real provider inference, S3 execution-time enforcement, multi-user authorization, or cross-machine coordination. A2 resource delivery is provider-free; it does not claim real Key/Provider auth, human experience or OS sandboxing. A real provider/model prompt is exercised only after separate live authorization. This API distinguishes a valid local receipt from a verified native/model outcome; it does not claim the latter.
