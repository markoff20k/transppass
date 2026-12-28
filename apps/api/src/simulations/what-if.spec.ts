import { availabilityDayMinutes, availabilityPlannedReserveMinutes, whatIfRequestSchema } from '@app/shared';
import { dayNumber, isoOfDay } from '../metrics/availability-model';
import { localMidnight, summarizeAvailability, type AvailabilityDay } from '../metrics/availability.service';
import { carDay, deltaOf, projectMonth, scenariosOf, summarizeWhatIf, type ResolvedAction, type WhatIfCarInput, type WhatIfInput } from './what-if';

const H = 3_600_000;
const D = (iso: string) => dayNumber(iso);
/** Instante local: dia ISO + horas. */
const at = (iso: string, hours = 0) => localMidnight(D(iso)) + hours * H;
const RESERVE = availabilityPlannedReserveMinutes(31);
const DIESEL_DAY = availabilityDayMinutes('DIESEL');
const EBUS_DAY = availabilityDayMinutes('EBUS');
const NOW = at('2026-12-24', 10);
const FLEET = Array.from({ length: 100 }, (_, i) => ({ vehicleId: `c${i}`, tech: (i === 99 ? 'EBUS' : 'DIESEL') as 'EBUS' | 'DIESEL' }));

/** Os dias do mês até hoje (hoje até as 10h), com 5% de perda: o realizado pela conta do cartão. */
function realizedDays(lossRate = 0.05): AvailabilityDay[] {
  const out: AvailabilityDay[] = [];
  for (let d = D('2026-12-01'); d <= D('2026-12-24'); d += 1) {
    const share = d === D('2026-12-24') ? 600 / 1440 : 1;
    const base = FLEET.reduce((s, c) => s + (availabilityDayMinutes(c.tech) - RESERVE) * share, 0);
    out.push({
      date: isoOfDay(d),
      fleet: FLEET.length,
      carDays: FLEET.length * share,
      baseMinutes: base,
      targetMinutes: base * 0.93,
      targetRateSum: 0.93 * FLEET.length * share,
      downMinutes: base * lossRate,
      plannedMinutes: 0,
      reserveMinutes: RESERVE * FLEET.length * share,
      notReady: 4,
    });
  }
  return out;
}

const car = (id: string, extra: Partial<WhatIfCarInput> = {}): WhatIfCarInput => ({
  vehicleId: id,
  label: `81${id.replace(/\D/g, '').padStart(3, '0')}`,
  model: 'Modelo X · diesel',
  tech: id === 'c99' ? 'EBUS' : 'DIESEL',
  open: null,
  nextPreventive: null,
  risk: { b90: 6, km90: 9000, km14: 1400, inTop: false },
  ...extra,
});

function input(actions: ResolvedAction[], cars: WhatIfCarInput[], over: Partial<WhatIfInput> = {}): WhatIfInput {
  return {
    month: '2026-12',
    now: NOW,
    realized: realizedDays(),
    recent: [],
    fleet: FLEET,
    cars,
    actions,
    mkbf: { km: 200_000, breakdowns: 50, through: '2026-12-20', fleetRate: 1 / 3000, backtest: { weeks: 26, hitPer20: 13.4, basePer20: 8.7, capturePct: 30, from: '2026-06-01', to: '2026-12-14' } },
    dataThrough: '2026-12-20',
    ...over,
  };
}

function delta(i: WhatIfInput) {
  const proj = projectMonth(i);
  const notes: string[] = [];
  return { d: deltaOf(i, proj, scenariosOf(i, proj, notes)), notes };
}

const hold = (ids: string[], stop: 'PREVENTIVE' | 'UNPLANNED', start: number, hours: number): ResolvedAction => ({ kind: 'HOLD', vehicleIds: ids, stop, start, end: start + hours * H });

