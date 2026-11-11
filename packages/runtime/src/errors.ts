export type RuntimeModuleErrorCode =
  | 'runtime_not_found'
  | 'runtime_unavailable'
  | 'invalid_adapter';

export class RuntimeModuleError extends Error {
  readonly code: RuntimeModuleErrorCode;
  readonly reasonCode?: string;

  constructor(code: RuntimeModuleErrorCode, message: string, reasonCode?: string) {
    super(message);
    this.name = 'RuntimeModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
  }
}
