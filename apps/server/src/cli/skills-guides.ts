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
      '- `sidera status --json` / `sidera whoami --json`: inspect daemon health (`server`), caller identity (`caller.kind`, `chatId`, `roleId`, `roleName`, `directory`, `branch`, `permissionMode`, `orchestrationDepth`).',
      '- `sidera agent-context --json`: inspect machine-readable CLI specs derived directly from `CLI_COMMAND_SPECS`.',
      '- `sidera skills list --json` / `sidera skills get <sidera-cli|orchestration> [--json]`: inspect built-in CLI & orchestration guides.',
      '',
      '## Chat & Progress Operations',
      '- `sidera chat current --json` / `sidera chat list [--project <path>] [--branch <name>] [--role <id|name>] [--status active|archived|all] [--limit <n>] --json`',
      '- `sidera chat read [--chat <id|current>] [--turns <n>] --json` / `sidera chat search <query> [--limit <n>] --json`',
      '- `sidera chat rename <title> [--chat <id|current>] [--json]` / `sidera chat pin|unpin|unread [--chat <id|current>] --json`',
      '- `sidera chat note <text> [--status todo|in_progress|in_review|done] [--unread] [--chat <id|current>] --json`',
      '- `sidera chat directory set <absPath> [--chat <id|current>] [--retry-operation <uuid>] --json`',
      '- `sidera chat todo list|add|check|clear|set [--chat <id|current>] --json`',
      '- `sidera chat create --role <id|name> [--directory <absPath>] [--title <title>] [--parent <id|current>] [--prompt <text> | --prompt-file <path>] [--model <provider/model>] [--thinking <level>] [--permission <mode>] [--retry-operation <uuid>] --json`',
      '- `sidera chat send [<message>] [--body-file <path>] [--chat <id|current>] [--mode queue|steer|interrupt] [--retry-operation <uuid>] --json`',
      '- `sidera chat wait [--chat <id|current>] [--timeout <seconds>] --json` / `sidera chat stop [--chat <id|current>] [--retry-operation <uuid>] --json`',
      '- `sidera chat export [--chat <id|current>] [--out <filePath>] --json`',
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
    title: 'SIDERA Subtask Orchestration Boundaries',
    summary: 'Cross-session scope rules, orchestration depth limit, and plan-mode readonly gates.',
    content: [
      '# SIDERA Orchestration & Security Boundaries',
      '',
      '- **Caller Identity**: Managed agent turns authenticate exclusively via `SIDERA_CALLER_TOKEN` (with `SIDERA_URL` / `SIDERA_CLI`) or `SIDERA_SHARED_CALLER_DIR`. Agents never fall back to `localCliToken`.',
      '- **Cross-Session Isolation**: An `agent_session` caller may read or mutate only its own `chatId` or direct child chats (`parentChatId === caller.chatId`).',
      '- **Bounded Depth**: Child delegation enforces `orchestrationDepth < 1` (`403 cli_orchestration_depth_exceeded`) to prevent recursive spawning chains.',
      '- **Plan Read-Only Mode**: When effective `permissionMode === "plan"`, mutating CLI commands return `403 cli_plan_mode_readonly`; read queries and `ui open-file|open-diff` remain permitted.'
    ].join('\n')
  }
];

export function listBuiltinSkillGuides(): readonly BuiltinSkillGuide[] {
  return BUILTIN_SKILL_GUIDES;
}

export function getBuiltinSkillGuide(topic: string): BuiltinSkillGuide | undefined {
  return BUILTIN_SKILL_GUIDES.find((guide) => guide.id === topic);
}
