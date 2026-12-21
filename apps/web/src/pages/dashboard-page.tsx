import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, Database, Minus, RefreshCw, Repeat2, Undo2 } from 'lucide-react';
import {
  EVENT_STATUS_LABELS,
  type VehicleStatus,
  type DashboardData,
  type DashboardRecentEvents,
} from '@app/shared';
import { VEHICLE_STATE_FAMILY } from '@app/design-kit';
import { ApiError, api } from '@/lib/api-client';
import { formatDateTime, formatNumber } from '@/lib/format';
import { formatDelta, formatHours } from '@/lib/figures';
import { useI18n } from '@/i18n/i18n.context';
import { usePageHeader } from '@/components/shell/page-header.context';
import { InfoTip } from '@/components/ui/info-tip';
import { type Family } from '@/components/fleet/fleet-legend.utils';
import { NoticeBoard, TickerSwitch } from '@/components/dashboard/notice-board';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { SortableCards } from '@/components/ui/sortable-cards';
import { IndicatorsSection } from '@/components/dashboard/indicators';
import { DayReading } from '@/components/dashboard/day-reading';
import { FleetNow } from '@/components/dashboard/fleet-now';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { DashboardSkeleton } from '@/components/dashboard/dashboard-skeleton';
import { LiveBadge } from '@/components/ui/live-badge';
import { KpiAi } from '@/components/ui/flip-kpi';
import { monthName, rangeLabel, todayIso } from '@/lib/period';
import { RingGauge, Sparkline } from '@/components/charts/charts';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { BreakdownRiskCard } from '@/components/dashboard/breakdown-risk-card';

/**
 * Dashboard — a tela que abre depois do login.
 *
 * É um centro de comando, não um relatório: o painel de cima responde em três
 * segundos "quantos carros tenho, onde estão os que faltam e o que está preso";
 * o resto da tela explica o porquê com a frota carro a carro e as tendências.
 *
 * Meta de disponibilidade: ARBITRADO em 85% até o PCM fixar o valor (RF-38 fala
 * em meta sem numerá-la). Vale para a cor do anel e para a marca no arco. É a meta
 * própria do "Em operação agora" (contagem do instante); a Disponibilidade operacional
 * dos Indicadores usa a meta que vem da API (ver components/dashboard/availability-goal.ts).
 */
const AVAILABILITY_TARGET = 85;

type StageKey = 'triage' | 'field' | 'queue' | 'shop' | 'part' | 'cleaning' | 'release' | 'out';

/**
 * Etapas do fluxo da garagem, na ordem em que um carro as atravessa. O Bacalhau
 * fica por último porque não é etapa do trilho: é um desvio da Oficina, por onde
 * só passa o carro que ficou sem peça (com peça de pronta entrega no almoxarifado,
 * ele vai da Oficina direto para a Limpeza).
 */
const STAGES: { key: StageKey; statuses: VehicleStatus[]; family: Family; to: string; branch?: boolean; aside?: boolean }[] = [
  { key: 'triage', statuses: ['AWAITING_TRIAGE'], family: 'waiting', to: '/triagem' },
  { key: 'field', statuses: ['FIELD_SERVICE'], family: 'waiting', to: '/socorro' },
  { key: 'queue', statuses: ['AWAITING_MAINTENANCE'], family: 'waiting', to: '/fila?aba=garagem' },
  { key: 'shop', statuses: ['IN_MAINTENANCE'], family: 'working', to: '/os?status=IN_PROGRESS' },
  { key: 'cleaning', statuses: ['IN_INSPECTION', 'IN_CLEANING'], family: 'working', to: '/limpeza' },
  {
    key: 'release',
    statuses: ['IN_INSPECTION', 'IN_CLEANING'],
    family: 'working',
    to: '/os?status=RELEASING',
  },
  { key: 'part', statuses: ['AWAITING_PART'], family: 'stopped', to: '/estoque', branch: true },
  // Parado fora do fluxo (sem OS andando): fica ao lado do trilho, só quando há carro, para o fluxo fechar com o anel.
  { key: 'out', statuses: ['OUT_OF_SERVICE'], family: 'stopped', to: '/frota', aside: true },
];
const RAIL_STAGES = STAGES.filter((s) => !s.branch && !s.aside).length;

/**
 * Os carros por etapa. O Bacalhau da Garagem / Fila já vem aplicado pela API: o carro com serviço
 * parado por material sai da etapa do status e conta em AWAITING_PART (`bacalhauFrom` só diz de onde
 * ele saiu e não deve ser subtraído de novo).
 */
