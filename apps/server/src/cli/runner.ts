import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { resolveDataDir } from '../config.js';
import {
  CliClientError,
  createCliHttpClient,
  resolveCliConnection,
  type ResolvedCliConnection
} from './client.js';
import {
  getDaemonStatus,
  installDaemon,
  readDaemonLogs,
  restartDaemon,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
  validateDaemonHost,
  validateDaemonLabel,
  validateDaemonLogLines,
  validateDaemonLogStream,
  validateDaemonMode,
  validateDaemonPort,
  validateDaemonTimeoutSec,
  type DaemonCommandRunner,
  type DaemonRuntimeContext
} from './daemon.js';
import { isLoopbackHttpUrl } from './endpoint.js';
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
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly uid?: number;
  readonly daemonCommandRunner?: DaemonCommandRunner;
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

function parseOptionalNumber(
  raw: string | boolean | undefined,
  flagName: string
): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new CliClientError('cli_usage_error', `Flag '${flagName}' must be a finite number.`, 2);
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

function resolveOptionalUuidFlag(
  raw: string | boolean | undefined,
  flagName: string
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const val = raw.trim();
  if (!UUID_PATTERN.test(val)) {
    throw new CliClientError('cli_usage_error', `Flag '${flagName}' must be a valid UUID.`, 2);
  }
  return val;
}

function resolveChatIdArg(
  positionals: readonly string[],
  globalChatId: string | undefined,
  defaultChatId: string | undefined,
  command: string
): string {
  const fromGlobal =
    globalChatId === 'current' || globalChatId === 'self' ? defaultChatId : globalChatId;
  const rawPos = positionals[0];
  const fromPos =
    rawPos === 'current' || rawPos === 'self' ? defaultChatId : rawPos;
  const candidate = fromGlobal ?? fromPos ?? defaultChatId;
  if (candidate === undefined || !UUID_PATTERN.test(candidate)) {
    throw new CliClientError(
      'cli_usage_error',
      `Command '${command}' requires a valid chat UUID (pass --chat <uuid|current>).`,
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

function resolveAbsPath(rawPath: string, cwd: string): string {
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
}

function readUtf8OptionFile(rawFile: string, cwd: string, flagName: string): string {
  const target = resolveAbsPath(rawFile.trim(), cwd);
  try {
    return readFileSync(target, 'utf8');
  } catch (error) {
    throw new CliClientError(
      'cli_usage_error',
      `Unable to read ${flagName} file '${target}': ${error instanceof Error ? error.message : String(error)}`,
      2
    );
  }
}

function parseLinesRange(raw: string): { readonly lineStart: number; readonly lineEnd?: number } {
  const match = /^(\d+)(?:-(\d+))?$/.exec(raw.trim());
  if (!match) {
    throw new CliClientError(
      'cli_usage_error',
      "Flag '--lines' must be '<line>' or '<start>-<end>' with positive integers.",
      2
    );
  }
  const start = Number(match[1]);
  const end = match[2] === undefined ? undefined : Number(match[2]);
  if (!Number.isInteger(start) || start < 1 || (end !== undefined && (!Number.isInteger(end) || end < start))) {
    throw new CliClientError(
      'cli_usage_error',
      "Flag '--lines' must satisfy 1 <= start <= end.",
      2
    );
  }
  return { lineStart: start, ...(end === undefined ? {} : { lineEnd: end }) };
}

function parseTurnIndexList(raw: string): readonly number[] {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new CliClientError(
      'cli_usage_error',
      "Flag '--turns' must be a comma-separated list of positive turn numbers (e.g. 1,2,4).",
      2
    );
  }
  const indices: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new CliClientError(
        'cli_usage_error',
        `Invalid turn number '${part}' in '--turns'; expected positive integers.`,
        2
      );
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1) {
      throw new CliClientError(
        'cli_usage_error',
        `Turn number '${part}' in '--turns' must be >= 1.`,
        2
      );
    }
    indices.push(n);
  }
  return indices;
}

async function requestTaskSpacePatch<T = unknown>(
  connection: ResolvedCliConnection,
  fetchImpl: typeof fetch,
  pathname: string,
  body: unknown
): Promise<T> {
  const targetUrl = new URL(pathname, connection.baseUrl).toString();
  if (!isLoopbackHttpUrl(targetUrl)) {
    throw new CliClientError(
      'cli_loopback_required',
      `Refusing non-loopback target URL: ${targetUrl}`
    );
  }
  let response: Response;
  try {
    response = await fetchImpl(targetUrl, {
      method: 'PATCH',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-sidera-cli-token': connection.token
      },
      body: JSON.stringify(body)
    });
  } catch (error) {
    throw new CliClientError(
      'daemon_unreachable',
      error instanceof Error ? error.message : 'Failed to reach SIDERA daemon.'
    );
  }
  let parsed: unknown;
  try {
    parsed = (await response.json()) as unknown;
  } catch {
    throw new CliClientError(
      'invalid_server_response',
      `SIDERA server returned non-JSON response (${response.status}).`,
      response.status
    );
  }
  const record =
    typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  if (!response.ok) {
    const errObj =
      typeof record.error === 'object' && record.error !== null
        ? (record.error as Record<string, unknown>)
        : undefined;
    const code =
      typeof errObj?.code === 'string'
        ? errObj.code
        : typeof record.error === 'string'
          ? record.error
          : `http_${response.status}`;
    const message =
      typeof errObj?.message === 'string'
        ? errObj.message
        : typeof record.message === 'string'
          ? record.message
          : `Request failed with HTTP ${response.status}.`;
    throw new CliClientError(code, message, response.status);
  }
  return (record.data !== undefined ? record.data : parsed) as T;
}

function resolveTaskProjectParam(
  flags: Readonly<Record<string, string | boolean>>,
  connectionMode: 'local_owner' | 'agent_session',
  cwd: string
): string | undefined {
  if (typeof flags['--project'] === 'string' && flags['--project'].trim() !== '') {
    return resolveAbsPath(flags['--project'].trim(), cwd);
  }
  return connectionMode === 'local_owner' ? cwd : undefined;
}

