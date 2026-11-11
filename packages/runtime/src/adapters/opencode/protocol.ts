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
  readonly id: string;
  readonly name?: string;
  readonly variants: readonly NativeModelVariant[];
  readonly status: 'alpha' | 'beta' | 'deprecated' | 'active';
  readonly enabled: boolean;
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
  readonly [key: string]: unknown;
}

export interface NativeAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly mode: string;
  readonly description?: string;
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
    ...(outcome === undefined ? {} : { outcome })
  };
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

  return data.map((item) => {
    const model = requireRecord(item, 'model');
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
      id: requireString(model.id, 'model.id'),
      name: optionalString(model.name),
      variants,
      status: model.status,
      enabled: model.enabled
    } as NativeModelInfo;
  });
}

export function parseAgentList(value: unknown): readonly NativeAgentInfo[] {
  const record = requireRecord(value, 'response');
  if (!Array.isArray(record.data)) throw new OpenCodeProtocolError('response.data', 'expected an array');
  return record.data.map((item, index) => {
    const agent = requireRecord(item, `agent[${index}]`);
    return {
      id: requireString(agent.id, `agent[${index}].id`),
      name: requireString(agent.name, `agent[${index}].name`),
      mode: requireString(agent.mode, `agent[${index}].mode`),
      ...(optionalString(agent.description) === undefined
        ? {}
        : { description: optionalString(agent.description) }),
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