function flowStatus(fleet: DashboardData['fleet']): Record<VehicleStatus, number> {
  return { ...fleet.byStatus };
}

/** "17/11" de um dia ISO. */
const fmtDayIso = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

export function DashboardPage() {
  const { t } = useI18n();

  usePageHeader({
    eyebrow: t.dash.eyebrow,
    title: t.dash.title,
    description: t.dash.subtitle,
    actions: <TickerSwitch />,
  });

  // A foto da garagem: o "agora" não tem período. (days=30 só alimenta campos da API que a tela não usa mais.)
  const {
    data: fresh,
    isError,
    error,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ['dashboard', 'now'],
    queryFn: () => api.get<DashboardData>('/dashboard?days=30&months=12'),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
  // Último dado bom no cache: se a atualização falhar, o painel anterior continua na tela com o aviso.
  const queryClient = useQueryClient();
  const data =
    fresh ??
    queryClient
      .getQueriesData<DashboardData>({ queryKey: ['dashboard', 'now'] })
      .map(([, d]) => d)
      .find((d): d is DashboardData => Boolean(d));

  // Sem dado nenhum: erro com o motivo e um botão para tentar de novo. Com dado
  // na tela, uma atualização que falhou não apaga o painel — só avisa.
  const errorBlock = !data && isError ? (
      <div className="tp-alert tp-alert--danger dash-error" role="alert">
        <span>
          {t.dash.error} {describeError(error, t)}
        </span>
        <button
          type="button"
          className="tp-btn tp-btn--secondary tp-btn--sm"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          <RefreshCw size={14} className={isFetching ? 'is-spinning' : undefined} /> {t.dash.retry}
        </button>
      </div>
  ) : null;

  const staleNotice = isError ? (
    <div className="tp-alert tp-alert--warning dash-error" role="status">
      <span>
        {t.dash.staleError} {describeError(error, t)}
      </span>
      <button
        type="button"
        className="tp-btn tp-btn--secondary tp-btn--sm"
        onClick={() => void refetch()}
        disabled={isFetching}
      >
        <RefreshCw size={14} className={isFetching ? 'is-spinning' : undefined} /> {t.dash.retry}
      </button>
    </div>
  ) : null;

  const availabilityPct = Math.round((data?.fleet.availabilityRate ?? 0) * 1000) / 10;
  const availabilityTone: Tone =
    availabilityPct >= AVAILABILITY_TARGET
      ? 'good'
      : availabilityPct >= AVAILABILITY_TARGET - 10
        ? 'warn'
        : 'danger';
  // MKBF do mês contra o mês anterior fechado, em %.
  const monthPct =
    data && data.mkbf.previousMonth.mkbf && data.mkbf.month.mkbf
      ? Math.round(((data.mkbf.month.mkbf - data.mkbf.previousMonth.mkbf) / data.mkbf.previousMonth.mkbf) * 1000) / 10
      : null;
  const monthLabel = (m: string) => monthName(Number(m.slice(5, 7)) - 1);
  // Fila e oficina do cartão "Na fila" saem da mesma conta do fluxo da garagem (o carro parado por peça
  // conta no Bacalhau, não na etapa do status): os dois nunca discordam na mesma tela.
  const flow = data ? flowStatus(data.fleet) : null;
  const queueWaiting = flow?.AWAITING_MAINTENANCE ?? 0;
  const queueInShop = flow?.IN_MAINTENANCE ?? 0;

  return (
    <div className="dash">
      {staleNotice}

      {/* ---- Seção 1 — Agora: a garagem neste instante. Sem período: é a foto de agora, e os
           números do dia são do dia mais recente com dados (a API recua e a tela diz). ---- */}
      <section className="dash-section dash-section--now" aria-labelledby="dash-now">
        <header className="dash-section__head">
          <div>
            <h2 id="dash-now">
              {t.dash.sections.now} <LiveBadge />
            </h2>
            <span className="dash-section__hint">{t.dash.sections.nowHint}</span>
          </div>
          {data && <DataThrough data={data} />}
        </header>
        <DayReading />
        <NoticeBoard />
        {!data ? (
          (errorBlock ?? <DashboardSkeleton />)
        ) : (
        <SortableCards
          prefKey="dash.order.now"
          items={[
            {
              key: 'flow',
              render: (grip) => (
                <CollapsibleCard
                  id="dash.flow"
                  grip={grip}
                  className="dash-hero dash-glass"
                  label={t.dash.title}
                  head={
                    <>
                      <div>
                        <h3>
                          {t.dash.flowTitle} <LiveBadge />
                        </h3>
                        <span className="chart__hint">{t.dash.flowHint}</span>
                      </div>
                      <ul className="dash-flow-legend" aria-label={t.dash.legendLabel}>
                        <li className="dash-flow-legend__item dash-flow-legend__item--waiting">
                          {t.dash.flowLegend.waiting}
                        </li>
                        <li className="dash-flow-legend__item dash-flow-legend__item--working">
                          {t.dash.flowLegend.working}
                        </li>
                        <li className="dash-flow-legend__item dash-flow-legend__item--stopped">
                          {t.dash.flowLegend.stopped}
                        </li>
                        <li className="dash-flow-legend__item dash-flow-legend__item--empty">
                          {t.dash.flowLegend.empty}
                        </li>
                      </ul>
                    </>
                  }
                >
                  <div className="dash-hero__grid">
                    <div className="dash-gauge">
                      <div className="dash-gauge__ring">
                        <RingGauge
                          value={availabilityPct}
                          target={AVAILABILITY_TARGET}
                          tone={availabilityTone}
                          label={t.dash.nowInOperation}
                        />
                        <div className="dash-gauge__center">
                          <strong className="dash-gauge__value">
                            {availabilityPct.toLocaleString('pt-BR')}
                            <small>%</small>
                          </strong>
                          <span className="dash-gauge__label">{t.dash.nowInOperation}</span>
                        </div>
                      </div>
                      <div className="dash-gauge__foot">
                        <span className="dash-gauge__ready">
                          <span>
                            <b>{data.fleet.available}</b> {t.dash.inOperationShort}
                            {data.fleet.total - data.fleet.available > 0 && (
                              <>
                                {' · '}
                                {/* O que está fora leva direto para A frota agora, onde cada carro diz o que falta. */}
                                <button
                                  type="button"
                                  className="dash-gauge__out"
                                  title={t.dash.outHint}
                                  onClick={() => document.querySelector('.fx-root')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                                >
                                  <b>{data.fleet.total - data.fleet.available}</b> {t.dash.outShort}
                                </button>
                              </>
                            )}
                          </span>
                          <InfoTip label={`${t.dash.whatIs} ${t.dash.nowInOperation}`} align="start">
                            <span className="tp-tip__title">{t.dash.nowInOperation}</span>
                            <span className="tp-tip__body">{t.dash.nowInOperationHelp}</span>
                          </InfoTip>
                        </span>
                        <span className="dash-gauge__meta">
                          <Delta
                            value={data.fleet.availabilityDelta}
                            suffix=" pp"
                            label={t.dash.vs7d}
                          />
                          <span className="dash-gauge__target">
                            {t.dash.target} {AVAILABILITY_TARGET}%
                          </span>
                        </span>
                      </div>
                    </div>
                    <div className="dash-flow-wrap">
                      <GarageFlow byStatus={flow ?? data.fleet.byStatus} cleaning={data.fleet.cleaning ?? 0} />
                      <StatusSummary byStatus={flow ?? data.fleet.byStatus} total={data.fleet.total} />
                    </div>
                  </div>
                </CollapsibleCard>
              ),
            },
            {
              key: 'kpis',
              render: (grip) => (
                <CollapsibleCard
                  id="dash.kpis"
                  grip={grip}
                  className="dash-kpis dash-glass"
                  label={t.dash.kpisTitle}
                  head={
                    <div>
                      <h3>
                        {t.dash.kpisTitle} <LiveBadge />
                      </h3>
                      <span className="chart__hint">{t.dash.kpisHint}</span>
                    </div>
                  }
                >
                  <div className="dash-kpis__grid">
                    <Kpi
                      label={t.dash.mkbfMonth}
                      hint={t.dash.mkbfMonthHint
                        .replace('{m}', monthLabel(data.mkbf.month.month))
                        .replace('{d}', fmtDayIso(data.mkbf.month.to))}
                      value={
                        data.mkbf.month.mkbf === null
                          ? '—'
                          : `${formatNumber(data.mkbf.month.mkbf)} km`
                      }
                      tone="neutral"
                      spark={data.mkbf.series.map((p) => p.mkbf)}
                      sparkColor="var(--chart-1)"
                      delta={monthPct}
                      deltaSuffix="%"
                      deltaLabel={t.dash.vsPrevMonth.replace('{m}', monthLabel(data.mkbf.previousMonth.month))}
                      note={
                        data.mkbf.month.mkbf === null
                          ? t.dash.noReturns
                          : `${formatNumber(data.mkbf.month.kmTraveled)} km ÷ ${formatNumber(data.mkbf.month.unscheduledReturns)} ${t.dash.breakdowns}`
                      }
                      back={<MkbfBack data={data} />}
                      backTo="/indicadores"
                      backLabel={t.dash.back.openIndicators}
                    />
                    <Kpi
                      label={t.dash.inQueue}
                      hint={t.dash.inQueueHint}
                      value={String(queueWaiting)}
                      tone={queueWaiting > 3 ? 'warn' : 'neutral'}
                      line={`+ ${queueInShop} ${t.dash.inService}`}
                      note={
                        queueWaiting === 0
                          ? t.dash.back.emptyQueue
                          : data.queue.oldestWaitingHours !== null
                            ? `${t.dash.oldest} ${formatHours(data.queue.oldestWaitingHours)}`
                            : t.dash.back.noEntryTime
                      }
                      back={<QueueBack data={data} waiting={queueWaiting} inShop={queueInShop} />}
                      backTo="/fila?aba=garagem"
                      backLabel={t.dash.back.openQueue}
                    />
                    <Kpi
                      label={t.dash.openWo}
                      hint={t.dash.openWoHint}
                      value={String(data.workOrders.open)}
                      tone={data.workOrders.overdue > 0 ? 'pending' : 'neutral'}
                      line={
                        data.workOrders.overdue > 0
                          ? `${data.workOrders.overdue} ${plural(data.workOrders.overdue, t.dash.overdue)}`
                          : t.dash.back.noneOverdue
                      }
                      note={`${data.workOrders.releasedToday} ${plural(data.workOrders.releasedToday, t.dash.releasedToday)}`}
                      back={<WorkOrdersBack data={data} />}
                      backTo={
                        data.backs.workOrders.mostOverdue
                          ? `/os/${data.backs.workOrders.mostOverdue.id}`
                          : '/os'
                      }
                      backLabel={t.dash.back.openWo}
                    />
                  </div>
                </CollapsibleCard>
              ),
            },
            { key: 'recent', render: (grip) => <RecentNow grip={grip} /> },
            { key: 'fleet', render: (grip) => <FleetNow vehicles={data.vehicles} grip={grip} /> },
            { key: 'risk', render: (grip) => <BreakdownRiskCard grip={grip} /> },
          ]}
        />
        )}
      </section>

      {/* ---- Seção 2 — Indicadores por período: cada cartão com o seu. ---- */}
      <IndicatorsSection vehicles={data?.vehicles ?? []} />

      {data && (
        <p className="tp-muted dash-updated">
          {t.dash.updated} {formatDateTime(data.generatedAt)}
        </p>
      )}
    </div>
  );
}

/** Até quando a remessa do sistema legado chegou: o dia de referência dos números "do dia" desta seção. */
function DataThrough({ data }: { data: DashboardData }) {
  const { t } = useI18n();
  const day = data.dataThrough.km ?? data.dataThrough.failures;
  if (!day) return null;
  const behind = day < todayIso();
  return (
    <span className={`dash-through${behind ? ' is-behind' : ''}`} title={t.dash.sections.dataThroughHint}>
      <Database size={12} aria-hidden /> {t.dash.sections.dataThrough.replace('{d}', fmtDayIso(day))}
    </span>
  );
}

/**
 * Últimos eventos, na seção "Agora": as seis fichas mais recentes de hoje — ou
 * do dia mais recente com evento, quando hoje ainda não tem nenhum (a API
 * recua e a tela diz qual dia está mostrando).
 */
function RecentNow({ grip }: { grip?: ReactNode }) {
  const { t } = useI18n();
  const today = todayIso();
  const query = useQuery({
    queryKey: ['dashboard', 'recent-events', today, today],
    queryFn: () => api.get<DashboardRecentEvents>(`/dashboard/recent-events?from=${today}&to=${today}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const d = query.data;
  const rows = d?.events ?? [];
  return (
    <CollapsibleCard
      id="dash.recent"
      grip={grip}
      className="tp-card dash-glass dash-recent"
      headClassName="tp-card__head dash-recent__head"
      label={t.dash.recentEvents}
      head={
        <>
          <div>
            <h3>
              {t.dash.recentEvents}
            </h3>
            <span className="chart__hint">
              {d?.fellBack ? t.dash.recentFellBack.replace('{d}', rangeLabel(d.used.from, d.used.to)) : t.dash.recentHint}
            </span>
          </div>
          <Link to="/eventos" className="tp-btn tp-btn--ghost tp-btn--sm">
            {t.dash.seeAll}
          </Link>
        </>
      }
    >
      {d ? (
        <RefreshVeil active={query.isPlaceholderData} delay={0}>
          {rows.length === 0 ? (
            <p className="tp-muted dash-recent__empty">{t.dash.noEvents}</p>
          ) : (
            <ul className="recent-now">
              {rows.map((e) => (
                <li key={e.id} className="recent-now__item">
                  <span className="recent-now__top">
                    <Link to={`/frota/${e.vehicleId}`} className="recent-now__car"><CarCode code={e.vehicleCode} /></Link>
                    <span className={`tp-badge tp-badge--status ${badgeFor(e.status)}`}>{EVENT_STATUS_LABELS[e.status]}</span>
                  </span>
                  <span className="recent-now__desc" title={e.catalog?.description ?? e.reportedDescription ?? e.code}>
                    {e.catalog?.description ?? e.reportedDescription ?? e.code}
                  </span>
                  <span className="recent-now__when tp-muted">
                    {e.lineCode ? `${t.dash.line} ${e.lineCode} · ` : ''}
                    {formatDateTime(e.reportedAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </RefreshVeil>
      ) : (
        <div className="recent-now" aria-busy="true">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="recent-now__item">
              <i className="skel skel--bar" style={{ width: '45%', height: 12 }} />
              <i className="skel skel--bar" style={{ width: '90%', height: 10 }} />
            </div>
          ))}
        </div>
      )}
    </CollapsibleCard>
  );
}

type Tone = 'good' | 'warn' | 'danger' | 'pending' | 'brand' | 'neutral';

function Delta({
  value,
  suffix = '',
  label,
}: {
  value: number | null | undefined;
  suffix?: string;
  label?: string;
}) {
  if (value === null || value === undefined) return null;
  const Icon = value === 0 ? Minus : value > 0 ? ArrowUpRight : ArrowDownRight;
  const tone = value === 0 ? 'neutral' : value > 0 ? 'good' : 'danger';
  return (
    <span className={`dash-kpi__delta dash-kpi__delta--${tone}`}>
      <Icon size={14} />
      {formatDelta(value, suffix)}
      {label && <em> {label}</em>}
    </span>
  );
}

function Kpi({
  label,
  hint,
  value,
  tone,
  delta,
  deltaSuffix = '',
  deltaLabel,
  line,
  note,
  spark,
  sparkColor,
  back,
  backTo,
  backLabel,
}: {
  label: string;
  hint?: string;
  value: string;
  tone: Tone;
  delta?: number | null;
  deltaSuffix?: string;
  deltaLabel?: string;
  /** Primeira linha abaixo do número, no lugar da variação, para o cartão que não tem variação. */
  line?: string;
  /** Segunda linha abaixo do número. */
  note?: string;
  spark?: (number | null)[];
  sparkColor?: string;
  /** Verso do cartão: o porquê do número. Com ele, o cartão vira ao clicar. */
  back?: ReactNode;
  /** Tela onde o assunto do verso se resolve, e o texto do atalho. */
  backTo?: string;
  backLabel?: string;
}) {
  const { t } = useI18n();
  const [flipped, setFlipped] = useState(false);
  const front = (
    <>
      <div className="dash-kpi__head">
        <span className="tp-kpi__label">{label}</span>
        <span className="dash-kpi__head-right">
          {hint && <span className="dash-kpi__hint">{hint}</span>}
          {back && (
            <span className="dash-kpi__flip" aria-hidden title={t.dash.back.flip}>
              <Repeat2 size={11} />
            </span>
          )}
        </span>
      </div>
      <div className="dash-kpi__body">
        <strong className="dash-kpi__value">{value}</strong>
        {spark && <Sparkline values={spark} color={sparkColor} />}
      </div>
      {/* Sempre duas linhas abaixo do número, nas mesmas alturas em todos os cartões da faixa. */}
      <span className="dash-kpi__line">
        {delta !== null && delta !== undefined ? <Delta value={delta} suffix={deltaSuffix} label={deltaLabel} /> : line}
      </span>
      <span className="tp-kpi__note dash-kpi__note">{note}</span>
    </>
  );
  if (!back) return <div className={`dash-kpi dash-kpi--${tone}`}>{front}</div>;

  // Virada em 3D: frente e verso ocupam a mesma célula, o cartão tem a altura
  // do maior dos dois e gira no eixo vertical. Clique em qualquer ponto vira;
  // links do verso não viram de volta.
  const toggle = () => setFlipped((f) => !f);
  return (
    <div className={`dash-kpi dash-kpi--${tone} dash-kpi--flip${flipped ? ' is-flipped' : ''}`}>
      <div className="dash-kpi__inner">
        <div
          className="dash-kpi__face dash-kpi__face--front"
          role="button"
          tabIndex={flipped ? -1 : 0}
          aria-hidden={flipped}
          aria-label={`${label}. ${t.dash.back.flip}`}
          onClick={toggle}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggle();
            }
          }}
        >
          {front}
        </div>
        <div className="dash-kpi__face dash-kpi__face--back" aria-hidden={!flipped}>
          <div className="dash-kpi__head">
            <span className="tp-kpi__label">{label}</span>
            <span className="dash-kpi__back-actions">
              {backTo && (
                <Link
                  to={backTo}
                  className="kpi-back__open"
                  title={backLabel}
                  aria-label={backLabel}
                  tabIndex={flipped ? 0 : -1}
                  onClick={(e) => e.stopPropagation()}
                >
                  <ArrowUpRight size={14} aria-hidden />
                </Link>
              )}
              <button
                type="button"
                className="dash-kpi__unflip"
                onClick={toggle}
                tabIndex={flipped ? 0 : -1}
                aria-label={t.dash.back.flipBack}
                title={t.dash.back.flipBack}
              >
                <Undo2 size={14} aria-hidden />
              </button>
            </span>
          </div>
          {back}
        </div>
      </div>
    </div>
  );
}

const plural = (n: number, text: string) => {
  const [one, many] = text.split('|');
  return n === 1 ? one : (many ?? one);
};

/** Uma linha do verso: rótulo à esquerda, valor à direita, barra opcional por baixo. */
function BackRow({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: 'danger' | 'pending' | 'warn' | 'neutral';
}) {
  return (
    <li className={`kpi-back__row${tone ? ` kpi-back__row--${tone}` : ''}`}>
      <span className="kpi-back__label">{label}</span>
      <span className="kpi-back__value">{value}</span>
    </li>
  );
}

function MkbfBack({ data }: { data: DashboardData }) {
  const { t } = useI18n();
  const carLabel = useCarLabel();
  const b = data.backs.mkbf;
  const cur = data.mkbf.month;
  const prev = data.mkbf.previousMonth;
  const monthLabel = (m: string) => monthName(Number(m.slice(5, 7)) - 1);
  const pct = prev.mkbf && cur.mkbf ? ((cur.mkbf - prev.mkbf) / prev.mkbf) * 100 : null;
  const pctText = pct === null ? '' : formatDelta(pct);
  const top = b.topSystems[0];
  return (
    <>
      <KpiAi>
        {cur.mkbf === null
          ? t.dash.back.aiNoReturns
          : t.dash.back.aiMkbfMonth
              .replace('{v}', formatNumber(cur.mkbf))
              .replace('{m}', monthLabel(cur.month))
              .replace('{d}', fmtDayIso(cur.to)) +
            (pctText ? t.dash.back.aiVsMonth.replace('{p}', pctText).replace('{pm}', monthLabel(prev.month)) : '') +
            (top ? t.dash.back.aiTop.replace('{s}', top.name) : '') +
            (b.worstVehicle
              ? t.dash.back.aiWorst
                  .replace('{c}', carLabel(b.worstVehicle.code))
                  .replace('{n}', String(b.worstVehicle.count))
              : '') +
            '.'}
      </KpiAi>
      <ul className="kpi-back__list">
        <BackRow
          label={t.dash.back.previousMonth.replace('{m}', monthLabel(prev.month))}
          value={prev.mkbf === null ? '—' : `${formatNumber(prev.mkbf)} km${pctText ? ` · ${pctText}` : ''}`}
          tone={pct === null ? undefined : pct >= 0 ? 'neutral' : 'danger'}
        />
        {top ? (
          <BackRow
            label={`${t.dash.back.topSystems}: ${top.name}`}
            value={`${top.count} ${plural(top.count, t.dash.back.times)}`}
          />
        ) : (
          <BackRow label={t.dash.back.topSystems} value={t.dash.back.noReturns} />
        )}
        {(b.unclassified ?? 0) > 0 && (
          <BackRow label={t.dash.back.unclassifiedBreaks} value={formatNumber(b.unclassified ?? 0)} />
        )}
      </ul>
    </>
  );
}

/** `waiting` e `inShop` vêm do fluxo da garagem, como a frente do cartão. */
function QueueBack({ data, waiting, inShop }: { data: DashboardData; waiting: number; inShop: number }) {
  const { t } = useI18n();
  const carLabel = useCarLabel();
  const b = data.backs.queue;
  const fmtH = formatHours;
  const first = b.oldest[0];
  return (
    <>
      <KpiAi>
        {waiting === 0
          ? t.dash.back.aiQueueEmpty.replace('{n}', String(inShop))
          : !first
            ? t.dash.back.aiQueueNoTime.replace('{n}', String(waiting))
            : t.dash.back.aiQueue
              .replace('{n}', String(waiting))
              .replace('{c}', carLabel(first.code))
              .replace('{h}', fmtH(first.hours)) +
            (b.averageWaitHours !== null
              ? t.dash.back.aiAvg.replace('{h}', fmtH(b.averageWaitHours))
              : '') +
            '.'}
      </KpiAi>
      <ul className="kpi-back__list">
        {b.oldest.length === 0 ? (
          <BackRow
            label={t.dash.back.oldest}
            value={waiting === 0 ? t.dash.back.emptyQueue : t.dash.back.noEntryTime}
          />
        ) : (
          b.oldest.slice(0, 1).map((q) => (
            <BackRow
              key={q.code}
              label={`${t.dash.back.oldest}: ${carLabel(q.code)}`}
              value={fmtH(q.hours)}
              tone={q.hours >= 12 ? 'pending' : undefined}
            />
          ))
        )}
        <BackRow
          label={`${t.dash.back.enteredToday} / ${t.dash.back.startedToday}`}
          value={`${b.enteredToday} / ${b.startedToday}`}
        />
      </ul>
    </>
  );
}

function WorkOrdersBack({ data }: { data: DashboardData }) {
  const { t } = useI18n();
  const carLabel = useCarLabel();
  const b = data.backs.workOrders;
  const stages: { key: keyof typeof b.byStage; label: string; tone?: 'pending' | 'warn' }[] = [
    { key: 'waitingPart', label: t.dash.back.stageWaitingPart, tone: 'pending' },
    { key: 'open', label: t.dash.back.stageOpen, tone: 'warn' },
    { key: 'inProgress', label: t.dash.back.stageInProgress },
    { key: 'techClosed', label: t.dash.back.stageTechClosed },
    { key: 'inInspection', label: t.dash.back.stageInInspection },
    { key: 'inCleaning', label: t.dash.back.stageInCleaning },
  ];
  const shown = stages.filter((s) => b.byStage[s.key] > 0).slice(0, 2);
  const ai =
    t.dash.back.aiWo
      .replace('{n}', String(data.workOrders.open))
      .replace('{o}', String(data.workOrders.overdue))
      .replace('{p}', String(b.byStage.waitingPart)) +
    (b.mostOverdue
      ? t.dash.back.aiMostOverdue
          .replace('{code}', b.mostOverdue.code)
          .replace('{c}', carLabel(b.mostOverdue.vehicleCode))
          .replace('{h}', formatHours(b.mostOverdue.lateHours))
      : '') +
    '.';
  return (
    <>
    <KpiAi>{ai}</KpiAi>
    <ul className="kpi-back__list">
      {shown.length === 0 && <BackRow label={t.dash.back.byStage} value="0" />}
      {shown.map((s) => (
        <BackRow key={s.key} label={s.label} value={String(b.byStage[s.key])} tone={s.tone} />
      ))}
    </ul>
    </>
  );
}

/**
 * O fluxo da garagem como um trilho: cada nó é uma etapa, o número dentro é
 * quantos carros estão nela agora. Nó apagado = etapa vazia; nó aceso = há
 * carro ali. O Bacalhau pende da Oficina, fora do trilho, e pulsa porque é o
 * único estado em que o carro está parado sem ninguém trabalhando nele (RN-09).
 */
function GarageFlow({ byStatus, cleaning }: { byStatus: Record<VehicleStatus, number>; cleaning: number }) {
  const { t } = useI18n();
  // Limpeza e Liberação dividem os mesmos estados do carro: a limpeza conta os que ainda
  // esperam ou estão em limpeza; a liberação, os limpos (ou em inspeção) que faltam liberar.
  const afterService = (byStatus.IN_INSPECTION ?? 0) + (byStatus.IN_CLEANING ?? 0);
  const stages = STAGES.map((s) => ({
    ...s,
    label: t.dash.stages[s.key],
    n:
      s.key === 'cleaning'
        ? Math.min(cleaning, afterService)
        : s.key === 'release'
          ? Math.max(0, afterService - cleaning)
          : s.statuses.reduce((sum, st) => sum + (byStatus[st] ?? 0), 0),
  }));

  return (
    <ol className="dash-flow" aria-label={t.dash.flowTitle}>
      {stages.filter((s) => !s.aside || s.n > 0).map((s, i) => (
        <li
          key={s.key}
          className={`dash-flow__stage dash-flow__stage--${s.family}${s.branch ? ' dash-flow__stage--branch' : ''}${s.aside ? ' dash-flow__stage--aside' : ''}${s.n > 0 ? ' is-active' : ''}`}
        >
          {s.aside ? null : s.branch ? (
            <span className="dash-flow__branch">
              <span>{t.dash.flowBranch}</span>
            </span>
          ) : (
            i > 0 && <i className="dash-flow__rail" aria-hidden />
          )}
          <Link to={s.to} className="dash-flow__node" aria-label={`${s.label}: ${s.n}`}>
            <b>{s.n}</b>
          </Link>
          <span className="dash-flow__label">{s.label}</span>
          <InfoTip
            label={`${t.dash.whatIs} ${s.label}`}
            align={i === 0 ? 'start' : i === RAIL_STAGES - 1 || s.aside ? 'end' : 'center'}
            className="dash-flow__info"
          >
            <span className="tp-tip__title">
              <i className="tp-tip__dot" aria-hidden />
              {s.label}
              <b className="tp-tip__count">
                {s.n} {s.n === 1 ? t.dash.carNow : t.dash.carsNow}
              </b>
            </span>
            <span className="tp-tip__body">{t.dash.stageHelp[s.key]}</span>
            <span className="tp-tip__foot">
              {t.dash.stageOpen} {s.label} ↗
            </span>
          </InfoTip>
        </li>
      ))}
    </ol>
  );
}

function StatusSummary({
  byStatus,
  total,
}: {
  byStatus: Record<VehicleStatus, number>;
  total: number;
}) {
  const { t } = useI18n();
  const families = [
    { key: 'running', label: t.dash.running, cls: 'tp-state--running' },
    { key: 'waiting', label: t.dash.waiting, cls: 'tp-state--waiting' },
    { key: 'working', label: t.dash.working, cls: 'tp-state--working' },
    { key: 'stopped', label: t.dash.stopped, cls: 'tp-state--stopped' },
  ] as const;

  const counts = families.map((f) => ({
    ...f,
    n: Object.entries(byStatus)
      .filter(([status]) => VEHICLE_STATE_FAMILY[status] === f.key)
      .reduce((sum, [, n]) => sum + n, 0),
  }));

  return (
    <div className="status-summary">
      <div className="status-summary__bar">
        {counts.map((c) => (
          <i
            key={c.key}
            className={`status-summary__seg status-summary__seg--${c.key}`}
            style={{ width: `${total ? (c.n / total) * 100 : 0}%` }}
            title={`${c.label}: ${c.n}`}
          />
        ))}
      </div>
      <ul className="status-summary__legend">
        {counts.map((c) => (
          <li key={c.key}>
            <span className={`tp-state ${c.cls}`}>{c.label}</span>
            <b>{c.n}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** O mesmo tom do selo de evento das outras telas (eventStatusTone): espera é cinza, nunca âmbar. */
function badgeFor(status: string): string {
  switch (status) {
    case 'CLOSED':
      return 'tp-badge--success';
    case 'IN_MAINTENANCE':
    case 'FIELD_SERVICE':
    case 'RECALLED':
      return 'tp-badge--info';
    default:
      return '';
  }
}

/** Motivo curto do erro, para quem lê saber se é cota, servidor ou rede. */
function describeError(error: unknown, t: ReturnType<typeof useI18n>['t']): string {
  if (!(error instanceof ApiError)) return '';
  if (error.body.statusCode === 429) return t.dash.errorRate;
  if (error.body.statusCode >= 500) return t.dash.errorServer;
  return error.message ? `(${error.message})` : '';
}
