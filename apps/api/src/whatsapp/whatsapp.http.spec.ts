import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';
import { WHATSAPP_CONFIG, type WhatsappConfig } from './whatsapp.config';
import { WHATSAPP_WEBHOOK_PATH, signatureOf, whatsappBodyParser } from './whatsapp-signature';
import { WhatsappController } from './whatsapp.controller';
import { WhatsappService } from './whatsapp.service';

const CONFIG: WhatsappConfig = { accessToken: 't', phoneNumberId: '1065', verifyToken: 'combinado', appSecret: 'segredo-do-app', graphVersion: 'v27.0', webUrl: null };

/**
 * O webhook de pé, por HTTP, com a mesma montagem do main.ts: o leitor de corpo próprio da rota
 * antes do leitor geral, o prefixo /api e o guarda global de sessão. Prova que a rota é aberta,
 * que os parâmetros com ponto (hub.mode) chegam e que a assinatura é conferida sobre os bytes
 * que vieram, não sobre o JSON reescrito.
 */
describe('Webhook do WhatsApp por HTTP', () => {
  const whatsapp = { handleWebhook: jest.fn().mockResolvedValue(undefined) };

  async function start(config: WhatsappConfig | null): Promise<INestApplication> {
    @Module({
      controllers: [WhatsappController],
      providers: [
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: WHATSAPP_CONFIG, useValue: config },
        { provide: WhatsappService, useValue: whatsapp },
      ],
    })
    class TestModule {}
    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    app.use(WHATSAPP_WEBHOOK_PATH, whatsappBodyParser());
    app.useBodyParser('json', { limit: '2mb' });
    app.setGlobalPrefix('api');
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
    return app;
  }

  describe('canal ligado', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await start(CONFIG);
    });
    afterAll(() => app.close());
    beforeEach(() => jest.clearAllMocks());

    it('GET sem sessão: devolve o desafio em texto puro quando o texto de verificação confere', async () => {
      const res = await request(app.getHttpServer()).get('/api/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'combinado', 'hub.challenge': '1158201444' });
      expect(res.status).toBe(200);
      expect(res.text).toBe('1158201444');
      expect(res.headers['content-type']).toContain('text/plain');
    });

    it('GET com o texto errado: 403', async () => {
      const res = await request(app.getHttpServer()).get('/api/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'errado', 'hub.challenge': '1' });
      expect(res.status).toBe(403);
      expect(res.text).not.toContain('"1"');
    });

    it('POST assinado sobre os bytes enviados (com acento e espaços fora do padrão): 200 e o corpo interpretado segue para o tratamento', async () => {
      const raw = '{ "object":"whatsapp_business_account",  "entry":[{"changes":[{"field":"messages","value":{"messages":[{"text":{"body":"Olá, como está o MKBF? \\u00e9"}}]}}]}] }';
      const res = await request(app.getHttpServer()).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signatureOf(raw, CONFIG.appSecret)).send(raw);
      expect(res.status).toBe(200);
      expect(res.text).toBe('EVENT_RECEIVED');
      expect(whatsapp.handleWebhook).toHaveBeenCalledWith(JSON.parse(raw));
    });

    it('POST sem assinatura, com assinatura de outro segredo ou com o corpo trocado: 401 e nada é tratado', async () => {
      const raw = '{"object":"whatsapp_business_account","entry":[]}';
      const server = app.getHttpServer();
      expect((await request(server).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').send(raw)).status).toBe(401);
      expect((await request(server).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signatureOf(raw, 'outro')).send(raw)).status).toBe(401);
      expect((await request(server).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signatureOf(raw, CONFIG.appSecret)).send(raw.replace('[]', '[ ]'))).status).toBe(401);
      expect(whatsapp.handleWebhook).not.toHaveBeenCalled();
    });
  });

  describe('canal desligado', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await start(null);
    });
    afterAll(() => app.close());

    it('as duas rotas respondem 404', async () => {
      const server = app.getHttpServer();
      expect((await request(server).get('/api/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'combinado', 'hub.challenge': '1' })).status).toBe(404);
      const raw = '{"object":"whatsapp_business_account"}';
      expect((await request(server).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signatureOf(raw, CONFIG.appSecret)).send(raw)).status).toBe(404);
      expect(whatsapp.handleWebhook).not.toHaveBeenCalled();
    });
  });
});
