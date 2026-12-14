import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { MkbfImpact } from '@app/shared';
import { api } from '@/lib/api-client';
import { Drawer } from '@/components/ui/drawer';
import { Pager } from '@/components/ui/pager';
import { RefreshVeil } from '@/components/ui/refresh-veil';
import { BrandLoader } from '@/components/brand/brand-loader';
import { FilterEmpty, FilterRow, FilterTools } from '@/components/ui/table-filters';
import { CarCode, useCarInfo, useCarLabel } from '@/components/ui/car-code';
import { useTableFilters } from '@/lib/table-filters';
import { usePager } from '@/lib/pager';
import { useUiState } from '@/features/auth/use-ui-pref';
import { formatNumber } from '@/lib/format';
import type { CompareDaySide } from './availability-cars';

const fmtFullDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** O ponto clicado como texto: o dia ("12/11/2026") ou o mês ("novembro de 2026"). */
function pointText(from: string, to: string): string {
  if (from === to) return fmtFullDay(from);
  return `${MONTHS[Number(from.slice(5, 7)) - 1]} de ${from.slice(0, 4)}`;
}

/**
 * As quebras de um dia (ou mês) do modo Comparar dos cartões de MKBF e Quebras: uma aba por lado,
 * cada uma com os carros que quebraram no lado e os defeitos. É a mesma conta do cartão (quebras =
 * retornos não programados), aberta por carro; o rodapé leva aos eventos do ponto.
 */
export function CompareBreakdownsDrawer({
  from,
  to,
  sides,
  title,
  onClose,
}: {
  from: string;
  to: string;
  sides: [CompareDaySide, CompareDaySide];
  /** O nome do cartão ("MKBF", "Quebras"), no alto do painel. */
  title: string;
  onClose: () => void;
}) {
  const [sideAt, setSideAt] = useUiState<number>('dash.compareBreakdowns.side', 0);
  const side = sideAt === 1 ? 1 : 0;
  const sideQuery = (gq: string) => ({
    queryKey: ['dashboard', 'impact', 'mkbf', from, to, gq],
    queryFn: () => api.get<MkbfImpact>(`/dashboard/mkbf-impact?from=${from}&to=${to}${gq}`),
    placeholderData: keepPreviousData,
  });
  const qa = useQuery(sideQuery(sides[0].gq));
  const qb = useQuery(sideQuery(sides[1].gq));
  const query = side === 1 ? qb : qa;
  const d = query.data;
  // A API recua para o último dia com dado quando o ponto não tem: aqui isso seria outro dia.
  const empty = !d || d.fellBack;
  const all = empty ? [] : [...d.cars].filter((c) => c.breakdowns > 0).sort((a, b) => b.breakdowns - a.breakdowns || a.code.localeCompare(b.code, 'pt-BR', { numeric: true }));
  const carLabel = useCarLabel();
  const carInfo = useCarInfo();
  const filters = useTableFilters('dash.compareBreakdowns', all, [
    { key: 'car', kind: 'text', label: 'carro', get: (r) => `${r.code} ${carLabel(r.code)} ${r.plate ?? ''}`, placeholder: 'Prefixo, placa' },
    { key: 'breakdowns', kind: 'number', label: 'quebras', get: (r) => r.breakdowns, placeholder: '>1' },
    { key: 'defects', kind: 'text', label: 'defeito', get: (r) => r.defects.map((x) => x.label).join(' ') },
  ]);
  const rows = [...filters.rows];
  const pager = usePager('dash.compareBreakdowns', rows.length, `${filters.resetKey}|${from}|${to}|${side}`);
  const count = (x: MkbfImpact | undefined) => (x && !x.fellBack ? x.breakdowns : null);
  const cars = (x: MkbfImpact) => x.cars.filter((c) => c.breakdowns > 0).length;

  return (
    <Drawer
      open
      wide
      onClose={onClose}
      eyebrow={`${title} · ${pointText(from, to)}`}
      title={`Quebras · ${sides[0].label} × ${sides[1].label}`}
      description="Os carros que quebraram em cada lado, com os defeitos. A mesma conta do cartão: quebra é o retorno não programado."
      footer={
        <Link to={`/eventos?de=${from}&ate=${to}`} className="tp-btn tp-btn--ghost tp-btn--sm">
          Ver os eventos {from === to ? 'do dia' : 'do mês'}
        </Link>
      }
    >
      <div className="tp-stack">
        <span className="tp-segmented avc__sides" role="tablist" aria-label="Lado da comparação">
          {sides.map((s, i) => {
            const n = count(i === 0 ? qa.data : qb.data);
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
                {n !== null && <b className="avc__side-value">{formatNumber(n)}</b>}
              </button>
            );
          })}
        </span>
        {!d ? (
          <div className="chart-loading avc__loading">
            <BrandLoader size={34} label="Carregando" />
          </div>
        ) : (
          <RefreshVeil active={query.isPlaceholderData} delay={0}>
            <div className="tp-stack">
              <div className="cmpd__head">
                {empty ? (
                  <span className="tp-muted">Sem dados para este período.</span>
                ) : (
                  <>
                    <b>
                      {formatNumber(d.breakdowns)} {d.breakdowns === 1 ? 'quebra' : 'quebras'} em {formatNumber(cars(d))} {cars(d) === 1 ? 'carro' : 'carros'}
                    </b>
                    <span className="tp-muted">{formatNumber(d.km)} km rodados</span>
                  </>
                )}
                <FilterTools filters={filters} />
              </div>
              <div className="tp-table-wrap">
                <table className="tp-table dtc__table tp-table--filters">
                  <colgroup>
                    <col className="cmpd__col--car" />
                    <col className="cmpd__col--count" />
                    <col />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>Carro</th>
                      <th className="is-num">Quebras</th>
                      <th>Defeitos</th>
                    </tr>
                    <FilterRow filters={filters} />
                  </thead>
                  <tbody>
                    <FilterEmpty filters={filters} colSpan={3}>Nenhum carro com esses filtros.</FilterEmpty>
                    {pager.slice(rows).map((r) => (
                      <tr key={r.vehicleId}>
                        <td>
                          <Link to={`/frota/${r.vehicleId}`} className="dtc__car">
                            <b><CarCode code={r.code} /></b>
                            <span className="tp-muted">{carInfo(r.code)}</span>
                          </Link>
                        </td>
                        <td className="is-num"><b>{formatNumber(r.breakdowns)}</b></td>
                        <td className="cmpd__defects">{r.defects.length ? r.defects.map((x) => (x.count > 1 ? `${x.label} (${x.count}×)` : x.label)).join(' · ') : 'Defeito não informado'}</td>
                      </tr>
                    ))}
                    {all.length === 0 && !filters.active && !empty && (
                      <tr>
                        <td colSpan={3} className="tp-muted">Nenhuma quebra neste lado.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
                <Pager pager={pager} label="carros" />
              </div>
            </div>
          </RefreshVeil>
        )}
      </div>
    </Drawer>
  );
}
