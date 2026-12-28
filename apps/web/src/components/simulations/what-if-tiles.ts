import { SCHEDULE_TZ, type WhatIfAction, type WhatIfRequest, type WhatIfResponse } from '@app/shared';
import type { WhatIfTile, WhatIfTone } from './what-if-console';

/**
 * Textos do simulador "e se" a partir da resposta do motor (POST /api/simulations/what-if).
 * Funções puras: o sistema calcula, aqui só se escreve no padrão brasileiro.
 */

export const MONTHS_PT = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** Meta de disponibilidade quando a resposta não traz o mês (93%). */
const TARGET = 93;
/** Hora da saída da garagem. */
export const PULL_OUT_HOUR = 4;
/** Começo sugerido depois da saída, para a comparação. */
export const AFTER_PULL_OUT = '09:00';

const MINUS = '−';

/** "1.234", "91,5" (casas fixas). */
export function num(n: number, digits = 0): string {
  return n.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Sinal com o menos tipográfico: "+0,4", "−33,9". Zero na casa pedida sai sem sinal. */
export function signed(n: number, digits = 0): string {
  const r = Number(n.toFixed(digits));
  if (r === 0) return num(0, digits);
  return `${r > 0 ? '+' : MINUS}${num(Math.abs(r), digits)}`;
}

/** "1 carro", "5 carros" (plural pelo número). */
export function cars(n: number): string {
  return `${num(n)} ${Math.abs(n) === 1 ? 'carro' : 'carros'}`;
}

/** "2026-12" → "dezembro". */
export function monthNamePt(month: string): string {
  const m = Number(month.slice(5, 7));
  return MONTHS_PT[m - 1] ?? month;
}

/** "O que muda em dezembro". */
export function whatIfHeading(resp: Pick<WhatIfResponse, 'month'> | string): string {
  return `O que muda em ${monthNamePt(typeof resp === 'string' ? resp : resp.month)}`;
}

/** "2026-12-26" → "26/12". */
export function dayMonth(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

/** "AAAA-MM-DD" + "HH:mm" → "AAAA-MM-DDTHH:mm:00-03:00" (horário de Brasília, como o motor pede). */
export function brtIso(day: string, hhmm: string): string {
  return `${day}T${hhmm}:00-03:00`;
}

/** Hora e minuto de um ISO com fuso de Brasília ("2026-12-26T09:30:00-03:00" → { h: 9, m: 30 }). */
export function brtClock(iso: string): { h: number; m: number } | null {
  const m = /T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return null;
  // O motor e as janelas mandam -03:00; outro fuso é convertido para Brasília.
  if (!/-03:00$/.test(iso)) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const s = d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false });
    const [h = 0, mm = 0] = s.split(':').map(Number);
    return { h: h % 24, m: mm };
  }
  return { h: Number(m[1]), m: Number(m[2]) };
}

/** "0h", "9h", "9h30". */
export function hourLabel(iso: string): string {
  const c = brtClock(iso);
  if (!c) return '';
  return c.m ? `${c.h}h${String(c.m).padStart(2, '0')}` : `${c.h}h`;
}

/** "à meia-noite", "à 0h30", "à 1h", "às 9h" (crase pelo número da hora). */
export function atHour(iso: string): string {
  const c = brtClock(iso);
  if (!c) return '';
  if (c.h === 0 && c.m === 0) return 'à meia-noite';
  return `${c.h <= 1 ? 'à' : 'às'} ${hourLabel(iso)}`;
}

/* ---- liberação prevista --------------------------------------------------- */

/** Duração da preventiva quando o pacote não traz a dele: 7 h, como no motor. */
export const DEFAULT_STOP_HOURS = 7;

/** "~7h", "~7h30", "~30 min" (horas de meia em meia). */
export function durationLabel(hours: number): string {
  const half = Math.max(0.5, Math.round(hours * 2) / 2);
  const h = Math.floor(half);
  if (h === 0) return '~30 min';
  return half % 1 ? `~${h}h30` : `~${h}h`;
}

