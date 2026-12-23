import { dayNum, dayOf, preventiveRangeWindows, type BurndownPackage, type BurndownService, type BurndownVehicle } from '../dashboard/preventive-burndown';
import { nextTrigger } from './plan-packages';
import { SITUATION_MONTHS, carSituationOf, fleetSituations, planOnlySituation, situationCore } from './preventive-situation';
import { PreventiveSituationService } from './preventive-situation.service';
import { SchedulingService } from './scheduling.service';

const NOW = new Date('2026-12-22T15:00:00.000Z'); // 12h em São Paulo
const TODAY = '2026-12-22';

// Plano diesel do IT.MAN-01 (o de preventive-burndown.spec.ts): janelas em 7.500 (I), 15.000 (A), 22.500 (I), 30.000 (B), 37.500 (I).
const I: BurndownPackage = { id: 'pkg-i', name: 'Inspeção I', intervalKm: 15000, offsetKm: 7500, toleranceKm: 1000, toleranceBelowKm: 2000 };
const A: BurndownPackage = { id: 'pkg-a', name: 'Revisão A', intervalKm: 30000, offsetKm: 15000, toleranceKm: 1000, toleranceBelowKm: 2000 };
const B: BurndownPackage = { id: 'pkg-b', name: 'Revisão B', intervalKm: 120000, offsetKm: 30000, toleranceKm: 1000, toleranceBelowKm: 2000 };
const PLAN = [I, A, B];

function daily(fromDay: string, toDay: string, startKm: number, perDay: number) {
  const out: { day: string; km: number }[] = [];
  for (let n = dayNum(fromDay), k = startKm; n <= dayNum(toDay); n += 1, k += perDay) out.push({ day: dayOf(n), km: k });
  return out;
}
const car = (id: string, readings: { day: string; km: number }[], avgDailyKm = 100): BurndownVehicle => ({ id, code: id, ccoPrefix: `81${id}`, lot: 'E8', status: 'AVAILABLE', packages: PLAN, readings, avgDailyKm });
const kmOn = (v: BurndownVehicle, day = TODAY) => v.readings.find((r) => r.day === day)!.km;

// Vencida: passou do limite da I de 22.500 (23.500) sem serviço e ainda não chegou à tolerância de baixo da B de 30.000 (28.000).
const overdue = car('701', daily('2026-10-01', TODAY, 18000, 100)); // 26.200 km hoje
// Pulou: a I de 22.500 ficou sem serviço e o carro já está na faixa da B de 30.000.
const skipped = car('702', daily('2026-10-01', TODAY, 20500, 100)); // 28.700 km hoje
// Em dia: fez a I de 22.500 na tolerância.
const served = car('703', daily('2026-10-01', TODAY, 15000, 100)); // 23.200 km hoje; 22.500 em 15/12
// Na tolerância, depois do gatilho e antes do limite, sem serviço.
const inRange = car('704', daily('2026-10-19', TODAY, 16500, 100)); // 22.900 km hoje
const VEHICLES = [overdue, skipped, served, inRange];
const SERVICES: BurndownService[] = [{ vehicleId: '703', day: '2026-12-14', source: 'ficha' }];

/** A conta antiga das telas: o menor gatilho acima do km atual, sem olhar se a janela anterior teve serviço. */
function oldNext(km: number) {
  const next = PLAN.map((p) => ({ p, windowKm: nextTrigger(km, p) })).sort((a, b) => a.windowKm - b.windowKm || b.p.intervalKm - a.p.intervalKm)[0]!;
  return { name: next.p.name, windowKm: next.windowKm, kmToWindow: next.windowKm - km };
}

