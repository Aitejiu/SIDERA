import { Fragment, useEffect, useRef, useState, type RefObject } from 'react';
import {
  Bot,
  Boxes,
  Cpu,
  KeyRound,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  SlidersHorizontal,
  X
} from 'lucide-react';

export type SidebarSection =
  | 'chats'
  | 'roles'
  | 'skills'
  | 'runtimes'
  | 'runtime-configs'
  | 'connections'
  | 'none';

export interface SidebarActivityItem {
  readonly chatId: string;
  readonly title: string;
  readonly project: string;
  readonly status: string;
  readonly kind: 'running' | 'attention' | 'completed';
}

export interface SidebarActivity {
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly completedCount: number;
  readonly items: readonly SidebarActivityItem[];
}

export interface SidebarProps {
  readonly active: SidebarSection;
  readonly collapsed?: boolean;
  readonly activity?: SidebarActivity;
  readonly onOpenActiveChat?: (chatId: string) => void;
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
  readonly group: '工作区' | '环境与资源';
}

function activityTone(activity: SidebarActivity): 'running' | 'attention' | 'completed' | 'none' {
  if (activity.runningCount > 0) return 'running';
  if (activity.attentionCount > 0) return 'attention';
  if (activity.completedCount > 0) return 'completed';
  return 'none';
}

export function Sidebar({
  active,
  collapsed = false,
  activity,
  onOpenActiveChat,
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
  const chatsActive = active === 'chats';
  const runtimesActive = active === 'runtimes' || active === 'runtime-configs';
  const [peekOpen, setPeekOpen] = useState(false);
  const [peekPinned, setPeekPinned] = useState(false);
  const peekAnchorRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const tone = activity === undefined ? 'none' : activityTone(activity);
  const activityItems = activity?.items ?? [];

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const openPeek = (pinned: boolean) => {
    clearCloseTimer();
    setPeekOpen(true);
    if (pinned) setPeekPinned(true);
  };

  const closePeek = (force = false) => {
    clearCloseTimer();
    if (peekPinned && !force) return;
    setPeekOpen(false);
    setPeekPinned(false);
  };

  const scheduleClose = () => {
    if (peekPinned) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      peekClose();
    }, 140);
  };

  const peekClose = () => {
    setPeekOpen(false);
    setPeekPinned(false);
    closeTimerRef.current = null;
  };

  useEffect(() => () => clearCloseTimer(), []);

  useEffect(() => {
    if (!peekOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (peekAnchorRef.current?.contains(target)) return;
      peekClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      peekClose();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [peekOpen]);

  const navItems: readonly PrimaryNavItem[] = [
    {
      key: 'chats',
      label: '对话',
      active: chatsActive,
      onClick: onOpenChats,
      icon: MessageSquare,
      group: '工作区'
    },
    {
      key: 'roles',
      label: '智能体',
      active: active === 'roles',
      onClick: onOpenRoles,
      icon: Bot,
      group: '工作区'
    },
    {
      key: 'runtimes',
      label: '运行时',
      active: runtimesActive,
      onClick: onOpenRuntimes,
      icon: Cpu,
      group: '环境与资源'
    },
    {
      key: 'connections',
      label: '连接与凭据',
      active: active === 'connections',
      onClick: onOpenConnections,
      icon: KeyRound,
      group: '环境与资源'
    },
    {
      key: 'skills',
      label: '技能库',
      active: active === 'skills',
      onClick: onOpenSkills,
      icon: Boxes,
      group: '环境与资源'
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
        {navItems.map((item, index) => {
          const Icon = item.icon;
          const isChats = item.key === 'chats';
          const badge = isChats && tone !== 'none' && activity !== undefined;
          const showGroup = !collapsed && navItems[index - 1]?.group !== item.group;
          return (
            <Fragment key={item.key}>
            {showGroup ? (
              <span className="global-sidebar__group-label" role="presentation">
                {item.group}
              </span>
            ) : null}
            <div
              ref={isChats ? peekAnchorRef : undefined}
              className="global-sidebar__nav-row"
              onMouseEnter={() => {
                if (badge) openPeek(false);
              }}
              onMouseLeave={() => {
                if (badge) scheduleClose();
              }}
            >
              <button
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
              {badge ? (
                <button
                  type="button"
                  className={`global-sidebar__activity is-${tone}`}
                  aria-label={`查看后台对话活动（${activity?.runningCount ?? 0} 个运行中，${activity?.attentionCount ?? 0} 个待处理）`}
                  aria-expanded={peekOpen}
                  aria-haspopup="dialog"
                  title="查看后台对话"
                  onClick={(event) => {
                    event.stopPropagation();
                    openPeek(true);
                  }}
                >
                  {(activity?.runningCount ?? 0) > 0 ? (
                    <span className="global-sidebar__activity-count tabular-nums">
                      {activity?.runningCount}
                    </span>
                  ) : null}
                </button>
              ) : null}

              {isChats && peekOpen && activity !== undefined ? (
                <div
                  className="global-sidebar__activity-popover"
                  role="dialog"
                  aria-label="活跃对话速览"
                  onMouseEnter={() => openPeek(false)}
                  onMouseLeave={() => scheduleClose()}
                >
                  <div className="global-sidebar__activity-head">
                    <strong>活跃对话</strong>
                    <button
                      type="button"
                      className="global-sidebar__activity-close"
                      aria-label="关闭活跃对话速览"
                      onClick={() => closePeek(true)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                  {activityItems.length === 0 ? (
                    <p className="global-sidebar__activity-empty">暂无后台活动。</p>
                  ) : (
                    <ul className="global-sidebar__activity-list">
                      {activityItems.map((entry) => (
                        <li key={`${entry.kind}:${entry.chatId}`}>
                          <button
                            type="button"
                            className={`global-sidebar__activity-item is-${entry.kind}`}
                            onClick={() => {
                              closePeek(true);
                              if (onOpenActiveChat) onOpenActiveChat(entry.chatId);
                            }}
                          >
                            <span className="global-sidebar__activity-dot" aria-hidden="true" />
                            <span className="global-sidebar__activity-body">
                              <strong>{entry.title}</strong>
                              <span>
                                {entry.project} · {entry.status}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </div>
            </Fragment>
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
      </footer>
    </aside>
  );
}
