import { Fragment, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, RefreshCw, RotateCcw, ShieldAlert } from 'lucide-react';
import {
  DAY_PLAN_SLOTS,
  OFFICE_STATUS_LABELS,
  REPEAT_WINDOW_DAYS,
  type DayPlan,
  type DayPlanItem,
  type DayPlanSlot,
  type RepeatCauses,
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
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { BrandLoader } from '@/components/brand/brand-loader';
import { IaBot, IaName } from '@/features/ia/ia-mark';
import { useTableFilters } from '@/lib/table-filters';
import { usePager } from '@/lib/pager';
import { useOfficeStatus } from './use-office-status';

/**
 * Apoio à decisão da oficina, na Garagem:
 *  - Plano de hoje (topo da aba Garagem): os carros que voltam à rua hoje, em duas formas de ver
 *    (Meta do dia e Por horário), com o bloco "Inspecionar antes de soltar" dos carros de risco;
 *  - Falhas reincidentes: a lista para o PCM, o selo na linha da planilha e o aviso no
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
/** A frase do plano em duas partes: a primeira oração (até a primeira vírgula, dois-pontos ou ponto) e o resto. */
function leadParts(text: string): [string, string] {
  const at = text.search(/[,;:.](\s|$)/);
  return at > 0 ? [text.slice(0, at), text.slice(at)] : [text, ''];
}

const PLAN_KEY = ['garage', 'advice', 'plan'];
const REPEATS_KEY = ['garage', 'advice', 'repeats'];
const SLOT_ORDER: DayPlanSlot[] = ['MORNING', 'AFTERNOON', 'EVENING'];

type PlanView = 'goal' | 'slots';
const PLAN_VIEWS: { id: PlanView; label: string }[] = [
  { id: 'goal', label: 'Meta do dia' },
  { id: 'slots', label: 'Por horário' },
];

/**
 * O selo de situação da Garagem: o mesmo nome e a mesma cor da planilha logo abaixo, inclusive a
 * etapa ("Serv. limpeza"). Enquanto a planilha não carregou, o status que veio com o plano.
 */
function PlanStatus({ item }: { item: DayPlanItem }) {
  const office = useOfficeStatus();
  const live = office(item.workOrderId, item.status);
  if (live.fromSheet && live.status) {
    return (
      <span className="wa-status" data-s={live.status}>
        {live.label}
      </span>
    );
  }
  const s = item.releasedAt ? 'ENCERRADA' : item.status;
  return (
    <span className="wa-status" data-s={s}>
      {OFFICE_STATUS_LABELS[s]}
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
        <QueryError message="Não foi possível montar o plano." onRetry={() => void query.refetch()} busy={query.isFetching} />
      ) : (
        <div className="wa-body">
          <div className="wa-say">
            <p>
              {p.written && (
                <>
                  <IaName />{' '}
                </>
              )}
              <LeadText text={p.headline.replace(/^Leitura de teste: /, '')} />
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

/** A primeira oração em negrito, como na frase de leitura do fluxo da garagem. */
function LeadText({ text }: { text: string }) {
  const [first, rest] = leadParts(text);
  return (
    <>
      <b>{first}</b>
      {rest}
    </>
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
                  <ShieldAlert size={13} aria-hidden /> Entre os carros de maior risco: inspecionar antes de liberar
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
        <b>Inspecionar antes de liberar</b>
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

// --- Falha reincidente -------------------------------------------------------------------

/** Dias entre a primeira e a última vez contados pelas datas da linha do tempo, para o título e a linha baterem. */
const chainSpan = (c: Pick<RepeatChain, 'spanDays' | 'days'>) => (c.days.length > 1 ? daysBetween(c.days[0]!, c.days[c.days.length - 1]!) : c.spanDays);
const chainTitle = (c: Pick<RepeatChain, 'times' | 'family' | 'spanDays' | 'days'>) => {
  const span = chainSpan(c);
  return `${c.times}ª vez por ${c.family} em ${span} ${plural(span, 'dia', 'dias')}`;
};

/** Selo curto na linha da planilha: "3ª vez". A dica diz o sistema e o prazo. */
export function RepeatChip({ chains }: { chains: RepeatChain[] | undefined }) {
  if (!chains?.length) return null;
  const top = chains[0]!;
  const tip = chains.map(chainTitle).join(' · ');
  return (
    <span className="wa-again" title={`Falha reincidente: ${tip}`} aria-label={`Falha reincidente: ${tip}`}>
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

/** De onde veio a base, para a frase: "O500 U-AC", "carros da mesma família (O500)", "carros a diesel da frota", "toda a frota". */
function causePlace(c: RepeatChainDetail, k: RepeatCauses): string {
  if (k.scope === 'MODEL') return k.scopeLabel || c.model || 'carros iguais';
  if (k.scope === 'CHASSIS_FAMILY') return `carros da mesma família (${k.scopeLabel})`;
  if (k.scope === 'TECHNOLOGY') return `carros ${k.scopeLabel} da frota`;
  return 'toda a frota';
}

/** A frase que apresenta a lista: diz a base, quantas vezes a falha parou de voltar e, fora dos carros iguais, por que a base é outra. */
function causeLead(c: RepeatChainDetail, k: RepeatCauses): string {
  const place = causePlace(c, k);
  const times = `${k.of} ${plural(k.of, 'vez', 'vezes')} em que essa falha parou de voltar`;
  if (k.confidence === 'HINT') return `Indício, com poucos casos: nas ${times} em ${place}, a causa estava em:`;
  if (k.scope === 'MODEL') return `Em ${place}, das ${times}, a causa estava em:`;
  const few = k.scope === 'CHASSIS_FAMILY' ? (c.model ?? 'carros iguais') : k.scope === 'TECHNOLOGY' ? 'carros iguais' : 'carros parecidos';
  return `Ainda há poucos casos em ${few}. Em ${place}, das ${times}, a causa estava em:`;
}

/**
 * Onde a causa costuma estar: a linha principal do caso. O item constatado na ficha que encerrou a
 * mesma falha em outros carros, com a contagem; a peça do conserto vem de complemento, quando há.
 * Sem base nenhuma, diz isso e o próximo passo.
 */
function Causes({ c, showFix = true }: { c: RepeatChainDetail; showFix?: boolean }) {
  const k = c.causes;
  const top = k ? Math.max(...k.items.map((i) => i.cases)) : 0;
  return (
    <section className="wa-cause">
      <header className="wa-cause__head">
        <h4>Onde a causa costuma estar</h4>
        {k?.confidence === 'HINT' && <span className="tp-badge">Indício</span>}
        {k?.scope === 'FLEET' && <span className="tp-badge">Base ampliada</span>}
      </header>
      {k ? (
        <>
          <p className="wa-cause__lead">{causeLead(c, k)}</p>
          <ol className="wa-cause__list">
            {k.items.map((i) => (
              <li key={i.label}>
                <b>{i.label}</b>
                <span className="wa-cause__bar" aria-hidden>
                  <i style={{ width: `${Math.round((i.cases / top) * 100)}%` }} />
                </span>
                <span className="wa-cause__n">
                  {i.cases} de {k.of}
                </span>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="wa-cause__lead">
          Essa falha ainda não parou de voltar em nenhum outro carro da frota no último ano, então não há conserto para comparar. Próximo passo: registrar o diagnóstico na OS antes de repetir um dos
          serviços abaixo.
        </p>
      )}
      {showFix && c.fix && (
        <p className="wa-cause__part">
          Peça mais aplicada no conserto que encerrou, em carros iguais: <b>{c.fix.part}</b> ({c.fix.cases} de {c.fix.of}).{' '}
          {c.fixAlreadyTried ? 'Neste carro ela já foi trocada sem resolver: vale procurar a causa em volta dela.' : 'Neste carro ela ainda não foi trocada.'}
        </p>
      )}
    </section>
  );
}

/** O detalhe de um caso: linha do tempo, onde a causa costuma estar e o que já foi feito em cada vez. */
function ChainDetail({ c, showLinks = true, showFix = true }: { c: RepeatChainDetail; showLinks?: boolean; showFix?: boolean }) {
  return (
    <div className="wa-chain">
      <Timeline days={c.days} />
      {/* A API anterior a esta regra não manda `causes`: o bloco só aparece com o contrato novo. */}
      {c.causes !== undefined && <Causes c={c} showFix={showFix} />}
      <section className="wa-done">
        <h4>O que já foi feito neste carro</h4>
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
                {e.returnRate && (
                  <small className="wa-eps__rate">
                    Em carros iguais, depois desse serviço a falha voltou em {e.returnRate.returned} de {e.returnRate.of} vezes.
                  </small>
                )}
              </div>
            </li>
          ))}
        </ol>
      </section>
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
  if (compact)
    return (
      <div className="wa-alert wa-alert--compact" role="note">
        {data.chains.map((c) => (
          <RepeatSummary key={c.familyKey} c={c} />
        ))}
      </div>
    );
  return (
    <div className="wa-alert" role="note">
      {data.chains.map((c) => (
        <div key={c.familyKey} className="wa-alert__one">
          <b className="wa-alert__t">
            <RotateCcw size={15} aria-hidden /> {chainTitle(c)}
          </b>
          <ChainDetail c={c} showLinks />
        </div>
      ))}
    </div>
  );
}

/** A causa que mais aparece nos consertos que encerraram a mesma falha em outros carros. */
const topCause = (c: RepeatChainDetail) => (c.causes?.items.length ? c.causes.items.reduce((a, b) => (b.cases > a.cases ? b : a)) : null);

/**
 * R11: no painel Liberar (caixinha L) o aviso cabe em duas linhas: a causa mais comum e se a peça
 * do conserto já foi trocada neste carro. "Ver o caso" abre o detalhe ali mesmo.
 */
function RepeatSummary({ c }: { c: RepeatChainDetail }) {
  const [open, setOpen] = useState(false);
  const k = c.causes;
  const top = topCause(c);
  const low = (t: string) => t.toLocaleLowerCase('pt-BR');
  // A peça do conserto que já leva o nome da causa ("Compressor do ar-condicionado") não se repete.
  const samePart = !!(top && c.fix && low(c.fix.part).includes(low(top.label)));
  const cause =
    k === undefined ? null : !top || !k ? (
      'Ainda não há conserto em outro carro para comparar: registre o diagnóstico na OS.'
    ) : (
      <>
        {k.confidence === 'HINT' ? 'Com poucos casos, em ' : 'Em '}
        {k.scope === 'MODEL' ? 'carros iguais' : causePlace(c, k)}, a causa mais frequente foi <b>{low(top.label)}</b> ({top.cases} de {k.of} {plural(k.of, 'vez', 'vezes')}).
      </>
    );
  const fix = !c.fix ? null : samePart ? (
    c.fixAlreadyTried ? ' Neste carro essa peça já foi trocada sem resolver.' : ' Neste carro essa peça ainda não foi trocada.'
  ) : (
    <>
      {' '}Peça mais usada no conserto: <b>{low(c.fix.part)}</b>, {c.fixAlreadyTried ? 'já trocada neste carro sem resolver.' : 'ainda não trocada neste carro.'}
    </>
  );
  return (
    <div className="wa-alert__one">
      <div className="wa-sum__top">
        <b className="wa-alert__t">
          <RotateCcw size={15} aria-hidden /> Falha reincidente: {chainTitle(c)}
        </b>
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm wa-sum__btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Recolher' : 'Ver o caso'}
          <ChevronDown size={16} aria-hidden />
        </button>
      </div>
      {(cause || fix) && (
        <p className="wa-sum__p">
          {cause}
          {fix}
        </p>
      )}
      {/* A peça do conserto já está na frase acima: o caso aberto não a repete. */}
      {open && <ChainDetail c={c} showLinks={false} showFix={false} />}
    </div>
  );
}

/** 2B: a lista para o PCM, com filtros, paginação e o detalhe no painel lateral. */
export function RepeatFailuresCard() {
  const { data, isPending, isError, isFetching, refetch } = useQuery({ queryKey: REPEATS_KEY, queryFn: () => api.get<RepeatFailures>('/garage/advice/repeats'), staleTime: 5 * 60_000 });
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
      label="Falhas reincidentes"
      defaultCollapsed
      head={
        <div className="wa-title">
          <div>
            <h3>
              Falhas reincidentes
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
        <QueryError message="Não foi possível carregar as falhas reincidentes." onRetry={() => void refetch()} busy={isFetching} />
      ) : (
        <div className="wa-body">
          {s && s.breakdowns > 0 && (
            <p className="wa-summary">
              De {dm(s.from)} a {dm(s.to)}, <b>{s.returns.toLocaleString('pt-BR')}</b> das {s.breakdowns.toLocaleString('pt-BR')} quebras com defeito constatado foram a mesma falha voltando no mesmo carro;{' '}
              {s.rescueReturns.toLocaleString('pt-BR')} delas viraram socorro na rua.
            </p>
          )}
          {data?.dataThrough && <small className="wa-foot">Dados atualizados até {dm(data.dataThrough)}.</small>}
          {chains.length === 0 ? (
            <EmptyState title="Nenhuma falha voltando agora" hint={`Nenhum carro teve a mesma falha de volta nos últimos ${REPEAT_WINDOW_DAYS} dias.`} />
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
                            {c.times} vezes em {chainSpan(c)} {plural(chainSpan(c), 'dia', 'dias')}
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
  const { data, isError, isFetching, refetch } = useQuery({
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
      eyebrow="Falha reincidente"
      title={chain ? chainTitle(chain) : ''}
      description={chain ? `Carro ${carLabel(chain.vehicleCode)}${chain.model ? ` · ${chain.model}` : ''}` : undefined}
      footer={
        detail ? (
          <>
            <Link to={`/frota/${detail.vehicleId}`} className="tp-btn tp-btn--ghost">
              Ver o histórico do carro
            </Link>
            {detail.openWorkOrder && (
              <Link to={`/os/${detail.openWorkOrder.id}`} className="tp-btn tp-btn--primary">
                Abrir a {detail.openWorkOrder.code}
              </Link>
            )}
          </>
        ) : undefined
      }
    >
      {isError ? (
        <QueryError message="Não foi possível abrir o detalhe." onRetry={() => void refetch()} busy={isFetching} />
      ) : detail ? (
        <ChainDetail c={detail} showLinks={false} />
      ) : (
        <div className="wa-loading">
          <BrandLoader size={44} label="Carregando" />
        </div>
      )}
    </Drawer>
  );
}
