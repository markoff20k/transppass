import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  confirmReceiptSchema,
  createPoolComponentSchema,
  deliverKitSchema,
  deliverMaterialSchema,
  deliverPartialSchema,
  kitUsedSchema,
  loanToolSchema,
  materialQuerySchema,
  poolMovementSchema,
  requestMaterialSchema,
  returnKitSchema,
  separateMaterialSchema,
  UserRole,
  waitForPartSchema,
  type ConfirmReceiptInput,
  type CreatePoolComponentInput,
  type DeliverKitInput,
  type DeliverMaterialInput,
  type DeliverPartialInput,
  type KitDeliveryResult,
  type KitQueueRow,
  type KitReturnResult,
  type KitUsedInput,
  type LoanToolInput,
  type MaterialOption,
  type MaterialQuery,
  type MaterialQueue,
  type MaterialRequestRow,
  type PoolComponentRow,
  type PoolMovementInput,
  type RequestMaterialInput,
  type ReturnKitInput,
  type SeparateMaterialInput,
  type KanbanRow,
  type ToolRow,
  type WaitForPartInput,
} from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { MaterialsService } from './materials.service';
import { KitQueueService } from './kit-queue.service';

const STOCK = [UserRole.ADMIN, UserRole.ESTOQUE] as const;
const SHOP_FLOOR = [UserRole.ADMIN, UserRole.MANUTENCAO, UserRole.MECANICO] as const;
/** Quem pede material: a oficina e o PCM, este também na triagem (MATERIAL_REQUEST_ROLES no shared). */
const REQUESTERS = [UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO, UserRole.MECANICO] as const;

@ApiTags('materiais')
@ApiBearerAuth()
@Controller('materials')
@UseGuards(RolesGuard)
export class MaterialsController {
  constructor(
    private readonly materials: MaterialsService,
    private readonly kitQueue: KitQueueService,
  ) {}

  @Get('catalog')
  listMaterials(): Promise<MaterialOption[]> {
    return this.materials.listMaterials();
  }

  /** Fila única de solicitações — o que o Estoque abre de manhã. */
  @Get('requests')
  list(
    @Query(new ZodValidationPipe(materialQuerySchema)) query: MaterialQuery,
  ): Promise<MaterialRequestRow[]> {
    return this.materials.list(query);
  }

  /** A fila do balcão (aba Fila e Modo TV do Almoxarifado): pedidos em aberto, kits das paradas e entregas de hoje. */
  @Get('queue')
  queue(): Promise<MaterialQueue> {
    return this.kitQueue.queue();
  }

  // --- Kit da preventiva na fila (:id = a separação do kit) -------------------

  /** Separa o kit: não baixa saldo; a baixa é na entrega. */
  @Post('kits/:id/separate')
  @Roles(...STOCK)
  separateKit(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId: string): Promise<KitQueueRow> {
    return this.kitQueue.separate(id, actorId);
  }

