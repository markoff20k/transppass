import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  DowntimeCause,
  EventStatus,
  ReasonCodeList,
  TaskStatus,
  TriageDestination,
  VehicleStatus,
  WorkOrderStatus,
  WorkOrderType,
  FieldServiceKind,
} from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { attachEventMaterials, cancelEventMaterials, createMaterialRequestInTx, type AttachedMaterials } from '../materials/material-request';
import { syncVehicleWithWorkOrder } from '../common/vehicle-status';
import {
  DEFAULT_FIELD_REPAIR_MINUTES,
  EVENT_BACKDATE_MAX_DAYS,
  eventDateFloor,
  EVENT_EDIT_FIELDS,
  EVENT_FINISHED_STATUSES,
  type EventEditGroup,
  eventEditScope,
  isPositionAllowed,
  type UpdateEventInput,
  UserRole,
  type FieldEstimateInput,
  FAST_TRACK_ENABLED,
  FIELD_OUTCOMES_RETURNING_TO_LINE,
  FieldOutcome,
  FieldStep,
  composeFailureCode,
  describeFailureCode,
  paginate,
  resolveFailureFlags,
  type FailureCodeRule,
  type ResolvedFlags,
  type CreateEventInput,
  type DispatchFieldServiceInput,
  type EventQuery,
  type EventsSummary,
  type FailureEventSummary,
  type FieldOutcomeInput,
  type FieldStepInput,
  type Paginated,
  type TriageInput,
  PAM_LIMIT_MINUTES,
} from '@app/shared';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { DowntimeService } from '../common/downtime.service';
import { QueueService } from '../queue/queue.service';
import { nextSequentialCode } from '../common/sequence';
import { carSearchWhere } from '../common/car-ref';
import { createEventTask, eventTaskDescription, legacyEventTaskDescription } from '../work-orders/event-task';
import { reconcileVehicle } from '../common/vehicle-status';
import { resolveFleetGroup } from '../dashboard/fleet-group';

/** Nome de cada campo nas recusas da edição. */
const EVENT_FIELD_LABELS: Record<keyof UpdateEventInput, string> = {
  vehicleId: 'o carro',
  catalogItemId: 'a falha do catálogo',
  failureModeCode: 'o modo de falha',
  subsystemCode: 'o subsistema',
  position: 'a posição',
  reportedDescription: 'a observação',
  origin: 'a origem',
  operatorId: 'o operador',
  lineCode: 'a linha',
  locationDescription: 'o local',
  latitude: 'a latitude',
  longitude: 'a longitude',
  reporterRegistration: 'o RE',
  reportedAt: 'a data e hora',
};

/**
 * E1 — eventos corretivos (RF-01 a RF-06).
 *
 * O evento é o começo do ciclo que o PRD chama de núcleo do MKBF. Duas regras
 * atravessam tudo aqui:
 *
 * - RF-05: falha marcada como de segurança no catálogo não volta para a linha
 *   nem pode ser deferida. É bloqueio, não aviso.
 * - RF-06: falha marcada como fast-track abre OS e registro de priorização
 *   sozinha, sem passar pela decisão manual de fila.
 */
