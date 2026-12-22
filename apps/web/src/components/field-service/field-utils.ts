import { FieldServiceKind, FieldStep, type FailureEventSummary } from '@app/shared';

/** A consulta dos atendimentos na rua (página do Socorro e Modo TV). */
export const FIELD_QUEUE_KEY = ['events', 'field'] as const;

/** Acima disto o tempo na rua fica roxo (prazo vencido). */
export const LATE_MINUTES = 60;

export type FieldInfo = NonNullable<FailureEventSummary['fieldService']>;

export function minutesSince(iso: string, now: number): number {
  return Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
}

export function timeOf(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

/** O relógio do socorro corre do despacho; sem ele, do registro. */
export function dispatchedAt(event: FailureEventSummary): string {
  return event.fieldService?.dispatchedAt ?? event.reportedAt;
}

/** Falha como em Eventos: a leitura do código, o item do catálogo ou o relato. */
export function failureText(event: FailureEventSummary): string {
  return event.failureLabel ?? event.catalog?.description ?? event.reportedDescription ?? 'Falha não classificada';
}

export function kindLabel(event: FailureEventSummary): string {
  return event.fieldService?.kind === FieldServiceKind.PAM ? 'PAM' : 'Socorro';
}

export type Stage = 'dispatched' | 'arrived' | 'started' | 'finished';
export const STAGE_ORDER: Stage[] = ['dispatched', 'arrived', 'started', 'finished'];

/** Etapa do atendimento: espera em cinza, reparo em azul (execução), reparo feito em verde. */
export const STAGE_LABELS: Record<Stage, string> = {
  dispatched: 'A caminho',
  arrived: 'No carro',
  started: 'Em reparo',
  finished: 'Reparo concluído',
};
/** Selo do painel (tp-badge). */
export const STAGE_TONES: Record<Stage, string> = {
  dispatched: '',
  arrived: '',
  started: 'tp-badge--info',
  finished: 'tp-badge--success',
};
/** Placa da fila (data-s da Planilha): a mesma cor no ponto, na placa e no contador. */
export const STAGE_PLATE: Record<Stage, 'PENDENTE' | 'SERVICO' | 'ENCERRADA'> = {
  dispatched: 'PENDENTE',
  arrived: 'PENDENTE',
  started: 'SERVICO',
  finished: 'ENCERRADA',
};

export function stageOf(event: FailureEventSummary): Stage {
  const f = event.fieldService;
  if (f?.finishedAt) return 'finished';
  if (f?.startedAt) return 'started';
  if (f?.arrivedAt) return 'arrived';
  return 'dispatched';
}

/** Término previsto pela estimativa do técnico, contado do início do reparo (ou da hora da estimativa). */
export function estimateEnd(field: FieldInfo): Date | null {
  const base = field.startedAt ?? field.estimateSetAt;
  return field.estimatedRepairMinutes && base ? new Date(new Date(base).getTime() + field.estimatedRepairMinutes * 60_000) : null;
}

/** Atrasado: mais de uma hora na rua ou além do término estimado, enquanto o reparo não acabou. */
export function isLate(event: FailureEventSummary, now: number): boolean {
  const field = event.fieldService;
  if (stageOf(event) === 'finished' || field?.outcome) return false;
  if (minutesSince(dispatchedAt(event), now) > LATE_MINUTES) return true;
  const end = field ? estimateEnd(field) : null;
  return Boolean(end && now > end.getTime());
}

export const NEXT_STEP: Record<Stage, { step: FieldStep; label: string } | null> = {
  dispatched: { step: FieldStep.ARRIVED, label: 'Cheguei ao carro' },
  arrived: { step: FieldStep.STARTED, label: 'Comecei o reparo' },
  started: { step: FieldStep.FINISHED, label: 'Terminei o reparo' },
  finished: null,
};