  /** Entrega o kit na valeta: baixa o saldo de cada item e registra quem recebeu. */
  @Post('kits/:id/deliver')
  @Roles(...STOCK)
  deliverKit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(deliverKitSchema)) body: DeliverKitInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<KitDeliveryResult> {
    return this.kitQueue.deliver(id, body, actorId);
  }

  /** "Informar prazo" do item do kit sem saldo: o kit fica aguardando a peça. */
  @Post('kits/:id/items/:materialId/wait')
  @Roles(...STOCK)
  waitForKitItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('materialId', ParseUUIDPipe) materialId: string,
    @Body(new ZodValidationPipe(waitForPartSchema)) body: WaitForPartInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<KitQueueRow> {
    return this.kitQueue.waitForItem(id, materialId, body, actorId);
  }

  /** "Peça chegou" do item do kit: entra no saldo e o kit volta a poder ser separado. */
  @Post('kits/:id/items/:materialId/arrived')
  @Roles(...STOCK)
  kitItemArrived(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('materialId', ParseUUIDPipe) materialId: string,
    @CurrentUser('sub') actorId: string,
  ): Promise<KitQueueRow> {
    return this.kitQueue.itemArrived(id, materialId, actorId);
  }

  /**
   * "Devolver kit": o kit entregue de uma parada cancelada volta ao saldo, uma vez só. Com `items`,
   * volta a quantidade informada de cada item; o resto fica registrado como usado.
   */
  @Post('kits/:id/return')
  @Roles(...STOCK)
  returnKit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(returnKitSchema)) body: ReturnKitInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<KitReturnResult> {
    return this.kitQueue.returnKit(id, actorId, body);
  }

  /** "Kit foi usado": o kit entregue foi consumido na oficina; sai da fila de devolução sem mexer no saldo. */
  @Post('kits/:id/used')
  @Roles(...STOCK)
  kitUsed(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(kitUsedSchema)) body: KitUsedInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<KitReturnResult> {
    return this.kitQueue.markUsed(id, actorId, body);
  }

  @Get('requests/:id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<MaterialRequestRow> {
    return this.materials.findOne(id);
  }

  @Post('requests')
  @Roles(...REQUESTERS)
  request(
    @Body(new ZodValidationPipe(requestMaterialSchema)) body: RequestMaterialInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<MaterialRequestRow> {
    return this.materials.request(body, actorId);
  }

  @Post('requests/:id/separate')
  @Roles(...STOCK)
  separate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(separateMaterialSchema)) body: SeparateMaterialInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<MaterialRequestRow> {
    return this.materials.separate(id, body, actorId);
  }

  /** "Material chegou": a peça em falta entrou no almoxarifado; a OS deixa de esperar peça. */
  @Post('requests/:id/arrived')
  @Roles(...STOCK)
  arrived(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId: string): Promise<MaterialRequestRow> {
    return this.materials.arrived(id, actorId);
  }

  @Post('requests/:id/deliver')
  @Roles(...STOCK)
  deliver(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(deliverMaterialSchema)) body: DeliverMaterialInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<MaterialRequestRow> {
    return this.materials.deliver(id, body, actorId);
  }

  /**
   * Entrega parcial: o saldo livre cobre só uma parte do pedido. Sai o que há, e o restante vira
   * um pedido novo para o mesmo serviço. Devolve o pedido do restante.
   */
  @Post('requests/:id/deliver-partial')
  @Roles(...STOCK)
  deliverPartial(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(deliverPartialSchema)) body: DeliverPartialInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<MaterialRequestRow> {
    return this.materials.deliverPartial(id, body, actorId);
  }

  /** Peça "a retirar": quem pede é quem confirma o recebimento, na OS. */
  @Post('requests/:id/confirm-receipt')
  @Roles(...SHOP_FLOOR)
  confirmReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(confirmReceiptSchema)) body: ConfirmReceiptInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<MaterialRequestRow> {
    return this.materials.confirmReceipt(id, body, actorId);
  }

  @Post('requests/:id/wait-for-part')
  @Roles(...STOCK)
  waitForPart(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(waitForPartSchema)) body: WaitForPartInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<MaterialRequestRow> {
    return this.materials.waitForPart(id, body, actorId);
  }

  /**
   * Escalonamento por prazo vencido. Endpoint em vez de job porque a
   * infraestrutura de agendamento é questão aberta do PRD (seção 12).
   */
  @Post('escalate-overdue')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.ESTOQUE)
  escalate(): Promise<{ escalated: number }> {
    return this.materials.escalateOverdue();
  }

  // --- Pool rotativo (RF-26) ------------------------------------------------

  @Get('pool')
  listPool(): Promise<PoolComponentRow[]> {
    return this.materials.listPool();
  }

  @Post('pool')
  @Roles(...STOCK)
  createPoolComponent(
    @Body(new ZodValidationPipe(createPoolComponentSchema)) body: CreatePoolComponentInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<PoolComponentRow> {
    return this.materials.createPoolComponent(body, actorId);
  }

  @Post('pool/:id/move')
  @Roles(...STOCK, UserRole.MANUTENCAO, UserRole.MECANICO)
  movePoolComponent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(poolMovementSchema)) body: PoolMovementInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<PoolComponentRow> {
    return this.materials.movePoolComponent(id, body, actorId);
  }

  // --- Ferramentas (RF-28) --------------------------------------------------

  @Get('tools')
  listTools(): Promise<ToolRow[]> {
    return this.materials.listTools();
  }

  @Get('kanban')
  listKanban(): Promise<KanbanRow[]> {
    return this.materials.listKanban();
  }

  @Post('tools/loan')
  @Roles(...STOCK, UserRole.MANUTENCAO, UserRole.MECANICO)
  loanTool(
    @Body(new ZodValidationPipe(loanToolSchema)) body: LoanToolInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<ToolRow[]> {
    return this.materials.loanTool(body, actorId);
  }

  @Post('tools/:id/return')
  @Roles(...STOCK, UserRole.MANUTENCAO, UserRole.MECANICO)
  returnTool(@Param('id', ParseUUIDPipe) id: string): Promise<ToolRow[]> {
    return this.materials.returnTool(id);
  }
}
