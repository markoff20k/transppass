/**
 * De quem é a conta de um indicador: a frota inteira (sem escopo), um carro (o id dele) ou um
 * grupo de carros (a lista de ids, já resolvida do filtro de grupo). O grupo é sempre a soma do
 * dado de cada carro dele, pelo mesmo caminho do carro único; nunca uma fonte agregada da frota.
 */
export type VehicleScope = string | readonly string[];

/** O valor do campo `vehicleId` no `where` do Prisma: o id, ou `{ in: ids }` no grupo. */
export type VehicleIdFilter = string | { in: string[] };

/** O escopo é um grupo (lista de ids)? Um carro só é texto; a frota inteira é `undefined`. */
export function isGroupScope(scope: VehicleScope | undefined): scope is readonly string[] {
  return scope !== undefined && typeof scope !== 'string';
}

/** O filtro de `vehicleId` do escopo; `undefined` na frota inteira (nenhum filtro). */
export function vehicleIdFilter(scope: VehicleScope | undefined): VehicleIdFilter | undefined {
  if (scope === undefined) return undefined;
  return typeof scope === 'string' ? scope : { in: [...scope] };
}

/** `where` de quem tem `vehicleId` na própria tabela (OS, ficha, leitura, evento). */
export function byVehicle(scope: VehicleScope | undefined): { vehicleId?: VehicleIdFilter } {
  const vehicleId = vehicleIdFilter(scope);
  return vehicleId === undefined ? {} : { vehicleId };
}

/** `where` de quem chega ao carro pelo evento (triagem, socorro). */
export function byEventVehicle(scope: VehicleScope | undefined): { event?: { vehicleId: VehicleIdFilter } } {
  const vehicleId = vehicleIdFilter(scope);
  return vehicleId === undefined ? {} : { event: { vehicleId } };
}

/** `where` de quem chega ao carro pelo serviço da OS (inspeção). */
export function byTaskVehicle(scope: VehicleScope | undefined): { task?: { workOrder: { vehicleId: VehicleIdFilter } } } {
  const vehicleId = vehicleIdFilter(scope);
  return vehicleId === undefined ? {} : { task: { workOrder: { vehicleId } } };
}

/**
 * Quem responde "este carro está no escopo?" na conta em memória (disponibilidade, consumo).
 * Na frota inteira todo carro está; o grupo vira conjunto uma vez, não uma busca por carro.
 */
export function scopeMatcher(scope: VehicleScope | undefined): (vehicleId: string) => boolean {
  if (scope === undefined) return () => true;
  if (typeof scope === 'string') return (vehicleId) => vehicleId === scope;
  const ids = new Set(scope);
  return (vehicleId) => ids.has(vehicleId);
}
