/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import { MKBF_TARGET_KM_BY_TECHNOLOGY, mkbfTargetOfScope } from '@app/shared';
import {
  buildDataCoverageTools,
  cumulativeMkbf,
  DAILY_MAX_DAYS,
  DAY_MAX_FAILURES,
  DAY_MAX_LINES,
  DAY_MAX_PARTIAL,
  DAY_MAX_RETAINED,
  groupOf,
  MAX_OUT_CHARS,
  MKBF_MAX_MONTHS,
  NO_DATA,
  throughLine,
} from './data-coverage';

const NOW = new Date(2026, 11, 22, 10, 0, 0); // 22/12/2026, hora local
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const plus = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return iso(d);
};
const daysOf = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to; d = plus(d, 1)) out.push(d);
  return out;
};

const CARS = [
  { id: 'v-759', code: '759', ccoPrefix: '81759', plate: 'FLP7356', lot: 'E8', technology: 'DIESEL', vehicleClass: 'PADRON', manufacturer: 'Mercedes-Benz', model: 'O500', application: 'FROTA' },
  { id: 'v-760', code: '760', ccoPrefix: '81760', plate: 'FLP7357', lot: 'E8', technology: 'EBUS', vehicleClass: 'PADRON', manufacturer: 'BYD', model: 'e-Bus', application: 'FROTA' },
  { id: 'v-015', code: '015', ccoPrefix: '80015', plate: 'GHX1A23', lot: 'AR9', technology: 'DIESEL', vehicleClass: 'ARTICULADO', manufacturer: 'Mercedes-Benz', model: 'O500', application: 'FROTA' },
];

const THROUGH = { km: '2026-12-17', failures: '2026-12-21', trips: '2026-12-20', rescues: '2026-12-21', records: '2026-12-20', consumptionDiesel: '2026-12-17', consumptionEbus: '2026-12-16', availability: '2026-12-21' };

type WidgetOver = Record<string, any>;

/** O cartão de mentira: devolve o que o teste configurou para o tipo, com o período pedido como usado por padrão. */
function world(opts: { widgets?: Record<string, WidgetOver | ((q: any) => WidgetOver)>; through?: Partial<typeof THROUGH> | Record<string, string | null>; lastKm?: string | null; mkbf?: (from: Date, to: Date, scope?: unknown) => { kmTraveled: number; unscheduledReturns: number }; availDays?: any[]; batches?: any[]; batchCount?: number; day?: any; cars?: any; opThrough?: string | null; fuel?: number } = {}) {
  const lastKm = opts.lastKm === undefined ? '2026-12-17' : opts.lastKm;
  const build = jest.fn(async (q: any) => {
    const conf = opts.widgets?.[q.kind];
    const over = typeof conf === 'function' ? conf(q) : (conf ?? {});
    const w = { kind: q.kind, from: q.from, to: q.to, value: null, previous: null, unit: 'km', detail: null, higherIsBetter: true, vehicleCode: null, used: { from: q.from, to: q.to }, fellBack: false, series: null, ...over };
    return q.kind === 'mkbf' ? { ...mkbfTargetsOf(q, w.used), ...w } : w;
  });
  // A meta do cartão MKBF como o WidgetsService a devolve: a da tecnologia do recorte, ou, com as
  // duas tecnologias, o MKBF de cada uma no período usado (a mesma conta, nos carros de cada uma).
  const mkbfTargetsOf = (q: any, used: { from: string; to: string }) => {
    const cars = CARS.filter((c) => (q.vehicleId ? c.id === q.vehicleId : (!q.lots || q.lots.includes(c.lot)) && (!q.technologies || q.technologies.includes(c.technology))));
    const mkbfTarget = mkbfTargetOfScope(cars.map((c) => c.technology));
    if (mkbfTarget !== null || !cars.length) return { mkbfTarget };
    const mkbfByTechnology = (['DIESEL', 'EBUS'] as const).map((technology) => {
      const ids = cars.filter((c) => c.technology === technology).map((c) => c.id);
      const r = opts.mkbf ? opts.mkbf(new Date(`${used.from}T00:00:00`), new Date(`${used.to}T23:59:59.999`), ids) : { kmTraveled: 0, unscheduledReturns: 0 };
      const value = r.unscheduledReturns > 0 ? Math.round(r.kmTraveled / r.unscheduledReturns) : null;
      const target = MKBF_TARGET_KM_BY_TECHNOLOGY[technology];
      return { technology, vehicles: ids.length, kmTraveled: r.kmTraveled, breakdowns: r.unscheduledReturns, mkbf: value, target, onTarget: value === null ? null : value >= target };
    });
    return { mkbfTarget: null, mkbfByTechnology };
  };
  const mkbf = jest.fn(async (from: Date, to: Date, scope?: unknown) => {
    const r = opts.mkbf ? opts.mkbf(from, to, scope) : { kmTraveled: 0, unscheduledReturns: 0 };
    return { ...r, mkbf: r.unscheduledReturns > 0 ? Math.round(r.kmTraveled / r.unscheduledReturns) : null, periodStart: from.toISOString(), periodEnd: to.toISOString() };
  });
  const prisma = {
    vehicle: {
      findMany: jest.fn(async ({ where }: any) => {
        if (where?.id?.in) return CARS.filter((c) => where.id.in.includes(c.id));
        if (where?.lot?.in || where?.technology?.in) return CARS.filter((c) => (!where.lot || where.lot.in.includes(c.lot)) && (!where.technology || where.technology.in.includes(c.technology)));
        return CARS;
      }),
      count: jest.fn(async () => CARS.length),
    },
    odometerReading: {
      findFirst: jest.fn(async ({ where }: any) => (lastKm && new Date(`${lastKm}T12:00:00`) < where.readAt.lt ? { readAt: new Date(`${lastKm}T12:00:00`) } : lastKm ? { readAt: new Date(where.readAt.lt.getTime() - 43_200_000) } : null)),
      aggregate: jest.fn(async () => ({ _min: { readAt: new Date(2024, 0, 1, 12) } })),
    },
    // Sem ficha de quebra importada nesta base de mentira: o corte do MKBF (mkbfThrough) fica só pelo km.
    failureEvent: { aggregate: jest.fn(async () => ({ _min: { reportedAt: new Date(2024, 0, 1, 12) }, _max: { reportedAt: new Date(2026, 11, 20, 12) } })), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    lineTripDay: { aggregate: jest.fn(async () => ({ _min: { date: new Date('2024-01-01T00:00:00Z') } })) },
    consumptionReading: { aggregate: jest.fn(async () => ({ _min: { date: new Date('2024-01-01T00:00:00Z') } })) },
    vehicleLineDay: { aggregate: jest.fn(async () => ({ _min: { date: new Date('2024-01-01T00:00:00Z') }, _max: { date: opts.opThrough === null ? null : new Date(`${opts.opThrough ?? '2026-12-21'}T00:00:00Z`) } })) },
    maintenanceRecord: { aggregate: jest.fn(async () => ({ _max: { openedAt: new Date(2026, 11, 21, 9) } })) },
    fuelRecord: { aggregate: jest.fn(async () => ({ _min: { recordedAt: opts.fuel ? new Date(2026, 11, 19, 8) : null }, _max: { recordedAt: opts.fuel ? new Date(2026, 11, 21, 8) : null }, _count: { _all: opts.fuel ?? 0 } })) },
    integrationBatch: { findMany: jest.fn(async () => opts.batches ?? []), count: jest.fn(async () => opts.batchCount ?? opts.batches?.length ?? 0) },
  };
  const dashboard = { dataThroughAll: jest.fn(async () => ({ ...THROUGH, ...(opts.through ?? {}) })) };
  const availability = {
    days: jest.fn(async () => opts.availDays ?? []),
    cars: jest.fn(async () => opts.cars ?? null),
    bounds: jest.fn(async () => ({ first: '2024-01-01', last: '2026-12-21' })),
  };
  const board = { day: jest.fn(async (date: string) => opts.day ?? { date, holiday: null, fleet: { covered: 0, programmed: null, estimated: true, vehicles: 0, scheduled: 0, pct: null, note: null }, failures: [], trips: [], tripsTotal: { planned: 0, lost: 0, pct: null } }) };
  const tools = buildDataCoverageTools({ prisma: prisma as never, widgets: { build } as never, dashboard: dashboard as never, metrics: { mkbf } as never, board: board as never, availability: availability as never, now: () => NOW });
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  const run = async (name: string, input: Record<string, unknown>) => {
    const parsed = tool(name).schema.safeParse(input);
    if (!parsed.success) throw new Error(`entrada inválida: ${JSON.stringify(parsed.error.issues)}`);
    return (await tool(name).run(parsed.data)) as Record<string, any>;
  };
  return { tools, tool, run, build, mkbf, prisma, dashboard, availability, board };
}

/** Um dia de disponibilidade: `down` minutos parados numa base de 100 carros × 23 h, `notReady` retidos. */
const availDay = (date: string, down: number, notReady: number) => ({ date, fleet: 100, carDays: 100, baseMinutes: 100 * 23 * 60, targetMinutes: 100 * 23 * 60 * 0.93, targetRateSum: 93, downMinutes: down, plannedMinutes: 600, reserveMinutes: 0, notReady });
const kmSeries = (rows: [string, number, number][]) => ({ bucket: 'day', points: rows.map(([key, km, failures]) => ({ key, value: failures, aux: { km, failures } })) });

describe('ferramentas: declaração', () => {
  it('quatro ferramentas, com descrição, schema e rótulo em português', () => {
    const { tools } = world();
    expect(tools.map((t) => t.name)).toEqual(['cobertura_dos_dados', 'serie_diaria', 'dia_da_operacao', 'mkbf_cartao']);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(200);
      expect((t.inputSchema as any).additionalProperties).toBe(false);
    }
    expect(tools[1]!.label({ de: '2026-12-01', ate: '2026-12-22', carro: '81759' })).toBe('Operação dia a dia do carro 81759 de 01/12 a 22/12');
    expect(tools[3]!.label({ de: '2026-01-01', ate: '2026-12-22', abrir: 'mes' })).toBe('MKBF mês a mês de 01/01 a 22/12');
    expect(tools[1]!.schema.safeParse({ de: '01/12/2026', ate: '2026-12-22' }).success).toBe(false);
    expect(tools[3]!.schema.safeParse({ de: '2026-12-01', ate: '2026-12-22', abrir: 'semana' }).success).toBe(false);
  });
});

