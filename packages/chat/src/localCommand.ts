import type {
  ChatLocalCommandHelpResult,
  ChatLocalCommandReceipt
} from './contracts.js';

export type LocalCommandReason =
  | 'local_command_invalid'
  | 'local_command_unknown';

export type ParsedLocalCommand =
  | { readonly ok: true; readonly command: 'help' | 'status' }
  | { readonly ok: false; readonly reasonCode: LocalCommandReason };

const EDGE_SPACES = /^[ \t]+|[ \t]+$/g;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Parse only Workbench-local commands. The token boundaries are intentionally
 * separate from `/cd`; this parser never resolves, expands or executes text.
 */
export function parseLocalCommand(text: string): ParsedLocalCommand {
  if (text.includes('\n') || text.includes('\r') || text.includes('\0')) {
    return { ok: false, reasonCode: 'local_command_invalid' };
  }
  const trimmed = text.replace(EDGE_SPACES, '');
  if (trimmed === '') {
    return { ok: false, reasonCode: 'local_command_unknown' };
  }
  if (trimmed === '/help') return { ok: true, command: 'help' };
  if (trimmed === '/status') return { ok: true, command: 'status' };
  if (trimmed.startsWith('/help') || trimmed.startsWith('/status')) {
    const name = trimmed.startsWith('/help') ? '/help' : '/status';
    const next = trimmed[name.length];
    if (next === ' ' || next === '\t') {
      return { ok: false, reasonCode: 'local_command_invalid' };
    }
  }
  return { ok: false, reasonCode: 'local_command_unknown' };
}

export function localCommandHelpResult(): ChatLocalCommandHelpResult {
  return {
    command: 'help',
    commands: [
      { name: '/help', usage: '/help' },
      { name: '/status', usage: '/status' },
      { name: '/cd', usage: '/cd <path>' }
    ]
  };
}

/**
 * Strictly read our own stored receipt. A malformed or foreign receipt is not
 * exposed as a duplicate; the caller converts this to operation_conflict.
 */
export function parseLocalCommandReceipt(value: unknown): ChatLocalCommandReceipt | undefined {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  const receipt = object(parsed);
  if (receipt === undefined) return undefined;
  if (typeof receipt.commandId !== 'string' || typeof receipt.chatId !== 'string') {
    return undefined;
  }
  if (receipt.command !== 'help' && receipt.command !== 'status') return undefined;
  if (receipt.status !== 'accepted' && receipt.status !== 'duplicate') return undefined;
  const rawRecord = object(receipt.record);
  if (rawRecord === undefined) return undefined;
  if (
    typeof rawRecord.chatId !== 'string' ||
    rawRecord.chatId !== receipt.chatId ||
    rawRecord.kind !== 'local_command' ||
    typeof rawRecord.sequence !== 'number' ||
    !Number.isInteger(rawRecord.sequence) ||
    rawRecord.sequence < 1 ||
    typeof rawRecord.createdAt !== 'string' ||
    rawRecord.executionId !== undefined ||
    rawRecord.runtimeSequence !== undefined
  ) {
    return undefined;
  }
  const data = object(rawRecord.data);
  if (
    data === undefined ||
    data.schema !== 'workbench.chat-local-command.v1' ||
    data.commandId !== receipt.commandId ||
    data.command !== receipt.command ||
    object(data.result) === undefined
  ) {
    return undefined;
  }
  return receipt as unknown as ChatLocalCommandReceipt;
}
