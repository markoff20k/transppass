import { PREVENTIVE_RANGE_BAND_LABELS, type PreventiveCarSituation } from '@app/shared';
import { formatNumber } from '@/lib/format';

/**
 * O que as telas dizem da preventiva de um carro, pela situação que vem da conta do cartão das
 * preventivas (a mesma da lista Preventivas na tolerância). "Vencida" só com o limite da
 * tolerância passado sem serviço; passar do gatilho dentro da tolerância não é vencer.
 */
/**
 * `text` é a frase inteira (onde há espaço); `short` é só a distância, para o cabeçalho estreito
 * do cartão e do medidor, onde a cor (roxo = vencida) já diz a situação.
 */
export function preventiveGap(s: PreventiveCarSituation | null | undefined, kmToWindow: number): { text: string; short: string; over: boolean } {
  if (s?.state === 'overdue' && s.kmToLimit !== null) {
    const short = `${formatNumber(-s.kmToLimit)} km além do limite`;
    return { text: `${PREVENTIVE_RANGE_BAND_LABELS.overdue} · ${short}`, short, over: true };
  }
  if (s?.band && s.kmToLimit !== null && kmToWindow < 0) {
    const short = `${formatNumber(s.kmToLimit)} km até o limite`;
    return { text: `na tolerância · ${short}`, short, over: false };
  }
  // Parada programada com o km da janela já passado, e a janela atual do plano com serviço.
  if (kmToWindow < 0) return { text: `passou ${formatNumber(-kmToWindow)} km do km programado`, short: `passou ${formatNumber(-kmToWindow)} km`, over: false };
  return { text: `em ${formatNumber(kmToWindow)} km`, short: `em ${formatNumber(kmToWindow)} km`, over: false };
}

/**
 * A janela anterior que ficou sem serviço, quando o carro já entrou na faixa da seguinte.
 * `short`: sem o nome do pacote, para a célula da tabela (o nome vai na dica).
 */
export function skippedWindowText(s: PreventiveCarSituation | null | undefined, short = false): string | null {
  if (!s?.skipped) return null;
  return `pulou a janela de ${formatNumber(s.skipped.triggerKm)} km${short ? '' : ` (${s.skipped.packageName})`}`;
}

/**
 * Com que km a situação foi calculada, quando ele é estimado para hoje (a última leitura é de um
 * dia anterior). As telas que mostram o km do cadastro dizem isso, para "vencida" com o km do
 * cadastro ainda dentro do limite não parecer erro. Nulo quando a conta usou a própria leitura.
 */
export function estimatedKmText(s: PreventiveCarSituation | null | undefined): string | null {
  if (!s?.kmEstimated) return null;
  const read = s.lastReadingDay ? ` (última leitura em ${s.lastReadingDay.slice(8, 10)}/${s.lastReadingDay.slice(5, 7)})` : '';
  return `km estimado hoje: ${formatNumber(s.kmNow)}${read}`;
}
