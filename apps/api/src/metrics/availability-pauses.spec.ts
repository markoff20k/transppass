import 'reflect-metadata';
import { stoppedSpans } from './availability.service';

const H = 3_600_000;
const at = (hour: number) => Date.UTC(2026, 11, 11, hour);

describe('Disponibilidade: o carro que saiu para rodar com a ficha aberta (caixinha O)', () => {
  it('sem pausa, a OS segura o carro da abertura à liberação', () => {
    expect(stoppedSpans(at(8), at(18), [])).toEqual([[at(8), at(18)]]);
    expect(stoppedSpans(at(8), null, [])).toEqual([[at(8), null]]);
  });

  it('aberta às 8h, na rua das 9h às 17h, liberada às 18h: conta 2 h, não 10 h', () => {
    const spans = stoppedSpans(at(8), at(18), [{ from: at(9), to: at(17) }]);
    expect(spans).toEqual([
      [at(8), at(9)],
      [at(17), at(18)],
    ]);
    expect(spans.reduce((sum, [a, b]) => sum + ((b as number) - a), 0)).toBe(2 * H);
  });

  it('ainda na rua: valem só as horas paradas antes da saída', () => {
    expect(stoppedSpans(at(8), null, [{ from: at(9), to: null }])).toEqual([[at(8), at(9)]]);
  });

  it('voltou e segue na garagem: o trecho depois da volta fica aberto', () => {
    expect(stoppedSpans(at(8), null, [{ from: at(9), to: at(12) }])).toEqual([
      [at(8), at(9)],
      [at(12), null],
    ]);
  });

  it('duas saídas na mesma ficha', () => {
    expect(
      stoppedSpans(at(6), at(20), [
        { from: at(7), to: at(10) },
        { from: at(12), to: at(15) },
      ]),
    ).toEqual([
      [at(6), at(7)],
      [at(10), at(12)],
      [at(15), at(20)],
    ]);
  });
});
