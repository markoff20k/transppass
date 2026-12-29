import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import {
  PREVENTIVE_RANGE_BAND_LABELS,
  UserRole,
  VEHICLE_TECHNOLOGY_LABELS,
  type PreventiveRange,
  type PreventiveRangeItem,
  type QueueEntryRow,
  type VehicleClass,
} from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { BAND_DOT, BAND_RANK, BANDS_BY_URGENCY, gapText } from '@/lib/preventive-range';
import { useTableFilters } from '@/lib/table-filters';
import { ActiveFilters } from '@/components/ui/active-filters';
import { FleetGroupFilter } from '@/components/ui/fleet-group-filter';
import { useAuth } from '@/features/auth/use-auth';
import { BrandLoader } from '@/components/brand/brand-loader';
import { EmptyState } from '@/components/ui/empty-state';
import { QueryError } from '@/components/ui/query-error';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { BusRender } from '@/components/bus/bus-render';
import { CardSummary, CollapsibleCard } from '@/components/ui/collapsible-card';
import { JoinPreventiveButton, mostUrgentJoin, useJoinPreventive } from '@/components/scheduling/join-preventive';
import { StepsTip } from '@/components/scheduling/steps-tip';
import { RangeBandBadge, RangeBandLegend, RangeBandTip } from '@/components/scheduling/range-band-tip';

const TITLE = 'Preventivas para encaixar';

/** Posição na régua da tolerância (0 a 100), presa nas pontas: a vencida fica no fim, marcada como além do limite. */
const at = (km: number, r: PreventiveRangeItem) => Math.min(100, Math.max(0, ((km - r.lowerKm) / Math.max(1, r.upperKm - r.lowerKm)) * 100));

/**
 * Garagem / Fila: os carros que estão na oficina (OS de evento em atuação) e
 * cuja preventiva já entrou na tolerância. É a hora de fazer a preventiva junto,
 * com o carro já parado: o cartão diz onde o carro está, quanto falta ou passou
 * da tolerância, o que entraria na OS e quanto soma à previsão. A lista completa
 * da tolerância fica na tela de Preventiva.
 */
/** A dica da barra, igual à da coluna Tarefas da Planilha: "0 concluídas · 1 em execução · 12 a fazer". */
function progressTip(pg: { done: number; running: number; total: number }): string {
  const todo = Math.max(0, pg.total - pg.done - pg.running);
  return `${pg.done} ${pg.done === 1 ? 'concluído' : 'concluídos'} · ${pg.running} em execução · ${todo} a fazer`;
}

/** Situações na ordem da lista (vencida primeiro), com a cor do selo do cartão no ponto do filtro. */
const BANDS = BANDS_BY_URGENCY;
const WHERE_OPTIONS = ['Em atendimento', 'Na fila da garagem', 'OS em aberto'] as const;
/** Rótulo antigo do filtro salvo na conta → o de hoje. */
const WHERE_RENAMED = { 'Aguardando valeta': 'Na fila da garagem' };
const STEP_OPTIONS = ['A encaixar', 'Encaixada, não iniciada', 'Encaixada, em andamento'] as const;
/** Abaixo disso a lista cabe no olho: a barra de filtros só aparece com filtro salvo ligado. */
const FILTER_MIN = 2;
const nf = (n: number) => n.toLocaleString('pt-BR');

