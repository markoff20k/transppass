import { UserRole } from '@prisma/client';
import { PENDING_KIND_TEAMS, type AlertSeverity, type PendingKind } from '@app/shared';

export interface PendingRule {
  /** Times que respondem pela espera (o primeiro é o dono nos indicadores). */
  teams: UserRole[];
  /** Gravidade mínima, mesmo no começo da espera. */
  base: AlertSeverity;
  /** A partir daqui, atenção (minutos desde o começo da espera). */
  warnMin: number;
  /** Prazo para resolver (minutos): passou, vira crítico e escala. */
  slaMin: number;
  /** Quem fica sabendo quando o prazo vence. */
  escalateTo: UserRole[];
}

const H = 60;

/** Gravidade e prazos de cada tipo; os times vêm do pacote compartilhado (a tela de preferências usa os mesmos). */
const TIMING: Record<PendingKind, Pick<PendingRule, 'base' | 'warnMin' | 'slaMin'>> = {
  triage: { base: 'info', warnMin: 10, slaMin: 30 },
  rescue: { base: 'info', warnMin: 30, slaMin: 50 },
  // O prazo da reposição é a janela da própria demanda (dueAt).
  replacement: { base: 'warning', warnMin: 0, slaMin: 20 },
  safety: { base: 'critical', warnMin: 0, slaMin: H },
  damage: { base: 'critical', warnMin: 0, slaMin: 30 },
  rework: { base: 'critical', warnMin: 0, slaMin: 2 * H },
  release: { base: 'warning', warnMin: 0, slaMin: 45 },
  close: { base: 'warning', warnMin: 0, slaMin: H },
  overdue: { base: 'warning', warnMin: 0, slaMin: 24 * H },
  queue: { base: 'info', warnMin: 12 * H, slaMin: 24 * H },
  unassigned: { base: 'info', warnMin: 30, slaMin: 2 * H },
  task: { base: 'info', warnMin: 30, slaMin: 2 * H },
  inspection: { base: 'info', warnMin: 30, slaMin: 2 * H },
  cleaning: { base: 'info', warnMin: 45, slaMin: 2 * H },
  material: { base: 'info', warnMin: 15, slaMin: 45 },
  delivery: { base: 'info', warnMin: 15, slaMin: 30 },
  // A peça já saiu para o serviço; falta só quem pediu confirmar o recebimento: um turno de folga.
  withdrawal: { base: 'info', warnMin: 4 * H, slaMin: 24 * H },
  part: { base: 'warning', warnMin: 0, slaMin: 24 * H },
  // O kit entra 3 dias antes da parada; o prazo (dueAt) é a véspera.
  kit: { base: 'info', warnMin: 24 * H, slaMin: 48 * H },
  preventive: { base: 'warning', warnMin: 0, slaMin: 7 * 24 * H },
  // Perto do limite da tolerância de km; passou dele, a regra já abre no crítico (floor).
  tolerance: { base: 'warning', warnMin: 0, slaMin: 3 * 24 * H },
};

/**
 * Catálogo das esperas: quem responde, quando acende e quando escala. É a única
 * tabela de prazos do sininho; mudar um prazo é mudar uma linha aqui.
 */
export const PENDING_CATALOG = Object.fromEntries(
  (Object.keys(TIMING) as PendingKind[]).map((k) => [
    k,
    { ...TIMING[k], teams: PENDING_KIND_TEAMS[k].teams as UserRole[], escalateTo: PENDING_KIND_TEAMS[k].escalateTo as UserRole[] },
  ]),
) as Record<PendingKind, PendingRule>;

/** Perfis que enxergam as pendências de todos os times. */
export const SEES_ALL: UserRole[] = [UserRole.ADMIN, UserRole.GESTAO];

const RANK: Record<AlertSeverity, number> = { critical: 3, warning: 2, info: 1, good: 0 };

export function maxSeverity(a: AlertSeverity, b: AlertSeverity): AlertSeverity {
  return RANK[a] >= RANK[b] ? a : b;
}

/** Gravidade agora: a base do tipo, atenção depois de warnMin, crítico depois do prazo. */
export function severityAt(rule: PendingRule, since: Date, dueAt: Date, now: Date, floor: AlertSeverity = 'info'): AlertSeverity {
  if (now >= dueAt) return 'critical';
  const s = maxSeverity(rule.base, floor);
  if (rule.warnMin > 0 && now.getTime() - since.getTime() >= rule.warnMin * 60_000) return maxSeverity(s, 'warning');
  return s;
}
