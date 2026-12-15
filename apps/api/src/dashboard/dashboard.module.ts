import { Module } from '@nestjs/common';
import { MetricsModule } from '../metrics/metrics.module';
import { EventsModule } from '../events/events.module';
import { ConsumptionModule } from '../consumption/consumption.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { NoticesService } from './notices.service';
import { WidgetsService } from './widgets.service';
import { ImpactService } from './impact.service';
import { PreventiveBurndownService } from './preventive-burndown.service';
import { FoundDefectsService } from './found-defects.service';
import { RainService } from './rain.service';
import { TrafficService } from './traffic.service';

@Module({
  imports: [MetricsModule, EventsModule, ConsumptionModule],
  controllers: [DashboardController],
  providers: [DashboardService, NoticesService, WidgetsService, ImpactService, PreventiveBurndownService, FoundDefectsService, RainService, TrafficService],
  // A frase do dia da ia.Transppass lê a mesma foto da garagem que o Dashboard mostra.
  exports: [DashboardService, WidgetsService, ImpactService, PreventiveBurndownService, FoundDefectsService],
})
export class DashboardModule {}
