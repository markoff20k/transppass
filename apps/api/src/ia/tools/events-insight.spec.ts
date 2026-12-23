/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import {
  AWAITING_TRIAGE,
  LIST_DEFAULT,
  NOT_OPEN,
  OUTPUT_BUDGET,
  QUEBRA_RULE,
  backlogWhere,
  buildEventWhere,
  buildEventsInsightTools,
  dayEnd,
  dayStart,
  failureKey,
  fitOutput,
  rankFailures,
  realEventLabel,
  seriesOut,
  waitText,
  type RankRow,
} from './events-insight';
import { realEventLabel as screenLabel } from '../../events/events.service';
import { usesCoverageJargon } from '../coverage-guard';

/** Relógio local (sem "Z"): os testes valem em qualquer fuso do servidor. */
const NOW = new Date('2026-12-22T15:00:00');
const at = (day: string, time = '10:00:00') => new Date(`${day}T${time}`);

const CAR = { id: 'v-759', code: '759', ccoPrefix: '81759', plate: 'FLP7356' };
const CAR2 = { id: 'v-015', code: '015', ccoPrefix: '80015', plate: 'GBA2F72' };

type Ev = Record<string, any>;
let seq = 0;
/** Um evento com tudo o que as duas consultas (totais e lista) leem. */
function ev(over: Ev = {}): Ev {
  seq += 1;
  const car = over.car ?? CAR;
  return {
    id: `e-${seq}`,
    code: `EV-2026-${String(seq).padStart(6, '0')}`,
    vehicleId: car.id,
    vehicle: { code: car.code, ccoPrefix: car.ccoPrefix },
    reportedAt: at('2026-12-05'),
    status: 'CLOSED',
    origin: 'CCO',
    lineCode: '8700-10',
    locationDescription: null,
    fichaKind: 'A',
    ccoGroup: 'RAM',
    ccoDefect: 'Elétrica',
    failureModeCode: 'IN',
    subsystemCode: '030-000',
    position: null,
    failureCode: 'IN-030-000',
    isUnscheduledReturn: true,
    isImported: true,
    reportedDescription: 'CCO: Elétrica · constatado: alternador',
    operatorId: null,
    catalogItem: null,
    triage: null,
    fieldService: null,
    workOrder: null,
    ...over,
  };
}

function setup(opts: { events?: Ev[]; backlog?: Ev[]; rules?: Ev[]; vehicle?: typeof CAR | null; breaks?: Ev[]; lastKm?: string | null; lastOf?: { fichas?: string; cco?: string; sistema?: string } } = {}) {
  const events = opts.events ?? [];
  const lastOf = { fichas: '2026-12-21', cco: '2026-12-21', sistema: '2026-12-22', ...opts.lastOf };
  const failureEvent = {
    // Com `select` é a consulta dos totais; com `include`, a da lista. As duas recebem o mesmo `where`.
    findMany: jest.fn().mockImplementation((args: any) => Promise.resolve(args.take ? events.slice(0, args.take) : events)),
    findFirst: jest.fn().mockImplementation((args: any) => {
      const w = args.where ?? {};
      const d = w.fichaKind ? lastOf.fichas : w.ccoGroup ? lastOf.cco : lastOf.sistema;
      return Promise.resolve(d ? { reportedAt: at(d) } : null);
    }),
  };
  const prisma = {
    failureEvent,
    failureCodeRule: { findMany: jest.fn().mockResolvedValue(opts.rules ?? []) },
    odometerReading: { findFirst: jest.fn().mockResolvedValue(opts.lastKm === null ? null : { readAt: at(opts.lastKm ?? '2026-12-22') }) },
    vehicle: {
      findMany: jest.fn().mockResolvedValue([
        { id: CAR.id, code: CAR.code, ccoPrefix: CAR.ccoPrefix, application: 'FROTA' },
        { id: CAR2.id, code: CAR2.code, ccoPrefix: CAR2.ccoPrefix, application: 'FROTA' },
        { id: 'v-guincho', code: '9001', ccoPrefix: null, application: 'GUINCHO' },
      ]),
    },
    vehicleBacklogItem: { findMany: jest.fn().mockResolvedValue(opts.backlog ?? []), count: jest.fn().mockResolvedValue(1) },
    operator: { findMany: jest.fn().mockResolvedValue([{ id: 'op-1', name: 'JOSE', registration: '1234' }]) },
  };
  const summary = jest.fn().mockResolvedValue({ registeredToday: 2, awaitingTriage: 5, safetyOpen: 1, deferred: 3 });
  const topFailures = jest.fn().mockImplementation((q: any) =>
    Promise.resolve({
      by: q.by,
      items: [{ key: 'K', label: q.by === 'cco' ? 'Mecânica' : 'Motor', code: q.by === 'cco' ? null : 'IN-011-000', detail: q.by === 'cco' ? null : 'Inoperante', count: 7, share: 0.5, vehicles: 6, previous: 9 }],
      total: 14,
      unclassified: 2,
      previousRange: { from: '2026-11-09', to: '2026-11-30' },
      requested: { from: q.from, to: q.to },
      used: { from: q.from, to: q.to },
      fellBack: false,
    }),
  );
  const resolveVehicle = jest.fn().mockResolvedValue(opts.vehicle === undefined ? CAR : opts.vehicle);
  const recordingBreaks = jest.fn().mockResolvedValue(opts.breaks ?? []);
  const [eventos, pendencias] = buildEventsInsightTools({
    prisma: prisma as never,
    events: { summary },
    dashboard: { topFailures },
    widgets: { recordingBreaks },
    resolveVehicle,
    now: () => NOW,
  });
  const totalsWhere = () => failureEvent.findMany.mock.calls.find((c: any[]) => c[0].select)?.[0].where;
  const listCall = () => failureEvent.findMany.mock.calls.find((c: any[]) => c[0].include)?.[0];
  return { eventos: eventos!, pendencias: pendencias!, prisma, summary, topFailures, resolveVehicle, totalsWhere, listCall };
}

