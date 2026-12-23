import { z } from 'zod';
import type { BoardDay, MetricsBoard } from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AvailabilityDay } from '../../metrics/availability.service';
import { holidayName } from '../../metrics/calendar';
import { isoDay } from '../../consumption/consumption.calc';
import { HEAVY_PEAK_MM, isHeavyPeakRain } from '../../dashboard/rain-notes';
import { HEAVY_TRAFFIC_RATIO, isHeavyTraffic } from '../../dashboard/traffic-notes';
import type { IaToolDef } from '../ia-tools.service';
import { internalNote } from './common';

/**
 * contexto_da_rua: o que o sistema mede fora da garagem, dia a dia, para a ia.Transppass
 * responder "o que aconteceu em tal dia ou mês" com fato: a chuva medida na região da garagem
 * (tabela rain_days), a lentidão do trânsito medida pela CET (tabela traffic_readings) e o
 * calendário (útil, sábado, domingo, feriado, ponto facultativo). Para os dias atípicos, os
 * piores dias da operação e os dias que o chamador indicar (todos, em período de até uma
 * semana), a ferramenta devolve os números da operação do dia ao lado do normal.
 *
 * Três cuidados que valem para tudo aqui:
 * - o normal de um dia não depende de quando a pergunta é feita: sai de dias anteriores ao dia
 *   (trânsito) ou de dias do mesmo mês sem o próprio dia (operação), sempre sem feriado;
 * - dia sem medição ou sem lançamento é "sem dado", nunca zero nem número repetido;
 * - cada fonte falha sozinha: a chuva sai mesmo se o trânsito não responder.
 * O sistema calcula, a IA só redige.
 */

