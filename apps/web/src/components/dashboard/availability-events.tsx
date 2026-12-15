import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { AvailabilityCars } from '@app/shared';
import { api } from '@/lib/api-client';
import { shiftDays } from '@/lib/period';
import { BrandLoader } from '@/components/brand/brand-loader';
import { formatHours } from './downtime-cars';
import { formatDayLoss, wholeDay } from '@/lib/availability-day';
import { CarCode, useCarLabel } from '@/components/ui/car-code';

type Car = AvailabilityCars['cars'][number];

const carsQuery = (day: string) => ({
  queryKey: ['dashboard', 'availability-cars', day],
  queryFn: () => api.get<AvailabilityCars>(`/dashboard/availability-cars?day=${day}`),
  staleTime: 60_000,
});

/** Quantos carros a dica lista: os de maior parada. A lista inteira abre pelo botão da dica fixada. */
const TOP = 5;

/** O mouse corre pelo gráfico: só busca o dia em que ele parou. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return settled;
}

/**
 * Os eventos do dia dentro do tooltip do gráfico de disponibilidade: cada
 * carro que derrubou o número (retido na saída ou parado com o dia em
 * andamento) e por quantas horas. Reserva e imobilizado não entram: não mexem
 * na conta. Com `hour`, só os carros indisponíveis naquela faixa do dia.
 *
 * A dica é um resumo para ler de relance: o total, a divisão entre retidos e parados numa barra
 * e as maiores paradas. Quem ficou retido o dia inteiro não ocupa a lista (todos têm as mesmas
 * horas): ela mostra os que pararam com o dia andando, onde a hora varia. Os demais abrem no clique.
 */
export function AvailabilityEvents({
  day,
  hour,
  pinned = false,
  onOpenAll,
}: {
  day: string;
  hour?: number;
  /** Dica fixada pelo clique: cada carro abre a ficha dele e o rodapé abre a lista inteira. */
  pinned?: boolean;
  onOpenAll?: () => void;
}) {
  const qc = useQueryClient();
  const settled = useSettled(day, 120);
  const carLabel = useCarLabel();
  const query = useQuery({ ...carsQuery(day), enabled: settled === day });
  // Os dias vizinhos já ficam prontos: passar o mouse para o lado não espera.
  useEffect(() => {
    for (const n of [-1, 1]) void qc.prefetchQuery(carsQuery(shiftDays(settled, n)));
  }, [settled, qc]);

  const d = query.data;
  if (!d) {
    return (
      <div className="ave ave--loading">
        <BrandLoader size={22} label="Carregando os eventos" />
      </div>
    );
  }
  if (d.day !== day) {
    return (
      <div className="ave">
        <span className="tp-muted">Sem dados para este período.</span>
      </div>
    );
  }

  // A faixa em minutos desde a 0h: o dia conta inteiro (0h às 24h), como os trechos que a API manda.
  const slot = hour === undefined ? null : hour * 60;
  const inSlot = (c: Car) => slot === null || c.intervals.some(([a, b]) => a < slot + 60 && b > slot);
  const events = d.cars
    .filter((c) => (c.state === 'RETAINED' || c.state === 'PARTIAL') && c.minutes > 0 && inSlot(c))
    .sort((a, b) => b.minutes - a.minutes || carLabel(a.code).localeCompare(carLabel(b.code), 'pt-BR', { numeric: true }));
  const n = events.length;
  if (n === 0) {
    return (
      <div className="ave">
        <span className="tp-muted">{slot === null ? 'Nenhum veículo indisponível neste dia.' : 'Nenhum veículo indisponível nesta faixa.'}</span>
      </div>
    );
  }
  const retained = events.filter((c) => c.state === 'RETAINED').length;
  const partial = n - retained;
  const minutes = events.reduce((a, c) => a + c.minutes, 0);

  // A lista mostra onde a hora varia: os que pararam no dia. Só retidos no dia? Então os próprios retidos.
  const partials = events.filter((c) => c.state === 'PARTIAL');
  const listed = (partials.length ? partials : events).slice(0, TOP);
  const listTitle = partials.length ? 'Maiores paradas no dia' : 'Maiores paradas';
  const longest = listed[0]?.minutes ?? 1;
  const retainedMinutes = events.filter((c) => c.state === 'RETAINED').reduce((a, c) => a + c.minutes, 0);

  return (
    <div className="ave">
      <div className="ave__head">
        <b>
          {n} {n === 1 ? 'carro indisponível' : 'carros indisponíveis'}
          {slot !== null && ' nesta faixa'}
        </b>
        <span className="tp-muted">{slot === null ? `${formatHours(minutes)} no dia` : 'horas de cada um no dia'}</span>
      </div>
      {/* A proporção entre os dois grupos numa barra só, com a legenda embaixo. */}
      <div className="ave__split" aria-hidden>
        {retained > 0 && <i className="ave__seg ave__seg--retained" style={{ flexGrow: retained }} />}
        {partial > 0 && <i className="ave__seg ave__seg--partial" style={{ flexGrow: partial }} />}
      </div>
      <div className="ave__legend">
        {retained > 0 && (
          <span>
            <i className="ave__dot ave__dot--retained" aria-hidden />
            <b>{retained}</b> {retained === 1 ? 'retido na saída' : 'retidos na saída'}
            {slot === null && !events.every((c) => c.state !== 'RETAINED' || wholeDay(c)) && <span className="tp-muted"> · {formatHours(retainedMinutes)}</span>}
          </span>
        )}
        {partial > 0 && (
          <span>
            <i className="ave__dot ave__dot--partial" aria-hidden />
            <b>{partial}</b> {partial === 1 ? 'parou no dia' : 'pararam no dia'}
            {slot === null && <span className="tp-muted"> · {formatHours(minutes - retainedMinutes)}</span>}
          </span>
        )}
      </div>
      <span className="ave__title">{listTitle}</span>
      <ul className="ave__top">
        {listed.map((c) => {
          const cells = (
            <>
              <CarCode code={c.code} />
              <span className="ave__bar" aria-hidden>
                <i className={`ave__seg--${c.state === 'RETAINED' ? 'retained' : 'partial'}`} style={{ width: `${Math.max(4, (c.minutes / longest) * 100)}%` }} />
              </span>
              <b>{formatDayLoss(c)}</b>
            </>
          );
          return (
            <li key={c.vehicleId}>
              {pinned ? (
                <Link to={`/frota/${c.vehicleId}`} className="ave__row" title={`Abrir a ficha do carro ${carLabel(c.code)}`}>
                  {cells}
                </Link>
              ) : (
                cells
              )}
            </li>
          );
        })}
      </ul>
      {pinned ? (
        onOpenAll && (
          <button type="button" className="tp-btn tp-btn--ghost tp-btn--sm ave__all" onClick={onOpenAll}>
            Ver os {n} carros {slot === null ? 'do dia' : 'da faixa'}
          </button>
        )
      ) : (
        <span className="chart-tip__hint">Clique {slot === null ? 'no dia' : 'na faixa'} para fixar e abrir os carros.</span>
      )}
    </div>
  );
}
