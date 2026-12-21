import { execFile } from 'node:child_process';

export interface SshRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SshRunnerPort {
  run?(
    sshTarget: string,
    remoteCommand: readonly string[]
  ): Promise<SshRunResult> | SshRunResult;
  exec?(
    sshTarget: string,
    remoteCommand: readonly string[]
  ): Promise<SshRunResult> | SshRunResult;
}

export function createDefaultSshRunner(timeoutMs = 10_000): SshRunnerPort {
  const execute = (
    sshTarget: string,
    remoteCommand: readonly string[]
  ): Promise<SshRunResult> => {
      return new Promise((resolve) => {
        execFile(
          'ssh',
          ['-o', 'BatchMode=yes', '--', sshTarget, ...remoteCommand],
          {
            encoding: 'utf8',
            timeout: timeoutMs,
            maxBuffer: 1024 * 1024
          },
          (error, stdout, stderr) => {
            const raw = error as NodeJS.ErrnoException & { code?: unknown };
            const code =
              error === null
                ? 0
                : typeof raw?.code === 'number'
                  ? raw.code
                  : 1;
            resolve({
              code,
              stdout: typeof stdout === 'string' ? stdout : '',
              stderr: typeof stderr === 'string' ? stderr : error?.message ?? ''
            });
          }
        );
      });
    };
  return { run: execute, exec: execute };
}

export function validateSshTarget(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.startsWith('-')) return '';
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return '';
  if (/[;&|$`(){}<>"'\\]/.test(trimmed)) return '';
  if (trimmed.length > 255) return '';
  return trimmed;
}

export interface TransferChatLookup {
  readonly exists: boolean;
  readonly unbound: boolean;
  readonly cwd: string | null;
}

export interface TransferChatLookupPort {
  lookupChat(chatId: string): Promise<TransferChatLookup>;
  getDefaultWorkspaceCwd(): string;
}

export interface TransferJobPublic {
  readonly id: string;
  readonly kind: 'p2p-transfer' | 'upload' | 'download';
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly targetMachineId: string;
  readonly targetLabel?: string;
  readonly sourceChatId?: string;
  readonly sourcePath: string;
  readonly targetScope: 'workspace_relative' | 'downloads';
  readonly targetDir: string;
  readonly fileName: string;
  readonly direction: 'send' | 'receive';
  readonly isDirectory: boolean;
  readonly relay: boolean;
  readonly bytesTotal: number;
  readonly bytesTransferred: number;
  readonly speedBps: number;
  readonly progress: number;
  readonly confirmRelayOver20Mb: boolean;
  readonly queuedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly error?: string;
}

export interface PeerTransferModule {
  readonly name: 'peer-transfer';
  register(app: import('fastify').FastifyInstance): void;
  dispose(): void;
}
