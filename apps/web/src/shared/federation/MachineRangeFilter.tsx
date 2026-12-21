import * as React from 'react';
import { Server } from 'lucide-react';
import { machineDisplayLabel, useFederation } from './FederationContext';

export interface MachineRangeFilterProps {
  readonly value: string | null;
  readonly onChange: (machineId: string | null) => void;
  readonly includeOffline?: boolean;
}

export function MachineRangeFilter(props: MachineRangeFilterProps): React.ReactElement | null {
  const federation = useFederation();
  if (!federation.isFederated) return null;
  const machines = props.includeOffline === false
    ? federation.machines.filter((machine) => machine.online)
    : federation.machines;
  return (
    <div className="machine-range-filter" role="group" aria-label="机器范围筛选">
      <span className="machine-range-label">
        <Server size={12} aria-hidden="true" />
        机器范围
      </span>
      <div className="row wrap">
        <button
          type="button"
          className={`chip chip-button ${props.value === null ? 'active' : ''}`}
          aria-pressed={props.value === null}
          onClick={() => props.onChange(null)}
        >
          全部机器
        </button>
        {machines.map((machine) => (
          <button
            key={machine.machineId}
            type="button"
            className={`chip chip-button ${props.value === machine.machineId ? 'active' : ''}`}
            aria-pressed={props.value === machine.machineId}
            title={`${machine.hostname} · ${machine.platform}`}
            onClick={() => props.onChange(machine.machineId)}
          >
            {machineDisplayLabel(machine)}
            {!machine.online ? <span className="small muted"> · 离线快照</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}
