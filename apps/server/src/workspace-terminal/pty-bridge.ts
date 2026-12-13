import { spawn } from 'node:child_process';
import { constants as fsConstants, statSync } from 'node:fs';
import type { Writable } from 'node:stream';

import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  WorkspaceTerminalError,
  type PtyExitInfo,
  type PtyProcessHandle,
  type PtySpawner,
  type PtySpawnRequest
} from './contracts.js';

export const TERMINAL_ENV_BLOCKLIST: ReadonlySet<string> = new Set([
  'TMUX',
  'TMUX_PANE',
  'STY',
  'WINDOW',
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_RENDERER_PORT',
  'PORT',
  'NODE_OPTIONS',
  'HERDR_ENV',
  'SIDERA_CALLER_TOKEN',
  'SIDERA_EXECUTION_ID',
  'SIDERA_DISPATCH_ID',
  'SIDERA_SHARED_CALLER_DIR',
  'SIDERA_BASE_URL'
]);

const TERMINAL_ENV_BLOCKLIST_PREFIXES: readonly string[] = [
  'ZELLIJ',
  'HERDR',
  'HC_',
  'SIDERA_CLI_',
  'SIDERA_AGENT_'
];

export function isBlockedTerminalEnvKey(key: string): boolean {
  if (TERMINAL_ENV_BLOCKLIST.has(key)) return true;
  for (const prefix of TERMINAL_ENV_BLOCKLIST_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export function sanitizeTerminalEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  overrides?: Readonly<Record<string, string>>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (isBlockedTerminalEnvKey(key)) continue;
    result[key] = value;
  }
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (isBlockedTerminalEnvKey(key)) continue;
      result[key] = value;
    }
  }
  result.TERM = 'xterm-256color';
  result.COLORTERM = 'truecolor';
  return result;
}

export interface BracketedPasteState {
  readonly inBracketedPaste: boolean;
  readonly pendingTail: string;
}

export const INITIAL_BRACKETED_PASTE_STATE: BracketedPasteState = {
  inBracketedPaste: false,
  pendingTail: ''
};

const MAX_MARKER_PREFIX = Math.max(BRACKETED_PASTE_START.length, BRACKETED_PASTE_END.length) - 1;

function trailingMarkerPrefix(text: string): string {
  const maxCheck = Math.min(text.length, MAX_MARKER_PREFIX);
  for (let len = maxCheck; len >= 1; len -= 1) {
    const suffix = text.slice(text.length - len);
    if (
      BRACKETED_PASTE_START.startsWith(suffix) ||
      BRACKETED_PASTE_END.startsWith(suffix)
    ) {
      return suffix;
    }
  }
  return '';
}

export function advanceBracketedPasteState(
  state: BracketedPasteState,
  chunk: string
): BracketedPasteState {
  if (chunk.length === 0) return state;
  const combined = state.pendingTail + chunk;
  let inPaste = state.inBracketedPaste;
  let index = 0;

  while (index < combined.length) {
    const nextStart = combined.indexOf(BRACKETED_PASTE_START, index);
    const nextEnd = combined.indexOf(BRACKETED_PASTE_END, index);
    if (nextStart === -1 && nextEnd === -1) break;
    if (nextStart !== -1 && (nextEnd === -1 || nextStart < nextEnd)) {
      inPaste = true;
      index = nextStart + BRACKETED_PASTE_START.length;
    } else {
      inPaste = false;
      index = nextEnd + BRACKETED_PASTE_END.length;
    }
  }

  return {
    inBracketedPaste: inPaste,
    pendingTail: trailingMarkerPrefix(combined.slice(index))
  };
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    return (stat.mode & (fsConstants.S_IXUSR | fsConstants.S_IXGRP | fsConstants.S_IXOTH)) !== 0;
  } catch {
    return false;
  }
}

export function resolveDefaultShell(preferredShell?: string): string {
  const candidates = [
    preferredShell?.trim(),
    process.env.SHELL?.trim(),
    '/bin/zsh',
    '/bin/bash',
    '/bin/sh'
  ];
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return '/bin/sh';
}

