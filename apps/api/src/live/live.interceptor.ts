import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { Observable, tap } from 'rxjs';
import { LiveService } from './live.service';

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Gravações que não mudam o que as outras telas mostram: sessão, preferências da conta, conversa com a IA. */
const QUIET = ['auth', 'users/me', 'ia'];

/** Toda gravação que deu certo avisa as telas conectadas (LiveService). */
@Injectable()
export class LiveInterceptor implements NestInterceptor {
  constructor(private readonly live: LiveService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<Request>();
    if (!WRITES.has(req.method)) return next.handle();
    const path = (req.path ?? '').replace(/^\/api\//, '');
    if (QUIET.some((q) => path === q || path.startsWith(`${q}/`))) return next.handle();
    const header = req.headers['x-client-id'];
    const client = typeof header === 'string' ? header.slice(0, 64) : null;
    return next.handle().pipe(tap({ next: () => this.live.emit(path.split('/')[0] ?? '', client) }));
  }
}
