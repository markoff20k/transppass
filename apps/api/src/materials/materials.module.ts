import { Module } from '@nestjs/common';

import { MaterialsController } from './materials.controller';
import { MaterialsService } from './materials.service';
import { KitQueueService } from './kit-queue.service';
import { ReplenishmentController } from './replenishment.controller';
import { ReplenishmentService } from './replenishment.service';
import { PreventiveSituationModule } from '../scheduling/preventive-situation.module';

@Module({
  imports: [PreventiveSituationModule],
  controllers: [ReplenishmentController, MaterialsController],
  providers: [MaterialsService, KitQueueService, ReplenishmentService],
  exports: [MaterialsService, KitQueueService, ReplenishmentService],
})
export class MaterialsModule {}
