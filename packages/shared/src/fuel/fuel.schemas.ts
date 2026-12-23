import { z } from 'zod';
import { PIN_MAX_LENGTH, PIN_MIN_LENGTH } from '../auth/auth.schemas.js';

/**
 * Aplicativo de abastecimento (celular na bomba de diesel).
 *
 * O abastecedor registra cada carro com as fotos do ônibus, do hodômetro e do visor da
 * bomba (no início e no fim do abastecimento). Os litros do carro são a leitura do fim
 * menos a do início. Cada abastecimento vale sozinho, e o registro do aplicativo é o dado
 * oficial de consumo.
 *
 * Desde o aplicativo 1.2.0 (22/12/2026) não há turno: ninguém abre nem fecha a bomba, nem
 * anota o encerrante. Os esquemas de turno continuam aqui só para os aplicativos 1.0.0 e
 * 1.1.0, que ainda mandam a abertura, o fechamento e o turno em cada registro.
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

/** Uma foto: JPEG em base64, sem o prefixo data:. Até ~12 MB por foto: quatro cabem nos 50 MB do envio. */
const photoSchema = z
  .string()
  .max(16_000_000, 'Foto grande demais')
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
  /**
   * Turno da bomba. Desde o aplicativo 1.2.0 não há mais turno (decisão do cliente em 22/12/2026):
   * o abastecimento vai sozinho, sem este campo. Os aplicativos 1.0.0 e 1.1.0 ainda o mandam.
   */
  shiftClientId: z.string().uuid().optional(),
  keyId: z.string().uuid(),
  signature,
  recordedAt: isoDateTime,
  vehicleId: z.string().uuid(),
  odometerKm: z.number().int().nonnegative().max(9_999_999).nullable(),
  /** Total abastecido. Com as duas leituras da bomba, é a do fim menos a do início. */
  liters: z.number().positive('Informe os litros').max(2_000),
  /**
   * Leituras do visor da bomba, conferidas pela pessoa: antes e depois de abastecer.
   * Visor que zera a cada carro → início 0; visor acumulado → vale a diferença.
   * O aplicativo 1.0.0 não envia nenhuma das duas (só os litros).
   */
  pumpStart: meter.nullable().optional(),
  pumpEnd: meter.nullable().optional(),
  ocr: z
    .object({
      vehicle: z.string().max(24).nullable().optional(),
      odometer: z.string().max(24).nullable().optional(),
      /** O que o celular leu na foto do fim (a única foto da bomba no aplicativo 1.0.0). */
      liters: z.string().max(24).nullable().optional(),
      pumpStart: z.string().max(24).nullable().optional(),
    })
    .default({}),
  photos: z
    .object({
      bus: photoSchema.optional(),
      odometer: photoSchema.optional(),
      /** Visor da bomba no fim do abastecimento. */
      pump: photoSchema.optional(),
      /** Visor da bomba antes de abastecer. */
      pumpStart: photoSchema.optional(),
    })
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
  v: Pick<FuelRecordInput, 'clientId' | 'vehicleId' | 'recordedAt' | 'odometerKm' | 'liters'> &
    Partial<Pick<FuelRecordInput, 'shiftClientId' | 'pumpStart' | 'pumpEnd'>>,
): string {
  // Sem turno (aplicativo 1.2.0), a posição do turno fica vazia; com turno, o texto é o de antes.
  const parts = ['record', v.clientId, v.shiftClientId ?? '', v.vehicleId, v.recordedAt, v.odometerKm ?? '', v.liters.toFixed(2)];
  // As leituras da bomba entram no fim, e só quando vieram: o envio sem elas (aplicativo
  // 1.0.0, ou fila gravada no celular antes da atualização) continua com o texto de antes.
  if (v.pumpStart != null || v.pumpEnd != null) parts.push(v.pumpStart?.toFixed(2) ?? '', v.pumpEnd?.toFixed(2) ?? '');
  return parts.join('|');
}

/** Centésimos de litro, inteiros: a conta das leituras não depende de como o decimal é guardado. */
const cents = (v: number): number => Math.round(v * 100);

/** Litros abastecidos pelas duas leituras do visor (fim − início), com duas casas. */
export function fuelPumpLiters(pumpStart: number, pumpEnd: number): number {
  return (cents(pumpEnd) - cents(pumpStart)) / 100;
}

