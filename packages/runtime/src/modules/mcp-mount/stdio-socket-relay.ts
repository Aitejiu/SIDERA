import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STDIO_SOCKET_RELAY_SOURCE = `#!/usr/bin/env node
import net from 'node:net';

const socketPath = process.argv[2];
if (!socketPath) {
  process.stderr.write('missing relay socket path\\n');
  process.exit(2);
}

process.stdout.on('error', () => {});
process.stdin.on('error', () => {});

const socket = net.createConnection(socketPath);
process.stdin.pipe(socket);
socket.pipe(process.stdout);

socket.on('error', (err) => {
  process.stderr.write('relay socket error: ' + err.message + '\\n');
  process.exit(1);
});
socket.on('close', () => {
  process.exit(0);
});
`;

/**
 * Writes the tiny credential-free stdio-to-Unix-socket relay script into the
 * isolated profile (mode 0700). Keeping the script inside profileDir avoids
 * any .ts/.js source-vs-dist path discrepancy in Vitest and packed tarballs.
 */
export function ensureStdioSocketRelayScript(profileDir: string): string {
  const binDir = path.join(profileDir, '.sidera-bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(binDir, 0o700);

  const scriptPath = path.join(binDir, 'mcp-stdio-relay.mjs');
  const tmpPath = `${scriptPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, STDIO_SOCKET_RELAY_SOURCE, { encoding: 'utf8', mode: 0o700 });
    fs.chmodSync(tmpPath, 0o700);
    fs.renameSync(tmpPath, scriptPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure when the write never created the file.
    }
    throw err;
  }
  return scriptPath;
}
