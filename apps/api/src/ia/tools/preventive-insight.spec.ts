/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON das ferramentas */
import 'reflect-metadata';
import type { PreventiveBurndownQuery, PreventiveRange, PreventiveRangeItem } from '@app/shared';
import { resolveFleetGroup } from '../../dashboard/fleet-group';
import {
  computePreventiveBurndown,
  dayNum,
  dayOf,
  preventiveRangeWindows,
  type BurndownPackage,
  type BurndownService,
  type BurndownVehicle,
} from '../../dashboard/preventive-burndown';
import { nextTrigger } from '../../scheduling/scheduling.service';
import {
  FICHA_GAP_DAYS,
  LIST_DEFAULT,
  MAX_OUT_CHARS,
  adherenceSchema,
  buildPreventiveInsightTools,
  carSchema,
  carSituation,
  coverage,
  fmtKm,
  nextTriggerOf,
  pickList,
  rangeSchema,
  resolveRecorte,
  shown,
  type PreventiveInsightDeps,
} from './preventive-insight';

const NOW = new Date('2026-12-22T15:00:00.000Z'); // 12h em São Paulo
const TODAY = '2026-12-22';

// Plano diesel do IT.MAN-01 (o mesmo de preventive-burndown.spec.ts): I a cada 15.000 a partir de 7.500, A a cada 30.000 a partir de 15.000, B em 30.000.
// Janelas: 7.500 (I), 15.000 (A), 22.500 (I), 30.000 (B), 37.500 (I), 45.000 (A).
const I: BurndownPackage = { id: 'pkg-i', name: 'Inspeção I', intervalKm: 15000, offsetKm: 7500, toleranceKm: 1000, toleranceBelowKm: 2000 };
const A: BurndownPackage = { id: 'pkg-a', name: 'Revisão A', intervalKm: 30000, offsetKm: 15000, toleranceKm: 1000, toleranceBelowKm: 2000 };
const B: BurndownPackage = { id: 'pkg-b', name: 'Revisão B', intervalKm: 120000, offsetKm: 30000, toleranceKm: 1000, toleranceBelowKm: 2000 };

/** Leituras diárias de fromDay a toDay, com km inicial e km por dia. */
function daily(fromDay: string, toDay: string, startKm: number, perDay: number) {
  const out: { day: string; km: number }[] = [];
  for (let n = dayNum(fromDay), k = startKm; n <= dayNum(toDay); n += 1, k += perDay) out.push({ day: dayOf(n), km: k });
  return out;
}

interface Cadastro {
  id: string;
  code: string;
  ccoPrefix: string | null;
  plate: string | null;
  lot: string | null;
  technology: 'DIESEL' | 'EBUS';
  vehicleClass: string | null;
  manufacturer: string | null;
  model: string | null;
  application: string;
  isActive: boolean;
}

function cad(id: string, code: string, over: Partial<Cadastro> = {}): Cadastro {
  return { id, code, ccoPrefix: `81${code}`, plate: `AAA0A${code.slice(-2)}`, lot: 'E8', technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes-Benz', model: 'O500 U-AC', application: 'FROTA', isActive: true, ...over };
}

function bv(c: Cadastro, over: Partial<BurndownVehicle> = {}): BurndownVehicle {
  return { id: c.id, code: c.code, ccoPrefix: c.ccoPrefix, lot: c.lot, status: 'AVAILABLE', packages: [I, A, B], readings: [], avgDailyKm: null, ...over };
}

/** O `where` do Prisma que as ferramentas e o car-ref usam, sobre o cadastro de mentira. */
function matches(v: Cadastro, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries<any>(where)) {
    if (key === 'OR') {
      if (!(cond as any[]).some((w) => matches(v, w))) return false;
    } else if (key === 'AND') {
      if (!(cond as any[]).every((w) => matches(v, w))) return false;
    } else if (cond !== null && typeof cond === 'object' && 'in' in cond) {
      if (!cond.in.includes((v as any)[key])) return false;
    } else if (cond !== null && typeof cond === 'object' && 'equals' in cond) {
      if (String((v as any)[key] ?? '').toUpperCase() !== String(cond.equals).toUpperCase()) return false;
    } else if ((v as any)[key] !== cond) return false;
  }
  return true;
}

interface World {
  cadastro: Cadastro[];
  vehicles: BurndownVehicle[];
  services: BurndownService[];
  lastKmAt?: Date | null;
  lastFichaAt?: Date | null;
  schedules?: any[];
}

/**
 * O PreventiveBurndownService de mentira faz o que o de verdade faz depois da carga: chama as
 * funções puras do cartão (computePreventiveBurndown) e da lista (preventiveRangeWindows), com o
 * recorte resolvido por resolveFleetGroup. O que as ferramentas devolvem tem de fechar com elas.
 */
