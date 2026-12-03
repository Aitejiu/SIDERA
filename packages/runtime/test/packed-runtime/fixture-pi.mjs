#!/usr/bin/env node
// Synthetic Pi RPC CLI fixture for offline package-external verification.
// Implements --version, --help, and --mode rpc (get_state + get_available_models)
// returning vision, text-only, and unknown-modality models with zero network calls.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('1.5.2\n');
  process.exit(0);
}
if (args.includes('--help')) {
  process.stdout.write('pi coding agent --mode rpc\n');
  process.exit(0);
}
if (!args.includes('--mode')) {
  process.exit(0);
}

if (process.env.OAR_PI_RPC_DIRECTORY) {
  writeFileSync(
    path.join(process.env.OAR_PI_RPC_DIRECTORY, 'ready'),
    JSON.stringify({ version: '1.5.2', modelRegistered: false }),
    { mode: 0o600 }
  );
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'get_state') {
    process.stdout.write(
      `${JSON.stringify({
        type: 'response',
        id: msg.id,
        command: 'get_state',
        success: true,
        data: { sessionId: 'packed-pi-session', thinkingLevel: 'off' }
      })}\n`
    );
    return;
  }
  if (msg.type === 'get_available_models') {
    process.stdout.write(
      `${JSON.stringify({
        type: 'response',
        id: msg.id,
        command: 'get_available_models',
        success: true,
        data: {
          models: [
            {
              provider: 'packed-pi',
              id: 'pi-vision',
              name: 'Packed Pi Vision',
              reasoning: false,
              input: ['text', 'image']
            },
            {
              provider: 'packed-pi',
              id: 'pi-text',
              name: 'Packed Pi Text',
              reasoning: false,
              input: ['text']
            },
            {
              provider: 'packed-pi',
              id: 'pi-unknown',
              name: 'Packed Pi Unknown',
              reasoning: false
            }
          ]
        }
      })}\n`
    );
  }
});
