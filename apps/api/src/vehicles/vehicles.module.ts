import { Module } from '@nestjs/common';
import { VehiclesController } from './vehicles.controller';
import { VehiclesService } from './vehicles.service';
import { MetricsModule } from '../metrics/metrics.module';
import { PreventiveSituationModule } from '../scheduling/preventive-situation.module';

@Module({
  imports: [MetricsModule, PreventiveSituationModule],
  controllers: [VehiclesController],
  providers: [VehiclesService],
  exports: [VehiclesService],
})
export class VehiclesModule {}
