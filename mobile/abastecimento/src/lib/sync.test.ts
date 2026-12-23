import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueItem } from './sync';

/** A fila do celular (IndexedDB), em memória. */
const db = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));
const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      message: string,
      readonly status: number,
      readonly code: string | null = null,
      readonly offline = false,
    ) {
      super(message);
    }
  }
  return { ApiError, call: vi.fn() };
});

vi.mock('@capacitor/network', () => ({ Network: { getStatus: async () => ({ connected: true }), addListener: async () => ({ remove: async () => undefined }) } }));
vi.mock('./api', () => ({ ApiError: api.ApiError, call: api.call, ping: vi.fn(), onLastCall: () => () => undefined }));
vi.mock('./storage', () => ({
  idb: {
    all: async () => [...db.rows.values()],
    put: async (v: { id: string }) => void db.rows.set(v.id, v),
    delete: async (id: string) => void db.rows.delete(id),
  },
}));

import { enqueue, onQueue, syncNow, type QueueState } from './sync';

const SHIFT = '6f0e3c1a-1111-4222-8333-444455556666';
/** A fila como o aplicativo 1.1.0 a deixou: abertura, um abastecimento com o turno e o fechamento. */
const queue110 = (): QueueItem[] => [
  { id: SHIFT, kind: 'open', path: '/fuel/sync/shifts', shift: SHIFT, label: 'Abertura da bomba 2', createdAt: 1, status: 'pending', body: { clientId: SHIFT, keyId: 'k1', signature: 'sig-open', pump: '2', openedAt: '2026-12-22T08:00:00.000Z', openMeter: 1284512.4 } },
  { id: 'r1', kind: 'record', path: '/fuel/sync/records', shift: SHIFT, label: 'Carro 81759 · 148,6 L', createdAt: 2, status: 'pending', body: { clientId: 'r1', shiftClientId: SHIFT, keyId: 'k1', signature: 'sig-r1', vehicleId: 'v759', recordedAt: '2026-12-22T08:12:00.000Z', odometerKm: 412880, liters: 148.6, pumpStart: 0, pumpEnd: 148.6, ocr: {}, photos: {} } },
  { id: `${SHIFT}-close`, kind: 'close', path: '/fuel/sync/shifts/close', shift: SHIFT, label: 'Fechamento da bomba 2', createdAt: 3, status: 'pending', body: { clientId: SHIFT, keyId: 'k1', signature: 'sig-close', closedAt: '2026-12-22T09:00:00.000Z', closeMeter: 1284661 } },
];
const seed = (items: QueueItem[]) => items.forEach((i) => db.rows.set(i.id, structuredClone(i)));

let state: QueueState;
beforeEach(() => {
  db.rows.clear();
  api.call.mockReset().mockResolvedValue({});
  onQueue((s) => (state = s));
});

