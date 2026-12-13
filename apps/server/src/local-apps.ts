import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LocalAppDescriptor {
  readonly id: string;
  readonly name: string;
  readonly kind: 'system' | 'editor' | 'terminal';
  readonly available: boolean;
  readonly supportsLine: boolean;
  readonly bundlePath?: string;
  readonly cliPath?: string;
}

export interface DiscoverLocalAppsOptions {
  readonly platform?: NodeJS.Platform;
  readonly applicationsDirs?: readonly string[];
  readonly pathEnv?: string;
}

export interface LocalAppExecRequest {
  readonly command: string;
  readonly args: readonly string[];
}

export interface LocalAppExecutorOptions {
  readonly shell: false;
  readonly detached?: boolean;
}

export type LocalAppExecutor = (
  command: string,
  args: readonly string[],
  options: LocalAppExecutorOptions
) => Promise<void>;

export interface OpenLocalTargetInput {
  readonly targetPath: string;
  readonly isDirectory: boolean;
  readonly appId?: string;
  readonly line?: number;
  readonly discoverOptions?: DiscoverLocalAppsOptions;
  readonly executor?: LocalAppExecutor;
}

export interface OpenLocalTargetResult {
  readonly opened: true;
  readonly appId: string;
  readonly targetPath: string;
  readonly command: string;
  readonly args: readonly string[];
}

export class LocalAppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'LocalAppError';
    this.status = status;
    this.code = code;
  }
}

interface EditorDefinition {
  readonly id: string;
  readonly name: string;
  readonly macAppBundles: readonly string[];
  readonly cliNames: readonly string[];
  readonly gotoStyle: 'vscode-goto' | 'colon-line';
}

const KNOWN_EDITORS: readonly EditorDefinition[] = [
  {
    id: 'cursor',
    name: 'Cursor',
    macAppBundles: ['Cursor.app'],
    cliNames: ['cursor'],
    gotoStyle: 'vscode-goto'
  },
  {
    id: 'vscode',
    name: 'Visual Studio Code',
    macAppBundles: ['Visual Studio Code.app'],
    cliNames: ['code'],
    gotoStyle: 'vscode-goto'
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    macAppBundles: ['Antigravity.app'],
    cliNames: ['antigravity', 'agy'],
    gotoStyle: 'vscode-goto'
  },
  {
    id: 'zed',
    name: 'Zed',
    macAppBundles: ['Zed.app'],
    cliNames: ['zed'],
    gotoStyle: 'colon-line'
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    macAppBundles: ['Windsurf.app'],
    cliNames: ['windsurf'],
    gotoStyle: 'vscode-goto'
  },
  {
    id: 'sublime',
    name: 'Sublime Text',
    macAppBundles: ['Sublime Text.app'],
    cliNames: ['subl'],
    gotoStyle: 'colon-line'
  }
];

interface TerminalDefinition {
  readonly id: string;
  readonly name: string;
  readonly macAppBundles: readonly string[];
  readonly cliNames: readonly string[];
  readonly cliArgs: (dirTarget: string) => readonly string[];
}

const KNOWN_TERMINALS: readonly TerminalDefinition[] = [
  {
    id: 'ghostty',
    name: 'Ghostty',
    macAppBundles: ['Ghostty.app'],
    cliNames: ['ghostty'],
    cliArgs: (dirTarget) => [`--working-directory=${dirTarget}`]
  },
  {
    id: 'iterm2',
    name: 'iTerm2',
    macAppBundles: ['iTerm.app'],
    cliNames: [],
    cliArgs: (dirTarget) => [dirTarget]
  },
  {
    id: 'warp',
    name: 'Warp',
    macAppBundles: ['Warp.app'],
    cliNames: ['warp-terminal'],
    cliArgs: (dirTarget) => [dirTarget]
  },
  {
    id: 'wezterm',
    name: 'WezTerm',
    macAppBundles: ['WezTerm.app'],
    cliNames: ['wezterm'],
    cliArgs: (dirTarget) => ['start', '--cwd', dirTarget]
  },
  {
    id: 'kitty',
    name: 'Kitty',
    macAppBundles: ['kitty.app'],
    cliNames: ['kitty'],
    cliArgs: (dirTarget) => ['--directory', dirTarget]
  },
  {
    id: 'alacritty',
    name: 'Alacritty',
    macAppBundles: ['Alacritty.app'],
    cliNames: ['alacritty'],
    cliArgs: (dirTarget) => ['--working-directory', dirTarget]
  },
  {
    id: 'apple-terminal',
    name: '系统终端',
    macAppBundles: ['Terminal.app', path.join('Utilities', 'Terminal.app')],
    cliNames: [],
    cliArgs: (dirTarget) => [dirTarget]
  },
  {
    id: 'gnome-terminal',
    name: 'GNOME Terminal',
    macAppBundles: [],
    cliNames: ['gnome-terminal'],
    cliArgs: (dirTarget) => [`--working-directory=${dirTarget}`]
  },
  {
    id: 'konsole',
    name: 'Konsole',
    macAppBundles: [],
    cliNames: ['konsole'],
    cliArgs: (dirTarget) => ['--workdir', dirTarget]
  },
  {
    id: 'xfce4-terminal',
    name: 'Xfce Terminal',
    macAppBundles: [],
    cliNames: ['xfce4-terminal'],
    cliArgs: (dirTarget) => [`--working-directory=${dirTarget}`]
  }
];

