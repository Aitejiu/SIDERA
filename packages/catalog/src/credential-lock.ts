import type { CatalogDatabase } from './store.js';

const locks = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Serialize credential mutations/reads sharing one injected database handle.
 * The lock is intentionally credential-scoped and process-local; it is not a
 * general scheduler or a cross-process lease.
 */
export async function withCredentialLock<T>(
  database: CatalogDatabase,
  credentialId: string,
  action: () => Promise<T>
): Promise<T> {
  let byCredential = locks.get(database);
  if (!byCredential) {
    byCredential = new Map();
    locks.set(database, byCredential);
  }

  const previous = byCredential.get(credentialId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  byCredential.set(credentialId, tail);

  await previous.catch(() => undefined);
  try {
    return await action();
  } finally {
    release();
    if (byCredential.get(credentialId) === tail) byCredential.delete(credentialId);
  }
}
