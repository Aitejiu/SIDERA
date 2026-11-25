#!/usr/bin/env node
// Package-external synthetic OpenCode server. It speaks only the public
// OpenCode HTTP/SSE shapes used by the real Runtime adapter. No user CLI,
// credentials, real model or personal data is involved.
import http from 'node:http';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PASSWORD = 'fixture-opencode-password';
const SECRET_ENV_NAME = 'WORKBENCH_OPENCODE_MODEL_KEY';
const args = process.argv.slice(2);
const portIndex = args.indexOf('--port');
const port = Number(portIndex >= 0 ? args[portIndex + 1] : 0);
if (!Number.isInteger(port) || port < 1) {
  console.error('fixture requires --port');
  process.exit(2);
}
if (args.includes('--version')) {
  console.log('2.2.7');
  process.exit(0);
}

const configEntry = () => {
  const root = process.env.XDG_CONFIG_HOME;
  if (!root) return undefined;
  const walk = (directory) => {
    if (!existsSync(directory)) return undefined;
    for (const name of readdirSync(directory)) {
      const full = path.join(directory, name);
      let info;
      try {
        info = statSync(full);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        const found = walk(full);
        if (found) return found;
      } else if (name === 'opencode.jsonc') {
        return { path: full, config: JSON.parse(readFileSync(full, 'utf8')) };
      }
    }
    return undefined;
  };
  return walk(root);
};

