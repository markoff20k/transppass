import 'reflect-metadata';
import { PendingRules, withCarLabel } from './pending.rules';

/** As esperas citam o carro pelo prefixo do CCO, como os avisos do Dashboard. */
describe('withCarLabel', () => {
  const prefixes = new Map([
    ['759', '81759'],
    ['013', '80013'],
  ]);

  it('troca o número do carro pelo prefixo no título e no detalhe, e mantém vehicleCode', () => {
    const out = withCarLabel({ title: 'Carro 759 quebrado na rua, aguardando socorro', detail: 'Substituir o carro 759. Janela fecha às 10:00.', vehicleCode: '759' }, prefixes);
    expect(out).toEqual({ title: 'Carro 81759 quebrado na rua, aguardando socorro', detail: 'Substituir o carro 81759. Janela fecha às 10:00.', vehicleCode: '759' });
  });

  it('título com dois pontos e número com zero à esquerda', () => {
    expect(withCarLabel({ title: 'Carro 013: pronto para liberar', detail: null, vehicleCode: '013' }, prefixes).title).toBe('Carro 80013: pronto para liberar');
  });

  it('não mexe em outro número, nem em carro maior que contém o número', () => {
    const out = withCarLabel({ title: 'Carro 7590: limpeza em andamento', detail: 'Ficha EV-2026-000759 · apoio 759', vehicleCode: '759' }, prefixes);
    expect(out.title).toBe('Carro 7590: limpeza em andamento');
    expect(out.detail).toBe('Ficha EV-2026-000759 · apoio 759');
  });

  it('carro sem prefixo (apoio) ou espera sem carro ficam como estão', () => {
    const support = { title: 'Carro 10002: separar Filtro de ar motor', detail: null, vehicleCode: '10002' };
    expect(withCarLabel(support, prefixes)).toBe(support);
    const none = { title: 'Linha 7545 sem carro reserva', detail: null, vehicleCode: null };
    expect(withCarLabel(none, prefixes)).toBe(none);
  });

  it('aplicar duas vezes dá o mesmo texto', () => {
    const once = withCarLabel({ title: 'Carro 759: preventiva vencida', detail: null, vehicleCode: '759' }, prefixes);
    expect(withCarLabel(once, prefixes)).toEqual(once);
  });
});

describe('PendingRules.derive: socorro', () => {
  function build(arrivedAt: Date | null) {
    const empty = { findMany: jest.fn().mockResolvedValue([]) };
    const prisma = {
      failureEvent: empty,
      fieldService: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'fs-1',
            kind: 'RESCUE',
            arrivedAt,
            dispatchedAt: null,
            supportVehicleCode: null,
            event: { id: 'ev-1', code: 'EV-2026-000310', reportedAt: new Date('2026-12-22T10:00:00.000Z'), lineCode: '7545', locationDescription: null, vehicle: { code: '759' } },
          },
        ]),
      },
      replacementDemand: empty,
      workOrderTask: empty,
      technician: empty,
      cleaning: empty,
      materialRequest: empty,
      partWaiting: empty,
      kitSeparation: empty,
      scheduledMaintenance: empty,
      vehicle: { findMany: jest.fn().mockResolvedValue([{ code: '759', ccoPrefix: '81759' }]) },
    };
    const workOrders = { maintenancePending: jest.fn().mockResolvedValue({ items: [] }) };
    const burndown = { nearTolerance: jest.fn().mockResolvedValue([]) };
    return { prisma, rules: new PendingRules(prisma as never, workOrders as never, burndown as never) };
  }

  it('o título cita o carro pelo prefixo do CCO; vehicleCode segue o número do cadastro', async () => {
    const { rules, prisma } = build(null);
    const items = await rules.derive(new Date('2026-12-22T12:00:00.000Z'));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      key: 'rescue:fs-1',
      kind: 'rescue',
      title: 'Carro 81759 quebrado na rua, aguardando socorro',
      detail: 'Ficha EV-2026-000310 · linha 7545',
      vehicleCode: '759',
    });
    expect(prisma.vehicle.findMany).toHaveBeenCalledWith({ where: { code: { in: ['759'] } }, select: { code: true, ccoPrefix: true } });
  });

  it('com o socorro no local', async () => {
    const { rules } = build(new Date('2026-12-22T11:00:00.000Z'));
    const [item] = await rules.derive(new Date('2026-12-22T12:00:00.000Z'));
    expect(item!.title).toBe('Carro 81759 quebrado na rua, socorro no local');
  });
});
