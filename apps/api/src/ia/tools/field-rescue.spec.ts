/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON da ferramenta e montam um Prisma de memória */
import { buildFieldRescueTools, durationText, importedRescueWhere, medianMinutes, openRescueWhere, RESCUE_CAR_LISTED, RESCUE_NO_DATA, RESCUE_OPEN_LISTED, RESCUE_TOP_CARS, rescuesSchema } from './field-rescue';
import { resolveVehicleRef } from './car-ref';

jest.mock('./car-ref', () => ({ resolveVehicleRef: jest.fn() }));

/** Hora local (a ferramenta e o cartão contam o dia civil no fuso do servidor). */
const at = (d: number, h = 10, min = 0, month = 12) => new Date(2026, month - 1, d, h, min, 0, 0);
const NOW = at(16, 12, 0);

// --- Um Prisma de memória, só com o que a ferramenta usa ---------------------------------------

const isOps = (v: any) => v && typeof v === 'object' && !(v instanceof Date) && ['gte', 'lte', 'lt', 'gt', 'not', 'in', 'notIn'].some((k) => k in v);
const same = (a: any, b: any) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
function matches(row: any, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'OR') return (cond as any[]).some((w) => matches(row, w));
    const value = row?.[key];
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return same(value ?? null, cond);
    if (isOps(cond)) {
      if ('gte' in cond && !(value >= cond.gte)) return false;
      if ('lte' in cond && !(value <= cond.lte)) return false;
      if ('lt' in cond && !(value < cond.lt)) return false;
      if ('gt' in cond && !(value > cond.gt)) return false;
      if ('not' in cond && same(value ?? null, cond.not)) return false;
      if ('in' in cond && !cond.in.includes(value)) return false;
      if ('notIn' in cond && cond.notIn.includes(value)) return false;
      return true;
    }
    return matches(value, cond);
  });
}
const sorted = (rows: any[], orderBy?: Record<string, 'asc' | 'desc'>) => {
  if (!orderBy) return rows;
  const [key, dir] = Object.entries(orderBy)[0]!;
  return [...rows].sort((a, b) => (a[key].getTime() - b[key].getTime()) * (dir === 'asc' ? 1 : -1));
};
const span = (rows: any[], key: string) => {
  const t = rows.map((r) => r[key] as Date).sort((a, b) => a.getTime() - b.getTime());
  return { min: t[0] ?? null, max: t[t.length - 1] ?? null };
};

type Car = { id: string; code: string; ccoPrefix: string | null; plate: string | null };
const car = (prefix: string): Car => ({ id: `v-${prefix}`, code: prefix.slice(2), ccoPrefix: prefix, plate: `ABC${prefix.slice(1)}` });

let seq = 0;
/** Ocorrência importada (ficha do histórico ou chamado do CCO). */
function imported(over: Record<string, unknown> & { car?: string } = {}) {
  const { car: prefix = '81759', ...rest } = over;
  const v = car(prefix);
  seq += 1;
  return {
    code: `IMP-${seq}`,
    isImported: true,
    status: 'CLOSED',
    reportedAt: at(5),
    fichaKind: 'S',
    ccoGroup: 'SOS',
    ccoDefect: 'MOTOR',
    lineCode: '8022',
    locationDescription: null,
    reportedDescription: 'Motor falhando',
    catalogItem: null,
    vehicleId: v.id,
    vehicle: v,
    ...rest,
  };
}
/** Atendimento despachado no sistema, com o evento dentro. */
function field(over: Record<string, unknown> & { car?: string; event?: Record<string, unknown> } = {}) {
  const { car: prefix = '81759', event, ...rest } = over;
  const v = car(prefix);
  seq += 1;
  const dispatchedAt = (rest.dispatchedAt as Date | undefined) ?? at(8, 10, 10);
  return {
    id: `fs-${seq}`,
    kind: 'PAM',
    reclassifiedAt: null,
    dispatchedAt,
    arrivedAt: null,
    startedAt: null,
    finishedAt: null,
    outcome: null,
    supportVehicleCode: null,
    estimatedRepairMinutes: null,
    _count: { materials: 0 },
    event: {
      code: `EV-${seq}`,
      isImported: false,
      status: 'IN_FIELD',
      reportedAt: new Date(dispatchedAt.getTime() - 10 * 60_000),
      lineCode: '8022',
      locationDescription: 'Av. Brasil, 100',
      reportedDescription: 'Porta não fecha',
      catalogItem: null,
      vehicleId: v.id,
      vehicle: v,
      ...event,
    },
    ...rest,
  };
}

