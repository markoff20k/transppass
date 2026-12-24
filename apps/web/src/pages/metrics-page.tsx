import { brand } from '@/brand/brand';
import { usePageHeader } from '@/components/shell/page-header.context';
import { MonthControl } from '@/components/ui/month-nav';
import {
  formatMonth,
  monthDays,
  previousMonthName,
  monthRange,
  toMonth,
  useReferenceMonth,
  type ReferenceMonth,
} from '@/lib/month';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownRight, ArrowRight, ArrowUpRight, Fuel, Minus, Zap } from 'lucide-react';
import {
  DOWNTIME_CAUSE_LABELS,
  METRIC_KEY_LABELS,
  MetricKey,
  UserRole,
  type BoardConsumption,
  type BoardIndicator,
  type IndicatorTarget,
  type IndicatorTargetInput,
  type MetricHistoryPoint,
  type MetricsBoard,
  type R1Metrics,
} from '@app/shared';
import { MetricHistoryChart } from '@/components/charts/charts';
import { api } from '@/lib/api-client';
import { formatDuration, formatMinutes, formatNumber } from '@/lib/format';
import { BrandLoader } from '@/components/brand/brand-loader';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { BackRows, FlipKpi, KpiAi, pctChange, shortDay } from '@/components/ui/flip-kpi';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { MonthReading } from '@/components/board/month-reading';
import { IndicatorBoard } from '@/components/board/indicator-board';
import { BoardDayDrawer } from '@/components/board/board-day-drawer';
import { useAuth } from '@/features/auth/use-auth';
import { fmtRatio } from '@/lib/consumption';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { ResponseTimesCard } from '@/components/metrics/response-times-card';
import { QueryError } from '@/components/ui/query-error';
import { IaName } from '@/features/ia/ia-mark';
import type { ReactNode } from 'react';

/** Esqueleto de uma faixa de KPIs: os cartões no lugar, cinza, até o número chegar. */
function KpiSkeleton({ count, two = false }: { count: number; two?: boolean }) {
  return (
    <div className={`tp-kpi-row${two ? ' tp-kpi-row--2' : ''}`} aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="tp-kpi tp-kpi--mat skeleton metrics-skel__kpi" />
      ))}
    </div>
  );
}

/** Um tema ainda calculando: cabeçalho real e esqueleto no lugar dos cartões (com o loader da marca quando a espera é longa). */
function SectionSkeleton({
  title,
  heading,
  hint,
  kpis = 4,
  two = false,
  loader,
}: {
  title: string;
  /** O título como aparece no cartão carregado, quando leva o nome da ia.Transppass em laranja. */
  heading?: ReactNode;
  hint: string;
  kpis?: number;
  two?: boolean;
  loader?: string;
}) {
  return (
    <section className="tp-card metrics-skel" aria-busy="true" aria-label={`${title}: carregando`}>
      <div className="tp-card__head">
        <div>
          <h3>{heading ?? title}</h3>
          <span className="chart__hint">{hint}</span>
        </div>
      </div>
      {loader ? (
        <div className="metrics-skel__loader skeleton">
          <BrandLoader size={36} label={loader} />
        </div>
      ) : (
        <KpiSkeleton count={kpis} two={two} />
      )}
    </section>
  );
}

/** As dicas dos cartões: as mesmas no esqueleto e no cartão carregado, para nada mudar de texto quando o dado chega. */
const HINTS = {
  reading: `a leitura do mês: o que fugiu do padrão e por quê, informado pelos agentes de Inteligência Artificial da ${brand.name} (${brand.ia}); clique numa data para abrir o dia`,
  reliability: 'MKBF é a métrica norte: km da frota dividido pelas quebras (fichas A, S e T)',
  operation:
    'frota que saiu e viagens cumpridas, da planilha carro-linha-dia e da planilha de viagens (SPTrans); a programação de frota é estimada pelos dias comparáveis até a escala chegar',
  consumption: 'rendimento da frota no mês, da planilha de abastecimento e recarga; o detalhe carro a carro está em Consumo',
  board: 'o quadro da garagem, dia a dia, lido das planilhas; clique num dia para ver o que aconteceu',
};
const READING_HEADING = (
  <>
    Leitura do mês · <IaName />
  </>
);

/** A página inteira antes do primeiro dado: a estrutura já aparece, o conteúdo chega por tema. */
function PageSkeleton({ monthLabel }: { monthLabel: string }) {
  return (
    <div className="metrics-skel__page" aria-busy="true">
      <SectionSkeleton
        title={`Leitura do mês · ${brand.ia}`}
        heading={READING_HEADING}
        hint={HINTS.reading}
        loader={`Calculando ${monthLabel}`}
      />
      <SectionSkeleton title="Confiabilidade" hint={`${monthLabel} · ${HINTS.reliability}`} />
      <SectionSkeleton title="Operação" hint={HINTS.operation} />
      <SectionSkeleton title="Consumo" hint={HINTS.consumption} kpis={2} two />
      <SectionSkeleton
        title="Acompanhamento diário"
        hint={HINTS.board}
        loader="Montando o quadro"
      />
    </div>
  );
}

const boardQuery = (m: ReferenceMonth) => ({
  queryKey: ['metrics', 'board', m.key] as const,
  queryFn: () => api.get<MetricsBoard>(`/metrics/board?month=${m.key}`),
  staleTime: m.isCurrent ? 60_000 : 5 * 60_000,
});

