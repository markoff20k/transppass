import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MetricsModule } from '../metrics/metrics.module';
import { ConsumptionModule } from '../consumption/consumption.module';
import { QueueModule } from '../queue/queue.module';
import { WorkOrdersModule } from '../work-orders/work-orders.module';
import { EventsModule } from '../events/events.module';
import { VehiclesModule } from '../vehicles/vehicles.module';
import { SchedulingModule } from '../scheduling/scheduling.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { MaterialsModule } from '../materials/materials.module';
import { PendingModule } from '../pending/pending.module';
import { GarageModule } from '../garage/garage.module';
import { TechniciansModule } from '../technicians/technicians.module';
import { DailyChecksModule } from '../daily-checks/daily-checks.module';
import { AuditsModule } from '../audits/audits.module';
import { ComponentsModule } from '../components/components.module';
import { QualityModule } from '../quality/quality.module';
import { WorkshopAdviceService } from '../garage/advice/workshop-advice.service';
import { WorkshopAdviceController } from '../garage/advice/workshop-advice.controller';
import { IaController } from './ia.controller';
import { IaService } from './ia.service';
import { IaToolsService } from './ia-tools.service';
import { IaReadingsService } from './ia-readings.service';
import { IaIndicatorsService } from './ia-indicators.service';
import { IA_PROVIDER, type IaProvider } from './ia-provider';
import { AnthropicProvider } from './anthropic.provider';
import { FakeProvider } from './fake.provider';
import { RecommendedActionsService } from './actions/recommended-actions.service';
import { RecommendedActionsController } from './actions/recommended-actions.controller';
import { WhatIfService } from '../simulations/what-if.service';
import { WhatIfController } from '../simulations/what-if.controller';

/**
 * ia.Transppass — o agente de PCM. O provedor vem do ambiente: com
 * ANTHROPIC_API_KEY (ou IA_PROVIDER=anthropic) fala com a Anthropic;
 * IA_PROVIDER=fake liga o simulado (desenvolvimento e QA, sem chave);
 * sem nenhum dos dois o agente fica desligado e a API diz isso no status.
 */
@Module({
  // Os módulos de pessoas e qualidade (técnicos, checklist, auditorias, componentes, laboratório) entram
  // para as consultas do chat. O de abastecimento NÃO entra aqui: ele importa este módulo (a leitura
  // das fotos usa o provedor), e o IaToolsService busca o FuelService na hora da consulta.
  imports: [
    MetricsModule,
    ConsumptionModule,
    QueueModule,
    WorkOrdersModule,
    EventsModule,
    VehiclesModule,
    SchedulingModule,
    DashboardModule,
    MaterialsModule,
    PendingModule,
    GarageModule,
    TechniciansModule,
    DailyChecksModule,
    AuditsModule,
    ComponentsModule,
    QualityModule,
  ],
  controllers: [IaController, RecommendedActionsController, WorkshopAdviceController, WhatIfController],
  providers: [
    IaToolsService,
    IaService,
    IaReadingsService,
    IaIndicatorsService,
    RecommendedActionsService,
    // Apoio à oficina (Plano do dia, Falha reincidente, Carros em risco): mora na Garagem,
    // mas fica aqui porque a frase do plano é da ia.Transppass (o provedor é deste módulo).
    WorkshopAdviceService,
    // Simulador "e se" (só leitura): usa o risco de quebra acima; um módulo próprio importando
    // este fecharia um ciclo com a ferramenta simular_e_se da ia.Transppass.
    WhatIfService,
    {
      provide: IA_PROVIDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): IaProvider | null => {
        const log = new Logger('ia.Transppass');
        const key = config.get<string>('ANTHROPIC_API_KEY');
        const model = config.get<string>('IA_MODEL') ?? 'claude-opus-5-5';
        const mode = config.get<string>('IA_PROVIDER') ?? (key ? 'anthropic' : 'off');
        if (mode === 'fake') {
          log.warn('provedor SIMULADO ligado (IA_PROVIDER=fake): respostas de mentira, só para desenvolvimento');
          return new FakeProvider();
        }
        if (mode === 'anthropic') {
          if (!key) {
            log.error('IA_PROVIDER=anthropic sem ANTHROPIC_API_KEY: agente desligado');
            return null;
          }
          log.log(`ligada com a Anthropic (${model})`);
          return new AnthropicProvider(key, model);
        }
        log.log('desligada (sem ANTHROPIC_API_KEY)');
        return null;
      },
    },
  ],
  // O provedor sai do módulo para a segunda leitura das fotos do abastecimento (FuelModule).
  exports: [IaService, IA_PROVIDER],
})
export class IaModule {}
