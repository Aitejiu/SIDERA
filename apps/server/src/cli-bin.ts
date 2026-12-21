import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDaemonInfo } from './shared/cli-daemon.js';

interface ParsedCli {
  readonly command: string | undefined;
  readonly action: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: Record<string, unknown>;
  readonly asChatId: string | undefined;
  readonly dataDir: string;
  readonly help: boolean;
  readonly version: boolean;
}

const FLAG_ALIASES: Readonly<Record<string, string>> = {
  space: 'spaceId',
  'space-id': 'spaceId',
  space_id: 'spaceId',
  demand: 'demandId',
  'demand-id': 'demandId',
  demand_id: 'demandId',
  subtopic: 'subtopicId',
  'subtopic-id': 'subtopicId',
  subtopic_id: 'subtopicId',
  profile: 'profileId',
  'profile-id': 'profileId',
  profile_id: 'profileId',
  role: 'profile',
  'ephemeral-demand': 'ephemeralDemandId',
  ephemeral_demand: 'ephemeralDemandId',
  'target-kind': 'targetKind',
  'target-chat': 'targetChatId',
  'target-chat-id': 'targetChatId',
  'target-id': 'targetId',
  'delivery-mode': 'deliveryMode',
  'delivery_mode': 'deliveryMode',
  'source-chat': 'chatId',
  'source-chat-id': 'chatId',
  chat: 'chatId',
  turns: 'turnNumbers',
  'turn-numbers': 'turnNumbers',
  'selected-turns': 'selectedTurns',
  option: 'options',
  choice: 'options',
  choices: 'options',
  'parent-demand': 'parentDemandId',
  'parent-demand-id': 'parentDemandId',
  'target-demand': 'targetDemandId',
  'target-demand-id': 'targetDemandId',
  'plan-markdown': 'planMarkdown',
  'plan-summary': 'planSummary',
  'brief-markdown': 'briefMarkdown',
  'parent-chat': 'parentChatId',
  'worktree-path': 'worktreePath',
  'runtime-id': 'runtimeId',
  'branch-name': 'branch',
  'profile-name': 'name',
  'system-prompt': 'systemPrompt',
  'append-system-prompt': 'appendSystemPrompt',
  'skill-slugs': 'skillSlugs',
  'mcp-server-names': 'mcpServerNames',
  'preferred-runtime': 'preferredRuntimeId',
  'preferred-runtime-id': 'preferredRuntimeId',
  'commit-sha': 'commit',
  'target-chat-is': 'targetChatId',
  'no-merge': 'archiveOnly',
  spec: 'prompt',
  'allow-paths': 'allowPaths',
  'auto-review': 'autoReview',
  'depends-on': 'dependsOnTaskIds',
  verification: 'verificationStatus',
  'verification-summary': 'verificationSummary',
  'needs-me': 'needsMeReason',
  'next-step': 'nextStepText',
  'next-owner': 'nextStepOwner',
  'propose-role': 'proposeRole',
  'branch-policy': 'branchPolicy',
  'base-branch': 'baseBranch',
  'branch-prefix': 'branchPrefix',
  docs: 'docPaths',
  protected: 'protectedPaths',
  'verify-cmd': 'verificationCommands',
  'review-policy': 'reviewPolicy',
  'autonomy-mode': 'autonomyMode'
};

