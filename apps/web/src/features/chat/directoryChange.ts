import type { ChatTurn } from './chatRecords.js';

/** True when a later turn in the same chat successfully changed the workspace directory. */
export function hasLaterSuccessfulDirectoryChange(
  turns: readonly ChatTurn[],
  turnIndex: number
): boolean {
  if (turnIndex < 0 || turnIndex >= turns.length) return false;
  return turns
    .slice(turnIndex + 1)
    .some(
      (later) =>
        later.input.kind === 'directory_command' && later.input.status === 'succeeded'
    );
}

export interface TurnDirectoryRequest {
  readonly turnNumber?: number;
  readonly executionId?: string;
  readonly workspaceDirectoryChanged?: boolean;
}

/**
 * Re-derive the directory-change gate from the live turn list instead of the
 * boolean captured when a historical diff was opened.
 */
export function resolveLiveWorkspaceDirectoryChanged(
  turns: readonly ChatTurn[],
  directory: string | undefined,
  request: TurnDirectoryRequest
): boolean {
  if (directory === undefined) return true;
  const byExecution = request.executionId
    ? turns.findIndex((turn) => turn.assistant?.executionId === request.executionId)
    : -1;
  const index =
    byExecution >= 0
      ? byExecution
      : request.turnNumber !== undefined
        ? request.turnNumber - 1
        : -1;
  if (index < 0 || index >= turns.length) {
    return request.workspaceDirectoryChanged === true;
  }
  return hasLaterSuccessfulDirectoryChange(turns, index);
}
