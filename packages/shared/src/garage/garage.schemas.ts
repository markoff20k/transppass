import { z } from 'zod';
import { FAILURE_MODE_CODES, POSITION_CODES, VMRS_SUBSYSTEM_CODES } from '../catalog/failure-codes.js';
import type { OfficeStatus } from '../queue/office-status.js';
import type { TaskStatus, WorkOrderStatus } from '../work-orders/work-order.schemas.js';
import type { WorkOrderStageKey } from '../work-orders/work-order-stage.js';
import { UserRole } from '../auth/auth.schemas.js';

/**
 * Garagem: a planilha da oficina e as ações das caixinhas O A B L.
 *
 * Toda ação é confirmada com a senha do Líder (usuário da Manutenção ou administrador): a tela
 * pede a senha, troca por um token curto em POST /auth/confirm e o envia no corpo da ação. O
 * autor gravado é o Líder confirmado, não quem está com a sessão aberta no aparelho.
 */

/** Papéis que confirmam as ações da Garagem. Na tela, o papel se chama "Líder". */
export const GARAGE_LEADER_ROLES: readonly UserRole[] = [UserRole.MANUTENCAO, UserRole.ADMIN];

/** Finalidade gravada no token de confirmação: ele não serve como token de acesso. */
export const GARAGE_CONFIRM_PURPOSE = 'garage-confirm';

/** Quanto dura a confirmação: o tempo de concluir a ação que a pediu. */
export const GARAGE_CONFIRM_TTL_SECONDS = 120;

// --- Confirmação por senha -------------------------------------------------------

export const confirmLeaderSchema = z.object({
  userId: z.string({ required_error: 'Escolha o Líder' }).uuid({ message: 'Escolha o Líder' }),
  password: z.string({ required_error: 'Informe a senha do Líder' }).min(1, 'Informe a senha do Líder').max(128),
});
export type ConfirmLeaderInput = z.infer<typeof confirmLeaderSchema>;

export interface GarageLeader {
  id: string;
  name: string;
}

export interface ConfirmLeaderResponse {
  /** Vai no corpo da ação, no campo `confirmToken`. */
  token: string;
  expiresAt: string;
  user: GarageLeader;
}

/** O que viaja dentro do token de confirmação. */
export interface GarageConfirmPayload {
  sub: string;
  role: UserRole;
  purpose: typeof GARAGE_CONFIRM_PURPOSE;
  /** A sessão que pediu a confirmação: o token só vale nela. */
  by: string;
}

const confirmToken = z.string({ required_error: 'Confirme com a senha do Líder' }).min(1, 'Confirme com a senha do Líder');

// --- Ações -----------------------------------------------------------------------

export const garageStartServiceSchema = z.object({
  technicianId: z.string({ required_error: 'Escolha o mecânico' }).uuid({ message: 'Escolha o mecânico' }),
  /** Só estes serviços (o "Iniciar" de uma linha da lista). Sem ele, todos os pendentes da ficha. */
  taskIds: z.array(z.string().uuid()).min(1).optional(),
  confirmToken,
});
export type GarageStartServiceInput = z.infer<typeof garageStartServiceSchema>;

export const garageOperationSchema = z.object({
  /** true: o carro sai para rodar com a ficha aberta. false: o carro voltou. */
  on: z.boolean({ required_error: 'Informe se o carro saiu ou voltou' }),
  /** Só na volta (on = false): previsão de saída. Sem ela, vale agora + 3 h. */
  estimatedCompletionAt: z.coerce.date().optional(),
  confirmToken,
});
export type GarageOperationInput = z.infer<typeof garageOperationSchema>;

/** Previsão de saída assumida na volta do carro quando a tela não manda outra. */
export const GARAGE_RETURN_DEFAULT_HOURS = 3;

