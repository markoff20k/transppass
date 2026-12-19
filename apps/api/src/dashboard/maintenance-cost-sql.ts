import { Prisma } from '@prisma/client';
import { BREAKDOWN_RECORD_KINDS, ON_CONDITION_CLASSES } from '@app/shared';

/**
 * O lado da peça em SQL (`m` = maintenance_record_materials, `r` = maintenance_records): a mesma
 * regra de `maintenanceCostSide`. On-Condition (pneu, recapagem) fora de ficha de quebra; depois,
 * preventiva pela ficha; o resto é corretiva.
 */
export const costSideSql = Prisma.sql`CASE
  WHEN upper(trim(coalesce(m."className", ''))) IN (${Prisma.join([...ON_CONDITION_CLASSES])})
   AND upper(trim(coalesce(r.kind, ''))) NOT IN (${Prisma.join([...BREAKDOWN_RECORD_KINDS])}) THEN 'onCondition'
  WHEN r."isPreventive" THEN 'preventive'
  ELSE 'corrective' END`;
