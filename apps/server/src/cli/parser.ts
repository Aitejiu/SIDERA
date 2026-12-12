import { findCommandSpec, GLOBAL_FLAGS, renderHelpText } from './specs.js';

export interface CliGlobalOptions {
  readonly json: boolean;
  readonly help: boolean;
  readonly version: boolean;
  readonly dataDir?: string;
  readonly baseUrl?: string;
  readonly chatId?: string;
}

export type ParsedCliAction =
  | { readonly kind: 'help'; readonly topic?: string; readonly global: CliGlobalOptions }
  | { readonly kind: 'version'; readonly global: CliGlobalOptions }
  | { readonly kind: 'command'; readonly command: string; readonly positionals: readonly string[]; readonly flags: Readonly<Record<string, string | boolean>>; readonly global: CliGlobalOptions };

export interface CliParseFailure {
  readonly kind: 'error';
  readonly code: 'cli_usage_error';
  readonly message: string;
  readonly command?: string;
  readonly validFlags: readonly string[];
  readonly usage: string;
  readonly json: boolean;
}

export type ParsedCliOutcome = ParsedCliAction | CliParseFailure;

const VALUE_FLAGS_BY_COMMAND: Readonly<Record<string, ReadonlySet<string>>> = {
  'status': new Set([]),
  'whoami': new Set([]),
  'agent-context': new Set([]),
  'skills list': new Set([]),
  'skills show': new Set([]),
  'skills import': new Set(['--dir', '--role']),
  'skills guides': new Set(['--topic']),
  'chat list': new Set([]),
  'chat get': new Set([]),
  'chat records': new Set(['--after-seq', '--limit']),
  'chat diff': new Set(['--execution-id']),
  'chat create': new Set(['--role', '--title', '--dir', '--parent-chat', '--permission-mode']),
  'chat send': new Set(['--text', '--input-id']),
  'chat wait': new Set(['--timeout']),
  'chat interrupt': new Set([]),
  'chat resume': new Set([]),
  'chat rename': new Set(['--title', '--expected-revision']),
  'chat archive': new Set(['--expected-revision']),
  'chat set-pinned': new Set(['--pinned']),
  'chat update-settings': new Set(['--model', '--thinking', '--permission-mode', '--expected-revision']),
  'chat update-todos': new Set(['--items']),
  'chat note': new Set(['--text', '--status']),
  'studio roles list': new Set([]),
  'studio roles show': new Set([]),
  'studio roles update': new Set(['--expected-revision', '--name', '--description', '--instructions', '--runtime-config-id']),
  'studio roles set-runtime-config': new Set(['--runtime-config-id', '--expected-revision']),
  'studio runtimes list': new Set([]),
  'studio runtimes models': new Set([]),
  'studio runtimes status': new Set([]),
  'studio resources list': new Set([]),
  'studio mcp list': new Set([]),
  'studio mcp probe': new Set(['--mcp-id', '--timeout']),
  'studio memory list': new Set([]),
  'ui open-chat': new Set(['--focus']),
  'ui mark-unread': new Set([]),
  'ui open-file': new Set(['--path']),
  'ui open-diff': new Set(['--path', '--layout', '--execution-id'])
};

const BOOLEAN_FLAGS_BY_COMMAND: Readonly<Record<string, ReadonlySet<string>>> = {
  'skills list': new Set(['--include-archived']),
  'chat list': new Set(['--include-archived']),
  'studio roles list': new Set(['--include-archived']),
  'studio resources list': new Set(['--include-archived']),
  'studio mcp list': new Set(['--include-archived'])
};

const GLOBAL_VALUE_FLAGS = new Set(['--data-dir', '--base-url', '--chat']);
const GLOBAL_BOOL_FLAGS = new Set(['--json', '--help', '-h', '--version']);

const THREE_TOKEN_COMMANDS = new Set([
  'studio roles list',
  'studio roles show',
  'studio roles update',
  'studio roles set-runtime-config',
  'studio runtimes list',
  'studio runtimes models',
  'studio runtimes status',
  'studio resources list',
  'studio mcp list',
  'studio mcp probe',
  'studio memory list'
]);

