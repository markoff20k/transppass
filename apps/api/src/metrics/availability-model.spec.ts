import 'reflect-metadata';
import {
  AVAILABILITY_RULES,
  type VehicleTechnology,
  availabilityBaseMinutes,
  availabilityCarBaseMinutes,
  availabilityDayMinutes,
  availabilityGroupTarget,
  availabilityPlannedReserveMinutes,
  availabilityTargetMinutes,
  availabilityTargetRate,
  daysInMonthOf,
} from '@app/shared';
import { type FichaRow, type RunRow, buildAvailabilityModel, dayNumber, isoOfDay } from './availability-model';
import { type DayContext, type Span, calcDay, summarizeAvailability, toDay } from './availability.service';

const MIN = 60_000;
const DAY = dayNumber('2026-11-10'); // terça-feira, mês de 30 dias
const NOW = Date.now();
/** Base de referência (com a média de 7 h/mês): a régua da meta em % e da quebra com o carro rodando. */
const DIESEL_BASE = 1440 - 30 - 10 - 420 / 30; // 1386 min
/** O dia do carro antes da preventiva: a base do dia apurado sem preventiva. */
const DIESEL_DAY = 1440 - 30 - 10; // 1400 min
const EBUS_DAY = 1440 - 150 - 10; // 1280 min
const RESERVE = 420 / 30; // 14 min por dia num mês de 30 dias

/** A 0h local de um dia do modelo, como o serviço calcula. */
const midnight = (day: number) => {
  const d = new Date(day * 86_400_000);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()).getTime();
};
const at = (day: number, hour: number) => midnight(day) + hour * 60 * MIN;

/** Uma frota de `n` carros diesel rodando 200 km todo dia, dos 30 dias antes de DAY até DAY. */
function fleetRuns(ids: string[], skip: (v: string, day: number) => number | null = () => 200): RunRow[] {
  const runs: RunRow[] = [];
  for (let d = DAY - 30; d <= DAY + 1; d += 1) {
    for (const v of ids) {
      const km = skip(v, d);
      if (km !== null) runs.push({ vehicleId: v, day: d, km });
    }
  }
  return runs;
}

const OTHERS = Array.from({ length: 20 }, (_, i) => `car-${i}`);
const baseOf = (tech: VehicleTechnology) => (_v: string, day: number) => availabilityBaseMinutes(tech, daysInMonthOf(isoOfDay(day)));

describe('regra da disponibilidade (Transppass)', () => {
  it('base do dia: 24 h menos abastecimento e manobra, limpeza e a preventiva apurada', () => {
    expect(availabilityDayMinutes('DIESEL')).toBe(DIESEL_DAY);
    expect(availabilityDayMinutes('EBUS')).toBe(EBUS_DAY);
    // A preventiva apurada sai inteira, sem teto: 10 h descontam 10 h, 3 h descontam 3 h.
    expect(availabilityCarBaseMinutes('DIESEL', 600)).toBe(DIESEL_DAY - 600);
    expect(availabilityCarBaseMinutes('DIESEL', 180)).toBe(DIESEL_DAY - 180);
    // O dia inteiro em preventiva não exige nada (a base não fica negativa).
    expect(availabilityCarBaseMinutes('DIESEL', 1440)).toBe(0);
  });

  it('a média de 7 h/mês é a reserva do dia sem apuração e a base de referência da meta', () => {
    expect(AVAILABILITY_RULES.plannedMinutesPerMonth).toBe(420);
    expect(availabilityPlannedReserveMinutes(30)).toBeCloseTo(RESERVE, 10);
    expect(availabilityBaseMinutes('DIESEL', 30)).toBeCloseTo(DIESEL_BASE, 6);
    // Mês de 31 dias: o rateio das 7 h fica menor e a base de referência, maior.
    expect(availabilityBaseMinutes('DIESEL', 31)).toBeGreaterThan(availabilityBaseMinutes('DIESEL', 30));
  });

  it('meta: 93% das horas exigidas, igual no diesel e no elétrico (cliente, 16/12/2026)', () => {
    expect(availabilityTargetRate('DIESEL', 30)).toBe(0.93);
    expect(availabilityTargetRate('EBUS', 31)).toBe(0.93);
    // Em horas, 93% da base de referência da tecnologia.
    expect(availabilityTargetMinutes('DIESEL', 30)).toBeCloseTo(0.93 * availabilityBaseMinutes('DIESEL', 30), 10);
    expect(availabilityTargetMinutes('EBUS', 30)).toBeCloseTo(0.93 * availabilityBaseMinutes('EBUS', 30), 10);
  });

  it('meta de um recorte: média ponderada pela quantidade de carros de cada tecnologia', () => {
    const mixed = availabilityGroupTarget({ DIESEL: 3, EBUS: 1 }, 30) as number;
    expect(mixed).toBeCloseTo((3 * availabilityTargetRate('DIESEL', 30) + availabilityTargetRate('EBUS', 30)) / 4, 10);
    expect(availabilityGroupTarget({ DIESEL: 5 }, 30)).toBeCloseTo(availabilityTargetRate('DIESEL', 30), 10);
    expect(availabilityGroupTarget({}, 30)).toBeNull();
  });
});

