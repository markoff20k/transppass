import { VEHICLE_CLASS_LABELS, VEHICLE_TECHNOLOGY_LABELS, preventiveAdherenceTone, type FleetGroupFilter, type PreventiveBurndown, type VehicleClass } from '@app/shared';

/** O lote pelo nome que a Transppass usa (80 = AR9, 81 = E8): é o que a IA escreve. */
const LOT_NAME: Record<string, string> = { '80': 'AR9', '81': 'E8' };
const lotName = (lot: string | null) => (lot ? (LOT_NAME[lot] ?? lot) : null);

/** O recorte da frota em texto, como a tela mostra: "E8 · Diesel · Padron 13 m". */
export function fleetText(g: Pick<FleetGroupFilter, 'lots' | 'technologies' | 'classes' | 'makeModels'> | null): string | null {
  if (!g) return null;
  const parts = [
    g.lots?.join(', '),
    g.technologies?.map((v) => VEHICLE_TECHNOLOGY_LABELS[v] ?? v).join(', '),
    g.classes?.map((v) => VEHICLE_CLASS_LABELS[v as VehicleClass] ?? v).join(', '),
    g.makeModels?.map((p) => [p.manufacturer, p.model].filter(Boolean).join(' ')).join(', '),
  ].filter((p): p is string => !!p);
  return parts.length ? parts.join(' · ') : null;
}

const MONTHS_PT = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
/** "2026-12" → "dezembro". */
const monthName = (key: string) => MONTHS_PT[Number(key.slice(5, 7)) - 1] ?? key;
/** "2026-07" → "jul/2026", como o cartão escreve o período. */
const monthShort = (key: string) => `${monthName(key).slice(0, 3)}/${key.slice(0, 4)}`;

/**
 * As herdadas são de um mês: as que chegaram a ele sem serviço (no período de vários meses, ao
 * primeiro mês). A frase leva o mês para não parecer o número de outro cartão ou de outro período.
 */
function carriedFacts(b: PreventiveBurndown): { mes: string; total: number; feitas: number; emAberto: number; texto: string } {
  const k = b.kpis;
  const mes = monthName(b.fromMonth ?? b.month);
  // Período de vários meses: o número vale para o período inteiro (o cartão diz "feitas no período"),
  // não para o primeiro mês; as herdadas são as de antes dele.
  const range = !!b.fromMonth && b.fromMonth !== b.month;
  const where = range ? `no período (${monthShort(b.fromMonth ?? b.month)} a ${monthShort(b.month)})` : `em ${mes}`;
  const origin = range ? `de antes de ${mes}` : 'de meses anteriores';
  const texto =
    k.carried === 0
      ? `${where}, nenhuma herdada ${origin}`
      : `${where}, ${k.carriedOpen} ${k.carriedOpen === 1 ? 'segue' : 'seguem'} em aberto das ${k.carried} herdadas ${origin}`;
  return { mes, total: k.carried, feitas: k.carriedExecuted, emAberto: k.carriedOpen, texto };
}

/**
 * O burndown das preventivas em fatos enxutos para a ia.Transppass: a leitura
 * dos Indicadores, a frase do dia e a ferramenta do agente leem o mesmo objeto,
 * com chaves em português e os números já calculados pelo sistema. A IA só
 * redige; nenhuma conta é dela.
 */

const SITUACAO = { good: 'na meta', warn: 'perto da meta', danger: 'abaixo da meta' } as const;
export type SituacaoDaMeta = (typeof SITUACAO)[keyof typeof SITUACAO];

/**
 * Pacote com poucas janelas já vencidas não entra no ranking: uma só já vira 0% ou 100%.
 * Conta as que já venceram (a base da aderência), não as planejadas: no começo do mês
 * quase nada venceu ainda. Em mês fechado as duas são o mesmo número.
 */
const PACKAGE_MIN_DUE = 3;
const WORST_PACKAGES = 3;
const CARS_PAST_LIMIT = 5;

export interface PreventiveFacts {
  indicador: string;
  mes: string;
  /** O último dia do mês já passou: a aderência é a do mês inteiro. */
  fechado: boolean;
  /** Até que dia a conta vale. */
  ate: string;
  /** Só quando a visão pedida é de um lote ou de um pacote. */
  recorte?: { lote: string | null; frota?: string; pacote: string | null };
  /** Mês em curso: executadas ÷ janelas que já venceram, em %. */
  aderenciaAteHoje?: number | null;
  /** Mês fechado: executadas ÷ planejadas, em %. */
  aderencia?: number | null;
  meta: number;
  situacaoDaMeta: SituacaoDaMeta | null;
  planejadas: number;
  executadas: number;
  /** Das executadas, as feitas dentro da tolerância e as feitas depois dela. */
  executadasNoPrazo: number;
  executadasComAtraso: number;
  /** Gatilho alcançado e sem serviço: o que o cartão mostra como "Atrasadas". "Vencida" é só a faixa da lista Preventivas na tolerância. */
  atrasadas: number;
  aVencer: number;
  /** Mês em curso: o denominador e o numerador da aderência até hoje. */
  jaVenceram?: number;
  executadasDasQueJaVenceram?: number;
  /**
   * Venceram em meses anteriores e chegaram a `mes` sem serviço; fora da aderência do mês. `texto`
   * é a frase pronta, com o mês ("em dezembro, 74 seguem em aberto das 121 herdadas ...").
   */
  herdadas: { mes: string; total: number; feitas: number; emAberto: number; texto: string };
  /** Janelas sem serviço que vencem de hoje a 7 dias; nulo em mês fechado. */
  proximos7dias: number | null;
  lotes: { lote: string; aderencia: number | null; planejadas: number; executadas: number }[];
  /** No mês em curso cada pacote leva a base da aderência dele: as janelas que já venceram e, delas, as executadas. */
  pioresPacotes: { pacote: string; aderencia: number | null; planejadas: number; executadas: number; jaVenceram?: number; executadasDasQueJaVenceram?: number }[];
  carrosMaisAlemDoLimite: { carro: string; pacote: string; kmAlemDoLimite: number; herdada?: true }[];
  evolucao: { mes: string; aderencia: number | null; emCurso?: true }[];
}

