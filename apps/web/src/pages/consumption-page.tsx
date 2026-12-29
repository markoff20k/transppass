import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  CalendarOff,
  ChevronDown,
  Fuel,
  Minus,
  RefreshCw,
  Zap,
} from 'lucide-react';
import {
  CONSUMPTION_FLAG_LABELS,
  CONSUMPTION_HIGH_DEVIATION,
  CONSUMPTION_WATCH_DEVIATION,
  ConsumptionFlag,
  FUEL_APP_SOURCE,
  VehicleTechnology,
  consumptionOrigin,
  type ConsumptionFleet,
  type ConsumptionQualityCar,
  type ConsumptionVehicleRow,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatNumber } from '@/lib/format';
import { useUiState } from '@/features/auth/use-ui-pref';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BrandLoader } from '@/components/brand/brand-loader';
import { InfoTip } from '@/components/ui/info-tip';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { useFleetGroupState, useFleetGroupTest } from '@/lib/fleet-group';
import { Pager } from '@/components/ui/pager';
import { ActiveFilters } from '@/components/ui/active-filters';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState } from '@/components/ui/sort-th';
import { PeriodControl } from '@/components/ui/period-control';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { FuelRecordsCard } from '@/components/consumption/fuel-records-card';
import { pctChange } from '@/components/ui/flip-kpi';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { FilterRow } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import {
  comparisonOf,
  monthPeriod,
  periodLabel,
  periodPhrase,
  periodSearch,
  rangeLabel,
  samePeriod,
  stepPeriod,
  usePeriod,
} from '@/lib/period';
import {
  ConsumptionMonthlyChart,
  ConsumptionTrendChart,
  FleetSwarm,
  MonthlyReading,
  TechList,
} from '@/components/charts/consumption-charts';
import {
  ENERGY_FLEET_LABEL,
  ENERGY_LABEL,
  WEEKLY_FROM_DAYS,
  badgeToneClass,
  bucketWeekly,
  deviationClass,
  flagTone,
  fmtAmount,
  fmtDeviation,
  fmtRatio,
  improvement,
  unitsOf,
  horizonTitle,
} from '@/lib/consumption';

/**
 * Consumo — frota.
 *
 * Duas perguntas, nesta ordem: "quanto a frota rende por litro (ou por kWh)
 * e está melhorando?" e "quais carros estão gastando mais do que os iguais a
 * eles?". A primeira é o número grande e a tendência; a segunda é o enxame
 * carro a carro, que leva à página do carro com um clique.
 *
 * Diesel e energia são a mesma tela com a medida da tecnologia: km/l (maior é
 * melhor) e kWh/km (menor é melhor). O desvio contra o grupo é sempre "quanto
 * a mais de energia por km", positivo = pior, para as duas lerem igual.
 *
 * O período é livre (mês, trimestre, ano, últimos N dias, intervalo) e fica
 * na URL; acima de 70 dias a tendência passa a ser semanal.
 */

type FlagFilter = 'ALL' | 'OFF' | ConsumptionFlag;

