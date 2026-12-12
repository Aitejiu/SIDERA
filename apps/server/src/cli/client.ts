import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { sharedLeaseFilename } from './auth.js';
import { isLoopbackHttpUrl, readRuntimeEndpoint } from './endpoint.js';

export interface ResolvedCliConnection {
  readonly mode: 'local_owner' | 'agent_session';
  readonly baseUrl: string;
  readonly token: string;
  readonly defaultChatId?: string;
}

export class CliClientError extends Error {
  readonly code: string;
  readonly statusCode?: number;

  constructor(code: string, message: string, statusCode?: number) {
    super(message);
    this.name = 'CliClientError';
    this.code = code;
    if (statusCode !== undefined) {
      this.statusCode = statusCode;
    }
  }
}

function readSharedLeaseFile(
  sharedDir: string,
  nativeSessionId: string
): { readonly baseUrl: string; readonly token: string; readonly chatId: string } {
  let dirStat;
  try {
    dirStat = lstatSync(sharedDir);
  } catch {
    throw new CliClientError(
      'cli_auth_unavailable',
      'Shared caller directory is inaccessible; refusing localCliToken fallback.'
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new CliClientError(
      'cli_auth_unavailable',
      'Shared caller directory must be a non-symlink directory.'
    );
  }
  const leasePath = path.join(sharedDir, sharedLeaseFilename(nativeSessionId));
  let fileStat;
  try {
    fileStat = lstatSync(leasePath);
  } catch {
    throw new CliClientError(
      'cli_auth_unavailable',
      'Shared caller lease for this native session was not found or expired; failing closed.'
    );
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new CliClientError(
      'cli_auth_unavailable',
      'Shared caller lease path is not a regular non-symlink file.'
    );
  }
  if (process.platform !== 'win32' && (fileStat.mode & 0o077) !== 0) {
    throw new CliClientError(
      'cli_auth_unavailable',
      'Shared caller lease permissions are too permissive; failing closed.'
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(leasePath, 'utf8')) as unknown;
  } catch {
    throw new CliClientError('cli_auth_unavailable', 'Shared caller lease file is invalid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliClientError('cli_auth_unavailable', 'Shared caller lease payload is malformed.');
  }
  const doc = parsed as Record<string, unknown>;
  if (
    doc.v !== 1 ||
    typeof doc.baseUrl !== 'string' ||
    !isLoopbackHttpUrl(doc.baseUrl) ||
    typeof doc.token !== 'string' ||
    doc.token.trim() === '' ||
    typeof doc.chatId !== 'string' ||
    typeof doc.expiresAt !== 'string'
  ) {
    throw new CliClientError('cli_auth_unavailable', 'Shared caller lease is missing required fields.');
  }
  const expMs = Date.parse(doc.expiresAt);
  if (Number.isNaN(expMs) || Date.now() > expMs) {
    throw new CliClientError('cli_auth_unavailable', 'Shared caller lease has expired; failing closed.');
  }
  return {
    baseUrl: doc.baseUrl,
    token: doc.token.trim(),
    chatId: doc.chatId
  };
}

export function resolveCliConnection(options: {
  readonly dataDir: string;
  readonly baseUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
}): ResolvedCliConnection {
  const env = options.env ?? process.env;
  const callerToken = env.SIDERA_CALLER_TOKEN?.trim() || undefined;
  const sharedDir = env.SIDERA_SHARED_CALLER_DIR?.trim() || undefined;
  const agentManaged =
    env.SIDERA_AGENT_MANAGED === '1' ||
    env.SIDERA_AGENT_MANAGED === 'true' ||
    callerToken !== undefined ||
    sharedDir !== undefined;
  const explicitBaseUrl =
    options.baseUrl?.trim() ||
    env.SIDERA_URL?.trim() ||
    env.SIDERA_BASE_URL?.trim() ||
    undefined;
  const envChatId = env.SIDERA_CHAT_ID?.trim() || env.SIDERA_CALLER_CHAT_ID?.trim() || undefined;

  if (explicitBaseUrl !== undefined && !isLoopbackHttpUrl(explicitBaseUrl)) {
    throw new CliClientError(
      'cli_loopback_required',
      `Refusing non-loopback SIDERA baseUrl '${explicitBaseUrl}'.`
    );
  }

  // Mode A: Dedicated turn caller token
  if (callerToken !== undefined) {
    const baseUrl = explicitBaseUrl;
    if (baseUrl === undefined) {
      throw new CliClientError(
        'cli_auth_unavailable',
        'SIDERA_URL (or SIDERA_BASE_URL) is required when authenticating via SIDERA_CALLER_TOKEN.'
      );
    }
    return {
      mode: 'agent_session',
      baseUrl,
      token: callerToken,
      ...(envChatId === undefined ? {} : { defaultChatId: envChatId })
    };
  }

  // Mode B: Shared-session runtime lease resolution (fail-closed, zero fallback to localCliToken)
  if (sharedDir !== undefined) {
    const nativeSessionId =
      env.ANTIGRAVITY_CONVERSATION_ID?.trim() || env.OPENCODE_SESSION_ID?.trim() || undefined;
    if (nativeSessionId === undefined) {
      throw new CliClientError(
        'cli_auth_unavailable',
        'Managed shared session is missing ANTIGRAVITY_CONVERSATION_ID / OPENCODE_SESSION_ID; failing closed.'
      );
    }
    const lease = readSharedLeaseFile(sharedDir, nativeSessionId);
    return {
      mode: 'agent_session',
      baseUrl: explicitBaseUrl ?? lease.baseUrl,
      token: lease.token,
      defaultChatId: envChatId ?? lease.chatId
    };
  }

  if (agentManaged) {
    throw new CliClientError(
      'cli_auth_unavailable',
      'SIDERA_AGENT_MANAGED process is missing valid caller credentials; refusing localCliToken fallback.'
    );
  }

  // Mode C: Local owner via 0o600 runtime-endpoint.json
  const endpoint = readRuntimeEndpoint(options.dataDir);
  if (endpoint === undefined) {
    throw new CliClientError(
      'daemon_not_running',
      `No running SIDERA daemon endpoint found under '${options.dataDir}'.`
    );
  }
  return {
    mode: 'local_owner',
    baseUrl: explicitBaseUrl ?? endpoint.baseUrl,
    token: endpoint.localCliToken
  };
}

export interface CliHttpClient {
  readonly connection: ResolvedCliConnection;
  request<T = unknown>(
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown
  ): Promise<T>;
}

export function createCliHttpClient(
  connection: ResolvedCliConnection,
  fetchImpl: typeof fetch = fetch
): CliHttpClient {
  return {
    connection,
    async request<T = unknown>(
      method: 'GET' | 'POST',
      pathname: string,
      body?: unknown
    ): Promise<T> {
      const targetUrl = new URL(pathname, connection.baseUrl).toString();
      if (!isLoopbackHttpUrl(targetUrl)) {
        throw new CliClientError(
          'cli_loopback_required',
          `Refusing non-loopback target URL: ${targetUrl}`
        );
      }
      let response: Response;
      try {
        response = await fetchImpl(targetUrl, {
          method,
          redirect: 'error',
          headers: {
            accept: 'application/json',
            'x-sidera-cli-token': connection.token,
            ...(body === undefined ? {} : { 'content-type': 'application/json' })
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
      } catch (error) {
        throw new CliClientError(
          'daemon_unreachable',
          error instanceof Error ? error.message : 'Failed to reach SIDERA daemon.'
        );
      }
      let parsed: unknown;
      try {
        parsed = (await response.json()) as unknown;
      } catch {
        throw new CliClientError(
          'invalid_server_response',
          `SIDERA server returned non-JSON response (${response.status}).`,
          response.status
        );
      }
      const record =
        typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
      if (!response.ok) {
        const errObj =
          typeof record.error === 'object' && record.error !== null
            ? (record.error as Record<string, unknown>)
            : undefined;
        const code =
          typeof errObj?.code === 'string'
            ? errObj.code
            : typeof record.error === 'string'
              ? record.error
              : `http_${response.status}`;
        const message =
          typeof errObj?.message === 'string'
            ? errObj.message
            : typeof record.message === 'string'
              ? record.message
              : `Request failed with HTTP ${response.status}.`;
        throw new CliClientError(code, message, response.status);
      }
      return (record.data !== undefined ? record.data : parsed) as T;
    }
  };
}
