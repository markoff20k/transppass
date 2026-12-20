import { z } from 'zod';
import { PIN_MAX_LENGTH, PIN_MIN_LENGTH } from '../auth/auth.schemas.js';

/**
 * Aplicativo de abastecimento (celular na bomba de diesel).
 *
 * O abastecedor abre o turno anotando o encerrante da bomba, registra cada carro com
 * três fotos (ônibus, hodômetro, visor da bomba) e fecha o turno com o encerrante de
 * novo. A diferença do encerrante, comparada com a soma dos carros, passa de 0,5% →
 * o PCM é avisado. O registro do aplicativo é o dado oficial de consumo.
 *
 * Sem sinal na bomba, tudo fica na fila do celular e sobe depois. Por isso cada envio
 * vai assinado (HMAC) com a chave que o celular recebeu ao confirmar o PIN da pessoa:
 * o servidor confere quem registrou sem depender do login estar válido na hora.
 */

/** Diferença aceita entre o encerrante e a soma dos carros, em %. */
export const FUEL_TOLERANCE_PCT = 0.5;

/** Valor de `ConsumptionReading.source` para o consumo que veio do aplicativo. */
export const FUEL_APP_SOURCE = 'Aplicativo';

/** Erros de PIN seguidos que apagam a chave do celular (a pessoa entra de novo com a senha). */
export const FUEL_PIN_MAX_TRIES = 5;

/** Uma foto: JPEG em base64, sem o prefixo data:. Limite folgado para ~1280 px. */
const photoSchema = z
  .string()
  .max(900_000, 'Foto grande demais')
  .regex(/^[A-Za-z0-9+/=]+$/, 'Foto inválida');

const isoDateTime = z.string().datetime({ offset: true });
const signature = z.string().regex(/^[A-Za-z0-9+/=]{40,64}$/, 'Assinatura inválida');
const meter = z.number().nonnegative().max(99_999_999.99);

// ---------------------------------------------------------------------------
// Chave do celular

export const fuelDeviceKeyRequestSchema = z.object({
  pin: z.string().regex(new RegExp(`^\\d{${PIN_MIN_LENGTH},${PIN_MAX_LENGTH}}$`), 'Digite o PIN'),
  deviceLabel: z.string().trim().max(80).optional(),
});
export type FuelDeviceKeyRequest = z.infer<typeof fuelDeviceKeyRequestSchema>;

export interface FuelDeviceKey {
  keyId: string;
  /** Segredo do HMAC em base64. O celular guarda cifrado com o PIN. */
  secret: string;
  userId: string;
  name: string;
}

// ---------------------------------------------------------------------------
// O que o celular baixa para trabalhar sem sinal

export interface FuelVehicle {
  id: string;
  /** Código do carro (o mesmo da frota). */
  code: string;
  /** Prefixo do CCO ("81759"): é o número pintado no carro e como ele aparece na tela. */
  ccoPrefix: string | null;
  /** "Padron 13 m · Diesel": a segunda linha do carro. */
  model: string | null;
  /** Litros típicos de um abastecimento deste carro (mediana dos dias recentes). */
  typicalLiters: number | null;
  /** Último hodômetro conhecido (do próprio aplicativo ou do km diário). */
  lastKm: number | null;
  lastKmAt: string | null;
}

export interface FuelPumpState {
  pump: string;
  /** Último encerrante de fechamento conhecido. */
  lastCloseMeter: number | null;
  lastClosedAt: string | null;
  /** Turno aberto nesta bomba, se houver (aberto em outro celular, por exemplo). */
  openShift: { clientId: string; openedAt: string; openMeter: number; openedBy: string } | null;
}

export interface FuelSetup {
  pumps: FuelPumpState[];
  vehicles: FuelVehicle[];
  serverTime: string;
}

// ---------------------------------------------------------------------------
// Envios assinados

export const fuelShiftOpenSchema = z.object({
  clientId: z.string().uuid(),
  keyId: z.string().uuid(),
  signature,
  pump: z.string().trim().min(1).max(16),
  openedAt: isoDateTime,
  openMeter: meter,
  openPhoto: photoSchema.optional(),
});
export type FuelShiftOpenInput = z.infer<typeof fuelShiftOpenSchema>;

export const fuelShiftCloseSchema = z.object({
  /** clientId do turno. */
  clientId: z.string().uuid(),
  keyId: z.string().uuid(),
  signature,
  closedAt: isoDateTime,
  closeMeter: meter,
  closePhoto: photoSchema.optional(),
});
export type FuelShiftCloseInput = z.infer<typeof fuelShiftCloseSchema>;

