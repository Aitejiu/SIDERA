import { UserPlus } from 'lucide-react';

import type { ResourceSummary, RoleSummary } from '../chat/types.js';
import { ActorAvatar } from './ActorAvatar.js';

function agentsUsingResource(
  resource: ResourceSummary,
  roles: readonly RoleSummary[]
): readonly RoleSummary[] {
  return roles.filter(
    (role) =>
      !role.archived &&
      role.resources.some((ref) => ref.resourceId === resource.resourceId)
  );
}

interface UsedByAgentsPillProps {
  readonly resource: ResourceSummary;
  readonly roles: readonly RoleSummary[];
  readonly onAssign?: () => void;
}

/**
 * Compact reverse lookup for a shared Skill/MCP: which agents mount it, and a
 * one-click entry to the assignment dialog. The pill stops click propagation so
 * it can live inside a clickable list row.
 */
export function UsedByAgentsPill({
  resource,
  roles,
  onAssign
}: UsedByAgentsPillProps) {
  const agents = agentsUsingResource(resource, roles);

  if (agents.length === 0) {
    if (onAssign === undefined) {
      return <span className="used-by-agents-pill used-by-agents-pill--empty">未分配</span>;
    }
    return (
      <button
        type="button"
        className="used-by-agents-pill used-by-agents-pill--empty"
        title={`把「${resource.name}」分配给智能体`}
        onClick={(event) => {
          event.stopPropagation();
          onAssign();
        }}
      >
        <UserPlus size={12} aria-hidden="true" />
        <span>+ 分配智能体</span>
      </button>
    );
  }

  const visible = agents.slice(0, 3);
  const extra = agents.length - visible.length;
  const label = `${agents.length} 个智能体`;
  const title = `正在使用「${resource.name}」：${agents
    .map((agent) => agent.name || '未命名智能体')
    .join('、')}`;

  const content = (
    <>
      <span className="used-by-agents-pill__stack" aria-hidden="true">
        {visible.map((agent) => (
          <span key={agent.roleId} className="used-by-agents-pill__avatar">
            <ActorAvatar
              name={agent.name}
              {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })}
              size={20}
            />
          </span>
        ))}
        {extra > 0 ? (
          <span className="used-by-agents-pill__extra">+{extra}</span>
        ) : null}
      </span>
      <span className="used-by-agents-pill__label">{label}</span>
    </>
  );

  if (onAssign === undefined) {
    return (
      <span className="used-by-agents-pill" title={title}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="used-by-agents-pill"
      title={title}
      aria-label={`${label}使用「${resource.name}」，打开分配`}
      onClick={(event) => {
        event.stopPropagation();
        onAssign();
      }}
    >
      {content}
    </button>
  );
}
