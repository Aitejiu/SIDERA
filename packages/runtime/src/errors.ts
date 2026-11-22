import type { NativeSessionRef } from './contracts.js';

export type RuntimeModuleErrorCode =
  | 'runtime_not_found'
  | 'runtime_unavailable'
  | 'invalid_adapter';

export class RuntimeModuleError extends Error {
  readonly code: RuntimeModuleErrorCode;
  readonly reasonCode?: string;
  /** Stable owned native reference for an operation that still needs reconciliation. */
  readonly nativeSessionRef?: NativeSessionRef;
  /** Set by the owned move path so callers need not infer POST phase from reason text. */
  moveDisposition?: 'refused' | 'unresolved';

  constructor(
    code: RuntimeModuleErrorCode,
    message: string,
    reasonCode?: string,
    nativeSessionRef?: NativeSessionRef
  ) {
    super(message);
    this.name = 'RuntimeModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
    if (nativeSessionRef !== undefined) this.nativeSessionRef = nativeSessionRef;
  }
}
