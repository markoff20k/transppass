import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Check, ChevronRight, Layers, Package, RefreshCw, ScanSearch, Search, Wrench, X } from 'lucide-react';
import {
  formatReaisShort,
  RECOMMENDATION_DISMISS_REASONS,
  RECOMMENDED_ACTION_KIND_LABELS,
  RECOMMENDED_ACTION_LAST_START,
  SCHEDULE_TZ,
  type RecommendedAction,
  type RecommendedActionKind,
  type RecommendedActionVehicle,
  type RecommendedActions,
  type WhatIfAction,
  type WhatIfRequest,
  type WhatIfResponse,
  WHAT_IF_MAX_CARS,
  WHAT_IF_MAX_HOURS,
} from '@app/shared';
import { api, ApiError } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { useUiState } from '@/features/auth/use-ui-pref';
import { CardSummary, CollapsibleCard } from '@/components/ui/collapsible-card';
import { Modal } from '@/components/ui/modal';
import { BrandLoader } from '@/components/brand/brand-loader';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { IaBot, IaName } from '@/features/ia/ia-mark';
import { MissingHint } from '@/components/ui/missing-hint';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { useRequired } from '@/lib/required';
import {
  AFTER_PULL_OUT,
  WhatIfBasis,
  WhatIfConsole,
  WhatIfNote,
  brtIso,
  dayMonth,
  hourLabel,
  pullOutAlternative,
  inShop,
  PULL_OUT_HOUR,
  pullOutNote,
  DEFAULT_STOP_HOURS,
  releaseLine,
  toTiles,
  useWhatIf,
  whatIfBasis,
  whatIfHeading,
  type WhatIfTile,
} from '@/components/simulations';

/** As três formas de ver as ações (o cliente escolhe a definitiva depois). */
type View = 'list' | 'feature' | 'cards';
const VIEWS: { id: View; label: string }[] = [
  { id: 'list', label: 'Lista' },
  { id: 'feature', label: 'Destaque' },
  { id: 'cards', label: 'Cartões' },
];
const VIEW_PREF = 'preventiva.acoes.visao';
/** Listas que mudam quando uma ação dispara: OS, preventiva, fila, painel e Dashboard. */
const TOUCHED = [['actions'], ['scheduling'], ['work-orders'], ['queue'], ['fleet-panel'], ['dashboard'], ['notifications']];

const KIND_ICON: Record<RecommendedActionKind, typeof Wrench> = {
  SEIZE: Wrench,
  ADVANCE: CalendarClock,
  INSPECT: Search,
  CAMPAIGN: ScanSearch,
  PARTS: Package,
};

/** Como o ganho de cada tipo é calculado, numa frase (o painel mostra). */
const HOW: Record<RecommendedActionKind, string> = {
  SEIZE: 'Ganho estimado pelo quanto esses carros quebraram e gastaram acima da média da frota, no mesmo km, nos últimos 90 dias.',
  ADVANCE: 'Ganho estimado pelo quanto esses carros quebraram e gastaram acima da média da frota, no mesmo km, nos últimos 90 dias.',
  INSPECT: 'Ganho estimado pelas quebras que voltaram no mesmo sistema nos últimos 90 dias e pelo custo de peças delas.',
  CAMPAIGN: 'Ganho estimado pelas quebras que voltaram no mesmo sistema nesses carros nos últimos 90 dias e pelo custo de peças delas.',
  PARTS: 'A peça não evita quebra sozinha: ela garante que as preventivas da semana não atrasem.',
};

const hourOf = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString('pt-BR', { timeZone: SCHEDULE_TZ, hour: '2-digit', minute: '2-digit' }) : '');
const dayHourOf = (iso: string | null) =>
  iso ? `${new Date(iso).toLocaleDateString('pt-BR', { timeZone: SCHEDULE_TZ, day: '2-digit', month: '2-digit' })} às ${hourOf(iso)}` : '';
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
/** Depois de "Fica de fora:" a frase segue em minúscula; sigla (OS) fica como veio. */
const lowerFirst = (text: string) => (/^[A-ZÀ-Ý][a-zà-ÿ]/.test(text) ? text[0]!.toLowerCase() + text.slice(1) : text);

/** O prefixo do CCO no texto (81759) sai com o 81/80 em negrito, como em toda tela. */
function CarText({ text }: { text: string }) {
  const parts = text.split(/\b(8[01])(\d{3})\b/);
  if (parts.length === 1) return <>{text}</>;
  const out: ReactNode[] = [];
  for (let i = 0; i < parts.length; i += 3) {
    out.push(<Fragment key={`t${i}`}>{parts[i]}</Fragment>);
    if (parts[i + 1] !== undefined)
      out.push(
        <span key={`c${i}`} className="car-code">
          <b className="car-code__lot">{parts[i + 1]}</b>
          <span className="car-code__num">{parts[i + 2]}</span>
        </span>,
      );
  }
  return <>{out}</>;
}

/** O ganho em MKBF e em custo, como a tela mostra; sem ganho em quebra, o que a ação evita. */
function gainTexts(a: RecommendedAction) {
  const g = a.gain;
  return {
    mkbf: g.mkbfGain > 0 ? `+${formatNumber(g.mkbfGain)} km` : null,
    cost: g.costMonth > 0 ? `−${formatReaisShort(g.costMonth)}` : null,
    mkbfFull: g.mkbfNow !== null && g.mkbfAfter !== null && g.mkbfGain > 0 ? `de ${formatNumber(g.mkbfNow)} para ${formatNumber(g.mkbfAfter)} km` : null,
  };
}