const DEZ = { de: '2026-12-01', ate: '2026-12-22' };

describe('buildEventWhere: um filtro só', () => {
  it('leva todos os filtros, e a falha procura onde a tela de Eventos procura', () => {
    const w = buildEventWhere({ ...DEZ, vehicleId: 'v-759', falha: 'alternador', codigoFalha: 'IN-030', estado: 'encerrado', origem: 'operador', linha: '8700-10', ficha: 'S', grupoCco: 'SOS', lote: '81', soQuebras: true });
    expect(w).toMatchObject({
      status: 'CLOSED',
      vehicleId: 'v-759',
      origin: 'OPERATOR',
      failureCode: { contains: 'IN-030', mode: 'insensitive' },
      lineCode: { equals: '8700-10', mode: 'insensitive' },
      fichaKind: 'S',
      ccoGroup: 'SOS',
      isUnscheduledReturn: true,
      reportedAt: { gte: dayStart('2026-12-01'), lte: dayEnd('2026-12-22') },
    });
    // EventsService.list: catálogo, texto do registro e defeito do CCO; lote = começo do prefixo do CCO.
    expect(w.AND).toEqual([
      { vehicle: { ccoPrefix: { startsWith: '81' } } },
      {
        OR: [
          { catalogItem: { description: { contains: 'alternador', mode: 'insensitive' } } },
          { reportedDescription: { contains: 'alternador', mode: 'insensitive' } },
          { ccoDefect: { contains: 'alternador', mode: 'insensitive' } },
        ],
      },
    ]);
  });

  it('o dia inteiro entra, como na tela (00:00 a 23:59:59.999 do servidor)', () => {
    const w = buildEventWhere({ de: '2026-12-05', ate: '2026-12-05' }) as any;
    expect(w.reportedAt.gte.getHours()).toBe(0);
    expect(w.reportedAt.lte.getHours()).toBe(23);
    expect(w.reportedAt.lte.getMilliseconds()).toBe(999);
  });

  it('sem ficha é fichaKind nulo, e nunca há "contém" no código do carro', () => {
    expect(buildEventWhere({ ficha: 'sem_ficha' })).toEqual({ fichaKind: null });
    expect(JSON.stringify(buildEventWhere({ vehicleId: 'v-1' }))).not.toMatch(/contains/);
  });
});

