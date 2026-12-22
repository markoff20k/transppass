import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { PendingRules, type DerivedPending } from './pending.rules';
import { PENDING_CATALOG, severityAt } from './pending.catalog';
import type { NearToleranceWindow } from '../dashboard/preventive-burndown';

const CAR_ID = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-04T15:00:00.000Z');

/** Janela de 277.500 km (limite 278.500) com o carro a 250 km do limite. */
const near: NearToleranceWindow = {
  vehicleId: CAR_ID,
  vehicleCode: '759',
  ccoPrefix: '81759',
  schedule: null,
  packageName: 'B',
  triggerKm: 277_500,
  limitKm: 278_500,
  kmNow: 278_250,
  kmPastLimit: -250,
  since: '2026-12-03',
};
const past: NearToleranceWindow = { ...near, kmNow: 278_820, kmPastLimit: 320 };

/** Só a regra da tolerância: a conta do km vem pronta do serviço do burndown. */
function build(nearTolerance: jest.Mock) {
  const rules = new PendingRules({} as never, {} as never, { nearTolerance } as never);
  return (now = NOW) => (rules as unknown as { tolerance(now: Date): Promise<DerivedPending[]> }).tolerance(now);
}
const run = (windows: NearToleranceWindow[]) => build(jest.fn().mockResolvedValue(windows))();

describe('Pendência da preventiva no limite do km', () => {
  it('perto do limite: avisa o PCM, com gatilho, limite e quanto falta', async () => {
    const [item, ...rest] = await run([near]);
    expect(rest).toHaveLength(0);
    expect(item).toEqual({
      key: `prevtol:${CAR_ID}:277500`,
      kind: 'tolerance',
      title: 'Carro 759: preventiva B perto de vencer a tolerância',
      detail: 'Gatilho 277.500 km, limite 278.500 km; carro em 278.250 km (faltam 250 km).',
      vehicleCode: '759',
      href: '/preventiva',
      entity: 'Vehicle',
      entityId: CAR_ID,
      // Começo do dia de Brasília em que o km entrou na faixa de aviso.
      since: new Date('2026-12-03T03:00:00.000Z'),
      floor: undefined,
    });
    expect(PENDING_CATALOG.tolerance.teams).toEqual(['PCM']);
    expect(PENDING_CATALOG.tolerance.escalateTo).toEqual(['MANUTENCAO', 'GESTAO']);
    expect(severityAt(PENDING_CATALOG.tolerance, item!.since, new Date(item!.since.getTime() + 3 * 86_400_000), NOW, item!.floor)).toBe('warning');
  });

  it('passou do limite: mesma chave, texto de tolerância vencida e já nasce crítica', async () => {
    const [item] = await run([past]);
    expect(item).toMatchObject({
      key: `prevtol:${CAR_ID}:277500`,
      title: 'Carro 759: preventiva B passou da tolerância',
      detail: 'Gatilho 277.500 km, limite 278.500 km; carro em 278.820 km (+320 km).',
      floor: 'critical',
    });
    expect(severityAt(PENDING_CATALOG.tolerance, item!.since, new Date(item!.since.getTime() + 3 * 86_400_000), NOW, item!.floor)).toBe('critical');
  });

  it('em cima do limite ainda é "perto": faltam 0 km', async () => {
    const [item] = await run([{ ...near, kmNow: 278_500, kmPastLimit: 0 }]);
    expect(item!.title).toBe('Carro 759: preventiva B perto de vencer a tolerância');
    expect(item!.detail).toContain('(faltam 0 km)');
    expect(item!.floor).toBeUndefined();
  });

  it('parada programada entra no texto; parada em execução tira o carro da lista', async () => {
    const items = await run([
      { ...near, schedule: { id: 's-1', status: 'PLANNED' } },
      { ...past, vehicleId: 'v-2', vehicleCode: '760', schedule: { id: 's-2', status: 'CONFIRMED' } },
      { ...past, vehicleId: 'v-3', vehicleCode: '761', schedule: { id: 's-3', status: 'IN_EXECUTION' } },
    ]);
    expect(items.map((i) => i.vehicleCode)).toEqual(['759', '760']);
    expect(items[0]!.detail).toBe('Gatilho 277.500 km, limite 278.500 km; carro em 278.250 km (faltam 250 km). Parada já programada.');
    expect(items[1]!.detail).toBe('Gatilho 277.500 km, limite 278.500 km; carro em 278.820 km (+320 km). Parada já programada.');
  });

  describe('quando a conta do km falha', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it('não derruba as outras regras: registra e devolve vazio', async () => {
      const tolerance = build(jest.fn().mockRejectedValue(new Error('banco fora')));
      await expect(tolerance()).resolves.toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('banco fora'));
    });

    it('falha passageira mantém a última lista boa (não fecha e reabre os avisos)', async () => {
      const nearTolerance = jest.fn().mockResolvedValueOnce([near]).mockRejectedValue(new Error('banco fora'));
      const tolerance = build(nearTolerance);
      const good = await tolerance(NOW);
      await expect(tolerance(new Date(NOW.getTime() + 60_000))).resolves.toEqual(good);
      // Passada uma hora sem conseguir a conta, a lista velha deixa de valer.
      await expect(tolerance(new Date(NOW.getTime() + 61 * 60_000))).resolves.toEqual([]);
    });
  });
});
