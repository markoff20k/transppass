import { Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { z } from 'zod';
import type { PendingInbox, ResponseTimes } from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { NotificationsService } from '../common/notifications.service';
import { PendingService } from './pending.service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rangeSchema = z.object({ de: day, ate: day }).refine((q) => q.de <= q.ate, { message: 'período invertido', path: ['ate'] });

@ApiTags('pendencias')
@ApiBearerAuth()
@Controller('pendencias')
export class PendingController {
  constructor(
    private readonly pending: PendingService,
    private readonly notifications: NotificationsService,
  ) {}

  /** O que está esperando o time da pessoa (e ela mesma) agora. */
  @Get()
  inbox(@CurrentUser('sub') userId: string, @CurrentUser('role') role: UserRole): Promise<PendingInbox> {
    return this.pending.inbox(userId, role);
  }

  /** "Marcar todas como vistas": as esperas que a pessoa vê agora saem do número do sino. */
  @Post('visto')
  @HttpCode(200)
  async seenAll(@CurrentUser('sub') userId: string, @CurrentUser('role') role: UserRole): Promise<{ marked: number }> {
    const fresh = (await this.pending.inbox(userId, role)).items.filter((p) => !p.seen);
    for (const p of fresh) await this.notifications.markPendingSeen(p.id, userId, role);
    return { marked: fresh.length };
  }

  /** "Já vi": a espera continua aberta até se resolver; só os avisos dela ficam lidos para a pessoa. */
  @Post(':id/visto')
  @HttpCode(200)
  async seen(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') userId: string, @CurrentUser('role') role: UserRole): Promise<void> {
    if (!(await this.pending.canSee(id, userId, role))) throw new NotFoundException('Pendência não encontrada.');
    await this.notifications.markPendingSeen(id, userId, role);
  }

  /** Tempo de resposta por time e por tipo; o período é em dias de Brasília, fim incluído. */
  @Get('tempo-de-resposta')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.GESTAO, UserRole.MANUTENCAO)
  responseTimes(@Query(new ZodValidationPipe(rangeSchema)) q: z.infer<typeof rangeSchema>): Promise<ResponseTimes> {
    const from = new Date(`${q.de}T00:00:00-03:00`);
    const to = new Date(new Date(`${q.ate}T00:00:00-03:00`).getTime() + 86_400_000);
    return this.pending.responseTimes(from, to);
  }
}
