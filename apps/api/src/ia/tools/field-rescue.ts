import { z } from 'zod';
import { EventStatus, FieldOutcome, FieldServiceKind, type Prisma } from '@prisma/client';
import { PAM_LIMIT_MINUTES, type DashboardWidget, type WidgetQuery } from '@app/shared';
import type { PrismaService } from '../../prisma/prisma.service';
import { byEventVehicle, byVehicle } from '../../common/vehicle-scope';
import type { IaToolDef } from '../ia-tools.service';
import { resolveVehicleRef } from './car-ref';
import { internalNote, shortDay } from './common';

/**
 * socorros: os atendimentos na rua, pela MESMA conta do cartão Socorros do Dashboard. O total é
 * o do próprio cartão (WidgetsService.build com kind 'rescues': despachados no sistema + fichas
 * de socorro "S" e chamados SOS do histórico importado), no período que o cartão de fato usa. A
 * ferramenta abre esse total pelas duas fontes e, para os despachados no sistema (os únicos com
 * horários e desfecho), traz PAM x Socorro e reclassificados, os desfechos, as medianas de tempo,
 * quem está em aberto agora e desde quando o desfecho é registrado. Só leitura; "sem dado" nunca
 * vira zero; o sistema calcula, a IA só redige.
 */

export type RescueVehicleRef = { id: string; code: string; ccoPrefix: string | null; plate?: string | null };

export interface FieldRescueDeps {
  prisma: PrismaService;
  /** O cartão Socorros: o total, o período usado e a comparação vêm dele (WidgetsService). */
  widgets: { build(q: WidgetQuery): Promise<DashboardWidget> };
  /** Acha o carro pelo prefixo do CCO, número interno ou placa; sem ela, vale resolveVehicleRef. */
  findVehicle?: (ref: string) => Promise<RescueVehicleRef | null>;
  /** Relógio injetável para os testes. */
  now?: () => Date;
}

/** Atendimentos em aberto listados (os mais antigos primeiro); os outros são contados. */
export const RESCUE_OPEN_LISTED = 15;
/** Carros com mais socorros listados no período. */
export const RESCUE_TOP_CARS = 10;
/** Socorros do carro listados (os mais recentes primeiro) quando a consulta é de um carro só. */
export const RESCUE_CAR_LISTED = 15;
export const RESCUE_NO_DATA = 'Sem dados para este período';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isRealDay = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const day = z.string().regex(ISO_DAY, 'AAAA-MM-DD').refine(isRealDay, 'Dia inexistente');

export const rescuesSchema = z
  .object({ de: day.optional(), ate: day.optional(), carro: z.string().trim().min(1).max(24).optional() })
  .refine((x) => !x.de || !x.ate || x.de <= x.ate, { message: 'de deve ser antes de ate', path: ['ate'] });
type RescuesInput = z.infer<typeof rescuesSchema>;