/**
 * Cartão "Ações recomendadas" da Preventiva: o que o PCM deveria fazer agora para subir o MKBF e
 * baixar o custo da corretiva, cada ação com o ganho estimado e um botão que abre a confirmação.
 * A confirmação dispara o fluxo de sempre (encaixe, OS, parada, aviso ao Almoxarifado). Três
 * formas de ver, escolhidas no seletor e salvas na conta.
 */
export function RecommendedActionsCard({ detail = false }: { /** Bloco de detalhe da tela: começa recolhido e mostra o resumo de uma linha no cabeçalho. */ detail?: boolean } = {}) {
  const qc = useQueryClient();
  const [view, setView] = useUiState<View>(VIEW_PREF, 'list');
  const [open, setOpen] = useState<{ action: RecommendedAction; mode: 'confirm' | 'dismiss' } | null>(null);
  const [showRecent, setShowRecent] = useState(false);
  const query = useQuery({ queryKey: ['actions'], queryFn: () => api.get<RecommendedActions>('/actions'), refetchInterval: 60_000 });
  const refresh = useMutation({
    meta: { success: 'Análise atualizada' },
    mutationFn: () => api.post<RecommendedActions>('/actions/refresh'),
    onSuccess: (d) => qc.setQueryData(['actions'], d),
  });
  const d = query.data;
  const items = d?.items ?? [];
  const running = refresh.isPending || !!d?.running;
  const current = VIEWS.some((v) => v.id === view) ? view : 'list';

  return (
    <>
      <CollapsibleCard
        id="preventiva.acoes"
        className="tp-card ract"
        headClassName="tp-card__head ract__head"
        label="Ações recomendadas"
        defaultCollapsed={detail}
        head={
          <>
            <div className="ract__title">
              <span className="ract__bot" aria-hidden>
                <IaBot size={30} />
              </span>
              <div>
                <h3>Ações recomendadas</h3>
                <span className="chart__hint">
                  A <IaName /> analisou os últimos 90 dias de quebras, peças e preventivas.
                </span>
                {detail && d && (
                  <CardSummary>
                    {items.length === 0 ? (
                      'nenhuma ação recomendada agora'
                    ) : (
                      <>
                        <b>{items.length} {plural(items.length, 'ação', 'ações')}</b>
                        {d.summary && d.summary.mkbfGain > 0 ? ` · +${formatNumber(d.summary.mkbfGain)} km de MKBF` : ''}
                      </>
                    )}
                  </CardSummary>
                )}
              </div>
            </div>
            <div className="ract__tools">
              {d?.generatedAt && (
                <span className="ract__when" title={d.nextAt ? `Próxima análise às ${hourOf(d.nextAt)}` : undefined}>
                  {running ? 'Analisando' : `Atualizado às ${hourOf(d.generatedAt)}`}
                </span>
              )}
              <span className="tp-segmented" role="tablist" aria-label="Forma de ver as ações">
                {VIEWS.map((v) => (
                  <button key={v.id} type="button" role="tab" aria-selected={current === v.id} className={`tp-segmented__item${current === v.id ? ' is-active' : ''}`} onClick={() => setView(v.id)}>
                    {v.label}
                  </button>
                ))}
              </span>
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => refresh.mutate()} disabled={running} title="Rodar a análise agora">
                <RefreshCw size={14} aria-hidden className={running ? 'is-spinning' : undefined} /> Atualizar
              </button>
            </div>
          </>
        }
      >
        {query.isPending ? (
          <BrandLoader size={44} label="Carregando as ações" />
        ) : query.isError ? (
          <QueryError message="Não foi possível carregar as ações." onRetry={() => void query.refetch()} busy={query.isFetching} />
        ) : d?.status === 'never' ? (
          <Empty title="A primeira análise ainda não rodou" text="Ela roda sozinha a cada 2 horas. Para ver as ações agora, rode a análise." action={<button type="button" className="tp-btn tp-btn--primary" onClick={() => refresh.mutate()} disabled={running}>{running ? 'Analisando' : 'Analisar agora'}</button>} />
        ) : (
          <RefreshVeil active={running} label="Analisando" delay={0}>
            <div className="ract__body">
              {items.length === 0 ? (
                <Empty
                  title="Nenhuma ação pendente agora"
                  text={`A frota não pede nenhuma ação nova pelos dados dos últimos 90 dias.${d?.nextAt ? ` Próxima análise às ${hourOf(d.nextAt)}.` : ''}`}
                />
              ) : (
                <>
                  {current !== 'cards' && d?.summary && d.baseline && <Summary d={d} />}
                  {current === 'list' && <ListView items={items} onOpen={(action, mode) => setOpen({ action, mode })} />}
                  {current === 'feature' && <FeatureView items={items} onOpen={(action, mode) => setOpen({ action, mode })} />}
                  {current === 'cards' && <CardsView items={items} onOpen={(action, mode) => setOpen({ action, mode })} />}
                </>
              )}
              <div className="ract__foot">
                <span>Ganho estimado pelo que aconteceu nos últimos 90 dias. Nada é executado sem a sua confirmação.</span>
                {(d?.recent.length ?? 0) > 0 && (
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" aria-expanded={showRecent} onClick={() => setShowRecent((v) => !v)}>
                    {showRecent ? 'Esconder decididas' : `${d!.recent.length} ${plural(d!.recent.length, 'decidida', 'decididas')} nesta semana`}
                  </button>
                )}
              </div>
              {showRecent && d && <Recent items={d.recent} />}
            </div>
          </RefreshVeil>
        )}
      </CollapsibleCard>
      {open && <ActionPanel key={`${open.action.id}:${open.mode}`} action={open.action} mode={open.mode} onClose={() => setOpen(null)} onMode={(mode) => setOpen({ ...open, mode })} touched={TOUCHED} />}
    </>
  );
}

