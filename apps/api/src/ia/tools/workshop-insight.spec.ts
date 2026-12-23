/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON da ferramenta e montam um Prisma de mentira */
import 'reflect-metadata';
import type { BreakdownRisk, DashboardWidget, DayPlan, RepeatChain, RepeatFailures, VehicleRepeats } from '@app/shared';
import { DashboardService } from '../../dashboard/dashboard.service';
import { ESTIMATED_DOWNTIME } from '../../dashboard/widgets.service';
import { MaintenanceHistoryService } from '../../work-orders/maintenance-history.service';
import {
  buildWorkshopInsightTools,
  CHAINS_DEFAULT,
  DOWNTIME_TOOL_NAME,
  downtimeMethod,
  downtimeOut,
  fitList,
  MAX_OUT_CHARS,
  NO_DATA,
  PLAN_TOOL_NAME,
  planOut,
  RECORDS_DEFAULT,
  RECORDS_TOOL_NAME,
  recordsOut,
  recordsSchema,
  recordWhere,
  REPEATS_TOOL_NAME,
  repeatsOut,
  RISK_TOOL_NAME,
  riskOut,
  type WorkshopInsightDeps,
} from './workshop-insight';

/** Dia local ao meio-dia: o teste não depende do fuso da máquina. */
const at = (iso: string, h = 12, m = 0) => {
  const [y, mo, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, mo - 1, d, h, m, 0, 0);
};
const NOW = at('2026-12-22', 14);

// --- Cadastro: o serviço devolve 759, a tela mostra 81759 ---------------------------------------

const FLEET = [
  { id: 'v759', code: '759', ccoPrefix: '81759', plate: 'FLP7356' },
  { id: 'v015', code: '015', ccoPrefix: '80015', plate: 'GAB1C23' },
  { id: 'v412', code: '412', ccoPrefix: '80412', plate: 'HHH0A11' },
  { id: 'g1', code: '9001', ccoPrefix: null, plate: 'GUI0001' },
];
const resolveVehicle = async (ref: string) => {
  const k = ref.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return FLEET.find((v) => v.ccoPrefix === k || v.code === k || Number(v.code) === Number(k) || v.plate === k) ?? null;
};

// --- Fichas de mentira ----------------------------------------------------------------------

interface Rec {
  id: string;
  externalOs: string;
  ficha: string | null;
  vehicleId: string;
  openedAt: Date;
  kind: string;
  kindLabel: string | null;
  isPreventive: boolean;
  allegedText: string | null;
  allegedDetail: string | null;
  foundText: string | null;
  actions: string | null;
  fieldActions: string | null;
  driverName: string | null;
  line: string | null;
  mechanicReg: string | null;
  items: { componentCode: string | null; componentLabel: string; kmAtService: number | null; kmLimit: number | null; mechanicReg: string | null; note: string | null }[];
  materials: { materialCode: string | null; description: string; quantity: number; totalCost: number; mechanicReg: string | null }[];
}

let n = 0;
function rec(over: Partial<Rec> & { vehicleId: string; openedAt: Date; kind: string }): Rec {
  n += 1;
  return {
    id: `r${n}`,
    externalOs: String(500000 + n),
    ficha: String(9000 + n),
    kindLabel: ({ G: 'Garagem', S: 'Socorro', A: 'Recolhida anormal', T: 'Troca', V: 'Valetamento', R: 'Recolhida normal' } as Record<string, string>)[over.kind] ?? null,
    isPreventive: false,
    allegedText: null,
    allegedDetail: null,
    foundText: null,
    actions: null,
    fieldActions: null,
    driverName: null,
    line: null,
    mechanicReg: null,
    items: [],
    materials: [],
    ...over,
  };
}

/** Avaliador mínimo do filtro do Prisma: só o que recordWhere e o serviço da tela usam. */
function matches(r: Rec, w: any): boolean {
  if (!w) return true;
  const str = (value: string | null, cond: any): boolean => {
    if (cond === null || typeof cond === 'string') return value === cond;
    if ('in' in cond) return value !== null && cond.in.includes(value);
    const v = (value ?? '').toLowerCase();
    if ('contains' in cond) return value !== null && v.includes(String(cond.contains).toLowerCase());
    if ('equals' in cond) return value !== null && v === String(cond.equals).toLowerCase();
    throw new Error(`condição não suportada: ${JSON.stringify(cond)}`);
  };
  for (const [k, cond] of Object.entries<any>(w)) {
    if (k === 'AND') {
      if (!(cond as any[]).every((c) => matches(r, c))) return false;
    } else if (k === 'OR') {
      if (!(cond as any[]).some((c) => matches(r, c))) return false;
    } else if (k === 'openedAt') {
      if (cond.gte && r.openedAt < cond.gte) return false;
      if (cond.lte && r.openedAt > cond.lte) return false;
    } else if (k === 'isPreventive') {
      if (r.isPreventive !== cond) return false;
    } else if (k === 'items' || k === 'materials') {
      const list = r[k] as any[];
      const sub = (row: any, c: any): boolean => Object.entries<any>(c).every(([f, x]) => (f === 'OR' ? (x as any[]).some((y) => sub(row, y)) : str(row[f], x)));
      if (!list.some((row) => sub(row, cond.some))) return false;
    } else if (!str((r as any)[k], cond)) return false;
  }
  return true;
}

function fakePrisma(records: Rec[], segments: any[] = []) {
  const vehicleFind = jest.fn(async (args: any) => FLEET.filter((v) => !args?.where?.id?.in || args.where.id.in.includes(v.id)));
  const range = (list: Rec[]) => {
    const t = list.map((r) => r.openedAt.getTime());
    return { _min: { openedAt: t.length ? new Date(Math.min(...t)) : null }, _max: { openedAt: t.length ? new Date(Math.max(...t)) : null } };
  };
  const withCar = (r: Rec) => ({ ...r, vehicle: FLEET.find((v) => v.id === r.vehicleId)! });
  const maintenanceRecord = {
    count: jest.fn(async (a: any) => records.filter((r) => matches(r, a?.where)).length),
    aggregate: jest.fn(async (a: any) => range(records.filter((r) => matches(r, a?.where)))),
    groupBy: jest.fn(async (a: any) => {
      const groups = new Map<string, any>();
      for (const r of records.filter((x) => matches(x, a.where))) {
        const key = a.by.map((f: string) => (r as any)[f]).join('|');
        const g = groups.get(key) ?? { ...Object.fromEntries(a.by.map((f: string) => [f, (r as any)[f]])), _count: { _all: 0 } };
        g._count._all += 1;
        groups.set(key, g);
      }
      return [...groups.values()];
    }),
    findMany: jest.fn(async (a: any) => {
      const dir = a.orderBy?.[0]?.openedAt === 'asc' ? 1 : -1;
      const list = records.filter((r) => matches(r, a.where)).sort((x, y) => dir * (x.openedAt.getTime() - y.openedAt.getTime()) || dir * x.externalOs.localeCompare(y.externalOs));
      return list.slice(a.skip ?? 0, (a.skip ?? 0) + (a.take ?? list.length)).map(withCar);
    }),
  };
  const maintenanceRecordMaterial = {
    aggregate: jest.fn(async (a: any) => ({
      _sum: { totalCost: records.filter((r) => matches(r, a.where.record)).reduce((s, r) => s + r.materials.reduce((x, m) => x + m.totalCost, 0), 0) },
    })),
  };
  const downtimeSegment = {
    findMany: jest.fn(async () => segments),
    findFirst: jest.fn(async () => (segments.length ? { startedAt: [...segments].sort((a, b) => a.startedAt - b.startedAt)[0].startedAt } : null)),
    count: jest.fn(async () => segments.filter((s) => s.endedAt === null).length),
  };
  return { vehicle: { findMany: vehicleFind, count: jest.fn(async () => FLEET.length) }, maintenanceRecord, maintenanceRecordMaterial, downtimeSegment } as any;
}

