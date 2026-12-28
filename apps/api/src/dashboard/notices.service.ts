import { Injectable } from '@nestjs/common';
import { EventStatus, InspectionResult, QueueStatus, ReplacementDemandStatus, ScheduleStatus, VehicleTechnology, WorkOrderStatus } from '@prisma/client';
import { formatDuration, scheduleDay, VehicleStatus, type DashboardNotice, type DashboardNotices, type NoticeSeverity } from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { beforeDay, spDayOf } from '../common/schedule-day-range';
import { NOT_CLEANING, QUEUE_STOPS_VEHICLE, ROOT_WORK_ORDER, STOPS_VEHICLE } from '../common/manual-work-order';
import { isoDay } from '../consumption/consumption.calc';
import { RainService } from './rain.service';
import { TrafficService } from './traffic.service';
import { streetNotices } from './street-notices';
import { bacalhauVehicles } from './bacalhau';
import { BREAKDOWN_WHERE, consumptionThroughOf, fichasThrough, lastKmDay } from './km-through';

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Carro quebrado na rua: a partir daqui o socorro vira atenção, e depois crítico. */
const RESCUE_WARN_MIN = 30;
const RESCUE_CRIT_MIN = 50;
/** Ficha registrada sem decisão de triagem. */
const TRIAGE_WARN_MIN = 10;
const TRIAGE_CRIT_MIN = 30;
/** Carro na fila da oficina sem valeta. */
const QUEUE_WARN_H = 12;
/** OS e peça com prazo vencido: atenção ao vencer, crítico depois disto. */
const WO_CRIT_H = 24;
const PART_CRIT_H = 48;
/** Janela de carro reserva fechando. */
const REPLACEMENT_WARN_MIN = 20;
/** Liberações recentes que ainda valem uma linha de boa notícia. */
const RELEASE_WINDOW_H = 3;
const RELEASE_MAX = 3;
const PREVENTIVE_MAX = 5;
/** Prefixos citados por etapa na linha da garagem; o resto vira "e mais N". */
const GARAGE_CARS_MAX = 6;
const SEVERITY_ORDER: Record<NoticeSeverity, number> = { critical: 0, warning: 1, info: 2, good: 3 };
const TZ = 'America/Sao_Paulo';

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtClock = (d: Date) => d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
const minutesBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / MIN_MS));
/** "há 52 min", "há 3h10", "há 32h15", "há 2 dias": o tempo no formato único do sistema (formatDuration). */
function since(from: Date, now: Date): string {
  const min = minutesBetween(from, now);
  if (min < 48 * 60) return `há ${formatDuration(min)}`;
  return `há ${Math.floor(min / (24 * 60))} dias`;
}
/** O texto inteiro, sem corte nem reticências: a tela quebra a linha. O limite antigo fica só na assinatura. */
const short = (s: string | null | undefined, _max?: number) => s || null;
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/**
 * Letreiro do Dashboard: fatos reais em andamento no sistema, um por linha,
 * com a área responsável na frente.
 *
 *   [Socorro]       carro quebrado na rua, aguardando socorro ou com socorro no local
 *   [CCO]           ficha registrada sem triagem
 *   [Oficina]       falha de segurança em aberto, OS com prazo vencido,
 *                   carro liberado há pouco (boa notícia)
 *   [Almoxarifado]  peça com prazo vencido segurando uma OS
 *   [Fila]          carro esperando valeta além da conta
 *   [Plantão]       linha sem carro reserva com a janela fechando ou vencida
 *   [Qualidade]     inspeção reprovada, retrabalho
 *   [PCM]           preventiva vencida com o carro rodando
 *
 * Nada aqui é digitado: toda linha sai de um registro com hora, e o tempo
 * decorrido é recalculado a cada chamada (o letreiro atualiza a cada minuto).
 */
/** O carro como o CCO o chama: o prefixo (80002, 81759); sem prefixo cadastrado, o número interno. */
const carLabel = (v: { code: string; ccoPrefix?: string | null }) => v.ccoPrefix ?? v.code;

