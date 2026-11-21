import path from 'node:path';

/**
 * Desktop/service launches often have a minimal PATH that omits the Node
 * installation running Workbench. Official Node-based Codex launchers use
 * `#!/usr/bin/env node`, so the trusted host Node directory is the one launch
 * dependency we may add. This does not run a login shell or import the rest of
 * the terminal environment.
 */
export function withTrustedNodePath(
  value: string | undefined,
  nodeExecutable: string = process.execPath
): string {
  const entries = (value ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '' && path.isAbsolute(entry));
  const nodeDirectory = path.isAbsolute(nodeExecutable)
    ? path.dirname(nodeExecutable)
    : undefined;
  if (nodeDirectory !== undefined && nodeDirectory !== '') {
    const index = entries.indexOf(nodeDirectory);
    if (index >= 0) entries.splice(index, 1);
    entries.unshift(nodeDirectory);
  }
  if (!entries.includes('/usr/bin')) entries.push('/usr/bin');
  if (!entries.includes('/bin')) entries.push('/bin');
  return entries.join(path.delimiter);
}

/** Minimal non-secret environment for a version/probe child. */
export function trustedNodeProbeEnvironment(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return {
    PATH: withTrustedNodePath(env.PATH),
    ...(env.HOME === undefined ? {} : { HOME: env.HOME }),
    ...(env.TMPDIR === undefined ? {} : { TMPDIR: env.TMPDIR }),
    LANG: 'C',
    LC_ALL: 'C'
  };
}
