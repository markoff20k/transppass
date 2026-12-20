import { Preferences } from '@capacitor/preferences';

/**
 * Armazenamento do celular. Preferences guarda o que é pequeno (pessoas do aparelho,
 * turno aberto, lista de carros); a fila de envios, com as fotos, fica no IndexedDB.
 */
export async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const { value } = await Preferences.get({ key });
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
}

export async function writeJson(key: string, value: unknown): Promise<void> {
  if (value === null || value === undefined) await Preferences.remove({ key });
  else await Preferences.set({ key, value: JSON.stringify(value) });
}

// ---------------------------------------------------------------------------
// IndexedDB: a fila

const DB = 'abastecimento';
const STORE = 'fila';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = run(t.objectStore(STORE));
    t.oncomplete = () => {
      db.close();
      resolve(req.result);
    };
    t.onerror = () => {
      db.close();
      reject(t.error);
    };
  });
}

export const idb = {
  all: <T>() => tx<T[]>('readonly', (s) => s.getAll() as IDBRequest<T[]>),
  put: (value: unknown) => tx('readwrite', (s) => s.put(value)),
  delete: (id: string) => tx('readwrite', (s) => s.delete(id)),
};