/** O cartão Socorros, pela regra do WidgetsService escrita aqui de novo: despachados + fichas S e chamados SOS importados. */
function cardRule(events: any[], fields: any[], q: { from: string; to: string; vehicleId?: string }) {
  const [fy, fm, fd] = q.from.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = q.to.split('-').map(Number) as [number, number, number];
  const from = new Date(fy, fm - 1, fd, 0, 0, 0, 0);
  const to = new Date(ty, tm - 1, td, 23, 59, 59, 999);
  const inWindow = (d: Date) => d >= from && d <= to;
  const dispatched = fields.filter((f) => inWindow(f.dispatchedAt) && (!q.vehicleId || f.event.vehicleId === q.vehicleId)).length;
  const imp = events.filter((e) => e.isImported && e.status !== 'CANCELLED' && inWindow(e.reportedAt) && (e.fichaKind === 'S' || e.ccoGroup === 'SOS') && (!q.vehicleId || e.vehicleId === q.vehicleId)).length;
  return dispatched + imp;
}

function setup(opts: { events?: any[]; fields?: any[]; card?: Record<string, unknown> | ((q: any) => Record<string, unknown>); findVehicle?: jest.Mock | null } = {}) {
  const events = opts.events ?? [];
  const fields = opts.fields ?? [];
  const cars = new Map<string, Car>();
  for (const e of events) cars.set(e.vehicle.id, e.vehicle);
  for (const f of fields) cars.set(f.event.vehicle.id, f.event.vehicle);
  const prisma = {
    fieldService: {
      findMany: jest.fn(async (a: any) => sorted(fields.filter((f) => matches(f, a.where)), a.orderBy)),
      findFirst: jest.fn(async (a: any) => sorted(fields.filter((f) => matches(f, a.where)), a.orderBy)[0] ?? null),
      aggregate: jest.fn(async (a: any = {}) => {
        const s = span(fields.filter((f) => matches(f, a.where)), 'dispatchedAt');
        return { _min: { dispatchedAt: s.min }, _max: { dispatchedAt: s.max } };
      }),
    },
    failureEvent: {
      groupBy: jest.fn(async (a: any) => {
        const key = a.by[0] as string;
        const acc = new Map<unknown, number>();
        for (const e of events.filter((x) => matches(x, a.where))) acc.set(e[key], (acc.get(e[key]) ?? 0) + 1);
        return [...acc.entries()].map(([k, n]) => ({ [key]: k, _count: { _all: n } }));
      }),
      aggregate: jest.fn(async (a: any) => {
        const s = span(events.filter((e) => matches(e, a.where)), 'reportedAt');
        return { _min: { reportedAt: s.min }, _max: { reportedAt: s.max } };
      }),
      findMany: jest.fn(async (a: any) => sorted(events.filter((e) => matches(e, a.where)), a.orderBy).slice(0, a.take ?? undefined)),
    },
    vehicle: { findMany: jest.fn(async (a: any) => [...cars.values()].filter((v) => a.where.id.in.includes(v.id))) },
  };
  const widgets = {
    build: jest.fn(async (q: any) => {
      const base = { kind: 'rescues', from: q.from, to: q.to, value: cardRule(events, fields, q), previous: null, unit: 'count', detail: null, higherIsBetter: false, vehicleCode: null, used: { from: q.from, to: q.to }, fellBack: false, series: null };
      const over = typeof opts.card === 'function' ? opts.card(q) : (opts.card ?? {});
      return { ...base, ...over };
    }),
  };
  const findVehicle = opts.findVehicle === null ? undefined : (opts.findVehicle ?? jest.fn(async (ref: string) => [...cars.values()].find((v) => v.ccoPrefix === ref || v.code === ref || v.plate === ref) ?? null));
  const [tool] = buildFieldRescueTools({ prisma: prisma as never, widgets: widgets as never, findVehicle, now: () => NOW });
  return { tool: tool!, prisma, widgets, findVehicle };
}

