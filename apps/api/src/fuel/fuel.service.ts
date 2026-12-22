import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, UserRole, VehicleTechnology } from '@prisma/client';
import * as argon2 from 'argon2';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  FUEL_APP_SOURCE,
  FUEL_TOLERANCE_PCT,
  fuelDivergencePct,
  fuelPumpReadingsError,
  fuelRecordText,
  fuelShiftCloseText,
  fuelShiftOpenText,
  type FuelDeviceKey,
  type FuelDeviceKeyRequest,
  type FuelPhotoKind,
  type FuelPumpState,
  type FuelRecordInput,
  type FuelRecordList,
  type FuelRecordRow,
  type FuelRecordsQuery,
  type FuelSetup,
  type FuelShiftCloseInput,
  type FuelShiftCloseResult,
  type FuelShiftDetail,
  type FuelShiftList,
  type FuelShiftOpenInput,
  type FuelShiftRow,
  type FuelShiftsQuery,
  type FuelSyncResult,
  type FuelVehicle,
} from '@app/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { addDays, isoDay } from '../consumption/consumption.calc';
import { FuelPhotoStore } from './fuel-photos';

/** Quem registra abastecimento: o abastecedor e, para testar e socorrer, o administrador. */
export const FUEL_WRITERS: UserRole[] = [UserRole.ABASTECEDOR, UserRole.ADMIN];

/** Erros de PIN ao pedir a chave do celular: 5 em 15 minutos travam a pessoa até a janela passar. */
const KEY_TRIES = 5;
const KEY_WINDOW_MS = 15 * 60_000;

const n = (d: Prisma.Decimal | number | null | undefined): number | null => (d == null ? null : Number(d));
const liters = (v: number): string => v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

