import { describe, expect, it } from 'vitest';
import type { FuelVehicle } from '@app/shared';
import { numbersIn, pickLiters, pickOdometer, pickVehicle } from './ocr';

const car = (code: string, ccoPrefix: string): FuelVehicle => ({ id: code, code, ccoPrefix, model: null, typicalLiters: 137, lastKm: 812214, lastKmAt: null });
const fleet = [car('759', '81759'), car('341', '80341'), car('366', '81366')];

describe('numbersIn', () => {
  it('separa milhar de decimal', () => {
    expect(numbersIn('812.450 km')).toEqual([{ value: 812450, digits: '812450', decimal: false }]);
    expect(numbersIn('148,6 L')).toEqual([{ value: 148.6, digits: '148', decimal: true }]);
    expect(numbersIn('812450.3')).toEqual([{ value: 812450.3, digits: '812450', decimal: true }]);
  });
});

describe('pickVehicle', () => {
  it('acha o prefixo do CCO pintado com espaço', () => {
    const r = pickVehicle([{ text: 'T. LISBOA', height: 30 }, { text: '81 759', height: 90 }], fleet);
    expect(r.vehicle?.code).toBe('759');
  });
  it('aceita o número da frota sozinho', () => {
    expect(pickVehicle([{ text: '341', height: 60 }], fleet).vehicle?.code).toBe('341');
  });
  it('carro desconhecido devolve o que leu', () => {
    expect(pickVehicle([{ text: 'LINHA 1234', height: 40 }], fleet)).toEqual({ vehicle: null, read: '1234' });
  });
});

describe('pickOdometer', () => {
  it('escolhe o número logo depois do último km', () => {
    const lines = [{ text: '12:45', height: 20 }, { text: '812450', height: 50 }, { text: 'TRIP 1234.5', height: 20 }];
    expect(pickOdometer(lines, 812214)).toEqual({ km: 812450, plausible: true });
  });
  it('sem histórico, o número maior da foto', () => {
    expect(pickOdometer([{ text: '1234', height: 10 }, { text: '65.430 km', height: 40 }], null)).toEqual({ km: 65430, plausible: true });
  });
  it('longe do último km avisa', () => {
    expect(pickOdometer([{ text: '999999', height: 40 }], 812214)).toEqual({ km: 999999, plausible: false });
  });
});

describe('pickLiters', () => {
  it('prefere a linha dos litros ao total em reais', () => {
    const lines = [
      { text: 'TOTAL R$', height: 20 },
      { text: '875,23', height: 60 },
      { text: 'LITROS', height: 20 },
      { text: '148,62', height: 60 },
      { text: 'PREÇO/L 5,889', height: 20 },
    ];
    expect(pickLiters(lines, 137)).toBe(148.62);
  });
  it('visor sem o ponto: 14862 vira 148,62', () => {
    expect(pickLiters([{ text: '14862', height: 60 }], 137)).toBe(148.62);
  });
  it('nada legível', () => {
    expect(pickLiters([{ text: 'BOMBA', height: 60 }], 137)).toBeNull();
  });
});