describe('situação da preventiva do carro pela conta do cartão', () => {
  const fleet = fleetSituations({ today: TODAY, vehicles: VEHICLES, services: SERVICES });

  it('carro vencido sai como Vencida, com os km além do limite (a conta antiga dizia "faltam km" para a janela seguinte)', () => {
    const km = kmOn(overdue);
    expect(km).toBe(26200);
    // A conta antiga: "próxima Inspeção I em 37.500, faltam 11.300 km", nada de vencida (e ainda pulava a Revisão B de 30.000).
    expect(oldNext(km)).toEqual({ name: 'Inspeção I', windowKm: 37500, kmToWindow: 11300 });
    // A conta do cartão: a Inspeção I de 22.500 venceu em 23.500 e segue sem serviço.
    expect(fleet.get('701')).toMatchObject({ state: 'overdue', band: 'overdue', packageName: 'Inspeção I', windowKm: 22500, limitKm: 23500, kmNow: 26200, kmToWindow: -3700, kmToLimit: -2700, skipped: null });
  });

  it('carro que pulou a janela diz qual foi e continua mostrando a atual', () => {
    expect(oldNext(kmOn(skipped))).toEqual({ name: 'Inspeção I', windowKm: 37500, kmToWindow: 8800 });
    expect(fleet.get('702')).toMatchObject({
      state: 'skipped',
      band: 'opportunity',
      packageName: 'Revisão B',
      windowKm: 30000,
      kmToWindow: 1300,
      kmToLimit: 2300,
      skipped: { packageName: 'Inspeção I', triggerKm: 22500 },
    });
  });

  it('janela atual com serviço: mostra a próxima, sem faixa', () => {
    expect(fleet.get('703')).toMatchObject({ state: 'served', band: null, packageName: 'Revisão B', windowKm: 30000, kmToWindow: 30000 - 23200, limitKm: null, kmToLimit: null, skipped: null });
  });

  it('passou do gatilho dentro da tolerância: não é vencida', () => {
    expect(fleet.get('704')).toMatchObject({ state: 'in-range', band: 'due', packageName: 'Inspeção I', windowKm: 22500, kmToWindow: -400, kmToLimit: 600 });
  });

  it('diz quando a situação foi calculada com o km estimado para hoje, e de quando é a última leitura', () => {
    // Última leitura há 4 dias, com o km ainda dentro do limite (23.400 < 23.500): só vence pelo km estimado de hoje.
    const late = car('705', daily('2026-10-01', '2026-12-18', 15600, 100), 100);
    const sit = fleetSituations({ today: TODAY, vehicles: [late], services: [] }).get('705')!;
    expect(sit).toMatchObject({ state: 'overdue', kmEstimated: true, lastReadingDay: '2026-12-18' });
    expect(sit.kmNow).toBeGreaterThan(late.readings[late.readings.length - 1]!.km);
    // Com leitura de hoje, a conta usa a própria leitura.
    expect(fleetSituations({ today: TODAY, vehicles: [overdue], services: [] }).get('701')).toMatchObject({ kmEstimated: false, lastReadingDay: TODAY });
  });

  it('a Vencida das telas é a da lista Preventivas na tolerância, carro a carro', () => {
    const list = preventiveRangeWindows({ today: TODAY, vehicles: VEHICLES, services: SERVICES });
    const listOverdue = list.filter((w) => w.band === 'overdue').map((w) => w.vehicleId).sort();
    const mine = [...fleet].filter(([, s]) => s.state === 'overdue').map(([id]) => id).sort();
    expect(mine).toEqual(listOverdue);
    for (const w of list) expect(fleet.get(w.vehicleId)).toMatchObject({ band: w.band, windowKm: w.triggerKm, kmToWindow: w.kmToTrigger, kmToLimit: w.kmToLimit, kmNow: w.kmNow });
  });

  it('a conta da frota (uma só) dá o mesmo que a conta carro a carro', () => {
    for (const v of VEHICLES) {
      const core = situationCore({ today: TODAY, months: SITUATION_MONTHS, vehicle: v, services: SERVICES.filter((s) => s.vehicleId === v.id) });
      expect(carSituationOf(core, v.packages, 0)).toEqual(fleet.get(v.id));
    }
  });

  it('carro sem leitura de km fica fora da conta; fora dela vale só o plano à frente do km, sem afirmar situação', () => {
    expect(fleetSituations({ today: TODAY, vehicles: [car('705', [])], services: [] }).size).toBe(0);
    expect(planOnlySituation(PLAN, 26200)).toMatchObject({ state: 'unknown', band: null, packageName: 'Revisão B', windowKm: 30000, kmToWindow: 3800, skipped: null });
    // Km abaixo do primeiro gatilho do pacote: a janela de 7.500 não é pulada.
    expect(planOnlySituation(PLAN, 3000)).toMatchObject({ packageName: 'Inspeção I', windowKm: 7500 });
    expect(planOnlySituation([], 3000)).toBeNull();
  });
});

