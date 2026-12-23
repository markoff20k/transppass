import type { PreventiveBurndown, PreventiveBurndownItem, PreventiveBurndownSlice } from '@app/shared';
import { burndownDayFacts, burndownFacts } from './preventive-facts';

function item(over: Partial<PreventiveBurndownItem> = {}): PreventiveBurndownItem {
  return {
    vehicleId: 'v1',
    vehicleCode: '001',
    ccoPrefix: '80001',
    vehicleStatus: null,
    packageId: 'pkg-i',
    packageName: 'Inspeção I',
    triggerKm: 7500,
    limitKm: 8500,
    dueDate: '2026-12-02',
    status: 'overdue',
    executedAt: null,
    executedKm: null,
    source: null,
    carried: false,
    executedAfterClose: false,
    kmPastLimit: null,
    superseded: false,
    scheduleId: null,
    scheduleStatus: null,
    ...over,
  };
}

/** Recorte por lote ou pacote: planejadas, executadas, vencidas, as que já venceram e, delas, as feitas. */
function slice(key: string, planned: number, executed: number, overdue: number, dueToDate: number, executedToDate: number, adherence: number | null): PreventiveBurndownSlice {
  return { key, planned, executed, overdue, dueToDate, executedToDate, adherence };
}

/** Dezembro em curso, visto no dia 10: 40 planejadas, 20 já venceram, 16 delas feitas (80%). */
function burndown(over: Partial<Omit<PreventiveBurndown, 'kpis'>> & { kpis?: Partial<PreventiveBurndown['kpis']> } = {}): PreventiveBurndown {
  const { kpis, ...rest } = over;
  return {
    month: '2026-12',
    fromMonth: '2026-12',
    range: false,
    from: '2026-12-01',
    to: '2026-12-31',
    asOf: '2026-12-10',
    closed: false,
    filter: { lot: null, package: null, group: null },
    goal: 90,
    kpis: {
      planned: 40,
      executed: 18,
      executedOnTime: 15,
      executedLate: 3,
      overdue: 4,
      pending: 18,
      adherence: 45,
      onTimeRate: 37.5,
      dueToDate: 20,
      executedToDate: 16,
      adherenceToDate: 80,
      onTimeRateToDate: 70,
      carried: 5,
      carriedExecuted: 2,
      carriedOpen: 3,
      upcoming: 6,
      ...kpis,
    },
    series: [],
    items: [],
    upcoming: [],
    packages: ['Inspeção I', 'Revisão A'],
    breakdown: {
      lots: [slice('80', 25, 12, 3, 12, 9, 75), slice('81', 15, 6, 1, 8, 7, 87.5)],
      packages: [],
    },
    history: [
      { month: '2026-11', planned: 38, executed: 35, overdue: 3, adherence: 92.1, partial: false },
      { month: '2026-12', planned: 40, executed: 18, overdue: 4, adherence: 80, partial: true },
    ],
    ...rest,
  };
}

