import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import type {
  RuntimeChildProcess,
  RuntimeProcessSpawner
} from '../src/index.js';

export const SCOPE_ID = '11111111-1111-4111-8111-111111111111';
export const CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';
export const SECRET = 'fake-w04a-r01-secret';
export const SECRET_ENV_NAME = 'WORKBENCH_OPENCODE_MODEL_KEY';
export const PASSWORD = 'fake-r01-password';

export interface ConfigEntry {
  readonly path: string;
  readonly config: Record<string, any>;
}

export function temporaryDirectory(prefix = 'workbench-w04a-r01-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function findConfigEntries(root: string): ConfigEntry[] {
  const entries: ConfigEntry[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const full = path.join(directory, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (name === 'opencode.jsonc') {
        entries.push({ path: full, config: JSON.parse(readFileSync(full, 'utf8')) });
      }
    }
  };
  walk(root);
  return entries;
}

export interface FakeChildOptions {
  readonly pid?: number | undefined;
  readonly password?: string;
  readonly ignoreKill?: boolean;
}

export class FakeChild extends EventEmitter implements RuntimeChildProcess {
  pid: number | undefined;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killSignals: NodeJS.Signals[] = [];
  readonly ignoreKill: boolean;

  get killed(): boolean {
    return this.killSignals.length > 0;
  }
  readonly #password: string;
  exited = false;

  constructor(options: FakeChildOptions = {}) {
    super();
    this.pid = 'pid' in options ? options.pid : 4321;
    this.#password = options.password ?? PASSWORD;
    this.ignoreKill = options.ignoreKill ?? false;
  }

  banner(
    port: number,
    chunks: readonly (string | Buffer)[] = [
      `server listening on http://127.0.0.1:${port}\nserver password ${this.#password}\n`
    ]
  ): void {
    setImmediate(() => {
      for (const chunk of chunks) this.stdout.write(chunk);
    });
  }

  emitError(message = 'spawn failed'): void {
    setImmediate(() => this.emit('error', new Error(message)));
  }

  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code, signal);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killSignals.push(signal);
    if (this.exited) return false;
    if (this.ignoreKill) return true;
    setImmediate(() => this.exit(0, null));
    return true;
  }
}

export interface FakeSpawnerOptions {
  readonly autoBanner?: boolean;
  readonly chunkBanner?: boolean;
  readonly splitAnsiBytes?: boolean;
  readonly ignoreKill?: boolean;
  readonly throwOnSpawn?: boolean;
}

export class FakeSpawner implements RuntimeProcessSpawner {
  count = 0;
  readonly children: FakeChild[] = [];
  readonly commands: string[] = [];
  readonly envs: Record<string, string>[] = [];
  readonly portToRuntimeId = new Map<number, string>();
  readonly options: FakeSpawnerOptions;
  readonly portBase: number;

  constructor(options: FakeSpawnerOptions = {}, portBase = 45678) {
    this.options = options;
    this.portBase = portBase;
  }

  nextPort(): number {
    return this.portBase + this.count;
  }