describe('carro retido o dia inteiro perde a base inteira do dia (dia apurado, sem preventiva)', () => {
  const ids = ['A', ...OTHERS];
  // A para de rodar em DAY - 1 com ficha de quebra.
  const runs = fleetRuns(ids, (v, d) => (v === 'A' && d >= DAY - 1 && d <= DAY ? null : 200));
  const fichas: FichaRow[] = [{ vehicleId: 'A', day: DAY - 1, minute: 300, kind: 'A' }];

  it('diesel', () => {
    const model = buildAvailabilityModel(runs, fichas, { dayMinutes: baseOf('DIESEL') });
    const calc = calcDay(DAY, model, new Set(), [], NOW);
    const car = calc?.cars.get('A');
    expect(car?.notReady).toBe(true);
    expect(car?.minutes).toBeCloseTo(DIESEL_DAY, 6);
    expect(car?.intervals).toEqual([[0, 1440]]);
    // Dia com dado de operação: todo carro é apurado; sem preventiva, nada sai da base.
    expect(calc?.baseMinutes).toBeCloseTo(21 * DIESEL_DAY, 6);
    expect(calc?.plannedMinutes).toBe(0);
    expect(calc?.reserveMinutes).toBe(0);
  });

  it('elétrico: a base é menor (2 h 30 de recarga), e a perda também', () => {
    const model = buildAvailabilityModel(runs, fichas, { dayMinutes: baseOf('EBUS') });
    const ctx: DayContext = { techOf: (v) => (v === 'A' ? 'EBUS' : 'DIESEL') };
    const calc = calcDay(DAY, model, new Set(), [], NOW, undefined, ctx);
    expect(calc?.cars.get('A')?.minutes).toBeCloseTo(EBUS_DAY, 6);
    expect(calc?.baseMinutes).toBeCloseTo(20 * DIESEL_DAY + EBUS_DAY, 6);
  });
});

describe('quebra com o carro rodando', () => {
  const ids = ['Q', ...OTHERS];

  const lossOf = (km: number, minute: number) => {
    const runs = fleetRuns(ids, (v, d) => (v === 'Q' && d === DAY ? km : 200));
    const model = buildAvailabilityModel(runs, [{ vehicleId: 'Q', day: DAY, minute, kind: 'A' }], { dayMinutes: baseOf('DIESEL') });
    return model?.days[DAY - (model?.firstDay ?? 0)]?.partial.get('Q');
  };

  it('perde a parte do dia que deixou de rodar frente ao dia típico (proporção da base)', () => {
    const loss = lossOf(100, 600);
    expect(loss?.start).toBe(600);
    expect(loss?.minutes).toBeCloseTo(DIESEL_BASE / 2, 6);
  });

  it('rodou o dia típico: perde no mínimo 1 h', () => {
    expect(lossOf(200, 600)?.minutes).toBe(60);
  });

  it('no máximo o que restava do dia depois da ficha, até as 24h', () => {
    // Ficha às 23h30: restavam 30 min do dia.
    expect(lossOf(100, 23 * 60 + 30)?.minutes).toBe(30);
    // Ficha às 0h30 é do começo do dia, não do fim (não há mais janela até a 1h).
    const early = lossOf(100, 30);
    expect(early?.start).toBe(30);
    expect(early?.minutes).toBeCloseTo(DIESEL_BASE / 2, 6);
  });

  it('a perda da quebra entra no dia, presa à base do carro', () => {
    const runs = fleetRuns(ids, (v, d) => (v === 'Q' && d === DAY ? 100 : 200));
    const model = buildAvailabilityModel(runs, [{ vehicleId: 'Q', day: DAY, minute: 600, kind: 'S' }], { dayMinutes: baseOf('DIESEL') });
    const car = calcDay(DAY, model, new Set(), [], NOW)?.cars.get('Q');
    expect(car?.notReady).toBe(false);
    expect(car?.minutes).toBeCloseTo(DIESEL_BASE / 2, 6);
  });
});

