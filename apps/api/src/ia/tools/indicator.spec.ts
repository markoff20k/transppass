/* eslint-disable @typescript-eslint/no-explicit-any */
import type { DashboardWidget } from '@app/shared';
import { indicatorOut } from './indicator';

/**
 * indicador: o cartão do Dashboard pelo nome (o caminho do botão "Perguntar mais"). O número é o do
 * cartão, mas a saída não pode repetir os dois enganos que o cartão permite: tratar dia sem ficha
 * de quebra como zero quebra, e devolver a janela recuada como se fosse o período pedido.
 */
const widget = (over: Partial<DashboardWidget>): DashboardWidget =>
  ({
    kind: 'mkbf',
    from: '2026-12-01',
    to: '2026-12-22',
    used: { from: '2026-12-01', to: '2026-12-19' },
    fellBack: true,
    unit: 'km',
    value: 4359,
    previous: 3466,
    previousRange: { from: '2026-11-12', to: '2026-11-30' },
    higherIsBetter: true,
    detail: '1.517.096 km ÷ 348 quebras',
    series: { bucket: 'day', points: [] },
    ...over,
  }) as DashboardWidget;

const deps = (w: DashboardWidget, o: { fichas?: string | null; operacao?: string | null } = {}) => ({
  widgets: { build: jest.fn(async () => w) },
  prisma: {
    failureEvent: { findFirst: jest.fn(async (a: any) => (a.where.fichaKind && o.fichas ? { reportedAt: new Date(`${o.fichas}T15:00:00-03:00`) } : null)) },
    vehicleLineDay: { aggregate: jest.fn(async () => ({ _max: { date: o.operacao ? new Date(`${o.operacao}T00:00:00Z`) : null } })) },
  } as any,
});
const DEZ = { de: '2026-12-01', ate: '2026-12-22' };

describe('indicador: fichas de quebra atrasadas', () => {
  it('MKBF com km até 19/12 e fichas importadas até 10/12 leva o alerta e não diz "melhorou"', async () => {
    const out: any = await indicatorOut(deps(widget({}), { fichas: '2026-12-10' }), { tipo: 'mkbf', ...DEZ });
    expect(out.valor).toBe('4.359 km');
    expect(out.fichasDeQuebraAte).toBe('10/12/2026');
    expect(out.fichasAtrasadas).toMatch(/^Nota interna \(não repita ao usuário\): .*De 11\/12\/2026 a 19\/12\/2026 há km e nenhuma ficha de quebra/);
    expect(out.fraseParaOUsuario).toBe('Km atualizados até 19/12; fichas de quebra até 10/12. O MKBF pode cair quando as quebras desses dias entrarem.');
    expect(out.periodoAnterior.leitura).toBe('Nota interna (não repita ao usuário): não comparar: o período usado tem dias sem ficha de quebra.');
  });

  it('com as fichas em dia não há alerta e a leitura é a do cartão', async () => {
    const out: any = await indicatorOut(deps(widget({}), { fichas: '2026-12-21' }), { tipo: 'mkbf', ...DEZ });
    expect(out).not.toHaveProperty('fichasAtrasadas');
    expect(out.periodoAnterior.leitura).toBe('melhorou');
  });

  it('quebras: os pontos depois da última ficha saem do gráfico, não viram zero', async () => {
    const points = ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12'].map((key, i) => ({ key, value: i < 2 ? 40 : 0 }));
    const w = widget({ kind: 'breakdowns', unit: 'count', value: 80, previous: 113, higherIsBetter: false, used: { from: '2026-12-09', to: '2026-12-12' }, fellBack: false, series: { bucket: 'day', points } as any });
    const out: any = await indicatorOut(deps(w, { fichas: '2026-12-10' }), { tipo: 'quebras', de: '2026-12-09', ate: '2026-12-12' });
    expect(out.grafico.linhas).toEqual([['2026-12-09', 40], ['2026-12-10', 40]]);
    expect(out.grafico.nota).toMatch(/^Nota interna \(não repita ao usuário\): o gráfico vai até 10\/12\/2026/);
  });

  it('período inteiro depois da última ficha: "zero quebra" e "rodou sem quebrar" viram sem dados', async () => {
    const zero = widget({ kind: 'breakdowns', unit: 'count', value: 0, previous: 113, higherIsBetter: false, used: { from: '2026-12-15', to: '2026-12-19' } });
    const q: any = await indicatorOut(deps(zero, { fichas: '2026-12-10' }), { tipo: 'quebras', de: '2026-12-15', ate: '2026-12-22' });
    expect(q).not.toHaveProperty('valor');
    expect(q.semDados).toBe('Sem dados para este período. Fichas de quebra atualizadas até 10/12/2026.');
    expect(q.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): .*não é período sem quebra/);
    expect(q.oCartaoMostra.valor).toBe('0');
    const clean = widget({ value: null, detail: 'Sem quebra no período · 396.459 km rodados', used: { from: '2026-12-15', to: '2026-12-19' } });
    const m: any = await indicatorOut(deps(clean, { fichas: '2026-12-10' }), { tipo: 'mkbf', de: '2026-12-15', ate: '2026-12-19' });
    expect(JSON.stringify(m)).not.toMatch(/Rodou sem quebrar/);
    expect(m.semDados).toBe('Sem dados para este período. Fichas de quebra atualizadas até 10/12/2026.');
    expect(m.notaInterna).toMatch(/não é período sem quebra/);
  });

  it('MKBF sem quebra com as fichas em dia continua sendo resultado, não falta de dado', async () => {
    const clean = widget({ value: null, detail: 'Sem quebra no período · 2.525 km rodados', used: { from: '2026-12-01', to: '2026-12-19' } });
    const out: any = await indicatorOut(deps(clean, { fichas: '2026-12-21' }), { tipo: 'mkbf', ...DEZ });
    expect(out.nota).toBe('Rodou sem quebrar no período: não há divisão a fazer.');
  });
});

