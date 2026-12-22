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
  pin: z.string({ required_error: 'Informe o PIN do Líder' }).regex(/^\d{1,12}$/, 'O PIN só tem números'),
});
export type ConfirmLeaderInput = z.infer<typeof confirmLeaderSchema>;

export interface GarageLeader {
  id: string;
  name: string;
  /** Já cadastrou o PIN: sem ele, o Líder não confirma (cadastra em Meu perfil). */
  hasPin: boolean;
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

const mechanicIds = z
  .array(z.string().uuid({ message: 'Escolha o mecânico' }), { required_error: 'Escolha o mecânico' })
  .min(1, 'Escolha ao menos um mecânico')
  .max(12, 'No máximo 12 mecânicos por serviço');

export const garageStartServiceSchema = z
  .object({
    /** Os mecânicos do serviço: um ou vários, todos no mesmo nível. */
    technicianIds: mechanicIds.optional(),
    /** Um mecânico só (forma antiga; vale como technicianIds: [id]). */
    technicianId: z.string().uuid({ message: 'Escolha o mecânico' }).optional(),
    /** Só estes serviços (o "Iniciar" de uma linha da lista). Sem ele, todos os pendentes da ficha. */
    taskIds: z.array(z.string().uuid()).min(1).optional(),
    confirmToken,
  })
  .refine((v) => (v.technicianIds?.length ?? 0) > 0 || !!v.technicianId, { message: 'Escolha o mecânico', path: ['technicianIds'] });
export type GarageStartServiceInput = z.infer<typeof garageStartServiceSchema>;

/** Botão "Mecânicos do serviço": a lista inteira de mecânicos (adiciona, tira e substitui de uma vez). */
export const garageTaskMechanicsSchema = z.object({
  taskId: z.string().uuid(),
  technicianIds: mechanicIds,
  confirmToken,
});
export type GarageTaskMechanicsInput = z.infer<typeof garageTaskMechanicsSchema>;

/** "Concluir" de uma tarefa da lista: o mecânico avisou o Líder, e o Líder conclui. */
export const garageFinishTaskSchema = z.object({
  taskId: z.string().uuid(),
  /** Defeito constatado da tabela da Transppass (tarefa da falha, com subsistema). */
  foundCode: z.string().trim().min(1).max(8).optional(),
  confirmToken,
});
export type GarageFinishTaskInput = z.infer<typeof garageFinishTaskSchema>;

/** Peça "a retirar" (tinha saldo): o Líder confirma pela Garagem que o mecânico recebeu. */
export const garageReceivePartSchema = z.object({
  requestId: z.string().uuid(),
  /** Material controlado por número de série: o número da peça recebida. */
  serialNumber: z.string().trim().min(1).max(64).optional(),
  confirmToken,
});
export type GarageReceivePartInput = z.infer<typeof garageReceivePartSchema>;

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
        z
          .object({
            taskId: z.string().uuid(),
            /** Defeito constatado da tabela da Transppass (o que o painel mostra). */
            foundCode: z.string().trim().min(1).max(8).optional(),
            /** Modo de falha; sem ele vale o modo alegado no evento. */
            failureModeCode: z.enum(FAILURE_MODE_CODES).optional(),
            subsystemCode: z.enum(VMRS_SUBSYSTEM_CODES).optional(),
            position: z.enum(POSITION_CODES).optional(),
          })
          .refine((c) => !!c.foundCode || !!c.failureModeCode, { message: 'Informe o defeito constatado' }),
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
    /** Serviços da corretiva que o Líder marcou como concluídos. Sem a marca, a ficha não se libera. */
    correctiveDone: z.array(z.string().uuid()).default([]),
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
  /** O primeiro dos mecânicos do serviço (compatibilidade); a lista inteira está em `technicians`. */
  technicianId: string | null;
  /** Como a garagem chama os mecânicos: os primeiros nomes, separados por vírgula. */
  technicianName: string | null;
  /** Todos os mecânicos do serviço, no mesmo nível (apelido = primeiro nome). */
  technicians: { id: string; name: string }[];
  /** Subsistema sugerido para a causa: o constatado, ou o do evento que abriu a ficha. */
  subsystemCode: string | null;
  /** Aprovada: o Líder que aprovou na inspeção (nome). */
  approvedBy: string | null;
  /** Serviço da preventiva encaixada (OS ligada à ficha): o código dessa OS. */
  workOrderCode?: string;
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
  /** Quando a ficha entrou na garagem (ou foi aberta, com o carro na rua): ordena a planilha. */
  enteredAt: string;
  /** Abertura: o registro do evento pelo CCO; ficha sem evento, a abertura da ficha. Coluna Data / hora. */
  openedAt: string;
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
  /** Peças com saldo que esperam a confirmação de recebimento ("A retirar"). */
  toWithdraw?: number;
  /** A preventiva encaixada (OS ligada) faz parte da ficha: os ids dessas OS, para os painéis de peça. */
  linkedWorkOrderIds?: string[];
  /** Mecânico do último serviço deste carro, para o "Iniciar serviço" já vir preenchido. */
  suggestedTechnician: { id: string; name: string } | null;
  /**
   * Ficha do histórico importado (antes do sistema): só consulta, sem caixinhas nem ações. Traz a
   * abertura, mas não a entrada na valeta, o início, a previsão nem a liberação.
   */
  historical?: GarageHistoricalInfo;
}