export function burndownFacts(b: PreventiveBurndown): PreventiveFacts {
  const k = b.kpis;
  const tone = preventiveAdherenceTone(k.adherenceToDate, b.goal);
  const fleet = fleetText(b.filter.group);
  const filtered = b.filter.lot !== null || b.filter.package !== null || fleet !== null;
  return {
    indicador: 'Preventivas planejadas x executadas no mês (janelas de km do plano)',
    mes: b.month,
    fechado: b.closed,
    ate: b.asOf,
    ...(filtered ? { recorte: { lote: lotName(b.filter.lot), ...(fleet ? { frota: fleet } : {}), pacote: b.filter.package } } : {}),
    // Num mês fechado as duas contas dão o mesmo número: vai um nome só, sem "até hoje".
    ...(b.closed ? { aderencia: k.adherenceToDate } : { aderenciaAteHoje: k.adherenceToDate }),
    meta: b.goal,
    situacaoDaMeta: tone ? SITUACAO[tone] : null,
    planejadas: k.planned,
    executadas: k.executed,
    executadasNoPrazo: k.executedOnTime,
    executadasComAtraso: k.executedLate,
    atrasadas: k.overdue,
    aVencer: k.pending,
    ...(b.closed ? {} : { jaVenceram: k.dueToDate, executadasDasQueJaVenceram: k.executedToDate }),
    herdadas: carriedFacts(b),
    proximos7dias: b.closed ? null : k.upcoming,
    lotes: b.breakdown.lots.map((l) => ({ lote: lotName(l.key) ?? l.key, aderencia: l.adherence, planejadas: l.planned, executadas: l.executed })),
    pioresPacotes: b.breakdown.packages
      .filter((p) => p.dueToDate >= PACKAGE_MIN_DUE && p.adherence !== null)
      .sort((x, y) => (x.adherence as number) - (y.adherence as number) || y.dueToDate - x.dueToDate || x.key.localeCompare(y.key, 'pt-BR', { numeric: true }))
      .slice(0, WORST_PACKAGES)
      .map((p) => ({
        pacote: p.key,
        aderencia: p.adherence,
        planejadas: p.planned,
        executadas: p.executed,
        ...(b.closed ? {} : { jaVenceram: p.dueToDate, executadasDasQueJaVenceram: p.executedToDate }),
      })),
    // Só as que ainda dá para executar: a janela perdida (carro já na faixa da seguinte) não tem ação.
    carrosMaisAlemDoLimite: b.items
      .filter((i) => i.status === 'overdue' && !i.superseded && i.kmPastLimit !== null && i.kmPastLimit > 0)
      .sort((x, y) => (y.kmPastLimit as number) - (x.kmPastLimit as number) || x.vehicleCode.localeCompare(y.vehicleCode, 'pt-BR', { numeric: true }))
      .slice(0, CARS_PAST_LIMIT)
      .map((i) => ({ carro: i.ccoPrefix ?? i.vehicleCode, pacote: i.packageName, kmAlemDoLimite: Math.round(i.kmPastLimit as number), ...(i.carried ? { herdada: true as const } : {}) })),
    evolucao: b.history.map((h) => ({ mes: h.month, aderencia: h.adherence, ...(h.partial ? { emCurso: true as const } : {}) })),
  };
}

/** O recorte curto que entra na frase do dia: só o que decide se as preventivas merecem a frase. */
export interface PreventiveDayFacts {
  mes: string;
  aderenciaAteHoje: number | null;
  meta: number;
  situacaoDaMeta: SituacaoDaMeta | null;
  /** Gatilho alcançado e sem serviço (o "Atrasadas" do cartão). */
  atrasadas: number;
  herdadasEmAberto: number;
  /** A frase das herdadas com o mês ("em dezembro, 74 seguem em aberto das 121 herdadas ..."). */
  herdadas: string;
  proximos7dias: number;
}

export function burndownDayFacts(b: PreventiveBurndown): PreventiveDayFacts {
  const tone = preventiveAdherenceTone(b.kpis.adherenceToDate, b.goal);
  return {
    mes: b.month,
    aderenciaAteHoje: b.kpis.adherenceToDate,
    meta: b.goal,
    situacaoDaMeta: tone ? SITUACAO[tone] : null,
    atrasadas: b.kpis.overdue,
    herdadasEmAberto: b.kpis.carriedOpen,
    herdadas: carriedFacts(b).texto,
    proximos7dias: b.kpis.upcoming,
  };
}
