import 'reflect-metadata';
import { ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { UserRole } from '@prisma/client';
import { GARAGE_CONFIRM_PURPOSE } from '@app/shared';
import { LeaderConfirmService } from './leader-confirm.service';

const SECRET = 'segredo-de-teste';
const LEADER = '11111111-1111-4111-8111-111111111111';
const SESSION = '99999999-9999-4999-8999-999999999999';
const jwt = new JwtService({});

type Row = Record<string, unknown>;

// O argon2 é lento de propósito (cada verificação leva centenas de ms): o hash sai uma vez só
// e os testes com várias tentativas ganham folga de tempo.
jest.setTimeout(30_000);
let hashed: Promise<string> | null = null;

async function build(user: Row | null = {}) {
  hashed ??= argon2.hash('senha-do-lider', { type: argon2.argon2id });
  const passwordHash = await hashed;
  const found = user === null ? null : { id: LEADER, name: 'Carlos Lima', role: UserRole.MANUTENCAO, isActive: true, mustChangePassword: false, passwordHash, ...user };
  const prisma = { user: { findUnique: jest.fn().mockResolvedValue(found), findMany: jest.fn().mockResolvedValue([{ id: LEADER, name: 'Carlos Lima' }]) } };
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const svc = new LeaderConfirmService(prisma as never, jwt, { getOrThrow: () => SECRET } as never, audit as never);
  return { svc, prisma, audit };
}

describe('Confirmação com a senha do Líder', () => {
  it('senha certa: devolve o token curto, com a finalidade, o papel do Líder e a sessão que pediu', async () => {
    const { svc, audit } = await build();
    const before = Date.now();
    const out = await svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION);

    expect(out.user).toEqual({ id: LEADER, name: 'Carlos Lima' });
    const payload = await jwt.verifyAsync(out.token, { secret: SECRET });
    expect(payload).toMatchObject({ sub: LEADER, role: UserRole.MANUTENCAO, purpose: GARAGE_CONFIRM_PURPOSE, by: SESSION });
    expect(payload.exp - payload.iat).toBe(120);
    expect(new Date(out.expiresAt).getTime() - before).toBeGreaterThanOrEqual(119_000);
    expect(new Date(out.expiresAt).getTime() - before).toBeLessThan(125_000);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ actorId: LEADER, action: 'auth.confirm', after: { sessionUserId: SESSION } }));

    // E o token confirma a ação na mesma sessão.
    expect(await svc.verify(out.token, SESSION)).toEqual({ id: LEADER, name: 'Carlos Lima', role: UserRole.MANUTENCAO });
  });

  it('senha errada: 401 com a mensagem da tela, e a tentativa fica na auditoria', async () => {
    const { svc, audit } = await build();
    const attempt = svc.confirm({ userId: LEADER, password: 'errada' }, SESSION);
    await expect(attempt).rejects.toThrow(UnauthorizedException);
    await expect(attempt).rejects.toThrow('Senha incorreta. Confira e tente de novo.');
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth.confirm.failed', entityId: LEADER }));
  });

  it('quem não é Líder (outro papel, inativo ou inexistente) recebe a mesma resposta da senha errada', async () => {
    for (const user of [{ role: UserRole.PCM }, { role: UserRole.MECANICO }, { isActive: false }, null]) {
      const { svc } = await build(user);
      await expect(svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION)).rejects.toThrow('Senha incorreta. Confira e tente de novo.');
    }
  });

  it('administrador também confirma', async () => {
    const { svc } = await build({ role: UserRole.ADMIN });
    const out = await svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION);
    expect(await jwt.verifyAsync(out.token, { secret: SECRET })).toMatchObject({ role: UserRole.ADMIN });
  });

  it('senha provisória não confirma: o Líder troca a senha antes', async () => {
    const { svc } = await build({ mustChangePassword: true });
    await expect(svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION)).rejects.toThrow(ForbiddenException);
  });

  it('5 erros em 5 minutos: 429 até a janela passar, mesmo com a senha certa', async () => {
    const { svc } = await build();
    for (let i = 0; i < 5; i += 1) {
      await expect(svc.confirm({ userId: LEADER, password: 'errada' }, SESSION)).rejects.toThrow(UnauthorizedException);
    }
    const blocked = svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION);
    await expect(blocked).rejects.toThrow(HttpException);
    await expect(blocked).rejects.toMatchObject({ status: 429, message: 'Muitas tentativas. Aguarde alguns minutos.' });

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000 + 1000);
    try {
      await expect(svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION)).resolves.toMatchObject({ user: { id: LEADER } });
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('o bloqueio é da sessão que errou: outro aparelho confirma o mesmo Líder normalmente', async () => {
    const { svc } = await build();
    for (let i = 0; i < 5; i += 1) {
      await expect(svc.confirm({ userId: LEADER, password: 'errada' }, SESSION)).rejects.toThrow(UnauthorizedException);
    }
    await expect(svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION)).rejects.toMatchObject({ status: 429 });
    await expect(svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, 'outra-sessao')).resolves.toMatchObject({ user: { id: LEADER } });
  });

  it('conta que não existe não entra na contagem: a resposta segue a da senha errada', async () => {
    const { svc } = await build(null);
    for (let i = 0; i < 8; i += 1) {
      await expect(svc.confirm({ userId: LEADER, password: 'errada' }, SESSION)).rejects.toThrow(UnauthorizedException);
    }
  });

  it('acertar a senha zera a contagem de erros', async () => {
    const { svc } = await build();
    for (let i = 0; i < 4; i += 1) await expect(svc.confirm({ userId: LEADER, password: 'errada' }, SESSION)).rejects.toThrow(UnauthorizedException);
    await svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION);
    for (let i = 0; i < 4; i += 1) await expect(svc.confirm({ userId: LEADER, password: 'errada' }, SESSION)).rejects.toThrow(UnauthorizedException);
    await expect(svc.confirm({ userId: LEADER, password: 'senha-do-lider' }, SESSION)).resolves.toBeDefined();
  });

  it('lista de Líderes: só ativos da Manutenção e administradores', async () => {
    const { svc, prisma } = await build();
    expect(await svc.leaders()).toEqual([{ id: LEADER, name: 'Carlos Lima' }]);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isActive: true, role: { in: [UserRole.MANUTENCAO, UserRole.ADMIN] } } }),
    );
  });
});
