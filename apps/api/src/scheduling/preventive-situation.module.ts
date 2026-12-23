import { Module } from '@nestjs/common';
import { PreventiveBurndownService } from '../dashboard/preventive-burndown.service';
import { PreventiveSituationService } from './preventive-situation.service';

/**
 * A conta do cartão das preventivas e a situação por carro que sai dela, num módulo sem
 * dependências: a Preventiva, a frota e o Dashboard leem a mesma carga (uma instância só).
 */
@Module({
  providers: [PreventiveBurndownService, PreventiveSituationService],
  exports: [PreventiveBurndownService, PreventiveSituationService],
})
export class PreventiveSituationModule {}