const widget = (over: Partial<DashboardWidget> = {}): DashboardWidget => ({
  kind: 'downtime',
  from: '2026-12-01',
  to: '2026-12-22',
  value: null,
  previous: null,
  unit: 'minutes',
  detail: null,
  higherIsBetter: false,
  vehicleCode: null,
  used: { from: '2026-12-01', to: '2026-12-22' },
  fellBack: false,
  series: null,
  ...over,
});

function makeDeps(over: Partial<WorkshopInsightDeps> & { records?: Rec[]; segments?: any[] } = {}): WorkshopInsightDeps {
  const prisma = over.prisma ?? fakePrisma(over.records ?? [], over.segments ?? []);
  const no = () => Promise.reject(new Error('não deveria ser chamado'));
  return {
    prisma,
    advice: over.advice ?? { plan: no, repeats: no, vehicleRepeats: no, risk: no },
    // O cartão "Tempo parado por causa" de verdade: a conta é a do DashboardService, sobre o Prisma de mentira.
    dashboard: over.dashboard ?? new DashboardService(prisma, null as any, null as any, null as any, null as any),
    widgets: over.widgets ?? { build: jest.fn(async (q: any) => widget({ from: q.from, to: q.to, used: { from: q.from, to: q.to } })) },
    resolveVehicle,
    now: () => NOW,
  };
}

// =============================================================================================

describe('definição das ferramentas', () => {
  const tools = buildWorkshopInsightTools(makeDeps());

  it('declara as cinco, com nome, descrição em português e schema de entrada', () => {
    expect(tools.map((t) => t.name)).toEqual([PLAN_TOOL_NAME, REPEATS_TOOL_NAME, RISK_TOOL_NAME, RECORDS_TOOL_NAME, DOWNTIME_TOOL_NAME]);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(200);
      expect((t.inputSchema as any).type).toBe('object');
      expect((t.inputSchema as any).additionalProperties).toBe(false);
      expect(typeof t.label({})).toBe('string');
    }
  });

  it('usa os nomes de hoje e não cita o que a tela não cita', () => {
    const text = JSON.stringify(tools.map((t) => [t.description, t.inputSchema]));
    expect(text).not.toMatch(/estourad|fora da rua|on-condition|\bERP\b|\bJB\b/i);
    expect(text).toContain('Falhas reincidentes');
    expect(text).toContain('Carros em risco');
    expect(text).toContain('Plano de hoje');
  });

  it('todo campo de carro aceita o prefixo do CCO', () => {
    for (const t of tools.filter((x) => x.name !== PLAN_TOOL_NAME)) {
      expect((t.inputSchema as any).properties.carro.description).toMatch(/prefixo do CCO.*81759.*759.*placa/);
      expect(t.schema.safeParse({ carro: '81759' }).success).toBe(true);
    }
  });

  it('recusa período invertido e dia que não existe', () => {
    expect(recordsSchema.safeParse({ de: '2026-12-10', ate: '2026-12-01' }).success).toBe(false);
    expect(recordsSchema.safeParse({ de: '2026-02-30' }).success).toBe(false);
    expect(recordsSchema.safeParse({ de: '2026-11-01', ate: '2026-11-30', soQuebras: true }).success).toBe(true);
  });
});

// =============================================================================================