/**
 * A linha da liberação de um carro: quando ele fica liberado da oficina, pelo início escolhido (dia
 * e hora de Brasília) mais a duração da preventiva dele. A data é a do dia em que termina. Sem dia
 * ou hora, só a duração. `hours` nulo: o pacote não tem duração conhecida e a conta usa 7 h, dito
 * como padrão.
 *
 *   "Liberação prevista: 30/12 às 16h30"        "Preventiva de ~7h30"
 *   "Liberação prevista: 30/12 às 16h (padrão de ~7h)"   "Preventiva de ~7h (padrão)"
 */
export function releaseLine(day: string | null | undefined, hhmm: string | null | undefined, hours: number | null | undefined): string {
  const known = typeof hours === 'number' && hours > 0;
  const h = known ? hours : DEFAULT_STOP_HOURS;
  const start = day && hhmm ? Date.parse(brtIso(day, hhmm)) : NaN;
  if (Number.isNaN(start)) return known ? `Preventiva de ${durationLabel(h)}` : `Preventiva de ${durationLabel(h)} (padrão)`;
  const end = new Date(start + h * 3_600_000);
  // O dia e a hora do fim lidos no fuso de São Paulo, qualquer que seja o fuso do aparelho.
  const endDay = end.toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ });
  const endHhmm = end.toLocaleTimeString('en-GB', { timeZone: SCHEDULE_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  // Espaços que não quebram: a data e a hora ficam juntas na mesma linha.
  const when = `${dayMonth(endDay)} ${atHour(brtIso(endDay, endHhmm))}`.replace(/ /g, '\u00a0');
  return known ? `Liberação prevista: ${when}` : `Liberação prevista: ${when} (padrão de\u00a0${durationLabel(h)})`;
}

type Ready = WhatIfResponse['availability']['readyAtPullOut'][number];

/** O dia de saída que a resposta aponta: o do dia pedido ou, sem ele, o de mais carros a menos. */
function pickReady(resp: WhatIfResponse | null | undefined, day?: string): Ready | null {
  const list = resp?.availability.readyAtPullOut ?? [];
  if (!list.length) return null;
  if (day) return list.find((r) => r.day === day) ?? null;
  return [...list].sort((a, b) => a.carsDelta - b.carsDelta)[0] ?? null;
}

export interface WhatIfTilesOptions {
  /** true: "MKBF de dezembro" (janela de confirmação); false/omitido: "MKBF do mês" (conversa da IA). */
  monthName?: boolean;
  /**
   * A outra simulação (a mesma ação em outra hora). O motor só lista a saída das 4h nos dias em que a
   * ação muda quem sai; sem isso na resposta principal, a frota e o "antes" do tile vêm daqui.
   */
  reference?: WhatIfResponse | null;
  /** Dia da saída a mostrar (AAAA-MM-DD), quando nenhuma das respostas tem a saída na lista. */
  pullOutDay?: string;
}

/** Os quatro números do console a partir da resposta do motor. */
export function toTiles(resp: WhatIfResponse, opts: WhatIfTilesOptions = {}): WhatIfTile[] {
  return [availabilityTile(resp), hoursTile(resp), readyTile(resp, opts), mkbfTile(resp, opts)];
}

function toneOf(delta: number, digits: number): WhatIfTone {
  const r = Number(delta.toFixed(digits));
  return r > 0 ? 'bom' : r < 0 ? 'ruim' : 'neutro';
}

function availabilityTile(resp: WhatIfResponse): WhatIfTile {
  const m = resp.availability.month;
  const label = 'Disponibilidade do mês';
  const target = m?.target ?? TARGET;
  if (!m || m.after === null) return { label, value: 'Sem dados para este período', before: `meta ${num(target)}%`, tone: 'neutro', empty: true };
  const delta = m.delta ?? (m.before !== null ? m.after - m.before : 0);
  const same = Number(delta.toFixed(1)) === 0;
  return {
    label,
    value: `${num(m.after, 1)}%`,
    before: m.before !== null ? `antes ${num(m.before, 1)}% · meta ${num(target)}%` : `meta ${num(target)}%`,
    delta: same ? 'igual' : `${signed(delta, 1)} pp`,
    tone: same ? 'neutro' : toneOf(delta, 1),
  };
}

function hoursTile(resp: WhatIfResponse): WhatIfTile {
  const h = resp.availability.hours;
  const label = 'Horas disponíveis no mês';
  if (h.after === null) return { label, value: 'Sem dados para este período', tone: 'neutro', empty: true };
  const same = Number(h.delta.toFixed(1)) === 0;
  return {
    label,
    value: `${num(Math.round(h.after))} h`,
    before: h.before !== null ? `antes ${num(Math.round(h.before))} h` : undefined,
    delta: same ? 'igual' : `${signed(h.delta, 1)} h`,
    // Hora a menos na preventiva é o custo esperado da parada: fica em cinza; ganho de hora, em verde.
    tone: h.delta > 0 && !same ? 'bom' : 'neutro',
  };
}

function readyTile(resp: WhatIfResponse, opts: WhatIfTilesOptions): WhatIfTile {
  // Carro a menos na própria resposta vale mais que o dia pedido: é perda de verdade e aparece.
  const own = pickReady(resp, opts.pullOutDay) ?? pickReady(resp);
  const ref = own ? null : pickReady(opts.reference, opts.pullOutDay) ?? pickReady(opts.reference);
  const base = own ?? ref;
  const day = base?.day ?? opts.pullOutDay;
  const label = day ? `Prontos na saída de ${dayMonth(day)}` : 'Prontos na saída das 4h';
  const carsDelta = own ? own.carsDelta : 0;
  const deltaText = carsDelta === 0 ? 'nenhum a menos' : `${signed(carsDelta)} ${Math.abs(carsDelta) === 1 ? 'carro' : 'carros'}`;
  const tone: WhatIfTone = carsDelta < 0 ? 'ruim' : 'bom';
  if (!base || base.before === null) {
    // Sem a frota do dia nas respostas: a ação não muda quem sai, e é isso que o tile diz (sem
    // repetir "nenhum a menos" embaixo de "Sem mudança").
    if (carsDelta === 0) return { label, value: 'Sem mudança', tone: 'neutro', empty: true };
    return { label, value: deltaText, tone, empty: true };
  }
  const before = Math.round((base.fleet * base.before) / 100);
  return {
    label,
    value: num(before + carsDelta),
    unit: `de ${num(base.fleet)}`,
    before: `antes ${num(before)}`,
    delta: deltaText,
    tone,
  };
}

function mkbfTile(resp: WhatIfResponse, opts: WhatIfTilesOptions): WhatIfTile {
  const label = opts.monthName ? `MKBF de ${monthNamePt(resp.month)}` : 'MKBF do mês';
  const k = resp.mkbf;
  if (!k) return { label, value: 'Sem dados para este período', tone: 'neutro', empty: true };
  const lo = k.afterLow - k.before;
  const hi = k.afterHigh - k.before;
  const value = k.afterLow === k.afterHigh ? `${num(k.afterLow)} km` : `${num(k.afterLow)} a ${num(k.afterHigh)} km`;
  let delta: string;
  if (lo === 0 && hi === 0) delta = 'igual';
  else if (lo === hi) delta = `${signed(lo)} km`;
  else delta = `${signed(lo)} a ${signed(hi)} km`;
  const tone: WhatIfTone = lo > 0 || (lo === 0 && hi > 0) ? 'bom' : hi < 0 || (hi === 0 && lo < 0) ? 'ruim' : 'neutro';
  return { label, value, before: `antes ${num(k.before)} km`, delta, tone };
}

/* ---- frase da saída das 4h ------------------------------------------------ */

export interface WhatIfRun {
  resp: WhatIfResponse;
  /** Início da ação (ISO com -03:00). */
  start: string;
}

/**
 * A linha do relógio: o que acontece às 4h, hora da saída, com a hora que a pessoa escolheu
 * (`chosen`). O motor conta o carro como pronto na saída quando a parada ainda não começou às 4h:
 * ele sai de manhã e recolhe na hora da parada. A frase diz isso com todas as letras, sem hipótese.
 * A outra hora (`other`, a comparação do sistema) só serve para decidir se há o que avisar e, quando
 * a escolhida segura carro às 4h, para dizer o que fazer. Nulo quando nenhuma das duas mexe na saída.
 *
 *   escolheu 9h:   "A parada começa às 9h: às 4h de 29/12 os 5 carros ainda saem e só recolhem na
 *                   hora da parada."
 *   escolheu 0h:   "A parada começa à meia-noite: às 4h de 29/12 os 5 carros estão na oficina e não
 *                   saem. Para eles saírem às 4h, comece a parada depois desse horário."
 *   escolheu 22h:  "A parada começa às 22h e segue pela madrugada: às 4h de 31/12 os 5 carros estão
 *                   na oficina e não saem."
 *
 * `total`: quantos carros a ação segura (para "os 5 carros" × "3 dos 5 carros").
 */
export function pullOutNote(chosen: WhatIfRun, other: WhatIfRun | null | undefined, total: number): string | null {
  const own = pickReady(chosen.resp);
  const stop = `A parada começa ${atHour(chosen.start)}`;
  const at4 = (day: string) => `às ${PULL_OUT_HOUR}h de ${dayMonth(day)}`;
  if (own && own.carsDelta < 0) {
    const n = -own.carsDelta;
    const held = `${at4(own.day)} ${inShop(n, total)}`;
    // A saída atingida é a do dia seguinte: a parada começa à noite e segue pela madrugada.
    if (own.day !== chosen.start.slice(0, 10) && isAfterPullOut(chosen.start)) return `${stop} e segue pela madrugada: ${held}.`;
    const first = `${stop}: ${held}.`;
    // Conselho só quando começar depois da saída resolve de verdade (e não segura carro em outro dia).
    if (!other || !isAfterPullOut(other.start)) return first;
    const altWorst = pickReady(other.resp);
    if (altWorst && altWorst.carsDelta < 0) return first;
    const who = total === 1 ? 'ele sair' : n >= total || total <= 0 ? 'eles saírem' : 'todos saírem';
    return `${first} Para ${who} às ${PULL_OUT_HOUR}h, comece a parada depois desse horário.`;
  }
  // A hora escolhida não segura carro às 4h: só vale dizer quando outra hora seguraria.
  const alt = other ? pickReady(other.resp) : null;
  if (!other || !alt || alt.carsDelta >= 0) return null;
  const one = total === 1;
  const who = one ? 'o carro' : total > 0 ? `os ${num(total)} carros` : 'os carros';
  if (!isAfterPullOut(chosen.start)) return `${stop} e termina antes da saída: ${at4(alt.day)} ${who} ${one ? 'sai' : 'saem'} normalmente.`;
  return `${stop}: ${at4(alt.day)} ${who} ainda ${one ? 'sai e só recolhe' : 'saem e só recolhem'} na hora da parada.`;
}

/** "os 5 carros estão na oficina e não saem", "3 dos 5 carros estão…", "o carro está na oficina e não sai". */
export function inShop(n: number, total: number): string {
  if (total > 0 && n >= total) return total === 1 ? 'o carro está na oficina e não sai' : `os ${num(total)} carros estão na oficina e não saem`;
  if (total > 0) return `${num(n)} dos ${num(total)} carros ${n === 1 ? 'está na oficina e não sai' : 'estão na oficina e não saem'}`;
  return n === 1 ? '1 carro está na oficina e não sai' : `${num(n)} carros estão na oficina e não saem`;
}

/** A hora já passou da saída das 4h. */
export function isAfterPullOut(iso: string): boolean {
  const c = brtClock(iso);
  return !!c && c.h * 60 + c.m > PULL_OUT_HOUR * 60;
}

/* ---- base da conta -------------------------------------------------------- */

/**
 * Premissas gerais do motor que a base curta deixa de fora (prévia C aprovada em 28/12/2026): a
 * projeção do resto do mês, a premissa do MKBF e o "Sem dados" que o tile já mostra.
 */
const GENERAL_NOTES = [/^Projeção:/, /^Premissa do MKBF:/, /: Sem dados para este período\.$/];

/**
 * A base da conta em texto pequeno, curta como na prévia aprovada: o que a hora parada faz com a
 * conta (preventiva ou não programada), os avisos de cada carro e a faixa de quebras com a origem
 * da estimativa. A cobertura ("Dados atualizados até 20/12.") fica fora: vai no cabeçalho.
 *
 *   "Na preventiva a hora parada sai da base: a disponibilidade quase não muda, mas as horas disponíveis da
 *    frota caem. Pode evitar de 3,1 a 4,7 quebras no mês, pelas quebras de cada carro nos últimos
 *    90 dias e pelo km dele."
 */
export function whatIfBasis(resp: WhatIfResponse): string {
  const parts = resp.notes.filter((n) => n && n !== resp.coverage && !GENERAL_NOTES.some((re) => re.test(n)));
  const k = resp.mkbf;
  if (k) {
    const range = avoidedText(k.avoidedLow, k.avoidedHigh);
    const who = resp.cars.length === 1 ? 'do carro' : 'de cada carro';
    if (range) parts.push(range.replace(/\.$/, `, pelas quebras ${who} nos últimos 90 dias e pelo km dele.`));
  }
  return parts.join(' ');
}

/** "Pode evitar de 3,1 a 4,7 quebras no mês." / "Pode somar de 0,5 a 1,2 quebra no mês." */
export function avoidedText(low: number, high: number): string | null {
  const lo = Math.min(low, high);
  const hi = Math.max(low, high);
  if (Number(lo.toFixed(1)) === 0 && Number(hi.toFixed(1)) === 0) return null;
  const more = hi <= 0;
  const a = more ? -hi : lo;
  const b = more ? -lo : hi;
  const verb = more ? 'Pode somar' : 'Pode evitar';
  const word = (n: number) => (n < 2 ? 'quebra' : 'quebras');
  if (num(a, 1) === num(b, 1)) return `${verb} ${num(b, 1)} ${word(b)} no mês.`;
  return `${verb} de ${num(a, 1)} a ${num(b, 1)} ${word(b)} no mês.`;
}

/* ---- pedidos ------------------------------------------------------------- */

/** Troca a hora de início de toda ação HOLD com início, mantendo o dia. */
export function withHoldStart(req: WhatIfRequest, hhmm: string): WhatIfRequest {
  return {
    ...req,
    actions: req.actions.map((a): WhatIfAction => (a.kind === 'HOLD' && a.start ? { ...a, start: brtIso(a.start.slice(0, 10), hhmm) } : a)),
  };
}

/**
 * A comparação padrão para a linha do relógio: começando até a saída das 4h, a mesma ação às 9h
 * (depois da saída); começando depois, a mesma ação à 0h. Nulo sem ação HOLD com início.
 */
export function pullOutAlternative(req: WhatIfRequest): WhatIfRequest | null {
  const hold = req.actions.find((a): a is Extract<WhatIfAction, { kind: 'HOLD' }> => a.kind === 'HOLD' && !!a.start);
  if (!hold?.start) return null;
  return withHoldStart(req, isAfterPullOut(hold.start) ? '00:00' : AFTER_PULL_OUT);
}
