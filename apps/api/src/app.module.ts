import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule } from './prisma/prisma.module';
import { CommonModule } from './common/common.module';
import { AuthModule } from './auth/auth.module';
import { LiveModule } from './live/live.module';
import { UsersModule } from './users/users.module';
import { VehiclesModule } from './vehicles/vehicles.module';
import { OdometerModule } from './odometer/odometer.module';
import { CatalogModule } from './catalog/catalog.module';
import { EventsModule } from './events/events.module';
import { QueueModule } from './queue/queue.module';
import { WorkOrdersModule } from './work-orders/work-orders.module';
import { GarageModule } from './garage/garage.module';
import { MaterialsModule } from './materials/materials.module';
import { MetricsModule } from './metrics/metrics.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SchedulingModule } from './scheduling/scheduling.module';
import { OperationsModule } from './operations/operations.module';
import { PlansModule } from './plans/plans.module';
import { JobsModule } from './jobs/jobs.module';
import { DemoModule } from './demo/demo.module';
import { TechniciansModule } from './technicians/technicians.module';
import { DailyChecksModule } from './daily-checks/daily-checks.module';
import { QualityModule } from './quality/quality.module';
import { AuditsModule } from './audits/audits.module';
import { ComponentsModule } from './components/components.module';
import { ConsumptionModule } from './consumption/consumption.module';
import { IntegrationModule } from './integration/integration.module';
import { IaModule } from './ia/ia.module';
import { PendingModule } from './pending/pending.module';
import { FuelModule } from './fuel/fuel.module';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { PasswordChangeGuard } from './auth/guards/password-change.guard';
import { ApiThrottlerGuard } from './auth/guards/api-throttler.guard';
import { envSchema } from './config/env.validation';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['../../.env', '.env'],
      validate: (raw) => envSchema.parse(raw),
    }),
    // Cota por conta logada (ApiThrottlerGuard): uma pessoa com várias abas e
    // as telas que se atualizam sozinhas ficam longe de 600/min; login e
    // esqueci-senha têm limites próprios, por IP, no controller.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 600 }]),
    PrismaModule,
    CommonModule,
    AuthModule,
    // Avisos ao vivo: cada gravação atualiza as telas abertas em qualquer aparelho.
    LiveModule,
    UsersModule,
    // R0 — Fundacoes (secao 11 do PRD)
    VehiclesModule,
    OdometerModule,
    CatalogModule,
    // R1 — Corretivo e execucao: evento -> triagem -> fila -> OS -> portoes -> liberacao
    EventsModule,
    QueueModule,
    WorkOrdersModule,
    // Garagem: a planilha da oficina e as caixinhas O A B L, confirmadas com a senha do Líder
    GarageModule,
    MaterialsModule,
    MetricsModule,
    DashboardModule,
    NotificationsModule,
    // R2 — Preventiva e Plantao
    SchedulingModule,
    OperationsModule,
    // Cadastro do plano preventivo (RF-34) e rotinas agendadas
    PlansModule,
    JobsModule,
    // Cadastros que o Kaizen MKBF exige (técnicos, kits corretivos, ferramental por tarefa)
    TechniciansModule,
    // Manutenção diária (Fluxos PCM p.8): checklist de conservação que abre OS
    DailyChecksModule,
    // Qualidade de peças e fornecedores (laboratório de inspeção do Kaizen)
    QualityModule,
    // Auditorias 5S e de conformidade (A3 §9)
    AuditsModule,
    // Componentes rastreáveis com vida por km
    ComponentsModule,
    // Consumo de diesel (km/l) e de energia (kWh/km): frota e carro, da planilha da Transppass
    ConsumptionModule,
    // Integração de dados: o sistema de gestão da Transppass alimenta o PCM por API (chave exclusiva)
    IntegrationModule,
    // ia.Transppass — o agente de PCM (conversa e leitura do mês)
    IaModule,
    // Pendências: o que espera cada time, com prazo e escalonamento (sininho, toast e celular)
    PendingModule,
    FuelModule,
    // ia.Transppass pelo WhatsApp (Cloud API oficial) — só liga com as variáveis WHATSAPP_*
    WhatsappModule,
    // Simulador de demonstração — só age com DEMO_SIMULATOR=true
    DemoModule,
  ],
  providers: [
    // Tudo é protegido por padrão; rotas abertas usam @Public().
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Senha provisória: só a própria conta e a troca de senha passam (@AllowPendingPassword).
    { provide: APP_GUARD, useClass: PasswordChangeGuard },
    // Depois do JwtAuthGuard, para contar por conta e não por IP.
    { provide: APP_GUARD, useClass: ApiThrottlerGuard },
  ],
})
export class AppModule {}
