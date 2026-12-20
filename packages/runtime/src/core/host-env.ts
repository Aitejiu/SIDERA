import path from 'node:path';

export const DEFAULT_STRIPPED_HOST_ENV_KEYS: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'TMUX',
  'TMUX_PANE',
  'ZELLIJ',
  'ZELLIJ_SESSION_NAME',
  'HC_TERMINAL_ID',
  'HERDR_ENV',
  'ELECTRON_RUN_AS_NODE'
];

export const DEFAULT_STRIPPED_HOST_ENV_PREFIXES: readonly string[] = [
  'npm_config_',
  'npm_lifecycle_',
  'VSCODE_'
];

export const PROXY_ENV_KEYS: readonly string[] = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy'
];

export const LOOPBACK_NO_PROXY_ENTRIES: readonly string[] = ['localhost', '127.0.0.1', '::1'];

export const FALLBACK_SYSTEM_PATH_DIRS: readonly string[] = ['/usr/bin', '/bin'];

function mergeNoProxyEntries(existingValues: readonly (string | undefined)[]): string {
  const seen = new Set<string>();
  const ordered: string[] = [];

  for (const raw of existingValues) {
    if (!raw) continue;
    for (const piece of raw.split(',')) {
      const trimmed = piece.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(trimmed);
      }
    }
  }

  for (const loopback of LOOPBACK_NO_PROXY_ENTRIES) {
    const key = loopback.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(loopback);
    }
  }

  return ordered.join(',');
}

export function buildSanitizedHostEnvOverlay(
  hostEnv: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>
): Record<string, string | null> {
  const overlay: Record<string, string | null> = {};

  for (const key of DEFAULT_STRIPPED_HOST_ENV_KEYS) {
    if (key in hostEnv) {
      overlay[key] = null;
    }
  }

  for (const key of Object.keys(hostEnv)) {
    if (DEFAULT_STRIPPED_HOST_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      overlay[key] = null;
    }
  }

  const hasActiveProxy = PROXY_ENV_KEYS.some((key) => {
    const value = hostEnv[key];
    return typeof value === 'string' && value.trim().length > 0;
  });

  if (hasActiveProxy) {
    const mergedNoProxy = mergeNoProxyEntries([hostEnv.NO_PROXY, hostEnv.no_proxy]);
    overlay.NO_PROXY = mergedNoProxy;
    overlay.no_proxy = mergedNoProxy;
  }

  return overlay;
}

export function buildEffectivePath(
  currentPath: string | undefined,
  extraPrepends: readonly string[] = [],
  execPath: string = process.execPath
): string {
  const nodeBinDir = path.dirname(execPath);
  const existing = currentPath ? currentPath.split(path.delimiter) : [];
  const candidates = [...extraPrepends, nodeBinDir, ...existing, ...FALLBACK_SYSTEM_PATH_DIRS];

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    ordered.push(dir);
  }
  return ordered.join(path.delimiter);
}
