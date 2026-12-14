import { byVehicle, type VehicleScope } from '../common/vehicle-scope';
import type { PrismaService } from '../prisma/prisma.service';

/** Dia civil local de uma data, "AAAA-MM-DD". */
function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * O último dia com km rodado da frota antes de `before` (dia civil, exclusivo); com escopo, dos
 * carros dele. É o dia em que valem MKBF, Km, Quebras e Maiores falhas: a ficha de quebra chega
 * antes da remessa de km, e contar quebra de dia sem km faz o mesmo período dar números diferentes
 * de um cartão para o outro.
 */
export async function lastKmDay(prisma: Pick<PrismaService, 'odometerReading'>, before: string, scope?: VehicleScope): Promise<string | null> {
  const r = await prisma.odometerReading.findFirst({
    where: {
      readAt: { lt: new Date(`${before}T00:00:00`) },
      deltaKm: { gt: 0 },
      vehicle: { application: 'FROTA' },
      ...byVehicle(scope),
    },
    orderBy: { readAt: 'desc' },
    select: { readAt: true },
  });
  return r ? isoDay(r.readAt) : null;
}

/**
 * Fim da conta do MKBF: o fim pedido ou, quando a remessa de km parou antes dele, o fim do último
 * dia com km (`kmThrough`, "AAAA-MM-DD"). Sem km nenhum, vale o fim pedido.
 */
export function mkbfEnd(to: Date, kmThrough: string | null): Date {
  if (!kmThrough) return to;
  const [y, m, d] = kmThrough.split('-').map(Number) as [number, number, number];
  const end = new Date(y, m - 1, d, 23, 59, 59, 999);
  return end < to ? end : to;
}
