import { WorkbenchSidebar } from './WorkbenchSidebar.js';

export type SidebarSection =
  | 'chats'
  | 'roles'
  | 'skills'
  | 'runtimes'
  | 'terminals'
  | 'runtime-configs'
  | 'connections'
  | 'none';

interface SidebarProps {
  readonly active: SidebarSection;
  readonly onNewChat?: () => void;
  readonly onOpenChats: () => void;
  readonly onOpenRoles: () => void;
  readonly onOpenSkills: () => void;
  readonly onOpenRuntimes: () => void;
  readonly onOpenConnections: () => void;
}

export function Sidebar(props: SidebarProps) {
  return <WorkbenchSidebar {...props} showSessionTree={false} />;
}
