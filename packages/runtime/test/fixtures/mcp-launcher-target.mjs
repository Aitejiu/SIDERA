#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
function arg(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}
const summaryPath = arg('--summary');
const mode = arg('--mode') ?? 'normal';
const tail = arg('--tail') ?? 'tail-frame';
const summary = {
  pid: process.pid,
  mode,
  startedAt: new Date().toISOString(),
  envNames: Object.keys(process.env).sort(),
  literal: process.env.MCP_LITERAL ?? null,
  secretSha256: null,
  cwd: process.cwd(),
  lines: [],
  closedByStdin: false,
  exitReason: 'running'
};
function sha256(value) {
  return import('node:crypto').then(({ createHash }) =>
    createHash('sha256').update(value, 'utf8').digest('hex')
  );
}
const secret = process.env.MCP_SECRET;
if (typeof secret === 'string') {
  sha256(secret).then((value) => {
    summary.secretSha256 = value;
    write();
  });
}
function write() {
  if (!summaryPath) return;
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
}
write();
if (mode === 'ignore-term') setInterval(() => undefined, 1000);
const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on('line', (line) => {
  summary.lines.push(line);
  process.stdout.write(`${line}\n`);
  write();
});
reader.on('close', () => {
  summary.closedByStdin = true;
  if (mode === 'normal') {
    summary.exitReason = 'stdin_closed';
    write();
    process.stdout.write(`${tail}\n`);
    process.exit(0);
  }
});
process.on('SIGTERM', () => {
  summary.exitReason = 'SIGTERM';
  write();
  if (mode === 'normal') process.exit(0);
});
process.on('SIGINT', () => {
  summary.exitReason = 'SIGINT';
  write();
  if (mode === 'normal') process.exit(0);
});
