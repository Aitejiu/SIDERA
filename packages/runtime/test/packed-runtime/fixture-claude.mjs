#!/usr/bin/env node
// Package-external synthetic Claude stream-json CLI for verifying strict POSIX
// FIFO MCP handoff, serveMcpTools on-demand skill delivery, and streaming turns
// through the packed @workbench/runtime package.
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('2.1.322 (Claude Code)\n');
  process.exit(0);
}
if (args.includes('auth') && args.includes('status')) {
  process.stdout.write(`${JSON.stringify({ loggedIn: true, authMethod: 'oauth' })}\n`);
  process.exit(0);
}

function readFlag(flag) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === flag && i + 1 < args.length) return args[i + 1];
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
  }
  return null;
}

const mcpPath = readFlag('--mcp-config');
const mcpIsFifo = mcpPath ? lstatSync(mcpPath).isFIFO() : false;
const mcpDoc = mcpPath ? JSON.parse(readFileSync(mcpPath, 'utf8')) : { mcpServers: {} };
const sessionId = readFlag('--session-id') ?? readFlag('--resume') ?? 'claude-fixture-session';
const skillServer = mcpDoc.mcpServers?.['workbench-skills'];

function writeMarker(extra = {}) {
  writeFileSync(
    path.join(process.cwd(), 'claude-fixture-marker.json'),
    JSON.stringify({
      pid: process.pid,
      sessionId,
      mcpIsFifo,
      serverNames: Object.keys(mcpDoc.mcpServers ?? {}),
      hasSkillServer: Boolean(skillServer),
      hasRoleHttpMcp: Boolean(mcpDoc.mcpServers?.['packed-http-mcp']),
      hasRoleStdioMcp: Boolean(mcpDoc.mcpServers?.['packed-stdio-mcp']),
      hasHttpAuthHeader:
        mcpDoc.mcpServers?.['packed-http-mcp']?.headers?.Authorization ===
        'Bearer packed-fifo-secret-value-12345',
      ...extra
    }),
    { mode: 0o600 }
  );
}

writeMarker({ skillReadOk: false });
let initSent = false;

async function readOnDemandSkill() {
  if (!skillServer?.url) return false;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(skillServer.headers ?? {})
  };
  const callRes = await fetch(skillServer.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read_role_skill', arguments: { skillName: 'packed-skill' } }
    })
  });
  const body = await callRes.text();
  return callRes.status === 200 && body.includes('Read on demand.');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'control_request') {
    const subtype = msg.request?.subtype;
    if (subtype === 'initialize') {
      process.stdout.write(
        `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: {
              models: [{ value: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' }]
            }
          }
        })}\n`
      );
      return;
    }
    if (subtype === 'get_status') {
      process.stdout.write(
        `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: {
              sections: [{ title: 'Session', rows: [{ label: 'Session ID', value: sessionId }] }]
            }
          }
        })}\n`
      );
      return;
    }
    if (subtype === 'get_usage') {
      process.stdout.write(
        `${JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: { session: { model_usage: {} } }
          }
        })}\n`
      );
      return;
    }
    process.stdout.write(
      `${JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response: {} }
      })}\n`
    );
    return;
  }
  if (msg.type === 'user') {
    if (!initSent) {
      initSent = true;
      process.stdout.write(
        `${JSON.stringify({
          type: 'system',
          subtype: 'init',
          session_id: sessionId,
          model: 'claude-sonnet-4-5'
        })}\n`
      );
    }
    let skillReadOk = false;
    try {
      skillReadOk = await readOnDemandSkill();
    } catch {
      skillReadOk = false;
    }
    writeMarker({ skillReadOk });
    if (typeof msg.uuid === 'string') {
      process.stdout.write(
        `${JSON.stringify({
          type: 'command_lifecycle',
          command_uuid: msg.uuid,
          state: 'started'
        })}\n`
      );
      process.stdout.write(
        `${JSON.stringify({
          type: 'user',
          isReplay: true,
          uuid: msg.uuid,
          message: msg.message
        })}\n`
      );
    }
    process.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        uuid: 'claude-asst-1',
        message: {
          id: 'claude-msg-1',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'packed claude reply' }]
        }
      })}\n`
    );
    process.stdout.write(
      `${JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        ...(typeof msg.uuid === 'string' ? { user_message_uuid: msg.uuid } : {}),
        result: 'packed claude reply',
        usage: {
          input_tokens: 120,
          output_tokens: 40,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 10
        }
      })}\n`
    );
  }
});
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
