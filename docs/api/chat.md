# Chat queue API

`@workbench/chat` owns persistent chats, ordered inputs, queue pause/resume, chat-level model/thinking overrides, and user-visible records. It consumes public Catalog and Runtime interfaces; it never imports their stores, starts a native process, or exposes a second execution kernel.

## Public service

UUIDs are stable. Inputs use a caller-stable `inputId`; the same id and payload returns `duplicate`, while the same id with different content is a conflict. `submit` persists an accepted input and returns before a model reply. A message may include ordered `attachmentIds` and `projectRefs` in addition to (or instead of) text; the selection itself is part of the replay identity, while the pure-text hash remains `{kind,text}`.

- `create({roleId, title?, directory?})` validates the role through Catalog and does not start Runtime. `directory` is optional, absolute and accessible.
- `read`, `list({includeArchived?})`, `rename`, `archive`. Archiving an active chat requires no current input; pending inputs are preserved and the queue is paused.
- `stageAttachment`, `readAttachment`, `submit`, `inputs`, `readInput`, `projectContext`, `editPending`, `withdraw`, `retry`. Editing/withdrawal use `expectedRevision` and only work before a pending input is claimed. An edit without `projectRefs` preserves the accepted selection; an explicit `[]` removes it. `retry` creates a new input with the original immutable snapshots and does not reset the old receipt or re-read the current files.
- `stop` first pauses the queue, then interrupts only the execution associated with the stop's original target input/execution. A start already in flight is held and interrupted after its accepted execution is known; the target is never rebound to a later input. If the original target was rejected before Runtime was called (it has no operation id), or its original start/getOperation returns a definitive `busy` (zero Native acceptance) or `rejected`, the stop converges as `stopped` with `reasonCode: target_not_started` without claiming a Native interrupt. A busy input returns to pending with its real operation retained; a fresh admission does not inherit the old resume permission. Start/getOperation facts are applied only while the persisted current chat/input and captured operation still match that admission; a stale result from another facade cannot alter a newer claim. Replaying a terminal stop returns its saved receipt without pausing anything; replaying a non-terminal one only continues the original target.
- `resumeQueue` clears the pause flag and records permission to continue after the current input reaches its real terminal state, including while that input is still preparing. It does not cancel an already persisted stop, create a second execution, or fabricate a stopped receipt.
- `updateSettings({expectedRevision, model?, thinking?})` stores chat overrides. Omitted fields keep their value; `null` follows the role again.
- `records(chatId, afterSequence?, limit?)` reads persisted records with a stable per-chat cursor. Runtime events are projected from public Runtime event pages and deduplicated by `(executionId, sequence)`.
- `reconcile` asks Runtime for the current execution snapshot and advances Chat state while the module is open. If Chat closes during either segment, the public wait ends with the existing structured `chat_closed` result; late Runtime work still performs no Chat DB access.
- A Runtime `interrupt` that returns `stopped` is a real execution terminal, but the Chat stop control stays non-terminal until the projected event tail reaches the observed `lastEventSequence`. Replay during that window returns the still-accepted receipt and does not interrupt again; the observer then finishes the input and converges the control. If a previous bounded-unknown check had stopped scheduling that same original target, the real `stopped` fact grants it one new bounded observation chance without requiring resume/reconcile.

Attachment uploads use the exact chat-scoped octet-stream route and remain under the local peer/Host/Origin guard; other writes still require JSON. The HTTP `text` field must be a JSON string on submit and edit; a missing, `null`, numeric, or object value is rejected. An explicit empty string is valid only together with at least one project reference or attachment. `attachmentIds` reference completed uploads in the same chat (maximum 10 per input, no duplicate ids). Uploads are capped at 100 MiB each; text attachments share the 256 KiB selected-content limit with project refs, and PNG dispatch is capped at 8 MiB per input. The stored `ChatInputView.attachments` contains metadata only. PNG delivery is supported by the Pi adapter only when the selected native model reports `image` input. A submit/edit with PNG resolves the same selected runtime/model capability before the input row is created; unsupported or unknown capability returns `attachment_image_unsupported` with zero input and leaves the draft intact. If the model changes after admission, the existing dispatch-time gate still prevents a prompt. Uploads are staged with a caller-stable `clientUploadId`; the same id and bytes returns the original receipt, different bytes are a conflict. The first supported content is UTF-8 `.txt`/`.md`; the full text (not the filename) enters the prompt, subject to the shared 256 KiB selected-content and 100000 UTF-16-unit limits. Unsupported/binary/oversized attachments reject before an input is created. `projectRefs` entries are `{relativePath, lineStart?, lineEnd?}`. Line numbers are 1-based and inclusive; provide both or neither for the whole file. Each input allows at most 20 refs, each source file at most 2 MiB, and selected text at most 256 KiB in total; the final prompt (message, markers, and selections) must stay within Runtime's 100000 UTF-16-unit limit. Over-limit, out-of-range, non-UTF-8, non-regular, symlinked, or unauthorized selections reject before an input is created. Resolution is limited to the intersection of the host-authorized project root and the chat directory; roots are fixed at service startup and a later link replacement cannot expand authorization; `projectContext(chatId)` reports only whether that chat is authorized. The stored view exposes path, lines, selected byte count, and SHA-256, never the source file or host root.

