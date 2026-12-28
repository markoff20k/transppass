/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import 'reflect-metadata';
import type { AvailabilityImpact, FoundDefects } from '@app/shared';
import { buildDiagnosisTools, matchCatalog, parseSignature, readFailureText, type CatalogCandidate } from './diagnosis';

/** O texto da consulta crua: as consultas levam uma marca /* diag:nome *\/ para o mock responder. */
function tagOf(args: unknown[]): string {
  const first = args[0] as { strings?: string[] } | string[];
  const text = Array.isArray(first) ? first.join('?') : (first.strings ?? []).join('?');
  return /diag:([a-z-]+)/.exec(text)?.[1] ?? '?';
}

const AC_ITEM = {
  id: 'cat-ac',
  code: 'AC-CLI-01',
  description: 'Ar-condicionado sem refrigeração',
  system: 'Conforto',
  subsystem: 'Climatização',
  failureModeCode: 'NR',
  subsystemCode: '031-002',
  probableCause: 'Carga de gás ou compressor',
  estimatedRepairMinutes: 120,
  fieldResolutionRate: null,
  fieldResolutionSamples: 0,
  isSafety: false,
  isFastTrack: false,
  isDeferrable: true,
  correctiveKits: [
    {
      code: 'KIT-AC-CLI-01',
      name: 'Kit corretivo — Ar-condicionado sem refrigeração',
      items: [
        { materialId: 'm-gas', quantity: 1, material: { code: '122328', description: 'GAS AR CONDICIONADO', unit: 'un', stockQty: 4, isActive: true } },
        { materialId: 'm-mag', quantity: 1, material: { code: '122330', description: 'MAGNETO EMBREAGEM', unit: 'un', stockQty: 0, isActive: true } },
      ],
    },
  ],
};

interface Raw {
  [tag: string]: unknown[] | ((args: unknown[]) => unknown[]);
}

function build(raw: Raw = {}, opts: { items?: unknown[]; vehicle?: { id: string; code: string; plate: string | null } | null; impact?: AvailabilityImpact; fleet?: FoundDefects; /** Quanto um kit de preventiva já separado segura de cada material. */ kitHeld?: Record<string, number> } = {}) {
  const queryRaw = jest.fn(async (...args: unknown[]) => {
    const r = raw[tagOf(args)];
    return typeof r === 'function' ? r(args) : (r ?? []);
  });
  const prisma = {
    $queryRaw: queryRaw,
    failureCatalogItem: { findMany: jest.fn().mockResolvedValue(opts.items ?? [AC_ITEM]) },
    failureCodeRule: { findMany: jest.fn().mockResolvedValue([]) },
    material: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'm-gas', code: '122328', description: 'GAS AR CONDICIONADO', unit: 'un', stockQty: 4, reorderPoint: 2, isActive: true },
        { id: 'm-mag', code: '122330', description: 'MAGNETO EMBREAGEM', unit: 'un', stockQty: 0, reorderPoint: 1, isActive: true },
        { id: 'm-filtro', code: '100592', description: 'FILTRO DIESEL', unit: 'un', stockQty: 0, reorderPoint: null, isActive: true },
      ]),
    },
    materialRequest: { groupBy: jest.fn().mockResolvedValue([{ materialId: 'm-gas', _sum: { quantity: 3 } }]) },
    kitSeparation: {
      findMany: jest.fn().mockResolvedValue(
        opts.kitHeld ? [{ id: 'sep-1', kit: { items: Object.entries(opts.kitHeld).map(([materialId, quantity]) => ({ materialId, quantity })) } }] : [],
      ),
    },
    vehicle: {
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, code: id.replace('v-', ''), ccoPrefix: `81${id.replace('v-', '')}`, model: 'O500 U-AC', lot: id === 'v-100' ? 'AR9' : 'E8', technology: id === 'v-300' ? 'EBUS' : 'DIESEL' })),
      ),
      findUnique: jest.fn().mockResolvedValue({ code: '604', ccoPrefix: '81604', model: 'O500 U-AC', technology: 'DIESEL' }),
    },
    failureEvent: { findMany: jest.fn().mockResolvedValue([]) },
    maintenanceRecord: { groupBy: jest.fn().mockResolvedValue([]) },
  };
  const foundDefects = { build: jest.fn().mockResolvedValue(opts.fleet ?? fleetDefects()) };
  const impact = { availability: jest.fn().mockResolvedValue(opts.impact ?? impactData()) };
  const findVehicle = jest.fn().mockResolvedValue(opts.vehicle === undefined ? { id: 'v-604', code: '604', plate: 'ABC1D23' } : opts.vehicle);
  const tools = buildDiagnosisTools({ prisma: prisma as never, foundDefects: foundDefects as never, impact: impact as never, findVehicle });
  const run = (name: string, input: Record<string, unknown>) => {
    const t = tools.find((x) => x.name === name)!;
    return t.run(t.schema.parse(input)) as Promise<Record<string, any>>;
  };
  return { tools, run, prisma, queryRaw, foundDefects, impact, findVehicle };
}

