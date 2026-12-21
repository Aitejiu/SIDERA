import type { AuthMode } from '../../shared/types';

export interface ChatsPanelProps {
  readonly authMode: AuthMode;
  readonly openCreateNonce?: number;
}
