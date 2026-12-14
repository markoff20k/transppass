import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { FLEET_GROUP_KEYS, type FleetFacetVehicle, type FleetGroupFilter, type WidgetScope } from '@app/shared';

/**
 * A frota dos indicadores: todo carro de aplicação FROTA, ativo ou não. É o mesmo universo do
 * km do MKBF e da disponibilidade (guincho e carro de treinamento ficam fora; o carro baixado
 * segue na conta dos meses em que rodou). O grupo "todos os lotes" fecha com a frota por isso.
 */
export const FLEET_UNIVERSE = { application: 'FROTA' } satisfies Prisma.VehicleWhereInput;

const FACET_SELECT = { id: true, code: true, lot: true, technology: true, vehicleClass: true, manufacturer: true, model: true } as const;

/** O grupo já resolvido: os carros dele e o tamanho ao lado do da frota. */
export interface FleetGroup {
  ids: string[];
  scope: WidgetScope;
}

/** Só o que a resolução do grupo usa do Prisma (o de verdade ou o de mentira dos testes). */
export interface FleetGroupReader {
  vehicle: {
    findMany(args: { where: Prisma.VehicleWhereInput; select: { id: true }; orderBy: { code: 'asc' } }): Promise<{ id: string }[]>;
    count(args: { where: Prisma.VehicleWhereInput }): Promise<number>;
  };
}

/** Só as dimensões preenchidas do filtro; `null` quando não há nenhuma (frota inteira). */
export function fleetGroupOf(q: FleetGroupFilter): FleetGroupFilter | null {
  const out: FleetGroupFilter = {};
  let any = false;
  for (const key of FLEET_GROUP_KEYS) {
    const values = q[key];
    if (!values?.length) continue;
    // Cada dimensão tem o seu tipo de valor (texto, tecnologia, par fabricante + modelo).
    (out as Record<string, unknown>)[key] = values;
    any = true;
  }
  return any ? out : null;
}

/**
 * O `where` do grupo: OU dentro da dimensão (lista), E entre as dimensões, sempre dentro da frota.
 * O valor é comparado como está no cadastro (o mesmo texto que a tela recebeu na lista de carros).
 */
export function fleetGroupWhere(group: FleetGroupFilter): Prisma.VehicleWhereInput {
  return {
    ...FLEET_UNIVERSE,
    ...(group.lots?.length ? { lot: { in: group.lots } } : {}),
    ...(group.technologies?.length ? { technology: { in: group.technologies } } : {}),
    ...(group.classes?.length ? { vehicleClass: { in: group.classes } } : {}),
    // Fabricante e modelo andam em par: o mesmo nome de modelo existe em mais de um fabricante.
    // Texto vazio no par é o campo sem valor no cadastro.
    ...(group.makeModels?.length ? { OR: group.makeModels.map((p) => ({ manufacturer: p.manufacturer || null, model: p.model || null })) } : {}),
  };
}

/** O universo do filtro: todos os carros da frota, com o que a tela usa para montar as opções e contá-las. */
export function fleetFacets(prisma: Pick<PrismaService, 'vehicle'>): Promise<FleetFacetVehicle[]> {
  return prisma.vehicle.findMany({ where: FLEET_UNIVERSE, select: FACET_SELECT, orderBy: { code: 'asc' } });
}

/**
 * Resolve o filtro de grupo para a lista de carros, uma vez por requisição. Sem filtro devolve
 * `null`: é a frota inteira e nenhum cálculo muda. Grupo sem carro devolve a lista vazia, e quem
 * chama responde sem valor (nunca com o número da frota).
 */
export async function resolveFleetGroup(prisma: FleetGroupReader, q: FleetGroupFilter): Promise<FleetGroup | null> {
  const group = fleetGroupOf(q);
  if (!group) return null;
  const [rows, fleet] = await Promise.all([
    prisma.vehicle.findMany({ where: fleetGroupWhere(group), select: { id: true }, orderBy: { code: 'asc' } }),
    prisma.vehicle.count({ where: FLEET_UNIVERSE }),
  ]);
  return { ids: rows.map((r) => r.id), scope: { vehicles: rows.length, fleet } };
}
