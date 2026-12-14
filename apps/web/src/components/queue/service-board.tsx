import type { KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Repeat, Search, ShieldAlert, X } from 'lucide-react';
import { criticalityLabel, type QueueEntryRow } from '@app/shared';
import { useUiState } from '@/features/auth/use-ui-pref';
import { usePager } from '@/lib/pager';
import { useTableFilters } from '@/lib/table-filters';
import { Pager } from '@/components/ui/pager';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { carInfo, forecastOf, kindOf, queueAge, recurrenceText, shortFailure, stageOwner } from './garage-board';
import { SITUATION_FAMILIES, SituationPlate, byExitForecast, isLate, matchesSituation, situationOf, type SituationFilter } from './situation';

const nf = (n: number) => n.toLocaleString('pt-BR');

/** A prioridade só entra na linha quando fura a fila ou foge do normal; "Normal" não diz nada. */
function kindLine(row: QueueEntryRow): string {
  const kind = kindOf(row);
  const priority = criticalityLabel(row.criticality);
  const notable = priority !== 'Normal' && priority !== 'Segurança' && priority !== kind;
  return notable ? `${kind} · ${priority}` : kind;
}

/**
 * Em atendimento, em placar de pátio: uma linha por carro, sempre com a mesma forma, e a
 * situação numa placa de cor cheia sempre na mesma coluna. Correndo o olho por ela dá para
 * saber como está cada carro sem ler a linha.
 *
 * Os contadores do topo são a legenda das cores e o filtro: tocar em "Travados" deixa só os
 * travados. A ordem é a da previsão de saída (quem estourou primeiro). Os serviços, um a um,
 * ficam no painel que a linha abre.
 */
