/* eslint-disable @typescript-eslint/no-explicit-any -- o Prisma de mentira deste teste guarda linhas soltas, sem o tipo do cliente gerado */
import { ConflictException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import * as argon2 from 'argon2';
import { createHmac, randomUUID } from 'node:crypto';
import { FUEL_APP_SOURCE, fuelRecordsQuerySchema, fuelRecordText, fuelShiftCloseText, fuelShiftOpenText } from '@app/shared';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { FuelController } from './fuel.controller';
import { FuelService } from './fuel.service';

const SECRET = Buffer.alloc(32, 7).toString('base64');
const sign = (text: string, secret = SECRET) => createHmac('sha256', Buffer.from(secret, 'base64')).update(text).digest('base64');
const KEY_ID = randomUUID();
const USER = { id: randomUUID(), name: 'Carlos Abastecedor', isActive: true, role: UserRole.ABASTECEDOR };

function setup(opts: { revokedAt?: Date | null; role?: UserRole } = {}) {
  const shifts = new Map<string, any>();
  const records: any[] = [];
  const consumption: any[] = [];
  const prisma: any = {
    fuelDeviceKey: {
      findUnique: jest.fn(async ({ where }) =>
        where.id === KEY_ID
          ? { id: KEY_ID, secret: SECRET, revokedAt: opts.revokedAt ?? null, user: { ...USER, role: opts.role ?? USER.role } }
          : null,
      ),
      update: jest.fn(async () => ({})),
      create: jest.fn(async ({ data }) => ({ id: KEY_ID, ...data })),
    },
    fuelShift: {
      findUnique: jest.fn(async ({ where }) => [...shifts.values()].find((s) => s.clientId === where.clientId || s.id === where.id) ?? null),
      create: jest.fn(async ({ data }) => {
        const s = { id: randomUUID(), closedAt: null, pumpLiters: null, ...data, openMeter: new Prisma.Decimal(data.openMeter) };
        shifts.set(s.id, s);
        return s;
      }),
      update: jest.fn(async ({ where, data }) => Object.assign(shifts.get(where.id), data)),
    },
    fuelRecord: {
      findUnique: jest.fn(async ({ where }) => records.find((r) => r.clientId === where.clientId) ?? null),
      create: jest.fn(async ({ data }) => {
        const r = { id: randomUUID(), createdAt: new Date(), ...data };
        records.push(r);
        return r;
      }),
      findMany: jest.fn(async ({ where }) =>
        records
          .filter((r) => r.recordedAt >= where.recordedAt.gte && r.recordedAt < where.recordedAt.lt)
          .sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime())
          .map((r) => ({ ...r, user: { name: USER.name }, vehicle: { code: '759' } })),
      ),
      aggregate: jest.fn(async ({ where }) => {
        const rows = records.filter((r) => (where.shiftId ? r.shiftId === where.shiftId : r.vehicleId === where.vehicleId));
        return { _sum: { liters: rows.reduce((s, r) => s + Number(r.liters), 0) }, _count: rows.length };
      }),
    },
    vehicle: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, technology: 'DIESEL' })) },
    consumptionReading: {
      findFirst: jest.fn(async () => ({ tech: 'Padron AC' })),
      upsert: jest.fn(async (args) => consumption.push(args)),
    },
    user: { findUnique: jest.fn() },
  };
  const audit = { write: jest.fn(async () => undefined) };
  const photos = { save: jest.fn(async (name: string) => `2026-12/${name}.jpg`), read: jest.fn() };
  const config = { get: jest.fn((k: string) => (k === 'FUEL_PUMPS' ? '1,2,3' : undefined)) };
  const service = new FuelService(prisma, audit as any, photos as any, config as any);
  return { service, prisma, photos, shifts, records, consumption };
}

const now = () => new Date().toISOString();

async function openShift(s: ReturnType<typeof setup>, meter = 1000) {
  const base = { clientId: randomUUID(), pump: '2', openedAt: now(), openMeter: meter };
  const res = await s.service.openShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftOpenText(base)) });
  return { ...res, shiftClientId: base.clientId };
}

