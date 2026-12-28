import { excessOf, gainOf, mkbfWith, packageHours, recommend, shareOf, summaryOf, type EngineCar, type EngineFamily, type EngineInput } from './recommend';
import { acceptWritten, nextRun, nextWorkday, numbersIn } from './recommended-actions.service';

/** Frota de teste: 100.000 km e 20 quebras em 90 dias (MKBF 5.000), R$ 90.000 de corretiva. */
const BASE = { from: '2026-09-10', to: '2026-12-08', km: 100_000, breakdowns: 20, correctiveCost: 90_000 };

function car(id: string, over: Partial<EngineCar> = {}): EngineCar {
  return {
    vehicleId: id,
    code: id,
    ccoPrefix: `81${id}`,
    model: 'OF 1721 · Diesel',
    groupKey: 'OF 1721|DIESEL',
    groupLabel: 'do modelo OF 1721',
    breakdowns: 1,
    km: 2_000,
    correctiveCost: 1_000,
    openWorkOrder: null,
    ...over,
  };
}

function fam(vehicleId: string, family: string, returns: number, episodes: number, cost = 0): EngineFamily {
  return { vehicleId, family, label: family === 'hvac' ? 'Ar-condicionado' : family === 'transmission' ? 'Transmissão' : 'Motor', returns, episodes, cost, topItem: null };
}

function input(over: Partial<EngineInput> = {}): EngineInput {
  return {
    baseline: BASE,
    cars: [],
    families: [],
    range: [],
    timeline: [],
    parts: { preventives: [], parts: [] },
    today: '2026-12-19',
    plannedDate: '2026-12-21',
    ...over,
  };
}

describe('ganho: MKBF da frota sem as quebras evitadas e custo por mês', () => {
  it('MKBF de hoje e com as quebras a menos', () => {
    expect(mkbfWith(100_000, 20, 0)).toEqual({ now: 5000, after: 5000, gain: 0 });
    expect(mkbfWith(100_000, 20, 4)).toEqual({ now: 5000, after: 6250, gain: 1250 });
    // Nunca divide por zero: evitar todas as quebras deixa uma.
    expect(mkbfWith(100_000, 20, 50).after).toBe(100_000);
    expect(mkbfWith(100_000, 0, 0)).toEqual({ now: null, after: null, gain: 0 });
  });
  it('excesso do carro: quebras e custo acima do que a frota teria no mesmo km', () => {
    // 10.000 km na frota dão 2 quebras e R$ 9.000; o carro teve 7 quebras e R$ 30.000.
    const ex = excessOf(car('a', { km: 10_000, breakdowns: 7, correctiveCost: 30_000 }), BASE);
    expect(ex.breakdowns).toBeCloseTo(5, 6);
    expect(ex.cost).toBeCloseTo(21_000, 6);
    // Carro melhor que a frota: sem excesso.
    expect(excessOf(car('b', { km: 10_000, breakdowns: 1, correctiveCost: 500 }), BASE)).toMatchObject({ breakdowns: 0, cost: 0 });
  });
  it('o mesmo carro em duas ações não conta além do que ele quebrou e gastou', () => {
    const c = car('a', { breakdowns: 3, correctiveCost: 6_000 });
    const g = gainOf([shareOf(c, 3, 6_000), shareOf(c, 2, 4_000)], BASE);
    expect(g.breakdowns).toBe(3);
    // 90 dias de conta: R$ 6.000 viram R$ 2.000 por mês.
    expect(g.costMonth).toBe(2_000);
    expect(g.mkbfAfter).toBe(Math.round(100_000 / 17));
  });
});

