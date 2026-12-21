import { spawn, type ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';

/**
 * Host environment patterns stripped from interactive human terminals.
 * Suffix `*` denotes a variable-name prefix. All values are intentionally
 * literal so the security fence stays auditable.
 */
export const TERMINAL_ENV_BLOCKLIST: readonly string[] = Object.freeze([
  'TMUX*',
  'STY',
  'WINDOW',
  'ZELLIJ*',
  'HERDR*',
  'HC_*',
  'ELECTRON_RUN_AS_NODE',
  'PORT',
  'NODE_OPTIONS',
  'SIDERA_CLI_*',
  'SIDERA_AGENT_*',
  'SIDERA_DATA_DIR',
  'SIDERA_API_URL'
]);

export interface PtySpawnOptions {
  readonly shell: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cols: number;
  readonly rows: number;
}

export interface PtyExitEvent {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface PtyProcessHandle {
  readonly pid: number | undefined;
  onData(listener: (chunk: Buffer | string) => void): void;
  onDiagnostic(listener: (chunk: Buffer | string) => void): void;
  onExit(listener: (event: PtyExitEvent) => void): void;
  writeInput(data: string): void;
  writeControl(line: string): void;
  terminateGroup(signal: NodeJS.Signals): void;
}

export interface PtySpawner {
  spawn(options: PtySpawnOptions): PtyProcessHandle;
}

const POSIX_PTY_SCRIPT = String.raw`
import os, pty, sys, select, signal, fcntl, termios, struct, json, errno

shell = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else (os.environ.get('SHELL') or '/bin/zsh')
try:
    shell_args = json.loads(sys.argv[2]) if len(sys.argv) > 2 else ['-l']
    if not isinstance(shell_args, list):
        shell_args = ['-l']
except Exception:
    shell_args = ['-l']
cols = int(sys.argv[3]) if len(sys.argv) > 3 else 120
rows = int(sys.argv[4]) if len(sys.argv) > 4 else 30

master, slave = pty.openpty()
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

child_pid = None

def forward_term_signal(signum, frame):
    target = child_pid
    if target is not None:
        try:
            os.killpg(target, signum)
        except Exception:
            try:
                os.kill(target, signum)
            except Exception:
                pass
    try:
        os.close(master)
    except Exception:
        pass
    os._exit(128 + signum)

signal.signal(signal.SIGHUP, forward_term_signal)
signal.signal(signal.SIGTERM, forward_term_signal)

pid = os.fork()
if pid == 0:
    try:
        signal.signal(signal.SIGHUP, signal.SIG_DFL)
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
    except Exception:
        pass
    try:
        os.close(master)
    except Exception:
        pass
    try:
        os.setsid()
    except OSError:
        pass
    try:
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    try:
        os.tcsetpgrp(slave, os.getpgrp())
    except Exception:
        pass
    try:
        os.dup2(slave, 0)
        os.dup2(slave, 1)
        os.dup2(slave, 2)
        if slave > 2:
            os.close(slave)
        os.execvpe(shell, [shell] + [str(a) for a in shell_args], os.environ)
    except Exception:
        pass
    os._exit(127)

child_pid = pid
os.close(slave)

ctrl_buf = b''
stdin_open = True

def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            n = os.write(fd, view)
            view = view[n:]
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR):
                continue
            return False
    return True

exit_code = 0
exited = False
while True:
    if not exited:
        try:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                exited = True
                if os.WIFEXITED(status):
                    exit_code = os.WEXITSTATUS(status)
                elif os.WIFSIGNALED(status):
                    exit_code = 128 + os.WTERMSIG(status)
        except ChildProcessError:
            exited = True
    if exited:
        while True:
            try:
                ready_final, _, _ = select.select([master], [], [], 0.05)
            except (OSError, ValueError):
                break
            if not ready_final:
                break
            try:
                data = os.read(master, 65536)
                if not data:
                    break
                if not write_all(1, data):
                    break
            except OSError:
                break
        sys.exit(exit_code if 0 <= exit_code <= 255 else 1)

    rlist = [master]
    if stdin_open:
        rlist.append(0)
    rlist.append(3)
    try:
        ready, _, _ = select.select(rlist, [], [], 0.05)
    except (OSError, ValueError):
        ready = []

    if master in ready:
        try:
            data = os.read(master, 65536)
            if data:
                if not write_all(1, data):
                    pass
        except OSError:
            pass

    if stdin_open and 0 in ready:
        try:
            data = os.read(0, 65536)
        except OSError:
            data = b''
        if data:
            try:
                write_all(master, data)
            except OSError:
                pass
        else:
            stdin_open = False

    if 3 in ready:
        try:
            chunk = os.read(3, 65536)
        except OSError:
            chunk = b''
        if chunk:
            ctrl_buf += chunk
            while b'\n' in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b'\n', 1)
                try:
                    msg = json.loads(line.decode('utf-8'))
                except Exception:
                    continue
                if msg.get('type') == 'resize':
                    try:
                        c = int(msg.get('cols'))
                        r = int(msg.get('rows'))
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
                        try:
                            os.killpg(pid, signal.SIGWINCH)
                        except Exception:
                            try:
                                os.kill(pid, signal.SIGWINCH)
                            except Exception:
                                pass
                    except Exception:
                        pass
`;

function matchesBlocklist(name: string): boolean {
  for (const pattern of TERMINAL_ENV_BLOCKLIST) {
    if (pattern.endsWith('*')) {
      if (name.startsWith(pattern.slice(0, -1))) return true;
    } else if (name === pattern) {
      return true;
    }
  }
  return false;
}

export function sanitizeTerminalEnv(
  source: NodeJS.ProcessEnv = process.env,
  extraEnv?: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const combined: NodeJS.ProcessEnv = { ...source, ...(extraEnv ?? {}) };
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(combined)) {
    if (value === undefined) continue;
    if (matchesBlocklist(key)) continue;
    clean[key] = value;
  }
  clean.TERM = 'xterm-256color';
  clean.COLORTERM = 'truecolor';
  return clean;
}

export function resolveDefaultShell(env: NodeJS.ProcessEnv = process.env): string {
  if (typeof env.SHELL === 'string' && env.SHELL.trim().length > 0) {
    return env.SHELL.trim();
  }
  return '/bin/zsh';
}

export function createBracketedPasteTracker(): {
  process(data: string, repairBracketedPaste: boolean): string;
  isOpen(): boolean;
  reset(): void;
} {
  let pasteOpen = false;
  const OPEN = '\x1b[200~';
  const CLOSE = '\x1b[201~';
  return {
    process(data: string, repairBracketedPaste: boolean): string {
      let cursor = 0;
      while (cursor < data.length) {
        const nextOpen = data.indexOf(OPEN, cursor);
        const nextClose = data.indexOf(CLOSE, cursor);
        if (nextOpen === -1 && nextClose === -1) break;
        if (nextOpen !== -1 && (nextClose === -1 || nextOpen < nextClose)) {
          pasteOpen = true;
          cursor = nextOpen + OPEN.length;
          continue;
        }
        pasteOpen = false;
        cursor = nextClose + CLOSE.length;
      }
      if (repairBracketedPaste && pasteOpen) {
        pasteOpen = false;
        return `${data}${CLOSE}`;
      }
      return data;
    },
    isOpen(): boolean {
      return pasteOpen;
    },
    reset(): void {
      pasteOpen = false;
    }
  };
}

class ChildPtyProcess implements PtyProcessHandle {
  private readonly dataListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly diagnosticListeners: Array<(chunk: Buffer | string) => void> = [];
  private readonly exitListeners: Array<(event: PtyExitEvent) => void> = [];
  private exitEmitted = false;

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on('data', (chunk: Buffer | string) => {
      for (const listener of [...this.dataListeners]) listener(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      for (const listener of [...this.diagnosticListeners]) listener(chunk);
    });
    const emitExit = (event: PtyExitEvent): void => {
      if (this.exitEmitted) return;
      this.exitEmitted = true;
      for (const listener of [...this.exitListeners]) listener(event);
    };
    child.once('close', (code, signal) => {
      emitExit({ code: typeof code === 'number' ? code : null, signal: signal ?? null });
    });
    child.once('error', () => {
      emitExit({ code: null, signal: null });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  onData(listener: (chunk: Buffer | string) => void): void {
    this.dataListeners.push(listener);
  }

  onDiagnostic(listener: (chunk: Buffer | string) => void): void {
    this.diagnosticListeners.push(listener);
  }

  onExit(listener: (event: PtyExitEvent) => void): void {
    this.exitListeners.push(listener);
  }

  writeInput(data: string): void {
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.write(data, 'utf8');
      }
    } catch {
      // Broken pipes surface through the process exit event.
    }
  }

  writeControl(line: string): void {
    try {
      const control = this.child.stdio[3] as Writable | null | undefined;
      if (control && !control.destroyed && typeof control.write === 'function') {
        control.write(line, 'utf8');
      }
    } catch {
      // Best-effort out-of-band control channel.
    }
  }

  terminateGroup(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (typeof pid === 'number' && pid > 0) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall back to the direct bridge process if the group is already gone.
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

export function createDefaultPtySpawner(): PtySpawner {
  return {
    spawn(options: PtySpawnOptions): PtyProcessHandle {
      const child = spawn(
        'python3',
        [
          '-u',
          '-c',
          POSIX_PTY_SCRIPT,
          options.shell,
          JSON.stringify([...options.args]),
          String(options.cols),
          String(options.rows)
        ],
        {
          cwd: options.cwd,
          env: options.env,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          shell: false
        }
      );
      return new ChildPtyProcess(child);
    }
  };
}
