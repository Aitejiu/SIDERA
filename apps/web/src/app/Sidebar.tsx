import {
  Bot,
  Boxes,
  ChevronDown,
  KeyRound,
  MessageSquare,
  Settings,
  SlidersHorizontal,
  Terminal,
  TerminalSquare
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
  readonly onOpenChats: () => void;
  readonly onOpenRoles: () => void;
  readonly onOpenSkills: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenTerminals: () => void;
  readonly onOpenRuntimeConfigs: () => void;
  readonly onOpenConnections: () => void;
}

function rowClass(active: boolean): string {
  return `nav-row${active ? ' is-active' : ''}`;
}

export function Sidebar({
  active,
  onOpenChats,
  onOpenRoles,
  onOpenSkills,
  onOpenRuntimes,
  onOpenTerminals,
  onOpenRuntimeConfigs,
  onOpenConnections
}: SidebarProps) {
  return (
    <aside className="app-sidebar" aria-label="主导航">
      <div className="brand-block">
        <span className="brand-avatar" aria-hidden="true">A</span>
        <div className="brand-copy">
          <strong>Agent Workbench</strong>
          <span>本地工作台</span>
        </div>
        <ChevronDown size={15} aria-hidden="true" className="brand-chevron" />
      </div>

      <nav className="sidebar-nav" aria-label="工作台导航">
        <button
          type="button"
          className={rowClass(active === 'chats')}
          aria-current={active === 'chats' ? 'page' : undefined}
          onClick={onOpenChats}
        >
          <MessageSquare size={17} aria-hidden="true" />
          <span>聊天</span>
        </button>

        <p className="nav-group-label">AI 团队</p>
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
          className={rowClass(active === 'skills')}
          aria-current={active === 'skills' ? 'page' : undefined}
          onClick={onOpenSkills}
        >
          <Boxes size={17} aria-hidden="true" />
          <span>Skills</span>
        </button>
        <button
          type="button"
          className={rowClass(active === 'runtimes')}
          aria-current={active === 'runtimes' ? 'page' : undefined}
          onClick={onOpenRuntimes}
        >
          <Terminal size={17} aria-hidden="true" />
          <span>运行时</span>
        </button>
        <button
          type="button"
          className={rowClass(active === 'terminals')}
          aria-current={active === 'terminals' ? 'page' : undefined}
          onClick={onOpenTerminals}
        >
          <TerminalSquare size={17} aria-hidden="true" />
          <span>交互终端</span>
        </button>

        <p className="nav-group-label">设置</p>
        <button
          type="button"
          className={rowClass(active === 'connections')}
          aria-current={active === 'connections' ? 'page' : undefined}
          onClick={onOpenConnections}
        >
          <KeyRound size={17} aria-hidden="true" />
          <span>连接</span>
        </button>
        <button
          type="button"
          className={rowClass(active === 'runtime-configs')}
          aria-current={active === 'runtime-configs' ? 'page' : undefined}
          onClick={onOpenRuntimeConfigs}
        >
          <SlidersHorizontal size={17} aria-hidden="true" />
          <span>运行配置</span>
        </button>
      </nav>

      <div className="sidebar-footer">
        <button type="button" className="nav-row" disabled title="全局设置尚未开放" aria-label="全局设置，尚未开放">
          <Settings size={17} aria-hidden="true" />
          <span>全局设置</span>
          <span className="nav-soon">即将</span>
        </button>
        <p className="sidebar-note">仅监听本机回环地址</p>
      </div>
    </aside>
  );
}
