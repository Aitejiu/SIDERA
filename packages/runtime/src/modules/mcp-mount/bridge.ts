import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MountContext, RuntimeMcpServerConfig } from '../../contracts/index.js';

export interface BridgedMcpServer {
  readonly socketPath: string;
  readonly dispose: () => Promise<void>;
}

function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already gone.
      }
    }, 1000);
    child.once('exit', finish);
    child.once('error', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

function buildHostChildEnv(
  ctx: MountContext,
  extra: Readonly<Record<string, string>> | undefined
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(ctx.hostEnv)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value;
    }
  }
  return env;
}

function closeNetServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

export async function createBridgedMcpServer(
  ctx: MountContext,
  config: RuntimeMcpServerConfig
): Promise<BridgedMcpServer> {
  const socketPath = path.join('/tmp', `sdr-mcp-${randomBytes(6).toString('hex')}.sock`);
  const activeSockets = new Set<net.Socket>();
  const children = new Set<ChildProcess>();
  const transports = new Set<StreamableHTTPClientTransport>();
  const connectionCleanups = new Set<() => void>();
  let disposed = false;

  const server = net.createServer((socket) => {
    if (disposed) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);
    socket.on('error', () => {
      socket.destroy();
    });

    if (config.transport === 'stdio') {
      const child = spawn(config.command, [...(config.args ?? [])], {
        cwd: ctx.options.cwd,
        env: buildHostChildEnv(ctx, config.env),
        stdio: ['pipe', 'pipe', 'pipe']
      });
      children.add(child);

      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        connectionCleanups.delete(cleanup);
        activeSockets.delete(socket);
        if (!socket.destroyed) {
          socket.destroy();
        }
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGTERM');
          } catch {
            // Child already exited.
          }
        }
      };
      connectionCleanups.add(cleanup);

      socket.on('close', cleanup);
      socket.on('error', cleanup);
      child.on('error', () => {
        cleanup();
      });
      child.on('exit', () => {
        children.delete(child);
        if (!socket.destroyed) {
          socket.end();
        }
      });
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => {});
      child.stderr.on('error', () => {});
      child.stderr.on('data', () => {});

      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
      return;
    }

    let transport: StreamableHTTPClientTransport;
    try {
      transport = new StreamableHTTPClientTransport(new URL(config.url), {
        ...(config.headers && Object.keys(config.headers).length > 0
          ? { requestInit: { headers: { ...config.headers } } }
          : {})
      });
    } catch {
      socket.destroy();
      return;
    }
    transports.add(transport);
    socket.setEncoding('utf8');

    let closed = false;
    let buffer = '';
    let sendChain = Promise.resolve();

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      connectionCleanups.delete(cleanup);
      activeSockets.delete(socket);
      transports.delete(transport);
      void transport.close().catch(() => {});
      if (!socket.destroyed) {
        socket.destroy();
      }
    };
    connectionCleanups.add(cleanup);

    transport.onmessage = (message) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(message)}\n`);
      }
    };
    transport.onerror = () => {
      cleanup();
    };
    transport.onclose = () => {
      transports.delete(transport);
    };

    const enqueueLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      sendChain = sendChain
        .then(async () => {
          if (closed || socket.destroyed) return;
          await transport.send(parsed as Parameters<StreamableHTTPClientTransport['send']>[0]);
        })
        .catch(() => {
          // transport.onerror already tears the connection down with no secret leakage.
        });
    };

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        enqueueLine(line);
        newlineIndex = buffer.indexOf('\n');
      }
    });
    socket.on('end', () => {
      if (buffer.trim().length > 0) {
        enqueueLine(buffer);
        buffer = '';
      }
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    void transport.start().catch(() => {
      cleanup();
    });
  });

  server.on('error', () => {});

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(socketPath);
    });
    fs.chmodSync(socketPath, 0o600);
  } catch (err) {
    await closeNetServer(server);
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // Socket may never have been created.
    }
    throw err;
  }

  let disposePromise: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (disposePromise !== null) {
      return disposePromise;
    }
    disposed = true;
    disposePromise = (async () => {
      const closePromise = closeNetServer(server);
      for (const cleanup of [...connectionCleanups]) {
        cleanup();
      }
      connectionCleanups.clear();
      for (const socket of [...activeSockets]) {
        if (!socket.destroyed) socket.destroy();
      }
      activeSockets.clear();
      for (const transport of [...transports]) {
        try {
          await transport.close();
        } catch {
          // Transport already closed.
        }
      }
      transports.clear();
      const pendingChildren = [...children];
      children.clear();
      await Promise.all(pendingChildren.map((child) => terminateChild(child)));
      await closePromise;
      try {
        fs.unlinkSync(socketPath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw unlinkErr;
        }
      }
    })();
    return disposePromise;
  };

  return { socketPath, dispose };
}
