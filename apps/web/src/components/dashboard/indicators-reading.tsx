import { useEffect, useMemo } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ChevronDown, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { COMPARE_WIDGET_KINDS, type DashboardWidgetPref, type IaIndicatorsBody, type IaIndicatorsReading, type IaTone, type IaWidgetReading, type IaWidgetReadingBody, type IaWidgetRef, type IndicatorKind, type WidgetKind } from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { rangeLabel } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { useUiPref } from '@/features/auth/use-ui-pref';
import { useIa } from '@/features/ia/ia.context';
import { IaBot, IaName } from '@/features/ia/ia-mark';
import { resolveWidgetPeriod } from './widgets';
import { useIaText } from './day-reading';
import { groupLabel, normalizeGroup, type FleetGroup } from '@/lib/fleet-group';
import { burndownGroupKey, burndownGroupParams } from './preventive-burndown-group';

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const HOUR = 60 * 60_000;

/** Cartão que a ia.Transppass lê pelo período: os servidos por /dashboard/widget (o burndown vai à parte, pelo mês). */
type ReadablePref = DashboardWidgetPref & { kind: WidgetKind };
/** O cartão com o recorte da frota e o modo Comparar que ele guarda, como a seção o mostra. */
export type SectionPref = ReadablePref & { group?: FleetGroup | null; compare?: { on: boolean; pair: ComparePairRef } | null };
/** O cartão na leitura da seção: o período, o carro e, como ele mede, o recorte e o par do Comparar. */
type SectionRef = IaIndicatorsBody['widgets'][number];

/** O cartão das preventivas como está na tela: o mês e o recorte (frota e pacote) que ele mostra, como vai no corpo. */
export type BurndownRef = NonNullable<IaIndicatorsBody['preventiveBurndown']>;

/** O cartão como está na tela, para a ia.Transppass ler os mesmos números. */
export function refOf(pref: ReadablePref): IaWidgetRef {
  const { from, to } = resolveWidgetPeriod(pref.period);
  return { kind: pref.kind, from, to, ...(pref.vehicleId ? { vehicleId: pref.vehicleId } : {}) };
}

/** O cartão como a leitura dele o lê: um carro vence o recorte e o Comparar (a API aplica o resto da regra). */
function sectionRefOf(pref: SectionPref): SectionRef {
  const ref = refOf(pref);
  if (ref.vehicleId) return ref;
  const pair = pref.compare?.on && COMPARE_WIDGET_KINDS.includes(pref.kind) ? pref.compare.pair : null;
  return { ...ref, ...burndownGroupParams(normalizeGroup(pref.group ?? null)), ...(pair ? { compare: pair } : {}) };
}

/**
 * A leitura da seção Indicadores: a ia.Transppass lê os cartões que estão na
 * tela, cada um com o seu período e escopo, e diz o que importa em poucos
 * pontos. Muda quando os cartões ou os períodos mudam; vale uma hora; "Redigir
 * de novo" força a releitura. Sem IA ligada, o bloco não aparece. O cartão das
 * preventivas (burndown) entra pelo mês e pelo recorte que mostra (`burndown`),
 * mesmo quando é o único na tela: mudou o lote ou o pacote, a leitura muda junto.
 * Começa recolhida, como toda leitura da ia.Transppass; recolhida, nem é pedida.
 */
