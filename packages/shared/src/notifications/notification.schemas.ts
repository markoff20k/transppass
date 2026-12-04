import type { UserRole } from '../auth/auth.schemas.js';

/**
 * Avisos e pendências.
 *
 *  - Pendência: o que está esperando um time agora. Nasce do estado real, tem prazo
 *    e fecha sozinha quando o estado muda (ninguém marca como lida).
 *  - Aviso: o que aconteceu. Vai para o sininho de cada pessoa do time, que marca
 *    como lido só para si; o aviso de uma pendência some quando ela se resolve.
 */
export const ALERT_SEVERITIES = ['critical', 'warning', 'info', 'good'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/** Tipos de pendência, na ordem em que o catálogo apresenta cada time. */
export const PENDING_KINDS = [
  'triage',
  'rescue',
  'replacement',
  'safety',
  'damage',
  'rework',
  'release',
  'close',
  'overdue',
  'queue',
  'unassigned',
  'task',
  'inspection',
  'cleaning',
  'material',
  'delivery',
  'withdrawal',
  'part',
  'kit',
  'preventive',
  'tolerance',
] as const;
export type PendingKind = (typeof PENDING_KINDS)[number];

/** Rótulo curto de cada tipo (sininho, preferências, indicadores). */
export const PENDING_KIND_LABELS: Record<PendingKind, string> = {
  triage: 'Ficha sem triagem',
  rescue: 'Carro aguardando socorro',
  replacement: 'Linha sem carro reserva',
  safety: 'Falha de segurança em aberto',
  damage: 'Avaria da limpeza a decidir',
  rework: 'Serviço reprovado a refazer',
  release: 'Carro pronto para liberar',
  close: 'OS a encerrar',
  overdue: 'OS com a previsão estourada',
  queue: 'Carro na fila da oficina',
  unassigned: 'Serviço sem técnico',
  task: 'Serviço atribuído a você',
  inspection: 'Serviço esperando inspeção',
  cleaning: 'Carro esperando limpeza',
  material: 'Material a separar',
  delivery: 'Material a entregar na valeta',
  withdrawal: 'Recebimento a confirmar na OS',
  part: 'Peça com prazo vencido',
  kit: 'Kit de preventiva a separar',
  preventive: 'Preventiva vencida',
  tolerance: 'Preventiva no limite do km',
};

/**
 * Rótulo do tipo para uma espera: a da OS aberta à mão pronta não libera carro
 * nenhum, só conclui a OS. A regra a marca pelo título (pending.rules.ts).
 */
export function pendingKindLabel(item: { kind: PendingKind; title: string }): string {
  if (item.kind === 'release' && item.title.includes('OS pronta para concluir')) return 'OS pronta para concluir';
  return PENDING_KIND_LABELS[item.kind];
}

/** Times que respondem por cada tipo (o primeiro é o dono nos indicadores) e quem recebe o escalonamento. */
export const PENDING_KIND_TEAMS: Record<PendingKind, { teams: UserRole[]; escalateTo: UserRole[] }> = {
  triage: { teams: ['CCO'], escalateTo: ['GESTAO'] },
  rescue: { teams: ['SOCORRO', 'CCO'], escalateTo: ['GESTAO'] },
  replacement: { teams: ['PLANTAO'], escalateTo: ['CCO', 'GESTAO'] },
  safety: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  damage: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  rework: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  release: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  close: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  overdue: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  queue: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  unassigned: { teams: ['MANUTENCAO'], escalateTo: ['PCM'] },
  task: { teams: ['MECANICO'], escalateTo: ['MANUTENCAO'] },
  inspection: { teams: ['INSPETOR'], escalateTo: ['MANUTENCAO'] },
  cleaning: { teams: ['LIMPEZA'], escalateTo: ['MANUTENCAO'] },
  material: { teams: ['ESTOQUE'], escalateTo: ['PCM'] },
  delivery: { teams: ['ESTOQUE'], escalateTo: ['PCM'] },
  // Quem pediu a peça confirma o recebimento na OS (regra do dono, 02/12/2026).
  withdrawal: { teams: ['MANUTENCAO', 'MECANICO'], escalateTo: ['PCM'] },
  part: { teams: ['ESTOQUE'], escalateTo: ['PCM'] },
  kit: { teams: ['ESTOQUE'], escalateTo: ['PCM'] },
  preventive: { teams: ['PCM'], escalateTo: ['GESTAO'] },
  // O PCM programa a parada; a Manutenção recebe quando a tolerância estoura.
  tolerance: { teams: ['PCM'], escalateTo: ['MANUTENCAO', 'GESTAO'] },
};

/** Tipos que ninguém pode silenciar: carro parado na rua, segurança, linha descoberta. */
export const PENDING_KINDS_LOCKED: readonly PendingKind[] = ['rescue', 'safety', 'replacement'];

export interface PendingItem {
  id: string;
  kind: PendingKind;
  teams: UserRole[];
  severity: AlertSeverity;
  title: string;
  detail: string | null;
  vehicleCode: string | null;
  href: string | null;
  since: string;
  dueAt: string;
  openedAt: string;
  escalatedAt: string | null;
  /** Passou do prazo do catálogo. */
  overdue: boolean;
  /** A pessoa já abriu esta espera (e ela não escalou depois disso). */
  seen: boolean;
}

export interface PendingInbox {
  items: PendingItem[];
  /** Times cujas pendências a pessoa vê (o próprio; Administrador e Gestão veem todos). */
  teams: UserRole[];
  generatedAt: string;
}

export interface NotificationItem {
  id: string;
  title: string;
  body: string;
  severity: AlertSeverity;
  kind: string | null;
  href: string | null;
  entity: string | null;
  entityId: string | null;
  /** Espera de que o aviso fala: enquanto ela está aberta, o sino conta só a espera. */
  pendingId: string | null;
  createdAt: string;
  read: boolean;
}

export interface NotificationInbox {
  items: NotificationItem[];
  unread: number;
}

/** Aviso entregue ao vivo (canal /api/live) às telas abertas de quem deve recebê-lo. */
export interface LiveNotification {
  type: 'notification';
  notification: NotificationItem;
  /** Aba que causou o aviso (cabeçalho X-Client-Id): ela não mostra toast do próprio gesto. */
  client: string | null;
}

/** Tempo de resposta de um time ou de um tipo no período. */
export interface ResponseStat {
  key: string;
  label: string;
  opened: number;
  resolved: number;
  /** Mediana e média, em minutos, entre o começo da espera e a resolução. */
  medianMinutes: number | null;
  avgMinutes: number | null;
  /** Resolvidas dentro do prazo do catálogo ÷ resolvidas. */
  withinSla: number | null;
  escalated: number;
  openNow: number;
  overdueNow: number;
}

export interface ResponseTimes {
  from: string;
  to: string;
  total: ResponseStat;
  teams: ResponseStat[];
  kinds: (ResponseStat & { team: UserRole })[];
}

export interface PushConfig {
  /** Chave pública VAPID; null quando o servidor não tem o aviso no celular configurado. */
  publicKey: string | null;
}