describe('inspeção dirigida', () => {
  it('o mesmo sistema voltando 2 vezes ou mais vira inspeção, com o ganho das voltas', () => {
    const a = car('a', { breakdowns: 5, correctiveCost: 9_000 });
    const out = recommend(input({ cars: [a], families: [fam('a', 'hvac', 3, 5, 9_000)] }));
    expect(out).toHaveLength(1);
    const i = out[0]!;
    expect(i.kind).toBe('INSPECT');
    expect(i.title).toBe('Inspecionar o ar-condicionado do carro 81a');
    expect(i.reason).toBe('5 quebras de ar-condicionado em 90 dias; 3 voltaram em menos de 30 dias.');
    expect(i.button).toBe('Abrir inspeção');
    // Evitáveis = as voltas; custo = a parte das voltas no custo do sistema (3/5 de R$ 9.000), por mês.
    expect(i.gain.breakdowns).toBe(3);
    expect(i.gain.costMonth).toBe(Math.round((5_400 * 30) / 90));
    expect(i.detail.service).toBe('Inspeção dirigida: Ar-condicionado (3 voltas em 90 dias)');
  });
  it('carro com OS aberta, sistema de rotina ou uma volta só não vira inspeção', () => {
    const out = recommend(
      input({
        cars: [car('a', { breakdowns: 5, openWorkOrder: { id: 'w', code: 'OS-1' } }), car('b', { breakdowns: 5 }), car('c', { breakdowns: 5 })],
        families: [fam('a', 'hvac', 3, 5), { ...fam('b', 'routine', 4, 5), label: 'Rotina' }, fam('c', 'hvac', 1, 2)],
      }),
    );
    expect(out).toEqual([]);
  });
});

describe('inspeção em grupo', () => {
  /** Quatro carros do OF 1721 com a transmissão voltando; a frota tem poucas quebras de transmissão fora deles. */
  const cars = ['a', 'b', 'c', 'd'].map((id) => car(id, { breakdowns: 4, km: 5_000, correctiveCost: 5_000 }));
  const others = Array.from({ length: 10 }, (_, i) => car(`x${i}`, { groupKey: 'O500|DIESEL', groupLabel: 'do modelo O500', km: 8_000 }));
  const fams = [fam('a', 'transmission', 2, 3, 3_000), fam('b', 'transmission', 1, 2, 2_000), fam('c', 'transmission', 1, 2), fam('d', 'transmission', 0, 1), fam('x0', 'transmission', 0, 1)];

  it('o sistema concentrado num modelo vira uma ação com os carros dele', () => {
    const out = recommend(input({ cars: [...cars, ...others], families: fams }));
    const c = out.find((x) => x.kind === 'CAMPAIGN')!;
    expect(c).toBeDefined();
    expect(c.title).toBe('Inspecionar a transmissão de 4 carros do modelo OF 1721');
    expect(c.button).toBe('Abrir 4 inspeções');
    expect(c.vehicles.map((v) => v.vehicleId)).toEqual(['a', 'b', 'c', 'd']);
    expect(c.reason).toMatch(/^Esse modelo tem [\d,]+ vezes mais quebras de transmissão que a frota: 8 em 90 dias nesses carros, 4 voltaram em menos de 30 dias\.$/);
    // Os carros da campanha não viram inspeção dirigida do mesmo sistema.
    expect(out.filter((x) => x.kind === 'INSPECT')).toEqual([]);
    expect(c.gain.breakdowns).toBe(4);
  });
  it('o sistema que quebra no modelo no mesmo ritmo da frota não vira campanha', () => {
    // Os outros carros quebram a transmissão tanto quanto: sem concentração.
    const spread = [...fams, ...others.map((o) => fam(o.vehicleId, 'transmission', 0, 2))];
    expect(recommend(input({ cars: [...cars, ...others], families: spread })).filter((x) => x.kind === 'CAMPAIGN')).toEqual([]);
  });
  it('carro com OS aberta fica na lista, bloqueado, e fora do ganho', () => {
    const withOs = cars.map((c, i) => (i === 0 ? { ...c, openWorkOrder: { id: 'w', code: 'OS-9' } } : c));
    const c = recommend(input({ cars: [...withOs, ...others], families: fams })).find((x) => x.kind === 'CAMPAIGN')!;
    expect(c.vehicles.find((v) => v.vehicleId === 'a')!.blocked).toBe('já tem a OS-9 aberta');
    expect(c.button).toBe('Abrir 3 inspeções');
    expect(c.gain.breakdowns).toBe(2);
  });
});