/** Variação entre dois valores como "melhorou 4,3%" com a seta certa; `lowerIsBetter` inverte o sentido (kWh/km). */
function Delta({
  current,
  previous,
  lowerIsBetter = false,
  label,
  perDay = false,
}: {
  current: number | null;
  previous: number | null;
  lowerIsBetter?: boolean;
  label: string;
  /** Mês parcial: a comparação é da média por dia, e o texto diz isso. */
  perDay?: boolean;
}) {
  if (current === null || previous === null || previous === 0)
    return <span className="tp-kpi__note tp-muted">sem {label} para comparar</span>;
  const change = (current - previous) / previous;
  const good = lowerIsBetter ? change < 0 : change > 0;
  const flat = Math.abs(change) < 0.002;
  const pct = `${Math.abs(change * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  return (
    <span className={`tp-kpi__note metrics-delta ${flat ? '' : good ? 'is-good' : 'is-bad'}`}>
      {flat ? (
        <Minus size={14} aria-hidden />
      ) : good ? (
        <ArrowUpRight size={14} aria-hidden />
      ) : (
        <ArrowDownRight size={14} aria-hidden />
      )}
      {flat ? (perDay ? 'por dia, igual a' : 'igual a') : `${good ? 'melhorou' : 'piorou'} ${pct}${perDay ? ' por dia' : ''} vs`} {label}
    </span>
  );
}

/**
 * Uma taxa (0 a 1) como peça com minimedidor: o número é o percentual e o arco é esse mesmo
 * percentual de 100. Sem taxa (nada para dividir), a peça fica sem dados.
 */
function share(rate: number | null): { value: string | null; unit?: string; gauge?: { value: number; total: number } } {
  if (rate === null) return { value: null };
  const pc = Number((rate * 100).toFixed(0));
  return { value: String(pc), unit: '%', gauge: { value: pc, total: 100 } };
}

// ---- Versos dos cartões: a leitura da ia.Transppass sai do próprio quadro ----

const ppChange = (cur: number | null, prev: number | null) =>
  cur === null || prev === null
    ? null
    : `${cur - prev >= 0 ? '+' : '−'}${Math.abs(cur - prev).toFixed(1).replace('.', ',')} p.p.`;
const fmtPct = (v: number | null) =>
  v === null ? '—' : `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
const filled = (board: MetricsBoard) => board.days.filter((d) => !d.empty);
/** Os dias que entram nas Quebras e no MKBF do mês: até o último com km e fichas de quebra (o corte do cartão MKBF). */
const counted = (board: MetricsBoard) => filled(board).filter((d) => !d.mkbfPending);
/** Km de todos os dias do mês com leitura; `totals.km` é só o km da conta do MKBF. */
const kmAllOf = (totals: MetricsBoard['totals']) => totals.kmAll ?? totals.km;
const daysInMonth = (month: string) => new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
/**
 * Mês parcial (a conta para antes do último dia do mês) não se compara pelo total com o mês
 * anterior inteiro: 9 dias contra 30 dariam "melhorou" com as quebras por dia subindo. Aí a
 * comparação é da média por dia, com os dias que cada mês de fato contou.
 */
function perDayPair(board: MetricsBoard, kind: 'failures' | 'km'): { partial: boolean; current: number | null; previous: number | null } {
  const days = kind === 'failures' ? counted(board).length : filled(board).filter((d) => d.km > 0).length;
  const prevDays = board.previousDays?.[kind] ?? 0;
  const total = kind === 'failures' ? board.totals.failures : kmAllOf(board.totals);
  const prevTotal = kind === 'failures' ? board.previous.failures : kmAllOf(board.previous);
  return { partial: days < daysInMonth(board.month), current: days > 0 ? total / days : null, previous: prevDays > 0 ? prevTotal / prevDays : null };
}
function extreme<T>(items: T[], score: (x: T) => number | null, max = true): T | null {
  let best: T | null = null;
  let bestScore: number | null = null;
  for (const it of items) {
    const v = score(it);
    if (v === null) continue;
    if (bestScore === null || (max ? v > bestScore : v < bestScore)) {
      best = it;
      bestScore = v;
    }
  }
  return best;
}

function MkbfBack({ board, prevName }: { board: MetricsBoard; prevName: string }) {
  const pct = pctChange(board.totals.mkbf, board.previous.mkbf);
  const worst = extreme(counted(board), (d) => (d.failures > 0 ? d.failures : null));
  return (
    <>
      <KpiAi>
        {formatNumber(board.totals.km)} km para {board.totals.failures} quebras
        {pct ? `, ${pct} contra ${prevName}` : ''}
        {worst ? `; o pior dia foi ${shortDay(worst.date)}, com ${worst.failures} quebras` : ''}.
      </KpiAi>
      <BackRows
        rows={[
          { label: prevName, value: board.previous.mkbf === null ? '—' : `${formatNumber(board.previous.mkbf)} km` },
          { label: 'km por quebra no mês', value: board.totals.mkbf === null ? '—' : `${formatNumber(board.totals.mkbf)} km` },
          { label: 'pior dia', value: worst ? `${shortDay(worst.date)} · ${worst.failures} quebras` : '—', tone: worst ? 'warn' : undefined },
        ]}
      />
    </>
  );
}

function KmBack({ board, prevName }: { board: MetricsBoard; prevName: string }) {
  const days = filled(board).filter((d) => d.km > 0);
  const avg = days.length ? Math.round(kmAllOf(board.totals) / days.length) : null;
  const best = extreme(days, (d) => d.km);
  const pair = perDayPair(board, 'km');
  const pct = pair.partial ? pctChange(pair.current, pair.previous) : pctChange(kmAllOf(board.totals), kmAllOf(board.previous));
  return (
    <>
      <KpiAi>
        Rodagem {pct ? `${pct}${pair.partial ? ' por dia' : ''} contra ${prevName}` : `sem ${prevName} para comparar`}
        {avg !== null ? `; média de ${formatNumber(avg)} km por dia em ${days.length} dias com leitura` : ''}.
      </KpiAi>
      <BackRows
        rows={[
          { label: prevName, value: `${formatNumber(kmAllOf(board.previous))} km` },
          { label: 'média por dia', value: avg === null ? '—' : `${formatNumber(avg)} km` },
          { label: 'dia de maior rodagem', value: best ? `${shortDay(best.date)} · ${formatNumber(best.km)} km` : '—' },
        ]}
      />
    </>
  );
}

function FailuresBack({ board, prevName }: { board: MetricsBoard; prevName: string }) {
  // Só os dias da conta: as quebras e os dias do divisor são os mesmos.
  const days = counted(board);
  const avg = days.length ? board.totals.failures / days.length : null;
  const worst = extreme(days, (d) => (d.failures > 0 ? d.failures : null));
  const pair = perDayPair(board, 'failures');
  const pct = pair.partial ? pctChange(pair.current, pair.previous) : pctChange(board.totals.failures, board.previous.failures);
  const through = days.length ? days[days.length - 1]!.date : null;
  return (
    <>
      <KpiAi>
        {board.totals.failures} quebras {pair.partial && through ? `até ${shortDay(through)}` : 'no mês'}{pct ? `, ${pct}${pair.partial ? ' por dia' : ''} contra ${prevName}` : ''}
        {avg !== null ? `; média de ${avg.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} por dia` : ''}
        {worst ? `, pico de ${worst.failures} em ${shortDay(worst.date)}` : ''}.
      </KpiAi>
      <BackRows
        rows={[
          { label: prevName, value: String(board.previous.failures) },
          { label: 'média por dia', value: avg === null ? '—' : avg.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) },
          { label: 'pior dia', value: worst ? `${shortDay(worst.date)} · ${worst.failures}` : '—', tone: worst ? 'warn' : undefined },
        ]}
      />
    </>
  );
}

