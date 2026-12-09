import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';

export interface SystemPickPathOptions {
  readonly mode: 'directory' | 'file';
  readonly prompt?: string;
  readonly defaultPath?: string;
}

export interface SystemPickPathOutcome {
  readonly cancelled: boolean;
  readonly path: string | null;
}

export type SystemPathPicker = (
  options: SystemPickPathOptions
) => Promise<SystemPickPathOutcome>;

export class SystemPathPickerError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'SystemPathPickerError';
    this.status = status;
    this.code = code;
  }
}

export const MAC_PICKER_SCRIPT = `
on run argv
  set pickMode to item 1 of argv
  set pickPrompt to item 2 of argv
  set defaultDir to item 3 of argv
  if pickMode is "directory" then
    if defaultDir is not "" then
      set chosen to choose folder with prompt pickPrompt default location (POSIX file defaultDir)
    else
      set chosen to choose folder with prompt pickPrompt
    end if
  else
    if defaultDir is not "" then
      set chosen to choose file with prompt pickPrompt default location (POSIX file defaultDir)
    else
      set chosen to choose file with prompt pickPrompt
    end if
  end if
  return POSIX path of chosen
end run
`.trim();

export interface MacPickerInvocation {
  readonly command: 'osascript';
  readonly args: readonly string[];
}

function safePrompt(options: SystemPickPathOptions): string {
  const fallback = options.mode === 'directory' ? '选择项目文件夹' : '选择文件';
  const prompt = options.prompt?.trim();
  return (prompt === undefined || prompt === '' ? fallback : prompt).slice(0, 120);
}

function safeDefaultDirectory(defaultPath: string | undefined): string {
  if (defaultPath === undefined || defaultPath.trim() === '') return '';
  const resolved = path.resolve(defaultPath.trim());
  try {
    return statSync(resolved).isDirectory() ? resolved : '';
  } catch {
    return '';
  }
}

/** Pure argv builder so tests can verify AppleScript receives no interpolated input. */
export function buildMacPickerInvocation(options: SystemPickPathOptions): MacPickerInvocation {
  return {
    command: 'osascript',
    args: [
      '-e',
      MAC_PICKER_SCRIPT,
      '--',
      options.mode,
      safePrompt(options),
      safeDefaultDirectory(options.defaultPath)
    ]
  };
}

function isCancellation(error: unknown): boolean {
  const record = error as { message?: unknown; stderr?: unknown } | null;
  const text = [record?.message, record?.stderr]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  return /\(-128\)|User canceled|User cancelled/i.test(text);
}

function normalizePickedPath(stdout: string): string | null {
  const trimmed = stdout.replace(/\r?\n$/, '').trim();
  if (trimmed === '') return null;
  return path.resolve(trimmed);
}

function runExecFile(
  command: string,
  args: readonly string[],
  timeoutMs = 120_000
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function pickOnMac(options: SystemPickPathOptions): Promise<SystemPickPathOutcome> {
  const invocation = buildMacPickerInvocation(options);
  try {
    const stdout = await runExecFile(invocation.command, invocation.args);
    const picked = normalizePickedPath(stdout);
    return picked === null
      ? { cancelled: true, path: null }
      : { cancelled: false, path: picked };
  } catch (error) {
    if (isCancellation(error)) return { cancelled: true, path: null };
    throw new SystemPathPickerError(
      500,
      'native_picker_failed',
      '系统文件选择器未能完成选择，请重试或直接在输入框中填写路径。'
    );
  }
}

function hasGraphicalSession(): boolean {
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

async function tryLinuxPicker(
  command: 'zenity' | 'kdialog',
  options: SystemPickPathOptions
): Promise<SystemPickPathOutcome | null> {
  const defaultPath =
    options.defaultPath === undefined || options.defaultPath.trim() === ''
      ? ''
      : path.resolve(options.defaultPath.trim());
  const prompt = safePrompt(options);
  const args =
    command === 'zenity'
      ? [
          '--file-selection',
          ...(options.mode === 'directory' ? ['--directory'] : []),
          '--title',
          prompt,
          ...(defaultPath === ''
            ? []
            : ['--filename', options.mode === 'directory' ? `${defaultPath}/` : defaultPath])
        ]
      : options.mode === 'directory'
        ? [
            '--getexistingdirectory',
            ...(defaultPath === '' ? [] : [defaultPath]),
            '--title',
            prompt
          ]
        : [
            '--getopenfilename',
            ...(defaultPath === '' ? [] : [defaultPath]),
            '--title',
            prompt
          ];
  try {
    const stdout = await runExecFile(command, args);
    const picked = normalizePickedPath(stdout);
    return picked === null
      ? { cancelled: true, path: null }
      : { cancelled: false, path: picked };
  } catch (error) {
    if (isCancellation(error)) return { cancelled: true, path: null };
    const code = (error as { code?: string | number }).code;
    if (code === 1) return { cancelled: true, path: null };
    if (code === 'ENOENT') return null;
    throw new SystemPathPickerError(
      500,
      'native_picker_failed',
      '系统文件选择器未能完成选择，请重试或直接在输入框中填写路径。'
    );
  }
}

export const defaultSystemPathPicker: SystemPathPicker = async (options) => {
  if (process.platform === 'darwin') return pickOnMac(options);
  if (process.platform === 'linux') {
    if (!hasGraphicalSession()) {
      throw new SystemPathPickerError(
        501,
        'native_picker_unavailable',
        '当前环境未检测到图形化系统文件选择器，请在列表或输入框中选择路径。'
      );
    }
    const zenity = await tryLinuxPicker('zenity', options);
    if (zenity !== null) return zenity;
    const kdialog = await tryLinuxPicker('kdialog', options);
    if (kdialog !== null) return kdialog;
    throw new SystemPathPickerError(
      501,
      'native_picker_unavailable',
      '当前环境未检测到图形化系统文件选择器，请在列表或输入框中选择路径。'
    );
  }
  throw new SystemPathPickerError(
    501,
    'native_picker_unavailable',
    '当前环境未检测到图形化系统文件选择器，请在列表或输入框中选择路径。'
  );
};
