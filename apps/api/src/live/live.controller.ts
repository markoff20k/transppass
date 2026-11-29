import { Controller, Get, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { LiveService } from './live.service';

@ApiTags('live')
@ApiBearerAuth()
@Controller('live')
export class LiveController {
  constructor(private readonly live: LiveService) {}

  /** Avisos ao vivo em Server-Sent Events: uma linha por gravação feita por qualquer pessoa. */
  @Get()
  @SkipThrottle()
  @ApiOperation({ summary: 'Avisos de gravação para as telas abertas atualizarem na hora (SSE)' })
  stream(@Res() res: Response): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // nginx: não guardar o stream para entregar de uma vez.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(': conectado\n\n');
    const sub = this.live.stream.subscribe((change) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(change)}\n\n`);
    });
    // Mantém a conexão viva atrás dos proxies (o nginx corta em 60 s sem tráfego).
    const keepAlive = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 20_000);
    res.on('close', () => {
      clearInterval(keepAlive);
      sub.unsubscribe();
    });
  }
}