@Injectable()
export class FuelService {
  private readonly log = new Logger('Abastecimento');
  private readonly pumpList: string[];
  private readonly keyFails = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly photos: FuelPhotoStore,
    config: ConfigService,
  ) {
    const raw = config.get<string>('FUEL_PUMPS') ?? '1,2,3';
    this.pumpList = raw.split(',').map((p) => p.trim()).filter(Boolean);
    if (this.pumpList.length === 0) this.pumpList = ['1'];
  }

  // -------------------------------------------------------------------------
  // O que o celular baixa

  async setup(): Promise<FuelSetup> {
    const vehicles = await this.prisma.vehicle.findMany({
      where: { isActive: true, technology: VehicleTechnology.DIESEL },
      select: { id: true, code: true, ccoPrefix: true, model: true },
      orderBy: { code: 'asc' },
    });
    const since = new Date(Date.now() - 60 * 86_400_000);
    const [appTypical, sheetTypical, appKm, odoKm] = await Promise.all([
      this.prisma.$queryRaw<{ vehicleId: string; med: number }[]>`
        SELECT "vehicleId", percentile_cont(0.5) WITHIN GROUP (ORDER BY liters)::float AS med
        FROM fuel_records WHERE "recordedAt" >= ${since}
        GROUP BY "vehicleId" HAVING count(*) >= 3`,
      this.prisma.$queryRaw<{ vehicleId: string; med: number }[]>`
        SELECT "vehicleId", percentile_cont(0.5) WITHIN GROUP (ORDER BY amount)::float AS med
        FROM consumption_readings
        WHERE energy = 'DIESEL' AND amount > 0 AND date >= ${since}::date
        GROUP BY "vehicleId" HAVING count(*) >= 3`,
      this.prisma.$queryRaw<{ vehicleId: string; km: number; at: Date }[]>`
        SELECT DISTINCT ON ("vehicleId") "vehicleId", "odometerKm" AS km, "recordedAt" AS at
        FROM fuel_records WHERE "odometerKm" IS NOT NULL
        ORDER BY "vehicleId", "recordedAt" DESC`,
      this.prisma.$queryRaw<{ vehicleId: string; km: number; at: Date }[]>`
        SELECT DISTINCT ON ("vehicleId") "vehicleId", "rawKm" AS km, "readAt" AS at
        FROM odometer_readings WHERE status = 'VALID'
        ORDER BY "vehicleId", "readAt" DESC`,
    ]);
    const typical = new Map(sheetTypical.map((r) => [r.vehicleId, r.med]));
    for (const r of appTypical) typical.set(r.vehicleId, r.med);
    const lastKm = new Map<string, { km: number; at: Date }>();
    for (const r of [...odoKm, ...appKm]) {
      const prev = lastKm.get(r.vehicleId);
      if (!prev || r.at > prev.at) lastKm.set(r.vehicleId, { km: Number(r.km), at: r.at });
    }
    const list: FuelVehicle[] = vehicles.map((v) => {
      const km = lastKm.get(v.id);
      const med = typical.get(v.id);
      return {
        id: v.id,
        code: v.code,
        ccoPrefix: v.ccoPrefix,
        model: [v.model, 'Diesel'].filter(Boolean).join(' · '),
        typicalLiters: med == null ? null : Math.round(med),
        lastKm: km?.km ?? null,
        lastKmAt: km?.at.toISOString() ?? null,
      };
    });
    return { pumps: await this.pumpStates(), vehicles: list, serverTime: new Date().toISOString() };
  }

  private async pumpStates(): Promise<FuelPumpState[]> {
    return Promise.all(
      this.pumpList.map(async (pump) => {
        const [closed, open] = await Promise.all([
          this.prisma.fuelShift.findFirst({ where: { pump, closedAt: { not: null } }, orderBy: { closedAt: 'desc' } }),
          this.prisma.fuelShift.findFirst({
            where: { pump, closedAt: null },
            orderBy: { openedAt: 'desc' },
            include: { openedBy: { select: { name: true } } },
          }),
        ]);
        return {
          pump,
          lastCloseMeter: n(closed?.closeMeter),
          lastClosedAt: closed?.closedAt?.toISOString() ?? null,
          openShift: open
            ? { clientId: open.clientId, openedAt: open.openedAt.toISOString(), openMeter: Number(open.openMeter), openedBy: open.openedBy.name }
            : null,
        };
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Chave do celular (o PIN passa a valer sem sinal)

  async issueDeviceKey(userId: string, input: FuelDeviceKeyRequest): Promise<FuelDeviceKey> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.isActive) throw new UnauthorizedException('Conta inativa');
    if (!FUEL_WRITERS.includes(user.role)) throw new ForbiddenException('Só o abastecedor registra abastecimento');
    if (!user.pinHash) {
      throw new ForbiddenException({ code: 'FUEL_PIN_NOT_SET', message: 'Cadastre o seu PIN antes de usar o aplicativo.' });
    }
    const now = Date.now();
    const fails = (this.keyFails.get(userId) ?? []).filter((t) => now - t < KEY_WINDOW_MS);
    if (fails.length >= KEY_TRIES) {
      throw new HttpException('Muitos PINs errados. Espere 15 minutos ou peça ao administrador para zerar o PIN.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (!(await argon2.verify(user.pinHash, input.pin))) {
      fails.push(now);
      this.keyFails.set(userId, fails);
      throw new UnauthorizedException('PIN incorreto. Confira e tente novamente.');
    }
    this.keyFails.delete(userId);
    const secret = randomBytes(32).toString('base64');
    const key = await this.prisma.fuelDeviceKey.create({
      data: { userId, secret, deviceLabel: input.deviceLabel || null },
    });
    await this.audit.write({ actorId: userId, action: 'fuel.device-key', entity: 'FuelDeviceKey', entityId: key.id });
    return { keyId: key.id, secret, userId, name: user.name };
  }

  /** Confere a assinatura de um envio e devolve quem assinou. */
  private async signer(keyId: string, text: string, signature: string, at: Date): Promise<{ userId: string; name: string }> {
    const key = await this.prisma.fuelDeviceKey.findUnique({
      where: { id: keyId },
      include: { user: { select: { id: true, name: true, isActive: true, role: true } } },
    });
    if (!key) throw new UnauthorizedException({ code: 'FUEL_KEY_UNKNOWN', message: 'Celular sem chave válida. Entre de novo com a senha.' });
    // O que foi assinado antes da troca do PIN continua valendo; depois, não.
    if (key.revokedAt && key.revokedAt <= at) {
      throw new UnauthorizedException({ code: 'FUEL_KEY_REVOKED', message: 'O PIN foi trocado. Entre de novo com a senha.' });
    }
    if (!key.user.isActive || !FUEL_WRITERS.includes(key.user.role)) {
      throw new UnauthorizedException({ code: 'FUEL_KEY_UNKNOWN', message: 'Conta sem acesso ao abastecimento.' });
    }
    const expected = createHmac('sha256', Buffer.from(key.secret, 'base64')).update(text).digest();
    const given = Buffer.from(signature, 'base64');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedException({ code: 'FUEL_BAD_SIGNATURE', message: 'Assinatura do registro não confere.' });
    }
    void this.prisma.fuelDeviceKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    return { userId: key.user.id, name: key.user.name };
  }

  /** Data informada pelo celular: não aceita futuro (relógio adiantado) nem mais de 30 dias atrás. */
  private when(iso: string): Date {
    const at = new Date(iso);
    const now = Date.now();
    if (at.getTime() > now + 10 * 60_000) throw new UnprocessableEntityException('A hora do celular está adiantada. Acerte o relógio.');
    if (at.getTime() < now - 30 * 86_400_000) throw new UnprocessableEntityException('Registro com mais de 30 dias.');
    return at;
  }

  // -------------------------------------------------------------------------
  // Turno (só os aplicativos 1.0.0 e 1.1.0; o 1.2.0 não abre nem fecha turno)

  async openShift(input: FuelShiftOpenInput): Promise<FuelSyncResult> {
    const existing = await this.prisma.fuelShift.findUnique({ where: { clientId: input.clientId } });
    if (existing) return { id: existing.id, clientId: existing.clientId, duplicate: true };
    if (!this.pumpList.includes(input.pump)) throw new UnprocessableEntityException(`Bomba ${input.pump} não cadastrada`);
    const at = this.when(input.openedAt);
    const who = await this.signer(input.keyId, fuelShiftOpenText(input), input.signature, at);
    const openPhoto = input.openPhoto ? await this.photos.save(`${input.clientId}-abertura`, input.openPhoto, at) : null;
    try {
      const shift = await this.prisma.fuelShift.create({
        data: { clientId: input.clientId, pump: input.pump, openedById: who.userId, openedAt: at, openMeter: input.openMeter, openPhoto },
      });
      return { id: shift.id, clientId: shift.clientId, duplicate: false };
    } catch (err) {
      // Dois envios do mesmo turno ao mesmo tempo: o segundo devolve o primeiro.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const again = await this.prisma.fuelShift.findUniqueOrThrow({ where: { clientId: input.clientId } });
        return { id: again.id, clientId: again.clientId, duplicate: true };
      }
      throw err;
    }
  }

  async closeShift(input: FuelShiftCloseInput): Promise<FuelShiftCloseResult> {
    const shift = await this.prisma.fuelShift.findUnique({ where: { clientId: input.clientId } });
    if (!shift) throw new ConflictException({ code: 'FUEL_SHIFT_PENDING', message: 'A abertura do turno ainda não chegou.' });
    if (shift.closedAt) {
      const totals = await this.totals(shift.id);
      return this.closeResult(shift.id, shift.clientId, true, Number(shift.pumpLiters ?? 0), totals);
    }
    const at = this.when(input.closedAt);
    const who = await this.signer(input.keyId, fuelShiftCloseText(input), input.signature, at);
    if (input.closeMeter < Number(shift.openMeter)) {
      throw new UnprocessableEntityException(`O encerrante de fechamento é menor que o da abertura (${liters(Number(shift.openMeter))} L).`);
    }
    const closePhoto = input.closePhoto ? await this.photos.save(`${input.clientId}-fechamento`, input.closePhoto, at) : null;
    const pumpLiters = Math.round((input.closeMeter - Number(shift.openMeter)) * 100) / 100;
    const totals = await this.totals(shift.id);
    const pct = fuelDivergencePct(pumpLiters, totals.liters);
    await this.prisma.fuelShift.update({
      where: { id: shift.id },
      data: {
        closedAt: at,
        closedById: who.userId,
        closeMeter: input.closeMeter,
        closePhoto,
        pumpLiters,
        recordsLiters: totals.liters,
        divergencePct: pct,
      },
    });
    // A diferença fica gravada no turno. O PCM não é mais avisado: a conferência por turno saiu
    // do sistema em 22/12/2026, e o aviso levaria a uma tela que não existe mais.
    if (pct != null && Math.abs(pct) > FUEL_TOLERANCE_PCT) this.log.warn(`Turno ${shift.id} da bomba ${shift.pump}: diferença de ${pct}%`);
    return this.closeResult(shift.id, shift.clientId, false, pumpLiters, totals);
  }

  private closeResult(id: string, clientId: string, duplicate: boolean, pumpLiters: number, totals: { liters: number; count: number }): FuelShiftCloseResult {
    const pct = fuelDivergencePct(pumpLiters, totals.liters);
    return {
      id,
      clientId,
      duplicate,
      pumpLiters,
      recordsLiters: totals.liters,
      records: totals.count,
      divergencePct: pct,
      withinTolerance: pct == null || Math.abs(pct) <= FUEL_TOLERANCE_PCT,
    };
  }

  private async totals(shiftId: string): Promise<{ liters: number; count: number }> {
    const agg = await this.prisma.fuelRecord.aggregate({ where: { shiftId }, _sum: { liters: true }, _count: true });
    return { liters: Math.round(Number(agg._sum.liters ?? 0) * 100) / 100, count: agg._count };
  }

  // -------------------------------------------------------------------------
  // Abastecimento

  async record(input: FuelRecordInput): Promise<FuelSyncResult> {
    const existing = await this.prisma.fuelRecord.findUnique({ where: { clientId: input.clientId } });
    if (existing) return { id: existing.id, clientId: existing.clientId, duplicate: true };
    // Desde o aplicativo 1.2.0 o abastecimento vale sozinho, sem turno. Os aplicativos 1.0.0 e
    // 1.1.0 ainda mandam o turno, e para eles nada muda: o registro espera a abertura chegar.
    const shift = input.shiftClientId ? await this.prisma.fuelShift.findUnique({ where: { clientId: input.shiftClientId } }) : null;
    if (input.shiftClientId && !shift) {
      throw new ConflictException({ code: 'FUEL_SHIFT_PENDING', message: 'A abertura do turno ainda não chegou.' });
    }
    const at = this.when(input.recordedAt);
    const who = await this.signer(input.keyId, fuelRecordText(input), input.signature, at);
    // Com as duas leituras da bomba, os litros têm de ser a do fim menos a do início.
    const readings = fuelPumpReadingsError(input);
    if (readings) throw new UnprocessableEntityException(readings);
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: input.vehicleId }, select: { id: true, technology: true } });
    if (!vehicle) throw new NotFoundException('Carro não encontrado');
    // O consumo do dia é gravado em litros de diesel: registro em carro de outra energia trocaria
    // a leitura do dia dele. Carro desativado depois do abastecimento continua aceito (fila do celular).
    if (vehicle.technology !== VehicleTechnology.DIESEL) throw new UnprocessableEntityException('Carro não abastece diesel');

    const photo = async (kind: FuelPhotoKind, data?: string) => (data ? this.photos.save(`${input.clientId}-${kind}`, data, at) : null);
    const [busPhoto, odometerPhoto, pumpPhoto, pumpStartPhoto] = await Promise.all([
      photo('bus', input.photos.bus),
      photo('odometer', input.photos.odometer),
      photo('pump', input.photos.pump),
      photo('pumpStart', input.photos.pumpStart),
    ]);
    let created;
    try {
      created = await this.prisma.fuelRecord.create({
        data: {
          clientId: input.clientId,
          shiftId: shift?.id ?? null,
          userId: who.userId,
          vehicleId: vehicle.id,
          recordedAt: at,
          odometerKm: input.odometerKm,
          liters: input.liters,
          pumpStart: input.pumpStart ?? null,
          pumpEnd: input.pumpEnd ?? null,
          ocrVehicle: input.ocr.vehicle ?? null,
          ocrOdometer: input.ocr.odometer ?? null,
          ocrLiters: input.ocr.liters ?? null,
          ocrPumpStart: input.ocr.pumpStart ?? null,
          busPhoto,
          odometerPhoto,
          pumpPhoto,
          pumpStartPhoto,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const again = await this.prisma.fuelRecord.findUniqueOrThrow({ where: { clientId: input.clientId } });
        return { id: again.id, clientId: again.clientId, duplicate: true };
      }
      throw err;
    }
    // O consumo do dia do carro soma todos os abastecimentos dele, com ou sem turno.
    await this.refreshConsumption(vehicle.id, at);
    // Registro que chegou depois do fechamento (fila do celular): refaz a conta do turno.
    if (shift?.closedAt && shift.pumpLiters != null) {
      const totals = await this.totals(shift.id);
      const pct = fuelDivergencePct(Number(shift.pumpLiters), totals.liters);
      await this.prisma.fuelShift.update({ where: { id: shift.id }, data: { recordsLiters: totals.liters, divergencePct: pct } });
    }
    return { id: created.id, clientId: created.clientId, duplicate: false };
  }

  /**
   * O aplicativo é a fonte oficial do consumo: o dia do carro passa a ser a soma do que
   * foi registrado na bomba, e a integração deixa de sobrescrever esse dia.
   */
  async refreshConsumption(vehicleId: string, at: Date): Promise<void> {
    const day = isoDay(at);
    const start = new Date(`${day}T00:00:00`);
    const end = new Date(`${addDays(day, 1)}T00:00:00`);
    const agg = await this.prisma.fuelRecord.aggregate({
      where: { vehicleId, recordedAt: { gte: start, lt: end } },
      _sum: { liters: true },
    });
    const amount = Math.round(Number(agg._sum.liters ?? 0) * 100) / 100;
    const date = new Date(`${day}T00:00:00.000Z`);
    const last = await this.prisma.consumptionReading.findFirst({
      where: { vehicleId, tech: { not: null } },
      orderBy: { date: 'desc' },
      select: { tech: true },
    });
    await this.prisma.consumptionReading.upsert({
      where: { vehicleId_date: { vehicleId, date } },
      update: { amount, source: FUEL_APP_SOURCE, energy: VehicleTechnology.DIESEL },
      create: { vehicleId, date, energy: VehicleTechnology.DIESEL, amount, tech: last?.tech ?? null, source: FUEL_APP_SOURCE },
    });
  }

  // -------------------------------------------------------------------------
  // Leitura do PCM

  async shifts(query: FuelShiftsQuery): Promise<FuelShiftList> {
    const start = new Date(`${query.from}T00:00:00`);
    const end = new Date(`${addDays(query.to, 1)}T00:00:00`);
    const rows = await this.prisma.fuelShift.findMany({
      where: { openedAt: { gte: start, lt: end } },
      orderBy: { openedAt: 'desc' },
      include: { openedBy: { select: { name: true } }, closedBy: { select: { name: true } } },
    });
    const sums = rows.length
      ? await this.prisma.fuelRecord.groupBy({
          by: ['shiftId'],
          where: { shiftId: { in: rows.map((r) => r.id) } },
          _sum: { liters: true },
          _count: true,
        })
      : [];
    const byShift = new Map(sums.map((s) => [s.shiftId, { liters: Number(s._sum.liters ?? 0), count: s._count }]));
    const shifts = rows.map((r) => this.row(r, byShift.get(r.id) ?? { liters: 0, count: 0 }));
    return {
      shifts,
      totals: {
        liters: Math.round(shifts.reduce((s, r) => s + r.recordsLiters, 0) * 100) / 100,
        records: shifts.reduce((s, r) => s + r.recordCount, 0),
        shifts: shifts.length,
        divergent: shifts.filter((s) => s.status === 'DIVERGENT').length,
        open: shifts.filter((s) => s.status === 'OPEN').length,
      },
    };
  }

  async shift(id: string): Promise<FuelShiftDetail> {
    const r = await this.prisma.fuelShift.findUnique({
      where: { id },
      include: {
        openedBy: { select: { name: true } },
        closedBy: { select: { name: true } },
        records: {
          orderBy: { recordedAt: 'asc' },
          include: { user: { select: { name: true } }, vehicle: { select: { code: true } } },
        },
      },
    });
    if (!r) throw new NotFoundException('Turno não encontrado');
    const total = r.records.reduce((s, x) => s + Number(x.liters), 0);
    const records = r.records.map((x) => this.recordRow(x));
    return {
      ...this.row(r, { liters: Math.round(total * 100) / 100, count: r.records.length }),
      photos: { open: Boolean(r.openPhoto), close: Boolean(r.closePhoto) },
      records,
    };
  }

  /**
   * Abastecimentos do aplicativo no período, com ou sem turno, do mais recente para o mais
   * antigo. É a lista de Consumo › Abastecimentos do aplicativo.
   */
  async records(query: FuelRecordsQuery): Promise<FuelRecordList> {
    const start = new Date(`${query.from}T00:00:00`);
    const end = new Date(`${addDays(query.to, 1)}T00:00:00`);
    const rows = await this.prisma.fuelRecord.findMany({
      where: { recordedAt: { gte: start, lt: end } },
      orderBy: [{ recordedAt: 'desc' }, { createdAt: 'desc' }],
      include: { user: { select: { name: true } }, vehicle: { select: { code: true } } },
    });
    const records = rows.map((x) => this.recordRow(x));
    return {
      records,
      totals: {
        liters: Math.round(records.reduce((s, r) => s + r.liters, 0) * 100) / 100,
        records: records.length,
        vehicles: new Set(records.map((r) => r.vehicleId)).size,
      },
    };
  }

  private recordRow(
    x: Prisma.FuelRecordGetPayload<{ include: { user: { select: { name: true } }; vehicle: { select: { code: true } } } }>,
  ): FuelRecordRow {
    const digits = (s: string | null) => (s ?? '').replace(/\D/g, '');
    const read = (s: string) => Number(s.replace(',', '.'));
    const both = x.pumpStart != null && x.pumpEnd != null;
    /**
     * Valor digitado: a leitura da foto existe e é diferente do que ficou, ou a foto não foi
     * lida (leitura nula) e a pessoa digitou o valor inteiro. Sem leitura, só conta o registro
     * que tem a foto ou as duas leituras da bomba: o registro antigo, só com os litros, não
     * guardava a leitura de cada foto e não é marcado por isso.
     */
    const typed = (ocr: string | null, photo: string | null, same: (ocr: string) => boolean) =>
      ocr == null ? Boolean(photo) || both : !same(ocr);
    return {
      id: x.id,
      recordedAt: x.recordedAt.toISOString(),
      vehicleId: x.vehicleId,
      vehicleCode: x.vehicle.code,
      user: x.user.name,
      odometerKm: x.odometerKm,
      liters: Number(x.liters),
      pumpStart: n(x.pumpStart),
      pumpEnd: n(x.pumpEnd),
      corrected: {
        vehicle: typed(x.ocrVehicle, x.busPhoto, (o) => digits(o).endsWith(x.vehicle.code.replace(/\D/g, ''))),
        odometer: x.odometerKm != null && typed(x.ocrOdometer, x.odometerPhoto, (o) => digits(o) === String(x.odometerKm)),
        // A foto do fim mostra a leitura do fim; no registro antigo (sem início), os litros.
        liters: typed(x.ocrLiters, x.pumpPhoto, (o) => read(o) === Number(x.pumpEnd ?? x.liters)),
        pumpStart: x.pumpStart != null && typed(x.ocrPumpStart, x.pumpStartPhoto, (o) => read(o) === Number(x.pumpStart)),
      },
      photos: {
        bus: Boolean(x.busPhoto),
        odometer: Boolean(x.odometerPhoto),
        pump: Boolean(x.pumpPhoto),
        pumpStart: Boolean(x.pumpStartPhoto),
      },
    };
  }

  private row(
    r: Prisma.FuelShiftGetPayload<{ include: { openedBy: { select: { name: true } }; closedBy: { select: { name: true } } } }>,
    sum: { liters: number; count: number },
  ): FuelShiftRow {
    const recordsLiters = Math.round(sum.liters * 100) / 100;
    const pumpLiters = n(r.pumpLiters);
    const pct = pumpLiters == null ? null : fuelDivergencePct(pumpLiters, recordsLiters);
    return {
      id: r.id,
      pump: r.pump,
      openedBy: r.openedBy.name,
      closedBy: r.closedBy?.name ?? null,
      openedAt: r.openedAt.toISOString(),
      closedAt: r.closedAt?.toISOString() ?? null,
      openMeter: Number(r.openMeter),
      closeMeter: n(r.closeMeter),
      pumpLiters,
      recordsLiters,
      recordCount: sum.count,
      divergencePct: pct,
      status: !r.closedAt ? 'OPEN' : pct != null && Math.abs(pct) > FUEL_TOLERANCE_PCT ? 'DIVERGENT' : 'OK',
    };
  }

  /** Foto de um abastecimento (com ou sem turno) ou do encerrante de um turno antigo. */
  async photo(kind: FuelPhotoKind | 'open' | 'close', id: string): Promise<Buffer> {
    let rel: string | null = null;
    if (kind === 'open' || kind === 'close') {
      const s = await this.prisma.fuelShift.findUnique({ where: { id }, select: { openPhoto: true, closePhoto: true } });
      rel = kind === 'open' ? s?.openPhoto ?? null : s?.closePhoto ?? null;
    } else {
      const r = await this.prisma.fuelRecord.findUnique({
        where: { id },
        select: { busPhoto: true, odometerPhoto: true, pumpPhoto: true, pumpStartPhoto: true },
      });
      const byKind: Record<FuelPhotoKind, string | null | undefined> = {
        bus: r?.busPhoto,
        odometer: r?.odometerPhoto,
        pump: r?.pumpPhoto,
        pumpStart: r?.pumpStartPhoto,
      };
      rel = byKind[kind] ?? null;
    }
    const bytes = rel ? await this.photos.read(rel) : null;
    if (!bytes) throw new NotFoundException('Foto não encontrada');
    return bytes;
  }
}