describe('cobertura_dos_dados', () => {
  it('a linha "Dados recebidos" é a do Dashboard: fontes do mesmo dia juntas, do dia mais antigo ao mais novo', () => {
    expect(throughLine(THROUGH)).toBe('Dados recebidos: recarga dos elétricos até 16/12 · km, diesel até 17/12 · viagens, OS do histórico até 20/12 · socorros, fichas de quebra até 21/12');
    expect(throughLine({ km: null, failures: null })).toBeNull();
  });

  it('cada fonte com o último dia, há quantos dias está sem dado e para que cartão vale', async () => {
    const { run, dashboard } = world({ fuel: 5 });
    const out = await run('cobertura_dos_dados', {});
    expect(dashboard.dataThroughAll).toHaveBeenCalledTimes(1);
    expect(out.hoje).toBe('22/12/2026');
    expect(out.linhaDoDashboard).toBe(throughLine(THROUGH));
    const by = (start: string) => out.dados.find((f: any) => f.dado.startsWith(start));
    expect(by('km rodado')).toMatchObject({ dadosDesde: '01/01/2024', dadosAte: '17/12/2026', diasDesdeAUltimaAtualizacao: 5 });
    expect(by('fichas de quebra')).toMatchObject({ dadosAte: '21/12/2026', diasDesdeAUltimaAtualizacao: 1 });
    expect(by('eventos do CCO')).toMatchObject({ dadosAte: '20/12/2026' });
    expect(by('viagens')).toMatchObject({ dadosAte: '20/12/2026' });
    expect(by('consumo de diesel')).toMatchObject({ dadosAte: '17/12/2026' });
    expect(by('consumo elétrico')).toMatchObject({ dadosAte: '16/12/2026', diasDesdeAUltimaAtualizacao: 6 });
    expect(by('operação')).toMatchObject({ dadosAte: '21/12/2026' });
    expect(by('disponibilidade')).toMatchObject({ dadosAte: '21/12/2026' });
    // Atrasadas: só quem está há mais de 1 dia sem dado.
    expect(out.atrasadas.some((a: string) => a === 'km rodado: até 17/12/2026')).toBe(true);
    // A frase da data é a única pronta para o usuário; o resto é campo de trabalho ou nota interna.
    expect(out.dadosAte).toBe('17/12/2026');
    expect(out.fraseParaOUsuario).toBe('Dados atualizados até 17/12.');
    expect(out.regra).toMatch(/^Nota interna \(não repita ao usuário\)/);
    expect(out.atrasadas.some((a: string) => a.startsWith('fichas de quebra'))).toBe(false);
    expect(out.abastecimentosPeloAplicativo).toEqual({ registros: 5, de: '19/12/2026', ate: '21/12/2026' });
    expect(out.fichaDeManutencaoMaisRecente).toBe('21/12/2026');
  });

  it('fonte sem dado nunca vira data nem zero; sem remessa da integração, diz que não há contagem de recusadas', async () => {
    const { run } = world({ through: { consumptionEbus: null, trips: null } });
    const out = await run('cobertura_dos_dados', {});
    const ebus = out.dados.find((f: any) => f.dado.startsWith('consumo elétrico'));
    expect(ebus).toMatchObject({ dadosAte: null, diasDesdeAUltimaAtualizacao: null, situacao: 'Sem dados no sistema' });
    expect(out.linhaDoDashboard).not.toContain('recarga');
    expect(out.atualizacoesAutomaticas).toBe('Nenhuma atualização automática registrada.');
    expect(out.abastecimentosPeloAplicativo).toBe('Sem registros do aplicativo de abastecimento');
  });

  it('remessas da integração: as últimas, com aceitas e recusadas, e "mostrando N de M"', async () => {
    const batch = (h: number, rejected: number) => ({ endpoint: 'rodagem', receivedAt: new Date(2026, 11, 22, h, 5), finishedAt: new Date(2026, 11, 22, h, 6), received: 500, accepted: 500 - rejected, rejected });
    const { run } = world({ batches: [batch(6, 12), batch(5, 0)], batchCount: 40 });
    const out = await run('cobertura_dos_dados', {});
    expect(out.atualizacoesAutomaticas).toMatchObject({ total: 40, mostrando: '2 de 40' });
    expect(out.atualizacoesAutomaticas.ultimas[0]).toEqual({ tipo: 'km, operação por linha e consumo', em: '22/12/2026 06:05', linhas: 500, aceitas: 488, recusadas: 12 });
  });
});

