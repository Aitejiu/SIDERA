import * as React from 'react';
import {
  GitBranch,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Square,
  Trash2
} from 'lucide-react';
import {
  useContextMenuTarget,
  type ContextMenuItem
} from '../../shared/context-menu';
import { MachineRangeFilter } from '../../shared/federation/MachineRangeFilter';
import { useFederation } from '../../shared/federation/FederationContext';
import { matchPinyin } from '../../shared/pinyin-match';
import { shortPath } from '../../shared/format';
import type { ChatSummary } from '../../shared/types';
import { EmptyState, RuntimeBadge, SearchBox, Spinner } from '../../shared/ui';
import { ChatSidebarRow } from './ChatSidebarRow';

export interface ChatSidebarProps {
  readonly chats: readonly ChatSummary[];
  readonly loading: boolean;
  readonly selectedId: string | null;
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly onNewChat: () => void;
  readonly onSelect: (chat: ChatSummary) => void;
  readonly onTogglePin: (chat: ChatSummary) => void;
  readonly onToggleArchive: (chat: ChatSummary) => void;
  readonly onInterrupt: (chat: ChatSummary) => void;
  readonly onDelete: (chat: ChatSummary) => void;
  readonly onRename: (chat: ChatSummary, title: string) => Promise<void> | void;
  readonly onMarkUnread: (chat: ChatSummary) => void;
}

function chatProjectKey(chat: ChatSummary): string | null {
  if (chat.unbound === true) return null;
  const cwd = typeof chat.cwd === 'string' ? chat.cwd : '';
  if (chat.repoRoot && chat.repoRoot.trim().length > 0) return chat.repoRoot;
  if (cwd.trim().length > 0) return cwd;
  return null;
}

function projectLabel(projectPath: string): string {
  const cleaned = projectPath.replace(/\/+$/, '');
  const base = cleaned.split('/').pop();
  return base && base.length > 0 ? base : cleaned;
}

