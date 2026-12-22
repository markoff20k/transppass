import { beforeEach, describe, expect, it, vi } from 'vitest';

/** O armazenamento do celular (Preferences), em memória. */
const store = vi.hoisted(() => new Map<string, string>());
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: store.get(key) ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => void store.set(key, value),
    remove: async ({ key }: { key: string }) => void store.delete(key),
  },
}));

import { loadCurrent, loadSetup, loadUsers } from './device';
import { Preferences } from '@capacitor/preferences';
import { DRAFT_MAX_AGE_MS, addRecord, dayKey, dayTotals, forgetLegacyShift, loadToday, markRefused, recordsOfDay, resumableDraft, type DayRecord } from './today';

const put = (key: string, value: unknown) => store.set(key, JSON.stringify(value));
const get = (key: string) => (store.has(key) ? JSON.parse(store.get(key)!) : undefined);

/** Meio-dia de 22/12/2026 no relógio do celular. */
const NOON = new Date(2026, 11, 22, 12, 0, 0).getTime();
const at = (h: number, m = 0, day = 22) => new Date(2026, 11, day, h, m, 0).toISOString();
const rec = (clientId: string, when: string, liters = 150, extra: Partial<DayRecord> = {}): DayRecord => ({
  clientId,
  vehicleId: `v-${clientId}`,
  vehicleLabel: '81759',
  vehicleCode: '759',
  liters,
  pumpEnd: 1284.6,
  odometerKm: 412880,
  at: when,
  by: 'Marcos',
  ...extra,
});

/** O que o aplicativo 1.1.0 deixava guardado no celular com um turno aberto. */
const state110 = () => {
  put('users', [{ userId: 'u1', name: 'Marcos Almeida', email: 'marcos@teste', keyId: 'k1', sealed: { salt: 's', iv: 'i', cipher: 'c' }, tries: 0, tokens: null }]);
  put('current', 'u1');
  put('server', 'https://transppass.online/api');
  put('setup', {
    at: at(5),
    data: { pumps: [{ pump: '2', lastCloseMeter: 1284512.4, lastClosedAt: null, openShift: null }], vehicles: [], serverTime: at(5) },
  });
  put('shift', {
    clientId: '6f0e3c1a-1111-4222-8333-444455556666',
    pump: '2',
    openedAt: at(22, 10, 21),
    openMeter: 1284512.4,
    openedBy: 'Marcos Almeida',
    records: [rec('ontem', at(23, 40, 21), 171.2), rec('hoje-1', at(5, 12), 148.6), rec('hoje-2', at(6, 3), 182.5, { vehicleLabel: '81742', vehicleCode: '742', pumpEnd: 1467.1 })],
  });
};

beforeEach(() => store.clear());

describe('dia do celular', () => {
  it('a chave do dia segue o relógio do celular', () => {
    expect(dayKey(new Date(2026, 11, 22, 0, 0, 1))).toBe('2026-12-22');
    expect(dayKey(new Date(2026, 11, 22, 23, 59, 59))).toBe('2026-12-22');
    expect(dayKey(new Date(2027, 0, 3, 8, 0, 0))).toBe('2027-01-03');
  });
  it('só os registros de hoje, na ordem em que foram feitos, sem repetir', () => {
    const list = [rec('b', at(9)), rec('ontem', at(23, 59, 21)), rec('a', at(5)), rec('b', at(9))];
    expect(recordsOfDay(list, NOON).map((r) => r.clientId)).toEqual(['a', 'b']);
  });
  it('virou o dia, a lista zera', () => {
    const list = [rec('a', at(5)), rec('b', at(23, 59))];
    expect(recordsOfDay(list, new Date(2026, 11, 23, 0, 0, 30).getTime())).toEqual([]);
  });
  it('o que está guardado estragado não derruba a tela', () => {
    expect(recordsOfDay([null, {}, rec('a', at(5))] as unknown as DayRecord[], NOON).map((r) => r.clientId)).toEqual(['a']);
  });
});

describe('lista de hoje guardada no celular', () => {
  it('guarda o abastecimento e devolve a lista de hoje', async () => {
    await addRecord(rec('a', at(5)), NOON);
    const list = await addRecord(rec('b', at(11, 30), 182.5), NOON);
    expect(list.map((r) => r.clientId)).toEqual(['a', 'b']);
    expect(await loadToday(NOON)).toEqual(list);
  });
  it('o que é de ontem sai do armazenamento no primeiro registro do dia', async () => {
    put('records', [rec('ontem', at(22, 0, 21))]);
    expect(await loadToday(NOON)).toEqual([]);
    await addRecord(rec('a', at(5)), NOON);
    expect(get('records').map((r: DayRecord) => r.clientId)).toEqual(['a']);
  });
  it('armazenamento com outro formato: começa vazio', async () => {
    put('records', { nada: true });
    expect(await loadToday(NOON)).toEqual([]);
  });
});

