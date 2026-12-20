import type {
  LedgerEntry,
  LedgerFileChange,
  LedgerToolSummary,
  LedgerTurnCompletedEntry,
  RuntimeHistoryInjectionItem,
  RuntimeId,
  SessionState
} from '../contracts/index.js';

export const DEFAULT_HANDOFF_MAX_BYTES = 32_000;

export interface HandoffTurnSource {
  readonly turnNumber: number;
  readonly runtimeId?: RuntimeId;
  readonly userText: string;
  readonly assistantText: string;
  readonly toolSummaries?: readonly LedgerToolSummary[];
  readonly fileChanges?: readonly LedgerFileChange[];
}

export interface HandoffBudgetInput {
  readonly maxBudgetBytes?: number;
  readonly currentInput?: string;
  readonly currentInputBytes?: number;
  readonly imageBytes?: number;
  readonly workspaceReserveBytes?: number;
}

export interface HandoffTurnSelection<T extends HandoffTurnSource = HandoffTurnSource> {
  readonly selectedTurns: readonly T[];
  readonly omittedTurnCount: number;
  readonly renderedBytes: number;
}

export interface ConversationHandoffInput {
  readonly state: SessionState;
  readonly runtimeId: RuntimeId;
  readonly ledger: readonly LedgerEntry[];
  readonly maxBudgetBytes?: number;
  readonly currentInput?: string;
  readonly currentInputBytes?: number;
  readonly imageBytes?: number;
  readonly workspaceReserveBytes?: number;
}

export type HandoffPlan =
  | { readonly mode: 'none' }
  | { readonly mode: 'native_resume' }
  | {
      readonly mode: 'new_runtime';
      readonly compactionSummary?: string;
      readonly compactionCoveredThroughTurn?: number;
      readonly selectedTurns: readonly LedgerTurnCompletedEntry[];
      readonly omittedTurnCount: number;
      readonly fromRuntimeId?: RuntimeId;
    }
  | {
      readonly mode: 'delta_resume';
      readonly syncedThroughTurn: number;
      readonly selectedTurns: readonly LedgerTurnCompletedEntry[];
      readonly omittedTurnCount: number;
      readonly fromRuntimeId?: RuntimeId;
    };

export function computeHandoffByteBudget(
  input: number | HandoffBudgetInput = {}
): number {
  const options: HandoffBudgetInput = typeof input === 'number' ? { maxBudgetBytes: input } : input;
  const max = options.maxBudgetBytes ?? DEFAULT_HANDOFF_MAX_BYTES;
  const inputBytes =
    options.currentInputBytes ??
    (options.currentInput !== undefined ? Buffer.byteLength(options.currentInput, 'utf8') : 0);
  const reserved = inputBytes + (options.imageBytes ?? 0) + (options.workspaceReserveBytes ?? 0);
  return Math.max(0, max - reserved);
}

function changedFilesLine(fileChanges: readonly LedgerFileChange[] | undefined): string | null {
  if (!fileChanges || fileChanges.length === 0) return null;
  return `Changed files: ${fileChanges.map((change) => `${change.path} (${change.kind})`).join(', ')}`;
}

function toolBlobsLine(toolSummaries: readonly LedgerToolSummary[] | undefined): string | null {
  if (!toolSummaries || toolSummaries.length === 0) return null;
  const blobs = toolSummaries.filter(
    (summary): summary is LedgerToolSummary & { readonly blobId: string } =>
      summary.blobId !== undefined
  );
  if (blobs.length === 0) return null;
  return `(Tool blobs: ${blobs.map((summary) => `${summary.toolName}=${summary.blobId}`).join(', ')})`;
}

export function renderHandoffTurn(turn: HandoffTurnSource): string {
  const lines = [
    `[Historical turn ${turn.turnNumber}]`,
    `User: ${turn.userText}`,
    `Assistant: ${turn.assistantText}`
  ];
  const files = changedFilesLine(turn.fileChanges);
  if (files) lines.push(files);
  const blobs = toolBlobsLine(turn.toolSummaries);
  if (blobs) lines.push(blobs);
  return lines.join('\n');
}

export function renderHandoffTurns(turns: readonly HandoffTurnSource[]): string {
  return turns.map((turn) => renderHandoffTurn(turn)).join('\n\n');
}

