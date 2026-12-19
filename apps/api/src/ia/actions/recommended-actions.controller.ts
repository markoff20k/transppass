import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  confirmRecommendedActionSchema,
  dismissRecommendedActionSchema,
  type ConfirmRecommendedActionInput,
  type DismissRecommendedActionInput,
  type RecommendedAction,
  type RecommendedActions,
} from '@app/shared';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { RecommendedActionsService } from './recommended-actions.service';

/**
 * Ações recomendadas da tela Preventiva. Qualquer perfil vê e confirma (decisão de 19/12/2026);
 * a confirmação dispara o fluxo de sempre em nome de quem confirmou. Fica em /actions, fora de
 * /ia, para a gravação avisar as outras telas ao vivo.
 */
@ApiTags('ações recomendadas')
@ApiBearerAuth()
@Controller('actions')
export class RecommendedActionsController {
  constructor(private readonly actions: RecommendedActionsService) {}

  @Get()
  @ApiOperation({ summary: 'As ações recomendadas abertas, o ganho de cada uma, o resumo e as decididas nos últimos 7 dias' })
  list(): Promise<RecommendedActions> {
    return this.actions.list();
  }

  @Post('refresh')
  @ApiOperation({ summary: 'Roda a análise agora (o botão Atualizar); sem ele, roda a cada 2 h' })
  async refresh(): Promise<RecommendedActions> {
    await this.actions.refresh();
    return this.actions.list();
  }

  @Post(':id/confirm')
  @ApiOperation({ summary: 'Confirma a ação: dispara o fluxo (Encaixar preventiva, Nova OS, parada programada ou aviso ao Almoxarifado)' })
  confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(confirmRecommendedActionSchema)) body: ConfirmRecommendedActionInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<RecommendedAction> {
    return this.actions.confirm(id, body, actorId);
  }

  @Post(':id/dismiss')
  @ApiOperation({ summary: 'Dispensa a ação, com o motivo; ela não volta por 30 dias' })
  dismiss(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(dismissRecommendedActionSchema)) body: DismissRecommendedActionInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<RecommendedAction> {
    return this.actions.dismiss(id, body, actorId);
  }
}
