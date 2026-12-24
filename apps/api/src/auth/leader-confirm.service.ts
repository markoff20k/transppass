import { ForbiddenException, HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { UserRole } from '@prisma/client';
import {
  GARAGE_CONFIRM_PURPOSE,
  GARAGE_CONFIRM_TTL_SECONDS,
  type ConfirmLeaderInput,
  type ConfirmLeaderResponse,
  type GarageConfirmPayload,
  type GarageLeader,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';

/** Quem confirma as ações da Garagem: a Manutenção e o administrador. Na tela, "Líder". */
const LEADER_ROLES: UserRole[] = [UserRole.MANUTENCAO, UserRole.ADMIN];

/**
 * Limite de PIN errado: 5 em 5 minutos, contado em memória por sessão e Líder. Contar só pelo
 * Líder deixaria qualquer sessão travar a confirmação dele em todos os aparelhos.
 */
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 5 * 60_000;
/**
 * O PIN tem poucas combinações: somadas as sessões, 15 erros em 30 minutos travam o Líder em
 * todos os aparelhos até a janela passar (a tentativa espalhada por várias sessões para aqui).
 */
const MAX_LEADER_FAILURES = 15;
const LEADER_WINDOW_MS = 30 * 60_000;

/** O Líder que confirmou a ação: é ele o autor gravado, não o dono da sessão. */
export interface ConfirmedLeader {
  id: string;
  name: string;
  role: UserRole;
}

interface SessionMeta {
  userAgent?: string;
  ip?: string;
}

/**
 * Confirmação por PIN do Líder (decisão de 19/12/2026; antes era a senha do login).
 *
 * A tela da Garagem fica aberta num aparelho da oficina, com a sessão de quem a abriu. Cada
 * ação pede o PIN do Líder e o troca por um token curto, que vai no corpo da ação. O token
 * leva a finalidade (`purpose`), então não serve como token de acesso, e a sessão que o pediu
 * (`by`), então não serve em outro aparelho.
 */
@Injectable()
export class LeaderConfirmService {
  /** Horários dos PINs errados recentes, por sessão + Líder e por Líder. */
  private readonly failures = new Map<string, number[]>();
  private readonly leaderFailures = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  /** Usuários ativos que podem confirmar, para o seletor "Líder: fulano". */
  async leaders(): Promise<GarageLeader[]> {
    const rows = await this.prisma.user.findMany({
      where: { isActive: true, role: { in: LEADER_ROLES } },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, pinHash: true },
    });
    return rows.map((r) => ({ id: r.id, name: r.name, hasPin: !!r.pinHash }));
  }

  async confirm(input: ConfirmLeaderInput, sessionUserId: string, meta: SessionMeta = {}): Promise<ConfirmLeaderResponse> {
    const now = Date.now();
    const key = `${sessionUserId}:${input.userId}`;
    if (this.recentFailures(key, now).length >= MAX_FAILURES || this.recentLeaderFailures(input.userId, now).length >= MAX_LEADER_FAILURES) {
      throw new HttpException({ code: 'CONFIRM_TOO_MANY_ATTEMPTS', message: 'Muitas tentativas. Aguarde alguns minutos.' }, HttpStatus.TOO_MANY_REQUESTS);
    }

    const user = await this.prisma.user.findUnique({ where: { id: input.userId } });
    const isLeader = !!user && user.isActive && LEADER_ROLES.includes(user.role);

    // Líder sem PIN cadastrado: diz o caminho (o nome dele já está na lista da tela, não há o que esconder).
    if (isLeader && !user.pinHash) {
      throw new ForbiddenException({
        code: 'CONFIRM_PIN_NOT_SET',
        message: `${user.name} ainda não cadastrou o PIN. Ele cadastra em Minha conta, no item PIN de confirmação.`,
      });
    }

    // Mensagem única de propósito: não revela se a conta existe ou se é de Líder.
    if (!isLeader || !user.pinHash || !(await argon2.verify(user.pinHash, input.pin))) {
      // Conta que não existe ou não é de Líder não ocupa memória: não há o que proteger nela.
      if (isLeader) {
        this.forgetExpired(now);
        this.failures.set(key, [...this.recentFailures(key, now), now]);
        this.leaderFailures.set(input.userId, [...this.recentLeaderFailures(input.userId, now), now]);
      }
      await this.audit.write({
        actorId: isLeader ? user.id : undefined,
        action: 'auth.confirm.failed',
        entity: 'User',
        entityId: input.userId,
        after: { sessionUserId },
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException({ code: 'CONFIRM_WRONG_PIN', message: 'PIN incorreto. Confira e tente novamente.' });
    }

    this.failures.delete(key);

    const payload: GarageConfirmPayload = { sub: user.id, role: user.role, purpose: GARAGE_CONFIRM_PURPOSE, by: sessionUserId };
    const token = await this.jwt.signAsync(payload, {
      secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
      expiresIn: GARAGE_CONFIRM_TTL_SECONDS,
    });

    await this.audit.write({
      actorId: user.id,
      action: 'auth.confirm',
      entity: 'User',
      entityId: user.id,
      after: { sessionUserId },
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return {
      token,
      expiresAt: new Date(now + GARAGE_CONFIRM_TTL_SECONDS * 1000).toISOString(),
      user: { id: user.id, name: user.name, hasPin: true },
    };
  }

  /**
   * Valida o token de confirmação (assinatura, validade, finalidade e sessão) e devolve o
   * Líder, relido do banco: quem foi desativado ou trocou de papel no meio não confirma.
   */
  async verify(token: string, sessionUserId: string): Promise<ConfirmedLeader> {
    const invalid = () =>
      new UnauthorizedException({ code: 'CONFIRM_INVALID', message: 'A confirmação expirou. Digite o PIN do Líder de novo.' });

    let payload: Partial<GarageConfirmPayload>;
    try {
      payload = await this.jwt.verifyAsync<GarageConfirmPayload>(token, {
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
      });
    } catch {
      throw invalid();
    }
    if (payload.purpose !== GARAGE_CONFIRM_PURPOSE || !payload.sub || payload.by !== sessionUserId) throw invalid();

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, name: true, role: true, isActive: true },
    });
    if (!user?.isActive || !LEADER_ROLES.includes(user.role)) throw invalid();

    return { id: user.id, name: user.name, role: user.role };
  }

  private recentFailures(key: string, now: number): number[] {
    return (this.failures.get(key) ?? []).filter((at) => now - at < FAILURE_WINDOW_MS);
  }

  private recentLeaderFailures(id: string, now: number): number[] {
    return (this.leaderFailures.get(id) ?? []).filter((at) => now - at < LEADER_WINDOW_MS);
  }

  /** Tira do mapa quem não errou dentro da janela, para ele não crescer sem limite. */
  private forgetExpired(now: number): void {
    for (const [key, times] of this.failures) {
      if (!times.some((at) => now - at < FAILURE_WINDOW_MS)) this.failures.delete(key);
    }
    for (const [key, times] of this.leaderFailures) {
      if (!times.some((at) => now - at < LEADER_WINDOW_MS)) this.leaderFailures.delete(key);
    }
  }
}
