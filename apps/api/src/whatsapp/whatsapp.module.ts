import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IaModule } from '../ia/ia.module';
import { WHATSAPP_CONFIG, missingWhatsappVars, whatsappConfigFrom, type WhatsappConfig } from './whatsapp.config';
import { WHATSAPP_FETCH, WhatsappSenderService, type FetchLike } from './whatsapp-sender.service';
import { WhatsappController } from './whatsapp.controller';
import { WhatsappService } from './whatsapp.service';

/**
 * ia.Transppass pelo WhatsApp (Cloud API oficial da Meta). Só perguntas e respostas: a pessoa
 * escreve para o número da empresa e o mesmo agente do web responde. Sem as variáveis
 * WHATSAPP_* o canal fica desligado: o webhook responde 404 e nada mais muda no sistema.
 */
@Module({
  imports: [IaModule],
  controllers: [WhatsappController],
  providers: [
    {
      provide: WHATSAPP_CONFIG,
      inject: [ConfigService],
      useFactory: (config: ConfigService): WhatsappConfig | null => {
        const log = new Logger('WhatsApp');
        const cfg = whatsappConfigFrom(config);
        const missing = missingWhatsappVars(config);
        if (cfg) log.log(`canal ligado (Graph API ${cfg.graphVersion})${cfg.webUrl ? '' : '; sem APP_URL, a resposta vai sem o link da Mesa de análise'}`);
        else if (missing.length < 4) log.warn(`canal desligado: falta ${missing.join(', ')}`);
        else log.log('canal desligado (sem as variáveis WHATSAPP_*)');
        return cfg;
      },
    },
    { provide: WHATSAPP_FETCH, useValue: ((url, init) => fetch(url, init)) as FetchLike },
    WhatsappSenderService,
    WhatsappService,
  ],
})
export class WhatsappModule {}
