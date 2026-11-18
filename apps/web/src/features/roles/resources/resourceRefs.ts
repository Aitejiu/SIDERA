import type { ResourceKind, ResourceRef, ResourceSummary } from '../../chat/types.js';

export interface ResourceDetail {
  readonly summary?: ResourceSummary;
  readonly error?: string;
}

export function refKey(ref: ResourceRef): string {
  return `${ref.resourceId}:${ref.revision}`;
}

export function refsEqual(
  left: readonly ResourceRef[],
  right: readonly ResourceRef[]
): boolean {
  if (left.length !== right.length) return false;
  const rightKeys = new Set(right.map(refKey));
  return left.every((ref) => rightKeys.has(refKey(ref)));
}

export function ownershipLabel(resource: ResourceSummary | undefined, roleId: string): string {
  const ownership = resource?.ownership;
  if (ownership?.kind === 'role') {
    return ownership.roleId === roleId ? '当前角色专属' : '其它角色专属';
  }
  return '共享库';
}

export function isCurrentOwnership(
  resource: ResourceSummary,
  roleId: string
): boolean {
  return (
    resource.ownership === undefined ||
    resource.ownership.kind === 'shared' ||
    resource.ownership.roleId === roleId
  );
}

export function isManagedMemoryResource(resource: ResourceSummary): boolean {
  return resource.kind === 'mcp' && resource.configuration?.workbenchPreset === 'memory-connection-v1';
}

export function isBindableMemoryConnection(
  resource: ResourceSummary,
  roleId: string
): boolean {
  return (
    isManagedMemoryResource(resource) &&
    !resource.archived &&
    !resource.missing.includes('body') &&
    resource.runnable &&
    isCurrentOwnership(resource, roleId)
  );
}

export function isBindableCandidate(
  resource: ResourceSummary,
  kind: ResourceKind,
  roleId: string
): boolean {
  return (
    resource.kind === kind &&
    !resource.archived &&
    !resource.missing.includes('body') &&
    isCurrentOwnership(resource, roleId)
  );
}

export function isManageable(
  resource: ResourceSummary,
  kind: ResourceKind,
  roleId: string
): boolean {
  return (
    resource.kind === kind &&
    !resource.archived &&
    isCurrentOwnership(resource, roleId)
  );
}


export interface RoleRefConflict {
  readonly resourceId: string;
  readonly base?: ResourceRef;
  readonly local?: ResourceRef;
  readonly latest?: ResourceRef;
}

export interface RoleRefMerge {
  readonly refs: readonly ResourceRef[];
  readonly conflicts: readonly RoleRefConflict[];
}

function sameRef(left: ResourceRef | undefined, right: ResourceRef | undefined): boolean {
  return left?.resourceId === right?.resourceId && left?.revision === right?.revision;
}

/**
 * Apply only the local role-resource intent onto the explicitly re-read
 * persistent set. Untouched ids take the latest facts; additions/deletions and
 * revision changes are taken from the local draft unless the same id also
 * changed externally, which is reported instead of silently overwritten.
 */
export function mergeRoleResources(
  base: readonly ResourceRef[],
  local: readonly ResourceRef[],
  latest: readonly ResourceRef[]
): RoleRefMerge {
  const baseById = new Map(base.map((ref) => [ref.resourceId, ref]));
  const localById = new Map(local.map((ref) => [ref.resourceId, ref]));
  const latestById = new Map(latest.map((ref) => [ref.resourceId, ref]));
  const ids = new Set([...baseById.keys(), ...localById.keys(), ...latestById.keys()]);
  const resolved = new Map<string, ResourceRef | undefined>();
  const conflicts: RoleRefConflict[] = [];
  for (const id of ids) {
    const baseRef = baseById.get(id);
    const localRef = localById.get(id);
    const latestRef = latestById.get(id);
    const localChanged = !sameRef(baseRef, localRef);
    const latestChanged = !sameRef(baseRef, latestRef);
    if (!localChanged) {
      resolved.set(id, latestRef);
    } else if (!latestChanged || sameRef(localRef, latestRef)) {
      resolved.set(id, localRef);
    } else {
      conflicts.push({
        resourceId: id,
        ...(baseRef === undefined ? {} : { base: baseRef }),
        ...(localRef === undefined ? {} : { local: localRef }),
        ...(latestRef === undefined ? {} : { latest: latestRef })
      });
      // Keep the local intent visible; saving is blocked until the user
      // explicitly adopts the latest facts for this id. A local deletion never
      // silently removes an externally changed latest ref.
      resolved.set(id, localRef ?? latestRef);
    }
  }
  const refs: ResourceRef[] = [];
  const used = new Set<string>();
  for (const ref of latest) {
    if (used.has(ref.resourceId)) continue;
    used.add(ref.resourceId);
    const value = resolved.get(ref.resourceId);
    if (value !== undefined) refs.push(value);
  }
  for (const ref of local) {
    if (used.has(ref.resourceId)) continue;
    used.add(ref.resourceId);
    const value = resolved.get(ref.resourceId);
    if (value !== undefined) refs.push(value);
  }
  return { refs, conflicts };
}