export function IndicatorsReading({ widgets, burndown, onPick }: { widgets: SectionPref[]; burndown?: BurndownRef; onPick: (kind: IndicatorKind) => void }) {
  const { t } = useI18n();
  const { status } = useIa();
  const queryClient = useQueryClient();
  const iaText = useIaText();
  const enabled = (status?.enabled ?? false) && (widgets.length > 0 || !!burndown);
  const [collapsed, setCollapsed] = useUiPref<boolean>('collapsed.ia.indicators', true);
  const refs = useMemo(() => widgets.map(sectionRefOf), [widgets]);
  // O pacote é texto livre: vai por último na assinatura.
  const burndownSignature = burndown
    ? `|pb:${burndown.fromMonth ?? ''}|${burndown.month}|${burndown.lot ?? ''}|${[burndown.lots, burndown.technologies, burndown.classes, burndown.makeModels].map((v) => v ?? '').join('/')}|${burndown.package ?? ''}`
    : '';
  const signature = useMemo(
    () => `${refs.map((r) => JSON.stringify([r.kind, r.from, r.to, r.vehicleId ?? '', r.lots ?? '', r.technologies ?? '', r.classes ?? '', r.makeModels ?? '', r.compare ?? ''])).sort().join(';')}${burndownSignature}`,
    [refs, burndownSignature],
  );
  const queryKey = ['ia', 'indicators', signature];
  const body = { widgets: refs, ...(burndown ? { preventiveBurndown: burndown } : {}) };
  const query = useQuery({
    queryKey,
    queryFn: () => api.post<IaIndicatorsReading>('/ia/indicators/reading', body),
    enabled: enabled && !collapsed,
    staleTime: HOUR,
    placeholderData: keepPreviousData,
    retry: false,
  });
  // A redação nova pertence ao recorte em que foi pedida: se o período ou o filtro mudar no meio, ela não cai no recorte novo.
  const redo = useMutation({
    mutationFn: (v: { signature: string; body: typeof body }) => api.post<IaIndicatorsReading>('/ia/indicators/reading', { ...v.body, force: true }),
    onSuccess: (data, v) => queryClient.setQueryData(['ia', 'indicators', v.signature], data),
  });
  if (!enabled) return null;
  const mine = redo.variables?.signature === signature;
  const redone = mine ? redo.data : undefined;
  const r = redone && !query.isPlaceholderData ? (query.data ?? redone) : query.data;
  // "Lendo" é a primeira leitura, a troca de período/recorte (isPlaceholderData) ou o Refazer. A busca de fundo
  // (aviso ao vivo, a cada gravação de qualquer pessoa) mantém a leitura à vista, sem piscar o cabeçalho.
  const busy = (query.isFetching && (!query.data || query.isPlaceholderData)) || redo.isPending;
  const error = (mine ? redo.error : null) ?? (query.isError ? query.error : null);
  const labelOf = (k: IndicatorKind) => t.dash.widgets.kinds[k].label;

  return (
    <section className={`ind-ia${busy ? ' is-busy' : ''}${collapsed ? ' is-collapsed' : ''}`} aria-labelledby="ind-ia-title" aria-busy={busy}>
      <header className="ind-ia__head">
        <IaBot size={28} live={busy} />
        <div className="ind-ia__title">
          <h3 id="ind-ia-title"><IaName /> {t.dash.widgets.ia.reads}</h3>
          <span className="tp-muted">
            {collapsed ? t.ia.pageReading.hidden : busy ? t.dash.widgets.ia.reading : r ? t.dash.widgets.ia.at.replace('{t}', fmtTime(r.generatedAt)) : ''}
          </span>
        </div>
        {!collapsed && (
          <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" disabled={busy} onClick={() => redo.mutate({ signature, body })}>
            <RefreshCw size={14} aria-hidden /> {t.dash.widgets.ia.redo}
          </button>
        )}
        <button
          type="button"
          className="tp-btn tp-btn--ghost tp-btn--sm ind-ia__toggle"
          aria-expanded={!collapsed}
          title={collapsed ? t.ia.pageReading.show : t.ia.pageReading.hide}
          aria-label={collapsed ? t.ia.pageReading.show : t.ia.pageReading.hide}
          onClick={() => setCollapsed(!collapsed)}
        >
          <ChevronDown size={16} aria-hidden />
        </button>
      </header>
      {collapsed ? null : !r && busy ? (
        <div className="ind-ia__skeleton" aria-hidden>
          <span className="skel skel--line" />
          <span className="skel skel--line" />
          <span className="skel skel--line is-short" />
        </div>
      ) : error && !r ? (
        <p className="ind-ia__error" role="alert">
          <TriangleAlert size={16} aria-hidden />
          <span>{error instanceof ApiError ? error.message : t.dash.widgets.ia.failed}</span>
        </p>
      ) : r ? (
        <div className={`ind-ia__body${query.isPlaceholderData ? ' is-stale' : ''}`}>
          <p className="ind-ia__summary">{iaText(r.summary)}</p>
          <ul className="ind-ia__items">
            {r.items.map((it, i) => (
              <li key={`${it.kind}-${i}`} className={`ind-ia__item is-${it.tone}`}>
                <i className="ind-ia__dot" aria-hidden />
                <div>
                  <b>{iaText(it.title)}</b>
                  <span>{iaText(it.text)}</span>
                </div>
                <button type="button" className="ind-ia__goto" onClick={() => onPick(it.kind)} title={t.dash.widgets.ia.goto}>
                  {labelOf(it.kind)}
                  <ArrowRight size={12} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

// Palavras neutras: o tom vem da meta ou da variação, conforme o cartão; "melhorou"/"piorou" contradiziam
// o cartão quando os dois lados do Comparar subiam abaixo da meta, ou nas preventivas, sem período anterior.
const TONE_LABEL: Record<IaTone, string> = { good: 'favorável', bad: 'desfavorável', warn: 'atenção', info: 'contexto' };

/** O par do modo Comparar, como o cartão guarda e a API lê. */
export type ComparePairRef = 'tech' | 'lot';
const PAIR_LABEL: Record<ComparePairRef, string> = { tech: 'Diesel × Elétrico', lot: 'E8 × AR9' };

/**
 * A leitura de um cartão de /dashboard/widget como ele está na tela: o período e o escopo que o
 * número mede (a frota inteira, um recorte da frota, um carro) ou, no modo Comparar, os dois lados.
 * Vai à API com os mesmos parâmetros da consulta do cartão; trocou um deles, a leitura troca junto.
 */
export function CardReading({ pref, label, group, compare, onClose }: { pref: ReadablePref; label: string; group: FleetGroup | null; compare: ComparePairRef | null; onClose: () => void }) {
  const { t } = useI18n();
  const ref = refOf(pref);
  const cut = ref.vehicleId ? null : normalizeGroup(group);
  const pair = ref.vehicleId ? null : compare;
  const body: IaWidgetReadingBody = { ...ref, ...burndownGroupParams(cut), ...(pair ? { compare: pair } : {}) };
  const scope = pair
    ? t.dash.widgets.ia.comparing.replace('{p}', PAIR_LABEL[pair])
    : pref.vehicleId
      ? t.dash.widgets.ia.oneCar
      : cut
        ? t.dash.widgets.ia.cut.replace('{g}', groupLabel(cut))
        : t.dash.widgets.ia.fleet;
  return (
    <CardReadingPanel
      label={label}
      path="/ia/indicators/card"
      queryKey={['ia', 'card', ref.kind, ref.from, ref.to, ref.vehicleId ?? '', burndownGroupKey(cut), pair ?? '']}
      body={body}
      question={t.dash.widgets.ia.question.replace('{k}', label).replace('{p}', rangeLabel(ref.from, ref.to)).replace('{s}', scope)}
      onClose={onClose}
    />
  );
}

/**
 * A leitura de um cartão, sob demanda: abre sobre o gráfico (o cartão não muda de altura), com o
 * que o número está dizendo e a porta para aprofundar no painel da ia.Transppass com a pergunta já
 * montada. Serve a todo cartão: cada um manda a rota e o corpo com os parâmetros da sua consulta,
 * e a chave da memória leva todos eles. Enquanto redige, o robô se mexe e o texto dá lugar às linhas
 * de carregamento.
 */
export function CardReadingPanel({ label, path, queryKey, body, question, onClose }: { label: string; path: string; queryKey: readonly unknown[]; body: object; question: string; onClose: () => void }) {
  const { t } = useI18n();
  const { ask } = useIa();
  const iaText = useIaText();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: () => api.post<IaWidgetReading>(path, body),
    staleTime: HOUR,
    retry: false,
  });
  // A redação nova pertence aos parâmetros em que foi pedida: se o cartão mudar no meio, ela não cai no novo.
  const redo = useMutation({
    mutationFn: (v: { queryKey: readonly unknown[]; body: object }) => api.post<IaWidgetReading>(path, { ...v.body, force: true }),
    onSuccess: (data, v) => queryClient.setQueryData(v.queryKey, data),
  });
  const busy = (query.isFetching && !query.data) || redo.isPending;
  const r = query.data;
  // Esc fecha o painel, como os outros painéis do cartão (seletor de frota, de período).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className={`ind-card-ia${r ? ` is-${r.tone}` : ''}`} role="dialog" aria-label={`${t.dash.widgets.ia.cardTitle}: ${label}`} aria-busy={busy}>
      <div className="ind-card-ia__head">
        <IaBot size={24} live={busy} />
        <span className="ind-card-ia__label">
          <IaName />
          {busy ? (
            <span className="ind-card-ia__tone">{t.dash.widgets.ia.reading}</span>
          ) : r ? (
            <span className="ind-card-ia__tone">
              <i className="ind-card-ia__dot" aria-hidden />
              {TONE_LABEL[r.tone]}
            </span>
          ) : null}
        </span>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm ind-card-ia__close" disabled={busy} onClick={() => redo.mutate({ queryKey, body })} aria-label={t.dash.widgets.ia.redo} title={t.dash.widgets.ia.redo}>
          <RefreshCw size={14} aria-hidden />
        </button>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm ind-card-ia__close" onClick={onClose} aria-label={t.dash.widgets.ia.close} title={t.dash.widgets.ia.close}>
          <X size={14} aria-hidden />
        </button>
      </div>
      {!r && busy ? (
        <div className="ind-ia__skeleton" aria-hidden>
          <span className="skel skel--line" />
          <span className="skel skel--line" />
          <span className="skel skel--line is-short" />
        </div>
      ) : query.isError && !r ? (
        <p className="ind-ia__error" role="alert">
          <TriangleAlert size={16} aria-hidden />
          <span>{query.error instanceof ApiError ? query.error.message : t.dash.widgets.ia.failed}</span>
        </p>
      ) : r ? (
        <p className="ind-card-ia__text">{iaText(r.text)}</p>
      ) : null}
      <div className="ind-card-ia__actions">
        <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" onClick={() => ask(question)}>
          {t.dash.widgets.ia.askMore}
        </button>
      </div>
    </div>
  );
}

/** O botão do robô no cabeçalho do cartão: abre e fecha a leitura da ia.Transppass. */
export function CardIaButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className={`tp-btn tp-btn--ghost tp-btn--sm widget__ia${open ? ' is-on' : ''}`} onClick={onToggle} aria-pressed={open} aria-label={t.dash.widgets.ia.cardButton} title={t.dash.widgets.ia.cardButton}>
      <IaBot size={20} />
    </button>
  );
}
