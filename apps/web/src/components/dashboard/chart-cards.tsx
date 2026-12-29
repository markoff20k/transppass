import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { DOWNTIME_CAUSE_LABELS, MKBF_TARGET_KM_BY_TECHNOLOGY, type AvailabilityDays, type AvailabilityHours, type DashboardDowntime, type DashboardWidget, type DowntimeCause, type MkbfSeries, type MkbfSeriesPoint, type WidgetSeries } from '@app/shared';
import { cumulativeMkbf } from '@/lib/mkbf-series';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { rangeLabel, shiftDays, todayIso } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import {
  AvailabilityByDayChart,
  AvailabilityByHourChart,
  MkbfHourChart,
  MkbfTrendChart,
  WidgetSeriesChart,
} from '@/components/charts/charts';
import { canHover } from '@/components/charts/use-chart-zoom';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { BrandLoader } from '@/components/brand/brand-loader';
import { QueryError } from '@/components/ui/query-error';
import { formatValue } from './widgets';
import { AvailabilityCarsDrawer, AvailabilityCarsFoot } from './availability-cars';
import { AvailabilityEvents } from './availability-events';
import { DowntimeCarsDrawer } from './downtime-cars';
import { MkbfEvents } from './mkbf-events';

/**
 * A dica da meta do MKBF, com as duas metas do cliente (o texto vem do dicionário, com {d} e {e}).
 * A meta de cada cartão vem sempre da API (`mkbfTarget`, `mkbfByTechnology`); aqui é só a explicação.
 */
export function mkbfTargetHint(template: string): string {
  return template
    .replace('{d}', formatValue(MKBF_TARGET_KM_BY_TECHNOLOGY.DIESEL, 'km') ?? '')
    .replace('{e}', formatValue(MKBF_TARGET_KM_BY_TECHNOLOGY.EBUS, 'km') ?? '');
}

/** Primeiro carregamento, sem gráfico anterior para pôr sob o véu: o loader da marca no lugar do gráfico. */
export const ChartLoading = () => (
  <div className="chart chart--fill chart-loading">
    <BrandLoader size={34} label="Carregando" />
  </div>
);

/** Indicador sem série para o período (um carro só num dia, consumo por hora…). */
export function NoSeries({ text }: { text?: string }) {
  const { t } = useI18n();
  return <p className="ind-empty tp-muted">{text ?? t.dash.widgets.noChart}</p>;
}

/** Erro de carga do cartão: o mesmo desenho de toda tela ("Não foi possível carregar." e "Tentar de novo"), no lugar do gráfico. */
export function CardError({ onRetry, busy }: { onRetry?: () => void; busy?: boolean }) {
  return <QueryError className="ind-empty--error" onRetry={onRetry} busy={busy} />;
}

/**
 * A consulta falhou e segue sem dado próprio. Vale também durante a nova tentativa (a automática de
 * cada minuto ou a do botão): nela a consulta volta a "pendente", e o cartão trocava o aviso pelo
 * carregador, com o botão "Tentar de novo" sumindo sob o cursor. O aviso fica até um dado chegar.
 *
 * Só vale para a falha que o cartão mostrou. O `errorUpdatedAt` da consulta nunca zera: ao voltar a
 * um período que falhou antes, a carga é normal (véu ou carregador), sem o aviso de erro. Por isso o
 * cartão guarda a hora da falha que exibiu e só a mantém enquanto a consulta for a mesma.
 */
export function useQueryFailed(q: { data: unknown; isError: boolean; isPlaceholderData: boolean; errorUpdatedAt: number }): boolean {
  const shown = useRef(0);
  if (q.isError) shown.current = q.errorUpdatedAt;
  else if (q.errorUpdatedAt !== shown.current) shown.current = 0;
  const noData = q.data === undefined || q.isPlaceholderData;
  return noData && (q.isError || (shown.current > 0 && q.errorUpdatedAt === shown.current));
}