function deps(w: World) {
  const prisma = {
    vehicle: {
      findMany: jest.fn().mockImplementation((args: any) => Promise.resolve(w.cadastro.filter((v) => matches(v, args?.where)))),
      count: jest.fn().mockImplementation((args: any) => Promise.resolve(w.cadastro.filter((v) => matches(v, args?.where)).length)),
    },
    odometerReading: { aggregate: jest.fn().mockResolvedValue({ _max: { readAt: w.lastKmAt === undefined ? new Date('2026-12-20T12:00:00-03:00') : w.lastKmAt } }) },
    maintenanceRecord: { aggregate: jest.fn().mockResolvedValue({ _max: { openedAt: w.lastFichaAt === undefined ? new Date('2026-12-21T12:00:00-03:00') : w.lastFichaAt } }) },
    scheduledMaintenance: { findMany: jest.fn().mockImplementation((args: any) => Promise.resolve((w.schedules ?? []).filter((s) => s.vehicleId === args.where.vehicleId))) },
  };
  const screenBuild = async (q: PreventiveBurndownQuery) => {
    const group = await resolveFleetGroup(prisma as any, q);
    return computePreventiveBurndown({ month: q.month ?? TODAY.slice(0, 7), fromMonth: q.fromMonth, today: TODAY, vehicles: w.vehicles, services: w.services, package: q.package ?? null, vehicleIds: group ? new Set(group.ids) : null, goal: 90 });
  };
  const screenRange = async (): Promise<PreventiveRange> => {
    const items: PreventiveRangeItem[] = preventiveRangeWindows({ today: TODAY, vehicles: w.vehicles, services: w.services }).map((x) => {
      const c = w.cadastro.find((v) => v.id === x.vehicleId)!;
      return { ...x, vehicleClass: c.vehicleClass, technology: c.technology, vehicleModel: c.model, workOrder: null, event: null, seize: false, seizeInto: null, scope: { tasks: 13, minutes: 320 }, progress: null };
    });
    const counts = { total: items.length, seize: 0, stale: 0, opportunity: 0, due: 0, limit: 0, overdue: 0 };
    for (const it of items) {
      counts[it.band] += 1;
      if (it.kmStale) counts.stale += 1;
    }
    return { asOf: TODAY, pointKm: 500, counts, items };
  };
  const burndown = {
    build: jest.fn().mockImplementation(screenBuild),
    range: jest.fn().mockImplementation(screenRange),
    load: jest.fn().mockImplementation(() => Promise.resolve({ vehicles: w.vehicles, services: w.services })),
  };
  const d: PreventiveInsightDeps = { prisma: prisma as any, burndown, now: () => NOW };
  const tools = buildPreventiveInsightTools(d);
  const run = (name: string, input: Record<string, unknown> = {}) => {
    const t = tools.find((x) => x.name === name)!;
    return t.run(t.schema.parse(input)) as Promise<any>;
  };
  return { prisma, burndown, tools, run, screenBuild, screenRange };
}

// --- Os carros do caso -----------------------------------------------------------------
// Todos saem de 19.000 km em 01/08. Janelas do plano: 22.500 (I, tolerância 20.500 a 23.500) e
// 30.000 (B, tolerância 28.000 a 31.000).

/** Passou do gatilho 22.500 em outubro e seguiu rodando sem serviço: hoje com 26.150 km. */
const cSkipped = cad('v-skip', '759');
const vSkipped = bv(cSkipped, { readings: daily('2026-08-01', '2026-12-20', 19000, 50), avgDailyKm: 50 });
/** O mesmo, rodando mais: já entrou na tolerância da janela de 30.000 (28.000) sem ter feito a de 22.500. */
const cLost = cad('v-lost', '760');
const vLost = bv(cLost, { readings: daily('2026-08-01', '2026-12-20', 19000, 70), avgDailyKm: 70 });
/** Fez a inspeção de 22.500 dentro da tolerância (12/10, com 22.550 km). */
const cDone = cad('v-done', '761');
const vDone = bv(cDone, { readings: daily('2026-08-01', '2026-12-20', 19000, 50), avgDailyKm: 50 });
const sDone: BurndownService = { vehicleId: 'v-done', day: '2026-10-12', source: 'ficha' };
/** Pulou a de 22.500 e fez a de 30.000 adiantada, dentro da tolerância de baixo (10/12, com 28.100 km). */
const cRecovered = cad('v-rec', '762');
const vRecovered = bv(cRecovered, { readings: daily('2026-08-01', '2026-12-20', 19000, 70), avgDailyKm: 70 });
const sRecovered: BurndownService = { vehicleId: 'v-rec', day: '2026-12-10', source: 'os' };
/** Elétrico de outro lote, carro novo: ainda não chegou à tolerância da primeira janela (7.500, que começa em 5.500). */
const cFar = cad('v-far', '015', { ccoPrefix: '80015', lot: 'AR9', technology: 'EBUS', vehicleClass: 'EPADRON_13M', manufacturer: 'Scania', model: 'e-Bus' });
const vFar = bv(cFar, { readings: daily('2026-08-01', '2026-12-20', 3000, 5), avgDailyKm: 5 });

