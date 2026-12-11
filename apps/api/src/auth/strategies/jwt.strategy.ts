import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { JwtAccessPayload } from '@app/shared';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.getOrThrow<string>('JWT_ACCESS_SECRET'),
    });
  }

  /** Revalida no banco para que usuários desativados percam acesso na hora. */
  async validate(payload: JwtAccessPayload & { purpose?: string }): Promise<JwtAccessPayload> {
    // O token de confirmação da Garagem usa o mesmo segredo, mas não abre sessão.
    if (payload.purpose) throw new UnauthorizedException('Sessão inválida');

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true, isActive: true, mustChangePassword: true },
    });

    if (!user?.isActive) {
      throw new UnauthorizedException('Sessão inválida');
    }

    return { sub: user.id, email: user.email, role: user.role, mustChangePassword: user.mustChangePassword };
  }
}