/** O visto só entra quando o vazio é boa notícia (nada a fazer); com ação a tomar, vale o botão. */
function Empty({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  return <EmptyState icon={action ? undefined : <Check size={20} />} title={title} hint={text} action={action} />;
}

/** "Se você fizer as N ações": o ganho somado, sem contar o mesmo carro duas vezes. */
function Summary({ d }: { d: RecommendedActions }) {
  const s = d.summary!;
  const b = d.baseline!;
  return (
    <div className="ract__summary">
      <span className="ract__summary-lead">
        Se você fizer {s.actions === 1 ? 'esta ação' : `as ${s.actions} ações`}
      </span>
      {s.mkbfGain > 0 && (
        <span className="ract__summary-item" title={`MKBF da frota nos últimos 90 dias: ${formatNumber(b.mkbf ?? 0)} km`}>
          <span>MKBF</span>
          <strong>+{formatNumber(s.mkbfGain)} km</strong>
          <small>
            de {formatNumber(b.mkbf ?? 0)} para {formatNumber(s.mkbfAfter ?? 0)} km
          </small>
        </span>
      )}
      {s.costMonth > 0 && (
        <span className="ract__summary-item" title={`Corretiva de peças hoje: ${formatReaisShort(b.correctiveMonth)} por mês`}>
          <span>Corretiva</span>
          <strong>−{formatReaisShort(s.costMonth)}</strong>
          <small>por mês, em peças</small>
        </span>
      )}
    </div>
  );
}

/** Os dois números de ganho; sem ganho em quebra, o que a ação evita. */
function Gains({ a, compact = false }: { a: RecommendedAction; compact?: boolean }) {
  const t = gainTexts(a);
  if (!t.mkbf && !t.cost) return <span className="ract__note">{a.gain.note ?? '—'}</span>;
  return (
    <>
      <span className="ract__gain">
        <span>MKBF</span>
        <strong>{t.mkbf ?? '—'}</strong>
      </span>
      <span className="ract__gain">
        <span>Corretiva</span>
        <strong>{t.cost ? `${t.cost}${compact ? '' : '/mês'}` : '—'}</strong>
      </span>
    </>
  );
}

function KindIcon({ kind, size = 20 }: { kind: RecommendedActionKind; size?: number }) {
  const Icon = KIND_ICON[kind] ?? Layers;
  return <Icon size={size} aria-hidden />;
}

type OpenFn = (a: RecommendedAction, mode: 'confirm' | 'dismiss') => void;

/** A — uma linha por ação: o que fazer, o porquê, o ganho e o botão. */
function ListView({ items, onOpen }: { items: RecommendedAction[]; onOpen: OpenFn }) {
  return (
    <ol className="ract-list">
      {items.map((a) => (
        <li key={a.id} className="ract-list__row">
          <span className="ract__icon">
            <KindIcon kind={a.kind} />
          </span>
          <div className="ract-list__text">
            <span className="ract__kind">{RECOMMENDED_ACTION_KIND_LABELS[a.kind]}</span>
            <strong className="ract__name">
              <CarText text={a.title} />
            </strong>
            <span className="ract__why">
              <CarText text={a.reason} />
            </span>
          </div>
          <div className="ract-list__gains">
            <Gains a={a} />
          </div>
          <button type="button" className="tp-btn tp-btn--primary ract__go" onClick={() => onOpen(a, 'confirm')}>
            {a.button}
          </button>
          <button type="button" className="tp-btn tp-btn--ghost ract__dismiss" aria-label={`Dispensar: ${a.title}`} title="Dispensar esta ação" onClick={() => onOpen(a, 'dismiss')}>
            <X size={16} aria-hidden />
          </button>
        </li>
      ))}
    </ol>
  );
}

/** B — a ação de maior ganho em destaque; as outras numa lista curta ao lado. */
function FeatureView({ items, onOpen }: { items: RecommendedAction[]; onOpen: OpenFn }) {
  const [top, ...rest] = items;
  if (!top) return null;
  const t = gainTexts(top);
  return (
    <div className="ract-feature">
      <article className="ract-hero">
        <span className="ract-hero__eyebrow">
          <KindIcon kind={top.kind} size={16} /> Maior ganho agora · {RECOMMENDED_ACTION_KIND_LABELS[top.kind]}
        </span>
        <h4 className="ract-hero__title">
          <CarText text={top.title} />
        </h4>
        <p className="ract-hero__why">
          <CarText text={top.reason} />
        </p>
        {t.mkbf || t.cost ? (
          <div className="ract-hero__tiles">
            <div className="ract-hero__tile">
              <span>Ganho no MKBF da frota</span>
              <strong>{t.mkbf ?? '—'}</strong>
              <small>{t.mkbfFull ?? 'sem mudança'}</small>
            </div>
            <div className="ract-hero__tile">
              <span>Custo da corretiva</span>
              <strong>{t.cost ?? '—'}</strong>
              <small>por mês, em peças</small>
            </div>
          </div>
        ) : (
          <p className="ract-hero__note">{top.gain.note}</p>
        )}
        <div className="ract-hero__actions">
          <button type="button" className="tp-btn tp-btn--primary ract-hero__go" onClick={() => onOpen(top, 'confirm')}>
            {top.button}
          </button>
          <button type="button" className="tp-btn ract-hero__later" onClick={() => onOpen(top, 'dismiss')}>
            Dispensar
          </button>
        </div>
      </article>
      {rest.length > 0 && (
        <div className="ract-feature__rest">
          <span className="ract-feature__rest-title">
            {rest.length === 1 ? 'Outra ação' : `Outras ${rest.length} ações`}
          </span>
          {rest.map((a) => {
            const g = gainTexts(a);
            return (
              <button key={a.id} type="button" className="ract-feature__item" onClick={() => onOpen(a, 'confirm')}>
                <span className="ract__icon ract__icon--sm">
                  <KindIcon kind={a.kind} size={16} />
                </span>
                <span className="ract-feature__item-text">
                  <strong>
                    <CarText text={a.title} />
                  </strong>
                  <span className="ract-feature__item-gain">
                    {g.mkbf || g.cost ? [g.mkbf && `MKBF ${g.mkbf}`, g.cost && `corretiva ${g.cost}/mês`].filter(Boolean).join(' · ') : a.gain.note}
                  </span>
                </span>
                <ChevronRight size={18} aria-hidden />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** C — um cartão por ação, com a força do ganho em barrinhas; três por vez. */
function CardsView({ items, onOpen }: { items: RecommendedAction[]; onOpen: OpenFn }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, 3);
  return (
    <>
      <div className="ract-cards">
        {shown.map((a) => {
          const g = gainTexts(a);
          const bars = (lvl: number) => (
            <span className="ract-cards__bars" aria-hidden>
              {[1, 2, 3].map((i) => (
                <i key={i} className={i <= lvl ? 'is-on' : undefined} />
              ))}
            </span>
          );
          return (
            <article key={a.id} className="ract-cards__card">
              <span className="ract-cards__kind">
                <KindIcon kind={a.kind} size={18} /> {RECOMMENDED_ACTION_KIND_LABELS[a.kind]}
              </span>
              <h4 className="ract-cards__title">
                <CarText text={a.title} />
              </h4>
              <p className="ract-cards__why">
                <CarText text={a.reason} />
              </p>
              <div className="ract-cards__impact" title={`Força do ganho: ${a.gain.level} de 3`}>
                {g.mkbf || g.cost ? (
                  <>
                    <div className="ract-cards__line">
                      <span>MKBF</span>
                      {bars(g.mkbf ? a.gain.level : 0)}
                      <strong>{g.mkbf ?? '—'}</strong>
                    </div>
                    <div className="ract-cards__line">
                      <span>Corretiva</span>
                      {bars(g.cost ? a.gain.level : 0)}
                      <strong>{g.cost ? `${g.cost}/mês` : '—'}</strong>
                    </div>
                  </>
                ) : (
                  <p className="ract-cards__note">{a.gain.note}</p>
                )}
              </div>
              <div className="ract-cards__actions">
                <button type="button" className="tp-btn tp-btn--primary" onClick={() => onOpen(a, 'confirm')}>
                  {a.button}
                </button>
                <button type="button" className="tp-btn tp-btn--ghost ract__dismiss" aria-label={`Dispensar: ${a.title}`} title="Dispensar esta ação" onClick={() => onOpen(a, 'dismiss')}>
                  <X size={16} aria-hidden />
                </button>
              </div>
            </article>
          );
        })}
      </div>
      {items.length > 3 && (
        <div className="ract-cards__more">
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? 'Mostrar só as 3 principais' : `Ver mais ${items.length - 3} ${plural(items.length - 3, 'ação', 'ações')}`}
          </button>
        </div>
      )}
    </>
  );
}

/** Feitas e dispensadas na semana, da mais recente para a mais antiga. */
function Recent({ items }: { items: RecommendedAction[] }) {
  return (
    <ul className="ract-recent">
      {items.map((a) => (
        <li key={a.id} className={a.status === 'DONE' ? 'is-done' : 'is-dismissed'}>
          <span className={`tp-badge tp-badge--status ${a.status === 'DONE' ? 'tp-badge--success' : ''}`}>{a.status === 'DONE' ? 'Feita' : 'Dispensada'}</span>
          <span className="ract-recent__text">
            <strong>
              <CarText text={a.title} />
            </strong>
            <small>
              {[a.decidedByName, dayHourOf(a.decidedAt)].filter(Boolean).join(' · ')}
              {a.status === 'DISMISSED' && a.dismissReason ? ` · ${a.dismissReason}` : ''}
            </small>
            {a.status === 'DONE' && a.result && (
              <span className="ract-recent__links">
                {a.result
                  .filter((r) => r.href)
                  .slice(0, 6)
                  .map((r) => (
                    <Link key={r.label} to={r.href!}>
                      <CarText text={r.label} />
                    </Link>
                  ))}
              </span>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * O painel da ação: o porquê, o ganho, os carros (desmarcáveis), o que acontece ao confirmar e o
 * botão que dispara. Depois de confirmar, o mesmo painel mostra o que foi aberto, com os links.
 * Dispensar pede o motivo (um toque nos mais comuns).
 */
function ActionPanel({
  action,
  mode,
  onClose,
  onMode,
  touched,
}: {
  action: RecommendedAction;
  mode: 'confirm' | 'dismiss';
  onClose: () => void;
  onMode: (m: 'confirm' | 'dismiss') => void;
  touched: string[][];
}) {
  const qc = useQueryClient();
  const free = useMemo(() => action.vehicles.filter((v) => !v.blocked), [action.vehicles]);
  const pickable = action.kind !== 'PARTS';
  const [picked, setPicked] = useState<Set<string>>(() => new Set(free.map((v) => v.vehicleId)));
  const [day, setDay] = useState(action.detail.plannedDate ?? '');
  // A hora de início da parada: depois da saída das 4h por padrão, como na prévia aprovada.
  const [from, setFrom] = useState(AFTER_PULL_OUT);
  const [reason, setReason] = useState('');
  const [done, setDone] = useState<RecommendedAction | null>(null);
  const t = gainTexts(action);
  const count = pickable ? picked.size : 1;
  const invalidate = () => {
    for (const key of touched) void qc.invalidateQueries({ queryKey: key });
  };
  const confirm = useMutation({
    meta: { success: (r: unknown) => `Feito: ${((r as RecommendedAction).result ?? []).filter((x) => !x.label.startsWith('Não aberto')).length} ${plural(((r as RecommendedAction).result ?? []).filter((x) => !x.label.startsWith('Não aberto')).length, 'item criado', 'itens criados')}` },
    mutationFn: () =>
      api.post<RecommendedAction>(`/actions/${action.id}/confirm`, {
        ...(pickable ? { vehicleIds: [...picked] } : {}),
        ...(action.kind === 'ADVANCE' && day ? { plannedDate: day, startTime: from } : {}),
      }),
    onSuccess: (r) => {
      setDone(r);
      invalidate();
    },
  });
  const dismiss = useMutation({
    meta: { success: 'Ação dispensada' },
    mutationFn: () => api.post<RecommendedAction>(`/actions/${action.id}/dismiss`, { reason: reason.trim() }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
  });
  const busy = confirm.isPending || dismiss.isPending;
  // Hoje e agora sempre no fuso de São Paulo, qualquer que seja o fuso do aparelho.
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ });
  const dayOk = !!day && day >= today;
  // No dia de hoje, a parada começa dali em diante (o simulador não mexe no passado).
  const nowHhmm = new Date().toLocaleTimeString('en-GB', { timeZone: SCHEDULE_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const fromPast = dayOk && day === today && isStartTime(from) && from <= nowHhmm;
  const fromOk = isStartTime(from) && !fromPast;
  // Obrigatório à vista: o botão só acende com pelo menos um carro e, na parada, o dia (de hoje em diante) e a hora.
  const req = useRequired([
    ...(pickable ? [{ id: 'ract-cars', label: 'pelo menos um carro', ok: picked.size > 0 }] : []),
    ...(action.kind === 'ADVANCE' ? [{ id: 'ract-day', label: 'dia da parada', ok: dayOk }] : []),
    ...(action.kind === 'ADVANCE' ? [{ id: 'ract-from', label: fromPast ? 'hora de início depois de agora' : 'hora de início', ok: fromOk }] : []),
  ]);
  // O antes × depois do mês: só nas ações que param carro (preventiva antecipada e encaixe).
  const simRequest = useMemo(
    () => whatIfRequestFor(action.kind, free.filter((v) => picked.has(v.vehicleId)), day, from, dayOk && fromOk),
    [action.kind, free, picked, day, from, dayOk, fromOk],
  );
  // Sem conta para mostrar: o bloco diz o que falta, no lugar dos números.
  const simIdle =
    picked.size === 0
      ? 'Marque pelo menos um carro para ver o que muda no mês.'
      : !dayOk
        ? 'Escolha o dia da parada, de hoje em diante, para ver o que muda no mês.'
        : fromPast
          ? 'Escolha uma hora depois de agora para ver o que muda no mês.'
          : 'Escolha a hora de início para ver o que muda no mês.';
  const steps = useMemo(
    () => (action.kind === 'ADVANCE' ? action.steps.map((s, i) => (i === 0 ? advanceStep(dayOk ? day : null, fromOk ? from : null, picked.size) : s)) : action.steps),
    [action.kind, action.steps, day, from, dayOk, fromOk, picked.size],
  );
  const dismissReq = useRequired([{ id: 'ract-reason', label: 'motivo', ok: reason.trim().length >= 3 }]);
  const buttonText = action.kind === 'PARTS' ? action.button : buttonFor(action.kind, count, action.button);

  if (done) {
    const created = (done.result ?? []).filter((r) => !r.label.startsWith('Não aberto'));
    const skipped = (done.result ?? []).filter((r) => r.label.startsWith('Não aberto'));
    return (
      <Modal
        open
        onClose={onClose}
        title="Feito"
        description={<CarText text={action.title} />}
        lead={<IaBot size={28} />}
        className="ract-modal"
        width={600}
        footer={
          <button type="button" className="tp-btn tp-btn--primary" onClick={onClose}>
            Fechar
          </button>
        }
      >
        <div className="ract-panel">
          <ul className="ract-panel__done">
            {created.map((r) => (
              <li key={r.label}>
                <Check size={16} aria-hidden />
                {r.href ? (
                  <Link to={r.href} onClick={onClose}>
                    <CarText text={r.label} />
                  </Link>
                ) : (
                  <span>
                    <CarText text={r.label} />
                  </span>
                )}
              </li>
            ))}
          </ul>
          {skipped.length > 0 && (
            <div className="ract-panel__skipped">
              <strong>Ficaram de fora</strong>
              <ul>
                {skipped.map((r) => (
                  <li key={r.label}>
                    <CarText text={r.label.replace(/^Não aberto · /, '')} />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </Modal>
    );
  }

  if (mode === 'dismiss') {
    return (
      <Modal
        open
        onClose={() => !busy && onClose()}
        title="Dispensar esta ação"
        description={<CarText text={action.title} />}
        lead={<IaBot size={28} />}
        className="ract-modal"
        width={560}
        footer={
          <>
            <MissingHint req={dismissReq} />
            <button type="button" className="tp-btn tp-btn--ghost" disabled={busy} onClick={() => onMode('confirm')}>
              Voltar
            </button>
            <button type="button" className="tp-btn tp-btn--primary" disabled={busy || !dismissReq.complete} onClick={() => dismiss.mutate()}>
              {dismiss.isPending ? 'Dispensando' : 'Dispensar'}
            </button>
          </>
        }
      >
        <div className="ract-panel">
          <p className="ract-panel__lead">Ela sai da lista e não volta por 30 dias. Por quê?</p>
          <div className="ract-panel__reasons" role="group" aria-label="Motivo">
            {RECOMMENDATION_DISMISS_REASONS.map((r) => (
              <button key={r} type="button" className={`tp-btn tp-btn--sm ract-panel__reason${reason === r ? ' is-active' : ''}`} aria-pressed={reason === r} onClick={() => setReason(r)}>
                {r}
              </button>
            ))}
          </div>
          <div className="tp-field" {...dismissReq.mark('ract-reason')}>
            <label className="tp-label" htmlFor="ract-reason">
              Ou escreva o motivo
            </label>
            <input id="ract-reason" className="tp-input" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: a oficina já trocou a peça" />
          </div>
        </div>
      </Modal>
    );
  }

  // A janela abre larga, em duas colunas, quando o conteúdo não cabe numa só: com o bloco do simulador
  // (à esquerda o que se decide: por que, ganho, carros, dia e hora; à direita o efeito: o que muda no
  // mês e o que acontece ao confirmar) e, sem simulador, com a tabela de peças ou mais de uma fileira
  // de carros (à esquerda o porquê e a lista; à direita o ganho e o que acontece ao confirmar).
  // Assim nada rola por dentro; quando a lista não cabe, só ela rola.
  const split = simRequest !== undefined;
  const wide = split || action.kind === 'PARTS' || action.vehicles.length > 3;
  const why = (
    <section className="ract-panel__block">
      <h5>Por que agora</h5>
      <p>
        <CarText text={action.reason} />
      </p>
    </section>
  );
  const gains =
    t.mkbf || t.cost ? (
      <div className="ract-panel__tiles">
        <div className="ract-panel__tile">
          <span>Ganho no MKBF da frota</span>
          <strong>{t.mkbf ?? '—'}</strong>
          <small>{t.mkbfFull ?? 'sem mudança'}</small>
        </div>
        <div className="ract-panel__tile">
          <span>Custo da corretiva</span>
          <strong>{t.cost ?? '—'}</strong>
          <small>por mês, em peças</small>
        </div>
      </div>
    ) : (
      <p className="ract-panel__note">{action.gain.note}</p>
    );
  const list = (
    <>
      {action.kind === 'PARTS' ? (
        <section className="ract-panel__block">
          <h5>Peças sem saldo ({action.detail.parts?.length ?? 0})</h5>
          <div className="tp-table-wrap ract-panel__parts">
            <table className="tp-table">
              <thead>
                <tr>
                  <th>Peça</th>
                  <th className="is-num">Precisa</th>
                  <th className="is-num">Saldo</th>
                  <th className="is-num">Falta</th>
                </tr>
              </thead>
              <tbody>
                {(action.detail.parts ?? []).map((p) => (
                  <tr key={p.materialId}>
                    <td>
                      {p.description}
                      <span className="wo-table__sub">{p.code}</span>
                    </td>
                    <td className="is-num">
                      {formatNumber(p.need)} {p.unit}
                    </td>
                    <td className="is-num">{formatNumber(p.stock)}</td>
                    <td className="is-num is-strong">{formatNumber(p.missing)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        <section className="ract-panel__block tp-field" {...req.mark('ract-cars')}>
          <h5>
            Carros ({picked.size} {plural(picked.size, 'marcado', 'marcados')})
          </h5>
          <div className="ract-panel__cars" id="ract-cars" tabIndex={-1}>
            {action.vehicles.map((v) => {
              const on = picked.has(v.vehicleId);
              const label = v.ccoPrefix ?? v.code;
              return (
                <label key={v.vehicleId} className={`ract-panel__car${on ? ' is-on' : ''}${v.blocked ? ' is-blocked' : ''}`} title={v.blocked ?? undefined}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={!!v.blocked || busy}
                    onChange={() =>
                      setPicked((cur) => {
                        const next = new Set(cur);
                        if (next.has(v.vehicleId)) next.delete(v.vehicleId);
                        else next.add(v.vehicleId);
                        return next;
                      })
                    }
                  />
                  <span className="ract-panel__car-text">
                    <strong>
                      <CarText text={label} />
                    </strong>
                    <small>{v.blocked ? `Fica de fora: ${lowerFirst(v.blocked)}` : v.note}</small>
                    {action.kind === 'ADVANCE' && !v.blocked && <small>{releaseLine(dayOk ? day : null, fromOk ? from : null, v.hours)}</small>}
                  </span>
                </label>
              );
            })}
          </div>
        </section>
      )}

      {action.kind === 'ADVANCE' && (
        <div className="ract-panel__when">
          <div className="tp-field" {...req.mark('ract-day')}>
            <label className="tp-label" htmlFor="ract-day">
              Dia da parada
            </label>
            <input id="ract-day" type="date" className="tp-input" value={day} min={today} disabled={busy} onChange={(e) => setDay(e.target.value)} />
          </div>
          <div className="tp-field" {...req.mark('ract-from')}>
            <label className="tp-label" htmlFor="ract-from">
              A partir de
            </label>
            <input id="ract-from" type="time" className="tp-input" value={from} disabled={busy} onChange={(e) => setFrom(e.target.value)} />
          </div>
        </div>
      )}
    </>
  );
  const effect = (
    <>
      <section className="ract-panel__block">
        <h5>O que acontece ao confirmar</h5>
        <ol className="ract-panel__steps">
          {steps.map((s, i) => (
            <li key={s}>
              <span aria-hidden>{i + 1}</span>
              <CarText text={s} />
            </li>
          ))}
        </ol>
      </section>

      <p className="ract-panel__how">{HOW[action.kind]}</p>
    </>
  );

  return (
    <Modal
      open
      onClose={() => !busy && onClose()}
      title={<CarText text={action.title} />}
      description={
        <>
          {RECOMMENDED_ACTION_KIND_LABELS[action.kind]} · recomendada pela <IaName />
        </>
      }
      lead={<IaBot size={28} />}
      className={wide ? 'ract-modal ract-modal--split' : 'ract-modal'}
      width={wide ? 1232 : 680}
      footer={
        <>
          <MissingHint req={req} />
          <button type="button" className="tp-btn tp-btn--ghost ract-panel__dismiss" disabled={busy} onClick={() => onMode('dismiss')}>
            Dispensar
          </button>
          <span className="ract-panel__spacer" />
          <button type="button" className="tp-btn tp-btn--ghost" disabled={busy} onClick={onClose}>
            Agora não
          </button>
          <button type="button" className="tp-btn tp-btn--primary" disabled={busy || !req.complete} onClick={() => confirm.mutate()}>
            {confirm.isPending ? 'Abrindo' : buttonText}
          </button>
        </>
      }
    >
      {wide ? (
        <div className="ract-panel ract-panel--split">
          <div className="ract-panel__col">
            {why}
            {split && gains}
            {list}
          </div>
          <div className="ract-panel__col">
            {split ? <ActionWhatIf request={simRequest} day={action.kind === 'ADVANCE' ? day : undefined} idle={simIdle} /> : gains}
            {effect}
          </div>
        </div>
      ) : (
        <div className="ract-panel">
          {why}
          {gains}
          {list}
          {effect}
        </div>
      )}
    </Modal>
  );
}

/** O botão acompanha os carros marcados: "Abrir 5 inspeções" quando a pessoa desmarca um dos 6. */
function buttonFor(kind: RecommendedActionKind, n: number, fallback: string): string {
  if (kind === 'INSPECT' || kind === 'CAMPAIGN') return n === 1 ? 'Abrir inspeção' : `Abrir ${n} inspeções`;
  if (kind === 'ADVANCE') return n === 1 ? 'Programar preventiva' : `Programar ${n} preventivas`;
  if (kind === 'SEIZE') return n === 1 ? 'Encaixar preventiva' : `Encaixar ${n} preventivas`;
  return fallback;
}

/* ---- antes × depois do mês (simulador "e se") ------------------------------------------- */

/** Duração da parada simulada quando a ação não traz a do pacote: 7 h, como no motor. */
const SIM_HOURS = DEFAULT_STOP_HOURS;
const START_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Hora de início válida (HH:mm, de 0h a 23h59 de Brasília), com o mesmo limite da API. */
const isStartTime = (hhmm: string) => START_RE.test(hhmm) && hhmm <= RECOMMENDED_ACTION_LAST_START;

/**
 * O pedido ao simulador para a ação: segurar os carros marcados para preventiva. Na preventiva
 * antecipada, no dia e na hora escolhidos, pelo mês da parada; no encaixe, a partir de agora (o
 * carro já está na oficina: a hora parada vira preventiva). Nos dois, pela duração do pacote de cada
 * carro (a mesma da linha "Liberação prevista" e do passo "Cada previsão ganha o tempo da sua
 * preventiva"); sem duração conhecida, 7 h. Carros com a mesma duração vão na mesma ação, no máximo
 * 20 por ação. `undefined`: a ação não para carro e a janela
 * não mostra o bloco; `null`: o bloco aparece, mas ainda falta carro, dia ou hora.
 */
function whatIfRequestFor(kind: RecommendedActionKind, vehicles: RecommendedActionVehicle[], day: string, from: string, ready: boolean): WhatIfRequest | null | undefined {
  if (kind !== 'ADVANCE' && kind !== 'SEIZE') return undefined;
  if (!vehicles.length) return null;
  if (kind === 'ADVANCE' && !ready) return null;
  const start = kind === 'ADVANCE' ? brtIso(day, from) : undefined;
  const byHours = new Map<number, string[]>();
  for (const v of vehicles) {
    const h = v.hours && v.hours > 0 ? Math.min(v.hours, WHAT_IF_MAX_HOURS) : SIM_HOURS;
    byHours.set(h, [...(byHours.get(h) ?? []), v.vehicleId]);
  }
  const actions: WhatIfAction[] = [];
  for (const [h, ids] of [...byHours].sort((a, b) => a[0] - b[0])) {
    const sorted = [...ids].sort();
    for (let i = 0; i < sorted.length; i += WHAT_IF_MAX_CARS)
      actions.push({ kind: 'HOLD', vehicleIds: sorted.slice(i, i + WHAT_IF_MAX_CARS), stop: 'PREVENTIVE', ...(start ? { start } : {}), durationHours: h });
  }
  return start ? { month: day.slice(0, 7), actions } : { actions };
}

/** Quantos carros o pedido segura (todas as ações). */
const heldCars = (r: WhatIfRequest | null) => (r?.actions ?? []).reduce((n, a) => n + (a.kind === 'HOLD' ? a.vehicleIds.length : 0), 0);

/** Encaixe (começa agora, sem comparação): a frase da saída quando a parada tira carro dela. */
function nowNote(resp: WhatIfResponse, total: number): string | null {
  const hit = [...resp.availability.readyAtPullOut].sort((a, b) => a.carsDelta - b.carsDelta)[0];
  if (!hit || hit.carsDelta >= 0) return null;
  const n = -hit.carsDelta;
  return `A preventiva começa agora: às ${PULL_OUT_HOUR}h de ${dayMonth(hit.day)} ${inShop(n, total)}.`;
}

/** "da 0h", "das 9h", "das 9h30". */
const fromHour = (day: string, from: string) => {
  const h = Number(from.slice(0, 2));
  return `${h <= 1 ? 'da' : 'das'} ${hourLabel(brtIso(day, from))}`;
};

/** O primeiro passo da preventiva antecipada com o dia e a hora escolhidos (o texto guardado traz o dia sugerido). */
function advanceStep(day: string | null, from: string | null, n: number): string {
  const who = n === 1 ? 'do carro marcado' : 'de cada carro marcado';
  if (!day) return `Programa a parada preventiva ${who} no dia e na hora escolhidos.`;
  if (!from) return `Programa a parada preventiva ${who} para ${dayMonth(day)}, na hora escolhida.`;
  return `Programa a parada preventiva ${who} para ${dayMonth(day)}, a partir ${fromHour(day, from)} (você pode trocar o dia e a hora).`;
}

/** As quatro peças com o rótulo e sem número, enquanto a primeira conta não volta. */
function placeholderTiles(day: string | undefined): WhatIfTile[] {
  const month = day ? whatIfHeading(day.slice(0, 7)).replace('O que muda em ', '') : null;
  return [
    { label: 'Disponibilidade do mês', value: '\u00a0', tone: 'neutro' },
    { label: 'Horas disponíveis no mês', value: '\u00a0', tone: 'neutro' },
    { label: day ? `Prontos na saída de ${dayMonth(day)}` : 'Prontos na saída das 4h', value: '\u00a0', tone: 'neutro' },
    { label: month ? `MKBF de ${month}` : 'MKBF do mês', value: '\u00a0', tone: 'neutro' },
  ];
}

/**
 * "O que muda em dezembro" dentro da confirmação: o console antes × depois, que se recalcula a
 * cada carro marcado e a cada troca de dia ou hora (com o véu), a linha do relógio quando a hora
 * tira carros da saída das 4h (o sistema também calcula a mesma parada em outra hora) e a base da
 * conta em texto pequeno. Só leitura: nada é gravado aqui.
 */
function ActionWhatIf({ request, day, idle }: { request: WhatIfRequest | null; day?: string; idle: string }) {
  const sim = useWhatIf(request, { alternative: day ? pullOutAlternative : undefined });
  const data = sim.data;
  const busy = sim.busy || sim.loading;
  const startOf = (r: WhatIfRequest | null) => {
    const a = r?.actions[0];
    return a && a.kind === 'HOLD' ? a.start : undefined;
  };
  const mainStart = startOf(sim.request);
  // Quantos carros a conta na tela segura (não os marcados agora): a frase anda junto com os números.
  const total = heldCars(sim.request);
  const altStart = startOf(sim.alternativeRequest);
  const note = data
    ? mainStart
      ? pullOutNote({ resp: data, start: mainStart }, sim.alternative && altStart ? { resp: sim.alternative, start: altStart } : null, total)
      : nowNote(data, total)
    : null;
  const heading = data ? whatIfHeading(data) : day ? whatIfHeading(day.slice(0, 7)) : whatIfHeading(new Date().toLocaleDateString('sv-SE', { timeZone: SCHEDULE_TZ }).slice(0, 7));
  const legend = data ? `${data.coverage.replace(/\.$/, '')} · recalcula a cada carro marcado` : null;
  const tiles = data ? toTiles(data, { monthName: true, reference: sim.alternative, pullOutDay: day }) : placeholderTiles(day);
  const basis = data ? whatIfBasis(data) : '';
  // Recusa do motor (400) vem com o motivo em português; falha de rede ou do servidor, a frase padrão.
  const error =
    request && sim.error && !busy
      ? sim.error instanceof ApiError && sim.error.body.statusCode >= 400 && sim.error.body.statusCode < 500 && sim.error.body.statusCode !== 401 && sim.error.body.statusCode !== 403
        ? sim.error.message
        : 'Não foi possível simular. Tente novamente.'
      : null;

  return (
    <section className={`ract-panel__block ract-sim${busy ? ' is-busy' : ''}`} aria-live="polite" aria-busy={busy}>
      <div className="ract-sim__head">
        <h5>{heading}</h5>
        {legend && !error && <span>{legend}</span>}
      </div>
      {!request ? (
        <WhatIfBasis>{idle}</WhatIfBasis>
      ) : error ? (
        // O corpo segue o pedido mais novo: com erro nele, os números anteriores saem da tela.
        <div className="ract-sim__error">
          <p>{error}</p>
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={sim.retry}>
            <RefreshCw size={14} aria-hidden /> Simular de novo
          </button>
        </div>
      ) : (
        <>
          <WhatIfConsole tiles={tiles} busy={busy} />
          {note && <WhatIfNote>{note}</WhatIfNote>}
          {basis && (
            <WhatIfBasis>
              <CarText text={basis} />
            </WhatIfBasis>
          )}
        </>
      )}
    </section>
  );
}
