import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  UserRole,
  garageOperationSchema,
  garagePartSchema,
  garageReleaseSchema,
  garageStartServiceSchema,
  type GarageActionResult,
  type GarageLeader,
  type GarageOperationInput,
  type GaragePartInput,
  type GaragePartResult,
  type GaragePartSuggestion,
  type GarageReleaseCheck,
  type GarageReleaseInput,
  type GarageReleaseResult,
  type GarageSheet,
  type GarageStartServiceInput,
} from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { LeaderConfirmService } from '../auth/leader-confirm.service';
import { GarageService } from './garage.service';

/**
 * Garagem: a planilha da oficina. Abre para os perfis que já abrem a tela da Garagem. As
 * ações pedem, além da sessão, o token de confirmação do Líder no corpo (`confirmToken`,
 * de POST /auth/confirm): o autor gravado é o Líder, não quem está com a sessão aberta.
 */
@ApiTags('garage')
@ApiBearerAuth()
@Controller('garage')
@UseGuards(RolesGuard)
@Roles(UserRole.ADMIN, UserRole.PCM, UserRole.MANUTENCAO, UserRole.PLANTAO)
export class GarageController {
  constructor(
    private readonly garage: GarageService,
    private readonly leaderConfirm: LeaderConfirmService,
  ) {}

  /** Quem pode confirmar: o seletor "Líder: fulano" dos painéis. */
  @Get('leaders')
  leaders(): Promise<GarageLeader[]> {
    return this.leaderConfirm.leaders();
  }

  @Get('sheet')
  sheet(): Promise<GarageSheet> {
    return this.garage.sheet();
  }

  @Get(':workOrderId/part-suggestions')
  partSuggestions(@Param('workOrderId', ParseUUIDPipe) workOrderId: string): Promise<GaragePartSuggestion[]> {
    return this.garage.partSuggestions(workOrderId);
  }

  @Get(':workOrderId/release-check')
  releaseCheck(@Param('workOrderId', ParseUUIDPipe) workOrderId: string): Promise<GarageReleaseCheck> {
    return this.garage.releaseCheck(workOrderId);
  }

  @Post(':workOrderId/start-service')
  @HttpCode(HttpStatus.OK)
  startService(
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(garageStartServiceSchema)) body: GarageStartServiceInput,
    @CurrentUser('sub') sessionUserId: string,
  ): Promise<GarageActionResult> {
    return this.garage.startService(workOrderId, body, sessionUserId);
  }

  /** Caixinha O: o carro sai para rodar com a ficha aberta (on) ou voltou (off). */
  @Post(':workOrderId/operation')
  @HttpCode(HttpStatus.OK)
  operation(
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(garageOperationSchema)) body: GarageOperationInput,
    @CurrentUser('sub') sessionUserId: string,
  ): Promise<GarageActionResult> {
    return this.garage.operation(workOrderId, body, sessionUserId);
  }

  /** Caixinhas A (falta peça) e B (carro parado por falta de peça). */
  @Post(':workOrderId/part')
  @HttpCode(HttpStatus.OK)
  part(
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(garagePartSchema)) body: GaragePartInput,
    @CurrentUser('sub') sessionUserId: string,
  ): Promise<GaragePartResult> {
    return this.garage.part(workOrderId, body, sessionUserId);
  }

  /** Caixinha L: conclui com a causa, encerra, inspeciona e libera. */
  @Post(':workOrderId/release')
  @HttpCode(HttpStatus.OK)
  release(
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(garageReleaseSchema)) body: GarageReleaseInput,
    @CurrentUser('sub') sessionUserId: string,
  ): Promise<GarageReleaseResult> {
    return this.garage.release(workOrderId, body, sessionUserId);
  }
}
