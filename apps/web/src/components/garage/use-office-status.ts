import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OFFICE_STATUS_LABELS, type GarageSheet, type GarageSheetRow, type OfficeStatus, type WorkOrderStageKey, type WorkOrderStatus } from '@app/shared';
import { api } from '@/lib/api-client';

/** Os status da oficina e mais um: a OS cancelada, que a Garagem não mostra (selo cinza). */
export type OfficeTone = OfficeStatus | 'CANCELADA';

export interface OfficeStatusOf {
  /** Status da Garagem (Pendente, Serviço, Aguardando, Bacalhau, Operação, Encerrada) ou Cancelada; nulo se desconhecido. */
  status: OfficeTone | null;
  /** O texto do selo, como a Garagem escreve ("Serviço", "Serv. inspeção"). */
  label: string;
  /** Veio da planilha da Garagem (conta exata, com a peça pedida); falso = derivado da situação da OS. */
  fromSheet: boolean;
}

/** A etapa dentro do SERVIÇO, a mesma palavra da Garagem ("Serv. inspeção"). */
const SERVICE_STEP: Partial<Record<WorkOrderStageKey, string>> = {
  REWORK: 'retrabalho',
  AWAITING_TECH_CLOSE: 'encerrar',
  AWAITING_INSPECTION: 'inspeção',
  CLEANING_DAMAGE: 'avaria',
  AWAITING_CLEANING: 'limpeza',
  IN_CLEANING: 'limpeza',
  READY_TO_RELEASE: 'liberar',
};

/** Sem etapa, a situação da OS diz o passo (encerrada → inspeção; em limpeza → limpeza). */
const STATUS_STEP: Partial<Record<WorkOrderStatus, string>> = {
  IN_INSPECTION: 'inspeção',
  IN_CLEANING: 'limpeza',
};

const of = (status: OfficeTone, label?: string, fromSheet = false): OfficeStatusOf => ({
  status,
  label: label ?? (status === 'CANCELADA' ? 'Cancelada' : OFFICE_STATUS_LABELS[status]),
  fromSheet,
});

/**
 * O status da oficina deduzido da OS, para a OS fora da planilha (liberada há dias, cancelada, OS
 * ligada) ou antes de a planilha chegar. É a mesma conta da Garagem, menos a peça só pedida
 * (Aguardando), que só a planilha sabe. Com a etapa da OS a conta fica igual à da Garagem.
 */
export function officeStatusFromOs(status: WorkOrderStatus | string, stageKey?: WorkOrderStageKey | null): OfficeStatusOf {
  if (status === 'RELEASED' || stageKey === 'RELEASED') return of('ENCERRADA');
  if (status === 'CANCELLED' || stageKey === 'CANCELLED') return of('CANCELADA');
  if (status === 'AWAITING_ENTRY') return of('OPERACAO');
  if (status === 'WAITING_PART' || stageKey === 'BACALHAU') return of('BACALHAU');
  if (stageKey) {
    if (stageKey === 'NO_TASKS' || stageKey === 'TO_START') return of('PENDENTE');
    const step = SERVICE_STEP[stageKey];
    return of('SERVICO', step ? `Serv. ${step}` : undefined);
  }
  if (status === 'OPEN') return of('PENDENTE');
  if (status === 'IN_PROGRESS' || status === 'TECH_CLOSED') return of('SERVICO');
  const step = STATUS_STEP[status as WorkOrderStatus];
  if (step) return of('SERVICO', `Serv. ${step}`);
  return { status: null, label: String(status), fromSheet: false };
}

/** O selo de uma linha da planilha da Garagem. */
export function officeStatusOfRow(r: Pick<GarageSheetRow, 'status' | 'stage'>): OfficeStatusOf {
  return of(r.status, r.stage ? `Serv. ${r.stage}` : undefined, true);
}

