import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  fieldEstimateSchema,
  type FieldEstimateInput,
  createEventSchema,
  dispatchFieldServiceSchema,
  eventQuerySchema,
  fieldOutcomeSchema,
  fieldStepSchema,
  triageSchema,
  updateEventSchema,
  UserRole,
  type CreateEventInput,
  type UpdateEventInput,
  type DispatchFieldServiceInput,
  type EventQuery,
  type EventsSummary,
  type FailureEventSummary,
  type FieldOutcomeInput,
  type FieldStepInput,
  type Paginated,
  type TriageInput,
} from '@app/shared';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { EventsService } from './events.service';

@ApiTags('eventos')
@ApiBearerAuth()
@Controller('events')
@UseGuards(RolesGuard)
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  list(
    @Query(new ZodValidationPipe(eventQuerySchema)) query: EventQuery,
  ): Promise<Paginated<FailureEventSummary>> {
    return this.events.list(query);
  }

  /** Os números do topo da tela, contados sobre toda a base e não sobre a página. */
  @Get('summary')
  summary(): Promise<EventsSummary> {
    return this.events.summary();
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<FailureEventSummary> {
    return this.events.findOne(id);
  }

  /** RF-01 — o CCO registra em segundos, com o catálogo ajudando. */
  @Post()
  @Roles(UserRole.ADMIN, UserRole.CCO, UserRole.PCM, UserRole.MANUTENCAO, UserRole.INSPETOR, UserRole.LIMPEZA)
  create(
    @Body(new ZodValidationPipe(createEventSchema)) body: CreateEventInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<FailureEventSummary> {
    return this.events.create(body, actorId);
  }

  /**
   * Correção do evento. Os perfis do registro; o que cada um pode mudar depende
   * do estado do evento e é conferido no serviço (`eventEditScope`).
   */
  @Patch(':id')
  @Roles(UserRole.ADMIN, UserRole.CCO, UserRole.PCM, UserRole.MANUTENCAO, UserRole.INSPETOR, UserRole.LIMPEZA)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateEventSchema)) body: UpdateEventInput,
    @CurrentUser('sub') actorId: string,
    @CurrentUser('role') role: UserRole,
  ): Promise<FailureEventSummary> {
    return this.events.update(id, body, actorId, role);
  }

  /** RF-03 — a triagem é do PCM: é ele quem gere os eventos. */
  @Post(':id/triage')
  @Roles(UserRole.ADMIN, UserRole.PCM)
  triage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(triageSchema)) body: TriageInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<FailureEventSummary> {
    return this.events.triage(id, body, actorId);
  }

  // --- Socorro em campo (RF-04) ---------------------------------------------

  @Post(':id/field/dispatch')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.CCO, UserRole.SOCORRO)
  dispatch(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(dispatchFieldServiceSchema)) body: DispatchFieldServiceInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<FailureEventSummary> {
    return this.events.dispatch(id, body, actorId);
  }

  @Post(':id/field/step')
  @Roles(UserRole.ADMIN, UserRole.SOCORRO, UserRole.PCM)
  step(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(fieldStepSchema)) body: FieldStepInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<FailureEventSummary> {
    return this.events.fieldStep(id, body, actorId);
  }

  /** Item 16: o técnico confirma ou ajusta o tempo estimado do reparo. */
  @Post(':id/field/estimate')
  @Roles(UserRole.ADMIN, UserRole.SOCORRO, UserRole.PCM, UserRole.CCO)
  estimate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(fieldEstimateSchema)) body: FieldEstimateInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<FailureEventSummary> {
    return this.events.fieldEstimate(id, body, actorId);
  }

  @Post(':id/field/outcome')
  @Roles(UserRole.ADMIN, UserRole.SOCORRO, UserRole.PCM)
  outcome(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(fieldOutcomeSchema)) body: FieldOutcomeInput,
    @CurrentUser('sub') actorId: string,
  ): Promise<FailureEventSummary> {
    return this.events.fieldOutcome(id, body, actorId);
  }
}
