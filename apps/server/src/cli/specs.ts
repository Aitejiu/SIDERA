import { listBuiltinSkillGuides } from './skills-guides.js';

export type CliFlagType = 'string' | 'number' | 'boolean';

export interface CliFlagSpec {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly type: CliFlagType;
  readonly valueHint?: string;
  readonly required?: boolean;
  readonly enumValues?: readonly string[];
  readonly description: string;
}

export interface CliPositionalSpec {
  readonly name: string;
  readonly required?: boolean;
  readonly description: string;
}

export interface CliCommandSpec {
  readonly command: string;
  readonly aliases?: readonly string[];
  readonly summary: string;
  readonly usage: string;
  readonly positionals: readonly CliPositionalSpec[];
  readonly examples: readonly string[];
  readonly safetyNotes: readonly string[];
  readonly mutating: boolean;
  readonly planAllowed: boolean;
  readonly ownerOnly?: boolean;
  readonly studioAuthorityRequired?: boolean;
  readonly flags: readonly CliFlagSpec[];
}

export const GLOBAL_FLAGS: readonly CliFlagSpec[] = [
  { name: '--json', type: 'boolean', description: 'Output machine-readable JSON.' },
  {
    name: '--data-dir',
    type: 'string',
    valueHint: '<path>',
    description: 'SIDERA data directory containing runtime-endpoint.json.'
  },
  {
    name: '--url',
    aliases: ['--base-url'],
    type: 'string',
    valueHint: '<url>',
    description: 'Loopback SIDERA daemon URL override.'
  },
  {
    name: '--chat',
    type: 'string',
    valueHint: '<uuid|current>',
    description: 'Target chat UUID or "current" (agent_session defaults to caller chatId).'
  },
  { name: '--help', aliases: ['-h'], type: 'boolean', description: 'Show help text for the command.' },
  { name: '--version', type: 'boolean', description: 'Show SIDERA CLI version.' }
];

const PERMISSION_MODES = ['full-access', 'auto', 'accept-edits', 'plan', 'inherit'] as const;
const ROLE_PRESET_IDS = ['manager', 'coder', 'designer', 'reviewer', 'qa', 'assistant'] as const;