describe('preventiva: encaixar, antecipar e peça', () => {
  const range = (id: string, km: number) => ({
    vehicleId: id,
    packageId: 'p1',
    packageName: 'Revisão A',
    triggerKm: 15_000,
    kmToTrigger: km,
    seizeInto: { id: `w${id}`, code: `OS-${id}` },
    inProgress: false,
    tasks: 4,
    minutes: 240,
  });

  it('os carros parados com a preventiva na faixa viram um encaixe só, com o destino de cada um', () => {
    const out = recommend(input({ cars: [car('a', { breakdowns: 6, km: 10_000 }), car('b')], range: [range('a', 400), range('b', -200)] }));
    const s = out.find((x) => x.kind === 'SEIZE')!;
    expect(s.title).toBe('Encaixar a preventiva de 2 carros que já estão na oficina');
    expect(s.button).toBe('Encaixar 2 preventivas');
    expect(s.targets).toEqual([
      { vehicleId: 'a', packageId: 'p1', packageName: 'Revisão A', targetKm: 15_000, workOrderId: 'wa' },
      { vehicleId: 'b', packageId: 'p1', packageName: 'Revisão A', targetKm: 15_000, workOrderId: 'wb' },
    ]);
    expect(s.vehicles[1]!.note).toBe('OS-b · Revisão A venceu há 200 km');
    // A duração do pacote vai para o simulador do mês na confirmação (240 min = 4 h).
    expect(s.vehicles.map((v) => v.hours)).toEqual([4, 4]);
  });
  it('um carro só: o texto fala dele e da OS que o segura; sem excesso, diz o que evita', () => {
    const s = recommend(input({ cars: [car('a', { breakdowns: 0 })], range: [range('a', 400)] }))[0]!;
    expect(s.title).toBe('Encaixar a preventiva do carro 81a');
    expect(s.reason).toBe('Já está na oficina pela OS-a, e a preventiva Revisão A vence em 400 km.');
    expect(s.gain.note).toBe('Evita parar o carro de novo só para a preventiva');
  });
  it('preventiva já correndo não aparece', () => {
    expect(recommend(input({ cars: [car('a')], range: [{ ...range('a', 400), inProgress: true }] }))).toEqual([]);
  });
  it('antecipa a preventiva de quem quebra acima da frota e está perto da janela', () => {
    const t = (id: string, km: number, scheduleId: string | null = null) => ({ vehicleId: id, packageId: 'p1', packageName: 'Revisão A', windowKm: 30_000, kmToWindow: km, scheduleId });
    const out = recommend(
      input({
        cars: [car('a', { breakdowns: 6, km: 10_000, correctiveCost: 20_000 }), car('b', { breakdowns: 6, km: 10_000 }), car('c', { breakdowns: 2, km: 10_000 }), car('d', { breakdowns: 6, km: 10_000 })],
        timeline: [t('a', 800), t('b', 5_000), t('c', 500), t('d', 900, 's1')],
      }),
    );
    const a = out.find((x) => x.kind === 'ADVANCE')!;
    // b: janela longe; c: poucas quebras; d: já tem parada programada.
    expect(a.vehicles.map((v) => v.vehicleId)).toEqual(['a']);
    expect(a.title).toBe('Antecipar a preventiva do carro 81a');
    expect(a.reason).toBe('Quebrou 6 vezes em 90 dias, acima da frota no mesmo km, e a preventiva vence em 800 km.');
    expect(a.detail.plannedDate).toBe('2026-12-21');
    expect(a.targets).toEqual([{ vehicleId: 'a', packageId: 'p1', packageName: 'Revisão A', targetKm: 30_000 }]);
    // 6 quebras − 2 esperadas no km dele = 4 evitáveis.
    expect(a.gain.breakdowns).toBe(4);
    // A linha do tempo não trouxe a duração do pacote: sem horas, a tela cai no padrão de 7 h.
    expect(a.vehicles[0]!.hours).toBeNull();
  });
  it('preventiva antecipada leva a duração do pacote de cada carro, em meia hora; sem duração conhecida, null', () => {
    const t = (id: string, minutes?: number | null) => ({ vehicleId: id, packageId: `p${id}`, packageName: 'Revisão A', windowKm: 30_000, kmToWindow: 800, scheduleId: null, ...(minutes === undefined ? {} : { minutes }) });
    const cars = ['a', 'b', 'c', 'd', 'e'].map((id) => car(id, { breakdowns: 6, km: 10_000 }));
    const a = recommend(input({ cars, timeline: [t('a', 450), t('b', 330), t('c', 0), t('d', null), t('e', 10)] })).find((x) => x.kind === 'ADVANCE')!;
    // 450 min = 7h30; 330 min = 5h30; pacote sem tarefa (0) e sem conta (null) = desconhecida; 10 min sobe para o mínimo de meia hora.
    expect(Object.fromEntries(a.vehicles.map((v) => [v.vehicleId, v.hours]))).toEqual({ a: 7.5, b: 5.5, c: null, d: null, e: 0.5 });
    // O que a confirmação grava não muda: pacote e km de cada carro, sem a duração.
    expect(a.targets![0]).toEqual({ vehicleId: 'a', packageId: 'pa', packageName: 'Revisão A', targetKm: 30_000 });
  });
  it('duração do pacote em horas: meia em meia, mínimo 0,5, null sem duração', () => {
    expect(packageHours(240)).toBe(4);
    expect(packageHours(325)).toBe(5.5);
    expect(packageHours(340)).toBe(5.5);
    expect(packageHours(350)).toBe(6);
    expect(packageHours(5)).toBe(0.5);
    expect(packageHours(0)).toBeNull();
    expect(packageHours(null)).toBeNull();
    expect(packageHours(undefined)).toBeNull();
  });
  it('preventiva já vencida ou na tolerância não é "antecipar": o título e a frase dizem a situação de cada grupo', () => {
    const t = (id: string, km: number, overdue: boolean) => ({ vehicleId: id, packageId: 'p1', packageName: 'Revisão A', windowKm: 30_000, kmToWindow: km, overdue, scheduleId: null });
    const cars = ['a', 'b', 'c'].map((id) => car(id, { breakdowns: 6, km: 10_000 }));
    const a = recommend(input({ cars, timeline: [t('a', -2_800, true), t('b', -400, false), t('c', 700, false)] })).find((x) => x.kind === 'ADVANCE')!;
    // A frase antiga era "Antecipar a preventiva de 3 carros" e "a preventiva de cada um vence em até 700 km", com uma vencida no grupo.
    expect(a.title).toBe('Programar a preventiva de 3 carros que mais quebram');
    expect(a.reason).toBe('Somam 18 quebras em 90 dias, acima da frota no mesmo km: 1 com a preventiva vencida, 1 já na tolerância, 1 com a preventiva em até 700 km.');
    const one = recommend(input({ cars: [cars[0]!], timeline: [t('a', -2_800, true)] })).find((x) => x.kind === 'ADVANCE')!;
    expect(one.title).toBe('Programar a preventiva vencida do carro 81a');
    expect(one.reason).toContain('a preventiva já venceu');
  });
  it('peça sem saldo para as preventivas da semana: avisa o Almoxarifado, sem prometer quebra', () => {
    const p = recommend(
      input({
        cars: [car('a')],
        parts: {
          preventives: [{ vehicleId: 'a', packageName: 'Revisão A', day: '2026-12-22' }],
          parts: [{ materialId: 'm1', code: '001', description: 'Filtro', unit: 'UN', need: 4, stock: 1, missing: 3 }],
        },
      }),
    )[0]!;
    expect(p.kind).toBe('PARTS');
    expect(p.title).toBe('Solicitar 1 peça para as preventivas da semana');
    expect(p.reason).toBe('1 preventiva vence em até 7 dias e 1 item do kit está sem saldo no Almoxarifado.');
    expect(p.gain).toMatchObject({ breakdowns: 0, mkbfGain: 0, costMonth: 0, level: 1, note: 'Evita atrasar 1 preventiva por falta de peça' });
    expect(p.shares).toEqual([]);
  });
});

