import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, Clock, CloudRain, Database, Info, Minus, RotateCcw, SlidersHorizontal, Sparkles, TrafficCone, X } from 'lucide-react';
import {
  INDICATOR_KINDS,
  INDICATOR_LARGE_KINDS,
  MKBF_TECHNOLOGY_LABELS,
  isWidgetKind,
  type DashboardData,
  type DashboardDowntime,
  type DashboardVehicle,
  type DashboardWidget,
  type DashboardWidgetPref,
  type DowntimeCause,
  type IndicatorKind,
  type PreventiveBurndown,
  type WidgetKind,
  type WidgetPeriod,
  type WidgetSeries,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { formatDelta } from '@/lib/figures';
import { useSeen } from '@/lib/use-in-view';
import { rangeLabel, shiftDays } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { useUiPref, useUiState } from '@/features/auth/use-ui-pref';
import { useAuth } from '@/features/auth/use-auth';
import { toast } from '@/lib/toast';
import { InfoTip } from '@/components/ui/info-tip';
import { Modal } from '@/components/ui/modal';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { DowntimeDonut, EventsPerDayChart, WidgetSeriesChart } from '@/components/charts/charts';
import { AvailabilityBody, ChartLoading, ChartLoadingOr, MkbfBody, NoSeries, mkbfTargetHint, useQueryFailed, availabilityDaysQuery, availabilityHoursQuery, downtimeQuery, mkbfSeriesQuery } from './chart-cards';
import { availabilityTargetPct, formatTargetPct } from './availability-goal';
import { TopFailuresBody } from './top-failures';
import { AvailabilityCarsFoot } from './availability-cars';
import { DowntimeCarsDrawer, formatHours } from './downtime-cars';
import { WidgetPeriodPicker, fmtDay, formatValue, resolveWidgetPeriod } from './widgets';
import { WidgetFleetPicker } from './fleet-picker';
import { cumulativeAverage, cumulativeMkbf } from '@/lib/mkbf-series';
import { COMPARE_KINDS, CompareBlocks, CompareChart, CompareControls, useCompareData, type CompareMode } from './compare';
import { groupQuery, normalizeGroup, useFleetGroupState, type FleetGroup } from '@/lib/fleet-group';
import { SortableList } from '@/components/ui/sortable-cards';
import { CardIaButton, CardReading, IndicatorsReading, type BurndownRef } from './indicators-reading';
import { ImpactModal } from './impact-modal';
import { PreventiveBurndownCard } from './preventive-burndown';
import { BURNDOWN_GROUP_PREF, burndownGroupKey, burndownGroupParams } from './preventive-burndown-group';
import { FoundDefectsCard } from './found-defects';
import { MaintenanceCostCard } from './maintenance-cost';
import { CriticalCarsCard } from './critical-cars';
import { CRITICAL_GROUP_PREF, CRITICAL_VIEW_PREF } from './critical-cars-prefs';
import { useIa } from '@/features/ia/ia.context';

/** A preferência de um cartão, com o recorte da frota (lote, tecnologia, classe, modelo) quando há. */
type IndicatorPref = DashboardWidgetPref & { group?: FleetGroup | null; compare?: CompareMode | null };

/** Indicadores medidos por linha, sem carro: não aceitam recorte da frota e seguem com a frota inteira. */
const BY_LINE: readonly IndicatorKind[] = ['lostTrips', 'tripsDone'];

/** O painel de quem ainda não montou o seu: os quatro grandes (2 + 2) e os que o cliente mais olha. */
const DEFAULT_INDICATORS: IndicatorPref[] = [
  { id: 'w-mkbf', kind: 'mkbf', period: { preset: 'thisMonth' } },
  { id: 'w-availability', kind: 'availability', period: { preset: 'today' } },
  { id: 'w-preventiveBurndown', kind: 'preventiveBurndown', period: { preset: 'thisMonth' } },
  { id: 'w-foundDefects', kind: 'foundDefects', period: { preset: 'last30' } },
  { id: 'w-maintenanceCost', kind: 'maintenanceCost', period: { preset: 'last30' } },
  // Ao lado do Custo de manutenção, formando par com ele: quem gasta e quebra mais.
  { id: 'w-criticalCars', kind: 'criticalCars', period: { preset: 'lastMonth' } },
  { id: 'w-breakdowns', kind: 'breakdowns', period: { preset: 'last30' } },
  { id: 'w-lostTrips', kind: 'lostTrips', period: { preset: 'thisMonth' } },
  { id: 'w-downtime', kind: 'downtime', period: { preset: 'last30' } },
  { id: 'w-rescues', kind: 'rescues', period: { preset: 'thisMonth' } },
  { id: 'w-woOpened', kind: 'woOpened', period: { preset: 'thisMonth' } },
  { id: 'w-topFailures', kind: 'topFailures', period: { preset: 'last30' } },
];

/**
 * Indicadores que chegaram depois de a pessoa já ter montado o painel: entram
 * uma vez logo depois do vizinho que têm no painel padrão (Carros críticos ao lado do Custo de
 * manutenção) ou, sem ele, no fim do grupo deles (e ficam anotados em "dash.indicators.introduced");
 * quem tirar depois não vê de novo. Novo indicador do padrão entra aqui também.
 */
const INTRODUCED_KINDS: IndicatorKind[] = ['preventiveBurndown', 'foundDefects', 'maintenanceCost', 'criticalCars'];
const NONE_INTRODUCED: IndicatorKind[] = [];

/**
 * Indicadores que dependem de registros feitos no dia a dia do sistema (triagem, inspeção, socorro
 * despachado, OS liberada), que o histórico importado não traz. Até a implantação em produção eles
 * não têm o que mostrar: ficam fora do painel e, na escolha de indicadores, aparecem como
 * "Após a implantação", sem poder ser marcados. Na implantação, esvaziar esta lista.
 */
const AFTER_GO_LIVE: readonly IndicatorKind[] = ['woReleased', 'fieldResolution', 'triageSla', 'rework'];
const isAvailable = (kind: IndicatorKind) => !AFTER_GO_LIVE.includes(kind);

const isLarge = (kind: IndicatorKind) => INDICATOR_LARGE_KINDS.includes(kind);
/** Período de um cartão novo: o do padrão quando há; senão, mês corrente nos grandes e 30 dias nos demais. */
const defaultPeriod = (kind: IndicatorKind): WidgetPeriod =>
  DEFAULT_INDICATORS.find((d) => d.kind === kind)?.period ?? { preset: isLarge(kind) ? 'thisMonth' : 'last30' };

/** A resposta do cartão com os campos do recorte da frota (quantos carros o recorte tem; se o indicador aceita recorte). */
type WidgetData = DashboardWidget & { scope?: { vehicles: number; fleet: number }; scopeUnsupported?: boolean };

/** Preferência de um cartão servido por /dashboard/widget. */
type WidgetPref = IndicatorPref & { kind: WidgetKind };
const isWidgetPref = (w: IndicatorPref): w is WidgetPref => isWidgetKind(w.kind);

/**
 * O recorte que o cartão das preventivas mostra, pela mesma regra dele: lote e
 * pacote salvos na conta, e o pacote só vale se existir no mês (enquanto a
 * lista do mês não chega ele vai; chegou sem ele, sai). A lista vem da resposta
 * do próprio cartão: lê a memória da consulta dele, sem abrir outra (um segundo
 * observador sem função de busca atrapalharia a recarga do cartão).
 */
function useBurndownCut(month: string | undefined, fromMonth: string | undefined): { group: FleetGroup | null; pkg: string } {
  const [group] = useFleetGroupState(BURNDOWN_GROUP_PREF);
  const [savedPkg] = useUiState<string>('dash.burndown.package', '');
  const [known, setKnown] = useState<{ month: string; packages: string[] } | null>(null);
  const period = `${fromMonth ?? month}|${month}`;
  const monthPackages = known && known.month === period ? known.packages : null;
  const pkg = savedPkg && (!monthPackages || monthPackages.includes(savedPkg)) ? savedPkg : '';
  const qc = useQueryClient();
  const watch = useCallback((changed: () => void) => qc.getQueryCache().subscribe(() => queueMicrotask(changed)), [qc]);
  // A mesma chave da consulta do cartão: o período de vários meses leva o primeiro mês no fim.
  const d = useSyncExternalStore(watch, () =>
    qc.getQueryData<PreventiveBurndown>(fromMonth ? ['dashboard', 'preventive-burndown', month, burndownGroupKey(group), pkg, fromMonth] : ['dashboard', 'preventive-burndown', month, burndownGroupKey(group), pkg]),
  );
  useEffect(() => {
    if (!d) return;
    const got = `${d.fromMonth}|${d.month}`;
    setKnown((prev) => (prev && prev.month === got && prev.packages.join('\n') === d.packages.join('\n') ? prev : { month: got, packages: d.packages }));
  }, [d]);
  return { group, pkg };
}

/**
 * Seção 2 do Dashboard — Indicadores por período.
 *
 * Tudo é widget e todo widget tem gráfico: número, variação contra o período
 * igual logo antes, meta quando há, e a série do período no mesmo cartão.
 * MKBF, Disponibilidade, Preventivas, Defeitos constatados, Custo de manutenção e Carros críticos são os cartões
 * grandes, sempre no topo, dois por linha; os demais vêm abaixo, três por linha — nunca se misturam
 * tamanhos numa mesma linha. Período e escopo por cartão, "aplicar a todos"
 * como atalho, e a lista fica salva na conta.
 */
export function IndicatorsSection({ vehicles }: { vehicles: DashboardVehicle[] }) {
  const { t } = useI18n();
  // Quem já tinha montado o painel antigo começa dele, mais o ranking de falhas que era um cartão à parte.
  const [legacy] = useUiState<IndicatorPref[] | null>('dash.widgets', null);
  const seed = useMemo(() => {
    if (!legacy || legacy.length === 0) return DEFAULT_INDICATORS;
    const missing = DEFAULT_INDICATORS.filter((d) => d.kind === 'topFailures' && !legacy.some((w) => w.kind === d.kind));
    return [...legacy, ...missing];
  }, [legacy]);
  const [savedWidgets, setWidgets] = useUiState<IndicatorPref[]>('dash.indicators', seed);
  // Indicador ainda indisponível que alguém já tinha no painel fica guardado na conta, mas não aparece.
  const widgets = useMemo(() => savedWidgets.filter((w) => isAvailable(w.kind)), [savedWidgets]);
  const update = (id: string, patch: Partial<IndicatorPref>) =>
    setWidgets((list) => list.map((w) => (w.id === id ? { ...w, ...patch } : w)));
  const remove = (id: string) => setWidgets((list) => list.filter((w) => w.id !== id));
  // Indicador novo para quem já tinha o painel salvo: entra uma vez e fica anotado.
  const userId = useAuth().user?.id ?? null;
  const [introduced, setIntroduced] = useUiState<IndicatorKind[]>('dash.indicators.introduced', NONE_INTRODUCED);
  useEffect(() => {
    if (!userId) return;
    const pending = INTRODUCED_KINDS.filter((k) => !introduced.includes(k));
    if (pending.length === 0) return;
    setWidgets((list) => {
      const add = pending.filter((k) => !list.some((w) => w.kind === k));
      if (add.length === 0) return list;
      const next = [...list];
      for (const kind of add) {
        const fresh = DEFAULT_INDICATORS.find((d) => d.kind === kind) ?? { id: kind, kind, period: defaultPeriod(kind) };
        // O vizinho de antes no painel padrão, quando a pessoa ainda o tem: o novo entra logo depois dele.
        const at = DEFAULT_INDICATORS.findIndex((d) => d.kind === kind);
        const before = at > 0 ? DEFAULT_INDICATORS[at - 1]?.kind : undefined;
        const anchor = before ? next.findIndex((w) => w.kind === before) : -1;
        if (anchor >= 0) next.splice(anchor + 1, 0, fresh);
        else next.push(fresh);
      }
      return next;
    });
    setIntroduced([...introduced, ...pending]);
  }, [userId, introduced, setWidgets, setIntroduced]);
  // Tipos marcados no modal de escolha: saem os desmarcados (todas as cópias, se houver repetido de
  // antes), ficam os marcados na ordem em que estão, e os novos entram no fim do grupo deles.
  const applyKinds = (kinds: IndicatorKind[]) =>
    setWidgets((list) => {
      const keep = new Set(kinds);
      const seen = new Set<IndicatorKind>();
      const kept = list.filter((w) => keep.has(w.kind) && !seen.has(w.kind) && seen.add(w.kind));
      const added = kinds
        .filter((k) => !seen.has(k))
        .map((kind) => ({ id: `${kind}-${Date.now().toString(36)}`, kind, period: defaultPeriod(kind) }));
      return [...kept, ...added];
    });
  // "Restaurar padrão": indicadores, ordem das duas seções, períodos, escopos (no cartão das
  // preventivas, o recorte da frota, o pacote e a visão; no dos defeitos, o escopo, o lote e as famílias abertas)
  // e cartões recolhidos.
  const [, setNowOrder] = useUiState<string[]>('dash.order.now', []);
  const [, setBurndownGroup] = useFleetGroupState(BURNDOWN_GROUP_PREF);
  const [, setBurndownPkg] = useUiState<string>('dash.burndown.package', '');
  const [, setBurndownView] = useUiState<string>('dash.burndown.view', 'month');
  const [, setDefectsScope] = useUiState<string>('dash.foundDefects.scope', 'all');
  const [, setDefectsLot] = useUiState<string>('dash.foundDefects.lot', '');
  const [, setDefectsGroup] = useUiState<FleetGroup | null>('dash.foundDefects.group', null);
  const [, setDefectsOpen] = useUiState<string[]>('dash.foundDefects.open', []);
  const [, setCostGroup] = useUiState<FleetGroup | null>('dash.maintenanceCost.group', null);
  const [, setCostVehicle] = useUiState<string | null>('dash.maintenanceCost.vehicle', null);
  const [, setCriticalGroup] = useUiState<FleetGroup | null>(CRITICAL_GROUP_PREF, null);
  const [, setCriticalView] = useUiState<string>(CRITICAL_VIEW_PREF, 'summary');
  const [, setFlowCollapsed] = useUiPref<boolean>('collapsed.dash.flow', false);
  const [, setKpisCollapsed] = useUiPref<boolean>('collapsed.dash.kpis', false);
  const [, setRecentCollapsed] = useUiPref<boolean>('collapsed.dash.recent', false);
  const [, setFleetCollapsed] = useUiPref<boolean>('collapsed.dash.fleet', false);
  const resetAll = () => {
    setWidgets(DEFAULT_INDICATORS);
    setNowOrder([]);
    setBurndownGroup(null);
    setBurndownPkg('');
    setBurndownView('month');
    setDefectsScope('all');
    setDefectsLot('');
    setDefectsGroup(null);
    setDefectsOpen([]);
    setCostGroup(null);
    setCostVehicle(null);
    setCriticalGroup(null);
    setCriticalView('summary');
    setFlowCollapsed(false);
    setKpisCollapsed(false);
    setRecentCollapsed(false);
    setFleetCollapsed(false);
    toast.success(t.dash.widgets.pick.resetDone);
  };
  const applyAll = (period: WidgetPeriod) => {
    setWidgets((list) => list.map((w) => ({ ...w, period })));
    toast.success(t.dash.widgets.appliedAll);
  };
  // O mesmo recorte da frota em todos os cartões de /dashboard/widget (os de endpoint próprio têm o seu filtro).
  const applyGroupAll = (group: FleetGroup | null) => {
    setWidgets((list) => list.map((w) => (isWidgetKind(w.kind) ? { ...w, vehicleId: null, group } : w)));
    // Os cartões das preventivas, dos defeitos e do custo guardam o recorte deles à parte: acompanham.
    setBurndownGroup(group);
    setDefectsGroup(group);
    setDefectsLot('');
    setCostGroup(group);
    setCostVehicle(null);
    setCriticalGroup(group);
    toast.success(group ? t.dash.widgets.scope.appliedAll : t.dash.widgets.scope.clearedAll);
  };

  // A leitura da IA recebe os cartões de /dashboard/widget como cada um está (frota, recorte, carro ou os dois
  // lados do Comparar: o mesmo corpo da leitura do cartão) e, à parte, o período e o recorte do cartão das preventivas.
  const readable = useMemo(() => widgets.filter(isWidgetPref), [widgets]);
  const burndownPref = widgets.find((w) => w.kind === 'preventiveBurndown');
  // O mesmo período que o cartão mostra (um mês ou vários), com o mesmo recorte da frota e pacote.
  const burndownPeriod = burndownPref ? resolveWidgetPeriod(burndownPref.period) : undefined;
  const burndownMonth = burndownPeriod?.to.slice(0, 7);
  const burndownFrom = burndownPeriod && burndownMonth && burndownPeriod.from.slice(0, 7) < burndownMonth ? burndownPeriod.from.slice(0, 7) : undefined;
  const burndownCut = useBurndownCut(burndownMonth, burndownFrom);
  const burndownRef: BurndownRef | undefined = burndownMonth
    ? { month: burndownMonth, ...(burndownFrom ? { fromMonth: burndownFrom } : {}), ...burndownGroupParams(burndownCut.group), ...(burndownCut.pkg ? { package: burndownCut.pkg } : {}) }
    : undefined;
  const large = widgets.filter((w) => isLarge(w.kind));
  const regular = widgets.filter((w) => !isLarge(w.kind));
  // Arrastar reordena só dentro do grupo (grandes entre grandes, normais entre normais): as
  // posições do grupo na lista são preenchidas na nova ordem, o resto fica onde está.
  const reorderWithin = (group: IndicatorPref[], keys: string[]) =>
    setWidgets((list) => {
      const ids = new Set(group.map((g) => g.id));
      const byId = new Map(list.map((w) => [w.id, w]));
      const ordered = keys.map((k) => byId.get(k)).filter((w): w is IndicatorPref => !!w);
      let i = 0;
      return list.map((w) => (ids.has(w.id) ? (ordered[i++] ?? w) : w));
    });
  const cardOf = (w: IndicatorPref, i: number, isBig: boolean) => ({
    key: w.id,
    render: (grip: ReactNode) =>
      isWidgetPref(w) ? (
        <IndicatorCard index={i} pref={w} vehicles={vehicles} large={isBig} grip={grip} onPeriod={(period) => update(w.id, { period })} onScope={(scope) => update(w.id, scope)} onCompare={(compare) => update(w.id, { compare })} onApplyGroupAll={applyGroupAll} onRemove={() => remove(w.id)} />
      ) : w.kind === 'preventiveBurndown' ? (
        <PreventiveBurndownCard pref={w} grip={grip} onPeriod={(period) => update(w.id, { period })} onRemove={() => remove(w.id)} />
      ) : w.kind === 'foundDefects' ? (
        <FoundDefectsCard pref={w} grip={grip} onPeriod={(period) => update(w.id, { period })} onRemove={() => remove(w.id)} onApplyGroupAll={applyGroupAll} />
      ) : w.kind === 'maintenanceCost' ? (
        <MaintenanceCostCard pref={w} grip={grip} vehicles={vehicles} onPeriod={(period) => update(w.id, { period })} onRemove={() => remove(w.id)} onApplyGroupAll={applyGroupAll} />
      ) : w.kind === 'criticalCars' ? (
        <CriticalCarsCard pref={w} grip={grip} onPeriod={(period) => update(w.id, { period })} onRemove={() => remove(w.id)} onApplyGroupAll={applyGroupAll} />
      ) : null,
  });
  const [allPeriod, setAllPeriod] = useState<WidgetPeriod>({ preset: 'last30' });
  const [pickerOpen, setPickerOpen] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const sentinelRef = useRef<HTMLSpanElement>(null);
  const [stuck, setStuck] = useState(false);
  // Os cartões buscam os dados depois do "Agora": ao abrir o Dashboard, as ~30 consultas dos
  // indicadores disputavam conexão e banco com o "Agora", que é o que a pessoa vê primeiro, e tudo
  // demorava. Carregam 1,5 s depois do "Agora" (ou antes, se a pessoa rolar até eles).
  // Só depois de o "Agora" chegar: antes disso a página ainda é curta e a seção parece estar na tela.
  const qcNow = useQueryClient();
  const watchNow = useCallback((changed: () => void) => qcNow.getQueryCache().subscribe(() => queueMicrotask(changed)), [qcNow]);
  const nowReady = useSyncExternalStore(watchNow, () => qcNow.getQueryData(['dashboard', 'now']) !== undefined);
  // Até que dia cada fonte tem dado (remessas chegam em dias diferentes): uma linha só no topo da
  // seção explica por que cartões com o mesmo período terminam em dias diferentes.
  const through = useSyncExternalStore(watchNow, () => qcNow.getQueryData<DashboardData>(['dashboard', 'now'])?.dataThrough);
  const throughText = useMemo(() => {
    if (!through) return null;
    const names = t.dash.sections.through;
    const byDay = new Map<string, string[]>();
    // "failures" (fichas) é opcional: sem ele o cabeçalho segue só com as outras fontes.
    for (const key of ['km', 'trips', 'records', 'rescues', 'failures', 'consumptionDiesel', 'consumptionEbus'] as const) {
      const day = through[key] ?? null;
      if (day) byDay.set(day, [...(byDay.get(day) ?? []), names[key]]);
    }
    const days = [...byDay.keys()].sort();
    const parts = days.map((day) => `${byDay.get(day)!.join(', ')} ${names.until} ${fmtDay(day)}`);
    if (!parts.length) return null;
    // Uma linha no cabeçalho (o primeiro e o último dia recebidos); o dia de cada fonte fica na dica.
    const first = days[0]!;
    const last = days[days.length - 1]!;
    const summary = first === last ? `${names.until} ${fmtDay(last)}` : names.span.replace('{a}', fmtDay(first)).replace('{b}', fmtDay(last));
    return { summary, parts };
  }, [through, t]);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const section = sectionRef.current;
    if (!section || near || !nowReady) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    // Espera o "Agora" desenhar os cartões (a altura da página muda) antes de observar; e, com o
    // "Agora" na tela, os indicadores carregam em segundo plano, para estarem prontos quando a pessoa rolar.
    let io: IntersectionObserver | null = null;
    const id = window.setTimeout(() => {
      io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: '200px 0px' });
      io.observe(section);
    }, 400);
    const background = window.setTimeout(() => setNear(true), 1500);
    return () => {
      window.clearTimeout(id);
      window.clearTimeout(background);
      io?.disconnect();
    };
  }, [near, nowReady]);
  // O cabeçalho da seção acompanha a rolagem logo abaixo da barra da página: mede a barra (a altura
  // muda com a tela) e marca quando está preso, para ganhar a sombra que o separa dos cartões.
  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    let top = -1;
    // A barra da página pode montar depois da seção: procura a cada medição.
    const measure = () => {
      const sub = document.querySelector<HTMLElement>('.subheader');
      const next = sub ? (parseFloat(getComputedStyle(sub).top) || 0) + sub.offsetHeight : 0;
      if (next !== top) {
        top = next;
        section.style.setProperty('--ind-sticky-top', `${top}px`);
      }
    };
    const onScroll = () => {
      measure();
      const s = sentinelRef.current;
      if (!s) return;
      const r = section.getBoundingClientRect();
      setStuck(s.getBoundingClientRect().top < top && r.bottom > top + 80);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, []);
  // O seletor global marca o período que todos os cartões compartilham; se divergem, o último aplicado.
  const samePref = (a: WidgetPeriod, b: WidgetPeriod) => a.preset === b.preset && (a.preset !== 'custom' || (a.from === b.from && a.to === b.to));
  const shownAll = widgets.length > 0 && widgets.every((w) => samePref(w.period, widgets[0]!.period)) ? widgets[0]!.period : allPeriod;

  return (
    <section ref={sectionRef} className="dash-section dash-section--indicators" aria-labelledby="dash-indicators">
      <span ref={sentinelRef} className="dash-section__sentinel" aria-hidden />
      <header className={`dash-section__head${stuck ? ' is-stuck' : ''}`}>
        <div>
          <h2 id="dash-indicators">{t.dash.sections.indicators}</h2>
          {throughText && (
            // Uma linha só: de quando a quando há dado. O dia de cada fonte e a explicação ficam na dica (i).
            <span className="dash-section__through">
              <Database size={12} aria-hidden /> <span className="dash-section__through-text">{t.dash.sections.through.lead} {throughText.summary}</span>
              <InfoTip label={t.dash.sections.through.bySource} align="start" className="widget__info">
                <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{t.dash.sections.through.bySource}</span>
                {throughText.parts.map((p) => (
                  <span key={p} className="tp-tip__body">{p}</span>
                ))}
                <span className="tp-tip__body">{t.dash.sections.through.hint}</span>
              </InfoTip>
            </span>
          )}
        </div>
        <div className="dash-section__tools">
          {widgets.length > 1 && (
            <WidgetPeriodPicker
              value={shownAll}
              label={t.dash.widgets.applyAll}
              title={t.dash.widgets.applyAllHint}
              className="ind-apply"
              // Cada cartão compara com os dias antes do seu último dia com dado: não há um
              // intervalo único para dizer aqui. O de cada um fica no painel do próprio cartão.
              noCompare
              onChange={(p) => {
                setAllPeriod(p);
                applyAll(p);
              }}
            />
          )}
          <button type="button" className="dash-widgets__add" onClick={() => setPickerOpen(true)}>
            <SlidersHorizontal size={14} aria-hidden />
            <span>{t.dash.widgets.pick.title}</span>
          </button>
        </div>
      </header>

      {!near && widgets.length > 0 && (
        <div className="ind-deferred">
          <ChartLoading />
        </div>
      )}
      {near && (
      <IndicatorsReading
        widgets={readable}
        burndown={burndownRef}
        onPick={(kind) => document.querySelector(`.ind-card[data-kind="${kind}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
      />
      )}
      {pickerOpen && <IndicatorPicker current={widgets.map((w) => w.kind)} onClose={() => setPickerOpen(false)} onApply={applyKinds} onReset={resetAll} />}
      {widgets.length === 0 && <p className="dash-widgets__empty">{t.dash.widgets.empty}</p>}
      {near && large.length > 0 && (
        <div className="ind-grid ind-grid--large" data-count={large.length}>
          <SortableList grid order={large.map((w) => w.id)} onReorder={(keys) => reorderWithin(large, keys)} items={large.map((w, i) => cardOf(w, i, true))} />
        </div>
      )}
      {near && regular.length > 0 && (
        <div className="ind-grid">
          <SortableList grid order={regular.map((w) => w.id)} onReorder={(keys) => reorderWithin(regular, keys)} items={regular.map((w, i) => cardOf(w, i, false))} />
        </div>
      )}
    </section>
  );
}

/**
 * Modal "Escolher indicadores": a lista completa, um checkbox por indicador (marcado = está no
 * painel), em dois grupos conforme o tamanho do cartão. Repetir um indicador é impossível por
 * construção. "Aplicar" grava; "Cancelar" descarta. "Restaurar padrão" pede um segundo clique e
 * devolve o painel inteiro ao padrão do sistema.
 */
function IndicatorPicker({ current, onClose, onApply, onReset }: { current: IndicatorKind[]; onClose: () => void; onApply: (kinds: IndicatorKind[]) => void; onReset: () => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<Set<IndicatorKind>>(() => new Set(current.filter(isAvailable)));
  const availableCount = INDICATOR_KINDS.filter(isAvailable).length;
  const [armed, setArmed] = useState(false);
  const toggle = (k: IndicatorKind) =>
    setDraft((d) => {
      const next = new Set(d);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const shown = current.filter(isAvailable);
  const dirty = draft.size !== new Set(shown).size || shown.some((k) => !draft.has(k));
  const groups = [
    // "· 2 por linha" some no celular, onde todo cartão fica um por linha.
    { key: 'large', label: t.dash.widgets.pick.large, layout: t.dash.widgets.pick.largeLayout, kinds: INDICATOR_KINDS.filter((k) => isLarge(k) && isAvailable(k)) },
    { key: 'regular', label: t.dash.widgets.pick.regular, layout: t.dash.widgets.pick.regularLayout, kinds: INDICATOR_KINDS.filter((k) => !isLarge(k) && isAvailable(k)) },
    // Os que ainda não têm dado ficam juntos no fim, com o aviso uma vez só, no título do grupo.
    { key: 'soon', label: t.dash.widgets.pick.soonGroup, layout: '', kinds: INDICATOR_KINDS.filter((k) => !isAvailable(k)) },
  ].filter((g) => g.kinds.length > 0);
  return (
    <Modal
      open
      onClose={onClose}
      title={t.dash.widgets.pick.title}
      description={t.dash.widgets.pick.hint}
      width={640}
      className="ind-pick-modal"
      footer={
        <>
          <button
            type="button"
            className={`tp-btn tp-btn--ghost ind-pick__reset${armed ? ' is-armed' : ''}`}
            title={t.dash.widgets.pick.resetHint}
            onClick={() => {
              if (!armed) {
                setArmed(true);
                return;
              }
              onReset();
              onClose();
            }}
          >
            <RotateCcw size={14} aria-hidden /> {armed ? t.dash.widgets.pick.resetConfirm : t.dash.widgets.pick.reset}
          </button>
          <span className="ind-pick__spacer" />
          <button type="button" className="tp-btn tp-btn--secondary" onClick={onClose}>{t.dash.widgets.pick.cancel}</button>
          <button
            type="button"
            className="tp-btn tp-btn--primary"
            disabled={!dirty}
            onClick={() => {
              onApply(INDICATOR_KINDS.filter((k) => draft.has(k)));
              onClose();
            }}
          >
            {t.dash.widgets.pick.apply}
          </button>
        </>
      }
    >
      <div className="ind-pick">
        {groups.map((g) => (
          <section key={g.key} className={`ind-pick__group${g.key === 'soon' ? ' ind-pick__group--soon' : ''}`}>
            <h3 className="ind-pick__group-title">
              {g.key === 'soon' && <Clock size={13} aria-hidden />}
              {g.label}
              {g.layout && <span className="ind-pick__layout"> · {g.layout}</span>}
            </h3>
            <ul className="ind-pick__list">
              {g.kinds.map((k) =>
                isAvailable(k) ? (
                  <li key={k}>
                    <label className={`ind-pick__item${draft.has(k) ? ' is-on' : ''}`}>
                      <input type="checkbox" checked={draft.has(k)} onChange={() => toggle(k)} />
                      <span className="ind-pick__text">
                        <b>{t.dash.widgets.kinds[k].label}</b>
                        <small>{t.dash.widgets.kinds[k].hint}</small>
                      </span>
                    </label>
                  </li>
                ) : (
                  // Ainda sem dado para mostrar: à vista, para a pessoa saber que existe, mas sem marcar.
                  <li key={k}>
                    <div className="ind-pick__item is-soon" title={t.dash.widgets.pick.soonHint}>
                      <span className="ind-pick__text">
                        <b>{t.dash.widgets.kinds[k].label}</b>
                        <small>{t.dash.widgets.kinds[k].hint}</small>
                      </span>
                    </div>
                  </li>
                ),
              )}
            </ul>
          </section>
        ))}
        <p className="ind-pick__count tp-muted">{t.dash.widgets.pick.count.replace('{n}', String(draft.size)).replace('{t}', String(availableCount))}</p>
      </div>
    </Modal>
  );
}

function IndicatorCard({
  index,
  pref,
  vehicles,
  large = false,
  grip,
  onPeriod,
  onScope,
  onCompare,
  onApplyGroupAll,
  onRemove,
}: {
  index: number;
  pref: WidgetPref;
  vehicles: DashboardVehicle[];
  large?: boolean;
  /** Alça de arrastar, vinda da lista reordenável. */
  grip?: ReactNode;
  onPeriod: (p: WidgetPeriod) => void;
  onScope: (scope: { vehicleId: string | null; group: FleetGroup | null }) => void;
  /** Liga, desliga ou troca o par do modo Comparar (salvo na conta, no próprio cartão). */
  onCompare: (compare: CompareMode) => void;
  onApplyGroupAll: (group: FleetGroup | null) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const meta = t.dash.widgets.kinds[pref.kind];
  const iaOn = useIa().status?.enabled ?? false;
  const [iaOpen, setIaOpen] = useState(false);
  const [impactOpen, setImpactOpen] = useState(false);
  const { from, to } = resolveWidgetPeriod(pref.period);
  const vehicleId = pref.vehicleId ?? null;
  // A análise por carro existe para os dois indicadores da frota inteira.
  const impactKind = pref.kind === 'mkbf' || pref.kind === 'availability' ? pref.kind : null;
  // Recorte da frota: vale quando não há um carro escolhido e o indicador é medido carro a carro.
  // Os medidos por linha, e os que a API disser que não dá para recortar, seguem com a frota
  // inteira, e o cartão avisa.
  const group = vehicleId ? null : normalizeGroup(pref.group);
  const byLine = BY_LINE.includes(pref.kind);
  const [unsupported, setUnsupported] = useState(false);
  const grouped = !!group && !byLine && !unsupported;
  const gq = grouped ? groupQuery(group) : '';
  const query = useQuery({
    queryKey: ['dashboard', 'widget', pref.kind, from, to, vehicleId, gq],
    queryFn: () => api.get<WidgetData>(`/dashboard/widget?kind=${pref.kind}&from=${from}&to=${to}${vehicleId ? `&vehicleId=${vehicleId}` : ''}${gq}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
  const failed = useQueryFailed(query);
  const w = failed ? undefined : query.data;
  useEffect(() => {
    if (w?.scopeUnsupported) setUnsupported(true);
  }, [w?.scopeUnsupported]);
  const fleetOnlyNotice = !!group && (byLine || unsupported);
  // Modo Comparar (Disponibilidade, MKBF, Quebras): dois lados da frota no lugar do número único.
  const compareOk = (COMPARE_KINDS as readonly string[]).includes(pref.kind) && !vehicleId;
  const compareMode: CompareMode = { on: !!pref.compare?.on, pair: pref.compare?.pair === 'lot' ? 'lot' : 'tech' };
  const comparing = compareOk && compareMode.on;
  const cmp = useCompareData(pref.kind, from, to, grouped ? group : null, compareMode.pair, comparing);
  const chartRef = useRef<HTMLDivElement>(null);
  const seen = useSeen(chartRef);
  // Período sem dado: a API recuou para o dia mais recente com dado. O cartão diz qual dia mostra
  // ("dados de 08/12"); sem toast, que se repetia a cada visita e cobria a tela.

  // Indicador medido pelo próprio sistema, num período anterior ao primeiro registro (ou sem
  // registro nenhum): não há número a mostrar, e o cartão diz desde quando há.
  const beforeSystem = !!w && w.systemSince !== undefined && (w.systemSince === null || resolveWidgetPeriod(pref.period).to < w.systemSince);
  // Viagens cumpridas é da linha: por carro não existe.
  const fleetOnly = pref.kind === 'tripsDone' && !!vehicleId;
  // O sistema já mede o indicador e o período pedido é anterior ao primeiro registro: é período sem
  // dado, com o texto de todo cartão. "Disponível após a implantação" fica só para quem nunca mediu.
  const beforeFirstRecord = beforeSystem && !!w?.systemSince;
  const blank = beforeSystem || fleetOnly || !!w?.neverHadData;
  const value = w && !blank ? formatValue(w.value, w.unit) : null;
  const delta = w && w.value !== null && w.previous !== null && w.previous !== 0 ? ((w.value - w.previous) / Math.abs(w.previous)) * 100 : null;
  // Abaixo de 0,05% a variação aparece como "0,0%": traço neutro, sem seta.
  const deltaFlat = delta !== null && Math.abs(delta) < 0.05;
  const deltaTone = delta === null || deltaFlat ? 'neutral' : delta > 0 === (w?.higherIsBetter ?? true) ? 'good' : 'danger';
  // Disponibilidade operacional: a meta vem da API (93% das horas exigidas, diesel e elétrico).
  // MKBF: a meta também vem da API, e só existe quando o recorte tem uma tecnologia só (5.000 km no
  // diesel, 10.000 km no elétrico). Na frota com as duas não há meta única: o cartão mostra o MKBF
  // de cada tecnologia contra a meta dela (`mkbfByTechnology`), sem selo no número e sem linha no gráfico.
  const target = pref.kind === 'mkbf' ? (w?.mkbfTarget ?? null) : pref.kind === 'availability' ? availabilityTargetPct(w) : null;
  const byTech = pref.kind === 'mkbf' && !comparing && w && !blank && w.value !== null && target === null ? (w.mkbfByTechnology ?? []) : [];
  const targetTone = target !== null && w?.value !== null && w?.value !== undefined ? (w.value >= target ? 'good' : 'danger') : 'neutral';
  // O corpo segue o período PEDIDO assim que a pessoa troca (para o véu aparecer na hora em todo
  // cartão); só depois de a resposta chegar, se a API recuou, ele passa para o período mostrado de fato.
  const settled = w && !query.isPlaceholderData;
  const usedFrom = settled && w.fellBack ? w.used.from : from;
  const usedTo = settled && w.fellBack ? w.used.to : to;
  // A nota abaixo do número, em texto: o que a tela mostra e o title, para quando a nota corta.
  // Quando quem parou antes foram as fichas de quebra (o km já chegou além), o cartão diz "fichas até dd/mm".
  const fallbackText = w?.fellBack && !blank && w.value !== null ? (w.fellBackBy === 'fichas' ? t.dash.widgets.fichasUntil : t.dash.widgets.dataOf).replace('{d}', fmtDay(w.used.to)) : '';
  // Os corpos com consulta própria (MKBF, Disponibilidade, Tempo parado) buscam o dado antes de o
  // cartão aparecer: o gráfico só é desenhado na tela (para a animação ser vista), mas já com o dado,
  // sem loader com o cartão à vista.
  const qc = useQueryClient();
  const detail = w?.detail;
  useEffect(() => {
    if (seen || !settled || grouped || vehicleId || comparing) return;
    const shrunk = sparseRange(from, to, usedFrom, usedTo);
    if (pref.kind === 'mkbf') void qc.prefetchQuery(mkbfSeriesQuery(shrunk ? from : usedFrom, shrunk ? to : usedTo));
    if (pref.kind === 'availability') {
      if (usedFrom === usedTo) void qc.prefetchQuery(availabilityHoursQuery(usedTo));
      else void qc.prefetchQuery(availabilityDaysQuery(usedFrom, usedTo));
      void qc.prefetchQuery(downtimeQuery(usedFrom, usedTo));
    }
    if (pref.kind === 'downtime' && !detail?.startsWith('estimado')) void qc.prefetchQuery(downtimeQuery(usedFrom, usedTo));
  }, [seen, settled, grouped, vehicleId, comparing, pref.kind, from, to, usedFrom, usedTo, detail, qc]);
  const noteMain = fleetOnly
    ? 'disponível só para a frota'
    : beforeFirstRecord
      ? t.dash.widgets.noData
      : w?.neverHadData || beforeSystem
        ? t.dash.widgets.notStarted
        : w && w.value === null
          ? (w.detail ?? t.dash.widgets.noData)
          : w
            ? (w.detail ?? meta.hint)
            : '';
  const scopeText = fleetOnlyNotice ? (byLine ? t.dash.widgets.scope.byLineNote : t.dash.widgets.scope.notPerCarNote) : '';
  // Disponibilidade operacional: o detalhe da API já abre com as horas por carro ("≈ 20,4 h/dia por carro · …"),
  // que vão em negrito; o resto do detalhe segue normal.
  const perCarCut = pref.kind === 'availability' && noteMain.startsWith('≈ ') ? noteMain.indexOf(' · ') : -1;
  const perCarText = perCarCut > 0 ? noteMain.slice(0, perCarCut) : '';
  const noteRest = perCarCut > 0 ? noteMain.slice(perCarCut + 3) : noteMain;
  const noteText = [fallbackText, noteMain, scopeText].filter(Boolean).join(' · ');

  return (
    <article data-kind={pref.kind} className={`ind-card${large ? ' ind-card--large' : ''} widget--${deltaTone}${query.isFetching ? ' is-refreshing' : ''}${query.isPlaceholderData ? ' is-stale' : ''}`} aria-label={meta.label}>
      <div className="widget__head">
        <span className="widget__title">
          {grip}
          {/* O title é o nome inteiro, para quando o rótulo corta; a dica fica no (i) ao lado. */}
          <span className="tp-kpi__label" title={meta.label}><span className="widget__title-text">{meta.label}</span></span>
          {/* Item 2: objetivo e fórmula do indicador, no mesmo (i) das etapas do Fluxo da garagem. */}
          <InfoTip label={`${t.dash.widgets.about.title}: ${meta.label}`} align={index % 3 === 0 ? 'start' : index % 3 === 2 ? 'end' : 'center'} className="widget__info">
            <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{meta.label}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.goal}:</b> {t.dash.widgets.about[pref.kind].goal}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.formula}:</b> {t.dash.widgets.about[pref.kind].formula}</span>
            {pref.kind === 'mkbf' && <span className="tp-tip__body"><b>{t.dash.widgets.mkbfTargetWord}:</b> {mkbfTargetHint(t.dash.widgets.mkbfTargetAbout)}</span>}
          </InfoTip>
        </span>
        <span className="ind-card__range tp-muted" title={rangeLabel(usedFrom, usedTo)}>{rangeLabel(usedFrom, usedTo)}</span>
        {/* A leitura da ia.Transppass fica no cabeçalho, ao lado do fechar: a barra de filtros cabe numa linha. */}
        {iaOn && <CardIaButton open={iaOpen} onToggle={() => setIaOpen((v) => !v)} />}
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm widget__remove" onClick={onRemove} aria-label={t.dash.widgets.remove} title={t.dash.widgets.remove}>
          <X size={14} aria-hidden />
        </button>
      </div>
      <div className="widget__filters">
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} previousRange={settled ? (w.previousRange ?? null) : null} />
        {/* Indicador que não aceita recorte: o seletor diz "Toda a frota", que é o que o número mede. */}
        <WidgetFleetPicker vehicleId={vehicleId} group={fleetOnlyNotice ? null : group} vehicles={vehicles} count={grouped && !query.isPlaceholderData ? (w?.scope?.vehicles ?? null) : null} showCount={!fleetOnlyNotice} onChange={onScope} onApplyAll={onApplyGroupAll} />
        {compareOk && <CompareControls mode={compareMode} onChange={onCompare} />}
        {impactKind && !vehicleId && !grouped && !comparing && !w?.neverHadData && (
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm widget__impact" onClick={() => setImpactOpen(true)} title="Quais carros mais pesaram no indicador">
            <Sparkles size={14} aria-hidden /> Impacto por carro
          </button>
        )}
        {/* Cartão pequeno em fileira estreita: o período mostrado desce para a segunda linha dos filtros (o CSS
            escolhe qual das duas cópias aparece), e o cabeçalho fica só com o título. */}
        {!large && <span className="ind-card__range ind-card__range--row tp-muted" aria-hidden>{rangeLabel(usedFrom, usedTo)}</span>}
      </div>

      {comparing ? (
        <CompareBlocks c={cmp} />
      ) : (
      <>
      <div className="ind-card__headline">
        {query.isPending && !w && !failed ? <span className="skeleton widget__sk" /> : <strong className="ind-card__value">{value ?? '—'}</strong>}
        {w && !blank && w.value !== null && <span
          className={`dash-kpi__delta dash-kpi__delta--${deltaTone}`}
          title={w.previousRange ? (w.fellBack ? t.dash.widgets.vsPreviousHintShort : t.dash.widgets.vsPreviousHint).replace('{r}', rangeLabel(w.previousRange.from, w.previousRange.to)) : undefined}
        >
          {delta === null || deltaFlat ? <Minus size={14} aria-hidden /> : delta > 0 ? <ArrowUpRight size={14} aria-hidden /> : <ArrowDownRight size={14} aria-hidden />}
          {delta === null ? '' : `${formatDelta(delta)} `}
          <em>
            {delta !== null
              ? t.dash.widgets.vsPrevious
              : w.previous === 0 && w.unit === 'count'
                ? t.dash.widgets.zeroPrevious
                : // Tempo parado: o período anterior existe, mas nenhuma OS foi liberada nele.
                  pref.kind === 'downtime' && w.previous === null && w.previousRange
                  ? t.dash.widgets.noPreviousReleased
                  : t.dash.widgets.noPrevious}
          </em>
        </span>}
        {target !== null && w && w.value !== null && (
          <span className={`tp-badge ${targetTone === 'good' ? 'tp-badge--success' : targetTone === 'danger' ? 'tp-badge--danger' : ''}`} title={pref.kind === 'availability' ? t.dash.widgets.availTargetHint : mkbfTargetHint(t.dash.widgets.mkbfTargetHint)}>
            {t.dash.widgets.target.replace('{v}', (pref.kind === 'mkbf' ? formatValue(target, 'km') : formatTargetPct(target)) ?? '')}
          </span>
        )}
      </div>
      <span className="tp-kpi__note ind-card__note" title={noteText || undefined}>
        {fallbackText && <b className="widget__fallback">{fallbackText} · </b>}
        {perCarText && <><b>{perCarText}</b>{noteRest ? ' · ' : ''}</>}
        {noteRest}
        {/* Recorte pedido num indicador que não dá para recortar: o número é o da frota inteira, e a nota diz. */}
        {scopeText && <span className="ind-card__note-scope">{noteMain ? ' · ' : ''}{scopeText}</span>}
      </span>
      {/* Aviso do sistema sobre o dado do período (ex.: mudou a forma de lançar as quebras). */}
      {w?.notes?.map((n) => (
        <span key={n} className="ind-card__data-note" title={n}>
          <Info size={14} aria-hidden />
          <span>{n}</span>
        </span>
      ))}
      </>
      )}

      <div className="ind-card__chart" ref={chartRef}>
        {impactOpen && impactKind && <ImpactModal kind={impactKind} label={meta.label} period={pref.period} onClose={() => setImpactOpen(false)} />}
        {iaOn && iaOpen && <CardReading pref={pref} label={meta.label} group={group} compare={comparing ? compareMode.pair : null} onClose={() => setIaOpen(false)} />}
        {/* MKBF da frota com diesel e elétrico: sem meta única. Cada tecnologia com o seu MKBF e a sua meta,
            na faixa acima do gráfico (a mesma da "Frota apta" no cartão da Disponibilidade). */}
        {byTech.length > 0 && (
          <div className="ind-card__foot ind-card__foot--top mkbf-tech" role="list" aria-label={t.dash.widgets.mkbfByTech}>
            {byTech.map((r) => {
              const name = MKBF_TECHNOLOGY_LABELS[r.technology];
              const goal = formatValue(r.target, 'km') ?? '';
              return (
                <span key={r.technology} className="mkbf-tech__item" role="listitem">
                  <b className="mkbf-tech__name">{name}</b>
                  {r.mkbf !== null ? (
                    <span className="mkbf-tech__value"><b>{formatValue(r.mkbf, 'km')}</b></span>
                  ) : (
                    // Sem quebra no período não há km ÷ quebras: o texto diz, sem número inventado.
                    <span className="mkbf-tech__value">{r.breakdowns === 0 && r.kmTraveled > 0 ? t.dash.widgets.mkbfTechNoBreakdown : t.dash.widgets.mkbfTechNoData}</span>
                  )}
                  <span
                    className={`tp-badge${r.onTarget === true ? ' tp-badge--success' : r.onTarget === false ? ' tp-badge--danger' : ''}`}
                    title={r.onTarget === null ? mkbfTargetHint(t.dash.widgets.mkbfTargetHint) : (r.onTarget ? t.dash.widgets.mkbfTechOn : t.dash.widgets.mkbfTechBelow).replace('{t}', name).replace('{v}', goal)}
                  >
                    {t.dash.widgets.target.replace('{v}', goal)}
                  </span>
                </span>
              );
            })}
          </div>
        )}
        {/* Todo gráfico tem loader: no primeiro carregamento (ChartLoading) e na troca de período ou
            escopo (o véu sobre o dado anterior). Os corpos com consulta própria já põem o seu véu. */}
        {comparing ? (
          // O modo Comparar põe o seu véu (troca de período ou de par) e desenha quando o cartão aparece.
          seen ? <CompareChart c={cmp} label={meta.label} /> : <ChartLoading />
        ) : (
        <RefreshVeil active={query.isPlaceholderData && !hasOwnVeil(pref.kind, vehicleId ?? (grouped ? 'recorte' : null))} delay={0}>
          {fleetOnly ? (
            <NoSeries text={t.dash.widgets.fleetOnly} />
          ) : beforeFirstRecord ? (
            <NoSeries text={t.dash.widgets.noChart} />
          ) : beforeSystem ? (
            <NoSeries text={t.dash.widgets.startsWith[pref.kind as keyof typeof t.dash.widgets.startsWith] ?? t.dash.widgets.startsWith.default} />
          ) : !seen ? (
            // O gráfico só é desenhado quando o cartão aparece na tela, para a animação de entrada ser vista.
            <ChartLoading />
          ) : (
            <Body pref={pref} w={w} failed={failed} onRetry={() => void query.refetch()} retrying={query.isFetching} from={usedFrom} to={usedTo} askedFrom={from} askedTo={to} vehicleId={vehicleId} gq={gq} />
          )}
        </RefreshVeil>
        )}
      </div>
      {/* Causa externa provável (chuva forte ou trânsito pesado no pico), calculada no servidor. Fica
          abaixo do gráfico: acima, empurrava só este gráfico para baixo e os da mesma linha desalinhavam. */}
      {(w?.weatherNotes?.length || w?.trafficNotes?.length) && !query.isPlaceholderData && !comparing ? (
        <div className="ind-card__ext-notes">
          {w?.weatherNotes?.map((n) => (
            <span key={n} className="ind-card__data-note" title={n}>
              <CloudRain size={14} aria-hidden />
              <span>{n}</span>
            </span>
          ))}
          {w?.trafficNotes?.map((n) => (
            <span key={n} className="ind-card__data-note" title={n}>
              <TrafficCone size={14} aria-hidden />
              <span>{n}</span>
            </span>
          ))}
        </div>
      ) : null}
    </article>
  );
}

/** Corpos que buscam o próprio dado e já mostram o véu na troca (a série do widget não é o que eles desenham). */
function hasOwnVeil(kind: WidgetKind, vehicleId: string | null): boolean {
  if (kind === 'topFailures') return true;
  if ((kind === 'mkbf' || kind === 'availability' || kind === 'downtime') && !vehicleId) return true;
  return false;
}

const spanDays = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/** Vários dias pedidos, e o dado (`from`–`to`, dentro do pedido) cobre menos da metade deles. */
function sparseRange(askedFrom: string, askedTo: string, from: string, to: string): boolean {
  const asked = spanDays(askedFrom, askedTo);
  return asked > 1 && from >= askedFrom && to <= askedTo && spanDays(from, to) * 2 < asked;
}

/**
 * A série por dia nos dias pedidos, quando a API encurtou o período (ver `sparseRange`): o ponto
 * desse dia vem da série (quando ela já é por dia) ou é o próprio número do cartão; os outros dias
 * ficam em branco.
 */
function spreadDays(w: WidgetData, from: string, to: string, day: string | null): WidgetSeries {
  const byKey = w.series?.bucket === 'day' ? new Map(w.series.points.map((p) => [p.key, p])) : null;
  const points: WidgetSeries['points'] = [];
  for (let d = from; d <= to; d = shiftDays(d, 1)) {
    const p = byKey?.get(d);
    points.push(p ? p : { key: d, value: d === day ? w.value : null });
  }
  return { bucket: 'day', points };
}

/** O corpo de cada tipo: os grandes e os de corpo próprio têm o seu; o resto é a série genérica. */
function Body({ pref, w, failed, onRetry, retrying, from, to, askedFrom, askedTo, vehicleId, gq }: { pref: WidgetPref; w: WidgetData | undefined; failed: boolean; onRetry: () => void; retrying: boolean; from: string; to: string; askedFrom: string; askedTo: string; vehicleId: string | null; gq: string }) {
  const { t } = useI18n();
  const meta = t.dash.widgets.kinds[pref.kind];
  // Com recorte da frota, os corpos próprios (que leem a frota inteira) dão lugar à série do recorte.
  const grouped = gq !== '';
  // Período de vários dias que a API encurtou para menos da metade (os "Últimos 7 dias" com dado só
  // no primeiro dia): o gráfico segue por dia, com o eixo nos dias pedidos e os dias sem dado em
  // branco. Gráfico por hora só quando a pessoa pede um dia (Hoje, Ontem).
  const collapsed = sparseRange(askedFrom, askedTo, from, to);
  // Indicador que nunca teve dado: uma frase só, dizendo de onde o dado vai vir.
  if (w?.neverHadData) return <NoSeries text={t.dash.widgets.startsWith[pref.kind as keyof typeof t.dash.widgets.startsWith] ?? t.dash.widgets.startsWith.default} />;
  switch (pref.kind) {
    case 'mkbf':
      if (grouped) break;
      if (collapsed && vehicleId) break;
      return <MkbfBody from={collapsed ? askedFrom : from} to={collapsed ? askedTo : to} through={to} vehicleId={vehicleId} series={w?.series ?? null} target={w?.mkbfTarget ?? null} />;
    case 'availability':
      if (grouped) break;
      return <AvailabilityBody from={from} to={to} vehicleId={vehicleId} series={w?.series ?? null} targetPct={availabilityTargetPct(w)} />;
    case 'topFailures':
      // O período PEDIDO: a rota encurta e escolhe o período anterior pela mesma regra do número da frente.
      return <TopFailuresBody from={askedFrom} to={askedTo} scope={gq} vehicleId={vehicleId} />;
    case 'downtime':
      if (grouped) break;
      // Tempo parado estimado (sem OS liberada pelo sistema no período): não há divisão por etapa, vai a série do período.
      if (!vehicleId && !w?.detail?.startsWith('estimado')) return <DowntimeBody from={from} to={to} />;
      break;
    case 'breakdowns':
      // Quebras: as barras com a média móvel, como o gráfico que o cliente já conhecia (por hora, dia); por mês, a série genérica.
      if (w?.series && w.series.bucket !== 'month' && !collapsed) {
        return (
          <EventsPerDayChart
            data={w.series.points.map((p) => ({ date: w.series!.bucket === 'hour' ? `${from}T${p.key}` : p.key, count: p.value ?? 0 }))}
            bucket={w.series.bucket === 'hour' ? 'hour' : 'day'}
          />
        );
      }
      break;
  }
  if (!w) return <ChartLoadingOr failed={failed} onRetry={onRetry} busy={retrying} />;
  // O número do cartão só vale como ponto do gráfico quando o dado é de um dia só.
  const spread = collapsed && w.series ? spreadDays(w, askedFrom, askedTo, from === to ? to : null) : w.series;
  // MKBF de um recorte (ou de um carro): o do dia some nos dias sem quebra; a linha é o acumulado do período.
  const cumulative = pref.kind === 'mkbf' && !!spread && spread.bucket !== 'month' && spread.bucket !== 'hour';
  // Tempo parado de um carro, de um recorte ou estimado: a média do dia só existe no dia em que
  // saiu OS (ou houve quebra); a linha é a média acumulada no período, ponderada pelo dia.
  const downtimeCumulative = pref.kind === 'downtime' && !!spread && spread.bucket !== 'month' && spread.bucket !== 'hour';
  const series = cumulative ? cumulativeMkbf(spread) : downtimeCumulative ? cumulativeAverage(spread, ['workOrders', 'quebras']) : spread;
  if (!series || series.points.every((p) => p.value === null)) {
    // Consumo num recorte (ou carro) sem carro da tecnologia do cartão: o gráfico diz por quê.
    const why = (pref.kind === 'consumptionDiesel' || pref.kind === 'consumptionEbus') && w.value === null && w.detail ? w.detail : null;
    return <NoSeries text={why ? why.charAt(0).toUpperCase() + why.slice(1) : undefined} />;
  }
  // Um dia pedido num indicador sem leitura por hora: a API manda os 7 dias até ele; a legenda avisa.
  const single = askedFrom === askedTo && series.bucket === 'day';
  const context = single ? t.dash.widgets.seriesContext.replace('{d}', fmtDay(to)) : undefined;
  const contextLong = single ? t.dash.widgets.seriesContextLong.replace('{d}', fmtDay(to)) : undefined;
  // MKBF: a meta do recorte vem da API; recorte com diesel e elétrico não tem (gráfico sem a linha).
  const target = pref.kind === 'mkbf' ? (w.mkbfTarget ?? null) : grouped && pref.kind === 'availability' ? availabilityTargetPct(w) : null;
  // OS abertas com o histórico cortado: o número soma as OS do sistema até o fim do período e o
  // gráfico vai até o corte. Quando as barras não fecham com o número, a legenda não dá outro total.
  const noTotal = !!w.systemThrough && !!w.series && w.series.points.reduce((s, p) => s + (p.value ?? 0), 0) !== w.value;
  const chart = <WidgetSeriesChart series={series} unit={w.unit} label={cumulative ? t.dash.widgets.mkbfCumulative : downtimeCumulative ? t.dash.widgets.downtimeCumulative : meta.label} format={(v) => formatValue(v, w.unit) ?? ''} note={context} noteLong={contextLong} through={to} target={target} noTotal={noTotal} />;
  // Frota apta na saída: os carros do dia (o último do período) ficam a um clique, para a oficina conferir.
  if (pref.kind === 'fleetReady' && !vehicleId && !grouped) {
    return (
      <>
        {chart}
        <AvailabilityCarsFoot day={to} />
      </>
    );
  }
  return chart;
}

/**
 * Tempo parado: a rosca por etapa (o que segurou o carro) com a média por
 * carro parado e, por clique, os carros com as horas de cada um (item 4).
 */
function DowntimeBody({ from, to }: { from: string; to: string }) {
  const { t } = useI18n();
  const query = useQuery({
    queryKey: ['dashboard', 'downtime', from, to],
    queryFn: () => api.get<DashboardDowntime>(`/dashboard/downtime?from=${from}&to=${to}`),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
  const failed = useQueryFailed(query);
  const d = failed ? undefined : query.data;
  const [drill, setDrill] = useState<{ cause: DowntimeCause | null } | null>(null);
  const perCar = d ? Object.fromEntries(d.perCause.map((p) => [p.cause, { vehicles: p.vehicles, avgMinutes: p.avgMinutesPerVehicle }])) : undefined;
  if (!d) return <ChartLoadingOr failed={failed} onRetry={() => void query.refetch()} busy={query.isFetching} />;
  if (d.totalDowntimeMinutes === 0) return <NoSeries />;
  return (
    <>
      <RefreshVeil active={query.isPlaceholderData} delay={0}>
        <DowntimeDonut
          data={d.downtimeByCause}
          totalMinutes={d.totalDowntimeMinutes}
          perCar={perCar}
          onPick={(cause) => setDrill({ cause })}
          center={
            d.avgMinutesPerVehicle !== null ? (
              <>
                <span className="donut__big">{formatHours(d.avgMinutesPerVehicle)}</span>
                <span className="donut__small">{t.dash.downtimePerCar}</span>
              </>
            ) : undefined
          }
        />
      </RefreshVeil>
      {d.vehicleCount > 0 && (
        <div className="ind-card__foot">
          <span className="tp-muted">
            {formatHours(d.totalDowntimeMinutes)} {t.dash.downtimeTotalOf} {formatNumber(d.vehicleCount)} {t.dash.downtimeCars}
          </span>
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setDrill({ cause: null })}>
            {t.dash.downtimeSeeCars}
          </button>
        </div>
      )}
      {drill && <DowntimeCarsDrawer data={d} cause={drill.cause} onCause={(cause) => setDrill({ cause })} onClose={() => setDrill(null)} rangeText={rangeLabel(from, to)} />}
    </>
  );
}
