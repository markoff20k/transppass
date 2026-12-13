import type { TaskStatus, WorkOrderStatus } from './work-order.schemas.js';

/**
 * Em que pé está a OS, numa frase que orienta quem lê: a etapa real do processo
 * (serviço → encerramento técnico → inspeção → limpeza → liberação) e quem age
 * agora. É a mesma ordem do "Próximo passo" da página da OS; a Garagem / Fila e a
 * TV da oficina mostram esta etapa em vez de listar dados soltos.
 *
 * Além da etapa, diz com quem a OS está (`owner`) e o que essa pessoa faz (`action`):
 * é a resposta de "quem dá o próximo passo" que a oficina lê na coluna "Com quem está".
 *
 * Tom, com parcimônia: `info` (azul) o serviço está andando, `danger` (vermelho) só no
 * retrabalho, `success` (verde) pronto para liberar; todo o resto é `neutral`. O roxo
 * não entra aqui: ele é do prazo estourado, que a previsão de saída já mostra.
 */
export type WorkOrderStageKey =
  | 'AWAITING_ENTRY'
  | 'NO_TASKS'
  | 'REWORK'
  | 'IN_PROGRESS'
  | 'BACALHAU'
  | 'TO_START'
  | 'AWAITING_TECH_CLOSE'
  | 'AWAITING_INSPECTION'
  | 'CLEANING_DAMAGE'
  | 'AWAITING_CLEANING'
  | 'IN_CLEANING'
  | 'READY_TO_RELEASE'
  | 'RELEASED'
  | 'CANCELLED';

/** Cores de estado do sistema: info = execução (azul), warning = peça/Bacalhau (âmbar), danger = retrabalho, success = pronto. */
export type WorkOrderStageTone = 'info' | 'warning' | 'danger' | 'success' | 'neutral';

export interface WorkOrderStage {
  key: WorkOrderStageKey;
  /** A etapa, curta: "Aguardando encerramento técnico". */
  label: string;
  /** O fato que completa a etapa: "2 de 2 serviços prontos". Não repete quem age. */
  detail: string | null;
  tone: WorkOrderStageTone;
  /** Com quem a OS está agora: "Mecânico", "Almoxarifado", "Manutenção", "Inspetor", "Limpeza". */
  owner: string | null;
  /** O que essa pessoa faz para a OS andar: "encerrar a OS". */
  action: string | null;
}

export interface WorkOrderStageInput {
  status: WorkOrderStatus;
  techClosedAt: string | Date | null;
  releasedAt: string | Date | null;
  tasks: { status: TaskStatus; reopenedCount: number }[];
  /** Limpeza aberta pelo encerramento técnico; nula antes dele. */
  cleaningStatus: 'PENDING' | 'IN_PROGRESS' | 'DONE' | null;
  /** Avarias vistas na limpeza que ainda esperam a decisão da Manutenção. */
  pendingDamage: number;
  /** Tipo da OS: a de limpeza ("Solicitar limpeza") não tem serviço, vai direto à limpeza. */
  type?: string;
}

const SETTLED: readonly TaskStatus[] = ['DONE', 'IN_INSPECTION', 'APPROVED'];
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Serviço reprovado na inspeção: volta para o mecânico como pendente, com a reabertura contada.
 * O estado "reprovado" fica para os registros antigos.
 */
export function isReworkTask(task: { status: string; reopenedCount: number }): boolean {
  return task.status === 'REJECTED' || (task.status === 'PENDING' && task.reopenedCount > 0);
}

/**
 * Bacalhau = o carro BLOQUEADO por falta de peça: a OS aguarda peça, ou há serviço parado por
 * material e nenhum outro andando nem por iniciar. Com um serviço em andamento o carro não está
 * em Bacalhau, mesmo com outro serviço esperando peça (regra do usuário, 10/12/2026). É a mesma
 * conta da etapa BACALHAU.
 */
export function isBacalhau(wo: { status: string; tasks: readonly { status: string }[] }): boolean {
  if (wo.status === 'WAITING_PART') return true;
  const has = (s: string) => wo.tasks.some((t) => t.status === s);
  return has('BLOCKED_BY_MATERIAL') && !has('IN_PROGRESS') && !has('PENDING');
}