describe('eventos: os filtros valem para a lista e para os totais', () => {
  it('o mesmo where (com a falha e o carro) vai às duas consultas, e o total é o filtrado', async () => {
    const rows = [ev(), ev({ isUnscheduledReturn: false, fichaKind: null, ccoGroup: 'FRO' })];
    const t = setup({ events: rows });
    const out = (await t.eventos.run({ ...DEZ, carro: '81759', falha: 'alternador' })) as any;
    expect(t.resolveVehicle).toHaveBeenCalledWith('81759');
    const where = t.totalsWhere();
    expect(where.vehicleId).toBe('v-759');
    expect(JSON.stringify(where)).toContain('alternador');
    expect(t.listCall().where).toEqual(where);
    expect(out.totais).toMatchObject({ eventos: 2, quebras: 1, eventosQueNaoSaoQuebra: 1 });
    expect(out.recorte).toMatchObject({ carro: '81759' });
    expect(out.recorte.falha).toContain('alternador');
    expect(out.periodo).toBe('01/12/2026 a 22/12/2026');
    expect(out.regra).toBe(QUEBRA_RULE);
    expect(out.lista.itens[0].carro).toBe('81759');
    expect(out.lista.mostrando).toBe('2 de 2');
  });

  it('carro não encontrado devolve erro, nunca total zero, e não consulta eventos', async () => {
    const t = setup({ vehicle: null });
    const out = (await t.eventos.run({ ...DEZ, carro: '99999' })) as any;
    expect(out.encontrado).toBe(false);
    expect(out.erro).toMatch(/não encontrado/);
    expect(out.totais).toBeUndefined();
    expect(t.prisma.failureEvent.findMany).not.toHaveBeenCalled();
  });

  it('separa quebra de evento por ficha, grupo do CCO, origem, linha e carro', async () => {
    const rows = [
      ev({ fichaKind: 'S', ccoGroup: 'SOS', origin: 'OPERATOR', lineCode: '8700-10' }),
      ev({ fichaKind: 'A', ccoGroup: 'RAM', lineCode: '8700-10' }),
      ev({ fichaKind: null, ccoGroup: 'FRO', isUnscheduledReturn: false, lineCode: '6030-10', car: CAR2 }),
      ev({ fichaKind: null, ccoGroup: 'FRO', isUnscheduledReturn: false, lineCode: null, car: CAR2 }),
    ];
    const out = (await setup({ events: rows }).eventos.run(DEZ)) as any;
    expect(out.totais).toMatchObject({ eventos: 4, quebras: 2, carrosComEvento: 2, carrosComQuebra: 1 });
    expect(out.porTipoDeFicha['S (socorro)']).toEqual({ eventos: 1, quebras: 1 });
    // Ficha S e grupo SOS não são o cartão Socorros: a saída diz isso e aponta a ferramenta.
    expect(out.socorrosNota).toMatch(/NÃO são o número de socorros.*use socorros/);
    expect(out.porTipoDeFicha['sem ficha (ocorrência do CCO ou registro no sistema)']).toEqual({ eventos: 2, quebras: 0 });
    expect(out.porGrupoDoCco.find((g: any) => g.grupo === 'FRO')).toMatchObject({ nome: 'Falha com retorno operacional', eventos: 2, quebras: 0 });
    expect(out.porOrigem.Operador).toEqual({ eventos: 1, quebras: 1 });
    expect(out.porLinha.itens[0]).toEqual({ linha: '8700-10', eventos: 2, quebras: 2, carros: 1 });
    expect(out.porLinha.semLinhaInformada).toEqual({ eventos: 1, quebras: 0 });
    expect(out.carrosQueMaisAparecem.itens.map((c: any) => c.carro)).toEqual(['81759', '80015']);
    expect(out.porEstado).toEqual({ Encerrado: 4 });
  });

  it('lista cortada diz "mostrando N de M" e o total segue inteiro', async () => {
    const rows = Array.from({ length: 30 }, () => ev());
    const t = setup({ events: rows });
    const out = (await t.eventos.run(DEZ)) as any;
    expect(t.listCall().take).toBe(LIST_DEFAULT);
    expect(out.lista.itens).toHaveLength(LIST_DEFAULT);
    expect(out.lista.mostrando).toBe(`mostrando ${LIST_DEFAULT} de 30`);
    expect(out.totais.eventos).toBe(30);
  });

  it('sem evento no período: "Sem dados para este período" e a cobertura, nunca zeros', async () => {
    const out = (await setup({ events: [], lastOf: { fichas: '2026-12-10', cco: '2026-12-09', sistema: '2026-12-14' } }).eventos.run({ de: '2026-12-16', ate: '2026-12-22' })) as any;
    expect(out.semDados).toBe('Sem dados para este período. Eventos atualizados até 14/12.');
    expect(out.totais).toBeUndefined();
    expect(out.cobertura).toMatchObject({ fichasDeQuebraAte: '10/12/2026', ocorrenciasDoCcoAte: '09/12/2026', eventosRegistradosNoSistemaAte: '14/12/2026' });
    expect(out.nota).toMatch(/14\/12\/2026/);
  });

  it('avisa até onde vão as fichas e o km, e dá a conta até o último dia com km', async () => {
    const rows = [ev({ reportedAt: at('2026-12-05') }), ev({ reportedAt: at('2026-12-21'), isImported: false, fichaKind: null, ccoGroup: null })];
    const out = (await setup({ events: rows, lastKm: '2026-12-19', lastOf: { fichas: '2026-12-10' } }).eventos.run(DEZ)) as any;
    expect(out.cobertura.kmAte).toBe('19/12/2026');
    expect(out.avisos.join(' ')).toMatch(/Fichas de quebra atualizadas até 10\/12\/2026\./);
    expect(out.avisos.join(' ')).toMatch(/km da frota até 19\/12\/2026/);
    // O que explica a conta vai como nota interna; frase pronta, só a da data.
    for (const a of out.avisos as string[]) expect(usesCoverageJargon(a.split('Nota interna')[0] as string)).toBe(false);
    expect(out.totais.quebras).toBe(2);
    expect(out.totais.quebrasAteOUltimoDiaComKm).toBe(1);
  });

  it('sem datas usa os últimos 30 dias e diz', async () => {
    const t = setup({ events: [ev()] });
    const out = (await t.eventos.run({})) as any;
    expect(out.periodo).toBe('23/11/2026 a 22/12/2026');
    expect(out.periodoAssumido).toMatch(/30 dias/);
    expect(t.totalsWhere().reportedAt.gte).toEqual(dayStart('2026-11-23'));
  });

  it('recusa data invertida e período maior que um ano', async () => {
    const t = setup();
    expect(((await t.eventos.run({ de: '2026-12-10', ate: '2026-12-01' })) as any).erro).toMatch(/antes da inicial/);
    expect(((await t.eventos.run({ de: '2024-01-01', ate: '2026-12-01' })) as any).erro).toMatch(/até 366 dias/);
  });

  it('quebra de carro fora da frota é dita à parte', async () => {
    const out = (await setup({ events: [ev(), ev({ vehicleId: 'v-guincho', vehicle: { code: '9001', ccoPrefix: null } })] }).eventos.run(DEZ)) as any;
    expect(out.totais.quebrasDeCarroForaDaFrota).toMatch(/^1 /);
  });

  it('traz o aviso da mudança na forma de lançar quando a comparação cruza a virada', async () => {
    const breaks = [{ month: '2026-12', before: 290, after: 920, kmBefore: 1, kmAfter: 1, monthsBefore: 6, monthsAfter: 6 }];
    const out = (await setup({ events: [ev()], breaks }).eventos.run(DEZ)) as any;
    expect(out.avisosDeRegistro[0]).toMatch(/mudou a forma de lançar/);
  });

  it('os cartões da tela vêm do EventsService, marcados como frota inteira', async () => {
    const out = (await setup({ events: [ev()] }).eventos.run({ ...DEZ, falha: 'porta' })) as any;
    expect(out.cartoesDaTelaDeEventosAgora).toMatchObject({ registradosHoje: 2, aguardandoTriagem: 5, segurancaEmAberto: 1, deferidos: 3 });
    expect(out.cartoesDaTelaDeEventosAgora.nota).toMatch(/frota inteira/);
  });
});