describe('mkbf_cartao', () => {
  const card = (over: WidgetOver = {}) => ({ value: 3791, previous: 3500, previousRange: { from: '2026-11-14', to: '2026-11-30' }, detail: '2.430.031 km ÷ 641 quebras', used: { from: '2026-12-01', to: '2026-12-17' }, fellBack: true, ...over });
  // Km até 17/12; fichas até 21/12: 30 quebras por dia.
  const mkbfOf = (from: Date, to: Date) => {
    const days = daysOf(iso(from), iso(to));
    return { kmTraveled: days.filter((d) => d <= '2026-12-17').length * 142_943, unscheduledReturns: days.length * 30 };
  };

  it('o número é o do cartão, no período que o cartão usou; km e quebras vêm da mesma consulta (metrics.mkbf)', async () => {
    const { run, build, mkbf } = world({ widgets: { mkbf: card() }, mkbf: mkbfOf });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-22' });
    expect(build).toHaveBeenCalledWith({ kind: 'mkbf', from: '2026-12-01', to: '2026-12-22' });
    // A consulta do número: do começo de 01/12 ao fim de 17/12 (o último dia com km), frota inteira.
    const [from, to, scope] = mkbf.mock.calls[0]!;
    expect([iso(from), from.getHours(), iso(to), to.getHours(), to.getMinutes(), scope]).toEqual(['2026-12-01', 0, '2026-12-17', 23, 59, undefined]);
    expect(out).toMatchObject({
      recorte: 'frota inteira',
      periodo: { pedido: '01/12/2026 a 22/12/2026', usado: '01/12/2026 a 17/12/2026', encurtado: true },
      kmAte: '17/12/2026',
      fichasDeQuebraAte: '21/12/2026',
      mkbfKm: 3791,
      km: 17 * 142_943,
      quebras: 17 * 30,
      conta: '2.430.031 km ÷ 641 quebras',
      periodoAnterior: { periodo: '14/11/2026 a 30/11/2026', mkbfKm: 3500, variacaoPct: 8.3 },
    });
    expect(out.periodo.motivo).toContain('17/12/2026');
  });

  // Km e quebras por carro e por dia: o diesel quebra mais, o elétrico roda mais entre quebras.
  const PER_CAR: Record<string, { km: number; breakdowns: number }> = { 'v-759': { km: 240, breakdowns: 0.05 }, 'v-015': { km: 260, breakdowns: 0.05 }, 'v-760': { km: 220, breakdowns: 0.02 } };
  const byCar = (from: Date, to: Date, scope?: unknown) => {
    const ids = scope === undefined ? Object.keys(PER_CAR) : typeof scope === 'string' ? [scope] : (scope as string[]);
    const days = daysOf(iso(from), iso(to)).length;
    return { kmTraveled: ids.reduce((s, id) => s + PER_CAR[id]!.km, 0) * days, unscheduledReturns: Math.round(ids.reduce((s, id) => s + PER_CAR[id]!.breakdowns, 0) * days) };
  };

  it('frota inteira (diesel e elétrico): sem meta única; as duas metas e o MKBF de cada tecnologia, somando o km e as quebras do cartão', async () => {
    // 100 dias: diesel 50.000 km ÷ 10 quebras = 5.000 (na meta); elétrico 22.000 km ÷ 2 = 11.000 (na meta de 10.000).
    const { run } = world({ widgets: { mkbf: { value: 6000, detail: '72.000 km ÷ 12 quebras', used: { from: '2026-06-01', to: '2026-09-08' } } }, mkbf: byCar });
    const out = await run('mkbf_cartao', { de: '2026-06-01', ate: '2026-09-08' });
    expect(out).toMatchObject({ recorte: 'frota inteira', mkbfKm: 6000, km: 72_000, quebras: 12, metaKm: null, metasPorTecnologiaKm: { diesel: 5000, eletrico: 10_000 } });
    expect(out.semMetaUnica).toContain('5.000 km no diesel e 10.000 km no elétrico');
    // Nenhuma meta inventada para o conjunto.
    expect(out).not.toHaveProperty('atingiuAMeta');
    expect(out.mkbfPorTecnologia).toEqual([
      { tecnologia: 'Diesel', carros: 2, km: 50_000, quebras: 10, mkbfKm: 5000, metaKm: 5000, atingiuAMeta: true },
      { tecnologia: 'Elétrico', carros: 1, km: 22_000, quebras: 2, mkbfKm: 11_000, metaKm: 10_000, atingiuAMeta: true },
    ]);
    const sum = (k: 'km' | 'quebras') => out.mkbfPorTecnologia.reduce((s: number, t: any) => s + t[k], 0);
    expect([sum('km'), sum('quebras')]).toEqual([out.km, out.quebras]);
    expect(JSON.stringify(out)).not.toContain('4000');
  });

  it('recorte de uma tecnologia e carro: a meta é a da tecnologia (diesel 5.000, elétrico 10.000)', async () => {
    const run = (input: Record<string, unknown>, value: number) => world({ widgets: { mkbf: { value, used: { from: '2026-06-01', to: '2026-09-08' } } }, mkbf: byCar }).run('mkbf_cartao', { de: '2026-06-01', ate: '2026-09-08', ...input });
    const diesel = await run({ tecnologia: 'diesel' }, 5000);
    expect(diesel).toMatchObject({ metaKm: 5000, atingiuAMeta: true });
    const ebus = await run({ tecnologia: 'eletrico' }, 9000);
    expect(ebus).toMatchObject({ metaKm: 10_000, atingiuAMeta: false });
    // Um carro só: a meta da tecnologia dele, e 9.000 km bate a do diesel e não a do elétrico.
    expect(await run({ carro: '81759' }, 9000)).toMatchObject({ recorte: 'carro 81759', metaKm: 5000, atingiuAMeta: true });
    expect(await run({ carro: '81760' }, 9000)).toMatchObject({ recorte: 'carro 81760', metaKm: 10_000, atingiuAMeta: false });
    for (const out of [diesel, ebus]) {
      expect(out).not.toHaveProperty('mkbfPorTecnologia');
      expect(out).not.toHaveProperty('semMetaUnica');
    }
  });

  it('fichas de dias ainda sem km ficam fora da conta e a saída diz quantas são (a divergência da auditoria)', async () => {
    const { run, mkbf } = world({ widgets: { mkbf: card() }, mkbf: mkbfOf });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-22' });
    // Segunda consulta: de 18/12 a 22/12, só para contar as fichas que esperam o km.
    const [from, to] = mkbf.mock.calls[1]!;
    expect([iso(from), iso(to)]).toEqual(['2026-12-18', '2026-12-22']);
    // A contagem segue como dado (o modelo não soma ao número); a explicação é nota interna e a frase ao usuário é só a data.
    expect(out.quebrasAindaSemKm).toMatchObject({ fichas: 150, de: '18/12/2026', ate: '22/12/2026' });
    expect(out.quebrasAindaSemKm.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): .*não cite essa contagem/);
    expect(out.fraseParaOUsuario).toBe('Dados atualizados até 17/12.');
    expect(out.quebras).toBe(510); // nunca 660
    expect(out.fichasAtrasadas).toBeUndefined();
  });

  it('km que chegou e ficha que não: alerta, e a mesma conta só nos dias com as duas fontes', async () => {
    const { run } = world({
      widgets: { mkbf: card({ value: 4359, used: { from: '2026-12-01', to: '2026-12-19' } }) },
      through: { km: '2026-12-19', failures: '2026-12-14' },
      mkbf: (from, to) => ({ kmTraveled: daysOf(iso(from), iso(to)).length * 80_000, unscheduledReturns: daysOf(iso(from), iso(to)).filter((d) => d <= '2026-12-14').length * 25 }),
    });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-19' });
    expect(out.mkbfKm).toBe(4359); // o número do cartão não é trocado
    expect(out.fichasAtrasadas.alerta).toContain('De 15/12/2026 a 19/12/2026 há km e nenhuma ficha');
    expect(out.fichasAtrasadas.ateOUltimoDiaComKmEFicha).toMatchObject({ periodo: '01/12/2026 a 14/12/2026', km: 14 * 80_000, quebras: 14 * 25, mkbfKm: 3200 });
  });

  it('série: o MKBF acumulado que o gráfico do cartão desenha; o último ponto é o número do cartão', async () => {
    const series = kmSeries([['2026-12-01', 100_000, 0], ['2026-12-02', 100_000, 40], ['2026-12-03', 100_000, 10]]);
    const { run } = world({ widgets: { mkbf: card({ value: 6000, used: { from: '2026-12-01', to: '2026-12-03' }, fellBack: false, series }) }, mkbf: () => ({ kmTraveled: 300_000, unscheduledReturns: 50 }) });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-03' });
    expect(out.serie.colunas).toEqual(['dia', 'km', 'quebras', 'mkbfAcumulado']);
    // Antes da primeira quebra não há ponto; depois, km somados ÷ quebras somadas.
    expect(out.serie.pontos).toEqual([['2026-12-01', 100_000, 0, null], ['2026-12-02', 100_000, 40, 5000], ['2026-12-03', 100_000, 10, 6000]]);
    expect(out.serie.pontos.at(-1)[3]).toBe(out.mkbfKm);
    expect(out.serie.menorAcumulado).toEqual({ dia: '2026-12-02', mkbfKm: 5000 });
    expect(out.serie.diaComMaisQuebras).toEqual({ dia: '2026-12-02', quebras: 40 });
    expect(out.serie.total).toBe(3);
    expect(out.serie.nota).toBeUndefined();
    // A regra é a do gráfico (apps/web/src/lib/mkbf-series.ts): a mesma conta ponto a ponto.
    expect(cumulativeMkbf([{ key: 'a', km: 10, failures: 0 }, { key: 'b', km: null, failures: null }, { key: 'c', km: 30, failures: 2 }]).map((p) => p.mkbf)).toEqual([null, null, 20]);
  });

  it('série que não fecha com o cartão (ficha de carro fora da frota): a diferença é dita', async () => {
    const series = kmSeries([['2026-12-01', 100_000, 10], ['2026-12-02', 100_000, 10]]);
    const { run } = world({ widgets: { mkbf: card({ value: 9091, used: { from: '2026-12-01', to: '2026-12-02' }, fellBack: false, series }) }, mkbf: () => ({ kmTraveled: 200_000, unscheduledReturns: 22 }) });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-02' });
    expect(out.serie.nota).toContain('somam 20 quebras e o cartão 22');
    // A diferença é conta do modelo, não frase da resposta.
    expect(out.serie.nota).toMatch(/^Nota interna \(não repita ao usuário\)/);
  });

  it('série mais longa que o período usado: a nota da diferença não sai (ela somaria outra janela)', async () => {
    const series = kmSeries([['2026-12-01', 100_000, 100], ['2026-12-02', 100_000, 10]]);
    const { run } = world({ widgets: { mkbf: card({ value: 9091, used: { from: '2026-12-02', to: '2026-12-02' }, fellBack: true, series }) }, mkbf: () => ({ kmTraveled: 100_000, unscheduledReturns: 11 }) });
    const out = await run('mkbf_cartao', { de: '2026-12-02', ate: '2026-12-03' });
    expect(out.serie?.nota).toBeUndefined();
  });

  it('sem km no período: "Sem dados para este período", com o que o cartão mostra no lugar; nunca zero', async () => {
    const { run } = world({ widgets: { mkbf: card({ value: 3900, used: { from: '2026-12-15', to: '2026-12-17' } }) }, mkbf: () => ({ kmTraveled: 390_000, unscheduledReturns: 100 }) });
    const out = await run('mkbf_cartao', { de: '2026-12-20', ate: '2026-12-22' });
    expect(out.semDados).toBe(`${NO_DATA}. Dados atualizados até 17/12.`);
    expect(out.mkbfKm).toBeUndefined();
    expect(out.kmAte).toBe('17/12/2026');
    expect(out.oCartaoMostra).toMatchObject({ periodo: '15/12/2026 a 17/12/2026', mkbfKm: 3900 });
    expect(out.dadosAte).toBe('17/12/2026');
    // Km à frente do último dia que o cartão conta: a data dita é a do cartão, com a do km ao lado, nunca
    // "Sem dados... atualizados até" um dia de dentro do próprio período perguntado.
    const ahead = world({ through: { km: '2026-12-19' }, widgets: { mkbf: card({ value: 3900, used: { from: '2026-11-30', to: '2026-12-09' } }) }, mkbf: () => ({ kmTraveled: 390_000, unscheduledReturns: 100 }) });
    const late = await ahead.run('mkbf_cartao', { de: '2026-12-11', ate: '2026-12-19' });
    expect(late.semDados).toBe(`${NO_DATA}. Km atualizados até 19/12; fichas de quebra até 09/12.`);
    expect(late.dadosAte).toBe('09/12/2026');
  });

  it('período sem km e sem ficha (antes do começo dos dados): sem dados, sem número', async () => {
    const { run } = world({ widgets: { mkbf: { value: null } } });
    const out = await run('mkbf_cartao', { de: '2023-01-01', ate: '2023-03-31' });
    expect(out.semDados).toMatch(/^Sem dados para este período/);
    expect('mkbfKm' in out).toBe(false);
  });

  it('rodou sem quebrar: MKBF nulo com a frase, não zero', async () => {
    const { run } = world({ widgets: { mkbf: { value: null, detail: 'Sem quebra no período · 1.754 km rodados' } }, mkbf: () => ({ kmTraveled: 1754, unscheduledReturns: 0 }) });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-10', carro: '81759' });
    expect(out).toMatchObject({ recorte: 'carro 81759', mkbfKm: null, km: 1754, quebras: 0 });
    expect(out.nota).toMatch(/^Sem quebra no período/);
    expect(out.atingiuAMeta).toBeUndefined();
  });

  it.each(['81759', '8 1759', '759', 'FLP-7356', 'flp7356'])('carro pelo prefixo do CCO, número interno ou placa (%s): o cartão e a consulta recebem o mesmo carro', async (ref) => {
    const { run, build, mkbf } = world({ widgets: { mkbf: { value: 2000 } }, mkbf: () => ({ kmTraveled: 4000, unscheduledReturns: 2 }) });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-10', carro: ref });
    expect(build.mock.calls[0]![0]).toMatchObject({ kind: 'mkbf', vehicleId: 'v-759' });
    expect(mkbf.mock.calls[0]![2]).toBe('v-759');
    expect(out.recorte).toBe('carro 81759');
  });

  it('carro que não existe: "não encontrado", nunca MKBF da frota nem zero', async () => {
    const { run, build } = world();
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-10', carro: '99999' });
    expect(out.encontrado).toBe(false);
    expect(out.erro).toContain('não encontrado');
    expect(build).not.toHaveBeenCalled();
  });

  it('lote: o filtro vai ao cartão e a consulta soma só os carros do lote; lote sem carro não vira a frota', async () => {
    const { run, build, mkbf } = world({ widgets: { mkbf: { value: 5000, scope: { vehicles: 2, fleet: 3 } } }, mkbf: () => ({ kmTraveled: 10_000, unscheduledReturns: 2 }) });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-10', lote: 'e8' });
    expect(build.mock.calls[0]![0]).toMatchObject({ lots: ['E8'] });
    expect(mkbf.mock.calls[0]![2]).toEqual(['v-759', 'v-760']);
    expect(out.recorte).toBe('lote E8 (2 de 3 carros da frota)');
    const none = await world().run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-10', lote: 'ZZ' });
    expect(none.erro).toContain('Nenhum carro da frota no recorte');
  });

  it('abrir por mês: cada mês termina no último dia com km dentro dele; mês sem km é "sem dados", nunca zero', async () => {
    const { run, mkbf } = world({
      widgets: { mkbf: card({ value: 3800, used: { from: '2026-10-01', to: '2026-12-17' } }) },
      lastKm: '2026-12-17',
      mkbf: (from, to) => ({ kmTraveled: daysOf(iso(from), iso(to)).length * 80_000, unscheduledReturns: daysOf(iso(from), iso(to)).length * 20 }),
    });
    // Só o diesel: a meta de cada mês é a da tecnologia (5.000 km), e 4.000 km não bate.
    const out = await run('mkbf_cartao', { de: '2026-10-01', ate: '2026-12-22', abrir: 'mes', tecnologia: 'diesel' });
    expect(out.porMes.colunas).toEqual(['mes', 'km', 'quebras', 'mkbfKm', 'atingiuAMeta', 'obs']);
    expect(out.porMes.metaKm).toBe(5000);
    expect(out.porMes.meses).toEqual([
      ['2026-10', 31 * 80_000, 31 * 20, 4000, false, null],
      ['2026-11', 30 * 80_000, 30 * 20, 4000, false, null],
      ['2026-12', 17 * 80_000, 17 * 20, 4000, false, 'parcial: 01/12 a 17/12'],
    ]);
    // Dezembro: a consulta vai de 01/12 ao fim de 17/12, o último dia com km (a regra do cartão).
    const dec = mkbf.mock.calls.find(([from, to]) => iso(from) === '2026-12-01' && iso(to) === '2026-12-17');
    expect(dec).toBeDefined();
    expect(out.porMes.total).toBe(3);
    expect(out.serie).toBeUndefined();

    const w2 = world({ widgets: { mkbf: card({ used: { from: '2026-12-01', to: '2026-12-17' } }) }, lastKm: null, mkbf: () => ({ kmTraveled: 1, unscheduledReturns: 1 }) });
    const semKm = await w2.run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-22', abrir: 'mes' });
    // Frota inteira (as duas tecnologias): a linha sem dado tem as colunas de cada tecnologia, todas nulas.
    expect(semKm.porMes.meses).toEqual([['2026-12', null, null, null, null, null, null, null, NO_DATA]]);
  });

  it('abrir por mês na frota inteira: sem coluna de meta única; cada mês traz o MKBF do diesel e do elétrico contra a meta de cada um', async () => {
    const { run } = world({ widgets: { mkbf: { value: 6000, used: { from: '2026-06-01', to: '2026-07-31' } } }, mkbf: byCar });
    const out = await run('mkbf_cartao', { de: '2026-06-01', ate: '2026-07-31', abrir: 'mes' });
    expect(out.porMes.colunas).toEqual(['mes', 'km', 'quebras', 'mkbfKm', 'mkbfDieselKm', 'dieselAtingiuAMeta', 'mkbfEletricoKm', 'eletricoAtingiuAMeta', 'obs']);
    expect(out.porMes.metasKm).toEqual({ diesel: 5000, eletrico: 10_000 });
    expect(out.porMes).not.toHaveProperty('metaKm');
    // Junho, 30 dias: diesel 15.000 km ÷ 3 = 5.000 (bate); elétrico 6.600 km ÷ 1 = 6.600 (não bate os 10.000).
    expect(out.porMes.meses[0]).toEqual(['2026-06', 21_600, 4, 5400, 5000, true, 6600, false, null]);
  });

  it('abrir por mês: além do teto, corta os meses mais antigos e diz "mostrando N de M"', async () => {
    const { run } = world({ widgets: { mkbf: card({ used: { from: '2024-01-01', to: '2026-12-17' } }) }, mkbf: () => ({ kmTraveled: 80_000, unscheduledReturns: 20 }) });
    const out = await run('mkbf_cartao', { de: '2024-01-01', ate: '2026-12-22', abrir: 'mes' });
    expect(out.porMes.meses).toHaveLength(MKBF_MAX_MONTHS);
    expect(out.porMes.meses.at(-1)[0]).toBe('2026-12');
    expect(out.porMes).toMatchObject({ total: 36, mostrando: `${MKBF_MAX_MONTHS} de 36` });
    expect(out.porMes.cortados).toContain('12 meses mais antigos');
  });

  it('abrir por grupo: o cartão com o filtro de cada grupo, melhor primeiro, grupo pequeno avisado', async () => {
    const { run, build } = world({
      widgets: { mkbf: (q: any) => ({ value: q.lots?.[0] === 'E8' ? 5095 : q.lots?.[0] === 'AR9' ? 3762 : 4359, used: { from: '2026-12-01', to: '2026-12-17' }, fellBack: true }) },
      mkbf: (_f, _t, scope) => (Array.isArray(scope) && scope.length === 2 ? { kmTraveled: 794_779, unscheduledReturns: 156 } : { kmTraveled: 722_317, unscheduledReturns: 192 }),
    });
    const out = await run('mkbf_cartao', { de: '2026-12-01', ate: '2026-12-22', abrir: 'grupo', por: 'lote' });
    expect(build.mock.calls.map((c) => (c[0] as any).lots?.[0] ?? 'frota').sort()).toEqual(['AR9', 'E8', 'frota']);
    // E8 tem diesel e elétrico: sem meta única. AR9 é só diesel: meta de 5.000 km, que 3.762 km não bate.
    expect(out.porGrupo.colunas).toEqual(['grupo', 'carros', 'km', 'quebras', 'mkbfKm', 'metaKm', 'atingiuAMeta', 'obs']);
    expect(out.porGrupo.grupos).toEqual([['E8', 2, 794_779, 156, 5095, null, null, null], ['AR9', 1, 722_317, 192, 3762, 5000, false, null]]);
    expect(out.porGrupo.total).toBe(2);
    expect(out.porGrupo.nota).toContain('menos de 5 carros');
    expect(groupOf(CARS[1] as never, 'tecnologia')).toMatchObject({ label: 'Elétrico', filter: { technologies: ['EBUS'] } });
    expect(groupOf(CARS[0] as never, 'modelo')).toMatchObject({ label: 'Mercedes-Benz O500', filter: { makeModels: [{ manufacturer: 'Mercedes-Benz', model: 'O500' }] } });
  });

  it('avisos de mudança na forma de lançar fichas chegam à saída', async () => {
    const notes = ['O período atravessa jul/2026: as quebras passaram de cerca de 290 para cerca de 920 por mês'];
    const { run } = world({ widgets: { mkbf: card({ notes }) }, mkbf: mkbfOf });
    expect((await run('mkbf_cartao', { de: '2026-06-01', ate: '2026-12-22' })).avisosDeRegistro).toEqual(notes);
  });
});

