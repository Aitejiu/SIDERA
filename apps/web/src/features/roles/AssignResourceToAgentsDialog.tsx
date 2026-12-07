import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';

import type { ResourceRef, ResourceSummary, RoleSummary } from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { Dialog } from '../../shared/ui/Dialog.js';
import { ActorAvatar } from './ActorAvatar.js';

function isRevisionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.reasonCode === 'revision_conflict';
}

function upgradeRefs(
  refs: readonly ResourceRef[],
  resourceId: string,
  newRevision: number
): readonly ResourceRef[] {
  return refs.map((ref) =>
    ref.resourceId === resourceId && ref.revision < newRevision
      ? { resourceId, revision: newRevision }
      : ref
  );
}

/**
 * After a shared Skill/MCP save produced a new revision, move every other
 * non-archived agent that still pins the old revision to the new one. The
 * caller's own role revision guard is retried once from the authoritative
 * read; a concurrent newer pin is never downgraded. Resolves true when at
 * least one role was advanced.
 */
export async function syncMountedRolesToRevision(
  resourceId: string,
  newRevision: number,
  roles: readonly RoleSummary[]
): Promise<boolean> {
  let advanced = false;
  for (const role of roles) {
    if (role.archived) continue;
    const stale = role.resources.some(
      (ref) => ref.resourceId === resourceId && ref.revision < newRevision
    );
    if (!stale) continue;
    const refs = upgradeRefs(role.resources, resourceId, newRevision);
    try {
      await chatApi.updateRole(role.roleId, role.revision, { resources: refs });
      advanced = true;
    } catch (error) {
      if (!isRevisionConflict(error)) throw error;
      const latest = await chatApi.getRole(role.roleId);
      if (latest.archived) continue;
      const stillStale = latest.resources.some(
        (ref) => ref.resourceId === resourceId && ref.revision < newRevision
      );
      if (!stillStale) continue;
      await chatApi.updateRole(latest.roleId, latest.revision, {
        resources: upgradeRefs(latest.resources, resourceId, newRevision)
      });
      advanced = true;
    }
  }
  return advanced;
}

function withoutResources(
  refs: readonly ResourceRef[],
  resourceIds: ReadonlySet<string>
): readonly ResourceRef[] {
  return refs.filter((ref) => !resourceIds.has(ref.resourceId));
}

/**
 * Removing an archived Skill/MCP must never leave an agent pinned to a
 * dead resource. This removes every matching ref from each non-archived role
 * with the same one-shot 409 rebase as the assignment/upgrade helpers.
 */
export function rolesMountedOnResources(
  resourceIds: readonly string[],
  roles: readonly RoleSummary[]
): readonly RoleSummary[] {
  const targetIds = new Set(resourceIds);
  if (targetIds.size === 0) return [];
  return roles.filter(
    (role) =>
      !role.archived && role.resources.some((ref) => targetIds.has(ref.resourceId))
  );
}

export function mountedRolesPhrase(roles: readonly RoleSummary[]): string {
  const names = roles.map((role) => role.name.trim() || role.roleId.slice(0, 8));
  const visible = names.slice(0, 3).join('、');
  return names.length > 3
    ? `${visible} 等 ${names.length} 个智能体`
    : names.join('、');
}

export async function unmountResourcesFromRoles(
  resourceIds: readonly string[],
  roles: readonly RoleSummary[]
): Promise<number> {
  const targetIds = new Set(resourceIds);
  if (targetIds.size === 0) return 0;
  let changed = 0;
  for (const role of roles) {
    if (role.archived) continue;
    if (!role.resources.some((ref) => targetIds.has(ref.resourceId))) continue;
    const refs = withoutResources(role.resources, targetIds);
    try {
      await chatApi.updateRole(role.roleId, role.revision, { resources: refs });
      changed += 1;
    } catch (error) {
      if (!isRevisionConflict(error)) throw error;
      const latest = await chatApi.getRole(role.roleId);
      if (latest.archived) continue;
      if (!latest.resources.some((ref) => targetIds.has(ref.resourceId))) continue;
      await chatApi.updateRole(latest.roleId, latest.revision, {
        resources: withoutResources(latest.resources, targetIds)
      });
      changed += 1;
    }
  }
  return changed;
}

type AssignTargets =
  | { readonly resource: ResourceSummary; readonly resources?: undefined }
  | { readonly resource?: undefined; readonly resources: readonly ResourceSummary[] };

export type AssignResourceToAgentsDialogProps = AssignTargets & {
  readonly roles: readonly RoleSummary[];
  readonly onClose: () => void;
  readonly onAssigned: () => void;
};

function targetsOf(props: AssignResourceToAgentsDialogProps): readonly ResourceSummary[] {
  return props.resource !== undefined ? [props.resource] : props.resources;
}