@Injectable()
export class NoticesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rain: RainService,
    private readonly traffic: TrafficService,
  ) {}

  async build(): Promise<DashboardNotices> {
    const now = new Date();
    const [garage, rescue, triage, safety, workOrders, parts, queue, replacement, inspections, releases, preventive, freshness, street] = await Promise.all([
      this.garage(now),
      this.rescue(now),
      this.triage(now),
      this.safety(now),
      this.workOrders(now),
      this.parts(now),
      this.queue(now),
      this.replacement(now),
      this.inspections(now),
      this.releases(now),
      this.preventive(now),
      this.freshness(),
      // A rua agora (chuva e trânsito): se a fonte falhar, o letreiro segue sem essas linhas.
      Promise.all([this.rain.now().catch(() => null), this.traffic.latest().catch(() => null)]).then(([r, t]) =>
        streetNotices(r, t, new Date(now.getTime() - 3 * HOUR_MS).toISOString().slice(0, 10)),
      ),
    ]);
    const items = [...garage, ...rescue, ...triage, ...safety, ...workOrders, ...parts, ...queue, ...replacement, ...inspections, ...releases, ...preventive, ...freshness.items].sort(
      (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.at ?? '').localeCompare(b.at ?? ''),
    );
    const counts: Record<NoticeSeverity, number> = { critical: 0, warning: 0, info: 0, good: 0 };
    for (const i of items) counts[i.severity] += 1;
    // A rua vai no fim da fita e fora da contagem: é contexto do dia, não aviso para alguém resolver.
    return { generatedAt: now.toISOString(), items: [...items, ...street], counts, dataThrough: freshness.dataThrough };
  }

  // --- [Garagem] o movimento de agora, etapa por etapa ----------------------------------

  /**
   * Uma linha por etapa com carro dentro (fila, serviço, liberação), sem ser alerta: o
   * letreiro conta o mesmo que o fluxo da garagem, e "Tudo em dia" só aparece com a
   * garagem vazia. Atrasos continuam nas linhas de alerta de cada área.
   */
  private async garage(now: Date): Promise<DashboardNotice[]> {
    const [rows, stuck] = await Promise.all([
      this.prisma.workOrder.findMany({
        // OS aguardando entrada fica de fora: o carro ainda não está na garagem. A aberta à mão
        // também, em etapa nenhuma: o carro dela não conta como parado, como no fluxo da garagem.
        where: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, ...STOPS_VEHICLE },
        orderBy: { openedAt: 'asc' },
        select: { status: true, openedAt: true, code: true, vehicleId: true, vehicle: { select: { code: true, ccoPrefix: true, status: true } }, cleaning: { select: { status: true } } },
      }),
      bacalhauVehicles(this.prisma),
    ]);
    // Depois do encerramento técnico: com a limpeza por fazer é da Limpeza; feita, é da liberação.
    const afterService: WorkOrderStatus[] = [WorkOrderStatus.TECH_CLOSED, WorkOrderStatus.IN_INSPECTION, WorkOrderStatus.IN_CLEANING];
    const cleaningOpen = (r: (typeof rows)[number]) => Boolean(r.cleaning) && r.cleaning!.status !== 'DONE';
    // Travado por peça (Bacalhau), pela regra única do Dashboard (bacalhau.ts): sai da fila e do
    // serviço e vai para a linha do Almoxarifado, como no fluxo da garagem.
    const blocked = (r: (typeof rows)[number]) => r.vehicle.status === VehicleStatus.AWAITING_PART || stuck.has(r.vehicleId);
    const stages: { key: string; area: string; label: (n: number) => string; match: (r: (typeof rows)[number]) => boolean; to: string }[] = [
      { key: 'queue', area: 'Fila', label: (n) => (n === 1 ? '1 carro na fila da garagem' : `${n} carros na fila da garagem`), match: (r) => r.status === WorkOrderStatus.OPEN && !blocked(r), to: '/fila' },
      { key: 'service', area: 'Oficina', label: (n) => (n === 1 ? '1 carro em serviço na oficina' : `${n} carros em serviço na oficina`), match: (r) => (r.status === WorkOrderStatus.IN_PROGRESS || r.status === WorkOrderStatus.WAITING_PART) && !blocked(r), to: '/os' },
      { key: 'part', area: 'Almoxarifado', label: (n) => (n === 1 ? '1 carro parado esperando peça' : `${n} carros parados esperando peça`), match: (r) => !afterService.includes(r.status) && blocked(r), to: '/estoque' },
      { key: 'cleaning', area: 'Limpeza', label: (n) => (n === 1 ? '1 carro na limpeza' : `${n} carros na limpeza`), match: (r) => afterService.includes(r.status) && cleaningOpen(r), to: '/limpeza' },
      { key: 'release', area: 'Oficina', label: (n) => (n === 1 ? '1 carro na liberação' : `${n} carros na liberação`), match: (r) => afterService.includes(r.status) && !cleaningOpen(r), to: '/os' },
    ];
    return stages.flatMap((s) => {
      // Um carro por linha, pela OS mais antiga: a linha diz "N carros".
      const seen = new Set<string>();
      const cars = rows.filter((r) => s.match(r) && !seen.has(r.vehicleId) && Boolean(seen.add(r.vehicleId)));
      if (cars.length === 0) return [];
      const named = cars.slice(0, GARAGE_CARS_MAX).map((r) => `${carLabel(r.vehicle)} (${since(r.openedAt, now)})`).join(', ');
      const more = cars.length > GARAGE_CARS_MAX ? ` e mais ${cars.length - GARAGE_CARS_MAX}` : '';
      return [
        {
          id: `garage:${s.key}`,
          severity: 'info',
          kind: 'garage',
          area: s.area,
          title: `${s.label(cars.length)}: ${named}${more}`,
          text: cars.map((r) => `${carLabel(r.vehicle)}: ${r.code}, aberta ${since(r.openedAt, now)}`).slice(0, GARAGE_CARS_MAX).join('; '),
          to: s.to,
          at: cars[0]!.openedAt.toISOString(),
          vehicleCode: cars.length === 1 ? cars[0]!.vehicle.code : null,
        } satisfies DashboardNotice,
      ];
    });
  }

  // --- [Socorro] carro quebrado na rua -------------------------------------------------

  private async rescue(now: Date): Promise<DashboardNotice[]> {
    const rows = await this.prisma.fieldService.findMany({
      where: { outcome: null, event: { status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] } } },
      orderBy: { dispatchedAt: 'asc' },
      select: {
        id: true,
        kind: true,
        reclassifiedAt: true,
        dispatchedAt: true,
        arrivedAt: true,
        supportVehicleCode: true,
        event: { select: { code: true, reportedAt: true, lineCode: true, locationDescription: true, reportedDescription: true, catalogItem: { select: { description: true } }, vehicle: { select: { code: true, ccoPrefix: true } } } },
      },
    });
    return rows.map((f) => {
      const e = f.event;
      const min = minutesBetween(e.reportedAt, now);
      const where = [e.lineCode ? `na linha ${e.lineCode}` : 'na rua', e.locationDescription ? `(${short(e.locationDescription, 40)})` : null].filter(Boolean).join(' ');
      const who = f.kind === 'PAM' ? 'PAM' : 'socorro';
      const stage = f.arrivedAt
        ? `${who} no local ${since(f.arrivedAt, now)}${f.supportVehicleCode ? ` (${f.supportVehicleCode})` : ''}`
        : `aguardando ${who} ${since(f.dispatchedAt, now)}`;
      const failure = short(e.catalogItem?.description ?? e.reportedDescription);
      return {
        id: `rescue:${f.id}`,
        severity: min >= RESCUE_CRIT_MIN ? 'critical' : min >= RESCUE_WARN_MIN ? 'warning' : 'info',
        kind: 'rescue',
        area: f.kind === 'PAM' ? 'PAM' : 'Socorro',
        title: `Carro ${carLabel(e.vehicle)} quebrado ${where} ${since(e.reportedAt, now)}, ${stage}`,
        text: `Ficha ${e.code}${failure ? `: ${lower(failure)}` : ''}. Registrada às ${fmtClock(e.reportedAt)}.${f.reclassifiedAt ? ` O atendimento na rua (PAM) passou de 30 min e virou Socorro às ${fmtClock(f.reclassifiedAt)}.` : ''}`,
        to: '/socorro',
        at: e.reportedAt.toISOString(),
        vehicleCode: e.vehicle.code,
      } satisfies DashboardNotice;
    });
  }

  // --- [CCO] ficha sem triagem ---------------------------------------------------------

  private async triage(now: Date): Promise<DashboardNotice[]> {
    const rows = await this.prisma.failureEvent.findMany({
      where: { status: EventStatus.REGISTERED, triage: null },
      orderBy: { reportedAt: 'asc' },
      take: 12,
      select: { id: true, code: true, reportedAt: true, lineCode: true, origin: true, reportedDescription: true, catalogItem: { select: { description: true } }, vehicle: { select: { code: true, ccoPrefix: true } } },
    });
    return rows.map((e) => {
      const min = minutesBetween(e.reportedAt, now);
      const failure = short(e.catalogItem?.description ?? e.reportedDescription, 48);
      const where = e.lineCode ? ` na linha ${e.lineCode}` : e.origin === 'GARAGE' ? ' na garagem' : '';
      return {
        id: `triage:${e.id}`,
        severity: min >= TRIAGE_CRIT_MIN ? 'critical' : min >= TRIAGE_WARN_MIN ? 'warning' : 'info',
        kind: 'triage',
        area: 'CCO',
        title: `Carro ${carLabel(e.vehicle)}${where} aguarda triagem ${since(e.reportedAt, now)}${failure ? `: ${lower(failure)}` : ''}`,
        text: `Ficha ${e.code} sem decisão: falta escolher entre socorro na rua, oficina ou seguir na linha.`,
        to: '/triagem',
        at: e.reportedAt.toISOString(),
        vehicleCode: e.vehicle.code,
      } satisfies DashboardNotice;
    });
  }

  // --- [Oficina] falha de segurança em aberto -------------------------------------------

  private async safety(now: Date): Promise<DashboardNotice[]> {
    const rows = await this.prisma.failureEvent.findMany({
      where: { isSafety: true, status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] }, fieldService: { is: null } },
      orderBy: { reportedAt: 'asc' },
      take: 8,
      select: { id: true, code: true, reportedAt: true, reportedDescription: true, catalogItem: { select: { description: true } }, vehicle: { select: { code: true, ccoPrefix: true } }, workOrder: { select: { id: true, code: true } } },
    });
    return rows.map((e) => {
      const failure = short(e.catalogItem?.description ?? e.reportedDescription, 48);
      return {
        id: `safety:${e.id}`,
        severity: 'critical',
        kind: 'safety',
        area: 'Oficina',
        title: `Falha de segurança no carro ${carLabel(e.vehicle)}${failure ? ` (${lower(failure)})` : ''} em aberto ${since(e.reportedAt, now)}`,
        text: `Ficha ${e.code}${e.workOrder ? `, ${e.workOrder.code}` : ', ainda sem OS'}. Tem prioridade sobre qualquer outro serviço da oficina.`,
        to: e.workOrder ? `/os/${e.workOrder.id}` : '/eventos',
        at: e.reportedAt.toISOString(),
        vehicleCode: e.vehicle.code,
      } satisfies DashboardNotice;
    });
  }

  // --- [Oficina] OS com prazo vencido -------------------------------------------------

  private async workOrders(now: Date): Promise<DashboardNotice[]> {
    const rows = await this.prisma.workOrder.findMany({
      // A previsão nasce na entrada na garagem: OS aguardando entrada não tem prazo a vencer.
      where: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED, WorkOrderStatus.AWAITING_ENTRY] }, estimatedCompletionAt: { lt: now }, ...NOT_CLEANING, ...ROOT_WORK_ORDER },
      orderBy: { estimatedCompletionAt: 'asc' },
      take: 12,
      select: { id: true, code: true, status: true, estimatedCompletionAt: true, openedAt: true, vehicle: { select: { code: true, ccoPrefix: true } } },
    });
    const stage: Record<WorkOrderStatus, string> = {
      AWAITING_ENTRY: 'aguarda atuação',
      OPEN: 'ainda sem mecânico',
      IN_PROGRESS: 'em execução',
      WAITING_PART: 'em Bacalhau',
      TECH_CLOSED: 'aguarda inspeção',
      IN_INSPECTION: 'em inspeção',
      IN_CLEANING: 'na limpeza',
      RELEASED: 'liberada',
      CANCELLED: 'cancelada',
    };
    return rows.flatMap((w) => {
      const forecast = w.estimatedCompletionAt;
      if (!forecast) return [];
      const lateH = (now.getTime() - forecast.getTime()) / HOUR_MS;
      const due = forecast.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: TZ });
      return {
        id: `wo:${w.id}`,
        severity: lateH >= WO_CRIT_H ? 'critical' : 'warning',
        kind: 'workorders',
        area: 'Oficina',
        title: `A ${w.code} do carro ${carLabel(w.vehicle)} está atrasada ${since(forecast, now)}, ${stage[w.status]}`,
        text: `Aberta ${since(w.openedAt, now)}, previsão de conclusão era ${due}.`,
        to: `/os/${w.id}`,
        at: forecast.toISOString(),
        vehicleCode: w.vehicle.code,
      } satisfies DashboardNotice;
    });
  }

  // --- [Almoxarifado] peça com prazo vencido --------------------------------------------

  private async parts(now: Date): Promise<DashboardNotice[]> {
    const rows = await this.prisma.partWaiting.findMany({
      where: { resolvedAt: null, expectedAt: { lt: now } },
      orderBy: { expectedAt: 'asc' },
      take: 12,
      select: {
        id: true,
        expectedAt: true,
        escalatedAt: true,
        reasonCode: { select: { description: true } },
        materialRequest: {
          select: {
            material: { select: { code: true, description: true } },
            workOrder: { select: { id: true, code: true, status: true, vehicle: { select: { code: true, ccoPrefix: true } } } },
            event: { select: { code: true, vehicle: { select: { code: true, ccoPrefix: true } } } },
          },
        },
      },
    });
    return rows.map((p) => {
      const lateH = (now.getTime() - p.expectedAt.getTime()) / HOUR_MS;
      const wo = p.materialRequest.workOrder;
      // Pedido da triagem ainda sem OS: o carro está na rua, o aviso não fala em parada.
      const ev = !wo ? p.materialRequest.event : null;
      const part = short(p.materialRequest.material.description, 44) ?? p.materialRequest.material.code;
      return {
        id: `part:${p.id}`,
        severity: lateH >= PART_CRIT_H ? 'critical' : 'warning',
        kind: 'parts',
        area: 'Almoxarifado',
        // OS aguardando entrada: a peça falta, mas o carro segue rodando; o aviso não fala em parada.
        title: ev
          ? `Peça em falta para a falha ${ev.code} do carro ${carLabel(ev.vehicle)}: ${part}, com prazo vencido ${since(p.expectedAt, now)}`
          : wo && wo.status === WorkOrderStatus.AWAITING_ENTRY
            ? `Peça em falta para a ${wo.code} do carro ${carLabel(wo.vehicle)}: ${part}, com prazo vencido ${since(p.expectedAt, now)}`
            : `${part}${wo ? ` do carro ${carLabel(wo.vehicle)}` : ''} com prazo vencido ${since(p.expectedAt, now)}${wo ? `, ${wo.code} parada` : ''}`,
        text: `Motivo da espera: ${lower(p.reasonCode.description)}. ${p.escalatedAt ? `Escalonada ao PCM ${since(p.escalatedAt, now)}.` : 'Ainda não escalonada.'}`,
        to: wo ? `/os/${wo.id}` : '/estoque',
        at: p.expectedAt.toISOString(),
        vehicleCode: wo?.vehicle.code ?? ev?.vehicle.code ?? null,
      } satisfies DashboardNotice;
    });
  }

  // --- [Fila] carro esperando valeta ----------------------------------------------------

  private async queue(now: Date): Promise<DashboardNotice[]> {
    const limit = new Date(now.getTime() - QUEUE_WARN_H * HOUR_MS);
    const [all, stuck] = await Promise.all([
      this.prisma.queueEntry.findMany({
        // A OS aberta à mão espera a vez sem o carro contar como parado: não é alerta.
        where: { status: QueueStatus.WAITING, ...QUEUE_STOPS_VEHICLE },
        orderBy: [{ position: 'asc' }, { enteredAt: 'asc' }],
        select: { id: true, enteredAt: true, position: true, criticality: true, vehicleId: true, vehicle: { select: { code: true, ccoPrefix: true, status: true } } },
      }),
      bacalhauVehicles(this.prisma),
    ]);
    // O carro da fila travado por peça (Bacalhau, regra única de bacalhau.ts) não aguarda valeta:
    // sai do aviso, e a posição na fila é contada só entre os que restam.
    const waiting = all.filter((q) => q.vehicle.status !== VehicleStatus.AWAITING_PART && !stuck.has(q.vehicleId));
    const rows = waiting
      .map((q, i) => ({ ...q, rank: i + 1 }))
      .filter((q) => q.enteredAt < limit)
      .sort((a, b) => a.enteredAt.getTime() - b.enteredAt.getTime())
      .slice(0, 8);
    return rows.map(
      (q) =>
        ({
          id: `queue:${q.id}`,
          severity: 'warning',
          kind: 'queue',
          area: 'Fila',
          title: `Carro ${carLabel(q.vehicle)} na fila da garagem ${since(q.enteredAt, now)}, ${q.rank}º da fila`,
          text: `Entrou na fila da garagem e ainda não começou o serviço.`,
          to: '/fila',
          at: q.enteredAt.toISOString(),
          vehicleCode: q.vehicle.code,
        }) satisfies DashboardNotice,
    );
  }

  // --- [Plantão] linha sem carro reserva ------------------------------------------------

  private async replacement(now: Date): Promise<DashboardNotice[]> {
    const soon = new Date(now.getTime() + REPLACEMENT_WARN_MIN * MIN_MS);
    const rows = await this.prisma.replacementDemand.findMany({
      where: { status: ReplacementDemandStatus.OPEN, windowEndsAt: { lt: soon } },
      orderBy: { windowEndsAt: 'asc' },
      take: 8,
      select: { id: true, lineCode: true, requestedAt: true, windowEndsAt: true, originVehicle: { select: { code: true, ccoPrefix: true } } },
    });
    return rows.map((d) => {
      const late = d.windowEndsAt.getTime() <= now.getTime();
      const left = minutesBetween(now, d.windowEndsAt);
      return {
        id: `replacement:${d.id}`,
        severity: late ? 'critical' : 'warning',
        kind: 'replacement',
        area: 'Plantão',
        title: late
          ? `Linha ${d.lineCode} sem carro reserva, janela venceu ${since(d.windowEndsAt, now)}`
          : `Linha ${d.lineCode} ainda sem carro reserva, janela fecha em ${left} min`,
        text: `Troca solicitada ${since(d.requestedAt, now)}${d.originVehicle ? ` para substituir o carro ${carLabel(d.originVehicle)}` : ''}. Sem reserva a viagem se perde.`,
        to: '/plantao',
        at: d.windowEndsAt.toISOString(),
        vehicleCode: d.originVehicle?.code ?? null,
      } satisfies DashboardNotice;
    });
  }

  // --- [Qualidade] inspeção reprovada ---------------------------------------------------

  private async inspections(now: Date): Promise<DashboardNotice[]> {
    const since24 = new Date(now.getTime() - DAY_MS);
    const rows = await this.prisma.inspection.findMany({
      where: { result: InspectionResult.REJECTED, inspectedAt: { gte: since24 }, task: { workOrder: { status: { notIn: [WorkOrderStatus.RELEASED, WorkOrderStatus.CANCELLED] } } } },
      orderBy: { inspectedAt: 'desc' },
      take: 6,
      select: { id: true, inspectedAt: true, reasonCode: { select: { description: true } }, task: { select: { description: true, workOrder: { select: { id: true, code: true, vehicle: { select: { code: true, ccoPrefix: true } } } } } } },
    });
    return rows.map(
      (i) =>
        ({
          id: `inspection:${i.id}`,
          severity: 'warning',
          kind: 'inspection',
          area: 'Qualidade',
          title: `Inspeção da ${i.task.workOrder.code} (carro ${carLabel(i.task.workOrder.vehicle)}) reprovada ${since(i.inspectedAt, now)}, retrabalho`,
          text: `${short(i.task.description, 70)}${i.reasonCode ? `. Motivo: ${lower(i.reasonCode.description)}` : ''}.`,
          to: `/os/${i.task.workOrder.id}`,
          at: i.inspectedAt.toISOString(),
          vehicleCode: i.task.workOrder.vehicle.code,
        }) satisfies DashboardNotice,
    );
  }

  // --- [Oficina] carro liberado há pouco -------------------------------------------------

  private async releases(now: Date): Promise<DashboardNotice[]> {
    const from = new Date(now.getTime() - RELEASE_WINDOW_H * HOUR_MS);
    const rows = await this.prisma.workOrder.findMany({
      // "Liberado para a linha" é a volta do carro parado: a OS aberta à mão não tirou o carro da linha.
      where: { status: WorkOrderStatus.RELEASED, releasedAt: { gte: from }, ...STOPS_VEHICLE, ...NOT_CLEANING },
      orderBy: { releasedAt: 'desc' },
      take: RELEASE_MAX,
      select: { id: true, code: true, releasedAt: true, downtimeMinutes: true, vehicle: { select: { code: true, ccoPrefix: true } } },
    });
    return rows.flatMap((w) => {
      if (!w.releasedAt) return [];
      const down = w.downtimeMinutes ? ` após ${w.downtimeMinutes >= 60 ? `${Math.round(w.downtimeMinutes / 60)} h` : `${w.downtimeMinutes} min`} parado` : '';
      return [
        {
          id: `release:${w.id}`,
          severity: 'good',
          kind: 'release',
          area: 'Oficina',
          title: `Carro ${carLabel(w.vehicle)} liberado para a linha ${since(w.releasedAt, now)}${down}`,
          text: `${w.code} encerrada com inspeção aprovada.`,
          to: `/os/${w.id}`,
          at: w.releasedAt.toISOString(),
          vehicleCode: w.vehicle.code,
        } satisfies DashboardNotice,
      ];
    });
  }

  // --- [PCM] preventiva vencida ---------------------------------------------------------

  private async preventive(now: Date): Promise<DashboardNotice[]> {
    // Vencida = dia da parada (São Paulo) antes de hoje; `beforeDay` não pega o "só data" de hoje.
    const before = beforeDay(spDayOf(now));
    const rows = await this.prisma.scheduledMaintenance.findMany({
      where: {
        status: { in: [ScheduleStatus.PLANNED, ScheduleStatus.CONFIRMED] },
        OR: [...before.map((f) => ({ plannedDate: f })), ...before.map((f) => ({ plannedDate: null, projectedDate: f }))],
      },
      orderBy: { projectedDate: 'asc' },
      take: PREVENTIVE_MAX,
      select: { id: true, plannedDate: true, projectedDate: true, targetKm: true, package: { select: { name: true } }, vehicle: { select: { code: true, ccoPrefix: true } } },
    });
    return rows.map((s) => {
      const date = s.plannedDate ?? s.projectedDate;
      // Com data de parada, o que aconteceu é que o carro não parou no dia; sem ela, só a previsão pelo km passou.
      const said = s.plannedDate
        ? {
            title: `Parada de ${fmtDay(scheduleDay(s.plannedDate))} do carro ${carLabel(s.vehicle)} não aconteceu`,
            text: `Preventiva ${s.package.name}: o carro seguiu rodando. Reprograme ou inicie a parada.`,
          }
        : {
            title: `Preventiva ${s.package.name} do carro ${carLabel(s.vehicle)} vencida desde ${fmtDay(scheduleDay(date))}`,
            text: `Prevista para ${s.targetKm.toLocaleString('pt-BR')} km e ainda sem data de parada.`,
          };
      return {
        id: `preventive:${s.id}`,
        severity: 'warning',
        kind: 'preventive',
        area: 'PCM',
        ...said,
        to: '/preventiva',
        at: date.toISOString(),
        vehicleCode: s.vehicle.code,
      } satisfies DashboardNotice;
    });
  }

  // --- até quando os dados importados chegaram (só no payload, não vira linha) -----------

  /**
   * As mesmas definições da linha "Dados recebidos" do Dashboard (`DashboardService.dataThroughAll`),
   * para as duas telas nunca dizerem dias diferentes: o km é o último dia com km rodado da frota
   * (`lastKmDay`); as fichas, o último dia completo com ficha de quebra importada (`fichasThrough`;
   * base sem ficha importada: o último evento de quebra); o consumo, o último dia em que as duas
   * tecnologias com leitura (diesel e elétrico, cada uma na sua remessa) têm dado.
   */
  private async freshness(): Promise<{ items: DashboardNotice[]; dataThrough: DashboardNotices['dataThrough'] }> {
    const utcDay = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
    const [km, diesel, ebus, fichas, anyOrigin, lineDays] = await Promise.all([
      lastKmDay(this.prisma, isoDay(new Date(Date.now() + 86_400_000))),
      this.prisma.consumptionReading.aggregate({ where: { energy: VehicleTechnology.DIESEL }, _max: { date: true } }),
      this.prisma.consumptionReading.aggregate({ where: { energy: VehicleTechnology.EBUS }, _max: { date: true } }),
      fichasThrough(this.prisma),
      this.prisma.failureEvent.aggregate({ where: BREAKDOWN_WHERE, _max: { reportedAt: true } }),
      this.prisma.vehicleLineDay.aggregate({ _max: { date: true } }),
    ]);
    const dataThrough = {
      km,
      consumption: consumptionThroughOf(utcDay(diesel._max.date), utcDay(ebus._max.date)),
      failures: fichas ?? (anyOrigin._max.reportedAt ? isoDay(anyOrigin._max.reportedAt) : null),
      lineDays: utcDay(lineDays._max.date),
    };
    return { items: [], dataThrough };
  }
}
