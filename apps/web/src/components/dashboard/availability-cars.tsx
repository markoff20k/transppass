import { useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from 'lucide-react';
import { AVAILABILITY_CAR_STATES, type AvailabilityCarState, type AvailabilityCars } from '@app/shared';
import { api } from '@/lib/api-client';
import { Drawer } from '@/components/ui/drawer';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { BrandLoader } from '@/components/brand/brand-loader';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { usePager } from '@/lib/pager';
import { useUiState } from '@/features/auth/use-ui-pref';
import { formatNumber } from '@/lib/format';
import { shiftDays } from '@/lib/period';
import { useI18n } from '@/i18n/i18n.context';
import { formatHours } from './downtime-cars';
import { formatDayLoss } from '@/lib/availability-day';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';

const STATE_LABELS: Record<AvailabilityCarState, string> = {
  RETAINED: 'Retido na saída',
  PARTIAL: 'Parou no dia',
  PLANNED: 'Preventiva',
  IDLE: 'Reserva',
  IMMOBILIZED: 'Imobilizado',
};

const STATE_TONES: Record<AvailabilityCarState, string> = {
  // Carro parado é âmbar (vermelho é só o crítico: segurança, retrabalho, reprovação).
  RETAINED: 'tp-badge--warning',
  PARTIAL: 'tp-badge--warning',
  // Parada em preventiva: sai das horas exigidas, não é perda. Espera, cinza.
  PLANNED: '',
  IDLE: '',
  IMMOBILIZED: '',
};

const fmtDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtFullDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** O que explica a situação do carro no dia: a hora da quebra ou desde quando não roda. */
function carDetail(r: AvailabilityCars['cars'][number]): { main: string; note: string } {
  const byOrder = r.byWorkOrder ? ['OS no sistema'] : [];
  if (r.state === 'PARTIAL') return { main: r.fichaTime ? `quebra às ${r.fichaTime}` : 'rodou no dia', note: byOrder.join('') };
  const stopped = r.stoppedDays !== null && r.stoppedDays > 0 ? [`${r.stoppedDays} ${r.stoppedDays === 1 ? 'dia parado' : 'dias parado'}`] : [];
  const note = [...stopped, ...byOrder].join(' · ');
  if (r.lastRun) return { main: `rodou até ${fmtDay(r.lastRun)}`, note };
  // Sem data de última rodagem: o que houver para dizer sobe para a linha principal; o travessão só quando não há nada.
  return { main: note || '—', note: '' };
}

/** As horas como a célula mostra (uma casa abaixo de 10 h): o filtro de número compara com o que está na tela. */
const shownHours = (minutes: number) => (minutes < 600 ? Math.round(minutes / 6) / 10 : Math.round(minutes / 60));

/** Percentual com uma casa: a diferença entre um dia e outro está depois da vírgula. */

export function formatRate(rate: number | null): string {
  if (rate === null) return '—';
  return `${(rate * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
}

/**
 * Linha dos cartões de disponibilidade: o que acompanha o número e o botão
 * que abre os carros do dia, para a oficina conferir a conta carro a carro.
 * Fica acima do gráfico (`ind-card__foot--top`): embaixo dele não sobra nada
 * que desalinhe o eixo X do gráfico dos cartões vizinhos.
 */
export function AvailabilityCarsFoot({ day, children }: { day: string; children?: ReactNode }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="ind-card__foot ind-card__foot--top">
        {children ?? <span className="tp-muted">{t.dash.widgets.availEstimated}</span>}
        <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => setOpen(true)}>
          {t.dash.downtimeSeeCars}
        </button>
      </div>
      {open && <AvailabilityCarsDrawer day={day} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Um lado do modo Comparar (Diesel × Elétrico, E8 × AR9): o nome, a cor e o recorte (`&lots=E8`). */
export interface CompareDaySide {
  label: string;
  color: string;
  gq: string;
}

/**
 * Os carros por trás da disponibilidade de um dia: retidos na saída, os que
 * pararam com o dia em andamento, a reserva (não derruba o número) e os
 * imobilizados (fora da frota em operação). As setas e a data andam pelos
 * dias com dado; o filtro e a ordem ficam salvos na conta. No modo Comparar
 * (`sides`), uma aba por lado, cada uma com os carros e o número do seu lado.
 */
export function AvailabilityCarsDrawer({ day: initialDay, sides, onClose }: { day: string; sides?: [CompareDaySide, CompareDaySide]; onClose: () => void }) {
  const [picked, setPicked] = useState(initialDay);
  const [filter, setFilter] = useUiState<AvailabilityCarState | 'ALL'>('dash.availabilityCars.filter', 'ALL');
  const [sortBy, setSortBy] = useUiState<'hours' | 'car'>('dash.availabilityCars.sort', 'hours');
  const [sideAt, setSideAt] = useUiState<number>('dash.availabilityCars.compareSide', 0);
  const side = sides ? (sideAt === 1 ? 1 : 0) : 0;
  const sideQuery = (gq: string, enabled: boolean) => ({
    queryKey: ['dashboard', 'availability-cars', picked, gq],
    queryFn: () => api.get<AvailabilityCars>(`/dashboard/availability-cars?day=${picked}${gq}`),
    placeholderData: keepPreviousData,
    enabled,
  });
  const qa = useQuery(sideQuery(sides?.[0].gq ?? '', true));
  const qb = useQuery(sideQuery(sides?.[1].gq ?? '', !!sides));
  const query = side === 1 ? qb : qa;
  const d = query.data;
  const day = d?.day ?? null;
  const counts = Object.fromEntries(AVAILABILITY_CAR_STATES.map((s) => [s, 0])) as Record<AvailabilityCarState, number>;
  for (const c of d?.cars ?? []) counts[c.state] += 1;
  // A API já manda na ordem de quem mais pesa no número: retidos, parados no dia, preventiva, reserva e imobilizados.
  const chipRows = (d?.cars ?? []).filter((c) => filter === 'ALL' || c.state === filter);
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  // Filtros por coluna em cima do que a situação escolhida deixou passar; depois a ordem e a página.
  // No modo Comparar o lado já é o recorte: sem o filtro de grupo da frota, que só confundiria.
  const filters = useTableFilters('dash.availabilityCars', chipRows, [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.code} ${carLabel(r.code)} ${r.plate}`, placeholder: 'Prefixo, placa' },
    { key: 'state', kind: 'select', label: 'situação', get: (r) => STATE_LABELS[r.state], options: AVAILABILITY_CAR_STATES.map((s) => STATE_LABELS[s]), all: 'Todas' },
    { key: 'detail', kind: 'text', label: 'detalhe', get: (r) => Object.values(carDetail(r)).join(' ') },
    { key: 'hours', kind: 'number', label: 'horas indisponíveis', get: (r) => (r.state === 'RETAINED' || r.state === 'PARTIAL' ? shownHours(r.minutes) : null), placeholder: '>2' },
  ], sides ? {} : { car: (r) => r.code });
  const rows = [...filters.rows].sort((a, b) => (sortBy === 'car' ? carLabel(a.code).localeCompare(carLabel(b.code), 'pt-BR', { numeric: true }) : 0));
  const pager = usePager('dash.availabilityCars', rows.length, `${filters.resetKey}|${day ?? ''}|${filter}|${sortBy}|${side}`);
  const go = (iso: string) => {
    if (!d?.firstDay || !d.lastDay || iso < d.firstDay || iso > d.lastDay) return;
    setPicked(iso);
  };

  return (
    <Drawer
      open
      wide
      onClose={onClose}
      eyebrow={day ? `Disponibilidade · ${fmtFullDay(day)}` : 'Disponibilidade'}
      title={sides ? `Carros do dia · ${sides[0].label} × ${sides[1].label}` : 'Carros do dia'}
      description="Os carros por trás do número do dia, para a oficina conferir. A preventiva e a reserva não baixam a disponibilidade; o imobilizado fica fora da frota em operação."
    >
      {!d ? (
        <div className="chart-loading avc__loading">
          <BrandLoader size={34} label="Carregando" />
        </div>
      ) : !day ? (
        <p className="tp-table__empty">Ainda não há dia com dado de operação.</p>
      ) : (
        <RefreshVeil active={query.isPlaceholderData} delay={0}>
          <div className="tp-stack">
            {sides && (
              <span className="tp-segmented avc__sides" role="tablist" aria-label="Lado da comparação">
                {sides.map((s, i) => {
                  const sd = i === 0 ? qa.data : qb.data;
                  return (
                    <button
                      key={s.label}
                      type="button"
                      role="tab"
                      aria-selected={side === i}
                      className={`tp-segmented__item${side === i ? ' is-active' : ''}`}
                      style={{ '--cmp-color': s.color } as CSSProperties}
                      onClick={() => setSideAt(i)}
                    >
                      <i className="cmp__dot" aria-hidden />
                      {s.label}
                      {sd?.day && <b className="avc__side-value">{formatRate(sd.operational)}</b>}
                    </button>
                  );
                })}
              </span>
            )}
            <div className="avc__day">
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => go(shiftDays(day, -1))} disabled={!d.firstDay || day <= d.firstDay} aria-label="Dia anterior" title="Dia anterior">
                <ChevronLeft size={16} aria-hidden />
              </button>
              <input
                type="date"
                className="tp-input avc__date"
                value={day}
                min={d.firstDay ?? undefined}
                max={d.lastDay ?? undefined}
                onChange={(e) => e.target.value && go(e.target.value)}
                aria-label="Dia"
              />
              <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm" onClick={() => go(shiftDays(day, 1))} disabled={!d.lastDay || day >= d.lastDay} aria-label="Dia seguinte" title="Dia seguinte">
                <ChevronRight size={16} aria-hidden />
              </button>
              <span className="tp-muted avc__day-note">
                {d.fellBack
                  ? `Sem dado em ${fmtDay(d.requestedDay)}; mostrando ${fmtDay(day)}, o dia mais recente com dado.`
                  : d.fullOperation
                    ? 'Dia de operação cheia.'
                    : 'Dia de operação reduzida (fim de semana ou feriado).'}
              </span>
            </div>

            <div className="dtc__summary dtc__summary--4">
              <div>
                <span className="tp-kpi__label">Operacional</span>
                <strong>{formatRate(d.operational)}</strong>
              </div>
              <div>
                <span className="tp-kpi__label">Apta na saída</span>
                <strong>{formatRate(d.ready)}</strong>
              </div>
              <div>
                <span className="tp-kpi__label">Frota em operação</span>
                <strong>{formatNumber(d.fleet)}</strong>
              </div>
              <div title="Tempo real parado em preventiva no dia: sai das horas exigidas e não é perda">
                <span className="tp-kpi__label">Preventiva apurada</span>
                <strong>{formatHours(d.plannedMinutes)}</strong>
                {d.reserveMinutes > 0 && <span className="tp-muted avc__reserve">+ {formatHours(d.reserveMinutes)} pela média de 7 h/mês</span>}
              </div>
            </div>

            <div className="dtc__filters">
              <span className="tp-segmented tp-segmented--sm dtc__seg" role="radiogroup" aria-label="Filtrar por situação">
                <button type="button" role="radio" aria-checked={filter === 'ALL'} className={`tp-segmented__item${filter === 'ALL' ? ' is-active' : ''}`} onClick={() => setFilter('ALL')}>
                  Todos <b className="dtc__n">{d.cars.length}</b>
                </button>
                {AVAILABILITY_CAR_STATES.map((s) => (
                  <button key={s} type="button" role="radio" aria-checked={filter === s} className={`tp-segmented__item${filter === s ? ' is-active' : ''}`} onClick={() => setFilter(s)}>
                    {STATE_LABELS[s]} <b className="dtc__n">{counts[s]}</b>
                  </button>
                ))}
              </span>
              <FilterTools filters={filters} />
            </div>

            <div className="tp-table-wrap">
              <table className="tp-table dtc__table tp-table--filters">
                <thead>
                  <tr>
                    <th>
                      <button type="button" className={`dtc__sort${sortBy === 'car' ? ' is-active' : ''}`} onClick={() => setSortBy('car')} aria-pressed={sortBy === 'car'}>
                        Carro {sortBy === 'car' && <ArrowUp size={12} aria-hidden />}
                      </button>
                    </th>
                    <th>Situação</th>
                    <th>Detalhe</th>
                    <th className="is-num">
                      <button type="button" className={`dtc__sort${sortBy === 'hours' ? ' is-active' : ''}`} onClick={() => setSortBy('hours')} aria-pressed={sortBy === 'hours'}>
                        Indisponível no dia {sortBy === 'hours' && <ArrowDown size={12} aria-hidden />}
                      </button>
                    </th>
                  </tr>
                  <FilterRow filters={filters} />
                </thead>
                <tbody>
                  <FilterEmpty filters={filters} colSpan={4}>Nenhum carro com esses filtros.</FilterEmpty>
                  {pager.slice(rows).map((r) => {
                    const counted = r.state === 'RETAINED' || r.state === 'PARTIAL';
                    const detail = carDetail(r);
                    return (
                      <tr key={r.vehicleId}>
                        <td>
                          <Link to={`/frota/${r.vehicleId}`} className="dtc__car">
                            <b><CarCode code={r.code} /></b>
                            <span className="tp-muted">{carInfo(r.code)}</span>
                          </Link>
                        </td>
                        <td>
                          <span className={`tp-badge ${STATE_TONES[r.state]}`}>{STATE_LABELS[r.state]}</span>
                        </td>
                        <td>
                          <span className="avc__detail">
                            {detail.main}
                            {detail.note && <span className="tp-muted">{detail.note}</span>}
                          </span>
                        </td>
                        <td className="is-num">
                          {counted ? (
                            <span className="dtc__hours">
                              <span className="dtc__bar" aria-hidden>
                                <i style={{ width: `${r.baseMinutes ? Math.min(100, Math.max(2, (r.minutes / r.baseMinutes) * 100)) : 0}%` }} />
                              </span>
                              {/* Dia inteiro perdido (retido o dia todo): "1 dia", nunca as horas exigidas ("23h20"). */}
                              <b>{formatDayLoss(r)}</b>
                            </span>
                          ) : r.state === 'PLANNED' ? (
                            <span className="tp-muted">{formatHours(r.plannedMinutes)} de preventiva apuradas</span>
                          ) : (
                            <span className="tp-muted">não conta</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {chipRows.length === 0 && !filters.active && (
                    <tr>
                      <td colSpan={4} className="tp-muted">Nenhum carro nesta situação no dia.</td>
                    </tr>
                  )}
                </tbody>
              </table>
              <Pager pager={pager} label="carros" />
            </div>

            <dl className="avc__rules">
              <div>
                <dt>Retido na saída</dt>
                <dd>Não rodou no dia e tinha ficha ou OS aberta enquanto esteve parado, ou quebrou ou teve preventiva no último dia em que rodou e não voltou a rodar. Perde o dia inteiro: as horas exigidas do carro (24 h menos os descontos).</dd>
              </div>
              <div>
                <dt>Parou no dia</dt>
                <dd>Quebrou com o dia em andamento. Conta a partir da hora da ficha, pelo que deixou de rodar frente ao dia típico do carro (mínimo de 1 h, no máximo o que restava do dia).</dd>
              </div>
              <div>
                <dt>Preventiva</dt>
                <dd>Parado em preventiva: a hora real da OS preventiva ou, sem OS, até 7 h no dia parado com ficha de preventiva. Esse tempo sai das horas exigidas do carro e não baixa a disponibilidade; o resto do dia parado conta como perda. A média de 7 h por mês só entra no dia sem apuração.</dd>
              </div>
              <div>
                <dt>Reserva</dt>
                <dd>Não rodou e não tem ficha nem OS. Fica na frota e não baixa a disponibilidade.</dd>
              </div>
              <div>
                <dt>Imobilizado</dt>
                <dd>Mais de 30 dias sem rodar e sem ficha. Sai da frota em operação até voltar.</dd>
              </div>
            </dl>
          </div>
        </RefreshVeil>
      )}
    </Drawer>
  );
}
