import { useId, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Circle,
  CircleCheck,
  CircleDot,
  ListChecks
} from 'lucide-react';

import type { ChatTodoSummary } from './types.js';

export interface ChatTodoDockProps {
  readonly summary: ChatTodoSummary | undefined;
}

/**
 * Orca-style composer task list. It only presents the already-derived public
 * todo summary; it never invents progress or starts work.
 */
export function ChatTodoDock({ summary }: ChatTodoDockProps) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  if (summary === undefined || summary.total <= 0) return null;
  const complete = summary.completed === summary.total;
  return (
    <section
      className={`chat-todo-dock${expanded ? ' is-expanded' : ''}${
        complete ? ' is-complete' : ''
      }`}
      aria-label="待办事项"
    >
      <button
        type="button"
        className="chat-todo-dock__trigger"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((open) => !open)}
      >
        <ListChecks size={14} aria-hidden="true" />
        <span className="chat-todo-dock__title">待办事项</span>
        <span className="chat-todo-dock__count tabular-nums">
          {summary.completed}/{summary.total}
        </span>
        {!expanded && summary.activeText !== undefined ? (
          <span className="chat-todo-dock__active">{summary.activeText}</span>
        ) : null}
        {expanded ? (
          <ChevronUp size={13} className="chat-todo-dock__chevron" aria-hidden="true" />
        ) : (
          <ChevronDown size={13} className="chat-todo-dock__chevron" aria-hidden="true" />
        )}
      </button>
      <ul id={panelId} className="chat-todo-dock__list" hidden={!expanded}>
        {summary.items.map((item, index) => (
          <li
            key={`${index}:${item.content}`}
            className={`chat-todo-dock__item is-${item.status}`}
          >
            {item.status === 'completed' ? (
              <CircleCheck size={14} aria-hidden="true" />
            ) : item.status === 'in_progress' ? (
              <CircleDot size={14} aria-hidden="true" />
            ) : (
              <Circle size={14} aria-hidden="true" />
            )}
            <span>{item.status === 'in_progress' ? item.activeForm ?? item.content : item.content}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