export function PreventiveJoinSection({ place, hideEmpty = false, detail = false }: { place: 'fila' | 'preventiva'; hideEmpty?: boolean; /** Bloco de detalhe da tela: começa recolhido e mostra o resumo de uma linha no cabeçalho. */ detail?: boolean }) {
  const { user } = useAuth();
  const carLabel = useCarLabel();
  // A fila diz onde o carro está (valeta, posição); é a mesma consulta da Garagem, dividida no cache.
  const queueQuery = useQuery({ queryKey: ['queue'], queryFn: () => api.get<QueueEntryRow[]>('/queue'), refetchInterval: 20_000 });
  const queue = queueQuery.data ?? [];
  // A API só deixa ADMIN e PCM executarem junto (POST /scheduling/seize); os outros perfis veem a oportunidade.
  const canAct = user?.role === UserRole.ADMIN || user?.role === UserRole.PCM;
  const { ask, modal } = useJoinPreventive({ garage: place === 'fila' });
  const range = useQuery({
    queryKey: ['dashboard', 'preventive-range'],
    queryFn: () => api.get<PreventiveRange>('/dashboard/preventive-range'),
    refetchInterval: 60_000,
  });

  const byOrder = new Map(queue.filter((q) => q.workOrderId).map((q) => [q.workOrderId!, q]));
  // Onde o carro está pesa depois da situação: o que já está na valeta decide primeiro, depois a ordem de espera.
  const where = (r: PreventiveRangeItem) => {
    const id = r.seizeInto?.id ?? r.progress?.workOrderId;
    const q = id ? byOrder.get(id) : undefined;
    return q ? (q.status === 'IN_SERVICE' ? 0 : q.position) : 999;
  };
  const items = (range.data?.items ?? [])
    // Entra o que dá para encaixar agora e a preventiva já encaixada que ainda não terminou.
    .filter((r) => r.seizeInto || r.progress)
    .sort((a, b) => BAND_RANK[a.band] - BAND_RANK[b.band] || where(a) - where(b) || a.kmToLimit - b.kmToLimit);

  const orderOf = (r: PreventiveRangeItem) => r.seizeInto ?? { id: r.progress!.workOrderId, code: r.progress!.workOrderCode };
  const whereText = (r: PreventiveRangeItem) => {
    const q = byOrder.get(orderOf(r).id);
    return q?.status === 'IN_SERVICE' ? WHERE_OPTIONS[0] : q ? WHERE_OPTIONS[1] : WHERE_OPTIONS[2];
  };
  const stepText = (r: PreventiveRangeItem) =>
    !r.progress ? STEP_OPTIONS[0] : r.progress.done + r.progress.running > 0 ? STEP_OPTIONS[2] : STEP_OPTIONS[1];

  // Busca, preventiva, onde o carro está, andamento e recorte da frota: salvos na conta, como nas tabelas.
  // A situação fica nos mesmos valores salvos, fora da conta da lista: os contadores dela somam o que os outros filtros deixaram.
  const filters = useTableFilters(
    place === 'fila' ? 'fila.preventiva' : 'preventiva.junto',
    items,
    [
      {
        key: 'q',
        kind: 'text',
        label: 'carro ou OS',
        get: (r) =>
          [r.vehicleCode, carLabel(r.vehicleCode), r.ccoPrefix, r.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[r.technology], orderOf(r).code, r.packageName]
            .filter(Boolean)
            .join(' '),
      },
      { key: 'pkg', kind: 'select', label: 'preventiva', get: (r) => r.packageName, all: 'Todas as preventivas' },
      { key: 'where', kind: 'select', label: 'onde o carro está', get: whereText, options: WHERE_OPTIONS, all: 'Todos os locais', renamed: WHERE_RENAMED },
      { key: 'step', kind: 'select', label: 'andamento', get: stepText, options: STEP_OPTIONS, all: 'Todo andamento' },
    ],
    { car: (r) => r.vehicleCode },
  );
  const savedBand = filters.values.band;
  const band = BANDS.find((b) => PREVENTIVE_RANGE_BAND_LABELS[b] === savedBand) ?? null;
  const pool = filters.rows;
  const shown = band ? pool.filter((r) => r.band === band) : pool;
  const filtering = filters.active || band !== null;
  const showBar = items.length >= FILTER_MIN || filtering;
  const bandCount = (b: PreventiveRangeItem['band']) => pool.filter((r) => r.band === b).length;
  // Só entra a situação que existe na lista (ou a ligada, para poder desligar): zero é ruído.
  const bandTiles = BANDS.filter((b) => bandCount(b) > 0 || b === band);
  // Lista com um valor só não filtra nada: some, salvo quando ligada.
  const usefulSelect = (key: string) => {
    const present = new Set(items.map((r) => (key === 'pkg' ? r.packageName : key === 'where' ? whereText(r) : stepText(r))));
    return present.size > 1 || Boolean(filters.values[key]);
  };
  const selects = filters.cols.filter((c) => c.kind === 'select' && usefulSelect(c.key));

  // Na Planilha da Garagem a seção só aparece quando há o que encaixar.
  if (hideEmpty && items.length === 0) return null;
  const urgentId = mostUrgentJoin(items);

  return (
    <CollapsibleCard
      id={place === 'fila' ? 'fila.preventiva' : 'preventiva.junto'}
      className="tp-card"
      headClassName="tp-card__head"
      label={TITLE}
      defaultCollapsed={detail}
      head={
        <div>
          <h3 className="pjoin-title">
            {TITLE}
            <RangeBandLegend />
          </h3>
          <span className="chart__hint">carros na oficina com a preventiva na tolerância</span>
          {detail && range.data && (
            <CardSummary>
              {items.length === 0 ? (
                'nenhum carro na oficina com a preventiva na tolerância'
              ) : (
                <>
                  <b>{nf(items.length)} {items.length === 1 ? 'carro na oficina' : 'carros na oficina'}</b> com a preventiva na tolerância
                </>
              )}
            </CardSummary>
          )}
        </div>
      }
    >
      {range.isPending ? (
        <BrandLoader size={44} label="Carregando" />
      ) : range.isError && !range.data ? (
        <QueryError onRetry={() => void range.refetch()} busy={range.isFetching} />
      ) : items.length === 0 ? (
        <EmptyState title="Nenhum carro na oficina com preventiva na tolerância" hint="Quando um carro parado entrar na tolerância, ele aparece aqui." />
      ) : (
        <>
        {showBar && (
          <div className="pjoin-filters" role="search" aria-label="Filtrar as preventivas para encaixar">
            <div className="pjoin-filters__row">
              <label className="tp-search pjoin-filters__search">
                <Search size={15} aria-hidden />
                <input
                  className="tp-input"
                  type="search"
                  value={filters.values.q ?? ''}
                  onChange={(e) => filters.set('q', e.target.value)}
                  placeholder="Buscar carro, modelo ou OS"
                  aria-label="Buscar pelo carro, modelo ou OS"
                />
              </label>
              {selects.map((col) =>
                col.kind === 'select' ? (
                  <select
                    key={col.key}
                    className={`tp-select pjoin-filters__select${filters.values[col.key] ? ' is-on' : ''}`}
                    value={filters.values[col.key] ?? ''}
                    onChange={(e) => filters.set(col.key, e.target.value)}
                    aria-label={`Filtrar por ${col.label}`}
                  >
                    <option value="">{col.all}</option>
                    {filters.optionsOf(col.key).map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </select>
                ) : null,
              )}
              {filters.fleet && <FleetGroupFilter value={filters.fleet.group} onChange={filters.fleet.set} />}
            </div>
            <div className="pjoin-filters__row">
              <span className="tp-segmented fx-legend pjoin-filters__bands" role="group" aria-label="Filtrar pela situação">
                <button
                  type="button"
                  className={`tp-segmented__item${band === null ? ' is-active' : ''}`}
                  aria-pressed={band === null}
                  onClick={() => filters.set('band', '')}
                >
                  <span>Todas</span>
                  <b>{nf(pool.length)}</b>
                </button>
                {bandTiles.map((b) => {
                  const active = band === b;
                  const n = bandCount(b);
                  const label = PREVENTIVE_RANGE_BAND_LABELS[b];
                  return (
                    // A dica da situação abre no hover e no foco do filtro, no lugar do title.
                    <RangeBandTip key={b} band={b} note={active ? 'Clique de novo para ver todas.' : 'Clique para ver só esta situação.'}>
                      <button
                        type="button"
                        className={`tp-segmented__item${active ? ' is-active' : ''}${n === 0 ? ' is-zero' : ''}`}
                        aria-pressed={active}
                        // Tocar de novo na situação ligada volta para todas.
                        onClick={() => filters.set('band', active ? '' : label)}
                      >
                        <i className="fx-dot" style={{ '--sit-bg': BAND_DOT[b] } as CSSProperties} aria-hidden />
                        <span>{label}</span>
                        <b>{nf(n)}</b>
                      </button>
                    </RangeBandTip>
                  );
                })}
              </span>
              {filtering && (
                <ActiveFilters
                  on
                  shown={shown.length}
                  total={items.length}
                  unit={items.length === 1 ? 'carro' : 'carros'}
                  onClear={filters.clear}
                  className="tp-muted pjoin-filters__count"
                />
              )}
            </div>
          </div>
        )}
        {shown.length === 0 ? (
          <EmptyState title="Nenhum carro com esses filtros" hint="Mude a busca ou limpe os filtros acima." />
        ) : (
        <div className="queue-cards">
          {shown.map((r) => {
            const into = orderOf(r);
            const q = byOrder.get(into.id);
            const pg = r.progress;
            const info = [r.vehicleModel, VEHICLE_TECHNOLOGY_LABELS[r.technology]].filter(Boolean).join(' · ');
            const order = <Link to={`/os/${into.id}`}>{into.code}</Link>;
            const over = r.band === 'overdue';
            return (
              <article key={r.vehicleId} className="tp-card queue-card pjoin">
                {/* O carro como no Quadro de OS: a figura do ônibus pela classe, tecnologia e estado. */}
                <header className="pjoin__vehicle">
                  <span className="wob-card__render">
                    <BusRender
                      vehicleClass={r.vehicleClass as VehicleClass | null}
                      technology={r.technology}
                      status={r.vehicleStatus ?? undefined}
                      code={r.vehicleCode}
                      prefix={r.ccoPrefix}
                      width={96}
                      title={`Carro ${r.ccoPrefix ?? carLabel(r.vehicleCode)}`}
                    />
                  </span>
                  <div className="queue-card__car">
                    <strong><CarCode code={r.vehicleCode} prefix={r.ccoPrefix} /></strong>
                    {info && <span className="tp-muted">{info}</span>}
                  </div>
                  <RangeBandBadge band={r.band} align="end" />
                </header>

                <p className="pjoin__where">
                  {q?.status === 'IN_SERVICE' ? <>Em atendimento · {order}</> : q ? <>Na fila da garagem · {q.position}º · {order}</> : <>{order} em aberto</>}
                </p>

                <div className="pjoin__pkg">
                  <strong>{r.packageName}</strong>
                  <span className="tp-muted">aos {formatNumber(r.triggerKm)} km</span>
                </div>

                {/* Régua da tolerância: do começo ao limite, com o km da preventiva marcado e o carro como ponto. */}
                <div
                  className={`pjoin__ruler is-${r.band}`}
                  style={{ '--pj-car': `${at(r.kmNow, r)}%`, '--pj-due': `${at(r.triggerKm, r)}%` } as CSSProperties}
                  role="img"
                  aria-label={`Tolerância de ${formatNumber(r.lowerKm)} a ${formatNumber(r.upperKm)} km; carro com ${formatNumber(r.kmNow)} km`}
                >
                  <i className="pjoin__fill" />
                  <i className="pjoin__due" />
                  <i className="pjoin__car" />
                </div>
                <div className="pjoin__scale">
                  <span>{formatNumber(r.lowerKm)}</span>
                  <span className={over ? 'pjoin__gap is-over' : 'pjoin__gap'}>{gapText(r)}</span>
                  <span>limite {formatNumber(r.upperKm)}</span>
                </div>

                {pg ? (
                  // Preventiva já encaixada: o que foi feito e o que falta.
                  <div className="pjoin__progress">
                    <p className="pjoin__pgline">
                      <span>
                        <b>
                          {pg.done} de {pg.total} {pg.total === 1 ? 'serviço concluído' : 'serviços concluídos'}
                        </b>
                        {pg.running > 0 && <span className="tp-muted"> · {pg.running} em execução</span>}
                      </span>
                      <span className="pjoin__pgpct">{pg.total ? Math.round((pg.done / pg.total) * 100) : 0}%</span>
                    </p>
                    <div
                      className="pjoin__pgbar"
                      role="img"
                      title={progressTip(pg)}
                      aria-label={`Serviços: ${progressTip(pg)}`}
                    >
                      <i style={{ width: `${pg.total ? (pg.done / pg.total) * 100 : 0}%` }} />
                      <i className="is-run" style={{ width: `${pg.total ? (pg.running / pg.total) * 100 : 0}%` }} />
                    </div>
                    {pg.pending.length > 0 ? (
                      <details className="tp-disclosure pjoin__pending">
                        <summary>
                          {pg.pending.length === 1 ? 'Falta 1 serviço' : `Faltam ${pg.pending.length} serviços`}
                        </summary>
                        <ul>
                          {pg.pending.map((t) => (
                            <li key={t.code}>
                              <b>{t.code}</b> {t.description}
                              {t.running && <span className="pjoin__running"> · em execução</span>}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </div>
                ) : (
                  <p className="pjoin__cost">
                    <StepsTip packageId={r.packageId} scheduleId={r.schedule?.id} tasks={r.scope.tasks} minutes={r.scope.minutes} suffix=" a mais na previsão" />
                  </p>
                )}

                {canAct && !pg && (
                  <footer className="queue-card__actions">
                    <JoinPreventiveButton r={r} urgent={r.vehicleId === urgentId} onClick={() => ask(r)} />
                  </footer>
                )}
              </article>
            );
          })}
        </div>
        )}
        </>
      )}
      {modal}
    </CollapsibleCard>
  );
}