describe('eventos: falhas que mais derrubaram carro', () => {
  it('sem outro filtro, os números são os do cartão Maiores falhas (por defeito e por família)', async () => {
    const t = setup({ events: [ev()] });
    const out = (await t.eventos.run({ ...DEZ, carro: '81759' })) as any;
    expect(t.topFailures).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-22', vehicleId: 'v-759', by: 'cco' });
    expect(t.topFailures).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-22', vehicleId: 'v-759', by: 'code' });
    const f = out.falhasQueMaisDerrubaramCarro;
    expect(f.fonte).toMatch(/cartão Maiores falhas/);
    expect(f.quebrasNoPeriodoDoRanking).toBe(14);
    expect(f.porDefeito).toEqual({ quebrasSemDefeitoApontado: 2, itens: [{ defeito: 'Mecânica', quebras: 7, participacao: '50%', carros: 6, noPeriodoAnterior: 9 }] });
    expect(f.porFamilia.itens[0]).toMatchObject({ familia: 'Motor', codigo: 'K', modo: 'Inoperante', quebras: 7 });
  });

  it('quando o cartão recua para o último dia com km, o período do ranking é dito', async () => {
    const t = setup({ events: [ev()] });
    t.topFailures.mockImplementation((q: any) =>
      Promise.resolve({ by: q.by, items: [], total: 0, unclassified: 0, previousRange: { from: '2026-11-12', to: '2026-11-30' }, requested: { from: q.from, to: q.to }, used: { from: '2026-12-01', to: '2026-12-19' }, fellBack: true }),
    );
    const f = ((await t.eventos.run(DEZ)) as any).falhasQueMaisDerrubaramCarro;
    expect(f.periodo).toBe('01/12/2026 a 19/12/2026');
    // O corte não é explicado: o período do cartão vem em campo, a frase é só a data e o resto é nota interna.
    expect(f).toMatchObject({ periodoPedido: '01/12/2026 a 22/12/2026', fraseParaOUsuario: 'Os cartões do Dashboard vão até 19/12.' });
    expect(f.aviso).toMatch(/^Nota interna \(não repita ao usuário\): este ranking é o do cartão/);
    expect(f.semDados).toBe('Sem dados para este período');
  });

  it('com filtro que o cartão não tem, aplica a mesma regra ao recorte e não chama o cartão', async () => {
    const rows = [ev({ ccoDefect: 'Elétrica' }), ev({ ccoDefect: 'Elétrica', car: CAR2 }), ev({ ccoDefect: 'Suspensão' }), ev({ ccoDefect: 'Elétrica', isUnscheduledReturn: false })];
    const t = setup({ events: rows });
    const out = (await t.eventos.run({ ...DEZ, linha: '8700-10' })) as any;
    expect(t.topFailures).not.toHaveBeenCalled();
    const f = out.falhasQueMaisDerrubaramCarro;
    expect(f.fonte).toMatch(/aplicada a este recorte/);
    expect(f.quebrasNoPeriodoDoRanking).toBe(3);
    expect(f.porDefeito.itens[0]).toEqual({ defeito: 'Elétrica', quebras: 2, participacao: '66,7%', carros: 2 });
    expect(f.porDefeito.mostrando).toBe('2 de 2');
    // O que o CCO mais apontou, contando também o que não é quebra.
    expect(out.defeitosMaisRegistrados.itens[0]).toEqual({ defeito: 'Elétrica', eventos: 3, quebras: 2, carros: 2 });
  });
});

