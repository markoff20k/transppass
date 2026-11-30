import { Module } from '@nestjs/common';
import { WorkOrdersModule } from '../work-orders/work-orders.module';
import { PendingController } from './pending.controller';
import { PendingRules } from './pending.rules';
import { PendingService } from './pending.service';

@Module({
  imports: [WorkOrdersModule],
  controllers: [PendingController],
  providers: [PendingRules, PendingService],
  exports: [PendingService],
})
export class PendingModule {}
