import type { ResourceRef, RoleSummary } from '../chat/types.js';
import { ApiError, chatApi } from '../../shared/api/client.js';
import { ActorAvatar } from './ActorAvatar.js';

export interface MountFailure {
  readonly roleId: string;
  readonly name: string;
  readonly message: string;
}

export interface MountResult {
  readonly mounted: number;
  readonly failures: readonly MountFailure[];
}

function withResource(
  role: RoleSummary,
  ref: ResourceRef
): readonly ResourceRef[] {
  const next = role.resources.filter((item) => item.resourceId !== ref.resourceId);
  next.push({ resourceId: ref.resourceId, revision: ref.revision });
  return next;
}

function isRevisionConflict(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.reasonCode === 'revision_conflict' || error.status === 409)
  );
}

/**
 * Mount one resource revision to selected roles. Existing refs for the same
 * resource are replaced; a 409 reads the latest role and retries once. Partial
 * failures are returned instead of rolling back the already-created resource.
 */
export async function mountResourceToRoles(
  ref: ResourceRef,
  targetRoleIds: readonly string[],
  roles: readonly RoleSummary[]
): Promise<MountResult> {
  const unique = [...new Set(targetRoleIds)];
  let mounted = 0;
  const failures: MountFailure[] = [];
  for (const roleId of unique) {
    const known = roles.find((role) => role.roleId === roleId);
    if (known === undefined || known.archived) {
      failures.push({
        roleId,
        name: known?.name ?? roleId.slice(0, 8),
        message: '智能体不存在或已归档'
      });
      continue;
    }
    try {
      await chatApi.updateRole(roleId, known.revision, {
        resources: withResource(known, ref)
      });
      mounted += 1;
      continue;
    } catch (error) {
      if (!isRevisionConflict(error)) {
        failures.push({
          roleId,
          name: known.name,
          message: error instanceof Error ? error.message : String(error)
        });
        continue;
      }
    }
    try {
      const latest = await chatApi.getRole(roleId);
      if (latest.archived) {
        failures.push({ roleId, name: latest.name, message: '智能体已归档' });
        continue;
      }
      await chatApi.updateRole(latest.roleId, latest.revision, {
        resources: withResource(latest, ref)
      });
      mounted += 1;
    } catch (error) {
      failures.push({
        roleId,
        name: known.name,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return { mounted, failures };
}

export function mountFailureMessage(result: MountResult): string | null {
  if (result.failures.length === 0) return null;
  const names = result.failures.map((failure) => failure.name).join('、');
  return `资源已创建，但部分智能体未能挂载：${names}。可稍后在智能体中重新勾选。`;
}

export interface MountToAgentsPickerProps {
  readonly roles: readonly RoleSummary[];
  readonly selected: ReadonlySet<string>;
  readonly onChange: (next: ReadonlySet<string>) => void;
  readonly disabled?: boolean;
  readonly label?: string;
}

export function MountToAgentsPicker({
  roles,
  selected,
  onChange,
  disabled = false,
  label = '同时挂载到智能体（可选）'
}: MountToAgentsPickerProps) {
  const active = roles.filter((role) => !role.archived);
  if (active.length === 0) {
    return <p className="config-muted-block">暂无可挂载的智能体。</p>;
  }
  return (
    <fieldset className="mount-to-agents" disabled={disabled}>
      <legend>{label}</legend>
      <div className="mount-to-agents__pills">
        {active.map((role) => {
          const checked = selected.has(role.roleId);
          return (
            <button
              key={role.roleId}
              type="button"
              className={`mount-to-agents__pill${checked ? ' is-selected' : ''}`}
              aria-pressed={checked}
              disabled={disabled}
              onClick={() => {
                const next = new Set(selected);
                if (next.has(role.roleId)) next.delete(role.roleId);
                else next.add(role.roleId);
                onChange(next);
              }}
            >
              <ActorAvatar name={role.name} avatar={role.avatar} size={16} />
              <span>{role.name || '未命名智能体'}</span>
              {checked ? <span aria-hidden="true">✓</span> : null}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}
