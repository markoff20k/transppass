import 'reflect-metadata';
import { PendingRules } from './pending.rules';

const SEP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STOP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOW = new Date('2026-12-28T13:00:00.000Z');

type Item = Record<string, unknown>;

const stop = { id: STOP_ID, status: 'PLANNED', plannedDate: new Date('2026-12-30T00:00:00.000Z'), updatedAt: new Date('2026-12-20T00:00:00.000Z'), vehicle: { code: '759', ccoPrefix: '81759' } };
const part = {
  id: 'pw-kit',
  expectedAt: new Date('2026-12-26T12:00:00.000Z'),
  reasonCode: { description: 'Compra em andamento' },
  materialRequest: { id: 'mr-kit', material: { code: 'OLE-15W40', description: 'Óleo de motor 15W40' }, workOrder: null, event: null },
};

/** Só as regras do Almoxarifado: a peça com prazo vencido do kit e o kit a separar. */
function build(scene: { kitOpen?: boolean; stop?: Record<string, unknown> } = {}) {
  const sep = { id: SEP_ID, kit: { name: 'Kit Revisão A' }, scheduledMaintenance: { ...stop, ...scene.stop } };
  const prisma = {
    materialRequest: {
      // A primeira consulta é a dos pedidos a separar/entregar; a do vínculo do kit vem por id.
      findMany: jest.fn().mockImplementation(({ where }: { where: Item }) =>
        Promise.resolve(where.id ? [{ id: 'mr-kit', materialId: 'm1', quantity: 4, partWaiting: { id: 'pw-kit', expectedAt: part.expectedAt, reasonCode: part.reasonCode } }] : []),
      ),
    },
    partWaiting: { findMany: jest.fn().mockResolvedValue([part]) },
    kitSeparation: { findMany: jest.fn().mockResolvedValue(scene.kitOpen === false ? [] : [sep]) },
    auditLog: { findMany: jest.fn().mockResolvedValue([{ entityId: SEP_ID, after: { materialRequestId: 'mr-kit' } }]) },
  };
  const rules = new PendingRules(prisma as never, {} as never, {} as never) as unknown as {
    materials(now: Date): Promise<Item[]>;
    kits(now: Date): Promise<Item[]>;
  };
  return { rules, prisma };
}

describe('Pendência de peça com prazo vencido — peça do kit da preventiva', () => {
  it('sai com o carro e a parada do kit, e leva à fila do Almoxarifado', async () => {
    const [item] = await build().rules.materials(NOW);
    expect(item).toMatchObject({
      key: 'part:pw-kit',
      kind: 'part',
      title: 'Carro 759: peça com prazo vencido',
      detail: 'Óleo de motor 15W40 · prazo era 26/12 (compra em andamento) · kit da preventiva, parada em 30/12',
      vehicleCode: '759',
      href: '/estoque',
    });
  });

  it('preventiva encaixada, já na oficina: diz que está em execução', async () => {
    const [item] = await build({ stop: { status: 'IN_EXECUTION' } }).rules.materials(NOW);
    expect(item!.detail).toBe('Óleo de motor 15W40 · prazo era 26/12 (compra em andamento) · kit da preventiva, preventiva em execução na oficina');
  });

  it('pedido de kit sem parada em aberto não vira pendência', async () => {
    await expect(build({ kitOpen: false }).rules.materials(NOW)).resolves.toEqual([]);
  });
});

describe('Pendência do kit a separar', () => {
  it('abre a fila do Almoxarifado, onde o kit se separa', async () => {
    const [item] = await build().rules.kits(NOW);
    expect(item).toMatchObject({ key: `kit:${SEP_ID}`, kind: 'kit', title: 'Carro 759: separar o kit da preventiva', detail: 'Kit Revisão A · parada em 30/12', href: '/estoque' });
  });

  it('a da preventiva em execução também', async () => {
    const [item] = await build({ stop: { status: 'IN_EXECUTION' } }).rules.kits(NOW);
    expect(item).toMatchObject({ detail: 'Kit Revisão A · preventiva em execução na oficina', href: '/estoque' });
  });
});
