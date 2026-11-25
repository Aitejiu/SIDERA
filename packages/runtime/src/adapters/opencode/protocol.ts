/**
 * OpenCode 2 native HTTP/SSE protocol parsing.
 *
 * This file is an adapter detail, not part of the `workbench.v1` public
 * contracts. It validates only the fields the adapter needs and keeps native
 * ids opaque.
 */

export class OpenCodeProtocolError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`OpenCode response field '${field}' is invalid: ${message}`);
    this.name = 'OpenCodeProtocolError';
    this.field = field;
  }
}

export interface NativeLocation {
  readonly directory: string;
}

export interface NativeModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface NativeModelVariant {
  readonly id: string;
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface NativeModelInfo {
  readonly providerID: string;
  readonly canonical?: string;
  readonly id: string;
  readonly name?: string;
  readonly variants: readonly NativeModelVariant[];
  readonly status: 'alpha' | 'beta' | 'deprecated' | 'active';
  readonly enabled: boolean;
}

export type NativePermissionEffect = 'allow' | 'deny' | 'ask';

export interface NativePermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: NativePermissionEffect;
}

export interface NativeSessionInfo {
  readonly id: string;
  readonly projectID: string;
  readonly title?: string;
  readonly agent?: string;
  readonly model?: NativeModelRef;
  readonly location: NativeLocation;
  readonly subpath?: string;
  readonly outcome?: 'succeeded' | 'failed' | 'interrupted';
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** undefined = field absent, null = explicit Session-level inheritance. */
  readonly permissions?: readonly NativePermissionRule[] | null;
  /** Present while a native revert is staged for this Session. */
  readonly revert?: Readonly<Record<string, unknown>>;
  readonly time: {
    readonly created: number;
    readonly updated: number;
    readonly busy?: number;
    readonly idle?: number;
  };
}

export interface NativeSessionMessage {
  readonly id: string;
  readonly type: string;
  readonly time?: Readonly<Record<string, unknown>>;
  readonly text?: string;
  readonly command?: string;
  readonly agent?: string;
  readonly model?: NativeModelRef;
  /** Distinguishes model values actually reported by Native from projected config facts. */
  readonly modelSource?: 'reported' | 'configured';
  readonly [key: string]: unknown;
}

export interface NativeAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly mode: string;
  readonly description?: string;
  readonly model?: NativeModelRef;
  readonly system?: string;
  readonly hidden?: boolean;
  readonly permissions?: readonly Readonly<Record<string, unknown>>[];
}

export interface NativeSkillInfo {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly description?: string;
}

export interface NativeMcpServer {
  readonly name: string;
  readonly status: Readonly<Record<string, unknown>>;
}

export interface NativeConfigEntry {
  readonly type: 'document' | 'directory';
  readonly path: string;
  readonly info?: Readonly<Record<string, unknown>>;
}

export interface NativeIntegrationMethod {
  readonly type: string;
  readonly names?: readonly string[];
}

export interface NativeConnectionInfo {
  readonly type: string;
  readonly name?: string;
  readonly status?: Readonly<Record<string, unknown>>;
}

export interface NativeProviderInfo {
  readonly id: string;
  readonly canonical?: string;
  readonly integrationID?: string;
  readonly name: string;
  readonly activation: string;
}

export interface NativeIntegrationInfo {
  readonly id: string;
  readonly name: string;
  readonly methods: readonly NativeIntegrationMethod[];
  readonly connections: readonly NativeConnectionInfo[];
}

export interface NativeEvent {
  readonly id?: string;
  readonly type: string;
  readonly created?: number;
  readonly location?: NativeLocation;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly durable?: {
    readonly aggregateID?: string;
    readonly seq?: number;
    readonly version?: number;
  };
}

export interface SseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
}

/** Incremental SSE decoder for OpenCode's `data: <json>` stream. */
export class SseDecoder {
  #buffer = '';