@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly queue: QueueService,
    private readonly downtime: DowntimeService,
  ) {}

  /** RF-01 — hora automática, falha do catálogo e local. */
  async create(input: CreateEventInput, actorId: string): Promise<FailureEventSummary> {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: input.vehicleId } });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');
    if (!vehicle.isActive) throw new BadRequestException('Carro inativo não aceita evento');

    const catalogItem = input.catalogItemId
      ? await this.requireCatalogItem(input.catalogItemId)
      : null;
    // O atalho do catálogo pré-preenche o código; o que vier explícito vence.
    const fields = {
      failureModeCode: input.failureModeCode ?? catalogItem?.failureModeCode ?? null,
      subsystemCode: input.subsystemCode ?? catalogItem?.subsystemCode ?? null,
      position: input.position ?? null,
    };
    const flags = await this.flagsFor(fields, catalogItem);

    // Item 13: a data vem preenchida com o agora e pode ser ajustada, mas nunca para o futuro.
    const now = Date.now();
    const reportedAt = input.reportedAt ?? new Date(now);
    this.assertReportedAt(reportedAt, new Date(now - EVENT_BACKDATE_MAX_DAYS * 86_400_000));
    // Item 12: o RE digitado; sem ele, a matrícula do cadastro de quem registra.
    const reporterRegistration =
      input.reporterRegistration ??
      (await this.prisma.user.findUnique({ where: { id: actorId }, select: { registration: true } }))?.registration ??
      null;

    const event = await this.prisma.$transaction(async (tx) => {
      const created = await tx.failureEvent.create({
        data: {
          code: await nextSequentialCode(tx, 'failureEvent', 'EV'),
          vehicleId: input.vehicleId,
          catalogItemId: input.catalogItemId,
          ...fields,
          failureCode:
            fields.failureModeCode && fields.subsystemCode
              ? composeFailureCode(fields.failureModeCode, fields.subsystemCode, fields.position)
              : null,
          isSafety: flags.isSafety,
          isFastTrack: flags.isFastTrack,
          reportedAt,
          reporterRegistration,
          reportedDescription: input.reportedDescription,
          origin: input.origin,
          operatorId: input.operatorId,
          lineCode: input.lineCode,
          locationDescription: input.locationDescription,
          latitude: input.latitude,
          longitude: input.longitude,
          reportedById: actorId,
          // Todo evento corretivo é um retorno não programado até que a triagem
          // decida o contrário — é este campo que forma o denominador do MKBF.
          isUnscheduledReturn: true,
        },
      });

      await tx.vehicle.update({
        where: { id: input.vehicleId },
        data: { status: VehicleStatus.AWAITING_TRIAGE },
      });

      return created;
    });

    await this.audit.write({
      actorId,
      action: 'event.create',
      entity: 'FailureEvent',
      entityId: event.id,
      after: {
        code: event.code,
        vehicleId: input.vehicleId,
        catalogItemId: input.catalogItemId,
        failureCode: event.failureCode,
        flags,
      },
    });

    return this.findOne(event.id);
  }

  /**
   * Correção do evento. O que pode mudar depende do estado (`eventEditScope`):
   * antes da triagem quase tudo; depois, o texto segue livre e o código e a data
   * ficam com o ADMIN e o PCM, com a fila, o S01 e o SLA acompanhando; encerrado,
   * só ADMIN e PCM, sem efeito em cascata. Evento importado não muda aqui.
   */
  async update(id: string, input: UpdateEventInput, actorId: string, role: UserRole): Promise<FailureEventSummary> {
    const event = await this.prisma.failureEvent.findUnique({
      where: { id },
      include: {
        catalogItem: true,
        triage: true,
        fieldService: true,
        workOrder: { select: { id: true, openedAt: true } },
        queueEntry: { select: { id: true } },
        _count: { select: { dailyChecks: true } },
      },
    });
    if (!event) throw new NotFoundException('Evento não encontrado');
    if (event.isImported) {
      throw new ConflictException('Evento importado: a próxima remessa sobrescreve. Corrija no sistema de origem.');
    }

    // Só o que de fato mudou entra na conta; texto vazio vale como "sem valor".
    const current: Record<keyof UpdateEventInput, unknown> = {
      vehicleId: event.vehicleId,
      catalogItemId: event.catalogItemId,
      failureModeCode: event.failureModeCode,
      subsystemCode: event.subsystemCode,
      position: event.position,
      reportedDescription: event.reportedDescription,
      origin: event.origin,
      operatorId: event.operatorId,
      lineCode: event.lineCode,
      locationDescription: event.locationDescription,
      latitude: event.latitude === null ? null : Number(event.latitude),
      longitude: event.longitude === null ? null : Number(event.longitude),
      reporterRegistration: event.reporterRegistration,
      reportedAt: event.reportedAt,
    };
    const norm = (v: unknown) => (v === '' || v === undefined ? null : v instanceof Date ? v.getTime() : v);
    const changed = (Object.keys(current) as (keyof UpdateEventInput)[]).filter(
      (key) => input[key] !== undefined && norm(input[key]) !== norm(current[key]),
    );
    if (!changed.length) return this.findOne(id);

    // O alcance da edição: o campo fora dele é recusado pelo nome.
    const facts = {
      status: event.status,
      isImported: event.isImported,
      triage: event.triage,
      fieldService: event.fieldService,
      workOrderId: event.workOrder?.id ?? null,
      dailyChecks: event._count.dailyChecks,
      hasQueueEntry: Boolean(event.queueEntry),
    };
    const scope = eventEditScope(facts, role);
    const scopeForPcm = eventEditScope(facts, UserRole.PCM);
    const groupOf = (key: keyof UpdateEventInput) =>
      (Object.keys(EVENT_EDIT_FIELDS) as EventEditGroup[]).find((g) => EVENT_EDIT_FIELDS[g].includes(key))!;
    for (const key of changed) {
      const group = groupOf(key);
      if (scope[group]) continue;
      const message = `Não é possível alterar ${EVENT_FIELD_LABELS[key]}: ${scope.reasons[group] ?? 'fora do alcance da edição'}`;
      // Bloqueio só de perfil (o PCM poderia) é 403; bloqueio do estado do evento é 400.
      throw scopeForPcm[group] ? new ForbiddenException(message) : new BadRequestException(message);
    }

    const isChanged = (key: keyof UpdateEventInput) => changed.includes(key);
    const isFinished = (EVENT_FINISHED_STATUSES as readonly string[]).includes(event.status);
    const data: Prisma.FailureEventUncheckedUpdateInput = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const note = (key: string, from: unknown, to: unknown) => {
      before[key] = from;
      after[key] = to;
    };
    for (const key of EVENT_EDIT_FIELDS.text) {
      if (!isChanged(key)) continue;
      const value = norm(input[key]);
      note(key, current[key], value);
      (data as Record<string, unknown>)[key] = value;
    }

    // Data e hora: a mesma janela do registro, contada de agora (a data guardada muda a
    // cada edição e não serve de âncora), e nunca depois do que já aconteceu com o evento
    // (triagem, atendimento na rua, OS). Evento mais antigo que a janela pode ir para a
    // frente, mas não volta além do que já está.
    let reportedAt = event.reportedAt;
    if (isChanged('reportedAt')) {
      reportedAt = input.reportedAt!;
      this.assertReportedAt(reportedAt, new Date(eventDateFloor(event.reportedAt)));
      const limits: [Date | null | undefined, string][] = [
        [event.triage?.decidedAt, 'da triagem'],
        [event.fieldService?.dispatchedAt, 'do atendimento na rua'],
        [event.workOrder?.openedAt, 'da abertura da OS'],
        [event.closedAt, 'do encerramento'],
      ];
      for (const [limit, label] of limits) {
        if (limit && reportedAt.getTime() > limit.getTime()) {
          throw new BadRequestException(`A data do evento não pode ficar depois ${label}`);
        }
      }
      data.reportedAt = reportedAt;
      note('reportedAt', event.reportedAt.toISOString(), reportedAt.toISOString());
    }

    // Carro: só antes de qualquer cópia (o alcance já garantiu); o novo precisa estar ativo.
    if (isChanged('vehicleId')) {
      const vehicle = await this.prisma.vehicle.findUnique({ where: { id: input.vehicleId! } });
      if (!vehicle) throw new NotFoundException('Carro não encontrado');
      if (!vehicle.isActive) throw new BadRequestException('Carro inativo não aceita evento');
      data.vehicleId = vehicle.id;
      note('vehicleId', event.vehicleId, vehicle.id);
    }

    // Código da falha: o estado guardado com o que veio por cima, e tudo recalculado.
    const codeChanged = EVENT_EDIT_FIELDS.code.some(isChanged);
    const catalogChanged = isChanged('catalogItemId');
    let catalogItem = event.catalogItem;
    let fields = { failureModeCode: event.failureModeCode, subsystemCode: event.subsystemCode, position: event.position };
    let flags: ResolvedFlags | null = null;
    let becameSafety = false;
    if (codeChanged) {
      catalogItem = catalogChanged ? (input.catalogItemId ? await this.requireCatalogItem(input.catalogItemId) : null) : event.catalogItem;
      // Como no registro: outro atalho do catálogo traz o código dele, salvo se o código veio junto.
      const fromCatalog = catalogChanged && input.failureModeCode === undefined && input.subsystemCode === undefined;
      fields = {
        failureModeCode: input.failureModeCode ?? (fromCatalog ? catalogItem?.failureModeCode : null) ?? event.failureModeCode,
        subsystemCode: input.subsystemCode ?? (fromCatalog ? catalogItem?.subsystemCode : null) ?? event.subsystemCode,
        position: input.position !== undefined ? input.position : event.position,
      };
      if (!fields.failureModeCode || !fields.subsystemCode) {
        throw new BadRequestException('Informe o modo de falha e o subsistema');
      }
      if (!isPositionAllowed(fields.subsystemCode, fields.position)) {
        throw new BadRequestException('Posição não se aplica a este subsistema');
      }
      flags = await this.flagsFor(fields, catalogItem);
      const failureCode = composeFailureCode(fields.failureModeCode, fields.subsystemCode, fields.position);
      // RF-05 — falha de segurança não fica deferida: o evento deferido não aceita o código novo.
      if (event.status === EventStatus.DEFERRED && flags.isSafety) {
        throw new BadRequestException(
          `Falha de segurança (${failureCode}) não pode ficar deferida. Registre um evento novo para o carro.`,
        );
      }
      // A mesma regra da triagem: o evento só segue deferido com um código deferível.
      if (event.status === EventStatus.DEFERRED && !flags.isDeferrable) {
        throw new BadRequestException(`A falha ${failureCode} não é deferível segundo as regras do catálogo`);
      }
      becameSafety = !event.isSafety && flags.isSafety;
      for (const key of EVENT_EDIT_FIELDS.code) {
        if (isChanged(key)) note(key, current[key], key === 'catalogItemId' ? (catalogItem?.id ?? null) : fields[key as keyof typeof fields]);
      }
      Object.assign(data, fields, { catalogItemId: catalogItem?.id ?? null, failureCode, isSafety: flags.isSafety, isFastTrack: flags.isFastTrack });
      if (failureCode !== event.failureCode) note('failureCode', event.failureCode, failureCode);
      if (flags.isSafety !== event.isSafety || flags.isFastTrack !== event.isFastTrack) {
        note('flags', { isSafety: event.isSafety, isFastTrack: event.isFastTrack }, { isSafety: flags.isSafety, isFastTrack: flags.isFastTrack });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.failureEvent.update({ where: { id }, data });

      // O carro antigo volta ao que ainda o segura; o novo passa a esperar a triagem.
      if (isChanged('vehicleId')) {
        const oldStatus = await reconcileVehicle(tx, event.vehicleId);
        const newStatus = await reconcileVehicle(tx, input.vehicleId!);
        after.vehicleStatus = { [event.vehicleId]: oldStatus, [input.vehicleId!]: newStatus };
      }

      // O SLA da triagem é medido do registro à decisão.
      if (isChanged('reportedAt') && event.triage) {
        const slaSeconds = Math.round((event.triage.decidedAt.getTime() - reportedAt.getTime()) / 1000);
        if (slaSeconds !== event.triage.slaSeconds) {
          await tx.triage.update({ where: { eventId: id }, data: { slaSeconds } });
          note('triage.slaSeconds', event.triage.slaSeconds, slaSeconds);
        }
      }

      // Evento encerrado: a correção fica no evento, sem mexer na fila nem na OS.
      if (isFinished) return;

      if (codeChanged && flags) {
        const queue = await this.queue.reclassifyForEvent(tx, id, flags, actorId, catalogChanged);
        if (queue) note('queueEntry.criticality', queue.from, queue.to);
      }

      // S01 ainda pendente e com o texto automático: acompanha o código e a observação.
      if (event.workOrder && (codeChanged || isChanged('reportedDescription'))) {
        const task = await tx.workOrderTask.findUnique({
          where: { workOrderId_code: { workOrderId: event.workOrder.id, code: 'S01' } },
          select: { id: true, status: true, description: true },
        });
        const previous = [eventTaskDescription(event), legacyEventTaskDescription(event)];
        if (task && task.status === TaskStatus.PENDING && previous.includes(task.description)) {
          const description = eventTaskDescription({
            code: event.code,
            reportedDescription: isChanged('reportedDescription') ? (norm(input.reportedDescription) as string | null) : event.reportedDescription,
            ...fields,
            catalogItem,
          });
          if (description !== task.description) {
            await tx.workOrderTask.update({ where: { id: task.id }, data: { description } });
            note('task.S01', task.description, description);
          }
        }
      }
    });

    // Indicadores mensais guardados dos meses passados tocados pela edição são refeitos na próxima leitura.
    if (isChanged('reportedAt') || isChanged('vehicleId') || codeChanged) {
      await this.dropPastMonthSnapshots([event.reportedAt, reportedAt]);
    }

    await this.audit.write({
      actorId,
      action: 'event.update',
      entity: 'FailureEvent',
      entityId: id,
      before,
      after,
      reason: becameSafety ? 'Passou a ser falha de segurança' : undefined,
    });

    return this.findOne(id);
  }

  /** Item 13: a data do evento cabe entre o piso dado e cinco minutos à frente de agora. */
  private assertReportedAt(reportedAt: Date, floor: Date): void {
    if (reportedAt.getTime() > Date.now() + 5 * 60_000) {
      throw new BadRequestException('A data e hora do evento não pode estar no futuro');
    }
    if (reportedAt.getTime() < floor.getTime()) {
      throw new BadRequestException(`A data do evento pode voltar no máximo ${EVENT_BACKDATE_MAX_DAYS} dias`);
    }
  }

  /**
   * Os indicadores dos meses fechados ficam guardados e só são refeitos quando
   * faltam; a edição que move um evento num mês passado apaga os desse mês.
   */
  private async dropPastMonthSnapshots(dates: Date[]): Promise<void> {
    const now = new Date();
    const currentMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const months = new Set(
      dates.map((d) => new Date(d.getFullYear(), d.getMonth(), 1).getTime()).filter((t) => t < currentMonth),
    );
    for (const start of months) {
      const from = new Date(start);
      const next = new Date(from.getFullYear(), from.getMonth() + 1, 1);
      // Folga de um dia nas pontas, como na integração: o início do mês pode ter sido gravado em outro fuso.
      await this.prisma.metricSnapshot.deleteMany({
        where: { scope: 'FLEET', periodStart: { gte: new Date(start - 86_400_000), lt: new Date(next.getTime() - 86_400_000) } },
      });
    }
  }

  /**
   * RF-03 — triagem com três destinos e SLA medido entre registro e decisão.
   * O fast-track do catálogo é resolvido aqui: se a falha tem a flag e o
   * destino é recolher, a OS e a priorização nascem sem intervenção.
   */
  async triage(eventId: string, input: TriageInput, actorId: string): Promise<FailureEventSummary> {
    const event = await this.prisma.failureEvent.findUnique({
      where: { id: eventId },
      include: { catalogItem: true, triage: true, vehicle: true },
    });
    if (!event) throw new NotFoundException('Evento não encontrado');
    if (event.triage) throw new BadRequestException('Este evento já passou pela triagem');
    if (event.status === EventStatus.CANCELLED || event.status === EventStatus.CLOSED) {
      throw new BadRequestException('Evento encerrado não pode ser triado');
    }

    // A triagem pode reclassificar a falha que o CCO registrou às pressas —
    // pelo atalho do catálogo ou pelo código composto.
    const catalogItem = input.catalogItemId
      ? await this.requireCatalogItem(input.catalogItemId)
      : event.catalogItem;
    const fields = {
      failureModeCode:
        input.failureModeCode ??
        (input.catalogItemId ? catalogItem?.failureModeCode : event.failureModeCode) ??
        null,
      subsystemCode:
        input.subsystemCode ??
        (input.catalogItemId ? catalogItem?.subsystemCode : event.subsystemCode) ??
        null,
      position: input.position ?? event.position ?? null,
    };
    const flags = await this.flagsFor(fields, catalogItem);
    const failureCode =
      fields.failureModeCode && fields.subsystemCode
        ? composeFailureCode(fields.failureModeCode, fields.subsystemCode, fields.position)
        : null;
    const failureName = failureCode ?? catalogItem?.code ?? 'esta falha';

    // RF-05 — o bloqueio de segurança vale nos dois destinos que deixam o carro
    // rodando: deferir para a parada programada e resolver em campo.
    if (flags.isSafety && input.destination === TriageDestination.DEFER) {
      throw new BadRequestException(
        `Falha de segurança (${failureName}) não pode seguir na linha: o carro precisa de atendimento agora`,
      );
    }

    if (input.destination === TriageDestination.DEFER) {
      if (!flags.isDeferrable) {
        throw new BadRequestException(
          `A falha ${failureName} não é deferível segundo as regras do catálogo`,
        );
      }
      await this.requireReasonCode(input.reasonCodeId, ReasonCodeList.EVENT_DEFERRAL);
    }

    const now = new Date();
    const slaSeconds = Math.round((now.getTime() - event.reportedAt.getTime()) / 1000);
    const requested: { id: string; materialId: string; quantity: number; blocksTask: boolean }[] = [];
    let attached: AttachedMaterials | null = null;

    await this.prisma.$transaction(async (tx) => {
      // As peças pedidas na triagem nascem presas à falha; a OS que a decisão abrir recebe todas.
      for (const m of input.materials ?? []) {
        const created = await createMaterialRequestInTx(tx, { materialId: m.materialId, quantity: m.quantity, eventId, actorId });
        requested.push({ id: created.id, materialId: m.materialId, quantity: m.quantity, blocksTask: created.blocksTask });
      }

      await tx.triage.create({
        data: {
          eventId,
          destination: input.destination,
          reasonCodeId: input.reasonCodeId,
          decidedById: actorId,
          decidedAt: now,
          slaSeconds,
          note: input.note,
        },
      });

      await tx.failureEvent.update({
        where: { id: eventId },
        data: {
          ...(input.catalogItemId ? { catalogItemId: input.catalogItemId } : {}),
          ...fields,
          failureCode,
          isSafety: flags.isSafety,
          isFastTrack: flags.isFastTrack,
        },
      });

      switch (input.destination) {
        case TriageDestination.FIELD:
          await tx.failureEvent.update({
            where: { id: eventId },
            data: { status: EventStatus.FIELD_SERVICE },
          });
          // Item 17: o atendimento na rua começa como PAM, salvo quando o PCM já manda Socorro.
          await tx.fieldService.create({ data: { eventId, kind: input.fieldKind ?? FieldServiceKind.PAM } });
          await tx.vehicle.update({
            where: { id: event.vehicleId },
            data: { status: VehicleStatus.FIELD_SERVICE },
          });
          break;

        case TriageDestination.RECALL:
          attached = await this.recallToGarage(tx, {
            eventId,
            vehicleId: event.vehicleId,
            isSafety: flags.isSafety,
            isFastTrack: flags.isFastTrack,
            estimatedRepairMinutes: catalogItem?.estimatedRepairMinutes ?? null,
            actorId,
          });
          break;

        case TriageDestination.DEFER: {
          await tx.failureEvent.update({
            where: { id: eventId },
            data: { status: EventStatus.DEFERRED, isUnscheduledReturn: false, closedAt: now },
          });
          // O carro segue na rua e o serviço fica para a manutenção noturna: a falha vira uma
          // ficha em OPERAÇÃO (caixinha O marcada na Garagem), que a oficina vê desde já e
          // puxa quando o carro voltar. A ficha só sinaliza: não conta o carro como parado.
          const signalled = await tx.workOrder.create({
            data: {
              code: await nextSequentialCode(tx, 'workOrder', 'OS'),
              vehicleId: event.vehicleId,
              type: WorkOrderType.CORRECTIVE,
              status: WorkOrderStatus.AWAITING_ENTRY,
              eventId,
              // Ficha de evento: sem signalledAt (ele marca só a OS aberta à mão). Na rua ela não
              // conta o carro como parado; de volta à garagem, segura o carro como toda OS de evento.
              openedAt: now,
              createdById: actorId,
            },
          });
          // A ficha chega à oficina com o serviço da falha já registrado (S01), com as peças da triagem.
          await createEventTask(tx, signalled.id);
          attached = await attachEventMaterials(tx, signalled.id);
          await tx.vehicle.update({
            where: { id: event.vehicleId },
            data: { status: VehicleStatus.IN_LINE },
          });
          break;
        }
      }
    });

    await this.audit.write({
      actorId,
      action: 'event.triage',
      entity: 'FailureEvent',
      entityId: eventId,
      after: {
        destination: input.destination,
        slaSeconds,
        failureCode,
        flags,
        ...(requested.length ? { materials: requested, attachedTo: (attached as AttachedMaterials | null)?.workOrderTaskId ?? null } : {}),
      },
      reason: input.note,
    });

    return this.findOne(eventId);
  }

  /**
   * Recolhimento: abre a OS-mãe, inicia o relógio e põe o carro na fila.
   * Compartilhado entre a triagem e o desfecho do socorro que reboca.
   */
  private async recallToGarage(
    tx: Prisma.TransactionClient,
    input: {
      eventId: string;
      vehicleId: string;
      isSafety: boolean;
      isFastTrack: boolean;
      estimatedRepairMinutes: number | null;
      actorId: string;
      /** Veio pelo socorro/PAM: entra na fila acima do corretivo comum. */
      fromFieldService?: boolean;
    },
  ): Promise<AttachedMaterials> {
    const now = new Date();
    const minutes = input.estimatedRepairMinutes ?? 180;

    const workOrder = await tx.workOrder.create({
      data: {
        code: await nextSequentialCode(tx, 'workOrder', 'OS'),
        vehicleId: input.vehicleId,
        type: WorkOrderType.CORRECTIVE,
        eventId: input.eventId,
        openedAt: now,
        // RN-03 — previsão obrigatória; o catálogo dá o ponto de partida.
        estimatedCompletionAt: new Date(now.getTime() + minutes * 60_000),
        createdById: input.actorId,
      },
    });

    // RN-02 — o relógio começa aqui e só para na liberação.
    await this.downtime.start(tx, workOrder.id, DowntimeCause.QUEUE, now);

    // A OS chega à oficina com o serviço da falha já registrado (S01).
    await createEventTask(tx, workOrder.id);

    await this.queue.enqueue(tx, {
      vehicleId: input.vehicleId,
      eventId: input.eventId,
      workOrderId: workOrder.id,
      criticality: this.queue.criticalityFor({
        isSafety: input.isSafety,
        isFastTrack: input.isFastTrack,
        fieldService: input.fromFieldService,
      }),
      isFastTrack: input.isFastTrack,
      estimatedRepairMinutes: input.estimatedRepairMinutes,
    });

    await tx.failureEvent.update({
      where: { id: input.eventId },
      data: { status: EventStatus.IN_MAINTENANCE },
    });

    await tx.vehicle.update({
      where: { id: input.vehicleId },
      data: { status: VehicleStatus.AWAITING_MAINTENANCE },
    });

    // As peças pedidas na triagem passam para a OS (serviço S01). A que o Almoxarifado já deu
    // como em falta faz a OS nascer aguardando peça, como a entrada na garagem com peça faltando.
    const attached = await attachEventMaterials(tx, workOrder.id);
    if (attached.waitingPart) {
      await tx.workOrder.update({ where: { id: workOrder.id }, data: { status: WorkOrderStatus.WAITING_PART } });
      await this.downtime.switchCause(tx, workOrder.id, DowntimeCause.MATERIAL);
      await syncVehicleWithWorkOrder(tx, workOrder.id);
    }
    return attached;
  }

  // --- Socorro em campo (RF-04) ---------------------------------------------

  async dispatch(
    eventId: string,
    input: DispatchFieldServiceInput,
    actorId: string,
  ): Promise<FailureEventSummary> {
    const field = await this.prisma.fieldService.findUnique({ where: { eventId } });
    if (!field) throw new NotFoundException('Socorro não encontrado para este evento');

    await this.prisma.fieldService.update({
      where: { eventId },
      data: {
        technicianId: input.technicianId ?? actorId,
        supportVehicleCode: input.supportVehicleCode,
      },
    });

    return this.findOne(eventId);
  }

  /** Apontamento por toque: cada passo é um botão, sem formulário. */
  async fieldStep(
    eventId: string,
    input: FieldStepInput,
    actorId: string,
  ): Promise<FailureEventSummary> {
    const field = await this.prisma.fieldService.findUnique({ where: { eventId } });
    if (!field) throw new NotFoundException('Socorro não encontrado para este evento');
    if (field.outcome) throw new BadRequestException('Este socorro já foi encerrado');

    const now = new Date();
    const data =
      input.step === FieldStep.ARRIVED
        ? { arrivedAt: now }
        : input.step === FieldStep.STARTED
          ? { startedAt: now }
          : { finishedAt: now };

    await this.prisma.fieldService.update({ where: { eventId }, data });

    await this.audit.write({
      actorId,
      action: `field.${input.step.toLowerCase()}`,
      entity: 'FieldService',
      entityId: field.id,
    });

    return this.findOne(eventId);
  }

  /**
   * Item 16: o técnico confirma ou ajusta o tempo estimado do reparo na rua. A
   * previsão de término conta a partir do início do reparo (ou de agora, se o
   * reparo ainda não começou).
   */
  async fieldEstimate(eventId: string, input: FieldEstimateInput, actorId: string): Promise<FailureEventSummary> {
    const field = await this.prisma.fieldService.findUnique({ where: { eventId } });
    if (!field) throw new NotFoundException('Atendimento na rua não encontrado para este evento');
    if (field.outcome || field.finishedAt) throw new BadRequestException('Este atendimento já terminou');
    await this.prisma.fieldService.update({
      where: { eventId },
      data: { estimatedRepairMinutes: input.minutes, estimateSetAt: new Date() },
    });
    await this.audit.write({
      actorId,
      action: 'field.estimate',
      entity: 'FieldService',
      entityId: field.id,
      before: { estimatedRepairMinutes: field.estimatedRepairMinutes },
      after: { estimatedRepairMinutes: input.minutes },
    });
    return this.findOne(eventId);
  }

  private repairMediansCache: { at: number; map: Map<string, number> } | null = null;

  /**
   * Mediana real do reparo na rua (início → fim) por subsistema, com no mínimo
   * cinco atendimentos. Guardada por 10 minutos: muda devagar.
   */
  private async fieldRepairMedians(): Promise<Map<string, number>> {
    if (this.repairMediansCache && Date.now() - this.repairMediansCache.at < 600_000) return this.repairMediansCache.map;
    const rows = await this.prisma.$queryRaw<{ subsystem: string; minutes: number }[]>`
      select coalesce(fs."confirmedSubsystemCode", e."subsystemCode") as subsystem,
             percentile_cont(0.5) within group (order by extract(epoch from fs."finishedAt" - fs."startedAt") / 60)::float as minutes
        from field_services fs
        join failure_events e on e.id = fs."eventId"
       where fs."startedAt" is not null and fs."finishedAt" > fs."startedAt"
         and fs."finishedAt" - fs."startedAt" < interval '12 hours'
         and coalesce(fs."confirmedSubsystemCode", e."subsystemCode") is not null
       group by 1
      having count(*) >= 5`;
    const map = new Map(rows.map((r) => [r.subsystem, Math.max(5, Math.round(Number(r.minutes) / 5) * 5)]));
    this.repairMediansCache = { at: Date.now(), map };
    return map;
  }

  /** Desfecho em um botão. É aqui que a taxa de campo do catálogo se realimenta. */
  async fieldOutcome(
    eventId: string,
    input: FieldOutcomeInput,
    actorId: string,
  ): Promise<FailureEventSummary> {
    const event = await this.prisma.failureEvent.findUnique({
      where: { id: eventId },
      include: { fieldService: true, catalogItem: true },
    });
    if (!event?.fieldService) throw new NotFoundException('Socorro não encontrado');
    if (event.fieldService.outcome) throw new BadRequestException('Este socorro já foi encerrado');

    const confirmed = input.confirmedCatalogItemId
      ? await this.requireCatalogItem(input.confirmedCatalogItemId)
      : event.catalogItem;
    // Constatação no código composto: explícita, ou herdada do atalho/registro.
    const confirmedFields = {
      confirmedFailureModeCode:
        input.confirmedFailureModeCode ??
        (input.confirmedCatalogItemId ? confirmed?.failureModeCode : event.failureModeCode) ??
        null,
      confirmedSubsystemCode:
        input.confirmedSubsystemCode ??
        (input.confirmedCatalogItemId ? confirmed?.subsystemCode : event.subsystemCode) ??
        null,
      confirmedPosition: input.confirmedPosition ?? event.position ?? null,
    };
    const confirmedFailureCode =
      confirmedFields.confirmedFailureModeCode && confirmedFields.confirmedSubsystemCode
        ? composeFailureCode(
            confirmedFields.confirmedFailureModeCode,
            confirmedFields.confirmedSubsystemCode,
            confirmedFields.confirmedPosition,
          )
        : null;
    const flags = await this.flagsFor(
      {
        failureModeCode: confirmedFields.confirmedFailureModeCode,
        subsystemCode: confirmedFields.confirmedSubsystemCode,
      },
      confirmed,
    );

    // RF-05 — a constatação em campo pode revelar falha de segurança que o
    // registro inicial não capturou. Nesse caso o carro não volta para a linha,
    // independentemente do que o socorrista escolheu.
    const wantsToReturn = FIELD_OUTCOMES_RETURNING_TO_LINE.includes(input.outcome as FieldOutcome);
    if (wantsToReturn && flags.isSafety) {
      throw new BadRequestException(
        `Falha de segurança constatada (${confirmedFailureCode ?? confirmed?.code ?? 'código'}): o carro não pode retornar à linha. ` +
          `Use o desfecho de reboque ou retorno à garagem.`,
      );
    }

    const now = new Date();
    let cancelledRequests: string[] = [];
    let attachedRequests: string[] = [];

    await this.prisma.$transaction(async (tx) => {
      await tx.fieldService.update({
        where: { eventId },
        data: {
          outcome: input.outcome,
          confirmedCatalogItemId: input.confirmedCatalogItemId,
          ...confirmedFields,
          confirmedFailureCode,
          note: input.note,
          finishedAt: event.fieldService?.finishedAt ?? now,
        },
      });

      if (input.materials.length) {
        // RF-27 — material embarcado do veículo de apoio dá baixa por consumo.
        await tx.fieldServiceMaterial.createMany({
          data: input.materials.map((m) => ({
            fieldServiceId: event.fieldService!.id,
            materialId: m.materialId,
            quantity: m.quantity,
            serialNumber: m.serialNumber,
          })),
        });
      }

      if (wantsToReturn) {
        await tx.failureEvent.update({
          where: { id: eventId },
          data: { status: EventStatus.CLOSED, closedAt: now },
        });
        // Resolvido na rua: as peças pedidas na triagem não vão para OS nenhuma.
        cancelledRequests = await cancelEventMaterials(tx, eventId, now);
        await tx.vehicle.update({
          where: { id: event.vehicleId },
          data: { status: VehicleStatus.IN_LINE },
        });
      } else if (input.outcome === FieldOutcome.CANCELLED) {
        await tx.failureEvent.update({
          where: { id: eventId },
          data: { status: EventStatus.CANCELLED, isUnscheduledReturn: false, closedAt: now },
        });
        cancelledRequests = await cancelEventMaterials(tx, eventId, now);
        await tx.vehicle.update({
          where: { id: event.vehicleId },
          data: { status: VehicleStatus.IN_LINE },
        });
      } else {
        // Rebocado ou voltou por meios próprios: segue para a garagem.
        await tx.failureEvent.update({
          where: { id: eventId },
          data: { isSafety: flags.isSafety, isFastTrack: flags.isFastTrack },
        });
        const attached = await this.recallToGarage(tx, {
          eventId,
          vehicleId: event.vehicleId,
          isSafety: flags.isSafety,
          isFastTrack: flags.isFastTrack,
          estimatedRepairMinutes: confirmed?.estimatedRepairMinutes ?? null,
          actorId,
          fromFieldService: true,
        });
        attachedRequests = attached.ids;
      }

      // RF-32 — realimentação do catálogo pelas constatações. A taxa de campo
      // deixa de ser estimativa de alguém e passa a ser o que de fato aconteceu.
      if (confirmed) {
        const samples = confirmed.fieldResolutionSamples + 1;
        const resolved =
          Number(confirmed.fieldResolutionRate ?? 0) * confirmed.fieldResolutionSamples +
          (input.outcome === FieldOutcome.RESOLVED_IN_FIELD ? 1 : 0);

        await tx.failureCatalogItem.update({
          where: { id: confirmed.id },
          data: {
            fieldResolutionSamples: samples,
            fieldResolutionRate: Number((resolved / samples).toFixed(4)),
          },
        });
      }
    });

    await this.audit.write({
      actorId,
      action: 'field.outcome',
      entity: 'FieldService',
      entityId: event.fieldService.id,
      after: {
        outcome: input.outcome,
        confirmedCatalogItemId: input.confirmedCatalogItemId,
        confirmedFailureCode,
        ...(cancelledRequests.length ? { cancelledRequests } : {}),
        ...(attachedRequests.length ? { attachedRequests } : {}),
      },
    });

    return this.findOne(eventId);
  }

  // --- Consultas ------------------------------------------------------------

  /**
   * Item 17 — PAM que passou de PAM_LIMIT_MINUTES vira Socorro, a cada minuto. Conta
   * do despacho do atendimento; atendimento já encerrado ou com desfecho não muda.
   */
  @Cron('* * * * *', { name: 'pam-to-socorro' })
  async reclassifyStalePam(now = new Date()): Promise<number> {
    const limit = new Date(now.getTime() - PAM_LIMIT_MINUTES * 60_000);
    const r = await this.prisma.fieldService.updateMany({
      where: { kind: FieldServiceKind.PAM, outcome: null, finishedAt: null, dispatchedAt: { lte: limit } },
      data: { kind: FieldServiceKind.SOCORRO, reclassifiedAt: now },
    });
    return r.count;
  }

  async findOne(id: string): Promise<FailureEventSummary> {
    const event = await this.prisma.failureEvent.findUnique({
      where: { id },
      include: SUMMARY_INCLUDE,
    });
    if (!event) throw new NotFoundException('Evento não encontrado');
    const summary = toSummary(event, await this.rules(), event.fieldService ? await this.fieldRepairMedians() : undefined);
    const [reporterName, reportedBy] = await Promise.all([
      this.nameOfRegistration(event.reporterRegistration),
      this.prisma.user.findUnique({ where: { id: event.reportedById }, select: { name: true } }),
    ]);
    return { ...summary, reporterName, reportedByName: reportedBy?.name ?? null };
  }

  /** Nome de quem tem o RE digitado no registro: usuário, técnico ou operador, nessa ordem. */
  private async nameOfRegistration(registration: string | null): Promise<string | null> {
    const re = registration?.trim();
    if (!re) return null;
    const [user, technician, operator] = await Promise.all([
      this.prisma.user.findUnique({ where: { registration: re }, select: { name: true } }),
      this.prisma.technician.findUnique({ where: { registration: re }, select: { name: true } }),
      this.prisma.operator.findUnique({ where: { registration: re }, select: { name: true } }),
    ]);
    return user?.name ?? technician?.name ?? operator?.name ?? null;
  }

  async list(query: EventQuery): Promise<Paginated<FailureEventSummary>> {
    const contains = (value: string): Prisma.StringFilter => ({
      contains: value,
      mode: 'insensitive',
    });
    const and: Prisma.FailureEventWhereInput[] = [];
    if (query.vehicle)
      and.push({
        // Prefixo do CCO digitado ("81759"): soma o carro desse prefixo, por igualdade.
        vehicle: { OR: [{ code: contains(query.vehicle) }, { plate: contains(query.vehicle) }, { model: contains(query.vehicle) }, { lot: contains(query.vehicle) }, ...carSearchWhere(query.vehicle)] },
      });
    // Carros 80 ou 81: começo do prefixo do CCO (somado à busca acima, não a substitui).
    if (query.lot) and.push({ vehicle: { ccoPrefix: { startsWith: query.lot } } });
    // Recorte da frota (lote, tecnologia, classe, fabricante · modelo): os mesmos carros dos cartões
    // do Dashboard. Recorte sem carro devolve a lista vazia, nunca a frota inteira.
    const group = await resolveFleetGroup(this.prisma, query);
    if (group) and.push({ vehicleId: { in: group.ids } });
    if (query.failure) {
      and.push({
        OR: [
          { catalogItem: { description: contains(query.failure) } },
          { reportedDescription: contains(query.failure) },
          { ccoDefect: contains(query.failure) },
        ],
      });
    }
    // Recorte dos cartões do topo: a mesma conta do resumo, para a tabela fechar com o número do cartão.
    if (query.only === 'awaitingTriage') and.push({ status: { in: AWAITING_TRIAGE_STATUSES } });
    if (query.only === 'safetyOpen') and.push({ id: { in: await this.openSafetyIds() } });
    const where: Prisma.FailureEventWhereInput = {
      ...(query.status && !query.only ? { status: query.status } : {}),
      ...(query.vehicleId ? { vehicleId: query.vehicleId } : {}),
      ...(query.origin ? { origin: query.origin } : {}),
      ...(query.code ? { code: contains(query.code) } : {}),
      ...(query.failureCode ? { failureCode: contains(query.failureCode) } : {}),
      ...(query.workOrder === 'with' ? { workOrder: { isNot: null } } : {}),
      ...(query.workOrder === 'without' ? { workOrder: null } : {}),
      // Fila de triagem: registrados que ainda não têm decisão.
      ...(query.pendingTriage ? { triage: null, status: EventStatus.REGISTERED } : {}),
      ...(query.from || query.to
        ? {
            reportedAt: {
              ...(query.from ? { gte: query.from } : {}),
              ...(query.to ? { lte: query.to } : {}),
            },
          }
        : {}),
      ...(and.length ? { AND: and } : {}),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.failureEvent.findMany({
        where,
        // Na fila de triagem o mais antigo vem primeiro: o SLA corre contra ele. Com `sort`, a coluna pedida.
        orderBy: eventOrderOf(query.sort, query.dir, query.pendingTriage ?? false),
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        include: SUMMARY_INCLUDE,
      }),
      this.prisma.failureEvent.count({ where }),
    ]);

    const rules = await this.rules();
    const medians = rows.some((r) => r.fieldService) ? await this.fieldRepairMedians() : undefined;
    return paginate(
      rows.map((r) => toSummary(r, rules, medians)),
      total,
      { page: query.page, perPage: query.perPage },
    );
  }

  async summary(): Promise<EventsSummary> {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const [registeredToday, awaitingTriage, deferred, safetyIds] = await Promise.all([
      this.prisma.failureEvent.count({ where: { reportedAt: { gte: startOfToday } } }),
      this.prisma.failureEvent.count({ where: { status: { in: AWAITING_TRIAGE_STATUSES } } }),
      this.prisma.failureEvent.count({ where: { status: EventStatus.DEFERRED } }),
      this.openSafetyIds(),
    ]);
    return { registeredToday, awaitingTriage, safetyOpen: safetyIds.length, deferred };
  }

  /** Eventos em aberto que são falha de segurança, pela mesma regra do selo da tela (código > catálogo > padrão). */
  private async openSafetyIds(): Promise<string[]> {
    const [openRows, rules] = await Promise.all([
      this.prisma.failureEvent.findMany({
        where: { status: { notIn: [EventStatus.CLOSED, EventStatus.CANCELLED] } },
        include: SUMMARY_INCLUDE,
      }),
      this.rules(),
    ]);
    return openRows.filter((r) => toSummary(r, rules).flags.isSafety).map((r) => r.id);
  }

  private rules(): Promise<FailureCodeRule[]> {
    return this.prisma.failureCodeRule.findMany({ where: { isActive: true } });
  }

  /** Regra por código > item do catálogo > padrão — a mesma função da tela. */
  private async flagsFor(
    fields: { failureModeCode?: string | null; subsystemCode?: string | null },
    catalogItem: { isFastTrack: boolean; isSafety: boolean; isDeferrable: boolean } | null,
  ): Promise<ResolvedFlags> {
    return resolveFailureFlags(await this.rules(), fields, catalogItem);
  }

  private async requireCatalogItem(id: string) {
    const item = await this.prisma.failureCatalogItem.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Falha não encontrada no catálogo');
    if (!item.isActive) throw new BadRequestException('Esta falha está desativada no catálogo');
    return item;
  }

  private async requireReasonCode(id: string | undefined, list: ReasonCodeList) {
    if (!id) throw new BadRequestException('Código de motivo obrigatório');
    const reason = await this.prisma.reasonCode.findUnique({ where: { id } });
    if (!reason || reason.list !== list) {
      throw new BadRequestException('Código de motivo inválido para esta operação');
    }
    if (!reason.isActive) throw new BadRequestException('Este código de motivo está desativado');
    return reason;
  }
}

