import * as React from 'react';
import { Blocks, Cable, MessageSquare, Play } from 'lucide-react';
import { formatTime } from '../../shared/format';
import type { AgentProfile } from '../../shared/types';
import { RuntimeBadge } from '../../shared/ui';

export interface RoleRecentSidebarProps {
  readonly role: AgentProfile | null;
  readonly skillLabels: ReadonlyMap<string, string>;
  readonly draftSkillSlugs: readonly string[];
  readonly draftMcpNames: readonly string[];
  readonly onOpenChat: (chatId: string) => void;
  readonly onStartChat: (roleId: string) => void;
}

export function RoleRecentSidebar(props: RoleRecentSidebarProps): React.ReactElement {
  const recentChats = props.role?.recentChats ?? [];
  const roleId = props.role?.id ?? null;

  return (
    <aside className="role-recent-sidebar" aria-label="角色最近对话与已挂载资源">
      <div className="card role-side-card">
        <div className="row between wrap">
          <div className="card-title">
            <MessageSquare size={14} aria-hidden="true" />
            最近对话
          </div>
          {roleId ? (
            <button
              type="button"
              className="btn subtle sm"
              onClick={() => props.onStartChat(roleId)}
            >
              <Play size={12} aria-hidden="true" />
              发起对话
            </button>
          ) : null}
        </div>
        {recentChats.length === 0 ? (
          <span className="small muted">
            {roleId ? '该角色暂无关联对话，可点击「发起对话」发起新会话。' : '保存角色后可查看关联对话。'}
          </span>
        ) : (
          <div className="role-recent-list">
            {recentChats.map((chat) => (
              <button
                key={chat.chatId}
                type="button"
                className="role-recent-item"
                onClick={() => props.onOpenChat(chat.chatId)}
              >
                <span className="role-recent-title">
                  <span className="truncate">{chat.title || '未命名对话'}</span>
                  {chat.running ? <span className="chip accent">运行中</span> : null}
                </span>
                <span className="row wrap small muted">
                  <RuntimeBadge runtimeId={chat.runtimeId} />
                  <span>{formatTime(chat.updatedAt)}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="row wrap small muted" aria-label="已挂载技能 / MCP">
        <span>已挂载技能 / MCP 概览</span>
      </div>
      <div className="card role-side-card">
        <div className="card-title">
          <Blocks size={14} aria-hidden="true" />
          已挂载技能 ({props.draftSkillSlugs.length})
        </div>
        {props.draftSkillSlugs.length === 0 ? (
          <span className="small muted">尚未挂载技能，可在左侧「技能库」勾选。</span>
        ) : (
          <div className="row wrap">
            {props.draftSkillSlugs.map((slug) => (
              <span className="chip" key={slug}>
                {props.skillLabels.get(slug) ?? slug}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card role-side-card">
        <div className="card-title">
          <Cable size={14} aria-hidden="true" />
          已挂载 MCP ({props.draftMcpNames.length})
        </div>
        {props.draftMcpNames.length === 0 ? (
          <span className="small muted">尚未挂载 MCP 服务，可在「连接」面板登记。</span>
        ) : (
          <div className="row wrap">
            {props.draftMcpNames.map((name) => (
              <span className="chip" key={name}>
                {name}
              </span>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