describe('ordem e resumo', () => {
  it('no máximo 2 do mesmo tipo entre as mostradas; o resumo não conta o carro duas vezes', () => {
    const cars = ['a', 'b', 'c', 'd'].map((id) => car(id, { breakdowns: 6, correctiveCost: 9_000, groupKey: null }));
    const families = cars.map((c, i) => fam(c.vehicleId, 'hvac', 5 - i, 6, 9_000));
    const out = recommend(input({ cars, families }));
    expect(out.map((x) => x.vehicles[0]!.vehicleId)).toEqual(['a', 'b', 'c', 'd']);
    expect(out[0]!.gain.level).toBe(3);
    const two = recommend(input({ cars, families }), 2);
    expect(two).toHaveLength(2);
    // Cada ação duas vezes: cada carro para no que quebrou (6), e o d (2 voltas) dobra para 4.
    const sum = summaryOf([...out, ...out], BASE);
    expect(sum.breakdowns).toBe(6 + 6 + 6 + 4);
    expect(summaryOf(out, BASE).breakdowns).toBe(5 + 4 + 3 + 2);
  });
});

describe('decididas há pouco', () => {
  it('ficam fora antes da ordem e não ocupam lugar na lista', () => {
    const cars = ['a', 'b', 'c'].map((id) => car(id, { breakdowns: 6, correctiveCost: 9_000, groupKey: null }));
    const families = cars.map((c, i) => fam(c.vehicleId, 'hvac', 5 - i, 6, 9_000));
    const all = recommend(input({ cars, families }), 2);
    expect(all.map((x) => x.vehicles[0]!.vehicleId)).toEqual(['a', 'b']);
    const next = recommend(input({ cars, families, exclude: [all[0]!.key] }), 2);
    expect(next.map((x) => x.vehicles[0]!.vehicleId)).toEqual(['b', 'c']);
  });
});

