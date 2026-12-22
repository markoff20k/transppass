import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FuelVehicle } from '@app/shared';

const net = vi.hoisted(() => ({ connected: true }));
const api = vi.hoisted(() => ({ authed: vi.fn() }));
const cam = vi.hoisted(() => ({ readText: vi.fn() }));
const dev = vi.hoisted(() => ({
  current: 'u1' as string | null,
  users: [{ userId: 'u1', name: 'Carlos', tokens: { accessToken: 'a', refreshToken: 'r' } as { accessToken: string; refreshToken: string } | null }],
  upsertUser: vi.fn(async () => []),
}));

vi.mock('@capacitor/network', () => ({ Network: { getStatus: async () => ({ connected: net.connected }) } }));
vi.mock('./api', () => ({ authed: api.authed }));
vi.mock('./camera', () => ({ readText: cam.readText }));
vi.mock('./device', () => ({ loadCurrent: async () => dev.current, loadUsers: async () => dev.users, upsertUser: dev.upsertUser }));

import { readOdometerPhoto, readPhotoRemote, readPumpPhoto, readVehiclePhoto } from './remote-read';

const photo = { base64: '/9j/AAAA' };
const car = (code: string, ccoPrefix: string): FuelVehicle => ({ id: code, code, ccoPrefix, model: null, typicalLiters: 137, lastKm: 812214, lastKmAt: null });
const fleet = [car('562', '81562'), car('759', '81759')];

beforeEach(() => {
  net.connected = true;
  dev.current = 'u1';
  dev.users[0]!.tokens = { accessToken: 'a', refreshToken: 'r' };
  api.authed.mockReset();
  cam.readText.mockReset().mockResolvedValue([]);
});

describe('readPhotoRemote', () => {
  it('com sinal e sessão: chama a rota com o tipo, a foto e a dica, no tempo limite de 8 s', async () => {
    api.authed.mockResolvedValue({ value: '148,6', confidence: 'high' });
    await expect(readPhotoRemote('pump', photo, { near: 150.004 })).resolves.toEqual({ value: '148,6', confidence: 'high' });
    const [path, tokens, , options] = api.authed.mock.calls[0]!;
    expect(path).toBe('/fuel/read-photo');
    expect(tokens).toEqual({ accessToken: 'a', refreshToken: 'r' });
    expect(options).toEqual({ body: { kind: 'pump', photo: '/9j/AAAA', hint: { near: 150 } }, timeoutMs: 8_000 });
  });

  it('sem sinal: não chama o servidor e devolve null', async () => {
    net.connected = false;
    await expect(readPhotoRemote('pump', photo)).resolves.toBeNull();
    expect(api.authed).not.toHaveBeenCalled();
  });

  it('sem sessão no celular: devolve null', async () => {
    dev.users[0]!.tokens = null;
    await expect(readPhotoRemote('vehicle', photo)).resolves.toBeNull();
    dev.current = null;
    await expect(readPhotoRemote('vehicle', photo)).resolves.toBeNull();
    expect(api.authed).not.toHaveBeenCalled();
  });

  it('erro do servidor ou da rede: devolve null, sem lançar', async () => {
    api.authed.mockRejectedValue(new Error('Erro 500 no servidor.'));
    await expect(readPhotoRemote('odometer', photo, { lastKm: 812214 })).resolves.toBeNull();
  });

  it('tempo esgotado: devolve null no prazo, mesmo com a chamada pendurada', async () => {
    api.authed.mockReturnValue(new Promise(() => undefined));
    const started = Date.now();
    await expect(readPhotoRemote('pump', photo, {}, 40)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('resposta estranha: valor vazio vira null e confiança desconhecida vira baixa', async () => {
    api.authed.mockResolvedValue({ value: '  ', confidence: 'high' });
    await expect(readPhotoRemote('pump', photo)).resolves.toEqual({ value: null, confidence: 'low' });
    api.authed.mockResolvedValue({ value: '148,6', confidence: 'altíssima' });
    await expect(readPhotoRemote('pump', photo)).resolves.toEqual({ value: '148,6', confidence: 'low' });
    api.authed.mockResolvedValue(undefined);
    await expect(readPhotoRemote('pump', photo)).resolves.toBeNull();
  });

  it('sessão renovada no meio da chamada fica gravada na pessoa', async () => {
    api.authed.mockImplementation(async (_p: string, _t: unknown, save: (t: unknown) => Promise<void>) => {
      await save({ accessToken: 'novo', refreshToken: 'novo-r' });
      return { value: '81562', confidence: 'high' };
    });
    await readPhotoRemote('vehicle', photo);
    expect(dev.upsertUser).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', tokens: { accessToken: 'novo', refreshToken: 'novo-r' } }));
  });
});

describe('as duas leituras juntas', () => {
  it('bomba: o celular perdeu o ponto decimal e o servidor leu certo → vale a do servidor', async () => {
    cam.readText.mockResolvedValue([{ text: '1436', height: 80 }]);
    api.authed.mockResolvedValue({ value: '148,6', confidence: 'high' });
    await expect(readPumpPhoto(photo, { expected: 150, min: 0 })).resolves.toMatchObject({ value: 148.6, source: 'server', conflict: true, check: true });
    expect(api.authed.mock.calls[0]![3].body).toEqual({ kind: 'pump', photo: '/9j/AAAA', hint: { near: 150 } });
  });

  it('bomba sem sinal: vale a leitura do celular, como antes', async () => {
    net.connected = false;
    cam.readText.mockResolvedValue([{ text: 'LITROS', height: 20 }, { text: '148,6', height: 80 }]);
    await expect(readPumpPhoto(photo)).resolves.toMatchObject({ value: 148.6, source: 'device', confidence: 'low' });
  });

  it('carro: o mesmo formato de pickVehicle, com a origem', async () => {
    cam.readText.mockResolvedValue([{ text: '8 1562', height: 90 }]);
    api.authed.mockResolvedValue({ value: '81562', confidence: 'high' });
    const r = await readVehiclePhoto(photo, fleet);
    expect(r.vehicle?.code).toBe('562');
    expect(r).toMatchObject({ read: '81562', source: 'both', confidence: 'high' });
  });

  it('hodômetro: o mesmo formato de pickOdometer (km, plausible), com a dica do último km', async () => {
    api.authed.mockResolvedValue({ value: '812450', confidence: 'high' });
    await expect(readOdometerPhoto(photo, 812214)).resolves.toMatchObject({ km: 812450, plausible: true, source: 'server', confidence: 'high' });
    expect(api.authed.mock.calls[0]![3].body.hint).toEqual({ lastKm: 812214 });
  });

});