/** Sem dado porque a consulta falhou (já com as novas tentativas): diz isso, nunca o loader para sempre. */
export function ChartLoadingOr({ failed, onRetry, busy }: { failed: boolean; onRetry?: () => void; busy?: boolean }) {
  return failed ? <CardError onRetry={onRetry} busy={busy} /> : <ChartLoading />;
}

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/**
 * A faixa de atalhos sob o gráfico dos cartões grandes ("Piores dias", "O que segurou os carros").
 * As faixas dos cartões da mesma linha ficam da mesma altura (a da maior, mesmo com uma delas
 * vazia ou quebrada em duas linhas): assim o eixo X dos dois gráficos termina na mesma altura.
 */
function ChartSlot({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const even = useRef(() => {
    const el = ref.current;
    const grid = el?.closest('.ind-grid');
    if (!el || !grid) return;
    const top = (s: Element) => s.closest('.ind-card')?.getBoundingClientRect().top ?? 0;
    const row = [...grid.querySelectorAll<HTMLElement>('.ind-card__foot--slot')].filter((s) => Math.abs(top(s) - top(el)) < 4);
    for (const s of row) s.style.minHeight = '';
    const height = Math.max(0, ...row.map((s) => s.offsetHeight));
    for (const s of row) s.style.minHeight = height > 0 ? `${height}px` : '';
  }).current;
  // A cada desenho (os atalhos chegam com o dado) e quando a largura da grade muda (os atalhos quebram de linha).
  useLayoutEffect(even);
  useLayoutEffect(() => {
    const grid = ref.current?.closest('.ind-grid');
    if (!grid) return;
    const ro = new ResizeObserver(even);
    ro.observe(grid);
    return () => ro.disconnect();
  }, [even]);
  return (
    <div ref={ref} className="ind-card__foot ind-card__foot--slot">
      {children}
    </div>
  );
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * A consulta da série do MKBF da frota (por hora num dia, por dia até três meses, por mês além).
 * Compartilhada com o cartão, que a busca antes de o gráfico aparecer na tela.
 */
export function mkbfSeriesQuery(from: string, to: string) {
  const bucket = from === to ? 'hour' : daysBetween(from, to) > 92 ? 'month' : 'day';
  return {
    queryKey: ['dashboard', 'mkbf-series', from, to, bucket] as const,
    queryFn: () => api.get<MkbfSeries>(`/dashboard/mkbf-series?from=${from}&to=${to}&bucket=${bucket}`),
  };
}

/** A consulta do tempo parado por etapa (rosca do Tempo parado e "O que segurou os carros"). */
export function downtimeQuery(from: string, to: string) {
  return {
    queryKey: ['dashboard', 'downtime', from, to] as const,
    queryFn: () => api.get<DashboardDowntime>(`/dashboard/downtime?from=${from}&to=${to}`),
  };
}

/** A consulta da disponibilidade por faixa horária num dia, com a média dos 30 dias até ele. */
export function availabilityHoursQuery(day: string) {
  const avgFrom = shiftDays(day, -29);
  return {
    queryKey: ['dashboard', 'availability-hours', day, avgFrom, day] as const,
    queryFn: () => api.get<AvailabilityHours>(`/dashboard/availability-hours?from=${avgFrom}&to=${day}&day=${day}`),
  };
}

/** A consulta da disponibilidade dia a dia, em vários dias. */
export function availabilityDaysQuery(from: string, to: string) {
  return {
    queryKey: ['dashboard', 'availability-days', from, to] as const,
    queryFn: () => api.get<AvailabilityDays>(`/dashboard/availability-days?from=${from}&to=${to}`),
  };
}

/**
 * Corpo do cartão grande de MKBF: a série do período (por hora num dia, por
 * dia até três meses, por mês além) com o acumulado, e os piores dias do
 * período como atalhos para Eventos. Um carro só usa a série do próprio
 * widget, que já vem por carro.
 *
 * `target` é a meta do recorte do cartão (`mkbfTarget` da API): existe quando todos os carros são
 * da mesma tecnologia. Na frota com diesel e elétrico não há meta única: o gráfico sai sem a linha.
 */
export function MkbfBody({ from, to, through, vehicleId, series, target = null }: { from: string; to: string; through?: string; vehicleId: string | null; series: WidgetSeries | null; target?: number | null }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const query = useQuery({
    ...mkbfSeriesQuery(from, to),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
    enabled: !vehicleId,
  });
  // Dias depois do último dia com dado (`through`) ficam em branco: o eixo cobre o período pedido
  // (`to`), sem linha inventada. A API pode parar no último dia com km: os dias que faltam entram vazios.
  const failed = useQueryFailed(query);
  const raw = failed ? undefined : query.data;
  const s = (() => {
    if (!raw || !through || raw.bucket !== 'day') return raw;
    const known = new Map(raw.points.map((p) => [p.key, p]));
    const points: MkbfSeriesPoint[] = [];
    for (let d = from; d <= to; d = shiftDays(d, 1)) {
      const p = known.get(d);
      points.push(p && d <= through ? p : { key: d, kmTraveled: p?.kmTraveled ?? 0, unscheduledReturns: p?.unscheduledReturns ?? 0, mkbf: null, mkbfToDate: null });
    }
    return { ...raw, points };
  })();
  // Os eventos do ponto (dia, ou o mês inteiro) na tela de Eventos.
  const openEvents = (key: string) => {
    const [de, ate] = key.length > 7 ? [key, key] : [`${key}-01`, `${key}-${String(new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0)).getUTCDate()).padStart(2, '0')}`];
    navigate(`/eventos?de=${de}&ate=${ate}`);
  };
  // Piores dias: os três com mais quebras (só faz sentido no eixo por dia, com a frota inteira).
  // Enquanto o gráfico for o do período anterior (sob o véu), os atalhos dele saem junto.
  const worst = !vehicleId && !query.isPlaceholderData && s?.bucket === 'day' ?[...s.points].filter((p) => p.unscheduledReturns > 0).sort((a, b) => b.unscheduledReturns - a.unscheduledReturns).slice(0, 3) : [];
  // Um carro só: o MKBF do dia só existe nos dias com quebra (km ÷ 0 nos outros), então a linha
  // é o acumulado do período, como no gráfico da frota; o último ponto é o número do cartão.
  const carSeries = series && series.bucket !== 'month' ? cumulativeMkbf(series) : series;
  const chart = vehicleId ? (
    // Um carro sem nenhuma quebra no período: o MKBF não tem ponto (km ÷ 0); a frase diz por quê.
    carSeries && carSeries.points.every((p) => p.value === null) ? (
      <NoSeries text={t.dash.widgets.noBreakdown} />
    ) : carSeries ? (
      // Um carro só: o eixo de km no mesmo formato do gráfico da frota ("2.000").
      <WidgetSeriesChart series={carSeries} unit="km" target={target} label={carSeries.bucket === 'month' ? t.dash.mkbf : t.dash.widgets.mkbfCumulative} format={(v) => formatValue(v, 'km') ?? ''} kmFull />
    ) : (
      <NoSeries />
    )
  ) : !s ? (
    <ChartLoadingOr failed={failed} onRetry={() => void query.refetch()} busy={query.isFetching} />
  ) : (
      <RefreshVeil active={query.isPlaceholderData} delay={0}>
        {s.bucket === 'hour' ? <MkbfHourChart points={s.points} dayTotal={s.dayTotal} /> : <MkbfTrendChart
            points={s.points}
            bucket={s.bucket}
            through={through}
            target={target ?? undefined}
            // A dica lista os carros que quebraram no ponto; o clique abre os eventos do dia ou do mês.
            events={canHover() ? (key, tip) => <MkbfEvents pointKey={key} pinned={tip.pinned} onOpenAll={() => openEvents(key)} /> : undefined}
            onPick={openEvents}
          />}
      </RefreshVeil>
  );
  return (
    <>
      {chart}
      <ChartSlot>
        {worst.length > 0 && (
          <>
            <span className="ind-card__foot-label">{t.dash.widgets.worstDays}</span>
            <span className="ind-chips">
              {worst.map((p) => (
                <Link key={p.key} to={`/eventos?de=${p.key}&ate=${p.key}`} className="ind-chip" title={t.dash.widgets.worstDayHint.replace('{d}', fmtDay(p.key))}>
                  <b>{fmtDay(p.key)}</b> {formatNumber(p.unscheduledReturns)} {t.dash.breakdowns}
                  {p.mkbf !== null && <em> · {formatNumber(p.mkbf)} km</em>}
                </Link>
              ))}
            </span>
          </>
        )}
      </ChartSlot>
    </>
  );
}

/**
 * Corpo do cartão grande de Disponibilidade: a curva do dia sobre a média dos
 * 30 dias (um dia) ou a média de cada dia (vários), e o que segurou os carros
 * no período (as etapas com mais horas paradas). Um carro só usa a série do
 * widget: a fração das horas em que ele estava pronto. O mouse sobre um dia
 * (ou uma faixa) lista os carros que derrubaram o número; o clique abre os
 * carros daquele dia.
 */
export function AvailabilityBody({ from, to, vehicleId, series, targetPct }: { from: string; to: string; vehicleId: string | null; series: WidgetSeries | null; targetPct: number }) {
  const { t } = useI18n();
  const single = from === to;
  const day = single ? to : null;
  const avgFrom = single ? shiftDays(to, -29) : from;
  const fleet = !vehicleId;
  // Dia clicado no gráfico: abre os carros dele. Com o painel aberto, o tooltip volta ao curto.
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  // Etapa clicada na faixa "O que segurou os carros": abre os carros parados nela.
  const [drill, setDrill] = useState<{ cause: DowntimeCause | null } | null>(null);
  // No toque não há mouse parado: o dedo abre direto os carros do dia, sem a lista por cima da tela.
  const listOnHover = !pickedDay && canHover();
  const hours = useQuery({
    queryKey: ['dashboard', 'availability-hours', day, avgFrom, to],
    queryFn: () => api.get<AvailabilityHours>(`/dashboard/availability-hours?from=${avgFrom}&to=${to}${day ? `&day=${day}` : ''}`),
    enabled: fleet && single,
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const days = useQuery({
    queryKey: ['dashboard', 'availability-days', from, to],
    queryFn: () => api.get<AvailabilityDays>(`/dashboard/availability-days?from=${from}&to=${to}`),
    enabled: fleet && !single,
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  // O que segurou os carros: o tempo parado por etapa, do mesmo período (a mesma consulta do cartão "Tempo parado").
  const downtime = useQuery({
    queryKey: ['dashboard', 'downtime', from, to],
    queryFn: () => api.get<DashboardDowntime>(`/dashboard/downtime?from=${from}&to=${to}`),
    enabled: fleet,
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  // A frota apta na saída do mesmo período, ao pé do cartão: a mesma consulta do cartão dela.
  const ready = useQuery({
    queryKey: ['dashboard', 'widget', 'fleetReady', from, to, null],
    queryFn: () => api.get<DashboardWidget>(`/dashboard/widget?kind=fleetReady&from=${from}&to=${to}`),
    enabled: fleet,
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const hoursFailed = useQueryFailed(hours);
  const daysFailed = useQueryFailed(days);
  const h = hoursFailed ? undefined : hours.data;
  const daysData = daysFailed ? undefined : days.data;

  if (!fleet) {
    return (
      <>
        {series ? <WidgetSeriesChart series={series} unit="pct" target={targetPct} label={t.dash.availability} format={(v) => formatValue(v, 'pct') ?? ''} /> : <NoSeries />}
        <ChartSlot />
      </>
    );
  }
  const hDay = h?.day ?? null;
  const dayLabel = h?.day ? (h.day === todayIso() ? t.dash.chartPeriod.today.toLowerCase() : fmtDay(h.day)) : null;
  const chart = single
    ? h ? (
        <RefreshVeil active={hours.isPlaceholderData} delay={0}>
          <AvailabilityByHourChart
            data={h.hours}
            target={targetPct / 100}
            days={h.days}
            dayLabel={dayLabel}
            events={hDay && listOnHover ? (hour, tip) => <AvailabilityEvents day={hDay} hour={hour} pinned={tip.pinned} onOpenAll={() => setPickedDay(hDay)} /> : undefined}
            onPick={hDay ? () => setPickedDay(hDay) : undefined}
          />
        </RefreshVeil>
      ) : <ChartLoadingOr failed={hoursFailed} onRetry={() => void hours.refetch()} busy={hours.isFetching} />
    : daysData ? (
        <RefreshVeil active={days.isPlaceholderData} delay={0}>
          <AvailabilityByDayChart
            data={daysData.points}
            target={targetPct / 100}
            events={listOnHover ? (date, tip) => <AvailabilityEvents day={date} pinned={tip.pinned} onOpenAll={() => setPickedDay(date)} /> : undefined}
            onPickDay={setPickedDay}
          />
        </RefreshVeil>
      ) : <ChartLoadingOr failed={daysFailed} onRetry={() => void days.refetch()} busy={days.isFetching} />;
  // Todas as etapas com tempo (no máximo 5): a faixa soma 100%, sem esconder etapa. Enquanto o
  // gráfico ou o tempo parado forem do período anterior, a faixa sai junto, como os piores dias do MKBF.
  const stale = downtime.isPlaceholderData || (single ? hours.isPlaceholderData : days.isPlaceholderData);
  const held = stale ? [] : (downtime.data?.downtimeByCause ?? []).filter((c) => c.minutes > 0);
  const dt = downtime.data;
  const r = ready.data;
  // A frota apta e o "Ver carros" ficam acima do gráfico (como no cartão da Frota apta); embaixo
  // fica só a faixa de atalhos, igual à do MKBF: os eixos X dos dois gráficos terminam juntos.
  return (
    <>
      {pickedDay && <AvailabilityCarsDrawer day={pickedDay} onClose={() => setPickedDay(null)} />}
      {drill && dt && <DowntimeCarsDrawer data={dt} cause={drill.cause} onCause={(cause) => setDrill({ cause })} onClose={() => setDrill(null)} rangeText={rangeLabel(from, to)} />}
      <AvailabilityCarsFoot day={h?.day ?? to}>
        <span className="tp-muted">
          {r && r.value !== null ? (
            <>
              {t.dash.widgets.kinds.fleetReady.label} <b className="ind-card__foot-value">{formatValue(r.value, 'pct')}</b>
              {r.detail ? ` · ${r.detail.split(' · ')[0]}` : ''}
            </>
          ) : (
            t.dash.widgets.availEstimated
          )}
        </span>
      </AvailabilityCarsFoot>
      {chart}
      <ChartSlot>
        {held.length > 0 && (
          <>
            <span className="ind-card__foot-label">{t.dash.widgets.heldBy}</span>
            <span className="ind-chips">
              {/* Cada etapa abre os carros que pararam nela: o mesmo detalhamento da rosca do Tempo parado. */}
              {held.map((c) => (
                <button
                  key={c.cause}
                  type="button"
                  className="ind-chip"
                  title={t.dash.widgets.heldByHint.replace('{c}', DOWNTIME_CAUSE_LABELS[c.cause])}
                  onClick={() => setDrill({ cause: c.cause })}
                >
                  <i className={`tp-swatch cause-${c.cause.toLowerCase()}`} aria-hidden />
                  <b>{DOWNTIME_CAUSE_LABELS[c.cause]}</b> {Math.round(c.share * 100)}%
                </button>
              ))}
            </span>
          </>
        )}
      </ChartSlot>
    </>
  );
}
