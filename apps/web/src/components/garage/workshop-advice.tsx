import { Fragment, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, RotateCcw, ShieldAlert } from 'lucide-react';
import {
  DAY_PLAN_SLOTS,
  OFFICE_STATUS_LABELS,
  REPEAT_WINDOW_DAYS,
  type DayPlan,
  type DayPlanItem,
  type DayPlanSlot,
  type RepeatChain,
  type RepeatChainDetail,
  type RepeatFailures,
  type VehicleRepeats,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { useUiState } from '@/features/auth/use-ui-pref';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Drawer } from '@/components/ui/drawer';
import { Pager } from '@/components/ui/pager';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { BrandLoader } from '@/components/brand/brand-loader';
import { IaBot, IaName } from '@/features/ia/ia-mark';
import { useTableFilters } from '@/lib/table-filters';
import { usePager } from '@/lib/pager';

/**
 * Apoio à decisão da oficina, na Garagem:
 *  - Plano de hoje (topo da aba Garagem): os carros que voltam à rua hoje, em duas formas de ver
 *    (Meta do dia e Por horário), com o bloco "Inspecionar antes de soltar" dos carros de risco;
 *  - Serviços que não resolveram: a lista para o PCM, o selo na linha da planilha e o aviso no
 *    painel de liberação e na OS.
 * O sistema calcula tudo; a ia.Transppass só redige a frase do plano.
 */

const TZ = 'America/Sao_Paulo';
const hour = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
/** "03/11" a partir de "2026-11-03". */
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const fmt1 = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 1 });

const PLAN_KEY = ['garage', 'advice', 'plan'];
const REPEATS_KEY = ['garage', 'advice', 'repeats'];
const SLOT_ORDER: DayPlanSlot[] = ['MORNING', 'AFTERNOON', 'EVENING'];

type PlanView = 'goal' | 'slots';
const PLAN_VIEWS: { id: PlanView; label: string }[] = [
  { id: 'goal', label: 'Meta do dia' },
  { id: 'slots', label: 'Por horário' },
];

/** O selo de situação da Garagem (mesmas cores da planilha); liberado sai verde. */
function PlanStatus({ item }: { item: DayPlanItem }) {
  const s = item.releasedAt ? 'ENCERRADA' : item.status;
  return (
    <span className="wa-status" data-s={s}>
      {item.releasedAt ? 'Liberado' : OFFICE_STATUS_LABELS[s]}
    </span>
  );
}

/** O que falta, ou a hora em que saiu. */
const itemNote = (i: DayPlanItem) => (i.releasedAt ? `Liberado às ${hour(i.releasedAt)}` : [i.next, i.partNote].filter(Boolean).join(' · '));

// --- Plano de hoje ---------------------------------------------------------------------------

export function DayPlanCard() {
  const qc = useQueryClient();
  const [view, setView] = useUiState<PlanView>('garagem.plano.visao', 'goal');
  const current = PLAN_VIEWS.some((v) => v.id === view) ? view : 'goal';
  const query = useQuery({ queryKey: PLAN_KEY, queryFn: () => api.get<DayPlan>('/garage/advice/plan'), refetchInterval: 60_000 });
  const rebuild = useMutation({
    meta: { success: 'Plano refeito com as fichas de agora' },
    mutationFn: () => api.post<DayPlan>('/garage/advice/plan/rebuild'),
    onSuccess: (d) => qc.setQueryData(PLAN_KEY, d),
  });
  const p = query.data;

  return (
    <CollapsibleCard
      id="garagem.plano"
      className="tp-card wa-plan"
      headClassName="tp-card__head wa-head"
      label="Plano de hoje"
      head={
        <>
          <div className="wa-title">
            <span className="wa-bot" aria-hidden>
              <IaBot size={30} />
            </span>
            <div>
              <h3>Plano de hoje</h3>
              <span className="chart__hint">
                {p ? `Montado às ${hour(p.builtAt)} com as fichas abertas; vale o dia todo` : 'Os carros que dá para devolver à rua hoje'}
              </span>
            </div>
          </div>
          <div className="wa-tools">
            <span className="tp-segmented" role="tablist" aria-label="Forma de ver o plano">
              {PLAN_VIEWS.map((v) => (
                <button key={v.id} type="button" role="tab" aria-selected={current === v.id} className={`tp-segmented__item${current === v.id ? ' is-active' : ''}`} onClick={() => setView(v.id)}>
                  {v.label}
                </button>
              ))}
            </span>
            <button
              type="button"
              className="tp-btn tp-btn--ghost tp-btn--sm"
              onClick={() => rebuild.mutate()}
              disabled={rebuild.isPending}
              title="Montar o plano de novo com as fichas de agora (o progresso do plano atual se perde)"
            >
              <RefreshCw size={14} aria-hidden className={rebuild.isPending ? 'is-spinning' : undefined} /> Refazer o plano
            </button>
          </div>
        </>
      }
    >
      {query.isPending ? (
        <div className="wa-loading">
          <BrandLoader size={44} label="Montando o plano" />
        </div>
      ) : query.isError || !p ? (
        <p className="tp-table__empty">Não foi possível montar o plano agora. Tente Refazer o plano.</p>
      ) : (
        <div className="wa-body">
          <div className="wa-say">
            <p>
              {p.written && (
                <>
                  <IaName />{' '}
                </>
              )}
              {p.headline.replace(/^Leitura de teste: /, '')}
            </p>
            <small>{p.subline}</small>
          </div>
          {p.total > 0 && (current === 'goal' ? <GoalView plan={p} /> : <SlotsView plan={p} />)}
          {p.riskCars.length > 0 && <RiskBlock plan={p} />}
        </div>
      )}
    </CollapsibleCard>
  );
}

