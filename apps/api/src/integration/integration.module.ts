import { Module } from '@nestjs/common';
import { OdometerModule } from '../odometer/odometer.module';
import { IntegrationController } from './integration.controller';
import { IntegrationKeyGuard } from './integration-key.guard';
import { IntegrationService } from './integration.service';

@Module({
  imports: [OdometerModule],
  controllers: [IntegrationController],
  providers: [IntegrationService, IntegrationKeyGuard],
})
export class IntegrationModule {}