const world = (): World => ({
  cadastro: [cSkipped, cLost, cDone, cRecovered, cFar],
  vehicles: [vSkipped, vLost, vDone, vRecovered, vFar],
  services: [sDone, sRecovered],
});

describe('preventive-insight: o carro que pulou a preventiva', () => {
  it('reproduz o erro da conta antiga: o próximo gatilho acima do km diz "faltam km" para carro vencido', () => {
    // A ficha do carro e o raio-x usam nextPackageFor: o menor gatilho ACIMA do km atual.
    const kmNow = 26150;
    const old = Math.min(nextTrigger(kmNow, I), nextTrigger(kmNow, A), nextTrigger(kmNow, B)) - kmNow;
    expect(old).toBe(3850); // "próxima preventiva em 3.850 km": sempre positivo, nunca vencida
    // Com o km abaixo do primeiro gatilho do pacote, nextTrigger devolve esse gatilho (B: 30.000; antes pulava para 150.000).
    expect(nextTrigger(kmNow, B)).toBe(30000);
    expect(nextTriggerOf(B, kmNow)).toBe(30000);
    expect(nextTriggerOf(I, kmNow)).toBe(37500);
    expect(nextTriggerOf(I, 22500)).toBe(37500);
    expect(nextTriggerOf(I, 3000)).toBe(7500);
    // A tela Preventivas na tolerância, para o mesmo carro: Vencida.
    const screen = preventiveRangeWindows({ today: TODAY, vehicles: [vSkipped], services: [] })[0]!;
    expect(screen).toMatchObject({ band: 'overdue', triggerKm: 22500, upperKm: 23500, kmNow, kmToLimit: -2650 });
  });

  it('VENCIDA: passou do limite da tolerância sem serviço, com a mesma faixa e os mesmos km da tela', async () => {
    const d = deps(world());
    const out = await d.run('preventiva_carro', { carro: '81759' });
    // Um carro lê só os dados dele: a carga e a lista vão com o id do carro, nunca a frota inteira.
    expect(d.burndown.load).toHaveBeenCalledWith('2026-12', expect.any(Date), 5, 'v-skip');
    expect(d.burndown.range).toHaveBeenCalledWith(expect.any(Date), 'v-skip');
    const row = (await d.screenRange()).items.find((x) => x.vehicleId === 'v-skip')!;
    expect(out).toMatchObject({ encontrado: true, carro: '81759', situacao: 'VENCIDA', emDia: false, vencida: true, kmDoCarroHoje: 26150, ultimaLeituraDeKmEm: '20/12/2026' });
    expect(out.janelaAtual).toMatchObject({ faixa: 'Vencida', pacote: 'Inspeção I', gatilhoKm: row.triggerKm, limiteDaToleranciaKm: row.upperKm, passouDoGatilhoKm: -row.kmToTrigger, passouDoLimiteKm: -row.kmToLimit });
    expect(out.janelaAtual.passouDoLimiteKm).toBe(2650);
    expect(out.resumo).toContain('VENCIDA');
    expect(out.resumo).toContain('2.650 km além do limite');
    expect(out.ultimaPreventivaExecutada).toBeNull();
    // A janela aparece como Atrasada (a palavra do cartão), e o próximo gatilho vem com o aviso de que não responde "em dia".
    expect(out.janelas).toEqual([expect.objectContaining({ gatilhoKm: 22500, situacao: 'Atrasada', passouDoLimiteKm: 2650 })]);
    expect(out.proximoGatilhoDeCadaPacote[0]).toMatchObject({ pacote: 'Revisão B', proximoGatilhoKm: 30000, faltamKm: 3850 });
    expect(out.proximoGatilhoNota).toContain('NÃO diz se a janela anterior foi cumprida');
    expect(typeof out.servicosQueFechamJanela).toBe('string');
  });

  it('JANELA_ANTERIOR_SEM_SERVICO: já na faixa da janela seguinte, a anterior ficou sem serviço', async () => {
    const d = deps(world());
    const out = await d.run('preventiva_carro', { carro: '760' });
    expect(out).toMatchObject({ carro: '81760', situacao: 'JANELA_ANTERIOR_SEM_SERVICO', emDia: false, vencida: false });
    // Na lista da tolerância ele aparece só como "Próximo ao prazo" da janela de 30.000: é o que a tela mostra.
    expect(out.janelaAtual).toMatchObject({ faixa: 'Próximo ao prazo', pacote: 'Revisão B', gatilhoKm: 30000, faltamParaOGatilhoKm: 990 });
    expect(out.janelasPuladas).toEqual([expect.objectContaining({ pacote: 'Inspeção I', gatilhoKm: 22500, situacao: 'Atrasada', janelaPerdida: expect.any(String) })]);
    expect(out.resumo).toContain('pulou a preventiva Inspeção I do gatilho 22.500 km');
    expect(out.contagem).toMatchObject({ janelasPerdidas: 1, atrasadas: 0 });
  });

  it('JANELA_ATUAL_COM_SERVICO: serviço casado com a janela, com data, km e origem', async () => {
    const d = deps(world());
    const out = await d.run('preventiva_carro', { carro: 'AAA0A61' }); // pela placa
    expect(out).toMatchObject({ carro: '81761', situacao: 'JANELA_ATUAL_COM_SERVICO', emDia: true, vencida: false });
    expect(out.janelaAtual).toMatchObject({ gatilhoKm: 22500, comServico: true });
    expect(out.ultimaPreventivaExecutada).toEqual({ em: '12/10/2026', comKm: 22550, pacote: 'Inspeção I', gatilhoKm: 22500, origem: 'ficha de preventiva', noPrazo: true });
    expect(out.resumo).toContain('feito em 12/10/2026');
    expect(out.servicosQueFechamJanela).toMatchObject({ total: 1, itens: ['12/10/2026 (ficha de preventiva)'] });
    expect(out.ressalva).toBeUndefined();
  });

  it('pulou uma e fez a seguinte: em dia, com a ressalva da janela perdida', async () => {
    const d = deps(world());
    const out = await d.run('preventiva_carro', { carro: '81762' });
    expect(out).toMatchObject({ situacao: 'JANELA_ATUAL_COM_SERVICO', emDia: true });
    expect(out.janelasPuladas).toBeUndefined();
    expect(out.ressalva).toContain('1 janela ficou sem serviço');
    expect(out.contagem.janelasPerdidas).toBe(1);
    expect(out.servicosQueFechamJanela.itens).toEqual(['10/12/2026 (OS do sistema)']);
  });

  it('serviço feito fora da tolerância não fecha janela: a ferramenta mostra o serviço e diz que não casou', () => {
    // 81760 com uma ficha em 20/11, com 26.700 km: passou do limite da janela de 22.500 e ainda não chegou à tolerância da seguinte (28.000), então casa com ela, com atraso.
    const late = carSituation({ today: TODAY, months: 6, vehicle: vLost, services: [{ vehicleId: 'v-lost', day: '2026-11-20', source: 'ficha' }], row: null });
    expect(late).toMatchObject({ situacao: 'NA_TOLERANCIA_SEM_SERVICO', emDia: true });
    expect(late.janelas[0]).toMatchObject({ gatilhoKm: 22500, situacao: 'Executada com atraso', executadaEm: '20/11/2026' });
    expect(late.servicosSemJanela).toBeUndefined();
    // Duas fichas: a primeira fecha a janela de 22.500 (com atraso); a segunda, 5 dias depois, com 27.050 km, fica entre as tolerâncias e não fecha a de 30.000.
    const two = carSituation({
      today: TODAY,
      months: 6,
      vehicle: vLost,
      services: [
        { vehicleId: 'v-lost', day: '2026-11-20', source: 'ficha' },
        { vehicleId: 'v-lost', day: '2026-11-25', source: 'ficha' },
      ],
    });
    expect(two.situacao).toBe('NA_TOLERANCIA_SEM_SERVICO');
    expect(two.janelaAtual).toMatchObject({ gatilhoKm: 30000, faixa: 'Próximo ao prazo' });
    expect(two.servicosSemJanela?.itens).toEqual(['25/11/2026 (ficha de preventiva)']);
  });

  it('as janelas do carro são as do cartão: a conta de um carro fecha com a da frota', async () => {
    const w = world();
    const fleet = computePreventiveBurndown({ month: '2026-12', fromMonth: '2026-07', today: TODAY, vehicles: w.vehicles, services: w.services });
    for (const v of w.vehicles) {
      const alone = carSituation({ today: TODAY, months: 6, vehicle: v, services: w.services.filter((s) => s.vehicleId === v.id) });
      const mine = fleet.items.filter((x) => x.vehicleId === v.id).sort((a, b) => a.triggerKm - b.triggerKm);
      expect(alone.janelas.map((j: any) => j.gatilhoKm)).toEqual(mine.map((x) => x.triggerKm));
      // E a faixa é a da lista da tolerância calculada com a frota inteira.
      const row = preventiveRangeWindows({ today: TODAY, vehicles: w.vehicles, services: w.services }).find((x) => x.vehicleId === v.id);
      expect(alone.vencida).toBe(row?.band === 'overdue');
    }
  });

  it('antes da tolerância, sem plano, gatilho anterior ao histórico e carro fora da frota: nunca "em dia" inventado', async () => {
    const far = carSituation({ today: TODAY, months: 6, vehicle: vFar, services: [] });
    expect(far).toMatchObject({ situacao: 'ANTES_DA_TOLERANCIA', emDia: true, janelaAtual: null });
    expect(far.resumo).toContain('gatilho 7.500 km');

    const noPlan = carSituation({ today: TODAY, months: 6, vehicle: { ...vFar, packages: [] }, services: [] });
    expect(noPlan).toMatchObject({ situacao: 'SEM_DADO', emDia: null });

    const noKm = carSituation({ today: TODAY, months: 6, vehicle: { ...vFar, readings: [] }, services: [] });
    expect(noKm).toMatchObject({ situacao: 'SEM_DADO', emDia: null, kmDoCarroHoje: null });

    // A primeira leitura carregada já está além do gatilho 22.500: a tela cala, a ferramenta diz que não dá para afirmar.
    const born = carSituation({ today: TODAY, months: 6, vehicle: bv(cSkipped, { readings: daily('2026-12-01', '2026-12-20', 24000, 10), avgDailyKm: 10 }), services: [] });
    expect(born).toMatchObject({ situacao: 'SEM_DADO', emDia: null, vencida: false });
    expect(born.resumo).toContain('não consegue afirmar');

    const w = world();
    w.cadastro.push(cad('v-tow', '900', { ccoPrefix: null, application: 'APOIO' }));
    const out = await deps(w).run('preventiva_carro', { carro: '900' });
    expect(out).toMatchObject({ encontrado: true, carro: '900', situacao: 'SEM_DADO', emDia: null });
  });

  it('carro que não existe: "não encontrado", nunca uma resposta vazia', async () => {
    const d = deps(world());
    const out = await d.run('preventiva_carro', { carro: '99999' });
    expect(out.encontrado).toBe(false);
    expect(out.erro).toContain('não encontrado');
    expect(d.burndown.load).not.toHaveBeenCalled();
  });

  it('traz a parada programada do carro', async () => {
    const w = world();
    w.schedules = [{ id: 's1', vehicleId: 'v-skip', status: 'CONFIRMED', plannedDate: new Date('2026-12-28T12:00:00-03:00'), projectedDate: new Date('2026-12-28T12:00:00-03:00'), package: { name: 'Inspeção I' } }];
    const out = await deps(w).run('preventiva_carro', { carro: '81759' });
    expect(out.paradaProgramada).toEqual({ situacao: 'Confirmada', pacote: 'Inspeção I', data: '28/12/2026' });
    expect(out.janelas[0].parada).toBe('parada confirmada');
  });
});