// As mesmas funções de dia do cartão (widgets.service.ts): dia civil no fuso do servidor.
const startOfDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 0, 0, 0, 0);
};
const endOfDay = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d, 23, 59, 59, 999);
};
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const fmtRange = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} a ${fmtDay(to)}`);
const fmtDate = (d: Date | null | undefined) => (d ? fmtDay(isoDay(d)) : null);
const fmtStamp = (d: Date) => `${fmtDay(isoDay(d)).slice(0, 5)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const carOf = (v: { code: string; ccoPrefix?: string | null } | null | undefined) => (v ? (v.ccoPrefix ?? v.code) : null);
const short = (text: string | null | undefined, max = 80) => {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** "12 min", "1 h 20 min", "2 dias 3 h". */
export function durationText(minutes: number): string {
  const min = Math.max(0, Math.round(minutes));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  if (h < 48) return rest ? `${h} h ${rest} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} dias ${h % 24} h` : `${d} dias`;
}

/** Mediana em minutos; nula sem amostra. */
export function medianMinutes(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Socorros do histórico importado: ficha de tipo S (socorro) ou chamado do grupo SOS no CCO. É a
 * regra de `importedRescueWhere` do cartão (widgets.service.ts), repetida aqui porque lá ela não é
 * exportada; o teste prova que o filtro é o mesmo.
 */
export function importedRescueWhere(from: Date, to: Date, vehicleId?: string): Prisma.FailureEventWhereInput {
  return {
    isImported: true,
    status: { not: EventStatus.CANCELLED },
    reportedAt: { gte: from, lte: to },
    OR: [{ fichaKind: 'S' }, { ccoGroup: 'SOS' }],
    ...byVehicle(vehicleId),
  };
}

/** Em aberto agora: a mesma regra dos avisos do Dashboard e do sininho (sem desfecho, ficha não encerrada). */
export function openRescueWhere(vehicleId?: string): Prisma.FieldServiceWhereInput {
  return {
    outcome: null,
    event: { status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] }, ...(vehicleId ? { vehicleId } : {}) },
  };
}

const fieldSelect = {
  id: true,
  kind: true,
  reclassifiedAt: true,
  dispatchedAt: true,
  arrivedAt: true,
  startedAt: true,
  finishedAt: true,
  outcome: true,
  supportVehicleCode: true,
  estimatedRepairMinutes: true,
  _count: { select: { materials: true } },
  event: {
    select: {
      code: true,
      status: true,
      reportedAt: true,
      lineCode: true,
      locationDescription: true,
      reportedDescription: true,
      vehicleId: true,
      catalogItem: { select: { description: true } },
      vehicle: { select: { id: true, code: true, ccoPrefix: true } },
    },
  },
} satisfies Prisma.FieldServiceSelect;
type FieldRow = Prisma.FieldServiceGetPayload<{ select: typeof fieldSelect }>;

const OUTCOME_KEY: Record<FieldOutcome, string> = {
  RESOLVED_IN_FIELD: 'resolvidoNaRua',
  TOWED: 'rebocado',
  RETURNED_UNDER_OWN_POWER: 'voltouRodando',
  NOT_FOUND: 'carroNaoLocalizado',
  CANCELLED: 'atendimentoCancelado',
};
const OUTCOME_TEXT: Record<FieldOutcome, string> = {
  RESOLVED_IN_FIELD: 'resolvido na rua',
  TOWED: 'rebocado',
  RETURNED_UNDER_OWN_POWER: 'voltou rodando para a garagem',
  NOT_FOUND: 'carro não localizado',
  CANCELLED: 'atendimento cancelado',
};
const kindText = (k: FieldServiceKind) => (k === FieldServiceKind.PAM ? 'PAM' : 'Socorro');
const minutesBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

function timing(rows: FieldRow[], pick: (r: FieldRow) => [Date | null | undefined, Date | null | undefined], missing: string) {
  const values: number[] = [];
  for (const r of rows) {
    const [a, b] = pick(r);
    if (a && b && b.getTime() >= a.getTime()) values.push(minutesBetween(a, b));
  }
  const m = medianMinutes(values);
  if (m === null) return { mediana: 'sem dado', motivo: missing };
  return { mediana: durationText(m), base: `${values.length} de ${rows.length} atendimentos despachados no período` };
}

function variation(cur: number, prev: number | null): string | null {
  if (prev === null) return null;
  if (prev === 0) return cur === 0 ? 'igual' : null;
  const p = Math.round(((cur - prev) / prev) * 100);
  return p === 0 ? 'igual' : `${p > 0 ? '+' : '−'}${Math.abs(p)}%`;
}

/** Os despachados no sistema no período: tipo, desfechos e tempos. */
export function dispatchedOut(rows: FieldRow[]) {
  const reclassified = rows.filter((r) => r.reclassifiedAt).length;
  const pam = rows.filter((r) => r.kind === FieldServiceKind.PAM).length;
  const socorro = rows.length - pam;
  const withOutcome = rows.filter((r) => r.outcome);
  const outcomes: Record<string, number> = {};
  for (const o of Object.values(FieldOutcome)) outcomes[OUTCOME_KEY[o]] = withOutcome.filter((r) => r.outcome === o).length;
  const resolved = outcomes.resolvidoNaRua ?? 0;
  const support = new Map<string, number>();
  for (const r of rows) if (r.supportVehicleCode) support.set(r.supportVehicleCode, (support.get(r.supportVehicleCode) ?? 0) + 1);
  return {
    total: rows.length,
    tipo: {
      pam,
      socorro,
      reclassificadosDePamParaSocorro: reclassified,
      socorroDesdeODespacho: socorro - reclassified,
      regra: `PAM é o atendimento na rua de até ${PAM_LIMIT_MINUTES} min; o que passa disso sem desfecho vira Socorro sozinho (reclassificado). O tipo mostrado é o de agora.`,
    },
    desfechos: {
      comDesfecho: withOutcome.length,
      semDesfecho: rows.length - withOutcome.length,
      ...outcomes,
      // A mesma conta do indicador (metrics.fieldResolution): resolvidos na rua ÷ atendimentos com desfecho.
      taxaResolvidosNaRua: withOutcome.length ? `${Math.round((resolved / withOutcome.length) * 100)}% (${resolved} de ${withOutcome.length} com desfecho)` : 'sem dado (nenhum atendimento do período tem desfecho)',
    },
    tempos: {
      registroDaFalhaAoDespacho: timing(rows, (r) => [r.event.reportedAt, r.dispatchedAt], 'nenhum atendimento despachado no período'),
      despachoAChegada: timing(rows, (r) => [r.dispatchedAt, r.arrivedAt], 'nenhum atendimento do período tem a chegada registrada'),
      chegadaAoFim: timing(rows, (r) => [r.arrivedAt, r.finishedAt], 'nenhum atendimento do período tem chegada e fim registrados'),
      despachoAoFim: timing(rows, (r) => [r.dispatchedAt, r.finishedAt], 'nenhum atendimento do período tem o fim registrado'),
    },
    comCarroDeApoioInformado: [...support.values()].reduce((a, b) => a + b, 0),
    ...(support.size ? { carrosDeApoio: [...support.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([apoio, atendimentos]) => ({ apoio, atendimentos })) } : {}),
    comMaterialAplicado: rows.filter((r) => r._count.materials > 0).length,
  };
}

/** Um atendimento em aberto, como a tela de Socorro mostra. */
export function openOut(f: FieldRow, now: Date) {
  const e = f.event;
  const who = f.kind === FieldServiceKind.PAM ? 'PAM' : 'socorro';
  return {
    carro: carOf(e.vehicle),
    ficha: e.code,
    tipo: kindText(f.kind),
    ...(f.reclassifiedAt ? { reclassificado: `começou como PAM e virou Socorro em ${fmtStamp(f.reclassifiedAt)}` } : {}),
    falha: short(e.catalogItem?.description ?? e.reportedDescription),
    linha: e.lineCode ?? null,
    local: short(e.locationDescription, 60),
    quebradoHa: durationText(minutesBetween(e.reportedAt, now)),
    situacao: f.arrivedAt ? `${who} no local há ${durationText(minutesBetween(f.arrivedAt, now))}` : `aguardando ${who} há ${durationText(minutesBetween(f.dispatchedAt, now))}`,
    despachadoEm: fmtStamp(f.dispatchedAt),
    ...(f.supportVehicleCode ? { carroDeApoio: f.supportVehicleCode } : {}),
    ...(f.estimatedRepairMinutes ? { reparoPrevisto: durationText(f.estimatedRepairMinutes) } : {}),
  };
}

async function rescues(deps: FieldRescueDeps, input: RescuesInput) {
  const { prisma } = deps;
  const now = deps.now?.() ?? new Date();
  const today = isoDay(now);
  const ate = input.ate ?? today;
  const de = input.de ?? (input.ate ? `${input.ate.slice(0, 7)}-01` : `${today.slice(0, 7)}-01`);
  if (de > ate) return { erro: 'O início do período é depois do fim.' };

  let vehicle: RescueVehicleRef | null = null;
  if (input.carro) {
    vehicle = await (deps.findVehicle ? deps.findVehicle(input.carro) : resolveVehicleRef(prisma, input.carro));
    if (!vehicle) return { erro: `Carro "${input.carro}" não encontrado. Informe o prefixo do CCO (ex.: 81759), o número interno ou a placa.` };
  }
  const vId = vehicle?.id;

  // O número é o do cartão: a mesma chamada que o Dashboard faz.
  const card = await deps.widgets.build({ kind: 'rescues', from: de, to: ate, ...(vId ? { vehicleId: vId } : {}) } as WidgetQuery);
  const used = card.used ?? { from: de, to: ate };
  const from = startOfDay(used.from);
  const to = endOfDay(used.to);
  const importedWhere = importedRescueWhere(from, to, vId);

  const [rows, importedGroups, openRows, importedSpan, dispatchedSpan, firstOutcome] = await Promise.all([
    prisma.fieldService.findMany({ where: { dispatchedAt: { gte: from, lte: to }, ...byEventVehicle(vId) }, select: fieldSelect, orderBy: { dispatchedAt: 'desc' } }),
    prisma.failureEvent.groupBy({ by: ['fichaKind'], where: importedWhere, _count: { _all: true } }),
    prisma.fieldService.findMany({ where: openRescueWhere(vId), select: fieldSelect, orderBy: { dispatchedAt: 'asc' } }),
    // Até que dia cada fonte chegou, na frota inteira (a regra de DashboardService.dataThroughAll).
    prisma.failureEvent.aggregate({ where: { isImported: true, status: { not: EventStatus.CANCELLED }, OR: [{ fichaKind: 'S' }, { ccoGroup: 'SOS' }] }, _min: { reportedAt: true }, _max: { reportedAt: true } }),
    prisma.fieldService.aggregate({ _min: { dispatchedAt: true }, _max: { dispatchedAt: true } }),
    // Desde quando há desfecho: a mesma consulta de `systemSince` do cartão Resolução em campo.
    prisma.fieldService.findFirst({ where: { outcome: { not: null } }, orderBy: { dispatchedAt: 'asc' }, select: { dispatchedAt: true } }),
  ]);

  const fichasS = importedGroups.filter((g) => g.fichaKind === 'S').reduce((a, g) => a + g._count._all, 0);
  const imported = importedGroups.reduce((a, g) => a + g._count._all, 0);
  const dispatched = rows.length;
  const sum = dispatched + imported;
  const outcomeSince = fmtDate(firstOutcome?.dispatchedAt);

  const cobertura = {
    fichasDeSocorroEChamadosSosImportadosAte: fmtDate(importedSpan._max.reportedAt) ?? 'sem dado',
    despachosNoSistemaAte: fmtDate(dispatchedSpan._max.dispatchedAt) ?? 'sem dado',
    primeiroSocorroImportado: fmtDate(importedSpan._min.reportedAt) ?? 'sem dado',
    primeiroDespachoNoSistema: fmtDate(dispatchedSpan._min.dispatchedAt) ?? 'sem dado',
    desfechoRegistradoDesde: outcomeSince ?? 'ainda não há atendimento com desfecho registrado no sistema',
    nota: 'Horários (despacho, chegada, fim), tipo PAM ou Socorro e desfecho só existem nos atendimentos despachados no sistema. As fichas de socorro e os chamados SOS do sistema anterior entram na contagem, sem horário de atendimento nem desfecho.',
  };

  const semDado = card.value === null;
  const pedido = fmtRange(de, ate);
  const usado = fmtRange(used.from, used.to);
  const avisos: string[] = [];
  // O cartão recuou para outra janela, sem nenhum dia em comum com o período pedido.
  const moved = !semDado && used.to < de;
  // O cartão parou antes do fim do período pedido: ao usuário vai só a data.
  const shortened = !semDado && !moved && (used.from !== de || used.to !== ate);
  if (!semDado && !moved && sum !== card.value) {
    avisos.push(`A abertura por origem soma ${sum} e o cartão Socorros mostra ${card.value}: vale o número do cartão; a diferença vem de registro lançado entre as duas leituras ou de filtro do cartão.`);
  }

  const open = {
    total: openRows.length,
    ...(openRows.length > RESCUE_OPEN_LISTED ? { mostrando: `${RESCUE_OPEN_LISTED} de ${openRows.length} (os mais antigos)` } : {}),
    criterio: 'sem desfecho e com a ficha ainda aberta, em qualquer data (não depende do período pedido)',
    lista: openRows.slice(0, RESCUE_OPEN_LISTED).map((f) => openOut(f, now)),
  };

  const base = {
    periodoPedido: pedido,
    periodoUsado: semDado || moved ? null : usado,
    recorte: vehicle ? `carro ${carOf(vehicle)}` : 'frota inteira',
    cobertura,
    ...(shortened ? { dadosAte: fmtDay(used.to), fraseParaOUsuario: `Socorros atualizados até ${shortDay(used.to)}.` } : {}),
    ...(avisos.length ? { avisos } : {}),
  };

  if (moved) {
    const ultimo = [importedSpan._max.reportedAt, dispatchedSpan._max.dispatchedAt].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime()).pop();
    return {
      ...base,
      socorros: RESCUE_NO_DATA,
      semDados: `${RESCUE_NO_DATA}. Socorros atualizados até ${fmtDate(ultimo) ?? usado}.`,
      notaInterna: internalNote(`não há socorro registrado de ${pedido}: não trate como zero socorro.`),
      oCartaoMostra: {
        nota: 'Sem socorro no período pedido, o cartão do Dashboard recua para a última janela com dado, do mesmo tamanho. Esse número NÃO é do período pedido: só cite se disser de que dias ele é.',
        periodo: usado,
        total: card.value,
      },
      emAbertoAgora: open,
    };
  }

  if (semDado) {
    return {
      ...base,
      socorros: RESCUE_NO_DATA,
      motivo: importedSpan._min.reportedAt || dispatchedSpan._min.dispatchedAt ? 'O período termina antes do primeiro socorro registrado.' : 'Ainda não há socorro registrado no sistema.',
      emAbertoAgora: open,
    };
  }

  const previous =
    card.previousRange && card.previous !== null && card.previous !== undefined
      ? { periodo: fmtRange(card.previousRange.from, card.previousRange.to), total: card.previous, variacao: variation(card.value as number, card.previous) }
      : { total: RESCUE_NO_DATA };

  return {
    ...base,
    socorros: {
      total: card.value,
      origemDoNumero: 'cartão Socorros do Dashboard (despachados no sistema + fichas de socorro e chamados SOS do sistema anterior)',
      despachadosNoSistema: dispatched,
      importados: { total: imported, fichasDeSocorroS: fichasS, chamadosSosSemFichaDeSocorro: imported - fichasS },
      ...(card.detail ? { detalheNoCartao: card.detail } : {}),
      periodoAnterior: previous,
    },
    atendimentosDespachadosNoSistema:
      dispatched > 0
        ? dispatchedOut(rows)
        : {
            total: 0,
            nota: `Nenhum atendimento foi despachado pelo sistema neste período${vehicle ? ' para este carro' : ''}: tipo PAM ou Socorro, desfechos (resolvido na rua, rebocado, voltou rodando, não localizado) e tempos ficam sem dado.`,
            notaInterna: internalNote('os socorros do histórico não trazem tipo, desfecho nem tempos: não trate como zero nem como "não houve".'),
          },
    emAbertoAgora: open,
    ...(vehicle ? await carList(prisma, rows, importedWhere, imported) : await topCars(prisma, rows, importedWhere)),
  };
}

