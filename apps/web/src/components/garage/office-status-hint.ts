import { OFFICE_STATUS_HINTS } from '@app/shared';
import type { OfficeTone } from './use-office-status';

/** O que cada passo do Serviço quer dizer ("Serv. inspeção"). */
const STEP_HINTS: Record<string, string> = {
  retrabalho: 'O serviço foi reprovado na inspeção e voltou para ser refeito.',
  encerrar: 'O mecânico terminou; falta o líder encerrar o serviço.',
  'inspeção': 'Serviço encerrado, aguardando a inspeção do líder.',
  avaria: 'A limpeza apontou avaria e o carro voltou para a oficina.',
  limpeza: 'Serviço aprovado; o carro está na limpeza.',
  liberar: 'Tudo pronto; falta liberar o carro para a operação.',
};

/** A definição de um status da Garagem, para a dica do selo e do filtro. */
export function officeStatusHint(status: OfficeTone | null, label?: string): string | null {
  if (!status) return null;
  if (status === 'CANCELADA') return 'Ficha cancelada: o serviço não será feito.';
  const step = label?.startsWith('Serv. ') ? STEP_HINTS[label.slice(6)] : undefined;
  return step ?? OFFICE_STATUS_HINTS[status];
}