const PYTHON_PTY_BRIDGE_SCRIPT = String.raw`
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

shell = sys.argv[1]
cols = int(sys.argv[2])
rows = int(sys.argv[3])

master_fd, slave_fd = pty.openpty()
winsize = struct.pack("HHHH", rows, cols, 0, 0)
try:
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)
except OSError:
    pass

child_pid = os.fork()
if child_pid == 0:
    try:
        os.close(master_fd)
    except OSError:
        pass
    try:
        os.close(3)
    except OSError:
        pass
    os.setsid()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    for sig_name in ("SIGPIPE", "SIGHUP", "SIGINT", "SIGTERM", "SIGTSTP", "SIGTTIN", "SIGTTOU"):
        sig_num = getattr(signal, sig_name, None)
        if sig_num is not None:
            try:
                signal.signal(sig_num, signal.SIG_DFL)
            except OSError:
                pass
    try:
        os.execv(shell, [shell, "-l"])
    except OSError as exc:
        try:
            os.write(2, ("exec failed: %s\n" % exc).encode("utf-8", "replace"))
        except OSError:
            pass
        os._exit(127)

os.close(slave_fd)

def write_stderr_json(payload):
    try:
        raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        os.write(2, raw)
    except OSError:
        pass

write_stderr_json({"sidera_pty_ready": {"pid": child_pid}})

def set_nonblocking(fd):
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

for fd in (master_fd, 0, 3):
    try:
        set_nonblocking(fd)
    except OSError:
        pass

def write_all(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                select.select([], [fd], [], 0.05)
                continue
            break

def signal_name(signum):
    try:
        return signal.Signals(signum).name
    except Exception:
        return "SIG%d" % signum

def collect_descendants(root_pid):
    pids = []
    pgids = set()
    try:
        out = subprocess.check_output(
            ["ps", "-axo", "pid=,ppid=,pgid="],
            stderr=subprocess.DEVNULL,
            timeout=0.5,
        ).decode("utf-8", "replace")
    except Exception:
        return pids, pgids
    children_by_ppid = {}
    pgid_by_pid = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        try:
            p = int(parts[0])
            pp = int(parts[1])
            pg = int(parts[2])
        except ValueError:
            continue
        children_by_ppid.setdefault(pp, []).append(p)
        pgid_by_pid[p] = pg
    queue = [root_pid]
    seen = set([root_pid])
    while queue:
        cur = queue.pop(0)
        for ch in children_by_ppid.get(cur, []):
            if ch not in seen:
                seen.add(ch)
                pids.append(ch)
                if ch in pgid_by_pid:
                    pgids.add(pgid_by_pid[ch])
                queue.append(ch)
    return pids, pgids

def pid_alive(p):
    try:
        os.kill(p, 0)
        return True
    except OSError as exc:
        return exc.errno == errno.EPERM

reaped_status = None

def poll_reap():
    global reaped_status
    if reaped_status is not None:
        return True
    try:
        wpid, status = os.waitpid(child_pid, os.WNOHANG)
        if wpid == child_pid:
            reaped_status = status
            return True
    except ChildProcessError:
        reaped_status = 0
        return True
    return False

master_closed = False

def close_master():
    global master_closed
    if not master_closed:
        master_closed = True
        try:
            os.close(master_fd)
        except OSError:
            pass

def terminate_session():
    global reaped_status
    desc_pids, desc_pgids = collect_descendants(child_pid)
    own_pgid = os.getpgrp()
    try:
        fg_pgid = os.tcgetpgrp(master_fd)
        if fg_pgid > 0 and fg_pgid != own_pgid:
            desc_pgids.add(fg_pgid)
    except OSError:
        pass
    target_pgids = set(pg for pg in desc_pgids if pg > 0 and pg != own_pgid)
    target_pgids.add(child_pid)

    for pg in target_pgids:
        try:
            os.killpg(pg, signal.SIGHUP)
        except OSError:
            pass

    close_master()

    deadline = time.monotonic() + 0.4
    while time.monotonic() < deadline:
        child_done = poll_reap()
        any_desc_alive = any(pid_alive(p) for p in desc_pids)
        if child_done and not any_desc_alive:
            break
        time.sleep(0.02)

    child_done = poll_reap()
    surviving_desc = [p for p in desc_pids if pid_alive(p)]
    if not child_done:
        try:
            os.killpg(child_pid, signal.SIGKILL)
        except OSError:
            pass
    if surviving_desc:
        for pg in target_pgids:
            if pg == child_pid and child_done:
                continue
            try:
                os.killpg(pg, signal.SIGKILL)
            except OSError:
                pass
        for p in surviving_desc:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass
    if not child_done:
        try:
            _, status = os.waitpid(child_pid, 0)
            reaped_status = status
        except ChildProcessError:
            pass

shutdown_requested = False

def handle_signal(signum, frame):
    global shutdown_requested
    shutdown_requested = True

signal.signal(signal.SIGTERM, handle_signal)
signal.signal(signal.SIGHUP, handle_signal)
signal.signal(signal.SIGINT, handle_signal)

pending_in = bytearray()
ctrl_buf = bytearray()
stdin_open = True
ctrl_open = True
master_open = True

def handle_ctrl_line(raw_line):
    global shutdown_requested
    text = raw_line.decode("utf-8", "replace").strip()
    if not text:
        return
    try:
        msg = json.loads(text)
    except Exception:
        return
    msg_type = msg.get("type")
    if msg_type == "resize":
        try:
            c = int(msg.get("cols", cols))
            r = int(msg.get("rows", rows))
            ws = struct.pack("HHHH", r, c, 0, 0)
            fcntl.ioctl(master_fd, termios.TIOCSWINSZ, ws)
            try:
                fg = os.tcgetpgrp(master_fd)
                if fg > 0:
                    os.killpg(fg, signal.SIGWINCH)
            except OSError:
                pass
            try:
                os.killpg(child_pid, signal.SIGWINCH)
            except OSError:
                pass
        except Exception:
            pass
    elif msg_type == "close":
        shutdown_requested = True

while master_open and not shutdown_requested:
    rlist = [master_fd]
    if stdin_open and len(pending_in) < 65536:
        rlist.append(0)
    if ctrl_open:
        rlist.append(3)
    wlist = [master_fd] if len(pending_in) > 0 else []

    try:
        readable, writable, _ = select.select(rlist, wlist, [], 0.1)
    except (InterruptedError, OSError):
        continue

    if master_fd in readable:
        try:
            chunk = os.read(master_fd, 16384)
            if not chunk:
                master_open = False
            else:
                write_all(1, chunk)
        except OSError as exc:
            if exc.errno in (errno.EIO, errno.EBADF):
                master_open = False
            elif exc.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                master_open = False

    if 0 in readable:
        try:
            chunk = os.read(0, 16384)
            if not chunk:
                stdin_open = False
            else:
                pending_in.extend(chunk)
        except OSError as exc:
            if exc.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                stdin_open = False

    if 3 in readable:
        try:
            chunk = os.read(3, 4096)
            if not chunk:
                ctrl_open = False
                shutdown_requested = True
            else:
                ctrl_buf.extend(chunk)
                while True:
                    nl = ctrl_buf.find(b"\n")
                    if nl == -1:
                        break
                    line = bytes(ctrl_buf[:nl])
                    del ctrl_buf[:nl + 1]
                    handle_ctrl_line(line)
        except OSError as exc:
            if exc.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                ctrl_open = False

    if master_fd in writable and len(pending_in) > 0:
        try:
            n = os.write(master_fd, pending_in)
            if n > 0:
                del pending_in[:n]
        except OSError as exc:
            if exc.errno in (errno.EIO, errno.EBADF, errno.EPIPE):
                master_open = False

if shutdown_requested:
    terminate_session()
else:
    if not poll_reap():
        try:
            _, status = os.waitpid(child_pid, 0)
            reaped_status = status
        except ChildProcessError:
            pass

close_master()

exit_code = None
exit_signal = None
if reaped_status is not None:
    if os.WIFEXITED(reaped_status):
        exit_code = os.WEXITSTATUS(reaped_status)
    elif os.WIFSIGNALED(reaped_status):
        exit_signal = signal_name(os.WTERMSIG(reaped_status))

write_stderr_json({"sidera_pty_exit": {"exitCode": exit_code, "signal": exit_signal}})
`;

