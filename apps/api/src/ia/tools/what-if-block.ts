import type { WhatIfAction, WhatIfRequest, WhatIfResponse } from '@app/shared';

/**
 * O bloco ```simulacao da ia.Transppass montado pelo sistema: título, legenda, os quatro números do
 * console antes × depois e a base da conta, já no padrão brasileiro. A ia.Transppass copia o bloco
 * como veio; não refaz conta nem escreve número.
 *
 * Os textos são os mesmos do console das janelas de confirmação (apps/web/src/components/simulations/
 * what-if-tiles.ts): "antes 91,5% · meta 93%", "igual", "−3 carros", "3.646 a 3.651 km", "+2 a +7 km".
 */

const MINUS = '−';
const TARGET = 93;
/** Hora da saída da garagem. */
export const PULL_OUT_HOUR = 4;
/** Começo da comparação depois da saída. */
export const AFTER_PULL_OUT = '09:00';
const BRT_OFFSET_MS = 3 * 3_600_000;

const num = (n: number, digits = 0) => n.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });

function signed(n: number, digits = 0): string {
  const r = Number(n.toFixed(digits));
  if (r === 0) return num(0, digits);
  return `${r > 0 ? '+' : MINUS}${num(Math.abs(r), digits)}`;
}

const cars = (n: number) => `${num(n)} ${Math.abs(n) === 1 ? 'carro' : 'carros'}`;
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
/** Célula sem a barra vertical, que separa as colunas do bloco. */
const cell = (s: string) => s.replace(/\s*\|\s*/g, ' ').trim();

/** Relógio de Brasília de um instante (o fuso é fixo em −03:00 desde 2019). */
function brt(ms: number): { day: string; h: number; m: number } {
  const d = new Date(ms - BRT_OFFSET_MS);
  return { day: d.toISOString().slice(0, 10), h: d.getUTCHours(), m: d.getUTCMinutes() };
}

const hourLabel = (c: { h: number; m: number }) => (c.m ? `${c.h}h${String(c.m).padStart(2, '0')}` : `${c.h}h`);
/** "à 0h", "à 1h", "às 9h". */
const atHour = (c: { h: number; m: number }) => `${c.h <= 1 ? 'à' : 'às'} ${hourLabel(c)}`;
/** "da 0h", "da 1h", "das 9h". */
const fromHour = (c: { h: number; m: number }) => `${c.h <= 1 ? 'da' : 'das'} ${hourLabel(c)}`;

type Hold = Extract<WhatIfAction, { kind: 'HOLD' }>;
type Ready = WhatIfResponse['availability']['readyAtPullOut'][number];

const isHoldWithStart = (a: WhatIfAction): a is Hold & { start: string } => a.kind === 'HOLD' && !!a.start;

function startsAfterPullOut(iso: string): boolean {
  const c = brt(Date.parse(iso));
  return c.h * 60 + c.m > PULL_OUT_HOUR * 60;
}

/** Os carros distintos do pedido. */
function vehicleIdsOf(req: WhatIfRequest): string[] {
  const ids = new Set<string>();
  for (const a of req.actions) {
    if (a.kind === 'HOLD') a.vehicleIds.forEach((id) => ids.add(id));
    else ids.add(a.vehicleId);
  }
  return [...ids];
}

/** "26/12, da 0h às 7h" ou, passando do dia, "das 22h de 26/12 às 5h de 27/12". */
function span(startIso: string, hours: number): string {
  const t0 = Date.parse(startIso);
  const a = brt(t0);
  const b = brt(t0 + hours * 3_600_000);
  if (a.day === b.day) return `${ddmm(a.day)}, ${fromHour(a)} ${atHour(b)}`;
  return `${fromHour(a)} de ${ddmm(a.day)} ${atHour(b)} de ${ddmm(b.day)}`;
}

