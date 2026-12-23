import { BadRequestException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { fuelPhotoReadSchema, type FuelReadKind } from '@app/shared';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AnthropicProvider } from '../ia/anthropic.provider';
import { FakeProvider } from '../ia/fake.provider';
import type { IaImageRequest, IaProvider } from '../ia/ia-provider';
import { FuelController } from './fuel.controller';
import { FuelPhotoReader, normalizeReading } from './fuel-photo-reader.service';

/** Começo de um JPEG de verdade (FF D8 FF E0) em base64. */
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/';
const usage = { input: 1700, output: 40, cacheRead: 0, cacheWrite: 0 };

function setup(answer: (req: IaImageRequest) => Promise<{ text: string; truncated?: boolean }>) {
  const readImage = jest.fn(async (req: IaImageRequest) => ({ usage, ...(await answer(req)) }));
  const provider: IaProvider = { kind: 'anthropic', model: 'm', turn: jest.fn(), complete: jest.fn(), readImage };
  return { reader: new FuelPhotoReader(provider), readImage };
}
const says = (value: string | null, confidence: 'high' | 'low' = 'high') => async () => ({ text: JSON.stringify({ value, confidence }) });

describe('FuelPhotoReader: segunda leitura da foto', () => {
  it('resposta boa: devolve o valor no formato do contrato e manda a foto, o esquema e o tempo para o provedor', async () => {
    const { reader, readImage } = setup(says('8 1562'));
    await expect(reader.read({ kind: 'vehicle', photo: JPEG })).resolves.toEqual({ value: '81562', confidence: 'high' });
    const req = readImage.mock.calls[0]![0];
    expect(req.imageBase64).toBe(JPEG);
    expect(req.timeoutMs).toBe(8_000);
    expect(req.schema).toMatchObject({ required: ['value', 'confidence'], additionalProperties: false });
    expect(req.prompt).toMatch(/NÚMERO DE FROTA/);
    expect(req.prompt).toMatch(/Disque Denúncia 181/);
  });

  it('cada tipo de foto tem o seu pedido; a bomba pede litros e descarta reais e preço', async () => {
    const { reader, readImage } = setup(says('148,6'));
    await expect(reader.read({ kind: 'pump', photo: JPEG, hint: { near: 150 } })).resolves.toEqual({ value: '148,6', confidence: 'high' });
    expect(readImage.mock.calls[0]![0].prompt).toMatch(/LITROS/);
    expect(readImage.mock.calls[0]![0].prompt).toMatch(/Nunca devolva o total em reais nem o preço por litro/);
    expect(readImage.mock.calls[0]![0].prompt).toMatch(/perto de 150 litros/);
  });

  it('hodômetro: km inteiro; leitura que contraria o último km fica com confiança baixa', async () => {
    const ok = setup(says('812.450,3'));
    await expect(ok.reader.read({ kind: 'odometer', photo: JPEG, hint: { lastKm: 812_300 } })).resolves.toEqual({ value: '812450', confidence: 'high' });
    expect(ok.readImage.mock.calls[0]![0].prompt).toMatch(/812\.300/);
    const far = setup(says('872450'));
    await expect(far.reader.read({ kind: 'odometer', photo: JPEG, hint: { lastKm: 812_300 } })).resolves.toEqual({ value: '872450', confidence: 'low' });
  });

  it('o modelo não leu (value null): sem leitura', async () => {
    const { reader } = setup(says(null, 'low'));
    await expect(reader.read({ kind: 'pump', photo: JPEG })).resolves.toEqual({ value: null, confidence: 'low' });
  });

  it.each([
    ['texto solto', 'Não consegui ler o visor desta foto.'],
    ['JSON com outro formato', '{"litros": 148.6}'],
    ['confiança inventada', '{"value":"148,6","confidence":"altíssima"}'],
    ['valor que não é número', '{"value":"cento e quarenta","confidence":"high"}'],
    ['placa no lugar do carro', '{"value":"EQA-7149","confidence":"high"}'],
    ['vazio (recusa)', ''],
  ])('resposta fora do formato (%s): valor nulo, sem exceção', async (_name, text) => {
    const { reader } = setup(async () => ({ text }));
    await expect(reader.read({ kind: _name === 'placa no lugar do carro' ? 'vehicle' : 'pump', photo: JPEG })).resolves.toEqual({ value: null, confidence: 'low' });
  });

  it('resposta cortada no teto de tokens: valor nulo', async () => {
    const { reader } = setup(async () => ({ text: '{"value":"148,6","confidence":"high"}', truncated: true }));
    await expect(reader.read({ kind: 'pump', photo: JPEG })).resolves.toEqual({ value: null, confidence: 'low' });
  });

  it('JSON embrulhado em bloco de código ainda vale', async () => {
    const { reader } = setup(async () => ({ text: '```json\n{"value":"0,00","confidence":"high"}\n```' }));
    await expect(reader.read({ kind: 'pump', photo: JPEG })).resolves.toEqual({ value: '0,00', confidence: 'high' });
  });

  it('tempo esgotado: responde sem leitura no prazo e cancela a chamada', async () => {
    let signal: AbortSignal | undefined;
    const { reader } = setup(
      (req) =>
        new Promise((_resolve, reject) => {
          signal = req.signal;
          req.signal?.addEventListener('abort', () => reject(new Error('cancelada')));
        }),
    );
    const started = Date.now();
    await expect(reader.read({ kind: 'pump', photo: JPEG }, 40)).resolves.toEqual({ value: null, confidence: 'low' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(signal?.aborted).toBe(true);
  });

  it('erro do provedor (rede, chave, limite): sem exceção para quem chamou', async () => {
    const { reader } = setup(async () => {
      throw new Error('529 overloaded');
    });
    await expect(reader.read({ kind: 'odometer', photo: JPEG })).resolves.toEqual({ value: null, confidence: 'low' });
  });

  it('IA desligada (sem provedor): sem leitura', async () => {
    await expect(new FuelPhotoReader(null).read({ kind: 'vehicle', photo: JPEG })).resolves.toEqual({ value: null, confidence: 'low' });
  });

  it('provedor que não lê imagem: sem leitura', async () => {
    const provider: IaProvider = { kind: 'anthropic', model: 'm', turn: jest.fn(), complete: jest.fn() };
    await expect(new FuelPhotoReader(provider).read({ kind: 'vehicle', photo: JPEG })).resolves.toEqual({ value: null, confidence: 'low' });
  });

  it('provedor simulado: responde no formato, sem leitura', async () => {
    await expect(new FuelPhotoReader(new FakeProvider()).read({ kind: 'pump', photo: JPEG })).resolves.toEqual({ value: null, confidence: 'low' });
  });

  it('foto que não é JPEG: recusa de validação (400)', async () => {
    const { reader, readImage } = setup(says('1'));
    await expect(reader.read({ kind: 'pump', photo: 'iVBORw0KGgoAAAANSUhEUg==' })).rejects.toBeInstanceOf(BadRequestException);
    expect(readImage).not.toHaveBeenCalled();
  });
});

describe('normalizeReading: o que o modelo disse → valor do contrato', () => {
  const cases: [FuelReadKind, string | null, string | null][] = [
    ['vehicle', '81562', '81562'],
    ['vehicle', '8 1562', '81562'],
    ['vehicle', '562', '562'],
    ['vehicle', '12', null],
    ['vehicle', '8156234', null],
    ['vehicle', 'SP 156', null],
    ['odometer', '812450', '812450'],
    ['odometer', '812.450', '812450'],
    ['odometer', '812450,3', '812450'],
    ['odometer', '812450.3', '812450'],
    ['odometer', '812450 km', '812450'],
    ['odometer', '12345678', null],
    ['pump', '148,6', '148,6'],
    ['pump', '148.6', '148,6'],
    ['pump', '1.284,65', '1284,65'],
    ['pump', '148,60 L', '148,60'],
    ['pump', '0,00', '0,00'],
    ['pump', 'R$ 913,20', null],
    ['pump', '-5', null],
    ['meter', '1.284.650', '1284650'],
    ['meter', '1284650,3', '1284650,3'],
    ['meter', '', null],
    ['meter', null, null],
  ];
  it.each(cases)('%s: %p → %p', (kind, raw, expected) => {
    expect(normalizeReading(kind, raw)).toBe(expected);
  });
});

describe('contrato e permissão da rota POST /fuel/read-photo', () => {
  it('corpo: tipo conhecido, foto em base64 no limite do envio de registro, dica opcional', () => {
    expect(fuelPhotoReadSchema.safeParse({ kind: 'pump', photo: JPEG, hint: { near: 150 } }).success).toBe(true);
    expect(fuelPhotoReadSchema.safeParse({ kind: 'odometer', photo: JPEG, hint: { lastKm: null } }).success).toBe(true);
    expect(fuelPhotoReadSchema.safeParse({ kind: 'placa', photo: JPEG }).success).toBe(false);
    expect(fuelPhotoReadSchema.safeParse({ kind: 'pump' }).success).toBe(false);
    expect(fuelPhotoReadSchema.safeParse({ kind: 'pump', photo: 'data:image/jpeg;base64,xx' }).success).toBe(false);
    expect(fuelPhotoReadSchema.safeParse({ kind: 'pump', photo: 'A'.repeat(16_000_001) }).success).toBe(false);
  });

  const guard = new RolesGuard(new Reflector());
  const as = (role: UserRole | null) =>
    ({
      getHandler: () => FuelController.prototype.readPhoto,
      getClass: () => FuelController,
      switchToHttp: () => ({ getRequest: () => (role ? { user: { sub: 'u1', role } } : {}) }),
    }) as unknown as ExecutionContext;

  it.each([UserRole.ABASTECEDOR, UserRole.ADMIN])('%s pode pedir a leitura', (role) => {
    expect(guard.canActivate(as(role))).toBe(true);
  });

  it.each([UserRole.PCM, UserRole.GESTAO, UserRole.MANUTENCAO, UserRole.CCO])('%s não pode: 403', (role) => {
    expect(() => guard.canActivate(as(role))).toThrow(ForbiddenException);
  });

  it('sem usuário no pedido: 403', () => {
    expect(() => guard.canActivate(as(null))).toThrow(ForbiddenException);
  });
});

describe('AnthropicProvider.readImage: a chamada ao modelo', () => {
  it('manda a imagem e o esquema, com esforço baixo, sem nova tentativa e com o tempo de quem chamou', async () => {
    const provider = new AnthropicProvider('chave-de-teste', 'modelo-de-teste');
    const create = jest.fn().mockResolvedValue({
      model: 'modelo-de-teste',
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: '{"value":"148,6","confidence":"high"}' }],
      usage: { input_tokens: 1700, output_tokens: 60, iterations: [] },
    });
    (provider as unknown as { client: unknown }).client = { beta: { messages: { create } } };
    const signal = new AbortController().signal;
    const r = await provider.readImage({ system: 's', prompt: 'p', imageBase64: JPEG, schema: { type: 'object' }, maxTokens: 2000, timeoutMs: 8000, signal });
    expect(r).toMatchObject({ text: '{"value":"148,6","confidence":"high"}', truncated: false, usage: { input: 1700, output: 60 } });
    const [body, options] = create.mock.calls[0] as [{ model: string; messages: { content: unknown[] }[]; output_config: unknown; fallbacks: unknown }, Record<string, unknown>];
    expect(body.model).toBe('modelo-de-teste');
    expect(body.messages[0]!.content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG } });
    expect(body.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: { type: 'object' } } });
    expect(body.fallbacks).toBe('default');
    expect(options).toEqual({ timeout: 8000, maxRetries: 0, signal });
  });

  it('recusa do modelo: texto vazio (vira "sem leitura")', async () => {
    const provider = new AnthropicProvider('chave-de-teste', 'modelo-de-teste');
    const create = jest.fn().mockResolvedValue({ model: 'm', stop_reason: 'refusal', stop_details: null, content: [], usage: { input_tokens: 1, output_tokens: 0 } });
    (provider as unknown as { client: unknown }).client = { beta: { messages: { create } } };
    await expect(provider.readImage({ system: 's', prompt: 'p', imageBase64: JPEG, schema: {}, maxTokens: 2000, timeoutMs: 8000 })).resolves.toMatchObject({ text: '' });
  });
});
