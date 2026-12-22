/* eslint-disable @typescript-eslint/no-explicit-any -- o Prisma de mentira deste teste guarda linhas soltas, sem o tipo do cliente gerado */
import { ConflictException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import * as argon2 from 'argon2';
import { createHmac, randomUUID } from 'node:crypto';
import { FUEL_APP_SOURCE, fuelRecordText, fuelShiftCloseText, fuelShiftOpenText } from '@app/shared';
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
        const r = { id: randomUUID(), ...data };
        records.push(r);
        return r;
      }),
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
  const notifications = { notify: jest.fn(async () => undefined) };
  const audit = { write: jest.fn(async () => undefined) };
  const photos = { save: jest.fn(async (name: string) => `2026-12/${name}.jpg`), read: jest.fn() };
  const config = { get: jest.fn((k: string) => (k === 'FUEL_PUMPS' ? '1,2,3' : undefined)) };
  const service = new FuelService(prisma, audit as any, notifications as any, photos as any, config as any);
  return { service, prisma, notifications, photos, shifts, records, consumption };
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

  it('fecha o turno dentro da tolerância sem avisar o PCM', async () => {
    const s = setup();
    const shift = await openShift(s, 1000);
    await s.service.record(recordInput(shift.shiftClientId, 600) as any);
    await s.service.record(recordInput(shift.shiftClientId, 398) as any);
    const base = { clientId: shift.shiftClientId, closedAt: now(), closeMeter: 2000 };
    const res = await s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) });
    expect(res).toMatchObject({ pumpLiters: 1000, recordsLiters: 998, records: 2, divergencePct: 0.2, withinTolerance: true, duplicate: false });
    expect(s.notifications.notify).not.toHaveBeenCalled();
    const again = await s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) });
    expect(again.duplicate).toBe(true);
  });

  it('diferença acima de 0,5% avisa o PCM com o caminho do turno', async () => {
    const s = setup();
    const shift = await openShift(s, 1000);
    await s.service.record(recordInput(shift.shiftClientId, 980) as any);
    const base = { clientId: shift.shiftClientId, closedAt: now(), closeMeter: 2000 };
    const res = await s.service.closeShift({ ...base, keyId: KEY_ID, signature: sign(fuelShiftCloseText(base)) });
    expect(res.withinTolerance).toBe(false);
    expect(res.divergencePct).toBe(2);
    expect(s.notifications.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ role: UserRole.PCM, severity: 'warning', href: `/consumo?turno=${shift.id}`, title: 'Bomba 2: diferença de 2% no turno' }),
    );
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