describe('rankFailures: a regra do cartão', () => {
  const row = (over: Partial<RankRow> = {}): RankRow => ({ vehicleId: 'a', status: 'CLOSED', isUnscheduledReturn: true, ccoDefect: 'Elétrica', failureModeCode: 'IN', subsystemCode: '030-000', catalogItem: null, ...over });

  it('só quebra não cancelada; sem defeito fica fora e é contada; empate pelo nome', () => {
    const r = rankFailures(
      [
        row(),
        row({ vehicleId: 'b' }),
        row({ ccoDefect: 'Suspensão' }),
        row({ ccoDefect: 'Ar Condicionado' }),
        row({ ccoDefect: null, catalogItem: { description: 'Porta não fecha' } }),
        row({ ccoDefect: null }),
        row({ isUnscheduledReturn: false }),
        row({ status: 'CANCELLED' }),
      ],
      'cco',
    );
    expect(r.total).toBe(6);
    expect(r.unclassified).toBe(1);
    expect(r.items.map((i) => [i.label, i.count, i.vehicles])).toEqual([
      ['Elétrica', 2, 2],
      ['Ar Condicionado', 1, 1],
      ['Porta não fecha', 1, 1],
      ['Suspensão', 1, 1],
    ]);
    expect(r.items[0]!.share).toBeCloseTo(2 / 6);
  });

  it('por família usa modo × subsistema e tira o "subsistema não identificado" do nome', () => {
    expect(failureKey(row(), 'code')).toMatchObject({ key: 'IN-030-000', label: 'Elétrico' });
    expect(failureKey(row({ subsystemCode: null }), 'code')).toBeNull();
  });

  it('o rótulo da ocorrência importada é o da tela', () => {
    const text = 'CCO: Elétrica · texto livre · constatado: alternador sem carga';
    expect(realEventLabel(text)).toBe(screenLabel(text));
  });
});

