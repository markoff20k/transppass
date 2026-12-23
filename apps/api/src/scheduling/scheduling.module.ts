import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { SchedulingController } from './scheduling.controller';
import { SchedulingService } from './scheduling.service';
import { PreventiveSituationModule } from './preventive-situation.module';

@Module({
  imports: [QueueModule, PreventiveSituationModule],
  controllers: [SchedulingController],
  providers: [SchedulingService],
  exports: [SchedulingService],
})
export class SchedulingModule {}
