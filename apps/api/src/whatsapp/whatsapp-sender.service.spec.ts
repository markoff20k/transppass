import { Logger } from '@nestjs/common';
import type { WhatsappConfig } from './whatsapp.config';
import { WhatsappSenderService, type FetchLike } from './whatsapp-sender.service';

const TOKEN = 'EAAJ-token-secreto-de-teste';
const CONFIG: WhatsappConfig = { accessToken: TOKEN, phoneNumberId: '106540352242922', verifyToken: 'v', appSecret: 's', graphVersion: 'v27.0', webUrl: null };

const reply = (status: number, body = '{}') => ({ ok: status >= 200 && status < 300, status, text: async () => body });

function build(responses: (ReturnType<typeof reply> | Error)[], config: WhatsappConfig | null = CONFIG) {
  const queue = [...responses];
  const fetcher = jest.fn<ReturnType<FetchLike>, Parameters<FetchLike>>(async () => {
    const next = queue.shift() ?? reply(200);
    if (next instanceof Error) throw next;
    return next;
  });
  return { svc: new WhatsappSenderService(config, fetcher), fetcher };
}

describe('Envio pela Cloud API do WhatsApp', () => {
  const logged: string[] = [];
  let spies: jest.SpyInstance[] = [];

  beforeEach(() => {
    logged.length = 0;
    const keep = (m: unknown) => void logged.push(String(m));
    spies = [jest.spyOn(Logger.prototype, 'log').mockImplementation(keep), jest.spyOn(Logger.prototype, 'warn').mockImplementation(keep), jest.spyOn(Logger.prototype, 'error').mockImplementation(keep)];
  });
  afterEach(() => spies.forEach((s) => s.mockRestore()));

  it('texto: POST no ponto messages do número, com o token só no cabeçalho e o corpo no formato da Meta', async () => {
    const { svc, fetcher } = build([reply(200, '{"messages":[{"id":"wamid.X"}]}')]);
    expect(await svc.sendText('5511987654321', 'Olá.')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as Parameters<FetchLike>;
    expect(url).toBe('https://graph.facebook.com/v27.0/106540352242922/messages');
    expect(url).not.toContain(TOKEN);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` });
    expect(JSON.parse(init.body)).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '5511987654321', type: 'text', text: { preview_url: false, body: 'Olá.' } });
    expect(init.body).not.toContain(TOKEN);
    expect(init.signal).toBeDefined();
  });

  it('marcar como lida: status read com o id da mensagem recebida', async () => {
    const { svc, fetcher } = build([reply(200, '{"success":true}')]);
    expect(await svc.markRead('wamid.ABC')).toBe(true);
    expect(JSON.parse((fetcher.mock.calls[0] as Parameters<FetchLike>)[1].body)).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.ABC' });
  });

  it('erro 5xx: uma nova tentativa, e só uma', async () => {
    const first = build([reply(503), reply(200)]);
    expect(await first.svc.sendText('5511987654321', 'a')).toBe(true);
    expect(first.fetcher).toHaveBeenCalledTimes(2);

    const twice = build([reply(500), reply(502), reply(200)]);
    expect(await twice.svc.sendText('5511987654321', 'a')).toBe(false);
    expect(twice.fetcher).toHaveBeenCalledTimes(2);
  });

  it('erro 4xx (fora da janela de atendimento, token inválido) não repete', async () => {
    const { svc, fetcher } = build([reply(400, '{"error":{"code":131047,"message":"Re-engagement message"}}')]);
    expect(await svc.sendText('5511987654321', 'a')).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(logged.join('\n')).toContain('131047');
  });

  it('falha de rede não lança nem repete (a mensagem poderia chegar em dobro)', async () => {
    const { svc, fetcher } = build([new Error('connect ETIMEDOUT')]);
    expect(await svc.sendText('5511987654321', 'a')).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('o token nunca vai para o log, nem quando a Meta ou o erro de rede o devolvem no texto', async () => {
    const { svc } = build([reply(401, `{"error":{"message":"Invalid OAuth access token ${TOKEN}"}}`), new Error(`falha com Authorization: Bearer ${TOKEN}`), reply(500, TOKEN), reply(500, TOKEN)]);
    await svc.sendText('5511987654321', 'a');
    await svc.sendText('5511987654321', 'b');
    await svc.sendText('5511987654321', 'c');
    const all = logged.join('\n');
    expect(logged.length).toBeGreaterThanOrEqual(3);
    expect(all).not.toContain(TOKEN);
    // E o número de quem recebe aparece só pelo final.
    expect(all).not.toContain('5511987654321');
    expect(all).toContain('***4321');
  });

  it('várias mensagens saem em ordem e param na primeira que falhar', async () => {
    const ok = build([reply(200), reply(200)]);
    expect(await ok.svc.sendTexts('5511987654321', ['um', 'dois'])).toBe(true);
    expect(ok.fetcher.mock.calls.map((c) => JSON.parse(c[1].body).text.body)).toEqual(['um', 'dois']);

    const fail = build([reply(400), reply(200)]);
    expect(await fail.svc.sendTexts('5511987654321', ['um', 'dois'])).toBe(false);
    expect(fail.fetcher).toHaveBeenCalledTimes(1);
  });

  it('canal desligado: não chama a Meta', async () => {
    const { svc, fetcher } = build([], null);
    expect(await svc.sendText('5511987654321', 'a')).toBe(false);
    expect(await svc.markRead('wamid.ABC')).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