function WoBack({ data }: { data: R1Metrics }) {
  const rework = data.internalRework.rate;
  return (
    <>
      <KpiAi>
        {data.workOrdersReleased} OS liberadas
        {data.averageDowntimeMinutes !== null ? `, com indisponibilidade média de ${formatMinutes(data.averageDowntimeMinutes)} nas OS que pararam o carro` : ''}
        {rework !== null ? ` e retrabalho de ${(rework * 100).toFixed(0)}%` : ''}.
      </KpiAi>
      <BackRows
        rows={[
          { label: 'indisponibilidade média', value: data.averageDowntimeMinutes === null ? '—' : formatMinutes(data.averageDowntimeMinutes) },
          { label: 'retrabalho interno', value: `${data.internalRework.rejections} de ${data.internalRework.inspections}`, tone: (rework ?? 0) > 0.1 ? 'warn' : undefined },
          { label: 'resolvido em campo', value: data.fieldResolution.rate === null ? '—' : `${(data.fieldResolution.rate * 100).toFixed(0)}%` },
        ]}
      />
    </>
  );
}

function FleetBack({ board, prevName }: { board: MetricsBoard; prevName: string }) {
  const f = board.totals.fleet;
  const worst = extreme(filled(board), (d) => d.fleet.pct, false);
  const pp = ppChange(f.pct, board.previous.fleet.pct);
  return (
    <>
      <KpiAi>
        {formatNumber(f.covered)} de {formatNumber(f.programmed ?? 0)} tabelas cobertas
        {pp ? `, ${pp} contra ${prevName}` : ''}
        {worst ? `; pior dia ${shortDay(worst.date)}, com ${fmtPct(worst.fleet.pct)}` : ''}.
      </KpiAi>
      <BackRows
        rows={[
          { label: prevName, value: fmtPct(board.previous.fleet.pct) },
          { label: 'pior dia', value: worst ? `${shortDay(worst.date)} · ${fmtPct(worst.fleet.pct)}` : '—', tone: worst ? 'warn' : undefined },
          { label: 'tabelas sem carro', value: f.programmed === null ? '—' : formatNumber(Math.max(0, f.programmed - f.covered)) },
        ]}
      />
    </>
  );
}

function TripsBack({ board, prevName }: { board: MetricsBoard; prevName: string }) {
  const t = board.totals.trips;
  const worst = extreme(filled(board), (d) => (d.trips.lost > 0 ? d.trips.lost : null));
  const pp = ppChange(t.pct, board.previous.trips.pct);
  return (
    <>
      <KpiAi>
        {formatNumber(t.lost)} viagens perdidas de {formatNumber(t.planned)} programadas
        {pp ? `, ${pp} contra ${prevName}` : ''}
        {worst ? `; pior dia ${shortDay(worst.date)}, com ${formatNumber(worst.trips.lost)} perdidas` : ''}.
      </KpiAi>
      <BackRows
        rows={[
          { label: prevName, value: fmtPct(board.previous.trips.pct) },
          { label: 'pior dia', value: worst ? `${shortDay(worst.date)} · ${formatNumber(worst.trips.lost)} perdidas` : '—', tone: worst ? 'warn' : undefined },
          { label: 'viagens perdidas', value: formatNumber(t.lost) },
        ]}
      />
    </>
  );
}

function LostBack({ board }: { board: MetricsBoard }) {
  const top = board.worstLines.slice(0, 3);
  const topLost = top.reduce((a, l) => a + l.lost, 0);
  const share = board.totals.trips.lost ? Math.round((topLost / board.totals.trips.lost) * 100) : null;
  return (
    <>
      <KpiAi>
        {top.length === 0
          ? 'Nenhuma viagem perdida no mês.'
          : `As ${top.length} linhas que mais perderam concentram ${share ?? 0}% das viagens perdidas do mês.`}
      </KpiAi>
      <BackRows
        rows={top.map((l) => ({
          label: `linha ${l.line}`,
          value: `${formatNumber(l.lost)}${l.pct !== null ? ` · ${fmtPct(l.pct)}` : ''}`,
          tone: 'warn' as const,
        }))}
      />
    </>
  );
}

