import 'reflect-metadata';
import { scheduleDay } from '@app/shared';
import { beforeDay, daySpan, fmtScheduleDay, inDays, scheduleSortKey, spDayOf } from './schedule-day-range';
import { PendingRules } from '../pending/pending.rules';

type Range = { lt?: Date; gt?: Date; gte?: Date };
const matches = (v: Date | null, f: Range) =>
  v !== null && (f.lt === undefined || v < f.lt) && (f.gt === undefined || v > f.gt) && (f.gte === undefined || v >= f.gte);

/** 22h de 30/12 em Brasília = 01:00Z de 31/12; o "só data" de 31/12 = 00:00Z de 31/12. */
const NIGHT_30 = new Date('2026-12-30T22:00:00-03:00');
const ONLY_31 = new Date('2026-12-31T00:00:00.000Z');
const ONLY_30 = new Date('2026-12-30T00:00:00.000Z');
const MORNING_31 = new Date('2026-12-31T08:00:00-03:00');

describe('dia de São Paulo nos filtros de plannedDate', () => {
  it('beforeDay: a parada às 22h de 30/12 é anterior a 31/12; o "só data" de 31/12 não é', () => {
    const before31 = (v: Date) => beforeDay('2026-12-31').some((f) => matches(v, f));
    expect(before31(NIGHT_30)).toBe(true);
    expect(before31(ONLY_30)).toBe(true);
    expect(before31(ONLY_31)).toBe(false);
    expect(before31(MORNING_31)).toBe(false);
  });

  it('daySpan + inDays: o dia 30/12 tem a parada das 22h e o "só data" de 30/12, sem o "só data" de 31/12', () => {
    const span = daySpan('2026-12-30', '2026-12-30');
    const hits = [ONLY_30, NIGHT_30, ONLY_31, MORNING_31].filter((v) => matches(v, span) && inDays(v, '2026-12-30', '2026-12-30'));
    expect(hits).toEqual([ONLY_30, NIGHT_30]);
    // O superconjunto do banco pega o "só data" de 31/12; o corte em memória é que o tira.
    expect(matches(ONLY_31, span)).toBe(true);
  });

  it('ordem, rótulo e hoje pelo calendário de São Paulo', () => {
    expect(scheduleDay(NIGHT_30)).toBe('2026-12-30');
    expect(fmtScheduleDay(NIGHT_30)).toBe('30/12');
    expect(fmtScheduleDay(ONLY_31)).toBe('31/12');
    expect([ONLY_31, NIGHT_30].sort((a, b) => scheduleSortKey(a).localeCompare(scheduleSortKey(b)))).toEqual([NIGHT_30, ONLY_31]);
    expect(spDayOf(new Date('2026-12-31T02:00:00Z'))).toBe('2026-12-30');
  });
});

describe('PendingRules: preventiva vencida pelo dia de São Paulo', () => {
  function build(rows: { id: string; plannedDate: Date | null; projectedDate: Date }[]) {
    const empty = { findMany: jest.fn().mockResolvedValue([]) };
    const findMany = jest.fn(async ({ where }: { where: { OR: { plannedDate?: Range | null; projectedDate?: Range }[] } }) =>
      rows
        .filter((r) =>
          where.OR.some((c) =>
            c.plannedDate === null ? r.plannedDate === null && matches(r.projectedDate, c.projectedDate!) : matches(r.plannedDate, c.plannedDate!),
          ),
        )
        .map((r) => ({ ...r, targetKm: 30000, package: { name: 'Revisão A' }, vehicle: { code: `c${r.id}` } })),
    );
    const prisma = {
      failureEvent: empty,
      fieldService: empty,
      replacementDemand: empty,
      workOrderTask: empty,
      technician: empty,
      cleaning: empty,
      materialRequest: empty,
      partWaiting: empty,
      kitSeparation: empty,
      scheduledMaintenance: { findMany },
      vehicle: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const workOrders = { maintenancePending: jest.fn().mockResolvedValue({ items: [] }) };
    const burndown = { nearTolerance: jest.fn().mockResolvedValue([]) };
    return new PendingRules(prisma as never, workOrders as never, burndown as never);
  }

  it('às 23h de 30/12 a parada das 22h de 30/12 ainda não venceu; em 31/12 venceu "desde 30/12"', async () => {
    const rules = build([
      { id: '1', plannedDate: NIGHT_30, projectedDate: NIGHT_30 },
      { id: '2', plannedDate: ONLY_31, projectedDate: ONLY_31 },
    ]);
    const lateOf = async (now: string) => (await rules.derive(new Date(now))).filter((i) => i.kind === 'preventive');
    expect(await lateOf('2026-12-30T23:00:00-03:00')).toEqual([]);
    const on31 = await lateOf('2026-12-31T10:00:00-03:00');
    expect(on31.map((i) => i.key)).toEqual(['preventive:1']);
    // A parada tinha data: o aviso diz que ela não aconteceu, não que falta agendar.
    expect(on31[0]!.title).toBe('Carro c1: a parada de 30/12 não aconteceu');
    expect(on31[0]!.detail).toBe('Preventiva Revisão A programada para 30/12; o carro seguiu rodando. Reprograme ou inicie a parada.');
  });

  it('sem data de parada, só a previsão pelo km passou: segue como vencida, sem dizer que o carro não parou', async () => {
    const rules = build([{ id: '3', plannedDate: null, projectedDate: ONLY_30 }]);
    const late = (await rules.derive(new Date('2026-12-31T10:00:00-03:00'))).filter((i) => i.kind === 'preventive');
    expect(late.map((i) => i.key)).toEqual(['preventive:3']);
    expect(late[0]!.title).toBe('Carro c3: preventiva Revisão A vencida');
    expect(late[0]!.detail).toBe('Venceu em 30/12 (30.000 km) e ainda não tem data de parada.');
  });
});
