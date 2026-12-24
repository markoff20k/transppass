import { ArrowDown, ArrowUp } from 'lucide-react';
import { Link } from 'react-router-dom';
import { DOWNTIME_CAUSE_LABELS, type DashboardDowntime, type DowntimeCause } from '@app/shared';
import { Drawer } from '@/components/ui/drawer';
import { Pager } from '@/components/ui/pager';
import { usePager } from '@/lib/pager';
import { useUiState } from '@/features/auth/use-ui-pref';
import { formatNumber } from '@/lib/format';
import { formatHm } from '@/lib/figures';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';

/** Tempo parado como em todo o Dashboard: "55h36"; abaixo de uma hora, "40 min". Recebe minutos. */
export function formatHours(minutes: number): string {
  return formatHm(minutes);
}

/** As horas da célula como número (uma casa), para o filtro de número: ">2" acha quem parou mais de 2 horas. */
const shownHours = (minutes: number) => Math.round(minutes / 6) / 10;

/** As três causas que mais pesaram no carro, da maior para a menor: o que a coluna de causas mostra. */
function topCauses(byCause: DashboardDowntime['cars'][number]['byCause']): [DowntimeCause, number][] {
  return (Object.entries(byCause) as [DowntimeCause, number][])
    .filter(([, m]) => m > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
}

/**
 * Item 4 do cliente — o detalhamento do tempo parado: os carros que pararam no
 * período, com as horas de cada um. O filtro por causa mostra só os carros que
 * pararam naquela etapa, com as horas dela; a média do rodapé usa o mesmo
 * denominador do cartão (carros distintos que pararam).
 */
export function DowntimeCarsDrawer({
  data,
  cause,
  onCause,
  onClose,
  rangeText,
}: {
  data: DashboardDowntime;
  cause: DowntimeCause | null;
  onCause: (cause: DowntimeCause | null) => void;
  onClose: () => void;
  rangeText: string;
}) {
  const [sortBy, setSortBy] = useUiState<'hours' | 'car'>('dash.downtimeCars.sort', 'hours');
  const causeRows = data.cars
    .map((c) => ({ ...c, shown: cause ? (c.byCause[cause] ?? 0) : c.minutes }))
    .filter((c) => c.shown > 0);
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  // Filtros por coluna em cima dos carros da causa escolhida; o resumo acima da tabela segue contando todos eles.
  const filters = useTableFilters('dash.downtimeCars', causeRows, [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.code} ${carLabel(r.code)} ${r.plate}`, placeholder: 'Prefixo, placa' },
    { key: 'workOrders', kind: 'number', label: 'OS no período', get: (r) => r.workOrders },
    { key: 'causes', kind: 'text', label: 'causa', get: (r) => topCauses(r.byCause).map(([c, m]) => `${DOWNTIME_CAUSE_LABELS[c]} ${formatHours(m)}`).join(' '), placeholder: 'Causa' },
    { key: 'hours', kind: 'number', label: 'horas paradas', get: (r) => shownHours(r.shown), placeholder: '>2' },
  ], { car: (r) => r.code });
  const rows = [...filters.rows].sort((a, b) => (sortBy === 'car' ? carLabel(a.code).localeCompare(carLabel(b.code), 'pt-BR', { numeric: true }) : b.shown - a.shown));
  const pager = usePager('dash.downtimeCars', rows.length, `${filters.resetKey}|${cause ?? ''}|${data.from}|${data.to}|${sortBy}`);
  const total = causeRows.reduce((s, r) => s + r.shown, 0);
  const avg = causeRows.length ? total / causeRows.length : 0;
  const max = causeRows.reduce((m, r) => Math.max(m, r.shown), 0);
  const causes = data.perCause.filter((p) => p.vehicles > 0);

  return (
    <Drawer
      open
      wide
      onClose={onClose}
      eyebrow={`Tempo parado · ${rangeText}`}
      title="Horas paradas por carro"
      description="Carros com OS que ficaram parados no período. A média divide as horas pelos carros distintos que pararam."
    >
      <div className="tp-stack">
        <div className="dtc__summary">
          <div>
            <span className="tp-kpi__label">Média por carro</span>
            <strong>{formatHours(avg)}</strong>
          </div>
          <div>
            <span className="tp-kpi__label">Carros parados</span>
            <strong>{formatNumber(causeRows.length)}</strong>
          </div>
          <div>
            <span className="tp-kpi__label">{cause ? `Horas em ${DOWNTIME_CAUSE_LABELS[cause].toLowerCase()}` : 'Horas paradas'}</span>
            <strong>{formatHours(total)}</strong>
          </div>
        </div>

        <div className="dtc__filters">
          <span className="tp-segmented tp-segmented--sm dtc__seg" role="radiogroup" aria-label="Filtrar por causa">
            <button type="button" role="radio" aria-checked={cause === null} className={`tp-segmented__item${cause === null ? ' is-active' : ''}`} onClick={() => onCause(null)}>
              Todas as causas <b className="dtc__n">{data.vehicleCount}</b>
            </button>
            {causes.map((p) => (
              <button
                key={p.cause}
                type="button"
                role="radio"
                aria-checked={cause === p.cause}
                className={`tp-segmented__item${cause === p.cause ? ' is-active' : ''}`}
                onClick={() => onCause(p.cause)}
              >
                <i className={`tp-swatch cause-${p.cause.toLowerCase()}`} />
                {DOWNTIME_CAUSE_LABELS[p.cause]} <b className="dtc__n">{p.vehicles}</b>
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
                <th className="is-num">OS no período</th>
                <th>{cause ? 'Causas do carro' : 'Onde parou mais'}</th>
                <th className="is-num">
                  <button type="button" className={`dtc__sort${sortBy === 'hours' ? ' is-active' : ''}`} onClick={() => setSortBy('hours')} aria-pressed={sortBy === 'hours'}>
                    Horas paradas {sortBy === 'hours' && <ArrowDown size={12} aria-hidden />}
                  </button>
                </th>
              </tr>
              <FilterRow filters={filters} />
            </thead>
            <tbody>
              <FilterEmpty filters={filters} colSpan={4}>Nenhum carro com esses filtros.</FilterEmpty>
              {pager.slice(rows).map((r) => {
                const top = topCauses(r.byCause);
                return (
                  <tr key={r.vehicleId}>
                    <td>
                      <Link to={`/frota/${r.vehicleId}`} className="dtc__car">
                        <b><CarCode code={r.code} /></b>
                        <span className="tp-muted">{carInfo(r.code)}</span>
                      </Link>
                    </td>
                    <td className="is-num">{r.workOrders}</td>
                    <td>
                      <span className="dtc__causes">
                        {top.map(([c, m]) => (
                          <span key={c} className={c === cause ? 'is-current' : undefined}>
                            <i className={`tp-swatch cause-${c.toLowerCase()}`} />
                            {DOWNTIME_CAUSE_LABELS[c]} {formatHours(m)}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td className="is-num">
                      <span className="dtc__hours">
                        <span className="dtc__bar" aria-hidden>
                          <i style={{ width: `${max ? Math.max(2, (r.shown / max) * 100) : 0}%` }} />
                        </span>
                        <b>{formatHours(r.shown)}</b>
                      </span>
                    </td>
                  </tr>
                );
              })}
              {causeRows.length === 0 && !filters.active && (
                <tr>
                  <td colSpan={4} className="tp-muted">Nenhum carro parado nesta causa no período.</td>
                </tr>
              )}
            </tbody>
          </table>
          <Pager pager={pager} label="carros" />
        </div>
      </div>
    </Drawer>
  );
}
