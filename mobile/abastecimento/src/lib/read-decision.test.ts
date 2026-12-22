import { describe, expect, it } from 'vitest';
import type { FuelPhotoReadResult, FuelVehicle } from '@app/shared';
import { decideOdometer, decidePump, decideVehicle, remoteNumber } from './read-decision';

const car = (code: string, ccoPrefix: string): FuelVehicle => ({ id: code, code, ccoPrefix, model: null, typicalLiters: 137, lastKm: 812214, lastKmAt: null });
const fleet = [car('562', '81562'), car('582', '81582'), car('759', '81759'), car('341', '80341')];
const byCode = (code: string) => fleet.find((v) => v.code === code)!;
const server = (value: string | null, confidence: 'high' | 'low' = 'high'): FuelPhotoReadResult => ({ value, confidence });

describe('remoteNumber', () => {
  it('lê o formato do servidor: vírgula decimal, sem milhar', () => {
    expect(remoteNumber('148,6')).toBe(148.6);
    expect(remoteNumber('1284,65')).toBe(1284.65);
    expect(remoteNumber('812450')).toBe(812450);
    expect(remoteNumber('0,00')).toBe(0);
    expect(remoteNumber('1.284,65')).toBe(1284.65);
  });
  it('o que não é número vira null', () => {
    expect(remoteNumber(null)).toBeNull();
    expect(remoteNumber('')).toBeNull();
    expect(remoteNumber('R$ 913,20')).toBeNull();
    expect(remoteNumber('abc')).toBeNull();
  });
});

describe('decidePump: visor da bomba', () => {
  it('as duas concordam → alta confiança, sempre com "confira"', () => {
    expect(decidePump(148.6, server('148,6'))).toEqual({ value: 148.6, source: 'both', confidence: 'high', check: true, conflict: false });
    expect(decidePump(148.6, server('148,60', 'low'))).toMatchObject({ value: 148.6, source: 'both', confidence: 'high' });
  });
  it('o celular não leu → vale a do servidor, com a confiança dele', () => {
    expect(decidePump(null, server('148,6'))).toMatchObject({ value: 148.6, source: 'server', confidence: 'high', check: true });
    expect(decidePump(null, server('148,6', 'low'))).toMatchObject({ value: 148.6, source: 'server', confidence: 'low' });
  });
  it('sem segunda leitura (sem sinal, erro, tempo) → vale a do celular, confiança baixa', () => {
    expect(decidePump(148.6, null)).toMatchObject({ value: 148.6, source: 'device', confidence: 'low', conflict: false });
    expect(decidePump(148.6, server(null, 'low'))).toMatchObject({ value: 148.6, source: 'device', confidence: 'low' });
  });
  it('discordam → vale a do servidor (dígito de segmentos e ponto decimal), confiança baixa e conflito', () => {
    // O celular perdeu o ponto decimal e trocou o 8 pelo 3.
    expect(decidePump(1436, server('148,6'))).toEqual({ value: 148.6, source: 'server', confidence: 'low', check: true, conflict: true });
    expect(decidePump(143.6, server('148,6'))).toMatchObject({ value: 148.6, source: 'server', conflict: true });
  });
  it('visor zerado é leitura válida nas duas', () => {
    expect(decidePump(0, server('0,00'))).toMatchObject({ value: 0, source: 'both', confidence: 'high' });
    expect(decidePump(null, server('0,0'))).toMatchObject({ value: 0, source: 'server' });
  });
  it('nenhuma leu → sem valor', () => {
    expect(decidePump(null, null)).toEqual({ value: null, source: 'none', confidence: 'low', check: true, conflict: false });
    expect(decidePump(null, server('ilegível'))).toMatchObject({ value: null, source: 'none' });
  });
});