export interface StreetContextDeps {
  prisma: PrismaService;
  /** A lentidão média da Zona Oeste no pico por dia: a mesma conta do cartão de consumo. Sem ela, o trânsito vem sem a relação com o normal. */
  traffic?: { oestePeakByDay(from: string, to: string): Promise<Map<string, number>> };
  /** A chuva: completa na fonte os dias que faltam (o mesmo caminho do cartão Viagens perdidas) e dá a leitura de hoje. */
  rain?: { days(from: string, to: string): Promise<unknown>; now(): Promise<{ hour: string; todayMm: number } | null> };
  /** O quadro do mês (quebras, km, viagens por dia). Sem ele, a operação fica de fora. */
  board?: { board(month?: string): Promise<MetricsBoard> };
  /** A disponibilidade por dia (carros retidos na saída). Sem ela, fica de fora. */
  availability?: { days(fromIso: string, toIso: string): Promise<AvailabilityDay[]> };
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
const DAY_MS = 86_400_000;
/** Teto do período de uma consulta (dois meses inteiros): acima disto a resposta não cabe. */
export const STREET_MAX_DAYS = 62;
/** Quantos dias o chamador pode indicar para o cruzamento com a operação. */
export const STREET_MAX_ASKED_DAYS = 10;
/** Dias atípicos que levam os números da operação (os mais fortes primeiro). */
const CROSS_ATYPICAL = 6;
/** Teto de dias no cruzamento: primeiro os pedidos, depois os atípicos, depois os piores da operação. */
const CROSS_MAX = 14;
/** A operação é consultada em no máximo tantos meses por chamada (cada mês é um quadro inteiro). */
const CROSS_MONTHS = 2;
/** Período de até tantos dias leva a operação de todos os dias. */
const SHORT_PERIOD = 7;
/** Dias atípicos listados no resumo (os mais fortes); os outros são contados. */
export const STREET_ATYPICAL_LISTED = 15;
/** Piores dias da operação (por quebras e por viagens perdidas) que entram no cruzamento. */
const CROSS_WORST = 3;
/** O normal do trânsito sai dos dias do mesmo tipo nas semanas anteriores ao dia. */
const NORMAL_WEEKS = 8;
/** Mínimo de dias para existir um normal (útil; sábado ou domingo). */
const NORMAL_MIN = { útil: 5, sábado: 3, domingo: 3 } as const;
/** Com menos dias que isto no mês, o normal da operação usa também as semanas anteriores. */
const NORMAL_FULL = { útil: 10, sábado: 3, domingo: 3 } as const;
/** Sábado e domingo com normal abaixo disto (km) não levam percentual: a base é pequena demais. */
const WEEKEND_PCT_FLOOR_KM = 50;
/**
 * Chuva volumosa no dia: marca desta consulta para o dia de muita chuva fora do horário de pico.
 * O cartão não usa esta marca; o limite ainda vai ser confirmado com o cliente.
 */
export const HEAVY_DAY_MM = 20;
/** A partir desta hora local o pico da tarde de hoje já fechou (última leitura às 19h30, publicada pouco depois). */
const EVENING_CLOSED = '20:10';
/** Espera máxima pela fonte da chuva: passou disto, vale o que já está gravado (a carga segue por trás). */
const RAIN_WAIT_MS = 8_000;
/** Acima disto a lista por dia encolhe (o teto da resposta é 14 mil). */
const SOFT_CHARS = 13_200;
const SEM_DADO = 'sem dado';

const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'] as const;
type DayKind = 'útil' | 'sábado' | 'domingo';

const addDays = (iso: string, n: number) => new Date(new Date(`${iso}T12:00:00Z`).getTime() + n * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay();
const kindOf = (iso: string): DayKind => (weekdayOf(iso) === 0 ? 'domingo' : weekdayOf(iso) === 6 ? 'sábado' : 'útil');
const asDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const monthStart = (iso: string) => `${iso.slice(0, 7)}-01`;
function monthEnd(iso: string): string {
  const [y, m] = iso.split('-').map(Number) as [number, number];
  return `${iso.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}
function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
function monthsOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = monthStart(from); d <= to; d = addDays(monthEnd(d), 1)) out.push(d.slice(0, 7));
  return out;
}
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};
const round1 = (n: number) => Math.round(n * 10) / 10;
const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtNum = (n: number, digits = 0) => n.toLocaleString('pt-BR', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
const mm = (n: number) => `${fmtNum(n, 1)} mm`;
const vsPct = (value: number, normal: number | null) => (normal === null || normal <= 0 ? null : Math.round((value / normal - 1) * 100));
const signed = (pct: number) => (pct === 0 ? 'igual ao normal' : pct > 0 ? `${pct}% acima do normal` : `${-pct}% abaixo do normal`);
const HEAVY_PCT = Math.round((HEAVY_TRAFFIC_RATIO - 1) * 100);

/** As janelas de pico da lentidão: as mesmas da conta do cartão (leituras com fechamento das 6h às 9h30 e das 16h às 19h30). */
const isMorningSlot = (slot: string) => slot >= '06:00' && slot <= '09:30';
const isEveningSlot = (slot: string) => slot >= '16:00' && slot <= '19:30';

/** O dia no calendário: feriado, ponto facultativo ou data especial (eleição), com o nome limpo. */
type CalendarKind = 'feriado' | 'ponto facultativo' | 'data especial';
function calendarOf(iso: string): { tipo: CalendarKind; nome: string } | null {
  const name = holidayName(iso);
  if (!name) return null;
  if (/ponto facultativo/i.test(name)) return { tipo: 'ponto facultativo', nome: name.replace(/\s*\(ponto facultativo\)/i, '') };
  return { tipo: /elei[çc]/i.test(name) ? 'data especial' : 'feriado', nome: name };
}
/** Emenda de feriado: sábado, domingo, segunda ou sexta colados num feriado. Não serve de dia comum. */
function isBridge(iso: string): boolean {
  const h = (n: number) => holidayName(addDays(iso, n)) !== null;
  const wd = weekdayOf(iso);
  if (wd === 6) return h(-1) || h(2);
  if (wd === 0) return h(-2) || h(1);
  if (wd === 1) return h(1);
  if (wd === 5) return h(-1);
  return false;
}
/** Dia que serve de referência para o normal: sem feriado, ponto facultativo, eleição nem emenda. */
const isCommonDay = (iso: string) => holidayName(iso) === null && !isBridge(iso);

interface RainFact {
  mm: number;
  picoManhaMm: number;
  picoTardeMm: number;
  /** Soma das duas janelas de pico: o número que a regra de chuva forte usa. */
  picoMm: number;
  /** A regra do cartão: dia útil com `HEAVY_PEAK_MM` ou mais na soma das duas janelas. */
  forteNoPico: boolean;
  /** `HEAVY_DAY_MM` ou mais no dia, em qualquer horário. */
  volumosa: boolean;
  /** Leitura recente, ainda sujeita a revisão da fonte. */
  provisoria?: true;
}

interface TrafficFact {
  /** Maior lentidão da cidade toda em cada janela, em km (null quando a janela não teve leitura). Não tem normal. */
  cidadeMaiorManhaKm: number | null;
  cidadeMaiorTardeKm: number | null;
  /** Lentidão média da Zona Oeste nas duas janelas de pico: o único número que se compara com o normal. */
  oesteMediaPicoKm: number | null;
  normalMediaPicoKm: number | null;
  /** Quantos dias formaram o normal. */
  normalDias: number | null;
  /** O normal de um dia útil na mesma data, para dar a escala do sábado e do domingo. */
  normalDiaUtilKm: number | null;
  vsNormalPct: number | null;
  pesado: boolean;
  /** Dia de hoje com o pico ainda aberto: a hora da última leitura. */
  emAndamentoAte?: string;
  obs?: string;
}

export interface StreetDay {
  dia: string;
  semana: (typeof WEEKDAYS)[number];
  tipo: DayKind;
  calendario?: { tipo: CalendarKind; nome: string };
  chuva: RainFact | typeof SEM_DADO;
  /** Hoje: a chuva até a última hora fechada (o dia só é gravado amanhã). */
  chuvaHoje?: { mmAteAgora: number; ate: string };
  transito: TrafficFact | typeof SEM_DADO;
}

interface Atypical {
  dia: string;
  semana: string;
  tipo: DayKind;
  motivos: string[];
  /** Quantas vezes o limite da regra; só calendário = 0. */
  forca: number;
}

const schema = z
  .object({
    de: day.optional(),
    ate: day.optional(),
    dias: z.array(day).max(STREET_MAX_ASKED_DAYS).optional(),
    operacao: z.boolean().default(true),
  })
  .refine((x) => !x.de || !x.ate || x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] });

/**
 * O normal da lentidão de um dia: a mediana dos dias comuns do mesmo tipo (útil, sábado, domingo)
 * nas `NORMAL_WEEKS` semanas ANTERIORES ao dia. Não inclui o próprio dia, hoje, feriado nem
 * emenda, então o mesmo dia tem o mesmo normal em qualquer data em que a pergunta for feita.
 */
function trafficNormal(date: string, kind: DayKind, slow: Map<string, number>): { km: number; dias: number } | null {
  const past: number[] = [];
  for (let d = addDays(date, -NORMAL_WEEKS * 7); d < date; d = addDays(d, 1)) {
    const v = slow.get(d);
    if (v !== undefined && kindOf(d) === kind && isCommonDay(d)) past.push(v);
  }
  return past.length >= NORMAL_MIN[kind] ? { km: median(past), dias: past.length } : null;
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });

async function streetContext(deps: StreetContextDeps, input: Record<string, unknown>) {
  const nowLocal = new Date((deps.now?.() ?? new Date()).getTime() - 3 * 3_600_000).toISOString();
  const today = nowLocal.slice(0, 10);
  const clock = nowLocal.slice(11, 16);
  const span = (table: 'rainDay' | 'trafficReading') =>
    (deps.prisma[table] as unknown as { aggregate(q: unknown): Promise<{ _min: { date: Date | null }; _max: { date: Date | null } }> })
      .aggregate({ _min: { date: true }, _max: { date: true } })
      .then((r) => ({ first: r._min.date ? isoOf(r._min.date) : null, last: r._max.date ? isoOf(r._max.date) : null }));
  const [rainSpanBefore, trafficSpan] = await Promise.all([span('rainDay').catch(() => null), span('trafficReading').catch(() => null)]);
  let rainSpan = rainSpanBefore;

  // O período: sem datas, o mês corrente até o último dia com medição.
  const askedTo = typeof input.ate === 'string' ? input.ate : null;
  const from = typeof input.de === 'string' ? input.de : monthStart(askedTo ?? today);
  const lastMeasured = [rainSpan?.last, trafficSpan?.last].filter((d): d is string => !!d).sort().pop() ?? null;
  let to = askedTo ?? (lastMeasured && lastMeasured >= from && lastMeasured < today ? lastMeasured : today);
  const notas: string[] = [];
  if (to > today) {
    notas.push(`O período pedido passa de hoje: a consulta vai até ${fmtDay(today)}.`);
    to = today;
  }
  if (to < from) return { periodo: { de: from, ate: askedTo ?? to }, erro: 'Sem dados para este período: ele começa depois de hoje.' };
  if (eachDay(from, to).length > STREET_MAX_DAYS) {
    return { periodo: { de: from, ate: to }, erro: `Período longo demais para uma consulta: peça até ${STREET_MAX_DAYS} dias por vez (um ou dois meses).` };
  }

  // A chuva pelo mesmo caminho do cartão: antes de ler, a fonte completa os dias que faltam e revê
  // os recentes. Se ela demorar ou falhar, vale o que já está gravado.
  const yesterday = addDays(today, -1);
  const rainEnd = to < yesterday ? to : yesterday;
  if (deps.rain && rainEnd >= from) {
    await within(deps.rain.days(from, rainEnd), RAIN_WAIT_MS);
    rainSpan = await span('rainDay').catch(() => null);
  }

  // Cada fonte falha sozinha: a que não responder vira "consulta indisponível", as outras seguem.
  const [rainRows, readings, slowOrNull, rainNow] = await Promise.all([
    deps.prisma.rainDay
      .findMany({
        where: { date: { gte: asDate(from), lte: asDate(to) } },
        select: { date: true, totalMm: true, peakMm: true, morningPeakMm: true, eveningPeakMm: true, final: true },
        orderBy: { date: 'asc' },
      })
      .catch(() => null),
    deps.prisma.trafficReading
      .findMany({
        where: { date: { gte: asDate(from), lte: asDate(to) } },
        select: { date: true, slot: true, oeste: true, cidadeToda: true },
      })
      .catch(() => null),
    deps.traffic ? deps.traffic.oestePeakByDay(addDays(from, -NORMAL_WEEKS * 7), to).catch(() => null) : null,
    deps.rain && to === today ? within(deps.rain.now(), RAIN_WAIT_MS) : undefined,
  ]);
  if (rainRows === null) notas.push(internalNote('a consulta da chuva não respondeu agora: os dias vêm "sem dado" por falha da consulta, não por falta de medição. NÃO repita esta consulta com os mesmos argumentos; ao usuário, diga em uma frase simples o que ficou de fora ("Não consegui trazer a chuva desses dias agora"), sem falar em consulta, erro nem falha.'));
  if (readings === null) notas.push(internalNote('a consulta da lentidão do trânsito não respondeu agora: os dias vêm "sem dado" por falha da consulta, não por falta de medição. NÃO repita esta consulta com os mesmos argumentos; ao usuário, diga em uma frase simples o que ficou de fora ("Não consegui trazer o trânsito desses dias agora"), sem falar em consulta, erro nem falha.'));
  if (slowOrNull === null && readings !== null) notas.push('A relação do trânsito com o normal não pôde ser calculada agora: a lentidão vem só com os km medidos.');
  const slow = slowOrNull ?? new Map<string, number>();
  const rainOf = new Map((rainRows ?? []).map((r) => [isoOf(r.date), r]));
  const slotsOf = new Map<string, { slot: string; oeste: number; cidadeToda: number }[]>();
  for (const r of readings ?? []) {
    const d = isoOf(r.date);
    slotsOf.set(d, [...(slotsOf.get(d) ?? []), r]);
  }

  const days: StreetDay[] = eachDay(from, to).map((d) => {
    const tipo = kindOf(d);
    const calendario = calendarOf(d);
    const rain = rainOf.get(d);
    const chuva: StreetDay['chuva'] = rain
      ? {
          mm: round1(rain.totalMm),
          picoManhaMm: round1(rain.morningPeakMm),
          picoTardeMm: round1(rain.eveningPeakMm),
          picoMm: round1(rain.peakMm),
          // A regra do estudo e do cartão vale para dia útil: domingo não tem horário de pico.
          forteNoPico: tipo === 'útil' && isHeavyPeakRain(rain.peakMm),
          volumosa: rain.totalMm >= HEAVY_DAY_MM,
          ...(rain.final ? {} : { provisoria: true as const }),
        }
      : SEM_DADO;
    const slots = slotsOf.get(d) ?? [];
    let transito: StreetDay['transito'] = SEM_DADO;
    if (slots.length) {
      const max = (pick: (slot: string) => boolean) => {
        const xs = slots.filter((s) => pick(s.slot)).map((s) => s.cidadeToda);
        return xs.length ? Math.max(...xs) : null;
      };
      // Hoje, antes de o pico da tarde fechar, a média do pico ainda está pela metade: não se compara.
      const open = d === today && clock < EVENING_CLOSED;
      const peak = open ? undefined : slow.get(d);
      const normal = peak === undefined ? null : trafficNormal(d, tipo, slow);
      const workdayNormal = tipo === 'útil' || peak === undefined ? null : trafficNormal(d, 'útil', slow);
      const smallBase = tipo !== 'útil' && !!normal && normal.km < WEEKEND_PCT_FLOOR_KM;
      const lastSlot = slots.map((s) => s.slot).sort().pop() as string;
      transito = {
        cidadeMaiorManhaKm: max(isMorningSlot),
        cidadeMaiorTardeKm: max(isEveningSlot),
        oesteMediaPicoKm: peak === undefined ? null : Math.round(peak),
        normalMediaPicoKm: normal ? Math.round(normal.km) : null,
        normalDias: normal ? normal.dias : null,
        normalDiaUtilKm: workdayNormal ? Math.round(workdayNormal.km) : null,
        vsNormalPct: peak === undefined || !normal || smallBase ? null : vsPct(peak, normal.km),
        // A regra do cartão vale para dia útil comum; sábado, domingo e feriado só levam a relação com o normal.
        pesado: tipo === 'útil' && !calendario && peak !== undefined && !!normal && isHeavyTraffic(peak, normal.km),
        ...(open ? { emAndamentoAte: lastSlot } : {}),
        ...(open
          ? { obs: `dia em andamento (leituras até ${lastSlot}): a comparação com o normal sai depois do pico da tarde` }
          : d === today
            ? { obs: `dia de hoje, leituras até ${lastSlot}` }
            : slowOrNull === null
              ? { obs: 'relação com o normal indisponível nesta consulta' }
              : peak === undefined
                ? { obs: 'leituras incompletas no pico: sem a relação com o normal' }
                : !normal
                  ? { obs: 'sem dias comparáveis para o normal' }
                  : smallBase
                    ? { obs: 'sem percentual: o normal deste tipo de dia é pequeno demais para comparar' }
                    : {}),
      };
    }
    const chuvaHoje = d === today && chuva === SEM_DADO && rainNow ? { mmAteAgora: rainNow.todayMm, ate: rainNow.hour } : undefined;
    return { dia: d, semana: WEEKDAYS[weekdayOf(d)] as StreetDay['semana'], tipo, ...(calendario ? { calendario } : {}), chuva, ...(chuvaHoje ? { chuvaHoje } : {}), transito };
  });

  // Os dias atípicos: primeiro os dias úteis com chuva ou trânsito fora da regra, do mais forte
  // para o mais fraco; depois sábado e domingo; por último, os que só têm o calendário.
  const atypical: Atypical[] = [];
  for (const d of days) {
    const motivos: string[] = [];
    let forca = 0;
    if (d.chuva !== SEM_DADO && d.chuva.forteNoPico) {
      motivos.push(`chuva forte no pico: ${rainSplit(d.chuva)}, ${mm(d.chuva.mm)} no dia`);
      forca = Math.max(forca, d.chuva.picoMm / HEAVY_PEAK_MM);
    } else if (d.chuva !== SEM_DADO && d.chuva.volumosa) {
      motivos.push(`chuva volumosa no dia: ${mm(d.chuva.mm)}, ${d.chuva.picoMm > 0 ? `${mm(d.chuva.picoMm)} no horário de pico` : 'nada no horário de pico'}`);
    }
    if (d.chuva !== SEM_DADO && d.chuva.volumosa) forca = Math.max(forca, d.chuva.mm / HEAVY_DAY_MM);
    const t = d.transito;
    if (t !== SEM_DADO && t.pesado && t.oesteMediaPicoKm !== null && t.normalMediaPicoKm) {
      motivos.push(`trânsito pesado: ${signed(t.vsNormalPct ?? 0)} (Zona Oeste com ${fmtNum(t.oesteMediaPicoKm)} km de lentidão média no pico, normal de ${fmtNum(t.normalMediaPicoKm)} km)`);
      forca = Math.max(forca, t.oesteMediaPicoKm / t.normalMediaPicoKm / HEAVY_TRAFFIC_RATIO);
    }
    if (d.calendario) motivos.push(`${d.calendario.tipo}: ${d.calendario.nome}`);
    if (motivos.length) atypical.push({ dia: d.dia, semana: d.semana, tipo: d.tipo, motivos, forca: round1(forca) });
  }
  const rank = (a: Atypical) => (a.forca === 0 ? 2 : a.tipo === 'útil' ? 0 : 1);
  atypical.sort((a, b) => rank(a) - rank(b) || b.forca - a.forca || a.dia.localeCompare(b.dia));

  // Cobertura: até que dia há medição gravada, e os dias do período que ficaram sem ela. Hoje não
  // conta como falta de chuva: o dia só é gravado amanhã, fechado.
  const noRain = days.filter((d) => d.chuva === SEM_DADO && d.dia !== today).map((d) => d.dia);
  const noTraffic = days.filter((d) => d.transito === SEM_DADO).map((d) => d.dia);
  const closedDays = days.filter((d) => d.dia !== today).length;
  const gaps = (xs: string[]) => (xs.length ? { diasSemDadoNoPeriodo: xs.length, quais: spans(xs) } : { diasSemDadoNoPeriodo: 0 });
  const todayDay = days.find((d) => d.dia === today);
  if (todayDay) {
    notas.push(
      todayDay.chuvaHoje
        ? `Chuva de hoje até ${todayDay.chuvaHoje.ate}: ${mm(todayDay.chuvaHoje.mmAteAgora)} (dia em andamento; o dia fechado é gravado amanhã).`
        : internalNote('a chuva de hoje só é gravada amanhã, com o dia fechado: hoje vem "sem dado", o que não quer dizer que não choveu. Ao usuário: "A chuva de hoje ainda não foi medida."'),
    );
  }
  const cross = input.operacao === false ? null : await operationCross(deps, days, atypical, from, to, today, (input.dias as string[] | undefined) ?? [], notas);

  const cobertura = {
    chuva: rainRows === null ? { consultaIndisponivelAgora: true as const } : rainSpan?.first && rainSpan.last ? { de: rainSpan.first, ate: rainSpan.last, ...gaps(noRain) } : { semMedicaoGravada: true as const },
    transito: readings === null ? { consultaIndisponivelAgora: true as const } : trafficSpan?.first && trafficSpan.last ? { de: trafficSpan.first, ate: trafficSpan.last, ...gaps(noTraffic) } : { semMedicaoGravada: true as const },
    ...(cross ? { operacao: { quebrasAte: cross.failuresLast ?? SEM_DADO, viagensAte: cross.tripsLast ?? SEM_DADO, kmAte: cross.kmLast ?? SEM_DADO, disponibilidadeAte: cross.availLast ?? SEM_DADO } } : {}),
    aviso: coverageNotice(rainRows === null ? [] : noRain, readings === null ? [] : noTraffic, rainSpan?.last ?? null, trafficSpan?.last ?? null, closedDays, days.length),
  };

  const measuredRain = days.filter((d): d is StreetDay & { chuva: RainFact } => d.chuva !== SEM_DADO);
  const comparedTraffic = days.filter((d): d is StreetDay & { transito: TrafficFact } => d.transito !== SEM_DADO && d.transito.vsNormalPct !== null);
  const topDayRain = [...measuredRain].sort((a, b) => b.chuva.mm - a.chuva.mm)[0];
  const topPeakRain = [...measuredRain].filter((d) => d.tipo === 'útil').sort((a, b) => b.chuva.picoMm - a.chuva.picoMm)[0];
  const topTraffic = [...comparedTraffic].filter((d) => d.tipo === 'útil' && !d.calendario).sort((a, b) => (b.transito.vsNormalPct as number) - (a.transito.vsNormalPct as number))[0];
  const count = (pick: (d: StreetDay) => boolean) => days.filter(pick).length;
  const calendarCount = (tipo: CalendarKind) => count((d) => d.calendario?.tipo === tipo);

  const resumo = {
    dias: days.length,
    diasComChuvaMedida: measuredRain.length,
    diasComTransitoMedido: count((d) => d.transito !== SEM_DADO),
    chuvaForteNoPico: measuredRain.length ? count((d) => d.chuva !== SEM_DADO && d.chuva.forteNoPico) : SEM_DADO,
    chuvaVolumosaNoDia: measuredRain.length ? count((d) => d.chuva !== SEM_DADO && d.chuva.volumosa) : SEM_DADO,
    transitoPesado: comparedTraffic.length ? count((d) => d.transito !== SEM_DADO && d.transito.pesado) : SEM_DADO,
    feriados: calendarCount('feriado'),
    ...(calendarCount('ponto facultativo') ? { pontosFacultativos: calendarCount('ponto facultativo') } : {}),
    ...(calendarCount('data especial') ? { datasEspeciais: calendarCount('data especial') } : {}),
    ...(measuredRain.length ? { chuvaTotalMm: round1(measuredRain.reduce((s, d) => s + d.chuva.mm, 0)) } : {}),
    ...(topDayRain && topDayRain.chuva.mm > 0 ? { maiorChuvaNoDia: { dia: topDayRain.dia, mm: topDayRain.chuva.mm, picoMm: topDayRain.chuva.picoMm } } : {}),
    ...(topPeakRain && topPeakRain.chuva.picoMm > 0
      ? { maiorChuvaNoPicoEmDiaUtil: { dia: topPeakRain.dia, picoMm: topPeakRain.chuva.picoMm, manhaMm: topPeakRain.chuva.picoManhaMm, tardeMm: topPeakRain.chuva.picoTardeMm, forte: topPeakRain.chuva.forteNoPico } }
      : {}),
    ...(topTraffic
      ? { maiorTransitoEmDiaUtil: { dia: topTraffic.dia, oesteMediaPicoKm: topTraffic.transito.oesteMediaPicoKm, normalMediaPicoKm: topTraffic.transito.normalMediaPicoKm, vsNormalPct: topTraffic.transito.vsNormalPct, pesado: topTraffic.transito.pesado } }
      : {}),
    ...(atypical.length
      ? {}
      : { semDiaAtipico: `Nenhum dia com chuva forte no pico, chuva volumosa, trânsito pesado, feriado ou ponto facultativo nos dias medidos (${measuredRain.length} com chuva medida, ${comparedTraffic.length} com trânsito comparado ao normal, de ${days.length} do período).` }),
  };

  const regras = {
    chuva: `Chuva medida por hora na região da garagem. chuvaNoDiaMm é o dia inteiro; o pico é das 6h às 10h (chuvaPicoManhaMm) e das 16h às 20h (chuvaPicoTardeMm), e chuvaNoPicoMm soma as duas janelas. "chuva forte no pico" = dia útil com ${HEAVY_PEAK_MM} mm ou mais nessa soma (diga sempre a divisão entre manhã e tarde). "chuva volumosa" = ${HEAVY_DAY_MM} mm ou mais no dia, em qualquer horário. "chuva provisória" = leitura recente, sujeita a revisão.`,
    transito: `Lentidão medida pela CET a cada 30 min, em km, nas leituras com fechamento das 6h às 9h30 e das 16h às 19h30 (meia hora antes das janelas da chuva). oesteMediaPicoKm é a lentidão MÉDIA da Zona Oeste nessas duas janelas: só ela se compara com normalMediaPicoKm, e transitoVsNormalPct já é essa conta. cidadeMaiorManhaKm e cidadeMaiorTardeKm são a MAIOR lentidão da cidade toda em cada janela: não têm normal, nunca os compare com normalMediaPicoKm. Normal = mediana dos dias comuns do mesmo tipo (útil, sábado, domingo) nas ${NORMAL_WEEKS} semanas anteriores ao dia, sem feriado nem emenda; normalDias diz quantos dias, e o normal de um dia não muda com a data da consulta. "trânsito pesado" = dia útil comum com ${HEAVY_PCT}% ou mais acima do normal. Sábado e domingo têm base pequena: vêm com os km e, com normal abaixo de ${WEEKEND_PCT_FLOOR_KM} km, sem percentual; não indicam dia atípico. O cartão de consumo usa o normal do mês corrente, e a contagem de dias pesados dele pode diferir.`,
    operacao: `normal = mediana dos dias comuns do mesmo tipo no mesmo mês, sem o próprio dia, sem feriado e só com dias lançados (com menos de ${NORMAL_FULL['útil']} dias úteis, entram as ${NORMAL_WEEKS} semanas anteriores); normalDias diz de quantos dias saiu o normal (o menor entre os números do dia). Viagens perdidas: a mediana da parte perdida aplicada às programadas do dia.`,
    semDado: internalNote('"sem dado" é dia ainda sem medição ou sem número: não trate como zero, nem como dia sem chuva, nem como trânsito normal. null = não se aplica ou não há comparação. Ao usuário, só até que dia a medição vai (campo "cobertura").'),
    naoRegistrado: 'O sistema não registra greve, paralisação, obra, bloqueio de via nem manifestação. Colisão e vandalismo chegam nas ocorrências do CCO, mas não são guardados, por não serem falha de manutenção: também não há número deles.',
    leitura: 'Chuva ou trânsito no mesmo dia de uma piora é coincidência medida, não causa provada.',
  };

  // A lista por dia vai em colunas (uma linha por dia), para o mês inteiro caber sem cortar dia nenhum.
  // `listed` e `crossed`: quantos dias atípicos e quantos dias do cruzamento vão na resposta.
  const build = (full: StreetDay[], short: StreetDay[], diasResumidos?: string, listed = STREET_ATYPICAL_LISTED, crossed = CROSS_MAX) => {
    const crossDays = new Set(cross?.order.slice(0, crossed) ?? []);
    const cut = cross && cross.rows.length > crossDays.size ? cross.rows.length - crossDays.size : 0;
    return {
      periodo: { de: from, ate: to },
      cobertura,
      resumo: {
        ...resumo,
        diasAtipicos: atypical.slice(0, listed).map(({ dia, semana, motivos }) => ({ dia, semana, motivos })),
        ...(atypical.length > listed ? { maisDiasAtipicos: `${atypical.length - listed} dias atípicos mais fracos fora da lista; peça um período menor para vê-los.` } : {}),
      },
      dias: { colunas: DAY_COLUMNS, linhas: full.map(dayRow) },
      ...(short.length ? { outrosDias: { colunas: SHORT_COLUMNS, linhas: short.map(shortRow) } } : {}),
      ...(diasResumidos ? { diasResumidos } : {}),
      ...(cross
        ? {
            operacaoNosDias: cross.rows.filter((r) => crossDays.has(r.dia)),
            ...(cut ? { maisDiasDaOperacao: `${cut} dias da operação ficaram de fora por tamanho; indique-os em "dias" num período menor.` } : {}),
            ...(cross.outside.length ? { diasForaDoPeriodo: cross.outside } : {}),
          }
        : {}),
      regras,
      ...(notas.length ? { notas } : {}),
    };
  };
  const fits = (v: object) => JSON.stringify(v).length <= SOFT_CHARS;
  const all = build(days, []);
  if (fits(all)) return all;
  // Resposta grande: os dias atípicos e os do cruzamento ficam com todas as colunas e os outros com
  // as principais; depois todos com as principais; por fim menos dias atípicos e menos dias da
  // operação (os pedidos entram primeiro). Todo dia do período segue com chuva e trânsito na resposta.
  const keep = new Set([...atypical.slice(0, STREET_ATYPICAL_LISTED).map((a) => a.dia), ...(cross?.rows.map((r) => r.dia) ?? [])]);
  const steps: [(d: StreetDay) => boolean, number, number][] = [
    [(d) => keep.has(d.dia), STREET_ATYPICAL_LISTED, CROSS_MAX],
    [() => false, STREET_ATYPICAL_LISTED, CROSS_MAX],
    [() => false, 10, 10],
    [() => false, 6, 8],
  ];
  for (const [pick, listed, crossed] of steps) {
    const list = days.filter(pick);
    const note = `Por tamanho, ${list.length} de ${days.length} dias vêm com todas as colunas em "dias"; os outros vêm em "outrosDias" com as colunas principais. Para todas as colunas de um dia, peça um período menor.`;
    const out = build(list, days.filter((d) => !pick(d)), note, listed, crossed);
    if (fits(out)) return out;
  }
  // Ainda grande: os dias do cruzamento já levam a rua em "rua".
  return build([], [], 'A lista por dia ficou de fora por tamanho: a rua de cada dia do cruzamento está em "operacaoNosDias"; para o dia a dia, peça um período menor.', 6, 8);
}

/** "6,5 mm somando manhã 2,7 mm e tarde 3,8 mm": a soma das janelas sempre com a divisão à vista. */
function rainSplit(c: RainFact): string {
  if (c.picoManhaMm > 0 && c.picoTardeMm > 0) return `${mm(c.picoMm)} somando manhã ${mm(c.picoManhaMm)} e tarde ${mm(c.picoTardeMm)}`;
  return `${mm(c.picoMm)}, tudo no pico da ${c.picoManhaMm > 0 ? 'manhã' : 'tarde'}`;
}

export const DAY_COLUMNS = [
  'dia',
  'semana',
  'chuvaNoDiaMm',
  'chuvaNoPicoMm',
  'chuvaPicoManhaMm',
  'chuvaPicoTardeMm',
  'oesteMediaPicoKm',
  'normalMediaPicoKm',
  'normalDias',
  'transitoVsNormalPct',
  'cidadeMaiorManhaKm',
  'cidadeMaiorTardeKm',
  'marcas',
] as const;
const SHORT_COLUMNS = ['dia', 'chuvaNoDiaMm', 'chuvaNoPicoMm', 'oesteMediaPicoKm', 'transitoVsNormalPct'] as const;
type Cell = string | number | null;

/** As marcas do dia: as classificações das regras, o calendário e as ressalvas da medição. */
function marksOf(d: StreetDay): string | null {
  const c = d.chuva;
  const t = d.transito;
  const marks = [
    c !== SEM_DADO && c.forteNoPico ? 'chuva forte no pico' : null,
    c !== SEM_DADO && c.volumosa ? 'chuva volumosa' : null,
    c !== SEM_DADO && c.provisoria ? 'chuva provisória' : null,
    c === SEM_DADO && d.chuvaHoje ? `chuva de hoje até ${d.chuvaHoje.ate}: ${mm(d.chuvaHoje.mmAteAgora)} (dia em andamento)` : null,
    t !== SEM_DADO && t.pesado ? 'trânsito pesado' : null,
    d.calendario ? `${d.calendario.tipo}: ${d.calendario.nome}` : null,
    t !== SEM_DADO && t.obs ? t.obs : null,
  ].filter((m): m is string => m !== null);
  return marks.length ? marks.join('; ') : null;
}

/** O dia numa linha, na ordem de `DAY_COLUMNS`. Sem medição: "sem dado" na primeira coluna do assunto e null nas outras. */
function dayRow(d: StreetDay): Cell[] {
  const c = d.chuva;
  const t = d.transito;
  const rain: Cell[] = c === SEM_DADO ? [SEM_DADO, null, null, null] : [c.mm, c.picoMm, c.picoManhaMm, c.picoTardeMm];
  const traffic: Cell[] = t === SEM_DADO ? [SEM_DADO, null, null, null, null, null] : [t.oesteMediaPicoKm, t.normalMediaPicoKm, t.normalDias, t.vsNormalPct, t.cidadeMaiorManhaKm, t.cidadeMaiorTardeKm];
  return [d.dia, d.semana, ...rain, ...traffic, marksOf(d)];
}

/** O dia com as colunas principais (`SHORT_COLUMNS`), para o período que não cabe inteiro. */
function shortRow(d: StreetDay): Cell[] {
  const c = d.chuva;
  const t = d.transito;
  return [d.dia, c === SEM_DADO ? SEM_DADO : c.mm, c === SEM_DADO ? null : c.picoMm, t === SEM_DADO ? SEM_DADO : t.oesteMediaPicoKm, t === SEM_DADO ? null : t.vsNormalPct];
}

/** "14/12 a 21/12", "03/12, 07/12 a 09/12": os dias sem dado em trechos. */
function spans(xs: string[]): string {
  const out: string[] = [];
  let start = xs[0] as string;
  let prev = start;
  for (const d of [...xs.slice(1), '']) {
    if (d && d === addDays(prev, 1)) {
      prev = d;
      continue;
    }
    out.push(start === prev ? fmtDay(start) : `${fmtDay(start)} a ${fmtDay(prev)}`);
    start = d;
    prev = d;
  }
  return out.slice(0, 8).join(', ') + (out.length > 8 ? ` e mais ${out.length - 8} trechos` : '');
}

function coverageNotice(noRain: string[], noTraffic: string[], rainLast: string | null, trafficLast: string | null, closedDays: number, totalDays: number): string | null {
  const parts: string[] = [];
  const cap = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;
  const one = (what: string, missing: string[], last: string | null, total: number) => {
    if (!missing.length) return;
    if (!last) parts.push(`Não há ${what} gravada em data nenhuma.`);
    else if (missing.length === total) parts.push(`Sem dados de ${what} para este período. ${cap(what)} medida até ${fmtDay(last)}/${last.slice(0, 4)}.`);
    else parts.push(`${cap(what)} medida até ${fmtDay(last)}.`);
  };
  one('chuva', noRain, rainLast, closedDays);
  one('lentidão do trânsito', noTraffic, trafficLast, totalDays);
  return parts.length ? parts.join(' ') : null;
}

/** A rua do dia numa frase de fato, para a IA copiar: o que foi medido e o que não foi. */
function streetLine(s: StreetDay): string {
  const c = s.chuva;
  const rain =
    c === SEM_DADO
      ? s.chuvaHoje
        ? `chuva de hoje até ${s.chuvaHoje.ate}: ${mm(s.chuvaHoje.mmAteAgora)} (dia em andamento)`
        : 'chuva sem dado gravado neste dia'
      : c.forteNoPico
        ? `chuva forte no pico: ${rainSplit(c)} (${mm(c.mm)} no dia)`
        : c.mm === 0
          ? 'não choveu'
          : `${c.volumosa ? `chuva volumosa no dia: ${mm(c.mm)}` : `${mm(c.mm)} de chuva no dia`}, ${
              c.picoMm === 0 ? 'nada no horário de pico' : `${mm(c.picoMm)} no horário de pico${s.tipo === 'útil' ? ', abaixo de chuva forte no pico' : ' (a regra de chuva forte no pico vale para dia útil)'}`
            }`;
  const t = s.transito;
  const km = (n: number | null) => `${fmtNum(n ?? 0)} km`;
  let traffic: string;
  if (t === SEM_DADO) traffic = 'trânsito sem dado gravado neste dia';
  else if (t.emAndamentoAte) traffic = `trânsito de hoje em andamento (leituras até ${t.emAndamentoAte}): ainda sem comparação com o normal`;
  else if (t.oesteMediaPicoKm === null || t.normalMediaPicoKm === null) traffic = `trânsito sem comparação com o normal${t.oesteMediaPicoKm === null ? '' : ` (Zona Oeste com ${km(t.oesteMediaPicoKm)} de lentidão média no pico)`}`;
  else if (s.tipo !== 'útil') {
    traffic = `trânsito de ${s.tipo}: Zona Oeste com ${km(t.oesteMediaPicoKm)} de lentidão média no pico (${s.tipo} normal: ${km(t.normalMediaPicoKm)}${t.normalDiaUtilKm ? `; dia útil normal: ${km(t.normalDiaUtilKm)}` : ''})`;
  } else {
    const facts = `Zona Oeste: ${km(t.oesteMediaPicoKm)} de lentidão média no pico, normal de ${km(t.normalMediaPicoKm)}`;
    traffic = t.pesado
      ? `trânsito pesado: ${signed(t.vsNormalPct ?? 0)} (${facts})`
      : s.calendario
        ? `trânsito ${signed(t.vsNormalPct ?? 0)} de dia útil (${facts})`
        : `trânsito ${signed(t.vsNormalPct ?? 0)}, sem chegar a trânsito pesado (${facts})`;
  }
  const todayNote = t !== SEM_DADO && t.obs?.startsWith('dia de hoje') ? ` (${t.obs})` : '';
  return `${rain}; ${traffic}${todayNote}${s.calendario ? `; ${s.calendario.tipo}: ${s.calendario.nome}` : ''}`;
}

type Metric = { dia: number; normal: number | null; normalDias?: number; vsNormalPct?: number | null } | typeof SEM_DADO;

interface CrossRow {
  dia: string;
  semana: string;
  feriado?: string;
  pontoFacultativo?: string;
  dataEspecial?: string;
  porque: string[];
  /** A rua do dia numa frase pronta; os números estão na linha do dia em "dias". */
  rua: { resumo: string };
  quebras?: Metric;
  viagensPerdidas?: (Exclude<Metric, string> & { programadas: number }) | typeof SEM_DADO;
  kmFrota?: Metric;
  retidosNaSaida?: Metric;
  disponibilidadePct?: (Exclude<Metric, string> & { meta: number | null }) | typeof SEM_DADO;
  /** De quantos dias saíram os normais do dia: o menor entre eles. */
  normalDias?: number;
  obs?: string;
}

const prevMonth = (month: string) => addDays(`${month}-01`, -1).slice(0, 7);

/**
 * Os números da operação nos dias atípicos, nos piores dias do período e nos dias pedidos, ao
 * lado do normal. Tudo vem dos serviços que as telas já usam: o quadro do mês (quebras, km e
 * viagens por dia) e a disponibilidade por dia (retidos na saída). Dia depois do último
 * lançamento de cada fonte vem "sem dado" e não entra em normal nenhum.
 */
async function operationCross(deps: StreetContextDeps, days: StreetDay[], atypical: Atypical[], from: string, to: string, today: string, asked: string[], notas: string[]) {
  // No máximo dois meses por consulta: os dos dias pedidos primeiro, depois os mais recentes.
  const allMonths = monthsOf(from, to);
  const askedIn = asked.filter((d) => d >= from && d <= to);
  const months = [...new Set([...askedIn.map((d) => d.slice(0, 7)), ...[...allMonths].reverse()])].slice(0, CROSS_MONTHS).sort();
  if (allMonths.length > months.length) {
    notas.push(`Os números da operação vêm só de ${months.map((m) => `${m.slice(5, 7)}/${m.slice(0, 4)}`).join(' e ')} (até ${CROSS_MONTHS} meses por consulta); para os outros meses do período, peça-os à parte.`);
  }
  const inScope = (d: string) => months.includes(d.slice(0, 7));
  // O mês anterior entra só como base do normal: mês em andamento tem poucos dias, e mesmo mês
  // fechado fica sem três sábados comuns quando há feriado e emenda. Mês fechado sai do cache do quadro.
  const fetchMonths = [prevMonth(months[0] as string), ...months];
  const availFrom = `${fetchMonths[0] as string}-01`;
  const availTo = [monthEnd(`${months[months.length - 1] as string}-01`), today].sort()[0] as string;

  const boardDays = new Map<string, BoardDay>();
  const availDays = new Map<string, AvailabilityDay>();
  const [boards, avail, lastFailure, lastTrip] = await Promise.all([
    deps.board ? Promise.all(fetchMonths.map((m) => deps.board!.board(m).catch(() => null))) : null,
    deps.availability ? deps.availability.days(availFrom, availTo).catch(() => null) : undefined,
    // Até que dia há quebra e viagem lançadas: depois disso o dia é "sem dado", não zero.
    deps.prisma.failureEvent.aggregate({ where: { isUnscheduledReturn: true, vehicle: { application: 'FROTA' } }, _max: { reportedAt: true } }).catch(() => null),
    deps.prisma.lineTripDay.aggregate({ _max: { date: true } }).catch(() => null),
  ]);
  if (boards) {
    for (const b of boards) for (const d of b?.days ?? []) boardDays.set(d.date, d);
    if (boards.some((b) => b === null)) notas.push('O quadro de um dos meses não respondeu: os números da operação desse mês ficaram de fora.');
  } else notas.push('Quebras, km e viagens por dia indisponíveis nesta consulta.');
  if (avail) for (const r of avail) availDays.set(r.date, r);
  else notas.push(avail === null ? 'A disponibilidade por dia não respondeu: retidos na saída e disponibilidade ficaram de fora.' : 'Retidos na saída e disponibilidade por dia indisponíveis nesta consulta.');
  // O quadro só conta quebra até o último dia com km e fichas (o corte do cartão MKBF): nos dias
  // seguintes (`mkbfPending`) a quebra vem em branco, e aqui o dia é "sem dado", nunca zero.
  const firstPending = [...boardDays.values()].filter((d) => d.mkbfPending).map((d) => d.date).sort()[0] ?? null;
  const lastEvent = lastFailure?._max.reportedAt ? isoDay(lastFailure._max.reportedAt) : null;
  const beforePending = firstPending ? addDays(firstPending, -1) : null;
  const failuresLast = lastEvent && beforePending && beforePending < lastEvent ? beforePending : lastEvent;
  const tripsLast = lastTrip?._max.date ? isoOf(lastTrip._max.date) : null;
  // O último dia com operação lançada no quadro (km, viagem ou carro escalado).
  const kmLast = [...boardDays.values()].filter((d) => !d.empty).map((d) => d.date).sort().pop() ?? null;
  // A disponibilidade do dia é estimada pela operação e pelas fichas: só vale até onde as duas chegam.
  const availLast = deps.board ? ([failuresLast, kmLast].every((d) => d !== null) ? ([failuresLast, kmLast].sort()[0] as string) : null) : failuresLast;
  const cut = (what: string, last: string | null, then: string) => {
    if (last && last < to) notas.push(`${what} até ${fmtDay(last)}. ${internalNote(`depois desse dia ${then} "sem dado": não trate como zero nem como igual ao normal. Ao usuário, só a data.`)}`);
  };
  cut('Quebras atualizadas', failuresLast, 'o dia vem');
  cut('Viagens atualizadas', tripsLast, 'as viagens perdidas vêm');
  if (deps.availability) cut('Retidos na saída e disponibilidade atualizados', availLast, 'os dois vêm');
  if (!boardDays.size && !availDays.size) return { rows: [] as CrossRow[], order: [] as string[], outside: [] as string[], failuresLast, tripsLast, kmLast, availLast };
  const hasFailures = (d: string) => !failuresLast || d <= failuresLast;
  const hasAvail = (d: string) => (deps.board || failuresLast ? !!availLast && d <= availLast : true);

  // Cada número tem a sua cobertura: quebras até a última ficha (mesmo em dia sem km), km e viagens
  // nos dias com operação lançada, retidos e disponibilidade até onde as duas fontes chegam.
  const failureRows = [...boardDays.values()].filter((d) => (failuresLast ? d.date <= failuresLast : !d.empty));
  const withData = [...boardDays.values()].filter((d) => !d.empty);
  const availRows = [...availDays.values()].filter((a) => hasAvail(a.date) && (!deps.board || boardDays.get(a.date)?.empty === false));
  const availPct = (a: AvailabilityDay) => (a.baseMinutes > 0 ? (1 - a.downMinutes / a.baseMinutes) * 100 : null);
  /**
   * O normal do número: a mediana nos dias comuns do mesmo tipo, sem o próprio dia, sem hoje e sem
   * feriado. Primeiro os do mesmo mês; com poucos, entram também as semanas anteriores ao dia.
   */
  const normalOf = <T extends { date: string }>(rows: T[], value: (r: T) => number | null, date: string): { v: number; n: number } | null => {
    const kind = kindOf(date);
    const pool = rows.filter((r) => r.date !== date && r.date < today && kindOf(r.date) === kind && isCommonDay(r.date));
    const pick = (keep: (r: T) => boolean) => pool.filter(keep).map(value).filter((v): v is number => v !== null);
    const sameMonth = pick((r) => r.date.slice(0, 7) === date.slice(0, 7));
    if (sameMonth.length >= NORMAL_FULL[kind]) return { v: median(sameMonth), n: sameMonth.length };
    const wide = pick((r) => r.date.slice(0, 7) === date.slice(0, 7) || (r.date < date && r.date >= addDays(date, -NORMAL_WEEKS * 7)));
    const xs = wide.length > sameMonth.length ? wide : sameMonth;
    return xs.length >= NORMAL_MIN[kind] ? { v: median(xs), n: xs.length } : null;
  };

  // Quem entra: os dias pedidos, os atípicos mais fortes e os piores dias da operação.
  const why = new Map<string, string[]>();
  const add = (d: string, reason: string) => {
    if (!inScope(d)) return;
    if (why.has(d) || why.size < CROSS_MAX) why.set(d, [...(why.get(d) ?? []), reason]);
  };
  const outside = asked.filter((d) => d < from || d > to);
  for (const d of askedIn) add(d, 'dia pedido');
  // Período curto: todos os dias entram, para a IA poder dizer também onde a rua não explica.
  if (days.length <= SHORT_PERIOD) for (const d of days) if (!why.has(d.dia)) add(d.dia, 'dia do período');
  for (const a of atypical.filter((x) => inScope(x.dia)).slice(0, CROSS_ATYPICAL)) add(a.dia, 'dia atípico na rua');
  const worst = <T extends { date: string }>(rows: T[], value: (r: T) => number) =>
    days.length > SHORT_PERIOD
      ? rows
          .filter((r) => r.date >= from && r.date <= to && value(r) > 0)
          .sort((a, b) => value(b) - value(a) || a.date.localeCompare(b.date))
          .slice(0, CROSS_WORST)
      : [];
  for (const d of worst(failureRows, (r) => r.failures)) add(d.date, 'mais quebras do período');
  for (const d of worst(withData, (r) => r.trips.lost)) add(d.date, 'mais viagens perdidas do período');
  if (atypical.length > CROSS_ATYPICAL) notas.push(`Os números da operação vêm para os ${CROSS_ATYPICAL} dias atípicos mais fortes; para os outros, indique-os em "dias".`);

  const streetOf = new Map(days.map((d) => [d.dia, d]));
  const rows: CrossRow[] = [...why.keys()].sort().map((date) => {
    const s = streetOf.get(date) as StreetDay;
    const b = boardDays.get(date);
    const a = availDays.get(date);
    const cal = s.calendario;
    // Feriado, ponto facultativo ou eleição: só há tabela própria quando as viagens programadas do
    // dia fogem das de um dia comum do mesmo tipo (a mesma folga de 10% do quadro do mês).
    const commonPlanned = cal ? normalOf(withData, (d) => (d.trips.planned > 0 ? d.trips.planned : null), date) : null;
    const planned = b && b.trips.planned > 0 ? b.trips.planned : null;
    const ownTable = !cal ? false : planned === null || !commonPlanned ? null : Math.abs(planned - commonPlanned.v) > commonPlanned.v * 0.1;
    const comparable = !cal || ownTable === false;
    const ref = <T extends { date: string }>(xs: T[], value: (r: T) => number | null) => (comparable ? normalOf(xs, value, date) : null);
    const metric = (value: number, normal: { v: number; n: number } | null, digits = 0): Exclude<Metric, string> => ({
      dia: digits ? round1(value) : Math.round(value),
      normal: normal === null ? null : digits ? round1(normal.v) : Math.round(normal.v),
      ...(normal === null ? {} : { normalDias: normal.n, vsNormalPct: vsPct(value, normal.v) }),
    });
    const row: CrossRow = {
      dia: date,
      semana: s.semana,
      ...(cal ? { [cal.tipo === 'feriado' ? 'feriado' : cal.tipo === 'ponto facultativo' ? 'pontoFacultativo' : 'dataEspecial']: cal.nome } : {}),
      porque: why.get(date) as string[],
      rua: { resumo: streetLine(s) },
    };
    if (deps.board) {
      if (!b) {
        row.quebras = SEM_DADO;
        row.viagensPerdidas = SEM_DADO;
        row.kmFrota = SEM_DADO;
      } else {
        row.quebras = hasFailures(date) ? metric(b.failures, ref(failureRows, (d) => d.failures)) : SEM_DADO;
        row.kmFrota = b.km > 0 ? metric(b.km, ref(withData, (d) => (d.km > 0 ? d.km : null))) : SEM_DADO;
        if (planned !== null) {
          const rate = ref(withData, (d) => (d.trips.planned > 0 ? d.trips.lost / d.trips.planned : null));
          row.viagensPerdidas = { ...metric(b.trips.lost, rate ? { v: rate.v * planned, n: rate.n } : null), programadas: planned };
        } else row.viagensPerdidas = SEM_DADO;
      }
    }
    if (deps.availability) {
      const pct = a ? availPct(a) : null;
      if (!a || pct === null || !availRows.includes(a)) {
        row.retidosNaSaida = SEM_DADO;
        row.disponibilidadePct = SEM_DADO;
      } else {
        row.retidosNaSaida = metric(a.notReady, ref(availRows, (r) => r.notReady));
        row.disponibilidadePct = { ...metric(pct, ref(availRows, availPct), 1), meta: a.carDays > 0 ? round1((a.targetRateSum / a.carDays) * 100) : null };
        // Em pontos percentuais a variação relativa confunde: fica só o número do dia e o normal.
        delete row.disponibilidadePct.vsNormalPct;
      }
    }
    // De quantos dias saíram os normais do dia: vai uma vez só, na linha, pelo menor deles (a base mais curta).
    const metrics = [row.quebras, row.viagensPerdidas, row.kmFrota, row.retidosNaSaida, row.disponibilidadePct].filter((m): m is Exclude<Metric, string> => !!m && m !== SEM_DADO && m.normalDias !== undefined);
    if (metrics.length) {
      row.normalDias = Math.min(...metrics.map((m) => m.normalDias as number));
      for (const m of metrics) delete m.normalDias;
    }
    const notes: string[] = [];
    if (cal) {
      const label = `${cal.tipo[0]?.toUpperCase()}${cal.tipo.slice(1)}`;
      notes.push(
        ownTable === null
          ? `${label}: sem viagens programadas lançadas para dizer se o dia rodou tabela própria; por isso vem sem normal.`
          : ownTable
            ? `${label} com tabela própria (${fmtNum(planned as number)} viagens programadas, contra ${fmtNum(Math.round((commonPlanned as { v: number }).v))} de ${s.tipo === 'útil' ? 'um dia útil' : `um ${s.tipo}`} comum): não há normal para comparar.`
            : `${label} com a programação de ${s.tipo === 'útil' ? 'dia útil' : s.tipo} comum (${fmtNum(planned as number)} viagens programadas).`,
      );
    }
    if (date === today) notes.push('Dia em andamento: os números de hoje ainda vão mudar.');
    if (notes.length) row.obs = notes.join(' ');
    return row;
  });

  // `order`: a prioridade de entrada (pedidos, atípicos, piores), para o corte por tamanho tirar do fim.
  return { rows, order: [...why.keys()], outside, failuresLast, tripsLast, kmLast, availLast };
}

export function buildStreetContextTools(deps: StreetContextDeps): IaToolDef[] {
  return [
    {
      name: 'contexto_da_rua',
      description: `O que o sistema mede FORA da garagem, dia a dia: a chuva (medida na região da garagem: mm do dia inteiro e mm no pico da manhã, 6h às 10h, e da tarde, 16h às 20h; chuva forte no pico = dia útil com ${HEAVY_PEAK_MM} mm ou mais somando as duas janelas; chuva volumosa = ${HEAVY_DAY_MM} mm ou mais no dia), a lentidão do trânsito medida pela CET (lentidão média da Zona Oeste no pico ao lado do normal dela, e a maior lentidão da cidade toda em cada pico, em km; trânsito pesado = dia útil ${HEAVY_PCT}% ou mais acima do normal) e o calendário (dia útil, sábado, domingo, feriado, ponto facultativo e data especial). Devolve o resumo do período, os dias atípicos do mais forte para o mais fraco, a cobertura (até que dia há chuva e trânsito medidos; dia sem medição vem como "sem dado" e nunca é tratado como zero) e, para os dias atípicos, os piores dias da operação e os dias indicados em "dias" (todos os dias, em período de até ${SHORT_PERIOD} dias), os números da operação do dia (quebras, viagens perdidas, km da frota, carros retidos na saída, disponibilidade) ao lado do normal. QUANDO USAR: antes de responder sobre causa ou explicação de um pico, dia atípico, evento extraordinário, chuva, trânsito, feriado ou "o que aconteceu em tal dia ou mês"; pergunta só de quantidade não precisa dela. Quando a pergunta for só sobre chuva ou trânsito, passe operacao=false (resposta mais rápida). Sem datas, o mês corrente até o último dia medido. Não traz greve, paralisação, obra nem acidente: nada disso é guardado no sistema.`,
      schema,
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'AAAA-MM-DD; sem ele, o primeiro dia do mês' },
          ate: { type: 'string', description: `AAAA-MM-DD; sem ele, o último dia medido. Até ${STREET_MAX_DAYS} dias por consulta` },
          dias: { type: 'array', items: { type: 'string' }, description: `Dias AAAA-MM-DD do período (até ${STREET_MAX_ASKED_DAYS}) para trazer os números da operação ao lado do normal, por exemplo os dias de pico de quebras` },
          operacao: { type: 'boolean', description: `Trazer os números da operação nos dias atípicos, nos piores dias e nos pedidos (padrão true; a operação cobre até ${CROSS_MONTHS} meses por consulta). Passe false quando a pergunta for só sobre chuva ou trânsito` },
        },
        additionalProperties: false,
      },
      label: (i) => {
        const ok = (v: unknown): v is string => typeof v === 'string' && ISO_DAY.test(v);
        const span = ok(i.de) && ok(i.ate) ? ` · ${i.de === i.ate ? fmtDay(i.de) : `${fmtDay(i.de)} a ${fmtDay(i.ate)}`}` : ok(i.de) ? ` · desde ${fmtDay(i.de)}` : ok(i.ate) ? ` · até ${fmtDay(i.ate)}` : ' · mês corrente';
        return `Chuva, trânsito e calendário${span}`;
      },
      // Falha inesperada vira um erro em português, sem detalhe técnico para a IA repetir.
      run: (i) => streetContext(deps, i).catch(() => ({ erro: 'A consulta da chuva, do trânsito e do calendário não respondeu agora; isso não quer dizer que o sistema não tem esses dados. NÃO repita esta consulta com os mesmos argumentos; responda com o que as outras consultas já trouxeram e diga em uma frase simples o que ficou de fora ("Não consegui trazer a chuva e o trânsito desses dias agora"), sem falar em consulta, erro nem falha.' })),
    },
  ];
}