describe('série do período', () => {
  it('dia a dia até o último dia com dado; depois dele é "sem dado", não zero', () => {
    const s = seriesOut([{ reportedAt: at('2026-12-01'), isUnscheduledReturn: true }, { reportedAt: at('2026-12-03'), isUnscheduledReturn: false }], '2026-12-01', '2026-12-10', '2026-12-04', '2026-12-02') as any;
    expect(s.por).toBe('dia');
    expect(s.pontos).toEqual([
      { dia: '01/12', eventos: 1, quebras: 1 },
      { dia: '02/12', eventos: 0, quebras: 0 },
      { dia: '03/12', eventos: 1, quebras: 0, semFicha: true },
      { dia: '04/12', eventos: 0, quebras: 0, semFicha: true },
    ]);
    expect(s.semDadoDepoisDe).toBe('04/12/2026');
    expect(s.fraseParaOUsuario).toBe('Dados atualizados até 04/12.');
    expect(s.notaInterna).toMatch(/05\/12\/2026 a 10\/12\/2026 não há evento registrado: não trate como zero/);
    expect(s.diaComMaisQuebras).toMatch(/^01\/12/);
  });

  it('acima de 62 dias vem mês a mês, com o mês partido marcado', () => {
    const s = seriesOut([{ reportedAt: at('2026-10-15'), isUnscheduledReturn: true }], '2026-09-10', '2026-12-22', '2026-12-22', null) as any;
    expect(s.por).toBe('mês');
    expect(s.pontos.map((p: any) => p.mes)).toEqual(['set/2026', 'out/2026', 'nov/2026', 'dez/2026']);
    expect(s.pontos[0].parcial).toMatch(/a partir de 10\/09/);
    expect(s.pontos[1]).toEqual({ mes: 'out/2026', eventos: 1, quebras: 1 });
    expect(s.pontos[3].parcial).toMatch(/até 22\/12/);
  });

  it('a ferramenta traz a série e o dia com mais quebras', async () => {
    const out = (await setup({ events: [ev({ reportedAt: at('2026-12-02') }), ev({ reportedAt: at('2026-12-02') }), ev({ reportedAt: at('2026-12-07') })] }).eventos.run(DEZ)) as any;
    expect(out.serie.pontos).toHaveLength(22);
    expect(out.serie.diaComMaisQuebras).toBe('02/12 (2 quebras, 2 eventos)');
  });
});

describe('eventos: recortes dos cartões', () => {
  const triage = { destination: 'DEFER', decidedAt: at('2026-12-20', '15:00:00'), slaSeconds: 1800, note: 'Roda até a noite', reasonCode: { description: 'Baixo impacto na operação' } };

  it('aguardando triagem: a conta do cartão, do mais antigo para o mais novo, com a espera', async () => {
    const rows = [ev({ status: 'REGISTERED', reportedAt: at('2026-12-21', '15:00:00'), isImported: false }), ev({ status: 'IN_TRIAGE', reportedAt: at('2026-12-22', '14:20:00'), car: CAR2, isImported: false })];
    const t = setup({ events: rows });
    const out = (await t.eventos.run({ recorte: 'aguardando_triagem', limite: 1 })) as any;
    const call = t.listCall();
    expect(call.where.AND[1]).toEqual({ status: { in: AWAITING_TRIAGE } });
    expect(call.orderBy[0]).toEqual({ reportedAt: 'asc' });
    expect(call.where.AND[0].reportedAt).toBeUndefined(); // situação de agora: sem período
    expect(out.recorteDoCartao).toBe('Aguardando triagem');
    expect(out.numeroDoCartaoNaTela).toBe(5);
    expect(out.total).toBe(2);
    expect(out.mostrando).toBe('mostrando 1 de 2');
    expect(out.carros.lista).toEqual(['81759', '80015']);
    expect(out.itens[0]).toMatchObject({ carro: '81759', esperaHa: '24 h', triagem: 'ainda sem decisão', estado: 'Registrado' });
  });

  it('segurança em aberto: evento não encerrado cuja falha é de segurança pela regra da tela', async () => {
    const rules = [{ id: 'r', failureModeCode: null, subsystemCode: '021-000', isSafety: true, isFastTrack: false, isDeferrable: false, isActive: true }];
    const rows = [
      ev({ status: 'IN_MAINTENANCE', subsystemCode: '021-000' }), // regra por código
      ev({ status: 'REGISTERED', subsystemCode: '174-010', catalogItem: { description: 'Porta', isSafety: true, isFastTrack: false, isDeferrable: false }, car: CAR2 }), // catálogo
      ev({ status: 'REGISTERED', subsystemCode: '031-000' }), // não é de segurança
    ];
    const t = setup({ events: rows, rules });
    const out = (await t.eventos.run({ recorte: 'seguranca_em_aberto' })) as any;
    expect(t.listCall().where.AND[1]).toEqual({ status: { notIn: NOT_OPEN } });
    expect(out.total).toBe(2);
    expect(out.itens.every((i: any) => i.seguranca === true)).toBe(true);
    expect(out.numeroDoCartaoNaTela).toBe(1);
  });

  it('deferidos: destino, motivo e observação da triagem, e a pendência anotada no carro', async () => {
    const rows = [ev({ status: 'DEFERRED', isUnscheduledReturn: false, triage, workOrder: { code: 'OS-2026-000021' }, isImported: false })];
    const backlog = [{ description: 'Ar sem gelar (deferido na triagem)', createdAt: at('2026-12-20'), vehicle: { code: '759', ccoPrefix: '81759' } }];
    const t = setup({ events: rows, backlog });
    const out = (await t.eventos.run({ recorte: 'deferidos', estado: 'encerrado' })) as any;
    expect(t.listCall().where.AND[1]).toEqual({ status: 'DEFERRED' });
    expect(t.listCall().where.AND[0].status).toBeUndefined(); // o recorte vence o estado
    expect(out.aviso).toMatch(/recorte vence/);
    expect(out.itens[0].triagem).toEqual({ destino: 'Segue na linha (manutenção à noite)', motivo: 'Baixo impacto na operação', observacao: 'Roda até a noite', decididaEm: '20/12/2026 15:00', tempoAteADecisao: '30 min' });
    expect(out.itens[0]).toMatchObject({ contaComoQuebra: false, os: 'OS-2026-000021', esperaHa: '2 dias' });
    expect(out.pendenciasDeDeferimentoNosCarros.itens[0]).toEqual({ carro: '81759', pendencia: 'Ar sem gelar (deferido na triagem)', desde: '20/12/2026' });
    expect(t.prisma.vehicleBacklogItem.findMany.mock.calls[0][0].where).toMatchObject({ resolvedAt: null, source: 'DEFERRED_EVENT' });
  });

  it('recorte com filtro avisa que o cartão da tela é da frota inteira', async () => {
    const out = (await setup({ events: [] }).eventos.run({ recorte: 'deferidos', carro: '81759' })) as any;
    expect(out.total).toBe(0);
    expect(out.notaDoCartao).toMatch(/frota inteira/);
    expect(out.nota).toMatch(/Nenhum evento em "Deferidos"/);
  });
});