function parseCommaSeparatedList(raw: string): readonly string[] {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null') return [];
  return trimmed
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseCommandList(raw: string): readonly string[] {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null') return [];
  return trimmed
    .split(/\r?\n|;;/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatTaskLine(task: Record<string, unknown>): string {
  const id = String(task.taskId ?? '');
  const eff = String(task.effectiveStatus ?? task.status ?? '');
  const cat = String(task.category ?? '');
  const title = String(task.title ?? '');
  const subtopic = typeof task.subtopic === 'string' && task.subtopic ? ` {${task.subtopic}}` : '';
  const branch = typeof task.branch === 'string' && task.branch ? ` [${task.branch}]` : '';
  const commit = typeof task.commitSha === 'string' && task.commitSha ? ` @${task.commitSha.slice(0, 8)}` : '';
  const verify =
    task.verificationStatus === 'passed'
      ? ' [verified]'
      : task.verificationStatus === 'failed'
        ? ' [verify:failed]'
        : '';
  const reason =
    eff === 'needs_me' && typeof task.effectiveNeedsMeReason === 'string'
      ? ` (${task.effectiveNeedsMeReason})`
      : '';
  return `- ${id} [${eff}${reason}] (${cat}) ${title}${subtopic}${branch}${commit}${verify}`;
}

function printSuccess(
  json: boolean,
  data: unknown,
  humanFormatter: () => string,
  stdout: (s: string) => void,
  topLevelExtras?: Readonly<Record<string, unknown>>
): void {
  if (json) {
    stdout(`${JSON.stringify({ ok: true, ...(topLevelExtras ?? {}), data }, null, 2)}\n`);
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
    printSuccess(
      parsed.global.json,
      { help: text, ...(parsed.topic ? { topic: parsed.topic } : {}) },
      () => text,
      stdout
    );
    return 0;
  }

  // `skills list` & `skills get` work offline and online cleanly for built-in CLI guides.
  if (parsed.command === 'skills list') {
    const guides = listBuiltinSkillGuides().map((g) => ({
      id: g.id,
      title: g.title,
      summary: g.summary
    }));
    printSuccess(
      parsed.global.json,
      guides,
      () => guides.map((g) => `- ${g.id}: ${g.summary}`).join('\n'),
      stdout
    );
    return 0;
  }

  if (parsed.command === 'skills get') {
    const topic =
      (typeof parsed.flags['--topic'] === 'string' ? parsed.flags['--topic'].trim() : undefined) ||
      parsed.positionals[0]?.trim();
    if (!topic) {
      const msg = "Command 'skills get' requires <sidera-cli|orchestration>.";
      if (parsed.global.json) {
        stderr(`${JSON.stringify({ ok: false, error: { code: 'cli_usage_error', message: msg } })}\n`);
      } else {
        stderr(`Error (cli_usage_error): ${msg}\n`);
      }
      return 2;
    }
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

  const dataDir =
    parsed.global.dataDir !== undefined
      ? path.resolve(cwd, parsed.global.dataDir)
      : resolveDataDir(env, {
          ...(io.platform === undefined ? {} : { platform: io.platform }),
          ...(io.homeDir === undefined ? {} : { homeDirectory: io.homeDir })
        });
  let exitCode = 1;

  try {
    const { command, positionals, flags, global } = parsed;

    if (command.startsWith('daemon ')) {
      if (positionals.length > 0) {
        throw new CliClientError(
          'cli_usage_error',
          `Command '${command}' does not accept positional arguments.`,
          2
        );
      }
      if (global.baseUrl !== undefined && !isLoopbackHttpUrl(global.baseUrl)) {
        throw new CliClientError(
          'cli_loopback_required',
          `Refusing non-loopback SIDERA baseUrl '${global.baseUrl}'.`
        );
      }
      const daemonCtx: DaemonRuntimeContext = {
        dataDir,
        ...(global.baseUrl === undefined ? {} : { baseUrlOverride: global.baseUrl }),
        cwd,
        env,
        ...(io.platform === undefined ? {} : { platform: io.platform }),
        ...(io.homeDir === undefined ? {} : { homeDir: io.homeDir }),
        ...(io.uid === undefined ? {} : { uid: io.uid }),
        ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
        ...(io.daemonCommandRunner === undefined ? {} : { commandRunner: io.daemonCommandRunner })
      };

      const label =
        typeof flags['--label'] === 'string' ? validateDaemonLabel(flags['--label']) : undefined;
      const serviceDir =
        typeof flags['--service-dir'] === 'string' ? flags['--service-dir'] : undefined;
      const host =
        typeof flags['--host'] === 'string' ? validateDaemonHost(flags['--host']) : undefined;
      const port =
        flags['--port'] !== undefined
          ? validateDaemonPort(parseOptionalInt(flags['--port'], '--port'))
          : undefined;
      const timeoutSec =
        flags['--timeout'] !== undefined
          ? validateDaemonTimeoutSec(parseOptionalNumber(flags['--timeout'], '--timeout'))
          : undefined;
      const mode =
        typeof flags['--mode'] === 'string' ? validateDaemonMode(flags['--mode']) : undefined;

      let daemonData: unknown;
      let daemonHumanOutput: (() => string) | undefined;

      switch (command) {
        case 'daemon status': {
          const status = await getDaemonStatus(daemonCtx, {
            ...(label === undefined ? {} : { label }),
            ...(serviceDir === undefined ? {} : { serviceDir })
          });
          daemonData = status;
          daemonHumanOutput = () =>
            [
              `SIDERA daemon: ${status.running ? `running (${status.mode}${status.pid !== null ? `, pid=${status.pid}` : ''})` : 'stopped'}`,
              `URL: ${status.url ?? 'none'}`,
              `Supervisor: ${status.supervisor} (installed=${status.installed}, loaded=${status.loaded}, managed=${status.managed})`,
              `Descriptor: ${status.serviceFilePath}`,
              `Data dir: ${status.dataDir}`,
              `Logs: ${status.logsDir}`
            ].join('\n');
          break;
        }
        case 'daemon install': {
          const noStart = parseOptionalBoolean(flags['--no-start'], '--no-start') === true;
          const installed = await installDaemon(daemonCtx, {
            ...(label === undefined ? {} : { label }),
            ...(serviceDir === undefined ? {} : { serviceDir }),
            ...(host === undefined ? {} : { host }),
            ...(port === undefined ? {} : { port }),
            start: !noStart
          });
          daemonData = installed;
          daemonHumanOutput = () =>
            `Installed SIDERA ${installed.supervisor} daemon '${installed.label}' at ${installed.serviceFilePath} (${installed.host}:${installed.port}, started=${installed.started}).`;
          break;
        }
        case 'daemon uninstall': {
          const uninstalled = await uninstallDaemon(daemonCtx, {
            ...(label === undefined ? {} : { label }),
            ...(serviceDir === undefined ? {} : { serviceDir })
          });
          daemonData = uninstalled;
          daemonHumanOutput = () =>
            uninstalled.removed
              ? `Uninstalled SIDERA ${uninstalled.supervisor} daemon '${uninstalled.label}' (${uninstalled.serviceFilePath}).`
              : `SIDERA daemon '${uninstalled.label}' was not installed (${uninstalled.serviceFilePath}).`;
          break;
        }
        case 'daemon start': {
          const started = await startDaemon(daemonCtx, {
            ...(label === undefined ? {} : { label }),
            ...(serviceDir === undefined ? {} : { serviceDir }),
            ...(host === undefined ? {} : { host }),
            ...(port === undefined ? {} : { port }),
            ...(mode === undefined ? {} : { mode }),
            ...(timeoutSec === undefined ? {} : { timeoutSec })
          });
          daemonData = started;
          daemonHumanOutput = () =>
            started.alreadyRunning
              ? `SIDERA daemon already running (${started.mode}, pid=${started.pid ?? 'unknown'}, url=${started.url ?? 'unknown'}).`
              : `Started SIDERA daemon (${started.mode}, pid=${started.pid ?? 'managed'}, url=${started.url ?? 'pending'}).`;
          break;
        }
        case 'daemon stop': {
          const stopped = await stopDaemon(daemonCtx, {
            ...(label === undefined ? {} : { label }),
            ...(serviceDir === undefined ? {} : { serviceDir }),
            ...(timeoutSec === undefined ? {} : { timeoutSec })
          });
          daemonData = stopped;
          daemonHumanOutput = () =>
            stopped.alreadyStopped
              ? `SIDERA daemon is already stopped${stopped.foreignPidIgnored !== null ? ` (preserved unrelated PID ${stopped.foreignPidIgnored})` : ''}.`
              : `Stopped SIDERA daemon (${stopped.mode}, pid=${stopped.pid ?? 'unknown'}).`;
          break;
        }
        case 'daemon restart': {
          const restarted = await restartDaemon(daemonCtx, {
            ...(label === undefined ? {} : { label }),
            ...(serviceDir === undefined ? {} : { serviceDir }),
            ...(host === undefined ? {} : { host }),
            ...(port === undefined ? {} : { port }),
            ...(mode === undefined ? {} : { mode }),
            ...(timeoutSec === undefined ? {} : { timeoutSec })
          });
          daemonData = restarted;
          daemonHumanOutput = () =>
            `Restarted SIDERA daemon (${restarted.mode}, pid=${restarted.pid ?? 'managed'}, url=${restarted.url ?? 'pending'}).`;
          break;
        }
        case 'daemon logs': {
          const lines =
            flags['--lines'] !== undefined
              ? validateDaemonLogLines(parseOptionalInt(flags['--lines'], '--lines'))
              : undefined;
          const stream =
            typeof flags['--stream'] === 'string'
              ? validateDaemonLogStream(flags['--stream'])
              : undefined;
          const logs = await readDaemonLogs(daemonCtx, {
            ...(lines === undefined ? {} : { lines }),
            ...(stream === undefined ? {} : { stream })
          });
          daemonData = logs;
          daemonHumanOutput = () =>
            logs.entries.length === 0
              ? `(no daemon log entries under ${logs.logsDir})`
              : logs.entries
                  .map((entry) =>
                    logs.stream === 'both' ? `[${entry.stream}] ${entry.text}` : entry.text
                  )
                  .join('\n');
          break;
        }
        default: {
          throw new CliClientError('cli_usage_error', `Unsupported command '${command}'.`, 2);
        }
      }

      printSuccess(
        global.json,
        daemonData,
        daemonHumanOutput ?? (() => JSON.stringify(daemonData, null, 2)),
        stdout
      );
      return 0;
    }

    const connection = resolveCliConnection({
      dataDir,
      ...(parsed.global.baseUrl === undefined ? {} : { baseUrl: parsed.global.baseUrl }),
      env
    });
    const client = createCliHttpClient(connection, io.fetch ?? fetch);

    let data: unknown;
    let humanOutput: (() => string) | undefined;
    let topLevelExtras: Record<string, unknown> | undefined;

    switch (command) {
      case 'status':
      case 'whoami': {
        const res = (await client.request<Record<string, unknown>>('GET', '/api/cli/status')) ?? {};
        data = res;
        if (res.server !== undefined && res.caller !== undefined) {
          topLevelExtras = { server: res.server, caller: res.caller };
        }
        break;
      }
      case 'agent-context': {
        data = await client.request('GET', '/api/cli/agent-context');
        break;
      }
      case 'chat current': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}`);
        break;
      }
      case 'chat list': {
        const params = new URLSearchParams();
        if (flags['--include-archived'] === true) params.set('includeArchived', 'true');
        if (typeof flags['--status'] === 'string') params.set('status', flags['--status']);
        if (typeof flags['--project'] === 'string') params.set('project', flags['--project']);
        if (typeof flags['--branch'] === 'string') params.set('branch', flags['--branch']);
        if (typeof flags['--topic'] === 'string') params.set('topic', flags['--topic']);
        if (typeof flags['--subtopic'] === 'string') params.set('subtopic', flags['--subtopic']);
        if (typeof flags['--role'] === 'string') params.set('role', flags['--role']);
        const limit = parseOptionalInt(flags['--limit'], '--limit');
        if (limit !== undefined) params.set('limit', String(limit));
        const qs = params.toString() === '' ? '' : `?${params.toString()}`;
        data = await client.request('GET', `/api/cli/chats${qs}`);
        break;
      }
      case 'chat read': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const turns = parseOptionalInt(flags['--turns'], '--turns');
        const qs = turns === undefined ? '' : `?turns=${turns}`;
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}/read${qs}`);
        break;
      }
      case 'chat search': {
        const query = resolveRequiredPositional(positionals, 0, 'query', command);
        const params = new URLSearchParams({ q: query });
        const limit = parseOptionalInt(flags['--limit'], '--limit');
        if (limit !== undefined) params.set('limit', String(limit));
        data = await client.request('GET', `/api/cli/chats/search?${params.toString()}`);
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
        const execId = resolveOptionalUuidFlag(flags['--execution-id'], '--execution-id');
        const qs = execId === undefined ? '' : `?executionId=${encodeURIComponent(execId)}`;
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}/diff${qs}`);
        break;
      }
      case 'chat rename': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const title =
          typeof flags['--title'] === 'string' && flags['--title'].trim() !== ''
            ? flags['--title'].trim()
            : resolveRequiredPositional(positionals, 0, 'title', command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/rename`, {
          title,
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        });
        break;
      }
      case 'chat topic set': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const clear = parseOptionalBoolean(flags['--clear'], '--clear') === true;
        const rawTopic =
          typeof flags['--topic'] === 'string'
            ? flags['--topic'].trim()
            : positionals[0]?.trim() ?? '';
        if (clear && rawTopic !== '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat topic set' accepts either <topic> or --clear, not both.",
            2
          );
        }
        if (!clear && rawTopic === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat topic set' requires <topic> (or --topic <label>) or --clear.",
            2
          );
        }
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/metadata`, {
          topic: clear ? null : rawTopic,
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        });
        break;
      }
      case 'chat topic rename': {
        const clear = parseOptionalBoolean(flags['--clear'], '--clear') === true;
        const rawTo =
          typeof flags['--to'] === 'string'
            ? flags['--to'].trim()
            : positionals[0]?.trim() ?? '';
        if (clear && rawTo !== '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat topic rename' accepts either --to <topic> or --clear, not both.",
            2
          );
        }
        if (!clear && rawTo === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat topic rename' requires --to <topic> or --clear.",
            2
          );
        }
        const projectDirectory =
          typeof flags['--project'] === 'string' && flags['--project'].trim() !== ''
            ? resolveAbsPath(flags['--project'].trim(), cwd)
            : undefined;
        const fromTopic =
          typeof flags['--from'] === 'string' && flags['--from'].trim() !== ''
            ? flags['--from'].trim()
            : undefined;
        data = await client.request('POST', '/api/cli/chats/topics/rename', {
          scope: 'topic',
          toTopic: clear ? null : rawTo,
          ...(fromTopic === undefined ? {} : { fromTopic }),
          ...(projectDirectory === undefined ? {} : { projectDirectory })
        });
        break;
      }
      case 'chat subtopic set': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const clear = parseOptionalBoolean(flags['--clear'], '--clear') === true;
        const rawSubtopic =
          typeof flags['--subtopic'] === 'string'
            ? flags['--subtopic'].trim()
            : positionals[0]?.trim() ?? '';
        if (clear && rawSubtopic !== '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat subtopic set' accepts either <subtopic> or --clear, not both.",
            2
          );
        }
        if (!clear && rawSubtopic === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat subtopic set' requires <subtopic> (or --subtopic <label>) or --clear.",
            2
          );
        }
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/metadata`, {
          subtopic: clear ? null : rawSubtopic,
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        });
        break;
      }
      case 'chat subtopic rename': {
        const clear = parseOptionalBoolean(flags['--clear'], '--clear') === true;
        const rawTo =
          typeof flags['--to'] === 'string'
            ? flags['--to'].trim()
            : positionals[0]?.trim() ?? '';
        if (clear && rawTo !== '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat subtopic rename' accepts either --to <subtopic> or --clear, not both.",
            2
          );
        }
        if (!clear && rawTo === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat subtopic rename' requires --to <subtopic> or --clear.",
            2
          );
        }
        const projectDirectory =
          typeof flags['--project'] === 'string' && flags['--project'].trim() !== ''
            ? resolveAbsPath(flags['--project'].trim(), cwd)
            : undefined;
        const fromSubtopic =
          typeof flags['--from'] === 'string' && flags['--from'].trim() !== ''
            ? flags['--from'].trim()
            : undefined;
        const branch =
          typeof flags['--branch'] === 'string' && flags['--branch'].trim() !== ''
            ? flags['--branch'].trim()
            : undefined;
        data = await client.request('POST', '/api/cli/chats/topics/rename', {
          scope: 'subtopic',
          toSubtopic: clear ? null : rawTo,
          ...(fromSubtopic === undefined ? {} : { fromSubtopic }),
          ...(branch === undefined ? {} : { branch }),
          ...(projectDirectory === undefined ? {} : { projectDirectory })
        });
        break;
      }
      case 'chat summarize-title': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request(
          'POST',
          `/api/cli/chats/${encodeURIComponent(cid)}/summarize-title`,
          {}
        );
        break;
      }
      case 'chat pin':
      case 'chat unpin': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/pin`, {
          pinned: command === 'chat pin'
        });
        break;
      }
      case 'chat unread': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/unread`, {});
        break;
      }
      case 'chat note': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const text =
          typeof flags['--text'] === 'string' && flags['--text'].trim() !== ''
            ? flags['--text']
            : resolveRequiredPositional(positionals, 0, 'text', command);
        const unread = parseOptionalBoolean(flags['--unread'], '--unread');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/note`, {
          text,
          ...(typeof flags['--status'] === 'string' ? { status: flags['--status'] } : {}),
          ...(unread === undefined ? {} : { unread })
        });
        break;
      }
      case 'chat directory set': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const rawDir = resolveRequiredPositional(positionals, 0, 'absPath', command);
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/directory`, {
          directory: resolveAbsPath(rawDir, cwd),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'chat todo list': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const summary = await client.request<Record<string, unknown>>(
          'GET',
          `/api/cli/chats/${encodeURIComponent(cid)}`
        );
        data = { chatId: cid, todoSummary: summary.todoSummary ?? { items: [], total: 0, inProgress: 0, completed: 0 } };
        break;
      }
      case 'chat todo set': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const rawJson =
          typeof flags['--items-json'] === 'string'
            ? flags['--items-json']
            : typeof flags['--items-file'] === 'string'
              ? readUtf8OptionFile(flags['--items-file'], cwd, '--items-file')
              : undefined;
        if (rawJson === undefined) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat todo set' requires --items-json <json> or --items-file <path>.",
            2
          );
        }
        let items: unknown;
        try {
          items = JSON.parse(rawJson) as unknown;
        } catch {
          throw new CliClientError('cli_usage_error', 'Todo items must be valid JSON.', 2);
        }
        if (!Array.isArray(items)) {
          throw new CliClientError('cli_usage_error', 'Todo items must be a JSON array.', 2);
        }
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/todos`, { items });
        break;
      }
      case 'chat todo add': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const content = resolveRequiredPositional(positionals, 0, 'content', command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/todos`, {
          action: 'add',
          content,
          ...(typeof flags['--status'] === 'string' ? { status: flags['--status'] } : {}),
          ...(typeof flags['--active-form'] === 'string' ? { activeForm: flags['--active-form'] } : {})
        });
        break;
      }
      case 'chat todo check': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const target = resolveRequiredPositional(positionals, 0, 'target', command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/todos`, {
          action: 'check',
          target,
          ...(typeof flags['--status'] === 'string' ? { status: flags['--status'] } : {})
        });
        break;
      }
      case 'chat todo clear': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/todos`, {
          action: 'clear'
        });
        break;
      }
      case 'chat create': {
        const role = String(flags['--role']).trim();
        const directory =
          typeof flags['--directory'] === 'string'
            ? resolveAbsPath(flags['--directory'].trim(), cwd)
            : undefined;
        const rawPrompt =
          typeof flags['--prompt'] === 'string'
            ? flags['--prompt']
            : typeof flags['--prompt-file'] === 'string'
              ? readUtf8OptionFile(flags['--prompt-file'], cwd, '--prompt-file')
              : undefined;
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', '/api/cli/chats', {
          role,
          ...(typeof flags['--title'] === 'string' ? { title: flags['--title'] } : {}),
          ...(typeof flags['--topic'] === 'string' && flags['--topic'].trim() !== ''
            ? { topic: flags['--topic'].trim() }
            : {}),
          ...(typeof flags['--subtopic'] === 'string' && flags['--subtopic'].trim() !== ''
            ? { subtopic: flags['--subtopic'].trim() }
            : {}),
          ...(directory === undefined ? {} : { directory }),
          ...(typeof flags['--parent'] === 'string' ? { parentChatId: flags['--parent'].trim() } : {}),
          ...(rawPrompt === undefined ? {} : { prompt: rawPrompt }),
          ...(typeof flags['--model'] === 'string' ? { model: flags['--model'].trim() } : {}),
          ...(typeof flags['--thinking'] === 'string' ? { thinking: flags['--thinking'].trim() } : {}),
          ...(typeof flags['--permission'] === 'string'
            ? { permissionMode: flags['--permission'].trim() }
            : {}),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'chat send': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const text =
          typeof flags['--body-file'] === 'string'
            ? readUtf8OptionFile(flags['--body-file'], cwd, '--body-file')
            : typeof flags['--text'] === 'string'
              ? flags['--text']
              : positionals[0];
        if (text === undefined || text.trim() === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'chat send' requires <message> or --body-file <path>.",
            2
          );
        }
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        const inputId = resolveOptionalUuidFlag(flags['--input-id'], '--input-id');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/messages`, {
          text,
          ...(typeof flags['--mode'] === 'string' ? { mode: flags['--mode'] } : {}),
          ...(inputId === undefined ? {} : { inputId }),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'chat wait': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const timeoutSeconds = parseOptionalNumber(flags['--timeout'], '--timeout');
        if (timeoutSeconds !== undefined && (timeoutSeconds < 0 || timeoutSeconds > 600)) {
          throw new CliClientError(
            'cli_usage_error',
            "Flag '--timeout' must be in seconds between 0 and 600.",
            2
          );
        }
        const qs = timeoutSeconds === undefined ? '' : `?timeoutSeconds=${timeoutSeconds}`;
        data = await client.request('GET', `/api/cli/chats/${encodeURIComponent(cid)}/wait${qs}`);
        break;
      }
      case 'chat stop': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/stop`, {
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'chat export': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const exported = await client.request<{
          readonly chatId: string;
          readonly title: string;
          readonly markdown: string;
          readonly bytes: number;
        }>('GET', `/api/cli/chats/${encodeURIComponent(cid)}/export`);
        if (typeof flags['--out'] === 'string' && flags['--out'].trim() !== '') {
          const outPath = resolveAbsPath(flags['--out'].trim(), cwd);
          writeFileSync(outPath, exported.markdown, 'utf8');
          data = { ...exported, outPath };
        } else {
          data = exported;
          humanOutput = () => exported.markdown.replace(/\n$/, '');
        }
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
      case 'chat resume': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', `/api/cli/chats/${encodeURIComponent(cid)}/resume`, {});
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
              throw new CliClientError('cli_usage_error', "'--model' must be '<providerId>/<modelId>' or 'null'.", 2);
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
      case 'studio role list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/studio/roles${qs}`);
        break;
      }
      case 'studio role show': {
        const roleRef = resolveRequiredPositional(positionals, 0, 'id|name|current', command);
        data = await client.request('GET', `/api/cli/studio/roles/${encodeURIComponent(roleRef)}`);
        break;
      }
      case 'studio role create': {
        const rawName = typeof flags['--name'] === 'string' ? flags['--name'].trim() : '';
        const preset = typeof flags['--preset'] === 'string' ? flags['--preset'].trim() : undefined;
        if (rawName === '' && !preset) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'studio role create' requires --name <name> or --preset <preset>.",
            2
          );
        }
        const instructions =
          typeof flags['--prompt'] === 'string'
            ? flags['--prompt']
            : typeof flags['--prompt-file'] === 'string'
              ? readUtf8OptionFile(flags['--prompt-file'], cwd, '--prompt-file')
              : undefined;
        const studioAuthority = parseOptionalBoolean(
          flags['--studio-authority'],
          '--studio-authority'
        );
        data = await client.request('POST', '/api/cli/studio/roles', {
          ...(rawName !== '' ? { name: rawName } : {}),
          ...(preset ? { preset } : {}),
          ...(typeof flags['--runtime'] === 'string' ? { runtime: flags['--runtime'].trim() } : {}),
          ...(typeof flags['--model'] === 'string' ? { model: flags['--model'].trim() } : {}),
          ...(typeof flags['--thinking'] === 'string' ? { thinking: flags['--thinking'].trim() } : {}),
          ...(typeof flags['--permission'] === 'string'
            ? { permissionMode: flags['--permission'].trim() }
            : {}),
          ...(typeof flags['--avatar'] === 'string' ? { avatar: flags['--avatar'].trim() } : {}),
          ...(studioAuthority === undefined ? {} : { studioAuthority }),
          ...(typeof flags['--ephemeral-demand'] === 'string' &&
          flags['--ephemeral-demand'].trim() !== ''
            ? { ephemeralDemandId: flags['--ephemeral-demand'].trim() }
            : {}),
          ...(typeof flags['--description'] === 'string' ? { description: flags['--description'] } : {}),
          ...(instructions === undefined ? {} : { instructions })
        });
        break;
      }
      case 'studio role update': {
        const roleRef = resolveRequiredPositional(positionals, 0, 'id|name|current', command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const instructions =
          typeof flags['--prompt'] === 'string'
            ? flags['--prompt']
            : typeof flags['--prompt-file'] === 'string'
              ? readUtf8OptionFile(flags['--prompt-file'], cwd, '--prompt-file')
              : undefined;
        const studioAuthority = parseOptionalBoolean(
          flags['--studio-authority'],
          '--studio-authority'
        );
        const payload: Record<string, unknown> = {
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        };
        if (typeof flags['--name'] === 'string') payload.name = flags['--name'];
        if (typeof flags['--preset'] === 'string') payload.preset = flags['--preset'].trim();
        if (typeof flags['--description'] === 'string') payload.description = flags['--description'];
        if (instructions !== undefined) payload.instructions = instructions;
        if (typeof flags['--model'] === 'string') payload.model = flags['--model'].trim();
        if (typeof flags['--thinking'] === 'string') payload.thinking = flags['--thinking'].trim();
        if (typeof flags['--permission'] === 'string') payload.permissionMode = flags['--permission'].trim();
        if (typeof flags['--avatar'] === 'string') {
          const av = flags['--avatar'].trim();
          payload.avatar = av === 'null' ? null : av;
        }
        if (studioAuthority !== undefined) payload.studioAuthority = studioAuthority;
        if (typeof flags['--runtime-config-id'] === 'string') {
          const rc = flags['--runtime-config-id'].trim();
          payload.runtimeConfigId = rc === 'null' ? null : rc;
        }
        data = await client.request(
          'POST',
          `/api/cli/studio/roles/${encodeURIComponent(roleRef)}/update`,
          payload
        );
        break;
      }
      case 'studio role archive': {
        const roleRef = resolveRequiredPositional(positionals, 0, 'id|name|current', command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        data = await client.request(
          'POST',
          `/api/cli/studio/roles/${encodeURIComponent(roleRef)}/archive`,
          expectedRevision === undefined ? {} : { expectedRevision }
        );
        break;
      }
      case 'studio role unarchive': {
        const roleRef = resolveRequiredPositional(positionals, 0, 'id|name|current', command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        data = await client.request(
          'POST',
          `/api/cli/studio/roles/${encodeURIComponent(roleRef)}/unarchive`,
          expectedRevision === undefined ? {} : { expectedRevision }
        );
        break;
      }
      case 'studio role set-runtime-config': {
        const roleRef = resolveRequiredPositional(positionals, 0, 'id|name|current', command);
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const rawRc = String(flags['--runtime-config-id']).trim();
        data = await client.request(
          'POST',
          `/api/cli/studio/roles/${encodeURIComponent(roleRef)}/runtime-config`,
          {
            expectedRevision,
            runtimeConfigId: rawRc === 'null' ? null : rawRc
          }
        );
        break;
      }
      case 'studio skill list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/studio/skills${qs}`);
        break;
      }
      case 'studio skill show': {
        const skillRef = resolveRequiredPositional(positionals, 0, 'id|slug|name', command);
        data = await client.request('GET', `/api/cli/studio/skills/${encodeURIComponent(skillRef)}`);
        break;
      }
      case 'studio skill create': {
        const body =
          typeof flags['--body'] === 'string'
            ? flags['--body']
            : typeof flags['--body-file'] === 'string'
              ? readUtf8OptionFile(flags['--body-file'], cwd, '--body-file')
              : undefined;
        if (body === undefined || body.trim() === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'studio skill create' requires --body <markdown> or --body-file <path>.",
            2
          );
        }
        data = await client.request('POST', '/api/cli/studio/skills', {
          name: String(flags['--name']),
          ...(typeof flags['--slug'] === 'string' ? { slug: flags['--slug'].trim() } : {}),
          ...(typeof flags['--description'] === 'string' ? { description: flags['--description'] } : {}),
          body,
          ...(typeof flags['--mount'] === 'string' ? { mount: flags['--mount'].trim() } : {})
        });
        break;
      }
      case 'studio skill import-dir': {
        const rawDir =
          typeof flags['--dir'] === 'string' && flags['--dir'].trim() !== ''
            ? flags['--dir'].trim()
            : resolveRequiredPositional(positionals, 0, 'absDir', command);
        data = await client.request('POST', '/api/cli/studio/skills/import', {
          directory: resolveAbsPath(rawDir, cwd),
          ...(typeof flags['--mount'] === 'string' ? { mount: flags['--mount'].trim() } : {})
        });
        break;
      }
      case 'studio skill discover-host': {
        data = await client.request('GET', '/api/cli/studio/skills/host-discovered');
        break;
      }
      case 'studio skill import-host': {
        const keys = String(flags['--keys'] ?? '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        if (keys.length === 0) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'studio skill import-host' requires non-empty --keys <k1,k2>.",
            2
          );
        }
        const syncMountedRoles = parseOptionalBoolean(
          flags['--sync-mounted-roles'],
          '--sync-mounted-roles'
        );
        data = await client.request('POST', '/api/cli/studio/skills/import-host', {
          keys,
          ...(typeof flags['--mount'] === 'string' ? { mount: flags['--mount'].trim() } : {}),
          ...(syncMountedRoles === undefined ? {} : { syncMountedRoles })
        });
        break;
      }
      case 'studio skill mount': {
        const skill = resolveRequiredPositional(positionals, 0, 'skillId|slug|name', command);
        data = await client.request('POST', '/api/cli/studio/skills/mount', {
          skill,
          role: String(flags['--role']).trim()
        });
        break;
      }
      case 'studio skill unmount': {
        const skill = resolveRequiredPositional(positionals, 0, 'skillId|slug|name', command);
        data = await client.request('POST', '/api/cli/studio/skills/unmount', {
          skill,
          role: String(flags['--role']).trim()
        });
        break;
      }
      case 'studio memory list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/studio/memory${qs}`);
        break;
      }
      case 'studio memory items': {
        const memRef = resolveRequiredPositional(positionals, 0, 'memoryId|name', command);
        const query = typeof flags['--query'] === 'string' ? flags['--query'].trim() : undefined;
        const qs = query ? `?query=${encodeURIComponent(query)}` : '';
        data = await client.request('GET', `/api/cli/studio/memory/${encodeURIComponent(memRef)}/items${qs}`);
        break;
      }
      case 'studio memory add': {
        const memRef = resolveRequiredPositional(positionals, 0, 'memoryId|name', command);
        data = await client.request('POST', `/api/cli/studio/memory/${encodeURIComponent(memRef)}/items`, {
          entityName: String(flags['--entity']),
          ...(typeof flags['--type'] === 'string' ? { entityType: flags['--type'] } : {}),
          observation: String(flags['--observation'])
        });
        break;
      }
      case 'studio memory mount': {
        const memory = resolveRequiredPositional(positionals, 0, 'memoryId|name', command);
        data = await client.request('POST', '/api/cli/studio/memory/mount', {
          memory,
          role: String(flags['--role']).trim()
        });
        break;
      }
      case 'studio mcp list': {
        const qs = flags['--include-archived'] === true ? '?includeArchived=true' : '';
        data = await client.request('GET', `/api/cli/studio/mcp${qs}`);
        break;
      }
      case 'studio mcp probe': {
        const mcp =
          typeof flags['--mcp-id'] === 'string' && flags['--mcp-id'].trim() !== ''
            ? flags['--mcp-id'].trim()
            : resolveRequiredPositional(positionals, 0, 'mcpId|name', command);
        const timeoutMs = parseOptionalInt(flags['--timeout'], '--timeout');
        data = await client.request('POST', '/api/cli/studio/mcp/probe', {
          mcp,
          ...(timeoutMs === undefined ? {} : { timeoutMs })
        });
        break;
      }
      case 'studio mcp mount': {
        const mcp = resolveRequiredPositional(positionals, 0, 'mcpId|name', command);
        data = await client.request('POST', '/api/cli/studio/mcp/mount', {
          mcp,
          role: String(flags['--role']).trim()
        });
        break;
      }
      case 'studio mcp unmount': {
        const mcp = resolveRequiredPositional(positionals, 0, 'mcpId|name', command);
        data = await client.request('POST', '/api/cli/studio/mcp/unmount', {
          mcp,
          role: String(flags['--role']).trim()
        });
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
      case 'ui open-chat': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        const focus = parseOptionalBoolean(flags['--focus'], '--focus') ?? false;
        data = await client.request('POST', '/api/cli/ui/open-chat', { chatId: cid, focus });
        break;
      }
      case 'ui open-file': {
        const cid = resolveChatIdArg([], global.chatId, connection.defaultChatId, command);
        const targetPath =
          typeof flags['--path'] === 'string' && flags['--path'].trim() !== ''
            ? flags['--path'].trim()
            : resolveRequiredPositional(positionals, 0, 'path', command);
        const lineRange =
          typeof flags['--lines'] === 'string' ? parseLinesRange(flags['--lines']) : undefined;
        data = await client.request('POST', '/api/cli/ui/open-file', {
          chatId: cid,
          path: targetPath,
          ...(lineRange === undefined ? {} : lineRange)
        });
        break;
      }
      case 'ui open-diff': {
        const cid = resolveChatIdArg(positionals, global.chatId, connection.defaultChatId, command);
        data = await client.request('POST', '/api/cli/ui/open-diff', {
          chatId: cid,
          ...(typeof flags['--source'] === 'string' ? { source: flags['--source'].trim() } : {}),
          ...(typeof flags['--path'] === 'string' ? { path: flags['--path'] } : {}),
          ...(typeof flags['--layout'] === 'string' ? { layout: flags['--layout'].trim() } : {}),
          ...(typeof flags['--execution-id'] === 'string'
            ? { executionId: flags['--execution-id'].trim() }
            : {})
        });
        break;
      }
      case 'worktree list': {
        const params = new URLSearchParams();
        if (typeof flags['--repo'] === 'string') {
          params.set('repo', flags['--repo']);
        } else if (connection.mode === 'local_owner') {
          params.set('cwd', cwd);
        }
        const qs = params.toString() === '' ? '' : `?${params.toString()}`;
        data = await client.request('GET', `/api/cli/worktrees${qs}`);
        break;
      }
      case 'worktree create': {
        const slug =
          typeof flags['--name'] === 'string'
            ? flags['--name'].trim()
            : positionals[0]?.trim();
        if (!slug && typeof flags['--branch'] !== 'string') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'worktree create' requires --name <slug>.",
            2
          );
        }
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', '/api/cli/worktrees', {
          ...(slug ? { name: slug } : {}),
          ...(typeof flags['--branch'] === 'string' ? { branch: flags['--branch'].trim() } : {}),
          ...(typeof flags['--base'] === 'string' ? { base: flags['--base'].trim() } : {}),
          ...(typeof flags['--repo'] === 'string'
            ? { repo: flags['--repo'] }
            : connection.mode === 'local_owner'
              ? { cwd }
              : {}),
          ...(typeof flags['--path'] === 'string' ? { path: flags['--path'] } : {}),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'worktree spawn': {
        const role =
          typeof flags['--role'] === 'string' && flags['--role'].trim() !== ''
            ? flags['--role'].trim()
            : undefined;
        if (role === undefined) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'worktree spawn' requires --role <id|name|current>.",
            2
          );
        }
        if (flags['--prompt'] !== undefined && flags['--prompt-file'] !== undefined) {
          throw new CliClientError(
            'cli_usage_error',
            'Pass either --prompt or --prompt-file, not both.',
            2
          );
        }
        const slug =
          typeof flags['--name'] === 'string'
            ? flags['--name'].trim()
            : positionals[0]?.trim();
        const prompt =
          typeof flags['--prompt-file'] === 'string'
            ? readUtf8OptionFile(flags['--prompt-file'], cwd, '--prompt-file')
            : typeof flags['--prompt'] === 'string'
              ? flags['--prompt']
              : undefined;
        const focus = parseOptionalBoolean(flags['--focus'], '--focus');
        const noParent = parseOptionalBoolean(flags['--no-parent'], '--no-parent');
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', '/api/cli/worktrees/spawn', {
          ...(slug ? { name: slug } : {}),
          ...(typeof flags['--branch'] === 'string' ? { branch: flags['--branch'].trim() } : {}),
          role,
          ...(prompt === undefined ? {} : { prompt }),
          ...(typeof flags['--title'] === 'string' ? { title: flags['--title'].trim() } : {}),
          ...(typeof flags['--topic'] === 'string' && flags['--topic'].trim() !== ''
            ? { topic: flags['--topic'].trim() }
            : {}),
          ...(typeof flags['--subtopic'] === 'string' && flags['--subtopic'].trim() !== ''
            ? { subtopic: flags['--subtopic'].trim() }
            : {}),
          ...(typeof flags['--base'] === 'string' ? { base: flags['--base'].trim() } : {}),
          ...(typeof flags['--repo'] === 'string'
            ? { repo: flags['--repo'] }
            : connection.mode === 'local_owner'
              ? { cwd }
              : {}),
          ...(typeof flags['--path'] === 'string' ? { path: flags['--path'] } : {}),
          ...(noParent === undefined ? {} : { noParent }),
          ...(focus === undefined ? {} : { focus }),
          ...(typeof flags['--model'] === 'string' ? { model: flags['--model'].trim() } : {}),
          ...(typeof flags['--thinking'] === 'string'
            ? { thinking: flags['--thinking'].trim() }
            : {}),
          ...(typeof flags['--permission'] === 'string'
            ? { permissionMode: flags['--permission'].trim() }
            : {}),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'worktree rm': {
        const target = resolveRequiredPositional(positionals, 0, 'target', command);
        const archiveChats = parseOptionalBoolean(flags['--archive-chats'], '--archive-chats');
        const force = parseOptionalBoolean(flags['--force'], '--force');
        data = await client.request('POST', '/api/cli/worktrees/remove', {
          target,
          ...(typeof flags['--repo'] === 'string'
            ? { repo: flags['--repo'] }
            : connection.mode === 'local_owner'
              ? { cwd }
              : {}),
          ...(archiveChats === undefined ? {} : { archiveChats }),
          ...(force === undefined ? {} : { force })
        });
        break;
      }
      case 'worktree recall': {
        const branch = typeof flags['--branch'] === 'string' ? flags['--branch'].trim() : '';
        if (branch === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'worktree recall' requires --branch <branch>.",
            2
          );
        }
        const project = resolveTaskProjectParam(flags, connection.mode, cwd);
        const role =
          typeof flags['--role'] === 'string' && flags['--role'].trim() !== ''
            ? flags['--role'].trim()
            : undefined;
        const all = parseOptionalBoolean(flags['--all'], '--all') === true;
        const chatId =
          global.chatId !== undefined ? resolveOptionalUuidFlag(global.chatId, '--chat') : undefined;
        if (all && (role !== undefined || chatId !== undefined)) {
          throw new CliClientError(
            'cli_usage_error',
            "Flag '--all' cannot be combined with '--role' or '--chat'.",
            2
          );
        }
        if (role !== undefined && chatId !== undefined) {
          throw new CliClientError(
            'cli_usage_error',
            "Pass either '--role' or '--chat', not both.",
            2
          );
        }
        const prompt =
          typeof flags['--prompt'] === 'string' && flags['--prompt'].trim() !== ''
            ? flags['--prompt']
            : undefined;
        data = await client.request('POST', '/api/cli/worktrees/recall-branch', {
          branch,
          ...(project === undefined ? {} : { project }),
          ...(chatId !== undefined
            ? { chatIds: [chatId] }
            : role !== undefined
              ? { roleId: role }
              : {}),
          ...(prompt === undefined ? {} : { prompt })
        });
        break;
      }
      case 'worktree archive-branch': {
        const branch = typeof flags['--branch'] === 'string' ? flags['--branch'].trim() : '';
        if (branch === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'worktree archive-branch' requires --branch <branch>.",
            2
          );
        }
        const project = resolveTaskProjectParam(flags, connection.mode, cwd);
        const keepWorktree = parseOptionalBoolean(flags['--keep-worktree'], '--keep-worktree') === true;
        data = await client.request('POST', '/api/cli/worktrees/archive-branch', {
          branch,
          ...(project === undefined ? {} : { project }),
          releaseWorktree: !keepWorktree
        });
        break;
      }
      case 'dispatch start': {
        const title =
          typeof flags['--title'] === 'string' && flags['--title'].trim() !== ''
            ? flags['--title'].trim()
            : undefined;
        if (title === undefined) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'dispatch start' requires --title <title>.",
            2
          );
        }
        if (flags['--spec'] !== undefined && flags['--spec-file'] !== undefined) {
          throw new CliClientError(
            'cli_usage_error',
            'Pass either --spec or --spec-file, not both.',
            2
          );
        }
        const spec =
          typeof flags['--spec-file'] === 'string'
            ? readUtf8OptionFile(flags['--spec-file'], cwd, '--spec-file')
            : typeof flags['--spec'] === 'string'
              ? flags['--spec']
              : undefined;
        if (spec === undefined || spec.trim() === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'dispatch start' requires --spec <text> or --spec-file <path>.",
            2
          );
        }
        const parentRef =
          typeof flags['--parent'] === 'string'
            ? flags['--parent'].trim()
            : global.chatId === 'current' || global.chatId === 'self'
              ? connection.defaultChatId
              : global.chatId;
        const fresh = parseOptionalBoolean(flags['--fresh'], '--fresh');
        const allowPaths =
          typeof flags['--allow-paths'] === 'string'
            ? flags['--allow-paths']
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean)
            : undefined;
        const autoReview =
          typeof flags['--auto-review'] === 'string' ? flags['--auto-review'].trim() : undefined;
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', '/api/cli/dispatches', {
          title,
          ...(typeof flags['--task'] === 'string' && flags['--task'].trim() !== ''
            ? { taskId: flags['--task'].trim() }
            : {}),
          ...(typeof flags['--demand'] === 'string' && flags['--demand'].trim() !== ''
            ? { demandId: flags['--demand'].trim() }
            : {}),
          ...(typeof flags['--topic'] === 'string' && flags['--topic'].trim() !== ''
            ? { topic: flags['--topic'].trim() }
            : {}),
          ...(typeof flags['--subtopic'] === 'string' && flags['--subtopic'].trim() !== ''
            ? { subtopic: flags['--subtopic'].trim() }
            : {}),
          spec,
          ...(typeof flags['--worktree'] === 'string'
            ? { worktree: flags['--worktree'].trim() }
            : {}),
          ...(typeof flags['--name'] === 'string' ? { name: flags['--name'].trim() } : {}),
          ...(typeof flags['--branch'] === 'string' ? { branch: flags['--branch'].trim() } : {}),
          ...(typeof flags['--base'] === 'string' ? { base: flags['--base'].trim() } : {}),
          ...(typeof flags['--repo'] === 'string'
            ? { repo: flags['--repo'] }
            : connection.mode === 'local_owner'
              ? { cwd }
              : {}),
          ...(typeof flags['--role'] === 'string' ? { role: flags['--role'].trim() } : {}),
          ...(parentRef !== undefined ? { parentChatId: parentRef } : {}),
          ...(typeof flags['--model'] === 'string' ? { model: flags['--model'].trim() } : {}),
          ...(typeof flags['--thinking'] === 'string'
            ? { thinking: flags['--thinking'].trim() }
            : {}),
          ...(typeof flags['--permission'] === 'string'
            ? { permissionMode: flags['--permission'].trim() }
            : {}),
          ...(allowPaths === undefined ? {} : { allowPaths }),
          ...(autoReview === undefined ? {} : { autoReview }),
          ...(fresh === undefined ? {} : { fresh }),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'dispatch done': {
        const summary =
          typeof flags['--summary'] === 'string' && flags['--summary'].trim() !== ''
            ? flags['--summary'].trim()
            : undefined;
        if (summary === undefined) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'dispatch done' requires --summary <text>.",
            2
          );
        }
        let reportFile: string | undefined;
        if (typeof flags['--report-file'] === 'string') {
          const rawReport = flags['--report-file'].trim();
          if (rawReport === '' || /[\0\r\n]/.test(rawReport)) {
            throw new CliClientError('cli_usage_error', "Flag '--report-file' must be a valid path.", 2);
          }
          reportFile = resolveAbsPath(rawReport, cwd);
        }
        data = await client.request('POST', '/api/cli/dispatches/done', {
          summary,
          ...(reportFile === undefined ? {} : { reportFile }),
          ...(typeof flags['--dispatch'] === 'string'
            ? { dispatchId: flags['--dispatch'].trim() }
            : {})
        });
        break;
      }
      case 'dispatch ask': {
        const question =
          typeof flags['--question'] === 'string' && flags['--question'].trim() !== ''
            ? flags['--question'].trim()
            : undefined;
        if (question === undefined) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'dispatch ask' requires --question <text>.",
            2
          );
        }
        data = await client.request('POST', '/api/cli/dispatches/ask', {
          question,
          ...(typeof flags['--reason'] === 'string' ? { reason: flags['--reason'].trim() } : {}),
          ...(typeof flags['--dispatch'] === 'string'
            ? { dispatchId: flags['--dispatch'].trim() }
            : {})
        });
        break;
      }
      case 'dispatch reply': {
        const questionId =
          typeof flags['--id'] === 'string' && flags['--id'].trim() !== ''
            ? flags['--id'].trim()
            : undefined;
        if (questionId === undefined) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'dispatch reply' requires --id <questionId>.",
            2
          );
        }
        if (flags['--body'] !== undefined && flags['--body-file'] !== undefined) {
          throw new CliClientError(
            'cli_usage_error',
            'Pass either --body or --body-file, not both.',
            2
          );
        }
        const bodyText =
          typeof flags['--body-file'] === 'string'
            ? readUtf8OptionFile(flags['--body-file'], cwd, '--body-file')
            : typeof flags['--body'] === 'string'
              ? flags['--body']
              : undefined;
        if (bodyText === undefined || bodyText.trim() === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'dispatch reply' requires --body <text> or --body-file <path>.",
            2
          );
        }
        const addAllowPaths =
          typeof flags['--add-allow-paths'] === 'string'
            ? flags['--add-allow-paths']
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean)
            : undefined;
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', '/api/cli/dispatches/reply', {
          id: questionId,
          body: bodyText,
          ...(addAllowPaths === undefined ? {} : { addAllowPaths }),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'dispatch list': {
        const params = new URLSearchParams();
        if (global.chatId !== undefined) {
          const chatFilter =
            global.chatId === 'current' || global.chatId === 'self'
              ? connection.defaultChatId
              : global.chatId;
          if (chatFilter === undefined || !UUID_PATTERN.test(chatFilter)) {
            throw new CliClientError(
              'cli_usage_error',
              "Flag '--chat' must be a valid UUID or 'current'.",
              2
            );
          }
          params.set('chatId', chatFilter);
        }
        if (typeof flags['--status'] === 'string') {
          params.set('status', flags['--status'].trim());
        }
        const qs = params.toString() === '' ? '' : `?${params.toString()}`;
        data = await client.request('GET', `/api/cli/dispatches${qs}`);
        break;
      }
      case 'dispatch show': {
        const dispatchId = resolveRequiredPositional(positionals, 0, 'dispatchId', command);
        data = await client.request('GET', `/api/cli/dispatches/${encodeURIComponent(dispatchId)}`);
        break;
      }
      case 'dispatch read': {
        const dispatchId = resolveRequiredPositional(positionals, 0, 'dispatchId', command);
        const turns = parseOptionalInt(flags['--turns'], '--turns');
        const qs = turns === undefined ? '' : `?turns=${turns}`;
        data = await client.request('GET', `/api/cli/dispatches/${encodeURIComponent(dispatchId)}/read${qs}`);
        break;
      }
      case 'dispatch send': {
        const dispatchId = resolveRequiredPositional(positionals, 0, 'dispatchId', command);
        if (flags['--body'] !== undefined && flags['--body-file'] !== undefined) {
          throw new CliClientError(
            'cli_usage_error',
            'Pass either --body or --body-file, not both.',
            2
          );
        }
        const bodyText =
          typeof flags['--body-file'] === 'string'
            ? readUtf8OptionFile(flags['--body-file'], cwd, '--body-file')
            : typeof flags['--body'] === 'string'
              ? flags['--body']
              : undefined;
        if (bodyText === undefined || bodyText.trim() === '') {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'dispatch send' requires --body <text> or --body-file <path>.",
            2
          );
        }
        const interrupt = parseOptionalBoolean(flags['--interrupt'], '--interrupt');
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', `/api/cli/dispatches/${encodeURIComponent(dispatchId)}/send`, {
          body: bodyText,
          ...(interrupt === undefined ? {} : { interrupt }),
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'dispatch stop': {
        const dispatchId = resolveRequiredPositional(positionals, 0, 'dispatchId', command);
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        data = await client.request('POST', `/api/cli/dispatches/${encodeURIComponent(dispatchId)}/stop`, {
          ...(operationId === undefined ? {} : { operationId })
        });
        break;
      }
      case 'task board': {
        const project = resolveTaskProjectParam(flags, connection.mode, cwd);
        const qs = project === undefined ? '' : `?project=${encodeURIComponent(project)}`;
        const board = await client.request<Record<string, unknown>>(
          'GET',
          `/api/task-space/board${qs}`
        );
        data = board;
        humanOutput = () => {
          const space = (board.space ?? {}) as Record<string, unknown>;
          const stats = (board.stats ?? {}) as Record<string, unknown>;
          const tasks = Array.isArray(board.tasks)
            ? (board.tasks as Record<string, unknown>[])
            : [];
          const lines: string[] = [
            `Task Space: ${String(space.displayName ?? '')} (${String(space.projectKey ?? '')})`,
            `Stats: total=${String(stats.total ?? 0)} | needs_me=${String(stats.needsMe ?? 0)} | in_progress=${String(stats.inProgress ?? 0)} | backlog=${String(stats.backlog ?? 0)} | done=${String(stats.done ?? 0)}`
          ];
          const bb = typeof space.blackboardMarkdown === 'string' ? space.blackboardMarkdown.trim() : '';
          if (bb !== '') {
            lines.push('', 'Blackboard:', bb);
          }
          if (tasks.length > 0) {
            lines.push('', 'Tasks:', ...tasks.map(formatTaskLine));
          } else {
            lines.push('', '(no active tasks)');
          }
          return lines.join('\n');
        };
        break;
      }
      case 'task list': {
        const project = resolveTaskProjectParam(flags, connection.mode, cwd);
        const params = new URLSearchParams();
        if (project !== undefined) params.set('project', project);
        if (typeof flags['--demand'] === 'string' && flags['--demand'].trim() !== '') {
          params.set('demandId', flags['--demand'].trim());
        }
        if (typeof flags['--status'] === 'string') params.set('status', flags['--status'].trim());
        if (flags['--include-archived'] === true) params.set('includeArchived', 'true');
        const qs = params.toString() === '' ? '' : `?${params.toString()}`;
        const listRes = await client.request<Record<string, unknown>>(
          'GET',
          `/api/task-space/tasks${qs}`
        );
        data = listRes;
        humanOutput = () => {
          const tasks = Array.isArray(listRes.tasks)
            ? (listRes.tasks as Record<string, unknown>[])
            : [];
          if (tasks.length === 0) return '(no matching tasks)';
          return tasks.map(formatTaskLine).join('\n');
        };
        break;
      }
      case 'task get': {
        const taskId = resolveRequiredPositional(positionals, 0, 'taskId', command);
        const detail = await client.request<Record<string, unknown>>(
          'GET',
          `/api/task-space/tasks/${encodeURIComponent(taskId)}`
        );
        data = detail;
        humanOutput = () => {
          const task = (detail.task ?? {}) as Record<string, unknown>;
          const handoffs = Array.isArray(detail.handoffs) ? detail.handoffs.length : 0;
          const shares = Array.isArray(detail.shares) ? detail.shares.length : 0;
          const lines = [
            formatTaskLine(task),
            `Revision: ${String(task.revision ?? 1)} | Handoffs: ${handoffs} | Shares: ${shares}`
          ];
          if (typeof task.goalSummary === 'string' && task.goalSummary.trim() !== '') {
            lines.push(`Goal: ${task.goalSummary.trim()}`);
          }
          if (typeof task.progressSummary === 'string' && task.progressSummary.trim() !== '') {
            lines.push(`Progress: ${task.progressSummary.trim()}`);
          }
          return lines.join('\n');
        };
        break;
      }
      case 'task create': {
        const title = String(flags['--title'] ?? '').trim();
        if (title === '') {
          throw new CliClientError('cli_usage_error', "Command 'task create' requires --title <title>.", 2);
        }
        if (flags['--goal'] !== undefined && flags['--goal-file'] !== undefined) {
          throw new CliClientError('cli_usage_error', 'Pass either --goal or --goal-file, not both.', 2);
        }
        const goalSummary =
          typeof flags['--goal-file'] === 'string'
            ? readUtf8OptionFile(flags['--goal-file'], cwd, '--goal-file')
            : typeof flags['--goal'] === 'string'
              ? flags['--goal']
              : undefined;
        const project = resolveTaskProjectParam(flags, connection.mode, cwd);
        const worktreePath =
          typeof flags['--worktree'] === 'string' && flags['--worktree'].trim() !== ''
            ? resolveAbsPath(flags['--worktree'].trim(), cwd)
            : undefined;
        let activeChatId: string | undefined;
        if (global.chatId !== undefined) {
          const resolvedChat =
            global.chatId === 'current' || global.chatId === 'self'
              ? connection.defaultChatId
              : global.chatId;
          if (!resolvedChat || !UUID_PATTERN.test(resolvedChat)) {
            throw new CliClientError('cli_usage_error', "Flag '--chat' must be a valid UUID or 'current'.", 2);
          }
          activeChatId = resolvedChat;
        }
        const dispatchToManager = parseOptionalBoolean(
          flags['--dispatch-to-manager'],
          '--dispatch-to-manager'
        );
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');
        const dependsOnTaskIds =
          typeof flags['--depends-on'] === 'string'
            ? parseCommaSeparatedList(flags['--depends-on'])
            : undefined;
        const rawDemand =
          typeof flags['--demand'] === 'string' ? flags['--demand'].trim() : undefined;
        const demandOnly = flags['--demand-only'] === true;
        if (demandOnly && rawDemand !== undefined && rawDemand !== 'new') {
          throw new CliClientError(
            'cli_usage_error',
            "Flag '--demand-only' can only be used with '--demand new' or without '--demand'.",
            2
          );
        }
        const rawStatus =
          typeof flags['--status'] === 'string' ? flags['--status'].trim() : undefined;
        if (demandOnly) {
          if (
            rawStatus !== undefined &&
            rawStatus !== 'inbox' &&
            rawStatus !== 'active' &&
            rawStatus !== 'awaiting_plan'
          ) {
            throw new CliClientError(
              'cli_usage_error',
              "With '--demand-only', '--status' must be one of: inbox, active, awaiting_plan.",
              2
            );
          }
          const branch =
            typeof flags['--branch'] === 'string' && flags['--branch'].trim() !== ''
              ? flags['--branch'].trim()
              : undefined;
          const createdDemand = await client.request<Record<string, unknown>>(
            'POST',
            '/api/task-space/demands',
            {
              title,
              ...(project === undefined ? {} : { project }),
              ...(rawStatus === undefined ? {} : { status: rawStatus }),
              ...(goalSummary === undefined ? {} : { briefMarkdown: goalSummary }),
              ...(typeof flags['--owner-role'] === 'string'
                ? { leadRoleId: flags['--owner-role'].trim() }
                : {}),
              ...(branch === undefined ? {} : { branches: [branch] }),
              ...(dispatchToManager === undefined ? {} : { dispatchToManager }),
              ...(operationId === undefined ? {} : { operationId })
            }
          );
          data = { demandId: createdDemand.demandId, demand: createdDemand, task: null };
          humanOutput = () =>
            `Created demand ${String(createdDemand.demandId ?? '')} (${String(createdDemand.status ?? 'active')}): ${String(createdDemand.title ?? title)}`;
          break;
        }
        if (
          rawStatus !== undefined &&
          rawStatus !== 'backlog' &&
          rawStatus !== 'in_progress' &&
          rawStatus !== 'needs_me' &&
          rawStatus !== 'done'
        ) {
          throw new CliClientError(
            'cli_usage_error',
            "Flag '--status' must be one of: backlog, in_progress, needs_me, done.",
            2
          );
        }
        const created = await client.request<Record<string, unknown>>('POST', '/api/task-space/tasks', {
          title,
          ...(project === undefined ? {} : { project }),
          ...(rawDemand === undefined ? {} : { demandId: rawDemand === 'null' ? null : rawDemand }),
          ...(typeof flags['--category'] === 'string' ? { category: flags['--category'].trim() } : {}),
          ...(rawStatus === undefined ? {} : { status: rawStatus }),
          ...(typeof flags['--needs-me'] === 'string'
            ? { needsMeReason: flags['--needs-me'].trim() }
            : {}),
          ...(typeof flags['--subtopic'] === 'string' ? { subtopic: flags['--subtopic'].trim() } : {}),
          ...(dependsOnTaskIds === undefined ? {} : { dependsOnTaskIds }),
          ...(typeof flags['--commit'] === 'string' ? { commitSha: flags['--commit'].trim() } : {}),
          ...(typeof flags['--verification'] === 'string'
            ? { verificationStatus: flags['--verification'].trim() }
            : {}),
          ...(typeof flags['--verification-summary'] === 'string'
            ? { verificationSummary: flags['--verification-summary'] }
            : {}),
          ...(goalSummary === undefined ? {} : { goalSummary }),
          ...(typeof flags['--progress'] === 'string' ? { progressSummary: flags['--progress'] } : {}),
          ...(typeof flags['--owner-role'] === 'string'
            ? { ownerRoleId: flags['--owner-role'].trim() }
            : {}),
          ...(activeChatId === undefined ? {} : { activeChatId }),
          ...(typeof flags['--branch'] === 'string' ? { branch: flags['--branch'].trim() } : {}),
          ...(worktreePath === undefined ? {} : { worktreePath }),
          ...(dispatchToManager === undefined ? {} : { dispatchToManager }),
          ...(typeof flags['--assign-role'] === 'string'
            ? { assignRoleId: flags['--assign-role'].trim() }
            : {}),
          ...(operationId === undefined ? {} : { operationId })
        });
        data = created;
        humanOutput = () => `Created ${formatTaskLine(created)}`;
        break;
      }
      case 'task update': {
        const taskId = resolveRequiredPositional(positionals, 0, 'taskId', command);
        if (flags['--goal'] !== undefined && flags['--goal-file'] !== undefined) {
          throw new CliClientError('cli_usage_error', 'Pass either --goal or --goal-file, not both.', 2);
        }
        if (flags['--archive'] === true && flags['--unarchive'] === true) {
          throw new CliClientError('cli_usage_error', 'Pass either --archive or --unarchive, not both.', 2);
        }
        const goalSummary =
          typeof flags['--goal-file'] === 'string'
            ? readUtf8OptionFile(flags['--goal-file'], cwd, '--goal-file')
            : typeof flags['--goal'] === 'string'
              ? flags['--goal']
              : undefined;
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const payload: Record<string, unknown> = {
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        };
        if (typeof flags['--title'] === 'string') payload.title = flags['--title'];
        if (typeof flags['--demand'] === 'string') {
          const val = flags['--demand'].trim();
          payload.demandId = val === 'null' ? null : val;
        }
        if (typeof flags['--category'] === 'string') payload.category = flags['--category'].trim();
        if (typeof flags['--status'] === 'string') payload.status = flags['--status'].trim();
        if (typeof flags['--needs-me'] === 'string') {
          const val = flags['--needs-me'].trim();
          payload.needsMeReason = val === 'null' ? null : val;
        }
        if (typeof flags['--progress'] === 'string') payload.progressSummary = flags['--progress'];
        if (goalSummary !== undefined) payload.goalSummary = goalSummary;
        if (typeof flags['--owner-role'] === 'string') {
          const val = flags['--owner-role'].trim();
          payload.ownerRoleId = val === 'null' ? null : val;
        }
        if (global.chatId !== undefined) {
          if (global.chatId === 'null') {
            payload.activeChatId = null;
          } else {
            const resolvedChat =
              global.chatId === 'current' || global.chatId === 'self'
                ? connection.defaultChatId
                : global.chatId;
            if (!resolvedChat || !UUID_PATTERN.test(resolvedChat)) {
              throw new CliClientError('cli_usage_error', "Flag '--chat' must be a valid UUID, 'current', or 'null'.", 2);
            }
            payload.activeChatId = resolvedChat;
          }
        }
        if (typeof flags['--branch'] === 'string') {
          const val = flags['--branch'].trim();
          payload.branch = val === 'null' ? null : val;
        }
        if (typeof flags['--worktree'] === 'string') {
          const val = flags['--worktree'].trim();
          payload.worktreePath = val === 'null' ? null : resolveAbsPath(val, cwd);
        }
        if (typeof flags['--subtopic'] === 'string') {
          const val = flags['--subtopic'].trim();
          payload.subtopic = val === 'null' ? null : val;
        }
        if (typeof flags['--depends-on'] === 'string') {
          payload.dependsOnTaskIds = parseCommaSeparatedList(flags['--depends-on']);
        }
        if (typeof flags['--commit'] === 'string') {
          const val = flags['--commit'].trim();
          payload.commitSha = val === 'null' ? null : val;
        }
        if (typeof flags['--verification'] === 'string') {
          payload.verificationStatus = flags['--verification'].trim();
        }
        if (typeof flags['--verification-summary'] === 'string') {
          payload.verificationSummary = flags['--verification-summary'];
        }
        if (flags['--archive'] === true) payload.archived = true;
        if (flags['--unarchive'] === true) payload.archived = false;

        const updated = await requestTaskSpacePatch<Record<string, unknown>>(
          connection,
          io.fetch ?? fetch,
          `/api/task-space/tasks/${encodeURIComponent(taskId)}`,
          payload
        );
        data = updated;
        humanOutput = () => `Updated ${formatTaskLine(updated)}`;
        break;
      }
      case 'task conventions': {
        const project = resolveTaskProjectParam(flags, connection.mode, cwd);
        const hasConventionWrites =
          flags['--autonomy'] !== undefined ||
          flags['--branch-policy'] !== undefined ||
          flags['--base-branch'] !== undefined ||
          flags['--branch-prefix'] !== undefined ||
          flags['--docs'] !== undefined ||
          flags['--protected'] !== undefined ||
          flags['--verify-cmd'] !== undefined ||
          flags['--review-policy'] !== undefined;
        const hasRosterWrites =
          flags['--executor-role'] !== undefined ||
          flags['--designer-role'] !== undefined ||
          flags['--reviewer-role'] !== undefined ||
          flags['--verifier-role'] !== undefined;
        const hasPoolWrites =
          flags['--pool-mode'] !== undefined ||
          flags['--pool-roles'] !== undefined ||
          flags['--recruiting-policy'] !== undefined ||
          flags['--default-reviewer'] !== undefined ||
          flags['--default-verifier'] !== undefined;
        const hasManagerWrite = flags['--manager-role'] !== undefined;

        if (!hasConventionWrites && !hasRosterWrites && !hasPoolWrites && !hasManagerWrite) {
          const qs = project === undefined ? '' : `?project=${encodeURIComponent(project)}`;
          const board = await client.request<Record<string, unknown>>(
            'GET',
            `/api/task-space/board${qs}`
          );
          const space = (board.space ?? {}) as Record<string, unknown>;
          data = {
            projectKey: space.projectKey,
            displayName: space.displayName,
            conventions: space.conventions,
            roster: space.roster,
            resolvedRoster: board.resolvedRoster,
            agentPool: space.agentPool,
            detectedDocPaths: board.detectedDocPaths ?? [],
            managerRoleId: space.managerRoleId ?? null,
            managerChatId: space.managerChatId ?? null,
            revision: space.revision ?? 0
          };
          humanOutput = () => {
            const conv = (space.conventions ?? {}) as Record<string, unknown>;
            const lines = [
              `Project Conventions: ${String(space.displayName ?? '')} (${String(space.projectKey ?? '')})`,
              `Autonomy Mode: ${String(conv.autonomyMode ?? 'plan_then_merge_gate')}`,
              `Branch Policy: ${String(conv.branchPolicy ?? 'verify_then_merge')} (base=${String(conv.baseBranch || 'default')}, prefix=${String(conv.branchPrefix || 'feat/')})`,
              `Review Policy: ${String(conv.reviewPolicy ?? 'none')}`
            ];
            if (Array.isArray(conv.docPaths) && conv.docPaths.length > 0) {
              lines.push(`Docs: ${(conv.docPaths as string[]).join(', ')}`);
            }
            if (Array.isArray(conv.protectedPaths) && conv.protectedPaths.length > 0) {
              lines.push(`Protected: ${(conv.protectedPaths as string[]).join(', ')}`);
            }
            if (Array.isArray(conv.verificationCommands) && conv.verificationCommands.length > 0) {
              lines.push(`Verify Gates: ${(conv.verificationCommands as string[]).join(' ; ')}`);
            }
            return lines.join('\n');
          };
          break;
        }

        if (connection.mode === 'agent_session' && hasManagerWrite) {
          const status = await client.request<{
            readonly caller?: {
              readonly orchestrationDepth?: number;
              readonly studioAuthority?: boolean;
            };
          }>('GET', '/api/cli/status');
          if (status.caller?.orchestrationDepth !== 0 || status.caller?.studioAuthority !== true) {
            throw new CliClientError(
              'studio_authority_required',
              "Caller role does not have studioAuthority enabled. Enable '允许管理工作台与编排角色' on this Manager role first.",
              403
            );
          }
        }

        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const payload: Record<string, unknown> = {
          ...(project === undefined ? {} : { project }),
          ...(expectedRevision === undefined ? {} : { expectedRevision })
        };

        if (hasManagerWrite && typeof flags['--manager-role'] === 'string') {
          const val = flags['--manager-role'].trim();
          payload.managerRoleId = val === 'null' || val === '' ? null : val;
        }

        if (hasConventionWrites) {
          const conventions: Record<string, unknown> = {};
          if (typeof flags['--autonomy'] === 'string') {
            conventions.autonomyMode = flags['--autonomy'].trim();
          }
          if (typeof flags['--branch-policy'] === 'string') {
            conventions.branchPolicy = flags['--branch-policy'].trim();
          }
          if (typeof flags['--base-branch'] === 'string') {
            const val = flags['--base-branch'].trim();
            conventions.baseBranch = val === 'null' ? '' : val;
          }
          if (typeof flags['--branch-prefix'] === 'string') {
            const val = flags['--branch-prefix'].trim();
            conventions.branchPrefix = val === 'null' ? '' : val;
          }
          if (typeof flags['--docs'] === 'string') {
            conventions.docPaths = parseCommaSeparatedList(flags['--docs']);
          }
          if (typeof flags['--protected'] === 'string') {
            conventions.protectedPaths = parseCommaSeparatedList(flags['--protected']);
          }
          if (typeof flags['--verify-cmd'] === 'string') {
            conventions.verificationCommands = parseCommandList(flags['--verify-cmd']);
          }
          if (typeof flags['--review-policy'] === 'string') {
            conventions.reviewPolicy = flags['--review-policy'].trim();
          }
          payload.conventions = conventions;
        }

        if (hasRosterWrites) {
          const roster: Record<string, unknown> = {};
          const setSlot = (flagKey: string, slotKey: string) => {
            if (typeof flags[flagKey] === 'string') {
              const val = (flags[flagKey] as string).trim();
              roster[slotKey] = val === 'null' || val === '' ? null : val;
            }
          };
          setSlot('--executor-role', 'executorRoleId');
          setSlot('--designer-role', 'designerRoleId');
          setSlot('--reviewer-role', 'reviewerRoleId');
          setSlot('--verifier-role', 'verifierRoleId');
          payload.roster = roster;
        }

        if (hasPoolWrites) {
          const agentPool: Record<string, unknown> = {};
          if (typeof flags['--pool-mode'] === 'string') {
            agentPool.mode = flags['--pool-mode'].trim();
          }
          if (typeof flags['--pool-roles'] === 'string') {
            agentPool.allowedRoleIds = parseCommaSeparatedList(flags['--pool-roles']);
          }
          if (typeof flags['--recruiting-policy'] === 'string') {
            agentPool.recruitingPolicy = flags['--recruiting-policy'].trim();
          }
          if (typeof flags['--default-reviewer'] === 'string') {
            const val = flags['--default-reviewer'].trim();
            agentPool.defaultReviewerRoleId = val === 'null' || val === '' ? null : val;
          }
          if (typeof flags['--default-verifier'] === 'string') {
            const val = flags['--default-verifier'].trim();
            agentPool.defaultVerifierRoleId = val === 'null' || val === '' ? null : val;
          }
          payload.agentPool = agentPool;
        }

        const updatedSpace = await requestTaskSpacePatch<Record<string, unknown>>(
          connection,
          io.fetch ?? fetch,
          '/api/task-space/board',
          payload
        );
        data = updatedSpace;
        humanOutput = () =>
          `Updated conventions & roster for '${String(updatedSpace.displayName ?? '')}' (revision ${String(updatedSpace.revision ?? '')}).`;
        break;
      }
      case 'task blackboard': {
        const writeSources = [
          flags['--set'],
          flags['--set-file'],
          flags['--append'],
          flags['--append-file']
        ].filter((v) => v !== undefined);
        if (writeSources.length > 1) {
          throw new CliClientError(
            'cli_usage_error',
            'Pass at most one of --set, --set-file, --append, or --append-file.',
            2
          );
        }
        const project = resolveTaskProjectParam(flags, connection.mode, cwd);
        const explicitDemandId =
          typeof flags['--demand'] === 'string' && flags['--demand'].trim() !== ''
            ? flags['--demand'].trim()
            : undefined;
        const nextStepText =
          typeof flags['--next-step'] === 'string' ? flags['--next-step'] : undefined;
        const nextStepOwner =
          typeof flags['--next-owner'] === 'string' ? flags['--next-owner'].trim() : undefined;
        const gateAction =
          typeof flags['--gate'] === 'string' ? flags['--gate'].trim() : undefined;
        let proposedRoles: Record<string, unknown>[] | undefined;
        if (typeof flags['--propose-role'] === 'string') {
          let parsed: unknown;
          try {
            parsed = JSON.parse(flags['--propose-role']);
          } catch {
            throw new CliClientError(
              'cli_usage_error',
              "Flag '--propose-role' must be valid JSON (object or array of role specs).",
              2
            );
          }
          const items = Array.isArray(parsed) ? parsed : [parsed];
          if (
            items.length === 0 ||
            items.some((item) => typeof item !== 'object' || item === null || Array.isArray(item))
          ) {
            throw new CliClientError(
              'cli_usage_error',
              "Flag '--propose-role' must be a JSON object or non-empty array of role spec objects.",
              2
            );
          }
          proposedRoles = items as Record<string, unknown>[];
        }

        const hasDemandMetaWrites =
          nextStepText !== undefined ||
          nextStepOwner !== undefined ||
          gateAction !== undefined ||
          proposedRoles !== undefined;

        let targetDemandId = explicitDemandId;
        let prefetchedBoard: Record<string, unknown> | undefined;
        if (targetDemandId === undefined && connection.mode === 'agent_session') {
          const qs = project === undefined ? '' : `?project=${encodeURIComponent(project)}`;
          prefetchedBoard = await client.request<Record<string, unknown>>(
            'GET',
            `/api/task-space/board${qs}`
          );
          const demands = Array.isArray(prefetchedBoard.demands)
            ? (prefetchedBoard.demands as Record<string, unknown>[])
            : [];
          const tasks = Array.isArray(prefetchedBoard.tasks)
            ? (prefetchedBoard.tasks as Record<string, unknown>[])
            : [];
          const currentBranch =
            typeof prefetchedBoard.currentBranch === 'string' &&
            prefetchedBoard.currentBranch.trim() !== ''
              ? prefetchedBoard.currentBranch.trim()
              : null;
          const callerChatId = connection.defaultChatId;
          const taskDemandIdsForChat = new Set<string>();
          if (callerChatId !== undefined) {
            for (const t of tasks) {
              if (t.activeChatId === callerChatId && typeof t.demandId === 'string') {
                taskDemandIdsForChat.add(t.demandId);
              }
            }
          }
          const matchedIds: string[] = [];
          for (const d of demands) {
            if (d.status === 'archived' || typeof d.demandId !== 'string') continue;
            const branches = Array.isArray(d.branches) ? (d.branches as string[]) : [];
            const participants = Array.isArray(d.participants)
              ? (d.participants as Record<string, unknown>[])
              : [];
            const matchesChat =
              callerChatId !== undefined &&
              (taskDemandIdsForChat.has(d.demandId) ||
                participants.some(
                  (p) =>
                    Array.isArray(p.sessions) &&
                    (p.sessions as Record<string, unknown>[]).some((s) => s.chatId === callerChatId)
                ));
            const matchesBranch = currentBranch !== null && branches.includes(currentBranch);
            if (matchesChat || matchesBranch) {
              matchedIds.push(d.demandId);
            }
          }
          if (matchedIds.length === 1) {
            targetDemandId = matchedIds[0]!;
          }
        }

        if (targetDemandId === undefined && hasDemandMetaWrites) {
          throw new CliClientError(
            'cli_usage_error',
            'Flags --next-step, --next-owner, --gate, and --propose-role require --demand <demandId> (or a unique active demand bound to the current chat/branch).',
            2
          );
        }

        if (targetDemandId !== undefined) {
          if (writeSources.length === 0 && !hasDemandMetaWrites) {
            const detail = await client.request<Record<string, unknown>>(
              'GET',
              `/api/task-space/demands/${encodeURIComponent(targetDemandId)}`
            );
            const demand = (detail.demand ?? {}) as Record<string, unknown>;
            const brief = typeof demand.briefMarkdown === 'string' ? demand.briefMarkdown : '';
            data = {
              demandId: demand.demandId ?? targetDemandId,
              projectKey: demand.projectKey,
              title: demand.title,
              status: demand.status,
              briefMarkdown: brief,
              blackboardMarkdown: brief,
              nextStepText: demand.nextStepText ?? '',
              nextStepOwner: demand.nextStepOwner ?? 'none',
              revision: demand.revision ?? 1,
              demand
            };
            humanOutput = () =>
              brief.trim() !== '' ? brief : '(demand brief is empty)';
            break;
          }

          let expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
          const setMarkdown =
            typeof flags['--set-file'] === 'string'
              ? readUtf8OptionFile(flags['--set-file'], cwd, '--set-file')
              : typeof flags['--set'] === 'string'
                ? flags['--set']
                : undefined;
          const appendMarkdown =
            typeof flags['--append-file'] === 'string'
              ? readUtf8OptionFile(flags['--append-file'], cwd, '--append-file')
              : typeof flags['--append'] === 'string'
                ? flags['--append']
                : undefined;

          const needPatch =
            setMarkdown !== undefined ||
            appendMarkdown !== undefined ||
            nextStepText !== undefined ||
            nextStepOwner !== undefined ||
            (proposedRoles !== undefined && gateAction === undefined);

          let latestDemand: Record<string, unknown> | undefined;
          if (needPatch) {
            latestDemand = await requestTaskSpacePatch<Record<string, unknown>>(
              connection,
              io.fetch ?? fetch,
              `/api/task-space/demands/${encodeURIComponent(targetDemandId)}`,
              {
                ...(setMarkdown === undefined ? {} : { briefMarkdown: setMarkdown }),
                ...(appendMarkdown === undefined ? {} : { appendBriefMarkdown: appendMarkdown }),
                ...(nextStepText === undefined ? {} : { nextStepText }),
                ...(nextStepOwner === undefined ? {} : { nextStepOwner }),
                ...(proposedRoles !== undefined && gateAction === undefined ? { proposedRoles } : {}),
                ...(expectedRevision === undefined ? {} : { expectedRevision })
              }
            );
            if (typeof latestDemand.revision === 'number') {
              expectedRevision = latestDemand.revision;
            }
          }

          if (gateAction !== undefined) {
            const gateSummary = setMarkdown ?? appendMarkdown;
            const gateRes = await client.request<Record<string, unknown>>(
              'POST',
              `/api/task-space/demands/${encodeURIComponent(targetDemandId)}/gate`,
              {
                action: gateAction,
                ...(gateSummary === undefined ? {} : { summary: gateSummary }),
                ...(nextStepText === undefined ? {} : { nextStepText }),
                ...(proposedRoles === undefined ? {} : { proposedRoles }),
                ...(expectedRevision === undefined ? {} : { expectedRevision })
              }
            );
            const gatedDemand = (gateRes.demand ?? latestDemand ?? {}) as Record<string, unknown>;
            data = gatedDemand;
            humanOutput = () =>
              `Updated demand '${String(gatedDemand.title ?? targetDemandId)}' via gate '${gateAction}' (revision ${String(gatedDemand.revision ?? '')}).`;
            break;
          }

          data = latestDemand!;
          humanOutput = () =>
            `Updated brief for demand '${String(latestDemand?.title ?? targetDemandId)}' (revision ${String(latestDemand?.revision ?? '')}).`;
          break;
        }

        if (writeSources.length === 0) {
          const qs = project === undefined ? '' : `?project=${encodeURIComponent(project)}`;
          const board =
            prefetchedBoard ??
            (await client.request<Record<string, unknown>>('GET', `/api/task-space/board${qs}`));
          const space = (board.space ?? {}) as Record<string, unknown>;
          data = {
            projectKey: space.projectKey,
            displayName: space.displayName,
            blackboardMarkdown: space.blackboardMarkdown ?? '',
            revision: space.revision ?? 0,
            blackboardShares: board.blackboardShares ?? []
          };
          humanOutput = () =>
            typeof space.blackboardMarkdown === 'string' && space.blackboardMarkdown.trim() !== ''
              ? space.blackboardMarkdown
              : '(blackboard is empty)';
          break;
        }

        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const setMarkdown =
          typeof flags['--set-file'] === 'string'
            ? readUtf8OptionFile(flags['--set-file'], cwd, '--set-file')
            : typeof flags['--set'] === 'string'
              ? flags['--set']
              : undefined;
        const appendMarkdown =
          typeof flags['--append-file'] === 'string'
            ? readUtf8OptionFile(flags['--append-file'], cwd, '--append-file')
            : typeof flags['--append'] === 'string'
              ? flags['--append']
              : undefined;

        const updatedSpace = await requestTaskSpacePatch<Record<string, unknown>>(
          connection,
          io.fetch ?? fetch,
          '/api/task-space/board',
          {
            ...(project === undefined ? {} : { project }),
            ...(setMarkdown === undefined ? {} : { blackboardMarkdown: setMarkdown }),
            ...(appendMarkdown === undefined ? {} : { appendBlackboardMarkdown: appendMarkdown }),
            ...(expectedRevision === undefined ? {} : { expectedRevision })
          }
        );
        data = updatedSpace;
        humanOutput = () =>
          `Updated blackboard for '${String(updatedSpace.displayName ?? '')}' (revision ${String(updatedSpace.revision ?? '')}).`;
        break;
      }
      case 'task handoff': {
        const taskId = resolveRequiredPositional(positionals, 0, 'taskId', command);
        if (flags['--note'] !== undefined && flags['--note-file'] !== undefined) {
          throw new CliClientError('cli_usage_error', 'Pass either --note or --note-file, not both.', 2);
        }
        const kind = typeof flags['--kind'] === 'string' ? flags['--kind'].trim() : 'role_relay';
        const note =
          typeof flags['--note-file'] === 'string'
            ? readUtf8OptionFile(flags['--note-file'], cwd, '--note-file')
            : typeof flags['--note'] === 'string'
              ? flags['--note']
              : undefined;
        const shareSourceChat = parseOptionalBoolean(
          flags['--share-current-chat'],
          '--share-current-chat'
        );
        const createWorktree = parseOptionalBoolean(flags['--create-worktree'], '--create-worktree');
        const worktreePath =
          typeof flags['--worktree'] === 'string' && flags['--worktree'].trim() !== ''
            ? resolveAbsPath(flags['--worktree'].trim(), cwd)
            : undefined;
        const expectedRevision = parseOptionalInt(flags['--expected-revision'], '--expected-revision');
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');

        const result = await client.request<Record<string, unknown>>(
          'POST',
          `/api/task-space/tasks/${encodeURIComponent(taskId)}/handoff`,
          {
            kind,
            ...(typeof flags['--to-role'] === 'string'
              ? { toRoleId: flags['--to-role'].trim() }
              : {}),
            ...(typeof flags['--to-chat'] === 'string'
              ? { toChatId: flags['--to-chat'].trim() }
              : {}),
            ...(note === undefined ? {} : { note }),
            ...(shareSourceChat === undefined ? {} : { shareSourceChat }),
            ...(typeof flags['--share-id'] === 'string'
              ? { shareId: flags['--share-id'].trim() }
              : {}),
            ...(createWorktree === undefined ? {} : { createWorktree }),
            ...(worktreePath === undefined ? {} : { worktreePath }),
            ...(typeof flags['--branch'] === 'string' ? { branch: flags['--branch'].trim() } : {}),
            ...(typeof flags['--base'] === 'string' ? { baseBranch: flags['--base'].trim() } : {}),
            ...(typeof flags['--subtopic'] === 'string'
              ? { subtopic: flags['--subtopic'].trim() }
              : {}),
            ...(typeof flags['--verdict'] === 'string' ? { verdict: flags['--verdict'].trim() } : {}),
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            ...(operationId === undefined ? {} : { operationId })
          }
        );
        data = result;
        humanOutput = () => {
          const handoff = (result.handoff ?? {}) as Record<string, unknown>;
          const share = result.share as Record<string, unknown> | undefined;
          const shareNote = share?.shareId ? ` (shareId=${String(share.shareId)})` : '';
          return `Handoff ${String(handoff.handoffId ?? '')} [${String(handoff.kind ?? '')}] committed for ${taskId}${shareNote}.`;
        };
        break;
      }
      case 'task share-chat': {
        const rawFromFlag =
          typeof flags['--from-chat'] === 'string' ? flags['--from-chat'].trim() : undefined;
        const rawPositional = positionals[0]?.trim() || undefined;
        if (rawFromFlag !== undefined && rawPositional !== undefined && rawFromFlag !== rawPositional) {
          throw new CliClientError(
            'cli_usage_error',
            'Specify source chat either as positional <sourceChatId> or --from-chat, not both.',
            2
          );
        }
        const rawFrom = rawFromFlag ?? rawPositional;
        const sourceCandidate =
          rawFrom === undefined || rawFrom === 'current' || rawFrom === 'self'
            ? global.chatId === 'current' || global.chatId === 'self'
              ? connection.defaultChatId
              : (global.chatId ?? connection.defaultChatId)
            : rawFrom;
        if (!sourceCandidate || !UUID_PATTERN.test(sourceCandidate)) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'task share-chat' requires a valid source chat UUID (pass <sourceChatId> or --from-chat <uuid|current>).",
            2
          );
        }

        if (flags['--summary'] !== undefined && flags['--summary-file'] !== undefined) {
          throw new CliClientError(
            'cli_usage_error',
            'Pass either --summary or --summary-file, not both.',
            2
          );
        }
        if (flags['--note'] !== undefined && flags['--note-file'] !== undefined) {
          throw new CliClientError(
            'cli_usage_error',
            'Pass either --note or --note-file, not both.',
            2
          );
        }
        const summaryMarkdown =
          typeof flags['--summary-file'] === 'string'
            ? readUtf8OptionFile(flags['--summary-file'], cwd, '--summary-file')
            : typeof flags['--summary'] === 'string'
              ? flags['--summary']
              : undefined;
        const note =
          typeof flags['--note-file'] === 'string'
            ? readUtf8OptionFile(flags['--note-file'], cwd, '--note-file')
            : typeof flags['--note'] === 'string'
              ? flags['--note']
              : undefined;
        const selectedTurnIndices =
          typeof flags['--turns'] === 'string' ? parseTurnIndexList(flags['--turns']) : undefined;
        const mode =
          selectedTurnIndices !== undefined && summaryMarkdown === undefined
            ? 'selected_turns'
            : 'summary_and_index';

        const toRole =
          typeof flags['--to-role'] === 'string' && flags['--to-role'].trim() !== ''
            ? flags['--to-role'].trim()
            : undefined;
        const targetsSelected = [
          flags['--to-task'] !== undefined,
          flags['--to-blackboard'] === true,
          flags['--to-chat'] !== undefined,
          toRole !== undefined,
          flags['--create-task'] !== undefined
        ].filter(Boolean).length;
        if (targetsSelected !== 1) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'task share-chat' requires exactly one target: --to-task <id>, --to-blackboard, --to-chat <chatId>, --to-role <role>, or --create-task <title>.",
            2
          );
        }

        const targetKind =
          flags['--to-blackboard'] === true
            ? 'blackboard'
            : flags['--to-chat'] !== undefined || toRole !== undefined
              ? 'chat'
              : 'task';
        const project =
          typeof flags['--project'] === 'string' && flags['--project'].trim() !== ''
            ? resolveAbsPath(flags['--project'].trim(), cwd)
            : targetKind === 'blackboard' || flags['--create-task'] !== undefined
              ? connection.mode === 'local_owner'
                ? cwd
                : undefined
              : undefined;
        const worktreeDir =
          typeof flags['--worktree'] === 'string' && flags['--worktree'].trim() !== ''
            ? resolveAbsPath(flags['--worktree'].trim(), cwd)
            : undefined;
        const chatTitle =
          typeof flags['--chat-title'] === 'string' && flags['--chat-title'].trim() !== ''
            ? flags['--chat-title'].trim()
            : undefined;
        const searchable = parseOptionalBoolean(flags['--searchable'], '--searchable');
        const stage = parseOptionalBoolean(flags['--stage'], '--stage');
        const operationId = resolveOptionalUuidFlag(flags['--retry-operation'], '--retry-operation');

        const shared = await client.request<Record<string, unknown>>('POST', '/api/task-space/shares', {
          sourceChatId: sourceCandidate,
          mode,
          targetKind,
          ...(project === undefined ? {} : { project }),
          ...(typeof flags['--to-task'] === 'string' ? { taskId: flags['--to-task'].trim() } : {}),
          ...(typeof flags['--to-chat'] === 'string'
            ? { targetChatId: flags['--to-chat'].trim() }
            : {}),
          ...(toRole !== undefined
            ? {
                createTargetChat: {
                  roleId: toRole,
                  ...(worktreeDir === undefined ? {} : { directory: worktreeDir }),
                  ...(chatTitle === undefined ? {} : { title: chatTitle })
                }
              }
            : {}),
          ...(typeof flags['--create-task'] === 'string'
            ? { createTask: { title: flags['--create-task'].trim() } }
            : {}),
          ...(typeof flags['--title'] === 'string' ? { title: flags['--title'].trim() } : {}),
          ...(summaryMarkdown === undefined ? {} : { summaryMarkdown }),
          ...(selectedTurnIndices === undefined ? {} : { selectedTurnIndices }),
          ...(searchable === undefined ? {} : { searchable }),
          ...(stage === true ? { deliveryMode: 'stage_draft' } : {}),
          ...(note === undefined ? {} : { note }),
          ...(operationId === undefined ? {} : { operationId })
        });
        data = shared;
        humanOutput = () => {
          const share = (shared.share ?? {}) as Record<string, unknown>;
          return `Created conversation share ${String(share.shareId ?? '')} (${String(share.mode ?? '')}, searchable=${String(share.searchable ?? false)}, turns=${String(share.snapshotTurnCount ?? 0)}).`;
        };
        break;
      }
      case 'task search-shared': {
        const shareId = resolveRequiredPositional(positionals, 0, 'shareId', command);
        const query = resolveRequiredPositional(positionals, 1, 'query', command);
        const limit = parseOptionalInt(flags['--limit'], '--limit');
        const params = new URLSearchParams({ q: query });
        if (limit !== undefined) params.set('limit', String(limit));
        const res = await client.request<Record<string, unknown>>(
          'GET',
          `/api/task-space/shares/${encodeURIComponent(shareId)}/search?${params.toString()}`
        );
        data = res;
        humanOutput = () => {
          const hits = Array.isArray(res.hits) ? (res.hits as Record<string, unknown>[]) : [];
          if (hits.length === 0) return `(no matches for "${query}" in ${shareId})`;
          return hits
            .map(
              (h) =>
                `- Turn #${String(h.turnIndex ?? '')} [${String(h.matchedVia ?? '')} score=${String(h.score ?? '')}]: ${String(h.snippet ?? '')}`
            )
            .join('\n');
        };
        break;
      }
      case 'task read-shared': {
        const shareId = resolveRequiredPositional(positionals, 0, 'shareId', command);
        const turn = parseOptionalInt(flags['--turn'], '--turn');
        if (turn === undefined || turn < 1) {
          throw new CliClientError(
            'cli_usage_error',
            "Command 'task read-shared' requires --turn <n> (>= 1).",
            2
          );
        }
        const window = parseOptionalInt(flags['--window'], '--window');
        const params = new URLSearchParams({ turn: String(turn) });
        if (window !== undefined) params.set('window', String(window));
        const res = await client.request<Record<string, unknown>>(
          'GET',
          `/api/task-space/shares/${encodeURIComponent(shareId)}/turns?${params.toString()}`
        );
        data = res;
        humanOutput = () => {
          const turns = Array.isArray(res.turns) ? (res.turns as Record<string, unknown>[]) : [];
          if (turns.length === 0) return `(no turns found around #${turn} in ${shareId})`;
          return turns
            .map(
              (t) =>
                `--- Turn #${String(t.turnIndex ?? '')} ---\nUser: ${String(t.userText ?? '')}\nAssistant: ${String(t.assistantText ?? '')}`
            )
            .join('\n\n');
        };
        break;
      }
      default: {
        throw new CliClientError('cli_usage_error', `Unsupported command '${command}'.`, 2);
      }
    }

    printSuccess(
      parsed.global.json,
      data,
      humanOutput ?? (() => JSON.stringify(data, null, 2)),
      stdout,
      topLevelExtras
    );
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