export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
  {
    command: 'serve',
    summary: 'Start the SIDERA server daemon (default when invoked with no subcommand).',
    usage: 'sidera serve [--port <n>] [--host <loopback|ip>] [--remote] [--hub-url <url>] [--enroll-token <token>] [--data-dir <path>]',
    positionals: [],
    examples: ['sidera serve --port 4519 --host 127.0.0.1', 'sidera serve --port 0 --data-dir /tmp/sidera'],
    safetyNotes: ['Host must be loopback (localhost, 127/8, or ::1) unless --remote or SIDERA_REMOTE_ACCESS=1 is set.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--port', type: 'number', valueHint: '<n>', description: 'TCP port to listen on (0..65535).' },
      { name: '--host', type: 'string', valueHint: '<loopback|ip>', description: 'Bind host override (loopback by default; IPv4/IPv6 literal with --remote).' },
      { name: '--remote', type: 'boolean', description: 'Enable remote device pairing access and allow wildcard or IPv4/IPv6 literal binds.' },
      { name: '--hub-url', type: 'string', valueHint: '<url>', description: 'Optional federation Hub HTTP(S) base URL for automatic uplink connection.' },
      { name: '--enroll-token', type: 'string', valueHint: '<token>', description: 'Optional one-time enrollment token used with --hub-url on initial registration.' }
    ]
  },
  {
    command: 'status',
    summary: 'Show SIDERA daemon health, caller identity, role, directory, and branch.',
    usage: 'sidera status [--json]',
    positionals: [],
    examples: ['sidera status --json'],
    safetyNotes: ['Never outputs localCliToken or credentials.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'whoami',
    summary: 'Alias for `status` focused on caller mode, chatId, roleId, and permissionMode.',
    usage: 'sidera whoami [--json]',
    positionals: [],
    examples: ['sidera whoami --json'],
    safetyNotes: ['Safe read-only identity check in any permissionMode.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'agent-context',
    summary: 'Inspect machine-readable CLI specs, permissions, caller context, and guides.',
    usage: 'sidera agent-context [--json]',
    positionals: [],
    examples: ['sidera agent-context --json'],
    safetyNotes: ['Derived directly from CLI_COMMAND_SPECS.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'skills list',
    summary: 'List built-in SIDERA CLI and orchestration usage guides.',
    usage: 'sidera skills list [--json]',
    positionals: [],
    examples: ['sidera skills list --json'],
    safetyNotes: ['Catalog skill resources live under `sidera studio skill ...`.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'skills get',
    aliases: ['skills guides'],
    summary: 'Read a built-in Markdown guide by topic id (sidera-cli | orchestration).',
    usage: 'sidera skills get <sidera-cli|orchestration> [--json]',
    positionals: [{ name: 'topic', required: false, description: 'Built-in guide topic ID.' }],
    examples: ['sidera skills get sidera-cli', 'sidera skills get orchestration --json'],
    safetyNotes: ['Permitted offline/online and in plan mode.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--topic', type: 'string', valueHint: '<id>', description: 'Topic id compatibility flag.' }
    ]
  },
  {
    command: 'daemon status',
    summary: 'Inspect SIDERA daemon runtime status, supervisor descriptor, PID, and loopback health.',
    usage: 'sidera daemon status [--label <label>] [--service-dir <dir>] [--json]',
    positionals: [],
    examples: ['sidera daemon status --json'],
    safetyNotes: [
      'Read-only diagnostic; permitted in agent_session and plan mode.',
      'Never outputs localCliToken or credentials.'
    ],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--label', type: 'string', valueHint: '<label>', description: 'Service label override (default com.sidera.daemon).' },
      { name: '--service-dir', type: 'string', valueHint: '<dir>', description: 'Override LaunchAgents / systemd user service directory.' }
    ]
  },
  {
    command: 'daemon install',
    summary: 'Install SIDERA OS user-service descriptor (LaunchAgent or systemd --user) and optionally start it.',
    usage: 'sidera daemon install [--port <n>] [--host <loopback>] [--label <label>] [--service-dir <dir>] [--no-start] [--json]',
    positionals: [],
    examples: [
      'sidera daemon install --json',
      'sidera daemon install --port 4519 --host 127.0.0.1 --no-start --json'
    ],
    safetyNotes: [
      'Owner-only lifecycle mutation; rejected inside managed agent sessions (daemon_owner_only).',
      'Host must be loopback; credentials are never persisted into service descriptors.'
    ],
    mutating: true,
    planAllowed: false,
    ownerOnly: true,
    flags: [
      { name: '--port', type: 'number', valueHint: '<n>', description: 'Listening TCP port (0..65535, default 4519).' },
      { name: '--host', type: 'string', valueHint: '<loopback>', description: 'Loopback host override (default 127.0.0.1).' },
      { name: '--label', type: 'string', valueHint: '<label>', description: 'Reverse-DNS service label (default com.sidera.daemon).' },
      { name: '--service-dir', type: 'string', valueHint: '<dir>', description: 'Override LaunchAgents / systemd user service directory.' },
      { name: '--no-start', type: 'boolean', description: 'Install descriptor for login autostart without starting immediately.' }
    ]
  },
  {
    command: 'daemon uninstall',
    summary: 'Stop and remove the SIDERA OS user-service descriptor.',
    usage: 'sidera daemon uninstall [--label <label>] [--service-dir <dir>] [--json]',
    positionals: [],
    examples: ['sidera daemon uninstall --json'],
    safetyNotes: ['Owner-only lifecycle mutation; rejected inside managed agent sessions (daemon_owner_only).'],
    mutating: true,
    planAllowed: false,
    ownerOnly: true,
    flags: [
      { name: '--label', type: 'string', valueHint: '<label>', description: 'Service label override (default com.sidera.daemon).' },
      { name: '--service-dir', type: 'string', valueHint: '<dir>', description: 'Override LaunchAgents / systemd user service directory.' }
    ]
  },
  {
    command: 'daemon start',
    summary: 'Start the SIDERA daemon via OS supervisor or detached background process.',
    usage: 'sidera daemon start [--port <n>] [--host <loopback>] [--mode auto|supervisor|detached] [--label <label>] [--service-dir <dir>] [--timeout <sec>] [--json]',
    positionals: [],
    examples: [
      'sidera daemon start --json',
      'sidera daemon start --mode detached --port 0 --data-dir /tmp/sidera-dev --json'
    ],
    safetyNotes: [
      'Owner-only lifecycle mutation; rejected inside managed agent sessions (daemon_owner_only).',
      'Waits for runtime-endpoint.json and GET /api/health readiness in detached mode.'
    ],
    mutating: true,
    planAllowed: false,
    ownerOnly: true,
    flags: [
      { name: '--port', type: 'number', valueHint: '<n>', description: 'Listening TCP port (0..65535, default 4519).' },
      { name: '--host', type: 'string', valueHint: '<loopback>', description: 'Loopback host override (default 127.0.0.1).' },
      {
        name: '--mode',
        type: 'string',
        valueHint: '<auto|supervisor|detached>',
        enumValues: ['auto', 'supervisor', 'detached'],
        description: 'Startup mode (default auto).'
      },
      { name: '--label', type: 'string', valueHint: '<label>', description: 'Service label override (default com.sidera.daemon).' },
      { name: '--service-dir', type: 'string', valueHint: '<dir>', description: 'Override LaunchAgents / systemd user service directory.' },
      { name: '--timeout', type: 'number', valueHint: '<sec>', description: 'Readiness timeout in seconds (0..300, default 30).' }
    ]
  },
  {
    command: 'daemon stop',
    summary: 'Stop a running SIDERA daemon safely after verifying process identity.',
    usage: 'sidera daemon stop [--label <label>] [--service-dir <dir>] [--timeout <sec>] [--json]',
    positionals: [],
    examples: ['sidera daemon stop --json'],
    safetyNotes: [
      'Owner-only lifecycle mutation; rejected inside managed agent sessions (daemon_owner_only).',
      'Verifies SIDERA PID identity via ps/health before signaling SIGTERM.'
    ],
    mutating: true,
    planAllowed: false,
    ownerOnly: true,
    flags: [
      { name: '--label', type: 'string', valueHint: '<label>', description: 'Service label override (default com.sidera.daemon).' },
      { name: '--service-dir', type: 'string', valueHint: '<dir>', description: 'Override LaunchAgents / systemd user service directory.' },
      { name: '--timeout', type: 'number', valueHint: '<sec>', description: 'Shutdown wait timeout in seconds (0..300, default 30).' }
    ]
  },
  {
    command: 'daemon restart',
    summary: 'Restart the SIDERA daemon via OS supervisor or detached background process.',
    usage: 'sidera daemon restart [--port <n>] [--host <loopback>] [--mode auto|supervisor|detached] [--label <label>] [--service-dir <dir>] [--timeout <sec>] [--json]',
    positionals: [],
    examples: ['sidera daemon restart --mode detached --port 0 --json'],
    safetyNotes: ['Owner-only lifecycle mutation; rejected inside managed agent sessions (daemon_owner_only).'],
    mutating: true,
    planAllowed: false,
    ownerOnly: true,
    flags: [
      { name: '--port', type: 'number', valueHint: '<n>', description: 'Listening TCP port (0..65535, default 4519).' },
      { name: '--host', type: 'string', valueHint: '<loopback>', description: 'Loopback host override (default 127.0.0.1).' },
      {
        name: '--mode',
        type: 'string',
        valueHint: '<auto|supervisor|detached>',
        enumValues: ['auto', 'supervisor', 'detached'],
        description: 'Restart mode (default auto).'
      },
      { name: '--label', type: 'string', valueHint: '<label>', description: 'Service label override (default com.sidera.daemon).' },
      { name: '--service-dir', type: 'string', valueHint: '<dir>', description: 'Override LaunchAgents / systemd user service directory.' },
      { name: '--timeout', type: 'number', valueHint: '<sec>', description: 'Stop/start timeout in seconds (0..300, default 30).' }
    ]
  },
  {
    command: 'daemon logs',
    summary: 'Read bounded, secret-redacted tail lines from SIDERA daemon stdout/stderr logs.',
    usage: 'sidera daemon logs [--lines <n>] [--stream both|stdout|stderr] [--json]',
    positionals: [],
    examples: ['sidera daemon logs --lines 50 --stream stderr --json'],
    safetyNotes: [
      'Read-only diagnostic; permitted in agent_session and plan mode.',
      'Reads at most 512 KiB from file tails via O_NOFOLLOW and redacts tokens/proxy userinfo.'
    ],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--lines', type: 'number', valueHint: '<n>', description: 'Tail line limit per stream (1..2000, default 100).' },
      {
        name: '--stream',
        type: 'string',
        valueHint: '<both|stdout|stderr>',
        enumValues: ['both', 'stdout', 'stderr'],
        description: 'Log stream filter (default both).'
      }
    ]
  },
  {
    command: 'chat current',
    summary: 'Show summary details for the current caller chat (or --chat target).',
    usage: 'sidera chat current [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat current --json'],
    safetyNotes: ['Returns exit code 2 for local_owner unless --chat <uuid> is supplied.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'chat list',
    summary: 'List visible chats filtered by project, branch, role, status, or limit.',
    usage: 'sidera chat list [--project <path>] [--branch <name>] [--role <id|name>] [--status active|archived|all] [--limit <n>] [--json]',
    positionals: [],
    examples: ['sidera chat list --status active --limit 20 --json'],
    safetyNotes: ['agent_session only lists self and direct child chats.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--project', type: 'string', valueHint: '<path>', description: 'Filter by workspace project directory.' },
      { name: '--branch', type: 'string', valueHint: '<name>', description: 'Filter by git branch name.' },
      { name: '--topic', type: 'string', valueHint: '<label>', description: 'Filter by custom primary topic.' },
      { name: '--subtopic', type: 'string', valueHint: '<label>', description: 'Filter by custom subtopic.' },
      { name: '--role', type: 'string', valueHint: '<id|name>', description: 'Filter by role UUID or name.' },
      {
        name: '--status',
        type: 'string',
        valueHint: '<active|archived|all>',
        enumValues: ['active', 'archived', 'all'],
        description: 'Chat archive status filter (default active).'
      },
      { name: '--limit', type: 'number', valueHint: '<n>', description: 'Maximum chats to return.' },
      { name: '--include-archived', type: 'boolean', description: 'Include archived chats.' }
    ]
  },
  {
    command: 'chat read',
    aliases: ['chat get'],
    summary: 'Read recent structured turns and todoSummary for a chat.',
    usage: 'sidera chat read [--chat <id|current>] [--turns <n>] [--json]',
    positionals: [],
    examples: ['sidera chat read --turns 10 --json'],
    safetyNotes: ['Defaults to recent 10 turns; honors cross-session isolation.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--turns', type: 'number', valueHint: '<n>', description: 'Recent turn count to project (default 10).' }
    ]
  },
  {
    command: 'chat search',
    summary: 'Full-text search visible chats.',
    usage: 'sidera chat search <query> [--limit <n>] [--json]',
    positionals: [{ name: 'query', required: true, description: 'Search query text.' }],
    examples: ['sidera chat search "oauth" --limit 10 --json'],
    safetyNotes: ['Results are restricted to caller-visible chats for agent_session.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--limit', type: 'number', valueHint: '<n>', description: 'Maximum hits (default 20).' }]
  },
  {
    command: 'chat records',
    summary: 'Read raw chronological durable records of a chat.',
    usage: 'sidera chat records [--chat <id|current>] [--after-seq <n>] [--limit <n>] [--json]',
    positionals: [],
    examples: ['sidera chat records --after-seq 0 --limit 100 --json'],
    safetyNotes: ['Supports cursor pagination with afterSequence.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--after-seq', type: 'number', valueHint: '<n>', description: 'Return records strictly after sequence n.' },
      { name: '--limit', type: 'number', valueHint: '<n>', description: 'Maximum records to return (default 200).' }
    ]
  },
  {
    command: 'chat diff',
    summary: 'Inspect turn change snapshot diff for a chat execution.',
    usage: 'sidera chat diff [--chat <id|current>] [--execution-id <uuid>] [--json]',
    positionals: [],
    examples: ['sidera chat diff --json'],
    safetyNotes: ['Defaults to the latest execution with snapshot data.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--execution-id', type: 'string', valueHint: '<uuid>', description: 'Specific executionId.' }]
  },
  {
    command: 'chat rename',
    summary: 'Rename a chat.',
    usage: 'sidera chat rename <title> [--chat <id|current>] [--expected-revision <n>] [--json]',
    positionals: [{ name: 'title', required: false, description: 'New chat title.' }],
    examples: ['sidera chat rename "CLI Refactor" --json'],
    safetyNotes: ['Denied in plan mode. Locks titleSource to explicit so auto-summary will not overwrite it.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--title', type: 'string', valueHint: '<title>', description: 'Title compatibility flag.' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optional CAS revision check.' }
    ]
  },
  {
    command: 'chat topic set',
    summary: 'Set or clear the primary topic display label for a chat.',
    usage: 'sidera chat topic set [<topic>] [--topic <label>] [--clear] [--chat <id|current>] [--expected-revision <n>] [--json]',
    positionals: [{ name: 'topic', required: false, description: 'New primary topic label.' }],
    examples: [
      'sidera chat topic set "TaskPulse v0.3" --chat current --json',
      'sidera chat topic set --clear --chat current --json'
    ],
    safetyNotes: ['Denied in plan mode. Clearing restores the default project/repository display name.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--topic', type: 'string', valueHint: '<label>', description: 'Primary topic label compatibility flag.' },
      { name: '--clear', type: 'boolean', description: 'Clear custom topic back to default project name.' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optional CAS revision check.' }
    ]
  },
  {
    command: 'chat topic rename',
    summary: 'Batch rename or clear the primary topic across chats in a project/repository or topic group.',
    usage: 'sidera chat topic rename [--to <topic>] [--from <oldTopic>] [--project <absPath>] [--clear] [--json]',
    positionals: [{ name: 'to', required: false, description: 'Optional positional target topic name.' }],
    examples: [
      'sidera chat topic rename --project /path/to/repo --to "TaskPulse v0.3" --json',
      'sidera chat topic rename --from "Old Topic" --to "New Topic" --json',
      'sidera chat topic rename --project /path/to/repo --clear --json'
    ],
    safetyNotes: [
      'Denied in plan mode.',
      'Automatically resolves all worktrees of the same Git repository without modifying Git state.'
    ],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--to', type: 'string', valueHint: '<topic>', description: 'New primary topic name for matching chats.' },
      { name: '--from', type: 'string', valueHint: '<oldTopic>', description: 'Optional existing topic filter.' },
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<absPath>', description: 'Project or worktree directory (matches all worktrees of the same repo).' },
      { name: '--clear', type: 'boolean', description: 'Restore default project display name for matching chats.' }
    ]
  },
  {
    command: 'chat subtopic set',
    summary: 'Set or clear the subtopic display label for a chat without modifying Git branches.',
    usage: 'sidera chat subtopic set [<subtopic>] [--subtopic <label>] [--clear] [--chat <id|current>] [--expected-revision <n>] [--json]',
    positionals: [{ name: 'subtopic', required: false, description: 'New subtopic display label.' }],
    examples: [
      'sidera chat subtopic set "需求与架构评审" --chat current --json',
      'sidera chat subtopic set --clear --chat current --json'
    ],
    safetyNotes: ['Denied in plan mode. Never modifies physical Git branch or worktree directory names.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--subtopic', type: 'string', valueHint: '<label>', description: 'Subtopic label compatibility flag.' },
      { name: '--clear', type: 'boolean', description: 'Clear custom subtopic back to physical Git branch display.' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optional CAS revision check.' }
    ]
  },
  {
    command: 'chat subtopic rename',
    summary: 'Batch rename or clear subtopic display labels by subtopic, Git branch, or project without touching Git.',
    usage: 'sidera chat subtopic rename [--to <subtopic>] [--from <oldSubtopic>] [--branch <gitBranch>] [--project <absPath>] [--clear] [--json]',
    positionals: [{ name: 'to', required: false, description: 'Optional positional target subtopic label.' }],
    examples: [
      'sidera chat subtopic rename --project /path/to/repo --branch feat/auth --to "认证改造" --json',
      'sidera chat subtopic rename --from "旧子话题" --to "新子话题" --json',
      'sidera chat subtopic rename --branch feat/auth --clear --json'
    ],
    safetyNotes: [
      'Denied in plan mode.',
      'Never runs git branch -m or alters physical Git branches/worktrees.'
    ],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--to', type: 'string', valueHint: '<subtopic>', description: 'New subtopic display label for matching chats.' },
      { name: '--from', type: 'string', valueHint: '<oldSubtopic>', description: 'Optional existing custom subtopic filter.' },
      { name: '--branch', type: 'string', valueHint: '<gitBranch>', description: 'Optional physical Git branch filter.' },
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<absPath>', description: 'Optional project/worktree scope.' },
      { name: '--clear', type: 'boolean', description: 'Clear custom subtopic back to physical Git branch name.' }
    ]
  },
  {
    command: 'chat summarize-title',
    summary: 'Generate and apply a concise title summarizing the conversation.',
    usage: 'sidera chat summarize-title [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat summarize-title --chat current --json'],
    safetyNotes: ['Denied in plan mode. Summarizes recent turns in an isolated read-only context.'],
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat pin',
    summary: 'Pin a chat in the workspace sidebar.',
    usage: 'sidera chat pin [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat pin --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat unpin',
    summary: 'Unpin a chat in the workspace sidebar.',
    usage: 'sidera chat unpin [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat unpin --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat unread',
    aliases: ['ui mark-unread'],
    summary: 'Mark a chat as unread in connected Web UI sessions.',
    usage: 'sidera chat unread [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat unread --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat note',
    summary: 'Append an agent progress note record to chat history (optionally mark unread).',
    usage: 'sidera chat note <text> [--status todo|in_progress|in_review|done] [--unread] [--chat <id|current>] [--json]',
    positionals: [{ name: 'text', required: false, description: 'Progress note text.' }],
    examples: ['sidera chat note "All checks pass" --status done --unread --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--text', type: 'string', valueHint: '<text>', description: 'Note text compatibility flag.' },
      {
        name: '--status',
        type: 'string',
        valueHint: '<todo|in_progress|in_review|done>',
        enumValues: ['todo', 'in_progress', 'in_review', 'done'],
        description: 'Structured note status badge.'
      },
      { name: '--unread', type: 'boolean', description: 'Also notify Web UI unread indicator.' }
    ]
  },
  {
    command: 'chat directory set',
    summary: 'Set/change a chat workspace directory.',
    usage: 'sidera chat directory set <absPath> [--chat <id|current>] [--retry-operation <uuid>] [--json]',
    positionals: [{ name: 'absPath', required: true, description: 'Absolute directory path.' }],
    examples: ['sidera chat directory set /path/to/repo --json'],
    safetyNotes: ['Supports idempotent --retry-operation UUID.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'chat todo list',
    summary: 'Read live todoSummary items for a chat.',
    usage: 'sidera chat todo list [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat todo list --json'],
    safetyNotes: ['Read-only; permitted in plan mode.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'chat todo set',
    summary: 'Replace live todo items via inline JSON or a JSON file.',
    usage: 'sidera chat todo set (--items-json <json> | --items-file <path>) [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat todo set --items-json \'[{"content":"Run tests","status":"in_progress"}]\' --json'],
    safetyNotes: ['Increments chat.revision atomically.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--items-json', aliases: ['--items'], type: 'string', valueHint: '<json>', description: 'JSON array of todo items.' },
      { name: '--items-file', type: 'string', valueHint: '<path>', description: 'Path to JSON array file.' }
    ]
  },
  {
    command: 'chat todo add',
    summary: 'Append a todo item to the chat live todo list.',
    usage: 'sidera chat todo add <content> [--status pending|in_progress|completed] [--active-form <text>] [--chat <id|current>] [--json]',
    positionals: [{ name: 'content', required: true, description: 'Todo item text.' }],
    examples: ['sidera chat todo add "Write unit tests" --status in_progress --json'],
    safetyNotes: ['Max 24 todo entries per chat.'],
    mutating: true,
    planAllowed: false,
    flags: [
      {
        name: '--status',
        type: 'string',
        valueHint: '<pending|in_progress|completed>',
        enumValues: ['pending', 'in_progress', 'completed'],
        description: 'Initial status (default pending).'
      },
      { name: '--active-form', type: 'string', valueHint: '<text>', description: 'Active verb phrase while in_progress.' }
    ]
  },
  {
    command: 'chat todo check',
    summary: 'Update the status of a todo item by 1-based index or substring.',
    usage: 'sidera chat todo check <1-based-index-or-substring> [--status completed|in_progress|pending] [--chat <id|current>] [--json]',
    positionals: [{ name: 'target', required: true, description: '1-based index or unique substring.' }],
    examples: ['sidera chat todo check 1 --json', 'sidera chat todo check "unit tests" --status completed'],
    safetyNotes: ['Rejects ambiguous or non-matching selectors.'],
    mutating: true,
    planAllowed: false,
    flags: [
      {
        name: '--status',
        type: 'string',
        valueHint: '<completed|in_progress|pending>',
        enumValues: ['completed', 'in_progress', 'pending'],
        description: 'Target status (default completed).'
      }
    ]
  },
  {
    command: 'chat todo clear',
    summary: 'Clear all live todo items for a chat.',
    usage: 'sidera chat todo clear [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat todo clear --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat create',
    summary: 'Create a child/top-level chat with optional initial prompt, topic/subtopic, model, and workspace.',
    usage: 'sidera chat create --role <id|name> [--directory <absPath>] [--title <title>] [--topic <label>] [--subtopic <label>] [--parent <id|current>] [--prompt <text> | --prompt-file <path>] [--model <provider/model>] [--thinking <level>] [--permission <mode>] [--retry-operation <uuid>] [--json]',
    positionals: [],
    examples: ['sidera chat create --role Researcher --topic "SIDERA" --subtopic "API调研" --title "Subtask" --prompt "Inspect repo" --json'],
    safetyNotes: ['Enforces orchestrationDepth < 1 and idempotent --retry-operation.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--role', type: 'string', valueHint: '<id|name>', required: true, description: 'Role UUID or unique name.' },
      { name: '--directory', aliases: ['--dir'], type: 'string', valueHint: '<absPath>', description: 'Authorized workspace directory.' },
      { name: '--title', type: 'string', valueHint: '<title>', description: 'Optional explicit initial title (locks against auto-summary).' },
      { name: '--topic', type: 'string', valueHint: '<label>', description: 'Optional primary topic label.' },
      { name: '--subtopic', type: 'string', valueHint: '<label>', description: 'Optional subtopic display label.' },
      { name: '--parent', aliases: ['--parent-chat'], type: 'string', valueHint: '<id|current>', description: 'Parent chatId or "current".' },
      { name: '--prompt', type: 'string', valueHint: '<text>', description: 'Initial user prompt text to dispatch.' },
      { name: '--prompt-file', type: 'string', valueHint: '<path>', description: 'Read initial user prompt from UTF-8 file.' },
      { name: '--model', type: 'string', valueHint: '<provider/model>', description: 'Optional model override.' },
      { name: '--thinking', type: 'string', valueHint: '<level>', description: 'Optional thinking variant override.' },
      {
        name: '--permission',
        aliases: ['--permission-mode'],
        type: 'string',
        valueHint: '<mode>',
        enumValues: PERMISSION_MODES,
        description: 'full-access | auto | accept-edits | plan | inherit.'
      },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'chat send',
    summary: 'Send a prompt to a chat queue, steer, or interrupt-and-send.',
    usage: 'sidera chat send [<message>] [--body-file <path>] [--chat <id|current>] [--mode queue|steer|interrupt] [--retry-operation <uuid>] [--json]',
    positionals: [{ name: 'message', required: false, description: 'Message text (or pass --body-file).' }],
    examples: ['sidera chat send "Summarize diffs" --chat current --mode queue --json'],
    safetyNotes: ['Supports idempotent --retry-operation UUID.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--body-file', type: 'string', valueHint: '<path>', description: 'Read message content from file.' },
      { name: '--text', type: 'string', valueHint: '<message>', description: 'Inline text compatibility flag.' },
      {
        name: '--mode',
        type: 'string',
        valueHint: '<queue|steer|interrupt>',
        enumValues: ['queue', 'steer', 'interrupt'],
        description: 'Delivery mode (default queue).'
      },
      { name: '--input-id', type: 'string', valueHint: '<uuid>', description: 'Explicit input UUID override.' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'chat wait',
    summary: 'Event-driven wait for a chat turn to settle (zero polling).',
    usage: 'sidera chat wait [--chat <id|current>] [--timeout <seconds>] [--json]',
    positionals: [],
    examples: ['sidera chat wait --timeout 120 --json'],
    safetyNotes: ['Timeout is in seconds (default 120, max 600).'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--timeout', type: 'number', valueHint: '<seconds>', description: 'Wait limit in seconds (0..600, default 120).' }
    ]
  },
  {
    command: 'chat stop',
    aliases: ['chat interrupt'],
    summary: 'Stop/interrupt the active execution in a chat.',
    usage: 'sidera chat stop [--chat <id|current>] [--retry-operation <uuid>] [--json]',
    positionals: [],
    examples: ['sidera chat stop --chat current --json'],
    safetyNotes: ['Supports idempotent --retry-operation UUID.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'chat export',
    summary: 'Export full Markdown transcript of a chat.',
    usage: 'sidera chat export [--chat <id|current>] [--out <filePath>] [--json]',
    positionals: [],
    examples: ['sidera chat export --out /tmp/chat.md --json'],
    safetyNotes: ['Excludes secrets and caller tokens.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--out', type: 'string', valueHint: '<filePath>', description: 'Optional output Markdown file path.' }]
  },
  {
    command: 'chat archive',
    summary: 'Archive an idle chat.',
    usage: 'sidera chat archive [--chat <id|current>] [--expected-revision <n>] [--json]',
    positionals: [],
    examples: ['sidera chat archive --json'],
    safetyNotes: ['Also revokes any active CLI tokens bound to the chat.'],
    mutating: true,
    planAllowed: false,
    flags: [{ name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Expected CAS revision.' }]
  },
  {
    command: 'chat resume',
    summary: 'Resume a paused chat queue.',
    usage: 'sidera chat resume [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera chat resume --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat update-settings',
    summary: 'Update chat overrides (model, thinking, permissionMode).',
    usage: 'sidera chat update-settings [--chat <id|current>] [--model <provider/model>] [--thinking <variant>] [--permission-mode <mode>] [--expected-revision <n>] [--json]',
    positionals: [],
    examples: ['sidera chat update-settings --thinking high --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--model', type: 'string', valueHint: '<provider/model>', description: 'Override model or "null".' },
      { name: '--thinking', type: 'string', valueHint: '<variant>', description: 'Override thinking or "null".' },
      { name: '--permission-mode', aliases: ['--permission'], type: 'string', valueHint: '<mode>', description: 'Permission mode or "null".' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optional CAS revision.' }
    ]
  },
  {
    command: 'studio role list',
    aliases: ['studio roles list'],
    summary: 'List studio roles.',
    usage: 'sidera studio role list [--include-archived] [--json]',
    positionals: [],
    examples: ['sidera studio role list --json'],
    safetyNotes: ['Read-only; permitted in plan mode.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', type: 'boolean', description: 'Include archived roles.' }]
  },
  {
    command: 'studio role show',
    aliases: ['studio roles show'],
    summary: 'Inspect a role by UUID, unique name, or "current" (including resolveExecution summary).',
    usage: 'sidera studio role show <id|name|current> [--json]',
    positionals: [{ name: 'role', required: true, description: 'Role UUID, unique name, or "current".' }],
    examples: ['sidera studio role show current --json', 'sidera studio role show Coder --json'],
    safetyNotes: ['Never includes model or MCP secrets.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio role create',
    aliases: ['studio roles create'],
    summary: 'Create a role (auto-matching or provisioning a RuntimeConfig when --runtime specifies a brand name).',
    usage: 'sidera studio role create [--name <name>] [--preset <manager|coder|designer|reviewer|qa|assistant>] [--runtime <kindOrRuntimeConfigId>] [--model <provider/model>] [--thinking <level>] [--permission <mode>] [--avatar <pixel:key|emoji:...>] [--studio-authority <true|false>] [--ephemeral-demand <demandId>] [--description <text>] [--prompt <text> | --prompt-file <path>] [--json]',
    positionals: [],
    examples: [
      'sidera studio role create --name Reviewer --runtime codex --model openai/gpt-5 --permission plan --json',
      'sidera studio role create --preset manager --runtime codex --studio-authority true --json'
    ],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--name', type: 'string', valueHint: '<name>', description: 'Role display name (required unless --preset is passed).' },
      { name: '--preset', type: 'string', valueHint: '<preset>', enumValues: ROLE_PRESET_IDS, description: 'Built-in role preset to prefill defaults (manager|coder|designer|reviewer|qa|assistant).' },
      { name: '--runtime', type: 'string', valueHint: '<kind|runtimeConfigId>', description: 'Runtime kind (e.g. codex) or RuntimeConfig UUID.' },
      { name: '--model', type: 'string', valueHint: '<provider/model>', description: 'Default model.' },
      { name: '--thinking', type: 'string', valueHint: '<level>', description: 'Default thinking variant.' },
      { name: '--permission', aliases: ['--permission-mode'], type: 'string', valueHint: '<mode>', enumValues: PERMISSION_MODES, description: 'Default permission mode.' },
      { name: '--avatar', type: 'string', valueHint: '<pixel:key|emoji:...>', description: 'Role avatar identifier (e.g. pixel:coder or emoji:⚡:blue).' },
      { name: '--studio-authority', type: 'boolean', valueHint: '<true|false>', description: 'Allow this role to manage Studio roles, skills, and MCP resources in top-level agent sessions.' },
      { name: '--ephemeral-demand', type: 'string', valueHint: '<demandId>', description: 'Bind this newly created role as a temporary demand-scoped role (max 3 active per demand; auto-archived with the demand).' },
      { name: '--description', type: 'string', valueHint: '<text>', description: 'Role description.' },
      { name: '--prompt', aliases: ['--instructions'], type: 'string', valueHint: '<text>', description: 'System instructions.' },
      { name: '--prompt-file', type: 'string', valueHint: '<path>', description: 'Read instructions from UTF-8 file.' }
    ]
  },
  {
    command: 'studio role update',
    aliases: ['studio roles update'],
    summary: 'Update a role by UUID, unique name, or "current".',
    usage: 'sidera studio role update <id|name|current> [--name <name>] [--preset <manager|coder|designer|reviewer|qa|assistant>] [--description <text>] [--prompt <text> | --prompt-file <path>] [--model <provider/model>] [--thinking <level>] [--permission <mode>] [--avatar <pixel:key|emoji:...|null>] [--studio-authority <true|false>] [--runtime-config-id <uuid|null>] [--expected-revision <n>] [--json]',
    positionals: [{ name: 'role', required: true, description: 'Role UUID, unique name, or "current".' }],
    examples: ['sidera studio role update Reviewer --description "Strict auditor" --json'],
    safetyNotes: [
      'Auto-reads current revision unless --expected-revision is supplied.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--name', type: 'string', valueHint: '<name>', description: 'Updated role name.' },
      { name: '--preset', type: 'string', valueHint: '<preset>', enumValues: ROLE_PRESET_IDS, description: 'Apply built-in role preset defaults to unspecified fields.' },
      { name: '--description', type: 'string', valueHint: '<text>', description: 'Updated description.' },
      { name: '--prompt', aliases: ['--instructions'], type: 'string', valueHint: '<text>', description: 'Updated instructions.' },
      { name: '--prompt-file', type: 'string', valueHint: '<path>', description: 'Read instructions from UTF-8 file.' },
      { name: '--model', type: 'string', valueHint: '<provider/model>', description: 'Updated model or "null".' },
      { name: '--thinking', type: 'string', valueHint: '<level>', description: 'Updated thinking variant or "null".' },
      { name: '--permission', aliases: ['--permission-mode'], type: 'string', valueHint: '<mode>', description: 'Updated permissionMode or "null".' },
      { name: '--avatar', type: 'string', valueHint: '<pixel:key|emoji:...|null>', description: 'Updated avatar identifier or "null" to clear.' },
      { name: '--studio-authority', type: 'boolean', valueHint: '<true|false>', description: 'Enable or disable Manager full Studio authority.' },
      { name: '--runtime-config-id', type: 'string', valueHint: '<uuid|null>', description: 'RuntimeConfig UUID or "null".' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optional CAS revision.' }
    ]
  },
  {
    command: 'studio role archive',
    aliases: ['studio roles archive'],
    summary: 'Archive a role by UUID, unique name, or "current".',
    usage: 'sidera studio role archive <id|name|current> [--expected-revision <n>] [--json]',
    positionals: [{ name: 'role', required: true, description: 'Role UUID, unique name, or "current".' }],
    examples: ['sidera studio role archive LegacyReviewer --json'],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optional CAS revision.' }
    ]
  },
  {
    command: 'studio role unarchive',
    aliases: ['studio roles unarchive'],
    summary: 'Restore an archived role by UUID, unique name, or "current".',
    usage: 'sidera studio role unarchive <id|name|current> [--expected-revision <n>] [--json]',
    positionals: [{ name: 'role', required: true, description: 'Role UUID, unique name, or "current".' }],
    examples: ['sidera studio role unarchive LegacyReviewer --json'],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optional CAS revision.' }
    ]
  },
  {
    command: 'studio role set-runtime-config',
    aliases: ['studio roles set-runtime-config'],
    summary: 'Bind or unbind a role runtimeConfigId.',
    usage: 'sidera studio role set-runtime-config <id|name|current> --runtime-config-id <uuid|null> --expected-revision <n> [--json]',
    positionals: [{ name: 'role', required: true, description: 'Role UUID, unique name, or "current".' }],
    examples: ['sidera studio role set-runtime-config current --runtime-config-id <uuid> --expected-revision 1'],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--runtime-config-id', type: 'string', valueHint: '<uuid|null>', required: true, description: 'RuntimeConfig UUID or "null".' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', required: true, description: 'Expected role revision.' }
    ]
  },
  {
    command: 'studio skill list',
    aliases: ['studio skills list'],
    summary: 'List registered catalog skill resources.',
    usage: 'sidera studio skill list [--include-archived] [--json]',
    positionals: [],
    examples: ['sidera studio skill list --json'],
    safetyNotes: ['Returns metadata summaries without package bodies.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', type: 'boolean', description: 'Include archived skill resources.' }]
  },
  {
    command: 'studio skill create',
    summary: 'Create a catalog skill resource and optionally mount it onto a role.',
    usage: 'sidera studio skill create --name <displayName> [--slug <kebab-slug>] [--description <desc>] (--body <markdown> | --body-file <path>) [--mount <roleId|name|current>] [--json]',
    positionals: [],
    examples: ['sidera studio skill create --name "Code Checks" --slug code-checks --body "Always check types." --mount current --json'],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--name', type: 'string', valueHint: '<displayName>', required: true, description: 'Skill display name.' },
      { name: '--slug', type: 'string', valueHint: '<kebab-slug>', description: 'Kebab-case SKILL.md slug.' },
      { name: '--description', type: 'string', valueHint: '<desc>', description: 'Skill short description.' },
      { name: '--body', type: 'string', valueHint: '<markdown>', description: 'Markdown instructions body.' },
      { name: '--body-file', type: 'string', valueHint: '<path>', description: 'Read Markdown body from file.' },
      { name: '--mount', aliases: ['--role'], type: 'string', valueHint: '<role>', description: 'Role UUID, unique name, or "current" to mount onto.' }
    ]
  },
  {
    command: 'studio skill import-dir',
    aliases: ['skills import'],
    summary: 'Import a SKILL.md directory from disk into catalog and optionally mount onto a role.',
    usage: 'sidera studio skill import-dir <absDir> [--mount <roleId|name|current>] [--json]',
    positionals: [{ name: 'absDir', required: false, description: 'Absolute directory path containing SKILL.md.' }],
    examples: ['sidera studio skill import-dir /path/to/skill-dir --mount current --json'],
    safetyNotes: [
      'Validates safe non-escaping directory tree before packaging.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--dir', type: 'string', valueHint: '<absDir>', description: 'Directory compatibility flag.' },
      { name: '--mount', aliases: ['--role'], type: 'string', valueHint: '<role>', description: 'Role UUID, name, or "current".' }
    ]
  },
  {
    command: 'studio skill discover-host',
    aliases: ['studio skills discover-host'],
    summary: 'Discover importable skills from configured host CLI skill directories (read-only, no host paths exposed).',
    usage: 'sidera studio skill discover-host [--json]',
    positionals: [],
    examples: ['sidera studio skill discover-host --json'],
    safetyNotes: ['Read-only; returns server-issued keys without absolute host paths.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio skill import-host',
    aliases: ['studio skills import-host'],
    summary: 'Import host-discovered skills by server-issued keys into catalog and optionally mount onto a role.',
    usage: 'sidera studio skill import-host --keys <k1,k2> [--mount <roleId|name|current>] [--sync-mounted-roles <true|false>] [--json]',
    positionals: [],
    examples: ['sidera studio skill import-host --keys key_a,key_b --mount Coder --json'],
    safetyNotes: [
      'Accepts only keys returned by studio skill discover-host.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--keys', type: 'string', valueHint: '<k1,k2>', required: true, description: 'Comma-separated host skill keys from discover-host.' },
      { name: '--mount', aliases: ['--role'], type: 'string', valueHint: '<role>', description: 'Optional role UUID, name, or "current" to mount imported skills onto.' },
      { name: '--sync-mounted-roles', type: 'boolean', valueHint: '<true|false>', description: 'Sync updated skill revisions to already-mounted roles (default true).' }
    ]
  },
  {
    command: 'studio skill mount',
    summary: 'Mount a skill resource onto a role.',
    usage: 'sidera studio skill mount <skillId|slug|name> --role <roleId|name|current> [--json]',
    positionals: [{ name: 'skill', required: true, description: 'Skill UUID, slug, or unique name.' }],
    examples: ['sidera studio skill mount code-checks --role current --json'],
    safetyNotes: [
      'Returns 409 candidates on ambiguous resource or role names.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [{ name: '--role', type: 'string', valueHint: '<roleId|name|current>', required: true, description: 'Target role.' }]
  },
  {
    command: 'studio skill unmount',
    aliases: ['studio skills unmount'],
    summary: 'Unmount a skill resource from a role.',
    usage: 'sidera studio skill unmount <skillId|slug|name> --role <roleId|name|current> [--json]',
    positionals: [{ name: 'skill', required: true, description: 'Skill UUID, slug, or unique name.' }],
    examples: ['sidera studio skill unmount code-checks --role Coder --json'],
    safetyNotes: [
      'Idempotent when the skill is not currently mounted on the role.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [{ name: '--role', type: 'string', valueHint: '<roleId|name|current>', required: true, description: 'Target role.' }]
  },
  {
    command: 'studio skill show',
    aliases: ['skills show'],
    summary: 'Show a catalog skill resource manifest and package files.',
    usage: 'sidera studio skill show <skillId|slug|name> [--json]',
    positionals: [{ name: 'skill', required: true, description: 'Skill UUID, slug, or unique name.' }],
    examples: ['sidera studio skill show code-checks --json'],
    safetyNotes: ['Read-only; permitted in plan mode.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio memory list',
    summary: 'List managed memory connections (non-secret metadata only).',
    usage: 'sidera studio memory list [--json]',
    positionals: [],
    examples: ['sidera studio memory list --json'],
    safetyNotes: ['Read-only; never exposes secrets.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', type: 'boolean', description: 'Include archived connections.' }]
  },
  {
    command: 'studio memory items',
    summary: 'List or keyword-filter items stored in a managed memory connection.',
    usage: 'sidera studio memory items <memoryId|name> [--query <keyword>] [--json]',
    positionals: [{ name: 'memory', required: true, description: 'Memory resource UUID or unique name.' }],
    examples: ['sidera studio memory items ProjectFacts --query "port" --json'],
    safetyNotes: ['Reuses MemoryConnectionService.items.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--query', type: 'string', valueHint: '<keyword>', description: 'Case-insensitive substring filter.' }]
  },
  {
    command: 'studio memory add',
    summary: 'Add an entity observation to a managed memory connection (with .lock concurrency safety).',
    usage: 'sidera studio memory add <memoryId|name> --entity <name> [--type <entityType>] --observation <text> [--json]',
    positionals: [{ name: 'memory', required: true, description: 'Memory resource UUID or unique name.' }],
    examples: ['sidera studio memory add ProjectFacts --entity CLI --type module --observation "Uses single specs.ts" --json'],
    safetyNotes: ['Denied in plan mode.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--entity', type: 'string', valueHint: '<name>', required: true, description: 'Entity name.' },
      { name: '--type', type: 'string', valueHint: '<entityType>', description: 'Optional entity type.' },
      { name: '--observation', type: 'string', valueHint: '<text>', required: true, description: 'Observation text.' }
    ]
  },
  {
    command: 'studio memory mount',
    summary: 'Mount a managed memory connection onto a role.',
    usage: 'sidera studio memory mount <memoryId|name> --role <roleId|name|current> [--json]',
    positionals: [{ name: 'memory', required: true, description: 'Memory resource UUID or unique name.' }],
    examples: ['sidera studio memory mount ProjectFacts --role current --json'],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [{ name: '--role', type: 'string', valueHint: '<roleId|name|current>', required: true, description: 'Target role.' }]
  },
  {
    command: 'studio mcp list',
    summary: 'List MCP resources (non-secret metadata only).',
    usage: 'sidera studio mcp list [--include-archived] [--json]',
    positionals: [],
    examples: ['sidera studio mcp list --json'],
    safetyNotes: ['Header/Env secrets are never returned.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', type: 'boolean', description: 'Include archived MCP resources.' }]
  },
  {
    command: 'studio mcp probe',
    summary: 'Probe an MCP server by resource UUID or unique name.',
    usage: 'sidera studio mcp probe <mcpId|name> [--timeout <ms>] [--json]',
    positionals: [{ name: 'mcp', required: false, description: 'MCP UUID or unique name.' }],
    examples: ['sidera studio mcp probe github-mcp --json'],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [
      { name: '--mcp-id', type: 'string', valueHint: '<uuid>', description: 'MCP resource UUID compatibility flag.' },
      { name: '--timeout', type: 'number', valueHint: '<ms>', description: 'Probe timeout in ms (500..30000).' }
    ]
  },
  {
    command: 'studio mcp mount',
    summary: 'Mount an MCP resource onto a role.',
    usage: 'sidera studio mcp mount <mcpId|name> --role <roleId|name|current> [--json]',
    positionals: [{ name: 'mcp', required: true, description: 'MCP UUID or unique name.' }],
    examples: ['sidera studio mcp mount github-mcp --role current --json'],
    safetyNotes: [
      'Denied in plan mode.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [{ name: '--role', type: 'string', valueHint: '<roleId|name|current>', required: true, description: 'Target role.' }]
  },
  {
    command: 'studio mcp unmount',
    summary: 'Unmount an MCP resource from a role.',
    usage: 'sidera studio mcp unmount <mcpId|name> --role <roleId|name|current> [--json]',
    positionals: [{ name: 'mcp', required: true, description: 'MCP UUID or unique name.' }],
    examples: ['sidera studio mcp unmount github-mcp --role Coder --json'],
    safetyNotes: [
      'Denied in plan mode. Idempotent when not currently mounted.',
      'In agent_session, requires orchestrationDepth < 1 and an unarchived caller role with studioAuthority.'
    ],
    mutating: true,
    planAllowed: false,
    studioAuthorityRequired: true,
    flags: [{ name: '--role', type: 'string', valueHint: '<roleId|name|current>', required: true, description: 'Target role.' }]
  },
  {
    command: 'studio runtimes list',
    summary: 'List registered CLI runtimes and brand preferences.',
    usage: 'sidera studio runtimes list [--json]',
    positionals: [],
    examples: ['sidera studio runtimes list --json'],
    safetyNotes: ['Read-only.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio runtimes models',
    summary: 'Inspect available models for a registered runtimeId.',
    usage: 'sidera studio runtimes models <runtimeId> [--json]',
    positionals: [{ name: 'runtimeId', required: true, description: 'Registered runtime UUID.' }],
    examples: ['sidera studio runtimes models <uuid> --json'],
    safetyNotes: ['Read-only.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio runtimes status',
    summary: 'Inspect native auth/quota status for a registered runtimeId.',
    usage: 'sidera studio runtimes status <runtimeId> [--json]',
    positionals: [{ name: 'runtimeId', required: true, description: 'Registered runtime UUID.' }],
    examples: ['sidera studio runtimes status <uuid> --json'],
    safetyNotes: ['Read-only.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio resources list',
    summary: 'List all catalog resources.',
    usage: 'sidera studio resources list [--include-archived] [--json]',
    positionals: [],
    examples: ['sidera studio resources list --json'],
    safetyNotes: ['Read-only.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', type: 'boolean', description: 'Include archived resources.' }]
  },
  {
    command: 'ui open-chat',
    summary: 'Refresh connected UI sidebar (or switch active view when --focus is explicitly set).',
    usage: 'sidera ui open-chat <chatId> [--focus] [--json]',
    positionals: [{ name: 'chatId', required: false, description: 'Target chat UUID.' }],
    examples: ['sidera ui open-chat <uuid> --json', 'sidera ui open-chat <uuid> --focus --json'],
    safetyNotes: ['focus defaults to false so background calls do not steal user focus.'],
    mutating: true,
    planAllowed: false,
    flags: [{ name: '--focus', type: 'boolean', description: 'Actually switch the active UI focus to the chat (default false).' }]
  },
  {
    command: 'ui open-file',
    summary: 'Open a workspace file preview in the drawer (with bare-filename resolution and optional --lines highlight).',
    usage: 'sidera ui open-file <path> [--lines <start[-end]>] [--chat <id|current>] [--json]',
    positionals: [{ name: 'path', required: false, description: 'Relative workspace path or unique bare filename.' }],
    examples: ['sidera ui open-file store.mjs --lines 10-24 --json'],
    safetyNotes: ['Allowed in plan mode; enforces O_NOFOLLOW symlink checks and rejects .git.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--path', type: 'string', valueHint: '<file>', description: 'File path compatibility flag.' },
      { name: '--lines', type: 'string', valueHint: '<start[-end]>', description: '1-based line or start-end range to highlight.' }
    ]
  },
  {
    command: 'ui open-diff',
    summary: 'Open workspace working-tree or turn diff review in unified or split layout.',
    usage: 'sidera ui open-diff [--source turn|working-tree] [--layout unified|split] [--path <file>] [--execution-id <uuid>] [--chat <id|current>] [--json]',
    positionals: [],
    examples: ['sidera ui open-diff --source working-tree --layout split --json'],
    safetyNotes: ['Allowed in plan mode.'],
    mutating: false,
    planAllowed: true,
    flags: [
      {
        name: '--source',
        type: 'string',
        valueHint: '<turn|working-tree>',
        enumValues: ['turn', 'working-tree'],
        description: 'Diff source panel.'
      },
      {
        name: '--layout',
        type: 'string',
        valueHint: '<unified|split>',
        enumValues: ['unified', 'split'],
        description: 'Preferred diff viewer layout.'
      },
      { name: '--path', type: 'string', valueHint: '<file>', description: 'Optional file path within workspace.' },
      { name: '--execution-id', type: 'string', valueHint: '<uuid>', description: 'Optional specific turn execution UUID.' }
    ]
  },
  {
    command: 'worktree list',
    summary: 'List Git worktrees for the repository and visible bound SIDERA chats.',
    usage: 'sidera worktree list [--repo <absPath>] [--json]',
    positionals: [],
    examples: ['sidera worktree list --json', 'sidera worktree list --repo /path/to/repo --json'],
    safetyNotes: ['Read-only; permitted in plan mode. Filters bound chats to caller scope.'],
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--repo', type: 'string', valueHint: '<absPath>', description: 'Absolute repository directory path.' }]
  },
  {
    command: 'worktree create',
    summary: 'Create an isolated managed Git worktree without falling back to the main working tree.',
    usage: 'sidera worktree create --name <slug> [--branch <branch>] [--base <baseRef>] [--repo <absPath>] [--path <absPath>] [--retry-operation <uuid>] [--json]',
    positionals: [{ name: 'slug', required: false, description: 'Managed worktree slug (or pass --name).' }],
    examples: ['sidera worktree create --name auth-fix --branch feat/auth-fix --base main --json'],
    safetyNotes: ['Fail-closed on non-git repo, branch conflict, invalid --base, or sandbox escape.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--name', type: 'string', valueHint: '<slug>', description: 'Managed worktree slug ([a-z0-9][a-z0-9._-]{0,63}).' },
      { name: '--branch', type: 'string', valueHint: '<branch>', description: 'Git branch name (defaults to worktree/<slug>).' },
      { name: '--base', type: 'string', valueHint: '<baseRef>', description: 'Base commit or branch ref (defaults to HEAD).' },
      { name: '--repo', type: 'string', valueHint: '<absPath>', description: 'Absolute repository directory path.' },
      { name: '--path', type: 'string', valueHint: '<absPath>', description: 'Explicit target directory path inside authorized roots.' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'worktree spawn',
    summary: 'One-way Handoff: create an isolated Git worktree, bind a new role chat, and submit initial instructions without waiting or stealing focus.',
    usage: 'sidera worktree spawn [--name <slug>] [--branch <branch>] --role <id|name|current> [--prompt <text> | --prompt-file <path>] [--title <title>] [--topic <label>] [--subtopic <label>] [--base <baseRef>] [--repo <absPath>] [--path <absPath>] [--no-parent] [--focus] [--model <provider/model>] [--thinking <level>] [--permission <mode>] [--retry-operation <uuid>] [--json]',
    positionals: [{ name: 'slug', required: false, description: 'Optional worktree slug positional.' }],
    examples: [
      'sidera worktree spawn --name checkpoint-resume --branch feat/checkpoint-resume --role Coder --topic "Release v2" --subtopic "断点恢复" --prompt-file /tmp/brief.md --json'
    ],
    safetyNotes: [
      'Enforces orchestrationDepth < 1 before touching git/disk (even with --no-parent).',
      'Default focus=false never steals active Web UI focus.'
    ],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--name', type: 'string', valueHint: '<slug>', description: 'Worktree slug (derived from --branch if omitted).' },
      { name: '--branch', type: 'string', valueHint: '<branch>', description: 'Git branch name (defaults to worktree/<slug>).' },
      { name: '--role', type: 'string', valueHint: '<id|name|current>', required: true, description: 'Role UUID, unique name, or "current".' },
      { name: '--prompt', type: 'string', valueHint: '<text>', description: 'Initial user prompt text to dispatch.' },
      { name: '--prompt-file', type: 'string', valueHint: '<path>', description: 'Read initial user prompt from UTF-8 file.' },
      { name: '--title', type: 'string', valueHint: '<title>', description: 'Optional explicit chat title (locks against auto-summary).' },
      { name: '--topic', type: 'string', valueHint: '<label>', description: 'Optional primary topic label.' },
      { name: '--subtopic', type: 'string', valueHint: '<label>', description: 'Optional subtopic display label.' },
      { name: '--base', type: 'string', valueHint: '<baseRef>', description: 'Base commit or branch ref.' },
      { name: '--repo', type: 'string', valueHint: '<absPath>', description: 'Absolute repository directory path.' },
      { name: '--path', type: 'string', valueHint: '<absPath>', description: 'Explicit worktree target directory.' },
      { name: '--no-parent', type: 'boolean', description: 'Omit parentChatId so the spawned chat appears top-level while preserving depth tracking.' },
      { name: '--focus', type: 'boolean', description: 'Activate the spawned chat in connected Web UI (default false).' },
      { name: '--model', type: 'string', valueHint: '<provider/model>', description: 'Optional model override.' },
      { name: '--thinking', type: 'string', valueHint: '<level>', description: 'Optional thinking variant override.' },
      {
        name: '--permission',
        aliases: ['--permission-mode'],
        type: 'string',
        valueHint: '<mode>',
        enumValues: PERMISSION_MODES,
        description: 'full-access | auto | accept-edits | plan | inherit.'
      },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'worktree rm',
    aliases: ['worktree remove'],
    summary: 'Safely remove a managed Git worktree (with dirty & busy-chat checks unless --force).',
    usage: 'sidera worktree rm <target> [--repo <absPath>] [--archive-chats] [--force] [--json]',
    positionals: [{ name: 'target', required: true, description: 'Managed slug, branch name, or absolute worktree path.' }],
    examples: ['sidera worktree rm feat/checkpoint-resume --archive-chats --json'],
    safetyNotes: ['Refuses main worktree (400). Rejects dirty or busy worktrees unless --force.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--repo', type: 'string', valueHint: '<absPath>', description: 'Absolute repository directory path.' },
      { name: '--archive-chats', type: 'boolean', description: 'Archive visible active chats bound to the removed worktree.' },
      { name: '--force', type: 'boolean', description: 'Stop busy chats and force removal even with uncommitted changes.' }
    ]
  },
  {
    command: 'worktree recall',
    summary: 'Recall one or more peer agent sessions on a subtopic branch, auto-rehydrating its managed Git worktree if previously released.',
    usage: 'sidera worktree recall --branch <branch> [--role <id|name>] [--chat <chatId>] [--all] [--prompt <text>] [--project <dir>] [--json]',
    positionals: [],
    examples: [
      'sidera worktree recall --branch feat/login --role Coder --prompt "Fix spacing on mobile" --json',
      'sidera worktree recall --branch feat/login --all --json'
    ],
    safetyNotes: [
      'Rehydrates local refs/heads/<branch> into a managed worktree when its checkout was previously released.',
      'Requires orchestrationDepth === 0 (or local_owner) and --prompt requires targeting a single peer chat.'
    ],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--branch', type: 'string', valueHint: '<branch>', required: true, description: 'Subtopic Git branch name to recall.' },
      { name: '--role', type: 'string', valueHint: '<id|name>', description: 'Recall the most recently active peer session for this role.' },
      { name: '--all', type: 'boolean', description: 'Recall all peer sessions on this branch.' },
      { name: '--prompt', type: 'string', valueHint: '<text>', description: 'Optional follow-up message to submit immediately (single target peer only).' },
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Project or repository directory path.' }
    ]
  },
  {
    command: 'worktree archive-branch',
    summary: 'Archive all active peer chats on a non-main subtopic branch and safely release its clean managed worktree directory.',
    usage: 'sidera worktree archive-branch --branch <branch> [--keep-worktree] [--project <dir>] [--json]',
    positionals: [],
    examples: [
      'sidera worktree archive-branch --branch feat/login --json',
      'sidera worktree archive-branch --branch feat/login --keep-worktree --json'
    ],
    safetyNotes: [
      'Refuses main branch. Always preserves refs/heads/<branch> commits and all archived peer chat histories.',
      'Fail-closed: skips deleting the worktree directory if git status is dirty or any chat is running.'
    ],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--branch', type: 'string', valueHint: '<branch>', required: true, description: 'Non-main subtopic Git branch name to archive.' },
      { name: '--keep-worktree', type: 'boolean', description: 'Keep the managed worktree directory on disk after archiving chats.' },
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Project or repository directory path.' }
    ]
  },
  {
    command: 'dispatch start',
    summary: 'Launch a supervised worker subtask in a new or existing worktree with Worker Preamble, project conventions, optional task binding, and zero-polling wakeup.',
    usage: 'sidera dispatch start --title <title> [--task <taskId>] [--demand <demandId>] [--topic <label>] [--subtopic <label>] [--worktree new|<absPath>] [--name <slug>] [--branch <branch>] [--base <baseRef>] [--repo <absPath>] [--role <id|name|current>] [--parent <chatId|current>] (--spec <text> | --spec-file <path>) [--model <provider/model>] [--thinking <level>] [--permission <mode>] [--allow-paths <csv>] [--auto-review none|code|code+qa] [--fresh] [--retry-operation <uuid>] [--json]',
    positionals: [],
    examples: [
      'sidera dispatch start --title "Markdown Report" --task tsk_0123456789abcdef --subtopic "导出报表" --worktree new --branch feat/md-report --spec-file /tmp/spec.md --json'
    ],
    safetyNotes: [
      'Injects SIDERA_DISPATCH_ID, SIDERA_ORCHESTRATION_DEPTH=1, Project Collaboration Conventions, and Worker Preamble automatically.',
      'Coordinator should end its turn after starting workers and wait for <sidera_dispatch_wakeup>.'
    ],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--title', type: 'string', valueHint: '<title>', required: true, description: 'Supervised subtask title.' },
      { name: '--task', type: 'string', valueHint: '<taskId>', description: 'Optional Task Space card ID (tsk_...) to auto-bind and sync.' },
      { name: '--demand', type: 'string', valueHint: '<demandId>', description: 'Optional Demand ID (dmd_...) to scope conventions/brief and auto-register the branch.' },
      { name: '--topic', type: 'string', valueHint: '<label>', description: 'Optional primary topic label for the worker chat.' },
      { name: '--subtopic', type: 'string', valueHint: '<label>', description: 'Optional subtopic display label for the worker chat.' },
      { name: '--worktree', type: 'string', valueHint: '<new|absPath>', description: '"new" (default) to provision an isolated worktree, or existing directory path.' },
      { name: '--name', type: 'string', valueHint: '<slug>', description: 'Managed worktree slug.' },
      { name: '--branch', type: 'string', valueHint: '<branch>', description: 'Git branch name (defaults to dispatch/<slug>).' },
      { name: '--base', type: 'string', valueHint: '<baseRef>', description: 'Base commit or branch ref.' },
      { name: '--repo', type: 'string', valueHint: '<absPath>', description: 'Absolute repository directory path.' },
      { name: '--role', type: 'string', valueHint: '<id|name|current>', description: 'Worker role (defaults to parent chat role).' },
      { name: '--parent', aliases: ['--parent-chat'], type: 'string', valueHint: '<chatId|current>', description: 'Coordinator parent chatId.' },
      { name: '--spec', type: 'string', valueHint: '<text>', description: 'Task specification text.' },
      { name: '--spec-file', type: 'string', valueHint: '<path>', description: 'Read task specification from UTF-8 file.' },
      { name: '--model', type: 'string', valueHint: '<provider/model>', description: 'Optional model override.' },
      { name: '--thinking', type: 'string', valueHint: '<level>', description: 'Optional thinking variant override.' },
      {
        name: '--permission',
        aliases: ['--permission-mode'],
        type: 'string',
        valueHint: '<mode>',
        enumValues: PERMISSION_MODES,
        description: 'full-access | auto | accept-edits | plan | inherit.'
      },
      { name: '--allow-paths', type: 'string', valueHint: '<csv>', description: 'Comma-separated relative path prefixes or globs allowed to change in this dispatch mandate.' },
      {
        name: '--auto-review',
        type: 'string',
        valueHint: '<none|code|code+qa>',
        enumValues: ['none', 'code', 'code+qa'],
        description: 'Read-only auto-review relay policy after dispatch done gates pass (default none).'
      },
      { name: '--fresh', type: 'boolean', description: 'Create a fresh independent worker chat instead of reusing an idle/archived peer session on the same branch (default false).' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'dispatch done',
    summary: 'Worker completion callback notifying the coordinator through the 2s quiet-window wakeup coalescer.',
    usage: 'sidera dispatch done --summary <text> [--report-file <path>] [--dispatch <dispatchId>] [--json]',
    positionals: [],
    examples: ['sidera dispatch done --summary "Implemented export and tests, commit 3d51e03" --json'],
    safetyNotes: ['Worker may only mark its own assigned dispatch done.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--summary', type: 'string', valueHint: '<text>', required: true, description: 'Concise result and verification summary.' },
      { name: '--report-file', type: 'string', valueHint: '<path>', description: 'Optional report file inside worker worktree.' },
      { name: '--dispatch', type: 'string', valueHint: '<dispatchId>', description: 'Explicit dispatchId (defaults to caller dispatch).' }
    ]
  },
  {
    command: 'dispatch ask',
    summary: 'Worker escalation/question callback pausing for coordinator reply without polling.',
    usage: 'sidera dispatch ask --question <text> [--reason blocker|scope_exceeded|design_conflict] [--dispatch <dispatchId>] [--json]',
    positionals: [],
    examples: [
      'sidera dispatch ask --question "Should empty exports preserve table headers?" --json',
      'sidera dispatch ask --reason scope_exceeded --question "Need edit access to apps/server/src/app.ts" --json'
    ],
    safetyNotes: ['End your turn immediately after calling ask; coordinator reply wakes this session.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--question', type: 'string', valueHint: '<text>', required: true, description: 'Specific blocker or decision question.' },
      {
        name: '--reason',
        type: 'string',
        valueHint: '<blocker|scope_exceeded|design_conflict>',
        enumValues: ['blocker', 'scope_exceeded', 'design_conflict'],
        description: 'Hand-back reason classification (default blocker).'
      },
      { name: '--dispatch', type: 'string', valueHint: '<dispatchId>', description: 'Explicit dispatchId (defaults to caller dispatch).' }
    ]
  },
  {
    command: 'dispatch reply',
    summary: 'Coordinator reply to a pending worker questionId, waking the waiting worker automatically.',
    usage: 'sidera dispatch reply --id <questionId> (--body <text> | --body-file <path>) [--add-allow-paths <csv>] [--retry-operation <uuid>] [--json]',
    positionals: [],
    examples: ['sidera dispatch reply --id q_0123456789abcdef --body "Keep headers and emit 0 rows." --json'],
    safetyNotes: ['Only parent coordinator or local_owner may reply.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--id', aliases: ['--question-id'], type: 'string', valueHint: '<questionId>', required: true, description: 'Pending questionId (q_...).' },
      { name: '--body', type: 'string', valueHint: '<text>', description: 'Reply message text.' },
      { name: '--body-file', type: 'string', valueHint: '<path>', description: 'Read reply text from UTF-8 file.' },
      { name: '--add-allow-paths', type: 'string', valueHint: '<csv>', description: 'Comma-separated relative path prefixes or globs to append to the dispatch mandate allowPaths.' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'dispatch list',
    summary: 'List supervised dispatches visible to the current coordinator, worker, or local owner.',
    usage: 'sidera dispatch list [--chat <id|current>] [--status running|waiting_answer|done|escalated|stopped] [--json]',
    positionals: [],
    examples: ['sidera dispatch list --status running --json'],
    safetyNotes: ['Read-only; permitted in plan mode.'],
    mutating: false,
    planAllowed: true,
    flags: [
      {
        name: '--status',
        type: 'string',
        valueHint: '<status>',
        enumValues: ['running', 'waiting_answer', 'done', 'escalated', 'stopped'],
        description: 'Filter by dispatch status.'
      }
    ]
  },
  {
    command: 'dispatch show',
    summary: 'Inspect dispatch metadata, event timeline, and live worker chat status.',
    usage: 'sidera dispatch show <dispatchId> [--json]',
    positionals: [{ name: 'dispatchId', required: true, description: 'Dispatch ID (dsp_...).' }],
    examples: ['sidera dispatch show dsp_0123456789abcdef --json'],
    safetyNotes: ['Read-only; permitted in plan mode. Enforces coordinator/worker scope.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'dispatch read',
    summary: 'Read recent conversation turns and live todoSummary from a supervised worker chat.',
    usage: 'sidera dispatch read <dispatchId> [--turns <n>] [--json]',
    positionals: [{ name: 'dispatchId', required: true, description: 'Dispatch ID (dsp_...).' }],
    examples: ['sidera dispatch read dsp_0123456789abcdef --turns 10 --json'],
    safetyNotes: ['Read-only; permitted in plan mode.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--turns', type: 'number', valueHint: '<n>', description: 'Recent turn count to return (1..200, default 10).' }
    ]
  },
  {
    command: 'dispatch send',
    summary: 'Coordinator follow-up message or interrupt sent directly to a supervised worker chat.',
    usage: 'sidera dispatch send <dispatchId> (--body <text> | --body-file <path>) [--interrupt] [--retry-operation <uuid>] [--json]',
    positionals: [{ name: 'dispatchId', required: true, description: 'Dispatch ID (dsp_...).' }],
    examples: ['sidera dispatch send dsp_0123456789abcdef --body "Also cover edge case X." --json'],
    safetyNotes: ['Resumes waiting/escalated/stopped dispatch state back to running.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--body', type: 'string', valueHint: '<text>', description: 'Follow-up instruction text.' },
      { name: '--body-file', type: 'string', valueHint: '<path>', description: 'Read instruction from UTF-8 file.' },
      { name: '--interrupt', type: 'boolean', description: 'Interrupt active turn and prioritize this message.' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'dispatch stop',
    summary: 'Halt a supervised worker without triggering an escalation wakeup back to the coordinator.',
    usage: 'sidera dispatch stop <dispatchId> [--retry-operation <uuid>] [--json]',
    positionals: [{ name: 'dispatchId', required: true, description: 'Dispatch ID (dsp_...).' }],
    examples: ['sidera dispatch stop dsp_0123456789abcdef --json'],
    safetyNotes: ['Only parent coordinator or local_owner may stop a dispatch.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'task board',
    summary: 'Show the project Task Space board, shared blackboard, live Agent pulses, and needs-me focus summary.',
    usage: 'sidera task board [--project <dir>] [--json]',
    positionals: [],
    examples: ['sidera task board --json', 'sidera task board --project /path/to/repo --json'],
    safetyNotes: ['Read-only; permitted in plan mode. Linked Git worktrees resolve to the same main repo projectKey.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Project or worktree directory path.' }
    ]
  },
  {
    command: 'task list',
    summary: 'List task cards in a project Task Space with live effectiveStatus filtering.',
    usage: 'sidera task list [--project <dir>] [--demand <demandId>] [--status backlog|in_progress|needs_me|done] [--include-archived] [--json]',
    positionals: [],
    examples: ['sidera task list --status needs_me --json'],
    safetyNotes: ['Read-only; permitted in plan mode. Filters by synthesized effectiveStatus.'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Project or worktree directory path.' },
      { name: '--demand', type: 'string', valueHint: '<demandId>', description: 'Filter tasks belonging to a specific Demand ID (dmd_...).' },
      {
        name: '--status',
        type: 'string',
        valueHint: '<status>',
        enumValues: ['backlog', 'in_progress', 'needs_me', 'done'],
        description: 'Filter by effective task status.'
      },
      { name: '--include-archived', type: 'boolean', description: 'Include soft-archived task cards.' }
    ]
  },
  {
    command: 'task get',
    summary: 'Inspect a single task card, its handoff relay timeline, and attached conversation shares.',
    usage: 'sidera task get <taskId> [--json]',
    positionals: [{ name: 'taskId', required: true, description: 'Task ID (tsk_...).' }],
    examples: ['sidera task get tsk_0123456789abcdef --json'],
    safetyNotes: ['Read-only; permitted in plan mode. Enforces project scope for agent_session callers.'],
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'task create',
    summary: 'Create a persistent task card in the project Task Space (optionally dispatching to Manager or a role).',
    usage: 'sidera task create --title <title> [--demand <demandId|new>] [--demand-only] [--category feature|bugfix|maintenance|research] [--status backlog|in_progress|needs_me|done|inbox|active|awaiting_plan] [--needs-me question|review|blocked|manual] [--subtopic <label>] [--depends-on <id1,id2>] [--commit <sha>] [--verification unverified|passed|failed] [--verification-summary <text>] [--goal <md> | --goal-file <path>] [--progress <summary>] [--owner-role <role>] [--chat <chatId>] [--branch <b>] [--worktree <path>] [--project <dir>] [--dispatch-to-manager] [--assign-role <role>] [--retry-operation <uuid>] [--json]',
    positionals: [],
    examples: [
      'sidera task create --title "Export billing CSV" --category feature --subtopic "导出" --goal "Support tax_rate_bps column" --json'
    ],
    safetyNotes: ['Denied in plan mode (403 plan_mode_readonly). Supports idempotent --retry-operation UUID.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--title', type: 'string', valueHint: '<title>', required: true, description: 'Task card title (1..160 chars).' },
      { name: '--demand', type: 'string', valueHint: '<demandId|new>', description: 'Attach to an existing Demand ID (dmd_...) or "new" to atomically create a parent Demand.' },
      { name: '--demand-only', type: 'boolean', description: 'Create only a Demand record (no subtask card) and return { demandId, demand, task: null }.' },
      {
        name: '--category',
        type: 'string',
        valueHint: '<category>',
        enumValues: ['feature', 'bugfix', 'maintenance', 'research'],
        description: 'Task category (default feature).'
      },
      {
        name: '--status',
        type: 'string',
        valueHint: '<status>',
        enumValues: ['backlog', 'in_progress', 'needs_me', 'done', 'inbox', 'active', 'awaiting_plan'],
        description: 'Initial status (task: backlog|in_progress|needs_me|done; with --demand-only: inbox|active|awaiting_plan).'
      },
      {
        name: '--needs-me',
        type: 'string',
        valueHint: '<reason>',
        enumValues: ['question', 'review', 'blocked', 'manual'],
        description: 'Reason when status is needs_me.'
      },
      { name: '--subtopic', type: 'string', valueHint: '<label>', description: 'Subtopic lane label (<=120 chars).' },
      { name: '--depends-on', type: 'string', valueHint: '<id1,id2>', description: 'Comma-separated prerequisite task IDs in the same project.' },
      { name: '--commit', type: 'string', valueHint: '<sha>', description: 'Associated Git commit SHA or revision (<=64 chars).' },
      {
        name: '--verification',
        type: 'string',
        valueHint: '<unverified|passed|failed>',
        enumValues: ['unverified', 'passed', 'failed'],
        description: 'Verification status (default unverified).'
      },
      { name: '--verification-summary', type: 'string', valueHint: '<text>', description: 'Verification gate or review summary (<=8 KiB).' },
      { name: '--goal', type: 'string', valueHint: '<md>', description: 'Goal and acceptance summary (<=16 KiB).' },
      { name: '--goal-file', type: 'string', valueHint: '<path>', description: 'Read goal summary from UTF-8 file.' },
      { name: '--progress', type: 'string', valueHint: '<summary>', description: 'Initial progress brief (<=8 KiB).' },
      { name: '--owner-role', type: 'string', valueHint: '<roleId|name>', description: 'Initial owner role UUID or name.' },
      { name: '--branch', type: 'string', valueHint: '<branch>', description: 'Associated Git branch name.' },
      { name: '--worktree', type: 'string', valueHint: '<path>', description: 'Associated worktree directory path.' },
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Project directory path.' },
      { name: '--dispatch-to-manager', type: 'boolean', description: 'Immediately hand off to the project default Manager role.' },
      { name: '--assign-role', type: 'string', valueHint: '<roleId|name>', description: 'Immediately hand off to a target role.' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'task update',
    summary: 'Update a task card status, progress brief, goal, dependencies, verification state, linked chat/branch, or archive state with optional CAS revision.',
    usage: 'sidera task update <taskId> [--demand <demandId|null>] [--title <t>] [--category feature|bugfix|maintenance|research] [--status backlog|in_progress|needs_me|done] [--needs-me question|review|blocked|manual|null] [--subtopic <label|null>] [--depends-on <id1,id2|null>] [--commit <sha|null>] [--verification unverified|passed|failed] [--verification-summary <text>] [--progress <summary>] [--goal <md> | --goal-file <path>] [--owner-role <role|null>] [--chat <chatId>] [--branch <b|null>] [--worktree <path|null>] [--archive | --unarchive] [--expected-revision <n>] [--json]',
    positionals: [{ name: 'taskId', required: true, description: 'Task ID (tsk_...).' }],
    examples: [
      'sidera task update tsk_0123456789abcdef --status in_progress --commit 3d51e03 --verification passed --progress "Implemented FTS5 retriever" --expected-revision 1 --json'
    ],
    safetyNotes: ['Denied in plan mode (403 plan_mode_readonly). Returns 409 revision_conflict on CAS mismatch.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--title', type: 'string', valueHint: '<title>', description: 'Updated task title.' },
      { name: '--demand', type: 'string', valueHint: '<demandId|null>', description: 'Rebind task to a Demand ID (dmd_...) or "null" to detach.' },
      {
        name: '--category',
        type: 'string',
        valueHint: '<category>',
        enumValues: ['feature', 'bugfix', 'maintenance', 'research'],
        description: 'Updated category.'
      },
      {
        name: '--status',
        type: 'string',
        valueHint: '<status>',
        enumValues: ['backlog', 'in_progress', 'needs_me', 'done'],
        description: 'Updated task status.'
      },
      {
        name: '--needs-me',
        type: 'string',
        valueHint: '<reason|null>',
        enumValues: ['question', 'review', 'blocked', 'manual', 'null'],
        description: 'Updated needs_me reason or "null" to clear.'
      },
      { name: '--subtopic', type: 'string', valueHint: '<label|null>', description: 'Updated subtopic lane label or "null" to clear.' },
      { name: '--depends-on', type: 'string', valueHint: '<id1,id2|null>', description: 'Comma-separated prerequisite task IDs or "null" to clear.' },
      { name: '--commit', type: 'string', valueHint: '<sha|null>', description: 'Updated commit SHA/revision or "null" to clear.' },
      {
        name: '--verification',
        type: 'string',
        valueHint: '<unverified|passed|failed>',
        enumValues: ['unverified', 'passed', 'failed'],
        description: 'Updated verification status.'
      },
      { name: '--verification-summary', type: 'string', valueHint: '<text>', description: 'Updated verification summary.' },
      { name: '--progress', type: 'string', valueHint: '<summary>', description: 'Latest concise progress summary.' },
      { name: '--goal', type: 'string', valueHint: '<md>', description: 'Updated task goal summary.' },
      { name: '--goal-file', type: 'string', valueHint: '<path>', description: 'Read updated goal from UTF-8 file.' },
      { name: '--owner-role', type: 'string', valueHint: '<roleId|name|null>', description: 'Updated owner role or "null".' },
      { name: '--branch', type: 'string', valueHint: '<branch|null>', description: 'Updated Git branch or "null".' },
      { name: '--worktree', type: 'string', valueHint: '<path|null>', description: 'Updated worktree path or "null".' },
      { name: '--archive', type: 'boolean', description: 'Soft-archive the task card.' },
      { name: '--unarchive', type: 'boolean', description: 'Restore a soft-archived task card.' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optimistic lock expected revision.' }
    ]
  },
  {
    command: 'task conventions',
    summary: 'Inspect or update project collaboration conventions (autonomy mode, branch policy, repo docs, protected paths, verification gates, review policy) and team roster.',
    usage: 'sidera task conventions [--project <dir>] [--autonomy plan_then_merge_gate|auto_until_merge_gate|full_local_auto] [--branch-policy isolated_no_merge|verify_then_merge|direct_branch] [--base-branch <name>] [--branch-prefix <prefix>] [--docs <p1,p2|null>] [--protected <g1,g2|null>] [--verify-cmd <cmd1;;cmd2|null>] [--review-policy none|code_review|code_and_ux_review] [--pool-mode all_active|selected] [--pool-roles <r1,r2|null>] [--recruiting-policy confirm_permanent_allow_ephemeral|pool_only|allow_permanent] [--default-reviewer <role|null>] [--default-verifier <role|null>] [--manager-role <role|null>] [--executor-role <role|null>] [--designer-role <role|null>] [--reviewer-role <role|null>] [--verifier-role <role|null>] [--expected-revision <n>] [--json]',
    positionals: [],
    examples: [
      'sidera task conventions --json',
      'sidera task conventions --branch-policy isolated_no_merge --base-branch main --docs ARCHITECTURE.md,AGENTS.md --protected packages/**,package*.json --verify-cmd "npm run build;;npm run typecheck" --review-policy code_review --executor-role Coder --reviewer-role Reviewer --json'
    ],
    safetyNotes: [
      'Read-only inspection (no write flags) is permitted in plan mode.',
      'Write mutations are denied in plan mode (403 plan_mode_readonly).'
    ],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Project directory path.' },
      {
        name: '--autonomy',
        type: 'string',
        valueHint: '<mode>',
        enumValues: ['plan_then_merge_gate', 'auto_until_merge_gate', 'full_local_auto'],
        description: 'Autonomy checkpoint mode (plan_then_merge_gate | auto_until_merge_gate | full_local_auto).'
      },
      {
        name: '--branch-policy',
        type: 'string',
        valueHint: '<policy>',
        enumValues: ['isolated_no_merge', 'verify_then_merge', 'direct_branch'],
        description: 'Project branch isolation policy.'
      },
      { name: '--base-branch', type: 'string', valueHint: '<name>', description: 'Base branch name (e.g. main).' },
      { name: '--branch-prefix', type: 'string', valueHint: '<prefix>', description: 'Default feature branch prefix (e.g. feat/).' },
      { name: '--docs', type: 'string', valueHint: '<p1,p2|null>', description: 'Comma-separated relative repo doc paths or "null" to clear.' },
      { name: '--protected', type: 'string', valueHint: '<g1,g2|null>', description: 'Comma-separated protected zero-diff paths/globs or "null" to clear.' },
      { name: '--verify-cmd', type: 'string', valueHint: '<cmd1;;cmd2|null>', description: 'Verification commands separated by newline or ";;", or "null" to clear.' },
      {
        name: '--review-policy',
        type: 'string',
        valueHint: '<policy>',
        enumValues: ['none', 'code_review', 'code_and_ux_review'],
        description: 'Independent review policy.'
      },
      { name: '--manager-role', type: 'string', valueHint: '<role|null>', description: 'Default Manager role UUID/name or "null".' },
      { name: '--executor-role', type: 'string', valueHint: '<role|null>', description: 'Roster Executor role UUID/name or "null".' },
      { name: '--designer-role', type: 'string', valueHint: '<role|null>', description: 'Roster Designer role UUID/name or "null".' },
      { name: '--reviewer-role', type: 'string', valueHint: '<role|null>', description: 'Roster Reviewer role UUID/name or "null".' },
      { name: '--verifier-role', type: 'string', valueHint: '<role|null>', description: 'Roster Verifier role UUID/name or "null".' },
      {
        name: '--pool-mode',
        type: 'string',
        valueHint: '<all_active|selected>',
        enumValues: ['all_active', 'selected'],
        description: 'Project Agent Pool scope (all_active | selected).'
      },
      { name: '--pool-roles', type: 'string', valueHint: '<r1,r2|null>', description: 'Comma-separated allowed permanent role UUIDs/names or "null" to clear.' },
      {
        name: '--recruiting-policy',
        type: 'string',
        valueHint: '<policy>',
        enumValues: ['confirm_permanent_allow_ephemeral', 'pool_only', 'allow_permanent'],
        description: 'Strategy A recruiting policy for agent sessions.'
      },
      { name: '--default-reviewer', type: 'string', valueHint: '<role|null>', description: 'Default Agent Pool reviewer role UUID/name or "null".' },
      { name: '--default-verifier', type: 'string', valueHint: '<role|null>', description: 'Default Agent Pool verifier role UUID/name or "null".' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optimistic lock expected space revision.' }
    ]
  },
  {
    command: 'task blackboard',
    summary: 'Read, set, or append conventions on the project shared blackboard Markdown.',
    usage: 'sidera task blackboard [--project <dir>] [--demand <demandId>] [--set <md> | --append <md> | --set-file <path> | --append-file <path>] [--next-step <text>] [--next-owner human|manager|agent|none] [--gate request_plan|request_merge] [--propose-role <json>] [--expected-revision <n>] [--json]',
    positionals: [],
    examples: [
      'sidera task blackboard --append "All CSV exports use UTF-8 with tax_rate_bps column." --json'
    ],
    safetyNotes: ['Writes (--set/--append) are denied in plan mode (403 plan_mode_readonly). Max 64 KiB.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Project directory path.' },
      { name: '--demand', type: 'string', valueHint: '<demandId>', description: 'Target Demand ID (dmd_...) to read/write its isolated briefMarkdown.' },
      { name: '--set', type: 'string', valueHint: '<md>', description: 'Replace blackboard or demand brief Markdown content.' },
      { name: '--append', type: 'string', valueHint: '<md>', description: 'Append a Markdown block to the blackboard or demand brief.' },
      { name: '--set-file', type: 'string', valueHint: '<path>', description: 'Replace blackboard or demand brief from UTF-8 file.' },
      { name: '--append-file', type: 'string', valueHint: '<path>', description: 'Append blackboard or demand brief from UTF-8 file.' },
      { name: '--next-step', type: 'string', valueHint: '<text>', description: 'Update the demand nextStepText (<=280 chars).' },
      {
        name: '--next-owner',
        type: 'string',
        valueHint: '<owner>',
        enumValues: ['human', 'manager', 'agent', 'none'],
        description: 'Update the demand nextStepOwner.'
      },
      {
        name: '--gate',
        type: 'string',
        valueHint: '<action>',
        enumValues: ['request_plan', 'request_merge'],
        description: 'Submit a demand gate request (request_plan | request_merge).'
      },
      { name: '--propose-role', type: 'string', valueHint: '<json>', description: 'JSON object or array of ProposedRoleSpec entries attached to the demand.' },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optimistic lock expected space or demand revision.' }
    ]
  },
  {
    command: 'task handoff',
    summary: 'Relay a task to another role (or record human reply/takeover/verdict), optionally creating an isolated Git worktree or snapshotting the current chat for search.',
    usage: 'sidera task handoff <taskId> [--kind role_relay|assign_role|assign_manager|human_reply|human_takeover|review_verdict] [--to-role <roleId|name>] [--to-chat <chatId>] [--note <msg> | --note-file <path>] [--share-current-chat] [--share-id <shareId>] [--create-worktree] [--worktree <path>] [--branch <b>] [--base <baseRef>] [--subtopic <label>] [--verdict approve|rework] [--expected-revision <n>] [--retry-operation <uuid>] [--json]',
    positionals: [{ name: 'taskId', required: true, description: 'Task ID (tsk_...).' }],
    examples: [
      'sidera task handoff tsk_0123456789abcdef --to-role Coder --create-worktree --branch feat/csv-export --subtopic "导出功能" --note "Design frozen, please implement" --share-current-chat --json'
    ],
    safetyNotes: ['Denied in plan mode (403 plan_mode_readonly). Delivers handoff prompt before atomic DB commit.'],
    mutating: true,
    planAllowed: false,
    flags: [
      {
        name: '--kind',
        type: 'string',
        valueHint: '<kind>',
        enumValues: ['assign_manager', 'assign_role', 'role_relay', 'human_reply', 'human_takeover', 'review_verdict'],
        description: 'Handoff kind (default role_relay).'
      },
      { name: '--to-role', type: 'string', valueHint: '<roleId|name>', description: 'Target role UUID or unique name.' },
      { name: '--to-chat', type: 'string', valueHint: '<chatId>', description: 'Existing target chat UUID.' },
      { name: '--note', type: 'string', valueHint: '<msg>', description: 'Handoff note, reply text, or review feedback.' },
      { name: '--note-file', type: 'string', valueHint: '<path>', description: 'Read handoff note from UTF-8 file.' },
      { name: '--share-current-chat', type: 'boolean', description: 'Automatically snapshot and index the source chat for on-demand search.' },
      { name: '--share-id', type: 'string', valueHint: '<shareId>', description: 'Attach an existing shareId to the handoff.' },
      { name: '--create-worktree', type: 'boolean', description: 'Fail-closed: provision an isolated managed Git worktree before starting the target role chat.' },
      { name: '--worktree', type: 'string', valueHint: '<path>', description: 'Worktree directory path for the next role.' },
      { name: '--branch', type: 'string', valueHint: '<branch>', description: 'Branch name snapshot or branch name for --create-worktree.' },
      { name: '--base', type: 'string', valueHint: '<baseRef>', description: 'Optional base branch/commit ref when --create-worktree is set.' },
      { name: '--subtopic', type: 'string', valueHint: '<label>', description: 'Optional subtopic lane label for the task and target role chat.' },
      {
        name: '--verdict',
        type: 'string',
        valueHint: '<approve|rework>',
        enumValues: ['approve', 'rework'],
        description: 'Review verdict when --kind review_verdict.'
      },
      { name: '--expected-revision', type: 'number', valueHint: '<n>', description: 'Optimistic lock expected revision.' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'task share-chat',
    aliases: ['task share'],
    summary: 'Share selected turns or a redacted summary + searchable turn snapshot to a task, project blackboard, existing chat, or new role chat.',
    usage: 'sidera task share-chat [<sourceChatId|current>] [--from-chat <chatId|current>] [--turns <1,2,3> | --summary <md> | --summary-file <path>] [--title <t>] [--note <text> | --note-file <path>] [--searchable] [--stage] (--to-task <taskId> | --to-blackboard | --to-chat <chatId> | --to-role <roleId|name> | --create-task <title>) [--worktree <dir>] [--chat-title <title>] [--project <dir>] [--retry-operation <uuid>] [--json]',
    positionals: [
      {
        name: 'sourceChatId',
        required: false,
        description: 'Optional source chat UUID or "current" (or pass --from-chat).'
      }
    ],
    examples: [
      'sidera task share-chat --from-chat current --summary "Agreed on tax_rate_bps schema" --searchable --to-task tsk_0123456789abcdef --json',
      'sidera task share-chat <sourceChatId> --to-chat <targetChatId> --note "Please implement per spec" --json',
      'sidera task share <sourceChatId> --to-role Coder --worktree /path/to/wt --chat-title "Impl" --note "Start coding" --json'
    ],
    safetyNotes: ['Denied in plan mode (403 plan_mode_readonly). Secrets are redacted before persistence and indexing.'],
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--from-chat', type: 'string', valueHint: '<chatId|current>', description: 'Source chat UUID or "current" (default current).' },
      { name: '--turns', type: 'string', valueHint: '<n,m,...>', description: 'Comma-separated 1-based turn indices to forward verbatim.' },
      { name: '--summary', type: 'string', valueHint: '<md>', description: 'Concise summary Markdown.' },
      { name: '--summary-file', type: 'string', valueHint: '<path>', description: 'Read summary Markdown from UTF-8 file.' },
      { name: '--title', type: 'string', valueHint: '<title>', description: 'Optional share snapshot title.' },
      { name: '--note', type: 'string', valueHint: '<text>', description: 'Optional trailing instruction note appended after the share block.' },
      { name: '--note-file', type: 'string', valueHint: '<path>', description: 'Read trailing instruction note from UTF-8 file.' },
      { name: '--searchable', type: 'boolean', description: 'Index all completed turns up to now for authorized FTS5 search.' },
      { name: '--stage', type: 'boolean', description: 'Stage as composer draft without triggering execution (chat targets only).' },
      { name: '--to-task', type: 'string', valueHint: '<taskId>', description: 'Attach share to an existing task card.' },
      { name: '--to-blackboard', type: 'boolean', description: 'Pin share onto the project shared blackboard.' },
      { name: '--to-chat', type: 'string', valueHint: '<chatId>', description: 'Deliver share directly to an existing target chat.' },
      { name: '--to-role', type: 'string', valueHint: '<roleId|name>', description: 'Create a new target role chat and deliver the share.' },
      { name: '--worktree', type: 'string', valueHint: '<dir>', description: 'Optional workspace/worktree directory for the newly created target chat.' },
      { name: '--chat-title', type: 'string', valueHint: '<title>', description: 'Optional chat title for the newly created target chat.' },
      { name: '--create-task', type: 'string', valueHint: '<title>', description: 'Create a new backlog task card from this share.' },
      { name: '--project', aliases: ['--dir', '--repo'], type: 'string', valueHint: '<dir>', description: 'Target project directory.' },
      { name: '--retry-operation', type: 'string', valueHint: '<uuid>', description: 'Idempotency operation UUID.' }
    ]
  },
  {
    command: 'task search-shared',
    summary: 'Search an authorized conversation share snapshot using local FTS5 BM25 + short-token hybrid matching.',
    usage: 'sidera task search-shared <shareId> <query> [--limit <n>] [--json]',
    positionals: [
      { name: 'shareId', required: true, description: 'Conversation share ID (shr_...).' },
      { name: 'query', required: true, description: 'Keywords, CJK short terms, or code identifiers.' }
    ],
    examples: ['sidera task search-shared shr_0123456789abcdef "tax_rate_bps" --limit 5 --json'],
    safetyNotes: ['Read-only; permitted in plan mode. Enforces strict ShareGrant access control (403 share_access_denied).'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--limit', type: 'number', valueHint: '<n>', description: 'Maximum matching turns to return (1..50, default 5).' }
    ]
  },
  {
    command: 'task read-shared',
    summary: 'Read a complete Q&A turn and ±window neighboring turns from an authorized conversation share snapshot.',
    usage: 'sidera task read-shared <shareId> --turn <n> [--window <w>] [--json]',
    positionals: [{ name: 'shareId', required: true, description: 'Conversation share ID (shr_...).' }],
    examples: ['sidera task read-shared shr_0123456789abcdef --turn 4 --window 1 --json'],
    safetyNotes: ['Read-only; permitted in plan mode. Enforces strict ShareGrant access control (403 share_access_denied).'],
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--turn', type: 'number', valueHint: '<n>', required: true, description: '1-based center turn index.' },
      { name: '--window', type: 'number', valueHint: '<w>', description: 'Neighbor turn window radius ±w (0..10, default 1).' }
    ]
  }
];

export function buildCommandLookup(): ReadonlyMap<string, CliCommandSpec> {
  const map = new Map<string, CliCommandSpec>();
  for (const spec of CLI_COMMAND_SPECS) {
    map.set(spec.command, spec);
    for (const alias of spec.aliases ?? []) {
      map.set(alias, spec);
    }
  }
  return map;
}

const COMMAND_LOOKUP = buildCommandLookup();

export function findCommandSpec(command: string): CliCommandSpec | undefined {
  return COMMAND_LOOKUP.get(command);
}

export function renderHelpText(commandPrefix?: string): string {
  if (commandPrefix !== undefined && commandPrefix !== '') {
    const exact = findCommandSpec(commandPrefix);
    const matching = exact
      ? [exact]
      : CLI_COMMAND_SPECS.filter(
          (spec) => spec.command === commandPrefix || spec.command.startsWith(`${commandPrefix} `)
        );
    if (matching.length === 1 && matching[0] !== undefined) {
      const spec = matching[0];
      const flagLines = [...spec.flags, ...GLOBAL_FLAGS].map(
        (flag) => `  ${flag.name}${flag.valueHint ? ` ${flag.valueHint}` : ''}  ${flag.description}`
      );
      return [
        `${spec.command} — ${spec.summary}`,
        '',
        `Usage: ${spec.usage}`,
        '',
        'Flags:',
        ...flagLines
      ].join('\n');
    }
    if (matching.length > 1) {
      return [
        `SIDERA CLI — ${commandPrefix}`,
        '',
        'Commands:',
        ...matching.map((spec) => `  ${spec.usage}  — ${spec.summary}`),
        '',
        'Global flags:',
        ...GLOBAL_FLAGS.map(
          (flag) => `  ${flag.name}${flag.valueHint ? ` ${flag.valueHint}` : ''}  ${flag.description}`
        )
      ].join('\n');
    }
  }

  return [
    'SIDERA CLI (local daemon & agent command interface)',
    '',
    'Commands:',
    ...CLI_COMMAND_SPECS.map((spec) => `  ${spec.command.padEnd(28)} ${spec.summary}`),
    '',
    'Global flags:',
    ...GLOBAL_FLAGS.map(
      (flag) => `  ${flag.name}${flag.valueHint ? ` ${flag.valueHint}` : ''}`.padEnd(24) + flag.description
    )
  ].join('\n');
}

export function buildAgentContextPayload(input: {
  readonly caller: {
    readonly mode: 'local_owner' | 'agent_session';
    readonly chatId?: string;
    readonly roleId?: string;
    readonly parentChatId?: string;
    readonly workspaceDirectory?: string;
    readonly permissionMode?: string;
    readonly dispatchId?: string | null;
    readonly orchestrationDepth: number;
    readonly studioAuthority?: boolean;
  };
  readonly baseUrl: string;
}): Record<string, unknown> {
  const isPlan = input.caller.mode === 'agent_session' && input.caller.permissionMode === 'plan';
  const isLocalOwner = input.caller.mode === 'local_owner';
  return {
    caller: input.caller,
    baseUrl: input.baseUrl,
    url: input.baseUrl,
    modeRules: {
      planModeReadOnly: isPlan,
      crossSessionIsolation:
        input.caller.mode === 'agent_session'
          ? 'Allowed only for caller chatId or direct children (parentChatId === caller.chatId).'
          : 'Unrestricted local_owner.',
      orchestrationDepthLimit: 1
    },
    commands: CLI_COMMAND_SPECS.filter((spec) => spec.command !== 'serve').map((spec) => {
      const ownerOnly = spec.ownerOnly === true;
      const studioAuthorityRequired = spec.studioAuthorityRequired === true;
      const hasStudioAuthority =
        isLocalOwner || (input.caller.studioAuthority === true && input.caller.orchestrationDepth < 1);
      const allowed =
        ownerOnly && !isLocalOwner
          ? false
          : isPlan
            ? spec.planAllowed
            : studioAuthorityRequired
              ? hasStudioAuthority
              : true;
      return {
        path: spec.command,
        command: spec.command,
        summary: spec.summary,
        usage: spec.usage,
        positionals: spec.positionals,
        flags: spec.flags.map((flag) => ({
          name: flag.name,
          type: flag.type,
          required: flag.required === true,
          ...(flag.valueHint === undefined ? {} : { valueHint: flag.valueHint }),
          ...(flag.enumValues === undefined ? {} : { enumValues: flag.enumValues }),
          description: flag.description
        })),
        examples: spec.examples,
        safetyNotes: spec.safetyNotes,
        mutating: spec.mutating,
        planAllowed: spec.planAllowed,
        ownerOnly,
        ...(studioAuthorityRequired ? { studioAuthorityRequired: true } : {}),
        allowed
      };
    }),
    guides: listBuiltinSkillGuides().map((guide) => ({
      id: guide.id,
      title: guide.title,
      summary: guide.summary
    }))
  };
}
