export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isHttpError(value: unknown): value is HttpError {
  return value instanceof HttpError;
}

export function badRequest(message: string, code = 'validation_error'): HttpError {
  return new HttpError(400, code, message);
}

export function unauthorized(message: string, code = 'unauthorized'): HttpError {
  return new HttpError(401, code, message);
}

export function forbidden(message: string, code = 'forbidden'): HttpError {
  return new HttpError(403, code, message);
}

export function notFound(message: string, code = 'not_found'): HttpError {
  return new HttpError(404, code, message);
}

export function conflict(message: string, code = 'conflict'): HttpError {
  return new HttpError(409, code, message);
}

export function tooManyRequests(message: string, code = 'rate_limited'): HttpError {
  return new HttpError(429, code, message);
}

export function asRecord(value: unknown, label = 'Request body'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badRequest(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

export function optionalRecord(value: unknown, label = 'Request body'): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  return asRecord(value, label);
}