describe('fila do celular', () => {
  it('abastecimento do aplicativo 1.2.0: entra sem turno e sobe sozinho', async () => {
    await enqueue({ id: 'n1', kind: 'record', path: '/fuel/sync/records', label: 'Carro 81742 · 182,5 L', body: { clientId: 'n1', liters: 182.5 } });
    await syncNow();
    expect(api.call).toHaveBeenCalledWith('/fuel/sync/records', { body: { clientId: 'n1', liters: 182.5 }, timeoutMs: 60_000 });
    expect(db.rows.size).toBe(0);
    expect(state.pending).toBe(0);
  });

  it('fila deixada pelo 1.1.0: sobe na ordem, com os corpos exatamente como foram gravados', async () => {
    const before = queue110();
    seed(before);
    await syncNow();
    expect(api.call.mock.calls.map((c) => c[0])).toEqual(['/fuel/sync/shifts', '/fuel/sync/records', '/fuel/sync/shifts/close']);
    expect(api.call.mock.calls.map((c) => c[1].body)).toEqual(before.map((i) => i.body));
    // O abastecimento antigo continua levando o turno e a assinatura feita com ele.
    expect(api.call.mock.calls[1]![1].body).toMatchObject({ shiftClientId: SHIFT, signature: 'sig-r1' });
    expect(db.rows.size).toBe(0);
    expect(state).toMatchObject({ pending: 0, rejected: [] });
  });

  it('fila antiga e abastecimento novo juntos: o novo não espera nem depende dos antigos', async () => {
    seed(queue110());
    // O servidor recusa a abertura antiga: os envios que dependiam dela ficam recusados, o novo sobe.
    api.call.mockImplementation(async (path: string) => {
      if (path === '/fuel/sync/shifts') throw new api.ApiError('Assinatura inválida.', 400);
      return {};
    });
    await enqueue({ id: 'n1', kind: 'record', path: '/fuel/sync/records', label: 'Carro 81742 · 182,5 L', body: { clientId: 'n1', liters: 182.5 } });
    await syncNow();
    expect(db.rows.has('n1')).toBe(false);
    expect(state.pending).toBe(0);
    expect(state.rejected.map((r) => r.id).sort()).toEqual([SHIFT, `${SHIFT}-close`, 'r1'].sort());
    for (const r of state.rejected) expect(r.error).not.toMatch(/turno/i);
  });

  it('envio antigo que o servidor não tem como aceitar (a abertura não existe mais): fica recusado, e o novo sobe', async () => {
    // Só o abastecimento e o fechamento antigos ficaram na fila; a abertura não está no celular nem no servidor.
    seed(queue110().slice(1));
    api.call.mockImplementation(async (_path: string, opts: { body: { clientId: string } }) => {
      if (opts.body.clientId !== 'n1') throw new api.ApiError('A abertura do turno ainda não chegou.', 409, 'FUEL_SHIFT_PENDING');
      return {};
    });
    await enqueue({ id: 'n1', kind: 'record', path: '/fuel/sync/records', label: 'Carro 81742 · 182,5 L', body: { clientId: 'n1', liters: 182.5 } });
    await syncNow();
    expect(db.rows.has('n1')).toBe(false);
    expect(state.pending).toBe(0);
    expect(state.rejected.map((r) => r.id).sort()).toEqual([`${SHIFT}-close`, 'r1'].sort());
    // Nem o motivo de cada um nem o aviso da fila repetem o texto do servidor.
    for (const r of state.rejected) expect(r.error).not.toMatch(/turno|encerrante|abertura/i);
    expect(state.lastError ?? '').not.toMatch(/turno|encerrante/i);
  });

  it('envio antigo com a abertura ainda na fila deste celular: espera, sem recusar', async () => {
    // Relógio do celular acertado para trás: a abertura ficou depois do abastecimento na ordem da fila.
    const [open, record] = queue110();
    seed([{ ...record!, createdAt: 1 }, { ...open!, createdAt: 2 }]);
    api.call.mockRejectedValue(new api.ApiError('A abertura do turno ainda não chegou.', 409, 'FUEL_SHIFT_PENDING'));
    await syncNow();
    expect(api.call).toHaveBeenCalledTimes(1);
    expect(state).toMatchObject({ pending: 2, rejected: [] });
    expect(state.lastError).not.toMatch(/turno|encerrante/i);
  });

  it('motivo do servidor que fala do que o aplicativo não tem mais vira um texto próprio', async () => {
    seed(queue110());
    api.call.mockImplementation(async (path: string) => {
      if (path === '/fuel/sync/shifts/close') throw new api.ApiError('O encerrante de fechamento é menor que o da abertura (1.284.512,4 L).', 422);
      return {};
    });
    await syncNow();
    expect(state.rejected).toHaveLength(1);
    expect(state.rejected[0]!.error).toBe('Envio da versão anterior do aplicativo recusado pelo servidor.');
  });

  it('sem sinal: tudo fica na fila, na ordem, para a próxima tentativa', async () => {
    seed(queue110());
    api.call.mockRejectedValue(new api.ApiError('Sem sinal com o servidor.', 0, null, true));
    await syncNow();
    expect(api.call).toHaveBeenCalledTimes(1);
    expect(state).toMatchObject({ pending: 3, online: false });
    expect(state.rejected).toEqual([]);
  });
});