describe('indicador: período deslocado e indicador medido pelo sistema', () => {
  it('fonte de remessa sem dado no período: sem dados, com o número do cartão à parte e rotulado', async () => {
    const w = widget({ kind: 'lostTrips', unit: 'count', value: 1535, previous: 1400, higherIsBetter: false, from: '2026-12-15', to: '2026-12-20', used: { from: '2026-12-04', to: '2026-12-09' }, detail: '1.535 de 26.000 programadas' });
    const out: any = await indicatorOut(deps(w), { tipo: 'viagens_perdidas', de: '2026-12-15', ate: '2026-12-20' });
    expect(out).not.toHaveProperty('valor');
    expect(out.periodo).toEqual({ pedido: '15/12/2026 a 20/12/2026', deslocado: true });
    expect(out.semDados).toBe('Sem dados para este período. Dados atualizados até 09/12.');
    expect(out.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): .*não trate como zero/);
    expect(out.oCartaoMostra).toMatchObject({ periodo: '04/12/2026 a 09/12/2026', valor: '1.535' });
    expect(out.oCartaoMostra.nota).toMatch(/NÃO é do período pedido/);
  });

  it('OS liberadas sem registro no período pedido: zero de verdade, e o número do cartão não responde por ele', async () => {
    const w = widget({ kind: 'woReleased', unit: 'count', value: 5, previous: 0, systemSince: '2026-11-29', from: '2026-12-12', to: '2026-12-22', used: { from: '2026-12-01', to: '2026-12-11' }, detail: undefined });
    const out: any = await indicatorOut(deps(w), { tipo: 'os_liberadas', de: '2026-12-12', ate: '2026-12-22' });
    expect(out.valor).toBe('0');
    expect(out.semRegistroNoPeriodo).toBe('Nenhum registro no sistema de 12/12/2026 a 22/12/2026. O último registro é de 11/12/2026.');
    expect(out.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): .*zero de verdade/);
    expect(out.oCartaoMostra).toMatchObject({ periodo: '01/12/2026 a 11/12/2026', valor: '5' });
  });

  it('OS liberadas antes de o sistema medir: sem dados, nunca zero', async () => {
    const w = widget({ kind: 'woReleased', unit: 'count', value: 0, previous: null, systemSince: '2026-11-29', from: '2026-10-01', to: '2026-10-31', used: { from: '2026-10-01', to: '2026-10-31' }, fellBack: false });
    const out: any = await indicatorOut(deps(w), { tipo: 'os_liberadas', de: '2026-10-01', ate: '2026-10-31' });
    expect(out).not.toHaveProperty('valor');
    expect(out.semDados).toBe('Sem dados para este período. Este indicador é medido pelo sistema desde 29/11/2026.');
    expect(out.notaInterna).toMatch(/^Nota interna \(não repita ao usuário\): .*não trate como zero/);
  });

  it('disponibilidade: diz até que dia veio a operação e que o resto é projeção', async () => {
    const w = widget({ kind: 'availability', unit: 'pct', value: 93.5, previous: 92.1, target: 93, used: { from: '2026-12-01', to: '2026-12-22' }, fellBack: false, detail: 'horas disponíveis ÷ horas exigidas' });
    const out: any = await indicatorOut(deps(w, { operacao: '2026-12-19' }), { tipo: 'disponibilidade', ...DEZ });
    expect(out.valor).toBe('93,5%');
    expect(out.operacaoRecebidaAte).toBe('19/12/2026');
    expect(out.semOperacaoRecebida).toMatch(/De 20\/12\/2026 a 22\/12\/2026 o número sai só das OS do sistema.*é projeção, não medição/);
  });

  it('OS abertas: o rótulo e o aviso dizem que são aberturas no período, não as abertas agora', async () => {
    const w = widget({ kind: 'woOpened', unit: 'count', value: 2317, previous: 2500, used: { from: '2026-12-01', to: '2026-12-09' }, detail: '0 do sistema · 2.317 do histórico importado' });
    const out: any = await indicatorOut(deps(w), { tipo: 'os_abertas', ...DEZ });
    expect(out.indicador).toMatch(/OS abertas NO PERÍODO/);
    expect(out.atencao).toMatch(/quantas OS estão abertas agora.*os_lista/);
  });

  it('OS abertas com o histórico cortado: o corte é só das fichas, e as OS do sistema contam até o fim do período', async () => {
    const w = widget({ kind: 'woOpened', unit: 'count', value: 2338, previous: 2500, used: { from: '2026-12-01', to: '2026-12-09' }, systemThrough: '2026-12-22', detail: '21 do sistema até 22/12 · 2.317 do histórico importado até 09/12' });
    const out: any = await indicatorOut(deps(w), { tipo: 'os_abertas', ...DEZ });
    expect(out.valor).toBe('2.338');
    expect(out.conta).toBe('21 do sistema até 22/12 · 2.317 do histórico importado até 09/12');
    expect(out.periodo.motivo).toMatch(/^Nota interna \(não repita ao usuário\): as fichas do histórico contam até 09\/12\/2026.*As OS abertas no próprio sistema NÃO recuam com esse corte e contam até 22\/12\/2026/);
    expect(out.periodo.fraseParaOUsuario).toBe('Dados atualizados até 09/12.');
  });

  it('OS abertas num período todo depois do corte do histórico: a nota não dá o dia da última OS como corte das fichas', async () => {
    // 11 a 22/12 com o histórico até 09/12: o cartão termina em 20/12, o dia da OS mais recente.
    const w = widget({ kind: 'woOpened', unit: 'count', value: 4, previous: 181, from: '2026-12-11', used: { from: '2026-12-11', to: '2026-12-20' }, detail: '4 do sistema · 0 do histórico importado' });
    const out: any = await indicatorOut(deps(w), { tipo: 'os_abertas', de: '2026-12-11', ate: '2026-12-22' });
    expect(out.periodo.motivo).toBe('Nota interna (não repita ao usuário): o cartão conta até 20/12/2026, o último dia com dado deste indicador; depois desse dia não há número: não trate como zero. Não explique o corte: diga só a frase de "fraseParaOUsuario".');
    expect(out.periodo.motivo).not.toMatch(/fichas do histórico/);
  });
});