function VehiclesBack({ board }: { board: MetricsBoard }) {
  const f = board.totals.fleet;
  const days = filled(board).filter((d) => d.fleet.vehicles > 0);
  const best = extreme(days, (d) => d.fleet.vehicles);
  const avg = days.length ? Math.round(days.reduce((a, d) => a + d.fleet.vehicles, 0) / days.length) : null;
  const cov = f.scheduled ? Math.round((f.vehicles / f.scheduled) * 100) : null;
  return (
    <>
      <KpiAi>
        {formatNumber(f.vehicles)} carros operaram no dia de pico{best ? ` (${shortDay(best.date)})` : ''}
        {cov !== null ? `, ${cov}% dos ${formatNumber(f.scheduled)} escalados` : ''}
        {avg !== null ? `; média de ${formatNumber(avg)} por dia` : ''}.
      </KpiAi>
      <BackRows
        rows={[
          { label: 'escalados', value: formatNumber(f.scheduled) },
          { label: 'média por dia', value: avg === null ? '—' : formatNumber(avg) },
          { label: 'dia de pico', value: best ? `${shortDay(best.date)} · ${formatNumber(best.fleet.vehicles)} carros` : '—' },
        ]}
      />
    </>
  );
}

function ConsumptionKpi({
  energy,
  data,
  month,
}: {
  energy: 'diesel' | 'ebus';
  data: BoardConsumption | null;
  month: ReferenceMonth;
}) {
  const diesel = energy === 'diesel';
  const { from, to } = monthDays(month);
  // A tecnologia vai explícita: sem ela, Consumo abre na última salva na conta, que pode não ser esta.
  const href = `/consumo?de=${from}&ate=${to}&energia=${diesel ? 'diesel' : 'energia'}`;
  const unit = diesel ? 'km/l' : 'kWh/km';
  const off = data ? data.high + data.watch : 0;
  const pct = data ? pctChange(data.ratio, data.previousRatio) : null;
  return (
    <FlipKpi
      label={diesel ? 'Frota diesel' : 'Frota elétrica'}
      icon={diesel ? <Fuel size={13} aria-hidden /> : <Zap size={13} aria-hidden />}
      backTo={href}
      backLabel="Abrir carro a carro"
      back={
        data && data.ratio !== null ? (
          <>
            <KpiAi>
              {fmtRatio(data.ratio)} {unit}
              {pct ? `, ${pct} contra o mês anterior` : ''}; {off} de {data.vehicles} carros fogem do
              grupo.
            </KpiAi>
            <BackRows
              rows={[
                { label: 'mês anterior', value: data.previousRatio === null ? '—' : `${fmtRatio(data.previousRatio)} ${unit}` },
                { label: 'acima do grupo', value: String(data.high), tone: data.high > 0 ? 'warn' : undefined },
                { label: 'em atenção', value: String(data.watch) },
              ]}
            />
          </>
        ) : undefined
      }
    >
      {data && data.ratio !== null ? (
        <>
          <strong className="tp-kpi__value">
            {fmtRatio(data.ratio)} <small className="tp-kpi__of">{unit}</small>
          </strong>
          <Delta
            current={data.ratio}
            previous={data.previousRatio}
            lowerIsBetter={!diesel}
            label="mês anterior"
          />
          <span className="tp-kpi__note">
            {data.vehicles} carros · {data.high} acima do grupo · {data.watch} em atenção ·{' '}
            <Link to={href} className="tp-kpi__link metrics-link">
              carro a carro <ArrowRight size={12} aria-hidden />
            </Link>
          </span>
        </>
      ) : (
        <>
          <strong className="tp-kpi__value">—</strong>
          <span className="tp-kpi__note tp-muted">sem dados de consumo no mês</span>
        </>
      )}
    </FlipKpi>
  );
}

const metricsQuery = (m: ReferenceMonth) => {
  const range = monthRange(m);
  return {
    queryKey: ['metrics', m.key] as const,
    queryFn: () =>
      api.get<R1Metrics>(
        `/metrics?from=${range.from.toISOString()}${range.to ? `&to=${range.to.toISOString()}` : ''}`,
      ),
  };
};

/**
 * Indicadores do R1 (RF-38/RF-39).
 *
 * O critério de saída do R1 no PRD é "MKBF publicado automaticamente". Nada
 * nesta tela é digitado em lugar nenhum: tudo emerge dos estados do processo.
 */
