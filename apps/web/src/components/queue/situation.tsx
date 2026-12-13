import {
  CircleCheck,
  Clipboard,
  ClipboardCheck,
  Droplets,
  Hourglass,
  Package,
  RotateCcw,
  SearchCheck,
  SprayCan,
  TriangleAlert,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { QueueEntryRow, WorkOrderStage, WorkOrderStageKey } from '@app/shared';

/**
 * A situação do carro na oficina em cinco famílias, cada uma com uma cor: é o que a placa
 * mostra e o que os contadores do topo somam. A cor responde "preciso fazer algo com este
 * carro?" antes de qualquer leitura.
 *
 *  - `run` (azul): tem gente trabalhando no carro;
 *  - `wait` (cinza): está na vez de alguém dar o próximo passo;
 *  - `stuck` (âmbar): parou por um motivo (peça, avaria), alguém precisa destravar;
 *  - `rework` (vermelho): serviço reprovado na inspeção;
 *  - `ready` (verde): OS encerrada, é só liberar.
 *
 * O atraso não é família: é a previsão de saída estourada (`late`), no roxo de "estourada", que cruza todas.
 */
export type SituationFamily = 'run' | 'wait' | 'stuck' | 'rework' | 'ready';
/** O que o contador filtra: tudo, uma família ou os atrasados. */
export type SituationFilter = 'all' | SituationFamily | 'late';

export const SITUATION_FAMILIES: readonly { key: SituationFamily; label: string; tip: string }[] = [
  { key: 'run', label: 'Em andamento', tip: 'O serviço está andando: em execução, encerrar, inspecionar, limpar ou em limpeza' },
  { key: 'wait', label: 'Aguardando', tip: 'Esperando o próximo passo: lançar o serviço ou iniciar' },
  { key: 'stuck', label: 'Travados', tip: 'Parado por um motivo: Bacalhau (peça) ou avaria sem decisão' },
  { key: 'rework', label: 'Retrabalho', tip: 'Serviço reprovado na inspeção' },
  { key: 'ready', label: 'Encerradas', tip: 'OS encerrada, serviços aprovados e carro limpo: é só liberar' },
];

export interface Situation {
  family: SituationFamily;
  /** Nome curto, do tamanho da placa. O nome inteiro da etapa fica na dica e no painel do carro. */
  label: string;
  icon: LucideIcon;
}

const SITUATIONS: Record<WorkOrderStageKey, Situation> = {
  AWAITING_ENTRY: { family: 'wait', label: 'Aguarda atuação', icon: Hourglass },
  NO_TASKS: { family: 'wait', label: 'Sem serviço', icon: Clipboard },
  TO_START: { family: 'wait', label: 'A iniciar', icon: Hourglass },
  IN_PROGRESS: { family: 'run', label: 'Em execução', icon: Wrench },
  BACALHAU: { family: 'stuck', label: 'Bacalhau', icon: Package },
  REWORK: { family: 'rework', label: 'Retrabalho', icon: RotateCcw },
  // Encerrar, inspecionar e limpar são etapas do serviço ("SERVIÇO · etapa" na Planilha): azul (10/12/2026).
  // O selo diz a situação, nunca um verbo solto ("Limpar" parecia botão): "A limpar" (13/12/2026).
  AWAITING_TECH_CLOSE: { family: 'run', label: 'A encerrar', icon: ClipboardCheck },
  AWAITING_INSPECTION: { family: 'run', label: 'A inspecionar', icon: SearchCheck },
  CLEANING_DAMAGE: { family: 'stuck', label: 'Avaria na limpeza', icon: TriangleAlert },
  AWAITING_CLEANING: { family: 'run', label: 'A limpar', icon: Droplets },
  IN_CLEANING: { family: 'run', label: 'Em limpeza', icon: SprayCan },
  READY_TO_RELEASE: { family: 'ready', label: 'Encerrada', icon: CircleCheck },
  RELEASED: { family: 'ready', label: 'Liberada', icon: CircleCheck },
  CANCELLED: { family: 'wait', label: 'Cancelada', icon: Clipboard },
};

const NO_STAGE: Situation = { family: 'wait', label: 'Sem OS', icon: Clipboard };

export const situationOf = (stage: WorkOrderStage | null | undefined): Situation => (stage ? SITUATIONS[stage.key] : NO_STAGE);
/** A mesma situação a partir só da chave da etapa. */
export const situationOfKey = (key: WorkOrderStageKey | null | undefined): Situation => (key ? SITUATIONS[key] ?? NO_STAGE : NO_STAGE);

/**
 * A placa de situação (`.tp-plate` do design kit): cor cheia da família, ícone e nome curto.
 * A mesma na Garagem / Fila e na TV da oficina, sempre do mesmo tamanho.
 */
export function SituationPlate({ stage }: { stage: WorkOrderStage | null | undefined }) {
  const s = situationOf(stage);
  const Icon = s.icon;
  const full = stage ? [stage.label, stage.detail].filter(Boolean).join(' · ') : s.label;
  return (
    <span className="tp-plate" data-sit={s.family} title={full}>
      <Icon aria-hidden />
      <span>{s.label}</span>
    </span>
  );
}

/** A previsão de saída já passou: no mesmo minuto em que a linha passa a dizer "atrasada há". */
export const isLate = (row: Pick<QueueEntryRow, 'estimatedCompletionAt'>, now: number) =>
  !!row.estimatedCompletionAt && Math.round((new Date(row.estimatedCompletionAt).getTime() - now) / 60_000) < 0;

export const matchesSituation = (row: QueueEntryRow, filter: SituationFilter, now: number) =>
  filter === 'all' || (filter === 'late' ? isLate(row, now) : situationOf(row.stage).family === filter);

/**
 * A ordem da oficina: pela previsão de saída, a mais antiga primeiro. Quem estourou a
 * previsão sobe para o topo (o mais atrasado em cima); carro sem previsão vai para o fim.
 * No empate, quem está parado há mais tempo.
 */
export function byExitForecast(a: QueueEntryRow, b: QueueEntryRow): number {
  const eta = (r: QueueEntryRow) => (r.estimatedCompletionAt ? new Date(r.estimatedCompletionAt).getTime() : Number.POSITIVE_INFINITY);
  const diff = eta(a) - eta(b);
  if (diff !== 0 && !Number.isNaN(diff)) return diff;
  return new Date(a.enteredAt).getTime() - new Date(b.enteredAt).getTime();
}
