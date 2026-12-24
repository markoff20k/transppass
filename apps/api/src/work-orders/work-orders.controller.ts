import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  cancelWorkOrderSchema,
  checklistItemSchema,
  cleaningChecklistSchema,
  cleaningDamageSchema,
  damageDecisionSchema,
  createTaskSchema,
  enterWorkOrderSchema,
  finishTaskSchema,
  inspectionSchema,
  maintenanceHistoryQuerySchema,
  openWorkOrderSchema,
  requestCleaningSchema,
  updateEstimateSchema,
  updateTaskSchema,
  UserRole,
  workOrderQuerySchema,
  type CancelWorkOrderInput,
  type ChecklistItemInput,
  type CleaningChecklistInput,
  type CleaningDamageInput,
  type DamageDecisionInput,
  type CleaningQueue,
  type MaintenancePending,
  type CreateTaskInput,
  type EnterWorkOrderInput,
  type FinishTaskInput,
  type InspectionInput,
  type MaintenanceHistoryQuery,
  type MaintenanceHistoryRow,
  type MaintenanceHistorySummary,
  type OpenWorkOrderInput,
  type RequestCleaningInput,
  type Paginated,
  type UpdateEstimateInput,
  type UpdateTaskInput,
  type WorkOrderDetail,
  type WorkOrderOpeningCheck,
  type WorkOrderQuery,
  type WorkOrderSummary,
} from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { WorkOrdersService } from './work-orders.service';
import { MaintenanceHistoryService } from './maintenance-history.service';

/** Quem põe a mão no carro: mecânico, manutenção e o administrador. */
const SHOP_FLOOR = [UserRole.ADMIN, UserRole.MANUTENCAO, UserRole.MECANICO] as const;
/** Quem pede material (o kit da falha também é pedido de material): a oficina e o PCM. */
const MATERIAL_REQUESTERS = [UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO, UserRole.MECANICO] as const;

@ApiTags('ordens de serviço')
@ApiBearerAuth()
@Controller('work-orders')
@UseGuards(RolesGuard)
export class WorkOrdersController {
  constructor(
    private readonly workOrders: WorkOrdersService,
    private readonly history: MaintenanceHistoryService,
  ) {}

  @Get()
  list(
    @Query(new ZodValidationPipe(workOrderQuerySchema)) query: WorkOrderQuery,
  ): Promise<Paginated<WorkOrderSummary>> {
    return this.workOrders.list(query);
  }

  /** Contador do menu: OS abertas e de prazo vencido, a mesma conta do Dashboard. Antes de ':id'. */
  @Get('open-count')
  openCount(): Promise<{ open: number; overdue: number }> {
    return this.workOrders.openCount();
  }

  // --- Histórico do ERP-JB ----------------------------------------------------
  // Fichas importadas das planilhas do cliente (`MaintenanceRecord`), só leitura:
  // não são a OS viva (`WorkOrder`) e não entram nos KPIs da garagem.
  // Precisam vir ANTES de ':id', que usa ParseUUIDPipe e devolveria 400 para "history".

  @Get('history')
  listHistory(
    @Query(new ZodValidationPipe(maintenanceHistoryQuerySchema)) query: MaintenanceHistoryQuery,
  ): Promise<Paginated<MaintenanceHistoryRow>> {
    return this.history.list(query);
  }

  @Get('history/summary')
  historySummary(
    @Query(new ZodValidationPipe(maintenanceHistoryQuerySchema)) query: MaintenanceHistoryQuery,
  ): Promise<MaintenanceHistorySummary> {
    return this.history.summary(query);
  }

  /** A tela Limpeza: carros com a OS encerrada tecnicamente, à espera de limpeza ou da liberação. */
  /** Pendências da Manutenção: tudo o que espera a oficina, do mais urgente ao menos. */
  @Get('maintenance-pending')
  @Roles(UserRole.ADMIN, UserRole.MANUTENCAO, UserRole.PCM, UserRole.INSPETOR, UserRole.MECANICO)
  maintenancePending(): Promise<MaintenancePending> {
    return this.workOrders.maintenancePending();
  }

  @Get('cleanings')
  @Roles(UserRole.ADMIN, UserRole.LIMPEZA, UserRole.MANUTENCAO, UserRole.PCM, UserRole.INSPETOR, UserRole.CCO)
  listCleanings(): Promise<CleaningQueue> {
    return this.workOrders.listCleanings();
  }

  /** "Solicitar limpeza": a OS de limpeza. CCO, PCM e Manutenção pedem; a liberação segue da Manutenção. */
  @Post('cleaning-request')
  @Roles(UserRole.ADMIN, UserRole.CCO, UserRole.PCM, UserRole.MANUTENCAO)
  requestCleaning(
    @Body(new ZodValidationPipe(requestCleaningSchema)) body: RequestCleaningInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.requestCleaning(body, actorId);
  }

