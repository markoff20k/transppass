import type { GarageSheetRow } from '@app/shared';
import { backtest, indexBreaks, rankAt, riskReason, scoreAt, type RiskBreak } from './breakdown-risk';
import { buildPlanItems, candidateOf, planHeadline, reachableSlot } from './day-plan';
import { bestFix, causeLadder, causesOf, closedChains, openChains, partBaseKey, repeatSummary, returnRates, serviceKey, type RepeatRecord } from './repeat-failures';

// Códigos de defeito constatado reais: 1633 motor, 2223 portas (sistema elétrico), 1400 freio.
let seq = 0;
const rec = (vehicleId: string, day: string, code: string, kind = 'A', extra: Partial<RepeatRecord> = {}): RepeatRecord => ({
  id: `r${++seq}`,
  vehicleId,
  openedAt: new Date(`${day}T12:00:00Z`),
  kind,
  kindLabel: kind === 'S' ? 'Socorro' : 'Recolhida Anormal',
  foundCode: code,
  foundText: null,
  actions: null,
  ...extra,
});

describe('Falha reincidente', () => {
  it('cadeia aberta: a mesma família volta em até 30 dias e a última vez é recente', () => {
    const records = [rec('a', '2026-11-03', '1633'), rec('a', '2026-11-14', '1633', 'S'), rec('a', '2026-11-26', '1633'), rec('a', '2026-11-20', '1400')];
    const chains = openChains(records, '2026-12-10');
    expect(chains).toHaveLength(1);
    expect(chains[0]!.episodes.map((e) => e.day)).toEqual(['2026-11-03', '2026-11-14', '2026-11-26']);
    expect(chains[0]!.episodes.filter((e) => e.rescue)).toHaveLength(1);
  });

  it('fichas a menos de 48 h são o mesmo episódio; intervalo acima de 30 dias quebra a cadeia', () => {
    const records = [rec('a', '2026-10-01', '1633'), rec('a', '2026-11-20', '1633', 'S'), rec('a', '2026-11-21', '1633')];
    expect(openChains(records, '2026-12-01')).toHaveLength(0);
    const summary = repeatSummary(records, '2026-10-01', '2026-11-30');
    expect(summary).toEqual({ breakdowns: 2, returns: 0, rescueReturns: 0 });
  });

  it('cadeia antiga (última vez há mais de 30 dias) não aparece', () => {
    const records = [rec('a', '2026-09-01', '1633'), rec('a', '2026-09-10', '1633')];
    expect(openChains(records, '2026-12-01')).toHaveLength(0);
  });

  it('a peça do conserto que encerrou: pelo nome-base, sem consumo; as variações da mesma peça contam juntas', () => {
    const parts = new Map<string, string[]>();
    const records: RepeatRecord[] = [];
    const names = ['ALTERNADOR 80A 1721/O500 REC', 'ALTERNADOR 80A 1721/O500 REC', 'ALTERNADOR 140A O500 NOVO'];
    ['b', 'c', 'd'].forEach((car, i) => {
      const first = rec(car, '2026-06-01', '1633');
      const last = rec(car, '2026-06-20', '1633');
      parts.set(first.id, ['OLEO MOTOR 15W40', 'ALTERNADOR 80A 1721/O500 REC']);
      parts.set(last.id, ['OLEO MOTOR 15W40', 'PARAF ALTER 1721/E5 10X150', names[i]!]);
      records.push(first, last);
    });
    const closed = closedChains(records, '2026-12-01');
    expect(closed).toHaveLength(3);
    // A peça também aparece nas tentativas que não resolveram: isso não a tira da resposta.
    expect(bestFix(closed, 'engine', parts)).toEqual({ part: 'ALTERNADOR 80A 1721/O500 REC', key: 'alternador', cases: 3, of: 3 });
    // Com só 2 cadeias encerradas não há caso suficiente.
    expect(bestFix(closed.slice(0, 2), 'engine', parts)).toBeNull();
    expect(partBaseKey('VALVULA APU ( SECADOR )  REC')).toBe('valvula apu');
    expect(partBaseKey('OLEO FREIO FRASCO 500ML-DOT4')).toBe('');
  });

  it('serviço da ficha em forma comparável; ficha sem serviço não conta', () => {
    expect(serviceKey('TR ALTERNADOR LD')).toBe('Troca: alternador');
    expect(serviceKey('Trocou o alternador')).toBe('Troca: alternador');
    expect(serviceKey('REGULOU PORTAS')).toBe('Regulagem: porta');
    expect(serviceKey('TR MANGUEIRA DO RADIADOR')).toBe('Troca: mangueira radiador');
    expect(serviceKey('EXAMINADO E NADA CONSTA')).toBeNull();
    expect(serviceKey(null)).toBeNull();
  });

  // Cadeias encerradas de Arrefecimento: 1631 mangueiras na primeira vez e o código dado na que encerrou.
  const closedCooling = (cars: string[], lastCode: string) => cars.flatMap((car) => [rec(car, '2026-06-01', '1631'), rec(car, '2026-06-20', lastCode)]);

  it('onde a causa costuma estar: o item constatado na ficha que encerrou, os mais frequentes primeiro', () => {
    const records = [...closedCooling(['b', 'c', 'd', 'e'], '1611'), ...closedCooling(['f', 'g', 'h'], '1634'), ...closedCooling(['i'], '1613')];
    const closed = closedChains(records, '2026-12-01');
    // Válvula termostática apareceu em 1 de 8: fica de fora (mínimo de 3 casos).
    expect(causesOf(closed, 'cooling')).toEqual({ of: 8, items: [{ label: 'Radiador', cases: 4 }, { label: "Bomba d'água", cases: 3 }] });
    expect(causesOf(closed, 'engine')).toBeNull();
    expect(causesOf(closed.slice(0, 2), 'cooling')).toBeNull();
    // Indício: 2 casos bastam.
    expect(causesOf(closed.slice(0, 2), 'cooling', 2)).toEqual({ of: 2, items: [{ label: 'Radiador', cases: 2 }] });
  });

  it('escada: o degrau mais parecido que tiver resposta firme; sem nenhum, o indício; sem base, nulo', () => {
    const model = closedChains(closedCooling(['b', 'c'], '1611'), '2026-12-01');
    const tech = closedChains([...closedCooling(['b', 'c'], '1611'), ...closedCooling(['f', 'g', 'h'], '1634')], '2026-12-01');
    const pools = [
      { scope: 'MODEL' as const, scopeLabel: 'O500 U-AC', closed: model },
      { scope: 'TECHNOLOGY' as const, scopeLabel: 'a diesel', closed: tech },
    ];
    // Carros iguais só têm 2 casos: a resposta firme vem da tecnologia.
    expect(causeLadder(pools, 'cooling')).toEqual({ scope: 'TECHNOLOGY', scopeLabel: 'a diesel', confidence: 'FIRM', of: 5, items: [{ label: "Bomba d'água", cases: 3 }] });
    // Sem resposta firme em degrau nenhum: o indício dos carros iguais.
    expect(causeLadder(pools.slice(0, 1), 'cooling')).toEqual({ scope: 'MODEL', scopeLabel: 'O500 U-AC', confidence: 'HINT', of: 2, items: [{ label: 'Radiador', cases: 2 }] });
    expect(causeLadder(pools, 'brakes')).toBeNull();
    expect(causeLadder([], 'cooling')).toBeNull();
  });

  it('taxa de volta por serviço: toda vez conta, e só com o prazo de volta já vencido', () => {
    const svc = (car: string, day: string, actions: string) => rec(car, day, '1611', 'A', { actions });
    const records = [
      svc('b', '2026-06-01', 'TR RADIADOR'),
      svc('b', '2026-06-20', 'LIMPOU RADIADOR'), // voltou depois da troca
      svc('c', '2026-07-01', 'TROCOU RADIADOR'), // não voltou
      svc('d', '2026-11-25', 'TR RADIADOR'), // ainda dentro dos 30 dias: fora da conta
    ];
    const rates = returnRates(records, 'cooling', new Date('2026-12-01T12:00:00Z').getTime());
    expect(rates.get('Troca: radiador')).toEqual({ returned: 1, of: 2 });
    expect(rates.get('Limpeza: radiador')).toEqual({ returned: 0, of: 1 });
  });
});

