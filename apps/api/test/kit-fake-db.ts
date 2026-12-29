/**
 * Prisma de mentira para os testes do kit da preventiva: o kit, a parada, os materiais, os
 * pedidos, as esperas e a trilha em memória, com só as consultas que o kit usa.
 */

type Row = Record<string, any>;

export const KIT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const SEP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const STOP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const OIL = '11111111-1111-4111-8111-111111111111';
export const FILTER = '22222222-2222-4222-8222-222222222222';
export const ACTOR = '88888888-8888-4888-8888-888888888888';
export const REASON_ID = '99999999-9999-4999-8999-999999999999';

export interface KitScene {
  /** Saldo de cada material. */
  stock?: Record<string, number>;
  /** Estado do kit (padrão: a separar). */
  status?: string;
  /** A parada do kit. */
  stop?: Row;
  /** Itens do kit: material → quantidade. */
  items?: Record<string, number>;
  /** Pedidos avulsos em aberto, que reservam saldo. */
  requests?: Row[];
  /** Outras separações de kit (outra parada), além da principal. */
  extraSeps?: Row[];
  /** Compras de material (Agenda de reposição). */
  purchases?: Row[];
  /** OS dos pedidos avulsos (o pedido aponta para ela por `workOrderId`). */
  workOrders?: Row[];
  /** A tabela de compras ainda não existe no banco (erro P2021 do Prisma). */
  noPurchaseTable?: boolean;
  reason?: Row | null;
}

const has = (v: unknown, k: string): v is Row => typeof v === 'object' && v !== null && k in (v as Row);

function matches(value: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  if (typeof cond !== 'object') return value === cond;
  const c = cond as Row;
  if ('in' in c && !(c.in as unknown[]).includes(value)) return false;
  if ('notIn' in c && (c.notIn as unknown[]).includes(value)) return false;
  if ('not' in c && (c.not === null ? value === null || value === undefined : value === c.not)) return false;
  for (const op of ['lt', 'gt', 'gte', 'lte'] as const) {
    if (!(op in c)) continue;
    if (!(value instanceof Date)) return false;
    const a = value.getTime();
    const b = (c[op] as Date).getTime();
    if ((op === 'lt' && !(a < b)) || (op === 'gt' && !(a > b)) || (op === 'gte' && !(a >= b)) || (op === 'lte' && !(a <= b))) return false;
  }
  return true;
}

function where(row: Row, w: Row | undefined): boolean {
  if (!w) return true;
  return Object.entries(w).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((c) => where(row, c));
    if (key === 'NOT') return !where(row, cond as Row);
    const value = row[key];
    // Relação: o filtro desce para a linha ligada.
    if (value && typeof value === 'object' && !(value instanceof Date) && cond && typeof cond === 'object' && !has(cond, 'in') && !has(cond, 'not') && !has(cond, 'notIn')) {
      return where(value as Row, cond as Row);
    }
    return matches(value, cond);
  });
}