describe('preventiva: o tempo real apurado sai da base do carro', () => {
  const ids = ['P', ...OTHERS];
  const runs = fleetRuns(ids);
  const model = buildAvailabilityModel(runs, [], { dayMinutes: baseOf('DIESEL') });
  const preventive = (from: number, to: number, day = DAY): Span => ({ vehicleId: 'P', from: at(day, from), to: at(day, to), planned: true });

  it('3 h de OS preventiva: descontam 3 h da base, sem perda', () => {
    const calc = calcDay(DAY, model, new Set(), [preventive(8, 11)], NOW);
    const car = calc?.cars.get('P');
    expect(car?.minutes).toBe(0);
    expect(car?.planned).toBe(180);
    expect(car?.base).toBeCloseTo(DIESEL_DAY - 180, 6);
    expect(calc?.plannedMinutes).toBe(180);
    expect(calc?.baseMinutes).toBeCloseTo(21 * DIESEL_DAY - 180, 6);
    expect(summarizeAvailability(calc ? [toDay(calc)] : []).operational).toBe(1);
  });

  it('10 h apuradas descontam 10 h, sem teto de 7 h e sem perda', () => {
    const calc = calcDay(DAY, model, new Set(), [preventive(8, 18)], NOW);
    const car = calc?.cars.get('P');
    expect(car?.planned).toBe(600);
    expect(car?.minutes).toBe(0);
    expect(car?.base).toBeCloseTo(DIESEL_DAY - 600, 6);
    expect(toDay(calc as NonNullable<typeof calc>).plannedMinutes).toBe(600);
  });

  it('a corretiva junto com a preventiva: a hora parada pelos dois é preventiva; só a corretiva fora dela perde', () => {
    const corrective: Span = { vehicleId: 'P', from: at(DAY, 7), to: at(DAY, 10) };
    const car = calcDay(DAY, model, new Set(), [preventive(8, 13), corrective], NOW)?.cars.get('P');
    expect(car?.planned).toBe(300);
    expect(car?.intervals).toEqual([[7 * 60, 8 * 60]]);
    expect(car?.minutes).toBe(60);
  });

  it('10 dias parados com ficha PV num só dia: só aquele dia tem preventiva (7 h), os outros 9 são perda', () => {
    const stopped = fleetRuns(ids, (v, d) => (v === 'P' && d >= DAY - 9 && d <= DAY ? null : 200));
    const m = buildAvailabilityModel(
      stopped,
      [
        { vehicleId: 'P', day: DAY - 10, minute: 1200, kind: 'A' },
        { vehicleId: 'P', day: DAY - 5, minute: 480, kind: 'PV' },
      ],
      { dayMinutes: baseOf('DIESEL') },
    );
    const dayOf = (d: number) => m?.days[d - (m?.firstDay ?? 0)];
    const stoppedDays = Array.from({ length: 10 }, (_, i) => DAY - 9 + i);
    expect(stoppedDays.every((d) => dayOf(d)?.retained.has('P'))).toBe(true);
    expect(stoppedDays.filter((d) => dayOf(d)?.planned.has('P'))).toEqual([DAY - 5]);
    // O dia da ficha PV: a duração típica (7 h) sai da base; o resto do dia parado é perda.
    const pvDay = calcDay(DAY - 5, m, new Set(), [], NOW)?.cars.get('P');
    expect(AVAILABILITY_RULES.estimatedPreventiveDayMin).toBe(420);
    expect(pvDay?.planned).toBe(420);
    expect(pvDay?.base).toBeCloseTo(DIESEL_DAY - 420, 6);
    expect(pvDay?.minutes).toBeCloseTo(DIESEL_DAY - 420, 6);
    expect(pvDay?.intervals).toEqual([[420, 1440]]);
    expect(pvDay?.notReady).toBe(true);
    // Os outros dias parados do trecho: perda normal, sem preventiva.
    for (const d of stoppedDays.filter((x) => x !== DAY - 5)) {
      const car = calcDay(d, m, new Set(), [], NOW)?.cars.get('P');
      expect(car?.planned).toBe(0);
      expect(car?.minutes).toBeCloseTo(DIESEL_DAY, 6);
    }
  });

  it('ficha PV no dia em que o carro rodou: sem desconto de preventiva', () => {
    const stopped = fleetRuns(ids, (v, d) => (v === 'P' && d >= DAY - 1 && d <= DAY ? null : 200));
    const m = buildAvailabilityModel(
      stopped,
      [
        { vehicleId: 'P', day: DAY - 2, minute: 1200, kind: 'A' },
        { vehicleId: 'P', day: DAY - 2, minute: 480, kind: 'PV' },
      ],
      { dayMinutes: baseOf('DIESEL') },
    );
    for (const d of [DAY - 2, DAY - 1, DAY]) expect(m?.days[d - (m?.firstDay ?? 0)]?.planned.has('P')).toBe(false);
    const car = calcDay(DAY, m, new Set(), [], NOW)?.cars.get('P');
    expect(car?.planned).toBe(0);
    expect(car?.minutes).toBeCloseTo(DIESEL_DAY, 6);
    expect(calcDay(DAY - 2, m, new Set(), [], NOW)?.cars.get('P')?.planned ?? 0).toBe(0);
  });

  it('ficha PV com outras fichas (G, quebra) no mesmo dia parado: 7 h de preventiva, o resto perda', () => {
    const stopped = fleetRuns(ids, (v, d) => (v === 'P' && d >= DAY - 1 && d <= DAY ? null : 200));
    const m = buildAvailabilityModel(
      stopped,
      [
        { vehicleId: 'P', day: DAY - 2, minute: 1200, kind: 'A' },
        { vehicleId: 'P', day: DAY, minute: 420, kind: 'S' },
        { vehicleId: 'P', day: DAY, minute: 480, kind: 'PV' },
        { vehicleId: 'P', day: DAY, minute: 540, kind: 'G' },
      ],
      { dayMinutes: baseOf('DIESEL') },
    );
    expect(m?.days[DAY - (m?.firstDay ?? 0)]?.planned.has('P')).toBe(true);
    expect(m?.days[DAY - 1 - (m?.firstDay ?? 0)]?.planned.has('P')).toBe(false);
    const car = calcDay(DAY, m, new Set(), [], NOW)?.cars.get('P');
    expect(car?.planned).toBe(420);
    expect(car?.base).toBeCloseTo(DIESEL_DAY - 420, 6);
    expect(car?.minutes).toBeCloseTo(DIESEL_DAY - 420, 6);
    expect(calcDay(DAY - 1, m, new Set(), [], NOW)?.cars.get('P')?.minutes).toBeCloseTo(DIESEL_DAY, 6);
  });

  it('dia parado com ficha PV e base menor que 7 h: desconta só a base', () => {
    const stopped = fleetRuns(ids, (v, d) => (v === 'P' && d >= DAY - 1 && d <= DAY ? null : 200));
    const m = buildAvailabilityModel(
      stopped,
      [
        { vehicleId: 'P', day: DAY - 2, minute: 1200, kind: 'A' },
        { vehicleId: 'P', day: DAY, minute: 480, kind: 'PV' },
      ],
      { dayMinutes: baseOf('DIESEL') },
    );
    // Dia em andamento, às 5h: a base do carro é 1400 × 300 ÷ 1440 ≈ 292 min, menos que 7 h.
    const calc = calcDay(DAY, m, new Set(), [], midnight(DAY) + 300 * MIN);
    const car = calc?.cars.get('P');
    expect(car?.planned).toBeCloseTo((DIESEL_DAY * 300) / 1440, 6);
    expect(car?.base).toBe(0);
    expect(car?.minutes).toBe(0);
  });

  it('dia parado com ficha PV e OS preventiva do sistema: vale a hora real da OS, sem somar as 7 h', () => {
    const stopped = fleetRuns(ids, (v, d) => (v === 'P' && d >= DAY - 1 && d <= DAY ? null : 200));
    const m = buildAvailabilityModel(
      stopped,
      [
        { vehicleId: 'P', day: DAY - 2, minute: 1200, kind: 'A' },
        { vehicleId: 'P', day: DAY, minute: 480, kind: 'PV' },
      ],
      { dayMinutes: baseOf('DIESEL') },
    );
    // Todos os carros com OS no dia, para o sistema cobrir o dia.
    const others: Span[] = OTHERS.map((v) => ({ vehicleId: v, from: at(DAY, 22), to: at(DAY, 23) }));
    const car = calcDay(DAY, m, new Set(), [...others, preventive(8, 18)], NOW)?.cars.get('P');
    expect(car?.planned).toBe(600);
    expect(car?.base).toBeCloseTo(DIESEL_DAY - 600, 6);
    expect(car?.minutes).toBeCloseTo(DIESEL_DAY - 600, 6);
  });

  it('retido sem ficha PV no trecho continua perda', () => {
    const stopped = fleetRuns(ids, (v, d) => (v === 'P' && d >= DAY - 1 && d <= DAY ? null : 200));
    const m = buildAvailabilityModel(stopped, [{ vehicleId: 'P', day: DAY, minute: 480, kind: 'OF' }], { dayMinutes: baseOf('DIESEL') });
    expect(m?.days[DAY - (m?.firstDay ?? 0)]?.planned.has('P')).toBe(false);
    expect(calcDay(DAY, m, new Set(), [], NOW)?.cars.get('P')?.minutes).toBeCloseTo(DIESEL_DAY, 6);
  });

  it('dia sem apuração (depois do último dado de operação, sem OS preventiva do carro): usa 420 ÷ dias do mês', () => {
    // A operação vai até DAY + 1; DAY + 2 só tem OS do sistema.
    const after = DAY + 2;
    const corrective: Span = { vehicleId: 'car-0', from: at(after, 8), to: at(after, 10) };
    const calc = calcDay(after, model, new Set(), [corrective], NOW);
    expect(calc).not.toBeNull();
    expect(calc?.estimate).toBeNull();
    expect(calc?.plannedMinutes).toBe(0);
    expect(calc?.reserveMinutes).toBeCloseTo(21 * RESERVE, 6);
    expect(calc?.baseMinutes).toBeCloseTo(21 * DIESEL_BASE, 6);
    expect(calc?.cars.get('car-0')?.reserve).toBeCloseTo(RESERVE, 6);

    // O carro com OS preventiva no dia é apurado: sai o tempo real, não a média.
    const withPv = calcDay(after, model, new Set(), [corrective, preventive(8, 12, after)], NOW);
    expect(withPv?.cars.get('P')?.planned).toBe(240);
    expect(withPv?.cars.get('P')?.reserve).toBe(0);
    expect(withPv?.plannedMinutes).toBe(240);
    expect(withPv?.reserveMinutes).toBeCloseTo(20 * RESERVE, 6);
    expect(withPv?.baseMinutes).toBeCloseTo(20 * DIESEL_BASE + DIESEL_DAY - 240, 6);
  });

  it('a meta em % não muda com a preventiva apurada', () => {
    const none = summarizeAvailability([toDay(calcDay(DAY, model, new Set(), [], NOW) as NonNullable<ReturnType<typeof calcDay>>)]);
    const lots = summarizeAvailability([toDay(calcDay(DAY, model, new Set(), [preventive(6, 20)], NOW) as NonNullable<ReturnType<typeof calcDay>>)]);
    expect(lots.target).toBeCloseTo(none.target as number, 12);
    expect(lots.target).toBeCloseTo(availabilityTargetRate('DIESEL', 30), 12);
    expect(lots.targetHoursPerCar).toBeCloseTo((0.93 * availabilityBaseMinutes('DIESEL', 30)) / 60, 10);
  });
});

