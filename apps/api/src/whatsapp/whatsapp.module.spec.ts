import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { CommonModule } from '../common/common.module';
import { LiveModule } from '../live/live.module';
import { envSchema } from '../config/env.validation';
import { WHATSAPP_CONFIG } from './whatsapp.config';
import { WhatsappController } from './whatsapp.controller';
import { WhatsappModule } from './whatsapp.module';
import { WhatsappService } from './whatsapp.service';

/**
 * O módulo do canal de pé com os módulos de verdade (só compilado, sem init: nada consulta o banco
 * nem a Meta; o arquivo de ambiente é ignorado). Prova que as dependências resolvem e que o canal
 * liga e desliga só pelas variáveis.
 */
describe('WhatsappModule: liga e desliga pelas variáveis de ambiente', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://teste:teste@localhost:1/nao_existe',
    JWT_ACCESS_SECRET: 'segredo-de-teste-com-mais-de-trinta-e-dois-caracteres',
    JWT_REFRESH_SECRET: 'outro-segredo-de-teste-com-mais-de-trinta-e-dois',
    IA_PROVIDER: 'off',
  };
  const NAMES = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_GRAPH_VERSION', 'WHATSAPP_WEB_URL', 'APP_URL', 'ANTHROPIC_API_KEY'];
  const before: Record<string, string | undefined> = { ...process.env };

  beforeAll(() => {
    Object.assign(process.env, base);
    for (const n of NAMES) delete process.env[n];
  });
  afterAll(() => {
    for (const k of [...Object.keys(base), ...NAMES]) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  });

  const compile = (env: Record<string, string>) =>
    Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, ignoreEnvVars: true, load: [() => envSchema.parse({ ...base, ...env })] }), PrismaModule, CommonModule, LiveModule, WhatsappModule],
    })
      .setLogger({ log: () => undefined, warn: () => undefined, error: () => undefined })
      .compile();

  it('sem as variáveis: o sistema sobe igual, o canal fica desligado', async () => {
    const app = await compile({});
    expect(app.get(WHATSAPP_CONFIG)).toBeNull();
    expect(app.get(WhatsappService).enabled).toBe(false);
    expect(app.get(WhatsappController)).toBeDefined();
  });

  it('faltando uma das quatro: desligado', async () => {
    const app = await compile({ WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_VERIFY_TOKEN: 'v' });
    expect(app.get(WhatsappService).enabled).toBe(false);
  });

  it('com as quatro: ligado, com a versão padrão da Graph API', async () => {
    const app = await compile({ WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_VERIFY_TOKEN: 'v', WHATSAPP_APP_SECRET: 's', APP_URL: 'https://pcm.exemplo.com.br' });
    expect(app.get(WhatsappService).enabled).toBe(true);
    expect(app.get(WHATSAPP_CONFIG)).toMatchObject({ phoneNumberId: '1', graphVersion: 'v27.0', webUrl: 'https://pcm.exemplo.com.br' });
  });

  it('as variáveis do canal são opcionais na validação do ambiente', () => {
    expect(() => envSchema.parse(base)).not.toThrow();
    expect(() => envSchema.parse({ ...base, WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_APP_SECRET: '' })).not.toThrow();
  });
});
