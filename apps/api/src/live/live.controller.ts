import { Controller, Get, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { UserRole } from '@app/shared';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { LiveService } from './live.service';

@ApiTags('live')
@ApiBearerAuth()
@Controller('live')
export class LiveController {
  constructor(private readonly live: LiveService) {}

  /**
   * Avisos ao vivo em Server-Sent Events: uma linha por gravação feita por qualquer
   * pessoa, e os avisos do sininho endereçados a quem está conectado (a pessoa ou o time).
   */
  @Get()
  @SkipThrottle()
  @ApiOperation({ summary: 'Avisos de gravação e do sininho para as telas abertas (SSE)' })
  stream(@CurrentUser('sub') userId: string, @CurrentUser('role') role: UserRole, @Res() res: Response): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // nginx: não guardar o stream para entregar de uma vez.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(': conectado\n\n');
    const write = (data: unknown) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const changes = this.live.stream.subscribe(write);
    const notifications = this.live.notifications.subscribe((d) => {
      if ((d.userId && d.userId === userId) || (!d.userId && d.role === role)) write(d.payload);
    });
    // Mantém a conexão viva atrás dos proxies (o nginx corta em 60 s sem tráfego).
    const keepAlive = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 20_000);
    res.on('close', () => {
      clearInterval(keepAlive);
      changes.unsubscribe();
      notifications.unsubscribe();
    });
  }
}