/** Frota: os carros com mais socorros no período (as duas fontes somadas). */
async function topCars(prisma: PrismaService, rows: FieldRow[], importedWhere: Prisma.FailureEventWhereInput) {
  const groups = await prisma.failureEvent.groupBy({ by: ['vehicleId'], where: importedWhere, _count: { _all: true } });
  const byCar = new Map<string, number>();
  for (const g of groups) byCar.set(g.vehicleId, (byCar.get(g.vehicleId) ?? 0) + g._count._all);
  for (const r of rows) byCar.set(r.event.vehicleId, (byCar.get(r.event.vehicleId) ?? 0) + 1);
  if (!byCar.size) return {};
  const ranked = [...byCar.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, RESCUE_TOP_CARS);
  const vehicles = await prisma.vehicle.findMany({ where: { id: { in: top.map(([id]) => id) } }, select: { id: true, code: true, ccoPrefix: true } });
  const label = new Map(vehicles.map((v) => [v.id, carOf(v)]));
  return {
    carrosComMaisSocorros: {
      carrosComSocorro: ranked.length,
      ...(ranked.length > top.length ? { mostrando: `${top.length} de ${ranked.length}` } : {}),
      lista: top.map(([id, socorros]) => ({ carro: label.get(id) ?? null, socorros })),
    },
  };
}

