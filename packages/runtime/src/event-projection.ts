/**
 * Public event projection and redaction.
 *
 * Semantics are reused from SIDERA's verified public tool-trace rules:
 * docs/private/handoffs/linux-2026-11-13/references/sidera/docs/superpowers/plans/2026-11-06-public-tool-trace-plan.md
 * (A2/A4), corresponding to `sidera_agents/redaction.py` and
 * `sidera_agents/tool_observations.py`: recursive sensitive-key/value
 * redaction, bounded previews, explicit truncation/omission, and preservation
 * of tool identity/status. This is a small runtime-local port, not a Python
 * business-class translation.
 */

const MAX_DEPTH = 8;
const MAX_NODES = 256;
const MAX_BYTES = 8192;
const OMITTED = '[OMITTED]';
const REDACTED = '[REDACTED]';

const SENSITIVE_EXACT = new Set([
  'authorization',
  'cookie',
  'password',
  'passwd',
  'secret',
  'credential',
  'headers',
  'header',
  'environment',
  'env'
]);

const SENSITIVE_SEGMENT =
  /(?:^|[_-])(authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|access[_-]?key|private[_-]?key|headers?|environment|env)(?:$|[_-])/i;

function isSensitiveKey(key: string): boolean {
  // Preserve the original delimiter-separated semantics (db_password,
  // request_headers) while also covering camelCase/concatenated forms.
  if (SENSITIVE_SEGMENT.test(key)) return true;
  const normalized = key.replace(/[_-]/g, '').toLowerCase();
  if (SENSITIVE_EXACT.has(normalized)) return true;
  return (
    normalized.endsWith('token') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('accesskey') ||
    normalized.endsWith('privatekey') ||
    normalized.endsWith('secret')
  );
}

const TEXT_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi,
  /\b(authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|access[_-]?token)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
  /\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)[A-Z0-9_]*\s*=\s*[^\s,;]+/g
];

export interface ProjectionLimits {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly maxBytes?: number;
}

function truncatedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), 'utf8') > maxBytes) end -= 1;
  return `${value.slice(0, end)}…[truncated]`;
}

export function redactSecrets(value: string): string {
  let redacted = value;
  for (const pattern of TEXT_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, (match, key?: string) => {
      if (typeof key === 'string' && match.includes(':')) return `${key}: ${REDACTED}`;
      if (typeof key === 'string' && match.includes('=')) return `${key}=${REDACTED}`;
      return REDACTED;
    });
  }
  return redacted;
}

export function redactText(value: string, maxBytes = MAX_BYTES): string {
  return truncatedText(redactSecrets(value), maxBytes);
}

interface State {
  nodes: number;
  readonly limits: Required<ProjectionLimits>;
}

function project(
  value: unknown,
  state: State,
  depth: number
): unknown {
  state.nodes += 1;
  if (state.nodes > state.limits.maxNodes) return OMITTED;
  if (depth > state.limits.maxDepth) return OMITTED;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return redactText(value, state.limits.maxBytes);
  if (Array.isArray(value)) {
    return value.map((item) => project(item, state, depth + 1));
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        output[key] = REDACTED;
      } else {
        output[key] = project(item, state, depth + 1);
      }
    }
    return output;
  }
  return OMITTED;
}

export function projectValue(value: unknown, limits: ProjectionLimits = {}): unknown {
  const state: State = {
    nodes: 0,
    limits: {
      maxDepth: limits.maxDepth ?? MAX_DEPTH,
      maxNodes: limits.maxNodes ?? MAX_NODES,
      maxBytes: limits.maxBytes ?? MAX_BYTES
    }
  };
  const projected = project(value, state, 0);
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(projected);
  } catch {
    return OMITTED;
  }
  if (serialized === undefined) return OMITTED;
  if (Buffer.byteLength(serialized, 'utf8') <= state.limits.maxBytes) return projected;
  return {
    truncated: true,
    preview: truncatedText(serialized, state.limits.maxBytes)
  };
}

export function projectText(value: unknown, limits: ProjectionLimits = {}): string | undefined {
  if (typeof value !== 'string') return undefined;
  return redactText(value, limits.maxBytes ?? MAX_BYTES);
}

export function projectStringList(
  value: unknown,
  limits: ProjectionLimits = {}
): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === 'string')
    .slice(0, 64)
    .map((item) => redactText(item, limits.maxBytes ?? MAX_BYTES));
}