function kebabToCamel(value: string): string {
  return value.replace(/-([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

function parseArgs(argv: readonly string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, unknown> = {};
  let asChatId: string | undefined;
  let dataDir = process.env.SIDERA_DATA_DIR ?? path.join(os.homedir(), '.sidera-v2');
  let help = false;
  let version = false;

  const setFlag = (rawName: string, value: unknown): void => {
    const normalizedName = rawName.replace(/^-+/, '');
    if (normalizedName === 'as-chat' || normalizedName === 'as_chat' || normalizedName === 'asChatId' || normalizedName === 'as-chat-id') {
      if (typeof value === 'string' && value.trim().length > 0) asChatId = value.trim();
      return;
    }
    if (normalizedName === 'data-dir' || normalizedName === 'data_dir') {
      if (typeof value === 'string' && value.trim().length > 0) dataDir = value.trim();
      return;
    }
    if (normalizedName === 'help' || normalizedName === 'h') {
      help = true;
      return;
    }
    if (normalizedName === 'version' || normalizedName === 'v') {
      version = true;
      return;
    }
    if (normalizedName === 'json' || normalizedName === 'j') {
      flags.json = true;
      return;
    }
    const key = FLAG_ALIASES[normalizedName] ?? kebabToCamel(normalizedName);
    if (Object.hasOwn(flags, key)) {
      const existing = flags[key];
      if (Array.isArray(existing)) existing.push(value);
      else flags[key] = [existing, value];
    } else {
      flags[key] = value;
    }
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const equalIndex = arg.indexOf('=');
      if (equalIndex > 2) {
        const name = arg.slice(2, equalIndex);
        const value = arg.slice(equalIndex + 1);
        setFlag(name, value);
        continue;
      }
      const name = arg.slice(2);
      const next = argv[index + 1];
      const needsValue =
        ![
          'json',
          'j',
          'help',
          'h',
          'version',
          'v',
          'force',
          'archive-only',
          'archive',
          'no-merge',
          'promote',
          'fresh',
          'demand-only',
          'isolated'
        ].includes(name);
      if (needsValue) {
        if (next !== undefined && !next.startsWith('--')) {
          setFlag(name, next);
          index += 1;
        } else {
          setFlag(name, 'true');
        }
      } else {
        setFlag(name, 'true');
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1 && !/^-\d/.test(arg)) {
      const name = arg.slice(1);
      if (name === 'h') help = true;
      else if (name === 'v') version = true;
      else if (name === 'j') flags.json = true;
      continue;
    }
    positionals.push(arg);
  }

  const command = positionals[0];
  const action = positionals[1];
  return {
    command,
    action,
    positionals: positionals.slice(2),
    flags,
    asChatId,
    dataDir,
    help,
    version
  };
}

function printHelp(): void {
  console.log(
    [
      'SIDERA orchestration CLI (sidera)',
      '',
      'Usage: sidera [--as-chat <chatId>] [--data-dir <dir>] <command> [action] [options]',
      '',
      'Commands:',
      '  agent-context [--json]',
      '  demand list|create|update|propose-role|open-gate [options]',
      '  worktree ensure --demand <id> [--title <title>] [options]',
      '  dispatch create|status|ask|report [options]',
      '  studio role-create --id <id> --name <name> [--ephemeral-demand <demandId>]',
      '  skills list|get [slug]',
      '  share create --chat <chatId> --target-chat <chatId> [options]',
      '',
      'Caller identity priority: --as-chat <chatId> > SIDERA_CHAT_ID > process.cwd() mapping.',
      'Reads daemon endpoint and CLI token from SIDERA_DATA_DIR/l4/daemon.json (or SIDERA_API_URL).'
    ].join('\n')
  );
}

function resolveRoute(parsed: ParsedCli): string | null {
  if (!parsed.command) return null;
  const command = parsed.command.trim().toLowerCase();
  if (command === 'agent-context') return 'agent-context';
  const action = parsed.action?.trim().toLowerCase() ?? '';
  if (command === 'studio') {
    const subAction = parsed.positionals[0]?.trim().toLowerCase() ?? '';
    if (action === 'role' && subAction === 'list') return 'studio/role-list';
    if (action === 'role' && subAction === 'create') return 'studio/role-create';
    if (action === 'skill' && subAction === 'list') return 'skills/list';
    if (action === 'mcp' && subAction === 'list') return 'studio/mcp-list';
    if (action === 'runtimes' && subAction === 'list') return 'studio/runtimes-list';
    if (action === 'runtimes' && subAction === 'models') return 'studio/runtimes-models';
    if (!action) return null;
    return `studio/${action}`;
  }
  if (command === 'dispatch') {
    if (!action) return null;
    if (action === 'start') return 'dispatch/create';
    if (action === 'done') return 'dispatch/report';
    if (action === 'read' || action === 'show') return 'dispatch/status';
    return `dispatch/${action}`;
  }
  if (command === 'demand') {
    if (!action) return null;
    if (action === 'resolve-gate' || action === 'merge') return 'demand/resolve-gate';
    return `demand/${action}`;
  }
  if (command === 'worktree') {
    if (!action) return null;
    if (action === 'archive-branch') return 'worktree/archive-branch';
    if (action === 'recall') return 'worktree/recall';
    return `worktree/${action}`;
  }
  const twoPart = new Set(['task', 'skills', 'share']);
  if (twoPart.has(command)) {
    if (!action) return null;
    return `${command}/${action}`;
  }
  return null;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }
  if (parsed.version && !parsed.command) {
    console.log('sidera-cli 0.2.0');
    return;
  }
  const route = resolveRoute(parsed);
  if (!route) {
    printHelp();
    process.exitCode = 2;
    return;
  }
  const daemon = readDaemonInfo(parsed.dataDir);
  const envBaseUrl = process.env.SIDERA_API_URL?.trim();
  const baseUrl = (envBaseUrl && envBaseUrl.length > 0 ? envBaseUrl : daemon?.baseUrl ?? '').replace(
    /\/+$/,
    ''
  );
  if (!baseUrl) {
    console.error(
      `[sidera] unable to resolve server endpoint for dataDir=${parsed.dataDir}; daemon.json is missing baseUrl`
    );
    process.exitCode = 1;
    return;
  }
  const cliToken =
    process.env.SIDERA_CLI_TOKEN?.trim() || daemon?.cliToken || '';
  if (!cliToken) {
    console.error(
      `[sidera] CLI token unavailable; ensure ${path.join(parsed.dataDir, 'l4', 'daemon.json')} exists or SIDERA_CLI_TOKEN is set`
    );
    process.exitCode = 1;
    return;
  }

  const payload: Record<string, unknown> = {
    ...parsed.flags,
    cwd: process.cwd()
  };
  if (route === 'dispatch/report' && payload.status === undefined) {
    payload.status = 'completed';
  }
  if (
    route === 'demand/resolve-gate' &&
    parsed.command?.trim().toLowerCase() === 'demand' &&
    parsed.action?.trim().toLowerCase() === 'merge' &&
    payload.decision === undefined
  ) {
    payload.decision = 'approve';
  }
  if (route === 'studio/runtimes-models' && payload.runtimeId === undefined) {
    const runtimeId = parsed.positionals[1]?.trim();
    if (runtimeId) payload.runtimeId = runtimeId;
  }
  const asChatId = parsed.asChatId ?? process.env.SIDERA_CHAT_ID?.trim();
  if (asChatId && asChatId.length > 0) payload.asChatId = asChatId;

  const firstPositional = parsed.positionals[0];
  if (route === 'demand/create' && payload.title === undefined && firstPositional) {
    payload.title = firstPositional;
  } else if (route === 'demand/update' && payload.demandId === undefined && firstPositional) {
    payload.demandId = firstPositional;
  } else if (route === 'worktree/ensure' && payload.title === undefined && firstPositional) {
    payload.title = firstPositional;
  } else if (route === 'skills/get' && payload.slug === undefined && firstPositional) {
    payload.slug = firstPositional;
  } else if (route === 'task/create' && payload.title === undefined && firstPositional) {
    payload.title = firstPositional;
  } else if (route === 'task/update' && payload.taskId === undefined && firstPositional) {
    payload.taskId = firstPositional;
  } else if (route === 'task/blackboard' && firstPositional) {
    if (
      payload.briefMarkdown === undefined &&
      (payload.set !== undefined || payload.append !== undefined)
    ) {
      payload.briefMarkdown = firstPositional;
    }
  } else if (route === 'dispatch/report' && payload.summary === undefined && firstPositional) {
    payload.summary = firstPositional;
  } else if (route === 'dispatch/status' && payload.dispatchId === undefined && firstPositional) {
    payload.dispatchId = firstPositional;
  } else if (route === 'demand/resolve-gate' && payload.demandId === undefined && firstPositional) {
    payload.demandId = firstPositional;
  } else if (
    (route === 'worktree/archive-branch' || route === 'worktree/recall') &&
    payload.branch === undefined &&
    firstPositional
  ) {
    payload.branch = firstPositional;
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/cli/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sidera-cli-token': cliToken
      },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    console.error(
      `[sidera] request failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exitCode = 1;
    return;
  }
  const text = await response.text();
  let parsedBody: unknown = null;
  try {
    parsedBody = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsedBody = text;
  }
  if (!response.ok) {
    const errorRecord =
      typeof parsedBody === 'object' && parsedBody !== null
        ? (parsedBody as Record<string, unknown>)
        : {};
    const code = typeof errorRecord.error === 'string' ? errorRecord.error : 'cli_error';
    const message =
      typeof errorRecord.message === 'string' ? errorRecord.message : `HTTP ${response.status}`;
    console.error(JSON.stringify({ error: code, message, status: response.status }));
    process.exitCode = 1;
    return;
  }
  if (typeof parsedBody === 'string') {
    console.log(parsedBody);
  } else {
    console.log(JSON.stringify(parsedBody, null, 2));
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  void main().catch((err) => {
    console.error(`[sidera] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

export { parseArgs, resolveRoute };