export function ChatSidebar(props: ChatSidebarProps): React.ReactElement {
  const federation = useFederation();
  const [machineFilter, setMachineFilter] = React.useState<string | null>(null);
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState('');
  const [collapsedParents, setCollapsedParents] = React.useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [archivedOpen, setArchivedOpen] = React.useState(false);

  React.useEffect(() => {
    if (renamingId && !props.chats.some((chat) => chat.id === renamingId)) {
      setRenamingId(null);
      setRenameDraft('');
    }
  }, [renamingId, props.chats]);

  const selfMachineId = federation.status?.selfMachineId ?? null;
  const machineIdOf = (chat: ChatSummary): string =>
    chat.machineId ?? selfMachineId ?? 'self';
  const keyword = props.query.trim();
  const scopedChats = React.useMemo(
    () =>
      props.chats.filter(
        (chat) => machineFilter === null || machineIdOf(chat) === machineFilter
      ),
    [props.chats, machineFilter, selfMachineId]
  );
  const filteredChats = React.useMemo(
    () =>
      scopedChats.filter((chat) =>
        matchPinyin(
          `${chat.title} ${chat.runtimeId} ${typeof chat.cwd === 'string' ? chat.cwd : ''} ${
            chat.branch ?? ''
          } ${chat.model ?? ''} ${chat.machineLabel ?? ''}`,
          keyword
        )
      ),
    [scopedChats, keyword]
  );

  const startRename = (chat: ChatSummary): void => {
    setRenamingId(chat.id);
    setRenameDraft(chat.title);
  };

  const commitRename = (chat: ChatSummary): void => {
    const nextTitle = renameDraft.trim();
    setRenamingId(null);
    setRenameDraft('');
    if (nextTitle.length > 0 && nextTitle !== chat.title) {
      void Promise.resolve(props.onRename(chat, nextTitle));
    }
  };

  const renderRow = (chat: ChatSummary, depth = 0, hasChildren = false): React.ReactElement => (
    <ChatSidebarRow
      key={chat.id}
      chat={chat}
      selected={props.selectedId === chat.id}
      depth={depth}
      hasChildren={hasChildren}
      collapsed={collapsedParents.has(chat.id)}
      onToggleCollapse={() =>
        setCollapsedParents((previous) => {
          const next = new Set(previous);
          if (next.has(chat.id)) next.delete(chat.id);
          else next.add(chat.id);
          return next;
        })
      }
      renaming={renamingId === chat.id}
      renameDraft={renameDraft}
      onRenameDraftChange={setRenameDraft}
      onStartRename={() => startRename(chat)}
      onCommitRename={() => commitRename(chat)}
      onCancelRename={() => {
        setRenamingId(null);
        setRenameDraft('');
      }}
      onSelect={props.onSelect}
      onTogglePin={props.onTogglePin}
      onToggleArchive={props.onToggleArchive}
      onInterrupt={props.onInterrupt}
      onDelete={props.onDelete}
      onMarkUnread={props.onMarkUnread}
      onRename={props.onRename}
    />
  );

  const renderProjectGroup = (projectPath: string, chats: ChatSummary[]): React.ReactElement => {
    const ids = new Set(chats.map((chat) => chat.id));
    const roots = chats.filter(
      (chat) => !chat.parentChatId || !ids.has(chat.parentChatId)
    );
    const childrenByParent = new Map<string, ChatSummary[]>();
    for (const chat of chats) {
      if (chat.parentChatId && ids.has(chat.parentChatId)) {
        const list = childrenByParent.get(chat.parentChatId) ?? [];
        list.push(chat);
        childrenByParent.set(chat.parentChatId, list);
      }
    }
    const orderedRoots = [...roots].sort((a, b) => {
      if (a.branch && !b.branch) return -1;
      if (!a.branch && b.branch) return 1;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
    return (
      <div className="chat-sidebar-group" key={projectPath} data-project={projectPath}>
        <div className="sidebar-group-title" title={projectPath}>
          <span aria-hidden="true">📁</span>
          <span className="truncate">{projectLabel(projectPath)}</span>
          {federation.isFederated && chats[0]?.machineLabel ? (
            <span className="chip small">{chats[0].machineLabel}</span>
          ) : null}
          <span className="small muted">{chats.length}</span>
        </div>
        {orderedRoots.map((root) => {
          const children = childrenByParent.get(root.id) ?? [];
          const collapsed = collapsedParents.has(root.id);
          return (
            <React.Fragment key={root.id}>
              {renderRow(root, 0, children.length > 0)}
              {!collapsed ? children.map((child) => renderRow(child, 1, false)) : null}
            </React.Fragment>
          );
        })}
      </div>
    );
  };

  const renderBody = (chatsForScope: readonly ChatSummary[]): React.ReactElement => {
    const pinned = chatsForScope.filter((chat) => chat.pinned && !chat.archived);
    const active = chatsForScope.filter((chat) => !chat.pinned && !chat.archived);
    const archived = chatsForScope.filter((chat) => chat.archived);
    const dailyChats = active.filter((chat) => chatProjectKey(chat) === null);
    const projectGroups = new Map<string, ChatSummary[]>();
    for (const chat of active) {
      const key = chatProjectKey(chat);
      if (key === null) continue;
      const list = projectGroups.get(key) ?? [];
      list.push(chat);
      projectGroups.set(key, list);
    }
    return (
      <>
        {pinned.length > 0 ? (
          <div className="chat-sidebar-group" data-group="pinned">
            <div className="sidebar-group-title">
              <span aria-hidden="true">📌</span>
              <span>置顶</span>
              <span className="small muted">{pinned.length}</span>
            </div>
            {pinned.map((chat) => renderRow(chat))}
          </div>
        ) : null}
        {projectGroups.size > 0 ? (
          <div data-group="projects">
            {[...projectGroups.entries()].map(([projectPath, chats]) =>
              renderProjectGroup(projectPath, chats)
            )}
          </div>
        ) : null}
        {dailyChats.length > 0 ? (
          <div className="chat-sidebar-group" data-group="daily">
            <div className="sidebar-group-title">
              <span aria-hidden="true">📁</span>
              <span>日常对话</span>
              <span className="small muted">{dailyChats.length}</span>
            </div>
            {dailyChats.map((chat) => renderRow(chat))}
          </div>
        ) : null}
        {archived.length > 0 ? (
          <div className="chat-sidebar-archive" data-group="archived">
            <button
              type="button"
              className="sidebar-archive-toggle"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((previous) => !previous)}
            >
              <span aria-hidden="true">📥</span>
              <span>已归档 · {archived.length}</span>
              <span className="small muted">{archivedOpen ? '收起' : '展开'}</span>
            </button>
            {archivedOpen ? (
              <div className="col" aria-label="已归档对话回收站">
                {archived.map((chat) => renderRow(chat))}
              </div>
            ) : null}
          </div>
        ) : null}
      </>
    );
  };

  const machineGroups = React.useMemo(() => {
    const map = new Map<
      string,
      { readonly machineId: string; readonly label: string; readonly online: boolean; readonly chats: ChatSummary[] }
    >();
    for (const machine of federation.machines) {
      map.set(machine.machineId, {
        machineId: machine.machineId,
        label: machine.alias ?? machine.label,
        online: machine.online,
        chats: []
      });
    }
    for (const chat of filteredChats) {
      const machineId = machineIdOf(chat);
      const existing = map.get(machineId);
      if (existing) existing.chats.push(chat);
      else
        map.set(machineId, {
          machineId,
          label: chat.machineLabel ?? machineId,
          online: !chat.isSnapshot,
          chats: [chat]
        });
    }
    return [...map.values()];
  }, [federation.machines, filteredChats, selfMachineId]);

  const empty = filteredChats.length === 0 && !federation.isFederated;

  return (
    <aside className="panel-shelf chat-sidebar" aria-label="对话侧栏">
      <div className="shelf-head">
        <div className="shelf-title-row">
          <h1>对话</h1>
          <button type="button" className="btn primary sm" onClick={props.onNewChat}>
            <Plus size={13} aria-hidden="true" />
            新建对话
          </button>
        </div>
        <SearchBox
          value={props.query}
          onChange={props.onQueryChange}
          placeholder="搜索会话 / 项目 / 分支（支持拼音）"
          ariaLabel="搜索对话"
        />
        <MachineRangeFilter value={machineFilter} onChange={setMachineFilter} />
      </div>
      <div className="shelf-list">
        {props.loading ? (
          <Spinner label="读取对话列表…" />
        ) : empty ? (
          <EmptyState
            title="暂无对话"
            hint="点击「新建对话」直接开始，冷启动不会预先创建空会话。"
          />
        ) : filteredChats.length === 0 && keyword.length > 0 ? (
          <EmptyState title="没有匹配的会话" hint="试试汉字、全拼或首字母搜索。" />
        ) : federation.isFederated && machineFilter === null ? (
          <div className="chat-machine-groups">
            {machineGroups.map((group) => (
              <section
                key={group.machineId}
                className="chat-machine-group"
                data-machine-group={group.machineId}
                aria-label={`机器 ${group.label}`}
              >
                <div className="sidebar-group-title machine-group-title">
                  <span aria-hidden="true">🖥️</span>
                  <span className="truncate">{group.label}</span>
                  <span className={`chip small ${group.online ? '' : 'warn'}`}>
                    {group.online ? '在线' : '离线快照'}
                  </span>
                  <span className="small muted">{group.chats.length}</span>
                </div>
                {group.chats.length > 0 ? (
                  renderBody(group.chats)
                ) : (
                  <span className="small muted">该机器暂无会话</span>
                )}
              </section>
            ))}
          </div>
        ) : (
          renderBody(filteredChats)
        )}
      </div>
    </aside>
  );
}
