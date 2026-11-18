#!/usr/bin/env node
import { createHash } from 'node:crypto';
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
function digestArgs(values) {
  const hash = createHash('sha256');
  let bytes = 0;
  for (const value of values) {
    const length = Buffer.byteLength(value, 'utf8');
    bytes += length;
    hash.update(String(length)).update('\0').update(value, 'utf8');
  }
  return { bytes, sha256: hash.digest('hex') };
}
function digestEnv(keys) {
  const hash = createHash('sha256');
  let bytes = 0;
  for (const key of keys) {
    const value = process.env[key] ?? '';
    const length = Buffer.byteLength(value, 'utf8');
    bytes += length;
    hash.update(key).update('\0').update(String(length)).update('\0').update(value, 'utf8');
  }
  return { bytes, sha256: hash.digest('hex') };
}
const wideIndex = args.indexOf('--wide-args');
const wideArgs = wideIndex >= 0 ? args.slice(wideIndex + 1) : [];
const wideEnvKeys = Object.keys(process.env).filter((key) => /^WIDE_ENV_\d+$/.test(key)).sort();
const argEvidence = digestArgs(wideArgs);
const envEvidence = digestEnv(wideEnvKeys);
const summary = {
  pid: process.pid,
  mode,
  startedAt: new Date().toISOString(),
  envNames: Object.keys(process.env).sort(),
  literal: process.env.MCP_LITERAL ?? null,
  secretSha256: null,
  cwd: process.cwd(),
  argvEvidence: {
    count: wideArgs.length,
    lengths: wideArgs.map((value) => Buffer.byteLength(value, 'utf8')),
    totalBytes: argEvidence.bytes,
    sha256: argEvidence.sha256
  },
  envEvidence: {
    count: wideEnvKeys.length,
    lengths: wideEnvKeys.map((key) => Buffer.byteLength(process.env[key] ?? '', 'utf8')),
    totalBytes: envEvidence.bytes,
    sha256: envEvidence.sha256
  },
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
