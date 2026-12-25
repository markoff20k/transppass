import { useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, Bus } from 'lucide-react';
import {
  CONSUMPTION_FLAG_LABELS,
  ConsumptionFlag,
  VEHICLE_CLASS_LABELS,
  VehicleTechnology,
  type ConsumptionDayPoint,
  type ConsumptionVehicleDetail,
  type VehicleClass,
} from '@app/shared';
import { ApiError, api } from '@/lib/api-client';
import { formatDate, formatNumber } from '@/lib/format';
import { usePageHeader } from '@/components/shell/page-header.context';
import { BrandLoader } from '@/components/brand/brand-loader';
import { InfoTip } from '@/components/ui/info-tip';
import { Kpi, KpiRow } from '@/components/ui/kpi-console';
import { useCarLabel } from '@/components/ui/car-code';
import { Pager } from '@/components/ui/pager';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { usePager } from '@/lib/pager';
import { SortTh, useSortState, useSortedRows } from '@/components/ui/sort-th';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { PeriodControl } from '@/components/ui/period-control';
import {
  comparisonOf,
  monthPeriod,
  periodLabel,
  periodPhrase,
  periodSearch,
  samePeriod,
  stepPeriod,
  usePeriod,
} from '@/lib/period';
import {
  ConsumptionAmountChart,
  ConsumptionMonthlyChart,
  ConsumptionTrendChart,
  MonthlyReading,
} from '@/components/charts/consumption-charts';
import {
  ENERGY_LABEL,
  WEEKLY_FROM_DAYS,
  bucketWeekly,
  dayLabel,
  flagTone,
  fmtAmount,
  fmtDeviation,
  fmtRatio,
  improvement,
  ratioFormula,
  unitsOf,
  horizonTitle,
} from '@/lib/consumption';

/**
 * Consumo — um carro.
 *
 * O carro contra os iguais a ele (mediana do grupo da planilha) e contra o
 * próprio histórico (período anterior, últimos 12 meses). O dia a dia mostra o
 * rendimento e o consumo separados: abastecimento não é diário, então o km/l
 * de um dia isolado oscila; a média de 7 dias (ou a semana, em períodos
 * longos) é a leitura confiável.
 */
type DaySort = 'date' | 'km' | 'amount' | 'ratio' | 'rolling7';

/** Observação do dia na tabela: o que faltou no registro, ou vazio quando o dia está completo. */
const DAY_NOTES = ['rodou sem registro de consumo', 'consumo registrado sem km no dia', 'não rodou'] as const;
function dayNote(d: ConsumptionDayPoint): string {
  if (d.km > 0 && d.amount === 0) return DAY_NOTES[0];
  if (d.km === 0 && d.amount > 0) return DAY_NOTES[1];
  if (d.km === 0 && d.amount === 0) return DAY_NOTES[2];
  return '';
}

const vehicleQuery = (id: string, from: string, to: string) => ({
  queryKey: ['consumption', 'vehicle', id, from, to] as const,
  queryFn: () =>
    api.get<ConsumptionVehicleDetail>(`/consumption/vehicles/${id}?from=${from}&to=${to}`),
  staleTime: 5 * 60_000,
});

