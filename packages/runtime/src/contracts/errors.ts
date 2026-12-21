export class RuntimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeError';
    this.code = code;
  }
}

export class RuntimeNotFoundError extends RuntimeError {
  readonly runtimeId: string;

  constructor(runtimeId: string) {
    super('runtime_not_found', `Unknown runtime: ${runtimeId}`);
    this.name = 'RuntimeNotFoundError';
    this.runtimeId = runtimeId;
  }
}

export class RuntimeUnsupportedOptionError extends RuntimeError {
  readonly option: string;
  readonly runtimeId: string;

  constructor(option: string, runtimeId: string, reason?: string) {
    super(
      'unsupported_option',
      reason ?? `Runtime "${runtimeId}" does not support option "${option}"`
    );
    this.name = 'RuntimeUnsupportedOptionError';
    this.option = option;
    this.runtimeId = runtimeId;
  }
}

export class RuntimeConfigError extends RuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('config_error', message, options);
    this.name = 'RuntimeConfigError';
  }
}

export class RuntimeMountError extends RuntimeError {
  constructor(message: string, options?: ErrorOptions) {
    super('mount_error', message, options);
    this.name = 'RuntimeMountError';
  }
}

export class RuntimeSessionDisposedError extends RuntimeError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super('session_disposed', `Session "${sessionId}" has already been disposed`);
    this.name = 'RuntimeSessionDisposedError';
    this.sessionId = sessionId;
  }
}