function recordInput(shiftClientId: string, liters: number, extra: Partial<{ odometerKm: number | null }> = {}) {
  const base = { clientId: randomUUID(), shiftClientId, vehicleId: randomUUID(), recordedAt: now(), odometerKm: extra.odometerKm ?? 812450, liters };
  return { ...base, keyId: KEY_ID, signature: sign(fuelRecordText(base)), ocr: { vehicle: '81759', odometer: '812450', liters: String(liters) }, photos: { bus: '/9j/AAAA' } };
}

/** Envio do aplicativo 1.1.0: as duas leituras da bomba, assinadas junto com os litros. */
function readingsInput(shiftClientId: string, pumpStart: number, pumpEnd: number, liters: number) {
  const base = { clientId: randomUUID(), shiftClientId, vehicleId: randomUUID(), recordedAt: now(), odometerKm: 812450, liters, pumpStart, pumpEnd };
  return {
    ...base,
    keyId: KEY_ID,
    signature: sign(fuelRecordText(base)),
    ocr: { vehicle: '81759', odometer: '812450', liters: String(pumpEnd), pumpStart: String(pumpStart) },
    photos: { bus: '/9j/AAAA', pump: '/9j/AAAA', pumpStart: '/9j/AAAA' },
  };
}

/** Envio do aplicativo 1.2.0: sem turno, com as duas leituras da bomba. */
function soloInput(pumpStart: number, pumpEnd: number, liters: number, extra: Partial<{ vehicleId: string; recordedAt: string }> = {}) {
  const base = {
    clientId: randomUUID(),
    vehicleId: extra.vehicleId ?? randomUUID(),
    recordedAt: extra.recordedAt ?? now(),
    odometerKm: 812450,
    liters,
    pumpStart,
    pumpEnd,
  };
  return {
    ...base,
    keyId: KEY_ID,
    signature: sign(fuelRecordText(base)),
    ocr: { vehicle: '81759', odometer: '812450', liters: String(pumpEnd), pumpStart: String(pumpStart) },
    photos: { bus: '/9j/AAAA', odometer: '/9j/AAAA', pump: '/9j/AAAA', pumpStart: '/9j/AAAA' },
  };
}

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

