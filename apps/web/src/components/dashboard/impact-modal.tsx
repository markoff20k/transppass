import { brand } from '@/brand/brand';
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import {
  percentShares,
  type AvailabilityImpact,
  type AvailabilityImpactCar,
  type AvailabilityImpactGroup,
  type IaImpactReading,
  type ImpactKind,
  type MkbfImpact,
  type MkbfImpactCar,
  type MkbfImpactGroup,
  type WidgetPeriod,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { rangeLabel } from '@/lib/period';
import { usePager } from '@/lib/pager';
import { useTableFilters, type FilterCol } from '@/lib/table-filters';
import { useUiState } from '@/features/auth/use-ui-pref';
import { useIa } from '@/features/ia/ia.context';
import { IaBot, IaName } from '@/features/ia/ia-mark';
import { BrandLoader } from '@/components/brand/brand-loader';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { SortTh, useSortState, useSortedRows, type SortValue } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { formatHours } from './downtime-cars';
import { useIaText } from './day-reading';
import { WidgetPeriodPicker, fmtDay, formatValue, resolveWidgetPeriod } from './widgets';

const HOUR = 60 * 60_000;
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const dec = (n: number, digits: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const count = (n: number, one: string, many: string) => `${formatNumber(n)} ${n === 1 ? one : many}`;
/** As horas como a célula mostra (uma casa abaixo de 10 h): o filtro de número compara com o que está na tela. */
const shownHours = (minutes: number) => (minutes < 600 ? Math.round(minutes / 6) / 10 : Math.round(minutes / 60));
/** Pontos percentuais que o carro tira da disponibilidade, com duas casas. */
const shownPoints = (share: number) => Math.round(share * 10_000) / 100;
/** Km que o carro tira do MKBF da frota, como a tela mostra: uma casa abaixo de 10 km. */
const shownLoss = (loss: number) => (Math.abs(loss) < 10 ? Math.round(loss * 10) / 10 : Math.round(loss));
const km = (n: number) => `${formatNumber(Math.round(n))} km`;
/** "01/09", com o ano quando não é o do período. */
const dayOf = (iso: string, ref: string) => (iso.slice(0, 4) === ref.slice(0, 4) ? fmtDay(iso) : `${fmtDay(iso)}/${iso.slice(0, 4)}`);

type View = 'top' | 'all';

interface Window {
  from: string;
  to: string;
}

/** O aviso de quando o número não sai do período pedido: a mesma regra de recuo do cartão. */
function fallbackNote(d: { requested: Window; used: Window; fellBack: boolean }): string | null {
  if (!d.fellBack) return null;
  const { requested: r, used: u } = d;
  if (u.from === r.from) return `O período tem dado até ${fmtDay(u.to)}.`;
  if (r.from === r.to) return `Sem dado em ${fmtDay(r.from)}; mostrando ${fmtDay(u.to)}, o dia mais recente com dado.`;
  return `Sem dado no período pedido (${rangeLabel(r.from, r.to)}); mostrando ${rangeLabel(u.from, u.to)}.`;
}

/**
 * Análise de impacto: a Disponibilidade ou o MKBF do período abertos por carro.
 * Abre a partir do cartão, com o período dele; trocar o período aqui não mexe
 * no cartão. Os números são do sistema e fecham com o cartão; com a
 * ia.Transppass ligada, ela redige a leitura em cima dos mesmos números.
 */
export function ImpactModal({ kind, label, period: initial, onClose }: { kind: ImpactKind; label: string; period: WidgetPeriod; onClose: () => void }) {
  const [period, setPeriod] = useState(initial);
  const { from, to } = resolveWidgetPeriod(period);
  const iaOn = useIa().status?.enabled ?? false;
  const query = useQuery({
    queryKey: ['dashboard', 'impact', kind, from, to],
    queryFn: () => api.get<AvailabilityImpact | MkbfImpact>(`/dashboard/${kind}-impact?from=${from}&to=${to}`),
    placeholderData: keepPreviousData,
  });
  const d = query.data;
  const hasValue = d ? ('operational' in d ? d.operational !== null : d.mkbf !== null) : false;
  const ia = useImpactReading(kind, from, to, iaOn && hasValue && !query.isPlaceholderData);
  const used = d?.used ?? { from, to };
  const note = d ? fallbackNote(d) : null;
  const reading = iaOn && hasValue ? <ImpactReading ia={ia} /> : null;

  return (
    <Modal
      open
      onClose={onClose}
      width={1080}
      className="impact"
      lead={iaOn ? <IaBot size={40} live={ia.busy} /> : undefined}
      title={
        <>
          {iaOn && <IaName className="impact__eyebrow" />}
          <span>Análise de impacto por carro</span>
        </>
      }
      description={
        <>
          <b>{label}</b> · {rangeLabel(used.from, used.to)}
        </>
      }
      actions={<WidgetPeriodPicker value={period} onChange={setPeriod} />}
    >
      {!d ? (
        query.isError ? (
          <p className="impact__empty">Não foi possível carregar a análise agora.</p>
        ) : (
          <div className="chart-loading impact__loading">
            <BrandLoader size={34} label="Carregando" />
          </div>
        )
      ) : (
        <RefreshVeil active={query.isPlaceholderData} delay={0} label="Calculando o período">
          <div className="impact__content">
            {note && <p className="impact__note">{note}</p>}
            {'operational' in d ? <AvailabilityView d={d} reading={reading} iaOn={iaOn} /> : <MkbfView d={d} reading={reading} iaOn={iaOn} />}
          </div>
        </RefreshVeil>
      )}
    </Modal>
  );
}

// ---- A leitura da ia.Transppass ----------------------------------------------

interface Reading {
  data: IaImpactReading | undefined;
  stale: boolean;
  busy: boolean;
  error: unknown;
  redo: () => void;
}

/** A leitura vale uma hora por período; "Redigir novamente" força a releitura. */
function useImpactReading(kind: ImpactKind, from: string, to: string, enabled: boolean): Reading {
  const queryClient = useQueryClient();
  const queryKey = ['ia', 'impact', kind, from, to];
  const query = useQuery({
    queryKey,
    queryFn: () => api.post<IaImpactReading>('/ia/indicators/impact', { kind, from, to }),
    enabled,
    staleTime: HOUR,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const redo = useMutation({
    mutationFn: () => api.post<IaImpactReading>('/ia/indicators/impact', { kind, from, to, force: true }),
    onSuccess: (data) => queryClient.setQueryData(queryKey, data),
  });
  return {
    data: query.data,
    stale: query.isPlaceholderData,
    busy: enabled && (query.isFetching || redo.isPending),
    error: redo.error ?? (query.isError ? query.error : null),
    redo: () => redo.mutate(),
  };
}

function ImpactReading({ ia }: { ia: Reading }) {
  const iaText = useIaText();
  const r = ia.data;
  return (
    <section className={`ind-ia impact__ia${ia.busy ? ' is-busy' : ''}`} aria-labelledby="impact-ia-title" aria-busy={ia.busy}>
      <header className="ind-ia__head">
        <IaBot size={28} live={ia.busy} />
        <div className="ind-ia__title">
          <h3 id="impact-ia-title">
            <IaName /> lê o impacto
          </h3>
          <span className="tp-muted">{ia.busy ? 'lendo os números' : r ? `redigida às ${fmtTime(r.generatedAt)}, a partir dos números abaixo` : ''}</span>
        </div>
        <button type="button" className="tp-btn tp-btn--secondary tp-btn--sm" disabled={ia.busy} onClick={ia.redo}>
          <RefreshCw size={14} aria-hidden /> Redigir novamente
        </button>
      </header>
      {!r && ia.busy ? (
        <div className="ind-ia__skeleton" aria-hidden>
          <span className="skel skel--line" />
          <span className="skel skel--line" />
          <span className="skel skel--line is-short" />
        </div>
      ) : ia.error && !r ? (
        <p className="ind-ia__error" role="alert">
          <TriangleAlert size={16} aria-hidden />
          <span>{ia.error instanceof ApiError ? ia.error.message : 'Não foi possível redigir a leitura agora. Tente novamente.'}</span>
        </p>
      ) : r ? (
        <div className={`ind-ia__body${ia.stale ? ' is-stale' : ''}`}>
          <p className="ind-ia__summary">{iaText(r.summary)}</p>
          {r.items.length > 0 && (
            <ul className="ind-ia__items">
              {r.items.map((it, i) => (
                <li key={i} className={`ind-ia__item is-${it.tone}`}>
                  <i className="ind-ia__dot" aria-hidden />
                  <div>
                    <b>{iaText(it.title)}</b>
                    <span>{iaText(it.text)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

// ---- Peças das duas análises ---------------------------------------------------

function Tile({ label, value, note, sim = false }: { label: string; value: string; note: string; sim?: boolean }) {
  return (
    <div className={`impact__tile${sim ? ' is-sim' : ''}`}>
      {sim ? (
        <span className="impact__tile-head">
          <span className="tp-kpi__label">{label}</span>
          <span className="impact__tile-tag">Simulação</span>
        </span>
      ) : (
        <span className="tp-kpi__label">{label}</span>
      )}
      <strong>{value}</strong>
      <span className="impact__tile-note">{note}</span>
    </div>
  );
}

interface SplitPart {
  key: string;
  label: string;
  amount: number;
  detail: string;
}

/** A perda repartida em grupos: uma barra só e a legenda com a parte de cada um (fecha em 100%). */
function Split({ title, parts }: { title: string; parts: SplitPart[] }) {
  const shares = percentShares(parts.map((p) => p.amount));
  return (
    <section className="impact__split">
      <h3 className="impact__h">{title}</h3>
      <div className="impact__splitbar" aria-hidden>
        {parts.map((p) => p.amount > 0 && <i key={p.key} className={`is-g-${p.key}`} style={{ flexGrow: p.amount }} />)}
      </div>
      <ul className="impact__legend">
        {parts.map((p, i) => (
          <li key={p.key} className={`is-g-${p.key}`}>
            <span className="impact__legend-name">
              <i aria-hidden />
              {p.label}
            </span>
            <span className="impact__legend-num">
              <b>{shares[i]}%</b> · {p.detail}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RankHead({ title, view, onView, top, total, children }: { title: string; view: View; onView: (v: View) => void; top: number; total: number; children?: ReactNode }) {
  const options: { key: View; label: string }[] = [
    { key: 'top', label: top === 1 ? 'O maior' : `${top} maiores` },
    { key: 'all', label: `Todos (${formatNumber(total)})` },
  ];
  return (
    <div className="impact__rank-head">
      <h3 className="impact__h">{title}</h3>
      {children}
      <span className="tp-segmented impact__view" role="radiogroup" aria-label="Carros da lista">
        {options.map((o) => (
          <button key={o.key} type="button" role="radio" aria-checked={view === o.key} className={`tp-segmented__item${view === o.key ? ' is-active' : ''}`} onClick={() => onView(o.key)}>
            {o.label}
          </button>
        ))}
      </span>
    </div>
  );
}

interface TopRow {
  key: string;
  vehicleId: string;
  code: string;
  sub: string;
  group: string;
  /** Largura da barra, de 0 a 1, em relação ao maior da lista. */
  bar: number;
  meta: string[];
  value: string;
  unit: string;
}

/** Os de maior peso em duas colunas, lidas de cima para baixo. */
function TopList({ rows }: { rows: TopRow[] }) {
  const perCol = Math.ceil(rows.length / 2);
  return (
    <ol className="impact__top" style={{ '--rows': perCol } as CSSProperties}>
      {rows.map((r, i) => (
        <li key={r.key} className={`impact__row is-g-${r.group}${(i + 1) % perCol === 0 || i === rows.length - 1 ? ' is-last' : ''}`}>
          <span className="impact__pos">{i + 1}</span>
          <div className="impact__main">
            <Link to={`/frota/${r.vehicleId}`} className="impact__car">
              <b><CarCode code={r.code} /></b>
              {r.sub && <span>{r.sub}</span>}
            </Link>
            <span className="impact__bar" aria-hidden>
              <i style={{ width: `${Math.min(100, Math.max(2, r.bar * 100))}%` }} />
            </span>
            {r.meta.map((m, j) => (
              <span key={j} className="impact__meta" title={m}>
                {m}
              </span>
            ))}
          </div>
          <span className="impact__num">
            <b>{r.value}</b>
            <em>{r.unit}</em>
          </span>
        </li>
      ))}
    </ol>
  );
}

// Prefixo e modelo: a placa fica só na ficha do carro (e na busca).
const carSub = (c: { model: string | null }) => c.model ?? '';

function CarCell({ c }: { c: { vehicleId: string; code: string } }) {
  return (
    <Link to={`/frota/${c.vehicleId}`} className="dtc__car">
      <b><CarCode code={c.code} /></b>
    </Link>
  );
}

// ---- Disponibilidade -------------------------------------------------------------

/** `label`: o carro pelo prefixo do CCO, para a ordem e o filtro da coluna. */
type AvRow = AvailabilityImpactCar & { rank: number; label: string };
type AvKey = 'car' | 'model' | 'group' | 'retained' | 'partial' | 'hours' | 'impact';

const AV_ORDER: AvailabilityImpactGroup[] = ['ALL', 'RETAINED', 'PARTIAL'];
const AV_SITUATION: Record<AvailabilityImpactGroup, string> = { ALL: 'Parado o período todo', RETAINED: 'Retido na saída', PARTIAL: 'Quebra em operação' };
const AV_SORT: Record<AvKey, (r: AvRow) => SortValue> = {
  car: (r) => r.label,
  model: (r) => r.model,
  group: (r) => AV_ORDER.indexOf(r.group),
  retained: (r) => r.retainedDays,
  partial: (r) => r.partialDays,
  hours: (r) => r.minutes,
  impact: (r) => r.share,
};

/** O que aconteceu com o carro no período, em uma linha. */
function availabilityMeta(c: AvailabilityImpactCar, d: AvailabilityImpact): string {
  if (c.group === 'ALL') return `Parado o período todo${c.lastRun ? ` · rodou pela última vez em ${dayOf(c.lastRun, d.used.to)}` : ''}`;
  if (d.days === 1) return c.group === 'RETAINED' ? 'Retido na saída (dia inteiro)' : 'Quebrou em operação';
  const broke = c.partialDays > 0 ? `quebra em operação em ${count(c.partialDays, 'dia', 'dias')}` : '';
  if (c.group === 'RETAINED') return `Retido na saída em ${c.retainedDays} de ${d.days} dias${broke ? ` · ${broke}` : ''}`;
  return `Quebra em operação em ${count(c.partialDays, 'dia', 'dias')}`;
}

function AvailabilityView({ d, reading, iaOn }: { d: AvailabilityImpact; reading: ReactNode; iaOn: boolean }) {
  const [view, setView] = useUiState<View>('dash.impact.view', 'top');
  const one = d.days === 1;
  const carLabel = useCarLabel();
  const rows = useMemo<AvRow[]>(() => d.cars.map((c, i) => ({ ...c, rank: i + 1, label: carLabel(c.code) })), [d.cars, carLabel]);
  const cols: FilterCol<AvRow>[] = [
    { key: 'rank', kind: 'none' },
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.code} ${r.label} ${r.plate ?? ''}`, placeholder: 'Prefixo, placa' },
    { key: 'model', kind: 'select', label: 'modelo', get: (r) => r.model },
    { key: 'group', kind: 'select', label: 'situação', get: (r) => AV_SITUATION[r.group], options: AV_ORDER.filter((g) => g !== 'ALL' || !one).map((g) => AV_SITUATION[g]), all: 'Todas' },
    { key: 'retained', kind: 'number', label: 'dias retido na saída', get: (r) => r.retainedDays },
    { key: 'partial', kind: 'number', label: 'dias com quebra em operação', get: (r) => r.partialDays },
    { key: 'hours', kind: 'number', label: 'horas indisponíveis', get: (r) => shownHours(r.minutes), placeholder: '>100' },
    { key: 'impact', kind: 'number', label: 'impacto', get: (r) => shownPoints(r.share), placeholder: '>0,1' },
  ];
  const filters = useTableFilters<AvRow>('dash.impact.availability', rows, cols);
  const [sort, onSort] = useSortState<AvKey>('dash.impact.availability.sort', { key: 'impact', dir: 'desc' }, { retained: 'desc', partial: 'desc', hours: 'desc', impact: 'desc' });
  const sorted = useSortedRows(filters.rows, sort, AV_SORT);
  const pager = usePager('dash.impact.availability', sorted.length, `${filters.resetKey}|${d.used.from}|${d.used.to}|${sort.key}|${sort.dir}`);

  if (d.operational === null) return <p className="impact__empty">Sem dado de operação no período.</p>;

  const pct = Math.round(d.operational * 1000) / 10;
  const loss = Math.round((100 - pct) * 10) / 10;
  const topN = d.top.cars;
  const top = d.cars.slice(0, topN);
  const max = top[0]?.minutes ?? 0;
  const groupLabel: Record<AvailabilityImpactGroup, string> = {
    ALL: 'Parados o período todo',
    RETAINED: one ? 'Retidos na saída' : 'Retidos na saída em parte dos dias',
    PARTIAL: 'Só quebra em operação',
  };
  const parts: SplitPart[] = d.groups
    .filter((g) => g.cars > 0)
    .map((g) => ({ key: g.group, label: groupLabel[g.group], amount: g.minutes, detail: `${count(g.cars, 'carro', 'carros')} · ${formatHours(g.minutes)}` }));
  const topRows: TopRow[] = top.map((c) => ({
    key: c.vehicleId,
    vehicleId: c.vehicleId,
    code: c.code,
    sub: carSub(c),
    group: c.group,
    bar: max > 0 ? c.minutes / max : 0,
    meta: [availabilityMeta(c, d)],
    // Parado o período todo: a perda é o dia inteiro, contada em dias e não em horas.
    value: c.group === 'ALL' && c.retainedDays > 0 ? count(c.retainedDays, 'dia', 'dias') : formatHours(c.minutes),
    unit: `${dec(shownPoints(c.share), 2)} pp`,
  }));

  return (
    <>
      <div className="impact__hero">
        <Tile
          label={one ? 'Disponibilidade no dia' : 'Disponibilidade no período'}
          value={formatValue(pct, 'pct') ?? '—'}
          note={[
            `${formatHours(d.downMinutes)} de parada em ${formatHours(d.baseMinutes)} exigidas`,
            d.plannedMinutes > 0 ? `${formatHours(d.plannedMinutes)} de preventiva apuradas` : null,
            d.reserveMinutes > 0 ? `${formatHours(d.reserveMinutes)} pela média de 7 h/mês` : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        />
        <Tile label="Perda" value={`${dec(loss, 1)} pp`} note={`${count(d.cars.length, 'carro teve', 'carros tiveram')} hora indisponível`} />
        {d.top.simulated !== null && d.cars.length > topN && (
          <Tile
            sim
            label={topN === 1 ? 'Sem a perda do maior' : `Sem a perda dos ${topN} maiores`}
            value={formatValue(d.top.simulated * 100, 'pct') ?? '—'}
            note={`${topN === 1 ? 'Ele soma' : `Os ${topN} somam`} ${formatHours(d.top.minutes)}, ${Math.round((d.top.minutes / d.downMinutes) * 100)}% da perda`}
          />
        )}
      </div>

      {d.cars.length === 0 ? (
        <p className="impact__empty">Nenhum carro perdeu hora no período.</p>
      ) : (
        <>
          <Split title="De onde vem a perda" parts={parts} />
          {reading}
          <section className="impact__ranking">
            <RankHead title={view === 'all' ? 'Todos os carros' : topN === 1 ? 'O carro de maior peso' : `Os ${topN} carros de maior peso`} view={view} onView={setView} top={topN} total={d.cars.length}>
              {view === 'all' && <FilterTools filters={filters} />}
            </RankHead>
            {view === 'top' ? (
              <TopList rows={topRows} />
            ) : (
              <>
                <div className="tp-table-wrap">
                  <table className="tp-table tp-table--filters impact__table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <SortTh col="car" sort={sort} onSort={onSort}>Carro</SortTh>
                        <SortTh col="model" sort={sort} onSort={onSort}>Modelo</SortTh>
                        <SortTh col="group" sort={sort} onSort={onSort}>Situação</SortTh>
                        <SortTh col="retained" sort={sort} onSort={onSort} className="is-num">Dias retido</SortTh>
                        <SortTh col="partial" sort={sort} onSort={onSort} className="is-num">Dias com quebra</SortTh>
                        <SortTh col="hours" sort={sort} onSort={onSort} className="is-num">Horas indisponíveis</SortTh>
                        <SortTh col="impact" sort={sort} onSort={onSort} className="is-num">Impacto (pp)</SortTh>
                      </tr>
                      <FilterRow filters={filters} />
                    </thead>
                    <tbody>
                      <FilterEmpty filters={filters} colSpan={8}>Nenhum carro com esses filtros.</FilterEmpty>
                      {pager.slice(sorted).map((r) => (
                        <tr key={r.vehicleId}>
                          <td className="impact__td-rank">{r.rank}</td>
                          <td><CarCell c={r} /></td>
                          <td className="impact__td-model">{r.model ?? '—'}</td>
                          <td>
                            <span className={`impact__sit is-g-${r.group}`}>
                              <i aria-hidden />
                              {AV_SITUATION[r.group]}
                            </span>
                          </td>
                          <td className="is-num">{r.retainedDays}</td>
                          <td className="is-num">{r.partialDays}</td>
                          <td className="is-num">{formatHours(r.minutes)}</td>
                          <td className="is-num"><b>{dec(shownPoints(r.share), 2)}</b></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <Pager pager={pager} label="carros" />
                </div>
              </>
            )}
          </section>
          <p className="impact__foot">
            Impacto = horas indisponíveis do carro ÷ horas exigidas da frota (24 h por carro menos os descontos). A soma de todos os carros é a perda do período.
            {iaOn && ` Os números são calculados pelo sistema; a ${brand.ia} redige a leitura.`}
          </p>
        </>
      )}
    </>
  );
}

// ---- MKBF ----------------------------------------------------------------------------

type MkbfRow = MkbfImpactCar & { rank: number; label: string };
type MkbfKey = 'car' | 'model' | 'breakdowns' | 'km' | 'mkbf' | 'defects' | 'impact';

const mkbfGroup = (n: number): MkbfImpactGroup => (n >= 3 ? 'R3' : n === 2 ? 'R2' : 'R1');
const MKBF_GROUP_LABEL: Record<MkbfImpactGroup, string> = { R3: '3 ou mais quebras', R2: '2 quebras', R1: '1 quebra' };
const defectsOf = (c: MkbfImpactCar) => c.defects.map((x) => `${x.label} (${x.count})`).join(' · ');
/** O sinal é o do efeito no indicador: "−50" tira 50 km do MKBF da frota, "+7" ajuda. */
const signedLoss = (loss: number) => {
  const v = shownLoss(loss);
  return v === 0 ? 0 : -v;
};
const lossText = (loss: number) => {
  const v = shownLoss(loss);
  const abs = Math.abs(v).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
  return v === 0 ? '0' : `${v > 0 ? '−' : '+'}${abs}`;
};
const MKBF_SORT: Record<MkbfKey, (r: MkbfRow) => SortValue> = {
  car: (r) => r.label,
  model: (r) => r.model,
  breakdowns: (r) => r.breakdowns,
  km: (r) => r.km,
  mkbf: (r) => r.mkbf,
  defects: (r) => defectsOf(r),
  // Quem concentra todas as quebras não tem conta sem ele: vem antes de todos.
  impact: (r) => r.loss ?? Number.MAX_VALUE,
};

function MkbfView({ d, reading, iaOn }: { d: MkbfImpact; reading: ReactNode; iaOn: boolean }) {
  const [view, setView] = useUiState<View>('dash.impact.view', 'top');
  const carLabel = useCarLabel();
  const rows = useMemo<MkbfRow[]>(() => d.cars.map((c, i) => ({ ...c, rank: i + 1, label: carLabel(c.code) })), [d.cars, carLabel]);
  const cols: FilterCol<MkbfRow>[] = [
    { key: 'rank', kind: 'none' },
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.code} ${r.label} ${r.plate ?? ''}`, placeholder: 'Prefixo, placa' },
    { key: 'model', kind: 'select', label: 'modelo', get: (r) => r.model },
    { key: 'breakdowns', kind: 'number', label: 'quebras', get: (r) => r.breakdowns, placeholder: '>2' },
    { key: 'km', kind: 'number', label: 'km rodados', get: (r) => Math.round(r.km) },
    { key: 'mkbf', kind: 'number', label: 'MKBF do carro', get: (r) => r.mkbf },
    { key: 'defects', kind: 'text', label: 'defeitos', get: (r) => defectsOf(r) },
    { key: 'impact', kind: 'number', label: 'impacto no MKBF', get: (r) => (r.loss === null ? null : signedLoss(r.loss)), placeholder: '<-20' },
  ];
  const filters = useTableFilters<MkbfRow>('dash.impact.mkbf', rows, cols);
  const [sort, onSort] = useSortState<MkbfKey>('dash.impact.mkbf.sort', { key: 'impact', dir: 'desc' }, { breakdowns: 'desc', km: 'desc', impact: 'desc' });
  const sorted = useSortedRows(filters.rows, sort, MKBF_SORT);
  const pager = usePager('dash.impact.mkbf', sorted.length, `${filters.resetKey}|${d.used.from}|${d.used.to}|${sort.key}|${sort.dir}`);

  if (d.mkbf === null) return <p className="impact__empty">Sem quebra registrada no período.</p>;

  const one = d.used.from === d.used.to;
  const topN = d.top.cars;
  // Os mesmos do número simulado: só quem puxa o indicador para baixo.
  const top = d.cars.filter((c) => c.loss === null || c.loss > 0).slice(0, topN);
  const max = top.reduce((m, c) => Math.max(m, c.loss ?? 0), 0);
  const parts: SplitPart[] = d.groups.filter((g) => g.cars > 0).map((g) => ({
    key: g.group,
    label: MKBF_GROUP_LABEL[g.group],
    amount: g.breakdowns,
    detail: `${count(g.cars, 'carro', 'carros')} · ${count(g.breakdowns, 'quebra', 'quebras')}`,
  }));
  const topRows: TopRow[] = top.map((c) => ({
    key: c.vehicleId,
    vehicleId: c.vehicleId,
    code: c.code,
    sub: carSub(c),
    group: mkbfGroup(c.breakdowns),
    bar: c.loss === null ? 1 : max > 0 ? c.loss / max : 0,
    meta: [
      `${count(c.breakdowns, 'quebra', 'quebras')} · ${c.km > 0 ? km(c.km) : 'sem km registrado'}${c.mkbf !== null && c.breakdowns > 1 ? ` · MKBF do carro ${km(c.mkbf)}` : ''}`,
      defectsOf(c) || 'Defeito não informado',
    ],
    value: c.loss === null ? '—' : `${lossText(c.loss)} km`,
    unit: c.loss === null ? 'todas as quebras' : 'no MKBF',
  }));
  const gain = d.top.simulated === null ? 0 : d.top.simulated - d.mkbf;

  return (
    <>
      <div className="impact__hero">
        <Tile label={one ? 'MKBF no dia' : 'MKBF no período'} value={km(d.mkbf)} note={`${km(d.km)} ÷ ${count(d.breakdowns, 'quebra', 'quebras')}`} />
        <Tile
          label="Quebras em operação"
          value={formatNumber(d.breakdowns)}
          note={`${count(d.cars.length, 'carro com quebra', 'carros com quebra')} · ${count(d.running, 'rodou', 'rodaram')}`}
        />
        {d.top.simulated !== null && d.cars.length > topN && topN > 0 && (
          <Tile
            sim
            label={topN === 1 ? 'Sem o maior na conta' : `Sem os ${topN} maiores na conta`}
            value={km(d.top.simulated)}
            note={`${gain >= 0 ? '+' : '−'}${formatNumber(Math.abs(gain))} km · ${topN === 1 ? 'ele soma' : `os ${topN} somam`} ${count(d.top.breakdowns, 'quebra', 'quebras')}, ${Math.round((d.top.breakdowns / d.breakdowns) * 100)}%`}
          />
        )}
      </div>

      <Split title="Onde estão as quebras" parts={parts} />
      {reading}
      <section className="impact__ranking">
        <RankHead title={view === 'all' ? 'Todos os carros com quebra' : topN === 1 ? 'O carro de maior peso' : `Os ${topN} carros de maior peso`} view={view} onView={setView} top={topN} total={d.cars.length}>
          {view === 'all' && <FilterTools filters={filters} />}
        </RankHead>
        {view === 'top' ? (
          <TopList rows={topRows} />
        ) : (
          <>
            <div className="tp-table-wrap">
              <table className="tp-table tp-table--filters impact__table">
                <thead>
                  <tr>
                    <th>#</th>
                    <SortTh col="car" sort={sort} onSort={onSort}>Carro</SortTh>
                    <SortTh col="model" sort={sort} onSort={onSort}>Modelo</SortTh>
                    <SortTh col="breakdowns" sort={sort} onSort={onSort} className="is-num">Quebras</SortTh>
                    <SortTh col="km" sort={sort} onSort={onSort} className="is-num">Km rodados</SortTh>
                    <SortTh col="mkbf" sort={sort} onSort={onSort} className="is-num">MKBF do carro</SortTh>
                    <SortTh col="defects" sort={sort} onSort={onSort}>Principais defeitos</SortTh>
                    <SortTh col="impact" sort={sort} onSort={onSort} className="is-num">Impacto no MKBF</SortTh>
                  </tr>
                  <FilterRow filters={filters} />
                </thead>
                <tbody>
                  <FilterEmpty filters={filters} colSpan={8}>Nenhum carro com esses filtros.</FilterEmpty>
                  {pager.slice(sorted).map((r) => (
                    <tr key={r.vehicleId}>
                      <td className="impact__td-rank">{r.rank}</td>
                      <td><CarCell c={r} /></td>
                      <td className="impact__td-model">{r.model ?? '—'}</td>
                      <td className="is-num">{r.breakdowns}</td>
                      <td className="is-num">{r.km > 0 ? formatNumber(Math.round(r.km)) : '—'}</td>
                      <td className="is-num">{r.mkbf !== null ? formatNumber(r.mkbf) : '—'}</td>
                      <td className="impact__defects">{defectsOf(r) || '—'}</td>
                      <td className="is-num">
                        {r.loss === null ? '—' : <b className={r.loss < 0 && shownLoss(r.loss) !== 0 ? 'impact__gain' : undefined}>{lossText(r.loss)} km</b>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager pager={pager} label="carros" />
            </div>
          </>
        )}
      </section>
      <p className="impact__foot">
        Impacto = quanto o MKBF da frota sobe sem o carro na conta (sem os km e sem as quebras dele). Os efeitos de cada carro não se somam.
        {iaOn && ` Os números são calculados pelo sistema; a ${brand.ia} redige a leitura.`}
      </p>
    </>
  );
}
