import { useApp } from '../shared/core';
import { Runtime } from '../panels/runtimes/RuntimesPanel';
import { Connections } from '../panels/connections/ConnectionsPanel';
import { SkillsPanel } from '../panels/skills/SkillsPanel';
import { RolesPanel } from '../panels/roles/RolesPanel';

export function Studio() {
  const app = useApp();
  if (app.section === 'runtimes') return <Runtime />;
  if (app.section === 'connections') return <Connections />;
  if (app.section === 'skills') return <SkillsPanel />;
  return <RolesPanel />;
}