describe('decideOdometer', () => {
  it('as duas concordam → alta', () => {
    expect(decideOdometer(812450, server('812450'), 812214)).toMatchObject({ value: 812450, source: 'both', confidence: 'high', conflict: false });
  });
  it('concordam, mas o km não faz sentido depois do último → baixa', () => {
    expect(decideOdometer(912450, server('912450'), 812214)).toMatchObject({ value: 912450, source: 'both', confidence: 'low' });
  });
  it('o celular não leu → vale a do servidor', () => {
    expect(decideOdometer(null, server('812450'), 812214)).toMatchObject({ value: 812450, source: 'server', confidence: 'high' });
    expect(decideOdometer(null, server('112450'), 812214)).toMatchObject({ value: 112450, source: 'server', confidence: 'low' });
  });
  it('discordam → vale a que faz sentido depois do último km', () => {
    expect(decideOdometer(812450, server('872450'), 812214)).toMatchObject({ value: 812450, source: 'device', confidence: 'low', conflict: true });
    expect(decideOdometer(872450, server('812450'), 812214)).toMatchObject({ value: 812450, source: 'server', confidence: 'low', conflict: true });
  });
  it('discordam e as duas fazem sentido (ou não há último km) → vale a do servidor', () => {
    expect(decideOdometer(812430, server('812480'), 812214)).toMatchObject({ value: 812480, source: 'server', conflict: true });
    expect(decideOdometer(812430, server('812480'), null)).toMatchObject({ value: 812480, source: 'server', conflict: true });
  });
  it('sem segunda leitura → vale a do celular', () => {
    expect(decideOdometer(812450, null, 812214)).toMatchObject({ value: 812450, source: 'device', confidence: 'low' });
    expect(decideOdometer(null, null, 812214)).toMatchObject({ value: null, source: 'none' });
  });
});

describe('decideVehicle', () => {
  it('o mesmo carro nas duas → alta', () => {
    const d = decideVehicle({ vehicle: byCode('562'), read: '81562' }, server('81562'), fleet);
    expect(d).toMatchObject({ source: 'both', confidence: 'high', check: true, conflict: false, read: '81562' });
    expect(d.value?.code).toBe('562');
  });
  it('o celular leu só o final e o servidor leu o prefixo inteiro do mesmo carro → alta, guarda o prefixo', () => {
    const d = decideVehicle({ vehicle: byCode('562'), read: '1562' }, server('81562'), fleet);
    expect(d).toMatchObject({ source: 'both', confidence: 'high', read: '81562' });
  });
  it('o celular não achou → vale a do servidor quando o carro está na lista', () => {
    const d = decideVehicle({ vehicle: null, read: '156' }, server('81562'), fleet);
    expect(d).toMatchObject({ source: 'server', confidence: 'high', read: '81562' });
    expect(d.value?.code).toBe('562');
  });
  it('carro que o servidor leu e não está na lista nunca é escolhido', () => {
    const d = decideVehicle({ vehicle: null, read: null }, server('99999'), fleet);
    expect(d).toMatchObject({ value: null, source: 'none', confidence: 'low', read: '99999' });
  });
  it('discordam e a do celular bate com a lista pelo prefixo inteiro → vale a do celular', () => {
    const d = decideVehicle({ vehicle: byCode('562'), read: '81562' }, server('81582'), fleet);
    expect(d).toMatchObject({ source: 'device', confidence: 'low', conflict: true, read: '81562' });
    expect(d.value?.code).toBe('562');
  });
  it('discordam, o celular bateu só por um pedaço e o servidor leu o prefixo inteiro → vale a do servidor', () => {
    const d = decideVehicle({ vehicle: byCode('341'), read: '341' }, server('81759'), fleet);
    expect(d).toMatchObject({ source: 'server', confidence: 'low', conflict: true, read: '81759' });
    expect(d.value?.code).toBe('759');
  });
  it('sem segunda leitura → vale a do celular, confiança baixa', () => {
    expect(decideVehicle({ vehicle: byCode('759'), read: '81759' }, null, fleet)).toMatchObject({ source: 'device', confidence: 'low', conflict: false });
    expect(decideVehicle({ vehicle: null, read: null }, null, fleet)).toMatchObject({ value: null, source: 'none', read: null });
  });
});
