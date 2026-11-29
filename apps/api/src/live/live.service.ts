import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';

/** Uma gravação feita por alguém: a área da API que mudou e a tela que gravou. */
export interface LiveChange {
  area: string;
  /** Id da aba que fez a gravação (cabeçalho X-Client-Id): ela já se atualizou e ignora o aviso. */
  client: string | null;
  at: string;
}

/**
 * Avisos ao vivo: cada gravação bem-sucedida vira um aviso para todas as telas
 * conectadas, de qualquer perfil e aparelho, que atualizam o que está aberto.
 */
@Injectable()
export class LiveService {
  private readonly changes = new Subject<LiveChange>();
  readonly stream = this.changes.asObservable();

  emit(area: string, client: string | null = null): void {
    this.changes.next({ area, client, at: new Date().toISOString() });
  }
}