describe('fichas_manutencao', () => {
  const records = () => {
    n = 0;
    return [
      rec({
        vehicleId: 'v759',
        openedAt: at('2026-11-03'),
        kind: 'S',
        allegedText: 'EMBREAGEM',
        allegedDetail: 'PATINANDO',
        foundText: 'EMBREAGEM: DISCO GASTO',
        actions: 'SUBSTITUIDO DISCO E PLATO',
        line: '8050',
        driverName: 'FULANO',
        mechanicReg: '1234',
        items: [{ componentCode: '0410', componentLabel: 'EMBREAGEM DISCO', kmAtService: 412000, kmLimit: null, mechanicReg: '1234', note: null }],
        materials: [
          { materialCode: 'M10', description: 'DISCO EMBREAGEM O500', quantity: 1, totalCost: 1500.5, mechanicReg: '1234' },
          { materialCode: 'M11', description: 'PLATO EMBREAGEM', quantity: 1, totalCost: 2000, mechanicReg: '1234' },
        ],
      }),
      rec({ vehicleId: 'v759', openedAt: at('2026-11-10'), kind: 'G', foundText: 'FREIO: LONA GASTA', actions: 'TROCA DE LONAS', mechanicReg: '5678', items: [{ componentCode: '0500', componentLabel: 'LONA DE FREIO DIANT', kmAtService: 413000, kmLimit: 40000, mechanicReg: '5678', note: null }], isPreventive: true }),
      rec({ vehicleId: 'v015', openedAt: at('2026-11-12'), kind: 'A', foundText: 'FREIO: VALVULA', actions: 'TROCADA VALVULA', line: '8050', mechanicReg: '5678' }),
      rec({ vehicleId: 'v015', openedAt: at('2026-11-30', 23, 30), kind: 'G', foundText: 'PORTAS', mechanicReg: '9999', materials: [{ materialCode: 'M20', description: 'VALVULA PORTA', quantity: 2, totalCost: 300, mechanicReg: '1234' }] }),
      rec({ vehicleId: 'v412', openedAt: at('2026-12-01', 0, 10), kind: 'T', foundText: 'MOTOR' }),
      rec({ vehicleId: 'v412', openedAt: at('2026-12-17'), kind: 'V' }),
      ...Array.from({ length: 30 }, (_, k) => rec({ vehicleId: 'v412', openedAt: at(`2026-10-${String(k + 1).padStart(2, '0')}`), kind: 'G', actions: 'LUBRIFICACAO GERAL' })),
    ];
  };

  it('o filtro é o MESMO da tela Histórico de fichas (MaintenanceHistoryService)', async () => {
    const combos = [
      { from: '2026-11-01', to: '2026-11-30' },
      { from: '2026-11-01' },
      { to: '2026-11-30', kind: 's' },
      { from: '2026-11-01', to: '2026-11-30', onlyBreakdowns: true },
      { from: '2026-11-01', to: '2026-11-30', kind: 'G', onlyBreakdowns: true },
      { from: '2026-11-01', to: '2026-11-30', kind: 'A', onlyBreakdowns: true, onlyPreventive: true },
      { onlyPreventive: true, vehicleId: '11111111-1111-4111-8111-111111111111' },
      {},
    ];
    for (const f of combos) {
      const prisma = fakePrisma([]);
      await new MaintenanceHistoryService(prisma).summary({ page: 1, perPage: 20, sort: 'openedAt', dir: 'desc', onlyBreakdowns: false, onlyPreventive: false, ...f } as any);
      // 1ª contagem = o total da tela; o groupBy = a contagem por tipo (sem o filtro de tipo).
      expect(recordWhere(f)).toEqual(prisma.maintenanceRecord.count.mock.calls[0][0].where);
      expect(recordWhere(f, { ignoreKind: true })).toEqual(prisma.maintenanceRecord.groupBy.mock.calls[0][0].where);
    }
  });

  it('os totais batem com o resumo da tela para o mesmo período', async () => {
    const data = records();
    const prisma = fakePrisma(data);
    const q = { from: '2026-11-01', to: '2026-11-30' };
    const screen = await new MaintenanceHistoryService(prisma).summary({ page: 1, perPage: 20, sort: 'openedAt', dir: 'desc', onlyBreakdowns: false, onlyPreventive: false, ...q } as any);
    const out: any = await recordsOut(makeDeps({ prisma }), { de: q.from, ate: q.to });
    expect(out.total).toBe(screen.total);
    expect(out.total).toBe(4); // a ficha de 30/11 às 23h30 entra; a de 01/12 à 0h10 não
    expect(out.quebras).toBe(screen.breakdowns);
    expect(out.comItemPreventivo).toBe(screen.preventive);
    // O valor é o das fichas do recorte, escrito em reais e rotulado: não é o total do cartão (custo_pecas).
    expect(out.custoDasPecasDestasFichas.valor).toBe(`R$ ${screen.partsCost.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
    expect(out.custoDasPecasDestasFichas.nota).toMatch(/custo_pecas/);
    expect(out.quebrasNota).toMatch(/mkbf_cartao/);
    expect(out.porTipo.tipos.map((k: any) => k.fichas)).toEqual(screen.kinds.map((k) => k.count));
    expect(out.periodo).toBe('01/11/2026 a 30/11/2026');
  });

  it('diz a cobertura, o recorte e cita o carro pelo prefixo do CCO', async () => {
    const out: any = await recordsOut(makeDeps({ records: records() }), { de: '2026-11-01', ate: '2026-11-30' });
    expect(out.cobertura.primeiraFicha).toBe('01/10/2026');
    expect(out.cobertura.ultimaFichaCarregada).toBe('17/12/2026');
    expect(out.recorte[0]).toMatch(/frota inteira/);
    expect(out.lista.fichas.map((f: any) => f.carro)).toEqual(['80015', '80015', '81759', '81759']);
    expect(out.carrosComFicha).toBe(2);
    expect(out.carrosComMaisFichas.carros).toEqual([
      { carro: '81759', fichas: 2 },
      { carro: '80015', fichas: 2 },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/"carro":"(759|015)"/);
  });

  it('aceita o carro pelo prefixo, pelo número e pela placa, com o mesmo resultado', async () => {
    const deps = makeDeps({ records: records() });
    const a: any = await recordsOut(deps, { carro: '81759' });
    const b: any = await recordsOut(deps, { carro: '759' });
    const c: any = await recordsOut(deps, { carro: 'FLP-7356' });
    expect(a.total).toBe(2);
    expect(b.total).toBe(2);
    expect(c.total).toBe(2);
    expect(a.periodo).toMatch(/histórico inteiro do carro/);
    expect(a.recorte[0]).toBe('carro 81759');
    expect(a.carrosComMaisFichas).toBeUndefined();
  });

  it('carro que não existe é "não encontrado", nunca zero fichas', async () => {
    const out: any = await recordsOut(makeDeps({ records: records() }), { carro: '99999' });
    expect(out.encontrado).toBe(false);
    expect(out.erro).toMatch(/não encontrado/);
    expect(out.total).toBeUndefined();
  });

  it('lista cortada traz o total, "mostrando N de M" e a próxima página', async () => {
    const deps = makeDeps({ records: records() });
    const out: any = await recordsOut(deps, { de: '2026-10-01', ate: '2026-12-31' });
    expect(out.total).toBe(36);
    expect(out.lista.fichas).toHaveLength(RECORDS_DEFAULT);
    expect(out.lista.mostrando).toBe(`mostrando ${RECORDS_DEFAULT} de 36 (página 1 de 4, ${RECORDS_DEFAULT} por página)`);
    expect(out.proximaPagina).toMatch(/"pagina": 2/);
    expect(out.lista.fichas[0].data).toBe('17/12/2026'); // mais recentes primeiro
    const last: any = await recordsOut(deps, { de: '2026-10-01', ate: '2026-12-31', pagina: 4 });
    expect(last.lista.fichas).toHaveLength(6);
    expect(last.lista.mostrando).toMatch(/mostrando 6 de 36 \(página 4 de 4/);
    expect(last.proximaPagina).toBeUndefined();
    const old: any = await recordsOut(deps, { de: '2026-10-01', ate: '2026-12-31', ordem: 'antigas', limite: 3 });
    expect(old.lista.fichas.map((f: any) => f.data)).toEqual(['01/10/2026', '02/10/2026', '03/10/2026']);
  });

  it('período que passa do último dia carregado avisa a cobertura', async () => {
    const out: any = await recordsOut(makeDeps({ records: records() }), { de: '2026-12-01', ate: '2026-12-31' });
    expect(out.total).toBe(2);
    expect(out.dadosAte).toBe('17/12/2026');
    expect(out.fraseParaOUsuario).toBe('Fichas de manutenção atualizadas até 17/12.');
    expect(out.avisoDeCobertura).toMatch(/^Nota interna \(não repita ao usuário\)/);
  });

  it('período sem carga diz "Sem dados para este período" e até onde há dado; período com carga e sem ficha diz nenhuma', async () => {
    const deps = makeDeps({ records: records() });
    const future: any = await recordsOut(deps, { de: '2027-01-01', ate: '2027-01-31' });
    expect(future.total).toBeNull();
    expect(future.resultado).toContain(NO_DATA);
    expect(future.resultado).toMatch(/01\/10\/2026 a 17\/12\/2026/);
    const past: any = await recordsOut(deps, { de: '2025-01-01', ate: '2025-01-31' });
    expect(past.total).toBeNull();
    expect(past.resultado).toContain(NO_DATA);
    const none: any = await recordsOut(deps, { de: '2026-11-01', ate: '2026-11-30', peca: 'turbina' });
    expect(none.total).toBe(0);
    expect(none.resultado).toMatch(/Nenhuma ficha com este recorte/);
    const empty: any = await recordsOut(makeDeps({ records: [] }), {});
    expect(empty.total).toBeNull();
    expect(empty.resultado).toContain(NO_DATA);
  });

  it('sem período e sem carro usa os 30 dias até a última ficha e diz isso', async () => {
    const out: any = await recordsOut(makeDeps({ records: records() }), {});
    expect(out.periodo).toMatch(/^18\/11\/2026 a 17\/12\/2026 \(sem período pedido: os 30 dias até a última ficha\)/);
    expect(out.total).toBe(3);
  });

  it('filtra por texto do que foi feito, serviço, peça, mecânico e linha', async () => {
    const deps = makeDeps({ records: records() });
    const all = { de: '2026-10-01', ate: '2026-12-31' };
    const texto: any = await recordsOut(deps, { ...all, texto: 'plato' });
    expect(texto.total).toBe(1);
    expect(texto.lista.fichas[0].feito).toMatch(/PLATO/);
    const servico: any = await recordsOut(deps, { ...all, servico: 'lona de freio' });
    expect(servico.total).toBe(1);
    expect(servico.lista.fichas[0].listaDeServicos[0]).toMatchObject({ servico: 'LONA DE FREIO DIANT', kmDoServico: 413000, kmLimite: 40000 });
    const peca: any = await recordsOut(deps, { ...all, peca: 'embreagem' });
    expect(peca.total).toBe(1);
    expect(peca.lista.fichas[0].custoDasPecas).toBe(3500.5);
    expect(peca.lista.fichas[0].listaDePecas).toHaveLength(2);
    // 1234 assina uma ficha e aplicou peça em outra: as duas contam.
    const mecanico: any = await recordsOut(deps, { ...all, mecanico: '1234' });
    expect(mecanico.total).toBe(2);
    expect(mecanico.recorte.join(' ')).toMatch(/matrícula 1234/);
    const linha: any = await recordsOut(deps, { ...all, linha: '8050', soQuebras: true });
    expect(linha.total).toBe(2);
    expect(linha.lista.fichas.every((f: any) => f.quebra)).toBe(true);
  });

  it('"resumido" tira serviços e peças; a ficha continua dizendo quantos tem', async () => {
    const out: any = await recordsOut(makeDeps({ records: records() }), { carro: '81759', resumido: true });
    const f = out.lista.fichas.find((x: any) => x.tipo.startsWith('S'));
    expect(f.listaDePecas).toBeUndefined();
    expect(f.pecas).toBe(2);
    expect(f.servicos).toBe(1);
  });

  it('a saída cabe no teto e, se encurtar, diz quanto ficou', async () => {
    n = 0;
    const big = Array.from({ length: 60 }, (_, k) =>
      rec({
        vehicleId: 'v759',
        openedAt: at('2026-11-01', 1, k),
        kind: 'G',
        allegedText: 'X'.repeat(80),
        foundText: 'Y'.repeat(80),
        actions: 'Z'.repeat(250),
        items: Array.from({ length: 12 }, () => ({ componentCode: '0001', componentLabel: 'S'.repeat(70), kmAtService: 1, kmLimit: 2, mechanicReg: '1', note: 'N'.repeat(80) })),
        materials: Array.from({ length: 12 }, () => ({ materialCode: 'M1', description: 'P'.repeat(100), quantity: 1, totalCost: 10, mechanicReg: '1' })),
      }),
    );
    const out: any = await recordsOut(makeDeps({ records: big }), { carro: '81759', limite: 30 });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_OUT_CHARS);
    expect(out.total).toBe(60);
    expect(out.lista.fichas.length).toBeLessThan(30);
    expect(out.lista.mostrando).toContain(`mostrando ${out.lista.fichas.length} de 60`);
    expect(out.avisoDeTamanho).toMatch(/encurtada/);
    expect(out.lista.fichas[0].servicosMostrando).toBe('mostrando 8 de 12');
    expect(out.lista.fichas[0].pecasMostrando).toBe('mostrando 8 de 12');
  });

  it('fitList não mexe no que já cabe', () => {
    const holder = { itens: [1, 2, 3] } as Record<string, unknown>;
    const out = { holder };
    fitList(out, holder, 'itens', 3, (k) => `${k}`);
    expect(holder.itens).toEqual([1, 2, 3]);
    expect((out as any).avisoDeTamanho).toBeUndefined();
  });
});

// =============================================================================================

describe('plano_de_hoje', () => {
  const plan: DayPlan = {
    day: '2026-12-22',
    builtAt: at('2026-12-22', 6, 5).toISOString(),
    generatedAt: NOW.toISOString(),
    headline: 'Hoje dá para devolver 2 carros e 21,5 h de operação.',
    subline: 'São 11 carros parados na oficina agora; 3 em Bacalhau.',
    written: false,
    items: [
      { workOrderId: 'w1', workOrderCode: 'OS-0101', vehicleId: 'v759', vehicleCode: '759', failure: 'Motor', next: 'Falta a inspeção', partNote: 'Sem peça pendente', slot: 'MORNING', status: 'ENCERRADA', stageKey: 'RELEASED', releasedAt: at('2026-12-22', 9, 40).toISOString(), atRisk: true, hoursBack: 12.5 },
      { workOrderId: 'w2', workOrderCode: 'OS-0102', vehicleId: 'v015', vehicleCode: '015', failure: 'Freio', next: 'Faltam 2 de 3 tarefas', partNote: 'Peça a retirar no Almoxarifado', slot: 'AFTERNOON', status: 'SERVICO', stageKey: 'IN_PROGRESS', releasedAt: null, atRisk: false, hoursBack: 9 },
    ] as DayPlan['items'],
    released: 1,
    total: 2,
    hoursBack: 21.5,
    pointsBack: 0.4,
    parked: 11,
    bacalhau: 3,
    riskCars: [{ vehicleId: 'v412', vehicleCode: '412', workOrderId: 'w9', reason: '4 quebras em 30 dias, 9 em 90', level: 1, where: 'Em Bacalhau' }],
    riskHitPer20: 14.2,
  };
  // O plano de hoje já foi montado pela tela da Garagem (está guardado): o chat só lê.
  const stored = () => {
    const prisma: any = fakePrisma([]);
    prisma.aiReading = { findUnique: jest.fn(async () => ({ kind: 'garage-plan' })) };
    return prisma;
  };
  const deps = () => makeDeps({ prisma: stored(), advice: { plan: jest.fn(async () => plan), repeats: jest.fn(), vehicleRepeats: jest.fn(), risk: jest.fn() } as any });

  it('sem plano guardado no dia, diz que ainda não foi montado e NÃO monta (montar grava e chama o provedor)', async () => {
    const planFn = jest.fn(async () => plan);
    const prisma: any = fakePrisma([]);
    prisma.aiReading = { findUnique: jest.fn(async () => null) };
    const out: any = await planOut(makeDeps({ prisma, advice: { plan: planFn } as any }));
    expect(planFn).not.toHaveBeenCalled();
    expect(out.aindaNaoMontado).toMatch(/ainda não foi montado/);
    expect(out.enquantoIsso).toMatch(/frota_agora/);
    expect(prisma.aiReading.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { kind_key: { kind: 'garage-plan', key: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) } } }));
  });

  it('entrega os números do serviço da Garagem, sem recalcular', async () => {
    const out: any = await planOut(deps());
    expect(out.frase).toBe(plan.headline);
    expect(out.complemento).toBe(plan.subline);
    expect(out.carrosNoPlano).toBe(2);
    expect(out.liberadosHoje).toBe(1);
    expect(out.faltamLiberar).toBe(1);
    expect(out.horasQueVoltamComOPlanoCumprido).toBe(21.5);
    expect(out.pontosNaDisponibilidadeDoDia).toBe(0.4);
    expect(out.paradosNaOficinaAgora).toBe(11);
    expect(out.emBacalhauForaDoPlano).toBe(3);
    expect(out.dia).toBe('22/12/2026');
    expect(out.montadoEm).toBe('22/12/2026 06:05');
    expect(out.fraseRedigidaPor).toBe('sistema');
  });

  it('cita o carro pelo prefixo do CCO e os nomes da Garagem', async () => {
    const out: any = await planOut(deps());
    expect(out.carros[0]).toMatchObject({ ordem: 1, carro: '81759', os: 'OS-0101', meta: 'Até as 10h', statusNaGaragem: 'Encerrada', liberadoAs: '09:40', horasQueVoltam: 12.5 });
    expect(out.carros[0].carroEmRisco).toMatch(/inspecionar antes de soltar/);
    expect(out.carros[1]).toMatchObject({ carro: '80015', meta: 'Até as 15h', statusNaGaragem: 'Serviço', liberadoAs: null, oQueFalta: 'Faltam 2 de 3 tarefas' });
    expect(out.inspecionarAntesDeSoltar).toMatchObject({ total: 1, carros: [{ carro: '80412', motivo: '4 quebras em 30 dias, 9 em 90', onde: 'Em Bacalhau' }] });
    expect(out.acertoDoRisco).toMatch(/de cada 20 carros apontados em risco, 14,2 quebraram em até 14 dias/);
  });

  it('plano vazio é dito como plano vazio', async () => {
    const empty = { ...plan, items: [], total: 0, released: 0, riskCars: [], riskHitPer20: null };
    const out: any = await planOut(makeDeps({ prisma: stored(), advice: { plan: async () => empty } as any }));
    expect(out.carrosNoPlano).toBe(0);
    expect(out.aviso).toMatch(/Nenhum carro entrou no plano de hoje/);
    expect(out.acertoDoRisco).toBeNull();
  });
});

// =============================================================================================

describe('falhas_reincidentes', () => {
  const chain = (k: number, over: Partial<RepeatChain> = {}): RepeatChain => ({
    vehicleId: ['v759', 'v015', 'v412'][k % 3]!,
    vehicleCode: ['759', '015', '412'][k % 3]!,
    model: 'O500 U',
    family: k % 2 ? 'Freio' : 'Motor',
    familyKey: k % 2 ? 'brake' : 'engine',
    times: 3,
    spanDays: 21,
    days: ['2026-11-20', '2026-12-01', '2026-12-11'],
    rescues: 1,
    openWorkOrder: k === 0 ? { id: 'w1', code: 'OS-0101' } : null,
    ...over,
  });
  const repeats = (count: number, through = '2026-12-21'): RepeatFailures => ({
    generatedAt: NOW.toISOString(),
    dataThrough: through,
    chains: Array.from({ length: count }, (_, k) => chain(k)),
    summary: { from: '2026-06-18', to: '2026-12-17', breakdowns: 900, returns: 120, rescueReturns: 31 },
  });
  const lastBreak = () => {
    n = 0;
    return [rec({ vehicleId: 'v759', openedAt: at('2026-12-21'), kind: 'S' }), rec({ vehicleId: 'v759', openedAt: at('2026-12-22'), kind: 'G' })];
  };

  it('lista da frota: total, prefixo do CCO, cobertura e a definição única', async () => {
    const out: any = await repeatsOut(makeDeps({ records: lastBreak(), advice: { repeats: async () => repeats(3) } as any }), {});
    expect(out.cadeiasAbertas).toBe(3);
    expect(out.carrosComFalhaReincidente).toBe(3);
    expect(out.comOSAbertaAgora).toBe(1);
    expect(out.lista.mostrando).toBe('3 de 3');
    expect(out.lista.cadeias[0]).toEqual({ carro: '81759', modelo: 'O500 U', falha: 'Motor', vezes: 3, emDias: 21, datas: ['20/11/2026', '01/12/2026', '11/12/2026'], socorrosNaRua: 1, osAbertaAgora: 'OS-0101' });
    expect(out.porFalha).toEqual([
      { falha: 'Motor', cadeias: 2 },
      { falha: 'Freio', cadeias: 1 },
    ]);
    expect(out.regra).toMatch(/mesma família de defeito constatado voltando no mesmo carro em até 30 dias/);
    // A última ficha de QUEBRA (a de garagem do dia 22 não conta).
    // A conta vale até o último dia completo com ficha de quebra (não é o último dia com km).
    expect(out.cobertura).toMatchObject({ ultimaFichaDeQuebraCarregada: '21/12/2026', contaValeAte: '21/12/2026' });
    expect(out.cobertura.kmCarregadoAte).toBeUndefined();
    expect(out.cobertura.aviso).toBeUndefined();
  });

  it('avisa quando as fichas de quebra param dias antes de hoje (janela sem ficha)', async () => {
    n = 0;
    const old = [rec({ vehicleId: 'v759', openedAt: at('2026-12-10'), kind: 'A' })];
    // Último dia com ficha em 10/12, pela metade: a conta vale até 09/12 (o último dia completo).
    const out: any = await repeatsOut(makeDeps({ records: old, advice: { repeats: async () => repeats(3, '2026-12-09') } as any }), {});
    expect(out.cobertura.ultimaFichaDeQuebraCarregada).toBe('10/12/2026');
    expect(out.cobertura).toMatchObject({ contaValeAte: '09/12/2026', fichasDeQuebraAte: '09/12/2026', fraseParaOUsuario: 'Fichas de quebra atualizadas até 09/12.' });
    expect(out.cobertura.aviso).toMatch(/^Nota interna \(não repita ao usuário\): a conta vale até 09\/12\/2026, o último dia completo com ficha de quebra, 13 dias antes de hoje/);
    expect(out.cobertura.aviso).not.toMatch(/diga isso ao responder/);
    expect(out.resumoDosUltimos6Meses).toMatchObject({ periodo: '18/06/2026 a 17/12/2026', quebrasComDefeitoConstatado: 900, voltas: 120, voltasQueForamSocorroNaRua: 31 });
  });

  it('lista longa: página, "mostrando N de M" e filtro por falha com o total do recorte', async () => {
    const deps = makeDeps({ records: lastBreak(), advice: { repeats: async () => repeats(37) } as any });
    const p1: any = await repeatsOut(deps, {});
    expect(p1.lista.cadeias).toHaveLength(CHAINS_DEFAULT);
    expect(p1.lista.mostrando).toBe(`mostrando ${CHAINS_DEFAULT} de 37 (página 1 de 3)`);
    const p3: any = await repeatsOut(deps, { pagina: 3 });
    expect(p3.lista.cadeias).toHaveLength(7);
    const freio: any = await repeatsOut(deps, { falha: 'FREIO', limite: 40 });
    expect(freio.cadeiasAbertas).toBe(37);
    expect(freio.cadeiasNoRecorte).toBe(18);
    expect(freio.lista.cadeias).toHaveLength(18);
    expect(freio.lista.cadeias.every((c: any) => c.falha === 'Freio')).toBe(true);
  });

  it('sem cadeia aberta diz isso por extenso', async () => {
    const out: any = await repeatsOut(makeDeps({ records: lastBreak(), advice: { repeats: async () => repeats(0) } as any }), {});
    expect(out.cadeiasAbertas).toBe(0);
    expect(out.resultado).toMatch(/Nenhuma falha reincidente aberta agora/);
  });

  it('um carro: o que já foi feito, taxa de volta, onde a causa costuma estar e a peça', async () => {
    const detail: VehicleRepeats = {
      vehicleId: 'v759',
      chains: [
        {
          ...chain(0),
          episodes: [
            { day: '2026-11-20', kind: 'Socorro', found: 'Motor: sensor de rotação', actions: 'TROCADO SENSOR', parts: ['SENSOR ROTACAO'], returnRate: { returned: 4, of: 9 } },
            { day: '2026-12-01', kind: 'Recolhida anormal', found: 'Motor: chicote', actions: null, parts: [], returnRate: null },
          ],
          causes: { scope: 'MODEL', scopeLabel: 'O500 U', confidence: 'FIRM', of: 12, items: [{ label: 'Motor: chicote', cases: 5 }] },
          fix: { part: 'CHICOTE MOTOR', cases: 4, of: 12 },
          fixAlreadyTried: false,
        },
      ],
    };
    const vehicleRepeats = jest.fn(async () => detail);
    const out: any = await repeatsOut(makeDeps({ records: lastBreak(), advice: { vehicleRepeats } as any }), { carro: '759' });
    expect(vehicleRepeats).toHaveBeenCalledWith('v759');
    expect(out.carro).toBe('81759');
    expect(out.total).toBe(1);
    const c = out.cadeias[0];
    expect(c.carro).toBe('81759');
    expect(c.oQueJaFoiFeito[0]).toMatchObject({ data: '20/11/2026', ficha: 'Socorro', constatado: 'Motor: sensor de rotação', feito: 'TROCADO SENSOR', pecas: ['SENSOR ROTACAO'] });
    expect(c.oQueJaFoiFeito[0].taxaDeVoltaDesseServico).toMatch(/4 de 9 vezes/);
    expect(c.oQueJaFoiFeito[1].taxaDeVoltaDesseServico).toMatch(/sem base/);
    expect(c.ondeACausaCostumaEstar).toMatchObject({ base: 'carros iguais (O500 U)', vezesQueAFalhaParouDeVoltarNaBase: 12, itens: [{ item: 'Motor: chicote', casos: 5 }] });
    expect(c.pecaDoConsertoQueEncerrou).toEqual({ peca: 'CHICOTE MOTOR', casos: '4 de 12 cadeias encerradas em carros iguais', jaAplicadaNesteCarro: false });
  });

  it('carro sem cadeia não vira "nunca quebrou"; carro inexistente é não encontrado', async () => {
    const deps = makeDeps({ records: lastBreak(), advice: { vehicleRepeats: async () => ({ vehicleId: 'v015', chains: [] }) } as any });
    const none: any = await repeatsOut(deps, { carro: '80015' });
    expect(none.total).toBe(0);
    expect(none.resultado).toMatch(/não tem falha reincidente aberta/);
    expect(none.resultado).toMatch(/não quer dizer que ele não quebrou/);
    const missing: any = await repeatsOut(deps, { carro: '12345' });
    expect(missing.encontrado).toBe(false);
  });
});

// =============================================================================================

describe('carros_em_risco', () => {
  const risk = (count = 3): BreakdownRisk => ({
    generatedAt: NOW.toISOString(),
    dataThrough: '2026-12-17',
    cars: [
      { vehicleId: 'v412', vehicleCode: '412', model: 'O500 U', level: 1, breakdowns30: 4, breakdowns90: 9, returns: 2, reason: '4 quebras em 30 dias, 9 em 90, 2 falhas voltando', inGarage: { workOrderId: 'w9', status: 'BACALHAU' } },
      { vehicleId: 'v759', vehicleCode: '759', model: 'O500 U', level: 0.62, breakdowns30: 3, breakdowns90: 5, returns: 0, reason: '3 quebras em 30 dias, 5 em 90', inGarage: null },
      { vehicleId: 'v015', vehicleCode: '015', model: 'D9W', level: 0.4, breakdowns30: 1, breakdowns90: 6, returns: 0, reason: '1 quebra em 30 dias, 6 em 90', inGarage: { workOrderId: 'w3', status: 'SERVICO' } },
    ].slice(0, count) as BreakdownRisk['cars'],
    byModel: [
      { model: 'O500 U', count: 2 },
      { model: 'D9W', count: 1 },
    ],
    backtest: { weeks: 26, hitPer20: 14.2, basePer20: 6.1, capturePct: 31.5, from: '2026-06-15', to: '2026-12-13' },
  });
  const deps = (r = risk()) => makeDeps({ advice: { risk: async () => r } as any });

  it('entrega a lista do cartão, pelo prefixo, com cobertura e acerto', async () => {
    const out: any = await riskOut(deps(), {});
    expect(out.total).toBe(3);
    expect(out.mostrando).toBe('3 de 3');
    expect(out.carros.map((c: any) => c.carro)).toEqual(['80412', '81759', '80015']);
    expect(out.carros[0]).toMatchObject({ posicao: 1, quebrasEm30Dias: 4, quebrasEm90Dias: 9, falhasVoltandoEm60Dias: 2, naOficinaAgora: 'Bacalhau', motivo: '4 quebras em 30 dias, 9 em 90, 2 falhas voltando' });
    expect(out.naOficinaAgora).toEqual({ total: 2, porStatus: [{ status: 'Bacalhau', carros: 1 }, { status: 'Serviço', carros: 1 }] });
    expect(out.rodando).toBe(1);
    expect(out.porModelo).toEqual([{ modelo: 'O500 U', carros: 2 }, { modelo: 'D9W', carros: 1 }]);
    // A lista é ancorada no último dia completo com ficha de quebra: o rótulo diz isso, não "km".
    expect(out.cobertura.contaValeAte).toBe('17/12/2026');
    expect(out.cobertura.kmCarregadoAte).toBeUndefined();
    expect(out.cobertura.ultimaFichaDeQuebraCarregada).toBeNull();
    expect(out.cobertura).toMatchObject({ fichasDeQuebraAte: '17/12/2026', fraseParaOUsuario: 'Fichas de quebra atualizadas até 17/12.' });
    expect(out.cobertura.aviso).toMatch(/^Nota interna \(não repita ao usuário\): a conta vale até 17\/12\/2026, o último dia completo com ficha de quebra, 5 dias antes de hoje/);
    const fresh: any = await riskOut(deps({ ...risk(), dataThrough: '2026-12-21' }), {});
    expect(fresh.cobertura.aviso).toBeUndefined();
    expect(out.cobertura.listaValePara).toMatch(/14 dias a partir de 18\/12\/2026 \(o dia seguinte ao último dia completo com ficha de quebra\)/);
    expect(out.acertoMedidoNoHistorico.acerto).toMatch(/de cada 20 carros apontados, 14,2 quebraram em até 14 dias/);
    expect(out.acertoMedidoNoHistorico.normalDaFrota).toMatch(/6,1/);
    expect(out.regra).toMatch(/3 × quebras nos últimos 30 dias/);
  });

  it('"soNaOficina" filtra e mantém o total da lista', async () => {
    const out: any = await riskOut(deps(), { soNaOficina: true });
    expect(out.total).toBe(3);
    expect(out.mostrando).toBe('mostrando 2 de 3');
    expect(out.carros.map((c: any) => c.posicao)).toEqual([1, 3]);
  });

  it('um carro: na lista com a posição; fora da lista não é "zero quebras"', async () => {
    const inList: any = await riskOut(deps(), { carro: 'FLP7356' });
    expect(inList).toMatchObject({ carro: '81759', naLista: true, situacao: { posicao: 2, quebrasEm30Dias: 3, naOficinaAgora: null } });
    const out: any = await riskOut(deps(risk(1)), { carro: '81759' });
    expect(out.naLista).toBe(false);
    expect(out.resultado).toMatch(/não está entre os 1 Carros em risco/);
    expect(out.resultado).toMatch(/não quer dizer zero quebras/);
    expect(((await riskOut(deps(), { carro: '00000' })) as any).encontrado).toBe(false);
  });

  it('sem lista diz "Sem dados para este período" e até onde há km', async () => {
    const out: any = await riskOut(deps({ ...risk(0), backtest: null }), {});
    expect(out.total).toBe(0);
    expect(out.resultado).toContain(NO_DATA);
    expect(out.resultado).toMatch(/17\/12\/2026/);
    expect(out.acertoMedidoNoHistorico).toMatch(/Sem histórico suficiente/);
  });
});

// =============================================================================================

describe('tempo_parado', () => {
  const seg = (vehicleId: string, code: string, workOrderId: string, cause: string, startedAt: Date, endedAt: Date | null) => ({
    cause,
    minutes: endedAt ? Math.round((endedAt.getTime() - startedAt.getTime()) / 60_000) : null,
    startedAt,
    endedAt,
    workOrderId,
    workOrder: { vehicleId, vehicle: { code, plate: 'X' } },
  });
  // Período 01/12 a 10/12. Um trecho de peça que começou em novembro e segue aberto: o cartão conta só a parte de dentro.
  const segments = () => [
    seg('v759', '759', 'w1', 'MATERIAL', at('2026-11-25'), null),
    seg('v015', '015', 'w2', 'QUEUE', at('2026-12-02', 8), at('2026-12-02', 14)),
    seg('v015', '015', 'w2', 'EXECUTION', at('2026-12-02', 14), at('2026-12-03', 2)),
    seg('v412', '412', 'w3', 'EXECUTION', at('2026-12-05', 10), at('2026-12-05', 13)),
    seg('v412', '412', 'w4', 'RELEASE_WAIT', at('2026-12-05', 13), at('2026-12-05', 14)),
  ];
  const input = { de: '2026-12-01', ate: '2026-12-10' };

  it('por causa: o MESMO número do cartão (DashboardService.downtime), em horas', async () => {
    const prisma = fakePrisma([], segments());
    const card = await new DashboardService(prisma, null as any, null as any, null as any, null as any).downtime({ from: input.de, to: input.ate });
    const out: any = await downtimeOut(makeDeps({ prisma }), input);
    const pc = out.porCausa;
    expect(pc.cartao).toBe('Tempo parado por causa');
    expect(pc.horasParadas).toBe(Math.round(card.totalDowntimeMinutes / 6) / 10);
    // O trecho de peça aberto desde 25/11 entra com os 10 dias de dentro do período (240 h), não some nem entra inteiro.
    expect(pc.causas[0]).toMatchObject({ causa: 'Material', horas: 240, carros: 1 });
    expect(pc.causas.map((c: any) => c.causa)).toEqual(card.downtimeByCause.map((c) => ({ MATERIAL: 'Material', EXECUTION: 'Execução', QUEUE: 'Fila', RELEASE_WAIT: 'Aguardando liberação' })[c.cause as string]));
    expect(pc.causas.find((c: any) => c.causa === 'Execução')).toMatchObject({ horas: 15, carros: 2, mediaPorCarroHoras: 7.5 });
    expect(pc.causas.find((c: any) => c.causa === 'Aguardando liberação').horas).toBe(1);
    expect(pc.carrosQuePararam).toBe(card.vehicleCount);
    expect(pc.mediaPorCarroHoras).toBe(Math.round((card.avgMinutesPerVehicle ?? 0) / 6) / 10);
    expect(pc.trechosAindaAbertos).toBe(1);
    expect(pc.metodo).toMatch(/MEDIDO/);
    expect(pc.periodo).toBe('01/12/2026 a 10/12/2026');
    expect(pc.medidoDesde).toBe('25/11/2026');
    expect(pc.unidade).toBe('horas');
  });

  it('carros com mais tempo parado: prefixo do CCO, total e limite à vista', async () => {
    const out: any = await downtimeOut(makeDeps({ segments: segments() }), { ...input, limite: 2 });
    const list = out.porCausa.carrosComMaisTempoParado;
    expect(list.mostrando).toBe('mostrando 2 de 3');
    expect(list.carros[0]).toEqual({ carro: '81759', horas: 240, os: 1, causas: [{ causa: 'Material', horas: 240 }] });
    expect(list.carros[1]).toMatchObject({ carro: '80015', horas: 18, os: 1 });
  });

  it('um carro: as horas dele por causa; carro sem parada medida não vira zero', async () => {
    const deps = makeDeps({ segments: segments() });
    const out: any = await downtimeOut(deps, { ...input, carro: '80412' });
    expect(out.porCausa).toMatchObject({ carro: '80412', horasParadas: 4, os: 2, causas: [{ causa: 'Execução', horas: 3 }, { causa: 'Aguardando liberação', horas: 1 }] });
    expect((deps.widgets.build as jest.Mock).mock.calls[0][0]).toMatchObject({ kind: 'downtime', from: '2026-12-01', to: '2026-12-10', vehicleId: 'v412' });
    const none: any = await downtimeOut(makeDeps({ segments: segments().slice(0, 3) }), { ...input, carro: '412' });
    expect(none.porCausa.horasParadas).toBeNull();
    expect(none.porCausa.resultado).toMatch(/não tem trecho de parada medido neste período/);
    expect(((await downtimeOut(deps, { ...input, carro: 'zzz' })) as any).encontrado).toBe(false);
  });

  it('período sem medição diz "Sem dados para este período" e desde quando mede', async () => {
    const prisma = fakePrisma([], []);
    prisma.downtimeSegment.findFirst = jest.fn(async () => ({ startedAt: at('2026-11-25') }));
    const out: any = await downtimeOut(makeDeps({ prisma }), { de: '2026-09-01', ate: '2026-09-30' });
    expect(out.porCausa.horasParadas).toBeNull();
    expect(out.porCausa.resultado).toContain(NO_DATA);
    expect(out.porCausa.resultado).toMatch(/desde 25\/11\/2026/);
    expect(out.porCausa.resultado).toMatch(/Nota interna \(não repita ao usuário\): [^.]*não trate como zero hora parada/);
    const never: any = await downtimeOut(makeDeps({ segments: [] }), { de: '2026-09-01', ate: '2026-09-30' });
    expect(never.porCausa.resultado).toMatch(/ainda não há OS com tempo parado medido/);
  });

  it('por OS: diz se é medido ou estimado, com a conta do cartão', async () => {
    const estimated = widget({ value: 395, detail: `${ESTIMATED_DOWNTIME} pela operação e pelas fichas: 4.120 h de parada ÷ 625 quebras`, from: '2026-09-01', to: '2026-09-30', used: { from: '2026-09-01', to: '2026-09-30' } });
    const a: any = await downtimeOut(makeDeps({ widgets: { build: async () => estimated } }), { de: '2026-09-01', ate: '2026-09-30' });
    expect(a.porOS.metodo).toMatch(/^ESTIMADO/);
    expect(a.porOS).toMatchObject({ cartao: 'Tempo parado por OS', minutos: 395, tempoMedio: '6h35', conta: estimated.detail, periodoUsado: '01/09/2026 a 30/09/2026' });
    expect(a.porOS.periodoAnterior.tempoMedio).toBeNull();

    const measured = widget({ value: 300, previous: 420, previousRange: { from: '2026-11-21', to: '2026-11-30' }, detail: 'medido em 12 OS liberadas com o carro parado', from: input.de, to: input.ate, used: { from: input.de, to: input.ate }, systemSince: '2026-11-26' });
    const b: any = await downtimeOut(makeDeps({ segments: segments(), widgets: { build: async () => measured } }), input);
    expect(b.porOS.metodo).toMatch(/^MEDIDO/);
    expect(b.porOS.periodoAnterior).toEqual({ periodo: '21/11/2026 a 30/11/2026', tempoMedio: '7h00', minutos: 420 });
    expect(b.porOS.medicaoPeloSistemaDesde).toBe('26/11/2026');
    expect(downtimeMethod(estimated)).toBe('estimado');
    expect(downtimeMethod(measured)).toBe('medido');
    expect(downtimeMethod(widget())).toBeNull();
  });

  it('por OS: mostra o período usado quando o cartão recua, e "sem dados" nunca vira zero', async () => {
    const back = widget({ value: 200, detail: 'medido em 6 OS liberadas com o carro parado', from: input.de, to: input.ate, used: { from: '2026-12-01', to: '2026-12-08' }, fellBack: true });
    const a: any = await downtimeOut(makeDeps({ widgets: { build: async () => back } }), input);
    expect(a.porOS.periodoUsado).toBe('01/12/2026 a 08/12/2026');
    expect(a.porOS.periodoPedido).toBe('01/12/2026 a 10/12/2026');
    expect(a.porOS).toMatchObject({ dadosAte: '08/12/2026', fraseParaOUsuario: 'Tempo parado atualizado até 08/12.' });
    expect(a.porOS.obs).toBeUndefined();
    const none: any = await downtimeOut(makeDeps({ widgets: { build: async () => widget({ neverHadData: true }) } }), input);
    expect(none.porOS.tempoMedio).toBeNull();
    expect(none.porOS.minutos).toBeUndefined();
    expect(none.porOS.resultado).toContain(NO_DATA);
  });

  it('sem período vale o mês corrente até hoje; "ate" sozinho vale o mês dele', async () => {
    const deps = makeDeps({ segments: [] });
    await downtimeOut(deps, {});
    expect((deps.widgets.build as jest.Mock).mock.calls[0][0]).toMatchObject({ from: '2026-12-01', to: '2026-12-22' });
    await downtimeOut(deps, { ate: '2026-11-20' });
    expect((deps.widgets.build as jest.Mock).mock.calls[1][0]).toMatchObject({ from: '2026-11-01', to: '2026-11-20' });
  });

  it('a saída explica as duas regras e cabe no teto', async () => {
    const out: any = await downtimeOut(makeDeps({ segments: segments() }), input);
    expect(out.regras.porCausa).toMatch(/começou antes do período/);
    expect(out.regras.porOS).toMatch(/MEDIDO.*ESTIMADO/);
    expect(JSON.stringify(out).length).toBeLessThan(MAX_OUT_CHARS);
    expect(JSON.stringify(out)).not.toMatch(/estourad/i);
  });
});

// =============================================================================================

describe('execução pelas definições', () => {
  it('cada ferramenta roda pela entrada validada e devolve JSON', async () => {
    const deps = makeDeps({
      records: [rec({ vehicleId: 'v759', openedAt: at('2026-12-10'), kind: 'S' })],
      advice: {
        plan: async () => ({ day: '2026-12-22', builtAt: NOW.toISOString(), generatedAt: NOW.toISOString(), headline: 'x', subline: 'y', written: true, items: [], released: 0, total: 0, hoursBack: 0, pointsBack: 0, parked: 0, bacalhau: 0, riskCars: [], riskHitPer20: null }),
        repeats: async () => ({ generatedAt: NOW.toISOString(), dataThrough: null, chains: [], summary: { from: '2026-06-18', to: '2026-12-17', breakdowns: 0, returns: 0, rescueReturns: 0 } }),
        vehicleRepeats: async (id: string) => ({ vehicleId: id, chains: [] }),
        risk: async () => ({ generatedAt: NOW.toISOString(), dataThrough: null, cars: [], byModel: [], backtest: null }),
      },
    });
    const tools = buildWorkshopInsightTools(deps);
    const inputs: Record<string, unknown> = {
      [PLAN_TOOL_NAME]: {},
      [REPEATS_TOOL_NAME]: { limite: 5 },
      [RISK_TOOL_NAME]: { soNaOficina: true },
      [RECORDS_TOOL_NAME]: { carro: '81759', soQuebras: true },
      [DOWNTIME_TOOL_NAME]: { de: '2026-12-01', ate: '2026-12-22' },
    };
    for (const t of tools) {
      const parsed = t.schema.safeParse(inputs[t.name]);
      expect(parsed.success).toBe(true);
      const out = await t.run(parsed.data as Record<string, unknown>);
      const text = JSON.stringify(out);
      expect(text.length).toBeGreaterThan(50);
      expect(text.length).toBeLessThanOrEqual(MAX_OUT_CHARS);
    }
    expect(tools.find((t) => t.name === RECORDS_TOOL_NAME)!.label({ carro: '81759', de: '2026-12-01', ate: '2026-12-22' })).toBe('Fichas de manutenção do carro 81759 de 01/12 a 22/12');
  });
});