/** O que o resumo do evento carrega; checklists e fila vão para o alcance da edição na tela. */
/** "Aguardando triagem": registrado ou em triagem, ainda sem decisão (cartão e filtro da tela de Eventos). */
const AWAITING_TRIAGE_STATUSES = [EventStatus.REGISTERED, EventStatus.IN_TRIAGE];

const SUMMARY_INCLUDE = {
  vehicle: { select: { code: true, plate: true, model: true, lot: true, technology: true } },
  catalogItem: true,
  triage: true,
  fieldService: true,
  workOrder: { select: { id: true, code: true, openedAt: true } },
  queueEntry: { select: { id: true } },
  _count: { select: { dailyChecks: true } },
} satisfies Prisma.FailureEventInclude;

type EventWithRelations = Prisma.FailureEventGetPayload<{ include: typeof SUMMARY_INCLUDE }>;

function toSummary(event: EventWithRelations, rules: FailureCodeRule[], medians?: Map<string, number>): FailureEventSummary {
  const flags = resolveFailureFlags(rules, event, event.catalogItem);
  // Item 16: o sistema sugere — a mediana real do reparo na rua para o subsistema;
  // sem histórico, o PAM sugere o próprio limite (30 min) e o Socorro, o tempo do catálogo.
  const catalogMinutes = event.catalogItem?.estimatedRepairMinutes ?? null;
  const historyMinutes = event.subsystemCode ? (medians?.get(event.subsystemCode) ?? null) : null;
  const isPam = event.fieldService?.kind === FieldServiceKind.PAM;
  const suggestion: { minutes: number; source: 'catalog' | 'history' | 'default' } = historyMinutes
    ? { minutes: historyMinutes, source: 'history' }
    : !isPam && catalogMinutes
      ? { minutes: catalogMinutes, source: 'catalog' }
      : { minutes: DEFAULT_FIELD_REPAIR_MINUTES, source: 'default' };
  return {
    id: event.id,
    code: event.code,
    vehicleId: event.vehicleId,
    vehicleCode: event.vehicle.code,
    vehiclePlate: event.vehicle.plate,
    vehicleModel: event.vehicle.model,
    vehicleLot: event.vehicle.lot,
    vehicleTechnology: event.vehicle.technology,
    catalogItemId: event.catalogItemId,
    catalog: event.catalogItem
      ? {
          code: event.catalogItem.code,
          description: event.catalogItem.description,
          probableCause: event.catalogItem.probableCause,
          estimatedRepairMinutes: event.catalogItem.estimatedRepairMinutes,
          fieldResolutionRate: event.catalogItem.fieldResolutionRate
            ? Number(event.catalogItem.fieldResolutionRate)
            : null,
          fieldResolutionSamples: event.catalogItem.fieldResolutionSamples,
          isFastTrack: event.catalogItem.isFastTrack && FAST_TRACK_ENABLED,
          isSafety: event.catalogItem.isSafety,
          isDeferrable: event.catalogItem.isDeferrable,
        }
      : null,
    failureModeCode: event.failureModeCode,
    subsystemCode: event.subsystemCode,
    position: event.position,
    failureCode: event.failureCode,
    // Ocorrência real importada: o texto da ficha (alegado → constatado) diz mais que o código genérico do de-para.
    failureLabel:
      event.isImported && event.reportedDescription
        ? realEventLabel(event.reportedDescription)
        : describeFailureCode(event.failureModeCode, event.subsystemCode, event.position),
    flags,
    reportedDescription: event.reportedDescription,
    origin: event.origin,
    status: event.status,
    reportedAt: event.reportedAt.toISOString(),
    reporterRegistration: event.reporterRegistration,
    lineCode: event.lineCode,
    locationDescription: event.locationDescription,
    isUnscheduledReturn: event.isUnscheduledReturn,
    isImported: event.isImported,
    dailyChecks: event._count.dailyChecks,
    hasQueueEntry: Boolean(event.queueEntry),
    closedAt: event.closedAt?.toISOString() ?? null,
    waitingSeconds: Math.round((Date.now() - event.reportedAt.getTime()) / 1000),
    triage: event.triage
      ? {
          destination: event.triage.destination,
          decidedAt: event.triage.decidedAt.toISOString(),
          slaSeconds: event.triage.slaSeconds,
          note: event.triage.note,
        }
      : null,
    fieldService: event.fieldService
      ? {
          id: event.fieldService.id,
          kind: event.fieldService.kind,
          reclassifiedAt: event.fieldService.reclassifiedAt?.toISOString() ?? null,
          dispatchedAt: event.fieldService.dispatchedAt.toISOString(),
          arrivedAt: event.fieldService.arrivedAt?.toISOString() ?? null,
          startedAt: event.fieldService.startedAt?.toISOString() ?? null,
          finishedAt: event.fieldService.finishedAt?.toISOString() ?? null,
          outcome: event.fieldService.outcome,
          supportVehicleCode: event.fieldService.supportVehicleCode,
          confirmedFailureCode: event.fieldService.confirmedFailureCode,
          estimatedRepairMinutes: event.fieldService.estimatedRepairMinutes,
          estimateSetAt: event.fieldService.estimateSetAt?.toISOString() ?? null,
          suggestedRepairMinutes: suggestion.minutes,
          suggestionSource: suggestion.source,
        }
      : null,
    workOrderId: event.workOrder?.id ?? null,
    workOrderCode: event.workOrder?.code ?? null,
    workOrderOpenedAt: event.workOrder?.openedAt.toISOString() ?? null,
  };
}