export function MetricsPage() {
  usePageHeader({
    eyebrow: 'Gestão',
    title: 'Indicadores',
    description:
      `O mês da frota em quatro temas: confiabilidade, operação, consumo e oficina — tudo lido das planilhas da ${brand.name} e do processo, ninguém digita.`,
    actions: <MonthControl />,
  });

  const [month, setMonth] = useReferenceMonth();
  const monthLabel = formatMonth(month);
  const { data, isPending, isError, isPlaceholderData, isFetching, refetch } = useQuery({
    ...metricsQuery(month),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const boardQ = useQuery({ ...boardQuery(month), placeholderData: keepPreviousData });
  const board = boardQ.data;
  const [openDay, setOpenDay] = useState<string | null>(null);
  const { user } = useAuth();
  const canEditTargets =
    user?.role === UserRole.ADMIN || user?.role === UserRole.PCM || user?.role === UserRole.GESTAO;
  const saveTarget = useMutation({
    meta: { success: 'Meta salva' },
    mutationFn: ({ key, input }: { key: BoardIndicator; input: IndicatorTargetInput }) =>
      api.put<IndicatorTarget>(`/metrics/targets/${key}`, input),
    onSuccess: (saved) => {
      // A meta vale para todos os meses: atualiza o que está em cache sem refazer o quadro.
      queryClient.setQueriesData<MetricsBoard>({ queryKey: ['metrics', 'board'] }, (old) =>
        old && 'targets' in old ? { ...old, targets: { ...old.targets, [saved.key]: saved } } : old,
      );
    },
  });

  // Pré-busca o mês anterior e depois o seguinte, um de cada vez: a seta do mês abre na hora. Mês fechado fica 5 min em cache.
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!data || isPlaceholderData) return;
    let chain = Promise.resolve();
    for (const dir of [-1, 1] as const) {
      const m = toMonth(month.year, month.month + dir);
      if (new Date(m.year, m.month, 1) <= new Date())
        chain = chain.then(() =>
          queryClient.prefetchQuery({
            ...metricsQuery(m),
            staleTime: m.isCurrent ? 30_000 : 5 * 60_000,
          }),
        );
    }
  }, [data, isPlaceholderData, month.year, month.month, queryClient]);
  const history = useQuery({
    queryKey: ['metrics', 'history'],
    queryFn: () => api.get<MetricHistoryPoint[]>('/metrics/history?months=12'),
  });
  // Filtros por coluna da tabela de causas, salvos na conta: a barra e o total seguem contando todas.
  const causeFilters = useTableFilters('indicadores.causas', data?.downtimeByCause ?? [], [
    { key: 'cause', kind: 'select', label: 'causa', get: (b) => DOWNTIME_CAUSE_LABELS[b.cause], all: 'Todas' },
    { key: 'minutes', kind: 'number', label: 'tempo em minutos', get: (b) => b.minutes, placeholder: '>60 min' },
    { key: 'share', kind: 'number', label: 'fatia em %', get: (b) => Number((b.share * 100).toFixed(1)), placeholder: '>10' },
  ]);

  if (isPending) return <PageSkeleton monthLabel={monthLabel} />;
  if (isError || !data)
    return (
      <section className="tp-card">
        <QueryError message="Não foi possível carregar os indicadores." onRetry={() => void refetch()} busy={isFetching} />
      </section>
    );
  // O quadro é mais pesado que o resto (12 meses de frota, viagens e quebras): enquanto não chega, os temas
  // que dependem dele ficam no esqueleto, com o loader da marca onde a espera é maior.
  const boardLoading = !board && boardQ.isPending;
  const boardFailed = !board && boardQ.isError;

  const prevName = board ? formatMonth(toMonth(month.year, month.month - 1)) : 'mês anterior';
  // Na frente dos cartões a comparação cabe numa linha: só o nome do mês ("vs novembro").
  const prevShort = board ? previousMonthName(month) : 'mês anterior';
  // As mesmas médias do verso (dias com leitura), para a segunda linha da frente.
  const kmDays = board ? filled(board).filter((d) => d.km > 0).length : 0;
  const kmPerDay = board && kmDays ? Math.round(kmAllOf(board.totals) / kmDays) : null;
  const boardDays = board ? counted(board).length : 0;
  // A conta do MKBF terminou antes do fim do mês pedido: diz até que dia e qual fonte parou.
  const mkbfCut = data.mkbf.through ? `${data.mkbf.through.by === 'fichas' ? 'fichas de quebra' : 'dados'} até ${shortDay(data.mkbf.through.day)}` : null;
  const failuresPerDay = board && boardDays ? board.totals.failures / boardDays : null;
  const failuresPair = board ? perDayPair(board, 'failures') : null;
  // O mês inteiro vem depois do último dia com km e fichas de quebra: não há quebra contada, e "0" seria falso.
  const noBreakdownData = !!data.mkbf.through?.beforePeriod;
  const pct = (v: number | null) =>
    v === null
      ? '—'
      : `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const boardHistory = (
    pick: (h: MetricsBoard['history'][number]) => number | null,
    percent: boolean,
  ): MetricHistoryPoint[] =>
    (board?.history ?? []).map((h) => ({
      month: `${h.month}-01T12:00:00`,
      values: {
        [MetricKey.MKBF]: percent ? (pick(h) === null ? null : (pick(h) as number) / 100) : pick(h),
      } as MetricHistoryPoint['values'],
    }));

  return (
    <RefreshVeil
      active={isPlaceholderData || (boardQ.isPlaceholderData && Boolean(board))}
      label={`Calculando ${monthLabel}`}
    >
      {board && (
        <MonthReading
          insights={board.insights}
          month={board.month}
          source={board.readingSource}
          summary={board.readingSummary}
          generatedAt={board.readingGeneratedAt}
          onOpenDay={setOpenDay}
        />
      )}
      {boardLoading && (
        <SectionSkeleton
          title={`Leitura do mês · ${brand.ia}`}
          heading={READING_HEADING}
          hint={HINTS.reading}
          loader={`Lendo ${monthLabel}`}
        />
      )}
      {boardFailed && (
        <section className="tp-card">
          <QueryError
            message="Não foi possível montar o quadro diário e a leitura do mês."
            onRetry={() => void boardQ.refetch()}
            busy={boardQ.isFetching}
          />
        </section>
      )}

      <CollapsibleCard
        id="indicadores.reliability"
        className="tp-card"
        label="Confiabilidade"
        head={
          <div>
            <h3>Confiabilidade</h3>
            <span className="chart__hint">
              {monthLabel}
              {month.isCurrent ? ' (até agora)' : ''} · {HINTS.reliability}
            </span>
          </div>
        }
      >
        <div className="tp-kpi-row">
          <FlipKpi
            className="tp-kpi--good"
            label="MKBF"
            back={board ? <MkbfBack board={board} prevName={prevName} /> : undefined}
          >
            <strong className="tp-kpi__value">
              {data.mkbf.mkbf === null ? '—' : `${formatNumber(data.mkbf.mkbf)} km`}
            </strong>
            {board && <Delta current={board.totals.mkbf} previous={board.previous.mkbf} label={prevShort} />}
            {data.mkbf.mkbf !== null && (
              <span className="tp-kpi__note">
                {formatNumber(data.mkbf.kmTraveled)} km ÷ {formatNumber(data.mkbf.unscheduledReturns)} quebras
                {mkbfCut ? ` · ${mkbfCut}` : ''}
              </span>
            )}
            {noBreakdownData && <span className="tp-kpi__note">{mkbfCut}</span>}
          </FlipKpi>
          <FlipKpi label="Km rodados" back={board ? <KmBack board={board} prevName={prevName} /> : undefined}>
            <strong className="tp-kpi__value">{formatNumber(data.mkbf.kmReceived ?? data.mkbf.kmTraveled)}</strong>
            {board && (
              <span className="tp-kpi__note">
                {formatNumber(kmAllOf(board.previous))} em {prevShort}
              </span>
            )}
            {kmPerDay !== null && <span className="tp-kpi__note">média de {formatNumber(kmPerDay)} km por dia</span>}
          </FlipKpi>
          <FlipKpi label="Quebras" back={board ? <FailuresBack board={board} prevName={prevName} /> : undefined}>
            <strong className="tp-kpi__value">{noBreakdownData ? '—' : data.mkbf.unscheduledReturns}</strong>
            {noBreakdownData ? (
              <span className="tp-kpi__note">{mkbfCut}</span>
            ) : board && failuresPair ? (
              <Delta
                current={failuresPair.partial ? failuresPair.current : board.totals.failures}
                previous={failuresPair.partial ? failuresPair.previous : board.previous.failures}
                lowerIsBetter
                perDay={failuresPair.partial}
                label={prevShort}
              />
            ) : (
              <span className="tp-kpi__note">retornos não programados</span>
            )}
            {failuresPerDay !== null && !noBreakdownData && (
              <span className="tp-kpi__note">
                média de {failuresPerDay.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} por dia
                {mkbfCut ? ` · ${mkbfCut}` : ''}
              </span>
            )}
          </FlipKpi>
          <FlipKpi label="OS liberadas" back={<WoBack data={data} />}>
            <strong className="tp-kpi__value">{data.workOrdersReleased}</strong>
            <span className="tp-kpi__note">
              {data.averageDowntimeMinutes === null
                ? 'no mês'
                : `indisponibilidade média de ${formatMinutes(data.averageDowntimeMinutes)}`}
            </span>
          </FlipKpi>
        </div>

        {data.mkbf.mkbf === null && (
          <p className="tp-muted">
            Sem retorno não programado no período — a divisão não teria significado, então o
            indicador fica em branco em vez de mostrar um número enganoso.
          </p>
        )}
      </CollapsibleCard>

      {boardLoading && (
        <SectionSkeleton
          title="Operação"
          hint={HINTS.operation}
        />
      )}
      {boardLoading && (
        <SectionSkeleton
          title="Consumo"
          hint={HINTS.consumption}
          kpis={2}
          two
        />
      )}
      {boardLoading && (
        <SectionSkeleton
          title="Acompanhamento diário"
          hint={`${HINTS.board}${canEditTargets ? ' · meta e responsável se editam na própria célula' : ''}`}
          loader="Montando o quadro"
        />
      )}
      {board && (
        <CollapsibleCard
          id="indicadores.operation"
          className="tp-card"
          label="Operação"
          head={
            <div>
              <h3>Operação</h3>
              <span className="chart__hint">
                {HINTS.operation}
              </span>
            </div>
          }
        >
          <div className="tp-kpi-row">
            <FlipKpi label="Cumprimento de frota" back={<FleetBack board={board} prevName={prevName} />}>
              <strong className="tp-kpi__value">{pct(board.totals.fleet.pct)}</strong>
              <Delta
                current={board.totals.fleet.pct}
                previous={board.previous.fleet.pct}
                label={prevShort}
              />
              <span className="tp-kpi__note">
                {formatNumber(board.totals.fleet.covered)} de{' '}
                {formatNumber(board.totals.fleet.programmed ?? 0)} tabelas
              </span>
            </FlipKpi>
            <FlipKpi label="Cumprimento de viagens" back={<TripsBack board={board} prevName={prevName} />}>
              <strong className="tp-kpi__value">{pct(board.totals.trips.pct)}</strong>
              <Delta
                current={board.totals.trips.pct}
                previous={board.previous.trips.pct}
                label={prevShort}
              />
              <span className="tp-kpi__note">
                {formatNumber(board.totals.trips.planned - board.totals.trips.lost)} de{' '}
                {formatNumber(board.totals.trips.planned)} viagens
              </span>
            </FlipKpi>
            <FlipKpi label="Viagens perdidas" back={<LostBack board={board} />}>
              <strong className="tp-kpi__value">{formatNumber(board.totals.trips.lost)}</strong>
              <Delta
                current={board.totals.trips.lost}
                previous={board.previous.trips.lost}
                lowerIsBetter
                label={prevShort}
              />
              <span className="tp-kpi__note">
                {board.worstLines[0]
                  ? `linha ${board.worstLines[0].line} perdeu mais: ${formatNumber(board.worstLines[0].lost)}`
                  : 'nenhuma linha perdeu viagem'}
              </span>
            </FlipKpi>
            <FlipKpi label="Carros em operação" back={<VehiclesBack board={board} />}>
              <strong className="tp-kpi__value">{formatNumber(board.totals.fleet.vehicles)}</strong>
              <span className="tp-kpi__note">no dia de maior operação</span>
              <span className="tp-kpi__note">
                {formatNumber(board.totals.fleet.scheduled)} escalados
              </span>
            </FlipKpi>
          </div>
        </CollapsibleCard>
      )}

      {board && (
        <CollapsibleCard
          id="indicadores.consumption"
          className="tp-card"
          label="Consumo"
          head={
            <div>
              <h3>Consumo</h3>
              <span className="chart__hint">
                {HINTS.consumption}
              </span>
            </div>
          }
        >
          <div className="tp-kpi-row tp-kpi-row--2">
            <ConsumptionKpi energy="diesel" data={board.consumption.diesel} month={month} />
            <ConsumptionKpi energy="ebus" data={board.consumption.ebus} month={month} />
          </div>
        </CollapsibleCard>
      )}

      {board && (
        <CollapsibleCard
          id="indicadores.board"
          className="tp-card"
          label="Acompanhamento diário"
          head={
            <div>
              <h3>Acompanhamento diário</h3>
              <span className="chart__hint">
                {HINTS.board}
                {canEditTargets ? ' · meta e responsável se editam na própria célula' : ''}
              </span>
            </div>
          }
        >
          <IndicatorBoard
            board={board}
            canEdit={canEditTargets}
            onOpenDay={setOpenDay}
            onSaveTarget={(key, input) => saveTarget.mutateAsync({ key, input })}
            onShiftMonth={(dir) => setMonth(toMonth(month.year, month.month + dir))}
            canGoForward={!month.isCurrent}
          />
        </CollapsibleCard>
      )}

      <CollapsibleCard
        id="indicadores.office"
        className="tp-card"
        label="Oficina"
        head={
          <div>
            <h3>Oficina</h3>
            <span className="chart__hint">
              indisponibilidade, triagem, resolução em campo, retrabalho e alinhamento de código —
              derivados do processo nas OS
            </span>
          </div>
        }
      >
        <div className="metrics-office">
          <section className="metrics-office__block">
            <div className="tp-card__head">
              <div>
                <h3>Indisponibilidade por causa</h3>
                <span className="chart__hint">onde o relógio das OS de {monthLabel} ficou</span>
              </div>
              <FilterTools filters={causeFilters} />
            </div>
            {data.downtimeByCause.length === 0 ? (
              <p className="tp-muted">Nenhum tempo de indisponibilidade registrado no período.</p>
            ) : (
              <>
                <div className="tp-bar">
                  {data.downtimeByCause.map((b) => (
                    <div
                      key={b.cause}
                      className={`tp-bar__seg cause-${b.cause.toLowerCase()}`}
                      style={{ width: `${b.share * 100}%` }}
                      title={`${DOWNTIME_CAUSE_LABELS[b.cause]}: ${formatMinutes(b.minutes)}`}
                    />
                  ))}
                </div>
                <div className="tp-table-wrap metrics-office__causes">
                  <table className="tp-table tp-table--filters">
                    <thead>
                      <tr>
                        <th>Causa</th>
                        <th className="is-num">Tempo</th>
                        <th className="is-num">Fatia</th>
                      </tr>
                      <FilterRow filters={causeFilters} />
                    </thead>
                    <tbody>
                      <FilterEmpty filters={causeFilters} colSpan={3}>Nenhuma causa com esses filtros.</FilterEmpty>
                      {causeFilters.rows.map((b) => (
                        <tr key={b.cause}>
                          <td>
                            <i className={`tp-swatch cause-${b.cause.toLowerCase()}`} />{' '}
                            {DOWNTIME_CAUSE_LABELS[b.cause]}
                          </td>
                          <td className="is-num">{formatMinutes(b.minutes)}</td>
                          <td className="is-num">{(b.share * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%</td>
                        </tr>
                      ))}
                      <tr>
                        <td className="is-strong">Total</td>
                        <td className="is-num is-strong">
                          {formatMinutes(data.totalDowntimeMinutes)}
                        </td>
                        <td className="is-num">100%</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p className="tp-muted">
                  A meta é reduzir a fatia de fila e de material a cada trimestre. É esta tabela
                  que mede isso.
                </p>
              </>
            )}
          </section>

          <section className="metrics-office__block">
            <h3>SLA de triagem</h3>
            <p className="tp-muted">
              {`Do registro do evento até a decisão do PCM. Os valores-alvo ainda serão pactuados com a ${brand.name}; por ora, só se mede.`}
            </p>
            <KpiRow label="SLA de triagem">
              <Kpi name="Triagens" value={data.triageSla.count} reading="decididas pelo PCM no mês" />
              <Kpi
                name="Mediana"
                value={data.triageSla.medianSeconds === null ? null : formatDuration(data.triageSla.medianSeconds)}
                reading="metade em até esse tempo"
              />
              <Kpi
                name="p90"
                value={data.triageSla.p90Seconds === null ? null : formatDuration(data.triageSla.p90Seconds)}
                reading="9 em cada 10 em até esse tempo"
              />
            </KpiRow>
          </section>

          <section className="metrics-office__block">
            <h3>Resolução em campo e retrabalho</h3>
            <KpiRow label="Resolução em campo e retrabalho">
              <Kpi
                name="Resolvido em campo"
                {...share(data.fieldResolution.rate)}
                reading={data.fieldResolution.rate === null ? undefined : `${data.fieldResolution.resolvedInField} de ${data.fieldResolution.total} socorros`}
              />
              <Kpi
                name="Retrabalho interno"
                {...share(data.internalRework.rate)}
                tone={(data.internalRework.rate ?? 0) > 0.1 ? 'warn' : 'neutral'}
                reading={data.internalRework.rate === null ? undefined : `${data.internalRework.rejections} de ${data.internalRework.inspections} inspeções`}
                readingExtra=" reprovadas"
              />
              <Kpi
                name="Aderência à preventiva"
                {...share(data.adherence.preventive.rate)}
                reading={
                  data.adherence.preventive.due === 0
                    ? 'nenhuma parada venceu no mês'
                    : `${data.adherence.preventive.onTime} de ${data.adherence.preventive.due} paradas no prazo`
                }
              />
              <Kpi
                name="Adoção do processo"
                {...share(data.adherence.adoption.rate)}
                reading={data.adherence.adoption.rate === null ? undefined : `${data.adherence.adoption.complete} de ${data.adherence.adoption.released} OS completas`}
                readingExtra=" (inspeção e limpeza)"
              />
              <Kpi
                name="Indisponibilidade média"
                value={data.averageDowntimeMinutes === null ? null : formatMinutes(data.averageDowntimeMinutes)}
                reading="por OS que parou o carro"
              />
            </KpiRow>
          </section>

          <section className="metrics-office__block">
            <h3>Alinhamento origem × diagnóstico</h3>
            <p className="tp-muted">
              O código decidido no registro se sustenta frente ao que a manutenção constata?
              Compara, por evento com constatação, o Sistema e o Subsistema completo (padrão de
              codificação, seção 8.2).
            </p>
            {data.codeAlignment.compared === 0 ? (
              <p className="tp-table__empty">
                Sem dados para comparar em {monthLabel}: nenhum evento do mês tem constatação da
                oficina.
              </p>
            ) : (
              <KpiRow label="Alinhamento origem × diagnóstico">
                <Kpi name="Comparados" value={data.codeAlignment.compared} reading="eventos com constatação da oficina" />
                <Kpi
                  name="Sistema confere"
                  {...share(data.codeAlignment.systemRate)}
                  tone={(data.codeAlignment.systemRate ?? 1) < 0.8 ? 'warn' : 'neutral'}
                  reading={data.codeAlignment.systemRate === null ? undefined : `${data.codeAlignment.systemMatch} de ${data.codeAlignment.compared} eventos`}
                />
                <Kpi
                  name="Subsistema confere"
                  {...share(data.codeAlignment.fullRate)}
                  reading={data.codeAlignment.fullRate === null ? undefined : `${data.codeAlignment.fullMatch} de ${data.codeAlignment.compared} eventos`}
                />
              </KpiRow>
            )}
          </section>
        </div>
      </CollapsibleCard>

      <ResponseTimesCard month={month} />

      <CollapsibleCard
        id="indicadores.history"
        className="tp-card"
        label="Histórico mensal"
        head={
          <div>
            <h3>Histórico mensal</h3>
            <span className="chart__hint">
              fechamento gravado toda madrugada; o mês atual é recalculado ao abrir
            </span>
          </div>
        }
      >
        {history.isPending ? (
          <BrandLoader size={44} label="Carregando histórico" />
        ) : (
          <div className="metrics-history">
            <MetricHistoryChart
              data={history.data ?? []}
              metric={MetricKey.MKBF}
              title={METRIC_KEY_LABELS.MKBF}
              color="var(--chart-1)"
            />
            {board && (
              <MetricHistoryChart
                data={boardHistory((h) => h.fleetPct, true)}
                metric={MetricKey.MKBF}
                title="Cumprimento de frota"
                color="var(--chart-2)"
                percent
              />
            )}
            {board && (
              <MetricHistoryChart
                data={boardHistory((h) => h.tripsPct, true)}
                metric={MetricKey.MKBF}
                title="Cumprimento de viagens"
                color="var(--chart-3)"
                percent
              />
            )}
            {board && (
              <MetricHistoryChart
                data={boardHistory((h) => h.failures, false)}
                metric={MetricKey.MKBF}
                title="Quebras (fichas A/S/T)"
                color="var(--color-text-secondary)"
              />
            )}
            <MetricHistoryChart
              data={history.data ?? []}
              metric={MetricKey.FLEET_AVAILABILITY}
              title={METRIC_KEY_LABELS.FLEET_AVAILABILITY}
              color="var(--chart-4)"
              percent
            />
            <MetricHistoryChart
              data={history.data ?? []}
              metric={MetricKey.FIELD_RESOLUTION}
              title={METRIC_KEY_LABELS.FIELD_RESOLUTION}
              color="var(--chart-3)"
              percent
            />
            <MetricHistoryChart
              data={history.data ?? []}
              metric={MetricKey.INTERNAL_REWORK}
              title={METRIC_KEY_LABELS.INTERNAL_REWORK}
              color="var(--color-text-secondary)"
              percent
            />
            <MetricHistoryChart
              data={history.data ?? []}
              metric={MetricKey.PREVENTIVE_ADHERENCE}
              title={METRIC_KEY_LABELS.PREVENTIVE_ADHERENCE}
              color="var(--chart-2)"
              percent
            />
            <MetricHistoryChart
              data={history.data ?? []}
              metric={MetricKey.ADOPTION}
              title={METRIC_KEY_LABELS.ADOPTION}
              color="var(--chart-6)"
              percent
            />
          </div>
        )}
      </CollapsibleCard>
      <BoardDayDrawer date={openDay} onClose={() => setOpenDay(null)} />
    </RefreshVeil>
  );
}

// O mês de referência (?mes=AAAA-MM) mora em lib/month e o controle em
// components/ui/month-nav: são os mesmos da tela de Consumo.