  push(chunk: string): SseFrame[] {
    this.#buffer += chunk.replace(/\r\n/g, '\n');
    const frames: SseFrame[] = [];
    let boundary = this.#buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const block = this.#buffer.slice(0, boundary);
      this.#buffer = this.#buffer.slice(boundary + 2);
      const frame = parseSseBlock(block);
      if (frame) frames.push(frame);
      boundary = this.#buffer.indexOf('\n\n');
    }
    return frames;
  }

  flush(): SseFrame[] {
    if (this.#buffer.trim() === '') return [];
    const block = this.#buffer;
    this.#buffer = '';
    const frame = parseSseBlock(block);
    return frame ? [frame] : [];
  }
}

export function parseSseBlock(block: string): SseFrame | null {
  const data: string[] = [];
  let id: string | undefined;
  let event: string | undefined;

  for (const rawLine of block.split('\n')) {
    if (rawLine === '' || rawLine.startsWith(':')) continue;
    const separator = rawLine.indexOf(':');
    const field = separator < 0 ? rawLine : rawLine.slice(0, separator);
    const value = separator < 0 ? '' : rawLine.slice(separator + 1).replace(/^ /, '');
    if (field === 'data') data.push(value);
    else if (field === 'id') id = value;
    else if (field === 'event') event = value;
  }

  if (data.length === 0) return null;
  return { data: data.join('\n'), ...(id === undefined ? {} : { id }), ...(event === undefined ? {} : { event }) };
}

export function parseSseText(text: string): SseFrame[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n\n')
    .map(parseSseBlock)
    .filter((frame): frame is SseFrame => frame !== null);
}

export function parseEventFrame(frame: SseFrame): NativeEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    throw new OpenCodeProtocolError('event.data', 'not valid JSON');
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    throw new OpenCodeProtocolError('event.type', 'missing string type');
  }
  return parsed as unknown as NativeEvent;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new OpenCodeProtocolError(field, 'expected an object');
  return value;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new OpenCodeProtocolError(field, 'expected a non-empty string');
  }
  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new OpenCodeProtocolError(field, 'expected a finite number');
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function parseLocation(value: unknown, field = 'location'): NativeLocation {
  const record = requireRecord(value, field);
  return { directory: requireString(record.directory, `${field}.directory`) };
}

export function parseModelRef(value: unknown, field = 'model'): NativeModelRef {
  const record = requireRecord(value, field);
  const ref: NativeModelRef = {
    providerID: requireString(record.providerID, `${field}.providerID`),
    id: requireString(record.id, `${field}.id`)
  };
  const variant = optionalString(record.variant);
  return variant === undefined ? ref : { ...ref, variant };
}