const entry = configEntry();
const config = entry?.config ?? {};
const alias = String(Object.keys(config.providers ?? {})[0] ?? '');
const modelId = String(config.model?.model ?? '');
const variant = config.model?.variant;
const directory = config.agent?.directory;
const sessions = new Map();
const messages = new Map();
const permissions = new Map();
const subscribers = new Set();
const seqs = new Map();
const stateFile = path.join(process.cwd(), 'opencode-fixture-state.json');
const spawnFile = path.join(process.cwd(), 'opencode-fixture-spawn.json');
const fixtureState = { pid: process.pid, prompts: 0, requests: [], sessions: 0, sessionIds: [] };
try {
  writeFileSync(spawnFile, `${JSON.stringify({ pid: process.pid, spawnedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
} catch {
  // The host treats an absent marker as no spawn; never affect protocol.
}

function persist() {
  try {
    writeFileSync(stateFile, `${JSON.stringify(fixtureState)}\n`, { mode: 0o600 });
  } catch {
    // The host only uses this as a fixture counter; never affect protocol.
  }
}

function sessionFor(id) {
  return sessions.get(id);
}

function sessionMessages(id) {
  if (!messages.has(id)) messages.set(id, []);
  return messages.get(id);
}

function event(sessionID, type, data = {}, durable = false) {
  let durableValue;
  if (durable) {
    const seq = (seqs.get(sessionID) ?? 0) + 1;
    seqs.set(sessionID, seq);
    durableValue = { aggregateID: `session:${sessionID}`, seq, version: 1 };
  }
  const payload = JSON.stringify({
    id: `evt_${Math.random().toString(36).slice(2, 10)}`,
    type,
    created: Date.now(),
    ...(durableValue === undefined ? {} : { durable: durableValue }),
    data: { ...data, sessionID }
  });
  for (const subscriber of [...subscribers]) {
    try {
      subscriber.write(`data: ${payload}\n\n`);
    } catch {
      subscribers.delete(subscriber);
    }
  }
}

function json(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function notFound(res) {
  json(res, { _tag: 'NotFound', message: 'not found' }, 404);
}

function models() {
  if (!alias || !modelId) return [];
  return [{
    providerID: alias,
    id: modelId,
    modelID: modelId,
    name: 'fixture-model',
    status: 'active',
    enabled: true,
    variants: variant === undefined
      ? []
      : [{ id: variant, settings: { reasoningEffort: variant } }]
  }];
}

function agents() {
  const agentId = String(Object.keys(config.agents ?? {})[0] ?? '');
  if (!agentId) return [];
  const agent = config.agents[agentId];
  const model = agent.model;
  return [{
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
  }, { id: 'title', name: 'Title', mode: 'primary', hidden: false },
  { id: 'summary', name: 'Summary', mode: 'primary', hidden: false },
  { id: 'compaction', name: 'Compaction', mode: 'primary', hidden: false }];
}

function providerList() {
  return [{
    id: alias,
    canonical: alias,
    name: alias,
    activation: 'enabled'
  }].filter((provider) => provider.id !== '');
}

function prompt(res, sessionID, body) {
  const session = sessionFor(sessionID);
  if (!session) return notFound(res);
  fixtureState.prompts += 1;
  const now = Date.now();
  const user = {
    id: body.id,
    sessionID,
    time: { created: now },
    type: 'user',
    payload: { text: body.text },
    delivery: 'queue'
  };
  sessionMessages(sessionID).push(user);
  session.time = { ...(session.time ?? {}), updated: now, busy: now };
  event(sessionID, 'session.execution.started', { turnId: 'fixture-turn' }, true);
  const assistant = {
    id: `msg_assistant_${Math.random().toString(36).slice(2, 10)}`,
    type: 'assistant',
    time: { created: now, completed: now },
    agent: session.agent,
    model: session.model ?? { providerID: alias, id: modelId },
    content: [{ type: 'text', text: 'fixture reply' }],
    finish: 'stop'
  };
  sessionMessages(sessionID).push(assistant);
  event(sessionID, 'session.text.started', {
    assistantMessageID: assistant.id,
    ordinal: 0
  });
  event(sessionID, 'session.text.delta', {
    assistantMessageID: assistant.id,
    ordinal: 0,
    delta: 'fixture '
  });
  event(sessionID, 'session.text.delta', {
    assistantMessageID: assistant.id,
    ordinal: 0,
    delta: 'reply'
  });
  event(sessionID, 'session.text.ended', {
    assistantMessageID: assistant.id,
    ordinal: 0,
    text: 'fixture reply'
  });
  session.time = { ...(session.time ?? {}), updated: now, idle: now + 1 };
  session.outcome = 'succeeded';
  event(sessionID, 'session.execution.succeeded', {}, true);
  persist();
  return json(res, { data: user });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
  const method = (request.method ?? 'GET').toUpperCase();
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  fixtureState.requests.push(`${method} ${url.pathname}`);
  persist();

  if (method === 'GET' && url.pathname === '/api/info') {
    return json(response, { version: '2.2.7', pid: process.pid });
  }
  if (method === 'GET' && url.pathname === '/api/event') {
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    });
    subscribers.add(response);
    response.write(`data: ${JSON.stringify({
      id: 'evt_connected',
      type: 'server.connected',
      created: Date.now(),
      data: {}
    })}\n\n`);
    request.on('close', () => subscribers.delete(response));
    return undefined;
  }
  if (method === 'GET' && url.pathname === '/api/provider') {
    return json(response, { location: { directory }, data: providerList() });
  }
  if (method === 'GET' && url.pathname === '/api/model') {
    return json(response, { location: { directory }, data: models() });
  }
  if (method === 'GET' && url.pathname === '/api/model/default') {
    return json(response, { location: { directory }, data: models()[0] ?? null });
  }
  if (method === 'GET' && url.pathname === '/api/agent') {
    return json(response, { location: { directory }, data: agents() });
  }
  if (method === 'GET' && url.pathname === '/api/config') {
    return json(response, entry === undefined
      ? []
      : [{ type: 'document', path: entry.path, info: config }]);
  }
  if (method === 'GET' && url.pathname.startsWith('/api/integration/')) {
    const id = decodeURIComponent(url.pathname.split('/')[3] ?? '');
    return json(response, {
      location: { directory },
      data: {
        id,
        name: id,
        methods: [{ type: 'env', names: [SECRET_ENV_NAME] }],
        connections: [{ type: 'env', name: SECRET_ENV_NAME }]
      }
    });
  }
  if (method === 'GET' && url.pathname === '/api/skill') {
    return json(response, { location: { directory }, data: [] });
  }
  if (method === 'GET' && url.pathname === '/api/mcp') {
    return json(response, { location: { directory }, data: [] });
  }
  if (method === 'POST' && url.pathname === '/api/session') {
    const body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'));
    const session = {
      id: body.id,
      projectID: 'fixture-project',
      title: body.title,
      location: body.location,
      model: body.model,
      agent: body.agent,
      metadata: body.metadata,
      time: { created: 1, updated: 1 }
    };
    sessions.set(body.id, session);
    fixtureState.sessions += 1;
    fixtureState.sessionIds.push(body.id);
    persist();
    return json(response, { data: session });
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'api' && parts[1] === 'session' && parts[2] !== undefined) {
    const id = decodeURIComponent(parts[2]);
    const session = sessionFor(id);
    if (parts[3] === undefined && method === 'GET') {
      return session ? json(response, { data: session }) : notFound(response);
    }
    if (parts[3] === 'prompt' && method === 'POST') {
      return prompt(response, id, raw.length === 0 ? {} : JSON.parse(raw.toString('utf8')));
    }
    if (parts[3] === 'message' && method === 'GET') {
      if (!session) return notFound(response);
      const rows = sessionMessages(id);
      if (parts[4] !== undefined) {
        const found = rows.find((row) => row.id === decodeURIComponent(parts[4]));
        return found ? json(response, { data: found }) : notFound(response);
      }
      return json(response, {
        data: rows,
        cursor: { previous: null, next: null }
      });
    }
    if (parts[3] === 'inbox' && method === 'GET') {
      return session ? json(response, { data: [] }) : notFound(response);
    }
    if (parts[3] === 'permission' && method === 'GET') {
      if (!session) return notFound(response);
      permissions.set(id, permissions.get(id) ?? []);
      return json(response, { data: permissions.get(id) });
    }
    if (parts[3] === 'interrupt' && method === 'POST') {
      if (!session) return notFound(response);
      event(id, 'session.execution.interrupted', { reason: 'user' }, true);
      return json(response, { interrupted: true });
    }
    if (parts[3] === 'model' && method === 'POST') {
      if (!session) return notFound(response);
      session.model = (raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'))).model;
      response.writeHead(204);
      response.end();
      return undefined;
    }
    if (parts[3] === 'agent' && method === 'POST') {
      if (!session) return notFound(response);
      session.agent = (raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'))).agent;
      response.writeHead(204);
      response.end();
      return undefined;
    }
    if (parts.length === 3 && method === 'PATCH') {
      if (!session) return notFound(response);
      const body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'));
      if (body.metadata !== undefined) session.metadata = body.metadata;
      if (body.title !== undefined) session.title = body.title;
      response.writeHead(204);
      response.end();
      return undefined;
    }
  }
  return notFound(response);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`server password ${PASSWORD}`);
  console.log(`server listening on http://127.0.0.1:${port}`);
});
const close = () => {
  for (const subscriber of subscribers) {
    try {
      subscriber.end();
    } catch {
      // ignore
    }
  }
  server.close(() => process.exit(0));
};
process.on('SIGTERM', close);
process.on('SIGINT', close);