/** "Simulação · 3 carros · 26/12, da 0h às 7h". */
export function simulationTitle(req: WhatIfRequest, resp: WhatIfResponse): string {
  const ids = vehicleIdsOf(req);
  // Um carro só: o prefixo dele (o motor devolve um carro por carro do pedido).
  const labelOf = (id: string) => resp.cars.find((c) => c.vehicleId === id)?.label ?? (resp.cars.length === 1 ? (resp.cars[0]?.label ?? null) : null);
  const who = ids.length === 1 ? (labelOf(ids[0] as string) ?? cars(1)) : cars(ids.length);
  const acts = req.actions;
  let what: string;
  const first = acts[0];
  if (acts.every((a) => a.kind === 'HOLD') && first?.kind === 'HOLD' && acts.every((a) => a.kind === 'HOLD' && a.start === first.start && a.durationHours === first.durationHours)) {
    what = first.start ? span(first.start, first.durationHours) : `a partir de agora, por ${num(first.durationHours, Number.isInteger(first.durationHours) ? 0 : 1)} h`;
  } else if (acts.every((a) => a.kind === 'MOVE_PREVENTIVE') && first?.kind === 'MOVE_PREVENTIVE' && acts.every((a) => a.kind === 'MOVE_PREVENTIVE' && a.toDate === first.toDate)) {
    what = `preventiva para ${ddmm(first.toDate)}`;
  } else if (acts.length === 1 && first?.kind === 'RELEASE') {
    const c = brt(Date.parse(first.at));
    return `Simulação · liberar ${who} ${atHour(c)} de ${ddmm(c.day)}`;
  } else {
    what = `${num(acts.length)} ${acts.length === 1 ? 'ação' : 'ações'}`;
  }
  return `Simulação · ${who} · ${what}`;
}

/* ---- os quatro números ---------------------------------------------------- */

export interface SimulationTile {
  label: string;
  value: string;
  before?: string;
  delta?: string;
  tone: 'bom' | 'ruim' | 'neutro';
}

function pickReady(resp: WhatIfResponse | null | undefined, day?: string): Ready | null {
  const list = resp?.availability.readyAtPullOut ?? [];
  if (!list.length) return null;
  if (day) return list.find((r) => r.day === day) ?? null;
  return [...list].sort((a, b) => a.carsDelta - b.carsDelta)[0] ?? null;
}

const toneOf = (delta: number, digits: number): SimulationTile['tone'] => {
  const r = Number(delta.toFixed(digits));
  return r > 0 ? 'bom' : r < 0 ? 'ruim' : 'neutro';
};

const NO_DATA = 'Sem dados para este período';