describe('simulador "e se": disponibilidade antes × depois', () => {
  it('segurar 1 carro para preventiva por 7 h: a hora sai da base (ΔB = reserva − 420), sem perda; a disponibilidade quase não muda', () => {
    const i = input([hold(['c1'], 'PREVENTIVE', at('2026-12-26', 8), 7)], [car('c1')]);
    const { d } = delta(i);
    expect(d.base).toBeCloseTo(RESERVE - 420, 6);
    expect(d.loss).toBe(0);
    const r = summarizeWhatIf(i);
    expect(r.availability.hours.delta).toBeCloseTo((RESERVE - 420) / 60, 1);
    expect(Math.abs((r.availability.month!.after as number) - (r.availability.month!.before as number))).toBeLessThan(0.05);
    // Das 8h às 15h não pega a saída das 4h.
    expect(r.availability.readyAtPullOut).toEqual([]);
    expect(r.cars[0]).toMatchObject({ label: '81001', hoursDelta: -6.8, minutes: 420 });
    expect(r.notes.join(' ')).toMatch(/hora parada sai da base/);
  });

  it('a parada que cobre as 4h tira o carro da frota apta na saída naquele dia', () => {
    const r = summarizeWhatIf(input([hold(['c1'], 'PREVENTIVE', at('2026-12-26', 0), 7)], [car('c1')]));
    expect(r.availability.readyAtPullOut).toEqual([expect.objectContaining({ day: '2026-12-26', fleet: 100, carsDelta: -1 })]);
    expect(r.cars[0]!.effect).toMatch(/não fica pronto para a saída das 4h em 26\/12/);
  });

  it('segurar 3 carros em serviço não programado por 7 h: 21 h de perda, a base não muda', () => {
    const i = input([hold(['c1', 'c2', 'c3'], 'UNPLANNED', at('2026-12-26', 8), 7)], [car('c1'), car('c2'), car('c3')]);
    const { d } = delta(i);
    expect(d.base).toBe(0);
    expect(d.loss).toBe(3 * 420);
    const r = summarizeWhatIf(i);
    expect(r.availability.hours.delta).toBe(-21);
    // 21 h numa frota de 100 carros no mês: o % com uma casa não se mexe; a diferença vem com duas.
    expect(r.availability.month!.delta).toBeLessThan(0);
    expect(r.availability.days).toEqual([expect.objectContaining({ day: '2026-12-26' })]);
    expect(r.availability.days[0]!.after).toBeLessThan(r.availability.days[0]!.before as number);
    expect(r.cars).toHaveLength(3);
  });

  it('elétrico: o dia inteiro em preventiva zera a base dele (o dia do elétrico, não o do diesel)', () => {
    const { d } = delta(input([hold(['c99'], 'PREVENTIVE', at('2026-12-26', 0), 24)], [car('c99')]));
    expect(d.base).toBeCloseTo(-(EBUS_DAY - RESERVE), 6);
    expect(EBUS_DAY).toBeLessThan(DIESEL_DAY);
  });

  it('carro já parado em corretiva: a hora segurada para preventiva deixa de ser perda (não conta duas vezes)', () => {
    const parked = car('c1', { open: { kind: 'UNPLANNED', code: 'OS-1', expectedAt: at('2026-12-27', 0) } });
    const i = input([hold(['c1'], 'PREVENTIVE', at('2026-12-25', 8), 7)], [parked]);
    const { d } = delta(i);
    // A perda do dia (a base inteira) passa a ser a base que sobra: cai junto com a base.
    expect(d.loss).toBeCloseTo(RESERVE - 420, 6);
    expect(d.base).toBeCloseTo(RESERVE - 420, 6);
    const r = summarizeWhatIf(i);
    // O carro já estava parado: não perde hora disponível, e o % sobe (a perda vira preventiva).
    expect(r.availability.hours.delta).toBe(0);
    expect(r.availability.month!.after).toBeGreaterThanOrEqual(r.availability.month!.before as number);
  });

  it('duas ações no mesmo carro e no mesmo trecho: a mesma hora conta uma vez', () => {
    const one = delta(input([hold(['c1'], 'PREVENTIVE', at('2026-12-26', 8), 7)], [car('c1')])).d;
    const two = delta(input([hold(['c1'], 'PREVENTIVE', at('2026-12-26', 8), 7), hold(['c1'], 'PREVENTIVE', at('2026-12-26', 10), 3)], [car('c1')])).d;
    expect(two.base).toBeCloseTo(one.base, 6);
  });

  it('virada de dia: a parada das 22h às 2h cai nos dois dias, sem pegar a saída', () => {
    const r = summarizeWhatIf(input([hold(['c1'], 'UNPLANNED', at('2026-12-26', 22), 4)], [car('c1')]));
    expect(r.availability.days.map((x) => x.day)).toEqual(['2026-12-26', '2026-12-27']);
    expect(r.cars[0]!.minutes).toBe(240);
    expect(r.availability.readyAtPullOut).toEqual([]);
  });

  it('horas além do fim do mês: a conta corta em 31/12 e avisa', () => {
    const r = summarizeWhatIf(input([hold(['c1'], 'UNPLANNED', at('2026-12-30', 0), 72)], [car('c1')]));
    expect(r.cars[0]!.minutes).toBe(48 * 60);
    expect(r.notes.join(' ')).toMatch(/fica para o mês seguinte: a conta vai até 31\/12/);
    expect(r.availability.days.map((x) => x.day)).toEqual(['2026-12-30', '2026-12-31']);
  });

  it('liberar antes uma corretiva tira da perda e devolve o carro à saída', () => {
    const parked = car('c1', { open: { kind: 'UNPLANNED', code: 'OS-1', expectedAt: at('2026-12-25', 12) } });
    const i = input([{ kind: 'RELEASE', vehicleId: 'c1', at: at('2026-12-24', 15), expectedAt: at('2026-12-25', 12) }], [parked]);
    const { d } = delta(i);
    expect(d.base).toBe(0);
    expect(d.loss).toBeLessThan(0);
    const r = summarizeWhatIf(i);
    expect(r.availability.hours.delta).toBeGreaterThan(0);
    expect(r.availability.readyAtPullOut).toEqual([expect.objectContaining({ day: '2026-12-25', carsDelta: 1 })]);
  });

  it('liberar antes uma preventiva devolve hora à base', () => {
    const parked = car('c1', { open: { kind: 'PLANNED', code: 'OS-2', expectedAt: at('2026-12-24', 18) } });
    const { d } = delta(input([{ kind: 'RELEASE', vehicleId: 'c1', at: at('2026-12-24', 14), expectedAt: at('2026-12-24', 18) }], [parked]));
    expect(d.base).toBeGreaterThan(0);
    expect(d.loss).toBe(0);
  });

  it('OS avulsa: liberar não muda nada, e o sistema diz que o carro já conta como em operação', () => {
    const avulsa = car('c1', { open: { kind: 'NONE', code: 'OS-3', why: 'é avulsa', expectedAt: null } });
    const i = input([{ kind: 'RELEASE', vehicleId: 'c1', at: at('2026-12-24', 14), expectedAt: at('2026-12-24', 14) }], [avulsa]);
    const { d } = delta(i);
    expect(d.base).toBe(0);
    expect(d.loss).toBe(0);
    const r = summarizeWhatIf(i);
    expect(r.availability.hours.delta).toBe(0);
    expect(r.notes.join(' ')).toMatch(/OS OS-3 é avulsa; o carro já conta como em operação/);
  });

  it('período sem dados: sem dia no mês nem nos 28 dias, a disponibilidade vem vazia com a frase do sistema', () => {
    const r = summarizeWhatIf(input([hold(['c1'], 'UNPLANNED', at('2026-12-26', 8), 7)], [car('c1')], { realized: [], recent: [], mkbf: null, dataThrough: null }));
    expect(r.availability.month).toBeNull();
    expect(r.availability.hours.before).toBeNull();
    expect(r.mkbf).toBeNull();
    expect(r.coverage).toBe('Sem dados para este período.');
    expect(r.notes).toEqual(expect.arrayContaining(['Disponibilidade do mês: Sem dados para este período.', 'MKBF do mês: Sem dados para este período.']));
  });

  it('sem dia no mês, a taxa vem dos últimos 28 dias', () => {
    const recent = realizedDays(0.1).slice(0, 20);
    const r = summarizeWhatIf(input([hold(['c1'], 'UNPLANNED', at('2026-12-26', 8), 7)], [car('c1')], { realized: [], recent }));
    expect(r.availability.month!.before).toBeCloseTo(90, 1);
    expect(r.notes.join(' ')).toMatch(/dos últimos 28 dias/);
  });

  it('o "antes" no realizado fecha com o cartão (summarizeAvailability dos mesmos dias)', () => {
    const realized = realizedDays();
    const r = summarizeWhatIf(input([hold(['c1'], 'UNPLANNED', at('2026-12-26', 8), 7)], [car('c1')], { realized }));
    expect(r.availability.month!.realized).toBe(Math.round((summarizeAvailability(realized).operational as number) * 1000) / 10);
    expect(r.availability.month!.realizedThrough).toBe('2026-12-24');
    expect(r.availability.month!.target).toBe(93);
    expect(r.coverage).toBe('Dados atualizados até 20/12.');
  });

  it('carDay segue o calcDay: preventiva sem teto até o dia do carro, perda nunca passa da base', () => {
    expect(carDay('DIESEL', 31, 0, 1440, [], [])).toEqual({ base: DIESEL_DAY - RESERVE, loss: 0, notReady: false });
    const full = carDay('DIESEL', 31, 0, 1440, [], [[0, 1440]]);
    expect(full.loss).toBeCloseTo(DIESEL_DAY - RESERVE, 6);
    expect(full.notReady).toBe(true);
  });
});

