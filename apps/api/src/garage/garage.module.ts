import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { QueueModule } from '../queue/queue.module';
import { MaterialsModule } from '../materials/materials.module';
import { WorkOrdersModule } from '../work-orders/work-orders.module';
import { GarageController } from './garage.controller';
import { GarageService } from './garage.service';

@Module({
  imports: [AuthModule, QueueModule, MaterialsModule, WorkOrdersModule],
  controllers: [GarageController],
  providers: [GarageService],
  exports: [GarageService],
})
export class GarageModule {}
