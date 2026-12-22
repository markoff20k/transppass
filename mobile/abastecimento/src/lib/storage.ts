import { Preferences } from '@capacitor/preferences';

/**
 * Armazenamento do celular. Preferences guarda o que é pequeno (pessoas do aparelho,
 * abastecimentos de hoje, lista de carros); a fila de envios e o abastecimento em andamento, com
 * as fotos, ficam no IndexedDB.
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
// IndexedDB: a fila e o abastecimento em andamento

const DB = 'abastecimento';
const STORE = 'fila';
/** Uma linha só (id "atual"): o carro que está na bomba, para o aplicativo retomar se fechar. */
const DRAFT = 'rascunho';
const DRAFT_ID = 'atual';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Versão 2: entrou o rascunho. A fila da versão 1 fica como está, com o que já tinha.
    const req = indexedDB.open(DB, 2);
    req.onupgradeneeded = () => {
      for (const name of [STORE, DRAFT]) {
        if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>, store = STORE): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = run(t.objectStore(store));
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

/** O abastecimento em andamento. Falha de armazenamento não trava a tela: só não há o que retomar. */
export const draftStore = {
  load: <T>() =>
    tx<({ id: string } & T) | undefined>('readonly', (s) => s.get(DRAFT_ID) as IDBRequest<({ id: string } & T) | undefined>, DRAFT).catch(() => undefined),
  save: (value: object) => tx('readwrite', (s) => s.put({ ...value, id: DRAFT_ID }), DRAFT).then(() => undefined, () => undefined),
  clear: () => tx('readwrite', (s) => s.delete(DRAFT_ID), DRAFT).then(() => undefined, () => undefined),
};