function directoryExistsSync(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function executableExistsSync(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    return (stat.mode & (fsConstants.S_IXUSR | fsConstants.S_IXGRP | fsConstants.S_IXOTH)) !== 0;
  } catch {
    return false;
  }
}

function findBundlePath(bundles: readonly string[], dirs: readonly string[]): string | undefined {
  for (const dir of dirs) {
    for (const bundle of bundles) {
      const candidate = path.join(dir, bundle);
      if (directoryExistsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function findCliInPath(
  cliNames: readonly string[],
  pathEnv: string,
  platform: NodeJS.Platform
): string | undefined {
  if (!pathEnv) return undefined;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(sep).filter((entry) => entry.trim() !== '');
  for (const dir of dirs) {
    for (const cli of cliNames) {
      const candidate = path.join(dir, cli);
      if (executableExistsSync(candidate, platform)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Pure passive filesystem probe (zero subprocess spawning) returning locally installed
 * editors and native terminals alongside built-in system location/default actions.
 */
export function discoverLocalApps(
  options: DiscoverLocalAppsOptions = {}
): readonly LocalAppDescriptor[] {
  const platform = options.platform ?? process.platform;
  const defaultAppDirs =
    platform === 'darwin'
      ? [
          '/Applications',
          '/Applications/Utilities',
          '/System/Applications/Utilities',
          path.join(os.homedir(), 'Applications')
        ]
      : [];
  const appDirs = options.applicationsDirs ?? defaultAppDirs;
  const pathEnv = options.pathEnv ?? process.env.PATH ?? '';

  const apps: LocalAppDescriptor[] = [
    {
      id: 'reveal',
      name: platform === 'darwin' ? '在访达中显示' : '打开所在文件夹',
      kind: 'system',
      available: true,
      supportsLine: false
    },
    {
      id: 'system-default',
      name: '默认应用打开',
      kind: 'system',
      available: true,
      supportsLine: false
    }
  ];

  for (const editor of KNOWN_EDITORS) {
    const bundlePath =
      platform === 'darwin' ? findBundlePath(editor.macAppBundles, appDirs) : undefined;
    const cliPath = findCliInPath(editor.cliNames, pathEnv, platform);
    if (bundlePath === undefined && cliPath === undefined) continue;
    apps.push({
      id: editor.id,
      name: editor.name,
      kind: 'editor',
      available: true,
      supportsLine: cliPath !== undefined,
      ...(bundlePath === undefined ? {} : { bundlePath }),
      ...(cliPath === undefined ? {} : { cliPath })
    });
  }

  for (const terminal of KNOWN_TERMINALS) {
    const bundlePath =
      platform === 'darwin' && terminal.macAppBundles.length > 0
        ? findBundlePath(terminal.macAppBundles, appDirs)
        : undefined;
    const cliPath =
      terminal.cliNames.length > 0
        ? findCliInPath(terminal.cliNames, pathEnv, platform)
        : undefined;
    if (bundlePath === undefined && cliPath === undefined) continue;
    apps.push({
      id: terminal.id,
      name: terminal.name,
      kind: 'terminal',
      available: true,
      supportsLine: false,
      ...(bundlePath === undefined ? {} : { bundlePath }),
      ...(cliPath === undefined ? {} : { cliPath })
    });
  }

  return apps;
}

const DETACHED_LAUNCH_SETTLE_MS = 120;

export const defaultLocalAppExecutor: LocalAppExecutor = (command, args, options) => {
  if (options.detached === true) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      let child: ReturnType<typeof spawn>;

      try {
        child = spawn(command, [...args], {
          shell: false,
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer);
          settleTimer = undefined;
        }
        child.removeListener('error', onError);
        child.removeListener('spawn', onSpawn);
        child.removeListener('exit', onEarlyExit);
        if (error !== undefined) {
          reject(error);
          return;
        }
        child.unref();
        resolve();
      };

      const onError = (error: Error) => {
        finish(error);
      };

      const onSpawn = () => {
        if (settled) return;
        settleTimer = setTimeout(() => {
          finish();
        }, DETACHED_LAUNCH_SETTLE_MS);
        settleTimer.unref?.();
      };

      const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (code === 0) {
          finish();
          return;
        }
        const reason =
          signal !== null
            ? `exited immediately with signal ${signal}`
            : `exited immediately with code ${code ?? 'unknown'}`;
        finish(new Error(`Terminal launcher '${path.basename(command)}' ${reason}.`));
      };

      child.once('error', onError);
      child.once('spawn', onSpawn);
      child.once('exit', onEarlyExit);
    });
  }

  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        shell: options.shell,
        timeout: 5_000,
        windowsHide: true
      },
      (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      }
    );
  });
};

