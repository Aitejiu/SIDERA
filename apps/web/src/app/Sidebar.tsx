import {
  Bot,
  Boxes,
  Cpu,
  KeyRound,
  MessageSquare,
  Plus
} from 'lucide-react';

export type SidebarSection =
  | 'chats'
  | 'roles'
  | 'skills'
  | 'runtimes'
  | 'terminals'
  | 'runtime-configs'
  | 'connections'
  | 'none';

interface SidebarProps {
  readonly active: SidebarSection;
  readonly onNewChat?: () => void;
  readonly onOpenChats: () => void;
  readonly onOpenRoles: () => void;
  readonly onOpenSkills: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenConnections: () => void;
}

function rowClass(active: boolean): string {
  return `nav-row${active ? ' is-active' : ''}`;
}

export function Sidebar({
  active,
  onNewChat,
  onOpenChats,
  onOpenRoles,
  onOpenSkills,
  onOpenRuntimes,
  onOpenConnections
}: SidebarProps) {
  const chatsActive = active === 'chats' || active === 'terminals';
  const runtimesActive = active === 'runtimes' || active === 'runtime-configs';

  return (
    <aside className="app-sidebar" aria-label="主导航">
      <div className="sidebar-brand">
        <span className="sidebar-brand__mark" aria-hidden="true">AW</span>
        <div className="sidebar-brand__text">
          <strong className="sidebar-brand__name">Agent Workbench</strong>
          <span className="sidebar-brand__status">
            <span className="sidebar-brand__dot" aria-hidden="true" />
            本机引擎在线
          </span>
        </div>
      </div>

      {onNewChat ? (
        <button
          type="button"
          className="sidebar-new-chat"
          onClick={onNewChat}
        >
          <Plus size={15} aria-hidden="true" />
          <span>新建对话</span>
        </button>
      ) : null}

      <nav className="sidebar-nav" aria-label="工作台导航">
        <button
          type="button"
          className={rowClass(chatsActive)}
          aria-current={chatsActive ? 'page' : undefined}
          onClick={onOpenChats}
        >
          <MessageSquare size={17} aria-hidden="true" />
          <span>对话</span>
        </button>

        <button
          type="button"
          className={rowClass(active === 'roles')}
          aria-current={active === 'roles' ? 'page' : undefined}
          onClick={onOpenRoles}
        >
          <Bot size={17} aria-hidden="true" />
          <span>智能体</span>
        </button>

        <button
          type="button"
          className={rowClass(runtimesActive)}
          aria-current={runtimesActive ? 'page' : undefined}
          onClick={onOpenRuntimes}
        >
          <Cpu size={17} aria-hidden="true" />
          <span>运行时</span>
        </button>

        <button
          type="button"
          className={rowClass(active === 'connections')}
          aria-current={active === 'connections' ? 'page' : undefined}
          onClick={onOpenConnections}
        >
          <KeyRound size={17} aria-hidden="true" />
          <span>连接与凭据</span>
        </button>

        <button
          type="button"
          className={rowClass(active === 'skills')}
          aria-current={active === 'skills' ? 'page' : undefined}
          onClick={onOpenSkills}
        >
          <Boxes size={17} aria-hidden="true" />
          <span>技能库</span>
        </button>
      </nav>

      <div className="sidebar-footer">
        <p className="sidebar-note">仅监听本机回环地址</p>
      </div>
    </aside>
  );
}