const DEC = { de: '2026-12-01', ate: '2026-12-16' };

describe('socorros: declaração', () => {
  it('é uma ferramenta só, com período e carro opcionais', () => {
    const { tool } = setup();
    expect(tool.name).toBe('socorros');
    expect(tool.schema.safeParse({}).success).toBe(true);
    expect(tool.schema.safeParse({ ...DEC, carro: '81759' }).success).toBe(true);
    expect(tool.schema.safeParse({ de: '2026-12-10', ate: '2026-12-01' }).success).toBe(false);
    expect(tool.schema.safeParse({ de: '2026-02-30' }).success).toBe(false);
    expect(rescuesSchema.safeParse({ de: '10/12/2026' }).success).toBe(false);
    expect(tool.description).toMatch(/cartão Socorros/);
    expect(tool.description).not.toMatch(/estourad|fora da rua|On-Condition/i);
    expect(tool.label({ ...DEC, carro: '81759' })).toBe('Socorros do carro 81759 de 01/12 a 16/12');
    expect(tool.label({})).toBe('Socorros');
  });

  it('sem período, vale o mês corrente até hoje', async () => {
    const { tool, widgets } = setup({ events: [imported()] });
    const out: any = await tool.run({});
    expect(widgets.build).toHaveBeenCalledWith({ kind: 'rescues', from: '2026-12-01', to: '2026-12-16' });
    expect(out.periodoPedido).toBe('01/12/2026 a 16/12/2026');
  });
});

