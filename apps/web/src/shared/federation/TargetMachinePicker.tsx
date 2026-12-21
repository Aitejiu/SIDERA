import * as React from 'react';
import { Laptop } from 'lucide-react';
import { machineDisplayLabel, useFederation } from './FederationContext';

export interface TargetMachinePickerProps {
  readonly value: string | null;
  readonly onChange: (machineId: string | null) => void;
}

export function TargetMachinePicker(props: TargetMachinePickerProps): React.ReactElement | null {
  const federation = useFederation();
  if (!federation.isFederated) return null;
  const onlineMachines = federation.machines.filter((machine) => machine.online);
  const machines = onlineMachines.length > 0 ? onlineMachines : federation.machines;
  const currentValue =
    props.value !== null && machines.some((machine) => machine.machineId === props.value)
      ? props.value
      : (machines.find((machine) => machine.isSelf)?.machineId ?? machines[0]?.machineId ?? null);
  return (
    <div className="target-machine-picker" role="group" aria-label="目标机器">
      <span className="machine-range-label">
        <Laptop size={12} aria-hidden="true" />
        在哪台机器上开启
      </span>
      <div className="row wrap">
        {machines.map((machine) => (
          <button
            key={machine.machineId}
            type="button"
            className={`chip chip-button ${currentValue === machine.machineId ? 'active' : ''}`}
            aria-pressed={currentValue === machine.machineId}
            onClick={() => props.onChange(machine.machineId)}
          >
            {machineDisplayLabel(machine)}
          </button>
        ))}
      </div>
    </div>
  );
}
