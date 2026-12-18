import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { formatReaisShort, isAwaitingWithdrawal, isAwaitingWorkOrder, isRequestBlocking, type KanbanRow, type PoolComponentRow, type ToolRow } from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import type { MaterialsService } from '../../materials/materials.service';
import type { IaToolDef } from '../ia-tools.service';

/**
 * Ferramentas de estoque da ia.Transppass: o almoxarifado agora (reposição, balcão,
 * peças aguardando com prazo, ferramentas e pool) e o consumo de peças num período
 * (custo, quem mais consome e o que vai faltar). Só leitura; respostas compactas,
 * com chaves em português e valores já formatados.
 */

export type StockVehicleRef = { id: string; code: string; ccoPrefix?: string | null };

export interface StockToolsDeps {
  prisma: PrismaService;
  materials: MaterialsService;
  /** Acha o carro pelo prefixo do CCO, número ou placa; sem ela, a busca é feita aqui. */
  findVehicle?: (code: string) => Promise<StockVehicleRef | null>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

const DAY = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD');
/** Cobertura abaixo disto entra em "risco de faltar". */
export const COVERAGE_RISK_DAYS = 30;
export const COVERAGE_CRITICAL_DAYS = 7;
const OPEN_REQUEST = ['REQUESTED', 'SEPARATED', 'WAITING_PART'] as const;
/** OS que já não seguram nada: o pedido preso a ela não deixa carro parado. */
const WO_NOT_HOLDING = ['RELEASED', 'CANCELLED', 'AWAITING_ENTRY'];

const FOCOS = ['reposicao', 'pedidos', 'ferramentas', 'tudo'] as const;
type Foco = (typeof FOCOS)[number];

const POOL_LABELS: Record<string, string> = { IN_STOCK: 'no almoxarifado', IN_USE: 'montado em carro', IN_WORKSHOP: 'em recuperação', SCRAPPED: 'baixado' };

const carOf = (v: { code: string; ccoPrefix?: string | null } | null | undefined) => (v ? (v.ccoPrefix ?? v.code) : null);
const num = (v: unknown) => Number(v ?? 0);
const qty = (v: number) => (Number.isInteger(v) ? v : Math.round(v * 100) / 100);
const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const isoDay = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
const startOf = (iso: string) => new Date(`${iso}T00:00:00-03:00`);
const pct = (cur: number, prev: number) => (prev > 0 ? `${cur >= prev ? '+' : '−'}${Math.abs(Math.round(((cur - prev) / prev) * 100))}%` : null);

/** "há 40 min", "há 5 h", "há 3 dias". */
export function waitingText(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} dias`;
}

// ---------------------------------------------------------------------------
// almoxarifado
// ---------------------------------------------------------------------------

const requestSelect = {
  id: true,
  status: true,
  quantity: true,
  blocksTask: true,
  requestedAt: true,
  workOrderId: true,
  eventId: true,
  material: { select: { id: true, code: true, description: true, unit: true, stockQty: true } },
  workOrder: { select: { code: true, status: true, signalledAt: true, originWorkOrderId: true, vehicle: { select: { id: true, code: true, ccoPrefix: true, status: true } } } },
  event: { select: { code: true, vehicle: { select: { id: true, code: true, ccoPrefix: true, status: true } } } },
  partWaiting: { select: { expectedAt: true, resolvedAt: true, reasonCode: { select: { description: true } } } },
} satisfies Prisma.MaterialRequestSelect;

export type OpenRequest = Prisma.MaterialRequestGetPayload<{ select: typeof requestSelect }>;

/** Em que pé está o pedido no balcão. */
export function requestStage(r: Pick<OpenRequest, 'status' | 'blocksTask' | 'workOrderId' | 'eventId'>): 'aguarda_os' | 'aguardando_peca' | 'a_retirar' | 'a_separar' | 'a_entregar' {
  if (isAwaitingWorkOrder(r)) return 'aguarda_os';
  if (r.status === 'WAITING_PART') return 'aguardando_peca';
  if (isAwaitingWithdrawal(r)) return 'a_retirar';
  return r.status === 'SEPARATED' ? 'a_entregar' : 'a_separar';
}

const STAGE_LABEL = {
  aguarda_os: 'preso à falha, sem OS (carro na rua)',
  aguardando_peca: 'aguardando peça',
  a_retirar: 'a retirar (serviço já segue)',
  a_separar: 'a separar',
  a_entregar: 'separado, a entregar',
} as const;

/**
 * O pedido deixa carro parado? Só quando segura o serviço de uma OS que conta o carro
 * como parado (de evento ou da preventiva do plano, em andamento). O pedido da triagem
 * sem OS (carro na rua), o da OS aberta à mão e o da preventiva encaixada não contam.
 */
export function holdsStoppedCar(r: Pick<OpenRequest, 'status' | 'blocksTask' | 'workOrderId' | 'workOrder'>): boolean {
  const wo = r.workOrder;
  if (!r.workOrderId || !wo) return false;
  if (wo.signalledAt != null || wo.originWorkOrderId != null) return false;
  if (WO_NOT_HOLDING.includes(wo.status)) return false;
  return isRequestBlocking(r);
}

async function stockNow(deps: StockToolsDeps, foco: Foco) {
  const now = deps.now?.() ?? new Date();
  const [kanban, tools, pool, requests] = await Promise.all([
    deps.materials.listKanban() as Promise<KanbanRow[]>,
    deps.materials.listTools() as Promise<ToolRow[]>,
    deps.materials.listPool() as Promise<PoolComponentRow[]>,
    deps.prisma.materialRequest.findMany({ where: { status: { in: [...OPEN_REQUEST] } }, select: requestSelect, orderBy: { requestedAt: 'asc' } }),
  ]);

  const rows = requests.map((r) => {
    const vehicle = r.workOrder?.vehicle ?? r.event?.vehicle ?? null;
    const stage = requestStage(r);
    const segura = holdsStoppedCar(r);
    const pw = r.partWaiting && !r.partWaiting.resolvedAt ? r.partWaiting : null;
    const vencido = Boolean(pw && pw.expectedAt < now);
    return {
      r,
      vehicle,
      stage,
      segura,
      bacalhau: segura && vehicle?.status === 'AWAITING_PART',
      vencido,
      out: {
        material: `${r.material.code} ${r.material.description}`,
        qtd: `${qty(num(r.quantity))} ${r.material.unit}`,
        carro: carOf(vehicle),
        os: r.workOrder?.code ?? null,
        falha: !r.workOrderId ? (r.event?.code ?? null) : null,
        situacao: STAGE_LABEL[stage],
        esperaHa: waitingText(now.getTime() - r.requestedAt.getTime()),
        ...(segura ? { travaCarroNaOficina: true } : {}),
        ...(pw ? { prazoDaPeca: fmtDay(isoDay(pw.expectedAt)), motivo: pw.reasonCode.description, ...(vencido ? { prazoVencidoHa: waitingText(now.getTime() - pw.expectedAt.getTime()) } : {}) } : {}),
      },
    };
  });

  const byStage = (s: ReturnType<typeof requestStage>) => rows.filter((x) => x.stage === s);
  const distinctCars = (list: typeof rows) => [...new Set(list.map((x) => carOf(x.vehicle)).filter((c): c is string => Boolean(c)))];
  const stopped = rows.filter((x) => x.segura);
  const bacalhau = rows.filter((x) => x.bacalhau);
  const overdue = rows.filter((x) => x.vencido);

  // Material sem saldo com pedido esperando (qualquer etapa menos "a retirar", que já tem a peça).
  const waitingByMaterial = new Map<string, { code: string; description: string; stock: number; cars: Set<string>; requests: number; stopped: Set<string> }>();
  for (const x of rows) {
    if (x.stage === 'a_retirar' || x.stage === 'a_entregar') continue;
    if (num(x.r.material.stockQty) > 0) continue;
    const cur = waitingByMaterial.get(x.r.material.id) ?? { code: x.r.material.code, description: x.r.material.description, stock: num(x.r.material.stockQty), cars: new Set<string>(), requests: 0, stopped: new Set<string>() };
    cur.requests += 1;
    const car = carOf(x.vehicle);
    if (car) cur.cars.add(car);
    if (x.segura && car) cur.stopped.add(car);
    waitingByMaterial.set(x.r.material.id, cur);
  }

  const soon = new Date(now.getTime() + 30 * DAY);
  const calExpired = tools.filter((t) => t.isCalibrationExpired);
  const calSoon = tools.filter((t) => !t.isCalibrationExpired && t.calibrationDueAt && new Date(t.calibrationDueAt) < soon);
  const insufficient = tools.filter((t) => t.availableQty < t.requiredQty);
  const zeroKanban = kanban.filter((k) => k.stockQty <= 0);

  const alertas: string[] = [];
  for (const m of [...waitingByMaterial.values()].sort((a, b) => b.stopped.size - a.stopped.size || b.cars.size - a.cars.size)) {
    const cars = [...m.cars];
    const quem = cars.length ? `${cars.length} carro${cars.length > 1 ? 's' : ''} esperando (${cars.slice(0, 5).join(', ')})` : `${m.requests} pedido${m.requests > 1 ? 's' : ''} esperando`;
    alertas.push(`${m.description} (${m.code}) zerado e ${quem}${m.stopped.size ? `, ${m.stopped.size === cars.length ? (cars.length > 1 ? 'todos' : 'ele') : m.stopped.size} na oficina com o serviço travado` : ''}`);
  }
  const overdueStopped = overdue.filter((x) => x.segura);
  if (overdueStopped.length) alertas.push(`${overdueStopped.length} peça${overdueStopped.length > 1 ? 's' : ''} com prazo vencido travando carro na oficina (${distinctCars(overdueStopped).join(', ')})`);
  const overdueOther = overdue.length - overdueStopped.length;
  if (overdueOther > 0) alertas.push(`${overdueOther} peça${overdueOther > 1 ? 's' : ''} aguardando com prazo vencido`);
  if (bacalhau.length) {
    const cars = distinctCars(bacalhau);
    alertas.push(`${cars.length} carro${cars.length > 1 ? 's' : ''} parado${cars.length > 1 ? 's' : ''} aguardando peça (bacalhau): ${cars.join(', ')}`);
  }
  const zeroA = zeroKanban.filter((k) => k.abcClass === 'A');
  if (zeroA.length) alertas.push(`${zeroA.length} item${zeroA.length > 1 ? 's' : ''} curva A zerado${zeroA.length > 1 ? 's' : ''} no ponto de pedido: ${zeroA.slice(0, 4).map((k) => k.description).join('; ')}`);
  const zeroWaiting = zeroKanban.filter((k) => k.pendingRequests > 0 && !waitingByMaterial.has(k.id));
  if (zeroWaiting.length) alertas.push(`${zeroWaiting.length} item${zeroWaiting.length > 1 ? 's' : ''} zerado${zeroWaiting.length > 1 ? 's' : ''} com pedido da oficina esperando`);
  if (calExpired.length) alertas.push(`${calExpired.length} ferramenta${calExpired.length > 1 ? 's' : ''} com calibração vencida (empréstimo bloqueado): ${calExpired.slice(0, 4).map((t) => t.description).join('; ')}`);
  if (insufficient.length) alertas.push(`${insufficient.length} ferramenta${insufficient.length > 1 ? 's' : ''} abaixo da quantidade necessária: ${insufficient.slice(0, 4).map((t) => t.description).join('; ')}`);
  const oldestToSeparate = byStage('a_separar')[0];
  if (oldestToSeparate && now.getTime() - oldestToSeparate.r.requestedAt.getTime() > 4 * 3_600_000) {
    alertas.push(`Pedido mais antigo a separar espera há ${oldestToSeparate.out.esperaHa} (${oldestToSeparate.out.material}${oldestToSeparate.out.carro ? `, carro ${oldestToSeparate.out.carro}` : ''})`);
  }

  const out: Record<string, unknown> = {
    agora: now.toISOString(),
    alertas: alertas.length ? alertas : ['Nenhum risco no almoxarifado agora: nada zerado com pedido esperando, nenhuma peça com prazo vencido, nenhum carro parado por peça.'],
    resumo: {
      itensNoOuAbaixoDoPontoDePedido: kanban.length,
      zeradosNoPontoDePedido: zeroKanban.length,
      pedidosEmAberto: rows.length,
      carrosNaOficinaTravadosPorPeca: distinctCars(stopped).length,
      bacalhau: distinctCars(bacalhau).length,
      pecasComPrazoVencido: overdue.length,
      ferramentasComCalibracaoVencida: calExpired.length,
    },
  };

  if (foco === 'reposicao' || foco === 'tudo') {
    out.reposicao = {
      nota: 'Lista do ponto de pedido (kanban): itens com saldo no ponto ou abaixo. "pedidosEsperando" conta pedidos da oficina e da triagem que esperam o item, não compras; o sistema não registra pedido de compra ao fornecedor. "prazoFornecedorDias" é o prazo cadastrado do fornecedor.',
      total: kanban.length,
      zerados: zeroKanban.length,
      comPedidosEsperando: kanban.filter((k) => k.pendingRequests > 0).length,
      porCurva: Object.fromEntries(['A', 'B', 'C'].map((c) => [c, kanban.filter((k) => k.abcClass === c).length])),
      itens: kanban.slice(0, 20).map((k) => ({
        codigo: k.code,
        material: k.description,
        saldo: `${qty(k.stockQty)} ${k.unit}`,
        pontoDePedido: k.reorderPoint,
        ...(k.reorderQty ? { loteDeReposicao: k.reorderQty } : {}),
        curva: k.abcClass,
        fornecedor: k.supplierName,
        prazoFornecedorDias: k.supplierSlaDays,
        ...(k.pendingRequests ? { pedidosEsperando: k.pendingRequests } : {}),
        ...(k.isPreventive ? { preventiva: true } : {}),
      })),
    };
  }

  if (foco === 'pedidos' || foco === 'tudo') {
    out.pedidos = {
      nota: 'Pedido preso à falha sem OS (feito na triagem) não deixa carro parado: o carro segue na rua. OS aberta à mão e preventiva encaixada também não contam o carro como parado. "carrosNaOficinaTravadosPorPeca" são os carros parados na oficina com algum serviço esperando peça do balcão; "bacalhau" são os que estão parados só por peça (nenhum serviço andando).',
      porSituacao: Object.fromEntries((Object.keys(STAGE_LABEL) as (keyof typeof STAGE_LABEL)[]).map((s) => [STAGE_LABEL[s], byStage(s).length]).filter(([, n]) => n)),
      carrosNaOficinaTravadosPorPeca: distinctCars(stopped),
      bacalhau: distinctCars(bacalhau),
      comPrazoVencido: overdue.map((x) => x.out),
      maisAntigos: rows.slice(0, 10).map((x) => x.out),
    };
  }

  if (foco === 'ferramentas' || foco === 'tudo') {
    const poolCars = new Map(
      (
        await deps.prisma.vehicle.findMany({ where: { code: { in: pool.map((p) => p.currentVehicleCode).filter((c): c is string => Boolean(c)) } }, select: { code: true, ccoPrefix: true } })
      ).map((v) => [v.code, carOf(v)]),
    );
    out.ferramentas = {
      total: tools.length,
      emprestadas: tools.filter((t) => t.loanedToName).length,
      calibracaoVencida: calExpired.map((t) => ({ codigo: t.code, ferramenta: t.description, venceuEm: t.calibrationDueAt ? fmtDay(isoDay(new Date(t.calibrationDueAt))) : null })),
      calibracaoVenceEm30Dias: calSoon.map((t) => ({ codigo: t.code, ferramenta: t.description, venceEm: fmtDay(isoDay(new Date(t.calibrationDueAt as string))) })),
      insuficientes: insufficient.map((t) => ({ codigo: t.code, ferramenta: t.description, disponivel: t.availableQty, necessario: t.requiredQty })),
    };
    out.poolRotativo = {
      porSituacao: Object.fromEntries(Object.entries(pool.reduce<Record<string, number>>((a, p) => ({ ...a, [POOL_LABELS[p.status] ?? p.status]: (a[POOL_LABELS[p.status] ?? p.status] ?? 0) + 1 }), {}))),
      itens: pool.slice(0, 15).map((p) => ({
        serie: p.serialNumber,
        componente: `${p.materialCode} ${p.materialDescription}`,
        situacao: POOL_LABELS[p.status] ?? p.status,
        ...(p.currentVehicleCode ? { carro: poolCars.get(p.currentVehicleCode) ?? p.currentVehicleCode } : {}),
      })),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// consumo_pecas
// ---------------------------------------------------------------------------

type ConsumoInput = { de: string; ate: string; carro?: string; grupo?: string; material?: string };

async function defaultFindVehicle(prisma: PrismaService, code: string): Promise<StockVehicleRef | null> {
  const c = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!c) return null;
  return prisma.vehicle.findFirst({
    where: { OR: [{ ccoPrefix: c }, { code: { equals: c, mode: 'insensitive' } }, { plate: { equals: c, mode: 'insensitive' } }, { code: { endsWith: c } }] },
    orderBy: { code: 'asc' },
    select: { id: true, code: true, ccoPrefix: true },
  });
}

async function partsConsumption(deps: StockToolsDeps, i: ConsumoInput) {
  const { prisma } = deps;
  if (i.ate < i.de) return { erro: 'A data final vem antes da inicial' };
  const from = startOf(i.de);
  const to = new Date(startOf(i.ate).getTime() + DAY); // exclusivo
  const span = to.getTime() - from.getTime();
  const prevFrom = new Date(from.getTime() - span);

  let vehicle: StockVehicleRef | null = null;
  if (i.carro) {
    vehicle = deps.findVehicle ? await deps.findVehicle(i.carro) : await defaultFindVehicle(prisma, i.carro);
    if (!vehicle) return { erro: `Carro ${i.carro} não encontrado na frota` };
  }
  const material = i.material?.trim();
  const filter: Prisma.MaintenanceRecordMaterialWhereInput = {
    ...(i.grupo ? { className: { contains: i.grupo.trim(), mode: 'insensitive' } } : {}),
    ...(material ? { OR: [{ materialCode: material }, { description: { contains: material, mode: 'insensitive' } }] } : {}),
  };
  const carFilter: Prisma.MaintenanceRecordMaterialWhereInput = vehicle ? { vehicleId: vehicle.id } : {};
  const recorte = {
    periodo: i.de === i.ate ? fmtDay(i.de) : `${fmtDay(i.de)} a ${fmtDay(i.ate)}`,
    ...(vehicle ? { carro: carOf(vehicle) } : {}),
    ...(i.grupo ? { grupo: i.grupo } : {}),
    ...(material ? { material } : {}),
  };

  const last = await prisma.maintenanceRecordMaterial.findFirst({ orderBy: { appliedAt: 'desc' }, select: { appliedAt: true } });
  const dadosAte = last ? fmtDay(isoDay(last.appliedAt)) : null;
  const where: Prisma.MaintenanceRecordMaterialWhereInput = { ...filter, ...carFilter, appliedAt: { gte: from, lt: to } };
  const total = await prisma.maintenanceRecordMaterial.aggregate({ where, _sum: { totalCost: true, quantity: true }, _count: { _all: true } });
  if (!total._count._all) {
    return { ...recorte, semDados: 'Sem dados para este período', ...(dadosAte ? { dadosAte } : {}) };
  }

  const prevWhere: Prisma.MaintenanceRecordMaterialWhereInput = { ...filter, ...carFilter, appliedAt: { gte: prevFrom, lt: from } };
  // O consumo diário para a cobertura é o da frota inteira (o estoque é um só), no mesmo recorte de grupo/material.
  const effectiveTo = last ? new Date(Math.min(to.getTime(), startOf(isoDay(last.appliedAt)).getTime() + DAY)) : to;
  const days = Math.max(1, Math.round((effectiveTo.getTime() - from.getTime()) / DAY));
  const fleetWhere: Prisma.MaintenanceRecordMaterialWhereInput = { ...filter, appliedAt: { gte: from, lt: effectiveTo }, materialCode: { not: null } };

  const [prev, mats, matsQty, classes, cars, fleetByMat] = await Promise.all([
    prisma.maintenanceRecordMaterial.aggregate({ where: prevWhere, _sum: { totalCost: true }, _count: { _all: true } }),
    prisma.maintenanceRecordMaterial.groupBy({ by: ['materialCode', 'description'], where, _sum: { totalCost: true, quantity: true }, orderBy: { _sum: { totalCost: 'desc' } }, take: 12 }),
    prisma.maintenanceRecordMaterial.groupBy({ by: ['materialCode', 'description'], where, _sum: { totalCost: true, quantity: true }, orderBy: { _sum: { quantity: 'desc' } }, take: 8 }),
    prisma.maintenanceRecordMaterial.groupBy({ by: ['className'], where, _sum: { totalCost: true }, orderBy: { _sum: { totalCost: 'desc' } }, take: 10 }),
    vehicle ? Promise.resolve([]) : prisma.maintenanceRecordMaterial.groupBy({ by: ['vehicleId'], where: { ...where, vehicleId: { not: null } }, _sum: { totalCost: true }, _count: { _all: true }, orderBy: { _sum: { totalCost: 'desc' } }, take: 10 }),
    prisma.maintenanceRecordMaterial.groupBy({ by: ['materialCode'], where: fleetWhere, _sum: { quantity: true, totalCost: true }, _count: { _all: true } }),
  ]);
  const prevClasses = classes.length
    ? await prisma.maintenanceRecordMaterial.groupBy({ by: ['className'], where: { ...prevWhere, className: { in: classes.map((c) => c.className).filter((c): c is string => c !== null) } }, _sum: { totalCost: true } })
    : [];
  const prevByClass = new Map(prevClasses.map((c) => [c.className, num(c._sum.totalCost)]));

  const carIds = (cars as { vehicleId: string | null }[]).map((c) => c.vehicleId as string);
  const carNames = new Map(
    carIds.length ? (await prisma.vehicle.findMany({ where: { id: { in: carIds } }, select: { id: true, code: true, ccoPrefix: true } })).map((v) => [v.id, carOf(v)]) : [],
  );

  // Cobertura: saldo ÷ consumo diário, só para itens aplicados em mais de uma ficha no período.
  const consumed = fleetByMat.filter((m) => m.materialCode && m._count._all >= 2 && num(m._sum.quantity) > 0);
  const stock = consumed.length
    ? await prisma.material.findMany({
        where: { code: { in: consumed.map((m) => m.materialCode as string) }, isActive: true },
        select: { code: true, description: true, unit: true, stockQty: true, reorderPoint: true, abcClass: true, supplier: { select: { name: true, claimSlaDays: true } } },
      })
    : [];
  const stockByCode = new Map(stock.map((s) => [s.code, s]));
  const risk = consumed
    .map((m) => {
      const s = stockByCode.get(m.materialCode as string);
      if (!s) return null;
      const daily = num(m._sum.quantity) / days;
      const saldo = num(s.stockQty);
      const cobertura = saldo <= 0 ? 0 : saldo / daily;
      return { m, s, daily, saldo, cobertura, custo: num(m._sum.totalCost) };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null && x.cobertura < COVERAGE_RISK_DAYS)
    .sort((a, b) => a.cobertura - b.cobertura || b.custo - a.custo);

  const cur = num(total._sum.totalCost);
  const prevCost = num(prev._sum.totalCost);
  const matOut = (m: (typeof mats)[number]) => ({
    codigo: m.materialCode,
    material: m.description,
    qtd: qty(num(m._sum.quantity)),
    custo: formatReaisShort(num(m._sum.totalCost)),
    participacao: cur > 0 ? `${(Math.round((num(m._sum.totalCost) / cur) * 1000) / 10).toLocaleString('pt-BR')}%` : null,
  });

  return {
    ...recorte,
    ...(dadosAte ? { dadosAte } : {}),
    ...(effectiveTo < to ? { aviso: `As fichas vão só até ${dadosAte}: o período pedido está incompleto e a comparação com o anterior fica desigual.` } : {}),
    total: { custo: formatReaisShort(cur), pecasAplicadas: total._count._all, quantidade: qty(num(total._sum.quantity)) },
    periodoAnterior: {
      periodo: `${fmtDay(isoDay(prevFrom))} a ${fmtDay(isoDay(new Date(from.getTime() - DAY)))}`,
      custo: prev._count._all ? formatReaisShort(prevCost) : 'Sem dados para este período',
      ...(prev._count._all ? { variacao: pct(cur, prevCost) } : {}),
    },
    maisCarosPorCusto: mats.map(matOut),
    maisConsumidosPorQuantidade: matsQty.map(matOut),
    gruposPorCusto: classes.map((c) => {
      const p = prevByClass.get(c.className) ?? 0;
      return { grupo: c.className ?? 'Sem grupo', custo: formatReaisShort(num(c._sum.totalCost)), ...(p > 0 ? { vsAnterior: pct(num(c._sum.totalCost), p) } : {}) };
    }),
    ...(vehicle
      ? {}
      : {
          carrosPorCusto: (cars as { vehicleId: string | null; _sum: { totalCost: unknown }; _count: { _all: number } }[]).map((c) => ({
            carro: carNames.get(c.vehicleId as string) ?? '?',
            custo: formatReaisShort(num(c._sum.totalCost)),
            pecas: c._count._all,
          })),
        }),
    riscoDeFaltar: {
      nota: `Cobertura = saldo atual ÷ consumo médio diário da frota inteira em ${days} dia${days > 1 ? 's' : ''} do período${vehicle ? ' (o estoque é um só, então a cobertura não olha só o carro)' : ''}. Entra o item aplicado em 2 fichas ou mais e com cobertura abaixo de ${COVERAGE_RISK_DAYS} dias. Compare com o prazo do fornecedor para recomendar compra antecipada.`,
      total: risk.length,
      porNivel: { zerado: risk.filter((x) => x.saldo <= 0).length, critico: risk.filter((x) => x.saldo > 0 && x.cobertura < COVERAGE_CRITICAL_DAYS).length, atencao: risk.filter((x) => x.cobertura >= COVERAGE_CRITICAL_DAYS).length },
      itens: risk.slice(0, 15).map((x) => ({
        codigo: x.s.code,
        material: x.s.description,
        saldo: `${qty(x.saldo)} ${x.s.unit}`,
        consumoPorDia: qty(Math.round(x.daily * 100) / 100),
        coberturaDias: x.saldo <= 0 ? 0 : Math.round(x.cobertura * 10) / 10,
        nivel: x.saldo <= 0 ? 'zerado' : x.cobertura < COVERAGE_CRITICAL_DAYS ? 'crítico' : 'atenção',
        paraCobrir30Dias: Math.max(0, Math.ceil(x.daily * 30 - x.saldo)),
        curva: x.s.abcClass,
        ...(x.s.supplier ? { fornecedor: x.s.supplier.name, prazoFornecedorDias: x.s.supplier.claimSlaDays } : {}),
        custoNoPeriodo: formatReaisShort(x.custo),
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// definições
// ---------------------------------------------------------------------------

export function buildStockTools(deps: StockToolsDeps): IaToolDef[] {
  return [
    {
      name: 'almoxarifado',
      description:
        'O almoxarifado e o balcão de peças AGORA, para avisar riscos: itens no ponto de pedido ou abaixo e zerados (curva ABC, fornecedor, prazo do fornecedor, quantos pedidos esperam cada item); pedidos da oficina e da triagem em aberto (a separar, a entregar, a retirar, aguardando peça com prazo e se venceu), os mais antigos com carro e OS ou falha; quais deixam carro parado e quais carros estão em bacalhau (parados aguardando peça); ferramentas com calibração vencida, a vencer em 30 dias e insuficientes; pool rotativo. Traz "alertas" prontos (ex.: item zerado com carros esperando, peça com prazo vencido segurando carro). Use para "como está o estoque", "o que está faltando", "tem carro parado por peça", "quais peças estão atrasadas", "ferramentas vencidas". Pedido preso a uma falha ainda sem OS não deixa carro parado (o carro está na rua). Para consumo e custo de peças num período, use consumo_pecas.',
      schema: z.object({ foco: z.enum(FOCOS).optional() }),
      inputSchema: {
        type: 'object',
        properties: { foco: { type: 'string', enum: [...FOCOS], description: 'Parte a detalhar: reposicao (ponto de pedido), pedidos (balcão e bacalhau), ferramentas (calibração e pool) ou tudo (padrão). Os alertas vêm sempre.' } },
        additionalProperties: false,
      },
      label: (i) => (i.foco === 'reposicao' ? 'Reposição do almoxarifado' : i.foco === 'pedidos' ? 'Pedidos de peça em aberto' : i.foco === 'ferramentas' ? 'Ferramentas e pool' : 'Almoxarifado agora'),
      run: (i) => stockNow(deps, (i.foco as Foco | undefined) ?? 'tudo'),
    },
    {
      name: 'consumo_pecas',
      description:
        'Consumo e custo de peças aplicadas nas fichas de manutenção num período: total gasto, materiais mais caros e mais consumidos, grupos de peça (ex.: FREIO, MOTOR, FUNILARIA) com variação, carros que mais consumiram, comparação com o período anterior de mesmo tamanho e, cruzando com o saldo atual e o consumo médio diário, os itens com risco de faltar (cobertura em dias = saldo ÷ consumo por dia), com quanto comprar para cobrir 30 dias. Use para "quanto gastamos de peça X", "quanto o carro Y gastou de peça", "o que mais consome", "qual grupo de peça mais pesa", "o que vai faltar / o que comprar antes". Filtros opcionais: carro (prefixo ou placa), grupo de peça e material (código ou parte do nome). Os dados das fichas vão até "dadosAte".',
      schema: z.object({
        de: day,
        ate: day,
        carro: z.string().trim().min(2).max(12).optional(),
        grupo: z.string().trim().min(2).max(60).optional(),
        material: z.string().trim().min(2).max(80).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'Início, AAAA-MM-DD' },
          ate: { type: 'string', description: 'Fim, AAAA-MM-DD (inclusive)' },
          carro: { type: 'string', description: 'Prefixo do carro (ex.: 81759) ou placa' },
          grupo: { type: 'string', description: 'Grupo de peça (ex.: FREIO, SUSPENSAO, FUNILARIA); parte do nome serve' },
          material: { type: 'string', description: 'Código do material ou parte da descrição (ex.: LONA DE FREIO)' },
        },
        required: ['de', 'ate'],
        additionalProperties: false,
      },
      label: (i) => {
        const de = String(i.de ?? '');
        const ate = String(i.ate ?? '');
        const p = de && ate ? (de === ate ? fmtDay(de).slice(0, 5) : `${fmtDay(de).slice(0, 5)} a ${fmtDay(ate).slice(0, 5)}`) : '';
        return `Consumo de peças${i.material ? ` (${String(i.material)})` : i.grupo ? ` (${String(i.grupo)})` : ''}${i.carro ? ` do carro ${String(i.carro)}` : ''}${p ? ` de ${p}` : ''}`;
      },
      run: (i) => partsConsumption(deps, i as unknown as ConsumoInput),
    },
  ];
}