describe('burndownFacts', () => {
  it('mês em curso: aderência até hoje com o denominador, meta, herdadas à parte e os próximos 7 dias', () => {
    const f = burndownFacts(burndown());
    expect(f).toMatchObject({
      mes: '2026-12',
      fechado: false,
      ate: '2026-12-10',
      aderenciaAteHoje: 80,
      meta: 90,
      situacaoDaMeta: 'perto da meta',
      planejadas: 40,
      executadas: 18,
      atrasadas: 4,
      aVencer: 18,
      jaVenceram: 20,
      executadasDasQueJaVenceram: 16,
      herdadas: { mes: 'dezembro', total: 5, feitas: 2, emAberto: 3, texto: 'em dezembro, 3 seguem em aberto das 5 herdadas de meses anteriores' },
      proximos7dias: 6,
    });
    expect(f).not.toHaveProperty('aderencia');
    expect(f).not.toHaveProperty('recorte');
    expect(f.lotes).toEqual([
      { lote: 'AR9', aderencia: 75, planejadas: 25, executadas: 12 },
      { lote: 'E8', aderencia: 87.5, planejadas: 15, executadas: 6 },
    ]);
    expect(f.evolucao).toEqual([
      { mes: '2026-11', aderencia: 92.1 },
      { mes: '2026-12', aderencia: 80, emCurso: true },
    ]);
  });

  it('mês fechado: a aderência é a do mês inteiro, sem "até hoje" nem próximos dias', () => {
    const f = burndownFacts(burndown({ month: '2026-11', asOf: '2026-11-30', closed: true, kpis: { adherence: 92.1, adherenceToDate: 92.1, upcoming: 0 } }));
    expect(f.fechado).toBe(true);
    expect(f.aderencia).toBe(92.1);
    expect(f.situacaoDaMeta).toBe('na meta');
    expect(f.proximos7dias).toBeNull();
    expect(f).not.toHaveProperty('aderenciaAteHoje');
    expect(f).not.toHaveProperty('jaVenceram');
  });

  it.each([
    [90, 'na meta'],
    [80, 'perto da meta'],
    [79.9, 'abaixo da meta'],
    [null, null],
  ])('situação da meta de 90%%: aderência %s → %s', (adherenceToDate, expected) => {
    expect(burndownFacts(burndown({ kpis: { adherenceToDate } })).situacaoDaMeta).toBe(expected);
  });

  it('a meta que vale é a do cartão, não a padrão', () => {
    expect(burndownFacts(burndown({ goal: 75 })).situacaoDaMeta).toBe('na meta');
  });

  it('piores pacotes: os 3 de menor aderência, só com 3 janelas já vencidas ou mais, cada um com a sua base', () => {
    const f = burndownFacts(
      burndown({
        breakdown: {
          lots: [],
          packages: [
            slice('Inspeção I', 20, 18, 2, 20, 18, 90),
            slice('Revisão A', 12, 5, 5, 10, 5, 50),
            slice('Revisão B', 2, 0, 2, 2, 0, 0),
            slice('Revisão C', 4, 3, 1, 4, 3, 75),
            slice('Revisão D', 3, 0, 0, 0, 0, null),
            slice('Revisão E', 5, 3, 2, 5, 3, 60),
          ],
        },
      }),
    );
    expect(f.pioresPacotes).toEqual([
      { pacote: 'Revisão A', aderencia: 50, planejadas: 12, executadas: 5, jaVenceram: 10, executadasDasQueJaVenceram: 5 },
      { pacote: 'Revisão E', aderencia: 60, planejadas: 5, executadas: 3, jaVenceram: 5, executadasDasQueJaVenceram: 3 },
      { pacote: 'Revisão C', aderencia: 75, planejadas: 4, executadas: 3, jaVenceram: 4, executadasDasQueJaVenceram: 3 },
    ]);
  });

  it('piores pacotes no começo do mês: pacote com 3 planejadas e 1 só vencida fica fora do ranking', () => {
    const f = burndownFacts(
      burndown({
        asOf: '2026-12-03',
        breakdown: {
          lots: [],
          packages: [
            // 0% sobre uma janela só: não diz nada do pacote.
            slice('Revisão A', 3, 0, 1, 1, 0, 0),
            slice('Revisão B', 9, 1, 1, 2, 1, 50),
            slice('Inspeção I', 20, 3, 1, 4, 3, 75),
          ],
        },
      }),
    );
    expect(f.pioresPacotes).toEqual([{ pacote: 'Inspeção I', aderencia: 75, planejadas: 20, executadas: 3, jaVenceram: 4, executadasDasQueJaVenceram: 3 }]);
  });

  it('piores pacotes em mês fechado: todas as planejadas já venceram, sem "já venceram" à parte; no empate vem o de mais janelas', () => {
    const f = burndownFacts(
      burndown({
        month: '2026-11',
        asOf: '2026-11-30',
        closed: true,
        breakdown: {
          lots: [],
          packages: [slice('Revisão A', 3, 2, 1, 3, 2, 66.7), slice('Revisão B', 2, 0, 2, 2, 0, 0), slice('Revisão C', 6, 4, 2, 6, 4, 66.7)],
        },
      }),
    );
    expect(f.pioresPacotes).toEqual([
      { pacote: 'Revisão C', aderencia: 66.7, planejadas: 6, executadas: 4 },
      { pacote: 'Revisão A', aderencia: 66.7, planejadas: 3, executadas: 2 },
    ]);
  });

  it('carros mais além do limite: até 5 vencidas ainda executáveis, do maior km para o menor', () => {
    const f = burndownFacts(
      burndown({
        items: [
          item({ vehicleCode: '010', ccoPrefix: '80010', kmPastLimit: 1200.4 }),
          item({ vehicleCode: '020', ccoPrefix: '80020', kmPastLimit: 4800, carried: true, packageName: 'Revisão A' }),
          item({ vehicleCode: '030', ccoPrefix: '80030', kmPastLimit: 9000, superseded: true }),
          item({ vehicleCode: '040', ccoPrefix: '80040', kmPastLimit: -300 }),
          item({ vehicleCode: '050', ccoPrefix: '80050', kmPastLimit: null }),
          item({ vehicleCode: '060', ccoPrefix: '80060', kmPastLimit: 7000, status: 'pending' }),
          item({ vehicleCode: '070', ccoPrefix: '80070', kmPastLimit: 300 }),
          item({ vehicleCode: '080', ccoPrefix: '80080', kmPastLimit: 2500 }),
          item({ vehicleCode: '090', ccoPrefix: '80090', kmPastLimit: 600 }),
          item({ vehicleCode: '100', ccoPrefix: '80100', kmPastLimit: 100 }),
        ],
      }),
    );
    expect(f.carrosMaisAlemDoLimite).toEqual([
      { carro: '80020', pacote: 'Revisão A', kmAlemDoLimite: 4800, herdada: true },
      { carro: '80080', pacote: 'Inspeção I', kmAlemDoLimite: 2500 },
      { carro: '80010', pacote: 'Inspeção I', kmAlemDoLimite: 1200 },
      { carro: '80090', pacote: 'Inspeção I', kmAlemDoLimite: 600 },
      { carro: '80070', pacote: 'Inspeção I', kmAlemDoLimite: 300 },
    ]);
  });

  it('visão recortada por lote, frota ou pacote diz qual é o recorte', () => {
    expect(burndownFacts(burndown({ filter: { lot: '81', package: null, group: null } })).recorte).toEqual({ lote: 'E8', pacote: null });
    expect(burndownFacts(burndown({ filter: { lot: null, package: 'Revisão A', group: null } })).recorte).toEqual({ lote: null, pacote: 'Revisão A' });
    expect(burndownFacts(burndown({ filter: { lot: null, package: null, group: { lots: ['E8'], technologies: ['DIESEL'] } } })).recorte).toEqual({ lote: null, frota: 'E8 · Diesel', pacote: null });
  });

  it('não leva nome de sistema de origem nem campo interno para o prompt', () => {
    const text = JSON.stringify(burndownFacts(burndown({ items: [item({ kmPastLimit: 500, source: 'ficha' })] })));
    expect(text).not.toMatch(/\bJB\b|ERP|vehicleId|scheduleId/);
  });
});

describe('burndownDayFacts', () => {
  it('leva só o que decide a frase do dia', () => {
    expect(burndownDayFacts(burndown({ kpis: { adherenceToDate: 62.5 } }))).toEqual({
      mes: '2026-12',
      aderenciaAteHoje: 62.5,
      meta: 90,
      situacaoDaMeta: 'abaixo da meta',
      atrasadas: 4,
      herdadasEmAberto: 3,
      herdadas: 'em dezembro, 3 seguem em aberto das 5 herdadas de meses anteriores',
      proximos7dias: 6,
    });
  });
});
