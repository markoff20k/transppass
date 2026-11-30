import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { NotificationInbox, PushConfig, UserRole } from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { NotificationsService } from '../common/notifications.service';
import { PushService } from '../common/push.service';

const inboxQuerySchema = z.object({ onlyUnread: z.preprocess((v) => v === 'true' || v === true, z.boolean()) });
const subscribeSchema = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});
const unsubscribeSchema = z.object({ endpoint: z.string().url().max(1000) });

/** RN-16 — a caixa de cada usuario: o que e dele mais o que e do perfil dele, cada leitura so dele. */
@ApiTags('notificacoes')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly push: PushService,
  ) {}

  @Get()
  inbox(
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: UserRole,
    @Query(new ZodValidationPipe(inboxQuerySchema)) query: z.infer<typeof inboxQuerySchema>,
  ): Promise<NotificationInbox> {
    return this.notifications.inbox(userId, role, query.onlyUnread);
  }

  @Post('read-all')
  @HttpCode(200)
  markAllRead(@CurrentUser('sub') userId: string, @CurrentUser('role') role: UserRole) {
    return this.notifications.markAllRead(userId, role);
  }

  @Post(':id/read')
  @HttpCode(200)
  markRead(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') userId: string, @CurrentUser('role') role: UserRole) {
    return this.notifications.markRead(id, userId, role);
  }

  /** Aviso no celular: a chave pública do servidor (null quando não está configurado). */
  @Get('push')
  pushConfig(): PushConfig {
    return { publicKey: this.push.publicKey };
  }

  @Post('push/subscribe')
  @HttpCode(200)
  subscribe(
    @CurrentUser('sub') userId: string,
    @Body(new ZodValidationPipe(subscribeSchema)) body: z.infer<typeof subscribeSchema>,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.push.subscribe(userId, body, userAgent ?? null);
  }

  @Post('push/unsubscribe')
  @HttpCode(200)
  unsubscribe(@CurrentUser('sub') userId: string, @Body(new ZodValidationPipe(unsubscribeSchema)) body: z.infer<typeof unsubscribeSchema>) {
    return this.push.unsubscribe(userId, body.endpoint);
  }
}
