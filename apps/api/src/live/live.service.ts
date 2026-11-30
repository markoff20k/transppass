import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { UserRole } from '@prisma/client';
import type { LiveNotification } from '@app/shared';

/** Uma gravação feita por alguém: a área da API que mudou e a tela que gravou. */
export interface LiveChange {
  area: string;
  /** Id da aba que fez a gravação (cabeçalho X-Client-Id): ela já se atualizou e ignora o aviso. */
  client: string | null;
  at: string;
}

/** Aviso endereçado: vai só às conexões da pessoa ou do time. */
export interface LiveDelivery {
  userId: string | null;
  role: UserRole | null;
  payload: LiveNotification;
}

/**
 * Avisos ao vivo: cada gravação bem-sucedida vira um aviso para todas as telas
 * conectadas, de qualquer perfil e aparelho, que atualizam o que está aberto.
 * Os avisos do sininho seguem pelo mesmo canal, mas só para quem é o destinatário.
 */
@Injectable()
export class LiveService {
  private readonly changes = new Subject<LiveChange>();
  private readonly deliveries = new Subject<LiveDelivery>();
  readonly stream = this.changes.asObservable();
  readonly notifications = this.deliveries.asObservable();

  emit(area: string, client: string | null = null): void {
    this.changes.next({ area, client, at: new Date().toISOString() });
  }

  deliver(delivery: LiveDelivery): void {
    this.deliveries.next(delivery);
  }
}
