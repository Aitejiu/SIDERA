import { spawn } from 'node:child_process';
import {
  RuntimeError,
  type HistoryInjectionItem,
  type HistoryInjectionResult
} from '../../contracts/index.js';

export interface CodexInjectHistoryParams {
  readonly codexCommand: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | null>>;
  readonly threadId?: string;
  readonly items: readonly HistoryInjectionItem[];
  readonly nativeSessionFile?: string | null;
  readonly timeoutMs?: number;
  readonly redact?: (text: string) => string;
}

interface JsonRpcResponse {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
  };
}

function buildSpawnEnv(overlay: Readonly<Record<string, string | null>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overlay)) {
    if (value === null) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export async function injectCodexHistory(
  params: CodexInjectHistoryParams
): Promise<HistoryInjectionResult> {
  const redact = params.redact ?? ((text: string) => text);
  if (params.items.length === 0) {
    return {
      supported: true,
      injectedCount: 0,
      ...(params.threadId ? { threadId: params.threadId } : {}),
      nativeSessionFile: params.nativeSessionFile ?? null
    };
  }

  const timeoutMs = params.timeoutMs ?? 15_000;
  const child = spawn(params.codexCommand, ['app-server', '--listen', 'stdio://'], {
    cwd: params.cwd,
    env: buildSpawnEnv(params.env),
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let nextId = 1;
  let buffer = '';
  let stderrText = '';
  let closed = false;
  const pending = new Map<
    number,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
    }
  >();

  const failAllPending = (err: Error): void => {
    for (const waiter of pending.values()) {
      waiter.reject(err);
    }
    pending.clear();
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderrText.length < 4096) {
      stderrText += chunk;
    }
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      nlIdx = buffer.indexOf('\n');
      if (!line) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (typeof msg.id !== 'number') continue;
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);

      const errObj = asRecord(msg.error);
      if (errObj) {
        const code = typeof errObj.code === 'number' ? errObj.code : undefined;
        const message =
          typeof errObj.message === 'string' ? redact(errObj.message) : 'app-server RPC error';
        const rpcErr = new Error(message) as Error & { rpcCode?: number };
        rpcErr.rpcCode = code;
        waiter.reject(rpcErr);
      } else {
        waiter.resolve(msg.result);
      }
    }
  });

  child.on('error', (err) => {
    failAllPending(new RuntimeError('inject_history_spawn_failed', redact(err.message), { cause: err }));
  });

  child.on('exit', (code, signal) => {
    closed = true;
    const detail = stderrText.trim()
      ? `: ${redact(stderrText.trim())}`
      : '';
    failAllPending(
      new RuntimeError(
        'inject_history_exited',
        `Codex app-server exited (code=${String(code)}, signal=${String(signal)})${detail}`
      )
    );
  });

  const request = (method: string, reqParams: Record<string, unknown>): Promise<unknown> => {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new RuntimeError('inject_history_timeout', `Timed out waiting for ${method}`));
      }, timeoutMs);

      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      child.stdin.write(`${JSON.stringify({ id, method, params: reqParams })}\n`, (writeErr) => {
        if (writeErr) {
          clearTimeout(timer);
          pending.delete(id);
          reject(new RuntimeError('inject_history_write_failed', redact(writeErr.message), { cause: writeErr }));
        }
      });
    });
  };

  const notify = (method: string, notifParams: Record<string, unknown>): void => {
    if (!child.stdin.destroyed) {
      child.stdin.write(`${JSON.stringify({ method, params: notifParams })}\n`);
    }
  };

  const terminateChild = async (): Promise<void> => {
    if (closed) return;
    await new Promise<void>((resolve) => {
      let sigtermTimer: ReturnType<typeof setTimeout> | null = null;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = (): void => {
        if (sigtermTimer !== null) {
          clearTimeout(sigtermTimer);
          sigtermTimer = null;
        }
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      };

      const onExit = (): void => {
        clearTimers();
        resolve();
      };
      child.once('exit', onExit);

      // End stdin first so codex app-server flushes its rollout JSONL and releases CODEX_HOME locks gracefully.
      try {
        child.stdin.end();
      } catch {
        // ignore if already ended
      }

      sigtermTimer = setTimeout(() => {
        if (closed) return;
        try {
          child.kill('SIGTERM');
        } catch {
          // process may have exited right before signal
        }
        killTimer = setTimeout(() => {
          if (!closed) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          child.removeListener('exit', onExit);
          resolve();
        }, 500);
        killTimer.unref();
      }, 250);
      sigtermTimer.unref();
    });
  };

  try {
    await request('initialize', {
      clientInfo: { name: 'sidera-runtime', version: '0.2.0' },
      capabilities: { experimentalApi: true }
    });
    notify('initialized', {});

    const openMethod = params.threadId ? 'thread/resume' : 'thread/start';
    const openParams = params.threadId
      ? { threadId: params.threadId, cwd: params.cwd }
      : { cwd: params.cwd };
    const opened = asRecord(await request(openMethod, openParams));
    const threadObj = asRecord(opened?.thread);
    const resolvedThreadId =
      (typeof threadObj?.id === 'string' ? threadObj.id : undefined) ??
      (typeof opened?.threadId === 'string' ? opened.threadId : undefined) ??
      params.threadId;
    const threadPath =
      typeof threadObj?.path === 'string' && threadObj.path.length > 0
        ? threadObj.path
        : undefined;

    if (!resolvedThreadId) {
      throw new RuntimeError(
        'inject_history_failed',
        `Codex ${openMethod} returned no thread id`
      );
    }

    const mappedItems = params.items.map((item) => ({
      type: 'message',
      role: item.role,
      content: [
        {
          type: item.role === 'user' ? 'input_text' : 'output_text',
          text: item.text
        }
      ]
    }));

    try {
      await request('thread/inject_items', {
        threadId: resolvedThreadId,
        items: mappedItems
      });
    } catch (err) {
      const rpcCode = (err as { rpcCode?: number }).rpcCode;
      if (rpcCode === -32601) {
        return {
          supported: false,
          injectedCount: 0,
          threadId: resolvedThreadId,
          nativeSessionFile: threadPath ?? params.nativeSessionFile ?? null,
          reason: 'method_not_found'
        };
      }
      throw new RuntimeError(
        'inject_history_failed',
        redact(err instanceof Error ? err.message : String(err)),
        { cause: err }
      );
    }

    return {
      supported: true,
      injectedCount: params.items.length,
      threadId: resolvedThreadId,
      nativeSessionFile: threadPath ?? params.nativeSessionFile ?? null
    };
  } finally {
    await terminateChild();
  }
}
