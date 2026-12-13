import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, CloudRain, Info, Minus, RotateCcw, SlidersHorizontal, Sparkles, TrafficCone, X } from 'lucide-react';
import {
  INDICATOR_KINDS,
  INDICATOR_LARGE_KINDS,
  isWidgetKind,
  type DashboardDowntime,
  type DashboardVehicle,
  type DashboardWidget,
  type DashboardWidgetPref,
  type DowntimeCause,
  type IndicatorKind,
  type PreventiveBurndown,
  type WidgetKind,
  type WidgetPeriod,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { rangeLabel } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { useUiPref, useUiState } from '@/features/auth/use-ui-pref';
import { useAuth } from '@/features/auth/use-auth';
import { toast } from '@/lib/toast';
import { InfoTip } from '@/components/ui/info-tip';
import { Modal } from '@/components/ui/modal';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { CCO_LOTS, type CcoLot } from '@/components/ui/car-code';
import { DowntimeDonut, EventsPerDayChart, WidgetSeriesChart } from '@/components/charts/charts';
import { AVAILABILITY_TARGET, AvailabilityBody, ChartLoading, MKBF_TARGET, MkbfBody, NoSeries } from './chart-cards';
import { TopFailuresBody } from './top-failures';
import { AvailabilityCarsFoot } from './availability-cars';
import { DowntimeCarsDrawer, formatHours } from './downtime-cars';
import { WidgetPeriodPicker, WidgetScopePicker, fmtDay, formatValue, resolveWidgetPeriod } from './widgets';
import { SortableList } from '@/components/ui/sortable-cards';
import { CardReading, IndicatorsReading, type BurndownRef } from './indicators-reading';
import { ImpactModal } from './impact-modal';
import { PreventiveBurndownCard } from './preventive-burndown';
import { FoundDefectsCard } from './found-defects';
import { IaBot } from '@/features/ia/ia-mark';
import { useIa } from '@/features/ia/ia.context';

/** O painel de quem ainda não montou o seu: os quatro grandes (2 + 2) e os que o cliente mais olha. */
const DEFAULT_INDICATORS: DashboardWidgetPref[] = [
  { id: 'w-mkbf', kind: 'mkbf', period: { preset: 'thisMonth' } },
  { id: 'w-availability', kind: 'availability', period: { preset: 'today' } },
  { id: 'w-preventiveBurndown', kind: 'preventiveBurndown', period: { preset: 'thisMonth' } },
  { id: 'w-foundDefects', kind: 'foundDefects', period: { preset: 'last30' } },
  { id: 'w-breakdowns', kind: 'breakdowns', period: { preset: 'last30' } },
  { id: 'w-lostTrips', kind: 'lostTrips', period: { preset: 'thisMonth' } },
  { id: 'w-downtime', kind: 'downtime', period: { preset: 'last30' } },
  { id: 'w-rescues', kind: 'rescues', period: { preset: 'thisMonth' } },
  { id: 'w-woOpened', kind: 'woOpened', period: { preset: 'thisMonth' } },
  { id: 'w-topFailures', kind: 'topFailures', period: { preset: 'last30' } },
];

/**
 * Indicadores que chegaram depois de a pessoa já ter montado o painel: entram
 * uma vez no fim do grupo deles (e ficam anotados em "dash.indicators.introduced");
 * quem tirar depois não vê de novo. Novo indicador do padrão entra aqui também.
 */
const INTRODUCED_KINDS: IndicatorKind[] = ['preventiveBurndown', 'foundDefects'];
const NONE_INTRODUCED: IndicatorKind[] = [];

const isLarge = (kind: IndicatorKind) => INDICATOR_LARGE_KINDS.includes(kind);
/** Período de um cartão novo: o do padrão quando há; senão, mês corrente nos grandes e 30 dias nos demais. */
const defaultPeriod = (kind: IndicatorKind): WidgetPeriod =>
  DEFAULT_INDICATORS.find((d) => d.kind === kind)?.period ?? { preset: isLarge(kind) ? 'thisMonth' : 'last30' };

/** Preferência de um cartão servido por /dashboard/widget. */
type WidgetPref = DashboardWidgetPref & { kind: WidgetKind };
const isWidgetPref = (w: DashboardWidgetPref): w is WidgetPref => isWidgetKind(w.kind);

/**
 * O recorte que o cartão das preventivas mostra, pela mesma regra dele: lote e
 * pacote salvos na conta, e o pacote só vale se existir no mês (enquanto a
 * lista do mês não chega ele vai; chegou sem ele, sai). A lista vem da resposta
 * do próprio cartão: lê a memória da consulta dele, sem abrir outra (um segundo
 * observador sem função de busca atrapalharia a recarga do cartão).
 */
function useBurndownCut(month: string | undefined): { lot: CcoLot | ''; pkg: string } {
  const [savedLot] = useUiState<CcoLot | ''>('dash.burndown.lot', '');
  const [savedPkg] = useUiState<string>('dash.burndown.package', '');
  const lot: CcoLot | '' = CCO_LOTS.includes(savedLot as CcoLot) ? savedLot : '';
  const [known, setKnown] = useState<{ month: string; packages: string[] } | null>(null);
  const monthPackages = known && known.month === month ? known.packages : null;
  const pkg = savedPkg && (!monthPackages || monthPackages.includes(savedPkg)) ? savedPkg : '';
  const qc = useQueryClient();
  const watch = useCallback((changed: () => void) => qc.getQueryCache().subscribe(changed), [qc]);
  const d = useSyncExternalStore(watch, () => qc.getQueryData<PreventiveBurndown>(['dashboard', 'preventive-burndown', month, lot, pkg]));
  useEffect(() => {
    if (!d) return;
    setKnown((prev) => (prev && prev.month === d.month && prev.packages.join('\n') === d.packages.join('\n') ? prev : { month: d.month, packages: d.packages }));
  }, [d]);
  return { lot, pkg };
}

/**
 * Seção 2 do Dashboard — Indicadores por período.
 *
 * Tudo é widget e todo widget tem gráfico: número, variação contra o período
 * igual logo antes, meta quando há, e a série do período no mesmo cartão.
 * MKBF, Disponibilidade, Preventivas e Defeitos constatados são os cartões
 * grandes, sempre no topo, dois por linha; os demais vêm abaixo, três por linha — nunca se misturam
 * tamanhos numa mesma linha. Período e escopo por cartão, "aplicar a todos"
 * como atalho, e a lista fica salva na conta.
 */
export function IndicatorsSection({ vehicles }: { vehicles: DashboardVehicle[] }) {
  const { t } = useI18n();
  // Quem já tinha montado o painel antigo começa dele, mais o ranking de falhas que era um cartão à parte.
  const [legacy] = useUiState<DashboardWidgetPref[] | null>('dash.widgets', null);
  const seed = useMemo(() => {
    if (!legacy || legacy.length === 0) return DEFAULT_INDICATORS;
    const missing = DEFAULT_INDICATORS.filter((d) => d.kind === 'topFailures' && !legacy.some((w) => w.kind === d.kind));
    return [...legacy, ...missing];
  }, [legacy]);
  const [widgets, setWidgets] = useUiState<DashboardWidgetPref[]>('dash.indicators', seed);
  const update = (id: string, patch: Partial<DashboardWidgetPref>) =>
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
      const fresh = add.map((kind) => DEFAULT_INDICATORS.find((d) => d.kind === kind) ?? { id: kind, kind, period: defaultPeriod(kind) });
      return [...list, ...fresh];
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
  // preventivas, o lote, o pacote e a visão; no dos defeitos, o escopo, o lote e as famílias abertas)
  // e cartões recolhidos.
  const [, setNowOrder] = useUiState<string[]>('dash.order.now', []);
  const [, setBurndownLot] = useUiState<CcoLot | ''>('dash.burndown.lot', '');
  const [, setBurndownPkg] = useUiState<string>('dash.burndown.package', '');
  const [, setBurndownView] = useUiState<string>('dash.burndown.view', 'month');
  const [, setDefectsScope] = useUiState<string>('dash.foundDefects.scope', 'all');
  const [, setDefectsLot] = useUiState<CcoLot | ''>('dash.foundDefects.lot', '');
  const [, setDefectsOpen] = useUiState<string[]>('dash.foundDefects.open', []);
  const [, setFlowCollapsed] = useUiPref<boolean>('collapsed.dash.flow', false);
  const [, setKpisCollapsed] = useUiPref<boolean>('collapsed.dash.kpis', false);
  const [, setRecentCollapsed] = useUiPref<boolean>('collapsed.dash.recent', false);
  const [, setFleetCollapsed] = useUiPref<boolean>('collapsed.dash.fleet', false);
  const resetAll = () => {
    setWidgets(DEFAULT_INDICATORS);
    setNowOrder([]);
    setBurndownLot('');
    setBurndownPkg('');
    setBurndownView('month');
    setDefectsScope('all');
    setDefectsLot('');
    setDefectsOpen([]);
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

  // A leitura da IA recebe os cartões de /dashboard/widget e, à parte, o mês e o recorte do cartão das preventivas.
  const readable = useMemo(() => widgets.filter(isWidgetPref), [widgets]);
  const burndownPref = widgets.find((w) => w.kind === 'preventiveBurndown');
  // O mesmo mês que o cartão mostra (o do fim do período dele), com o mesmo lote e pacote.
  const burndownMonth = burndownPref ? resolveWidgetPeriod(burndownPref.period).to.slice(0, 7) : undefined;
  const burndownCut = useBurndownCut(burndownMonth);
  const burndownRef: BurndownRef | undefined = burndownMonth
    ? { month: burndownMonth, ...(burndownCut.lot ? { lot: burndownCut.lot } : {}), ...(burndownCut.pkg ? { package: burndownCut.pkg } : {}) }
    : undefined;
  const large = widgets.filter((w) => isLarge(w.kind));
  const regular = widgets.filter((w) => !isLarge(w.kind));
  // Arrastar reordena só dentro do grupo (grandes entre grandes, normais entre normais): as
  // posições do grupo na lista são preenchidas na nova ordem, o resto fica onde está.
  const reorderWithin = (group: DashboardWidgetPref[], keys: string[]) =>
    setWidgets((list) => {
      const ids = new Set(group.map((g) => g.id));
      const byId = new Map(list.map((w) => [w.id, w]));
      const ordered = keys.map((k) => byId.get(k)).filter((w): w is DashboardWidgetPref => !!w);
      let i = 0;
      return list.map((w) => (ids.has(w.id) ? (ordered[i++] ?? w) : w));
    });
  const cardOf = (w: DashboardWidgetPref, i: number, isBig: boolean) => ({
    key: w.id,
    render: (grip: ReactNode) =>
      isWidgetPref(w) ? (
        <IndicatorCard index={i} pref={w} vehicles={vehicles} large={isBig} grip={grip} onPeriod={(period) => update(w.id, { period })} onVehicle={(vehicleId) => update(w.id, { vehicleId })} onRemove={() => remove(w.id)} />
      ) : w.kind === 'preventiveBurndown' ? (
        <PreventiveBurndownCard pref={w} grip={grip} onPeriod={(period) => update(w.id, { period })} onRemove={() => remove(w.id)} />
      ) : w.kind === 'foundDefects' ? (
        <FoundDefectsCard pref={w} grip={grip} onPeriod={(period) => update(w.id, { period })} onRemove={() => remove(w.id)} />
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
  const watchNow = useCallback((changed: () => void) => qcNow.getQueryCache().subscribe(changed), [qcNow]);
  const nowReady = useSyncExternalStore(watchNow, () => qcNow.getQueryData(['dashboard', 'now']) !== undefined);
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
        </div>
        <div className="dash-section__tools">
          {widgets.length > 1 && (
            <WidgetPeriodPicker
              value={shownAll}
              label={t.dash.widgets.applyAll}
              title={t.dash.widgets.applyAllHint}
              className="ind-apply"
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
  const [draft, setDraft] = useState<Set<IndicatorKind>>(() => new Set(current));
  const [armed, setArmed] = useState(false);
  const toggle = (k: IndicatorKind) =>
    setDraft((d) => {
      const next = new Set(d);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const dirty = draft.size !== new Set(current).size || current.some((k) => !draft.has(k));
  const groups = [
    { key: 'large', label: t.dash.widgets.pick.large, kinds: INDICATOR_KINDS.filter((k) => isLarge(k)) },
    { key: 'regular', label: t.dash.widgets.pick.regular, kinds: INDICATOR_KINDS.filter((k) => !isLarge(k)) },
  ];
  return (
    <Modal
      open
      onClose={onClose}
      title={t.dash.widgets.pick.title}
      description={t.dash.widgets.pick.hint}
      width={640}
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
          <section key={g.key} className="ind-pick__group">
            <h3 className="ind-pick__group-title">{g.label}</h3>
            <ul className="ind-pick__list">
              {g.kinds.map((k) => (
                <li key={k}>
                  <label className={`ind-pick__item${draft.has(k) ? ' is-on' : ''}`}>
                    <input type="checkbox" checked={draft.has(k)} onChange={() => toggle(k)} />
                    <span className="ind-pick__text">
                      <b>{t.dash.widgets.kinds[k].label}</b>
                      <small>{t.dash.widgets.kinds[k].hint}</small>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        ))}
        <p className="ind-pick__count tp-muted">{t.dash.widgets.pick.count.replace('{n}', String(draft.size)).replace('{t}', String(INDICATOR_KINDS.length))}</p>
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
  onVehicle,
  onRemove,
}: {
  index: number;
  pref: WidgetPref;
  vehicles: DashboardVehicle[];
  large?: boolean;
  /** Alça de arrastar, vinda da lista reordenável. */
  grip?: ReactNode;
  onPeriod: (p: WidgetPeriod) => void;
  onVehicle: (id: string | null) => void;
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
  const query = useQuery({
    queryKey: ['dashboard', 'widget', pref.kind, from, to, vehicleId],
    queryFn: () => api.get<DashboardWidget>(`/dashboard/widget?kind=${pref.kind}&from=${from}&to=${to}${vehicleId ? `&vehicleId=${vehicleId}` : ''}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
  const w = query.data;
  // Período sem dado: a API recuou para o dia mais recente com dado. O cartão diz qual dia mostra
  // ("dados de 08/12"); sem toast, que se repetia a cada visita e cobria a tela.

  const value = w ? formatValue(w.value, w.unit) : null;
  const delta = w && w.value !== null && w.previous !== null && w.previous !== 0 ? ((w.value - w.previous) / Math.abs(w.previous)) * 100 : null;
  const deltaTone = delta === null ? 'neutral' : Math.abs(delta) < 0.05 ? 'neutral' : delta > 0 === (w?.higherIsBetter ?? true) ? 'good' : 'danger';
  const target = pref.kind === 'mkbf' ? MKBF_TARGET : pref.kind === 'availability' ? AVAILABILITY_TARGET : null;
  const targetTone = target !== null && w?.value !== null && w?.value !== undefined ? (w.value >= target ? 'good' : 'danger') : 'neutral';
  // O corpo segue o período PEDIDO assim que a pessoa troca (para o véu aparecer na hora em todo
  // cartão); só depois de a resposta chegar, se a API recuou, ele passa para o período mostrado de fato.
  const settled = w && !query.isPlaceholderData;
  const usedFrom = settled && w.fellBack ? w.used.from : from;
  const usedTo = settled && w.fellBack ? w.used.to : to;

  return (
    <article data-kind={pref.kind} className={`ind-card${large ? ' ind-card--large' : ''} widget--${deltaTone}${query.isFetching ? ' is-refreshing' : ''}${query.isPlaceholderData ? ' is-stale' : ''}`} aria-label={meta.label}>
      <div className="widget__head">
        <span className="widget__title">
          {grip}
          <span className="tp-kpi__label" title={meta.hint}>{meta.label}</span>
          {/* Item 2: objetivo e fórmula do indicador, no mesmo (i) das etapas do Fluxo da garagem. */}
          <InfoTip label={`${t.dash.widgets.about.title}: ${meta.label}`} align={index % 3 === 0 ? 'start' : index % 3 === 2 ? 'end' : 'center'} className="widget__info">
            <span className="tp-tip__title"><i className="tp-tip__dot" aria-hidden />{meta.label}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.goal}:</b> {t.dash.widgets.about[pref.kind].goal}</span>
            <span className="tp-tip__body"><b>{t.dash.widgets.about.formula}:</b> {t.dash.widgets.about[pref.kind].formula}</span>
          </InfoTip>
        </span>
        <span className="ind-card__range tp-muted" title={rangeLabel(usedFrom, usedTo)}>{rangeLabel(usedFrom, usedTo)}</span>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm widget__remove" onClick={onRemove} aria-label={t.dash.widgets.remove} title={t.dash.widgets.remove}>
          <X size={14} aria-hidden />
        </button>
      </div>
      <div className="widget__filters">
        <WidgetScopePicker value={vehicleId} vehicles={vehicles} onChange={onVehicle} />
        <WidgetPeriodPicker value={pref.period} onChange={onPeriod} />
        {impactKind && !vehicleId && !w?.neverHadData && (
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm widget__impact" onClick={() => setImpactOpen(true)} title="Quais carros mais pesaram no indicador">
            <Sparkles size={14} aria-hidden /> Impacto por carro
          </button>
        )}
        {iaOn && (
          <button type="button" className={`tp-btn tp-btn--ghost tp-btn--sm widget__ia${iaOpen ? ' is-on' : ''}`} onClick={() => setIaOpen((v) => !v)} aria-pressed={iaOpen} aria-label={t.dash.widgets.ia.cardButton} title={t.dash.widgets.ia.cardButton}>
            <IaBot size={20} />
          </button>
        )}
      </div>

      <div className="ind-card__headline">
        {query.isPending && !w ? <span className="skeleton widget__sk" /> : <strong className="ind-card__value">{value ?? '—'}</strong>}
        {!w?.neverHadData && <span className={`dash-kpi__delta dash-kpi__delta--${deltaTone}`}>
          {delta === null ? <Minus size={14} aria-hidden /> : delta > 0 ? <ArrowUpRight size={14} aria-hidden /> : delta < 0 ? <ArrowDownRight size={14} aria-hidden /> : <Minus size={14} aria-hidden />}
          {delta === null ? '' : `${delta > 0 ? '+' : ''}${delta.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% `}
          <em>{delta === null ? t.dash.widgets.noPrevious : t.dash.widgets.vsPrevious}</em>
        </span>}
        {target !== null && w && w.value !== null && (
          <span className={`tp-badge ${targetTone === 'good' ? 'tp-badge--success' : targetTone === 'danger' ? 'tp-badge--danger' : ''}`} title={t.dash.widgets.targetHint}>
            {t.dash.widgets.target.replace('{v}', formatValue(target, pref.kind === 'mkbf' ? 'km' : 'pct') ?? '')}
          </span>
        )}
      </div>
      <span className="tp-kpi__note ind-card__note">
        {w?.fellBack && <b className="widget__fallback">{t.dash.widgets.dataOf.replace('{d}', fmtDay(w.used.to))} · </b>}
        {w?.neverHadData ? t.dash.widgets.notStarted : w && w.value === null ? t.dash.widgets.noData : (w?.detail ?? meta.hint)}
      </span>
      {/* Aviso do sistema sobre o dado do período (ex.: mudou a forma de lançar as quebras). */}
      {w?.notes?.map((n) => (
        <span key={n} className="ind-card__data-note" title={n}>
          <Info size={14} aria-hidden />
          <span>{n}</span>
        </span>
      ))}
      {/* Causa externa provável (chuva forte no horário de pico), calculada no servidor. */}
      {w?.weatherNotes?.map((n) => (
        <span key={n} className="ind-card__data-note" title={n}>
          <CloudRain size={14} aria-hidden />
          <span>{n}</span>
        </span>
      ))}
      {/* Causa externa provável (trânsito pesado no pico), calculada no servidor. */}
      {w?.trafficNotes?.map((n) => (
        <span key={n} className="ind-card__data-note" title={n}>
          <TrafficCone size={14} aria-hidden />
          <span>{n}</span>
        </span>
      ))}

      <div className="ind-card__chart">
        {impactOpen && impactKind && <ImpactModal kind={impactKind} label={meta.label} period={pref.period} onClose={() => setImpactOpen(false)} />}
        {iaOn && iaOpen && <CardReading pref={pref} label={meta.label} onClose={() => setIaOpen(false)} />}
        {/* Todo gráfico tem loader: no primeiro carregamento (ChartLoading) e na troca de período ou
            escopo (o véu sobre o dado anterior). Os corpos com consulta própria já põem o seu véu. */}
        <RefreshVeil active={query.isPlaceholderData && !hasOwnVeil(pref.kind, vehicleId)} delay={0}>
          <Body pref={pref} w={w} from={usedFrom} to={usedTo} vehicleId={vehicleId} />
        </RefreshVeil>
      </div>
    </article>
  );
}

/** Corpos que buscam o próprio dado e já mostram o véu na troca (a série do widget não é o que eles desenham). */
function hasOwnVeil(kind: WidgetKind, vehicleId: string | null): boolean {
  if (kind === 'topFailures') return true;
  if ((kind === 'mkbf' || kind === 'availability' || kind === 'downtime') && !vehicleId) return true;
  return false;
}

/** O corpo de cada tipo: os grandes e os de corpo próprio têm o seu; o resto é a série genérica. */
function Body({ pref, w, from, to, vehicleId }: { pref: WidgetPref; w: DashboardWidget | undefined; from: string; to: string; vehicleId: string | null }) {
  const { t } = useI18n();
  const meta = t.dash.widgets.kinds[pref.kind];
  // Indicador que nunca teve dado: uma frase só, dizendo de onde o dado vai vir.
  if (w?.neverHadData) return <NoSeries text={t.dash.widgets.startsWith[pref.kind as keyof typeof t.dash.widgets.startsWith] ?? t.dash.widgets.startsWith.default} />;
  switch (pref.kind) {
    case 'mkbf':
      return <MkbfBody from={from} to={to} vehicleId={vehicleId} series={w?.series ?? null} />;
    case 'availability':
      return <AvailabilityBody from={from} to={to} vehicleId={vehicleId} series={w?.series ?? null} />;
    case 'topFailures':
      return <TopFailuresBody from={from} to={to} />;
    case 'downtime':
      // Tempo parado estimado (sem OS liberada pelo sistema no período): não há divisão por etapa, vai a série do período.
      if (!vehicleId && !w?.detail?.startsWith('estimado')) return <DowntimeBody from={from} to={to} />;
      break;
    case 'breakdowns':
      // Quebras: as barras com a média móvel, como o gráfico que o cliente já conhecia (por hora, dia); por mês, a série genérica.
      if (w?.series && w.series.bucket !== 'month') {
        return (
          <EventsPerDayChart
            data={w.series.points.map((p) => ({ date: w.series!.bucket === 'hour' ? `${from}T${p.key}` : p.key, count: p.value ?? 0 }))}
            bucket={w.series.bucket === 'hour' ? 'hour' : 'day'}
          />
        );
      }
      break;
  }
  if (!w) return <ChartLoading />;
  if (!w.series || w.series.points.every((p) => p.value === null)) return <NoSeries />;
  // Um dia só num indicador sem leitura por hora: a API manda os 7 dias até ele; a legenda avisa.
  const context = from === to && w.series.bucket === 'day' ? t.dash.widgets.seriesContext.replace('{d}', fmtDay(to)) : undefined;
  const chart = <WidgetSeriesChart series={w.series} unit={w.unit} label={meta.label} format={(v) => formatValue(v, w.unit) ?? ''} note={context} />;
  // Frota apta na saída: os carros do dia (o último do período) ficam a um clique, para a oficina conferir.
  if (pref.kind === 'fleetReady' && !vehicleId) {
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
  const d = query.data;
  const [drill, setDrill] = useState<{ cause: DowntimeCause | null } | null>(null);
  const perCar = d ? Object.fromEntries(d.perCause.map((p) => [p.cause, { vehicles: p.vehicles, avgMinutes: p.avgMinutesPerVehicle }])) : undefined;
  if (!d) return <ChartLoading />;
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
