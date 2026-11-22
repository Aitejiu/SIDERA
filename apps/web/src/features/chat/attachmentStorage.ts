const DB_NAME = 'workbench.attachments.v1';
const STORE = 'blobs';

export interface StoredAttachmentBlob {
  readonly key: string;
  readonly chatId: string;
  readonly clientUploadId: string;
  readonly blob: Blob;
}

function key(chatId: string, clientUploadId: string): string {
  return `${chatId}:${clientUploadId}`;
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' });
      }
    };
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed.'));
    request.onsuccess = () => resolve(request.result);
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      let result: T;
      const request = run(tx.objectStore(STORE));
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
      request.onsuccess = () => {
        result = request.result;
      };
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
      tx.oncomplete = () => resolve(result);
    });
  } finally {
    db.close();
  }
}

/** Persist the original bytes for one chat-scoped upload identity. */
export async function putAttachmentBlob(
  chatId: string,
  clientUploadId: string,
  blob: Blob
): Promise<boolean> {
  try {
    await transaction('readwrite', (store) =>
      store.put({
        key: key(chatId, clientUploadId),
        chatId,
        clientUploadId,
        blob
      } satisfies StoredAttachmentBlob)
    );
    return true;
  } catch {
    return false;
  }
}

export async function getAttachmentBlob(
  chatId: string,
  clientUploadId: string
): Promise<Blob | undefined> {
  try {
    const record = await transaction<StoredAttachmentBlob | undefined>('readonly', (store) =>
      store.get(key(chatId, clientUploadId))
    );
    return record?.blob;
  } catch {
    return undefined;
  }
}

export async function deleteAttachmentBlob(
  chatId: string,
  clientUploadId: string
): Promise<void> {
  try {
    await transaction('readwrite', (store) => store.delete(key(chatId, clientUploadId)));
  } catch {
    // The selection is already removed from the draft; orphan cleanup is best effort.
  }
}

/** Test/host boundary: remove all browser-local unuploaded bytes. */
export async function clearAttachmentBlobs(): Promise<void> {
  try {
    await transaction('readwrite', (store) => store.clear());
  } catch {
    // Nothing to clear when IndexedDB is unavailable.
  }
}
