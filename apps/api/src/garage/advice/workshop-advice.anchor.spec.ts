import { breakdownsThrough } from './breakdown-risk';
import { WorkshopAdviceService } from './workshop-advice.service';

/**
 * Carros em risco e Falhas reincidentes contam até o último dia COMPLETO com ficha de quebra, não
 * até o dia do calendário nem até o último dia com km.
 */

const iso = (d: Date) => d.toISOString().slice(0, 10);
const day = (base: string, n: number) => iso(new Date(Date.parse(`${base}T00:00:00Z`) + n * 86_400_000));

describe('breakdownsThrough: o último dia completo com ficha de quebra', () => {
  // 20 fichas por dia de 01/11 a `last`, e `lastCount` no último dia.
  const days = (last: string, lastCount: number) => {
    const out: string[] = [];
    for (let d = '2026-11-01'; d < last; d = day(d, 1)) for (let i = 0; i < 20; i++) out.push(d);
    for (let i = 0; i < lastCount; i++) out.push(last);
    return out;
  };

  it('último dia inteiro: vale ele', () => {
    expect(breakdownsThrough(days('2026-12-10', 18), '2026-12-23')).toBe('2026-12-10');
  });

  it('último dia pela metade: recua para o dia anterior com ficha', () => {
    expect(breakdownsThrough(days('2026-12-10', 3), '2026-12-23')).toBe('2026-12-09');
  });

  it('não depende do dia de hoje: com a carga parada, a data fica a mesma', () => {
    expect(breakdownsThrough(days('2026-12-10', 3), '2027-01-20')).toBe('2026-12-09');
  });

  it('ficha com data depois de hoje não conta; sem ficha, nulo', () => {
    expect(breakdownsThrough([...days('2026-12-10', 20), '2026-12-30'], '2026-12-23')).toBe('2026-12-10');
    expect(breakdownsThrough([], '2026-12-23')).toBeNull();
  });
});

