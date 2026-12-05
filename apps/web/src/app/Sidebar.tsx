import type { RefObject } from 'react';
import {
  Bot,
  Boxes,
  Cpu,
  KeyRound,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  SlidersHorizontal
} from 'lucide-react';

export type SidebarSection =
  | 'chats'
  | 'roles'
  | 'skills'
  | 'runtimes'
  | 'runtime-configs'
  | 'terminals'
  | 'connections'
  | 'none';

export interface SidebarProps {
  readonly active: SidebarSection;
  readonly collapsed?: boolean;
  readonly onToggleCollapsed?: () => void;
  readonly onOpenChats: () => void;
  readonly onOpenRoles: () => void;
  readonly onOpenSkills: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenConnections: () => void;
  readonly onToggleAppearance?: () => void;
  readonly appearanceOpen?: boolean;
  readonly appearanceButtonRef?: RefObject<HTMLButtonElement | null>;
}

interface PrimaryNavItem {
  readonly key: string;
  readonly label: string;
  readonly active: boolean;
  readonly onClick: () => void;
  readonly icon: typeof MessageSquare;
}

export function Sidebar({
  active,
  collapsed = false,
  onToggleCollapsed,
  onOpenChats,
  onOpenRoles,
  onOpenSkills,
  onOpenRuntimes,
  onOpenConnections,
  onToggleAppearance,
  appearanceOpen = false,
  appearanceButtonRef
}: SidebarProps) {
  const chatsActive = active === 'chats' || active === 'terminals' || active === 'none';
  const runtimesActive = active === 'runtimes' || active === 'runtime-configs';

  const navItems: readonly PrimaryNavItem[] = [
    {
      key: 'chats',
      label: '对话',
      active: chatsActive,
      onClick: onOpenChats,
      icon: MessageSquare
    },
    {
      key: 'roles',
      label: '智能体',
      active: active === 'roles',
      onClick: onOpenRoles,
      icon: Bot
    },
    {
      key: 'runtimes',
      label: '运行时',
      active: runtimesActive,
      onClick: onOpenRuntimes,
      icon: Cpu
    },
    {
      key: 'connections',
      label: '连接与凭据',
      active: active === 'connections',
      onClick: onOpenConnections,
      icon: KeyRound
    },
    {
      key: 'skills',
      label: '技能库',
      active: active === 'skills',
      onClick: onOpenSkills,
      icon: Boxes
    }
  ];

  return (
    <aside
      id="global-sidebar"
      className={`global-sidebar${collapsed ? ' is-collapsed' : ''}`}
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-label="主导航栏"
    >
      <div className="global-sidebar__header">
        {!collapsed ? (
          <div className="global-sidebar__brand">
            <span className="global-sidebar__mark" aria-hidden="true">
              AW
            </span>
            <div className="global-sidebar__brand-text">
              <strong className="global-sidebar__name">Agent Workbench</strong>
              <span className="global-sidebar__status">本地工作台</span>
            </div>
          </div>
        ) : null}
        {onToggleCollapsed ? (
          <button
            type="button"
            className="global-sidebar__toggle"
            aria-label={collapsed ? '展开主导航' : '收起主导航'}
            aria-expanded={!collapsed}
            title={collapsed ? '展开主导航' : '收起主导航'}
            onClick={onToggleCollapsed}
          >
            {collapsed ? (
              <PanelLeftOpen size={15} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={15} aria-hidden="true" />
            )}
          </button>
        ) : collapsed ? (
          <span className="global-sidebar__mark" aria-hidden="true">
            AW
          </span>
        ) : null}
      </div>

      <nav className="global-sidebar__nav" aria-label="主导航">
        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.key}
              type="button"
              className={`global-sidebar__item${item.active ? ' is-active' : ''}`}
              aria-label={item.label}
              aria-current={item.active ? 'page' : undefined}
              title={item.label}
              onClick={item.onClick}
            >
              <Icon size={16} aria-hidden="true" />
              {!collapsed ? <span>{item.label}</span> : null}
            </button>
          );
        })}
      </nav>

      <footer className="global-sidebar__footer">
        {onToggleAppearance ? (
          <button
            ref={appearanceButtonRef}
            type="button"
            data-appearance-trigger="true"
            className={`global-sidebar__appearance${appearanceOpen ? ' is-open' : ''}`}
            aria-label="外观与布局"
            aria-expanded={appearanceOpen}
            aria-haspopup="dialog"
            title="外观与布局"
            onClick={onToggleAppearance}
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            {!collapsed ? <span>外观与布局</span> : null}
          </button>
        ) : null}
        {!collapsed ? (
          <span className="global-sidebar__footnote">仅监听本机回环地址</span>
        ) : null}
      </footer>
    </aside>
  );
}