export function workOrderStage(wo: WorkOrderStageInput): WorkOrderStage {
  const stage = (key: WorkOrderStageKey, label: string, tone: WorkOrderStageTone, detail: string | null = null, who: [owner: string, action: string] | null = null): WorkOrderStage => ({
    key,
    label,
    detail,
    tone,
    owner: who?.[0] ?? null,
    action: who?.[1] ?? null,
  });
  if (wo.releasedAt || wo.status === 'RELEASED') return stage('RELEASED', 'Liberada', 'success');
  if (wo.status === 'CANCELLED') return stage('CANCELLED', 'Cancelada', 'neutral');
  if (wo.status === 'AWAITING_ENTRY') return stage('AWAITING_ENTRY', 'Aguardando atuação', 'neutral', 'o carro segue rodando', ['Manutenção', 'iniciar a atuação']);

  const tasks = wo.tasks.filter((t) => t.status !== 'CANCELLED');
  const total = tasks.length;
  const settled = tasks.filter((t) => SETTLED.includes(t.status)).length;
  const ready = `${settled} de ${plural(total, 'serviço pronto', 'serviços prontos')}`;
  // OS de limpeza: sem serviço, o caminho é só limpeza e liberação.
  if (total === 0 && wo.type === 'CLEANING') {
    if (wo.pendingDamage) return stage('CLEANING_DAMAGE', 'Avaria vista na limpeza', 'neutral', plural(wo.pendingDamage, 'avaria sem decisão', 'avarias sem decisão'), ['Manutenção', 'decidir a avaria']);
    if (wo.cleaningStatus === 'IN_PROGRESS') return stage('IN_CLEANING', 'Em limpeza', 'info', 'limpeza pedida', ['Limpeza', 'terminar a limpeza']);
    if (wo.cleaningStatus !== 'DONE') return stage('AWAITING_CLEANING', 'Aguardando limpeza', 'neutral', 'limpeza pedida', ['Limpeza', 'limpar o carro']);
    return stage('READY_TO_RELEASE', 'Pronto para liberar', 'success', 'carro limpo', ['Manutenção', 'liberar o carro']);
  }
  if (total === 0) return stage('NO_TASKS', 'Sem serviço lançado', 'neutral', null, ['Manutenção', 'lançar o serviço']);

  // Retrabalho primeiro: serviço reprovado na inspeção volta para o mecânico.
  const rework = tasks.filter(isReworkTask).length;
  if (rework) return stage('REWORK', 'Retrabalho', 'danger', `${plural(rework, 'serviço reprovado', 'serviços reprovados')} na inspeção`, ['Mecânico', 'refazer o serviço']);

  const running = tasks.filter((t) => t.status === 'IN_PROGRESS').length;
  const blocked = tasks.filter((t) => t.status === 'BLOCKED_BY_MATERIAL').length;
  const toStart = tasks.filter((t) => t.status === 'PENDING').length;
  // Quanto está pronto e, se houver, quanto espera peça: o que falta iniciar é a conta entre os dois.
  const progress = blocked ? `${ready} · ${blocked} em Bacalhau` : ready;
  if (running) return stage('IN_PROGRESS', 'Em execução', 'info', progress, ['Mecânico', 'concluir o serviço']);
  if (toStart) return stage('TO_START', 'Serviço a iniciar', 'neutral', progress, ['Mecânico', 'iniciar o serviço']);
  if (blocked) return stage('BACALHAU', 'Bacalhau', 'warning', `${plural(blocked, 'serviço parado', 'serviços parados')} esperando peça`, ['Almoxarifado', 'entregar a peça']);

  // Todo o serviço terminou: o resto é o caminho até liberar.
  if (!wo.techClosedAt) return stage('AWAITING_TECH_CLOSE', 'Aguardando encerramento técnico', 'neutral', ready, ['Manutenção', 'encerrar a OS']);
  const approved = tasks.filter((t) => t.status === 'APPROVED').length;
  if (approved < total) return stage('AWAITING_INSPECTION', 'Aguardando inspeção', 'neutral', `${approved} de ${plural(total, 'serviço aprovado', 'serviços aprovados')}`, ['Inspetor', 'inspecionar']);
  if (wo.pendingDamage) return stage('CLEANING_DAMAGE', 'Avaria vista na limpeza', 'neutral', plural(wo.pendingDamage, 'avaria sem decisão', 'avarias sem decisão'), ['Manutenção', 'decidir a avaria']);
  if (wo.cleaningStatus === 'IN_PROGRESS') return stage('IN_CLEANING', 'Em limpeza', 'info', 'serviços aprovados', ['Limpeza', 'terminar a limpeza']);
  if (wo.cleaningStatus !== 'DONE') return stage('AWAITING_CLEANING', 'Aguardando limpeza', 'neutral', 'serviços aprovados', ['Limpeza', 'limpar o carro']);
  return stage('READY_TO_RELEASE', 'Pronto para liberar', 'success', 'serviços aprovados e carro limpo', ['Manutenção', 'liberar o carro']);
}
