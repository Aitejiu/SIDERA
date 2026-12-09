export type MemoryConnectionErrorCode =
  | 'memory_host_unavailable'
  | 'memory_engine_unavailable'
  | 'memory_path_unavailable'
  | 'memory_path_collision'
  | 'memory_connection_incomplete'
  | 'memory_connection_invalid'
  | 'memory_connection_not_found'
  | 'memory_connection_revision_conflict'
  | 'memory_connection_archived'
  | 'memory_data_unavailable';

const STATUS: Readonly<Record<MemoryConnectionErrorCode, number>> = {
  memory_host_unavailable: 503,
  memory_engine_unavailable: 503,
  memory_path_unavailable: 503,
  memory_path_collision: 409,
  memory_connection_incomplete: 503,
  memory_connection_invalid: 400,
  memory_connection_not_found: 404,
  memory_connection_revision_conflict: 409,
  memory_connection_archived: 409,
  memory_data_unavailable: 503
};

/** Stable, non-secret host error for the memory connection surface. */
export class MemoryConnectionError extends Error {
  readonly code: MemoryConnectionErrorCode;
  readonly status: number;

  constructor(code: MemoryConnectionErrorCode, message: string) {
    super(message);
    this.name = 'MemoryConnectionError';
    this.code = code;
    this.status = STATUS[code];
  }
}