describe('reserva sem ficha não é perda', () => {
  it('parado em dia útil sem ficha: reserva, sem hora perdida', () => {
    const ids = ['R', ...OTHERS];
    const runs = fleetRuns(ids, (v, d) => (v === 'R' && d >= DAY - 1 && d <= DAY ? null : 200));
    const model = buildAvailabilityModel(runs, [], { dayMinutes: baseOf('DIESEL') });
    expect(model?.days[DAY - (model?.firstDay ?? 0)]?.idle.has('R')).toBe(true);
    const calc = calcDay(DAY, model, new Set(), [], NOW);
    expect(calc?.cars.has('R')).toBe(false);
    expect(calc?.fleet).toBe(21);
  });
});

describe('todos os dias contam, também o fim de semana', () => {
  const SAT = dayNumber('2026-11-07');
  const SUN = SAT + 1;
  const ids = ['W', ...OTHERS];
  const runs = fleetRuns(ids, (v, d) => (v === 'W' && (d === SAT || d === SUN) ? null : 200));

  it('parado só no fim de semana sem ficha: não era esperado na rua, sem perda', () => {
    const m = buildAvailabilityModel(runs, [], { dayMinutes: baseOf('DIESEL') });
    expect(m?.days[SAT - (m?.firstDay ?? 0)]?.retained.has('W')).toBe(false);
    expect(calcDay(SAT, m, new Set(), [], NOW)?.cars.has('W')).toBe(false);
  });

  it('parado só no fim de semana com ficha de manutenção: retido nos dias da ficha', () => {
    const m = buildAvailabilityModel(runs, [{ vehicleId: 'W', day: SAT, minute: 600, kind: 'OF' }], { dayMinutes: baseOf('DIESEL') });
    expect(m?.days[SAT - (m?.firstDay ?? 0)]?.retained.has('W')).toBe(true);
    expect(m?.days[SUN - (m?.firstDay ?? 0)]?.retained.has('W')).toBe(false);
    expect(calcDay(SAT, m, new Set(), [], NOW)?.cars.get('W')?.minutes).toBeCloseTo(DIESEL_DAY, 6);
  });

  it('PV na sexta com o carro rodando, parado sábado e domingo sem ficha, volta na segunda: sábado e domingo são perda', () => {
    const FRI = SAT - 1;
    const m = buildAvailabilityModel(runs, [{ vehicleId: 'W', day: FRI, minute: 600, kind: 'PV' }], { dayMinutes: baseOf('DIESEL') });
    const dayOf = (d: number) => m?.days[d - (m?.firstDay ?? 0)];
    for (const d of [SAT, SUN]) {
      expect(dayOf(d)?.retained.get('W')).toBe(FRI);
      expect(dayOf(d)?.planned.has('W')).toBe(false);
      expect(calcDay(d, m, new Set(), [], NOW)?.cars.get('W')?.minutes).toBeCloseTo(DIESEL_DAY, 6);
    }
    // A sexta (rodou) e a segunda (voltou a rodar) não são perda.
    expect(dayOf(FRI)?.retained.has('W')).toBe(false);
    expect(dayOf(SUN + 1)?.retained.has('W')).toBe(false);
    expect(calcDay(FRI, m, new Set(), [], NOW)?.cars.has('W')).toBe(false);
  });

  it('PV com o carro rodando e rodando no dia seguinte: sem perda', () => {
    const all = fleetRuns(ids);
    const m = buildAvailabilityModel(all, [{ vehicleId: 'W', day: DAY - 1, minute: 600, kind: 'PV' }], { dayMinutes: baseOf('DIESEL') });
    for (const d of [DAY - 1, DAY]) {
      expect(m?.days[d - (m?.firstDay ?? 0)]?.retained.has('W')).toBe(false);
      expect(calcDay(d, m, new Set(), [], NOW)?.cars.has('W')).toBe(false);
    }
  });
});