/** Lista aberta de um aviso da faixa de qualidade: um carro por linha, com os dias (os mais recentes primeiro). */
function QualityDetail({
  lead,
  cars,
  href,
}: {
  lead: string;
  cars: ConsumptionQualityCar[];
  href: (id: string) => string;
}) {
  const day = (d: string) => formatDate(`${d}T12:00:00`).slice(0, 5);
  return (
    <div className="cons-quality__detail">
      <p className="cons-quality__lead">{lead}</p>
      <ul className="cons-quality__list">
        {cars.map((c) => (
          <li key={c.vehicleId} className="cons-quality__row">
            <Link to={href(c.vehicleId)} className="cons-quality__car">
              <CarCode code={c.code} />
            </Link>
            <span className="cons-quality__days">
              {c.days} {c.days === 1 ? 'dia' : 'dias'}
            </span>
            <span className="cons-quality__dates">
              {c.dates.map(day).join(', ')}
              {c.days > c.dates.length ? ` e mais ${c.days - c.dates.length}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Um período calculado vale 5 min: meses fechados não mudam e o corrente só ganha o dia de hoje. */
const CONSUMPTION_STALE_MS = 5 * 60_000;

const fleetQuery = (energy: VehicleTechnology, from: string, to: string, months: number) => ({
  queryKey: ['consumption', energy, from, to, months] as const,
  queryFn: () =>
    api.get<ConsumptionFleet>(
      `/consumption?energy=${energy}&from=${from}&to=${to}&months=${months}`,
    ),
  staleTime: CONSUMPTION_STALE_MS,
});

/** Horizonte da série mensal (?meses=12|24|60); 60 é "tudo" na prática. Na URL vence e fica salvo na conta; sem ele, vale o salvo. */
const HORIZONS = [12, 24, 60] as const;
type Horizon = (typeof HORIZONS)[number];
function useHorizon(): [Horizon, (h: Horizon) => void] {
  const [params, setParams] = useSearchParams();
  const [saved, setSaved] = useUiState<number>('consumo.horizon', 12);
  const raw = params.has('meses') ? Number(params.get('meses')) : saved;
  const months = (HORIZONS as readonly number[]).includes(raw) ? (raw as Horizon) : 12;
  const set = (h: Horizon) => {
    setSaved(h);
    const next = new URLSearchParams(params);
    if (h === 12) next.delete('meses');
    else next.set('meses', String(h));
    setParams(next, { replace: true });
  };
  return [months, set];
}

/** Mês de início da janela de `months` meses até hoje, "AAAA-MM". */
type SortKey = 'deviation' | 'ratio' | 'km' | 'amount' | 'code';

/** Tecnologia (?energia=energia|diesel): na URL vence e fica salva na conta; sem ela, vale a salva. */
function useEnergy(): [VehicleTechnology, (e: VehicleTechnology) => void] {
  const [params, setParams] = useSearchParams();
  const [saved, setSaved] = useUiState<string>('consumo.energy', VehicleTechnology.DIESEL);
  const raw = params.has('energia') ? params.get('energia') : saved;
  const energy =
    raw === 'energia' || raw === VehicleTechnology.EBUS
      ? VehicleTechnology.EBUS
      : VehicleTechnology.DIESEL;
  const set = (e: VehicleTechnology) => {
    setSaved(e);
    const next = new URLSearchParams(params);
    if (e === VehicleTechnology.EBUS) next.set('energia', 'energia');
    else next.delete('energia');
    setParams(next, { replace: true });
  };
  return [energy, set];
}

function EnergySwitch() {
  const [energy, setEnergy] = useEnergy();
  return (
    <div className="tp-segmented tp-segmented--sm cons-switch" role="radiogroup" aria-label="Tecnologia">
      {([VehicleTechnology.DIESEL, VehicleTechnology.EBUS] as const).map((e) => (
        <button
          key={e}
          type="button"
          role="radio"
          aria-checked={energy === e}
          className={`tp-segmented__item${energy === e ? ' is-active' : ''}`}
          onClick={() => setEnergy(e)}
        >
          {e === VehicleTechnology.DIESEL ? (
            <Fuel size={13} aria-hidden />
          ) : (
            <Zap size={13} aria-hidden />
          )}{' '}
          {ENERGY_LABEL[e]}
        </button>
      ))}
    </div>
  );
}

export function ConsumptionPage() {
  const [energy] = useEnergy();
  const [period] = usePeriod();
  const [months, setMonths] = useHorizon();
  const { from, to } = period;
  const u = unitsOf(energy);
  const navigate = useNavigate();
  const carLabel = useCarLabel();

  usePageHeader({
    eyebrow: 'Gestão',
    title: 'Consumo',
    description:
      energy === VehicleTechnology.DIESEL
        ? 'Quilômetros por litro da frota diesel e de cada carro, contra os iguais a ele.'
        : 'Quilowatts-hora por quilômetro da frota elétrica e de cada carro, contra os iguais a ele.',
    actions: (
      <div className="cons-actions">
        <EnergySwitch />
        <PeriodControl />
      </div>
    ),
  });

  const { data, isPending, isError, error, refetch, isFetching, isPlaceholderData } = useQuery({
    ...fleetQuery(energy, from, to, months),
    placeholderData: keepPreviousData,
  });

  // Pré-busca os períodos vizinhos assim que este chega: a seta do período abre na hora na maior parte das vezes.
  // Um de cada vez (o anterior primeiro, que é para onde mais se navega), para não disputar a API com o que o usuário pediu.
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!data || isPlaceholderData) return;
    let chain = Promise.resolve();
    for (const p of [stepPeriod(period, -1), stepPeriod(period, 1)]) {
      if (!samePeriod(p, period))
        chain = chain.then(() =>
          queryClient.prefetchQuery(fleetQuery(energy, p.from, p.to, months)),
        );
    }
  }, [data, isPlaceholderData, period, energy, months, queryClient]);

  const [flag, setFlag] = useUiState<FlagFilter>('consumo.flag', 'ALL');
  // Recorte da frota (lote, tecnologia, classe, modelo): o mesmo painel dos cartões do Dashboard, salvo na conta.
  const [group, setGroup] = useFleetGroupState('consumo');
  const inGroup = useFleetGroupTest(group);
  const groupKey = JSON.stringify(group);
  // Qual aviso da faixa de qualidade está aberto com a lista de carros e dias.
  const [qualityOpen, setQualityOpen] = useState<'kmNoFuel' | 'fuelNoKm' | null>(null);
  const [sort, toggleSort] = useSortState<SortKey>(
    'consumo.sort',
    { key: 'deviation', dir: 'desc' },
    { deviation: 'desc', ratio: 'desc', km: 'desc', amount: 'desc' },
  );
  // R20 — Todos os carros filtra em cada coluna, como as outras tabelas do sistema; na barra ficam só o recorte
  // da frota (não é coluna) e a contagem. A situação continua no estado da conta: o indicador Fora do padrão a liga.
  const base = useMemo(
    () =>
      (data?.vehicles ?? []).filter((r) => {
        if (flag === 'OFF' && r.flag !== ConsumptionFlag.HIGH && r.flag !== ConsumptionFlag.WATCH) return false;
        if (flag !== 'ALL' && flag !== 'OFF' && r.flag !== flag) return false;
        if (inGroup && !inGroup(r.code)) return false;
        return true;
      }),
    [data, flag, inGroup],
  );
  const colFilters = useTableFilters<ConsumptionVehicleRow>('consumo.tabela', base, [
    { key: 'code', kind: 'text', label: 'carro', placeholder: 'Carro', get: (r) => `${carLabel(r.code)} ${r.code} ${r.plate}` },
    { key: 'model', kind: 'select', label: 'modelo', get: (r) => r.model },
    { key: 'tech', kind: 'select', label: 'grupo', get: (r) => r.tech },
    { key: 'km', kind: 'number', label: 'km', placeholder: '>0', get: (r) => r.km },
    { key: 'amount', kind: 'number', label: u.amount, placeholder: '>0', get: (r) => (r.days > 0 ? r.amount : null) },
    { key: 'ratio', kind: 'number', label: u.ratio, placeholder: '<1,5', get: (r) => r.ratio },
    { key: 'reference', kind: 'none' },
    { key: 'deviation', kind: 'number', label: 'contra o grupo, em %', placeholder: '>10', get: (r) => (r.deviation === null ? null : Math.round(r.deviation * 1000) / 10) },
    { key: 'days', kind: 'number', label: 'dias', placeholder: '>0', get: (r) => r.days },
    { key: 'flag', kind: 'none' },
  ]);

  const rows = useMemo(() => {
    const filtered = colFilters.rows;
    const dir = sort.dir === 'asc' ? 1 : -1;
    const val = (r: ConsumptionVehicleRow): number | string =>
      sort.key === 'code'
        ? carLabel(r.code)
        : sort.key === 'deviation'
          ? (r.deviation ?? -Infinity)
          : sort.key === 'ratio'
            ? (r.ratio ?? -Infinity)
            : r[sort.key];
    // No desvio, só os carros comparáveis disputam o topo: "poucos dias" e "sem registro" vêm depois, nos dois sentidos.
    const tier = (r: ConsumptionVehicleRow) =>
      r.flag === ConsumptionFlag.NO_DATA ? 2 : r.flag === ConsumptionFlag.FEW_DAYS ? 1 : 0;
    return [...filtered].sort((a, b) => {
      if (sort.key === 'deviation' && tier(a) !== tier(b)) return tier(a) - tier(b);
      const va = val(a);
      const vb = val(b);
      if (typeof va === 'string' && typeof vb === 'string') return va.localeCompare(vb, 'pt-BR', { numeric: true }) * dir;
      return ((va as number) - (vb as number)) * dir || carLabel(a.code).localeCompare(carLabel(b.code), 'pt-BR', { numeric: true });
    });
  }, [colFilters.rows, sort, carLabel]);
  const pager = usePager(
    'consumo-carros',
    rows.length,
    `${energy}|${from}|${to}|${flag}|${colFilters.resetKey}|${groupKey}|${sort.key}|${sort.dir}`,
  );

  const weekly = period.days > WEEKLY_FROM_DAYS;
  const trend = useMemo(
    () => (data ? (weekly ? bucketWeekly(energy, data.daily) : data.daily) : []),
    [data, weekly, energy],
  );

  if (isPending && !data) return <BrandLoader size={44} label="Calculando o consumo" />;
  if (!data) {
    return (
      <section className="tp-card">
        <QueryError
          message="Não foi possível carregar o consumo."
          hint={error instanceof ApiError && error.body.statusCode < 500 ? error.message : undefined}
          onRetry={() => void refetch()}
          busy={isFetching}
        />
      </section>
    );
  }

  const label = periodLabel(period);
  const phrase = periodPhrase(period);
  const cmp = comparisonOf(period, data.previousFrom, data.previousTo);
  const cur = data.current;
  const delta = improvement(energy, cur.ratio, data.previous.ratio);
  const high = data.vehicles.filter((r) => r.flag === ConsumptionFlag.HIGH).length;
  const watch = data.vehicles.filter((r) => r.flag === ConsumptionFlag.WATCH).length;
  const noData = data.vehicles.filter((r) => r.flag === ConsumptionFlag.NO_DATA).length;
  const staleDays =
    data.quality.lastDate &&
    data.quality.lastKmDate &&
    data.quality.lastDate < data.quality.lastKmDate;
  const empty = cur.vehicles === 0;
  const carHref = (id: string) => `/consumo/carro/${id}${periodSearch(period)}`;
  // Indicador que filtra: liga a situação na tabela Todos os carros e leva até ela; clicado de novo, desliga.
  const showFlag = (next: FlagFilter) => {
    if (flag === next) {
      setFlag('ALL');
      return;
    }
    setFlag(next);
    requestAnimationFrame(() => document.querySelector('.cons-list')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };
  // O verso dos quatro cartões: comparação com o período anterior, médias e onde o desvio se concentra.
  const diesel = energy === VehicleTechnology.DIESEL;
  const stalls = data.quality.stalledVehicles.length;
  const offTech = [...data.byTech].sort((a, b) => b.high + b.watch - (a.high + a.watch))[0];
  const kmPct = pctChange(cur.km, data.previous.km);
  const amtPct = pctChange(cur.amount, data.previous.amount);
  const perCar = (v: number) => (cur.vehicles ? formatNumber(Math.round(v / cur.vehicles)) : '—');
  const perDay = (v: number) => (cur.days ? formatNumber(Math.round(v / cur.days)) : '—');
  const coverage = data.fleetVehicles ? Math.round((cur.vehicles / data.fleetVehicles) * 100) : 0;
  const offTotal = high + watch;
  const offPct = cur.vehicles ? Math.round((offTotal / cur.vehicles) * 100) : 0;
  // Clique num mês da tendência: ele vira o período da tela, mantendo energia e horizonte.
  const openMonth = (month: string) => {
    const [y, m] = month.split('-').map(Number) as [number, number];
    navigate(
      `/consumo${periodSearch(monthPeriod(y, m - 1), { energia: energy === VehicleTechnology.EBUS ? 'energia' : null, meses: months !== 12 ? String(months) : null })}`,
    );
  };
  // O seletor de horizonte só aparece quando há registro antes do início da série.
  const hasHistory = Boolean(data.firstMonth && data.monthly[0] && data.firstMonth < data.monthly[0].month);
  const horizonLabel = horizonTitle(months, data.monthly, data.firstMonth);
  // De onde veio o consumo do período: o aplicativo, os registros diários, ou os dois (com os carro-dias de cada).
  const origin = consumptionOrigin(data, FUEL_APP_SOURCE);

  return (
    <RefreshVeil active={isPlaceholderData} label={`Calculando o consumo ${phrase}`}>
      <div className={`cons cons--${energy.toLowerCase()}`}>
        {isError && (
          <div className="tp-alert tp-alert--warning dash-error" role="status">
            <span>
              A atualização falhou; os números na tela são da última consulta que deu certo.
            </span>
            <button
              type="button"
              className="tp-btn tp-btn--secondary tp-btn--sm"
              onClick={() => void refetch()}
              disabled={isFetching}
            >
              <RefreshCw size={14} /> Tente novamente
            </button>
          </div>
        )}

        {/* ---- O número e a tendência ---- */}
        <CollapsibleCard
          id="consumo.hero"
          className="tp-card cons-hero"
          label={`Rendimento da ${ENERGY_FLEET_LABEL[energy]}`}
          head={
            <div>
              <h3 className="cons-hero__label">
                Rendimento da {ENERGY_FLEET_LABEL[energy]} · {label}
                {period.isCurrent
                  ? ' (até hoje)'
                  : period.kind === 'last'
                    ? ` (${rangeLabel(period.from, period.to)})`
                    : ''}
                <InfoTip label="Como o rendimento é calculado" align="start" className="fleet-tip">
                  <b>{energy === VehicleTechnology.DIESEL ? 'km/l' : 'kWh/km'} da frota</b>
                  <span>
                    {energy === VehicleTechnology.DIESEL
                      ? 'Soma do km rodado dividida pela soma dos litros, só dos carros com registro de abastecimento no período.'
                      : 'Soma dos kWh dividida pela soma do km rodado, só dos carros com registro de recarga no período.'}{' '}
                    O km vem do odômetro diário; o consumo, dos registros de abastecimento. A
                    comparação é com {cmp.name} ({cmp.range}).
                  </span>
                </InfoTip>
              </h3>
            </div>
          }
        >
          <div className="cons-hero__grid">
          <div className="cons-hero__main">
            {empty ? (
              <strong className="cons-hero__value cons-hero__value--empty">—</strong>
            ) : (
              <strong className="cons-hero__value">
                {fmtRatio(cur.ratio)} <small>{u.ratio}</small>
              </strong>
            )}
            {!empty && (
              <div className="cons-hero__delta">
                {delta === null ? (
                  <span className="cons-delta cons-delta--neutral">
                    <Minus size={14} aria-hidden /> sem dado de {cmp.name} para comparar
                  </span>
                ) : (
                  <span
                    className={`cons-delta ${delta > 0.002 ? 'cons-delta--good' : delta < -0.002 ? 'cons-delta--bad' : 'cons-delta--neutral'}`}
                  >
                    {delta > 0.002 ? (
                      <ArrowUpRight size={14} aria-hidden />
                    ) : delta < -0.002 ? (
                      <ArrowDownRight size={14} aria-hidden />
                    ) : (
                      <Minus size={14} aria-hidden />
                    )}
                    {delta > 0.002 ? 'melhorou ' : delta < -0.002 ? 'piorou ' : 'igual '}
                    {fmtDeviation(Math.abs(delta), 1).replace(/^[+−]/, '')} contra {cmp.name}
                  </span>
                )}
                <span className="tp-muted">
                  {cmp.range}: {fmtRatio(data.previous.ratio)} {u.ratio}
                </span>
              </div>
            )}
            {empty ? (
              <span className="cons-hero__formula">{`Nenhum registro de consumo ${phrase}.`}</span>
            ) : (
              /* R21 — Os números de que o rendimento vem, ao lado dele, na faixa de indicadores do sistema (era o cartão
                 Números do período, com cartões que viravam). A comparação com o período anterior fica na dica de cada um. */
              <KpiRow label="Números do período" busy={isPlaceholderData} loadingLabel="Calculando" className="cons-hero__kpis">
                <Kpi
                  name="Km rodados"
                  value={formatNumber(cur.km)}
                  unit="km"
                  reading={`${perCar(cur.km)} km por carro`}
                  tip={
                    <InfoTip label="Km rodados contra o período anterior" align="start">
                      <b>Km rodados</b>
                      <span>
                        Dos carros com registro {phrase}. {kmPct ? `Rodagem ${kmPct} contra ${cmp.name}` : `Sem ${cmp.name} para comparar`} ({cmp.range}: {formatNumber(data.previous.km)} km); {perDay(cur.km)} km por dia com registro.
                      </span>
                    </InfoTip>
                  }
                />
                <Kpi
                  name={u.amountLong.charAt(0).toUpperCase() + u.amountLong.slice(1)}
                  value={fmtAmount(cur.amount)}
                  unit={u.amount}
                  reading={`${perDay(cur.amount)} ${u.amount} por dia`}
                  tip={
                    <InfoTip label={`${u.amountLong} contra o período anterior`} align="start">
                      <b>{u.amountLong.charAt(0).toUpperCase() + u.amountLong.slice(1)}</b>
                      <span>
                        {cur.days} {cur.days === 1 ? 'dia' : 'dias'} com registro de {period.days}.{' '}
                        {amtPct ? `Consumo ${amtPct} contra ${cmp.name}` : `Sem ${cmp.name} para comparar`} ({cmp.range}: {fmtAmount(data.previous.amount)} {u.amount}); {perCar(cur.amount)} {u.amount} por carro com registro.
                      </span>
                    </InfoTip>
                  }
                />
                {/* Parte de um total do dado: o anel mostra a mesma fração do número ao lado. */}
                <Kpi
                  name="Carros com registro"
                  value={cur.vehicles}
                  unit={`de ${formatNumber(data.fleetVehicles)}`}
                  tone={noData > 0 ? 'warn' : 'good'}
                  lead={false}
                  gauge={{ value: cur.vehicles, total: data.fleetVehicles }}
                  reading={`${coverage}% da frota`}
                  tip={
                    <InfoTip label="Cobertura do registro" align="start">
                      <b>Carros com registro</b>
                      <span>
                        {noData > 0
                          ? `${noData} ${noData === 1 ? 'carro rodou' : 'carros rodaram'} ${phrase} sem nenhum registro: o km ${noData === 1 ? 'dele' : 'deles'} fica fora do rendimento.`
                          : `Todo carro que rodou ${phrase} tem registro de ${diesel ? 'abastecimento' : 'recarga'}.`}
                        {stalls > 0 ? ` ${stalls} com odômetro parado.` : ''}
                      </span>
                    </InfoTip>
                  }
                  action={noData > 0 ? { label: noData === 1 ? 'Ver o carro sem registro' : `Ver os ${noData} sem registro`, short: 'Ver', onClick: () => showFlag(ConsumptionFlag.NO_DATA) } : undefined}
                  selected={noData > 0 ? flag === ConsumptionFlag.NO_DATA : undefined}
                />
                <Kpi
                  name="Fora do padrão"
                  value={offTotal}
                  unit={`de ${formatNumber(cur.vehicles)}`}
                  tone={high > 0 ? 'warn' : offTotal > 0 ? 'neutral' : 'good'}
                  lead={false}
                  gauge={{ value: offTotal, total: cur.vehicles }}
                  reading={`${high} acima · ${watch} em atenção`}
                  tip={
                    <InfoTip label="O que é fora do padrão" align="start">
                      <b>Fora do padrão</b>
                      <span>
                        Carro que gasta mais que a mediana do grupo: atenção a partir de {Math.round(CONSUMPTION_WATCH_DEVIATION * 100)}% acima, acima do grupo a partir de {Math.round(CONSUMPTION_HIGH_DEVIATION * 100)}%.
                        {offTotal > 0 && offTech ? ` ${offPct}% dos carros com registro; ${offTech.tech} concentra ${offTech.high + offTech.watch}.` : ''}
                      </span>
                    </InfoTip>
                  }
                  action={offTotal > 0 ? { label: offTotal === 1 ? 'Ver o carro' : `Ver os ${formatNumber(offTotal)} carros`, short: 'Ver', onClick: () => showFlag('OFF') } : undefined}
                  selected={offTotal > 0 ? flag === 'OFF' : undefined}
                  status={offTotal === 0 ? { label: 'Todos no padrão', good: true } : undefined}
                />
              </KpiRow>
            )}
          </div>
          <div className="cons-hero__side">
            <div className="cons-hero__side-head">
              <span>{horizonLabel}</span>
              <span className="cons-hero__side-tools">
                {hasHistory && (
                  <span className="tp-segmented tp-segmented--sm cons-horizon" role="radiogroup" aria-label="Horizonte da série">
                    {HORIZONS.map((h) => (
                      <button
                        key={h}
                        type="button"
                        role="radio"
                        aria-checked={months === h}
                        className={`tp-segmented__item${months === h ? ' is-active' : ''}`}
                        onClick={() => setMonths(h)}
                      >
                        {h === 60 ? 'Tudo' : `${h} m`}
                      </button>
                    ))}
                  </span>
                )}
                <span className="tp-muted">{u.ratio}</span>
              </span>
            </div>
            <ConsumptionMonthlyChart
              data={data.monthly}
              energy={energy}
              height={120}
              compact
              highlight={{ from, to }}
              onSelectMonth={openMonth}
            />
            <MonthlyReading data={data.monthly} energy={energy} />
          </div>
          </div>
        </CollapsibleCard>

        {/* Abastecimentos do aplicativo: cada carro abastecido no período, com as fotos. */}
        {energy === VehicleTechnology.DIESEL && <FuelRecordsCard from={from} to={to} />}

        {empty ? (
          <section className="tp-card">
            <EmptyState
              icon={<CalendarOff aria-hidden />}
              title="Sem dados para este período"
              hint="Não há abastecimento nem recarga neste período. Escolha outro período para ver o rendimento e a comparação carro a carro."
            />
          </section>
        ) : (
          <>

            {(noData > 0 ||
              data.quality.missingDates.length > 0 ||
              data.quality.stalledVehicles.length > 0 ||
              data.quality.daysKmWithoutFuel > 0 ||
              data.quality.daysFuelWithoutKm > 0 ||
              staleDays) && (
              <div className="cons-quality" role="status">
                <span className="cons-quality__title">
                  <AlertTriangle size={14} aria-hidden /> Qualidade do dado
                </span>
                {staleDays && data.quality.lastDate && (
                  <span className="cons-quality__item">
                    consumo registrado até {formatDate(`${data.quality.lastDate}T12:00:00`)}; o km
                    vai até {formatDate(`${data.quality.lastKmDate}T12:00:00`)}
                  </span>
                )}
                {data.quality.missingDates.length > 0 && (
                  <span className="cons-quality__item">
                    {data.quality.missingDates.length === 1
                      ? 'dia sem registro de abastecimento'
                      : `${data.quality.missingDates.length} dias sem registro de abastecimento`}{' '}
                    (
                    {data.quality.missingDates
                      .map((d) => formatDate(`${d}T12:00:00`).slice(0, 5))
                      .join(', ')}
                    ): o km {data.quality.missingDates.length === 1 ? 'desse dia' : 'desses dias'}{' '}
                    fica fora da conta
                  </span>
                )}
                {data.quality.stalledVehicles.length > 0 && (
                  <span className="cons-quality__item">
                    odômetro parado em{' '}
                    {data.quality.stalledVehicles.length === 1
                      ? '1 carro'
                      : `${data.quality.stalledVehicles.length} carros`}{' '}
                    (
                    {data.quality.stalledVehicles.map((s, i) => (
                      <span key={s.vehicleId}>
                        {i > 0 && ', '}
                        <Link
                          to={carHref(s.vehicleId)}
                          className="cons-quality__car"
                          title={`${carLabel(s.code)}: abasteceu sem km de ${formatDate(`${s.from}T12:00:00`).slice(0, 5)} a ${formatDate(`${s.to}T12:00:00`).slice(0, 5)}`}
                        >
                          <CarCode code={s.code} />
                        </Link>
                      </span>
                    ))}
                    ): os dias do trecho ficam fora da conta
                  </span>
                )}
                {data.quality.daysKmWithoutFuel > 0 && (
                  <button
                    type="button"
                    className={`cons-quality__item cons-quality__toggle${qualityOpen === 'kmNoFuel' ? ' is-open' : ''}`}
                    aria-expanded={qualityOpen === 'kmNoFuel'}
                    onClick={() => setQualityOpen((o) => (o === 'kmNoFuel' ? null : 'kmNoFuel'))}
                  >
                    {formatNumber(data.quality.daysKmWithoutFuel)} carro-dias rodados sem registro
                    de consumo <ChevronDown size={13} aria-hidden />
                  </button>
                )}
                {data.quality.daysFuelWithoutKm > 0 && (
                  <button
                    type="button"
                    className={`cons-quality__item cons-quality__toggle${qualityOpen === 'fuelNoKm' ? ' is-open' : ''}`}
                    aria-expanded={qualityOpen === 'fuelNoKm'}
                    onClick={() => setQualityOpen((o) => (o === 'fuelNoKm' ? null : 'fuelNoKm'))}
                  >
                    {formatNumber(data.quality.daysFuelWithoutKm)}{' '}
                    {data.quality.daysFuelWithoutKm === 1 ? 'registro' : 'registros'} de consumo em{' '}
                    {data.quality.daysFuelWithoutKm === 1 ? 'dia' : 'dias'} sem km{' '}
                    <ChevronDown size={13} aria-hidden />
                  </button>
                )}
                {noData > 0 && (
                  <button
                    type="button"
                    className="cons-quality__item cons-quality__link"
                    onClick={() => setFlag(ConsumptionFlag.NO_DATA)}
                  >
                    {noData} carros rodaram o período sem registro
                  </button>
                )}
                {qualityOpen === 'kmNoFuel' && (
                  <QualityDetail
                    lead="Rodou nesses dias e não há registro de abastecimento do carro. O km conta no período (o carro abastece em outros dias e o combustível cobre a rodagem), só o rendimento do dia fica vazio."
                    cars={data.quality.kmWithoutFuel}
                    href={carHref}
                  />
                )}
                {qualityOpen === 'fuelNoKm' && (
                  <QualityDetail
                    lead="Abasteceu nesses dias e não há leitura de km do carro. O consumo conta no período; vale conferir a leitura de km do carro nesses dias."
                    cars={data.quality.fuelWithoutKm}
                    href={carHref}
                  />
                )}
              </div>
            )}

            <div className="cons-row">
              <CollapsibleCard
                id="consumo.trend"
                className="tp-card cons-trend"
                label="Rendimento por dia"
                head={
                  <div>
                    <h3>Rendimento por {weekly ? 'semana' : 'dia'}</h3>
                    <span className="chart__hint">
                      {weekly
                        ? `${u.ratio} de toda a frota em cada semana (segunda a domingo; a primeira e a última podem ser parciais). Em períodos longos a semana tira o ruído das folgas e dos abastecimentos fora de hora.`
                        : `${u.ratio} de toda a frota a cada dia; a linha é a média móvel de 7 dias e tira o ruído das folgas e dos abastecimentos fora de hora`}
                    </span>
                  </div>
                }
              >
                <ConsumptionTrendChart
                  data={trend}
                  energy={energy}
                  reference={cur.ratio}
                  referenceLabel="média do período"
                  granularity={weekly ? 'week' : 'day'}
                />
              </CollapsibleCard>
              <CollapsibleCard
                id="consumo.tech"
                className="tp-card"
                label="Por tecnologia"
                head={
                  <div>
                    <h3>Por tecnologia</h3>
                    <span className="chart__hint">
                      o rendimento agregado de cada grupo e quantos carros fogem dele
                    </span>
                  </div>
                }
              >
                <TechList groups={data.byTech} energy={energy} />
              </CollapsibleCard>
            </div>

            <CollapsibleCard
              id="consumo.swarm"
              className="tp-card"
              label="Carro a carro"
              head={
                <div>
                  <h3>Carro a carro</h3>
                  <span className="chart__hint">
                    cada ponto é um carro; a posição é quanto ele gasta a mais (direita) ou a menos
                    (esquerda) que a mediana dos iguais a ele. Clique para abrir o carro.
                  </span>
                </div>
              }
            >
              <FleetSwarm
                groups={data.byTech}
                rows={data.vehicles}
                energy={energy}
                onSelect={(id) => navigate(carHref(id))}
              />
            </CollapsibleCard>

            <CollapsibleCard
              id="consumo.table"
              className="tp-card cons-list"
              label="Todos os carros"
              head={
                <div>
                  <h3>Todos os carros</h3>
                  <span className="chart__hint">
                    {label}: km, consumo e rendimento de cada carro, com o desvio contra a mediana
                    do grupo
                  </span>
                </div>
              }
            >
              <div className="tp-toolbar">
                <FleetGroupFilter value={group} onChange={setGroup} />
                <ActiveFilters
                  on={Boolean(colFilters.active || group || flag !== 'ALL')}
                  shown={rows.length}
                  total={data?.vehicles.length ?? null}
                  unit={rows.length === 1 ? 'carro' : 'carros'}
                  onClear={() => {
                    colFilters.clear();
                    setGroup(null);
                    setFlag('ALL');
                  }}
                />
              </div>
              {data.vehicles.length === 0 ? (
                <EmptyState title="Nenhum carro no período" hint="Escolha outro período para ver a comparação carro a carro." />
              ) : (
                <div className="tp-table-wrap">
                  <table className="tp-table tp-table--compact tp-table--filters cons-table">
                    <thead>
                      <tr>
                        <SortTh col="code" sort={sort} onSort={toggleSort}>
                          Carro
                        </SortTh>
                        <th>Modelo</th>
                        <th>Grupo</th>
                        <SortTh col="km" sort={sort} onSort={toggleSort} className="is-num">
                          Km
                        </SortTh>
                        <SortTh col="amount" sort={sort} onSort={toggleSort} className="is-num">
                          {u.amount}
                        </SortTh>
                        <SortTh col="ratio" sort={sort} onSort={toggleSort} className="is-num">
                          {u.ratio}
                        </SortTh>
                        <th className="is-num">Mediana do grupo</th>
                        <SortTh col="deviation" sort={sort} onSort={toggleSort} className="is-num">
                          Contra o grupo
                        </SortTh>
                        <th className="is-num">Dias</th>
                        <th>Situação</th>
                      </tr>
                      <FilterRow
                        filters={colFilters}
                        cells={{
                          flag: (
                            <select
                              className="tp-select"
                              aria-label="Filtrar por situação"
                              value={flag}
                              onChange={(e) => setFlag(e.target.value as FlagFilter)}
                            >
                              <option value="ALL">Todas</option>
                              <option value="OFF">Fora do padrão</option>
                              {[ConsumptionFlag.HIGH, ConsumptionFlag.WATCH, ConsumptionFlag.OK, ConsumptionFlag.FEW_DAYS, ConsumptionFlag.NO_DATA].map((f) => (
                                <option key={f} value={f}>
                                  {CONSUMPTION_FLAG_LABELS[f]}
                                </option>
                              ))}
                            </select>
                          ),
                        }}
                      />
                    </thead>
                    <tbody>
                      {rows.length === 0 && (
                        <tr>
                          <td colSpan={10} className="tp-table__empty-row">
                            Nenhum carro com esses filtros. Mude ou limpe os filtros das colunas.
                          </td>
                        </tr>
                      )}
                      {pager.slice(rows).map((r) => (
                        <tr
                          key={r.vehicleId}
                          className="is-clickable"
                          onClick={() => navigate(carHref(r.vehicleId))}
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') navigate(carHref(r.vehicleId));
                          }}
                        >
                          <td>
                            <CarCode code={r.code} className="is-strong" />
                          </td>
                          <td className="tp-muted">{r.model ?? '—'}</td>
                          <td>{r.tech}</td>
                          <td className="is-num">{formatNumber(r.km)}</td>
                          <td className="is-num">{r.days > 0 ? fmtAmount(r.amount) : '—'}</td>
                          <td className="is-num is-strong">{fmtRatio(r.ratio)}</td>
                          <td className="is-num tp-muted">{fmtRatio(r.reference)}</td>
                          <td
                            className={`is-num ${deviationClass(r.flag, r.deviation) || (r.deviation === null ? 'tp-muted' : '')}`}
                          >
                            {fmtDeviation(r.deviation)}
                          </td>
                          <td className="is-num">
                            {r.days}
                            {r.daysKmWithoutFuel > 0 && (
                              <span className="mat-sub">{r.daysKmWithoutFuel} sem registro</span>
                            )}
                          </td>
                          <td>
                            <span
                              className={`tp-badge cons-flag ${badgeToneClass(flagTone(r.flag))}`}
                            >
                              {CONSUMPTION_FLAG_LABELS[r.flag]}
                            </span>
                            {r.stall && (
                              <span
                                className="tp-chip cons-flag--stall"
                                title={`Abasteceu ${fmtAmount(r.stall.amount)} ${u.amount} e marcou ${r.stall.km} km de ${formatDate(`${r.stall.from}T12:00:00`).slice(0, 5)} a ${formatDate(`${r.stall.to}T12:00:00`).slice(0, 5)}; esses dias ficam fora da conta`}
                              >
                                odômetro parado
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <Pager pager={pager} label="carros" />
                </div>
              )}
            </CollapsibleCard>
          </>
        )}
        {origin.kind !== 'none' && (
          <p className="cons-source tp-muted">
            {origin.kind === 'synthetic'
              ? 'Consumo da Simulação'
              : origin.kind === 'app'
                ? 'Consumo registrado pelo aplicativo de abastecimento'
                : origin.kind === 'records'
                  ? 'Consumo dos registros diários de abastecimento'
                  : origin.app > origin.records
                    ? `Consumo registrado pelo aplicativo de abastecimento (${formatNumber(origin.app)} carro-dias) e dos registros diários de abastecimento (${formatNumber(origin.records)})`
                    : `Consumo dos registros diários de abastecimento (${formatNumber(origin.records)} carro-dias) e do aplicativo de abastecimento (${formatNumber(origin.app)})`}{' '}
            · km do odômetro diário.
          </p>
        )}
      </div>
    </RefreshVeil>
  );
}
