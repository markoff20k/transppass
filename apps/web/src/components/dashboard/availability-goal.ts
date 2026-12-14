/**
 * Meta e horas por carro da Disponibilidade operacional, como a API manda.
 *
 * Regra do cliente: cada carro deve estar disponível 24 h por dia menos os descontos
 * (abastecimento e manobra, limpeza e serviços programados); a meta é 20 h/dia no diesel
 * e 18 h/dia no elétrico, convertida em % sobre a base de cada tecnologia e ponderada pela
 * quantidade de carros do recorte. A conta é da API: a tela só lê `target` (meta; na ficha do
 * carro, `availabilityTarget`) e `hoursPerCar` (média de horas disponíveis por carro por dia; na
 * ficha, `hoursPerDay`) e nunca refaz o cálculo.
 *
 * Não vale para "Em operação agora" nem para "Frota apta na saída", que têm meta própria.
 */

/** Referência enquanto a resposta não traz a meta (respostas antigas, carro só). */
export const AVAILABILITY_TARGET_FALLBACK = 85;

/** O que a tela lê da resposta; os campos são opcionais porque nem toda resposta os traz. */
type GoalSource = { target?: number | null; availabilityTarget?: number | null; hoursPerCar?: number | null; hoursPerDay?: number | null } | null | undefined;

const read = (src: unknown): GoalSource => (src && typeof src === 'object' ? (src as GoalSource) : null);

/** A meta em % (0–100). A API pode mandar em fração (0,866) ou em % (86,6): as duas leituras dão o mesmo. */
export function availabilityTargetPct(src: unknown): number {
  const s = read(src);
  const v = s?.target ?? s?.availabilityTarget ?? null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return AVAILABILITY_TARGET_FALLBACK;
  return v <= 1 ? v * 100 : v;
}

/** A meta em fração (0–1), para os gráficos de disponibilidade por dia e por faixa. */
export const availabilityTargetRate = (src: unknown): number => availabilityTargetPct(src) / 100;

/** Média de horas disponíveis por carro por dia; nulo quando a API não traz. */
export function availabilityHoursPerCar(src: unknown): number | null {
  const s = read(src);
  const v = s?.hoursPerCar ?? s?.hoursPerDay;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/** "86,6%" ou "85%": a meta com uma casa só quando ela tem. */
export const formatTargetPct = (pct: number): string => `${pct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;

/** "20,4 h/dia". */
export const formatHoursPerDay = (h: number): string => `${h.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} h/dia`;
