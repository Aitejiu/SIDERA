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