export function buildKitDb(scene: KitScene = {}) {
  const stock = { [OIL]: 10, [FILTER]: 10, ...scene.stock };
  const materials: Row[] = [
    { id: OIL, code: 'OLE-15W40', description: 'Óleo de motor 15W40', unit: 'L', stockQty: stock[OIL] },
    { id: FILTER, code: 'FIL-OLEO-01', description: 'Filtro de óleo', unit: 'un', stockQty: stock[FILTER] },
  ];
  const material = (id: string) => materials.find((m) => m.id === id)!;
  const itemsOf = (items: Record<string, number>) =>
    Object.entries(items).map(([materialId, quantity]) => ({ materialId, quantity, get material() { return material(materialId); } }));

  const stop: Row = {
    id: STOP_ID,
    status: 'PLANNED',
    targetKm: 10000,
    plannedDate: new Date('2026-12-30T00:00:00.000Z'),
    createdAt: new Date('2026-12-10T12:00:00.000Z'),
    kitReady: false,
    vehicle: { code: '759', ccoPrefix: '81759' },
    package: { name: 'Revisão de 10.000 km' },
    workOrder: null,
    ...scene.stop,
  };
  const sep: Row = {
    id: SEP_ID,
    scheduledMaintenanceId: STOP_ID,
    kitId: KIT_ID,
    status: scene.status ?? 'PENDING',
    separatedById: null,
    separatedAt: null,
    confirmedAt: null,
    kit: { id: KIT_ID, name: 'Kit Revisão A', items: itemsOf(scene.items ?? { [OIL]: 4, [FILTER]: 1 }) },
    scheduledMaintenance: stop,
  };
  const seps: Row[] = [sep, ...(scene.extraSeps ?? []).map((s) => ({ kit: sep.kit, ...s }))];
  const requests: Row[] = [...(scene.requests ?? [])];
  const waitings: Row[] = [];
  const audits: Row[] = [];
  const notes: Row[] = [];
  let seq = 0;

  const purchases: Row[] = [...(scene.purchases ?? [])];
  const workOrders: Row[] = [...(scene.workOrders ?? [])];
  const missingTable = () => Promise.reject(Object.assign(new Error('The table `public.material_purchases` does not exist in the current database.'), { code: 'P2021' }));
  const withWaiting = (r: Row) => ({
    ...r,
    partWaiting: waitings.find((w) => w.materialRequestId === r.id) ?? null,
    material: material(r.materialId),
    workOrder: workOrders.find((w) => w.id === r.workOrderId) ?? null,
    event: r.event ?? null,
  });
  /** `orderBy` do Prisma (um campo ou uma lista deles), para as consultas em que a ordem decide. */
  const sorted = (rows: Row[], orderBy?: Row | Row[]) => {
    const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).flatMap((o) => Object.entries(o)) as [string, string][];
    if (!keys.length) return rows;
    const val = (v: unknown) => (v instanceof Date ? v.getTime() : (v as number | string));
    return [...rows].sort((a, b) => {
      for (const [key, dir] of keys) {
        const x = val(a[key]);
        const y = val(b[key]);
        if (x !== y) return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1);
      }
      return 0;
    });
  };

  const models = {
    kitSeparation: {
      findMany: jest.fn(({ where: w }: { where?: Row }) => Promise.resolve(seps.filter((s) => where(s, w)))),
      findUnique: jest.fn(({ where: w }: { where: Row }) => Promise.resolve(seps.find((s) => where(s, w)) ?? null)),
      update: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        Object.assign(seps.find((s) => where(s, w))!, data);
        return Promise.resolve({});
      }),
      updateMany: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        const hit = seps.filter((s) => where(s, w));
        hit.forEach((s) => Object.assign(s, data));
        return Promise.resolve({ count: hit.length });
      }),
      count: jest.fn(({ where: w }: { where?: Row }) => Promise.resolve(seps.filter((s) => where(s, w)).length)),
    },
    scheduledMaintenance: {
      update: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        const hit = seps.map((s) => s.scheduledMaintenance as Row).find((s) => s.id === w.id);
        if (hit) Object.assign(hit, data);
        return Promise.resolve({});
      }),
    },
    material: {
      findMany: jest.fn(({ where: w }: { where?: Row }) => Promise.resolve(materials.filter((m) => where(m, w)))),
      findUnique: jest.fn(({ where: w }: { where: Row }) => Promise.resolve(material(w.id) ?? null)),
      update: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        const m = material(w.id);
        m.stockQty = typeof data.stockQty === 'object' ? m.stockQty + Number(data.stockQty.increment) : data.stockQty;
        return Promise.resolve(m);
      }),
    },
    materialPurchase: scene.noPurchaseTable
      ? { findMany: jest.fn(missingTable), findFirst: jest.fn(missingTable), findUnique: jest.fn(missingTable), updateMany: jest.fn(missingTable) }
      : {
          findMany: jest.fn(({ where: w, orderBy }: { where?: Row; orderBy?: Row }) => Promise.resolve(sorted(purchases.filter((p) => where(p, w)), orderBy))),
          findFirst: jest.fn(({ where: w }: { where?: Row }) => Promise.resolve(purchases.find((p) => where(p, w)) ?? null)),
          findUnique: jest.fn(({ where: w }: { where: Row }) => {
            const p = purchases.find((x) => x.id === w.id);
            return Promise.resolve(p ? { ...p, material: material(p.materialId) } : null);
          }),
          updateMany: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
            const hit = purchases.filter((p) => where(p, w));
            hit.forEach((p) => Object.assign(p, data));
            return Promise.resolve({ count: hit.length });
          }),
        },
    workOrder: {
      findUnique: jest.fn(({ where: w }: { where: Row }) => Promise.resolve(workOrders.find((x) => x.id === w.id) ?? null)),
      findMany: jest.fn(({ where: w }: { where?: Row }) => Promise.resolve(workOrders.filter((x) => where(x, w)))),
      update: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        Object.assign(workOrders.find((x) => x.id === w.id) ?? {}, data);
        return Promise.resolve({});
      }),
    },
    queueEntry: { findFirst: jest.fn().mockResolvedValue({ status: 'IN_SERVICE' }) },
    vehicle: { update: jest.fn().mockResolvedValue({}) },
    materialRequest: {
      groupBy: jest.fn(({ where: w }: { where?: Row }) => {
        const sum = new Map<string, number>();
        for (const r of requests.filter((x) => where(x, w))) sum.set(r.materialId, (sum.get(r.materialId) ?? 0) + Number(r.quantity));
        return Promise.resolve([...sum].map(([materialId, quantity]) => ({ materialId, _sum: { quantity } })));
      }),
      findMany: jest.fn(({ where: w, orderBy }: { where?: Row; orderBy?: Row | Row[] }) => Promise.resolve(sorted(requests.filter((r) => where(r, w)), orderBy).map(withWaiting))),
      count: jest.fn(({ where: w }: { where?: Row }) => Promise.resolve(requests.filter((r) => where(r, w)).length)),
      findUnique: jest.fn(({ where: w }: { where: Row }) => {
        const r = requests.find((x) => x.id === w.id);
        return Promise.resolve(r ? withWaiting(r) : null);
      }),
      create: jest.fn(({ data }: { data: Row }) => {
        const row = { id: `req-${++seq}`, requestedAt: new Date(), ...data };
        requests.push(row);
        return Promise.resolve(row);
      }),
      updateMany: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        const hit = requests.filter((r) => where(r, w));
        hit.forEach((r) => Object.assign(r, data));
        return Promise.resolve({ count: hit.length });
      }),
    },
    partWaiting: {
      create: jest.fn(({ data }: { data: Row }) => {
        const row = { id: `pw-${++seq}`, resolvedAt: null, reasonCode: { description: 'Compra em andamento' }, ...data };
        waitings.push(row);
        return Promise.resolve(row);
      }),
      update: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        Object.assign(waitings.find((p) => p.id === w.id) ?? {}, data);
        return Promise.resolve({});
      }),
      updateMany: jest.fn(({ where: w, data }: { where: Row; data: Row }) => {
        const hit = waitings.filter((p) => where(p, w));
        hit.forEach((p) => Object.assign(p, data));
        return Promise.resolve({ count: hit.length });
      }),
    },
    auditLog: {
      create: jest.fn(({ data }: { data: Row }) => {
        audits.push(data);
        return Promise.resolve(data);
      }),
      findMany: jest.fn(({ where: w }: { where?: Row }) => Promise.resolve(audits.filter((a) => where(a, w)))),
    },
    reasonCode: {
      findUnique: jest.fn().mockResolvedValue(
        scene.reason === undefined ? { id: REASON_ID, code: 'COMPRA', description: 'Compra em andamento', list: 'PART_WAITING', isActive: true } : scene.reason,
      ),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: ACTOR, name: 'Marta Almoxarife' }]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma = { ...models, $transaction: (fn: (tx: unknown) => unknown) => fn(prisma) } as Row;
  const notifications = {
    notify: jest.fn((_tx: unknown, input: Row) => {
      notes.push(input);
      return Promise.resolve(undefined);
    }),
    notifyMany: jest.fn().mockResolvedValue([]),
  };
  const audit = {
    write: jest.fn((input: Row) => {
      audits.push(input);
      return Promise.resolve(undefined);
    }),
  };
  return { prisma, models, notifications, audit, sep, stop, seps, materials, material, requests, waitings, audits, notes, purchases, workOrders };
}
