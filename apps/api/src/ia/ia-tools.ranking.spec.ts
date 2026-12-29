import 'reflect-metadata';
import { mkbfTargetOfScope, type WidgetQuery } from '@app/shared';
import { IaToolsService, RANKING_SMALL_GROUP } from './ia-tools.service';

/** A frota do universo: 6 O500 diesel E8, 3 e-Bus elétricos AR9, 2 sem lote no cadastro. */
const facets = [
  ...Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, code: `10${i}`, lot: 'E8', technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes-Benz', model: 'O500 U-AC' })),
  ...Array.from({ length: 3 }, (_, i) => ({ id: `e${i}`, code: `20${i}`, lot: 'AR9', technology: 'EBUS', vehicleClass: 'EPADRON_13M', manufacturer: 'Scania', model: 'e-Bus' })),
  { id: 'x0', code: '300', lot: null, technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes-Benz', model: 'O500 U-AC' },
  { id: 'x1', code: '301', lot: null, technology: 'DIESEL', vehicleClass: 'PADRON_13M', manufacturer: 'Mercedes-Benz', model: 'O500 U-AC' },
];

/** O cartão de mentira: valor por grupo e o período usado (encurtado quando a remessa não chegou). */
function widgetFor(values: Record<string, number | null>, used = { from: '2026-11-01', to: '2026-11-30' }) {
  return jest.fn(async (q: WidgetQuery) => {
    const ids = facets
      .filter((v) => (q.lots ? q.lots.includes(v.lot ?? '') : true))
      .filter((v) => (q.technologies ? q.technologies.includes(v.technology as 'DIESEL') : true))
      .filter((v) => (q.classes ? q.classes.includes(v.vehicleClass) : true))
      .filter((v) => (q.makeModels ? q.makeModels.some((p) => p.manufacturer === v.manufacturer && p.model === v.model) : true));
    const key = q.lots?.[0] ?? q.technologies?.[0] ?? q.classes?.[0] ?? q.makeModels?.[0]?.model ?? '';
    return {
      kind: q.kind,
      from: q.from,
      to: q.to,
      value: values[key] ?? null,
      used,
      fellBack: used.to !== q.to,
      scope: { vehicles: ids.length, fleet: facets.length },
      hoursPerCar: 20.1,
      target: 83.3,
      targetHoursPerCar: 20,
      series: null,
      // A meta do MKBF como o cartão a devolve: a da tecnologia do grupo, nula com as duas.
      ...(q.kind === 'mkbf' ? { mkbfTarget: mkbfTargetOfScope(ids.map((v) => v.technology)) } : {}),
    };
  });
}

function build(build: jest.Mock) {
  const prisma = { vehicle: { findMany: jest.fn().mockResolvedValue(facets) } };
  const metrics = { mkbf: jest.fn().mockResolvedValue({ kmTraveled: 50_000, unscheduledReturns: 10, mkbf: 5000 }) };
  const none = {} as never;
  const svc = new IaToolsService(prisma as never, metrics as never, none, none, none, none, none, none, none, none, { build } as never);
  return { svc, metrics, prisma };
}

describe('ranking_grupos', () => {
  it('ordena a disponibilidade do melhor para o pior e soma os carros da frota', async () => {
    const widget = widgetFor({ 'O500 U-AC': 80.5, 'e-Bus': 91.2 });
    const { svc } = build(widget);
    const r = await svc.execute('ranking_grupos', { indicador: 'disponibilidade', por: 'modelo', de: '2026-11-01', ate: '2026-11-30' });
    expect(r.ok).toBe(true);
    expect(r.label).toBe('Disponibilidade por modelo · nov/2026');
    const body = JSON.parse(r.content) as { frota: number; grupos: { grupo: string; carros: number; disponibilidadePct: number; metaPct: number; horasDiaPorCarro: number; poucosCarros?: true }[]; nota?: string };
    expect(body.grupos.map((g) => g.grupo)).toEqual(['Scania e-Bus', 'Mercedes-Benz O500 U-AC']);
    expect(body.grupos.reduce((s, g) => s + g.carros, 0)).toBe(body.frota);
    expect(body.grupos[0]).toMatchObject({ disponibilidadePct: 91.2, metaPct: 83.3, horasDiaPorCarro: 20.1, poucosCarros: true });
    expect(body.grupos[1]?.poucosCarros).toBeUndefined();
    expect(body.nota).toContain('Scania e-Bus');
    // Cada grupo passa pelo mesmo cartão, com o filtro de frota do grupo.
    expect(widget).toHaveBeenCalledWith(expect.objectContaining({ kind: 'availability', from: '2026-11-01', to: '2026-11-30', makeModels: [{ manufacturer: 'Mercedes-Benz', model: 'O500 U-AC' }] }));
  });

  it('marca grupo pequeno e conta os carros sem o valor no cadastro', async () => {
    const { svc } = build(widgetFor({ E8: 4000, AR9: 6000 }));
    const r = await svc.execute('ranking_grupos', { indicador: 'mkbf', por: 'lote', de: '2026-11-01', ate: '2026-11-30' });
    const body = JSON.parse(r.content) as { frota: number; grupos: { grupo: string; carros: number; mkbfKm: number; km: number; quebras: number; poucosCarros?: true }[]; carrosSemCadastroNaDimensao?: number };
    expect(body.grupos.map((g) => g.grupo)).toEqual(['AR9', 'E8']);
    expect(body.grupos.find((g) => g.grupo === 'AR9')?.carros).toBeLessThan(RANKING_SMALL_GROUP);
    expect(body.grupos.find((g) => g.grupo === 'AR9')?.poucosCarros).toBe(true);
    expect(body.grupos[0]).toMatchObject({ mkbfKm: 6000, km: 50000, quebras: 10 });
    expect(body.grupos.reduce((s, g) => s + g.carros, 0) + (body.carrosSemCadastroNaDimensao ?? 0)).toBe(body.frota);
  });

  it('quebras: menos quebra por carro em cima, sem valor por último', async () => {
    const { svc } = build(widgetFor({ DIESEL: 16, EBUS: 3 }));
    const r = await svc.execute('ranking_grupos', { indicador: 'quebras', por: 'tecnologia', de: '2026-11-01', ate: '2026-11-30' });
    const body = JSON.parse(r.content) as { grupos: { grupo: string; carros: number; quebras: number; quebrasPorCarro: number }[] };
    expect(body.grupos.map((g) => g.grupo)).toEqual(['Elétrico', 'Diesel']);
    expect(body.grupos[0]).toMatchObject({ carros: 3, quebras: 3, quebrasPorCarro: 1 });
    expect(body.grupos[1]).toMatchObject({ carros: 8, quebras: 16, quebrasPorCarro: 2 });

    const { svc: svc2 } = build(widgetFor({ PADRON_13M: 16 }));
    const r2 = await svc2.execute('ranking_grupos', { indicador: 'disponibilidade', por: 'classe', de: '2026-11-01', ate: '2026-11-30' });
    const b2 = JSON.parse(r2.content) as { grupos: { grupo: string; disponibilidadePct: number | null }[] };
    expect(b2.grupos.map((g) => g.grupo)).toEqual(['Padron 13M', 'ePadron 13M']);
    expect(b2.grupos[1]?.disponibilidadePct).toBeNull();
  });

  it('respeita o período pedido e só mostra encurtado quando o cartão encurtou', async () => {
    const { svc } = build(widgetFor({ E8: 85 }));
    const r = await svc.execute('ranking_grupos', { indicador: 'disponibilidade', por: 'lote', de: '2026-11-01', ate: '2026-11-30' });
    const body = JSON.parse(r.content) as { periodo: { pedido: string; usado: string; encurtado: boolean } };
    expect(body.periodo).toEqual({ pedido: '01/11/2026 a 30/11/2026', usado: '01/11/2026 a 30/11/2026', encurtado: false });

    const { svc: svc2 } = build(widgetFor({ E8: 85 }, { from: '2026-12-01', to: '2026-12-12' }));
    const r2 = await svc2.execute('ranking_grupos', { indicador: 'disponibilidade', por: 'lote', de: '2026-12-01', ate: '2026-12-14' });
    expect(r2.label).toBe('Disponibilidade por lote · 01/12 a 14/12');
    const b2 = JSON.parse(r2.content) as { periodo: { usado: string; encurtado: boolean } };
    expect(b2.periodo).toMatchObject({ usado: '01/12/2026 a 12/12/2026', encurtado: true });
    // Período encurtado: a frase da data vem pronta, para o modelo não explicar o corte por conta própria.
    expect(b2).toMatchObject({ dadosAte: '12/12/2026', fraseParaOUsuario: 'Dados atualizados até 12/12.' });
  });

  it('janela que o cartão recuou inteira: "Sem dados para este período", e o ranking da outra janela não responde pelo pedido', async () => {
    const { svc } = build(widgetFor({ E8: 85 }, { from: '2026-12-06', to: '2026-12-09' }));
    const r = await svc.execute('ranking_grupos', { indicador: 'disponibilidade', por: 'lote', de: '2026-12-20', ate: '2026-12-23' });
    const b = JSON.parse(r.content) as { semDados: string; dadosAte: string; notaInterna: string; periodo: unknown; grupos?: unknown; oCartaoMostra: { periodo: string; nota: string; grupos: unknown[] } };
    expect(b.semDados).toBe('Sem dados para este período. Dados atualizados até 09/12.');
    expect(b.dadosAte).toBe('09/12/2026');
    expect(b.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\)/);
    expect(b.periodo).toEqual({ pedido: '20/12/2026 a 23/12/2026' });
    // Os grupos da outra janela só dentro de oCartaoMostra, com o período dela e a nota interna.
    expect(b.grupos).toBeUndefined();
    expect(b.oCartaoMostra.periodo).toBe('06/12/2026 a 09/12/2026');
    expect(b.oCartaoMostra.nota).toMatch(/^Nota interna \(não repita ao usuário\): .*Este ranking não é do período pedido/);
    expect(b.oCartaoMostra.grupos.length).toBeGreaterThan(0);
  });

  it('MKBF sem quebra no período: vai para o fim, marcado como sem quebra', async () => {
    const { svc, metrics } = build(widgetFor({ E8: 4000 }));
    metrics.mkbf.mockImplementation(async (_f: Date, _t: Date, ids: string[]) => (ids[0]?.startsWith('e') ? { kmTraveled: 900, unscheduledReturns: 0, mkbf: null } : { kmTraveled: 40_000, unscheduledReturns: 10, mkbf: 4000 }));
    const r = await svc.execute('ranking_grupos', { indicador: 'mkbf', por: 'lote', de: '2026-11-01', ate: '2026-11-30' });
    const body = JSON.parse(r.content) as { grupos: { grupo: string; mkbfKm: number | null; semQuebra?: true }[] };
    expect(body.grupos.map((g) => g.grupo)).toEqual(['E8', 'AR9']);
    expect(body.grupos[1]).toMatchObject({ mkbfKm: null, km: 900, quebras: 0, semQuebra: true });
    expect(body.grupos[0]?.semQuebra).toBeUndefined();
  });

  it('recusa indicador, dimensão ou período inválido sem consultar', async () => {
    const widget = widgetFor({});
    const { svc } = build(widget);
    for (const input of [
      { indicador: 'consumo', por: 'modelo', de: '2026-11-01', ate: '2026-11-30' },
      { indicador: 'mkbf', por: 'linha', de: '2026-11-01', ate: '2026-11-30' },
      { indicador: 'mkbf', por: 'modelo', de: '2026-11-30', ate: '2026-11-01' },
    ]) {
      const r = await svc.execute('ranking_grupos', input);
      expect(r.ok).toBe(false);
    }
    expect(widget).not.toHaveBeenCalled();
  });
});

