import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  RuntimeAccountUsage,
  RuntimeAuthStatus,
  RuntimeDescriptor,
  RuntimeEngine,
  RuntimeModelEntry,
  RuntimeProbeResult,
  RuntimeStaticCapabilities,
  RuntimeUpdateInfo
} from '@sidera/runtime';

const tempDirs: string[] = [];

export function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 6000,
  intervalMs = 20
): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export function writeFile(filePath: string, content: string | Buffer, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, mode !== undefined ? { mode } : undefined);
  if (mode !== undefined) fs.chmodSync(filePath, mode);
}

export interface StubRuntimeEngine extends RuntimeEngine {
  readonly probeCalls: string[];
  readonly checkUpdateCalls: string[];
  getOpenSessionCalls(): number;
}

export interface StubRuntimeEngineConfig {
  readonly descriptors?: readonly RuntimeDescriptor[];
  readonly probes?: Readonly<Record<string, Partial<RuntimeProbeResult>>>;
  readonly capabilities?: Readonly<Record<string, RuntimeStaticCapabilities>>;
  readonly authStatuses?: Readonly<Record<string, Partial<RuntimeAuthStatus>>>;
  readonly models?: Readonly<Record<string, readonly RuntimeModelEntry[]>>;
  readonly usages?: Readonly<Record<string, RuntimeAccountUsage | null>>;
  readonly updates?: Readonly<Record<string, RuntimeUpdateInfo | null>>;
}

function defaultCapabilities(runtimeId: string): RuntimeStaticCapabilities {
  return {
    steer: true,
    images: true,
    manualCompaction: true,
    stopTask: false,
    fileChanges: true,
    nativeSessionFile: true,
    historyInjection: runtimeId === 'codex',
    mcpTransports: ['stdio', 'http'],
    supportsMcpCredentials: true,
    supportsSystemPromptReplace: runtimeId !== 'antigravity',
    supportsAppendSystemPrompt: runtimeId !== 'antigravity',
    supportsNativeReadOnly: runtimeId === 'claude' || runtimeId === 'codex',
    supportsSandboxReadOnlyFallback: true
  };
}

const DEFAULT_DESCRIPTORS: readonly RuntimeDescriptor[] = [
  {
    id: 'claude',
    brand: { name: 'Claude Code', icon: 'claude' },
    binaryNames: ['claude'],
    binaryOverrideEnv: 'OAR_CLAUDE_BIN',
    supportsCrossCwdResume: true,
    supportsHistoryInjection: false
  },
  {
    id: 'codex',
    brand: { name: 'Codex', icon: 'codex' },
    binaryNames: ['codex'],
    binaryOverrideEnv: 'OAR_CODEX_BIN',
    supportsCrossCwdResume: true,
    supportsHistoryInjection: true
  },
  {
    id: 'antigravity',
    brand: { name: 'Antigravity', icon: 'antigravity' },
    binaryNames: ['agy'],
    binaryOverrideEnv: 'OAR_ANTIGRAVITY_BIN',
    supportsCrossCwdResume: false,
    supportsHistoryInjection: false
  }
];

export function createStubRuntimeEngine(
  config: StubRuntimeEngineConfig = {}
): StubRuntimeEngine {
  const descriptors = [...(config.descriptors ?? DEFAULT_DESCRIPTORS)];
  const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
  const probeCalls: string[] = [];
  const checkUpdateCalls: string[] = [];
  let openSessionCalls = 0;

  const capabilitiesFor = (runtimeId: string): RuntimeStaticCapabilities =>
    config.capabilities?.[runtimeId] ?? defaultCapabilities(runtimeId);

  const probe = async (runtimeId: string): Promise<RuntimeProbeResult> => {
    probeCalls.push(runtimeId);
    const custom = config.probes?.[runtimeId];
    const defaultInstalled = runtimeId !== 'antigravity';
    return {
      runtimeId,
      installed: custom?.installed ?? defaultInstalled,
      ...(custom?.binaryPath !== undefined
        ? { binaryPath: custom.binaryPath }
        : defaultInstalled
          ? { binaryPath: `/usr/local/bin/${runtimeId}` }
          : {}),
      ...(custom?.version !== undefined
        ? { version: custom.version }
        : defaultInstalled
          ? { version: '1.0.0' }
          : {}),
      meetsMinVersion: custom?.meetsMinVersion ?? true,
      upgradeAdvice: custom?.upgradeAdvice ?? null,
      capabilities: custom?.capabilities ?? capabilitiesFor(runtimeId)
    };
  };

  return {
    probeCalls,
    checkUpdateCalls,
    getOpenSessionCalls(): number {
      return openSessionCalls;
    },

    listDescriptors(): readonly RuntimeDescriptor[] {
      return [...descriptors];
    },

    getDescriptor(runtimeId: string): RuntimeDescriptor | undefined {
      return byId.get(runtimeId);
    },

    probe,

    async probeAll(): Promise<readonly RuntimeProbeResult[]> {
      const results: RuntimeProbeResult[] = [];
      for (const descriptor of descriptors) {
        results.push(await probe(descriptor.id));
      }
      return results;
    },

    async authStatus(runtimeId: string): Promise<RuntimeAuthStatus> {
      const custom = config.authStatuses?.[runtimeId];
      return {
        runtimeId,
        authenticated: custom?.authenticated ?? true,
        method: custom?.method ?? 'stub-auth',
        ...(custom?.accountLabel !== undefined ? { accountLabel: custom.accountLabel } : {}),
        ...(custom?.detail !== undefined ? { detail: custom.detail } : {})
      };
    },

    async listModels(runtimeId: string): Promise<readonly RuntimeModelEntry[]> {
      return config.models?.[runtimeId] ?? [];
    },

    async accountUsage(runtimeId: string): Promise<RuntimeAccountUsage | null> {
      if (config.usages && Object.hasOwn(config.usages, runtimeId)) {
        return config.usages[runtimeId] ?? null;
      }
      return null;
    },

    async checkUpdate(runtimeId: string): Promise<RuntimeUpdateInfo | null> {
      checkUpdateCalls.push(runtimeId);
      if (config.updates && Object.hasOwn(config.updates, runtimeId)) {
        return config.updates[runtimeId] ?? null;
      }
      return null;
    },

    async openSession(): Promise<never> {
      openSessionCalls += 1;
      throw new Error('openSession must not be called during runtime maintenance');
    },

    registerHarness(): void {
      // Stub.
    },

    registerModule(): void {
      // Stub.
    }
  };
}

