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
    summary: 'Operate SIDERA chats, agent notes, todos, studio catalog, and UI focus/preview via sidera CLI.',
    content: [
      '# SIDERA CLI Guide',
      '',
      'Use `sidera --json <command>` for machine-readable structured output.',
      '',
      '## Identity & Context',
      '- `sidera status --json` / `sidera whoami --json`: verify daemon URL, caller mode (`local_owner` vs `agent_session`), chat/role IDs, and permission mode.',
      '- `sidera agent-context --json`: read full CLI spec and allowed operations for the current session.',
      '',
      '## Chat & Task Operations',
      '- `sidera chat list --json`: list own chat and direct child chats.',
      '- `sidera chat get [chatId] --json`: inspect current chat status, revision, and todo summary.',
      '- `sidera chat records [chatId] --after-seq 0 --limit 100 --json`: read conversation records.',
      '- `sidera chat update-todos [chatId] --items \'[{"content":"Verify tests","status":"in_progress"}]\' --json`: update live progress todos (`[]` clears).',
      '- `sidera chat note [chatId] --text "..." [--status "..."] --json`: record an agent progress note in chat history.',
      '',
      '## UI Navigation',
      '- `sidera ui open-file [chatId] --path src/store.mjs --json`: preview a workspace file in the Web workspace drawer (allowed in plan mode).',
      '- `sidera ui open-diff [chatId] [--path <file>] [--layout unified|split] --json`: open turn diff review (allowed in plan mode).',
      '- `sidera ui open-chat <chatId> [--focus] --json`: switch UI focus to a visible chat (blocked in plan mode).'
    ].join('\n')
  },
  {
    id: 'orchestration',
    title: 'SIDERA Subtask Orchestration Boundaries',
    summary: 'Cross-session scope rules, orchestration depth limit, and plan-mode readonly gates.',
    content: [
      '# SIDERA Orchestration & Security Boundaries',
      '',
      '- **Caller Identity**: Managed agent turns authenticate exclusively via `SIDERA_CALLER_TOKEN` or `SIDERA_SHARED_CALLER_DIR`. Agents never fall back to `localCliToken`.',
      '- **Cross-Session Isolation**: An `agent_session` caller may read or mutate only its own `chatId` or direct child chats (`parentChatId === caller.chatId`).',
      '- **Bounded Depth**: Child delegation enforces `orchestrationDepth < 1` to avoid recursive spawning chains.',
      '- **Plan Read-Only Mode**: When effective `permissionMode === "plan"`, mutations return `403 cli_plan_mode_readonly`; read queries and `ui open-file|open-diff` remain permitted.'
    ].join('\n')
  }
];

export function listBuiltinSkillGuides(): readonly BuiltinSkillGuide[] {
  return BUILTIN_SKILL_GUIDES;
}

export function getBuiltinSkillGuide(topic: string): BuiltinSkillGuide | undefined {
  return BUILTIN_SKILL_GUIDES.find((guide) => guide.id === topic);
}