export const fuelRecordSchema = z.object({
  clientId: z.string().uuid(),
  shiftClientId: z.string().uuid(),
  keyId: z.string().uuid(),
  signature,
  recordedAt: isoDateTime,
  vehicleId: z.string().uuid(),
  odometerKm: z.number().int().nonnegative().max(9_999_999).nullable(),
  liters: z.number().positive('Informe os litros').max(2_000),
  ocr: z
    .object({
      vehicle: z.string().max(24).nullable().optional(),
      odometer: z.string().max(24).nullable().optional(),
      liters: z.string().max(24).nullable().optional(),
    })
    .default({}),
  photos: z
    .object({ bus: photoSchema.optional(), odometer: photoSchema.optional(), pump: photoSchema.optional() })
    .default({}),
});
export type FuelRecordInput = z.infer<typeof fuelRecordSchema>;

/** Resposta de um envio: o mesmo clientId de novo devolve o que já está gravado. */
export interface FuelSyncResult {
  id: string;
  clientId: string;
  duplicate: boolean;
}

export interface FuelShiftCloseResult extends FuelSyncResult {
  pumpLiters: number;
  recordsLiters: number;
  records: number;
  divergencePct: number | null;
  withinTolerance: boolean;
}

/**
 * Texto assinado de cada envio. O celular e o servidor montam igual; números com
 * duas casas para não depender de como cada lado escreve um decimal.
 */
export function fuelShiftOpenText(v: Pick<FuelShiftOpenInput, 'clientId' | 'pump' | 'openedAt' | 'openMeter'>): string {
  return ['open', v.clientId, v.pump, v.openedAt, v.openMeter.toFixed(2)].join('|');
}

export function fuelShiftCloseText(v: Pick<FuelShiftCloseInput, 'clientId' | 'closedAt' | 'closeMeter'>): string {
  return ['close', v.clientId, v.closedAt, v.closeMeter.toFixed(2)].join('|');
}

export function fuelRecordText(
  v: Pick<FuelRecordInput, 'clientId' | 'shiftClientId' | 'vehicleId' | 'recordedAt' | 'odometerKm' | 'liters'>,
): string {
  return ['record', v.clientId, v.shiftClientId, v.vehicleId, v.recordedAt, v.odometerKm ?? '', v.liters.toFixed(2)].join('|');
}

/** Diferença do turno em %: positivo quando a bomba entregou mais que a soma dos carros. */
export function fuelDivergencePct(pumpLiters: number, recordsLiters: number): number | null {
  if (!(pumpLiters > 0)) return null;
  return Math.round(((pumpLiters - recordsLiters) / pumpLiters) * 100_000) / 1000;
}

// ---------------------------------------------------------------------------
// Leitura no sistema web (PCM)

export const fuelShiftsQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD'),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD'),
});
export type FuelShiftsQuery = z.infer<typeof fuelShiftsQuerySchema>;

export type FuelShiftStatus = 'OPEN' | 'OK' | 'DIVERGENT';

export interface FuelShiftRow {
  id: string;
  pump: string;
  openedBy: string;
  closedBy: string | null;
  openedAt: string;
  closedAt: string | null;
  openMeter: number;
  closeMeter: number | null;
  pumpLiters: number | null;
  recordsLiters: number;
  recordCount: number;
  divergencePct: number | null;
  status: FuelShiftStatus;
}

export interface FuelShiftList {
  shifts: FuelShiftRow[];
  totals: { liters: number; records: number; shifts: number; divergent: number; open: number };
}

export interface FuelRecordRow {
  id: string;
  recordedAt: string;
  vehicleId: string;
  vehicleCode: string;
  user: string;
  odometerKm: number | null;
  liters: number;
  /** O que a pessoa corrigiu em relação à leitura da foto. */
  corrected: { vehicle: boolean; odometer: boolean; liters: boolean };
  photos: { bus: boolean; odometer: boolean; pump: boolean };
}

export interface FuelShiftDetail extends FuelShiftRow {
  photos: { open: boolean; close: boolean };
  records: FuelRecordRow[];
}

export const FUEL_PHOTO_KINDS = ['bus', 'odometer', 'pump'] as const;
export type FuelPhotoKind = (typeof FUEL_PHOTO_KINDS)[number];
