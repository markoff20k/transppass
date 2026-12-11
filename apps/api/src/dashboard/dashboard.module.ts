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

@Module({
  imports: [MetricsModule, EventsModule, ConsumptionModule],
  controllers: [DashboardController],
  providers: [DashboardService, NoticesService, WidgetsService, ImpactService, PreventiveBurndownService, FoundDefectsService, RainService],
  // A frase do dia da ia.Transppass lê a mesma foto da garagem que o Dashboard mostra.
  exports: [DashboardService, WidgetsService, ImpactService, PreventiveBurndownService],
})
export class DashboardModule {}
