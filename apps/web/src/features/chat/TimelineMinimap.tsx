import { useState } from 'react';

import type { ChatTurn } from './chatRecords.js';

export interface TimelineMinimapProps {
  readonly turns: readonly ChatTurn[];
  readonly activeIndex: number;
  readonly onJump: (index: number) => void;
}

function snippet(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized === '' ? '空消息' : normalized.slice(0, 36);
}

export function TimelineMinimap({ turns, activeIndex, onJump }: TimelineMinimapProps) {
  const [hovered, setHovered] = useState<number | null>(null);
  if (turns.length < 6) return null;
  return (
    <nav className="timeline-minimap" aria-label="对话回合导航">
      {turns.map((turn, index) => {
        const label = `跳转到第 ${index + 1} 轮：${snippet(turn.input.text)}`;
        return (
          <div className="timeline-minimap__item" key={turn.input.inputId}>
            <button
              type="button"
              className={`timeline-minimap__tick${
                index === activeIndex ? ' is-active' : ''
              }`}
              aria-label={label}
              onMouseEnter={() => setHovered(index)}
              onMouseLeave={() => setHovered((current) => (current === index ? null : current))}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered((current) => (current === index ? null : current))}
              onClick={() => onJump(index)}
            />
            {hovered === index ? (
              <span className="timeline-minimap__bubble" role="tooltip">
                {snippet(turn.input.text)}
              </span>
            ) : null}
          </div>
        );
      })}
    </nav>
  );
}
