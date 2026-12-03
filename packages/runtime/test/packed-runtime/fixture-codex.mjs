#!/usr/bin/env node
// Package-external synthetic Codex app-server (JSON-RPC over stdio). It never
// invokes the user's Codex CLI or reads accounts; it only speaks the public
// app-server shapes required by @botiverse/oar inside the installed Runtime package.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-V')) {
  process.stdout.write('codex-cli 0.170.0\n');
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write('Usage: codex app-server [OPTIONS]\n  --listen <URI>\n');
  process.exit(0);
}
if (!args.includes('app-server')) {
  console.error('fixture only supports app-server');
  process.exit(2);
}

const stateDir = process.env.FIXTURE_CODEX_STATE_DIR || process.cwd();
const stateFile = path.join(stateDir, 'codex-fixture-state.jsonl');
const threadFile = path.join(stateDir, 'codex-fixture-thread.json');

function persist(method = 'startup', extra = {}) {
  try {
    appendFileSync(
      stateFile,
      `${JSON.stringify({ pid: process.pid, method, ...extra })}\n`,
      { mode: 0o600 }
    );
  } catch {
    // Fixture counters only.
  }
}
persist();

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
function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

let turnCounter = 0;
let activeInterruptible = null;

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
  if (typeof id !== 'number' && typeof id !== 'string') return;
  const method = String(message.method ?? '');
  const params = message.params ?? {};
  if (method !== 'turn/start') {
    persist(method, method === 'thread/start' ? { cwd: params.cwd } : {});
  }

  if (method === 'initialize') {
    send({
      id,
      result: {
        userAgent: 'fixture-codex/0.170.0',
        codexHome: process.env.CODEX_HOME ?? '',
        platformFamily: 'unix',
        platformOs: process.platform === 'darwin' ? 'macos' : 'linux'
      }
    });
    return;
  }
  if (method === 'account/read') {
    send({ id, result: { account: null, requiresOpenaiAuth: false } });
    return;
  }
  if (method === 'account/rateLimits/read') {
    send({
      id,
      result: {
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex',
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1893456000 },
          secondary: null,
          planType: 'pro',
          rateLimitReachedType: null
        }
      }
    });
    return;
  }
  if (method === 'config/read') {
    send({ id, result: { config: {} } });
    return;
  }
  if (method === 'modelProvider/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'openai',
            name: 'OpenAI',
            settings: { type: 'customGateway', auth: { mode: 'none' } }
          }
        ],
        defaultProviderId: 'openai',
        canChangeDefault: true
      }
    });
    return;
  }
  if (method === 'model/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'gpt-5',
            model: 'gpt-5',
            displayName: 'GPT-5 Fixture',
            hidden: false,
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
              { reasoningEffort: 'xhigh' }
            ],
            isDefault: true
          }
        ]
      }
    });
    return;
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    const reqEffort = params.config?.model_reasoning_effort ?? params.reasoningEffort ?? params.effort;
    if (method === 'thread/start') {
      saveThread({
        id: 'thread-fixture',
        cwd: params.cwd,
        model: params.model ?? 'gpt-5',
        modelProvider: params.modelProvider ?? 'openai',
        reasoningEffort: reqEffort ?? 'high'
      });
    }
    const stored = threadState();
    const resolvedEffort = reqEffort ?? stored.reasoningEffort ?? 'high';
    send({
      id,
      result: {
        thread: {
          id: params.threadId ?? stored.id ?? 'thread-fixture',
          cwd: stored.cwd ?? params.cwd,
          model: stored.model ?? params.model ?? 'gpt-5',
          modelProvider: stored.modelProvider ?? params.modelProvider ?? 'openai'
        },
        model: stored.model ?? params.model ?? 'gpt-5',
        reasoningEffort: resolvedEffort
      }
    });
    return;
  }
  if (method === 'turn/start') {
    turnCounter += 1;
    const turnId = `turn-fixture-${turnCounter}`;
    const threadId = params.threadId ?? 'thread-fixture';
    const input = Array.isArray(params.input) ? params.input : [];
    const text = input.map((item) => item?.text ?? '').join('');
    persist('turn/start', { turnId, text });
    send({ id, result: { turn: { id: turnId } } });

    if (text.includes('hang-for-interrupt')) {
      activeInterruptible = { threadId, turnId };
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'turn/started',
          params: { threadId, turn: { id: turnId } }
        });
      }, 10);
      return;
    }

    const itemId = `msg-fixture-${turnCounter}`;
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'turn/started',
        params: { threadId, turn: { id: turnId } }
      });
      // Emit TWO progressive cumulative tokenUsage updates so summarizeUsage
      // proves single-execution MAX(sequence) deduplication on real RPC frames.
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            total: {
              inputTokens: 100,
              outputTokens: 20,
              cachedInputTokens: 20,
              reasoningOutputTokens: 5
            }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/started',
        params: { threadId, item: { type: 'agentMessage', id: itemId } }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, itemId, delta: 'packed ' }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId, itemId, delta: 'codex reply' }
      });
      send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId,
          item: { type: 'agentMessage', id: itemId, text: 'packed codex reply' }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId,
          turnId,
          tokenUsage: {
            total: {
              inputTokens: 250,
              outputTokens: 80,
              cachedInputTokens: 50,
              cacheWriteInputTokens: 10,
              reasoningOutputTokens: 30
            }
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId, turn: { id: turnId, status: 'completed' } }
      });
    }, 10);
    return;
  }
  if (method === 'turn/interrupt') {
    send({ id, result: {} });
    if (activeInterruptible !== null) {
      const target = activeInterruptible;
      activeInterruptible = null;
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: {
            threadId: target.threadId,
            turn: { id: target.turnId, status: 'interrupted' }
          }
        });
      }, 10);
    }
    return;
  }
  send({ id, result: {} });
});
lines.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
