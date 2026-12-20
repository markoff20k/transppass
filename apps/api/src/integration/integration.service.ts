import { Injectable, Logger } from '@nestjs/common';
import { EventOrigin, EventStatus, KmSource, OdometerStatus, Prisma, UserRole, VehicleStatus, VehicleTechnology } from '@prisma/client';
import type { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { OdometerService } from '../odometer/odometer.service';
import {
  chassisModelRow,
  codeRow,
  consumptionRow,
  employeeRow,
  kmRow,
  lineDayRow,
  materialRow,
  occurrenceRow,
  tripRow,
  vehicleRow,
  workOrderRow,
  type cadastrosBody,
  type manutencaoBody,
  type operacaoBody,
  type rodagemBody,
  type OccurrenceRow,
  type VehicleRow,
  type WorkOrderRow,
} from './integration.schemas';
import { FUEL_APP_SOURCE } from '@app/shared';
import {
  APPLICATION_BY_STATUS,
  BREAKDOWN_FICHA_GROUP,
  CCO_DEFECT_VMRS,
  DEFAULT_VMRS,
  ELECTRIC_CLASSES,
  FOUND_GROUP_VMRS,
  ccoPrefixOf,
  classesForCnh,
  materialUnit,
  padCar,
} from './transppass-rules';

/** Uma linha recusada: seção, posição na lista (1 = primeira), a chave dela e o motivo. */
export interface Rejection {
  secao: string;
  linha: number;
  chave: string | null;
  motivo: string;
}

export interface SectionCount {
  recebidos: number;
  aceitos: number;
  recusados: number;
  /** Linhas válidas que a regra da carta deixa de fora (ocorrência que não é manutenção, carro desligado que não existe aqui). */
  ignorados: number;
}

export interface BatchResult {
  remessa: string;
  recebidaEm: string;
  situacao: 'PROCESSADA' | 'PROCESSADA_COM_RECUSAS';
  secoes: Record<string, SectionCount>;
  recusas: Rejection[];
  /** Quando há mais recusas que as listadas. */
  recusasOmitidas: number;
}

const MAX_REJECTIONS = 500;
const DAY_MS = 86_400_000;
const BRT = '-03:00';

/** Data e hora sem fuso = horário de Brasília. */
const parseDateTime = (s: string): Date => {
  if (/([+-]\d{2}:\d{2}|Z)$/.test(s)) return new Date(s);
  return new Date(`${s.length === 16 ? `${s}:00` : s}${BRT}`);
};
const dayStart = (d: string): Date => new Date(`${d}T00:00:00${BRT}`);
const brDay = (at: Date): string => new Date(at.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
const dbDate = (d: string): Date => new Date(`${d}T00:00:00Z`);

type Vehicle = { id: string; code: string; currentKm: number; odometerOffset: number; kmSource: KmSource; technology: VehicleTechnology; lastReadingAt: Date | null };

/** Uma remessa em andamento: contagens, recusas e os meses tocados (para refazer os indicadores). */
class Batch {
  readonly sections: Record<string, SectionCount> = {};
  readonly rejections: Rejection[] = [];
  rejectedTotal = 0;
  readonly months = new Set<string>();

  section(name: string, received: number): SectionCount {
    return (this.sections[name] = { recebidos: received, aceitos: 0, recusados: 0, ignorados: 0 });
  }

  reject(count: SectionCount, secao: string, index: number, chave: string | null, motivo: string): void {
    count.recusados += 1;
    this.rejectedTotal += 1;
    if (this.rejections.length < MAX_REJECTIONS) this.rejections.push({ secao, linha: index + 1, chave, motivo });
  }

  /** Valida linha a linha; devolve só as válidas, com a posição original. */
  validate<S extends z.ZodTypeAny>(secao: string, rows: unknown[] | undefined, schema: S, keyOf: (raw: Record<string, unknown>) => unknown): { count: SectionCount; ok: { row: z.infer<S>; index: number }[] } | null {
    if (!rows) return null;
    const count = this.section(secao, rows.length);
    const ok: { row: z.infer<S>; index: number }[] = [];
    rows.forEach((raw, index) => {
      const parsed = schema.safeParse(raw);
      if (parsed.success) {
        ok.push({ row: parsed.data, index });
        return;
      }
      const key = raw && typeof raw === 'object' ? keyOf(raw as Record<string, unknown>) : null;
      const motivo = parsed.error.issues.map((i) => `${i.path.join('.') || 'linha'}: ${i.message}`).join('; ');
      this.reject(count, secao, index, key === null || key === undefined ? null : String(key), raw && typeof raw === 'object' ? motivo : 'a linha precisa ser um objeto');
    });
    return { count, ok };
  }
}

/**
 * Integração de dados: recebe o que o sistema de gestão da Transppass processou e grava
 * com as mesmas regras da carga por planilha (seed-import + tools/dados-reais). Tudo é
 * idempotente pela chave natural de cada linha: reenviar o mesmo dado atualiza, não duplica.
 */
@Injectable()
export class IntegrationService {
  private readonly logger = new Logger('Integracao');

  constructor(
    private readonly prisma: PrismaService,
    private readonly odometer: OdometerService,
  ) {}

  // ---- Remessas -------------------------------------------------------------

  private async run(endpoint: string, ip: string | null, work: (batch: Batch) => Promise<void>): Promise<BatchResult> {
    const row = await this.prisma.integrationBatch.create({ data: { endpoint, sourceIp: ip?.slice(0, 64) ?? null } });
    const batch = new Batch();
    try {
      await work(batch);
      if (batch.months.size > 0) await this.dropMonthlySnapshots(batch.months);
    } finally {
      const order = Object.keys(batch.sections);
      batch.rejections.sort((a, b) => order.indexOf(a.secao) - order.indexOf(b.secao) || a.linha - b.linha);
      const counts = Object.values(batch.sections);
      await this.prisma.integrationBatch.update({
        where: { id: row.id },
        data: {
          finishedAt: new Date(),
          received: counts.reduce((s, c) => s + c.recebidos, 0),
          accepted: counts.reduce((s, c) => s + c.aceitos, 0),
          rejected: batch.rejectedTotal,
          summary: batch.sections as unknown as Prisma.InputJsonValue,
          errors: batch.rejections as unknown as Prisma.InputJsonValue,
        },
      });
    }
    this.logger.log(`Remessa ${endpoint} ${row.id}: ${JSON.stringify(batch.sections)}`);
    return {
      remessa: row.id,
      recebidaEm: row.receivedAt.toISOString(),
      situacao: batch.rejectedTotal > 0 ? 'PROCESSADA_COM_RECUSAS' : 'PROCESSADA',
      secoes: batch.sections,
      recusas: batch.rejections,
      recusasOmitidas: Math.max(0, batch.rejectedTotal - batch.rejections.length),
    };
  }

  listBatches(limit: number) {
    return this.prisma.integrationBatch
      .findMany({ orderBy: { receivedAt: 'desc' }, take: limit, select: { id: true, endpoint: true, receivedAt: true, finishedAt: true, received: true, accepted: true, rejected: true, summary: true } })
      .then((rows) => rows.map((r) => ({ remessa: r.id, rota: r.endpoint, recebidaEm: r.receivedAt, concluidaEm: r.finishedAt, recebidos: r.received, aceitos: r.accepted, recusados: r.rejected, secoes: r.summary })));
  }

  async getBatch(id: string) {
    const r = await this.prisma.integrationBatch.findUnique({ where: { id } });
    if (!r) return null;
    return { remessa: r.id, rota: r.endpoint, recebidaEm: r.receivedAt, concluidaEm: r.finishedAt, recebidos: r.received, aceitos: r.accepted, recusados: r.rejected, secoes: r.summary, recusas: r.errors };
  }

  /** Os indicadores mensais guardados dos meses que mudaram são refeitos na próxima leitura. */
  private async dropMonthlySnapshots(months: Set<string>): Promise<void> {
    const sorted = [...months].sort();
    const from = new Date(`${sorted[0]}-01T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - 1);
    const last = new Date(`${sorted[sorted.length - 1]}-01T00:00:00Z`);
    last.setUTCMonth(last.getUTCMonth() + 1);
    last.setUTCDate(last.getUTCDate() + 1);
    await this.prisma.metricSnapshot.deleteMany({ where: { scope: 'FLEET', periodStart: { gte: from, lt: last } } });
  }

  private async vehiclesByCode(): Promise<Map<string, Vehicle>> {
    const rows = await this.prisma.vehicle.findMany({ select: { id: true, code: true, currentKm: true, odometerOffset: true, kmSource: true, technology: true, lastReadingAt: true } });
    return new Map(rows.map((v) => [v.code, v]));
  }

  // ---- Cadastros ------------------------------------------------------------

  cadastros(body: z.infer<typeof cadastrosBody>, ip: string | null): Promise<BatchResult> {
    return this.run('cadastros', ip, async (batch) => {
      // Ordem: modelos de chassi antes da frota (a classe e a tecnologia do carro vêm do modelo).
      const models = batch.validate('modelosChassi', body.modelosChassi, chassisModelRow, (r) => r.codigo);
      if (models) {
        for (const { row } of models.ok) {
          const data = { description: row.descricao, manufacturer: row.fabricante, model: row.modelo, vehicleClass: row.classe, rawClass: row.classeOriginal ?? row.classe, hasAc: row.arCondicionado, isElectric: row.eletrico || ELECTRIC_CLASSES.has(row.classe) };
          await this.prisma.chassisModel.upsert({ where: { code: row.codigo }, update: data, create: { code: row.codigo, ...data } });
          models.count.aceitos += 1;
        }
      }

      const codes = batch.validate('codigos', body.codigos, codeRow, (r) => r.codigo);
      if (codes) {
        for (const { row } of codes.ok) {
          const data = { description: row.descricao, group: row.grupo };
          await this.prisma.transppassCode.upsert({ where: { kind_code: { kind: row.tipo, code: row.codigo } }, update: data, create: { kind: row.tipo, code: row.codigo, ...data } });
          codes.count.aceitos += 1;
        }
      }

      const vehicles = batch.validate('veiculos', body.veiculos, vehicleRow, (r) => r.carro);
      if (vehicles) await this.upsertVehicles(batch, vehicles.count, vehicles.ok);

      const materials = batch.validate('materiais', body.materiais, materialRow, (r) => r.codigo);
      if (materials) {
        for (let i = 0; i < materials.ok.length; i += 200) {
          await this.prisma.$transaction(
            materials.ok.slice(i, i + 200).map(({ row }) => {
              const data = {
                description: row.descricao,
                unit: row.unidade ?? materialUnit(row.descricao, row.classe),
                // Recondicionados (classe 2001xx) circulam no pool rotativo por número de série (RF-26).
                isSerialized: Boolean(row.classe?.startsWith('2001')),
                manufacturerRef: row.referenciaFabricante,
                location: row.prateleira,
                abcClass: row.curvaAbc,
                classCode: row.classe,
                avgCost: row.custoMedio,
                isPreventive: row.listaPreventiva,
                isActive: row.ativo,
                ...(row.saldo !== null ? { stockQty: row.saldo } : {}),
              };
              return this.prisma.material.upsert({ where: { code: row.codigo }, update: data, create: { code: row.codigo, ...data } });
            }),
          );
        }
        materials.count.aceitos += materials.ok.length;
      }

      const employees = batch.validate('colaboradores', body.colaboradores, employeeRow, (r) => r.matricula);
      if (employees) {
        for (let i = 0; i < employees.ok.length; i += 200) {
          await this.prisma.$transaction(
            employees.ok.slice(i, i + 200).map(({ row }) => {
              const data = {
                name: row.nome,
                function: row.funcao,
                cnhCategory: row.categoriaCnh,
                lot: row.lote,
                admittedAt: row.admissao ? dbDate(row.admissao) : null,
                vehicleClasses: row.funcao === 'MOTORISTA' ? classesForCnh(row.categoriaCnh) : [],
                isActive: row.ativo,
              };
              return this.prisma.operator.upsert({ where: { registration: row.matricula }, update: data, create: { registration: row.matricula, ...data } });
            }),
          );
        }
        // Habilitação por tecnologia derivada das classes permitidas (RF-30 consome; não administra).
        const drivers = await this.prisma.operator.findMany({
          where: { function: 'MOTORISTA', registration: { in: employees.ok.map((e) => e.row.matricula) } },
          select: { id: true, vehicleClasses: true },
        });
        const quals = drivers.flatMap((d) => [
          ...(d.vehicleClasses.some((c) => !ELECTRIC_CLASSES.has(c)) ? [{ operatorId: d.id, technology: VehicleTechnology.DIESEL }] : []),
          ...(d.vehicleClasses.some((c) => ELECTRIC_CLASSES.has(c)) ? [{ operatorId: d.id, technology: VehicleTechnology.EBUS }] : []),
        ]);
        if (quals.length) await this.prisma.operatorQualification.createMany({ data: quals, skipDuplicates: true });
        employees.count.aceitos += employees.ok.length;
      }
    });
  }

  private async upsertVehicles(batch: Batch, count: SectionCount, rows: { row: VehicleRow; index: number }[]): Promise<void> {
    const chassis = new Map((await this.prisma.chassisModel.findMany()).map((c) => [c.code, c]));
    const garages = new Map<string, string>();
    const garageId = async (code: string): Promise<string> => {
      const known = garages.get(code);
      if (known) return known;
      const g = await this.prisma.garage.upsert({ where: { code }, update: {}, create: { code, name: `Garagem ${code} (Transppass)` } });
      garages.set(code, g.id);
      return g.id;
    };

    for (const { row, index } of rows) {
      const code = padCar(row.carro);
      const application = APPLICATION_BY_STATUS[row.status];
      const existing = await this.prisma.vehicle.findUnique({ where: { code }, select: { id: true, isActive: true, status: true } });

      // Fora da carta (STATUS diferente de 0/7/17 ou com desligamento): sai de operação, o histórico fica.
      if (!application || row.desligamento) {
        if (existing?.isActive) {
          await this.prisma.vehicle.update({ where: { id: existing.id }, data: { isActive: false, status: VehicleStatus.OUT_OF_SERVICE } });
          count.aceitos += 1;
        } else count.ignorados += 1;
        continue;
      }

      const chassisCode = `${row.marcaChassi ?? ''}${row.modeloChassi ?? ''}`.trim();
      const ch = chassis.get(chassisCode);
      const km = row.kmChassi !== null && row.kmChassi > 0 && row.kmChassi < 3_000_000 ? row.kmChassi : null;
      const data = {
        plate: row.placa.replace(/\s/g, ''),
        technology: ch?.isElectric ? VehicleTechnology.EBUS : VehicleTechnology.DIESEL,
        kmSource: row.telemetria ? KmSource.TELEMETRY : KmSource.MANUAL,
        manufacturer: ch?.manufacturer ?? row.marcaChassi,
        model: ch?.model ?? row.modeloChassi,
        modelYear: row.anoModelo,
        vehicleClass: ch?.vehicleClass ?? null,
        lot: row.modalidade,
        fleetRole: application === 'FROTA' ? 'OPERACIONAL' : 'APOIO',
        application,
        garageId: await garageId(row.garagem ?? '009'),
        ccoPrefix: ccoPrefixOf(code, row.modalidade),
        chassisCode: chassisCode || null,
        vin: row.numeroChassi,
        renavam: row.renavam,
        bodyMaker: row.marcaCarroceria,
        bodyYear: row.anoCarroceria,
        fabricationYear: row.anoFabricacao,
        hasAc: Boolean(ch?.hasAc) || row.arCondicionado,
        seats: row.lotacao,
        acquiredAt: row.dataAquisicao ? dbDate(row.dataAquisicao) : null,
        isImported: true,
        isActive: true,
        // KM CHASSI é a âncora do hodômetro (carta, 1.1.6).
        ...(km !== null ? { currentKm: km } : {}),
        // Volta à operação: deixa de estar fora de serviço.
        ...(existing && existing.status === VehicleStatus.OUT_OF_SERVICE ? { status: VehicleStatus.AVAILABLE } : {}),
      };
      try {
        await this.prisma.vehicle.upsert({ where: { code }, update: data, create: { code, ...data, currentKm: km ?? 0 } });
        count.aceitos += 1;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const field = String((err.meta?.target as string[] | undefined)?.join(',') ?? '');
          batch.reject(count, 'veiculos', index, code, field.includes('plate') ? 'placa: já é de outro carro' : field.includes('cco') ? 'prefixo: já é de outro carro' : 'registro duplicado');
        } else throw err;
      }
    }
    if (!chassis.size) this.logger.warn('Frota recebida sem nenhum modelo de chassi cadastrado: classe e tecnologia ficam em branco');
  }

  // ---- Rodagem --------------------------------------------------------------

  rodagem(body: z.infer<typeof rodagemBody>, ip: string | null): Promise<BatchResult> {
    return this.run('rodagem', ip, async (batch) => {
      const vehicles = await this.vehiclesByCode();
      const known = <T extends { carro: string; data: string }>(secao: string, count: SectionCount, ok: { row: T; index: number }[]) =>
        ok.filter(({ row, index }) => {
          if (vehicles.has(padCar(row.carro))) return true;
          batch.reject(count, secao, index, row.carro, 'carro: não está no cadastro (envie antes em /cadastros)');
          return false;
        });

      const km = batch.validate('km', body.km, kmRow, (r) => r.carro);
      if (km) {
        const rows = known('km', km.count, km.ok);
        const byVehicle = new Map<string, typeof rows>();
        for (const r of rows) {
          const v = vehicles.get(padCar(r.row.carro))!;
          byVehicle.set(v.id, [...(byVehicle.get(v.id) ?? []), r]);
          batch.months.add(r.row.data.slice(0, 7));
        }
        for (const [vehicleId, list] of byVehicle) {
          km.count.aceitos += await this.saveKm(vehicles.get(padCar(list[0]!.row.carro))!, list.map((l) => l.row));
          try {
            await this.odometer.refreshProjection(vehicleId);
          } catch (err) {
            this.logger.warn(`Projeção de km do carro ${vehicleId}: ${(err as Error).message}`);
          }
        }
      }

      const lines = batch.validate('linhas', body.linhas, lineDayRow, (r) => r.carro);
      if (lines) {
        const rows = known('linhas', lines.count, lines.ok);
        // Todas as linhas do carro no dia vêm juntas: as do mesmo carro e dia substituem as anteriores.
        const days = new Map<string, Set<string>>();
        for (const { row } of rows) {
          const id = vehicles.get(padCar(row.carro))!.id;
          days.set(id, (days.get(id) ?? new Set()).add(row.data));
          batch.months.add(row.data.slice(0, 7));
        }
        await this.prisma.$transaction(async (tx) => {
          for (const [vehicleId, dates] of days) await tx.vehicleLineDay.deleteMany({ where: { vehicleId, date: { in: [...dates].map(dbDate) } } });
          await tx.vehicleLineDay.createMany({
            data: rows.map(({ row }) => ({
              vehicleId: vehicles.get(padCar(row.carro))!.id,
              date: dbDate(row.data),
              line: row.linha,
              table: row.tabela,
              driverReg: row.motorista,
              isSubstitution: Boolean(row.motorista && /^[0.\-\s]+$/.test(row.motorista)),
              kmInLine: row.kmEmLinha,
              kmIdle: row.kmOcioso,
              trips: row.viagens,
            })),
          });
        });
        lines.count.aceitos += rows.length;
      }

      const consumption = batch.validate('consumo', body.consumo, consumptionRow, (r) => r.carro);
      if (consumption) {
        const all = known('consumo', consumption.count, consumption.ok);
        // O aplicativo de abastecimento é a fonte oficial: o dia que já veio da bomba não é sobrescrito.
        const fromApp = new Set(
          (
            await this.prisma.consumptionReading.findMany({
              where: { source: FUEL_APP_SOURCE, date: { in: [...new Set(all.map(({ row }) => row.data))].map(dbDate) } },
              select: { vehicleId: true, date: true },
            })
          ).map((r) => `${r.vehicleId}|${r.date.toISOString().slice(0, 10)}`),
        );
        const rows = all.filter(({ row }) => !fromApp.has(`${vehicles.get(padCar(row.carro))!.id}|${dbDate(row.data).toISOString().slice(0, 10)}`));
        for (let i = 0; i < rows.length; i += 200) {
          await this.prisma.$transaction(
            rows.slice(i, i + 200).map(({ row }) => {
              const v = vehicles.get(padCar(row.carro))!;
              const data = { energy: v.technology, amount: Math.round(row.quantidade * 100) / 100, tech: row.tecnologia, source: 'Integração' };
              return this.prisma.consumptionReading.upsert({
                where: { vehicleId_date: { vehicleId: v.id, date: dbDate(row.data) } },
                update: data,
                create: { vehicleId: v.id, date: dbDate(row.data), ...data },
              });
            }),
          );
        }
        consumption.count.aceitos += rows.length;
        consumption.count.ignorados += all.length - rows.length;
      }
    });
  }

  /**
   * Km do dia de um carro. Com o hodômetro, ele vale; sem ele, o km rodado liga
   * os dias ao hodômetro conhecido mais próximo. A leitura de um dia que já existe
   * (carga anterior ou reenvio) é atualizada, nunca duplicada.
   */
  private async saveKm(v: Vehicle, rows: { data: string; kmRodado: number; hodometro: number | null }[]): Promise<number> {
    const sorted = [...rows].sort((a, b) => a.data.localeCompare(b.data));
    const from = dayStart(sorted[0]!.data);
    const to = new Date(dayStart(sorted[sorted.length - 1]!.data).getTime() + DAY_MS);
    const [existing, before] = await Promise.all([
      this.prisma.odometerReading.findMany({ where: { vehicleId: v.id, readAt: { gte: from, lt: to } }, select: { id: true, readAt: true } }),
      this.prisma.odometerReading.findFirst({ where: { vehicleId: v.id, readAt: { lt: from }, status: { not: OdometerStatus.REJECTED } }, orderBy: { readAt: 'desc' }, select: { adjustedKm: true } }),
    ]);
    const byDay = new Map(existing.map((e) => [brDay(e.readAt), e.id]));
    const deltas = sorted.map((r) => Math.round(r.kmRodado));
    // Hodômetro de cada dia: o informado vale; antes dele, recua pelo km rodado; depois, soma.
    // Sem hodômetro nenhum, soma à leitura anterior; sem leitura anterior, o último dia é o KM CHASSI do cadastro.
    const km: (number | null)[] = sorted.map((r) => r.hodometro);
    for (let i = km.length - 2; i >= 0; i -= 1) if (km[i] === null && km[i + 1] !== null) km[i] = km[i + 1]! - deltas[i + 1]!;
    for (let i = 0; i < km.length; i += 1) {
      if (km[i] !== null) continue;
      const prev = i > 0 ? km[i - 1] : (before?.adjustedKm ?? null);
      if (prev !== null && prev !== undefined) km[i] = prev + deltas[i]!;
    }
    if (km[km.length - 1] === null) {
      km[km.length - 1] = v.currentKm;
      for (let i = km.length - 2; i >= 0; i -= 1) km[i] = km[i + 1]! - deltas[i + 1]!;
    }
    let latest: { km: number; at: Date } | null = null;
    for (const [i, r] of sorted.entries()) {
      const adjustedKm = Math.max(0, km[i]!);
      const data = { adjustedKm, rawKm: Math.max(0, adjustedKm - v.odometerOffset), deltaKm: deltas[i]!, isImported: true, status: OdometerStatus.VALID };
      const id = byDay.get(r.data);
      const readAt = new Date(dayStart(r.data).getTime() + 23 * 3_600_000);
      if (id) await this.prisma.odometerReading.update({ where: { id }, data });
      else await this.prisma.odometerReading.create({ data: { vehicleId: v.id, readAt, source: v.kmSource, ...data } });
      latest = { km: adjustedKm, at: readAt };
    }
    if (latest && (!v.lastReadingAt || latest.at >= v.lastReadingAt)) {
      await this.prisma.vehicle.update({ where: { id: v.id }, data: { lastReadingAt: latest.at, currentKm: Math.max(v.currentKm, latest.km) } });
    }
    return sorted.length;
  }

  // ---- Manutenção -----------------------------------------------------------

  manutencao(body: z.infer<typeof manutencaoBody>, ip: string | null): Promise<BatchResult> {
    return this.run('manutencao', ip, async (batch) => {
      const orders = batch.validate('ordens', body.ordens, workOrderRow, (r) => r.os);
      if (!orders) return;
      const ctx = await this.eventContext();
      const fichaLabels = new Map((await this.prisma.transppassCode.findMany({ where: { kind: 'FICHA' } })).map((c) => [c.code, c.description]));
      const materials = new Map((await this.prisma.material.findMany({ select: { id: true, code: true } })).map((m) => [m.code, m.id]));
      for (const { row, index } of orders.ok) {
        const v = ctx.vehicles.get(padCar(row.carro));
        if (!v) {
          batch.reject(orders.count, 'ordens', index, row.os, 'carro: não está no cadastro (envie antes em /cadastros)');
          continue;
        }
        await this.saveOrder(row, v, fichaLabels, materials);
        if (row.tipoFicha && BREAKDOWN_FICHA_GROUP[row.tipoFicha.toUpperCase()]) await this.saveBreakdown(row, v, ctx);
        else await this.prisma.failureEvent.updateMany({ where: { externalId: `FICHA-${row.os}` }, data: { isUnscheduledReturn: false, fichaKind: row.tipoFicha?.toUpperCase() ?? null } });
        batch.months.add(brDay(parseDateTime(row.abertura)).slice(0, 7));
        orders.count.aceitos += 1;
      }
    });
  }

  private async saveOrder(row: WorkOrderRow, v: Vehicle, fichaLabels: Map<string, string>, materials: Map<string, string>): Promise<void> {
    const preventive = row.servicos.some((s) => (s.kmLimite ?? 0) > 0);
    // Sem ficha: OS de oficina; com KM LIM > 0 em algum serviço, preventiva por km (carta, item 6).
    const kind = row.tipoFicha?.toUpperCase() ?? (preventive ? 'PV' : 'OF');
    const kindLabel = fichaLabels.get(kind) ?? { OF: 'Oficina (sem ficha)', PV: 'Preventiva por km', D: 'Diário' }[kind] ?? kind;
    const openedAt = parseDateTime(row.abertura);
    const data = {
      ficha: row.ficha,
      vehicleId: v.id,
      openedAt,
      kind,
      kindLabel: kindLabel.slice(0, 40),
      isPreventive: preventive,
      allegedCode: row.codigoAlegado,
      allegedText: row.ocorrencia,
      allegedDetail: row.defeitoAlegado,
      foundCode: row.codigoConstatado,
      foundText: row.defeitoConstatado,
      actions: row.providencias,
      fieldActions: row.providenciasSocorro,
      driverName: row.motoristaNome,
      line: row.linha,
      mechanicReg: row.mecanico,
      cost: row.custo,
      lot: row.modalidade,
    };
    await this.prisma.$transaction(async (tx) => {
      const rec = await tx.maintenanceRecord.upsert({ where: { externalOs: row.os }, update: data, create: { externalOs: row.os, ...data } });
      // A OS chega inteira: serviços e peças substituem os do envio anterior.
      await tx.maintenanceRecordItem.deleteMany({ where: { recordId: rec.id } });
      await tx.maintenanceRecordMaterial.deleteMany({ where: { recordId: rec.id } });
      if (row.servicos.length) {
        await tx.maintenanceRecordItem.createMany({
          data: row.servicos.map((s) => ({ recordId: rec.id, componentCode: s.componente, componentLabel: s.descricao, kmAtService: s.kmServico, kmLimit: s.kmLimite, mechanicReg: s.mecanico, note: s.observacao })),
        });
      }
      if (row.pecas.length) {
        await tx.maintenanceRecordMaterial.createMany({
          data: row.pecas.map((p) => ({
            recordId: rec.id,
            vehicleId: v.id,
            externalOs: row.os,
            materialId: p.material ? (materials.get(p.material) ?? null) : null,
            materialCode: p.material,
            description: p.descricao,
            classCode: p.classe,
            className: p.nomeClasse,
            quantity: p.quantidade,
            unitCost: p.custoUnitario,
            totalCost: p.custoTotal,
            mechanicReg: p.mecanico,
            kmAtService: p.kmChassi,
            appliedAt: p.data ? new Date(`${p.data}T12:00:00${BRT}`) : openedAt,
          })),
        });
      }
    });
  }

  private async eventContext() {
    const [vehicles, operators, catalog, users] = await Promise.all([
      this.vehiclesByCode(),
      this.prisma.operator.findMany({ select: { id: true, registration: true } }),
      this.prisma.failureCatalogItem.findMany({ select: { id: true, code: true } }),
      this.prisma.user.findMany({ where: { role: { in: [UserRole.CCO, UserRole.ADMIN] }, isActive: true }, select: { id: true, role: true }, orderBy: { createdAt: 'asc' } }),
    ]);
    const reporter = users.find((u) => u.role === UserRole.CCO) ?? users[0];
    if (!reporter) throw new Error('Nenhum usuário CCO ou ADMIN ativo para assinar as ocorrências importadas');
    const prefixes = new Map<string, Vehicle>();
    const withPrefix = await this.prisma.vehicle.findMany({ where: { ccoPrefix: { not: null } }, select: { code: true, ccoPrefix: true } });
    for (const p of withPrefix) {
      const v = vehicles.get(p.code);
      if (v && p.ccoPrefix) prefixes.set(p.ccoPrefix, v);
    }
    return {
      vehicles,
      prefixes,
      operatorByReg: new Map(operators.map((o) => [Number(o.registration.replace(/\D/g, '')), o.id])),
      catalog: new Map(catalog.map((c) => [c.code, c.id])),
      reporterId: reporter.id,
    };
  }

  private operatorOf(ctx: Awaited<ReturnType<IntegrationService['eventContext']>>, reg: string | null): string | null {
    const n = reg ? Number(reg.replace(/\D/g, '')) : NaN;
    return Number.isFinite(n) && n > 0 ? (ctx.operatorByReg.get(n) ?? null) : null;
  }

  /**
   * Ficha A, S ou T = quebra para o MKBF (carta, 3.1.5). Quando o CCO registrou a mesma
   * quebra (mesmo carro, mesmo dia, grupo SOS/RAM/TRO), a ocorrência do CCO entra no
   * mesmo evento (viagens perdidas, local), sem contar duas vezes — chegue ela antes ou depois.
   */
  private async saveBreakdown(row: WorkOrderRow, v: Vehicle, ctx: Awaited<ReturnType<IntegrationService['eventContext']>>): Promise<void> {
    const kind = row.tipoFicha!.toUpperCase();
    const externalId = `FICHA-${row.os}`.slice(0, 24);
    const at = parseDateTime(row.abertura);
    const text = [row.ocorrencia, row.defeitoAlegado, row.defeitoConstatado ? `constatado: ${row.defeitoConstatado}` : null, row.providencias ?? row.providenciasSocorro].filter(Boolean).join(' · ');
    const found = row.codigoConstatado ? FOUND_GROUP_VMRS[row.codigoConstatado.slice(0, 2)] : undefined;
    const existing = await this.prisma.failureEvent.findUnique({ where: { externalId }, select: { id: true, ccoDefect: true, ccoGroup: true } });

    let cco: { id: string; externalId: string | null; ccoGroup: string | null; ccoDefect: string | null; lostTrips: number; locationDescription: string | null; lineCode: string | null; operatorId: string | null; catalogItemId: string | null } | null = null;
    if (!existing) {
      const candidates = await this.prisma.failureEvent.findMany({
        where: { vehicleId: v.id, isImported: true, fichaKind: null, externalId: { startsWith: 'CCO-' }, ccoGroup: { in: ['SOS', 'RAM', 'TRO'] }, reportedAt: { gte: dayStart(brDay(at)), lt: new Date(dayStart(brDay(at)).getTime() + DAY_MS) } },
        orderBy: { reportedAt: 'asc' },
        select: { id: true, externalId: true, ccoGroup: true, ccoDefect: true, lostTrips: true, locationDescription: true, lineCode: true, operatorId: true, catalogItemId: true, triage: { select: { id: true } }, workOrder: { select: { id: true } } },
      });
      const free = candidates.filter((c) => !c.triage && !c.workOrder);
      cco = free.find((c) => c.ccoGroup === BREAKDOWN_FICHA_GROUP[kind]) ?? free[0] ?? null;
    }
    const ccoDefect = cco?.ccoDefect ?? existing?.ccoDefect ?? null;
    const defectVmrs = ccoDefect ? (CCO_DEFECT_VMRS[ccoDefect] ?? DEFAULT_VMRS) : null;
    const [mode, subsystem] = found ?? (defectVmrs ? [defectVmrs[0], defectVmrs[1]] : DEFAULT_VMRS);
    const group = cco?.ccoGroup ?? existing?.ccoGroup ?? null;

    const data = {
      vehicleId: v.id,
      reportedAt: at,
      closedAt: new Date(at.getTime() + 2 * 3_600_000),
      reportedDescription: [text, ccoDefect ? `CCO: ${ccoDefect}` : null].filter(Boolean).join(' · ').slice(0, 500) || null,
      origin: group === 'SOS' || kind === 'S' ? EventOrigin.OPERATOR : EventOrigin.CCO,
      isUnscheduledReturn: true,
      fichaKind: kind,
      externalOs: row.os,
      failureModeCode: mode,
      subsystemCode: subsystem,
      failureCode: `${mode}-${subsystem}`,
      ...(row.linha ? { lineCode: row.linha } : {}),
      ...(this.operatorOf(ctx, row.motoristaMatricula) ? { operatorId: this.operatorOf(ctx, row.motoristaMatricula) } : {}),
    };
    if (existing) {
      await this.prisma.failureEvent.update({ where: { id: existing.id }, data });
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      if (cco) await tx.failureEvent.delete({ where: { id: cco.id } });
      await tx.failureEvent.create({
        data: {
          code: `EV-${externalId}`.slice(0, 24),
          externalId,
          status: EventStatus.CLOSED,
          reportedById: ctx.reporterId,
          isImported: true,
          ...data,
          lineCode: row.linha ?? cco?.lineCode ?? null,
          operatorId: this.operatorOf(ctx, row.motoristaMatricula) ?? cco?.operatorId ?? null,
          locationDescription: cco?.locationDescription ?? null,
          catalogItemId: cco?.catalogItemId ?? null,
          ccoGroup: cco?.ccoGroup ?? null,
          ccoDefect: cco?.ccoDefect ?? null,
          lostTrips: cco?.lostTrips ?? 0,
          mergedCcoId: cco?.externalId ?? null,
        },
      });
    });
  }

  // ---- Operação -------------------------------------------------------------

  operacao(body: z.infer<typeof operacaoBody>, ip: string | null): Promise<BatchResult> {
    return this.run('operacao', ip, async (batch) => {
      const trips = batch.validate('viagens', body.viagens, tripRow, (r) => `${String(r.data)} ${String(r.linha)}`);
      if (trips) {
        for (let i = 0; i < trips.ok.length; i += 200) {
          await this.prisma.$transaction(
            trips.ok.slice(i, i + 200).map(({ row }) => {
              const data = {
                plannedReserve: row.programadasReserva,
                plannedOps: row.programadasOperacao,
                planned: row.programadas,
                monitored: row.monitoradas,
                // Perdidas = programadas na operação − monitoradas (carta, item 7).
                lost: row.perdidas ?? Math.max(0, row.programadasOperacao - row.monitoradas),
              };
              return this.prisma.lineTripDay.upsert({
                where: { date_line_direction: { date: dbDate(row.data), line: row.linha, direction: row.sentido } },
                update: data,
                create: { date: dbDate(row.data), line: row.linha, direction: row.sentido, ...data },
              });
            }),
          );
        }
        for (const { row } of trips.ok) batch.months.add(row.data.slice(0, 7));
        trips.count.aceitos += trips.ok.length;
      }

      const occurrences = batch.validate('ocorrencias', body.ocorrencias, occurrenceRow, (r) => r.id);
      if (occurrences) {
        const ctx = await this.eventContext();
        for (const { row, index } of occurrences.ok) {
          const v = row.carro ? ctx.vehicles.get(padCar(row.carro)) : ctx.prefixes.get(row.prefixo!);
          if (!v) {
            batch.reject(occurrences.count, 'ocorrencias', index, row.id, row.carro ? 'carro: não está no cadastro' : 'prefixo: nenhum carro com este prefixo');
            continue;
          }
          const vmrs = row.defeito && row.defeito in CCO_DEFECT_VMRS ? (CCO_DEFECT_VMRS[row.defeito] ?? null) : DEFAULT_VMRS;
          // Colisão, vandalismo, falta de frota…: não é manutenção (mesma regra da carga por planilha).
          if (vmrs === null) {
            occurrences.count.ignorados += 1;
            continue;
          }
          await this.saveOccurrence(row, v, vmrs, ctx);
          batch.months.add(brDay(parseDateTime(row.dataHora)).slice(0, 7));
          occurrences.count.aceitos += 1;
        }
      }
    });
  }

  private async saveOccurrence(row: OccurrenceRow, v: Vehicle, vmrs: [string, string, string | null], ctx: Awaited<ReturnType<IntegrationService['eventContext']>>): Promise<void> {
    const externalId = `CCO-${row.id}`.slice(0, 24);
    const at = parseDateTime(row.dataHora);
    const ccoFields = {
      ccoGroup: row.grupo,
      ccoDefect: row.defeito,
      lostTrips: row.viagensPerdidas ?? 0,
      ...(row.local ? { locationDescription: row.local } : {}),
    };

    // Já absorvida por uma quebra: atualiza a quebra.
    const merged = await this.prisma.failureEvent.findUnique({ where: { mergedCcoId: externalId }, select: { id: true } });
    if (merged) {
      await this.prisma.failureEvent.update({ where: { id: merged.id }, data: ccoFields });
      return;
    }

    const standalone = await this.prisma.failureEvent.findUnique({ where: { externalId }, select: { id: true } });
    if (!standalone && Object.values(BREAKDOWN_FICHA_GROUP).includes(row.grupo)) {
      // A ficha da mesma quebra já chegou (ou veio da carga por planilha): o CCO entra nela.
      const fichas = await this.prisma.failureEvent.findMany({
        where: {
          vehicleId: v.id,
          fichaKind: { in: Object.keys(BREAKDOWN_FICHA_GROUP) },
          isUnscheduledReturn: true,
          mergedCcoId: null,
          OR: [{ ccoGroup: null }, { ccoGroup: row.grupo }],
          reportedAt: { gte: dayStart(brDay(at)), lt: new Date(dayStart(brDay(at)).getTime() + DAY_MS) },
        },
        orderBy: { reportedAt: 'asc' },
        select: { id: true, fichaKind: true, ccoGroup: true, lineCode: true, operatorId: true, externalOs: true, reportedDescription: true },
      });
      const ficha = fichas.find((f) => f.ccoGroup === row.grupo) ?? fichas.find((f) => BREAKDOWN_FICHA_GROUP[f.fichaKind ?? ''] === row.grupo) ?? fichas[0];
      if (ficha) {
        // Sem defeito constatado que defina o código, vale o defeito do CCO (a mesma regra da ordem inversa).
        const record = ficha.externalOs ? await this.prisma.maintenanceRecord.findUnique({ where: { externalOs: ficha.externalOs }, select: { foundCode: true } }) : null;
        const byFound = record?.foundCode ? FOUND_GROUP_VMRS[record.foundCode.slice(0, 2)] : undefined;
        const note = row.defeito ? `CCO: ${row.defeito}` : null;
        const description = note && !ficha.reportedDescription?.includes(note) ? [ficha.reportedDescription, note].filter(Boolean).join(' · ') : (ficha.reportedDescription ?? '');
        await this.prisma.failureEvent.update({
          where: { id: ficha.id },
          data: {
            ...ccoFields,
            mergedCcoId: externalId,
            reportedDescription: description.slice(0, 500) || null,
            ...(byFound ? {} : { failureModeCode: vmrs[0], subsystemCode: vmrs[1], failureCode: `${vmrs[0]}-${vmrs[1]}` }),
            ...(ficha.lineCode ? {} : { lineCode: row.linha }),
            ...(ficha.operatorId ? {} : { operatorId: this.operatorOf(ctx, row.motorista) }),
          },
        });
        return;
      }
    }

    const data = {
      vehicleId: v.id,
      reportedAt: at,
      closedAt: new Date(at.getTime() + 2 * 3_600_000),
      reportedDescription: [row.defeito, row.texto].filter(Boolean).join(' · ').slice(0, 500) || null,
      origin: row.grupo === 'SOS' ? EventOrigin.OPERATOR : EventOrigin.CCO,
      // Só a ficha A/S/T conta como quebra; a ocorrência do CCO sozinha fica registrada.
      isUnscheduledReturn: false,
      lineCode: row.linha,
      operatorId: this.operatorOf(ctx, row.motorista),
      catalogItemId: vmrs[2] ? (ctx.catalog.get(vmrs[2]) ?? null) : null,
      failureModeCode: vmrs[0],
      subsystemCode: vmrs[1],
      failureCode: `${vmrs[0]}-${vmrs[1]}`,
      ...ccoFields,
    };
    if (standalone) await this.prisma.failureEvent.update({ where: { id: standalone.id }, data });
    else {
      await this.prisma.failureEvent.create({
        data: { code: `EV-${externalId}`.slice(0, 24), externalId, status: EventStatus.CLOSED, reportedById: ctx.reporterId, isImported: true, locationDescription: row.local, ...data },
      });
    }
  }
}
