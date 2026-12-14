export interface BuiltinSkillGuide {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
}

export const BUILTIN_SKILL_GUIDES: readonly BuiltinSkillGuide[] = [
  {
    id: 'sidera-cli',
    title: 'SIDERA Agent CLI Quick Reference',
    summary: 'Operate SIDERA chats, todos, workspace directory, studio catalog, and UI focus/preview via sidera CLI.',
    content: [
      '# SIDERA CLI Guide',
      '',
      'Use `sidera --json <command>` for machine-readable structured output.',
      '',
      '## Identity & Context',
      '- `sidera status --json` / `sidera whoami --json`: inspect daemon health (`server`), caller identity (`caller.kind`, `chatId`, `roleId`, `roleName`, `directory`, `branch`, `permissionMode`, `dispatchId`, `orchestrationDepth`).',
      '- `sidera agent-context --json`: inspect machine-readable CLI specs derived directly from `CLI_COMMAND_SPECS`.',
      '- `sidera skills list --json` / `sidera skills get <sidera-cli|orchestration> [--json]`: inspect built-in CLI & orchestration guides.',
      '',
      '## Daemon Diagnostics & Owner Lifecycle',
      '- `sidera daemon status [--label <label>] [--service-dir <dir>] --json`: read-only check of supervisor/detached daemon state, health URL, PID, and log paths (permitted in `agent_session` and `plan` mode; never exposes tokens).',
      '- `sidera daemon logs [--lines <n>] [--stream both|stdout|stderr] --json`: read-only bounded tail view (max 2000 lines / 512 KiB, secret-redacted; permitted in `agent_session` and `plan` mode).',
      '- Owner-only lifecycle mutations: `sidera daemon install|uninstall|start|stop|restart` require a local human owner terminal and reject inside managed agent sessions (`403 daemon_owner_only` / exit `1`).',
      '',
      '## Chat & Progress Operations',
      '- `sidera chat current --json` / `sidera chat list [--project <path>] [--branch <name>] [--topic <label>] [--subtopic <label>] [--role <id|name>] [--status active|archived|all] [--limit <n>] --json`',
      '- `sidera chat read [--chat <id|current>] [--turns <n>] --json` / `sidera chat search <query> [--limit <n>] --json`',
      '- `sidera chat rename <title> [--chat <id|current>] [--json]` / `sidera chat summarize-title [--chat <id|current>] --json`',
      '- `sidera chat topic set [<topic>] [--clear] [--chat <id|current>] --json` / `sidera chat topic rename --to <topic> [--from <old>] [--project <absPath>] [--clear] --json`',
      '- `sidera chat subtopic set [<subtopic>] [--clear] [--chat <id|current>] --json` / `sidera chat subtopic rename --to <subtopic> [--from <old>] [--branch <gitBranch>] [--project <absPath>] [--clear] --json` (display-only; never runs `git branch -m`)',
      '- `sidera chat pin|unpin|unread [--chat <id|current>] --json`',
      '- `sidera chat note <text> [--status todo|in_progress|in_review|done] [--unread] [--chat <id|current>] --json`',
      '- `sidera chat directory set <absPath> [--chat <id|current>] [--retry-operation <uuid>] --json`',
      '- `sidera chat todo list|add|check|clear|set [--chat <id|current>] --json`',
      '- `sidera chat create --role <id|name> [--directory <absPath>] [--title <title>] [--topic <label>] [--subtopic <label>] [--parent <id|current>] [--prompt <text> | --prompt-file <path>] [--model <provider/model>] [--thinking <level>] [--permission <mode>] [--retry-operation <uuid>] --json`',
      '- `sidera chat send [<message>] [--body-file <path>] [--chat <id|current>] [--mode queue|steer|interrupt] [--retry-operation <uuid>] --json`',
      '- `sidera chat wait [--chat <id|current>] [--timeout <seconds>] --json` / `sidera chat stop [--chat <id|current>] [--retry-operation <uuid>] --json`',
      '- `sidera chat export [--chat <id|current>] [--out <filePath>] [--json]`',
      '',
      '## Managed Git Worktrees & Handoff',
      '- `sidera worktree list [--repo <absPath>] --json`: list Git worktrees and visible bound chats.',
      '- `sidera worktree create --name <slug> [--branch <branch>] [--base <ref>] [--repo <absPath>] [--path <absPath>] --json`: fail-closed isolated worktree provisioning.',
      '- `sidera worktree spawn --name <slug> [--branch <branch>] --role <id|name|current> [--title <title>] [--topic <label>] [--subtopic <label>] [--prompt <text> | --prompt-file <path>] [--no-parent] [--focus] --json`: one-way background handoff.',
      '- `sidera worktree rm <target> [--archive-chats] [--force] --json`: remove a non-main managed worktree.',
      '',
      '## Supervised Multi-Worktree Orchestration (`dispatch`)',
      '- `sidera dispatch start --title <title> [--task <taskId>] [--topic <label>] [--subtopic <label>] [--worktree new|<absPath>] [--branch <branch>] [--role <id|name|current>] (--spec <text> | --spec-file <path>) --json`',
      '- Worker callbacks: `sidera dispatch done --summary <text> [--report-file <path>] --json`, `sidera dispatch ask --question <text> --json`',
      '- Coordinator follow-up: `sidera dispatch list|show|read|reply|send|stop`',
      '',
      '## Project Task Space, Conventions, Roster & Shared Conversation Search (`task`)',
      '- `sidera task board [--project <dir>] --json` / `sidera task list [--project <dir>] [--status backlog|in_progress|needs_me|done] --json` / `sidera task get <taskId> --json`',
      '- `sidera task conventions [--project <dir>] [--branch-policy isolated_no_merge|verify_then_merge|direct_branch] [--base-branch <name>] [--branch-prefix <prefix>] [--docs <p1,p2>] [--protected <g1,g2>] [--verify-cmd <cmd1;;cmd2>] [--review-policy none|code_review|code_and_ux_review] [--manager-role <r>] [--executor-role <r>] [--designer-role <r>] [--reviewer-role <r>] [--verifier-role <r>] --json`',
      '- `sidera task create --title <t> [--category feature|bugfix|maintenance|research] [--subtopic <lane>] [--depends-on <id1,id2>] [--commit <sha>] [--verification unverified|passed|failed] [--verification-summary <text>] [--goal <md>] [--owner-role <role>] [--chat <chatId>] [--branch <b>] [--worktree <path>] [--retry-operation <uuid>] --json`',
      '- `sidera task update <taskId> [--status <s>] [--needs-me question|review|blocked|manual|null] [--subtopic <lane|null>] [--depends-on <id1,id2|null>] [--commit <sha|null>] [--verification unverified|passed|failed] [--verification-summary <text>] [--progress <summary>] [--goal <md>] [--expected-revision <n>] --json`',
      '- `sidera task blackboard [--project <dir>] [--set <md> | --append <md>] --json`',
      '- `sidera task handoff <taskId> --to-role <roleId|name> [--create-worktree --branch <b> --base <ref>] [--subtopic <lane>] [--note <msg>] [--share-current-chat] [--worktree <path>] [--retry-operation <uuid>] --json`',
      '- `sidera task share-chat [--from-chat <chatId|current>] [--turns 4,5,12 | --summary <md>] [--searchable] [--to-task <taskId> | --to-blackboard | --to-chat <chatId>] --json`',
      '- `sidera task search-shared <shareId> <query> [--limit 5] --json` / `sidera task read-shared <shareId> --turn <n> [--window 1] --json`',
      '',
      '## Studio Resource Catalog',
      '- `sidera studio role list|show|create|update`',
      '- `sidera studio skill list|create|import-dir|mount`',
      '- `sidera studio memory list|items|add|mount`',
      '- `sidera studio mcp list|probe|mount`',
      '',
      '## UI Navigation & Preview',
      '- `sidera ui open-file <path> [--lines <start[-end]>] [--chat <id|current>] --json`: preview a file in the drawer with optional highlighted lines (allowed in plan mode).',
      '- `sidera ui open-diff [--source turn|working-tree] [--layout unified|split] [--chat <id|current>] --json`: open diff comparison in drawer (allowed in plan mode).',
      '- `sidera ui open-chat <chatId> [--focus] --json`: refresh UI sidebar (or switch active view when `--focus` is set; blocked in plan mode).'
    ].join('\n')
  },
  {
    id: 'orchestration',
    title: 'SIDERA Subtask Orchestration & Worktree Protocol',
    summary: 'One-way handoff vs supervised dispatch, zero-polling coalesced wakeups, depth limits, and scope boundaries.',
    content: [
      '# SIDERA Orchestration & Worktree Protocol',
      '',
      '## 1. Choosing Between Handoff and Supervised Dispatch',
      '- **One-way Handoff (`sidera worktree spawn`)**: creates an isolated Git worktree + child/top-level (`--no-parent`) chat and fires initial instructions in the background without stealing Web UI focus (`focus=false`). Caller returns immediately and does not wait for completion.',
      '- **Supervised Dispatch (`sidera dispatch start`)**: creates an isolated worker worktree/chat with `SIDERA_DISPATCH_ID`, `SIDERA_ORCHESTRATION_DEPTH=1`, and the structured Worker Preamble, enabling `done`/`ask`/`reply`/`send`/`stop` coordination and automatic `<sidera_dispatch_wakeup>` coalescing.',
      '',
      '## 2. Zero-Polling Coordinator Loop',
      '1. Start parallel workers with `sidera dispatch start --title ... --worktree new --branch ... (--spec ... | --spec-file ...) --retry-operation <uuid> --json`.',
      '2. Immediately end your coordinator turn (`idle`). **NEVER** run `sleep`, busy loops, or `chat wait` polls against worker sessions.',
      '3. SIDERA coalesces worker completions (`done`), questions (`ask`), and abnormal turn exits (`escalated`) over a 2-second quiet window and delivers a single `<sidera_dispatch_wakeup>` message back to the coordinator session.',
      '4. On wakeup, inspect with `sidera dispatch read <dispatchId> --json`, answer pending questions with `sidera dispatch reply --id <questionId> --body "..." --json`, steer with `sidera dispatch send <dispatchId> --body "..." [--interrupt] --json`, or halt with `sidera dispatch stop <dispatchId> --json`.',
      '',
      '## 3. Worker Execution Contract',
      '- Work strictly inside your assigned worktree directory. Do not spawn sub-agents or worktrees.',
      '- Call `sidera dispatch done --summary "..." [--report-file <path>] --json` once verified, then end your turn.',
      '- Call `sidera dispatch ask --question "..." --json` when blocked, then end your turn; coordinator reply resumes your chat automatically.',
      '',
      '## 4. Topic, Subtopic & Title Organization (Manager Best Practices)',
      '- SIDERA organizes sidebar conversations into three flexible tiers: **Primary Topic (`topic`) -> Subtopic (`subtopic`) -> Chat Title (`title`)**.',
      '- **Primary Topic (`topic`)**: groups chats across all worktrees of a repository (defaults to repo name). Use `sidera chat topic rename --project <repoDir> --to "<release/initiative>"` or pass `--topic` when creating/spawning/dispatching workers.',
      '- **Subtopic (`subtopic`)**: display-only lane label (defaults to Git branch name; **never** runs `git branch -m`). Within a single worktree, assign distinct `--subtopic` values (e.g. `需求评审`, `回归测试`) to split clean parallel lanes; across multiple worktrees, pass `--subtopic` or run `sidera chat subtopic rename --branch <branch> --to "<readable lane>"` while keeping physical Git branches visible as compact badges.',
      '- **Explicit Title Lock**: Passing `--title` on `chat create` / `worktree spawn` / `dispatch start`, or running `sidera chat rename`, locks `titleSource = "explicit"` so background auto-summarization will never overwrite Manager-assigned names. When `--title` is omitted, SIDERA automatically summarizes the conversation after turns 1 and 2; call `sidera chat summarize-title` anytime to refresh on demand.',
      '',
      '## 5. Security Boundaries',
      '- **Caller Identity**: Managed agent turns authenticate exclusively via `SIDERA_CALLER_TOKEN` (with `SIDERA_URL` / `SIDERA_CLI`) or `SIDERA_SHARED_CALLER_DIR`. Never fall back to `localCliToken`.',
      '- **Cross-Session Isolation**: An `agent_session` caller may read or mutate only its own `chatId` or direct child chats (`parentChatId === caller.chatId`); workers cannot touch sibling dispatches or answer questions.',
      '- **Bounded Depth**: Orchestration depth limit `orchestrationDepth < 1` (`403 cli_orchestration_depth_exceeded`) is enforced across `chat create`, `worktree spawn` (even with `--no-parent`), and `dispatch start` before touching git/disk.',
      '- **Fail-Closed Git Worktrees**: Non-repo directories, branch conflicts, invalid `--base`, or sandbox escapes reject immediately with zero fallback to the parent working tree.',
      '- **Plan Read-Only Mode**: When effective `permissionMode === "plan"`, mutating `worktree`/`dispatch` commands return `403 cli_plan_mode_readonly` and mutating `task` commands return `403 plan_mode_readonly`; read commands (`worktree list`, `dispatch list|show|read`, `task board|list|get|search-shared|read-shared`) remain permitted.',
      '',
      '## 6. Project Task Space, Conventions, Roster & Automated Dispatch Sync (`sidera task`)',
      '- **Standard Manager Playbook**:',
      '  1. Read conventions and resolved team roster once via `"$SIDERA_CLI" task board --json` (or `"$SIDERA_CLI" task conventions --json`). Check `space.conventions.branchPolicy`, `docPaths`, `protectedPaths`, `verificationCommands`, `reviewPolicy`, and `resolvedRoster` (`executor`, `designer`, `reviewer`, `verifier`).',
      '  2. Strictly obey `branchPolicy`: when `isolated_no_merge` is set, **NEVER** checkout, commit to, or merge into `main`; run every subtask inside an isolated worktree branch.',
      '  3. Break work into tasks with `--subtopic "<lane>"` and optional `--depends-on <prereqId1,prereqId2>` via `"$SIDERA_CLI" task create`. Wait until `dependencyState.ready === true` before launching dependent subtasks.',
      '  4. Launch parallel isolated worktree workers bound to task cards via `"$SIDERA_CLI" dispatch start --task <taskId> --role <roleId> --subtopic "<lane>" --worktree new --branch <prefix><slug> --spec ... --json`. Project Collaboration Conventions are automatically injected into the Worker Preamble, the task moves to `in_progress`, and worker `dispatch done` automatically backfills `progressSummary` and Git HEAD `commitSha`.',
      '  5. **Immediately end your turn (zero polling)** after starting dispatches and wait for `<sidera_dispatch_wakeup>`.',
      '  6. On wakeup, inspect deliverables and dispatch read-only `CodeReviewer` (`plan` permission mode) and `Verifier` per `reviewPolicy`; record final verification status via `"$SIDERA_CLI" task update <taskId> --commit <sha> --verification passed|failed --verification-summary "..." --status needs_me --needs-me review --json`.',
      '- **Role Relay with On-Demand History Retrieval**: Use `sidera task handoff <taskId> --to-role <role> [--create-worktree --branch <b>] [--subtopic <lane>] --note "..." --share-current-chat --json` to pass a clean capsule (including Project Conventions) plus a secret-redacted, FTS5-indexed `shareId` snapshot. The receiving role calls `sidera task search-shared <shareId> "<keywords>" --json` and `sidera task read-shared <shareId> --turn <N> --window 1 --json` only when it needs detailed prior rationale.',
      '- **Strict Privacy Fence**: `agent_session` callers are restricted to their own project space (`403 task_project_forbidden`) and may only share their own or direct child chats and search explicitly granted, non-revoked snapshots (`403 share_access_denied`).'
    ].join('\n')
  }
];

export function listBuiltinSkillGuides(): readonly BuiltinSkillGuide[] {
  return BUILTIN_SKILL_GUIDES;
}

export function getBuiltinSkillGuide(topic: string): BuiltinSkillGuide | undefined {
  return BUILTIN_SKILL_GUIDES.find((guide) => guide.id === topic);
}
