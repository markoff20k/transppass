import { nextTrigger } from './plan-packages';

const I = { intervalKm: 15000, offsetKm: 7500 };
const B = { intervalKm: 120000, offsetKm: 30000 };
const FLAT = { intervalKm: 10000, offsetKm: 0 };

describe('nextTrigger: o próximo gatilho do pacote', () => {
  it('carro novo, com o km abaixo do primeiro gatilho, tem esse gatilho pela frente (antes pulava um intervalo)', () => {
    expect(nextTrigger(26150, B)).toBe(30000);
    expect(nextTrigger(0, B)).toBe(30000);
    expect(nextTrigger(29999, B)).toBe(30000);
    expect(nextTrigger(3000, I)).toBe(7500);
  });

  it('do primeiro gatilho em diante a conta é a mesma de antes: o menor gatilho acima do km', () => {
    expect(nextTrigger(30000, B)).toBe(150000);
    expect(nextTrigger(30001, B)).toBe(150000);
    expect(nextTrigger(149999, B)).toBe(150000);
    expect(nextTrigger(7500, I)).toBe(22500);
    expect(nextTrigger(22499, I)).toBe(22500);
    expect(nextTrigger(22500, I)).toBe(37500);
    expect(nextTrigger(327900, I)).toBe(337500);
  });

  it('pacote sem offset começa no primeiro intervalo, nunca no km zero', () => {
    expect(nextTrigger(0, FLAT)).toBe(10000);
    expect(nextTrigger(9999, FLAT)).toBe(10000);
    expect(nextTrigger(10000, FLAT)).toBe(20000);
  });

  it('o gatilho devolvido fica sempre acima do km atual', () => {
    for (const pkg of [I, B, FLAT]) for (let km = 0; km <= 400000; km += 1750) expect(nextTrigger(km, pkg)).toBeGreaterThan(km);
  });
});
