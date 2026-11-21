import { execFileSync, spawn, type ChildProcess } from 'node:child_process';

import type { RuntimeNativeLoginPlan } from '@workbench/runtime';

export type LoginHostOpenResult =
  | { readonly status: 'opened' }
  | { readonly status: 'busy'; readonly reasonCode: string }
  | { readonly status: 'unavailable'; readonly reasonCode: string };

export interface LoginHostLauncher {
  readonly available: boolean;
  readonly label: string;
  readonly active: boolean;
  /** Consume a SIGINT observed while this host owned an active wizard. */
  takeSigintWhileActive(): boolean;
  open(plan: RuntimeNativeLoginPlan): Promise<LoginHostOpenResult>;
  /** Cancel the active wizard without stopping the host. */
  cancelActive(): boolean;
  /** Release any owned wizard child before the host closes. */
  close(): Promise<void>;
}

function ownsForegroundTerminal(): boolean {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return false;
  if (process.platform === 'win32') return false;
  try {
    const raw = execFileSync(
      'ps',
      ['-o', 'tpgid=,pgid=', '-p', String(process.pid)],
      { encoding: 'utf8', timeout: 1_000 }
    ).trim();
    const [tpgid, pgid] = raw.split(/\s+/).map(Number);
    return Number.isInteger(tpgid) && Number.isInteger(pgid) && tpgid === pgid;
  } catch {
    return false;
  }
}

export interface ForegroundTerminalLoginHostOptions {
  /** Test/embedded hook; production derives this from the actual stdio. */
  readonly interactive?: boolean;
  /** Test hook; production re-samples the real foreground process group. */
  readonly foregroundCheck?: () => boolean;
  readonly spawnImpl?: typeof spawn;
  readonly spawnTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
}

interface ActiveWizard {
  readonly child: ChildProcess;
}

/**
 * Official login handoff for the standard source-install server. The child
 * inherits the terminal that owns the foreground server launch; only one
 * wizard can own that terminal at a time. Headless servers report unavailable
 * and the Web client falls back to the exact command.
 */
export class ForegroundTerminalLoginHost implements LoginHostLauncher {
  readonly #interactive: boolean;
  readonly #foregroundCheck: () => boolean;
  readonly #spawn: typeof spawn;
  readonly #spawnTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  #active: ActiveWizard | undefined;
  #sigintWhileActive = false;
  #closing = false;
  readonly #sigintListener: () => void;

  constructor(options: ForegroundTerminalLoginHostOptions = {}) {
    this.#interactive = options.interactive ?? ownsForegroundTerminal();
    this.#foregroundCheck =
      options.foregroundCheck ??
      (options.interactive === undefined
        ? ownsForegroundTerminal
        : () => options.interactive === true);
    this.#spawn = options.spawnImpl ?? spawn;
    this.#spawnTimeoutMs = options.spawnTimeoutMs ?? 2_000;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 2_000;
    this.#sigintListener = () => {
      if (this.#active !== undefined) this.#sigintWhileActive = true;
    };
    process.on('SIGINT', this.#sigintListener);
  }

  get available(): boolean {
    return this.#interactive && this.#foregroundCheck();
  }

  get label(): string {
    return this.available ? '打开官方登录（前台终端）' : '复制官方登录命令';
  }

  get active(): boolean {
    return this.#active !== undefined;
  }

  async open(plan: RuntimeNativeLoginPlan): Promise<LoginHostOpenResult> {
    // A foreground owner can be suspended and resumed in the background while
    // this host stays alive; re-check at the spawn boundary, not just startup.
    if (!this.available || this.#closing) {
      return { status: 'unavailable', reasonCode: 'interactive_host_unavailable' };
    }
    if (this.#active !== undefined) {
      return { status: 'busy', reasonCode: 'native_login_already_open' };
    }
    let child: ChildProcess;
    try {
      child = this.#spawn(plan.executablePath, [...plan.argv], {
        cwd: plan.cwd,
        env: { ...plan.env },
        stdio: 'inherit',
        shell: false,
        detached: false
      });
    } catch {
      return { status: 'unavailable', reasonCode: 'native_login_launch_failed' };
    }
    const active: ActiveWizard = { child };
    this.#active = active;
    const release = (): void => {
      if (this.#active !== active) return;
      this.#active = undefined;
    };
    child.once('exit', release);
    child.once('error', release);
    const started = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), this.#spawnTimeoutMs);
      timer.unref?.();
      child.once('spawn', () => {
        clearTimeout(timer);
        resolve(true);
      });
      child.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (!started) {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      if (await this.#waitExit(active, this.#closeTimeoutMs)) release();
      return { status: 'unavailable', reasonCode: 'native_login_launch_failed' };
    }
    return { status: 'opened' };
  }

  takeSigintWhileActive(): boolean {
    const value = this.#sigintWhileActive;
    this.#sigintWhileActive = false;
    return value;
  }

  cancelActive(): boolean {
    const active = this.#active;
    if (active === undefined) return false;
    try {
      active.child.kill('SIGINT');
    } catch {
      /* already gone; the exit listener will release it */
    }
    return true;
  }

  async #waitExit(active: ActiveWizard, timeoutMs: number): Promise<boolean> {
    if (active.child.exitCode != null || active.child.signalCode != null) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      active.child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    process.off('SIGINT', this.#sigintListener);
    const active = this.#active;
    this.#active = undefined;
    if (active === undefined) return;
    try { active.child.kill('SIGTERM'); } catch { /* gone */ }
    if (await this.#waitExit(active, this.#closeTimeoutMs)) return;
    try { active.child.kill('SIGKILL'); } catch { /* gone */ }
    if (!(await this.#waitExit(active, this.#closeTimeoutMs))) {
      throw new Error('native_login_close_unconfirmed');
    }
  }
}

/** Safe default for embedded hosts: do not touch the embedding process TTY. */
export class UnavailableLoginHost implements LoginHostLauncher {
  readonly available = false;
  readonly label = '复制官方登录命令';
  readonly active = false;
  takeSigintWhileActive(): boolean { return false; }
  async open(): Promise<LoginHostOpenResult> {
    return { status: 'unavailable', reasonCode: 'interactive_host_unavailable' };
  }
  cancelActive(): boolean { return false; }
  async close(): Promise<void> { /* no owned wizard */ }
}
