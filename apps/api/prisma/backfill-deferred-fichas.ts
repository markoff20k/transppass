/**
 * Eventos que a triagem manteve na rua ANTES de 11/12/2026 15:30 não ganharam ficha: só viraram
 * pendência da próxima preventiva. Desde então a triagem abre a ficha em OPERAÇÃO na hora (ver
 * events.service.ts, destino DEFER). Este acerto cria a ficha dos que ficaram para trás e resolve
 * a pendência que ela substitui. Pode rodar mais de uma vez: quem já tem ficha é pulado.
 *
 *   node scripts/with-env.cjs ts-node prisma/backfill-deferred-fichas.ts [--since AAAA-MM-DD] [--dry]
 */
import { EventStatus, PrismaClient, WorkOrderStatus, WorkOrderType } from '@prisma/client';
import { nextSequentialCode } from '../src/common/sequence';
import { createEventTask } from '../src/work-orders/event-task';

const prisma = new PrismaClient();
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const dry = process.argv.includes('--dry');
// Só os eventos registrados pelo sistema; os importados do histórico já estão encerrados.
const since = new Date(`${arg('--since') ?? '2026-12-01'}T00:00:00-03:00`);

async function main() {
  const events = await prisma.failureEvent.findMany({
    where: { status: EventStatus.DEFERRED, isImported: false, workOrder: null, triage: { decidedAt: { gte: since } } },
    select: { id: true, code: true, vehicleId: true, vehicle: { select: { code: true } }, triage: { select: { decidedAt: true, decidedById: true } } },
    orderBy: { reportedAt: 'asc' },
  });
  console.log(`${events.length} evento(s) mantido(s) na rua sem ficha desde ${since.toISOString().slice(0, 10)}${dry ? ' (simulação)' : ''}`);
  for (const ev of events) {
    if (!ev.triage) continue;
    if (dry) {
      console.log(`  ${ev.code} · carro ${ev.vehicle.code}`);
      continue;
    }
    const decidedAt = ev.triage.decidedAt;
    const code = await prisma.$transaction(async (tx) => {
      const wo = await tx.workOrder.create({
        data: {
          code: await nextSequentialCode(tx, 'workOrder', 'OS'),
          vehicleId: ev.vehicleId,
          type: WorkOrderType.CORRECTIVE,
          status: WorkOrderStatus.AWAITING_ENTRY,
          eventId: ev.id,
          // Ficha de evento: sem signalledAt, que marca só a OS aberta à mão.
          openedAt: decidedAt,
          createdById: ev.triage!.decidedById,
        },
      });
      await createEventTask(tx, wo.id);
      // A pendência criada no deferimento passa a ser a ficha: sem isto o serviço entraria em dobro.
      await tx.vehicleBacklogItem.updateMany({
        where: {
          vehicleId: ev.vehicleId,
          source: 'DEFERRED_EVENT',
          resolvedAt: null,
          createdAt: { gte: new Date(decidedAt.getTime() - 60_000), lte: new Date(decidedAt.getTime() + 60_000) },
        },
        data: { resolvedAt: new Date() },
      });
      return wo.code;
    });
    console.log(`  ${ev.code} · carro ${ev.vehicle.code} → ${code} em OPERAÇÃO`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