describe('ranking_grupos: a meta do MKBF é da tecnologia do grupo', () => {
  type Body = { metaNota: string; grupos: { grupo: string; mkbfKm: number; metaKm: number | null; atingiuAMeta?: boolean }[] };

  it('por tecnologia: o diesel contra 5.000 km e o elétrico contra 10.000 km', async () => {
    const { svc } = build(widgetFor({ DIESEL: 5200, EBUS: 9000 }));
    const r = await svc.execute('ranking_grupos', { indicador: 'mkbf', por: 'tecnologia', de: '2026-11-01', ate: '2026-11-30' });
    const body = JSON.parse(r.content) as Body;
    // O elétrico roda mais entre quebras e, ainda assim, é ele que está abaixo da meta.
    expect(body.grupos.map((g) => [g.grupo, g.mkbfKm, g.metaKm, g.atingiuAMeta])).toEqual([['Elétrico', 9000, 10_000, false], ['Diesel', 5200, 5000, true]]);
    expect(body.metaNota).toContain('5.000 km no diesel e 10.000 km no elétrico');
  });

  it('grupo com as duas tecnologias: sem meta única, nunca uma meta inventada', async () => {
    const { svc } = build(widgetFor({ PADRON_13M: 5200, EPADRON_13M: 9000 }));
    const mixed = widgetFor({ E8: 7000 });
    // Um lote com diesel e elétrico: o cartão devolve a meta nula.
    const { svc: svcMixed } = build(jest.fn(async (q: WidgetQuery) => ({ ...(await mixed(q)), mkbfTarget: null })));
    const r = await svcMixed.execute('ranking_grupos', { indicador: 'mkbf', por: 'lote', de: '2026-11-01', ate: '2026-11-30' });
    const e8 = (JSON.parse(r.content) as Body).grupos.find((g) => g.grupo === 'E8')!;
    expect(e8).toMatchObject({ mkbfKm: 7000, metaKm: null });
    expect(e8).not.toHaveProperty('atingiuAMeta');
    // Por classe, cada grupo é de uma tecnologia só e leva a meta dela.
    const byClass = JSON.parse((await svc.execute('ranking_grupos', { indicador: 'mkbf', por: 'classe', de: '2026-11-01', ate: '2026-11-30' })).content) as Body;
    expect(byClass.grupos.map((g) => g.metaKm).sort()).toEqual([10_000, 5000]);
  });
});