describe('resumo: meta ponderada e horas por carro', () => {
  it('frota mista: a meta é a média das tecnologias pelos carros (base de referência), e as horas por carro saem da base apurada', () => {
    const ids = ['A', ...OTHERS];
    const runs = fleetRuns(ids, (v, d) => (v === 'A' && d >= DAY - 1 && d <= DAY ? null : 200));
    const model = buildAvailabilityModel(runs, [{ vehicleId: 'A', day: DAY - 1, minute: 300, kind: 'A' }], { dayMinutes: baseOf('DIESEL') });
    const ebus = new Set(OTHERS.slice(0, 5));
    const calc = calcDay(DAY, model, new Set(), [], NOW, undefined, { techOf: (v) => (ebus.has(v) ? 'EBUS' : 'DIESEL') });
    const s = summarizeAvailability(calc ? [toDay(calc)] : []);
    expect(s.target).toBeCloseTo(availabilityGroupTarget({ DIESEL: 16, EBUS: 5 }, 30) as number, 10);
    const base = 16 * DIESEL_DAY + 5 * EBUS_DAY;
    expect(s.operational).toBeCloseTo(1 - DIESEL_DAY / base, 10);
    expect(s.hoursPerCar).toBeCloseTo((base - DIESEL_DAY) / 60 / 21, 10);
    expect(s.targetHoursPerCar).toBeCloseTo((16 * availabilityTargetMinutes('DIESEL', 30) + 5 * availabilityTargetMinutes('EBUS', 30)) / 60 / 21, 10);
  });
});

