import { Module } from '@nestjs/common';

import { MaterialsController } from './materials.controller';
import { MaterialsService } from './materials.service';
import { KitQueueService } from './kit-queue.service';

@Module({

  controllers: [MaterialsController],
  providers: [MaterialsService, KitQueueService],
  exports: [MaterialsService, KitQueueService],
})
export class MaterialsModule {}
