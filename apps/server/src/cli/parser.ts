import {
  buildCommandLookup,
  CLI_COMMAND_SPECS,
  GLOBAL_FLAGS,
  renderHelpText,
  type CliCommandSpec,
  type CliFlagSpec
} from './specs.js';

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
  | {
      readonly kind: 'command';
      readonly command: string;
      readonly positionals: readonly string[];
      readonly flags: Readonly<Record<string, string | boolean>>;
      readonly global: CliGlobalOptions;
    };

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

function indexFlagSpecs(specs: readonly CliFlagSpec[]): ReadonlyMap<string, CliFlagSpec> {
  const map = new Map<string, CliFlagSpec>();
  for (const spec of specs) {
    map.set(spec.name, spec);
    for (const alias of spec.aliases ?? []) {
      map.set(alias, spec);
    }
  }
  return map;
}

const GLOBAL_FLAG_MAP = indexFlagSpecs(GLOBAL_FLAGS);
const COMMAND_LOOKUP = buildCommandLookup();
const MAX_COMMAND_TOKENS = Math.max(
  1,
  ...CLI_COMMAND_SPECS.flatMap((s) => [s.command, ...(s.aliases ?? [])]).map(
    (name) => name.split(' ').length
  )
);

export function isServerModeInvocation(argv: readonly string[]): boolean {
  if (argv.length === 0) return true;
  return argv[0] === 'serve';
}

function validFlagListFor(spec?: CliCommandSpec): readonly string[] {
  const globalNames = GLOBAL_FLAGS.map((flag) => flag.name);
  if (spec === undefined) return globalNames;
  return [...spec.flags.map((flag) => flag.name), ...globalNames];
}