  spawn(
    command: string,
    args: readonly string[],
    options: { readonly env: Record<string, string> }
  ): RuntimeChildProcess {
    if (this.options.throwOnSpawn) throw new Error('spawn refused');
    this.count += 1;
    this.commands.push(command);
    this.envs.push(options.env);
    const portIndex = args.indexOf('--port');
    const port = portIndex >= 0 ? Number(args[portIndex + 1]) : this.portBase;
    const match = (options.env.XDG_CONFIG_HOME ?? '').match(/\/runtime\/([0-9a-f-]{36})\//i);
    if (match?.[1]) this.portToRuntimeId.set(port, match[1]);
    const child = new FakeChild({
      pid: 4300 + this.count,
      ...(this.options.ignoreKill === undefined ? {} : { ignoreKill: this.options.ignoreKill })
    });
    this.children.push(child);
    if (this.options.autoBanner !== false) {
      const chunk = `server listening on http://127.0.0.1:${port}\nserver password ${PASSWORD}\n`;
      if (this.options.splitAnsiBytes) {
        const banner = Buffer.from(
          `note: h\u00e9llo\r\nserver listening on http://127.0.0.1:${port}\r\n` +
            `\x1b[32mserver password ${PASSWORD}\x1b[0m\r\n`
        );
        const bytes = [...banner];
        const splitPoints = new Set<number>();
        for (let index = 0; index < bytes.length - 1; index += 1) {
          if (bytes[index] === 0xc3 && bytes[index + 1] === 0xa9) splitPoints.add(index + 1);
          if (bytes[index] === 0x1b) splitPoints.add(index + 1);
        }
        const chunks: Buffer[] = [];
        let start = 0;
        for (const point of [...splitPoints].sort((a, b) => a - b)) {
          chunks.push(banner.subarray(start, point));
          start = point;
        }
        chunks.push(banner.subarray(start));
        child.banner(port, chunks);
      } else if (this.options.chunkBanner) {
        child.banner(port, [
          `server listening on http://127.0.0.1:${port}\r`,
          `\n\x1b[32mserver password `,
          `${PASSWORD}\x1b[0m\n`
        ]);
      } else {
        child.banner(port, [chunk]);
      }
    }
    return child;
  }
}

export type NativeHook<T> = (value: T, context: { config: Record<string, any>; directory: string }) => T;

export interface FakeNativeHooks {
  readonly providers?: NativeHook<Record<string, any>[]>;
  readonly models?: NativeHook<Record<string, any>[]>;
  readonly defaultModel?: NativeHook<Record<string, any> | null>;
  readonly agents?: NativeHook<Record<string, any>[]>;
  readonly configs?: NativeHook<Record<string, any>[]>;
  readonly integration?: NativeHook<Record<string, any>>;
  readonly skills?: NativeHook<Record<string, any>[]>;
  readonly mcp?: NativeHook<Record<string, any>[]>;
  readonly beforeSessionCreate?: (body: Record<string, any>) => Response | undefined;
  readonly beforeSessionGet?: (session: Record<string, any> | undefined) => Response | undefined;
  readonly beforeSessionMove?: (
    session: Record<string, any> | undefined,
    body: { directory: string }
  ) => Response | undefined;
}

export interface FakeNativeServer {
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly requests: string[];
  readonly requestsWithQuery: URL[];
  readonly sessions: Map<string, Record<string, any>>;
  readonly authorizations: string[];
  posts: number;
  moves: number;
}

export function createFakeNativeServer(
  root: string,
  spawner: FakeSpawner,
  hooks: FakeNativeHooks = {}
): FakeNativeServer {
  const sessions = new Map<string, Record<string, any>>();
  const requests: string[] = [];
  const requestsWithQuery: URL[] = [];
  const authorizations: string[] = [];
  let posts = 0;
  let moves = 0;

  const configFor = (url: URL): ConfigEntry | undefined => {
    const runtimeId = spawner.portToRuntimeId.get(Number(url.port));
    const entries = findConfigEntries(root);
    return (
      (runtimeId === undefined
        ? undefined
        : entries.find((entry) => entry.path.includes(`/runtime/${runtimeId}/`))) ?? entries[0]
    );
  };

  const modelsFor = (config: Record<string, any>): Record<string, any>[] => {
    const alias = Object.keys(config.providers ?? {})[0];
    if (!alias) return [];
    const modelId = config.model?.model;
    const variant = config.model?.variant;
    if (modelId === undefined) return [];
    return [
      {
        providerID: alias,
        id: modelId,
        modelID: modelId,
        name: 'fake-model',
        status: 'active',
        enabled: true,
        variants:
          variant === undefined
            ? []
            : [{ id: variant, settings: { reasoningEffort: variant } }]
      }
    ];
  };

  const agentsFor = (config: Record<string, any>): Record<string, any>[] => {
    const agentId = Object.keys(config.agents ?? {})[0];
    if (!agentId) return [];
    const agent = config.agents[agentId];
    const model = agent.model as
      | { providerID: string; model: string; variant?: string }
      | undefined;
    return [
      {
        id: agentId,
        name: agentId,
        mode: agent.mode,
        system: agent.system,
        ...(model === undefined
          ? {}
          : {
              model: {
                providerID: model.providerID,
                id: model.model,
                ...(model.variant === undefined ? {} : { variant: model.variant })
              }
            }),
        hidden: false
      },
      { id: 'title', name: 'Title', mode: 'primary', hidden: false },
      { id: 'summary', name: 'Summary', mode: 'primary', hidden: false },
      { id: 'compaction', name: 'Compaction', mode: 'primary', hidden: false }
    ];
  };

  const skillsFor = (config: Record<string, any>): Record<string, any>[] => {
    const roots = Array.isArray(config.skills) ? config.skills : [];
    const result: Record<string, any>[] = [];
    const walk = (directory: string): void => {
      if (!existsSync(directory)) return;
      for (const name of readdirSync(directory)) {
        const full = path.join(directory, name);
        let info;
        try {
          info = statSync(full);
        } catch {
          continue;
        }
        if (info.isDirectory()) {
          walk(full);
          continue;
        }
        if (name !== 'SKILL.md' || !info.isFile()) continue;
        const content = readFileSync(full, 'utf8');
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? '';
        const skillName = /^name:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim();
        const description = /^description:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim();
        result.push({
          id: skillName ?? name,
          name: skillName ?? name,
          path: full,
          ...(description === undefined ? {} : { description })
        });
      }
    };
    for (const root of roots) if (typeof root === 'string') walk(root);
    return result;
  };

  const mcpFor = (config: Record<string, any>): Record<string, any>[] => {
    const servers =
      config.mcp && typeof config.mcp === 'object' && config.mcp.servers
        ? config.mcp.servers
        : {};
    return Object.entries(servers).map(([name, value]) => ({
      name,
      status: {
        status:
          value && typeof value === 'object' && value.disabled === true
            ? 'disabled'
            : 'connected'
      }
    }));
  };

  const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    requests.push(`${method} ${url.pathname}`);
    requestsWithQuery.push(url);
    const authorization = (init.headers as Record<string, string> | undefined)?.authorization;
    if (typeof authorization === 'string') authorizations.push(authorization);
    const entry = configFor(url);
    const config = entry?.config ?? {};
    const alias = String(Object.keys(config.providers ?? {})[0] ?? '');
    const modelId = String(config.model?.model ?? '');
    const directory = url.searchParams.get('location[directory]') ?? '';

    if (method === 'GET' && url.pathname === '/api/info') {
      const runtimeId = spawner.portToRuntimeId.get(Number(url.port));
      const index = [...spawner.portToRuntimeId.entries()].findIndex(([port]) => port === Number(url.port));
      void runtimeId;
      return Response.json({ version: '2.2.7', pid: 4300 + index + 1 });
    }
    if (method === 'GET' && url.pathname === '/api/provider') {
      const base = [...new Map([
        ...Object.keys(config.providers ?? {}).map((id) => [
          id,
          {
            id,
            canonical: config.providers[id]?.canonical ?? id,
            name: id,
            activation: 'enabled'
          }
        ]),
        ...modelsFor(config).map((model) => [
          String(model.providerID),
          {
            id: String(model.providerID),
            canonical: model.canonical,
            name: String(model.providerID),
            activation: 'enabled'
          }
        ])
      ]).values()];
      return Response.json({
        location: { directory },
        data: hooks.providers ? hooks.providers(base, { config, directory }) : base
      });
    }
    if (method === 'GET' && url.pathname === '/api/model') {
      const base = modelsFor(config);
      return Response.json({ location: { directory }, data: hooks.models ? hooks.models(base, { config, directory }) : base });
    }
    if (method === 'GET' && url.pathname === '/api/model/default') {
      const base = modelsFor(config)[0] ?? null;
      return Response.json({
        location: { directory },
        data: hooks.defaultModel ? hooks.defaultModel(base, { config, directory }) : base
      });
    }
    if (method === 'GET' && url.pathname === '/api/agent') {
      const base = agentsFor(config);
      return Response.json({
        location: { directory },
        data: hooks.agents ? hooks.agents(base, { config, directory }) : base
      });
    }
    if (method === 'GET' && url.pathname === '/api/config') {
      const base = entry === undefined ? [] : [{ type: 'document', path: entry.path, info: config }];
      return Response.json(hooks.configs ? hooks.configs(base, { config, directory }) : base);
    }
    if (method === 'GET' && url.pathname.startsWith('/api/integration/')) {
      const integrationId = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      const base = {
        id: integrationId,
        name: integrationId,
        methods: [{ type: 'env', names: [SECRET_ENV_NAME] }],
        connections: [{ type: 'env', name: SECRET_ENV_NAME }]
      };
      return Response.json({
        location: { directory },
        data: hooks.integration ? hooks.integration(base, { config, directory }) : base
      });
    }
    if (method === 'GET' && url.pathname === '/api/skill') {
      const base = skillsFor(config);
      return Response.json({
        location: { directory },
        data: hooks.skills ? hooks.skills(base, { config, directory }) : base
      });
    }
    if (method === 'GET' && url.pathname === '/api/mcp') {
      const base = mcpFor(config);
      return Response.json({
        location: { directory },
        data: hooks.mcp ? hooks.mcp(base, { config, directory }) : base
      });
    }
    if (method === 'POST' && url.pathname === '/api/session') {
      posts += 1;
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      const hooked = hooks.beforeSessionCreate?.(body);
      if (hooked) return hooked;
      const session = {
        id: body.id,
        projectID: 'project',
        title: body.title,
        location: body.location,
        model: body.model,
        agent: body.agent,
        metadata: body.metadata,
        time: { created: 1, updated: 1 }
      };
      sessions.set(body.id, session);
      return Response.json({ data: session });
    }
    if (method === 'GET' && url.pathname.startsWith('/api/session/')) {
      const id = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      const session = sessions.get(id);
      const hooked = hooks.beforeSessionGet?.(session);
      if (hooked) return hooked;
      if (session) return Response.json({ data: session });
    }
    if (method === 'POST' && url.pathname.endsWith('/move')) {
      const id = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      const session = sessions.get(id);
      if (session) {
        moves += 1;
        const body = JSON.parse(String(init.body)) as { directory: string };
        const hooked = hooks.beforeSessionMove?.(session, body);
        if (hooked) return hooked;
        sessions.set(id, { ...session, location: { directory: body.directory } });
        return new Response(null, { status: 204 });
      }
    }
    return Response.json({ _tag: 'NotFound', message: 'not found' }, { status: 404 });
  };

  return {
    fetchImpl,
    requests,
    requestsWithQuery,
    sessions,
    authorizations,
    get posts() {
      return posts;
    },
    get moves() {
      return moves;
    }
  };
}

export function workspace(root: string, name: string): string {
  const directory = path.join(root, name);
  mkdirSync(directory, { recursive: true });
  return directory;
}
