import { readJson, writeJson } from './storage';

/**
 * Os abastecimentos de hoje feitos neste celular: é o que a tela inicial mostra (soma dos
 * litros, quantidade de carros e a lista com o envio de cada um). Cada abastecimento vale
 * sozinho. Virou o dia, a lista zera.
 */
export interface DayRecord {
  /** O mesmo id do envio na fila: é por ele que a linha mostra "na fila" ou "enviado". */
  clientId: string;
  vehicleId: string;
  vehicleLabel: string;
  /** Número da frota (sem o prefixo do CCO), para o lote sair em negrito. */
  vehicleCode?: string;
  liters: number;
  /** Leitura do fim no visor da bomba: serve de pista para a leitura do início do próximo carro. */
  pumpEnd?: number;
  odometerKm: number | null;
  at: string;
  by: string;
  /**
   * O servidor recusou este registro. Fica gravado aqui porque o envio sai da fila quando a
   * pessoa toca em "Tirar da lista": a linha continua "recusado" e fora da soma do dia.
   */
  status?: 'recusado';
}

const KEY = 'records';
/** Chave do aplicativo 1.1.0 e anteriores, que guardava os carros dentro do turno da bomba. */
const LEGACY_KEY = 'shift';

/** Dia no relógio do celular, "AAAA-MM-DD": é ele que decide o que é "hoje". */
export function dayKey(at: number | string | Date): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Só os registros do dia de `now`, do mais antigo para o mais recente, sem repetir. */
export function recordsOfDay(list: readonly DayRecord[], now: number = Date.now()): DayRecord[] {
  const today = dayKey(now);
  const seen = new Set<string>();
  return list
    .filter((r) => {
      if (!r || typeof r.clientId !== 'string' || typeof r.at !== 'string' || !Number.isFinite(r.liters)) return false;
      if (dayKey(r.at) !== today || seen.has(r.clientId)) return false;
      seen.add(r.clientId);
      return true;
    })
    .sort((a, b) => a.at.localeCompare(b.at));
}

const stored = async (): Promise<DayRecord[]> => {
  const list = await readJson<unknown>(KEY, []);
  return Array.isArray(list) ? (list as DayRecord[]) : [];
};

/** A lista de hoje guardada no celular. */
export async function loadToday(now: number = Date.now()): Promise<DayRecord[]> {
  return recordsOfDay(await stored(), now);
}

/** Guarda um abastecimento e devolve a lista de hoje. O que é de outro dia sai do armazenamento. */
export async function addRecord(record: DayRecord, now: number = Date.now()): Promise<DayRecord[]> {
  const list = recordsOfDay([...(await stored()), record], now);
  await writeJson(KEY, list);
  return list;
}

/** Marca como recusados os registros destes ids e devolve a lista de hoje. */
export async function markRefused(ids: readonly string[], now: number = Date.now()): Promise<DayRecord[]> {
  const refused = new Set(ids);
  const list = recordsOfDay(await stored(), now).map((r) => (refused.has(r.clientId) && r.status !== 'recusado' ? { ...r, status: 'recusado' as const } : r));
  await writeJson(KEY, list);
  return list;
}

/**
 * A soma do dia: litros e carros diferentes, só do que o servidor não recusou (o mesmo carro
 * abastecido duas vezes conta um carro, como no indicador Carros do sistema). `refusedIds` são
 * os envios recusados que ainda estão na fila.
 */
export function dayTotals(list: readonly DayRecord[], refusedIds: ReadonlySet<string> = new Set()): { liters: number; cars: number; refused: Set<string> } {
  const refused = new Set(list.filter((r) => r.status === 'recusado' || refusedIds.has(r.clientId)).map((r) => r.clientId));
  const valid = list.filter((r) => !refused.has(r.clientId));
  return {
    liters: Math.round(valid.reduce((s, r) => s + r.liters, 0) * 100) / 100,
    cars: new Set(valid.map((r) => r.vehicleId)).size,
    refused,
  };
}

/**
 * Celular que já tinha o aplicativo 1.1.0: o turno aberto que ficou guardado é esquecido.
 * Os carros dele que são de hoje passam para a lista do dia, para a tela inicial continuar
 * mostrando o que já foi abastecido. Nada aqui trava a abertura: com o armazenamento
 * ilegível, a lista só começa vazia. A fila de envio não é tocada (ver sync.ts).
 */
export async function forgetLegacyShift(now: number = Date.now()): Promise<DayRecord[]> {
  try {
    const legacy = await readJson<{ records?: unknown } | null>(LEGACY_KEY, null);
    if (legacy == null) return await loadToday(now);
    const old = legacy && typeof legacy === 'object' && Array.isArray(legacy.records) ? (legacy.records as DayRecord[]) : [];
    const list = recordsOfDay([...(await stored()), ...old], now);
    await writeJson(KEY, list);
    await writeJson(LEGACY_KEY, null);
    return list;
  } catch {
    // Não deu para gravar: a lista do dia que já estava guardada continua valendo na tela.
    try {
      return await loadToday(now);
    } catch {
      return [];
    }
  }
}

// ---------------------------------------------------------------------------
// O abastecimento em andamento

/** Depois disso o carro já saiu da bomba: o que ficou guardado não é retomado. */
export const DRAFT_MAX_AGE_MS = 2 * 60 * 60_000;

/**
 * O carro que estava na bomba quando o aplicativo fechou. Vale sozinho, por até 2 horas.
 * O rascunho gravado pelo aplicativo 1.1.0 trazia também o turno: esse campo é ignorado.
 */
export interface SavedDraft<D> {
  at: number;
  draft: D;
}

/** O rascunho que ainda pode ser retomado, ou null (não há, venceu ou não tem carro). */
export function resumableDraft<D extends { vehicle: unknown }>(saved: Partial<SavedDraft<D>> | null | undefined, now: number = Date.now()): D | null {
  if (!saved || typeof saved.at !== 'number' || !saved.draft || !saved.draft.vehicle) return null;
  const age = now - saved.at;
  // Relógio do celular acertado para trás no meio do caminho não descarta o carro.
  return Math.abs(age) < DRAFT_MAX_AGE_MS ? saved.draft : null;
}