describe('pendencias_do_carro', () => {
  const item = (over: Ev = {}) => ({ id: `b-${(seq += 1)}`, vehicleId: CAR.id, description: 'Banco 12 rasgado', source: 'CLEANING', createdAt: at('2026-12-01'), vehicle: { code: '759', ccoPrefix: '81759' }, catalogItem: null, scopeItems: [], ...over });

  it('pendência em aberto é a sem data de resolução (a lista do Planejamento)', () => {
    expect(backlogWhere({})).toEqual({ resolvedAt: null });
    expect(backlogWhere({ vehicleId: 'v-1', origem: 'deferido_na_triagem' })).toEqual({ resolvedAt: null, vehicleId: 'v-1', source: 'DEFERRED_EVENT' });
  });

  it('frota: total, por origem, carros com pendência e a parada em que já entrou', async () => {
    const backlog = [
      item(),
      item({ source: 'DEFERRED_EVENT', description: 'Ar sem gelar', scopeItems: [{ scheduledMaintenance: { status: 'CONFIRMED', plannedDate: at('2026-12-28'), projectedDate: at('2026-12-30') } }] }),
      item({ vehicleId: CAR2.id, vehicle: { code: '015', ccoPrefix: '80015' }, source: 'MANUAL', scopeItems: [{ scheduledMaintenance: { status: 'DONE', plannedDate: at('2026-11-01'), projectedDate: at('2026-11-01') } }] }),
    ];
    const t = setup({ backlog, events: [] });
    const out = (await t.pendencias.run({})) as any;
    expect(t.prisma.vehicleBacklogItem.findMany.mock.calls[0][0]).toMatchObject({ where: { resolvedAt: null }, orderBy: { createdAt: 'asc' } });
    expect(out.pendenciasEmAberto).toBe(3);
    expect(out.porOrigem).toEqual({ 'avaria da limpeza': 1, 'deferido na triagem': 1, manual: 1 });
    expect(out.carrosComPendencia.itens[0]).toMatchObject({ carro: '81759', pendencias: 2 });
    expect(out.itens.lista[1]).toMatchObject({ carro: '81759', origem: 'deferido na triagem', jaNoEscopoDaParadaDe: '28/12/2026', abertaHa: '21 dias' });
    expect(out.itens.lista[2].foraDeEscopo).toBeDefined(); // parada já concluída não conta
    expect(out.itens.mostrando).toBe('3 de 3');
    expect(out.falhasDeferidasNaTriagem.total).toBe(0);
  });

  it('um carro pelo prefixo do CCO; carro não encontrado é erro', async () => {
    const t = setup({ backlog: [item()], events: [] });
    const out = (await t.pendencias.run({ carro: '81759', origem: 'limpeza' })) as any;
    expect(t.prisma.vehicleBacklogItem.findMany.mock.calls[0][0].where).toEqual({ resolvedAt: null, vehicleId: 'v-759', source: 'CLEANING' });
    expect(out.recorte).toEqual({ carro: '81759', origem: 'avaria da limpeza' });
    expect(out.carrosComPendencia).toBeUndefined();
    const miss = (await setup({ vehicle: null }).pendencias.run({ carro: '99999' })) as any;
    expect(miss.encontrado).toBe(false);
  });

  it('sem pendência diz que não há, com o recorte', async () => {
    const out = (await setup({ backlog: [], events: [] }).pendencias.run({ carro: '81759' })) as any;
    expect(out.pendenciasEmAberto).toBe(0);
    expect(out.nota).toMatch(/Nenhuma pendência em aberto no carro 81759/);
  });
});

