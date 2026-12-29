import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { Prisma, type User } from '@prisma/client';
import {
  canSeeOtherAccounts,
  paginate,
  type AccountActivityOwner,
  type ChangePasswordInput,
  type SetPinInput,
  type CreateUserInput,
  type Paginated,
  type PublicUser,
  type UpdateProfileInput,
  type UpdateUserInput,
  type UserQuery,
  type AccountActivity,
  type AccountActivityCategory,
  type AccountActivityQuery,
  type AccountSummary,
  type UpdatePreferencesInput,
  type UserPreferences,
  userPreferencesSchema,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';

/**
 * RF-36 — perfis e permissões por área, com registro de toda mudança.
 *
 * Não há auto-cadastro: a autenticação é individual (seção 8 do PRD) e o perfil
 * carrega autoridade de processo — só o administrador cria e altera contas, e
 * toda troca de perfil vira registro de auditoria.
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async create(input: CreateUserInput, actorId: string): Promise<PublicUser> {
    const exists = await this.prisma.user.findUnique({ where: { email: input.email } });
    if (exists) throw new ConflictException('Já existe um usuário com este e-mail');

    if (input.registration) {
      const clash = await this.prisma.user.findUnique({
        where: { registration: input.registration },
      });
      if (clash) throw new ConflictException('Já existe um usuário com esta matrícula');
    }

    const user = await this.prisma.user.create({
      data: {
        name: input.name,
        email: input.email,
        registration: input.registration,
        role: input.role,
        garageId: input.garageId,
        passwordHash: await argon2.hash(input.password, { type: argon2.argon2id }),
        mustChangePassword: input.mustChangePassword,
      },
    });

    await this.audit.write({
      actorId,
      action: 'user.create',
      entity: 'User',
      entityId: user.id,
      after: { email: user.email, role: user.role, garageId: user.garageId, mustChangePassword: user.mustChangePassword },
    });

    return toPublicUser(user);
  }

  async update(id: string, input: UpdateUserInput, actorId: string): Promise<PublicUser> {
    const before = await this.prisma.user.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Usuário não encontrado');

    const user = await this.prisma.user.update({
      where: { id },
      data: {
        name: input.name,
        registration: input.registration,
        role: input.role,
        garageId: input.garageId,
        isActive: input.isActive,
        // Senha dada pelo administrador é provisória, salvo pedido explícito.
        ...(input.password
          ? {
              passwordHash: await argon2.hash(input.password, { type: argon2.argon2id }),
              mustChangePassword: input.mustChangePassword ?? true,
            }
          : input.mustChangePassword !== undefined
            ? { mustChangePassword: input.mustChangePassword }
            : {}),
      },
    });

    // Troca de perfil muda a autoridade da pessoa no processo: sempre registrada.
    await this.audit.write({
      actorId,
      action: 'user.update',
      entity: 'User',
      entityId: id,
      before: { role: before.role, isActive: before.isActive, garageId: before.garageId },
      after: {
        role: user.role,
        isActive: user.isActive,
        garageId: user.garageId,
        passwordChanged: Boolean(input.password),
        mustChangePassword: user.mustChangePassword,
      },
    });

    // Senha trocada ou conta desativada derruba as sessões abertas na hora.
    if (input.password || input.isActive === false) {
      await this.prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    return toPublicUser(user);
  }

  async findPublic(id: string): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    return toPublicUser(user);
  }

  /** O que a própria pessoa muda na conta: nome, telefone e foto. */
  async updateProfile(id: string, input: UpdateProfileInput): Promise<PublicUser> {
    const user = await this.prisma.user.update({
      where: { id },
      data: {
        name: input.name,
        phone: input.phone ?? null,
        ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
      },
    });
    await this.audit.write({
      actorId: id,
      action: 'user.profile',
      entity: 'User',
      entityId: id,
      after: { name: user.name, phone: user.phone, hasAvatar: Boolean(user.avatarUrl) },
    });
    return toPublicUser(user);
  }

  /** Preferências da própria pessoa: o que vier substitui só as chaves enviadas. */
  async updatePreferences(id: string, input: UpdatePreferencesInput, meta: { ip?: string; userAgent?: string } = {}): Promise<PublicUser> {
    const current = await this.prisma.user.findUnique({ where: { id }, select: { preferences: true } });
    if (!current) throw new NotFoundException('Usuário não encontrado');
    const next = userPreferencesSchema.parse({ ...parsePreferences(current.preferences), ...input });
    // O saco de chaves de interface (ui) é JSON livre: o Prisma só aceita como InputJsonValue.
    const user = await this.prisma.user.update({ where: { id }, data: { preferences: next as unknown as Prisma.InputJsonObject } });
    await this.audit.write({
      actorId: id,
      action: 'user.preferences',
      entity: 'User',
      entityId: id,
      after: input,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return toPublicUser(user);
  }

  /** Números da própria conta para o resumo do perfil. */
  async summary(id: string): Promise<AccountSummary> {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const [user, actionsThisMonth, eventsThisMonth, lastLogin, activeSessions] = await Promise.all([
      this.prisma.user.findUnique({ where: { id }, select: { createdAt: true } }),
      this.prisma.auditLog.count({ where: { actorId: id, createdAt: { gte: monthStart }, NOT: { action: { startsWith: 'auth.' } } } }),
      this.prisma.failureEvent.count({ where: { reportedById: id, reportedAt: { gte: monthStart } } }),
      this.prisma.auditLog.findFirst({ where: { actorId: id, action: 'auth.login' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      this.prisma.refreshToken.count({ where: { userId: id, revokedAt: null, expiresAt: { gt: now } } }),
    ]);
    if (!user) throw new NotFoundException('Usuário não encontrado');
    return {
      actionsThisMonth,
      eventsThisMonth,
      lastLoginAt: lastLogin?.createdAt.toISOString() ?? null,
      activeSessions,
      memberSince: user.createdAt.toISOString(),
    };
  }

  /** Só a conta de auditoria passa: os demais recebem 403, seja qual for o perfil. */
  private async assertAuditor(callerId: string): Promise<void> {
    const caller = await this.prisma.user.findUnique({ where: { id: callerId }, select: { email: true, isActive: true } });
    if (!caller?.isActive || !canSeeOtherAccounts(caller.email)) {
      throw new ForbiddenException('Esta conta vê só as próprias atividades');
    }
  }

  /** As contas que a conta de auditoria pode escolher nas atividades, por nome; as inativas entram. */
  async activityOwners(callerId: string): Promise<AccountActivityOwner[]> {
    await this.assertAuditor(callerId);
    const users = await this.prisma.user.findMany({
      orderBy: { name: 'asc' },
      select: { id: true, name: true, email: true, role: true, isActive: true },
    });
    return users.map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role as AccountActivityOwner['role'], active: u.isActive }));
  }

  /**
   * A trilha de auditoria de uma conta: o que a pessoa fez e o que fizeram na conta dela.
   * Cada um vê a própria; outra conta (query.userId) só a conta de auditoria.
   */
  async activity(callerId: string, query: AccountActivityQuery): Promise<AccountActivity[]> {
    const id = query.userId ?? callerId;
    if (id !== callerId) {
      await this.assertAuditor(callerId);
      const target = await this.prisma.user.findUnique({ where: { id }, select: { id: true } });
      if (!target) throw new NotFoundException('Usuário não encontrado');
    }
    const rows = await this.prisma.auditLog.findMany({
      where: { OR: [{ actorId: id }, { entity: 'User', entityId: id }] },
      orderBy: { createdAt: 'desc' },
      take: query.category ? 400 : query.limit,
      select: { id: true, action: true, entity: true, entityId: true, after: true, reason: true, ip: true, userAgent: true, createdAt: true },
    });
    const mapped = rows.map((r) => ({
      id: r.id,
      action: r.action,
      category: activityCategory(r.action),
      entity: r.entity,
      entityId: r.entityId,
      detail: activityDetail(r.after, r.reason),
      ip: r.ip,
      userAgent: r.userAgent,
      createdAt: r.createdAt.toISOString(),
    }));
    return (query.category ? mapped.filter((m) => m.category === query.category) : mapped).slice(0, query.limit);
  }

  /** Troca de senha pela própria pessoa: exige a atual e derruba as outras sessões. */
  async changePassword(id: string, input: ChangePasswordInput): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (!(await argon2.verify(user.passwordHash, input.currentPassword))) {
      throw new BadRequestException('Senha atual incorreta');
    }
    if (input.currentPassword === input.newPassword) {
      throw new BadRequestException('A nova senha precisa ser diferente da atual');
    }
    await this.prisma.user.update({
      where: { id },
      data: { passwordHash: await argon2.hash(input.newPassword, { type: argon2.argon2id }), mustChangePassword: false },
    });
    await this.prisma.refreshToken.updateMany({
      where: { userId: id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.audit.write({ actorId: id, action: user.mustChangePassword ? 'user.first-access' : 'user.password', entity: 'User', entityId: id });
  }

  /**
   * Cadastrar ou trocar o próprio PIN de confirmação. Pede a senha atual, como a troca de senha:
   * o PIN assina ações no nome da pessoa (Garagem, abastecimento).
   */
  async setPin(id: string, input: SetPinInput): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (!(await argon2.verify(user.passwordHash, input.currentPassword))) {
      throw new BadRequestException('Senha atual incorreta');
    }
    const updated = await this.prisma.user.update({
      where: { id },
      data: { pinHash: await argon2.hash(input.pin, { type: argon2.argon2id }), pinSetAt: new Date() },
    });
    // PIN novo: as chaves do aplicativo de abastecimento cifradas com o PIN antigo deixam de valer.
    await this.prisma.fuelDeviceKey.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.write({ actorId: id, action: user.pinHash ? 'user.pin' : 'user.pin.first', entity: 'User', entityId: id });
    return toPublicUser(updated);
  }

  /** O administrador zera o PIN de alguém (esqueceu ou vazou): a pessoa cadastra outro em Meu perfil. */
  async resetPin(id: string, actorId: string): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    const updated = await this.prisma.user.update({ where: { id }, data: { pinHash: null, pinSetAt: null } });
    await this.prisma.fuelDeviceKey.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.write({ actorId, action: 'user.pin.reset', entity: 'User', entityId: id });
    return toPublicUser(updated);
  }

  async list(query: UserQuery): Promise<Paginated<PublicUser>> {
    const where: Prisma.UserWhereInput = {
      ...(query.onlyActive ? { isActive: true } : {}),
      ...(query.role ? { role: query.role } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' as const } },
              { email: { contains: query.search, mode: 'insensitive' as const } },
              { registration: { contains: query.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        orderBy: { name: 'asc' },
      }),
      this.prisma.user.count({ where }),
    ]);

    return paginate(rows.map(toPublicUser), total, { page: query.page, perPage: query.perPage });
  }
}

/** Categoria de cada ação da trilha, para a aba de atividades da conta. */
/** O que identifica o registro para quem lê a trilha: código, prefixo ou nome gravados em `after`, mais o motivo. */
export function activityDetail(after: unknown, reason: string | null): string | null {
  const a = (after && typeof after === 'object' ? after : {}) as Record<string, unknown>;
  const pick = ['code', 'vehicleCode', 'name', 'title', 'version', 'description'].map((k) => a[k]).find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  const ref = pick ? pick.trim().slice(0, 60) : null;
  return [ref, reason?.trim() || null].filter(Boolean).join(' · ') || null;
}

export function activityCategory(action: string): AccountActivityCategory {
  if (action.startsWith('auth.') || action === 'user.password' || action === 'user.first-access' || action === 'user.password-reset' || action === 'user.reset-link') return 'security';
  if (action === 'user.profile') return 'profile';
  if (action === 'user.preferences') return 'preferences';
  return 'system';
}

function parsePreferences(raw: unknown): UserPreferences {
  const parsed = userPreferencesSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : userPreferencesSchema.parse({});
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    registration: user.registration,
    garageId: user.garageId,
    phone: user.phone,
    avatarUrl: user.avatarUrl,
    preferences: parsePreferences(user.preferences),
    isActive: user.isActive,
    mustChangePassword: user.mustChangePassword,
    hasPin: !!user.pinHash,
    pinSetAt: user.pinSetAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
  };
}
