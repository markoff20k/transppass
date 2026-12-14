/**
 * O período de comparação. Em geral, o mesmo número de dias logo antes do período mostrado. Quando
 * o período pedido (de mais de um dia) foi ENCURTADO por falta de dado, isto é, começa no dia pedido
 * e termina antes do fim pedido, e sobrou menos de uma semana, a comparação justa é com os mesmos
 * dias da semana anterior: senão dois dias úteis são comparados com o fim de semana logo antes.
 *
 * Mora fora do WidgetsService para o DashboardService e o cartão Defeitos constatados usarem a
 * mesma régua sem importar o serviço (o WidgetsService depende do DashboardService).
 */
export function previousRangeOf(requested: { from: string; to: string }, used: { from: string; to: string }): { from: string; to: string } {
  const n = spanDays(used.from, used.to);
  const shortened = used.from === requested.from && used.to < requested.to && spanDays(requested.from, requested.to) > 1;
  if (shortened && n < 7) return { from: shiftDay(used.from, -7), to: shiftDay(used.to, -7) };
  return { from: shiftDay(used.from, -n), to: shiftDay(used.from, -1) };
}

function dayOf(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

/** Dias do intervalo, contando os dois extremos. */
function spanDays(a: string, b: string): number {
  return Math.round((dayOf(b).getTime() - dayOf(a).getTime()) / 86_400_000) + 1;
}

function shiftDay(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = new Date(y, m - 1, d + n);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}