describe('preventive-insight: Preventivas na tolerância', () => {
  it('os contadores e as faixas são os da tela, com a cobertura e o total da lista', async () => {
    const d = deps(world());
    const screen = await d.screenRange();
    const out = await d.run('preventivas_na_tolerancia');
    expect(out.contaDeHoje).toBe('22/12/2026');
    expect(out.cobertura).toMatchObject({ kmLidoAte: '20/12/2026', ultimaFichaDePreventivaEm: '21/12/2026' });
    expect(out.cobertura.avisoDasFichas).toBeUndefined();
    expect(out.recorte).toBe('frota inteira');
    expect(out.contadores).toMatchObject({
      carrosNaTolerancia: screen.counts.total,
      'Próximo ao prazo': screen.counts.opportunity,
      'Dentro do prazo': screen.counts.due,
      'Próximo do limite': screen.counts.limit,
      Vencida: screen.counts.overdue,
      semLeituraDeKmRecente: screen.counts.stale,
    });
    // Vencida: só o que passou do limite sem serviço (o 81759). O 81760 pulou a janela, mas hoje está "Próximo ao prazo" da seguinte.
    expect(out.contadores).toMatchObject({ carrosNaTolerancia: 2, Vencida: 1, 'Próximo ao prazo': 1 });
    expect(out.lista).toMatchObject({ total: 2, mostrando: 'todos (2)' });
    expect(out.lista.itens.map((x: any) => [x.carro, x.faixa])).toEqual([
      ['81759', 'Vencida'],
      ['81760', 'Próximo ao prazo'],
    ]);
    expect(out.lista.itens[0]).toMatchObject({ kmDoCarroHoje: 26150, ultimaLeituraDeKmEm: '20/12/2026', parada: 'sem parada programada', tamanho: '13 tarefas · ~5,3 h' });
  });

  it('filtra por faixa e corta a lista dizendo o total', async () => {
    const w = world();
    // Mais 30 carros vencidos, iguais ao 81759.
    for (let n = 0; n < 30; n += 1) {
      const c = cad(`x${n}`, String(100 + n));
      w.cadastro.push(c);
      w.vehicles.push(bv(c, { readings: vSkipped.readings, avgDailyKm: 50 }));
    }
    const d = deps(w);
    const out = await d.run('preventivas_na_tolerancia', { faixa: 'vencida', limite: 5 });
    expect(out.contadores.Vencida).toBe(31);
    expect(out.lista).toMatchObject({ filtro: 'faixa Vencida', total: 31, mostrando: 'mostrando 5 de 31' });
    expect(out.lista.itens).toHaveLength(5);
    expect(out.lista.itens.every((x: any) => x.faixa === 'Vencida')).toBe(true);
    // Sem limite pedido, o padrão também diz o total.
    const dflt = await d.run('preventivas_na_tolerancia');
    expect(dflt.lista.mostrando).toBe(`mostrando ${LIST_DEFAULT} de 32`);
  });

  it('a saída cabe no chat: a lista encolhe e avisa', async () => {
    const w = world();
    for (let n = 0; n < 90; n += 1) {
      const c = cad(`x${n}`, String(100 + n));
      w.cadastro.push(c);
      w.vehicles.push(bv(c, { readings: vSkipped.readings, avgDailyKm: 50 }));
    }
    const out = await deps(w).run('preventivas_na_tolerancia', { limite: 80 });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_OUT_CHARS + 400);
    expect(out.listasReduzidas).toContain('pedido: 80');
    expect(out.lista.total).toBe(92);
    expect(out.contadores.Vencida).toBe(91);
  });

  it('recorte por tecnologia, lote, classe e modelo pela mesma função dos cartões; valor inexistente devolve as opções', async () => {
    const d = deps(world());
    const diesel = await d.run('preventivas_na_tolerancia', { tecnologia: 'diesel', lote: '81', classe: 'padron', modelo: 'o500' });
    expect(diesel.recorte).toEqual({ frota: 'E8 · Diesel · Padron 13M · Mercedes-Benz O500 U-AC', carrosNoRecorte: 4 });
    expect(diesel.contadores.carrosNaTolerancia).toBe(2);
    const ebus = await d.run('preventivas_na_tolerancia', { tecnologia: 'eletrico' });
    expect(ebus.recorte).toEqual({ frota: 'Elétrico', carrosNoRecorte: 1 });
    expect(ebus.contadores).toMatchObject({ carrosNaTolerancia: 0, Vencida: 0 });
    expect(ebus.contadoresDaFrotaInteira).toMatchObject({ carrosNaTolerancia: 2, Vencida: 1 });
    expect(ebus.lista).toMatchObject({ total: 0, mostrando: 'todos (0)' });

    const bad = await d.run('preventivas_na_tolerancia', { classe: 'biarticulado' });
    expect(bad).toMatchObject({ encontrado: false, opcoes: ['Padron 13M', 'ePadron 13M'] });
    expect(d.burndown.range).toHaveBeenCalledTimes(2);

    expect(await resolveRecorte(d.prisma as any, { lote: 'AR9' })).toMatchObject({ ok: true, group: { lots: ['AR9'] }, carros: 1 });
    expect(await resolveRecorte(d.prisma as any, { lote: 'X1' })).toMatchObject({ ok: false, opcoes: ['AR9', 'E8'] });
    expect(await resolveRecorte(d.prisma as any, { modelo: 'volvo' })).toMatchObject({ ok: false });
    expect(await resolveRecorte(d.prisma as any, {})).toMatchObject({ ok: true, group: null, ids: null, texto: 'frota inteira' });
  });
});