describe('socorros: mesma conta do cartão', () => {
  const events = [
    imported({ fichaKind: 'S', ccoGroup: 'SOS' }),
    imported({ fichaKind: 'S', ccoGroup: null, car: '81760' }),
    imported({ fichaKind: 'S', ccoGroup: 'RAM', car: '81760' }),
    imported({ fichaKind: null, ccoGroup: 'SOS', car: '80015' }),
    imported({ fichaKind: 'A', ccoGroup: 'SOS', car: '80015' }),
    // Fora da conta do cartão: cancelada, recolhida sem socorro, não importada, fora do período.
    imported({ status: 'CANCELLED' }),
    imported({ fichaKind: 'A', ccoGroup: 'FRO' }),
    imported({ isImported: false }),
    imported({ reportedAt: at(30, 10, 0, 11) }),
  ];
  const fields = [field({ car: '81759' }), field({ car: '81760', dispatchedAt: at(9, 8, 0) }), field({ dispatchedAt: at(20, 8, 0, 11) })];

  it('o total é o do cartão e abre nas duas fontes', async () => {
    const { tool, widgets } = setup({ events, fields });
    const out: any = await tool.run(DEC);
    expect(widgets.build).toHaveBeenCalledWith({ kind: 'rescues', from: '2026-12-01', to: '2026-12-16' });
    expect(out.socorros.total).toBe(7);
    expect(out.socorros.despachadosNoSistema).toBe(2);
    expect(out.socorros.importados).toEqual({ total: 5, fichasDeSocorroS: 3, chamadosSosSemFichaDeSocorro: 2 });
    expect(out.socorros.despachadosNoSistema + out.socorros.importados.total).toBe(out.socorros.total);
    expect(out.avisos).toBeUndefined();
    expect(out.recorte).toBe('frota inteira');
    expect(out.periodoUsado).toBe('01/12/2026 a 16/12/2026');
  });

  it('consulta com o mesmo filtro do cartão (importedRescueWhere e despacho no período)', async () => {
    const { tool, prisma } = setup({ events, fields });
    await tool.run(DEC);
    const from = new Date(2026, 11, 1, 0, 0, 0, 0);
    const to = new Date(2026, 11, 16, 23, 59, 59, 999);
    // O filtro de widgets.service.ts (importedRescueWhere), campo a campo.
    const cardWhere = { isImported: true, status: { not: 'CANCELLED' }, reportedAt: { gte: from, lte: to }, OR: [{ fichaKind: 'S' }, { ccoGroup: 'SOS' }] };
    expect(importedRescueWhere(from, to)).toEqual(cardWhere);
    expect(importedRescueWhere(from, to, 'v-1')).toEqual({ ...cardWhere, vehicleId: 'v-1' });
    expect(prisma.failureEvent.groupBy.mock.calls[0]![0].where).toEqual(cardWhere);
    expect(prisma.fieldService.findMany.mock.calls[0]![0].where).toEqual({ dispatchedAt: { gte: from, lte: to } });
  });

  it('traz a comparação e o detalhe que o cartão mostra', async () => {
    const { tool } = setup({ events, fields, card: { previous: 10, previousRange: { from: '2026-11-15', to: '2026-11-30' }, detail: 'fichas de socorro e chamados SOS' } });
    const out: any = await tool.run(DEC);
    expect(out.socorros.periodoAnterior).toEqual({ periodo: '15/11/2026 a 30/11/2026', total: 10, variacao: '−30%' });
    expect(out.socorros.detalheNoCartao).toBe('fichas de socorro e chamados SOS');
  });

  it('sem período anterior com dado, a comparação diz sem dado (nunca zero)', async () => {
    const { tool } = setup({ events, fields });
    const out: any = await tool.run(DEC);
    expect(out.socorros.periodoAnterior).toEqual({ total: RESCUE_NO_DATA });
  });

  it('se a abertura não fechar com o cartão, avisa e mantém o número do cartão', async () => {
    const { tool } = setup({ events, fields, card: { value: 9 } });
    const out: any = await tool.run(DEC);
    expect(out.socorros.total).toBe(9);
    expect(out.avisos[0]).toMatch(/soma 7 e o cartão Socorros mostra 9/);
  });

  it('período encurtado pelo cartão: usa o período do cartão e avisa', async () => {
    const { tool, prisma } = setup({ events, fields, card: (q) => ({ used: { from: q.from, to: '2026-12-08' }, fellBack: true, value: 6 }) });
    const out: any = await tool.run(DEC);
    expect(out.periodoPedido).toBe('01/12/2026 a 16/12/2026');
    expect(out.periodoUsado).toBe('01/12/2026 a 08/12/2026');
    expect(out).toMatchObject({ dadosAte: '08/12/2026', fraseParaOUsuario: 'Socorros atualizados até 08/12.' });
    expect(out.avisos).toBeUndefined();
    expect(prisma.failureEvent.groupBy.mock.calls[0]![0].where.reportedAt.lte).toEqual(new Date(2026, 11, 8, 23, 59, 59, 999));
    // O despacho de 09/12 ficou fora do período usado.
    expect(out.socorros.despachadosNoSistema).toBe(1);
    expect(out.socorros.total).toBe(6);
  });

  it('período depois do último socorro carregado: sem dados, e a janela recuada do cartão vai à parte', async () => {
    // O cartão troca a janela inteira (08/12 a 14/12) quando não há socorro de 16/12 a 22/12.
    const { tool } = setup({ events, fields, card: () => ({ used: { from: '2026-12-08', to: '2026-12-14' }, fellBack: true, value: 45 }) });
    const out: any = await tool.run({ de: '2026-12-16', ate: '2026-12-22' });
    expect(out.socorros).toBe(RESCUE_NO_DATA);
    expect(out.periodoUsado).toBeNull();
    expect(out.semDados).toBe('Sem dados para este período. Socorros atualizados até 09/12/2026.');
    expect(out.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): .*não trate como zero socorro/);
    expect(out.oCartaoMostra).toMatchObject({ periodo: '08/12/2026 a 14/12/2026', total: 45 });
    expect(out.oCartaoMostra.nota).toMatch(/NÃO é do período pedido/);
    expect(out.avisos).toBeUndefined();
  });

  it('período sem dado: "Sem dados para este período", nunca zero', async () => {
    const { tool } = setup({ events, fields, card: { value: null } });
    const out: any = await tool.run({ de: '2023-01-01', ate: '2023-01-31' });
    expect(out.socorros).toBe(RESCUE_NO_DATA);
    expect(out.periodoUsado).toBeNull();
    expect(out.motivo).toMatch(/antes do primeiro socorro registrado/);
    expect(out.cobertura.primeiroSocorroImportado).toBe('30/11/2026');
    expect(JSON.stringify(out)).not.toMatch(/"total":0[,}]/);
    expect(out.atendimentosDespachadosNoSistema).toBeUndefined();
  });

  it('base sem socorro nenhum: diz que ainda não há dado', async () => {
    const { tool } = setup({ card: { value: null } });
    const out: any = await tool.run(DEC);
    expect(out.socorros).toBe(RESCUE_NO_DATA);
    expect(out.motivo).toBe('Ainda não há socorro registrado no sistema.');
    expect(out.cobertura.fichasDeSocorroEChamadosSosImportadosAte).toBe('sem dado');
    expect(out.cobertura.despachosNoSistemaAte).toBe('sem dado');
    expect(out.emAbertoAgora.total).toBe(0);
  });
});