export function selectHandoffTurns<T extends HandoffTurnSource>(
  turns: readonly T[],
  maxBudgetBytes: number
): HandoffTurnSelection<T> {
  if (turns.length === 0) {
    return { selectedTurns: [], omittedTurnCount: 0, renderedBytes: 0 };
  }
  const ordered = [...turns].sort((a, b) => a.turnNumber - b.turnNumber);
  const lastIndex = ordered.length - 1;
  const priority: number[] = [];
  const pushUnique = (index: number): void => {
    if (index >= 0 && index < ordered.length && !priority.includes(index)) {
      priority.push(index);
    }
  };
  pushUnique(lastIndex);
  pushUnique(0);
  for (let index = lastIndex - 1; index >= 1; index -= 1) {
    pushUnique(index);
  }

  const budget = Math.max(0, maxBudgetBytes);
  let remaining = budget;
  let renderedBytes = 0;
  const chosen = new Set<number>();
  for (const index of priority) {
    const turn = ordered[index]!;
    const size = Buffer.byteLength(renderHandoffTurn(turn), 'utf8');
    if (size <= remaining) {
      chosen.add(index);
      remaining -= size;
      renderedBytes += size;
    }
  }
  const selectedTurns = ordered.filter((_, index) => chosen.has(index));
  return {
    selectedTurns,
    omittedTurnCount: ordered.length - selectedTurns.length,
    renderedBytes
  };
}

export function planConversationHandoff(input: ConversationHandoffInput): HandoffPlan {
  const { state, runtimeId, ledger } = input;
  const totalTurns = state.turnCount;
  if (totalTurns === 0) {
    return { mode: 'none' };
  }
  const cursor = state.nativeCursors[runtimeId];
  if (cursor && cursor.syncedThroughTurn >= totalTurns) {
    return { mode: 'native_resume' };
  }

  const maxBudget = computeHandoffByteBudget({
    ...(input.maxBudgetBytes !== undefined ? { maxBudgetBytes: input.maxBudgetBytes } : {}),
    ...(input.currentInput !== undefined ? { currentInput: input.currentInput } : {}),
    ...(input.currentInputBytes !== undefined
      ? { currentInputBytes: input.currentInputBytes }
      : {}),
    ...(input.imageBytes !== undefined ? { imageBytes: input.imageBytes } : {}),
    ...(input.workspaceReserveBytes !== undefined
      ? { workspaceReserveBytes: input.workspaceReserveBytes }
      : {})
  });

  const completedTurns = ledger
    .filter(
      (entry): entry is LedgerTurnCompletedEntry =>
        entry.kind === 'turn_completed' && entry.turnNumber <= totalTurns
    )
    .sort((a, b) => a.turnNumber - b.turnNumber);
  const latestTurn = completedTurns[completedTurns.length - 1];
  const lastSwitch = [...ledger]
    .reverse()
    .find((entry) => entry.kind === 'runtime_switched');
  const fromRuntimeId =
    latestTurn?.runtimeId ??
    (lastSwitch && lastSwitch.kind === 'runtime_switched' ? lastSwitch.fromRuntimeId : undefined);

  if (!cursor) {
    const plaintextCheckpoints = ledger
      .filter(
        (entry): entry is Extract<LedgerEntry, { readonly kind: 'compaction_checkpoint' }> =>
          entry.kind === 'compaction_checkpoint' &&
          entry.visibility === 'plaintext' &&
          typeof entry.summaryText === 'string' &&
          entry.summaryText.trim().length > 0 &&
          entry.coveredThroughTurn > 0 &&
          entry.coveredThroughTurn <= totalTurns
      )
      .sort(
        (a, b) =>
          b.coveredThroughTurn - a.coveredThroughTurn || b.seq - a.seq
      );
    const checkpoint = plaintextCheckpoints[0];
    if (checkpoint && checkpoint.summaryText) {
      const coveredThrough = checkpoint.coveredThroughTurn;
      const summary = checkpoint.summaryText;
      const summaryBlock = `[Compaction Checkpoint covering turns 1..${coveredThrough}]: ${summary}`;
      let remaining = Math.max(0, maxBudget - Buffer.byteLength(summaryBlock, 'utf8'));
      const openingTurn =
        coveredThrough > 1
          ? completedTurns.find((turn) => turn.turnNumber === 1)
          : undefined;
      let openingIncluded = false;
      if (openingTurn) {
        const openingBytes = Buffer.byteLength(renderHandoffTurn(openingTurn), 'utf8');
        if (openingBytes <= remaining) {
          openingIncluded = true;
          remaining -= openingBytes;
        }
      }
      const deltaTurns = completedTurns.filter(
        (turn) => turn.turnNumber > coveredThrough && turn.turnNumber <= totalTurns
      );
      const deltaSelection = selectHandoffTurns(deltaTurns, remaining);
      const selectedTurns = [
        ...(openingIncluded && openingTurn ? [openingTurn] : []),
        ...deltaSelection.selectedTurns
      ].sort((a, b) => a.turnNumber - b.turnNumber);
      return {
        mode: 'new_runtime',
        compactionSummary: summary,
        compactionCoveredThroughTurn: coveredThrough,
        selectedTurns,
        omittedTurnCount:
          deltaSelection.omittedTurnCount + (openingTurn && !openingIncluded ? 1 : 0),
        ...(fromRuntimeId !== undefined ? { fromRuntimeId } : {})
      };
    }

    const selection = selectHandoffTurns(completedTurns, maxBudget);
    return {
      mode: 'new_runtime',
      selectedTurns: selection.selectedTurns,
      omittedTurnCount: selection.omittedTurnCount,
      ...(fromRuntimeId !== undefined ? { fromRuntimeId } : {})
    };
  }

  const syncedThroughTurn = cursor.syncedThroughTurn;
  const deltaTurns = completedTurns.filter(
    (turn) => turn.turnNumber > syncedThroughTurn && turn.turnNumber <= totalTurns
  );
  const selection = selectHandoffTurns(deltaTurns, maxBudget);
  return {
    mode: 'delta_resume',
    syncedThroughTurn,
    selectedTurns: selection.selectedTurns,
    omittedTurnCount: selection.omittedTurnCount,
    ...(fromRuntimeId !== undefined ? { fromRuntimeId } : {})
  };
}

