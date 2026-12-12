import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { resolveDataDir } from '../config.js';
import { CliClientError, createCliHttpClient, resolveCliConnection } from './client.js';
import { parseCliArgs } from './parser.js';
import { getBuiltinSkillGuide, listBuiltinSkillGuides } from './skills-guides.js';
import { findCommandSpec, renderHelpText } from './specs.js';

export const SIDERA_CLI_VERSION = '0.1.0';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface CliIoOptions {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly fetch?: typeof fetch;
}

function parseOptionalInt(
  raw: string | boolean | undefined,
  flagName: string
): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num)) {
    throw new CliClientError('cli_usage_error', `Flag '${flagName}' must be an integer.`, 2);
  }
  return num;
}

function parseOptionalBoolean(
  raw: string | boolean | undefined,
  flagName: string
): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new CliClientError('cli_usage_error', `Flag '${flagName}' must be 'true' or 'false'.`, 2);
}

function resolveChatIdArg(
  positionals: readonly string[],
  globalChatId: string | undefined,
  defaultChatId: string | undefined,
  command: string
): string {
  const candidate =
    positionals[0] && positionals[0] !== 'self'
      ? positionals[0]
      : globalChatId ?? defaultChatId;
  if (candidate === undefined || !UUID_PATTERN.test(candidate)) {
    throw new CliClientError(
      'cli_usage_error',
      `Command '${command}' requires a valid chat UUID (pass <chatId> or --chat <uuid>).`,
      2
    );
  }
  return candidate;
}

function resolveRequiredPositional(
  positionals: readonly string[],
  index: number,
  label: string,
  command: string
): string {
  const value = positionals[index]?.trim();
  if (!value) {
    throw new CliClientError(
      'cli_usage_error',
      `Command '${command}' requires positional <${label}>.`,
      2
    );
  }
  return value;
}

function printSuccess(
  json: boolean,
  data: unknown,
  humanFormatter: () => string,
  stdout: (s: string) => void
): void {
  if (json) {
    stdout(`${JSON.stringify({ ok: true, data }, null, 2)}\n`);
  } else {
    stdout(`${humanFormatter()}\n`);
  }
}