describe('preventive-insight: aderência com a lista de carros', () => {
  it('os números são os do cartão do mês', async () => {
    const d = deps(world());
    const card = await d.screenBuild({ month: '2026-10' });
    const out = await d.run('preventivas_aderencia', { mes: '2026-10' });
    expect(d.burndown.build).toHaveBeenCalledWith({ month: '2026-10' }, NOW);
    expect(out.periodo).toMatchObject({ texto: 'out/2026', de: '01/10/2026', ate: '31/10/2026', contaValeAte: '31/10/2026', fechado: true });
    expect(out.numeros).toEqual({
      planejadas: card.kpis.planned,
      executadas: card.kpis.executed,
      executadasNoPrazo: card.kpis.executedOnTime,
      executadasComAtraso: card.kpis.executedLate,
      atrasadas: card.kpis.overdue,
      aVencer: card.kpis.pending,
    });
    // Outubro: 81759 e 81761 alcançam 22.500 em 10/10; só o 81761 fez. (81760 e 81762 alcançaram em setembro.)
    expect(out.numeros).toMatchObject({ planejadas: 2, executadas: 1, atrasadas: 1 });
    expect(out.aderencia).toMatchObject({ valor: card.kpis.adherenceToDate, meta: 90, situacaoDaMeta: 'abaixo da meta' });
    expect(out.aderencia.valor).toBe(50);
    expect(out.executadasPorOrigem).toEqual({ fichaDePreventiva: 1, osDoSistema: 0 });
    expect(out.herdadas).toMatchObject({ total: card.kpis.carried, emAberto: card.kpis.carriedOpen });
    expect(out.venceDeHojeA7Dias).toBeNull();
    // A lista padrão é a das atrasadas, com o total e a palavra do cartão.
    expect(out.lista).toMatchObject({ total: 1, mostrando: 'todos (1)' });
    expect(out.lista.itens[0]).toMatchObject({ carro: '81759', pacote: 'Inspeção I', gatilhoKm: 22500, venceEm: '10/10/2026', situacao: 'Atrasada', passouDoLimiteKm: 2650, parada: 'sem parada programada' });
    expect(out.atrasadas).toMatchObject({ total: 1, passaramDoLimiteDaTolerancia: 1, aindaDentroDaTolerancia: 0, janelasPerdidas: 0, semParadaProgramada: 1, porPacote: [{ pacote: 'Inspeção I', janelas: 1 }] });
    expect(JSON.stringify(out)).not.toMatch(/estourad|On-Condition|fora da rua/i);
  });

  it('período de vários meses e recorte: a mesma consulta do cartão, com as listas pedidas', async () => {
    const d = deps(world());
    const out = await d.run('preventivas_aderencia', { mes: '2026-12', deMes: '2026-09', tecnologia: 'diesel', lista: 'todas' });
    expect(d.burndown.build).toHaveBeenCalledWith({ month: '2026-12', fromMonth: '2026-09', technologies: ['DIESEL'] }, NOW);
    const card = await d.screenBuild({ month: '2026-12', fromMonth: '2026-09', technologies: ['DIESEL'] });
    expect(out.periodo.texto).toBe('set/2026 a dez/2026');
    expect(out.periodo.variosMeses).toContain('4 meses');
    expect(out.recorte).toEqual({ frota: 'Diesel', carrosNoRecorte: 4 });
    expect(out.aderencia.ateHoje).toBe(card.kpis.adherenceToDate);
    expect(out.numeros.planejadas).toBe(card.kpis.planned);
    expect(out.porMes.map((m: any) => m.mes)).toEqual(['set/2026', 'out/2026', 'nov/2026', 'dez/2026']);
    expect(out.porMes.map((m: any) => m.planejadas)).toEqual(card.history.map((h) => h.planned));
    expect(out.porMes[3].emCurso).toBe(true);
    expect(out.lista.total).toBe(card.items.length);
    // As janelas perdidas (81760 e 81762) vêm marcadas, e separadas das que só passaram do limite.
    expect(out.atrasadas).toMatchObject({ total: card.kpis.overdue, janelasPerdidas: 2, passaramDoLimiteDaTolerancia: 1 });
    const lost = out.lista.itens.find((x: any) => x.carro === '81760');
    expect(lost).toMatchObject({ situacao: 'Atrasada', janelaPerdida: expect.any(String) });

    const done = await d.run('preventivas_aderencia', { mes: '2026-12', deMes: '2026-09', lista: 'executadas' });
    expect(done.lista.itens).toEqual([expect.objectContaining({ carro: '81761', situacao: 'Executada no prazo', executadaEm: '12/10/2026', executadaComKm: 22550, origem: 'ficha de preventiva' })]);
  });

  it('herdadas: as do primeiro mês do período, em lista própria e fora da aderência', async () => {
    const d = deps(world());
    const card = await d.screenBuild({ month: '2026-12' });
    const out = await d.run('preventivas_aderencia', { mes: '2026-12', lista: 'herdadas_em_aberto' });
    expect(out.herdadas).toMatchObject({ total: card.kpis.carried, executadasNoPeriodo: card.kpis.carriedExecuted, emAberto: card.kpis.carriedOpen });
    // 81759, 81760 e 81762 chegam a dezembro devendo a janela de 22.500 (os dois últimos só entram na faixa da seguinte em 08/12).
    expect(out.lista.total).toBe(3);
    expect(out.lista.total).toBe(card.items.filter((x) => x.carried && x.status === 'overdue').length);
    expect(out.lista.itens.every((x: any) => x.herdada === true && x.situacao === 'Atrasada')).toBe(true);
    expect(out.lista.itens.map((x: any) => x.carro)).toContain('81759');
    expect(pickList(card, 'herdadas').length).toBe(card.kpis.carried);
    expect(pickList(card, 'proximos_7_dias')).toBe(card.upcoming);
  });

  it('período sem janela: "Sem dados para este período", nunca aderência zero', async () => {
    const d = deps(world());
    const out = await d.run('preventivas_aderencia', { mes: '2026-12', tecnologia: 'eletrico' });
    expect(out.semDados).toContain('Sem dados para este período');
    expect(out.semDados).toContain('Km atualizado até 20/12/2026.');
    expect(out.aderencia.ateHoje).toBeNull();
    expect(out.aderencia.situacaoDaMeta).toBeNull();
    expect(out.lista).toMatchObject({ total: 0 });
  });

  it('avisa o período encurtado, o pacote inexistente e a ordem errada dos meses', async () => {
    const d = deps(world());
    const long = await d.run('preventivas_aderencia', { mes: '2026-12', deMes: '2023-01' });
    expect(long.periodo.aviso).toContain('no máximo 24 meses');
    expect(long.periodo.texto).toBe('jan/2025 a dez/2026');
    const pkg = await d.run('preventivas_aderencia', { mes: '2026-10', pacote: 'Revisão Z' });
    expect(pkg).toMatchObject({ encontrado: false, opcoes: ['Inspeção I'] });
    const inverted = await d.run('preventivas_aderencia', { mes: '2026-10', deMes: '2026-12' });
    expect(inverted.encontrado).toBe(false);
  });
});