export const spawnPythonPosixPty: PtySpawner = async (
  request: PtySpawnRequest
): Promise<PtyProcessHandle> => {
  const shell = resolveDefaultShell(request.shell);
  const env = sanitizeTerminalEnv(process.env, request.env);

  const child = spawn(
    'python3',
    ['-u', '-c', PYTHON_PTY_BRIDGE_SCRIPT, shell, String(request.cols), String(request.rows)],
    {
      cwd: request.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe']
    }
  );

  const stdinStream = child.stdin;
  const stdoutStream = child.stdout;
  const stderrStream = child.stderr;
  const controlStream = child.stdio[3] as Writable | null | undefined;

  if (!stdinStream || !stdoutStream || !stderrStream || !controlStream) {
    child.kill('SIGKILL');
    throw new WorkspaceTerminalError(
      503,
      'terminal_spawn_failed',
      'Failed to open isolated PTY bridge pipes.'
    );
  }

  // Prevent unhandled EPIPE stream errors during concurrent shutdown.
  stdinStream.on('error', () => undefined);
  controlStream.on('error', () => undefined);

  const dataListeners = new Set<(chunk: Buffer) => void>();
  const exitListeners = new Set<(exit: PtyExitInfo) => void>();
  const earlyChunks: Buffer[] = [];
  let earlyBytes = 0;
  const MAX_EARLY_BYTES = 1024 * 1024;

  let shellPid: number | null = null;
  let reportedExit: PtyExitInfo | null = null;
  let exited = false;
  let killPromise: Promise<void> | undefined;
  let resolveClose: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });

  const emitExitOnce = (info: PtyExitInfo): void => {
    if (exited) return;
    exited = true;
    for (const listener of [...exitListeners]) {
      listener(info);
    }
    exitListeners.clear();
    dataListeners.clear();
  };

  let stderrBuf = '';
  let readyResolved = false;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((err: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const startupTimer = setTimeout(() => {
    if (!readyResolved) {
      readyResolved = true;
      resolveReady?.();
    }
  }, 1500);
  startupTimer.unref?.();

  stderrStream.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
    let nl = stderrBuf.indexOf('\n');
    while (nl !== -1) {
      const line = stderrBuf.slice(0, nl).trim();
      stderrBuf = stderrBuf.slice(nl + 1);
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          const parsed = JSON.parse(line) as {
            sidera_pty_ready?: { pid?: unknown };
            sidera_pty_exit?: { exitCode?: unknown; signal?: unknown };
          };
          if (parsed.sidera_pty_ready && typeof parsed.sidera_pty_ready.pid === 'number') {
            shellPid = parsed.sidera_pty_ready.pid;
            if (!readyResolved) {
              readyResolved = true;
              clearTimeout(startupTimer);
              resolveReady?.();
            }
          }
          if (parsed.sidera_pty_exit) {
            reportedExit = {
              exitCode:
                typeof parsed.sidera_pty_exit.exitCode === 'number'
                  ? parsed.sidera_pty_exit.exitCode
                  : null,
              signal:
                typeof parsed.sidera_pty_exit.signal === 'string'
                  ? parsed.sidera_pty_exit.signal
                  : null
            };
          }
        } catch {
          // Ignore non-JSON diagnostic stderr lines.
        }
      }
      nl = stderrBuf.indexOf('\n');
    }
  });

  stdoutStream.on('data', (chunk: Buffer) => {
    if (dataListeners.size === 0) {
      if (earlyBytes < MAX_EARLY_BYTES) {
        earlyChunks.push(chunk);
        earlyBytes += chunk.length;
      }
      return;
    }
    for (const listener of [...dataListeners]) {
      listener(chunk);
    }
  });

  child.on('error', (error) => {
    clearTimeout(startupTimer);
    if (!readyResolved) {
      readyResolved = true;
      rejectReady?.(
        new WorkspaceTerminalError(
          503,
          'terminal_spawn_failed',
          `Failed to spawn PTY bridge: ${error.message}`
        )
      );
    }
    emitExitOnce(reportedExit ?? { exitCode: null, signal: null });
    resolveClose?.();
  });

  child.on('close', (code, sig) => {
    clearTimeout(startupTimer);
    if (!readyResolved) {
      readyResolved = true;
      resolveReady?.();
    }
    emitExitOnce(
      reportedExit ?? {
        exitCode: typeof code === 'number' ? code : null,
        signal: typeof sig === 'string' ? sig : null
      }
    );
    resolveClose?.();
  });

  await readyPromise;

  return {
    get pid() {
      return shellPid ?? child.pid ?? null;
    },
    shell,
    write(data: string | Buffer): void {
      if (exited || stdinStream.destroyed || stdinStream.writableEnded) return;
      stdinStream.write(data);
    },
    resize(cols: number, rows: number): void {
      if (exited || controlStream.destroyed || controlStream.writableEnded) return;
      controlStream.write(`${JSON.stringify({ type: 'resize', cols, rows })}\n`);
    },
    kill(): Promise<void> {
      if (killPromise !== undefined) return killPromise;
      killPromise = (async () => {
        if (!exited) {
          try {
            if (!controlStream.destroyed && !controlStream.writableEnded) {
              controlStream.write(`${JSON.stringify({ type: 'close' })}\n`);
              controlStream.end();
            }
          } catch {
            // Ignore write errors on closing stream.
          }
          try {
            if (!stdinStream.destroyed && !stdinStream.writableEnded) {
              stdinStream.end();
            }
          } catch {
            // Ignore.
          }
        }

        const fallbackTimer = setTimeout(() => {
          if (!exited) {
            if (shellPid !== null) {
              try {
                process.kill(-shellPid, 'SIGKILL');
              } catch {
                // Already exited.
              }
            }
            try {
              child.kill('SIGKILL');
            } catch {
              // Already exited.
            }
          }
        }, 1200);
        fallbackTimer.unref?.();

        try {
          await closedPromise;
        } finally {
          clearTimeout(fallbackTimer);
        }
      })();
      return killPromise;
    },
    onData(listener: (chunk: Buffer) => void): () => void {
      if (earlyChunks.length > 0) {
        const queued = earlyChunks.splice(0, earlyChunks.length);
        earlyBytes = 0;
        for (const chunk of queued) {
          listener(chunk);
        }
      }
      if (exited) return () => undefined;
      dataListeners.add(listener);
      return () => {
        dataListeners.delete(listener);
      };
    },
    onExit(listener: (exit: PtyExitInfo) => void): () => void {
      if (exited) {
        listener(reportedExit ?? { exitCode: null, signal: null });
        return () => undefined;
      }
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    }
  };
};