describe('WorkshopAdviceService: as duas contas ancoradas no último dia completo com ficha', () => {
  let seq = 0;
  const rec = (vehicleId: string, d: string, code: string, kind = 'A') => ({
    id: `r${++seq}`,
    vehicleId,
    openedAt: new Date(`${d}T15:00:00Z`),
    kind,
    kindLabel: kind === 'S' ? 'Socorro' : 'Recolhida Anormal',
    foundCode: code,
    foundText: null,
    actions: null,
  });

  // Volume normal: 20 fichas de freio por dia, cada uma num carro fora da frota lida (não formam cadeia
  // nem entram na lista). O último dia (10/12) veio pela metade: 3 fichas.
  const filler = () => {
    const out: ReturnType<typeof rec>[] = [];
    for (let d = '2026-11-01'; d <= '2026-12-09'; d = day(d, 1)) for (let i = 0; i < 20; i++) out.push(rec(`x-${d}-${i}`, d, '1400'));
    return out;
  };
  const records = () =>
    [
      ...filler(),
      // Carro A: motor voltando três vezes; a última em 08/12.
      rec('a', '2026-11-20', '1633'),
      rec('a', '2026-12-01', '1633', 'S'),
      rec('a', '2026-12-08', '1633'),
      // O dia pela metade: 3 fichas, uma delas do carro B (motor de novo).
      rec('b', '2026-11-25', '1633'),
      rec('b', '2026-12-10', '1633'),
      rec('x-1', '2026-12-10', '1400'),
      rec('x-2', '2026-12-10', '1400'),
    ].sort((p, q) => p.openedAt.getTime() - q.openedAt.getTime());

  const vehicle = (id: string) => ({ id, code: id.toUpperCase(), model: 'O500', technology: 'DIESEL', manufacturer: 'MB', chassisCode: 'O500' });
  // Km até 19/12, depois do último dia com ficha: A e B rodando todo dia.
  const kmRows = () => {
    const out: { vehicleId: string; d: string; km: number }[] = [];
    for (const id of ['a', 'b']) for (let d = '2026-11-01'; d <= '2026-12-19'; d = day(d, 1)) out.push({ vehicleId: id, d, km: 200 });
    return out;
  };

  const make = (kmThrough = '2026-12-19') => {
    const prisma = {
      vehicle: { findMany: jest.fn(async () => [vehicle('a'), vehicle('b')]), count: jest.fn(async () => 1) },
      maintenanceRecord: { findMany: jest.fn(async () => records()) },
      maintenanceRecordMaterial: { findMany: jest.fn(async () => []) },
      $queryRaw: jest.fn(async () => kmRows().filter((r) => r.d <= kmThrough)),
    };
    const garage = { sheet: jest.fn(async () => ({ rows: [] })) };
    return { service: new WorkshopAdviceService(prisma as never, garage as never, {} as never, null), prisma };
  };

  const at = (d: string) =>
    jest.useFakeTimers({
      now: new Date(`${d}T15:00:00Z`),
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
  afterEach(() => jest.useRealTimers());

  it('Carros em risco: a data devolvida é o último dia completo com ficha, e as janelas terminam nele', async () => {
    at('2026-12-23');
    const r = await make().service.risk();
    expect(r.dataThrough).toBe('2026-12-09');
    const a = r.cars.find((c) => c.vehicleId === 'a')!;
    expect(a).toMatchObject({ breakdowns30: 3, breakdowns90: 3, returns: 2 });
    // A ficha de 10/12 (dia pela metade) não entra: B fica com a quebra de 25/11.
    expect(r.cars.find((c) => c.vehicleId === 'b')).toMatchObject({ breakdowns30: 1, breakdowns90: 1, returns: 0 });
  });

  it('Carros em risco: a mesma lista um mês depois, com a carga parada (o calendário não esvazia as janelas)', async () => {
    at('2027-01-20');
    const r = await make().service.risk();
    expect(r.dataThrough).toBe('2026-12-09');
    expect(r.cars.find((c) => c.vehicleId === 'a')).toMatchObject({ breakdowns30: 3, breakdowns90: 3, returns: 2 });
  });

  it('Carros em risco: km parado antes das fichas não tira da lista o carro que estava rodando', async () => {
    at('2026-12-23');
    // Km só até 27/11 e fichas até 09/12: nos 14 dias antes de 10/12 só há 2 dias de km (400 km,
    // abaixo dos 500 da régua). A régua conta os 14 dias até o último dia com km, e A e B seguem na lista.
    const r = await make('2026-11-27').service.risk();
    expect(r.dataThrough).toBe('2026-12-09');
    expect(r.cars.map((c) => c.vehicleId).sort()).toEqual(['a', 'b']);
    expect(r.cars.find((c) => c.vehicleId === 'a')).toMatchObject({ breakdowns30: 3, returns: 2 });
  });

  it('Falhas reincidentes: a cadeia segue aberta pelo último dia com ficha, não pelo calendário', async () => {
    at('2027-01-20');
    const { service } = make();
    const r = await service.repeats();
    expect(r.dataThrough).toBe('2026-12-09');
    expect(r.chains.map((c) => [c.vehicleId, c.times, c.days])).toEqual([['a', 3, ['2026-11-20', '2026-12-01', '2026-12-08']]]);
    // O resumo de 6 meses termina na mesma data.
    expect(r.summary.to).toBe('2026-12-09');
    expect(r.summary.from).toBe(day('2026-12-09', -182));
    // No detalhe do carro, a mesma régua.
    const mine = await service.vehicleRepeats('a');
    expect(mine.chains).toHaveLength(1);
    expect(mine.chains[0]!.times).toBe(3);
  });

  it('Falhas reincidentes: a ficha do dia pela metade espera a próxima carga (B ainda não é cadeia)', async () => {
    at('2026-12-23');
    const r = await make().service.repeats();
    expect(r.chains.map((c) => c.vehicleId)).toEqual(['a']);
  });

  it('sem ficha de quebra: data nula e listas vazias', async () => {
    at('2026-12-23');
    const { service, prisma } = make();
    prisma.maintenanceRecord.findMany.mockResolvedValue([]);
    expect(await service.risk()).toMatchObject({ dataThrough: null, cars: [], backtest: null });
    expect(await service.repeats()).toMatchObject({ dataThrough: null, chains: [] });
  });
});