describe('FuelService: abastecimento sem turno (aplicativo 1.2.0)', () => {
  it('grava sem turno, com as quatro fotos, e recalcula o consumo do dia do carro', async () => {
    const s = setup();
    const input = soloInput(1102.1, 1284.6, 182.5);
    const res = await s.service.record(input as any);
    expect(res).toMatchObject({ clientId: input.clientId, duplicate: false });
    expect(s.prisma.fuelShift.findUnique).not.toHaveBeenCalled();
    expect(s.records[0]).toMatchObject({
      shiftId: null,
      userId: USER.id,
      vehicleId: input.vehicleId,
      liters: 182.5,
      pumpStart: 1102.1,
      pumpEnd: 1284.6,
      busPhoto: `2026-12/${input.clientId}-bus.jpg`,
      odometerPhoto: `2026-12/${input.clientId}-odometer.jpg`,
      pumpPhoto: `2026-12/${input.clientId}-pump.jpg`,
      pumpStartPhoto: `2026-12/${input.clientId}-pumpStart.jpg`,
    });
    expect(s.consumption[0]).toMatchObject({
      where: { vehicleId_date: { vehicleId: input.vehicleId } },
      update: { amount: 182.5, source: FUEL_APP_SOURCE },
      create: { amount: 182.5, source: FUEL_APP_SOURCE, tech: 'Padron AC' },
    });
    // Sem turno não há conta de encerrante.
    expect(s.prisma.fuelShift.update).not.toHaveBeenCalled();
  });

  it('o consumo do dia soma o abastecimento sem turno com o que veio de um turno antigo', async () => {
    const s = setup();
    const vehicleId = randomUUID();
    const shift = await openShift(s);
    const old = { clientId: randomUUID(), shiftClientId: shift.shiftClientId, vehicleId, recordedAt: now(), odometerKm: 812300, liters: 100 };
    await s.service.record({ ...old, keyId: KEY_ID, signature: sign(fuelRecordText(old)), ocr: {}, photos: {} } as any);
    await s.service.record(soloInput(0, 60.5, 60.5, { vehicleId }) as any);
    expect(s.records.map((r) => r.shiftId)).toEqual([shift.id, null]);
    expect(s.consumption[1]).toMatchObject({ update: { amount: 160.5, source: FUEL_APP_SOURCE } });
  });

  it('a assinatura sem turno tem a posição do turno vazia, e só ela confere', async () => {
    const s = setup();
    const input = soloInput(1102.1, 1284.6, 182.5);
    const text = ['record', input.clientId, '', input.vehicleId, input.recordedAt, '812450', '182.50', '1102.10', '1284.60'].join('|');
    expect(fuelRecordText(input)).toBe(text);
    await expect(s.service.record({ ...input, signature: sign(text) } as any)).resolves.toMatchObject({ duplicate: false });
  });

  it('assinatura errada é recusada: outra chave, dado alterado ou turno colado depois', async () => {
    const s = setup();
    const input = soloInput(1102.1, 1284.6, 182.5);
    const bad = { response: { code: 'FUEL_BAD_SIGNATURE' } };
    const otherKey = Buffer.alloc(32, 9).toString('base64');
    await expect(s.service.record({ ...input, signature: sign(fuelRecordText(input), otherKey) } as any)).rejects.toMatchObject(bad);
    await expect(s.service.record({ ...input, vehicleId: randomUUID() } as any)).rejects.toMatchObject(bad);
    await expect(s.service.record({ ...input, odometerKm: 812999 } as any)).rejects.toMatchObject(bad);
    // Assinado sem turno e enviado com um turno que existe: o texto muda, não passa.
    const shift = await openShift(s);
    await expect(s.service.record({ ...input, shiftClientId: shift.shiftClientId } as any)).rejects.toMatchObject(bad);
    expect(s.records).toHaveLength(0);
    expect(s.consumption).toHaveLength(0);
  });

  it('as outras conferências continuam: leituras, relógio, carro e chave revogada', async () => {
    const s = setup();
    await expect(s.service.record(soloInput(1284.6, 1102.1, 182.5) as any)).rejects.toThrow('A leitura do fim é menor que a do início.');
    await expect(s.service.record(soloInput(1102.1, 1284.6, 190) as any)).rejects.toThrow(/não conferem/);
    const future = soloInput(0, 50, 50, { recordedAt: new Date(Date.now() + 3_600_000).toISOString() });
    await expect(s.service.record(future as any)).rejects.toThrow(/adiantada/);
    s.prisma.vehicle.findUnique.mockResolvedValueOnce(null);
    await expect(s.service.record(soloInput(0, 50, 50) as any)).rejects.toThrow('Carro não encontrado');
    // Carro elétrico: o consumo do dia dele é em kWh, e o registro em litros não entra.
    s.prisma.vehicle.findUnique.mockResolvedValueOnce({ id: 'e1', technology: 'ELECTRIC' });
    await expect(s.service.record(soloInput(0, 50, 50) as any)).rejects.toThrow('Carro não abastece diesel');
    expect(s.records).toHaveLength(0);
    const revoked = setup({ revokedAt: new Date(Date.now() - 60_000) });
    await expect(revoked.service.record(soloInput(0, 50, 50) as any)).rejects.toMatchObject({ response: { code: 'FUEL_KEY_REVOKED' } });
  });

  it('reenvio do mesmo clientId não duplica nem mexe de novo no consumo', async () => {
    const s = setup();
    const input = soloInput(0, 148.62, 148.62);
    const first = await s.service.record(input as any);
    const again = await s.service.record(input as any);
    expect(again).toEqual({ id: first.id, clientId: input.clientId, duplicate: true });
    expect(s.records).toHaveLength(1);
    expect(s.prisma.fuelRecord.create).toHaveBeenCalledTimes(1);
    expect(s.consumption).toHaveLength(1);
  });

  it('dois envios iguais ao mesmo tempo: o segundo devolve o primeiro', async () => {
    const s = setup();
    const input = soloInput(0, 80, 80);
    const stored = { id: randomUUID(), clientId: input.clientId };
    s.prisma.fuelRecord.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
    s.prisma.fuelRecord.findUniqueOrThrow = jest.fn(async () => stored);
    await expect(s.service.record(input as any)).resolves.toEqual({ ...stored, duplicate: true });
    expect(s.consumption).toHaveLength(0);
  });

  it('com turno continua igual: espera a abertura, grava o turno e refaz a conta depois do fechamento', async () => {
    const s = setup();
    await expect(s.service.record(readingsInput(randomUUID(), 0, 100, 100) as any)).rejects.toMatchObject({
      response: { code: 'FUEL_SHIFT_PENDING' },
    });
    const shift = await openShift(s, 1000);
    await s.service.record(readingsInput(shift.shiftClientId, 0, 100, 100) as any);
    expect(s.records[0].shiftId).toBe(shift.id);
    const close = { clientId: shift.shiftClientId, closedAt: now(), closeMeter: 1150 };
    await s.service.closeShift({ ...close, keyId: KEY_ID, signature: sign(fuelShiftCloseText(close)) });
    await s.service.record(readingsInput(shift.shiftClientId, 0, 50, 50) as any);
    // O abastecimento sem turno não entra na conta de turno nenhum.
    await s.service.record(soloInput(0, 70, 70) as any);
    expect(s.shifts.get(shift.id)).toMatchObject({ recordsLiters: 150, divergencePct: 0 });
  });
});

