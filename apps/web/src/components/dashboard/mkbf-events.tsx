import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { MkbfImpact } from '@app/shared';
import { api } from '@/lib/api-client';
import { BrandLoader } from '@/components/brand/brand-loader';
import { CarCode } from '@/components/ui/car-code';

/** Quantos carros a dica lista: os de mais quebras. A lista inteira abre no clique do ponto. */
const TOP = 5;

/** O mouse corre pelo gráfico: só busca o ponto em que ele parou. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return settled;
}

/** Dia (AAAA-MM-DD) ou mês (AAAA-MM) do ponto, como intervalo de datas. */
function rangeOf(key: string): { from: string; to: string } {
  if (key.length > 7) return { from: key, to: key };
  const [y, m] = key.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${key}-01`, to: `${key}-${String(last).padStart(2, '0')}` };
}

/**
 * As quebras do ponto dentro da dica do gráfico de MKBF, no mesmo desenho da disponibilidade:
 * quantas quebras em quantos carros e os carros que mais quebraram, com o defeito que mais se
 * repetiu em cada um. O resto abre no clique (Eventos do dia ou do mês).
 */
export function MkbfEvents({
  pointKey,
  pinned = false,
  onOpenAll,
}: {
  pointKey: string;
  /** Dica fixada pelo clique: cada carro abre a ficha dele e o rodapé abre os eventos do ponto. */
  pinned?: boolean;
  onOpenAll?: () => void;
}) {
  const settled = useSettled(pointKey, 140);
  const { from, to } = rangeOf(pointKey);
  const query = useQuery({
    queryKey: ['dashboard', 'impact', 'mkbf', from, to],
    queryFn: () => api.get<MkbfImpact>(`/dashboard/mkbf-impact?from=${from}&to=${to}`),
    staleTime: 60_000,
    enabled: settled === pointKey,
  });
  const d = query.data;
  if (!d) {
    return (
      <div className="ave ave--loading">
        <BrandLoader size={22} label="Carregando as quebras" />
      </div>
    );
  }
  // A API cai para o último dia com dado quando o pedido não tem: aqui isso seria outro dia.
  if (d.fellBack || d.cars.length === 0) {
    return (
      <div className="ave">
        <span className="tp-muted">{d.fellBack ? 'Sem dados para este período.' : 'Nenhuma quebra neste período.'}</span>
      </div>
    );
  }
  const cars = [...d.cars].filter((c) => c.breakdowns > 0).sort((a, b) => b.breakdowns - a.breakdowns || (b.loss ?? 0) - (a.loss ?? 0));
  // O que mais quebrou: os defeitos somados entre os carros (cada carro traz os seus, com a contagem).
  const byDefect = new Map<string, number>();
  for (const c of cars) for (const x of c.defects) byDefect.set(x.label, (byDefect.get(x.label) ?? 0) + x.count);
  const defects = [...byDefect.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR')).slice(0, TOP);
  const mostDefect = defects[0]?.[1] ?? 1;
  // Carro com mais de uma quebra no ponto é o que pede atenção; quem quebrou uma vez fica na contagem.
  const repeated = cars.filter((c) => c.breakdowns > 1).slice(0, 3);

  return (
    <div className="ave ave--mkbf">
      <div className="ave__head">
        <b>
          {d.breakdowns} {d.breakdowns === 1 ? 'quebra' : 'quebras'} em {cars.length} {cars.length === 1 ? 'carro' : 'carros'}
        </b>
      </div>
      {defects.length > 0 && (
        <>
          <span className="ave__title">O que mais quebrou</span>
          <ul className="ave__top ave__top--defect">
            {defects.map(([label, count]) => (
              <li key={label}>
                <span className="ave__what" title={label}>
                  {label}
                </span>
                <span className="ave__bar" aria-hidden>
                  <i className="ave__seg--mkbf" style={{ width: `${Math.max(8, (count / mostDefect) * 100)}%` }} />
                </span>
                <b>{count}</b>
              </li>
            ))}
          </ul>
        </>
      )}
      {repeated.length > 0 && (
        <>
          <span className="ave__title">Quebraram mais de uma vez</span>
          <ul className="ave__top ave__top--mkbf">
            {repeated.map((c) => {
              const what = c.defects.map((x) => x.label).join(' · ');
              const cells = (
                <>
                  <CarCode code={c.code} />
                  <span className="ave__what" title={what}>
                    {what || 'Defeito não informado'}
                  </span>
                  <b>{c.breakdowns}×</b>
                </>
              );
              return (
                <li key={c.vehicleId}>
                  {pinned ? (
                    <Link to={`/frota/${c.vehicleId}`} className="ave__row" title="Abrir a ficha do carro">
                      {cells}
                    </Link>
                  ) : (
                    cells
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {pinned ? (
        onOpenAll && (
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm ave__all" onClick={onOpenAll}>
            Ver os eventos {pointKey.length > 7 ? 'do dia' : 'do mês'}
          </button>
        )
      ) : (
        <span className="chart-tip__hint">Clique no ponto para fixar e abrir os carros.</span>
      )}
    </div>
  );
}
