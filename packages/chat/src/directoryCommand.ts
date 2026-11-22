import path from 'node:path';

export type DirectoryCommandReason =
  | 'directory_command_invalid'
  | 'directory_command_missing_path';

export type ParsedDirectoryCommand =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reasonCode: DirectoryCommandReason };

/**
 * Parse one standalone `/cd <path>` control. Paths are literal: there is no
 * shell, variable, glob or substitution expansion. A path may be one unquoted
 * token or one matching single/double-quoted whole argument.
 */
export function parseDirectoryCommand(text: string): ParsedDirectoryCommand {
  if (text.includes('\n') || text.includes('\r') || text.includes('\0')) {
    return { ok: false, reasonCode: 'directory_command_invalid' };
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith('/cd')) {
    return { ok: false, reasonCode: 'directory_command_invalid' };
  }
  if (trimmed.length > 3 && trimmed[3] !== ' ' && trimmed[3] !== '\t') {
    return { ok: false, reasonCode: 'directory_command_invalid' };
  }
  if (trimmed.length === 3) {
    return { ok: false, reasonCode: 'directory_command_missing_path' };
  }
  const rest = trimmed.slice(3).trim();
  if (rest === '') {
    return { ok: false, reasonCode: 'directory_command_missing_path' };
  }
  const first = rest[0]!;
  if (first === '"' || first === "'") {
    if (rest.length < 2 || rest[rest.length - 1] !== first) {
      return { ok: false, reasonCode: 'directory_command_invalid' };
    }
    const value = rest.slice(1, -1);
    if (value === '' || value.includes(first)) {
      return { ok: false, reasonCode: 'directory_command_invalid' };
    }
    if (value.includes('\0')) {
      return { ok: false, reasonCode: 'directory_command_invalid' };
    }
    return { ok: true, path: value };
  }
  if (/\s/.test(rest) || rest.includes('"') || rest.includes("'")) {
    return { ok: false, reasonCode: 'directory_command_invalid' };
  }
  return { ok: true, path: rest };
}

/**
 * Resolve a literal path once at execution. `~` and `~/...` expand for the
 * local owner; relative paths use the current chat directory/default. The
 * caller still canonicalizes and authorizes the result.
 */
export function resolveDirectoryCommandPath(
  value: string,
  fromDirectory: string,
  homeDirectory: string
): string {
  if (value === '~') return homeDirectory;
  if (value.startsWith('~/')) return path.join(homeDirectory, value.slice(2));
  return path.resolve(fromDirectory, value);
}
