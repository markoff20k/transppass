import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, Pencil, X } from 'lucide-react';
import {
  PREVENTIVE_UPCOMING_DAYS,
  UserRole,
  preventiveAdherenceTone,
  type DashboardWidgetPref,
  type IaBurndownReadingBody,
  type PreventiveBurndown,
  type PreventiveBurndownSlice,
  type WidgetPeriod,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { useI18n } from '@/i18n/i18n.context';
import { useAuth } from '@/features/auth/use-auth';
import { useUiState } from '@/features/auth/use-ui-pref';
import { InfoTip } from '@/components/ui/info-tip';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { groupLabel, useFleetGroupState, type FleetGroup } from '@/lib/fleet-group';
import { useIa } from '@/features/ia/ia.context';
import { CardIaButton, CardReadingPanel } from './indicators-reading';
import { BURNDOWN_GROUP_PREF, burndownGroupKey, burndownGroupParams } from './preventive-burndown-group';
import { AdherenceHistory, PreventiveBurndownChart, PreventiveMonthsChart } from '@/components/charts/charts';
import { CardError, ChartLoading, NoSeries, useQueryFailed } from './chart-cards';
import { useSeen } from '@/lib/use-in-view';
import { PreventiveBurndownDrawer, type PreventiveBurndownDrawerView } from './preventive-burndown-drawer';
import { WidgetPeriodPicker, fmtDay, formatValue, resolveWidgetPeriod } from './widgets';

/** "nov/2026" a partir de "2026-11". */
function monthText(month: string, months: readonly string[]): string {
  return `${months[Number(month.slice(5, 7)) - 1] ?? month.slice(5, 7)}/${month.slice(0, 4)}`;
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : (formatValue(v, 'pct') ?? '—'));
const num = (v: number | undefined) => (v === undefined ? '—' : formatNumber(v));

/** Visões do corpo do cartão: o burndown do mês, a aderência mês a mês e os recortes por lote e pacote. */
const BURNDOWN_VIEWS = ['month', 'history', 'cuts'] as const;
type BurndownView = (typeof BURNDOWN_VIEWS)[number];

/** Os lotes na ordem em que a garagem fala (E8 antes de AR9); outro lote vai depois, por nome. */
const LOT_ORDER = ['E8', 'AR9'];
const lotRank = (lot: string) => (LOT_ORDER.includes(lot) ? LOT_ORDER.indexOf(lot) : LOT_ORDER.length);

/**
 * Cartão grande "Preventivas: planejadas x executadas": o burndown do mês das
 * preventivas por km. Período dentro de um mês: o burndown dia a dia daquele
 * mês. Período de vários meses (este ano, trimestre, intervalo livre): os
 * números somam os meses e o gráfico vira planejadas x executadas mês a mês;
 * o subtítulo diz qual dos dois.
 * O recorte da frota (lote, tecnologia, classe, fabricante · modelo) e o pacote recortam a conta; o corpo troca entre o mês, a
 * evolução da aderência e os recortes, sem mudar o tamanho do cartão.
 * Tem endpoint próprio (/dashboard/preventive-burndown), fora da série
 * genérica dos widgets. A leitura da IA inclui o cartão: recebe o mês e o
 * recorte que ele mostra.
 */
export function PreventiveBurndownCard({
  pref,
  grip,
  onPeriod,
  onRemove,
}: {
  pref: DashboardWidgetPref;
  grip?: ReactNode;
  onPeriod: (p: WidgetPeriod) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const { user } = useAuth();
  const meta = t.dash.widgets.kinds.preventiveBurndown;
  const about = t.dash.widgets.about.preventiveBurndown;
  const b = t.dash.widgets.burndown;
  const { from, to } = resolveWidgetPeriod(pref.period);
  // O corpo segue o período PEDIDO: o subtítulo troca na hora e o véu cobre o gráfico até o novo chegar.
  const month = to.slice(0, 7);
  const fromMonth = from.slice(0, 7) < month ? from.slice(0, 7) : month;
  const range = fromMonth !== month;
  const shownMonth = range ? `${monthText(fromMonth, b.months)} – ${monthText(month, b.months)}` : monthText(month, b.months);
  const periodKey = `${fromMonth}|${month}`;
  const [group, setGroup] = useFleetGroupState(BURNDOWN_GROUP_PREF);
  const [savedPkg, setPkg] = useUiState<string>('dash.burndown.package', '');
  const [savedView, setView] = useUiState<BurndownView>('dash.burndown.view', 'month');
  const view: BurndownView = BURNDOWN_VIEWS.includes(savedView) ? savedView : 'month';
  // Pacotes do mês pedido, da última resposta. O pacote salvo só vale se existir no mês: enquanto
  // a lista não chega ele vai na consulta; chegou sem ele, o cartão volta para todos (e não o envia).
  const [known, setKnown] = useState<{ period: string; packages: string[] } | null>(null);
  const monthPackages = known?.period === periodKey ? known.packages : null;
  const pkg = savedPkg && (!monthPackages || monthPackages.includes(savedPkg)) ? savedPkg : '';
  const params = new URLSearchParams({ month });
  if (range) params.set('fromMonth', fromMonth);
  for (const [key, value] of Object.entries(burndownGroupParams(group))) params.set(key, value);
  if (pkg) params.set('package', pkg);
  const query = useQuery({
    // Mês só mantém a chave de antes (a leitura da IA lê o cartão por ela); período ganha o primeiro mês no fim.
    queryKey: range ? ['dashboard', 'preventive-burndown', month, burndownGroupKey(group), pkg, fromMonth] : ['dashboard', 'preventive-burndown', month, burndownGroupKey(group), pkg],
    queryFn: () => api.get<PreventiveBurndown>(`/dashboard/preventive-burndown?${params.toString()}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const failed = useQueryFailed(query);
  const d = failed ? undefined : query.data;
  const stale = query.isPlaceholderData;
  const k = d?.kpis;
  useEffect(() => {
    if (!d) return;
    const period = `${d.fromMonth}|${d.month}`;
    setKnown((prev) => (prev && prev.period === period && prev.packages.join('\n') === d.packages.join('\n') ? prev : { period, packages: d.packages }));
  }, [d]);
  const packageOptions = monthPackages ?? (pkg ? [pkg] : []);
  // Mês fechado (o último dia já passou em Brasília): nada fica "a vencer", e a aderência é a do mês inteiro.
  // Enquanto o mês pedido não chega, vale a conta pelo calendário: os rótulos trocam junto com o subtítulo.
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const closed = d && d.month === month && d.fromMonth === fromMonth ? d.closed : month < today.slice(0, 7);
  const tone = d && k ? preventiveAdherenceTone(k.adherenceToDate, d.goal) : null;
  const canEditGoal = user?.role === UserRole.ADMIN || user?.role === UserRole.PCM || user?.role === UserRole.GESTAO;
  const [drawer, setDrawer] = useState<PreventiveBurndownDrawerView | null>(null);
  // A leitura da ia.Transppass lê o cartão como ele está: o período, o recorte da frota e o pacote, com os
  // mesmos parâmetros da consulta acima. A chave começa por ['ia', 'indicators']: mudou a meta, ela é refeita.
  const iaOn = useIa().status?.enabled ?? false;
  const [iaOpen, setIaOpen] = useState(false);
  const iaBody: IaBurndownReadingBody = { month, ...(range ? { fromMonth } : {}), ...burndownGroupParams(group), ...(pkg ? { package: pkg } : {}) };
  const iaScope = [group ? t.dash.widgets.ia.cut.replace('{g}', groupLabel(group)) : t.dash.widgets.ia.fleet, pkg].filter(Boolean).join(' · ');
  const dueLine = !k
    ? ''
    : k.dueToDate === 0
      ? closed ? (range ? b.noneDuePeriod : b.noneDueMonth) : b.noneDue
      : (closed ? (range ? b.duePeriod : b.dueMonth) : b.dueToDate).replace('{a}', num(k.executedToDate)).replace('{b}', num(k.dueToDate));

  const chartRef = useRef<HTMLDivElement>(null);
  const seen = useSeen(chartRef);
  return (
    <article
      data-kind={pref.kind}
      className={`ind-card ind-card--large pbd widget--neutral${query.isFetching ? ' is-refreshing' : ''}${stale ? ' is-stale' : ''}`}
      aria-label={meta.label}
    >
      <div className="widget__head">
        <span className="widget__title">
          {grip}
          <span className="tp-kpi__label" title={meta.hint}><span className="widget__title-text">{meta.label}</span></span>
          {/* Centrado: o título longo deixa o ícone no meio do cartão, e o balão de 248 px cabe dos dois lados até em 390 px. */}
          <InfoTip label={`${t.dash.widgets.about.title}: ${meta.label}`} align="center" className="widget__info">
            <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{meta.label}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.goal}:</b> {about.goal}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.formula}:</b> {about.formula}</span>
          </InfoTip>
        </span>
        <span className="ind-card__range tp-muted" title={(range ? b.rangeHint : b.monthHint).replace('{m}', shownMonth)}>{range ? shownMonth : b.monthOf.replace('{m}', shownMonth)}</span>
        {/* A leitura da ia.Transppass fica no cabeçalho, ao lado do fechar: a barra de filtros cabe numa linha. */}
        {iaOn && <CardIaButton open={iaOpen} onToggle={() => setIaOpen((v) => !v)} />}
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm widget__remove" onClick={onRemove} aria-label={t.dash.widgets.remove} title={t.dash.widgets.remove}>
          <X size={14} aria-hidden />
        </button>
      </div>
      <div className="widget__filters">
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} />
        <FleetGroupFilter value={group} onChange={setGroup} />
        <select className={`tp-select pbd__pkg${pkg ? ' is-on' : ''}`} value={pkg} onChange={(e) => setPkg(e.target.value)} aria-label={b.packageLabel} title={b.packageLabel}>
          <option value="">{b.allPackagesLong}</option>
          {packageOptions.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>
      </div>

      <div className="ind-card__headline pbd__kpis">
        <div className="pbd__kpi">
          <span className="tp-kpi__label">{b.planned}</span>
          {k ? <strong>{num(k.planned)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
        </div>
        <div className="pbd__kpi is-good">
          <span className="tp-kpi__label">{b.executed}</span>
          {k ? <strong>{num(k.executed)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
          {k && <small>{b.split.replace('{a}', num(k.executedOnTime)).replace('{b}', num(k.executedLate))}</small>}
        </div>
        {/* O ponto do rótulo segue a meta: verde na meta, âmbar até 10 pontos abaixo, vermelho além disso. */}
        <div className={`pbd__kpi${tone ? ` is-${tone}` : ''}`}>
          <span className="tp-kpi__label" title={b.goalHint}>{closed ? (range ? b.adherencePeriod : b.adherenceMonth) : b.adherenceToDate}</span>
          {k ? <strong>{pct(k.adherenceToDate)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
          {k && <small title={k.onTimeRateToDate === null ? undefined : b.onTime.replace('{v}', pct(k.onTimeRateToDate))}>{dueLine}</small>}
          {d && <AdherenceGoal goal={d.goal} canEdit={canEditGoal} />}
        </div>
        <div className={`pbd__kpi${k && k.overdue > 0 ? ' is-pending' : ''}`}>
          <span className="tp-kpi__label">{b.overdue}</span>
          {k ? <strong>{num(k.overdue)}</strong> : failed ? <strong>—</strong> : <span className="skeleton pbd__sk" />}
        </div>
      </div>

      <div className="ind-card__chart" ref={chartRef}>
        {iaOn && iaOpen && (
          <CardReadingPanel
            label={meta.label}
            path="/ia/indicators/card/preventive-burndown"
            queryKey={['ia', 'indicators', 'card', 'preventiveBurndown', fromMonth, month, burndownGroupKey(group), pkg]}
            body={iaBody}
            question={t.dash.widgets.ia.question.replace('{k}', meta.label).replace('{p}', shownMonth).replace('{s}', iaScope)}
            onClose={() => setIaOpen(false)}
          />
        )}
        {/* A troca de visão fica fora do véu: dá para mudar de aba enquanto o recorte novo carrega. */}
        <div className="pbd__tools">
          <span className="tp-segmented pbd__view" role="radiogroup" aria-label={b.viewLabel}>
            {BURNDOWN_VIEWS.map((v) => (
              <button key={v} type="button" role="radio" aria-checked={view === v} className={`tp-segmented__item${view === v ? ' is-active' : ''}`} onClick={() => setView(v)}>
                {b.views[v]}
              </button>
            ))}
          </span>
        </div>
        {/* O gráfico só é desenhado quando o cartão aparece na tela, para a animação de entrada ser vista. */}
        {!seen ? (
          <ChartLoading />
        ) : !d || (stale && query.isError) ? (
          // Falhou o mês pedido: nada do mês anterior fica à mostra sob o subtítulo novo.
          failed ? <CardError onRetry={() => void query.refetch()} busy={query.isFetching} /> : <ChartLoading />
        ) : (
          <RefreshVeil active={stale} delay={0}>
            {view === 'cuts' ? (
              <BurndownCuts data={d} group={group} pkg={pkg} onGroup={setGroup} onPkg={setPkg} />
            ) : view === 'history' ? (
              d.history.every((m) => m.planned === 0) ? (
                <NoSeries text={b.historyEmpty} />
              ) : (
                <AdherenceHistory
                  months={d.history}
                  goal={d.goal}
                  labels={{
                    months: b.months,
                    adherence: b.adherence,
                    planned: b.planned,
                    executedInMonth: b.executedInMonth,
                    overdueInMonth: b.overdueInMonth,
                    executedAfterMonth: b.executedAfterMonth,
                    goal: b.goal.replace('{v}', `${d.goal}%`),
                    partial: b.historyPartial,
                    toDate: b.toDate,
                  }}
                />
              )
            ) : d.kpis.planned === 0 ? (
              <NoSeries text={group || pkg ? b.emptyFiltered : b.empty} />
            ) : d.range ? (
              <PreventiveMonthsChart
                months={d.history}
                labels={{ months: b.months, planned: b.planned, executed: b.executedToDateLong, executedInMonth: b.executedInMonth, overdue: b.overdue, overdueInMonth: b.overdueInMonth, executedAfterMonth: b.executedAfterMonth, adherence: b.adherence, toDate: b.toDate }}
              />
            ) : (
              <PreventiveBurndownChart
                points={d.series}
                asOf={d.asOf}
                labels={{ ideal: b.ideal, remaining: b.remaining, plannedDay: b.plannedDay, executedDay: b.executedDay, due: b.due }}
              />
            )}
          </RefreshVeil>
        )}
      </div>
      <div className="ind-card__foot pbd__foot">
        <div className="pbd__notes">
          <span className="tp-muted">{!k || !d ? '' : closed ? b.closedOn.replace('{d}', fmtDay(d.to)) : b.pending.replace('{n}', num(k.pending))}</span>
          {/* Herdadas e próximos dias ficam fora dos números do mês: cada linha abre o painel já na sua lista. */}
          {k && k.carried > 0 && (
            <button type="button" className="pbd__link" title={b.carriedHint} onClick={() => setDrawer('carried')}>
              <span>
                {b.carried}: <b>{num(k.carried)}</b> · {(range ? b.carriedDetailRange : b.carriedDetail).replace('{a}', num(k.carriedExecuted)).replace('{b}', num(k.carriedOpen))}
                <ChevronRight size={13} aria-hidden />
              </span>
            </button>
          )}
          {k && k.upcoming > 0 && (
            <button type="button" className="pbd__link" title={b.upcomingHint} onClick={() => setDrawer('upcoming')}>
              <span>
                {b.upcoming.replace('{d}', String(PREVENTIVE_UPCOMING_DAYS))}: <b>{num(k.upcoming)}</b>
                <ChevronRight size={13} aria-hidden />
              </span>
            </button>
          )}
        </div>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" disabled={!d || d.items.length === 0} onClick={() => setDrawer('all')}>
          {b.seeCars}
        </button>
      </div>
      {drawer && d && <PreventiveBurndownDrawer data={d} stale={stale} monthLabel={shownMonth} initialView={drawer} onClose={() => setDrawer(null)} />}
    </article>
  );
}

/**
 * "Meta 90%" ao lado da aderência. Quem define metas (admin, PCM e gestão)
 * troca o texto por um campo ali mesmo: Enter salva, Esc desiste. A meta é
 * uma só, para todos os meses e recortes.
 */
function AdherenceGoal({ goal, canEdit }: { goal: number; canEdit: boolean }) {
  const { t } = useI18n();
  const b = t.dash.widgets.burndown;
  const qc = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const close = () => {
    refocus.current = true;
    setDraft(null);
  };
  const save = useMutation({
    meta: { success: b.goalSaved },
    mutationFn: (value: number) => api.put<{ goal: number }>('/dashboard/preventive-burndown/goal', { goal: value }),
    onSuccess: async () => {
      // A leitura da IA cita a meta: refaz o texto, sem segurar o campo aberto enquanto ela redige.
      void qc.invalidateQueries({ queryKey: ['ia', 'indicators'] });
      // A cor da aderência, a linha da evolução e os recortes saem da meta: tudo do cartão em cache refaz a conta.
      await qc.invalidateQueries({ queryKey: ['dashboard', 'preventive-burndown'] });
      close();
    },
  });
  // Fechou o campo: o foco volta para o lápis, não para o topo da página.
  useEffect(() => {
    if (draft === null && refocus.current) {
      refocus.current = false;
      editButton.current?.focus();
    }
  }, [draft]);
  const text = b.goal.replace('{v}', `${goal}%`);
  if (!canEdit) return <span className="pbd__goal">{text}</span>;
  if (draft === null) {
    return (
      <button ref={editButton} type="button" className="pbd__goal pbd__goal-edit" onClick={() => setDraft(String(goal))} aria-label={`${text}. ${b.goalEdit}`} title={b.goalEdit}>
        {text}
        <Pencil size={11} aria-hidden />
      </button>
    );
  }
  const value = /^[0-9]{1,3}$/.test(draft) ? Number(draft) : Number.NaN;
  const valid = value >= 1 && value <= 100;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || save.isPending) return;
    // Mesma meta: fecha sem gravar nem avisar.
    if (value === goal) close();
    else save.mutate(value);
  };
  return (
    <form className="pbd__goal-form" onSubmit={submit}>
      <span>{b.goalWord}</span>
      <input
        className="tp-input pbd__goal-input"
        type="text"
        inputMode="numeric"
        maxLength={3}
        autoFocus
        value={draft}
        readOnly={save.isPending}
        aria-label={b.goalField}
        aria-invalid={!valid || undefined}
        title={b.goalField}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ''))}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          close();
        }}
      />
      <span aria-hidden>%</span>
      <button type="submit" className="pbd__goal-btn is-save" disabled={!valid || save.isPending} aria-label={b.goalSave} title={b.goalSave}>
        <Check size={13} aria-hidden />
      </button>
      <button type="button" className="pbd__goal-btn" disabled={save.isPending} onClick={close} aria-label={b.goalCancel} title={b.goalCancel}>
        <X size={13} aria-hidden />
      </button>
    </form>
  );
}

/**
 * Recortes do mês: a aderência por lote e por pacote, cada linha com a barra
 * contra a meta. Tocar numa linha leva o recorte para os seletores do cartão
 * (o lote entra no recorte da frota, as outras escolhas dele ficam); tocar na
 * que está ativa tira. A lista rola por dentro, o cartão não cresce.
 */
function BurndownCuts({
  data,
  group,
  pkg,
  onGroup,
  onPkg,
}: {
  data: PreventiveBurndown;
  group: FleetGroup | null;
  pkg: string;
  onGroup: (g: FleetGroup | null) => void;
  onPkg: (v: string) => void;
}) {
  const { t } = useI18n();
  const b = t.dash.widgets.burndown;
  // Quais linhas estão à vista na lista que rola (como nas Maiores falhas): o contador "1–8 de 12" e
  // a borda que esmaece do lado em que há mais.
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ from: number; to: number; total: number; above: boolean; below: boolean } | null>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => {
      const box = el.getBoundingClientRect();
      const items = [...el.querySelectorAll('.pbd__cut-list > li')];
      const shown = items.flatMap((li, i) => {
        const r = li.getBoundingClientRect();
        return r.top >= box.top - 1 && r.bottom <= box.bottom + 1 ? [i + 1] : [];
      });
      const scrolls = el.scrollHeight - el.clientHeight > 1;
      const next =
        scrolls && shown.length > 0 && shown.length < items.length
          ? { from: shown[0]!, to: shown[shown.length - 1]!, total: items.length, above: el.scrollTop > 1, below: el.scrollTop + el.clientHeight < el.scrollHeight - 1 }
          : null;
      setView((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', measure);
      ro.disconnect();
    };
  }, [data]);
  // A linha do lote fica marcada quando o recorte da frota é só daquele lote.
  const activeLot = group?.lots?.length === 1 ? group.lots[0]! : '';
  const section = (title: string, rows: PreventiveBurndownSlice[], active: string, name: (key: string) => string, pick: (key: string) => void) => (
    <section className="pbd__cut-group" aria-label={title}>
      <span className="ind-card__foot-label">{title}</span>
      {rows.length === 0 ? (
        <p className="pbd__cut-none tp-muted">{b.cutsNone}</p>
      ) : (
        <ul className="pbd__cut-list">
          {rows.map((r) => {
            const on = active === r.key;
            const tone = preventiveAdherenceTone(r.adherence, data.goal);
            return (
              <li key={r.key}>
                <button
                  type="button"
                  className={`pbd__cut${on ? ' is-active' : ''}${tone ? ` is-${tone}` : ''}`}
                  aria-pressed={on}
                  title={`${b.cutsRow.replace('{a}', num(r.executed)).replace('{b}', num(r.planned)).replace('{c}', num(r.overdue))}. ${on ? b.cutsClear : b.cutsApply}`}
                  onClick={() => pick(on ? '' : r.key)}
                >
                  <span className="pbd__cut-name" title={name(r.key)}>{name(r.key)}</span>
                  <span className="pbd__cut-pct">{pct(r.adherence)}</span>
                  {/* A fração que dá o percentual: executadas ÷ vencidas até hoje (no mês fechado, as planejadas). */}
                  <span className="pbd__cut-count">{num(r.executedToDate)}/{num(r.dueToDate)}</span>
                  <span className="pbd__cut-bar" aria-hidden>
                    <i style={{ width: `${Math.max(0, Math.min(100, r.adherence ?? 0))}%` }} />
                    <b style={{ left: `${data.goal}%` }} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
  return (
    <div className="pbd__cuts">
      {view && (
        <span className="pbd__cuts-more" aria-live="off">
          <b>
            {view.from}–{view.to} de {view.total}
          </b>{' '}
          · role para ver todas
        </span>
      )}
      <div ref={scroller} className={`pbd__cuts-scroll${view?.above ? ' has-above' : ''}${view?.below ? ' has-below' : ''}`}>
        {section(
          b.cutsLots,
          [...data.breakdown.lots].sort((x, y) => lotRank(x.key) - lotRank(y.key) || x.key.localeCompare(y.key, 'pt-BR')),
          activeLot,
          (key) => b.cutsLot.replace('{v}', key),
          (key) => onGroup({ ...group, lots: key ? [key] : undefined }),
        )}
        {section(b.cutsPackages, data.breakdown.packages, pkg, (key) => key, onPkg)}
        {/* Mês fechado: o percentual é a aderência do mês, não a de "até hoje". */}
        <p className="pbd__cuts-hint tp-muted">{data.closed ? b.cutsHintClosed : b.cutsHint}</p>
      </div>
    </div>
  );
}
