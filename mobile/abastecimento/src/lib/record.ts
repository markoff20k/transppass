import { fuelRecordText, type FuelRecordInput } from '@app/shared';
import type { Photo } from './camera';

/**
 * O envio de um abastecimento. Cada abastecimento vale sozinho: o corpo não leva turno
 * (`shiftClientId`), e o texto assinado fica com essa posição vazia, igual ao que o
 * servidor monta para conferir a assinatura.
 */

/** A parte do envio que entra na assinatura. */
export type RecordBase = Required<Pick<FuelRecordInput, 'clientId' | 'vehicleId' | 'recordedAt' | 'odometerKm' | 'liters'>> & { pumpStart: number; pumpEnd: number };

/** O texto que o PIN assina. */
export const recordText = (base: RecordBase): string => fuelRecordText(base);

export interface RecordExtras {
  ocr: { vehicle: string | null; odometer: string | null; liters: string | null; pumpStart: string | null };
  photos: { bus: Photo | null; odometer: Photo | null; pumpStart: Photo | null; pump: Photo | null };
}

/** O corpo que vai para a fila e sobe para o servidor. Foto que não foi tirada não entra. */
export function recordBody(base: RecordBase, signer: { keyId: string; signature: string }, extras: RecordExtras): FuelRecordInput {
  const { bus, odometer, pumpStart, pump } = extras.photos;
  return {
    ...base,
    keyId: signer.keyId,
    signature: signer.signature,
    ocr: extras.ocr,
    photos: {
      ...(bus ? { bus: bus.base64 } : {}),
      ...(odometer ? { odometer: odometer.base64 } : {}),
      ...(pumpStart ? { pumpStart: pumpStart.base64 } : {}),
      ...(pump ? { pump: pump.base64 } : {}),
    },
  };
}