const stats = (over: Record<string, number> = {}) => [{ carroDias: 40, ocorrencias: 50, carros: 30, perdidas: 12, quebras: 5, base: 38, reincidiu: 15, ...over }];

function fleetDefects(): FoundDefects {
  return {
    scope: 'all',
    lot: null,
    families: [
      {
        key: 'hvac',
        label: 'Ar-condicionado',
        count: 60,
        share: 0.6,
        vehicles: 40,
        previous: 40,
        replaced: 0,
        items: [{ key: 'hvac.x', label: 'Manta do ar-condicionado', codes: ['2501'], count: 30, share: 0.5, vehicles: 20, previous: 20, replaced: 0 }],
        topVehicles: [{ vehicleId: 'v-1', code: '1', ccoPrefix: '81001', count: 4 }],
      },
      { key: 'doors', label: 'Portas', count: 40, share: 0.4, vehicles: 30, previous: 50, replaced: 0, items: [], topVehicles: [] },
    ],
    total: 100,
    vehicles: 60,
    previousTotal: 90,
    notDefect: { count: 5, items: [{ label: 'Não consta defeito', count: 5 }] },
    unclassified: 0,
    previousRange: { from: '2026-10-02', to: '2026-10-31' },
    requested: { from: '2026-11-01', to: '2026-11-30' },
    used: { from: '2026-11-01', to: '2026-11-30' },
    fellBack: false,
  };
}

function impactData(): AvailabilityImpact {
  const car = (id: string, minutes: number, group: 'ALL' | 'RETAINED' | 'PARTIAL', retainedDays: number) => ({
    vehicleId: id,
    code: id.replace('v-', ''),
    ccoPrefix: `81${id.replace('v-', '')}`,
    plate: null,
    model: 'O500 U-AC',
    group,
    minutes,
    share: minutes / 1_000_000,
    retainedDays,
    partialDays: group === 'PARTIAL' ? 3 : 0,
    lastRun: group === 'ALL' ? '2026-09-03' : null,
  });
  return {
    requested: { from: '2026-11-01', to: '2026-11-30' },
    used: { from: '2026-11-01', to: '2026-11-30' },
    fellBack: false,
    days: 30,
    fleet: 450,
    operational: 0.904,
    target: 0.93,
    hoursPerCar: 20.6,
    targetHoursPerCar: 21,
    baseMinutes: 1_000_000,
    downMinutes: 96_000,
    plannedMinutes: 0,
    reserveMinutes: 0,
    groups: [
      { group: 'ALL', cars: 1, minutes: 42_000 },
      { group: 'RETAINED', cars: 1, minutes: 30_000 },
      { group: 'PARTIAL', cars: 1, minutes: 900 },
    ],
    top: { cars: 3, minutes: 72_900, simulated: 0.977 },
    cars: [car('v-200', 42_000, 'ALL', 30), car('v-100', 30_000, 'RETAINED', 20), car('v-300', 900, 'PARTIAL', 0)],
  };
}