describe('socorros: despachados no sistema', () => {
  const fields = [
    // PAM resolvido na rua: despacho 10:10, chegada 10:30, fim 11:00.
    field({ outcome: 'RESOLVED_IN_FIELD', arrivedAt: at(8, 10, 30), startedAt: at(8, 10, 35), finishedAt: at(8, 11, 0), supportVehicleCode: 'AP-01', _count: { materials: 2 } }),
    // PAM que virou Socorro e terminou rebocado: despacho 08:00, chegada 08:40, fim 10:00.
    field({ kind: 'SOCORRO', reclassifiedAt: at(9, 8, 30), dispatchedAt: at(9, 8, 0), arrivedAt: at(9, 8, 40), finishedAt: at(9, 10, 0), outcome: 'TOWED', supportVehicleCode: 'AP-01' }),
    // Socorro desde o despacho, voltou rodando, sem chegada registrada.
    field({ kind: 'SOCORRO', dispatchedAt: at(10, 9, 0), finishedAt: at(10, 9, 50), outcome: 'RETURNED_UNDER_OWN_POWER' }),
    field({ dispatchedAt: at(11, 9, 0), finishedAt: at(11, 9, 20), outcome: 'NOT_FOUND' }),
    field({ dispatchedAt: at(12, 9, 0), finishedAt: at(12, 9, 5), outcome: 'CANCELLED' }),
    // Em aberto.
    field({ kind: 'SOCORRO', reclassifiedAt: at(16, 10, 40), dispatchedAt: at(16, 10, 10), car: '80015' }),
  ];

  it('PAM x Socorro e reclassificados', async () => {
    const { tool } = setup({ fields });
    const out: any = await tool.run(DEC);
    const t = out.atendimentosDespachadosNoSistema.tipo;
    expect(out.atendimentosDespachadosNoSistema.total).toBe(6);
    expect(t.pam).toBe(3);
    expect(t.socorro).toBe(3);
    expect(t.reclassificadosDePamParaSocorro).toBe(2);
    expect(t.socorroDesdeODespacho).toBe(1);
    expect(t.regra).toMatch(/30 min/);
  });

  it('desfechos com os nomes da tela e a taxa do indicador (resolvidos ÷ com desfecho)', async () => {
    const { tool } = setup({ fields });
    const out: any = await tool.run(DEC);
    expect(out.atendimentosDespachadosNoSistema.desfechos).toEqual({
      comDesfecho: 5,
      semDesfecho: 1,
      resolvidoNaRua: 1,
      rebocado: 1,
      voltouRodando: 1,
      carroNaoLocalizado: 1,
      atendimentoCancelado: 1,
      taxaResolvidosNaRua: '20% (1 de 5 com desfecho)',
    });
  });

  it('medianas de tempo com a base de cada uma', async () => {
    const { tool } = setup({ fields });
    const out: any = await tool.run(DEC);
    const t = out.atendimentosDespachadosNoSistema.tempos;
    // Chegadas: 20 min e 40 min → mediana 30 min.
    expect(t.despachoAChegada).toEqual({ mediana: '30 min', base: '2 de 6 atendimentos despachados no período' });
    // Chegada ao fim: 30 min e 80 min → 55 min.
    expect(t.chegadaAoFim).toEqual({ mediana: '55 min', base: '2 de 6 atendimentos despachados no período' });
    // Despacho ao fim: 50, 120, 50, 20, 5 → 50 min.
    expect(t.despachoAoFim).toEqual({ mediana: '50 min', base: '5 de 6 atendimentos despachados no período' });
    expect(t.registroDaFalhaAoDespacho).toEqual({ mediana: '10 min', base: '6 de 6 atendimentos despachados no período' });
  });

  it('carro de apoio e material aplicado', async () => {
    const { tool } = setup({ fields });
    const out: any = await tool.run(DEC);
    expect(out.atendimentosDespachadosNoSistema.comCarroDeApoioInformado).toBe(2);
    expect(out.atendimentosDespachadosNoSistema.carrosDeApoio).toEqual([{ apoio: 'AP-01', atendimentos: 2 }]);
    expect(out.atendimentosDespachadosNoSistema.comMaterialAplicado).toBe(1);
  });

  it('sem chegada registrada, a mediana é "sem dado" com o motivo, nunca zero', async () => {
    const { tool } = setup({ fields: [field({ outcome: 'TOWED', finishedAt: at(8, 11, 0) })] });
    const out: any = await tool.run(DEC);
    const t = out.atendimentosDespachadosNoSistema.tempos;
    expect(t.despachoAChegada).toEqual({ mediana: 'sem dado', motivo: 'nenhum atendimento do período tem a chegada registrada' });
    expect(t.chegadaAoFim.mediana).toBe('sem dado');
    expect(t.despachoAoFim.mediana).toBe('50 min');
  });

  it('sem atendimento com desfecho, a taxa é "sem dado"', async () => {
    const { tool } = setup({ fields: [field()] });
    const out: any = await tool.run(DEC);
    expect(out.atendimentosDespachadosNoSistema.desfechos.taxaResolvidosNaRua).toMatch(/^sem dado/);
  });

  it('período só com histórico importado: desfechos e tempos ficam sem dado, com a explicação', async () => {
    const { tool } = setup({ events: [imported(), imported()] });
    const out: any = await tool.run(DEC);
    expect(out.socorros.total).toBe(2);
    expect(out.atendimentosDespachadosNoSistema.total).toBe(0);
    expect(out.atendimentosDespachadosNoSistema.nota).toMatch(/ficam sem dado/);
    expect(out.atendimentosDespachadosNoSistema.desfechos).toBeUndefined();
  });

  it('diz desde quando o desfecho é registrado e até onde cada fonte chegou', async () => {
    const { tool, prisma } = setup({ fields, events: [imported({ reportedAt: at(2, 9, 0, 1) }), imported({ reportedAt: at(9) })] });
    const out: any = await tool.run(DEC);
    expect(out.cobertura.desfechoRegistradoDesde).toBe('08/12/2026');
    expect(out.cobertura.despachosNoSistemaAte).toBe('16/12/2026');
    expect(out.cobertura.primeiroDespachoNoSistema).toBe('08/12/2026');
    expect(out.cobertura.fichasDeSocorroEChamadosSosImportadosAte).toBe('09/12/2026');
    expect(out.cobertura.primeiroSocorroImportado).toBe('02/01/2026');
    expect(out.cobertura.nota).toMatch(/sem horário de atendimento nem desfecho/);
    // A mesma consulta de systemSince do cartão Resolução em campo.
    expect(prisma.fieldService.findFirst).toHaveBeenCalledWith({ where: { outcome: { not: null } }, orderBy: { dispatchedAt: 'asc' }, select: { dispatchedAt: true } });
  });

  it('sem nenhum desfecho no sistema, diz que ainda não há', async () => {
    const { tool } = setup({ fields: [field()] });
    const out: any = await tool.run(DEC);
    expect(out.cobertura.desfechoRegistradoDesde).toMatch(/ainda não há atendimento com desfecho/);
  });
});