describe('registro recusado pelo servidor', () => {
  it('a marca fica gravada na lista do dia, mesmo depois de o envio sair da fila', async () => {
    await addRecord(rec('a', at(5), 148.6), NOON);
    await addRecord(rec('b', at(6), 182.5), NOON);
    const list = await markRefused(['b', 'de-outro-dia'], NOON);
    expect(list.map((r) => [r.clientId, r.status])).toEqual([['a', undefined], ['b', 'recusado']]);
    // Reabrir o aplicativo (ou tirar o envio da fila) não faz a linha voltar a "enviado".
    expect((await loadToday(NOON)).find((r) => r.clientId === 'b')!.status).toBe('recusado');
  });
  it('recusado não entra na soma dos litros nem na contagem de carros', () => {
    const list = [rec('a', at(5), 148.6), rec('b', at(6), 182.5, { status: 'recusado' }), rec('c', at(7), 100)];
    // "c" foi recusado agora e ainda está na fila; "b" já saiu dela.
    const totals = dayTotals(list, new Set(['c']));
    expect(totals).toMatchObject({ liters: 148.6, cars: 1 });
    expect([...totals.refused].sort()).toEqual(['b', 'c']);
  });
  it('o mesmo carro abastecido duas vezes conta um carro', () => {
    const list = [rec('a', at(5), 100, { vehicleId: 'v759' }), rec('b', at(9), 60.3, { vehicleId: 'v759' }), rec('c', at(10), 150, { vehicleId: 'v742' })];
    expect(dayTotals(list)).toMatchObject({ liters: 310.3, cars: 2 });
    expect(dayTotals([])).toMatchObject({ liters: 0, cars: 0 });
  });
});

describe('celular que já tinha o aplicativo 1.1.0', () => {
  it('o turno guardado é esquecido, e os carros de hoje passam para a lista do dia', async () => {
    state110();
    const list = await forgetLegacyShift(NOON);
    expect(list.map((r) => r.clientId)).toEqual(['hoje-1', 'hoje-2']);
    expect(store.has('shift')).toBe(false);
    expect(get('records').map((r: DayRecord) => r.clientId)).toEqual(['hoje-1', 'hoje-2']);
    // O fim do último abastecimento de hoje segue servindo de pista para a próxima leitura.
    expect(list[list.length - 1]!.pumpEnd).toBe(1467.1);
  });
  it('pessoas, pessoa escolhida, lista de carros e endereço do servidor continuam como estavam', async () => {
    state110();
    await forgetLegacyShift(NOON);
    expect((await loadUsers()).map((u) => u.userId)).toEqual(['u1']);
    expect(await loadCurrent()).toBe('u1');
    expect((await loadSetup())?.data.pumps).toHaveLength(1);
    expect(get('server')).toBe('https://transppass.online/api');
  });
  it('rodar de novo não muda nada (a segunda abertura do aplicativo)', async () => {
    state110();
    const first = await forgetLegacyShift(NOON);
    await addRecord(rec('novo', at(11, 50)), NOON);
    const again = await forgetLegacyShift(NOON);
    expect(again.map((r) => r.clientId)).toEqual([...first.map((r) => r.clientId), 'novo']);
  });
  it('turno de ontem, sem carro de hoje: a lista começa vazia', async () => {
    put('shift', { clientId: 's', pump: '1', openedAt: at(20, 0, 21), openMeter: 10, openedBy: 'Ana', records: [rec('ontem', at(21, 0, 21))] });
    expect(await forgetLegacyShift(NOON)).toEqual([]);
    expect(store.has('shift')).toBe(false);
  });
  it('turno guardado estragado não trava a abertura', async () => {
    store.set('shift', '{isto não é json');
    await expect(forgetLegacyShift(NOON)).resolves.toEqual([]);
    put('shift', { clientId: 's', records: 'x' });
    await expect(forgetLegacyShift(NOON)).resolves.toEqual([]);
    expect(store.has('shift')).toBe(false);
  });
  it('falha ao gravar a lista: os carros de hoje que já estavam guardados continuam na tela', async () => {
    state110();
    put('records', [rec('a', at(5))]);
    const set = vi.spyOn(Preferences, 'set').mockRejectedValueOnce(new Error('armazenamento cheio'));
    const list = await forgetLegacyShift(NOON);
    set.mockRestore();
    expect(list.map((r) => r.clientId)).toEqual(['a']);
  });
  it('celular novo, sem nada guardado', async () => {
    await expect(forgetLegacyShift(NOON)).resolves.toEqual([]);
    expect(store.size).toBe(0);
  });
});

describe('carro em andamento', () => {
  const draft = { vehicle: { id: 'v742' }, pumpStart: 1102.1 };
  it('vale sozinho, por até 2 horas', () => {
    expect(resumableDraft({ at: NOON - 60_000, draft }, NOON)).toBe(draft);
    expect(resumableDraft({ at: NOON - DRAFT_MAX_AGE_MS + 1, draft }, NOON)).toBe(draft);
    expect(resumableDraft({ at: NOON - DRAFT_MAX_AGE_MS, draft }, NOON)).toBeNull();
  });
  it('o rascunho gravado pelo 1.1.0 (com o turno) é retomado do mesmo jeito', () => {
    const saved = { id: 'atual', shift: '6f0e3c1a-1111-4222-8333-444455556666', at: NOON - 5 * 60_000, draft };
    expect(resumableDraft(saved, NOON)).toBe(draft);
  });
  it('sem carro, sem data ou sem nada guardado: não há o que retomar', () => {
    expect(resumableDraft({ at: NOON, draft: { vehicle: null } }, NOON)).toBeNull();
    expect(resumableDraft({ draft } as never, NOON)).toBeNull();
    expect(resumableDraft(undefined, NOON)).toBeNull();
    expect(resumableDraft(null, NOON)).toBeNull();
  });
});