describe('indicador: a meta do MKBF é da tecnologia', () => {
  const emDia = { fichas: '2026-12-21' };

  it('recorte de uma tecnologia e carro: a meta dela (diesel 5.000 km, elétrico 10.000 km)', async () => {
    const diesel: any = await indicatorOut(deps(widget({ mkbfTarget: 5000 }), emDia), { tipo: 'mkbf', ...DEZ });
    expect(diesel).toMatchObject({ valor: '4.359 km', meta: '5.000 km', situacaoDaMeta: 'abaixo da meta' });
    const ebus: any = await indicatorOut(deps(widget({ value: 10_400, mkbfTarget: 10_000 }), emDia), { tipo: 'mkbf', ...DEZ });
    expect(ebus).toMatchObject({ valor: '10.400 km', meta: '10.000 km', situacaoDaMeta: 'na meta ou acima' });
    // 6.000 km bate a meta do diesel e não bate a do elétrico.
    const a: any = await indicatorOut(deps(widget({ value: 6000, mkbfTarget: 5000 }), emDia), { tipo: 'mkbf', ...DEZ });
    const b: any = await indicatorOut(deps(widget({ value: 6000, mkbfTarget: 10_000 }), emDia), { tipo: 'mkbf', ...DEZ });
    expect([a.situacaoDaMeta, b.situacaoDaMeta]).toEqual(['na meta ou acima', 'abaixo da meta']);
    for (const out of [diesel, ebus]) expect(out).not.toHaveProperty('mkbfPorTecnologia');
  });

  it('frota inteira (diesel e elétrico): nenhuma meta para o conjunto; as duas metas e o resultado de cada tecnologia', async () => {
    const w = widget({
      mkbfTarget: null,
      mkbfByTechnology: [
        { technology: 'DIESEL', vehicles: 345, kmTraveled: 1_100_000, breakdowns: 300, mkbf: 3667, target: 5000, onTarget: false },
        { technology: 'EBUS', vehicles: 111, kmTraveled: 417_096, breakdowns: 40, mkbf: 10_427, target: 10_000, onTarget: true },
      ],
    });
    const out: any = await indicatorOut(deps(w, emDia), { tipo: 'mkbf', ...DEZ });
    expect(out.valor).toBe('4.359 km');
    expect(out).not.toHaveProperty('meta');
    expect(out).not.toHaveProperty('situacaoDaMeta');
    expect(out.semMetaUnica).toContain('5.000 km no diesel e 10.000 km no elétrico');
    expect(out.mkbfPorTecnologia).toEqual([
      { tecnologia: 'Diesel', carros: 345, mkbf: '3.667 km', km: '1.100.000 km', quebras: 300, meta: '5.000 km', situacaoDaMeta: 'abaixo da meta' },
      { tecnologia: 'Elétrico', carros: 111, mkbf: '10.427 km', km: '417.096 km', quebras: 40, meta: '10.000 km', situacaoDaMeta: 'na meta' },
    ]);
    expect(JSON.stringify(out)).not.toContain('4.000');
  });

  it('tecnologia que rodou sem quebrar: diz os km rodados, sem situação de meta', async () => {
    const w = widget({
      mkbfTarget: null,
      mkbfByTechnology: [
        { technology: 'DIESEL', vehicles: 345, kmTraveled: 1_517_096, breakdowns: 348, mkbf: 4359, target: 5000, onTarget: false },
        { technology: 'EBUS', vehicles: 111, kmTraveled: 90_000, breakdowns: 0, mkbf: null, target: 10_000, onTarget: null },
      ],
    });
    const out: any = await indicatorOut(deps(w, emDia), { tipo: 'mkbf', ...DEZ });
    expect(out.mkbfPorTecnologia[1]).toMatchObject({ tecnologia: 'Elétrico', mkbf: 'sem quebra no período (90.000 km rodados)', situacaoDaMeta: null });
  });
});
