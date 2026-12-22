import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { BoardDayDetail } from '@app/shared';
import { api } from '@/lib/api-client';
import { formatNumber } from '@/lib/format';
import { Drawer } from '@/components/ui/drawer';
import { BrandLoader } from '@/components/brand/brand-loader';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { useTableFilters } from '@/lib/table-filters';
import { CarCode, useCarLabel } from '@/components/ui/car-code';
import { Kpi, KpiRow, type KpiGauge } from '@/components/ui/kpi-console';

const WEEKDAYS_PT = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

/** Um dia do quadro aberto: a frota coberta, as quebras com carro e linha, e as linhas que perderam viagem. */
export function BoardDayDrawer({ date, onClose }: { date: string | null; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['metrics', 'board', 'day', date],
    queryFn: () => api.get<BoardDayDetail>(`/metrics/board/day?date=${date}`),
    enabled: Boolean(date),
    staleTime: 5 * 60_000,
  });
  const d = q.data;
  const label = date ? `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}` : '';
  const weekday = date ? WEEKDAYS_PT[new Date(`${date}T12:00:00`).getDay()] : '';
  const pct = (v: number | null) => (v === null ? null : v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
  // A leitura do cumprimento de frota: o essencial e o complemento, que entra quando a peça tem largura.
  const fleetText = (f: BoardDayDetail['fleet']): [string, string] =>
    f.note === 'incomplete-sheet'
      ? ['planilha incompleta', `: ${f.vehicles} de ${f.scheduled} carros escalados com km em linha`]
      : f.note === 'no-reference'
        ? ['tabela especial, sem dia comparável', ` · ${f.covered} tabelas, ${f.vehicles} carros`]
        : [`${f.covered} de ${f.programmed ?? '—'} tabelas`, ` · ${f.vehicles} carros em operação`];
  // O anel só entra quando o percentual cabe na escala de 0 a 100: o arco é o próprio número exibido.
  const ring = (v: number | null): KpiGauge | undefined => (v !== null && v >= 0 && v <= 100 ? { value: v, total: 100 } : undefined);
  const hour = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

  const carLabel = useCarLabel();
  // Filtros por coluna das duas tabelas, salvos na conta: os números do topo contam o dia inteiro.
  const failureFilters = useTableFilters('indicadores.dia.quebras', d?.failures ?? [], [
    { key: 'hour', kind: 'text', label: 'hora', get: (f) => hour(f.reportedAt), placeholder: 'hh:mm' },
    { key: 'vehicle', kind: 'text', label: 'carro', get: (f) => `${f.vehicleCode} ${carLabel(f.vehicleCode)}`, placeholder: 'Prefixo' },
    { key: 'line', kind: 'text', label: 'linha', get: (f) => f.line, placeholder: 'Linha' },
    { key: 'ficha', kind: 'select', label: 'ficha', get: (f) => f.fichaKind, all: 'Todas' },
    { key: 'defect', kind: 'text', label: 'defeito', get: (f) => f.defect },
  ], { car: (f) => f.vehicleCode });
  const lostLines = (d?.trips ?? []).filter((t) => t.lost > 0);
  const tripFilters = useTableFilters('indicadores.dia.linhas', lostLines, [
    { key: 'line', kind: 'text', label: 'linha', get: (t) => t.line, placeholder: 'Linha' },
    { key: 'planned', kind: 'number', label: 'viagens programadas', get: (t) => t.planned },
    { key: 'lost', kind: 'number', label: 'viagens perdidas', get: (t) => t.lost },
    { key: 'pct', kind: 'number', label: 'percentual cumprido', get: (t) => t.pct },
  ]);

  return (
    <Drawer open={Boolean(date)} onClose={onClose} eyebrow="Acompanhamento diário" title={label} description={d?.holiday ? `${weekday} · ${d.holiday}` : weekday} wide>
      {q.isPending || !d ? (
        <BrandLoader size={40} label="Abrindo o dia" />
      ) : (
        <div className="dayd">
          <KpiRow label="Indicadores do dia">
            <Kpi
              name="Cumprimento de frota"
              value={pct(d.fleet.pct)}
              unit="%"
              gauge={ring(d.fleet.pct)}
              reading={d.fleet.pct === null ? fleetText(d.fleet).join('') : fleetText(d.fleet)[0]}
              readingExtra={fleetText(d.fleet)[1]}
            />
            <Kpi name="Quebras" value={d.failures.length} reading="fichas A/S/T do dia" />
            <Kpi
              name="Viagens"
              value={pct(d.tripsTotal.pct)}
              unit="%"
              gauge={ring(d.tripsTotal.pct)}
              // A leitura diz a mesma fração do anel (cumpridas de programadas); as perdidas são o complemento.
              reading={`${formatNumber(d.tripsTotal.planned - d.tripsTotal.lost)} de ${formatNumber(d.tripsTotal.planned)} cumpridas`}
              readingExtra={` · ${formatNumber(d.tripsTotal.lost)} perdidas`}
            />
          </KpiRow>

          <section className="dayd__section">
            <div className="tp-card__head">
              <h4>Quebras do dia</h4>
              <FilterTools filters={failureFilters} />
            </div>
            {d.failures.length === 0 ? (
              <p className="tp-muted">Nenhuma ficha A/S/T registrada.</p>
            ) : (
              <div className="tp-table-wrap">
                <table className="tp-table tp-table--compact tp-table--filters">
                  <thead>
                    <tr><th>Hora</th><th>Carro</th><th>Linha</th><th>Ficha</th><th>Defeito</th></tr>
                    <FilterRow filters={failureFilters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={failureFilters} colSpan={5}>Nenhuma quebra com esses filtros.</FilterEmpty>
                    {failureFilters.rows.map((f) => (
                      <tr key={f.id}>
                        <td className="tp-mono">{hour(f.reportedAt)}</td>
                        <td><Link to={`/frota/${f.vehicleId}`} className="tp-kpi__link"><CarCode code={f.vehicleCode} /></Link></td>
                        <td>{f.line ?? '—'}</td>
                        <td><span className="tp-badge">{f.fichaKind ?? '—'}</span></td>
                        <td className="tp-muted">{f.defect ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="dayd__section">
            <div className="tp-card__head">
              <h4>Linhas que perderam viagem</h4>
              <FilterTools filters={tripFilters} />
            </div>
            {lostLines.length === 0 ? (
              <p className="tp-muted">Nenhuma viagem perdida registrada na planilha.</p>
            ) : (
              <div className="tp-table-wrap">
                <table className="tp-table tp-table--compact tp-table--filters">
                  <thead>
                    <tr><th>Linha</th><th className="is-num">Programadas</th><th className="is-num">Perdidas</th><th className="is-num">Cumpridas</th></tr>
                    <FilterRow filters={tripFilters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={tripFilters} colSpan={4}>Nenhuma linha com esses filtros.</FilterEmpty>
                    {/* As 15 que mais perderam, entre as que passam nos filtros. */}
                    {tripFilters.rows.slice(0, 15).map((t) => (
                      <tr key={t.line}>
                        <td className="is-strong">{t.line}</td>
                        <td className="is-num">{formatNumber(t.planned)}</td>
                        <td className="is-num is-strong">{formatNumber(t.lost)}</td>
                        <td className="is-num">{pct(t.pct)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