export function parseSessionInfo(value: unknown): NativeSessionInfo {
  const record = requireRecord(value, 'session');
  const time = requireRecord(record.time, 'session.time');
  const result: NativeSessionInfo = {
    id: requireString(record.id, 'session.id'),
    projectID: requireString(record.projectID, 'session.projectID'),
    location: parseLocation(record.location, 'session.location'),
    time: {
      created: requireNumber(time.created, 'session.time.created'),
      updated: requireNumber(time.updated, 'session.time.updated'),
      ...(typeof time.busy === 'number' ? { busy: time.busy } : {}),
      ...(typeof time.idle === 'number' ? { idle: time.idle } : {})
    }
  };

  const title = optionalString(record.title);
  const agent = optionalString(record.agent);
  const subpath = optionalString(record.subpath);
  const model = record.model === undefined ? undefined : parseModelRef(record.model, 'session.model');
  const metadata = isRecord(record.metadata) ? record.metadata : undefined;
  const permissions =
    record.permissions === undefined
      ? undefined
      : record.permissions === null
        ? null
        : parsePermissionRules(record.permissions);
  const revert = isRecord(record.revert) ? record.revert : undefined;
  const outcome =
    record.outcome === 'succeeded' || record.outcome === 'failed' || record.outcome === 'interrupted'
      ? record.outcome
      : undefined;

  return {
    ...result,
    ...(title === undefined ? {} : { title }),
    ...(agent === undefined ? {} : { agent }),
    ...(model === undefined ? {} : { model }),
    ...(subpath === undefined ? {} : { subpath }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(revert === undefined ? {} : { revert }),
    ...(outcome === undefined ? {} : { outcome })
  };
}

export function parsePermissionRules(value: unknown): readonly NativePermissionRule[] {
  if (!Array.isArray(value)) {
    throw new OpenCodeProtocolError('session.permissions', 'expected an array');
  }
  return value.map((item, index) => {
    const rule = requireRecord(item, `session.permissions[${index}]`);
    const action = requireString(rule.action, `session.permissions[${index}].action`);
    const resource = requireString(rule.resource, `session.permissions[${index}].resource`);
    if (rule.effect !== 'allow' && rule.effect !== 'deny' && rule.effect !== 'ask') {
      throw new OpenCodeProtocolError(
        `session.permissions[${index}].effect`,
        'expected allow, deny or ask'
      );
    }
    return { action, resource, effect: rule.effect };
  });
}

export function parseSessionEnvelope(value: unknown): NativeSessionInfo {
  const record = requireRecord(value, 'response');
  return parseSessionInfo(record.data);
}

export function parseSessionList(value: unknown): readonly NativeSessionInfo[] {
  const record = requireRecord(value, 'response');
  if (!Array.isArray(record.data)) throw new OpenCodeProtocolError('response.data', 'expected an array');
  return record.data.map(parseSessionInfo);
}

/**
 * `GET /api/session/active` lists foreground Session drains owned by this
 * OpenCode process. Only the presence of a Session is needed here; the opaque
 * value is validated as the documented `running` marker.
 */
export function parseActiveSessions(value: unknown): ReadonlySet<string> {
  const response = requireRecord(value, 'response');
  const data = requireRecord(response.data, 'response.data');
  const active = new Set<string>();
  for (const [sessionID, item] of Object.entries(data)) {
    if (sessionID.length === 0) {
      throw new OpenCodeProtocolError('response.data', 'expected non-empty Session ids');
    }
    const marker = requireRecord(item, `response.data.${sessionID}`);
    if (marker.type !== 'running') {
      throw new OpenCodeProtocolError(
        `response.data.${sessionID}.type`,
        "expected 'running'"
      );
    }
    active.add(sessionID);
  }
  return active;
}

export interface NativeBackgroundJob {
  readonly id: string;
  readonly sessionID: string;
  readonly kind: 'shell' | 'subagent' | 'image';
  readonly status: 'running' | 'completed' | 'error' | 'cancelled';
}

/**
 * `GET /api/experimental/job` lists active and unconsumed background jobs.
 * A Session is quiet only when this inventory, including descendants, is empty.
 */
export function parseBackgroundJobs(value: unknown): readonly NativeBackgroundJob[] {
  const response = requireRecord(value, 'response');
  if (!Array.isArray(response.data)) {
    throw new OpenCodeProtocolError('response.data', 'expected an array');
  }
  return response.data.map((item, index) => {
    const job = requireRecord(item, `job[${index}]`);
    if (job.kind !== 'shell' && job.kind !== 'subagent' && job.kind !== 'image') {
      throw new OpenCodeProtocolError(
        `job[${index}].kind`,
        "expected 'shell', 'subagent' or 'image'"
      );
    }
    if (
      job.status !== 'running' &&
      job.status !== 'completed' &&
      job.status !== 'error' &&
      job.status !== 'cancelled'
    ) {
      throw new OpenCodeProtocolError(
        `job[${index}].status`,
        "expected 'running', 'completed', 'error' or 'cancelled'"
      );
    }
    return {
      id: requireString(job.id, `job[${index}].id`),
      sessionID: requireString(job.sessionID, `job[${index}].sessionID`),
      kind: job.kind,
      status: job.status
    };
  });
}

export function parseMessagesEnvelope(value: unknown): readonly NativeSessionMessage[] {
  const record = requireRecord(value, 'response');
  if (!Array.isArray(record.data)) throw new OpenCodeProtocolError('response.data', 'expected an array');
  return record.data.map((item) => {
    const message = requireRecord(item, 'message');
    return {
      ...message,
      id: requireString(message.id, 'message.id'),
      type: requireString(message.type, 'message.type')
    } as NativeSessionMessage;
  });
}

export interface NativeMessagesPage {
  readonly messages: readonly NativeSessionMessage[];
  readonly cursor: {
    readonly previous?: string | null;
    readonly next?: string | null;
  };
}

export function parseMessagesPageEnvelope(value: unknown): NativeMessagesPage {
  const response = requireRecord(value, 'response');
  if (!Array.isArray(response.data)) {
    throw new OpenCodeProtocolError('response.data', 'expected an array');
  }
  const messages = response.data.map((item) => {
    const message = requireRecord(item, 'message');
    return {
      ...message,
      id: requireString(message.id, 'message.id'),
      type: requireString(message.type, 'message.type')
    } as NativeSessionMessage;
  });
  const cursorRecord = requireRecord(response.cursor, 'response.cursor');
  const cursor: { previous?: string | null; next?: string | null } = {};
  if ('previous' in cursorRecord) {
    if (cursorRecord.previous !== null && typeof cursorRecord.previous !== 'string') {
      throw new OpenCodeProtocolError('response.cursor.previous', 'expected a string or null');
    }
    cursor.previous = cursorRecord.previous as string | null;
  }
  if ('next' in cursorRecord) {
    if (cursorRecord.next !== null && typeof cursorRecord.next !== 'string') {
      throw new OpenCodeProtocolError('response.cursor.next', 'expected a string or null');
    }
    cursor.next = cursorRecord.next as string | null;
  }
  return { messages, cursor };
}

export function parseModelInfo(value: unknown): NativeModelInfo {
  const model = requireRecord(value, 'model');
  const variants = Array.isArray(model.variants)
    ? model.variants.map((variant, index) => {
        const record = requireRecord(variant, `model.variants[${index}]`);
        return {
          id: requireString(record.id, `model.variants[${index}].id`),
          ...(isRecord(record.settings) ? { settings: record.settings } : {})
        };
      })
    : (() => {
        throw new OpenCodeProtocolError('model.variants', 'expected an array');
      })();
  if (
    model.status !== 'alpha' &&
    model.status !== 'beta' &&
    model.status !== 'deprecated' &&
    model.status !== 'active'
  ) {
    throw new OpenCodeProtocolError('model.status', 'expected a known model status');
  }
  if (typeof model.enabled !== 'boolean') {
    throw new OpenCodeProtocolError('model.enabled', 'expected a boolean');
  }
  return {
    providerID: requireString(model.providerID, 'model.providerID'),
    ...(optionalString(model.canonical) === undefined ? {} : { canonical: optionalString(model.canonical) }),
    id: requireString(model.id, 'model.id'),
    name: optionalString(model.name),
    variants,
    status: model.status,
    enabled: model.enabled
  };
}

export function parseProviderList(value: unknown): readonly NativeProviderInfo[] {
  const data = Array.isArray(value)
    ? value
    : (() => {
        const record = requireRecord(value, 'response');
        if (!Array.isArray(record.data)) {
          throw new OpenCodeProtocolError('response.data', 'expected an array');
        }
        return record.data;
      })();
  return data.map((item, index) => {
    const provider = requireRecord(item, `provider[${index}]`);
    const canonical = optionalString(provider.canonical);
    const integrationID = optionalString(provider.integrationID);
    return {
      id: requireString(provider.id, `provider[${index}].id`),
      ...(canonical === undefined ? {} : { canonical }),
      ...(integrationID === undefined ? {} : { integrationID }),
      name: requireString(provider.name, `provider[${index}].name`),
      activation: requireString(provider.activation, `provider[${index}].activation`)
    };
  });
}

export function parseModelList(value: unknown): readonly NativeModelInfo[] {
  const data = Array.isArray(value)
    ? value
    : (() => {
        const record = requireRecord(value, 'response');
        if (!Array.isArray(record.data)) {
          throw new OpenCodeProtocolError('response.data', 'expected an array');
        }
        return record.data;
      })();

  return data.map(parseModelInfo);
}

export function parseDefaultModelEnvelope(value: unknown): NativeModelInfo | null {
  const record = requireRecord(value, 'response');
  if (!('data' in record)) {
    throw new OpenCodeProtocolError('response.data', 'expected a model or null');
  }
  return record.data === null ? null : parseModelInfo(record.data);
}

export function parseIntegrationEnvelope(value: unknown): NativeIntegrationInfo {
  const response = requireRecord(value, 'response');
  const data = requireRecord(response.data, 'integration');
  if (!Array.isArray(data.methods)) {
    throw new OpenCodeProtocolError('integration.methods', 'expected an array');
  }
  if (!Array.isArray(data.connections)) {
    throw new OpenCodeProtocolError('integration.connections', 'expected an array');
  }
  const methods = data.methods.map((item, index) => {
    const method = requireRecord(item, `integration.methods[${index}]`);
    const names = Array.isArray(method.names)
      ? method.names.map((name, nameIndex) =>
          requireString(name, `integration.methods[${index}].names[${nameIndex}]`)
        )
      : undefined;
    return {
      type: requireString(method.type, `integration.methods[${index}].type`),
      ...(names === undefined ? {} : { names })
    };
  });
  const connections = data.connections.map((item, index) => {
    const connection = requireRecord(item, `integration.connections[${index}]`);
    const name = optionalString(connection.name);
    const status = isRecord(connection.status) ? connection.status : undefined;
    return {
      type: requireString(connection.type, `integration.connections[${index}].type`),
      ...(name === undefined ? {} : { name }),
      ...(status === undefined ? {} : { status })
    };
  });
  return {
    id: requireString(data.id, 'integration.id'),
    name: requireString(data.name, 'integration.name'),
    methods,
    connections
  };
}

export function parseAgentList(value: unknown): readonly NativeAgentInfo[] {
  const record = requireRecord(value, 'response');
  if (!Array.isArray(record.data)) throw new OpenCodeProtocolError('response.data', 'expected an array');
  return record.data.map((item, index) => {
    const agent = requireRecord(item, `agent[${index}]`);
    const description = optionalString(agent.description);
    const system = optionalString(agent.system);
    const model = agent.model === undefined ? undefined : parseModelRef(agent.model, `agent[${index}].model`);
    return {
      id: requireString(agent.id, `agent[${index}].id`),
      name: requireString(agent.name, `agent[${index}].name`),
      mode: requireString(agent.mode, `agent[${index}].mode`),
      ...(description === undefined ? {} : { description }),
      ...(system === undefined ? {} : { system }),
      ...(model === undefined ? {} : { model }),
      ...(typeof agent.hidden === 'boolean' ? { hidden: agent.hidden } : {}),
      ...(Array.isArray(agent.permissions)
        ? { permissions: agent.permissions.filter(isRecord) }
        : {})
    } as NativeAgentInfo;
  });
}

export function parseSkillList(value: unknown): readonly NativeSkillInfo[] {
  const record = requireRecord(value, 'response');
  if (!Array.isArray(record.data)) throw new OpenCodeProtocolError('response.data', 'expected an array');
  return record.data.map((item, index) => {
    const skill = requireRecord(item, `skill[${index}]`);
    return {
      id: requireString(skill.id, `skill[${index}].id`),
      name: requireString(skill.name, `skill[${index}].name`),
      path: requireString(skill.path, `skill[${index}].path`),
      ...(optionalString(skill.description) === undefined
        ? {}
        : { description: optionalString(skill.description) })
    };
  });
}

export function parseMcpList(value: unknown): readonly NativeMcpServer[] {
  const record = requireRecord(value, 'response');
  if (!Array.isArray(record.data)) throw new OpenCodeProtocolError('response.data', 'expected an array');
  return record.data.map((item, index) => {
    const server = requireRecord(item, `mcp[${index}]`);
    return {
      name: requireString(server.name, `mcp[${index}].name`),
      status: requireRecord(server.status, `mcp[${index}].status`)
    };
  });
}

export function parseConfigEntries(value: unknown): readonly NativeConfigEntry[] {
  if (!Array.isArray(value)) throw new OpenCodeProtocolError('config', 'expected an array');
  return value.map((item, index) => {
    const entry = requireRecord(item, `config[${index}]`);
    const type = entry.type;
    if (type !== 'document' && type !== 'directory') {
      throw new OpenCodeProtocolError(`config[${index}].type`, "expected 'document' or 'directory'");
    }
    return {
      type,
      path: requireString(entry.path, `config[${index}].path`),
      ...(isRecord(entry.info) ? { info: entry.info } : {})
    };
  });
}

export function parseInterruptResponse(value: unknown): { readonly interrupted: boolean } {
  const record = requireRecord(value, 'response');
  if (typeof record.interrupted !== 'boolean') {
    throw new OpenCodeProtocolError('interrupted', 'expected a boolean');
  }
  return { interrupted: record.interrupted };
}

export interface NativePermissionRequest {
  readonly id: string;
  readonly sessionID: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly message?: string;
}

export function parsePermissionRequest(value: unknown, field = 'permission'): NativePermissionRequest {
  const record = requireRecord(value, field);
  if (!Array.isArray(record.resources)) {
    throw new OpenCodeProtocolError(`${field}.resources`, 'expected an array');
  }
  const save = Array.isArray(record.save)
    ? record.save.map((item, index) => requireString(item, `${field}.save[${index}]`))
    : undefined;
  const metadata = isRecord(record.metadata) ? record.metadata : undefined;
  const message = optionalString(record.message);
  return {
    id: requireString(record.id, `${field}.id`),
    sessionID: requireString(record.sessionID, `${field}.sessionID`),
    action: requireString(record.action, `${field}.action`),
    resources: record.resources.map((item, index) =>
      requireString(item, `${field}.resources[${index}]`)
    ),
    ...(save === undefined ? {} : { save }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(message === undefined ? {} : { message })
  };
}

export function parsePermissionEnvelope(value: unknown): NativePermissionRequest {
  const response = requireRecord(value, 'response');
  return parsePermissionRequest(response.data);
}

export function parsePermissionList(value: unknown): readonly NativePermissionRequest[] {
  const response = requireRecord(value, 'response');
  if (!Array.isArray(response.data)) {
    throw new OpenCodeProtocolError('response.data', 'expected an array');
  }
  return response.data.map((item, index) => parsePermissionRequest(item, `permission[${index}]`));
}

/** Prompt response is the persisted user inbox item for the submitted input. */
export function parseInboxUserEnvelope(value: unknown): { readonly id: string; readonly sessionID: string } {
  const response = requireRecord(value, 'response');
  const item = requireRecord(response.data, 'inbox');
  return {
    id: requireString(item.id, 'inbox.id'),
    sessionID: requireString(item.sessionID, 'inbox.sessionID')
  };
}

export function parseMessageEnvelope(value: unknown): NativeSessionMessage {
  const response = requireRecord(value, 'response');
  const message = requireRecord(response.data, 'message');
  return {
    ...message,
    id: requireString(message.id, 'message.id'),
    type: requireString(message.type, 'message.type')
  } as NativeSessionMessage;
}

export interface NativeInboxItem {
  readonly id: string;
  readonly sessionID: string;
  readonly type: string;
  readonly timeCreated?: number;
}

export interface NativeForm {
  readonly id: string;
  readonly sessionID: string;
  readonly title: string;
}

export function parseFormList(value: unknown): readonly NativeForm[] {
  const response = requireRecord(value, 'response');
  if (!Array.isArray(response.data)) {
    throw new OpenCodeProtocolError('response.data', 'expected an array');
  }
  return response.data.map((item, index) => {
    const form = requireRecord(item, `form[${index}]`);
    return {
      id: requireString(form.id, `form[${index}].id`),
      sessionID: requireString(form.sessionID, `form[${index}].sessionID`),
      title: requireString(form.title, `form[${index}].title`)
    };
  });
}

export function parseInboxList(value: unknown): readonly NativeInboxItem[] {
  const response = requireRecord(value, 'response');
  if (!Array.isArray(response.data)) {
    throw new OpenCodeProtocolError('response.data', 'expected an array');
  }
  return response.data.map((item, index) => {
    const entry = requireRecord(item, `inbox[${index}]`);
    const time = isRecord(entry.time) ? entry.time : undefined;
    return {
      id: requireString(entry.id, `inbox[${index}].id`),
      sessionID: requireString(entry.sessionID, `inbox[${index}].sessionID`),
      type: requireString(entry.type, `inbox[${index}].type`),
      ...(typeof time?.created === 'number' ? { timeCreated: time.created } : {})
    };
  });
}