const TWO_TOKEN_COMMANDS = new Set([
  'skills list',
  'skills show',
  'skills import',
  'skills guides',
  'chat list',
  'chat get',
  'chat records',
  'chat diff',
  'chat create',
  'chat send',
  'chat wait',
  'chat interrupt',
  'chat resume',
  'chat rename',
  'chat archive',
  'chat set-pinned',
  'chat update-settings',
  'chat update-todos',
  'chat note',
  'ui open-chat',
  'ui mark-unread',
  'ui open-file',
  'ui open-diff'
]);

const ONE_TOKEN_COMMANDS = new Set(['status', 'whoami', 'agent-context']);

export function isServerModeInvocation(argv: readonly string[]): boolean {
  if (argv.length === 0) return true;
  return argv[0] === 'serve';
}

function validFlagListFor(command?: string): readonly string[] {
  const globalNames = GLOBAL_FLAGS.map((flag) => flag.name);
  if (command === undefined) return globalNames;
  const spec = findCommandSpec(command);
  if (spec === undefined) return globalNames;
  return [...spec.flags.map((flag) => flag.name), ...globalNames];
}

export function parseCliArgs(argv: readonly string[]): ParsedCliOutcome {
  let json = argv.includes('--json');
  let help = false;
  let version = false;
  let dataDir: string | undefined;
  let baseUrl: string | undefined;
  let chatId: string | undefined;

  const bareTokens: string[] = [];
  const rawFlagPairs: { readonly name: string; readonly explicitValue?: string }[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      bareTokens.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      bareTokens.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (flagName === '--json') {
      json = true;
      continue;
    }
    if (flagName === '--help' || flagName === '-h') {
      help = true;
      continue;
    }
    if (flagName === '--version') {
      version = true;
      continue;
    }
    if (GLOBAL_VALUE_FLAGS.has(flagName)) {
      const value = inlineValue ?? argv[++i];
      if (value === undefined || value.startsWith('--')) {
        return {
          kind: 'error',
          code: 'cli_usage_error',
          message: `Flag '${flagName}' requires a value.`,
          validFlags: validFlagListFor(),
          usage: 'sidera <command> [options]',
          json
        };
      }
      if (flagName === '--data-dir') dataDir = value;
      else if (flagName === '--base-url') baseUrl = value;
      else if (flagName === '--chat') chatId = value;
      continue;
    }

    rawFlagPairs.push({
      name: flagName,
      ...(inlineValue === undefined ? {} : { explicitValue: inlineValue }),
      ...(inlineValue === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith('--')
        ? { nextIndex: i + 1 }
        : {})
    } as { readonly name: string; readonly explicitValue?: string });
    // Note: command-specific parsing below resolves whether non-inline next tokens belong to value vs bool flags.
  }

  // Re-scan cleanly once command is identified if mixed positionals/flags are present.
  const global: CliGlobalOptions = {
    json,
    help,
    version,
    ...(dataDir === undefined ? {} : { dataDir }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(chatId === undefined ? {} : { chatId })
  };

  if (version && bareTokens.length === 0) {
    return { kind: 'version', global };
  }

  // Extract leading non-flag command tokens cleanly before validating command-specific flags.
  const cleanLeading: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') break;
    if (token.startsWith('-')) {
      const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
      if (GLOBAL_BOOL_FLAGS.has(flagName)) continue;
      if (GLOBAL_VALUE_FLAGS.has(flagName)) {
        if (!token.includes('=')) i += 1;
        continue;
      }
      break;
    }
    cleanLeading.push(token);
  }

  if (cleanLeading[0] === 'help') {
    return {
      kind: 'help',
      ...(cleanLeading.length > 1 ? { topic: cleanLeading.slice(1).join(' ') } : {}),
      global
    };
  }

  let command: string | undefined;
  let consumedTokens = 0;
  if (cleanLeading.length >= 3 && THREE_TOKEN_COMMANDS.has(cleanLeading.slice(0, 3).join(' '))) {
    command = cleanLeading.slice(0, 3).join(' ');
    consumedTokens = 3;
  } else if (cleanLeading.length >= 2 && TWO_TOKEN_COMMANDS.has(cleanLeading.slice(0, 2).join(' '))) {
    command = cleanLeading.slice(0, 2).join(' ');
    consumedTokens = 2;
  } else if (cleanLeading.length >= 1 && ONE_TOKEN_COMMANDS.has(cleanLeading[0]!)) {
    command = cleanLeading[0]!;
    consumedTokens = 1;
  }

  if (help) {
    const topic = command ?? (cleanLeading.length > 0 ? cleanLeading.join(' ') : undefined);
    return {
      kind: 'help',
      ...(topic === undefined ? {} : { topic }),
      global
    };
  }

  if (command === undefined) {
    const unknownText = cleanLeading.join(' ') || '(empty)';
    return {
      kind: 'error',
      code: 'cli_usage_error',
      message: `Unknown command '${unknownText}'. Run 'sidera --help' to inspect valid commands.`,
      validFlags: validFlagListFor(),
      usage: renderHelpText(),
      json
    };
  }

  const allowedValueFlags = VALUE_FLAGS_BY_COMMAND[command] ?? new Set<string>();
  const allowedBoolFlags = BOOLEAN_FLAGS_BY_COMMAND[command] ?? new Set<string>();
  const spec = findCommandSpec(command);

  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let sawCommandTokens = 0;
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!afterDoubleDash && token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith('-') && token !== '-') {
      const eqIdx = token.indexOf('=');
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (GLOBAL_BOOL_FLAGS.has(flagName)) continue;
      if (GLOBAL_VALUE_FLAGS.has(flagName)) {
        if (inlineValue === undefined) i += 1;
        continue;
      }
      if (allowedBoolFlags.has(flagName)) {
        if (inlineValue !== undefined) {
          if (inlineValue !== 'true' && inlineValue !== 'false') {
            return {
              kind: 'error',
              code: 'cli_usage_error',
              message: `Boolean flag '${flagName}' does not accept '${inlineValue}'.`,
              command,
              validFlags: validFlagListFor(command),
              usage: spec?.usage ?? command,
              json
            };
          }
          flags[flagName] = inlineValue === 'true';
        } else {
          flags[flagName] = true;
        }
        continue;
      }
      if (allowedValueFlags.has(flagName)) {
        const value = inlineValue ?? argv[++i];
        if (value === undefined) {
          return {
            kind: 'error',
            code: 'cli_usage_error',
            message: `Flag '${flagName}' requires a value.`,
            command,
            validFlags: validFlagListFor(command),
            usage: spec?.usage ?? command,
            json
          };
        }
        flags[flagName] = value;
        continue;
      }

      return {
        kind: 'error',
        code: 'cli_usage_error',
        message: `Unknown flag '${flagName}' for command '${command}'.`,
        command,
        validFlags: validFlagListFor(command),
        usage: spec?.usage ?? command,
        json
      };
    }

    if (sawCommandTokens < consumedTokens) {
      sawCommandTokens += 1;
      continue;
    }
    positionals.push(token);
  }

  if (rawFlagPairs.length === -1) {
    // Unreachable guard avoided; rawFlagPairs above was exploratory only.
  }

  if (spec !== undefined) {
    for (const flagSpec of spec.flags) {
      if (flagSpec.required && flags[flagSpec.name] === undefined) {
        return {
          kind: 'error',
          code: 'cli_usage_error',
          message: `Missing required flag '${flagSpec.name}' for '${command}'.`,
          command,
          validFlags: validFlagListFor(command),
          usage: spec.usage,
          json
        };
      }
    }
  }

  return {
    kind: 'command',
    command,
    positionals,
    flags,
    global
  };
}
