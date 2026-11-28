/**
 * Tiny promise wrapper around IndexedDB.
 *
 * IndexedDB is shared by every context of the extension origin (service worker,
 * offscreen document, popup, options page) and – unlike chrome.storage – can
 * store structured-cloneable FileSystemDirectoryHandle objects.
 * Only metadata and small state live here; video bytes never do.
 */
import { DB_NAME, DB_VERSION } from '../shared/constants';

export type StoreName = 'kv' | 'recordings' | 'folders';

let dbPromise: Promise<IDBDatabase> | null = null;
let factoryOverride: IDBFactory | null = null;

export function setIndexedDbFactoryForTesting(factory: IDBFactory | null): void {
  factoryOverride = factory;
  if (dbPromise) {
    dbPromise.then((db) => db.close()).catch(() => undefined);
  }
  dbPromise = null;
}

function factory(): IDBFactory {
  return factoryOverride ?? indexedDB;
}

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory().open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('recordings')) {
        const s = db.createObjectStore('recordings', { keyPath: 'id' });
        s.createIndex('startedAt', 'startedAt');
        s.createIndex('status', 'status');
      }
      if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another context upgraded the schema: drop our connection so it can proceed.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked by another connection'));
  }).catch((err) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

async function withStore<T>(
  name: StoreName,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | Promise<T>,
): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(name, mode);
    const store = tx.objectStore(name);
    let result: T;
    const out = fn(store);
    if (out instanceof Promise) {
      out.then((v) => (result = v), reject);
    } else {
      out.onsuccess = () => (result = out.result);
      out.onerror = () => reject(out.error);
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function idbGet<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
  return withStore(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
}

export function idbGetAll<T>(store: StoreName): Promise<T[]> {
  return withStore(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>);
}

export function idbPut<T>(store: StoreName, value: T, key?: IDBValidKey): Promise<IDBValidKey> {
  return withStore(store, 'readwrite', (s) => (key === undefined ? s.put(value) : s.put(value, key)));
}

export function idbDelete(store: StoreName, key: IDBValidKey): Promise<undefined> {
  return withStore(store, 'readwrite', (s) => s.delete(key));
}

/**
 * Atomic read-modify-write of one record inside a single transaction.
 * Returns the updated value (or undefined when the record does not exist and
 * `mutate` returns undefined).
 */
export async function idbUpdate<T>(
  store: StoreName,
  key: IDBValidKey,
  mutate: (current: T | undefined) => T | undefined,
  outOfLineKey = false,
): Promise<T | undefined> {
  const db = await openDb();
  return new Promise<T | undefined>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const s = tx.objectStore(store);
    let next: T | undefined;
    const getReq = s.get(key);
    getReq.onsuccess = () => {
      try {
        next = mutate(getReq.result as T | undefined);
        if (next !== undefined) {
          if (outOfLineKey) s.put(next, key);
          else s.put(next);
        }
      } catch (err) {
        tx.abort();
        reject(err);
      }
    };
    tx.oncomplete = () => resolve(next);
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB update failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB update aborted'));
  });
}

export { promisify as idbRequest };
