/* eslint-disable @typescript-eslint/no-explicit-any -- os testes leem campos fundos da saída em JSON da ferramenta */
import 'reflect-metadata';
import { usesCoverageJargon } from '../coverage-guard';
import { buildStreetContextTools, DAY_COLUMNS, HEAVY_DAY_MM, STREET_ATYPICAL_LISTED, STREET_MAX_DAYS, type StreetContextDeps } from './street-context';

const asDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T12:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
const weekday = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay();
const isWorkday = (iso: string) => weekday(iso) >= 1 && weekday(iso) <= 5;
function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

interface World {
  /** Chuva gravada: dia -> [manhã, tarde, total]. */
  rain: Map<string, [number, number, number]>;
  /** Lentidão média da Zona Oeste no pico (a conta do cartão), por dia. */
  slow: Map<string, number>;
  /** Dias sem nenhuma leitura de trânsito. */
  noTraffic: Set<string>;
  lost: Map<string, number>;
  failures: Map<string, number>;
  /** Viagens programadas fora do padrão do tipo de dia (ex.: feriado com tabela de domingo). */
  planned: Map<string, number>;
  /** Carros retidos na saída fora do padrão. */
  notReady: Map<string, number>;
  failuresLast: string | null;
  tripsLast: string | null;
  /** Depois deste dia o quadro não tem km, viagem nem carro escalado (as fichas podem ir além). */
  kmLast: string | null;
}

/**
 * Novembro de 2026 (começa num domingo; 02/11, 15/11 e 20/11 são feriados):
 * chuva gravada só até 24/11, com chuva forte no pico em 12/11; trânsito pesado em 10/11 (30%
 * acima), quase pesado em 17/11 (24% acima) e sem leitura em 26/11; operação igual todo dia útil,
 * com mais perdidas em 12/11 e mais quebras e mais carros retidos em 10/11.
 */
function november(): World {
  const days = eachDay('2026-09-01', '2026-11-30');
  const rain = new Map<string, [number, number, number]>();
  for (const d of days) if (d <= '2026-11-24') rain.set(d, [0, 0, 0]);
  rain.set('2026-11-12', [6, 2, 21.4]);
  rain.set('2026-11-05', [1.5, 0, 3]);
  const slow = new Map<string, number>();
  for (const d of days) slow.set(d, isWorkday(d) ? 100 : 20);
  slow.set('2026-11-10', 130);
  slow.set('2026-11-17', 124);
  slow.delete('2026-11-26');
  return {
    rain,
    slow,
    noTraffic: new Set(['2026-11-26']),
    lost: new Map([['2026-11-12', 120]]),
    failures: new Map([['2026-11-10', 30]]),
    planned: new Map(),
    notReady: new Map([['2026-11-10', 44]]),
    failuresLast: '2026-11-30',
    tripsLast: '2026-11-30',
    kmLast: null,
  };
}

interface Opts {
  /** O relógio: um dia (15h UTC, meio-dia em São Paulo) ou um instante ISO completo. */
  now?: string;
  board?: boolean;
  availability?: boolean;
  /** false: sem o serviço injetado; 'fail': o serviço responde erro. */
  traffic?: false | 'fail';
  rain?: { days: jest.Mock; now: jest.Mock };
}

function build(w: World, opts: Opts = {}) {
  const inRange = (q: any, d: string) => d >= isoOf(q.where.date.gte) && d <= isoOf(q.where.date.lte);
  const rainDays = () => [...w.rain.keys()].sort();
  const trafficDays = [...w.slow.keys()].sort();
  const prisma = {
    rainDay: {
      aggregate: jest.fn(async () => {
        const xs = rainDays();
        return { _min: { date: xs.length ? asDate(xs[0] as string) : null }, _max: { date: xs.length ? asDate(xs[xs.length - 1] as string) : null } };
      }),
      findMany: jest.fn(async (q: any) =>
        rainDays()
          .filter((d) => inRange(q, d))
          .map((d) => {
            const [m, e, total] = w.rain.get(d) as [number, number, number];
            return { date: asDate(d), totalMm: total, peakMm: m + e, morningPeakMm: m, eveningPeakMm: e, final: d < '2026-11-20' };
          }),
      ),
    },
    trafficReading: {
      aggregate: jest.fn(async () => ({ _min: { date: trafficDays.length ? asDate(trafficDays[0] as string) : null }, _max: { date: trafficDays.length ? asDate(trafficDays[trafficDays.length - 1] as string) : null } })),
      // Quatro leituras por janela: a maior da manhã é o índice + 20, a da tarde o índice + 60; a cidade, 4 vezes.
      findMany: jest.fn(async (q: any) =>
        trafficDays
          .filter((d) => inRange(q, d) && !w.noTraffic.has(d))
          .flatMap((d) => {
            const km = w.slow.get(d) as number;
            return [
              ...['06:00', '07:00', '08:00', '09:30'].map((slot, i) => ({ date: asDate(d), slot, oeste: km + 5 * i + 5, cidadeToda: 4 * (km + 5 * i + 5) })),
              ...['16:00', '17:00', '18:00', '19:30'].map((slot, i) => ({ date: asDate(d), slot, oeste: km + 15 * i + 15, cidadeToda: 4 * (km + 15 * i + 15) })),
              { date: asDate(d), slot: '12:00', oeste: 999, cidadeToda: 9999 },
            ];
          }),
      ),
    },
    failureEvent: { aggregate: jest.fn(async () => ({ _max: { reportedAt: w.failuresLast ? new Date(`${w.failuresLast}T12:00:00`) : null } })) },
    lineTripDay: { aggregate: jest.fn(async () => ({ _max: { date: w.tripsLast ? asDate(w.tripsLast) : null } })) },
  };
  const traffic = {
    oestePeakByDay: jest.fn(async (from: string, to: string) => {
      if (opts.traffic === 'fail') throw new Error('connection terminated unexpectedly');
      return new Map([...w.slow].filter(([d]) => d >= from && d <= to));
    }),
  };
  const board = {
    board: jest.fn(async (month?: string) => ({
      days: eachDay(`${month}-01`, addDays(`${month}-28`, 4))
        .filter((d) => d.slice(0, 7) === month)
        .map((d) => {
          const work = isWorkday(d);
          const withTrips = !w.tripsLast || d <= w.tripsLast;
          const empty = !!w.kmLast && d > w.kmLast;
          return {
            date: d,
            weekday: weekday(d),
            holiday: null,
            empty,
            failures: !w.failuresLast || d <= w.failuresLast ? (w.failures.get(d) ?? (work ? 10 : 4)) : 0,
            km: empty ? 0 : work ? 90_000 : 50_000,
            trips: withTrips && !empty ? { planned: w.planned.get(d) ?? (work ? 1000 : 500), lost: w.lost.get(d) ?? (work ? 50 : 20), pct: null } : { planned: 0, lost: 0, pct: null },
            fleet: { covered: 0, programmed: null, estimated: true, vehicles: 0, scheduled: 0, pct: null, note: null },
          };
        }),
    })),
  };
  const availability = {
    days: jest.fn(async (from: string, to: string) =>
      eachDay(from, to).map((d) => ({ date: d, fleet: 400, carDays: 400, baseMinutes: 400 * 1400, targetMinutes: 0, targetRateSum: 400 * 0.93, downMinutes: d === '2026-11-10' ? 400 * 140 : 400 * 70, plannedMinutes: 0, reserveMinutes: 0, notReady: w.notReady.get(d) ?? 20 })),
    ),
  };
  const now = opts.now ?? '2026-12-05';
  const deps: StreetContextDeps = {
    prisma: prisma as never,
    ...(opts.traffic === false ? {} : { traffic }),
    ...(opts.rain ? { rain: opts.rain } : {}),
    ...(opts.board === false ? {} : { board: board as never }),
    ...(opts.availability === false ? {} : { availability: availability as never }),
    now: () => new Date(now.length > 10 ? now : `${now}T15:00:00Z`),
  };
  const [tool] = buildStreetContextTools(deps);
  const run = async (input: Record<string, unknown> = {}) => (await tool!.run(tool!.schema.parse(input) as Record<string, unknown>)) as any;
  return { tool: tool!, run, prisma, traffic, board, availability };
}

