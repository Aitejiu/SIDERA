const REDACTED = '[REDACTED]';
const MIN_SECRET_LENGTH = 8;

const SECRET_REGEX_RULES: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: REDACTED
  },
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
    replacement: REDACTED
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16,}/g,
    replacement: REDACTED
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
    replacement: `Bearer ${REDACTED}`
  },
  {
    pattern: /(https?:\/\/[^/\s:@]+:)([^@\s/]+)(@)/g,
    replacement: `$1${REDACTED}$3`
  }
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export interface Redactor {
  addSecret(secret: string): void;
  redact(text: string): string;
  redactUnknown<T>(value: T): T;
}

export function createRedactor(initialSecrets?: Iterable<string>): Redactor {
  const secrets = new Set<string>();
  let sortedSecrets: string[] = [];

  const rebuildSorted = (): void => {
    sortedSecrets = [...secrets].sort((a, b) => b.length - a.length);
  };

  if (initialSecrets) {
    for (const secret of initialSecrets) {
      if (secret.length >= MIN_SECRET_LENGTH) {
        secrets.add(secret);
      }
    }
    rebuildSorted();
  }

  const addSecret = (secret: string): void => {
    if (secret.length < MIN_SECRET_LENGTH || secrets.has(secret)) {
      return;
    }
    secrets.add(secret);
    rebuildSorted();
  };

  const redact = (text: string): string => {
    let result = text;
    for (const secret of sortedSecrets) {
      if (result.includes(secret)) {
        result = result.split(secret).join(REDACTED);
      }
    }
    for (const rule of SECRET_REGEX_RULES) {
      rule.pattern.lastIndex = 0;
      result = result.replace(rule.pattern, rule.replacement);
    }
    return result;
  };

  const redactValue = <T>(value: T, seen: WeakSet<object>): T => {
    if (typeof value === 'string') {
      return redact(value) as T;
    }
    if (typeof value !== 'object' || value === null) {
      return value;
    }
    if (seen.has(value)) {
      return value;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      let changed = false;
      const mapped = value.map((item) => {
        const next = redactValue(item, seen);
        if (next !== item) changed = true;
        return next;
      });
      return (changed ? mapped : value) as T;
    }

    if (isPlainObject(value)) {
      let changed = false;
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const next = redactValue(v, seen);
        if (next !== v) changed = true;
        copy[k] = next;
      }
      return (changed ? copy : value) as T;
    }

    return value;
  };

  return {
    addSecret,
    redact,
    redactUnknown<T>(value: T): T {
      return redactValue(value, new WeakSet());
    }
  };
}