describe('linha do tempo da Preventiva (SchedulingService.timeline)', () => {
  const pkgRow = (p: BurndownPackage) => ({ ...p, planId: 'plan-1', plan: { technology: 'DIESEL', vehicleModel: null, manufacturer: null } });
  const vehicleRow = (v: BurndownVehicle) => ({ id: v.id, code: v.code, plate: `AAA0A${v.code.slice(-2)}`, technology: 'DIESEL', model: 'O500', manufacturer: null, currentKm: kmOn(v), kmProjection: { projectedKm: kmOn(v), avgDailyKm: 100, isDegraded: false } });
  const prisma = {
    vehicle: { findMany: jest.fn().mockResolvedValue(VEHICLES.map(vehicleRow)) },
    maintenancePackage: { findMany: jest.fn().mockResolvedValue(PLAN.map(pkgRow)) },
    scheduledMaintenance: { findMany: jest.fn().mockResolvedValue([]) },
    vehicleBacklogItem: { groupBy: jest.fn().mockResolvedValue([]) },
  };
  // A carga do cartão, como PreventiveBurndownService.loadCached a devolve.
  const loaded = { vehicles: VEHICLES, services: SERVICES, memo: new Map() };
  const burndown = { loadCached: jest.fn().mockResolvedValue(loaded) };
  const situations = new PreventiveSituationService(burndown as never);
  const service = new SchedulingService(prisma as never, {} as never, {} as never, {} as never, {} as never, situations);

  it('"Janelas vencidas" e a coluna Faltam seguem a conta do cartão', async () => {
    const rows = await service.timeline(NOW);
    const by = new Map(rows.map((r) => [r.vehicleCode, r]));
    // Pela conta antiga esta linha era "Inspeção I aos 37.500 km, faltam 11.300 km", alerta "ok".
    expect(by.get('701')).toMatchObject({ alert: 'overdue', nextPackageId: 'pkg-i', nextPackageName: 'Inspeção I', nextWindowKm: 22500, kmToWindow: -3700 });
    expect(by.get('701')!.preventive).toMatchObject({ state: 'overdue', kmToLimit: -2700 });
    // Pulou a janela: segue com a atual, e a linha diz qual ficou para trás.
    expect(by.get('702')).toMatchObject({ alert: 'ok', nextPackageName: 'Revisão B', nextWindowKm: 30000, kmToWindow: 1300 });
    expect(by.get('702')!.preventive!.skipped).toEqual({ packageName: 'Inspeção I', triggerKm: 22500 });
    expect(by.get('703')).toMatchObject({ alert: 'ok', nextPackageName: 'Revisão B', nextWindowKm: 30000 });
    // Passou do gatilho, dentro da tolerância: vence em breve, não está vencida.
    expect(by.get('704')).toMatchObject({ alert: 'due-soon', nextPackageName: 'Inspeção I', nextWindowKm: 22500, kmToWindow: -400 });
    // O indicador da tela conta as linhas "overdue": fecha com a lista Preventivas na tolerância.
    const list = preventiveRangeWindows({ today: TODAY, vehicles: VEHICLES, services: SERVICES });
    expect(rows.filter((r) => r.alert === 'overdue').length).toBe(list.filter((w) => w.band === 'overdue').length);
  });

  it('janela que já chegou não tem data projetada nem dias negativos', async () => {
    const rows = await service.timeline(NOW);
    const by = new Map(rows.map((r) => [r.vehicleCode, r]));
    // Sem a guarda, a vencida saía com "−37 d" e uma data no passado na coluna "Chega em" (e como data sugerida da parada).
    for (const code of ['701', '704']) {
      expect(by.get(code)!.kmToWindow).toBeLessThan(0);
      expect(by.get(code)).toMatchObject({ daysToWindow: null, projectedWindowDate: null });
    }
    expect(by.get('702')).toMatchObject({ daysToWindow: 13 });
    expect(new Date(by.get('702')!.projectedWindowDate!).getTime()).toBeGreaterThan(NOW.getTime());
  });

  it('a ficha de um carro não espera a carga da frota: lê só o carro e dá a mesma situação', async () => {
    const fleet = await situations.fleet(NOW);
    const one = {
      peekCached: jest.fn().mockReturnValue(null),
      loadCached: jest.fn(),
      load: jest.fn(async (_m: string, _n: Date, _b: number, id: string) => ({ vehicles: VEHICLES.filter((v) => v.id === id), services: SERVICES.filter((s) => s.vehicleId === id), memo: new Map() })),
    };
    const svc = new PreventiveSituationService(one as never);
    for (const v of VEHICLES) expect(await svc.car(v.id, NOW)).toEqual(fleet.get(v.id));
    expect(one.loadCached).not.toHaveBeenCalled();
    expect(one.load).toHaveBeenCalledWith('2026-12', NOW, SITUATION_MONTHS - 1, '701');
    // Com a carga da frota já em memória, sai dela, sem outra leitura.
    const hot = { peekCached: jest.fn().mockReturnValue(Promise.resolve(loaded)), loadCached: jest.fn().mockResolvedValue(loaded), load: jest.fn() };
    expect(await new PreventiveSituationService(hot as never).car('701', NOW)).toEqual(fleet.get('701'));
    expect(hot.load).not.toHaveBeenCalled();
  });

  it('uma conta para a frota: uma carga só, e nenhuma consulta por carro', async () => {
    burndown.loadCached.mockClear();
    prisma.vehicle.findMany.mockClear();
    await service.timeline(NOW);
    await service.timeline(NOW);
    expect(burndown.loadCached).toHaveBeenCalledTimes(2);
    expect(burndown.loadCached).toHaveBeenCalledWith('2026-12', NOW, SITUATION_MONTHS - 1);
    expect(prisma.vehicle.findMany).toHaveBeenCalledTimes(2);
    // A conta da frota é feita uma vez por carga: o segundo pedido devolve o mesmo mapa.
    expect(await situations.fleet(NOW)).toBe(await situations.fleet(NOW));
  });
});