/** 1A: a meta do dia, o progresso e a lista em ordem. */
function GoalView({ plan }: { plan: DayPlan }) {
  return (
    <>
      <div className="wa-progress">
        <div className="wa-bar" role="progressbar" aria-valuemin={0} aria-valuemax={plan.total} aria-valuenow={plan.released} aria-label="Carros do plano liberados">
          <i style={{ width: `${(plan.released / plan.total) * 100}%` }} />
        </div>
        <span>
          {plan.released} de {plan.total} {plural(plan.total, 'liberado', 'liberados')}
        </span>
      </div>
      <ol className="wa-rows">
        {plan.items.map((i, n) => (
          <li key={i.workOrderId} className={`wa-row${i.releasedAt ? ' is-done' : ''}`}>
            <span className="wa-row__n">{n + 1}</span>
            <Link className="wa-row__car" to={`/os/${i.workOrderId}`} title={`Abrir a ${i.workOrderCode}`}>
              <CarCode code={i.vehicleCode} />
            </Link>
            <span className="wa-row__what">
              <b>{i.failure}</b>
              <span>
                {itemNote(i)}
                {!i.releasedAt && <span className="wa-row__goal"> · meta: {DAY_PLAN_SLOTS[i.slot].label.toLowerCase()}</span>}
              </span>
              {i.atRisk && !i.releasedAt && (
                <span className="wa-row__risk">
                  <ShieldAlert size={13} aria-hidden /> Entre os carros de maior risco: inspecionar antes de soltar
                </span>
              )}
            </span>
            <PlanStatus item={i} />
          </li>
        ))}
      </ol>
    </>
  );
}

