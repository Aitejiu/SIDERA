import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type LocalAppDescriptor,
  type LocalAppLaunchRequest,
  type LocalAppLauncherPort,
  type LocalAppsProviderPort,
  type SystemPathPickerPort,
  type SystemPickPathRequest,
  type SystemPickPathResult
} from '../../shared/system-ports.js';

interface LocalAppCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: LocalAppDescriptor['kind'];
  readonly appPaths: readonly string[];
  readonly commands: readonly string[];
  readonly bundleId?: string;
}

function homeDir(): string {
  return os.homedir();
}

function catalogEntries(): readonly LocalAppCatalogEntry[] {
  const home = homeDir();
  const userApps = path.join(home, 'Applications');
  return [
    {
      id: 'finder',
      name: 'Finder',
      kind: 'system',
      appPaths: ['/System/Library/CoreServices/Finder.app'],
      commands: [],
      bundleId: 'com.apple.finder'
    },
    {
      id: 'cursor',
      name: 'Cursor',
      kind: 'editor',
      appPaths: ['/Applications/Cursor.app', path.join(userApps, 'Cursor.app')],
      commands: ['cursor'],
      bundleId: 'com.todesktop.230313mzl4w4u92'
    },
    {
      id: 'vscode',
      name: 'Visual Studio Code',
      kind: 'editor',
      appPaths: [
        '/Applications/Visual Studio Code.app',
        path.join(userApps, 'Visual Studio Code.app')
      ],
      commands: ['code'],
      bundleId: 'com.microsoft.VSCode'
    },
    {
      id: 'zed',
      name: 'Zed',
      kind: 'editor',
      appPaths: ['/Applications/Zed.app', path.join(userApps, 'Zed.app')],
      commands: ['zed'],
      bundleId: 'dev.zed.Zed'
    },
    {
      id: 'ghostty',
      name: 'Ghostty',
      kind: 'terminal',
      appPaths: ['/Applications/Ghostty.app', path.join(userApps, 'Ghostty.app')],
      commands: ['ghostty'],
      bundleId: 'com.mitchellh.ghostty'
    },
    {
      id: 'iterm2',
      name: 'iTerm2',
      kind: 'terminal',
      appPaths: ['/Applications/iTerm.app', path.join(userApps, 'iTerm.app')],
      commands: [],
      bundleId: 'com.googlecode.iterm2'
    },
    {
      id: 'warp',
      name: 'Warp',
      kind: 'terminal',
      appPaths: ['/Applications/Warp.app', path.join(userApps, 'Warp.app')],
      commands: ['warp'],
      bundleId: 'dev.warp.Warp-Stable'
    },
    {
      id: 'wezterm',
      name: 'WezTerm',
      kind: 'terminal',
      appPaths: ['/Applications/WezTerm.app', path.join(userApps, 'WezTerm.app')],
      commands: ['wezterm'],
      bundleId: 'org.wezfurlong.wezterm'
    },
    {
      id: 'kitty',
      name: 'kitty',
      kind: 'terminal',
      appPaths: ['/Applications/kitty.app', path.join(userApps, 'kitty.app')],
      commands: ['kitty'],
      bundleId: 'net.kovidgoyal.kitty'
    },
    {
      id: 'alacritty',
      name: 'Alacritty',
      kind: 'terminal',
      appPaths: ['/Applications/Alacritty.app', path.join(userApps, 'Alacritty.app')],
      commands: ['alacritty'],
      bundleId: 'org.alacritty'
    },
    {
      id: 'apple-terminal',
      name: 'Terminal',
      kind: 'terminal',
      appPaths: [
        '/System/Applications/Utilities/Terminal.app',
        '/Applications/Utilities/Terminal.app'
      ],
      commands: [],
      bundleId: 'com.apple.Terminal'
    }
  ];
}

function findCommandOnPath(command: string): string | null {
  const rawPath = process.env.PATH ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, command);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