  /** "Nova OS": o que impede abrir uma OS para o carro, antes de enviar o formulário. */
  @Get('opening/:vehicleId')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO)
  openingCheck(@Param('vehicleId', ParseUUIDPipe) vehicleId: string): Promise<WorkOrderOpeningCheck> {
    return this.workOrders.openingCheck(vehicleId);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<WorkOrderDetail> {
    return this.workOrders.findOne(id);
  }

  @Post()
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO)
  open(
    @Body(new ZodValidationPipe(openWorkOrderSchema)) body: OpenWorkOrderInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.open(body, actorId);
  }

  /** O carro chegou: a OS sinalizada passa a contar (relógio, previsão e fila). */
  @Post(':id/enter')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO)
  enter(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(enterWorkOrderSchema)) body: EnterWorkOrderInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.enter(id, body, actorId);
  }

  /** Só a OS que ainda aguarda a entrada do carro pode ser cancelada. */
  @Post(':id/cancel')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO)
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(cancelWorkOrderSchema)) body: CancelWorkOrderInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.cancel(id, body, actorId);
  }

  /** "Executar junto": o serviço sinalizado passa para a OS que já segura o carro. */
  @Post(':id/merge')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO)
  merge(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId: string): Promise<WorkOrderDetail> {
    return this.workOrders.merge(id, actorId);
  }

  @Patch(':id/estimate')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO)
  updateEstimate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateEstimateSchema)) body: UpdateEstimateInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.updateEstimate(id, body, actorId);
  }

  /** Início do atendimento: tira o carro da fila; as sub-OS vêm durante o serviço. */
  @Post(':id/start')
  @Roles(...SHOP_FLOOR, UserRole.PCM)
  start(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.start(id, actorId);
  }

  // --- Sub-OS (RF-18) -------------------------------------------------------

  @Post(':id/tasks')
  @Roles(...SHOP_FLOOR, UserRole.PCM)
  addTask(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(createTaskSchema)) body: CreateTaskInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.addTask(id, body, actorId);
  }

  /** OS aberta sem o item do evento: cria o S01 a partir da falha registrada. */
  @Post(':id/event-task')
  @Roles(...SHOP_FLOOR, UserRole.PCM)
  addEventTask(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.addEventTask(id, actorId);
  }

  @Patch('tasks/:taskId')
  @Roles(...SHOP_FLOOR, UserRole.PCM)
  updateTask(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(updateTaskSchema)) body: UpdateTaskInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.updateTask(taskId, body, actorId);
  }

  @Post('tasks/:taskId/start')
  @Roles(...SHOP_FLOOR)
  startTask(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.startTask(taskId, actorId);
  }

  @Patch('checklist/:itemId')
  @Roles(...SHOP_FLOOR)
  toggleChecklist(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body(new ZodValidationPipe(checklistItemSchema)) body: ChecklistItemInput,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.toggleChecklistItem(itemId, body);
  }

  @Post('tasks/:taskId/finish')
  @Roles(...SHOP_FLOOR)
  finishTask(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(finishTaskSchema)) body: FinishTaskInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.finishTask(taskId, body, actorId);
  }

  // --- Portão 1 (RF-19) -----------------------------------------------------

  @Post(':id/tech-close')
  @Roles(UserRole.ADMIN, UserRole.MANUTENCAO)
  techClose(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.techClose(id, actorId);
  }

  // --- Portão 2: inspeção (RF-20) -------------------------------------------

  @Post('tasks/:taskId/inspect')
  @Roles(UserRole.ADMIN, UserRole.INSPETOR)
  inspect(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Body(new ZodValidationPipe(inspectionSchema)) body: InspectionInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.inspect(taskId, body, actorId);
  }

  // --- Limpeza (RF-21) ------------------------------------------------------

  @Post(':id/cleaning/start')
  @Roles(UserRole.ADMIN, UserRole.LIMPEZA, UserRole.MANUTENCAO)
  startCleaning(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.startCleaning(id, actorId);
  }

  @Patch('cleaning/checklist/:itemId')
  @Roles(UserRole.ADMIN, UserRole.LIMPEZA, UserRole.MANUTENCAO)
  toggleCleaningItem(
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body(new ZodValidationPipe(cleaningChecklistSchema)) body: CleaningChecklistInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.toggleCleaningItem(itemId, body.isChecked, actorId);
  }

  @Post(':id/cleaning/finish')
  @Roles(UserRole.ADMIN, UserRole.LIMPEZA, UserRole.MANUTENCAO)
  finishCleaning(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.finishCleaning(id, actorId);
  }

  @Post(':id/cleaning/damage')
  @Roles(UserRole.ADMIN, UserRole.LIMPEZA, UserRole.MANUTENCAO)
  reportDamage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(cleaningDamageSchema)) body: CleaningDamageInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.reportCleaningDamage(id, body, actorId);
  }

  /** A Manutenção decide a avaria da limpeza: consertar agora ou deixar para a preventiva. */
  @Post('cleaning/damage/:reportId/decide')
  @Roles(UserRole.ADMIN, UserRole.MANUTENCAO)
  decideDamage(
    @Param('reportId', ParseUUIDPipe) reportId: string,
    @Body(new ZodValidationPipe(damageDecisionSchema)) body: DamageDecisionInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.decideDamage(reportId, body, actorId);
  }

  // --- Liberação (RF-22) ----------------------------------------------------

  /**
   * O RolesGuard já barra quem não é Manutenção, mas o serviço confere de novo:
   * a exclusividade da liberação é regra de negócio (RN-04), não configuração
   * de rota, e não pode depender de quem montou o decorator.
   */
  @Post(':id/release')
  @Roles(UserRole.ADMIN, UserRole.MANUTENCAO)
  release(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') actorId: string,
    @CurrentUser('role') actorRole: UserRole,
  ): Promise<WorkOrderDetail> {
    return this.workOrders.release(id, actorId, actorRole);
  }

  /** Kaizen 2 — solicita ao Estoque o kit corretivo da falha, item a item, para a sub-OS. */
  @Post('tasks/:id/request-kit')
  @Roles(...MATERIAL_REQUESTERS)
  requestKit(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId: string): Promise<WorkOrderDetail> {
    return this.workOrders.requestCorrectiveKit(id, actorId);
  }
}
