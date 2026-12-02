import { Bot, Boxes, MessageSquare, SlidersHorizontal, Terminal, TerminalSquare } from 'lucide-react';

import { objectTabKey, type ObjectTab, type ObjectTabsState } from './workspaceObjectTabs.js';

const ICONS = {
  chat: MessageSquare,
  role: Bot,
  runtime: Terminal,
  'runtime-config': SlidersHorizontal,
  skill: Boxes,
  terminal: TerminalSquare
} as const;

export function ObjectTabs({
  state,
  activeKey,
  onActivate,
  onClose
}: {
  readonly state: ObjectTabsState;
  readonly activeKey: string | null;
  readonly onActivate: (tab: ObjectTab) => void;
  readonly onClose: (tab: ObjectTab) => void;
}) {
  if (state.tabs.length === 0) return null;
  return (
    <div className="object-tabs" role="tablist" aria-label="打开的对象">
      {state.tabs.map((tab) => {
        const key = objectTabKey(tab.kind, tab.id);
        const Icon = ICONS[tab.kind];
        return (
          <div className={`object-tab${activeKey === key ? ' is-active' : ''}`} key={key}>
            <button
              type="button"
              role="tab"
              aria-selected={activeKey === key}
              className="object-tab__label"
              onClick={() => onActivate(tab)}
              title={tab.title}
            >
              <Icon size={12} aria-hidden="true" />
              <span>{tab.title}</span>
            </button>
            <button
              type="button"
              className="object-tab__close"
              aria-label={`关闭 ${tab.title}`}
              title={`关闭 ${tab.title}`}
              onClick={() => onClose(tab)}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