export function ServiceBoard({ rows, waitingCount, now, loading, selectedId, onOpen }: {
  rows: QueueEntryRow[];
  /** Carros em Aguardando valeta: com a oficina vazia, o cartão aponta o próximo passo. */
  waitingCount: number;
  now: number;
  loading: boolean;
  selectedId: string | null;
  onOpen: (row: QueueEntryRow) => void;
}) {
  const carLabel = useCarLabel();
  // Uma busca só, por tudo o que identifica o carro na oficina, e o lote: salvos na conta.
  const filters = useTableFilters('fila', rows, [
    {
      key: 'q',
      kind: 'text',
      label: 'carro, OS ou mecânico',
      get: (r) => {
        const situation = situationOf(r.stage);
        const family = SITUATION_FAMILIES.find((f) => f.key === situation.family)?.label ?? '';
        return [
          r.vehicleCode, carLabel(r.vehicleCode), carInfo(r), r.workOrderCode, r.failureDescription, kindLine(r), recurrenceText(r),
          r.isSafety ? 'falha de segurança' : '', r.stage?.label, r.stage?.detail, situation.label, family,
          stageOwner(r, now).who, r.stage?.owner, r.stage?.action,
          ...r.tasks.map((t) => `${t.description} ${t.technicianName ?? ''}`),
        ].filter(Boolean).join(' ');
      },
    },
  ], { car: (r) => r.vehicleCode });
  const [saved, setFamily] = useUiState<SituationFilter>('fila.atendimento.situacao', 'all');
  const family: SituationFilter = saved === 'late' || SITUATION_FAMILIES.some((f) => f.key === saved) ? saved : 'all';

  const search = filters.values.q ?? '';
  // Os contadores somam o que a busca e o lote deixaram passar: o número bate com a lista.
  const pool = filters.rows;
  const shown = pool.filter((r) => matchesSituation(r, family, now)).sort(byExitForecast);
  const pager = usePager('fila', shown.length, `${filters.resetKey}|${family}`);
  const filtering = filters.active || family !== 'all';
  const clear = () => {
    filters.clear();
    setFamily('all');
  };

  const tiles: { key: SituationFilter; label: string; tip: string; n: number }[] = [
    { key: 'all', label: 'Todos', tip: 'Todos os carros em atendimento', n: pool.length },
    ...SITUATION_FAMILIES.map((f) => ({ ...f, n: pool.filter((r) => situationOf(r.stage).family === f.key).length })),
    { key: 'late', label: 'Atrasados', tip: 'Carros com a previsão de saída estourada', n: pool.filter((r) => isLate(r, now)).length },
  ];

  const onRowKey = (e: KeyboardEvent<HTMLDivElement>, row: QueueEntryRow) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    onOpen(row);
  };

  return (
    <CollapsibleCard
      id="fila.atendimento"
      className="tp-card"
      headClassName="tp-card__head"
      label="Em atendimento"
      head={
        <>
          <div>
            <h3>Em atendimento</h3>
            <span className="chart__hint">
              {loading ? 'carregando os carros da oficina' : rows.length === 0 ? 'nenhum carro em atendimento agora' : 'a cor mostra a situação do carro · os contadores filtram a lista'}
            </span>
          </div>
          {rows.length > 0 && (
            <span className="tp-filter-tools">
              <label className="tp-search yard-search">
                <Search size={15} aria-hidden />
                <input
                  className="tp-input"
                  type="search"
                  value={search}
                  onChange={(e) => filters.set('q', e.target.value)}
                  placeholder="Buscar carro, OS ou mecânico"
                  aria-label="Buscar nos carros em atendimento"
                />
              </label>
              {filters.fleet && <FleetGroupFilter value={filters.fleet.group} onChange={filters.fleet.set} />}
              {filtering && (
                <>
                  <span className="tp-muted">{nf(shown.length)} de {nf(rows.length)}</span>
                  <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={clear}>
                    <X size={14} aria-hidden /> Limpar filtros
                  </button>
                </>
              )}
            </span>
          )}
        </>
      }
    >
      {loading ? (
        <BrandLoader size={44} label="Carregando" />
      ) : rows.length === 0 ? (
        <div className="tp-table__empty">
          {waitingCount > 0
            ? 'Nenhum carro em atendimento. Para começar, abra o primeiro carro de Aguardando valeta e inicie o atendimento.'
            : 'Nenhum carro em atendimento e nenhum em Aguardando valeta.'}
        </div>
      ) : (
        <div className="yard">
          <div className="yard-tally" role="group" aria-label="Filtrar por situação">
            {tiles.map((t) => {
              const active = family === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  className={`yard-tile${t.n === 0 ? ' is-zero' : ''}${active ? ' is-active' : ''}`}
                  data-sit={t.key === 'all' ? undefined : t.key}
                  aria-pressed={active}
                  title={t.tip}
                  // Tocar de novo no contador ligado volta para todos.
                  onClick={() => setFamily(active ? 'all' : t.key)}
                >
                  <span className="yard-tile__cap">{t.label}</span>
                  <b className="yard-tile__n">{nf(t.n)}</b>
                </button>
              );
            })}
          </div>

          {shown.length === 0 ? (
            <div className="yard-empty">Nenhum carro com esses filtros.</div>
          ) : (
            <div className="yard-board" role="table" aria-label="Carros em atendimento">
              <div className="yard-head" role="row">
                <span role="columnheader">Carro</span>
                <span role="columnheader">Status</span>
                <span role="columnheader" className="yard-wide">Serviços</span>
                <span role="columnheader">Com quem está</span>
                <span role="columnheader" className="yard-head__prob">Problema</span>
                <span role="columnheader" className="yard-wide">OS</span>
                <span role="columnheader" className="yard-head__age is-num">Parado há</span>
                <span role="columnheader" className="yard-head__eta">Previsão de saída</span>
                <span aria-hidden />
              </div>
              {pager.slice(shown).map((row) => {
                const owner = stageOwner(row, now);
                const recurrence = recurrenceText(row);
                const forecast = row.estimatedCompletionAt ? forecastOf(row.estimatedCompletionAt, now) : null;
                return (
                  <div
                    key={row.id}
                    role="row"
                    tabIndex={0}
                    className={`yard-row${selectedId === row.id ? ' is-selected' : ''}`}
                    onClick={() => onOpen(row)}
                    onKeyDown={(e) => onRowKey(e, row)}
                  >
                    <div role="cell" className="yard-car">
                      <b className="yard-car__code">
                        <CarCode code={row.vehicleCode} />
                        {/* Vermelho só aqui e no texto da falha: a placa segue dizendo a etapa. */}
                        {row.isSafety && (
                          <span className="yard-car__safety" role="img" aria-label="Falha de segurança" title="Falha de segurança">
                            <ShieldAlert size={16} aria-hidden />
                          </span>
                        )}
                      </b>
                      <span className="yard-car__info">{carInfo(row)}</span>
                    </div>
                    <div role="cell" className="yard-sit">
                      <SituationPlate stage={row.stage} />
                    </div>
                    <div role="cell" className="yard-det yard-wide" title={row.stage?.detail ?? undefined}>{row.stage?.detail ?? '—'}</div>
                    <div role="cell" className="yard-who" title={[owner.who, owner.what].filter(Boolean).join(' · ')}>
                      <b>{owner.who}</b>
                      {owner.what && <span>{owner.what}</span>}
                    </div>
                    <div role="cell" className="yard-prob">
                      <span className="yard-prob__text" title={row.failureDescription ?? undefined}>{shortFailure(row.failureDescription)}</span>
                      <span
                        className="yard-prob__sub"
                        title={[recurrence, row.isSafety ? 'Falha de segurança' : null, row.stage?.detail, recurrence ? null : kindLine(row)].filter(Boolean).join(' · ')}
                      >
                        {/* A reincidência vem primeiro: na linha estreita é ela que não pode sumir (a falha de segurança já está no escudo ao lado do carro). */}
                        {recurrence && (
                          <span className="yard-flag" title={`${row.recentCorrectives}ª OS corretiva do carro nessa janela`}>
                            <Repeat size={13} aria-hidden />
                            {recurrence}
                          </span>
                        )}
                        {row.isSafety && <span className="yard-flag yard-flag--safety">Falha de segurança</span>}
                        {/* A contagem dos serviços antes do tipo: é ela que diz o que falta (no monitor largo tem coluna própria). */}
                        {row.stage?.detail && <span className="yard-narrow">{row.stage.detail}</span>}
                        {!recurrence && <span>{kindLine(row)}</span>}
                      </span>
                    </div>
                    <div role="cell" className="yard-os yard-wide">
                      {row.workOrderId ? (
                        <Link to={`/os/${row.workOrderId}`} title="Abrir a OS" onClick={(e) => e.stopPropagation()}>
                          {row.workOrderCode}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </div>
                    {/* OS avulsa: o carro segue rodando, então não há tempo parado para contar. */}
                    <div role="cell" className="yard-age" data-label={row.isManual ? 'Carro' : 'Parado há'} title={row.isManual ? 'O carro segue rodando' : undefined}>
                      {row.isManual ? 'rodando' : queueAge(row, now)}
                    </div>
                    <div role="cell" className="yard-eta">
                      {forecast ? (
                        <span className={`yard-fc${forecast.late ? ' is-late' : ''}`} data-label="Previsão de saída">
                          <b>{forecast.time}</b>
                          <small>{forecast.rel}</small>
                        </span>
                      ) : (
                        <span className="yard-fc is-none" data-label="Previsão de saída">
                          <b>—</b>
                          <small>sem previsão</small>
                        </span>
                      )}
                    </div>
                    <ChevronRight className="yard-row__go" size={16} aria-hidden />
                  </div>
                );
              })}
            </div>
          )}
          <Pager pager={pager} label="carros" />
        </div>
      )}
    </CollapsibleCard>
  );
}