describe('FuelService: lista de abastecimentos do aplicativo', () => {
  it('traz os registros com e sem turno, do mais recente para o mais antigo, e soma litros, registros e carros', async () => {
    const s = setup();
    const carA = randomUUID();
    const carB = randomUUID();
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const shift = await openShift(s);
    const old = { clientId: randomUUID(), shiftClientId: shift.shiftClientId, vehicleId: carA, recordedAt: at(3), odometerKm: 812450, liters: 148.6 };
    await s.service.record({ ...old, keyId: KEY_ID, signature: sign(fuelRecordText(old)), ocr: { liters: '148,6' }, photos: {} } as any);
    const typed = soloInput(1102.1, 1284.6, 182.5, { vehicleId: carB, recordedAt: at(1) });
    typed.ocr.pumpStart = '1182.1';
    typed.signature = sign(fuelRecordText(typed));
    await s.service.record(typed as any);
    await s.service.record(soloInput(0, 60.25, 60.25, { vehicleId: carA, recordedAt: at(2) }) as any);

    const today = localDay(new Date());
    const list = await s.service.records({ from: today, to: today });
    expect(list.totals).toEqual({ liters: 391.35, records: 3, vehicles: 2 });
    expect(list.records.map((r) => r.liters)).toEqual([182.5, 60.25, 148.6]);
    expect(list.records[0]).toMatchObject({
      vehicleId: carB,
      vehicleCode: '759',
      user: USER.name,
      odometerKm: 812450,
      pumpStart: 1102.1,
      pumpEnd: 1284.6,
      corrected: { vehicle: false, odometer: false, liters: false, pumpStart: true },
      photos: { bus: true, odometer: true, pump: true, pumpStart: true },
    });
    expect(list.records[2]).toMatchObject({ pumpStart: null, pumpEnd: null, corrected: { liters: false }, photos: { bus: false, pump: false } });
    const where = s.prisma.fuelRecord.findMany.mock.calls[0][0];
    expect(where.where).toEqual({ recordedAt: { gte: new Date(`${today}T00:00:00`), lt: expect.any(Date) } });
    expect(where.where.recordedAt.lt.getTime() - where.where.recordedAt.gte.getTime()).toBeGreaterThanOrEqual(23 * 3_600_000);
    expect(where.orderBy).toEqual([{ recordedAt: 'desc' }, { createdAt: 'desc' }]);
  });

  it('foto que o celular não leu: o valor digitado inteiro sai marcado como digitado', async () => {
    const s = setup();
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    // Nenhuma das quatro fotos foi lida: a pessoa digitou tudo.
    const unread = soloInput(1102.1, 1284.6, 182.5, { recordedAt: at(1) });
    unread.ocr = {} as any;
    await s.service.record(unread as any);
    // Sem hodômetro (painel apagado): não há valor para marcar.
    const noKm = { clientId: randomUUID(), vehicleId: randomUUID(), recordedAt: at(2), odometerKm: null, liters: 50, pumpStart: 0, pumpEnd: 50 };
    await s.service.record({ ...noKm, keyId: KEY_ID, signature: sign(fuelRecordText(noKm)), ocr: {}, photos: {} } as any);
    // Registro antigo, só com os litros e sem foto: não guardava a leitura, não é marcado.
    const old = { clientId: randomUUID(), vehicleId: randomUUID(), recordedAt: at(3), odometerKm: 812450, liters: 148.6 };
    await s.service.record({ ...old, keyId: KEY_ID, signature: sign(fuelRecordText(old)), ocr: {}, photos: {} } as any);
    // Registro antigo com a foto da bomba que não foi lida: os litros foram digitados.
    const oldPhoto = { clientId: randomUUID(), vehicleId: randomUUID(), recordedAt: at(4), odometerKm: 812450, liters: 148.6 };
    await s.service.record({ ...oldPhoto, keyId: KEY_ID, signature: sign(fuelRecordText(oldPhoto)), ocr: { odometer: '812450' }, photos: { pump: '/9j/AAAA' } } as any);

    const today = localDay(new Date());
    const list = await s.service.records({ from: today, to: today });
    expect(list.records.map((r) => r.corrected)).toEqual([
      { vehicle: true, odometer: true, liters: true, pumpStart: true },
      { vehicle: true, odometer: false, liters: true, pumpStart: true },
      { vehicle: false, odometer: false, liters: false, pumpStart: false },
      { vehicle: false, odometer: false, liters: true, pumpStart: false },
    ]);
  });

  it('período sem abastecimento devolve a lista vazia e os totais zerados', async () => {
    const s = setup();
    await s.service.record(soloInput(0, 50, 50) as any);
    await expect(s.service.records({ from: '2026-01-01', to: '2026-01-31' })).resolves.toEqual({
      records: [],
      totals: { liters: 0, records: 0, vehicles: 0 },
    });
  });

  it('a foto do registro sem turno é servida pelo id do abastecimento', async () => {
    const s = setup();
    await s.service.record(soloInput(0, 50, 50) as any);
    const rec = s.records[0];
    s.prisma.fuelRecord.findUnique.mockResolvedValueOnce(rec);
    s.photos.read.mockResolvedValueOnce(Buffer.from([0xff, 0xd8]));
    await expect(s.service.photo('pumpStart', rec.id)).resolves.toEqual(Buffer.from([0xff, 0xd8]));
    expect(s.photos.read).toHaveBeenCalledWith(rec.pumpStartPhoto);
    s.prisma.fuelRecord.findUnique.mockResolvedValueOnce({ ...rec, odometerPhoto: null });
    await expect(s.service.photo('odometer', rec.id)).rejects.toThrow('Foto não encontrada');
  });
});