`directory_command` is the ordered `/cd` control. Only a standalone single-line `/cd` followed by one path is accepted: one unquoted token or one matching single/double-quoted whole argument. Absolute paths, relative paths resolved against the current chat directory (or configured default) at execution time, and local-owner `~`/`~/...` are supported. There is no shell, variable/glob/substitution expansion, filesystem listing, or new project root. Malformed/bare commands, attachments and project references are rejected before any input row or cwd change; ordinary `message` text that merely contains `/cd` remains a model message. A valid command is persisted with the normal input id/revision/order and is executed only at the queue head.

A command with no associated native Session atomically records from/to and updates the initial chat directory without calling Runtime, preparing, creating a Session, or prompting a model. A chat with execution history but a missing Session reference is not treated as a new chat and is rejected as `directory_session_missing`. With an owned Session, Chat requires the exact original `nativeSessionRef`, calls the existing authorized idle Session move, and accepts success only from the move receipt's readback-confirmed same Session identity and target directory. It does not issue a second general-purpose Session read. Definitive/busy failures keep the old directory and pause following inputs. An indeterminate move is recorded with its original input/session/from/target and pauses the queue; later `reconcile` performs only a move-scoped `verifySessionMove` against that original from/target/reservation, never a blind mutating retry, generic Session read, or replacement Session. A confirmed target updates the directory and settles the command but leaves the queue paused until explicit `resumeQueue`.

Editing or withdrawing a pending directory command keeps later inputs paused until explicit resume; withdraw never resumes automatically. Replaying the same input id/payload does not re-resolve a relative path or move again. For a `directory_command`, `operationId` is the Chat-owned control id, not a Runtime execution operation. A directory move that was in flight when the module closed is confirmed by readback after reopen and also stays paused until resume.

## HTTP

All write routes use the existing loopback peer/Host/Origin/JSON guard and map errors to structured 400/404/409/501/503 responses.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/chats` | create |
| GET | `/api/chats?includeArchived=1` | list |
| GET | `/api/chats/:chatId` | read |
| PATCH | `/api/chats/:chatId` | rename with `expectedRevision` |
| POST | `/api/chats/:chatId/archive` | archive with `expectedRevision` |
| POST | `/api/chats/:chatId/attachments` | raw `application/octet-stream` upload with `X-Client-Upload-Id`/`X-Filename` |
| GET | `/api/chats/:chatId/attachments?clientUploadId=...` | staged receipt for this chat/upload id |
| POST | `/api/chats/:chatId/inputs` | submit `{inputId,kind,text,projectRefs?,attachmentIds?}` |
| GET | `/api/chats/:chatId/inputs` | input list |
| GET | `/api/chats/:chatId/inputs/:inputId` | read input |
| GET | `/api/chats/:chatId/project-context` | whether this chat has project read authorization |
| PATCH | `/api/chats/:chatId/inputs/:inputId` | edit pending `{expectedRevision,text,projectRefs?,attachmentIds?}` |
| POST | `/api/chats/:chatId/inputs/:inputId/withdraw` | withdraw pending |
| POST | `/api/chats/:chatId/inputs/:inputId/retry` | new retry attempt |
| POST | `/api/chats/:chatId/stop` | pause and stop current |
| POST | `/api/chats/:chatId/resume` | allow queue dispatch again |
| GET/PUT | `/api/chats/:chatId/settings` | read/update overrides |
| GET | `/api/chats/:chatId/records` | cursor history |
| POST | `/api/chats/:chatId/reconcile` | reconcile current execution |
| GET | `/api/chats/:chatId/events` | SSE records, supports `after`/`Last-Event-ID` |

SSE subscribes before reading history, buffers records that arrive while history pages are being read, then flushes them in sequence order with dedupe; disconnect only removes the observer. Chat close cancels observers and releases Chat-owned HTTP waits before Runtime/DB shutdown, and late callbacks perform no Chat DB access.