describe('Carros em risco', () => {
  const brk = (vehicleId: string, day: string, code = '1633'): RiskBreak => ({ vehicleId, day, foundCode: code, foundText: null });

  it('pontos = 3 × quebras em 30 dias + quebras em 90 + 2 × voltas, só com o passado', () => {
    const idx = indexBreaks([brk('a', '2026-11-01'), brk('a', '2026-11-20'), brk('a', '2026-09-20', '1400'), brk('a', '2026-12-05')]);
    const s = scoreAt(idx, 'a', '2026-12-01');
    // 01/11 está a exatamente 30 dias de 01/12: entra; 05/12 é futuro: não entra.
    expect(s).toMatchObject({ b30: 2, b90: 3, returns: 1 });
    expect(s.score).toBe(3 * 2 + 3 + 2 * 1);
    expect(riskReason(s)).toBe('2 quebras em 30 dias, 3 em 90, 1 falha voltando');
  });

  it('só entram carros rodando (500 km nos 14 dias antes)', () => {
    const km = new Map([['a', new Map([['2026-11-30', 600]])], ['b', new Map([['2026-11-30', 100]])]]);
    const idx = indexBreaks([brk('a', '2026-11-20'), brk('b', '2026-11-20')]);
    expect(rankAt(idx, km, ['a', 'b'], '2026-12-01').map((r) => r.vehicleId)).toEqual(['a']);
  });

  it('o teste no histórico confere quem da lista quebrou nos 14 dias seguintes', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `v${i}`);
    const km = new Map(ids.map((id) => [id, new Map(Array.from({ length: 120 }, (_, d) => [new Date(Date.UTC(2026, 8, 1 + d)).toISOString().slice(0, 10), 300]))]));
    // Os 20 primeiros quebram toda semana; os outros nunca.
    const breaks: RiskBreak[] = [];
    for (const id of ids.slice(0, 20)) for (let d = 1; d <= 110; d += 7) breaks.push(brk(id, new Date(Date.UTC(2026, 8, d)).toISOString().slice(0, 10)));
    const t = backtest(indexBreaks(breaks), km, ids, '2026-10-05', '2026-12-15');
    expect(t).not.toBeNull();
    expect(t!.hitPer20).toBe(20);
    expect(t!.basePer20).toBe(10);
    expect(t!.capturePct).toBe(100);
  });
});

