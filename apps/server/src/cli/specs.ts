import { listBuiltinSkillGuides } from './skills-guides.js';

export interface CliFlagSpec {
  readonly name: string;
  readonly valueHint?: string;
  readonly required?: boolean;
  readonly description: string;
}

export interface CliCommandSpec {
  readonly command: string;
  readonly summary: string;
  readonly usage: string;
  readonly mutating: boolean;
  readonly planAllowed: boolean;
  readonly flags: readonly CliFlagSpec[];
}

export const GLOBAL_FLAGS: readonly CliFlagSpec[] = [
  { name: '--json', description: 'Output machine-readable JSON.' },
  { name: '--data-dir', valueHint: '<path>', description: 'SIDERA data directory containing runtime-endpoint.json.' },
  { name: '--base-url', valueHint: '<url>', description: 'Loopback SIDERA daemon URL override.' },
  { name: '--chat', valueHint: '<uuid>', description: 'Default target chatId for single-chat commands.' },
  { name: '--help', description: 'Show help text for the command.' },
  { name: '--version', description: 'Show SIDERA CLI version.' }
];

export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
  {
    command: 'serve',
    summary: 'Start the SIDERA server (default when invoked with no subcommand).',
    usage: 'sidera [serve]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'status',
    summary: 'Show SIDERA daemon health, caller identity, and runtime/chat counts.',
    usage: 'sidera status [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'whoami',
    summary: 'Alias for `status` focused on caller mode, chatId, roleId, and permissions.',
    usage: 'sidera whoami [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'agent-context',
    summary: 'Inspect agent-callable CLI contract, permissions, caller context, and guides.',
    usage: 'sidera agent-context [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'skills list',
    summary: 'List registered skill resources.',
    usage: 'sidera skills list [--include-archived] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', description: 'Include archived skill resources.' }]
  },
  {
    command: 'skills show',
    summary: 'Show a skill resource manifest and package files by ID or exact name.',
    usage: 'sidera skills show <id-or-name> [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'skills import',
    summary: 'Import skills from a local directory into the SIDERA catalog.',
    usage: 'sidera skills import --dir <path> [--role <roleId>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--dir', valueHint: '<path>', required: true, description: 'Directory containing SKILL.md skill folders.' },
      { name: '--role', valueHint: '<roleId>', description: 'Optional role UUID to mount imported skills onto.' }
    ]
  },
  {
    command: 'skills guides',
    summary: 'Display built-in SIDERA CLI and orchestration usage guides.',
    usage: 'sidera skills guides [--topic <id>] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--topic', valueHint: '<id>', description: 'Filter to a specific guide topic (sidera-cli | orchestration).' }]
  },
  {
    command: 'chat list',
    summary: 'List visible chats (caller chat + direct child chats for agent_session).',
    usage: 'sidera chat list [--include-archived] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', description: 'Include archived chats.' }]
  },
  {
    command: 'chat get',
    summary: 'Get summary details for a chat.',
    usage: 'sidera chat get [chatId] [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'chat records',
    summary: 'Read chronological durable records of a chat.',
    usage: 'sidera chat records [chatId] [--after-seq <n>] [--limit <n>] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--after-seq', valueHint: '<n>', description: 'Return records strictly after sequence n.' },
      { name: '--limit', valueHint: '<n>', description: 'Maximum records to return (default 200).' }
    ]
  },
  {
    command: 'chat diff',
    summary: 'Inspect file changes / turn snapshot diff for a chat execution.',
    usage: 'sidera chat diff [chatId] [--execution-id <uuid>] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--execution-id', valueHint: '<uuid>', description: 'Specific executionId (defaults to latest execution).' }]
  },
  {
    command: 'chat create',
    summary: 'Create a new chat (automatically attaches parentChatId for agent_session callers).',
    usage: 'sidera chat create --role <roleId> [--title <text>] [--dir <path>] [--parent-chat <uuid>] [--permission-mode <mode>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--role', valueHint: '<roleId>', required: true, description: 'Role UUID for the new chat.' },
      { name: '--title', valueHint: '<text>', description: 'Optional initial title.' },
      { name: '--dir', valueHint: '<path>', description: 'Optional authorized workspace directory.' },
      { name: '--parent-chat', valueHint: '<uuid>', description: 'Optional parent chatId.' },
      { name: '--permission-mode', valueHint: '<mode>', description: 'full-access | auto | accept-edits | plan | inherit.' }
    ]
  },
  {
    command: 'chat send',
    summary: 'Submit a user prompt to a chat queue.',
    usage: 'sidera chat send [chatId] --text <message> [--input-id <uuid>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--text', valueHint: '<message>', required: true, description: 'Message content to send.' },
      { name: '--input-id', valueHint: '<uuid>', description: 'Optional idempotent input UUID.' }
    ]
  },
  {
    command: 'chat wait',
    summary: 'Wait event-driven for a chat to settle or timeout.',
    usage: 'sidera chat wait [chatId] [--timeout <ms>] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--timeout', valueHint: '<ms>', description: 'Maximum wait duration in ms (0 returns immediately).' }]
  },
  {
    command: 'chat interrupt',
    summary: 'Interrupt the active execution in a chat.',
    usage: 'sidera chat interrupt [chatId] [--json]',
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat resume',
    summary: 'Resume a paused chat queue.',
    usage: 'sidera chat resume [chatId] [--json]',
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'chat rename',
    summary: 'Rename a chat.',
    usage: 'sidera chat rename [chatId] --title <title> [--expected-revision <n>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--title', valueHint: '<title>', required: true, description: 'New chat title.' },
      { name: '--expected-revision', valueHint: '<n>', description: 'Optional CAS revision check.' }
    ]
  },
  {
    command: 'chat archive',
    summary: 'Archive an idle chat.',
    usage: 'sidera chat archive [chatId] [--expected-revision <n>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [{ name: '--expected-revision', valueHint: '<n>', description: 'Expected chat revision (defaults to current revision).' }]
  },
  {
    command: 'chat set-pinned',
    summary: 'Pin or unpin an active chat.',
    usage: 'sidera chat set-pinned [chatId] --pinned <true|false> [--json]',
    mutating: true,
    planAllowed: false,
    flags: [{ name: '--pinned', valueHint: '<true|false>', required: true, description: 'Pin state.' }]
  },
  {
    command: 'chat update-settings',
    summary: 'Update chat overrides (model, thinking, permissionMode).',
    usage: 'sidera chat update-settings [chatId] [--model <provider/model>] [--thinking <variant>] [--permission-mode <mode>] [--expected-revision <n>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--model', valueHint: '<provider/model>', description: 'Override model selection or "null" to clear.' },
      { name: '--thinking', valueHint: '<variant>', description: 'Override thinking variant or "null" to clear.' },
      { name: '--permission-mode', valueHint: '<mode>', description: 'Permission mode or "null" to clear.' },
      { name: '--expected-revision', valueHint: '<n>', description: 'Expected chat revision (defaults to current revision).' }
    ]
  },
  {
    command: 'chat update-todos',
    summary: 'Update or clear live chat todo summary items.',
    usage: 'sidera chat update-todos [chatId] --items <json> [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--items', valueHint: '<json>', required: true, description: 'JSON array of {content,status,activeForm?} items ("[]" clears).' }
    ]
  },
  {
    command: 'chat note',
    summary: 'Append an agent progress note record to chat history.',
    usage: 'sidera chat note [chatId] --text <text> [--status <status>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--text', valueHint: '<text>', required: true, description: 'Note text.' },
      { name: '--status', valueHint: '<status>', description: 'Optional short status badge.' }
    ]
  },
  {
    command: 'studio roles list',
    summary: 'List studio roles.',
    usage: 'sidera studio roles list [--include-archived] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', description: 'Include archived roles.' }]
  },
  {
    command: 'studio roles show',
    summary: 'Inspect a studio role by roleId.',
    usage: 'sidera studio roles show <roleId> [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio roles update',
    summary: 'Update a studio role metadata or runtime assignment.',
    usage: 'sidera studio roles update <roleId> --expected-revision <n> [--name <n>] [--description <d>] [--instructions <i>] [--runtime-config-id <uuid>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--expected-revision', valueHint: '<n>', required: true, description: 'Current role revision.' },
      { name: '--name', valueHint: '<name>', description: 'Updated role name.' },
      { name: '--description', valueHint: '<text>', description: 'Updated description.' },
      { name: '--instructions', valueHint: '<text>', description: 'Updated instructions.' },
      { name: '--runtime-config-id', valueHint: '<uuid>', description: 'Runtime config UUID or "null" to clear.' }
    ]
  },
  {
    command: 'studio roles set-runtime-config',
    summary: 'Bind or unbind a role runtimeConfigId.',
    usage: 'sidera studio roles set-runtime-config <roleId> --runtime-config-id <uuid|null> --expected-revision <n> [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--runtime-config-id', valueHint: '<uuid|null>', required: true, description: 'Runtime config UUID or "null".' },
      { name: '--expected-revision', valueHint: '<n>', required: true, description: 'Current role revision.' }
    ]
  },
  {
    command: 'studio runtimes list',
    summary: 'List registered CLI runtimes and brand preferences.',
    usage: 'sidera studio runtimes list [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio runtimes models',
    summary: 'Inspect available models for a registered runtimeId.',
    usage: 'sidera studio runtimes models <runtimeId> [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio runtimes status',
    summary: 'Inspect native auth/quota status for a registered runtimeId.',
    usage: 'sidera studio runtimes status <runtimeId> [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'studio resources list',
    summary: 'List catalog resources.',
    usage: 'sidera studio resources list [--include-archived] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', description: 'Include archived resources.' }]
  },
  {
    command: 'studio mcp list',
    summary: 'List MCP resources without exposing credential plaintext.',
    usage: 'sidera studio mcp list [--include-archived] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--include-archived', description: 'Include archived MCP resources.' }]
  },
  {
    command: 'studio mcp probe',
    summary: 'Probe an MCP server definition or saved resourceId.',
    usage: 'sidera studio mcp probe --mcp-id <resourceId> [--timeout <ms>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [
      { name: '--mcp-id', valueHint: '<uuid>', required: true, description: 'Saved MCP resource UUID.' },
      { name: '--timeout', valueHint: '<ms>', description: 'Probe timeout in ms (500..30000).' }
    ]
  },
  {
    command: 'studio memory list',
    summary: 'List managed memory connections (non-secret metadata only).',
    usage: 'sidera studio memory list [--json]',
    mutating: false,
    planAllowed: true,
    flags: []
  },
  {
    command: 'ui open-chat',
    summary: 'Navigate/focus the connected Web UI on a visible chat.',
    usage: 'sidera ui open-chat [chatId] [--focus <true|false>] [--json]',
    mutating: true,
    planAllowed: false,
    flags: [{ name: '--focus', valueHint: '<true|false>', description: 'Whether to focus the chat workspace (default true).' }]
  },
  {
    command: 'ui mark-unread',
    summary: 'Mark a chat as unread in connected Web UI sessions.',
    usage: 'sidera ui mark-unread [chatId] [--json]',
    mutating: true,
    planAllowed: false,
    flags: []
  },
  {
    command: 'ui open-file',
    summary: 'Open a workspace file preview in the chat drawer (supports bare filenames e.g. store.mjs).',
    usage: 'sidera ui open-file [chatId] --path <file> [--json]',
    mutating: false,
    planAllowed: true,
    flags: [{ name: '--path', valueHint: '<file>', required: true, description: 'Repo-relative path or unique filename.' }]
  },
  {
    command: 'ui open-diff',
    summary: 'Open the turn diff review drawer in unified or split layout.',
    usage: 'sidera ui open-diff [chatId] [--path <file>] [--layout <unified|split>] [--execution-id <uuid>] [--json]',
    mutating: false,
    planAllowed: true,
    flags: [
      { name: '--path', valueHint: '<file>', description: 'Optional file path within the diff.' },
      { name: '--layout', valueHint: '<unified|split>', description: 'Preferred diff layout.' },
      { name: '--execution-id', valueHint: '<uuid>', description: 'Optional specific executionId.' }
    ]
  }
];

export function findCommandSpec(command: string): CliCommandSpec | undefined {
  return CLI_COMMAND_SPECS.find((spec) => spec.command === command);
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
    readonly orchestrationDepth: number;
  };
  readonly baseUrl: string;
}): Record<string, unknown> {
  const isPlan = input.caller.mode === 'agent_session' && input.caller.permissionMode === 'plan';
  return {
    caller: input.caller,
    baseUrl: input.baseUrl,
    modeRules: {
      planModeReadOnly: isPlan,
      crossSessionIsolation:
        input.caller.mode === 'agent_session'
          ? 'Allowed only for caller chatId or direct children (parentChatId === caller.chatId).'
          : 'Unrestricted local_owner.',
      orchestrationDepthLimit: 1
    },
    commands: CLI_COMMAND_SPECS.filter((spec) => spec.command !== 'serve').map((spec) => ({
      command: spec.command,
      usage: spec.usage,
      summary: spec.summary,
      allowed: isPlan ? spec.planAllowed : true,
      flags: spec.flags.map((flag) => flag.name)
    })),
    guides: listBuiltinSkillGuides().map((guide) => ({
      id: guide.id,
      title: guide.title,
      summary: guide.summary
    }))
  };
}