/**
 * Confere as leituras da bomba de um envio contra os litros. Devolve o motivo da recusa,
 * ou null quando está certo (inclusive sem leitura nenhuma, como no aplicativo 1.0.0).
 */
export function fuelPumpReadingsError(v: Pick<FuelRecordInput, 'liters'> & Partial<Pick<FuelRecordInput, 'pumpStart' | 'pumpEnd'>>): string | null {
  const start = v.pumpStart ?? null;
  const end = v.pumpEnd ?? null;
  if (start == null && end == null) return null;
  if (start == null || end == null) return 'Faltou uma das leituras da bomba (início e fim).';
  if (cents(end) < cents(start)) return 'A leitura do fim é menor que a do início.';
  if (cents(end) - cents(start) !== cents(v.liters)) return 'Os litros não conferem com as leituras da bomba (fim menos início).';
  return null;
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
  /** Total abastecido (leitura do fim menos a do início, quando há as duas). */
  liters: number;
  /** Leituras do visor da bomba. Nulas no registro feito antes das duas fotos (só os litros). */
  pumpStart: number | null;
  pumpEnd: number | null;
  /** O que a pessoa corrigiu em relação à leitura da foto. `liters` é a leitura do fim. */
  corrected: { vehicle: boolean; odometer: boolean; liters: boolean; pumpStart: boolean };
  photos: { bus: boolean; odometer: boolean; pump: boolean; pumpStart: boolean };
}

/** Abastecimentos do aplicativo num período, com ou sem turno (tela Consumo › Abastecimentos do aplicativo). */
export const fuelRecordsQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD'),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD'),
});
export type FuelRecordsQuery = z.infer<typeof fuelRecordsQuerySchema>;

export interface FuelRecordList {
  /** Do mais recente para o mais antigo. */
  records: FuelRecordRow[];
  totals: { liters: number; records: number; vehicles: number };
}

export interface FuelShiftDetail extends FuelShiftRow {
  photos: { open: boolean; close: boolean };
  records: FuelRecordRow[];
}

/** Fotos de um abastecimento. `pump` é o visor no fim; `pumpStart`, antes de abastecer. */
export const FUEL_PHOTO_KINDS = ['bus', 'odometer', 'pump', 'pumpStart'] as const;
export type FuelPhotoKind = (typeof FUEL_PHOTO_KINDS)[number];

// ---------------------------------------------------------------------------
// Segunda leitura da foto (no servidor)

/**
 * O que a foto mostra: o número do carro, o hodômetro, o visor de litros da bomba ou o
 * encerrante (totalizador) da bomba. O celular lê a foto sozinho; com sinal, pede esta
 * segunda leitura e compara as duas. A foto serve só para a leitura: não é gravada aqui.
 */
export const FUEL_READ_KINDS = ['vehicle', 'odometer', 'pump', 'meter'] as const;
export type FuelReadKind = (typeof FUEL_READ_KINDS)[number];

/** Tempo máximo da segunda leitura, no servidor e no celular. Passou disso, vale a leitura do celular. */
export const FUEL_READ_TIMEOUT_MS = 8_000;

export const fuelPhotoReadSchema = z.object({
  kind: z.enum(FUEL_READ_KINDS),
  photo: photoSchema,
  hint: z
    .object({
      /** Último km conhecido do carro (hodômetro). */
      lastKm: z.number().int().nonnegative().max(9_999_999).nullish(),
      /** Leitura esperada no visor ou no encerrante, em litros. */
      near: meter.nullish(),
    })
    .nullish(),
});
export type FuelPhotoReadInput = z.infer<typeof fuelPhotoReadSchema>;

export type FuelReadConfidence = 'high' | 'low';

/**
 * `value`: carro → só os dígitos do número pintado ("81562"); hodômetro → o km inteiro
 * ("812450"); visor e encerrante → os litros com vírgula decimal ("148,6").
 * Sem leitura (foto ilegível, tempo esgotado, leitura desligada): `value` nulo e confiança baixa.
 */
export interface FuelPhotoReadResult {
  value: string | null;
  confidence: FuelReadConfidence;
}