const sheetQuery = { queryKey: ['garage', 'sheet'], queryFn: () => api.get<GarageSheet>('/garage/sheet'), refetchInterval: 30_000 } as const;

/**
 * O status da OS com os nomes da oficina, o mesmo da planilha da Garagem: a tela que mostra um carro
 * na oficina diz o mesmo que a Garagem diz dele. A preventiva encaixada fala pela ficha de origem.
 * OS fora da planilha usa a mesma conta a partir da situação e da etapa da OS.
 */
export function useOfficeStatus(): (workOrderId: string, fallback: WorkOrderStatus | string, stageKey?: WorkOrderStageKey | null) => OfficeStatusOf {
  const { data } = useQuery(sheetQuery);
  const byId = useMemo(() => {
    const map = new Map<string, GarageSheetRow>();
    for (const r of data?.rows ?? []) {
      if (r.historical) continue;
      map.set(r.workOrderId, r);
      for (const id of r.linkedWorkOrderIds ?? []) if (!map.has(id)) map.set(id, r);
    }
    return map;
  }, [data]);
  return useCallback(
    (workOrderId, fallback, stageKey) => {
      const r = byId.get(workOrderId);
      // A planilha guarda a ficha liberada hoje; cancelada fica de fora, e a OS manda.
      if (!r || fallback === 'CANCELLED') return officeStatusFromOs(fallback, stageKey);
      return officeStatusOfRow(r);
    },
    [byId],
  );
}

/** O status da oficina de um carro, com a ficha que o segura (para o link e a dica do selo). */
export interface VehicleOfficeStatus extends OfficeStatusOf {
  workOrderId: string;
  workOrderCode: string;
}

/**
 * Carro dentro da oficina: a ficha que anda vence a travada, e a travada vence a que ninguém começou.
 * Operação (carro na rua com a ficha aberta) e Encerrada (liberado hoje) ficam de fora: aí o carro
 * não está na oficina e vale o estado dele (Em linha, Disponível).
 */
const IN_WORKSHOP: readonly OfficeStatus[] = ['SERVICO', 'BACALHAU', 'AGUARDANDO', 'PENDENTE'];
/** Estados em que o carro roda ou está pronto: a ficha aberta só sinaliza (OS avulsa) e não o segura. */
const RUNNING: ReadonlySet<string> = new Set(['AVAILABLE', 'IN_LINE']);

/**
 * O status da oficina pelo carro, para a tela que só tem o carro e o estado dele (painel da frota,
 * ficha do carro, listas de preventiva): se o carro está na planilha da Garagem com ficha aberta
 * dentro da oficina, devolve o mesmo selo da Garagem; senão nulo, e a tela mostra o estado do carro.
 * Passe o estado do carro quando tiver: carro rodando ou disponível nunca aparece como na oficina.
 */
export function useVehicleOfficeStatus(): (vehicleId: string | null | undefined, vehicleStatus?: string | null) => VehicleOfficeStatus | null {
  const { data } = useQuery(sheetQuery);
  const byVehicle = useMemo(() => {
    const map = new Map<string, GarageSheetRow>();
    for (const r of data?.rows ?? []) {
      const rank = IN_WORKSHOP.indexOf(r.status);
      if (r.historical || rank < 0) continue;
      const cur = map.get(r.vehicleId);
      const curRank = cur ? IN_WORKSHOP.indexOf(cur.status) : Infinity;
      if (!cur || rank < curRank || (rank === curRank && r.enteredAt < cur.enteredAt)) map.set(r.vehicleId, r);
    }
    return map;
  }, [data]);
  return useCallback(
    (vehicleId, vehicleStatus) => {
      if (!vehicleId || (vehicleStatus && RUNNING.has(vehicleStatus))) return null;
      const r = byVehicle.get(vehicleId);
      return r ? { ...officeStatusOfRow(r), workOrderId: r.workOrderId, workOrderCode: r.workOrderCode } : null;
    },
    [byVehicle],
  );
}
