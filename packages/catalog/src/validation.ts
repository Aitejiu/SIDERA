import { createHash } from 'node:crypto';

import type { ModelSelection, ThinkingSelection } from '@workbench/runtime';
import { CatalogModuleError } from './contracts.js';
import type { RuntimeDefaults, ResourceRef } from './contracts.js';

export function invalid(message: string, details?: Readonly<Record<string, unknown>>): never {
  throw new CatalogModuleError('invalid_request', message, 'invalid_input', details);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readObject(
  value: unknown,
  label: string,
  allowedKeys: readonly string[]
): Record<string, unknown> {
  if (!isRecord(value)) invalid(`${label} must be a JSON object.`);
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      invalid(`${label} contains unknown field '${key}'.`, { field: key });
    }
  }
  return value;
}

export function readOptionalString(
  record: Record<string, unknown>,
  field: string,
  options: { readonly maximum?: number; readonly allowEmpty?: boolean; readonly multiline?: boolean } = {}
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`'${field}' must be a string.`, { field });
  if (!options.allowEmpty && value.trim() === '') {
    invalid(`'${field}' must not be blank.`, { field });
  }
  if (options.maximum !== undefined && value.length > options.maximum) {
    invalid(`'${field}' is longer than ${options.maximum} characters.`, { field });
  }
  const controls = options.multiline
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
    : /[\u0000-\u001f\u007f]/;
  if (controls.test(value)) {
    invalid(`'${field}' contains control characters.`, { field });
  }
  return value;
}

export function readRequiredString(
  record: Record<string, unknown>,
  field: string,
  options: { readonly maximum?: number } = {}
): string {
  const value = readOptionalString(record, field, options);
  if (value === undefined) invalid(`'${field}' is required.`, { field });
  return value;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function readUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    invalid(`'${field}' must be a UUID string.`, { field });
  }
  return value;
}

export function readOptionalUuid(
  record: Record<string, unknown>,
  field: string
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  return readUuid(value, field);
}

export function readPositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    invalid(`'${field}' must be a positive integer.`, { field });
  }
  return value;
}

export function readOptionalPositiveInt(
  record: Record<string, unknown>,
  field: string
): number | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  return readPositiveInt(value, field);
}

export function readModel(value: unknown, field: string): ModelSelection {
  if (!isRecord(value)) invalid(`'${field}' must be a model object.`, { field });
  const allowed = new Set(['providerId', 'providerID', 'modelId', 'model', 'id', 'variant']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(`'${field}' contains unknown field '${key}'.`, { field });
  }
  const providerId = value.providerId ?? value.providerID;
  const modelId = value.modelId ?? value.model ?? value.id;
  if (typeof providerId !== 'string' || providerId.trim() === '') {
    invalid(`'${field}.providerId' must be a non-empty string.`, { field });
  }
  if (typeof modelId !== 'string' || modelId.trim() === '') {
    invalid(`'${field}.modelId' must be a non-empty string.`, { field });
  }
  const variant = value.variant;
  if (variant !== undefined && (typeof variant !== 'string' || variant.trim() === '')) {
    invalid(`'${field}.variant' must be a non-empty string when present.`, { field });
  }
  return {
    providerId,
    modelId,
    ...(variant === undefined ? {} : { variant: variant as string })
  };
}

export function readThinking(value: unknown, field: string): ThinkingSelection {
  if (!isRecord(value)) invalid(`'${field}' must be a thinking object.`, { field });
  for (const key of Object.keys(value)) {
    if (key !== 'variant') invalid(`'${field}' contains unknown field '${key}'.`, { field });
  }
  const variant = value.variant;
  if (variant !== undefined && (typeof variant !== 'string' || variant.trim() === '')) {
    invalid(`'${field}.variant' must be a non-empty string when present.`, { field });
  }
  return variant === undefined ? {} : { variant: variant as string };
}

export function readRuntimeDefaults(value: unknown, field: string): RuntimeDefaults {
  if (!isRecord(value)) invalid(`'${field}' must be an object.`, { field });
  for (const key of Object.keys(value)) {
    if (key !== 'model' && key !== 'thinking') {
      invalid(`'${field}' contains unknown field '${key}'.`, { field });
    }
  }
  return {
    ...(value.model === undefined ? {} : { model: readModel(value.model, `${field}.model`) }),
    ...(value.thinking === undefined
      ? {}
      : { thinking: readThinking(value.thinking, `${field}.thinking`) })
  };
}

export function readResourceRefs(value: unknown, field: string): readonly ResourceRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(`'${field}' must be an array.`, { field });
  const seen = new Set<string>();
  return value.map((item, index) => {
    if (!isRecord(item)) invalid(`'${field}[${index}]' must be an object.`, { field });
    for (const key of Object.keys(item)) {
      if (key !== 'resourceId' && key !== 'revision') {
        invalid(`'${field}[${index}]' contains unknown field '${key}'.`, { field });
      }
    }
    const resourceId = readUuid(item.resourceId, `${field}[${index}].resourceId`);
    if (seen.has(resourceId)) {
      invalid(`'${field}' contains duplicate resource '${resourceId}'.`, { field });
    }
    seen.add(resourceId);
    return {
      resourceId,
      revision: readPositiveInt(item.revision, `${field}[${index}].revision`)
    };
  });
}

export function readUuidList(value: unknown, field: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(`'${field}' must be an array.`, { field });
  const seen = new Set<string>();
  return value.map((item, index) => {
    const id = readUuid(item, `${field}[${index}]`);
    if (seen.has(id)) invalid(`'${field}' contains duplicate id '${id}'.`, { field });
    seen.add(id);
    return id;
  });
}

export function readConfiguration(
  value: unknown,
  field: string
): Readonly<Record<string, unknown>> {
  if (value === undefined) return {};
  if (!isRecord(value)) invalid(`'${field}' must be a JSON object.`, { field });
  const json = JSON.stringify(value);
  if (json === undefined) invalid(`'${field}' is not JSON serializable.`, { field });
  if (json.length > 32_768) invalid(`'${field}' is too large.`, { field });
  rejectDangerousKeys(value, field);
  return JSON.parse(json) as Record<string, unknown>;
}

function rejectDangerousKeys(value: unknown, field: string): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectDangerousKeys(item, field);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      invalid(`'${field}' contains unsafe key '${key}'.`, { field });
    }
    rejectDangerousKeys(child, field);
  }
}

export function readSecret(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    invalid(`'${field}' must be a non-empty string.`, { field });
  }
  if (value.length > 65_536) invalid(`'${field}' is too large.`, { field });
  return value;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hashJson(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}
