import * as React from 'react';
import { Plus, ShieldCheck, Sparkles } from 'lucide-react';
import type { AgentProfile } from '../../shared/types';
import { Avatar, EmptyState, SearchBox, Spinner } from '../../shared/ui';
import { AssetInstanceBar } from '../../shared/federation/AssetInstanceBar';

export interface RolesShelfProps {
  readonly roles: readonly AgentProfile[];
  readonly loading: boolean;
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly selectedId: string | null;
  readonly isNew: boolean;
  readonly showEphemeral: boolean;
  readonly onToggleEphemeral: () => void;
  readonly onSelect: (role: AgentProfile) => void;
  readonly onNew: () => void;
  readonly onPromote: (role: AgentProfile) => void;
  readonly promotingId: string | null;
}

function isEphemeralRole(role: AgentProfile): boolean {
  return role.ephemeral !== undefined && role.ephemeral !== null;
}

export function RolesShelf(props: RolesShelfProps): React.ReactElement {
  const keyword = props.query.trim().toLowerCase();
  const filtered = React.useMemo(() => {
    if (!keyword) return props.roles;
    return props.roles.filter(
      (role) =>
        role.id.toLowerCase().includes(keyword) ||
        role.name.toLowerCase().includes(keyword) ||
        role.description.toLowerCase().includes(keyword)
    );
  }, [props.roles, keyword]);
  const permanentRoles = filtered.filter((role) => !isEphemeralRole(role));
  const ephemeralRoles = filtered.filter((role) => isEphemeralRole(role));
  const visibleRoles = props.showEphemeral
    ? [...permanentRoles, ...ephemeralRoles]
    : permanentRoles;

  return (
    <aside className="panel-shelf">
      <div className="shelf-head">
        <div className="shelf-title-row">
          <h1>智能体角色</h1>
          <button type="button" className="btn primary sm" onClick={props.onNew}>
            <Plus size={14} aria-hidden="true" />
            新建角色
          </button>
        </div>
        <SearchBox
          value={props.query}
          onChange={props.onQueryChange}
          placeholder="搜索角色 ID / 名称"
          ariaLabel="搜索角色"
        />
      </div>
      <div className="shelf-list">
        {props.loading ? (
          <Spinner label="读取角色配置…" />
        ) : (
          <>
            {visibleRoles.length === 0 ? (
              <EmptyState title="没有匹配的角色" hint="调整搜索关键词，或新建一个智能体角色。" />
            ) : (
              visibleRoles.map((role) => {
                const ephemeral = isEphemeralRole(role);
                const active = !props.isNew && props.selectedId === role.id;
                const mainButton = (
                  <button
                    key={ephemeral ? undefined : role.id}
                    type="button"
                    className={`shelf-item ${active ? 'active' : ''}`}
                    onClick={() => props.onSelect(role)}
                  >
                    <Avatar avatar={role.avatar} name={role.name} size={34} />
                    <span className="shelf-item-main">
                      <span className="shelf-item-title">
                        <span>{role.name}</span>
                        {role.permissions?.mode === 'read-only' ? (
                          <span className="chip ok">
                            <ShieldCheck size={11} aria-hidden="true" />
                            只读
                          </span>
                        ) : null}
                        {role.studioAuthority ? (
                          <span className="chip accent" title="拥有管理工作台与编排角色权限">
                            <Sparkles size={11} aria-hidden="true" />
                            总管权限
                          </span>
                        ) : null}
                        {ephemeral ? <span className="chip warn">临时补位</span> : null}
                      </span>
                      <AssetInstanceBar kind="role" id={role.id} compact />
                      <span className="small muted truncate">{role.id}</span>
                      <span className="small muted truncate">{role.description}</span>
                    </span>
                  </button>
                );
                if (!ephemeral) return mainButton;
                return (
                  <div className="role-shelf-ephemeral" key={role.id}>
                    {mainButton}
                    <button
                      type="button"
                      className="btn subtle sm"
                      disabled={props.promotingId === role.id}
                      onClick={() => props.onPromote(role)}
                    >
                      {props.promotingId === role.id ? '转换中…' : '转为常驻'}
                    </button>
                  </div>
                );
              })
            )}
            {ephemeralRoles.length > 0 ? (
              <button
                type="button"
                className="btn ghost sm role-ephemeral-toggle"
                onClick={props.onToggleEphemeral}
              >
                {props.showEphemeral
                  ? `隐藏临时补位角色 (${ephemeralRoles.length})`
                  : `显示临时补位角色 (${ephemeralRoles.length})`}
              </button>
            ) : null}
          </>
        )}
      </div>
    </aside>
  );
}
