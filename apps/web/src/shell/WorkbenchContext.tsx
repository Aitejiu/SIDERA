import * as React from 'react';
import type { RemoteStatus } from '../shared/types';

export type WorkbenchSectionId =
  | 'chats'
  | 'task-space'
  | 'roles'
  | 'runtimes'
  | 'connections'
  | 'skills';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ReadingWidth = 'standard' | 'wide' | 'full';

export interface WorkbenchContextValue {
  readonly status: RemoteStatus;
  readonly activeSection: WorkbenchSectionId;
  readonly setActiveSection: (section: WorkbenchSectionId) => void;
  readonly themePreference: ThemePreference;
  readonly setThemePreference: (value: ThemePreference) => void;
  readonly readingWidth: ReadingWidth;
  readonly setReadingWidth: (value: ReadingWidth) => void;
  readonly openRemoteModal: () => void;
  readonly openCommandPalette: () => void;
  readonly taskBadgeCount: number;
  readonly refreshStatus: () => Promise<void>;
  readonly openNewChat: () => void;
  readonly openNewTaskSpace: () => void;
  readonly sidebarCollapsed: boolean;
  readonly toggleSidebar: () => void;
  readonly sidebarWidth: number;
  readonly setSidebarWidth: (width: number) => void;
}

export const WorkbenchContext = React.createContext<WorkbenchContextValue | null>(null);

export function useWorkbench(): WorkbenchContextValue {
  const value = React.useContext(WorkbenchContext);
  if (!value) {
    throw new Error('useWorkbench must be used inside WorkbenchShell');
  }
  return value;
}
