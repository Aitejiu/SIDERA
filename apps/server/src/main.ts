import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSideraServer } from './index.js';

export interface CliArgs {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly cwd: string;
  readonly webDistDir: string;
  readonly expose: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  let expose = false;
  let serveSeen = false;
  let hostArg: string | undefined;
  let portArg: string | undefined;
  let dataDirArg: string | undefined;
  let cwdArg: string | undefined;
  let webDistArg: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const takeValue = (): string => {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${arg}`);
      }
      index += 1;
      return value;
    };
    if (arg === 'serve' && !serveSeen) {
      serveSeen = true;
    } else if (arg === '--expose' || arg === '--remote') {
      expose = true;
    } else if (arg === '--host') {
      hostArg = takeValue();
    } else if (arg.startsWith('--host=')) {
      hostArg = arg.slice('--host='.length);
    } else if (arg === '--port') {
      portArg = takeValue();
    } else if (arg.startsWith('--port=')) {
      portArg = arg.slice('--port='.length);
    } else if (arg === '--data-dir') {
      dataDirArg = takeValue();
    } else if (arg.startsWith('--data-dir=')) {
      dataDirArg = arg.slice('--data-dir='.length);
    } else if (arg === '--cwd') {
      cwdArg = takeValue();
    } else if (arg.startsWith('--cwd=')) {
      cwdArg = arg.slice('--cwd='.length);
    } else if (arg === '--web-dist') {
      webDistArg = takeValue();
    } else if (arg.startsWith('--web-dist=')) {
      webDistArg = arg.slice('--web-dist='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: sidera-server [serve] [--host <host>] [--port <port>] [--data-dir <dir>] [--cwd <dir>] [--web-dist <dir>] [--expose|--remote] (env: SIDERA_DATA_DIR)'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const rawPort = portArg ?? process.env.SIDERA_PORT ?? '4520';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${rawPort}`);
  }
  const host = hostArg ?? (expose ? '0.0.0.0' : '127.0.0.1');
  const envDataDir =
    typeof process.env.SIDERA_DATA_DIR === 'string' &&
    process.env.SIDERA_DATA_DIR.trim().length > 0
      ? process.env.SIDERA_DATA_DIR.trim()
      : undefined;
  const dataDir = path.resolve(dataDirArg ?? envDataDir ?? path.join(os.homedir(), '.sidera-v2'));
  const cwd = path.resolve(cwdArg ?? process.cwd());
  const defaultWebDist = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'web',
    'dist'
  );
  const webDistDir = path.resolve(webDistArg ?? defaultWebDist);

  return { host, port, dataDir, cwd, webDistDir, expose };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const server = await createSideraServer({
    dataDir: args.dataDir,
    defaultWorkspaceCwd: args.cwd,
    webDistDir: args.webDistDir,
    ...(args.expose ? { remoteEnabled: true } : {})
  });
  const address = await server.listen({ host: args.host, port: args.port });
  console.log(`[sidera] server listening on ${address.url}`);
  console.log(`[sidera] dataDir=${args.dataDir} cwd=${args.cwd} webDist=${args.webDistDir}`);

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log(`[sidera] received ${signal}, shutting down...`);
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  void main().catch((err) => {
    console.error(`[sidera] failed to start: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
