import type { DashboardNotice } from '@app/shared';
import type { RainNow } from './rain.service';
import type { TrafficNow } from './traffic.service';

/**
 * As condições da rua no letreiro do Dashboard: a chuva da última hora (Open-Meteo, garagem do
 * Jaguaré) e a última leitura de lentidão da CET contra o normal daquele horário. É informação,
 * não alerta: ninguém resolve a chuva. Ajuda a ler o dia (perdidas, consumo) enquanto ele acontece.
 */
const fmt1 = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 1 });
const fmtInt = (n: number) => Math.round(n).toLocaleString('pt-BR');

/** "38% acima do normal deste horário", "dentro do normal deste horário"; null sem normal. */
function vsNormal(value: number, normal: number | null): string | null {
  if (normal === null || normal <= 0) return null;
  const pct = Math.round((value / normal - 1) * 100);
  if (Math.abs(pct) < 15) return 'dentro do normal deste horário';
  return pct > 0 ? `${pct}% acima do normal deste horário` : `${-pct}% abaixo do normal deste horário`;
}

export function streetNotices(rain: RainNow | null, traffic: TrafficNow | null, today: string): DashboardNotice[] {
  const out: DashboardNotice[] = [];
  if (rain) {
    const title =
      rain.lastHourMm >= 0.1
        ? `Chovendo: ${fmt1(rain.lastHourMm)} mm na última hora (${fmt1(rain.todayMm)} mm hoje, leitura das ${rain.hour})`
        : rain.todayMm >= 0.1
          ? `Sem chuva na última hora; ${fmt1(rain.todayMm)} mm hoje até as ${rain.hour}`
          : `Sem chuva hoje até as ${rain.hour}`;
    out.push({
      id: 'street:rain',
      severity: 'info',
      kind: 'street',
      area: 'Rua',
      title,
      text: 'Chuva na garagem do Jaguaré, por hora. Chuva forte no horário de pico costuma aumentar as viagens perdidas.',
      to: null,
      at: `${today}T${rain.hour}:00-03:00`,
      vehicleCode: null,
    });
  }
  if (traffic) {
    const cmp = vsNormal(traffic.oeste, traffic.normalOeste);
    out.push({
      id: 'street:traffic',
      severity: 'info',
      kind: 'street',
      area: 'Rua',
      title: `Trânsito na Zona Oeste: ${fmtInt(traffic.oeste)} km de lentidão às ${traffic.slot}${cmp ? `, ${cmp}` : ''}`,
      text: `Lentidão medida pela CET às ${traffic.slot}: Zona Oeste ${fmtInt(traffic.oeste)} km, cidade toda ${fmtInt(traffic.cidadeToda)} km${
        traffic.normalCidade !== null ? ` (normal do horário: ${fmtInt(traffic.normalCidade)} km)` : ''
      }. Trânsito pesado no pico costuma piorar o rendimento do diesel.`,
      to: null,
      at: `${today}T${traffic.slot}:00-03:00`,
      vehicleCode: null,
    });
  }
  return out;
}