export function createTempGitRepo(prefix: string): { readonly repoDir: string; readonly initialBranch: string } {
  const repoDir = makeTempDir(prefix);
  const git = (args: string[]): string =>
    execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  git(['init', '-q']);
  git(['config', 'user.email', 'sidera-test@example.com']);
  git(['config', 'user.name', 'Sidera Test']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Cleanroom demo\n', 'utf8');
  git(['add', 'README.md']);
  git(['commit', '-q', '-m', 'Initial commit']);
  const initialBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  return { repoDir, initialBranch };
}

export interface SseTestClient {
  readonly events: Array<Record<string, any>>;
  waitFor(
    predicate: (event: Record<string, any>) => boolean,
    options?: { readonly timeoutMs?: number; readonly fromIndex?: number }
  ): Promise<{ readonly event: Record<string, any>; readonly index: number }>;
  close(): void;
}

export async function openSseClient(
  url: string,
  options: { readonly headers?: Readonly<Record<string, string>> } = {}
): Promise<SseTestClient> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream', ...(options.headers ?? {}) },
    signal: controller.signal
  });
  if (!response.ok || response.body === null) {
    controller.abort();
    throw new Error(`SSE connection failed with status ${response.status}`);
  }
  const events: Array<Record<string, any>> = [];
  interface Waiter {
    readonly predicate: (event: Record<string, any>) => boolean;
    readonly fromIndex: number;
    readonly resolve: (value: { event: Record<string, any>; index: number }) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }
  const waiters: Waiter[] = [];
  let closed = false;

  const notify = (): void => {
    for (const waiter of [...waiters]) {
      for (let index = waiter.fromIndex; index < events.length; index += 1) {
        const event = events[index]!;
        if (waiter.predicate(event)) {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          clearTimeout(waiter.timer);
          waiter.resolve({ event, index });
          break;
        }
      }
    }
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separatorIndex = buffer.indexOf('\n\n');
        while (separatorIndex !== -1) {
          const frame = buffer.slice(0, separatorIndex);
          buffer = buffer.slice(separatorIndex + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              const parsed = JSON.parse(line.slice('data: '.length)) as Record<string, any>;
              events.push(parsed);
              notify();
            } catch {
              // Ignore malformed frame in test helper.
            }
          }
          separatorIndex = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Aborted connections are expected on close.
    }
  })();

  return {
    events,
    waitFor(predicate, waitOptions = {}) {
      const fromIndex = waitOptions.fromIndex ?? 0;
      const timeoutMs = waitOptions.timeoutMs ?? 6000;
      for (let index = fromIndex; index < events.length; index += 1) {
        if (predicate(events[index]!)) {
          return Promise.resolve({ event: events[index]!, index });
        }
      }
      if (closed) return Promise.reject(new Error('SSE client already closed'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          reject(new Error('Timed out waiting for SSE event'));
        }, timeoutMs);
        const waiter: Waiter = { predicate, fromIndex, resolve, reject, timer };
        waiters.push(waiter);
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      controller.abort();
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('SSE client closed'));
      }
      void reader.cancel().catch(() => {});
    }
  };
}