describe('socorros: em aberto agora', () => {
  it('lista quem está sem desfecho com a ficha aberta, fora do período também', async () => {
    const fields = [
      // Despachado em novembro, ainda aberto: aparece mesmo com o período em dezembro.
      field({ car: '80015', dispatchedAt: at(30, 9, 0, 11), event: { reportedAt: at(30, 8, 30, 11) } }),
      field({ kind: 'SOCORRO', reclassifiedAt: at(16, 10, 40), dispatchedAt: at(16, 10, 10), arrivedAt: at(16, 11, 30), supportVehicleCode: 'AP-02', estimatedRepairMinutes: 40, event: { reportedAt: at(16, 10, 0) } }),
      // Sem desfecho, mas a ficha já foi encerrada: não está em aberto.
      field({ event: { status: 'CLOSED' } }),
      field({ outcome: 'TOWED', finishedAt: at(8, 11, 0) }),
    ];
    const { tool, prisma } = setup({ fields });
    const out: any = await tool.run(DEC);
    expect(prisma.fieldService.findMany.mock.calls[1]![0].where).toEqual(openRescueWhere());
    expect(openRescueWhere()).toEqual({ outcome: null, event: { status: { notIn: ['CLOSED', 'CANCELLED'] } } });
    expect(out.emAbertoAgora.total).toBe(2);
    expect(out.emAbertoAgora.mostrando).toBeUndefined();
    const [old, recent] = out.emAbertoAgora.lista;
    expect(old.carro).toBe('80015');
    expect(old.tipo).toBe('PAM');
    expect(old.situacao).toMatch(/^aguardando PAM há 16 dias/);
    expect(recent).toMatchObject({
      carro: '81759',
      tipo: 'Socorro',
      linha: '8022',
      local: 'Av. Brasil, 100',
      quebradoHa: '2 h',
      situacao: 'socorro no local há 30 min',
      despachadoEm: '16/12 10:10',
      carroDeApoio: 'AP-02',
      reparoPrevisto: '40 min',
    });
    expect(recent.reclassificado).toBe('começou como PAM e virou Socorro em 16/12 10:40');
  });

  it('lista cortada traz o total e "mostrando N de M"', async () => {
    const fields = Array.from({ length: RESCUE_OPEN_LISTED + 2 }, (_, i) => field({ dispatchedAt: at(16, 8, i) }));
    const { tool } = setup({ fields });
    const out: any = await tool.run(DEC);
    expect(out.emAbertoAgora.total).toBe(RESCUE_OPEN_LISTED + 2);
    expect(out.emAbertoAgora.lista).toHaveLength(RESCUE_OPEN_LISTED);
    expect(out.emAbertoAgora.mostrando).toBe(`${RESCUE_OPEN_LISTED} de ${RESCUE_OPEN_LISTED + 2} (os mais antigos)`);
  });
});

