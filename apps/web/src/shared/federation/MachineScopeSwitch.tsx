import * as React from 'react';
import { Server } from 'lucide-react';
import { machineDisplayLabel, useFederation } from './FederationContext';

export interface MachineScopeSwitchProps {
  readonly value: string | null;
  readonly onChange: (machineId: string | null) => void;
}

export function MachineScopeSwitch(props: MachineScopeSwitchProps): React.ReactElement | null {
  const federation = useFederation();
  const [query, setQuery] = React.useState('');
  if (!federation.isFederated) return null;
  const keyword = query.trim().toLowerCase();
  const visibleMachines = keyword.length === 0
    ? federation.machines
    : federation.machines.filter((machine) =>
        `${machine.label} ${machine.alias ?? ''} ${machine.hostname}`
          .toLowerCase()
          .includes(keyword)
      );
  return (
    <aside className="machine-scope-switch" aria-label="机器纵向切换">
      <div className="machine-scope-title">
        <Server size={12} aria-hidden="true" />
        机器
      </div>
      <input
        className="input small"
        aria-label="搜索机器"
        placeholder="搜索机器…"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="machine-scope-list">
        {visibleMachines.map((machine) => {
          const selected = props.value === machine.machineId;
          return (
            <button
              key={machine.machineId}
              type="button"
              className={`machine-scope-item ${selected ? 'active' : ''}`}
              aria-pressed={selected}
              onClick={() => props.onChange(machine.machineId)}
            >
              <span className="truncate">{machineDisplayLabel(machine)}</span>
              <span className="small muted">{machine.online ? '在线' : '快照'}</span>
            </button>
          );
        })}
      </div>
    </aside>
  );
}