/** O dia da lista em colunas, como objeto (coluna -> valor). */
const asObject = (list: any, iso: string) => {
  const row = list?.linhas.find((l: any[]) => l[0] === iso);
  return row ? Object.fromEntries(list.colunas.map((c: string, i: number) => [c, row[i]])) : undefined;
};
const dayOf = (r: any, iso: string) => asObject(r.dias, iso) as any;
const crossOf = (r: any, iso: string) => r.operacaoNosDias.find((d: any) => d.dia === iso);
const NOVEMBER = { de: '2026-11-01', ate: '2026-11-30' };

describe('contexto_da_rua', () => {
  it('declara a ferramenta com descrição em português e schema de entrada', () => {
    const { tool } = build(november());
    expect(tool.name).toBe('contexto_da_rua');
    expect(tool.description).toContain('chuva');
    expect(tool.description).toContain('CET');
    expect(tool.inputSchema.type).toBe('object');
    expect(Object.keys(tool.inputSchema.properties as object)).toEqual(['de', 'ate', 'dias', 'operacao']);
    expect(tool.label({ de: '2026-11-01', ate: '2026-11-30' })).toBe('Chuva, trânsito e calendário · 01/11 a 30/11');
    expect(tool.label({})).toBe('Chuva, trânsito e calendário · mês corrente');
    expect(tool.schema.safeParse({ de: '2026-11-30', ate: '2026-11-01' }).success).toBe(false);
    expect(tool.schema.safeParse({ de: 'ontem' }).success).toBe(false);
  });

  it('a lista por dia vem em colunas, uma linha por dia do período', async () => {
    const r = await build(november()).run(NOVEMBER);
    expect(r.dias.colunas).toEqual([...DAY_COLUMNS]);
    expect(r.dias.linhas).toHaveLength(30);
    expect(r.dias.linhas.every((l: any[]) => l.length === DAY_COLUMNS.length)).toBe(true);
    expect(r.outrosDias).toBeUndefined();
  });

  describe('chuva', () => {
    it('dia de chuva forte no pico: os mm do dia e das duas janelas, pela regra do cartão (5 mm em dia útil)', async () => {
      const r = await build(november()).run(NOVEMBER);
      expect(dayOf(r, '2026-11-12')).toMatchObject({ semana: 'qui', chuvaNoDiaMm: 21.4, chuvaNoPicoMm: 8, chuvaPicoManhaMm: 6, chuvaPicoTardeMm: 2, marcas: 'chuva forte no pico; chuva volumosa' });
      // 1,5 mm no pico não é chuva forte: o dia vem sem marca.
      expect(dayOf(r, '2026-11-05')).toMatchObject({ chuvaNoDiaMm: 3, chuvaNoPicoMm: 1.5, chuvaPicoManhaMm: 1.5, chuvaPicoTardeMm: 0, marcas: null });
      expect(r.resumo.chuvaForteNoPico).toBe(1);
      expect(r.resumo.maiorChuvaNoPicoEmDiaUtil).toEqual({ dia: '2026-11-12', picoMm: 8, manhaMm: 6, tardeMm: 2, forte: true });
      expect(r.resumo.maiorChuvaNoDia).toEqual({ dia: '2026-11-12', mm: 21.4, picoMm: 8 });
      expect(r.regras.chuva).toContain('5 mm');
    });

    it('chuva forte pela soma das janelas traz sempre a divisão entre manhã e tarde', async () => {
      const w = november();
      w.rain.set('2026-11-18', [2.7, 3.8, 19]);
      const r = await build(w).run({ ...NOVEMBER, dias: ['2026-11-18'] });
      expect(r.resumo.diasAtipicos.find((d: any) => d.dia === '2026-11-18').motivos[0]).toBe('chuva forte no pico: 6,5 mm somando manhã 2,7 mm e tarde 3,8 mm, 19 mm no dia');
      expect(crossOf(r, '2026-11-18').rua.resumo).toContain('chuva forte no pico: 6,5 mm somando manhã 2,7 mm e tarde 3,8 mm (19 mm no dia)');
    });

    it('chuva volumosa fora do pico é dia atípico e a frase do dia mostra o total, não só o pico', async () => {
      const w = november();
      w.rain.set('2026-11-18', [0, 0, 22.9]);
      w.rain.set('2026-11-19', [0.2, 0, 10.9]);
      const r = await build(w).run({ ...NOVEMBER, dias: ['2026-11-18', '2026-11-19'] });
      expect(HEAVY_DAY_MM).toBe(20);
      expect(dayOf(r, '2026-11-18').marcas).toBe('chuva volumosa');
      expect(r.resumo.chuvaVolumosaNoDia).toBe(2);
      expect(r.resumo.diasAtipicos.find((d: any) => d.dia === '2026-11-18').motivos).toEqual(['chuva volumosa no dia: 22,9 mm, nada no horário de pico']);
      expect(crossOf(r, '2026-11-18').rua.resumo).toMatch(/^chuva volumosa no dia: 22,9 mm, nada no horário de pico; /);
      // Abaixo de 20 mm não é atípico, mas o total do dia vai na frase ao lado do pico.
      expect(crossOf(r, '2026-11-19').rua.resumo).toMatch(/^10,9 mm de chuva no dia, 0,2 mm no horário de pico, abaixo de chuva forte no pico; /);
      expect(r.resumo.diasAtipicos.some((d: any) => d.dia === '2026-11-19')).toBe(false);
    });

    it('sábado e domingo não levam a marca de chuva forte no pico: a regra é de dia útil', async () => {
      const w = november();
      w.rain.set('2026-11-14', [3.3, 2.7, 7.6]);
      const r = await build(w).run({ ...NOVEMBER, dias: ['2026-11-14'] });
      expect(dayOf(r, '2026-11-14')).toMatchObject({ semana: 'sáb', chuvaNoPicoMm: 6 });
      expect(dayOf(r, '2026-11-14').marcas).not.toContain('chuva forte');
      expect(r.resumo.chuvaForteNoPico).toBe(1);
      expect(r.resumo.diasAtipicos.some((d: any) => d.dia === '2026-11-14')).toBe(false);
      expect(crossOf(r, '2026-11-14').rua.resumo).toContain('7,6 mm de chuva no dia, 6 mm no horário de pico (a regra de chuva forte no pico vale para dia útil)');
    });

    it('lê pelo caminho do cartão: a fonte completa os dias que faltam antes da leitura', async () => {
      const w = november();
      const rain = {
        // A fonte grava os dias que faltavam (25 a 27/11), como faz o serviço da chuva.
        days: jest.fn(async (from: string, to: string) => {
          for (const d of eachDay(from, to)) if (!w.rain.has(d)) w.rain.set(d, [0, 0, 1.2]);
          return [];
        }),
        now: jest.fn(async () => ({ hour: '11:00', lastHourMm: 0.4, todayMm: 3.2 })),
      };
      const r = await build(w, { now: '2026-11-28', rain }).run({ de: '2026-11-23', ate: '2026-11-28' });
      // Até ontem: o dia de hoje não fecha na tabela.
      expect(rain.days).toHaveBeenCalledWith('2026-11-23', '2026-11-27');
      expect(dayOf(r, '2026-11-26').chuvaNoDiaMm).toBe(1.2);
      expect(r.cobertura.chuva).toMatchObject({ ate: '2026-11-27', diasSemDadoNoPeriodo: 0 });
      expect(r.cobertura.aviso).not.toContain('chuva');
      // Hoje: a chuva até agora, marcada como dia em andamento, nunca como "não choveu".
      expect(dayOf(r, '2026-11-28')).toMatchObject({ chuvaNoDiaMm: 'sem dado', marcas: expect.stringContaining('chuva de hoje até 11:00: 3,2 mm (dia em andamento)') });
      expect(r.notas.join(' ')).toContain('Chuva de hoje até 11:00: 3,2 mm');
    });

    it('fonte da chuva fora do ar: vale o que já está gravado, com a cobertura escrita', async () => {
      const rain = { days: jest.fn(async () => Promise.reject(new Error('HTTP 502'))), now: jest.fn(async () => null) };
      const r = await build(november(), { now: '2026-11-28', rain }).run({ de: '2026-11-23', ate: '2026-11-28' });
      expect(dayOf(r, '2026-11-24').chuvaNoDiaMm).toBe(0);
      expect(dayOf(r, '2026-11-26').chuvaNoDiaMm).toBe('sem dado');
      // Hoje não conta como falta de medição: só os dias fechados que ficaram sem leitura.
      expect(r.cobertura.chuva).toMatchObject({ ate: '2026-11-24', diasSemDadoNoPeriodo: 3, quais: '25/11 a 27/11' });
      expect(r.notas.join(' ')).toContain('a chuva de hoje só é gravada amanhã');
      expect(r.notas.join(' ')).toContain('Nota interna (não repita ao usuário)');
    });
  });

  describe('trânsito', () => {
    it('dia de trânsito pesado: a média da Zona Oeste ao lado do normal dela, e a maior lentidão da cidade à parte', async () => {
      const r = await build(november()).run(NOVEMBER);
      // A maior leitura da cidade em cada janela; fora do pico não entra (a leitura do meio-dia é 9999).
      expect(dayOf(r, '2026-11-10')).toMatchObject({ oesteMediaPicoKm: 130, normalMediaPicoKm: 100, transitoVsNormalPct: 30, cidadeMaiorManhaKm: 600, cidadeMaiorTardeKm: 760, marcas: 'trânsito pesado' });
      expect(dayOf(r, '2026-11-10').normalDias).toBeGreaterThanOrEqual(30);
      // 24% acima fica abaixo da regra: sem a marca de pesado.
      expect(dayOf(r, '2026-11-17')).toMatchObject({ oesteMediaPicoKm: 124, normalMediaPicoKm: 100, transitoVsNormalPct: 24, marcas: null });
      expect(r.resumo.transitoPesado).toBe(1);
      expect(r.resumo.maiorTransitoEmDiaUtil).toEqual({ dia: '2026-11-10', oesteMediaPicoKm: 130, normalMediaPicoKm: 100, vsNormalPct: 30, pesado: true });
      // O número que se compara com o normal é a média; a regra diz isso e dá o horário das leituras.
      expect(r.regras.transito).toContain('fechamento das 6h às 9h30 e das 16h às 19h30');
      expect(r.regras.transito).toContain('nunca os compare com normalMediaPicoKm');
      expect(r.regras.transito).toContain('25% ou mais acima do normal');
      // Nenhum campo com o maior valor da Zona Oeste: ele se confundia com a base do percentual.
      expect(JSON.stringify(r)).not.toMatch(/oesteManhaKm|oesteTardeKm|normalDoTransitoKm/);
    });

    it('o normal de um dia não muda com a data da consulta nem com o que veio depois dele', async () => {
      const early = await build(november(), { now: '2026-11-18' }).run({ de: '2026-11-16', ate: '2026-11-18' });
      const w = november();
      // O resto do mês com o trânsito pela metade (semana fraca): o dia 17 não pode virar pesado por isso.
      for (const d of eachDay('2026-11-18', '2026-11-30')) if (w.slow.has(d)) w.slow.set(d, 50);
      const late = await build(w, { now: '2026-12-05' }).run(NOVEMBER);
      expect(dayOf(late, '2026-11-17')).toEqual(dayOf(early, '2026-11-17'));
      expect(dayOf(late, '2026-11-17')).toMatchObject({ normalMediaPicoKm: 100, transitoVsNormalPct: 24, marcas: null });
    });

    it('feriado e emenda não entram no normal, e feriado não leva a marca de pesado', async () => {
      const w = november();
      // Feriados de segunda a sexta com trânsito de exceção nas oito semanas antes de 23/11.
      for (const d of ['2026-10-12', '2026-11-02', '2026-11-20']) w.slow.set(d, 400);
      const r = await build(w).run({ ...NOVEMBER, dias: ['2026-11-20'] });
      expect(dayOf(r, '2026-11-23')).toMatchObject({ normalMediaPicoKm: 100, transitoVsNormalPct: 0 });
      expect(dayOf(r, '2026-11-20')).toMatchObject({ transitoVsNormalPct: 300, marcas: 'chuva provisória; feriado: Consciência Negra' });
      expect(r.resumo.transitoPesado).toBe(1);
      expect(crossOf(r, '2026-11-20').rua.resumo).toContain('trânsito 300% acima do normal de dia útil');
    });

    it('sábado e domingo: os km ao lado do normal do dia e do dia útil, sem percentual sobre base pequena', async () => {
      const w = november();
      w.slow.set('2026-11-07', 38);
      const r = await build(w).run({ de: '2026-11-03', ate: '2026-11-09' });
      expect(dayOf(r, '2026-11-07')).toMatchObject({ semana: 'sáb', oesteMediaPicoKm: 38, normalMediaPicoKm: 20, transitoVsNormalPct: null });
      expect(dayOf(r, '2026-11-07').marcas).toContain('sem percentual');
      expect(crossOf(r, '2026-11-07').rua.resumo).toBe('não choveu; trânsito de sábado: Zona Oeste com 38 km de lentidão média no pico (sábado normal: 20 km; dia útil normal: 100 km)');
      expect(r.resumo.diasAtipicos).toEqual([]);
    });

    it('hoje, com o pico da tarde aberto, não se compara com o normal nem entra no maior trânsito', async () => {
      const w = november();
      w.slow.set('2026-11-27', 200);
      // 12h em São Paulo: a média do pico de hoje ainda está pela metade.
      const open = await build(w, { now: '2026-11-27T15:00:00Z' }).run({ de: '2026-11-23', ate: '2026-11-27' });
      expect(dayOf(open, '2026-11-27')).toMatchObject({ oesteMediaPicoKm: null, transitoVsNormalPct: null, cidadeMaiorManhaKm: 880 });
      expect(dayOf(open, '2026-11-27').marcas).toContain('dia em andamento (leituras até 19:30)');
      expect(open.resumo.transitoPesado).toBe(0);
      expect(open.resumo.maiorTransitoEmDiaUtil.dia).not.toBe('2026-11-27');
      expect(crossOf(open, '2026-11-27').rua.resumo).toContain('trânsito de hoje em andamento (leituras até 19:30): ainda sem comparação com o normal');
      // 20h30 em São Paulo: o pico fechou, o dia já se compara, com a ressalva de que é hoje.
      const closed = await build(w, { now: '2026-11-27T23:30:00Z' }).run({ de: '2026-11-23', ate: '2026-11-27' });
      expect(dayOf(closed, '2026-11-27')).toMatchObject({ oesteMediaPicoKm: 200, transitoVsNormalPct: 100 });
      expect(dayOf(closed, '2026-11-27').marcas).toContain('trânsito pesado; dia de hoje, leituras até 19:30');
      expect(crossOf(closed, '2026-11-27').rua.resumo).toContain('(dia de hoje, leituras até 19:30)');
    });
  });

  describe('calendário', () => {
    it('feriado e tipo do dia vêm do calendário de São Paulo', async () => {
      const r = await build(november()).run(NOVEMBER);
      expect(dayOf(r, '2026-11-02')).toMatchObject({ semana: 'seg', marcas: 'feriado: Finados' });
      // Dia recente, ainda sujeito a revisão da fonte: a marca vem junto.
      expect(dayOf(r, '2026-11-20')).toMatchObject({ semana: 'sex', marcas: 'chuva provisória; feriado: Consciência Negra' });
      expect(dayOf(r, '2026-11-03').marcas).toBeNull();
      expect(r.resumo.feriados).toBe(3);
      expect(r.resumo.pontosFacultativos).toBeUndefined();
    });

    it('ponto facultativo e eleição não contam como feriado', async () => {
      const r = await build(november(), { now: '2027-01-10' }).run({ de: '2026-12-21', ate: '2026-12-27' });
      expect(dayOf(r, '2026-12-24').marcas).toBe('ponto facultativo: Véspera de Natal');
      expect(dayOf(r, '2026-12-25').marcas).toBe('feriado: Natal');
      expect(r.resumo).toMatchObject({ feriados: 1, pontosFacultativos: 1 });
      expect(crossOf(r, '2026-12-24').pontoFacultativo).toBe('Véspera de Natal');
      expect(crossOf(r, '2026-12-24').feriado).toBeUndefined();
      const october = await build(november()).run({ de: '2026-10-01', ate: '2026-10-07', operacao: false });
      expect(dayOf(october, '2026-10-04').marcas).toContain('data especial: Eleições (1º turno)');
      expect(october.resumo).toMatchObject({ feriados: 0, datasEspeciais: 1 });
    });
  });

  it('os dias atípicos: dias úteis do mais forte para o mais fraco; só calendário fica por último', async () => {
    const w = november();
    // Domingo de chuva volumosa: entra depois dos dias úteis, mesmo sendo o mais forte.
    w.rain.set('2026-11-08', [9.8, 8.2, 36.4]);
    const r = await build(w).run(NOVEMBER);
    expect(r.resumo.diasAtipicos.map((d: any) => d.dia)).toEqual(['2026-11-12', '2026-11-10', '2026-11-08', '2026-11-02', '2026-11-15', '2026-11-20']);
    expect(r.resumo.diasAtipicos[0].motivos[0]).toBe('chuva forte no pico: 8 mm somando manhã 6 mm e tarde 2 mm, 21,4 mm no dia');
    expect(r.resumo.diasAtipicos[1].motivos[0]).toBe('trânsito pesado: 30% acima do normal (Zona Oeste com 130 km de lentidão média no pico, normal de 100 km)');
    expect(r.resumo.diasAtipicos[2].motivos[0]).toBe('chuva volumosa no dia: 36,4 mm, 18 mm no horário de pico');
    expect(r.resumo.diasAtipicos[3].motivos[0]).toBe('feriado: Finados');
  });

  describe('dia sem dado e cobertura', () => {
    it('dia sem medição vem como "sem dado", nunca como zero, e a cobertura diz até quando há dado', async () => {
      const r = await build(november()).run({ ...NOVEMBER, operacao: false });
      expect(r.dias.linhas).toHaveLength(30);
      expect(dayOf(r, '2026-11-26')).toMatchObject({ oesteMediaPicoKm: 'sem dado', transitoVsNormalPct: null, cidadeMaiorTardeKm: null });
      expect(dayOf(r, '2026-11-25')).toMatchObject({ chuvaNoDiaMm: 'sem dado', chuvaNoPicoMm: null });
      expect(dayOf(r, '2026-11-30').chuvaNoDiaMm).toBe('sem dado');
      expect(r.cobertura.chuva).toEqual({ de: '2026-09-01', ate: '2026-11-24', diasSemDadoNoPeriodo: 6, quais: '25/11 a 30/11' });
      expect(r.cobertura.transito).toMatchObject({ ate: '2026-11-30', diasSemDadoNoPeriodo: 1, quais: '26/11' });
      expect(r.cobertura.aviso).toContain('Chuva medida até 24/11.');
      expect(r.cobertura.aviso).not.toMatch(/sem medição em/);
      // A frase que o modelo repete só traz a data: nada de mecânica.
      expect(usesCoverageJargon(r.cobertura.aviso)).toBe(false);
      expect(r.resumo.diasComChuvaMedida).toBe(24);
      expect(r.resumo.diasComTransitoMedido).toBe(29);
      // O total de chuva soma só os dias medidos.
      expect(r.resumo.chuvaTotalMm).toBe(24.4);
    });

    it('período sem medição nenhuma: tudo "sem dado", sem dia atípico inventado', async () => {
      const r = await build(november(), { now: '2027-03-20' }).run({ de: '2027-03-01', ate: '2027-03-05' });
      expect(r.dias.linhas).toHaveLength(5);
      for (const d of r.dias.linhas) {
        expect(asObject(r.dias, d[0])).toMatchObject({ chuvaNoDiaMm: 'sem dado', oesteMediaPicoKm: 'sem dado' });
      }
      expect(r.resumo.chuvaForteNoPico).toBe('sem dado');
      expect(r.resumo.transitoPesado).toBe('sem dado');
      expect(r.resumo.diasAtipicos).toEqual([]);
      expect(r.resumo.semDiaAtipico).toContain('0 com chuva medida');
      expect(r.cobertura.aviso).toContain('Sem dados de chuva para este período. Chuva medida até 24/11/2026.');
      expect(r.cobertura.aviso).toContain('Sem dados de lentidão do trânsito para este período');
    });

    it('tabelas vazias: diz que não há medição gravada, sem afirmar que não choveu', async () => {
      const empty: World = { rain: new Map(), slow: new Map(), noTraffic: new Set(), lost: new Map(), failures: new Map(), planned: new Map(), notReady: new Map(), failuresLast: null, tripsLast: null, kmLast: null };
      const r = await build(empty).run({ de: '2026-11-03', ate: '2026-11-04' });
      expect(r.cobertura.chuva).toEqual({ semMedicaoGravada: true });
      expect(r.cobertura.aviso).toContain('Não há chuva gravada em data nenhuma');
      expect(r.dias.linhas.every((l: any[]) => l[2] === 'sem dado')).toBe(true);
      expect(JSON.stringify(r.operacaoNosDias)).not.toContain('não choveu');
    });

    it('cada fonte falha sozinha: sem a conta do trânsito, a chuva e os km medidos seguem', async () => {
      for (const traffic of [false, 'fail'] as const) {
        const r = await build(november(), { traffic }).run(NOVEMBER);
        expect(dayOf(r, '2026-11-12')).toMatchObject({ chuvaNoDiaMm: 21.4, marcas: expect.stringContaining('chuva forte no pico') });
        expect(dayOf(r, '2026-11-10')).toMatchObject({ oesteMediaPicoKm: null, transitoVsNormalPct: null, cidadeMaiorTardeKm: 760 });
        expect(r.resumo.transitoPesado).toBe('sem dado');
        expect(dayOf(r, '2026-11-02').marcas).toContain('feriado: Finados');
      }
      const failed = await build(november(), { traffic: 'fail' }).run(NOVEMBER);
      expect(failed.notas.join(' ')).toContain('A relação do trânsito com o normal não pôde ser calculada agora');
    });

    it('consulta da chuva fora do ar: o trânsito e o calendário seguem, e o aviso não vira "não há medição"', async () => {
      const { run, prisma } = build(november());
      prisma.rainDay.findMany.mockRejectedValueOnce(new Error('connection terminated unexpectedly'));
      const r = await run(NOVEMBER);
      expect(r.cobertura.chuva).toEqual({ consultaIndisponivelAgora: true });
      expect(r.notas.join(' ')).toContain('a consulta da chuva não respondeu agora');
      expect(r.notas.join(' ')).toContain('NÃO repita esta consulta com os mesmos argumentos');
      expect(r.notas.join(' ')).not.toMatch(/tente de novo|diga só que a consulta/i);
      expect(dayOf(r, '2026-11-10').marcas).toBe('trânsito pesado');
      expect(JSON.stringify(r)).not.toContain('connection terminated');
    });

    it('falha inesperada vira erro em português, sem detalhe técnico', async () => {
      const { run, prisma } = build(november());
      prisma.trafficReading.findMany.mockResolvedValueOnce([{ date: null, slot: '06:00', oeste: 1, cidadeToda: 1 }] as never);
      const r = await run(NOVEMBER);
      expect(r.erro).toContain('não respondeu agora');
      expect(r.erro).toContain('não quer dizer que o sistema não tem esses dados');
      // A mesma orientação das outras consultas: não repetir igual e não narrar a falha ao usuário.
      expect(r.erro).toContain('NÃO repita esta consulta com os mesmos argumentos');
      expect(r.erro).not.toMatch(/tente de novo/i);
      expect(JSON.stringify(r)).not.toMatch(/TypeError|undefined|null \(/);
    });
  });

  it('sem datas, vale o mês corrente até o último dia medido', async () => {
    const w = november();
    const { run, prisma } = build(w, { now: '2026-11-28' });
    const r = await run();
    expect(r.periodo).toEqual({ de: '2026-11-01', ate: '2026-11-28' });
    expect(prisma.rainDay.findMany).toHaveBeenCalledTimes(1);
    // Com a medição parada em outro mês, o período segue até hoje e os dias vêm "sem dado".
    const later = await build(w, { now: '2026-12-05' }).run();
    expect(later.periodo).toEqual({ de: '2026-12-01', ate: '2026-12-05' });
    expect(later.dias.linhas.every((l: any[]) => l[2] === 'sem dado')).toBe(true);
  });

  it('período que passa de hoje é cortado em hoje; longo demais volta como erro legível', async () => {
    const { run } = build(november(), { now: '2026-11-20' });
    const cut = await run(NOVEMBER);
    expect(cut.periodo.ate).toBe('2026-11-20');
    expect(cut.notas.join(' ')).toContain('vai até 20/11');
    const long = await run({ de: '2026-08-01', ate: '2026-11-20' });
    expect(long.erro).toContain(`${STREET_MAX_DAYS} dias`);
    expect(long.dias).toBeUndefined();
  });

  describe('cruzamento com a operação', () => {
    it('dia de chuva forte: as perdidas do dia ao lado do normal, sem conta para a IA fazer', async () => {
      const r = await build(november()).run(NOVEMBER);
      const d = crossOf(r, '2026-11-12');
      expect(d.porque).toEqual(['dia atípico na rua', 'mais viagens perdidas do período']);
      expect(d.rua).toEqual({ resumo: 'chuva forte no pico: 8 mm somando manhã 6 mm e tarde 2 mm (21,4 mm no dia); trânsito igual ao normal, sem chegar a trânsito pesado (Zona Oeste: 100 km de lentidão média no pico, normal de 100 km)' });
      // O normal sai de 18 dias: os 21 dias úteis de novembro sem os feriados de 02 e 20/11 e sem o próprio dia.
      expect(d.normalDias).toBe(18);
      expect(d.viagensPerdidas).toEqual({ dia: 120, normal: 50, vsNormalPct: 140, programadas: 1000 });
      expect(d.quebras).toEqual({ dia: 10, normal: 10, vsNormalPct: 0 });
      expect(d.kmFrota).toEqual({ dia: 90_000, normal: 90_000, vsNormalPct: 0 });
      expect(d.retidosNaSaida).toEqual({ dia: 20, normal: 20, vsNormalPct: 0 });
      expect(d.disponibilidadePct).toEqual({ dia: 95, normal: 95, meta: 93 });
      // A ferramenta não repete a frase do cartão nem afirma causa: só o fato medido.
      expect(JSON.stringify(r)).not.toMatch(/causa externa provável|não a manutenção/i);
    });

    it('dia de trânsito pesado e pior dia de quebras: quebras, retidos e disponibilidade contra o normal', async () => {
      const r = await build(november()).run(NOVEMBER);
      const d = crossOf(r, '2026-11-10');
      expect(d.porque).toContain('mais quebras do período');
      expect(d.rua.resumo).toBe('não choveu; trânsito pesado: 30% acima do normal (Zona Oeste: 130 km de lentidão média no pico, normal de 100 km)');
      expect(d.quebras).toEqual({ dia: 30, normal: 10, vsNormalPct: 200 });
      expect(d.retidosNaSaida).toEqual({ dia: 44, normal: 20, vsNormalPct: 120 });
      expect(d.disponibilidadePct).toEqual({ dia: 90, normal: 95, meta: 93 });
      expect(d.normalDias).toBe(18);
    });

    it('o normal não inclui o próprio dia nem feriado, e busca as semanas anteriores quando o mês tem poucos dias', async () => {
      const w = november();
      // Três sábados comuns em novembro (07, 14 e 28; o 21 é emenda do feriado de 20/11).
      w.failures.set('2026-11-14', 40);
      w.failures.set('2026-11-21', 999);
      const r = await build(w).run({ ...NOVEMBER, dias: ['2026-11-14', '2026-11-03'] });
      // Sem o próprio dia sobram dois sábados em novembro: entram os de outubro (o quadro do mês anterior).
      expect(crossOf(r, '2026-11-14').quebras).toMatchObject({ dia: 40, normal: 4, vsNormalPct: 900 });
      expect(crossOf(r, '2026-11-14').normalDias).toBeGreaterThanOrEqual(5);
      // Em mês em andamento com 2 dias úteis lançados, o normal vem das 8 semanas anteriores.
      const start = await build(november(), { now: '2026-11-04' }).run({ de: '2026-11-01', ate: '2026-11-04' });
      expect(crossOf(start, '2026-11-03').quebras).toMatchObject({ dia: 10, normal: 10 });
      expect(crossOf(start, '2026-11-03').normalDias).toBeGreaterThanOrEqual(20);
      // Hoje não tem normal de si mesmo e avisa que está em andamento.
      expect(crossOf(start, '2026-11-04').obs).toContain('Dia em andamento');
    });

    it('dia pedido sem nada atípico: a rua não explica, e isso vem escrito com os números', async () => {
      const r = await build(november()).run({ ...NOVEMBER, dias: ['2026-11-18', '2026-12-01'] });
      const d = crossOf(r, '2026-11-18');
      expect(d.porque).toEqual(['dia pedido']);
      expect(d.rua.resumo).toBe('não choveu; trânsito igual ao normal, sem chegar a trânsito pesado (Zona Oeste: 100 km de lentidão média no pico, normal de 100 km)');
      expect(r.diasForaDoPeriodo).toEqual(['2026-12-01']);
    });

    it('dia sem chuva gravada no cruzamento: "sem dado", nunca "não choveu"', async () => {
      const r = await build(november()).run({ ...NOVEMBER, dias: ['2026-11-26'] });
      expect(crossOf(r, '2026-11-26').rua).toEqual({ resumo: 'chuva sem dado gravado neste dia; trânsito sem dado gravado neste dia' });
    });

    it('feriado só fica sem normal quando as viagens programadas mostram tabela própria', async () => {
      // 20/11 com as mesmas viagens programadas de um dia útil: compara, e a nota diz isso.
      const same = crossOf(await build(november()).run(NOVEMBER), '2026-11-20');
      expect(same.feriado).toBe('Consciência Negra');
      expect(same.obs).toBe('Feriado com a programação de dia útil comum (1.000 viagens programadas).');
      expect(same.quebras).toMatchObject({ dia: 10, normal: 10 });
      // Com a tabela reduzida, não há normal: comparar com dia comum enganaria.
      const w = november();
      w.planned.set('2026-11-20', 500);
      const own = crossOf(await build(w).run(NOVEMBER), '2026-11-20');
      expect(own.obs).toBe('Feriado com tabela própria (500 viagens programadas, contra 1.000 de um dia útil comum): não há normal para comparar.');
      expect(own.quebras).toEqual({ dia: 10, normal: null });
      expect(own.viagensPerdidas).toEqual({ dia: 50, normal: null, programadas: 500 });
      // Sem viagem lançada no dia, a ferramenta não afirma nem uma coisa nem outra.
      w.tripsLast = '2026-11-19';
      const unknown = crossOf(await build(w).run(NOVEMBER), '2026-11-20');
      expect(unknown.obs).toContain('sem viagens programadas lançadas para dizer se o dia rodou tabela própria');
      expect(unknown.quebras).toEqual({ dia: 10, normal: null });
    });

    it('depois do último lançamento, quebras, viagens, retidos e disponibilidade vêm "sem dado" e ficam fora do normal', async () => {
      const w = november();
      w.failuresLast = '2026-11-16';
      w.tripsLast = '2026-11-13';
      // O estado arrastado dos dias sem ficha: não é medição e não pode contaminar o normal.
      for (const d of eachDay('2026-11-17', '2026-11-30')) w.notReady.set(d, 999);
      const r = await build(w).run({ ...NOVEMBER, dias: ['2026-11-18', '2026-11-11'] });
      const d = crossOf(r, '2026-11-18');
      expect(d.quebras).toBe('sem dado');
      expect(d.viagensPerdidas).toBe('sem dado');
      expect(d.retidosNaSaida).toBe('sem dado');
      expect(d.disponibilidadePct).toBe('sem dado');
      expect(d.kmFrota.dia).toBe(90_000);
      expect(crossOf(r, '2026-11-11').retidosNaSaida).toMatchObject({ dia: 20, normal: 20, vsNormalPct: 0 });
      expect(JSON.stringify(r.operacaoNosDias)).not.toContain('999');
      expect(r.cobertura.operacao).toEqual({ quebrasAte: '2026-11-16', viagensAte: '2026-11-13', kmAte: '2026-11-30', disponibilidadeAte: '2026-11-16' });
      expect(r.notas.join(' ')).toContain('Quebras atualizadas até 16/11');
      expect(r.notas.join(' ')).toContain('Viagens atualizadas até 13/11');
      expect(r.notas.join(' ')).toContain('Retidos na saída e disponibilidade atualizados até 16/11');
    });

    it('quebra de dia ainda sem km entra no ranking e no normal das quebras', async () => {
      const w = november();
      // O km chegou até 20/11 e as fichas até 30/11: o pior dia de quebras está no trecho sem km.
      w.kmLast = '2026-11-20';
      w.failures.set('2026-11-25', 99);
      const r = await build(w).run(NOVEMBER);
      const d = crossOf(r, '2026-11-25');
      expect(d.porque).toContain('mais quebras do período');
      expect(d.quebras).toEqual({ dia: 99, normal: 10, vsNormalPct: 890 });
      expect(d.normalDias).toBe(18);
      expect(d.kmFrota).toBe('sem dado');
      expect(d.viagensPerdidas).toBe('sem dado');
      expect(d.retidosNaSaida).toBe('sem dado');
      expect(r.cobertura.operacao).toMatchObject({ quebrasAte: '2026-11-30', kmAte: '2026-11-20', disponibilidadeAte: '2026-11-20' });
    });

    it('sem os serviços da operação, a rua sai inteira e a nota diz o que ficou de fora', async () => {
      const r = await build(november(), { board: false, availability: false }).run({ de: '2026-11-09', ate: '2026-11-13' });
      expect(r.dias.linhas).toHaveLength(5);
      expect(r.operacaoNosDias.every((d: any) => d.quebras === undefined && d.retidosNaSaida === undefined && d.rua.resumo)).toBe(true);
      expect(r.notas.join(' ')).toContain('indisponíveis nesta consulta');
    });

    it('período de até uma semana leva a operação de todos os dias', async () => {
      const r = await build(november()).run({ de: '2026-11-16', ate: '2026-11-18' });
      expect(r.operacaoNosDias.map((d: any) => d.dia)).toEqual(['2026-11-16', '2026-11-17', '2026-11-18']);
      expect(crossOf(r, '2026-11-17').porque).toEqual(['dia do período']);
      expect(crossOf(r, '2026-11-17').rua.resumo).toBe('não choveu; trânsito 24% acima do normal, sem chegar a trânsito pesado (Zona Oeste: 124 km de lentidão média no pico, normal de 100 km)');
    });

    it('a operação cobre no máximo dois meses por consulta, e a nota diz quais', async () => {
      const { run, board, availability } = build(november());
      const r = await run({ de: '2026-09-20', ate: '2026-11-15' });
      // Os dois meses mais recentes do período, mais o anterior só como base do normal.
      expect(board.board.mock.calls.map((c) => c[0])).toEqual(['2026-09', '2026-10', '2026-11']);
      expect(availability.days).toHaveBeenCalledTimes(1);
      expect(r.operacaoNosDias.every((d: any) => d.dia >= '2026-10-01')).toBe(true);
      expect(r.notas.join(' ')).toContain('Os números da operação vêm só de 10/2026 e 11/2026');
      // Dia pedido num mês mais antigo puxa a operação para ele.
      const asked = await build(november()).run({ de: '2026-09-20', ate: '2026-11-15', dias: ['2026-09-22'] });
      expect(crossOf(asked, '2026-09-22').porque).toContain('dia pedido');
      expect(asked.notas.join(' ')).toContain('09/2026 e 11/2026');
    });

    it('operacao: false não consulta o quadro nem a disponibilidade', async () => {
      const { run, board, availability } = build(november());
      const r = await run({ de: '2026-11-09', ate: '2026-11-13', operacao: false });
      expect(r.operacaoNosDias).toBeUndefined();
      expect(board.board).not.toHaveBeenCalled();
      expect(availability.days).not.toHaveBeenCalled();
    });
  });

  it('dois meses cheios de dia atípico cabem no teto da resposta (14 mil caracteres) sem perder dia nenhum', async () => {
    const w = november();
    for (const d of eachDay('2026-10-01', '2026-11-24')) w.rain.set(d, [4, 3 + (weekday(d) % 3), 30]);
    for (const d of eachDay('2026-10-01', '2026-11-30')) if (isWorkday(d) && weekday(d) % 2) w.slow.set(d, 180);
    const r = await build(w).run({ de: '2026-10-01', ate: '2026-11-30', dias: eachDay('2026-11-01', '2026-11-10') });
    const size = JSON.stringify({ tool: 'contexto_da_rua', ...r }).length;
    expect(size).toBeLessThan(14_000);
    // Os dias atípicos mais fortes seguem no resumo, e os mais fracos são contados.
    expect(r.resumo.diasAtipicos.length).toBeGreaterThanOrEqual(6);
    expect(r.resumo.diasAtipicos.length).toBeLessThanOrEqual(STREET_ATYPICAL_LISTED);
    expect(r.resumo.maisDiasAtipicos).toContain('dias atípicos mais fracos fora da lista');
    expect(r.operacaoNosDias.length).toBeLessThanOrEqual(14);
    // Os dias pedidos entram primeiro no cruzamento e são os últimos a sair no corte por tamanho.
    expect(r.operacaoNosDias.filter((d: any) => d.porque.includes('dia pedido')).length).toBeGreaterThanOrEqual(8);
    if (r.operacaoNosDias.length < 14) expect(r.maisDiasDaOperacao).toContain('ficaram de fora por tamanho');
    // Todo dia do período tem chuva e trânsito na resposta: inteiro em "dias" ou resumido em "outrosDias".
    const listed = new Set([...r.dias.linhas, ...(r.outrosDias?.linhas ?? [])].map((l: any[]) => l[0]));
    expect(listed.size).toBe(61);
    if (r.outrosDias) {
      expect(r.diasResumidos).toContain('"outrosDias"');
      expect(asObject(r.outrosDias, '2026-10-20')).toMatchObject({ chuvaNoDiaMm: 30 });
    }
  });

  it('nenhum texto da resposta diz que o sistema não registra chuva ou trânsito', async () => {
    const r = await build(november()).run(NOVEMBER);
    const { tool } = build(november());
    for (const text of [JSON.stringify(r), tool.description]) {
      for (const sentence of text.split(/[.:;]\s/)) {
        if (/não (registra|tem|guarda|coleta|mede)/i.test(sentence)) expect(sentence).not.toMatch(/chuva|trânsito|lentidão/i);
      }
    }
    // O que de fato não há: sem "acidente" solto, porque colisão chega do CCO e não é guardada.
    expect(r.regras.naoRegistrado).toBe(
      'O sistema não registra greve, paralisação, obra, bloqueio de via nem manifestação. Colisão e vandalismo chegam nas ocorrências do CCO, mas não são guardados, por não serem falha de manutenção: também não há número deles.',
    );
    expect(r.regras.leitura).toContain('coincidência medida, não causa provada');
  });
});