export const garagePartSchema = z
  .object({
    /** Sem serviço escolhido, vale o primeiro serviço aberto da ficha. */
    taskId: z.string().uuid().optional(),
    /** Obrigatória, salvo quando a caixinha B só confirma a parada de uma peça já pedida. */
    materialId: z.string().uuid({ message: 'Escolha a peça' }).optional(),
    quantity: z.coerce.number().positive('Quantidade deve ser maior que zero').optional(),
    /** Caixinha B: o carro fica parado esperando a peça. */
    stopCar: z.boolean().default(false),
    /** Opcionais na caixinha B: motivo (lista "aguardando peça") e prazo. Sem eles, o padrão da API. */
    reasonCodeId: z.string().uuid().optional(),
    expectedAt: z.coerce.date().optional(),
    confirmToken,
  })
  .superRefine((v, ctx) => {
    if (!v.materialId && !v.stopCar) ctx.addIssue({ code: 'custom', path: ['materialId'], message: 'Escolha a peça' });
    if (v.materialId && !v.quantity) ctx.addIssue({ code: 'custom', path: ['quantity'], message: 'Informe a quantidade' });
  });
export type GaragePartInput = z.infer<typeof garagePartSchema>;

export const garageReleaseSchema = z
  .object({
    /** A causa de cada serviço ainda não concluído. Vazio quando a ficha só espera a liberação. */
    causes: z
      .array(
        z.object({
          taskId: z.string().uuid(),
          failureModeCode: z.enum(FAILURE_MODE_CODES),
          subsystemCode: z.enum(VMRS_SUBSYSTEM_CODES).optional(),
          position: z.enum(POSITION_CODES).optional(),
        }),
      )
      .default([]),
    inspection: z
      .object({
        result: z.enum(['APPROVED', 'REJECTED']),
        reasonCodeId: z.string().uuid().optional(),
      })
      .refine((v) => v.result !== 'REJECTED' || !!v.reasonCodeId, {
        message: 'Informe o motivo da reprovação',
        path: ['reasonCodeId'],
      })
      .optional(),
    confirmToken,
  });
export type GarageReleaseInput = z.infer<typeof garageReleaseSchema>;

// --- Respostas das ações -----------------------------------------------------------

/** Resposta de start-service e operation: a frase pronta para o aviso da tela. */
export interface GarageActionResult {
  workOrderId: string;
  message: string;
}

export interface GaragePartResult extends GarageActionResult {
  /** Pedido criado nesta ação (nulo quando a caixinha B só confirmou a parada). */
  requestId: string | null;
  /** O serviço ficou esperando a peça (sem saldo, ou carro parado). */
  blocksTask: boolean;
  /** A espera de peça do carro foi marcada: a ficha fica em Bacalhau. */
  stopped: boolean;
}

export type GarageReleaseNext = 'CLEANING' | 'REWORK' | 'BLOCKED' | null;

export interface GarageReleaseResult extends GarageActionResult {
  released: boolean;
  /** O que vem depois quando não liberou: limpeza, retrabalho ou outra pendência (na `message`). */
  next: GarageReleaseNext;
}

// --- Planilha ------------------------------------------------------------------------

export interface GarageBoxState {
  checked: boolean;
  enabled: boolean;
}

export interface GarageSheetTask {
  id: string;
  code: string;
  description: string;
  status: TaskStatus;
  /** Reprovado na inspeção e de volta para o mecânico. */
  isRework: boolean;
  technicianId: string | null;
  /** Como a garagem chama o mecânico: o primeiro nome. */
  technicianName: string | null;
  /** Subsistema sugerido para a causa: o constatado, ou o do evento que abriu a ficha. */
  subsystemCode: string | null;
}