/** Um carro: os socorros dele no período, os mais recentes primeiro. */
async function carList(prisma: PrismaService, rows: FieldRow[], importedWhere: Prisma.FailureEventWhereInput, importedTotal: number) {
  const events = await prisma.failureEvent.findMany({
    where: importedWhere,
    orderBy: { reportedAt: 'desc' },
    take: RESCUE_CAR_LISTED,
    select: { code: true, reportedAt: true, lineCode: true, fichaKind: true, ccoGroup: true, ccoDefect: true, reportedDescription: true, catalogItem: { select: { description: true } } },
  });
  const all = [
    ...events.map((e) => ({
      at: e.reportedAt,
      out: {
        quando: fmtStamp(e.reportedAt),
        ficha: e.code,
        origem: e.fichaKind === 'S' ? 'ficha de socorro do sistema anterior' : 'chamado SOS do sistema anterior',
        falha: short(e.catalogItem?.description ?? e.reportedDescription ?? e.ccoDefect),
        linha: e.lineCode ?? null,
      },
    })),
    ...rows.map((r) => ({
      at: r.dispatchedAt,
      out: {
        quando: fmtStamp(r.dispatchedAt),
        ficha: r.event.code,
        origem: `despachado no sistema (${kindText(r.kind)})`,
        falha: short(r.event.catalogItem?.description ?? r.event.reportedDescription),
        linha: r.event.lineCode ?? null,
        desfecho: r.outcome ? OUTCOME_TEXT[r.outcome] : 'sem desfecho',
      },
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  const total = importedTotal + rows.length;
  if (!total) return {};
  const shown = all.slice(0, RESCUE_CAR_LISTED);
  return {
    socorrosDoCarro: {
      total,
      ...(total > shown.length ? { mostrando: `${shown.length} de ${total} (os mais recentes)` } : {}),
      lista: shown.map((x) => x.out),
    },
  };
}

// ---------------------------------------------------------------------------
// definição
// ---------------------------------------------------------------------------

export function buildFieldRescueTools(deps: FieldRescueDeps): IaToolDef[] {
  return [
    {
      name: 'socorros',
      description:
        'Socorros e atendimentos na rua (PAM e Socorro), pela mesma conta do cartão Socorros do Dashboard: total do período = atendimentos despachados no sistema + fichas de socorro (S) e chamados SOS do sistema anterior, aberto por fonte e comparado com o período anterior. Para os despachados no sistema traz PAM x Socorro e quantos PAM foram reclassificados para Socorro (passaram de 30 min), os desfechos (resolvido na rua, rebocado, voltou rodando, carro não localizado, cancelado) com a taxa de resolvidos na rua, as medianas de tempo (registro da falha ao despacho, despacho à chegada, chegada ao fim, despacho ao fim), carro de apoio e material aplicado. Traz também os atendimentos EM ABERTO AGORA (carro, ficha, linha, local, há quanto tempo, se o socorro já chegou), os carros com mais socorros no período (ou, com "carro", os socorros dele) e a cobertura: até que dia há socorro registrado em cada fonte e desde quando o desfecho é registrado no sistema. QUANDO USAR: "quantos socorros tivemos", "quanto tempo o socorro leva para chegar", "quantos terminaram em guincho/reboque", "quantos resolvemos na rua", "tem carro quebrado na rua agora", "socorros do carro X". O histórico do sistema anterior entra na contagem mas não tem horário de atendimento nem desfecho: quando a resposta disser "sem dado", diga isso, nunca zero. Sem "de" e "ate" vale o mês corrente até hoje. Cite sempre o período usado.',
      schema: rescuesSchema,
      inputSchema: {
        type: 'object',
        properties: {
          de: { type: 'string', description: 'Início, AAAA-MM-DD. Sem ele, o dia 1 do mês de "ate" (ou do mês corrente).' },
          ate: { type: 'string', description: 'Fim, AAAA-MM-DD (inclusive). Sem ele, hoje.' },
          carro: { type: 'string', description: 'Um carro só: prefixo do CCO (ex.: 81759), número interno (759) ou placa. Sem ele, a frota inteira.' },
        },
        additionalProperties: false,
      },
      label: (i) => {
        const de = typeof i.de === 'string' ? i.de : '';
        const ate = typeof i.ate === 'string' ? i.ate : '';
        const p = de && ate ? ` de ${de === ate ? fmtDay(de).slice(0, 5) : `${fmtDay(de).slice(0, 5)} a ${fmtDay(ate).slice(0, 5)}`}` : '';
        return `Socorros${i.carro ? ` do carro ${String(i.carro)}` : ''}${p}`;
      },
      run: (i) => rescues(deps, i as RescuesInput),
    },
  ];
}