describe('simulador "e se": antecipar e adiar a preventiva', () => {
  const sched = (from: string, to: string): ResolvedAction => ({ kind: 'MOVE_PREVENTIVE', vehicleId: 'c1', from: at(from), to: at(to), minutes: 420 });

  it('antecipar dentro do mês: a disponibilidade fica igual e o MKBF ganha uma faixa com a base', () => {
    const i = input([sched('2026-12-31', '2026-12-25')], [car('c1', { nextPreventive: at('2026-12-31'), risk: { b90: 6, km90: 9000, km14: 1400, inTop: true } })]);
    const { d } = delta(i);
    expect(d.base).toBeCloseTo(0, 6);
    expect(d.loss).toBe(0);
    const r = summarizeWhatIf(i);
    expect(r.mkbf).not.toBeNull();
    const m = r.mkbf!;
    expect(m.before).toBe(4000);
    // Janela de 6 dias, 100 km/dia: teto = 6/9000 × 600 = 0,4; piso = (6/9000 − 1/3000) × 600 = 0,2.
    expect(m.avoidedHigh).toBe(0.4);
    expect(m.avoidedLow).toBe(0.2);
    expect(m.afterLow).toBeGreaterThanOrEqual(m.before);
    expect(m.afterHigh).toBeGreaterThan(m.afterLow);
    expect(m.basis).toMatch(/acertou 13,4 de 20 carros contra 8,7 da frota/);
    expect(m.basis).toMatch(/81001 está entre os 20 Carros em risco/);
    expect(r.notes.join(' ')).toMatch(/o km da frota não muda/);
    expect(r.cars[0]!.action).toBe('Antecipar a preventiva de 31/12 para 25/12');
  });

  it('adiar dá a mesma conta com o sinal trocado: risco a mais, MKBF menor', () => {
    const r = summarizeWhatIf(input([sched('2026-12-25', '2026-12-31')], [car('c1')]));
    expect(r.mkbf!.avoidedHigh).toBeLessThan(0);
    expect(r.mkbf!.afterLow).toBeLessThan(r.mkbf!.before);
    expect(r.cars[0]!.action).toMatch(/^Adiar/);
  });

  it('adiar a preventiva programada para hoje: no antes ela ainda acontece hoje (a partir de agora), a hora só muda de dia', () => {
    const i = input([sched('2026-12-24', '2026-12-26')], [car('c1')]);
    const { d } = delta(i);
    // Hoje: a reserva da parte projetada (das 10h às 24h) troca pelas 7 h; dia 26: o inverso.
    // Sobra só a reserva da parte de hoje que já passou (0h às 10h): R × 600/1440.
    expect(d.base).toBeCloseTo(RESERVE * (600 / 1440), 6);
    expect(d.loss).toBe(0);
    expect(summarizeWhatIf(i).cars[0]!.action).toBe('Adiar a preventiva de 24/12 para 26/12');
  });

  it('preventiva vencida sem ser feita: no antes ela começa agora, e o sistema diz isso', () => {
    const i = input([sched('2026-12-20', '2026-12-26')], [car('c1')]);
    const { d, notes } = delta(i);
    expect(d.base).toBeCloseTo(RESERVE * (600 / 1440), 6);
    expect(notes.join(' ')).toMatch(/81001: a preventiva programada para 20\/12 ainda não foi feita/);
  });

  it('carro com menos de 500 km em 14 dias: efeito zero no MKBF, dito pelo sistema', () => {
    const r = summarizeWhatIf(input([sched('2026-12-31', '2026-12-25')], [car('c1', { risk: { b90: 6, km90: 9000, km14: 300, inTop: false } })]));
    expect(r.mkbf!.avoidedHigh).toBe(0);
    expect(r.mkbf!.afterHigh).toBe(r.mkbf!.before);
    expect(r.notes.join(' ')).toMatch(/81001 rodou menos de 500 km em 14 dias/);
  });

  it('carro sem quebra em 90 dias: teto zero', () => {
    const r = summarizeWhatIf(input([sched('2026-12-31', '2026-12-25')], [car('c1', { risk: { b90: 0, km90: 9000, km14: 1400, inTop: false } })]));
    expect(r.mkbf!.avoidedHigh).toBe(0);
  });

  it('sem teste no histórico ou sem quebra no mês: MKBF vazio com "Sem dados para este período"', () => {
    const base = input([sched('2026-12-31', '2026-12-25')], [car('c1')]);
    expect(summarizeWhatIf({ ...base, mkbf: { ...base.mkbf!, backtest: null } }).mkbf).toBeNull();
    const r = summarizeWhatIf({ ...base, mkbf: { ...base.mkbf!, breakdowns: 0 } });
    expect(r.mkbf).toBeNull();
    expect(r.notes).toContain('MKBF do mês: Sem dados para este período.');
  });

  it('segurar para preventiva sem programação: janela de 14 dias, recortada ao fim do mês', () => {
    const r = summarizeWhatIf(input([hold(['c1'], 'PREVENTIVE', at('2026-12-26', 8), 7)], [car('c1')]));
    // 26 a 31/12 = 6 dias.
    expect(r.mkbf!.avoidedHigh).toBe(0.4);
  });

  it('nenhuma frase cita o que não pode', () => {
    const r = summarizeWhatIf(input([sched('2026-12-31', '2026-12-25'), hold(['c2'], 'UNPLANNED', at('2026-12-30', 0), 72)], [car('c1'), car('c2')]));
    expect(JSON.stringify(r)).not.toMatch(/\b(JB|ERP|estourad|fora da rua|passe o mouse|anthropic|claude)/i);
  });
});

