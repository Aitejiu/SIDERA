import { createHash } from 'node:crypto';

import type {
  RuntimePermissionRule,
  RuntimeSessionPermissionPolicy
} from './contracts.js';
import type { NativePermissionRule } from './adapters/opencode/protocol.js';

export const MAX_PERMISSION_RULES = 64;
export const MAX_PERMISSION_BYTES = 16 * 1024;
export const MAX_PERMISSION_ACTION = 128;
export const MAX_PERMISSION_RESOURCE = 2048;

const CONTROL = /[\u0000-\u001f\u007f]/;

function assertString(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${field}_required`);
  }
  if (value.length > maximum) throw new Error(`${field}_too_long`);
  if (CONTROL.test(value)) throw new Error(`${field}_control_character`);
  return value;
}

/** Validate and deep-copy the caller's ordered rules before authorization. */
export function validatePermissionRules(value: unknown): readonly RuntimePermissionRule[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new Error('permissions_rules_invalid');
  if (value.length > MAX_PERMISSION_RULES) throw new Error('permissions_rules_too_many');
  const rules = value.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error(`permissions_rule_${index}_invalid`);
    }
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== 'action' && key !== 'resource' && key !== 'effect') {
        throw new Error(`permissions_rule_${index}_unknown_field`);
      }
    }
    const action = assertString(record.action, `permissions_rule_${index}_action`, MAX_PERMISSION_ACTION);
    const resource = assertString(
      record.resource,
      `permissions_rule_${index}_resource`,
      MAX_PERMISSION_RESOURCE
    );
    if (record.effect !== 'allow' && record.effect !== 'deny' && record.effect !== 'ask') {
      throw new Error(`permissions_rule_${index}_effect_invalid`);
    }
    return { action, resource, effect: record.effect } as const;
  });
  const serialized = JSON.stringify(rules);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PERMISSION_BYTES) {
    throw new Error('permissions_rules_too_large');
  }
  return Object.freeze(rules.map((rule) => Object.freeze({ ...rule })));
}

export function permissionRevision(
  nativeSessionId: string,
  rules: readonly RuntimePermissionRule[] | null
): string {
  const canonical = JSON.stringify({ session: nativeSessionId, rules: rules ?? null });
  return `perm_sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export function nativeToPublicRules(
  value: readonly NativePermissionRule[] | null | undefined
): readonly RuntimePermissionRule[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return validatePermissionRules(value);
}

export function publicToNativeRules(
  value: readonly RuntimePermissionRule[] | null
): readonly NativePermissionRule[] | null {
  return value === null ? null : value.map((rule) => ({ ...rule }));
}

export function publicPolicy(
  nativeSessionId: string,
  runtimeId: string,
  rules: readonly RuntimePermissionRule[] | null,
  observedAt: string
): RuntimeSessionPermissionPolicy {
  return {
    contractVersion: 'workbench.v1',
    nativeSessionRef: { runtimeId, sessionId: nativeSessionId },
    rules,
    revision: permissionRevision(nativeSessionId, rules),
    observedAt
  };
}