describe('preventive-insight: cobertura, texto e declaração', () => {
  it('diz até que dia há km e ficha, e avisa quando as fichas estão atrasadas', async () => {
    const d = deps({ ...world(), lastKmAt: new Date('2026-12-19T23:30:00-03:00'), lastFichaAt: new Date('2026-12-09T10:00:00-03:00') });
    const cov = await coverage(d.prisma as any, NOW);
    expect(cov).toMatchObject({ kmLidoAte: '19/12/2026', ultimaFichaDePreventivaEm: '09/12/2026' });
    expect(cov.avisoDasFichas).toContain('13 dias antes de hoje');
    expect(FICHA_GAP_DAYS).toBe(3);
    const none = await coverage(deps({ ...world(), lastKmAt: null, lastFichaAt: null }).prisma as any, NOW);
    expect(none).toMatchObject({ kmLidoAte: null, ultimaFichaDePreventivaEm: null });
  });

  it('formata km e lista cortada', () => {
    expect(fmtKm(322500)).toBe('322.500');
    expect(fmtKm(950)).toBe('950');
    expect(shown([1, 2, 3], 2)).toEqual({ total: 3, mostrando: 'mostrando 2 de 3', itens: [1, 2], proximos: 'para ver os seguintes, repita a consulta com aPartirDe = 3' });
    // A partir do terceiro: a lista segue de onde parou.
    expect(shown([1, 2, 3], 2, 3)).toEqual({ total: 3, mostrando: 'mostrando 1 de 3 (do 3º ao 3º)', itens: [3] });
    expect(shown([1], 5)).toEqual({ total: 1, mostrando: 'todos (1)', itens: [1] });
  });

  it('declara as três ferramentas com schema em português e entrada validada', () => {
    const { tools } = deps(world());
    expect(tools.map((t) => t.name)).toEqual(['preventivas_na_tolerancia', 'preventivas_aderencia', 'preventiva_carro']);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(200);
      expect(t.description).not.toMatch(/estourad|On-Condition|fora da rua/i);
      expect((t.inputSchema as any).additionalProperties).toBe(false);
    }
    expect(tools[0]!.description).toContain('Próximo ao prazo, Dentro do prazo, Próximo do limite, Vencida');
    expect(rangeSchema.safeParse({ faixa: 'vencida', tecnologia: 'eletrico', limite: 10 }).success).toBe(true);
    expect(rangeSchema.safeParse({ faixa: 'atrasada' }).success).toBe(false);
    expect(adherenceSchema.safeParse({ mes: '2026-13' }).success).toBe(false);
    expect(adherenceSchema.safeParse({ mes: '2026-12', deMes: '2026-01', lista: 'herdadas_em_aberto' }).success).toBe(true);
    expect(carSchema.safeParse({}).success).toBe(false);
    // Acima do máximo vale o máximo (não é erro de entrada).
    expect(carSchema.parse({ carro: '81759', meses: 99 }).meses).toBe(12);
    expect(rangeSchema.parse({ limite: 500 }).limite).toBe(80);
    expect(tools[0]!.label({ faixa: 'vencida' })).toBe('Preventivas na tolerância · Vencida');
    expect(tools[1]!.label({ mes: '2026-12', deMes: '2026-10' })).toBe('Aderência das preventivas · out/2026 a dez/2026');
    expect(tools[2]!.label({ carro: '81759' })).toBe('Preventiva do carro 81759');
  });
});
