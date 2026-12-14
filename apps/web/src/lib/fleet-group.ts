import { useQuery } from '@tanstack/react-query';
import { VEHICLE_CLASS_LABELS, VEHICLE_TECHNOLOGY_LABELS, type VehicleClass, type VehicleTechnology } from '@app/shared';
import { api } from '@/lib/api-client';

/**
 * Recorte da frota nos cartões de indicador: lote, tecnologia, classe e fabricante · modelo.
 * Dentro de um grupo vale "ou"; entre grupos vale "e". Vazio = a frota inteira.
 * `makeModels` guarda pares "Fabricante::Modelo" (o mesmo nome de modelo existe em mais de um fabricante).
 */
export interface FleetGroup {
  lots?: string[];
  technologies?: string[];
  classes?: string[];
  makeModels?: string[];
}

/** Um carro do universo que o filtro usa (GET /dashboard/fleet-facets): o mesmo conjunto da conta na API. */
export interface FleetFacetVehicle {
  id: string;
  code: string;
  lot: string | null;
  technology: string;
  vehicleClass: string | null;
  manufacturer: string | null;
  model: string | null;
}

export type FleetDim = keyof FleetGroup;
export const FLEET_DIMS: FleetDim[] = ['lots', 'technologies', 'classes', 'makeModels'];

const clean = (list: string[] | undefined) => (list ?? []).filter((x) => typeof x === 'string' && x.length > 0);

/** O recorte sem listas vazias nem lixo de versão antiga; `null` quando não filtra nada. */
export function normalizeGroup(g: FleetGroup | null | undefined): FleetGroup | null {
  if (!g || typeof g !== 'object') return null;
  const out: FleetGroup = {};
  for (const d of FLEET_DIMS) {
    const v = clean(g[d]);
    if (v.length) out[d] = [...new Set(v)].sort();
  }
  return Object.keys(out).length ? out : null;
}

export const isGroupActive = (g: FleetGroup | null | undefined) => normalizeGroup(g) !== null;

/** A parte da URL com o recorte ("&lots=E8&technologies=DIESEL"); vazia para a frota inteira. */
export function groupQuery(g: FleetGroup | null | undefined): string {
  const n = normalizeGroup(g);
  if (!n) return '';
  const parts: string[] = [];
  if (n.lots) parts.push(`lots=${encodeURIComponent(n.lots.join(','))}`);
  if (n.technologies) parts.push(`technologies=${encodeURIComponent(n.technologies.join(','))}`);
  if (n.classes) parts.push(`classes=${encodeURIComponent(n.classes.join(','))}`);
  if (n.makeModels) parts.push(`makeModels=${encodeURIComponent(n.makeModels.join('|'))}`);
  return `&${parts.join('&')}`;
}

/** O valor do carro em cada dimensão, na mesma forma em que o recorte guarda. */
export function dimValue(v: FleetFacetVehicle, dim: FleetDim): string | null {
  switch (dim) {
    case 'lots':
      return v.lot;
    case 'technologies':
      return v.technology;
    case 'classes':
      return v.vehicleClass;
    case 'makeModels':
      return v.manufacturer || v.model ? `${v.manufacturer ?? ''}::${v.model ?? ''}` : null;
  }
}

/** O carro passa no recorte? `skip` ignora uma dimensão (para contar as opções dela). */
export function inGroup(v: FleetFacetVehicle, g: FleetGroup | null, skip?: FleetDim): boolean {
  if (!g) return true;
  for (const d of FLEET_DIMS) {
    if (d === skip) continue;
    const wanted = g[d];
    if (!wanted?.length) continue;
    const value = dimValue(v, d);
    if (value === null || !wanted.includes(value)) return false;
  }
  return true;
}

/** O nome de uma opção como a pessoa lê: "Elétrico", "Padron 13 m", "Mercedes-Benz O500 U-AC". */
export function optionLabel(dim: FleetDim, value: string): string {
  if (dim === 'technologies') return VEHICLE_TECHNOLOGY_LABELS[value as VehicleTechnology] ?? value;
  if (dim === 'classes') return VEHICLE_CLASS_LABELS[value as VehicleClass] ?? value;
  if (dim === 'makeModels') return value.split('::').filter(Boolean).join(' ');
  return value;
}

/** O recorte em poucas palavras para o botão do cartão: "E8 · Diesel", "E8 · 2 classes". */
export function groupLabel(g: FleetGroup | null | undefined): string {
  const n = normalizeGroup(g);
  if (!n) return '';
  const plural: Record<FleetDim, string> = { lots: 'lotes', technologies: 'tecnologias', classes: 'classes', makeModels: 'modelos' };
  return FLEET_DIMS.filter((d) => n[d])
    .map((d) => (n[d]!.length === 1 ? optionLabel(d, n[d]![0]!) : `${n[d]!.length} ${plural[d]}`))
    .join(' · ');
}

/** O universo de carros do filtro, o mesmo da conta na API. Muda pouco: fica dez minutos em memória. */
export function useFleetFacets(enabled = true) {
  return useQuery({
    queryKey: ['dashboard', 'fleet-facets'],
    queryFn: () => api.get<FleetFacetVehicle[]>('/dashboard/fleet-facets'),
    staleTime: 600_000,
    enabled,
  });
}
