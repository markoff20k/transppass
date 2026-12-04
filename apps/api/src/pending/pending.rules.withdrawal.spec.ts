import 'reflect-metadata';
import { PendingRules } from './pending.rules';
import { PENDING_CATALOG } from './pending.catalog';

const WO_ID = '44444444-4444-4444-8444-444444444444';

/** Só a parte de material: o pedido "a retirar" de uma OS em aberto. */
function build(request: Record<string, unknown>) {
  const prisma = {
    materialRequest: { findMany: jest.fn().mockResolvedValue([request]) },
    partWaiting: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const rules = new PendingRules(prisma as never, {} as never, {} as never);
  return (rules as unknown as { materials(now: Date): Promise<Array<Record<string, unknown>>> }).materials(new Date());
}

const base = {
  id: 'mr-1',
  status: 'REQUESTED',
  quantity: 2,
  requestedAt: new Date('2026-12-02T10:00:00.000Z'),
  separatedAt: null,
  material: { code: 'FIL-AR-01', description: 'Filtro de ar motor', unit: 'un' },
  workOrder: { id: WO_ID, code: 'OS-2026-000041', vehicle: { code: '10002' } },
};

describe('Pendência do recebimento a confirmar', () => {
  it('vai para quem pediu (Manutenção), escala ao PCM e abre a OS', async () => {
    const [item] = await build({ ...base, blocksTask: false });
    expect(item).toMatchObject({
      kind: 'withdrawal',
      title: 'Carro 10002: confirmar recebimento de Filtro de ar motor',
      href: `/os/${WO_ID}`,
    });
    expect(PENDING_CATALOG.withdrawal.teams[0]).toBe('MANUTENCAO');
    expect(PENDING_CATALOG.withdrawal.teams).toContain('MECANICO');
    expect(PENDING_CATALOG.withdrawal.teams).not.toContain('ESTOQUE');
    expect(PENDING_CATALOG.withdrawal.escalateTo).toEqual(['PCM']);
  });

  it('o pedido que segura o serviço segue com o almoxarifado', async () => {
    const [item] = await build({ ...base, blocksTask: true });
    expect(item).toMatchObject({ kind: 'material', href: '/estoque' });
  });
});
