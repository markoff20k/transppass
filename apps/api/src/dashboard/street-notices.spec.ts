import { streetNotices } from './street-notices';
import { rainNowOf } from './rain.service';

describe('streetNotices', () => {
  it('chuva da última hora e trânsito acima do normal', () => {
    const items = streetNotices(
      { hour: '17:00', lastHourMm: 2.4, todayMm: 8 },
      { slot: '17:30', oeste: 55, cidadeToda: 700, normalOeste: 40, normalCidade: 520 },
      '2026-12-11',
    );
    expect(items.map((i) => i.title)).toEqual([
      'Chovendo: 2,4 mm na última hora (8 mm hoje, leitura das 17:00)',
      'Trânsito na Zona Oeste: 55 km de lentidão às 17:30, 38% acima do normal deste horário',
    ]);
    expect(items.every((i) => i.severity === 'info' && i.area === 'Rua')).toBe(true);
  });

  it('dia seco e trânsito normal', () => {
    const items = streetNotices(
      { hour: '09:00', lastHourMm: 0, todayMm: 0 },
      { slot: '09:00', oeste: 42, cidadeToda: 500, normalOeste: 40, normalCidade: null },
      '2026-12-11',
    );
    expect(items.map((i) => i.title)).toEqual([
      'Sem chuva hoje até as 09:00',
      'Trânsito na Zona Oeste: 42 km de lentidão às 09:00, dentro do normal deste horário',
    ]);
  });

  it('sem leitura, nenhuma linha', () => {
    expect(streetNotices(null, null, '2026-12-11')).toEqual([]);
  });
});

describe('rainNowOf', () => {
  it('pega a hora fechada mais recente e soma o dia até ela, sem a previsão', () => {
    const r = {
      hourly: {
        time: ['2026-12-11T15:00', '2026-12-11T16:00', '2026-12-11T17:00', '2026-12-11T18:00'],
        precipitation: [1, 0.5, 2.4, 9],
      },
    };
    expect(rainNowOf(r, '2026-12-11T17:20')).toEqual({ hour: '17:00', lastHourMm: 2.4, todayMm: 3.9 });
  });
});
