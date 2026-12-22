import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  UserRole,
  garageOperationSchema,
  garagePartSchema,
  garageFinishTaskSchema,
  garageReceivePartSchema,
  garageReleaseSchema,
  garageSheetQuerySchema,
  garageStartServiceSchema,
  garageTaskMechanicsSchema,
  type GarageTaskMechanicsInput,
  type GarageActionResult,
  type GarageFinishTaskInput,
  type GarageReceivePartInput,
  type GarageLeader,
  type GarageMechanics,
  type GarageOperationInput,
  type GaragePartInput,
  type GaragePartResult,
  type GaragePartSuggestion,
  type TriagePartSuggestions,
  type GarageReleaseCheck,
  type GarageReleaseInput,
  type GarageReleaseResult,
  type GarageSheet,
  type GarageSheetQuery,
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

  /** Alocação dos mecânicos: quem está em qual carro e tarefa, quem está livre e a carga do dia. */
  @Get('mechanics')
  mechanics(): Promise<GarageMechanics> {
    return this.garage.mechanics();
  }

  /** Sem datas, a garagem de agora; com `from` e `to` (AAAA-MM-DD), as fichas daqueles dias. */
  @Get('sheet')
  sheet(@Query(new ZodValidationPipe(garageSheetQuerySchema)) query: GarageSheetQuery): Promise<GarageSheet> {
    return this.garage.sheet(query.from && query.to ? { from: query.from, to: query.to } : undefined);
  }

  /** Triagem: peças sugeridas pela falha (histórico do mesmo defeito) e o kit corretivo do catálogo. */
  @Get('events/:eventId/part-suggestions')
  eventPartSuggestions(@Param('eventId', ParseUUIDPipe) eventId: string): Promise<TriagePartSuggestions> {
    return this.garage.eventPartSuggestions(eventId);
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

  /** "Mecânicos do serviço": a lista inteira (adiciona, tira, substitui), com o PIN do Líder. */
  @Post(':workOrderId/task-mechanics')
  @HttpCode(HttpStatus.OK)
  setTaskMechanics(
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(garageTaskMechanicsSchema)) body: GarageTaskMechanicsInput,
    @CurrentUser('sub') sessionUserId: string,
  ): Promise<GarageActionResult> {
    return this.garage.setTaskMechanics(workOrderId, body, sessionUserId);
  }

  /** "Confirmar recebimento" da peça a retirar, com a senha do Líder. */
  @Post(':workOrderId/receive-part')
  @HttpCode(HttpStatus.OK)
  receivePart(
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(garageReceivePartSchema)) body: GarageReceivePartInput,
    @CurrentUser('sub') sessionUserId: string,
  ): Promise<GarageActionResult> {
    return this.garage.receivePart(workOrderId, body, sessionUserId);
  }

  /** "Concluir" de uma tarefa da lista da ficha, com a senha do Líder. */
  @Post(':workOrderId/finish-task')
  @HttpCode(HttpStatus.OK)
  finishTask(
    @Param('workOrderId', ParseUUIDPipe) workOrderId: string,
    @Body(new ZodValidationPipe(garageFinishTaskSchema)) body: GarageFinishTaskInput,
    @CurrentUser('sub') sessionUserId: string,
  ): Promise<GarageActionResult> {
    return this.garage.finishTask(workOrderId, body, sessionUserId);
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