describe('socorros: carros', () => {
  it('frota: carros com mais socorros, pelo prefixo do CCO, com o corte à vista', async () => {
    const prefixes = Array.from({ length: RESCUE_TOP_CARS + 2 }, (_, i) => `81${String(700 + i)}`);
    const events = [...prefixes.map((p) => imported({ car: p })), imported({ car: '81700' }), imported({ car: '81701' })];
    const fields = [field({ car: '81700', outcome: 'TOWED' })];
    const { tool } = setup({ events, fields });
    const out: any = await tool.run(DEC);
    const top = out.carrosComMaisSocorros;
    expect(top.carrosComSocorro).toBe(RESCUE_TOP_CARS + 2);
    expect(top.mostrando).toBe(`${RESCUE_TOP_CARS} de ${RESCUE_TOP_CARS + 2}`);
    expect(top.lista).toHaveLength(RESCUE_TOP_CARS);
    expect(top.lista[0]).toEqual({ carro: '81700', socorros: 3 });
    expect(top.lista[1]).toEqual({ carro: '81701', socorros: 2 });
    expect(out.socorrosDoCarro).toBeUndefined();
  });

  it('um carro: o cartão, as consultas e a lista são só dele', async () => {
    const events = [imported({ car: '81759', reportedAt: at(3) }), imported({ car: '81759', fichaKind: null, reportedAt: at(6) }), imported({ car: '81760' })];
    const fields = [field({ car: '81759', outcome: 'TOWED', finishedAt: at(8, 11, 0) }), field({ car: '81760' })];
    const { tool, widgets, findVehicle, prisma } = setup({ events, fields });
    const out: any = await tool.run({ ...DEC, carro: '759' });
    expect(findVehicle).toHaveBeenCalledWith('759');
    expect(widgets.build).toHaveBeenCalledWith({ kind: 'rescues', from: '2026-12-01', to: '2026-12-16', vehicleId: 'v-81759' });
    expect(prisma.fieldService.findMany.mock.calls[0]![0].where.event).toEqual({ vehicleId: 'v-81759' });
    expect(out.recorte).toBe('carro 81759');
    expect(out.socorros.total).toBe(3);
    expect(out.emAbertoAgora.total).toBe(0);
    expect(out.carrosComMaisSocorros).toBeUndefined();
    expect(out.socorrosDoCarro.total).toBe(3);
    expect(out.socorrosDoCarro.mostrando).toBeUndefined();
    expect(out.socorrosDoCarro.lista.map((x: any) => x.origem)).toEqual(['despachado no sistema (PAM)', 'chamado SOS do sistema anterior', 'ficha de socorro do sistema anterior']);
    expect(out.socorrosDoCarro.lista[0].desfecho).toBe('rebocado');
    expect(out.socorrosDoCarro.lista[1].quando).toBe('06/12 10:00');
  });

  it('um carro com muitos socorros: mostrando N de M', async () => {
    const events = Array.from({ length: RESCUE_CAR_LISTED + 5 }, (_, i) => imported({ reportedAt: at(1 + (i % 15), 6 + (i % 10)) }));
    const { tool } = setup({ events });
    const out: any = await tool.run({ ...DEC, carro: '81759' });
    expect(out.socorrosDoCarro.total).toBe(RESCUE_CAR_LISTED + 5);
    expect(out.socorrosDoCarro.lista).toHaveLength(RESCUE_CAR_LISTED);
    expect(out.socorrosDoCarro.mostrando).toBe(`${RESCUE_CAR_LISTED} de ${RESCUE_CAR_LISTED + 5} (os mais recentes)`);
  });

  it('sem findVehicle, resolve pelo resolveVehicleRef (prefixo, número interno ou placa)', async () => {
    const resolve = resolveVehicleRef as jest.Mock;
    resolve.mockResolvedValueOnce({ id: 'v-81759', code: '759', ccoPrefix: '81759', plate: 'ABC1759' });
    const { tool, prisma, widgets } = setup({ events: [imported()], findVehicle: null });
    const out: any = await tool.run({ ...DEC, carro: 'ABC1759' });
    expect(resolve).toHaveBeenCalledWith(prisma, 'ABC1759');
    expect(widgets.build.mock.calls[0]![0].vehicleId).toBe('v-81759');
    expect(out.recorte).toBe('carro 81759');
  });

  it('carro que não existe: erro claro, nunca total zero', async () => {
    const { tool, widgets } = setup({ events: [imported()] });
    const out: any = await tool.run({ ...DEC, carro: '99999' });
    expect(out.erro).toMatch(/Carro "99999" não encontrado/);
    expect(out.socorros).toBeUndefined();
    expect(widgets.build).not.toHaveBeenCalled();
  });
});

