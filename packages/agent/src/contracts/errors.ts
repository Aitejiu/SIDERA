export class AgentError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AgentError';
    this.code = code;
  }
}

export class AgentValidationError extends AgentError {
  constructor(message: string, options?: ErrorOptions) {
    super('validation_error', message, options);
    this.name = 'AgentValidationError';
  }
}

export class AgentNotFoundError extends AgentError {
  readonly entity: string;
  readonly id: string;

  constructor(entity: string, id: string) {
    super('not_found', `${entity} not found: ${id}`);
    this.name = 'AgentNotFoundError';
    this.entity = entity;
    this.id = id;
  }
}

export class AgentCapabilityConflictError extends AgentError {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    super('capability_conflict', message);
    this.name = 'AgentCapabilityConflictError';
    this.issues = [...issues];
  }
}

export class AgentRevisionConflictError extends AgentError {
  readonly entity: string;
  readonly id: string;
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(
    entity: string,
    id: string,
    expectedRevision: number,
    actualRevision: number
  ) {
    super(
      'revision_conflict',
      `${entity} "${id}" revision conflict: expected ${expectedRevision}, actual ${actualRevision}`
    );
    this.name = 'AgentRevisionConflictError';
    this.entity = entity;
    this.id = id;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}