export async function runSideraCli(
  argv: readonly string[],
  io: CliIoOptions = {}
): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();

  const parsed = parseCliArgs(argv);
  if (parsed.kind === 'error') {
    if (parsed.json) {
      stderr(
        `${JSON.stringify(
          {
            ok: false,
            error: {
              code: parsed.code,
              message: parsed.message,
              ...(parsed.command === undefined ? {} : { command: parsed.command }),
              validFlags: parsed.validFlags,
              usage: parsed.usage
            }
          },
          null,
          2
        )}\n`
      );
    } else {
      stderr(
        `Error (${parsed.code}): ${parsed.message}\nUsage: ${parsed.usage}\nValid flags: ${parsed.validFlags.join(', ')}\n`
      );
    }
    return 2;
  }

  if (parsed.kind === 'version') {
    printSuccess(
      parsed.global.json,
      { version: SIDERA_CLI_VERSION },
      () => `sidera ${SIDERA_CLI_VERSION}`,
      stdout
    );
    return 0;
  }

  if (parsed.kind === 'help') {
    const text = renderHelpText(parsed.topic);
    printSuccess(parsed.global.json, { help: text, ...(parsed.topic ? { topic: parsed.topic } : {}) }, () => text, stdout);
    return 0;
  }

  // `skills guides` works both offline and online without touching daemon state.
  if (parsed.command === 'skills guides') {
    const topic =
      typeof parsed.flags['--topic'] === 'string' ? parsed.flags['--topic'].trim() : undefined;
    if (topic !== undefined) {
      const guide = getBuiltinSkillGuide(topic);
      if (guide === undefined) {
        const msg = `Unknown guide topic '${topic}'. Available: sidera-cli, orchestration.`;
        if (parsed.global.json) {
          stderr(`${JSON.stringify({ ok: false, error: { code: 'not_found', message: msg } })}\n`);
        } else {
          stderr(`Error: ${msg}\n`);
        }
        return 1;
      }
      printSuccess(parsed.global.json, guide, () => guide.content, stdout);
      return 0;
    }
    const guides = listBuiltinSkillGuides();
    printSuccess(
      parsed.global.json,
      guides,
      () => guides.map((g) => `- ${g.id}: ${g.summary}`).join('\n'),
      stdout
    );
    return 0;
  }

  const dataDir =
    parsed.global.dataDir !== undefined
      ? path.resolve(cwd, parsed.global.dataDir)
      : resolveDataDir(env);
  let exitCode = 1;

  try {
    const connection = resolveCliConnection({
      dataDir,
      ...(parsed.global.baseUrl === undefined ? {} : { baseUrl: parsed.global.baseUrl }),
      env
    });
    const client = createCliHttpClient(connection, io.fetch ?? fetch);
    const { command, positionals, flags, global } = parsed;

    let data: unknown;
    switch (command) {
      case 'status':
      case 'whoami': {
        data = await client.request('GET', '/api/cli/status');
        break;
      }
      case 'agent-context': {
        data = await client.request('GET', '/api/cli/agent-context');
        break;
      }
      case 'skills list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/skills${qs}`);
        break;
      }
      case 'skills show': {
        const idOrName = resolveRequiredPositional(positionals, 0, 'id-or-name', command);
        data = await client.request('GET', `/api/cli/skills/${encodeURIComponent(idOrName)}`);
        break;
      }
      case 'skills import': {
        const rawDir = String(flags['--dir']);
        const resolvedDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(cwd, rawDir);
        const roleId = typeof flags['--role'] === 'string' ? flags['--role'].trim() : undefined;
        data = await client.request('POST', '/api/cli/skills/import', {
          directory: resolvedDir,
          ...(roleId === undefined ? {} : { roleId })
        });
        break;
      }
      case 'chat list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/chats${qs}`);
        break;
      }
      case 'chat get': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}`);
        break;
      }
      case 'chat records': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const params = new URLSearchParams();
        const afterSeq = parseOptionalInt(flags['--after-seq'], '--after-seq');
        const limit = parseOptionalInt(flags['--limit'], '--limit');
        if (afterSeq !== undefined) params.set('afterSequence', String(afterSeq));
        if (limit !== undefined) params.set('limit', String(limit));
        const qs = params.toString() === '' ? '' : `?${params.toString()}`;
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}/records${qs}`);
        break;
      }
      case 'chat diff': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const execId =
          typeof flags['--execution-id'] === 'string' ? flags['--execution-id'].trim() : undefined;
        const qs = execId === undefined ? '' : `?executionId=${encodeURIComponent(execId)}`;
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}/diff${qs}`);
        break;
      }
      case 'chat create': {
        const roleId = String(flags['--role']).trim();
        const rawDir = typeof flags['--dir'] === 'string' ? flags['--dir'].trim() : undefined;
        const directory =
          rawDir === undefined
            ? undefined
            : path.isAbsolute(rawDir)
              ? rawDir
              : path.resolve(cwd, rawDir);
        data = await client.request('POST', '/api/cli/chats', {
          roleId,
          ...(typeof flags['--title'] === 'string' ? { title: flags['--title'] } : {}),
          ...(directory === undefined ? {} : { directory }),
          ...(typeof flags['--parent-chat'] === 'string'
            ? { parentChatId: flags['--parent-chat'].trim() }
            : {}),
          ...(typeof flags['--permission-mode'] === 'string'
            ? { permissionMode: flags['--permission-mode'].trim() }
            : {})
        });
        break;
      }
      case 'chat send': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const text = String(flags['--text']);
        const inputId =
          typeof flags['--input-id'] === 'string' ? flags['--input-id'].trim() : randomUUID();
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/messages`, {
          inputId,
          text
        });
        break;
      }
      case 'chat wait': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const timeoutMs = parseOptionalInt(flags['--timeout'], '--timeout');
        const qs = timeoutMs === undefined ? '' : `?timeoutMs=${timeoutMs}`;
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}/wait${qs}`);
        break;
      }
      case 'chat interrupt': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/interrupt`, {});
        break;
      }
      case 'chat resume': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/resume`, {});
        break;
      }
      case 'chat rename': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/rename`, {
          title: String(flags['--title']),
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        });
        break;
      }
      case 'chat archive': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/archive`, {
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        });
        break;
      }
      case 'chat set-pinned': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const pinned = parseOptionalBoolean(flags['--pinned'], '--pinned');
        if (pinned === undefined) {
          throw new CliClientError('cli_usage_error', "'--pinned' must be 'true' or 'false'.", 2);
        }
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/pin`, {
          pinned
        });
        break;
      }
      case 'chat update-settings': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const payload: Record<string, unknown> = {
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        };
        if (typeof flags['--model'] === 'string') {
          const rawModel = flags['--model'].trim();
          if (rawModel === 'null') {
            payload.model = null;
          } else {
            const slash = rawModel.indexOf('/');
            if (slash <= 0 || slash === rawModel.length - 1) {
              throw new CliClientError(
                'cli_usage_error',
                "'--model' must be '<providerId>/<modelId>' or 'null'.",
                2
              );
            }
            payload.model = {
              providerId: rawModel.slice(0, slash),
              modelId: rawModel.slice(slash + 1)
            };
          }
        }
        if (typeof flags['--thinking'] === 'string') {
          const rawThinking = flags['--thinking'].trim();
          payload.thinking = rawThinking === 'null' ? null : { variant: rawThinking };
        }
        if (typeof flags['--permission-mode'] === 'string') {
          const rawPerm = flags['--permission-mode'].trim();
          payload.permissionMode = rawPerm === 'null' ? null : rawPerm;
        }
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/settings`, payload);
        break;
      }
      case 'chat update-todos': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        let items: unknown;
        try {
          items = JSON.parse(String(flags['--items'])) as unknown;
        } catch {
          throw new CliClientError('cli_usage_error', "'--items' must be valid JSON.", 2);
        }
        if (!Array.isArray(items)) {
          throw new CliClientError('cli_usage_error', "'--items' must be a JSON array.", 2);
        }
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/todos`, {
          items
        });
        break;
      }
      case 'chat note': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/note`, {
          text: String(flags['--text']),
          ...(typeof flags['--status'] === 'string' ? { status: flags['--status'] } : {})
        });
        break;
      }
      case 'studio roles list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/studio/roles${qs}`);
        break;
      }
      case 'studio roles show': {
        const roleId = resolveRequiredPositional(positionals, 0, 'roleId', command);
        data = await client.request('GET', `/api/cli/studio/roles/${encodeURIComponent(roleId)}`);
        break;
      }
      case 'studio roles update': {
        const roleId = resolveRequiredPositional(positionals, 0, 'roleId', command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const payload: Record<string, unknown> = { expectedRevision };
        if (typeof flags['--name'] === 'string') payload.name = flags['--name'];
        if (typeof flags['--description'] === 'string') payload.description = flags['--description'];
        if (typeof flags['--instructions'] === 'string') payload.instructions = flags['--instructions'];
        if (typeof flags['--runtime-config-id'] === 'string') {
          const rc = flags['--runtime-config-id'].trim();
          payload.runtimeConfigId = rc === 'null' ? null : rc;
        }
        data = await client.request(
          'POST',
          `/api/cli/studio/roles/${encodeURIComponent(roleId)}/update`,
          payload
        );
        break;
      }
      case 'studio roles set-runtime-config': {
        const roleId = resolveRequiredPositional(positionals, 0, 'roleId', command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const rawRc = String(flags['--runtime-config-id']).trim();
        data = await client.request(
          'POST',
          `/api/cli/studio/roles/${encodeURIComponent(roleId)}/runtime-config`,
          {
            expectedRevision,
            runtimeConfigId: rawRc === 'null' ? null : rawRc
          }
        );
        break;
      }
      case 'studio runtimes list': {
        data = await client.request('GET', '/api/cli/studio/runtimes');
        break;
      }
      case 'studio runtimes models': {
        const runtimeId = resolveRequiredPositional(positionals, 0, 'runtimeId', command);
        data = await client.request(
          'GET',
          `/api/cli/studio/runtimes/${encodeURIComponent(runtimeId)}/models`
        );
        break;
      }
      case 'studio runtimes status': {
        const runtimeId = resolveRequiredPositional(positionals, 0, 'runtimeId', command);
        data = await client.request(
          'GET',
          `/api/cli/studio/runtimes/${encodeURIComponent(runtimeId)}/status`
        );
        break;
      }
      case 'studio resources list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/studio/resources${qs}`);
        break;
      }
      case 'studio mcp list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/studio/mcp${qs}`);
        break;
      }
      case 'studio mcp probe': {
        const mcpId = String(flags['--mcp-id']).trim();
        const timeoutMs = parseOptionalInt(flags['--timeout'], '--timeout');
        data = await client.request('POST', '/api/cli/studio/mcp/probe', {
          resourceId: mcpId,
          ...(timeoutMs === undefined ? {} : { timeoutMs })
        });
        break;
      }
      case 'studio memory list': {
        data = await client.request('GET', '/api/cli/studio/memory');
        break;
      }
      case 'ui open-chat': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const focus = parseOptionalBoolean(flags['--focus'], '--focus') ?? true;
        data = await client.request('POST', '/api/cli/ui/open-chat', { chatId: cid, focus });
        break;
      }
      case 'ui mark-unread': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', '/api/cli/ui/mark-unread', { chatId: cid });
        break;
      }
      case 'ui open-file': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', '/api/cli/ui/open-file', {
          chatId: cid,
          path: String(flags['--path'])
        });
        break;
      }
      case 'ui open-diff': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', '/api/cli/ui/open-diff', {
          chatId: cid,
          ...(typeof flags['--path'] === 'string' ? { path: flags['--path'] } : {}),
          ...(typeof flags['--layout'] === 'string' ? { layout: flags['--layout'].trim() } : {}),
          ...(typeof flags['--execution-id'] === 'string'
            ? { executionId: flags['--execution-id'].trim() }
            : {})
        });
        break;
      }
      default: {
        throw new CliClientError('cli_usage_error', `Unsupported command '${command}'.`, 2);
      }
    }

    printSuccess(parsed.global.json, data, () => JSON.stringify(data, null, 2), stdout);
    return 0;
  } catch (error) {
    if (error instanceof CliClientError) {
      if (error.statusCode === 2 && error.code === 'cli_usage_error') {
        exitCode = 2;
      }
      const spec = findCommandSpec(parsed.command);
      if (parsed.global.json) {
        stderr(
          `${JSON.stringify(
            {
              ok: false,
              error: {
                code: error.code,
                message: error.message,
                ...(error.statusCode !== undefined && error.statusCode !== 2
                  ? { httpStatus: error.statusCode }
                  : {}),
                ...(exitCode === 2 && spec !== undefined
                  ? {
                      validFlags: spec.flags.map((f) => f.name),
                      usage: spec.usage
                    }
                  : {})
              }
            },
            null,
            2
          )}\n`
        );
      } else {
        stderr(`Error (${error.code}): ${error.message}\n`);
        if (exitCode === 2 && spec !== undefined) {
          stderr(`Usage: ${spec.usage}\n`);
        }
      }
      return exitCode;
    }
    const message = error instanceof Error ? error.message : 'Unexpected CLI error.';
    if (parsed.global.json) {
      stderr(`${JSON.stringify({ ok: false, error: { code: 'cli_failed', message } }, null, 2)}\n`);
    } else {
      stderr(`Error: ${message}\n`);
    }
    return 1;
  }
}
