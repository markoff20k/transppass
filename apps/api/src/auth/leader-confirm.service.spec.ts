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
  hashed ??= argon2.hash('2580', { type: argon2.argon2id });
  const pinHash = await hashed;
  const found = user === null ? null : { id: LEADER, name: 'Carlos Lima', role: UserRole.MANUTENCAO, isActive: true, mustChangePassword: false, passwordHash: 'x', pinHash, ...user };
  const prisma = { user: { findUnique: jest.fn().mockResolvedValue(found), findMany: jest.fn().mockResolvedValue([{ id: LEADER, name: 'Carlos Lima', pinHash: 'h' }, { id: 'sem-pin', name: 'Ana Souza', pinHash: null }]) } };
  const audit = { write: jest.fn().mockResolvedValue(undefined) };
  const svc = new LeaderConfirmService(prisma as never, jwt, { getOrThrow: () => SECRET } as never, audit as never);
  return { svc, prisma, audit };
}

describe('Confirmação com o PIN do Líder', () => {
  it('PIN certo: devolve o token curto, com a finalidade, o papel do Líder e a sessão que pediu', async () => {
    const { svc, audit } = await build();
    const before = Date.now();
    const out = await svc.confirm({ userId: LEADER, pin: '2580' }, SESSION);

    expect(out.user).toEqual({ id: LEADER, name: 'Carlos Lima', hasPin: true });
    const payload = await jwt.verifyAsync(out.token, { secret: SECRET });
    expect(payload).toMatchObject({ sub: LEADER, role: UserRole.MANUTENCAO, purpose: GARAGE_CONFIRM_PURPOSE, by: SESSION });
    expect(payload.exp - payload.iat).toBe(120);
    expect(new Date(out.expiresAt).getTime() - before).toBeGreaterThanOrEqual(119_000);
    expect(new Date(out.expiresAt).getTime() - before).toBeLessThan(125_000);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ actorId: LEADER, action: 'auth.confirm', after: { sessionUserId: SESSION } }));

    // E o token confirma a ação na mesma sessão.
    expect(await svc.verify(out.token, SESSION)).toEqual({ id: LEADER, name: 'Carlos Lima', role: UserRole.MANUTENCAO });
  });

  it('PIN errado: 401 com a mensagem da tela, e a tentativa fica na auditoria', async () => {
    const { svc, audit } = await build();
    const attempt = svc.confirm({ userId: LEADER, pin: '1357' }, SESSION);
    await expect(attempt).rejects.toThrow(UnauthorizedException);
    await expect(attempt).rejects.toThrow('PIN incorreto. Confira e tente novamente.');
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth.confirm.failed', entityId: LEADER }));
  });

  it('quem não é Líder (outro papel, inativo ou inexistente) recebe a mesma resposta do PIN errado', async () => {
    for (const user of [{ role: UserRole.PCM }, { role: UserRole.MECANICO }, { isActive: false }, null]) {
      const { svc } = await build(user);
      await expect(svc.confirm({ userId: LEADER, pin: '2580' }, SESSION)).rejects.toThrow('PIN incorreto. Confira e tente novamente.');
    }
  });

  it('administrador também confirma', async () => {
    const { svc } = await build({ role: UserRole.ADMIN });
    const out = await svc.confirm({ userId: LEADER, pin: '2580' }, SESSION);
    expect(await jwt.verifyAsync(out.token, { secret: SECRET })).toMatchObject({ role: UserRole.ADMIN });
  });

  it('Líder sem PIN cadastrado: 403 dizendo onde cadastrar, sem contar como erro', async () => {
    const { svc } = await build({ pinHash: null });
    const attempt = svc.confirm({ userId: LEADER, pin: '2580' }, SESSION);
    await expect(attempt).rejects.toThrow(ForbiddenException);
    await expect(attempt).rejects.toThrow('Carlos Lima ainda não cadastrou o PIN. Ele cadastra em Minha conta, no item PIN de confirmação.');
  });

  it('somadas as sessões, 15 erros em 30 minutos travam o Líder em todo aparelho', async () => {
    const { svc } = await build();
    for (let i = 0; i < 15; i += 1) {
      await expect(svc.confirm({ userId: LEADER, pin: '1357' }, `sessao-${Math.floor(i / 4)}`)).rejects.toThrow(UnauthorizedException);
    }
    await expect(svc.confirm({ userId: LEADER, pin: '2580' }, 'sessao-nova')).rejects.toMatchObject({ status: 429 });
  });

  it('5 erros em 5 minutos: 429 até a janela passar, mesmo com o PIN certo', async () => {
    const { svc } = await build();
    for (let i = 0; i < 5; i += 1) {
      await expect(svc.confirm({ userId: LEADER, pin: '1357' }, SESSION)).rejects.toThrow(UnauthorizedException);
    }
    const blocked = svc.confirm({ userId: LEADER, pin: '2580' }, SESSION);
    await expect(blocked).rejects.toThrow(HttpException);
    await expect(blocked).rejects.toMatchObject({ status: 429, message: 'Muitas tentativas. Aguarde alguns minutos.' });

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000 + 1000);
    try {
      await expect(svc.confirm({ userId: LEADER, pin: '2580' }, SESSION)).resolves.toMatchObject({ user: { id: LEADER } });
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('o bloqueio é da sessão que errou: outro aparelho confirma o mesmo Líder normalmente', async () => {
    const { svc } = await build();
    for (let i = 0; i < 5; i += 1) {
      await expect(svc.confirm({ userId: LEADER, pin: '1357' }, SESSION)).rejects.toThrow(UnauthorizedException);
    }
    await expect(svc.confirm({ userId: LEADER, pin: '2580' }, SESSION)).rejects.toMatchObject({ status: 429 });
    await expect(svc.confirm({ userId: LEADER, pin: '2580' }, 'outra-sessao')).resolves.toMatchObject({ user: { id: LEADER } });
  });

  it('conta que não existe não entra na contagem: a resposta segue a do PIN errado', async () => {
    const { svc } = await build(null);
    for (let i = 0; i < 8; i += 1) {
      await expect(svc.confirm({ userId: LEADER, pin: '1357' }, SESSION)).rejects.toThrow(UnauthorizedException);
    }
  });

  it('acertar o PIN zera a contagem de erros', async () => {
    const { svc } = await build();
    for (let i = 0; i < 4; i += 1) await expect(svc.confirm({ userId: LEADER, pin: '1357' }, SESSION)).rejects.toThrow(UnauthorizedException);
    await svc.confirm({ userId: LEADER, pin: '2580' }, SESSION);
    for (let i = 0; i < 4; i += 1) await expect(svc.confirm({ userId: LEADER, pin: '1357' }, SESSION)).rejects.toThrow(UnauthorizedException);
    await expect(svc.confirm({ userId: LEADER, pin: '2580' }, SESSION)).resolves.toBeDefined();
  });

  it('lista de Líderes: só ativos da Manutenção e administradores', async () => {
    const { svc, prisma } = await build();
    expect(await svc.leaders()).toEqual([
      { id: LEADER, name: 'Carlos Lima', hasPin: true },
      { id: 'sem-pin', name: 'Ana Souza', hasPin: false },
    ]);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isActive: true, role: { in: [UserRole.MANUTENCAO, UserRole.ADMIN] } } }),
    );
  });
});
