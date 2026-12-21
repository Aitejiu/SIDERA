export interface OrchestrationErrorOptions {
  readonly code?: string;
  readonly cause?: unknown;
}

export class OrchestrationError extends Error {
  readonly code: string;

  constructor(message: string, options?: OrchestrationErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options?.code ?? 'orchestration_error';
  }
}

export class OrchestrationValidationError extends OrchestrationError {
  constructor(message: string, options?: OrchestrationErrorOptions) {
    super(message, { ...options, code: options?.code ?? 'validation_error' });
  }
}

export class OrchestrationNotFoundError extends OrchestrationError {
  constructor(message: string, options?: OrchestrationErrorOptions) {
    super(message, { ...options, code: options?.code ?? 'not_found' });
  }
}

export class OrchestrationConflictError extends OrchestrationError {
  constructor(message: string, options?: OrchestrationErrorOptions) {
    super(message, { ...options, code: options?.code ?? 'conflict' });
  }
}

export class OrchestrationAuthorityError extends OrchestrationError {
  constructor(message: string, options?: OrchestrationErrorOptions) {
    super(message, { ...options, code: options?.code ?? 'authority_error' });
  }
}

export class OrchestrationLeaseFencedError extends OrchestrationError {
  constructor(message: string, options?: OrchestrationErrorOptions) {
    super(message, { ...options, code: options?.code ?? 'lease_fenced' });
  }
}

export class OrchestrationWorktreeError extends OrchestrationError {
  constructor(message: string, options?: OrchestrationErrorOptions) {
    super(message, { ...options, code: options?.code ?? 'worktree_error' });
  }
}