function roleCanReceive(
  role: RoleSummary,
  targets: readonly ResourceSummary[]
): boolean {
  if (role.archived) return false;
  return targets.every(
    (target) =>
      target.ownership?.kind !== 'role' ||
      target.ownership.roleId === role.roleId
  );
}

function mountsAll(role: RoleSummary, targets: readonly ResourceSummary[]): boolean {
  return targets.every((target) =>
    role.resources.some((ref) => ref.resourceId === target.resourceId)
  );
}

function applySelection(
  role: RoleSummary,
  targets: readonly ResourceSummary[],
  selected: boolean
): readonly ResourceRef[] {
  const targetIds = new Set(targets.map((target) => target.resourceId));
  const existing = new Map(role.resources.map((ref) => [ref.resourceId, ref.revision]));
  const refs = role.resources.filter((ref) => !targetIds.has(ref.resourceId));
  if (!selected) return refs;
  for (const target of targets) {
    refs.push({
      resourceId: target.resourceId,
      revision: Math.max(existing.get(target.resourceId) ?? 0, target.revision)
    });
  }
  return refs;
}

function needsWrite(
  role: RoleSummary,
  targets: readonly ResourceSummary[],
  selected: boolean,
  wasSelected: boolean
): boolean {
  if (selected !== wasSelected) return true;
  if (!selected) return false;
  return targets.some((target) =>
    role.resources.some(
      (ref) => ref.resourceId === target.resourceId && ref.revision < target.revision
    )
  );
}

export function AssignResourceToAgentsDialog(
  props: AssignResourceToAgentsDialogProps
) {
  const { roles, onClose, onAssigned } = props;
  const targets = targetsOf(props);
  const title =
    targets.length === 1
      ? `分配「${targets[0]!.name || '未命名资源'}」给智能体`
      : `分配 ${targets.length} 个资源给智能体`;
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        roles
          .filter((role) => roleCanReceive(role, targets) && mountsAll(role, targets))
          .map((role) => role.roleId)
      )
  );
  const [initial] = useState<ReadonlySet<string>>(() => selected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const query = search.trim().toLowerCase();
  const eligibleRoles = useMemo(
    () => roles.filter((role) => roleCanReceive(role, targets)),
    [roles, targets]
  );
  const visible = useMemo(
    () =>
      eligibleRoles.filter(
        (role) =>
          query === '' ||
          `${role.name} ${role.description}`.toLowerCase().includes(query)
      ),
    [eligibleRoles, query]
  );

  const toggle = (roleId: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(roleId)) next.delete(roleId);
      else next.add(roleId);
      return next;
    });
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    let mutated = false;
    try {
      for (const role of roles) {
        if (!roleCanReceive(role, targets)) continue;
        const wasSelected = initial.has(role.roleId);
        const isSelected = selected.has(role.roleId);
        if (!needsWrite(role, targets, isSelected, wasSelected)) continue;
        const refs = applySelection(role, targets, isSelected);
        try {
          await chatApi.updateRole(role.roleId, role.revision, { resources: refs });
          mutated = true;
        } catch (updateError) {
          if (!isRevisionConflict(updateError)) throw updateError;
          const latest = await chatApi.getRole(role.roleId);
          if (!roleCanReceive(latest, targets)) continue;
          await chatApi.updateRole(latest.roleId, latest.revision, {
            resources: applySelection(latest, targets, isSelected)
          });
          mutated = true;
        }
      }
      onAssigned();
      onClose();
    } catch (saveError) {
      if (mutated) onAssigned();
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={title}
      description="勾选后保存即可挂载该资源的最新内容；取消勾选会解除挂载。"
      onClose={busy ? () => undefined : onClose}
      busy={busy}
      className="assign-resource-dialog"
      footer={
        <>
          <button type="button" className="quiet-button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="primary-button" onClick={() => void save()} disabled={busy}>
            {busy ? '正在保存…' : '保存分配'}
          </button>
        </>
      }
    >
      <label className="config-search assign-resource-dialog__search">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label="搜索智能体"
          placeholder="搜索智能体名称或简介…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </label>
      {error !== null ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {visible.length === 0 ? (
        <p className="config-muted-block" role="status">
          {eligibleRoles.length > 0
            ? `没有智能体匹配“${search.trim()}”。`
            : '还没有可分配的智能体。'}
        </p>
      ) : (
        <ul className="assign-resource-dialog__list">
          {visible.map((role) => {
            const checked = selected.has(role.roleId);
            return (
              <li key={role.roleId}>
                <label className="assign-resource-dialog__row">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={() => toggle(role.roleId)}
                  />
                  <ActorAvatar
                    name={role.name}
                    {...(role.avatar === undefined ? {} : { avatar: role.avatar })}
                    size={28}
                  />
                  <span className="assign-resource-dialog__body">
                    <strong>{role.name || '未命名智能体'}</strong>
                    <span>{role.description || '没有简介'}</span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}
