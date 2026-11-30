import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

/**
 * A integração de dados é exclusiva do sistema de gestão da Transppass: uma chave só,
 * guardada aqui apenas como SHA-256 (INTEGRACAO_CHAVE_SHA256), enviada no cabeçalho
 * Authorization: Bearer <chave> (ou X-Api-Key). Opcionalmente, só aceita os IPs de
 * INTEGRACAO_IPS. Sem a variável configurada, a integração fica desligada.
 */
@Injectable()
export class IntegrationKeyGuard implements CanActivate {
  private readonly logger = new Logger('Integracao');

  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const expected = (this.config.get<string>('INTEGRACAO_CHAVE_SHA256') ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new ServiceUnavailableException('Integração desligada neste servidor');

    const auth = req.headers.authorization;
    const header = req.headers['x-api-key'];
    const key = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : typeof header === 'string' ? header.trim() : '';
    if (!key) throw new UnauthorizedException('Envie a chave da integração no cabeçalho Authorization: Bearer <chave>');

    const given = createHash('sha256').update(key).digest();
    if (!timingSafeEqual(given, Buffer.from(expected, 'hex'))) {
      this.logger.warn(`Chave recusada (IP ${req.ip})`);
      throw new UnauthorizedException('Chave da integração inválida');
    }

    const allowed = (this.config.get<string>('INTEGRACAO_IPS') ?? '').split(',').map((ip) => ip.trim()).filter(Boolean);
    if (allowed.length > 0 && !allowed.includes((req.ip ?? '').replace(/^::ffff:/, ''))) {
      this.logger.warn(`IP fora da lista da integração: ${req.ip}`);
      throw new ForbiddenException('Endereço de origem não autorizado para a integração');
    }
    return true;
  }
}