describe('Plano do dia', () => {
  const row = (o: Partial<GarageSheetRow> & { vehicleId: string }): GarageSheetRow =>
    ({
      workOrderId: `wo-${o.vehicleId}`,
      workOrderCode: `OS-${o.vehicleId}`,
      workOrderStatus: 'IN_PROGRESS',
      vehicleCode: o.vehicleId,
      typeLetter: 'C',
      failure: { title: 'Motor', detail: null },
      isSafety: false,
      enteredAt: '2026-12-20T08:00:00Z',
      openedAt: '2026-12-20T08:00:00Z',
      startedAt: null,
      eta: null,
      lateMinutes: null,
      mechanics: [],
      status: 'SERVICO',
      stage: null,
      stageKey: 'IN_PROGRESS',
      boxes: { O: { checked: false, enabled: true }, A: { checked: false, enabled: true }, B: { checked: false, enabled: true }, L: { checked: false, enabled: true } },
      nextStep: null,
      releasedAt: null,
      tasks: [],
      openPartRequests: 0,
      toWithdraw: 0,
      suggestedTechnician: null,
      ...o,
    }) as GarageSheetRow;
  const task = (status: string) => ({ id: status + Math.random(), code: 'T', description: 'x', status, isRework: false, technicianId: null, technicianName: null, subsystemCode: null, approvedBy: null }) as GarageSheetRow['tasks'][number];

  it('meta pela etapa e pelas tarefas abertas; Bacalhau, peça sem saldo e na rua ficam fora', () => {
    expect(candidateOf(row({ vehicleId: 'a', stageKey: 'AWAITING_INSPECTION', tasks: [task('DONE')] }))?.slot).toBe('MORNING');
    expect(candidateOf(row({ vehicleId: 'b', tasks: [task('IN_PROGRESS'), task('APPROVED')] }))?.slot).toBe('AFTERNOON');
    expect(candidateOf(row({ vehicleId: 'c', tasks: [task('IN_PROGRESS'), task('PENDING'), task('PENDING'), task('PENDING')] }))?.slot).toBe('EVENING');
    expect(candidateOf(row({ vehicleId: 'd', status: 'PENDENTE', stageKey: 'TO_START', tasks: [task('PENDING')] }))?.next).toBe('Iniciar o serviço (1 tarefa)');
    expect(candidateOf(row({ vehicleId: 'e', status: 'BACALHAU', stageKey: 'BACALHAU' }))).toBeNull();
    expect(candidateOf(row({ vehicleId: 'f', status: 'AGUARDANDO', openPartRequests: 1, toWithdraw: 0, tasks: [task('IN_PROGRESS')] }))).toBeNull();
    expect(candidateOf(row({ vehicleId: 'g', status: 'OPERACAO', stageKey: 'AWAITING_ENTRY' }))).toBeNull();
    expect(candidateOf(row({ vehicleId: 'h', status: 'AGUARDANDO', openPartRequests: 1, toWithdraw: 1, tasks: [task('IN_PROGRESS')] }))?.partNote).toBe('1 peça a retirar no Almoxarifado');
  });

  it('meta que já passou vai para a próxima', () => {
    expect(reachableSlot('MORNING', 7)).toBe('MORNING');
    expect(reachableSlot('MORNING', 9.5)).toBe('AFTERNOON');
    expect(reachableSlot('AFTERNOON', 20)).toBe('EVENING');
  });

  it('carro com duas fichas paradas entra pela que mais segura, e só se as duas couberem', () => {
    const items = buildPlanItems({
      rows: [
        row({ vehicleId: 'a', workOrderId: 'a1', stageKey: 'READY_TO_RELEASE' }),
        row({ vehicleId: 'a', workOrderId: 'a2', tasks: [task('IN_PROGRESS')] }),
        row({ vehicleId: 'b', workOrderId: 'b1', stageKey: 'READY_TO_RELEASE' }),
        row({ vehicleId: 'b', workOrderId: 'b2', status: 'BACALHAU', stageKey: 'BACALHAU' }),
      ],
      now: new Date('2026-12-20T10:00:00Z'), // 7h em São Paulo
      baseMinutesOf: () => 1380,
      risky: new Set(['a']),
    });
    expect(items.map((i) => i.workOrderId)).toEqual(['a2']);
    expect(items[0]).toMatchObject({ slot: 'AFTERNOON', atRisk: true, hoursBack: 8.6 });
  });

  it('frase do sistema: horas e pontos; plano cumprido vira fechamento', () => {
    expect(planHeadline({ total: 6, released: 0, hoursBack: 52, pointsBack: 0.5, parked: 11, bacalhau: 3 })).toEqual({
      headline: 'Liberando estes 6 carros nas metas do plano, voltam 52 h de operação hoje (+0,5 ponto na disponibilidade do dia).',
      subline: 'São 11 carros parados na oficina agora; 3 em Bacalhau, fora do plano.',
    });
    expect(planHeadline({ total: 2, released: 2, hoursBack: 10, pointsBack: 0.1, parked: 1, bacalhau: 0 }).headline).toBe('Plano de hoje cumprido: os 2 carros voltaram à rua.');
  });
});