export interface GarageHistoricalInfo {
  /** Tipo da ficha por extenso ("Socorro", "Recolhida anormal"…). */
  kindLabel: string | null;
  /** O que foi feito. */
  actions: string | null;
  /** Matrícula do mecânico. */
  mechanicReg: string | null;
  /** Serviços e componentes registrados na ficha. */
  items: string[];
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
  /** Fichas com a previsão de saída vencida, por status. */
  late: { total: number; pendente: number; servico: number; operacao: number; aguardando: number; bacalhau: number };
}

export interface GarageSheet {
  generatedAt: string;
  rows: GarageSheetRow[];
  counters: GarageSheetCounters;
  /**
   * Presente quando a planilha foi pedida para uma data ou período: as fichas que estiveram na
   * garagem nesses dias (abertas até o fim do período e não liberadas antes do início). O status
   * de cada linha é o de agora; o resumo conta o que aconteceu dentro do período.
   */
  period?: GarageSheetPeriod;
}

export interface GarageSheetPeriod {
  /** AAAA-MM-DD, inclusivo, no horário de São Paulo. */
  from: string;
  to: string;
  /** Fichas no período (todas as linhas). */
  total: number;
  /** Entraram na garagem dentro do período. */
  entered: number;
  /** Liberadas dentro do período. */
  released: number;
  /** Ainda abertas hoje. */
  stillOpen: number;
  /** Fichas do histórico importado abertas no período (fora das contas acima). */
  historical: number;
  /** As fichas do histórico vieram nas linhas (período de até GARAGE_HISTORY_LIST_MAX_DAYS dias). */
  historicalListed: boolean;
}

/** Período mais longo em que as fichas do histórico vêm linha a linha (são ~250 por dia). */
export const GARAGE_HISTORY_LIST_MAX_DAYS = 7;

/** Período mais longo da planilha por data: um trimestre. */
export const GARAGE_PERIOD_MAX_DAYS = 93;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
export const garageSheetQuerySchema = z
  .object({
    from: z.string().regex(ISO_DAY, 'Data inicial inválida').optional(),
    to: z.string().regex(ISO_DAY, 'Data final inválida').optional(),
  })
  .refine((q) => !q.from === !q.to, { message: 'Informe as duas datas' })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'O início precisa vir antes do fim' })
  .refine(
    (q) => !q.from || !q.to || (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 + 1 <= GARAGE_PERIOD_MAX_DAYS,
    { message: `No máximo ${GARAGE_PERIOD_MAX_DAYS} dias por consulta` },
  );
export type GarageSheetQuery = z.infer<typeof garageSheetQuerySchema>;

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

/**
 * O que a triagem oferece para pedir: as peças mais aplicadas no histórico para a mesma
 * falha (ponto de partida, não diagnóstico) e o kit corretivo cadastrado no catálogo.
 */
export interface TriagePartSuggestions {
  suggestions: GaragePartSuggestion[];
  kit: {
    name: string;
    items: { materialId: string; code: string; description: string; unit: string; quantity: number; availableQty: number }[];
  } | null;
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
  /**
   * Serviço da corretiva (a correção da falha), não passo da preventiva encaixada. Ainda aberto,
   * o Líder tem de marcá-lo como concluído para liberar; nunca fica para a próxima parada.
   */
  corrective: boolean;
  /** Retrabalho: o serviço foi reprovado na inspeção e voltou. */
  rework: boolean;
  /** Falta concluir com a causa. Falso no serviço já concluído (só a inspeção) e no que não tem subsistema. */
  needsCause: boolean;
  subsystemCode: string | null;
  subsystemName: string | null;
  /** Até 6 modos de falha, os mais comuns no sistema primeiro. */
  causes: GarageCauseOption[];
  /** Todos os modos válidos para o subsistema (o que "Outro" abre). */
  allCauses: GarageCauseOption[];
  /**
   * Defeitos constatados da tabela da Transppass para o sistema do serviço, os mais vistos nas
   * fichas primeiro (até 6), e a lista inteira do grupo (o que "Outro" abre). Vazio: o painel usa
   * os modos de falha (causes).
   */
  found: GarageCauseOption[];
  allFound: GarageCauseOption[];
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

// --- Alocação dos mecânicos ------------------------------------------------------------

export type GarageMechanicStatus = 'EM_SERVICO' | 'LIVRE';

/** Uma tarefa do mecânico: as abertas nas fichas da garagem e as que ele concluiu hoje. */
export interface GarageMechanicTask {
  taskId: string;
  code: string;
  description: string;
  status: TaskStatus;
  workOrderId: string;
  workOrderCode: string;
  vehicleCode: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface GarageMechanicRow {
  technicianId: string;
  name: string;
  /** Como a garagem chama: o primeiro nome. */
  nickname: string;
  registration: string;
  specialtyName: string;
  status: GarageMechanicStatus;
  /** A tarefa em execução há mais tempo; nula quando está livre. */
  current: GarageMechanicTask | null;
  /** Outras tarefas em execução além da atual. */
  alsoRunning: number;
  /** Em serviço: início da tarefa atual. Livre: fim da última tarefa de hoje (nulo se não fez nenhuma). */
  since: string | null;
  /** Tarefas do dia: concluídas hoje, em execução e a fazer (já designadas a ele). */
  today: { done: number; running: number; todo: number };
  tasks: GarageMechanicTask[];
}

export interface GarageMechanics {
  generatedAt: string;
  counters: {
    total: number;
    busy: number;
    free: number;
    /** Tarefas em execução na garagem. */
    runningTasks: number;
    /** Tarefas a fazer nas fichas da garagem ainda sem mecânico. */
    unassigned: number;
  };
  rows: GarageMechanicRow[];
}
