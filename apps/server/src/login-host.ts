import { spawn, type ChildProcess } from 'node:child_process';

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

export interface ForegroundTerminalLoginHostOptions {
  /** Test/embedded hook; production derives this from the actual stdio. */
  readonly interactive?: boolean;
  readonly spawnImpl?: typeof spawn;
}

interface ActiveWizard {
  readonly key: string;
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
  readonly #spawn: typeof spawn;
  #active: ActiveWizard | undefined;
  #sigintWhileActive = false;
  #closing = false;
  readonly #sigintListener: () => void;

  constructor(options: ForegroundTerminalLoginHostOptions = {}) {
    this.#interactive = options.interactive ?? (
      process.stdin.isTTY === true && process.stdout.isTTY === true
    );
    this.#spawn = options.spawnImpl ?? spawn;
    this.#sigintListener = () => {
      if (this.#active !== undefined) this.#sigintWhileActive = true;
    };
    process.on('SIGINT', this.#sigintListener);
  }

  get available(): boolean {
    return this.#interactive;
  }

  get label(): string {
    return this.#interactive ? '打开官方登录（前台终端）' : '复制官方登录命令';
  }

  get active(): boolean {
    return this.#active !== undefined;
  }

  async open(plan: RuntimeNativeLoginPlan): Promise<LoginHostOpenResult> {
    if (!this.#interactive || this.#closing) {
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
    const key = `${plan.runtimeId}\u0000${plan.providerId ?? ''}`;
    const active: ActiveWizard = { key, child };
    this.#active = active;
    const release = (): void => {
      if (this.#active !== active) return;
      this.#active = undefined;
    };
    child.once('exit', release);
    child.once('error', release);
    const started = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2_000);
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
      release();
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

  async close(): Promise<void> {
    this.#closing = true;
    process.off('SIGINT', this.#sigintListener);
    const active = this.#active;
    this.#active = undefined;
    if (active === undefined) return;
    const exited = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2_000);
      timer.unref?.();
      active.child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    try { active.child.kill('SIGTERM'); } catch { /* gone */ }
    if (await exited) return;
    try { active.child.kill('SIGKILL'); } catch { /* gone */ }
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
