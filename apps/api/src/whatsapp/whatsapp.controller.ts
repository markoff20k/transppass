import { Controller, ForbiddenException, Get, Header, HttpCode, Inject, Logger, NotFoundException, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { WHATSAPP_CONFIG, type WhatsappConfig } from './whatsapp.config';
import { isSignatureValid, safeEqual, type RawBodyRequest } from './whatsapp-signature';
import { WhatsappService } from './whatsapp.service';

/**
 * O webhook da Cloud API do WhatsApp. Rota aberta (quem chama é a Meta, sem sessão): o GET é o
 * aperto de mão da configuração, protegido pelo texto de verificação; o POST traz as mensagens,
 * e só é aceito com a assinatura X-Hub-Signature-256 calculada com o segredo do aplicativo sobre
 * o corpo cru. Com o canal desligado (variáveis ausentes), as duas rotas respondem 404.
 *
 * Fora da cota por IP: todos os avisos chegam dos mesmos endereços da Meta, e um 429 faria a
 * Meta reentregar. O que barra pedido de fora é a assinatura.
 */
@ApiExcludeController()
@Public()
@SkipThrottle()
@Controller('whatsapp/webhook')
export class WhatsappController {
  private readonly log = new Logger('WhatsApp');

  constructor(
    @Inject(WHATSAPP_CONFIG) private readonly config: WhatsappConfig | null,
    private readonly whatsapp: WhatsappService,
  ) {}

  @Get()
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @Header('X-Content-Type-Options', 'nosniff')
  verify(@Query() query: Record<string, unknown>): string {
    const cfg = this.requireConfig();
    const mode = query['hub.mode'];
    const token = query['hub.verify_token'];
    const challenge = query['hub.challenge'];
    if (mode !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string' || !safeEqual(token, cfg.verifyToken)) {
      throw new ForbiddenException('Verificação recusada');
    }
    return challenge;
  }

  @Post()
  @HttpCode(200)
  @Header('Content-Type', 'text/plain; charset=utf-8')
  receive(@Req() req: Request & RawBodyRequest): string {
    const cfg = this.requireConfig();
    if (!isSignatureValid(req.rawBody, req.headers['x-hub-signature-256'], cfg.appSecret)) {
      throw new UnauthorizedException('Assinatura inválida');
    }
    // A Meta reentrega o aviso que demora: responde já e trata a mensagem em seguida.
    void this.whatsapp.handleWebhook(req.body).catch((err: unknown) => {
      this.log.error(`falha ao tratar o aviso: ${err instanceof Error ? err.message.slice(0, 200) : 'erro'}`);
    });
    return 'EVENT_RECEIVED';
  }

  private requireConfig(): WhatsappConfig {
    if (!this.config) throw new NotFoundException('Canal desligado');
    return this.config;
  }
}