function omittedTurnsNote(omittedTurnCount: number): string | null {
  if (omittedTurnCount <= 0) return null;
  return `Note: ${omittedTurnCount} earlier turn(s) were omitted for brevity; use the sidera_ledger MCP tools ledger_read / ledger_search / ledger_read_blob to inspect them.`;
}

export function buildHandoffPromptEnvelope(
  plan: Extract<HandoffPlan, { readonly mode: 'new_runtime' }>
): string {
  const sections: string[] = [];
  if (plan.compactionSummary) {
    const covered =
      plan.compactionCoveredThroughTurn !== undefined
        ? ` covering turns 1..${plan.compactionCoveredThroughTurn}`
        : '';
    sections.push(`[Compaction Checkpoint${covered}]: ${plan.compactionSummary}`);
  }
  if (plan.selectedTurns.length > 0) {
    sections.push(renderHandoffTurns(plan.selectedTurns));
  }
  const note = omittedTurnsNote(plan.omittedTurnCount);
  if (note) sections.push(note);
  return `<sidera_conversation_handoff>\n${sections.join('\n\n')}\n</sidera_conversation_handoff>`;
}

export function buildDeltaPromptEnvelope(
  plan: Extract<HandoffPlan, { readonly mode: 'delta_resume' }>,
  toTurn: number
): string {
  const sections: string[] = [];
  if (plan.selectedTurns.length > 0) {
    sections.push(renderHandoffTurns(plan.selectedTurns));
  }
  const note = omittedTurnsNote(plan.omittedTurnCount);
  if (note) sections.push(note);
  return `<sidera_conversation_delta from_turn="${plan.syncedThroughTurn + 1}" to_turn="${toTurn}">\n${sections.join('\n\n')}\n</sidera_conversation_delta>`;
}

export function buildHandoffInjectionItems(
  plan: Extract<HandoffPlan, { readonly mode: 'new_runtime' }>
): readonly RuntimeHistoryInjectionItem[] {
  const items: RuntimeHistoryInjectionItem[] = [];
  if (plan.compactionSummary) {
    const covered =
      plan.compactionCoveredThroughTurn !== undefined
        ? ` covering turns 1..${plan.compactionCoveredThroughTurn}`
        : '';
    items.push({
      role: 'user',
      text: `[Compaction Checkpoint${covered}]: ${plan.compactionSummary}`
    });
    items.push({ role: 'assistant', text: 'Acknowledged prior conversation checkpoint.' });
  }
  for (const turn of plan.selectedTurns) {
    const lines = [
      `[Historical turn ${turn.turnNumber}]`,
      `User: ${turn.userText}`
    ];
    const files = changedFilesLine(turn.fileChanges);
    if (files) lines.push(files);
    const blobs = toolBlobsLine(turn.toolSummaries);
    if (blobs) lines.push(blobs);
    items.push({ role: 'user', text: lines.join('\n') });
    items.push({ role: 'assistant', text: turn.assistantText });
  }
  const note = omittedTurnsNote(plan.omittedTurnCount);
  if (note) {
    items.push({ role: 'user', text: note });
    items.push({
      role: 'assistant',
      text: 'Acknowledged omitted earlier turns; I can query sidera_ledger MCP tools if needed.'
    });
  }
  return items;
}
