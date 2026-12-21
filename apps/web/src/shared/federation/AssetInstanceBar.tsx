import * as React from 'react';
import { useFederation } from './FederationContext';

export interface AssetInstanceBarProps {
  readonly kind: 'role' | 'skill';
  readonly id: string;
  readonly compact?: boolean;
}

export function AssetInstanceBar(props: AssetInstanceBarProps): React.ReactElement | null {
  const federation = useFederation();
  if (!federation.isFederated) return null;
  const matrix =
    props.kind === 'role'
      ? federation.panorama?.catalogMatrix.roles ?? []
      : federation.panorama?.catalogMatrix.skills ?? [];
  const entry = matrix.find((item) => item.id === props.id);
  const total = federation.machines.length;
  let present = 0;
  for (const machine of federation.machines) {
    const state = entry?.states[machine.machineId] ?? entry?.machines[machine.machineId];
    if (state === 'present') present += 1;
  }
  const label = `${present}/${total} 台`;
  return (
    <span
      className={`asset-instance-badge ${props.compact ? 'compact' : ''}`}
      data-testid={`asset-instance-${props.kind}-${props.id}`}
      title="已在该数量的机器上拥有一致副本"
    >
      {label}
    </span>
  );
}

