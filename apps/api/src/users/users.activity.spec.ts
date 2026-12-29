import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ACCOUNT_AUDITOR_EMAIL, canSeeOtherAccounts } from '@app/shared';
import { UsersService } from './users.service';

const AUDITOR = '11111111-1111-4111-8111-111111111111';
const ADMIN_2 = '22222222-2222-4222-8222-222222222222';
const LEADER = '33333333-3333-4333-8333-333333333333';

const people: Record<string, { id: string; name: string; email: string; role: string; isActive: boolean }> = {
  [AUDITOR]: { id: AUDITOR, name: 'Administrador', email: ACCOUNT_AUDITOR_EMAIL, role: 'ADMIN', isActive: true },
  [ADMIN_2]: { id: ADMIN_2, name: 'Outro administrador', email: 'outro@transppass.com.br', role: 'ADMIN', isActive: true },
  [LEADER]: { id: LEADER, name: 'Líder', email: 'lider@transppass.com.br', role: 'LEADER', isActive: false },
};

function build() {
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => people[where.id] ?? null),
      findMany: jest.fn(async () => Object.values(people)),
    },
    auditLog: { findMany: jest.fn(async () => []) },
  };
  return { prisma, service: new UsersService(prisma as never, {} as never) };
}

/** Atividades de outra conta: só a conta de auditoria, nunca o perfil de administrador em geral. */
describe('atividades de outras contas', () => {
  it('a conta de auditoria é reconhecida pelo e-mail, sem diferença de caixa', () => {
    expect(canSeeOtherAccounts('Admin@Transppass.local ')).toBe(true);
    expect(canSeeOtherAccounts('outro@transppass.com.br')).toBe(false);
    expect(canSeeOtherAccounts(null)).toBe(false);
  });

  it('cada um vê as próprias atividades sem checagem extra', async () => {
    const { prisma, service } = build();
    await service.activity(LEADER, { limit: 60 });
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { OR: [{ actorId: LEADER }, { entity: 'User', entityId: LEADER }] } }),
    );
  });

  it('a conta de auditoria vê as atividades de outra conta', async () => {
    const { prisma, service } = build();
    await service.activity(AUDITOR, { limit: 60, userId: LEADER });
    expect(prisma.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { OR: [{ actorId: LEADER }, { entity: 'User', entityId: LEADER }] } }),
    );
  });

  it('outro administrador não vê as atividades de outra conta', async () => {
    const { prisma, service } = build();
    await expect(service.activity(ADMIN_2, { limit: 60, userId: LEADER })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('conta que não existe volta 404 para a conta de auditoria', async () => {
    const { service } = build();
    await expect(service.activity(AUDITOR, { limit: 60, userId: '99999999-9999-4999-8999-999999999999' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a lista de contas só sai para a conta de auditoria, com as inativas', async () => {
    const { service } = build();
    const list = await service.activityOwners(AUDITOR);
    expect(list.map((u) => u.id)).toEqual([AUDITOR, ADMIN_2, LEADER]);
    expect(list.find((u) => u.id === LEADER)?.active).toBe(false);
    await expect(service.activityOwners(ADMIN_2)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