describe('pedido do simulador (schema do shared)', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('aceita as três ações e separa pelo kind', () => {
    const r = whatIfRequestSchema.safeParse({
      month: '2026-12',
      actions: [
        { kind: 'HOLD', vehicleIds: [id], stop: 'PREVENTIVE', durationHours: 7 },
        { kind: 'MOVE_PREVENTIVE', vehicleId: id, toDate: '2026-12-26' },
        { kind: 'RELEASE', vehicleId: id, at: '2026-12-24T15:00:00-03:00' },
      ],
    });
    expect(r.success).toBe(true);
  });

  it('recusa limites, tipo desconhecido e datas inválidas', () => {
    const bad = (actions: unknown[], month?: string) => whatIfRequestSchema.safeParse({ month, actions }).success;
    expect(bad([])).toBe(false);
    expect(bad([{ kind: 'HOLD', vehicleIds: Array(21).fill(id), stop: 'PREVENTIVE', durationHours: 7 }])).toBe(false);
    expect(bad([{ kind: 'HOLD', vehicleIds: [id], stop: 'PREVENTIVE', durationHours: 721 }])).toBe(false);
    expect(bad([{ kind: 'HOLD', vehicleIds: [id], stop: 'PREVENTIVE', durationHours: 0.25 }])).toBe(false);
    expect(bad([{ kind: 'PARAR', vehicleId: id }])).toBe(false);
    expect(bad([{ kind: 'MOVE_PREVENTIVE', vehicleId: id, toDate: '26/12/2026' }])).toBe(false);
    expect(bad([{ kind: 'RELEASE', vehicleId: id, at: '2026-12-24 15:00' }])).toBe(false);
    expect(bad([{ kind: 'HOLD', vehicleIds: [id], stop: 'PREVENTIVE', durationHours: 7 }], '2026-13-1')).toBe(false);
    expect(bad([{ kind: 'HOLD', vehicleIds: [id], stop: 'PREVENTIVE', durationHours: 7 }], '2026-13')).toBe(false);
    expect(bad([{ kind: 'MOVE_PREVENTIVE', vehicleId: id, toDate: '2026-02-30' }])).toBe(false);
    expect(bad(Array(11).fill({ kind: 'HOLD', vehicleIds: [id], stop: 'PREVENTIVE', durationHours: 7 }))).toBe(false);
  });
});