describe('reconhecer a falha', () => {
  it('lê modo e sistema do texto livre', () => {
    expect(readFailureText('ar-condicionado não refrigera')).toEqual({ mode: 'NR', subsystem: null, system: '031' });
    expect(readFailureText('Motor sem força')).toEqual({ mode: 'PF', subsystem: null, system: '011' });
    expect(readFailureText('porta não fecha')).toEqual({ mode: 'AF', subsystem: '174-010', system: '174' });
    // A frase mais longa vence: "motor de partida" é o elétrico, não o motor.
    expect(readFailureText('motor de partida não liga')).toEqual({ mode: 'SP', subsystem: '030-001', system: '030' });
  });

  it('código composto vence o texto; código do catálogo e da queixa são reconhecidos', () => {
    expect(parseSignature({ codigo: 'pf-011-000', falha: 'porta não fecha' })).toMatchObject({ mode: 'PF', subsystem: '011-000', system: '011', via: 'código da falha' });
    expect(parseSignature({ codigo: 'AC-CLI-01' })).toMatchObject({ catalogCode: 'AC-CLI-01', via: 'código do catálogo' });
    expect(parseSignature({ codigo: '6002' })).toMatchObject({ allegedCode: '6002' });
    expect(parseSignature({ subsistema: '031-002' })).toMatchObject({ subsystem: '031-002', system: '031', via: 'subsistema' });
  });

  it('o catálogo casa por modo + sistema, mas não só pelo sistema', () => {
    const items: CatalogCandidate[] = [AC_ITEM, { ...AC_ITEM, id: 'cat-mot', code: 'MEC-MOT-01', description: 'Superaquecimento do motor', failureModeCode: 'SA', subsystemCode: '011-003', probableCause: 'Radiador' }];
    expect(matchCatalog(items, parseSignature({ codigo: 'NR-031-000' }))?.item.code).toBe('AC-CLI-01');
    expect(matchCatalog(items, parseSignature({ codigo: 'PF-011-000' }))).toBeNull();
    expect(matchCatalog(items, parseSignature({ codigo: 'mec-mot-01' }))?.item.code).toBe('MEC-MOT-01');
  });
});

