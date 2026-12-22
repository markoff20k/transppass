import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  availabilityCarsQuerySchema,
  availabilityDaysQuerySchema,
  topFailuresQuerySchema,
  foundDefectsQuerySchema,
  maintenanceCostQuerySchema,
  criticalCarsQuerySchema,
  availabilityHoursQuerySchema,
  dashboardQuerySchema,
  impactQuerySchema,
  mkbfImpactQuerySchema,
  mkbfSeriesQuerySchema,
  preventiveBurndownQuerySchema,
  preventiveGoalSchema,
  widgetQuerySchema,
  UserRole,
  type AvailabilityCars,
  type AvailabilityCarsQuery,
  type AvailabilityDays,
  type AvailabilityImpact,
  type ImpactQuery,
  type MkbfImpactQuery,
  type MkbfImpact,
  type DashboardDowntime,
  type DashboardEventsSeries,
  type DashboardRecentEvents,
  type TopFailures,
  type TopFailuresQuery,
  type FoundDefects,
  type FoundDefectsQuery,
  type MaintenanceCost,
  type MaintenanceCostQuery,
  type CriticalCars,
  type CriticalCarsQuery,
  type AvailabilityDaysQuery,
  type AvailabilityHours,
  type AvailabilityHoursQuery,
  type DashboardData,
  type DashboardNotices,
  type DashboardQuery,
  type DashboardWidget,
  type FleetFacetVehicle,
  type GarageFlow,
  type MkbfSeries,
  type MkbfSeriesQuery,
  type PreventiveBurndown,
  type PreventiveBurndownQuery,
  type PreventiveGoalInput,
  type PreventiveRange,
  type WidgetQuery,
} from '@app/shared';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { RolesGuard } from '../auth/guards/roles.guard';
import { DashboardService } from './dashboard.service';
import { NoticesService } from './notices.service';
import { WidgetsService } from './widgets.service';
import { ImpactService } from './impact.service';
import { PreventiveBurndownService } from './preventive-burndown.service';
import { FoundDefectsService } from './found-defects.service';
import { MaintenanceCostService } from './maintenance-cost.service';
import { CriticalCarsService } from './critical-cars.service';
import { GarageFlowService } from './garage-flow.service';