describe('serie_diaria', () => {
  const dec = (to: string) => daysOf('2026-12-01', to);
  const widgets = () => ({
    breakdowns: { value: 510, used: { from: '2026-12-01', to: '2026-12-17' }, fellBack: true, series: kmSeries(dec('2026-12-17').map((d) => [d, 90_000, 30])) },
    lostTrips: { value: 4000, detail: '90.000 programadas · 4,4% perdidas', used: { from: '2026-12-01', to: '2026-12-20' }, fellBack: true, series: { bucket: 'day', points: dec('2026-12-20').map((d) => ({ key: d, value: 200, aux: { planned: 4500, lost: 200 } })) } },
    availability: { value: 91.3, target: 93, hoursPerCar: 21, used: { from: '2026-12-01', to: '2026-12-21' }, fellBack: true },
    consumptionDiesel: { value: 1.634, detail: '335 carros · 25 acima da faixa', used: { from: '2026-12-01', to: '2026-12-17' }, fellBack: true, series: { bucket: 'day', points: dec('2026-12-17').map((d) => ({ key: d, value: 1.634 })) } },
    consumptionEbus: { value: 1.401, detail: '109 carros · 6 acima da faixa', used: { from: '2026-12-01', to: '2026-12-16' }, fellBack: true, series: { bucket: 'day', points: dec('2026-12-16').map((d) => ({ key: d, value: 1.401 })) } },
  });
  const availDays = dec('2026-12-21').map((d, n) => availDay(d, n === 4 ? 40_000 : 12_000, n === 4 ? 30 : 8));
  const mkbf = (from: Date, to: Date) => {
    const days = daysOf(iso(from), iso(to));
    return { kmTraveled: days.filter((d) => d <= '2026-12-17').length * 90_000, unscheduledReturns: days.length * 30 };
  };

  it('uma linha por dia com os pontos do gráfico de cada cartão; dia sem remessa vem null, nunca zero', async () => {
    const { run, build, availability } = world({ widgets: widgets(), availDays, mkbf });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-22' });
    expect(build.mock.calls.map((c) => (c[0] as any).kind).sort()).toEqual(['availability', 'breakdowns', 'consumptionDiesel', 'consumptionEbus', 'lostTrips']);
    // A disponibilidade dia a dia sai do mesmo serviço do cartão, no período que o cartão usou.
    expect(availability.days).toHaveBeenCalledWith('2026-12-01', '2026-12-21', undefined);
    expect(out.passo).toBe('por dia');
    expect(out.colunas).toEqual(['dia', 'diaDaSemana', 'quebras', 'km', 'viagensProgramadas', 'viagensPerdidas', 'disponibilidadePct', 'frotaAptaNaSaidaPct', 'carrosRetidosNaSaida', 'dieselKmPorLitro', 'eletricoKwhPorKm']);
    expect(out.linhas).toHaveLength(22);
    expect(out.linhas[0]).toEqual(['2026-12-01', 'ter', 30, 90_000, 4500, 200, 91.3, 92, 8, 1.63, 1.4]);
    expect(out.linhas[4].slice(6, 9)).toEqual([71, 70, 30]); // 05/12: 40.000 min parados em 138.000; 30 retidos
    // 17/12: último dia do elétrico foi 16/12; 18/12: sem km; 21/12: sem viagens; 22/12: nada.
    expect(out.linhas[16]).toEqual(['2026-12-17', 'qui', 30, 90_000, 4500, 200, 91.3, 92, 8, 1.63, null]);
    expect(out.linhas[17]).toEqual(['2026-12-18', 'sex', null, null, 4500, 200, 91.3, 92, 8, null, null]);
    expect(out.linhas[20]).toEqual(['2026-12-21', 'seg', null, null, null, null, 91.3, 92, 8, null, null]);
    expect(out.linhas[21]).toEqual(['2026-12-22', 'ter', null, null, null, null, null, null, null, null, null]);
  });

  it('cobertura à vista: o período usado e até que dia há dado de cada fonte', async () => {
    const { run } = world({ widgets: widgets(), availDays, mkbf });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-22' });
    expect(out.cobertura).toEqual([
      { dado: 'km e quebras', usado: '01/12/2026 a 17/12/2026', encurtado: true, dadosAte: '17/12/2026', fichasDeQuebraAte: '21/12/2026' },
      { dado: 'viagens', usado: '01/12/2026 a 20/12/2026', encurtado: true, dadosAte: '20/12/2026' },
      { dado: 'disponibilidade e frota apta na saída', usado: '01/12/2026 a 21/12/2026', encurtado: true, dadosAte: '21/12/2026' },
      { dado: 'consumo de diesel', usado: '01/12/2026 a 17/12/2026', encurtado: true, dadosAte: '17/12/2026' },
      { dado: 'consumo elétrico', usado: '01/12/2026 a 16/12/2026', encurtado: true, dadosAte: '16/12/2026' },
    ]);
    expect(out.notas[0]).toBe('O período inclui hoje (22/12/2026): o dia em andamento é parcial.');
    expect(out.notas[1]).toMatch(/^Nota interna \(não repita ao usuário\): há 150 fichas de quebra em 18\/12\/2026 a 22\/12\/2026/);
    expect(out.fraseParaOUsuario).toBe('Dados atualizados até 17/12.');
  });

  it('meta do MKBF nos totais: a da tecnologia do recorte; frota inteira não tem meta única e a saída diz isso', async () => {
    const totals = async (input: Record<string, unknown>) => (await world({ widgets: widgets(), availDays, mkbf }).run('serie_diaria', { de: '2026-12-01', ate: '2026-12-22', metricas: ['quebras'], ...input })).totais;
    const fleet = await totals({});
    expect(fleet.metaMkbfKm).toBeNull();
    expect(fleet.metaMkbfNota).toContain('5.000 km no diesel e 10.000 km no elétrico');
    expect(await totals({ tecnologia: 'diesel' })).toMatchObject({ metaMkbfKm: 5000 });
    expect(await totals({ tecnologia: 'eletrico' })).toMatchObject({ metaMkbfKm: 10_000 });
    expect(await totals({ carro: '81760' })).toMatchObject({ metaMkbfKm: 10_000 });
    expect(await totals({ tecnologia: 'diesel' })).not.toHaveProperty('metaMkbfNota');
  });

  it('totais = os números dos cartões (metrics.mkbf no período usado; valor e meta do cartão de disponibilidade)', async () => {
    const { run, mkbf: spy } = world({ widgets: widgets(), availDays, mkbf });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-22' });
    const [from, to] = spy.mock.calls[0]!;
    expect([iso(from), iso(to)]).toEqual(['2026-12-01', '2026-12-17']);
    expect(out.totais).toMatchObject({
      km: 17 * 90_000,
      quebras: 510,
      mkbfKm: 3000,
      // Frota inteira: sem meta única de MKBF.
      metaMkbfKm: null,
      viagensProgramadas: 20 * 4500,
      viagensPerdidas: 4000,
      disponibilidadePct: 91.3,
      metaDisponibilidadePct: 93,
      diasComDado: 21,
      dieselKmPorLitro: 1.63,
      eletricoKwhPorKm: 1.4,
    });
    // Frota apta na saída: a mesma soma do cartão (carros aptos ÷ frota, somados os dias).
    expect(out.totais.frotaAptaNaSaidaPct).toBe(Math.round((1 - (20 * 8 + 30) / 2100) * 1000) / 10);
    expect(out.totais.carrosRetidosNaSaidaMediaPorDia).toBe(9);
    expect(out.totais.horasDePreventivaApuradas).toBe(210);
  });

  it('destaques calculados no período inteiro', async () => {
    const w = widgets();
    w.breakdowns.series.points[7] = { key: '2026-12-08', value: 50, aux: { km: 91_547, failures: 50 } };
    const { run } = world({ widgets: w, availDays, mkbf });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-22' });
    expect(out.destaques.maisQuebras).toEqual({ dia: '2026-12-08', valor: 50 });
    expect(out.destaques.piorDisponibilidade).toEqual({ dia: '2026-12-05', valor: 71 });
    expect(out.destaques.maisCarrosRetidosNaSaida).toEqual({ dia: '2026-12-05', valor: 30 });
  });

  it('km que chegou e ficha que não: quebras vem null nesses dias (não zero) e a nota avisa', async () => {
    const w = widgets();
    w.breakdowns.series = kmSeries(dec('2026-12-17').map((d) => [d, 90_000, d <= '2026-12-14' ? 30 : 0]));
    const { run } = world({ widgets: w, availDays, mkbf, through: { failures: '2026-12-14' } });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-17', metricas: ['quebras'] });
    expect(out.linhas[13]).toEqual(['2026-12-14', 'seg', 30, 90_000]);
    expect(out.linhas[14]).toEqual(['2026-12-15', 'ter', null, 90_000]);
    const late = out.notas.find((n: string) => n.includes('há km e nenhuma ficha'));
    expect(late).toMatch(/^Nota interna \(não repita ao usuário\): .*De 15\/12\/2026 a 17\/12\/2026 há km e nenhuma ficha/);
    expect(late).toContain('Ao usuário, só: "Km atualizados até 17/12; fichas de quebra até 14/12. O MKBF pode cair quando as quebras desses dias entrarem."');
  });

  it('janela que o cartão recuou inteira (sem dado no período): "Sem dados para este período" e até onde há dado', async () => {
    const { run, mkbf: spy } = world({
      widgets: {
        breakdowns: { value: 90, used: { from: '2026-12-15', to: '2026-12-17' }, fellBack: true, series: kmSeries([['2026-12-15', 1, 1]]) },
        lostTrips: { value: 600, used: { from: '2026-12-18', to: '2026-12-20' }, fellBack: true },
      },
      mkbf,
    });
    const out = await run('serie_diaria', { de: '2026-12-21', ate: '2026-12-22', metricas: ['quebras', 'viagens'] });
    expect(out.cobertura).toEqual([
      { dado: 'km e quebras', semDados: NO_DATA, dadosAte: '17/12/2026' },
      { dado: 'viagens', semDados: NO_DATA, dadosAte: '20/12/2026' },
    ]);
    expect(out.totais).toMatchObject({ km: null, quebras: null, mkbfKm: null });
    expect(out.totais.viagensPerdidas).toBeUndefined();
    expect(out.linhas).toEqual([['2026-12-21', 'seg', null, null, null, null], ['2026-12-22', 'ter', null, null, null, null]]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('métricas pedidas: só os cartões delas são consultados', async () => {
    const { run, build, availability } = world({ widgets: widgets(), availDays, mkbf });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-10', metricas: ['disponibilidade'] });
    expect(build.mock.calls.map((c) => (c[0] as any).kind)).toEqual(['availability']);
    expect(availability.days).toHaveBeenCalledTimes(1);
    expect(out.colunas).toEqual(['dia', 'diaDaSemana', 'disponibilidadePct', 'frotaAptaNaSaidaPct', 'carrosRetidosNaSaida']);
    expect(out.notas.at(-1)).toBe('Só as métricas pedidas (disponibilidade); as outras não foram consultadas.');
  });

  it('operação que parou antes: avisa que os dias seguintes saem só das OS do sistema', async () => {
    const { run } = world({ widgets: widgets(), availDays, mkbf, opThrough: '2026-12-08' });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-22', metricas: ['disponibilidade'] });
    expect(out.notas.some((n: string) => n.startsWith('Nota interna (não repita ao usuário): a operação por carro, linha e dia vai até 08/12/2026. De 09/12/2026 a 21/12/2026'))).toBe(true);
  });

  it('um carro pelo prefixo do CCO: o cartão recebe o carro; viagens perdidas são as das fichas dele', async () => {
    const { run, build, availability, mkbf: spy } = world({
      widgets: {
        breakdowns: { value: 1, series: kmSeries([['2026-12-01', 250, 1], ['2026-12-02', 240, 0]]) },
        lostTrips: { value: 3, detail: 'somadas das fichas do carro', series: { bucket: 'day', points: [{ key: '2026-12-01', value: 3 }, { key: '2026-12-02', value: 0 }] } },
        availability: { value: 95.2, target: 93 },
        consumptionDiesel: { value: 2.1, series: { bucket: 'day', points: [{ key: '2026-12-01', value: 2.1 }, { key: '2026-12-02', value: null }] } },
        consumptionEbus: { value: null, detail: 'carro a diesel: sem recarga elétrica' },
      },
      availDays: [availDay('2026-12-01', 0, 0), availDay('2026-12-02', 0, 0)],
      mkbf: () => ({ kmTraveled: 490, unscheduledReturns: 1 }),
    });
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-02', carro: '759' });
    expect(build.mock.calls.every((c) => (c[0] as any).vehicleId === 'v-759')).toBe(true);
    expect(availability.days).toHaveBeenCalledWith('2026-12-01', '2026-12-02', 'v-759');
    expect(spy.mock.calls[0]![2]).toBe('v-759');
    expect(out.recorte).toBe('carro 81759');
    expect(out.colunas).toEqual(['dia', 'diaDaSemana', 'quebras', 'km', 'viagensPerdidasPelasFichas', 'disponibilidadePct', 'frotaAptaNaSaidaPct', 'carrosRetidosNaSaida', 'dieselKmPorLitro']);
    expect(out.linhas[0]).toEqual(['2026-12-01', 'ter', 1, 250, 3, 100, 100, 0, 2.1]);
    expect(out.cobertura.at(-1)).toMatchObject({ dado: 'consumo elétrico', semDados: 'carro a diesel: sem recarga elétrica' });
    expect(out.totais.viagensPerdidasPelasFichas).toBe(3);
    expect(JSON.stringify(out)).not.toContain('"759"');
  });

  it('carro inexistente: não encontrado, sem consultar cartão nenhum', async () => {
    const { run, build } = world();
    const out = await run('serie_diaria', { de: '2026-12-01', ate: '2026-12-02', carro: 'XYZ0000' });
    expect(out.encontrado).toBe(false);
    expect(build).not.toHaveBeenCalled();
  });

  it('um dia só: totais do dia, sem linhas (os 7 dias que o cartão desenha não são do período)', async () => {
    const { run } = world({
      widgets: { breakdowns: { value: 50, series: kmSeries(daysOf('2026-12-02', '2026-12-08').map((d) => [d, 90_000, 30])) }, lostTrips: { value: 295, detail: '4.490 programadas · 6,6% perdidas', series: { bucket: 'day', points: daysOf('2026-12-02', '2026-12-08').map((d) => ({ key: d, value: 200, aux: { planned: 4490, lost: 200 } })) } } },
      mkbf: () => ({ kmTraveled: 91_547, unscheduledReturns: 50 }),
    });
    const out = await run('serie_diaria', { de: '2026-12-08', ate: '2026-12-08', metricas: ['quebras', 'viagens'] });
    expect(out.passo).toBe('um dia (sem série)');
    expect(out.linhas).toBeUndefined();
    expect(out.totais).toMatchObject({ km: 91_547, quebras: 50, mkbfKm: 1831, viagensPerdidas: 295, contaDasViagens: '4.490 programadas · 6,6% perdidas' });
    expect(out.totais.viagensProgramadas).toBeUndefined();
    expect(out.notas.some((n: string) => n.includes('dia_da_operacao'))).toBe(true);
  });

  it(`acima de ${DAILY_MAX_DAYS} dias a série vai por mês, como o gráfico do cartão`, async () => {
    const months = ['2026-01', '2026-02', '2026-03', '2026-04'];
    const { run } = world({
      widgets: {
        breakdowns: { value: 2800, series: { bucket: 'month', points: months.map((m) => ({ key: m, value: 700, aux: { km: 2_400_000, failures: 700 } })) } },
        availability: { value: 88 },
      },
      availDays: daysOf('2026-01-01', '2026-04-30').map((d) => availDay(d, 13_800, 10)),
      mkbf: () => ({ kmTraveled: 9_600_000, unscheduledReturns: 2800 }),
    });
    const out = await run('serie_diaria', { de: '2026-01-01', ate: '2026-04-30', metricas: ['quebras', 'disponibilidade'] });
    expect(out.passo).toBe('por mês');
    expect(out.colunas).toEqual(['mes', 'quebras', 'km', 'disponibilidadePct', 'frotaAptaNaSaidaPct', 'carrosRetidosNaSaidaMediaPorDia']);
    expect(out.linhas).toEqual(months.map((m) => [m, 700, 2_400_000, 90, 90, 10]));
    expect(out.feriados).toBeUndefined();
  });

  it('feriado do período vem listado; período longo demais e período invertido são recusados com o motivo', async () => {
    const { run } = world({ widgets: {}, mkbf });
    const out = await run('serie_diaria', { de: '2026-12-20', ate: '2026-12-26', metricas: ['quebras'] });
    expect(out.feriados).toEqual(['24/12 Véspera de Natal (ponto facultativo)', '25/12 Natal']);
    expect((await run('serie_diaria', { de: '2025-01-01', ate: '2026-12-22' })).erro).toContain('a série vai até 366 dias');
    expect((await run('serie_diaria', { de: '2026-12-22', ate: '2026-12-01' })).erro).toContain('Período inválido');
  });

  it(`o pior caso (${DAILY_MAX_DAYS} dias, todas as colunas) cabe no teto de tamanho, sem corte`, async () => {
    const all = daysOf('2026-09-21', '2026-12-21');
    expect(all).toHaveLength(DAILY_MAX_DAYS);
    const { run } = world({
      widgets: {
        breakdowns: { value: 9999, notes: ['x'.repeat(300)], series: kmSeries(all.map((d) => [d, 123_456, 123])) },
        lostTrips: { value: 99_999, detail: '999.999 programadas · 10,0% perdidas', weatherNotes: ['y'.repeat(300)], series: { bucket: 'day', points: all.map((d) => ({ key: d, value: 1234, aux: { planned: 12_345, lost: 1234 } })) } },
        availability: { value: 91.25, target: 93, hoursPerCar: 21.1 },
        consumptionDiesel: { value: 1.63, detail: '335 carros · 25 acima da faixa', trafficNotes: ['z'.repeat(300)], series: { bucket: 'month', points: ['2026-09', '2026-10', '2026-11', '2026-12'].map((m) => ({ key: m, value: 1.63 })) } },
        consumptionEbus: { value: 1.41, detail: '109 carros · 6 acima da faixa', series: { bucket: 'month', points: ['2026-09', '2026-10', '2026-11', '2026-12'].map((m) => ({ key: m, value: 1.41 })) } },
      },
      availDays: all.map((d) => availDay(d, 12_345, 123)),
      mkbf: () => ({ kmTraveled: 11_357_952, unscheduledReturns: 9999 }),
      through: { failures: '2026-12-10' },
      opThrough: '2026-12-08',
    });
    const out = await run('serie_diaria', { de: '2026-09-21', ate: '2026-12-21' });
    expect(out.linhas).toHaveLength(DAILY_MAX_DAYS);
    // Consumo por mês com o resto por dia: vem em lista à parte, não como coluna vazia.
    expect(out.colunas).not.toContain('dieselKmPorLitro');
    expect(out.dieselKmPorLitroPorMes).toHaveLength(4);
    expect(JSON.stringify(out).length).toBeLessThan(MAX_OUT_CHARS);
  });
});

describe('dia_da_operacao', () => {
  const failure = (n: number, car = CARS[0]!) => ({ id: `e${n}`, code: `EV-FICHA-I${63000 + n}`, vehicleId: car.id, vehicleCode: car.code, line: '8707-10', fichaKind: 'S', defect: 'MOTOR DE PARTIDA · COLADO · constatado: TR MOTOR DE PARTIDA', reportedAt: new Date(2026, 11, 8, 0, n % 60).toISOString() });
  const day = (failures: any[], lines = 3) => ({
    date: '2026-12-08',
    holiday: null,
    fleet: { covered: 858, programmed: 903, estimated: true, vehicles: 424, scheduled: 430, pct: 95, note: 'incomplete-sheet' },
    failures,
    trips: Array.from({ length: lines }, (_, n) => ({ line: `87${String(n).padStart(2, '0')}-10`, planned: 200, lost: n === 0 ? 0 : Math.max(1, 30 - n), pct: 90 })),
    tripsTotal: { planned: 4490, lost: 295, pct: 93.4 },
  });
  const carRow = (vehicleId: string, kind: string, over: Record<string, unknown> = {}) => ({ vehicleId, kind, lastRun: '2026-12-05', fichaMinute: null, minutes: 1280, baseMinutes: 1400, plannedMinutes: 0, intervals: [], byWorkOrder: false, ...over });
  const cars = (rows: any[]) => ({ date: '2026-12-08', full: true, estimated: true, fleet: 452, dayMinutes: 1440, baseMinutes: 600_000, plannedMinutes: 840, reserveMinutes: 0, operational: 0.915, target: 0.93, hoursPerCar: 20.9, targetHoursPerCar: 21.4, ready: 0.942, cars: rows });

  it('o dia aberto: quebras com o carro pelo prefixo do CCO, viagens por linha, frota e carros por situação', async () => {
    const { run, board, availability, mkbf } = world({
      day: day([failure(10), failure(43, CARS[2]!)]),
      cars: cars([carRow('v-759', 'RETAINED'), carRow('v-015', 'PARTIAL', { minutes: 318, fichaMinute: 672, lastRun: null }), carRow('v-760', 'IDLE', { minutes: 0 })]),
      mkbf: () => ({ kmTraveled: 91_547.4, unscheduledReturns: 2 }),
    });
    const out = await run('dia_da_operacao', { data: '2026-12-08' });
    expect(board.day).toHaveBeenCalledWith('2026-12-08');
    expect(availability.cars).toHaveBeenCalledWith('2026-12-08');
    const [from, to] = mkbf.mock.calls[0]!;
    expect([iso(from), iso(to), to.getHours()]).toEqual(['2026-12-08', '2026-12-08', 23]);
    expect(out).toMatchObject({ dia: '08/12/2026', diaDaSemana: 'ter', km: { rodados: 91_547 } });
    expect(out.quebras.total).toBe(2);
    expect(out.quebras.mostrando).toBeUndefined();
    expect(out.quebras.lista[0]).toEqual(['00:10', '81759', '8707-10', 'S', 'MOTOR DE PARTIDA · COLADO · constatado: TR MOTOR', 'EV-FICHA-I63010']);
    expect(out.quebras.lista[1][1]).toBe('80015');
    expect(out.viagens).toMatchObject({ programadas: 4490, perdidas: 295, cumpridasPct: 93.4, linhasComPerda: 2, linhasNoDia: 3 });
    expect(out.viagens.piores[0]).toEqual({ linha: '8701-10', programadas: 200, perdidas: 29, cumpridasPct: 90 });
    expect(out.cumprimentoDeFrota).toMatchObject({ tabelasCobertas: 858, tabelasProgramadas: 903, pct: 95, aviso: 'lançamento da operação incompleto neste dia' });
    expect(out.cumprimentoDeFrota.nota).toContain('ESTIMADO');
    expect(out.disponibilidade).toMatchObject({ operacionalPct: 91.5, metaPct: 93, frotaAptaNaSaidaPct: 94.2, frotaEmOperacao: 452, horasDePreventivaApuradas: 14, metodo: 'estimada pela operação e pelas fichas' });
    expect(out.disponibilidade.retidosNaSaida).toMatchObject({ total: 1, carros: [{ carro: '81759', horasIndisponiveis: 21.3, ultimoDiaRodando: '05/12' }] });
    expect(out.disponibilidade.paradaParcial.carros).toEqual([{ carro: '80015', horasIndisponiveis: 5.3, fichaAs: '11:12' }]);
    expect(out.disponibilidade.reservaSemFicha).toMatchObject({ total: 1, carros: '81760' });
    expect(out.disponibilidade.emPreventiva).toEqual({ total: 0 });
  });

  it('listas longas: total e "mostrando N de M"; o pior caso cabe no teto de tamanho', async () => {
    const many = (n: number, kind: string, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, k) => carRow(CARS[k % 3]!.id, kind, over));
    const { run } = world({
      day: day(Array.from({ length: 50 }, (_, n) => failure(n)), 60),
      cars: cars([...many(104, 'RETAINED'), ...many(44, 'PARTIAL', { fichaMinute: 672 }), ...many(40, 'PLANNED'), ...many(40, 'IDLE'), ...many(40, 'IMMOBILIZED')]),
      mkbf: () => ({ kmTraveled: 91_547, unscheduledReturns: 53 }),
    });
    const out = await run('dia_da_operacao', { data: '2026-12-08' });
    expect(out.quebras).toMatchObject({ total: 50, mostrando: `${DAY_MAX_FAILURES} de 50` });
    expect(out.quebras.lista).toHaveLength(DAY_MAX_FAILURES);
    // Ficha de carro fora da frota conta no cartão e não nesta lista: a diferença é dita.
    expect(out.quebras.foraDaFrota).toMatch(/^3 fichas de quebra/);
    expect(out.viagens).toMatchObject({ linhasComPerda: 59, mostrando: `${DAY_MAX_LINES} de 59` });
    expect(out.disponibilidade.retidosNaSaida).toMatchObject({ total: 104, mostrando: `${DAY_MAX_RETAINED} de 104` });
    expect(out.disponibilidade.paradaParcial).toMatchObject({ total: 44, mostrando: `${DAY_MAX_PARTIAL} de 44` });
    expect(out.disponibilidade.imobilizados.carros).toContain('(mostrando 30 de 40)');
    expect(JSON.stringify(out).length).toBeLessThan(MAX_OUT_CHARS);
  });

  it('dia depois da remessa: "sem dados" com até onde há dado; quebra de dia sem km é avisada', async () => {
    const { run } = world({ day: { ...day([failure(1)]), date: '2026-12-21', trips: [], tripsTotal: { planned: 0, lost: 0, pct: null }, fleet: { covered: 0, programmed: null, estimated: true, vehicles: 0, scheduled: 0, pct: null, note: null } }, mkbf: () => ({ kmTraveled: 0, unscheduledReturns: 1 }) });
    const out = await run('dia_da_operacao', { data: '2026-12-21' });
    expect(out.km.semDados).toBe('Sem dados para este período. Km atualizado até 17/12/2026.');
    expect(out.km.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\)/);
    expect(out.km.rodados).toBeUndefined();
    expect(out.quebras.total).toBe(1);
    expect(out.quebras.nota).toMatch(/^Nota interna \(não repita ao usuário\): dia ainda sem km/);
    expect(out.viagens.semDados).toBe('Sem dados de viagens para este dia: as viagens vão até 20/12/2026.');
    expect(out.cumprimentoDeFrota.semDados).toBeDefined();
    expect(out.disponibilidade.semDados).toContain('21/12/2026');
  });

  it('hoje é parcial; dia futuro é recusado', async () => {
    const { run } = world();
    expect((await run('dia_da_operacao', { data: '2026-12-22' })).parcial).toContain('Dia em andamento');
    // Dia depois da última ficha recebida (21/12) e sem ficha: sem dados, não zero quebra.
    expect((await run('dia_da_operacao', { data: '2026-12-22' })).quebras).toEqual({ semDados: 'Sem dados para este período. Fichas de quebra atualizadas até 21/12/2026.', notaInterna: 'Nota interna (não repita ao usuário): depois do último dia atualizado não há número: não trate como zero e não afirme que nada aconteceu. Ao usuário diga só a data, em uma frase.' });
    expect((await run('dia_da_operacao', { data: '2026-12-13' })).quebras.total).toBe(0);
    expect((await run('dia_da_operacao', { data: '2026-12-25' })).erro).toContain('ainda não aconteceu');
  });
});
