import { Injectable } from '@nestjs/common';
import { DowntimeCause, WorkOrderStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isManualWorkOrder } from './manual-work-order';

type Tx = Prisma.TransactionClient | PrismaService;

/**
 * O relógio único da OS-mãe (RN-02).
 *
 * Em vez de somar tempos por evento depois, o sistema mantém sempre um segmento
 * aberto com a causa corrente. Trocar de causa fecha o segmento anterior e abre
 * o próximo, então a soma dos segmentos reconstrói o relógio inteiro sem buraco
 * nem sobreposição — é isso que faz a decomposição do RF-39 sair de graça, e o
 * MKBF do RF-38 emergir do processo em vez de apuração manual.
 *
 * A OS aberta à mão não tem relógio: o carro dela nunca conta como parado
 * (manual-work-order.ts). Por isso start e switchCause não fazem nada nela.
 *
 * A OS ligada (limpeza do encerramento técnico, preventiva encaixada) também não tem relógio
 * próprio: o carro tem um relógio só, o da OS de origem. A troca de causa pedida pela ligada
 * vai para o relógio da origem, como ia quando esses passos eram da mesma OS; abrir, pausar e
 * parar não fazem nada nela (a origem abre, pausa e para o relógio do carro).
 */
@Injectable()
export class DowntimeService {
  constructor(private readonly prisma: PrismaService) {}

  /** Abre o primeiro segmento junto com a OS. */
  async start(tx: Tx, workOrderId: string, cause: DowntimeCause, at: Date): Promise<void> {
    if ((await this.originOf(tx, workOrderId)) || (await this.isManual(tx, workOrderId))) return;
    await tx.downtimeSegment.create({
      data: { workOrderId, cause, startedAt: at },
    });
  }

  /**
   * Troca a causa corrente. Se a causa nova for igual à aberta, não faz nada —
   * fatiar o mesmo motivo em vários segmentos só polui o histórico.
   */
  async switchCause(tx: Tx, id: string, cause: DowntimeCause, at = new Date()): Promise<void> {
    // A ligada troca a causa no relógio da origem.
    const workOrderId = (await this.originOf(tx, id)) ?? id;
    if (await this.isManual(tx, workOrderId)) return;
    const open = await tx.downtimeSegment.findFirst({
      where: { workOrderId, endedAt: null },
      orderBy: { startedAt: 'desc' },
    });

    if (open?.cause === cause) return;

    if (open) {
      await tx.downtimeSegment.update({
        where: { id: open.id },
        data: { endedAt: at, minutes: minutesBetween(open.startedAt, at) },
      });
    }

    await tx.downtimeSegment.create({ data: { workOrderId, cause, startedAt: at } });
  }

  /**
   * Pausa o relógio: fecha o segmento aberto sem abrir outro. É o carro que saiu para rodar
   * com a ficha aberta (caixinha O da Garagem): o tempo na rua não conta como indisponível,
   * nem no relógio da OS nem na Disponibilidade, que lê o buraco entre os segmentos
   * (availability.service, `pausesOf`). O próximo `switchCause` reabre o relógio, na volta.
   */
  async pause(tx: Tx, workOrderId: string, at = new Date()): Promise<void> {
    if (await this.originOf(tx, workOrderId)) return;
    const open = await tx.downtimeSegment.findFirst({
      where: { workOrderId, endedAt: null },
      orderBy: { startedAt: 'desc' },
    });
    if (!open) return;
    await tx.downtimeSegment.update({
      where: { id: open.id },
      data: { endedAt: at, minutes: minutesBetween(open.startedAt, at) },
    });
  }

  /**
   * Fecha o último segmento e devolve o total acumulado da OS. A OS aberta à
   * mão devolve 0: um segmento antigo dela (de antes da regra) só é fechado.
   */
  async stop(tx: Tx, workOrderId: string, at = new Date()): Promise<number> {
    const open = await tx.downtimeSegment.findFirst({
      where: { workOrderId, endedAt: null },
      orderBy: { startedAt: 'desc' },
    });

    if (open) {
      await tx.downtimeSegment.update({
        where: { id: open.id },
        data: { endedAt: at, minutes: minutesBetween(open.startedAt, at) },
      });
    }
    // A ligada não tem relógio: o total do carro fica na origem.
    if ((await this.originOf(tx, workOrderId)) || (await this.isManual(tx, workOrderId))) return 0;

    const segments = await tx.downtimeSegment.findMany({
      where: { workOrderId },
      select: { minutes: true },
    });

    return segments.reduce((sum, s) => sum + (s.minutes ?? 0), 0);
  }

  /**
   * Total do relógio agora: segmentos fechados mais o tempo corrido do aberto.
   * Uma OS liberada tem o total travado em downtimeMinutes.
   */
  async currentMinutes(workOrderId: string, now = new Date()): Promise<number> {
    const segments = await this.prisma.downtimeSegment.findMany({
      where: { workOrderId },
      select: { minutes: true, startedAt: true, endedAt: true },
    });

    return segments.reduce(
      (sum, s) => sum + (s.endedAt ? (s.minutes ?? 0) : minutesBetween(s.startedAt, now)),
      0,
    );
  }

  /** RF-39 — decomposição por causa, com o segmento aberto já contabilizado. */
  async breakdown(workOrderId: string, now = new Date()) {
    const segments = await this.prisma.downtimeSegment.findMany({ where: { workOrderId } });

    const byCause = new Map<DowntimeCause, number>();
    for (const s of segments) {
      const minutes = s.endedAt ? (s.minutes ?? 0) : minutesBetween(s.startedAt, now);
      byCause.set(s.cause, (byCause.get(s.cause) ?? 0) + minutes);
    }

    const total = [...byCause.values()].reduce((a, b) => a + b, 0);

    return [...byCause.entries()]
      .map(([cause, minutes]) => ({ cause, minutes, share: total ? minutes / total : 0 }))
      .sort((a, b) => b.minutes - a.minutes);
  }

  /** A OS de origem, quando esta é ligada a outra; nula na OS que tem o relógio do carro. */
  private async originOf(tx: Tx, workOrderId: string): Promise<string | null> {
    const wo = await tx.workOrder.findUnique({ where: { id: workOrderId }, select: { originWorkOrderId: true } });
    return wo?.originWorkOrderId ?? null;
  }

  private async isManual(tx: Tx, workOrderId: string): Promise<boolean> {
    const wo = await tx.workOrder.findUnique({ where: { id: workOrderId }, select: { signalledAt: true, eventId: true } });
    return wo ? isManualWorkOrder(wo) : false;
  }

  /**
   * Traduz o estado da OS na causa que deve estar correndo. Concentrar isso num
   * lugar só evita que cada transição escolha a causa por conta própria e o
   * relógio passe a contar coisa errada.
   */
  causeForStatus(status: WorkOrderStatus): DowntimeCause {
    switch (status) {
      case WorkOrderStatus.OPEN:
        return DowntimeCause.QUEUE;
      case WorkOrderStatus.WAITING_PART:
        return DowntimeCause.MATERIAL;
      case WorkOrderStatus.IN_INSPECTION:
        return DowntimeCause.INSPECTION;
      case WorkOrderStatus.IN_CLEANING:
        return DowntimeCause.CLEANING;
      case WorkOrderStatus.TECH_CLOSED:
        return DowntimeCause.RELEASE_WAIT;
      default:
        return DowntimeCause.EXECUTION;
    }
  }
}

function minutesBetween(from: Date, to: Date): number {
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));
}
