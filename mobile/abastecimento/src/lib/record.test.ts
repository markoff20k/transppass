import { describe, expect, it } from 'vitest';
import { fuelRecordSchema, fuelRecordText } from '@app/shared';
import { recordBody, recordText, type RecordBase } from './record';

const base: RecordBase = {
  clientId: '0b9f5d0e-7c11-4e0a-9a51-0d2f6f1c2a33',
  vehicleId: '5d3c1a77-90ab-4cde-8f01-23456789abcd',
  recordedAt: '2026-12-23T08:12:30.000Z',
  odometerKm: 412880,
  liters: 182.5,
  pumpStart: 1102.1,
  pumpEnd: 1284.6,
};
const signer = { keyId: '00000000-0000-4000-8000-000000000001', signature: 'A'.repeat(44) };
const none = { bus: null, odometer: null, pumpStart: null, pump: null };
const ocr = { vehicle: '81759', odometer: '412880', liters: '1284.6', pumpStart: '1102.1' };

describe('envio do abastecimento, sem turno', () => {
  it('o texto assinado leva a posição do turno vazia', () => {
    expect(recordText(base)).toBe('record|0b9f5d0e-7c11-4e0a-9a51-0d2f6f1c2a33||5d3c1a77-90ab-4cde-8f01-23456789abcd|2026-12-23T08:12:30.000Z|412880|182.50|1102.10|1284.60');
  });
  it('o servidor monta o mesmo texto a partir do corpo que chega', () => {
    const body = recordBody(base, signer, { ocr, photos: none });
    expect(fuelRecordText(fuelRecordSchema.parse(JSON.parse(JSON.stringify(body))))).toBe(recordText(base));
  });
  it('sem km: a posição do km também fica vazia', () => {
    expect(recordText({ ...base, odometerKm: null })).toContain('|2026-12-23T08:12:30.000Z||182.50|');
  });
  it('o corpo não leva turno e passa no contrato', () => {
    const body = recordBody(base, signer, { ocr, photos: { ...none, bus: { base64: '/9j/AAAA' }, pump: { base64: '/9j/BBBB' } } });
    expect(body).not.toHaveProperty('shiftClientId');
    expect(body.photos).toEqual({ bus: '/9j/AAAA', pump: '/9j/BBBB' });
    expect(fuelRecordSchema.safeParse(body).success).toBe(true);
  });
  it('sem foto nenhuma e sem leitura da foto (tudo digitado)', () => {
    const body = recordBody(base, signer, { ocr: { vehicle: null, odometer: null, liters: null, pumpStart: null }, photos: none });
    expect(body.photos).toEqual({});
    expect(fuelRecordSchema.safeParse(body).success).toBe(true);
  });
});