export function ConsumptionVehiclePage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [period] = usePeriod();
  const { from, to } = period;

  const { data, isPending, isError, error, isFetching, refetch, isPlaceholderData } = useQuery({
    ...vehicleQuery(id, from, to),
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
  });

  // Pré-busca os períodos vizinhos do carro, um de cada vez, como na tela da frota.
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!data || isPlaceholderData) return;
    let chain = Promise.resolve();
    for (const p of [stepPeriod(period, -1), stepPeriod(period, 1)]) {
      if (!samePeriod(p, period))
        chain = chain.then(() => queryClient.prefetchQuery(vehicleQuery(id, p.from, p.to)));
    }
  }, [data, isPlaceholderData, period, id, queryClient]);
  const v = data?.vehicle;
  const carLabel = useCarLabel();
  const energy = data?.energy ?? VehicleTechnology.DIESEL;
  // A tecnologia vai explícita: sem ela, Consumo abre na última salva na conta, que pode não ser a deste carro.
  const backTo = `/consumo${periodSearch(period, { energia: energy === VehicleTechnology.EBUS ? 'energia' : 'diesel' })}`;

  usePageHeader({
    eyebrow: 'Consumo',
    title: v ? `Carro ${carLabel(v.code)}` : 'Carro',
    description: v
      ? [
          [v.manufacturer, v.model].filter(Boolean).join(' '),
          v.plate,
          data?.tech ??
            (v.vehicleClass ? VEHICLE_CLASS_LABELS[v.vehicleClass as VehicleClass] : null),
          ENERGY_LABEL[energy].toLowerCase(),
        ]
          .filter(Boolean)
          .join(' · ')
      : '',
    crumbs: [{ label: 'Consumo', to: backTo }],
    actions: (
      <div className="cons-actions">
        <Link to={backTo} className="tp-btn tp-btn--secondary tp-btn--sm">
          <ArrowLeft size={14} aria-hidden /> Consumo da frota
        </Link>
        {v && (
          <Link to={`/frota/${v.id}`} className="tp-btn tp-btn--secondary tp-btn--sm">
            <Bus size={14} aria-hidden /> Painel do carro
          </Link>
        )}
        <PeriodControl />
      </div>
    ),
  });

  const [daySort, toggleDaySort] = useSortState<DaySort>(
    'consumo-dias.sort',
    { key: 'date', dir: 'desc' },
    { date: 'desc', km: 'desc', amount: 'desc', ratio: 'desc', rolling7: 'desc' },
  );
  // Filtros por coluna, salvos na conta: os números do topo e os gráficos seguem com o período inteiro.
  const dayFilters = useTableFilters('consumo-dias', data?.daily ?? [], [
    { key: 'date', kind: 'text', label: 'dia', get: (d) => dayLabel(d.date), placeholder: 'dd/mm' },
    { key: 'km', kind: 'number', label: 'km', get: (d) => (d.km > 0 ? d.km : null) },
    { key: 'amount', kind: 'number', label: unitsOf(energy).amountLong, get: (d) => (d.amount > 0 ? d.amount : null) },
    { key: 'ratio', kind: 'number', label: unitsOf(energy).ratio, get: (d) => d.ratio },
    { key: 'rolling7', kind: 'number', label: 'média de 7 dias', get: (d) => d.rolling7 },
    { key: 'note', kind: 'select', label: 'observação', get: (d) => dayNote(d) || null, options: DAY_NOTES, all: 'Todas' },
  ]);
  // Km e consumo zerados aparecem como "—": vão para o fim, como vazio.
  const dayRows = useSortedRows(dayFilters.rows, daySort, {
    date: (d) => d.date,
    km: (d) => (d.km > 0 ? d.km : null),
    amount: (d) => (d.amount > 0 ? d.amount : null),
    ratio: (d) => d.ratio,
    rolling7: (d) => d.rolling7,
  });
  const daysPager = usePager(
    'consumo-dias',
    dayFilters.rows.length,
    `${dayFilters.resetKey}|${id}|${from}|${to}|${daySort.key}:${daySort.dir}`,
  );
  const daysRef = useRef<HTMLDivElement>(null);
  const weekly = period.days > WEEKLY_FROM_DAYS;
  const trend = useMemo(
    () => (data ? (weekly ? bucketWeekly(data.energy, data.daily) : data.daily) : []),
    [data, weekly],
  );

  if (isPending && !data) return <BrandLoader size={44} label="Carregando o consumo do carro" />;
  if (!data || !v) {
    return (
      <section className="tp-card">
        {isError && error instanceof ApiError && error.body.statusCode === 404 ? (
          <EmptyState title="Carro não encontrado" hint="O endereço não corresponde a um carro do cadastro." />
        ) : (
          <QueryError message="Não foi possível carregar o consumo deste carro." onRetry={() => void refetch()} busy={isFetching} />
        )}
      </section>
    );
  }

  const u = unitsOf(energy);
  const cur = data.current;
  const label = periodLabel(period);
  const phrase = periodPhrase(period);
  const cmp = comparisonOf(period, data.previousFrom, data.previousTo);
  const delta = improvement(energy, cur.ratio, data.previous.ratio);
  const tone = flagTone(data.flag);
  const empty = cur.days === 0;
  // Cor do desvio só quando ela diz algo: âmbar acima do grupo, verde quando gasta claramente menos.
  const devTone =
    data.flag === ConsumptionFlag.HIGH
      ? 'warn'
      : data.flag === ConsumptionFlag.OK && data.deviation !== null && data.deviation <= -0.07
        ? 'good'
        : 'neutral';
  // "Dias rodados sem registro" liga e desliga o filtro de Observação da tabela Dia a dia (salvo na conta).
  const noFuelOn = (dayFilters.values.note ?? '') === DAY_NOTES[0];
  // Sem registro nenhum no período a tabela não aparece: aí a peça é só informativa.
  const canOpenDays = !empty && (data.daysKmWithoutFuel > 0 || noFuelOn);
  const toggleNoFuel = () => {
    if (noFuelOn) {
      dayFilters.set('note', '');
      return;
    }
    dayFilters.only('note', DAY_NOTES[0]);
    requestAnimationFrame(() =>
      daysRef.current?.scrollIntoView({
        block: 'start',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      }),
    );
  };

  return (
    <RefreshVeil active={isPlaceholderData} label={`Calculando o consumo ${periodPhrase(period)}`}>
      <div className={`cons cons--${energy.toLowerCase()}`}>
        <KpiRow label={`Números do carro: ${label}`}>
          <Kpi
            name="Rendimento"
            tip={
              <InfoTip label="Como o rendimento do carro é calculado" align="end" className="fleet-tip">
                <b>{u.ratio} do carro</b>
                <span>
                  {ratioFormula(energy, cur)}: a soma de todo o período, não a média dos dias. O
                  grupo de comparação é a tecnologia do carro ({data.tech ?? 'sem grupo'}); a
                  referência é a mediana dos carros do grupo com pelo menos 5 dias de registro.
                </span>
              </InfoTip>
            }
            value={empty ? null : fmtRatio(cur.ratio)}
            unit={empty ? undefined : u.ratio}
            tone={empty ? 'neutral' : tone}
            reading={
              empty ? undefined : (
                <em data-d={tone === 'good' ? 'good' : tone === 'warn' ? 'bad' : undefined}>
                  {CONSUMPTION_FLAG_LABELS[data.flag]}
                </em>
              )
            }
            readingExtra={empty ? undefined : ` · mediana ${fmtRatio(data.reference)}`}
          />
          <Kpi
            name="Contra o grupo"
            value={data.deviation === null ? null : fmtDeviation(data.deviation)}
            tone={devTone}
            reading={
              data.rank
                ? `${data.rank.position}º de ${data.rank.of} ${data.tech ?? ''}`.trim()
                : data.flag === ConsumptionFlag.FEW_DAYS
                  ? 'fora da classificação: menos de 5 dias de registro'
                  : data.deviation === null
                    ? 'amostra pequena demais para comparar'
                    : 'gasta mais que o grupo quando positivo'
            }
            readingExtra={data.rank ? ' (do melhor ao pior)' : undefined}
          />
          <Kpi
            name={`Contra ${cmp.name}`}
            value={delta === null ? null : Math.abs(delta) <= 0.01 ? 'estável' : fmtDeviation(Math.abs(delta), 1).replace(/^[+−]/, '')}
            tone={delta === null ? 'neutral' : delta > 0.01 ? 'good' : delta < -0.01 ? 'warn' : 'neutral'}
            reading={
              data.previous.days > 0 ? (
                <>
                  {delta !== null && Math.abs(delta) > 0.01 && (
                    <>
                      <em data-d={delta > 0 ? 'good' : 'bad'}>{delta > 0 ? 'melhorou' : 'piorou'}</em> ·{' '}
                    </>
                  )}
                  antes {fmtRatio(data.previous.ratio)} {u.ratio}
                </>
              ) : (
                'Sem dados para este período'
              )
            }
            readingExtra={
              data.previous.days > 0
                ? ` · ${cmp.range}, ${data.previous.days} ${data.previous.days === 1 ? 'dia' : 'dias'}`
                : undefined
            }
          />
          <Kpi
            name={u.amountLong.charAt(0).toUpperCase() + u.amountLong.slice(1)}
            value={empty ? null : fmtAmount(cur.amount)}
            unit={empty ? undefined : u.amount}
            reading={empty ? undefined : `${cur.days} ${cur.days === 1 ? 'dia' : 'dias'} com registro de ${period.days}`}
            readingExtra={` · ${formatNumber(cur.km)} km`}
          />
          <Kpi
            name="Dias rodados sem registro"
            value={data.daysKmWithoutFuel}
            tone={data.daysKmWithoutFuel > 0 ? 'warn' : 'neutral'}
            reading={
              data.daysKmWithoutFuel > 0
                ? 'km na conta, sem o consumo'
                : 'todo dia rodado tem registro'
            }
            action={
              canOpenDays
                ? {
                    label: data.daysKmWithoutFuel === 1 ? 'Ver esse dia' : 'Ver esses dias',
                    short: 'Ver',
                    onClick: toggleNoFuel,
                  }
                : undefined
            }
            selected={canOpenDays ? noFuelOn : undefined}
          />
        </KpiRow>

        {data.stalls.length > 0 && (
          <div className="cons-quality" role="status">
            <span className="cons-quality__title">
              <AlertTriangle size={14} aria-hidden /> Odômetro parado
            </span>
            {data.stalls.map((s) => (
              <span key={s.from} className="cons-quality__item">
                de {formatDate(`${s.from}T12:00:00`).slice(0, 5)} a{' '}
                {formatDate(`${s.to}T12:00:00`).slice(0, 5)} o carro abasteceu {fmtAmount(s.amount)}{' '}
                {u.amount} em {s.days} registros e marcou {s.km} km: o odômetro não contou. Esses
                dias ficam fora da conta.
              </span>
            ))}
            <Link to={`/frota/${v.id}`} className="cons-quality__item cons-quality__link">
              ver a leitura de km no painel do carro
            </Link>
          </div>
        )}
        <div className="cons-row">
          <CollapsibleCard
            id="consumo.carro.trend"
            className="tp-card cons-trend"
            label={`Rendimento por ${weekly ? 'semana' : 'dia'}`}
            head={
              <div>
                <h3>Rendimento por {weekly ? 'semana' : 'dia'}</h3>
                <span className="chart__hint">
                  {weekly
                    ? `${u.ratio} do carro em cada semana (segunda a domingo); a tracejada é a mediana do grupo`
                    : `${u.ratio} do carro a cada dia com registro; a linha é a média de 7 dias e a tracejada, a mediana do grupo`}
                </span>
              </div>
            }
          >
            {empty ? (
              <EmptyState title="Sem dados para este período" hint={`Nenhum registro de consumo ${phrase}.`} />
            ) : (
              <ConsumptionTrendChart
                data={trend}
                energy={energy}
                reference={data.reference}
                referenceLabel="mediana do grupo"
                showVehicles={false}
                granularity={weekly ? 'week' : 'day'}
              />
            )}
          </CollapsibleCard>
          <CollapsibleCard
            id="consumo.carro.meses"
            className="tp-card"
            label={horizonTitle(12, data.monthly, null)}
            head={
              <div>
                <h3>{horizonTitle(12, data.monthly, null)}</h3>
                <span className="chart__hint">
                  {u.ratio} do carro mês a mês · clique num mês para abri-lo
                </span>
              </div>
            }
          >
            <ConsumptionMonthlyChart
              data={data.monthly}
              energy={energy}
              height={190}
              highlight={{ from, to }}
              onSelectMonth={(month) => {
                const [y, m] = month.split('-').map(Number) as [number, number];
                navigate(`/consumo/carro/${id}${periodSearch(monthPeriod(y, m - 1))}`);
              }}
            />
            <MonthlyReading data={data.monthly} energy={energy} className="cons-reading--card" />
          </CollapsibleCard>
        </div>

        <CollapsibleCard
          id="consumo.carro.amount"
          className="tp-card"
          label={`${u.amountLong.charAt(0).toUpperCase() + u.amountLong.slice(1)} por ${weekly ? 'semana' : 'dia'}`}
          head={
            <div>
              <h3>
                {u.amountLong.charAt(0).toUpperCase() + u.amountLong.slice(1)} por{' '}
                {weekly ? 'semana' : 'dia'}
              </h3>
              <span className="chart__hint">
                {weekly
                  ? 'o que foi registrado em cada semana do período'
                  : 'o que foi registrado em cada dia do período; dias vazios não tiveram registro'}
              </span>
            </div>
          }
        >
          {empty ? (
            <EmptyState title="Sem dados para este período" hint={`Nenhum registro de consumo ${phrase}.`} />
          ) : (
            <ConsumptionAmountChart
              data={trend}
              energy={energy}
              granularity={weekly ? 'week' : 'day'}
            />
          )}
        </CollapsibleCard>

        {!empty && (
          <div className="kc-anchor cons-anchor" ref={daysRef}>
          <CollapsibleCard
            id="consumo.carro.dias"
            className="tp-card"
            label="Dia a dia"
            head={
              <>
                <div>
                  <h3>Dia a dia</h3>
                  <span className="chart__hint">
                    km do odômetro e consumo dos registros de abastecimento, do mais recente para o mais antigo
                  </span>
                </div>
                <FilterTools filters={dayFilters} />
              </>
            }
          >
            <div className="tp-table-wrap">
              <table className="tp-table tp-table--compact tp-table--filters">
                <thead>
                  <tr>
                    <SortTh col="date" sort={daySort} onSort={toggleDaySort}>
                      Dia
                    </SortTh>
                    <SortTh col="km" sort={daySort} onSort={toggleDaySort} className="is-num">
                      Km
                    </SortTh>
                    <SortTh col="amount" sort={daySort} onSort={toggleDaySort} className="is-num">
                      {u.amount}
                    </SortTh>
                    <SortTh col="ratio" sort={daySort} onSort={toggleDaySort} className="is-num">
                      {u.ratio}
                    </SortTh>
                    <SortTh col="rolling7" sort={daySort} onSort={toggleDaySort} className="is-num">
                      Média 7 dias
                    </SortTh>
                    <th>Observação</th>
                  </tr>
                  <FilterRow filters={dayFilters} />
                </thead>
                <tbody>
                  <FilterEmpty filters={dayFilters} colSpan={6}>Nenhum dia com esses filtros.</FilterEmpty>
                  {daysPager.slice(dayRows).map((d) => (
                    <tr
                      key={d.date}
                      className={d.km > 0 && d.amount === 0 ? 'is-warning' : undefined}
                    >
                      <td className="is-strong">{dayLabel(d.date)}</td>
                      <td className="is-num">{d.km > 0 ? formatNumber(d.km) : '—'}</td>
                      <td className="is-num">{d.amount > 0 ? fmtAmount(d.amount) : '—'}</td>
                      <td className="is-num">{fmtRatio(d.ratio)}</td>
                      <td className="is-num tp-muted">{fmtRatio(d.rolling7)}</td>
                      <td className="tp-muted">{dayNote(d)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pager pager={daysPager} label="dias" />
            </div>
          </CollapsibleCard>
          </div>
        )}
        {data.flag === ConsumptionFlag.FEW_DAYS && !empty && (
          <p className="cons-source tp-muted">
            Com menos de 5 dias de registro o carro não entra na comparação com o grupo.
          </p>
        )}
      </div>
    </RefreshVeil>
  );
}
