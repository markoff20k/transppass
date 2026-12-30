import 'reflect-metadata';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { DEFAULT_GRAPH_VERSION, missingWhatsappVars, whatsappConfigFrom, type WhatsappConfig } from './whatsapp.config';
import { isSignatureValid, signatureOf } from './whatsapp-signature';
import { WhatsappController } from './whatsapp.controller';

const CONFIG: WhatsappConfig = { accessToken: 'token-de-teste', phoneNumberId: '1065', verifyToken: 'combinado-com-a-meta', appSecret: 'segredo-do-app', graphVersion: 'v27.0', webUrl: 'https://pcm.exemplo.com.br' };
const env = (vars: Record<string, string | undefined>) => ({ get: (name: string) => vars[name] }) as never;

function build(config: WhatsappConfig | null = CONFIG) {
  const whatsapp = { handleWebhook: jest.fn().mockResolvedValue(undefined) };
  return { ctrl: new WhatsappController(config, whatsapp as never), whatsapp };
}

/** Um POST como o da Meta: o corpo cru, o corpo interpretado e o cabeçalho da assinatura. */
function post(payload: unknown, signature?: string | null, secret = CONFIG.appSecret) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = signature === undefined ? signatureOf(rawBody, secret) : signature;
  return { rawBody, body: payload, headers: header === null ? {} : { 'x-hub-signature-256': header } } as never;
}

