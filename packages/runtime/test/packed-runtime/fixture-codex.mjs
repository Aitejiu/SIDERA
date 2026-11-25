#!/usr/bin/env node
// Package-external synthetic Codex app-server (JSON-RPC over stdio). It never
// invokes the user's Codex CLI or reads accounts; it only speaks the public
// app-server shapes required by the installed Runtime package.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('0.170.0');
  process.exit(0);
}
if (!(args.includes('app-server') && args.includes('stdio://'))) {
  console.error('fixture only supports app-server --listen stdio://');
  process.exit(2);
}

const stateFile = path.join(process.cwd(), 'codex-fixture-state.jsonl');
const threadFile = path.join(process.cwd(), 'codex-fixture-thread.json');
function threadState() {
  try {
    return JSON.parse(readFileSync(threadFile, 'utf8'));
  } catch {
    return {};
  }
}
function saveThread(value) {
  const current = threadState();
  writeFileSync(threadFile, `${JSON.stringify({ ...current, ...value })}\n`, { mode: 0o600 });
}
function persist(method = 'startup', extra = {}) {
  try {
    appendFileSync(stateFile, `${JSON.stringify({ pid: process.pid, method, ...extra })}\n`, { mode: 0o600 });
  } catch {
    // Fixture counters only.
  }
}
function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  try {
    appendFileSync(stateFile, `${JSON.stringify({ pid: process.pid, out: value.method ?? value.id ?? 'result' })}\n`, { mode: 0o600 });
  } catch {
    // debug only
  }
}
function record(method, params) {
  if (method === 'turn/start') return;
  if (method === 'thread/start' && typeof params?.cwd === 'string') {
    persist(method, { threadId: 'thread-fixture', cwd: params.cwd });
  } else {
    persist(method);
  }
}
function thread(params) {
  return {
    id: 'thread-fixture',
    cwd: params?.cwd,
    model: params?.model,
    modelProvider: params?.modelProvider,
    reasoningEffort: params?.config?.model_reasoning_effort
  };
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const id = message.id;
  if (typeof id !== 'number') return;
  const method = String(message.method ?? '');
  const params = message.params ?? {};
  record(method, params);
  if (method === 'initialize') {
    send({
      id,
      result: {
        userAgent: 'fixture-codex',
        codexHome: process.env.CODEX_HOME ?? '',
        platformFamily: 'unix',
        platformOs: 'darwin'
      }
    });
    return;
  }
  if (method === 'account/read') {
    send({ id, result: { account: null, requiresOpenaiAuth: false } });
    return;
  }
  if (method === 'modelProvider/list') {
    send({
      id,
      result: {
        data: [{
          id: 'fixture-provider',
          name: 'Fixture',
          settings: { type: 'customGateway', auth: { mode: 'none' } }
        }],
        defaultProviderId: 'fixture-provider',
        canChangeDefault: true
      }
    });
    return;
  }
  if (method === 'model/list') {
    send({
      id,
      result: {
        data: [{
          id: 'fixture-model',
          displayName: 'Fixture Model',
          hidden: false,
          defaultReasoningEffort: 'xhigh',
          supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }],
          isDefault: true
        }]
      }
    });
    return;
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    if (method === 'thread/start') {
      saveThread({
        id: 'thread-fixture',
        cwd: params.cwd,
        model: params.model,
        modelProvider: params.modelProvider,
        reasoningEffort: params.config?.model_reasoning_effort,
        items: []
      });
    }
    const stored = threadState();
    send({ id, result: { thread: {
      id: 'thread-fixture',
      cwd: stored.cwd ?? params.cwd,
      model: stored.model ?? params.model,
      modelProvider: stored.modelProvider ?? params.modelProvider,
      reasoningEffort: stored.reasoningEffort ?? params.config?.model_reasoning_effort
    } } });
    return;
  }
  if (method === 'thread/read') {
    const stored = threadState();
    send({ id, result: { thread: {
      id: 'thread-fixture',
      cwd: stored.cwd,
      model: stored.model,
      modelProvider: stored.modelProvider,
      reasoningEffort: stored.reasoningEffort
    } } });
    return;
  }
  if (method === 'thread/name/set') {
    send({ id, result: {} });
    return;
  }
  if (method === 'thread/turns/list') {
    const stored = threadState();
    const items = Array.isArray(stored.items) ? stored.items : [];
    send({ id, result: { data: items.length === 0 ? [] : [{
      id: 'turn-fixture',
      status: 'completed',
      completedAt: Math.floor(Date.now() / 1000),
      items
    }], nextCursor: null } });
    return;
  }
  if (method === 'turn/start') {
    const input = Array.isArray(params.input) ? params.input : [];
    const text = input.map((item) => item?.text ?? '').join('');
    const inputId = params.clientUserMessageId ?? 'msg_fixture_user';
    saveThread({
      items: [
        { type: 'userMessage', id: inputId, clientId: inputId, content: [{ type: 'text', text }] },
        { type: 'agentMessage', id: 'msg_fixture_agent', text: 'fixture reply' }
      ]
    });
    persist('turn/start', { turnId: 'turn-fixture' });
    send({ id, result: { turn: { id: 'turn-fixture' } } });
    const threadId = params.threadId ?? 'thread-fixture';
    const itemId = 'msg_fixture_agent';
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'turn/started',
        params: { threadId, turn: { id: 'turn-fixture' } }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: { threadId, item: { type: 'agentMessage', id: itemId } }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, itemId, delta: 'fixture ' }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, itemId, delta: 'reply' }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId,
          item: { type: 'agentMessage', id: itemId, text: 'fixture reply' }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: 'turn-fixture', status: 'completed' } }
      });
    }, 10);
    return;
  }
  if (method === 'turn/interrupt') {
    send({ id, result: { interrupted: true } });
    return;
  }
  send({ id, error: { code: -32601, message: `unsupported ${method}` } });
});
lines.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
persist();
