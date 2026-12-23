import { Module } from '@nestjs/common';
import { MetricsModule } from '../metrics/metrics.module';
import { EventsModule } from '../events/events.module';
import { ConsumptionModule } from '../consumption/consumption.module';
import { VehiclesModule } from '../vehicles/vehicles.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { NoticesService } from './notices.service';
import { WidgetsService } from './widgets.service';
import { ImpactService } from './impact.service';
import { PreventiveSituationModule } from '../scheduling/preventive-situation.module';
import { FoundDefectsService } from './found-defects.service';
import { MaintenanceCostService } from './maintenance-cost.service';
import { CriticalCarsService } from './critical-cars.service';
import { GarageFlowService } from './garage-flow.service';
import { VehicleScanController } from './vehicle-scan.controller';
import { RainService } from './rain.service';
import { TrafficService } from './traffic.service';

@Module({
  imports: [MetricsModule, EventsModule, ConsumptionModule, VehiclesModule, PreventiveSituationModule],
  controllers: [DashboardController, VehicleScanController],
  providers: [DashboardService, NoticesService, WidgetsService, ImpactService, FoundDefectsService, MaintenanceCostService, CriticalCarsService, GarageFlowService, RainService, TrafficService],
  // PreventiveBurndownService vem de PreventiveSituationModule (uma instância para o Dashboard, a Preventiva e a frota).
  // A frase do dia da ia.Transppass lê a mesma foto da garagem que o Dashboard mostra.
  exports: [DashboardService, WidgetsService, ImpactService, PreventiveSituationModule, FoundDefectsService, MaintenanceCostService, CriticalCarsService, TrafficService, RainService],
})
export class DashboardModule {}