describe('tamanho e schema', () => {
  it('a saída cabe no teto e toda lista encurtada diz quanto ficou', async () => {
    const long = 'x'.repeat(400);
    const rows = Array.from({ length: 40 }, (_, i) => ev({ reportedDescription: long, isImported: false, failureModeCode: null, locationDescription: long, lineCode: `L${i}`, ccoDefect: `Defeito ${i}` }));
    const out = (await setup({ events: rows }).eventos.run({ ...DEZ, limite: 40, origem: 'cco' })) as any;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(OUTPUT_BUDGET);
    expect(out.avisoDeTamanho).toMatch(/mostrando N de M/);
    expect(out.lista.mostrando).toBe(`mostrando ${out.lista.itens.length} de 40`);
    expect(out.totais.eventos).toBe(40);
  });

  it('fitOutput não mexe no que já cabe', () => {
    const holder = { mostrando: '2 de 2', itens: [1, 2] };
    const out = fitOutput({ holder }, [{ holder, key: 'itens', total: 2, min: 1 }]);
    expect(out).toEqual({ holder: { mostrando: '2 de 2', itens: [1, 2] } });
  });

  it('schema: aceita o vazio e os filtros; recusa valor fora da lista', () => {
    const { eventos, pendencias } = setup();
    expect(eventos.name).toBe('eventos');
    expect(pendencias.name).toBe('pendencias_do_carro');
    expect(eventos.schema.safeParse({}).success).toBe(true);
    expect(eventos.schema.safeParse({ ...DEZ, carro: '81759', ficha: 'S', grupoCco: 'SOS', estado: 'deferido', origem: 'operador', secoes: ['horas', 'motoristas'], recorte: 'deferidos', soQuebras: true, lote: '81' }).success).toBe(true);
    expect(eventos.schema.safeParse({ de: '01/12/2026' }).success).toBe(false);
    expect(eventos.schema.safeParse({ ficha: 'X' }).success).toBe(false);
    expect(eventos.schema.safeParse({ limite: 500 }).success).toBe(false);
    expect(pendencias.schema.safeParse({ origem: 'limpeza' }).success).toBe(true);
    expect(eventos.label({ ...DEZ, carro: '81759', falha: 'porta' })).toBe('Eventos e quebras de 01/12 a 22/12 do carro 81759 (porta)');
    expect(eventos.label({ recorte: 'seguranca_em_aberto' })).toBe('Segurança em aberto agora');
    expect(eventos.description).not.toMatch(/estourad|fora da rua|ERP|JB/i);
  });

  it('horas e motoristas só sob pedido', async () => {
    const rows = [ev({ reportedAt: at('2026-12-05', '07:30:00'), operatorId: 'op-1' }), ev({ reportedAt: at('2026-12-05', '19:00:00') })];
    const t = setup({ events: rows });
    const base = (await t.eventos.run(DEZ)) as any;
    expect(base.porFaixaDeHora).toBeUndefined();
    expect(base.porMotorista).toBeUndefined();
    const out = (await t.eventos.run({ ...DEZ, secoes: ['horas', 'motoristas'] })) as any;
    expect(out.porFaixaDeHora[2]).toEqual({ faixa: '06h a 09h', eventos: 1, quebras: 1 });
    expect(out.porMotorista.itens[0]).toEqual({ motorista: 'JOSE (RE 1234)', eventos: 1, quebras: 1 });
    expect(out.porMotorista.eventosSemMotoristaInformado).toBe(1);
    expect(out.lista).toBeUndefined();
  });

  it('waitText', () => {
    expect(waitText(40 * 60_000)).toBe('40 min');
    expect(waitText(5 * 3_600_000)).toBe('5 h');
    expect(waitText(72 * 3_600_000)).toBe('3 dias');
  });
});
