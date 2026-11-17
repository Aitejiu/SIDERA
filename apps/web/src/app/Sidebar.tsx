import {
  Bot,
  Boxes,
  ChevronDown,
  MessageSquare,
  Settings,
  Terminal
} from 'lucide-react';

interface SidebarProps {
  readonly onOpenChats: () => void;
}

export function Sidebar({ onOpenChats }: SidebarProps) {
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
        <button type="button" className="nav-row is-active" onClick={onOpenChats}>
          <MessageSquare size={17} aria-hidden="true" />
          <span>聊天</span>
        </button>

        <p className="nav-group-label">AI 团队</p>
        <button type="button" className="nav-row" disabled title="智能体配置将在 W07 开放" aria-label="智能体，尚未开放">
          <Bot size={17} aria-hidden="true" />
          <span>智能体</span>
          <span className="nav-soon">即将</span>
        </button>
        <button type="button" className="nav-row" disabled title="Skills 管理尚未开放" aria-label="Skills，尚未开放">
          <Boxes size={17} aria-hidden="true" />
          <span>Skills</span>
          <span className="nav-soon">即将</span>
        </button>
        <button type="button" className="nav-row" disabled title="运行时页面尚未开放；当前聊天已连接本机 Runtime" aria-label="运行时，尚未开放">
          <Terminal size={17} aria-hidden="true" />
          <span>运行时</span>
          <span className="nav-soon">即将</span>
        </button>
      </nav>

      <div className="sidebar-footer">
        <button type="button" className="nav-row" disabled title="设置页将在 W07 开放" aria-label="设置，尚未开放">
          <Settings size={17} aria-hidden="true" />
          <span>设置</span>
        </button>
        <p className="sidebar-note">仅监听本机回环地址</p>
      </div>
    </aside>
  );
}
