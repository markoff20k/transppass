import { Module } from '@nestjs/common';
import { WorkOrdersModule } from '../work-orders/work-orders.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { PendingController } from './pending.controller';
import { PendingRules } from './pending.rules';
import { PendingService } from './pending.service';

@Module({
  // A conta da tolerância de km é a do cartão das preventivas: um serviço só, uma memória só.
  imports: [WorkOrdersModule, DashboardModule],
  controllers: [PendingController],
  providers: [PendingRules, PendingService],
  exports: [PendingService],
})
export class PendingModule {}
