import { describe, expect, it } from 'vitest';
import type { FuelVehicle } from '@app/shared';
import { numbersIn, pickOdometer, pickPumpReading, pickVehicle } from './ocr';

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
  // Fotos reais enviadas pelo cliente em 22/12/2026: o prefixo vem com espaço depois do 8 e divide
  // a foto com a placa, o SP 156, o Disque Denúncia 181 e o número da linha.
  const sp = [car('562', '81562'), car('853', '81853'), car('418', '81418'), car('149', '80149'), car('156', '80156'), car('181', '80181'), car('250', '80250'), car('409', '80409')];
  it('frente do carro: "8 1562" e não a placa EQA-7149', () => {
    const lines = [{ text: 'CAIO', height: 26 }, { text: 'Piso Baixo', height: 40 }, { text: '8 1562', height: 62 }, { text: 'SP - SÃO PAULO', height: 14 }, { text: 'EQA-7149', height: 80 }];
    expect(pickVehicle(lines, sp)).toMatchObject({ vehicle: { code: '562' }, read: '81562' });
  });
  it('o 8 lido em outra linha ou como letra: vale o final 1562', () => {
    expect(pickVehicle([{ text: '8', height: 60 }, { text: '1562', height: 62 }, { text: 'EQA 7149', height: 80 }], sp).vehicle?.code).toBe('562');
    expect(pickVehicle([{ text: 'B 1562', height: 62 }, { text: 'EQA7B49', height: 80 }], sp).vehicle?.code).toBe('562');
  });
  it('traseira: "8 1853" e não o SP 156 nem o Disque Denúncia 181', () => {
    const lines = [{ text: 'Disque Denúncia 181', height: 12 }, { text: '8 1853', height: 24 }, { text: 'PREFEITURA DE SÃO PAULO', height: 20 }, { text: 'SP', height: 30 }, { text: 'SP 156', height: 34 }, { text: '50', height: 30 }];
    expect(pickVehicle(lines, sp).vehicle?.code).toBe('853');
  });
  it('sem o prefixo na foto, a placa e os números da prefeitura não viram carro', () => {
    const lines = [{ text: 'Disque Denúncia 181', height: 12 }, { text: 'SP 156', height: 34 }, { text: 'DTA-7409', height: 50 }];
    expect(pickVehicle(lines, sp).vehicle).toBeNull();
  });
  it('lateral e frente com o número da linha: "81853" e não o 6250', () => {
    const lines = [{ text: 'VIA PINHEIROS', height: 44 }, { text: '6250 Av. 09 de Julho', height: 22 }, { text: '81853', height: 30 }, { text: 'DTA-7409', height: 26 }, { text: '8 1853', height: 20 }];
    expect(pickVehicle(lines, sp).vehicle?.code).toBe('853');
  });
  it('"8 1418" com o ano 2016 e a placa GGI-1607 na foto', () => {
    const lines = [{ text: 'PRACA RAMOS', height: 40 }, { text: 'Piso Baixo 8 1418', height: 28 }, { text: '2016', height: 12 }, { text: 'GGI-1607', height: 22 }];
    expect(pickVehicle(lines, sp).vehicle?.code).toBe('418');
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

describe('pickPumpReading', () => {
  const visor = (total: string, litros: string) => [
    { text: 'TOTAL R$', height: 20 },
    { text: total, height: 60 },
    { text: 'LITROS', height: 20 },
    { text: litros, height: 60 },
    { text: 'PREÇO/L 5,889', height: 20 },
  ];
  it('prefere a linha dos litros ao total em reais', () => {
    expect(pickPumpReading(visor('875,23', '148,62'), { expected: 137, min: 0 })).toBe(148.62);
    // Sem saber o que esperar (primeiro carro do dia), o rótulo decide.
    expect(pickPumpReading(visor('875,23', '148,62'))).toBe(148.62);
  });
  it('visor sem o ponto: 14862 vira 148,62', () => {
    expect(pickPumpReading([{ text: '14862', height: 60 }], { expected: 137, min: 0 })).toBe(148.62);
  });
  it('visor zerado antes de abastecer: a leitura do início é 0', () => {
    expect(pickPumpReading(visor('0,00', '0,00'))).toBe(0);
    expect(pickPumpReading([{ text: 'BOMBA 2', height: 80 }, { text: '000', height: 60 }])).toBe(0);
  });
  it('visor acumulado: o início repete o fim do carro anterior', () => {
    expect(pickPumpReading([{ text: '11021', height: 60 }], { expected: 1102.1 })).toBe(1102.1);
    expect(pickPumpReading(visor('6.490,27', '1.102,10'), { expected: 1102.1 })).toBe(1102.1);
  });
  it('visor acumulado: o fim fica perto do início mais os litros do carro', () => {
    const hint = { expected: 1102.1 + 180, min: 1102.1 };
    expect(pickPumpReading([{ text: '12846', height: 60 }], hint)).toBe(1284.6);
    expect(pickPumpReading(visor('7.565,01', '1.284,60'), hint)).toBe(1284.6);
    // Um número menor que o início na mesma foto (o preço, a bomba) não ganha do visor.
    expect(pickPumpReading([{ text: '5,88', height: 70 }, { text: '1.284,6', height: 60 }], hint)).toBe(1284.6);
  });
  it('número da bomba não é leitura', () => {
    expect(pickPumpReading([{ text: 'BOMBA 2', height: 90 }, { text: '148,6', height: 40 }])).toBe(148.6);
    expect(pickPumpReading([{ text: 'BOMBA 2', height: 90 }])).toBeNull();
  });
  it('nada legível', () => {
    expect(pickPumpReading([{ text: 'BOMBA', height: 60 }], { expected: 137 })).toBeNull();
  });
});