export interface GarageSheetRow {
  workOrderId: string;
  workOrderCode: string;
  workOrderStatus: WorkOrderStatus;
  vehicleId: string;
  vehicleCode: string;
  /** C corretiva, P preventiva, L limpeza. */
  typeLetter: 'C' | 'P' | 'L';
  failure: { title: string; detail: string | null };
  /** Falha de segurança (aviso em linha própria, abaixo da falha). */
  isSafety: boolean;
  /** Quando a ficha entrou na garagem (ou foi aberta, com o carro na rua). */
  enteredAt: string;
  /** Início do primeiro serviço. */
  startedAt: string | null;
  /** Previsão de saída. */
  eta: string | null;
  /** Minutos além da previsão; nulo se no prazo, sem previsão ou já liberada. */
  lateMinutes: number | null;
  /** Apelidos dos mecânicos dos serviços da ficha, sem repetir. */
  mechanics: string[];
  status: OfficeStatus;
  /** Etapa dentro do SERVIÇO ("inspeção", "limpeza", "liberar"); nula fora dele. */
  stage: string | null;
  stageKey: WorkOrderStageKey;
  boxes: { O: GarageBoxState; A: GarageBoxState; B: GarageBoxState; L: GarageBoxState };
  /** O próximo passo que a linha destaca. */
  nextStep: 'START' | 'RELEASE' | null;
  releasedAt: string | null;
  tasks: GarageSheetTask[];
  /** Pedidos de peça em aberto (solicitado, separado ou em falta). */
  openPartRequests: number;
  /** Mecânico do último serviço deste carro, para o "Iniciar serviço" já vir preenchido. */
  suggestedTechnician: { id: string; name: string } | null;
}

export interface GarageSheetCounters {
  /** Carros ativos da frota. */
  totalVehicles: number;
  /** Fichas abertas (tudo que não é ENCERRADA). */
  open: number;
  pendente: number;
  servico: number;
  operacao: number;
  aguardando: number;
  bacalhau: number;
  /** Liberadas hoje. */
  encerrada: number;
  /** Fichas com a previsão de saída estourada, por status. */
  late: { total: number; pendente: number; servico: number; operacao: number; aguardando: number; bacalhau: number };
}

export interface GarageSheet {
  generatedAt: string;
  rows: GarageSheetRow[];
  counters: GarageSheetCounters;
}

// --- Painel da peça --------------------------------------------------------------------

export interface GaragePartSuggestion {
  materialId: string;
  code: string;
  description: string;
  unit: string;
  stockQty: number;
  /** Saldo livre: o saldo menos o que outros pedidos em aberto já reservaram. */
  availableQty: number;
  /** Em quantas fichas com o mesmo defeito a peça foi aplicada. */
  timesUsed: number;
}

// --- Painel da liberação -----------------------------------------------------------------

export interface GarageCauseOption {
  code: string;
  name: string;
}

export interface GarageReleaseTask {
  id: string;
  code: string;
  description: string;
  status: TaskStatus;
  /** Falta concluir com a causa. Falso no serviço já concluído (só a inspeção) e no que não tem subsistema. */
  needsCause: boolean;
  subsystemCode: string | null;
  subsystemName: string | null;
  /** Até 6 modos de falha, os mais comuns no sistema primeiro. */
  causes: GarageCauseOption[];
  /** Todos os modos válidos para o subsistema (o que "Outro" abre). */
  allCauses: GarageCauseOption[];
}

export interface GarageReleaseBlocker {
  /** O que falta. */
  what: string;
  /** Quem resolve. */
  who: string;
}

export interface GarageReleaseCheck {
  workOrderId: string;
  workOrderCode: string;
  vehicleCode: string;
  status: OfficeStatus;
  /** Tudo cumprido: basta a senha e "Liberar" (causes vazio, inspection omitida). */
  ready: boolean;
  /** Não vazio: ainda não dá para liberar por esta tela. */
  blockers: GarageReleaseBlocker[];
  /** Subsistema herdado do evento que abriu a ficha. */
  subsystemCode: string | null;
  /** Serviços que o painel mostra: os que faltam concluir e os que faltam inspecionar. */
  tasks: GarageReleaseTask[];
  /**
   * Serviços que ninguém iniciou (ex.: passos da preventiva encaixada). Não impedem a liberação:
   * saem da ficha e voltam como pendência da próxima parada do carro.
   */
  leftover: { id: string; code: string; description: string }[];
  /** Motivos de reprovação da inspeção. */
  rejectionReasons: { id: string; code: string; description: string }[];
  /** A limpeza ainda não terminou: aprovar encerra e inspeciona, e a ficha segue para a limpeza. */
  cleaningPending: boolean;
}