describe('diagnostico_falha', () => {
  it('por código: histórico, constatado na queixa, peças com saldo e sugestão marcada como não diagnóstico', async () => {
    const { run, queryRaw } = build({
      count: [{ n: 50 }],
      stats: stats(),
      cars: [{ id: 'v-604', dias: 9, ultima: new Date('2026-12-02T12:00:00Z') }],
      alleged: [
        { code: '1603', text: 'MOTOR SEM FORCA', n: 28 },
        { code: '1600', text: 'MOTOR', n: 2 },
      ],
      found: [
        { code: '1603', text: 'MOTOR SEM FORCA', n: 10 },
        { code: '1699', text: 'NAO CONSTA DEFEITO', n: 5 },
        { code: null, text: null, n: 2 },
      ],
      parts: [{ id: 'm-filtro', fichas: 4 }],
      'parts-base': [{ n: 20 }],
    });
    const out = await run('diagnostico_falha', { codigo: 'PF-011-000' });
    expect(out.falha).toMatchObject({ codigo: 'PF-011-000', descricao: 'Motor · Perda de potência / sem força', reconhecidaPor: 'código da falha' });
    expect(out.historicoDaFrota).toMatchObject({ recorte: 'mesma falha codificada (PF-011-000)', ocorrencias: 50, carros: 30 });
    expect(out.historicoDaFrota.repeticaoDaQueixaEm30Dias).toMatchObject({ pct: 39.5, dias: 38, voltaram: 15 });
    // Não é a lista Falhas reincidentes: a saída aponta a ferramenta que tem a definição.
    expect(out.historicoDaFrota.repeticaoDaQueixaEm30Dias.naoEAListaFalhasReincidentes).toMatch(/falhas_reincidentes/);
    expect(out.historicoDaFrota.carrosQueMaisRepetem[0]).toMatchObject({ carro: '81604', dias: 9 });
    // Só a queixa com peso entra (1600 tem 2 fichas de 30).
    expect(out.constatadoQuandoAlegada.queixas).toEqual(['1603 MOTOR SEM FORCA']);
    expect(out.constatadoQuandoAlegada.fichasComDefeito).toBe(10);
    expect(out.constatadoQuandoAlegada.naoConfirmaramDefeito.fichas).toBe(5);
    expect(out.constatadoQuandoAlegada.semCodigoDeDefeito).toBe(2);
    expect(out.pecasMaisAplicadas.pecas[0]).toMatchObject({ codigo: '100592', fichas: 4, pctDasFichas: 20, saldoLivre: 0 });
    expect(out.catalogo.aviso).toMatch(/Nenhum item do catálogo/);
    expect(out.sugestoes.natureza).toMatch(/não é diagnóstico/);
    expect(out.sugestoes.itens.join(' ')).toMatch(/Sem saldo livre no almoxarifado: FILTRO DIESEL/);
    expect(out.sugestoes.itens.join(' ')).toMatch(/Reincidência alta \(39,5%/);
    expect(out.carro).toBeUndefined();
    // O recorte da contagem é o código composto.
    const countCall = queryRaw.mock.calls.find((c) => tagOf(c) === 'count')!;
    expect(JSON.stringify(countCall)).toContain('PF-011-000%');
  });

  it('por texto: casa o catálogo, mostra o kit com saldo livre e sobe para o sistema quando a amostra é pequena', async () => {
    let counts = 0;
    const { run } = build({
      count: () => [{ n: ++counts === 1 ? 3 : 40 }],
      stats: stats(),
      alleged: [{ code: '6002', text: 'AC NAO ESFRIA', n: 14 }],
      found: [{ code: '2501', text: 'MANTA DO AR CONDICIONADO', n: 8 }],
    });
    const out = await run('diagnostico_falha', { falha: 'ar-condicionado não refrigera' });
    expect(out.falha).toMatchObject({ codigo: 'NR-031', reconhecidaPor: 'texto' });
    expect(out.historicoDaFrota.recorte).toMatch(/^mesmo sistema \(031/);
    expect(out.catalogo).toMatchObject({ item: 'AC-CLI-01', causaProvavel: 'Carga de gás ou compressor', tempoEstimadoDeReparo: '2 h', resolucaoEmCampo: 'sem amostra de socorro ainda' });
    // 4 em estoque, 3 pedidas: 1 livre. Magneto sem saldo.
    expect(out.catalogo.kitCorretivo.itens).toEqual([
      { codigo: '122328', peca: 'GAS AR CONDICIONADO', quantidade: 1, unidade: 'un', saldoLivre: 1 },
      { codigo: '122330', peca: 'MAGNETO EMBREAGEM', quantidade: 1, unidade: 'un', saldoLivre: 0, semSaldoSuficiente: true },
    ]);
    expect(out.sugestoes.itens.join(' ')).toMatch(/Kit corretivo do catálogo \(KIT-AC-CLI-01\): sem saldo livre suficiente de MAGNETO EMBREAGEM/);
    expect(out.sugestoes.itens.join(' ')).toMatch(/Verificar primeiro: Manta do ar-condicionado/);
  });

  it('o kit de preventiva separado e ainda não entregue desconta do saldo livre', async () => {
    let counts = 0;
    const { run } = build({ count: () => [{ n: ++counts === 1 ? 3 : 40 }], stats: stats() }, { kitHeld: { 'm-gas': 1 } });
    const out = await run('diagnostico_falha', { falha: 'ar-condicionado não refrigera' });
    // 4 em estoque, 3 pedidas e 1 no kit separado: nada livre.
    expect(out.catalogo.kitCorretivo.itens[0]).toMatchObject({ codigo: '122328', saldoLivre: 0, semSaldoSuficiente: true });
  });

  it('sem catálogo nem falha reconhecível: pede mais dados em vez de inventar', async () => {
    const { run } = build({}, { items: [] });
    const out = await run('diagnostico_falha', { falha: 'xpto qualquer coisa' });
    expect(out.aviso).toMatch(/Não reconheci a falha/);
    expect(out.historicoDaFrota).toBeUndefined();
  });

  it('com o carro: traz o histórico dele com a falha e marca a reincidência', async () => {
    const { run, findVehicle } = build({
      count: [{ n: 50 }],
      stats: stats({ base: 5, reincidiu: 0 }),
      alleged: [{ code: '1603', text: 'MOTOR SEM FORCA', n: 28 }],
      car: [
        { em: new Date('2026-12-02T15:00:00Z'), codigo: 'PF-011-000', falha: 'Motor Sem Força · sem força', os: '123', quebra: true, constatado: 'TR FILTRO DIESEL', acoes: 'TR FILTRO DIESEL', pecas: 'FILTRO DIESEL' },
        { em: new Date('2026-11-24T15:00:00Z'), codigo: 'PF-011-000', falha: 'Motor Sem Força · fraco', os: null, quebra: false, constatado: null, acoes: null, pecas: null },
      ],
      'car-count': [{ janela: 6, noventa: 3 }],
      'car-records': [{ em: new Date('2026-12-02T15:00:00Z'), tipo: 'R', queixa: 'MOTOR SEM FORCA', constatado: 'TR FILTRO DIESEL', acoes: 'TR FILTRO DIESEL', pecas: 'FILTRO DIESEL' }],
    });
    const out = await run('diagnostico_falha', { codigo: 'PF-011-000', carro: '81604' });
    expect(findVehicle).toHaveBeenCalledWith('81604');
    expect(out.carro).toMatchObject({ carro: '81604', ocorrenciasNaJanela: 6, ocorrenciasUltimos90Dias: 3 });
    expect(out.carro.ultimasOcorrencias[0]).toMatchObject({ data: '02/12/2026', quebra: true, constatado: 'TR FILTRO DIESEL', diasDesdeAnterior: 8 });
    expect(out.carro.fichasComEssaQueixa[0]).toMatchObject({ tipo: 'R', constatado: 'TR FILTRO DIESEL' });
    expect(out.sugestoes.itens.join(' ')).toMatch(/O carro 81604 teve essa falha em 3 dias nos últimos 90/);
  });

  it('carro que não existe vira aviso, sem derrubar o resto', async () => {
    const { run } = build({ count: [{ n: 50 }], stats: stats() }, { vehicle: null });
    const out = await run('diagnostico_falha', { codigo: 'PF-011-000', carro: '99999' });
    expect(out.carro).toEqual({ erro: 'Carro 99999 não encontrado na frota' });
    expect(out.historicoDaFrota.ocorrencias).toBe(50);
  });

  it('exige ao menos uma entrada', () => {
    const { tools } = build();
    const t = tools.find((x) => x.name === 'diagnostico_falha')!;
    expect(t.schema.safeParse({ carro: '81604' }).success).toBe(false);
    expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
  });
});

describe('defeitos_constatados', () => {
  it('é o número do cartão, com o lote no prefixo do CCO e só as quebras', async () => {
    const { run, foundDefects } = build();
    const out = await run('defeitos_constatados', { de: '2026-11-01', ate: '2026-11-30', lote: 'E8', soQuebras: true });
    expect(foundDefects.build).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30', scope: 'breakdowns', lot: '81' });
    expect(out).toMatchObject({ fichasComDefeito: 100, fichasComDefeitoAntes: 90, carrosComDefeito: 60, familias: 2 });
    expect(out.maioresFamilias[0]).toMatchObject({ familia: 'Ar-condicionado', fichas: 60, carrosQueMaisRepetem: ['81001 (4 fichas)'] });
    expect(out.defeitosMaisFrequentes[0]).toMatchObject({ defeito: 'Manta do ar-condicionado', fichas: 30 });
  });

  it('um carro: as fichas dele nas janelas do cartão, com a frota ao lado', async () => {
    const { run, prisma } = build();
    prisma.maintenanceRecord.groupBy
      .mockResolvedValueOnce([
        { vehicleId: 'v-604', foundCode: '2501', foundText: 'MANTA DO AR CONDICIONADO', _count: { _all: 3 } },
        { vehicleId: 'v-604', foundCode: '2599', foundText: 'NAO CONSTA DEFEITO', _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([{ vehicleId: 'v-604', foundCode: '2501', foundText: 'MANTA DO AR CONDICIONADO', _count: { _all: 1 } }]);
    const out = await run('defeitos_constatados', { de: '2026-11-01', ate: '2026-11-30', carro: '604' });
    expect(out).toMatchObject({ carro: '81604', fichasComDefeito: 3, fichasComDefeitoAntes: 1 });
    expect(out.carrosComDefeito).toBeUndefined();
    expect(out.maioresFamilias[0]).toMatchObject({ familia: 'Ar-condicionado', fichas: 3, antes: 1, variacao: '+200%' });
    expect(out.frotaNoMesmoPeriodo).toEqual({ fichasComDefeito: 100, carrosComDefeito: 60, fichasPorCarro: 1.7 });
    const where = prisma.maintenanceRecord.groupBy.mock.calls[0][0].where;
    expect(where).toMatchObject({ vehicleId: 'v-604', kind: { notIn: ['PV', 'OF'] } });
  });
});

describe('impacto_disponibilidade', () => {
  it('ordena do que mais tirou, com pontos percentuais, motivo e a meta de 93%', async () => {
    const { run, prisma } = build();
    prisma.failureEvent.findMany.mockResolvedValue([
      { vehicleId: 'v-100', ccoDefect: 'Mecânica', reportedDescription: null, isUnscheduledReturn: true, catalogItem: null },
      { vehicleId: 'v-100', ccoDefect: 'Mecânica', reportedDescription: null, isUnscheduledReturn: false, catalogItem: null },
    ]);
    const out = await run('impacto_disponibilidade', { de: '2026-11-01', ate: '2026-11-30' });
    expect(out).toMatchObject({ periodo: '01/11/2026 a 30/11/2026', totalDeCarrosComPerda: 3, mostrando: '3 de 3', disponibilidade: '90,4%', meta: '93% das horas exigidas', distanciaDaMeta: '−2,6 pp' });
    expect(out.carros.map((c: { carro: string }) => c.carro)).toEqual(['81200', '81100', '81300']);
    expect(out.carros[0]).toMatchObject({ motivo: expect.stringMatching(/parado o período todo/), horasPerdidas: 700, pontosPercentuais: 4.2, diasRetido: 30, rodouPelaUltimaVezEm: '03/09/2026' });
    expect(out.carros[1]).toMatchObject({ falhasNoPeriodo: 2, quebras: 1, principaisFalhas: ['Mecânica (2)'] });
    expect(out.carros[2].motivo).toMatch(/quebra em operação/);
    expect(out.porMotivo[0]).toMatchObject({ carros: 1, horasPerdidas: 700, pontosPercentuais: 4.2 });
    // 1 - (96.000 - 72.900) / 1.000.000
    expect(out.seEssesCarrosEstivessemDisponiveis).toBe('97,7%');
  });

  it('recorte por tecnologia e limite, com os pontos ainda da frota inteira', async () => {
    const { run } = build();
    const out = await run('impacto_disponibilidade', { de: '2026-11-01', ate: '2026-11-30', tecnologia: 'DIESEL', limite: 1 });
    expect(out.carros).toHaveLength(1);
    expect(out.carros[0].carro).toBe('81200');
    expect(out).toMatchObject({ recorte: 'diesel', carrosNoRecorte: 2, horasPerdidasNoRecorte: 1200 });
    expect(out.avisoDoRecorte).toMatch(/frota inteira/);
  });

  it('sem dado no período diz isso', async () => {
    const { run } = build({}, { impact: { ...impactData(), days: 0, operational: null } });
    const out = await run('impacto_disponibilidade', { de: '2026-11-01', ate: '2026-11-30' });
    expect(out.semDados).toBe('Sem dados para este período');
  });
});