/** Rótulo curto de uma ocorrência importada: o que foi alegado e, quando a oficina constatou, o que constatou. */
export function realEventLabel(text: string): string {
  const parts = text.split(' · ');
  const found = parts.find((p) => p.startsWith('constatado: '));
  const first = parts[0]?.startsWith('CCO: ') ? parts[0].slice(5) : parts[0];
  return [first, found ? `→ ${found.slice('constatado: '.length)}` : null]
    .filter(Boolean)
    .join(' ')
    .slice(0, 90);
}

/** Ordem da lista de eventos; o registro é o desempate para a lista não embaralhar entre páginas. */
function eventOrderOf(sort: EventQuery['sort'], d: EventQuery['dir'], pendingTriage: boolean): Prisma.FailureEventOrderByWithRelationInput[] {
  const dir = d ?? 'desc';
  switch (sort) {
    case 'code':
      return [{ code: dir }];
    case 'vehicleCode':
      // O carro pelo prefixo do CCO (80… antes de 81…); sem prefixo vai para o fim.
      return [{ vehicle: { ccoPrefix: { sort: dir, nulls: 'last' } } }, { vehicle: { code: dir } }, { reportedAt: 'desc' }];
    case 'failureCode':
      return [{ failureCode: { sort: dir, nulls: 'last' } }, { reportedAt: 'desc' }];
    case 'origin':
      return [{ origin: dir }, { reportedAt: 'desc' }];
    case 'status':
      return [{ status: dir }, { reportedAt: 'desc' }];
    case 'reportedAt':
      return [{ reportedAt: dir }, { code: dir }];
    default:
      return [{ reportedAt: pendingTriage ? 'asc' : 'desc' }];
  }
}