function consumeBooleanValue(
  flagName: string,
  inlineValue: string | undefined,
  argv: readonly string[],
  indexRef: { value: number }
): { readonly ok: true; readonly value: boolean } | { readonly ok: false; readonly message: string } {
  if (inlineValue !== undefined) {
    if (inlineValue === 'true') return { ok: true, value: true };
    if (inlineValue === 'false') return { ok: true, value: false };
    return {
      ok: false,
      message: `Boolean flag '${flagName}' does not accept '${inlineValue}'.`
    };
  }
  const next = argv[indexRef.value + 1];
  if (next === 'true' || next === 'false') {
    indexRef.value += 1;
    return { ok: true, value: next === 'true' };
  }
  return { ok: true, value: true };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliOutcome {
  let json = false;
  let help = false;
  let version = false;
  let dataDir: string | undefined;
  let baseUrl: string | undefined;
  let chatId: string | undefined;

  const cleanLeading: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') break;
    if (token.startsWith('-') && token !== '-') {
      const eqIdx = token.indexOf('=');
      const rawFlag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
      const globalSpec = GLOBAL_FLAG_MAP.get(rawFlag);
      if (globalSpec === undefined) break;

      if (globalSpec.type === 'boolean') {
        const ref = { value: i };
        const parsedBool = consumeBooleanValue(globalSpec.name, inlineValue, argv, ref);
        i = ref.value;
        if (!parsedBool.ok) {
          return {
            kind: 'error',
            code: 'cli_usage_error',
            message: parsedBool.message,
            validFlags: validFlagListFor(),
            usage: 'sidera <command> [options]',
            json: json || rawFlag === '--json'
          };
        }
        if (globalSpec.name === '--json') json = parsedBool.value;
        else if (globalSpec.name === '--help') help = parsedBool.value;
        else if (globalSpec.name === '--version') version = parsedBool.value;
        continue;
      }

      const val = inlineValue ?? argv[++i];
      if (val === undefined || val.startsWith('--')) {
        return {
          kind: 'error',
          code: 'cli_usage_error',
          message: `Flag '${rawFlag}' requires a value.`,
          validFlags: validFlagListFor(),
          usage: 'sidera <command> [options]',
          json: json || argv.includes('--json')
        };
      }
      if (globalSpec.name === '--data-dir') dataDir = val;
      else if (globalSpec.name === '--url') baseUrl = val;
      else if (globalSpec.name === '--chat') chatId = val;
      continue;
    }
    cleanLeading.push(token);
  }

  // Also detect trailing --json so parse errors format as JSON when requested.
  const jsonRequested = json || argv.includes('--json');

  const partialGlobal: CliGlobalOptions = {
    json: jsonRequested,
    help,
    version,
    ...(dataDir === undefined ? {} : { dataDir }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(chatId === undefined ? {} : { chatId })
  };

  if (version && cleanLeading.length === 0) {
    return { kind: 'version', global: partialGlobal };
  }

  if (cleanLeading[0] === 'help') {
    return {
      kind: 'help',
      ...(cleanLeading.length > 1 ? { topic: cleanLeading.slice(1).join(' ') } : {}),
      global: partialGlobal
    };
  }

  let matchedSpec: CliCommandSpec | undefined;
  let consumedTokens = 0;
  for (let len = Math.min(MAX_COMMAND_TOKENS, cleanLeading.length); len >= 1; len -= 1) {
    const candidate = cleanLeading.slice(0, len).join(' ');
    const spec = COMMAND_LOOKUP.get(candidate);
    if (spec !== undefined) {
      matchedSpec = spec;
      consumedTokens = len;
      break;
    }
  }

  if (help || argv.includes('--help') || argv.includes('-h')) {
    const topic = matchedSpec?.command ?? (cleanLeading.length > 0 ? cleanLeading.join(' ') : undefined);
    return {
      kind: 'help',
      ...(topic === undefined ? {} : { topic }),
      global: { ...partialGlobal, help: true }
    };
  }

  if (matchedSpec === undefined) {
    const unknownText = cleanLeading.join(' ') || '(empty)';
    return {
      kind: 'error',
      code: 'cli_usage_error',
      message: `Unknown command '${unknownText}'. Run 'sidera --help' to inspect valid commands.`,
      validFlags: validFlagListFor(),
      usage: renderHelpText(),
      json: jsonRequested
    };
  }

  const commandFlagMap = indexFlagSpecs(matchedSpec.flags);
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
      const rawFlag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      const globalSpec = GLOBAL_FLAG_MAP.get(rawFlag);
      if (globalSpec !== undefined) {
        if (globalSpec.type === 'boolean') {
          const ref = { value: i };
          const parsedBool = consumeBooleanValue(globalSpec.name, inlineValue, argv, ref);
          i = ref.value;
          if (!parsedBool.ok) {
            return {
              kind: 'error',
              code: 'cli_usage_error',
              message: parsedBool.message,
              command: matchedSpec.command,
              validFlags: validFlagListFor(matchedSpec),
              usage: matchedSpec.usage,
              json: jsonRequested
            };
          }
          if (globalSpec.name === '--json') json = parsedBool.value;
          else if (globalSpec.name === '--help') help = parsedBool.value;
          else if (globalSpec.name === '--version') version = parsedBool.value;
          continue;
        }
        const val = inlineValue ?? argv[++i];
        if (val === undefined || val.startsWith('--')) {
          return {
            kind: 'error',
            code: 'cli_usage_error',
            message: `Flag '${rawFlag}' requires a value.`,
            command: matchedSpec.command,
            validFlags: validFlagListFor(matchedSpec),
            usage: matchedSpec.usage,
            json: jsonRequested
          };
        }
        if (globalSpec.name === '--data-dir') dataDir = val;
        else if (globalSpec.name === '--url') baseUrl = val;
        else if (globalSpec.name === '--chat') chatId = val;
        continue;
      }

      const cmdFlagSpec = commandFlagMap.get(rawFlag);
      if (cmdFlagSpec === undefined) {
        return {
          kind: 'error',
          code: 'cli_usage_error',
          message: `Unknown flag '${rawFlag}' for command '${matchedSpec.command}'.`,
          command: matchedSpec.command,
          validFlags: validFlagListFor(matchedSpec),
          usage: matchedSpec.usage,
          json: jsonRequested
        };
      }

      if (cmdFlagSpec.type === 'boolean') {
        const ref = { value: i };
        const parsedBool = consumeBooleanValue(cmdFlagSpec.name, inlineValue, argv, ref);
        i = ref.value;
        if (!parsedBool.ok) {
          return {
            kind: 'error',
            code: 'cli_usage_error',
            message: parsedBool.message,
            command: matchedSpec.command,
            validFlags: validFlagListFor(matchedSpec),
            usage: matchedSpec.usage,
            json: jsonRequested
          };
        }
        flags[cmdFlagSpec.name] = parsedBool.value;
        continue;
      }

      const value = inlineValue ?? argv[++i];
      if (value === undefined) {
        return {
          kind: 'error',
          code: 'cli_usage_error',
          message: `Flag '${rawFlag}' requires a value.`,
          command: matchedSpec.command,
          validFlags: validFlagListFor(matchedSpec),
          usage: matchedSpec.usage,
          json: jsonRequested
        };
      }
      if (cmdFlagSpec.enumValues !== undefined && !cmdFlagSpec.enumValues.includes(value)) {
        return {
          kind: 'error',
          code: 'cli_usage_error',
          message: `Flag '${rawFlag}' must be one of: ${cmdFlagSpec.enumValues.join(', ')}.`,
          command: matchedSpec.command,
          validFlags: validFlagListFor(matchedSpec),
          usage: matchedSpec.usage,
          json: jsonRequested
        };
      }
      flags[cmdFlagSpec.name] = value;
      continue;
    }

    if (sawCommandTokens < consumedTokens) {
      sawCommandTokens += 1;
      continue;
    }
    positionals.push(token);
  }

  for (const flagSpec of matchedSpec.flags) {
    if (flagSpec.required && flags[flagSpec.name] === undefined) {
      return {
        kind: 'error',
        code: 'cli_usage_error',
        message: `Missing required flag '${flagSpec.name}' for '${matchedSpec.command}'.`,
        command: matchedSpec.command,
        validFlags: validFlagListFor(matchedSpec),
        usage: matchedSpec.usage,
        json: jsonRequested
      };
    }
  }

  return {
    kind: 'command',
    command: matchedSpec.command,
    positionals,
    flags,
    global: {
      json,
      help,
      version,
      ...(dataDir === undefined ? {} : { dataDir }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(chatId === undefined ? {} : { chatId })
    }
  };
}
