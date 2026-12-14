import { normalizeGroup, type FleetGroup } from '@/lib/fleet-group';

/** Onde o recorte da frota do cartão fica salvo na conta (`dash.burndown.recorte`). */
export const BURNDOWN_GROUP_PREF = 'dash.burndown';

/**
 * O recorte da frota como vai para a API, na mesma forma da URL dos indicadores: listas em
 * texto ("E8,AR9"; fabricante + modelo em "Fabricante::Modelo|..."). Serve à consulta do cartão
 * e à leitura da IA, que lê os mesmos números.
 */
export function burndownGroupParams(group: FleetGroup | null): { lots?: string; technologies?: string; classes?: string; makeModels?: string } {
  const n = normalizeGroup(group);
  if (!n) return {};
  return {
    ...(n.lots ? { lots: n.lots.join(',') } : {}),
    ...(n.technologies ? { technologies: n.technologies.join(',') } : {}),
    ...(n.classes ? { classes: n.classes.join(',') } : {}),
    ...(n.makeModels ? { makeModels: n.makeModels.join('|') } : {}),
  };
}

/** A chave do recorte na memória das consultas: o cartão e a leitura da IA leem a mesma resposta. */
export const burndownGroupKey = (group: FleetGroup | null) => JSON.stringify(normalizeGroup(group) ?? '');