describe('conferência do texto da IA', () => {
  const rule = { title: 'Inspecionar o ar-condicionado do carro 81759', reason: '5 quebras de ar-condicionado em 90 dias; 3 voltaram em menos de 30 dias.', facts: { carro: '81759', quebras90d: 5, voltas: 3 } };
  it('lê números no padrão brasileiro', () => {
    expect(numbersIn('1.234,5 km e 81759 e 3')).toEqual(['1234.5', '81759', '3']);
  });
  it('aceita o texto que só usa números dos fatos', () => {
    expect(acceptWritten(rule, { titulo: 'Inspecionar o ar-condicionado do 81759', motivo: 'O ar-condicionado voltou 3 vezes em 30 dias.' })).toBe(true);
  });
  it('recusa número inventado e o nome do sistema de origem', () => {
    expect(acceptWritten(rule, { titulo: 'Inspecionar o ar-condicionado do 81759', motivo: 'Voltou 4 vezes no mês.' })).toBe(false);
    expect(acceptWritten(rule, { titulo: 'Inspecionar o ar-condicionado do 81759', motivo: 'Segundo o ERP, voltou 3 vezes.' })).toBe(false);
  });
});

describe('agenda', () => {
  it('a próxima análise é a hora par seguinte, aos 5 minutos', () => {
    const at = new Date(2026, 11, 19, 18, 44);
    expect(nextRun(at)).toEqual(new Date(2026, 11, 19, 20, 5));
    expect(nextRun(new Date(2026, 11, 19, 20, 4))).toEqual(new Date(2026, 11, 19, 20, 5));
    expect(nextRun(new Date(2026, 11, 19, 23, 30))).toEqual(new Date(2026, 11, 20, 0, 5));
  });
  it('a parada antecipada vai para o próximo dia útil (domingo pula)', () => {
    expect(nextWorkday('2026-12-19')).toBe('2026-12-21');
    expect(nextWorkday('2026-12-21')).toBe('2026-12-22');
  });
});