function availabilityTile(resp: WhatIfResponse): SimulationTile {
  const m = resp.availability.month;
  const label = 'Disponibilidade do mês';
  const target = m?.target ?? TARGET;
  if (!m || m.after === null) return { label, value: NO_DATA, before: `meta ${num(target)}%`, tone: 'neutro' };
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

function hoursTile(resp: WhatIfResponse): SimulationTile {
  const h = resp.availability.hours;
  const label = 'Horas disponíveis no mês';
  if (h.after === null) return { label, value: NO_DATA, tone: 'neutro' };
  const same = Number(h.delta.toFixed(1)) === 0;
  return {
    label,
    value: `${num(Math.round(h.after))} h`,
    before: h.before !== null ? `antes ${num(Math.round(h.before))} h` : undefined,
    delta: same ? 'igual' : `${signed(h.delta, 1)} h`,
    // Hora a menos é o custo esperado da parada: fica em cinza; ganho de hora, em verde.
    tone: h.delta > 0 && !same ? 'bom' : 'neutro',
  };
}

function readyTile(resp: WhatIfResponse, reference: WhatIfResponse | null): SimulationTile {
  const own = pickReady(resp);
  const base = own ?? pickReady(reference);
  const label = base ? `Prontos na saída de ${ddmm(base.day)}` : 'Prontos na saída das 4h';
  const carsDelta = own ? own.carsDelta : 0;
  const delta = carsDelta === 0 ? 'nenhum a menos' : `${signed(carsDelta)} ${Math.abs(carsDelta) === 1 ? 'carro' : 'carros'}`;
  const tone: SimulationTile['tone'] = carsDelta < 0 ? 'ruim' : 'bom';
  // Sem a frota do dia: o tile diz que a saída não muda, sem repetir "nenhum a menos" embaixo
  // (o mesmo texto do console das janelas de confirmação).
  if (!base || base.before === null) return carsDelta === 0 ? { label, value: 'Sem mudança', tone: 'neutro' } : { label, value: delta, tone };
  const before = Math.round((base.fleet * base.before) / 100);
  return { label, value: `${num(before + carsDelta)} de ${num(base.fleet)}`, before: `antes ${num(before)}`, delta, tone };
}

function mkbfTile(resp: WhatIfResponse): SimulationTile {
  const label = 'MKBF do mês';
  const k = resp.mkbf;
  if (!k) return { label, value: NO_DATA, tone: 'neutro' };
  const lo = k.afterLow - k.before;
  const hi = k.afterHigh - k.before;
  const value = k.afterLow === k.afterHigh ? `${num(k.afterLow)} km` : `${num(k.afterLow)} a ${num(k.afterHigh)} km`;
  const delta = lo === 0 && hi === 0 ? 'igual' : lo === hi ? `${signed(lo)} km` : `${signed(lo)} a ${signed(hi)} km`;
  const tone: SimulationTile['tone'] = lo > 0 || (lo === 0 && hi > 0) ? 'bom' : hi < 0 || (hi === 0 && lo < 0) ? 'ruim' : 'neutro';
  return { label, value, before: `antes ${num(k.before)} km`, delta, tone };
}

/** Os quatro números, na ordem do console. `reference`: a mesma ação em outra hora (dá a frota do dia). */
export function simulationTiles(resp: WhatIfResponse, reference: WhatIfResponse | null = null): SimulationTile[] {
  return [availabilityTile(resp), hoursTile(resp), readyTile(resp, reference), mkbfTile(resp)];
}

/* ---- base da conta -------------------------------------------------------- */

/** "Pode evitar de 0,3 a 1 quebra no mês." / "Pode somar de 0,5 a 1,2 quebra no mês." */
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

/**
 * Premissas que a base curta da prévia A deixa de fora: a premissa do MKBF (longa, de método) e o
 * "Sem dados" que o tile já mostra.
 */
const LEFT_OUT_NOTES = [/^Premissa do MKBF:/, /: Sem dados para este período\.$/];

/**
 * A base da conta, curta como na prévia A: a projeção, o que a hora parada faz com a conta, a
 * faixa de quebras com a origem da estimativa, os carros entre os Carros em risco e a data.
 *
 *   "Projeção: o resto do mês segue a perda média do mês até hoje (8,5% das horas exigidas). Na
 *    preventiva a hora parada sai da base: a disponibilidade quase não muda, mas as horas disponíveis da frota
 *    caem. Pode evitar de 0,3 a 1,0 quebra no mês, pelas quebras de cada carro nos últimos 90 dias
 *    e pelo km dele. O 81759 está entre os 20 Carros em risco. Dados atualizados até 20/12."
 */
export function simulationBasis(resp: WhatIfResponse): string {
  const parts = resp.notes.filter((n) => n && n !== resp.coverage && !LEFT_OUT_NOTES.some((re) => re.test(n)));
  const k = resp.mkbf;
  if (k) {
    const range = avoidedText(k.avoidedLow, k.avoidedHigh);
    const who = resp.cars.length === 1 ? 'do carro' : 'de cada carro';
    if (range) parts.push(range.replace(/\.$/, `, pelas quebras ${who} nos últimos 90 dias e pelo km dele.`));
    // "81759 está entre os 20 Carros em risco." (última frase da base do motor, quando houver).
    const risk = /([^.]*\s(?:está|estão) entre os \d+ Carros em risco\.)\s*$/u.exec(k.basis)?.[1]?.trim();
    if (risk) parts.push(/^\d+ está /u.test(risk) ? `O ${risk}` : risk);
  }
  if (resp.coverage) parts.push(resp.coverage);
  return parts.map((p) => p.replace(/\s+/g, ' ').trim()).join(' ');
}

/** O bloco pronto, cercado pelas crases, para a ia.Transppass copiar como está. */
export function simulationBlock(req: WhatIfRequest, resp: WhatIfResponse, reference: WhatIfResponse | null = null): string {
  const rows = simulationTiles(resp, reference).map((t) => [t.label, t.value, t.before ?? '', t.delta ?? '', t.tone].map(cell).join(' | '));
  return ['```simulacao', `titulo: ${cell(simulationTitle(req, resp))}`, 'legenda: antes → depois', ...rows, `base: ${simulationBasis(resp)}`, '```'].join('\n');
}

/* ---- comparação com a saída das 4h ---------------------------------------- */

/** A mesma simulação com toda parada começando em `hhmm`, no mesmo dia. */
export function withHoldStart(req: WhatIfRequest, hhmm: string): WhatIfRequest {
  return { ...req, actions: req.actions.map((a): WhatIfAction => (isHoldWithStart(a) ? { ...a, start: `${a.start.slice(0, 10)}T${hhmm}:00-03:00` } : a)) };
}

/**
 * A comparação que o sistema também calcula: parada que começa até a saída das 4h é refeita às 9h
 * (depois da saída); parada que começa depois, à 0h (só para dar a frota do dia). Nulo sem parada
 * com hora de início.
 */
export function pullOutAlternative(req: WhatIfRequest): { request: WhatIfRequest; afterPullOut: boolean } | null {
  const hold = req.actions.find(isHoldWithStart);
  if (!hold) return null;
  const after = startsAfterPullOut(hold.start);
  return { request: withHoldStart(req, after ? '00:00' : AFTER_PULL_OUT), afterPullOut: !after };
}

/**
 * "Começando às 9h, às 4h de 26/12 os 3 carros ainda saem e só recolhem na hora da parada. As horas
 * e o MKBF ficam iguais." Só quando a parada pedida segura carro às 4h e a comparação é depois da
 * saída. Mesmo vocabulário da web (what-if-tiles.ts, pullOutNote): o motor conta o carro como
 * pronto na saída quando a parada ainda não começou às 4h, e a frase diz isso com todas as letras.
 */
export function afterPullOutSentence(resp: WhatIfResponse, alt: WhatIfResponse, altStart: string): string | null {
  const hit = pickReady(resp);
  if (!hit || hit.carsDelta >= 0) return null;
  const lateHit = pickReady(alt, hit.day);
  const n = lateHit ? -lateHit.carsDelta : 0;
  const c = brt(Date.parse(altStart));
  const lead = `Começando ${atHour(c)}, às 4h de ${ddmm(hit.day)}`;
  const total = resp.cars.length;
  const held = (k: number) => (k === 1 ? '1 carro está na oficina e não sai' : `${num(k)} carros estão na oficina e não saem`);
  // Parada longa que, começando depois, alcança a saída de outro dia: o texto diz, nunca esconde.
  const other = (alt.availability.readyAtPullOut ?? []).filter((r) => r.day !== hit.day && r.carsDelta < 0).sort((a, b) => a.day.localeCompare(b.day))[0];
  const otherText = other ? `; às 4h de ${ddmm(other.day)}, ${held(-other.carsDelta)}` : '';
  const free = total === 1 ? 'o carro ainda sai e só recolhe na hora da parada' : `os ${num(total)} carros ainda saem e só recolhem na hora da parada`;
  const first = n <= 0 ? `${lead} ${free}${otherText}.` : `${lead} ${held(n)}${otherText}.`;
  const sameHours = Number((alt.availability.hours.after ?? 0).toFixed(1)) === Number((resp.availability.hours.after ?? 0).toFixed(1));
  const sameMkbf = (!alt.mkbf && !resp.mkbf) || (!!alt.mkbf && !!resp.mkbf && alt.mkbf.afterLow === resp.mkbf.afterLow && alt.mkbf.afterHigh === resp.mkbf.afterHigh);
  const tail = sameHours && sameMkbf ? ' As horas e o MKBF ficam iguais.' : sameHours ? ' As horas ficam iguais.' : sameMkbf ? ' O MKBF fica igual.' : '';
  return `${first}${tail}`;
}