@ApiTags('dashboard')
@ApiBearerAuth()
@Controller('dashboard')
@UseGuards(RolesGuard)
export class DashboardController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly noticesService: NoticesService,
    private readonly widgets: WidgetsService,
    private readonly impact: ImpactService,
    private readonly preventiveBurndownService: PreventiveBurndownService,
    private readonly foundDefectsService: FoundDefectsService,
    private readonly maintenanceCostService: MaintenanceCostService,
    private readonly criticalCarsService: CriticalCarsService,
    private readonly garageFlow: GarageFlowService,
  ) {}

  /** A foto da garagem numa chamada so — tela inicial apos o login. */
  @Get()
  build(
    @Query(new ZodValidationPipe(dashboardQuerySchema)) query: DashboardQuery,
  ): Promise<DashboardData> {
    return this.dashboard.build(query);
  }

  /** Fluxo da garagem agora: os carros fora da rua em cada etapa, os atrasados e o gargalo (mesma frota do anel). */
  @Get('flow')
  flow(): Promise<GarageFlow> {
    return this.garageFlow.build();
  }

  /** Letreiro do Dashboard: fatos em andamento (socorro, SLA de OS e peça, fila, reserva, preventiva), uma linha cada. */
  @Get('notices')
  notices(): Promise<DashboardNotices> {
    return this.noticesService.build();
  }

  /** Série do MKBF por dia ou por mês para o período escolhido no cartão. */
  @Get('mkbf-series')
  mkbfSeries(
    @Query(new ZodValidationPipe(mkbfSeriesQuerySchema)) query: MkbfSeriesQuery,
  ): Promise<MkbfSeries> {
    return this.dashboard.mkbfSeriesRange(query);
  }

  /** Quebras por hora, dia ou semana num intervalo (card "Quebras por…"). */
  @Get('events-series')
  eventsSeries(@Query(new ZodValidationPipe(availabilityDaysQuerySchema)) query: AvailabilityDaysQuery): Promise<DashboardEventsSeries> {
    return this.dashboard.eventsSeries(query);
  }

  /** As 10 falhas que mais derrubaram carro no período, por defeito do CCO ou código (card "Top 10 falhas"). */
  @Get('top-failures')
  topFailures(@Query(new ZodValidationPipe(topFailuresQuerySchema)) query: TopFailuresQuery): Promise<TopFailures> {
    return this.dashboard.topFailures(query);
  }

  /** Defeitos constatados nas fichas do período por família de defeito semelhante (cartão "Defeitos constatados"). */
  @Get('found-defects')
  foundDefects(@Query(new ZodValidationPipe(foundDefectsQuerySchema)) query: FoundDefectsQuery): Promise<FoundDefects> {
    return this.foundDefectsService.build(query);
  }

  /** Custo das peças do período, preventiva × On-Condition × corretiva, com o custo por km (cartão "Custo de manutenção"). */
  @Get('maintenance-cost')
  maintenanceCost(@Query(new ZodValidationPipe(maintenanceCostQuerySchema)) query: MaintenanceCostQuery): Promise<MaintenanceCost> {
    return this.maintenanceCostService.build(query);
  }

  /** Os carros que mais pesam no período (quebras, custo corretivo, reincidência, horas paradas) e quanto concentram da frota (cartão "Carros críticos"). */
  @Get('critical-cars')
  criticalCars(@Query(new ZodValidationPipe(criticalCarsQuerySchema)) query: CriticalCarsQuery): Promise<CriticalCars> {
    return this.criticalCarsService.build(query);
  }

  /** Últimos 6 eventos de um intervalo, recuando ao último dia com evento (card "Últimos eventos"). */
  @Get('recent-events')
  recentEvents(@Query(new ZodValidationPipe(availabilityDaysQuerySchema)) query: AvailabilityDaysQuery): Promise<DashboardRecentEvents> {
    return this.dashboard.recentEvents(query);
  }

  /** Tempo parado por causa das OS liberadas num intervalo (card "Tempo parado por causa"). */
  @Get('downtime')
  downtime(@Query(new ZodValidationPipe(availabilityDaysQuerySchema)) query: AvailabilityDaysQuery): Promise<DashboardDowntime> {
    return this.dashboard.downtime(query);
  }

  /** Disponibilidade dia a dia num intervalo (eixo em dias quando o período tem vários). */
  @Get('availability-days')
  availabilityDays(@Query(new ZodValidationPipe(availabilityDaysQuerySchema)) query: AvailabilityDaysQuery): Promise<AvailabilityDays> {
    return this.dashboard.availabilityDays(query);
  }

  /** Disponibilidade por hora: média de uma janela e a curva de um dia. */
  @Get('availability-hours')
  availabilityHours(
    @Query(new ZodValidationPipe(availabilityHoursQuerySchema)) query: AvailabilityHoursQuery,
  ): Promise<AvailabilityHours> {
    return this.dashboard.availabilityHours(query);
  }

  /** Os carros por trás da disponibilidade de um dia: retidos, quebras do dia, reserva e imobilizados. */
  @Get('availability-cars')
  availabilityCars(
    @Query(new ZodValidationPipe(availabilityCarsQuerySchema)) query: AvailabilityCarsQuery,
  ): Promise<AvailabilityCars> {
    return this.dashboard.availabilityCars(query);
  }

  /** Análise de impacto: a disponibilidade do período aberta por carro (a soma fecha com o cartão). */
  @Get('availability-impact')
  availabilityImpact(@Query(new ZodValidationPipe(impactQuerySchema)) query: ImpactQuery): Promise<AvailabilityImpact> {
    return this.impact.availability(query);
  }

  /** Análise de impacto: o MKBF do período aberto por carro (km e quebras fecham com o cartão). */
  @Get('mkbf-impact')
  mkbfImpact(@Query(new ZodValidationPipe(mkbfImpactQuerySchema)) query: MkbfImpactQuery): Promise<MkbfImpact> {
    return this.impact.mkbf(query);
  }

  /** Preventivas planejadas x executadas no mês, dia a dia (card de burndown). */
  @Get('preventive-burndown')
  preventiveBurndown(
    @Query(new ZodValidationPipe(preventiveBurndownQuerySchema)) query: PreventiveBurndownQuery,
  ): Promise<PreventiveBurndown> {
    return this.preventiveBurndownService.build(query);
  }

  /** Carros na faixa da preventiva e o que está aberto para cada um (lista do CCO em Eventos). */
  @Get('preventive-range')
  preventiveRange(): Promise<PreventiveRange> {
    return this.preventiveBurndownService.range();
  }

  /** Meta de aderência das preventivas, em % (colore o cartão). */
  @Put('preventive-burndown/goal')
  @Roles(UserRole.ADMIN, UserRole.PCM, UserRole.GESTAO)
  setPreventiveGoal(
    @Body(new ZodValidationPipe(preventiveGoalSchema)) body: PreventiveGoalInput,
    @CurrentUser('sub') userId: string,
  ): Promise<{ goal: number }> {
    return this.preventiveBurndownService.setGoal(body.goal, userId);
  }

  /** O universo do filtro de grupo dos indicadores: os carros da frota com lote, tecnologia, classe, fabricante e modelo. */
  @Get('fleet-facets')
  fleetFacets(): Promise<FleetFacetVehicle[]> {
    return this.dashboard.fleetFacets();
  }

  /** Um widget da seção de indicadores: indicador + período → valor, anterior e detalhe. */
  @Get('widget')
  widget(
    @Query(new ZodValidationPipe(widgetQuerySchema)) query: WidgetQuery,
  ): Promise<DashboardWidget> {
    return this.widgets.build(query);
  }
}