function buildOpenInvocation(
  app: LocalAppDescriptor,
  targetPath: string,
  isDirectory: boolean,
  line: number | undefined,
  platform: NodeJS.Platform
): LocalAppExecRequest {
  if (app.id === 'reveal') {
    if (platform === 'darwin') {
      return { command: 'open', args: ['-R', targetPath] };
    }
    const dirTarget = isDirectory ? targetPath : path.dirname(targetPath);
    return {
      command: platform === 'win32' ? 'explorer.exe' : 'xdg-open',
      args: [dirTarget]
    };
  }

  if (app.id === 'system-default') {
    if (platform === 'darwin') {
      return { command: 'open', args: [targetPath] };
    }
    return {
      command: platform === 'win32' ? 'explorer.exe' : 'xdg-open',
      args: [targetPath]
    };
  }

  if (app.kind === 'terminal') {
    const dirTarget = isDirectory ? targetPath : path.dirname(targetPath);
    if (platform === 'darwin' && app.bundlePath !== undefined) {
      return { command: 'open', args: ['-a', app.bundlePath, dirTarget] };
    }
    const terminal = KNOWN_TERMINALS.find((item) => item.id === app.id);
    if (app.cliPath !== undefined) {
      const args = terminal ? terminal.cliArgs(dirTarget) : [dirTarget];
      return { command: app.cliPath, args };
    }
    throw new LocalAppError(409, 'local_app_unavailable', `Local application '${app.id}' is not available.`);
  }

  const editor = KNOWN_EDITORS.find((item) => item.id === app.id);
  const lineTarget = line !== undefined && !isDirectory ? `${targetPath}:${line}` : undefined;
  if (lineTarget !== undefined && app.cliPath !== undefined && editor !== undefined) {
    return editor.gotoStyle === 'vscode-goto'
      ? { command: app.cliPath, args: ['--goto', lineTarget] }
      : { command: app.cliPath, args: [lineTarget] };
  }
  if (platform === 'darwin' && app.bundlePath !== undefined) {
    return { command: 'open', args: ['-a', app.bundlePath, targetPath] };
  }
  if (app.cliPath !== undefined) {
    return { command: app.cliPath, args: [targetPath] };
  }
  throw new LocalAppError(409, 'local_app_unavailable', `Local application '${app.id}' is not available.`);
}

const KNOWN_APP_IDS = new Set<string>([
  'reveal',
  'system-default',
  ...KNOWN_EDITORS.map((item) => item.id),
  ...KNOWN_TERMINALS.map((item) => item.id)
]);

/**
 * Open a validated workspace target via argv array (zero shell interpolation).
 */
export async function openLocalTarget(
  input: OpenLocalTargetInput
): Promise<OpenLocalTargetResult> {
  const platform = input.discoverOptions?.platform ?? process.platform;
  const appId = input.appId ?? 'system-default';
  if (!KNOWN_APP_IDS.has(appId)) {
    throw new LocalAppError(400, 'invalid_app_id', `Unsupported local application '${appId}'.`);
  }
  if (input.line !== undefined && (!Number.isInteger(input.line) || input.line < 1)) {
    throw new LocalAppError(400, 'invalid_request', "'line' must be a positive integer.");
  }

  const apps = discoverLocalApps(input.discoverOptions);
  const app = apps.find((entry) => entry.id === appId);
  if (app === undefined || !app.available) {
    throw new LocalAppError(
      409,
      'local_app_unavailable',
      `Local application '${appId}' is not installed on this machine.`
    );
  }

  const invocation = buildOpenInvocation(
    app,
    input.targetPath,
    input.isDirectory,
    input.line,
    platform
  );
  const executor = input.executor ?? defaultLocalAppExecutor;
  const execOptions: LocalAppExecutorOptions =
    app.kind === 'terminal' && invocation.command !== 'open'
      ? { shell: false, detached: true }
      : { shell: false };
  try {
    await executor(invocation.command, invocation.args, execOptions);
  } catch (error) {
    throw new LocalAppError(
      502,
      'local_open_failed',
      error instanceof Error ? error.message : 'Failed to open target with the requested local application.'
    );
  }
  const resolvedTargetPath =
    app.kind === 'terminal' && !input.isDirectory
      ? path.dirname(input.targetPath)
      : input.targetPath;

  return {
    opened: true,
    appId,
    targetPath: resolvedTargetPath,
    command: invocation.command,
    args: invocation.args
  };
}