describe('FuelController: perfis', () => {
  const roles = (method: keyof FuelController) => Reflect.getMetadata(ROLES_KEY, FuelController.prototype[method]) as UserRole[];
  const readers = [UserRole.ADMIN, UserRole.PCM, UserRole.GESTAO, UserRole.MANUTENCAO];

  it('a lista de abastecimentos abre para os mesmos perfis da lista de turnos, e para ninguém mais', () => {
    expect(roles('records')).toEqual(readers);
    expect(roles('records')).toEqual(roles('shifts'));
    expect(roles('shift')).toEqual(readers);
    expect(roles('photo')).toEqual(readers);
    expect(roles('records')).not.toContain(UserRole.ABASTECEDOR);
  });

  it('só o abastecedor e o administrador baixam os carros e pedem a chave do celular', () => {
    expect(roles('setup')).toEqual([UserRole.ABASTECEDOR, UserRole.ADMIN]);
    expect(roles('deviceKey')).toEqual([UserRole.ABASTECEDOR, UserRole.ADMIN]);
  });

  it('a rota confere o período e entrega a lista do serviço', async () => {
    const list = { records: [], totals: { liters: 0, records: 0, vehicles: 0 } };
    const fuel = { records: jest.fn(async () => list) };
    const controller = new FuelController(fuel as any, {} as any);
    await expect(controller.records({ from: '2026-12-01', to: '2026-12-22' })).resolves.toBe(list);
    expect(fuelRecordsQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-22' }).success).toBe(true);
    expect(fuelRecordsQuerySchema.safeParse({ from: '01/12/2026', to: '2026-12-22' }).success).toBe(false);
    expect(fuelRecordsQuerySchema.safeParse({ from: '2026-12-01' }).success).toBe(false);
  });
});

describe('FuelService', () => {
  it('abre o turno com a assinatura do celular e não duplica no reenvio', async () => {
    const s = setup();
    const base = { clientId: randomUUID(), pump: '2', openedAt: now(), openMeter: 1284512.4 };
    const input = { ...base, keyId: KEY_ID, signature: sign(fuelShiftOpenText(base)) };
    const first = await s.service.openShift(input);
    const again = await s.service.openShift(input);
    expect(first.duplicate).toBe(false);
    expect(again).toEqual({ id: first.id, clientId: base.clientId, duplicate: true });
    expect(s.prisma.fuelShift.create).toHaveBeenCalledTimes(1);
  });

  it('recusa assinatura que não confere (dado alterado depois de assinado)', async () => {
    const s = setup();
    const base = { clientId: randomUUID(), pump: '2', openedAt: now(), openMeter: 1000 };
    const input = { ...base, openMeter: 2000, keyId: KEY_ID, signature: sign(fuelShiftOpenText(base)) };
    await expect(s.service.openShift(input)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('chave revogada (PIN trocado) não assina registro novo, mas o anterior à troca vale', async () => {
    const revokedAt = new Date(Date.now() - 60_000);
    const s = setup({ revokedAt });
    const base = { clientId: randomUUID(), pump: '1', openedAt: now(), openMeter: 10 };
    await expect(s.service.openShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftOpenText(base)) })).rejects.toMatchObject({
      response: { code: 'FUEL_KEY_REVOKED' },
    });
    const before = { ...base, clientId: randomUUID(), openedAt: new Date(revokedAt.getTime() - 3_600_000).toISOString() };
    await expect(s.service.openShift({ ...before, keyId: KEY_ID, signature: sign(fuelShiftOpenText(before)) })).resolves.toMatchObject({ duplicate: false });
  });

  it('bomba que não existe e relógio adiantado são recusados', async () => {
    const s = setup();
    const bad = { clientId: randomUUID(), pump: '9', openedAt: now(), openMeter: 1 };
    await expect(s.service.openShift({ ...bad, keyId: KEY_ID, signature: sign(fuelShiftOpenText(bad)) })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    const future = { clientId: randomUUID(), pump: '1', openedAt: new Date(Date.now() + 3_600_000).toISOString(), openMeter: 1 };
    await expect(s.service.openShift({ ...future, keyId: KEY_ID, signature: sign(fuelShiftOpenText(future)) })).rejects.toThrow(/adiantada/);
  });

  it('registro antes da abertura chegar pede para tentar de novo (409)', async () => {
    const s = setup();
    await expect(s.service.record(recordInput(randomUUID(), 100) as any)).rejects.toBeInstanceOf(ConflictException);
  });

  it('grava o abastecimento, as fotos e o dia oficial de consumo do carro', async () => {
    const s = setup();
    const shift = await openShift(s);
    const input = recordInput(shift.shiftClientId, 148.6);
    const res = await s.service.record(input as any);
    expect(res.duplicate).toBe(false);
    expect(s.records[0]).toMatchObject({ liters: 148.6, odometerKm: 812450, userId: USER.id, busPhoto: `2026-12/${input.clientId}-bus.jpg` });
    expect(s.consumption[0]).toMatchObject({
      update: { amount: 148.6, source: FUEL_APP_SOURCE },
      create: { amount: 148.6, source: FUEL_APP_SOURCE, tech: 'Padron AC' },
    });
    const again = await s.service.record(input as any);
    expect(again.duplicate).toBe(true);
    expect(s.records).toHaveLength(1);
  });

  it('guarda as duas leituras da bomba e as duas fotos; os litros são o fim menos o início', async () => {
    const s = setup();
    const shift = await openShift(s);
    const input = readingsInput(shift.shiftClientId, 1102.1, 1284.6, 182.5);
    const res = await s.service.record(input as any);
    expect(res.duplicate).toBe(false);
    expect(s.records[0]).toMatchObject({
      liters: 182.5,
      pumpStart: 1102.1,
      pumpEnd: 1284.6,
      ocrLiters: '1284.6',
      ocrPumpStart: '1102.1',
      pumpPhoto: `2026-12/${input.clientId}-pump.jpg`,
      pumpStartPhoto: `2026-12/${input.clientId}-pumpStart.jpg`,
    });
    expect(s.consumption[0]).toMatchObject({ update: { amount: 182.5 } });
  });

  it('visor que zera a cada carro: início 0 e os litros são a leitura do fim', async () => {
    const s = setup();
    const shift = await openShift(s);
    await s.service.record(readingsInput(shift.shiftClientId, 0, 148.62, 148.62) as any);
    expect(s.records[0]).toMatchObject({ liters: 148.62, pumpStart: 0, pumpEnd: 148.62 });
  });

  it('recusa fim menor que o início, litros que não fecham com as leituras e leitura pela metade', async () => {
    const s = setup();
    const shift = await openShift(s);
    await expect(s.service.record(readingsInput(shift.shiftClientId, 1284.6, 1102.1, 182.5) as any)).rejects.toThrow(
      'A leitura do fim é menor que a do início.',
    );
    await expect(s.service.record(readingsInput(shift.shiftClientId, 1102.1, 1284.6, 190) as any)).rejects.toThrow(/não conferem/);
    const half = { clientId: randomUUID(), shiftClientId: shift.shiftClientId, vehicleId: randomUUID(), recordedAt: now(), odometerKm: null, liters: 100, pumpEnd: 100 };
    await expect(
      s.service.record({ ...half, keyId: KEY_ID, signature: sign(fuelRecordText(half)), ocr: {}, photos: {} } as any),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(s.records).toHaveLength(0);
  });

  it('leitura da bomba alterada depois de assinada não passa', async () => {
    const s = setup();
    const shift = await openShift(s);
    const input = readingsInput(shift.shiftClientId, 1102.1, 1284.6, 182.5);
    await expect(s.service.record({ ...input, pumpStart: 1100.1, pumpEnd: 1282.6 } as any)).rejects.toMatchObject({
      response: { code: 'FUEL_BAD_SIGNATURE' },
    });
  });

  it('envio do aplicativo 1.0.0 (sem leituras) continua valendo, com a assinatura de antes', async () => {
    const s = setup();
    const shift = await openShift(s);
    const base = { clientId: randomUUID(), shiftClientId: shift.shiftClientId, vehicleId: randomUUID(), recordedAt: now(), odometerKm: 812450, liters: 148.6 };
    // O texto que o 1.0.0 assina, montado à mão: não pode mudar.
    const text = ['record', base.clientId, base.shiftClientId, base.vehicleId, base.recordedAt, '812450', '148.60'].join('|');
    expect(fuelRecordText(base)).toBe(text);
    expect(fuelRecordText({ ...base, pumpStart: null, pumpEnd: undefined })).toBe(text);
    const res = await s.service.record({ ...base, keyId: KEY_ID, signature: sign(text), ocr: { liters: '148.6' }, photos: { pump: '/9j/AAAA' } } as any);
    expect(res.duplicate).toBe(false);
    expect(s.records[0]).toMatchObject({ liters: 148.6, pumpStart: null, pumpEnd: null, ocrPumpStart: null, pumpStartPhoto: null });
    expect(s.records[0].pumpPhoto).toBe(`2026-12/${base.clientId}-pump.jpg`);
  });

  it('o turno mostra as leituras e o que foi digitado, e o registro antigo segue sem início', async () => {
    const s = setup();
    const shift = await openShift(s);
    const typed = readingsInput(shift.shiftClientId, 1102.1, 1284.6, 182.5);
    typed.ocr.pumpStart = '1182.1';
    await s.service.record(typed as any);
    await s.service.record(recordInput(shift.shiftClientId, 148.6) as any);
    s.prisma.fuelShift.findUnique.mockResolvedValueOnce({
      ...s.shifts.get(shift.id),
      openedBy: { name: USER.name },
      closedBy: null,
      records: s.records.map((r) => ({ ...r, user: { name: USER.name }, vehicle: { code: '759' } })),
    });
    const detail = await s.service.shift(shift.id);
    expect(detail.recordsLiters).toBe(331.1);
    expect(detail.records[0]).toMatchObject({
      liters: 182.5,
      pumpStart: 1102.1,
      pumpEnd: 1284.6,
      corrected: { liters: false, pumpStart: true },
      photos: { pump: true, pumpStart: true },
    });
    expect(detail.records[1]).toMatchObject({
      liters: 148.6,
      pumpStart: null,
      pumpEnd: null,
      corrected: { liters: false, pumpStart: false },
      photos: { pump: false, pumpStart: false },
    });
  });

  it('fecha o turno dentro da tolerância e não duplica no reenvio', async () => {
    const s = setup();
    const shift = await openShift(s, 1000);
    await s.service.record(recordInput(shift.shiftClientId, 600) as any);
    await s.service.record(recordInput(shift.shiftClientId, 398) as any);
    const base = { clientId: shift.shiftClientId, closedAt: now(), closeMeter: 2000 };
    const res = await s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) });
    expect(res).toMatchObject({ pumpLiters: 1000, recordsLiters: 998, records: 2, divergencePct: 0.2, withinTolerance: true, duplicate: false });
    const again = await s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) });
    expect(again.duplicate).toBe(true);
  });

  it('diferença acima de 0,5% fica gravada no turno, sem aviso no sininho', async () => {
    const s = setup();
    const shift = await openShift(s, 1000);
    await s.service.record(recordInput(shift.shiftClientId, 980) as any);
    const base = { clientId: shift.shiftClientId, closedAt: now(), closeMeter: 2000 };
    const res = await s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) });
    expect(res.withinTolerance).toBe(false);
    expect(res.divergencePct).toBe(2);
    expect(s.shifts.get(shift.id)).toMatchObject({ pumpLiters: 1000, recordsLiters: 980, divergencePct: 2 });
  });

  it('encerrante de fechamento menor que o da abertura é recusado', async () => {
    const s = setup();
    const shift = await openShift(s, 5000);
    const base = { clientId: shift.shiftClientId, closedAt: now(), closeMeter: 4000 };
    await expect(s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });

  it('registro que chega depois do fechamento refaz a conta do turno', async () => {
    const s = setup();
    const shift = await openShift(s, 1000);
    const base = { clientId: shift.shiftClientId, closedAt: now(), closeMeter: 1100 };
    await s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) });
    await s.service.record(recordInput(shift.shiftClientId, 100) as any);
    const stored = s.shifts.get(shift.id);
    expect(stored.recordsLiters).toBe(100);
    expect(stored.divergencePct).toBe(0);
  });

  it('a chave do celular só sai com o PIN certo, e trava depois de 5 erros', async () => {
    const s = setup();
    const pinHash = await argon2.hash('2580', { type: argon2.argon2id });
    s.prisma.user.findUnique.mockResolvedValue({ ...USER, pinHash });
    await expect(s.service.issueDeviceKey(USER.id, { pin: '2580' })).resolves.toMatchObject({ keyId: KEY_ID, userId: USER.id });
    for (let i = 0; i < 5; i++) await expect(s.service.issueDeviceKey(USER.id, { pin: '1357' })).rejects.toThrow(/PIN incorreto/);
    await expect(s.service.issueDeviceKey(USER.id, { pin: '2580' })).rejects.toThrow(/Muitos PINs errados/);
  });

  it('sem PIN cadastrado, o celular pede o cadastro', async () => {
    const s = setup();
    s.prisma.user.findUnique.mockResolvedValue({ ...USER, pinHash: null });
    await expect(s.service.issueDeviceKey(USER.id, { pin: '2580' })).rejects.toMatchObject({ response: { code: 'FUEL_PIN_NOT_SET' } });
  });
});