describe('Webhook do WhatsApp', () => {
  it('é rota aberta: quem chama é a Meta, sem sessão', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, WhatsappController)).toBe(true);
  });

  describe('verificação (GET)', () => {
    it('modo subscribe com o texto combinado: devolve o desafio como veio', () => {
      const { ctrl } = build();
      expect(ctrl.verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'combinado-com-a-meta', 'hub.challenge': '1158201444' })).toBe('1158201444');
    });

    it('texto errado, modo errado ou parâmetro faltando: 403, sem devolver o desafio', () => {
      const { ctrl } = build();
      expect(() => ctrl.verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'outro', 'hub.challenge': '1' })).toThrow(ForbiddenException);
      expect(() => ctrl.verify({ 'hub.mode': 'unsubscribe', 'hub.verify_token': 'combinado-com-a-meta', 'hub.challenge': '1' })).toThrow(ForbiddenException);
      expect(() => ctrl.verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'combinado-com-a-meta' })).toThrow(ForbiddenException);
      expect(() => ctrl.verify({})).toThrow(ForbiddenException);
    });
  });

  describe('mensagens (POST)', () => {
    const payload = { object: 'whatsapp_business_account', entry: [{ id: '1', changes: [] }] };

    it('assinatura certa: responde na hora e entrega o corpo para o tratamento', () => {
      const { ctrl, whatsapp } = build();
      expect(ctrl.receive(post(payload))).toBe('EVENT_RECEIVED');
      expect(whatsapp.handleWebhook).toHaveBeenCalledWith(payload);
    });

    it('não espera a resposta da IA: devolve antes de o tratamento terminar, e falha dele não vira erro do webhook', async () => {
      const { ctrl, whatsapp } = build();
      whatsapp.handleWebhook.mockReturnValue(new Promise(() => undefined));
      expect(ctrl.receive(post(payload))).toBe('EVENT_RECEIVED');
      whatsapp.handleWebhook.mockRejectedValue(new Error('falhou'));
      expect(ctrl.receive(post(payload))).toBe('EVENT_RECEIVED');
      await new Promise((r) => setImmediate(r));
    });

    it('sem assinatura: 401 e nada é tratado', () => {
      const { ctrl, whatsapp } = build();
      expect(() => ctrl.receive(post(payload, null))).toThrow(UnauthorizedException);
      expect(whatsapp.handleWebhook).not.toHaveBeenCalled();
    });

    it('assinatura de outro segredo, assinatura malformada ou corpo alterado depois de assinado: 401', () => {
      const { ctrl, whatsapp } = build();
      expect(() => ctrl.receive(post(payload, undefined, 'outro-segredo'))).toThrow(UnauthorizedException);
      expect(() => ctrl.receive(post(payload, 'sha256=abc'))).toThrow(UnauthorizedException);
      expect(() => ctrl.receive(post(payload, 'sha1=' + 'a'.repeat(64)))).toThrow(UnauthorizedException);
      const tampered = { rawBody: Buffer.from('{"object":"outro"}'), body: payload, headers: { 'x-hub-signature-256': signatureOf(JSON.stringify(payload), CONFIG.appSecret) } } as never;
      expect(() => ctrl.receive(tampered)).toThrow(UnauthorizedException);
      expect(whatsapp.handleWebhook).not.toHaveBeenCalled();
    });

    it('sem o corpo cru (leitor de corpo fora do lugar) nada passa, mesmo com cabeçalho', () => {
      const { ctrl } = build();
      expect(() => ctrl.receive({ body: payload, headers: { 'x-hub-signature-256': signatureOf(JSON.stringify(payload), CONFIG.appSecret) } } as never)).toThrow(UnauthorizedException);
    });
  });

  describe('assinatura', () => {
    it('é o HMAC-SHA256 do corpo cru com o segredo do aplicativo, em hexadecimal com o prefixo sha256=', () => {
      // Vetor conhecido (RFC 4231, caso 2).
      expect(signatureOf('what do ya want for nothing?', 'Jefe')).toBe('sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
    });

    it('aceita o cabeçalho em maiúsculas e confere byte a byte (acento no corpo)', () => {
      const raw = Buffer.from('{"text":"Olá, MKBF?"}', 'utf8');
      const sig = signatureOf(raw, 's');
      expect(isSignatureValid(raw, sig, 's')).toBe(true);
      expect(isSignatureValid(raw, sig.toUpperCase().replace('SHA256=', 'sha256='), 's')).toBe(true);
      expect(isSignatureValid(Buffer.from('{"text":"Ola, MKBF?"}', 'utf8'), sig, 's')).toBe(false);
      expect(isSignatureValid(raw, undefined, 's')).toBe(false);
      expect(isSignatureValid(raw, sig, '')).toBe(false);
    });
  });

  describe('canal desligado (sem as variáveis)', () => {
    it('sem nenhuma variável, ou faltando qualquer uma das quatro, não há configuração', () => {
      expect(whatsappConfigFrom(env({}))).toBeNull();
      const all = { WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_VERIFY_TOKEN: 'v', WHATSAPP_APP_SECRET: 's' };
      for (const name of Object.keys(all)) expect(whatsappConfigFrom(env({ ...all, [name]: undefined }))).toBeNull();
      expect(whatsappConfigFrom(env({ ...all, WHATSAPP_APP_SECRET: '   ' }))).toBeNull();
      expect(missingWhatsappVars(env({ ...all, WHATSAPP_APP_SECRET: '' }))).toEqual(['WHATSAPP_APP_SECRET']);
    });

    it('com as quatro: liga, com a versão padrão da Graph API e a URL do web vinda de APP_URL', () => {
      const all = { WHATSAPP_ACCESS_TOKEN: ' t ', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_VERIFY_TOKEN: 'v', WHATSAPP_APP_SECRET: 's' };
      expect(whatsappConfigFrom(env(all))).toEqual({ accessToken: 't', phoneNumberId: '1', verifyToken: 'v', appSecret: 's', graphVersion: DEFAULT_GRAPH_VERSION, webUrl: null });
      expect(whatsappConfigFrom(env({ ...all, APP_URL: 'https://pcm.exemplo.com.br/', WHATSAPP_GRAPH_VERSION: 'v28.0' }))).toMatchObject({ graphVersion: 'v28.0', webUrl: 'https://pcm.exemplo.com.br' });
      expect(whatsappConfigFrom(env({ ...all, APP_URL: 'https://a.b', WHATSAPP_WEB_URL: 'https://c.d', WHATSAPP_GRAPH_VERSION: 'latest' }))).toMatchObject({ graphVersion: DEFAULT_GRAPH_VERSION, webUrl: 'https://c.d' });
    });

    it('o webhook responde 404 nas duas rotas e nada é tratado', () => {
      const { ctrl, whatsapp } = build(null);
      expect(() => ctrl.verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'combinado-com-a-meta', 'hub.challenge': '1' })).toThrow(NotFoundException);
      expect(() => ctrl.receive(post({ object: 'whatsapp_business_account' }))).toThrow(NotFoundException);
      expect(whatsapp.handleWebhook).not.toHaveBeenCalled();
    });
  });
});
