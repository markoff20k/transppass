import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createPurchaseSchema, UserRole, type CreatePurchaseInput, type PurchaseResult, type Replenishment } from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ReplenishmentService } from './replenishment.service';

const STOCK = [UserRole.ADMIN, UserRole.ESTOQUE] as const;

/**
 * Agenda de reposição (aba Estoque do Almoxarifado): o que repor primeiro e o registro da compra.
 * Mesmo prefixo de /materials; as rotas ficam aqui para o controlador dos pedidos não crescer.
 */
@ApiTags('materiais')
@ApiBearerAuth()
@Controller('materials')
@UseGuards(RolesGuard)
export class ReplenishmentController {
  constructor(private readonly replenishment: ReplenishmentService) {}

  /** Os materiais sem saldo para o que vem pela frente, na ordem em que vão fazer falta. Todo perfil que vê o Estoque. */
  @Get('replenishment')
  agenda(): Promise<Replenishment> {
    return this.replenishment.agenda();
  }

  /** "Compra chegou": a quantidade entra no saldo e a compra se encerra. */
  @Post('purchases/:id/receive')
  @Roles(...STOCK)
  receive(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId: string): Promise<PurchaseResult> {
    return this.replenishment.receivePurchase(id, actorId);
  }

  @Post('purchases/:id/cancel')
  @Roles(...STOCK)
  cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('sub') actorId: string): Promise<PurchaseResult> {
    return this.replenishment.cancelPurchase(id, actorId);
  }

  /** "Informar compra": quantidade e previsão de chegada do material (:id). */
  @Post(':id/purchases')
  @Roles(...STOCK)
  create(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(createPurchaseSchema)) body: CreatePurchaseInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<PurchaseResult> {
    return this.replenishment.createPurchase(id, body, actorId);
  }
}