export function detectLocalApps(): readonly LocalAppDescriptor[] {
  const result: LocalAppDescriptor[] = [];
  for (const entry of catalogEntries()) {
    const appPath = entry.appPaths.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
    const commandPath = entry.commands.map(findCommandOnPath).find((value) => value !== null) ?? null;
    const command = entry.commands[0];
    result.push({
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      installed: appPath !== undefined || commandPath !== null,
      ...(appPath !== undefined ? { appPath } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(entry.bundleId !== undefined ? { bundleId: entry.bundleId } : {})
    });
  }
  return result;
}

export function createLocalAppsProvider(): LocalAppsProviderPort {
  return {
    list(): readonly LocalAppDescriptor[] {
      return detectLocalApps();
    }
  };
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function expandHomePath(raw: string): string {
  if (raw === '~') return homeDir();
  if (raw.startsWith('~/')) return path.join(homeDir(), raw.slice(2));
  return raw;
}

function runExecFile(
  file: string,
  args: readonly string[],
  timeoutMs = 7000
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        shell: false
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as NodeJS.ErrnoException & {
            readonly killed?: boolean;
            readonly signal?: string;
          };
          reject(
            Object.assign(new Error(stderr?.trim() || error.message), {
              code: err.code,
              killed: err.killed,
              signal: err.signal,
              stdout,
              stderr
            })
          );
          return;
        }
        resolve({ stdout: typeof stdout === 'string' ? stdout : '', stderr: typeof stderr === 'string' ? stderr : '' });
      }
    );
  });
}

export function createSystemPathPicker(): SystemPathPickerPort {
  return {
    async pickPath(request: SystemPickPathRequest = {}): Promise<SystemPickPathResult> {
      if (process.platform !== 'darwin') {
        return { cancelled: true, path: null };
      }
      const mode = request.mode ?? 'directory';
      const prompt = escapeAppleScriptString(
        typeof request.title === 'string' && request.title.trim().length > 0
          ? request.title.trim()
          : mode === 'file'
            ? '选择文件'
            : '选择工作目录'
      );
      const initialPath =
        typeof request.initialPath === 'string' && request.initialPath.trim().length > 0
          ? path.resolve(expandHomePath(request.initialPath.trim()))
          : null;
      const defaultClause =
        initialPath !== null && fs.existsSync(initialPath)
          ? ` default location POSIX file "${escapeAppleScriptString(initialPath)}"`
          : '';
      const script =
        mode === 'file'
          ? `POSIX path of (choose file with prompt "${prompt}"${defaultClause})`
          : `POSIX path of (choose folder with prompt "${prompt}"${defaultClause})`;
      try {
        const result = await runExecFile('osascript', ['-e', script], 120_000);
        const rawPath = result.stdout.trim();
        if (rawPath.length === 0) return { cancelled: true, path: null };
        const normalized =
          rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.replace(/\/+$/, '') : rawPath;
        return { cancelled: false, path: normalized };
      } catch (err) {
        const record = err as { readonly code?: unknown; readonly stderr?: unknown; readonly message?: unknown };
        const message = `${String(record.stderr ?? '')} ${String(record.message ?? '')}`;
        if (
          record.code === 1 ||
          /-128/.test(message) ||
          /user cancel|cancelled|canceled/i.test(message)
        ) {
          return { cancelled: true, path: null };
        }
        throw err instanceof Error ? err : new Error(message);
      }
    }
  };
}

export function createLocalAppLauncher(): LocalAppLauncherPort {
  return {
    async launch(request: LocalAppLaunchRequest): Promise<void> {
      const { app, directory, file, line } = request;
      const target = file ? path.resolve(directory, file) : path.resolve(directory);
      const commandPath = app.command ? findCommandOnPath(app.command) : null;
      const lineNumber =
        typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : null;
      if (process.platform === 'darwin') {
        if (app.kind === 'editor' && commandPath !== null) {
          const args: string[] = [];
          if (lineNumber !== null && file) {
            if (app.id === 'zed') args.push(`${target}:${lineNumber}`);
            else args.push('--goto', `${target}:${lineNumber}`);
          } else {
            args.push(target);
          }
          await runExecFile(commandPath, args);
          return;
        }
        if (app.appPath && fs.existsSync(app.appPath)) {
          await runExecFile('open', ['-a', app.appPath, target]);
          return;
        }
        if (app.bundleId) {
          await runExecFile('open', ['-b', app.bundleId, target]);
          return;
        }
      }
      if (commandPath !== null) {
        await runExecFile(commandPath, [target]);
        return;
      }
      throw new Error(`Local application is not installed: ${app.id}`);
    }
  };
}