/** 1B: os mesmos carros por meta de horário. */
function SlotsView({ plan }: { plan: DayPlan }) {
  return (
    <div className="wa-slots">
      {SLOT_ORDER.map((slot) => {
        const items = plan.items.filter((i) => i.slot === slot);
        if (!items.length) return null;
        const done = items.filter((i) => i.releasedAt).length;
        return (
          <section key={slot} className="wa-slot">
            <header>
              <b>{DAY_PLAN_SLOTS[slot].label}</b>
              <span>{done ? `${done} de ${items.length} ${plural(items.length, 'liberado', 'liberados')}` : DAY_PLAN_SLOTS[slot].note}</span>
            </header>
            <div className="wa-chips">
              {items.map((i) => (
                <Link key={i.workOrderId} to={`/os/${i.workOrderId}`} className={`wa-chip${i.releasedAt ? ' is-done' : ''}`} title={`Abrir a ${i.workOrderCode}`}>
                  <b>
                    <CarCode code={i.vehicleCode} />
                    {i.atRisk && !i.releasedAt && <ShieldAlert size={13} aria-label="Entre os carros de maior risco" />}
                  </b>
                  <span>{i.failure}</span>
                  <small>{itemNote(i)}</small>
                </Link>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** 3A: carros de risco que estão na oficina agora. */
function RiskBlock({ plan }: { plan: DayPlan }) {
  return (
    <section className="wa-risk">
      <header>
        <b>Inspecionar antes de soltar</b>
        <span>
          {plural(plan.riskCars.length, 'Este carro está', 'Estes carros estão')} na oficina e entre os 20 com mais chance de quebrar nos próximos 14 dias.
        </span>
      </header>
      <ul>
        {plan.riskCars.map((c) => (
          <li key={c.vehicleId}>
            <Link to={`/os/${c.workOrderId}`} className="wa-risk__car">
              <CarCode code={c.vehicleCode} />
            </Link>
            <span className="wa-risk__why">
              <span className="wa-meter" aria-hidden>
                <i style={{ width: `${Math.max(8, c.level * 100)}%` }} />
              </span>
              <span>{c.reason}</span>
            </span>
            <span className="wa-risk__where">{c.where}</span>
          </li>
        ))}
      </ul>
      {plan.riskHitPer20 !== null && (
        <small className="wa-foot">
          Nos últimos 6 meses, {fmt1(plan.riskHitPer20)} de cada 20 carros dessa lista quebraram em até 14 dias.
        </small>
      )}
    </section>
  );
}

// --- Serviço que não resolveu -------------------------------------------------------------------

const chainTitle = (c: Pick<RepeatChain, 'times' | 'family' | 'spanDays'>) => `${c.times}ª vez por ${c.family} em ${c.spanDays} ${plural(c.spanDays, 'dia', 'dias')}`;

/** Selo curto na linha da planilha: "3ª vez". A dica diz o sistema e o prazo. */
export function RepeatChip({ chains }: { chains: RepeatChain[] | undefined }) {
  if (!chains?.length) return null;
  const top = chains[0]!;
  const tip = chains.map(chainTitle).join(' · ');
  return (
    <span className="wa-again" title={`Serviço que não resolveu: ${tip}`} aria-label={`Serviço que não resolveu: ${tip}`}>
      <RotateCcw size={12} aria-hidden />
      {top.times}ª vez
    </span>
  );
}

/** A linha do tempo das vezes, com os dias entre uma e outra. */
function Timeline({ days }: { days: string[] }) {
  return (
    <div className="wa-tl">
      {days.map((d, i) => (
        <Fragment key={d + i}>
          {i > 0 && (
            <span className="wa-tl__gap">
              <span>{daysBetween(days[i - 1]!, d)} d</span>
            </span>
          )}
          <span className="wa-tl__p">
            <i />
            {dm(d)}
          </span>
        </Fragment>
      ))}
    </div>
  );
}

/** Na tabela: um ponto por vez e o intervalo de datas, numa linha só. */
function TimelineShort({ days }: { days: string[] }) {
  return (
    <span className="wa-tls" title={days.map(dm).join(' · ')}>
      <span className="wa-tls__dots" aria-hidden>
        {days.map((d, i) => (
          <i key={d + i} />
        ))}
      </span>
      <span>
        {dm(days[0]!)} a {dm(days[days.length - 1]!)}
      </span>
    </span>
  );
}

/** O que costuma resolver em carros iguais, em uma frase honesta. */
function FixText({ c }: { c: RepeatChainDetail }) {
  if (!c.fix) return <p className="wa-fix">Ainda não há casos suficientes em carros iguais para dizer o que resolve essa falha.</p>;
  const base = `Em ${c.model ?? 'carros do mesmo modelo'}, das ${c.fix.of} vezes em que essa falha parou de voltar, ${c.fix.cases} tiveram a troca de ${c.fix.part} no último conserto.`;
  return (
    <p className="wa-fix">
      {base}
      {c.fixAlreadyTried ? ' Neste carro essa peça já foi trocada sem resolver: vale procurar a causa em volta dela.' : ' Neste carro ela ainda não foi trocada.'}
    </p>
  );
}

/** O detalhe de uma cadeia: linha do tempo, o que foi feito em cada vez e o que costuma resolver. */
function ChainDetail({ c, showLinks = true }: { c: RepeatChainDetail; showLinks?: boolean }) {
  return (
    <div className="wa-chain">
      <Timeline days={c.days} />
      <ol className="wa-eps">
        {c.episodes.map((e) => (
          <li key={e.day}>
            <span className="wa-eps__d">{dm(e.day)}</span>
            <div>
              <b>
                {e.kind} · {e.found}
              </b>
              <span>{e.actions ?? 'Sem descrição do serviço na ficha'}</span>
              {e.parts.length > 0 && <small>Peças: {e.parts.join(', ')}</small>}
            </div>
          </li>
        ))}
      </ol>
      <FixText c={c} />
      {showLinks && (
        <div className="wa-acts">
          {c.openWorkOrder && (
            <Link to={`/os/${c.openWorkOrder.id}`} className="tp-btn tp-btn--primary tp-btn--sm">
              Abrir a {c.openWorkOrder.code}
            </Link>
          )}
          <Link to={`/frota/${c.vehicleId}`} className="tp-btn tp-btn--ghost tp-btn--sm">
            Ver o histórico do carro
          </Link>
        </div>
      )}
    </div>
  );
}

/**
 * 2A: o aviso na hora certa. Aparece no painel de liberação da Garagem e na OS quando o carro tem
 * a mesma falha voltando. Não trava nada.
 */
export function RepeatAlert({ vehicleId, compact = false }: { vehicleId: string; compact?: boolean }) {
  const { data } = useQuery({
    queryKey: [...REPEATS_KEY, vehicleId],
    queryFn: () => api.get<VehicleRepeats>(`/garage/advice/repeats/${vehicleId}`),
    staleTime: 5 * 60_000,
  });
  if (!data?.chains.length) return null;
  return (
    <div className={`wa-alert${compact ? ' wa-alert--compact' : ''}`} role="note">
      {data.chains.map((c) => (
        <div key={c.familyKey} className="wa-alert__one">
          <b className="wa-alert__t">
            <RotateCcw size={15} aria-hidden /> {chainTitle(c)}
          </b>
          <ChainDetail c={c} showLinks={!compact} />
        </div>
      ))}
    </div>
  );
}

/** 2B: a lista para o PCM, com filtros, paginação e o detalhe no painel lateral. */
export function RepeatFailuresCard() {
  const { data, isPending, isError } = useQuery({ queryKey: REPEATS_KEY, queryFn: () => api.get<RepeatFailures>('/garage/advice/repeats'), staleTime: 5 * 60_000 });
  const [opened, setOpened] = useState<RepeatChain | null>(null);
  const chains = useMemo(() => data?.chains ?? [], [data]);
  const families = useMemo(() => [...new Set(chains.map((c) => c.family))].sort((a, b) => a.localeCompare(b, 'pt-BR')), [chains]);
  const filters = useTableFilters(
    'garagem.repetidas',
    chains,
    [
      { key: 'car', kind: 'text', label: 'carro', get: (r) => r.vehicleCode, placeholder: 'Buscar carro' },
      { key: 'family', kind: 'select', label: 'sistema', get: (r) => r.family, options: families, all: 'Todos' },
      { key: 'times', kind: 'number', label: 'vezes', get: (r) => r.times, placeholder: '>2' },
      { key: 'days', kind: 'none' },
      { key: 'rescues', kind: 'number', label: 'socorros', get: (r) => r.rescues },
      { key: 'os', kind: 'select', label: 'na oficina', get: (r) => (r.openWorkOrder ? 'Na oficina' : 'Na rua'), options: ['Na oficina', 'Na rua'], all: 'Todos' },
    ],
    { car: (r) => r.vehicleCode },
  );
  const pager = usePager('garagem.repetidas', filters.rows.length, filters.resetKey);
  const s = data?.summary;

  return (
    <CollapsibleCard
      id="garagem.repetidas"
      className="tp-card wa-repeats"
      headClassName="tp-card__head wa-head"
      label="Serviços que não resolveram"
      defaultCollapsed
      head={
        <div className="wa-title">
          <span className="wa-icon" aria-hidden>
            <RotateCcw size={18} />
          </span>
          <div>
            <h3>
              Serviços que não resolveram
              {chains.length > 0 && <span className="wa-count">{chains.length} {plural(chains.length, 'caso', 'casos')}</span>}
            </h3>
            <span className="chart__hint">a mesma falha voltando no mesmo carro em até {REPEAT_WINDOW_DAYS} dias</span>
          </div>
        </div>
      }
    >
      {isPending ? (
        <div className="wa-loading">
          <BrandLoader size={44} label="Carregando" />
        </div>
      ) : isError ? (
        <p className="tp-table__empty">Não foi possível carregar a lista agora.</p>
      ) : (
        <div className="wa-body">
          {s && s.breakdowns > 0 && (
            <p className="wa-summary">
              De {dm(s.from)} a {dm(s.to)}, <b>{s.returns.toLocaleString('pt-BR')}</b> das {s.breakdowns.toLocaleString('pt-BR')} quebras com defeito constatado foram a mesma falha voltando no mesmo carro;{' '}
              {s.rescueReturns.toLocaleString('pt-BR')} delas viraram socorro na rua.
            </p>
          )}
          {chains.length === 0 ? (
            <div className="tp-table__empty">
              <b>Nenhuma falha voltando agora</b>
              <span>Nenhum carro teve a mesma falha de volta nos últimos {REPEAT_WINDOW_DAYS} dias.</span>
            </div>
          ) : (
            <>
              <div className="dtc__filters" role="group" aria-label="Filtros">
                <FilterTools filters={filters} />
              </div>
              <div className="tp-table-wrap">
                <table className="tp-table tp-table--filters wa-table">
                  <thead>
                    <tr>
                      <th>Carro</th>
                      <th>Sistema</th>
                      <th>Vezes</th>
                      <th>Quando</th>
                      <th className="is-num">Socorros</th>
                      <th>Agora</th>
                    </tr>
                    <FilterRow filters={filters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={filters} colSpan={6}>
                      Nenhum caso com esses filtros.
                    </FilterEmpty>
                    {pager.slice([...filters.rows]).map((c) => (
                      <tr key={`${c.vehicleId}:${c.familyKey}`} className="is-clickable" onClick={() => setOpened(c)}>
                        <td>
                          <button type="button" className="wa-link" onClick={() => setOpened(c)}>
                            <CarCode code={c.vehicleCode} />
                          </button>
                          {c.model && <small className="tp-muted wa-model">{c.model}</small>}
                        </td>
                        <td>{c.family}</td>
                        <td>
                          <span className="tp-badge tp-badge--pending">
                            {c.times} vezes em {c.spanDays} {plural(c.spanDays, 'dia', 'dias')}
                          </span>
                        </td>
                        <td>
                          <TimelineShort days={c.days} />
                        </td>
                        <td className="is-num">{c.rescues}</td>
                        <td>
                          {c.openWorkOrder ? (
                            <Link to={`/os/${c.openWorkOrder.id}`} onClick={(e) => e.stopPropagation()}>
                              Na oficina ({c.openWorkOrder.code})
                            </Link>
                          ) : (
                            <span className="tp-muted">Na rua</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager pager={pager} label="casos" />
              </div>
            </>
          )}
        </div>
      )}
      <RepeatDrawer chain={opened} onClose={() => setOpened(null)} />
    </CollapsibleCard>
  );
}

function RepeatDrawer({ chain, onClose }: { chain: RepeatChain | null; onClose: () => void }) {
  const carLabel = useCarLabel();
  const { data, isError } = useQuery({
    queryKey: [...REPEATS_KEY, chain?.vehicleId],
    queryFn: () => api.get<VehicleRepeats>(`/garage/advice/repeats/${chain!.vehicleId}`),
    enabled: Boolean(chain),
    staleTime: 5 * 60_000,
  });
  const detail = chain && data?.vehicleId === chain.vehicleId ? data.chains.find((c) => c.familyKey === chain.familyKey) : null;
  return (
    <Drawer
      open={Boolean(chain)}
      onClose={onClose}
      wide
      eyebrow="Serviço que não resolveu"
      title={chain ? chainTitle(chain) : ''}
      description={chain ? `Carro ${carLabel(chain.vehicleCode)}${chain.model ? ` · ${chain.model}` : ''}` : undefined}
    >
      {isError ? (
        <p className="tp-muted">Não foi possível abrir o detalhe agora.</p>
      ) : detail ? (
        <ChainDetail c={detail} />
      ) : (
        <div className="wa-loading">
          <BrandLoader size={44} label="Carregando" />
        </div>
      )}
    </Drawer>
  );
}