describe('socorros: tamanho e linguagem', () => {
  it('a resposta cheia cabe com folga e usa os nomes da tela', async () => {
    const prefixes = Array.from({ length: 40 }, (_, i) => `81${String(700 + i)}`);
    const events = prefixes.flatMap((p) => [imported({ car: p }), imported({ car: p, fichaKind: null })]);
    const fields = Array.from({ length: 30 }, (_, i) =>
      field({ car: prefixes[i]!, dispatchedAt: at(15, 8, i), event: { locationDescription: 'Avenida muito comprida com referência longa demais para caber inteira na resposta da ferramenta', reportedDescription: 'x'.repeat(400) } }),
    );
    const { tool } = setup({ events, fields });
    const text = JSON.stringify(await tool.run(DEC));
    expect(text.length).toBeLessThan(9000);
    expect(text).not.toMatch(/estourad|fora da rua|On-Condition|ERP|\bJB\b/i);
  });
});

describe('auxiliares', () => {
  it('durationText', () => {
    expect(durationText(0)).toBe('0 min');
    expect(durationText(59.4)).toBe('59 min');
    expect(durationText(60)).toBe('1 h');
    expect(durationText(80)).toBe('1 h 20 min');
    expect(durationText(48 * 60)).toBe('2 dias');
    expect(durationText(51 * 60)).toBe('2 dias 3 h');
  });

  it('medianMinutes', () => {
    expect(medianMinutes([])).toBeNull();
    expect(medianMinutes([5])).toBe(5);
    expect(medianMinutes([40, 20])).toBe(30);
    expect(medianMinutes([50, 120, 50, 20, 5])).toBe(50);
  });
});
